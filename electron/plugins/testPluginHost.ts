/**
 * Test-only in-process PlatformHostRouter helpers for core Vitest suites.
 * Never imported by production code.
 */
import type { ProxyConfig } from '../../server/config'
import type { NetworkContext } from '../../server/networkPolicy'
import type { ResolveDouyuRoom } from '../../server/platforms/douyuRoom'
import type { PlatformKind } from '../../server/platforms/types'
import type { Resolver } from '../../server/safeFetch'
import type { LoginStatus } from '../cookies'
import type { YtDlpDiagnostic } from '../ytdlp'
import type {
  PluginBackendContext,
  PluginCallResult,
  PluginPlatformAuthStatus,
  PluginPlatformCapability,
  PluginPlatformProvider,
  PluginStreamResolveRequest,
} from '../../packages/plugin-sdk'
import { PluginAuthBridge, type PluginAuthOfflineHandler } from './authBridge'
import { PluginNetworkBridge } from './networkBridge'
import {
  PlatformHostRouter,
  type PlatformCallOperation,
  type PlatformWorkerTransport,
  type PluginPlatformDescriptor,
} from './platformHost'
import { PluginToolsBridge } from './toolsBridge'
import { createBilibiliPlatformProvider } from '../../plugins/platform-bilibili/src/backend/index'
import { createDouyuPlatformRuntime } from '../../plugins/platform-douyu/src/backend/index'
import { collectDouyuRoomMetadata } from '../../plugins/platform-douyu/src/backend/roomMetadata'
import { resolveDouyuStream } from '../../plugins/platform-douyu/src/backend/streamResolver'
import { createDouyinPlatformProvider } from '../../plugins/platform-douyin/src/backend/index'
import { HuyaDanmakuSessionManager } from '../../plugins/platform-huya/src/backend/danmakuClient'
import { HuyaMessageSender } from '../../plugins/platform-huya/src/backend/danmakuSender'
import { createHuyaPlatformProvider } from '../../plugins/platform-huya/src/backend/index'
import { createTwitchPlatformProvider } from '../../plugins/platform-twitch/src/backend/index'
import { createYouTubePlatformProvider } from '../../plugins/platform-youtube/src/backend/index'

const NEVER_ABORTED_SIGNAL = new AbortController().signal

export interface StubPlatformProviderInput extends Partial<Omit<PluginPlatformProvider, 'id' | 'label' | 'domains' | 'capabilities'>> {
  readonly id?: string
  readonly label?: string
  readonly domains?: readonly string[]
  readonly capabilities?: readonly PluginPlatformCapability[]
}

function descriptorFromProvider(provider: PluginPlatformProvider): PluginPlatformDescriptor {
  return {
    id: provider.id,
    label: provider.label,
    domains: [...(provider.domains ?? [])],
    mediaHosts: [...(provider.mediaHosts ?? [])],
    socketHosts: [...(provider.socketHosts ?? [])],
    ...(provider.referer ? { referer: provider.referer } : {}),
    ...(provider.supportsRoomId !== undefined ? { supportsRoomId: provider.supportsRoomId } : {}),
    ...(provider.isFallback ? { isFallback: true } : {}),
    capabilities: [...provider.capabilities],
    methods: {
      matchInput: typeof provider.matchInput === 'function',
      resolveRoom: typeof provider.resolveRoom === 'function',
      resolveStream: typeof provider.resolveStream === 'function',
      danmaku: Boolean(provider.danmaku),
      danmakuQuery: typeof provider.danmaku?.querySession === 'function',
      danmakuSend: Boolean(provider.danmakuSend),
      danmakuSendColors: typeof provider.danmakuSend?.getColors === 'function',
      danmakuSendSetColor: typeof provider.danmakuSend?.setColor === 'function',
      search: Boolean(provider.search),
      roomMetadata: Boolean(provider.roomMetadata),
      following: Boolean(provider.following),
      followingStatus: typeof provider.following?.getSourceStatus === 'function',
      roomFeatures: Boolean(provider.roomFeatures),
    },
  }
}

