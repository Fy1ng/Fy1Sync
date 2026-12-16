/** Grouping the schedule by event and telling the two stages of one event apart. */
import { describe, expect, it } from 'vitest'
import type { Cs2Match, Cs2Schedule, StreamTitle } from '../../../electron/featureContracts'
import { createRefreshThrottle, eventPath, formatStart, formatUtcOffset, groupEvents, isBeijingTimeZone, isScheduleOvernight, isScheduleStale, matchStage, orderedStreams, resolvedMatchStreams, SCHEDULE_OVERNIGHT_MS, SCHEDULE_STALE_MS, stageLabel, streamTitle, tierLabel, tierRank, titleKey, titleRequests } from './model'

const at = Date.parse('2026-10-27T10:00:00Z')
function match(id: string, over: Partial<Cs2Match> & {
  event?: string
  tier?: Cs2Match['tournament']['tier']
  major?: boolean
  huyaRooms?: string[]
  logo?: string | null
} = {}): Cs2Match {
  const { event = 'PGL/2026/Masters', tier = null, major, huyaRooms, logo = null, ...rest } = over
  return {
    id, startsAt: at, state: 'upcoming', teams: [{ name: 'A', short: null, logo: null }, { name: 'B', short: null, logo: null }], score: null, bestOf: 3,
    tournament: {
      name: event.replace(/\//g, ' '), stage: 'Round 3', tier,
      ...(major ? { major: true } : {}),
      ...(huyaRooms ? { huyaRooms } : {}),
      url: `https://liquipedia.net/counterstrike/${event}#Round_3`, logo,
    },
    streams: [], ...rest,
  }
}
const schedule = (matches: Cs2Match[]): Cs2Schedule => ({ fetchedAt: at, source: 'liquipedia', attribution: '', stale: false, matches })

describe('groupEvents', () => {
  it('puts events with a live match first and splits each by state', () => {
    const groups = groupEvents(schedule([
      match('u1', { event: 'Tesla/Cup', startsAt: at + 3_600_000 }),
      match('l1', { state: 'live', startsAt: at - 600_000 }),
      match('f1', { state: 'finished', startsAt: at - 7_200_000 }),
      match('l2', { state: 'live', startsAt: at - 300_000 }),
    ]))
    expect(groups.map((group) => group.name)).toEqual(['PGL 2026 Masters', 'Tesla Cup'])
    expect(groups[0]!.live.map((item) => item.id)).toEqual(['l1', 'l2'])
    expect(groups[0]!.finished.map((item) => item.id)).toEqual(['f1'])
  })

  it('keeps one event together across stage anchors and orders by tier, then by time', () => {
    const playoffs = match('a2', { event: 'A/Event', tier: 1 })
    playoffs.tournament = { ...playoffs.tournament, url: 'https://liquipedia.net/counterstrike/A/Event#Playoffs' }
    const groups = groupEvents(schedule([
      match('b', { event: 'B/Event', tier: 2, startsAt: at }),
      match('a', { event: 'A/Event', tier: 1, startsAt: at + 999 }),
      playoffs,
    ]))
    expect(groups.map((group) => group.key)).toEqual(['https://liquipedia.net/counterstrike/A/Event', 'https://liquipedia.net/counterstrike/B/Event'])
    expect(groups[0]!.upcoming).toHaveLength(2)
  })

  it('orders all non-live events by tier, then by time', () => {
    const groups = groupEvents(schedule([
      match('unknown', { event: 'Unknown/Cup', tier: null, startsAt: at + 1_000 }),
      match('c', { event: 'C/Cup', tier: 4, startsAt: at + 2_000 }),
      match('s-late', { event: 'PGL/2026/Singapore/Stage_1', tier: 1, startsAt: at + 86_400_000 }),
      match('misc', { event: 'Misc/Cup', tier: -1, startsAt: at + 3_000 }),
      match('b', { event: 'B/Cup', tier: 3, startsAt: at + 4_000 }),
      match('a', { event: 'A/Cup', tier: 2, startsAt: at + 5_000 }),
      match('s-early', { event: 'IEM/2026', tier: 1, startsAt: at + 600_000 }),
    ]))
    expect(groups.map((group) => [group.name, group.tier])).toEqual([
      ['IEM 2026', 1],
      ['PGL 2026 Singapore Stage_1', 1],
      ['A Cup', 2],
      ['B Cup', 3],
      ['C Cup', 4],
      ['Misc Cup', -1],
      ['Unknown Cup', null],
    ])
  })

  it('orders all live events by tier, then by time', () => {
    const groups = groupEvents(schedule([
      match('c', { event: 'United21/Season_59', tier: 4, state: 'live', startsAt: at - 900_000 }),
      match('unknown', { event: 'Unknown/Cup', tier: null, state: 'live', startsAt: at - 800_000 }),
      match('b', { event: 'B/Cup', tier: 3, state: 'live', startsAt: at - 700_000 }),
      match('s', { event: 'PGL/2026/Singapore/Stage_1', tier: 1, state: 'live', startsAt: at - 100_000 }),
      match('misc', { event: 'Misc/Cup', tier: -1, state: 'live', startsAt: at - 600_000 }),
      match('a', { event: 'A/Cup', tier: 2, state: 'live', startsAt: at - 500_000 }),
    ]))
    expect(groups.map((group) => group.tier)).toEqual([1, 2, 3, 4, -1, null])
  })

  it('puts live events ahead of non-live events and orders each section by tier', () => {
    const groups = groupEvents(schedule([
      match('c-upcoming', { event: 'United21/Season_59', tier: 4, startsAt: at + 1_800_000 }),
      match('unknown-live', { event: 'Unknown/Live', tier: null, state: 'live' }),
      match('s-upcoming', { event: 'IEM/2026', tier: 1, startsAt: at + 86_400_000 }),
      match('b-live', { event: 'B/Live', tier: 3, state: 'live' }),
      match('misc-live', { event: 'Misc/Live', tier: -1, state: 'live' }),
      match('s-live', { event: 'PGL/2026/Singapore/Stage_1', tier: 1, state: 'live' }),
      match('a-upcoming', { event: 'A/Upcoming', tier: 2, startsAt: at + 3_600_000 }),
    ]))
    expect(groups.map((group) => [group.live.length > 0, group.tier])).toEqual([
      [true, 1],
      [true, 3],
      [true, -1],
      [true, null],
      [false, 1],
      [false, 2],
      [false, 4],
    ])
  })

  it('labels tiers the way Liquipedia names them and gives Valve Majors their own top rank', () => {
    expect([1, 2, 3, 4, -1, null].map((tier) => tierLabel(tier as never))).toEqual(['S', 'A', 'B', 'C', '其他', null])
    expect(tierLabel(1, true)).toBe('Major')
    expect(tierLabel(2, true)).toBe('A')
    expect(tierRank(1, true)).toBeLessThan(tierRank(1, false))
    const groups = groupEvents(schedule([
      match('s-live', { event: 'IEM/2026', tier: 1, state: 'live', startsAt: at - 900_000 }),
      match('major-live', { event: 'PGL/2026/Singapore', tier: 1, major: true, state: 'live', startsAt: at - 100_000 }),
      match('s-up', { event: 'BLAST/2026', tier: 1, startsAt: at + 600_000 }),
      match('major-up', { event: 'StarLadder/Major', tier: 1, major: true, startsAt: at + 3_600_000 }),
    ]))
    expect(groups.map((group) => [group.name, group.major])).toEqual([
      ['PGL 2026 Singapore', true],
      ['IEM 2026', false],
      ['StarLadder Major', true],
      ['BLAST 2026', false],
    ])
  })

  it('is empty without a schedule', () => {
    expect(groupEvents(null)).toEqual([])
  })

  it('takes the event icon from the first match that has one, never from another event', () => {
    const groups = groupEvents(schedule([
      match('a'), match('b', { logo: 'app://app/team-logo/pgl' }), match('c', { logo: 'app://app/team-logo/other' }),
      match('t', { event: 'Tesla/Cup' }),
    ]))
    expect(groups.map((group) => [group.name, group.logo])).toEqual([['PGL 2026 Masters', 'app://app/team-logo/pgl'], ['Tesla Cup', null]])
  })
})

describe('stages', () => {
  const yt = { platform: 'youtube' as const, entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=sx5tneE-ILg', missing: null, videoId: 'sx5tneE-ILg' }
  const tw = { platform: 'twitch' as const, entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null }

  it('reads the stage from a stream title first', () => {
    const title: StreamTitle = { platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg', title: '[B] G2 vs DENDELE', stage: 'B', live: null }
    const titles = new Map<string, StreamTitle>([[titleKey(title), title]])
    expect(matchStage(match('m', { state: 'live', streams: [tw, yt] }), titles, 2)).toEqual({ label: 'B 舞台', from: 'title' })
  })

  it('falls back to the channel only when two matches of one event are live', () => {
    const live = match('m', { state: 'live', streams: [tw] })
    expect(matchStage(live, new Map(), 2)).toEqual({ label: '频道 pgl_cs2', from: 'channel' })
    expect(matchStage(live, new Map(), 1)).toBeNull()
    expect(matchStage(match('u', { streams: [tw] }), new Map(), 2)).toBeNull()
    // A channel not found yet is named by its entry.
    expect(matchStage(match('w', { state: 'live', streams: [{ ...tw, channel: null, url: null, missing: 'finding' }] }), new Map(), 2))
      .toEqual({ label: '频道 PGL_CS2', from: 'channel' })
  })

  it('labels a lone letter and keeps longer organiser wording', () => {
    expect(stageLabel('a')).toBe('A 舞台')
    expect(stageLabel('Main Stage')).toBe('Main Stage')
    expect(stageLabel(null)).toBeNull()
  })

  it('offers YouTube, then Twitch, with Huya pinned rightmost', () => {
    const hy = { platform: 'huya' as const, entry: '825801', channel: '825801', url: 'https://www.huya.com/825801', missing: null, videoId: null }
    expect(orderedStreams(match('m', { streams: [hy, tw, yt] })).map((stream) => stream.platform)).toEqual(['youtube', 'twitch', 'huya'])
  })

  it('includes event Huya rooms in titleRequests and cross-checks live Huya titles to pin the matching room', () => {
    const mouz = match('mouz', {
      state: 'live',
      huyaRooms: ['825801', '825802'],
      teams: [{ name: 'MOUZ', short: 'MOUZ', logo: null }, { name: '100 Thieves', short: null, logo: null }],
      streams: [
        tw,
        yt,
        { platform: 'huya', entry: '825802', channel: '825802', url: 'https://www.huya.com/825802', missing: null, videoId: null },
      ],
    })
    const spirit = match('spirit', {
      state: 'live',
      huyaRooms: ['825801', '825802'],
      teams: [{ name: 'Team Spirit', short: 'Spirit', logo: null }, { name: 'Nemiga Gaming', short: 'Nemiga', logo: null }],
      streams: [
        { platform: 'youtube', entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=spiritVid11', missing: null, videoId: 'spiritVid11' },
      ],
    })
    const upcoming = match('up', {
      state: 'upcoming',
      startsAt: at + 3_600_000,
      huyaRooms: ['825801', '825802'],
      streams: [yt],
    })
    const unregistered = match('none', { state: 'upcoming', huyaRooms: ['825801', '825802'], streams: [] })
    const [group] = groupEvents(schedule([mouz, spirit, upcoming, unregistered]))
    expect(titleRequests(group)).toContainEqual({ platform: 'huya', channel: '825801', videoId: null })
    expect(titleRequests(group)).toContainEqual({ platform: 'huya', channel: '825802', videoId: null })

    // Live Huya rooms swapped relative to initial pairing: 825801 shows MOUZ vs 100T, 825802 shows Spirit vs Nemiga.
    const titles = new Map<string, StreamTitle>([
      [titleKey({ platform: 'huya', channel: '825801', videoId: null }), {
        platform: 'huya', channel: '825801', videoId: null, title: 'MOUZ vs 100T PGL新加坡Major2026 Stage3', stage: '主舞台', live: true,
      }],
      [titleKey({ platform: 'huya', channel: '825802', videoId: null }), {
        platform: 'huya', channel: '825802', videoId: null, title: 'Spirit vs Nemiga PGL新加坡Major2026 Stage3', stage: '副舞台', live: true,
      }],
      [titleKey({ platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg' }), {
        platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg', title: '[B] MOUZ vs. 100 Thieves', stage: 'B', live: null,
      }],
    ])
    const mouzStreams = resolvedMatchStreams(mouz, group!, titles)
    expect(mouzStreams.map((stream) => [stream.platform, stream.url])).toEqual([
      ['youtube', 'https://www.youtube.com/watch?v=sx5tneE-ILg'],
      ['twitch', 'https://www.twitch.tv/pgl_cs2'],
      ['huya', 'https://www.huya.com/825801'],
    ])
    // YT-only live match resolves its live Huya room via team cross-check.
    expect(resolvedMatchStreams(spirit, group!, titles).map((stream) => [stream.platform, stream.url])).toEqual([
      ['youtube', 'https://www.youtube.com/watch?v=spiritVid11'],
      ['huya', 'https://www.huya.com/825802'],
    ])
    // Upcoming match uses the broadcast stage (`[B]` -> 副舞台 -> 825802) instead of matching live teams.
    expect(resolvedMatchStreams(upcoming, group!, titles).map((stream) => [stream.platform, stream.url])).toEqual([
      ['youtube', 'https://www.youtube.com/watch?v=sx5tneE-ILg'],
      ['huya', 'https://www.huya.com/825802'],
    ])
    // Upcoming Twitch-only match must NOT inherit a shared Twitch channel's live/rerun stage into Huya room selection.
    const upcomingTwitchOnly = match('up-tw', {
      state: 'upcoming',
      startsAt: at + 3_600_000,
      huyaRooms: ['825801', '825802'],
      streams: [tw],
    })
    const titlesWithTwitchStage = new Map<string, StreamTitle>([
      ...titles,
      [titleKey({ platform: 'twitch', channel: 'pgl_cs2', videoId: null }), {
        platform: 'twitch', channel: 'pgl_cs2', videoId: null, title: 'RERUN [B] Other Match', stage: 'B', live: true,
      }],
    ])
    expect(resolvedMatchStreams(upcomingTwitchOnly, group!, titlesWithTwitchStage).map((stream) => [stream.platform, stream.url])).toEqual([
      ['twitch', 'https://www.twitch.tv/pgl_cs2'],
    ])
    // Unregistered match stays empty.
    expect(resolvedMatchStreams(unregistered, group!, titles)).toEqual([])
  })

  it('reserves titleRequest budget for official Huya rooms and refuses live rooms known to air another matchup', () => {
    const manyLive = Array.from({ length: 12 }, (_, index) => match(`l-${index}`, {
      state: 'live',
      huyaRooms: ['825801', '825802'],
      streams: [{
        platform: 'youtube', entry: `YT${index}`, channel: `YT${index}`,
        url: `https://www.youtube.com/watch?v=vid000000${String(index).padStart(2, '0')}`, missing: null,
        videoId: `vid000000${String(index).padStart(2, '0')}`,
      }],
    }))
    const [busyGroup] = groupEvents(schedule(manyLive))
    const requests = titleRequests(busyGroup, 12)
    expect(requests).toHaveLength(12)
    expect(requests).toContainEqual({ platform: 'huya', channel: '825801', videoId: null })
    expect(requests).toContainEqual({ platform: 'huya', channel: '825802', videoId: null })

    const mouz = match('mouz-conflict', {
      state: 'live',
      huyaRooms: ['825801', '825802'],
      teams: [{ name: 'MOUZ', short: 'MOUZ', logo: null }, { name: '100 Thieves', short: null, logo: null }],
      streams: [
        yt,
        { platform: 'huya', entry: '825802', channel: '825802', url: 'https://www.huya.com/825802', missing: null, videoId: null },
      ],
    })
    const [conflictGroup] = groupEvents(schedule([mouz]))
    const conflictTitles = new Map<string, StreamTitle>([
      [titleKey({ platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg' }), {
        platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg', title: '[B] MOUZ vs. 100 Thieves', stage: 'B', live: null,
      }],
      [titleKey({ platform: 'huya', channel: '825801', videoId: null }), {
        platform: 'huya', channel: '825801', videoId: null, title: 'Spirit vs Nemiga', stage: '主舞台', live: true,
      }],
      [titleKey({ platform: 'huya', channel: '825802', videoId: null }), {
        platform: 'huya', channel: '825802', videoId: null, title: 'NAVI vs FaZe', stage: '副舞台', live: true,
      }],
    ])
    // Neither stage fallback nor server-paired fallback should pick a room confirmed to air NAVI vs FaZe.
    expect(resolvedMatchStreams(mouz, conflictGroup!, conflictTitles).map((stream) => stream.platform)).toEqual(['youtube'])
  })

  it('asks for titles of live and next matches only, de-duplicated', () => {
    const [group] = groupEvents(schedule([
      match('l', { state: 'live', streams: [yt, tw] }),
      match('u', { startsAt: at + 1, streams: [yt] }),
      match('f', { state: 'finished', streams: [{ ...tw, channel: 'old' }] }),
    ]))
    expect(titleRequests(group)).toEqual([
      { platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg' },
      { platform: 'twitch', channel: 'pgl_cs2', videoId: null },
    ])
    expect(titleRequests(undefined)).toEqual([])
  })

  it('reads a title only once the stream names a video or its channel is known', () => {
    const finding = { ...tw, channel: null, url: null, missing: 'finding' as const }
    const page = { ...yt, url: 'https://www.youtube.com/@PGL/live', channel: '@PGL', videoId: null }
    const [group] = groupEvents(schedule([match('l', { state: 'live', streams: [finding, page] })]))
    expect(titleRequests(group)).toEqual([])
    // The title answers by what was asked: the video's id, the channel's login.
    const title: StreamTitle = { platform: 'twitch', channel: 'PGL_CS2', videoId: null, title: 'Main', stage: null, live: true }
    const titles = new Map([[titleKey(title), title]])
    expect(streamTitle(titles, tw)?.title).toBe('Main')
    expect(streamTitle(titles, finding)).toBeUndefined()
  })
})

describe('formatStart and timezone helpers', () => {
  it('says today, tomorrow, yesterday and midnight hours plainly without 24:xx', () => {
    const now = new Date(2026, 9, 27, 12, 0).getTime()
    expect(formatStart(new Date(2026, 9, 27, 0, 5).getTime(), now)).toBe('00:05')
    expect(formatStart(new Date(2026, 9, 27, 19, 30).getTime(), now)).toBe('19:30')
    expect(formatStart(new Date(2026, 9, 28, 0, 0).getTime(), now)).toBe('明天 00:00')
    expect(formatStart(new Date(2026, 9, 28, 1, 0).getTime(), now)).toBe('明天 01:00')
    expect(formatStart(new Date(2026, 9, 26, 23, 0).getTime(), now)).toBe('昨天 23:00')
    expect(formatStart(new Date(2026, 9, 30, 9, 5).getTime(), now)).toBe('10月30日 09:05')
  })

  it('formats UTC offsets and detects non-Beijing system timezones', () => {
    const spy = { restore: () => {} }
    const original = Date.prototype.getTimezoneOffset
    spy.restore = () => { Date.prototype.getTimezoneOffset = original }
    try {
      Date.prototype.getTimezoneOffset = () => -480
      expect(formatUtcOffset(at)).toBe('UTC+8')
      expect(isBeijingTimeZone(at)).toBe(true)

      Date.prototype.getTimezoneOffset = () => -600
      expect(formatUtcOffset(at)).toBe('UTC+10')
      expect(isBeijingTimeZone(at)).toBe(false)

      Date.prototype.getTimezoneOffset = () => 0
      expect(formatUtcOffset(at)).toBe('UTC+0')
      expect(isBeijingTimeZone(at)).toBe(false)

      Date.prototype.getTimezoneOffset = () => 300
      expect(formatUtcOffset(at)).toBe('UTC-5')

      Date.prototype.getTimezoneOffset = () => -330
      expect(formatUtcOffset(at)).toBe('UTC+5:30')
    } finally {
      spy.restore()
    }
  })

  it('computes real-time stale and overnight thresholds from fetchedAt', () => {
    const fresh = schedule([])
    expect(isScheduleStale(fresh, at + SCHEDULE_STALE_MS)).toBe(false)
    expect(isScheduleStale(fresh, at + SCHEDULE_STALE_MS + 1)).toBe(true)
    expect(isScheduleOvernight(fresh, at + SCHEDULE_OVERNIGHT_MS)).toBe(false)
    expect(isScheduleOvernight(fresh, at + SCHEDULE_OVERNIGHT_MS + 1)).toBe(true)
  })

  it('steps silent refresh cooldown 500ms -> 1s -> 3s and resets after 10s idle', () => {
    const throttle = createRefreshThrottle()
    expect(throttle.tryAcquire(0)).toBeTypeOf('function')
    expect(throttle.tryAcquire(499)).toBeNull()
    expect(throttle.tryAcquire(500)).toBeTypeOf('function')
    expect(throttle.tryAcquire(1_499)).toBeNull()
    expect(throttle.tryAcquire(1_500)).toBeTypeOf('function')
    expect(throttle.tryAcquire(4_499)).toBeNull()
    expect(throttle.tryAcquire(4_500)).toBeTypeOf('function')
    expect(throttle.tryAcquire(7_499)).toBeNull()
    // 10s without clicks resets back to the 500ms step.
    expect(throttle.tryAcquire(17_500)).toBeTypeOf('function')
    expect(throttle.tryAcquire(17_999)).toBeNull()
    expect(throttle.tryAcquire(18_000)).toBeTypeOf('function')
  })
})

describe('the event path sent to main', () => {
  it('is the Liquipedia path without the site or the stage anchor, the same for both stages', () => {
    const [group] = groupEvents({ matches: [match('a'), match('b', { tournament: { ...match('b').tournament, url: 'https://liquipedia.net/counterstrike/PGL/2026/Masters#Final' } })] } as Cs2Schedule)
    expect(eventPath(group)).toBe('/counterstrike/PGL/2026/Masters')
    expect(eventPath({ key: 'https://liquipedia.net/counterstrike/Regional_Cup/2026/Kraków_Final' })).toBe('/counterstrike/Regional_Cup/2026/Krak%C3%B3w_Final')
  })
  it('is null for an event known only by name, another site or no event', () => {
    expect(eventPath({ key: 'Some Cup' })).toBeNull()
    expect(eventPath({ key: 'https://example.com/counterstrike/PGL' })).toBeNull()
    expect(eventPath({ key: 'https://liquipedia.net/dota2/PGL' })).toBeNull()
    expect(eventPath(undefined)).toBeNull()
  })
})
