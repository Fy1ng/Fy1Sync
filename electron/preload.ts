import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { DEBUG_BUILD } from '../src/core/buildMode'
import type { StreamSyncerBridge, DesktopMethod, DesktopMethods, DanmakuEvent, WindowState } from './contracts'
import type { ApiResult } from '../src/app/apiClient'
import type { BufferState } from './bufferManager'
import type { DouyuAccountsSnapshot, DouyuTasksSnapshot } from '../server/douyu/types'
import { FEATURE_METHODS, type FeatureEvent } from './featureContracts'
import { EMBEDDED_LOGIN_METHODS, type EmbeddedLoginState } from './embeddedLoginContracts'
import { BROWSER_IMPORT_METHODS } from './browserImportContracts'
const embeddedLoginMethods = new Set<string>(EMBEDDED_LOGIN_METHODS)
const browserImportMethods = new Set<string>(BROWSER_IMPORT_METHODS)

const methods = new Set<DesktopMethod>([
  ...FEATURE_METHODS,
  ...EMBEDDED_LOGIN_METHODS,
  ...BROWSER_IMPORT_METHODS,
  'windowControl', 'getWindowState',
  'listDouyuAccounts', 'addDouyuAccount', 'loginDouyuAccount', 'loginDouyuYubaAccount', 'activateDouyuAccount', 'logoutDouyuAccount', 'removeDouyuAccount',
  'sendDouyuMessage', 'openDouyuTaskRoom', 'getDouyinSendState', 'sendDouyinMessage', 'getHuyaSendState', 'getHuyaDanmakuColors', 'sendHuyaMessage', 'getPlatformSendState', 'getBilibiliDanmakuColors', 'setBilibiliDanmakuColor', 'sendPlatformMessage',
  'getDouyuTasks', 'createDouyuTask', 'setDouyuTaskPolicy', 'startDouyuTask', 'pauseDouyuTask', 'removeDouyuTask', 'retainDouyuTaskRoom', 'closeDouyuTaskRoom',
  'resolveDouyuRoom', 'health', 'resolve', 'switchQuality', 'stopBuffer', 'reconnectDanmaku', 'login', 'loginStatus', 'logout',
  'getNetworkPreferences', 'setNetworkPreferences',
  'getDecoderPreferences', 'setDecoderPreferences',
  'getHardwareAccelerationState', 'recoverHardwareAcceleration',
  'getToolsStatus', 'getAcquisitionDiagnostics', 'updateYtdlp', 'cancelYtdlpUpdate', 'restoreYtdlp',
])
if (DEBUG_BUILD) methods.add('openAudioMonitor')
let nextSubscription = 0
const featureListeners = new Set<(event: FeatureEvent) => void>()
let pendingStartupUpdate: FeatureEvent | null = null
let startupUpdateFlushQueued = false

ipcRenderer.on('stream-syncer:features', (_event: unknown, event: FeatureEvent) => {
  if (!event || typeof event.topic !== 'string') return
  if (featureListeners.size === 0) {
    if (event.topic === 'startup-update') pendingStartupUpdate = event
    return
  }
  pendingStartupUpdate = null
  for (const listener of [...featureListeners]) {
    try { listener(event) } catch { /* Isolate subscriber failures. */ }
  }
})

