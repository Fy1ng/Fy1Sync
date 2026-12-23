import { describe, expect, it } from 'vitest'
import { getPlatformLabel, matchesPlatformDomain, parseSourceInput, toDescriptor, type DynamicPlatformMatchEntry } from './mediaSources'

function expectOk(input: string) {
  const result = parseSourceInput(input)
  if (!result.ok) throw new Error(`expected ${input} to parse, got ${result.message}`)
  return result
}

describe('parseSourceInput', () => {
  it('routes YouTube live pages and Bilibili rooms through main acquisition', () => {
    const youtube = expectOk('https://www.youtube.com/watch?v=abcdefghijk')
    expect(youtube.platform).toBe('youtube')
    expect(youtube.needsResolve).toBe(true)
    const bilibili = expectOk('https://live.bilibili.com/123456')
    expect(bilibili.platform).toBe('bilibili')
    expect(bilibili.needsResolve).toBe(true)
  })
  it('recognises a Twitch channel page and marks it for resolution', () => {
    const result = expectOk('https://www.twitch.tv/esl_csgo')
    expect(result.platform).toBe('twitch')
    expect(result.channel).toBe('esl_csgo')
    expect(result.needsResolve).toBe(true)
    expect(result.kind).toBe('hls')
    expect(result.label).toBe('Twitch / esl_csgo')
  })

  it('accepts a Twitch link without a scheme or with extra path', () => {
    expect(expectOk('twitch.tv/esl_csgo').channel).toBe('esl_csgo')
    expect(expectOk('https://m.twitch.tv/esl_csgo/videos').channel).toBe('esl_csgo')
  })

  it('recognises a Douyu room', () => {
    const result = expectOk('https://www.douyu.com/9999')
    expect(result.platform).toBe('douyu')
    expect(result.channel).toBe('9999')
    expect(result.needsResolve).toBe(true)
  })

  it('keeps a Douyu vanity path as the channel for server-side mapping', () => {
    expect(expectOk('douyu.com/dyshow').channel).toBe('dyshow')
  })

  it.each([
    'https://live.douyin.com/12345678901234567890', 'live.douyin.com/12345',
    'https://v.douyin.com/abCD123/', '主播正在直播 https://v.douyin.com/abCD123/。',
    'https://v.douyin.com/NKM8SvW_MGA/', '主播正在直播 https://v.douyin.com/NKM8SvW_MGA/ 0@7.com :2pm',
    'https://webcast.amemv.com/webcast/reflow/7123456789012345678?app_id=1128',
  ])('classifies a supported Douyin link for platform acquisition: %s', input => {
    expect(expectOk(input)).toMatchObject({ platform: 'douyin', kind: 'hls', needsResolve: true })
  })

  it('does not turn a reflow room id into a web room channel or change the numeric default', () => {
    expect(expectOk('https://webcast.amemv.com/webcast/reflow/7123456789012345678').channel).toBeUndefined()
    expect(expectOk('12345').platform).toBe('douyu')
  })

  it.each(['https://www.douyin.com/user/12345', 'https://live.douyin.com/123.mp4',
    'https://v.douyin.com/abc.m3u8', 'https://live.douyin.com:8443/12345',
    'https://user:password@live.douyin.com/12345'])('rejects a Douyin page instead of routing it as direct media: %s', input => {
    expect(parseSourceInput(input)).toMatchObject({ ok: false, reason: 'unsupported-page' })
  })

  it.each(['huya.com/660000', 'https://www.huya.com/kpl', 'https://m.huya.com/lpl?from=share', 'https://huya.com/room-name/'])(
    'recognises a Huya room and keeps its identity for acquisition: %s', (input) => {
      const result = expectOk(input)
      expect(result).toMatchObject({ platform: 'huya', needsResolve: true, suggestProxy: true })
      expect(result.url).toBe(`https://www.huya.com/${result.channel}`)
    },
  )

  it.each([
    'https://huya.com/', `https://huya.com/${'x'.repeat(65)}`, 'https://huya.com/bad%2Froom',
    'https://huya.com/video/play', 'https://huya.com/660000/extra', 'https://huya.com:8443/kpl',
    'https://user:password@huya.com/kpl', 'https://huya.com/kp\nl', 'https://www.m.huya.com/kpl',
  ])('rejects an invalid Huya room: %s', (input) => {
    expect(parseSourceInput(input)).toMatchObject({ ok: false, reason: 'unsupported-page' })
  })

  it('rejects a platform link with no channel', () => {
    const result = parseSourceInput('https://www.twitch.tv/')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe('unsupported-page')
  })

  it('requires main registration for a direct HLS playlist', () => {
    const result = expectOk('https://cdn.example.com/live/index.m3u8?token=abc')
    expect(result.platform).toBe('direct')
    expect(result.kind).toBe('hls')
    expect(result.needsResolve).toBe(true)
    expect(result.suggestProxy).toBe(true)
  })

  it('accepts progressive files', () => {
    expect(expectOk('https://cdn.example.com/a.mp4').kind).toBe('progressive')
    expect(expectOk('https://cdn.example.com/a.webm').kind).toBe('progressive')
  })

  it('treats same-origin paths as local and needing no proxy', () => {
    const result = expectOk('/test-sources/countdown-00-45.mp4')
    expect(result.platform).toBe('test')
    expect(result.suggestProxy).toBe(false)
    expect(result.needsResolve).toBe(false)
  })

  it.each(['blob:http://127.0.0.1:5173/8f7c', 'data:video/mp4;base64,AAAA', 'file:///C:/video.mp4'])('rejects local media inputs: %s', input => {
    const result = parseSourceInput(input)
    expect(result).toMatchObject({ ok: false, reason: 'unsupported-scheme' })
    if (!result.ok) expect(result.message).not.toContain('本地文件')
  })

  it('rejects an empty input', () => {
    const result = parseSourceInput('   ')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('empty')
  })

  it('accepts valid rtmp/rtmps direct streams and rejects unsupported schemes or raw control characters', () => {
    expect(expectOk('rtmp://127.0.0.1/live/key')).toMatchObject({
      platform: 'direct',
      kind: 'progressive',
      url: 'rtmp://127.0.0.1/live/key',
      needsResolve: true,
      suggestProxy: true,
      label: '127.0.0.1',
    })
    expect(expectOk('rtmps://Pull.Example.com:8443/live/stream?sig=1')).toMatchObject({
      platform: 'direct',
      url: 'rtmps://pull.example.com:8443/live/stream?sig=1',
      label: 'pull.example.com',
    })
    expect(parseSourceInput('\nrtmp://127.0.0.1/live/key')).toMatchObject({ ok: false, reason: 'not-a-url' })
    expect(parseSourceInput('rtmp://127.0.0.1/live')).toMatchObject({ ok: false, reason: 'not-a-url' })

    const result = parseSourceInput('rtmpe://example.com/live/key')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('unsupported-scheme')
  })

  it('accepts an extensionless HTTP address for content detection', () => {
    const result = parseSourceInput('https://example.com/some/article')
    expect(result).toMatchObject({ ok: true, platform: 'direct', needsResolve: true })
  })

  it('rejects DASH explicitly', () => {
    const result = parseSourceInput('https://example.com/stream.mpd')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('DASH')
  })
})

