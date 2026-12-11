import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import { link, mkdir, mkdtemp, opendir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupLegacyFrontendUpdates,
  OnlineUpdateService,
  readVerifiedUpdateArchive,
  readVerifiedUpdateArchiveV2,
  type OnlineUpdateServiceOptions,
} from './onlineUpdateService'
import {
  acquireSlotLease,
  coreSlotDir,
  coreStatePath,
  createMemoryLockProvider,
  readCoreSlotStateSync,
  recordFailedCoreVersionSync,
} from './coreSlots'
import { writeInstallCatalogWatermarkSync } from './coreCatalogWatermark'
import { packCoreContainer } from './coreUpdateContainer'
import type { ApplicationUpdateEntry, CoreUpdateEntry, OnlineUpdateSource, SignedUpdateCatalog } from './onlineUpdateContracts'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar') as { createPackage(src: string, dest: string): Promise<void> }

interface WireCatalog {
  kind: 'fy1sync-update-catalog'
  schemaVersion: 1
  revision: number
  frontend: Record<string, unknown> | null
  application: ApplicationUpdateEntry | null
}

const roots: string[] = [], services: OnlineUpdateService[] = []
afterEach(async () => {
  services.forEach(service => service.dispose())
  await Promise.all(services.splice(0).map(service => service.cancel()))
  const allowedTempParents = new Set([path.resolve(tmpdir()), fs.realpathSync(tmpdir())])
  for (const root of roots.splice(0)) {
    if (!allowedTempParents.has(path.dirname(path.resolve(root))) || !path.basename(root).startsWith('fy1sync-online-tests-')) throw new Error('Unsafe test cleanup')
    await rm(root, { recursive: true, force: true })
  }
  vi.useRealTimers()
})

async function fixture(overrides: Partial<OnlineUpdateServiceOptions> = {}, manifestExtension = 'json') {
  const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-'))
  roots.push(root)
  const keys = generateKeyPairSync('ed25519')
  const source: OnlineUpdateSource = { publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), mirrors: [
    { id: 'github', manifestUrl: `https://updates.example.org/updates/manifest.${manifestExtension}` },
    { id: 'gitcode', manifestUrl: `https://mirror.example.org/updates/manifest.${manifestExtension}` },
  ] }
  const installer = Buffer.alloc(300_000, 0x41)
  installer.write('MZ')
  const installerHash = createHash('sha256').update(installer).digest('hex')
  const catalog: WireCatalog = {
    kind: 'fy1sync-update-catalog',
    schemaVersion: 1,
    revision: 1,
    frontend: null,
    application: {
      platform: 'win32', arch: 'x64', version: '0.3.0', sha256: installerHash, bytes: installer.length, notes: '完整应用更新',
      downloads: {
        github: { url: 'https://downloads.example.org/github/setup.exe', redirectOrigins: [] },
        gitcode: { url: 'https://downloads.example.org/gitcode/setup.exe', redirectOrigins: [] },
      },
    },
  }
  const replies = new Map<string, () => Response | Promise<Response>>()
  const signCatalog = (value: WireCatalog): SignedUpdateCatalog => {
    const payload = Buffer.from(JSON.stringify(value))
    return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
  }
  const serve = (value: WireCatalog) => {
    const signed = signCatalog(value)
    for (const mirror of source.mirrors) replies.set(mirror.manifestUrl, () => Response.json(signed))
    return signed
  }
  serve(catalog)
  for (const download of Object.values(catalog.application!.downloads)) replies.set(download.url, () => new Response(new Uint8Array(installer)))
  const request = vi.fn(async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    const response = replies.get(String(input))
    if (!response) throw new Error('Internal fixture request with token=do-not-expose')
    return response()
  })
  const options: OnlineUpdateServiceOptions = {
    userDataDir: root, source, currentAppVersion: '0.2.0',
    installSupported: true, request, resolve: async () => ['93.184.216.34'], now: () => 1_793_000_000_000, ...overrides,
  }
  const service = new OnlineUpdateService(options)
  services.push(service)
  const restart = () => {
    service.dispose()
    const next = new OnlineUpdateService(options)
    services.push(next)
    return next
  }
  return { root, source, catalog, installer, replies, request, service, options, serve, signCatalog, restart }
}

