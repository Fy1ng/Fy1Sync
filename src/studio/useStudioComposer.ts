/**
 * The send box's controller.
 *
 * It keeps the account and room guards of the old player's composer:
 * one send in flight, the draft cleared only when that
 * draft was the one sent, the gateway cooldown honoured, everything reset when the account
 * or room changes. What changes is the path out:
 *
 * - Sends go through `sendComposedDouyuMessage`. A typed message is `mode: 'message'`, so the
 *   prefix/suffix apply; a "+1" is `mode: 'repeat'` and goes out verbatim.
 * - Length is checked on the composed text, and against the platform's own limit once a
 *   send has reported it.
 * - After a send the delivery record is followed until its deadline: the gateway accepting a
 *   message and the message appearing in the room are two separate facts, and neither one
 *   is a reason to send again.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useErrorState } from '../ui/ErrorDetails'
import { displayError, errorDetails, type ErrorDetails } from '../core/errorDetails'
import { apiClient } from '../app/apiClient'
import { composeMessage, DEFAULT_MESSAGE_AFFIXES, MessageCompositionError, type MessageAffixes } from '../core/messageComposition'
import type { DanmakuFeaturesSnapshot } from '../../electron/danmakuFeatures'
import type { DeliveryEvidence } from '../../server/danmaku/deliveryTracker'
import type { DouyuAccountsSnapshot, DouyuMessageOutcome, DouyuTasksSnapshot } from '../../server/douyu/types'
import { ROOM_OBSERVED_SEND_MESSAGE, roomEchoConfirmsSend } from '../core/douyuDelivery'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import type { DanmakuLaunchController, ScreenBox } from './danmakuLaunch'

/**
 * `canSend` is main's own check of the send credentials, which is stricter than the website
 * login `loggedIn` reports. Absent (an older main) means unknown, treated as able to try.
 */
type ActiveAccount = { id: string; label: string; uid: string | null; loggedIn: boolean; busy: boolean; canSend: boolean | null; missing: string[] }
type SendMode = 'message' | 'repeat'
type SendOperation = { context: number; draftVersion: number | null }

const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
const DELIVERY_POLL_MS = 1500

/**
 * Why a logged-in account still cannot send, in the viewer's words. The field names are
 * main's fixed list (never values); they are kept so a report can say exactly what is gone.
 */
export function credentialProblem(missing: readonly string[]): string {
  const device = missing.some((name) => ['acf_did', 'dy_did', 'did'].includes(name))
  const parts = [
    missing.includes('acf_uid') ? '用户编号' : null,
    missing.includes('acf_username') ? '用户名' : null,
    device ? '设备标识' : null,
    missing.some((name) => ['acf_auth_wl', 'acf_dmjwt_token', 'acf_ltkid', 'acf_biz', 'acf_stk'].includes(name)) ? '登录凭证' : null,
  ].filter(Boolean)
  return `登录信息不完整${parts.length ? `：${parts.join('、')}` : ''}`
}

export interface DouyuSendOptions {
  originRect?: ScreenBox | null
  clearOnDispatch?: boolean
}