function createProviderTransport(
  providers: ReadonlyMap<string, PluginPlatformProvider>,
  host: PlatformHostRouter,
): PlatformWorkerTransport {
  return {
    async callPlatform(
      _pluginId,
      _generation,
      platformId,
      operation: PlatformCallOperation,
      args,
      signal,
    ): Promise<PluginCallResult<unknown>> {
      const provider = providers.get(platformId)
      if (!provider) {
        return { ok: false, code: 'plugin-unavailable', message: `测试平台 ${platformId} 未注册` }
      }
      const effectiveSignal = signal ?? NEVER_ABORTED_SIGNAL
      const rec = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
      try {
        let value: unknown
        switch (operation) {
          case 'matchInput':
            value = await provider.matchInput?.(String(rec.input ?? ''))
            break
          case 'resolveRoom':
            value = await provider.resolveRoom?.(String(rec.input ?? ''), effectiveSignal)
            break
          case 'resolveStream':
            value = await provider.resolveStream?.(rec as unknown as PluginStreamResolveRequest, effectiveSignal)
            break
          case 'danmakuSend.getState':
            value = await provider.danmakuSend?.getState(rec as { room?: string; refresh?: boolean }, effectiveSignal)
            break
          case 'danmakuSend.send':
            value = await provider.danmakuSend?.send(rec as { room: string; text: string }, effectiveSignal)
            break
          case 'danmakuSend.getColors':
            value = await provider.danmakuSend?.getColors?.(rec as { room: string }, effectiveSignal)
            break
          case 'danmakuSend.setColor':
            value = await provider.danmakuSend?.setColor?.(rec as { room: string; color: number }, effectiveSignal)
            break
          case 'search.search':
            value = await provider.search?.search(rec as { query: string; refresh?: boolean }, effectiveSignal)
            break
          case 'roomMetadata.collect':
            value = await provider.roomMetadata?.collect(rec as { input: string; roomId?: string; url?: string }, effectiveSignal)
            break
          case 'following.getSourceStatus':
            value = await provider.following?.getSourceStatus?.(effectiveSignal)
            break
          case 'following.readFollowing':
            value = await provider.following?.readFollowing(rec as { accountId?: string; refresh?: boolean }, effectiveSignal)
            break
          case 'roomFeatures.handle':
            value = await provider.roomFeatures?.handle(String(rec.kind ?? ''), rec.args, effectiveSignal)
            break
          default:
            return { ok: false, code: 'not-available', message: `Unsupported test operation: ${String(operation)}` }
        }
        return { ok: true, value }
      } catch (error) {
        const err = error as { code?: unknown; message?: unknown; detail?: unknown } | null
        return {
          ok: false,
          code: typeof err?.code === 'string' && err.code ? err.code : 'internal-error',
          message: typeof err?.message === 'string' && err.message ? err.message : String(error),
          ...(err?.detail !== undefined ? { detail: err.detail } : {}),
        }
      }
    },
    async openDanmakuSession(pluginId, generation, platformId, sessionId, room): Promise<PluginCallResult<unknown>> {
      const provider = providers.get(platformId)
      if (!provider?.danmaku) {
        return { ok: false, code: 'not-available', message: 'Danmaku not available' }
      }
      try {
        await provider.danmaku.openSession(
          { sessionId, platform: platformId, room },
          {
            message(message, meta) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'message', message, meta)
            },
            messageMeta(meta) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'messageMeta', meta)
            },
            observedMessage(message) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'observedMessage', message)
            },
            signal(sig) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'signal', sig)
            },
            state(state, detail) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'state', { state, detail })
            },
            extra(event, data) {
              host.handleWorkerDanmakuEvent(pluginId, generation, sessionId, 'extra', { event, data })
            },
          },
        )
        return { ok: true, value: { ok: true } }
      } catch (error) {
        return { ok: false, code: 'internal-error', message: error instanceof Error ? error.message : String(error) }
      }
    },
    async closeDanmakuSession(_pluginId, _generation, platformId, sessionId): Promise<void> {
      const provider = providers.get(platformId)
      await provider?.danmaku?.closeSession(sessionId)
    },
    async queryDanmakuSession(_pluginId, _generation, platformId, sessionId, kind, args): Promise<PluginCallResult<unknown>> {
      const provider = providers.get(platformId)
      if (!provider?.danmaku?.querySession) {
        return { ok: true, value: null }
      }
      try {
        return { ok: true, value: await provider.danmaku.querySession(sessionId, kind, args) }
      } catch (error) {
        return { ok: false, code: 'internal-error', message: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

function registerProvidersOnHost(
  host: PlatformHostRouter,
  providers: ReadonlyMap<string, PluginPlatformProvider>,
): void {
  host.bindTransport(createProviderTransport(providers, host))
  for (const [id, provider] of providers) {
    const pluginId = `test.platform-${id}`
    const manifestPlatform = {
      id: provider.id,
      label: provider.label,
      domains: [...(provider.domains ?? [])],
      ...(provider.mediaHosts ? { mediaHosts: [...provider.mediaHosts] } : {}),
      ...(provider.socketHosts ? { socketHosts: [...provider.socketHosts] } : {}),
      ...(provider.referer ? { referer: provider.referer } : {}),
      ...(provider.supportsRoomId !== undefined ? { supportsRoomId: provider.supportsRoomId } : {}),
      ...(provider.isFallback ? { isFallback: true } : {}),
      capabilities: [...provider.capabilities],
    }
    host.beginPluginActivation(pluginId, 1, [manifestPlatform])
    host.registerPlatformDescriptor(pluginId, 1, descriptorFromProvider(provider), false)
    host.completePluginActivation(pluginId, 1, true)
  }
}

/**
 * Create a lightweight `PlatformHostRouter` backed by custom stub providers in-process.
 * Ideal for focused unit tests of core orchestration (`api`, `ipc`, `following`, `roomMetadata`, `douyu`).
 */
export function createStubPlatformHost(
  entries: Readonly<Record<string, StubPlatformProviderInput>>,
  options?: {
    readonly networkBridge?: PluginNetworkBridge
    readonly toolsBridge?: PluginToolsBridge
  },
): PlatformHostRouter {
  const host = new PlatformHostRouter({
    networkBridge: options?.networkBridge,
    toolsBridge: options?.toolsBridge,
  })
  const providers = new Map<string, PluginPlatformProvider>()
  for (const [key, partial] of Object.entries(entries)) {
    const id = partial.id ?? key
    const inferredCaps = new Set<PluginPlatformCapability>(partial.capabilities ?? [])
    if (partial.resolveStream) inferredCaps.add('stream')
    if (partial.danmaku) inferredCaps.add('danmaku')
    if (partial.danmakuSend) inferredCaps.add('danmaku-send')
    if (partial.search) inferredCaps.add('search')
    if (partial.roomMetadata) inferredCaps.add('room-metadata')
    if (partial.following) inferredCaps.add('following')
    if (partial.roomFeatures) inferredCaps.add('room-features')
    providers.set(id, {
      id,
      label: partial.label ?? id,
      domains: partial.domains ?? [],
      capabilities: [...inferredCaps],
      ...partial,
    })
  }
  registerProvidersOnHost(host, providers)
  return host
}

export interface InProcessPluginHostOptions {
  readonly proxy: ProxyConfig
  readonly fetchImpl?: typeof fetch
  readonly dns?: Resolver
  readonly runYtDlp?: (
    url: string,
    adaptive?: boolean,
    network?: NetworkContext,
    diagnostic?: (event: YtDlpDiagnostic) => void,
  ) => Promise<unknown>
  readonly logins?: {
    cookieHeader?: (platform: 'douyu' | 'bilibili' | 'huya' | 'douyin', url?: string) => Promise<string>
    twitchAuthorization?: (requestUrl?: string) => Promise<string>
    loginStatus?: () => Promise<Partial<LoginStatus>>
    youtubeAuthRevision?: () => number | string | Promise<number | string>
  }
  readonly resolveDouyuRoom?: ResolveDouyuRoom
  readonly network?: (platform: PlatformKind | null) => NetworkContext
  readonly mediaNetwork?: (platform: PlatformKind | null) => NetworkContext
  readonly now?: () => number
}

function createInProcessPluginContext(
  pluginId: string,
  networkBridge: PluginNetworkBridge,
  toolsBridge: PluginToolsBridge,
  authBridge: PluginAuthBridge,
): PluginBackendContext {
  const hostListeners = new Map<string, Set<(data: unknown) => void>>()
  const storage = new Map<string, unknown>()
  const ownerKey = `${pluginId}:1`
  return {
    pluginId,
    version: '0.0.0-test',
    dataDir: '',
    manifest: {
      schemaVersion: 1,
      apiVersion: 1,
      id: pluginId,
      name: pluginId,
      version: '0.0.0-test',
      backend: 'index.ts',
    },
    handle() { return () => {} },
    emit() {},
    onHostEvent(topic, listener) {
      let set = hostListeners.get(topic)
      if (!set) {
        set = new Set()
        hostListeners.set(topic, set)
      }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    storage: {
      dir: '',
      async readJson<T = unknown>(relativeFile: string): Promise<T | undefined> { return storage.get(relativeFile) as T | undefined },
      async writeJson(relativeFile: string, value: unknown): Promise<void> { storage.set(relativeFile, value) },
      async quarantineCorrupt(): Promise<string | null> { return null },
    },
    log: {
      info() {},
      warn() {},
      error() {},
    },
    net: {
      request(input, signal) {
        const activeSignal = signal && signal !== NEVER_ABORTED_SIGNAL ? signal : undefined
        const reqId = activeSignal ? `${pluginId}-${Math.random().toString(36).slice(2)}` : undefined
        const onAbort = reqId ? () => networkBridge.abortRequest(ownerKey, reqId) : undefined
        if (activeSignal && onAbort) {
          if (activeSignal.aborted) {
            return Promise.reject(new DOMException('Aborted', 'AbortError'))
          }
          activeSignal.addEventListener('abort', onAbort, { once: true })
        }
        return networkBridge.request(ownerKey, 1, {
          ...input,
          ...(reqId ? { requestId: reqId } : {}),
        }).finally(() => {
          if (activeSignal && onAbort) activeSignal.removeEventListener('abort', onAbort)
        })
      },
    },
    auth: {
      getStatus(platform) {
        return authBridge.getStatus(platform)
      },
      getCookieHeader(platform, url, options) {
        return authBridge.getCookieHeader(platform, url, options)
      },
      getAuthorization(platform, url) {
        return authBridge.getAuthorization(platform, url)
      },
      async getPlatformCredentials<T = unknown>(platform: string, scope?: string): Promise<T | null> {
        const value = await authBridge.getPlatformCredentials(platform, scope)
        return (value ?? null) as T | null
      },
    },
    tools: {
      runYtDlp(input, signal) {
        const activeSignal = signal && signal !== NEVER_ABORTED_SIGNAL ? signal : undefined
        const reqId = activeSignal ? `${pluginId}-yt-${Math.random().toString(36).slice(2)}` : undefined
        const onAbort = reqId ? () => toolsBridge.abortCall(ownerKey, reqId) : undefined
        if (activeSignal && onAbort) {
          if (activeSignal.aborted) {
            return Promise.reject(new DOMException('Aborted', 'AbortError'))
          }
          activeSignal.addEventListener('abort', onAbort, { once: true })
        }
        return toolsBridge.runYtDlp(pluginId, 1, input, reqId).finally(() => {
          if (activeSignal && onAbort) activeSignal.removeEventListener('abort', onAbort)
        })
      },
    },
    douyu: {
      async getAccountsSnapshot() {
        return { accountEpoch: 1, snapshot: { revision: 1, activeAccountId: null, accounts: [] } }
      },
      async getTasksSnapshot() {
        return { roomEpoch: 0, writeEpoch: 0, snapshot: { tasks: [] } }
      },
      async isAccountReady() { return { ready: false, accountEpoch: 1 } },
      async getCookieHeader(_accountId, url) {
        const header = await authBridge.getCookieHeader('douyu', url)
        return header || null
      },
      async resolveRoom() { return { ok: false, failure: { code: 'not-available', message: 'not available in test host' } } },
      async readFollowedRooms() { return [] },
      async inspectBalance() { return null },
      async readBadgeAges() { return [] },
      async reportGiftPrices() {},
      async readLegacyAutomations() { return { exists: false } },
      async acquireWriteLease() { return { status: 'unavailable', operationId: 'test' } },
      async cancelWriteLease() { return { cancelled: false, submitted: false } },
      async releaseWriteLease() { return { released: false, settled: false } },
      async getWriteLeaseStatus() { return null },
    },
  }
}

/**
 * Mount all 6 real official platform plugins directly in-process onto a `PlatformHostRouter`
 * backed by real `PluginNetworkBridge`, `PluginToolsBridge`, and `PluginAuthBridge`.
 * Used by core `Acquisition` Vitest suites so all 6 platforms execute their real plugin code
 * with zero worker-fork overhead and zero built-in scrapers.
 */
export function createInProcessPluginHost(options: InProcessPluginHostOptions): {
  readonly platformHost: PlatformHostRouter
  readonly networkBridge: PluginNetworkBridge
  readonly toolsBridge: PluginToolsBridge
  readonly authBridge: PluginAuthBridge
  readonly dispose: () => void
} {
  let ytRevCounter = 0
  const offlineAuthHandler: PluginAuthOfflineHandler = {
    async getStatus(platform): Promise<PluginPlatformAuthStatus> {
      const statusMap = (await Promise.resolve(options.logins?.loginStatus?.()).catch(() => undefined)) ?? {}
      const entry = (statusMap as Record<string, { loggedIn?: boolean; nickname?: string; uid?: string } | undefined>)[platform]
      let revision = 'rev-1'
      if (platform === 'youtube' && options.logins?.youtubeAuthRevision) {
        const raw = await Promise.resolve(options.logins.youtubeAuthRevision())
        revision = String(raw)
      } else if (entry?.loggedIn) {
        revision = `in:${entry.uid ?? entry.nickname ?? '1'}`
      } else {
        revision = `out:${ytRevCounter}`
      }
      return {
        platform,
        loggedIn: Boolean(entry?.loggedIn),
        busy: false,
        revision,
        accountEpoch: 1,
        ...(entry?.uid ? { uid: entry.uid } : {}),
        ...(entry?.nickname ? { nickname: entry.nickname } : {}),
      }
    },
    getRevisionSync(platform) {
      if (platform === 'youtube' && options.logins?.youtubeAuthRevision) {
        const raw = options.logins.youtubeAuthRevision()
        if (typeof raw === 'string' || typeof raw === 'number') {
          return { revision: String(raw), busy: false }
        }
      }
      return { revision: `rev-${ytRevCounter}`, busy: false }
    },
    async getCookieHeader(platform, url) {
      if (!options.logins?.cookieHeader) return ''
      if (platform === 'douyu' || platform === 'bilibili' || platform === 'huya' || platform === 'douyin') {
        return await options.logins.cookieHeader(platform, url)
      }
      return ''
    },
    async getAuthorization(platform, url) {
      if (platform === 'twitch' && options.logins?.twitchAuthorization) {
        return await options.logins.twitchAuthorization(url)
      }
      return ''
    },
  }

  const authBridge = new PluginAuthBridge({ offlineAuthHandler })
  const networkBridge = new PluginNetworkBridge({
    proxy: options.proxy,
    authBridge,
    fetchImpl: options.fetchImpl,
    resolve: options.dns,
    network: options.network,
    mediaNetwork: options.mediaNetwork ?? options.network,
    now: options.now,
  })
  const toolsBridge = new PluginToolsBridge({
    runYtDlp: options.runYtDlp
      ? (url, adaptive, net, _opts, diagnostic) => (
          diagnostic !== undefined
            ? options.runYtDlp!(url, adaptive, net, diagnostic)
            : options.runYtDlp!(url, adaptive, net)
        )
      : undefined,
    network: options.mediaNetwork ?? options.network,
    authBridge,
    now: options.now,
  })

  const platformHost = new PlatformHostRouter({
    networkBridge,
    toolsBridge,
  })

  const disposers: Array<() => void> = []
  const providers = new Map<string, PluginPlatformProvider>()

  const biliCtx = createInProcessPluginContext('fy1.platform-bilibili', networkBridge, toolsBridge, authBridge)
  const bili = createBilibiliPlatformProvider(biliCtx)
  providers.set('bilibili', bili.provider)
  disposers.push(() => bili.dispose())

  const douyuCtx = createInProcessPluginContext('fy1.platform-douyu', networkBridge, toolsBridge, authBridge)
  const douyu = createDouyuPlatformRuntime(douyuCtx)
  const customDouyuRoomResolver = options.resolveDouyuRoom
    ? ({
        getCachedIdentity: () => null,
        resolve: async (input: string) => {
          const res = await options.resolveDouyuRoom!(input)
          if (!res.ok) {
            return {
              ok: false as const,
              failure: {
                code: res.failure.code,
                message: res.failure.message,
                ...(res.failure.hint ? { hint: res.failure.hint } : {}),
                ...(res.failure.reason ? { reason: res.failure.reason } : {}),
              },
            }
          }
          return {
            ok: true as const,
            identity: {
              room: res.identity.room,
              inputRoom: res.identity.inputRoom,
              ...(res.identity.displayRoom ? { displayRoom: res.identity.displayRoom } : {}),
              ...(res.identity.streamerName ? { streamerName: res.identity.streamerName } : {}),
            },
          }
        },
      } as unknown as Parameters<typeof resolveDouyuStream>[1]['roomResolver'])
    : null
  const douyuProvider: PluginPlatformProvider = customDouyuRoomResolver
    ? {
        ...douyu.provider,
        async resolveRoom(input) {
          const result = await options.resolveDouyuRoom!(input)
          if (!result.ok) {
            if (result.failure.code === 'room-not-found') return null
            throw Object.assign(new Error(result.failure.message), { code: result.failure.code })
          }
          return {
            roomId: result.identity.room,
            canonicalRoom: result.identity.room,
            ...(result.identity.displayRoom ? { displayRoom: result.identity.displayRoom } : {}),
            ...(result.identity.streamerName ? { streamerName: result.identity.streamerName } : {}),
            url: `https://www.douyu.com/${result.identity.room}`,
          }
        },
        async resolveStream(req, signal) {
          return resolveDouyuStream(
            req,
            {
              net: douyuCtx.net,
              roomResolver: customDouyuRoomResolver,
              getCookieHeader: async (url) => (await douyuCtx.auth?.getCookieHeader('douyu', url)) ?? null,
              now: options.now,
            },
            signal,
          )
        },
        roomMetadata: {
          collect(req, signal) {
            return collectDouyuRoomMetadata(
              req,
              {
                net: douyuCtx.net,
                roomResolver: customDouyuRoomResolver,
                now: options.now,
              },
              signal,
            )
          },
        },
      }
    : douyu.provider
  providers.set('douyu', douyuProvider)
  disposers.push(() => douyu.dispose())

  const douyinCtx = createInProcessPluginContext('fy1.platform-douyin', networkBridge, toolsBridge, authBridge)
  const douyin = createDouyinPlatformProvider(douyinCtx)
  providers.set('douyin', douyin.provider)
  disposers.push(() => { douyin.sessions.disposeAll(); douyin.sender.dispose() })

  const huyaCtx = createInProcessPluginContext('fy1.platform-huya', networkBridge, toolsBridge, authBridge)
  const huyaSender = new HuyaMessageSender({ net: huyaCtx.net, auth: huyaCtx.auth })
  const huyaDanmaku = new HuyaDanmakuSessionManager(huyaCtx.net, {
    selfIdentity: () => huyaSender.verifiedIdentity(),
    currentAccountEpoch: () => huyaSender.currentAccountEpoch(),
  })
  const huyaProvider = createHuyaPlatformProvider(huyaCtx, huyaSender, huyaDanmaku)
  providers.set('huya', huyaProvider)
  disposers.push(() => { huyaDanmaku.closeAll(); huyaSender.dispose() })

  const twitchCtx = createInProcessPluginContext('fy1.platform-twitch', networkBridge, toolsBridge, authBridge)
  providers.set('twitch', createTwitchPlatformProvider(twitchCtx))

  const youtubeCtx = createInProcessPluginContext('fy1.platform-youtube', networkBridge, toolsBridge, authBridge)
  const youtube = createYouTubePlatformProvider(youtubeCtx)
  providers.set('youtube', youtube.provider)
  disposers.push(() => youtube.chatSessions.closeAll())

  registerProvidersOnHost(platformHost, providers)

  return {
    platformHost,
    networkBridge,
    toolsBridge,
    authBridge,
    dispose() {
      for (const fn of disposers) {
        try { fn() } catch { /* ignore test cleanup */ }
      }
      platformHost.dispose()
      networkBridge.dispose()
      toolsBridge.dispose()
      authBridge.dispose()
    },
  }
}
