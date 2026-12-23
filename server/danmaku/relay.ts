/**
 * Danmaku relay: one upstream client per room, fanned out to local renderer subscribers
 * through a transport-neutral callback.
 *
 * Rooms are reference-counted: the upstream socket opens with the
 * first subscriber and closes shortly after the last one leaves, so a closed tab does not
 * leave a connection running forever.
 */

import { DouyuDanmakuClient } from './douyuClient'
import { DouyinDanmakuClient, type DouyinDanmakuClientDeps } from './douyinClient'
import { HuyaRoomClient, type HuyaRoomClientDeps } from './huyaRoomClient'
import { BilibiliDanmakuClient, type BilibiliDeps } from './bilibiliClient'
import { BilibiliRoomMetrics, summarizeBilibiliRoom } from '../platforms/bilibiliRoomInsights'
import type { BilibiliChatMessage, BilibiliCountSignal } from './bilibiliEvents'
import type { HuyaOnTvSnapshot } from '../platforms/huyaOnTv'
import { ERROR_TEXT } from '../featureApiError'
import type { PlatformHostRouter } from '../../electron/plugins/platformHost'
import { danmakuRoom, type ChatMessage, type DanmakuClient, type DanmakuClientDeps,
  type DanmakuClientEvents, type DanmakuPlatform, type DanmakuState, type HuyaLiveMessageMeta, type RoomSignal } from './types'

/** Grace period before dropping an idle room, so a page reload reuses the connection. */
const IDLE_CLOSE_MS = 10_000
/** Bound the replay buffer; danmaku is worthless once it is minutes old. */
const REPLAY_LIMIT = 50
const SUPER_CHAT_LIMIT = 200
const MAX_LIVE_DELIVERIES = 512
export const MAX_ROOMS = 64
export type RawDanmakuEvent = { platform: DanmakuPlatform } & ({ type: 'message'; message: ChatMessage }
  | { type: 'signal'; signal: RoomSignal }
  | { type: 'state'; room: string; state: DanmakuState })

export type DanmakuRelayDeps = DanmakuClientDeps & {
  huya?: HuyaRoomClientDeps
  douyin?: DouyinDanmakuClientDeps
  bilibili?: BilibiliDeps
  platformHost?: PlatformHostRouter
  builtinPlatformsEnabled?: boolean
  createClient?: (platform: DanmakuPlatform, room: string, events: DanmakuClientEvents) => DanmakuClient
}

type Subscriber = {
  id: number
  write: (event: string, data: unknown, meta?: HuyaLiveMessageMeta) => boolean | void
  close: () => void
}

type LiveDeliveryRecord = {
  accountEpoch: number
  subscribers: Set<number>
}

type Room = {
  key: string
  identity: ReturnType<typeof danmakuRoom>
  ownerSignature: string
  clientGen: number
  client: DanmakuClient
  subscribers: Map<number, Subscriber>
  recent: ChatMessage[]
  liveDeliveries: Map<number, LiveDeliveryRecord>
  state: DanmakuState
  detail?: string
  idleTimer: unknown
  huyaOnTv?: HuyaOnTvSnapshot
  bilibiliObserved: BilibiliChatMessage[]
  bilibiliSuperChats: BilibiliChatMessage[]
  bilibiliTruncated: boolean
  removedSuperChats: Set<string>
}

export class DanmakuRelay {
  private readonly rooms = new Map<string, Room>()
  private nextSubscriberId = 1
  private readonly observers = new Set<(event: RawDanmakuEvent) => void>()
  private readonly bilibiliMetrics = new BilibiliRoomMetrics()
  private readonly releaseOwnerWatcher?: () => void

  constructor(private readonly deps: DanmakuRelayDeps = {}) {
    if (deps.platformHost) {
      this.releaseOwnerWatcher = deps.platformHost.onPlatformOwnerChanged(({ platformId, pluginId, reason }) => {
        if (!deps.platformHost!.isCatalogPrepared()) return
        const nextSig = this.ownerSignature(platformId)
        for (const room of [...this.rooms.values()]) {
          if (room.identity.platform !== platformId) continue
          if (room.ownerSignature === 'catalog-pending') continue
          if (room.ownerSignature === nextSig) continue
          if (
            reason === 'boot-activating'
            && pluginId
            && room.ownerSignature === `plugin:${pluginId}:0`
            && room.client.state !== 'closed'
          ) {
            // Same plugin transitioning from reserved generation 0 (dormant/boot) -> active generation N:
            // the existing PluginDanmakuClient is already awaiting `whenPlatformReady`, so adopt the
            // new generation signature without closing & double-opening the session.
            room.ownerSignature = nextSig
            continue
          }
          this.rebuildRoomClient(room, nextSig)
        }
      })
    }
  }

