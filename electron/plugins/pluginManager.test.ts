import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginManager, type PluginWorkerProcessLike } from './pluginManager'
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
