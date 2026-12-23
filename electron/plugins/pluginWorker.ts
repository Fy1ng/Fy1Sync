/**
 * UtilityProcess Node backend runtime for Fy1Sync open plugins.
 * Each enabled backend plugin runs in its own isolated UtilityProcess so a crash,
 * hot-reload, or disable of plugin A never disrupts plugin B's live streams,
 * danmaku sessions, sockets, or in-flight RPCs.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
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
  PluginDanmakuSessionEmitter,
  PluginManifest,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketAuthGuard,
  PluginNetSocketHandle,
  PluginNetSocketLeaseWriteResult,
  PluginNetSocketRequest,
  PluginNetSocketSendWithAuthResult,
  PluginNetStreamHandle,
  PluginNetStreamRequest,
  PluginPlatformAuthStatus,
  PluginPlatformProvider,
  PluginStreamResolveRequest,
  PluginYtDlpRunRequest,
  PluginYtDlpRunResult,
} from '../../packages/plugin-sdk'
import type { PlatformCallOperation, PluginPlatformDescriptor } from './platformHost'

interface WorkerParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type MainToWorkerMessage =
  | { type: 'load'; requestId: string; pluginId: string; entryPath: string; dataDir: string; manifest: PluginManifest }
  | { type: 'unload'; requestId: string; pluginId: string }
  | { type: 'invoke'; requestId: string; pluginId: string; method: string; args: unknown }
  | { type: 'host-event'; topic: string; data: unknown }
  | { type: 'host-reply'; requestId: string; ok: boolean; value?: unknown; code?: string; stage?: string; status?: number; source?: string; message?: string; dispatched?: boolean }
  | { type: 'platform-call'; requestId: string; platformId: string; operation: PlatformCallOperation; args: unknown }
  | { type: 'platform-cancel'; requestId: string }
  | { type: 'platform-danmaku-open'; requestId: string; platformId: string; sessionId: string; room: string }
  | { type: 'platform-danmaku-close'; requestId: string; platformId: string; sessionId: string }
  | { type: 'platform-danmaku-query'; requestId: string; platformId: string; sessionId: string; kind: string; args?: unknown }
  | {
      type: 'host-stream-chunk'
      requestId: string
      ok: boolean
      opened?: { streamId: string; status: number; ok: boolean; url: string; headers: Record<string, string> }
      done?: boolean
      chunk?: Uint8Array
      code?: string
      message?: string
    }
  | {
      type: 'host-ws-event'
      requestId?: string
      socketId?: string
      kind: 'opened' | 'open' | 'message' | 'close' | 'error' | 'open-error'
      data?: string | Uint8Array
      code?: number
      reason?: string
      wasClean?: boolean
      message?: string
    }
  | { type: 'shutdown'; requestId: string }

interface LoadedPlugin {
  readonly pluginId: string
  readonly module: PluginBackendModule
  readonly handlers: Map<string, (args: unknown) => Promise<unknown> | unknown>
  readonly hostListeners: Map<string, Set<(data: unknown) => void>>
  readonly platforms: Map<string, PluginPlatformProvider>
  readonly danmakuSessions: Map<string, { platformId: string; provider: PluginPlatformProvider }>
}

interface WorkerSocketRecord {
  readonly socketId: string
  closed: boolean
  opened: boolean
  readonly openListeners: Set<() => void>
  readonly messageListeners: Set<(data: string | Uint8Array) => void>
  readonly closeListeners: Set<(event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void>
  readonly errorListeners: Set<(message: string) => void>
}

const port = (process as unknown as { parentPort?: WorkerParentPort }).parentPort
if (!port) {
  throw new Error('plugin-worker must be launched via Electron utilityProcess.fork')
}

const plugins = new Map<string, LoadedPlugin>()
const platformsById = new Map<string, { pluginId: string; provider: PluginPlatformProvider }>()
const activePlatformControllers = new Map<string, AbortController>()
const activePlatformCallId = new AsyncLocalStorage<string>()

const pendingHostCalls = new Map<string, {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}>()

const pendingStreamRequests = new Map<string, {
  resolve: (msg: Extract<MainToWorkerMessage, { type: 'host-stream-chunk' }>) => void
  reject: (error: Error) => void
}>()

const pendingSocketOpens = new Map<string, {
  resolve: (socketId: string) => void
  reject: (error: Error) => void
}>()

const activeSockets = new Map<string, WorkerSocketRecord>()
const activeStreamIds = new Set<string>()
const abortedStreamOpenIds = new Set<string>()
const openingDanmakuSessions = new Set<string>()
const cancelledDanmakuSessions = new Set<string>()
const leaseSignalCleanups = new Map<string, () => void>()

function post(message: unknown): void {
  port!.postMessage(message)
}

function callHost<T = unknown>(method: string, args?: unknown): Promise<T> {
  const requestId = randomUUID()
  const parentCallId = activePlatformCallId.getStore()
  return new Promise<T>((resolve, reject) => {
    pendingHostCalls.set(requestId, {
      resolve: value => resolve(value as T),
      reject,
    })
    post({ type: 'host-call', requestId, method, args, ...(parentCallId ? { parentCallId } : {}) })
  })
}

function sendStreamRpc(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Extract<MainToWorkerMessage, { type: 'host-stream-chunk' }>> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('流式请求已取消'), { code: 'aborted' }))
  }
  const requestId = randomUUID()
  const parentCallId = activePlatformCallId.getStore()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pendingStreamRequests.delete(requestId)
      if (payload.type === 'host-stream-open') {
        abortedStreamOpenIds.add(requestId)
        post({ type: 'host-stream-open-abort', requestId })
      }
      reject(Object.assign(new Error('流式请求已取消'), { code: 'aborted' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    pendingStreamRequests.set(requestId, {
      resolve: msg => {
        signal?.removeEventListener('abort', onAbort)
        resolve(msg)
      },
      reject: err => {
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      },
    })
    post({ ...payload, requestId, ...(parentCallId ? { parentCallId } : {}) })
  })
}

function toSerializableDescriptor(provider: PluginPlatformProvider): PluginPlatformDescriptor {
  return {
    id: provider.id,
    label: provider.label,
    domains: provider.domains ? [...provider.domains] : [],
    mediaHosts: provider.mediaHosts ? [...provider.mediaHosts] : [],
    socketHosts: provider.socketHosts ? [...provider.socketHosts] : [],
    ...(provider.referer ? { referer: provider.referer } : {}),
    ...(provider.supportsRoomId !== undefined ? { supportsRoomId: provider.supportsRoomId } : {}),
    ...(provider.isFallback ? { isFallback: true } : {}),
    capabilities: [...provider.capabilities],
    methods: {
      matchInput: typeof provider.matchInput === 'function',
      resolveRoom: typeof provider.resolveRoom === 'function',
      resolveStream: typeof provider.resolveStream === 'function',
      danmaku: Boolean(provider.danmaku && typeof provider.danmaku.openSession === 'function'),
      danmakuQuery: Boolean(provider.danmaku && typeof provider.danmaku.querySession === 'function'),
      danmakuSend: Boolean(provider.danmakuSend && typeof provider.danmakuSend.send === 'function'),
      danmakuSendColors: Boolean(provider.danmakuSend && typeof provider.danmakuSend.getColors === 'function'),
      danmakuSendSetColor: Boolean(provider.danmakuSend && typeof provider.danmakuSend.setColor === 'function'),
      search: Boolean(provider.search && typeof provider.search.search === 'function'),
      roomMetadata: Boolean(provider.roomMetadata && typeof provider.roomMetadata.collect === 'function'),
      following: Boolean(provider.following && typeof provider.following.readFollowing === 'function'),
      followingStatus: Boolean(provider.following && typeof provider.following.getSourceStatus === 'function'),
      roomFeatures: Boolean(provider.roomFeatures && typeof provider.roomFeatures.handle === 'function'),
    },
  }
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
      async openStream(input: PluginNetStreamRequest, signal?: AbortSignal): Promise<PluginNetStreamHandle> {
        const openedMsg = await sendStreamRpc({ type: 'host-stream-open', input }, signal)
        if (!openedMsg.ok || !openedMsg.opened) {
          const err = new Error(openedMsg.message ?? '无法打开流式连接') as Error & { code?: string }
          err.code = openedMsg.code ?? 'stream-open-failed'
          throw err
        }
        const { streamId, status, ok, url, headers } = openedMsg.opened
        activeStreamIds.add(streamId)
        let closed = false
        let onAbort: (() => void) | undefined
        const close = () => {
          if (closed) return
          closed = true
          activeStreamIds.delete(streamId)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          post({ type: 'host-stream-close', streamId })
        }
        if (signal) {
          onAbort = () => close()
          if (signal.aborted) close()
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        return {
          streamId,
          status,
          ok,
          url,
          headers,
          async readChunk(): Promise<Uint8Array | null> {
            if (closed || signal?.aborted) return null
            const reply = await sendStreamRpc({ type: 'host-stream-pull', streamId }, signal)
            if (!reply.ok) {
              close()
              throw Object.assign(new Error(reply.message ?? '读取流式分片失败'), { code: reply.code ?? 'stream-read-failed' })
            }
            if (reply.done || !reply.chunk) {
              closed = true
              activeStreamIds.delete(streamId)
              if (signal && onAbort) signal.removeEventListener('abort', onAbort)
              return null
            }
            return reply.chunk instanceof Uint8Array ? reply.chunk : new Uint8Array(reply.chunk)
          },
          close,
        }
      },
      async openSocket(input: PluginNetSocketRequest): Promise<PluginNetSocketHandle> {
        const requestId = randomUUID()
        const socketId = await new Promise<string>((resolve, reject) => {
          pendingSocketOpens.set(requestId, { resolve, reject })
          post({ type: 'host-ws-open', requestId, input })
        })
        let rec = activeSockets.get(socketId)
        if (!rec) {
          rec = {
            socketId,
            closed: false,
            opened: false,
            openListeners: new Set(),
            messageListeners: new Set(),
            closeListeners: new Set(),
            errorListeners: new Set(),
          }
          activeSockets.set(socketId, rec)
        }
        const record = rec
        return {
          socketId,
          send(data: string | Uint8Array) {
            if (record.closed) return
            post({ type: 'host-ws-send', socketId, data })
          },
          async sendWithAuth(
            data: string | Uint8Array,
            guard: PluginNetSocketAuthGuard,
          ): Promise<PluginNetSocketSendWithAuthResult> {
            if (record.closed) {
              return { ok: false, code: 'socket-closed', message: '连接已关闭，未发送消息', dispatched: false }
            }
            return callHost<PluginNetSocketSendWithAuthResult>('socket-send-auth', { socketId, data, guard })
          },
          async sendWithLease(data: string | Uint8Array, leaseId: string): Promise<PluginNetSocketLeaseWriteResult> {
            if (record.closed) {
              return { ok: false, code: 'socket-closed', message: '连接已关闭，未发送请求', dispatched: false }
            }
            return callHost<PluginNetSocketLeaseWriteResult>('net.socketSendWithLease', { socketId, data, leaseId })
          },
          close(code?: number, reason?: string) {
            if (record.closed) return
            record.closed = true
            activeSockets.delete(socketId)
            post({ type: 'host-ws-close', socketId, ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) })
          },
          onOpen(listener) {
            if (record.opened) {
              queueMicrotask(() => {
                if (!record.closed) {
                  try { listener() } catch { /* Isolate listener errors. */ }
                }
              })
            }
            record.openListeners.add(listener)
            return () => { record.openListeners.delete(listener) }
          },
          onMessage(listener) {
            record.messageListeners.add(listener)
            return () => { record.messageListeners.delete(listener) }
          },
          onClose(listener) {
            record.closeListeners.add(listener)
            return () => { record.closeListeners.delete(listener) }
          },
          onError(listener) {
            record.errorListeners.add(listener)
            return () => { record.errorListeners.delete(listener) }
          },
        }
      },
    },
    auth: {
      getStatus: (platform) => callHost<PluginPlatformAuthStatus>('auth.getStatus', { platform }),
      getCookieHeader: (platform, url, options) => callHost<string | null>('auth.getCookieHeader', { platform, url, options }),
      getAuthorization: (platform, url) => callHost<string | null>('auth.getAuthorization', { platform, url }),
      getPlatformCredentials: <T = unknown>(platform: string, scope?: string) =>
        callHost<T | null>('auth.getPlatformCredentials', { platform, scope }),
    },
    tools: {
      async runYtDlp(input: PluginYtDlpRunRequest, signal?: AbortSignal): Promise<PluginYtDlpRunResult> {
        if (signal?.aborted) {
          throw Object.assign(new Error('yt-dlp 请求已取消'), { code: 'cancelled' })
        }
        const requestId = randomUUID()
        const onAbort = () => {
          void callHost('tools.abortYtDlp', { requestId }).catch(() => {})
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          return await callHost<PluginYtDlpRunResult>('tools.runYtDlp', { input, requestId })
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      },
    },
    platform: {
      register(provider: PluginPlatformProvider) {
        if (!provider || typeof provider.id !== 'string' || !provider.id) {
          throw new Error('无效的平台提供者')
        }
        entry.platforms.set(provider.id, provider)
        platformsById.set(provider.id, { pluginId, provider })
        post({ type: 'platform-register', descriptor: toSerializableDescriptor(provider) })
        return () => {
          if (entry.platforms.get(provider.id) === provider) {
            entry.platforms.delete(provider.id)
          }
          if (platformsById.get(provider.id)?.provider === provider) {
            platformsById.delete(provider.id)
          }
          post({ type: 'platform-unregister', platformId: provider.id })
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
      platforms: new Map(),
      danmakuSessions: new Map(),
    }
    plugins.set(msg.pluginId, entry)
    try {
      await fs.promises.mkdir(msg.dataDir, { recursive: true })
      const ctx = createContext(entry, msg.dataDir, msg.manifest)
      await entry.module.activate(ctx)
    } catch (error) {
      for (const platformId of [...entry.platforms.keys()]) {
        if (platformsById.get(platformId)?.pluginId === msg.pluginId) {
          platformsById.delete(platformId)
          post({ type: 'platform-unregister', platformId })
        }
      }
      entry.platforms.clear()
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
  for (const [sessionId, info] of [...entry.danmakuSessions.entries()]) {
    entry.danmakuSessions.delete(sessionId)
    try { await info.provider.danmaku?.closeSession(sessionId) } catch { /* Best-effort teardown. */ }
  }
  for (const platformId of [...entry.platforms.keys()]) {
    if (platformsById.get(platformId)?.pluginId === pluginId) {
      platformsById.delete(platformId)
    }
    post({ type: 'platform-unregister', platformId })
  }
  entry.platforms.clear()
  for (const controller of activePlatformControllers.values()) controller.abort()
  activePlatformControllers.clear()
  for (const streamId of [...activeStreamIds]) {
    activeStreamIds.delete(streamId)
    post({ type: 'host-stream-close', streamId })
  }
  for (const [socketId, rec] of [...activeSockets.entries()]) {
    rec.closed = true
    activeSockets.delete(socketId)
    post({ type: 'host-ws-close', socketId, code: 1001, reason: 'plugin-unloaded' })
  }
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

async function handlePlatformCall(msg: Extract<MainToWorkerMessage, { type: 'platform-call' }>): Promise<void> {
  const bound = platformsById.get(msg.platformId)
  if (!bound) {
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: 'platform-not-registered',
      message: `平台 ${msg.platformId} 未在插件进程中注册`,
    })
    return
  }
  const { provider } = bound
  const controller = new AbortController()
  activePlatformControllers.set(msg.requestId, controller)
  const args = (msg.args && typeof msg.args === 'object' ? msg.args : {}) as Record<string, unknown>

  try {
    const value = await activePlatformCallId.run(msg.requestId, async () => {
      switch (msg.operation) {
        case 'matchInput':
          if (!provider.matchInput) throw Object.assign(new Error('平台未实现 matchInput'), { code: 'not-available' })
          return await provider.matchInput(String(args.input ?? ''))
        case 'resolveRoom':
          if (!provider.resolveRoom) throw Object.assign(new Error('平台未实现 resolveRoom'), { code: 'not-available' })
          return await provider.resolveRoom(String(args.input ?? ''), controller.signal)
        case 'resolveStream':
          if (!provider.resolveStream) throw Object.assign(new Error('平台未实现 resolveStream'), { code: 'not-available' })
          return await provider.resolveStream(args as unknown as PluginStreamResolveRequest, controller.signal)
        case 'danmakuSend.getState':
          if (!provider.danmakuSend?.getState) throw Object.assign(new Error('平台未实现弹幕发送状态查询'), { code: 'not-available' })
          return await provider.danmakuSend.getState(args as { room?: string; refresh?: boolean }, controller.signal)
        case 'danmakuSend.send':
          if (!provider.danmakuSend?.send) throw Object.assign(new Error('平台未实现弹幕发送'), { code: 'not-available' })
          return await provider.danmakuSend.send(args, controller.signal)
        case 'danmakuSend.getColors':
          if (!provider.danmakuSend?.getColors) throw Object.assign(new Error('平台未实现弹幕颜色查询'), { code: 'not-available' })
          return await provider.danmakuSend.getColors(args as { room: string }, controller.signal)
        case 'danmakuSend.setColor':
          if (!provider.danmakuSend?.setColor) throw Object.assign(new Error('平台未实现弹幕颜色设置'), { code: 'not-available' })
          return await provider.danmakuSend.setColor(args as { room: string; color: number }, controller.signal)
        case 'search.search':
          if (!provider.search?.search) throw Object.assign(new Error('平台未实现搜索'), { code: 'not-available' })
          return await provider.search.search(args as { query: string; refresh?: boolean }, controller.signal)
        case 'roomMetadata.collect':
          if (!provider.roomMetadata?.collect) throw Object.assign(new Error('平台未实现房间资料读取'), { code: 'not-available' })
          return await provider.roomMetadata.collect(args as { input: string; roomId?: string; url?: string }, controller.signal)
        case 'following.getSourceStatus':
          if (!provider.following?.getSourceStatus) throw Object.assign(new Error('平台未实现关注状态查询'), { code: 'not-available' })
          return await provider.following.getSourceStatus(controller.signal)
        case 'following.readFollowing':
          if (!provider.following?.readFollowing) throw Object.assign(new Error('平台未实现关注读取'), { code: 'not-available' })
          return await provider.following.readFollowing(args as { accountId?: string; refresh?: boolean }, controller.signal)
        case 'roomFeatures.handle':
          if (!provider.roomFeatures?.handle) throw Object.assign(new Error('平台未实现房间扩展能力'), { code: 'not-available' })
          return await provider.roomFeatures.handle(String(args.kind ?? ''), args.args, controller.signal)
        default:
          throw Object.assign(new Error(`未知平台操作: ${String(msg.operation)}`), { code: 'not-available' })
      }
    })
    post({ type: 'platform-reply', requestId: msg.requestId, ok: true, value })
  } catch (error) {
    const err = error as Error & { code?: string; detail?: unknown }
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: controller.signal.aborted ? 'cancelled' : (typeof err?.code === 'string' && err.code ? err.code : 'plugin-error'),
      message: error instanceof Error ? error.message : String(error),
      ...(err?.detail !== undefined ? { detail: err.detail } : {}),
    })
  } finally {
    activePlatformControllers.delete(msg.requestId)
  }
}

