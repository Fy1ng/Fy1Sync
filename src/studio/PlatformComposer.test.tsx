import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { apiClient } from '../app/apiClient'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { DanmakuMessage } from '../core/danmakuTimeline'
import type { PlatformSendState } from '../core/bilibiliMessage'
import { PlatformComposerProvider, usePlatformComposer } from './platformComposerContext'
import { PlatformComposer } from './PlatformComposer'
import { Toasts } from './Toasts'
import { FeedbackEntryProvider } from '../ui/feedbackEntry'
import { bilibiliReplyTargetFor, canRepeatBilibiliMessage } from './platformChatSupport'
import { notifyLoginStateChanged } from '../core/loginEvents'

const sessions: Session[] = []

const READY_STATE: PlatformSendState = {
  platform: 'bilibili',
  loggedIn: true,
  canSend: true,
  loginState: 'authenticated',
  uid: '42001',
  nickname: '测试UP',
  maxLength: 20,
  message: '可发送普通文字弹幕',
}

beforeEach(() => {
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async () => ({ ok: true, value: {} })),
    subscribeDanmaku: (room: string, listener: (event: { event: string; data: unknown }) => void) => {
      queueMicrotask(() => listener({ event: 'state', data: { room, state: 'connected' } }))
      return () => {}
    },
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: () => () => {},
  } as unknown as StreamSyncerBridge)
  vi.spyOn(apiClient, 'getPlatformSendState').mockResolvedValue({ ok: true, value: READY_STATE })
  vi.spyOn(apiClient, 'sendPlatformMessage').mockResolvedValue({
    ok: true,
    value: { status: 'accepted', message: '哔哩哔哩已接收，等待直播间确认。不会自动重发。', nextAllowedAt: null, messageId: 'dm_1' },
  })
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function createBilibiliSession(room = 'bilibili:600001'): Promise<Session> {
  const session = new Session()
  sessions.push(session)
  session.connectDanmaku(room)
  await waitFor(() => expect(session.snapshot.danmaku.connected).toBe(true))
  return session
}

function ActionHarness({ onLogin = () => {} }: { onLogin?: () => void }) {
  const composer = usePlatformComposer()
  return (
    <div>
      <button type="button" onClick={() => composer?.startReply({ mid: '90001', dmid: 'dmid_42', username: '观众A' })}>触发回复</button>
      <button type="button" onClick={() => { void composer?.repeat('打得好') }}>触发+1</button>
      <PlatformComposer onLogin={onLogin} />
    </div>
  )
}

describe('platformChatSupport predicates', () => {
  const baseMessage: DanmakuMessage = {
    id: 'm1',
    text: '普通弹幕',
    user: '观众A',
    color: '#ffffff',
    platform: 'bilibili',
    bilibiliUid: '90001',
    bilibiliDmid: 'dmid_1',
    scheduleTime: 0,
    receivedAt: 0,
  }

  it('allows regular Bilibili chat and excludes gifts, SC, system messages and whole-image emotes', () => {
    expect(canRepeatBilibiliMessage('bilibili:600001', baseMessage)).toBe(true)
    expect(bilibiliReplyTargetFor('bilibili:600001', baseMessage)).toEqual({
      mid: '90001',
      dmid: 'dmid_1',
      username: '观众A',
      preview: '普通弹幕',
    })
    expect(canRepeatBilibiliMessage('bilibili:600001', { ...baseMessage, bilibiliEmoteKind: 'image' })).toBe(false)
    expect(bilibiliReplyTargetFor('bilibili:600001', { ...baseMessage, bilibiliEmoteKind: 'image' })).toBeNull()
    expect(canRepeatBilibiliMessage('bilibili:600001', { ...baseMessage, superChat: { id: '1', price: 30, duration: 60, background: '#1565c0', color: '#ffffff' } })).toBe(false)
    expect(canRepeatBilibiliMessage('bilibili:600001', { ...baseMessage, bilibiliGift: { name: '辣条', payment: 'free' } })).toBe(false)
    expect(canRepeatBilibiliMessage('bilibili:600001', { ...baseMessage, system: true })).toBe(false)
    expect(bilibiliReplyTargetFor('bilibili:600001', { ...baseMessage, bilibiliDmid: undefined })).toBeNull()
    expect(canRepeatBilibiliMessage('douyu:288016', baseMessage)).toBe(false)
  })
})

