/**
 * The last schedule and stream titles this window has read, kept outside the sheet so the
 * sheet opens straight onto settled data without post-open reflow.
 *
 * The studio starts `prefetchSchedule()` at boot: main reads and caches Liquipedia schedule
 * data from the relay, and once a schedule lands this module silently warms the default
 * event's live stream titles and locally cached crest images in the background.
 */

import { apiClient, type ApiResult } from '../../app/apiClient'
import { remembered } from '../../app/remembered'
import type { Cs2Schedule, StreamTitle, StreamTitleInput } from '../../../electron/featureContracts'
import { groupEvents, isScheduleOvernight, titleKey, titleRequests } from './model'

/** Refresh live stream titles on the server's two-minute cache boundary. */
export const TITLE_REFRESH_MS = 120_000
/** Discard remembered titles older than five minutes so stage swaps never reuse stale labels. */
export const TITLE_FRESH_MS = 5 * 60_000

export interface TimedStreamTitle { value: StreamTitle; at: number }

let latest: Cs2Schedule | null = null
let pending: Promise<ApiResult<Cs2Schedule>> | null = null
/** Main said something changed while a read was already in flight; that read may predate it. */
let stale = false
/** Requests run in order; a reply older than the one already kept is not kept. */
let issued = 0
let kept = 0
const readers = new Set<(schedule: Cs2Schedule) => void>()

let prefetchEnabled = false
const timedTitles = new Map<string, TimedStreamTitle>()
const titleReaders = new Set<(titles: Map<string, TimedStreamTitle>) => void>()
const streamInFlight = new Map<string, Promise<void>>()
const streamFetchedAt = new Map<string, number>()
const warmedImages = new Set<string>()
const MAX_WARMED_IMAGES = 200
const MAX_STREAM_TITLE_BATCH = 12
const MAX_SECONDARY_PREFETCH_STREAMS = 24

function emitTitles(): void {
  const snapshot = new Map(timedTitles)
  for (const reader of titleReaders) reader(snapshot)
}

function isStreamFresh(key: string, now: number): boolean {
  const at = streamFetchedAt.get(key)
  return at !== undefined && now >= at && now - at < TITLE_REFRESH_MS
}

function pruneStaleTitles(now: number): void {
  for (const [key, entry] of timedTitles) {
    if (now < entry.at || now - entry.at > TITLE_FRESH_MS) timedTitles.delete(key)
  }
  for (const [key, at] of streamFetchedAt) {
    if (now < at || now - at > TITLE_FRESH_MS) streamFetchedAt.delete(key)
  }
}

/** Silently decode locally cached tournament & active-event team crests into the browser image cache. */
function warmScheduleImages(schedule: Cs2Schedule): void {
  if (typeof Image === 'undefined') return
  const events = groupEvents(schedule)
  if (events.length === 0) return
  const savedEvent = remembered<string | null>('schedule:event')
  const primary = events.find((group) => group.key === savedEvent) ?? events[0]!
  const ordered = [primary, ...events.filter((group) => group.key !== primary.key)]
  const urls: string[] = []
  for (const group of ordered) {
    if (group.logo) urls.push(group.logo)
  }
  for (const group of ordered) {
    if (group.key !== primary.key && group.live.length === 0 && group.upcoming.length === 0) continue
    for (const match of [...group.live, ...group.upcoming, ...group.finished]) {
      for (const team of match.teams) {
        if (team.logo) urls.push(team.logo)
      }
    }
  }
  for (const url of urls) {
    if (!url.startsWith('app://') || warmedImages.has(url)) continue
    if (warmedImages.size >= MAX_WARMED_IMAGES) warmedImages.clear()
    warmedImages.add(url)
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    if (typeof img.decode === 'function') {
      void img.decode().catch(() => undefined)
    }
  }
}

/** Fetch live stream titles with per-stream deduplication and update the shared store. */
export function loadStreamTitles(
  streams: readonly StreamTitleInput[],
  options: { force?: boolean; fromPrefetch?: boolean } = {},
): Promise<void> {
  if (streams.length === 0) return Promise.resolve()
  const now = Date.now()
  const waiting = new Set<Promise<void>>()
  const toFetch = new Map<string, StreamTitleInput>()
  for (const stream of streams) {
    const key = titleKey(stream)
    const active = streamInFlight.get(key)
    if (active) {
      waiting.add(active)
      continue
    }
    if (!options.force && isStreamFresh(key, now)) continue
    if (!toFetch.has(key)) toFetch.set(key, stream)
  }

  const pendingEntries = [...toFetch.entries()]
  const chunkRuns: Promise<void>[] = []
  for (let offset = 0; offset < pendingEntries.length; offset += MAX_STREAM_TITLE_BATCH) {
    const chunk = pendingEntries.slice(offset, offset + MAX_STREAM_TITLE_BATCH)
    const chunkKeys = chunk.map(([key]) => key)
    const chunkStreams = chunk.map(([, stream]) => stream)
    const run = apiClient.feature('getStreamTitles', { streams: chunkStreams }).then((result) => {
      if (!result.ok || !Array.isArray(result.value)) return
      const fetchedAt = Date.now()
      pruneStaleTitles(fetchedAt)
      for (const title of result.value) {
        timedTitles.set(titleKey(title), { value: title, at: fetchedAt })
      }
      if (options.fromPrefetch || prefetchEnabled) {
        for (const key of chunkKeys) streamFetchedAt.set(key, fetchedAt)
        for (const title of result.value) streamFetchedAt.set(titleKey(title), fetchedAt)
      }
      emitTitles()
    }).catch(() => undefined).finally(() => {
      for (const key of chunkKeys) {
        if (streamInFlight.get(key) === run) streamInFlight.delete(key)
      }
    })
    for (const key of chunkKeys) streamInFlight.set(key, run)
    chunkRuns.push(run)
  }

  const all = [...waiting, ...chunkRuns]
  return all.length === 0 ? Promise.resolve() : Promise.all(all).then(() => undefined)
}

