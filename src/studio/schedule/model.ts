/**
 * Turning the schedule into what the page lists: events, and within an event the matches
 * on now, next and earlier, each with the streams it can be watched on.
 *
 * Stages. A big event runs two matches at once on two broadcasts; nothing in the schedule
 * says which is the main one, but the stream titles usually do (`[A] …`, `[B] …`). When a
 * title gives none, two live matches of one event are told apart by their channels.
 */

import type { Cs2Match, Cs2Schedule, Cs2Stream, StreamTitle, StreamTitleInput } from '../../../electron/featureContracts'
import { extractMatchupSides, titleMatchesTeam } from '../../../server/esports/teamMatch'

export interface EventGroup {
  /** The event's own page without the stage anchor, stable across refreshes. */
  key: string
  name: string
  tier: Cs2Match['tournament']['tier']
  major: boolean
  huyaRooms: string[]
  /** The event's icon, from the first of its matches that has one. */
  logo: string | null
  live: Cs2Match[]
  upcoming: Cs2Match[]
  finished: Cs2Match[]
}

const eventKey = (match: Cs2Match): string => match.tournament.url.split('#')[0] || match.tournament.name

/**
 * The event's Liquipedia path, for telling main which event is on screen. Only the path goes
 * across, never the address; a key from an event name or another site gives null.
 */
export function eventPath(group: Pick<EventGroup, 'key'> | undefined): string | null {
  if (!group) return null
  try {
    const url = new URL(group.key)
    return url.origin === 'https://liquipedia.net' && url.pathname.startsWith('/counterstrike/') && !url.search
      ? url.pathname : null
  } catch { return null }
}

/** Liquipedia's tiers in order of importance: Valve Major above S, Misc (-1) after C, unknown last. */
const TIER_RANK: Record<string, number> = { '1': 1, '2': 2, '3': 3, '4': 4, '-1': 5, null: 6 }
export const tierRank = (tier: Cs2Match['tournament']['tier'], major = false): number =>
  tier === 1 && major ? 0 : TIER_RANK[String(tier)] ?? 6

export const TIER_LABEL: Record<string, string> = { '1': 'S', '2': 'A', '3': 'B', '4': 'C', '-1': '其他' }
export const tierLabel = (tier: Cs2Match['tournament']['tier'], major = false): string | null =>
  tier === 1 && major ? 'Major' : TIER_LABEL[String(tier)] ?? null

/** Live events first (by tier, Major then S first), then non-live events (same tier order), then soonest start. */
export function groupEvents(schedule: Cs2Schedule | null): EventGroup[] {
  const groups = new Map<string, EventGroup>()
  for (const match of schedule?.matches ?? []) {
    const key = eventKey(match)
    let group = groups.get(key)
    if (!group) {
      group = { key, name: match.tournament.name, tier: match.tournament.tier, major: false, huyaRooms: [], logo: null, live: [], upcoming: [], finished: [] }
      groups.set(key, group)
    }
    group.tier ??= match.tournament.tier
    if (match.tournament.tier === 1 && match.tournament.major) group.major = true
    for (const room of match.tournament.huyaRooms ?? []) {
      if (!group.huyaRooms.some((existing) => existing.toLowerCase() === room.toLowerCase())) group.huyaRooms.push(room)
    }
    group.logo ??= match.tournament.logo
    group[match.state].push(match)
  }
  const soonest = (group: EventGroup): number => (group.live[0] ?? group.upcoming[0] ?? group.finished.at(-1))?.startsAt ?? Infinity
  for (const group of groups.values()) {
    group.major = group.tier === 1 && group.major
    group.live.sort((a, b) => a.startsAt - b.startsAt)
    group.upcoming.sort((a, b) => a.startsAt - b.startsAt)
    group.finished.sort((a, b) => b.startsAt - a.startsAt)
  }
  return [...groups.values()].sort((a, b) =>
    Number(b.live.length > 0) - Number(a.live.length > 0)
    || tierRank(a.tier, a.major) - tierRank(b.tier, b.major)
    || soonest(a) - soonest(b))
}

/** A stream's identity within a match: its registry entry, which stays put while its channel is looked up. */
export const streamKey = (stream: Pick<Cs2Stream, 'platform' | 'entry' | 'videoId'>): string =>
  JSON.stringify([stream.platform, stream.entry.toLowerCase(), stream.videoId])

