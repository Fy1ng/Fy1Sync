import { describe, expect, it } from 'vitest'
import { isYouTubeVideoKey, savedRoomCanonicalKey, savedRoomInput, savedRoomKey, savedRoomTarget } from './savedRoomIdentity'

describe('favorite room identities', () => {
  it('normalizes bare room identifiers for each selected platform', () => {
    expect(savedRoomInput('bilibili', '123')).toBe('https://live.bilibili.com/123')
    expect(savedRoomInput('douyin', '抖音:123')).toBe('https://live.douyin.com/123')
    expect(savedRoomInput('huya', 'huya123')).toBe('https://www.huya.com/huya123')
    expect(savedRoomInput('huya', 'huya:123')).toBe('https://www.huya.com/123')
  })

  it('preserves case-sensitive YouTube video and channel ids while normalizing handles', () => {
    expect(savedRoomInput('youtube', ' We5j4c4AcDg ')).toBe('https://www.youtube.com/watch?v=We5j4c4AcDg')
    expect(savedRoomKey('youtube', 'We5j4c4AcDg')).toBe(savedRoomKey('youtube', 'https://youtu.be/We5j4c4AcDg'))
    expect(savedRoomKey('youtube', 'https://youtu.be/We5j4c4AcDg/')).toBe('youtube:video:We5j4c4AcDg')
    expect(savedRoomKey('youtube', 'https://www.youtube.com/live/We5j4c4AcDg/')).toBe('youtube:video:We5j4c4AcDg')
    expect(savedRoomKey('youtube', 'https://youtu.be/ABC123abcDE')).toBe(savedRoomKey('youtube', 'https://www.youtube.com/watch?v=ABC123abcDE&from=test'))
    expect(savedRoomKey('youtube', 'https://www.youtube.com/watch?v=ABC123abcDE%20')).not.toBe(savedRoomKey('youtube', 'https://www.youtube.com/watch?v=ABC123abcDE'))
    expect(savedRoomKey('youtube', 'https://www.youtube.com/channel/UCABCdef/live')).not.toBe(savedRoomKey('youtube', 'https://www.youtube.com/channel/UCabcDEF/live'))
    expect(savedRoomKey('youtube', 'https://www.youtube.com/@PGL/live')).toBe(savedRoomKey('youtube', 'https://www.youtube.com/@pgl'))
    expect(savedRoomKey('youtube', 'https://www.youtube.com/@PGL/live?v=We5j4c4AcDg')).toBe('youtube:/@pgl')
    expect(isYouTubeVideoKey(savedRoomKey('youtube', 'We5j4c4AcDg'))).toBe(true)
    expect(isYouTubeVideoKey(savedRoomKey('youtube', 'https://www.youtube.com/@PGL/live'))).toBe(false)
  })

  it('keeps YouTube video targets distinct from channel metadata URLs while keeping canonical aliases elsewhere', () => {
    const channelUrl = 'https://www.youtube.com/channel/UC1234567890123456789012/live'
    const watchA = 'https://www.youtube.com/watch?v=StageA12345'
    // Legacy persisted metadata that collapsed a video favorite to the channel /live URL must not override the video target.
    expect(savedRoomTarget({ platform: 'youtube', input: 'https://youtu.be/StageA12345', metadata: { url: channelUrl } }))
      .toBe('https://youtu.be/StageA12345')
    expect(savedRoomCanonicalKey({ platform: 'youtube', input: 'StageA12345', metadata: { url: channelUrl } }))
      .toBe('youtube:video:StageA12345')
    expect(savedRoomTarget({ platform: 'youtube', input: 'https://youtu.be/StageA12345?si=abc', metadata: { url: watchA } }))
      .toBe(watchA)
    // Channel favorites still resolve to their canonical /channel/<id>/live URL, and ignore stray video URLs.
    expect(savedRoomTarget({ platform: 'youtube', input: 'https://www.youtube.com/@PGL/live', metadata: { url: channelUrl } }))
      .toBe(channelUrl)
    expect(savedRoomCanonicalKey({ platform: 'youtube', input: 'https://www.youtube.com/@PGL/live', metadata: { url: channelUrl } }))
      .toBe('youtube:/channel/UC1234567890123456789012')
    expect(savedRoomTarget({ platform: 'youtube', input: 'https://www.youtube.com/@PGL/live', metadata: { url: watchA } }))
      .toBe('https://www.youtube.com/@PGL/live')
    // Non-YouTube platforms still prefer canonical metadata URLs.
    expect(savedRoomTarget({ platform: 'douyu', input: '6657', metadata: { url: 'https://www.douyu.com/6979222' } }))
      .toBe('https://www.douyu.com/6979222')
  })

  it('preserves query parameters in canonical keys for open plugin platforms (B8)', () => {
    const urlA = 'https://mock.example/live?id=1'
    const urlB = 'https://mock.example/live?id=2'
    expect(savedRoomKey('mocktv', urlA)).toBe('mocktv:mock.example/live?id=1')
    expect(savedRoomKey('mocktv', urlB)).toBe('mocktv:mock.example/live?id=2')
    expect(savedRoomKey('mocktv', urlA)).not.toBe(savedRoomKey('mocktv', urlB))
    // Query parameter order normalizes cleanly without colliding distinct values.
    expect(savedRoomKey('mocktv', 'https://mock.example/live?b=2&a=1')).toBe(savedRoomKey('mocktv', 'https://mock.example/live?a=1&b=2'))
    // Sloppy metadata URL that drops query params must not collapse distinct query-keyed plugin rooms.
    expect(savedRoomTarget({ platform: 'mocktv', input: urlA, metadata: { url: 'https://mock.example/live' } })).toBe(urlA)
    expect(savedRoomCanonicalKey({ platform: 'mocktv', input: urlA, metadata: { url: 'https://mock.example/live' } }))
      .not.toBe(savedRoomCanonicalKey({ platform: 'mocktv', input: urlB, metadata: { url: 'https://mock.example/live' } }))
  })

  it('prevents partial query parameter loss from merging distinct plugin rooms (R2-8)', () => {
    const room1 = 'https://mock.example/live?id=1&lang=zh'
    const room2 = 'https://mock.example/live?id=2&lang=zh'
    const partialMetaUrl = 'https://mock.example/live?lang=zh'
    // Metadata URL that drops `id=1`/`id=2` while keeping `lang=zh` MUST NOT replace input.
    expect(savedRoomTarget({ platform: 'mocktv', input: room1, metadata: { url: partialMetaUrl } })).toBe(room1)
    expect(savedRoomTarget({ platform: 'mocktv', input: room2, metadata: { url: partialMetaUrl } })).toBe(room2)
    expect(savedRoomCanonicalKey({ platform: 'mocktv', input: room1, metadata: { url: partialMetaUrl } }))
      .toBe('mocktv:mock.example/live?id=1&lang=zh')
    expect(savedRoomCanonicalKey({ platform: 'mocktv', input: room2, metadata: { url: partialMetaUrl } }))
      .toBe('mocktv:mock.example/live?id=2&lang=zh')
    // Metadata URL that preserves all input query key-value pairs (even reordered or with extra tracking param) is allowed.
    expect(savedRoomTarget({ platform: 'mocktv', input: room1, metadata: { url: 'https://mock.example/live?lang=zh&id=1&ref=share' } }))
      .toBe('https://mock.example/live?lang=zh&id=1&ref=share')
  })
})
