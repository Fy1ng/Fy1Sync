import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { FeatureEvent } from '../../electron/featureContracts'
import type { PlatformLoginStatus } from '../../electron/login'
import type { DouyuAccountsSnapshot } from '../../server/douyu/types'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { apiClient } from '../app/apiClient'
import { forgetAll, remember } from '../app/remembered'
import { DEFAULT_SETTINGS, loadSettings } from '../app/settings'
import { SettingsSheet } from './SettingsSheet'
import { resetSavedRooms } from './savedRooms'
import { resetLiveNotices } from './douyu/followingNotices'
import { DEFAULT_MEDIA_NETWORK, MASKED_PROXY_PREFIX } from '../../server/mediaNetworkOptions'
import type { NetworkPreferenceState } from '../../electron/networkPreferences'
import type { HardwareAccelerationState } from '../../electron/startupGuard'

const anonymous: PlatformLoginStatus = { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null }
const accounts: DouyuAccountsSnapshot = { revision: 1, activeAccountId: 'default', accounts: [
  { id: 'default', label: '默认账号', active: true, busy: false, login: anonymous },
] }
const sessions: Session[] = []
const invoke = vi.fn(async (method: string): Promise<unknown> => {
  if (method === 'loginStatus') return { ok: true, value: { douyu: anonymous, bilibili: anonymous, huya: anonymous, youtube: anonymous, twitch: anonymous } }
  if (method === 'listDouyuAccounts') return { ok: true, value: accounts }
  if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: 'default', retainedRooms: [], currentRoom: null,
    runtime: { foreground: true, locked: false, suspended: false }, tasks: [1, 2].map(id => ({
      id: `paused-${id}`, accountId: 'default', room: '288016', kind: 'room-sign', policy: 'foreground',
      repeatMinutes: null, createdAt: 1, status: 'paused', reason: null, lastRunAt: null, nextRunAt: null, lastResult: null,
    })) } }
  if (method === 'login' || method === 'loginDouyuAccount') return { ok: false, code: 'login-cancelled', message: '已取消登录' }
  if (method === 'getCaptureState') return { ok: true, value: { settings: { enabled: false }, recordings: [], videoRecordings: [] } }
  if (method === 'listSavedRooms') return { ok: true, value: [] }
  if (method === 'getDouyuLiveNotifications') return { ok: true, value: { enabled: false, rooms: [], followedAccountId: null } }
  return { ok: true, value: {} }
})

beforeEach(() => {
  forgetAll()
  resetSavedRooms()
  resetLiveNotices()
  invoke.mockClear()
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'], subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
    subscribeDouyuAccounts: () => () => {}, subscribeDouyuTasks: () => () => {},
  } satisfies StreamSyncerBridge)
})
afterEach(() => {
  cleanup()
  resetSavedRooms()
  resetLiveNotices()
  for (const session of sessions.splice(0)) session.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mount(
  room: string | null = null,
  session?: Session,
  onClose: () => void = () => {},
  onOpenFavorites?: () => void,
): ReturnType<typeof render> & { session: Session } {
  const current = session ?? new Session({ createSampler: () => null })
  if (!session) sessions.push(current)
  const view = render(<SessionProvider session={current}><SettingsSheet target={{ section: 'general' }} room={room}
    onClose={onClose} onWatch={() => {}} onFill={() => {}} onOpenFavorites={onOpenFavorites} /></SessionProvider>)
  return { ...view, session: current }
}
function section(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分区' })).getByRole('tab', { name }))
}
function platform(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name }))
}

function generalPage(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name }))
}

function shortcutRow(action: string): ReturnType<typeof within> {
  return within(screen.getByRole('rowheader', { name: action }).closest('tr')!)
}

describe('playback diagnostics settings', () => {
  it('shows stall summaries in 关于与维护, collapses feedback by default, and auto-expands feedback on jump', async () => {
    const current = new Session({ createSampler: () => null })
    sessions.push(current)
    const initial = current.snapshot
    vi.spyOn(current, 'snapshot', 'get').mockReturnValue({ ...initial, playbackDiagnostics: {
      official: { durationMs: 2500, category: 'fetch', hint: '播放器未收到新数据', ongoing: false },
      commentary: { durationMs: 4100, category: 'playback', hint: '已收到数据但画面未更新', ongoing: true },
    } })
    const fallbackInvoke = invoke.getMockImplementation()
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getToolsStatus') {
        return { ok: true, value: {
          tools: [], fixturesAvailable: false, provider: { available: true, source: 'bundled' },
          update: { phase: 'idle', message: '', downloadedBytes: 0, totalBytes: 0 },
        } }
      }
      if (method === 'getOnlineUpdateState') {
        return { ok: true, value: {
          phase: 'idle', source: 'gitcode', availableSources: ['gitcode', 'github'], currentAppVersion: '0.9.0',
          checkedAt: null, message: '', application: {
            phase: 'unavailable', mode: 'full', fallbackReason: null, version: null, notes: null, downloadedBytes: 0, totalBytes: null, message: '',
          },
        } }
      }
      if (method === 'getFeedbackContext') {
        return { ok: true, value: {
          schemaVersion: 1, generatedAt: 1,
          app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', osRelease: '10.0.19045', packaged: true },
          acquisition: null,
          decoder: { mode: 'auto', directComposition: 'auto', hardwareAccelerationDisabled: false, hardwareAccelerationReason: null },
          network: { domesticRouting: 'direct', mediaRouting: 'platform', systemProxyType: 'direct', hasCustomProxy: false, hasPlatformProxy: false },
          login: { douyu: false, bilibili: false, huya: false, douyin: false, youtube: false, twitch: false },
          log: { available: false, text: '', truncated: false, lineCount: 0 },
        } }
      }
      return fallbackInvoke ? fallbackInvoke(method) : { ok: true, value: {} }
    })
    try {
      mount(null, current)
      expect(screen.queryByText(/最近卡顿/)).toBeNull()
      generalPage('关于与维护')
      const tools = within(screen.getByRole('region', { name: '取流工具' }))
      await tools.findByText('暂无取流工具')
      const diagDetails = tools.getByText('组件与诊断详情').closest('details') as HTMLDetailsElement | null
      expect(diagDetails?.open).toBe(true)
      expect(tools.getByText('画面最近卡顿').closest('div')).toHaveTextContent('2.5 秒，播放器未收到新数据')
      expect(tools.getByText('解说最近卡顿').closest('div')).toHaveTextContent('4.1 秒（尚未恢复），已收到数据但画面未更新')
      expect(tools.queryByRole('button', { name: '导出诊断报告' })).toBeNull()
      expect(tools.queryByRole('button', { name: '导出播放诊断' })).toBeNull()

      const feedbackSection = within(screen.getByRole('region', { name: '反馈问题' }))
      const feedbackDetails = feedbackSection.getByText('展开反馈表单与脱敏诊断日志').closest('details') as HTMLDetailsElement | null
      expect(feedbackDetails?.open).toBe(false)
      expect(feedbackSection.queryByLabelText('反馈内容预览')).toBeNull()

      generalPage('播放与对齐')
      expect(screen.queryByText(/最近卡顿/)).toBeNull()
      section('账号')
      const feedbackJump = screen.getByRole('button', { name: '反馈问题' })
      const closeButton = screen.getByRole('button', { name: '关闭' })
      expect(feedbackJump.closest('.sheet-head-actions')).not.toBeNull()
      expect(feedbackJump.nextElementSibling).toBe(closeButton)
      fireEvent.click(feedbackJump)
      const jumpedFeedback = within(screen.getAllByRole('region', { name: '反馈问题' })[0]!)
      expect(await jumpedFeedback.findByLabelText('反馈内容预览')).toHaveTextContent('Fy1Sync: 0.9.0')
      expect(jumpedFeedback.getByRole('button', { name: '在 GitHub 上反馈' })).toBeEnabled()
      // One-shot jump does not replay after switching to another general sub-page and returning to 通用.
      generalPage('播放与对齐')
      section('账号')
      section('通用')
      expect(screen.getByRole('region', { name: '画质' })).toBeInTheDocument()
    } finally {
      if (fallbackInvoke) invoke.mockImplementation(fallbackInvoke)
    }
  })

  it('attaches and clears triggering error context when Settings opens directly to feedback', async () => {
    const fallbackInvoke = invoke.getMockImplementation()
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getToolsStatus') {
        return { ok: true, value: {
          tools: [], fixturesAvailable: false, provider: { available: true, source: 'bundled' },
          update: { phase: 'idle', message: '', downloadedBytes: 0, totalBytes: 0 },
        } }
      }
      if (method === 'getOnlineUpdateState') {
        return { ok: true, value: {
          phase: 'idle', source: 'gitcode', availableSources: ['gitcode', 'github'], currentAppVersion: '0.9.0',
          checkedAt: null, message: '', application: {
            phase: 'unavailable', mode: 'full', fallbackReason: null, version: null, notes: null, downloadedBytes: 0, totalBytes: null, message: '',
          },
        } }
      }
      if (method === 'getFeedbackContext') {
        return { ok: true, value: {
          schemaVersion: 1, generatedAt: 1,
          app: { version: '0.9.0', electron: '44.0.0', node: '22.14.0', platform: 'win32', arch: 'x64', osRelease: '10.0.19045', packaged: true },
          acquisition: null,
          decoder: { mode: 'auto', directComposition: 'auto', hardwareAccelerationDisabled: false, hardwareAccelerationReason: null },
          network: { domesticRouting: 'direct', mediaRouting: 'platform', systemProxyType: 'direct', hasCustomProxy: false, hasPlatformProxy: false },
          login: { douyu: false, bilibili: false, huya: false, douyin: false, youtube: false, twitch: false },
          log: { available: false, text: '', truncated: false, lineCount: 0 },
        } }
      }
      return fallbackInvoke ? fallbackInvoke(method) : { ok: true, value: {} }
    })
    try {
      const current = new Session({ createSampler: () => null })
      sessions.push(current)
      render(
        <SessionProvider session={current}>
          <SettingsSheet
            target={{
              section: 'general',
              general: 'about',
              focusFeedback: 1,
              feedbackTrigger: { summary: '拉流超时', detail: { code: 'timeout', status: 504 } },
            }}
            room={null}
            onClose={() => {}}
            onWatch={() => {}}
            onFill={() => {}}
          />
        </SessionProvider>,
      )
      expect(await screen.findByText('已附带刚才触发的报错信息（已脱敏）')).toBeInTheDocument()
      const preview = screen.getByLabelText('反馈内容预览')
      expect(preview).toHaveTextContent('## 触发报错')
      expect(preview).toHaveTextContent('拉流超时')
      expect(preview).toHaveTextContent('status: 504')
      fireEvent.click(screen.getByRole('button', { name: '移除' }))
      expect(screen.queryByText('已附带刚才触发的报错信息（已脱敏）')).toBeNull()
      expect(preview).not.toHaveTextContent('## 触发报错')
    } finally {
      if (fallbackInvoke) invoke.mockImplementation(fallbackInvoke)
    }
  })
})

