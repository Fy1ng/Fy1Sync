/** Studio-level state for non-Douyu platform danmaku sending, +1 repeat and native reply. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import {
  BILIBILI_MESSAGE_DEFAULT_LIMIT,
  bilibiliEmoteUnique,
  bilibiliMessageCodePointLength,
  bilibiliMessageText,
  type BilibiliReplyTarget,
  type PlatformMessageOutcome,
  type PlatformSendState,
} from '../core/bilibiliMessage'
import type { BilibiliEmote } from '../core/bilibiliMetadata'
import { displayError, type ErrorDetails } from '../core/errorDetails'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { useDanmakuLaunch, type ScreenBox } from './danmakuLaunch'
import { isBilibiliSendRoom } from './platformChatSupport'

export interface PlatformSendOptions {
  originRect?: ScreenBox | null
  clearOnDispatch?: boolean
}

type AccountState = PlatformSendState & { detail?: ErrorDetails }
type MessageNotice = PlatformMessageOutcome & { detail?: ErrorDetails }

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
  const [pending, setPending] = useState(() => session.isPlatformSendPending('bilibili'))
  const [cooldownUntil, setCooldownUntil] = useState(() => session.bilibiliNextAllowedAt ?? 0)
  const [remaining, setRemaining] = useState(() => {
    const initial = session.bilibiliNextAllowedAt ?? 0
    return initial > Date.now() ? readCooldownSeconds(initial) : 0
  })
  const [focusRequest, setFocusRequest] = useState(0)

  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const replyVersion = useRef(0)
  const deadline = useRef(session.bilibiliNextAllowedAt ?? 0)
  const refreshing = useRef(false)
  const lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)

  const latest = useRef({ room, connected, account, draft, replyTarget })
  latest.current = { room, connected, account, draft, replyTarget }

  const mergeCooldown = useCallback((nextAllowedAt: number | null | undefined) => {
    const synced = session.syncBilibiliCooldown(nextAllowedAt)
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

  const setDraft = useCallback((value: string) => {
    latest.current.draft = value
    version.current++
    setDraftState(value)
  }, [])

  const restoreDraftIfEmpty = useCallback((value: string, reply?: BilibiliReplyTarget | null): boolean => {
    // Do not merge an old draft onto a newer active reply target (would misdirect the reply to a different user).
    if (!value || latest.current.draft.length > 0 || latest.current.replyTarget !== null) return false
    version.current++
    latest.current.draft = value
    setDraftState(value)
    if (reply) {
      replyVersion.current++
      latest.current.replyTarget = reply
      setReplyTarget(reply)
    }
    return true
  }, [])

  const requestFocus = useCallback(() => {
    setFocusRequest(count => count + 1)
  }, [])

  const startReply = useCallback((target: BilibiliReplyTarget) => {
    latest.current.replyTarget = target
    replyVersion.current++
    setReplyTarget(target)
    setFocusRequest(count => count + 1)
  }, [])

  const clearReply = useCallback(() => {
    latest.current.replyTarget = null
    replyVersion.current++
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
      replyVersion.current++
      latest.current.draft = ''
      latest.current.replyTarget = null
      setDraftState('')
      setReplyTarget(null)
      session.invalidateBilibiliAccountSession()
      launch?.clearContext('bilibili')
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [launch, session])

  useEffect(() => {
    mounted.current = true
    setPending(session.isPlatformSendPending('bilibili'))
    mergeCooldown(session.bilibiliNextAllowedAt)
    const releasePending = session.subscribePlatformSendPending((platform) => {
      if (platform === 'bilibili' && mounted.current) setPending(session.isPlatformSendPending('bilibili'))
    })
    const releaseCooldown = session.subscribeBilibiliCooldown((nextAllowedAt) => {
      if (!mounted.current) return
      if (nextAllowedAt === null) {
        deadline.current = 0
        setCooldownUntil(0)
        setRemaining(0)
      } else {
        mergeCooldown(nextAllowedAt)
      }
    })
    return () => {
      mounted.current = false
      reading.current++
      context.current++
      releasePending()
      releaseCooldown()
    }
  }, [mergeCooldown, session])

  useEffect(() => {
    session.setBilibiliSelfAccount(
      room,
      account?.loggedIn ? account.uid ?? null : null,
      pending,
    )
  }, [session, room, account, pending, danmaku.roomGeneration])

  const previousConnected = useRef(connected)

  useEffect(() => {
    context.current++
    version.current++
    replyVersion.current++
    latest.current.replyTarget = null
    setReplyTarget(null)
    mergeCooldown(session.bilibiliNextAllowedAt)
    if (!room) {
      reading.current++
      setAccount(null)
      setAccountFailure(null)
      latest.current.draft = ''
      setDraftState('')
      return
    }
    void refresh(true)
    const onFocus = () => { void refresh() }
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('bilibili')) {
        context.current++
        void refresh(true)
      }
    })
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      releaseLogin()
    }
  }, [room, refresh, mergeCooldown, session])

  useEffect(() => {
    const wasConnected = previousConnected.current
    previousConnected.current = connected
    if (!wasConnected && connected && room) void refresh(false)
  }, [connected, room, refresh])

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
    const activeDeadline = Math.max(deadline.current, session.bilibiliNextAllowedAt ?? 0)
    if (!mounted.current || session.isPlatformSendPending('bilibili') || !current.room || !current.connected
      || !current.account?.canSend || !current.account.uid || !text || Date.now() < activeDeadline) {
      return false
    }

    const opContext = context.current
    const rawDraft = current.draft
    const savedReply = !isEmote && options.fromDraft ? (options.reply ?? null) : null
    let postClearDraftVersion: number | null = null
    let postClearReplyVersion: number | null = null
    if (options.fromDraft) {
      version.current++
      postClearDraftVersion = version.current
      latest.current.draft = ''
      setDraftState('')
      if (options.reply) {
        replyVersion.current++
        postClearReplyVersion = replyVersion.current
        latest.current.replyTarget = null
        setReplyTarget(null)
      }
    }
    const restoreOnFailure = () => {
      if (!options.fromDraft || !mounted.current || context.current !== opContext) return
      if (postClearDraftVersion !== null && version.current === postClearDraftVersion && latest.current.draft === '') {
        version.current++
        latest.current.draft = rawDraft
        setDraftState(rawDraft)
      }
      if (savedReply && postClearReplyVersion !== null && replyVersion.current === postClearReplyVersion && latest.current.replyTarget === null) {
        replyVersion.current++
        latest.current.replyTarget = savedReply
        setReplyTarget(savedReply)
      }
    }

    const reply = savedReply ? { mid: savedReply.mid, dmid: savedReply.dmid } : undefined
    const displayText = isEmote ? (options.emote?.text ?? text) : text
    const activeRoom = current.room
    const nickname = current.account.nickname || '当前哔哩哔哩账号'
    let launchId: string | null = null

    return session.submitBilibiliSend({
      room: activeRoom,
      expectedUid: current.account.uid,
      nickname: current.account.nickname,
      text,
      displayText,
      ...(isEmote ? { dmType: 1 as const, emote: options.emote } : {}),
      ...(reply ? { reply } : {}),
      onOptimisticCreated: options.launchAnimation && launch
        ? (localId) => {
            launchId = launch.beginLaunch({
              room: activeRoom,
              platform: 'bilibili',
              text: displayText,
              restoreText: isEmote ? null : textInput,
              user: nickname,
              originRect: options.originRect ?? null,
              boundMessageId: localId,
              ...(isEmote && options.emote ? { emotes: [options.emote], emoteKind: 'image' as const } : {}),
              replyTarget: savedReply,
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
            platform: 'bilibili',
            restoreText: isEmote ? null : textInput,
            replyTarget: savedReply,
            reason: message || '发送失败',
            fallbackRestore: isEmote ? undefined : () => mounted.current && context.current === opContext && restoreDraftIfEmpty(textInput, savedReply),
          })
          return
        }
        launch?.settleUncertain({
          launchId,
          room: activeRoom,
          platform: 'bilibili',
          restoreText: isEmote ? null : textInput,
          replyTarget: savedReply,
          reason: message,
        })
      },
      onRejected: () => {
        if (!launchId) restoreOnFailure()
      },
      onRefreshAccount: () => { if (mounted.current) void refresh(true) },
    })
  }, [launch, refresh, restoreDraftIfEmpty, session])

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
    notice: null,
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
    pending, remaining, focusRequest, requestFocus, canEdit, maxLength, draftLength, draftProblem, canSendDraft,
    canSendText, repeatProblem, refresh, sendDraft, repeat, sendEmote,
  ])

  return <PlatformComposerContext.Provider value={value}>{children}</PlatformComposerContext.Provider>
}

/** Returns null when rendered outside Studio (e.g. isolated unit tests). */
export function usePlatformComposer(): PlatformComposerState | null {
  return useContext(PlatformComposerContext)
}
