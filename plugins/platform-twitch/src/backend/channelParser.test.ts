import { describe, expect, it } from 'vitest'
import {
  matchTwitchInput,
  parseTwitchChannel,
  parseTwitchChannelOrPrefixed,
  resolveTwitchRoom,
} from './channelParser'

describe('parseTwitchChannel', () => {
  it('accepts bare channel logins and normalizes to lowercase', () => {
    expect(parseTwitchChannel('esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('  ESL_CSGO  ')).toBe('esl_csgo')
    expect(parseTwitchChannel('abc')).toBe('abc')
    expect(parseTwitchChannel('a_12345678901234567890123')).toBe('a_12345678901234567890123')
  })

  it('accepts twitch.tv, www.twitch.tv, and m.twitch.tv URLs with optional channel tabs', () => {
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('twitch.tv/esl_csgo')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://m.twitch.tv/ESL_CSGO?tt_medium=x')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/about')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/schedule')).toBe('esl_csgo')
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/home')).toBe('esl_csgo')
  })

  it('rejects reserved Twitch non-channel paths', () => {
    const reserved = [
      'directory',
      'videos',
      'videos/123456789',
      'settings',
      'downloads',
      'store',
      'search',
      'subscriptions',
      'inventory',
      'drops',
      'wallet',
      'moderator',
      'popout',
      'p/some-page',
      'login',
    ]
    for (const seg of reserved) {
      expect(parseTwitchChannel(`https://www.twitch.tv/${seg}`)).toBeNull()
      expect(parseTwitchChannel(`twitch.tv/${seg}`)).toBeNull()
    }
  })

  it('rejects clips, individual VODs, unknown nested paths, and non-twitch domains', () => {
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/clip/AbcDef')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/videos/123456789')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/esl_csgo/unknown-tab')).toBeNull()
    expect(parseTwitchChannel('https://evil-twitch.tv/esl_csgo')).toBeNull()
    expect(parseTwitchChannel('https://youtube.com/esl_csgo')).toBeNull()
    expect(parseTwitchChannel('ftp://www.twitch.tv/esl_csgo')).toBeNull()
  })

  it('rejects empty, malformed, too-short, and too-long logins', () => {
    expect(parseTwitchChannel('')).toBeNull()
    expect(parseTwitchChannel('   ')).toBeNull()
    expect(parseTwitchChannel('ab')).toBeNull()
    expect(parseTwitchChannel('a'.repeat(26))).toBeNull()
    expect(parseTwitchChannel('bad-name')).toBeNull()
    expect(parseTwitchChannel('has spaces')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/')).toBeNull()
    expect(parseTwitchChannel('https://www.twitch.tv/ab')).toBeNull()
  })
})

describe('matchTwitchInput & resolveTwitchRoom', () => {
  it('matches explicit twitch: prefixes and twitch.tv URLs without hijacking bare words', () => {
    expect(matchTwitchInput('twitch:Shroud')).toEqual({
      matched: true,
      roomId: 'shroud',
      canonicalUrl: 'https://www.twitch.tv/shroud',
      label: 'Twitch',
    })
    expect(matchTwitchInput('https://www.twitch.tv/ESL_CSGO')).toEqual({
      matched: true,
      roomId: 'esl_csgo',
      canonicalUrl: 'https://www.twitch.tv/esl_csgo',
      label: 'Twitch',
    })
    expect(matchTwitchInput('m.twitch.tv/shroud')).toEqual({
      matched: true,
      roomId: 'shroud',
      canonicalUrl: 'https://www.twitch.tv/shroud',
      label: 'Twitch',
    })
    // Bare words must not be claimed globally so other platforms are never hijacked.
    expect(matchTwitchInput('shroud')).toBeNull()
    expect(matchTwitchInput('room99')).toBeNull()
    // Reserved Twitch paths return null so no invalid roomId is returned.
    expect(matchTwitchInput('https://www.twitch.tv/directory')).toBeNull()
    expect(matchTwitchInput('https://www.twitch.tv/videos/12345')).toBeNull()
  })

  it('resolves canonical room identities for prefixed, bare, and URL inputs', () => {
    expect(parseTwitchChannelOrPrefixed('twitch:ESL_CSGO')).toBe('esl_csgo')
    expect(resolveTwitchRoom('twitch:ESL_CSGO')).toEqual({
      roomId: 'esl_csgo',
      canonicalRoom: 'twitch:esl_csgo',
      displayRoom: 'esl_csgo',
      url: 'https://www.twitch.tv/esl_csgo',
    })
    expect(resolveTwitchRoom('https://www.twitch.tv/Shroud')).toEqual({
      roomId: 'shroud',
      canonicalRoom: 'twitch:shroud',
      displayRoom: 'shroud',
      url: 'https://www.twitch.tv/shroud',
    })
    expect(resolveTwitchRoom('https://www.twitch.tv/directory')).toBeNull()
  })
})
