import { describe, expect, it } from 'vitest'
import {
  extractChannelIdFromUrl,
  extractVideoIdFromUrl,
  matchYouTubeInput,
  parseYouTubeTarget,
  parseYouTubeUrl,
  resolveYouTubeRoom,
} from './urlParser'

describe('YouTube URL & input parser', () => {
  it.each([
    ['https://www.youtube.com/watch?v=abcdefghijk&list=private#part', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['youtu.be/abcdefghijk?t=3', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['https://m.youtube.com/live/abcdefghijk', 'https://www.youtube.com/watch?v=abcdefghijk'],
    ['https://www.youtube.com/@esl', 'https://www.youtube.com/@esl/live'],
    ['https://www.youtube.com/@esl/live', 'https://www.youtube.com/@esl/live'],
    ['youtube.com/channel/UC1234567890123456789012/live', 'https://www.youtube.com/channel/UC1234567890123456789012/live'],
    ['https://youtube.com/c/ESLCS', 'https://www.youtube.com/c/ESLCS/live'],
    ['https://youtube.com/user/esl', 'https://www.youtube.com/user/esl/live'],
    ['https://www.youtube.com/PGL', 'https://www.youtube.com/PGL/live'],
    ['youtube.com/BLASTPremier/live', 'https://www.youtube.com/BLASTPremier/live'],
  ])('canonicalizes public URL %s -> %s', (input, expected) => {
    expect(parseYouTubeUrl(input)).toBe(expected)
  })

  it.each([
    'https://youtube.com.evil.invalid/watch?v=abcdefghijk',
    'https://evil.youtube.com/watch?v=abcdefghijk',
    'https://user:secret@youtube.com/watch?v=abcdefghijk',
    'https://youtube.com:8080/watch?v=abcdefghijk',
    'file:///youtube.com/watch?v=abcdefghijk',
    'https://youtube.com/playlist?list=123',
    'https://youtube.com/redirect?q=http://127.0.0.1',
    'https://youtu.be/abc',
    'https://www.youtube.com/watch?v=bad',
    '',
    'https://www.youtube.com/feed',
    'https://www.youtube.com/results?search_query=pgl',
    'https://www.youtube.com/PGL/videos',
    'https://www.youtube.com/ab',
  ])('rejects untrusted or non-live URL %s', (input) => {
    expect(parseYouTubeUrl(input)).toBeNull()
    expect(matchYouTubeInput(input)).toBeNull()
  })

  it('matches explicit youtube:/yt: prefixes and YouTube URLs without hijacking bare words', () => {
    expect(matchYouTubeInput('youtube:abcdefghijk')).toEqual({
      matched: true,
      roomId: 'abcdefghijk',
      canonicalUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      label: 'YouTube',
    })
    expect(matchYouTubeInput('yt:abcdefghijk')).toEqual({
      matched: true,
      roomId: 'abcdefghijk',
      canonicalUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      label: 'YouTube',
    })
    expect(matchYouTubeInput('youtube:UC1234567890123456789012')).toEqual({
      matched: true,
      roomId: 'UC1234567890123456789012',
      canonicalUrl: 'https://www.youtube.com/channel/UC1234567890123456789012/live',
      label: 'YouTube',
    })
    expect(matchYouTubeInput('yt:@esl')).toEqual({
      matched: true,
      roomId: '@esl',
      canonicalUrl: 'https://www.youtube.com/@esl/live',
      label: 'YouTube',
    })
    expect(matchYouTubeInput('https://youtu.be/abcdefghijk')).toEqual({
      matched: true,
      roomId: 'abcdefghijk',
      canonicalUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      label: 'YouTube',
    })
    // Bare 11-char words (e.g. a Twitch username) must NEVER be claimed by global matchInput.
    expect(matchYouTubeInput('summit1g_tv')).toBeNull()
    expect(matchYouTubeInput('esl_csgo')).toBeNull()
    expect(matchYouTubeInput('https://www.twitch.tv/esl_csgo')).toBeNull()
    expect(matchYouTubeInput('yt:bad')).toBeNull()
  })

  it('preserves video vs channel canonical keys and resolves rooms cleanly', () => {
    const video = parseYouTubeTarget('youtube:abcdefghijk', { allowBareId: true })
    const channel = parseYouTubeTarget('https://www.youtube.com/channel/UC1234567890123456789012/live', { allowBareId: true })
    const handle = parseYouTubeTarget('@ESL_CS', { allowBareId: true })

    expect(video).toMatchObject({
      kind: 'video',
      videoId: 'abcdefghijk',
      canonicalKey: 'youtube:video:abcdefghijk',
      canonicalUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    })
    expect(channel).toMatchObject({
      kind: 'channel',
      channelId: 'UC1234567890123456789012',
      canonicalKey: 'youtube:/channel/UC1234567890123456789012',
      canonicalUrl: 'https://www.youtube.com/channel/UC1234567890123456789012/live',
    })
    expect(handle).toMatchObject({
      kind: 'channel',
      handle: '@ESL_CS',
      canonicalKey: 'youtube:/@esl_cs',
      canonicalUrl: 'https://www.youtube.com/@ESL_CS/live',
    })

    expect(resolveYouTubeRoom('yt:abcdefghijk')).toEqual({
      roomId: 'abcdefghijk',
      canonicalRoom: 'youtube:abcdefghijk',
      displayRoom: 'abcdefghijk',
      url: 'https://www.youtube.com/watch?v=abcdefghijk',
    })
    expect(resolveYouTubeRoom('https://www.youtube.com/@esl')).toEqual({
      roomId: '@esl',
      canonicalRoom: 'youtube:@esl',
      displayRoom: '@esl',
      url: 'https://www.youtube.com/@esl/live',
    })

    expect(extractVideoIdFromUrl('https://youtu.be/abcdefghijk')).toBe('abcdefghijk')
    expect(extractVideoIdFromUrl('https://www.youtube.com/embed/abcdefghijk')).toBe('abcdefghijk')
    expect(extractChannelIdFromUrl('https://www.youtube.com/channel/UC1234567890123456789012/streams')).toBe('UC1234567890123456789012')
  })
})