describe('toDescriptor', () => {
  it('passes a direct url through', () => {
    const descriptor = toDescriptor(expectOk('https://cdn.example.com/a.m3u8'))
    expect(descriptor.url).toBe('https://cdn.example.com/a.m3u8')
    expect(descriptor.viaProxy).toBe(false)
  })

  it('passes the opaque media registration through without constructing an HTTP proxy', () => {
    const descriptor = toDescriptor(expectOk('https://cdn.example.com/a.m3u8'), {
      url: 'app://app/media/opaque-id',
      viaProxy: false,
    })
    expect(descriptor.url).toBe('app://app/media/opaque-id')
    expect(descriptor.input).toBe('https://cdn.example.com/a.m3u8')
  })

  it('never wraps URLs even when legacy metadata says viaProxy', () => {
    const descriptor = toDescriptor(expectOk('https://cdn.example.com/a.m3u8'), {
      url: 'app://app/media/registered-id',
      viaProxy: true,
    })
    expect(descriptor.url).toBe('app://app/media/registered-id')
    expect(descriptor.viaProxy).toBe(true)
  })

  it('carries the resolved url for platform sources', () => {
    const descriptor = toDescriptor(expectOk('https://www.twitch.tv/esl_csgo'), {
      url: 'https://usher.example/playlist.m3u8',
      viaProxy: true,
    })
    expect(descriptor.platform).toBe('twitch')
    expect(descriptor.input).toBe('https://www.twitch.tv/esl_csgo')
    expect(descriptor.url).toContain('usher.example')
  })
})


