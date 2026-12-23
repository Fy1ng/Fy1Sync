import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginManager, resolveBundledPluginsDir, type PluginWorkerProcessLike } from './pluginManager'
import { createPluginHandlers } from './pluginHandlers'
import { PrivateJsonStore } from '../privateJsonStore'
import type { DouyuPluginBridge } from './douyuBridge'

const tempDirs: string[] = []

function makeTempDir(prefix = 'fy1-pm-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  vi.useRealTimers()
})

class FakeWorker implements PluginWorkerProcessLike {
  readonly messageListeners: Array<(msg: unknown) => void> = []
  readonly exitListeners: Array<(code: number) => void> = []
  readonly received: unknown[] = []
  exited = false
  holdExit = false
  private pendingExitCode: number | null = null

  constructor(private readonly onMessage?: (worker: FakeWorker, msg: Record<string, unknown>) => void) {}

  emitMessage(msg: unknown): void {
    for (const listener of [...this.messageListeners]) listener(msg)
  }

  emitExit(code = 0): void {
    if (this.exited) return
    this.exited = true
    for (const listener of [...this.exitListeners]) listener(code)
  }

  releaseHeldExit(): void {
    this.holdExit = false
    if (this.pendingExitCode !== null) {
      const code = this.pendingExitCode
      this.pendingExitCode = null
      this.emitExit(code)
    }
  }

  postMessage(message: unknown): void {
    this.received.push(message)
    const msg = message as Record<string, unknown>
    if (this.onMessage) {
      this.onMessage(this, msg)
      return
    }
    if (typeof msg.requestId === 'string') {
      if (msg.type === 'shutdown') {
        this.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { stopped: true } })
        if (this.holdExit) {
          this.pendingExitCode = 0
        } else {
          queueMicrotask(() => this.emitExit(0))
        }
        return
      }
      if (msg.type === 'load') {
        this.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { loaded: true } })
        return
      }
      if (msg.type === 'invoke') {
        this.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { echo: msg.method, input: msg.args } })
        return
      }
      this.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: {} })
    }
  }

  kill(): boolean {
    if (!this.exited && !this.holdExit) queueMicrotask(() => this.emitExit(0))
    return true
  }

  on(event: 'message' | 'exit', listener: ((value: never) => void)): void {
    if (event === 'message') this.messageListeners.push(listener as (msg: unknown) => void)
    else this.exitListeners.push(listener as (code: number) => void)
  }

  once(_event: 'exit', listener: (code: number) => void): void {
    const wrapped = (code: number) => {
      const idx = this.exitListeners.indexOf(wrapped)
      if (idx >= 0) this.exitListeners.splice(idx, 1)
      listener(code)
    }
    this.exitListeners.push(wrapped)
  }
}

function createDevPluginDir(id = 'fy1.sample', opts: { backend?: boolean; frontend?: boolean } = {}): string {
  const dir = makeTempDir('fy1-dev-plugin-')
  const manifest = {
    schemaVersion: 1,
    apiVersion: 1,
    id,
    name: 'Sample Plugin',
    version: '1.0.0',
    ...(opts.backend !== false ? { backend: 'backend.mjs' } : {}),
    ...(opts.frontend !== false ? { frontend: 'frontend.mjs', styles: ['styles.css'] } : {}),
  }
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest))
  if (opts.backend !== false) fs.writeFileSync(path.join(dir, 'backend.mjs'), 'export function activate() {}')
  if (opts.frontend !== false) {
    fs.writeFileSync(path.join(dir, 'frontend.mjs'), 'export function activate() {}')
    fs.writeFileSync(path.join(dir, 'styles.css'), '.demo { color: red; }')
  }
  return dir
}

function buildStoredZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const crc = crc32(f.data) >>> 0
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(f.data.length, 18); lh.writeUInt32LE(f.data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    local.push(lh, nameBuf, f.data)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(f.data.length, 20)
    ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)
    offset += lh.length + nameBuf.length + f.data.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, cd, eocd])
}

