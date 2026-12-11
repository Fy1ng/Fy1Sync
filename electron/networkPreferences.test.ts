import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { NetworkPolicy } from '../server/networkPolicy'
import { DEFAULT_MEDIA_NETWORK, MASKED_PROXY_PREFIX } from '../server/mediaNetworkOptions'
import { InvalidNetworkPreferencePatch, NetworkPreferences } from './networkPreferences'
import { verifyPrivateFilePermissions } from './privateStorage'

const root = os.tmpdir()
async function directory() { await mkdir(root, { recursive: true }); return mkdtemp(path.join(root, 'network-preferences-')) }

describe('persistent domestic network preferences', () => {
  it('persists per-origin headers, trust and stream limits without sharing mutable rule objects', async () => {
    const location = await directory(), preferences = new NetworkPreferences(location)
    const media = { ...DEFAULT_MEDIA_NETWORK, sourceRules: [{ origin: 'https://media.invalid:8443', headers: { Authorization: 'Bearer synthetic' }, verifyTls: false, verifyProxyTls: true }], maxExtraStreams: 300 }
    await preferences.set('direct', media)
    media.sourceRules[0]!.headers.Authorization = 'mutated'
    const loaded = new NetworkPreferences(location)
    expect(loaded.mediaOptions()).toMatchObject({ sourceRules: [{ headers: { Authorization: 'Bearer synthetic' } }], maxExtraStreams: 300 })
    const snapshot = loaded.mediaOptions()
    snapshot.sourceRules![0]!.headers.Authorization = 'another mutation'
    expect(loaded.mediaOptions().sourceRules![0]!.headers.Authorization).toBe('Bearer synthetic')
    expect(loaded.extraStreamLimit()).toBe(300)
  })
  it('keeps playback settings editable when system proxy discovery fails', async () => {
    const preferences = new NetworkPreferences(await directory())
    preferences.attach(new NetworkPolicy(async () => { throw new Error('fixture') }, () => 'system'))
    expect(await preferences.get()).toMatchObject({ media: DEFAULT_MEDIA_NETWORK, systemProxy: { fallbackReason: 'proxy-resolution-failed' } })
    expect(await preferences.set('direct', { ...DEFAULT_MEDIA_NETWORK, routing: 'direct' })).toMatchObject({ media: { routing: 'direct' } })
  })
  it('migrates the old route setting and persists playback options independently', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({ version: 1, domesticRouting: 'system' }))
    const preferences = new NetworkPreferences(location)
    expect(preferences.domesticRouting()).toBe('system')
    expect(preferences.mediaOptions()).toEqual(DEFAULT_MEDIA_NETWORK)
    const media = { ...DEFAULT_MEDIA_NETWORK, routing: 'custom' as const, proxyUrl: 'http://127.0.0.1:7890', requestTimeoutMs: 9000 }
    await preferences.set('system', media)
    media.requestTimeoutMs = 100
    await preferences.set('direct')
    const loaded = new NetworkPreferences(location)
    expect(loaded.domesticRouting()).toBe('direct')
    expect(loaded.mediaOptions()).toMatchObject({ routing: 'custom', requestTimeoutMs: 9000 })
    await expect(preferences.set('system', { ...DEFAULT_MEDIA_NETWORK, routing: 'custom' })).rejects.toThrow('Invalid media network options')
    expect(preferences.domesticRouting()).toBe('direct')
  })
  it('defaults to domestic direct without touching disk', async () => {
    const location = await directory()
    expect(await new NetworkPreferences(location).get()).toEqual({ domesticRouting: 'direct', media: DEFAULT_MEDIA_NETWORK, systemProxy: { type: 'direct' } })
    expect(await readdir(location)).toEqual([])
  })

  it('persists the chosen mode atomically and reloads it after restart', async () => {
    const location = await directory()
    const preferences = new NetworkPreferences(location)
    expect(await preferences.set('system')).toMatchObject({ domesticRouting: 'system' })
    expect(JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))).toEqual({ version: 2, domesticRouting: 'system', media: DEFAULT_MEDIA_NETWORK })
    expect(await readdir(location)).toEqual(['network-preferences.json'])
    expect(new NetworkPreferences(location).domesticRouting()).toBe('system')
    await preferences.set('direct')
    expect(new NetworkPreferences(location).domesticRouting()).toBe('direct')
  })

  it('invalidates new route contexts after saving while old acquisitions keep their choice', async () => {
    const preferences = new NetworkPreferences(await directory())
    const resolve = vi.fn(async () => 'PROXY private-user:private-pass@127.0.0.1:3128')
    const policy = new NetworkPolicy(resolve, preferences.domesticRouting)
    const invalidate = vi.spyOn(policy, 'invalidate')
    preferences.attach(policy)
    const previous = policy.context('douyu')
    expect(await previous.route('https://www.douyu.com/')).toEqual({ kind: 'direct' })
    const state = await preferences.set('system')
    expect(state).toEqual({ domesticRouting: 'system', media: DEFAULT_MEDIA_NETWORK, systemProxy: { type: 'HTTP' } })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(await policy.context('douyu').route('https://www.douyu.com/')).toMatchObject({ kind: 'http' })
    expect(await previous.route('https://www.douyu.com/')).toEqual({ kind: 'direct' })
    expect(JSON.stringify(state)).not.toMatch(/private-user|private-pass|127\.0\.0\.1|3128/)
  })

  it.each(['{broken', 'null', '[]', '{"domesticRouting":"system"}', '{"version":2,"domesticRouting":"system"}',
    '{"version":1,"domesticRouting":"unknown"}', '{"version":1,"domesticRouting":"system","extra":1}', 'x'.repeat(4097)])(
    'rejects malformed, unsupported or oversized saved input', async text => {
      const location = await directory()
      await writeFile(path.join(location, 'network-preferences.json'), text)
      expect(new NetworkPreferences(location).domesticRouting()).toBe('direct')
    })

  it('rejects invalid runtime values without changing memory or disk', async () => {
    const location = await directory(), preferences = new NetworkPreferences(location)
    await expect(preferences.set('all-proxy' as never)).rejects.toThrow('Invalid domestic routing')
    expect(preferences.domesticRouting()).toBe('direct')
    expect(await readdir(location)).toEqual([])
  })

  it('serializes concurrent writes and preserves the last requested value', async () => {
    const location = await directory(), preferences = new NetworkPreferences(location)
    await Promise.all([preferences.set('system'), preferences.set('direct'), preferences.set('system')])
    expect(preferences.domesticRouting()).toBe('system')
    expect(new NetworkPreferences(location).domesticRouting()).toBe('system')
    expect(await readdir(location)).toEqual(['network-preferences.json'])
  })

  it('retains the previous in-memory mode if the atomic destination cannot be replaced', async () => {
    const location = await directory(), preferences = new NetworkPreferences(location)
    await mkdir(path.join(location, 'network-preferences.json'))
    await expect(preferences.set('system')).rejects.toThrow()
    expect(preferences.domesticRouting()).toBe('direct')
  })

  it('persists per-platform proxies atomically in a single file with protected permissions and unambiguous masking', async () => {
    const location = await directory()
    const preferences = await NetworkPreferences.open(location)
    const saved = await preferences.patch({
      media: {
        youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890',
        twitchProxyUrl: 'socks5://127.0.0.1:1080',
      },
    })
    expect(saved.media?.youtubeProxyUrl).toBe(`${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`)
    expect(saved.media?.twitchProxyUrl).toBe('socks5://127.0.0.1:1080')
    expect(JSON.stringify(saved)).not.toMatch(/alice|secret/)
    expect(await readdir(location)).toEqual(['network-preferences.json'])
    const onDisk = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect(onDisk).toMatchObject({
      version: 2,
      media: {
        youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890',
        twitchProxyUrl: 'socks5://127.0.0.1:1080',
      },
    })
    await expect(verifyPrivateFilePermissions(path.join(location, 'network-preferences.json'))).resolves.toBeUndefined()

    const reloaded = await NetworkPreferences.open(location)
    expect(reloaded.mediaOptions()).toMatchObject({
      youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890',
      twitchProxyUrl: 'socks5://127.0.0.1:1080',
    })
    expect((await reloaded.get()).media?.youtubeProxyUrl).toBe(`${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`)

    // Clearing a platform proxy omits the key cleanly on disk.
    await reloaded.patch({ media: { youtubeProxyUrl: '' } })
    expect(reloaded.mediaOptions().youtubeProxyUrl).toBeUndefined()
    expect(reloaded.mediaOptions().twitchProxyUrl).toBe('socks5://127.0.0.1:1080')
    const afterClear = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect('youtubeProxyUrl' in afterClear.media).toBe(false)
  }, 20_000)

  it('preserves single-sided credentials, C1 characters, and literal *** usernames across masking and round-trips', async () => {
    const location = await directory()
    const preferences = await NetworkPreferences.open(location)
    for (const proxyUrl of [
      'http://user:@127.0.0.1:7890',
      'https://:token@127.0.0.1:7890',
      'socks5://user@127.0.0.1:1080',
      'http://user:p\u0085s@127.0.0.1:7890',
      'http://***:secret@127.0.0.1:7890',
      'http://%2A%2A%2A:secret@127.0.0.1:7890',
    ]) {
      const state = await preferences.patch({ media: { youtubeProxyUrl: proxyUrl } })
      expect(state.media?.youtubeProxyUrl).toMatch(new RegExp(`^${MASKED_PROXY_PREFIX.replace(/[[\]]/g, '\\$&')}https?://|^${MASKED_PROXY_PREFIX.replace(/[[\]]/g, '\\$&')}socks5://`))
      expect(preferences.mediaOptions().youtubeProxyUrl).toBe(proxyUrl)
      // Unrelated patch keeps raw credentials intact.
      await preferences.patch({ media: { fallbackDirect: !preferences.mediaOptions().fallbackDirect } })
      expect(preferences.mediaOptions().youtubeProxyUrl).toBe(proxyUrl)
      // Legacy set() with exact masked value from get() preserves raw credentials.
      const current = await preferences.get()
      await preferences.set(current.domesticRouting, current.media)
      expect(preferences.mediaOptions().youtubeProxyUrl).toBe(proxyUrl)
      // Forged/mismatched masked sentinel is rejected.
      await expect(preferences.patch({ media: { youtubeProxyUrl: `${MASKED_PROXY_PREFIX}http://127.0.0.1:9999` } }))
        .rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      await expect(preferences.set(current.domesticRouting, { ...current.media!, youtubeProxyUrl: `${MASKED_PROXY_PREFIX}http://127.0.0.1:9999` }))
        .rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      expect(preferences.mediaOptions().youtubeProxyUrl).toBe(proxyUrl)
    }
  }, 90_000)

  it('drops only malformed platform proxy fields without relaxing strict core defaults or valid sibling rules', async () => {
    const location = await directory()
    const rule = { origin: 'https://strict.invalid', headers: { Referer: 'https://strict.invalid/' }, verifyTls: true, verifyProxyTls: true }
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        allowPrivate: false,
        verifyTls: true,
        verifyProxyTls: true,
        sourceRules: [rule],
        youtubeProxyUrl: 'ftp://bad-proxy.invalid:21',
        twitchProxyUrl: 'socks5://127.0.0.1:1080',
      },
    }))
    const loaded = await NetworkPreferences.open(location)
    expect(loaded.domesticRouting()).toBe('system')
    expect(loaded.mediaOptions()).toMatchObject({
      allowPrivate: false,
      verifyTls: true,
      verifyProxyTls: true,
      sourceRules: [rule],
      twitchProxyUrl: 'socks5://127.0.0.1:1080',
    })
    expect(loaded.mediaOptions().youtubeProxyUrl).toBeUndefined()
  })

  it('preserves security defaults and per-origin/global TLS floors when recovering a corrupted v2 core', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        requestTimeoutMs: -1, // Corrupt core field
        allowPrivate: false,
        verifyTls: true,
        verifyProxyTls: true,
        youtubeProxyUrl: 'http://127.0.0.1:7890',
        sourceRules: [
          { origin: 'https://mixed.invalid', headers: {}, verifyTls: false, verifyProxyTls: false },
          { origin: 'https://mixed.invalid', headers: 'corrupt', verifyTls: true, verifyProxyTls: true },
          { origin: 'https://clean.invalid', headers: { 'X-Test': '1' }, verifyTls: false, verifyProxyTls: false },
        ],
      },
    }))
    const loaded = await NetworkPreferences.open(location)
    expect(loaded.domesticRouting()).toBe('direct')
    expect(loaded.mediaOptions()).toMatchObject({
      allowPrivate: false,
      verifyTls: true,
      verifyProxyTls: true,
    })
    expect(loaded.mediaOptions().youtubeProxyUrl).toBeUndefined()
    const byOrigin = new Map((loaded.mediaOptions().sourceRules ?? []).map(rule => [rule.origin, rule]))
    // Per-origin floor upgrades https://mixed.invalid to strict TLS while preserving https://clean.invalid.
    expect(byOrigin.get('https://mixed.invalid')).toMatchObject({ verifyTls: true, verifyProxyTls: true })
    expect(byOrigin.get('https://clean.invalid')).toMatchObject({ verifyTls: false, verifyProxyTls: false })

    // Unidentifiable corrupt sourceRule or non-array sourceRules triggers global strict TLS floor.
    const locationGlobal = await directory()
    await writeFile(path.join(locationGlobal, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'direct',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl: '', // Corrupt core: custom without proxyUrl
        allowPrivate: false,
        sourceRules: [
          { origin: 'https://clean.invalid', headers: {}, verifyTls: false, verifyProxyTls: false },
          { origin: 'not-a-valid-origin', verifyTls: true, verifyProxyTls: true },
        ],
      },
    }))
    const recoveredGlobal = await NetworkPreferences.open(locationGlobal)
    expect(recoveredGlobal.mediaOptions()).toMatchObject({
      allowPrivate: false,
      verifyTls: true,
      verifyProxyTls: true,
      sourceRules: [{ origin: 'https://clean.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }],
    })
  })

  it('fails closed on both open() and sync constructor when persisted storage fails trust verification', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'direct',
      media: DEFAULT_MEDIA_NETWORK,
    }))
    const failingGuard = {
      verifyExisting: async () => { throw new Error('untrusted acl') },
      verifyExistingSync: () => { throw new Error('untrusted acl') },
    }
    for (const preferences of [
      await NetworkPreferences.open(location, { storageGuard: failingGuard }),
      new NetworkPreferences(location, { storageGuard: failingGuard }),
    ]) {
      expect(preferences.storageError).toBeInstanceOf(Error)
      expect(preferences.storageError).toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
      expect(preferences.storageError?.cause).toMatchObject({ message: 'untrusted acl' })
      expect(preferences.extraStreamLimit()).toBe(0)
      expect(() => preferences.domesticRouting()).toThrow(/权限或所有者校验失败/)
      expect(() => preferences.mediaOptions()).toThrow(/权限或所有者校验失败/)
      await expect(preferences.get()).rejects.toThrow(/权限或所有者校验失败/)
      await expect(preferences.set('direct')).rejects.toThrow(/权限或所有者校验失败/)
      await expect(preferences.patch({ domesticRouting: 'direct' })).rejects.toThrow(/权限或所有者校验失败/)

      const policy = new NetworkPolicy(async () => 'DIRECT', preferences.domesticRouting, Date.now, 15_000, undefined, preferences.mediaOptions)
      const mediaCtx = policy.mediaContext('youtube')
      expect(mediaCtx.media).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      await expect(mediaCtx.route('https://www.youtube.com/')).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
      await expect(policy.context('youtube').route('https://www.youtube.com/')).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
    }
  })

  it('fails closed on missing preferences file inside a junction or shared-writable directory (async open and sync constructor)', async () => {
    const base = await directory()
    const targetDir = path.join(base, 'target')
    const linkDir = path.join(base, 'junction-empty')
    await mkdir(targetDir)
    await symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    // Case 1: Junction directory containing NO network-preferences.json.
    for (const preferences of [await NetworkPreferences.open(linkDir), new NetworkPreferences(linkDir)]) {
      expect(preferences.storageError).toBeInstanceOf(Error)
      expect(() => preferences.mediaOptions()).toThrow(/权限或所有者校验失败/)
      const policy = new NetworkPolicy(async () => 'DIRECT', preferences.domesticRouting, Date.now, 15_000, undefined, preferences.mediaOptions)
      const mediaCtx = policy.mediaContext('youtube')
      expect(mediaCtx.media).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      await expect(mediaCtx.route('https://www.youtube.com/')).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
    }

    // Case 2: Shared-writable parent directory containing NO network-preferences.json.
    const sharedDir = path.join(base, 'shared-writable')
    await mkdir(sharedDir)
    if (process.platform === 'win32') {
      const grant = spawnSync('icacls', [sharedDir, '/grant', '*S-1-5-11:(OI)(CI)M'], { windowsHide: true, encoding: 'utf8' })
      expect(grant.status).toBe(0)
    } else {
      await chmod(sharedDir, 0o777)
    }
    for (const preferences of [await NetworkPreferences.open(sharedDir), new NetworkPreferences(sharedDir)]) {
      expect(preferences.storageError).toBeInstanceOf(Error)
      expect(() => preferences.mediaOptions()).toThrow(/权限或所有者校验失败/)
      const policy = new NetworkPolicy(async () => 'DIRECT', preferences.domesticRouting, Date.now, 15_000, undefined, preferences.mediaOptions)
      const mediaCtx = policy.mediaContext('youtube')
      expect(mediaCtx.media).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      await expect(mediaCtx.route('https://www.youtube.com/')).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-storage-untrusted' } })
    }
  }, 20_000)

  it('persists twitchDirectSegments and youtubePreferLowBitrate in the single atomic file and omits false defaults', async () => {
    const location = await directory()
    const preferences = await NetworkPreferences.open(location)
    const saved = await preferences.patch({
      media: { twitchDirectSegments: true, youtubePreferLowBitrate: true },
    })
    expect(saved.media).toMatchObject({ twitchDirectSegments: true, youtubePreferLowBitrate: true })
    expect(await readdir(location)).toEqual(['network-preferences.json'])
    const onDisk = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect(onDisk.media).toMatchObject({ twitchDirectSegments: true, youtubePreferLowBitrate: true })

    const reloaded = await NetworkPreferences.open(location)
    expect(reloaded.mediaOptions()).toMatchObject({ twitchDirectSegments: true, youtubePreferLowBitrate: true })

    await reloaded.patch({ media: { twitchDirectSegments: false, youtubePreferLowBitrate: false } })
    expect(reloaded.mediaOptions()).toEqual(DEFAULT_MEDIA_NETWORK)
    const cleared = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect('twitchDirectSegments' in cleared.media).toBe(false)
    expect('youtubePreferLowBitrate' in cleared.media).toBe(false)
    expect(await readdir(location)).toEqual(['network-preferences.json'])
  }, 20_000)

  it.each([
    { twitchDirectSegments: 'true' },
    { twitchDirectSegments: 0 },
    { twitchDirectSegments: '' },
    { twitchDirectSegments: null },
    { youtubePreferLowBitrate: 1 },
    { youtubePreferLowBitrate: 'false' },
    { youtubePreferLowBitrate: 0 },
    { youtubePreferLowBitrate: null },
  ])('rejects invalid non-boolean optional flags %j without silently stripping them', async invalid => {
    const location = await directory()
    const preferences = await NetworkPreferences.open(location)
    await expect(preferences.patch({ media: invalid as never })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
    expect(preferences.mediaOptions()).toEqual(DEFAULT_MEDIA_NETWORK)
    expect(await readdir(location)).toEqual([])
  })

  it('ignores only corrupted optional boolean fields on disk without relaxing strict core settings or valid siblings', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        allowPrivate: false,
        verifyTls: true,
        verifyProxyTls: true,
        twitchDirectSegments: 'yes',
        youtubePreferLowBitrate: true,
      },
    }))
    const loaded = await NetworkPreferences.open(location)
    expect(loaded.domesticRouting()).toBe('system')
    expect(loaded.mediaOptions()).toMatchObject({
      allowPrivate: false,
      verifyTls: true,
      verifyProxyTls: true,
      youtubePreferLowBitrate: true,
    })
    expect(loaded.mediaOptions().twitchDirectSegments).toBeUndefined()
  })
})
