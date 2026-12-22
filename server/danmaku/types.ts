/** Platform-neutral receive-only danmaku contracts. */
import type { DouyuGiftMetadata, DouyuSenderMetadata } from '../../src/core/types'
import type { DouyuRoomSignal } from '../douyu/insightsTypes'
import type { BilibiliMetadata } from '../../src/core/bilibiliMetadata'
import type { BilibiliRoomSignal } from './bilibiliEvents'
import type { DouyinMessageMetadata } from './douyinProtocol'
import type { HuyaChatMetadata } from './huyaMessage'

export type BuiltinDanmakuPlatform = 'douyu' | 'huya' | 'douyin' | 'bilibili'
export type DanmakuPlatform = BuiltinDanmakuPlatform | (string & {})

const DANMAKU_PLATFORM_PREFIX_RE = /^[a-z][a-z0-9_-]{1,31}$/
const NON_DANMAKU_PREFIXES = new Set(['http', 'https', 'direct', 'file', 'test'])

export function isReadOnlyDanmakuPlatform(platform: unknown): boolean {
  return typeof platform === 'string'
    && platform !== 'douyu'
    && DANMAKU_PLATFORM_PREFIX_RE.test(platform)
    && !NON_DANMAKU_PREFIXES.has(platform)
}

export function isReadOnlyDanmakuRoom(room: string | null | undefined): boolean {
  if (typeof room !== 'string') return false
  const colon = room.indexOf(':')
  if (colon <= 0) return false
  const prefix = room.slice(0, colon)
  return isReadOnlyDanmakuPlatform(prefix)
}
export type ChatMessage = BilibiliMetadata & {
  id: string
  text: string
  username: string
  color: number
  level: number
  receivedAt: number
  room: string
  system: boolean
  /** Missing only on legacy saved/fixture messages, which belong to Douyu. Runtime may carry open plugin platform IDs. */
  platform?: BuiltinDanmakuPlatform
  sender?: DouyuSenderMetadata
  dms?: number
  gift?: DouyuGiftMetadata
  huyaGift?: { id: string; count: number; name?: string }
  huyaChat?: HuyaChatMetadata
  douyin?: DouyinMessageMetadata
}

export type PluginRoomSignal = {
  platform: string
  kind: string
  room: string
  receivedAt: number
  count?: number
  messageId?: string
  data?: Record<string, unknown>
}

export type RoomSignal = (DouyuRoomSignal & { platform?: 'douyu' })
  | BilibiliRoomSignal
  | { platform: 'huya'; kind: 'viewers'; room: string; receivedAt: number; count: number; messageId?: string }
  | PluginRoomSignal
export type DanmakuState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'
export interface HuyaLiveMessageMeta {
  deliveryToken: number
  accountEpoch: number | null
  echoKey?: string
}
export interface HuyaEchoMetaEvent {
  room: string
  deliveryToken: number
  accountEpoch: number
  echoKey: string
}
export type DanmakuClientEvents = {
  onMessage: (message: ChatMessage, meta?: HuyaLiveMessageMeta) => void
  /** Targeted player-only enrichment when a duplicate source supplies an opaque echoKey for an existing live delivery. */
  onMessageMeta?: (meta: HuyaEchoMetaEvent) => void
  onState: (state: DanmakuState, detail?: string) => void
  /** Before presentation throttling and subscriber replay. */
  onObservedMessage?: (message: ChatMessage) => void
  onSignal?: (signal: RoomSignal) => void
  /** Optional platform-specific sideband events (e.g. `huya-on-tv`, `huya-echo-meta`). */
  onExtra?: (event: string, data: unknown) => void
}
export type WebSocketLike = {
  send: (data: ArrayBufferView | ArrayBuffer) => void
  close: (code?: number, reason?: string) => void
  addEventListener: (type: string, listener: (event: any) => void) => void
  binaryType?: string
}
export type NetworkWebSocketLike = Omit<WebSocketLike, 'send'> & {
  send: (data: string | ArrayBufferView | ArrayBuffer) => void
}
export type DanmakuClientDeps = {
  createSocket?: (url: string) => WebSocketLike
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}
export interface DanmakuClient {
  connect(): void
  close(): void
  readonly state: DanmakuState
  querySession?(kind: string, args?: unknown): Promise<unknown>
}

/** Internal room identities always include a platform; legacy callers still see bare Douyu IDs. */
export function danmakuRoom(input: string): { platform: DanmakuPlatform; room: string; key: string; external: string } {
  const colon = input.indexOf(':')
  if (colon > 0) {
    const prefix = input.slice(0, colon)
    if (prefix === 'douyu' || (DANMAKU_PLATFORM_PREFIX_RE.test(prefix) && !NON_DANMAKU_PREFIXES.has(prefix))) {
      const room = input.slice(colon + 1)
      return {
        platform: prefix as DanmakuPlatform,
        room,
        key: `${prefix}:${room}`,
        external: prefix === 'douyu' ? room : `${prefix}:${room}`,
      }
    }
  }
  return { platform: 'douyu', room: input, key: `douyu:${input}`, external: input }
}
