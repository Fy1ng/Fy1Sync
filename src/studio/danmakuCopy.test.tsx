import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { ChatDrawer } from './ChatDrawer'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider, useDanmakuActions } from './danmakuActions'
import { DanmakuStage } from './DanmakuStage'
import { SourceLoaderProvider } from './sources'

const sessions: Session[] = []
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
let nextFrame: FrameRequestCallback | null
let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>

beforeEach(() => {
  nextFrame = null
  writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { nextFrame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(450)
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => ({ ok: true, value: method === 'listDouyuAccounts'
      ? { activeAccountId: null, accounts: [] }
      : method === 'getDouyuTasks' ? { activeAccountId: null, tasks: [] }
        : method === 'getDanmakuFeatures' ? { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } : {} })),
    subscribeDanmaku: () => () => {},
  } as unknown as StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
})

function createSession(room = 'huya:660000') {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  session.connectDanmaku(room)
  session.flush()
  return session
}

function Wrapper({ session, children }: { session: Session; children: React.ReactNode }) {
  return <SessionProvider session={session}><SourceLoaderProvider><ComposerProvider>
    <DanmakuActionsProvider onOpenRecords={() => {}}>{children}</DanmakuActionsProvider>
  </ComposerProvider></SourceLoaderProvider></SessionProvider>
}

type Mode = 'list' | 'overlay'
async function mountMenu(mode: Mode, platform: 'huya' | 'douyu' = 'huya') {
  const session = createSession(platform === 'douyu' ? '9999' : 'huya:660000')
  const notice = vi.spyOn(session, 'notice')
  const view = render(<Wrapper session={session}>{mode === 'list'
    ? <ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} />
    : <DanmakuStage onReply={() => {}} />}</Wrapper>)
  await act(async () => { await Promise.resolve() })
  act(() => {
    session.pushDanmaku({ text: '复制合成文本甲', user: '合成观众', color: '#fff', platform })
    session.pushDanmaku({ text: '复制合成文本乙', user: '合成观众', color: '#fff', platform })
    if (mode === 'overlay') nextFrame?.(100)
    else session.drainDanmaku()
    session.flush()
  })
  const open = (text = '复制合成文本甲') => {
    if (mode === 'list') fireEvent.click(screen.getByRole('button', { name: `更多操作：${text}` }))
    else fireEvent.pointerOver(screen.getByText(text))
  }
  open()
  return { session, notice, view, open }
}

