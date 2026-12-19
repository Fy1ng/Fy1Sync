import { FeatureApi, FeatureApiError, createDanmakuHandlers, createFeatureAccountGuard, createInsightsHandlers, type FeatureHandlers } from '../server/featureApi'
import type { ProxyConfig } from '../server/config'
import type { Acquisition } from './acquisition'
import { StreamSessions } from './streamSessions'
import { isStreamId, type StreamId } from './streamIdentity'
import { PipManager, type PipWindowPort } from './pipManager'
import { MediaCapture, encodeGifWithFfmpeg, saveFileAtomically, type CaptureDestinationKind, type CaptureSettings } from './mediaCapture'
import { RecordingManager, RecordingError, type RecordingBufferSource } from './recordingManager'
import { AppUpdateService, type AppUpdateSource } from './appUpdateService'
import { AutomationManager, type AutomationStorage } from './automationManager'
import type { ActivityPreferencesStore } from './activityPreferences'
import { PrivateJsonStore } from './privateJsonStore'
import type { DanmakuFeatures } from './danmakuFeatures'
import type { DouyuAccountManager } from './douyuAccounts'
import { isDouyuAccountId } from './douyuAccounts'
import type { DouyuTaskManager } from './douyuTasks'
import type { DanmakuRelay } from '../server/danmaku/relay'
import { isReadOnlyDanmakuPlatform, isReadOnlyDanmakuRoom } from '../server/danmaku/types'
import { DouyuModeration } from '../server/douyu/moderation'
import type { DouyuMessageSender } from '../server/douyu/messageSender'
import { DouyuInsightsGateway } from '../server/douyu/insightsGateway'
import { DouyuInsightsService } from '../server/douyu/insightsService'
import type { DouyuLiveNotification } from '../server/douyu/insightsTypes'
import type { DouyuGiftCatalog } from '../server/douyu/inventoryTypes'
import { DouyuCheckInActions } from '../server/douyu/checkInActions'
import { DouyuLevelRewardActions } from '../server/douyu/levelRewardActions'
import { DOUYU_CHECK_IN_KINDS } from '../server/douyu/automationTypes'
import type { DouyuRenewalService } from '../server/douyu/renewalService'
import { DouyuBackpackGateway } from '../server/douyu/backpackGateway'
import { DouyuInventoryService } from '../server/douyu/inventoryService'
import { DouyuGiftPurchaseGateway } from '../server/douyu/giftPurchaseGateway'
import { DouyuGiftPlanService } from '../server/douyu/giftPlanService'
import type { ResolveDouyuRoom } from '../server/platforms/douyuRoom'
import appPackage from '../package.json'
import { HuyaOfficialStreamMatcher } from '../server/esports/huyaOfficialMatch'
import { RelayScheduleService } from '../server/esports/relaySchedule'
import { LiveSearchService, type PlatformSearchRunner } from '../server/search/service'
import type { Resolver } from '../server/safeFetch'
import { DouyuReadCache } from '../server/douyu/readCache'
import { SavedRoomsStore } from './savedRooms'
import type { OnboardingBootstrap } from './onboardingBootstrap'
import { SavedRoomsMonitor, type RoomMetadataCollector } from './savedRoomsMonitor'
import type { SavedRoomLiveEvent } from './featureContracts'
import { SavedRoomImages } from './savedRoomImages'
import { createRoomMetadataCollector } from '../server/platforms/roomMetadata'
import { DouyuGatewayCoordinator } from '../server/douyu/gatewayCoordinator'
import { DouyuWatchService, type DouyuWatchContext } from '../server/douyu/watchService'
import { DouyuWatchGateway } from '../server/douyu/watchGateway'
import type { DouyuWatchPlaybackReport } from '../server/douyu/watchTypes'
import { DouyuLotteryReader, DouyuLotteryService } from '../server/douyu/douyuLottery'
import { CastManager, type CastAnchorsInput, type CastStartInput, type CastStreamFormat } from './cast/castManager'
import type { CastBufferSource } from './cast/castMuxer'
import type { CastRoleAnchor } from './cast/castAnchor'
import { allowCastFirewall, getCastFirewallStatus, removeCastFirewall } from './cast/windowsFirewall'
import { parseExcludeVideoCodecs } from '../server/platforms/types'
import { isValidBufferRetentionSeconds } from '../src/core/types'
import { types as utilTypes } from 'node:util'

export interface BackendRuntimeOptions {
  userDataDir: string
  bundledLogoDir?: string
  proxy: ProxyConfig
  acquisition: Acquisition
  relay: DanmakuRelay
  danmaku: DanmakuFeatures
  accounts?: DouyuAccountManager
  tasks?: DouyuTaskManager
  sender?: DouyuMessageSender
  gatewayCoordinator?: DouyuGatewayCoordinator
  networkRuntimePath?: string
  watchEnabled?: boolean
  watchGateway?: Pick<DouyuWatchGateway, 'run'>
  douyuLotteryReader?: Pick<DouyuLotteryReader, 'read'>
  openDouyuLotteryExternal?: (url: string) => Promise<void>
  renewal?: DouyuRenewalService
  resolveRoom: ResolveDouyuRoom
  activityPreferences: ActivityPreferencesStore
  maxExtraStreams?: number | (() => number)
  updateSource?: AppUpdateSource | null
  createPipWindow: () => PipWindowPort
  chooseCaptureDestination: (kind: CaptureDestinationKind, defaultFileName?: string) => Promise<string | null>
  chooseCaptureDirectory?: () => Promise<string | null>
  validatePng: (bytes: Buffer) => boolean
  ffmpegPath: () => Promise<string>
  ffprobePath?: () => Promise<string>
  buffer?: CastBufferSource & Partial<Pick<RecordingBufferSource, 'acquireFileLease'>>
  openExternal: (url: string) => Promise<void>
  notifyLive: (event: DouyuLiveNotification) => void
  notifySavedRoomLive?: (event: SavedRoomLiveEvent) => void
  roomMetadataCollector?: RoomMetadataCollector
  roomMetadataEnabled?: boolean
  esportsResolve?: Resolver
  allowPrivate?: () => boolean
  bilibiliCookieHeader?: (url: string) => Promise<string>
  liveSearchRunner?: PlatformSearchRunner
  onboardingBootstrap?: OnboardingBootstrap
  onDiagnostic?: (event: string, error?: unknown, fields?: Record<string, unknown>) => void
}

