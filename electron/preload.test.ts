import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopMethod, StreamSyncerBridge, WindowState } from './contracts'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}))
vi.mock('electron', () => electron)

async function loadBridge(): Promise<StreamSyncerBridge> {
  await import('./preload')
  expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledWith('streamSyncer', expect.any(Object))
  return electron.contextBridge.exposeInMainWorld.mock.calls[0]![1] as StreamSyncerBridge
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  electron.ipcRenderer.invoke.mockResolvedValue({ ok: true, value: { maximized: false, fullscreen: false, focused: true } })
})

describe('window controls preload boundary', () => {
  it.each(['verifyAdmin', 'listPresets', 'getPreset', 'savePreset', 'deletePreset', 'syncStylePacks',
    'getStylePackSyncState', 'setStylePackSyncSource', 'ytBrowseOpen', 'ytImportStart', 'editorProjectLoad'])
  ('rejects removed authoring method %s before invoking main', async method => {
    const bridge = await loadBridge()
    expect(await bridge.invoke(method as DesktopMethod, undefined)).toMatchObject({ ok: false, code: 'unknown-method' })
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
    expect(bridge).not.toHaveProperty('subscribeYtBrowseState')
    expect(bridge).not.toHaveProperty('subscribeYtImportProgress')
  })
  it('permits the fixed Liquipedia and curated feedback handoffs through the existing feature channel', async () => {
    const bridge = await loadBridge()
    await bridge.invoke('openLiquipediaVerification', undefined)
    await bridge.invoke('getFeedbackContext', undefined)
    await bridge.invoke('openFeedbackIssue', { report: '## 环境' })
    await bridge.invoke('openFeedbackLogFolder', undefined)
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['stream-syncer:invoke', 'openLiquipediaVerification', undefined],
      ['stream-syncer:invoke', 'getFeedbackContext', undefined],
      ['stream-syncer:invoke', 'openFeedbackIssue', { report: '## 环境' }],
      ['stream-syncer:invoke', 'openFeedbackLogFolder', undefined],
    ])
    await expect(bridge.invoke('openExternal' as DesktopMethod, undefined)).resolves.toMatchObject({ ok: false, code: 'unknown-method' })
    expect(electron.ipcRenderer.invoke).toHaveBeenCalledTimes(4)
  })

  it('exposes only the typed local Douyin, Huya and Bilibili send methods', async () => {
    const bridge = await loadBridge()
    await bridge.invoke('getDouyinSendState', undefined)
    const input = { room:'douyin:100', expectedUid:'12345', text:'测试' }
    await bridge.invoke('sendDouyinMessage', input)
    await bridge.invoke('getHuyaSendState', undefined)
    const huyaInput = { room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' }
    await bridge.invoke('sendHuyaMessage', huyaInput)
    await bridge.invoke('getPlatformSendState', { room: 'bilibili:600001' })
    const biliInput = { room: 'bilibili:600001', expectedUid: '42001', text: '测试', color: 65532 }
    await bridge.invoke('sendPlatformMessage', biliInput)
    await bridge.invoke('getDouyuDanmakuColors', { accountId: 'account-one', room: '6979222' })
    await bridge.invoke('getHuyaDanmakuColors', { room: 'huya:660000' })
    await bridge.invoke('getBilibiliDanmakuColors', { room: 'bilibili:600001' })
    await bridge.invoke('setBilibiliDanmakuColor', { room: 'bilibili:600001', expectedUid: '42001', color: 65532 })
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['stream-syncer:invoke','getDouyinSendState',undefined],
      ['stream-syncer:invoke','sendDouyinMessage',input],
      ['stream-syncer:invoke','getHuyaSendState',undefined],
      ['stream-syncer:invoke','sendHuyaMessage',huyaInput],
      ['stream-syncer:invoke','getPlatformSendState',{ room: 'bilibili:600001' }],
      ['stream-syncer:invoke','sendPlatformMessage',biliInput],
      ['stream-syncer:invoke','getDouyuDanmakuColors',{ accountId: 'account-one', room: '6979222' }],
      ['stream-syncer:invoke','getHuyaDanmakuColors',{ room: 'huya:660000' }],
      ['stream-syncer:invoke','getBilibiliDanmakuColors',{ room: 'bilibili:600001' }],
      ['stream-syncer:invoke','setBilibiliDanmakuColor',{ room: 'bilibili:600001', expectedUid: '42001', color: 65532 }],
    ])
  })

  it('forwards hardware acceleration safe-mode status and recovery methods on the invoke channel', async () => {
    const bridge = await loadBridge()
    await bridge.invoke('getHardwareAccelerationState', undefined)
    await bridge.invoke('recoverHardwareAcceleration', { restart: false })
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['stream-syncer:invoke', 'getHardwareAccelerationState', undefined],
      ['stream-syncer:invoke', 'recoverHardwareAcceleration', { restart: false }],
    ])
  })
  it('routes embedded login controls separately and never exposes the credential card bridge', async () => {
    const bridge = await loadBridge()
    await bridge.invoke('getEmbeddedLogin', undefined)
    await bridge.invoke('cancelEmbeddedLogin', { id: 'fixture-attempt' })
    await bridge.invoke('previewManualCookies', { requestId: '1'.repeat(32), platform: 'bilibili', rawText: 'DedeUserID=42; SESSDATA=x' })
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['stream-syncer:embedded-login-invoke', 'getEmbeddedLogin', undefined],
      ['stream-syncer:embedded-login-invoke', 'cancelEmbeddedLogin', { id: 'fixture-attempt' }],
      ['stream-syncer:browser-import-invoke', 'previewManualCookies', { requestId: '1'.repeat(32), platform: 'bilibili', rawText: 'DedeUserID=42; SESSDATA=x' }],
    ])
    expect(bridge).not.toHaveProperty('loginCard')
    await expect(bridge.invoke('loginCardAction' as DesktopMethod, undefined)).resolves.toMatchObject({ code: 'unknown-method' })
    const listener = vi.fn()
    const release = bridge.subscribeEmbeddedLogin!(listener)
    const loginCalls = electron.ipcRenderer.on.mock.calls.filter(([channel]) => channel === 'stream-syncer:embedded-login')
    expect(loginCalls).toHaveLength(1)
    const receive = loginCalls[0]![1] as (_event: unknown, state: unknown) => void
    receive({}, { id: 'fixture-attempt', platform: 'douyin', purpose: 'login', phase: 'ready' })
    release()
    receive({}, null)
    expect(listener).toHaveBeenCalledOnce()
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith('stream-syncer:embedded-login', receive)
  })
  it('exposes a frozen bridge and allows both window methods on the existing invoke channel', async () => {
    const bridge = await loadBridge()
    expect(Object.isFrozen(bridge)).toBe(true)
    expect(bridge.platform).toBe(process.platform)
    await expect(bridge.invoke('getWindowState', undefined)).resolves.toMatchObject({ ok: true })
    await expect(bridge.invoke('windowControl', { action: 'minimize' })).resolves.toMatchObject({ ok: true })
    await expect(bridge.invoke('windowControl', { action: 'exit-fullscreen' })).resolves.toMatchObject({ ok: true })
    await expect(bridge.invoke('getSecondaryPopoutWindowState', undefined)).resolves.toMatchObject({ ok: true })
    await expect(bridge.invoke('controlSecondaryPopoutWindow', { action: 'exit-fullscreen' })).resolves.toMatchObject({ ok: true })
    expect(electron.ipcRenderer.invoke.mock.calls).toEqual([
      ['stream-syncer:invoke', 'getWindowState', undefined],
      ['stream-syncer:invoke', 'windowControl', { action: 'minimize' }],
      ['stream-syncer:invoke', 'windowControl', { action: 'exit-fullscreen' }],
      ['stream-syncer:invoke', 'getSecondaryPopoutWindowState', undefined],
      ['stream-syncer:invoke', 'controlSecondaryPopoutWindow', { action: 'exit-fullscreen' }],
    ])
  })

  it('keeps arbitrary native window methods outside the whitelist', async () => {
    const bridge = await loadBridge()
    await expect(bridge.invoke('destroyWindow' as DesktopMethod, undefined))
      .resolves.toMatchObject({ ok: false, code: 'unknown-method' })
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
  })

  it('delivers only the state payload and stops even queued callbacks after unsubscribe', async () => {
    const bridge = await loadBridge()
    const listener = vi.fn()
    const release = bridge.subscribeWindowState!(listener)
    const stateCalls = electron.ipcRenderer.on.mock.calls.filter(([channel]) => channel === 'stream-syncer:window-state')
    expect(stateCalls).toHaveLength(1)
    const receive = stateCalls[0]![1] as (event: unknown, state: WindowState) => void
    const state: WindowState = { maximized: true, fullscreen: false, focused: true }
    receive({ sender: { privileged: true } }, state)
    expect(listener).toHaveBeenCalledExactlyOnceWith(state)
    release()
    release()
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith('stream-syncer:window-state', receive)
    receive({}, { ...state, focused: false })
    expect(listener).toHaveBeenCalledOnce()
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
  })

  it('unsubscribes only its own listener when multiple subscribers exist', async () => {
    const bridge = await loadBridge()
    const first = vi.fn()
    const second = vi.fn()
    const releaseFirst = bridge.subscribeWindowState!(first)
    const releaseSecond = bridge.subscribeWindowState!(second)
    const stateCalls = electron.ipcRenderer.on.mock.calls.filter(([channel]) => channel === 'stream-syncer:window-state')
    expect(stateCalls).toHaveLength(2)
    const firstReceive = stateCalls[0]![1] as (event: unknown, state: WindowState) => void
    const secondReceive = stateCalls[1]![1] as (event: unknown, state: WindowState) => void
    const state: WindowState = { maximized: false, fullscreen: true, focused: true }
    releaseFirst()
    firstReceive({}, state)
    secondReceive({}, state)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith(state)
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith('stream-syncer:window-state', firstReceive)
    releaseSecond()
  })

  it('buffers early startup-update feature events until subscribeFeatures attaches', async () => {
    const bridge = await loadBridge()
    const featureCalls = electron.ipcRenderer.on.mock.calls.filter(([channel]) => channel === 'stream-syncer:features')
    expect(featureCalls).toHaveLength(1)
    const receive = featureCalls[0]![1] as (_event: unknown, payload: unknown) => void
    const event = { topic: 'startup-update' as const, state: { phase: 'available' } }
    receive({}, event)
    const listener = vi.fn()
    const release = bridge.subscribeFeatures!(listener)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledExactlyOnceWith(event)
    release()
  })
})

describe('YouTube admin preload boundary', () => {

  it('does not expose the removed preview and input methods', async () => {
    const bridge = await loadBridge()
    expect(bridge).not.toHaveProperty('subscribeYtBrowsePreview')
    for (const method of ['ytBrowseInput', 'ytBrowsePreviewAck']) {
      await expect(bridge.invoke(method as DesktopMethod, undefined)).resolves.toMatchObject({ ok: false, code: 'unknown-method' })
    }
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled()
  })
})