describe.each<Mode>(['list', 'overlay'])('copy feedback from the %s menu', mode => {
  it('does not attach an earlier favorite result to a different danmaku menu', async () => {
    const { open } = await mountMenu(mode, 'douyu')
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    let finish!: (result: unknown) => void
    invoke.mockImplementation((async (method: string, args: unknown) => method === 'addDanmakuFavorite'
      ? new Promise<unknown>(resolve => { finish = resolve }) : original(method as never, args as never)) as StreamSyncerBridge['invoke'])
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    open('复制合成文本乙')
    await act(async () => { finish({ ok: false, code: 'OLD_FAVORITE', message: '旧收藏失败', detail: { requestId: 'old-menu' } }); await Promise.resolve() })
    const menu = mode === 'overlay' ? screen.getByRole('toolbar') : screen.getByRole('dialog', { name: /弹幕操作/ })
    expect(within(menu).queryByText('旧收藏失败')).toBeNull()
    expect(within(menu).queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })

  it('keeps a favorite failure attached to the menu result and leaves the success plain', async () => {
    const { notice } = await mountMenu(mode, 'douyu')
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (method: string, args: unknown) => method === 'addDanmakuFavorite'
      ? { ok: false, code: 'FAVORITE_STORE', message: '本地收藏失败', detail: { code: 'EACCES', token: 'private-token' } }
      : original(method as never, args as never)) as StreamSyncerBridge['invoke'])
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    const menu = mode === 'overlay' ? screen.getByRole('toolbar') : screen.getByRole('dialog', { name: /弹幕操作/ })
    fireEvent.click(await within(menu).findByRole('button', { name: '查看原始错误' }))
    const details = within(menu).getByRole('region', { name: '原始错误信息' })
    expect(JSON.parse(details.querySelector('code')!.textContent!)).toMatchObject({ code: 'FAVORITE_STORE', detail: { code: 'EACCES', token: '[redacted]' } })
    expect(notice).toHaveBeenCalledWith('warn', '本地收藏失败', expect.objectContaining({ code: 'FAVORITE_STORE' }))
    invoke.mockImplementation(original)
    fireEvent.click(within(menu).getByRole('button', { name: '收藏' }))
    await within(menu).findByText('已收藏')
    expect(within(menu).queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })

  it('copies exact text and reports success after the menu closes', async () => {
    const { notice } = await mountMenu(mode)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledExactlyOnceWith('复制合成文本甲')
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull()
    await waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith('info', '弹幕已复制'))
  })

  it.each(['missing', 'rejected'] as const)('keeps the clipboard summary and adds redacted original fields when access is %s', async problem => {
    if (problem === 'missing') Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    else writeText.mockRejectedValue(new Error('Cannot write C:\\Users\\PRIVATE\\clipboard.txt'))
    const { session, notice } = await mountMenu(mode)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith('warn', '复制失败，请重试', expect.any(Error)))
    const notices = session.flush().notices
    expect(JSON.stringify(notices)).not.toContain('PRIVATE')
    expect(notices.find(item => item.text === '复制失败，请重试')?.detail).toMatchObject({
      name: 'Error', message: problem === 'missing' ? 'Clipboard text writing unavailable' : 'Cannot write [user]\\clipboard.txt',
    })
  })

  it('keeps a pending copy from writing twice or putting its result into a different menu', async () => {
    let complete!: () => void
    writeText.mockImplementation(() => new Promise<void>(resolve => { complete = resolve }))
    const { notice, open } = await mountMenu(mode)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    open('复制合成文本乙')
    const copy = screen.getByRole('button', { name: '复制' })
    expect(copy).toBeDisabled()
    fireEvent.click(copy)
    expect(writeText).toHaveBeenCalledOnce()
    await act(async () => { complete(); await Promise.resolve() })
    expect(copy).toBeEnabled()
    expect(notice).toHaveBeenCalledExactlyOnceWith('info', '弹幕已复制')
    const menu = mode === 'overlay' ? screen.getByRole('toolbar') : screen.getByRole('dialog', { name: /弹幕操作/ })
    expect(within(menu).queryByRole('status')).toBeNull()
  })

  it('does not publish late feedback after the provider unmounts', async () => {
    let fail!: (error: Error) => void
    writeText.mockImplementation(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    const { notice, view } = await mountMenu(mode)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    view.unmount()
    await act(async () => { fail(new Error('PRIVATE late clipboard error')); await Promise.resolve() })
    expect(notice).not.toHaveBeenCalled()
  })
})

function DuplicateCopyProbe() {
  const actions = useDanmakuActions()
  return <button type="button" onClick={() => { void actions.copy('同一事件'); void actions.copy('同一事件') }}>重复点击</button>
}

it('guards duplicate writes synchronously before React updates button state', async () => {
  let complete!: () => void
  writeText.mockImplementation(() => new Promise<void>(resolve => { complete = resolve }))
  const session = createSession()
  render(<Wrapper session={session}><DuplicateCopyProbe /></Wrapper>)
  fireEvent.click(screen.getByRole('button', { name: '重复点击' }))
  expect(writeText).toHaveBeenCalledExactlyOnceWith('同一事件')
  await act(async () => { complete(); await Promise.resolve() })
})

it('does not show a previous room copy result in a newly connected room', async () => {
  let complete!: () => void
  writeText.mockImplementation(() => new Promise<void>(resolve => { complete = resolve }))
  const { session, notice } = await mountMenu('list')
  fireEvent.click(screen.getByRole('button', { name: '复制' }))
  act(() => { session.connectDanmaku('huya:660001'); session.flush() })
  await act(async () => { complete(); await Promise.resolve() })
  expect(notice).not.toHaveBeenCalled()
})

function RoomBoundActionProbe() {
  const actions = useDanmakuActions()
  return (
    <>
      <button type="button" onClick={() => actions.mute({ id: 'no-room', text: '无房号', user: '观众甲', color: '#fff', scheduleTime: 0, receivedAt: 0, sender: { uid: '1' } })}>mute-no-room</button>
      <button type="button" onClick={() => actions.mute({ id: 'other-room-m', text: '旧房号', user: '观众乙', color: '#fff', scheduleTime: 0, receivedAt: 0, room: '9999', sender: { uid: '2' } })}>mute-other-room</button>
      <button type="button" onClick={() => actions.showDetails?.({ id: 'no-room-d', text: '无房号', user: '观众甲', color: '#fff', scheduleTime: 0, receivedAt: 0, sender: { uid: '1' } })}>details-no-room</button>
      <button type="button" onClick={() => actions.showDetails?.({ id: 'other-room-d', text: '旧房号', user: '观众乙', color: '#fff', scheduleTime: 0, receivedAt: 0, room: '9999', sender: { uid: '2' } })}>details-other-room</button>
    </>
  )
}

