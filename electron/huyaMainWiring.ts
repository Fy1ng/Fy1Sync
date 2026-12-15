/** Production main-process Huya wiring (shared by electron/main.ts and offline isolation tests). */
import type { ProxyConfig } from '../server/config'
import type { NetworkContext } from '../server/networkPolicy'
import type { HuyaDanmakuRoom } from '../server/platforms/huyaDanmaku'
import type { HuyaOnTvSnapshot } from '../server/platforms/huyaOnTv'
import type { HuyaRoomClientDeps } from '../server/danmaku/huyaRoomClient'
import { HuyaMessageSender } from '../server/huya/messageSender'
import type { HuyaSendCredentialSnapshot } from './cookies'
import { HuyaMessageFixtures } from './huyaMessageFixtures'

export interface HuyaMainWiringDeps {
  packaged: boolean
  offlineE2e: boolean
  proxy: ProxyConfig
  cookieHeader: (url: string) => Promise<string>
  readCredentials?: () => Promise<HuyaSendCredentialSnapshot>
  currentCredentialRevision?: () => number
  onAccountChange?: (event: { accountEpoch: number }) => void
  onVerifiedNickname?: (uid: string, nickname: string, credentialRevision: number) => Promise<boolean> | void
  isLoginBusy: () => boolean
  network: () => NetworkContext
  resolveLiveRoom: (room: string) => Promise<HuyaDanmakuRoom>
  readLiveOnTvPanel: (room: HuyaDanmakuRoom, signal: AbortSignal) => Promise<Uint8Array>
  onTvSnapshot?: (snapshot: HuyaOnTvSnapshot) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface HuyaMainWiring {
  fixture: HuyaMessageFixtures | null
  resolveHuyaRoom: (room: string) => Promise<HuyaDanmakuRoom>
  relayHuyaDeps: HuyaRoomClientDeps
  huyaMessages: HuyaMessageSender
}

export {
  resolveIsolatedUserDataDir,
  type IsolatedUserDataOptions,
  type IsolatedUserDataResolution,
} from './isolatedUserData'

/**
 * Install `globalThis.__streamSyncerTest` ONLY in non-packaged E2E runs.
 * Packaged builds never expose test hooks even when `STREAM_SYNC_E2E=1` is set.
 */
export function installMainTestHook<T extends Record<string, unknown>>(
  target: Record<string, unknown>,
  options: { e2e: boolean; packaged: boolean },
  buildHooks: () => T,
): boolean {
  if (!options.e2e || options.packaged) return false
  Object.assign(target, { __streamSyncerTest: buildHooks() })
  return true
}

/**
 * Construct Huya receive & send wiring for main.ts.
 * In non-packaged offlineE2e mode, ALL three HuyaRoomClient sub-clients (cdnws, slice, onTv)
 * are unconditionally wired to offline fixtures, while the send path stays fail-closed until
 * `fixture.enable(scenario)` is called — never reaching real cookies, real OnTV, or live sockets.
 */
export function createHuyaMainWiring(deps: HuyaMainWiringDeps): HuyaMainWiring {
  const fixture = !deps.packaged && deps.offlineE2e ? new HuyaMessageFixtures({ now: deps.now }) : null
  const onSnapshot = deps.onTvSnapshot ?? (() => {})
  const timers = {
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    ...(deps.clearTimer ? { clearTimer: deps.clearTimer } : {}),
  }

  if (fixture) {
    const resolveHuyaRoom = (room: string) => Promise.resolve().then(() => fixture.receiveRoom(room))
    const huyaMessages = new HuyaMessageSender({
      proxy: deps.proxy,
      cookieHeader: fixture.header,
      onAccountChange: deps.onAccountChange,
      disablePublicProfileLookup: true,
      isLoginBusy: deps.isLoginBusy,
      network: () => ({ route: async () => ({ kind: 'direct' as const }) }),
      fetchImpl: fixture.request,
      resolve: async () => ['93.184.216.34'],
      createSocket: () => fixture.socket(),
      ...(deps.now ? { now: deps.now } : {}),
    })
    const relayHuyaDeps: HuyaRoomClientDeps = {
      ...timers,
      resolveRoom: resolveHuyaRoom,
      createSocket: () => fixture.receiveSocket(),
      selfIdentity: () => huyaMessages.verifiedIdentity(),
      currentAccountEpoch: () => huyaMessages.currentAccountEpoch(),
      slice: { ...timers, ...fixture.sliceDeps() },
      onTv: { onSnapshot, readPanel: fixture.onTvReadPanel },
    }
    return { fixture, resolveHuyaRoom, relayHuyaDeps, huyaMessages }
  }

  if (deps.offlineE2e) {
    // Packaged builds with offlineE2e forced still fail closed across BOTH receive and send
    // paths without exposing fixtures or touching real cookies, live sockets, or live network.
    const deny = (label: string): never => { throw new Error(`默认离线测试禁止${label}`) }
    const resolveHuyaRoom = () => Promise.reject(new Error('默认离线测试禁止真实虎牙房间查询'))
    const relayHuyaDeps: HuyaRoomClientDeps = {
      ...timers,
      resolveRoom: resolveHuyaRoom,
      createSocket: () => deny('真实虎牙弹幕连接'),
      slice: {
        ...timers,
        requestSignal: () => Promise.reject(new Error('默认离线测试禁止真实虎牙切片签名')),
        stream: () => Promise.reject(new Error('默认离线测试禁止真实虎牙切片连接')),
      },
      onTv: {
        onSnapshot,
        readPanel: () => Promise.reject(new Error('默认离线测试禁止真实虎牙上电视查询')),
      },
    }
    const huyaMessages = new HuyaMessageSender({
      proxy: deps.proxy,
      cookieHeader: () => Promise.reject(new Error('默认离线测试禁止读取真实虎牙凭据')),
      disablePublicProfileLookup: true,
      isLoginBusy: deps.isLoginBusy,
      network: () => ({ route: () => Promise.reject(new Error('默认离线测试禁止真实虎牙网络路由')) }),
      fetchImpl: () => Promise.reject(new Error('默认离线测试禁止真实虎牙网络请求')),
      resolve: () => Promise.reject(new Error('默认离线测试禁止真实虎牙域名解析')),
      createSocket: () => deny('真实虎牙发弹幕连接'),
      ...(deps.now ? { now: deps.now } : {}),
    })
    return { fixture: null, resolveHuyaRoom, relayHuyaDeps, huyaMessages }
  }

  const resolveHuyaRoom = (room: string) => deps.resolveLiveRoom(room)
  const huyaMessages = new HuyaMessageSender({
    proxy: deps.proxy,
    cookieHeader: deps.cookieHeader,
    readCredentials: deps.readCredentials,
    currentCredentialRevision: deps.currentCredentialRevision,
    onAccountChange: deps.onAccountChange,
    onVerifiedNickname: deps.onVerifiedNickname,
    isLoginBusy: deps.isLoginBusy,
    network: deps.network,
    ...(deps.now ? { now: deps.now } : {}),
  })
  const relayHuyaDeps: HuyaRoomClientDeps = {
    ...timers,
    resolveRoom: resolveHuyaRoom,
    selfIdentity: () => huyaMessages.verifiedIdentity(),
    currentAccountEpoch: () => huyaMessages.currentAccountEpoch(),
    onTv: {
      onSnapshot,
      readPanel: (room, signal) => deps.readLiveOnTvPanel(room, signal),
    },
  }
  return { fixture: null, resolveHuyaRoom, relayHuyaDeps, huyaMessages }
}