/** Pre-warm stream titles and cached crest images for the primary event first, then remaining active tabs. */
function warmSchedulePresentation(schedule: Cs2Schedule): void {
  const now = Date.now()
  if (isScheduleOvernight(schedule, now)) return
  warmScheduleImages(schedule)
  const events = groupEvents(schedule)
  if (events.length === 0) return
  const savedEvent = remembered<string | null>('schedule:event')
  const primary = events.find((group) => group.key === savedEvent) ?? events[0]!
  const primaryStreams = titleRequests(primary)
  const seen = new Set(primaryStreams.map((stream) => titleKey(stream)))
  const secondaryStreams: StreamTitleInput[] = []
  for (const group of events) {
    if (group.key === primary.key) continue
    if (group.live.length === 0 && group.upcoming.length === 0) continue
    for (const stream of titleRequests(group)) {
      const key = titleKey(stream)
      if (seen.has(key)) continue
      seen.add(key)
      secondaryStreams.push(stream)
      if (secondaryStreams.length >= MAX_SECONDARY_PREFETCH_STREAMS) break
    }
    if (secondaryStreams.length >= MAX_SECONDARY_PREFETCH_STREAMS) break
  }

  const primaryWork = primaryStreams.length > 0
    ? loadStreamTitles(primaryStreams, { fromPrefetch: true })
    : Promise.resolve()
  if (secondaryStreams.length > 0) {
    void primaryWork.finally(() => {
      if (!prefetchEnabled || latest !== schedule) return
      void loadStreamTitles(secondaryStreams, { fromPrefetch: true })
    })
  }
}

/** Read the schedule; a plain read joins one already in flight. */
export function readSchedule(refresh = false): Promise<ApiResult<Cs2Schedule>> {
  if (!refresh && pending) return pending
  return keepSchedule(apiClient.feature('getCs2Schedule', refresh ? { refresh: true } : undefined))
}

export function refreshScheduleAfterVerification(round: string): Promise<ApiResult<Cs2Schedule>> {
  return keepSchedule(apiClient.feature('refreshCs2ScheduleAfterVerification', { round }))
}

function keepSchedule(request: Promise<ApiResult<Cs2Schedule>>): Promise<ApiResult<Cs2Schedule>> {
  const order = ++issued
  const run = request.then((result) => {
    if (result.ok && order > kept) {
      kept = order
      latest = result.value
      for (const reader of readers) reader(result.value)
      if (prefetchEnabled) warmSchedulePresentation(result.value)
    }
    return result
  }).finally(() => {
    if (pending !== run) return
    pending = null
    // Read once more for the change that arrived meanwhile, so its crest is not left for the poll.
    if (stale) { stale = false; void readSchedule().catch(() => undefined) }
  })
  pending = run
  return run
}

/** Main says tiers or crests changed: read now, or once the read in flight is done. */
export function scheduleChanged(): void {
  if (pending) stale = true
  else void readSchedule().catch(() => undefined)
}

/** Every schedule this window keeps, including reads it started on its own. */
export function onSchedule(reader: (schedule: Cs2Schedule) => void): () => void {
  readers.add(reader)
  return () => { readers.delete(reader) }
}

export function onStreamTitles(reader: (titles: Map<string, TimedStreamTitle>) => void): () => void {
  titleReaders.add(reader)
  return () => { titleReaders.delete(reader) }
}

export function snapshotStreamTitles(): Map<string, TimedStreamTitle> {
  return new Map(timedTitles)
}

function isStreamTitleInput(value: unknown): value is StreamTitleInput {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (record.platform === 'youtube' || record.platform === 'twitch' || record.platform === 'huya')
    && typeof record.channel === 'string'
    && (record.videoId === null || typeof record.videoId === 'string')
}

export function hasFreshPrefetchedTitles(
  streamsOrKey: readonly StreamTitleInput[] | string,
  now = Date.now(),
): boolean {
  let streams: readonly unknown[]
  if (typeof streamsOrKey === 'string') {
    try {
      const parsed = JSON.parse(streamsOrKey)
      if (!Array.isArray(parsed)) return false
      streams = parsed
    } catch {
      return false
    }
  } else {
    streams = streamsOrKey
  }
  return streams.length > 0 && streams.every((stream) => isStreamTitleInput(stream) && isStreamFresh(titleKey(stream), now))
}

let listening = false

/**
 * Read now, and again whenever main says tiers or crests landed, silently warming the default
 * event's live stream titles and cached crest images so the sheet paints settled on frame 0.
 */
export function prefetchSchedule(): void {
  prefetchEnabled = true
  if (latest) warmSchedulePresentation(latest)
  void readSchedule().catch(() => undefined)
  if (listening) return
  listening = true
  apiClient.subscribeFeatures((event) => { if (event.topic === 'cs2-schedule') scheduleChanged() })
}

export function lastSchedule(): Cs2Schedule | null {
  return latest
}