const bridge: StreamSyncerBridge = {
  platform: process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux' ? process.platform : 'unknown',
  invoke<K extends DesktopMethod>(method: K, args: DesktopMethods[K]['args']) {
    if (!methods.has(method)) {
      return Promise.resolve({ ok: false as const, code: 'unknown-method', message: '未知桌面接口' })
    }
    const channel = browserImportMethods.has(method) ? 'stream-syncer:browser-import-invoke'
      : embeddedLoginMethods.has(method) ? 'stream-syncer:embedded-login-invoke'
      : 'stream-syncer:invoke'
    return ipcRenderer.invoke(channel, method, args) as Promise<ApiResult<DesktopMethods[K]['result']>>
  },
  subscribeDanmaku(room, listener) {
    const subscriptionId = String(++nextSubscription)
    let active = true
    const receive = (_event: unknown, payload: DanmakuEvent & { subscriptionId: string }) => {
      if (active && payload.subscriptionId === subscriptionId) listener({ event: payload.event, data: payload.data })
    }
    const receiveBatch = (_event: unknown, payload: { subscriptionId: string; items: DanmakuEvent[] }) => {
      if (!active || payload.subscriptionId !== subscriptionId || !Array.isArray(payload.items)) return
      for (const item of payload.items) {
        if (!active) break
        try {
          listener({ event: item.event, data: item.data })
        } catch (error) {
          queueMicrotask(() => { throw error })
        }
      }
    }
    ipcRenderer.on('stream-syncer:danmaku', receive)
    ipcRenderer.on('stream-syncer:danmaku-batch', receiveBatch)
    // Registration and cancellation use the same ordered invoke channel. A close before
    // subscribe settles still releases the room instead of leaking a pending subscriber.
    void ipcRenderer.invoke('stream-syncer:subscribe', room, subscriptionId).then((result: ApiResult<unknown>) => {
      if (active && !result.ok) listener({ event: 'state', data: { room, state: 'closed', detail: result.message } })
    }).catch(() => {
      if (active) listener({ event: 'state', data: { room, state: 'closed', detail: '弹幕订阅失败' } })
    })
    return () => {
      if (!active) return
      active = false
      ipcRenderer.removeListener('stream-syncer:danmaku', receive)
      ipcRenderer.removeListener('stream-syncer:danmaku-batch', receiveBatch)
      void ipcRenderer.invoke('stream-syncer:unsubscribe', subscriptionId).catch(() => {})
    }
  },
  subscribeBuffer(listener) {
    let active = true
    const receive = (_event: unknown, state: BufferState) => { if (active) listener(state) }
    ipcRenderer.on('stream-syncer:buffer', receive)
    return () => { active = false; ipcRenderer.removeListener('stream-syncer:buffer', receive) }
  },
  subscribeWindowState(listener) {
    let active = true
    const receive = (_event: unknown, state: WindowState) => { if (active) listener(state) }
    ipcRenderer.on('stream-syncer:window-state', receive)
    return () => { active = false; ipcRenderer.removeListener('stream-syncer:window-state', receive) }
  },
  subscribeDouyuAccounts(listener) {
    let active = true
    const receive = (_event: unknown, state: DouyuAccountsSnapshot) => { if (active) listener(state) }
    ipcRenderer.on('stream-syncer:douyu-accounts', receive)
    return () => { active = false; ipcRenderer.removeListener('stream-syncer:douyu-accounts', receive) }
  },
  subscribeDouyuTasks(listener) {
    let active = true
    const receive = (_event: unknown, state: DouyuTasksSnapshot) => { if (active) listener(state) }
    ipcRenderer.on('stream-syncer:douyu-tasks', receive)
    return () => { active = false; ipcRenderer.removeListener('stream-syncer:douyu-tasks', receive) }
  },
  subscribeFeatures(listener) {
    featureListeners.add(listener)
    if (pendingStartupUpdate && !startupUpdateFlushQueued) {
      startupUpdateFlushQueued = true
      queueMicrotask(() => {
        const queued = pendingStartupUpdate
        pendingStartupUpdate = null
        startupUpdateFlushQueued = false
        if (!queued || featureListeners.size === 0) return
        for (const subscriber of [...featureListeners]) {
          try { subscriber(queued) } catch { /* Isolate subscriber failures. */ }
        }
      })
    }
    return () => { featureListeners.delete(listener) }
  },
  subscribeEmbeddedLogin(listener) {
    let active = true
    const receive = (_event: unknown, state: EmbeddedLoginState | null) => { if (active) listener(state) }
    ipcRenderer.on('stream-syncer:embedded-login', receive)
    return () => { active = false; ipcRenderer.removeListener('stream-syncer:embedded-login', receive) }
  },
  getFilePath(file) {
    try {
      const resolved = webUtils?.getPathForFile?.(file)
      return typeof resolved === 'string' && resolved ? resolved : null
    } catch {
      return null
    }
  },
}
contextBridge.exposeInMainWorld('streamSyncer', Object.freeze(bridge))
