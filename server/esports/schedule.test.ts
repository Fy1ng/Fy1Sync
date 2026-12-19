import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fixture from './fixtures/liquipedia-matches.json'
import tickerFixture from './fixtures/liquipedia-match-ticker.json'
import { currentMatches, parseSchedule, ScheduleFormatError } from './parser'
import { CHANNEL_RETRY_MS, EsportsService, PARSE_INTERVAL_MS, SCHEDULE_TTL_MS, TITLE_TTL_MS, TIER_TTL_MS, TIER_NULL_TTL_MS, TIER_RETRY_MS, scheduleArguments, streamTitleArguments, titleStage } from './schedule'
import { normalizeTournamentPath } from './tiers'
import { LIQUIPEDIA_INTERVAL_MS } from './liquipediaRateLimit'
import type { TeamLogoCache } from './teamLogos'
import { DEFAULT_PROXY_HOSTS, hostAllowed, metadataConfig } from '../config'
import { liquipediaConfig } from './metadataIo'
import type { StreamTitleInput } from './types'

const NOW = Date.parse('2026-10-26T20:00:00Z')
const youtube: StreamTitleInput = { platform: 'youtube', channel: 'PGL', videoId: 'sx5tneE-ILg' }
const twitch: StreamTitleInput = { platform: 'twitch', channel: 'PGL_CS2', videoId: null }
const response = (value: unknown = fixture) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
const change = (from: string, to: string) => ({ parse: { text: { '*': fixture.parse.text['*'].replace(from, to) } } })

describe('Liquipedia fixture parsing', () => {
  it('reads the current ticker cards with their scores, stages, dynamic team names and icons', () => {
    const logos = new Map<string, string>()
    const matches = parseSchedule(tickerFixture, logos)
    expect(matches).toHaveLength(7)
    expect(matches[0]).toMatchObject({ startsAt: 1795165200000, state: 'upcoming', score: null, bestOf: 3, streams: [],
      teams: [{ name: 'EYEBALLERS', short: 'EYE' }, { name: 'WOPA Esport', short: 'WOPA' }],
      tournament: { name: 'United21 Season 58', stage: 'Playoffs', tier: null,
        url: 'https://liquipedia.net/counterstrike/United21/Season_58#Playoffs' } })
    expect(matches[1]).toMatchObject({ bestOf: 5, tournament: { stage: null }, teams: [{ name: 'Sangal Esports' }, { name: 'TBD', short: null }] })
    expect(matches[2]).toMatchObject({ bestOf: 1, tournament: { name: 'PGL Major Singapore 2026', stage: 'Round 1' } })
    expect(matches[3]).toMatchObject({ state: 'finished', score: [1, 2] })
    expect(matches[4]).toMatchObject({ state: 'finished', score: [2, 1], tournament: { stage: 'Group B' }, streams: [] })
    expect(matches[5]).toMatchObject({ state: 'finished', score: null, teams: [{ short: 'NAVI Jr.' }, { short: null }] })
    expect(matches[6]!.teams[0]).toMatchObject({ name: 'Aimclub (Romanian team)', short: 'Aimclub' })
    expect(logos.get(`${matches[0]!.id}:1`)).toMatch(/darkmode/i)
    expect(logos.get(`${matches[2]!.id}:event`)).toMatch(/darkmode/i)
  })
  it('retains a live score and supported stream in a synthetic ticker variation', () => {
    const html = tickerFixture.parse.text['*'].replace('</span></div><div></div></div>', '</span></div><div>0</div></div>')
      .replace('</span></div><div></div></div>', '</span></div><div>1</div></div>')
      .replaceAll('/kick/United21', '/youtube/United21/sx5tneE-ILg')
    expect(parseSchedule({ parse: { text: { '*': html } } })[0]).toMatchObject({ state: 'live', score: [0, 1],
      streams: [{ platform: 'youtube', url: 'https://www.youtube.com/watch?v=sx5tneE-ILg' }] })
  })
  it('reads real live, upcoming, TBD and finished matches, with stable identities and their stream entries', () => {
    const matches = parseSchedule(fixture)
    expect(matches).toHaveLength(9)
    expect(matches[0]).toMatchObject({ startsAt: 1793032200000, state: 'live', teams: [{ name: 'G2 Esports', short: 'G2' }, { name: 'DENDELE CS', short: 'DENDELE' }],
      score: [0, 1], bestOf: 3, tournament: { name: 'PGL Masters Bucharest 2026', stage: 'Round 3', tier: null, url: 'https://liquipedia.net/counterstrike/PGL/2026/Masters#Round_3', logo: null } })
    // A Twitch entry is a registry name; its channel is matched later. A YouTube link with its video plays as given.
    expect(matches[0]!.streams).toEqual([
      { platform: 'twitch', entry: 'PGL_CS2', channel: null, url: null, missing: 'finding', videoId: null },
      { platform: 'youtube', entry: 'PGL', channel: null, url: 'https://www.youtube.com/watch?v=sx5tneE-ILg', missing: null, videoId: 'sx5tneE-ILg' },
    ])
    expect(matches[1]!.streams[0]!.entry).toBe('PGL')
    expect(matches[2]).toMatchObject({ state: 'upcoming', score: null, teams: [{ name: 'FlyQuest' }, { name: 'StaQued', short: null }] })
    expect(matches[4]).toMatchObject({ teams: [{ name: 'TBD', short: null }, { name: 'TBD', short: null }] })
    expect(matches[6]).toMatchObject({ state: 'finished', score: [0, 2] })
    expect(matches[7]!.teams[0]).toEqual({ name: 'Group B 2nd Place', short: null, logo: null })
    expect(matches[8]!.teams[1]).toEqual({ name: 'TBD', short: null, logo: null })
    expect(parseSchedule(fixture).map(m => m.id)).toEqual(matches.map(m => m.id))
  })
  it('does not invent tiers from page-wide filter buttons, but reads per-match attributes', () => {
    const actual = parseSchedule(fixture)
    expect(actual.every(match => match.tournament.tier === null)).toBe(true)
    const enriched = change('class="match-info"', 'class="match-info" data-filter-group="filterbuttons-liquipediatier" data-filter-category="1"')
    expect(parseSchedule(enriched)[0]!.tournament.tier).toBe(1)
  })
  it('never makes a channel address out of an entry: without a video it waits for its channel, and Kick is dropped', () => {
    const result = parseSchedule(change('/youtube/PGL/sx5tneE-ILg', '/youtube/PGL'))[0]!
    expect(result.streams[1]).toMatchObject({ entry: 'PGL', videoId: null, url: null, missing: 'finding' })
    expect(result.streams).toHaveLength(2)
  })
  it('keeps a match whose entry is a name no channel could have', () => {
    const matches = parseSchedule(change('/twitch/PGL_CS2"', '/twitch/PGL_Dota_2_(English)"'))
    expect(matches).toHaveLength(9)
    expect(matches[0]!.streams[0]).toMatchObject({ entry: 'PGL_Dota_2_(English)', url: null })
  })
  it('takes the event icon from the tournament box, dark theme first at twice the size, apart from the crests', () => {
    const logos = new Map<string, string>()
    const [first] = parseSchedule(fixture, logos)
    expect(logos.get(`${first!.id}:event`)).toBe('/commons/images/thumb/b/b1/PGL_Masters_Bucharest_2026_icon_darkmode.png/100px-PGL_Masters_Bucharest_2026_icon_darkmode.png')
    expect(logos.get(`${first!.id}:0`)).not.toContain('PGL_Masters')
    // One icon for every theme.
    const iem = parseSchedule(fixture, logos).at(-1)!
    expect(logos.get(`${iem.id}:event`)).toMatch(/\/100px-Intel_Extreme_Masters_2022_icon_allmode\.png$/)
  })
  it.each([
    ['match-info-header-opponent', 'removed-opponent'], ['match-info-header-scoreholder-upper', 'removed-score'],
    ['data-timestamp="1793032200"', 'data-timestamp="wrong"'], ['PGL/sx5tneE-ILg', 'PGL/bad'],
  ])('skips just the one match whose required selector or value changes, and says so: %s', (from, to) => {
    const skipped: string[] = []
    const matches = parseSchedule(change(from, to), undefined, (selector) => skipped.push(selector))
    expect(matches).toHaveLength(8)
    expect(matches.map(m => m.id)).toEqual(parseSchedule(fixture).slice(1).map(m => m.id))
    expect(skipped).toHaveLength(1)
  })
  it.each([['match-info-header-scoreholder-upper', 'removed-score'], ['timer-object', 'removed-timer']])(
    'rejects the whole response when every match changes (selector drift): %s', (from, to) => {
      const drifted = { parse: { text: { '*': fixture.parse.text['*'].replaceAll(from, to) } } }
      expect(() => parseSchedule(drifted)).toThrow(ScheduleFormatError)
    })
  it('reads an empty scoreboard (both cells blank, the divider left) as no score yet', () => {
    const blank = change(
      /<span class="match-info-header-scoreholder-upper">.*?<\/span><span class="match-info-header-scoreholder-lower">/s.exec(fixture.parse.text['*'])![0],
      '<span class="match-info-header-scoreholder-upper"><span class="match-info-header-scoreholder-score"></span>'
        + '<span class="match-info-header-scoreholder-divider">:</span><span class="match-info-header-scoreholder-score"></span>'
        + '</span><span class="match-info-header-scoreholder-lower">')
    const matches = parseSchedule(blank)
    expect(matches).toHaveLength(9)
    expect(matches[0]).toMatchObject({ score: null, bestOf: 3 })
  })
  it('rejects non-API data and an empty unknown layout', () => {
    expect(() => parseSchedule('<html>error</html>')).toThrow('赛程格式已变化，暂时无法读取')
    expect(() => parseSchedule({ parse: { text: { '*': '<p>Changed markup</p>' } } })).toThrow(ScheduleFormatError)
  })
  it('filters inclusive -12h/+48h and sorts live first, then by start time', () => {
    const base = parseSchedule(fixture)[0]!
    const matches = [
      { ...base, id: 'old', startsAt: NOW - 12 * 3600_000 - 1 },
      { ...base, id: 'early', state: 'finished' as const, startsAt: NOW - 12 * 3600_000 },
      { ...base, id: 'live', startsAt: NOW },
      { ...base, id: 'last', state: 'upcoming' as const, startsAt: NOW + 48 * 3600_000 },
      { ...base, id: 'future', startsAt: NOW + 48 * 3600_000 + 1 },
    ]
    expect(currentMatches(matches, NOW).map(m => m.id)).toEqual(['live', 'early', 'last'])
  })
})