describe('signed online update service', () => {
  it('exposes bounded raw HTTP failure details while keeping signed update state intact', async () => {
    const f = await fixture()
    f.replies.set(f.source.mirrors[1]!.manifestUrl, () => Response.json({ message: 'Request limit exceeded', token: 'SIGNED_UPDATE_SECRET' },
      { status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '30' } }))
    const result = await f.service.check()
    expect(result).toMatchObject({ phase: 'error', errorDetail: { status: 429, statusText: 'Too Many Requests',
      retryAfter: '30', upstream: { message: 'Request limit exceeded' } } })
    expect(JSON.stringify(result)).not.toContain('SIGNED_UPDATE_SECRET')
  })

  it('explains unpublished 404 manifests without claiming the app is up to date', async () => {
    const f = await fixture()
    f.replies.set(f.source.mirrors[1]!.manifestUrl, () => new Response('404: Not Found', { status: 404, statusText: 'Not Found' }))
    const result = await f.service.check()
    expect(result).toMatchObject({
      phase: 'error',
      checkedAt: null,
      message: '所选来源尚未发布在线更新清单。已保留原版本，可切换来源或前往发布页下载安装包。',
      errorDetail: { status: 404, statusText: 'Not Found' },
    })
  })

  it('uses the same signature and anti-rollback checks for a legacy JSON manifest alias', async () => {
    const f = await fixture({}, 'txt')
    const primary = f.source.mirrors[1]!.manifestUrl
    const legacy = new URL('manifest.json', primary).href
    f.replies.set(primary, () => new Response(null, { status: 404 }))
    const latest: WireCatalog = { ...f.catalog, revision: 3, frontend: { revision: 2, opaque: true } }
    f.replies.set(legacy, () => Response.json(f.signCatalog(latest)))
    expect(await f.service.check()).toMatchObject({ phase: 'idle', application: { phase: 'available', version: '0.3.0' } })
    expect(f.request.mock.calls.map(([url]) => String(url))).toEqual([primary, legacy])
    expect(readVerifiedUpdateArchive(f.root, f.source)?.latest.catalog).toEqual({
      kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 3, hasLegacyFrontend: true, application: f.catalog.application, core: null,
    })

    const { payload } = f.signCatalog({ ...latest, revision: 4 })
    for (const invalid of [
      { payload },
      f.signCatalog(f.catalog),
      f.signCatalog({ ...latest, revision: 4, application: { ...f.catalog.application!, version: '0.2.5' } }),
    ]) {
      f.replies.set(legacy, () => Response.json(invalid))
      expect((await f.service.check()).phase).toBe('error')
      expect(readVerifiedUpdateArchive(f.root, f.source)?.latest.catalog.revision).toBe(3)
    }
  })

  it('rejects an unsigned text manifest without requesting its JSON sibling', async () => {
    const f = await fixture({}, 'txt')
    const primary = f.source.mirrors[1]!.manifestUrl
    f.replies.set(primary, () => Response.json({ payload: f.signCatalog(f.catalog).payload }))
    f.replies.set(new URL('manifest.json', primary).href, () => Response.json(f.signCatalog(f.catalog)))
    expect((await f.service.check()).phase).toBe('error')
    expect(f.request).toHaveBeenCalledTimes(1)
    expect(readVerifiedUpdateArchive(f.root, f.source)).toBeNull()
  })

  it('does not contact the network until a manual check and never downloads as part of checking', async () => {
    const f = await fixture()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.service.state()).toMatchObject({ phase: 'idle', source: 'gitcode', currentAppVersion: '0.2.0' })
    const events = vi.fn()
    f.service.subscribe(events)
    const checked = await f.service.check()
    expect(checked).toMatchObject({ phase: 'idle', source: 'gitcode', application: { phase: 'available', version: '0.3.0' } })
    expect(f.request).toHaveBeenCalledTimes(1)
    expect(String(f.request.mock.calls[0]?.[0])).toBe(f.source.mirrors[1]!.manifestUrl)
    expect(events.mock.lastCall?.[0]).toEqual(checked)
    expect(readVerifiedUpdateArchive(f.root, f.source)?.latest.catalog.application).toEqual(f.catalog.application)
  })

  it('falls back to the only configured mirror when GitCode is absent', async () => {
    const f = await fixture()
    const githubOnly = new OnlineUpdateService({
      ...f.options,
      source: { publicKey: f.source.publicKey, mirrors: [f.source.mirrors[0]!] },
    })
    services.push(githubOnly)
    expect(githubOnly.state()).toMatchObject({ phase: 'idle', source: 'github', availableSources: ['github'] })
  })

  it('deduplicates check and download requests and prevents switching sources mid-download', async () => {
    const f = await fixture()
    const first = f.service.check(), second = f.service.check()
    expect(first).toBe(second)
    await first
    let release: ((value: Response) => void) | undefined
    f.replies.set(f.catalog.application!.downloads.gitcode!.url, () => new Promise<Response>(resolve => { release = resolve }))
    const download = f.service.download()
    expect(f.service.download()).toBe(download)
    await vi.waitFor(() => expect(release).toBeDefined())
    // A concurrent check during an active download must not hijack or wait on the download promise.
    expect((await f.service.check()).application.phase).toBe('downloading')
    expect(() => f.service.setSource('github')).toThrow()
    release!(new Response(new Uint8Array(f.installer)))
    expect((await download).application.phase).toBe('ready')
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it('queues a manual download behind an in-flight background check without swallowing it and honors cancellation', async () => {
    const f = await fixture()
    await f.service.check()

    let releaseCheck: ((value: Response) => void) | undefined
    const manifestUrl = f.source.mirrors[1]!.manifestUrl
    f.replies.set(manifestUrl, () => new Promise<Response>(resolve => { releaseCheck = resolve }))

    const backgroundCheck = f.service.check()
    await vi.waitFor(() => expect(releaseCheck).toBeDefined())

    // User clicks download while the background check holds `flight`.
    const queuedDownload = f.service.download()
    expect(f.service.download()).toBe(queuedDownload)
    expect(() => f.service.setSource('github')).toThrow()

    releaseCheck!(Response.json(f.signCatalog(f.catalog)))
    expect((await backgroundCheck).phase).toBe('idle')
    const downloaded = await queuedDownload
    expect(downloaded.application.phase).toBe('ready')
    expect(downloaded.application.version).toBe('0.3.0')

    // Cancelling while queued behind an in-flight check aborts without starting a download.
    const fresh = await fixture()
    await fresh.service.check()
    let releaseSecondCheck: ((value: Response) => void) | undefined
    fresh.replies.set(fresh.source.mirrors[1]!.manifestUrl, () => new Promise<Response>(resolve => {
      releaseSecondCheck = resolve
    }))
    const secondCheck = fresh.service.check()
    await vi.waitFor(() => expect(releaseSecondCheck).toBeDefined())
    const cancelledDownload = fresh.service.download()
    await fresh.service.cancel()
    await secondCheck
    expect((await cancelledDownload).application.phase).toBe('available')
    expect(fresh.request).toHaveBeenCalledTimes(2)
  })

  it('does not silently download a newer version discovered by an in-flight check when download was queued for an older version', async () => {
    const f = await fixture()
    await f.service.check()

    let releaseCheck: ((value: Response) => void) | undefined
    const newerCatalog = {
      ...f.catalog,
      revision: 3,
      application: { ...f.catalog.application!, version: '0.4.0' },
    }
    const newerEnvelope = f.signCatalog(newerCatalog)
    f.replies.set(f.source.mirrors[1]!.manifestUrl, () => new Promise<Response>(resolve => { releaseCheck = resolve }))

    const backgroundCheck = f.service.check()
    await vi.waitFor(() => expect(releaseCheck).toBeDefined())
    const queuedDownload = f.service.download()
    releaseCheck!(Response.json(newerEnvelope))
    await backgroundCheck

    const result = await queuedDownload
    expect(result.application.version).toBe('0.4.0')
    expect(result.application.phase).toBe('available')
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it('selects only embedded sources, makes selection itself offline, and persists it', async () => {
    const f = await fixture()
    await f.service.check()
    const calls = f.request.mock.calls.length
    expect(f.service.setSource('github').source).toBe('github')
    expect(f.request).toHaveBeenCalledTimes(calls)
    expect(() => f.service.setSource('https://evil.example.org' as 'github')).toThrow()
    const restored = f.restart()
    expect(restored.state().source).toBe('github')
    await restored.check()
    expect(String(f.request.mock.lastCall?.[0])).toBe(f.source.mirrors[0]!.manifestUrl)
    f.replies.delete(f.source.mirrors[0]!.manifestUrl)
    const before = f.request.mock.calls.length
    expect((await restored.check()).phase).toBe('error')
    expect(f.request).toHaveBeenCalledTimes(before + 1)
    expect(restored.state().source).toBe('github')
    expect(restored.setSource('gitcode').source).toBe('gitcode')
    expect(f.restart().state().source).toBe('gitcode')
  })

  it('rejects catalog downgrade and same-revision equivocation across mirrors and restarts', async () => {
    const f = await fixture()
    f.serve({ ...f.catalog, revision: 4 })
    await f.service.check()
    f.service.setSource('github')
    f.serve({ ...f.catalog, revision: 3 })
    expect((await f.service.check()).phase).toBe('error')
    const restored = f.restart()
    f.serve({ ...f.catalog, revision: 4, application: null })
    expect((await restored.check()).phase).toBe('error')
    expect(readVerifiedUpdateArchive(f.root, f.source)?.latest.catalog.revision).toBe(4)
    f.serve({ ...f.catalog, revision: 5 })
    expect((await restored.check()).phase).toBe('idle')
  })

  it('retains application high-water mark even after a signed withdrawal', async () => {
    const f = await fixture()
    await f.service.check()
    f.serve({ ...f.catalog, revision: 2, application: null })
    await f.service.check()
    const cached = readVerifiedUpdateArchive(f.root, f.source)!
    expect(cached.applicationHigh?.catalog.application?.version).toBe('0.3.0')
    for (const changes of [
      { application: { ...f.catalog.application!, version: '0.2.5' } },
      { application: { ...f.catalog.application!, notes: 'changed without bump' } },
    ]) {
      f.serve({ ...f.catalog, revision: 3, ...changes })
      expect((await f.service.check()).phase).toBe('error')
    }
  })

  it('migrates valid legacy 5-key catalog.json on next check while enforcing applicationHigh across frontendHigh', async () => {
    const f = await fixture()
    await mkdir(path.join(f.root, 'online-updates'), { recursive: true })
    const catalogFile = path.join(f.root, 'online-updates', 'catalog.json')
    const rev1 = f.signCatalog({ ...f.catalog, revision: 1, frontend: { revision: 2 } })
    const rev2Withdrawn = f.signCatalog({ ...f.catalog, revision: 2, frontend: null, application: null })

    // Valid legacy 5-key archive loads cleanly and preserves application high-water mark.
    await writeFile(catalogFile, JSON.stringify({
      schemaVersion: 1, latest: rev2Withdrawn, frontendHigh: rev1, applicationHigh: rev1, checkedAt: 100,
    }))
    const valid = readVerifiedUpdateArchive(f.root, f.source)!
    expect(valid.latest.catalog.revision).toBe(2)
    expect(valid.applicationHigh?.catalog.application?.version).toBe('0.3.0')

    // Next check rewrites catalog.json cleanly into the 4-key format without losing high-water marks.
    const nextApp = { ...f.catalog.application!, version: '0.4.0' }
    f.serve({ ...f.catalog, revision: 3, frontend: null, application: nextApp })
    const migrated = f.restart()
    expect((await migrated.check()).application).toMatchObject({ phase: 'available', version: '0.4.0' })
    const written = JSON.parse(await readFile(catalogFile, 'utf8')) as Record<string, unknown>
    expect(Object.keys(written).sort()).toEqual(['applicationHigh', 'checkedAt', 'latest', 'schemaVersion'])

    // Legacy 5-key archive where frontendHigh carries a higher/different application than applicationHigh must be rejected.
    const higherApp = { ...f.catalog.application!, version: '0.5.0' }
    const rev1Higher = f.signCatalog({ ...f.catalog, revision: 1, frontend: { revision: 2 }, application: higherApp })
    const rev2Lower = f.signCatalog({ ...f.catalog, revision: 2, frontend: null, application: f.catalog.application })
    for (const badArchive of [
      // Missing applicationHigh even though frontendHigh carried an application.
      { schemaVersion: 1, latest: rev2Withdrawn, frontendHigh: rev1Higher, applicationHigh: null, checkedAt: 100 },
      // applicationHigh version lower than frontendHigh.application.
      { schemaVersion: 1, latest: rev2Lower, frontendHigh: rev1Higher, applicationHigh: rev2Lower, checkedAt: 100 },
      // Same application version with different content between frontendHigh and applicationHigh.
      {
        schemaVersion: 1,
        latest: rev2Withdrawn,
        frontendHigh: f.signCatalog({ ...f.catalog, revision: 1, frontend: { revision: 2 }, application: { ...f.catalog.application!, notes: 'other' } }),
        applicationHigh: f.signCatalog({ ...f.catalog, revision: 2, frontend: null, application: f.catalog.application }),
        checkedAt: 100,
      },
      // frontendHigh equivocating at same catalog revision as latest.
      { schemaVersion: 1, latest: rev2Withdrawn, frontendHigh: f.signCatalog({ ...f.catalog, revision: 2, frontend: { revision: 2 } }), applicationHigh: null, checkedAt: 100 },
      // frontendHigh with frontend === null.
      { schemaVersion: 1, latest: rev2Withdrawn, frontendHigh: rev2Withdrawn, applicationHigh: null, checkedAt: 100 },
    ]) {
      await writeFile(catalogFile, JSON.stringify(badArchive))
      expect(() => readVerifiedUpdateArchive(f.root, f.source)).toThrow()
    }
  })

  it('streams, verifies and persists an installer, then revalidates it offline before execution', async () => {
    const f = await fixture()
    await f.service.check()
    expect((await f.service.download()).application.phase).toBe('ready')
    const file = await f.service.installerPath()
    expect(await readFile(file)).toEqual(f.installer)
    expect((await readdir(path.dirname(file))).filter(name => name.endsWith('.tmp'))).toEqual([])
    f.request.mockClear()
    f.replies.clear()
    const restored = f.restart()
    expect(await restored.installerPath()).toBe(file)
    expect(restored.state().application.phase).toBe('ready')
    expect(f.request).not.toHaveBeenCalled()
    await writeFile(file, Buffer.alloc(f.installer.length, 0x42))
    await expect(restored.installerPath()).rejects.toThrow()
    expect(restored.state()).toMatchObject({ phase: 'error', application: { phase: 'available' } })
  })

  it('retains an already verified installer when a later metadata check fails', async () => {
    const f = await fixture()
    await f.service.check()
    await f.service.download()
    f.replies.clear()
    expect(await f.service.check()).toMatchObject({ phase: 'error', application: { phase: 'ready' } })
    expect(await f.service.installerPath()).toContain(f.catalog.application!.sha256)
  })

  it('does not execute withdrawn installers, including after restart', async () => {
    const f = await fixture()
    await f.service.check()
    await f.service.download()
    f.serve({ ...f.catalog, revision: 2, application: null })
    expect((await f.service.check()).application.phase).toBe('unavailable')
    await expect(f.service.installerPath()).rejects.toThrow()
    await expect(f.restart().installerPath()).rejects.toThrow()
  })

  it.each(['partial', 'hash', 'cancel'])('cleans only its private temporary installer after %s failure', async mode => {
    const f = await fixture()
    await f.service.check()
    const download = f.catalog.application!.downloads.gitcode!.url
    if (mode === 'hash') f.replies.set(download, () => new Response(new Uint8Array(Buffer.alloc(f.installer.length, 0x42))))
    else f.replies.set(download, () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(f.installer.subarray(0, 1024)))
      if (mode === 'partial') controller.close()
    } })))
    const pending = f.service.download()
    if (mode === 'cancel') {
      await vi.waitFor(() => expect(f.service.state().application.downloadedBytes).toBe(1024))
      await f.service.cancel()
    }
    const result = await pending
    expect(result.phase).toBe(mode === 'cancel' ? 'idle' : 'error')
    expect(result.application.phase).toBe('available')
    expect(await readdir(path.join(f.root, 'online-updates', 'installers'))).toEqual([])
    await expect(f.service.installerPath()).rejects.toThrow()
  })

  it('does not download or execute installers in an unsupported runtime', async () => {
    const f = await fixture({ installSupported: false })
    expect((await f.service.check()).application.phase).toBe('incompatible')
    await f.service.download()
    expect(f.request).toHaveBeenCalledTimes(1)
    await expect(f.service.installerPath()).rejects.toThrow()
  })

  it('does not download a missing-source installer from the other mirror', async () => {
    const f = await fixture()
    f.serve({ ...f.catalog, application: { ...f.catalog.application!, downloads: { github: f.catalog.application!.downloads.github } } })
    expect((await f.service.check()).application.phase).toBe('incompatible')
    await f.service.download()
    expect(f.request).toHaveBeenCalledTimes(1)
  })

  it('refuses an installer directory junction without touching its external target', async () => {
    const f = await fixture()
    await f.service.check()
    const outside = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-outside-'))
    roots.push(outside)
    await writeFile(path.join(outside, 'sentinel'), 'keep')
    await symlink(outside, path.join(f.root, 'online-updates', 'installers'), 'junction')
    expect((await f.service.download()).phase).toBe('error')
    expect(await readdir(outside)).toEqual(['sentinel'])
    expect(await readFile(path.join(outside, 'sentinel'), 'utf8')).toBe('keep')
  })

  it('fails closed on damaged persisted anti-downgrade evidence without erasing it', async () => {
    const f = await fixture()
    await f.service.check()
    const file = path.join(f.root, 'online-updates', 'catalog.json')
    await writeFile(file, '{bad-json')
    const restored = f.restart()
    const before = f.request.mock.calls.length
    expect((await restored.check()).phase).toBe('error')
    expect(f.request).toHaveBeenCalledTimes(before)
    expect(await readFile(file, 'utf8')).toBe('{bad-json')
  })

  it('has no writes or requests for an unconfigured source and stops future operations after disposal', async () => {
    const f = await fixture({ source: null })
    expect(f.service.state()).toMatchObject({ phase: 'unconfigured', source: 'gitcode', availableSources: [] })
    expect((await f.service.check()).phase).toBe('unconfigured')
    expect((await f.service.download()).phase).toBe('unconfigured')
    expect(f.request).not.toHaveBeenCalled()
    expect(await readdir(f.root)).toEqual([])
    f.service.dispose()
    await f.service.check()
    expect(f.request).not.toHaveBeenCalled()
  })

  it('cleans up stale installers after upgrade or withdrawal and quarantines old cache on signing key rotation', async () => {
    const f = await fixture()
    await f.service.check()
    await f.service.download()
    const installersDir = path.join(f.root, 'online-updates', 'installers')
    const staleExe = path.join(installersDir, `${'b'.repeat(64)}.exe`)
    await writeFile(staleExe, 'old-installer')

    const upgraded = new OnlineUpdateService({ ...f.options, currentAppVersion: '0.3.0' })
    services.push(upgraded)
    await vi.waitFor(async () => expect(await readdir(installersDir)).toEqual([]))
    expect(await readdir(path.join(f.root, 'online-updates'))).not.toContain('installer.json')

    const rotatedKeys = generateKeyPairSync('ed25519')
    const rotatedSource: OnlineUpdateSource = {
      publicKey: rotatedKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      mirrors: f.source.mirrors,
    }
    const rotatedPayload = Buffer.from(JSON.stringify({ ...f.catalog, revision: 1, frontend: null, application: null }))
    const rotatedEnvelope: SignedUpdateCatalog = {
      payload: rotatedPayload.toString('base64'),
      signature: sign(null, rotatedPayload, rotatedKeys.privateKey).toString('base64'),
    }
    for (const mirror of rotatedSource.mirrors) f.replies.set(mirror.manifestUrl, () => Response.json(rotatedEnvelope))
    const rotated = new OnlineUpdateService({ ...f.options, source: rotatedSource })
    services.push(rotated)
    expect(rotated.state().phase).toBe('idle')
    expect((await rotated.check()).phase).toBe('idle')
  })
})

