import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetworkPolicy } from '../server/networkPolicy'
import { DEFAULT_MEDIA_NETWORK, MASKED_PROXY_PREFIX } from '../server/mediaNetworkOptions'
import {
  InvalidNetworkPreferencePatch,
  NetworkPreferences,
  type NetworkCredentialProtection,
  type NetworkStorageIssue,
} from './networkPreferences'
import { verifyPrivateFilePermissions } from './privateStorage'
import { reconstructSafeLogLine } from './feedbackLogReader'

const root = os.tmpdir()
const createdDirs: string[] = []
async function directory() {
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(path.join(root, 'network-preferences-'))
  createdDirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(createdDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }).catch(() => {})))
})

function makeProtection(prefix = 'v1:', overrides: Partial<NetworkCredentialProtection> = {}) {
  const isEncryptionAvailable = vi.fn(() => true)
  const encryptString = vi.fn((value: string) => Buffer.from(`${prefix}${value}`, 'utf8'))
  const decryptString = vi.fn((value: Buffer) => {
    const text = value.toString('utf8')
    if (!text.startsWith(prefix)) throw new Error('wrong key')
    return text.slice(prefix.length)
  })
  const getSelectedStorageBackend = vi.fn(() => 'gnome_libsecret')
  const protection: NetworkCredentialProtection = {
    isEncryptionAvailable,
    encryptString,
    decryptString,
    getSelectedStorageBackend,
    ...overrides,
  }
  return { protection, isEncryptionAvailable, encryptString, decryptString, getSelectedStorageBackend }
}