describe('PlatformComposer (Bilibili)', () => {
  it('sends plain text, native replies and +1 repeats via Studio context', async () => {
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    expect(screen.getByText('以 测试UP 发送')).toBeInTheDocument()

    // Native reply flow
    fireEvent.click(screen.getByRole('button', { name: '触发回复' }))
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: '收到啦 😀' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(apiClient.sendPlatformMessage).toHaveBeenCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      text: '收到啦 😀',
      reply: { mid: '90001', dmid: 'dmid_42' },
    }))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(screen.queryByText('回复 @观众A')).toBeNull()

    // +1 repeat flow (sends without reply and does not touch draft)
    fireEvent.change(input, { target: { value: '保留草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '触发+1' }))
    await waitFor(() => expect(apiClient.sendPlatformMessage).toHaveBeenLastCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      text: '打得好',
    }))
    expect(input).toHaveValue('保留草稿')
  })

  it.each(['failed', 'waiting-user'] as const)('suppresses repeated Enter in the textbox and send button after %s', async status => {
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: { status, message: '请核对发送结果。', nextAllowedAt: null },
    })
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    const button = screen.getByRole('button', { name: '发送' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '保留草稿' } })
    fireEvent.keyDown(input, { key: 'Enter', repeat: false })
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '请核对发送结果。')).toBe(true))
    expect(screen.queryByRole('status')).toBeNull()
    expect(input).toHaveValue('保留草稿')
    expect(button).toBeEnabled()
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledOnce()

    expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false)
    // Cancelling the repeated keydown blocks the browser's native submit click.
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false)
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledOnce()
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: false })).toBe(true)
    fireEvent.click(button)
    await waitFor(() => expect(input).toHaveValue(''))
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledTimes(2)
  })

  it('restores draft and replyTarget on microtask failure and across transient WS reconnect jitter', async () => {
    // 1) Synchronous throw / immediate rejection before React commits cleared state still restores draft + replyTarget!
    vi.mocked(apiClient.sendPlatformMessage).mockRejectedValueOnce(new Error('immediate-ipc-reject'))
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )
    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '触发回复' }))
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: '微任务快败草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn')).toBe(true))
    expect(input).toHaveValue('微任务快败草稿')
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()

    // 2) Transient WS reconnect jitter during an in-flight failure still restores draft + replyTarget!
    let resolveDelayed!: (value: { ok: true; value: { status: 'failed'; message: string; nextAllowedAt: null } }) => void
    vi.mocked(apiClient.sendPlatformMessage).mockReturnValueOnce(new Promise(done => { resolveDelayed = done }))
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(input).toHaveValue('')
    // Simulate connected jitter via Session state push (no room change).
    act(() => {
      ;(session as unknown as { ingestDanmakuState: (d: unknown) => void }).ingestDanmakuState({ room: 'bilibili:600001', state: 'reconnecting' })
      ;(session as unknown as { ingestDanmakuState: (d: unknown) => void }).ingestDanmakuState({ room: 'bilibili:600001', state: 'connected' })
    })
    await act(async () => {
      resolveDelayed({ ok: true, value: { status: 'failed', message: '波动期发送失败', nextAllowedAt: null } })
      await Promise.resolve()
    })
    await waitFor(() => expect(session.snapshot.notices.some(n => n.text === '波动期发送失败')).toBe(true))
    expect(input).toHaveValue('微任务快败草稿')
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()
  })

  it('guides relogin when logged in without bili_jct', async () => {
    const onLogin = vi.fn()
    vi.mocked(apiClient.getPlatformSendState).mockResolvedValue({
      ok: true,
      value: {
        platform: 'bilibili',
        loggedIn: true,
        canSend: false,
        loginState: 'authenticated',
        uid: '42001',
        nickname: '测试UP',
        missingCredentialFields: ['bili_jct'],
        message: '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送',
      },
    })
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness onLogin={onLogin} />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    await screen.findByText(/缺少发弹幕凭据/)
    expect(screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重新登录哔哩哔哩' }))
    expect(onLogin).toHaveBeenCalledOnce()
    expect(apiClient.sendPlatformMessage).not.toHaveBeenCalled()
  })

  it('falls back safely to BILIBILI_MESSAGE_DEFAULT_LIMIT (20) when room maxLength is unavailable from getInfoByUser', async () => {
    vi.mocked(apiClient.getPlatformSendState).mockResolvedValue({
      ok: true,
      value: { ...READY_STATE, maxLength: undefined },
    })
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '超过二十字的普通弹幕测试文本超过二十字的普通弹幕测试文本' } })
    const sendBtn = screen.getByRole('button', { name: '发送' })
    expect(sendBtn).toBeDisabled()
    expect(screen.getByText('弹幕超过当前直播间上限（最多 20 字）')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '刚好二十字以内的安全回退普通弹幕测试' } })
    expect(sendBtn).toBeEnabled()
    await act(async () => { fireEvent.click(sendBtn) })
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledOnce()
  })

  it('clears remaining cooldown when login state refreshes notice to null so sending never deadlocks', async () => {
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'accepted',
        message: '哔哩哔哩已接收，等待直播间确认。不会自动重发。',
        nextAllowedAt: Date.now() + 5_000,
        messageId: 'dm_cool_1',
      },
    })
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '第一条冷却测试' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^\ds$/ })).toBeDisabled())
    expect(document.querySelector('.say-meta')).not.toHaveTextContent(/\ds/)

    // Trigger login-state notification while cooldown is active (clears notice).
    act(() => {
      notifyLoginStateChanged(['bilibili'], 'login')
    })

    await waitFor(() => expect(screen.queryByRole('button', { name: /^\ds$/ })).toBeNull())
    fireEvent.change(input, { target: { value: '冷却已清空可立即重发' } })
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  })

  it('echoes self-sent danmaku immediately under density < 1, confirms WS receipt, and deduplicates', async () => {
    let emitDanmaku!: (event: { event: string; data: unknown }) => void
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(async () => ({ ok: true, value: {} })),
      subscribeDanmaku: (room: string, listener: (event: { event: string; data: unknown }) => void) => {
        emitDanmaku = listener
        queueMicrotask(() => listener({ event: 'state', data: { room, state: 'connected' } }))
        return () => {}
      },
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: () => () => {},
    } as unknown as StreamSyncerBridge)
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'accepted',
        message: '哔哩哔哩已接收，等待直播间确认。不会自动重发。',
        nextAllowedAt: null,
        messageId: 'dm_self_77',
      },
    })

    const session = await createBilibiliSession()
    session.updateSettings({ danmaku: { ...session.settings.danmaku, density: 0.05 } })
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)

    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: '自发即时回显测试' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    // 0ms optimistic display + immediate draft clear, silent without inline status banner.
    expect(input).toHaveValue('')
    expect(screen.queryByText(/哔哩哔哩已接收/)).toBeNull()
    expect(session.chatHistory()).toMatchObject([{ text: '自发即时回显测试', optimistic: true, selfSent: true }])
    act(() => {
      const drained = session.drainDanmaku()
      expect(drained).toHaveLength(1)
      session.markOverlaySpawned(drained[0]!.id)
    })
    await waitFor(() => expect(session.chatHistory()[0]?.bilibiliDmid).toBe('dm_self_77'))

    // Server WS echo arrives with matching bilibiliDmid: upgrades in-place without duplicating bullet or row.
    act(() => {
      emitDanmaku({
        event: 'danmaku',
        data: {
          platform: 'bilibili',
          room: 'bilibili:600001',
          username: '测试UP',
          text: '自发即时回显测试',
          color: 0xffffff,
          bilibiliUid: '42001',
          bilibiliDmid: 'dm_self_77',
          bilibiliSender: { guardLevel: 3 },
          receivedAt: Date.now(),
        },
      })
      expect(session.drainDanmaku()).toEqual([])
    })

    expect(session.chatHistory()).toHaveLength(1)
    expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
    expect(session.chatHistory()[0]?.bilibiliSender?.guardLevel).toBe(3)
    expect(session.chatCount()).toBe(1)
    expect(session.snapshot.notices).toHaveLength(0)
    randomSpy.mockRestore()
  })

  it('shows image-only emote picker with hover names, inserts inline emotes and sends unlocked stickers', async () => {
    vi.spyOn(apiClient, 'feature').mockResolvedValue({
      ok: true,
      value: {
        platform: 'bilibili',
        room: '600001',
        accountRef: 'bilibili-1',
        checkedAt: Date.now(),
        sendPermission: 'unverified',
        packages: [
          {
            name: '通用表情',
            pkgType: 3,
            emotes: [
              { id: '1', text: '[dog]', url: 'https://i0.hdslb.com/bfs/emote/dog.png', unlocked: true },
              { id: '1b', text: '[舰长限定]', url: 'https://i0.hdslb.com/bfs/emote/guard.png', unlocked: false },
            ],
          },
          {
            name: '主播表情',
            pkgType: 2,
            emotes: [
              { id: '2', text: '打call', url: 'https://i0.hdslb.com/bfs/emote/call.png', unique: 'room_600001_2', unlocked: true },
              { id: '3', text: '锁定表情', url: 'https://i0.hdslb.com/bfs/emote/lock.png', unique: 'room_600001_3', unlocked: false, requiredMedalLevel: 5 },
              { id: '4', text: '未知权限表情', url: 'https://i0.hdslb.com/bfs/emote/unknown.png', unique: 'room_600001_4' },
            ],
          },
        ],
      },
    } as never)

    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    // Start a reply, open emote picker, insert inline emote -> Escape closes picker first without clearing replyTarget.
    fireEvent.click(screen.getByRole('button', { name: '触发回复' }))
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '选择表情' }))
    const inlineBtn = await screen.findByRole('button', { name: '[dog]' })
    expect(screen.getByRole('button', { name: '[舰长限定]（暂未解锁）' })).toBeDisabled()
    // Default renders image only without visible label text.
    expect(inlineBtn.textContent).toBe('')
    expect(inlineBtn).toHaveAttribute('title', '[dog]')
    fireEvent.pointerEnter(inlineBtn)
    expect(screen.getByText('[dog]')).toBeInTheDocument()

    // Clicking an inline emote inserts its text into the draft while keeping picker open.
    fireEvent.click(inlineBtn)
    expect(input).toHaveValue('[dog]')
    expect(apiClient.sendPlatformMessage).not.toHaveBeenCalled()

    // First Escape closes the open emote popover while preserving replyTarget; second Escape clears replyTarget.
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('tab', { name: '主播表情' })).toBeNull()
    expect(screen.getByText('回复 @观众A')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByText('回复 @观众A')).toBeNull()

    // Reopen and switch to sticker tab: locked & unknown-unlocked emotes disabled, rapid double-click sends only once.
    fireEvent.click(screen.getByRole('button', { name: '选择表情' }))
    fireEvent.click(await screen.findByRole('tab', { name: '主播表情' }))
    const lockedBtn = screen.getByRole('button', { name: '锁定表情（需粉丝勋章 5 级）' })
    expect(lockedBtn).toBeDisabled()
    expect(screen.getByRole('button', { name: '未知权限表情（暂未解锁）' })).toBeDisabled()
    const stickerBtn = screen.getByRole('button', { name: '打call' })
    expect(stickerBtn.textContent).toBe('')
    fireEvent.click(stickerBtn)
    fireEvent.click(stickerBtn)
    await waitFor(() => expect(apiClient.sendPlatformMessage).toHaveBeenCalledTimes(1))
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      text: 'room_600001_2',
      dmType: 1,
    })
  })

  it('loads Bilibili colors, calls setBilibiliDanmakuColor on pick, and forwards selected color on send', async () => {
    vi.spyOn(apiClient, 'getBilibiliDanmakuColors').mockResolvedValueOnce({
      ok: true,
      value: {
        platform: 'bilibili',
        room: 'bilibili:600001',
        verified: true,
        defaultColor: 16777215,
        activeColor: 16777215,
        options: [
          { value: 16777215, name: '默认白色', hex: '#ffffff', unlocked: true, group: '普通' },
          { value: 65532, name: '青色', hex: '#00fffc', unlocked: true, group: '普通' },
          { value: 16744192, name: '舰长橙', hex: '#ff7f00', unlocked: false, group: '大航海', hint: '需要大航海' },
        ],
        checkedAt: Date.now(),
      },
    })
    const setColorSpy = vi.spyOn(apiClient, 'setBilibiliDanmakuColor').mockResolvedValueOnce({
      ok: true,
      value: { status: 'succeeded', message: 'ok', color: 65532 },
    })
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <PlatformComposerProvider>
          <ActionHarness />
        </PlatformComposerProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: '弹幕颜色' }))
    const cyanSwatch = await screen.findByRole('button', { name: '青色' })
    const lockedSwatch = screen.getByRole('button', { name: '舰长橙（需要大航海）' })
    expect(lockedSwatch).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(lockedSwatch)
    expect(setColorSpy).not.toHaveBeenCalled()
    fireEvent.click(cyanSwatch)

    await waitFor(() => expect(setColorSpy).toHaveBeenCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      color: 65532,
    }))
    await waitFor(() => expect(input.style.color).toBe('rgb(0, 255, 252)'))
    fireEvent.change(input, { target: { value: '青色弹幕' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(apiClient.sendPlatformMessage).toHaveBeenCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      text: '青色弹幕',
      color: 65532,
    }))
  })

  it('suppresses raw error & bug feedback controls on silent-filtered and local preflight failures, while preserving them on technical failures', async () => {
    const onOpenFeedback = vi.fn()
    const session = await createBilibiliSession()
    render(
      <SessionProvider session={session}>
        <FeedbackEntryProvider onOpenFeedback={onOpenFeedback}>
          <PlatformComposerProvider>
            <ActionHarness />
          </PlatformComposerProvider>
          <Toasts />
        </FeedbackEntryProvider>
      </SessionProvider>,
    )

    const input = screen.getByRole('textbox', { name: '哔哩哔哩弹幕内容' })
    await waitFor(() => expect(input).toBeEnabled())

    // 1) Bilibili silent filter (f): restores draft, shows clear non-bug copy, hides raw error & feedback buttons.
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'failed',
        message: '弹幕触发哔哩哔哩全站敏感词，已被平台过滤未上屏（属于平台官方风控，非软件故障）。不会自动重发。',
        nextAllowedAt: null,
        diagnostic: { reason: 'silent-filtered', httpStatus: 200, platformCode: 0, filterType: 'global-keyword' },
        detail: { reason: 'silent-filtered', status: 200, platformCode: 0, filterType: 'global-keyword' },
      },
    })
    fireEvent.change(input, { target: { value: '触发敏感词弹幕' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    const rack = await screen.findByRole('region', { name: '通知栏' })
    await within(rack).findByText(/全站敏感词.*非软件故障/)
    expect(input).toHaveValue('触发敏感词弹幕')
    expect(within(rack).queryByRole('button', { name: '查看原始错误' })).toBeNull()
    expect(within(rack).queryByRole('button', { name: '反馈问题' })).toBeNull()

    // 2) Local preflight guard without detail/diagnostic: must not leak `{ status: 'failed' }` into raw error or feedback.
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'failed',
        message: '弹幕超过当前直播间字数上限（最多 20 字），未发送弹幕。',
        nextAllowedAt: null,
      },
    })
    fireEvent.change(input, { target: { value: '本地预检拦截' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await within(rack).findByText(/超过当前直播间字数上限/)
    expect(within(rack).queryByRole('button', { name: '查看原始错误' })).toBeNull()
    expect(within(rack).queryByRole('button', { name: '反馈问题' })).toBeNull()

    // 3) Real technical failure (http-rejected 502): retains both raw error inspection and bug feedback entry.
    vi.mocked(apiClient.sendPlatformMessage).mockResolvedValueOnce({
      ok: true,
      value: {
        status: 'waiting-user',
        message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
        nextAllowedAt: null,
        diagnostic: { reason: 'http-rejected', httpStatus: 502 },
        detail: { reason: 'http-rejected', status: 502, statusText: 'Bad Gateway' },
      },
    })
    fireEvent.change(input, { target: { value: '技术异常弹幕' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await within(rack).findByText(/未能确认发送结果/)
    expect(within(rack).getByRole('button', { name: '查看原始错误' })).toBeInTheDocument()
    fireEvent.click(within(rack).getByRole('button', { name: '反馈问题' }))
    expect(onOpenFeedback).toHaveBeenCalledOnce()
  })
})
