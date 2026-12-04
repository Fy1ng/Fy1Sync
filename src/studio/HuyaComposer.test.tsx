import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient, type ApiResult } from '../app/apiClient'
import { notifyLoginStateChanged } from '../core/loginEvents'
import type { HuyaMessageOutcome } from '../core/huyaMessage'
import { HuyaComposer } from './HuyaComposer'

const authenticated = { loggedIn: true, canSend: true, loginState: 'authenticated' as const, uid: '54321', nickname: '虎牙测试号', message: '可发送普通文字弹幕' }

beforeEach(() => {
  vi.spyOn(apiClient, 'getHuyaSendState').mockResolvedValue({ ok: true, value: authenticated })
  vi.spyOn(apiClient, 'sendHuyaMessage').mockResolvedValue({ ok: true, value: { status: 'accepted', message: '虎牙已接收，等待直播间确认。不会自动重发。', nextAllowedAt: null } })
  vi.spyOn(apiClient, 'subscribeEmbeddedLogin').mockReturnValue(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function mount() {
  const onLogin = vi.fn()
  const view = render(<HuyaComposer room="huya:660000" connected onLogin={onLogin} />)
  const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
  await waitFor(() => expect(input).toBeEnabled())
  return { ...view, input, onLogin, send: screen.getByRole('button', { name: '发送' }) }
}

describe('explicit Huya message composer', () => {
  it('offers relogin when the verified Huya account lacks send cookies', async () => {
    const onLogin = vi.fn()
    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({
      ok: true,
      value: {
        ...authenticated,
        canSend: false,
        message: '虎牙发送凭据未通过域名作用域校验或不完整，请使用内置登录、浏览器数据库导入或 Netscape/完整 JSON 导入后重试',
        detail: { code: 'huya-send-cookie-unavailable' },
      },
    })
    render(<HuyaComposer room="huya:660000" connected onLogin={onLogin} />)
    await screen.findByText(/域名作用域校验/)
    expect(screen.getByRole('textbox')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重新登录虎牙' }))
    expect(onLogin).toHaveBeenCalledOnce()
    expect(apiClient.sendHuyaMessage).not.toHaveBeenCalled()
  })

  it('coalesces automatic focus reads while explicit refresh reads current identity', async () => {
    const { input } = await mount()
    for (let index = 0; index < 6; index++) {
      fireEvent(window, new Event('focus'))
      fireEvent.focus(input)
    }
    expect(apiClient.getHuyaSendState).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await waitFor(() => expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(2))
    expect(apiClient.getHuyaSendState).toHaveBeenLastCalledWith(true)
    expect(apiClient.sendHuyaMessage).not.toHaveBeenCalled()
  })

  it('preserves draft across transient unavailable/expired states and clears on account switch', async () => {
    const { input } = await mount()
    fireEvent.change(input, { target: { value: '赛事加油' } })

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: { loggedIn: false, canSend: false, loginState: 'unavailable', message: '网络暂时无法核对虎牙账号' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await screen.findByText('网络暂时无法核对虎牙账号')
    expect(input).toBeDisabled()
    expect(input).toHaveValue('赛事加油')
    expect(screen.queryByRole('button', { name: '登录虎牙' })).toBeNull()

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: { loggedIn: false, canSend: false, loginState: 'expired', message: '虎牙登录状态已失效，请重新登录' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await screen.findByText('虎牙登录状态已失效，请重新登录')
    expect(input).toHaveValue('赛事加油')
    expect(screen.getByRole('button', { name: '重新登录虎牙' })).toBeInTheDocument()

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: { ...authenticated, uid: '98765', nickname: '新虎牙号' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await waitFor(() => expect(input).toBeEnabled())
    expect(input).toHaveValue('')
  })

  it('refreshes automatically on Huya login-state-changed events while ignoring unrelated platform events', async () => {
    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: { loggedIn: false, canSend: false, loginState: 'signed-out', message: '登录虎牙后可发送弹幕' } })
    const onLogin = vi.fn()
    render(<HuyaComposer room="huya:660000" connected onLogin={onLogin} />)
    await screen.findByText('登录虎牙后可发送弹幕')
    expect(screen.getByRole('textbox')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '登录虎牙' }))
    expect(onLogin).toHaveBeenCalledOnce()

    notifyLoginStateChanged(['douyin'], 'login')
    await Promise.resolve()
    expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(1)

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: authenticated })
    act(() => { notifyLoginStateChanged(['huya'], 'login') })
    await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled())
  })

  it('sends only on explicit submit, guards IME composition and enforces the 30-character limit', async () => {
    const { input, send } = await mount()
    expect(send).toBeDisabled()
    fireEvent.change(input, { target: { value: '测试' } })
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(apiClient.sendHuyaMessage).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)

    fireEvent.change(input, { target: { value: '长'.repeat(31) } })
    expect(send).toBeDisabled()
    expect(screen.getByText('请输入不超过 30 字的单行弹幕')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
    expect(apiClient.sendHuyaMessage).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: ' 精彩操作 😀 ' } })
    expect(screen.getByText('7/30')).toBeInTheDocument()
    fireEvent.click(send)
    await waitFor(() => expect(apiClient.sendHuyaMessage).toHaveBeenCalledExactlyOnceWith({
      room: 'huya:660000',
      expectedUid: '54321',
      text: '精彩操作 😀',
    }))
    await waitFor(() => expect(input).toHaveValue(''))
    expect(screen.getByRole('status')).toHaveTextContent('虎牙已接收')
  })

  it('ignores repeated Enter keypresses after waiting-user and preserves notice and cooldown across same-room reconnects', async () => {
    vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'waiting-user', message: '未能确认发送结果。不会自动重发。', nextAllowedAt: null },
    })
    const { rerender, input, send, onLogin } = await mount()
    fireEvent.change(input, { target: { value: '保留草稿' } })
    fireEvent.click(send)
    await screen.findByText('未能确认发送结果。不会自动重发。')
    expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', repeat: true })
    const buttonEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true, bubbles: true, cancelable: true })
    send.dispatchEvent(buttonEnter)
    expect(buttonEnter.defaultPrevented).toBe(true)
    expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

    rerender(<HuyaComposer room="huya:660000" connected={false} onLogin={onLogin} />)
    rerender(<HuyaComposer room="huya:660000" connected={true} onLogin={onLogin} />)
    act(() => { notifyLoginStateChanged(['huya'], 'login') })
    await waitFor(() => expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(3))
    expect(screen.getByText('未能确认发送结果。不会自动重发。')).toBeInTheDocument()
    expect(input).toHaveValue('保留草稿')

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({ ok: true, value: { loggedIn: false, canSend: false, loginState: 'signed-out', message: '登录虎牙后可发送弹幕' } })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await screen.findByText('登录虎牙后可发送弹幕')
    expect(screen.getByText('未能确认发送结果。不会自动重发。')).toBeInTheDocument()
    expect(input).toHaveValue('保留草稿')

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({ ok: true, value: { loggedIn: false, canSend: false, loginState: 'signed-out', message: '登录虎牙后可发送弹幕' } })
    act(() => { notifyLoginStateChanged(['huya'], 'logout') })
    await waitFor(() => expect(input).toHaveValue(''))
    expect(screen.queryByText('未能确认发送结果。不会自动重发。')).toBeNull()
  })

  it('prevents concurrent sends, preserves newer drafts and never auto-retries waiting-user outcomes', async () => {
    let resolve!: (result: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockReturnValue(new Promise(done => { resolve = done }))
    const { input, send } = await mount()
    fireEvent.change(input, { target: { value: '第一条' } })
    fireEvent.click(send)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

    fireEvent.change(input, { target: { value: '新草稿' } })
    await act(async () => resolve({ ok: true, value: { status: 'accepted', message: '虎牙已接收', nextAllowedAt: null } }))
    expect(input).toHaveValue('新草稿')

    vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'waiting-user', message: '未能确认发送结果。不会自动重发。', nextAllowedAt: Date.now() + 5000 },
    })
    fireEvent.click(send)
    await screen.findByText('未能确认发送结果。不会自动重发。')
    expect(input).toHaveValue('新草稿')
    await waitFor(() => expect(send).toBeDisabled())
    expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(2)
  })

  it('redacts sensitive details on failed IPC responses while keeping accepted notices plain', async () => {
    vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
      ok: false,
      code: 'internal-error',
      message: '发送失败',
      detail: { cookie: 'private-cookie', status: 503 },
    })
    const { input, send } = await mount()
    fireEvent.change(input, { target: { value: '草稿内容' } })
    fireEvent.click(send)
    fireEvent.click(await screen.findByRole('button', { name: '查看原始错误' }))
    const details = screen.getByRole('region', { name: '原始错误信息' })
    expect(JSON.parse(details.querySelector('code')!.textContent!)).toMatchObject({
      code: 'internal-error',
      detail: { cookie: '[redacted]', status: 503 },
    })
    expect(details.textContent).not.toContain('草稿内容')
  })
})
