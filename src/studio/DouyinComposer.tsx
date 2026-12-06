import { useCallback, useEffect, useRef, useState } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { errorDetails, displayError, type ErrorDetails } from '../core/errorDetails'
import { apiClient } from '../app/apiClient'
import { useOptionalSession } from '../app/SessionContext'
import { DOUYIN_LOGIN_CHANGED_EVENT, DOUYIN_MESSAGE_LIMIT, douyinMessageText, type DouyinSendState } from '../core/douyinMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { BrowserImportButton } from './login/BrowserLoginImport'

type AccountState = DouyinSendState & { detail?: ErrorDetails }

function readCooldownSeconds(until: number): number {
  return until > Date.now() ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
}

/** Independent of Douyu accounts, affixes, automation and write preferences. */
export function DouyinComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const session = useOptionalSession()
  const initialCooldown = session?.douyinNextAllowedAt ?? 0
  const [account, setAccount] = useState<AccountState | null>(null)
  const [accountFailure, setAccountFailure] = useState<unknown>(null)
  const [draft, setDraft] = useState('')
  const [localPending, setLocalPending] = useState(false)
  const [sessionPending, setSessionPending] = useState(() => session?.isPlatformSendPending('douyin') ?? false)
  const [cooldownUntil, setCooldownUntil] = useState(initialCooldown)
  const [remaining, setRemaining] = useState(() => readCooldownSeconds(initialCooldown))
  const mounted = useRef(false), reading = useRef(0), context = useRef(0), version = useRef(0)
  const inFlight = useRef(false), composing = useRef(false), deadline = useRef(initialCooldown)
  const refreshing = useRef(false), lastAutomaticRead = useRef<number | null>(null)
  const identity = useRef<string | null>(null)
  const previousConnected = useRef(connected)
  const latest = useRef({ account, room, connected, draft })
  latest.current = { account, room, connected, draft }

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
    if (!force && (refreshing.current || lastAutomaticRead.current !== null && Date.now() - lastAutomaticRead.current < 2_500)) return
    const revision = ++reading.current
    refreshing.current = true
    lastAutomaticRead.current = Date.now()
    const result = await apiClient.getDouyinSendState(force).catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取抖音账号状态，请刷新后重试') }))
    if (revision === reading.current) refreshing.current = false
    if (!mounted.current || revision !== reading.current) return
    const next: AccountState = result.ok ? result.value : { loggedIn: false, canSend: false, loginState: 'unavailable', message: '无法读取抖音账号状态，请刷新后重试' }
    const uid = next.loggedIn ? next.uid ?? null : null
    const signedOut = next.loginState === 'signed-out' || !next.loginState && !next.loggedIn
    // A failed read is not an account transition. Preserve its draft until
    // a different verified identity or an explicit local logout establishes a change.
    if (identity.current !== null && (uid !== null && identity.current !== uid || signedOut)) {
      context.current++; version.current++; latest.current.draft = ''; setDraft('')
      session?.clearDouyinSelfHistory()
    }
    if (uid !== null || signedOut) identity.current = uid
    setAccount(next)
    setAccountFailure(result.ok ? next.detail ?? null : result)
  }, [session])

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
    void refresh(true)
    const focus = () => { void refresh() }
    const changed = () => { context.current++; void refresh(true) }
    window.addEventListener('focus', focus)
    window.addEventListener(DOUYIN_LOGIN_CHANGED_EVENT, changed)
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('douyin')) changed()
    })
    return () => {
      mounted.current = false
      reading.current++
      context.current++
      window.removeEventListener('focus', focus)
      window.removeEventListener(DOUYIN_LOGIN_CHANGED_EVENT, changed)
      releaseLogin()
      releasePending?.()
      releaseCooldown?.()
    }
  }, [mergeCooldown, refresh, session])

  useEffect(() => {
    context.current++; version.current++
    // Preserve global cooldown across room changes and drawer remounts.
    mergeCooldown(session?.douyinNextAllowedAt)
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
    const current = latest.current, text = douyinMessageText(current.draft)
    const activeDeadline = Math.max(deadline.current, session?.douyinNextAllowedAt ?? 0)
    if (!mounted.current || inFlight.current || session?.isPlatformSendPending('douyin')
      || !current.connected || !current.account?.canSend || !current.account.uid || !text || Date.now() < activeDeadline) return

    const operation = context.current
    const rawDraft = current.draft
    version.current++
    const postClearVersion = version.current
    latest.current.draft = ''
    setDraft('')
    const restoreDraftIfUnchanged = () => {
      if (!mounted.current || context.current !== operation) return
      if (version.current === postClearVersion && latest.current.draft === '') {
        version.current++
        latest.current.draft = rawDraft
        setDraft(rawDraft)
      }
    }

    if (session) {
      await session.submitDouyinSend({
        room: current.room,
        expectedUid: current.account.uid,
        nickname: current.account.nickname,
        text,
        onRejected: restoreDraftIfUnchanged,
        onRefreshAccount: () => { if (mounted.current) void refresh(true) },
      })
      return
    }

    inFlight.current = true
    setLocalPending(true)
    try {
      const result = await apiClient.sendDouyinMessage({ room: current.room, expectedUid: current.account.uid, text })
      if (!mounted.current || context.current !== operation || latest.current.room !== current.room) return
      const value = result.ok ? result.value : { status: 'waiting-user' as const, message: result.message, nextAllowedAt: null, detail: errorDetails(result) }
      if (!value || !['accepted', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') {
        throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      }
      mergeCooldown(value.nextAllowedAt)
      if (value.status !== 'accepted') {
        restoreDraftIfUnchanged()
        void refresh(true)
      }
    } catch {
      restoreDraftIfUnchanged()
    } finally {
      inFlight.current = false
      if (mounted.current) setLocalPending(false)
    }
  }

  const pending = localPending || sessionPending
  const editable = connected && account?.loggedIn === true && account?.canSend === true
  const invalid = draft.length > 0 && !douyinMessageText(draft)
  const blocked = !editable || pending || !douyinMessageText(draft) || remaining > 0
  const signingUnavailable = account?.detail?.code === 'douyin-http-signing-unavailable'
  const needsSigningLogin = account?.detail?.code === 'douyin-signing-material-missing'
  return <form
    className="say"
    aria-label="抖音弹幕发送"
    onKeyDown={event => {
      if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
        event.preventDefault()
      }
    }}
    onSubmit={event => { event.preventDefault(); if (!composing.current) void send() }}
  >
    <textarea rows={1} aria-label="抖音弹幕内容" value={draft} disabled={!editable} spellCheck={false}
      placeholder="弹幕内容"
      onFocus={() => { void refresh() }}
      onChange={event => { version.current++; latest.current.draft = event.target.value; setDraft(event.target.value) }}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
      onKeyDown={event => {
        if (event.key !== 'Enter') return
        if (event.repeat) { event.preventDefault(); return }
        if (event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault(); void send()
      }} />
    <button
      type="submit"
      className="say-send"
      disabled={blocked}
      title={remaining > 0 ? `发言冷却中，请在 ${remaining} 秒后发送` : undefined}
    >
      {remaining > 0 ? `${remaining}s` : '发送'}
    </button>
    <p className="say-meta">
      {account?.loggedIn && <span>{account.canSend ? `以 ${account.nickname || '当前抖音账号'} 发送` : `当前抖音账号：${account.nickname || '已验证'}`}</span>}
      {signingUnavailable && <button type="button" className="link-btn" onClick={onLogin}>抖音账号设置</button>}
      {needsSigningLogin && <button type="button" className="link-btn" onClick={onLogin}>重新登录抖音</button>}
      {account && !signingUnavailable && !needsSigningLogin && !account.loggedIn && account.loginState !== 'unavailable' && account.loginState !== 'authenticating' && <>
        <button type="button" className="link-btn" onClick={onLogin}>{account?.loggedIn || account?.loginState === 'expired' ? '重新登录抖音' : '登录抖音'}</button>
        <BrowserImportButton platform="douyin" className="link-btn" hideWhenUnavailable />
      </>}
      <button type="button" className="link-btn" onClick={() => { void refresh(true) }}>刷新账号</button>
      <span className="num">{draft.length}/{DOUYIN_MESSAGE_LIMIT}</span>
    </p>
    {invalid && <p className="say-note is-warn">请输入不超过 {DOUYIN_MESSAGE_LIMIT} 字的单行弹幕</p>}
    {!editable && <p className="say-note">{!connected ? '弹幕未连接' : account && account.loginState !== 'authenticating'
      ? <ErrorText error={accountFailure ?? account.message} message={account.message} /> : '正在检查账号'}</p>}
  </form>
}
