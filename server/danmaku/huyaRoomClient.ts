/** Two independent anonymous transports, one bounded room timeline. */
import { HuyaDanmakuClient, type HuyaDanmakuClientDeps } from './huyaClient'
import { HuyaSliceClient, type HuyaSliceClientDeps } from './huyaSliceClient'
import { HuyaOnTvClient, type HuyaOnTvClientDeps } from './huyaOnTvClient'
import { readHuyaOnTvPanel, type HuyaOnTvSnapshot } from '../platforms/huyaOnTv'
import type { HuyaDecodeSelfMeta } from './huyaProtocol'
import type { ChatMessage, DanmakuClient, DanmakuClientEvents, DanmakuState, HuyaLiveMessageMeta, RoomSignal } from './types'

export type HuyaSource = 'cdnws' | 'slice'
type SourceClient = DanmakuClient & { readonly diagnostics?: unknown }
/** Production defaults with optional source factories for isolated transport tests. */
export type HuyaRoomClientDeps = HuyaDanmakuClientDeps & {
  slice?: HuyaSliceClientDeps
  createSource?: (source: HuyaSource, events: DanmakuClientEvents) => SourceClient
  onTv?: { onSnapshot: (snapshot: HuyaOnTvSnapshot) => void; readPanel?: HuyaOnTvClientDeps['readPanel'] }
  /** Authoritative Huya account epoch probe bound at initial live delivery and late echoKey enrichment. */
  currentAccountEpoch?: () => number
}
const WINDOW_MS = 10 * 60_000
const MAX_SEEN = 8192
const MAX_GIFTS_PER_SECOND = 12
type Kind = 'chat' | 'gift' | 'signal'
type SeenRecord = {
  at: number
  mask: number
  kind: Kind
  deliveryToken: number
  firstEpoch: number | null
  idKey: string | null
  echoKey: string | null
}
type Received = { chats: number; gifts: number; signals: number }
const add = (n: number, count = 1) => Math.min(Number.MAX_SAFE_INTEGER, n + count)

export class HuyaRoomClient implements DanmakuClient {
  private readonly onTv: HuyaOnTvClient | null
  private readonly sources: Record<HuyaSource, SourceClient>
  private readonly decodedMeta: WeakMap<ChatMessage, HuyaDecodeSelfMeta>
  private readonly currentAccountEpoch?: () => number
  private readonly states: Record<HuyaSource, DanmakuState> = { cdnws: 'idle', slice: 'idle' }
  private readonly received: Record<HuyaSource, Received> = {
    cdnws: { chats: 0, gifts: 0, signals: 0 }, slice: { chats: 0, gifts: 0, signals: 0 },
  }
  private readonly seenRecords = new Set<SeenRecord>()
  private readonly seenById = new Map<string, SeenRecord>()
  private readonly seenByEcho = new Map<string, SeenRecord>()
  private readonly noIdSignals = new Map<string, { at: number; source: HuyaSource }>()
  private readonly now: () => number
  private deliverySeq = 0
  private active = false
  private generation = 0
  private stateValue: DanmakuState = 'idle'
  private chats = 0
  private gifts = 0
  private viewerSignals = 0
  private duplicates = 0
  private crossSourceDuplicates = 0
  private sameSourceRepeats = 0
  private unkeyedMessages = 0
  private signalsWithoutId = 0
  private signalValueDuplicates = 0
  private expired = 0
  private evicted = 0
  private giftWindow = Number.NEGATIVE_INFINITY
  private giftsInWindow = 0