/**
 * What a stream's title is read by: the video on YouTube, the matched channel on Twitch, or the
 * official Huya room. Null while none is known; a YouTube channel page carries no title worth a request.
 */
export function titleInput(stream: Cs2Stream): StreamTitleInput | null {
  if (stream.platform === 'youtube') return stream.videoId ? { platform: 'youtube', channel: stream.channel ?? stream.entry, videoId: stream.videoId } : null
  if (stream.platform === 'huya') return stream.channel ? { platform: 'huya', channel: stream.channel, videoId: null } : null
  return stream.channel ? { platform: 'twitch', channel: stream.channel, videoId: null } : null
}

export const titleKey = (input: StreamTitleInput): string => JSON.stringify([input.platform, input.channel.toLowerCase(), input.videoId])

export function streamTitle(titles: ReadonlyMap<string, StreamTitle>, stream: Cs2Stream): StreamTitle | undefined {
  const input = titleInput(stream)
  return input ? titles.get(titleKey(input)) : undefined
}

/** The streams whose titles are worth reading for this event, reserving room for official Huya checks. */
export function titleRequests(group: EventGroup | undefined, limit = 12): StreamTitleInput[] {
  if (!group || limit <= 0) return []
  const activeEvent = group.live.length > 0 || group.upcoming.length > 0
  const huyaRooms = new Map<string, StreamTitleInput>()
  if (activeEvent) {
    for (const room of group.huyaRooms) {
      const input: StreamTitleInput = { platform: 'huya', channel: room, videoId: null }
      const key = titleKey(input)
      if (!huyaRooms.has(key)) huyaRooms.set(key, input)
    }
  }
  const primary = new Map<string, StreamTitleInput>()
  const addPrimary = (stream: Cs2Stream) => {
    const input = titleInput(stream)
    if (!input) return
    const key = titleKey(input)
    if (input.platform === 'huya') {
      if (!huyaRooms.has(key)) huyaRooms.set(key, input)
      return
    }
    if (!primary.has(key)) primary.set(key, input)
  }
  for (const match of group.live) {
    for (const stream of match.streams) addPrimary(stream)
  }
  for (const match of group.upcoming.slice(0, 4)) {
    for (const stream of match.streams) addPrimary(stream)
  }

  const huyaList = [...huyaRooms.values()]
  const primaryList = [...primary.values()]
  const reservedHuyaCount = Math.min(huyaList.length, Math.min(4, Math.max(1, Math.floor(limit / 2))))
  const primaryBudget = Math.max(0, limit - reservedHuyaCount)
  const chosenPrimary = primaryList.slice(0, primaryBudget)
  const chosenHuya = huyaList.slice(0, Math.max(reservedHuyaCount, limit - chosenPrimary.length))
  const remaining = limit - chosenPrimary.length - chosenHuya.length
  const extraPrimary = remaining > 0 ? primaryList.slice(chosenPrimary.length, chosenPrimary.length + remaining) : []
  return [...chosenPrimary, ...chosenHuya, ...extraPrimary]
}

/** A stage label for display: `A` → `A 舞台`; anything longer is the organiser's own words. */
export function stageLabel(stage: string | null | undefined): string | null {
  if (!stage) return null
  return /^[A-Z]$/i.test(stage) ? `${stage.toUpperCase()} 舞台` : stage
}

/**
 * Which stage a match is on: the first title-derived stage among its streams, else, when the
 * event has more than one match on now, the channel that sets it apart.
 */
export function matchStage(match: Cs2Match, titles: ReadonlyMap<string, StreamTitle>, siblingsLive: number): { label: string; from: 'title' | 'channel' } | null {
  for (const stream of orderedStreams(match)) {
    const label = stageLabel(streamTitle(titles, stream)?.stage)
    if (label) return { label, from: 'title' }
  }
  const first = match.streams.find((stream) => stream.platform !== 'huya') ?? match.streams[0]
  if (match.state === 'live' && siblingsLive > 1 && first) return { label: `频道 ${first.channel ?? first.entry}`, from: 'channel' }
  return null
}

export const PLATFORM_NAME: Record<Cs2Stream['platform'], string> = { youtube: 'YouTube', twitch: 'Twitch', huya: '虎牙' }

/** Why a stream cannot be played yet, in the sheet's words. */
export const MISSING_TEXT: Record<NonNullable<Cs2Stream['missing']>, string> = {
  finding: '正在查找直播频道',
  unmatched: '未找到直播频道，可在添加直播间中粘贴链接',
  failed: '直播频道读取失败',
}