describe('persistent domestic network preferences', () => {
  it('persists per-origin headers, trust and stream limits encrypted on disk without sharing mutable rule objects', async () => {
    const location = await directory()
    const { protection } = makeProtection()
    const preferences = new NetworkPreferences(location, { protection })
    const media = {
      ...DEFAULT_MEDIA_NETWORK,
      sourceRules: [{ origin: 'https://media.invalid:8443', headers: { Authorization: 'Bearer synthetic' }, verifyTls: false, verifyProxyTls: true }],
      maxExtraStreams: 300,
    }
    await preferences.set('direct', media)
    media.sourceRules[0]!.headers.Authorization = 'mutated'

    const rawOnDisk = await readFile(path.join(location, 'network-preferences.json'), 'utf8')
    expect(rawOnDisk).not.toContain('Bearer synthetic')
    const parsedOnDisk = JSON.parse(rawOnDisk)
    expect(parsedOnDisk.media.sourceRules[0].headers).toEqual({})
    expect(parsedOnDisk.protectedSecrets).toMatchObject({
      schemaVersion: 1,
      proxyKeys: [],
      headerOrigins: ['https://media.invalid:8443'],
    })

    const loaded = new NetworkPreferences(location, { protection })
    expect(loaded.mediaOptions()).toMatchObject({ sourceRules: [{ headers: { Authorization: 'Bearer synthetic' } }], maxExtraStreams: 300 })
    const snapshot = loaded.mediaOptions()
    snapshot.sourceRules![0]!.headers.Authorization = 'another mutation'
    expect(loaded.mediaOptions().sourceRules![0]!.headers.Authorization).toBe('Bearer synthetic')
    expect(loaded.extraStreamLimit()).toBe(300)
  })

  it('never invokes credential protection methods when saving or reading non-sensitive preferences', async () => {
    const location = await directory()
    const spy = makeProtection()
    const preferences = await NetworkPreferences.open(location, { protection: spy.protection })
    await preferences.patch({
      domesticRouting: 'system',
      media: {
        routing: 'custom',
        proxyUrl: 'http://127.0.0.1:7890',
        youtubeProxyUrl: 'socks5://127.0.0.1:1080',
        twitchDirectSegments: true,
      },
    })
    const onDisk = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect('protectedSecrets' in onDisk).toBe(false)
    await NetworkPreferences.open(location, { protection: spy.protection })
    expect(spy.isEncryptionAvailable).not.toHaveBeenCalled()
    expect(spy.encryptString).not.toHaveBeenCalled()
    expect(spy.decryptString).not.toHaveBeenCalled()
    expect(spy.getSelectedStorageBackend).not.toHaveBeenCalled()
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

  it('defaults to domestic direct without touching disk even when userData directory does not yet exist', async () => {
    const location = await directory()
    expect(await new NetworkPreferences(location).get()).toEqual({ domesticRouting: 'direct', media: DEFAULT_MEDIA_NETWORK, systemProxy: { type: 'direct' } })
    expect(await readdir(location)).toEqual([])

    const missingRoot = path.join(location, 'not-created-yet')
    const opened = await NetworkPreferences.open(missingRoot)
    expect(opened.storageIssue).toBeUndefined()
    expect(opened.domesticRouting()).toBe('direct')
    expect(opened.mediaOptions()).toEqual(DEFAULT_MEDIA_NETWORK)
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
    'rejects malformed, unsupported or oversized saved input with strict recovery defaults and stays editable', async text => {
      const location = await directory()
      await writeFile(path.join(location, 'network-preferences.json'), text)
      const loaded = new NetworkPreferences(location)
      expect(loaded.domesticRouting()).toBe('direct')
      expect(loaded.mediaOptions()).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      expect(loaded.storageIssue).toBeDefined()
      // User can still recover by saving a fresh preference.
      await expect(loaded.set('system')).resolves.toMatchObject({ domesticRouting: 'system' })
      expect(loaded.storageIssue).toBeUndefined()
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

  it('persists per-platform proxies atomically with encrypted credentials on disk and unambiguous masking', async () => {
    const location = await directory()
    const { protection } = makeProtection()
    const preferences = await NetworkPreferences.open(location, { protection })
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

    const rawOnDisk = await readFile(path.join(location, 'network-preferences.json'), 'utf8')
    expect(rawOnDisk).not.toMatch(/alice|secret/)
    const onDisk = JSON.parse(rawOnDisk)
    expect(onDisk).toMatchObject({
      version: 2,
      media: {
        twitchProxyUrl: 'socks5://127.0.0.1:1080',
      },
      protectedSecrets: {
        schemaVersion: 1,
        proxyKeys: ['youtubeProxyUrl'],
        headerOrigins: [],
      },
    })
    expect('youtubeProxyUrl' in onDisk.media).toBe(false)
    await expect(verifyPrivateFilePermissions(path.join(location, 'network-preferences.json'))).resolves.toBeUndefined()

    const reloaded = await NetworkPreferences.open(location, { protection })
    expect(reloaded.mediaOptions()).toMatchObject({
      youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890',
      twitchProxyUrl: 'socks5://127.0.0.1:1080',
    })
    expect((await reloaded.get()).media?.youtubeProxyUrl).toBe(`${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`)

    // Clearing the credentialed proxy drops protectedSecrets cleanly on disk.
    await reloaded.patch({ media: { youtubeProxyUrl: '' } })
    expect(reloaded.mediaOptions().youtubeProxyUrl).toBeUndefined()
    expect(reloaded.mediaOptions().twitchProxyUrl).toBe('socks5://127.0.0.1:1080')
    const afterClear = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect('youtubeProxyUrl' in afterClear.media).toBe(false)
    expect('protectedSecrets' in afterClear).toBe(false)
  })

  it('preserves single-sided credentials, C1 characters, and literal *** usernames across masking and round-trips', async () => {
    const location = await directory()
    const { protection } = makeProtection()
    const preferences = await NetworkPreferences.open(location, { protection })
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
  })

  it('auto-migrates valid legacy plaintext v2 credentials on open() but refuses to auto-migrate corrupted/recovered files', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        youtubeProxyUrl: 'http://alice:legacy-secret@127.0.0.1:7890',
        twitchProxyUrl: 'socks5://127.0.0.1:1080',
      },
    }))
    const { protection } = makeProtection()
    const loaded = await NetworkPreferences.open(location, { protection })
    expect(loaded.domesticRouting()).toBe('system')
    expect(loaded.mediaOptions()).toMatchObject({
      youtubeProxyUrl: 'http://alice:legacy-secret@127.0.0.1:7890',
      twitchProxyUrl: 'socks5://127.0.0.1:1080',
    })
    // Disk copy has been upgraded to encrypted protectedSecrets.
    const upgradedText = await readFile(path.join(location, 'network-preferences.json'), 'utf8')
    expect(upgradedText).not.toContain('legacy-secret')
    expect(JSON.parse(upgradedText).protectedSecrets).toMatchObject({
      schemaVersion: 1,
      proxyKeys: ['youtubeProxyUrl'],
      headerOrigins: [],
    })

    // A file with a corrupted optional field must recover without auto-migrating on read.
    const corruptDir = await directory()
    const corruptRaw = JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        youtubeProxyUrl: 'http://alice:stay-untouched@127.0.0.1:7890',
        twitchProxyUrl: 'ftp://bad.invalid:21',
      },
    })
    await writeFile(path.join(corruptDir, 'network-preferences.json'), corruptRaw)
    const recovered = await NetworkPreferences.open(corruptDir, { protection })
    expect(recovered.mediaOptions().youtubeProxyUrl).toBe('http://alice:stay-untouched@127.0.0.1:7890')
    expect(recovered.mediaOptions().twitchProxyUrl).toBeUndefined()
    expect(await readFile(path.join(corruptDir, 'network-preferences.json'), 'utf8')).toBe(corruptRaw)
  })

  it('keeps loaded legacy plaintext preferences intact if auto-migration encryption fails', async () => {
    const location = await directory()
    const legacyJson = JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890',
      },
    })
    await writeFile(path.join(location, 'network-preferences.json'), legacyJson)
    const issues: NetworkStorageIssue[] = []
    const { protection } = makeProtection('v1:', {
      encryptString: () => { throw new Error('keyring locked') },
    })
    const loaded = await NetworkPreferences.open(location, {
      protection,
      onStorageIssue: issue => issues.push(issue),
    })
    expect(loaded.domesticRouting()).toBe('system')
    expect(loaded.mediaOptions().youtubeProxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    expect(issues.some(issue => issue.stage === 'migrate' || issue.stage === 'encrypt')).toBe(true)
    expect(await readFile(path.join(location, 'network-preferences.json'), 'utf8')).toBe(legacyJson)
  })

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
        requestTimeoutMs: -1,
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
    expect(byOrigin.get('https://mixed.invalid')).toMatchObject({ verifyTls: true, verifyProxyTls: true })
    expect(byOrigin.get('https://clean.invalid')).toMatchObject({ verifyTls: false, verifyProxyTls: false })

    const locationGlobal = await directory()
    await writeFile(path.join(locationGlobal, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'direct',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl: '',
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

  it('works under a redirected/junctioned ancestor directory while rejecting direct userData/file symlinks and hardlinks gracefully', async () => {
    const base = await directory()
    // Case 1: Ancestor junction (e.g. AppData moved to another drive) must succeed cleanly!
    const realAppData = path.join(base, 'real-appdata')
    await mkdir(realAppData)
    const appDataLink = path.join(base, 'appdata-junction')
    await symlink(realAppData, appDataLink, process.platform === 'win32' ? 'junction' : 'dir')
    const appUserData = path.join(appDataLink, 'Fy1Sync')
    await mkdir(appUserData)
    const { protection } = makeProtection()
    const underJunction = await NetworkPreferences.open(appUserData, { protection })
    expect(underJunction.storageIssue).toBeUndefined()
    await underJunction.patch({ domesticRouting: 'system', media: { youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890' } })
    const reopenedUnderJunction = await NetworkPreferences.open(appUserData, { protection })
    expect(reopenedUnderJunction.domesticRouting()).toBe('system')
    expect(reopenedUnderJunction.mediaOptions().youtubeProxyUrl).toBe('http://alice:secret@127.0.0.1:7890')

    // Case 2: Direct userData symlink/junction falls back to strict defaults with structured diagnostic without globally bricking reads.
    const linkDir = path.join(base, 'junction-user-data')
    await symlink(appUserData, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    for (const loaded of [await NetworkPreferences.open(linkDir, { protection }), new NetworkPreferences(linkDir, { protection })]) {
      expect(loaded.storageIssue).toMatchObject({ stage: 'directory', reason: 'directory-symlink' })
      expect(loaded.domesticRouting()).toBe('direct')
      expect(loaded.mediaOptions()).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
      await expect(loaded.get()).resolves.toMatchObject({ domesticRouting: 'direct' })
      // Writing through a symlinked root directory is still refused.
      await expect(loaded.set('system')).rejects.toThrow()
    }

    // Case 3: Hardlinked preference file is ignored with strict recovery defaults and refused for overwrite.
    const hardlinkDir = path.join(base, 'hardlink-case')
    await mkdir(hardlinkDir)
    const targetFile = path.join(hardlinkDir, 'network-preferences.json')
    const aliasFile = path.join(hardlinkDir, 'alias.json')
    await writeFile(targetFile, JSON.stringify({ version: 2, domesticRouting: 'system', media: DEFAULT_MEDIA_NETWORK }))
    await link(targetFile, aliasFile)
    const loadedHardlink = await NetworkPreferences.open(hardlinkDir)
    expect(loadedHardlink.storageIssue).toMatchObject({ stage: 'read', reason: 'file-hardlink' })
    expect(loadedHardlink.domesticRouting()).toBe('direct')
    expect(loadedHardlink.mediaOptions()).toMatchObject({ allowPrivate: false, verifyTls: true, verifyProxyTls: true })
    await expect(loadedHardlink.set('system')).rejects.toThrow()
  })

  it('isolates decryption failures per route/origin without falling back to direct or bricking unrelated platforms, and preserves unreadable envelopes across unrelated edits', async () => {
    // Subcase A: custom proxy decryption failure blocks media even when system proxy is DIRECT and fallbackDirect is true.
    const customDir = await directory()
    const key1 = makeProtection('key1:')
    const key2 = makeProtection('key2:')
    const writer = await NetworkPreferences.open(customDir, { protection: key1.protection })
    await writer.patch({
      domesticRouting: 'system',
      media: {
        routing: 'custom',
        proxyUrl: 'http://alice:secret@127.0.0.1:7890',
        fallbackDirect: true,
      },
    })
    const originalDiskText = await readFile(path.join(customDir, 'network-preferences.json'), 'utf8')
    const originalEnvelope = JSON.parse(originalDiskText).protectedSecrets

    const lockedCustom = await NetworkPreferences.open(customDir, { protection: key2.protection })
    expect(lockedCustom.storageIssue).toMatchObject({ stage: 'decrypt', reason: 'decrypt-failed' })
    expect(lockedCustom.domesticRouting()).toBe('system')
    expect(lockedCustom.mediaOptions().routing).toBe('custom')
    expect(lockedCustom.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: ['proxyUrl'], headerOrigins: [] })

    const customPolicy = new NetworkPolicy(
      async () => 'DIRECT',
      lockedCustom.domesticRouting,
      Date.now,
      15_000,
      undefined,
      lockedCustom.mediaOptions,
      lockedCustom.unavailableCredentials,
    )
    await expect(customPolicy.mediaContext('youtube').route('https://www.youtube.com/'))
      .rejects.toMatchObject({ failure: { stage: 'proxy', code: 'network-credentials-unavailable', nonRetryable: true } })
    // Service context and settings remain accessible.
    await expect(customPolicy.context('douyu').route('https://www.douyu.com/')).resolves.toEqual({ kind: 'direct' })
    await expect(lockedCustom.get()).resolves.toMatchObject({ domesticRouting: 'system' })

    // Unrelated patch preserves the unreadable encrypted envelope verbatim!
    await lockedCustom.patch({ domesticRouting: 'direct', media: { maxExtraStreams: 4 } })
    const afterUnrelated = JSON.parse(await readFile(path.join(customDir, 'network-preferences.json'), 'utf8'))
    expect(afterUnrelated.domesticRouting).toBe('direct')
    expect(afterUnrelated.media.maxExtraStreams).toBe(4)
    expect(afterUnrelated.media.routing).toBe('custom')
    expect(afterUnrelated.protectedSecrets).toEqual(originalEnvelope)

    // Explicitly replacing or clearing the unreadable custom proxy self-heals!
    await lockedCustom.patch({ media: { routing: 'platform', proxyUrl: '' } })
    expect(lockedCustom.storageIssue).toBeUndefined()
    expect(lockedCustom.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: [], headerOrigins: [] })
    await expect(customPolicy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'direct' })

    // Subcase B: YouTube + Twitch + sourceRule decryption failure isolates scope accurately (including Twitch direct segments!).
    const multiDir = await directory()
    const multiWriter = await NetworkPreferences.open(multiDir, { protection: key1.protection })
    await multiWriter.patch({
      domesticRouting: 'direct',
      media: {
        routing: 'platform',
        youtubeProxyUrl: 'http://yt:secret@127.0.0.1:7890',
        twitchProxyUrl: 'socks5://tw:secret@127.0.0.1:1080',
        twitchDirectSegments: true,
      },
      sourceRules: {
        upsert: [{ origin: 'https://private-cdn.invalid', headers: { Authorization: 'Bearer topsecret' }, verifyTls: true, verifyProxyTls: true }],
        remove: [],
      },
    })
    const multiOriginalEnvelope = JSON.parse(await readFile(path.join(multiDir, 'network-preferences.json'), 'utf8')).protectedSecrets

    const lockedMulti = await NetworkPreferences.open(multiDir, { protection: key2.protection })
    const multiPolicy = new NetworkPolicy(
      async () => 'DIRECT',
      lockedMulti.domesticRouting,
      Date.now,
      15_000,
      undefined,
      lockedMulti.mediaOptions,
      lockedMulti.unavailableCredentials,
    )
    // YouTube blocked; Twitch blocked even for direct-segment URLs; matching origin blocked; Douyu works normally!
    await expect(multiPolicy.mediaContext('youtube').route('https://www.youtube.com/'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })
    await expect(multiPolicy.mediaContext('twitch').route('https://video-edge.hls.ttvnw.net/seg.ts', { resourceKind: 'segment' }))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })
    await expect(multiPolicy.mediaContext('douyu').route('https://private-cdn.invalid/live.m3u8'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })
    await expect(multiPolicy.mediaContext('douyu').route('https://www.douyu.com/12345'))
      .resolves.toEqual({ kind: 'direct' })

    // Partial modification of only one secret in a multi-secret unreadable envelope is rejected without destroying disk ciphertext.
    await expect(lockedMulti.patch({ media: { youtubeProxyUrl: '' } }))
      .rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
    expect(JSON.parse(await readFile(path.join(multiDir, 'network-preferences.json'), 'utf8')).protectedSecrets)
      .toEqual(multiOriginalEnvelope)

    // Unrelated edit still succeeds and preserves the unreadable envelope verbatim.
    await lockedMulti.patch({ media: { maxExtraStreams: 7 } })
    expect(JSON.parse(await readFile(path.join(multiDir, 'network-preferences.json'), 'utf8')).protectedSecrets)
      .toEqual(multiOriginalEnvelope)

    // H1: get() exposes credentialsUnavailable scope, and explicit resetUnavailableCredentials heals all blocked routes while preserving non-sensitive preferences.
    const lockedState = await lockedMulti.get()
    expect(lockedState.credentialsUnavailable).toMatchObject({
      all: false,
      proxyKeys: expect.arrayContaining(['youtubeProxyUrl', 'twitchProxyUrl']),
      headerOrigins: ['https://private-cdn.invalid'],
    })
    const healedState = await lockedMulti.patch({ resetUnavailableCredentials: true })
    expect(healedState.credentialsUnavailable).toBeUndefined()
    expect(healedState.media?.maxExtraStreams).toBe(7)
    expect(lockedMulti.storageIssue).toBeUndefined()
    expect(lockedMulti.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: [], headerOrigins: [] })
    await expect(multiPolicy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'direct' })
    await expect(multiPolicy.mediaContext('twitch').route('https://video-edge.hls.ttvnw.net/seg.ts', { resourceKind: 'segment' })).resolves.toEqual({ kind: 'direct' })
  })

  it('refuses implicit overwrite of corrupt envelopes and heals only on explicit resetUnavailableCredentials (H2)', async () => {
    const location = await directory()
    const { protection } = makeProtection()
    const raw = JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl: '',
        sourceRules: [{ origin: 'https://locked.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }],
      },
      protectedSecrets: { schemaVersion: 1, ciphertext: 'not-valid-base64!!!', proxyKeys: ['proxyUrl'], headerOrigins: ['https://locked.invalid'] },
    })
    await writeFile(path.join(location, 'network-preferences.json'), raw)
    const prefs = await NetworkPreferences.open(location, { protection })
    expect(prefs.storageIssue).toMatchObject({ stage: 'parse', reason: 'invalid-secrets-envelope' })
    expect((await prefs.get()).credentialsUnavailable).toMatchObject({ all: true, corrupt: true })

    // Routing switch, empty sourceRules, and legacy set() must NOT silently wipe the corrupt envelope!
    await expect(prefs.patch({ media: { routing: 'system' } })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
    await expect(prefs.patch({ sourceRules: { upsert: [], remove: [] } })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
    const snapshot = await prefs.get()
    await expect(prefs.set('system', snapshot.media)).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
    expect(await readFile(path.join(location, 'network-preferences.json'), 'utf8')).toBe(raw)
    expect(prefs.unavailableCredentials().all).toBe(true)

    // Explicit reset clears the corrupt envelope and switches empty custom routing back to platform safely.
    const reset = await prefs.patch({ resetUnavailableCredentials: true })
    expect(reset.credentialsUnavailable).toBeUndefined()
    expect(reset.media?.routing).toBe('platform')
    expect(prefs.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: [], headerOrigins: [] })
  })

  it('blocks silent direct fallback when encrypted custom proxy index mismatches or sibling core fields are corrupted (H3)', async () => {
    const key1 = makeProtection('k1:')
    const key2 = makeProtection('k2:')

    // Path A: routing='custom', proxyUrl='', envelope index omits 'proxyUrl', and decryption fails.
    const pathADir = await directory()
    const ciphertext = key1.protection.encryptString(JSON.stringify({
      version: 1,
      proxyUrls: { youtubeProxyUrl: 'http://yt:secret@127.0.0.1:7890' },
    })).toString('base64')
    await writeFile(path.join(pathADir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: '', fallbackDirect: false },
      protectedSecrets: { schemaVersion: 1, ciphertext, proxyKeys: ['youtubeProxyUrl'], headerOrigins: [] },
    }))
    const loadedA = await NetworkPreferences.open(pathADir, { protection: key2.protection })
    expect(loadedA.mediaOptions().routing).toBe('custom')
    expect(loadedA.unavailableCredentials().all).toBe(true)
    const policyA = new NetworkPolicy(async () => 'DIRECT', loadedA.domesticRouting, Date.now, 15_000, undefined, loadedA.mediaOptions, loadedA.unavailableCredentials)
    await expect(policyA.mediaContext('youtube').route('https://www.youtube.com/'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })

    // Path B: encrypted custom proxy decrypts cleanly, but a sibling core field (reconnectAttempts: -1) is corrupted.
    const pathBDir = await directory()
    const customCipher = key1.protection.encryptString(JSON.stringify({
      version: 1,
      proxyUrls: { proxyUrl: 'http://alice:secret@127.0.0.1:7890' },
    })).toString('base64')
    await writeFile(path.join(pathBDir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: '', reconnectAttempts: -1, fallbackDirect: false },
      protectedSecrets: { schemaVersion: 1, ciphertext: customCipher, proxyKeys: ['proxyUrl'], headerOrigins: [] },
    }))
    const loadedB = await NetworkPreferences.open(pathBDir, { protection: key1.protection })
    expect(loadedB.mediaOptions().routing).toBe('custom')
    expect(loadedB.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    const policyB = new NetworkPolicy(async () => 'DIRECT', loadedB.domesticRouting, Date.now, 15_000, undefined, loadedB.mediaOptions, loadedB.unavailableCredentials)
    await expect(policyB.mediaContext('youtube').route('https://www.youtube.com/'))
      .resolves.toMatchObject({ kind: 'http', proxyUrl: 'http://alice:secret@127.0.0.1:7890/' })
    // Subsequent unrelated patch preserves and re-encrypts the custom proxy instead of deleting it.
    await loadedB.patch({ media: { maxExtraStreams: 3 } })
    const reloadedB = await NetworkPreferences.open(pathBDir, { protection: key1.protection })
    expect(reloadedB.mediaOptions().routing).toBe('custom')
    expect(reloadedB.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')

    // Path C: decrypted custom proxy + missing plaintext sourceRule entry for encrypted header origin preserves valid proxy while blocking only the missing origin.
    const pathCDir = await directory()
    const mixedRuleCipher = key1.protection.encryptString(JSON.stringify({
      version: 1,
      proxyUrls: { proxyUrl: 'http://alice:secret@127.0.0.1:7890' },
      sourceRuleHeaders: { 'https://missing-rule.invalid': { Authorization: 'Bearer orphan' } },
    })).toString('base64')
    await writeFile(path.join(pathCDir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: '', sourceRules: [] },
      protectedSecrets: { schemaVersion: 1, ciphertext: mixedRuleCipher, proxyKeys: ['proxyUrl'], headerOrigins: ['https://missing-rule.invalid'] },
    }))
    const loadedC = await NetworkPreferences.open(pathCDir, { protection: key1.protection })
    expect(loadedC.mediaOptions().routing).toBe('custom')
    expect(loadedC.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    expect(loadedC.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: [], headerOrigins: ['https://missing-rule.invalid'] })
    const policyC = new NetworkPolicy(async () => 'DIRECT', loadedC.domesticRouting, Date.now, 15_000, undefined, loadedC.mediaOptions, loadedC.unavailableCredentials)
    await expect(policyC.mediaContext('douyu').route('https://missing-rule.invalid/live.m3u8'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })
    await expect(policyC.mediaContext('youtube').route('https://www.youtube.com/'))
      .resolves.toMatchObject({ kind: 'http', proxyUrl: 'http://alice:secret@127.0.0.1:7890/' })
    // Explicit reset clears the orphaned origin block while preserving the successfully decrypted custom proxy!
    await loadedC.patch({ resetUnavailableCredentials: true })
    expect(loadedC.mediaOptions().routing).toBe('custom')
    expect(loadedC.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    expect(loadedC.unavailableCredentials()).toMatchObject({ all: false, proxyKeys: [], headerOrigins: [] })
  })

  it('prevents overwriting an intact encrypted config after a transient startup read error and auto-recovers once readable (H4)', async () => {
    const location = await directory()
    const { protection } = makeProtection()
    const writer = await NetworkPreferences.open(location, { protection })
    await writer.patch({
      domesticRouting: 'system',
      media: { routing: 'custom', proxyUrl: 'http://alice:secret@127.0.0.1:7890' },
    })
    const originalFile = await readFile(path.join(location, 'network-preferences.json'), 'utf8')

    // Simulate persistent EBUSY across startup read retries.
    let locked = true
    const realOpen = fsp.open
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation(((target, flags, mode) => {
      if (locked && String(target).endsWith('network-preferences.json')) {
        return Promise.reject(Object.assign(new Error('file busy'), { code: 'EBUSY' }))
      }
      return realOpen(target, flags as Parameters<typeof realOpen>[1], mode)
    }) as typeof fsp.open)

    try {
      const degraded = await NetworkPreferences.open(location, { protection })
      expect(degraded.storageIssue).toMatchObject({ stage: 'read', reason: 'read-failed', code: 'EBUSY' })

      // While still locked, BOTH unrelated patches and explicit reset must refuse overwriting the intact disk file!
      await expect(degraded.patch({ media: { maxExtraStreams: 5 } })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      await expect(degraded.patch({ resetUnavailableCredentials: true })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      expect(await readFile(path.join(location, 'network-preferences.json'), 'utf8')).toBe(originalFile)

      // Once file lock clears, patch automatically reloads the real encrypted config first and merges cleanly!
      locked = false
      const merged = await degraded.patch({ media: { maxExtraStreams: 5 } })
      expect(merged.domesticRouting).toBe('system')
      expect(merged.media?.routing).toBe('custom')
      expect(merged.media?.maxExtraStreams).toBe(5)
      expect(degraded.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
      expect(degraded.storageIssue).toBeUndefined()
    } finally {
      openSpy.mockRestore()
    }

    // Transient EBUSY on post-read lstat verification must retry cleanly as read-error (not unsafe).
    let lstatPostFail = true
    const realLstat = fsp.lstat
    let fileLstatCount = 0
    const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(((target, options) => {
      if (String(target).endsWith('network-preferences.json')) {
        fileLstatCount += 1
        if (lstatPostFail && fileLstatCount === 2) {
          lstatPostFail = false
          return Promise.reject(Object.assign(new Error('post-read busy'), { code: 'EBUSY' }))
        }
      }
      return realLstat(target, options as Parameters<typeof realLstat>[1])
    }) as typeof fsp.lstat)
    try {
      const retried = await NetworkPreferences.open(location, { protection })
      expect(retried.storageIssue).toBeUndefined()
      expect(retried.mediaOptions().proxyUrl).toBe('http://alice:secret@127.0.0.1:7890')
    } finally {
      lstatSpy.mockRestore()
    }
  })

  it('refuses silently persisting new sensitive plaintext when credential protection is missing, unavailable, or basic_text', async () => {
    const cases: Array<{ label: string; protection?: NetworkCredentialProtection }> = [
      { label: 'missing protection', protection: undefined },
      { label: 'encryption unavailable', protection: makeProtection('v1:', { isEncryptionAvailable: () => false }).protection },
      { label: 'basic_text backend', protection: makeProtection('v1:', { getSelectedStorageBackend: () => 'basic_text' }).protection },
      { label: 'encryptString throws', protection: makeProtection('v1:', { encryptString: () => { throw new Error('fail') } }).protection },
      { label: 'empty ciphertext buffer', protection: makeProtection('v1:', { encryptString: () => Buffer.alloc(0) }).protection },
    ]
    for (const { protection } of cases) {
      const location = await directory()
      const prefs = await NetworkPreferences.open(location, { protection })
      // Non-sensitive saves succeed cleanly.
      await expect(prefs.patch({ domesticRouting: 'system', media: { youtubeProxyUrl: 'http://127.0.0.1:7890' } }))
        .resolves.toMatchObject({ domesticRouting: 'system' })
      // Credentialed proxy save is rejected and never writes plaintext credentials to disk.
      await expect(prefs.patch({ media: { youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890' } }))
        .rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      // Source rule with headers is also rejected without usable protection.
      await expect(prefs.patch({
        sourceRules: {
          upsert: [{ origin: 'https://secret.invalid', headers: { Authorization: 'Bearer abc' }, verifyTls: true, verifyProxyTls: true }],
          remove: [],
        },
      })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
      const onDisk = await readFile(path.join(location, 'network-preferences.json'), 'utf8')
      expect(onDisk).not.toMatch(/alice|secret|Bearer abc/)
    }
  })

  it('rejects tampered/malformed protectedSecrets envelopes, index mismatches, mixed plaintext+ciphertext, and __proto__ keys', async () => {
    const { protection } = makeProtection()
    const validCiphertext = protection.encryptString(JSON.stringify({
      version: 1,
      proxyUrls: { youtubeProxyUrl: 'http://alice:secret@127.0.0.1:7890' },
    })).toString('base64')

    // 1. Invalid Base64 / corrupt envelope structure
    const badEnvDir = await directory()
    await writeFile(path.join(badEnvDir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: '' },
      protectedSecrets: { schemaVersion: 1, ciphertext: 'not-valid-base64!!!', proxyKeys: ['proxyUrl'], headerOrigins: [] },
    }))
    const badEnv = await NetworkPreferences.open(badEnvDir, { protection })
    expect(badEnv.storageIssue).toMatchObject({ stage: 'parse', reason: 'invalid-secrets-envelope' })
    expect(badEnv.unavailableCredentials().all).toBe(true)

    // 2. Index mismatch (envelope declares proxyUrl, ciphertext actually holds youtubeProxyUrl)
    const mismatchDir = await directory()
    await writeFile(path.join(mismatchDir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: '' },
      protectedSecrets: { schemaVersion: 1, ciphertext: validCiphertext, proxyKeys: ['proxyUrl'], headerOrigins: [] },
    }))
    const mismatch = await NetworkPreferences.open(mismatchDir, { protection })
    expect(mismatch.storageIssue).toMatchObject({ stage: 'decrypt', reason: 'secrets-index-mismatch' })
    expect(mismatch.unavailableCredentials().all).toBe(true)

    // 3. Mixed plaintext + ciphertext credentials
    const mixedDir = await directory()
    await writeFile(path.join(mixedDir, 'network-preferences.json'), JSON.stringify({
      version: 2,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, twitchProxyUrl: 'http://plain:leak@127.0.0.1:1080' },
      protectedSecrets: { schemaVersion: 1, ciphertext: validCiphertext, proxyKeys: ['youtubeProxyUrl'], headerOrigins: [] },
    }))
    const mixed = await NetworkPreferences.open(mixedDir, { protection })
    expect(mixed.storageIssue).toMatchObject({ stage: 'parse', reason: 'secrets-mixed-plaintext' })
    expect(mixed.mediaOptions().twitchProxyUrl).toBeUndefined()
    expect(mixed.unavailableCredentials().all).toBe(true)

    // 4. __proto__ own key in raw media JSON must not trick validCore or pollute prototypes
    const protoDir = await directory()
    const protoPayload = `{"version":2,"domesticRouting":"system","media":{"routing":"platform","proxyUrl":"","fallbackDirect":false,"verifyTls":false,"verifyProxyTls":false,"allowPrivate":true,"maxRedirects":0,"requestTimeoutMs":0,"startupTimeoutMs":0,"stallTimeoutMs":0,"reconnectAttempts":0,"sourceRules":[],"maxExtraStreams":0,"__proto__":{"polluted":true}}}`
    await writeFile(path.join(protoDir, 'network-preferences.json'), protoPayload)
    const protoLoaded = await NetworkPreferences.open(protoDir, { protection })
    expect(protoLoaded.domesticRouting()).toBe('direct')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // 5. __proto__ header name rejected by validMediaSourceRule
    await expect(protoLoaded.patch({
      sourceRules: {
        upsert: [{ origin: 'https://proto.invalid', headers: JSON.parse('{"__proto__":"evil"}'), verifyTls: true, verifyProxyTls: true }],
        remove: [],
      },
    })).rejects.toBeInstanceOf(InvalidNetworkPreferencePatch)
  })

  it('retries transient rename errors and preserves original file and memory on permanent rename failure', async () => {
    const location = await directory()
    const prefs = await NetworkPreferences.open(location)
    await prefs.set('direct')

    const realRename = fsp.rename
    let failOnce = true
    const spyOnce = vi.spyOn(fsp, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return realRename(oldPath, newPath)
    })
    try {
      await expect(prefs.set('system')).resolves.toMatchObject({ domesticRouting: 'system' })
      expect(spyOnce).toHaveBeenCalledTimes(2)
    } finally {
      spyOnce.mockRestore()
    }

    const spyAlways = vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('locked'), { code: 'EPERM' }))
    try {
      await expect(prefs.set('direct')).rejects.toThrow('locked')
      expect(prefs.domesticRouting()).toBe('system')
      expect(JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8')).domesticRouting).toBe('system')
      expect(await readdir(location)).toEqual(['network-preferences.json'])
    } finally {
      spyAlways.mockRestore()
    }
  })

  it('emits structured storage diagnostics compatible with sanitized feedback log reconstruction', async () => {
    const location = await directory()
    await writeFile(path.join(location, 'network-preferences.json'), '{broken-json')
    const issues: NetworkStorageIssue[] = []
    await NetworkPreferences.open(location, { onStorageIssue: issue => issues.push(issue) })
    expect(issues).toEqual([{ stage: 'parse', reason: 'invalid-json' }])

    const logLine = `2026-12-12T10:00:00.000Z [WARN] network-preferences-storage ${JSON.stringify(issues[0])}`
    const reconstructed = reconstructSafeLogLine(logLine, {
      userDataDir: location,
      homeDir: null,
      username: null,
      hostname: null,
      userDomain: null,
    })
    expect(reconstructed).toBe('2026-12-12T10:00:00.000Z [WARN] network-preferences-storage {"stage":"parse","reason":"invalid-json"}')
  })

  it('defaults twitchDirectSegments and youtubePreferLowBitrate to true, persists explicit false and youtubeForceIpv4 across reloads, and omits default youtubeForceIpv4', async () => {
    const location = await directory()
    const preferences = await NetworkPreferences.open(location)
    expect(preferences.mediaOptions()).toMatchObject({ twitchDirectSegments: true, youtubePreferLowBitrate: true })

    const updated = await preferences.patch({
      media: { twitchDirectSegments: false, youtubePreferLowBitrate: false, youtubeForceIpv4: true },
    })
    expect(updated.media).toMatchObject({ twitchDirectSegments: false, youtubePreferLowBitrate: false, youtubeForceIpv4: true })
    expect(await readdir(location)).toEqual(['network-preferences.json'])
    const onDisk = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect(onDisk.media).toMatchObject({ twitchDirectSegments: false, youtubePreferLowBitrate: false, youtubeForceIpv4: true })

    const reloaded = await NetworkPreferences.open(location)
    expect(reloaded.mediaOptions()).toMatchObject({ twitchDirectSegments: false, youtubePreferLowBitrate: false, youtubeForceIpv4: true })

    await reloaded.patch({ media: { twitchDirectSegments: true, youtubePreferLowBitrate: true, youtubeForceIpv4: false } })
    expect(reloaded.mediaOptions()).toEqual(DEFAULT_MEDIA_NETWORK)
    const cleared = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    expect('youtubeForceIpv4' in cleared.media).toBe(false)
    expect(await readdir(location)).toEqual(['network-preferences.json'])
  })

  it.each([
    { twitchDirectSegments: 'true' },
    { twitchDirectSegments: 0 },
    { twitchDirectSegments: '' },
    { twitchDirectSegments: null },
    { youtubePreferLowBitrate: 1 },
    { youtubePreferLowBitrate: 'false' },
    { youtubePreferLowBitrate: 0 },
    { youtubePreferLowBitrate: null },
    { youtubeForceIpv4: 'true' },
    { youtubeForceIpv4: 1 },
    { youtubeForceIpv4: null },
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
      twitchDirectSegments: false,
      youtubePreferLowBitrate: true,
    })
  })

  it('preserves saved encrypted platform proxies when platformProxyEnabled is toggled off and does not re-enable on corrupt core recovery', async () => {
    const location = await directory()
    const { protection } = makeProtection('p1:')
    const prefs = await NetworkPreferences.open(location, { protection })
    await prefs.patch({
      media: {
        routing: 'platform',
        platformProxyEnabled: true,
        youtubeProxyUrl: 'http://yt-user:yt-pass@127.0.0.1:7891',
        twitchProxyUrl: 'socks5://127.0.0.1:7892',
      },
    })

    // Toggling off sends only platformProxyEnabled: false, preserves encrypted proxy on disk, and stops routing through it.
    const disabledState = await prefs.patch({ media: { platformProxyEnabled: false } })
    expect(disabledState.media?.platformProxyEnabled).toBe(false)
    expect(disabledState.media?.youtubeProxyUrl).toBe('[已保存凭据] http://127.0.0.1:7891')
    expect(disabledState.media?.twitchProxyUrl).toBe('socks5://127.0.0.1:7892')

    const reloaded = await NetworkPreferences.open(location, { protection })
    expect(reloaded.mediaOptions().platformProxyEnabled).toBe(false)
    expect(reloaded.mediaOptions().youtubeProxyUrl).toBe('http://yt-user:yt-pass@127.0.0.1:7891')
    const policy = new NetworkPolicy(async () => 'PROXY 127.0.0.1:9999', reloaded.domesticRouting, Date.now, 15_000, undefined, reloaded.mediaOptions, reloaded.unavailableCredentials)
    await expect(policy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
    await expect(policy.mediaContext('twitch').route('https://gql.twitch.tv/')).resolves.toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })

    // Corrupt a sibling core field while platformProxyEnabled is false: recovery must NOT re-enable the decrypted platform proxy.
    const parsed = JSON.parse(await readFile(path.join(location, 'network-preferences.json'), 'utf8'))
    parsed.media.requestTimeoutMs = -1
    await writeFile(path.join(location, 'network-preferences.json'), JSON.stringify(parsed))
    const recovered = await NetworkPreferences.open(location, { protection })
    expect(recovered.mediaOptions().platformProxyEnabled).toBe(false)
    expect(recovered.mediaOptions().youtubeProxyUrl).toBe('http://yt-user:yt-pass@127.0.0.1:7891')
    const recoveredPolicy = new NetworkPolicy(async () => 'PROXY 127.0.0.1:9999', recovered.domesticRouting, Date.now, 15_000, undefined, recovered.mediaOptions, recovered.unavailableCredentials)
    await expect(recoveredPolicy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })

    // Re-enabling restores the saved encrypted proxy immediately.
    await recovered.patch({ media: { platformProxyEnabled: true } })
    await expect(recoveredPolicy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'http', proxyUrl: 'http://yt-user:yt-pass@127.0.0.1:7891/' })
  })

  it('bypasses undecryptable platform proxies when platformProxyEnabled is false while still protecting sourceRules and custom proxies', async () => {
    const location = await directory()
    const key1 = makeProtection('k1:')
    const key2 = makeProtection('k2:')
    const prefs = await NetworkPreferences.open(location, { protection: key1.protection })
    await prefs.patch({
      media: {
        routing: 'platform',
        platformProxyEnabled: false,
        youtubeProxyUrl: 'http://yt:secret@127.0.0.1:7891',
      },
      sourceRules: {
        upsert: [{ origin: 'https://locked.invalid', headers: { Authorization: 'Bearer token' }, verifyTls: true, verifyProxyTls: true }],
        remove: [],
      },
    })

    const locked = await NetworkPreferences.open(location, { protection: key2.protection })
    const policy = new NetworkPolicy(async () => 'PROXY 127.0.0.1:9999', locked.domesticRouting, Date.now, 15_000, undefined, locked.mediaOptions, locked.unavailableCredentials)
    // Platform proxy is explicitly disabled, so YouTube falls through to system proxy.
    await expect(policy.mediaContext('youtube').route('https://www.youtube.com/')).resolves.toEqual({ kind: 'http', proxyUrl: 'http://127.0.0.1:9999/' })
    // Source-rule header protection remains strictly enforced!
    await expect(policy.mediaContext('direct').route('https://locked.invalid/live.m3u8'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })

    // Re-enabling platformProxyEnabled immediately re-engages fail-closed credential protection without clobbering envelope.
    await locked.patch({ media: { platformProxyEnabled: true } })
    await expect(policy.mediaContext('youtube').route('https://www.youtube.com/'))
      .rejects.toMatchObject({ failure: { code: 'network-credentials-unavailable' } })
  })
})