  observe(listener: (event: RawDanmakuEvent) => void): () => void {
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }

  get roomCount(): number {
    return this.rooms.size
  }

  stateOf(roomId: string): DanmakuState {
    return this.rooms.get(danmakuRoom(roomId).key)?.state ?? 'idle'
  }

  subscriberCount(roomId: string): number {
    return this.rooms.get(danmakuRoom(roomId).key)?.subscribers.size ?? 0
  }

  closeIdleRoom(roomId: string): void {
    const room = this.rooms.get(danmakuRoom(roomId).key)
    if (!room || room.subscribers.size > 0) return
    if (room.idleTimer !== null) this.clearTimer(room.idleTimer)
    this.rooms.delete(room.key)
    room.client.close()
  }

  activeDouyinClient(roomId: string): DouyinDanmakuClient | null {
    const room = this.rooms.get(danmakuRoom(roomId).key)
    return room?.subscribers.size && room.client instanceof DouyinDanmakuClient ? room.client : null
  }

  activeClient(roomId: string): DanmakuClient | null {
    const room = this.rooms.get(danmakuRoom(roomId).key)
    return room?.subscribers.size ? room.client : null
  }

  async queryRoomClient(roomId: string, kind: string, args?: unknown): Promise<unknown> {
    const client = this.activeClient(roomId)
    if (!client?.querySession) return null
    return client.querySession(kind, args)
  }

  bilibiliRoomInsights(roomId: string) {
    const room = this.rooms.get(roomId)
    const now = Date.now()
    const observed = room?.bilibiliObserved ?? []
    const seenIds = new Set(observed.map(message => message.id))
    const preservedSuperChats = (room?.bilibiliSuperChats ?? []).filter(message =>
      !seenIds.has(message.id) && (!message.superChat || !room?.removedSuperChats.has(message.superChat.id)))
    const messages = preservedSuperChats.length ? [...preservedSuperChats, ...observed] : observed
    const receivedLastMinute = observed.filter(message => message.receivedAt >= now - 60_000 && !message.system && !message.superChat && !message.bilibiliGift).length
    return summarizeBilibiliRoom({ room: roomId, messages, rate: { receivedLastMinute }, capacity: REPLAY_LIMIT,
      truncated: room?.bilibiliTruncated ?? false, checkedAt: now }, this.bilibiliMetrics.read(roomId))
  }

  /** Attach a transport-neutral subscriber. Returns null when the room cap is already reached. */
  subscribe(roomId: string, subscriber: Omit<Subscriber, 'id'>): (() => void) | null {
    const identity = danmakuRoom(roomId)
    let room = this.rooms.get(identity.key)
    if (!room && this.rooms.size >= MAX_ROOMS) return null

    if (!room) {
      room = this.openRoom(roomId)
    } else {
      if (room.idleTimer !== null) {
        this.clearTimer(room.idleTimer)
        room.idleTimer = null
        if (identity.platform === 'douyin' && room.ownerSignature !== 'catalog-pending' && room.ownerSignature !== 'catalog-failed') {
          // An explicit disconnect/reconnect must refresh session metadata and login state.
          room.recent = []
          room.client.close()
          room.client.connect()
        }
      }
      if (room.ownerSignature === 'catalog-failed' && this.deps.platformHost?.isCatalogPrepared()) {
        if (room.subscribers.size === 0) {
          room.client.close()
          this.rooms.delete(room.key)
          room = this.openRoom(roomId)
        } else {
          this.rebuildRoomClient(room, this.ownerSignature(identity.platform))
        }
      }
    }

    const id = this.nextSubscriberId++
    const entry: Subscriber = { id, ...subscriber }
    room.subscribers.set(id, entry)

    try {
      entry.write('state', { room: identity.external, state: room.state, detail: room.detail })
      if (room.huyaOnTv) entry.write('huya-on-tv', room.huyaOnTv)
      // Replay recent messages so a late subscriber's overlay is not empty for 30s.
      for (const message of room.recent) entry.write('danmaku', message)
    } catch {
      room.subscribers.delete(id)
      if (room.subscribers.size === 0) this.scheduleIdleClose(room)
      return () => {}
    }

    const currentRoom = room
    return () => {
      if (currentRoom.subscribers.delete(id)) {
        for (const delivery of currentRoom.liveDeliveries.values()) delivery.subscribers.delete(id)
        if (currentRoom.subscribers.size === 0) this.scheduleIdleClose(currentRoom)
      }
    }
  }