/** Streams in the order worth offering: YouTube first, then Twitch, with Huya pinned rightmost. */
export function orderedStreams(match: Pick<Cs2Match, 'streams'>): Cs2Stream[] {
  const rank: Record<Cs2Stream['platform'], number> = { youtube: 0, twitch: 1, huya: 2 }
  return [...match.streams].sort((a, b) => rank[a.platform] - rank[b.platform])
}

function stageIndex(stage: string | null | undefined): number | null {
  if (!stage) return null
  const normalized = stage.trim().toUpperCase()
  if (normalized === 'A' || normalized === '主舞台') return 0
  if (normalized === 'B' || normalized === '副舞台') return 1
  if (normalized === 'C') return 2
  if (normalized === 'D') return 3
  return null
}

function roomConflictsWithMatch(
  info: StreamTitle | undefined,
  match: Cs2Match,
  otherTeams: readonly Cs2Match['teams'][number][],
): boolean {
  if (match.state !== 'live' || info?.live !== true || !info.title) return false
  const matchesLeft = titleMatchesTeam(info.title, match.teams[0])
  const matchesRight = titleMatchesTeam(info.title, match.teams[1])
  if (matchesLeft && matchesRight) return false
  if (matchesLeft || matchesRight) return otherTeams.some((team) => titleMatchesTeam(info.title!, team))
  if (otherTeams.some((team) => titleMatchesTeam(info.title!, team))) return true
  return extractMatchupSides(info.title) !== null
}

/**
 * Resolve the streams to offer for a match row, refining the event's official Huya room with
 * real-time live room titles (team cross-check) and broadcast stage markers, while keeping Huya rightmost.
 */
export function resolvedMatchStreams(
  match: Cs2Match,
  group: Pick<EventGroup, 'huyaRooms' | 'live'> & Partial<Pick<EventGroup, 'upcoming' | 'finished'>>,
  titles: ReadonlyMap<string, StreamTitle>,
): Cs2Stream[] {
  const baseStreams = match.streams.filter((stream) => stream.platform !== 'huya')
  const existingHuya = match.streams.find((stream) => stream.platform === 'huya') ?? null
  if (baseStreams.length === 0 && !existingHuya) return []

  const candidates: string[] = []
  for (const room of [...group.huyaRooms, ...(existingHuya?.channel ? [existingHuya.channel] : [])]) {
    if (!candidates.some((item) => item.toLowerCase() === room.toLowerCase())) candidates.push(room)
  }

  const selfNames = new Set(match.teams.map((team) => team.name.trim().toLowerCase()))
  const otherTeams = [...group.live, ...(group.upcoming ?? []), ...(group.finished ?? [])]
    .filter((other) => other.id !== match.id)
    .flatMap((other) => other.teams)
    .filter((team) => !selfNames.has(team.name.trim().toLowerCase()))

  let chosenRoom: string | null = null
  if (candidates.length === 1) {
    chosenRoom = candidates[0]!
  } else if (candidates.length >= 2) {
    const roomInfos = candidates.map((room) => ({
      room,
      info: titles.get(titleKey({ platform: 'huya', channel: room, videoId: null })),
    }))
    if (match.state === 'live') {
      const liveRooms = roomInfos.filter((item) => item.info?.live === true && item.info.title)
      const both = liveRooms.filter((item) =>
        titleMatchesTeam(item.info!.title!, match.teams[0]) && titleMatchesTeam(item.info!.title!, match.teams[1]))
      if (both.length === 1) {
        chosenRoom = both[0]!.room
      } else {
        const unique = liveRooms.filter((item) => {
          const title = item.info!.title!
          const hitsSelf = titleMatchesTeam(title, match.teams[0]) || titleMatchesTeam(title, match.teams[1])
          if (!hitsSelf) return false
          return !otherTeams.some((team) => titleMatchesTeam(title, team))
        })
        if (unique.length === 1) chosenRoom = unique[0]!.room
      }
    }
    if (chosenRoom === null) {
      // Only live rows may infer stage from shared channels (Twitch, videoId === null); non-live rows only trust match-specific videos.
      const stageSources = match.state === 'live' ? baseStreams : baseStreams.filter((stream) => stream.videoId !== null)
      const baseStage = orderedStreams({ streams: stageSources })
        .map((stream) => stageIndex(streamTitle(titles, stream)?.stage))
        .find((index) => index !== null) ?? null
      if (baseStage !== null) {
        const nonConflicting = roomInfos.filter((item) => !roomConflictsWithMatch(item.info, match, otherTeams))
        const byHuyaStage = nonConflicting.filter((item) => stageIndex(item.info?.stage) === baseStage)
        if (byHuyaStage.length === 1) chosenRoom = byHuyaStage[0]!.room
        else if (baseStage < roomInfos.length && !roomConflictsWithMatch(roomInfos[baseStage]!.info, match, otherTeams)) {
          chosenRoom = roomInfos[baseStage]!.room
        }
      }
    }
    if (chosenRoom === null && existingHuya?.channel) {
      const existingInfo = roomInfos.find((item) => item.room.toLowerCase() === existingHuya.channel!.toLowerCase())?.info
      if (!roomConflictsWithMatch(existingInfo, match, otherTeams)) chosenRoom = existingHuya.channel
    }
  }

  const huyaStream: Cs2Stream | null = chosenRoom ? {
    platform: 'huya',
    entry: chosenRoom,
    channel: chosenRoom,
    url: `https://www.huya.com/${chosenRoom}`,
    missing: null,
    videoId: null,
  } : null
  return orderedStreams({ streams: huyaStream ? [...baseStreams, huyaStream] : baseStreams })
}