describe('shared schedule service', () => {
  let directory: string, now: number
  const services: EsportsService[] = []
  function create(request = vi.fn<typeof fetch>().mockImplementation(async () => response())) {
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', logos: null, request, now: () => now, resolve: async () => ['93.184.216.34'], log: () => {} })
    services.push(service); return { service, request }
  }
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'fy1sync-esports-')); now = NOW })
  afterEach(async () => { await Promise.all(services.splice(0).map(service => service.dispose())); await rm(directory, { recursive: true, force: true }) })

  it('coalesces windows, persists successful data and honors five-minute caching', async () => {
    const { service, request } = create()
    const replies = await Promise.all(Array.from({ length: 8 }, () => service.getCs2Schedule()))
    expect(request).toHaveBeenCalledTimes(1)
    expect(replies.every(reply => reply.stale === false && reply.matches.length > 0)).toBe(true)
    replies[0]!.matches.length = 0
    expect(replies[1]!.matches.length).toBeGreaterThan(0)
    const stored = JSON.parse(await readFile(join(directory, 'events', 'liquipedia.json'), 'utf8'))
    expect(stored.fetchedAt).toBe(NOW)
    now += SCHEDULE_TTL_MS - 1
    await service.getCs2Schedule()
    expect(request).toHaveBeenCalledTimes(1)
    now++
    await service.getCs2Schedule()
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('preserves the original Liquipedia 429 fields without leaking authentication', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      error: { code: 'ratelimited', info: 'RateLimited: Please retry later', authentication: 'LP_AUTH_SECRET' },
    }, { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '30' } }))
    const { service } = create(request)
    const result = await service.getCs2Schedule({ refresh: true })
    expect(result).toMatchObject({ stale: true, matches: [], errorDetail: { status: 429, statusText: 'Too Many Requests',
      retryAfter: '30', upstream: { error: { code: 'ratelimited', info: 'RateLimited: Please retry later' } } } })
    expect(JSON.stringify(result)).not.toContain('LP_AUTH_SECRET')
    expect(request).toHaveBeenCalledOnce()
  })
  it('preserves an upstream JSON error even when its HTTP status is 200', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ error: { code: 'ratelimited', info: 'Retry after 30 seconds' } }))
    const { service } = create(request)
    expect(await service.getCs2Schedule()).toMatchObject({ stale: true, errorDetail: {
      upstream: { code: 'ratelimited', info: 'Retry after 30 seconds' } } })
  })
  it('honors 30 seconds for forced refresh and a separate service after restart', async () => {
    const { service, request } = create()
    await service.getCs2Schedule({ refresh: true })
    const second = create()
    now += PARSE_INTERVAL_MS - 1
    await Promise.all([service.getCs2Schedule({ refresh: true }), second.service.getCs2Schedule({ refresh: true })])
    expect(request).toHaveBeenCalledTimes(1)
    expect(second.request).not.toHaveBeenCalled()
    now++
    await second.service.getCs2Schedule({ refresh: true })
    expect(second.request).toHaveBeenCalledTimes(1)
  })
  it('renders the ticker from text, so a stale page cache is not what comes back', async () => {
    const { service, request } = create()
    await service.getCs2Schedule()
    const url = new URL(String(request.mock.calls[0]![0]))
    expect(Object.fromEntries(url.searchParams)).toEqual({
      action: 'parse', format: 'json', prop: 'text', title: 'Liquipedia:Matches', text: '{{Liquipedia:Matches}}',
    })
    expect(url.searchParams.has('page')).toBe(false)
  })
  it('says when a refresh held back by the 30-second parse limit may run, without failing', async () => {
    const { service, request } = create()
    await service.getCs2Schedule({ refresh: true })
    now += 10_000
    const refused = await service.getCs2Schedule({ refresh: true })
    expect(request).toHaveBeenCalledTimes(1)
    expect(refused).toMatchObject({ refreshAt: NOW + PARSE_INTERVAL_MS, stale: false })
    expect(refused.error).toBeUndefined()
    expect(refused.matches.length).toBeGreaterThan(0)
    now = NOW + PARSE_INTERVAL_MS
    const fresh = await service.getCs2Schedule({ refresh: true })
    expect(request).toHaveBeenCalledTimes(2)
    expect(fresh.refreshAt).toBeUndefined()
  })
  it('a refused refresh with nothing cached still says when to try again', async () => {
    const first = create()
    await first.service.getCs2Schedule({ refresh: true })
    await rm(join(directory, 'events', 'liquipedia.json'))
    const second = create()
    now += 5_000
    expect(await second.service.getCs2Schedule({ refresh: true })).toMatchObject({
      matches: [], stale: true, error: expect.any(String), refreshAt: NOW + PARSE_INTERVAL_MS,
    })
    expect(second.request).not.toHaveBeenCalled()
  })
  it('waits out the shared 2-second slot instead of refusing the parse', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { service, request } = create()
      // Another Liquipedia request (a crest, a tier query) took the shared slot just now.
      await mkdir(join(directory, 'events'), { recursive: true })
      await writeFile(join(directory, 'events', 'liquipedia-http-attempt.json'), JSON.stringify({ at: now }))
      const pending = service.getCs2Schedule({ refresh: true })
      await vi.advanceTimersByTimeAsync(LIQUIPEDIA_INTERVAL_MS - 1)
      expect(request).not.toHaveBeenCalled()
      now += LIQUIPEDIA_INTERVAL_MS
      await vi.advanceTimersByTimeAsync(1)
      const result = await pending
      expect(request).toHaveBeenCalledTimes(1)
      expect(result.refreshAt).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
  it('only dispatches once when two services race on the same empty directory', async () => {
    const first = create(), second = create()
    await Promise.all([first.service.getCs2Schedule({ refresh: true }), second.service.getCs2Schedule({ refresh: true })])
    expect(first.request.mock.calls.length + second.request.mock.calls.length).toBe(1)
  })
  it('refuses a redirect response without sending a second Liquipedia parse request', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => new Response('', { status: 302, headers: { location: 'https://liquipedia.net/counterstrike/api.php?action=parse' } }))
    const { service } = create(request)
    expect(await service.getCs2Schedule()).toMatchObject({ stale: true, matches: [], error: expect.any(String) })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('keeps failures in the request budget and returns the last cache as stale', async () => {
    const { service, request } = create()
    await service.getCs2Schedule()
    now += SCHEDULE_TTL_MS
    request.mockRejectedValueOnce(new Error('offline'))
    const failed = await service.getCs2Schedule({ refresh: true })
    expect(failed).toMatchObject({ fetchedAt: NOW, stale: true, error: expect.any(String) })
    expect(failed.matches.length).toBeGreaterThan(0)
    await service.getCs2Schedule({ refresh: true })
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('returns an old disk cache immediately on cold start while one background refresh runs', async () => {
    await create().service.getCs2Schedule()
    now += SCHEDULE_TTL_MS
    let release!: (value: Response) => void
    const request = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => { release = resolve }))
    const second = create(request)
    const old = await second.service.getCs2Schedule()
    expect(old).toMatchObject({ fetchedAt: NOW, stale: true })
    for (let i = 0; i < 10 && !release; i++) await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
    release(response())
    expect((await second.service.getCs2Schedule()).fetchedAt).toBe(now)
  })
  it('does not defeat the limit when the system clock moves backwards', async () => {
    const { service, request } = create()
    await service.getCs2Schedule()
    now -= 60_000
    await service.getCs2Schedule({ refresh: true })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('returns the format error and no matches when the layout has drifted', async () => {
    const drifted = { parse: { text: { '*': fixture.parse.text['*'].replaceAll('match-info-header-opponent', 'wrong') } } }
    const request = vi.fn<typeof fetch>().mockImplementation(async () => response(drifted))
    const { service } = create(request)
    const result = await service.getCs2Schedule()
    expect(result).toMatchObject({ stale: true, error: '赛程格式已变化，暂时无法读取', matches: [] })
  })
  it('keeps the other matches and logs the one it skipped', async () => {
    const log = vi.fn()
    const request = vi.fn<typeof fetch>().mockImplementation(async () => response(change('match-info-header-opponent', 'wrong')))
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', logos: null, request, now: () => now, resolve: async () => ['93.184.216.34'], log })
    services.push(service)
    const result = await service.getCs2Schedule()
    expect(result.error).toBeUndefined()
    expect(result.matches.length).toBeGreaterThan(0)
    expect(log).toHaveBeenCalledWith('Liquipedia match skipped: .match-info-header-opponent')
  })
  it('uses the identified User-Agent, gzip and metadata-only allowlist', async () => {
    const { service, request } = create()
    await service.getCs2Schedule()
    expect(request.mock.calls[0]![1]?.headers).toMatchObject({ 'User-Agent': 'Fy1Sync/0.1.3 (local desktop app; sync@fy1ng.cn)', 'Accept-Encoding': 'gzip' })
    expect(hostAllowed('liquipedia.net', metadataConfig().hosts)).toBe(false)
    expect(hostAllowed('liquipedia.net', liquipediaConfig().hosts)).toBe(true)
    expect(hostAllowed('liquipedia.net', DEFAULT_PROXY_HOSTS)).toBe(false)
    expect(request.mock.calls[0]![1]?.redirect).toBe('manual')
  })
  it('fails closed on a corrupt persisted reservation', async () => {
    const { service, request } = create()
    await service.getCs2Schedule()
    await writeFile(join(directory, 'events', 'liquipedia-attempt.json'), '{broken')
    now += SCHEDULE_TTL_MS
    await service.getCs2Schedule({ refresh: true })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('deduplicates titles, reads oEmbed/GQL independently and caches each for two minutes', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async input => String(input).includes('oembed')
      ? response({ title: '[B] G2 vs DENDELE - Round 3' }) : response({ data: { user: { stream: { title: 'Main Stage: final', type: 'live' } } } }))
    const { service } = create(request)
    const results = await service.getStreamTitles({ streams: [youtube, twitch, youtube] })
    expect(results).toEqual([{ ...youtube, title: '[B] G2 vs DENDELE - Round 3', stage: 'B', live: null },
      { ...twitch, title: 'Main Stage: final', stage: '主舞台', live: true }])
    now += TITLE_TTL_MS - 1
    await service.getStreamTitles({ streams: [youtube, twitch] })
    expect(request).toHaveBeenCalledTimes(2)
    now++
    await service.getStreamTitles({ streams: [youtube] })
    expect(request).toHaveBeenCalledTimes(3)
  })
  it('isolates a title failure and reports Twitch offline without claiming YouTube is live', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async input => {
      if (String(input).includes('oembed')) throw new Error('offline')
      return response({ data: { user: { stream: null } } })
    })
    const { service } = create(request)
    const results = await service.getStreamTitles({ streams: [youtube, twitch, { ...youtube, videoId: null }] })
    expect(results.map(r => [r.title, r.live])).toEqual([[null, null], [null, false], [null, null]])
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('reads Huya room titles directly, distinguishes offline/replay (including long brackets) from live, cancels error bodies and blocks private DNS / HTTP downgrades', async () => {
    const huyaHtml = (room: number, nick: string, introduction: string, state: 'ON' | 'OFF' | 'REPLAY' = 'ON') =>
      `<script>var TT_ROOM_DATA = ${JSON.stringify({ state, profileRoom: room, introduction })};`
      + `var hyPlayerConfig = { stream: ${JSON.stringify({ data: [{ gameLiveInfo: { nick, introduction }, gameStreamInfoList: [] }], vMultiStreamInfo: [] })} };</script>`
    const cancelled = vi.fn(async () => {})
    const request = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = String(input)
      if (url === 'https://www.huya.com/825801') return new Response(huyaHtml(825801, '完美世界电竞频道一', 'Spirit vs Nemiga PGL新加坡Major2026 Stage3'))
      if (url === 'https://www.huya.com/825802') return new Response(huyaHtml(825802, '完美世界电竞频道二', '【赛事回放】MOUZ vs 100T'))
      if (url === 'https://www.huya.com/825803') return new Response(huyaHtml(825803, '官方频道', '未开播', 'OFF'))
      if (url === 'https://www.huya.com/825805') return new Response(null, { status: 302, headers: { location: 'http://www.huya.com/825801' } })
      return new Response(new ReadableStream({ cancel: cancelled }), { status: 500 })
    })
    const { service } = create(request)
    const results = await service.getStreamTitles({ streams: [
      { platform: 'huya', channel: '825801', videoId: null },
      { platform: 'huya', channel: '825802', videoId: null },
      { platform: 'huya', channel: '825803', videoId: null },
      { platform: 'huya', channel: '825804', videoId: null },
      { platform: 'huya', channel: '825805', videoId: null },
    ] })
    expect(results).toEqual([
      { platform: 'huya', channel: '825801', videoId: null, title: 'Spirit vs Nemiga PGL新加坡Major2026 Stage3', stage: '主舞台', live: true },
      { platform: 'huya', channel: '825802', videoId: null, title: null, stage: null, live: false },
      { platform: 'huya', channel: '825803', videoId: null, title: null, stage: null, live: false },
      { platform: 'huya', channel: '825804', videoId: null, title: null, stage: null, live: null },
      { platform: 'huya', channel: '825805', videoId: null, title: null, stage: null, live: null },
    ])
    expect(cancelled).toHaveBeenCalledOnce()

    // Loopback/private DNS answers must never reach fetch for Huya room titles.
    const privateFetch = vi.fn<typeof fetch>()
    const privateService = new EsportsService({
      userDataDir: directory, version: '0.1.3', logos: null, request: privateFetch, now: () => now,
      resolve: async () => ['127.0.0.1'], log: () => {},
    })
    services.push(privateService)
    expect(await privateService.getStreamTitles({ streams: [{ platform: 'huya', channel: '825801', videoId: null }] }))
      .toEqual([{ platform: 'huya', channel: '825801', videoId: null, title: null, stage: null, live: null }])
    expect(privateFetch).not.toHaveBeenCalled()

    // Transparent-proxy Fake-IPv6 pools pass even when allowPrivate is disabled.
    const fakeV6Fetch = vi.fn<typeof fetch>(async () => new Response(huyaHtml(825801, '官方频道一', 'Major Live', 'ON')))
    const fakeV6Service = new EsportsService({
      userDataDir: directory, version: '0.1.3', logos: null, request: fakeV6Fetch, now: () => now,
      resolve: async () => ['fc00::1', 'fdfe:dcba:9876::1'], log: () => {},
    })
    services.push(fakeV6Service)
    expect(await fakeV6Service.getStreamTitles({ streams: [{ platform: 'huya', channel: '825801', videoId: null }] }))
      .toEqual([{ platform: 'huya', channel: '825801', videoId: null, title: 'Major Live', stage: '主舞台', live: true }])
    expect(fakeV6Fetch).toHaveBeenCalledTimes(1)
  })
  it('limits concurrent title requests across calls to four', async () => {
    let active = 0, peak = 0
    const pending: Array<() => void> = []
    const request = vi.fn<typeof fetch>().mockImplementation(async () => {
      active++; peak = Math.max(peak, active)
      await new Promise<void>(resolve => pending.push(resolve))
      active--; return response({ title: 'Stream A - final' })
    })
    const { service } = create(request)
    const inputs = Array.from({ length: 12 }, (_, i) => ({ ...youtube, videoId: `abcdefghij${i.toString(16)}` }))
    const result = service.getStreamTitles({ streams: inputs })
    for (let group = 0; group < 3; group++) {
      for (let tick = 0; tick < 30 && pending.length < 4; tick++) await new Promise(resolve => setImmediate(resolve))
      expect(pending).toHaveLength(4)
      pending.splice(0).forEach(release => release())
    }
    expect(await result).toHaveLength(12)
    expect(peak).toBe(4)
  })
})

