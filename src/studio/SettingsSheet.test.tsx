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
  return { ok: true, value: {} }
})

beforeEach(() => {
  forgetAll()
  invoke.mockClear()
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'], subscribeDanmaku: () => () => {},
    subscribeDouyuAccounts: () => () => {}, subscribeDouyuTasks: () => () => {},
  } satisfies StreamSyncerBridge)
})
afterEach(() => {
  cleanup()
  for (const session of sessions.splice(0)) session.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mount(room: string | null = null, session?: Session, onClose: () => void = () => {}): ReturnType<typeof render> & { session: Session } {
  const current = session ?? new Session({ createSampler: () => null })
  if (!session) sessions.push(current)
  const view = render(<SessionProvider session={current}><SettingsSheet target={{ section: 'general' }} room={room}
    onClose={onClose} onWatch={() => {}} onFill={() => {}} /></SessionProvider>)
  return { ...view, session: current }
}
function section(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分区' })).getByRole('tab', { name }))
}
function platform(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name }))
}
function douyuTab(name: string): HTMLElement {
  return within(screen.getByRole('tablist', { name: '斗鱼' })).getByRole('tab', { name: new RegExp('^' + name) })
}

function generalPage(name: string): void {
  fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name }))
}

function shortcutRow(action: string): ReturnType<typeof within> {
  return within(screen.getByRole('rowheader', { name: action }).closest('tr')!)
}

describe('playback diagnostics settings', () => {
  it('shows both stall summaries only in general tools without another export button', async () => {
    const current = new Session({ createSampler: () => null })
    sessions.push(current)
    const initial = current.snapshot
    vi.spyOn(current, 'snapshot', 'get').mockReturnValue({ ...initial, playbackDiagnostics: {
      official: { durationMs: 2500, category: 'fetch', hint: '播放器未收到新数据', ongoing: false },
      commentary: { durationMs: 4100, category: 'playback', hint: '已收到数据但画面未更新', ongoing: true },
    } })
    invoke.mockResolvedValueOnce({ ok: true, value: {
      tools: [], fixturesAvailable: false, provider: { available: true, source: 'bundled' },
      update: { phase: 'idle', message: '', downloadedBytes: 0, totalBytes: 0 },
    } })
    mount(null, current)
    expect(screen.queryByText(/最近卡顿/)).toBeNull()
    generalPage('取流工具')
    const tools = within(screen.getByRole('region', { name: '取流工具' }))
    await tools.findByText('暂无取流工具')
    expect(tools.getByText('画面最近卡顿').closest('div')).toHaveTextContent('2.5 秒，播放器未收到新数据')
    expect(tools.getByText('解说最近卡顿').closest('div')).toHaveTextContent('4.1 秒（尚未恢复），已收到数据但画面未更新')
    expect(tools.getAllByRole('button', { name: '导出诊断报告' })).toHaveLength(1)
    expect(tools.queryByRole('button', { name: '导出播放诊断' })).toBeNull()
    generalPage('对齐')
    expect(screen.queryByText(/最近卡顿/)).toBeNull()
  })
})

describe('player shortcut settings', () => {
  it('lists all fourteen player actions after the alignment tab and shows linked-seek guidance and steps', async () => {
    mount()
    const tabs = within(screen.getByRole('tablist', { name: '通用' })).getAllByRole('tab')
    expect(tabs.slice(0, 4).map(tab => tab.textContent)).toEqual(['对齐', '画质', '快捷键', '网络'])
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: '10 秒' })) })
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: '0.25 秒' })) })
    generalPage('快捷键')
    expect(screen.getByRole('switch', { name: '启用快捷键' })).toBeChecked()
    expect(screen.getByText(/同步后退／前进会保持两路相对同步一起回看或前进/)).toBeInTheDocument()
    const expected = [
      ['播放／暂停', '空格'], ['同步后退', '←'], ['同步前进', '→'],
      ['回退画面', ',', '['], ['回退解说', '.', ']'], ['自动对齐', 'A'],
      ['刷新当前片源', 'R'],
      ['开关画面声音', '1'], ['开关解说声音', '2'], ['切换画面／解说声音', 'S'],
      ['开关弹幕', 'D'], ['展开／收起弹幕栏', 'C'], ['快捷发弹幕', 'T'], ['全屏', 'F'],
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
      expect(shortcutRow(action).getByText('10 秒')).toBeInTheDocument()
      expect(shortcutRow(action).getByText('Shift：0.25 秒')).toBeInTheDocument()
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
    await act(async () => session.updateSettings({ largeStepSeconds: 10 }))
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
    expect(loadSettings()).toMatchObject({ shortcuts: DEFAULT_SETTINGS.shortcuts, largeStepSeconds: 10 })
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

async function mountNetwork(onClose: () => void = () => {}): Promise<ReturnType<typeof mount>> {
  vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: networkPreferences })
  const view = mount(null, undefined, onClose)
  generalPage('网络')
  await screen.findByRole('textbox', { name: '来源地址' })
  return view
}

