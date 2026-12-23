import { describe, expect, it } from 'vitest'
import { lastSource, lastSourceDisplayTitle, loadLastSources, saveLastSources, LAST_SOURCES_STORAGE_KEY } from './lastSources'
import type { MediaDescriptor } from '../core/types'

const descriptor: MediaDescriptor = { platform: 'bilibili', input: '123', label: '主播', kind: 'hls',
  url: 'app://app/buffer/private-capability/index.m3u8', loop: false, viaProxy: true }
function memory() {
  let text: string | null = null
  return { getItem: () => text, setItem: (_key: string, next: string) => { text = next } }
}
describe('last loaded sources', () => {
  it('persists both role assignments and only reusable source inputs', () => {
    const storage = memory()
    const official = lastSource(descriptor)!
    const commentary = lastSource({ ...descriptor, platform: 'douyin', input: '123' })!
    saveLastSources({ official, commentary }, storage)
    expect(loadLastSources(storage)).toEqual({ official: { input: 'https://live.bilibili.com/123', platform: 'bilibili', label: '主播' },
      commentary: { input: 'https://live.douyin.com/123', platform: 'douyin', label: '主播' } })
    expect(storage.getItem()).not.toContain('private-capability')
  })

  it('reopens the broadcaster channel rather than an expired YouTube broadcast', () => {
    expect(lastSource({ ...descriptor, platform: 'youtube', input: 'https://youtu.be/abcdefghijk', sourceRoom: 'UC1234567890123456789012' })?.input)
      .toBe('https://www.youtube.com/channel/UC1234567890123456789012/live')
  })

  it('remembers shorthand inputs with their explicitly selected platform', () => {
    expect(lastSource({ ...descriptor, input: 'b 123' })?.input).toBe('https://live.bilibili.com/123')
    expect(lastSource({ ...descriptor, input: 'dy123', platform: 'douyu' })?.input).toBe('https://www.douyu.com/123')
    expect(lastSource({ ...descriptor, input: 'hy kpl', platform: 'huya' })?.input).toBe('https://www.huya.com/kpl')
  })

  it.each(['blob:app://app/test', 'app://app/buffer/capability', 'file:///C:/test.mp4', 'https://user:secret@cdn.test/a.mp4', '/media/private-capability'])('does not retain temporary or credential-bearing inputs: %s', input => {
    expect(lastSource({ ...descriptor, input, platform: 'direct' })).toBeNull()
  })

  it('does not retain local files or RTMP/RTMPS URLs (with or without query), and actively scrubs pre-existing RTMP entries', () => {
    expect(lastSource({ ...descriptor, platform: 'file', kind: 'file', input: 'video.mp4' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'direct', input: 'http://localhost:8080/live.m3u8' })?.input).toBe('http://localhost:8080/live.m3u8')
    expect(lastSource({ ...descriptor, platform: 'direct', input: 'rtmp://127.0.0.1/live/STREAM_KEY' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'direct', input: 'rtmps://pull.example.com/live/STREAM_KEY?token=1' })).toBeNull()

    // Direct saveLastSources call must also refuse to persist RTMP entries.
    const storage = memory()
    saveLastSources({
      official: { input: 'rtmp://127.0.0.1/live/SECRET_KEY', platform: 'direct', label: 'RTMP' },
      commentary: lastSource(descriptor)!,
    }, storage)
    expect(storage.getItem()).not.toContain('SECRET_KEY')
    expect(storage.getItem()).not.toContain('rtmp://')
    expect(loadLastSources(storage)).toEqual({ commentary: lastSource(descriptor) })

    // Pre-existing RTMP entry alongside a valid role is actively scrubbed from storage on load.
    storage.setItem(LAST_SOURCES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sources: {
        official: { input: 'rtmps://pull.example.com/live/LEGACY_SECRET', platform: 'direct', label: 'Legacy' },
        commentary: lastSource(descriptor),
      },
    }))
    expect(loadLastSources(storage)).toEqual({ commentary: lastSource(descriptor) })
    expect(storage.getItem()).not.toContain('LEGACY_SECRET')

    // Read-only storage write failure during scrub must still return valid sibling roles.
    const readOnly = {
      getItem: () => JSON.stringify({
        version: 1,
        sources: {
          official: lastSource(descriptor),
          commentary: { input: 'rtmp://127.0.0.1/live/RO_SECRET', platform: 'direct', label: 'RO' },
        },
      }),
      setItem: () => { throw new Error('quota exceeded') },
    }
    expect(loadLastSources(readOnly)).toEqual({ official: lastSource(descriptor) })

    // Oversized (>32 KiB) or corrupt JSON containing rtmp:// is actively scrubbed.
    storage.setItem(LAST_SOURCES_STORAGE_KEY, `{"broken":"rtmp://host/live/CORRUPT_SECRET`)
    expect(loadLastSources(storage)).toEqual({})
    expect(storage.getItem()).not.toContain('CORRUPT_SECRET')

    storage.setItem(LAST_SOURCES_STORAGE_KEY, `rtmp://host/live/HUGE_SECRET/${'x'.repeat(33_000)}`)
    expect(loadLastSources(storage)).toEqual({})
    expect(storage.getItem()).not.toContain('HUGE_SECRET')

    // Valid HTTP source carrying an RTMP URL/key inside its custom label is scrubbed on both save and load.
    const httpWithRtmpLabel: MediaDescriptor = {
      platform: 'direct',
      kind: 'hls',
      url: 'app://app/buffer/direct/index.m3u8',
      input: 'https://cdn.example.com/live/main.m3u8',
      label: '主路 rtmps://edge.example.com:8443/live/LABEL_SECRET_KEY?token=1',
      customLabel: true,
      loop: false,
      viaProxy: false,
    }
    const sanitized = lastSource(httpWithRtmpLabel)
    expect(sanitized).toEqual({
      input: 'https://cdn.example.com/live/main.m3u8',
      platform: 'direct',
      label: '主路',
      customLabel: true,
    })
    saveLastSources({ official: { input: 'https://cdn.example.com/live/main.m3u8', platform: 'direct', label: '备份 rtmp://push.example/live/SAVE_SECRET', customLabel: true } }, storage)
    expect(storage.getItem()).not.toMatch(/SAVE_SECRET|rtmp:\/\//i)

    storage.setItem(LAST_SOURCES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sources: {
        official: {
          input: 'https://cdn.example.com/live/main.m3u8',
          platform: 'direct',
          label: '旧标签 rtmps://edge.example.com/live/LEGACY_LABEL_SECRET',
          customLabel: true,
        },
      },
    }))
    expect(loadLastSources(storage)).toEqual({
      official: {
        input: 'https://cdn.example.com/live/main.m3u8',
        platform: 'direct',
        label: '旧标签',
        customLabel: true,
      },
    })
    expect(storage.getItem()).not.toMatch(/LEGACY_LABEL_SECRET|rtmps?:\/\//i)
  })

  it('retains valid slots when the other slot is invalid, and tolerates corrupt storage', () => {
    const storage = memory()
    storage.setItem(LAST_SOURCES_STORAGE_KEY, JSON.stringify({ version: 1, sources: { official: lastSource(descriptor), commentary: { input: 'file:///secret', platform: 'file', label: 'bad' } } }))
    expect(loadLastSources(storage)).toEqual({ official: lastSource(descriptor) })
    storage.setItem(LAST_SOURCES_STORAGE_KEY, '{broken')
    expect(loadLastSources(storage)).toEqual({})
    expect(() => saveLastSources({}, { getItem: () => null, setItem: () => { throw new Error('quota exceeded') } })).not.toThrow()
  })

  it('prefers streamerName then vanity displayRoom and upgrades legacy numeric room labels automatically', () => {
    const storage = memory()
    const named = lastSource({
      ...descriptor,
      platform: 'douyu',
      input: 'https://www.douyu.com/6657',
      label: '斗鱼 6979222',
      streamerName: '玩机器丶Machine',
      displayRoom: '6657',
    })!
    expect(named).toEqual({
      input: 'https://www.douyu.com/6657',
      platform: 'douyu',
      label: '斗鱼 玩机器丶Machine',
      streamerName: '玩机器丶Machine',
      displayRoom: '6657',
    })
    saveLastSources({ commentary: named }, storage)
    expect(loadLastSources(storage).commentary).toEqual(named)
    expect(lastSourceDisplayTitle(named)).toBe('斗鱼 玩机器丶Machine')

    // Legacy localStorage entry with canonical room label upgrades to saved streamer nickname or vanity room ID.
    const legacy = { input: 'https://www.douyu.com/6657', platform: 'douyu' as const, label: '斗鱼 6979222' }
    expect(lastSourceDisplayTitle(legacy)).toBe('斗鱼 6657')
    expect(lastSourceDisplayTitle(legacy, '玩机器丶Machine')).toBe('斗鱼 玩机器丶Machine')

    // Without streamerName, lastSource itself writes vanity room ID instead of canonical room ID.
    const vanityOnly = lastSource({
      ...descriptor,
      platform: 'douyu',
      input: 'https://www.douyu.com/6979222',
      label: '斗鱼 6979222',
      displayRoom: '6657',
    })!
    expect(vanityOnly.label).toBe('斗鱼 6657')
    expect(lastSourceDisplayTitle(vanityOnly)).toBe('斗鱼 6657')

    // Protocol-relative URLs and header-style credentials are rejected from streamerName persistence.
    const unsafe = lastSource({
      ...descriptor,
      platform: 'douyu',
      input: 'https://www.douyu.com/6657',
      label: '斗鱼 6657',
      streamerName: '//evil.example/live',
    })!
    expect(unsafe.streamerName).toBeUndefined()
    const unsafeHeader = lastSource({
      ...descriptor,
      platform: 'douyu',
      input: 'https://www.douyu.com/6657',
      label: '斗鱼 6657',
      streamerName: 'Authorization: Bearer supersecrettoken1234',
    })!
    expect(unsafeHeader.streamerName).toBeUndefined()
  })

  it('persists and restores ytdlp-generic and custom plugin platforms while keeping URL, credential, RTMP and spoof guards strict', () => {
    const storage = memory()
    const generic = lastSource({
      ...descriptor,
      platform: 'ytdlp-generic',
      input: 'https://www.nicovideo.jp/watch/sm12345',
      label: '通用取流 / www.nicovideo.jp',
    })!
    const customPlugin = lastSource({
      ...descriptor,
      platform: 'kick',
      input: 'https://kick.com/xqc',
      label: 'Kick / xqc',
      streamerName: 'xQc',
    })!
    expect(generic).toEqual({
      input: 'https://www.nicovideo.jp/watch/sm12345',
      platform: 'ytdlp-generic',
      label: '通用取流 / www.nicovideo.jp',
    })
    expect(customPlugin).toEqual({
      input: 'https://kick.com/xqc',
      platform: 'kick',
      label: 'kick xQc',
      streamerName: 'xQc',
    })

    saveLastSources({ official: generic, commentary: customPlugin }, storage)
    expect(loadLastSources(storage)).toEqual({ official: generic, commentary: customPlugin })
    expect(lastSourceDisplayTitle({ input: 'https://www.nicovideo.jp/watch/sm12345', platform: 'ytdlp-generic', label: '通用取流 / www.nicovideo.jp' }))
      .toBe('通用取流 / www.nicovideo.jp')

    // Built-in mainstream URLs must NOT be spoofed as ytdlp-generic, and unsafe URLs/IDs remain rejected.
    expect(lastSource({ ...descriptor, platform: 'ytdlp-generic', input: 'https://www.youtube.com/watch?v=abcdefghijk' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'ytdlp-generic', input: 'https://user:secret@example.com/live' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'ytdlp-generic', input: 'rtmp://live.example.com/app/key' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'ytdlp-generic', input: 'https://cdn.example.com/stream.mpd' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: 'INVALID_ID', input: 'https://example.com/live' })).toBeNull()
    expect(lastSource({ ...descriptor, platform: '../escape', input: 'https://example.com/live' })).toBeNull()
  })
})
