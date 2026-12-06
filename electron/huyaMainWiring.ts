/** Production main-process Huya wiring (shared by electron/main.ts and offline isolation tests). */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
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

export interface IsolatedUserDataResolution {
  path: string | null
  disposable: boolean
}

function isMissingPathError(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function pathModuleForPlatform(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function resolveCanonicalPath(
  target: string,
  realpathImpl: (p: string) => string,
  pathApi: typeof path.posix,
): string {
  const abs = pathApi.resolve(target)
  const tail: string[] = []
  let cursor = abs
  for (;;) {
    try {
      const real = realpathImpl(cursor)
      return tail.length ? pathApi.join(real, ...tail.reverse()) : real
    } catch (error) {
      // Only walk up to parent when the leaf/ancestor is confirmed missing; fail closed on EACCES/EPERM/ELOOP/etc.
      if (!isMissingPathError(error)) {
        throw new Error(`Offline/E2E cannot confirm realpath isolation for ${abs}`)
      }
      const parent = pathApi.dirname(cursor)
      if (parent === cursor) {
        throw new Error(`Offline/E2E cannot resolve root realpath for ${abs}`)
      }
      tail.push(pathApi.basename(cursor))
      cursor = parent
    }
  }
}

function sameOrNestedPath(a: string, b: string, platform: NodeJS.Platform, pathApi: typeof path.posix): boolean {
  const normA = platform === 'win32' ? pathApi.resolve(a).toLowerCase() : pathApi.resolve(a)
  const normB = platform === 'win32' ? pathApi.resolve(b).toLowerCase() : pathApi.resolve(b)
  if (normA === normB) return true
  const isInside = (parent: string, child: string): boolean => {
    const rel = pathApi.relative(parent, child)
    if (!rel) return true
    if (pathApi.isAbsolute(rel)) return false
    const firstSegment = rel.split(/[\\/]/)[0]
    return firstSegment !== '..'
  }
  return isInside(normA, normB) || isInside(normB, normA)
}

function protectedProfileRoots(
  env: NodeJS.ProcessEnv,
  defaultUserDataDir: string,
  userHome: string,
  pathApi: typeof path.posix,
): string[] {
  const roots: string[] = []
  const resolvedDefault = pathApi.resolve(defaultUserDataDir)
  roots.push(resolvedDefault)
  const parentOfDefault = pathApi.dirname(resolvedDefault)
  if (parentOfDefault && parentOfDefault !== resolvedDefault) {
    roots.push(pathApi.join(parentOfDefault, 'Fy1Sync'))
    roots.push(pathApi.join(parentOfDefault, 'Stream Syncer'))
  }
  for (const raw of [env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME]) {
    if (typeof raw === 'string' && raw.trim()) {
      const base = pathApi.resolve(raw.trim())
      roots.push(pathApi.join(base, 'Fy1Sync'))
      roots.push(pathApi.join(base, 'Stream Syncer'))
    }
  }
  if (userHome.trim()) {
    const home = pathApi.resolve(userHome.trim())
    roots.push(pathApi.join(home, '.config', 'Fy1Sync'))
    roots.push(pathApi.join(home, '.config', 'Stream Syncer'))
    roots.push(pathApi.join(home, 'Library', 'Application Support', 'Fy1Sync'))
    roots.push(pathApi.join(home, 'Library', 'Application Support', 'Stream Syncer'))
  }
  return [...new Set(roots)]
}

export interface IsolatedUserDataOptions {
  disposableRoot: string
  createDisposableDir: (root: string) => string
  realpath?: (p: string) => string
  homedir?: string
  platform?: NodeJS.Platform
}

/**
 * Guarantee offline/E2E processes (including packaged builds) NEVER read, migrate, or mutate
 * the real default userData directory or legacy `Stream Syncer` profile directory, even when
 * `STREAM_SYNC_USER_DATA_DIR` is omitted, points to an alias/junction, or cannot be resolved.
 */
export function resolveIsolatedUserDataDir(
  env: NodeJS.ProcessEnv,
  defaultUserDataDir: string,
  options: IsolatedUserDataOptions,
): IsolatedUserDataResolution {
  const platform = options.platform ?? process.platform
  const pathApi = pathModuleForPlatform(platform)
  const realpathImpl = options.realpath ?? ((p: string) => realpathSync.native(p))
  const userHome = options.homedir ?? homedir()
  const offlineOrE2e = env.STREAM_SYNC_E2E === '1' || env.STREAM_SYNC_OFFLINE_E2E === '1'
  const requested = typeof env.STREAM_SYNC_USER_DATA_DIR === 'string' ? env.STREAM_SYNC_USER_DATA_DIR.trim() : ''
  if (!offlineOrE2e) {
    return requested ? { path: pathApi.resolve(requested), disposable: false } : { path: null, disposable: false }
  }
  if (!defaultUserDataDir || !defaultUserDataDir.trim()) {
    throw new Error('Offline/E2E mode cannot confirm isolation without default userData path')
  }
  const protectedPairs = protectedProfileRoots(env, defaultUserDataDir, userHome, pathApi).map(logical => ({
    logical,
    canonical: resolveCanonicalPath(logical, realpathImpl, pathApi),
  }))
  const overlapsProtected = (candidate: string): boolean => {
    const logical = pathApi.resolve(candidate)
    const canonical = resolveCanonicalPath(logical, realpathImpl, pathApi)
    return protectedPairs.some(root =>
      sameOrNestedPath(logical, root.logical, platform, pathApi)
      || sameOrNestedPath(canonical, root.canonical, platform, pathApi)
      || sameOrNestedPath(logical, root.canonical, platform, pathApi)
      || sameOrNestedPath(canonical, root.logical, platform, pathApi),
    )
  }
  if (requested) {
    const resolved = pathApi.resolve(requested)
    if (overlapsProtected(resolved)) {
      throw new Error('Offline/E2E STREAM_SYNC_USER_DATA_DIR collides with a protected profile directory')
    }
    return { path: resolved, disposable: false }
  }
  // Validate the temp root BEFORE allocating any directory on disk.
  const root = options.disposableRoot?.trim()
  if (!root || overlapsProtected(root)) {
    throw new Error('Offline/E2E disposable temp root collides with a protected profile directory')
  }
  const created = options.createDisposableDir(pathApi.resolve(root))
  if (!created || !created.trim()) {
    throw new Error('Offline/E2E failed to allocate a disposable userData directory')
  }
  const resolved = pathApi.resolve(created)
  if (overlapsProtected(resolved)) {
    throw new Error('Offline/E2E disposable userData directory collides with a protected profile directory')
  }
  return { path: resolved, disposable: true }
}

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
