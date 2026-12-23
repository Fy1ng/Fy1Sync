import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { networkContext, type NetworkContext } from '../../server/networkPolicy'
import type { PlatformKind } from '../../server/platforms/types'
import { getYouTubeExtractionBinding, type YouTubeExtractionBinding, type YtDlpDiagnostic } from '../ytdlp'
import type { PluginYtDlpRunRequest, PluginYtDlpRunResult } from '../../packages/plugin-sdk'
import type { PluginAuthBridge } from './authBridge'

export interface ToolsCallContextOverride {
  readonly platform?: string
  readonly network?: NetworkContext
  readonly diagnostic?: (event: YtDlpDiagnostic) => void
}

const MAX_EXTRACTION_HANDLES = 64
const EXTRACTION_HANDLE_TTL_MS = 15 * 60_000

export interface MainYtDlpExtractionRecord {
  readonly handleId: string
  readonly pluginId: string
  readonly generation: number
  readonly platform: string
  readonly url: string
  readonly adaptive: boolean
  readonly anonymous: boolean
  readonly info: unknown
  readonly binding?: YouTubeExtractionBinding
  readonly authRevision: string | null
  readonly createdAt: number
  readonly expiresAt: number
}

export type PluginOfflineYtDlpHandler = (
  input: PluginYtDlpRunRequest,
  signal: AbortSignal,
) => Promise<unknown | undefined>

export interface PluginToolsBridgeDeps {
  runYtDlp?: (
    url: string,
    adaptive?: boolean,
    network?: NetworkContext,
    options?: { readonly allowGenericAnonymous?: boolean },
    diagnostic?: (event: YtDlpDiagnostic) => void,
  ) => Promise<unknown>
  network?: (platform: PlatformKind | null) => NetworkContext
  authBridge?: PluginAuthBridge
  offlineYtDlpHandler?: PluginOfflineYtDlpHandler
  /** Strict offline E2E fail-closed guard: unmatched yt-dlp invocations reject immediately without spawning external tools. */
  offlineFailClosed?: boolean
  now?: () => number
}

/**
 * Main-process yt-dlp bridge retaining Main-side WeakMap provenance (`YouTubeExtractionBinding`)
 * behind opaque `handleId` tokens bound to `(pluginId, generation, authRevision)`.
 */
export class PluginToolsBridge {
  private readonly handles = new Map<string, MainYtDlpExtractionRecord>()
  private readonly activeAborts = new Map<string, { ownerKey: string; controller: AbortController }>()
  private readonly contextStorage = new AsyncLocalStorage<ToolsCallContextOverride>()
  private readonly callContexts = new Map<string, ToolsCallContextOverride>()
  private readonly now: () => number
  private offlineHandler?: PluginOfflineYtDlpHandler
  private disposed = false

  constructor(private readonly deps: PluginToolsBridgeDeps = {}) {
    this.now = deps.now ?? Date.now
    this.offlineHandler = deps.offlineYtDlpHandler
  }

  runWithContext<T>(override: ToolsCallContextOverride, fn: () => Promise<T>): Promise<T> {
    return this.contextStorage.run(override, () => fn())
  }

  getCurrentContextOverride(): ToolsCallContextOverride | undefined {
    return this.contextStorage.getStore()
  }

  bindCallContext(ownerKey: string, callId: string, override: ToolsCallContextOverride): void {
    this.callContexts.set(`${ownerKey}:${callId}`, override)
  }

  unbindCallContext(ownerKey: string, callId: string): void {
    this.callContexts.delete(`${ownerKey}:${callId}`)
  }

  private resolveCallContext(
    ownerKey: string,
    platform: string,
    parentCallId?: string,
  ): ToolsCallContextOverride | undefined {
    if (parentCallId) {
      const bound = this.callContexts.get(`${ownerKey}:${parentCallId}`)
      if (bound && (!bound.platform || bound.platform === platform)) return bound
    }
    const local = this.contextStorage.getStore()
    if (local && (!local.platform || local.platform === platform)) return local
    return undefined
  }

  setOfflineHandler(handler?: PluginOfflineYtDlpHandler): void {
    this.offlineHandler = handler
  }

  abortCall(ownerKey: string, requestId: string): void {
    const key = `${ownerKey}:${requestId}`
    const pending = this.activeAborts.get(key)
    if (pending) {
      this.activeAborts.delete(key)
      pending.controller.abort()
    }
  }

  async runYtDlp(
    pluginId: string,
    generation: number,
    input: PluginYtDlpRunRequest,
    requestId?: string,
    parentCallId?: string,
  ): Promise<PluginYtDlpRunResult> {
    if (this.disposed) throw new Error('工具桥接服务已关闭')
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('yt-dlp 请求地址无效')
    }
    const anonymous = input.anonymous === true
    const allowGeneric = anonymous && input.allowGeneric === true
    const platform = input.platform ?? (allowGeneric ? 'ytdlp-generic' : anonymous ? 'huya' : 'youtube')
    const adaptive = anonymous ? false : input.adaptive !== false
    const currentAuthRev = anonymous ? null : (this.deps.authBridge?.getRevisionSync(platform).revision ?? null)

    if (input.reuseHandleId && !allowGeneric) {
      const existing = this.resolveHandle(input.reuseHandleId, {
        pluginId,
        generation,
        url: input.url,
        expectedAuthRevision: currentAuthRev,
      })
      if (existing) {
        return { handleId: existing.handleId, info: existing.info }
      }
    }