describe('player shortcut settings', () => {
  it('lists all fifteen player actions across the four simplified general tabs with fixed default steps', () => {
    mount()
    const tabs = within(screen.getByRole('tablist', { name: '通用' })).getAllByRole('tab')
    expect(tabs.map(tab => tab.textContent)).toEqual(['播放与对齐', '录制与截图', '网络', '快捷键', '关于与维护'])
    generalPage('快捷键')
    expect(screen.getByRole('switch', { name: '启用快捷键' })).toBeChecked()
    expect(screen.getByText(/同步后退／前进会保持两路相对同步一起回看或前进/)).toBeInTheDocument()
    const expected = [
      ['播放／暂停', '空格'], ['同步后退', '←'], ['同步前进', '→'],
      ['回退画面', ',', '['], ['回退解说', '.', ']'], ['自动对齐', 'A'],
      ['刷新当前片源', 'R'],
      ['开关画面声音', '1'], ['开关解说声音', '2'], ['切换画面／解说声音', 'S'],
      ['开关弹幕', 'D'], ['展开／收起弹幕栏', 'C'], ['快捷发弹幕', 'T'], ['搜索直播间'], ['全屏', 'F'],
    ] as const
    expect(screen.getAllByRole('rowheader').map(header => header.textContent)).toEqual(expected.map(([action]) => action))
    for (const [action, ...keys] of expected) {
      for (const key of keys) expect(shortcutRow(action).getByRole('button', { name: `${action}：修改 ${key}` })).toHaveTextContent(key)
    }
    for (const action of ['同步后退', '同步前进']) {
      expect(shortcutRow(action).getByText('5 秒')).toBeInTheDocument()
      expect(shortcutRow(action).getByText('Shift：30 秒')).toBeInTheDocument()
    }
    for (const action of ['回退画面', '回退解说']) {
      expect(shortcutRow(action).getByText('5 秒')).toBeInTheDocument()
      expect(shortcutRow(action).getByText('Shift：0.5 秒')).toBeInTheDocument()
    }
  })

  it('rejects reserved keys and chords, and Escape cancels recording without closing the sheet', () => {
    const onClose = vi.fn()
    const { session } = mount(null, undefined, onClose)
    generalPage('快捷键')
    const row = shortcutRow('开关弹幕')
    const button = row.getByRole('button', { name: '开关弹幕：修改 D' })
    fireEvent.click(button)
    expect(button).toHaveFocus()
    for (const key of [
      { code: 'Tab' }, { code: 'Enter' }, { code: 'NumpadEnter' }, { code: 'ShiftLeft' },
      { code: 'ControlRight' }, { code: 'AltLeft' }, { code: 'MetaRight' }, { code: 'Unidentified' },
      { code: 'KeyK', ctrlKey: true }, { code: 'KeyK', altKey: true },
      { code: 'KeyK', metaKey: true }, { code: 'KeyK', shiftKey: true },
    ]) {
      fireEvent.keyDown(button, key)
      expect(session.settings.shortcuts).toEqual(DEFAULT_SETTINGS.shortcuts)
      expect(row.getByText('按下新按键')).toBeInTheDocument()
    }
    expect(row.getByRole('alert')).toHaveTextContent('不能绑定此按键')
    expect(fireEvent.keyDown(button, { code: 'Escape', key: 'Escape' })).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    expect(row.queryByText('按下新按键')).not.toBeInTheDocument()
    expect(button).toHaveTextContent('D')
    expect(fireEvent.keyDown(button, { code: 'Escape', key: 'Escape', repeat: true })).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('warns about a conflict in the edited row and transfers only the confirmed key', async () => {
    const { session } = mount()
    generalPage('快捷键')
    const row = shortcutRow('开关弹幕')
    const button = row.getByRole('button', { name: '开关弹幕：修改 D' })
    fireEvent.click(button)
    fireEvent.keyDown(button, { code: 'Comma' })
    expect(row.getByRole('status')).toHaveTextContent(', 已被「回退画面」占用')
    expect(session.settings.shortcuts).toEqual(DEFAULT_SETTINGS.shortcuts)
    fireEvent.click(row.getByRole('button', { name: '取消' }))
    expect(session.settings.shortcuts).toEqual(DEFAULT_SETTINGS.shortcuts)
    expect(row.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.click(button)
    fireEvent.keyDown(button, { code: 'Comma' })
    await act(async () => { fireEvent.click(row.getByRole('button', { name: '替换' })) })
    expect(row.getByRole('button', { name: '开关弹幕：修改 ,' })).toBeInTheDocument()
    expect(shortcutRow('回退画面').getByRole('button', { name: '回退画面：修改 [' })).toBeInTheDocument()
    expect(loadSettings().shortcuts).toMatchObject({ nudgeBack: ['BracketLeft'], toggleDanmaku: ['Comma'] })
  })

  it('clears individual keys, accepts two distinct keys, toggles shortcuts on/off and restores defaults immediately', async () => {
    const { session } = mount()
    await act(async () => session.updateSettings({ bufferRetentionSeconds: 300 }))
    generalPage('快捷键')
    const toggle = screen.getByRole('switch', { name: '启用快捷键' })
    expect(toggle).toBeChecked()
    await act(async () => { fireEvent.click(toggle) })
    expect(loadSettings().shortcutsEnabled).toBe(false)
    await act(async () => { fireEvent.click(toggle) })
    expect(loadSettings().shortcutsEnabled).toBe(true)
    const row = shortcutRow('回退画面')
    await act(async () => { fireEvent.click(row.getByRole('button', { name: '回退画面：清除 ,' })) })
    expect(session.settings.shortcuts.nudgeBack).toEqual(['BracketLeft'])
    await act(async () => { fireEvent.click(row.getByRole('button', { name: '回退画面：清除 [' })) })
    expect(loadSettings().shortcuts.nudgeBack).toEqual([])
    const empty = row.getByRole('button', { name: '回退画面：添加按键（未设置）' })
    expect(empty).toHaveTextContent('未设置')
    fireEvent.click(empty)
    await act(async () => { fireEvent.keyDown(empty, { code: 'KeyJ' }) })
    const add = row.getByRole('button', { name: '回退画面：添加按键' })
    fireEvent.click(add)
    fireEvent.keyDown(add, { code: 'KeyJ' })
    expect(row.getByRole('alert')).toHaveTextContent('此动作已绑定 J')
    await act(async () => { fireEvent.keyDown(add, { code: 'KeyK' }) })
    expect(loadSettings().shortcuts.nudgeBack).toEqual(['KeyJ', 'KeyK'])
    expect(row.queryByRole('button', { name: /添加按键/ })).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '恢复默认' })) })
    expect(loadSettings()).toMatchObject({ shortcuts: DEFAULT_SETTINGS.shortcuts, bufferRetentionSeconds: 300 })
    expect(row.getByRole('button', { name: '回退画面：修改 ,' })).toBeInTheDocument()
  })

  it('supports rebinding, conflict replacement, clearing and default restoration for audio shortcuts', async () => {
    const { session } = mount()
    generalPage('快捷键')
    const switchRow = shortcutRow('切换画面／解说声音')
    const officialRow = shortcutRow('开关画面声音')

    // Rebinding to a key already owned by 开关画面声音 warns and transfers only after confirmation.
    const switchButton = switchRow.getByRole('button', { name: '切换画面／解说声音：修改 S' })
    fireEvent.click(switchButton)
    fireEvent.keyDown(switchButton, { code: 'Digit1' })
    expect(switchRow.getByRole('status')).toHaveTextContent('1 已被「开关画面声音」占用')
    expect(session.settings.shortcuts).toEqual(DEFAULT_SETTINGS.shortcuts)
    await act(async () => { fireEvent.click(switchRow.getByRole('button', { name: '替换' })) })
    expect(loadSettings().shortcuts).toMatchObject({ toggleOfficialMute: [], switchAudioSource: ['Digit1'] })
    expect(officialRow.getByRole('button', { name: '开关画面声音：添加按键（未设置）' })).toHaveTextContent('未设置')

    // Clearing the remaining key leaves the audio action unbound until defaults are restored.
    await act(async () => { fireEvent.click(switchRow.getByRole('button', { name: '切换画面／解说声音：清除 1' })) })
    expect(loadSettings().shortcuts.switchAudioSource).toEqual([])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '恢复默认' })) })
    expect(loadSettings().shortcuts).toMatchObject({
      toggleOfficialMute: ['Digit1'],
      toggleCommentaryMute: ['Digit2'],
      switchAudioSource: ['KeyS'],
    })
  })

  it('ignores IME composing events while recording a shortcut binding', async () => {
    const { session } = mount()
    generalPage('快捷键')
    const officialRow = shortcutRow('开关画面声音')
    const button = officialRow.getByRole('button', { name: '开关画面声音：修改 1' })
    fireEvent.click(button)
    expect(officialRow.getByText('按下新按键')).toBeInTheDocument()

    const composingEvent = new KeyboardEvent('keydown', { code: 'KeyM', isComposing: true, bubbles: true, cancelable: true })
    const keyCode229Event = new KeyboardEvent('keydown', { code: 'KeyQ', bubbles: true, cancelable: true })
    Object.defineProperty(keyCode229Event, 'keyCode', { value: 229 })
    button.dispatchEvent(composingEvent)
    button.dispatchEvent(keyCode229Event)

    expect(composingEvent.defaultPrevented).toBe(false)
    expect(keyCode229Event.defaultPrevented).toBe(false)
    expect(session.settings.shortcuts.toggleOfficialMute).toEqual(['Digit1'])
    expect(officialRow.getByText('按下新按键')).toBeInTheDocument()

    // A subsequent real key still binds cleanly.
    await act(async () => { fireEvent.keyDown(button, { code: 'KeyM' }) })
    expect(loadSettings().shortcuts.toggleOfficialMute).toEqual(['KeyM'])
  })
})

describe('account logout confirmation', () => {
  it.each([
    ['youtube', 'YouTube'], ['twitch', 'Twitch'], ['douyin', '抖音'], ['bilibili', '哔哩哔哩'], ['huya', '虎牙'],
  ] as const)('confirms %s logout in place and allows retry after failure', async (id, name) => {
    const signedOut = { douyu: anonymous, youtube: anonymous, twitch: anonymous, douyin: anonymous, bilibili: anonymous, huya: anonymous }
    const loginStatus = vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({ ok: true, value: {
      ...signedOut, [id]: { ...anonymous, loggedIn: true, cookieCount: 1 },
    } })
    vi.spyOn(apiClient, 'getDouyinSendState').mockResolvedValue({ ok: true, value: {
      loggedIn: true, canSend: true, loginState: 'authenticated', message: '已登录',
    } })
    let fail!: () => void
    const logout = vi.spyOn(apiClient, 'logout')
      .mockImplementationOnce(() => new Promise(resolve => {
        fail = () => resolve({ ok: false, code: 'logout-failed', message: '退出失败，请重试' })
      }))
      .mockImplementation(async () => {
        loginStatus.mockResolvedValue({ ok: true, value: signedOut })
        return { ok: true, value: { ok: true } }
      })
    const close = vi.fn()
    mount(null, undefined, close)
    section('账号')
    platform(name)
    const button = (label: string) => screen.getByRole('button', { name: label })
    await waitFor(() => expect(button('退出')).toBeEnabled())

    fireEvent.click(button('退出'))
    expect(logout).not.toHaveBeenCalled()
    expect(button('取消')).toHaveFocus()
    fireEvent.click(button('取消'))
    expect(button('退出')).toHaveFocus()
    fireEvent.click(button('退出'))
    button('重新登录').focus()
    expect(fireEvent.keyDown(button('重新登录'), { key: 'Escape' })).toBe(false)
    expect(button('退出')).toHaveFocus()
    expect(close).not.toHaveBeenCalled()
    expect(logout).not.toHaveBeenCalled()

    fireEvent.click(button('退出'))
    fireEvent.click(button('确认退出'))
    expect(button('确认退出')).toBeDisabled()
    expect(button('取消')).toBeDisabled()
    expect(logout).toHaveBeenCalledExactlyOnceWith(id)
    await act(async () => fail())
    expect(screen.getByRole('alert')).toHaveTextContent('退出失败，请重试')
    expect(button('退出')).toBeEnabled()
    expect(screen.queryByRole('button', { name: '确认退出' })).toBeNull()

    fireEvent.click(button('退出'))
    expect(logout).toHaveBeenCalledTimes(1)
    fireEvent.click(button('确认退出'))
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认退出' })).toBeNull())
    expect(screen.queryByRole('button', { name: '退出' })).toBeNull()
    expect(logout.mock.calls).toEqual([[id], [id]])
    expect(close).not.toHaveBeenCalled()
  })
})

const networkPreferences: NetworkPreferenceState = { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } }

async function mountNetwork(
  onClose: () => void = () => {},
  initial: NetworkPreferenceState = networkPreferences,
): Promise<ReturnType<typeof mount>> {
  vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
  const view = mount(null, undefined, onClose)
  generalPage('网络')
  await screen.findByRole('combobox', { name: '取流连接方式' })
  return view
}