async function handleDanmakuOpen(msg: Extract<MainToWorkerMessage, { type: 'platform-danmaku-open' }>): Promise<void> {
  const bound = platformsById.get(msg.platformId)
  const loaded = bound ? plugins.get(bound.pluginId) : undefined
  if (!bound || !loaded || !bound.provider.danmaku) {
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: 'not-available',
      message: '平台插件未提供弹幕接收能力',
    })
    return
  }
  const emit: PluginDanmakuSessionEmitter = {
    message(message, meta) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'message', payload: message, ...(meta ? { meta } : {}) })
    },
    messageMeta(meta) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'messageMeta', payload: meta })
    },
    observedMessage(message) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'observedMessage', payload: message })
    },
    signal(signal) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'signal', payload: signal })
    },
    state(state, detail) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'state', payload: { state, ...(detail !== undefined ? { detail } : {}) } })
    },
    extra(event, data) {
      post({ type: 'platform-danmaku-event', sessionId: msg.sessionId, kind: 'extra', payload: { event, data } })
    },
  }
  if (cancelledDanmakuSessions.delete(msg.sessionId)) {
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: 'cancelled',
      message: '弹幕会话已取消',
    })
    return
  }
  loaded.danmakuSessions.set(msg.sessionId, { platformId: msg.platformId, provider: bound.provider })
  openingDanmakuSessions.add(msg.sessionId)
  try {
    await bound.provider.danmaku.openSession({ sessionId: msg.sessionId, platform: msg.platformId, room: msg.room }, emit)
    if (cancelledDanmakuSessions.delete(msg.sessionId) || !loaded.danmakuSessions.has(msg.sessionId)) {
      loaded.danmakuSessions.delete(msg.sessionId)
      try {
        await bound.provider.danmaku.closeSession(msg.sessionId)
      } catch { /* Teardown is idempotent. */ }
      post({
        type: 'platform-reply',
        requestId: msg.requestId,
        ok: false,
        code: 'cancelled',
        message: '弹幕会话在打开期间已取消',
      })
      return
    }
    post({ type: 'platform-reply', requestId: msg.requestId, ok: true, value: { opened: true } })
  } catch (error) {
    cancelledDanmakuSessions.delete(msg.sessionId)
    loaded.danmakuSessions.delete(msg.sessionId)
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: 'danmaku-open-failed',
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    openingDanmakuSessions.delete(msg.sessionId)
  }
}