describe('legacy frontend cache background cleanup', () => {
  const hashA = 'a'.repeat(64)
  const tempRelease = `.${'b'.repeat(64)}-12345678-1234-4123-8123-123456789abc.tmp`
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  it('removes a complete legacy frontend tree and partial staging dir while preserving catalog.json, installer.json and installers/', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    roots.push(root)
    const updatesDir = path.join(root, 'online-updates')
    const frontendDir = path.join(updatesDir, 'frontend')
    const releaseAssets = path.join(frontendDir, 'releases', hashA, 'client', 'assets')
    const partialDir = path.join(frontendDir, 'releases', tempRelease, 'client')
    const installersDir = path.join(updatesDir, 'installers')
    await mkdir(releaseAssets, { recursive: true })
    await mkdir(partialDir, { recursive: true })
    await mkdir(installersDir, { recursive: true })

    await writeFile(path.join(updatesDir, 'catalog.json'), '{"keep":"catalog"}')
    await writeFile(path.join(updatesDir, 'installer.json'), '{"keep":"installer"}')
    await writeFile(path.join(installersDir, `${hashA}.exe`), 'MZ-keep')
    await writeFile(path.join(frontendDir, 'selection.json'), '{}')
    await writeFile(path.join(frontendDir, '.selection.json-12345678-1234-4123-8123-123456789abc.tmp'), '{}')
    await writeFile(path.join(frontendDir, 'selection.json.corrupt-1700000000000-abcdef01.bak'), '{}')
    await writeFile(path.join(frontendDir, 'releases', hashA, 'proof.json'), '{}')
    await writeFile(path.join(frontendDir, 'releases', hashA, 'bundle.json'), '{}')
    await writeFile(path.join(frontendDir, 'releases', hashA, 'client', 'index.html'), '<html/>')
    await writeFile(path.join(releaseAssets, 'app.js'), 'console.log(1)')
    await writeFile(path.join(releaseAssets, 'app.css'), 'body{}')
    await writeFile(path.join(partialDir, 'index.html'), '<html/>')

    const result = await cleanupLegacyFrontendUpdates(root)
    expect(result).toMatchObject({ removedRoot: true, skipped: 0, budgetExceeded: false, aborted: false, anchorFailed: false })
    expect(result.removedFiles).toBe(9)
    expect(await readdir(updatesDir)).toEqual(['catalog.json', 'installer.json', 'installers'])
    expect(await readFile(path.join(updatesDir, 'catalog.json'), 'utf8')).toBe('{"keep":"catalog"}')
    expect(await readFile(path.join(updatesDir, 'installer.json'), 'utf8')).toBe('{"keep":"installer"}')
    expect(await readFile(path.join(installersDir, `${hashA}.exe`), 'utf8')).toBe('MZ-keep')
  })

  it('preserves unknown files, nested dirs under assets, >180-char asset names, and hardlinks without touching external targets', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    const outside = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-outside-'))
    roots.push(root, outside)
    const frontendDir = path.join(root, 'online-updates', 'frontend')
    const assetsDir = path.join(frontendDir, 'releases', hashA, 'client', 'assets')
    await mkdir(path.join(assetsDir, 'nested'), { recursive: true })
    await writeFile(path.join(frontendDir, 'selection.json'), '{}')
    await writeFile(path.join(frontendDir, 'user-note.txt'), 'keep-me')
    await writeFile(path.join(assetsDir, 'app.js'), 'delete-me')
    await writeFile(path.join(assetsDir, `${'a'.repeat(171)}.js`), 'too-long-keep')
    await writeFile(path.join(assetsDir, 'nested', 'sub.js'), 'nested-keep')
    const outsideFile = path.join(outside, 'sentinel.js')
    await writeFile(outsideFile, 'hardlink-target')
    await link(outsideFile, path.join(assetsDir, 'linked.js'))

    const result = await cleanupLegacyFrontendUpdates(root)
    expect(result.removedRoot).toBe(false)
    expect(result.removedFiles).toBe(2) // selection.json + app.js
    expect(result.skipped).toBeGreaterThanOrEqual(4)
    expect(await readFile(path.join(frontendDir, 'user-note.txt'), 'utf8')).toBe('keep-me')
    expect(await readFile(path.join(assetsDir, `${'a'.repeat(171)}.js`), 'utf8')).toBe('too-long-keep')
    expect(await readFile(path.join(assetsDir, 'nested', 'sub.js'), 'utf8')).toBe('nested-keep')
    expect(await readFile(outsideFile, 'utf8')).toBe('hardlink-target')
    expect(await readFile(path.join(assetsDir, 'linked.js'), 'utf8')).toBe('hardlink-target')
  })

  it('never follows symlinks or junctions at frontend/ or nested directories and keeps external sentinel intact', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    const outside = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-outside-'))
    roots.push(root, outside)
    await writeFile(path.join(outside, 'selection.json'), 'sentinel-selection')
    await writeFile(path.join(outside, 'app.js'), 'sentinel-js')

    await mkdir(path.join(root, 'online-updates'), { recursive: true })
    await symlink(outside, path.join(root, 'online-updates', 'frontend'), linkType)
    const first = await cleanupLegacyFrontendUpdates(root)
    expect(first.removedFiles).toBe(0)
    expect(await readFile(path.join(outside, 'selection.json'), 'utf8')).toBe('sentinel-selection')

    // Also test a junction nested inside client/assets.
    await rm(path.join(root, 'online-updates', 'frontend'), { force: true })
    const clientDir = path.join(root, 'online-updates', 'frontend', 'releases', hashA, 'client')
    await mkdir(clientDir, { recursive: true })
    await symlink(outside, path.join(clientDir, 'assets'), linkType)
    const second = await cleanupLegacyFrontendUpdates(root)
    expect(second.removedFiles).toBe(0)
    expect(second.skipped).toBeGreaterThanOrEqual(1)
    expect(await readFile(path.join(outside, 'app.js'), 'utf8')).toBe('sentinel-js')
  })

  it('aborts cleanup without touching external sentinel if an ancestor directory is swapped mid-walk before delete', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    const outside = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-outside-'))
    const moved = path.join(root, 'moved-frontend')
    roots.push(root, outside)
    const frontendDir = path.join(root, 'online-updates', 'frontend')
    await mkdir(frontendDir, { recursive: true })
    await writeFile(path.join(frontendDir, 'selection.json'), '{}')
    await writeFile(path.join(outside, 'selection.json'), 'external-sentinel')

    let swapped = false
    const result = await cleanupLegacyFrontendUpdates(root, {
      onBeforeDelete: async () => {
        if (swapped) return
        swapped = true
        await rename(frontendDir, moved)
        await symlink(outside, frontendDir, linkType)
      },
    })
    expect(result.anchorFailed).toBe(true)
    expect(result.removedFiles).toBe(0)
    expect(await readFile(path.join(outside, 'selection.json'), 'utf8')).toBe('external-sentinel')
    expect(await readFile(path.join(moved, 'selection.json'), 'utf8')).toBe('{}')
  })

  it('stops enumerating directories once entry budget is exhausted and aborts delete if cancelled or timed out during validation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    roots.push(root)
    const frontendDir = path.join(root, 'online-updates', 'frontend')
    const assetsDir = path.join(frontendDir, 'releases', hashA, 'client', 'assets')
    await mkdir(assetsDir, { recursive: true })
    await writeFile(path.join(frontendDir, 'a-unknown.txt'), '1')
    await writeFile(path.join(frontendDir, 'b-unknown.txt'), '2')
    await writeFile(path.join(frontendDir, 'selection.json'), '{}')
    await writeFile(path.join(assetsDir, 'app.js'), 'keep')

    let openedDirs = 0
    let readCalls = 0
    let closedDirs = 0
    const trackedOpenDir = async (target: string) => {
      openedDirs += 1
      const real = await opendir(target)
      const collected: string[] = []
      for await (const item of real) collected.push(item.name)
      // Deterministic lexical order so maxEntries: 2 hits the two unknown files first on every OS/FS.
      collected.sort()
      let index = 0
      return {
        read: async () => {
          readCalls += 1
          const name = collected[index++]
          return name === undefined ? null : { name }
        },
        close: async () => { closedDirs += 1 },
      }
    }
    const budgeted = await cleanupLegacyFrontendUpdates(root, { maxEntries: 2, openDir: trackedOpenDir })
    expect(budgeted.budgetExceeded).toBe(true)
    expect(budgeted.removedFiles).toBe(0)
    // Budget exhausted after 2 reads: no further dir.read() calls, no nested dirs opened, handle closed cleanly.
    expect(openedDirs).toBe(1)
    expect(readCalls).toBe(2)
    expect(closedDirs).toBe(1)
    expect(await readFile(path.join(assetsDir, 'app.js'), 'utf8')).toBe('keep')

    // Abort triggered AFTER final async verification right before unlink must prevent file deletion.
    const abortFile = new AbortController()
    const abortedFile = await cleanupLegacyFrontendUpdates(root, {
      signal: abortFile.signal,
      onAfterVerify: (_target, kind) => { if (kind === 'file') abortFile.abort() },
    })
    expect(abortedFile.aborted).toBe(true)
    expect(abortedFile.removedFiles).toBe(0)
    expect(await readFile(path.join(frontendDir, 'selection.json'), 'utf8')).toBe('{}')
    expect(await readFile(path.join(assetsDir, 'app.js'), 'utf8')).toBe('keep')

    // Time budget expiring AFTER final async verification right before rmdir must prevent directory removal.
    const emptyRoot = await mkdtemp(path.join(tmpdir(), 'fy1sync-online-tests-cleanup-'))
    roots.push(emptyRoot)
    const emptyAssets = path.join(emptyRoot, 'online-updates', 'frontend', 'releases', hashA, 'client', 'assets')
    await mkdir(emptyAssets, { recursive: true })
    let clock = 1000
    const timedOutDir = await cleanupLegacyFrontendUpdates(emptyRoot, {
      timeBudgetMs: 10,
      now: () => clock,
      onAfterVerify: (_target, kind) => { if (kind === 'dir') clock += 50 },
    })
    expect(timedOutDir.budgetExceeded).toBe(true)
    expect(timedOutDir.removedDirs).toBe(0)
    expect(await readdir(emptyAssets)).toEqual([])
  })
})

