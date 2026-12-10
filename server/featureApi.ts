import { types as utilTypes } from 'node:util'
import { diagnosticDetails } from './errorDetails'
import type { ApiResult } from '../src/app/apiClient'
import { FEATURE_METHODS, type FeatureMethod, type FeatureMethods, type FeatureCallContext, type FeatureEvent } from '../electron/featureContracts'
import type { DanmakuFeatures } from '../electron/danmakuFeatures'
import { composeMessage } from '../src/core/messageComposition'
import { readHistoryQuery } from './danmaku/messageHistory'
import { normalizeDouyuUid } from '../src/core/douyuMetadata'
import { isDouyuAccountId, type DouyuAccountManager } from '../electron/douyuAccounts'
import type { DouyuTaskManager } from '../electron/douyuTasks'
import type { DouyuInsightsGateway } from './douyu/insightsGateway'
import { DOUYU_MUTE_MINUTES, type DouyuModeration } from './douyu/moderation'
import type { DouyuInsightsService } from './douyu/insightsService'
import type { DouyuMessageSender } from './douyu/messageSender'
import type { AppUpdateService } from '../electron/appUpdateService'
import { DouyuReadCache } from './douyu/readCache'
import { ERROR_TEXT, FeatureApiError, type FeatureErrorCode } from './featureApiError'

export type { FeatureCallContext, FeatureEvent } from '../electron/featureContracts'
export { FeatureApiError, type FeatureErrorCode } from './featureApiError'
export type FeatureHandler<K extends FeatureMethod> = (args: FeatureMethods[K]['args'], context: FeatureCallContext) => FeatureMethods[K]['result'] | Promise<FeatureMethods[K]['result']>
export type FeatureHandlers = { [K in FeatureMethod]?: FeatureHandler<K> }
export type WithFeatureAccount = <T>(accountId: string, run: (signal: AbortSignal) => T | Promise<T>) => Promise<T>
const invalid = (): never => { throw new FeatureApiError('invalid-arguments') }
const whitelist: ReadonlySet<string> = new Set(FEATURE_METHODS)
type StoredHandler = (args: never, context: FeatureCallContext) => unknown