describe('background tournament query cache', () => {
  let directory: string
  const services: EsportsService[] = []
  const calls: Array<{ action: string; at: number; titles: string[] }> = []
  const events: Array<{ topic: string; data: { type: string }; at: number }> = []
  let resolveTier: (title: string) => number | null
  let broken: boolean
  function create(logos: TeamLogoCache | null = null, payload: unknown = fixture) {
    const request = vi.fn<typeof fetch>().mockImplementation(async input => {
      const params = new URL(String(input)).searchParams
      const action = params.get('action')!, titles = params.get('titles')?.split('|') ?? []
      calls.push({ action, at: Date.now(), titles })
      if (action === 'parse') return response(payload)
      if (broken) throw new Error('offline')
      return response({ query: { pages: titles.map(title => {
        const tier = resolveTier(title)
        return { title, categories: [{ title: 'Category:Tournaments' },
          ...(tier === null ? [] : [{ title: `Category:${'SABC'[tier - 1]}-Tier Tournaments` }])] }
      }) } })
    })
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', request, logos,
      resolve: async () => ['93.184.216.34'], log: () => {}, onEvent: event => events.push({ ...event, at: Date.now() }) })
    services.push(service)
    return { service, request }
  }
  const stored = async () => JSON.parse(await readFile(join(directory, 'events', 'tiers.json'), 'utf8'))
  const tierPaths = () => [...new Set(currentMatches(parseSchedule(fixture), NOW).map(match => normalizeTournamentPath(match.tournament.url)!))]
  const seed = async (tier: number | null, fetchedAt = Date.now()) => {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(directory, 'events'), { recursive: true })
    await writeFile(join(directory, 'events', 'tiers.json'), JSON.stringify({ schema: 4,
      entries: Object.fromEntries([...new Set(parseSchedule(fixture).map(match => normalizeTournamentPath(match.tournament.url)!))].map(path => [path, { tier, fetchedAt }])) }))
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'fy1sync-tq-'))
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    calls.length = 0; events.length = 0; broken = false; resolveTier = () => 1
  })
  afterEach(async () => {
    await Promise.all(services.splice(0).map(service => service.dispose()))
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })
  it('returns before enrichment, queries at two seconds and emits the changed schedule event', async () => {
    const { service } = create()
    const first = await service.getCs2Schedule()
    expect(first.matches.every(match => match.tournament.tier === null)).toBe(true)
    expect(calls.map(call => call.action)).toEqual(['parse'])
    await vi.advanceTimersByTimeAsync(LIQUIPEDIA_INTERVAL_MS - 1)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.map(call => call.action)).toEqual(['parse', 'query'])
    expect(calls[1]!.titles.sort()).toEqual(tierPaths().sort())
    const enriched = await service.getCs2Schedule()
    expect(enriched.matches.every(match => match.tournament.tier === 1)).toBe(true)
    expect(enriched.fetchedAt).toBe(first.fetchedAt)
    expect(first.matches[0]!.tournament.tier).toBeNull()
    expect(events).toEqual([{ topic: 'cs2-schedule', data: { type: 'tiers-updated' }, at: NOW + 2_000 }])
    expect((await stored()).schema).toBe(4)
  })
  it.each([[1, TIER_TTL_MS], [null, TIER_NULL_TTL_MS]] as const)('expires %s results at their exact TTL and keeps fresh entries across restarts', async (tier, ttl) => {
    await seed(tier)
    resolveTier = () => tier
    const { service } = create()
    await service.getCs2Schedule()
    // This case checks persistent tier expiry across restarts, not hundreds of background schedule writes.
    await service.dispose()
    vi.setSystemTime(NOW + ttl - 1)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(0)
    const next = create()
    await next.service.getCs2Schedule()
    // A stale schedule may refresh independently; no tier query until its own TTL.
    expect(calls.filter(call => call.action === 'query')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2_001)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(1)
    expect(events).toHaveLength(0)
  })
  it('makes no tier request when all current paths are fresh and replaces older schemas', async () => {
    await seed(3)
    const first = create()
    expect((await first.service.getCs2Schedule()).matches.every(match => match.tournament.tier === 3)).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(1)
    await first.service.dispose()
    for (const legacy of [
      { schema: 1, nextPage: 0, pages: {} },
      { schema: 2, entries: { 'PGL/2026/Masters': { tier: null, fetchedAt: NOW } } },
    ]) {
      calls.length = 0
      await writeFile(join(directory, 'events', 'tiers.json'), JSON.stringify(legacy))
      await rm(join(directory, 'events', 'liquipedia.json'), { force: true })
      await rm(join(directory, 'events', 'liquipedia-attempt.json'), { force: true })
      await rm(join(directory, 'events', 'liquipedia-http-attempt.json'), { force: true })
      const next = create()
      expect((await next.service.getCs2Schedule()).matches.every(match => match.tournament.tier === null)).toBe(true)
      await vi.advanceTimersByTimeAsync(2_000)
      expect((await stored()).schema).toBe(4)
      expect(calls.filter(call => call.action === 'query')).toHaveLength(1)
      await next.service.dispose()
    }
    // Schema 3 preserves known tiers immediately for resilience while backfilling Major metadata to schema 4.
    calls.length = 0
    await writeFile(join(directory, 'events', 'tiers.json'), JSON.stringify({
      schema: 3,
      entries: { 'PGL/2026/Masters': { tier: 2, fetchedAt: NOW } },
    }))
    await rm(join(directory, 'events', 'liquipedia.json'), { force: true })
    await rm(join(directory, 'events', 'liquipedia-attempt.json'), { force: true })
    await rm(join(directory, 'events', 'liquipedia-http-attempt.json'), { force: true })
    const migrated = create()
    expect((await migrated.service.getCs2Schedule()).matches.find(m => m.tournament.url.includes('PGL/2026/Masters'))?.tournament.tier).toBe(2)
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await stored()).schema).toBe(4)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(1)
    await migrated.service.dispose()
  })
  it('inherits the parent tournament tier and Major status for an existing stage subpage such as PGL Major Singapore Stage 1', async () => {
    vi.setSystemTime(1795496400_000)
    const request = vi.fn<typeof fetch>(async input => {
      const params = new URL(String(input)).searchParams
      if (params.get('action') === 'parse') return response(tickerFixture)
      const titles = params.get('titles')!.split('|')
      return response({ query: {
        normalized: titles.includes('PGL/2026/Singapore/Stage_1') ? [{ from: 'PGL/2026/Singapore/Stage_1', to: 'PGL/2026/Singapore/Stage 1' }] : [],
        pages: titles.map(title => title === 'PGL/2026/Singapore/Stage_1'
          ? { title: 'PGL/2026/Singapore/Stage 1', categories: [{ title: 'Category:Pages storing into original match table' }] }
          : { title, categories: [
            { title: 'Category:Tournaments' },
            { title: title === 'PGL/2026/Singapore' ? 'Category:S-Tier Tournaments' : 'Category:C-Tier Tournaments' },
            ...(title === 'PGL/2026/Singapore' ? [{ title: 'Category:Valve Sponsored Tournaments' }] : []),
          ] }),
      } })
    })
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', request, logos: null,
      resolve: async () => ['93.184.216.34'], log: () => {}, onEvent: event => events.push({ ...event, at: Date.now() }) })
    services.push(service)
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(4_000)
    const major = (await service.getCs2Schedule()).matches.find(item => item.tournament.name === 'PGL Major Singapore 2026')
    expect(major?.tournament.tier).toBe(1)
    expect(major?.tournament.major).toBe(true)
    expect((await stored()).entries['PGL/2026/Singapore/Stage_1']).toMatchObject({ tier: 1, major: true })
  })
  it('retains old values on failure and retries the same paths only after five minutes', async () => {
    await seed(2, NOW - TIER_TTL_MS)
    broken = true
    const { service } = create()
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await service.getCs2Schedule()).matches.every(match => match.tournament.tier === 2)).toBe(true)
    const value = await stored()
    expect(value.entries[tierPaths()[0]!]).toMatchObject({ tier: 2, fetchedAt: NOW - TIER_TTL_MS, retryAt: NOW + 2_000 + TIER_RETRY_MS })
    await vi.advanceTimersByTimeAsync(TIER_RETRY_MS - 1)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(1)
    broken = false; resolveTier = () => 4
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(2)
    expect((await stored()).entries[tierPaths()[0]!]).toMatchObject({ tier: 4, fetchedAt: Date.now() })
    expect(events).toHaveLength(1)
  })
  it('negative-caches a first failure without inventing a successful null lookup', async () => {
    broken = true
    const { service } = create()
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await stored()).entries[tierPaths()[0]!]).toMatchObject({ tier: null, fetchedAt: null, retryAt: NOW + 2_000 + TIER_RETRY_MS })
    expect(events).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(TIER_RETRY_MS)
    expect(calls.filter(call => call.action === 'query')).toHaveLength(2)
  })
  it('does not emit unchanged results and does emit a known tier becoming unknown', async () => {
    await seed(1, NOW - TIER_TTL_MS)
    const { service } = create()
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(events).toHaveLength(0)
    await seed(1, Date.now() - TIER_TTL_MS)
    resolveTier = () => null
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(events.map(event => event.data.type)).toEqual(['tiers-updated'])
    expect((await service.getCs2Schedule()).matches[0]!.tournament.tier).toBeNull()
  })
  it('queries only expired paths and preserves unrelated cached entries', async () => {
    await seed(4)
    const value = await stored(), paths = tierPaths()
    value.entries[paths[0]!].fetchedAt = NOW - TIER_TTL_MS
    value.entries['Unrelated/2026'] = { tier: 3, fetchedAt: NOW }
    value.entries[paths[1]!] = { invalid: true }
    await writeFile(join(directory, 'events', 'tiers.json'), JSON.stringify(value))
    const { service } = create()
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls[1]!.titles.sort()).toEqual(paths.slice(0, 2).sort())
    expect((await stored()).entries['Unrelated/2026']).toEqual({ tier: 3, fetchedAt: NOW })
  })
  it('round-trips decoded Unicode with complete subpage paths', async () => {
    const path = 'Regional_Cup/2026/Kraków Final'
    const payload = { parse: { text: { '*': fixture.parse.text['*'].replaceAll('/counterstrike/PGL/2026/Masters#Round_3', '/counterstrike/Regional_Cup/2026/Krak%C3%B3w%20Final#Final') } } }
    const { service } = create(null, payload)
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await stored()).entries[path]).toMatchObject({ tier: 1 })
    expect((await service.getCs2Schedule()).matches[0]!.tournament.tier).toBe(1)
  })
  it('enqueues logos without waiting for the tier query and keeps snapshots nonblocking and read-only', async () => {
    let complete!: () => void
    const ready = new Promise<void>(resolve => { complete = resolve })
    let cached = false
    const images = { get: vi.fn((_path: string | undefined, download = true) => {
      if (download) void ready.then(() => { cached = true })
      return cached ? 'app://app/team-logo/abc' : null
    }), setActivePaths: vi.fn(), setPriorities: vi.fn(), dispose: vi.fn(async () => {}) } as unknown as TeamLogoCache
    const { service } = create(images)
    const first = await service.getCs2Schedule()
    expect(first.matches[0]!.teams[0]!.logo).toBeNull()
    // The snapshot itself only reads; the downloads are asked for right after, before any query.
    expect(calls.map(call => call.action)).toEqual(['parse'])
    expect(vi.mocked(images.get).mock.calls.some(call => call[1] !== false)).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(calls.map(call => call.action)).toEqual(['parse', 'query'])
    complete(); await ready
    expect((await service.getCs2Schedule()).matches[0]!.teams[0]!.logo).toContain('app://app/team-logo/')
    expect(calls).toHaveLength(2)
  })
  it('shares parse/query/logo dispatch slots and throttles both event types without losing updates', async () => {
    const starts: Array<{ action: string; at: number }> = []
    const request = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input)), action = url.searchParams.get('action') ?? 'logo'
      starts.push({ action, at: Date.now() })
      if (action === 'logo') return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]), { headers: { 'content-type': 'image/png' } })
      if (action === 'parse') return response(fixture)
      return response({ query: { pages: url.searchParams.get('titles')!.split('|').map(title => ({ title, categories: [{ title: 'Category:S-Tier Tournaments' }] })) } })
    })
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', request, resolve: async () => ['93.184.216.34'],
      onEvent: event => events.push({ ...event, at: Date.now() }) })
    services.push(service)
    const first = await service.getCs2Schedule()
    expect(first.matches[0]!.teams[0]!.logo).toBeNull()
    // A crest takes the first slot after the parse, then the tier query, then crests again.
    await vi.advanceTimersByTimeAsync(8_000)
    expect(starts.slice(0, 5).map(value => value.action)).toEqual(['parse', 'logo', 'query', 'logo', 'logo'])
    expect(starts.slice(1).every((value, index) => value.at - starts[index]!.at >= 2_000)).toBe(true)
    expect(events.map(event => event.data.type)).toContain('logos-updated')
    expect(events.slice(1).every((event, index) => event.at - events[index]!.at >= 2_000)).toBe(true)
    for (const file of await readdir(join(directory, 'events', 'logos'))) {
      if (file.endsWith('.png')) await utimes(join(directory, 'events', 'logos', file), Date.now() / 1_000, Date.now() / 1_000)
    }
    expect((await service.getCs2Schedule()).matches[0]!.teams[0]!.logo).toContain('app://app/team-logo/')
    await service.getCs2Schedule({ refresh: true })
    expect(starts.filter(value => value.action === 'parse')).toHaveLength(1)
  })
  it('keeps logo refresh scope inside the current schedule window and stops updating it on disposal', async () => {
    const images = { get: vi.fn(() => null), setActivePaths: vi.fn(), setPriorities: vi.fn(), dispose: vi.fn(async () => {}) } as unknown as TeamLogoCache
    const { service } = create(images)
    const paths = new Map<string, string>()
    const matches = parseSchedule(fixture, paths)
    // Crests first, then the event icons, in the same order.
    const visiblePaths = (at: number) => {
      const shown = currentMatches(matches, at)
      return [...shown.flatMap(match => match.teams.map((_team, index) => paths.get(`${match.id}:${index}`))),
        ...shown.map(match => paths.get(`${match.id}:event`))].filter((path): path is string => !!path)
    }
    await service.getCs2Schedule()
    expect(images.setActivePaths).toHaveBeenLastCalledWith(visiblePaths(NOW))
    vi.setSystemTime(NOW + 5 * 24 * 3600_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(images.setActivePaths).toHaveBeenLastCalledWith([])
    expect(visiblePaths(Date.now())).toEqual([])
    await service.dispose()
    const count = vi.mocked(images.setActivePaths).mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(images.setActivePaths).toHaveBeenCalledTimes(count)
  })
  it('normalizes parser tier hints including -1 to unknown until the query proves a category', async () => {
    const payload = { parse: { text: { '*': fixture.parse.text['*'].replaceAll('class="match-info"', 'class="match-info" data-liquipediatier="-1"') } } }
    const { service } = create(null, payload)
    expect((await service.getCs2Schedule()).matches.every(match => match.tournament.tier === null)).toBe(true)
    resolveTier = () => null
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await service.getCs2Schedule()).matches.every(match => match.tournament.tier === null)).toBe(true)
    expect(events).toHaveLength(0)
  })
  it('stops pending tier and event timers on disposal', async () => {
    const { service } = create()
    await service.getCs2Schedule()
    await service.dispose()
    await vi.advanceTimersByTimeAsync(TIER_TTL_MS * 2)
    expect(calls).toHaveLength(1)
    expect(events).toHaveLength(0)
  })
})

