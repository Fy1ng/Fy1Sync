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

export function useDouyinComposerController({
  room,
  connected,
}: {
  room: string | null
  connected: boolean
}): DouyinComposerState {
  const session = useOptionalSession()
  const launch = useDanmakuLaunch()
  const [account, setAccount] = useState<DouyinAccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraftState] = useState('')
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<DouyinMessageNotice | null>(null)
  const [remaining, setRemaining] = useState(0)
  const [focusRequest, setFocusRequest] = useState(0)
  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const inFlight = useRef(false)
  const deadline = useRef(0)
  const refreshing = useRef(false)
  const lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)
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
    // A failed read is not an account transition. Preserve its draft and receipt until
    // a different verified identity or an explicit local logout establishes a change.
    if (identity.current !== null && (uid !== null && identity.current !== uid || signedOut)) {
      context.current++
      version.current++
      setDraftState('')
      setNotice(null)
      session?.clearDouyinSelfHistory()
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [session])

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
    setNotice(null)
    deadline.current = 0
    setRemaining(0)
  }, [room, connected])

  useEffect(() => {
    version.current++
    setDraftState('')
    if (!room) {
      reading.current++
      refreshing.current = false
      setAccount(null)
      setAccountFailure(null)
      return
    }
    void refresh(true)
    const focus = () => { void refresh() }
    const changed = () => { context.current++; setNotice(null); void refresh(true) }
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
  }, [room, refresh])

  useEffect(() => {
    if (!notice?.nextAllowedAt) return
    const update = () => setRemaining(Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000)))
    update()
    const timer = window.setInterval(update, 250)
    return () => window.clearInterval(timer)
  }, [notice])

  const sendDraft = useCallback(async (options?: DouyinSendOptions): Promise<boolean> => {
    const current = latest.current
    if (!current.room) return false
    const rawDraft = current.draft
    const text = douyinMessageText(rawDraft)
    if (!mounted.current || inFlight.current || !current.connected || !current.account?.canSend || !current.account.uid || !text || Date.now() < deadline.current) return false
    inFlight.current = true
    setPending(true)
    setNotice(null)
    const operation = context.current
    const clearOnDispatch = Boolean(options?.clearOnDispatch)
    if (clearOnDispatch) {
      version.current++
      setDraftState('')
    }
    const draftVersion = version.current
    const sendHandle = session?.beginDouyinSend(current.room) ?? null
    const launchId = clearOnDispatch
      ? launch?.beginLaunch({
          room: current.room,
          platform: 'douyin',
          text,
          restoreText: rawDraft,
          user: current.account.nickname || '当前抖音账号',
          originRect: options?.originRect ?? null,
        }) ?? null
      : null
    let finalized = false
    const finalizeSend = (messageId?: string) => {
      if (finalized) return
      finalized = true
      if (sendHandle) session?.finishDouyinSend(sendHandle, messageId ? { messageId } : undefined)
    }
    try {
      const result = await apiClient.sendDouyinMessage({ room: current.room, expectedUid: current.account.uid, text })
      const acceptedMessageId = result.ok && result.value?.status === 'accepted' && typeof result.value.messageId === 'string'
        ? result.value.messageId
        : undefined
      // Attribute before UI mount/context guards: Session validates room generation and account epoch independently.
      finalizeSend(acceptedMessageId)
      if (!mounted.current || context.current !== operation || latest.current.room !== current.room) {
        if (launchId) launch?.cancelLaunch(launchId)
        return false
      }
      const value = result.ok ? result.value : { status: 'waiting-user' as const, message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      deadline.current = typeof value.nextAllowedAt === 'number' && Number.isFinite(value.nextAllowedAt) ? value.nextAllowedAt : 0
      setNotice(value)
      if (value.status === 'accepted') {
        if (launchId) {
          launch?.confirmLaunch(launchId, {
            room: current.room,
            platform: 'douyin',
            ...(acceptedMessageId ? { douyinMessageId: acceptedMessageId } : {}),
            text,
          })
        }
        if (!clearOnDispatch && version.current === draftVersion) {
          version.current++
          setDraftState('')
        }
        return true
      }
      if (value.status === 'failed') {
        if (launchId) {
          launch?.failLaunch({
            launchId,
            room: current.room,
            platform: 'douyin',
            restoreText: rawDraft,
            reason: value.message || '发送失败',
            fallbackRestore: () => restoreDraftIfEmpty(rawDraft),
          })
        }
        void refresh(true)
        return false
      }
      if (launchId) {
        launch?.settleUncertain(
          {
            launchId,
            room: current.room,
            platform: 'douyin',
            restoreText: rawDraft,
            reason: value.message,
          },
          { room: current.room, platform: 'douyin', text },
        )
      }
      void refresh(true)
      return false
    } catch (caught) {
      finalizeSend()
      const uncertainMessage = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
      if (mounted.current && context.current === operation) {
        setNotice({ status: 'waiting-user', message: uncertainMessage, nextAllowedAt: null, detail: errorDetails(caught) })
        if (launchId) {
          launch?.settleUncertain(
            {
              launchId,
              room: current.room,
              platform: 'douyin',
              restoreText: rawDraft,
              reason: uncertainMessage,
            },
            { room: current.room, platform: 'douyin', text },
          )
        }
      } else if (launchId) {
        launch?.cancelLaunch(launchId)
      }
      return false
    } finally {
      finalizeSend()
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }, [launch, refresh, restoreDraftIfEmpty, session])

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
    notice,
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
    room, connected, account, accountFailure, draft, setDraft, restoreDraftIfEmpty, pending, notice,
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