/** Extension dispatch only. DesktopService validates JSON data/size before delegation. */
export class FeatureApi {
  private readonly handlers = new Map<string, StoredHandler>()
  private readonly listeners = new Set<(event: FeatureEvent) => void>()
  private disposed = false
  constructor(handlers: FeatureHandlers = {}) { this.register(handlers) }
  register(handlers: FeatureHandlers): void
  register<K extends FeatureMethod>(method: K, handler: FeatureHandler<K>): void
  register<K extends FeatureMethod>(methodOrMap: K | FeatureHandlers, handler?: FeatureHandler<K>): void {
    if (this.disposed) throw new FeatureApiError('service-closed')
    const entries = typeof methodOrMap === 'string' ? [[methodOrMap, handler] as const] : Object.entries(fields(methodOrMap, [], FEATURE_METHODS))
    for (const [method, callback] of entries) {
      if (!whitelist.has(method) || method === 'activateDouyuRoom' || typeof callback !== 'function') throw new FeatureApiError('invalid-arguments')
    }
    for (const [method, callback] of entries) this.handlers.set(method, callback as StoredHandler)
  }
  has(method: unknown): method is FeatureMethod { return !this.disposed && typeof method === 'string' && this.handlers.has(method) }
  async invoke(method: unknown, args: unknown, context: FeatureCallContext = {}): Promise<ApiResult<unknown>> {
    if (this.disposed) return { ok: false, code: 'service-closed', message: ERROR_TEXT['service-closed'] }
    if (typeof method !== 'string' || !this.handlers.has(method)) return { ok: false, code: 'not-found', message: ERROR_TEXT['not-found'] }
    try {
      const { senderId } = fields(context, [], ['senderId'])
      if (senderId !== undefined && (typeof senderId !== 'number' || !Number.isSafeInteger(senderId) || senderId < 1)) throw new FeatureApiError('forbidden')
      const trustedContext = Object.freeze(senderId === undefined ? {} : { senderId: senderId as number })
      const value = await this.handlers.get(method)!(args as never, trustedContext)
      if (this.disposed) throw new FeatureApiError('service-closed')
      return { ok: true, value }
    } catch (error) {
      // Keep fixed public text alongside bounded, redacted original diagnostics.
      const detail = diagnosticDetails(error)
      const isError = !utilTypes.isProxy(error) && error instanceof Error
      const descriptor = isError ? Object.getOwnPropertyDescriptor(error, 'code') : undefined
      const code: unknown = descriptor && 'value' in descriptor ? descriptor.value : undefined
      if (typeof code === 'string' && Object.hasOwn(ERROR_TEXT, code)) return { ok: false, code, message: ERROR_TEXT[code as FeatureErrorCode], detail }
      const name = isError ? Object.getOwnPropertyDescriptor(error, 'name') : undefined
      if ((name && 'value' in name && name.value === 'AbortError') || (!name && isError && error instanceof DOMException && error.name === 'AbortError')) {
        return { ok: false, code: 'cancelled', message: ERROR_TEXT.cancelled, detail }
      }
      return { ok: false, code: 'internal-error', message: '本地服务无法完成此操作', detail }
    }
  }
  subscribe(listener: (event: FeatureEvent) => void): () => void {
    if (!this.disposed) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  publish(event: FeatureEvent): void {
    if (this.disposed) return
    const value = fields(event, ['topic', 'data'])
    if (typeof value.topic !== 'string' || !/^[a-zA-Z][a-zA-Z0-9:._-]{0,63}$/.test(value.topic)) throw new FeatureApiError('invalid-arguments')
    let snapshot: FeatureEvent
    try { snapshot = structuredClone({ topic: value.topic, data: value.data }) } catch { return invalid() }
    for (const listener of this.listeners) try { listener(structuredClone(snapshot)) } catch { /* A destroyed view cannot block other recipients. */ }
  }
  dispose(): void { this.disposed = true; this.handlers.clear(); this.listeners.clear() }
}

function fields(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  try {
    if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw) as object | null)) return invalid()
    const keys = [...required, ...optional]
    if (Reflect.ownKeys(raw).some(key => typeof key !== 'string' || !keys.includes(key))) return invalid()
    const result: Record<string, unknown> = {}
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key)
      if (!descriptor) { if (required.includes(key)) return invalid(); continue }
      if (!('value' in descriptor)) return invalid()
      result[key] = descriptor.value
    }
    return result
  } catch { return invalid() }
}
const room = (value: unknown): string => typeof value === 'string' && /^[1-9][0-9]{0,11}$/.test(value) ? value : invalid()
const account = (value: unknown): string => isDouyuAccountId(value) ? value : invalid()
const uid = (value: unknown): string => normalizeDouyuUid(value) || invalid()
const boundedText = (value: unknown, limit: number): string => typeof value === 'string' && !!value.trim() && value.length <= limit && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value) ? value : invalid()
const noArgs = (args: unknown): void => { if (args !== undefined) invalid() }
const requiredService = <T>(service: T | undefined): T => { if (!service) throw new FeatureApiError('not-available'); return service }
function query(raw: unknown) { try { return readHistoryQuery(fields(raw === undefined ? {} : raw, [], ['room', 'uid', 'query', 'page', 'pageSize'])) } catch { return invalid() } }

/** Reject promptly on invalidation even when an injected provider ignores AbortSignal. */
function abortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { signal.removeEventListener('abort', aborted); reject(new FeatureApiError('cancelled')) }
    if (signal.aborted) { aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    const settle = (finish: () => void) => { signal.removeEventListener('abort', aborted); if (signal.aborted) aborted(); else finish() }
    try { Promise.resolve(run()).then(value => settle(() => resolve(value)), error => settle(() => reject(error))) }
    catch (error) { settle(() => reject(error)) }
  })
}

