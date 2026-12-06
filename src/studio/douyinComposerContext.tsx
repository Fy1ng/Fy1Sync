/** Studio-level state for Douyin danmaku sending, shared between ChatDrawer and QuickDanmakuBar. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useOptionalSession, useSessionSnapshot } from '../app/SessionContext'
import {
  DOUYIN_LOGIN_CHANGED_EVENT,
  DOUYIN_MESSAGE_LIMIT,
  douyinMessageText,
  type DouyinMessageOutcome,
  type DouyinSendState,
} from '../core/douyinMessage'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { useDanmakuLaunch, type ScreenBox } from './danmakuLaunch'

export type DouyinAccountState = DouyinSendState & { detail?: ErrorDetails }
export type DouyinMessageNotice = DouyinMessageOutcome & { detail?: ErrorDetails }

export interface DouyinSendOptions {
  originRect?: ScreenBox | null
  clearOnDispatch?: boolean
}

export interface DouyinComposerState {
  room: string | null
  connected: boolean
  account: DouyinAccountState | null
  accountFailure: unknown
  draft: string
  setDraft: (value: string) => void
  restoreDraftIfEmpty: (value: string) => boolean
  pending: boolean
  notice: DouyinMessageNotice | null
  remaining: number
  focusRequest: number
  requestFocus: () => void
  editable: boolean
  invalid: boolean
  blocked: boolean
  signingUnavailable: boolean
  needsSigningLogin: boolean
  refresh: (force?: boolean) => Promise<void>
  sendDraft: (options?: DouyinSendOptions) => Promise<boolean>
}

function readCooldownSeconds(until: number): number {
  return until > Date.now() ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
}

export function useDouyinComposerController({
  room,
  connected,
}: {
  room: string | null
  connected: boolean
}): DouyinComposerState {
  const session = useOptionalSession()
  const launch = useDanmakuLaunch()
  const initialCooldown = session?.douyinNextAllowedAt ?? 0
  const [account, setAccount] = useState<DouyinAccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraftState] = useState('')
  const [localPending, setLocalPending] = useState(false)
  const [sessionPending, setSessionPending] = useState(() => session?.isPlatformSendPending('douyin') ?? false)
  const [cooldownUntil, setCooldownUntil] = useState(initialCooldown)
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(initialCooldown))
  const [focusRequest, setFocusRequest] = useState(0)
  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const inFlight = useRef(false)
  const deadline = useRef(initialCooldown)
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
    const synced = session?.syncDouyinCooldown(nextAllowedAt) ?? null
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
    const result = await apiClient.getDouyinSendState(force).catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取抖音账号状态，请刷新后重试') }))
    if (revision === reading.current) refreshing.current = false
    if (!mounted.current || revision !== reading.current || latest.current.room !== activeRoom) return
    const next: DouyinAccountState = result.ok ? result.value : { loggedIn: false, canSend: false, loginState: 'unavailable', message: '无法读取抖音账号状态，请刷新后重试' }
    const uid = next.loggedIn ? next.uid ?? null : null
    const signedOut = next.loginState === 'signed-out' || !next.loginState && !next.loggedIn
    // A failed read is not an account transition. Preserve its draft until
    // a different verified identity or an explicit local logout establishes a change.
    if (identity.current !== null && (uid !== null && identity.current !== uid || signedOut)) {
      context.current++
      version.current++
      latest.current.draft = ''
      setDraftState('')
      session?.clearDouyinSelfHistory()
      launch?.clearContext('douyin')
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [launch, session])

  useEffect(() => {
    mounted.current = true
    if (session) setSessionPending(session.isPlatformSendPending('douyin'))
    mergeCooldown(session?.douyinNextAllowedAt)
    const releasePending = session?.subscribePlatformSendPending((platform) => {
      if (platform === 'douyin' && mounted.current) setSessionPending(session.isPlatformSendPending('douyin'))
    })
    const releaseCooldown = session?.subscribeDouyinCooldown((nextAllowedAt) => {
      if (mounted.current) mergeCooldown(nextAllowedAt)
    })
    return () => {
      mounted.current = false
      reading.current++
      context.current++
      releasePending?.()
      releaseCooldown?.()
    }
  }, [mergeCooldown, session])

  useEffect(() => {
    context.current++
    version.current++
    latest.current.draft = ''
    setDraftState('')
    // Preserve global cooldown across room changes and drawer remounts.
    mergeCooldown(session?.douyinNextAllowedAt)
    if (!room) {
      reading.current++
      refreshing.current = false
      setAccount(null)
      setAccountFailure(null)
      return
    }
    void refresh(true)
    const focus = () => { void refresh() }
    const changed = () => { context.current++; void refresh(true) }
    window.addEventListener('focus', focus)
    window.addEventListener(DOUYIN_LOGIN_CHANGED_EVENT, changed)
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('douyin')) changed()
    })
    return () => {
      window.removeEventListener('focus', focus)
      window.removeEventListener(DOUYIN_LOGIN_CHANGED_EVENT, changed)
      releaseLogin()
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

  const sendDraft = useCallback(async (options?: DouyinSendOptions): Promise<boolean> => {
    const current = latest.current
    if (!current.room) return false
    const rawDraft = current.draft
    const text = douyinMessageText(rawDraft)
    const activeDeadline = Math.max(deadline.current, session?.douyinNextAllowedAt ?? 0)
    if (!mounted.current || inFlight.current || session?.isPlatformSendPending('douyin')
      || !current.connected || !current.account?.canSend || !current.account.uid || !text || Date.now() < activeDeadline) return false

    const operation = context.current
    const clearOnDispatch = Boolean(options?.clearOnDispatch)
    version.current++
    const postClearVersion = version.current
    latest.current.draft = ''
    setDraftState('')
    const restoreDraftIfUnchanged = () => {
      if (!mounted.current || context.current !== operation) return
      if (version.current === postClearVersion && latest.current.draft === '') {
        version.current++
        latest.current.draft = rawDraft
        setDraftState(rawDraft)
      }
    }

    if (session) {
      const activeRoom = current.room
      const nickname = current.account.nickname || '当前抖音账号'
      let launchId: string | null = null
      return session.submitDouyinSend({
        room: activeRoom,
        expectedUid: current.account.uid,
        nickname: current.account.nickname,
        text,
        onOptimisticCreated: clearOnDispatch && launch
          ? (localId) => {
              launchId = launch.beginLaunch({
                room: activeRoom,
                platform: 'douyin',
                text,
                restoreText: rawDraft,
                user: nickname,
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
              platform: 'douyin',
              restoreText: rawDraft,
              reason: message || '发送失败',
              fallbackRestore: () => mounted.current && context.current === operation && restoreDraftIfEmpty(rawDraft),
            })
            return
          }
          launch?.settleUncertain({
            launchId,
            room: activeRoom,
            platform: 'douyin',
            restoreText: rawDraft,
            reason: message,
          })
        },
        onRejected: () => {
          if (!launchId) restoreDraftIfUnchanged()
        },
        onRefreshAccount: () => { if (mounted.current) void refresh(true) },
      })
    }

    inFlight.current = true
    setLocalPending(true)
    try {
      const result = await apiClient.sendDouyinMessage({ room: current.room, expectedUid: current.account.uid, text })
      if (!mounted.current || context.current !== operation || latest.current.room !== current.room) return false
      const value = result.ok ? result.value : { status: 'waiting-user' as const, message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      mergeCooldown(value.nextAllowedAt)
      if (value.status === 'accepted') return true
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
  const invalid = draft.length > 0 && !douyinMessageText(draft)
  const blocked = !editable || pending || !douyinMessageText(draft) || remaining > 0
  const signingUnavailable = account?.detail?.code === 'douyin-http-signing-unavailable'
  const needsSigningLogin = account?.detail?.code === 'douyin-signing-material-missing'

  return useMemo<DouyinComposerState>(() => ({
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
    invalid,
    blocked,
    signingUnavailable,
    needsSigningLogin,
    refresh,
    sendDraft,
  }), [
    room, connected, account, accountFailure, draft, setDraft, restoreDraftIfEmpty, pending,
    remaining, focusRequest, requestFocus, editable, invalid, blocked, signingUnavailable,
    needsSigningLogin, refresh, sendDraft,
  ])
}

const DouyinComposerContext = createContext<DouyinComposerState | null>(null)

export function DouyinComposerProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const { danmaku } = useSessionSnapshot()
  const room = danmaku.room?.startsWith('douyin:') ? danmaku.room : null
  const connected = room !== null && danmaku.connected
  const value = useDouyinComposerController({ room, connected })
  return <DouyinComposerContext.Provider value={value}>{children}</DouyinComposerContext.Provider>
}

export function useDouyinComposer(): DouyinComposerState | null {
  return useContext(DouyinComposerContext)
}

export { DOUYIN_MESSAGE_LIMIT }
