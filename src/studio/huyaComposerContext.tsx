/** Studio-level state for Huya danmaku sending, shared between ChatDrawer and QuickDanmakuBar. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useOptionalSession, useSessionSnapshot } from '../app/SessionContext'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { HUYA_DEFAULT_COLOR, HUYA_MESSAGE_LIMIT, huyaMessageText, type HuyaMessageOutcome, type HuyaSendState } from '../core/huyaMessage'
import {
  clearRememberedDanmakuColorsForAccount,
  danmakuColorHex,
  isValidPlatformDanmakuColor,
  loadRememberedDanmakuColor,
  saveRememberedDanmakuColor,
  type DanmakuColorPalette,
} from '../core/danmakuColor'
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
  selectedColor: number
  selectedColorHex: string
  colorPalette: DanmakuColorPalette | null
  colorLoading: boolean
  colorSaving: boolean
  colorError: string | null
  loadColorPalette: (refresh?: boolean) => Promise<void>
  selectColor: (color: number) => Promise<boolean>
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
  const [selectedColor, setSelectedColorState] = useState<number>(HUYA_DEFAULT_COLOR)
  const [colorPalette, setColorPalette] = useState<DanmakuColorPalette | null>(null)
  const [colorLoading, setColorLoading] = useState(false)
  const [colorError, setColorError] = useState<string | null>(null)
  const [localPending, setLocalPending] = useState(false)
  const [sessionPending, setSessionPending] = useState(() => session?.isPlatformSendPending('huya') ?? false)
  const [cooldownUntil, setCooldownUntil] = useState(initialCooldown)
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(initialCooldown))
  const [focusRequest, setFocusRequest] = useState(0)
  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const draftContext = useRef(0)
  const version = useRef(0)
  const selectedColorRef = useRef<number>(HUYA_DEFAULT_COLOR)
  const colorPaletteRef = useRef<DanmakuColorPalette | null>(null)
  const colorRequestSeq = useRef(0)
  const colorRestoredKey = useRef<string | null>(null)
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
    latest.current.draft = value
    setDraftState(value)
  }, [])

  const restoreDraftIfEmpty = useCallback((value: string): boolean => {
    if (!value || latest.current.draft.length > 0) return false
    version.current++
    latest.current.draft = value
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
        draftContext.current++
        version.current++
        colorRequestSeq.current++
        colorRestoredKey.current = null
        selectedColorRef.current = HUYA_DEFAULT_COLOR
        colorPaletteRef.current = null
        latest.current.draft = ''
        setDraftState('')
        setSelectedColorState(HUYA_DEFAULT_COLOR)
        setColorPalette(null)
        setColorLoading(false)
        setColorError(null)
        session?.setHuyaRoomNotice(activeRoom, null)
        launch?.clearContext('huya')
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
  }, [launch, mergeCooldown, session])

  const loadColorPalette = useCallback(async (refresh = false): Promise<void> => {
    const current = latest.current
    const targetRoom = current.room
    const targetUid = current.account?.loggedIn ? current.account.uid ?? null : null
    if (!mounted.current || !targetRoom || !targetUid) return
    const targetEpoch = accountEpochRef.current
    const opContext = context.current
    const seq = ++colorRequestSeq.current
    setColorLoading(true)
    setColorError(null)
    try {
      const result = await apiClient.getHuyaDanmakuColors(targetRoom, refresh)
      if (!mounted.current || seq !== colorRequestSeq.current || opContext !== context.current
        || latest.current.room !== targetRoom || latest.current.account?.uid !== targetUid
        || accountEpochRef.current !== targetEpoch) return
      if (!result.ok) {
        setColorError(result.message)
        return
      }
      colorPaletteRef.current = result.value
      setColorPalette(result.value)
      setColorError(null)
      if (result.value.verified) {
        const currentSelected = selectedColorRef.current
        const unlocked = result.value.options.some(option => option.value === currentSelected && option.unlocked)
        if (!unlocked) {
          selectedColorRef.current = HUYA_DEFAULT_COLOR
          setSelectedColorState(HUYA_DEFAULT_COLOR)
          saveRememberedDanmakuColor('huya', targetUid, targetRoom, HUYA_DEFAULT_COLOR)
        }
      }
    } catch {
      if (mounted.current && seq === colorRequestSeq.current && opContext === context.current) {
        setColorError('无法读取虎牙弹幕颜色，请点击刷新重试')
      }
    } finally {
      if (mounted.current && seq === colorRequestSeq.current) setColorLoading(false)
    }
  }, [])

  const selectColor = useCallback(async (nextColor: number): Promise<boolean> => {
    const current = latest.current
    const targetRoom = current.room
    const targetUid = current.account?.loggedIn ? current.account.uid ?? null : null
    if (!targetRoom || !targetUid || !isValidPlatformDanmakuColor('huya', nextColor)) return false
    const palette = colorPaletteRef.current
    if (palette?.verified && palette.room === targetRoom) {
      if (!palette.options.some(option => option.value === nextColor && option.unlocked)) return false
    }
    selectedColorRef.current = nextColor
    setSelectedColorState(nextColor)
    setColorError(null)
    saveRememberedDanmakuColor('huya', targetUid, targetRoom, nextColor)
    return true
  }, [])

  useEffect(() => {
    if (!room || !connected || !account?.loggedIn || !account.canSend || !account.uid) return
    const key = `${account.uid}:${account.accountEpoch}:${room}`
    if (colorRestoredKey.current === key) return
    colorRestoredKey.current = key
    const remembered = loadRememberedDanmakuColor('huya', account.uid, room)
    if (remembered !== null && remembered !== HUYA_DEFAULT_COLOR) {
      selectedColorRef.current = remembered
      setSelectedColorState(remembered)
      void loadColorPalette(false)
    }
  }, [room, connected, account?.loggedIn, account?.canSend, account?.uid, account?.accountEpoch, loadColorPalette])

  useEffect(() => {
    mounted.current = true
    if (session) setSessionPending(session.isPlatformSendPending('huya'))
    const releaseSessionPending = session?.subscribePlatformSendPending((platform) => {
      if (platform === 'huya' && mounted.current) setSessionPending(session.isPlatformSendPending('huya'))
    })
    return () => {
      mounted.current = false
      reading.current++
      context.current++
      draftContext.current++
      colorRequestSeq.current++
      releaseSessionPending?.()
    }
  }, [session])

  useEffect(() => {
    context.current++
    draftContext.current++
    version.current++
    colorRequestSeq.current++
    colorRestoredKey.current = null
    selectedColorRef.current = HUYA_DEFAULT_COLOR
    colorPaletteRef.current = null
    latest.current.draft = ''
    setDraftState('')
    setSelectedColorState(HUYA_DEFAULT_COLOR)
    setColorPalette(null)
    setColorLoading(false)
    setColorError(null)
    if (!room) {
      reading.current++
      refreshing.current = false
      setAccount(null)
      setAccountFailure(null)
      return
    }
    // Preserve authoritative global cooldown across room changes and drawer remounts.
    mergeCooldown(session?.huyaNextAllowedAt)
    let activeEmbeddedLogin = false
    const handleEpochAdvance = (nextEpoch: number) => {
      if (!mounted.current || !Number.isSafeInteger(nextEpoch) || nextEpoch <= accountEpochRef.current) return
      accountEpochRef.current = nextEpoch
      context.current++
      colorRequestSeq.current++
      colorRestoredKey.current = null
      selectedColorRef.current = HUYA_DEFAULT_COLOR
      colorPaletteRef.current = null
      setSelectedColorState(HUYA_DEFAULT_COLOR)
      setColorPalette(null)
      setColorLoading(false)
      setColorError(null)
      launch?.clearContext('huya')
      // Immediately disable stale canSend before the refreshed snapshot returns.
      setAccount(previous => previous ? { ...previous, canSend: false, accountEpoch: nextEpoch } : previous)
      void refresh(true)
    }
    // Subscribe BEFORE initial fetch so epoch and cooldown updates across remounts are never missed.
    const releaseSessionEpoch = session?.subscribeHuyaAccount(handleEpochAdvance)
    const releaseSessionCooldown = session?.subscribeHuyaCooldown((nextAllowedAt) => {
      if (mounted.current) mergeCooldown(nextAllowedAt)
    })
    const releaseFeatureEpoch = apiClient.subscribeFeatures?.((event) => {
      if (event.topic !== 'huya-account' || !event.data || typeof event.data !== 'object') return
      const nextEpoch = (event.data as { accountEpoch?: unknown }).accountEpoch
      if (typeof nextEpoch === 'number') handleEpochAdvance(nextEpoch)
    })
    const releaseLogin = subscribeLoginStateChanged(({ platforms, action }) => {
      if (!platforms || platforms.includes('huya')) {
        draftContext.current++
        if (action === 'logout') {
          if (identity.current) clearRememberedDanmakuColorsForAccount('huya', identity.current)
          identity.current = null
          context.current++
          version.current++
          colorRequestSeq.current++
          colorRestoredKey.current = null
          selectedColorRef.current = HUYA_DEFAULT_COLOR
          colorPaletteRef.current = null
          latest.current.draft = ''
          setDraftState('')
          setSelectedColorState(HUYA_DEFAULT_COLOR)
          setColorPalette(null)
          setColorLoading(false)
          setColorError(null)
          if (latest.current.room) session?.setHuyaRoomNotice(latest.current.room, null)
          launch?.clearContext('huya')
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
      releaseFeatureEpoch?.()
      releaseLogin()
      releaseEmbedded()
    }
  }, [room, launch, mergeCooldown, refresh, session])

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
    if (!mounted.current || inFlight.current || session?.isPlatformSendPending('huya')
      || !current.connected || !current.account?.canSend || !current.account.uid
      || typeof expectedEpoch !== 'number' || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1
      || !text || Date.now() < activeDeadline) return false

    const draftOperation = draftContext.current
    const clearOnDispatch = Boolean(options?.clearOnDispatch)
    const capturedColor = isValidPlatformDanmakuColor('huya', selectedColorRef.current)
      ? selectedColorRef.current
      : HUYA_DEFAULT_COLOR
    const capturedColorHex = danmakuColorHex('huya', capturedColor)
    version.current++
    const postClearVersion = version.current
    latest.current.draft = ''
    setDraftState('')
    const restoreDraftIfUnchanged = () => {
      if (!mounted.current || draftContext.current !== draftOperation) return
      if (version.current === postClearVersion && latest.current.draft === '') {
        version.current++
        latest.current.draft = rawDraft
        setDraftState(rawDraft)
      }
    }

    if (session) {
      const activeRoom = current.room
      const accountUid = current.account.uid
      const nickname = current.account.nickname || '当前虎牙账号'
      let launchId: string | null = null
      return session.submitHuyaSend({
        room: activeRoom,
        expectedUid: accountUid,
        expectedEpoch,
        nickname: current.account.nickname,
        text,
        color: capturedColor,
        onNickname: (nextNickname) => {
          if (!mounted.current) return
          setAccount(previous => previous && previous.uid === accountUid && previous.accountEpoch === expectedEpoch
            ? { ...previous, nickname: nextNickname }
            : previous)
        },
        onOptimisticCreated: clearOnDispatch && launch
          ? (localId) => {
              launchId = launch.beginLaunch({
                room: activeRoom,
                platform: 'huya',
                text,
                restoreText: rawDraft,
                user: nickname,
                color: capturedColorHex,
                originRect: options?.originRect ?? null,
                boundMessageId: localId,
              })
            }
          : undefined,
        onAccepted: () => {
          if (launchId) launch?.confirmLaunch(launchId)
        },
        onBeforeRetract: ({ status, message }) => {
          if (!launchId) return
          if (status === 'cancelled') {
            launch?.cancelLaunch(launchId)
            return
          }
          if (status === 'failed') {
            launch?.failLaunch({
              launchId,
              room: activeRoom,
              platform: 'huya',
              restoreText: rawDraft,
              reason: message || '发送失败',
              fallbackRestore: () => mounted.current && draftContext.current === draftOperation && restoreDraftIfEmpty(rawDraft),
            })
            return
          }
          launch?.settleUncertain({
            launchId,
            room: activeRoom,
            platform: 'huya',
            restoreText: rawDraft,
            reason: message,
          })
        },
        onRejected: () => {
          if (!launchId || !launch) restoreDraftIfUnchanged()
        },
        onRefreshAccount: () => { if (mounted.current) void refresh(true) },
      })
    }

    inFlight.current = true
    setLocalPending(true)
    try {
      const result = await apiClient.sendHuyaMessage({
        room: current.room,
        expectedUid: current.account.uid,
        expectedEpoch,
        text,
        ...(capturedColor !== HUYA_DEFAULT_COLOR ? { color: capturedColor } : {}),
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
      if (mounted.current) mergeCooldown(value.nextAllowedAt)
      if (!mounted.current || draftContext.current !== draftOperation || latest.current.room !== current.room) return false
      if (value.status === 'accepted') {
        if (value.nickname) {
          setAccount(previous => previous && previous.uid === current.account?.uid && previous.accountEpoch === expectedEpoch
            ? { ...previous, nickname: value.nickname }
            : previous)
        }
        return true
      }
      restoreDraftIfUnchanged()
      void refresh(true)
      return false
    } catch {
      restoreDraftIfUnchanged()
      return false
    } finally {
      inFlight.current = false
      if (mounted.current) setLocalPending(false)
    }
  }, [launch, mergeCooldown, refresh, restoreDraftIfEmpty, session])

  const pending = localPending || sessionPending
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
    notice: null,
    remaining,
    focusRequest,
    requestFocus,
    editable,
    normalizedLength,
    invalid,
    blocked,
    needsReloginCookie,
    selectedColor,
    selectedColorHex: danmakuColorHex('huya', selectedColor),
    colorPalette,
    colorLoading,
    colorSaving: false,
    colorError,
    loadColorPalette,
    selectColor,
    refresh,
    sendDraft,
  }), [
    room, connected, account, accountFailure, draft, setDraft, restoreDraftIfEmpty, pending,
    remaining, focusRequest, requestFocus, editable, normalizedLength, invalid, blocked,
    needsReloginCookie, selectedColor, colorPalette, colorLoading, colorError, loadColorPalette,
    selectColor, refresh, sendDraft,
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