describe('incremental core updates, v2 dual-archive isolation, and automatic fallback', () => {
  async function createCoreFixture(overrides: Partial<OnlineUpdateServiceOptions> = {}) {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), 'fy1sync-online-tests-'))
    roots.push(root)
    const userDataDir = path.join(root, 'userData')
    const installDir = path.join(root, 'install')
    const stage = path.join(root, 'stage')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(path.join(installDir, 'resources', 'core', 'a'), { recursive: true })
    await mkdir(stage, { recursive: true })
    await writeFile(path.join(installDir, 'Fy1Sync.exe'), 'MZ-app')
    await writeFile(path.join(installDir, 'Uninstall Fy1Sync.exe'), 'MZ-uninst')

    const makeAsar = async (ver: string) => {
      const dir = path.join(stage, `asar-${ver}-${Math.random().toString(36).slice(2)}`)
      await mkdir(path.join(dir, 'electron'), { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fy1sync', version: ver, main: 'electron/main.cjs' }))
      await writeFile(path.join(dir, 'electron', 'main.cjs'), `module.exports = { version: ${JSON.stringify(ver)} }\n`)
      const out = path.join(stage, `app-${ver}-${Math.random().toString(36).slice(2)}.asar`)
      await createPackage(dir, out)
      return readFile(out)
    }

    const slotAAsar = await makeAsar('0.9.0')
    const slotARuntime = Buffer.from('// runtime 0.9.0\n')
    await writeFile(path.join(coreSlotDir(installDir, 'a'), 'app.asar'), slotAAsar)
    await writeFile(path.join(coreSlotDir(installDir, 'a'), 'network-runtime.cjs'), slotARuntime)
    await writeFile(coreStatePath(installDir), JSON.stringify({
      schemaVersion: 1,
      phase: 'committed',
      activeSlot: 'a',
      version: '0.9.0',
      asarSha256: createHash('sha256').update(slotAAsar).digest('hex'),
      asarBytes: slotAAsar.length,
      networkRuntimeSha256: createHash('sha256').update(slotARuntime).digest('hex'),
      networkRuntimeBytes: slotARuntime.length,
    }))

    const targetAsar = await makeAsar('0.9.1')
    const targetRuntime = Buffer.from('// runtime 0.9.1\n')
    const packedCore = packCoreContainer({ asarBytes: targetAsar, networkRuntimeBytes: targetRuntime })
    const installer = Buffer.alloc(120_000, 0x42)
    installer.write('MZ')
    const installerHash = createHash('sha256').update(installer).digest('hex')
    const runtimeFingerprint = 'f'.repeat(64)

    const keys = generateKeyPairSync('ed25519')
    const source: OnlineUpdateSource = {
      publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      mirrors: [
        { id: 'github', manifestUrl: 'https://updates.example.org/manifest.txt' },
        { id: 'gitcode', manifestUrl: 'https://mirror.example.org/manifest.txt' },
      ],
    }
    const signEnvelope = (wire: Record<string, unknown>): SignedUpdateCatalog => {
      const payload = Buffer.from(JSON.stringify(wire))
      return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
    }
    const appEntry: ApplicationUpdateEntry = {
      version: '0.9.1',
      platform: 'win32',
      arch: 'x64',
      sha256: installerHash,
      bytes: installer.length,
      notes: '## 更新内容\n\n- 增量更新测试版本',
      downloads: {
        github: { url: 'https://downloads.example.org/github/setup.exe', redirectOrigins: [] },
        gitcode: { url: 'https://downloads.example.org/gitcode/setup.exe', redirectOrigins: [] },
      },
    }
    const coreEntry: CoreUpdateEntry = {
      version: '0.9.1',
      platform: 'win32',
      arch: 'x64',
      runtimeFingerprint,
      sha256: packedCore.sha256,
      bytes: packedCore.bytes,
      asar: packedCore.asar,
      networkRuntime: packedCore.networkRuntime,
      downloads: {
        github: { url: 'https://downloads.example.org/github/core.bin', redirectOrigins: [] },
        gitcode: { url: 'https://downloads.example.org/gitcode/core.bin', redirectOrigins: [] },
      },
    }

    const replies = new Map<string, () => Response | Promise<Response>>()
    const serveV1 = (revision: number, app: ApplicationUpdateEntry | null = appEntry) => {
      const env = signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision, frontend: null, application: app })
      for (const mirror of source.mirrors) replies.set(mirror.manifestUrl, () => Response.json(env))
      return env
    }
    const serveV2 = (revision: number, app: ApplicationUpdateEntry | null = appEntry, core: CoreUpdateEntry | null = coreEntry) => {
      const env = signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 2, revision, application: app, core })
      for (const mirror of source.mirrors) {
        const v2Url = mirror.manifestUrl.replace(/\/manifest\.txt$/, '/manifest-v2.txt')
        replies.set(v2Url, () => Response.json(env))
      }
      return env
    }
    for (const dl of Object.values(appEntry.downloads)) replies.set(dl.url, () => new Response(new Uint8Array(installer)))
    for (const dl of Object.values(coreEntry.downloads)) replies.set(dl.url, () => new Response(new Uint8Array(packedCore.container)))

    const lockProvider = createMemoryLockProvider()
    const request = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const fn = replies.get(String(input))
      if (!fn) return new Response('Not Found', { status: 404 })
      return fn()
    })
    const options: OnlineUpdateServiceOptions = {
      userDataDir,
      installDir,
      source,
      currentAppVersion: '0.9.0',
      installSupported: true,
      coreSupported: true,
      currentRuntimeFingerprint: runtimeFingerprint,
      activeCoreSlot: 'a',
      lockProvider,
      requireNsisRegistry: false,
      request,
      resolve: async () => ['93.184.216.34'],
      now: () => 1_795_000_000_000,
      ...overrides,
    }
    const createService = (extra: Partial<OnlineUpdateServiceOptions> = {}) => {
      const svc = new OnlineUpdateService({ ...options, ...extra })
      services.push(svc)
      return svc
    }
    return {
      root, userDataDir, installDir, source, appEntry, coreEntry, packedCore, installer,
      runtimeFingerprint, lockProvider, replies, request, signEnvelope, serveV1, serveV2, createService,
    }
  }

  it('downloads, unpacks, and switches an incremental core update without overwriting v1 catalog.json', async () => {
    const f = await createCoreFixture()
    f.serveV1(1)
    f.serveV2(1)
    const service = f.createService()

    const checked = await service.check()
    expect(checked.phase).toBe('idle')
    expect(checked.application).toMatchObject({ phase: 'available', mode: 'core', version: '0.9.1', totalBytes: f.packedCore.bytes, fallbackReason: null })
    // v2 persists strictly in catalog-v2.json, leaving catalog.json untouched for downgrade safety
    expect(readVerifiedUpdateArchive(f.userDataDir, f.source)).toBeNull()
    expect(readVerifiedUpdateArchiveV2(f.userDataDir, f.source)?.latest.catalog.schemaVersion).toBe(2)

    const downloaded = await service.download()
    expect(downloaded.phase).toBe('idle')
    expect(downloaded.application).toMatchObject({ phase: 'ready', mode: 'core', version: '0.9.1' })
    expect(service.applyMode()).toBe('core')

    // Occupied inactive slot B rejects cleanly without locking the version
    const busyLease = acquireSlotLease(f.installDir, 'b', 'other-window', f.lockProvider)
    const busyOutcome = await service.prepareAndSwitchCoreSlot()
    expect(busyOutcome).toMatchObject({ ok: false, busy: true, fallbackToFull: false })
    busyLease.release()

    // Once free, switching writes slot B and transitions state.json to verifying
    const switched = await service.prepareAndSwitchCoreSlot()
    expect(switched).toMatchObject({ ok: true, targetSlot: 'b', version: '0.9.1' })
    expect(readCoreSlotStateSync(f.installDir)).toMatchObject({ phase: 'verifying', activeSlot: 'b', previousSlot: 'a', targetVersion: '0.9.1' })
  })

  it('falls back to v1 ONLY on 404 before v2 verification, promotes equal-revision v1->v2, and refuses v2->v1 downgrade', async () => {
    const f = await createCoreFixture()
    f.serveV1(2)
    // manifest-v2.txt returns 404 initially -> falls back cleanly to v1
    const service = f.createService()
    const v1State = await service.check()
    expect(v1State.phase).toBe('idle')
    expect(v1State.application).toMatchObject({ phase: 'available', mode: 'full', version: '0.9.1' })
    expect(readVerifiedUpdateArchive(f.userDataDir, f.source)?.latest.catalog.revision).toBe(2)

    // Equal-revision v1 -> v2 promotion succeeds when application projection matches
    f.serveV2(2)
    const promoted = await service.check()
    expect(promoted.phase).toBe('idle')
    expect(promoted.application).toMatchObject({ phase: 'available', mode: 'core', version: '0.9.1' })

    // Once v2 has been verified, a 404 on manifest-v2.txt MUST NOT silently downgrade back to v1
    for (const mirror of f.source.mirrors) {
      f.replies.delete(mirror.manifestUrl.replace(/\/manifest\.txt$/, '/manifest-v2.txt'))
    }
    const deniedDowngrade = await service.check()
    expect(deniedDowngrade.phase).toBe('error')
  })

  it('auto-falls back inline from core to full NSIS on 404 or corrupt core.bin, but never on network error or cancel', async () => {
    const f = await createCoreFixture()
    f.serveV2(1)
    // Simulate mirror missing core.bin (HTTP 404) while setup.exe is available
    f.replies.set(f.coreEntry.downloads.gitcode!.url, () => new Response('Not Found', { status: 404 }))
    const service = f.createService()
    await service.check()

    const transitions: Array<{ phase: string; mode: string }> = []
    service.subscribe(s => transitions.push({ phase: s.application.phase, mode: s.application.mode }))
    const outcome = await service.download()
    expect(outcome.phase).toBe('idle')
    expect(outcome.application).toMatchObject({ phase: 'ready', mode: 'full', version: '0.9.1', totalBytes: f.installer.length })
    expect(outcome.application.fallbackReason).toContain('自动切换为完整安装包')
    expect(transitions.some(t => t.phase === 'downloading' && t.mode === 'core')).toBe(true)
    expect(transitions.some(t => t.phase === 'downloading' && t.mode === 'full')).toBe(true)

    // Network/transport failure (TypeError) must NOT auto-fallback to full NSIS
    const fNet = await createCoreFixture()
    fNet.serveV2(1)
    fNet.replies.set(fNet.coreEntry.downloads.gitcode!.url, () => { throw new TypeError('network down') })
    const netService = fNet.createService()
    await netService.check()
    const netOutcome = await netService.download()
    expect(netOutcome.phase).toBe('error')
    expect(netOutcome.application.mode).toBe('core')
    expect(fNet.request.mock.calls.some(([u]) => String(u).endsWith('setup.exe'))).toBe(false)
  })

  it('falls back to full installer on runtimeFingerprint mismatch, rollback lock, and cross-profile withdrawal watermark', async () => {
    // 1. Fingerprint mismatch
    const f = await createCoreFixture({ currentRuntimeFingerprint: '0'.repeat(64) })
    f.serveV2(1)
    const fpService = f.createService({ currentRuntimeFingerprint: '0'.repeat(64) })
    const fpChecked = await fpService.check()
    expect(fpChecked.application).toMatchObject({ phase: 'available', mode: 'full', version: '0.9.1' })
    expect(fpChecked.application.fallbackReason).toContain('运行环境')

    // 2. Rollback lock in failed-versions.json surfaces one-time notice and selects full mode
    const fRb = await createCoreFixture()
    fRb.serveV2(1)
    recordFailedCoreVersionSync(fRb.installDir, {
      version: '0.9.1',
      coreSha256: fRb.coreEntry.sha256,
      txId: '11111111-1111-4111-8111-111111111111',
      status: 'rolled-back',
      reason: 'previous-attempt-crashed',
      recordedAt: 1000,
    })
    const rbService = fRb.createService()
    expect(rbService.state().message).toContain('自动回退')
    const rbChecked = await rbService.check()
    expect(rbChecked.application).toMatchObject({ phase: 'available', mode: 'full', version: '0.9.1' })

    // 3. Cross-profile install-scoped higher-revision withdrawal watermark revokes core eligibility before switch
    const fWm = await createCoreFixture()
    fWm.serveV2(1)
    const wmService = fWm.createService()
    await wmService.check()
    await wmService.download()
    expect(wmService.applyMode()).toBe('core')
    const v1Withdrawal = fWm.signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 2, frontend: null, application: null })
    writeInstallCatalogWatermarkSync(fWm.installDir, fWm.source, { latestV1: v1Withdrawal }, fWm.lockProvider)
    const switchResult = await wmService.prepareAndSwitchCoreSlot()
    expect(switchResult.ok).toBe(false)
    expect(readCoreSlotStateSync(fWm.installDir)?.phase).toBe('committed')
  })

  it('isolates v2 installer proof in installer-v2.json, preserves ready fallback installer across restarts, and closes in-flight/before-quit races', async () => {
    // 1. Auto-fallback full installer from v2 writes installer-v2.json (never installer.json) and stays ready across restart
    const f = await createCoreFixture()
    f.serveV2(1)
    f.replies.set(f.coreEntry.downloads.gitcode!.url, () => new Response('Not Found', { status: 404 }))
    const svc1 = f.createService()
    await svc1.check()
    const downloaded = await svc1.download()
    expect(downloaded.application).toMatchObject({ phase: 'ready', mode: 'full', version: '0.9.1' })
    expect(fs.existsSync(path.join(f.userDataDir, 'online-updates', 'installer-v2.json'))).toBe(true)
    expect(fs.existsSync(path.join(f.userDataDir, 'online-updates', 'installer.json'))).toBe(false)

    // Simulate app restart (new service instance with fresh empty sessionFailedCores)
    const svc2 = f.createService()
    await vi.waitFor(() => {
      expect(svc2.state().application).toMatchObject({ phase: 'ready', mode: 'full', version: '0.9.1' })
    })
    const verifiedPath = await svc2.installerPath()
    expect(svc2.verifyInstallerStillAuthorizedSync(verifiedPath)).toBe(true)

    // Even after dispose() during shutdown, a withdrawal arriving in catalog-watermark.json aborts installer launch
    svc2.dispose()
    expect(svc2.verifyInstallerStillAuthorizedSync(verifiedPath)).toBe(true)
    const withdrawalV2 = f.signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 2, revision: 2, application: null, core: null })
    writeInstallCatalogWatermarkSync(f.installDir, f.source, { latestV2: withdrawalV2 }, f.lockProvider)
    expect(svc2.verifyInstallerStillAuthorizedSync(verifiedPath)).toBe(false)

    // 2. In-flight v2 trust established by another profile blocks v1 fallback acceptance
    const fRace = await createCoreFixture()
    const v1Rev1 = fRace.signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 1, frontend: null, application: fRace.appEntry })
    const v2Rev1 = fRace.signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 2, revision: 1, application: fRace.appEntry, core: fRace.coreEntry })
    fRace.replies.set(fRace.source.mirrors[0]!.manifestUrl, () => {
      // Simulate profile B establishing v2 trust in catalog-watermark.json while profile A's v1 fetch is in flight
      writeInstallCatalogWatermarkSync(fRace.installDir, fRace.source, { latestV2: v2Rev1 }, fRace.lockProvider)
      return new Response(JSON.stringify(v1Rev1), { status: 200 })
    })
    const raceSvc = fRace.createService()
    const raceOutcome = await raceSvc.check()
    expect(raceOutcome.phase).toBe('error')
    expect(readVerifiedUpdateArchive(fRace.userDataDir, fRace.source)).toBeNull()

    // 3. Corrupt catalog-watermark.json fails closed (never treated as missing)
    const fCorrupt = await createCoreFixture()
    fCorrupt.serveV2(1)
    await writeFile(path.join(fCorrupt.installDir, 'resources', 'core', 'catalog-watermark.json'), '{corrupt')
    const corruptSvc = fCorrupt.createService()
    expect(corruptSvc.state().application.phase).toBe('error')
    const corruptCheck = await corruptSvc.check()
    expect(corruptCheck.phase).toBe('error')
  })
})