  closeAll(): void {
    this.releaseOwnerWatcher?.()
    const rooms = [...this.rooms.values()]
    this.rooms.clear()
    for (const room of rooms) {
      room.clientGen += 1
      if (room.idleTimer !== null) this.clearTimer(room.idleTimer)
      room.idleTimer = null
      room.liveDeliveries.clear()
      room.client.close()
      for (const subscriber of room.subscribers.values()) {
        try { subscriber.close() } catch { /* A destroyed renderer must not interrupt teardown. */ }
      }
      room.subscribers.clear()
    }
  }

  /** Migrate all active rooms for `platform` to its current platform owner while preserving subscribers. */
  migratePlatform(platform: DanmakuPlatform): void {
    const catalogPending = Boolean(this.deps.platformHost && !this.deps.platformHost.isCatalogPrepared())
    const nextSig = catalogPending ? 'catalog-pending' : this.ownerSignature(platform)
    for (const room of [...this.rooms.values()]) {
      if (room.identity.platform !== platform) continue
      if (catalogPending) {
        if (room.ownerSignature === 'catalog-pending') continue
        this.startCatalogWait(room)
        continue
      }
      this.rebuildRoomClient(room, nextSig)
    }
  }

  /** Refresh live receive sessions after a login change without dropping subscribers. */
  refreshPlatform(platform: DanmakuPlatform): void {
    const catalogPending = Boolean(this.deps.platformHost && !this.deps.platformHost.isCatalogPrepared())
    const nextSig = catalogPending ? 'catalog-pending' : this.ownerSignature(platform)
    for (const room of [...this.rooms.values()]) {
      if (!room.key.startsWith(`${platform}:`)) continue
      if (catalogPending) {
        if (room.ownerSignature === 'catalog-pending') continue
        this.startCatalogWait(room)
        continue
      }
      if (room.ownerSignature !== nextSig) {
        this.rebuildRoomClient(room, nextSig)
        continue
      }
      room.recent = []
      room.liveDeliveries.clear()
      room.bilibiliObserved = []
      room.bilibiliSuperChats = []
      room.bilibiliTruncated = false
      room.client.close()
      if (room.subscribers.size > 0) room.client.connect()
    }
  }

  /** An explicit retry refreshes the shared connection, including any PiP subscribers. */
  reconnectRoom(roomId: string): boolean {
    const room = this.rooms.get(danmakuRoom(roomId).key)
    if (!room || room.subscribers.size === 0) return false
    if (this.deps.platformHost && !this.deps.platformHost.isCatalogPrepared()) {
      if (room.ownerSignature === 'catalog-pending') return true
      this.startCatalogWait(room)
      return true
    }
    const nextSig = this.ownerSignature(room.identity.platform)
    if (room.ownerSignature !== nextSig) {
      this.rebuildRoomClient(room, nextSig)
      return true
    }
    room.recent = []
    room.liveDeliveries.clear()
    room.client.close()
    room.client.connect()
    return true
  }

  private isBuiltinEnabled(): boolean {
    return this.deps.builtinPlatformsEnabled ?? this.deps.platformHost?.builtinPlatformsEnabled ?? false
  }

  private ownerSignature(platform: DanmakuPlatform): string {
    const host = this.deps.platformHost
    if (!host) return this.isBuiltinEnabled() ? 'builtin' : 'pure-core-missing'
    const entry = host.getPlatformCatalog().find(p => p.id === platform)
    if (entry && entry.source === 'plugin') {
      return `plugin:${entry.ownerPluginId ?? ''}:${entry.ownerGeneration ?? ''}`
    }
    return this.isBuiltinEnabled() ? 'builtin' : 'pure-core-missing'
  }