/** Per-operation account generation guard, including switch-away-and-back and re-login. */
export function createFeatureAccountGuard(accounts: Pick<DouyuAccountManager, 'activeAccountId' | 'isBusy' | 'activeLoginStatus' | 'subscribe'>,
  lifetime?: AbortSignal): WithFeatureAccount {
  return async <T>(accountId: string, run: (signal: AbortSignal) => T | Promise<T>): Promise<T> => {
    account(accountId)
    if (accounts.activeAccountId !== accountId) throw new FeatureApiError('account-changed')
    if (accounts.isBusy(accountId)) throw new FeatureApiError('account-busy')
    const owner = new AbortController()
    const combined = lifetime ? AbortSignal.any([lifetime, owner.signal]) : owner.signal
    const release = accounts.subscribe(event => {
      if (event.type === 'changed' || accounts.activeAccountId !== accountId || accounts.isBusy(accountId)
        || (event.type === 'invalidated' && event.accountId === accountId)) owner.abort()
    })
    const current = () => {
      if (lifetime?.aborted) throw new FeatureApiError('cancelled')
      if (combined.aborted || accounts.activeAccountId !== accountId || accounts.isBusy(accountId)) throw new FeatureApiError('account-changed')
    }
    try {
      current()
      const status = await abortable(combined, () => accounts.activeLoginStatus())
      current()
      if (!status.loggedIn) throw new FeatureApiError('login-required')
      const value = await abortable(combined, () => run(combined))
      current()
      return value
    } catch (error) { current(); throw error }
    finally { release() }
  }
}