describe('background schedule refresh', () => {
  let directory: string
  const services: EsportsService[] = []
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'fy1sync-refresh-'))
    vi.useFakeTimers(); vi.setSystemTime(NOW)
  })
  afterEach(async () => {
    await Promise.all(services.splice(0).map(service => service.dispose()))
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })
  function create(request: typeof fetch, onEvent?: ConstructorParameters<typeof EsportsService>[0]['onEvent']) {
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', logos: null, request, resolve: async () => ['93.184.216.34'], log: () => {}, onEvent })
    services.push(service)
    return service
  }
  const parses = (request: ReturnType<typeof vi.fn>) => request.mock.calls.filter(([input]) => new URL(String(input)).searchParams.get('action') === 'parse')

  it('notifies an open window when a background refresh changes the same match score', async () => {
    let score = '0'
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse'
        ? response(change('>0</span><span class="match-info-header-scoreholder-divider">', `>${score}</span><span class="match-info-header-scoreholder-divider">`))
        : response({ query: { pages: [] } }))
    const seen: Array<ReturnType<EsportsService['getCs2Schedule']>> = []
    let service!: EsportsService
    service = create(request, event => {
      if (event.data.type === 'schedule-updated') seen.push(service.getCs2Schedule())
    })
    const first = await service.getCs2Schedule()
    const match = first.matches.find(match => match.teams[0].name === 'G2 Esports')!
    expect(match.score).toEqual([0, 1])
    seen.length = 0
    score = '2'
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS)
    const updated = (await Promise.all(seen)).at(-1)
    expect(updated?.matches.find(item => item.id === match.id)?.score).toEqual([2, 1])
    expect(updated?.fetchedAt).toBe(NOW + SCHEDULE_TTL_MS)
  })

  it('reads the schedule again every five minutes while nobody asks', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse' ? response() : response({ query: { pages: [] } }))
    const service = create(request)
    await service.getCs2Schedule()
    expect(parses(request)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS - 1)
    expect(parses(request)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(parses(request)).toHaveLength(2)
    expect((await service.getCs2Schedule()).fetchedAt).toBe(NOW + SCHEDULE_TTL_MS)
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS)
    expect(parses(request)).toHaveLength(3)
  })

  it('checks the focused live event every minute and returns to five minutes when the sheet closes', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse' ? response() : response({ query: { pages: [] } }))
    const service = create(request)
    await service.getCs2Schedule()
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })
    await vi.advanceTimersByTimeAsync(60_000 - 1)
    expect(parses(request)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(parses(request)).toHaveLength(2)
    expect((await service.getCs2Schedule()).fetchedAt).toBe(NOW + 60_000)

    service.setScheduleFocus({ eventPath: null })
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS - 1)
    expect(parses(request)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(parses(request)).toHaveLength(3)
  })

  it('queues an older cache when its live event is opened, respects the shared request slot and reuses a fresh cache', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse' ? response()
        : response({ query: { pages: [{ extlinks: [{ url: 'https://www.youtube.com/@PGL' }] }] } }))
    const service = create(request)
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(parses(request)).toHaveLength(1)
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })
    // The focused event's channel lookup may occupy the shared two-second HTTP slot first.
    await vi.advanceTimersByTimeAsync(LIQUIPEDIA_INTERVAL_MS)
    expect(parses(request)).toHaveLength(2)
    expect((await service.getCs2Schedule()).fetchedAt).toBe(NOW + 120_000 + LIQUIPEDIA_INTERVAL_MS)
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(parses(request)).toHaveLength(2)
  })

  it('keeps five-minute caching for a focused event whose matches have finished', async () => {
    const payload = { parse: { text: { '*': fixture.parse.text['*'].replace(/class="timer-object[^"]*"/g, '$& data-finished="finished"') } } }
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse' ? response(payload) : response({ query: { pages: [] } }))
    const service = create(request)
    expect((await service.getCs2Schedule()).matches.every(match => match.state === 'finished')).toBe(true)
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS - 1)
    expect(parses(request)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(parses(request)).toHaveLength(2)
  })

  it.each([[10, 2], [60, 1]])('uses minute checks only near the focused event start, minutes until start=%s', async (minutes, expected) => {
    const timestamp = Math.floor((NOW + minutes * 60_000) / 1000)
    const payload = { parse: { text: { '*': fixture.parse.text['*'].replace(/data-timestamp="\d+"/g, `data-timestamp="${timestamp}"`) } } }
    const request = vi.fn<typeof fetch>().mockImplementation(async input =>
      new URL(String(input)).searchParams.get('action') === 'parse' ? response(payload) : response({ query: { pages: [] } }))
    const service = create(request)
    await service.getCs2Schedule()
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(parses(request)).toHaveLength(expected)
  })
  it('waits a whole interval after a failed read, then keeps the cycle going', async () => {
    let offline = true
    const request = vi.fn<typeof fetch>().mockImplementation(async input => {
      if (new URL(String(input)).searchParams.get('action') !== 'parse') return response({ query: { pages: [] } })
      if (offline) throw new Error('offline')
      return response()
    })
    const service = create(request)
    expect(await service.getCs2Schedule()).toMatchObject({ stale: true, error: expect.any(String) })
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS - 1)
    expect(parses(request)).toHaveLength(1)
    offline = false
    await vi.advanceTimersByTimeAsync(1)
    expect(parses(request)).toHaveLength(2)
    expect(await service.getCs2Schedule()).toMatchObject({ stale: false, fetchedAt: NOW + SCHEDULE_TTL_MS })
  })
  it('stops reading once disposed', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => response())
    const service = create(request)
    await service.getCs2Schedule()
    await service.dispose()
    await vi.advanceTimersByTimeAsync(SCHEDULE_TTL_MS * 3)
    expect(parses(request)).toHaveLength(1)
  })
})