export function createBackendRuntime(options: BackendRuntimeOptions) {
  const lifetime = new AbortController()
  const api = new FeatureApi()
  const esports = new RelayScheduleService({ userDataDir: options.userDataDir, bundledLogoDir: options.bundledLogoDir,
    version: appPackage.version, resolve: options.esportsResolve, allowPrivate: options.allowPrivate, onEvent: event => api.publish(event) })
  const huyaOfficial = new HuyaOfficialStreamMatcher({ userDataDir: options.userDataDir,
    version: appPackage.version, getSchedule: () => esports.getCs2Schedule() })
  const liveSearch = new LiveSearchService({
    bilibiliCookieHeader: options.bilibiliCookieHeader,
    runner: options.liveSearchRunner,
  })
  let savedRooms: SavedRoomsStore
  try {
    savedRooms = new SavedRoomsStore(options.userDataDir)
  } catch (error) {
    options.onDiagnostic?.('saved-rooms-store-degraded', error)
    savedRooms = new SavedRoomsStore(options.userDataDir, {
      store: { load: () => undefined, save: () => { throw new Error('storage-unavailable') } },
    })
  }
  const roomImages = new SavedRoomImages(options.userDataDir)
  let imagesPrunedAt = 0
  let systemNoticeStore: PrivateJsonStore<{ version: 1; enabled: boolean }> | undefined
  let savedRoomSystemNotice: boolean | null = null
  try {
    systemNoticeStore = new PrivateJsonStore<{ version: 1; enabled: boolean }>(options.userDataDir, 'rooms/notice-settings.json')
    const raw = systemNoticeStore.load()
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object' || (raw as { version?: unknown }).version !== 1
        || typeof (raw as { enabled?: unknown }).enabled !== 'boolean') throw new Error('Invalid notice settings')
      savedRoomSystemNotice = (raw as { enabled: boolean }).enabled
    }
  } catch (error) {
    const backup = systemNoticeStore?.quarantineCorrupt() ?? null
    options.onDiagnostic?.('saved-room-notice-settings-recovered', error, { backup })
  }
  const pendingSystemNotices: SavedRoomLiveEvent[] = []
  let pendingSystemNoticeTimer: ReturnType<typeof setTimeout> | undefined
  const flushPendingSystemNotices = (enabled: boolean): void => {
    if (pendingSystemNoticeTimer) {
      clearTimeout(pendingSystemNoticeTimer)
      pendingSystemNoticeTimer = undefined
    }
    const queued = pendingSystemNotices.splice(0)
    if (enabled && !lifetime.signal.aborted) {
      for (const event of queued) options.notifySavedRoomLive?.(event)
    }
  }
  const openSavedRoomPanels = new Set<number>()
  const savedRoomsMonitor = new SavedRoomsMonitor({ store: savedRooms,
    collect: options.roomMetadataCollector ?? createRoomMetadataCollector({ ...options, resolveRoom: options.resolveRoom }), enabled: options.roomMetadataEnabled,
    live: event => {
      api.publish({ topic: 'saved-room-live', data: event })
      if (savedRoomSystemNotice === true) {
        options.notifySavedRoomLive?.(event)
      } else if (savedRoomSystemNotice === null && options.notifySavedRoomLive) {
        // Hold system notifications during cold start until the renderer syncs its saved preference.
        if (pendingSystemNotices.length >= 4) pendingSystemNotices.shift()
        pendingSystemNotices.push(event)
        if (!pendingSystemNoticeTimer) {
          pendingSystemNoticeTimer = setTimeout(() => {
            pendingSystemNoticeTimer = undefined
            if (savedRoomSystemNotice === null) {
              savedRoomSystemNotice = true
              flushPendingSystemNotices(true)
            }
          }, 3_000)
          pendingSystemNoticeTimer.unref?.()
        }
      }
    },
    changed: rooms => {
      api.publish({ topic: 'saved-rooms', data: { rooms } })
      if (Date.now() - imagesPrunedAt < 60_000) return
      imagesPrunedAt = Date.now()
      try { roomImages.prune(new Set(rooms.flatMap(room => [room.metadata?.avatarUrl, room.metadata?.coverUrl].filter((url): url is string => !!url)))) }
      catch { /* Image cleanup cannot prevent publishing favorite updates. */ }
    } })
  savedRoomsMonitor.start()
  const readCache = new DouyuReadCache()
  const releases: (() => void)[] = []
  const required = <T>(service: T | undefined): T => { if (!service) throw new FeatureApiError('not-available'); return service }
  const accounts = () => required(options.accounts)
  const queue = () => required(options.tasks)
  const cookieHeader = (id: string, url: string) => accounts().cookieHeader(id, url)
  const accountReady = (id: string) => options.accounts?.activeAccountId === id && !options.accounts.isBusy(id)
  const withAccount = options.accounts ? createFeatureAccountGuard(options.accounts, lifetime.signal)
    : async <T>(_id: string, _run: (signal: AbortSignal) => T | Promise<T>): Promise<T> => { throw new FeatureApiError('not-available') }
  const streams = new StreamSessions(options.acquisition, options.maxExtraStreams)
  const cast = options.buffer
    ? new CastManager({
      userDataDir: options.userDataDir,
      bufferSource: options.buffer,
      ffmpegPath: options.ffmpegPath,
      ffprobePath: options.ffprobePath ?? options.ffmpegPath,
    })
    : undefined
  let verifiedAccountId: string | null = null
  const pip = new PipManager({ createWindow: options.createPipWindow, source: id => streams.describe(id), sendContext: room => {
    const state = options.tasks?.snapshot()
    const id = options.accounts?.activeAccountId === verifiedAccountId ? verifiedAccountId : null
    return {
      accountId: id,
      canAttempt: !!id && !!room && state?.currentRoom === room && state.runtime.foreground
        && !state.runtime.locked && !state.runtime.suspended && !options.accounts?.isBusy(id),
      nextAllowedAt: id && room ? (options.sender?.nextAllowedAt(id, room) ?? null) : null,
    }
  } })
  let captureStore: PrivateJsonStore<CaptureSettings> | undefined
  let capture: MediaCapture
  try {
    captureStore = new PrivateJsonStore<CaptureSettings>(options.userDataDir, 'capture/settings.json')
    capture = new MediaCapture({ root: options.userDataDir, load: () => captureStore!.load(), save: value => captureStore!.save(value),
      chooseDestination: options.chooseCaptureDestination, chooseDirectory: options.chooseCaptureDirectory, validatePng: options.validatePng,
      encode: async (input, signal) => encodeGifWithFfmpeg(await options.ffmpegPath(), input, signal) })
  } catch (error) {
    const backup = captureStore?.quarantineCorrupt() ?? null
    options.onDiagnostic?.('capture-settings-recovered', error, { backup })
    capture = new MediaCapture({
      root: options.userDataDir,
      load: () => undefined,
      save: value => {
        if (!captureStore) throw new Error('capture-store-unavailable')
        captureStore.save(value)
      },
      chooseDestination: options.chooseCaptureDestination,
      chooseDirectory: options.chooseCaptureDirectory,
      validatePng: options.validatePng,
      encode: async (input, signal) => encodeGifWithFfmpeg(await options.ffmpegPath(), input, signal),
    })
  }
  const recordingBufferSource: RecordingBufferSource | undefined = options.buffer
    ? {
        snapshot: role => options.buffer!.snapshot(role),
        subscribeSnapshots: listener => options.buffer!.subscribeSnapshots(listener),
        acquireFileLease: options.buffer.acquireFileLease
          ? (dir, uris) => options.buffer!.acquireFileLease!(dir, uris)
          : (dir, uris) => ({ directory: dir, uris, release: () => {} }),
      }
    : undefined
  const recording = recordingBufferSource
    ? new RecordingManager({
        root: options.userDataDir,
        bufferSource: recordingBufferSource,
        ffmpegPath: options.ffmpegPath,
        ffprobePath: options.ffprobePath ?? options.ffmpegPath,
        chooseDestination: defaultName => options.chooseCaptureDestination('mp4', defaultName),
        saveFileAtomically,
        isCaptureEnabled: () => capture.isEnabled(),
        isShuttingDown: () => capture.isShuttingDown(),
        hasOtherActiveCapture: () => capture.hasActiveDirectCapture(),
        getPreferences: () => capture.preferences(),
        onChange: () => {
          if (!lifetime.signal.aborted) api.publish({ topic: 'capture', data: capture.state() })
        },
      })
    : undefined
  if (recording) capture.attachRecordingManager(recording)
  const update = new AppUpdateService({ currentVersion: appPackage.version, source: options.updateSource ?? null })
  const insightsGateway = new DouyuInsightsGateway({ proxy: options.proxy, cookieHeader })
  const insights = new DouyuInsightsService({ gateway: insightsGateway, onNotification: options.notifyLive })
  const gatewayCoordinator = options.gatewayCoordinator ?? new DouyuGatewayCoordinator()
  const watchGateway = options.watchGateway ?? (options.networkRuntimePath && options.watchEnabled !== false
    ? new DouyuWatchGateway({ proxy: options.proxy, cookieHeader, networkRuntimePath: options.networkRuntimePath }) : undefined)
  const watch = new DouyuWatchService({ coordinator: gatewayCoordinator,
    run: (id, room, signal, stats, heartbeat) => required(watchGateway).run(id, room, signal, stats, heartbeat),
    readWatchTime: (id, room, signal) => insightsGateway.readWatchTime(id, room, signal),
    readFansWatchTime: (id, room, signal) => insightsGateway.readFansWatchTime(id, room, signal),
  })
  let watchContextRevision = 0
  let monitoredRoom: string | null = null
  let roomStatusController: AbortController | null = null
  let roomStatusRead: Promise<void> | null = null
  let roomStatusAt = 0
  const updateWatchContext = () => {
    const state = options.tasks?.snapshot()
    const room = state?.currentRoom ?? null
    const roomInfo = room ? insights.snapshot(room) : null
    const context: DouyuWatchContext = { accountId: options.accounts?.activeAccountId ?? null, room: state?.currentRoom ?? null,
      loggedIn: !!verifiedAccountId && verifiedAccountId === options.accounts?.activeAccountId, busy: !!options.accounts?.activeAccountId && options.accounts.isBusy(options.accounts.activeAccountId),
      locked: state?.runtime.locked ?? true, suspended: state?.runtime.suspended ?? false,
      live: roomInfo?.live ?? null, replay: roomInfo?.replay ?? null }
    watch.setContext(context)
  }
  const refreshRoomStatus = () => {
    const room = options.tasks?.snapshot().currentRoom ?? null
    if (room !== monitoredRoom) {
      roomStatusController?.abort()
      monitoredRoom = room; roomStatusAt = 0; roomStatusRead = null
    }
    if (!room || !watchGateway || lifetime.signal.aborted || roomStatusRead) return
    if (roomStatusAt && Date.now() - roomStatusAt < 60_000) return
    const controller = new AbortController()
    roomStatusController = controller
    const signal = AbortSignal.any([lifetime.signal, controller.signal])
    roomStatusAt = Date.now()
    const promise = insights.refreshRoom(room, signal).then(() => {
      if (!signal.aborted && monitoredRoom === room) updateWatchContext()
    }).catch(() => {
      if (!signal.aborted && monitoredRoom === room) updateWatchContext()
    }).finally(() => { if (roomStatusRead === promise) roomStatusRead = null })
    roomStatusRead = promise
  }
  const setVerifiedAccount = (id: string | null) => {
    verifiedAccountId = id
    updateWatchContext()
    if (pip.windowId() !== null) api.publish({ topic: 'pip', data: pip.state() })
  }
  const refreshActiveLogin = () => {
    const revision = ++watchContextRevision
    const id = options.accounts?.activeAccountId
    setVerifiedAccount(null)
    if (!options.accounts || !id) return
    void options.accounts.activeLoginStatus().then(status => {
      if (!lifetime.signal.aborted && revision === watchContextRevision && id === options.accounts?.activeAccountId && status.loggedIn) setVerifiedAccount(id)
    }).catch(() => {})
  }
  const pipWatchMatches = (source: ReturnType<typeof pip.state>['source'], room: string | null): boolean =>
    !!room && source?.platform === 'douyu' && source.sourceRoom === room
  const requireWatchRoom = (senderId: number | undefined, room: string | null): void => {
    if (senderId === pip.windowId() && !pipWatchMatches(pip.state().source, room)) throw new FeatureApiError('room-changed')
  }
  const reportWatch = (senderId: number, value: DouyuWatchPlaybackReport) =>
    watch.report(senderId, value, options.acquisition.watchSource?.(value.role) ?? null)
  refreshActiveLogin()
  refreshRoomStatus()
  const roomStatusTimer = setInterval(refreshRoomStatus, 60_000)
  roomStatusTimer.unref?.()
  releases.push(() => { clearInterval(roomStatusTimer); roomStatusController?.abort() })
  releases.push(insights.subscribe(event => {
    if (event.type === 'changed' && event.room === options.tasks?.snapshot().currentRoom) updateWatchContext()
  }))
  const moderation = options.tasks ? new DouyuModeration({ proxy: options.proxy, cookieHeader,
    runExclusive: (context, run, signal) => queue().runAccountOperation(context, run, signal) }) : undefined
  const actionDeps = { proxy: options.proxy, cookieHeader,
    readFollowedRooms: (id: string, signal: AbortSignal) => insightsGateway.readFollowedRooms(id, signal) }
  const checkIns = new DouyuCheckInActions(actionDeps)
  const rewards = new DouyuLevelRewardActions(actionDeps)
  let automationStore: PrivateJsonStore<AutomationStorage> | undefined
  let automations: AutomationManager | undefined
  if (options.tasks) {
    try {
      automationStore = new PrivateJsonStore<AutomationStorage>(options.userDataDir, 'douyu/automations.json')
      automations = new AutomationManager({ queue: options.tasks,
        load: () => automationStore!.load(), save: value => automationStore!.save(value),
        run: (request, signal) => (DOUYU_CHECK_IN_KINDS as readonly string[]).includes(request.kind)
          ? checkIns.run(request, signal) : rewards.run(request, signal),
        forget: id => { checkIns.forget(id); rewards.forget(id) },
      })
    } catch (error) {
      const backup = automationStore?.quarantineCorrupt() ?? null
      options.onDiagnostic?.('douyu-automations-recovered', error, { backup })
      try {
        automations = new AutomationManager({
          queue: options.tasks,
          load: () => undefined,
          save: value => {
            if (!automationStore) throw new Error('automation-store-unavailable')
            automationStore.save(value)
          },
          run: (request, signal) => (DOUYU_CHECK_IN_KINDS as readonly string[]).includes(request.kind)
            ? checkIns.run(request, signal) : rewards.run(request, signal),
          forget: id => { checkIns.forget(id); rewards.forget(id) },
        })
      } catch {
        automations = undefined
      }
    }
  }
  const backpack = new DouyuBackpackGateway({ proxy: options.proxy, cookieHeader })
  const purchase = new DouyuGiftPurchaseGateway({ proxy: options.proxy, cookieHeader }, async (id, room, signal) => {
    const state = await required(options.sender).inspect(id, room, signal, 'balance')
    return { uid: state.uid, checkedAt: state.checkedAt, balances: { YUCHI: state.balance.gold, YUWAN: state.balance.silver } }
  })
  const lottery = new DouyuLotteryService(options.douyuLotteryReader ?? new DouyuLotteryReader({
    proxy: options.proxy, readCatalog: (target, signal) => purchase.readCatalog(target, signal),
  }))
  const catalogFlights = new Map<string, Promise<DouyuGiftCatalog>>()
  const catalogAttempts = new Map<string, number>()
  const readCatalog = (room: string): Promise<DouyuGiftCatalog> => {
    const existing = catalogFlights.get(room)
    if (existing) return existing
    if (catalogFlights.size >= 4) return Promise.reject(new FeatureApiError('busy'))
    const work = purchase.readCatalog(room, lifetime.signal).then(catalog => {
      if (!lifetime.signal.aborted) insights.setRoomGiftPrices(room, catalog.items.flatMap(item => item.unitPrice?.currency === 'YUCHI'
        ? [{ kind: 'gift' as const, id: item.giftId, amountMinor: item.unitPrice.amountMinor, currency: 'YUCHI' as const,
          checkedAt: catalog.checkedAt, source: 'https://gift.douyucdn.cn/api/gift/v5/web/list' }] : []))
      return catalog
    }).finally(() => { if (catalogFlights.get(room) === work) catalogFlights.delete(room) })
    catalogFlights.set(room, work)
    return work
  }
  const inventory = options.tasks ? new DouyuInventoryService({ gateway: backpack, tasks: options.tasks, accountReady, resolveRoom: options.resolveRoom }) : undefined
  const gifts = options.tasks ? new DouyuGiftPlanService({ gateway: backpack, purchase, tasks: options.tasks, accountReady, resolveRoom: options.resolveRoom }) : undefined
  api.register(createDanmakuHandlers({
    features: options.danmaku,
    moderation,
    tasks: options.tasks,
    sender: options.sender,
    withAccount,
    openExternal: options.openExternal,
    deliveryScope: context => {
      const pipId = pip.windowId()
      if (pipId === null || context?.senderId !== pipId) return null
      const current = pip.state().sendContext
      return { accountId: current.accountId, room: current.room }
    },
    onDouyuSendOutcome: info => {
      api.publish({ topic: 'douyu-cooldown', data: info })
      if (pip.windowId() !== null) api.publish({ topic: 'pip', data: pip.state() })
    },
  }))
  api.register(createInsightsHandlers({ insights, gateway: insightsGateway, update, withAccount, lifetime: lifetime.signal, readCache }))
  const captureChanged = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try { return await run() } finally { api.publish({ topic: 'capture', data: capture.state() }) }
  }
  const operations: FeatureHandlers = {
    listSavedRooms: args => { noArgs(args); return savedRooms.list() },
    getOnboardingBootstrap: args => { noArgs(args); return options.onboardingBootstrap ?? { firstLaunchEligible: false } },
    saveRoom: args => { const result = savedRooms.save(args); savedRoomsMonitor.changed(); return result },
    setSavedRoomNotify: args => { const result = savedRooms.setNotify(args); savedRoomsMonitor.changed(); return result },
    setSavedRoomSystemNotice: args => {
      const value = fields(args, ['enabled'])
      if (typeof value.enabled !== 'boolean') throw new FeatureApiError('invalid-arguments')
      savedRoomSystemNotice = value.enabled
      try { systemNoticeStore?.save({ version: 1, enabled: value.enabled }) } catch { /* Keep runtime choice even if disk write fails. */ }
      flushPendingSystemNotices(value.enabled)
      return { enabled: savedRoomSystemNotice }
    },
    setSavedRoomsPanelOpen: (args, context) => {
      const value = fields(args, ['open'])
      if (typeof value.open !== 'boolean') throw new FeatureApiError('invalid-arguments')
      const key = context.senderId ?? 0
      if (value.open) openSavedRoomPanels.add(key)
      else openSavedRoomPanels.delete(key)
      savedRoomsMonitor.setPanelOpen(openSavedRoomPanels.size > 0)
      return { open: openSavedRoomPanels.size > 0 }
    },
    removeSavedRoom: args => { const result = savedRooms.remove(args); savedRoomsMonitor.changed(); return result },
    reorderSavedRooms: args => {
      const result = savedRooms.reorder(args)
      api.publish({ topic: 'saved-rooms', data: { rooms: result } })
      return result
    },
    refreshSavedRooms: args => {
      const value = args === undefined ? {} : fields(args, [], ['id'])
      const id = value.id === undefined ? undefined : string(value.id, 160)
      return savedRoomsMonitor.refresh(id === undefined ? undefined : { id })
    },
    getCs2Schedule: args => esports.getCs2Schedule(args),
    openLiquipediaVerification: async args => {
      noArgs(args)
      return esports.openLiquipediaVerification(() => options.openExternal('https://liquipedia.net/counterstrike/Liquipedia:Matches'))
    },
    refreshCs2ScheduleAfterVerification: args => esports.refreshCs2ScheduleAfterVerification(args),
    getStreamTitles: args => esports.getStreamTitles(args),
    setCs2ScheduleFocus: args => esports.setScheduleFocus(args),
    findHuyaOfficialStream: args => huyaOfficial.find(args),
    searchLiveRooms: args => liveSearch.search(args),
    openAppReleasePage: async args => {
      noArgs(args)
      const url = update.state().releaseUrl
      if (!url) throw new FeatureApiError('not-available')
      await options.openExternal(url)
      return { opened: true }
    },
    getStreamSessions: args => { noArgs(args); return streams.snapshot() },
    getDouyuWatchState: (args, context) => {
      noArgs(args)
      const state = watch.snapshot()
      requireWatchRoom(context.senderId, state.room)
      return state
    },
    getDouyuLottery: args => {
      const target = room(fields(args, ['room']).room)
      return lottery.read(target)
    },
    openDouyuLotteryRoom: async args => {
      const value = fields(args, ['room', 'activityId'])
      const url = lottery.officialUrl(room(value.room), string(value.activityId, 20))
      await (options.openDouyuLotteryExternal ?? options.openExternal)(url)
      return { opened: true }
    },
    reportDouyuWatchPlayback: (args, context) => {
      const value = watchReportFields(args)
      if ((value.role !== 'official' && value.role !== 'commentary') || typeof value.playing !== 'boolean'
        || typeof value.currentTime !== 'number' || !Number.isFinite(value.currentTime) || value.currentTime < 0
        || ![value.decodedBytes, value.presentedFrames].every(metric => metric === null || (typeof metric === 'number' && Number.isSafeInteger(metric) && metric >= 0))) {
        throw new FeatureApiError('invalid-arguments')
      }
      if (!Number.isSafeInteger(context.senderId)) throw new FeatureApiError('forbidden')
      requireWatchRoom(context.senderId, watch.snapshot().room)
      return reportWatch(context.senderId!, value as unknown as DouyuWatchPlaybackReport)
    },
    openStreamSession: args => streams.open(args),
    closeStreamSession: args => {
      const id = streamId(fields(args, ['id']).id)
      if (pip.state().streamId === id) pip.close()
      return streams.close(id)
    },
    switchStreamSessionQuality: args => {
      const v = fields(args, ['id', 'quality'], ['retainSeconds'])
      if (v.retainSeconds !== undefined && !isValidBufferRetentionSeconds(v.retainSeconds)) throw new FeatureApiError('invalid-arguments')
      return v.retainSeconds !== undefined
        ? streams.switchQuality(streamId(v.id), string(v.quality, 128), v.retainSeconds)
        : streams.switchQuality(streamId(v.id), string(v.quality, 128))
    },
    restartStreamSession: args => {
      const value = fields(args, ['id'], ['excludeVideoCodecs', 'retainSeconds'])
      const excludeVideoCodecs = parseExcludeVideoCodecs(value.excludeVideoCodecs)
      if (excludeVideoCodecs === null) throw new FeatureApiError('invalid-arguments')
      if (value.retainSeconds !== undefined && !isValidBufferRetentionSeconds(value.retainSeconds)) throw new FeatureApiError('invalid-arguments')
      const restartOptions = excludeVideoCodecs || value.retainSeconds !== undefined
        ? {
            ...(excludeVideoCodecs ? { excludeVideoCodecs } : {}),
            ...(value.retainSeconds !== undefined ? { retainSeconds: value.retainSeconds } : {}),
          }
        : undefined
      return streams.restart(streamId(value.id), restartOptions)
    },
    getStreamPlayback: args => streams.describe(streamId(fields(args, ['id']).id)),
    getEnhancedPip: args => { noArgs(args); return pip.state() },
    openEnhancedPip: args => { fields(args, ['id'], ['options']); return pip.open(streamId(args.id), args.options) },
    setEnhancedPipOptions: args => pip.configure(args),
    closeEnhancedPip: args => { noArgs(args); return pip.close() },
    recoverEnhancedPip: args => { noArgs(args); return pip.recover() },
    reportEnhancedPip: (args, context) => {
      if (!Number.isSafeInteger(context.senderId)) throw new FeatureApiError('forbidden')
      const state = pip.report(context.senderId!, args)
      if ((state.streamId === 'official' || state.streamId === 'commentary') && pipWatchMatches(state.source, watch.snapshot().room)) reportWatch(context.senderId!, {
        role: state.streamId, playing: args.ready && state.phase === 'ready' && args.playing,
        currentTime: args.mediaTime, presentedFrames: args.frameCount, decodedBytes: null,
      })
      return state
    },
    getCaptureState: args => { noArgs(args); return capture.state() },
    setCaptureEnabled: args => { fields(args, ['enabled']); return captureChanged(() => capture.configure(args.enabled)) },
    setCapturePreferences: args => captureChanged(() => capture.configurePreferences(args)),
    chooseCaptureSaveDirectory: args => { noArgs(args); return capture.chooseSaveDirectory() },
    savePlaybackScreenshot: args => { fields(args, ['png']); return capture.screenshot(args.png) },
    beginGifRecording: (args, context) => captureChanged(() => capture.begin(args, context.senderId)),
    appendGifFrame: (args, context) => { fields(args, ['id', 'index', 'png']); return capture.append(string(args.id, 128), args.index, args.png, context.senderId) },
    finishGifRecording: (args, context) => captureChanged(() => capture.finish(string(fields(args, ['id']).id, 128), context.senderId)),
    cancelGifRecording: (args, context) => captureChanged(() => capture.cancel(string(fields(args, ['id']).id, 128), context.senderId)),
    beginVideoRecording: (args, context) => captureChanged(() => capture.beginVideo(args, context.senderId)),
    appendVideoChunk: (args, context) => {
      const value = fields(args, ['id', 'index', 'chunk'])
      return capture.appendVideoChunk(string(value.id, 128), value.index as number, value.chunk as Uint8Array, context.senderId)
    },
    finishVideoRecording: (args, context) => captureChanged(() => capture.finishVideo(string(fields(args, ['id']).id, 128), context.senderId)),
    cancelVideoRecording: (args, context) => captureChanged(() => capture.cancelVideo(string(fields(args, ['id']).id, 128), context.senderId)),
    startCacheRecording: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      return captureChanged(() => recording.startRecording(args ?? {}, context.senderId))
    },
    createReplayClip: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['seconds'], ['anchors', 'cameraCrop', 'cameraWindow', 'preferences'])
      return captureChanged(() => recording.createReplayClip(value as unknown as Parameters<RecordingManager['createReplayClip']>[0], context.senderId))
    },
    stopCacheRecording: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['id'], ['anchors'])
      return captureChanged(() => recording.stopRecording({ id: string(value.id, 128), anchors: value.anchors as Parameters<RecordingManager['stopRecording']>[0]['anchors'] }, context.senderId))
    },
    getRecordingPreviewFrames: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['id', 'timeSeconds'])
      if (typeof value.timeSeconds !== 'number' || !Number.isFinite(value.timeSeconds) || value.timeSeconds < 0) {
        throw new FeatureApiError('invalid-arguments')
      }
      return recording.getPreviewFrames(string(value.id, 128), value.timeSeconds, context.senderId)
    },
    exportCacheRecording: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['id', 'overrides'])
      return captureChanged(() => recording.exportRecording(string(value.id, 128), value.overrides as Parameters<RecordingManager['exportRecording']>[1], context.senderId))
    },
    cancelCacheRecordingExport: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['id'])
      return captureChanged(() => recording.cancelExport(string(value.id, 128), context.senderId))
    },
    discardCacheRecording: (args, context) => {
      if (!recording) throw new RecordingError('buffer-unavailable')
      const value = fields(args, ['id'])
      return captureChanged(() => recording.discardJob(string(value.id, 128), context.senderId))
    },
    getDouyuAutomations: args => { noArgs(args); return required(automations).snapshot() },
    createDouyuAutomation: args => {
      if (!args || !isDouyuAccountId(args.accountId) || !accounts().hasAccount(args.accountId)) throw new FeatureApiError('invalid-arguments')
      return required(automations).create(args)
    },
    startDouyuAutomation: args => {
      const id = string(fields(args, ['id']).id, 128)
      const task = required(automations).snapshot().tasks.find(item => item.id === id)
      if (!task) throw new FeatureApiError('not-found')
      return withAccount(task.accountId, () => required(automations).start(id))
    },
    pauseDouyuAutomation: args => required(automations).pause(string(fields(args, ['id']).id, 128)),
    removeDouyuAutomation: args => required(automations).remove(string(fields(args, ['id']).id, 128)),
    getDouyuActivityOptions: args => { noArgs(args); return options.activityPreferences.get() },
    setDouyuActivityOptions: args => options.activityPreferences.set(args),
    previewDouyuRenewalEqual: args => {
      fields(args, ['accountId', 'rooms']); const id = account(args.accountId)
      return withAccount(id, () => required(options.renewal).previewEqual(id, args.rooms))
    },
    getDouyuInventory: args => {
      fields(args, ['accountId'], ['room', 'refresh']); const id = account(args.accountId)
      if (args.refresh !== undefined && typeof args.refresh !== 'boolean') throw new FeatureApiError('invalid-arguments')
      const target = args.room === undefined ? queue().snapshot().currentRoom : room(args.room)
      if (!target) throw new FeatureApiError('invalid-arguments')
      return withAccount(id, () => readCache.read('inventory', id, target, args.refresh, () => required(inventory).read(id, target)))
    },
    getDouyuGiftCatalog: async args => {
      const catalog = await readCatalog(room(fields(args, ['room']).room))
      // YUCHI catalog units are nominal fish-fin units. Do not relabel them as cash cost.
      return catalog
    },
    previewDouyuInventoryGift: args => {
      fields(args, ['accountId', 'input']); const id = account(args.accountId)
      return withAccount(id, () => required(gifts).previewInventory(id, args.input))
    },
    previewDouyuPurchaseGift: args => {
      fields(args, ['accountId', 'input']); const id = account(args.accountId)
      return withAccount(id, () => required(gifts).previewPurchase(id, args.input))
    },
    executeDouyuGiftPlan: args => required(gifts).execute(string(fields(args, ['planId']).planId, 128)),
    cancelDouyuGiftPlan: args => required(gifts).cancel(string(fields(args, ['planId']).planId, 128)),
    getCastState: args => {
      noArgs(args)
      const manager = required(cast)
      manager.refreshInterfaces()
      return manager.state()
    },
    scanCastDevices: args => {
      let bindAddress: string | undefined
      if (args !== undefined) {
        const value = fields(args, [], ['bindAddress'])
        if (value.bindAddress !== undefined) bindAddress = string(value.bindAddress, 64)
      }
      return required(cast).scanDevices(bindAddress)
    },
    startCast: args => {
      const value = fields(args, ['videoRole', 'audioRole'], ['bindAddress', 'format', 'deviceId', 'anchors'])
      const videoRole = castRole(value.videoRole)
      const audioRole = castRole(value.audioRole)
      const bindAddress = value.bindAddress === undefined ? undefined : string(value.bindAddress, 64)
      const format = value.format === undefined ? undefined : castFormat(value.format)
      const deviceId = value.deviceId === undefined || value.deviceId === null ? null : string(value.deviceId, 256)
      const anchors = value.anchors === undefined ? undefined : castAnchors(value.anchors)
      const input: CastStartInput = {
        videoRole,
        audioRole,
        ...(bindAddress ? { bindAddress } : {}),
        ...(format ? { format } : {}),
        ...(deviceId !== null ? { deviceId } : {}),
        ...(anchors ? { anchors } : {}),
      }
      return required(cast).start(input)
    },
    pushCastDevice: args => {
      const value = fields(args, ['deviceId'], ['format'])
      const deviceId = string(value.deviceId, 256)
      const format = value.format === undefined ? undefined : castFormat(value.format)
      return required(cast).pushToDevice(deviceId, format)
    },
    reportCastAnchor: args => {
      required(cast).reportAnchor(castAnchors(args))
      return { accepted: true }
    },
    stopCast: args => { noArgs(args); return required(cast).stop() },
    getCastFirewallStatus: args => { noArgs(args); return getCastFirewallStatus() },
    allowCastFirewall: args => { noArgs(args); return allowCastFirewall() },
    removeCastFirewall: args => { noArgs(args); return removeCastFirewall() },
  }
  api.register(operations)
  if (cast) releases.push(cast.subscribe(data => api.publish({ topic: 'cast', data })))
  releases.push(streams.subscribe(data => api.publish({ topic: 'streams', data })), pip.subscribe(data => api.publish({ topic: 'pip', data })),
    options.danmaku.subscribe(data => api.publish({ topic: 'danmaku-preferences', data })),
    options.danmaku.deliveries.subscribeObserved(evidence => api.publish({ topic: 'douyu-delivery', data: evidence })),
    insights.subscribe(data => api.publish({ topic: 'insights', data })),
    watch.subscribe(data => api.publish({ topic: 'douyu-watch', data })))
  let pipOwner: number | null = null
  releases.push(pip.subscribe(() => {
    const current = pip.windowId()
    if (pipOwner !== null && pipOwner !== current) watch.releaseSender(pipOwner)
    pipOwner = current
  }))
  if (automations) releases.push(automations.subscribe(data => api.publish({ topic: 'automations', data })))
  releases.push(options.relay.observe(event => {
    // Other platforms never enter Douyu delivery tracking, history, catalogs or statistics.
    if (isReadOnlyDanmakuPlatform(event.platform)) return
    if (event.type === 'message' && (isReadOnlyDanmakuPlatform(event.message.platform) || isReadOnlyDanmakuRoom(event.message.room))) return
    if (event.type === 'state' && isReadOnlyDanmakuRoom(event.room)) return
    if (event.type === 'message') { options.danmaku.observe(event.message); insights.observe(event.message) }
    else if (event.type === 'signal') {
      const signal = event.signal
      if (signal.platform === 'huya' || signal.platform === 'bilibili') return
      insights.signal(signal)
      if (signal.kind === 'live') updateWatchContext()
    }
    else {
      lottery.connection(event.room, event.state === 'connected')
      insights.connection(event.room, event.state)
      if (event.state === 'connected' && Date.now() - (catalogAttempts.get(event.room) ?? 0) >= 60_000 && catalogFlights.size < 4) {
        if (catalogAttempts.size >= 64) catalogAttempts.delete(catalogAttempts.keys().next().value!)
        catalogAttempts.set(event.room, Date.now())
        void readCatalog(event.room).catch(() => {})
      }
    }
  }))
  releases.push(options.acquisition.subscribe(state => {
    if ((state.role === 'official' || state.role === 'commentary') && ['starting', 'stopped', 'failed'].includes(state.state)) watch.releaseSource(state.role)
    if (pip.state().streamId === state.role && (state.state === 'starting' || state.state === 'stopped')) pip.close()
  }))
  let lotteryRoom: string | null = null
  const setLotteryRoom = (target: string | null): void => {
    if (target === lotteryRoom) return
    lotteryRoom = target
    lottery.setRoom(target)
    if (target) lottery.connection(target, options.relay.stateOf(target) === 'connected')
  }
  if (options.tasks) {
    setLotteryRoom(options.tasks.snapshot().currentRoom)
    releases.push(options.tasks.subscribe(state => {
      setLotteryRoom(state.currentRoom)
      updateWatchContext()
      refreshRoomStatus()
      // Includes scheduled/manual writes and late settlement after cancellation. Clearing on
      // other queue transitions is intentionally conservative; no write outcomes are cached.
      readCache.invalidate()
      if (pip.windowId() !== null) api.publish({ topic: 'pip', data: pip.state() })
    }))
  }
  if (options.accounts) {
    let previous = options.accounts.activeAccountId
    releases.push(options.accounts.subscribe(event => {
      if (event.type === 'invalidated' || event.type === 'removed') watch.invalidateAccount(event.accountId)
      if (event.type === 'removed') automations?.removeAccount(event.accountId)
      refreshActiveLogin()
      readCache.invalidate()
      const next = options.accounts!.activeAccountId
      const invalidated = event.type === 'invalidated' || event.type === 'removed' ? event.accountId : previous !== next ? previous : null
      if (invalidated) {
        options.danmaku.deliveries.cancelAccount(invalidated)
        options.sender?.invalidateAccount(invalidated)
        insights.invalidateAccount(invalidated); automations?.invalidateAccount(invalidated)
        gifts?.invalidate(invalidated); inventory?.invalidate(invalidated)
      }
      previous = next
    }))
  }
  return {
    api, streams, pip, capture, automations, insights, watch, roomImages, searchImages: liveSearch.images,
    stopCasting: (): Promise<void> => cast ? cast.stop().then(() => undefined) : Promise.resolve(),
    observeFixtureLotteryConnection: (target: string, connected: boolean) => lottery.connection(target, connected),
    observeFixture: (message: Parameters<DanmakuFeatures['observe']>[0]) => {
      if (isReadOnlyDanmakuPlatform(message.platform) || isReadOnlyDanmakuRoom(message.room)) return
      options.danmaku.observe(message); insights.observe(message)
    },
    async dispose() {
      lifetime.abort()
      if (pendingSystemNoticeTimer) { clearTimeout(pendingSystemNoticeTimer); pendingSystemNoticeTimer = undefined }
      pendingSystemNotices.length = 0
      lottery.dispose()
      liveSearch.dispose()
      savedRoomsMonitor.dispose()
      await watch.dispose()
      if (!options.gatewayCoordinator) gatewayCoordinator.dispose()
      readCache.invalidate()
      for (const release of releases) release()
      pip.dispose(); automations?.dispose(); gifts?.dispose(); inventory?.dispose(); insights.dispose(); update.dispose()
      api.dispose()
      await Promise.all([capture.dispose(), streams.dispose(), esports.dispose(), huyaOfficial.dispose(), cast?.dispose() ?? Promise.resolve()])
    },
  }
}