export interface DanmakuHandlerDependencies {
  features?: DanmakuFeatures
  moderation?: Pick<DouyuModeration, 'preflight' | 'mute'>
  tasks?: Pick<DouyuTaskManager, 'snapshot' | 'sendMessage'>
  sender?: Pick<DouyuMessageSender, 'inspectColors'>
  withAccount: WithFeatureAccount
  openExternal: (url: string) => void | Promise<void>
  deliveryScope?: (context?: FeatureCallContext) => { accountId: string | null; room: string | null } | null
  onDouyuSendOutcome?: (info: { accountId: string; room: string; nextAllowedAt: number | null }) => void
}
export function createDanmakuHandlers(deps: DanmakuHandlerDependencies): FeatureHandlers {
  const features = () => requiredService(deps.features)
  const requireRoom = (target: string) => {
    if (requiredService(deps.tasks).snapshot().currentRoom !== target) throw new FeatureApiError('room-changed')
  }
  return {
    getDanmakuFeatures: args => { noArgs(args); return features().snapshot() },
    setDanmakuPreferences: args => features().updatePreferences(args),
    setMessageAffixes: args => features().updateAffixes(args),
    queryDanmakuHistory: args => features().searchHistory(query(args)),
    queryDanmakuFavorites: args => features().searchFavorites(query(args)),
    addDanmakuFavorite: args => {
      const value = fields(args, ['text'], ['room', 'uid', 'username'])
      return features().addFavorite({ text: boundedText(value.text, 2_000),
        ...(value.room === undefined ? {} : { room: room(value.room) }), ...(value.uid === undefined ? {} : { uid: uid(value.uid) }),
        ...(value.username === undefined ? {} : { username: boundedText(value.username, 128) }) })
    },
    updateDanmakuFavorite: args => {
      const value = fields(args, ['id', 'text'])
      return features().updateFavorite(boundedText(value.id, 160), { text: boundedText(value.text, 2_000) })
    },
    removeDanmakuFavorite: args => {
      const value = fields(args, ['id'])
      features().removeFavorite(boundedText(value.id, 160))
      return { removed: true }
    },
    getDanmakuRate: args => features().rate(room(fields(args, ['room']).room)),
    getDanmakuUserDetails: args => {
      const value = fields(args, ['room', 'uid'])
      return features().userDetails(room(value.room), uid(value.uid))
    },
    openDanmakuHistory: async args => {
      const value = fields(args, ['uid'])
      await deps.openExternal(features().externalHistoryUrl(uid(value.uid)))
      return { opened: true }
    },
    getDouyuDelivery: (args, context) => {
      const value = fields(args, ['accountId', 'id'])
      const id = boundedText(value.id, 160), accountId = account(value.accountId)
      const scope = deps.deliveryScope?.(context) ?? null
      if (scope && (!scope.accountId || !scope.room || scope.accountId !== accountId)) {
        throw new FeatureApiError('forbidden')
      }
      return deps.withAccount(accountId, () => {
        const currentScope = deps.deliveryScope?.(context) ?? null
        if (currentScope && (!currentScope.accountId || !currentScope.room || currentScope.accountId !== accountId)) {
          throw new FeatureApiError('forbidden')
        }
        const result = features().deliveries.get(id)
        if (!result || result.accountId !== accountId) return null
        if (currentScope && result.room !== currentScope.room) return null
        return result
      })
    },
    getDouyuDanmakuColors: args => {
      const value = fields(args, ['accountId', 'room'], ['refresh'])
      const accountId = account(value.accountId), target = room(value.room)
      if (value.refresh !== undefined && typeof value.refresh !== 'boolean') return invalid()
      const refresh = value.refresh === true
      return deps.withAccount(accountId, signal => {
        requireRoom(target)
        return requiredService(deps.sender).inspectColors(accountId, target, signal, refresh)
      })
    },
    sendComposedDouyuMessage: args => {
      const value = fields(args, ['accountId', 'room', 'text', 'color'], ['mode'])
      const accountId = account(value.accountId), target = room(value.room), mode = value.mode ?? 'message'
      if (mode !== 'message' && mode !== 'repeat') return invalid()
      if (typeof value.color !== 'number' || !Number.isInteger(value.color) || value.color < 0 || value.color > 6) return invalid()
      const text = composeMessage(boundedText(value.text, 500), { affixes: features().snapshot().affixes, mode })
      const color = value.color
      return deps.withAccount(accountId, async () => {
        requireRoom(target)
        const outcome = await requiredService(deps.tasks).sendMessage({ accountId, room: target, text, color })
        if (outcome.nextAllowedAt !== null) {
          deps.onDouyuSendOutcome?.({ accountId, room: target, nextAllowedAt: outcome.nextAllowedAt })
        }
        return outcome
      })
    },
    previewDouyuMute: args => {
      const value = fields(args, ['accountId', 'room'])
      const accountId = account(value.accountId), target = room(value.room)
      return deps.withAccount(accountId, signal => { requireRoom(target); return requiredService(deps.moderation).preflight({ accountId, room: target }, signal) })
    },
    muteDouyuUser: args => {
      const value = fields(args, ['accountId', 'room', 'username', 'minutes'])
      const accountId = account(value.accountId), target = room(value.room), username = boundedText(value.username, 64)
      if (typeof value.minutes !== 'number' || !(DOUYU_MUTE_MINUTES as readonly number[]).includes(value.minutes)) return invalid()
      const minutes = value.minutes
      return deps.withAccount(accountId, signal => { requireRoom(target); return requiredService(deps.moderation).mute({ accountId, room: target, username, minutes }, signal) })
    },
  }
}