async function handleDanmakuClose(msg: Extract<MainToWorkerMessage, { type: 'platform-danmaku-close' }>): Promise<void> {
  const bound = platformsById.get(msg.platformId)
  const loaded = bound ? plugins.get(bound.pluginId) : undefined
  if (openingDanmakuSessions.has(msg.sessionId)) {
    cancelledDanmakuSessions.add(msg.sessionId)
  }
  const existed = Boolean(loaded?.danmakuSessions.delete(msg.sessionId))
  if (existed || !openingDanmakuSessions.has(msg.sessionId)) {
    try {
      await bound?.provider.danmaku?.closeSession(msg.sessionId)
    } catch { /* Teardown is idempotent. */ }
  }
  post({ type: 'platform-reply', requestId: msg.requestId, ok: true, value: { closed: true } })
}

async function handleDanmakuQuery(msg: Extract<MainToWorkerMessage, { type: 'platform-danmaku-query' }>): Promise<void> {
  const bound = platformsById.get(msg.platformId)
  if (!bound?.provider.danmaku?.querySession) {
    post({ type: 'platform-reply', requestId: msg.requestId, ok: false, code: 'not-available', message: '未提供会话查询接口' })
    return
  }
  try {
    const value = await bound.provider.danmaku.querySession(msg.sessionId, msg.kind, msg.args)
    post({ type: 'platform-reply', requestId: msg.requestId, ok: true, value })
  } catch (error) {
    post({
      type: 'platform-reply',
      requestId: msg.requestId,
      ok: false,
      code: 'plugin-error',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function handleSocketWireEvent(msg: Extract<MainToWorkerMessage, { type: 'host-ws-event' }>): void {
  if (msg.kind === 'opened' && msg.requestId && msg.socketId) {
    const pending = pendingSocketOpens.get(msg.requestId)
    if (pending) {
      pendingSocketOpens.delete(msg.requestId)
      if (!activeSockets.has(msg.socketId)) {
        activeSockets.set(msg.socketId, {
          socketId: msg.socketId,
          closed: false,
          opened: false,
          openListeners: new Set(),
          messageListeners: new Set(),
          closeListeners: new Set(),
          errorListeners: new Set(),
        })
      }
      pending.resolve(msg.socketId)
    }
    return
  }
  if (msg.kind === 'open-error' && msg.requestId) {
    const pending = pendingSocketOpens.get(msg.requestId)
    if (pending) {
      pendingSocketOpens.delete(msg.requestId)
      pending.reject(new Error(msg.message ?? 'WebSocket 连接打开失败'))
    }
    return
  }
  if (!msg.socketId) return
  let rec = activeSockets.get(msg.socketId)
  if (!rec && msg.kind === 'open') {
    rec = {
      socketId: msg.socketId,
      closed: false,
      opened: true,
      openListeners: new Set(),
      messageListeners: new Set(),
      closeListeners: new Set(),
      errorListeners: new Set(),
    }
    activeSockets.set(msg.socketId, rec)
    return
  }
  if (!rec || rec.closed) return
  if (msg.kind === 'open') {
    rec.opened = true
    for (const listener of [...rec.openListeners]) {
      try { listener() } catch { /* Isolate listener errors. */ }
    }
    return
  }
  if (msg.kind === 'message') {
    const data = typeof msg.data === 'string'
      ? msg.data
      : msg.data instanceof Uint8Array
        ? msg.data
        : new Uint8Array(msg.data ?? [])
    for (const listener of [...rec.messageListeners]) {
      try { listener(data) } catch { /* Isolate listener errors. */ }
    }
    return
  }
  if (msg.kind === 'error') {
    const message = msg.message ?? 'WebSocket 连接出错'
    for (const listener of [...rec.errorListeners]) {
      try { listener(message) } catch { /* Isolate listener errors. */ }
    }
    return
  }
  if (msg.kind === 'close') {
    rec.closed = true
    activeSockets.delete(msg.socketId)
    const event = {
      code: typeof msg.code === 'number' ? msg.code : 1006,
      reason: typeof msg.reason === 'string' ? msg.reason : '',
      wasClean: msg.wasClean === true,
    }
    for (const listener of [...rec.closeListeners]) {
      try { listener(event) } catch { /* Isolate listener errors. */ }
    }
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
      const err = new Error(msg.message ?? '宿主调用失败') as Error & { code?: string; stage?: string; status?: number; source?: string; dispatched?: boolean }
      err.code = msg.code ?? 'host-error'
      if (msg.stage) err.stage = msg.stage
      if (msg.status !== undefined) err.status = msg.status
      if (msg.source) err.source = msg.source
      if (msg.dispatched !== undefined) err.dispatched = msg.dispatched
      pending.reject(err)
    }
    return
  }

  if (msg.type === 'host-stream-chunk') {
    const pending = pendingStreamRequests.get(msg.requestId)
    if (!pending) {
      abortedStreamOpenIds.delete(msg.requestId)
      // Late open reply after worker-side abort -> immediately close on Main so no handle leaks!
      if (msg.opened?.streamId) {
        post({ type: 'host-stream-close', streamId: msg.opened.streamId })
      }
      return
    }
    pendingStreamRequests.delete(msg.requestId)
    pending.resolve(msg)
    return
  }

  if (msg.type === 'host-ws-event') {
    handleSocketWireEvent(msg)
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

  if (msg.type === 'platform-call') {
    void handlePlatformCall(msg)
    return
  }

  if (msg.type === 'platform-cancel') {
    const controller = activePlatformControllers.get(msg.requestId)
    if (controller) {
      controller.abort()
    }
    return
  }

  if (msg.type === 'platform-danmaku-open') {
    void handleDanmakuOpen(msg)
    return
  }

  if (msg.type === 'platform-danmaku-close') {
    void handleDanmakuClose(msg)
    return
  }

  if (msg.type === 'platform-danmaku-query') {
    void handleDanmakuQuery(msg)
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