    const ownerKey = `${pluginId}:${generation}`
    const controller = new AbortController()
    const abortKey = requestId ? `${ownerKey}:${requestId}` : null
    if (abortKey) this.activeAborts.set(abortKey, { ownerKey, controller })

    try {
      let info: unknown
      if (this.offlineHandler) {
        const mocked = await this.offlineHandler({ ...input, platform, adaptive, anonymous, ...(allowGeneric ? { allowGeneric: true } : {}) }, controller.signal)
        if (mocked !== undefined) {
          info = mocked
        }
      }
      if (info === undefined) {
        if (this.deps.offlineFailClosed) {
          throw new Error(`默认离线测试禁止插件调用外部 yt-dlp: ${input.url}`)
        }
        if (!this.deps.runYtDlp) {
          throw new Error('yt-dlp 工具服务不可用')
        }
        const netPlatform = allowGeneric ? null : (platform as PlatformKind)
        const callCtx = this.resolveCallContext(ownerKey, platform, parentCallId)
        const baseNet = callCtx?.network ?? this.deps.network?.(netPlatform) ?? networkContext(netPlatform)
        const net: NetworkContext = abortKey
          ? {
              ...baseNet,
              signal: baseNet.signal ? AbortSignal.any([baseNet.signal, controller.signal]) : controller.signal,
            }
          : baseNet
        info = await this.deps.runYtDlp(
          input.url,
          adaptive,
          net,
          allowGeneric ? { allowGenericAnonymous: true } : undefined,
          callCtx?.diagnostic,
        )
      }

      if (controller.signal.aborted || this.disposed) {
        throw Object.assign(new Error('yt-dlp 请求已取消'), { code: 'cancelled' })
      }

      const afterAuthRev = anonymous ? null : (this.deps.authBridge?.getRevisionSync(platform).revision ?? null)
      if (!anonymous && currentAuthRev !== afterAuthRev) {
        throw Object.assign(new Error('账号状态已变更，提取结果已丢弃'), { code: 'auth-changed' })
      }

      const now = this.now()
      const handleId = randomUUID()
      const record: MainYtDlpExtractionRecord = {
        handleId,
        pluginId,
        generation,
        platform,
        url: input.url,
        adaptive,
        anonymous,
        info,
        binding: anonymous ? undefined : getYouTubeExtractionBinding(info),
        authRevision: afterAuthRev,
        createdAt: now,
        expiresAt: now + EXTRACTION_HANDLE_TTL_MS,
      }
      if (this.handles.size >= MAX_EXTRACTION_HANDLES) {
        const oldest = this.handles.keys().next().value
        if (oldest !== undefined) this.handles.delete(oldest)
      }
      this.handles.set(handleId, record)
      return { handleId, info }
    } finally {
      if (abortKey) this.activeAborts.delete(abortKey)
    }
  }

  /** Retrieve and verify a Main-side extraction proof record by handleId. */
  resolveHandle(
    handleId: string,
    constraints?: {
      readonly pluginId?: string
      readonly generation?: number
      readonly url?: string
      readonly expectedAuthRevision?: string | null
    },
  ): MainYtDlpExtractionRecord | null {
    const record = this.handles.get(handleId)
    if (!record) return null
    if (this.now() >= record.expiresAt) {
      this.handles.delete(handleId)
      return null
    }
    if (constraints?.pluginId !== undefined && record.pluginId !== constraints.pluginId) return null
    if (constraints?.generation !== undefined && record.generation !== constraints.generation) return null
    if (constraints?.url !== undefined && record.url !== constraints.url) return null
    if (!record.anonymous) {
      const liveRevision = constraints?.expectedAuthRevision !== undefined
        ? constraints.expectedAuthRevision
        : (this.deps.authBridge?.getRevisionSync(record.platform).revision ?? null)
      if (record.authRevision !== liveRevision) {
        this.handles.delete(handleId)
        return null
      }
      if (record.binding?.authSignal?.aborted || record.binding?.cookiesInvalidated) {
        this.handles.delete(handleId)
        return null
      }
    }
    // Refresh LRU order.
    this.handles.delete(handleId)
    this.handles.set(handleId, record)
    return record
  }

  invalidateAuth(platform: string): void {
    for (const [id, record] of [...this.handles.entries()]) {
      if (!record.anonymous && record.platform === platform) {
        this.handles.delete(id)
      }
    }
  }

  onWorkerExit(pluginId: string, generation: number): void {
    const ownerKey = `${pluginId}:${generation}`
    for (const [key, pending] of [...this.activeAborts.entries()]) {
      if (pending.ownerKey !== ownerKey) continue
      this.activeAborts.delete(key)
      pending.controller.abort()
    }
    for (const [id, record] of [...this.handles.entries()]) {
      if (record.pluginId === pluginId && record.generation === generation) {
        this.handles.delete(id)
      }
    }
    const callPrefix = `${ownerKey}:`
    for (const key of [...this.callContexts.keys()]) {
      if (key.startsWith(callPrefix)) this.callContexts.delete(key)
    }
  }

  activeHandleCount(): number {
    return this.handles.size
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const pending of this.activeAborts.values()) pending.controller.abort()
    this.activeAborts.clear()
    this.handles.clear()
    this.callContexts.clear()
  }
}