export interface InsightsHandlerDependencies {
  insights?: Pick<DouyuInsightsService, 'snapshot' | 'refreshRoom' | 'reportPlayback' | 'setNotifications' | 'startFollowMonitor' | 'stopFollowMonitor' | 'notificationState'>
  gateway?: Pick<DouyuInsightsGateway, 'readFollowedRooms' | 'readBadgeAges' | 'readMonthlySpending' | 'readWatchTime'> & Partial<Pick<DouyuInsightsGateway, 'readFansWatchTime'>>
  update?: Pick<AppUpdateService, 'check' | 'state'>
  withAccount: WithFeatureAccount
  lifetime?: AbortSignal
  readCache?: DouyuReadCache
}
export function createInsightsHandlers(deps: InsightsHandlerDependencies): FeatureHandlers {
  const insights = () => requiredService(deps.insights)
  const gateway = () => requiredService(deps.gateway)
  const lifetime = deps.lifetime ?? new AbortController().signal
  const cache = deps.readCache ?? new DouyuReadCache()
  return {
    getDouyuRoomInsights: args => insights().snapshot(room(fields(args, ['room']).room)),
    refreshDouyuRoomInsights: args => insights().refreshRoom(room(fields(args, ['room']).room), lifetime),
    getDouyuFollowedRooms: args => {
      const value = fields(args, ['accountId'], ['refresh'])
      const id = account(value.accountId)
      if (value.refresh !== undefined && typeof value.refresh !== 'boolean') return invalid()
      return deps.withAccount(id, signal => cache.read('followed', id, '', value.refresh as boolean | undefined, () => gateway().readFollowedRooms(id, signal)))
    },
    getDouyuBadgeAges: args => {
      const id = account(fields(args, ['accountId']).accountId)
      return deps.withAccount(id, signal => gateway().readBadgeAges(id, signal))
    },
    getDouyuMonthlySpending: args => {
      const id = account(fields(args, ['accountId']).accountId)
      return deps.withAccount(id, signal => gateway().readMonthlySpending(id, signal))
    },
    getDouyuWatchTime: args => {
      const value = fields(args, ['accountId', 'room'], ['refresh'])
      const id = account(value.accountId), target = room(value.room)
      if (value.refresh !== undefined && typeof value.refresh !== 'boolean') return invalid()
      return deps.withAccount(id, signal => cache.read('watch', id, target, value.refresh as boolean | undefined, () => gateway().readWatchTime(id, target, signal)))
    },
    getDouyuFansWatchTime: args => {
      const value = fields(args, ['accountId', 'room'], ['refresh'])
      const id = account(value.accountId), target = room(value.room)
      if (value.refresh !== undefined && typeof value.refresh !== 'boolean') return invalid()
      const service = gateway()
      if (!service.readFansWatchTime) throw new FeatureApiError('not-available')
      return deps.withAccount(id, signal => cache.read('fans-watch', id, target, value.refresh as boolean | undefined, () => service.readFansWatchTime!(id, target, signal)))
    },
    reportDouyuPlayback: (args, context) => {
      const value = fields(args, ['room', 'playing'])
      if (typeof value.playing !== 'boolean') return invalid()
      if (!Number.isSafeInteger(context.senderId) || context.senderId! < 1) throw new FeatureApiError('forbidden')
      return insights().reportPlayback(room(value.room), value.playing, 'window:' + context.senderId)
    },
    setDouyuLiveNotifications: args => {
      const value = fields(args, ['enabled'], ['rooms', 'accountId'])
      if (typeof value.enabled !== 'boolean') return invalid()
      const enabled = value.enabled
      if (value.rooms !== undefined && (!Array.isArray(value.rooms) || value.rooms.length > 64)) return invalid()
      const rawRooms = value.rooms as unknown[] | undefined ?? []
      if (utilTypes.isProxy(rawRooms) || Reflect.ownKeys(rawRooms).length !== rawRooms.length + 1) return invalid()
      const rooms = Array.from({ length: rawRooms.length }, (_, index) => {
        const entry = Object.getOwnPropertyDescriptor(rawRooms, String(index))
        return entry && 'value' in entry ? room(entry.value) : invalid()
      })
      if (new Set(rooms).size !== rooms.length) return invalid()
      const id = value.accountId === undefined ? null : account(value.accountId)
      const apply = () => {
        insights().setNotifications(enabled, rooms)
        if (enabled && id) insights().startFollowMonitor(id)
        else insights().stopFollowMonitor()
        return insights().notificationState()
      }
      return enabled && id ? deps.withAccount(id, apply) : apply()
    },
    getDouyuLiveNotifications: args => { noArgs(args); return insights().notificationState() },
    checkAppUpdate: args => { noArgs(args); return requiredService(deps.update).check() },
    getAppUpdateState: args => { noArgs(args); return requiredService(deps.update).state() },
  }
}