  private rebuildRoomClient(room: Room, nextSig: string): void {
    if (this.rooms.get(room.key) !== room) return
    room.clientGen += 1
    const oldClient = room.client
    room.recent = []
    room.liveDeliveries.clear()
    room.bilibiliObserved = []
    room.bilibiliSuperChats = []
    room.bilibiliTruncated = false
    room.removedSuperChats.clear()
    room.huyaOnTv = undefined
    oldClient.close()
    if (room.subscribers.size === 0) {
      if (room.idleTimer !== null) {
        this.clearTimer(room.idleTimer)
        room.idleTimer = null
      }
      this.rooms.delete(room.key)
      return
    }
    room.ownerSignature = nextSig
    room.state = 'connecting'
    room.detail = undefined
    room.client = this.createClientForRoom(room, room.clientGen)
    room.client.connect()
  }

  private createClientForRoom(room: Room, clientGen: number): DanmakuClient {
    const identity = room.identity
    const isCurrent = () => this.rooms.get(room.key) === room && room.clientGen === clientGen
    const normalize = (message: ChatMessage): ChatMessage => ({
      ...message,
      platform: identity.platform as ChatMessage['platform'],
      room: identity.external,
    })
    const events: DanmakuClientEvents = {
      onMessage: (message, meta) => {
        if (!isCurrent()) return
        if (identity.platform === 'bilibili' && (message.room !== identity.external
          || (message.superChat && room.removedSuperChats.has(message.superChat.id)))) return
        const clean = normalize(message)
        room.recent.push(clean)
        if (room.recent.length > REPLAY_LIMIT) room.recent.shift()
        if (identity.platform === 'huya' && meta && meta.accountEpoch !== null) {
          const delivered = this.broadcast(room, 'danmaku', clean, meta)
          if (delivered.size > 0) {
            if (room.liveDeliveries.size >= MAX_LIVE_DELIVERIES) {
              const oldest = room.liveDeliveries.keys().next().value
              if (oldest !== undefined) room.liveDeliveries.delete(oldest)
            }
            room.liveDeliveries.set(meta.deliveryToken, { accountEpoch: meta.accountEpoch, subscribers: delivered })
          }
          return
        }
        this.broadcast(room, 'danmaku', clean)
      },
      onMessageMeta: meta => {
        if (!isCurrent()) return
        if (identity.platform !== 'huya' || meta.room !== identity.room) return
        const delivery = room.liveDeliveries.get(meta.deliveryToken)
        if (!delivery || delivery.accountEpoch !== meta.accountEpoch) return
        const outboundMeta = { ...meta, room: identity.external }
        let dropped = false
        for (const subscriberId of [...delivery.subscribers]) {
          const subscriber = room.subscribers.get(subscriberId)
          if (!subscriber) {
            delivery.subscribers.delete(subscriberId)
            continue
          }
          try {
            subscriber.write('huya-echo-meta', outboundMeta)
          } catch {
            room.subscribers.delete(subscriberId)
            delivery.subscribers.delete(subscriberId)
            dropped = true
          }
        }
        if (dropped && room.subscribers.size === 0) this.scheduleIdleClose(room)
      },
      onObservedMessage: message => {
        if (!isCurrent()) return
        if (identity.platform === 'bilibili' && message.platform === 'bilibili' && message.room === identity.external) {
          const bilibiliMessage = message as BilibiliChatMessage
          if (bilibiliMessage.superChat && !room.removedSuperChats.has(bilibiliMessage.superChat.id)) {
            if (!room.bilibiliSuperChats.some(existing => existing.superChat?.id === bilibiliMessage.superChat?.id)) {
              room.bilibiliSuperChats.push(bilibiliMessage)
              if (room.bilibiliSuperChats.length > SUPER_CHAT_LIMIT) room.bilibiliSuperChats.shift()
            }
          }
          room.bilibiliObserved.push(bilibiliMessage)
          if (room.bilibiliObserved.length > REPLAY_LIMIT) { room.bilibiliObserved.shift(); room.bilibiliTruncated = true }
        }
        this.observeRaw({ platform: identity.platform, type: 'message', message: normalize(message) })
      },
      onSignal: signal => {
        if (!isCurrent()) return
        if (identity.platform === 'bilibili' && signal.room !== identity.external) return
        signal = { ...signal, platform: identity.platform, room: identity.external } as RoomSignal
        if (signal.platform === 'bilibili') {
          if (signal.kind === 'super-chat-delete' && 'ids' in signal && Array.isArray(signal.ids)) {
            for (const id of signal.ids) room.removedSuperChats.add(id)
            while (room.removedSuperChats.size > 512) room.removedSuperChats.delete(room.removedSuperChats.values().next().value!)
            room.recent = room.recent.filter(message => !message.superChat || !room.removedSuperChats.has(message.superChat.id))
            room.bilibiliObserved = room.bilibiliObserved.filter(message => !message.superChat || !room.removedSuperChats.has(message.superChat.id))
            room.bilibiliSuperChats = room.bilibiliSuperChats.filter(message => !message.superChat || !room.removedSuperChats.has(message.superChat.id))
          } else if ((signal.kind === 'popularity' || signal.kind === 'watched' || signal.kind === 'likes') && typeof signal.count === 'number') {
            this.bilibiliMetrics.observe(signal as BilibiliCountSignal)
          }
        }
        this.observeRaw({ platform: identity.platform, type: 'signal', signal })
        this.broadcast(room, 'room-signal', signal)
      },
      onState: (state, detail) => {
        if (!isCurrent()) return
        if (state !== 'connected') room.huyaOnTv = undefined
        room.state = state
        room.detail = detail
        this.observeRaw({ platform: identity.platform, type: 'state', room: identity.external, state })
        this.broadcast(room, 'state', { room: identity.external, state, detail })
      },
      onExtra: (event, data) => {
        if (!isCurrent()) return
        if (event === 'huya-on-tv' && identity.platform === 'huya') {
          const snapshot = data as HuyaOnTvSnapshot | undefined
          if (!snapshot || snapshot.room !== identity.external || room.state !== 'connected') return
          room.huyaOnTv = snapshot
          this.deps.huya?.onTv?.onSnapshot(snapshot)
        }
        this.broadcast(room, event, data)
      },
    }
    if (this.deps.platformHost && !this.deps.platformHost.isCatalogPrepared()) {
      const detail = this.deps.platformHost.getCatalogError() ?? '平台插件目录正在初始化，请稍后重试'
      return {
        get state(): DanmakuState { return 'closed' },
        connect() { events.onState('closed', detail) },
        close() {},
      }
    }
    const pluginClient = this.deps.platformHost?.createDanmakuClient(identity.platform, identity.room, events) ?? null
    if (pluginClient) return pluginClient
    if (!this.isBuiltinEnabled()) {
      return {
        get state(): DanmakuState { return 'closed' },
        connect() { events.onState('closed', ERROR_TEXT['plugin-required']) },
        close() {},
      }
    }
    const customClient = this.deps.createClient?.(identity.platform, identity.room, events)
    if (customClient) {
      this.deps.platformHost?.recordBuiltinCall(identity.platform, 'danmaku')
      return customClient
    }
    this.deps.platformHost?.recordBuiltinCall(identity.platform, 'danmaku')
    return identity.platform === 'douyin'
      ? new DouyinDanmakuClient(identity.room, events, this.deps.douyin ?? {
        resolveRoom: async () => { throw new Error('抖音弹幕服务尚未配置') },
        createSocket: () => { throw new Error('抖音弹幕服务尚未配置') },
      })
      : identity.platform === 'huya'
        ? new HuyaRoomClient(identity.room, events, { ...this.deps, ...this.deps.huya,
          onTv: this.deps.huya?.onTv && { ...this.deps.huya.onTv, onSnapshot: snapshot => {
            if (!isCurrent() || snapshot.room !== identity.external || room.state !== 'connected') return
            room.huyaOnTv = snapshot
            this.deps.huya?.onTv?.onSnapshot(snapshot)
            this.broadcast(room, 'huya-on-tv', snapshot)
          } } })
        : identity.platform === 'bilibili'
          ? new BilibiliDanmakuClient(identity.room, events, this.deps.bilibili ?? {
            resolveRoom: async () => { throw new Error('哔哩哔哩弹幕暂不可用') },
            createSocket: () => { throw new Error('哔哩哔哩弹幕暂不可用') },
          })
          : identity.platform === 'douyu'
            ? new DouyuDanmakuClient(identity.room, events, this.deps)
            : {
                get state(): DanmakuState { return 'closed' },
                connect() { events.onState('closed', '该平台暂未安装弹幕插件') },
                close() {},
              }
  }

