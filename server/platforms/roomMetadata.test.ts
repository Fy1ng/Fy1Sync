import { describe, expect, it } from 'vitest'
import { bilibiliAvatarWebpFallbackUrl, bilibiliMetadata, douyinMetadata, douyuMetadata, huyaMetadata, metadataTime, twitchMetadata, youtubeMetadata } from './roomMetadata'

const NOW = Date.parse('2026-11-15T00:00:00Z')
const CHANNEL = 'UC1234567890123456789012'
const html = (name: string, value: unknown) => `<script>var ${name} = ${JSON.stringify(value)};</script>`

describe('public room metadata normalization', () => {
  it('reads offline Douyu identity, title and the platform last start without treating failure as offline', () => {
    const data = { room_id: 100, show_status: 2, show_time: '2026-11-14 20:00:00', nickname: '主播', room_name: '标题', avatar: { big: 'https://apic.douyucdn.cn/avatar.jpg' } }
    expect(douyuMetadata({ error: 0, data }, '100', NOW)).toMatchObject({ status: 'offline', nickname: '主播', title: '标题', lastStartedAt: Date.parse('2026-11-14T12:00:00Z') })
    expect(() => douyuMetadata({ error: 0, data: { ...data, room_id: 200 } }, '100', NOW)).toThrow()
    expect(() => douyuMetadata({ error: 0, data: { online: 0 } }, '100', NOW)).toThrow()
    expect(douyuMetadata({ error: 0, data: { ...data, show_status: 1, videoLoop: 1 } }, '100', NOW).status).toBe('replay')
    expect(douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 1, videoLoop: 1, room_biz_all: { videoLoop: 1 } } }, '6979222', NOW)).toMatchObject({
      roomId: '6979222', status: 'replay', nickname: '主播', title: '标题', avatarUrl: 'https://apic.douyucdn.cn/avatar.jpg',
    })
    expect(douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 1, videoLoop: 0, avatar: { big: '' }, owner_avatar: 'https://apic.douyucdn.cn/owner.jpg' } }, '6979222', NOW)).toMatchObject({
      roomId: '6979222', status: 'live', avatarUrl: 'https://apic.douyucdn.cn/owner.jpg',
    })
    expect(douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 2, videoLoop: 0 } }, '6979222', NOW).status).toBe('offline')
    expect(() => douyuMetadata({ error: 1, room: { ...data, room_id: 6979222, show_status: 1, videoLoop: 0 } }, '6979222', NOW)).toThrow()
    expect(() => douyuMetadata({ data: { ...data, room_id: 6979222, show_status: 1, videoLoop: 0 } }, '6979222', NOW)).toThrow()
    expect(() => douyuMetadata({ room: { ...data, room_id: 6979222, show_status: [1], videoLoop: 0 } }, '6979222', NOW)).toThrow()
    expect(() => douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 1 } }, '6979222', NOW)).toThrow()
    expect(() => douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 1, videoLoop: 0, room_biz_all: { videoLoop: 1 } } }, '6979222', NOW)).toThrow()
    expect(() => douyuMetadata({ room: { ...data, room_id: 6979222, show_status: 1, videoLoop: 2 } }, '6979222', NOW)).toThrow()
  })

  it('derives Bilibili full-resolution WebP fallback URLs only for clean BFS hdslb URLs', () => {
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/face/abc.jpg')).toBe('https://i2.hdslb.com/bfs/face/abc.jpg@.webp')
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/garb/abc.png')).toBe('https://i2.hdslb.com/bfs/garb/abc.png@.webp')
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/face/abc.avif')).toBe('https://i2.hdslb.com/bfs/face/abc.avif@.webp')
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/face/abc.jpg@128w_128h.webp')).toBeNull()
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/face/abc%40128w.jpg')).toBeNull()
    expect(bilibiliAvatarWebpFallbackUrl('https://i2.hdslb.com/bfs/face/abc.jpg?token=1')).toBeNull()
    expect(bilibiliAvatarWebpFallbackUrl('https://attacker.example/bfs/face/abc.jpg')).toBeNull()
    expect(bilibiliAvatarWebpFallbackUrl('http://i2.hdslb.com/bfs/face/abc.jpg')).toBeNull()
  })

  it('reads Bilibili canonical rooms and excludes untrusted image URLs', () => {
    const room_info = { room_id: 123, live_status: 2, title: '轮播标题', live_start_time: 1794614400 }
    const anchor_info = { base_info: { uname: '主播甲', face: 'https://attacker.example/image.svg' } }
    expect(bilibiliMetadata({ code: 0, data: { room_info, anchor_info } }, NOW)).toMatchObject({ roomId: '123', nickname: '主播甲', status: 'replay', avatarUrl: null })
    expect(() => bilibiliMetadata({ code: -352, data: {} }, NOW)).toThrow()
  })

  it('extracts Huya static JSON without executing scripts, including offline profiles', () => {
    const page = html('TT_ROOM_DATA', { profileRoom: 123, state: 'OFF', introduction: '标题', startTime: NOW / 1000 - 60 })
      + html('TT_PROFILE_INFO', { nick: '主播乙', avatar: 'https://huyaimg.msstatic.com/avatar.jpg' })
    expect(huyaMetadata(page, NOW)).toMatchObject({ roomId: '123', status: 'offline', nickname: '主播乙', lastStartedAt: NOW - 60_000 })
    expect(() => huyaMetadata('<script>globalThis.executed = true</script>', NOW)).toThrow()
  })

  it('collects Huya replay rooms as replay rather than treating them as acquisition failures', () => {
    const page = html('TT_ROOM_DATA', { profileRoom: 10188, state: 'REPLAY', isReplay: true, introduction: '回放标题', startTime: NOW / 1000 - 60 })
      + html('TT_PROFILE_INFO', { nick: '主播甲', avatar: 'https://huyaimg.msstatic.com/avatar.jpg' })
    expect(huyaMetadata(page, NOW)).toMatchObject({ roomId: '10188', status: 'replay', nickname: '主播甲', title: '回放标题',
      avatarUrl: 'https://huyaimg.msstatic.com/avatar.jpg', lastStartedAt: NOW - 60_000 })
  })

  it('keeps a Twitch API error distinct from a channel with a null stream', () => {
    const user = { id: '123', login: 'test', displayName: '测试主播', stream: null, broadcastSettings: { title: '上次标题' } }
    expect(twitchMetadata({ data: { user } }, 'test', NOW)).toMatchObject({ nickname: '测试主播', status: 'offline', title: '上次标题' })
    expect(() => twitchMetadata({ data: { user }, errors: [{ message: 'rate limited' }] }, 'test', NOW)).toThrow()
    expect(() => twitchMetadata({ data: { user: { ...user, stream: undefined } } }, 'test', NOW)).toThrow()
  })

  it('reads Douyin offline data without requiring a playable stream', () => {
    expect(douyinMetadata({ webRoom: '123', status: 4, title: '上次直播', nickname: '主播丙', stream: {}, h264: {} }, NOW)).toMatchObject({ status: 'offline', nickname: '主播丙', title: '上次直播', lastStartedAt: null })
    expect(() => douyinMetadata({ webRoom: '123', status: 0, stream: {}, h264: {} }, NOW)).toThrow()
  })

  it('reads the YouTube broadcast start and preserves specific video URLs versus channel /live URLs', () => {
    const player = { videoDetails: { videoId: '12345678901', channelId: CHANNEL, isLiveContent: true, author: '频道甲', title: '直播标题' },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true, startTimestamp: '2026-11-14T23:00:00Z' } } } }
    expect(youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/watch?v=12345678901', NOW)).toMatchObject({
      roomId: CHANNEL, url: 'https://www.youtube.com/watch?v=12345678901', status: 'live', lastStartedAt: NOW - 3_600_000,
    })
    expect(youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/live/12345678901', NOW)).toMatchObject({
      roomId: CHANNEL, url: 'https://www.youtube.com/watch?v=12345678901', status: 'live',
    })
    // A channel /live request stays canonicalized to the channel even if YouTube redirects it to a current /watch page.
    expect(youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/@test/live')).toMatchObject({
      roomId: CHANNEL, url: `https://www.youtube.com/channel/${CHANNEL}/live`, status: 'live',
    })
    // A video request that redirects to a different video or returns mismatched player videoId is rejected.
    expect(() => youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/watch?v=abcdefghijk')).toThrow()
    expect(() => youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/watch?v=abcdefghijk', NOW, 'https://www.youtube.com/watch?v=abcdefghijk')).toThrow()
    // An explicit /channel/<id>/live request must not be silently attributed to a different channel.
    expect(() => youtubeMetadata(html('ytInitialPlayerResponse', player), 'https://www.youtube.com/watch?v=12345678901', NOW, 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/live')).toThrow()
    expect(() => youtubeMetadata('<html>请完成验证</html>', 'https://www.youtube.com/@test/live', NOW)).toThrow()
  })

  it('reads YouTube JSON followed by DOM scripts without executing the scripts', () => {
    const player = { videoDetails: { channelId: CHANNEL, isLiveContent: true, author: '频道甲', title: '含有 } 和 " 的标题' },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } } }
    const page = html('ytInitialPlayerResponse', player).replace('</script>', 'globalThis.youtubeMetadataExecuted = true;</script>')
    expect(youtubeMetadata(page, 'https://www.youtube.com/watch?v=12345678901', NOW)).toMatchObject({ roomId: CHANNEL, status: 'live', title: player.videoDetails.title })
    expect(Reflect.get(globalThis, 'youtubeMetadataExecuted')).toBeUndefined()
    const expression = `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)} + malicious();</script>`
    expect(() => youtubeMetadata(expression, 'https://www.youtube.com/watch?v=12345678901', NOW)).toThrow()
  })

  it('collects public watch results when playback is blocked, without confusing recommendations for the owner', () => {
    const current = { currentVideoEndpoint: { watchEndpoint: { videoId: 'We5j4c4AcDg' } }, contents: { twoColumnWatchNextResults: {
      results: { results: { contents: [
        { videoPrimaryInfoRenderer: { title: { runs: [{ text: '当前直播标题' }] }, viewCount: { videoViewCountRenderer: { isLive: true } } } },
        { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: { title: { runs: [{ text: '当前主播' }] },
          navigationEndpoint: { browseEndpoint: { browseId: CHANNEL } }, thumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }] } } } } },
      ] } },
      secondaryResults: { videoOwnerRenderer: { title: { simpleText: '推荐主播' }, navigationEndpoint: { browseEndpoint: { browseId: 'UCabcdefghijklmnopqrstuv' } } } },
    } } }
    const blocked = html('ytInitialPlayerResponse', { playabilityStatus: { status: 'LOGIN_REQUIRED' } })
    expect(youtubeMetadata(blocked + html('ytInitialData', current), 'https://www.youtube.com/watch?v=We5j4c4AcDg', NOW)).toMatchObject({
      roomId: CHANNEL, nickname: '当前主播', title: '当前直播标题', status: 'live', avatarUrl: 'https://yt3.ggpht.com/avatar.jpg', lastStartedAt: null,
    })
    expect(() => youtubeMetadata(blocked + html('ytInitialData', current), 'https://www.youtube.com/watch?v=12345678901', NOW)).toThrow()
    const unavailable = { ...current, contents: { twoColumnWatchNextResults: { secondaryResults: current.contents.twoColumnWatchNextResults } } }
    expect(() => youtubeMetadata(blocked + html('ytInitialData', unavailable), 'https://www.youtube.com/watch?v=We5j4c4AcDg', NOW)).toThrow()
    const ordinary = structuredClone(current)
    ordinary.contents.twoColumnWatchNextResults.results.results.contents[0]!.videoPrimaryInfoRenderer!.viewCount.videoViewCountRenderer.isLive = false
    expect(youtubeMetadata(html('ytInitialData', ordinary), 'https://www.youtube.com/watch?v=We5j4c4AcDg', NOW).status).toBe('unknown')
  })

  it('recognizes modern YouTube stream cards and uses the live card title instead of an archived or upcoming stream', () => {
    const card = (title: string, live: boolean) => ({ richItemRenderer: { content: { lockupViewModel: {
      contentType: 'LOCKUP_CONTENT_TYPE_VIDEO', metadata: { lockupMetadataViewModel: { title: { content: title } } },
      contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: {
        badgeStyle: live ? 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' : 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT',
      } }] } }] } },
    } } } })
    const initial = { metadata: { channelMetadataRenderer: { externalId: CHANNEL, title: '频道甲' } },
      contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true,
        endpoint: { commandMetadata: { webCommandMetadata: { url: '/@test/streams' } } },
        content: { richGridRenderer: { contents: [card('上次直播标题', false), card('当前直播标题', true)] } },
      } }] } } }
    expect(youtubeMetadata(html('ytInitialData', initial), 'https://www.youtube.com/@test/streams', NOW)).toMatchObject({ status: 'live', title: '当前直播标题' })
    initial.contents.twoColumnBrowseResultsRenderer.tabs[0]!.tabRenderer.content.richGridRenderer.contents = [card('下次直播标题', false)]
    expect(youtubeMetadata(html('ytInitialData', initial), 'https://www.youtube.com/@test/streams', NOW)).toMatchObject({ status: 'offline', title: '下次直播标题' })
    initial.contents.twoColumnBrowseResultsRenderer.tabs[0]!.tabRenderer.endpoint.commandMetadata.webCommandMetadata.url = '/@test/featured'
    expect(() => youtubeMetadata(html('ytInitialData', initial), 'https://www.youtube.com/@test/streams', NOW)).toThrow()
  })

  it('requires a selected YouTube streams tab and ignores live recommendations outside it', () => {
    const initial = { metadata: { channelMetadataRenderer: { externalId: CHANNEL, title: '频道甲' } },
      contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { videoRenderer: { title: { simpleText: '最近直播标题' } } } } }] } },
      recommendations: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }
    expect(youtubeMetadata(html('ytInitialData', initial), 'https://www.youtube.com/@test/streams', NOW)).toMatchObject({ status: 'offline', nickname: '频道甲', title: '最近直播标题', lastStartedAt: null })
    expect(() => youtubeMetadata(html('ytInitialData', initial), 'https://www.youtube.com/@test/live', NOW)).toThrow()
  })

  it('rejects missing, invalid, future and ambiguous local start times', () => {
    for (const value of [undefined, null, '', 0, -1, Infinity, NOW + 1, '2026-11-14', 'yesterday']) expect(metadataTime(value, NOW)).toBeNull()
    expect(metadataTime('2026-11-14 10:00:00', NOW)).toBe(Date.parse('2026-11-14T02:00:00Z'))
    expect(metadataTime((NOW - 1000) / 1000, NOW)).toBe(NOW - 1000)
  })
})