describe('network settings draft', () => {
  it.each([false, true])('hides editable values until the first read with cached state %s completes', async cached => {
    if (cached) remember('network', { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'http://cached.invalid:7890' } })
    let complete!: (result: { ok: true; value: NetworkPreferenceState }) => void
    vi.spyOn(apiClient, 'getNetworkPreferences').mockImplementation(() => new Promise(resolve => { complete = resolve }))
    mount()
    generalPage('网络')
    expect(screen.getByText('正在读取')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: '取流连接方式' })).toBeNull()
    expect(screen.queryByRole('switch', { name: /^国内平台直接连接/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存取流网络设置' })).toBeNull()
    await act(async () => complete({ ok: true, value: { ...networkPreferences, domesticRouting: 'system', media: { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'socks5://fresh.invalid:1080' } } }))
    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    expect(screen.getByRole('textbox', { name: '取流代理地址' })).toHaveValue('socks5://fresh.invalid:1080')
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeDisabled()
  })

  it('keeps cached values hidden after a failed read and refreshes them on retry', async () => {
    remember('network', { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 99000 } })
    vi.spyOn(apiClient, 'getNetworkPreferences')
      .mockResolvedValueOnce({ ok: false, code: 'read-failed', message: '读取失败' })
      .mockResolvedValueOnce({ ok: true, value: networkPreferences })
    mount()
    generalPage('网络')
    await screen.findByRole('alert')
    expect(screen.queryByRole('spinbutton', { name: '请求超时秒数' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('spinbutton', { name: '请求超时秒数' })).toHaveValue(0)
  })

  it('saves domestic routing with the rest of the draft only when it differs and reports success in place', async () => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, domesticRouting: 'system', media: { ...DEFAULT_MEDIA_NETWORK, requestTimeoutMs: 30000 } } })
    await mountNetwork()
    const button = screen.getByRole('button', { name: '保存取流网络设置' })
    const direct = screen.getByRole('switch', { name: /^国内平台直接连接/ })
    expect(button).toBeDisabled()
    expect(screen.getByRole('button', { name: '放弃改动' })).toBeDisabled()
    fireEvent.click(direct)
    expect(button).toBeEnabled()
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(direct)
    expect(button).toBeDisabled()
    fireEvent.click(direct)
    fireEvent.change(screen.getByRole('spinbutton', { name: '请求超时秒数' }), { target: { value: '30' } })
    fireEvent.click(button)
    expect(await screen.findByText('网络设置已保存')).toBeInTheDocument()
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { domesticRouting: 'system', media: { requestTimeoutMs: 30000 } } })
    expect(button).toBeDisabled()
    fireEvent.click(direct)
    expect(screen.queryByText('网络设置已保存')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '放弃改动' }))
    expect(direct).not.toBeChecked()
    expect(button).toBeDisabled()
  })

  it('refreshes untouched fields after the other window saves while preserving an unsaved source', async () => {
    const read = vi.spyOn(apiClient, 'getNetworkPreferences')
    let receive!: (event: FeatureEvent) => void
    const unsubscribe = vi.fn()
    vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(listener => { receive = listener; return unsubscribe })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    const view = await mountNetwork()
    const localRule = { origin: 'https://local.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }
    const remoteRule = { ...localRule, origin: 'https://remote.invalid' }
    const origin = screen.getByRole('textbox', { name: '来源地址' })
    fireEvent.change(origin, { target: { value: localRule.origin } })
    const updated = { ...networkPreferences, domesticRouting: 'system' as const,
      media: { ...DEFAULT_MEDIA_NETWORK, routing: 'direct' as const, sourceRules: [remoteRule] } }
    read.mockResolvedValueOnce({ ok: true, value: updated })
    await act(async () => receive({ topic: 'network-preferences-changed', data: null }))
    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    expect(screen.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('direct')
    expect(screen.getByRole('button', { name: '编辑来源 ' + remoteRule.origin })).toBeInTheDocument()
    expect(origin).toHaveValue(localRule.origin)

    save.mockResolvedValueOnce({ ok: true, value: { ...updated, media: { ...updated.media, sourceRules: [remoteRule, localRule] } } })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { sourceRules: { upsert: [localRule], remove: [] } } })
    expect(screen.getByRole('button', { name: '编辑来源 ' + localRule.origin })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '编辑来源 ' + remoteRule.origin })).toBeInTheDocument()
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('discards media, added rules and unadded editor content back to the saved state', async () => {
    await mountNetwork()
    fireEvent.click(screen.getByRole('switch', { name: /^国内平台直接连接/ }))
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: 'https://first.invalid' } })
    fireEvent.click(screen.getByRole('button', { name: '加入来源设置' }))
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: 'https://second.invalid' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: '请求超时秒数' }), { target: { value: '40' } })
    fireEvent.click(screen.getByRole('button', { name: '放弃改动' }))
    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).toBeChecked()
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue('')
    expect(screen.getByRole('spinbutton', { name: '请求超时秒数' })).toHaveValue(0)
    expect(screen.queryByRole('button', { name: '编辑来源 https://first.invalid' })).toBeNull()
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeDisabled()
  })

  it('includes a valid unadded source in the same save and clears it only on success', async () => {
    const rule = { origin: 'https://media.invalid:8443', headers: { Referer: 'https://media.invalid/' }, verifyTls: false, verifyProxyTls: true }
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [rule] } } })
    await mountNetwork()
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: rule.origin + '/live' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: 'Referer: https://media.invalid/' } })
    fireEvent.click(screen.getByRole('switch', { name: '校验该来源服务器证书' }))
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { sourceRules: { upsert: [rule], remove: [] } } })
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue('')
    expect(screen.getByRole('textbox', { name: '来源请求头' })).toHaveValue('')
    expect(screen.getByRole('button', { name: '编辑来源 ' + rule.origin })).toBeInTheDocument()
  })

  it.each([
    { origin: '', headers: 'Referer: https://media.invalid/' },
    { origin: 'file:///synthetic', headers: '' },
    { origin: 'blob:https://media.invalid/synthetic', headers: '' },
    { origin: 'https://media.invalid', headers: 'invalid header' },
    { origin: 'https://media.invalid', headers: 'Referer: first\nreferer: second' },
  ])('stops saving for an invalid unadded source $origin $headers', async ({ origin, headers }) => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    await mountNetwork()
    fireEvent.change(screen.getByRole('spinbutton', { name: '请求超时秒数' }), { target: { value: '30' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: origin } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: headers } })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入有效的 HTTP/HTTPS 来源')
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue(origin)
    expect(screen.getByRole('textbox', { name: '来源请求头' })).toHaveValue(headers)
    expect(screen.getByRole('spinbutton', { name: '请求超时秒数' })).toHaveValue(30)
    expect(save).not.toHaveBeenCalled()
  })

  it('reports an oversized source collection at the editor without saving', async () => {
    const sourceRules = Array.from({ length: 8 }, (_, index) => ({ origin: `https://source-${index}.invalid`,
      headers: { 'X-Fixture': 'a'.repeat(64000) }, verifyTls: true, verifyProxyTls: true }))
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, sourceRules } } })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    mount()
    generalPage('网络')
    const origin = await screen.findByRole('textbox', { name: '来源地址' })
    fireEvent.change(origin, { target: { value: 'https://incoming.invalid' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: `X-Fixture: ${'b'.repeat(20000)}` } })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    expect(screen.getByRole('alert')).toHaveTextContent('来源设置总大小超出限制')
    expect(origin).toHaveFocus()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['result', 'rejected'] as const)('keeps the whole draft and editor after a %s save failure and permits retry', async failure => {
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
    if (failure === 'result') save.mockResolvedValueOnce({ ok: false, code: 'write-failed', message: '网络设置保存失败' })
    else save.mockRejectedValueOnce(new Error('synthetic write failure'))
    await mountNetwork()
    fireEvent.click(screen.getByRole('switch', { name: /^国内平台直接连接/ }))
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: 'https://media.invalid/live' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: 'Referer: https://media.invalid/' } })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('网络设置保存失败')
    expect(screen.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue('https://media.invalid/live')
    expect(screen.getByRole('textbox', { name: '来源请求头' })).toHaveValue('Referer: https://media.invalid/')
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeEnabled()
    const media = { ...DEFAULT_MEDIA_NETWORK, sourceRules: [{ origin: 'https://media.invalid', headers: { Referer: 'https://media.invalid/' }, verifyTls: true, verifyProxyTls: true }] }
    save.mockResolvedValueOnce({ ok: true, value: { ...networkPreferences, domesticRouting: 'system', media } })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('treats editing an unchanged saved rule as unchanged even when header or rule order differs', async () => {
    const first = { origin: 'https://first.invalid', headers: { Zebra: 'last', Alpha: 'first' }, verifyTls: true, verifyProxyTls: true }
    const second = { origin: 'https://second.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [first, second] } } })
    mount()
    generalPage('网络')
    fireEvent.click(await screen.findByRole('button', { name: '编辑来源 ' + first.origin }))
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: 'Alpha: first\nZebra: last' } })
    fireEvent.click(screen.getByRole('button', { name: '加入来源设置' }))
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeDisabled()
    generalPage('对齐')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('removes an edited source without silently adding it back on save', async () => {
    const rule = { origin: 'https://media.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [rule] } } })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({ ok: true, value: networkPreferences })
    mount()
    generalPage('网络')
    fireEvent.click(await screen.findByRole('button', { name: '编辑来源 ' + rule.origin }))
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: rule.origin + '/live' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: 'Referer: synthetic' } })
    fireEvent.click(screen.getByRole('button', { name: '移除来源 ' + rule.origin }))
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { sourceRules: { upsert: [], remove: [rule.origin] } } })
  })

  it('edits, masks, toggles visibility, validates and clears YouTube/Twitch dedicated proxies without Step-2 switches', async () => {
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
    // Untouched masked sentinel shows in text mode with saved-credential hint; untouched plain proxy shows in text mode.
    expect(ytInput.type).toBe('text')
    expect(ytInput.value).toBe(maskedYoutube)
    expect(screen.getByText(/已保存带账号凭据的代理地址/)).toBeInTheDocument()
    expect(twInput.type).toBe('text')
    expect(twInput.value).toBe('socks5://127.0.0.1:7892')
    // Step-2 low-traffic switches default to unchecked.
    expect(screen.getByRole('switch', { name: /Twitch 视频分片尝试直连/ })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: /YouTube 省流编码优先/ })).not.toBeChecked()

    // Unrelated change does NOT resend untouched masked youtubeProxyUrl.
    save.mockResolvedValueOnce({ ok: true, value: { ...initial, media: { ...initial.media!, fallbackDirect: true } } })
    fireEvent.click(screen.getByRole('switch', { name: '代理连接失败后允许直连' }))
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { media: { fallbackDirect: true } } })

    // Editing the masked sentinel switches to password input, hides saved hint, and blocks saving.
    fireEvent.change(ytInput, { target: { value: `${MASKED_PROXY_PREFIX}http://alice:123` } })
    expect(ytInput.type).toBe('password')
    expect(screen.queryByText(/已保存带账号凭据的代理地址/)).toBeNull()
    const revealYt = screen.getByRole('button', { name: '显示YouTube 专用代理地址' })
    fireEvent.click(revealYt)
    expect(ytInput.type).toBe('text')
    expect(screen.getByRole('button', { name: '隐藏YouTube 专用代理地址' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请重新输入完整的代理地址和凭据，或清空该地址')
    expect(save).toHaveBeenCalledTimes(1)

    // Typing a partial numeric password defaults to password input (after clearing resets reveal state).
    fireEvent.change(ytInput, { target: { value: '' } })
    fireEvent.change(ytInput, { target: { value: 'http://alice:123' } })
    expect(ytInput.type).toBe('password')

    // Invalid dedicated proxy stays blocked even after switching routing away from platform.
    fireEvent.change(ytInput, { target: { value: 'socks4://127.0.0.1:1080' } })
    fireEvent.change(screen.getByRole('combobox', { name: '取流连接方式' }), { target: { value: 'direct' } })
    expect(screen.queryByLabelText('YouTube 专用代理地址')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请检查 YouTube 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5')
    expect(save).toHaveBeenCalledTimes(1)

    // Switching back to platform preserves the draft; single-sided credentials save cleanly, and clearing sends ''.
    fireEvent.change(screen.getByRole('combobox', { name: '取流连接方式' }), { target: { value: 'platform' } })
    const restoredYt = screen.getByLabelText('YouTube 专用代理地址') as HTMLInputElement
    expect(restoredYt.value).toBe('socks4://127.0.0.1:1080')
    fireEvent.change(restoredYt, { target: { value: 'http://user:@127.0.0.1:7891' } })
    fireEvent.change(screen.getByLabelText('Twitch 专用代理地址'), { target: { value: '' } })
    save.mockResolvedValueOnce({
      ok: true,
      value: { ...initial, media: { ...initial.media!, fallbackDirect: true, youtubeProxyUrl: maskedYoutube, twitchProxyUrl: undefined } },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenLastCalledWith({
      patch: { media: { youtubeProxyUrl: 'http://user:@127.0.0.1:7891', twitchProxyUrl: '' } },
    })
  })

  it('toggles, saves, and resets twitchDirectSegments and youtubePreferLowBitrate without resending masked proxies', async () => {
    const maskedYoutube = `${MASKED_PROXY_PREFIX}http://127.0.0.1:7890`
    const initial: NetworkPreferenceState = {
      domesticRouting: 'direct',
      systemProxy: { type: 'HTTP' },
      media: { ...DEFAULT_MEDIA_NETWORK, youtubeProxyUrl: maskedYoutube },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockResolvedValueOnce({
        ok: true,
        value: { ...initial, media: { ...initial.media!, twitchDirectSegments: true, youtubePreferLowBitrate: true } },
      })
      .mockResolvedValueOnce({ ok: true, value: initial })
    mount()
    generalPage('网络')
    const directSwitch = await screen.findByRole('switch', { name: /^Twitch 视频分片尝试直连/ })
    const lowBitrateSwitch = screen.getByRole('switch', { name: /^YouTube 省流编码优先/ })
    const saveButton = screen.getByRole('button', { name: '保存取流网络设置' })
    expect(directSwitch).not.toBeChecked()
    expect(lowBitrateSwitch).not.toBeChecked()
    expect(saveButton).toBeDisabled()

    fireEvent.click(directSwitch)
    fireEvent.click(directSwitch)
    expect(saveButton).toBeDisabled()

    fireEvent.click(directSwitch)
    fireEvent.click(lowBitrateSwitch)
    fireEvent.click(saveButton)
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenNthCalledWith(1, {
      patch: { media: { twitchDirectSegments: true, youtubePreferLowBitrate: true } },
    })
    expect(saveButton).toBeDisabled()

    fireEvent.click(directSwitch)
    fireEvent.click(lowBitrateSwitch)
    fireEvent.click(saveButton)
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenNthCalledWith(2, {
      patch: { media: { twitchDirectSegments: false, youtubePreferLowBitrate: false } },
    })
    expect(saveButton).toBeDisabled()
  })

  it('toggles and persists the default-off experimental lowLatencyLocalBuffer switch', async () => {
    const initial: NetworkPreferenceState = {
      domesticRouting: 'direct',
      systemProxy: { type: 'HTTP' },
      media: { ...DEFAULT_MEDIA_NETWORK },
    }
    vi.spyOn(apiClient, 'getNetworkPreferences').mockResolvedValue({ ok: true, value: initial })
    const save = vi.spyOn(apiClient, 'setNetworkPreferences')
      .mockResolvedValueOnce({
        ok: true,
        value: { ...initial, media: { ...initial.media!, lowLatencyLocalBuffer: true } },
      })
      .mockResolvedValueOnce({ ok: true, value: initial })
    mount()
    generalPage('网络')
    const llSwitch = await screen.findByRole('switch', { name: /^低延迟本地缓冲（实验性）/ })
    const saveButton = screen.getByRole('button', { name: '保存取流网络设置' })
    expect(llSwitch).not.toBeChecked()
    expect(saveButton).toBeDisabled()

    fireEvent.click(llSwitch)
    fireEvent.click(saveButton)
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenNthCalledWith(1, { patch: { media: { lowLatencyLocalBuffer: true } } })

    fireEvent.click(llSwitch)
    fireEvent.click(saveButton)
    await screen.findByText('网络设置已保存')
    expect(save).toHaveBeenNthCalledWith(2, { patch: { media: { lowLatencyLocalBuffer: false } } })
  })
})

describe('network settings leaving confirmation', () => {
  it('does not retain a stale confirmation when changes are reverted before navigating', async () => {
    await mountNetwork()
    const direct = screen.getByRole('switch', { name: /^国内平台直接连接/ })
    fireEvent.click(direct)
    generalPage('对齐')
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    fireEvent.click(direct)
    generalPage('对齐')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    generalPage('网络')
    await screen.findByRole('textbox', { name: '来源地址' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('button', { name: '保存取流网络设置' })).toBeDisabled()
  })

  it.each(['section', 'page', 'close', 'escape', 'native-escape', 'backdrop'] as const)('keeps drafts in place and offers continue or discard for %s', async path => {
    const close = vi.fn()
    await mountNetwork(close)
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: 'https://unadded.invalid' } })
    const dialog = screen.getByRole('dialog', { name: '设置' })
    const navigate = (): void => {
      if (path === 'section') section('画面匹配')
      else if (path === 'page') generalPage('解码')
      else if (path === 'close') fireEvent.click(screen.getByRole('button', { name: '关闭' }))
      else if (path === 'escape') fireEvent.keyDown(screen.getByRole('textbox', { name: '来源地址' }), { key: 'Escape' })
      else {
        const cancel = new Event('cancel', { cancelable: true })
        fireEvent(dialog, cancel)
        expect(cancel.defaultPrevented).toBe(true)
      }
    }
    navigate()
    expect(screen.getByRole('alertdialog', { name: '未保存的网络设置' })).toBeInTheDocument()
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue('https://unadded.invalid')
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    navigate()
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    await waitFor(() => {
      if (path === 'section') expect(screen.getByRole('tabpanel', { name: '画面匹配' })).toBeInTheDocument()
      else if (path === 'page') expect(screen.getByRole('tabpanel', { name: '解码' })).toBeInTheDocument()
      else expect(close).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('saves the unadded editor and domestic routing before completing a page switch', async () => {
    const rule = { origin: 'https://media.invalid', headers: {}, verifyTls: true, verifyProxyTls: true }
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({ ok: true, value: { ...networkPreferences, domesticRouting: 'system', media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [rule] } } })
    await mountNetwork()
    fireEvent.click(screen.getByRole('switch', { name: /^国内平台直接连接/ }))
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: rule.origin } })
    generalPage('对齐')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByRole('radiogroup', { name: '单击步长' })
    expect(save).toHaveBeenCalledExactlyOnceWith({ patch: { domesticRouting: 'system', sourceRules: { upsert: [rule], remove: [] } } })
  })

  it.each(['invalid-source', 'save-failure'] as const)('keeps editing after %s blocks save-and-close', async failure => {
    const close = vi.fn()
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockResolvedValue({ ok: false, code: 'write-failed', message: '网络设置保存失败' })
    await mountNetwork(close)
    const origin = failure === 'invalid-source' ? 'invalid' : 'https://media.invalid'
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: origin } })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('alert')).toHaveTextContent(failure === 'invalid-source' ? '请输入有效的 HTTP/HTTPS 来源' : '网络设置保存失败')
    expect(screen.getByRole('textbox', { name: '来源地址' })).toHaveValue(origin)
    expect(close).not.toHaveBeenCalled()
    if (failure === 'invalid-source') expect(save).not.toHaveBeenCalled()
    else expect(save).toHaveBeenCalledTimes(1)
  })

  it('blocks native close while a save is pending and prevents duplicate saves', async () => {
    const close = vi.fn()
    let complete!: (result: { ok: true; value: NetworkPreferenceState }) => void
    const save = vi.spyOn(apiClient, 'setNetworkPreferences').mockImplementation(() => new Promise(resolve => { complete = resolve }))
    await mountNetwork(close)
    fireEvent.click(screen.getByRole('switch', { name: /^国内平台直接连接/ }))
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    const cancel = new Event('cancel', { cancelable: true })
    fireEvent(screen.getByRole('dialog', { name: '设置' }), cancel)
    expect(cancel.defaultPrevented).toBe(true)
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => complete({ ok: true, value: { ...networkPreferences, domesticRouting: 'system' } }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('closes a clean settings sheet through native cancel without prompting and ignores nested dialogs', async () => {
    const close = vi.fn()
    await mountNetwork(close)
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
})

describe('settings account navigation', () => {
  it('lists the normal step first and updates the large and Shift step settings under their matching labels', async () => {
    const { session } = mount()
    const normal = screen.getByRole('radiogroup', { name: '单击步长' })
    const fine = screen.getByRole('radiogroup', { name: '按住 Shift 步长' })
    expect(normal.compareDocumentPosition(fine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(normal).getByRole('radio', { name: `${session.settings.largeStepSeconds} 秒` })).toBeChecked()
    expect(within(fine).getByRole('radio', { name: `${session.settings.smallStepSeconds} 秒` })).toBeChecked()
    fireEvent.click(within(normal).getByRole('radio', { name: '10 秒' }))
    expect(session.settings.largeStepSeconds).toBe(10)
    await waitFor(() => expect(within(normal).getByRole('radio', { name: '10 秒' })).toBeChecked())
    fireEvent.click(within(fine).getByRole('radio', { name: '0.25 秒' }))
    expect(session.settings.smallStepSeconds).toBe(0.25)
    expect(session.settings.largeStepSeconds).toBe(10)
    expect(screen.queryByText('长按或 Shift 步长')).toBeNull()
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

  it('moves highest quality into a global switch under 通用 > 画质 and removes the YouTube-only quality selector', async () => {
    const { session } = mount()
    section('账号')
    platform('YouTube')
    expect(screen.queryByRole('radiogroup', { name: 'YouTube 默认清晰度' })).toBeNull()

    section('通用')
    generalPage('画质')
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
    { page: '网络', method: 'getNetworkPreferences' as const, loading: '正在读取', control: '保存取流网络设置',
      value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } } },
    { page: '解码', method: 'getDecoderPreferences' as const, loading: '正在读取解码设置', control: '软件解码',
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
    if (page === '网络') expect(screen.queryByRole('button', { name: control })).toBeNull()
    else expect(screen.getByRole('switch', { name: new RegExp('^' + control) })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: page === '网络' ? /^国内平台直接连接/ : new RegExp('^' + control) })).toBeEnabled())
    if (page === '网络') expect(screen.getByRole('button', { name: control })).toBeDisabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('edits origin-bound headers and certificate trust without showing header values in the rule list', async () => {
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } } }))
    mount()
    fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name: '网络' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: '来源地址' })).toBeEnabled())
    fireEvent.change(screen.getByRole('textbox', { name: '来源地址' }), { target: { value: 'https://media.invalid:8443/live' } })
    fireEvent.change(screen.getByRole('textbox', { name: '来源请求头' }), { target: { value: 'Authorization: Bearer synthetic\nReferer: https://media.invalid/' } })
    fireEvent.click(screen.getByRole('switch', { name: '校验该来源服务器证书' }))
    fireEvent.click(screen.getByRole('button', { name: '加入来源设置' }))
    expect(screen.getByRole('textbox', { name: '来源请求头' })).toHaveValue('')
    expect(screen.queryByText('Bearer synthetic')).toBeNull()
    fireEvent.change(screen.getByRole('spinbutton', { name: '同屏直播数量上限' }), { target: { value: '300' } })
    const rule = { origin: 'https://media.invalid:8443', headers: { Authorization: 'Bearer synthetic', Referer: 'https://media.invalid/' }, verifyTls: false, verifyProxyTls: true }
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [rule], maxExtraStreams: 300 } } }))
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setNetworkPreferences', {
      patch: { media: { maxExtraStreams: 300 }, sourceRules: { upsert: [rule], remove: [] } },
    }))
  })
  it('shows open playback defaults and saves route, certificate and wait settings explicitly', async () => {
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media: { ...DEFAULT_MEDIA_NETWORK } } }))
    mount()
    fireEvent.click(within(screen.getByRole('tablist', { name: '通用' })).getByRole('tab', { name: '网络' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: '取流连接方式' })).toBeEnabled())
    expect(screen.getByRole('switch', { name: '校验取流服务器证书' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: '校验 HTTPS 代理证书' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: '允许媒体访问本机和局域网' })).toBeChecked()
    expect(screen.getByRole('spinbutton', { name: '请求超时秒数' })).toHaveValue(0)
    fireEvent.change(screen.getByRole('combobox', { name: '取流连接方式' }), { target: { value: 'custom' } })
    fireEvent.change(screen.getByRole('textbox', { name: '取流代理地址' }), { target: { value: 'socks5://127.0.0.1:1080' } })
    fireEvent.click(screen.getByRole('switch', { name: '校验取流服务器证书' }))
    fireEvent.change(screen.getByRole('spinbutton', { name: '请求超时秒数' }), { target: { value: '30' } })
    const media = { ...DEFAULT_MEDIA_NETWORK, routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080', verifyTls: true, requestTimeoutMs: 30000 }
    invoke.mockImplementationOnce(async () => ({ ok: true, value: { domesticRouting: 'direct', systemProxy: { type: 'direct' }, media } }))
    fireEvent.click(screen.getByRole('button', { name: '保存取流网络设置' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setNetworkPreferences', {
      patch: { media: { routing: 'custom', proxyUrl: 'socks5://127.0.0.1:1080', verifyTls: true, requestTimeoutMs: 30000 } },
    }))
  })
  it('omits the removed basic recognition panel switch from 对齐 settings', () => {
    mount()
    expect(screen.queryByRole('switch', { name: /^显示基础识别面板/ })).toBeNull()
  })
  it('puts six platforms in 账号 and nests Douyu pages within the same sidebar', async () => {
    mount()
    const sections = screen.getByRole('tablist', { name: '设置分区' })
    expect(within(sections).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['通用', '账号', '弹幕记录', '房间数据', '画面匹配'])
    const general = screen.getByRole('tablist', { name: '通用' })
    for (const name of ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch']) expect(within(general).queryByRole('tab', { name })).toBeNull()
    section('账号')
    platform('斗鱼')
    const platforms = screen.getByRole('tablist', { name: '账号平台' })
    const directTabs = within(platforms).getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]') === platforms)
    expect(directTabs.map(tab => tab.textContent)).toEqual(['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube', 'Twitch'])
    const subnav = screen.getByRole('tablist', { name: '斗鱼' })
    const sidebar = platforms.closest('.side-nav')
    expect(sidebar).not.toBeNull()
    expect(subnav.closest('.side-nav')).toBe(sidebar)
    expect(document.querySelectorAll('.settings .side-nav')).toHaveLength(1)
    expect(within(subnav).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['账号', '关注', '背包', '实验性'])
    expect(await screen.findByRole('group', { name: '斗鱼账号 默认账号' })).toBeInTheDocument()
    platform('虎牙')
    expect(screen.queryByRole('tablist', { name: '斗鱼' })).toBeNull()
    expect(screen.getByRole('tabpanel', { name: '虎牙' })).toBeInTheDocument()
  })

  it('retains platform and Douyu subpage selections across switches and reopening', async () => {
    const view = mount()
    section('账号')
    platform('斗鱼')
    fireEvent.click(douyuTab('实验性'))
    platform('哔哩哔哩')
    platform('斗鱼')
    expect(douyuTab('实验性')).toHaveAttribute('aria-selected', 'true')
    platform('虎牙')
    view.unmount()
    mount(null, view.session)
    section('账号')
    expect(within(screen.getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '虎牙' })).toHaveAttribute('aria-selected', 'true')
    platform('斗鱼')
    expect(douyuTab('实验性')).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps write-only pages gated while switching the setting', async () => {
    const view = mount()
    section('账号')
    platform('斗鱼')
    const subnav = screen.getByRole('tablist', { name: '斗鱼' })
    for (const name of ['房间任务', '批量任务', '粉丝牌']) expect(within(subnav).queryByRole('tab', { name })).toBeNull()
    await act(async () => view.session.updateSettings({ douyuWrites: true }))
    for (const name of ['房间任务', '批量任务', '粉丝牌']) expect(douyuTab(name)).toBeInTheDocument()
    await waitFor(() => expect(douyuTab('房间任务').querySelector('.tab-count')).toHaveTextContent('2'))
    fireEvent.click(douyuTab('房间任务'))
    await act(async () => view.session.updateSettings({ douyuWrites: false }))
    expect(douyuTab('账号')).toHaveAttribute('aria-selected', 'true')
    expect(within(subnav).queryByRole('tab', { name: '房间任务' })).toBeNull()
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
      expect(screen.getByRole('status')).toHaveTextContent('请在弹出的浏览器窗口中登录，完成后关闭该窗口')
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
    invoke.mockResolvedValueOnce({
      ok: true,
      value: {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'auto',
        effectiveDirectComposition: 'auto',
        directCompositionRestartRequired: false,
        directCompositionForcedByCommandLine: false,
      },
    })
    const view = mount()
    generalPage('解码')
    const compat = await screen.findByRole('switch', { name: /^防全屏闪烁兼容模式/ })
    await waitFor(() => expect(compat).toBeEnabled())
    expect(compat).not.toBeChecked()
    invoke.mockResolvedValueOnce({
      ok: true,
      value: {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'disabled',
        effectiveDirectComposition: 'auto',
        directCompositionRestartRequired: true,
        directCompositionForcedByCommandLine: false,
      },
    })
    fireEvent.click(compat)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setDecoderPreferences', { directComposition: 'disabled' }))
    expect(await screen.findByText('重启后启用防全屏闪烁兼容模式，当前仍是默认合成模式')).toBeInTheDocument()
    view.unmount()

    // Explicit --disable-direct-composition CLI flag explains how to revert instead of a misleading restart note.
    forgetAll()
    invoke.mockResolvedValueOnce({
      ok: true,
      value: {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'auto',
        effectiveDirectComposition: 'disabled',
        directCompositionRestartRequired: true,
        directCompositionForcedByCommandLine: true,
      },
    })
    const cliView = mount()
    generalPage('解码')
    expect(await screen.findByText(/本次启动通过命令行参数 --disable-direct-composition 禁用了 DirectComposition 合成/)).toBeInTheDocument()
    expect(screen.queryByText(/重启后恢复默认合成模式/)).toBeNull()
    cliView.unmount()

    forgetAll()
    vi.stubGlobal('streamSyncer', {
      platform: 'darwin',
      invoke: invoke as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
    } satisfies StreamSyncerBridge)
    invoke.mockResolvedValueOnce({
      ok: true,
      value: {
        mode: 'auto',
        effectiveMode: 'auto',
        restartRequired: false,
        forcedByCommandLine: false,
        directComposition: 'auto',
        effectiveDirectComposition: 'auto',
        directCompositionRestartRequired: false,
        directCompositionForcedByCommandLine: false,
      },
    })
    mount()
    generalPage('解码')
    await waitFor(() => expect(screen.getByRole('switch', { name: /^软件解码/ })).toBeEnabled())
    expect(screen.queryByRole('switch', { name: /^防全屏闪烁兼容模式/ })).toBeNull()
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

  it('shows enabled hardware acceleration cleanly without warning cards in normal mode', async () => {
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
    generalPage('解码')
    const region = screen.getByRole('region', { name: '解码' })
    await within(region).findByText('已启用')
    expect(region.querySelector('.safe-mode-card')).toBeNull()
    expect(region.querySelector('.note-warn')).toBeNull()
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
    generalPage('解码')
    const region = within(screen.getByRole('region', { name: '解码' }))
    expect(await region.findByText('当前处于安全兼容模式（已禁用硬件加速），可能导致高 CPU 占用或播放卡顿')).toBeInTheDocument()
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
    generalPage('解码')
    const region = within(screen.getByRole('region', { name: '解码' }))
    expect(await region.findByRole('button', { name: '恢复硬件加速（重启后生效）' })).toBeEnabled()

    // Reopen Decoding when hardware state read fails: cached buttons stay disabled and retry is offered.
    view.unmount()
    mount()
    generalPage('解码')
    const reopened = within(screen.getByRole('region', { name: '解码' }))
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
    generalPage('解码')
    const region = within(screen.getByRole('region', { name: '解码' }))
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
    generalPage('解码')
    const region = within(screen.getByRole('region', { name: '解码' }))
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

  it('exposes auto-switch commentary and return-to-official toggles under 对齐 settings', async () => {
    const { session } = mount()
    generalPage('对齐')
    const master = screen.getByRole('switch', { name: /画面不一致时自动切解说/ })
    const back = screen.getByRole('switch', { name: /画面恢复后自动切回主画面/ })
    expect(master).not.toBeChecked()
    expect(back).toBeDisabled()
    expect(back).toBeChecked()

    await act(async () => { fireEvent.click(master) })
    expect(session.settings.autoSwitchCommentary).toBe(true)
    expect(master).toBeChecked()
    expect(back).toBeEnabled()

    await act(async () => { fireEvent.click(back) })
    expect(session.settings.autoSwitchBackToOfficial).toBe(false)
    expect(back).not.toBeChecked()

    await act(async () => { fireEvent.click(master) })
    expect(session.settings.autoSwitchCommentary).toBe(false)
    expect(back).toBeDisabled()
  })

  it('offers 0.5 s through 2 s seekThresholdSeconds options under 对齐 settings with 0.5 s default', async () => {
    const { session } = mount()
    generalPage('对齐')
    const group = screen.getByRole('radiogroup', { name: '保持对齐的跳转门槛' })
    expect(within(group).getAllByRole('radio')).toHaveLength(4)
    for (const label of ['0.5 秒', '1 秒', '1.5 秒', '2 秒']) {
      expect(within(group).getByRole('radio', { name: label })).toBeInTheDocument()
    }
    expect(within(group).getByRole('radio', { name: '0.5 秒' })).toBeChecked()
    expect(session.settings.seekThresholdSeconds).toBe(0.5)

    await act(async () => { fireEvent.click(within(group).getByRole('radio', { name: '1.5 秒' })) })
    expect(session.settings.seekThresholdSeconds).toBe(1.5)
    expect(loadSettings().seekThresholdSeconds).toBe(1.5)

    await act(async () => { fireEvent.click(within(group).getByRole('radio', { name: '0.5 秒' })) })
    expect(session.settings.seekThresholdSeconds).toBe(0.5)
    expect(loadSettings().seekThresholdSeconds).toBe(0.5)
  })
})
