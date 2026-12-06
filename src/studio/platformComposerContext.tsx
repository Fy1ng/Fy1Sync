/** Studio-level state for non-Douyu platform danmaku sending, +1 repeat and native reply. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import {
  BILIBILI_MESSAGE_DEFAULT_LIMIT,
  BILIBILI_SEND_COOLDOWN_MS,
  bilibiliEmoteUnique,
  bilibiliMessageCodePointLength,
  bilibiliMessageText,
  type BilibiliReplyTarget,
  type PlatformMessageOutcome,
  type PlatformSendState,
} from '../core/bilibiliMessage'
import type { BilibiliEmote } from '../core/bilibiliMetadata'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { useDanmakuLaunch, type ScreenBox } from './danmakuLaunch'
import { isBilibiliSendRoom } from './platformChatSupport'

export interface PlatformSendOptions {
  originRect?: ScreenBox | null
  clearOnDispatch?: boolean
}

type AccountState = PlatformSendState & { detail?: ErrorDetails }
type MessageNotice = PlatformMessageOutcome & { detail?: ErrorDetails }

const CONFIRMED_SEND_MESSAGE = '哔哩哔哩已接收，直播间已确认显示。'

export interface PlatformComposerState {
  room: string | null
  connected: boolean
  account: AccountState | null
  accountFailure: unknown
  draft: string
  setDraft: (value: string) => void
  restoreDraftIfEmpty: (value: string, reply?: BilibiliReplyTarget | null) => boolean
  replyTarget: BilibiliReplyTarget | null
  startReply: (target: BilibiliReplyTarget) => void
  clearReply: () => void
  pending: boolean
  notice: MessageNotice | null
  remaining: number
  focusRequest: number
  requestFocus: () => void
  canEdit: boolean
  maxLength: number | undefined
  draftLength: number
  draftProblem: string | null
  canSendDraft: boolean
  canSendText: (text: string) => boolean
  repeatProblem: (text: string) => string | null
  refresh: (force?: boolean) => Promise<void>
  sendDraft: (options?: PlatformSendOptions) => Promise<boolean>
  repeat: (text: string) => Promise<boolean>
  sendEmote: (unique: string, emote?: BilibiliEmote, options?: Pick<PlatformSendOptions, 'originRect'>) => Promise<boolean>
}

const PlatformComposerContext = createContext<PlatformComposerState | null>(null)

function readCooldownSeconds(deadlineMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))
}

export function PlatformComposerProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const session = useSession()
  const { danmaku } = useSessionSnapshot()
  const launch = useDanmakuLaunch()
  const room = isBilibiliSendRoom(danmaku.room) ? danmaku.room : null
  const connected = room !== null && danmaku.connected

  const [account, setAccount] = useState<AccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraftState] = useState('')
  const [replyTarget, setReplyTarget] = useState<BilibiliReplyTarget | null>(null)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<MessageNotice | null>(null)
  const [cooldownUntil, setCooldownUntil] = useState(0)
  const [remaining, setRemaining] = useState(0)
  const [focusRequest, setFocusRequest] = useState(0)

  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const inFlight = useRef(false)
  const deadline = useRef(0)
  const awaitingEcho = useRef<{ room: string; dmid: string } | null>(null)
  const refreshing = useRef(false)
  const lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)

  const latest = useRef({ room, connected, account, draft, replyTarget })
  latest.current = { room, connected, account, draft, replyTarget }

  const clearCooldown = useCallback(() => {
    deadline.current = 0
    setCooldownUntil(0)
    setRemaining(0)
  }, [])

  const applyCooldown = useCallback((nextAllowedAt: number | null | undefined) => {
    const until = typeof nextAllowedAt === 'number' && Number.isFinite(nextAllowedAt) && nextAllowedAt > Date.now()
      ? nextAllowedAt
      : 0
    deadline.current = until
    setCooldownUntil(until)
    setRemaining(until ? readCooldownSeconds(until) : 0)
  }, [])

  const setDraft = useCallback((value: string) => {
    version.current++
    setDraftState(value)
  }, [])

  const restoreDraftIfEmpty = useCallback((value: string, reply?: BilibiliReplyTarget | null): boolean => {
    // Do not merge an old draft onto a newer active reply target (would misdirect the reply to a different user).
    if (!value || latest.current.draft.length > 0 || latest.current.replyTarget !== null) return false
    version.current++
    setDraftState(value)
    if (reply) setReplyTarget(reply)
    return true
  }, [])

  const requestFocus = useCallback(() => {
    setFocusRequest(count => count + 1)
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
      awaitingEcho.current = null
      clearCooldown()
      setDraftState('')
      setReplyTarget(null)
      setNotice(null)
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [clearCooldown])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      reading.current++
      context.current++
    }
  }, [])

  useEffect(() => {
    session.setBilibiliSelfAccount(
      room,
      account?.loggedIn ? account.uid ?? null : null,
      pending,
    )
  }, [session, room, account, pending, danmaku.roomGeneration])

  useEffect(() => {
    return session.subscribeBilibiliEcho(({ room: echoRoom, dmid }) => {
      const waiting = awaitingEcho.current
      if (!waiting || waiting.room !== echoRoom || waiting.dmid !== dmid) return
      awaitingEcho.current = null
      setNotice(previous => previous?.status === 'accepted'
        ? { ...previous, message: CONFIRMED_SEND_MESSAGE }
        : previous)
    })
  }, [session])

  useEffect(() => {
    context.current++
    version.current++
    awaitingEcho.current = null
    clearCooldown()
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
        awaitingEcho.current = null
        clearCooldown()
        setNotice(null)
        void refresh(true)
      }
    })
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      releaseLogin()
    }
  }, [room, connected, refresh, clearCooldown])

  useEffect(() => {
    if (!cooldownUntil) {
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

  const sendMessage = useCallback(async (
    textInput: string,
    options: {
      fromDraft: boolean
      reply?: BilibiliReplyTarget | null
      dmType?: 1
      emote?: BilibiliEmote
      originRect?: ScreenBox | null
      clearOnDispatch?: boolean
      launchAnimation?: boolean
    },
  ): Promise<boolean> => {
    const current = latest.current
    const isEmote = options.dmType === 1
    const effectiveLimit = current.account ? (current.account.maxLength ?? BILIBILI_MESSAGE_DEFAULT_LIMIT) : undefined
    const text = isEmote ? bilibiliEmoteUnique(textInput) : bilibiliMessageText(textInput, effectiveLimit)
    if (!mounted.current || inFlight.current || !current.room || !current.connected
      || !current.account?.canSend || !current.account.uid || !text || Date.now() < deadline.current) {
      return false
    }
    const clearOnDispatch = Boolean(options.fromDraft && options.clearOnDispatch)
    const savedReply = !isEmote ? (options.reply ?? null) : null
    const displayText = isEmote ? (options.emote?.text || '[表情]') : text
    if (clearOnDispatch) {
      version.current++
      setDraftState('')
      setReplyTarget(null)
    }
    inFlight.current = true
    awaitingEcho.current = null
    session.setBilibiliSelfAccount(current.room, current.account.uid, true)
    setPending(true)
    setNotice(null)
    const operation = context.current
    const draftVersion = version.current
    const reply = savedReply ? { mid: savedReply.mid, dmid: savedReply.dmid } : undefined
    const launchId = options.launchAnimation
      ? launch?.beginLaunch({
          room: current.room,
          platform: 'bilibili',
          text: displayText,
          restoreText: isEmote ? null : textInput,
          user: current.account.nickname || '当前哔哩哔哩账号',
          originRect: options.originRect ?? null,
          ...(isEmote && options.emote ? { emotes: [options.emote], emoteKind: 'image' as const } : {}),
          replyTarget: savedReply,
        }) ?? null
      : null
    try {
      const result = await apiClient.sendPlatformMessage({
        room: current.room,
        expectedUid: current.account.uid,
        text,
        ...(isEmote ? { dmType: 1 as const } : {}),
        ...(reply ? { reply } : {}),
      })
      if (!mounted.current || context.current !== operation || latest.current.room !== current.room) {
        if (launchId) launch?.cancelLaunch(launchId)
        return false
      }
      const value = result.ok
        ? result.value
        : { status: 'waiting-user' as const, message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      const nextAllowed = isEmote && value.status === 'accepted' && value.nextAllowedAt === null
        ? Date.now() + BILIBILI_SEND_COOLDOWN_MS
        : value.nextAllowedAt
      applyCooldown(nextAllowed)
      if (value.status === 'accepted') {
        if (launchId) {
          launch?.confirmLaunch(launchId, {
            room: current.room,
            platform: 'bilibili',
            ...(value.messageId ? { bilibiliDmid: value.messageId } : {}),
            text: displayText,
            isSticker: isEmote,
          })
        }
        const echoResult = session.recordLocalBilibiliSend({
          room: current.room,
          uid: current.account.uid,
          nickname: current.account.nickname,
          messageId: value.messageId,
          ...(isEmote
            ? (options.emote ? { text: options.emote.text, emotes: [options.emote], emoteKind: 'image' as const } : {})
            : { text }),
        })
        if (echoResult.confirmed) {
          setNotice({ ...value, message: CONFIRMED_SEND_MESSAGE })
        } else {
          if (value.messageId) awaitingEcho.current = { room: current.room, dmid: value.messageId }
          setNotice(value)
        }
        if (options.fromDraft && !clearOnDispatch) {
          if (version.current === draftVersion) {
            version.current++
            setDraftState('')
          }
          setReplyTarget(null)
        }
        return true
      }
      setNotice(value)
      if (value.status === 'failed') {
        if (launchId) {
          launch?.failLaunch({
            launchId,
            room: current.room,
            platform: 'bilibili',
            restoreText: isEmote ? null : textInput,
            replyTarget: savedReply,
            reason: value.message || '发送失败',
            fallbackRestore: isEmote ? undefined : () => restoreDraftIfEmpty(textInput, savedReply),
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
            platform: 'bilibili',
            restoreText: isEmote ? null : textInput,
            replyTarget: savedReply,
            reason: value.message,
          },
          { room: current.room, platform: 'bilibili', text: displayText, isSticker: isEmote },
        )
      }
      void refresh(true)
      return false
    } catch (caught) {
      const uncertainMessage = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
      if (mounted.current && context.current === operation) {
        clearCooldown()
        setNotice({
          status: 'waiting-user',
          message: uncertainMessage,
          nextAllowedAt: null,
          detail: errorDetails(caught),
        })
        if (launchId) {
          launch?.settleUncertain(
            {
              launchId,
              room: current.room,
              platform: 'bilibili',
              restoreText: isEmote ? null : textInput,
              replyTarget: savedReply,
              reason: uncertainMessage,
            },
            { room: current.room, platform: 'bilibili', text: displayText, isSticker: isEmote },
          )
        }
      } else if (launchId) {
        launch?.cancelLaunch(launchId)
      }
      return false
    } finally {
      inFlight.current = false
      const snap = latest.current
      session.setBilibiliSelfAccount(
        snap.room,
        snap.account?.loggedIn ? snap.account.uid ?? null : null,
        false,
      )
      if (mounted.current) setPending(false)
    }
  }, [applyCooldown, clearCooldown, launch, refresh, restoreDraftIfEmpty, session])

  const sendDraft = useCallback(async (options?: PlatformSendOptions): Promise<boolean> => {
    const current = latest.current
    return sendMessage(current.draft, {
      fromDraft: true,
      reply: current.replyTarget,
      ...(options?.originRect !== undefined ? { originRect: options.originRect } : {}),
      ...(options?.clearOnDispatch ? { clearOnDispatch: true, launchAnimation: true } : {}),
    })
  }, [sendMessage])

  const repeat = useCallback(async (text: string): Promise<boolean> => (
    sendMessage(text, { fromDraft: false, reply: null })
  ), [sendMessage])

  const sendEmote = useCallback(async (
    unique: string,
    emote?: BilibiliEmote,
    options?: Pick<PlatformSendOptions, 'originRect'>,
  ): Promise<boolean> => (
    sendMessage(unique, {
      fromDraft: false,
      reply: null,
      dmType: 1,
      emote,
      ...(options?.originRect !== undefined ? { originRect: options.originRect, launchAnimation: true } : {}),
    })
  ), [sendMessage])

  const canEdit = connected && account?.loggedIn === true && account?.canSend === true
  const draftLength = bilibiliMessageCodePointLength(draft.trim())
  const maxLength = account ? (account.maxLength ?? BILIBILI_MESSAGE_DEFAULT_LIMIT) : undefined
  const draftProblem = useMemo(() => {
    if (!draft.length) return null
    if (/[\x00-\x1f\x7f\ud800-\udfff]/u.test(draft)) return '请输入单行纯文字弹幕'
    if (!draft.trim()) return '请输入弹幕内容'
    const limit = maxLength ?? BILIBILI_MESSAGE_DEFAULT_LIMIT
    if (draftLength > limit) return `弹幕超过当前直播间上限（最多 ${limit} 字）`
    return null
  }, [draft, draftLength, maxLength])

  const repeatProblem = useCallback((text: string): string | null => {
    if (!connected) return '弹幕未连接'
    if (!account) return '正在检查哔哩哔哩账号状态'
    if (!account.loggedIn || !account.canSend) return account.message
    if (pending) return '上一条弹幕正在发送'
    if (remaining > 0) return `发言冷却中（${remaining}s）`
    const limit = account.maxLength ?? BILIBILI_MESSAGE_DEFAULT_LIMIT
    if (bilibiliMessageText(text, limit) === null) {
      return `该弹幕超过当前直播间字数上限（${limit} 字）`
    }
    return null
  }, [account, connected, pending, remaining])

  const canSendText = useCallback((text: string): boolean => repeatProblem(text) === null, [repeatProblem])
  const canSendDraft = canEdit && !pending && remaining === 0 && bilibiliMessageText(draft, maxLength ?? BILIBILI_MESSAGE_DEFAULT_LIMIT) !== null

  const value = useMemo<PlatformComposerState>(() => ({
    room,
    connected,
    account,
    accountFailure,
    draft,
    setDraft,
    restoreDraftIfEmpty,
    replyTarget,
    startReply,
    clearReply,
    pending,
    notice,
    remaining,
    focusRequest,
    requestFocus,
    canEdit,
    maxLength,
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
    room, connected, account, accountFailure, draft, setDraft, restoreDraftIfEmpty, replyTarget, startReply, clearReply,
    pending, notice, remaining, focusRequest, requestFocus, canEdit, maxLength, draftLength, draftProblem, canSendDraft,
    canSendText, repeatProblem, refresh, sendDraft, repeat, sendEmote,
  ])

  return <PlatformComposerContext.Provider value={value}>{children}</PlatformComposerContext.Provider>
}

/** Returns null when rendered outside Studio (e.g. isolated unit tests). */
export function usePlatformComposer(): PlatformComposerState | null {
  return useContext(PlatformComposerContext)
}
