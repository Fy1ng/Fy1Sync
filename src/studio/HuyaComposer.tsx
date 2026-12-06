import { useCallback, useEffect, useRef, useState } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { errorDetails, displayError, type ErrorDetails } from '../core/errorDetails'
import { apiClient } from '../app/apiClient'
import { useOptionalSession } from '../app/SessionContext'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { HUYA_MESSAGE_LIMIT, huyaMessageText, type HuyaMessageOutcome, type HuyaSendState } from '../core/huyaMessage'
import { BrowserImportButton } from './login/BrowserLoginImport'

type AccountState = HuyaSendState & { detail?: ErrorDetails }
type MessageNotice = HuyaMessageOutcome & { detail?: ErrorDetails }

function readCooldownSeconds(until: number): number {
  return until > Date.now() ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
}

/** Independent of Douyu accounts, affixes, automation and write preferences. */
export function HuyaComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const session = useOptionalSession()
  const initialCooldown = session?.huyaNextAllowedAt ?? 0
  const [account, setAccount] = useState<AccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<MessageNotice | null>(() => session?.getHuyaRoomNotice(room) ?? null)
  const [cooldownUntil, setCooldownUntil] = useState(initialCooldown)
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(initialCooldown))
  const mounted = useRef(false)
  const reading = useRef(0)
  const context = useRef(0)
  const version = useRef(0)
  const inFlight = useRef(false)
  const composing = useRef(false)
  const deadline = useRef(initialCooldown)
  const accountEpochRef = useRef(session?.huyaAccountEpoch ?? 0)
  const refreshing = useRef(false)
  const lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)
  const previousConnected = useRef(connected)
  const latest = useRef({ account, room, connected, draft })
  latest.current = { account, room, connected, draft }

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
    if (!force && (refreshing.current || lastAutomaticRead.current !== null && Date.now() - lastAutomaticRead.current < 2_500)) return
    const revision = ++reading.current
    refreshing.current = true
    lastAutomaticRead.current = Date.now()
    const result = await apiClient.getHuyaSendState(force).catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取虎牙账号状态，请刷新后重试') }))
    if (revision === reading.current) refreshing.current = false
    if (!mounted.current || revision !== reading.current) return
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
        setDraft('')
        session?.setHuyaRoomNotice(latest.current.room, null)
        setNotice(null)
      }
      if (uid !== null) identity.current = uid
      setAccount(value)
      setAccountFailure(value.detail ?? null)
      return
    }
    const fallbackEpoch = Math.max(1, accountEpochRef.current)
    const next: AccountState = {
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
      if (mounted.current) setNotice(session.getHuyaRoomNotice(latest.current.room))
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
          setDraft('')
          session?.setHuyaRoomNotice(latest.current.room, null)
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
      mounted.current = false
      reading.current++
      context.current++
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
      releaseSessionEpoch?.()
      releaseSessionCooldown?.()
      releaseSessionNotice?.()
      releaseFeatureEpoch?.()
      releaseLogin()
      releaseEmbedded()
    }
  }, [mergeCooldown, refresh, session])

  useEffect(() => {
    context.current++
    version.current++
    setNotice(session?.getHuyaRoomNotice(room) ?? null)
    // Preserve authoritative global cooldown across room changes and drawer remounts.
    mergeCooldown(session?.huyaNextAllowedAt)
  }, [room, mergeCooldown, session])

  useEffect(() => {
    const wasConnected = previousConnected.current
    previousConnected.current = connected
    if (!wasConnected && connected) void refresh(false)
  }, [connected, refresh])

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

  const send = async () => {
    const current = latest.current
    const text = huyaMessageText(current.draft)
    const expectedEpoch = current.account?.accountEpoch
    const activeDeadline = Math.max(deadline.current, session?.huyaNextAllowedAt ?? 0)
    if (!mounted.current || inFlight.current || !current.connected || !current.account?.canSend || !current.account.uid
      || typeof expectedEpoch !== 'number' || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1
      || !text || Date.now() < activeDeadline) return
    inFlight.current = true
    setPending(true)
    session?.setHuyaRoomNotice(current.room, null)
    setNotice(null)
    const operation = context.current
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
        if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
        // Persist post-dispatch anti-duplicate warning ONLY when the originating room subscription & account session are still current.
        if (value.status === 'waiting-user') {
          const acceptedBySession = session ? session.setHuyaRoomNotice(current.room, value, noticeGuard) : sameRoom
          if (sameRoom && acceptedBySession) setNotice(value)
        }
        return
      }
      if (value.status === 'accepted') {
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
        if (version.current === draftVersion) {
          version.current++
          setDraft('')
        }
      } else {
        if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
        const acceptedBySession = value.status === 'waiting-user'
          ? (session ? session.setHuyaRoomNotice(current.room, value, noticeGuard) : true)
          : true
        if (acceptedBySession) setNotice(value)
        void refresh(true)
      }
    } catch (caught) {
      if (optimisticId) session?.retractHuyaOptimisticSend(optimisticId)
      const sharedDeadline = Math.max(deadline.current, session?.huyaNextAllowedAt ?? 0)
      const uncertainNotice: MessageNotice = {
        status: 'waiting-user',
        message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
        nextAllowedAt: sharedDeadline > Date.now() ? sharedDeadline : null,
        accountEpoch: expectedEpoch,
        detail: errorDetails(caught),
      }
      const sameRoom = mounted.current && latest.current.room === current.room
      const acceptedBySession = session ? session.setHuyaRoomNotice(current.room, uncertainNotice, noticeGuard) : sameRoom
      if (sameRoom && acceptedBySession) {
        setNotice(uncertainNotice)
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }

  const editable = connected && account?.loggedIn === true && account?.canSend === true
  const normalizedLength = draft.trim().length
  const invalid = draft.length > 0 && !huyaMessageText(draft)
  const blocked = !editable || pending || !huyaMessageText(draft) || remaining > 0
  const needsReloginCookie = account?.detail?.code === 'huya-send-cookie-unavailable'

  return (
    <form
      className="say"
      aria-label="虎牙弹幕发送"
      onKeyDown={event => {
        // Never allow a held Enter/Space key repeat to re-submit a preserved draft after waiting-user.
        if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
          event.preventDefault()
        }
      }}
      onSubmit={event => { event.preventDefault(); if (!composing.current) void send() }}
    >
      <textarea
        rows={1}
        aria-label="虎牙弹幕内容"
        value={draft}
        disabled={!editable}
        spellCheck={false}
        placeholder="弹幕内容"
        onFocus={() => { void refresh(false) }}
        onChange={event => { version.current++; setDraft(event.target.value) }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key !== 'Enter') return
          if (event.repeat) { event.preventDefault(); return }
          if (event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          void send()
        }}
      />
      <button type="submit" className="say-send" disabled={blocked}>发送</button>
      <p className="say-meta">
        {account?.loggedIn && <span>{account.canSend ? `以 ${account.nickname || '当前虎牙账号'} 发送` : `当前虎牙账号：${account.nickname || '已验证'}`}</span>}
        {needsReloginCookie && <>
          <button type="button" className="link-btn" onClick={onLogin}>重新登录虎牙</button>
          <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
        </>}
        {account && !needsReloginCookie && !account.loggedIn && account.loginState !== 'unavailable' && account.loginState !== 'authenticating' && <>
          <button type="button" className="link-btn" onClick={onLogin}>{account.loginState === 'expired' ? '重新登录虎牙' : '登录虎牙'}</button>
          <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
        </>}
        <button type="button" className="link-btn" onClick={() => { void refresh(true) }}>刷新账号</button>
        <span className="num">{normalizedLength}/{HUYA_MESSAGE_LIMIT}</span>
        {remaining > 0 && <span className="num">{remaining}s</span>}
      </p>
      {invalid && <p className="say-note is-warn">请输入不超过 {HUYA_MESSAGE_LIMIT} 字的单行弹幕</p>}
      {!editable && (
        <p className="say-note">
          {!connected ? '弹幕未连接' : account && account.loginState !== 'authenticating'
            ? <ErrorText error={accountFailure ?? account.message} message={account.message} /> : '正在检查账号'}
        </p>
      )}
      {notice && notice.message && (
        <p className="say-note" data-state={notice.status} role="status">
          {notice.status === 'accepted'
            ? notice.message
            : <ErrorText error={notice.detail ?? notice.diagnostic ?? notice.message} message={notice.message} />}
        </p>
      )}
    </form>
  )
}
