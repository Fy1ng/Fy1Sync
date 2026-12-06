import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import toolsLock from '../packaging/tools-lock.json'
import { DEFAULT_MEDIA_NETWORK, type MediaNetworkOptions } from '../server/mediaNetworkOptions'
import { NetworkPolicy } from '../server/networkPolicy'
import { DesktopTools } from './toolsService'
import { toolFilename, ytdlpReleaseAsset } from './toolPlatform'
import { ManagedYtdlp, type ToolUpdaterService, type ToolUpdateState } from './toolUpdater'
import { toolVersion } from './toolVersions'

const defaultToolVersion = async (file: string, ytdlp?: boolean) => {
  const base = path.basename(file).toLowerCase()
  if (ytdlp || base.includes('yt-dlp')) return toolsLock.ytdlpVersion
  if (base.includes('ffprobe')) return 'n9.1-ffprobe'
  return 'n9.1-fy1sync.1'
}

vi.mock('./toolVersions', () => ({
  toolVersion: vi.fn((file: string, ytdlp?: boolean) => defaultToolVersion(file, ytdlp)),
}))

const roots: string[] = []
afterEach(async () => {
  vi.mocked(toolVersion).mockReset().mockImplementation((file: string, ytdlp?: boolean) => defaultToolVersion(file, ytdlp))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function createBundledDir(root: string): Promise<string> {
  const bundledDir = path.join(root, 'bundled')
  const ffmpegDir = path.join(bundledDir, 'ffmpeg')
  const pluginDir = path.join(bundledDir, 'provider', 'plugin')
  const serverBuildDir = path.join(bundledDir, 'provider', 'server', 'build')
  await Promise.all([
    mkdir(ffmpegDir, { recursive: true }),
    mkdir(pluginDir, { recursive: true }),
    mkdir(serverBuildDir, { recursive: true }),
  ])
  await Promise.all([
    writeFile(path.join(ffmpegDir, toolFilename('ffmpeg')), 'ffmpeg-fixture', { mode: 0o700 }),
    writeFile(path.join(ffmpegDir, toolFilename('ffprobe')), 'ffprobe-fixture', { mode: 0o700 }),
    writeFile(path.join(bundledDir, toolFilename('yt-dlp')), 'ytdlp-fixture', { mode: 0o700 }),
    writeFile(path.join(serverBuildDir, 'generate_once.js'), '// provider fixture\n'),
  ])
  return bundledDir
}

describe('DesktopTools service', () => {
  it('reports bundled tools, provider version, bundled yt-dlp baseline and sanitized custom proxy egress', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-service-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    let media: MediaNetworkOptions = {
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'custom',
      proxyUrl: 'socks5://alice:PRIVATE_PASS@127.0.0.1:1080',
      fallbackDirect: false,
    }
    const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => media)
    const updater = new ManagedYtdlp(root, {
      baselineVersion: toolsLock.ytdlpVersion,
      network: () => policy.mediaContext('youtube'),
    })
    const tools = new DesktopTools({}, { bundledDir, managedYtdlp: () => updater.activePath() }, updater, {})

    const status = await tools.status()
    expect(status.tools).toEqual([
      { name: 'ffmpeg', source: 'bundled', version: 'n9.1-fy1sync.1', available: true },
      { name: 'ffprobe', source: 'bundled', version: 'n9.1-ffprobe', available: true },
      { name: 'yt-dlp', source: 'bundled', version: toolsLock.ytdlpVersion, available: true },
    ])
    expect(status.provider).toEqual({ available: true, source: 'bundled', version: toolsLock.providerVersion })
    expect(status.bundledAvailable).toBe(true)
    expect(status.bundledYtdlpVersion).toBe(toolsLock.ytdlpVersion)
    expect(status.externalYtdlp).toBe(false)
    expect(status.updateEgress).toMatchObject({
      mode: 'custom',
      protocol: 'socks5',
      fallbackDirect: false,
      label: '自定义 SOCKS5 代理',
    })
    expect(JSON.stringify(status)).not.toMatch(/alice|PRIVATE_PASS|127\.0\.0\.1|1080/)

    // Switching to system proxy updates egress cleanly on the next status read.
    media = { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: '' }
    const directStatus = await tools.status()
    expect(directStatus.updateEgress).toMatchObject({
      mode: 'platform',
      protocol: 'direct',
      label: '直接连接（未检测到系统代理）',
    })
  })

  it('tracks managed updates, rollback and external yt-dlp override without hiding provider status', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-service-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    const asset = ytdlpReleaseAsset()!
    let version = '2026.12.01'
    let bytes = Buffer.from('managed-yt-dlp-v1')
    const transport = vi.fn(async (url: string) => {
      const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${version}/`
      if (url.endsWith('/releases/latest')) {
        return Response.json({
          tag_name: version,
          draft: false,
          prerelease: false,
          assets: [
            { name: asset, browser_download_url: base + asset, size: bytes.length },
            { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
          ],
        })
      }
      if (url === base + 'SHA2-256SUMS') {
        return new Response(`${createHash('sha256').update(bytes).digest('hex')}  ${asset}\n`)
      }
      if (url === base + asset) return new Response(bytes)
      throw new Error('unexpected URL')
    })
    const policy = new NetworkPolicy(async () => 'PROXY 127.0.0.1:7890', () => 'direct')
    const updater = new ManagedYtdlp(root, {
      baselineVersion: '2026.11.23',
      network: () => policy.mediaContext('youtube'),
      transport,
      verify: async () => version,
    })
    const tools = new DesktopTools({}, { bundledDir, managedYtdlp: () => updater.activePath() }, updater, {})

    const afterFirst = await tools.update()
    expect(afterFirst.update.phase).toBe('ready')
    expect(afterFirst.update.activeVersion).toBe('2026.12.01')
    expect(afterFirst.tools.find(item => item.name === 'yt-dlp')?.source).toBe('managed')
    expect(afterFirst.updateEgress).toMatchObject({ mode: 'platform', protocol: 'http', label: '系统 HTTP 代理' })

    version = '2026.12.05'
    bytes = Buffer.from('managed-yt-dlp-v2')
    const afterSecond = await tools.update()
    expect(afterSecond.update.activeVersion).toBe('2026.12.05')
    expect(afterSecond.update.previousVersion).toBe('2026.12.01')

    const restoredPrevious = await tools.restore('previous')
    expect(restoredPrevious.update.phase).toBe('restored')
    expect(restoredPrevious.update.activeVersion).toBe('2026.12.01')
    expect(restoredPrevious.tools.find(item => item.name === 'yt-dlp')?.source).toBe('managed')

    const restoredBundled = await tools.restore('bundled')
    expect(restoredBundled.update.phase).toBe('restored')
    expect(restoredBundled.update.activeVersion).toBeUndefined()
    expect(restoredBundled.update.previousVersion).toBe('2026.12.01')
    expect(restoredBundled.tools.find(item => item.name === 'yt-dlp')?.source).toBe('bundled')

    // External yt-dlp override preserves the ready-override message and reports external source.
    const externalBinary = path.join(root, toolFilename('yt-dlp'))
    await writeFile(externalBinary, 'external-yt-dlp', { mode: 0o700 })
    const externalTools = new DesktopTools(
      { ytdlpPath: externalBinary },
      { bundledDir, managedYtdlp: () => updater.activePath() },
      {
        state: () => ({ phase: 'ready', downloadedBytes: 10, totalBytes: 10, message: '已更新至 2026.12.05' }),
        update: async () => ({ phase: 'ready', downloadedBytes: 10, totalBytes: 10, message: '已更新至 2026.12.05' }),
        cancel: async () => ({ phase: 'idle', downloadedBytes: 0, totalBytes: 0, message: '' }),
        restore: async () => ({ phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: '' }),
      } satisfies ToolUpdaterService,
      {},
    )
    const externalStatus = await externalTools.status()
    expect(externalStatus.externalYtdlp).toBe(true)
    expect(externalStatus.tools.find(item => item.name === 'yt-dlp')?.source).toBe('external')
    expect(externalStatus.update.message).toBe('更新已下载，当前仍使用自定义 yt-dlp')
  }, 15_000)

  it('degrades gracefully when egress inspection fails without breaking tool status', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-service-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    const baseState: ToolUpdateState = { phase: 'idle', downloadedBytes: 0, totalBytes: 0, message: '' }
    const updater: ToolUpdaterService = {
      state: () => ({ ...baseState }),
      update: async () => ({ ...baseState }),
      cancel: async () => ({ ...baseState }),
      restore: async () => ({ ...baseState }),
      egress: async () => { throw new Error('proxy lookup crashed http://secret:pw@127.0.0.1:7890') },
    }
    const tools = new DesktopTools({}, { bundledDir }, updater, {})
    const status = await tools.status()
    expect(status.tools.every(item => item.available)).toBe(true)
    expect(status.updateEgress).toMatchObject({
      protocol: 'unavailable',
      problem: 'proxy-resolution-failed',
      label: '无法读取系统代理',
    })
    expect(JSON.stringify(status)).not.toMatch(/secret|pw|7890/)
  })

  it('refuses restore(bundled) when no bundled or fallback yt-dlp exists and snapshots update state after slow egress', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-service-')); roots.push(root)
    let phase: ToolUpdateState['phase'] = 'downloading'
    let releaseEgress!: () => void
    const egressStarted = new Promise<void>(resolve => {
      releaseEgress = resolve
    })
    let finishEgress!: () => void
    const egressGate = new Promise<void>(resolve => { finishEgress = resolve })
    const restore = vi.fn(async (): Promise<ToolUpdateState> => ({ phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: 'restored' }))
    const updater: ToolUpdaterService = {
      state: () => ({ phase, downloadedBytes: 0, totalBytes: 0, activeVersion: '2026.12.01', message: phase }),
      update: async () => ({ phase: 'ready', downloadedBytes: 0, totalBytes: 0, activeVersion: '2026.12.01', message: 'ready' }),
      cancel: async () => ({ phase: 'cancelled', downloadedBytes: 0, totalBytes: 0, activeVersion: '2026.12.01', message: 'cancelled' }),
      restore,
      egress: async () => {
        releaseEgress()
        await egressGate
        return { mode: 'system', protocol: 'direct', fallbackDirect: false, label: '直接连接' }
      },
    }
    // No bundledDir and empty PATH on Linux -> no baseline yt-dlp available (avoids macOS Homebrew search paths).
    const tools = new DesktopTools({}, { platform: 'linux' }, updater, { PATH: '' })
    const statusPromise = tools.status()
    await egressStarted
    phase = 'ready'
    finishEgress()
    const status = await statusPromise
    expect(status.update.phase).toBe('ready')
    expect(status.bundledAvailable).toBe(false)
    expect(status.canRestoreBundled).toBe(false)

    const restoreAttempt = await tools.restore('bundled')
    expect(restore).not.toHaveBeenCalled()
    expect(restoreAttempt.update.phase).toBe('error')
    expect(restoreAttempt.update.message).toContain('没有可用的内置 yt-dlp')

    // Subsequent status() reads keep the missing-bundled error visible across panel reopens until cleared by a new action.
    const reopenedStatus = await tools.status()
    expect(reopenedStatus.update.phase).toBe('error')
    expect(reopenedStatus.update.message).toContain('没有可用的内置 yt-dlp')

    const afterUpdate = await tools.update()
    expect(afterUpdate.update.phase).toBe('ready')
  })

  it('rejects a non-empty but unrunnable bundled yt-dlp binary and keeps the working managed version active', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-corrupt-bundled-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    const corruptBundledBinaryPath = path.join(bundledDir, toolFilename('yt-dlp'))
    await writeFile(corruptBundledBinaryPath, 'corrupted-non-empty-executable', { mode: 0o700 })
    // Resolve symlinks (e.g. macOS /var -> /private/var) to match locateTool's realpath output.
    const corruptBundledBinary = await realpath(corruptBundledBinaryPath)

    let bundledBroken = true
    vi.mocked(toolVersion).mockImplementation(async (file: string, ytdlp?: boolean) => {
      if (bundledBroken && path.resolve(file) === path.resolve(corruptBundledBinary)) {
        throw new Error('spawn ENOEXEC')
      }
      return defaultToolVersion(file, ytdlp)
    })

    const restore = vi.fn(async (): Promise<ToolUpdateState> => ({ phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: 'restored' }))
    const updater: ToolUpdaterService = {
      state: () => ({ phase: 'ready', downloadedBytes: 10, totalBytes: 10, activeVersion: '2026.12.01', message: '已更新至 2026.12.01' }),
      update: async () => ({ phase: 'ready', downloadedBytes: 10, totalBytes: 10, activeVersion: '2026.12.01', message: '已更新至 2026.12.01' }),
      cancel: async () => ({ phase: 'idle', downloadedBytes: 0, totalBytes: 0, message: '' }),
      restore,
    }
    const managedBinary = path.join(root, 'managed-yt-dlp.exe')
    await writeFile(managedBinary, 'working-managed-yt-dlp', { mode: 0o700 })
    const tools = new DesktopTools({}, { bundledDir, managedYtdlp: async () => managedBinary }, updater, {})

    const initial = await tools.status()
    expect(initial.bundledAvailable).toBe(false)
    expect(initial.canRestoreBundled).toBe(false)
    expect(initial.bundledYtdlpVersion).toBeUndefined()

    const refused = await tools.restore('bundled')
    expect(restore).not.toHaveBeenCalled()
    expect(refused.update.phase).toBe('error')
    expect(refused.update.message).toContain('没有可用的内置 yt-dlp')

    // Error persists across follow-up status() queries while bundled remains broken.
    const nextPoll = await tools.status()
    expect(nextPoll.update.phase).toBe('error')

    // Once bundled binary becomes runnable again, restore('bundled') succeeds and clears the synthetic error.
    bundledBroken = false
    const repaired = await tools.restore('bundled')
    expect(restore).toHaveBeenCalledWith('bundled')
    expect(repaired.canRestoreBundled).toBe(true)
    expect(repaired.bundledAvailable).toBe(true)
    expect(repaired.update.phase).toBe('ready')

    // Even when file size and mtime remain identical after an earlier successful status() check,
    // explicit restore('bundled') runs a fresh verification and refuses if execution is now denied.
    restore.mockClear()
    bundledBroken = true
    const deniedAfterSuccess = await tools.restore('bundled')
    expect(restore).not.toHaveBeenCalled()
    expect(deniedAfterSuccess.canRestoreBundled).toBe(false)
    expect(deniedAfterSuccess.update.phase).toBe('error')
  })

  it('never lets a stale failing restore(bundled) check overwrite a concurrent update that completes meanwhile', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-stale-restore-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    const bundledBinary = await realpath(path.join(bundledDir, toolFilename('yt-dlp')))
    let startedCheck!: () => void
    const checkStarted = new Promise<void>(resolve => { startedCheck = resolve })
    let finishCheck!: () => void
    const checkGate = new Promise<void>(resolve => { finishCheck = resolve })
    let checkCalls = 0
    vi.mocked(toolVersion).mockImplementation(async (file: string, ytdlp?: boolean) => {
      if (path.resolve(file) === path.resolve(bundledBinary)) {
        checkCalls++
        if (checkCalls === 1) {
          startedCheck()
          await checkGate
        }
        throw new Error('spawn EACCES')
      }
      return defaultToolVersion(file, ytdlp)
    })

    let currentState: ToolUpdateState = { phase: 'idle', downloadedBytes: 0, totalBytes: 0, message: 'idle' }
    const restore = vi.fn(async (): Promise<ToolUpdateState> => currentState)
    const updater: ToolUpdaterService = {
      state: () => ({ ...currentState }),
      update: async () => {
        currentState = { phase: 'ready', downloadedBytes: 100, totalBytes: 100, activeVersion: '2026.12.09', message: '已更新至 2026.12.09' }
        return { ...currentState }
      },
      cancel: async () => ({ ...currentState }),
      restore,
    }
    const tools = new DesktopTools({}, { bundledDir }, updater, {})

    const staleRestorePromise = tools.restore('bundled')
    await checkStarted

    // Concurrent update starts AND completes while the stale restore check is still awaiting.
    const updateStatus = await tools.update()
    expect(updateStatus.update.phase).toBe('ready')
    expect(updateStatus.update.activeVersion).toBe('2026.12.09')

    finishCheck()
    const staleRestoreResult = await staleRestorePromise
    expect(restore).not.toHaveBeenCalled()
    expect(staleRestoreResult.update.phase).toBe('ready')
    expect(staleRestoreResult.update.activeVersion).toBe('2026.12.09')

    const followUp = await tools.status()
    expect(followUp.update.phase).toBe('ready')
    expect(followUp.update.activeVersion).toBe('2026.12.09')
  })

  it('skips a stale restore(bundled) whose check succeeds after direct updater state change, keeps newer restore errors across older status reads, and expires cached version failures', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-tools-races-')); roots.push(root)
    const bundledDir = await createBundledDir(root)
    const bundledBinary = await realpath(path.join(bundledDir, toolFilename('yt-dlp')))

    // Case 1: Updater state mutates directly (e.g. activePath fallback without bumping actionEpoch) while restore check is awaiting success.
    let startedSuccessCheck!: () => void
    const successCheckStarted = new Promise<void>(resolve => { startedSuccessCheck = resolve })
    let releaseSuccessCheck!: () => void
    const successCheckGate = new Promise<void>(resolve => { releaseSuccessCheck = resolve })
    let blockFirstVerify = true
    vi.mocked(toolVersion).mockImplementation(async (file: string, ytdlp?: boolean) => {
      if (blockFirstVerify && path.resolve(file) === path.resolve(bundledBinary)) {
        blockFirstVerify = false
        startedSuccessCheck()
        await successCheckGate
        return '2026.11.23'
      }
      return defaultToolVersion(file, ytdlp)
    })

    let state: ToolUpdateState = { phase: 'ready', downloadedBytes: 10, totalBytes: 10, activeVersion: '2026.12.05', previousVersion: '2026.12.01', message: 'ready' }
    const restore = vi.fn(async (): Promise<ToolUpdateState> => ({ phase: 'restored', downloadedBytes: 0, totalBytes: 0, message: 'restored' }))
    let pauseFirstEgress = false
    let egressStartedResolve!: () => void
    const firstEgressStarted = new Promise<void>(resolve => { egressStartedResolve = resolve })
    let releaseFirstEgress!: () => void
    const firstEgressGate = new Promise<void>(resolve => { releaseFirstEgress = resolve })
    const updater: ToolUpdaterService = {
      state: () => ({ ...state }),
      update: async () => ({ ...state }),
      cancel: async () => ({ ...state }),
      restore,
      egress: async () => {
        if (pauseFirstEgress) {
          pauseFirstEgress = false
          egressStartedResolve()
          await firstEgressGate
        }
        return { mode: 'system', protocol: 'direct', fallbackDirect: false, label: '直接连接' }
      },
    }
    const tools = new DesktopTools({}, { bundledDir }, updater, {})
    const staleRestore = tools.restore('bundled')
    await successCheckStarted
    // Direct updater mutation without going through DesktopTools.update/restore.
    state = { phase: 'ready', downloadedBytes: 10, totalBytes: 10, activeVersion: '2026.12.01', message: '更新文件损坏，已回退上一版本' }
    releaseSuccessCheck()
    const staleResult = await staleRestore
    expect(restore).not.toHaveBeenCalled()
    expect(staleResult.update.activeVersion).toBe('2026.12.01')

    // Case 2: Earlier status() computed canRestoreBundled=true before pausing on egress; newer restore('bundled') failure must NOT be cleared by it.
    pauseFirstEgress = true
    const slowOlderStatus = tools.status()
    await firstEgressStarted

    let bundledDenied = true
    vi.mocked(toolVersion).mockImplementation(async (file: string, ytdlp?: boolean) => {
      if (bundledDenied && path.resolve(file) === path.resolve(bundledBinary)) throw new Error('spawn EACCES')
      return defaultToolVersion(file, ytdlp)
    })
    const failedRestore = await tools.restore('bundled')
    expect(failedRestore.update.phase).toBe('error')

    releaseFirstEgress()
    const olderSettled = await slowOlderStatus
    expect(olderSettled.update.phase).toBe('error')
    const afterOlderStatus = await tools.status()
    expect(afterOlderStatus.update.phase).toBe('error')

    // Case 3: Permissions recover with identical file size/mtime; after the short failure cache TTL, status() recovers automatically.
    bundledDenied = false
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000)
    try {
      const recovered = await tools.status()
      expect(recovered.canRestoreBundled).toBe(true)
      expect(recovered.bundledAvailable).toBe(true)
      expect(recovered.update.phase).toBe('ready')
    } finally {
      nowSpy.mockRestore()
    }
  })
})