  private startCatalogWait(room: Room): void {
    const platformHost = this.deps.platformHost
    if (!platformHost) return
    room.clientGen += 1
    room.client?.close()
    room.ownerSignature = 'catalog-pending'
    room.state = 'connecting'
    room.detail = undefined
    const pendingController = new AbortController()
    let pendingState: DanmakuState = 'connecting'
    const capturedGen = room.clientGen
    room.client = {
      get state(): DanmakuState { return pendingState },
      connect() {},
      close() {
        pendingState = 'closed'
        pendingController.abort()
      },
    }
    void platformHost.whenCatalogPrepared(pendingController.signal).then(prep => {
      if (pendingController.signal.aborted || this.rooms.get(room.key) !== room || room.clientGen !== capturedGen) {
        return
      }
      if (!prep.ok) {
        pendingState = 'closed'
        room.state = 'closed'
        room.detail = prep.message
        room.ownerSignature = 'catalog-failed'
        this.observeRaw({ platform: room.identity.platform, type: 'state', room: room.identity.external, state: 'closed' })
        this.broadcast(room, 'state', { room: room.identity.external, state: 'closed', detail: prep.message })
        return
      }
      const nextSig = this.ownerSignature(room.identity.platform)
      room.ownerSignature = nextSig
      room.client = this.createClientForRoom(room, capturedGen)
      room.client.connect()
    })
  }

