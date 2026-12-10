/**
 * The send box and the danmaku actions against a stubbed bridge: which send mode each path
 * uses, what the delivery line says, and that muting needs the platform's permission and the
 * viewer's confirmation before anything is submitted.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { ComposerProvider, useComposer } from './composer'
import { DOUYU_MUTE_MINUTES } from '../../server/douyu/moderation'
import { DanmakuActionsProvider, MUTE_MINUTES, useDanmakuActions } from './danmakuActions'
import { credentialProblem, deliveryText } from './useStudioComposer'
import { apiClient } from '../app/apiClient'
import { loadRememberedDanmakuColor, saveRememberedDanmakuColor } from '../core/danmakuColor'

type Handler = (args: unknown) => unknown
let handlers: Record<string, Handler>
let calls: Array<{ method: string; args: unknown }>
const sessions: Session[] = []

const ACCOUNTS = {
  activeAccountId: 'default',
  accounts: [{ id: 'default', label: '主号', active: true, busy: false, login: { loggedIn: true } }],
}

beforeEach(() => {
  calls = []
  handlers = {
    listDouyuAccounts: () => ACCOUNTS,
    getDouyuTasks: () => ({ activeAccountId: 'default', tasks: [] }),
    getDanmakuFeatures: () => ({ preferences: {}, affixes: { enabled: true, prefix: '【', suffix: '】' }, favoriteCount: 0 }),
    sendComposedDouyuMessage: () => ({ status: 'succeeded', message: '已发送', nextAllowedAt: null, deliveryId: 'd1' }),
    getDouyuDelivery: () => ({ id: 'd1', accountId: 'default', room: '288016', sentAt: 0, deadlineAt: Date.now() + 60_000,
      gateway: 'accepted', roomEcho: 'observed', observedAt: 1, messageId: null }),
  }
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string, args: unknown) => {
      calls.push({ method, args })
      const handler = handlers[method]
      return handler ? { ok: true, value: handler(args) } : { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: (room: string, listener: (event: { event: string; data: unknown }) => void) => {
      queueMicrotask(() => listener({ event: 'state', data: { room, state: 'connected' } }))
      return () => {}
    },
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: () => () => {},
  } as unknown as StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function connectedSession(): Promise<Session> {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  session.connectDanmaku('288016')
  await act(async () => { await Promise.resolve() })
  return session
}

function Probe(): React.ReactNode {
  const composer = useComposer()
  const actions = useDanmakuActions()
  return (
    <>
      <span data-testid="state">{composer.canEdit ? 'ready' : 'not-ready'}</span>
      <span data-testid="blocked">{composer.blockedReason ?? ''}</span>
      <span data-testid="relogin">{composer.needsRelogin ? 'relogin' : ''}</span>
      <span data-testid="delivery">{deliveryText(composer.delivery) ?? ''}</span>
      <span data-testid="draft">{composer.draft}</span>
      <span data-testid="notice" data-state={composer.notice?.status ?? ''}>{composer.notice?.message ?? ''}</span>
      <span data-testid="notice-fields">{JSON.stringify(composer.notice?.detail ?? null)}</span>
      <span data-testid="draft-problem">{composer.draftProblem}</span>
      <span data-testid="draft-fields">{JSON.stringify(composer.draftErrorDetail ?? null)}</span>
      <span data-testid="gateway">{composer.delivery?.gateway ?? ''}</span>
      <button type="button" onClick={() => composer.setDraft('你好')}>draft</button>
      <button type="button" onClick={() => composer.setDraft('新的草稿')}>draft-new</button>
      <button type="button" onClick={() => composer.setDraft('测试\u0000')}>draft-invalid</button>
      <button type="button" onClick={() => void composer.sendDraft()}>send</button>
      <button type="button" onClick={() => void composer.repeat('原文')}>repeat</button>
      <button type="button" onClick={() => composer.reply('观众甲', '这波太帅了')}>reply-first</button>
      <button type="button" onClick={() => composer.reply('观众乙', '确实')}>reply-second</button>
      <button type="button" onClick={() => composer.reply('观众甲', '坏\n内容')}>reply-invalid</button>
      <button type="button" onClick={() => actions.mute({ id: 'm', text: '刷屏', user: '某观众', color: '', scheduleTime: 0, receivedAt: 0, room: '288016', sender: { uid: '42' } })}>mute</button>
    </>
  )
}

function renderProbe(session: Session): void {
  render(
    <SessionProvider session={session}>
      <ComposerProvider>
        <DanmakuActionsProvider onOpenRecords={() => {}}>
          <Probe />
        </DanmakuActionsProvider>
      </ComposerProvider>
    </SessionProvider>,
  )
}

describe('the studio send box', () => {
  it('routes failed IPC responses to top-right Session notices with redacted details, restores draft, and reports local validation without diagnostics', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (method: string, args: unknown) => method === 'sendComposedDouyuMessage'
      ? { ok: false, code: 'DOUYU_SEND_503', message: '测试发送失败', detail: { code: 'ETIMEDOUT', status: 503, token: 'private-token' } }
      : original(method as never, args as never)) as StreamSyncerBridge['invoke'])
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByRole('button', { name: 'draft-invalid' }))
    expect(screen.getByTestId('draft-problem')).toHaveTextContent('弹幕含不支持的字符，请改为单行文字')
    expect(screen.getByTestId('draft-fields')).toHaveTextContent('null')
    fireEvent.click(screen.getByRole('button', { name: 'draft' }))
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    // Draft clears immediately and optimistic composed message appears at 0ms.
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '测试发送失败')).toBe(true))
    const notice = session.snapshot.notices.find(n => n.text === '测试发送失败')!
    expect(notice.detail).toMatchObject({ code: 'DOUYU_SEND_503', detail: { code: 'ETIMEDOUT', status: 503, token: '[redacted]' } })
    expect(JSON.stringify(notice.detail)).not.toContain('你好')
    // Failed send retracts optimistic message and restores raw draft.
    expect(session.chatHistory()).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  const uncertain = () => ({
    status: 'waiting-user',
    message: '发送结果无法确认, 请在官方房间核对.',
    nextAllowedAt: null,
    deliveryId: 'd1',
    gatewayAccepted: false,
    detail: { awaitingRoomEcho: true, reason: 'socket-closed' },
  })
  const echo = (roomEcho: 'pending' | 'observed' | 'not-observed' = 'observed') => ({ id: 'd1', accountId: 'default', room: '288016', sentAt: 0,
    deadlineAt: Date.now() + 60_000, gateway: 'unknown', roomEcho, observedAt: roomEcho === 'observed' ? 1 : null, messageId: null })
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
  const holdFirstDelivery = () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const invoke = vi.mocked(window.streamSyncer!.invoke) as unknown as {
      getMockImplementation(): (method: string, args: unknown) => Promise<unknown>
      mockImplementation(next: (method: string, args: unknown) => Promise<unknown>): void
    }
    const original = invoke.getMockImplementation()
    let intercepted = false
    invoke.mockImplementation(async (method, args) => {
      if (method === 'getDouyuDelivery' && !intercepted) {
        intercepted = true
        calls.push({ method, args })
        await held
        return { ok: true, value: echo() }
      }
      return original(method, args)
    })
    return release
  }

  it('silently confirms an awaiting-room-echo send when DeliveryTracker observes the room echo without flashing waiting-user', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => echo()
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    // Optimistic composed text with affixes appears immediately and draft clears immediately.
    expect(screen.getByTestId('draft').textContent).toBe('')
    expect(session.chatHistory()).toMatchObject([{ text: '【你好】', selfSent: true }])
    await waitFor(() => expect(session.chatHistory()[0]?.optimistic).toBeUndefined())
    expect(session.chatCount()).toBe(1)
    expect(session.snapshot.notices).toHaveLength(0)
    expect(screen.getByTestId('notice').textContent).toBe('')
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
  })

  it('keeps optimistic message alive while waiting for delayed room echo and confirms silently once observed without resending', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    let observed = false
    handlers.getDouyuDelivery = () => echo(observed ? 'observed' : 'pending')
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await act(settle)
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
    // No premature top-right warning while echo is still pending!
    expect(session.snapshot.notices).toHaveLength(0)
    expect(session.chatHistory()).toMatchObject([{ text: '【你好】', optimistic: true, selfSent: true }])
    expect(screen.getByTestId('draft').textContent).toBe('')
    observed = true
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    await act(settle)
    expect(session.snapshot.notices).toHaveLength(0)
    expect(session.chatHistory()).toHaveLength(1)
    expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
    expect(session.chatCount()).toBe(1)
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
  })

  it.each(['draft-new', 'draft'])('does not overwrite later draft edits when an unconfirmed send fails, edit=%s', async edit => {
    handlers.sendComposedDouyuMessage = uncertain
    let notObserved = false
    handlers.getDouyuDelivery = () => echo(notObserved ? 'not-observed' : 'pending')
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await act(settle)
    fireEvent.click(screen.getByText(edit, { exact: true }))
    notObserved = true
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    await act(settle)
    expect(session.snapshot.notices.some(n => n.kind === 'warn')).toBe(true)
    expect(session.chatHistory()).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent(edit === 'draft' ? '你好' : '新的草稿')
  })

  it('does not touch an unrelated draft for a repeated (+1) message', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => echo('not-observed')
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('repeat'))
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn')).toBe(true))
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it.each([
    { gateway: 'unknown', roomEcho: 'not-observed' },
    { gateway: 'rejected', roomEcho: 'observed' },
  ] as const)('retracts optimistic message and alerts in top-right on nonqualifying terminal evidence: %j', async evidence => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => ({ ...echo(), ...evidence })
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn')).toBe(true))
    expect(session.chatHistory()).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it.each([{ id: 'another' }, { room: 'another' }, { accountId: 'another' }])('ignores delivery metadata belonging to another send and fails at deadline: %j', async identity => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => ({ ...echo(), ...identity })
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await act(settle)
    expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true)
    // Mismatched evidence is ignored -> still optimistic until deadline, then retracts & warns.
    expect(session.chatHistory()).toMatchObject([{ text: '【你好】', optimistic: true }])
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
    await act(settle)
    expect(session.chatHistory()).toHaveLength(0)
    expect(session.snapshot.notices.some(n => n.kind === 'warn')).toBe(true)
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it('ignores an observed reply from the previous room after a room switch without alerting or touching the new draft', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    const release = holdFirstDelivery()
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    await act(async () => { session.connectDanmaku('777'); await settle() })
    fireEvent.click(screen.getByText('draft-new'))
    await act(async () => { release(); await settle() })
    expect(session.snapshot.notices).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
  })

  it('ignores a late observed reply after an account switch and preserves the next account draft', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    const release = holdFirstDelivery()
    let push!: (snapshot: unknown) => void
    const bridge = window.streamSyncer as unknown as { subscribeDouyuTasks: (listener: (snapshot: unknown) => void) => () => void }
    bridge.subscribeDouyuTasks = listener => { push = listener; return () => {} }
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    handlers.listDouyuAccounts = () => ({ activeAccountId: 'second', accounts: [{ id: 'second', label: '小号', active: true, busy: false, login: { loggedIn: true } }] })
    await act(async () => { push({ activeAccountId: 'second', tasks: [], retainedRooms: [] }); await settle() })
    fireEvent.click(screen.getByText('draft-new'))
    await act(async () => { release(); await settle() })
    expect(session.snapshot.notices).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
  })

  it('tracks independent awaiting-echo deliveries concurrently without letting one clobber the other', async () => {
    let sends = 0
    handlers.sendComposedDouyuMessage = () => ({ ...uncertain(), deliveryId: ++sends === 1 ? 'd1' : 'd2', message: sends === 1 ? '第一条待核对' : '第二条待核对' })
    handlers.getDouyuDelivery = () => ({ ...echo('not-observed'), id: 'd2' })
    const release = holdFirstDelivery()
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    fireEvent.click(screen.getByText('draft-new'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(session.snapshot.notices.some(n => n.text === '第二条待核对')).toBe(true))
    // Second send failed & restored its own draft; first send is still pending and confirms when released!
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
    await act(async () => { release(); await settle() })
    expect(session.chatHistory()).toMatchObject([{ text: '【你好】', selfSent: true }])
    expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(2)
  })

  it('does not override an explicit send failure or non-awaiting waiting-user with observed metadata', async () => {
    handlers.sendComposedDouyuMessage = () => ({ status: 'failed', message: '明确拒绝', nextAllowedAt: null, deliveryId: 'd1', gatewayAccepted: false })
    handlers.getDouyuDelivery = () => echo()
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '明确拒绝')).toBe(true))
    expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(false)
    expect(session.chatHistory()).toHaveLength(0)
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it('sends typed text as a message (with affixes optimistically) and +1 verbatim as a repeat', async () => {
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))

    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    expect(session.chatHistory()).toMatchObject([{ text: '【你好】', selfSent: true }])
    await waitFor(() => expect(calls.some((call) => call.method === 'sendComposedDouyuMessage')).toBe(true))
    expect(calls.find((call) => call.method === 'sendComposedDouyuMessage')!.args)
      .toMatchObject({ accountId: 'default', room: '288016', text: '你好', mode: 'message' })

    fireEvent.click(screen.getByText('repeat'))
    await waitFor(() => expect(calls.filter((call) => call.method === 'sendComposedDouyuMessage')).toHaveLength(2))
    expect(calls.filter((call) => call.method === 'sendComposedDouyuMessage')[1]!.args).toMatchObject({ text: '原文', mode: 'repeat' })
    expect(session.chatHistory().map(m => m.text)).toEqual(['【你好】', '原文'])
  })

  it('blocks a logged-in account that lacks send credentials and says what to do', async () => {
    handlers.listDouyuAccounts = () => ({ activeAccountId: 'default', accounts: [{ id: 'default', label: '主号', active: true, busy: false,
      login: { loggedIn: true, canSend: false, missingCredentialFields: ['acf_did', 'dy_did', 'did'] } }] })
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('relogin')).toHaveTextContent('relogin'))
    expect(screen.getByTestId('state')).toHaveTextContent('not-ready')
    expect(screen.getByTestId('blocked')).toHaveTextContent('登录信息不完整：设备标识')
    fireEvent.click(screen.getByText('repeat'))
    await act(async () => { await Promise.resolve() })
    expect(calls.some((call) => call.method === 'sendComposedDouyuMessage')).toBe(false)
  })

  it('keeps a draft typed while the first account read is still out', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const invoke = vi.mocked(window.streamSyncer!.invoke) as unknown as {
      getMockImplementation(): (method: string, args: unknown) => Promise<unknown>
      mockImplementation(next: (method: string, args: unknown) => Promise<unknown>): void
    }
    const original = invoke.getMockImplementation()
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'listDouyuAccounts') await held
      return original(method, args)
    })
    renderProbe(await connectedSession())
    fireEvent.click(screen.getByText('draft'))
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
    await act(async () => { release(); await held })
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.find((call) => call.method === 'sendComposedDouyuMessage')?.args).toMatchObject({ text: '你好' }))
  })

  it('still clears the draft when the active account changes', async () => {
    let push!: (snapshot: unknown) => void
    const bridge = window.streamSyncer as unknown as { subscribeDouyuTasks: (listener: (snapshot: unknown) => void) => () => void }
    bridge.subscribeDouyuTasks = (listener) => { push = listener; return () => {} }
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    handlers.listDouyuAccounts = () => ({ activeAccountId: 'second', accounts: [{ id: 'second', label: '小号', active: true, busy: false, login: { loggedIn: true } }] })
    await act(async () => { push({ activeAccountId: 'second', tasks: [], retainedRooms: [] }) })
    await waitFor(() => expect(screen.getByTestId('draft')).toHaveTextContent(''))
  })

  it('immediately enables sending when the active Douyu account logs in or imports credentials', async () => {
    handlers.listDouyuAccounts = () => ({
      activeAccountId: 'default',
      accounts: [{ id: 'default', label: '主号', active: true, busy: false, login: { loggedIn: false } }],
    })
    let pushAccounts!: (snapshot: unknown) => void
    const bridge = window.streamSyncer as unknown as { subscribeDouyuAccounts: (listener: (snapshot: unknown) => void) => () => void }
    bridge.subscribeDouyuAccounts = (listener) => { pushAccounts = listener; return () => {} }
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('请在斗鱼账号中登录并设为当前账号'))
    expect(screen.getByTestId('state')).toHaveTextContent('not-ready')

    await act(async () => {
      pushAccounts({
        revision: 1,
        activeAccountId: 'default',
        accounts: [{ id: 'default', label: '导入斗鱼号', active: true, busy: false, login: { loggedIn: true, canSend: true } }],
      })
    })
    expect(screen.getByTestId('state')).toHaveTextContent('ready')
    expect(screen.getByTestId('blocked')).toHaveTextContent('')
  })

  it('treats an absent canSend as able to try, for an older main process', async () => {
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    expect(screen.getByTestId('relogin')).toHaveTextContent('')
  })

  it("names missing credentials in the viewer's words, never as cookie names", () => {
    expect(credentialProblem(['acf_uid', 'acf_username'])).toBe('登录信息不完整：用户编号、用户名')
    expect(credentialProblem(['acf_auth_wl', 'acf_dmjwt_token'])).toContain('登录凭证')
    expect(credentialProblem([])).toContain('登录信息')
    expect(credentialProblem(['acf_did', 'dy_did'])).not.toMatch(/acf_|dy_/)
  })

  it('fills quoted reply draft as @nickname：danmaku with Chinese colon and replaces cleanly when replying to another message', async () => {
    const session = await connectedSession()
    renderProbe(session)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))

    fireEvent.click(screen.getByRole('button', { name: 'reply-first' }))
    expect(screen.getByTestId('draft')).toHaveTextContent('@观众甲：这波太帅了')

    fireEvent.click(screen.getByRole('button', { name: 'reply-second' }))
    expect(screen.getByTestId('draft')).toHaveTextContent('@观众乙：确实')

    fireEvent.click(screen.getByRole('button', { name: 'reply-invalid' }))
    expect(screen.getByTestId('draft')).toHaveTextContent('@观众乙：确实')
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('不支持的字符'))).toBe(true))
  })

  it('says a missing room echo is not proof of being blocked', () => {
    expect(deliveryText({ id: 'd', accountId: 'a', room: 'r', sentAt: 0, deadlineAt: 0, gateway: 'accepted',
      roomEcho: 'not-observed', observedAt: null, messageId: null })).toContain('未能确认，请核对后再发')
  })
})

describe('muting from a danmaku', () => {
  it('offers exactly the durations the backend accepts', () => {
    expect([...MUTE_MINUTES]).toEqual([...DOUYU_MUTE_MINUTES])
  })

  it('offers no confirmation when the platform denies the permission', async () => {
    handlers.previewDouyuMute = () => ({ allowed: false, code: 'permission-required', message: '斗鱼未授予当前账号在该房间禁言的权限.' })
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('mute'))
    expect(await screen.findByRole('alert')).toHaveTextContent('未授予')
    expect(screen.queryByRole('button', { name: /确认禁言/ })).toBeNull()
    expect(calls.some((call) => call.method === 'muteDouyuUser')).toBe(false)
  })

  it('submits once, with the chosen duration, only after confirmation', async () => {
    handlers.previewDouyuMute = () => ({ allowed: true, code: 'allowed', message: '' })
    handlers.muteDouyuUser = () => ({ status: 'succeeded', code: 'receipt-confirmed', message: '斗鱼已返回禁言成功回执.', submitted: true })
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('mute'))
    const confirm = await screen.findByRole('button', { name: /确认禁言/ })
    expect(calls.some((call) => call.method === 'muteDouyuUser')).toBe(false)
    fireEvent.change(screen.getByLabelText('禁言时长'), { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: /确认禁言/ }))
    fireEvent.click(confirm)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('禁言成功'))
    const mutes = calls.filter((call) => call.method === 'muteDouyuUser')
    expect(mutes).toHaveLength(1)
    expect(mutes[0]!.args).toMatchObject({ accountId: 'default', room: '288016', username: '某观众', minutes: 60 })
  })

  it('clears only the logged-out Douyu account color memory when logging out a non-active account', async () => {
    window.localStorage.clear()
    handlers.logoutDouyuAccount = () => ({ activeAccountId: 'default', accounts: ACCOUNTS.accounts })
    saveRememberedDanmakuColor('douyu', 'default', '288016', 2)
    saveRememberedDanmakuColor('douyu', 'secondary', '288016', 4)

    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))

    await act(async () => {
      await apiClient.logoutDouyuAccount('secondary')
    })

    expect(loadRememberedDanmakuColor('douyu', 'secondary', '288016')).toBeNull()
    expect(loadRememberedDanmakuColor('douyu', 'default', '288016')).toBe(2)
    window.localStorage.clear()
  })
})