describe('crest order for the event 赛程 shows', () => {
  let directory: string
  const services: EsportsService[] = []
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'fy1sync-focus-'))
    vi.useFakeTimers(); vi.setSystemTime(NOW)
  })
  afterEach(async () => {
    await Promise.all(services.splice(0).map(service => service.dispose()))
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })
  const logoName = (url: string) => url.split('/').pop()!.replace(/^\d+px-/, '').replace(/_(darkmode|allmode|lightmode)\.png$/, '')
  function create(options: { slowTier?: Promise<void> } = {}) {
    const sent: string[] = []
    const request = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input)), action = url.searchParams.get('action')
      sent.push(action ?? `logo:${logoName(url.pathname)}`)
      if (action === 'parse') return response(fixture)
      if (action === 'query') {
        await options.slowTier
        return response({ query: { pages: url.searchParams.get('titles')!.split('|').map(title => ({ title, categories: [{ title: 'Category:S-Tier Tournaments' }] })) } })
      }
      return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]), { headers: { 'content-type': 'image/png' } })
    })
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', request, resolve: async () => ['93.184.216.34'], log: () => {} })
    services.push(service)
    return { service, sent }
  }

  it('fetches live crests first, then the shown event, then other upcoming, then finished, and event icons after them all', async () => {
    const { service, sent } = create()
    await service.getCs2Schedule()
    // Before the first crest is sent, the viewer opens Tesla Cup.
    service.setScheduleFocus({ eventPath: '/counterstrike/Tesla_Cup/2026' })
    await vi.advanceTimersByTimeAsync(2 * 18_000)
    const logos = sent.filter(value => value.startsWith('logo:')).map(value => value.slice(5))
    expect(logos.slice(0, 4).sort()).toEqual(['BetBoom_Team_2024', 'DENDELE_CS', 'G2_Esports_2019', 'Natus_Vincere_2021'])
    expect(logos.slice(4, 6)).toEqual(['B8', 'K27'])
    expect(logos.slice(6, 8)).toEqual(['FlyQuest_2021', 'StaQued'])
    expect(logos.slice(8, 10).sort()).toEqual(['9z_Team_2026', 'TyLoo_2016'])
    // Icons in the same order: the live event, the shown one, then the next one to come.
    expect(logos.slice(10, 13)).toEqual(['PGL_Masters_Bucharest_2026_icon', 'Tesla_Cup', 'Dfrag_Invitational_2025'])
    expect(new Set(logos).size).toBe(logos.length)
  })
  it('does not hold crests back for a slow tier query, and takes turns with it', async () => {
    let answer!: () => void
    const { service, sent } = create({ slowTier: new Promise<void>(resolve => { answer = resolve }) })
    await service.getCs2Schedule()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sent.slice(0, 3)).toEqual(['parse', expect.stringMatching(/^logo:/), 'query'])
    // The query has not answered yet, and crests keep going every two seconds.
    expect(sent.filter(value => value.startsWith('logo:')).length).toBeGreaterThanOrEqual(4)
    answer()
  })
  it('accepts only a Liquipedia event path on the current schedule, and never fetches for it', async () => {
    const { service, sent } = create()
    await service.getCs2Schedule()
    const before = sent.length
    expect(service.setScheduleFocus({ eventPath: '/counterstrike/Unknown/2026' })).toEqual({ updated: true })
    expect(service.setScheduleFocus({ eventPath: null })).toEqual({ updated: true })
    expect(sent.length).toBe(before)
    for (const bad of [{ eventPath: 'https://liquipedia.net/counterstrike/PGL/2026/Masters' }, { eventPath: '/counterstrike/a?b' },
      { eventPath: '/dota2/PGL' }, { eventPath: 1 }, { eventPath: '/counterstrike/x', extra: true }, {}, null]) {
      expect(() => service.setScheduleFocus(bad as never)).toThrow()
    }
  })
})