  constructor(readonly room: string, private readonly events: DanmakuClientEvents, deps: HuyaRoomClientDeps = {}) {
    this.now = deps.now ?? Date.now
    this.decodedMeta = deps.decodedMeta ?? new WeakMap<ChatMessage, HuyaDecodeSelfMeta>()
    this.currentAccountEpoch = deps.currentAccountEpoch
    this.onTv = deps.onTv ? new HuyaOnTvClient(room, deps.onTv.onSnapshot, {
      ...deps, readPanel: deps.onTv.readPanel ?? readHuyaOnTvPanel,
    }) : null
    const create = (source: HuyaSource): SourceClient => {
      const callbacks: DanmakuClientEvents = {
        onMessage: () => {},
        onObservedMessage: message => { if (this.active) this.message(source, message) },
        onSignal: signal => { if (this.active) this.signal(source, signal) },
        onState: state => { if (this.active) { this.states[source] = state; this.publishState() } },
      }
      const sourceDeps = source === 'slice' ? { ...deps, ...deps.slice } : deps
      const transportDeps: HuyaSliceClientDeps = {
        ...sourceDeps,
        decodedMeta: this.decodedMeta,
        onRoomResolved: metadata => {
          if (this.active) this.onTv?.setIdentity(metadata)
          sourceDeps.onRoomResolved?.(metadata)
        },
      }
      return deps.createSource?.(source, callbacks) ?? (source === 'cdnws'
        ? new HuyaDanmakuClient(room, callbacks, transportDeps)
        : new HuyaSliceClient(room, callbacks, transportDeps))
    }
    this.sources = { cdnws: create('cdnws'), slice: create('slice') }
  }

  get state(): DanmakuState { return this.stateValue }

  get diagnostics() {
    this.prune()
    const coverage = { windowMs: WINDOW_MS, capacity: MAX_SEEN, tracked: this.seenRecords.size,
      cdnwsOnlyChats: 0, sliceOnlyChats: 0, bothChats: 0,
      cdnwsOnlyGifts: 0, sliceOnlyGifts: 0, bothGifts: 0,
      cdnwsOnlySignals: 0, sliceOnlySignals: 0, bothSignals: 0,
      evicted: this.evicted, expired: this.expired }
    for (const row of this.seenRecords) {
      const suffix = row.kind === 'chat' ? 'Chats' : row.kind === 'gift' ? 'Gifts' : 'Signals'
      const prefix = row.mask === 3 ? 'both' : row.mask === 1 ? 'cdnwsOnly' : 'sliceOnly'
      const key = (prefix + suffix) as 'bothChats'
      coverage[key]++
    }
    return {
      chats: this.chats, gifts: this.gifts, viewerSignals: this.viewerSignals,
      duplicates: this.duplicates, crossSourceDuplicates: this.crossSourceDuplicates, sameSourceRepeats: this.sameSourceRepeats,
      unkeyedMessages: this.unkeyedMessages, signalsWithoutId: this.signalsWithoutId, signalValueDuplicates: this.signalValueDuplicates,
      coverage,
      sources: {
        cdnws: { state: this.states.cdnws, ...this.received.cdnws, diagnostics: this.sources.cdnws.diagnostics ?? null },
        slice: { state: this.states.slice, ...this.received.slice, diagnostics: this.sources.slice.diagnostics ?? null },
      },
    }
  }

  connect(): void {
    if (this.active) return
    this.active = true
    const generation = ++this.generation
    this.states.cdnws = this.states.slice = 'connecting'
    this.publishState()
    for (const source of ['cdnws', 'slice'] as const) {
      if (!this.active || generation !== this.generation) break
      try { this.sources[source].connect() }
      catch { this.states[source] = 'reconnecting'; this.publishState() }
    }
  }

  close(): void {
    if (!this.active && this.stateValue === 'closed') return
    this.active = false
    this.generation++
    this.onTv?.close()
    for (const source of ['cdnws', 'slice'] as const) {
      try { this.sources[source].close() } catch { /* Independent teardown. */ }
      this.states[source] = 'closed'
    }
    this.seenRecords.clear()
    this.seenById.clear()
    this.seenByEcho.clear()
    this.noIdSignals.clear()
    this.stateValue = 'closed'
    this.events.onState('closed')
  }

