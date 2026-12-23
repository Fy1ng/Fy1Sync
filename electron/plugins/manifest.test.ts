import { describe, expect, it } from 'vitest'
import { comparePluginSemver, parsePluginManifest, parsePluginSemver, PluginManifestError } from './manifest'
import { sanitizedFailure } from '../../server/api'

describe('parsePluginManifest platform extensions', () => {
  it('keeps legacy v1 manifests without platforms or hostCapabilities valid', () => {
    const parsed = parsePluginManifest({
      schemaVersion: 1,
      apiVersion: 1,
      id: 'fy1.douyu-ex-pilot',
      name: 'DouyuEx Pilot',
      version: '1.0.0',
      backend: 'backend.mjs',
      frontend: 'frontend.mjs',
      styles: ['styles.css'],
    })
    expect(parsed.id).toBe('fy1.douyu-ex-pilot')
    expect(parsed.platforms).toBeUndefined()
    expect(parsed.hostCapabilities).toBeUndefined()
  })

  it('preserves and normalizes backend-only platform manifests with platforms and hostCapabilities', () => {
    const parsed = parsePluginManifest({
      schemaVersion: 1,
      id: 'fy1.platform-mocktv',
      name: 'MockTV Platform',
      version: '0.1.0',
      backend: 'backend.mjs',
      hostCapabilities: ['platform.v1', 'net.stream', 'net.socket'],
      platforms: [
        {
          id: 'mocktv',
          label: 'MockTV',
          domains: ['LIVE.MOCKTV.EXAMPLE', '*.mocktv.example', 'live.mocktv.example'],
          mediaHosts: ['*.cdn.mocktv.example'],
          socketHosts: ['ws.mocktv.example'],
          referer: 'https://live.mocktv.example/',
          capabilities: ['stream', 'danmaku', 'search', 'stream'],
          supportsRoomId: true,
        },
      ],
    })
    expect(parsed.frontend).toBeUndefined()
    expect(parsed.hostCapabilities).toEqual(['platform.v1', 'net.stream', 'net.socket'])
    expect(parsed.platforms).toEqual([
      {
        id: 'mocktv',
        label: 'MockTV',
        domains: ['live.mocktv.example', '*.mocktv.example'],
        mediaHosts: ['*.cdn.mocktv.example'],
        socketHosts: ['ws.mocktv.example'],
        referer: 'https://live.mocktv.example/',
        capabilities: ['stream', 'danmaku', 'search'],
        supportsRoomId: true,
      },
    ])
  })

  it('rejects reserved platform IDs, duplicates, bad host patterns, invalid capabilities, and non-http referers', () => {
    const base = { schemaVersion: 1, id: 'fy1.bad', name: 'Bad', version: '1.0.0', backend: 'backend.mjs' }

    expect(() => parsePluginManifest({
      ...base,
      platforms: [{ id: 'direct', label: 'Direct' }],
    })).toThrow(PluginManifestError)

    expect(() => parsePluginManifest({
      ...base,
      platforms: [
        { id: 'mocktv', label: 'A' },
        { id: 'mocktv', label: 'B' },
      ],
    })).toThrow(PluginManifestError)

    expect(() => parsePluginManifest({
      ...base,
      platforms: [{ id: 'mocktv', label: 'Mock', domains: ['http://bad.example'] }],
    })).toThrow(PluginManifestError)

    expect(() => parsePluginManifest({
      ...base,
      platforms: [{ id: 'mocktv', label: 'Mock', capabilities: ['unknown-cap'] }],
    })).toThrow(PluginManifestError)

    expect(() => parsePluginManifest({
      ...base,
      platforms: [{ id: 'mocktv', label: 'Mock', referer: 'javascript:alert(1)' }],
    })).toThrow(PluginManifestError)
  })
})

describe('sanitizedFailure plugin-required preservation', () => {
  it('preserves requiredPlatform and plugin install guidance without collapsing to generic errors', () => {
    const result = sanitizedFailure({
      ok: false,
      failure: {
        code: 'plugin-required',
        requiredPlatform: 'bilibili',
        message: '哔哩哔哩需要安装对应平台插件',
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failure.code).toBe('plugin-required')
      expect(result.failure.requiredPlatform).toBe('bilibili')
      expect(result.failure.message).toBe('哔哩哔哩需要安装对应平台插件')
      expect(result.failure.hint).toContain('设置 > 插件')
    }
  })
})

describe('parsePluginSemver & comparePluginSemver', () => {
  it('orders major, minor, patch, and SemVer 2.0.0 prerelease identifiers accurately', () => {
    const ordered = [
      '0.9.0',
      '1.0.0-1',
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.2',
      '1.0.0-alpha.10',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.2.0',
      '1.10.0',
      '2.0.0',
    ]
    for (let i = 0; i < ordered.length; i++) {
      expect(comparePluginSemver(ordered[i]!, ordered[i]!)).toBe(0)
      for (let j = i + 1; j < ordered.length; j++) {
        expect(comparePluginSemver(ordered[i]!, ordered[j]!)).toBe(-1)
        expect(comparePluginSemver(ordered[j]!, ordered[i]!)).toBe(1)
      }
    }
  })

  it('rejects malformed or non-standard plugin SemVer strings', () => {
    for (const bad of ['', '1.0', 'v1.0.0', '01.0.0', '1.0.0-', '1.0.0-01', '1.0.0-alpha..1', '1.0.0+build']) {
      expect(parsePluginSemver(bad)).toBeNull()
      expect(() => comparePluginSemver(bad, '1.0.0')).toThrow(PluginManifestError)
    }
  })
})
