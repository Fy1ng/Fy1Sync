import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient, type ApiResult } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { notifyLoginStateChanged } from '../core/loginEvents'
import type { HuyaMessageOutcome, HuyaSendState } from '../core/huyaMessage'
import { HuyaComposer } from './HuyaComposer'
import { DanmakuLaunchProvider, useDanmakuLaunch } from './danmakuLaunch'
import { useHuyaComposerController } from './huyaComposerContext'

const authenticated: HuyaSendState = {
  loggedIn: true,
  canSend: true,
  loginState: 'authenticated',
  accountEpoch: 1,
  nextAllowedAt: null,
  uid: '54321',
  nickname: '虎牙测试号',
  message: '可发送普通文字弹幕',
}

let featureListeners = new Set<(event: { topic: string; data: unknown }) => void>()

beforeEach(() => {
  featureListeners = new Set()
  vi.spyOn(apiClient, 'getHuyaSendState').mockResolvedValue({ ok: true, value: authenticated })
  vi.spyOn(apiClient, 'sendHuyaMessage').mockResolvedValue({
    ok: true,
    value: { status: 'accepted', message: '', nextAllowedAt: null, accountEpoch: 1, echoKey: 'echo-1' },
  })
  vi.spyOn(apiClient, 'subscribeEmbeddedLogin').mockReturnValue(() => {})
  vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation((listener) => {
    featureListeners.add(listener)
    return () => { featureListeners.delete(listener) }
  })
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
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

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({
      ok: true,
      value: { loggedIn: false, canSend: false, loginState: 'unavailable', accountEpoch: 1, nextAllowedAt: null, message: '网络暂时无法核对虎牙账号' },
    })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await screen.findByText('网络暂时无法核对虎牙账号')
    expect(input).toBeDisabled()
    expect(input).toHaveValue('赛事加油')
    expect(screen.queryByRole('button', { name: '登录虎牙' })).toBeNull()

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({
      ok: true,
      value: { loggedIn: false, canSend: false, loginState: 'expired', accountEpoch: 2, nextAllowedAt: null, message: '虎牙登录状态已失效，请重新登录' },
    })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await screen.findByText('虎牙登录状态已失效，请重新登录')
    expect(input).toHaveValue('赛事加油')
    expect(screen.getByRole('button', { name: '重新登录虎牙' })).toBeInTheDocument()

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({
      ok: true,
      value: { ...authenticated, accountEpoch: 3, uid: '98765', nickname: '新虎牙号' },
    })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await waitFor(() => expect(input).toBeEnabled())
    expect(input).toHaveValue('')
  })

  it('refreshes automatically on Huya login-state-changed events while ignoring unrelated platform events', async () => {
    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({
      ok: true,
      value: { loggedIn: false, canSend: false, loginState: 'signed-out', accountEpoch: 1, nextAllowedAt: null, message: '登录虎牙后可发送弹幕' },
    })
    const onLogin = vi.fn()
    render(<HuyaComposer room="huya:660000" connected onLogin={onLogin} />)
    await screen.findByText('登录虎牙后可发送弹幕')
    expect(screen.getByRole('textbox')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '登录虎牙' }))
    expect(onLogin).toHaveBeenCalledOnce()

    notifyLoginStateChanged(['douyin'], 'login')
    await Promise.resolve()
    expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(1)

    vi.mocked(apiClient.getHuyaSendState).mockResolvedValue({ ok: true, value: { ...authenticated, accountEpoch: 2 } })
    act(() => { notifyLoginStateChanged(['huya'], 'login') })
    await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled())
  })

  it('immediately invalidates canSend on higher huya-account epoch and discards stale state responses', async () => {
    let resolveStale!: (value: ApiResult<HuyaSendState>) => void
    const { input } = await mount()
    expect(input).toBeEnabled()

    // Trigger an explicit refresh that resolves slowly with an older epoch (1).
    vi.mocked(apiClient.getHuyaSendState).mockImplementationOnce(() => new Promise(done => { resolveStale = done }))
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))

    // Meanwhile main broadcasts epoch 2 (account invalidated) -> canSend disables immediately and refreshes.
    vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({
      ok: true,
      value: { loggedIn: false, canSend: false, loginState: 'expired', accountEpoch: 2, nextAllowedAt: null, message: '虎牙登录状态已失效，请重新登录' },
    })
    act(() => {
      for (const listener of featureListeners) listener({ topic: 'huya-account', data: { accountEpoch: 2 } })
    })
    expect(input).toBeDisabled()
    await screen.findByText('虎牙登录状态已失效，请重新登录')

    // Stale epoch 1 response arrives late -> must be discarded completely.
    await act(async () => {
      resolveStale({ ok: true, value: authenticated })
      await Promise.resolve()
    })
    expect(input).toBeDisabled()
    expect(screen.getByText('虎牙登录状态已失效，请重新登录')).toBeInTheDocument()
  })

  it('sends only on explicit submit, omits verbose success banner, guards IME and enforces 30-character limit', async () => {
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
      expectedEpoch: 1,
      text: '精彩操作 😀',
    }))
    await waitFor(() => expect(input).toHaveValue(''))
    // Accepted sends must NOT display the verbose confirmation banner.
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText(/虎牙已接收/)).toBeNull()
  })

  it('runs cooldown countdown independently of success banner and merges deadlines monotonically', async () => {
    const soon = Date.now() + 5_000
    vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
      ok: true,
      value: { status: 'accepted', message: '', nextAllowedAt: soon, accountEpoch: 1, echoKey: 'echo-cd' },
    })
    const { input, send } = await mount()
    fireEvent.change(input, { target: { value: '冷却测试' } })
    fireEvent.click(send)
    await waitFor(() => expect(input).toHaveValue(''))
    expect(screen.queryByRole('status')).toBeNull()
    expect(send).toHaveTextContent(/^[1-5]s$/)
    expect(document.querySelector('.say-meta')).not.toHaveTextContent(/[1-5]s/)

    // A refresh returning nextAllowedAt: null must NOT clear the active longer cooldown.
    vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({ ok: true, value: { ...authenticated, nextAllowedAt: null } })
    fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
    await waitFor(() => expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(2))
    expect(send).toHaveTextContent(/^[1-5]s$/)
    fireEvent.change(input, { target: { value: '冷却内' } })
    expect(send).toBeDisabled()
  })

  it('ignores repeated Enter keypresses after waiting-user, routes warning to top-right notice, and preserves restored draft across same-room reconnects', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    try {
      vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
        ok: true,
        value: { status: 'waiting-user', message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。', nextAllowedAt: null, accountEpoch: 1 },
      })
      const onLogin = vi.fn()
      const { rerender } = render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={onLogin} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      const send = screen.getByRole('button', { name: '发送' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '保留草稿' } })
      fireEvent.click(send)
      await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('不要重复发送'))).toBe(true))
      expect(screen.queryByRole('status')).toBeNull()
      expect(input).toHaveValue('保留草稿')
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', repeat: true })
      const buttonEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true, bubbles: true, cancelable: true })
      send.dispatchEvent(buttonEnter)
      expect(buttonEnter.defaultPrevented).toBe(true)
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

      rerender(<SessionProvider session={session}><HuyaComposer room="huya:660000" connected={false} onLogin={onLogin} /></SessionProvider>)
      rerender(<SessionProvider session={session}><HuyaComposer room="huya:660000" connected={true} onLogin={onLogin} /></SessionProvider>)
      act(() => { notifyLoginStateChanged(['huya'], 'login') })
      await waitFor(() => expect(apiClient.getHuyaSendState).toHaveBeenCalledTimes(3))
      expect(input).toHaveValue('保留草稿')

      vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({
        ok: true,
        value: { loggedIn: false, canSend: false, loginState: 'signed-out', accountEpoch: 1, nextAllowedAt: null, message: '登录虎牙后可发送弹幕' },
      })
      fireEvent.click(screen.getByRole('button', { name: '刷新账号' }))
      await screen.findByText('登录虎牙后可发送弹幕')
      expect(input).toHaveValue('保留草稿')

      vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({
        ok: true,
        value: { loggedIn: false, canSend: false, loginState: 'signed-out', accountEpoch: 2, nextAllowedAt: null, message: '登录虎牙后可发送弹幕' },
      })
      act(() => { notifyLoginStateChanged(['huya'], 'logout') })
      await waitFor(() => expect(input).toHaveValue(''))
    } finally {
      session.dispose()
    }
  })

  it('prevents concurrent sends, preserves newer drafts and never auto-retries waiting-user outcomes', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    try {
      let resolve!: (result: ApiResult<HuyaMessageOutcome>) => void
      vi.mocked(apiClient.sendHuyaMessage).mockReturnValueOnce(new Promise(done => { resolve = done }))
      render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      const send = screen.getByRole('button', { name: '发送' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '第一条' } })
      fireEvent.click(send)
      expect(input).toHaveValue('')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledOnce()

      fireEvent.change(input, { target: { value: '新草稿' } })
      await act(async () => resolve({ ok: true, value: { status: 'accepted', message: '', nextAllowedAt: null, accountEpoch: 1 } }))
      expect(input).toHaveValue('新草稿')

      vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
        ok: true,
        value: { status: 'waiting-user', message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。', nextAllowedAt: Date.now() + 5000, accountEpoch: 1 },
      })
      fireEvent.click(send)
      await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('不要重复发送'))).toBe(true))
      expect(input).toHaveValue('新草稿')
      await waitFor(() => expect(send).toBeDisabled())
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(2)
    } finally {
      session.dispose()
    }
  })

  it('redacts sensitive details on failed IPC responses in top-right Session notice while keeping accepted sends silent', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    try {
      vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
        ok: false,
        code: 'internal-error',
        message: '发送失败',
        detail: { cookie: 'private-cookie', status: 503 },
      })
      render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      const send = screen.getByRole('button', { name: '发送' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '草稿内容' } })
      fireEvent.click(send)
      await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '发送失败')).toBe(true))
      const notice = session.snapshot.notices.find(n => n.text === '发送失败')!
      expect(notice.detail).toMatchObject({
        code: 'internal-error',
        detail: { cookie: '[redacted]', status: 503 },
      })
      expect(JSON.stringify(notice.detail)).not.toContain('草稿内容')
      expect(input).toHaveValue('草稿内容')
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      session.dispose()
    }
  })

  it('shows optimistic Huya message at 0ms in Session chat+overlay, keeps accepted feedback silent, updates verified nickname, and retracts with top-right warning on failure', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    let resolveSend!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveSend = done }))

    try {
      render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(input).toBeEnabled())

      fireEvent.change(input, { target: { value: '零毫秒乐观发送' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))

      // Before IPC resolves: draft cleared immediately, already visible in chatHistory and drainDanmaku at 0ms!
      expect(input).toHaveValue('')
      expect(session.chatHistory()).toMatchObject([{ text: '零毫秒乐观发送', user: '虎牙测试号', optimistic: true, optimisticHuya: true }])
      expect(session.drainDanmaku()).toMatchObject([{ text: '零毫秒乐观发送', optimistic: true, optimisticHuya: true }])

      // Resolve accepted with empty message and verified nickname: silent, sender label updates.
      await act(async () => {
        resolveSend({
          ok: true,
          value: { status: 'accepted', message: '', nextAllowedAt: null, accountEpoch: 1, echoKey: 'ek-ui-1', nickname: '回执新昵称' },
        })
        await Promise.resolve()
      })
      expect(screen.queryByText(/等待直播间确认/)).toBeNull()
      expect(screen.queryByText(/不会自动重发/)).toBeNull()
      expect(session.snapshot.notices).toHaveLength(0)
      expect(screen.getByText('以 回执新昵称 发送')).toBeInTheDocument()

      // Failed send retracts optimistic item immediately, restores draft, and emits top-right warn notice.
      vi.mocked(apiClient.sendHuyaMessage).mockResolvedValueOnce({
        ok: true,
        value: { status: 'failed', message: '发送失败', nextAllowedAt: null, accountEpoch: 1 },
      })
      fireEvent.change(input, { target: { value: '失败需撤回' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      await waitFor(() => expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '发送失败')).toBe(true))
      expect(session.chatHistory().find(m => m.text === '失败需撤回')).toBeUndefined()
      expect(input).toHaveValue('失败需撤回')

      // Epoch advance mid-flight merges global cooldown & retracts temp row while rejecting stale old-epoch notice write!
      let resolveInFlight!: (value: ApiResult<HuyaMessageOutcome>) => void
      vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveInFlight = done }))
      vi.mocked(apiClient.getHuyaSendState).mockResolvedValueOnce({
        ok: true,
        value: { loggedIn: false, canSend: false, loginState: 'expired', accountEpoch: 2, nextAllowedAt: null, message: '虎牙登录状态已失效，请重新登录' },
      })
      fireEvent.change(input, { target: { value: '在途撤销防重测试' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      expect(session.chatHistory().find(m => m.text === '在途撤销防重测试')).toBeDefined()

      // Account epoch advances to 2 before the in-flight send returns.
      act(() => {
        for (const listener of featureListeners) listener({ topic: 'huya-account', data: { accountEpoch: 2 } })
      })
      await screen.findByText('虎牙登录状态已失效，请重新登录')

      const futureCooldown = Date.now() + 4_500
      await act(async () => {
        resolveInFlight({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '旧代次迟到提示，不得覆盖新代次状态',
            nextAllowedAt: futureCooldown,
            accountEpoch: 1,
          },
        })
        await Promise.resolve()
      })
      expect(session.snapshot.notices.some(n => n.text.includes('旧代次迟到提示'))).toBe(false)
      expect(session.huyaNextAllowedAt).toBe(futureCooldown)
      expect(session.chatHistory().find(m => m.text === '在途撤销防重测试')).toBeUndefined()
    } finally {
      session.dispose()
    }
  })

  it('propagates in-flight cooldown countdown, submit guard, and top-right warning when closing and reopening the same-room drawer', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    let resolveInFlight!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveInFlight = done }))
    try {
      const firstMount = render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const firstInput = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(firstInput).toBeEnabled())
      fireEvent.change(firstInput, { target: { value: '重开抽屉防重' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(1)

      // User closes and reopens the same-room drawer BEFORE the first send returns; pending lock still blocks duplicate sends!
      firstMount.unmount()
      render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const secondInput = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(secondInput).toBeEnabled())
      fireEvent.change(secondInput, { target: { value: '在途禁发' } })
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()

      // Now the first (unmounted) send resolves with waiting-user + active cooldown.
      const futureCooldown = Date.now() + 4_500
      await act(async () => {
        resolveInFlight({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '未能确认发送结果。请先到官方直播间核对，不要重复发送。',
            nextAllowedAt: futureCooldown,
            accountEpoch: 1,
          },
        })
        await Promise.resolve()
      })

      // Session MUST surface the top-right warning, button countdown, and block sending!
      expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('不要重复发送'))).toBe(true)
      const cooldownButton = screen.getByRole('button', { name: /^[1-5]s$/ })
      expect(cooldownButton).toBeDisabled()
      expect(document.querySelector('.say-meta')).not.toHaveTextContent(/[1-5]s/)
      fireEvent.change(secondInput, { target: { value: '冷却期禁发' } })
      expect(cooldownButton).toBeDisabled()
      fireEvent.keyDown(secondInput, { key: 'Enter' })
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(1)

      // Switching away from huya:660000 and returning to huya:660000 MUST reject a late stale send notice from the old visit!
      let resolveStaleVisit!: (value: ApiResult<HuyaMessageOutcome>) => void
      vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveStaleVisit = done }))
      ;(session as unknown as { huyaNextAllowedAtValue: number | null }).huyaNextAllowedAtValue = null
      cleanup()
      const visit1 = render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const v1Input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(v1Input).toBeEnabled())
      fireEvent.change(v1Input, { target: { value: '旧访问发送' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))

      // Leave huya:660000 -> join huya:770000 -> come back to huya:660000 while keeping visit1 MOUNTED.
      act(() => {
        session.connectDanmaku('huya:770000')
        session.connectDanmaku('huya:660000')
      })
      await act(async () => {
        resolveStaleVisit({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '旧访问迟到提示，不应出现在新访问中',
            nextAllowedAt: null,
            accountEpoch: 1,
          },
        })
        await Promise.resolve()
      })
      expect(session.snapshot.notices.some(n => n.text.includes('旧访问迟到提示'))).toBe(false)
      visit1.unmount()

      // Closing drawer -> epoch advances while closed -> late old send resolves -> MUST NOT alert!
      let resolveClosedEpoch!: (value: ApiResult<HuyaMessageOutcome>) => void
      vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveClosedEpoch = done }))
      const visit2 = render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const v2Input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(v2Input).toBeEnabled())
      fireEvent.change(v2Input, { target: { value: '关抽屉后切epoch' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      visit2.unmount()

      act(() => { session.advanceHuyaAccountEpoch(2) })
      await act(async () => {
        resolveClosedEpoch({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '关抽屉旧epoch迟到提示',
            nextAllowedAt: null,
            accountEpoch: 1,
          },
        })
        await Promise.resolve()
      })
      expect(session.snapshot.notices.some(n => n.text.includes('关抽屉旧epoch迟到提示'))).toBe(false)
    } finally {
      session.dispose()
    }
  })

  it('loads Huya room colors, disables locked swatches, and forwards selected non-default color', async () => {
    vi.spyOn(apiClient, 'getHuyaDanmakuColors').mockResolvedValueOnce({
      ok: true,
      value: {
        platform: 'huya',
        room: 'huya:660000',
        verified: true,
        defaultColor: -1,
        options: [
          { value: -1, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
          { value: 0x66ff99, name: '荧光绿', hex: '#66ff99', unlocked: true, group: '粉丝牌' },
          { value: 0xffcc00, name: '璀璨金', hex: '#ffcc00', unlocked: false, group: '粉丝牌', hint: '需本房间粉丝牌 18 级' },
        ],
        checkedAt: Date.now(),
      },
    })
    const { input, send } = await mount()
    fireEvent.click(screen.getByRole('button', { name: '弹幕颜色' }))
    const unlockedSwatch = await screen.findByRole('button', { name: '荧光绿' })
    const lockedSwatch = screen.getByRole('button', { name: '璀璨金（需本房间粉丝牌 18 级）' })
    expect(lockedSwatch).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(lockedSwatch)
    expect(lockedSwatch).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(unlockedSwatch)
    expect(input.style.color).toBe('rgb(102, 255, 153)')
    fireEvent.change(input, { target: { value: '彩色虎牙' } })
    fireEvent.click(send)
    await waitFor(() => expect(apiClient.sendHuyaMessage).toHaveBeenCalledExactlyOnceWith({
      room: 'huya:660000',
      expectedUid: '54321',
      expectedEpoch: 1,
      text: '彩色虎牙',
      color: 0x66ff99,
    }))
  })

  it('surfaces warning toast and restores draft when verify-cookie-failed bumps accountEpoch before IPC resolves', async () => {
    const session = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    session.connectDanmaku('huya:660000')
    let resolveVerifyFailed!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveVerifyFailed = done }))
    vi.mocked(apiClient.getHuyaSendState)
      .mockResolvedValueOnce({ ok: true, value: authenticated })
      .mockResolvedValue({ ok: true, value: { ...authenticated, accountEpoch: 2 } })
    try {
      render(
        <SessionProvider session={session}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '校验失败保留草稿' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(1)

      // Server revokeAuth({ bumpEpoch: true }) pushes huya-account epoch=2 BEFORE sendHuyaMessage resolves.
      await act(async () => {
        session.advanceHuyaAccountEpoch(2)
        await Promise.resolve()
      })
      await act(async () => {
        resolveVerifyFailed({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '虎牙发送通道未确认登录，请刷新账号或重新登录。',
            nextAllowedAt: null,
            accountEpoch: 2,
            diagnostic: { reason: 'verify-cookie-failed', validateCode: 1 },
          },
        })
        await Promise.resolve()
      })

      expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('未确认登录'))).toBe(true)
      expect(input).toHaveValue('校验失败保留草稿')
    } finally {
      session.dispose()
    }
  })

  it('suppresses stale external re-login waiting-user outcomes in both ChatDrawer and QuickDanmakuBar', async () => {
    // 1) ChatDrawer path: Start window begins re-login (epoch -> 2), Player's old-epoch send returns waiting-user without revocation diagnostic.
    const drawerSession = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    drawerSession.connectDanmaku('huya:660000')
    let resolveDrawerSend!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveDrawerSend = done }))
    vi.mocked(apiClient.getHuyaSendState)
      .mockResolvedValueOnce({ ok: true, value: authenticated })
      .mockResolvedValue({ ok: true, value: { ...authenticated, canSend: false, loginState: 'authenticating', accountEpoch: 2 } })
    try {
      render(
        <SessionProvider session={drawerSession}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '外部重登不应恢复' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))

      await act(async () => {
        drawerSession.advanceHuyaAccountEpoch(2)
        await Promise.resolve()
      })
      await act(async () => {
        resolveDrawerSend({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '虎牙正在重新登录，请等待登录完成。',
            nextAllowedAt: null,
            accountEpoch: 2,
          },
        })
        await Promise.resolve()
      })
      expect(drawerSession.snapshot.notices.some(n => n.text.includes('正在重新登录'))).toBe(false)
      expect(input).toHaveValue('')
    } finally {
      cleanup()
      drawerSession.dispose()
    }

    // 2) QuickDanmakuBar path (clearOnDispatch: true): external re-login race must NOT recreate uncertain recovery prompt or toast.
    const quickSession = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    quickSession.connectDanmaku('huya:660000')
    let resolveQuickSend!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveQuickSend = done }))
    vi.mocked(apiClient.getHuyaSendState)
      .mockResolvedValueOnce({ ok: true, value: authenticated })
      .mockResolvedValue({ ok: true, value: { ...authenticated, canSend: false, loginState: 'authenticating', accountEpoch: 2 } })
    const uncertainCalls: unknown[] = []
    const probe: {
      composer: ReturnType<typeof useHuyaComposerController> | null
      launch: ReturnType<typeof useDanmakuLaunch>
    } = { composer: null, launch: null }
    function QuickProbe() {
      const composer = useHuyaComposerController({ room: 'huya:660000', connected: true })
      const launch = useDanmakuLaunch()
      probe.composer = composer
      probe.launch = launch
      if (launch) {
        launch.registerQuickBar({
          getTargetRect: () => null,
          prepareForReturn: () => null,
          onBoomerangLanded: () => {},
          onUncertainOutcome: (notice) => { uncertainCalls.push(notice) },
        })
      }
      return null
    }
    try {
      render(
        <SessionProvider session={quickSession}>
          <DanmakuLaunchProvider>
            <QuickProbe />
          </DanmakuLaunchProvider>
        </SessionProvider>,
      )
      await waitFor(() => expect(probe.composer?.editable).toBe(true))
      act(() => { probe.composer!.setDraft('快捷栏重登竞态') })
      let sendPromise!: Promise<boolean>
      act(() => { sendPromise = probe.composer!.sendDraft({ clearOnDispatch: true }) })
      expect(apiClient.sendHuyaMessage).toHaveBeenCalledTimes(2)

      await act(async () => {
        quickSession.advanceHuyaAccountEpoch(2)
        await Promise.resolve()
      })
      await act(async () => {
        resolveQuickSend({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '虎牙正在重新登录，请等待登录完成。',
            nextAllowedAt: null,
            accountEpoch: 2,
          },
        })
        await sendPromise
      })
      expect(quickSession.snapshot.notices.some(n => n.text.includes('正在重新登录'))).toBe(false)
      expect(uncertainCalls).toHaveLength(0)
      expect(probe.launch?.getRecovery()).toBeNull()
      expect(probe.composer?.draft).toBe('')
    } finally {
      cleanup()
      quickSession.dispose()
    }
  })

  it('surfaces warning toast and preserves draft/recovery when send-auth-rejected bumps accountEpoch before IPC resolves', async () => {
    // 1) ChatDrawer path
    const drawerSession = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    drawerSession.connectDanmaku('huya:660000')
    let resolveDrawerSend!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveDrawerSend = done }))
    vi.mocked(apiClient.getHuyaSendState)
      .mockResolvedValueOnce({ ok: true, value: authenticated })
      .mockResolvedValue({ ok: true, value: { ...authenticated, canSend: false, loginState: 'expired', accountEpoch: 2 } })
    try {
      render(
        <SessionProvider session={drawerSession}>
          <HuyaComposer room="huya:660000" connected onLogin={() => {}} />
        </SessionProvider>,
      )
      const input = screen.getByRole('textbox', { name: '虎牙弹幕内容' })
      await waitFor(() => expect(input).toBeEnabled())
      fireEvent.change(input, { target: { value: '回执撤销保留草稿' } })
      fireEvent.click(screen.getByRole('button', { name: '发送' }))

      await act(async () => {
        drawerSession.advanceHuyaAccountEpoch(2)
        await Promise.resolve()
      })
      await act(async () => {
        resolveDrawerSend({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '虎牙发送接口未确认登录，请刷新账号状态。',
            nextAllowedAt: null,
            accountEpoch: 2,
            diagnostic: { reason: 'send-auth-rejected', platformCode: 1003 },
          },
        })
        await Promise.resolve()
      })
      expect(drawerSession.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('发送接口未确认登录'))).toBe(true)
      expect(input).toHaveValue('回执撤销保留草稿')
    } finally {
      cleanup()
      drawerSession.dispose()
    }

    // 2) QuickDanmakuBar path (clearOnDispatch: true)
    const quickSession = new Session({
      createSampler: () => null,
      storage: { getItem: () => null, setItem() {} },
    })
    quickSession.connectDanmaku('huya:660000')
    let resolveQuickSend!: (value: ApiResult<HuyaMessageOutcome>) => void
    vi.mocked(apiClient.sendHuyaMessage).mockImplementationOnce(() => new Promise(done => { resolveQuickSend = done }))
    vi.mocked(apiClient.getHuyaSendState)
      .mockResolvedValueOnce({ ok: true, value: authenticated })
      .mockResolvedValue({ ok: true, value: { ...authenticated, canSend: false, loginState: 'expired', accountEpoch: 2 } })
    const uncertainCalls: unknown[] = []
    const probe: {
      composer: ReturnType<typeof useHuyaComposerController> | null
      launch: ReturnType<typeof useDanmakuLaunch>
    } = { composer: null, launch: null }
    function QuickProbe() {
      const composer = useHuyaComposerController({ room: 'huya:660000', connected: true })
      const launch = useDanmakuLaunch()
      probe.composer = composer
      probe.launch = launch
      if (launch) {
        launch.registerQuickBar({
          getTargetRect: () => null,
          prepareForReturn: () => null,
          onBoomerangLanded: () => {},
          onUncertainOutcome: (notice) => { uncertainCalls.push(notice) },
        })
      }
      return null
    }
    try {
      render(
        <SessionProvider session={quickSession}>
          <DanmakuLaunchProvider>
            <QuickProbe />
          </DanmakuLaunchProvider>
        </SessionProvider>,
      )
      await waitFor(() => expect(probe.composer?.editable).toBe(true))
      act(() => { probe.composer!.setDraft('快捷栏回执撤销') })
      let sendPromise!: Promise<boolean>
      act(() => { sendPromise = probe.composer!.sendDraft({ clearOnDispatch: true }) })

      await act(async () => {
        quickSession.advanceHuyaAccountEpoch(2)
        await Promise.resolve()
      })
      await act(async () => {
        resolveQuickSend({
          ok: true,
          value: {
            status: 'waiting-user',
            message: '虎牙发送接口未确认登录，请刷新账号状态。',
            nextAllowedAt: null,
            accountEpoch: 2,
            diagnostic: { reason: 'send-auth-rejected', platformCode: 1003 },
          },
        })
        await sendPromise
      })
      expect(quickSession.snapshot.notices.some(n => n.kind === 'warn' && n.text.includes('发送接口未确认登录'))).toBe(true)
      expect(uncertainCalls.length).toBeGreaterThan(0)
      expect(probe.launch?.getRecovery()?.text).toBe('快捷栏回执撤销')
    } finally {
      cleanup()
      quickSession.dispose()
    }
  })
})