describe('channels behind the streams of the event 赛程 shows', () => {
  let directory: string, failing: boolean
  const services: EsportsService[] = []
  const events: string[] = []
  /** Links per page title; a page not listed here does not exist. */
  let pages: Record<string, string[]>
  const pgl = ['https://www.twitch.tv/PGL', 'https://www.twitch.tv/pgl_cs2', 'https://www.youtube.com/PGL/streams', 'https://youtu.be/YcBD2QIKQAI']
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'fy1sync-channels-'))
    vi.useFakeTimers(); vi.setSystemTime(NOW)
    events.length = 0; failing = false; pages = { 'PGL/2026/Masters': pgl }
  })
  afterEach(async () => {
    await Promise.all(services.splice(0).map(service => service.dispose()))
    vi.useRealTimers()
    await rm(directory, { recursive: true, force: true })
  })
  function create(payload: unknown = fixture) {
    const asked: string[] = []
    const request = vi.fn<typeof fetch>(async input => {
      const params = new URL(String(input)).searchParams
      if (params.get('action') === 'parse') return response(payload)
      const title = params.get('titles') ?? ''
      if (params.get('prop') === 'extlinks') {
        asked.push(title)
        if (failing) throw new Error('offline')
        const links = pages[title]
        return response({ query: { pages: [links ? { ns: 0, title, extlinks: links.map(url => ({ url })) } : { ns: 0, title, missing: true }] } })
      }
      return response({ query: { pages: title.split('|').map(page => ({ title: page, categories: [{ title: 'Category:Tournaments' }] })) } })
    })
    const service = new EsportsService({ userDataDir: directory, version: '0.1.3', request, logos: null, resolve: async () => ['93.184.216.34'],
      log: () => {}, onEvent: event => events.push(event.data.type) })
    services.push(service)
    return { service, asked }
  }
  const twitchStreams = async (service: EsportsService) => (await service.getCs2Schedule()).matches
    .filter(match => match.tournament.url.includes('/PGL/2026/Masters#Round_3') && match.state === 'live').map(match => match.streams[0]!)
  const focusPgl = (service: EsportsService) => service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Masters' })

  it('reads the event page once when it is shown, and plays each entry on its matched channel', async () => {
    const { service, asked } = create()
    await service.getCs2Schedule()
    expect((await twitchStreams(service)).map(stream => stream.missing)).toEqual(['finding', 'finding'])
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(asked).toEqual(['PGL/2026/Masters'])
    expect(await twitchStreams(service)).toEqual([
      { platform: 'twitch', entry: 'PGL_CS2', channel: 'pgl_cs2', url: 'https://www.twitch.tv/pgl_cs2', missing: null, videoId: null },
      { platform: 'twitch', entry: 'PGL', channel: 'pgl', url: 'https://www.twitch.tv/pgl', missing: null, videoId: null },
    ])
    expect(events).toContain('streams-updated')
    // Shown again the same day: nothing more is asked.
    service.setScheduleFocus({ eventPath: null })
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(asked).toHaveLength(1)
  })
  it('enables both IEM-style ESL streams after the event channel lookup completes', async () => {
    const payload = JSON.parse(JSON.stringify(fixture).replaceAll('twitch/PGL_CS2', 'twitch/ESL_Counter-Strike_B').replaceAll('twitch/PGL', 'twitch/ESL_Counter-Strike'))
    pages = { 'PGL/2026/Masters': ['https://www.twitch.tv/eslcs', 'https://www.twitch.tv/eslcsb', 'https://www.twitch.tv/cs2_maincast'] }
    const { service } = create(payload)
    await service.getCs2Schedule()
    expect((await twitchStreams(service)).map(stream => stream.missing)).toEqual(['finding', 'finding'])
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    expect((await twitchStreams(service)).map(stream => [stream.entry, stream.url, stream.missing])).toEqual([
      ['ESL_Counter-Strike_B', 'https://www.twitch.tv/eslcsb', null],
      ['ESL_Counter-Strike', 'https://www.twitch.tv/eslcs', null],
    ])
    expect(events).toContain('streams-updated')
  })
  it('asks the parent page when the event page links no channel', async () => {
    pages = { 'PGL/2026/Masters': ['https://kick.com/PGL'], 'PGL/2026': pgl }
    const { service, asked } = create()
    await service.getCs2Schedule()
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(asked).toEqual(['PGL/2026/Masters', 'PGL/2026'])
    expect((await twitchStreams(service)).map(stream => stream.url)).toEqual(['https://www.twitch.tv/pgl_cs2', 'https://www.twitch.tv/pgl'])
  })
  it('says when no linked channel can be told for an entry, and never guesses one', async () => {
    pages = { 'PGL/2026/Masters': ['https://www.twitch.tv/somebody', 'https://www.twitch.tv/someone_else'] }
    const { service } = create()
    await service.getCs2Schedule()
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    expect((await twitchStreams(service)).map(stream => [stream.url, stream.missing])).toEqual([[null, 'unmatched'], [null, 'unmatched']])
  })
  it('says when the page could not be read, and reads it again only after five minutes', async () => {
    failing = true
    const { service, asked } = create()
    await service.getCs2Schedule()
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    expect((await twitchStreams(service)).map(stream => stream.missing)).toEqual(['failed', 'failed'])
    expect((await twitchStreams(service))[0]?.errorDetail).toMatchObject({ message: 'offline' })
    focusPgl(service)
    expect(asked).toHaveLength(1)
    failing = false
    await vi.advanceTimersByTimeAsync(CHANNEL_RETRY_MS)
    focusPgl(service)
    // Being read again, it no longer says it failed.
    expect((await twitchStreams(service)).map(stream => stream.missing)).toEqual(['finding', 'finding'])
    await vi.advanceTimersByTimeAsync(6_000)
    expect(asked).toHaveLength(2)
    expect((await twitchStreams(service)).map(stream => stream.missing)).toEqual([null, null])
  })
  it('pairs official Huya rooms onto PGL matches from the same extlinks lookup without touching streamless events', async () => {
    pages = { 'PGL/2026/Masters': [...pgl, 'https://www.huya.com/825801', 'https://www.huya.com/825802'] }
    const { service } = create()
    await service.getCs2Schedule()
    focusPgl(service)
    await vi.advanceTimersByTimeAsync(6_000)
    const livePgl = (await service.getCs2Schedule()).matches
      .filter(match => match.tournament.url.includes('/PGL/2026/Masters#Round_3') && match.state === 'live')
    expect(livePgl.map(match => match.tournament.huyaRooms)).toEqual([['825801', '825802'], ['825801', '825802']])
    expect(livePgl.map(match => match.streams.find(stream => stream.platform === 'huya'))).toEqual([
      { platform: 'huya', entry: '825802', channel: '825802', url: 'https://www.huya.com/825802', missing: null, videoId: null },
      { platform: 'huya', entry: '825801', channel: '825801', url: 'https://www.huya.com/825801', missing: null, videoId: null },
    ])
  })
  it('discovers Huya rooms for YouTube-only events and climbs from stage subpages to a shared parent once', async () => {
    const ytOnlyHtml = fixture.parse.text['*']
      .replaceAll('/counterstrike/PGL/2026/Masters#Round_3', '/counterstrike/PGL/2026/Singapore/Stage_3#Round_3')
      .replaceAll('/counterstrike/Special:Stream/twitch/PGL_CS2', '/counterstrike/Special:Stream/kick/PGL_CS2')
      .replaceAll('/counterstrike/Special:Stream/twitch/PGL', '/counterstrike/Special:Stream/kick/PGL')
    pages = {
      'PGL/2026/Singapore/Stage_3': ['https://www.youtube.com/PGL/streams'],
      'PGL/2026/Singapore': ['https://www.youtube.com/PGL/streams', 'https://www.huya.com/825801', 'https://www.huya.com/825802'],
    }
    const { service, asked } = create({ parse: { text: { '*': ytOnlyHtml } } })
    await service.getCs2Schedule()
    service.setScheduleFocus({ eventPath: '/counterstrike/PGL/2026/Singapore/Stage_3' })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(asked).toEqual(['PGL/2026/Singapore/Stage_3', 'PGL/2026/Singapore'])
    const stageMatch = (await service.getCs2Schedule()).matches
      .find(match => match.tournament.url.includes('/PGL/2026/Singapore/Stage_3') && match.state === 'live')
    expect(stageMatch?.tournament.huyaRooms).toEqual(['825801', '825802'])
  })
  it('asks nothing for an event whose streams all play as given', async () => {
    const { service, asked } = create()
    await service.getCs2Schedule()
    service.setScheduleFocus({ eventPath: '/counterstrike/Tesla_Cup/2026' })
    await vi.advanceTimersByTimeAsync(6_000)
    expect(asked).toEqual([])
  })
})