describe('moderation and details room/account isolation', () => {
  it('refuses mute/details when message.room is missing or mismatches after a room switch while a stale menu is open', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    invoke.mockImplementation((async (method: string) => {
      if (method === 'listDouyuAccounts') {
        return { ok: true, value: { activeAccountId: 'a1', accounts: [{ id: 'a1', label: '房管号', active: true, busy: false, login: { loggedIn: true } }] } }
      }
      if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: 'a1', tasks: [] } }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: { showUserDetails: true } } }
      if (method === 'previewDouyuMute') return { ok: true, value: { allowed: true, code: 'allowed', message: '可禁言' } }
      if (method === 'getDanmakuUserDetails') return { ok: true, value: { username: '违规观众', level: 10 } }
      return { ok: true, value: {} }
    }) as unknown as StreamSyncerBridge['invoke'])

    const session = createSession('9999')
    session.updateSettings({ douyuWrites: true })
    session.configureDanmakuProcessing({ showUserDetails: true })
    session.flush()
    render(<Wrapper session={session}><ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} /><RoomBoundActionProbe /></Wrapper>)
    await act(async () => { await Promise.resolve() })
    act(() => {
      session.pushDanmaku({ text: '旧房弹幕', user: '旧房观众', color: '#fff', platform: 'douyu', sender: { uid: '10001' } })
      session.drainDanmaku()
      session.flush()
    })

    // Missing message.room is always refused.
    fireEvent.click(screen.getByRole('button', { name: 'mute-no-room' }))
    fireEvent.click(screen.getByRole('button', { name: 'details-no-room' }))
    expect(screen.queryByRole('dialog', { name: '禁言' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull()

    // Open row menu in room 9999, then switch to room 8888: stale row menu closes immediately and mismatched actions are refused.
    fireEvent.click(screen.getByRole('button', { name: '更多操作：旧房弹幕' }))
    expect(screen.getByRole('button', { name: '禁言' })).toBeInTheDocument()
    act(() => { session.connectDanmaku('8888'); session.flush() })
    expect(screen.queryByRole('button', { name: '禁言' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'mute-other-room' }))
    fireEvent.click(screen.getByRole('button', { name: 'details-other-room' }))
    expect(screen.queryByRole('dialog', { name: '禁言' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull()
    expect(invoke.mock.calls.filter(([method]) => method === 'previewDouyuMute' || method === 'getDanmakuUserDetails')).toHaveLength(0)
  })

  it('closes MuteDialog and SenderDetails across published room switches without reviving on switch back', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    invoke.mockImplementation((async (method: string) => {
      if (method === 'listDouyuAccounts') {
        return { ok: true, value: { activeAccountId: 'a1', accounts: [{ id: 'a1', label: '房管号', active: true, busy: false, login: { loggedIn: true } }] } }
      }
      if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: 'a1', tasks: [] } }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: { showUserDetails: true } } }
      if (method === 'previewDouyuMute') return { ok: true, value: { allowed: true, code: 'allowed', message: '可禁言' } }
      if (method === 'getDanmakuUserDetails') return { ok: true, value: { username: '观众甲', level: 12 } }
      return { ok: true, value: {} }
    }) as unknown as StreamSyncerBridge['invoke'])

    const session = createSession('9999')
    session.updateSettings({ douyuWrites: true })
    session.configureDanmakuProcessing({ showUserDetails: true })
    session.flush()
    render(<Wrapper session={session}><ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} /></Wrapper>)
    await act(async () => { await Promise.resolve() })
    act(() => {
      session.pushDanmaku({ text: '房内弹幕', user: '观众甲', color: '#fff', platform: 'douyu', sender: { uid: '10001' } })
      session.drainDanmaku()
      session.flush()
    })

    // Open MuteDialog, switch to 8888, flush, then switch back to 9999 and flush: dialog must not revive.
    fireEvent.click(screen.getByRole('button', { name: '更多操作：房内弹幕' }))
    fireEvent.click(screen.getByRole('button', { name: '禁言' }))
    await screen.findByRole('button', { name: /确认禁言/ })
    act(() => { session.connectDanmaku('8888'); session.flush() })
    expect(screen.queryByRole('dialog', { name: '禁言' })).toBeNull()
    act(() => { session.connectDanmaku('9999'); session.flush() })
    expect(screen.queryByRole('dialog', { name: '禁言' })).toBeNull()

    // Same for SenderDetails: switching rooms closes it and does not query the new room.
    act(() => {
      session.pushDanmaku({ text: '二号弹幕', user: '观众乙', color: '#fff', platform: 'douyu', sender: { uid: '10002' } })
      session.drainDanmaku()
      session.flush()
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作：二号弹幕' }))
    fireEvent.click(screen.getByRole('button', { name: '用户详情' }))
    await screen.findByRole('dialog', { name: '用户详情' })
    act(() => { session.connectDanmaku('8888'); session.flush() })
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull()
    act(() => { session.connectDanmaku('9999'); session.flush() })
    expect(screen.queryByRole('dialog', { name: '用户详情' })).toBeNull()
    expect(invoke.mock.calls.filter(([method, args]) => method === 'getDanmakuUserDetails' && (args as { room: string }).room === '8888')).toHaveLength(0)
  })

  it('guards synchronous same-batch double-click submissions and settles sync throws and async rejections cleanly', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    let resolveMute!: (value: unknown) => void
    invoke.mockImplementation((async (method: string) => {
      if (method === 'listDouyuAccounts') {
        return { ok: true, value: { activeAccountId: 'a1', accounts: [{ id: 'a1', label: '房管号', active: true, busy: false, login: { loggedIn: true } }] } }
      }
      if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: 'a1', tasks: [] } }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }
      if (method === 'previewDouyuMute') return { ok: true, value: { allowed: true, code: 'allowed', message: '可禁言' } }
      if (method === 'muteDouyuUser') return new Promise(resolve => { resolveMute = resolve })
      return { ok: true, value: {} }
    }) as unknown as StreamSyncerBridge['invoke'])

    const session = createSession('9999')
    session.updateSettings({ douyuWrites: true })
    render(<Wrapper session={session}><ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} /></Wrapper>)
    await act(async () => { await Promise.resolve() })
    act(() => {
      session.pushDanmaku({ text: '违规弹幕一', user: '观众一', color: '#fff', platform: 'douyu', sender: { uid: '10001' } })
      session.pushDanmaku({ text: '违规弹幕二', user: '观众二', color: '#fff', platform: 'douyu', sender: { uid: '10002' } })
      session.pushDanmaku({ text: '违规弹幕三', user: '观众三', color: '#fff', platform: 'douyu', sender: { uid: '10003' } })
      session.drainDanmaku()
      session.flush()
    })

    // Same-batch synchronous double click before React flushes disabled={busy}.
    fireEvent.click(screen.getByRole('button', { name: '更多操作：违规弹幕一' }))
    fireEvent.click(screen.getByRole('button', { name: '禁言' }))
    const confirm1 = await screen.findByRole('button', { name: /确认禁言/ })
    act(() => {
      confirm1.click()
      confirm1.click()
    })
    expect(invoke.mock.calls.filter(([method]) => method === 'muteDouyuUser')).toHaveLength(1)
    await act(async () => { resolveMute({ ok: true, value: { status: 'succeeded', code: 'receipt-confirmed', message: '已禁言', submitted: true } }) })
    expect(screen.getByRole('status')).toHaveTextContent('已禁言')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // Synchronous throw directly from apiClient.feature settles failure and leaves no confirm button.
    const originalFeature = apiClient.feature.bind(apiClient)
    const featureSpy = vi.spyOn(apiClient, 'feature')
    featureSpy.mockImplementation(((method: string, args: unknown) => {
      if (method === 'muteDouyuUser') throw new Error('sync bridge crash')
      return originalFeature(method as never, args as never)
    }) as typeof apiClient.feature)
    fireEvent.click(screen.getByRole('button', { name: '更多操作：违规弹幕二' }))
    fireEvent.click(screen.getByRole('button', { name: '禁言' }))
    const confirm2 = await screen.findByRole('button', { name: /确认禁言/ })
    fireEvent.click(confirm2)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('禁言结果未确认'))
    expect(screen.queryByRole('button', { name: /确认禁言/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // Async rejection directly from apiClient.feature settles failure and leaves no confirm button.
    featureSpy.mockImplementation(((method: string, args: unknown) => {
      if (method === 'muteDouyuUser') return Promise.reject(new Error('async network fail'))
      return originalFeature(method as never, args as never)
    }) as typeof apiClient.feature)
    fireEvent.click(screen.getByRole('button', { name: '更多操作：违规弹幕三' }))
    fireEvent.click(screen.getByRole('button', { name: '禁言' }))
    const confirm3 = await screen.findByRole('button', { name: /确认禁言/ })
    fireEvent.click(confirm3)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('禁言结果未确认'))
    expect(screen.queryByRole('button', { name: /确认禁言/ })).toBeNull()
    featureSpy.mockRestore()
  })

  it('synchronously clears old account mute permission on account switch and ignores delayed old preview', async () => {
    const accountListeners = new Set<(snapshot: unknown) => void>()
    const pushAccounts = (snapshot: unknown) => { for (const listener of accountListeners) listener(snapshot) }
    const pendingPreviews = new Map<string, (value: unknown) => void>()
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const bridge = window.streamSyncer as unknown as {
      subscribeDouyuAccounts?: (listener: (snapshot: unknown) => void) => () => void
    }
    bridge.subscribeDouyuAccounts = (listener) => { accountListeners.add(listener); return () => { accountListeners.delete(listener) } }
    invoke.mockImplementation((async (method: string, args: unknown) => {
      if (method === 'listDouyuAccounts') {
        return { ok: true, value: { revision: 1, activeAccountId: 'a1', accounts: [{ id: 'a1', label: '房管号', active: true, busy: false, login: { loggedIn: true } }] } }
      }
      if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: 'a1', tasks: [] } }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' }, preferences: {} } }
      if (method === 'previewDouyuMute') {
        const { accountId } = args as { accountId: string }
        if (accountId === 'a1') return new Promise(resolve => { pendingPreviews.set('a1', resolve) })
        return new Promise(resolve => { pendingPreviews.set(accountId, resolve) })
      }
      return { ok: true, value: {} }
    }) as unknown as StreamSyncerBridge['invoke'])

    const session = createSession('9999')
    session.updateSettings({ douyuWrites: true })
    session.configureDanmakuProcessing({ showUserDetails: true })
    session.flush()
    render(<Wrapper session={session}><ChatDrawer onClose={() => {}} onOpenSettings={() => {}} onOpenRecords={() => {}} /></Wrapper>)
    await act(async () => { await Promise.resolve() })
    act(() => {
      session.pushDanmaku({ text: '待查弹幕', user: '观众甲', color: '#fff', platform: 'douyu', sender: { uid: '10001' } })
      session.drainDanmaku()
      session.flush()
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作：待查弹幕' }))
    fireEvent.click(screen.getByRole('button', { name: '禁言' }))
    await waitFor(() => expect(pendingPreviews.has('a1')).toBe(true))

    // First verify: grant permission to a1, then switch to a2 -> confirm button disappears immediately.
    await act(async () => { pendingPreviews.get('a1')!({ ok: true, value: { allowed: true, code: 'allowed', message: '可禁言' } }) })
    expect(await screen.findByRole('button', { name: /确认禁言/ })).toBeEnabled()

    await act(async () => {
      pushAccounts({
        revision: 2,
        activeAccountId: 'a2',
        accounts: [{ id: 'a2', label: '普通号', active: true, busy: false, login: { loggedIn: true } }],
      })
    })
    expect(screen.queryByRole('button', { name: /确认禁言/ })).toBeNull()
    expect(screen.getByText('正在向斗鱼确认管理权限…')).toBeInTheDocument()

    // Second verify: while a2 preview is pending, switch to a3 and resolve delayed a2 allowed -> must not unlock a3.
    await waitFor(() => expect(pendingPreviews.has('a2')).toBe(true))
    await act(async () => {
      pushAccounts({
        revision: 3,
        activeAccountId: 'a3',
        accounts: [{ id: 'a3', label: '三号', active: true, busy: false, login: { loggedIn: true } }],
      })
    })
    await act(async () => { pendingPreviews.get('a2')!({ ok: true, value: { allowed: true, code: 'allowed', message: '迟到旧权限' } }) })
    expect(screen.queryByRole('button', { name: /确认禁言/ })).toBeNull()
    expect(screen.getByText('正在向斗鱼确认管理权限…')).toBeInTheDocument()
  })
})
