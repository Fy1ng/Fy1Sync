/**
 * Composable, prioritized offline fixture router for plugin bridges in non-packaged offline E2E.
 *
 * Allows independent platform/scenario E2E fixtures (`transport`, `huya`, `bilibili`, `douyin`,
 * `douyu`, `saved-rooms`, etc.) to compose cleanly without clobbering each other while keeping
 * every plugin bridge strictly fail-closed for unmatched requests.
 */

import type { NetworkWebSocketLike } from '../../server/danmaku/types'
import type {
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketRequest,
  PluginNetStreamRequest,
  PluginPlatformAuthStatus,
  PluginYtDlpRunRequest,
} from '../../packages/plugin-sdk'
import type { PluginAuthOfflineHandler } from './authBridge'
import type {
  PluginOfflineNetHandler,
  PluginOfflineStreamHandler,
  PluginOfflineStreamResult,
} from './networkBridge'
import type { PluginOfflineSocketHandler } from './socketBridge'
import type { PluginOfflineYtDlpHandler } from './toolsBridge'

export type PluginOfflineMediaHandler = (url: string, init?: RequestInit) => Promise<Response | null>

export interface PluginOfflineFixtureLayer {
  readonly net?: PluginOfflineNetHandler
  readonly stream?: PluginOfflineStreamHandler
  readonly socket?: PluginOfflineSocketHandler
  readonly ytdlp?: PluginOfflineYtDlpHandler
  readonly auth?: PluginAuthOfflineHandler
  readonly media?: PluginOfflineMediaHandler
}

interface RegisteredLayer {
  readonly name: string
  readonly priority: number
  readonly order: number
  readonly layer: PluginOfflineFixtureLayer
}

export const OFFLINE_LAYER_PRIORITY = {
  transport: 100,
  platformSend: 50,
  douyu: 40,
  savedRooms: 30,
} as const

export class PluginOfflineFixtureRouter {
  private readonly layers = new Map<string, RegisteredLayer>()
  private sequence = 0
  private onAuthLayersChanged?: () => void

  constructor(options?: { readonly onAuthLayersChanged?: () => void }) {
    this.onAuthLayersChanged = options?.onAuthLayersChanged
  }

  setAuthLayersChangedListener(listener?: () => void): void {
    this.onAuthLayersChanged = listener
  }

  registerLayer(name: string, layer: PluginOfflineFixtureLayer, priority = 0): void {
    const previous = this.layers.get(name)
    const authChanged = Boolean(previous?.layer.auth || layer.auth)
    this.layers.set(name, {
      name,
      priority,
      order: ++this.sequence,
      layer,
    })
    if (authChanged) this.onAuthLayersChanged?.()
  }

  unregisterLayer(name: string): boolean {
    const previous = this.layers.get(name)
    const removed = this.layers.delete(name)
    if (removed && previous?.layer.auth) this.onAuthLayersChanged?.()
    return removed
  }

  hasLayer(name: string): boolean {
    return this.layers.has(name)
  }

  hasMediaHandler(): boolean {
    for (const entry of this.layers.values()) {
      if (entry.layer.media) return true
    }
    return false
  }

  hasTransportLayer(): boolean {
    const transport = this.layers.get('transport')
    return Boolean(transport && (transport.layer.net || transport.layer.ytdlp || transport.layer.media))
  }

  clear(): void {
    const hadAuth = [...this.layers.values()].some(entry => Boolean(entry.layer.auth))
    this.layers.clear()
    if (hadAuth) this.onAuthLayersChanged?.()
  }

  private orderedLayers(): RegisteredLayer[] {
    return [...this.layers.values()].sort(
      (a, b) => b.priority - a.priority || b.order - a.order,
    )
  }

  readonly netHandler: PluginOfflineNetHandler = async (
    input: PluginNetRequest,
    signal: AbortSignal,
  ): Promise<PluginNetResponse | null> => {
    for (const { layer } of this.orderedLayers()) {
      if (!layer.net) continue
      const result = await layer.net(input, signal)
      if (result !== null && result !== undefined) return result
    }
    return null
  }

  readonly streamHandler: PluginOfflineStreamHandler = async (
    input: PluginNetStreamRequest,
    signal: AbortSignal,
  ): Promise<PluginOfflineStreamResult | null> => {
    for (const { layer } of this.orderedLayers()) {
      if (!layer.stream) continue
      const result = await layer.stream(input, signal)
      if (result !== null && result !== undefined) return result
    }
    return null
  }

  readonly socketHandler: PluginOfflineSocketHandler = async (
    input: PluginNetSocketRequest,
    meta,
  ): Promise<NetworkWebSocketLike | null> => {
    for (const { layer } of this.orderedLayers()) {
      if (!layer.socket) continue
      const result = await layer.socket(input, meta)
      if (result !== null && result !== undefined) return result
    }
    return null
  }

  readonly ytdlpHandler: PluginOfflineYtDlpHandler = async (
    input: PluginYtDlpRunRequest,
    signal: AbortSignal,
  ): Promise<unknown | undefined> => {
    for (const { layer } of this.orderedLayers()) {
      if (!layer.ytdlp) continue
      const result = await layer.ytdlp(input, signal)
      if (result !== undefined) return result
    }
    return undefined
  }

  readonly authHandler: PluginAuthOfflineHandler = {
    getStatus: async (platform: string): Promise<PluginPlatformAuthStatus | null> => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getStatus) continue
        const result = await layer.auth.getStatus(platform)
        if (result !== null && result !== undefined) return result
      }
      return null
    },
    getRevisionSync: (platform: string) => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getRevisionSync) continue
        const result = layer.auth.getRevisionSync(platform)
        if (result !== null && result !== undefined) return result
      }
      return null
    },
    getCredentialRevisionSync: (platform: string) => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getCredentialRevisionSync) continue
        const result = layer.auth.getCredentialRevisionSync(platform)
        if (result !== null && result !== undefined) return result
      }
      return null
    },
    getCookieHeader: async (platform: string, url: string, options?: { readonly accountId?: string }) => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getCookieHeader) continue
        const result = await layer.auth.getCookieHeader(platform, url, options)
        if (result !== undefined) return result
      }
      return undefined
    },
    getAuthorization: async (platform: string, url: string) => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getAuthorization) continue
        const result = await layer.auth.getAuthorization(platform, url)
        if (result !== undefined) return result
      }
      return undefined
    },
    getPlatformCredentials: async (platform: string, scope?: string) => {
      for (const { layer } of this.orderedLayers()) {
        if (!layer.auth?.getPlatformCredentials) continue
        const result = await layer.auth.getPlatformCredentials(platform, scope)
        if (result !== undefined) return result
      }
      return undefined
    },
  }

  readonly mediaHandler: PluginOfflineMediaHandler = async (
    url: string,
    init?: RequestInit,
  ): Promise<Response | null> => {
    for (const { layer } of this.orderedLayers()) {
      if (!layer.media) continue
      const result = await layer.media(url, init)
      if (result !== null && result !== undefined) return result
    }
    return null
  }
}