describe('title markers and IPC arguments', () => {
  it.each([['[A] final', 'A'], ['B Stream: semifinal', 'B'], ['Stream A - final', 'A'], ['Main Stage', '主舞台'],
    ['Team A vs Team B', null], ['[A] Stream B', null], ['ordinary title', null]])('parses only unambiguous markers: %s', (title, stage) => {
    expect(titleStage(title)).toBe(stage)
  })
  it('accepts the documented optional refresh and at most twelve titles', () => {
    expect(scheduleArguments(undefined)).toBeUndefined()
    expect(scheduleArguments({ refresh: true })).toEqual({ refresh: true })
    expect(streamTitleArguments({ streams: [] })).toEqual({ streams: [] })
    expect(() => streamTitleArguments({ streams: Array(13).fill(youtube) })).toThrow()
    expect(() => scheduleArguments({ refresh: 'yes' })).toThrow()
    expect(() => scheduleArguments({ url: 'http://localhost' })).toThrow()
  })
  it.each([
    { ...youtube, channel: '../private' }, { ...youtube, videoId: '../../' }, { ...twitch, videoId: 'abcdefghijk' },
    { platform: 'huya', channel: '../825801', videoId: null }, { platform: 'huya', channel: 'https://www.huya.com/825801', videoId: null },
    { platform: 'huya', channel: '825801', videoId: 'abcdefghijk' },
    { ...youtube, platform: 'kick' }, { ...youtube, url: 'http://localhost' }, { platform: 'youtube', channel: 'PGL' },
  ])('rejects untrusted stream addresses and malformed input %#', value => {
    expect(() => streamTitleArguments({ streams: [value] })).toThrow()
  })
})