describe('PluginManager lifecycle, hot reload, packaging, and asset serving', () => {
  it('spawns worker lazily, handles invoke/events, awaits exit on reload, refuses reload during active writes, and preserves dev dirs on uninstall', async () => {
    const userDataDir = makeTempDir()
    const devDir = createDevPluginDir('fy1.sample')
    const workers: FakeWorker[] = []
    let activeWrites = false
    const onPluginEvent = vi.fn()

    const douyuBridge = {
      hasActiveWrites: () => activeWrites,
      onWorkerGenerationExit: vi.fn(),
      dispose: vi.fn(),
    } as unknown as DouyuPluginBridge

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      douyuBridge,
      onPluginEvent,
      forkWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        queueMicrotask(() => w.emitMessage({ type: 'ready' }))
        return w
      },
    })

    try {
      await manager.start()
      // Lazy spawn: zero backend plugins -> zero worker spawned!
      expect(workers).toHaveLength(0)
      expect(manager.snapshot().hostState).toBe('idle')

      const loaded = await manager.loadDevDirectory(devDir)
      expect(loaded).toMatchObject({ id: 'fy1.sample', source: 'dev', enabled: true, status: 'enabled', generation: 1 })
      expect(workers).toHaveLength(1)
      expect(manager.snapshot().hostState).toBe('running')

      // Invoke & plugin-event forwarding.
      const res = await manager.invokePlugin('fy1.sample', 'ping', { v: 1 })
      expect(res).toEqual({ ok: true, value: { echo: 'ping', input: { v: 1 } } })
      workers[0]!.emitMessage({ type: 'plugin-event', pluginId: 'fy1.sample', topic: 'tick', data: { n: 2 } })
      expect(onPluginEvent).toHaveBeenCalledWith({ pluginId: 'fy1.sample', topic: 'tick', data: { n: 2 } })

      // Asset serving enforces generation & blocks traversal.
      const okAsset = manager.handleAssetRequest(new Request('app://app/plugins/fy1.sample/1/frontend.mjs'))
      expect(okAsset?.status).toBe(200)
      expect(okAsset?.headers.get('content-type')).toContain('text/javascript')
      expect(okAsset?.headers.get('cache-control')).toBe('no-store')
      expect(manager.handleAssetRequest(new Request('app://app/plugins/fy1.sample/2/frontend.mjs'))?.status).toBe(404)
      expect(manager.handleAssetRequest(new Request('app://app/plugins/fy1.sample/1/..%2Fplugin.json'))?.status).toBe(404)

      // Refuse reload while an account write is active!
      activeWrites = true
      await expect(manager.reloadPlugin('fy1.sample')).rejects.toMatchObject({ code: 'plugin-write-busy' })
      expect(workers).toHaveLength(1)
      activeWrites = false

      // Hot reload MUST await old worker exit before spawning new worker!
      workers[0]!.holdExit = true
      const reloadPromise = manager.reloadPlugin('fy1.sample')
      await new Promise(r => setTimeout(r, 20))
      expect(workers).toHaveLength(1) // Still waiting for worker[0] exit!
      workers[0]!.releaseHeldExit()
      const reloaded = await reloadPromise
      expect(reloaded.generation).toBe(2)
      expect(workers).toHaveLength(2)
      expect(manager.snapshot().crashCount).toBe(0) // Intentional reload never counts as a crash!

      // Uninstalling a dev plugin removes it from registry WITHOUT deleting the developer's source directory.
      await manager.uninstallPlugin('fy1.sample', false)
      expect(manager.snapshot().plugins).toEqual([])
      expect(fs.existsSync(path.join(devDir, 'plugin.json'))).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it('installs .fy atomically, previews manifest safely, blocks TOCTOU file swaps, and rolls back invalid updates', async () => {
    const userDataDir = makeTempDir()
    const validZipPath = path.join(makeTempDir(), 'good.fy')
    fs.writeFileSync(validZipPath, buildStoredZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, apiVersion: 1, id: 'fy1.pkg', name: 'Packaged', version: '1.0.0', frontend: 'frontend.mjs' })) },
      { name: 'frontend.mjs', data: Buffer.from('export const v = 1;') },
    ]))

    const badZipPath = path.join(makeTempDir(), 'bad.fy')
    fs.writeFileSync(badZipPath, buildStoredZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 99, id: 'fy1.pkg', name: 'Bad', version: '2.0.0', frontend: 'frontend.mjs' })) },
    ]))

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      forkWorker: () => { throw new Error('Frontend-only plugin should never spawn worker') },
    })

    try {
      await manager.start()
      const inspected = manager.inspectPackageFile(validZipPath)
      expect(inspected.preview.valid).toBe(true)
      expect(inspected.preview.manifest).toMatchObject({ id: 'fy1.pkg', name: 'Packaged', version: '1.0.0', hasFrontend: true, hasBackend: false })
      expect(inspected.sha256).toMatch(/^[a-f0-9]{64}$/)

      const first = await manager.installPackageFromVerifiedFile(validZipPath, inspected.sha256!, inspected.expectedTarget)
      expect(first).toMatchObject({ id: 'fy1.pkg', version: '1.0.0', source: 'installed', enabled: true })

      // Re-using the initial fresh-install expectation now fails because target state drifted!
      await expect(
        manager.installPackageFromVerifiedFile(validZipPath, inspected.sha256!, inspected.expectedTarget),
      ).rejects.toMatchObject({ code: 'stale-plan' })

      // Inspecting again detects an existing version for update preview.
      const inspectedUpdate = manager.inspectPackageFile(validZipPath)
      expect(inspectedUpdate.preview.existing).toMatchObject({ version: '1.0.0', source: 'installed', enabled: true })

      // Modifying the file on disk after preview must fail verified install (TOCTOU guard).
      fs.writeFileSync(validZipPath, buildStoredZip([
        { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, apiVersion: 1, id: 'fy1.pkg', name: 'Tampered', version: '9.9.9', frontend: 'frontend.mjs' })) },
        { name: 'frontend.mjs', data: Buffer.from('export const v = 9;') },
      ]))
      await expect(manager.installPackageFromVerifiedFile(validZipPath, inspectedUpdate.sha256!, inspectedUpdate.expectedTarget)).rejects.toMatchObject({ code: 'stale-plan' })

      const badPreview = manager.inspectPackageFile(badZipPath)
      expect(badPreview.preview.valid).toBe(false)
      await expect(manager.installPackageFromFile(badZipPath)).rejects.toThrow()

      // Manual install must also reject archives where declared entry is a directory instead of a file,
      // keeping the existing healthy v1.0.0 installation completely untouched.
      const dirEntryZipPath = path.join(makeTempDir(), 'dir-entry.fy')
      fs.writeFileSync(dirEntryZipPath, buildStoredZip([
        { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, apiVersion: 1, id: 'fy1.pkg', name: 'BadDirEntry', version: '2.0.0', frontend: 'frontend.mjs' })) },
        { name: 'frontend.mjs/', data: Buffer.alloc(0) },
      ]))
      expect(manager.inspectPackageFile(dirEntryZipPath).preview.valid).toBe(false)
      await expect(manager.installPackageFromFile(dirEntryZipPath)).rejects.toThrow()

      // Existing healthy v1.0.0 installation stays intact.
      expect(manager.snapshot().plugins[0]).toMatchObject({ id: 'fy1.pkg', version: '1.0.0', status: 'enabled' })
      expect(await manager.handleAssetRequest(new Request('app://app/plugins/fy1.pkg/1/frontend.mjs'))?.text()).toBe('export const v = 1;')
    } finally {
      await manager.dispose()
    }
  })

  it('transitions to faulted after 3 unexpected worker crashes in 60s and honors --safe-mode', async () => {
    const userDataDir = makeTempDir()
    const devDir = createDevPluginDir('fy1.crasher')
    const workers: FakeWorker[] = []
    let nowMs = 1_750_000_000_000

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      now: () => nowMs,
      forkWorker: () => {
        const w = new FakeWorker()
        workers.push(w)
        queueMicrotask(() => w.emitMessage({ type: 'ready' }))
        return w
      },
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(devDir)
      expect(workers).toHaveLength(1)

      // 1st & 2nd crashes auto-recover; 3rd crash within 60s faults the host.
      vi.useFakeTimers()
      workers[0]!.emitExit(1)
      expect(manager.snapshot().hostState).toBe('restarting')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(workers).toHaveLength(2)

      nowMs += 5_000
      workers[1]!.emitExit(1)
      expect(manager.snapshot().hostState).toBe('restarting')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(workers).toHaveLength(3)

      nowMs += 5_000
      workers[2]!.emitExit(1)
      expect(manager.snapshot().hostState).toBe('faulted')
      expect(manager.snapshot().crashCount).toBe(3)
    } finally {
      vi.useRealTimers()
      await manager.dispose()
    }

    // Safe mode prevents worker spawn even when an enabled backend plugin is already registered on disk.
    const forkSpy = vi.fn()
    const safeManager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      safeMode: true,
      safeModeReason: '--safe-mode',
      forkWorker: forkSpy,
    })
    try {
      await safeManager.start()
      expect(safeManager.snapshot().safeMode).toBe(true)
      expect(forkSpy).not.toHaveBeenCalled()
      await expect(safeManager.invokePlugin('fy1.crasher', 'ping', undefined)).resolves.toMatchObject({ ok: false, code: 'plugin-safe-mode' })
    } finally {
      await safeManager.dispose()
    }
  })

  it('ignores stale-generation exits, late replies, and late registrations without disturbing current generation or siblings', async () => {
    const userDataDir = makeTempDir()
    const dirA = createDevPluginDir('fy1.alpha')
    const dirB = createDevPluginDir('fy1.beta')
    const workersByPlugin = new Map<string, FakeWorker[]>()
    let pendingBetaReply: ((ok: boolean, value: unknown) => void) | null = null

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      forkWorker: (_entry, pluginId) => {
        const key = pluginId ?? 'unknown'
        const w = new FakeWorker((worker, msg) => {
          if (msg.type === 'shutdown') {
            worker.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { stopped: true } })
            if (!worker.holdExit) queueMicrotask(() => worker.emitExit(0))
            return
          }
          if (msg.type === 'load') {
            worker.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { loaded: true } })
            return
          }
          if (msg.type === 'invoke' && key.includes('fy1.beta') && msg.method === 'slow') {
            pendingBetaReply = (ok, value) => {
              worker.emitMessage({ type: 'reply', requestId: msg.requestId, ok, value })
            }
            return
          }
          if (typeof msg.requestId === 'string') {
            worker.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { from: key, gen: workersByPlugin.get(key)?.indexOf(worker) } })
          }
        })
        const list = workersByPlugin.get(key) ?? []
        list.push(w)
        workersByPlugin.set(key, list)
        queueMicrotask(() => w.emitMessage({ type: 'ready' }))
        return w
      },
    })

    try {
      await manager.start()
      await manager.loadDevDirectory(dirA)
      await manager.loadDevDirectory(dirB)

      const alphaWorkers = [...workersByPlugin.entries()].find(([k]) => k.includes('fy1.alpha'))![1]
      const betaWorkers = [...workersByPlugin.entries()].find(([k]) => k.includes('fy1.beta'))![1]
      expect(alphaWorkers).toHaveLength(1)
      expect(betaWorkers).toHaveLength(1)

      // Start an in-flight call on sibling plugin B.
      const betaSlowPromise = manager.invokePlugin('fy1.beta', 'slow', { step: 1 })
      await new Promise(r => setTimeout(r, 10))
      expect(pendingBetaReply).not.toBeNull()

      // Reload plugin A -> creates gen 2 worker while plugin B stays on its original worker!
      const staleAlpha = alphaWorkers[0]!
      await manager.reloadPlugin('fy1.alpha')
      expect(alphaWorkers).toHaveLength(2)
      expect(betaWorkers).toHaveLength(1)

      // Simulate stale generation 1 emitting late reply/event/crash AFTER gen 2 is active.
      staleAlpha.emitMessage({
        type: 'platform-register',
        descriptor: {
          id: 'staleplat',
          label: 'Stale',
          domains: [],
          mediaHosts: [],
          socketHosts: [],
          capabilities: [],
          methods: {
            matchInput: false, resolveRoom: false, resolveStream: false, danmaku: false,
            danmakuQuery: false, danmakuSend: false, danmakuSendColors: false, danmakuSendSetColor: false,
            search: false, roomMetadata: false, following: false, followingStatus: false, roomFeatures: false,
          },
        },
      })
      staleAlpha.exited = false
      staleAlpha.emitExit(1)

      // Current gen 2 of A MUST stay running with crashCount === 0, stale platform MUST NOT register!
      expect(manager.platformHost.hasPlatform('staleplat')).toBe(false)
      const alphaSnap = manager.snapshot().plugins.find(p => p.id === 'fy1.alpha')
      expect(alphaSnap).toMatchObject({ hostState: 'running', crashCount: 0, generation: 2 })
      expect(await manager.invokePlugin('fy1.alpha', 'ping', undefined)).toMatchObject({ ok: true, value: { gen: 1 } })

      // Sibling plugin B's in-flight call resolves cleanly!
      pendingBetaReply!(true, { ok: 'beta-survived' })
      expect(await betaSlowPromise).toEqual({ ok: true, value: { ok: 'beta-survived' } })
    } finally {
      await manager.dispose()
    }
  })
})

function buildPluginPackageZip(opts: {
  id: string
  name: string
  version: string
  backendCode?: string
  frontendCode?: string
  platforms?: Array<{ id: string; label: string; domains?: string[]; capabilities?: string[] }>
}): Buffer {
  const files: Array<{ name: string; data: Buffer }> = []
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    apiVersion: 1,
    id: opts.id,
    name: opts.name,
    version: opts.version,
  }
  if (opts.backendCode !== undefined) {
    manifest.backend = 'backend.mjs'
    files.push({ name: 'backend.mjs', data: Buffer.from(opts.backendCode) })
  }
  if (opts.frontendCode !== undefined) {
    manifest.frontend = 'frontend.mjs'
    files.push({ name: 'frontend.mjs', data: Buffer.from(opts.frontendCode) })
  }
  if (opts.backendCode === undefined && opts.frontendCode === undefined) {
    manifest.backend = 'backend.mjs'
    files.push({ name: 'backend.mjs', data: Buffer.from(`export const version = ${JSON.stringify(opts.version)}; export function activate() {}`) })
  }
  if (opts.platforms) {
    manifest.platforms = opts.platforms
  }
  files.unshift({ name: 'plugin.json', data: Buffer.from(JSON.stringify(manifest)) })
  return buildStoredZip(files)
}

interface BundledFixtureSpec {
  slug: string
  id: string
  name: string
  version: string
  file?: string
  archive?: Buffer
  sha256Override?: string
  bytesOverride?: number
  backendCode?: string
  frontendCode?: string
}

function createBundledPluginsFixture(entries: BundledFixtureSpec[], existingDir?: string): string {
  const dir = existingDir ?? makeTempDir('fy1-bundled-plugins-')
  const manifestPlugins: Array<Record<string, unknown>> = []
  for (const item of entries) {
    const file = item.file ?? `${item.slug}.fy`
    const archive = item.archive ?? buildPluginPackageZip({
      id: item.id,
      name: item.name,
      version: item.version,
      backendCode: item.backendCode,
      frontendCode: item.frontendCode,
    })
    if (!file.includes('..') && !file.includes('/') && !file.includes('\\')) {
      fs.writeFileSync(path.join(dir, file), archive)
    }
    const sha256 = item.sha256Override ?? createHash('sha256').update(archive).digest('hex')
    manifestPlugins.push({
      slug: item.slug,
      id: item.id,
      name: item.name,
      version: item.version,
      file,
      sha256,
      bytes: item.bytesOverride ?? archive.length,
    })
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, plugins: manifestPlugins }, null, 2))
  return dir
}

function createFakeWorkerFactory(records: Array<{ pluginId?: string; worker: FakeWorker }> = []) {
  return (_entryPath: string, pluginId?: string): PluginWorkerProcessLike => {
    const worker = new FakeWorker()
    records.push({ pluginId, worker })
    queueMicrotask(() => worker.emitMessage({ type: 'ready' }))
    return worker
  }
}

