import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { apiClient } from '../app/apiClient'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { DanmakuMessage } from '../core/danmakuTimeline'
import type { PlatformSendState } from '../core/bilibiliMessage'
import { PlatformComposerProvider, usePlatformComposer } from './platformComposerContext'
import { PlatformComposer } from './PlatformComposer'
import { bilibiliReplyTargetFor, canRepeatBilibiliMessage } from './platformChatSupport'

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

  it('does not block sending when room maxLength is unavailable from getInfoByUser', async () => {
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
    expect(sendBtn).toBeEnabled()
    await act(async () => { fireEvent.click(sendBtn) })
    expect(apiClient.sendPlatformMessage).toHaveBeenCalledOnce()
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
            emotes: [{ id: '1', text: '[dog]', url: 'https://i0.hdslb.com/bfs/emote/dog.png', unlocked: true }],
          },
          {
            name: '主播表情',
            pkgType: 2,
            emotes: [
              { id: '2', text: '打call', url: 'https://i0.hdslb.com/bfs/emote/call.png', unique: 'room_600001_2', unlocked: true },
              { id: '3', text: '锁定表情', url: 'https://i0.hdslb.com/bfs/emote/lock.png', unique: 'room_600001_3', unlocked: false, requiredMedalLevel: 5 },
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

    fireEvent.click(screen.getByRole('button', { name: '选择表情' }))
    const inlineBtn = await screen.findByRole('button', { name: '[dog]' })
    // Default renders image only without visible label text.
    expect(inlineBtn.textContent).toBe('')
    expect(inlineBtn).toHaveAttribute('title', '[dog]')
    fireEvent.pointerEnter(inlineBtn)
    expect(screen.getByText('[dog]')).toBeInTheDocument()

    // Clicking an inline emote inserts its text into the draft.
    fireEvent.click(inlineBtn)
    expect(input).toHaveValue('[dog]')
    expect(apiClient.sendPlatformMessage).not.toHaveBeenCalled()

    // Switch to sticker tab: locked emote disabled, unlocked emote sends dmType=1 directly.
    fireEvent.click(screen.getByRole('tab', { name: '主播表情' }))
    const lockedBtn = screen.getByRole('button', { name: '锁定表情（需粉丝勋章 5 级）' })
    expect(lockedBtn).toBeDisabled()
    const stickerBtn = screen.getByRole('button', { name: '打call' })
    expect(stickerBtn.textContent).toBe('')
    fireEvent.click(stickerBtn)
    await waitFor(() => expect(apiClient.sendPlatformMessage).toHaveBeenCalledWith({
      room: 'bilibili:600001',
      expectedUid: '42001',
      text: 'room_600001_2',
      dmType: 1,
    }))
  })
})