describe('network settings simplified auto-save', () => {
  it.each([false, true])('hides editable values until the first read with cached state %s completes', async cached => {
    if (cached) remember('network', { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://cached.invalid:7890' } })
    let complete!: (result: { ok: true; value: NetworkPreferenceState }) => void
    vi.spyOn(apiClient, 'getNetworkPreferences').mockImplementation(() => new Promise(resolve => { complete = resolve }))
    mount()
    generalPage('网络')
    expect(screen.getByText('正在读取')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: '取流连接方式' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^国内平台直接连接/ })).toBeNull()
    await act(async () => complete({ ok: true, value: { ...networkPreferences, domesticRouting: 'system', media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'socks5://fresh.invalid:1080' } } }))
    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    expect(screen.getByRole('textbox', { name: '取流代理地址' })).toHaveValue('socks5://fresh.invalid:1080')
    expect(screen.queryByRole('button', { name: '保存取流网络设置' })).toBeNull()
    expect(screen.queryByRole('button', { name: '放弃改动' })).toBeNull()
  })

  it('keeps cached values hidden after a failed read and refreshes them on retry', async () => {
    remember('network', { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct' } })
    vi.spyOn(apiClient, 'getNetworkPreferences')
      .mockResolvedValueOnce({ ok: false, code: 'read-failed', message: '读取失败' })
      .mockResolvedValueOnce({ ok: true, value: networkPreferences })
    mount()
    generalPage('网络')
    await screen.findByRole('alert')
    expect(screen.queryByRole('combobox', { name: '取流连接方式' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('combobox', { name: '取流连接方式' })).toHaveValue('platform')
  })

  it('omits removed experimental/TLS/numeric/source-rule/save/advanced controls, merges platform proxy into routing select, and defaults traffic-saving switches ON', async () => {
    await mountNetwork()
    expect(screen.queryByRole('button', { name: '保存取流网络设置' })).toBeNull()
    expect(screen.queryByRole('button', { name: '放弃改动' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^低延迟本地缓冲/ })).toBeNull()
    expect(screen.queryByRole('switch', { name: '校验取流服务器证书' })).toBeNull()
    expect(screen.queryByRole('switch', { name: '校验 HTTPS 代理证书' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: '请求超时秒数' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: '重定向次数' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: '来源地址' })).toBeNull()
    expect(screen.queryByText('高级选项')).toBeNull()
    expect(screen.queryByText(/修改自动保存/)).toBeNull()
    expect(screen.queryByText('已自动保存')).toBeNull()
    expect(screen.queryByRole('switch', { name: /^代理连接失败后允许直连/ })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^允许媒体访问本机和局域网/ })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^为 YouTube \/ Twitch 单独指定代理/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '恢复默认网络策略' })).toBeNull()

    const routing = screen.getByRole('combobox', { name: '取流连接方式' }) as HTMLSelectElement
    expect(routing).toHaveValue('platform')
    expect(Array.from(routing.options).map(option => option.value)).toEqual(['platform', 'platform-proxy', 'system', 'direct', 'custom'])
    expect(screen.queryByRole('textbox', { name: 'YouTube 专用代理地址' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Twitch 专用代理地址' })).toBeNull()
    expect(screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).toBeChecked()
    expect(screen.getByRole('switch', { name: /^YouTube 省流编码优先/ })).toBeChecked()
    expect(screen.getByRole('switch', { name: /^YouTube 直连强制使用 IPv4/ })).not.toBeChecked()
  })

  it('shows a one-click reset warning only when legacy fallbackDirect or allowPrivate differs from defaults', async () => {
    const legacy: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, fallbackDirect: true, allowPrivate: false },
    }
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValueOnce({
      ok: true,
      value: networkPreferences,
    })
    await mountNetwork(() => {}, legacy)
    expect(screen.getByText(/当前沿用旧版网络策略（代理连接失败后允许直连、已禁止访问本机和局域网）/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复默认网络策略' }))
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({
      patch: { media: { fallbackDirect: false, allowPrivate: true } },
    }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复默认网络策略' })).toBeNull())
    expect(screen.queryByText('已自动保存')).toBeNull()
  })

  it('switches between 自动分流 and 为 YouTube / Twitch 单独指定代理 while preserving saved URLs and restoring them', async () => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    await mountNetwork()

    const routing = screen.getByRole('combobox', { name: '取流连接方式' })
    expect(routing).toHaveValue('platform')
    expect(screen.queryByLabelText('YouTube 专用代理地址')).toBeNull()

    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true } },
    })
    fireEvent.change(routing, { target: { value: 'platform-proxy' } })
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { platformProxyEnabled: true } } }))
    expect(routing).toHaveValue('platform-proxy')
    const ytInput = screen.getByRole('textbox', { name: 'YouTube 专用代理地址' })

    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true, youtubeProxyUrl: 'http://127.0.0.1:7891' } },
    })
    fireEvent.change(ytInput, { target: { value: 'http://127.0.0.1:7891' } })
    fireEvent.keyDown(ytInput, { key: 'Enter' })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))

    // Switching back to 自动分流 sends only platformProxyEnabled: false and keeps the stored address intact.
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: false, youtubeProxyUrl: 'http://127.0.0.1:7891' } },
    })
    fireEvent.change(routing, { target: { value: 'platform' } })
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(3, { patch: { media: { platformProxyEnabled: false } } }))
    expect(routing).toHaveValue('platform')
    expect(screen.queryByLabelText('YouTube 专用代理地址')).toBeNull()

    // Selecting 为 YouTube / Twitch 单独指定代理 again restores the previously saved address immediately.
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true, youtubeProxyUrl: 'http://127.0.0.1:7891' } },
    })
    fireEvent.change(routing, { target: { value: 'platform-proxy' } })
    await waitFor(() => expect(save).toHaveBeenNthCalledWith(4, { patch: { media: { platformProxyEnabled: true } } }))
    expect(screen.getByRole('textbox', { name: 'YouTube 专用代理地址' })).toHaveValue('http://127.0.0.1:7891')
  })

  it('pairs routing:platform with platformProxyEnabled when switching from direct through a failed platform save, and syncs 自动分流 label with 国内平台直接连接', async () => {
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', platformProxyEnabled: false },
    }
    let resolveFirst!: (result: { ok: false; code: string; message: string }) => void
    let resolveSecond!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve }))
    await mountNetwork(() => {}, initial)

    const routing = screen.getByRole('combobox', { name: '取流连接方式' }) as HTMLSelectElement
    expect(routing.options[0]?.textContent).toBe('自动分流（国内直连，海外走系统代理）')

    // Pick platform (in flight), then immediately pick platform-proxy before #1 finishes.
    fireEvent.change(routing, { target: { value: 'platform' } })
    fireEvent.change(routing, { target: { value: 'platform-proxy' } })
    expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { routing: 'platform' } } })

    // #1 fails -> #2 MUST still carry both routing:'platform' AND platformProxyEnabled:true!
    await act(async () => resolveFirst({ ok: false, code: 'write-failed', message: '写入失败' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, {
      patch: { media: { routing: 'platform', platformProxyEnabled: true } },
    })
    await act(async () => resolveSecond({
      ok: true,
      value: { ...initial, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', platformProxyEnabled: true } },
    }))
    expect(routing).toHaveValue('platform-proxy')

    // Turning off 国内平台直接连接 updates the 自动分流 option label so it stays truthful.
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...initial, domesticRouting: 'system', media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', platformProxyEnabled: true } },
    })
    fireEvent.click(screen.getByRole('switch', { name: /^国内平台直接连接/ }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
    expect(routing.options[0]?.textContent).toBe('自动分流（已关闭国内直连，均走系统代理）')
  })

  it('toggles YouTube 直连强制使用 IPv4 directly in network settings and persists youtubeForceIpv4', async () => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, youtubeForceIpv4: true } },
    })
    await mountNetwork()
    const ipv4Switch = screen.getByRole('switch', { name: /^YouTube 直连强制使用 IPv4/ })
    expect(ipv4Switch).not.toBeChecked()
    fireEvent.click(ipv4Switch)
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { media: { youtubeForceIpv4: true } } }))
    expect(ipv4Switch).toBeChecked()
  })

  it('auto-saves switches immediately and coalesces rapid toggles serially without dropping clicks', async () => {
    let resolveFirst!: (result: { ok: true; value: NetworkPreferenceState }) => void
    let resolveSecond!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve }))
    await mountNetwork()

    const domestic = screen.getByRole('switch', { name: /^国内平台直接连接/ })
    const twitchDirect = screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })
    const ytLowBitrate = screen.getByRole('switch', { name: /^YouTube 省流编码优先/ })
    expect(twitchDirect).toBeChecked()
    expect(ytLowBitrate).toBeChecked()

    // First click starts request #1 immediately
    fireEvent.click(domestic)
    expect(domestic).not.toBeChecked()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenNthCalledWith(1, { patch: { domesticRouting: 'system' } })

    // Rapid follow-up clicks while request #1 is in flight coalesce into request #2
    fireEvent.click(twitchDirect)
    fireEvent.click(ytLowBitrate)
    fireEvent.click(twitchDirect)
    expect(twitchDirect).toBeChecked()
    expect(ytLowBitrate).not.toBeChecked()
    expect(save).toHaveBeenCalledTimes(1)

    const afterFirst: NetworkPreferenceState = { ...networkPreferences, domesticRouting: 'system' }
    await act(async () => resolveFirst({ ok: true, value: afterFirst }))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, {
      patch: { media: { twitchDirectSegments: true, youtubePreferLowBitrate: false } },
    })

    const afterSecond: NetworkPreferenceState = {
      ...afterFirst,
      media: { ...DEFAULT_MEDIA_NETWORK, twitchDirectSegments: true, youtubePreferLowBitrate: false },
    }
    await act(async () => resolveSecond({ ok: true, value: afterSecond }))
    expect(screen.queryByText('已自动保存')).toBeNull()
    expect(domestic).not.toBeChecked()
    expect(twitchDirect).toBeChecked()
    expect(ytLowBitrate).not.toBeChecked()
  })

  it('defers custom routing save until a valid 取流代理地址 is committed and saves atomically', async () => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    await mountNetwork()
    const routing = screen.getByRole('combobox', { name: '取流连接方式' })

    // Switching to custom with empty saved proxyUrl does NOT call IPC prematurely
    fireEvent.change(routing, { target: { value: 'custom' } })
    expect(save).not.toHaveBeenCalled()
    const proxyInput = screen.getByRole('textbox', { name: '取流代理地址' })
    expect(proxyInput).toHaveValue('')

    // Switching back to platform without entering a proxy produces zero IPC calls
    fireEvent.change(routing, { target: { value: 'platform' } })
    expect(save).not.toHaveBeenCalled()

    // Switch back to custom, blur with empty address -> inline validation error, no IPC
    fireEvent.change(routing, { target: { value: 'custom' } })
    const proxyInputAgain = screen.getByRole('textbox', { name: '取流代理地址' })
    fireEvent.blur(proxyInputAgain)
    expect(screen.getByRole('alert')).toHaveTextContent('自定义代理模式需要填写代理地址')
    expect(save).not.toHaveBeenCalled()

    // Enter valid proxy and press Enter -> atomic save of routing + proxyUrl; subsequent blur does not duplicate
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080' } },
    })
    fireEvent.change(proxyInputAgain, { target: { value: 'socks5://127.0.0.1:1080' } })
    fireEvent.keyDown(proxyInputAgain, { key: 'Enter' })
    fireEvent.blur(proxyInputAgain)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledExactlyOnceWith({
      patch: { media: { routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080' } },
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('已自动保存')).toBeNull()
  })

  it('switches to custom routing without resending an already-saved masked proxyUrl', async () => {
    const maskedProxy = `${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: maskedProxy },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValueOnce({
      ok: true,
      value: { ...initial, media: { ...initial.media!, routing: 'custom' } },
    })
    mount()
    generalPage('网络')
    const routing = await screen.findByRole('combobox', { name: '取流连接方式' })
    fireEvent.change(routing, { target: { value: 'custom' } })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { media: { routing: 'custom' } } })
    expect(screen.getByRole('textbox', { name: '取流代理地址' })).toHaveValue(maskedProxy)
  })

  it('edits, masks, toggles visibility without blurring, validates and clears YouTube/Twitch dedicated proxies', async () => {
    const maskedYoutube = `${MASKED_PROXY_PREFIX}http://127.0.0.1:7891`
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'platform',
        youtubeProxyUrl: maskedYoutube,
        twitchProxyUrl: 'socks5://127.0.0.1:7892',
      },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    mount()
    generalPage('网络')

    const ytInput = await screen.findByLabelText('YouTube 专用代理地址') as HTMLInputElement
    const twInput = screen.getByLabelText('Twitch 专用代理地址') as HTMLInputElement
    expect(screen.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('platform-proxy')
    expect(ytInput.type).toBe('text')
    expect(ytInput.value).toBe(maskedYoutube)
    expect(screen.getByText(/已保存带账号凭据的代理地址/)).toBeInTheDocument()
    expect(twInput.type).toBe('text')
    expect(twInput.value).toBe('socks5://127.0.0.1:7892')

    // Blurring an untouched masked proxy does NOT send IPC
    fireEvent.blur(ytInput)
    expect(save).not.toHaveBeenCalled()

    // Unrelated switch auto-save does NOT resend untouched masked youtubeProxyUrl
    save.mockResolvedValueOnce({ ok: true, value: { ...initial, media: { ...initial.media!, twitchDirectSegments: false } } })
    fireEvent.click(screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { media: { twitchDirectSegments: false } } })

    // Editing masked sentinel switches to password input, mousedown on reveal button prevents blur, and blur blocks saving
    fireEvent.change(ytInput, { target: { value: `${MASKED_PROXY_PREFIX}http://alice:123` } })
    expect(ytInput.type).toBe('password')
    expect(screen.queryByText(/已保存带账号凭据的代理地址/)).toBeNull()
    const revealYt = screen.getByRole('button', { name: '显示YouTube 专用代理地址' })
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    fireEvent(revealYt, mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)
    fireEvent.click(revealYt)
    expect(ytInput.type).toBe('text')
    expect(screen.getByRole('button', { name: '隐藏YouTube 专用代理地址' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.blur(ytInput)
    expect(screen.getByRole('alert')).toHaveTextContent('请重新输入完整的代理地址和凭据，或清空该地址')
    expect(save).toHaveBeenCalledTimes(1)

    // Typing a partial credential value resets reveal after clearing and hides input again
    fireEvent.change(ytInput, { target: { value: '' } })
    fireEvent.change(ytInput, { target: { value: 'http://alice:123' } })
    expect(ytInput.type).toBe('password')

    // Invalid protocol blocks save inline
    fireEvent.change(ytInput, { target: { value: 'socks4://127.0.0.1:1080' } })
    fireEvent.keyDown(ytInput, { key: 'Enter' })
    expect(screen.getByRole('alert')).toHaveTextContent('请检查 YouTube 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5')
    expect(save).toHaveBeenCalledTimes(1)

    // Valid single-sided credentials save on Enter, and clearing Twitch proxy sends '' on blur
    save
      .mockResolvedValueOnce({
        ok: true,
        value: { ...initial, media: { ...initial.media!, twitchDirectSegments: false, youtubeProxyUrl: maskedYoutube } },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { ...initial, media: { ...initial.media!, twitchDirectSegments: false, youtubeProxyUrl: maskedYoutube, twitchProxyUrl: undefined } },
      })
    fireEvent.change(ytInput, { target: { value: 'http://user:@127.0.0.1:7891' } })
    fireEvent.keyDown(ytInput, { key: 'Enter' })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, { patch: { media: { youtubeProxyUrl: 'http://user:@127.0.0.1:7891' } } })

    fireEvent.change(twInput, { target: { value: '' } })
    fireEvent.blur(twInput)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3))
    expect(save).toHaveBeenNthCalledWith(3, { patch: { media: { twitchProxyUrl: '' } } })
  })

  it('refreshes untouched fields after another window saves while preserving an unblurred proxy draft', async () => {
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true },
    }
    const read = vi.spyOn(apiClient, 'getNetworkPreferences')
    let receive!: (event: FeatureEvent) => void
    const unsubscribe = vi.fn()
    vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(listener => { receive = listener; return unsubscribe })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    const view = await mountNetwork(() => {}, initial)

    const ytInput = screen.getByRole('textbox', { name: 'YouTube 专用代理地址' })
    fireEvent.change(ytInput, { target: { value: 'http://127.0.0.1:17891' } })

    const updated: NetworkPreferenceState = {
      ...networkPreferences,
      domesticRouting: 'system',
      media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true, twitchDirectSegments: false, twitchProxyUrl: 'socks5://127.0.0.1:7892' },
    }
    read.mockResolvedValueOnce({ ok: true, value: updated })
    await act(async () => receive({ topic: 'network-preferences-changed', data: null }))

    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).not.toBeChecked()
    expect(screen.getByRole('textbox', { name: 'Twitch 专用代理地址' })).toHaveValue('socks5://127.0.0.1:7892')
    expect(ytInput).toHaveValue('http://127.0.0.1:17891')

    save.mockResolvedValueOnce({
      ok: true,
      value: { ...updated, media: { ...updated.media!, youtubeProxyUrl: 'http://127.0.0.1:17891' } },
    })
    fireEvent.blur(ytInput)
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { media: { youtubeProxyUrl: 'http://127.0.0.1:17891' } } })

    const beforeUnmount = unsubscribe.mock.calls.length
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(beforeUnmount + 1)
  })

  it.each(['result', 'rejected'] as const)('reverts failed switch, preserves typed proxy draft on %s save failure, and retries cleanly', async failure => {
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true },
    }
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    if (failure === 'result') save.mockResolvedValueOnce({ ok: false, code: 'write-failed', message: '网络设置保存失败' })
    else save.mockRejectedValueOnce(new Error('synthetic write failure'))
    await mountNetwork(() => {}, initial)

    const domestic = screen.getByRole('switch', { name: /^国内平台直接连接/ })
    fireEvent.click(domestic)
    expect(await screen.findByRole('alert')).toHaveTextContent('网络设置保存失败')
    expect(domestic).toBeChecked()
    expect(screen.queryByText('正在保存…')).toBeNull()

    // Proxy failure retains user's typed address so pressing Enter retries
    if (failure === 'result') save.mockResolvedValueOnce({ ok: false, code: 'write-failed', message: '网络设置保存失败' })
    else save.mockRejectedValueOnce(new Error('synthetic write failure'))
    const ytInput = screen.getByRole('textbox', { name: 'YouTube 专用代理地址' })
    fireEvent.change(ytInput, { target: { value: 'http://127.0.0.1:17891' } })
    fireEvent.keyDown(ytInput, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('网络设置保存失败')
    expect(ytInput).toHaveValue('http://127.0.0.1:17891')

    save.mockResolvedValueOnce({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true, youtubeProxyUrl: 'http://127.0.0.1:17891' } },
    })
    fireEvent.keyDown(ytInput, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(save).toHaveBeenCalledTimes(3)
  })

  it('switches pages and closes without showing any unsaved confirmation dialog, while ignoring nested dialog cancel', async () => {
    const close = vi.fn()
    await mountNetwork(close, {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'YouTube 专用代理地址' }), { target: { value: 'socks4://invalid' } })
    generalPage('播放与对齐')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '本地回看缓存' })).toBeInTheDocument()

    generalPage('网络')
    await screen.findByRole('combobox', { name: '取流连接方式' })
    const dialog = screen.getByRole('dialog', { name: '设置' })
    const nested = document.createElement('dialog')
    dialog.append(nested)
    fireEvent(nested, new Event('cancel', { bubbles: true, cancelable: true }))
    expect(close).not.toHaveBeenCalled()
    nested.remove()
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(close).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('prevents an unmounted save queue from overwriting a newer routing choice after reopening', async () => {
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', proxyUrl: 'http://127.0.0.1:7890' },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    let resolveFirst!: (result: { ok: true; value: NetworkPreferenceState }) => void
    let resolveSecond!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve }))

    const firstMount = mount()
    generalPage('网络')
    const routing1 = await screen.findByRole('combobox', { name: '取流连接方式' })
    fireEvent.change(routing1, { target: { value: 'system' } })
    fireEvent.change(routing1, { target: { value: 'direct' } })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { routing: 'system' } } })

    // Close and immediately reopen before request #1 resolves, then pick custom
    firstMount.unmount()
    mount()
    generalPage('网络')
    const routing2 = await screen.findByRole('combobox', { name: '取流连接方式' })
    expect(routing2).toHaveValue('direct')
    fireEvent.change(routing2, { target: { value: 'custom' } })

    await act(async () => resolveFirst({ ok: true, value: { ...initial, media: { ...initial.media!, routing: 'system' } } }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, { patch: { media: { routing: 'custom' } } })
    await act(async () => resolveSecond({ ok: true, value: { ...initial, media: { ...initial.media!, routing: 'custom' } } }))
    expect(routing2).toHaveValue('custom')
    expect(screen.queryByText('已自动保存')).toBeNull()
  })

  it('keeps routing:custom on queued proxy B when proxy A fails, and prevents stale custom response from dropping pendingCustomRouting', async () => {
    let resolveA!: (result: { ok: false; code: string; message: string }) => void
    let resolveB!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveA = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveB = resolve }))

    await mountNetwork()
    const routing = screen.getByRole('combobox', { name: '取流连接方式' })
    fireEvent.change(routing, { target: { value: 'custom' } })
    const proxyInput = screen.getByRole('textbox', { name: '取流代理地址' })
    fireEvent.change(proxyInput, { target: { value: 'http://127.0.0.1:7890' } })
    fireEvent.keyDown(proxyInput, { key: 'Enter' })
    expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { routing: 'custom', proxyUrl: 'http://127.0.0.1:7890' } } })

    // While A is in flight, update to B and commit -> queued patch must still include routing: 'custom'
    fireEvent.change(proxyInput, { target: { value: 'http://127.0.0.1:7891' } })
    fireEvent.keyDown(proxyInput, { key: 'Enter' })

    await act(async () => resolveA({ ok: false, code: 'write-failed', message: '写入失败' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, { patch: { media: { routing: 'custom', proxyUrl: 'http://127.0.0.1:7891' } } })
    const savedCustom: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:7891' },
    }
    await act(async () => resolveB({ ok: true, value: savedCustom }))
    expect(routing).toHaveValue('custom')

    // Unrelated switch in flight while user clears proxy, picks system, then switches back to custom:
    // earlier custom response must NOT cancel pendingCustomRouting or execute cancelled system routing.
    let resolveSwitch!: (result: { ok: true; value: NetworkPreferenceState }) => void
    save.mockImplementationOnce(() => new Promise(resolve => { resolveSwitch = resolve }))
    fireEvent.click(screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }))
    fireEvent.change(proxyInput, { target: { value: '' } })
    fireEvent.change(routing, { target: { value: 'system' } })
    fireEvent.change(routing, { target: { value: 'custom' } })
    await act(async () => resolveSwitch({ ok: true, value: { ...savedCustom, media: { ...savedCustom.media!, twitchDirectSegments: false } } }))
    expect(save).toHaveBeenCalledTimes(3)
    expect(routing).toHaveValue('custom')
    expect(screen.getByRole('textbox', { name: '取流代理地址' })).toHaveValue('')
  })

  it('clears saved custom proxy credentials both via explicit clear button and by clearing then switching routing', async () => {
    const maskedProxy = `${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: maskedProxy },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    mount()
    generalPage('网络')

    const proxyInput = await screen.findByRole('textbox', { name: '取流代理地址' })
    fireEvent.change(proxyInput, { target: { value: '' } })
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...initial, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct', proxyUrl: '' } },
    })
    fireEvent.change(screen.getByRole('combobox', { name: '取流连接方式' }), { target: { value: 'direct' } })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { routing: 'direct', proxyUrl: '' } } })

    // Re-seed custom masked proxy and test the inline clear action button
    cleanup()
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...initial, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', platformProxyEnabled: false, proxyUrl: '' } },
    })
    mount()
    generalPage('网络')
    const proxyInput2 = await screen.findByRole('textbox', { name: '取流代理地址' })
    fireEvent.change(proxyInput2, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '清除代理并切回自动分流' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save).toHaveBeenNthCalledWith(2, { patch: { media: { routing: 'platform', platformProxyEnabled: false, proxyUrl: '' } } })
    expect(screen.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('platform')
  })

  it('does not prematurely commit proxy credentials when Shift+Tab focuses the reveal button and keeps field errors visible on switch save', async () => {
    let resolveToggle!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveToggle = resolve }))
    await mountNetwork(() => {}, {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true },
    })

    const ytInput = screen.getByLabelText('YouTube 专用代理地址') as HTMLInputElement
    fireEvent.change(ytInput, { target: { value: 'http://alice:secret@127.0.0.1:7891' } })
    const revealBtn = screen.getByRole('button', { name: '显示YouTube 专用代理地址' })

    // Moving focus from input to reveal button (e.g. Shift+Tab) must NOT commit
    fireEvent.blur(ytInput, { relatedTarget: revealBtn })
    expect(save).not.toHaveBeenCalled()

    // Moving focus from reveal button back to input must NOT commit
    fireEvent.blur(revealBtn, { relatedTarget: ytInput })
    expect(save).not.toHaveBeenCalled()

    // Start an unrelated switch save, then commit an invalid proxy -> finishing switch save keeps validation alert visible
    fireEvent.click(screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }))
    fireEvent.change(ytInput, { target: { value: 'socks4://127.0.0.1:1080' } })
    fireEvent.blur(ytInput, { relatedTarget: null })
    expect(screen.getByRole('alert')).toHaveTextContent('请检查 YouTube 专用代理地址')
    await act(async () => resolveToggle({
      ok: true,
      value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, platformProxyEnabled: true, twitchDirectSegments: false } },
    }))
    expect(screen.queryByText('已自动保存')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('请检查 YouTube 专用代理地址')
  })

  it('includes routing:custom when re-entering custom proxy while clear-to-platform is still in flight, and never reverts an in-flight proxy on reopen blur', async () => {
    const initial: NetworkPreferenceState = {
      ...networkPreferences,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:7890' },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    let resolveClear!: (result: { ok: true; value: NetworkPreferenceState }) => void
    let resolveNewCustom!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockImplementationOnce(() => new Promise(resolve => { resolveClear = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNewCustom = resolve }))

    let clearSettled = false
    let customSettled = false
    try {
      const firstView = mount()
      generalPage('网络')
      const proxyInput = await screen.findByLabelText('取流代理地址')
      const routing = screen.getByRole('combobox', { name: '取流连接方式' })

      // Clear custom proxy (in flight: routing='platform', platformProxyEnabled=false, proxyUrl='')
      fireEvent.change(proxyInput, { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: '清除代理并切回自动分流' }))
      expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { routing: 'platform', platformProxyEnabled: false, proxyUrl: '' } } })

      // Before clear completes, re-select custom and enter new proxy B
      fireEvent.change(routing, { target: { value: 'custom' } })
      const newProxyInput = screen.getByLabelText('取流代理地址')
      fireEvent.change(newProxyInput, { target: { value: 'http://127.0.0.1:8888' } })
      fireEvent.keyDown(newProxyInput, { key: 'Enter' })

      // Close & immediately reopen while clear is in flight and B is queued; blurring untouched input must NOT revert to old A
      firstView.unmount()
      mount()
      generalPage('网络')
      const reopenedProxy = await screen.findByLabelText('取流代理地址')
      expect(reopenedProxy).toHaveValue('http://127.0.0.1:8888')
      fireEvent.blur(reopenedProxy)

      clearSettled = true
      await act(async () => resolveClear({
        ok: true,
        value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'platform', platformProxyEnabled: false, proxyUrl: '' } },
      }))
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
      expect(save).toHaveBeenNthCalledWith(2, {
        patch: { media: { routing: 'custom', proxyUrl: 'http://127.0.0.1:8888' } },
      })

      customSettled = true
      await act(async () => resolveNewCustom({
        ok: true,
        value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://127.0.0.1:8888' } },
      }))
      expect(save).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('custom')
      expect(screen.getByLabelText('取流代理地址')).toHaveValue('http://127.0.0.1:8888')
    } finally {
      if (!clearSettled && resolveClear) resolveClear({ ok: true, value: networkPreferences })
      if (!customSettled && resolveNewCustom) resolveNewCustom({ ok: true, value: networkPreferences })
    }
  })

  it('surfaces unreadable encrypted credentials warning and lets the user reset them in one click', async () => {
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({
      ok: true,
      value: {
        ...networkPreferences,
        credentialsUnavailable: {
          all: false,
          proxyKeys: ['youtubeProxyUrl'],
          headerOrigins: ['https://private.invalid'],
        },
      },
    })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({
      ok: true,
      value: networkPreferences,
    })

    mount()
    generalPage('网络')
    expect(await screen.findByText(/YouTube 专用代理、自定义来源请求头/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '清除无法读取的凭据' }))

    await waitFor(() => expect(save).toHaveBeenCalledWith({
      patch: { resetUnavailableCredentials: true },
    }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '清除无法读取的凭据' })).not.toBeInTheDocument())
  })
})

describe('settings account navigation', () => {
  it('omits removed low-frequency alignment controls from 播放与对齐 and renders 解码与显示 directly without a 兼容与排障 submenu', () => {
    mount()
    expect(screen.getByRole('switch', { name: /^自动使用最高画质/ })).toBeChecked()
    expect(screen.getByRole('switch', { name: /^极端流畅模式/ })).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: /^启用录制与截图/ })).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '本地回看缓存' })).toBeInTheDocument()

    generalPage('录制与截图')
    expect(screen.getByRole('switch', { name: /^启用录制与截图/ })).toBeInTheDocument()
    generalPage('播放与对齐')

    expect(screen.queryByText('兼容与排障')).toBeNull()
    expect(screen.getByRole('region', { name: '解码与显示' })).toBeInTheDocument()

    expect(screen.queryByRole('radiogroup', { name: '单击步长' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: '按住 Shift 步长' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /画面不一致时自动切解说/ })).toBeNull()
    expect(screen.queryByRole('switch', { name: /画面恢复后自动切回主画面/ })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: '切换灵敏度' })).toBeNull()
    expect(screen.queryByRole('radiogroup', { name: '保持对齐的跳转门槛' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^显示手动调整按钮/ })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^直播卡顿后自动追回延迟/ })).toBeNull()
  })

  it.each([
    ['YouTube', 'failure'], ['YouTube', 'rejected'], ['Twitch', 'failure'], ['Twitch', 'rejected'],
  ] as const)('distinguishes a %s status %s from loading or logged out and retries in place', async (tabName, failure) => {
    const read = vi.spyOn(apiClient, 'loginStatus')
    if (failure === 'failure') read.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: '账号读取失败' })
    else read.mockRejectedValueOnce(new Error('read failed'))
    mount()
    section('账号')
    platform(tabName)
    expect(screen.getByText('正在检查登录状态')).toBeInTheDocument()
    expect(await screen.findByText('登录状态读取失败')).toBeInTheDocument()
    expect(screen.queryByText('正在检查登录状态')).toBeNull()
    expect(screen.queryByText('未登录')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('未登录')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: '登录' })).toBeEnabled()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('moves highest quality into a global switch under 通用 > 播放与对齐 and removes the YouTube-only quality selector', async () => {
    const { session } = mount()
    section('账号')
    platform('YouTube')
    expect(screen.queryByRole('radiogroup', { name: 'YouTube 默认清晰度' })).toBeNull()

    section('通用')
    generalPage('播放与对齐')
    const toggle = screen.getByRole('switch', { name: /^自动使用最高画质/ })
    expect(toggle).toBeChecked()
    await act(async () => { fireEvent.click(toggle) })
    expect(session.settings.autoHighestQuality).toBe(false)
    expect(session.settings.preferAdaptive).toBe(false)
    expect(session.settings.youtubeDefaultQuality).toBe('1080p')
    expect(loadSettings()).toMatchObject({ autoHighestQuality: false, preferAdaptive: false, youtubeDefaultQuality: '1080p' })
    await act(async () => { fireEvent.click(toggle) })
    expect(session.settings.autoHighestQuality).toBe(true)
    expect(session.settings.preferAdaptive).toBe(true)
    expect(session.settings.youtubeDefaultQuality).toBe('highest')
    expect(loadSettings()).toMatchObject({ autoHighestQuality: true, preferAdaptive: true, youtubeDefaultQuality: 'highest' })
  })

  it.each([
    { page: '网络', method: 'getNetworkPreferences' as const, loading: '正在读取', control: '取流连接方式',
      value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } } },
    { page: '播放与对齐', method: 'getDecoderPreferences' as const, loading: '正在读取解码设置', control: '软件解码',
      value: { mode: 'auto', effectiveMode: 'auto', restartRequired: false, forcedByCommandLine: false } },
  ].flatMap(item => (['failure', 'rejected'] as const).map(failure => ({ ...item, failure }))))('retries $failure $page settings reads without keeping a loading state', async ({ page, method, loading, control, value, failure }) => {
    const read = vi.spyOn(apiClient, method)
    if (failure === 'rejected') read.mockRejectedValueOnce(new Error('read failed'))
    else read.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: '读取失败' })
    read.mockResolvedValueOnce({ ok: true, value } as never)
    mount()
    fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name: page }))
    expect(screen.getByText(loading)).toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('读取失败')
    expect(screen.queryByText(loading)).toBeNull()
    if (page === '网络') expect(screen.queryByRole('combobox', { name: control })).toBeNull()
    else {
      expect(screen.getByRole('switch', { name: new RegExp('^' + control) })).toBeDisabled()
    }
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: page === '网络' ? /^国内平台直接连接/ : new RegExp('^' + control) })).toBeEnabled())
    if (page === '网络') expect(screen.getByRole('combobox', { name: control })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('auto-saves network switches and custom proxy through the bridge without explicit save buttons', async () => {
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } } }))
    mount()
    fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name: '网络' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: '取流连接方式' })).toBeEnabled())
    const twitchDirect = screen.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })
    expect(twitchDirect).toBeChecked()
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK, twitchDirectSegments: false } } }))
    fireEvent.click(twitchDirect)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setNetworkPreferences', {
      patch: { media: { twitchDirectSegments: false } },
    }))
    fireEvent.change(screen.getByRole('combobox', { name: '取流连接方式' }), { target: { value: 'custom' } })
    const proxyInput = screen.getByRole('textbox', { name: '取流代理地址' })
    fireEvent.change(proxyInput, { target: { value: 'socks5://127.0.0.1:1080' } })
    const media = { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080', twitchDirectSegments: false }
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media } }))
    fireEvent.blur(proxyInput)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setNetworkPreferences', {
      patch: { media: { routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080' } },
    }))
  })
  it('omits the removed basic recognition panel switch from 播放与对齐 settings', () => {
    mount()
    expect(screen.queryByRole('switch', { name: /^显示基础识别面板/ })).toBeNull()
  })
  it('puts six platforms in 账号, exposes 插件 section, and keeps clean core Douyu tabs free of detached plugin tabs', async () => {
    mount()
    const sections = screen.getByRole('tablist', { name: '设置分区' })
    expect(within(sections).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['通用', '账号', '插件', '弹幕记录', '房间数据', '画面匹配'])
    const general = screen.getByRole('tablist', { name: '通用' })
    for (const name of ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch']) expect(within(general).queryByRole('tab', { name })).toBeNull()
    section('账号')
    platform('斗鱼')
    const platforms = screen.getByRole('tablist', { name: '账号平台' })
    const directTabs = within(platforms).getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]') === platforms)
    expect(directTabs.map(tab => tab.textContent)).toEqual(['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch'])
    expect(document.querySelectorAll('.settings .side-nav')).toHaveLength(1)
    expect(screen.queryByRole('tablist', { name: '斗鱼' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '关注' })).toBeNull()
    expect(await screen.findByRole('group', { name: '斗鱼账号 默认账号' })).toBeInTheDocument()
    platform('虎牙')
    expect(screen.queryByRole('tablist', { name: '斗鱼' })).toBeNull()
    expect(screen.getByRole('tabpanel', { name: '虎牙' })).toBeInTheDocument()
  })

  it('retains account platform selection across switches and reopening', async () => {
    const view = mount()
    section('账号')
    platform('哔哩哔哩')
    platform('虎牙')
    view.unmount()
    mount(null, view.session)
    section('账号')
    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '虎牙' })).toHaveAttribute('aria-selected', 'true')
    platform('斗鱼')
    expect(screen.queryByRole('tablist', { name: '斗鱼' })).toBeNull()
    expect(await screen.findByRole('group', { name: '斗鱼账号 默认账号' })).toBeInTheDocument()
  })

  it('keeps core Douyu account page flat without Following, plugin, or room-task tabs even if a stale tab was remembered', async () => {
    remember('douyu:tab', 'backpack')
    mount()
    section('账号')
    platform('斗鱼')
    expect(screen.queryByRole('tablist', { name: '斗鱼' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '关注' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '实验性' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '背包' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '房间任务' })).toBeNull()
    expect(await screen.findByRole('group', { name: '斗鱼账号 默认账号' })).toBeInTheDocument()
  })

  it('searches across settings items and jumps directly to the matching section and sub-page', async () => {
    mount()
    const searchInput = screen.getByRole('searchbox', { name: '搜索设置项' })
    fireEvent.change(searchInput, { target: { value: 'socks5' } })
    const listbox = await screen.findByRole('listbox', { name: '设置搜索结果' })
    const option = within(listbox).getByRole('option', { name: /网络与代理设置/ })
    fireEvent.click(option)
    expect(await screen.findByRole('region', { name: '网络' })).toBeInTheDocument()
    expect(searchInput).toHaveValue('')
  })

  it('customizes player dock button visibility, horizontal order, and reset in 播放与对齐', async () => {
    const { session } = mount()
    const dockGroup = screen.getByRole('region', { name: '底部控制栏' })
    const previewBar = within(dockGroup).getByRole('list', { name: '底栏当前显示按钮' })
    expect(dockGroup.querySelector('.dock-stage-ghost-left')).toBeNull()
    expect(dockGroup.querySelector('.dock-stage-ghost-center')).toBeNull()
    expect(dockGroup.querySelector('.dock-stage-timeline')).toBeNull()
    expect(within(previewBar).getByRole('button', { name: /^画中画$/ })).toBeInTheDocument()
    const hidePipBtn = within(dockGroup).getByRole('button', { name: '隐藏底栏按钮 画中画' })
    expect(hidePipBtn).not.toHaveAttribute('title')
    expect(hidePipBtn.querySelector('svg')).not.toBeNull()

    // Hide 画中画 via its quick-hide button -> disappears from horizontal bar and appears in hidden tray.
    await act(async () => {
      fireEvent.click(hidePipBtn)
    })
    expect(session.snapshot.settings.dockLayout.hidden).toContain('builtin:pip')
    expect(within(previewBar).queryByRole('button', { name: /^画中画$/ })).toBeNull()
    const restorePip = within(dockGroup).getByRole('listitem', { name: '恢复显示 画中画' })
    expect(restorePip).toBeInTheDocument()

    // Select 全屏 on the horizontal bar and nudge left -> 全屏 moves left of 弹幕.
    fireEvent.click(within(previewBar).getByRole('button', { name: /^全屏$/ }))
    await act(async () => {
      fireEvent.click(within(dockGroup).getByRole('button', { name: '左移 全屏' }))
    })
    expect(session.snapshot.settings.dockLayout.order.indexOf('builtin:fullscreen'))
      .toBeLessThan(session.snapshot.settings.dockLayout.order.indexOf('builtin:danmaku'))

    // Restore 画中画 from the hidden tray -> reappears on horizontal bar.
    await act(async () => { fireEvent.click(restorePip) })
    expect(session.snapshot.settings.dockLayout.hidden).not.toContain('builtin:pip')
    expect(within(previewBar).getByRole('button', { name: /^画中画$/ })).toBeInTheDocument()

    await act(async () => { fireEvent.click(within(dockGroup).getByRole('button', { name: '恢复默认' })) })
    expect(session.snapshot.settings.dockLayout).toEqual({ order: [], hidden: [] })
  })

  it('slides buttons horizontally in-bar without floating ghosts, isolates pointerId, handles scrollLeft & mixed widths, and keeps clicks responsive', async () => {
    const { session } = mount()
    const dockGroup = screen.getByRole('region', { name: '底部控制栏' })
    const previewBar = within(dockGroup).getByRole('list', { name: '底栏当前显示按钮' })

    // Verify danmaku + tune renders as two dedicated cells for equal icon rhythm inside the coupled unit.
    const danmakuSlot = previewBar.querySelector<HTMLElement>('[data-dock-slot-id="builtin:danmaku"]')!
    expect(danmakuSlot.querySelectorAll('.dock-glyph-dm-cell')).toHaveLength(2)

    // Stub geometry reflecting live DOM order + inline translate3d(Xpx, ...) with mixed widths
    // (danmaku=78px, others=36px, gap=6px) and a dynamic scrollLeft offset.
    let currentScrollLeft = 80
    Object.defineProperty(previewBar, 'scrollLeft', { configurable: true, get: () => currentScrollLeft })
    vi.spyOn(previewBar, 'getBoundingClientRect').mockReturnValue({
      left: 100, right: 400, top: 200, bottom: 248, width: 300, height: 48, x: 100, y: 200, toJSON: () => {},
    })
    const parseTranslateX = (transform: string): number => {
      const m = /translate3d\(([-\d.]+)px/.exec(transform)
      return m ? Number(m[1]) : 0
    }
    const stubSlotRect = (slot: HTMLElement): void => {
      vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() => {
        const siblings = [...previewBar.querySelectorAll<HTMLElement>('[data-dock-slot-id]')]
        let x = 104
        for (const sib of siblings) {
          const w = sib.dataset.dockSlotId === 'builtin:danmaku' ? 78 : 36
          if (sib === slot) {
            const left = x + parseTranslateX(slot.style.transform)
            return { left, right: left + w, top: 206, bottom: 242, width: w, height: 36, x: left, y: 206, toJSON: () => {} }
          }
          x += w + 6
        }
        return { left: 104, right: 140, top: 206, bottom: 242, width: 36, height: 36, x: 104, y: 206, toJSON: () => {} }
      })
    }
    for (const slot of previewBar.querySelectorAll<HTMLElement>('[data-dock-slot-id]')) {
      stubSlotRect(slot)
    }

    const pipSlot = previewBar.querySelector<HTMLElement>('[data-dock-slot-id="builtin:pip"]')!
    const cameraSlot = previewBar.querySelector<HTMLElement>('[data-dock-slot-id="builtin:camera"]')!
    const captureSlot = previewBar.querySelector<HTMLElement>('[data-dock-slot-id="builtin:capture"]')!
    const pipBtn = within(pipSlot).getByRole('button', { name: /^画中画$/ })

    // 1. Begin dragging 画中画 (index 3, pointerId=1) left by 84px (two 42px slots) to index 1:
    // NO floating ghost & NO drop caret should render; dragged slot moves strictly horizontally while
    // displaced siblings (camera, capture) smoothly slide right by +(36 + 6) = +42px.
    fireEvent.pointerDown(pipBtn, { button: 0, pointerId: 1, clientX: 248, clientY: 224 })
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 164, clientY: 310 })
    expect(document.querySelector('.dock-drag-ghost')).toBeNull()
    expect(previewBar.querySelector('.dock-drop-caret')).toBeNull()
    expect(previewBar.classList.contains('is-reordering')).toBe(true)
    expect(pipSlot.style.transform).toBe('translate3d(-84px, 0, 0)')
    expect(cameraSlot.style.transform).toBe('translate3d(42px, 0, 0)')
    expect(captureSlot.style.transform).toBe('translate3d(42px, 0, 0)')

    // 2. Unrelated pointerId=2 pointerup MUST NOT commit or terminate pointerId=1's drag!
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 50, clientY: 50 })
    expect(previewBar.classList.contains('is-reordering')).toBe(true)
    expect(session.snapshot.settings.dockLayout.order).toEqual([])

    // 3. Account for live scrollLeft change during drag: scrolling left by 42px shifts content pointer
    // another -42px left (total -126px -> index 0), clamping cleanly at the leftmost slot!
    currentScrollLeft = 38
    fireEvent.scroll(previewBar)
    expect(pipSlot.style.transform).toBe('translate3d(-126px, 0, 0)')

    // 4. Release pointerId=1 while session.updateSettings defers snapshot emission via queueMicrotask:
    // transforms MUST remain held until the reordered DOM commits so zero stale-order FLIP bounce fires!
    const animateCalls: Array<{ id: string; keyframes: unknown }> = []
    const origAnimate = HTMLElement.prototype.animate
    HTMLElement.prototype.animate = function mockAnimate(keyframes: Keyframe[] | PropertyIndexedKeyframes | null) {
      animateCalls.push({ id: this.dataset.dockSlotId ?? '', keyframes })
      return { cancel() {}, finished: Promise.resolve() } as unknown as Animation
    }
    try {
      await act(async () => {
        fireEvent.pointerUp(window, { pointerId: 1, clientX: 164, clientY: 310 })
      })
    } finally {
      HTMLElement.prototype.animate = origAnimate
    }
    expect(previewBar.classList.contains('is-reordering')).toBe(false)
    expect(session.snapshot.settings.dockLayout.hidden).not.toContain('builtin:pip')
    expect(session.snapshot.settings.dockLayout.order[0]).toBe('builtin:pip')
    expect(animateCalls).toEqual([])

    // 5. Wait a tick so the post-drag click suppression resets, then clicking a button remains responsive.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    fireEvent.click(within(previewBar).getByRole('button', { name: /^全屏$/ }))
    expect(within(previewBar).getByRole('button', { name: /^全屏$/ })).toHaveAttribute('aria-pressed', 'true')

    // 6. Dragging the wider coupled 弹幕 slot (78px) left past a 36px neighbor shifts that neighbor
    // by +(78 + 6) = +84px, and pressing Escape cancels cleanly without mutating dockLayout.
    const orderBeforeCancel = [...session.snapshot.settings.dockLayout.order]
    const castSlot = previewBar.querySelector<HTMLElement>('[data-dock-slot-id="builtin:cast"]')!
    const danmakuBtn = within(danmakuSlot).getByRole('button', { name: /^弹幕$/ })
    fireEvent.pointerDown(danmakuBtn, { button: 0, pointerId: 3, clientX: 350, clientY: 224 })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 308, clientY: 224 })
    expect(danmakuSlot.style.transform).toBe('translate3d(-42px, 0, 0)')
    expect(castSlot.style.transform).toBe('translate3d(84px, 0, 0)')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(previewBar.classList.contains('is-reordering')).toBe(false)
    expect(session.snapshot.settings.dockLayout.order).toEqual(orderBeforeCancel)
  })

  it('keeps every login entry reachable while watching a Huya room', async () => {
    mount('huya:kpl')
    section('账号')
    for (const [name, method, args] of [
      ['斗鱼', 'loginDouyuAccount', { id: 'default' }],
      ['哔哩哔哩', 'login', { platform: 'bilibili' }],
      ['虎牙', 'login', { platform: 'huya' }],
      ['YouTube', 'login', { platform: 'youtube' }],
      ['Twitch', 'login', { platform: 'twitch' }],
    ] as const) {
      platform(name)
      await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: '登录' }))
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(method, args))
    }
    expect(screen.queryByText('弹幕记录仅支持斗鱼')).toBeNull()
  })

  it('shows browser-neutral standalone login prompts and Edge/Chrome/Firefox import hints for YouTube and Twitch', async () => {
    let resolveLogin!: (value: { ok: false; code: string; message: string }) => void
    vi.spyOn(apiClient, 'login').mockImplementation(() => new Promise(resolve => { resolveLogin = resolve }))
    mount()
    section('账号')
    for (const name of ['YouTube', 'Twitch'] as const) {
      platform(name)
      const importBtn = await screen.findByRole('button', { name: '从浏览器导入' })
      expect(importBtn).toHaveAttribute('title', expect.stringContaining('Edge'))
      await waitFor(() => expect(screen.getByRole('button', { name: '登录' })).toBeEnabled())
      fireEvent.click(screen.getByRole('button', { name: '登录' }))
      expect(screen.getByRole('status')).toHaveTextContent(
        name === 'YouTube'
          ? '请在弹出的浏览器窗口中登录，登录完成后将自动关闭窗口（如未自动关闭请手动关闭）'
          : '请在弹出的浏览器窗口中登录，完成后关闭该窗口',
      )
      await act(async () => resolveLogin({ ok: false, code: 'login-cancelled', message: '已取消登录' }))
    }
  })

  it('exposes the manual cookie import entry across all six platforms in account settings', async () => {
    mount()
    section('账号')
    for (const name of ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch'] as const) {
      platform(name)
      const manualButtons = await screen.findAllByRole('button', { name: '导入 Cookie' })
      expect(manualButtons.length).toBeGreaterThan(0)
      await waitFor(() => expect(manualButtons[0]!).toBeEnabled())
      fireEvent.click(manualButtons[0]!)
      const dialog = await screen.findByRole('dialog', { name: `导入 ${name} Cookie` })
      expect(within(dialog).getByLabelText('Cookie 内容')).toBeInTheDocument()
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: `导入 ${name} Cookie` })).toBeNull())
    }
  })

  it('shows and persists the Windows fullscreen flicker compatibility toggle only on Windows', async () => {
    vi.stubGlobal('streamSyncer', {
      platform: 'win32',
      invoke: invoke as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
    } satisfies StreamSyncerBridge)
    const fallbackInvoke = invoke.getMockImplementation()
    let nextDecoderValue: Record<string, unknown> = {
      mode: 'auto',
      effectiveMode: 'auto',
      restartRequired: false,
      forcedByCommandLine: false,
      directComposition: 'auto',
      effectiveDirectComposition: 'auto',
      directCompositionRestartRequired: false,
      directCompositionForcedByCommandLine: false,
    }
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getDecoderPreferences') return { ok: true, value: nextDecoderValue }
      if (method === 'setDecoderPreferences') {
        return { ok: true, value: {
          mode: 'auto',
          effectiveMode: 'auto',
          restartRequired: false,
          forcedByCommandLine: false,
          directComposition: 'disabled',
          effectiveDirectComposition: 'auto',
          directCompositionRestartRequired: true,
          directCompositionForcedByCommandLine: false,
        } }
      }
      return fallbackInvoke ? fallbackInvoke(method) : { ok: true, value: {} }
    })
    try {
      const view = mount()
      const compat = await screen.findByRole('switch', { name: /^防全屏闪烁兼容模式/ })
      await waitFor(() => expect(compat).toBeEnabled())
      expect(compat).not.toBeChecked()
      expect(screen.queryByRole('button', { name: '立即重启生效' })).toBeNull()
      fireEvent.click(compat)
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('setDecoderPreferences', { directComposition: 'disabled' }))
      expect(await screen.findByText('重启后启用防全屏闪烁兼容模式，当前仍是默认合成模式')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '立即重启生效' })).toBeEnabled()
      view.unmount()

      // Explicit --disable-direct-composition CLI flag explains how to revert and omits immediate restart.
      forgetAll()
      nextDecoderValue = {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'auto',
        effectiveDirectComposition: 'disabled',
        directCompositionRestartRequired: true,
        directCompositionForcedByCommandLine: true,
      }
      const cliView = mount()
      expect(await screen.findByText(/本次启动通过命令行参数 --disable-direct-composition 禁用了 DirectComposition 合成/)).toBeInTheDocument()
      expect(screen.queryByText(/重启后恢复默认合成模式/)).toBeNull()
      expect(screen.queryByRole('button', { name: '立即重启生效' })).toBeNull()
      cliView.unmount()

      forgetAll()
      vi.stubGlobal('streamSyncer', {
        platform: 'darwin',
        invoke: invoke as StreamSyncerBridge['invoke'],
        subscribeDanmaku: () => () => {},
        subscribeDouyuAccounts: () => () => {},
        subscribeDouyuTasks: () => () => {},
      } satisfies StreamSyncerBridge)
      nextDecoderValue = {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'auto',
        effectiveDirectComposition: 'auto',
        directCompositionRestartRequired: false,
        directCompositionForcedByCommandLine: false,
      }
      mount()
      await waitFor(() => expect(screen.getByRole('switch', { name: /^软件解码/ })).toBeEnabled())
      expect(screen.queryByRole('switch', { name: /^防全屏闪烁兼容模式/ })).toBeNull()
    } finally {
      if (fallbackInvoke) invoke.mockImplementation(fallbackInvoke)
    }
  })
})

describe('decoding hardware acceleration safe-mode status and recovery', () => {
  const defaultDecoder = { mode: 'auto' as const, effectiveMode: 'auto' as const, restartRequired: false, forcedByCommandLine: false }
  const safeModeState: HardwareAccelerationState = {
    enabled: false,
    safeModeActive: true,
    persistedSafeMode: true,
    reason: 'gpu-crash',
    forcedByCommandLine: false,
    recoveryPending: false,
    probing: false,
    probeTrigger: null,
    canRecover: true,
    canRestartToRecover: true,
  }

  function decodingRegion(): HTMLElement {
    return screen.getByRole('region', { name: '解码与显示' })
  }

  it('renders 解码与显示 directly and hides GPU 硬件加速 row when hardware acceleration is healthy', async () => {
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({
      ok: true,
      value: {
        enabled: true,
        safeModeActive: false,
        persistedSafeMode: false,
        reason: null,
        forcedByCommandLine: false,
        recoveryPending: false,
        probing: false,
        probeTrigger: null,
        canRecover: false,
        canRestartToRecover: false,
      },
    })
    mount()
    const region = decodingRegion()
    await waitFor(() => expect(within(region).getByRole('switch', { name: /^软件解码/ })).toBeEnabled())
    expect(screen.queryByText('兼容与排障')).toBeNull()
    expect(within(region).queryByText('GPU 硬件加速')).toBeNull()
    expect(within(region).queryByText('已启用')).toBeNull()
    expect(region.querySelector('.safe-mode-card')).toBeNull()
    expect(region.querySelector('.note-warn')).toBeNull()
  })

  it('shows a convenient 立即重启生效 button after toggling 软件解码 and handles restart failure cleanly', async () => {
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({
      ok: true,
      value: {
        enabled: true,
        safeModeActive: false,
        persistedSafeMode: false,
        reason: null,
        forcedByCommandLine: false,
        recoveryPending: false,
        probing: false,
        probeTrigger: null,
        canRecover: false,
        canRestartToRecover: false,
      },
    })
    const saveDecoder = vi.spyOn(apiClient, 'setDecoderPreferences').mockResolvedValueOnce({
      ok: true,
      value: { mode: 'software', effectiveMode: 'auto', restartRequired: true, forcedByCommandLine: false },
    })
    const restart = vi.spyOn(apiClient, 'restartApplication')
      .mockResolvedValueOnce({ ok: false, code: 'busy', message: '已有操作正在执行，请稍后重试' })
      .mockResolvedValueOnce({ ok: true, value: { restarting: true } })

    mount()
    const region = within(decodingRegion())
    const toggle = region.getByRole('switch', { name: /^软件解码/ })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(region.queryByRole('button', { name: '立即重启生效' })).toBeNull()

    fireEvent.click(toggle)
    await waitFor(() => expect(saveDecoder).toHaveBeenCalledExactlyOnceWith({ mode: 'software' }))
    expect(await region.findByText('重启后改为软件解码，当前仍是硬件解码')).toBeInTheDocument()
    const restartBtn = region.getByRole('button', { name: '立即重启生效' })
    expect(restartBtn).toBeEnabled()

    // First click fails -> error alert shown and restart button restored
    fireEvent.click(restartBtn)
    expect(await region.findByRole('alert')).toHaveTextContent('已有操作正在执行，请稍后重试')
    expect(region.getByRole('button', { name: '立即重启生效' })).toBeEnabled()

    // Second click succeeds -> restarting status shown
    fireEvent.click(region.getByRole('button', { name: '立即重启生效' }))
    expect(await region.findByText('正在重启应用以应用解码设置…')).toBeInTheDocument()
    expect(restart).toHaveBeenCalledTimes(2)
  })

  it('renders 解码与显示 directly enabled when Settings opens with focusCompat target', async () => {
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({
      ok: true,
      value: {
        enabled: true,
        safeModeActive: false,
        persistedSafeMode: false,
        reason: null,
        forcedByCommandLine: false,
        recoveryPending: false,
        probing: false,
        probeTrigger: null,
        canRecover: false,
        canRestartToRecover: false,
      },
    })
    const current = new Session({ createSampler: () => null })
    sessions.push(current)
    render(
      <SessionProvider session={current}>
        <SettingsSheet
          target={{ section: 'general', general: 'playback', focusCompat: 1 }}
          room={null}
          onClose={() => {}}
          onWatch={() => {}}
          onFill={() => {}}
        />
      </SessionProvider>,
    )
    const region = decodingRegion()
    await waitFor(() => expect(within(region).getByRole('switch', { name: /^软件解码/ })).toBeEnabled())
  })

  it('surfaces StartupGuard safe mode with deferred recovery and inline-confirmed immediate restart', async () => {
    const close = vi.fn()
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({ ok: true, value: safeModeState })
    const pendingHw: HardwareAccelerationState = {
      ...safeModeState,
      persistedSafeMode: false,
      recoveryPending: true,
      canRecover: false,
    }
    const recover = vi.spyOn(apiClient, 'recoverHardwareAcceleration')
      .mockResolvedValueOnce({ ok: true, value: { state: pendingHw, restarting: false } })
      .mockResolvedValueOnce({ ok: true, value: { state: pendingHw, restarting: true } })
    mount(null, undefined, close)
    const region = within(decodingRegion())
    expect(await region.findByText('当前处于安全兼容模式（已禁用硬件加速），可能导致高 CPU 占用或播放卡顿')).toBeInTheDocument()
    expect(region.getByText('GPU 硬件加速')).toBeInTheDocument()
    expect(region.getByText(/此前检测到 GPU 进程多次异常退出/)).toBeInTheDocument()

    // Deferred recovery schedules hardware acceleration for next launch without interrupting playback.
    fireEvent.click(region.getByRole('button', { name: '恢复硬件加速（重启后生效）' }))
    expect(await region.findByText('已安排在下次启动时恢复硬件加速，当前会话仍处于安全兼容模式（重启应用后生效）')).toBeInTheDocument()
    expect(recover).toHaveBeenNthCalledWith(1, false)

    // Clicking immediate restart opens an inline confirmation; Escape from elsewhere in the dialog cancels without closing Settings.
    const restartTrigger = region.getByRole('button', { name: '立即重启应用' })
    fireEvent.click(restartTrigger)
    expect(region.getByRole('button', { name: '取消' })).toHaveFocus()
    const softwareSwitch = region.getByRole('switch', { name: /^软件解码/ })
    softwareSwitch.focus()
    fireEvent.keyDown(softwareSwitch, { key: 'Escape', bubbles: true })
    expect(screen.queryByRole('group', { name: '确认重启以恢复硬件加速' })).toBeNull()
    expect(close).not.toHaveBeenCalled()
    expect(region.getByRole('button', { name: '立即重启应用' })).toHaveFocus()

    // Confirming calls recoverHardwareAcceleration(true) and shows restarting status.
    fireEvent.click(region.getByRole('button', { name: '立即重启应用' }))
    fireEvent.click(region.getByRole('button', { name: '确认立即重启' }))
    expect(await region.findByText('正在重启应用以恢复硬件加速…')).toBeInTheDocument()
    expect(recover).toHaveBeenNthCalledWith(2, true)
  })

  it('disables stale cached safe-mode actions when re-reading hardware acceleration state fails and retries cleanly', async () => {
    const readDecoder = vi.spyOn(apiClient, 'getDecoderPreferences')
      .mockResolvedValue({ ok: true, value: { ...defaultDecoder, effectiveMode: 'software' } })
    const readHw = vi.spyOn(apiClient, 'getHardwareAccelerationState')
      .mockResolvedValueOnce({ ok: true, value: safeModeState })
      .mockResolvedValueOnce({ ok: false, code: 'unavailable', message: '硬件加速状态暂时不可用' })
      .mockResolvedValueOnce({ ok: true, value: safeModeState })
    const view = mount()
    const region = within(decodingRegion())
    expect(await region.findByRole('button', { name: '恢复硬件加速（重启后生效）' })).toBeEnabled()

    // Reopen 播放与对齐 when hardware state read fails: cached buttons stay disabled and retry is offered.
    view.unmount()
    mount()
    const reopened = within(decodingRegion())
    expect(await reopened.findByRole('alert')).toHaveTextContent('硬件加速状态暂时不可用')
    expect(reopened.getByRole('button', { name: '恢复硬件加速（重启后生效）' })).toBeDisabled()
    fireEvent.click(reopened.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(reopened.getByRole('button', { name: '恢复硬件加速（重启后生效）' })).toBeEnabled())
    expect(readDecoder).toHaveBeenCalledTimes(3)
    expect(readHw).toHaveBeenCalledTimes(3)
  })

  it('shows command-line GPU disable guidance and allows clearing co-existing persisted safe mode', async () => {
    const cliWithPersisted: HardwareAccelerationState = {
      enabled: false,
      safeModeActive: false,
      persistedSafeMode: true,
      reason: 'command-line',
      forcedByCommandLine: true,
      recoveryPending: false,
      probing: false,
      probeTrigger: null,
      canRecover: true,
      canRestartToRecover: false,
    }
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({ ok: true, value: cliWithPersisted })
    const recover = vi.spyOn(apiClient, 'recoverHardwareAcceleration').mockResolvedValueOnce({
      ok: true,
      value: { state: { ...cliWithPersisted, persistedSafeMode: false, recoveryPending: true, canRecover: false }, restarting: false },
    })
    mount()
    const region = within(decodingRegion())
    expect(await region.findByText(/本次启动通过启动参数或环境变量禁用了硬件加速/)).toBeInTheDocument()
    expect(region.queryByRole('button', { name: /重启/ })).toBeNull()
    fireEvent.click(region.getByRole('button', { name: '清除安全兼容模式标记' }))
    expect(await region.findByText(/已清除安全兼容模式标记/)).toBeInTheDocument()
    expect(recover).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('shows an error alert when recovery persistence fails without losing safe-mode controls', async () => {
    vi.spyOn(apiClient, 'getDecoderPreferences').mockResolvedValueOnce({ ok: true, value: defaultDecoder })
    vi.spyOn(apiClient, 'getHardwareAccelerationState').mockResolvedValueOnce({ ok: true, value: safeModeState })
    vi.spyOn(apiClient, 'recoverHardwareAcceleration').mockResolvedValueOnce({
      ok: false,
      code: 'settings-write-failed',
      message: '硬件加速恢复设置保存失败，请重试',
    })
    mount()
    const region = within(decodingRegion())
    fireEvent.click(await region.findByRole('button', { name: '恢复硬件加速（重启后生效）' }))
    expect(await region.findByRole('alert')).toHaveTextContent('硬件加速恢复设置保存失败，请重试')
    expect(region.getByRole('button', { name: '恢复硬件加速（重启后生效）' })).toBeEnabled()
  })

  it('distinguishes YouTube official standalone login from browser-import login and warns on browser-import', async () => {
    const base = { douyu: anonymous, bilibili: anonymous, huya: anonymous, douyin: anonymous, twitch: anonymous }
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({
      ok: true,
      value: {
        ...base,
        youtube: { ...anonymous, loggedIn: true, loginSource: 'browser-import', nickname: '导入频道', cookieCount: 3, authKeysPresent: ['LOGIN_INFO', 'SAPISID'] },
      },
    })
    const view = mount()
    section('账号')
    platform('YouTube')
    expect(await screen.findByText('（浏览器导入，易失效）')).toBeInTheDocument()
    expect(screen.getByText(/当前登录态来自浏览器导入.*建议点击「重新登录」改用独立窗口登录/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新登录' })).toBeEnabled()
    view.unmount()
    forgetAll()

    statusSpy.mockResolvedValue({
      ok: true,
      value: {
        ...base,
        youtube: { ...anonymous, loggedIn: true, loginSource: 'official', cookieCount: 3, authKeysPresent: ['LOGIN_INFO', 'SAPISID'] },
      },
    })
    mount()
    section('账号')
    platform('YouTube')
    expect(await screen.findByText('（独立窗口登录）')).toBeInTheDocument()
    expect(screen.queryByText(/当前登录态来自浏览器导入/)).toBeNull()
  })

  it('displays calm keepalive status for manual YouTube import with youtubeKeepalive enabled', async () => {
    const base = { douyu: anonymous, bilibili: anonymous, huya: anonymous, douyin: anonymous, twitch: anonymous }
    vi.spyOn(apiClient, 'loginStatus').mockResolvedValue({
      ok: true,
      value: {
        ...base,
        youtube: {
          ...anonymous,
          loggedIn: true,
          loginSource: 'browser-import',
          youtubeKeepalive: true,
          nickname: '无痕保活频道',
          cookieCount: 4,
          authKeysPresent: ['LOGIN_INFO', 'SAPISID'],
        },
      },
    })
    mount()
    section('账号')
    platform('YouTube')
    expect(await screen.findByText('（手动导入 · 自动续期）')).toBeInTheDocument()
    expect(screen.getByText(/当前手动导入的登录态已开启后台自动续期/)).toBeInTheDocument()
    expect(screen.queryByText('（浏览器导入，易失效）')).toBeNull()
    expect(screen.getByText(/通过独立窗口登录 YouTube.*代理已开启/)).toBeInTheDocument()
  })

  it('omits the static 系统代理 status row and 重新检测 button while still showing SOCKS4 error guidance when abnormal', async () => {
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValueOnce({
      ok: true,
      value: {
        ...networkPreferences,
        systemProxy: { type: 'SOCKS', fallbackReason: 'socks4-unsupported' },
      },
    })
    mount()
    generalPage('网络')
    expect(await screen.findByText(/系统代理被识别为 SOCKS4.*HTTP／混合端口.*自定义代理/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新检测' })).toBeNull()
    expect(screen.queryByText('系统代理')).toBeNull()
  })

  it('configures 本地回看缓存 under 播放与对齐 settings with presets, custom validation, dynamic alignment hints, and pending-reload notice', async () => {
    const { session } = mount()
    // Mount an active local buffered stream at default 180 s before opening settings adjustments.
    await act(async () => {
      await session.loadSource('official', {
        kind: 'hls',
        url: 'app://app/buffer/s1/official/g1/index.m3u8',
        input: 'https://live.bilibili.com/6',
        label: 'B站 6',
        loop: false,
        viaProxy: false,
        platform: 'bilibili',
        bufferRetainSeconds: 180,
      })
    })

    generalPage('播放与对齐')
    const group = screen.getByRole('radiogroup', { name: '本地回看缓存' })
    for (const label of ['1 分钟', '3 分钟', '5 分钟', '10 分钟', '自定义']) {
      expect(within(group).getByRole('radio', { name: label })).toBeInTheDocument()
    }
    expect(within(group).getByRole('radio', { name: '3 分钟' })).toBeChecked()
    expect(session.settings.bufferRetentionSeconds).toBe(180)
    expect(screen.getByText(/同时决定最大对齐与回退范围（当前 ±180 秒）；修改后下次载入直播生效/)).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()

    // Select 5 分钟 (300 s): updates saved setting, displays >180 s split-cap hint AND active-stream pending-reload notice.
    await act(async () => { fireEvent.click(within(group).getByRole('radio', { name: '5 分钟' })) })
    expect(session.settings.bufferRetentionSeconds).toBe(300)
    expect(loadSettings().bufferRetentionSeconds).toBe(300)
    expect(screen.getByText(/手动回退上限随缓存放宽至 ±300 秒，自动画面匹配最高支持 180 秒/)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('当前播放中的直播仍沿用 180 秒缓存，重新载入后将使用新的 300 秒设置')

    // Active buffered stream keeps its mounted 180 s limit ("下次生效").
    expect(session.flush().offsetLimits.official).toBe(180)

    // Switch to 自定义: reveals slider, exact numeric input, validation, blur recovery, and reset button.
    await act(async () => { fireEvent.click(within(group).getByRole('radio', { name: '自定义' })) })
    const input = screen.getByRole('spinbutton', { name: '自定义本地回看缓存秒数' })
    expect(input).toHaveValue(300)

    // Enter invalid value (< 30) -> shows error and does NOT overwrite saved setting; blur restores valid value.
    await act(async () => { fireEvent.change(input, { target: { value: '15' } }) })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('请输入 30 到 600 之间的整数秒')).toBeInTheDocument()
    expect(session.settings.bufferRetentionSeconds).toBe(300)

    await act(async () => { fireEvent.blur(input) })
    expect(input).toHaveValue(300)
    expect(input).toHaveAttribute('aria-invalid', 'false')

    // Enter valid custom value (90 s) -> persists immediately and updates hint.
    await act(async () => { fireEvent.change(input, { target: { value: '90' } }) })
    expect(session.settings.bufferRetentionSeconds).toBe(90)
    expect(loadSettings().bufferRetentionSeconds).toBe(90)
    expect(screen.getByText(/当前 ±90 秒/)).toBeInTheDocument()

    // Click 恢复默认（3 分钟）-> resets to 180 s and clears pending-reload notice since mounted stream is 180 s.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '恢复默认（3 分钟）' })) })
    expect(session.settings.bufferRetentionSeconds).toBe(180)
    expect(loadSettings().bufferRetentionSeconds).toBe(180)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('manages cross-platform live notifications and legacy Douyu shutoff inside 通用 -> 播放与对齐 -> 开播提醒', async () => {
    const savedFixtures = [
      {
        id: 'room-bili',
        role: 'official',
        platform: 'bilibili',
        input: 'https://live.bilibili.com/777',
        label: 'B站主播',
        notify: false,
        metadata: { nickname: 'B站主播', status: 'live' },
      },
      {
        id: 'room-douyu',
        role: 'commentary',
        platform: 'douyu',
        input: 'https://www.douyu.com/288016',
        label: '斗鱼主播',
        notify: true,
        metadata: { nickname: '斗鱼主播', status: 'offline' },
      },
      {
        id: 'room-direct',
        role: 'official',
        platform: 'direct',
        input: 'https://example.com/live.m3u8',
        label: '直链源',
      },
    ]
    let legacyEnabled = true
    const fallbackInvoke = invoke.getMockImplementation()
    invoke.mockImplementation(async (method: string, args?: unknown) => {
      if (method === 'listSavedRooms') return { ok: true, value: savedFixtures }
      if (method === 'setSavedRoomNotify') {
        const { id, notify } = args as { id: string; notify: boolean }
        const found = savedFixtures.find(item => item.id === id)!
        found.notify = notify
        return { ok: true, value: { ...found } }
      }
      if (method === 'getDouyuLiveNotifications') {
        return { ok: true, value: { enabled: legacyEnabled, rooms: legacyEnabled ? ['288016'] : [], followedAccountId: legacyEnabled ? 'default' : null } }
      }
      if (method === 'setDouyuLiveNotifications') {
        const { enabled } = args as { enabled: boolean }
        legacyEnabled = enabled
        return { ok: true, value: { enabled, rooms: [], followedAccountId: null } }
      }
      return fallbackInvoke ? fallbackInvoke(method) : { ok: true, value: {} }
    })

    try {
      const onOpenFavorites = vi.fn()
      const { session } = mount(null, undefined, () => {}, onOpenFavorites)
      const liveGroup = screen.getByRole('region', { name: '开播提醒' })

      // System notification switch updates session setting.
      const sysSwitch = within(liveGroup).getByRole('switch', { name: /开播时发送系统通知/ })
      const initialSystemNotice = session.snapshot.settings.savedRoomSystemNotice
      await act(async () => {
        fireEvent.click(sysSwitch)
      })
      expect(session.snapshot.settings.savedRoomSystemNotice).toBe(!initialSystemNotice)
      if (initialSystemNotice) expect(sysSwitch).not.toBeChecked()
      else expect(sysSwitch).toBeChecked()

      // Lists watchable cross-platform saved rooms (bilibili + douyu) and excludes direct streams.
      const biliSwitch = await within(liveGroup).findByRole('switch', { name: '开播提醒 B站主播' })
      const douyuSwitch = within(liveGroup).getByRole('switch', { name: '开播提醒 斗鱼主播' })
      expect(biliSwitch).not.toBeChecked()
      expect(douyuSwitch).toBeChecked()
      expect(within(liveGroup).queryByText('直链源')).toBeNull()

      fireEvent.click(biliSwitch)
      await waitFor(() => expect(biliSwitch).toBeChecked())
      expect(invoke).toHaveBeenCalledWith('setSavedRoomNotify', { id: 'room-bili', notify: true })

      // Opens Favorites shortcut cleanly.
      fireEvent.click(within(liveGroup).getByRole('button', { name: '打开收藏夹' }))
      expect(onOpenFavorites).toHaveBeenCalledTimes(1)

      // Legacy Douyu follow-list reminder notice offers safe one-click shutoff.
      const stopLegacy = await within(liveGroup).findByRole('button', { name: '关闭旧版提醒' })
      fireEvent.click(stopLegacy)
      await waitFor(() => expect(within(liveGroup).queryByRole('button', { name: '关闭旧版提醒' })).toBeNull())
      expect(invoke).toHaveBeenCalledWith('setDouyuLiveNotifications', { enabled: false })
    } finally {
      if (fallbackInvoke) invoke.mockImplementation(fallbackInvoke)
    }
  })

  it('surfaces legacy Douyu notification read errors with retry and direct shutoff controls', async () => {
    let attempts = 0
    const fallbackInvoke = invoke.getMockImplementation()
    invoke.mockImplementation(async (method: string, args?: unknown) => {
      if (method === 'getDouyuLiveNotifications') {
        attempts += 1
        if (attempts === 1) return { ok: false, code: 'read-failed', message: 'IPC 超时' }
        return { ok: true, value: { enabled: true, rooms: ['288016'], followedAccountId: 'default' } }
      }
      if (method === 'setDouyuLiveNotifications') {
        const { enabled } = args as { enabled: boolean }
        return { ok: true, value: { enabled, rooms: [], followedAccountId: null } }
      }
      return fallbackInvoke ? fallbackInvoke(method) : { ok: true, value: {} }
    })

    try {
      mount()
      const liveGroup = screen.getByRole('region', { name: '开播提醒' })
      const alert = await within(liveGroup).findByRole('alert')
      expect(alert).toHaveTextContent('旧版斗鱼关注提醒状态读取失败：IPC 超时')
      expect(within(liveGroup).getByRole('button', { name: '关闭旧版提醒' })).toBeEnabled()

      // Clicking 重试 re-reads state and surfaces the active legacy monitor banner cleanly.
      fireEvent.click(within(liveGroup).getByRole('button', { name: '重试' }))
      expect(await within(liveGroup).findByText(/检测到旧版斗鱼关注列表开播提醒仍在运行/)).toBeInTheDocument()

      // Shutoff works cleanly afterwards.
      fireEvent.click(within(liveGroup).getByRole('button', { name: '关闭旧版提醒' }))
      await waitFor(() => expect(within(liveGroup).queryByRole('button', { name: '关闭旧版提醒' })).toBeNull())
      expect(invoke).toHaveBeenCalledWith('setDouyuLiveNotifications', { enabled: false })
    } finally {
      if (fallbackInvoke) invoke.mockImplementation(fallbackInvoke)
    }
  })

  it('re-jumps cleanly on repeated search for 开播提醒 and 哔哩哔哩 without replaying after manual switch', () => {
    mount()
    const searchInput = screen.getByRole('searchbox', { name: '搜索设置项' })

    // 1. Switch to 网络, then search 开播提醒 -> returns to 播放与对齐.
    generalPage('网络')
    fireEvent.focus(searchInput)
    fireEvent.change(searchInput, { target: { value: '开播提醒' } })
    const list1 = screen.getByRole('listbox', { name: '设置搜索结果' })
    fireEvent.click(within(list1).getByRole('option', { name: /开播提醒与系统通知/ }))
    expect(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name: '播放与对齐' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('region', { name: '开播提醒' })).toBeInTheDocument()

    // 2. Search 哔哩哔哩 -> switches to 账号 -> 哔哩哔哩, manually switch to 斗鱼, repeat search -> jumps back to 哔哩哔哩.
    fireEvent.focus(searchInput)
    fireEvent.change(searchInput, { target: { value: '哔哩哔哩' } })
    const list2 = screen.getByRole('listbox', { name: '设置搜索结果' })
    fireEvent.click(within(list2).getByRole('option', { name: /哔哩哔哩账号登录/ }))
    const platforms = screen.getByRole('tablist', { name: '账号平台' })
    expect(within(platforms).getByRole('tab', { name: '哔哩哔哩' })).toHaveAttribute('aria-selected', 'true')

    platform('斗鱼')
    expect(within(platforms).getByRole('tab', { name: '斗鱼' })).toHaveAttribute('aria-selected', 'true')

    fireEvent.focus(searchInput)
    fireEvent.change(searchInput, { target: { value: '哔哩哔哩' } })
    const list3 = screen.getByRole('listbox', { name: '设置搜索结果' })
    fireEvent.click(within(list3).getByRole('option', { name: /哔哩哔哩账号登录/ }))
    expect(within(platforms).getByRole('tab', { name: '哔哩哔哩' })).toHaveAttribute('aria-selected', 'true')

    // 3. Manually switch back to 斗鱼, leave 账号 and return -> consumed override must NOT hijack back to 哔哩哔哩.
    platform('斗鱼')
    section('通用')
    section('账号')
    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '斗鱼' })).toHaveAttribute('aria-selected', 'true')
  })

  it('consumes initial account target once and never replays it after top-section remount', () => {
    const current = new Session({ createSampler: () => null })
    sessions.push(current)
    render(
      <SessionProvider session={current}>
        <SettingsSheet
          target={{ section: 'accounts', account: 'bilibili' }}
          room={null}
          onClose={() => {}}
          onWatch={() => {}}
          onFill={() => {}}
        />
      </SessionProvider>,
    )

    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '哔哩哔哩' })).toHaveAttribute('aria-selected', 'true')

    platform('斗鱼')
    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '斗鱼' })).toHaveAttribute('aria-selected', 'true')

    section('通用')
    section('账号')
    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '斗鱼' })).toHaveAttribute('aria-selected', 'true')
  })
})