function castRole(raw: unknown): 'official' | 'commentary' {
  if (raw !== 'official' && raw !== 'commentary') throw new FeatureApiError('invalid-arguments')
  return raw
}

function castFormat(raw: unknown): CastStreamFormat {
  if (raw !== 'hls' && raw !== 'mpegts') throw new FeatureApiError('invalid-arguments')
  return raw
}

function castAnchor(raw: unknown): CastRoleAnchor {
  const value = fields(raw, ['generation', 'sequence', 'inSegmentOffset', 'cc'], ['role', 'fragmentStart', 'fragmentDuration'])
  if (
    typeof value.generation !== 'string' || value.generation.length === 0 || value.generation.length > 128
    || typeof value.sequence !== 'number' || !Number.isSafeInteger(value.sequence) || value.sequence < 0
    || typeof value.inSegmentOffset !== 'number' || !Number.isFinite(value.inSegmentOffset) || value.inSegmentOffset < 0
    || typeof value.cc !== 'number' || !Number.isSafeInteger(value.cc) || value.cc < 0
  ) {
    throw new FeatureApiError('invalid-arguments')
  }
  return {
    generation: value.generation,
    sequence: value.sequence,
    inSegmentOffset: value.inSegmentOffset,
    cc: value.cc,
  }
}

