import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { notifyLoginStateChanged, subscribeLoginStateChanged } from '../core/loginEvents'
import { pluginHost } from '../plugins/pluginHost'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { Intake } from './Intake'
import { BrowserLoginImportProvider } from './login/BrowserLoginImport'
import { SourceLoaderProvider } from './sources'

const sessions: Session[] = []
let signedIn = false
let youtubeSignedIn = false

function mount(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  vi.spyOn(session, 'loadSource').mockResolvedValue(undefined)
  render(<SessionProvider session={session}><SourceLoaderProvider>
    <Intake onClose={() => {}} onSchedule={() => {}} />
  </SourceLoaderProvider></SessionProvider>)
  return session
}

const stepDown = { ok: true as const, value: { ok: true as const, stream: {
  platform: 'douyu' as const, kind: 'hls' as const, url: 'app://app/media/douyu', label: '斗鱼 6979222',
  channel: '6979222', sourceRoom: '6979222', requiresProxy: false, quality: '4', qualities: [{ id: '0', label: '原画' }, { id: '4', label: '蓝光' }],
} } }

beforeEach(() => {
  signedIn = false
  youtubeSignedIn = false
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'loginStatus') return { ok: true, value: { douyu: { loggedIn: signedIn }, youtube: { loggedIn: youtubeSignedIn }, twitch: { loggedIn: signedIn }, bilibili: { loggedIn: signedIn }, huya: { loggedIn: signedIn } } }
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function addDouyuRoom(): Promise<void> {
  fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
  const field = screen.getByLabelText('直播间链接')
  fireEvent.change(field, { target: { value: '6979222' } })
  fireEvent.click(screen.getByRole('radio', { name: '斗鱼' }))
  fireEvent.submit(field.closest('form')!)
}

describe('the login offer on the intake screen', () => {
  it('offers a Douyu login when the room came back below 原画, and reloads after it', async () => {
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue(stepDown)
    const login = vi.spyOn(apiClient, 'login').mockImplementation(async () => { signedIn = true; return { ok: true, value: { cookieCount: 4, authKeysPresent: ['acf_uid'] } } })
    mount()
    await addDouyuRoom()
    const offer = await screen.findByText('登录后可尝试原画')
    fireEvent.click(offer.parentElement!.querySelector('button')!)
    await waitFor(() => expect(login).toHaveBeenCalledWith('douyu'))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]![0]).toBe('6979222')
    expect(resolve.mock.calls[1]![2]).toBe('commentary')
  })

  it('says nothing to someone already signed in, or when 原画 came back', async () => {
    signedIn = true
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue(stepDown)
    mount()
    await addDouyuRoom()
    await waitFor(() => expect(resolve).toHaveBeenCalled())
    await new Promise((done) => setTimeout(done, 20))
    expect(screen.queryByText(/可尝试原画/)).toBeNull()

    cleanup()
    signedIn = false
    resolve.mockResolvedValue({ ok: true, value: { ok: true, stream: { ...stepDown.value.stream, quality: '0' } } })
    mount()
    await addDouyuRoom()
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    await new Promise((done) => setTimeout(done, 20))
    expect(screen.queryByText(/可尝试原画/)).toBeNull()
  })

  it('prompts YouTube login immediately before resolving when signed out, avoiding misleading bot/network errors', async () => {
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'restricted', reason: 'bot-check', message: 'YouTube 要求验证不是机器人，当前网络暂时不能观看', hint: '换一个代理节点，或稍后重试',
    } } })
    const login = vi.spyOn(apiClient, 'login').mockImplementation(async () => {
      youtubeSignedIn = true
      return { ok: true, value: { cookieCount: 4, authKeysPresent: ['LOGIN_INFO'] } }
    })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByText(/观看 YouTube 直播需要先登录 YouTube 账号/)).toBeInTheDocument()
    const loginBtn = screen.getByRole('button', { name: '登录 YouTube 并重试' })
    expect(loginBtn).toBeInTheDocument()
    expect(screen.queryByText(/机器人|代理节点|网络环境/)).toBeNull()
    expect(screen.queryByRole('button', { name: '网络设置' })).toBeNull()
    expect(screen.queryByRole('button', { name: '更新 yt-dlp 并重试' })).toBeNull()
    expect(resolve).not.toHaveBeenCalled()

    // Signing in immediately proceeds to resolve the exact requested YouTube URL.
    fireEvent.click(loginBtn)
    await waitFor(() => expect(login).toHaveBeenCalledWith('youtube'))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect(resolve.mock.calls[0]![0]).toBe('https://www.youtube.com/watch?v=abcdefghijk')
  })

  it('offers a fresh login, not a first one, when a signed-in YouTube account is refused', async () => {
    youtubeSignedIn = true
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'restricted', reason: 'bot-check', message: 'YouTube 要求验证不是机器人, 当前网络暂时不能观看.', hint: '换一个代理节点, 或稍后重试.',
    } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByRole('button', { name: '重新登录 YouTube 并重试' })).toBeInTheDocument()
  })

  it('surfaces invalidated YouTube login wording, refreshes login status, and offers re-login without anonymous retry', async () => {
    youtubeSignedIn = true
    const resolve = vi.spyOn(apiClient, 'resolve').mockImplementation(async () => {
      // Simulate backend clearing expired YouTube cookies during resolve before returning cookies-invalidated.
      youtubeSignedIn = false
      return { ok: true, value: { ok: false, failure: {
        code: 'restricted',
        reason: 'cookies-invalidated',
        message: 'YouTube 登录状态已失效，请重新登录',
        hint: '如从日常浏览器导入，浏览器后台轮换会使登录态失效，建议使用独立窗口登录',
      } } }
    })
    const statusSpy = vi.spyOn(apiClient, 'loginStatus')
    const events: Array<{ platforms?: readonly string[]; action?: string }> = []
    const release = subscribeLoginStateChanged(change => events.push(change))
    try {
      mount()
      fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
      const field = screen.getByLabelText('直播间链接')
      fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
      fireEvent.submit(field.closest('form')!)
      expect(await screen.findByText(/YouTube 登录状态已失效，请重新登录/)).toBeInTheDocument()
      expect(screen.getByText(/浏览器后台轮换会使登录态失效/)).toBeInTheDocument()
      expect(await screen.findByRole('button', { name: '登录 YouTube 并重试' })).toBeInTheDocument()
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(statusSpy).toHaveBeenCalled()
      await waitFor(() => expect(events).toContainEqual({ platforms: ['youtube'], action: 'logout' }))
    } finally { release() }
  })

  it('does not broadcast a YouTube logout event on stale cookies-invalidated when loginStatus is already signed in', async () => {
    youtubeSignedIn = true
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'restricted',
      reason: 'cookies-invalidated',
      message: 'YouTube 登录状态已失效，请重新登录',
    } } })
    const events: Array<{ platforms?: readonly string[]; action?: string }> = []
    const release = subscribeLoginStateChanged(change => events.push(change))
    try {
      mount()
      fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
      const field = screen.getByLabelText('直播间链接')
      fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
      fireEvent.submit(field.closest('form')!)
      expect(await screen.findByText(/YouTube 登录状态已失效，请重新登录/)).toBeInTheDocument()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(events).toEqual([])
    } finally { release() }
  })

  it('offers no login for a region refusal, which signing in cannot lift', async () => {
    youtubeSignedIn = true
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'restricted', reason: 'geo-restricted', message: '此直播在当前网络所在的地区不可观看.',
    } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByText('此直播在当前网络所在的地区不可观看.')).toBeInTheDocument()
    await new Promise((done) => setTimeout(done, 20))
    expect(screen.queryByText(/并重试|可尝试原画/)).toBeNull()
  })

  it('offers and invokes bilibili sign-in for an explicit authentication refusal, while never prompting login for Huya streams', async () => {
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: false, failure: {
      code: 'login-required', message: '平台要求登录后观看.',
    } } })
    const login = vi.spyOn(apiClient, 'login').mockResolvedValue({ ok: false, code: 'login-cancelled', message: '登录已取消' })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/21452505' } })
    fireEvent.submit(field.closest('form')!)
    fireEvent.click(await screen.findByRole('button', { name: '登录哔哩哔哩并重试' }))
    await waitFor(() => expect(login).toHaveBeenCalledWith('bilibili'))
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('登录已取消')).toBeNull()

    cleanup()
    resolve.mockResolvedValue({ ok: true, value: { ok: true, stream: {
      ...stepDown.value.stream,
      platform: 'huya',
      label: '虎牙 660000',
      channel: '660000',
      sourceRoom: '660000',
      quality: '8000',
      qualities: [{ id: '0', label: '原画' }, { id: '8000', label: '蓝光 8M' }],
      notes: ['虎牙拒绝播放 原画，已自动切换为 蓝光 8M'],
    } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const huyaField = screen.getByLabelText('直播间链接')
    fireEvent.change(huyaField, { target: { value: 'https://www.huya.com/660000' } })
    fireEvent.submit(huyaField.closest('form')!)
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    await new Promise((done) => setTimeout(done, 20))
    expect(screen.queryByRole('button', { name: /登录虎牙/ })).toBeNull()
    expect(screen.queryByText(/登录后可尝试原画/)).toBeNull()
  })

  it.each(['bilibili', 'huya'] as const)('does not call a quality fallback on %s an invalid login', async (platform) => {
    signedIn = true
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: true, value: { ok: true, stream: {
      ...stepDown.value.stream, platform, danmakuRoom: undefined,
    } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: platform === 'bilibili' ? 'https://live.bilibili.com/21452505' : 'https://www.huya.com/kpl' } })
    fireEvent.submit(field.closest('form')!)
    await waitFor(() => expect(apiClient.resolve).toHaveBeenCalled())
    expect(screen.queryByText(/登录.*并重试|可尝试原画/)).toBeNull()
  })

  it('automatically retries a login-blocked room when login state is imported or completed in settings', async () => {
    const resolve = vi.spyOn(apiClient, 'resolve')
      .mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'login-required', message: '平台要求登录后观看.' } } })
      .mockResolvedValueOnce({ ok: true, value: { ok: true, stream: { ...stepDown.value.stream, platform: 'bilibili', quality: '0' } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/21452505' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByRole('button', { name: '登录哔哩哔哩并重试' })).toBeInTheDocument()

    signedIn = true
    notifyLoginStateChanged(['bilibili'], 'import')

    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]![0]).toBe('https://live.bilibili.com/21452505')
  })

  it('offers Twitch re-authentication on expired Twitch login and retries automatically on browser import', async () => {
    signedIn = true
    const resolve = vi.spyOn(apiClient, 'resolve')
      .mockResolvedValueOnce({ ok: true, value: { ok: false, failure: { code: 'login-required', message: '平台要求登录或登录信息已失效' } } })
      .mockResolvedValueOnce({ ok: true, value: { ok: true, stream: { ...stepDown.value.stream, platform: 'twitch', quality: '1440p60' } } })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.twitch.tv/pgl' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByRole('button', { name: '重新登录 Twitch 并重试' })).toBeInTheDocument()

    notifyLoginStateChanged(['twitch'], 'import')
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]![0]).toBe('https://www.twitch.tv/pgl')
  })

  it('recommends Twitch login by default for anonymous Twitch streams to unlock top quality', async () => {
    signedIn = false
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'twitch',
          kind: 'hls',
          url: 'app://app/media/twitch',
          label: 'Twitch · pgl',
          channel: 'pgl',
          requiresProxy: false,
          quality: '1080p60',
          qualities: [{ id: '1080p60', label: '1080p60' }],
        },
      },
    })
    const login = vi.spyOn(apiClient, 'login').mockImplementation(async () => {
      signedIn = true
      return { ok: true, value: { cookieCount: 2, authKeysPresent: ['auth-token'] } }
    })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.twitch.tv/pgl' } })
    fireEvent.submit(field.closest('form')!)
    expect(await screen.findByText('登录后可获取最高清画质')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '登录 Twitch' }))
    await waitFor(() => expect(login).toHaveBeenCalledWith('twitch'))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
  })

  it('shows login and network buttons on the same row without raw-error toggle on signed-in YouTube bot-check', async () => {
    youtubeSignedIn = true
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: false,
        failure: {
          code: 'restricted',
          reason: 'bot-check',
          message: 'YouTube 要求验证不是机器人，当前网络暂时不能观看',
          hint: '换一个代理节点，或稍后重试',
        },
      },
    })
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    const loginBtn = await screen.findByRole('button', { name: '重新登录 YouTube 并重试' })
    const netBtn = screen.getByRole('button', { name: '网络设置' })
    expect(loginBtn.parentElement).toBe(netBtn.parentElement)
    expect(loginBtn.parentElement).toHaveClass('error-action-row')
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })

  it('surfaces a warning notice when Huya auto-downgrades after a 403 refusal during initial load', async () => {
    const note = '虎牙拒绝播放 蓝光10M，已自动切换为 蓝光 8M。请在官网确认该画质的观看权限'
    vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'huya',
          kind: 'hls',
          url: 'app://app/buffer/official/index.m3u8',
          label: '虎牙 123456',
          channel: '123456',
          sourceRoom: '123456',
          requiresProxy: false,
          quality: '8000',
          qualities: [{ id: '10000', label: '蓝光10M' }, { id: '8000', label: '蓝光 8M' }],
          notes: [note],
        },
      },
    })
    const session = mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.huya.com/123456' } })
    fireEvent.submit(field.closest('form')!)
    await waitFor(() => expect(session.flush().notices.some(entry => entry.kind === 'warn' && entry.text === note)).toBe(true))
  })

  it('places a working browser-import trigger next to YouTube pre-login and Twitch quality login offers and reloads after Twitch import', async () => {
    const profile = { id: 'e'.repeat(32), browser: 'edge' as const, browserName: 'Microsoft Edge', name: '个人', isDefault: true }
    vi.spyOn(apiClient, 'listBrowserImportProfiles').mockResolvedValue({ ok: true, value: { supported: true, profiles: [profile] } })
    vi.spyOn(apiClient, 'listDouyuAccounts').mockResolvedValue({ ok: true, value: { accounts: [], activeAccountId: null, revision: 0 } })
    vi.spyOn(apiClient, 'previewBrowserLogins').mockImplementation(async args => ({
      ok: true,
      value: {
        id: args.requestId,
        profile,
        expiresAt: Date.now() + 300000,
        accounts: [{ id: 't'.repeat(32), platform: 'twitch', state: 'ready', username: 'test-twitch', cookieCount: 2 }],
      },
    }))
    vi.spyOn(apiClient, 'importBrowserLogins').mockImplementation(async () => {
      signedIn = true
      return { ok: true, value: { outcomes: [{ platform: 'twitch', imported: true, message: '已导入账号' }] } }
    })
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'twitch',
          kind: 'hls',
          url: 'app://app/media/twitch',
          label: 'Twitch · pgl',
          channel: 'pgl',
          requiresProxy: false,
          quality: '1080p60',
          qualities: [{ id: '1080p60', label: '1080p60' }],
        },
      },
    })

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    vi.spyOn(session, 'loadSource').mockResolvedValue(undefined)
    render(
      <SessionProvider session={session}>
        <BrowserLoginImportProvider>
          <SourceLoaderProvider>
            <Intake onClose={() => {}} onSchedule={() => {}} />
          </SourceLoaderProvider>
        </BrowserLoginImportProvider>
      </SessionProvider>,
    )

    // 1. Anonymous YouTube shows 登录 YouTube 并重试 + 从浏览器导入 on the same error-action-row.
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    const ytLogin = await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    const ytImport = screen.getByRole('button', { name: '从浏览器导入' })
    expect(ytImport.parentElement).toBe(ytLogin.parentElement)
    expect(ytImport.parentElement).toHaveClass('error-action-row')

    // 2. Anonymous Twitch shows 从浏览器导入 next to 登录 Twitch and reloads after import succeeds.
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    fireEvent.change(field, { target: { value: 'https://www.twitch.tv/pgl' } })
    fireEvent.submit(field.closest('form')!)
    await screen.findByRole('button', { name: '登录 Twitch' })
    fireEvent.click(screen.getByRole('button', { name: '从浏览器导入' }))
    const dialog = await screen.findByRole('dialog', { name: '从浏览器导入 Twitch 账号' })
    await waitFor(() => expect(screen.getByRole('button', { name: '识别账号' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '识别账号' }))
    fireEvent.click(await screen.findByRole('button', { name: '导入账号' }))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(dialog).toBeInTheDocument()
  })

  it('shows auto-close and proxy-plugin guidance while YouTube standalone login is in progress, and blocks duplicate submit until login completes', async () => {
    let finishLogin!: () => void
    vi.spyOn(apiClient, 'login').mockImplementation(() => new Promise(resolve => {
      finishLogin = () => {
        youtubeSignedIn = true
        resolve({ ok: true, value: { cookieCount: 4, authKeysPresent: ['LOGIN_INFO'] } })
      }
    }))
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue(stepDown)
    mount()
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByLabelText('直播间链接')
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(field.closest('form')!)
    const loginBtn = await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    fireEvent.click(loginBtn)
    expect(await screen.findByRole('status')).toHaveTextContent('请在弹出的浏览器窗口中登录 YouTube，登录完成后将自动关闭窗口并继续载入')
    expect(screen.getByRole('status')).toHaveTextContent('独立窗口不加载浏览器代理插件')

    // Selecting the logging-in slot, typing, or trying to re-submit while login is in progress
    // must not clear the login hint or disrupt auto-reload.
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    fireEvent.change(field, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    expect(screen.getByRole('status')).toHaveTextContent('登录完成后将自动关闭窗口并继续载入')
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    fireEvent.submit(field.closest('form')!)
    expect(resolveSpy).not.toHaveBeenCalled()

    finishLogin()
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText(/独立窗口不加载浏览器代理插件/)).toBeNull())
  })
})
