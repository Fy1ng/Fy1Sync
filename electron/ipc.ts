import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import { DEBUG_BUILD } from '../src/core/buildMode'
import type { DesktopService } from '../server/api'
import { parseDouyuRoom } from '../server/platforms'
import { danmakuRoom } from '../server/danmaku/types'
import { ERROR_TEXT } from '../server/featureApiError'
import type { PlatformHostRouter } from './plugins/platformHost'
import { bilibiliMessageRoom } from '../src/core/bilibiliMessage'
import { huyaMessageRoom } from '../src/core/huyaMessage'
import type { FeatureEvent } from './featureContracts'
import { isAppDocument } from './security'
import { invokeWindowMethod } from './windowControls'
import { diagnosticDetails } from '../server/errorDetails'

/** Trust both the concrete app window and its top frame, never just a claimed URL or ID. */
export function trustedSender(event: IpcMainInvokeEvent, contents: WebContents): boolean {
  try {
    return !contents.isDestroyed() && event.sender === contents && event.senderFrame === contents.mainFrame &&
      event.senderFrame !== null && isAppDocument(event.senderFrame.url)
  } catch { return false }
}

export interface IpcHandlerOptions {
  openAudioMonitor?: () => Promise<void>
  windowForContents?: (contents: WebContents) => BrowserWindow | null
  extraContents?: readonly WebContents[]
  /** Additional windows need an explicit grant; the primary window remains trusted. */
  allowMethod?: (senderId: number, method: string, args: unknown) => boolean
  allowRoom?: (senderId: number, room: string) => boolean
  /** Buffer/task notifications use the topics "buffer" and "douyu-tasks". */
  allowEvent?: (senderId: number, event: FeatureEvent) => boolean
  onWindowReleased?: (senderId: number) => void
  resolveBilibiliRoom?: (room: string) => Promise<string>
  onMainRoomChanged?: (room: string | null) => void
  platformHost?: PlatformHostRouter
}
export type IpcWindowRole = 'player' | 'start' | 'restricted'
interface WindowEntry { contents: WebContents; role: IpcWindowRole; generation: number; navigating: boolean; unregister: () => void; detach: () => void }
interface Subscription {
  owner: WindowEntry
  id: string
  room: string | null
  generation: number
  controller: AbortController
  release: () => void
  pendingDanmaku?: Array<{ room: string; data: unknown }>
  danmakuFlushTimer?: ReturnType<typeof setTimeout>
}

const DANMAKU_IPC_BATCH_WINDOW_MS = 16
const DANMAKU_IPC_BATCH_MAX_ITEMS = 64

/** Playback-owning methods are restricted to the Player window so closing it tears down all media resources. */
const PLAYER_ONLY_METHODS = new Set<string>([
  'resolve',
  'switchQuality',
  'stopBuffer',
  'reconnectDanmaku',
  'activateDouyuRoom',
  'sendDouyinMessage',
  'sendHuyaMessage',
  'sendPlatformMessage',
  'getDouyuDanmakuColors',
  'getHuyaDanmakuColors',
  'getBilibiliDanmakuColors',
  'setBilibiliDanmakuColor',
  'getBilibiliEmoteCatalog',
  'openStreamSession',
  'closeStreamSession',
  'switchStreamSessionQuality',
  'restartStreamSession',
  'openEnhancedPip',
  'closeEnhancedPip',
  'recoverEnhancedPip',
  'reportEnhancedPip',
  'savePlaybackScreenshot',
  'beginGifRecording',
  'appendGifFrame',
  'finishGifRecording',
  'cancelGifRecording',
  'beginVideoRecording',
  'appendVideoChunk',
  'finishVideoRecording',
  'cancelVideoRecording',
  'startCacheRecording',
  'createReplayClip',
  'stopCacheRecording',
  'getRecordingPreviewFrames',
  'exportCacheRecording',
  'cancelCacheRecordingExport',
  'discardCacheRecording',
  'reportDouyuPlayback',
  'reportDouyuWatchPlayback',
  'getCastState',
  'scanCastDevices',
  'startCast',
  'pushCastDevice',
  'reportCastAnchor',
  'stopCast',
  'getCastFirewallStatus',
  'allowCastFirewall',
  'removeCastFirewall',
  'peerSyncConnect',
  'peerSyncDisconnect',
  'peerSyncSend',
  'peerSyncStatus',
])