  private publishState(): void {
    const values = Object.values(this.states)
    const state: DanmakuState = values.includes('connected') ? 'connected'
      : values.includes('connecting') ? 'connecting' : 'reconnecting'
    if (state === this.stateValue) return
    this.stateValue = state
    this.events.onState(state, state === 'connected' ? undefined
      : state === 'connecting' ? '正在连接虎牙弹幕' : '虎牙弹幕暂时不可用，正在重新连接')
    if (this.active && this.stateValue === state) this.onTv?.setConnected(state === 'connected')
  }

  private removeSeenRecord(record: SeenRecord): void {
    this.seenRecords.delete(record)
    if (record.idKey !== null && this.seenById.get(record.idKey) === record) this.seenById.delete(record.idKey)
    if (record.echoKey !== null && this.seenByEcho.get(record.echoKey) === record) this.seenByEcho.delete(record.echoKey)
  }

  private allocateSeenRecord(
    source: HuyaSource,
    kind: Kind,
    idKey: string | null,
    echoKey: string | null,
    firstEpoch: number | null,
  ): SeenRecord {
    if (this.seenRecords.size >= MAX_SEEN) {
      const oldest = this.seenRecords.values().next().value
      if (oldest) {
        this.removeSeenRecord(oldest)
        this.evicted = add(this.evicted)
      }
    }
    const mask = source === 'cdnws' ? 1 : 2
    const record: SeenRecord = {
      at: this.now(),
      mask,
      kind,
      deliveryToken: kind === 'chat' ? ++this.deliverySeq : 0,
      firstEpoch,
      idKey,
      echoKey,
    }
    this.seenRecords.add(record)
    if (idKey !== null) this.seenById.set(idKey, record)
    if (echoKey !== null) this.seenByEcho.set(echoKey, record)
    return record
  }

  private message(source: HuyaSource, message: ChatMessage): void {
    if (message.platform !== 'huya') return
    const generation = this.generation
    const kind = message.system ? 'gift' : 'chat'
    const count = kind === 'gift' ? 'gifts' : 'chats'
    this.received[source][count] = add(this.received[source][count])

    const decoded = this.decodedMeta.get(message)
    if (decoded) this.decodedMeta.delete(message)

    const id = /^huya:[^:]+:(\d+):([1-9]\d{0,18})$/.exec(message.id)
    const idKey = id ? 'id:' + id[1] + ':' + id[2] : null
    const currentEpoch = this.currentAccountEpoch ? this.currentAccountEpoch() : null
    let rawEchoKey = kind === 'chat' && decoded?.echoKey ? decoded.echoKey : null
    let decodedEpoch = kind === 'chat' && decoded ? decoded.accountEpoch : null
    if (rawEchoKey !== null && currentEpoch !== null && decodedEpoch !== currentEpoch) {
      // Stale decoded echo metadata from an older epoch is stripped immediately.
      rawEchoKey = null
      decodedEpoch = null
    }
    const echoKey = rawEchoKey !== null ? 'echo:' + rawEchoKey : null

    let liveMeta: HuyaLiveMessageMeta | undefined

    if (idKey !== null || echoKey !== null) {
      this.prune()
      const byId = idKey !== null ? this.seenById.get(idKey) : undefined
      const byEcho = echoKey !== null ? this.seenByEcho.get(echoKey) : undefined

      // Conflict ONLY when both sides have the same key category and differ, or two indexes hit different records.
      const isConflict = Boolean(
        (byId && byEcho && byId !== byEcho)
        || (byId && echoKey !== null && byId.echoKey !== null && byId.echoKey !== echoKey)
        || (byEcho && idKey !== null && byEcho.idKey !== null && byEcho.idKey !== idKey),
      )

      if (isConflict) {
        // Forward genuine conflicts as ordinary plain messages with echoKey & deliveryToken stripped.
        liveMeta = undefined
      } else if (byId || byEcho) {
        const hit = (byId ?? byEcho)!
        const mask = source === 'cdnws' ? 1 : 2
        this.duplicates = add(this.duplicates)
        if (hit.mask & mask) this.sameSourceRepeats = add(this.sameSourceRepeats)
        else this.crossSourceDuplicates = add(this.crossSourceDuplicates)
        hit.mask |= mask
        // Bidirectional atomic key attachment for whichever reliable key was missing on first delivery.
        if (idKey !== null && hit.idKey === null) {
          hit.idKey = idKey
          this.seenById.set(idKey, hit)
        }
        if (echoKey !== null && rawEchoKey !== null && hit.echoKey === null) {
          hit.echoKey = echoKey
          this.seenByEcho.set(echoKey, hit)
          // First-time echoKey attachment: enrich original live subscribers ONLY when first, late, and current epochs match.
          if (hit.deliveryToken > 0
            && hit.firstEpoch !== null
            && decodedEpoch !== null
            && decodedEpoch === hit.firstEpoch
            && (currentEpoch === null || currentEpoch === hit.firstEpoch)) {
            this.events.onMessageMeta?.({
              room: this.room,
              deliveryToken: hit.deliveryToken,
              accountEpoch: hit.firstEpoch,
              echoKey: rawEchoKey,
            })
          }
        }
        return
      } else {
        const firstEpoch = kind === 'chat' ? (currentEpoch ?? decodedEpoch) : null
        const created = this.allocateSeenRecord(source, kind, idKey, echoKey, firstEpoch)
        if (kind === 'chat' && created.deliveryToken > 0 && created.firstEpoch !== null) {
          liveMeta = {
            deliveryToken: created.deliveryToken,
            accountEpoch: created.firstEpoch,
            ...(rawEchoKey !== null ? { echoKey: rawEchoKey } : {}),
          }
        }
      }
    } else {
      this.unkeyedMessages = add(this.unkeyedMessages)
    }

    this.events.onObservedMessage?.(message)
    if (!this.active || generation !== this.generation) return
    if (kind === 'gift') {
      const now = this.now()
      if (now < this.giftWindow || now - this.giftWindow >= 1000) { this.giftWindow = now; this.giftsInWindow = 0 }
      if (this.giftsInWindow >= MAX_GIFTS_PER_SECOND) return
      this.giftsInWindow++
      this.gifts = add(this.gifts)
    } else this.chats = add(this.chats)
    this.events.onMessage(message, liveMeta)
  }

