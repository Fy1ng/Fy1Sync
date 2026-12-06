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
const titleInFlight = new Map<string, Promise<void>>()
const prefetchedTitleAt = new Map<string, number>()
const warmedImages = new Set<string>()
const MAX_WARMED_IMAGES = 200

function emitTitles(): void {
  const snapshot = new Map(timedTitles)
  for (const reader of titleReaders) reader(snapshot)
}

function pruneStaleTitles(now: number): void {
  for (const [key, entry] of timedTitles) {
    if (now < entry.at || now - entry.at > TITLE_FRESH_MS) timedTitles.delete(key)
  }
}

/** Silently decode locally cached tournament & top-event team crests into the browser image cache. */
function warmScheduleImages(schedule: Cs2Schedule): void {
  if (typeof Image === 'undefined') return
  const events = groupEvents(schedule)
  if (events.length === 0) return
  const savedEvent = remembered<string | null>('schedule:event')
  const primary = events.find((group) => group.key === savedEvent) ?? events[0]!
  const urls: string[] = []
  for (const group of events) {
    if (group.logo) urls.push(group.logo)
  }
  for (const match of [...primary.live, ...primary.upcoming, ...primary.finished]) {
    for (const team of match.teams) {
      if (team.logo) urls.push(team.logo)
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

/** Fetch live stream titles with in-flight deduplication and update the shared store. */
export function loadStreamTitles(
  streams: readonly StreamTitleInput[],
  options: { force?: boolean; fromPrefetch?: boolean } = {},
): Promise<void> {
  if (streams.length === 0) return Promise.resolve()
  const key = JSON.stringify(streams)
  const existing = titleInFlight.get(key)
  if (existing) return existing
  const now = Date.now()
  const prefetchedAt = prefetchedTitleAt.get(key)
  if (!options.force && prefetchedAt !== undefined && now >= prefetchedAt && now - prefetchedAt < TITLE_REFRESH_MS) {
    return Promise.resolve()
  }
  const run = apiClient.feature('getStreamTitles', { streams: [...streams] }).then((result) => {
    if (!result.ok || !Array.isArray(result.value)) return
    const fetchedAt = Date.now()
    pruneStaleTitles(fetchedAt)
    for (const title of result.value) {
      timedTitles.set(titleKey(title), { value: title, at: fetchedAt })
    }
    if (options.fromPrefetch || prefetchEnabled) {
      prefetchedTitleAt.set(key, fetchedAt)
    }
    emitTitles()
  }).catch(() => undefined).finally(() => {
    if (titleInFlight.get(key) === run) titleInFlight.delete(key)
  })
  titleInFlight.set(key, run)
  return run
}

/** Pre-warm stream titles and cached crest images for the event the sheet will open onto. */
function warmSchedulePresentation(schedule: Cs2Schedule): void {
  const now = Date.now()
  if (isScheduleOvernight(schedule, now)) return
  warmScheduleImages(schedule)
  const events = groupEvents(schedule)
  if (events.length === 0) return
  const savedEvent = remembered<string | null>('schedule:event')
  const primary = events.find((group) => group.key === savedEvent) ?? events[0]!
  const streams = titleRequests(primary)
  if (streams.length > 0) {
    void loadStreamTitles(streams, { fromPrefetch: true })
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

export function hasFreshPrefetchedTitles(requestKey: string, now = Date.now()): boolean {
  const fetchedAt = prefetchedTitleAt.get(requestKey)
  return fetchedAt !== undefined && now >= fetchedAt && now - fetchedAt < TITLE_REFRESH_MS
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
