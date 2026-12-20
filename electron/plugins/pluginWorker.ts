/**
 * Single UtilityProcess Node backend runtime for Fy1Sync open plugins.
 * Runs full Node.js ESM/CJS plugin modules in a dedicated child process so plugins
 * enjoy unrestricted capability while live playback and hot-reload stay isolated.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type {
  DouyuGiftPriceItem,
  DouyuVersionedAccountsSnapshot,
  DouyuVersionedTasksSnapshot,
  DouyuWriteLeaseAcquireResult,
  DouyuWriteLeaseContext,
  DouyuWriteLeaseStatus,
  PluginBackendContext,
  PluginBackendModule,
  PluginManifest,
  PluginNetRequest,
  PluginNetResponse,
} from '../../packages/plugin-sdk'

interface WorkerParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type MainToWorkerMessage =
  | { type: 'load'; requestId: string; pluginId: string; entryPath: string; dataDir: string; manifest: PluginManifest }
  | { type: 'unload'; requestId: string; pluginId: string }
  | { type: 'invoke'; requestId: string; pluginId: string; method: string; args: unknown }
  | { type: 'host-event'; topic: string; data: unknown }
  | { type: 'host-reply'; requestId: string; ok: boolean; value?: unknown; code?: string; message?: string; dispatched?: boolean }
  | { type: 'shutdown'; requestId: string }

interface LoadedPlugin {
  readonly pluginId: string
  readonly module: PluginBackendModule
  readonly handlers: Map<string, (args: unknown) => Promise<unknown> | unknown>
  readonly hostListeners: Map<string, Set<(data: unknown) => void>>
}

const port = (process as unknown as { parentPort?: WorkerParentPort }).parentPort
if (!port) {
  throw new Error('plugin-worker must be launched via Electron utilityProcess.fork')
}

const plugins = new Map<string, LoadedPlugin>()
const pendingHostCalls = new Map<string, {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}>()

function post(message: unknown): void {
  port!.postMessage(message)
}

function callHost<T = unknown>(method: string, args?: unknown): Promise<T> {
  const requestId = randomUUID()
  return new Promise<T>((resolve, reject) => {
    pendingHostCalls.set(requestId, {
      resolve: value => resolve(value as T),
      reject,
    })
    post({ type: 'host-call', requestId, method, args })
  })
}

function createPluginStorage(dataDir: string): PluginBackendContext['storage'] {
  const resolveFile = (relativeFile: string): string => {
    const cleaned = relativeFile.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleaned || cleaned.includes('..') || cleaned.includes(':')) {
      throw new Error(`Invalid storage path: ${relativeFile}`)
    }
    const base = path.resolve(dataDir)
    const full = path.resolve(base, cleaned)
    const rel = path.relative(base, full)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Storage path escapes plugin data directory: ${relativeFile}`)
    }
    return full
  }

  return {
    dir: dataDir,
    async readJson<T = unknown>(relativeFile: string): Promise<T | undefined> {
      const target = resolveFile(relativeFile)
      if (!fs.existsSync(target)) return undefined
      const text = await fs.promises.readFile(target, 'utf8')
      return JSON.parse(text) as T
    },
    async writeJson(relativeFile: string, value: unknown): Promise<void> {
      const target = resolveFile(relativeFile)
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      const tmp = `${target}.${randomUUID()}.tmp`
      const text = JSON.stringify(value)
      await fs.promises.writeFile(tmp, text, 'utf8')
      await fs.promises.rename(tmp, target)
    },
    async quarantineCorrupt(relativeFile: string): Promise<string | null> {
      try {
        const target = resolveFile(relativeFile)
        if (!fs.existsSync(target)) return null
        const backupName = `${path.basename(target)}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
        const backupPath = path.join(path.dirname(target), backupName)
        await fs.promises.rename(target, backupPath)
        return backupName
      } catch {
        return null
      }
    },
  }
}

const leaseSignalCleanups = new Map<string, () => void>()

function createContext(entry: LoadedPlugin, dataDir: string, manifest: PluginManifest): PluginBackendContext {
  const { pluginId } = entry
  return {
    pluginId,
    version: manifest.version,
    dataDir,
    manifest,
    handle(method, handler) {
      entry.handlers.set(method, handler as (args: unknown) => Promise<unknown> | unknown)
      return () => {
        if (entry.handlers.get(method) === handler) entry.handlers.delete(method)
      }
    },
    emit(topic, data) {
      post({ type: 'plugin-event', pluginId, topic, data })
    },
    onHostEvent(topic, listener) {
      let set = entry.hostListeners.get(topic)
      if (!set) {
        set = new Set()
        entry.hostListeners.set(topic, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    log: {
      info: (message, detail) => post({ type: 'log', pluginId, level: 'info', message, detail }),
      warn: (message, detail) => post({ type: 'log', pluginId, level: 'warn', message, detail }),
      error: (message, detail) => post({ type: 'log', pluginId, level: 'error', message, detail }),
    },
    storage: createPluginStorage(dataDir),
    net: {
      async request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse> {
        if (signal?.aborted) {
          const err = new Error('请求已取消') as Error & { code?: string; dispatched?: boolean }
          err.code = 'aborted'
          err.dispatched = false
          throw err
        }
        const requestId = input.requestId ?? randomUUID()
        const onAbort = () => {
          void callHost('net.abort', { requestId }).catch(() => {})
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          return await callHost<PluginNetResponse>('net.request', { ...input, requestId })
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      },
    },
    douyu: {
      getAccountsSnapshot: () => callHost<DouyuVersionedAccountsSnapshot>('douyu.getAccountsSnapshot'),
      getTasksSnapshot: () => callHost<DouyuVersionedTasksSnapshot>('douyu.getTasksSnapshot'),
      isAccountReady: (accountId) => callHost<{ ready: boolean; accountEpoch: number }>('douyu.isAccountReady', { accountId }),
      getCookieHeader: (accountId, url) => callHost<string | null>('douyu.getCookieHeader', { accountId, url }),
      resolveRoom: (input) => callHost('douyu.resolveRoom', { input }),
      readFollowedRooms: (accountId) => callHost('douyu.readFollowedRooms', { accountId }),
      inspectBalance: (accountId, room) => callHost('douyu.inspectBalance', { accountId, room }),
      readBadgeAges: (accountId) => callHost('douyu.readBadgeAges', { accountId }),
      reportGiftPrices: (room, prices: readonly DouyuGiftPriceItem[]) =>
        callHost<void>('douyu.reportGiftPrices', { room, prices }),
      readLegacyAutomations: () => callHost('douyu.readLegacyAutomations'),
      async acquireWriteLease(context: DouyuWriteLeaseContext, signal?: AbortSignal): Promise<DouyuWriteLeaseAcquireResult> {
        if (signal?.aborted) return { status: 'cancelled', operationId: '' }
        const result = await callHost<DouyuWriteLeaseAcquireResult>('douyu.acquireWriteLease', { context })
        if (signal?.aborted && result.status === 'granted') {
          await callHost('douyu.cancelWriteLease', { operationId: result.operationId }).catch(() => {})
          return { status: 'cancelled', operationId: result.operationId }
        }
        if (signal && result.status === 'granted') {
          const onAbort = () => {
            leaseSignalCleanups.delete(result.leaseId)
            void callHost('douyu.cancelWriteLease', { operationId: result.operationId }).catch(() => {})
          }
          signal.addEventListener('abort', onAbort, { once: true })
          leaseSignalCleanups.set(result.leaseId, () => signal.removeEventListener('abort', onAbort))
        }
        return result
      },
      cancelWriteLease: (operationId) => callHost('douyu.cancelWriteLease', { operationId }),
      releaseWriteLease: (leaseId) => {
        const cleanup = leaseSignalCleanups.get(leaseId)
        if (cleanup) {
          leaseSignalCleanups.delete(leaseId)
          cleanup()
        }
        return callHost('douyu.releaseWriteLease', { leaseId })
      },
      getWriteLeaseStatus: (operationId) => callHost<DouyuWriteLeaseStatus | null>('douyu.getWriteLeaseStatus', { operationId }),
    },
  }
}

async function handleLoad(msg: Extract<MainToWorkerMessage, { type: 'load' }>): Promise<void> {
  try {
    const existing = plugins.get(msg.pluginId)
    if (existing) {
      await unloadPlugin(msg.pluginId)
    }
    const moduleUrl = `${pathToFileURL(msg.entryPath).href}?t=${Date.now()}`
    const imported = await import(moduleUrl) as Partial<PluginBackendModule> & { default?: Partial<PluginBackendModule> }
    const mod: Partial<PluginBackendModule> = typeof imported.activate === 'function'
      ? imported
      : imported.default ?? {}
    if (typeof mod.activate !== 'function') {
      throw new Error('插件后端入口未导出 activate(ctx) 函数')
    }
    const entry: LoadedPlugin = {
      pluginId: msg.pluginId,
      module: mod as PluginBackendModule,
      handlers: new Map(),
      hostListeners: new Map(),
    }
    plugins.set(msg.pluginId, entry)
    try {
      await fs.promises.mkdir(msg.dataDir, { recursive: true })
      const ctx = createContext(entry, msg.dataDir, msg.manifest)
      await entry.module.activate(ctx)
    } catch (error) {
      plugins.delete(msg.pluginId)
      throw error
    }
    post({ type: 'reply', requestId: msg.requestId, ok: true, value: { loaded: true } })
  } catch (error) {
    post({
      type: 'reply',
      requestId: msg.requestId,
      ok: false,
      code: 'plugin-load-failed',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

async function unloadPlugin(pluginId: string): Promise<void> {
  const entry = plugins.get(pluginId)
  if (!entry) return
  plugins.delete(pluginId)
  entry.handlers.clear()
  entry.hostListeners.clear()
  if (typeof entry.module.deactivate === 'function') {
    try {
      await entry.module.deactivate()
    } catch (error) {
      post({
        type: 'log',
        pluginId,
        level: 'warn',
        message: '插件停用清理时抛出异常',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

async function handleInvoke(msg: Extract<MainToWorkerMessage, { type: 'invoke' }>): Promise<void> {
  const entry = plugins.get(msg.pluginId)
  if (!entry) {
    post({ type: 'reply', requestId: msg.requestId, ok: false, code: 'plugin-not-active', message: '插件未运行或未加载后端模块' })
    return
  }
  const handler = entry.handlers.get(msg.method)
  if (!handler) {
    post({ type: 'reply', requestId: msg.requestId, ok: false, code: 'method-not-found', message: `插件未注册接口: ${msg.method}` })
    return
  }
  try {
    const value = await handler(msg.args)
    post({ type: 'reply', requestId: msg.requestId, ok: true, value })
  } catch (error) {
    const err = error as Error & { code?: string; detail?: unknown }
    post({
      type: 'reply',
      requestId: msg.requestId,
      ok: false,
      code: typeof err?.code === 'string' && err.code ? err.code : 'plugin-error',
      message: error instanceof Error ? error.message : String(error),
      ...(err?.detail !== undefined ? { detail: err.detail } : {}),
    })
  }
}

port.on('message', (event) => {
  const msg = event?.data as MainToWorkerMessage | undefined
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'host-reply') {
    const pending = pendingHostCalls.get(msg.requestId)
    if (!pending) return
    pendingHostCalls.delete(msg.requestId)
    if (msg.ok) {
      pending.resolve(msg.value)
    } else {
      const err = new Error(msg.message ?? '宿主调用失败') as Error & { code?: string; dispatched?: boolean }
      err.code = msg.code ?? 'host-error'
      if (msg.dispatched !== undefined) err.dispatched = msg.dispatched
      pending.reject(err)
    }
    return
  }

  if (msg.type === 'host-event') {
    for (const entry of plugins.values()) {
      const listeners = entry.hostListeners.get(msg.topic)
      if (!listeners) continue
      for (const listener of [...listeners]) {
        try { listener(msg.data) } catch { /* Isolate listener errors. */ }
      }
    }
    return
  }

  if (msg.type === 'load') {
    void handleLoad(msg)
    return
  }

  if (msg.type === 'unload') {
    void unloadPlugin(msg.pluginId).finally(() => {
      post({ type: 'reply', requestId: msg.requestId, ok: true, value: { unloaded: true } })
    })
    return
  }

  if (msg.type === 'invoke') {
    void handleInvoke(msg)
    return
  }

  if (msg.type === 'shutdown') {
    void (async () => {
      for (const pluginId of [...plugins.keys()]) {
        await unloadPlugin(pluginId)
      }
      post({ type: 'reply', requestId: msg.requestId, ok: true, value: { ok: true } })
      process.exit(0)
    })()
  }
})

process.on('uncaughtException', (error) => {
  post({
    type: 'log',
    pluginId: 'host',
    level: 'error',
    message: '插件后端子进程发生未捕获异常',
    detail: error instanceof Error ? (error.stack ?? error.message) : String(error),
  })
  process.exit(1)
})

process.on('unhandledRejection', (reason) => {
  post({
    type: 'log',
    pluginId: 'host',
    level: 'error',
    message: '插件后端子进程发生未处理 Promise 拒绝',
    detail: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
  })
})

post({ type: 'ready' })