it('classifies numeric Douyu aliases and preserves rid URLs for main-process identity resolution', () => {
  expect(expectOk('6657')).toMatchObject({ platform: 'douyu', url: '6657', needsResolve: true })
  const input = 'https://www.douyu.com/topic/x?rid=6657'
  expect(expectOk(input)).toMatchObject({ platform: 'douyu', url: input, channel: '6657', needsResolve: true })
})

describe('dynamic plugin platform matching', () => {
  const dynamicPlatforms: readonly DynamicPlatformMatchEntry[] = [
    {
      id: 'direct',
      label: 'Ignored Reserved',
      domains: ['reserved.example'],
    },
    {
      id: 'mocktv',
      label: 'MockTV',
      domains: ['live.mocktv.example', '*.play.mocktv.example'],
      supportsRoomId: false,
    },
  ]

  it('matches exact and wildcard subdomain patterns strictly', () => {
    expect(matchesPlatformDomain('live.mocktv.example', ['live.mocktv.example'])).toBe(true)
    expect(matchesPlatformDomain('LIVE.MOCKTV.EXAMPLE.', ['live.mocktv.example'])).toBe(true)
    expect(matchesPlatformDomain('cn.play.mocktv.example', ['*.play.mocktv.example'])).toBe(true)
    expect(matchesPlatformDomain('a.b.play.mocktv.example', ['*.play.mocktv.example'])).toBe(true)
    expect(matchesPlatformDomain('play.mocktv.example', ['*.play.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('evilplay.mocktv.example', ['*.play.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('a..play.mocktv.example', ['*.play.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('live.mocktv.example..', ['live.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('other.example', ['live.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('', ['live.mocktv.example'])).toBe(false)
    expect(matchesPlatformDomain('live.mocktv.example', [])).toBe(false)
  })

  it('normalizes a single trailing DNS dot across built-in platforms and rejects empty DNS labels', () => {
    expect(parseSourceInput('https://www.youtube.com./watch?v=abcdefghijk')).toMatchObject({ ok: true, platform: 'youtube' })
    expect(parseSourceInput('https://live.bilibili.com./123456')).toMatchObject({ ok: true, platform: 'bilibili', channel: '123456' })
    expect(parseSourceInput('https://www.douyu.com./6657')).toMatchObject({ ok: true, platform: 'douyu', channel: '6657' })
    expect(parseSourceInput('https://www.twitch.tv./eslcs')).toMatchObject({ ok: true, platform: 'twitch', channel: 'eslcs' })
    expect(parseSourceInput('https://www.huya.com./kpl')).toMatchObject({ ok: true, platform: 'huya', channel: 'kpl' })
    expect(parseSourceInput('https://a..play.mocktv.example/room99', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'direct' })
  })

  it('classifies dynamic plugin platform URLs instead of falling through to direct media', () => {
    const exact = parseSourceInput('https://live.mocktv.example/room99', dynamicPlatforms)
    expect(exact).toMatchObject({
      ok: true,
      platform: 'mocktv',
      kind: 'hls',
      url: 'https://live.mocktv.example/room99',
      channel: 'room99',
      needsResolve: true,
      suggestProxy: true,
      label: 'MockTV / room99',
    })

    const wildcard = parseSourceInput('cn.play.mocktv.example/finals', dynamicPlatforms)
    expect(wildcard).toMatchObject({
      ok: true,
      platform: 'mocktv',
      channel: 'finals',
      needsResolve: true,
      label: 'MockTV / finals',
    })

    const rootOnly = parseSourceInput('https://live.mocktv.example/', dynamicPlatforms)
    expect(rootOnly).toMatchObject({
      ok: true,
      platform: 'mocktv',
      needsResolve: true,
      label: 'MockTV',
    })
    if (rootOnly.ok) expect(rootOnly.channel).toBeUndefined()

    // Reserved platform IDs in dynamic catalog must never hijack direct streams.
    expect(parseSourceInput('https://reserved.example/live', dynamicPlatforms)).toMatchObject({
      ok: true,
      platform: 'direct',
    })
  })

  it('preserves bare numeric Douyu IDs, explicit direct extensions, RTMP, test fixtures, and built-in platforms when dynamicPlatforms is passed', () => {
    expect(parseSourceInput('6657', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'douyu', channel: '6657' })
    expect(parseSourceInput('https://live.mocktv.example/cdn/stream.m3u8', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'direct', kind: 'hls' })
    expect(parseSourceInput('https://live.mocktv.example/vod/clip.mp4', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'direct', kind: 'progressive' })
    expect(parseSourceInput('https://live.mocktv.example/live/feed.flv', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'direct', kind: 'progressive' })
    expect(parseSourceInput('rtmp://live.mocktv.example/live/key', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'direct' })
    expect(parseSourceInput('/test-sources/official.mp4', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'test', needsResolve: false })
    expect(parseSourceInput('https://live.bilibili.com/123456', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'bilibili', channel: '123456' })
    expect(parseSourceInput('https://www.twitch.tv/eslcs', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'twitch', channel: 'eslcs' })
    expect(parseSourceInput('https://www.youtube.com/watch?v=abcdefghijk', dynamicPlatforms)).toMatchObject({ ok: true, platform: 'youtube' })
  })

  it('resolves built-in and dynamic platform labels with fallback', () => {
    expect(getPlatformLabel('bilibili')).toBe('哔哩哔哩')
    expect(getPlatformLabel('mocktv', { mocktv: 'MockTV' })).toBe('MockTV')
    expect(getPlatformLabel('mocktv', { mocktv: '   ' })).toBe('mocktv')
    expect(getPlatformLabel('unknown_tv')).toBe('unknown_tv')
  })

  it('routes unknown non-direct URLs to an active fallback platform while keeping explicit direct media and dedicated platforms prioritized', () => {
    const withFallback: readonly DynamicPlatformMatchEntry[] = [
      // Even if a fallback plugin appears FIRST and declares overlapping domains, dedicated platforms MUST still win.
      { id: 'ytdlp-generic', label: '通用取流', domains: ['live.mocktv.example'], isFallback: true, state: 'ready' },
      ...dynamicPlatforms,
    ]
    // Dedicated dynamic platform wins over fallback.
    expect(parseSourceInput('https://live.mocktv.example/room99', withFallback)).toMatchObject({ ok: true, platform: 'mocktv' })
    // Built-in platforms keep their platform identity (renderer sources.tsx handles pure-core fallback if unowned).
    expect(parseSourceInput('https://www.twitch.tv/shroud', withFallback)).toMatchObject({ ok: true, platform: 'twitch' })
    // Explicit direct media & RTMP never get hijacked by fallback.
    expect(parseSourceInput('https://kick.com/cdn/live.m3u8', withFallback)).toMatchObject({ ok: true, platform: 'direct', kind: 'hls' })
    expect(parseSourceInput('https://kick.com/vod/clip.mp4', withFallback)).toMatchObject({ ok: true, platform: 'direct', kind: 'progressive' })
    expect(parseSourceInput('rtmp://kick.com/app/key', withFallback)).toMatchObject({ ok: true, platform: 'direct' })
    // Unknown webpage URL routes to active fallback platform.
    expect(parseSourceInput('https://kick.com/xqc', withFallback)).toMatchObject({
      ok: true,
      platform: 'ytdlp-generic',
      url: 'https://kick.com/xqc',
      needsResolve: true,
      label: '通用取流 / kick.com',
    })
    // Track 4: Enabled `'failed'` fallback still owns unknown URLs so real failure surfaces instead of silent `'direct'` misclassification;
    // `'missing'` fallback falls back cleanly to `'direct'`.
    const failedFallback: readonly DynamicPlatformMatchEntry[] = [
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'failed' },
    ]
    expect(parseSourceInput('https://kick.com/xqc', failedFallback)).toMatchObject({ ok: true, platform: 'ytdlp-generic' })
    const missingFallback: readonly DynamicPlatformMatchEntry[] = [
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'missing' },
    ]
    expect(parseSourceInput('https://kick.com/xqc', missingFallback)).toMatchObject({ ok: true, platform: 'direct' })

    // Failed dedicated plugin still owns its declared domain (never hijacked to active fallback).
    const failedDedicatedWithFallback: readonly DynamicPlatformMatchEntry[] = [
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'ready' },
      { id: 'mocktv', label: 'MockTV', domains: ['live.mocktv.example'], state: 'failed' },
    ]
    expect(parseSourceInput('https://live.mocktv.example/room99', failedDedicatedWithFallback)).toMatchObject({ ok: true, platform: 'mocktv' })

    // Explicit direct HLS under platform subdomain stays `'direct'`, while YouTube handles ending in `.ts` stay `'youtube'`,
    // and invalid platform pages (missing Douyu room) remain rejected.
    expect(parseSourceInput('https://live-hls.twitch.tv/stream.m3u8', withFallback)).toMatchObject({ ok: true, platform: 'direct', kind: 'hls' })
    expect(parseSourceInput('https://www.youtube.com/@example.ts', withFallback)).toMatchObject({ ok: true, platform: 'youtube' })
    expect(parseSourceInput('https://www.douyu.com/', withFallback)).toMatchObject({ ok: false, reason: 'unsupported-page' })

    // B4: Dedicated non-builtin plugin claiming a mainstream domain (e.g. twitch.tv) wins over built-ins & fallback regardless of order.
    const customTwitchFirst: readonly DynamicPlatformMatchEntry[] = [
      { id: 'custom-twitch', label: 'MyTwitch', domains: ['twitch.tv', '*.twitch.tv'], state: 'ready' },
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'ready' },
    ]
    const fallbackFirst: readonly DynamicPlatformMatchEntry[] = [...customTwitchFirst].reverse()
    expect(parseSourceInput('https://www.twitch.tv/shroud', customTwitchFirst)).toMatchObject({ ok: true, platform: 'custom-twitch' })
    expect(parseSourceInput('https://www.twitch.tv/shroud', fallbackFirst)).toMatchObject({ ok: true, platform: 'custom-twitch' })
    expect(parseSourceInput('twitch.tv/shroud', fallbackFirst)).toMatchObject({ ok: true, platform: 'custom-twitch', url: 'https://twitch.tv/shroud' })
    expect(parseSourceInput('kick.com/xqc', fallbackFirst)).toMatchObject({ ok: true, platform: 'ytdlp-generic', url: 'https://kick.com/xqc' })

    // R2-B2: Dedicated non-builtin Douyin plugin beats built-in & fallback on full URL, bare domain, AND share caption,
    // while invalid Douyin links remain rejected when no dedicated Douyin domain plugin owns them.
    const customDouyinWithFallback: readonly DynamicPlatformMatchEntry[] = [
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'ready' },
      { id: 'custom-douyin', label: 'MyDouyin', domains: ['live.douyin.com', 'v.douyin.com'], state: 'ready' },
    ]
    expect(parseSourceInput('https://live.douyin.com/123456', customDouyinWithFallback)).toMatchObject({ ok: true, platform: 'custom-douyin' })
    expect(parseSourceInput('live.douyin.com/123456', customDouyinWithFallback)).toMatchObject({ ok: true, platform: 'custom-douyin' })
    expect(parseSourceInput('主播正在直播 https://v.douyin.com/abCD123/。', customDouyinWithFallback)).toMatchObject({
      ok: true,
      platform: 'custom-douyin',
      url: 'https://v.douyin.com/abCD123/',
    })
    const onlyFallback: readonly DynamicPlatformMatchEntry[] = [
      { id: 'ytdlp-generic', label: '通用取流', isFallback: true, state: 'ready' },
    ]
    expect(parseSourceInput('https://live.douyin.com/not-a-room', onlyFallback)).toMatchObject({ ok: false, reason: 'unsupported-page' })
    expect(parseSourceInput('https://www.douyin.com/user/123', onlyFallback)).toMatchObject({ ok: false, reason: 'unsupported-page' })
  })
})
