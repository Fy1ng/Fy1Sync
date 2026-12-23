import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SavedRoomsStore } from '../../electron/savedRooms'
import { SavedRoomsMonitor } from '../../electron/savedRoomsMonitor'
import { SavedRoomImages } from '../../electron/savedRoomImages'
import { createInProcessPluginHost } from '../../electron/plugins/testPluginHost'
import { resolveConfig } from '../config'
import { safeFetch } from '../safeFetch'
import { createRoomMetadataCollector } from './roomMetadata'

vi.mock('../safeFetch', () => ({ safeFetch: vi.fn() }))
const CHANNEL = 'UC1234567890123456789012'
const CHANNEL_URL = `https://www.youtube.com/channel/${CHANNEL}/live`
const WATCH_URL = 'https://www.youtube.com/watch?v=We5j4c4AcDg'
const AVATAR = 'https://yt3.ggpht.com/avatar.jpg'
const NOW = Date.parse('2026-11-15T00:00:00Z')
const html = (name: string, value: unknown) => `<script>var ${name} = ${JSON.stringify(value)};document.createElement('meta');</script>`
const roots: string[] = []
const disposers: Array<() => void> = []
afterEach(() => {
  vi.resetAllMocks()
  for (const dispose of disposers.splice(0)) dispose()
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith('youtube-metadata-')) throw new Error('Invalid test root')
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function fixture(pages: Record<string, string | { html: string; finalUrl?: string }>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-metadata-'))
  roots.push(root)
  vi.mocked(safeFetch).mockImplementation(async url => {
    if (url === AVATAR) return { finalUrl: new URL(url), response: new Response(new Uint8Array([255, 216, 255, 224, 0, 0])) }
    if (!Object.hasOwn(pages, url)) throw new Error(`Unexpected request: ${url}`)
    const entry = pages[url]!
    const body = typeof entry === 'string' ? entry : entry.html
    const finalUrl = typeof entry === 'string' ? url : entry.finalUrl ?? url
    return { finalUrl: new URL(finalUrl), response: new Response(body) }
  })
  const host = createInProcessPluginHost({
    proxy: resolveConfig({}).proxy,
    resolveDouyuRoom: async () => { throw new Error('Unexpected Douyu lookup') },
    now: () => NOW,
  })
  disposers.push(() => host.dispose())
  const collect = createRoomMetadataCollector({
    proxy: resolveConfig({}).proxy,
    userDataDir: root,
    platformHost: host.platformHost,
    now: () => NOW,
  })
  return { root, collect }
}

describe('YouTube favorite metadata collection', () => {
  it('normalizes a video ID to its watch URL, caches its avatar locally and persists the collected snapshot across restart', async () => {
    const page = html('ytInitialPlayerResponse', { videoDetails: { channelId: CHANNEL, isLiveContent: true, author: '频道甲', title: '当前直播' },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true, startTimestamp: '2026-11-14T23:00:00Z' } } } })
      + html('ytInitialData', { contents: { twoColumnWatchNextResults: { results: { results: { videoSecondaryInfoRenderer: {
        owner: { videoOwnerRenderer: { thumbnail: { thumbnails: [{ url: AVATAR }] } } },
      } } } } } })
    const f = fixture({ [WATCH_URL]: page })
    const store = new SavedRoomsStore(f.root)
    const room = store.save({ platform: 'youtube', input: 'We5j4c4AcDg', label: 'YouTube', role: 'official' })
    const result = await f.collect(room, AbortSignal.timeout(1000))
    expect(result).toMatchObject({ roomId: CHANNEL, url: WATCH_URL, nickname: '频道甲', title: '当前直播', status: 'live', lastStartedAt: NOW - 3_600_000 })
    expect(result.avatarUrl).toMatch(/^\/room-image\/[a-f0-9]{64}\.jpg$/)
    expect(new SavedRoomImages(f.root).response(new Request(`https://local.test${result.avatarUrl}`)).status).toBe(200)
    store.recordAttempt(room.id, NOW, result)
    expect(new SavedRoomsStore(f.root).list()[0]?.metadata).toEqual(result)
    expect(vi.mocked(safeFetch).mock.calls.map(call => call[0])).toEqual([WATCH_URL, AVATAR])
    expect(vi.mocked(safeFetch).mock.calls.every(call => !call[2]?.headers?.Cookie)).toBe(true)
  })

  it('keeps multi-stage streams on the same YouTube channel separate from each other and from the channel /live entry', async () => {
    const watchA = 'https://www.youtube.com/watch?v=StageA12345'
    const watchB = 'https://www.youtube.com/watch?v=StageB67890'
    const handleLive = 'https://www.youtube.com/@esports/live'
    const pageFor = (videoId: string, title: string, live = true) => html('ytInitialPlayerResponse', {
      videoDetails: { videoId, channelId: CHANNEL, isLiveContent: true, author: '官方赛事频道', title },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: live ? { isLiveNow: true, startTimestamp: '2026-11-14T23:00:00Z' } : {} } },
    })
    const f = fixture({
      [watchA]: pageFor('StageA12345', '主舞台 A 流'),
      [watchB]: pageFor('StageB67890', '副舞台 B 流'),
      [handleLive]: { html: pageFor('StageA12345', '主舞台 A 流'), finalUrl: watchA },
    })
    const store = new SavedRoomsStore(f.root)
    const stageA = store.save({ platform: 'youtube', input: 'https://youtu.be/StageA12345', label: 'A 舞台', role: 'official' })
    const stageB = store.save({ platform: 'youtube', input: 'https://www.youtube.com/live/StageB67890', label: 'B 舞台', role: 'official' })
    const channelHandle = store.save({ platform: 'youtube', input: handleLive, label: '官方频道', role: 'official' })
    const channelDirect = store.save({ platform: 'youtube', input: CHANNEL_URL, label: '官方频道直链', role: 'official' })

    const metaA = await f.collect(stageA, AbortSignal.timeout(1000))
    const metaB = await f.collect(stageB, AbortSignal.timeout(1000))
    const metaHandle = await f.collect(channelHandle, AbortSignal.timeout(1000))
    expect(metaA).toMatchObject({ roomId: CHANNEL, url: watchA, title: '主舞台 A 流', status: 'live' })
    expect(metaB).toMatchObject({ roomId: CHANNEL, url: watchB, title: '副舞台 B 流', status: 'live' })
    expect(metaHandle).toMatchObject({ roomId: CHANNEL, url: CHANNEL_URL, title: '主舞台 A 流', status: 'live' })

    store.recordAttempt(stageA.id, NOW, metaA)
    store.recordAttempt(stageB.id, NOW, metaB)
    store.recordAttempt(channelHandle.id, NOW, metaHandle)

    // Stage A, stage B and the deduplicated channel entry all remain distinct.
    const rooms = store.list()
    expect(rooms).toHaveLength(3)
    expect(rooms.find(room => room.id === stageA.id)?.metadata?.url).toBe(watchA)
    expect(rooms.find(room => room.id === stageB.id)?.metadata?.url).toBe(watchB)
    expect(rooms.find(room => room.id === channelHandle.id)?.metadata?.url).toBe(CHANNEL_URL)
    expect(rooms.some(room => room.id === channelDirect.id)).toBe(false)
  })

  it('does not fall back to channel /streams for a specific video with unknown live status and heals legacy channel URLs', async () => {
    const watchB = 'https://www.youtube.com/watch?v=StageB67890'
    const pageB = html('ytInitialPlayerResponse', {
      videoDetails: { videoId: 'StageB67890', channelId: CHANNEL, isLiveContent: false, author: '官方赛事频道', title: 'B 舞台录像' },
    })
    const f = fixture({ [watchB]: pageB })
    const store = new SavedRoomsStore(f.root)
    const stageB = store.save({ platform: 'youtube', input: watchB, label: 'B 舞台', role: 'official' })
    // Simulate legacy persisted metadata from older versions where metadata.url was folded to /channel/<id>/live.
    store.recordAttempt(stageB.id, NOW - 10_000, {
      roomId: CHANNEL, url: CHANNEL_URL, nickname: '官方赛事频道', title: '旧标题',
      avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: NOW - 10_000,
    })
    const stale = store.list()[0]!
    const healed = await f.collect(stale, AbortSignal.timeout(1000))
    expect(healed).toMatchObject({ roomId: CHANNEL, url: watchB, title: 'B 舞台录像', status: 'unknown' })
    expect(vi.mocked(safeFetch).mock.calls.map(call => call[0])).toEqual([watchB])
  })

  it('refreshes a saved channel through the modern streams tab when its live landing page has no player', async () => {
    const streams = CHANNEL_URL.replace(/\/live$/, '/streams')
    const pages = { [CHANNEL_URL]: '<html>No player on this page</html>', [streams]: html('ytInitialData', {
      metadata: { channelMetadataRenderer: { externalId: CHANNEL, title: '频道甲', avatar: { thumbnails: [{ url: AVATAR }] } } },
      contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true,
        endpoint: { commandMetadata: { webCommandMetadata: { url: '/@test/streams' } } }, content: { richGridRenderer: { contents: [{
          richItemRenderer: { content: { lockupViewModel: { contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
            metadata: { lockupMetadataViewModel: { title: { content: '当前直播' } } },
            contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBadgeViewModel: { badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' } }] } },
          } } },
        }] } },
      } }] } },
    }) }
    const f = fixture(pages)
    const room = new SavedRoomsStore(f.root).save({ platform: 'youtube', input: CHANNEL_URL, label: 'YouTube', role: 'official' })
    expect(await f.collect(room, AbortSignal.timeout(1000))).toMatchObject({ nickname: '频道甲', title: '当前直播', status: 'live' })
    expect(vi.mocked(safeFetch).mock.calls.map(call => call[0])).toEqual([CHANNEL_URL, streams, AVATAR])
    pages[streams] = '<html>Request verification</html>'
    await expect(f.collect(room, AbortSignal.timeout(1000))).rejects.toThrow()
  })
})