  private openRoom(roomId: string): Room {
    const identity = danmakuRoom(roomId)
    const waitForCatalog = Boolean(this.deps.platformHost && !this.deps.platformHost.isCatalogPrepared())
    const room: Room = {
      key: identity.key,
      identity,
      ownerSignature: waitForCatalog ? 'catalog-pending' : this.ownerSignature(identity.platform),
      clientGen: 1,
      subscribers: new Map(),
      recent: [],
      liveDeliveries: new Map(),
      state: 'connecting',
      idleTimer: null,
      bilibiliObserved: [],
      bilibiliSuperChats: [],
      bilibiliTruncated: false,
      removedSuperChats: new Set(),
      client: null as unknown as DanmakuClient,
    }
    this.rooms.set(identity.key, room)
    if (waitForCatalog) {
      this.startCatalogWait(room)
      return room
    }
    room.client = this.createClientForRoom(room, room.clientGen)
    room.client.connect()
    return room
  }

  private broadcast(room: Room, event: string, data: unknown, meta?: HuyaLiveMessageMeta): Set<number> {
    const delivered = new Set<number>()
    let dropped = false
    for (const subscriber of room.subscribers.values()) {
      try {
        const sent = meta !== undefined ? subscriber.write(event, data, meta) : subscriber.write(event, data)
        if (sent === true) delivered.add(subscriber.id)
      } catch {
        room.subscribers.delete(subscriber.id)
        for (const record of room.liveDeliveries.values()) record.subscribers.delete(subscriber.id)
        dropped = true
      }
    }
    if (dropped && room.subscribers.size === 0) this.scheduleIdleClose(room)
    return delivered
  }

  private observeRaw(event: RawDanmakuEvent): void {
    for (const observer of this.observers) { try { observer(event) } catch { /* Observers cannot tear down the shared socket. */ } }
  }

  private scheduleIdleClose(room: Room): void {
    if (this.rooms.get(room.key) !== room) return
    if (room.idleTimer !== null) this.clearTimer(room.idleTimer)
    room.idleTimer = this.setTimer(() => {
      room.idleTimer = null
      if (this.rooms.get(room.key) === room) this.closeIdleRoom(room.key)
    }, IDLE_CLOSE_MS)
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return this.deps.setTimer ? this.deps.setTimer(fn, ms) : setTimeout(fn, ms)
  }

  private clearTimer(handle: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(handle)
    else clearTimeout(handle as never)
  }
}
