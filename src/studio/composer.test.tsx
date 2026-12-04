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
  it('keeps the full failure response but reports local validation without diagnostics', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (method: string, args: unknown) => method === 'sendComposedDouyuMessage'
      ? { ok: false, code: 'DOUYU_SEND_503', message: '测试发送失败', detail: { code: 'ETIMEDOUT', status: 503, token: 'private-token' } }
      : original(method as never, args as never)) as StreamSyncerBridge['invoke'])
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByRole('button', { name: 'draft-invalid' }))
    expect(screen.getByTestId('draft-problem')).toHaveTextContent('弹幕含不支持的字符，请改为单行文字')
    expect(screen.getByTestId('draft-fields')).toHaveTextContent('null')
    fireEvent.click(screen.getByRole('button', { name: 'draft' }))
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'failed'))
    expect(JSON.parse(screen.getByTestId('notice-fields').textContent!)).toMatchObject({ code: 'DOUYU_SEND_503', detail: { code: 'ETIMEDOUT', status: 503, token: '[redacted]' } })
    expect(screen.getByTestId('notice-fields').textContent).not.toContain('你好')
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  const uncertain = () => ({ status: 'waiting-user', message: '发送结果无法确认, 请在官方房间核对.', nextAllowedAt: null, deliveryId: 'd1', gatewayAccepted: false })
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

  it('treats an unknown gateway with a strict room echo as success without rewriting the receipt', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => echo()
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'succeeded'))
    expect(screen.getByTestId('notice')).toHaveTextContent('已发送')
    expect(screen.getByTestId('notice')).not.toHaveTextContent('核对')
    expect(screen.getByTestId('delivery')).toHaveTextContent('已发送')
    expect(screen.getByTestId('gateway')).toHaveTextContent('unknown')
    expect(screen.getByTestId('draft').textContent).toBe('')
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
  })

  it('updates a previously uncertain send when its room echo arrives later, without resending', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    let observed = false
    handlers.getDouyuDelivery = () => echo(observed ? 'observed' : 'pending')
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await act(settle)
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'waiting-user')
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
    observed = true
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'succeeded')
    expect(screen.getByTestId('draft').textContent).toBe('')
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(1)
  })

  it.each(['draft-new', 'draft'])('preserves later draft edits when an uncertain send is observed, edit=%s', async edit => {
    handlers.sendComposedDouyuMessage = uncertain
    let observed = false
    handlers.getDouyuDelivery = () => echo(observed ? 'observed' : 'pending')
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    vi.useFakeTimers()
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await act(settle)
    fireEvent.click(screen.getByText(edit, { exact: true }))
    observed = true
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'succeeded')
    expect(screen.getByTestId('draft')).toHaveTextContent(edit === 'draft' ? '你好' : '新的草稿')
  })

  it('does not clear an unrelated draft for a repeated message observed in the room', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => echo()
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('repeat'))
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'succeeded'))
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it.each([
    { gateway: 'unknown', roomEcho: 'pending' }, { gateway: 'unknown', roomEcho: 'not-observed' },
    { gateway: 'pending', roomEcho: 'observed' }, { gateway: 'rejected', roomEcho: 'observed' },
  ])('keeps nonqualifying delivery evidence from promoting the send: %j', async evidence => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => ({ ...echo(), ...evidence })
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'waiting-user')
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it.each([{ id: 'another' }, { room: 'another' }, { accountId: 'another' }])('ignores delivery metadata belonging to another send: %j', async identity => {
    handlers.sendComposedDouyuMessage = uncertain
    handlers.getDouyuDelivery = () => ({ ...echo(), ...identity })
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'waiting-user')
    expect(screen.getByTestId('gateway').textContent).toBe('')
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it('ignores an observed reply from the previous room after a room switch', async () => {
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
    expect(screen.getByTestId('notice').textContent).toBe('')
    expect(screen.getByTestId('delivery').textContent).toBe('')
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
  })

  it('ignores a late observed reply after an account switch and preserves the next account draft', async () => {
    handlers.sendComposedDouyuMessage = uncertain
    const release = holdFirstDelivery()
    let push!: (snapshot: unknown) => void
    const bridge = window.streamSyncer as unknown as { subscribeDouyuTasks: (listener: (snapshot: unknown) => void) => () => void }
    bridge.subscribeDouyuTasks = listener => { push = listener; return () => {} }
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    handlers.listDouyuAccounts = () => ({ activeAccountId: 'second', accounts: [{ id: 'second', label: '小号', active: true, busy: false, login: { loggedIn: true } }] })
    await act(async () => { push({ activeAccountId: 'second', tasks: [], retainedRooms: [] }); await settle() })
    fireEvent.click(screen.getByText('draft-new'))
    await act(async () => { release(); await settle() })
    expect(screen.getByTestId('notice').textContent).toBe('')
    expect(screen.getByTestId('delivery').textContent).toBe('')
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
  })

  it('does not let the previous delivery overwrite a newer send or clear its draft', async () => {
    let sends = 0
    handlers.sendComposedDouyuMessage = () => ({ ...uncertain(), deliveryId: ++sends === 1 ? 'd1' : 'd2', message: sends === 1 ? '第一条待核对' : '第二条待核对' })
    handlers.getDouyuDelivery = () => ({ ...echo('not-observed'), id: 'd2' })
    const release = holdFirstDelivery()
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    fireEvent.click(screen.getByText('draft-new'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveTextContent('第二条待核对'))
    await act(async () => { release(); await settle() })
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'waiting-user')
    expect(screen.getByTestId('notice')).toHaveTextContent('第二条待核对')
    expect(screen.getByTestId('draft')).toHaveTextContent('新的草稿')
    expect(calls.filter(call => call.method === 'sendComposedDouyuMessage')).toHaveLength(2)
  })

  it('does not override an explicit send failure with unrelated observed metadata', async () => {
    handlers.sendComposedDouyuMessage = () => ({ ...uncertain(), status: 'failed', message: '明确拒绝' })
    handlers.getDouyuDelivery = () => echo()
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))
    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some(call => call.method === 'getDouyuDelivery')).toBe(true))
    expect(screen.getByTestId('notice')).toHaveAttribute('data-state', 'failed')
    expect(screen.getByTestId('draft')).toHaveTextContent('你好')
  })

  it('sends typed text as a message and +1 verbatim as a repeat', async () => {
    renderProbe(await connectedSession())
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('ready'))

    fireEvent.click(screen.getByText('draft'))
    fireEvent.click(screen.getByText('send'))
    await waitFor(() => expect(calls.some((call) => call.method === 'sendComposedDouyuMessage')).toBe(true))
    expect(calls.find((call) => call.method === 'sendComposedDouyuMessage')!.args)
      .toMatchObject({ accountId: 'default', room: '288016', text: '你好', mode: 'message' })

    await waitFor(() => expect(screen.getByTestId('delivery')).toHaveTextContent('平台已接收 · 已在房间中显示'))

    fireEvent.click(screen.getByText('repeat'))
    await waitFor(() => expect(calls.filter((call) => call.method === 'sendComposedDouyuMessage')).toHaveLength(2))
    expect(calls.filter((call) => call.method === 'sendComposedDouyuMessage')[1]!.args).toMatchObject({ text: '原文', mode: 'repeat' })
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
})