export const SCHEDULE_STALE_MS = 15 * 60_000
export const SCHEDULE_OVERNIGHT_MS = 60 * 60_000
export const REFRESH_BACKOFF_MS = [500, 1_000, 3_000] as const
export const REFRESH_RESET_MS = 10_000
export const BEIJING_OFFSET_MINUTES = 480

/** Silent manual refresh throttle: 500ms -> 1s -> 3s on consecutive clicks, resetting after 10s idle. */
export function createRefreshThrottle() {
  let step = 0
  let cooldownUntil = -Infinity
  let lastClickAt = -Infinity
  return {
    tryAcquire(now: number): ((completedAt?: number) => void) | null {
      if (now - lastClickAt >= REFRESH_RESET_MS || now < lastClickAt) {
        step = 0
        cooldownUntil = -Infinity
      }
      lastClickAt = now
      if (now < cooldownUntil) return null
      const delay = REFRESH_BACKOFF_MS[Math.min(step, REFRESH_BACKOFF_MS.length - 1)]!
      step = Math.min(step + 1, REFRESH_BACKOFF_MS.length)
      cooldownUntil = now + delay
      return (completedAt = now) => {
        cooldownUntil = Math.max(cooldownUntil, completedAt + delay)
      }
    },
  }
}

export function isScheduleStale(schedule: Cs2Schedule | null, now: number): boolean {
  return !!schedule && (schedule.stale || (schedule.fetchedAt > 0 && (now - schedule.fetchedAt > SCHEDULE_STALE_MS || now < schedule.fetchedAt)))
}

export function isScheduleOvernight(schedule: Cs2Schedule | null, now: number): boolean {
  return !!schedule && schedule.fetchedAt > 0 && (now - schedule.fetchedAt > SCHEDULE_OVERNIGHT_MS || now < schedule.fetchedAt)
}

export function utcOffsetMinutes(at: number): number {
  const offset = -new Date(at).getTimezoneOffset()
  return Object.is(offset, -0) ? 0 : offset
}

export function formatUtcOffset(at: number): string {
  const total = utcOffsetMinutes(at)
  if (total === 0) return 'UTC+0'
  const sign = total > 0 ? '+' : '-'
  const abs = Math.abs(total)
  const hours = Math.floor(abs / 60)
  const minutes = abs % 60
  return minutes === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(minutes).padStart(2, '0')}`
}

export function isBeijingTimeZone(at: number): boolean {
  return utcOffsetMinutes(at) === BEIJING_OFFSET_MINUTES
}

function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function formatFullStart(at: number): string {
  const date = new Date(at)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${formatClock(date)}（${formatUtcOffset(at)}）`
}

export function formatStart(at: number, now: number): string {
  const date = new Date(at)
  const today = new Date(now)
  const time = formatClock(date)
  const startOfDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  const startOfToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
  const days = Math.round((startOfDay - startOfToday) / 86_400_000)
  if (days === 0) return time
  if (days === 1) return `明天 ${time}`
  if (days === -1) return `昨天 ${time}`
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`
}
