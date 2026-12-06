/** Studio-level state for Huya danmaku sending, shared between ChatDrawer and QuickDanmakuBar. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useOptionalSession, useSessionSnapshot } from '../app/SessionContext'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { HUYA_MESSAGE_LIMIT, huyaMessageText, type HuyaMessageOutcome, type HuyaSendState } from '../core/huyaMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { useDanmakuLaunch, type ScreenBox } from './danmakuLaunch'

export type HuyaAccountState = HuyaSendState & { detail?: ErrorDetails }
export type HuyaMessageNotice = HuyaMessageOutcome & { detail?: ErrorDetails }

export interface HuyaSendOptions {
  originRect?: ScreenBox | null
  clearOnDispatch?: boolean
}

export interface HuyaComposerState {
  room: string | null
  connected: boolean
  account: HuyaAccountState | null
  accountFailure: unknown
  draft: string
  setDraft: (value: string) => void
  restoreDraftIfEmpty: (value: string) => boolean
  pending: boolean
  notice: HuyaMessageNotice | null
  remaining: number
  focusRequest: number
  requestFocus: () => void
  editable: boolean
  normalizedLength: number
  invalid: boolean
  blocked: boolean
  needsReloginCookie: boolean
  refresh: (force?: boolean) => Promise<void>
  sendDraft: (options?: HuyaSendOptions) => Promise<boolean>
}

function readCooldownSeconds(until: number): number {
  return until > Date.now() ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
}

export function useHuyaComposerController({
  room,
  connected,
}: {
  room: string | null
  connected: boolean
}): HuyaComposerState {
  const session = useOptionalSession()
  const launch = useDanmakuLaunch()
  const initialCooldown = session?.huyaNextAllowedAt ?? 0
  const [account, setAccount] = useState<HuyaAccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraftState] = useState('')
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<HuyaMessageNotice | null>(() => (room ? session?.getHuyaRoomNotice(room) ?? null : null))
  const [cooldownUntil, setCooldownUntil] = useState(initialCooldown)
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(initialCooldown))
  const [focusRequest, setFocusRequest] = useState(0)
  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const inFlight = useRef(false)
  const deadline = useRef(initialCooldown)
  const accountEpochRef = useRef(session?.huyaAccountEpoch ?? 0)
  const refreshing = useRef(false)
  const lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)
  const previousConnected = useRef(connected)
  const latest = useRef({ account, room, connected, draft })
  latest.current = { account, room, connected, draft }

  const setDraft = useCallback((value: string) => {
    version.current++
    setDraftState(value)
  }, [])

  const restoreDraftIfEmpty = useCallback((value: string): boolean => {
    if (!value || latest.current.draft.length > 0) return false
    version.current++
    setDraftState(value)
    return true
  }, [])

  const requestFocus = useCallback(() => {
    setFocusRequest(count => count + 1)
  }, [])

  const mergeCooldown = useCallback((nextAllowedAt: number | null | undefined) => {
    const synced = session?.syncHuyaCooldown(nextAllowedAt) ?? null
    const candidate = Math.max(
      deadline.current,
      typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) ? nextAllowedAt : 0,
      synced ?? 0,
    )
    if (candidate > Date.now()) {
      deadline.current = candidate
      setCooldownUntil(candidate)
      setRemaining(readCooldownSeconds(candidate))
    } else if (deadline.current <= Date.now()) {
      deadline.current = 0
      setCooldownUntil(0)
      setRemaining(0)
    }
  }, [session])

  const refresh = useCallback(async (force = false) => {
    const activeRoom = latest.current.room
    if (!activeRoom) return
    if (!force && (refreshing.current || lastAutomaticRead.current !== null && Date.now() - lastAutomaticRead.current < 2_500)) return
    const revision = ++reading.current
    refreshing.current = true
    lastAutomaticRead.current = Date.now()
    const result = await apiClient.getHuyaSendState(force).catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取虎牙账号状态，请刷新后重试') }))
    if (revision === reading.current) refreshing.current = false
    if (!mounted.current || revision !== reading.current || latest.current.room !== activeRoom) return
    if (result.ok) {
      const value = result.value
      const nextEpoch = typeof value.accountEpoch === 'number' && Number.isSafeInteger(value.accountEpoch) && value.accountEpoch >= 1
        ? value.accountEpoch
        : 0
      // Discard entire stale state snapshots belonging to an older account epoch.
      if (nextEpoch > 0 && nextEpoch < accountEpochRef.current) return
      if (nextEpoch > accountEpochRef.current) accountEpochRef.current = nextEpoch
      session?.syncHuyaSendState(value)
      mergeCooldown(value.nextAllowedAt)
      const uid = value.loggedIn ? value.uid ?? null : null
      const switchedAccount = identity.current !== null && uid !== null && identity.current !== uid
      if (switchedAccount) {
        context.current++
        version.current++
        setDraftState('')
        session?.setHuyaRoomNotice(activeRoom, null)
        setNotice(null)
      }
      if (uid !== null) identity.current = uid
      setAccount(value)
      setAccountFailure(value.detail ?? null)
      return
    }
    const fallbackEpoch = Math.max(1, accountEpochRef.current)
    const next: HuyaAccountState = {
      loggedIn: false,
      canSend: false,
      loginState: 'unavailable',
      accountEpoch: fallbackEpoch,
      nextAllowedAt: deadline.current > Date.now() ? deadline.current : null,
      message: '无法读取虎牙账号状态，请刷新后重试',
    }
    setAccount(next)
    setAccountFailure(result)
  }, [mergeCooldown, session])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      reading.current++
      context.current++
    }
  }, [])

  useEffect(() => {
    context.current++
    version.current++
    setDraftState('')
    if (!room) {
      reading.current++
      refreshing.current = false
      setAccount(null)
      setAccountFailure(null)
      setNotice(null)
      return
    }
    setNotice(session?.getHuyaRoomNotice(room) ?? null)
    // Preserve authoritative global cooldown across room changes and drawer remounts.
    mergeCooldown(session?.huyaNextAllowedAt)
    let activeEmbeddedLogin = false
    const handleEpochAdvance = (nextEpoch: number) => {
      if (!mounted.current || !Number.isSafeInteger(nextEpoch) || nextEpoch <= accountEpochRef.current) return
      accountEpochRef.current = nextEpoch
      context.current++
      // Immediately disable stale canSend before the refreshed snapshot returns.
      setAccount(previous => previous ? { ...previous, canSend: false, accountEpoch: nextEpoch } : previous)
      void refresh(true)
    }
    // Subscribe BEFORE initial fetch so epoch, cooldown, and room-notice updates across remounts are never missed.
    const releaseSessionEpoch = session?.subscribeHuyaAccount(handleEpochAdvance)
    const releaseSessionCooldown = session?.subscribeHuyaCooldown((nextAllowedAt) => {
      if (mounted.current) mergeCooldown(nextAllowedAt)
    })
    const releaseSessionNotice = session?.subscribeHuyaRoomNotice(() => {
      const currentRoom = latest.current.room
      if (mounted.current && currentRoom) setNotice(session.getHuyaRoomNotice(currentRoom))
    })
    const releaseFeatureEpoch = apiClient.subscribeFeatures?.((event) => {
      if (event.topic !== 'huya-account' || !event.data || typeof event.data !== 'object') return
      const nextEpoch = (event.data as { accountEpoch?: unknown }).accountEpoch
      if (typeof nextEpoch === 'number') handleEpochAdvance(nextEpoch)
    })
    const releaseLogin = subscribeLoginStateChanged(({ platforms, action }) => {
      if (!platforms || platforms.includes('huya')) {
        if (action === 'logout') {
          identity.current = null
          context.current++
          version.current++
          setDraftState('')
          if (latest.current.room) session?.setHuyaRoomNotice(latest.current.room, null)
          setNotice(null)
        }
        void refresh(true)
      }
    })
    const releaseEmbedded = apiClient.subscribeEmbeddedLogin((state) => {
      if (activeEmbeddedLogin && (!state || state.platform !== 'huya' || state.purpose !== 'login')) {
        void refresh(true)
      }
      activeEmbeddedLogin = state?.platform === 'huya' && state.purpose === 'login'
    })
    const focus = () => { void refresh(false) }
    const visibility = () => { if (document.visibilityState === 'visible') void refresh(false) }
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', visibility)
    void refresh(true)
    return () => {
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
      releaseSessionEpoch?.()
      releaseSessionCooldown?.()
      releaseSessionNotice?.()
      releaseFeatureEpoch?.()
      releaseLogin()
      releaseEmbedded()
    }
  }, [room, mergeCooldown, refresh, session])

  useEffect(() => {
    const wasConnected = previousConnected.current
    previousConnected.current = connected
    if (room && !wasConnected && connected) void refresh(false)
  }, [room, connected, refresh])

  useEffect(() => {
    if (!cooldownUntil || cooldownUntil <= Date.now()) {
      setRemaining(0)
      return
    }
    const update = () => {
      const left = readCooldownSeconds(deadline.current)
      setRemaining(left)
      if (left <= 0) {
        deadline.current = 0
        setCooldownUntil(0)
      }
    }
    update()
    const timer = window.setInterval(update, 250)
    return () => window.clearInterval(timer)
  }, [cooldownUntil])

  const sendDraft = useCallback(async (options?: HuyaSendOptions): Promise<boolean> => {
    const current = latest.current
    if (!current.room) return false
    const rawDraft = current.draft
    const text = huyaMessageText(rawDraft)
    const expectedEpoch = current.account?.accountEpoch
    const activeDeadline = Math.max(deadline.current, session?.huyaNextAllowedAt ?? 0)
    if (!mounted.current || inFlight.current || !current.connected || !current.account?.canSend || !current.account.uid
      || typeof expectedEpoch !== 'number' || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1
      || !text || Date.now() < activeDeadline) return false
    inFlight.current = true
    setPending(true)
    session?.setHuyaRoomNotice(current.room, null)
    setNotice(null)
    const operation = context.current
    const clearOnDispatch = Boolean(options?.clearOnDispatch)
    if (clearOnDispatch) {
      version.current++
      setDraftState('')
    }
    const draftVersion = version.current
    const roomGeneration = session?.danmakuRoomGeneration
    const accountSessionId = session?.huyaAccountSession
    const noticeGuard = { roomGeneration, accountSessionId }
    const optimisticId = session?.beginHuyaOptimisticSend({
      room: current.room,
      text,
      user: current.account.nickname,
      accountEpoch: expectedEpoch,
    }) ?? null
    const launchId = clearOnDispatch
      ? launch?.beginLaunch({
          room: current.room,
          platform: 'huya',
          text,
          restoreText: rawDraft,
          user: current.account.nickname || '当前虎牙账号',
          originRect: options?.originRect ?? null,
          ...(optimisticId ? { boundMessageId: optimisticId } : {}),
        }) ?? null
      : null
    try {
      const result = await apiClient.sendHuyaMessage({
        room: current.room,
        expectedUid: current.account.uid,
        expectedEpoch,
        text,
      })
      const value = result.ok
        ? result.value
        : {
            status: 'waiting-user' as const,
            message: result.message,
            nextAllowedAt: null,
            accountEpoch: expectedEpoch,
            detail: errorDetails(result),
          }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      // Cooldown is global across rooms, epochs, and drawer remounts; sync Session BEFORE checking mounted/context.
      session?.syncHuyaCooldown(value.nextAllowedAt)
      if (mounted.current) mergeCooldown(value.nextAllowedAt)
      const sameRoom = mounted.current && latest.current.room === current.room
      const sameRoomGeneration = !session || session.danmakuRoomGeneration === roomGeneration
      const sameAccountSession = !session || session.huyaAccountSession === accountSessionId
      const sameContext = sameRoom && context.current === operation && sameRoomGeneration && sameAccountSession
      if (!sameContext) {
        if (launchId) launch?.cancelLaunch(launchId)
        if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
        // Persist post-dispatch anti-duplicate warning ONLY when the originating room subscription & account session are still current.
        if (value.status === 'waiting-user') {
          const acceptedBySession = session ? session.setHuyaRoomNotice(current.room, value, noticeGuard) : sameRoom
          if (sameRoom && acceptedBySession) setNotice(value)
        }
        return false
      }
      if (value.status === 'accepted') {
        if (launchId) launch?.confirmLaunch(launchId)
        if (optimisticId) {
          session?.confirmHuyaOptimisticSend({
            localId: optimisticId,
            accountEpoch: value.accountEpoch ?? expectedEpoch,
            echoKey: value.echoKey,
            nickname: value.nickname,
          })
        }
        if (value.nickname) {
          setAccount(previous => previous && previous.uid === current.account?.uid && previous.accountEpoch === expectedEpoch
            ? { ...previous, nickname: value.nickname }
            : previous)
        }
        session?.setHuyaRoomNotice(current.room, null)
        setNotice(null)
        if (!clearOnDispatch && version.current === draftVersion) {
          version.current++
          setDraftState('')
        }
        return true
      }
      if (value.status === 'failed') {
        // Trigger boomerang capture BEFORE retract removes the flying node from ScrollingLayer.
        if (launchId) {
          launch?.failLaunch({
            launchId,
            room: current.room,
            platform: 'huya',
            restoreText: rawDraft,
            reason: value.message || '发送失败',
            fallbackRestore: () => restoreDraftIfEmpty(rawDraft),
          })
        }
        if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
        setNotice(value)
        void refresh(true)
        return false
      }
      if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
      const acceptedBySession = session ? session.setHuyaRoomNotice(current.room, value, noticeGuard) : true
      if (acceptedBySession) setNotice(value)
      if (launchId) {
        launch?.settleUncertain({
          launchId,
          room: current.room,
          platform: 'huya',
          restoreText: rawDraft,
          reason: value.message,
        })
      }
      void refresh(true)
      return false
    } catch (caught) {
      if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
      const sharedDeadline = Math.max(deadline.current, session?.huyaNextAllowedAt ?? 0)
      const uncertainNotice: HuyaMessageNotice = {
        status: 'waiting-user',
        message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
        nextAllowedAt: sharedDeadline > Date.now() ? sharedDeadline : null,
        accountEpoch: expectedEpoch,
        detail: errorDetails(caught),
      }
      const sameRoom = mounted.current && latest.current.room === current.room
      const sameRoomGeneration = !session || session.danmakuRoomGeneration === roomGeneration
      const sameAccountSession = !session || session.huyaAccountSession === accountSessionId
      const sameContext = sameRoom && context.current === operation && sameRoomGeneration && sameAccountSession
      const acceptedBySession = session ? session.setHuyaRoomNotice(current.room, uncertainNotice, noticeGuard) : sameContext
      if (sameRoom && acceptedBySession) {
        setNotice(uncertainNotice)
      }
      if (launchId && sameContext && acceptedBySession) {
        launch?.settleUncertain({
          launchId,
          room: current.room,
          platform: 'huya',
          restoreText: rawDraft,
          reason: uncertainNotice.message,
        })
      } else if (launchId) {
        launch?.cancelLaunch(launchId)
      }
      return false
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }, [launch, mergeCooldown, refresh, restoreDraftIfEmpty, session])

  const editable = connected && account?.loggedIn === true && account?.canSend === true
  const normalizedLength = draft.trim().length
  const invalid = draft.length > 0 && !huyaMessageText(draft)
  const blocked = !editable || pending || !huyaMessageText(draft) || remaining > 0
  const needsReloginCookie = account?.detail?.code === 'huya-send-cookie-unavailable'

  return useMemo<HuyaComposerState>(() => ({
    room,
    connected,
    account,
    accountFailure,
    draft,
    setDraft,
    restoreDraftIfEmpty,
    pending,
    notice,
    remaining,
    focusRequest,
    requestFocus,
    editable,
    normalizedLength,
    invalid,
    blocked,
    needsReloginCookie,
    refresh,
    sendDraft,
  }), [
    room, connected, account, accountFailure, draft, setDraft, restoreDraftIfEmpty, pending, notice,
    remaining, focusRequest, requestFocus, editable, normalizedLength, invalid, blocked,
    needsReloginCookie, refresh, sendDraft,
  ])
}

const HuyaComposerContext = createContext<HuyaComposerState | null>(null)

export function HuyaComposerProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const { danmaku } = useSessionSnapshot()
  const room = danmaku.room?.startsWith('huya:') ? danmaku.room : null
  const connected = room !== null && danmaku.connected
  const value = useHuyaComposerController({ room, connected })
  return <HuyaComposerContext.Provider value={value}>{children}</HuyaComposerContext.Provider>
}

export function useHuyaComposer(): HuyaComposerState | null {
  return useContext(HuyaComposerContext)
}

export { HUYA_MESSAGE_LIMIT }