  private signal(source: HuyaSource, signal: RoomSignal): void {
    if (signal.platform !== 'huya' || signal.kind !== 'viewers') return
    this.received[source].signals = add(this.received[source].signals)
    if (signal.messageId && /^[1-9]\d{0,18}$/.test(signal.messageId)) {
      if (!this.acceptSignal(source, 'id:8006:' + signal.messageId)) return
    } else {
      this.signalsWithoutId = add(this.signalsWithoutId)
      const now = this.now(), key = String(signal.count), previous = this.noIdSignals.get(key)
      if (previous && previous.source !== source && now >= previous.at && now - previous.at <= 1000) {
        this.signalValueDuplicates = add(this.signalValueDuplicates)
        return
      }
      if (this.noIdSignals.size >= 64) this.noIdSignals.delete(this.noIdSignals.keys().next().value!)
      this.noIdSignals.set(key, { at: now, source })
    }
    this.viewerSignals = add(this.viewerSignals)
    this.events.onSignal?.(signal)
  }

  private acceptSignal(source: HuyaSource, key: string): boolean {
    this.prune()
    const mask = source === 'cdnws' ? 1 : 2
    const row = this.seenById.get(key)
    if (row) {
      this.duplicates = add(this.duplicates)
      if (row.mask & mask) this.sameSourceRepeats = add(this.sameSourceRepeats)
      else this.crossSourceDuplicates = add(this.crossSourceDuplicates)
      row.mask |= mask
      return false
    }
    this.allocateSeenRecord(source, 'signal', key, null, null)
    return true
  }

  private prune(): void {
    const now = this.now()
    for (const row of this.seenRecords) {
      if (now >= row.at && now - row.at < WINDOW_MS) break
      this.removeSeenRecord(row)
      this.expired = add(this.expired)
    }
  }
}