function castAnchors(raw: unknown): CastAnchorsInput {
  const value = fields(raw, [], ['official', 'commentary'])
  return {
    ...(value.official !== undefined ? { official: castAnchor(value.official) } : {}),
    ...(value.commentary !== undefined ? { commentary: castAnchor(value.commentary) } : {}),
  }
}

function fields(raw: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || required.some(k => !Object.hasOwn(raw, k))
    || Object.keys(raw).some(k => !required.includes(k) && !optional.includes(k))) throw new FeatureApiError('invalid-arguments')
  return raw as Record<string, unknown>
}

function watchReportFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || utilTypes.isProxy(raw) || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw) as object | null)) throw new FeatureApiError('invalid-arguments')
  const names = ['role', 'playing', 'currentTime', 'decodedBytes', 'presentedFrames']
  if (Reflect.ownKeys(raw).length !== names.length) throw new FeatureApiError('invalid-arguments')
  const value: Record<string, unknown> = {}
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, name)
    if (!descriptor || !('value' in descriptor)) throw new FeatureApiError('invalid-arguments')
    value[name] = descriptor.value
  }
  return value
}
function noArgs(args: unknown): void { if (args !== undefined) throw new FeatureApiError('invalid-arguments') }
function string(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) throw new FeatureApiError('invalid-arguments')
  return value
}
function streamId(value: unknown): StreamId { if (!isStreamId(value)) throw new FeatureApiError('invalid-arguments'); return value }
function account(value: unknown): string { if (!isDouyuAccountId(value)) throw new FeatureApiError('invalid-arguments'); return value }
function room(value: unknown): string { if (typeof value !== 'string' || !/^[1-9][0-9]{0,11}$/.test(value)) throw new FeatureApiError('invalid-arguments'); return value }