export function useStudioComposer({
  connected,
  room,
  launch,
}: {
  connected: boolean
  room: string | null
  launch?: DanmakuLaunchController | null
}) {
  const [account, setAccount] = useState<ActiveAccount | null>(null)
  const [loading, setLoading] = useState(true)
  const [accountError, setAccountError, accountErrorDetail] = useErrorState('')
  const [configurationError, setConfigurationError, configurationDetail] = useErrorState('')
  const [deliveryError, setDeliveryError, deliveryErrorDetail] = useErrorState('')
  const [draft, setDraftState] = useState('')
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<DouyuMessageOutcome | null>(null)
  const [delivery, setDelivery] = useState<DeliveryEvidence | null>(null)
  const [nextAllowedAt, setNextAllowedAt] = useState<number | null>(null)
  const [serverLimit, setServerLimit] = useState<number | null>(null)
  const [affixes, setAffixes] = useState<MessageAffixes>({ ...DEFAULT_MESSAGE_AFFIXES })
  const [now, setNow] = useState(Date.now)
  const mounted = useRef(false)
  const accountRevision = useRef(0)
  const taskRevision = useRef(0)
  const taskAccount = useRef<string | null | undefined>(undefined)
  const displayedAccount = useRef<ActiveAccount | null>(null)
  const contextVersion = useRef(0)
  const draftRef = useRef('')
  const draftVersion = useRef(0)
  const inFlight = useRef<SendOperation | null>(null)
  const cooldown = useRef<number | null>(null)
  const deliveryWatch = useRef(0)

  const resetContext = useCallback(() => {
    contextVersion.current++
    draftVersion.current++
    deliveryWatch.current++
    draftRef.current = ''
    cooldown.current = null
    setDraftState('')
    setNotice(null)
    setDelivery(null)
    setDeliveryError(null)
    setNextAllowedAt(null)
  }, [])

  const applyAccountsSnapshot = useCallback((snapshot: DouyuAccountsSnapshot) => {
    const selected = snapshot.accounts.find((item) => item.id === snapshot.activeAccountId)
    const current = selected && typeof selected.id === 'string' && typeof selected.label === 'string'
      ? { id: selected.id, label: selected.label,
        uid: selected.login?.loggedIn === true && typeof selected.uid === 'string' && /^[1-9][0-9]{0,19}$/.test(selected.uid) ? selected.uid : null,
        loggedIn: selected.login?.loggedIn === true, busy: selected.busy === true,
        canSend: typeof selected.login?.canSend === 'boolean' ? selected.login.canSend : null,
        missing: Array.isArray(selected.login?.missingCredentialFields)
          ? selected.login.missingCredentialFields.filter((name: unknown): name is string => typeof name === 'string' && /^[A-Za-z_]{1,32}$/.test(name))
          : [] }
      : null
    displayedAccount.current = current
    setAccount(current)
    setAccountError('')
  }, [setAccountError])

  const refreshAccounts = useCallback(async () => {
    if (!mounted.current) return
    const version = ++accountRevision.current
    // Only the first read blocks sending. Later refreshes (focus, task events) re-check the
    // same account in the background; holding Enter hostage to a cookie read for a second or
    // two each time the box is focused made sending look broken.
    if (displayedAccount.current === null) setLoading(true)
    try {
      const result = await apiClient.listDouyuAccounts()
      if (!mounted.current || version !== accountRevision.current) return
      if (!result.ok) {
        displayedAccount.current = null; setAccount(null)
        setAccountError(displayError(result, '无法确认当前账号，请在「设置 > 账号 > 斗鱼」核对'))
        return
      }
      if (!Array.isArray(result.value?.accounts)) throw new Error('Unavailable account snapshot', { cause: { code: 'invalid-account-snapshot' } })
      applyAccountsSnapshot(result.value)
    } catch (caught) {
      if (!mounted.current || version !== accountRevision.current) return
      displayedAccount.current = null
      setAccount(null)
      setAccountError(displayError(caught, '无法确认当前账号，请在「设置 > 账号 > 斗鱼」核对'))
    } finally {
      if (mounted.current && version === accountRevision.current) setLoading(false)
    }
  }, [applyAccountsSnapshot, setAccountError])

  // Accounts, and the active account switching underneath an open draft.
  useEffect(() => {
    mounted.current = true
    let active = true
    let requestedAccounts = false
    const initialTaskVersion = taskRevision.current
    const applyTaskAccount = (snapshot: DouyuTasksSnapshot, refresh: boolean): void => {
      if (!active || !snapshot || (snapshot.activeAccountId !== null && typeof snapshot.activeAccountId !== 'string')) return
      const previous = taskAccount.current
      const next = snapshot.activeAccountId
      taskAccount.current = next
      const changed = (previous !== undefined && previous !== next)
        || (displayedAccount.current !== null && displayedAccount.current.id !== next)
      if (changed) {
        // Invalidate a reply immediately, before the account metadata refresh resolves.
        resetContext()
        displayedAccount.current = null
        setAccount(null)
      }
      if (refresh || changed) { requestedAccounts = true; void refreshAccounts() }
    }
    const unsubscribeAccounts = apiClient.subscribeDouyuAccounts((snapshot) => {
      if (!active || !snapshot || !Array.isArray(snapshot.accounts)) return
      const previous = taskAccount.current
      const next = snapshot.activeAccountId ?? null
      taskAccount.current = next
      const changed = (previous !== undefined && previous !== next)
        || (displayedAccount.current !== null && displayedAccount.current.id !== next)
      if (changed) resetContext()
      accountRevision.current++
      requestedAccounts = true
      applyAccountsSnapshot(snapshot)
      setLoading(false)
    })
    const unsubscribe = apiClient.subscribeDouyuTasks((snapshot) => {
      taskRevision.current++
      applyTaskAccount(snapshot, true)
    })
    const unsubscribeLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (active && (!platforms || platforms.includes('douyu'))) void refreshAccounts()
    })
    if (!requestedAccounts) void refreshAccounts()
    void apiClient.getDouyuTasks().then((result) => {
      if (active && initialTaskVersion === taskRevision.current && result.ok) applyTaskAccount(result.value, false)
    }).catch(() => { /* Account reads stay available without task notifications. */ })
    const refresh = (): void => { void refreshAccounts() }
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      mounted.current = false
      accountRevision.current++
      taskRevision.current++
      contextVersion.current++
      deliveryWatch.current++
      unsubscribeAccounts()
      unsubscribe()
      unsubscribeLogin()
      window.removeEventListener('focus', refresh)
    }
  }, [applyAccountsSnapshot, refreshAccounts, resetContext])

  // Prefix and suffix: subscribe first, then read, and let a newer event win.
  useEffect(() => {
    let live = true
    let evented = false
    const off = apiClient.subscribeFeatures((event) => {
      if (event.topic !== 'danmaku-preferences' || !event.data || typeof event.data !== 'object') return
      const next = (event.data as Partial<DanmakuFeaturesSnapshot>).affixes
      if (next) { evented = true; setAffixes(next); setConfigurationError(null) }
    })
    void apiClient.feature('getDanmakuFeatures', undefined).then((result) => {
      if (!live || evented) return
      if (result.ok) { setAffixes(result.value.affixes); setConfigurationError(null) }
      else setConfigurationError(result)
    }).catch(caught => { if (live && !evented) setConfigurationError(caught) })
    return () => { live = false; off() }
  }, [])

  const hasRoom = connected && !!room && /^[1-9]\d{0,11}$/.test(room)
  const problem = !hasRoom ? '连接斗鱼弹幕后才能发送'
    : loading ? '正在读取当前斗鱼账号…'
      : accountError || (!account?.loggedIn ? '请在斗鱼账号中登录并设为当前账号'
        : account.busy ? '账号正在处理登录操作，请稍后发送'
          : account.canSend === false ? credentialProblem(account.missing) : null)
  const key = JSON.stringify([connected, room, account?.id, account?.loggedIn, account?.busy, account?.canSend])
  const currentContext = useRef({ key, account, room, problem })
  useLayoutEffect(() => {
    // The first account read finishing is not an account switch: a draft typed while it was
    // being read stays. A switch, sign-out or another room still starts over.
    const previous = currentContext.current
    const firstRead = previous.account === null && previous.room === room && account !== null
    if (previous.key !== key && !firstRead) resetContext()
    currentContext.current = { key, account, room, problem }
  }, [key, account, room, problem, resetContext])

  const cooling = nextAllowedAt !== null && nextAllowedAt > now
  useEffect(() => {
    if (!cooling) return
    const timer = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [cooling, nextAllowedAt])

  const setDraft = useCallback((text: string) => {
    draftRef.current = text
    draftVersion.current++
    setDraftState(text)
  }, [])

  const restoreDraftIfEmpty = useCallback((text: string): boolean => {
    if (!text || draftRef.current.length > 0) return false
    draftRef.current = text
    draftVersion.current++
    setDraftState(text)
    return true
  }, [])

  const composed = useCallback((text: string, mode: SendMode): { text: string | null; problem: string | null; detail?: ErrorDetails } => {
    try {
      const value = composeMessage(text, { affixes, mode })
      if (serverLimit !== null && value.length > serverLimit) return { text: value, problem: `超过平台当前允许的 ${serverLimit} 字` }
      return { text: value, problem: null }
    } catch (error) {
      return error instanceof MessageCompositionError ? { text: null, problem: error.message }
        : { text: null, problem: '弹幕内容无效', detail: errorDetails(error) }
    }
  }, [affixes, serverLimit])

  /** Follow one delivery record until it settles or its deadline passes. Never resends. */
  const watchDelivery = useCallback((accountId: string, room: string, id: string, operation: SendOperation, outcome: DouyuMessageOutcome, launchId?: string | null) => {
    const watch = ++deliveryWatch.current
    const poll = async (): Promise<void> => {
      if (!mounted.current || watch !== deliveryWatch.current || operation.context !== contextVersion.current) return
      const result = await apiClient.feature('getDouyuDelivery', { accountId, id }).catch(caught => ({ ok: false as const, ...displayError(caught, '无法读取弹幕发送回执') }))
      if (!mounted.current || watch !== deliveryWatch.current || operation.context !== contextVersion.current) return
      if (!result.ok) { setDeliveryError(result); return }
      if (!result.value) return
      const evidence = result.value
      if (evidence.id !== id || evidence.accountId !== accountId || evidence.room !== room) return
      setDelivery(evidence)
      if (outcome.status !== 'failed' && roomEchoConfirmsSend(evidence)) {
        setNotice(current => current?.deliveryId === id && current.status !== 'failed'
          ? { ...current, status: 'succeeded', message: ROOM_OBSERVED_SEND_MESSAGE, detail: undefined } : current)
        if (operation.draftVersion !== null && operation.draftVersion === draftVersion.current) setDraft('')
        if (launchId) launch?.resolveUncertain(launchId, room)
      }
      const settled = evidence.roomEcho !== 'pending' || evidence.gateway === 'rejected'
      if (!settled && Date.now() < evidence.deadlineAt) window.setTimeout(() => void poll(), DELIVERY_POLL_MS)
    }
    void poll()
  }, [launch, setDraft])

  const send = useCallback(async (text: string, mode: SendMode, fromDraft: boolean, options?: DouyuSendOptions): Promise<boolean> => {
    const current = currentContext.current
    const preview = composed(text, mode)
    if (!mounted.current || inFlight.current || current.problem || !current.account || !current.room
      || (cooldown.current !== null && cooldown.current > Date.now()) || preview.problem || !preview.text) return false
    const clearOnDispatch = Boolean(fromDraft && options?.clearOnDispatch)
    const composedText = preview.text
    if (clearOnDispatch) setDraft('')
    const operation: SendOperation = {
      context: contextVersion.current,
      draftVersion: fromDraft && !clearOnDispatch ? draftVersion.current : null,
    }
    // Synchronous, so two clicks before React paints still dispatch only one IPC.
    inFlight.current = operation
    setPending(true)
    setNotice(null)
    setDelivery(null)
    setDeliveryError(null)
    deliveryWatch.current++
    const accountId = current.account.id
    const launchId = clearOnDispatch
      ? launch?.beginLaunch({
          room: current.room,
          platform: 'douyu',
          text: composedText,
          restoreText: text,
          user: current.account.label || '当前斗鱼账号',
          originRect: options?.originRect ?? null,
        }) ?? null
      : null
    try {
      const response = await apiClient.feature('sendComposedDouyuMessage', { accountId, room: current.room, text, color: 0, mode })
      if (!mounted.current || operation.context !== contextVersion.current) {
        if (launchId) launch?.cancelLaunch(launchId)
        return false
      }
      const value = response.ok ? response.value : { status: 'failed' as const, message: response.message, nextAllowedAt: null, detail: errorDetails(response) }
      if (!value || !['succeeded', 'waiting-user', 'failed'].includes(value.status) || typeof value.message !== 'string') throw new Error('Unknown send result', { cause: { code: 'invalid-send-result' } })
      setNotice(value)
      if (value.messageLimit) setServerLimit(value.messageLimit.effectiveMaximumUnits)
      const deadline = typeof value.nextAllowedAt === 'number' && Number.isFinite(value.nextAllowedAt) && value.nextAllowedAt > Date.now()
        ? value.nextAllowedAt : null
      cooldown.current = deadline
      setNextAllowedAt(deadline)
      setNow(Date.now())
      if (value.deliveryId) watchDelivery(accountId, current.room, value.deliveryId, operation, value, launchId)
      if (value.status === 'succeeded') {
        if (launchId) launch?.confirmLaunch(launchId, { room: current.room, platform: 'douyu', text: composedText })
        if (operation.draftVersion !== null && operation.draftVersion === draftVersion.current) setDraft('')
        return true
      }
      if (value.status === 'failed') {
        if (launchId) {
          launch?.failLaunch({
            launchId,
            room: current.room,
            platform: 'douyu',
            restoreText: text,
            reason: value.message || '发送失败',
            fallbackRestore: () => restoreDraftIfEmpty(text),
          })
        }
        return false
      }
      if (launchId) {
        launch?.settleUncertain(
          {
            launchId,
            room: current.room,
            platform: 'douyu',
            restoreText: text,
            reason: value.message,
          },
          { room: current.room, platform: 'douyu', text: composedText },
        )
      }
      return false
    } catch (caught) {
      if (mounted.current && operation.context === contextVersion.current) {
        setNotice({ status: 'waiting-user', message: UNCERTAIN, nextAllowedAt: null, detail: errorDetails(caught) })
        if (launchId) {
          launch?.settleUncertain(
            {
              launchId,
              room: current.room,
              platform: 'douyu',
              restoreText: text,
              reason: UNCERTAIN,
            },
            { room: current.room, platform: 'douyu', text: composedText },
          )
        }
      } else if (launchId) {
        launch?.cancelLaunch(launchId)
      }
      return false
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null
        if (mounted.current) setPending(false)
      }
    }
  }, [composed, launch, restoreDraftIfEmpty, setDraft, watchDelivery])

  const remaining = nextAllowedAt === null ? 0 : Math.max(0, Math.ceil((nextAllowedAt - now) / 1000))
  const blockedReason = problem || (pending ? '正在处理上一条发送…' : remaining > 0 ? `请在 ${remaining} 秒后发送` : null)
  const draftComposition = composed(draft, 'message')
  const blockedDetail = !hasRoom || !problem || loading || pending ? null : accountError ? accountErrorDetail
    : account?.loggedIn && !account.busy && account.canSend === false && account.missing?.length
      ? { code: 'missing-credentials', message: problem, missingCredentialFields: account.missing } : null
  return {
    account, room, draft, setDraft, restoreDraftIfEmpty, pending, notice, delivery, remaining, blockedReason, refreshAccounts, affixes,
    blockedDetail, configurationError, configurationDetail, deliveryError, deliveryErrorDetail,
    // Initial identity/room resolution resets the context. Do not accept typing before
    // that boundary; ordinary same-account refreshes keep the editor live.
    canEdit: connected && !!room && /^[1-9]\d{0,11}$/.test(room) && account?.loggedIn === true && !account.busy && account.canSend !== false,
    /** Logged in on the website, but missing what the danmaku gateway needs: a relogin fixes it. */
    needsRelogin: account?.loggedIn === true && account.canSend === false,
    draftProblem: draftComposition.problem,
    draftErrorDetail: draftComposition.detail,
    /** Length of what will actually be sent, prefix and suffix included. */
    composedLength: draftComposition.text?.length ?? draft.length,
    lengthLimit: serverLimit ?? 500,
    canSendText: (text: string) => !blockedReason && !composed(text, 'repeat').problem,
    repeatProblem: (text: string) => blockedReason || composed(text, 'repeat').problem,
    repeatErrorDetail: (text: string) => blockedDetail ?? composed(text, 'repeat').detail ?? null,
    sendDraft: (options?: DouyuSendOptions) => send(draftRef.current, 'message', true, options),
    repeat: (text: string) => send(text, 'repeat', false),
  }
}

export type StudioComposer = ReturnType<typeof useStudioComposer>

/** One line for the delivery record under the send box, or null when there is none. */
export function deliveryText(evidence: DeliveryEvidence | null): string | null {
  if (!evidence) return null
  if (roomEchoConfirmsSend(evidence)) return ROOM_OBSERVED_SEND_MESSAGE
  const gateway = { pending: '等待平台接收', accepted: '平台已接收', rejected: '平台未接收', unknown: '未能确认平台是否接收' }[evidence.gateway] ?? '未能确认发送结果'
  const echo = { pending: '等待房间确认', observed: '已在房间中显示', 'not-observed': '未能确认，请核对后再发' }[evidence.roomEcho] ?? '未能确认'
  return `${gateway} · ${echo}`
}
