/** Studio-level state for non-Douyu platform danmaku sending, +1 repeat and native reply. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useSessionSnapshot } from '../app/SessionContext'
import {
  bilibiliEmoteUnique,
  bilibiliMessageCodePointLength,
  bilibiliMessageText,
  type BilibiliReplyTarget,
  type PlatformMessageOutcome,
  type PlatformSendState,
} from '../core/bilibiliMessage'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { isBilibiliSendRoom } from './platformChatSupport'

type AccountState = PlatformSendState & { detail?: ErrorDetails }
type MessageNotice = PlatformMessageOutcome & { detail?: ErrorDetails }

export interface PlatformComposerState {
  room: string | null
  connected: boolean
  account: AccountState | null
  accountFailure: unknown
  draft: string
  setDraft: (value: string) => void
  replyTarget: BilibiliReplyTarget | null
  startReply: (target: BilibiliReplyTarget) => void
  clearReply: () => void
  pending: boolean
  notice: MessageNotice | null
  remaining: number
  focusRequest: number
  canEdit: boolean
  draftLength: number
  draftProblem: string | null
  canSendDraft: boolean
  canSendText: (text: string) => boolean
  repeatProblem: (text: string) => string | null
  refresh: (force?: boolean) => Promise<void>
  sendDraft: () => Promise<void>
  repeat: (text: string) => Promise<void>
  sendEmote: (unique: string) => Promise<void>
}

const PlatformComposerContext = createContext<PlatformComposerState | null>(null)

function readCooldownSeconds(deadlineMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))
}

export function PlatformComposerProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const { danmaku } = useSessionSnapshot()
  const room = isBilibiliSendRoom(danmaku.room) ? danmaku.room : null
  const connected = room !== null && danmaku.connected

  const [account, setAccount] = useState<AccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraftState] = useState('')
  const [replyTarget, setReplyTarget] = useState<BilibiliReplyTarget | null>(null)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<MessageNotice | null>(null)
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

  const latest = useRef({ room, connected, account, draft, replyTarget })
  latest.current = { room, connected, account, draft, replyTarget }

  const setDraft = useCallback((value: string) => {
    version.current++
    setDraftState(value)
  }, [])

  const startReply = useCallback((target: BilibiliReplyTarget) => {
    setReplyTarget(target)
    setFocusRequest(count => count + 1)
  }, [])

  const clearReply = useCallback(() => {
    setReplyTarget(null)
  }, [])

  const refresh = useCallback(async (force = false) => {
    const activeRoom = latest.current.room
    if (!activeRoom) return
    if (!force && (refreshing.current || (lastAutomaticRead.current !== null && Date.now() - lastAutomaticRead.current < 2_500))) {
      return
    }
    const revision = ++reading.current
    refreshing.current = true
    lastAutomaticRead.current = Date.now()
    const result = await apiClient
      .getPlatformSendState(activeRoom, force)
      .catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取哔哩哔哩账号状态，请刷新后重试') }))
    if (revision === reading.current) refreshing.current = false
    if (!mounted.current || revision !== reading.current || latest.current.room !== activeRoom) return
    const next: AccountState = result.ok
      ? result.value
      : { platform: 'bilibili', loggedIn: false, canSend: false, loginState: 'unavailable', message: '无法读取哔哩哔哩账号状态，请刷新后重试' }
    const uid = next.loggedIn ? next.uid ?? null : null
    const signedOut = next.loginState === 'signed-out' || (!next.loginState && !next.loggedIn)
    if (identity.current !== null && ((uid !== null && identity.current !== uid) || signedOut)) {
      context.current++
      version.current++
      setDraftState('')
      setReplyTarget(null)
      setNotice(null)
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [])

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
    deadline.current = 0
    setRemaining(0)
    setNotice(null)
    setReplyTarget(null)
    if (!room) {
      reading.current++
      setAccount(null)
      setAccountFailure(null)
      setDraftState('')
      return
    }
    void refresh(true)
    const onFocus = () => { void refresh() }
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('bilibili')) {
        context.current++
        setNotice(null)
        void refresh(true)
      }
    })
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      releaseLogin()
    }
  }, [room, connected, refresh])

  useEffect(() => {
    if (!notice?.nextAllowedAt) return
    const update = () => setRemaining(readCooldownSeconds(deadline.current))
    update()
    const timer = window.setInterval(update, 250)
    return () => window.clearInterval(timer)
  }, [notice])

  const sendMessage = useCallback(async (textInput: string, options: { fromDraft: boolean; reply?: BilibiliReplyTarget | null; dmType?: 1 }) => {
    const current = latest.current
    const isEmote = options.dmType === 1
    const maxLength = current.account?.maxLength
    const text = isEmote ? bilibiliEmoteUnique(textInput) : bilibiliMessageText(textInput, maxLength)
    if (!mounted.current || inFlight.current || !current.room || !current.connected
      || !current.account?.canSend || !current.account.uid || !text || Date.now() < deadline.current) {
      return
    }
    inFlight.current = true
    setPending(true)
    setNotice(null)
    const operation = context.current
    const draftVersion = version.current
    const reply = !isEmote && options.reply ? { mid: options.reply.mid, dmid: options.reply.dmid } : undefined
    try {
      const result = await apiClient.sendPlatformMessage({
        room: current.room,
        expectedUid: current.account.uid,
        text,
        ...(isEmote ? { dmType: 1 as const } : {}),
        ...(reply ? { reply } : {}),
      })
      if (!mounted.current || context.current !== operation || latest.current.room !== current.room) return
      const value = result.ok
        ? result.value
        : { status: 'waiting-user' as const, message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      deadline.current = typeof value.nextAllowedAt === 'number' && Number.isFinite(value.nextAllowedAt) ? value.nextAllowedAt : 0
      setRemaining(deadline.current ? readCooldownSeconds(deadline.current) : 0)
      setNotice(value)
      if (value.status === 'accepted' && options.fromDraft) {
        if (version.current === draftVersion) {
          version.current++
          setDraftState('')
        }
        setReplyTarget(null)
      } else if (value.status !== 'accepted') {
        void refresh(true)
      }
    } catch (caught) {
      if (mounted.current && context.current === operation) {
        setNotice({
          status: 'waiting-user',
          message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
          nextAllowedAt: null,
          detail: errorDetails(caught),
        })
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }, [refresh])

  const sendDraft = useCallback(async () => {
    const current = latest.current
    await sendMessage(current.draft, { fromDraft: true, reply: current.replyTarget })
  }, [sendMessage])

  const repeat = useCallback(async (text: string) => {
    await sendMessage(text, { fromDraft: false, reply: null })
  }, [sendMessage])

  const sendEmote = useCallback(async (unique: string) => {
    await sendMessage(unique, { fromDraft: false, reply: null, dmType: 1 })
  }, [sendMessage])

  const canEdit = connected && account?.loggedIn === true && account?.canSend === true
  const draftLength = bilibiliMessageCodePointLength(draft.trim())
  const maxLength = account?.maxLength
  const draftProblem = useMemo(() => {
    if (!draft.length) return null
    if (/[\x00-\x1f\x7f\ud800-\udfff]/u.test(draft)) return '请输入单行纯文字弹幕'
    if (!draft.trim()) return '请输入弹幕内容'
    if (maxLength !== undefined && draftLength > maxLength) return `弹幕超过当前直播间上限（最多 ${maxLength} 字）`
    if (draftLength > 500) return '弹幕内容过长'
    return null
  }, [draft, draftLength, maxLength])

  const repeatProblem = useCallback((text: string): string | null => {
    if (!connected) return '弹幕未连接'
    if (!account) return '正在检查哔哩哔哩账号状态'
    if (!account.loggedIn || !account.canSend) return account.message
    if (pending) return '上一条弹幕正在发送'
    if (remaining > 0) return `发言冷却中（${remaining}s）`
    if (bilibiliMessageText(text, account.maxLength) === null) {
      return account.maxLength ? `该弹幕超过当前直播间字数上限（${account.maxLength} 字）` : '该弹幕不支持复读'
    }
    return null
  }, [account, connected, pending, remaining])

  const canSendText = useCallback((text: string): boolean => repeatProblem(text) === null, [repeatProblem])
  const canSendDraft = canEdit && !pending && remaining === 0 && bilibiliMessageText(draft, maxLength) !== null

  const value = useMemo<PlatformComposerState>(() => ({
    room,
    connected,
    account,
    accountFailure,
    draft,
    setDraft,
    replyTarget,
    startReply,
    clearReply,
    pending,
    notice,
    remaining,
    focusRequest,
    canEdit,
    draftLength,
    draftProblem,
    canSendDraft,
    canSendText,
    repeatProblem,
    refresh,
    sendDraft,
    repeat,
    sendEmote,
  }), [
    room, connected, account, accountFailure, draft, setDraft, replyTarget, startReply, clearReply,
    pending, notice, remaining, focusRequest, canEdit, draftLength, draftProblem, canSendDraft,
    canSendText, repeatProblem, refresh, sendDraft, repeat, sendEmote,
  ])

  return <PlatformComposerContext.Provider value={value}>{children}</PlatformComposerContext.Provider>
}

/** Returns null when rendered outside Studio (e.g. isolated unit tests). */
export function usePlatformComposer(): PlatformComposerState | null {
  return useContext(PlatformComposerContext)
}