describe('PluginManager bundled plugin lifecycle, immutable dirs, and cross-slot rollback', () => {
  it('1. seeds bundled .fy on clean first-run into immutable <id>/<ver>-<sha8>/ dir and stays no-op on subsequent boots', async () => {
    const userDataDir = makeTempDir('fy1-b1-ud-')
    const archive = buildPluginPackageZip({
      id: 'fy1.platform-bilibili',
      name: '哔哩哔哩平台插件',
      version: '1.0.0',
      backendCode: 'export const marker = "bili-v1"; export function activate() {}',
    })
    const expectedSha8 = createHash('sha256').update(archive).digest('hex').slice(0, 8)
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', version: '1.0.0', archive },
    ])

    const workers1: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(workers1),
    })
    let installedDir = ''
    try {
      await m1.start()
      const snap = m1.snapshot()
      expect(snap.plugins).toHaveLength(1)
      expect(snap.plugins[0]).toMatchObject({
        id: 'fy1.platform-bilibili',
        version: '1.0.0',
        source: 'installed',
        origin: 'bundled',
        bundledVersion: '1.0.0',
        bundledAvailable: true,
        enabled: true,
        status: 'enabled',
        hostState: 'running',
      })
      expect(snap.bundledPlugins).toEqual([
        { id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', version: '1.0.0', dismissed: false },
      ])
      expect(workers1).toHaveLength(1)

      installedDir = snap.plugins[0]!.sourcePath
      const expectedLeafPattern = new RegExp(`^1\\.0\\.0-${expectedSha8}-[a-f0-9]{8}$`)
      expect(path.dirname(installedDir)).toBe(path.join(userDataDir, 'plugins', 'installed', 'fy1.platform-bilibili'))
      expect(path.basename(installedDir)).toMatch(expectedLeafPattern)
      expect(fs.existsSync(path.join(installedDir, 'plugin.json'))).toBe(true)

      const registry = JSON.parse(fs.readFileSync(path.join(userDataDir, 'plugins', 'registry.json'), 'utf8')) as {
        version: number
        bundledInitialized?: boolean
        plugins: Array<{ id: string; path: string; origin?: string; bundledVersion?: string; packageSha256?: string }>
      }
      expect(registry.version).toBe(1)
      expect(registry.bundledInitialized).toBe(true)
      expect(registry.plugins[0]).toMatchObject({
        id: 'fy1.platform-bilibili',
        origin: 'bundled',
        bundledVersion: '1.0.0',
      })
      expect(registry.plugins[0]!.path).toMatch(new RegExp(`^fy1\\.platform-bilibili/1\\.0\\.0-${expectedSha8}-[a-f0-9]{8}$`))
    } finally {
      await m1.dispose()
    }

    // Add a sentinel file inside the immutable dir to prove second boot does NOT re-extract on same version.
    const sentinel = path.join(installedDir, 'no-reextract.sentinel')
    fs.writeFileSync(sentinel, 'untouched')

    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      expect(fs.existsSync(sentinel)).toBe(true)
      expect(m2.snapshot().plugins[0]?.version).toBe('1.0.0')
    } finally {
      await m2.dispose()
    }

    // If the installed dir is deleted externally on disk, same-version sync repairs it cleanly into a fresh nonce leaf.
    fs.rmSync(installedDir, { recursive: true, force: true })
    const m3 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m3.start()
      const repairedDir = m3.snapshot().plugins[0]!.sourcePath
      expect(fs.existsSync(path.join(repairedDir, 'plugin.json'))).toBe(true)
      expect(m3.snapshot().plugins[0]).toMatchObject({ version: '1.0.0', status: 'enabled', enabled: true })
    } finally {
      await m3.dispose()
    }
  })

  it('2. preserves disabled state across restart AND across bundled upgrade (1.0.0 -> 1.1.0)', async () => {
    const userDataDir = makeTempDir('fy1-b2-ud-')
    const bundledV1 = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV1,
      forkWorker: createFakeWorkerFactory(),
    })
    let v1Dir = ''
    try {
      await m1.start()
      v1Dir = m1.snapshot().plugins[0]!.sourcePath
      await m1.setEnabled('fy1.platform-bilibili', false)
      expect(m1.snapshot().plugins[0]?.enabled).toBe(false)
    } finally {
      await m1.dispose()
    }

    // Restart with same version -> still disabled, zero worker spawn.
    const forkRestart = vi.fn(createFakeWorkerFactory())
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV1,
      forkWorker: forkRestart,
    })
    try {
      await m2.start()
      expect(m2.snapshot().plugins[0]).toMatchObject({ version: '1.0.0', enabled: false, status: 'disabled' })
      expect(forkRestart).not.toHaveBeenCalled()
    } finally {
      await m2.dispose()
    }

    // Upgrade bundled plugin 1.0.0 -> 1.1.0 -> files upgraded, old dir pruned, STILL disabled!
    const bundledV2 = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.1.0' },
    ])
    const forkUpgrade = vi.fn(createFakeWorkerFactory())
    const m3 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV2,
      forkWorker: forkUpgrade,
    })
    try {
      await m3.start()
      const plugin = m3.snapshot().plugins[0]!
      expect(plugin).toMatchObject({
        id: 'fy1.platform-bilibili',
        version: '1.1.0',
        origin: 'bundled',
        bundledVersion: '1.1.0',
        enabled: false,
        status: 'disabled',
      })
      expect(plugin.sourcePath).not.toBe(v1Dir)
      expect(fs.existsSync(plugin.sourcePath)).toBe(true)
      expect(fs.existsSync(v1Dir)).toBe(false)
      expect(forkUpgrade).not.toHaveBeenCalled()
    } finally {
      await m3.dispose()
    }
  })

  it('3. records dismissedBundled on uninstall, prevents resurrection on restart, and restores via restoreBundledPlugins', async () => {
    const userDataDir = makeTempDir('fy1-b3-ud-')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      expect(m1.snapshot().plugins.map(p => p.id).sort()).toEqual(['fy1.platform-bilibili', 'fy1.platform-huya'])

      const afterUninstall = await m1.uninstallPlugin('fy1.platform-bilibili', false)
      expect(afterUninstall.plugins.map(p => p.id)).toEqual(['fy1.platform-huya'])
      expect(afterUninstall.bundledPlugins).toEqual([
        { id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0', dismissed: true },
        { id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0', dismissed: false },
      ])
    } finally {
      await m1.dispose()
    }

    // Restart -> dismissed plugin MUST NOT resurrect even if bundled version bumps!
    const bundledV2 = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.2.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])
    const workers2: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV2,
      forkWorker: createFakeWorkerFactory(workers2),
    })
    try {
      await m2.start()
      expect(m2.snapshot().plugins.map(p => p.id)).toEqual(['fy1.platform-huya'])
      expect(workers2.map(w => w.pluginId)).toEqual(['fy1.platform-huya'])

      // Explicit restore brings it back at v1.2.0, clears dismissed, and starts its worker!
      const restored = await m2.restoreBundledPlugins('fy1.platform-bilibili')
      expect(restored.restored).toEqual(['fy1.platform-bilibili'])
      expect(restored.skipped).toEqual([])
      expect(restored.failed).toEqual([])
      const bili = restored.snapshot.plugins.find(p => p.id === 'fy1.platform-bilibili')
      expect(bili).toMatchObject({
        id: 'fy1.platform-bilibili',
        version: '1.2.0',
        origin: 'bundled',
        enabled: true,
        hostState: 'running',
      })
      expect(restored.snapshot.bundledPlugins?.find(b => b.id === 'fy1.platform-bilibili')?.dismissed).toBe(false)
      expect(workers2.map(w => w.pluginId)).toContain('fy1.platform-bilibili')
    } finally {
      await m2.dispose()
    }
  })

  it('4. preserves newer user hotfix (1.0.1 over bundled 1.0.0) without downgrading on restart and clears dismissed on manual install', async () => {
    const userDataDir = makeTempDir('fy1-b4-ud-')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])
    const hotfixZip = buildPluginPackageZip({
      id: 'fy1.platform-bilibili',
      name: 'B站热修复',
      version: '1.0.1',
      backendCode: 'export const hotfix = true; export function activate() {}',
    })

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      // Dismiss first, then manually install hotfix -> must clear dismissedBundled and set origin: 'user'!
      await m1.uninstallPlugin('fy1.platform-bilibili')
      const installed = await m1.installPackageBuffer(hotfixZip)
      expect(installed).toMatchObject({
        id: 'fy1.platform-bilibili',
        version: '1.0.1',
        source: 'installed',
        origin: 'user',
        bundledAvailable: true,
        bundledVersion: '1.0.0',
      })
      expect(m1.snapshot().bundledPlugins?.[0]?.dismissed).toBe(false)
    } finally {
      await m1.dispose()
    }

    // Restart -> bundled 1.0.0 MUST NEVER downgrade user hotfix 1.0.1!
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      expect(m2.snapshot().plugins[0]).toMatchObject({
        id: 'fy1.platform-bilibili',
        version: '1.0.1',
        origin: 'user',
        bundledAvailable: true,
        bundledVersion: '1.0.0',
      })
    } finally {
      await m2.dispose()
    }
  })

  it('5. upgrades bundled plugins preserving dataDir, pruning old dirs, handling legacy unversioned installs, and keeping removed slugs intact', async () => {
    const userDataDir = makeTempDir('fy1-b5-ud-')

    // Seed a legacy unversioned install at plugins/installed/fy1.platform-legacy/ + user dataDir file!
    const legacyDir = path.join(userDataDir, 'plugins', 'installed', 'fy1.platform-legacy')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'plugin.json'), JSON.stringify({
      schemaVersion: 1,
      apiVersion: 1,
      id: 'fy1.platform-legacy',
      name: '旧版插件',
      version: '0.9.0',
      frontend: 'frontend.mjs',
    }))
    fs.writeFileSync(path.join(legacyDir, 'frontend.mjs'), 'export const oldLegacy = true;')
    fs.mkdirSync(path.join(userDataDir, 'plugins', 'data', 'fy1.platform-legacy'), { recursive: true })
    fs.writeFileSync(path.join(userDataDir, 'plugins', 'data', 'fy1.platform-legacy', 'state.json'), '{"saved":true}')
    fs.writeFileSync(path.join(userDataDir, 'plugins', 'registry.json'), JSON.stringify({
      version: 1,
      plugins: [{
        id: 'fy1.platform-legacy',
        source: 'installed',
        path: 'fy1.platform-legacy',
        enabled: true,
        installedAt: 100,
        updatedAt: 100,
      }],
    }))

    const bundledV1 = createBundledPluginsFixture([
      { slug: 'platform-legacy', id: 'fy1.platform-legacy', name: '旧版插件', version: '1.0.0', frontendCode: 'export const v = 100;' },
      { slug: 'platform-extra', id: 'fy1.platform-extra', name: '扩展插件', version: '1.0.0', frontendCode: 'export const extra = 1;' },
    ])

    let legacyV1Dir = ''
    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV1,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      const upgraded = m1.snapshot().plugins.find(p => p.id === 'fy1.platform-legacy')!
      expect(upgraded).toMatchObject({ version: '1.0.0', origin: 'bundled', enabled: true })
      legacyV1Dir = upgraded.sourcePath
      expect(fs.existsSync(path.join(legacyV1Dir, 'plugin.json'))).toBe(true)
      // Legacy root files pruned without deleting the new nested versioned dir!
      expect(fs.existsSync(path.join(legacyDir, 'plugin.json'))).toBe(false)
      expect(fs.existsSync(path.join(legacyDir, 'frontend.mjs'))).toBe(false)
      // dataDir preserved!
      expect(fs.readFileSync(path.join(userDataDir, 'plugins', 'data', 'fy1.platform-legacy', 'state.json'), 'utf8')).toBe('{"saved":true}')
    } finally {
      await m1.dispose()
    }

    // Newer app removes platform-extra from bundled manifest and bumps platform-legacy to 1.1.0!
    const bundledV2 = createBundledPluginsFixture([
      { slug: 'platform-legacy', id: 'fy1.platform-legacy', name: '旧版插件', version: '1.1.0', frontendCode: 'export const v = 110;' },
    ])
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV2,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      const snap = m2.snapshot()
      const upgraded = snap.plugins.find(p => p.id === 'fy1.platform-legacy')!
      expect(upgraded.version).toBe('1.1.0')
      expect(fs.existsSync(upgraded.sourcePath)).toBe(true)
      expect(fs.existsSync(legacyV1Dir)).toBe(false)
      expect(fs.readFileSync(path.join(userDataDir, 'plugins', 'data', 'fy1.platform-legacy', 'state.json'), 'utf8')).toBe('{"saved":true}')
      // Removed slug MUST remain installed!
      const extra = snap.plugins.find(p => p.id === 'fy1.platform-extra')
      expect(extra).toMatchObject({ id: 'fy1.platform-extra', version: '1.0.0', enabled: true })
    } finally {
      await m2.dispose()
    }
  })

  it('6. never overwrites a source === "dev" plugin during bundled sync or restore', async () => {
    const userDataDir = makeTempDir('fy1-b6-ud-')
    const devDir = createDevPluginDir('fy1.platform-bilibili')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '9.9.9' },
    ])

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      await m1.loadDevDirectory(devDir)
    } finally {
      await m1.dispose()
    }

    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      expect(m2.snapshot().plugins[0]).toMatchObject({
        id: 'fy1.platform-bilibili',
        source: 'dev',
        origin: 'dev',
        version: '1.0.0',
        sourcePath: path.resolve(devDir),
      })

      await m2.restoreBundledPlugins()
      expect(m2.snapshot().plugins[0]).toMatchObject({
        id: 'fy1.platform-bilibili',
        source: 'dev',
        origin: 'dev',
        version: '1.0.0',
      })
    } finally {
      await m2.dispose()
    }
  })

  it('7. quarantines corrupt registry.json, keeps global registryRecovered lock on single-ID restore, and clears only on batch restore', async () => {
    const userDataDir = makeTempDir('fy1-b7-ud-')
    const pluginsDir = path.join(userDataDir, 'plugins')
    fs.mkdirSync(pluginsDir, { recursive: true })
    fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '{not-valid-json')

    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      const snap = m1.snapshot()
      expect(snap.registryRecovered).toBe(true)
      expect(snap.plugins).toEqual([])
      expect(snap.bundledPlugins).toEqual([
        { id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0', dismissed: false },
        { id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0', dismissed: false },
      ])
      const backups = fs.readdirSync(pluginsDir).filter(f => f.startsWith('registry.json.corrupt-') && f.endsWith('.bak'))
      expect(backups).toHaveLength(1)

      // Single-plugin restore installs ONLY A while KEEPING global registryRecovered: true!
      const singleRes = await m1.restoreBundledPlugins('fy1.platform-bilibili')
      expect(singleRes.restored).toEqual(['fy1.platform-bilibili'])
      expect(singleRes.failed).toEqual([])
      expect(singleRes.snapshot.registryRecovered).toBe(true)
      expect(singleRes.snapshot.plugins.map(p => p.id)).toEqual(['fy1.platform-bilibili'])
    } finally {
      await m1.dispose()
    }

    // Multiple subsequent restarts MUST keep A installed and B ABSENT (no silent resurrection of B)!
    for (let restart = 0; restart < 2; restart++) {
      const mRestart = new PluginManager({
        userDataDir,
        workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
        bundledPluginsDir: bundledDir,
        forkWorker: createFakeWorkerFactory(),
      })
      try {
        await mRestart.start()
        expect(mRestart.snapshot().registryRecovered).toBe(true)
        expect(mRestart.snapshot().plugins.map(p => p.id)).toEqual(['fy1.platform-bilibili'])
      } finally {
        await mRestart.dispose()
      }
    }

    // Batch restore ("恢复全部预装插件") restores remaining B, skips already-installed A, and clears registryRecovered!
    const mFinal = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await mFinal.start()
      const batchRes = await mFinal.restoreBundledPlugins()
      expect(batchRes.restored).toEqual(['fy1.platform-huya'])
      expect(batchRes.skipped).toEqual(['fy1.platform-bilibili'])
      expect(batchRes.failed).toEqual([])
      expect(batchRes.snapshot.registryRecovered).toBeUndefined()
      expect(batchRes.snapshot.plugins.map(p => p.id).sort()).toEqual(['fy1.platform-bilibili', 'fy1.platform-huya'])
    } finally {
      await mFinal.dispose()
    }
  })

  it('8. skips bundled seeding, upgrades, and worker startup completely in safeMode', async () => {
    const userDataDir = makeTempDir('fy1-b8-ud-')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])
    const forkSpy = vi.fn(createFakeWorkerFactory())

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      safeMode: true,
      safeModeReason: '--safe-mode',
      forkWorker: forkSpy,
    })
    try {
      await manager.start()
      expect(manager.snapshot().safeMode).toBe(true)
      expect(manager.snapshot().plugins).toEqual([])
      expect(forkSpy).not.toHaveBeenCalled()
    } finally {
      await manager.dispose()
    }
  })

  it('9. defers verifying bundled persistence for pre-Track-2 Slot A rollback, preserves verifying-phase user toggles/hotfixes, and commits cleanly', async () => {
    const userDataDir = makeTempDir('fy1-b9-ud-')
    const registryPath = path.join(userDataDir, 'plugins', 'registry.json')
    const stagingPath = path.join(userDataDir, 'plugins', 'pending-bundled-staging.json')

    const slotABundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-douyin', id: 'fy1.platform-douyin', name: '抖音', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
      { slug: 'platform-twitch', id: 'fy1.platform-twitch', name: 'Twitch', version: '1.0.0' },
    ])
    const douyinHotfixZip = buildPluginPackageZip({
      id: 'fy1.platform-douyin',
      name: '抖音热修复',
      version: '1.0.5',
    })
    const huyaIdenticalV2Zip = buildPluginPackageZip({
      id: 'fy1.platform-huya',
      name: '虎牙',
      version: '1.1.0',
    })

    // Step 1: Slot A (committed, 0.9.2) seeds bundled v1.0.0 plugins, disables Twitch, and installs Douyin 1.0.5 hotfix.
    let biliV1Dir = ''
    let twitchV1Dir = ''
    let huyaV1Dir = ''
    let douyinHotfixDir = ''
    const slotA1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotA1.start()
      biliV1Dir = slotA1.snapshot().plugins.find(p => p.id === 'fy1.platform-bilibili')!.sourcePath
      huyaV1Dir = slotA1.snapshot().plugins.find(p => p.id === 'fy1.platform-huya')!.sourcePath
      twitchV1Dir = slotA1.snapshot().plugins.find(p => p.id === 'fy1.platform-twitch')!.sourcePath
      await slotA1.setEnabled('fy1.platform-twitch', false)
      douyinHotfixDir = (await slotA1.installPackageBuffer(douyinHotfixZip)).sourcePath
    } finally {
      await slotA1.dispose()
    }

    // Step 2: Slot B (verifying, 0.9.3) stages bundled 1.1.0 upgrades + new plugin ONLY in memory & sibling staging file!
    const slotBBundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.1.0' },
      { slug: 'platform-douyin', id: 'fy1.platform-douyin', name: '抖音', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.1.0', archive: huyaIdenticalV2Zip },
      { slug: 'platform-twitch', id: 'fy1.platform-twitch', name: 'Twitch', version: '1.1.0' },
      { slug: 'platform-new', id: 'fy1.platform-new', name: '新平台', version: '1.0.0' },
    ])
    let biliV2StagedDir = ''
    let twitchV2StagedDir = ''
    let huyaManualUserDir = ''
    let newPluginStagedDir = ''
    const slotBVerifying = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotBVerifying.start()
      const snap = slotBVerifying.snapshot()
      const bili = snap.plugins.find(p => p.id === 'fy1.platform-bilibili')!
      const twitch = snap.plugins.find(p => p.id === 'fy1.platform-twitch')!
      const newPlug = snap.plugins.find(p => p.id === 'fy1.platform-new')!
      expect(bili).toMatchObject({ version: '1.1.0', enabled: true })
      expect(twitch).toMatchObject({ version: '1.1.0', enabled: false })
      expect(newPlug).toMatchObject({ version: '1.0.0', enabled: true })
      biliV2StagedDir = bili.sourcePath
      twitchV2StagedDir = twitch.sourcePath
      newPluginStagedDir = newPlug.sourcePath
      expect(fs.existsSync(stagingPath)).toBe(true)

      // CRITICAL (Pre-Track-2 Slot A compatibility): raw registry.json on disk STILL points 100% to Slot A's 1.0.0 dirs!
      const rawDiskBeforeUserActions = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
        version: number
        plugins: Array<{ id: string; source: string; path: string; enabled: boolean; installedAt: number; origin?: string }>
      }
      expect(rawDiskBeforeUserActions.version).toBe(1)
      expect(rawDiskBeforeUserActions.plugins.find(p => p.id === 'fy1.platform-new')).toBeUndefined()
      const diskBili = rawDiskBeforeUserActions.plugins.find(p => p.id === 'fy1.platform-bilibili')!
      const diskBiliManifest = JSON.parse(
        fs.readFileSync(path.join(userDataDir, 'plugins', 'installed', diskBili.path, 'plugin.json'), 'utf8'),
      ) as { version: string }
      expect(diskBiliManifest.version).toBe('1.0.0')

      // Simulate verifying-phase explicit user mutations BEFORE crash:
      // (a) User disables Bilibili during verifying
      await slotBVerifying.setEnabled('fy1.platform-bilibili', false)
      // (b) User enables previously-disabled Twitch during verifying
      await slotBVerifying.setEnabled('fy1.platform-twitch', true)
      // (c) User manually reinstalls IDENTICAL Huya 1.1.0 .fy (origin: 'user') during verifying
      huyaManualUserDir = (await slotBVerifying.installPackageBuffer(huyaIdenticalV2Zip)).sourcePath

      // Verify raw registry.json on disk for a REAL pre-Track-2 (e989c17) Slot A reader (ignoring extra fields):
      const legacyParsed = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
        version: number
        plugins: Array<{ id: string; source: string; path: string; enabled: boolean; origin?: string }>
      }
      expect(legacyParsed.version).toBe(1)
      const legacyById = new Map(legacyParsed.plugins.map(p => [p.id, p]))
      expect(legacyById.has('fy1.platform-new')).toBe(false)
      // Legacy Slot A sees Bilibili 1.0.0 with enabled: false, Twitch 1.0.0 with enabled: true, Huya 1.1.0 (user), Douyin 1.0.5!
      expect(path.resolve(userDataDir, 'plugins', 'installed', legacyById.get('fy1.platform-bilibili')!.path)).toBe(biliV1Dir)
      expect(legacyById.get('fy1.platform-bilibili')!.enabled).toBe(false)
      expect(path.resolve(userDataDir, 'plugins', 'installed', legacyById.get('fy1.platform-twitch')!.path)).toBe(twitchV1Dir)
      expect(legacyById.get('fy1.platform-twitch')!.enabled).toBe(true)
      expect(path.resolve(userDataDir, 'plugins', 'installed', legacyById.get('fy1.platform-huya')!.path)).toBe(huyaManualUserDir)
      expect(legacyById.get('fy1.platform-huya')!.origin).toBe('user')
      expect(fs.existsSync(path.join(biliV1Dir, 'plugin.json'))).toBe(true)
      expect(fs.existsSync(path.join(twitchV1Dir, 'plugin.json'))).toBe(true)
      expect(fs.existsSync(path.join(huyaManualUserDir, 'plugin.json'))).toBe(true)
    } finally {
      await slotBVerifying.dispose()
    }

    // Step 3: Simulate Slot B crash & rollback to Track-2+ Slot A (committed, 0.9.2)!
    const slotARollback = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotARollback.start()
      const snap = slotARollback.snapshot()
      expect(snap.plugins.find(p => p.id === 'fy1.platform-bilibili')).toMatchObject({
        version: '1.0.0',
        sourcePath: biliV1Dir,
        origin: 'bundled',
        enabled: false,
      })
      expect(snap.plugins.find(p => p.id === 'fy1.platform-twitch')).toMatchObject({
        version: '1.0.0',
        sourcePath: twitchV1Dir,
        origin: 'bundled',
        enabled: true,
      })
      expect(snap.plugins.find(p => p.id === 'fy1.platform-huya')).toMatchObject({
        version: '1.1.0',
        sourcePath: huyaManualUserDir,
        origin: 'user',
      })
      expect(snap.plugins.find(p => p.id === 'fy1.platform-douyin')).toMatchObject({
        version: '1.0.5',
        origin: 'user',
        sourcePath: douyinHotfixDir,
      })
      expect(snap.plugins.find(p => p.id === 'fy1.platform-new')).toBeUndefined()
      // Orphaned Slot B staged dirs and staging file pruned cleanly!
      expect(fs.existsSync(biliV2StagedDir)).toBe(false)
      expect(fs.existsSync(twitchV2StagedDir)).toBe(false)
      expect(fs.existsSync(newPluginStagedDir)).toBe(false)
      expect(fs.existsSync(huyaV1Dir)).toBe(false)
      expect(fs.existsSync(stagingPath)).toBe(false)
      expect(fs.existsSync(biliV1Dir)).toBe(true)
      expect(fs.existsSync(twitchV1Dir)).toBe(true)
      expect(fs.existsSync(huyaManualUserDir)).toBe(true)
      expect(fs.existsSync(douyinHotfixDir)).toBe(true)
    } finally {
      await slotARollback.dispose()
    }

    // Step 4: Happy path — Slot B boots verifying again, user toggles Bilibili -> enabled: true and Twitch -> enabled: false
    // during verifying, then commitPendingBundledTx() promotes 1.1.0 preserving user toggles and prunes old 1.0.0 dirs!
    const slotBHealthy = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotBHealthy.start()
      const biliV2 = slotBHealthy.snapshot().plugins.find(p => p.id === 'fy1.platform-bilibili')!
      const twitchV2 = slotBHealthy.snapshot().plugins.find(p => p.id === 'fy1.platform-twitch')!
      expect(biliV2).toMatchObject({ version: '1.1.0', enabled: false })
      expect(twitchV2).toMatchObject({ version: '1.1.0', enabled: true })
      expect(fs.existsSync(biliV1Dir)).toBe(true)
      expect(fs.existsSync(twitchV1Dir)).toBe(true)

      await slotBHealthy.setEnabled('fy1.platform-bilibili', true)
      await slotBHealthy.setEnabled('fy1.platform-twitch', false)

      await slotBHealthy.commitPendingBundledTx()
      expect(fs.existsSync(biliV1Dir)).toBe(false)
      expect(fs.existsSync(twitchV1Dir)).toBe(false)
      expect(fs.existsSync(stagingPath)).toBe(false)
      expect(fs.existsSync(biliV2.sourcePath)).toBe(true)
      expect(fs.existsSync(twitchV2.sourcePath)).toBe(true)

      const committedDisk = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
        plugins: Array<{ id: string; path: string; enabled: boolean; origin?: string }>
      }
      const committedBili = committedDisk.plugins.find(p => p.id === 'fy1.platform-bilibili')!
      const committedTwitch = committedDisk.plugins.find(p => p.id === 'fy1.platform-twitch')!
      const committedHuya = committedDisk.plugins.find(p => p.id === 'fy1.platform-huya')!
      expect(path.resolve(userDataDir, 'plugins', 'installed', committedBili.path)).toBe(biliV2.sourcePath)
      expect(committedBili.enabled).toBe(true)
      expect(path.resolve(userDataDir, 'plugins', 'installed', committedTwitch.path)).toBe(twitchV2.sourcePath)
      expect(committedTwitch.enabled).toBe(false)
      // User-installed Huya stayed origin: 'user' and untouched!
      expect(committedHuya.origin).toBe('user')
      expect(path.resolve(userDataDir, 'plugins', 'installed', committedHuya.path)).toBe(huyaManualUserDir)
    } finally {
      await slotBHealthy.dispose()
    }
  })

  it('10. rejects tampered .fy SHA-256, path traversal, and forbidden fy1.douyu-ex-pilot fail-closed without blocking valid siblings', async () => {
    const userDataDir = makeTempDir('fy1-b10-ud-')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'douyu-ex-pilot', id: 'fy1.douyu-ex-pilot', name: '禁止预装插件', version: '1.0.0' },
      {
        slug: 'tampered',
        id: 'fy1.platform-tampered',
        name: '被篡改插件',
        version: '1.0.0',
        sha256Override: '0'.repeat(64),
      },
      {
        slug: 'traversal',
        id: 'fy1.platform-traversal',
        name: '越界路径插件',
        version: '1.0.0',
        file: '../escape.fy',
      },
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await manager.start()
      const snap = manager.snapshot()
      expect(snap.plugins.map(p => p.id)).toEqual(['fy1.platform-bilibili'])
      // Forbidden & traversal entries are rejected from bundled catalog; tampered fails verification during sync!
      expect(snap.bundledPlugins?.some(b => b.id === 'fy1.douyu-ex-pilot')).toBe(false)
      expect(snap.bundledPlugins?.some(b => b.id === 'fy1.platform-traversal')).toBe(false)
      expect(manager.getLogs('fy1.platform-tampered').some(l => l.level === 'error' && l.message.includes('SHA-256'))).toBe(true)
      expect(manager.getLogs('fy1.douyu-ex-pilot').some(l => l.level === 'warn')).toBe(true)
    } finally {
      await manager.dispose()
    }
  })

  it('resolves bundledPluginsDir with exact env/packaged/dev/e2e precedence', () => {
    const mainDir = path.resolve('/repo/dist/electron')
    expect(resolveBundledPluginsDir({
      env: { STREAM_SYNC_DISABLE_BUNDLED_PLUGINS: '1', STREAM_SYNC_BUNDLED_PLUGINS_DIR: '/custom' },
      isPackaged: true,
      mainDir,
      e2e: false,
      offlineE2e: false,
    })).toBeUndefined()

    expect(resolveBundledPluginsDir({
      env: { STREAM_SYNC_BUNDLED_PLUGINS_DIR: '/custom/plugins' },
      isPackaged: false,
      mainDir,
      e2e: true,
      offlineE2e: true,
    })).toBe(path.resolve('/custom/plugins'))

    expect(resolveBundledPluginsDir({
      env: {},
      isPackaged: true,
      mainDir,
      e2e: false,
      offlineE2e: false,
    })).toBe(path.join(mainDir, '..', 'plugins'))

    expect(resolveBundledPluginsDir({
      env: {},
      isPackaged: false,
      mainDir,
      e2e: false,
      offlineE2e: false,
    })).toBe(path.join(path.resolve(mainDir, '../..'), 'dist', 'plugins'))

    expect(resolveBundledPluginsDir({
      env: {},
      isPackaged: false,
      mainDir,
      e2e: true,
      offlineE2e: false,
    })).toBe(path.join(path.resolve(mainDir, '../..'), 'dist', 'plugins'))

    expect(resolveBundledPluginsDir({
      env: {},
      isPackaged: false,
      mainDir,
      e2e: true,
      offlineE2e: true,
    })).toBe(path.join(path.resolve(mainDir, '../..'), 'dist', 'plugins'))
  })

  it('11. never moves or deletes currently-referenced dir during identical-package reinstall on rename or registry.json write failures', async () => {
    const userDataDir = makeTempDir('fy1-b11-ud-')
    const registryPath = path.join(userDataDir, 'plugins', 'registry.json')
    const pkgZip = buildPluginPackageZip({
      id: 'fy1.reinstall-safe',
      name: 'Safe Reinstall',
      version: '1.0.0',
      frontendCode: 'export const intact = "v1";',
    })

    let failRename = false
    const renamedSources: string[] = []
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      forkWorker: createFakeWorkerFactory(),
      renameDir: (from, to) => {
        renamedSources.push(from)
        if (failRename) throw new Error('injected-rename-failure')
        fs.renameSync(from, to)
      },
    })

    try {
      await manager.start()
      const first = await manager.installPackageBuffer(pkgZip)
      const origDir = first.sourcePath
      const pluginParentDir = path.join(userDataDir, 'plugins', 'installed', 'fy1.reinstall-safe')
      expect(fs.existsSync(path.join(origDir, 'frontend.mjs'))).toBe(true)

      // (a) Inject rename failure on identical-package reinstall: origDir MUST never even be touched!
      renamedSources.length = 0
      failRename = true
      await expect(manager.installPackageBuffer(pkgZip)).rejects.toThrow('injected-rename-failure')
      failRename = false
      expect(renamedSources.some(src => path.resolve(src) === path.resolve(origDir))).toBe(false)
      expect(fs.existsSync(path.join(origDir, 'frontend.mjs'))).toBe(true)
      expect(fs.readdirSync(pluginParentDir)).toEqual([path.basename(origDir)])
      const diskAfterRenameFail = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as { plugins: Array<{ path: string }> }
      expect(path.resolve(userDataDir, 'plugins', 'installed', diskAfterRenameFail.plugins[0]!.path)).toBe(origDir)

      // (b) Inject registry.json save failure on identical-package reinstall: origDir intact & new leaf cleaned up!
      renamedSources.length = 0
      const origSave = PrivateJsonStore.prototype.save
      const saveSpy = vi.spyOn(PrivateJsonStore.prototype, 'save').mockImplementationOnce(() => {
        throw new Error('injected-registry-write-failure')
      })
      try {
        await expect(manager.installPackageBuffer(pkgZip)).rejects.toThrow('injected-registry-write-failure')
      } finally {
        saveSpy.mockImplementation(origSave)
        saveSpy.mockRestore()
      }
      expect(renamedSources.some(src => path.resolve(src) === path.resolve(origDir))).toBe(false)
      expect(fs.existsSync(path.join(origDir, 'frontend.mjs'))).toBe(true)
      expect(fs.readdirSync(pluginParentDir)).toEqual([path.basename(origDir)])
      const diskAfterSaveFail = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as { plugins: Array<{ path: string }> }
      expect(path.resolve(userDataDir, 'plugins', 'installed', diskAfterSaveFail.plugins[0]!.path)).toBe(origDir)

      // (c) Healthy identical reinstall allocates a distinct fresh nonce leaf, switches registry atomically, then prunes origDir!
      const reinstalled = await manager.installPackageBuffer(pkgZip)
      expect(reinstalled.sourcePath).not.toBe(origDir)
      expect(fs.existsSync(path.join(reinstalled.sourcePath, 'frontend.mjs'))).toBe(true)
      expect(fs.existsSync(origDir)).toBe(false)
      expect(fs.readdirSync(pluginParentDir)).toEqual([path.basename(reinstalled.sourcePath)])
    } finally {
      await manager.dispose()
    }
  })

  it('12. reports accurate partial failures on restoreBundledPlugins and keeps dismissedBundled intact when restore fails', async () => {
    const userDataDir = makeTempDir('fy1-b12-ud-')
    const bundledValid = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])

    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledValid,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      await m1.uninstallPlugin('fy1.platform-bilibili')
      await m1.uninstallPlugin('fy1.platform-huya')
    } finally {
      await m1.dispose()
    }

    // Tamper Huya .fy archive on disk so Huya restore fails while Bilibili succeeds!
    fs.writeFileSync(path.join(bundledValid, 'platform-huya.fy'), Buffer.from('corrupted-archive-bytes-for-test'))

    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledValid,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      const res = await m2.restoreBundledPlugins()
      expect(res.restored).toEqual(['fy1.platform-bilibili'])
      expect(res.skipped).toEqual([])
      expect(res.failed).toHaveLength(1)
      expect(res.failed[0]!.id).toBe('fy1.platform-huya')
      expect(res.failed[0]!.message).toMatch(/体积|SHA-256/)
      expect(res.snapshot.plugins.map(p => p.id)).toEqual(['fy1.platform-bilibili'])
      // CRITICAL: failed Huya MUST keep dismissed: true so it was NOT silently un-dismissed!
      expect(res.snapshot.bundledPlugins?.find(b => b.id === 'fy1.platform-bilibili')?.dismissed).toBe(false)
      expect(res.snapshot.bundledPlugins?.find(b => b.id === 'fy1.platform-huya')?.dismissed).toBe(true)
    } finally {
      await m2.dispose()
    }
  })

  it('validates restoreBundledPlugins arguments in pluginHandlers and returns structured result', async () => {
    const userDataDir = makeTempDir('fy1-bh-ud-')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    const handlers = createPluginHandlers({
      manager,
      choosePackageFile: async () => null,
      chooseDevDirectory: async () => null,
      exitSafeModeAndRestart: async () => ({ restarting: false }),
    })
    try {
      await manager.start()
      await manager.uninstallPlugin('fy1.platform-bilibili')
      await expect(handlers.restoreBundledPlugins!({ id: '' }, {})).rejects.toMatchObject({ code: 'invalid-arguments' })
      await expect(handlers.restoreBundledPlugins!({ id: 123 as unknown as string }, {})).rejects.toMatchObject({ code: 'invalid-arguments' })
      const restored = await handlers.restoreBundledPlugins!({ id: 'fy1.platform-bilibili' }, {}) as {
        readonly restored: readonly string[]
        readonly skipped: readonly string[]
        readonly failed: readonly { readonly id: string; readonly message: string }[]
        readonly snapshot: { readonly plugins: readonly { readonly id: string }[] }
      }
      expect(restored.restored).toEqual(['fy1.platform-bilibili'])
      expect(restored.skipped).toEqual([])
      expect(restored.failed).toEqual([])
      expect(restored.snapshot.plugins.map(p => p.id)).toEqual(['fy1.platform-bilibili'])
    } finally {
      await manager.dispose()
    }
  })

  it('13. [B1] persists verifying-phase disabled toggle for brand-new bundled plugins across restart and rollback/re-upgrade without exposing staged paths', async () => {
    const userDataDir = makeTempDir('fy1-b13-ud-')
    const registryPath = path.join(userDataDir, 'plugins', 'registry.json')

    const slotABundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
    ])
    const slotBBundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-new', id: 'fy1.platform-new', name: '新平台', version: '1.0.0' },
    ])

    // Seed Slot A first.
    const slotAInit = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotAInit.start()
    } finally {
      await slotAInit.dispose()
    }

    // Boot Slot B verifying -> seeds brand-new fy1.platform-new -> user disables it before commit!
    const slotB1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotB1.start()
      expect(slotB1.snapshot().plugins.find(p => p.id === 'fy1.platform-new')?.enabled).toBe(true)
      await slotB1.setEnabled('fy1.platform-new', false)

      // Raw registry.json MUST NOT contain fy1.platform-new in plugins[] (pre-Track-2 Slot A safety!),
      // while persisting bundledEnabledOverrides['fy1.platform-new'] === false!
      const rawDisk = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
        plugins: Array<{ id: string }>
        bundledEnabledOverrides?: Record<string, boolean>
      }
      expect(rawDisk.plugins.find(p => p.id === 'fy1.platform-new')).toBeUndefined()
      expect(rawDisk.bundledEnabledOverrides).toEqual({ 'fy1.platform-new': false })
    } finally {
      await slotB1.dispose()
    }

    // Case (a): Early clean shutdown + Slot B restarts verifying -> fy1.platform-new MUST stay disabled & spawn no worker!
    const workersRestart: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const slotB2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(workersRestart),
    })
    try {
      await slotB2.start()
      expect(slotB2.snapshot().plugins.find(p => p.id === 'fy1.platform-new')?.enabled).toBe(false)
      expect(workersRestart.some(w => w.pluginId === 'fy1.platform-new')).toBe(false)
    } finally {
      await slotB2.dispose()
    }

    // Case (b): Rollback to Slot A (no staged path in plugins[]!) -> then re-upgrade to Slot B and commit!
    const slotARollback = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotARollback.start()
      expect(slotARollback.snapshot().plugins.find(p => p.id === 'fy1.platform-new')).toBeUndefined()
    } finally {
      await slotARollback.dispose()
    }

    const slotBCommit = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await slotBCommit.start()
      expect(slotBCommit.snapshot().plugins.find(p => p.id === 'fy1.platform-new')?.enabled).toBe(false)
      await slotBCommit.commitPendingBundledTx()
      const committedDisk = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as {
        plugins: Array<{ id: string; enabled: boolean }>
        bundledEnabledOverrides?: Record<string, boolean>
      }
      expect(committedDisk.plugins.find(p => p.id === 'fy1.platform-new')?.enabled).toBe(false)
      expect(committedDisk.bundledEnabledOverrides).toBeUndefined()
    } finally {
      await slotBCommit.dispose()
    }
  })

  it('14. [B2] treats saveRegistry() as irreversible commit boundary when pending-bundled-staging.json update fails post-commit', async () => {
    const userDataDir = makeTempDir('fy1-b14-ud-')
    const registryPath = path.join(userDataDir, 'plugins', 'registry.json')

    const slotABundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])
    const slotBBundled = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.1.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.1.0' },
    ])
    const manualHotfixZip = buildPluginPackageZip({
      id: 'fy1.platform-bilibili',
      name: 'B站手动热修复',
      version: '1.2.0',
      frontendCode: 'export const committed = true;',
    })

    // Seed Slot A 1.0.0
    const mA = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try { await mA.start() } finally { await mA.dispose() }

    // Boot Slot B verifying with BOTH plugins pending in pendingVerifyingBundled!
    const mB = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    let committedHotfixDir = ''
    try {
      await mB.start()
      // Fail ONLY the post-commit pending-bundled-staging.json write (NOT registry.json)!
      const origSave = PrivateJsonStore.prototype.save
      const saveSpy = vi.spyOn(PrivateJsonStore.prototype, 'save').mockImplementation(function (this: unknown, value: unknown) {
        const rec = value as { stagedDirs?: unknown }
        if (rec && typeof rec === 'object' && Array.isArray(rec.stagedDirs)) {
          throw new Error('injected-staging-file-write-failure')
        }
        return origSave.call(this as PrivateJsonStore<unknown>, value)
      })
      try {
        const installed = await mB.installPackageBuffer(manualHotfixZip)
        expect(installed).toMatchObject({ id: 'fy1.platform-bilibili', version: '1.2.0', origin: 'user' })
        committedHotfixDir = installed.sourcePath
      } finally {
        saveSpy.mockRestore()
      }

      // Memory, on-disk registry.json, AND committed install directory MUST ALL stay consistent & intact!
      expect(fs.existsSync(path.join(committedHotfixDir, 'plugin.json'))).toBe(true)
      expect(fs.existsSync(path.join(committedHotfixDir, 'frontend.mjs'))).toBe(true)
      const disk = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as { plugins: Array<{ id: string; path: string; origin?: string }> }
      const biliDisk = disk.plugins.find(p => p.id === 'fy1.platform-bilibili')!
      expect(biliDisk.origin).toBe('user')
      expect(path.resolve(userDataDir, 'plugins', 'installed', biliDisk.path)).toBe(committedHotfixDir)
    } finally {
      await mB.dispose()
    }

    // Restart loads the committed 1.2.0 manual install cleanly!
    const mRestart = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await mRestart.start()
      expect(mRestart.snapshot().plugins.find(p => p.id === 'fy1.platform-bilibili')).toMatchObject({
        version: '1.2.0',
        origin: 'user',
        sourcePath: committedHotfixDir,
        status: 'enabled',
      })
    } finally {
      await mRestart.dispose()
    }
  })

  it('15. [B3] protects active dev directories when overlapping current installed dir, verifying previous dir, or nested subdir', async () => {
    const userDataDir = makeTempDir('fy1-b15-ud-')

    // Case (a): dev dir points directly to current installed version dir
    const pkgA = buildPluginPackageZip({
      id: 'fy1.overlap-a',
      name: 'Overlap A',
      version: '1.0.0',
      frontendCode: 'export const a = 1;',
    })
    // Case (c): dev dir is a nested subdir inside installed version dir
    const pkgC = buildPluginPackageZip({
      id: 'fy1.overlap-c',
      name: 'Overlap C',
      version: '1.0.0',
      frontendCode: 'export const c = 1;',
    })
    // Case (b): verifying previous Slot A dir for fy1.overlap-b
    const slotABundled = createBundledPluginsFixture([
      { slug: 'overlap-b', id: 'fy1.overlap-b', name: 'Overlap B', version: '1.0.0', frontendCode: 'export const b = 1;' },
    ])
    const slotBBundled = createBundledPluginsFixture([
      { slug: 'overlap-b', id: 'fy1.overlap-b', name: 'Overlap B', version: '1.1.0', frontendCode: 'export const b = 2;' },
    ])

    let bV1Dir = ''
    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotABundled,
      coreBootContext: { phase: 'committed', activeSlot: 'a', version: '0.9.2' },
      forkWorker: createFakeWorkerFactory(),
    })
    let aDir = ''
    let cNestedDir = ''
    try {
      await m1.start()
      bV1Dir = m1.snapshot().plugins.find(p => p.id === 'fy1.overlap-b')!.sourcePath
      aDir = (await m1.installPackageBuffer(pkgA)).sourcePath
      const cDir = (await m1.installPackageBuffer(pkgC)).sourcePath

      // Add local developer edits in (a) current dir and create nested dev plugin inside (c) dir.
      fs.writeFileSync(path.join(aDir, 'local-edit.txt'), 'keep-a')
      cNestedDir = path.join(cDir, 'nested-dev')
      fs.mkdirSync(cNestedDir, { recursive: true })
      fs.writeFileSync(path.join(cNestedDir, 'plugin.json'), JSON.stringify({
        schemaVersion: 1,
        apiVersion: 1,
        id: 'fy1.overlap-c',
        name: 'Nested Dev C',
        version: '1.0.1',
        frontend: 'frontend.mjs',
      }))
      fs.writeFileSync(path.join(cNestedDir, 'frontend.mjs'), 'export const nested = true;')
      fs.writeFileSync(path.join(cNestedDir, 'local-edit.txt'), 'keep-c')

      // Take over (a) and (c) as dev directories -> files MUST stay 100% untouched!
      await m1.loadDevDirectory(aDir)
      await m1.loadDevDirectory(cNestedDir)
      expect(fs.readFileSync(path.join(aDir, 'local-edit.txt'), 'utf8')).toBe('keep-a')
      expect(fs.existsSync(path.join(aDir, 'plugin.json'))).toBe(true)
      expect(fs.readFileSync(path.join(cNestedDir, 'local-edit.txt'), 'utf8')).toBe('keep-c')
      expect(fs.existsSync(path.join(cNestedDir, 'plugin.json'))).toBe(true)
    } finally {
      await m1.dispose()
    }

    // Case (b): Slot B verifying upgrades fy1.overlap-b (retaining bV1Dir as previousDiskRecord),
    // then developer loads bV1Dir as dev dir -> bV1Dir MUST NOT be pruned!
    fs.writeFileSync(path.join(bV1Dir, 'local-edit.txt'), 'keep-b')
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: slotBBundled,
      coreBootContext: { phase: 'verifying', activeSlot: 'b', version: '0.9.3' },
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m2.start()
      expect(m2.snapshot().plugins.find(p => p.id === 'fy1.overlap-b')?.version).toBe('1.1.0')
      await m2.loadDevDirectory(bV1Dir)
      expect(fs.readFileSync(path.join(bV1Dir, 'local-edit.txt'), 'utf8')).toBe('keep-b')
      expect(fs.existsSync(path.join(bV1Dir, 'plugin.json'))).toBe(true)
    } finally {
      await m2.dispose()
    }
  })

  it('16. [NB2] keeps registryRecovered lock intact when batch restoreBundledPlugins runs with missing, corrupt, or empty manifest', async () => {
    for (const mode of ['missing', 'corrupt', 'empty'] as const) {
      const userDataDir = makeTempDir(`fy1-b16-${mode}-ud-`)
      const pluginsDir = path.join(userDataDir, 'plugins')
      fs.mkdirSync(pluginsDir, { recursive: true })
      fs.writeFileSync(path.join(pluginsDir, 'registry.json'), '{corrupt')

      const bundledDir = makeTempDir(`fy1-b16-${mode}-bd-`)
      if (mode === 'corrupt') {
        fs.writeFileSync(path.join(bundledDir, 'manifest.json'), '{bad-json')
      } else if (mode === 'empty') {
        fs.writeFileSync(path.join(bundledDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, plugins: [] }))
      }

      const manager = new PluginManager({
        userDataDir,
        workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
        bundledPluginsDir: bundledDir,
        forkWorker: createFakeWorkerFactory(),
      })
      try {
        await manager.start()
        expect(manager.snapshot().registryRecovered).toBe(true)
        const res = await manager.restoreBundledPlugins()
        expect(res.restored).toEqual([])
        expect(res.snapshot.registryRecovered).toBe(true)
      } finally {
        await manager.dispose()
      }
    }
  })

  it('17. [NB3] rolls back dismissedBundled and continues batch restore when clearing dismissed fails on an already-installed skipped plugin', async () => {
    const userDataDir = makeTempDir('fy1-b17-ud-')
    const devDirA = createDevPluginDir('fy1.platform-bilibili')
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站', version: '1.0.0' },
      { slug: 'platform-huya', id: 'fy1.platform-huya', name: '虎牙', version: '1.0.0' },
    ])

    // Seed both -> uninstall both (both dismissed) -> load dev dir for Bilibili (still dismissed + source === 'dev').
    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(),
    })
    try {
      await m1.start()
      await m1.uninstallPlugin('fy1.platform-bilibili')
      await m1.uninstallPlugin('fy1.platform-huya')
      await m1.loadDevDirectory(devDirA)
      expect(m1.snapshot().bundledPlugins?.find(b => b.id === 'fy1.platform-bilibili')?.dismissed).toBe(true)

      // Inject a single saveRegistry() failure on the skipped Bilibili clearDismissed call!
      const origSave = PrivateJsonStore.prototype.save
      let failedOnce = false
      const saveSpy = vi.spyOn(PrivateJsonStore.prototype, 'save').mockImplementation(function (this: unknown, value: unknown) {
        if (!failedOnce) {
          failedOnce = true
          throw new Error('injected-dismissed-clear-write-failure')
        }
        return origSave.call(this as PrivateJsonStore<unknown>, value)
      })
      try {
        const res = await m1.restoreBundledPlugins()
        // Bilibili failed cleanly with rolled-back dismissed: true, while Huya STILL restored cleanly!
        expect(res.failed).toHaveLength(1)
        expect(res.failed[0]!.id).toBe('fy1.platform-bilibili')
        expect(res.restored).toEqual(['fy1.platform-huya'])
        expect(res.snapshot.plugins.map(p => p.id).sort()).toEqual(['fy1.platform-bilibili', 'fy1.platform-huya'])
        expect(res.snapshot.bundledPlugins?.find(b => b.id === 'fy1.platform-bilibili')?.dismissed).toBe(true)
        expect(res.snapshot.bundledPlugins?.find(b => b.id === 'fy1.platform-huya')?.dismissed).toBe(false)
      } finally {
        saveSpy.mockRestore()
      }
    } finally {
      await m1.dispose()
    }
  })

  it('18. [Track3] seeds and restores bundled platform plugins (including those with frontend UI slots) as dormant (0 idle workers), wakes lazily on RPC invoke, and keeps non-platform plugins eager', async () => {
    const userDataDir = makeTempDir('fy1-b18-ud-')
    const biliPlatformZip = buildPluginPackageZip({
      id: 'fy1.platform-bilibili',
      name: 'B站平台',
      version: '1.0.0',
      backendCode: 'export function activate() {}',
      platforms: [{ id: 'bilibili', label: '哔哩哔哩', domains: ['live.bilibili.com'], capabilities: ['stream'] }],
    })
    const douyuPlatformZip = buildPluginPackageZip({
      id: 'fy1.platform-douyu',
      name: '斗鱼平台',
      version: '1.0.0',
      backendCode: 'export function activate() {}',
      frontendCode: 'export function activate() {}',
      platforms: [{ id: 'douyu', label: '斗鱼', domains: ['douyu.com'], capabilities: ['stream', 'gift'] }],
    })
    const uiPluginZip = buildPluginPackageZip({
      id: 'fy1.ui-helper',
      name: '前端助手',
      version: '1.0.0',
      backendCode: 'export function activate() {}',
      frontendCode: 'export function activate() {}',
    })
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-bilibili', id: 'fy1.platform-bilibili', name: 'B站平台', version: '1.0.0', archive: biliPlatformZip },
      { slug: 'platform-douyu', id: 'fy1.platform-douyu', name: '斗鱼平台', version: '1.0.0', archive: douyuPlatformZip },
      { slug: 'ui-helper', id: 'fy1.ui-helper', name: '前端助手', version: '1.0.0', archive: uiPluginZip },
    ])

    const workers: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: createFakeWorkerFactory(workers),
    })
    try {
      // Static catalog barrier is deferred until prepareStaticCatalog() / start() runs.
      expect(manager.platformHost.isCatalogPrepared()).toBe(false)
      await manager.prepareStaticCatalog()
      expect(manager.platformHost.isCatalogPrepared()).toBe(true)
      expect(workers).toHaveLength(0)
      expect(manager.platformHost.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('dormant')
      expect(manager.platformHost.getPlatformCatalog().find(p => p.id === 'douyu')?.state).toBe('dormant')

      // start() spawns ONLY eager non-platform plugin; platform plugins (with or without frontend) stay dormant!
      await manager.start()
      expect(workers.map(w => w.pluginId)).toEqual(['fy1.ui-helper'])
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.platform-bilibili')).toMatchObject({
        enabled: true,
        status: 'enabled',
        hostState: 'idle',
      })
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')).toMatchObject({
        enabled: true,
        status: 'enabled',
        hasFrontend: true,
        hostState: 'idle',
      })
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.ui-helper')).toMatchObject({
        enabled: true,
        status: 'enabled',
        hostState: 'running',
      })

      // First RPC invoke (e.g. NativeGiftPanel opening on a Douyu room) lazily wakes ONLY fy1.platform-douyu (single-flight)!
      const [rpcA, rpcB] = await Promise.all([
        manager.invokePlugin('fy1.platform-douyu', 'getInventory', { accountId: 'acc-1', room: '6657' }),
        manager.invokePlugin('fy1.platform-douyu', 'getGiftBalance', { accountId: 'acc-1', room: '6657' }),
      ])
      expect(rpcA.ok).toBe(true)
      expect(rpcB.ok).toBe(true)
      expect(workers.map(w => w.pluginId)).toEqual(['fy1.ui-helper', 'fy1.platform-douyu'])
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')?.hostState).toBe('running')

      // Uninstall & restore bundled platform plugin -> stays dormant with 0 extra worker spawn!
      await manager.uninstallPlugin('fy1.platform-bilibili', false)
      expect(manager.platformHost.isPluginOwned('bilibili')).toBe(false)
      const restored = await manager.restoreBundledPlugins('fy1.platform-bilibili')
      expect(restored.restored).toEqual(['fy1.platform-bilibili'])
      expect(manager.platformHost.getPlatformCatalog().find(p => p.id === 'bilibili')?.state).toBe('dormant')
      expect(workers.map(w => w.pluginId)).toEqual(['fy1.ui-helper', 'fy1.platform-douyu'])
    } finally {
      await manager.dispose()
    }
  })

  it('19. auto-upgrades pre-migration 1.0.0 backend-only fy1.platform-douyu to 1.0.1 with frontend gift slot while keeping cold boot dormant (0 workers)', async () => {
    const userDataDir = makeTempDir('fy1-b19-ud-')
    const legacyV100Zip = buildPluginPackageZip({
      id: 'fy1.platform-douyu',
      name: '斗鱼平台插件',
      version: '1.0.0',
      backendCode: 'export function activate() {}',
      platforms: [{ id: 'douyu', label: '斗鱼', domains: ['douyu.com'], capabilities: ['stream', 'danmaku'] }],
    })
    const bundledV100Dir = createBundledPluginsFixture([
      { slug: 'platform-douyu', id: 'fy1.platform-douyu', name: '斗鱼平台插件', version: '1.0.0', archive: legacyV100Zip },
    ])

    // Boot 1: install pre-migration 1.0.0 (no frontend, no gift capability).
    const workers1: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const m1 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV100Dir,
      forkWorker: createFakeWorkerFactory(workers1),
    })
    try {
      await m1.start()
      expect(workers1).toHaveLength(0)
      expect(m1.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')).toMatchObject({
        version: '1.0.0',
        hasFrontend: false,
        hostState: 'idle',
      })
    } finally {
      await m1.dispose()
    }

    // Boot 2: upgrade host with bundled 1.0.1 (adds frontend.mjs + gift capability).
    const upgradedV101Zip = buildPluginPackageZip({
      id: 'fy1.platform-douyu',
      name: '斗鱼平台插件',
      version: '1.0.1',
      backendCode: 'export function activate() {}',
      frontendCode: 'export function activate() {}',
      platforms: [{ id: 'douyu', label: '斗鱼', domains: ['douyu.com'], capabilities: ['stream', 'danmaku', 'gift'] }],
    })
    const bundledV101Dir = createBundledPluginsFixture([
      { slug: 'platform-douyu', id: 'fy1.platform-douyu', name: '斗鱼平台插件', version: '1.0.1', archive: upgradedV101Zip },
    ])
    const workers2: Array<{ pluginId?: string; worker: FakeWorker }> = []
    const m2 = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledV101Dir,
      forkWorker: createFakeWorkerFactory(workers2),
    })
    try {
      await m2.start()
      // Upgraded automatically to 1.0.1 with frontend + gift capability, yet STILL 0 workers at cold boot!
      expect(workers2).toHaveLength(0)
      const upgraded = m2.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')
      expect(upgraded).toMatchObject({
        version: '1.0.1',
        hasFrontend: true,
        frontendEntry: 'frontend.mjs',
        hostState: 'idle',
      })
      expect(m2.platformHost.getPlatformCatalog().find(p => p.id === 'douyu')).toMatchObject({
        state: 'dormant',
        capabilities: ['stream', 'danmaku', 'gift'],
      })

      // First gift RPC lazily wakes the upgraded 1.0.1 worker cleanly.
      const res = await m2.invokePlugin('fy1.platform-douyu', 'getInventory', { accountId: 'acc-1', room: '6979222' })
      expect(res.ok).toBe(true)
      expect(workers2.map(w => w.pluginId)).toEqual(['fy1.platform-douyu'])
      expect(m2.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')?.hostState).toBe('running')
    } finally {
      await m2.dispose()
    }
  })

  it('20. delivers emitHostEvent to workers mid-activate (starting) so room/account transitions are never dropped before hostState becomes running', async () => {
    const userDataDir = makeTempDir('fy1-b20-ud-')
    const douyuZip = buildPluginPackageZip({
      id: 'fy1.platform-douyu',
      name: '斗鱼平台插件',
      version: '1.0.1',
      backendCode: 'export function activate() {}',
      frontendCode: 'export function activate() {}',
      platforms: [{ id: 'douyu', label: '斗鱼', domains: ['douyu.com'], capabilities: ['stream', 'gift'] }],
    })
    const bundledDir = createBundledPluginsFixture([
      { slug: 'platform-douyu', id: 'fy1.platform-douyu', name: '斗鱼平台插件', version: '1.0.1', archive: douyuZip },
    ])

    let releaseLoad!: () => void
    let loadReceived!: () => void
    const loadArrived = new Promise<void>((resolve) => { loadReceived = resolve })
    let latestObservedRoom = '6979222'

    const manager = new PluginManager({
      userDataDir,
      workerEntryPath: path.join(userDataDir, 'plugin-worker.cjs'),
      bundledPluginsDir: bundledDir,
      forkWorker: () => {
        const w = new FakeWorker((self, msg) => {
          if (msg.type === 'load' && typeof msg.requestId === 'string') {
            // Simulate plugin inside activate(): already read initial snapshot room 6979222, waiting to finish activate().
            const reqId = msg.requestId
            releaseLoad = () => {
              self.emitMessage({ type: 'reply', requestId: reqId, ok: true, value: { loaded: true } })
            }
            loadReceived()
            return
          }
          if (msg.type === 'host-event' && msg.topic === 'douyu:tasks') {
            const snap = (msg.data as { snapshot?: { currentRoom?: string } })?.snapshot
            if (snap?.currentRoom) latestObservedRoom = snap.currentRoom
            return
          }
          if (msg.type === 'invoke' && typeof msg.requestId === 'string') {
            self.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { room: latestObservedRoom } })
            return
          }
          if (msg.type === 'shutdown' && typeof msg.requestId === 'string') {
            self.emitMessage({ type: 'reply', requestId: msg.requestId, ok: true, value: { stopped: true } })
            queueMicrotask(() => self.emitExit(0))
          }
        })
        queueMicrotask(() => w.emitMessage({ type: 'ready' }))
        return w
      },
    })

    try {
      await manager.start()
      // Trigger lazy activation via first gift RPC.
      const invokePromise = manager.invokePlugin('fy1.platform-douyu', 'getInventory', { accountId: 'acc-1' })
      await loadArrived

      // Worker is STILL in `starting` state mid-activate()!
      expect(manager.snapshot().plugins.find(p => p.id === 'fy1.platform-douyu')?.hostState).toBe('starting')

      // Host broadcasts a room switch BEFORE activate() finishes.
      manager.emitHostEvent('douyu:tasks', {
        roomEpoch: 2,
        writeEpoch: 2,
        snapshot: { activeAccountId: 'acc-1', currentRoom: '288016' },
      })

      // Finish activate() and verify the VERY FIRST gift RPC immediately sees room 288016!
      releaseLoad()
      const res = await invokePromise
      expect(res.ok).toBe(true)
      expect(res.ok ? res.value : null).toEqual({ room: '288016' })
    } finally {
      await manager.dispose()
    }
  })
})