/** Window controls for the Player-owned secondary popout are never delegated to start or restricted windows. */
const STRICT_PLAYER_ONLY_METHODS = new Set<string>([
  'getSecondaryPopoutWindowState',
  'controlSecondaryPopoutWindow',
  'getDouyuDanmakuColors',
  'getHuyaDanmakuColors',
  'getBilibiliDanmakuColors',
  'setBilibiliDanmakuColor',
])

/** Install one set of handlers and explicitly register each additional native window. */
export function installIpcHandlers(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, contents: WebContents | null,
  service: DesktopService, options: IpcHandlerOptions = {}) {
  const windows = new Map<number, WindowEntry>()
  const subscriptions = new Map<string, Subscription>()
  let disposed = false
  let taskRoom: string | null = null
  let selectedRoom: string | null = null
  let sendRoom: { entry: Subscription; controller: AbortController } | undefined
  const denied = () => ({ ok: false as const, code: 'forbidden', message: '仅允许已授权的本机应用窗口调用' })
  const cancelled = () => ({ ok: false as const, code: 'subscription-cancelled', message: '弹幕订阅已取消' })
  const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9]{1,12}$/.test(id)
  const keyFor = (owner: WindowEntry, id: string) => owner.contents.id + ':' + id
  const registered = (owner: WindowEntry) => !disposed && windows.get(owner.contents.id) === owner
  const isPrimary = (owner: WindowEntry) => owner.role === 'player' || owner.role === 'start'
  const isPlayer = (owner: WindowEntry) => owner.role === 'player'
  const safeRelease = (release: (() => void) | undefined) => { try { release?.() } catch { /* Continue releasing other owners. */ } }
  const allowMethod = (owner: WindowEntry, method: unknown, args: unknown): boolean => {
    if (!registered(owner) || typeof method !== 'string') return false
    if (STRICT_PLAYER_ONLY_METHODS.has(method)) return isPlayer(owner)
    if (isPlayer(owner)) return true
    if (owner.role === 'start') return !PLAYER_ONLY_METHODS.has(method)
    try { return options.allowMethod?.(owner.contents.id, method, args) === true } catch { return false }
  }
  const allowRoom = (owner: WindowEntry, room: string): boolean => {
    if (!registered(owner)) return false
    if (isPlayer(owner)) return true
    if (owner.role === 'start') return false
    try { return options.allowRoom?.(owner.contents.id, room) === true } catch { return false }
  }
  const allowEvent = (owner: WindowEntry, event: FeatureEvent): boolean => {
    if (!registered(owner)) return false
    if (event.topic === 'workspace-command' || event.topic === 'secondary-popout-window-state') return isPlayer(owner)
    if (isPrimary(owner)) return true
    try { return options.allowEvent?.(owner.contents.id, event) === true } catch { return false }
  }
  const sender = (event: IpcMainInvokeEvent): WindowEntry | undefined => {
    try {
      const owner = windows.get(event.sender.id)
      return owner && registered(owner) && !owner.navigating && trustedSender(event, owner.contents) ? owner : undefined
    } catch { return undefined }
  }
  const send = (owner: WindowEntry, channel: string, data: unknown): boolean => {
    try {
      if (!registered(owner) || owner.navigating || owner.contents.isDestroyed() || !isAppDocument(owner.contents.mainFrame.url)) return false
      owner.contents.send(channel, data)
      return true
    } catch { return false }
  }
  const discardDanmakuBatch = (entry: Subscription): void => {
    if (entry.danmakuFlushTimer !== undefined) {
      clearTimeout(entry.danmakuFlushTimer)
      entry.danmakuFlushTimer = undefined
    }
    entry.pendingDanmaku = undefined
  }
  const isLiveSubscription = (entry: Subscription): boolean =>
    subscriptions.get(keyFor(entry.owner, entry.id)) === entry
    && entry.owner.generation === entry.generation
    && registered(entry.owner)
    && !entry.owner.navigating
  const flushDanmakuBatch = (entry: Subscription): void => {
    if (entry.danmakuFlushTimer !== undefined) {
      clearTimeout(entry.danmakuFlushTimer)
      entry.danmakuFlushTimer = undefined
    }
    const batch = entry.pendingDanmaku
    entry.pendingDanmaku = undefined
    if (!batch || batch.length === 0) return
    if (!isLiveSubscription(entry)) return
    const items: Array<{ event: string; data: unknown }> = []
    for (const item of batch) {
      if (allowRoom(entry.owner, item.room)) {
        items.push({ event: 'danmaku', data: item.data })
      }
    }
    if (items.length === 0) return
    if (items.length === 1) {
      send(entry.owner, 'stream-syncer:danmaku', { subscriptionId: entry.id, event: 'danmaku', data: items[0]!.data })
      return
    }
    send(entry.owner, 'stream-syncer:danmaku-batch', { subscriptionId: entry.id, items })
  }
  const sendDanmaku = (entry: Subscription, room: string, event: string, data: unknown): boolean => {
    // Preserve strict FIFO ordering across batched danmaku and synchronous control/meta events.
    flushDanmakuBatch(entry)
    return allowRoom(entry.owner, room) && send(entry.owner, 'stream-syncer:danmaku', { subscriptionId: entry.id, event, data })
  }
  const queueDanmaku = (entry: Subscription, room: string, data: unknown): boolean => {
    if (!isLiveSubscription(entry) || !allowRoom(entry.owner, room)) return false
    try {
      if (entry.owner.contents.isDestroyed() || !isAppDocument(entry.owner.contents.mainFrame.url)) return false
    } catch {
      return false
    }
    entry.pendingDanmaku ??= []
    entry.pendingDanmaku.push({ room, data })
    if (entry.pendingDanmaku.length >= DANMAKU_IPC_BATCH_MAX_ITEMS) {
      flushDanmakuBatch(entry)
    } else if (entry.danmakuFlushTimer === undefined) {
      entry.danmakuFlushTimer = setTimeout(() => {
        entry.danmakuFlushTimer = undefined
        flushDanmakuBatch(entry)
      }, DANMAKU_IPC_BATCH_WINDOW_MS)
    }
    return true
  }
  const broadcast = (channel: string, event: FeatureEvent, payload: unknown) => {
    for (const owner of windows.values()) if (allowEvent(owner, event)) send(owner, channel, payload)
  }
  const syncSendRoom = (disconnected: Subscription | null = null) => {
    // Pending subscriptions supersede the previous room before canonical lookup finishes.
    const entry = disposed ? undefined : [...subscriptions.values()].filter(value => isPlayer(value.owner)).at(-1)
    if (entry === sendRoom?.entry && entry !== disconnected) return
    const previous = sendRoom
    sendRoom = entry ? { entry, controller: new AbortController() } : undefined
    previous?.controller.abort()
  }
  const syncTaskRoom = () => {
    // Insertion order records subscription/activation intent even when lookups finish out of order.
    // Additional playback windows can observe other rooms without changing the main task context.
    let next: string | null = null
    if (!disposed) for (const entry of subscriptions.values()) if (isPlayer(entry.owner) && entry.room !== null) {
      // The last selected subscription controls intent. Other platforms clear Douyu writes.
      next = entry.room
    }
    if (next !== selectedRoom) { selectedRoom = next; options.onMainRoomChanged?.(next) }
    if (next !== null && danmakuRoom(next).platform !== 'douyu') next = null
    if (next === taskRoom) return
    service.setDouyuRoom?.(next)
    taskRoom = next
  }
  const clear = (owner?: WindowEntry) => {
    const removed: Subscription[] = []
    for (const [key, entry] of subscriptions) if (!owner || entry.owner === owner) {
      subscriptions.delete(key)
      removed.push(entry)
    }
    syncSendRoom()
    for (const entry of removed) {
      discardDanmakuBatch(entry)
      entry.controller.abort()
      safeRelease(entry.release)
      if (entry.room) safeRelease(() => service.relay.closeIdleRoom?.(entry.room!))
    }
    safeRelease(syncTaskRoom)
  }
  function registerWindow(window: WebContents, config: { role?: IpcWindowRole } = {}): () => void {
    if (disposed) return () => {}
    if (!Number.isSafeInteger(window.id) || window.id < 1 || window.isDestroyed()) throw new Error('Cannot register an invalid or destroyed app window')
    const role: IpcWindowRole = config.role ?? 'restricted'
    const previous = windows.get(window.id)
    if (previous) {
      if (previous.contents !== window) throw new Error('A different app window already owns this ID')
      return previous.unregister
    }
    const owner: WindowEntry = { contents: window, role, generation: 0, navigating: false, unregister: () => {}, detach: () => {} }
    const reset = (lockNavigation = false) => {
      if (lockNavigation) owner.navigating = true
      owner.generation++
      clear(owner)
      options.onWindowReleased?.(owner.contents.id)
    }
    const startNavigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) reset(true)
    }
    const commitNavigation = (_event: unknown, url: string) => {
      owner.generation++
      clear(owner)
      options.onWindowReleased?.(owner.contents.id)
      // Only unlock IPC when a main-frame navigation commits an allowed app document.
      owner.navigating = !(typeof url === 'string' && isAppDocument(url)
        && !owner.contents.isDestroyed() && isAppDocument(owner.contents.mainFrame.url))
    }
    const rendererGone = () => reset(true)
    const unregister = () => {
      if (windows.get(window.id) !== owner) return
      windows.delete(window.id)
      owner.navigating = true
      owner.generation++
      owner.detach()
      clear(owner)
      options.onWindowReleased?.(owner.contents.id)
    }
    owner.unregister = unregister
    owner.detach = () => {
      window.removeListener('did-start-navigation', startNavigation)
      window.removeListener('did-navigate', commitNavigation)
      window.removeListener('render-process-gone', rendererGone)
      window.removeListener('destroyed', unregister)
    }
    windows.set(window.id, owner)
    window.on('did-start-navigation', startNavigation)
    window.on('did-navigate', commitNavigation)
    window.on('render-process-gone', rendererGone)
    window.once('destroyed', unregister)
    return unregister
  }
  if (contents) registerWindow(contents, { role: 'player' })
  for (const window of options.extraContents ?? []) registerWindow(window)

  const releaseBuffer = service.subscribeBuffer?.(state => broadcast('stream-syncer:buffer', { topic: 'buffer', data: state }, state))
  const releaseDouyuAccounts = service.subscribeDouyuAccounts?.(state => broadcast('stream-syncer:douyu-accounts', { topic: 'douyu-accounts', data: state }, state))
  const releaseDouyuTasks = service.subscribeDouyuTasks?.(state => broadcast('stream-syncer:douyu-tasks', { topic: 'douyu-tasks', data: state }, state))
  const releaseFeatures = service.subscribeFeatures?.(event => broadcast('stream-syncer:features', event, event))

  ipc.handle('stream-syncer:invoke', async (event, method: unknown, args: unknown) => {
    const owner = sender(event)
    if (!owner || !allowMethod(owner, method, args)) return denied()
    if (DEBUG_BUILD && method === 'openAudioMonitor') {
      if (!isPlayer(owner) || !options.openAudioMonitor) return denied()
      if (args !== undefined) return { ok: false, code: 'invalid-arguments', message: '监视窗口参数无效' }
      try { await options.openAudioMonitor(); return { ok: true, value: null } }
      catch { return { ok: false, code: 'window-failed', message: '无法打开音频匹配监视器' } }
    }
    if (method === 'windowControl' || method === 'getWindowState') {
      try { return invokeWindowMethod(options.windowForContents?.(event.sender) ?? null, method, args) }
      catch (error) { return { ok: false, code: 'internal-error', message: '无法完成窗口操作', detail: diagnosticDetails(error) } }
    }
    const generation = owner.generation
    const current = () => sender(event) === owner && owner.generation === generation && allowMethod(owner, method, args)
    if (method === 'sendDouyinMessage' || method === 'sendHuyaMessage' || method === 'sendPlatformMessage' || method === 'setBilibiliDanmakuColor') {
      const isDouyin = method === 'sendDouyinMessage'
      const isHuya = method === 'sendHuyaMessage'
      const isColorSet = method === 'setBilibiliDanmakuColor'
      const field = args && typeof args === 'object' && !Array.isArray(args)
        ? Object.getOwnPropertyDescriptor(args, 'room') : undefined
      const room = field && 'value' in field ? field.value : undefined
      const isGenericPluginSend = method === 'sendPlatformMessage'
        && typeof room === 'string'
        && room.includes(':')
        && (() => {
          const parsedRoom = danmakuRoom(room)
          return parsedRoom.platform !== 'douyu'
            && parsedRoom.platform !== 'bilibili'
            && Boolean(options.platformHost?.isPluginOwned(parsedRoom.platform))
            && parsedRoom.room.length > 0
            && parsedRoom.room.length <= 128
            && !/[\x00-\x1f\x7f/\\?#]/.test(parsedRoom.room)
        })()
      const validRoom = isDouyin
        ? typeof room === 'string' && /^douyin:[1-9]\d{0,19}$/.test(room)
        : isHuya
          ? huyaMessageRoom(room)
          : (bilibiliMessageRoom(room) || isGenericPluginSend)
      if (!validRoom) {
        return {
          ok: false,
          code: 'invalid-arguments',
          message: isDouyin ? '抖音发送房间无效' : isHuya ? '虎牙发送房间无效' : isColorSet ? '哔哩哔哩颜色房间参数无效' : '发送房间参数无效',
        }
      }
      const selected = sendRoom
      const canSend = () => !!selected && selected === sendRoom && selected.entry.owner === owner
        && selected.entry.room === room && selected.entry.generation === owner.generation
        && !owner.navigating && current() && isPlayer(owner) && allowRoom(owner, room)
        && service.relay.stateOf(room) === 'connected'
      if (!selected || !canSend()) {
        return {
          ok: false,
          code: 'room-not-subscribed',
          message: isDouyin
            ? '请先在当前窗口连接目标抖音房间'
            : isHuya
              ? '请先在当前窗口连接目标虎牙房间'
              : '请先在当前窗口连接目标直播间',
        }
      }
      try {
        const result = await service.invoke(method, args, Object.freeze({
          senderId: owner.contents.id, isCurrent: canSend, signal: selected.controller.signal,
        }))
        return current() ? result : denied()
      } catch (error) {
        return {
          ok: false,
          code: 'internal-error',
          message: isDouyin
            ? '抖音发送结果无法确认，请在官方房间核对。本次不会自动重发。'
            : isHuya
              ? '虎牙发送结果无法确认，请在官方直播间核对。本次不会自动重发。'
              : isColorSet
                ? '哔哩哔哩弹幕颜色切换失败，请重试。'
                : '弹幕发送结果无法确认，请在官方直播间核对。本次不会自动重发。',
          detail: diagnosticDetails(error),
        }
      }
    }
    if (method === 'getBilibiliDanmakuColors' || method === 'getHuyaDanmakuColors') {
      const isHuya = method === 'getHuyaDanmakuColors'
      const field = args && typeof args === 'object' && !Array.isArray(args)
        ? Object.getOwnPropertyDescriptor(args, 'room') : undefined
      const room = field && 'value' in field ? field.value : undefined
      const validRoom = isHuya ? huyaMessageRoom(room) : bilibiliMessageRoom(room)
      if (!validRoom) {
        return { ok: false, code: 'invalid-arguments', message: isHuya ? '虎牙颜色房间参数无效' : '哔哩哔哩颜色房间参数无效' }
      }
      if (!allowRoom(owner, room)) return denied()
      const matched = [...subscriptions.entries()].find(([, entry]) => entry.owner === owner && entry.room === room)
      if (!matched) {
        return { ok: false, code: 'room-not-subscribed', message: '请先在当前窗口订阅目标直播间' }
      }
      const [subKey, subEntry] = matched
      const isSubCurrent = () => current() && subscriptions.get(subKey) === subEntry && subEntry.room === room && !subEntry.controller.signal.aborted
      try {
        const result = await service.invoke(method, args, Object.freeze({
          senderId: owner.contents.id,
          signal: subEntry.controller.signal,
          isCurrent: isSubCurrent,
        }))
        if (!current()) return denied()
        return isSubCurrent() ? result : cancelled()
      } catch (error) {
        if (!current()) return denied()
        if (!isSubCurrent()) return cancelled()
        return { ok: false, code: 'internal-error', message: '读取弹幕颜色失败，请稍后重试', detail: diagnosticDetails(error) }
      }
    }
    if (method === 'reconnectDanmaku') {
      const field = args && typeof args === 'object' && !Array.isArray(args) && Reflect.ownKeys(args).length === 1
        ? Object.getOwnPropertyDescriptor(args, 'room') : undefined
      const room = field && 'value' in field ? field.value : undefined
      const validBuiltinReconnect = typeof room === 'string' && /^(?:douyin:[1-9]\d{0,19}|huya:[A-Za-z0-9_-]{1,64}|(?:bilibili:)?[1-9]\d{0,11})$/.test(room)
      const validPluginReconnect = typeof room === 'string' && room.includes(':') && (() => {
        const parsedRoom = danmakuRoom(room)
        return Boolean(options.platformHost?.hasPlatform(parsedRoom.platform))
          && parsedRoom.room.length > 0
          && parsedRoom.room.length <= 128
          && !/[\x00-\x1f\x7f/\\?#]/.test(parsedRoom.room)
      })()
      if (!validBuiltinReconnect && !validPluginReconnect) return { ok: false, code: 'invalid-arguments', message: '重连房间参数无效' }
      if (!allowRoom(owner, room)) return denied()
      if (![...subscriptions.values()].some(entry => entry.owner === owner && entry.room === room)) {
        return { ok: false, code: 'room-not-subscribed', message: '请先在当前窗口订阅该弹幕房间' }
      }
      try {
        return service.relay.reconnectRoom(room) && current() ? { ok: true, value: { room } }
          : { ok: false, code: 'room-not-subscribed', message: '该弹幕房间已经关闭' }
      } catch (error) { return { ok: false, code: 'internal-error', message: '弹幕重连失败，请稍后重试', detail: diagnosticDetails(error) } }
    }
    if (method === 'activateDouyuRoom') {
      // This operation cannot be implemented in the service: only IPC knows subscription ownership.
      const descriptor = args && typeof args === 'object' && !Array.isArray(args)
        && Reflect.ownKeys(args).length === 1 ? Object.getOwnPropertyDescriptor(args, 'room') : undefined
      const room = descriptor && 'value' in descriptor ? descriptor.value : undefined
      if (typeof room !== 'string' || !/^[1-9][0-9]{0,11}$/.test(room)) return { ok: false, code: 'invalid-arguments', message: '房间参数无效' }
      if (!allowRoom(owner, room)) return denied()
      const selected = [...subscriptions.entries()].find(([, entry]) => entry.owner === owner && entry.room === room)
      if (!selected) return { ok: false, code: 'room-not-subscribed', message: '请先在当前窗口完成该房间的弹幕订阅' }
      if (!service.setDouyuRoom) return { ok: false, code: 'not-available', message: '房间任务服务尚不可用' }
      if (!isPlayer(owner)) {
        // PiP may send in the main window's current room, but cannot switch that room implicitly.
        return taskRoom === room && current() ? { ok: true, value: { room } }
          : { ok: false, code: 'room-changed', message: '请先在主窗口选择相同的操作房间' }
      }
      subscriptions.delete(selected[0])
      subscriptions.set(selected[0], selected[1])
      syncSendRoom()
      try { syncTaskRoom() } catch (error) { return { ok: false, code: 'internal-error', message: '无法切换当前操作房间', detail: diagnosticDetails(error) } }
      return current() ? { ok: true, value: { room } } : denied()
    }
    try {
      const result = await service.invoke(method, args, Object.freeze({ senderId: owner.contents.id }))
      if (method === 'setNetworkPreferences' && result.ok) {
        for (const window of windows.values()) {
          if (window !== owner && isPrimary(window)) {
            send(window, 'stream-syncer:features', { topic: 'network-preferences-changed', data: null })
          }
        }
      }
      return current() ? result : denied()
    } catch (error) { return { ok: false, code: 'internal-error', message: '本地服务无法完成此操作', detail: diagnosticDetails(error) } }
  })
  ipc.handle('stream-syncer:subscribe', async (event, room: unknown, subscriptionId: unknown) => {
    const owner = sender(event)
    if (!owner) return denied()
    const rawRoom = typeof room === 'string' ? room : ''
    const colon = rawRoom.indexOf(':')
    const explicitPrefix = colon > 0 ? rawRoom.slice(0, colon) : null
    const explicitRest = colon > 0 ? rawRoom.slice(colon + 1) : rawRoom
    const coreRoomPrefix = explicitPrefix === 'http'
      || explicitPrefix === 'https'
      || explicitPrefix === 'huya'
      || explicitPrefix === 'bilibili'
      || explicitPrefix === 'douyin'
      || explicitPrefix === 'douyu'
    const pluginOwnedExplicit = Boolean(
      explicitPrefix
      && !coreRoomPrefix
      && options.platformHost?.isPluginOwned(explicitPrefix),
    )
    const huya = !pluginOwnedExplicit && rawRoom.startsWith('huya:')
    const bilibili = !pluginOwnedExplicit && rawRoom.startsWith('bilibili:')
    const douyin = !pluginOwnedExplicit && rawRoom.startsWith('douyin:')
    const input = pluginOwnedExplicit
      ? explicitRest
      : (huya || douyin || bilibili || rawRoom.startsWith('douyu:') ? rawRoom.slice(rawRoom.indexOf(':') + 1) : rawRoom)
    const validPluginRoomInput = (value: string) =>
      value.length > 0 && value.length <= 128 && !/[\x00-\x1f\x7f\s/\\?#]/.test(value)
    const parsed = pluginOwnedExplicit
      ? (validPluginRoomInput(input) ? `${explicitPrefix}:${input}` : null)
      : douyin ? (/^[1-9][0-9]{0,19}$/.test(input) ? `douyin:${input}` : null)
        : bilibili ? (/^[1-9]\d{0,11}$/.test(input) && (options.resolveBilibiliRoom || options.platformHost) ? `bilibili:${input}` : null)
          : huya ? (/^[A-Za-z0-9_-]{1,64}$/.test(input) ? `huya:${input}` : null) : parseDouyuRoom(input)
    if (!validId(subscriptionId) || typeof room !== 'string' || room.length > 8192 || !parsed) {
      return { ok: false, code: 'bad-room', message: '房间号或订阅标识无效' }
    }
    if (!allowRoom(owner, parsed)) return denied()
    const key = keyFor(owner, subscriptionId)
    const ownedCount = [...subscriptions.values()].filter(entry => entry.owner === owner).length
    if (subscriptions.has(key) || ownedCount >= 16) return { ok: false, code: 'subscription-limit', message: '订阅数量超过限制' }
    // Reserve before awaiting identity, so cancellation and duplicate IDs cover pending work.
    const generation = owner.generation
    const entry: Subscription = { owner, id: subscriptionId, room: null, generation, controller: new AbortController(), release: () => {} }
    subscriptions.set(key, entry)
    syncSendRoom()
    const current = () => subscriptions.get(key) === entry && owner.generation === generation && !owner.navigating && sender(event) === owner
    const discard = () => {
      discardDanmakuBatch(entry)
      if (subscriptions.get(key) === entry) subscriptions.delete(key)
      entry.controller.abort()
      syncSendRoom()
      safeRelease(entry.release)
      safeRelease(syncTaskRoom)
    }
    try {
      let canonical: string
      const targetPlatform = pluginOwnedExplicit
        ? explicitPrefix!
        : (douyin ? 'douyin' : bilibili ? 'bilibili' : huya ? 'huya' : 'douyu')
      const pluginRoom = options.platformHost
        ? await options.platformHost.resolveRoom(targetPlatform, input, entry.controller.signal)
        : { handled: false as const }
      if (!current()) { discard(); return cancelled() }
      if (pluginRoom.handled) {
        if (!pluginRoom.ok) {
          discard()
          return { ok: false, code: pluginRoom.code, message: pluginRoom.message }
        }
        canonical = pluginRoom.resolution.canonicalRoom
      } else if (options.platformHost && !options.platformHost.builtinPlatformsEnabled) {
        discard()
        return { ok: false, code: 'plugin-required', message: ERROR_TEXT['plugin-required'] }
      } else if (douyin) {
        // A web room id is stable across live sessions. The client resolves its current session.
        canonical = `douyin:${input}`
      } else if (bilibili) {
        if (!options.resolveBilibiliRoom) {
          discard()
          return { ok: false, code: 'plugin-required', message: ERROR_TEXT['plugin-required'] }
        }
        const formal = await options.resolveBilibiliRoom(input)
        if (!/^[1-9]\d{0,11}$/.test(formal)) throw new Error('哔哩哔哩房间身份无效')
        canonical = `bilibili:${formal}`
      } else if (huya) {
        const identity = await service.resolveHuyaRoom(input)
        if (!/^[1-9][0-9]{0,15}$/.test(identity.room)) throw new Error('虎牙房间身份无效')
        canonical = `huya:${identity.room}`
      } else {
        const result = await service.resolveDouyuRoom(input)
        if (!current()) { discard(); return cancelled() }
        if (!result.ok) {
          discard()
          return { ok: false, code: result.failure.code, message: result.failure.message, detail: diagnosticDetails(result.failure) }
        }
        canonical = result.identity.room
      }
      if (!current()) { discard(); return cancelled() }
      if (!allowRoom(owner, canonical)) { discard(); return denied() }
      sendDanmaku(entry, canonical, 'state', { room: canonical, state: 'connecting' })
      const release = service.relay.subscribe(canonical, {
        write: (event, data, meta) => {
          if (!current()) return false
          if (event === 'state' && sendRoom?.entry === entry && service.relay.stateOf(canonical) !== 'connected') syncSendRoom(entry)
          if (event === 'danmaku' && meta && canonical.startsWith('huya:')) {
            if (isPlayer(entry.owner)) {
              const projected = {
                ...(data as Record<string, unknown>),
                huyaDeliveryToken: meta.deliveryToken,
                ...(meta.accountEpoch !== null ? { huyaAccountEpoch: meta.accountEpoch } : {}),
                ...(meta.echoKey ? { huyaEchoKey: meta.echoKey } : {}),
              }
              return sendDanmaku(entry, canonical, event, projected)
            }
            sendDanmaku(entry, canonical, event, data)
            return false
          }
          if (event === 'danmaku') {
            return queueDanmaku(entry, canonical, data)
          }
          if (event === 'huya-echo-meta') {
            if (!isPlayer(entry.owner) || entry.room !== canonical) return false
            const payload = data as { room?: unknown; deliveryToken?: unknown; accountEpoch?: unknown; echoKey?: unknown }
            if (payload.room !== canonical) return false
            return sendDanmaku(entry, canonical, event, {
              room: canonical,
              huyaDeliveryToken: payload.deliveryToken,
              huyaAccountEpoch: payload.accountEpoch,
              huyaEchoKey: payload.echoKey,
            })
          }
          return sendDanmaku(entry, canonical, event, data)
        },
        close: () => {
          if (!current()) return
          if (sendRoom?.entry === entry) syncSendRoom(entry)
          sendDanmaku(entry, canonical, 'state', { room: canonical, state: 'closed' })
        },
      })
      if (!release) { discard(); return { ok: false, code: 'room-limit', message: '订阅房间数量超过限制' } }
      let released = false
      entry.release = () => { if (!released) { released = true; release() } }
      if (!current() || !allowRoom(owner, canonical)) { discard(); return cancelled() }
      entry.room = canonical
      // Flush any initial `room.recent` replay queued synchronously during `relay.subscribe`.
      flushDanmakuBatch(entry)
      syncTaskRoom()
      return { ok: true, value: { ok: true, room: canonical } }
    } catch (error) {
      discard()
      return { ok: false, code: 'upstream-error', message: '弹幕房间身份查询失败，请重试', detail: diagnosticDetails(error) }
    }
  })
  ipc.handle('stream-syncer:unsubscribe', (event, subscriptionId: unknown) => {
    const owner = sender(event)
    if (!owner) return denied()
    if (!validId(subscriptionId)) return { ok: false, code: 'bad-subscription', message: '订阅标识无效' }
    if (!isPlayer(owner) && (owner.role === 'start' || !options.allowRoom)) return denied()
    const key = keyFor(owner, subscriptionId), entry = subscriptions.get(key)
    subscriptions.delete(key)
    if (entry) discardDanmakuBatch(entry)
    entry?.controller.abort()
    syncSendRoom()
    safeRelease(entry?.release)
    const room = entry?.room
    if (room) safeRelease(() => service.relay.closeIdleRoom(room))
    try { syncTaskRoom() } catch (error) { return { ok: false, code: 'internal-error', message: '弹幕订阅已释放，但操作房间更新失败', detail: diagnosticDetails(error) } }
    return { ok: true, value: { ok: true } }
  })
  return {
    registerWindow,
    dispose() {
      if (disposed) return
      disposed = true
      syncSendRoom()
      safeRelease(releaseBuffer)
      safeRelease(releaseDouyuAccounts)
      safeRelease(releaseDouyuTasks)
      safeRelease(releaseFeatures)
      for (const owner of windows.values()) { owner.generation++; owner.detach(); options.onWindowReleased?.(owner.contents.id) }
      windows.clear()
      clear()
      for (const channel of ['stream-syncer:invoke', 'stream-syncer:subscribe', 'stream-syncer:unsubscribe']) ipc.removeHandler(channel)
    },
    emitDanmaku(room: string, event: string, data: unknown): number {
      room = danmakuRoom(room).external
      let delivered = 0
      for (const entry of subscriptions.values()) if (entry.room === room && sendDanmaku(entry, room, event, data)) delivered++
      return delivered
    },
  }
}