describe('Bilibili and Douyu favorite metadata collection', () => {
  const WEBP = Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 \x00\x00\x00\x00', 'binary')

  it('prefers Bilibili full-resolution original avatar without byte cap and falls back to @.webp when original format is unsupported', async () => {
    const face = 'https://i2.hdslb.com/bfs/face/76a81dad993f71c1551510e19c92278865b1488c.jpg'
    const webpFallback = `${face}@.webp`
    const infoUrl = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByRoom?room_id=13563'
    const payload = JSON.stringify({
      code: 0,
      data: {
        room_info: { room_id: 13563, live_status: 1, title: '测试直播', live_start_time: 1794614400 },
        anchor_info: { base_info: { uname: '幸运的LANCERRR', face } },
      },
    })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-metadata-'))
    roots.push(root)
    const largeJpeg = Buffer.alloc(1536 * 1024, 0)
    largeJpeg[0] = 0xff; largeJpeg[1] = 0xd8; largeJpeg[2] = 0xff; largeJpeg[3] = 0xe0
    vi.mocked(safeFetch).mockImplementation(async url => {
      if (url === infoUrl) return { finalUrl: new URL(url), response: new Response(payload) }
      if (url === face) return { finalUrl: new URL(url), response: new Response(largeJpeg) }
      if (url === webpFallback) return { finalUrl: new URL(url), response: new Response(WEBP) }
      throw new Error(`Unexpected request: ${url}`)
    })
    const biliHost = createInProcessPluginHost({
      proxy: resolveConfig({}).proxy,
      resolveDouyuRoom: async () => { throw new Error('Unexpected Douyu lookup') },
      now: () => NOW,
    })
    disposers.push(() => biliHost.dispose())
    const collect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: root,
      platformHost: biliHost.platformHost,
      now: () => NOW,
    })
    const room = new SavedRoomsStore(root).save({ platform: 'bilibili', input: 'https://live.bilibili.com/13563', label: 'B站', role: 'official' })

    // 1. Original high-resolution image (>1 MB) succeeds directly without requesting @.webp
    const viaOriginal = await collect(room, AbortSignal.timeout(1000))
    expect(viaOriginal.avatarUrl).toMatch(/^\/room-image\/[a-f0-9]{64}\.jpg$/)
    expect(vi.mocked(safeFetch).mock.calls.map(call => call[0])).toEqual([infoUrl, face])
    expect(new SavedRoomImages(root).response(new Request(`https://local.test${viaOriginal.avatarUrl}`)).status).toBe(200)

    // 2. When original returns an unsupported format (e.g. AVIF), fall back to full-resolution @.webp
    vi.mocked(safeFetch).mockClear()
    const avif = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
    vi.mocked(safeFetch).mockImplementation(async url => {
      if (url === infoUrl) return { finalUrl: new URL(url), response: new Response(payload) }
      if (url === face) return { finalUrl: new URL(url), response: new Response(avif) }
      if (url === webpFallback) return { finalUrl: new URL(url), response: new Response(WEBP) }
      throw new Error(`Unexpected request: ${url}`)
    })
    const viaFallback = await collect(room, AbortSignal.timeout(1000))
    expect(viaFallback.avatarUrl).toMatch(/^\/room-image\/[a-f0-9]{64}\.webp$/)
    expect(vi.mocked(safeFetch).mock.calls.map(call => call[0])).toEqual([infoUrl, face, webpFallback])

    // 3. When both original and fallback fail, preserve previous cached avatar without failing metadata refresh
    vi.mocked(safeFetch).mockImplementation(async url => {
      if (url === infoUrl) return { finalUrl: new URL(url), response: new Response(payload) }
      if (url === face || url === webpFallback) return { finalUrl: new URL(url), response: new Response(null, { status: 404 }) }
      throw new Error(`Unexpected request: ${url}`)
    })
    const preserved = await collect({ ...room, metadata: viaOriginal }, AbortSignal.timeout(1000))
    expect(preserved.avatarUrl).toBe(viaOriginal.avatarUrl)
    expect(preserved.status).toBe('live')

    // 4. Aborting during original avatar fetch must not trigger a fallback fetch to @.webp
    const abortController = new AbortController()
    vi.mocked(safeFetch).mockImplementation(async url => {
      if (url === infoUrl) return { finalUrl: new URL(url), response: new Response(payload) }
      if (url === face) {
        abortController.abort()
        return { finalUrl: new URL(url), response: new Response(null, { status: 500 }) }
      }
      throw new Error(`Unexpected fallback request after abort: ${url}`)
    })
    await expect(collect(room, abortController.signal)).rejects.toThrow('Metadata request cancelled')
  })

  it('uses Douyu betard for replay detection so replay does not trigger live notice while replay-to-live does', async () => {
    const betardUrl = 'https://www.douyu.com/betard/6979222'
    const avatarUrl = 'https://apic.douyucdn.cn/upload/avatar_v3/badbf01f_big.jpg'
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-metadata-'))
    roots.push(root)
    let state = { show_status: 2, videoLoop: 0, show_time: Math.floor((NOW - 3_600_000) / 1000) }
    vi.mocked(safeFetch).mockImplementation(async url => {
      if (url === betardUrl) {
        return {
          finalUrl: new URL(url),
          response: new Response(JSON.stringify({
            room: {
              room_id: 6979222,
              nickname: '玩机器丶Machine',
              room_name: '6657',
              show_status: state.show_status,
              videoLoop: state.videoLoop,
              room_biz_all: { videoLoop: state.videoLoop },
              show_time: state.show_time,
              avatar: { big: avatarUrl },
            },
          })),
        }
      }
      if (url === avatarUrl) return { finalUrl: new URL(url), response: new Response(new Uint8Array([255, 216, 255, 224, 0, 0])) }
      throw new Error(`Unexpected request: ${url}`)
    })
    let clock = NOW
    const douyuHost = createInProcessPluginHost({
      proxy: resolveConfig({}).proxy,
      resolveDouyuRoom: async () => ({ ok: true, identity: { room: '6979222', inputRoom: '6657', displayRoom: '6657' } }),
      now: () => clock,
    })
    disposers.push(() => douyuHost.dispose())
    const collect = createRoomMetadataCollector({
      proxy: resolveConfig({}).proxy,
      userDataDir: root,
      platformHost: douyuHost.platformHost,
      now: () => clock,
    })
    const store = new SavedRoomsStore(root, { now: () => clock })
    const saved = store.save({ platform: 'douyu', input: 'https://www.douyu.com/6657', label: '6657', role: 'commentary' })
    store.setNotify({ id: saved.id, notify: true })
    const liveEvents: unknown[] = []
    const monitor = new SavedRoomsMonitor({
      store,
      collect,
      changed: () => undefined,
      live: event => { liveEvents.push(event) },
      now: () => clock,
    })

    // 1. Offline baseline
    await monitor.refresh({ id: saved.id })
    expect(store.list()[0]?.metadata?.status).toBe('offline')
    expect(liveEvents).toHaveLength(0)

    // 2. Offline -> Replay (videoLoop: 1) must stay replay and NOT trigger live notice
    clock += 60_000
    state = { show_status: 1, videoLoop: 1, show_time: Math.floor(clock / 1000) }
    await monitor.refresh({ id: saved.id })
    expect(store.list()[0]?.metadata?.status).toBe('replay')
    expect(liveEvents).toHaveLength(0)

    // 3. Replay -> Real Live (videoLoop: 0) MUST trigger live notice
    clock += 60_000
    state = { show_status: 1, videoLoop: 0, show_time: Math.floor(clock / 1000) }
    await monitor.refresh({ id: saved.id })
    expect(store.list()[0]?.metadata?.status).toBe('live')
    expect(liveEvents).toHaveLength(1)
    expect(vi.mocked(safeFetch).mock.calls.some(call => call[0] === betardUrl)).toBe(true)
    expect(vi.mocked(safeFetch).mock.calls.some(call => String(call[0]).includes('/swf_api/h5room/'))).toBe(false)
    monitor.dispose()
  })
})
