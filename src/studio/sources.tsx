/**
 * Loading sources, shared by the intake screen and the source popovers.
 *
 * Per-role state (busy, last problem, resolver notes, a login that would lift the quality)
 * lives in one provider rather than in whichever component started the load, so closing a
 * popover mid-resolve does not lose what comes back.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useRemembered } from '../app/remembered'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { youtubeResolveQuality } from '../app/settings'
import { hasDirectOptions, hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../core/directStream'
import {
  extractFallbackHttpUrl,
  findActiveFallbackPlatform,
  getPlatformLabel,
  isExplicitDirectMediaInput,
  normalizeHttpLikeUrl,
  parseSourceInput,
  PLATFORM_LABEL,
  toDescriptor,
  type SourceClassification,
} from '../core/mediaSources'
import { getDynamicPlatformLabels, pluginHost, usePluginHost, type PluginHostViewSnapshot } from '../plugins/pluginHost'
import { parseDouyinInput } from '../core/douyinInput'
import { isRtmpScheme } from '../core/rtmpUrl'
import { douyinDanmakuRoom, parseRoomInput, roomFromInput, type RoomPlatform } from '../core/sourceDanmaku'
import { formatPlatformDisplayName, sanitizeDisplayRoom, sanitizeStreamerName } from '../core/streamerName'
import {
  DEFAULT_BUFFER_RETENTION_SECONDS,
  normalizeBufferRetentionSeconds,
  SOURCE_ROLES,
  type MediaDescriptor,
  type PlatformId,
  type SourceRole,
} from '../core/types'
import { LAST_SOURCES_STORAGE_KEY, lastSource, loadLastSources, saveLastSources, type LastSources } from '../app/lastSources'
import type { BufferState } from '../../electron/bufferManager'
import type { LoginPlatform, LoginStatus } from '../../electron/login'
import { streamFailureHint } from '../../server/networkFailure'
import { displayError, errorDetails, errorMessage, shouldShowErrorDetails, type ErrorDetails } from '../core/errorDetails'
import { notifyLoginStateChanged, subscribeLoginStateChanged } from '../core/loginEvents'
import { isHlsNonDecodeMediaError, type MediaError } from '../media/hlsController'
import { detectUnsupportedYoutubeCodecs, isDouyuQualitySteppedDown } from '../media/quality'
import { ErrorActionRow } from '../ui/ErrorDetails'
import { useFeedbackEntry } from '../ui/feedbackEntry'
import { bufferStatusText } from '../ui/bufferStatus'
import { refreshLoginStatus } from './login/status'
import { BrowserImportButton } from './login/BrowserLoginImport'
import type { SettingsTarget } from './SettingsSheet'
import { deriveToolUpdateProgress, ToolUpdateProgressCollapse, useLiveYtdlpUpdateState } from './ToolUpdateProgress'

export interface RoleProblem {
  message: string
  hint?: string
  code?: string
  reason?: string
  stage?: string
  platform?: PlatformId
  tool?: string
  ok?: false
  detail?: ErrorDetails
}

export interface RoleQualityDowngrade {
  platform: LoginPlatform
  sourceUrl: string
  sourceQuality?: string
  sourceRevision: number
  authState: 'signed-in' | 'signed-out' | 'unknown'
  steppedDown: boolean
}

export interface RoleLoad {
  busy: boolean
  /** Snapshot of `buffers[role]` when the current load started, ignored until replaced. */
  staleBuffer: BufferState | null
  problem: RoleProblem | null
  notes: string[]
  /** Signing in to this platform would get the stream, or its top quality; null otherwise. */
  login: LoginPlatform | null
  /** `login` is a fresh sign-in for a platform that already has one: its stored login was refused. */
  signedIn: boolean
  /** A login window is open for `login`. */
  loggingIn: boolean
  /** Updating managed `yt-dlp` in place before retrying this role. */
  updatingTool: boolean
  /** Resolved quality step-down / note context bound to a specific attached stream revision. */
  qualityDowngrade?: RoleQualityDowngrade | null
}

const IDLE: RoleLoad = {
  busy: false,
  staleBuffer: null,
  problem: null,
  notes: [],
  login: null,
  signedIn: false,
  loggingIn: false,
  updatingTool: false,
}
const ALL_LOGIN_PLATFORMS: readonly LoginPlatform[] = ['douyu', 'youtube', 'twitch', 'bilibili', 'huya', 'douyin']
const LOGIN_PLATFORMS: ReadonlySet<PlatformId> = new Set(ALL_LOGIN_PLATFORMS)
const canLogin = (platform: PlatformId): platform is LoginPlatform => LOGIN_PLATFORMS.has(platform)
/** Huya streams and qualities are fetched anonymously without cookies; Huya login is only used for chat/interactions. */
const STREAM_LOGIN_PLATFORMS: ReadonlySet<PlatformId> = new Set(['douyu', 'youtube', 'twitch', 'bilibili', 'douyin'])
const canStreamLogin = (platform: PlatformId): platform is LoginPlatform => STREAM_LOGIN_PLATFORMS.has(platform)

export const LOGIN_LABEL: Record<LoginPlatform, string> = { douyu: '斗鱼', youtube: 'YouTube', twitch: 'Twitch', bilibili: '哔哩哔哩', huya: '虎牙', douyin: '抖音' }

/** A Latin name sits in Chinese with a space either side, as elsewhere: 登录 YouTube 后重试. */
export const spaced = (name: string): string => /^[A-Za-z]/.test(name) ? ` ${name} ` : name

const YOUTUBE_LOGIN_REQUIRED_PROBLEM: RoleProblem = {
  message: '观看 YouTube 直播需要先登录 YouTube 账号',
  hint: '登录后将自动重新载入',
  code: 'login-required',
  reason: 'sign-in',
  platform: 'youtube',
}

/** YouTube refusals a sign-in can lift. A region or a private video is not about who is watching. */
const SIGN_IN_REFUSALS = new Set(['cookies-invalidated', 'bot-check', 'sign-in', 'members-only', 'age-restricted'])

const NETWORK_SETTING_CODES = new Set([
  'bot-check', 'geo-restricted', 'socks4-unsupported', 'proxy-type-unsupported', 'network-credentials-unavailable',
  'media-network-boundary', 'proxy-resolution-failed', 'proxy-unreachable', 'proxy-rejected',
  'proxy-failed', 'dns-failed', 'connection-refused', 'connection-timeout', 'connection-failed',
  'tls-certificate', 'tls-failed', 'http-403', 'http-429', 'rtmp-handshake-failed', 'rtmp-protocol-error',
])

const DECODE_SETTING_CODES = new Set(['media-codec-unsupported', 'media-format-invalid'])

const NON_RETRYABLE_UPSTREAM_REASONS = new Set([
  'socks4-unsupported', 'proxy-type-unsupported', 'network-credentials-unavailable', 'media-network-boundary',
  'policy-rejected', 'invalid-url', 'bad-scheme', 'bad-port', 'host-not-allowed',
  'credentials-cross-origin', 'rtmp-encrypted-unsupported',
])

const TOOL_ERROR_CODES = new Set(['tool-missing', 'tool-invalid-path', 'tool-not-executable'])

export const ROLE_LABEL: Record<SourceRole, string> = { official: '画面', commentary: '解说' }

export { PLATFORM_LABEL } from '../core/mediaSources'
export { douyinDanmakuRoom, parseDanmakuRoomInput, parseRoomInput, roomFromInput, type RoomPlatform } from '../core/sourceDanmaku'

/** What either side accepts: any side may play any source, so both say the same. */
export const SOURCE_HINT = '粘贴直播间链接、房间号或 HTTP / RTMP 直播流地址'
export const SOURCE_KINDS = '未添加'

const CORE_NON_PLUGIN_PLATFORMS = new Set<string>(['direct', 'file', 'test'])

export function isPlatformMissingPlugin(
  platform: PlatformId,
  pluginSnapshot: Pick<PluginHostViewSnapshot, 'platforms' | 'builtinPlatformsEnabled'>,
): boolean {
  if (!platform || CORE_NON_PLUGIN_PLATFORMS.has(platform)) return false
  const entry = pluginSnapshot.platforms.find(item => item.id === platform)
  if (entry) {
    if (entry.state === 'missing') return true
    if (entry.state === 'ready' || entry.state === 'activating' || entry.state === 'dormant') return false
  }
  return pluginSnapshot.builtinPlatformsEnabled === false
}

export type ResolvedUiSourceInput =
  | {
      readonly ok: false
      readonly message: string
      readonly reason: 'empty' | 'not-a-url' | 'unsupported-scheme' | 'unsupported-page'
    }
  | {
      readonly ok: true
      readonly parsed: SourceClassification
      readonly direct: DirectStreamOptions | undefined
      readonly missingPlugin: boolean
    }

/**
 * Shared input classification across Player (`sources.tsx`), StartWindow, and ExtraStreams:
 * 1. Explicit custom direct headers keep non-platform URLs on `'direct'` so headers are never dropped.
 * 2. Dedicated plugin domains win over built-ins and generic fallback plugins.
 * 3. In pure-core mode, unowned built-in HTTP(S)/bare-domain URLs fall back cleanly to an active
 *    fallback plugin using the lossless normalized original URL (e.g. preserving `/videos/123456`).
 */
export function resolveUiSourceInput(
  input: string,
  platform: RoomPlatform | undefined,
  validatedDirect: DirectStreamOptions | undefined,
  pluginSnapshot: Pick<PluginHostViewSnapshot, 'platforms' | 'builtinPlatformsEnabled'>,
): ResolvedUiSourceInput {
  const typed = parseRoomInput(input)
  const roomPlatform = typed?.platform ?? platform
  const roomInput = typed && roomPlatform === 'douyin' ? `https://live.douyin.com/${typed.room}`
    : typed && roomPlatform === 'huya' ? `https://www.huya.com/${typed.room}` : typed ? typed.room : input
  const explicitDirectHeaders = hasExplicitDirectHeaders(validatedDirect)
  const platformsForParse = explicitDirectHeaders
    ? pluginSnapshot.platforms.filter(item => !item.isFallback)
    : pluginSnapshot.platforms
  const rawParsed = parseSourceInput(roomInput, platformsForParse)
  if (!rawParsed.ok) {
    return { ok: false, message: rawParsed.message, reason: rawParsed.reason }
  }
  let parsed: SourceClassification = typed && roomPlatform === 'bilibili'
    ? { ...rawParsed, platform: 'bilibili', label: `${PLATFORM_LABEL.bilibili} ${typed.room}` }
    : rawParsed

  let missingPlugin = isPlatformMissingPlugin(parsed.platform, pluginSnapshot)
  if (missingPlugin && !explicitDirectHeaders) {
    const fallback = findActiveFallbackPlatform(pluginSnapshot.platforms)
    const losslessUrl = extractFallbackHttpUrl(roomInput) ?? normalizeHttpLikeUrl(parsed.url)
    if (fallback && losslessUrl) {
      let hostLabel = fallback.label?.trim() || fallback.id
      try {
        hostLabel = `${hostLabel} / ${new URL(losslessUrl).hostname}`
      } catch { /* Keep fallback label. */ }
      parsed = {
        ...parsed,
        platform: fallback.id,
        url: losslessUrl,
        needsResolve: true,
        suggestProxy: true,
        label: hostLabel,
      }
      missingPlugin = false
    }
  }

  const direct = parsed.platform === 'direct' && hasDirectOptions(validatedDirect) ? validatedDirect : undefined
  return { ok: true, parsed, direct, missingPlugin }
}

export function buildPluginRequiredProblem(
  platform: PlatformId,
  pluginSnapshot: Pick<PluginHostViewSnapshot, 'platforms'> = pluginHost.getSnapshot(),
  overrideMessage?: string,
  overrideHint?: string,
): RoleProblem {
  const label = getPlatformLabel(platform, getDynamicPlatformLabels(pluginSnapshot))
  const message = overrideMessage?.trim() || `${label} 需要先安装或启用对应的 .fy 平台插件`
  const hasSettingsGuidance = message.includes('设置 > 插件')
  const hint = overrideHint?.trim() || (hasSettingsGuidance ? undefined : '请在「设置 > 插件」导入或启用对应插件后重试')
  return {
    message,
    ...(hint ? { hint } : {}),
    code: 'plugin-required',
    platform,
  }
}

/** How a loaded source is named in the top bar and on the intake screen. */
export function sourceTitle(descriptor: MediaDescriptor): string {
  const platform = descriptor.platform
    ? getPlatformLabel(descriptor.platform, getDynamicPlatformLabels(pluginHost.getSnapshot()))
    : ''
  if (descriptor.platform === 'direct' && descriptor.customLabel) {
    return descriptor.label
  }
  const streamer = sanitizeStreamerName(descriptor.streamerName)
  if (streamer) {
    return formatPlatformDisplayName(platform, streamer) ?? streamer
  }
  const displayRoom = sanitizeDisplayRoom(descriptor.displayRoom)
  if (descriptor.platform === 'douyin') {
    const input = parseDouyinInput(descriptor.input)
    const typed = parseRoomInput(descriptor.input)
    const room = displayRoom ?? (input?.kind === 'room' ? input.room : typed?.platform === 'douyin' ? typed.room : null)
    if (room) return `${platform} ${room}`
  }
  if (descriptor.platform === 'douyu' || descriptor.platform === 'bilibili' || descriptor.platform === 'huya') {
    const room = displayRoom ?? roomFromInput(descriptor.input) ?? descriptor.sourceRoom
    if (room) return `${platform} ${room}`
  }
  if (displayRoom && platform) {
    return `${platform} ${displayRoom}`
  }
  // Resolver labels often carry the platform already ("斗鱼 6979222", "YouTube 直播").
  if (!platform || descriptor.platform === 'test' || descriptor.platform === 'file' || descriptor.label.startsWith(platform)) {
    return descriptor.label
  }
  return `${platform} ${descriptor.label}`
}

export interface SlotMediaView {
  status: 'empty' | 'loading' | 'ready' | 'error'
  firstFrame: boolean
  descriptor: MediaDescriptor | null
  error?: { message: string; detail?: ErrorDetails } | null
}

export interface ImportReloadTarget {
  expectedSourceRevision?: number
  expectedUrl?: string | null
  expectedQuality?: string | null
}

export interface Loader {
  state: Record<SourceRole, RoleLoad>
  /** Optional remote slot view supplied by the decoupled Start Menu window. */
  slotMedia?: Record<SourceRole, SlotMediaView>
  previousSources: LastSources
  restoring: boolean
  restoreProblem: string | null
  restorePrevious: () => Promise<boolean>
  /**
   * Resolve and load whatever was typed. `platform` settles a bare room number; without it
   * a bare number is Douyu's. Resolves false when nothing was loaded.
   */
  loadInput: (role: SourceRole, input: string, platform?: RoomPlatform, direct?: DirectStreamOptions) => Promise<boolean>
  loadDescriptor: (role: SourceRole, descriptor: MediaDescriptor) => Promise<boolean>
  clearProblem: (role: SourceRole) => void
  cancelLoad: (role: SourceRole) => void
  /** Invalidate any in-flight load for `role` without unloading the currently playing media. */
  supersedeLoad?: (role: SourceRole) => void
  /** Retry the last input submitted for `role`. */
  retry: (role: SourceRole) => Promise<boolean>
  /** Sign in for `state[role].login` (or an explicit platform), then reload the role's source. */
  login: (role: SourceRole, overridePlatform?: LoginPlatform) => Promise<void>
  /** Reload `role` after an inline import if it still matches the captured source identity. */
  reloadAfterImport?: (role: SourceRole, platform: LoginPlatform, target?: ImportReloadTarget) => Promise<boolean>
  /** Capture current source identity at click time and return a guarded post-import reloader. */
  captureImportReload?: (role: SourceRole, platform: LoginPlatform) => () => Promise<boolean>
  /** Update managed `yt-dlp`, then retry the same input when the update succeeds. */
  updateToolAndRetry: (role: SourceRole) => Promise<void>
  openSettings?: (target: SettingsTarget) => void
  /** The danmaku room as the viewer knows it, while one is connected. */
  roomName: string | null
  connectRoom: (room: string, name?: string) => void
  disconnectRoom: () => void
}

export const LoaderContext = createContext<Loader | null>(null)

export function SourceLoaderProvider({ children, onOpenSettings, onSourceAttaching }: {
  children: React.ReactNode
  onOpenSettings?: (target: SettingsTarget) => void
  onSourceAttaching?: (role: SourceRole) => void
}): React.ReactNode {
  const session = useSession()
  usePluginHost()
  const [state, setState] = useState<Record<SourceRole, RoleLoad>>({ official: IDLE, commentary: IDLE })
  const snapshot = useSessionSnapshot()
  const [previousSources, setPreviousSources] = useState(loadLastSources)
  const previous = useRef(previousSources)
  const [restoring, setRestoring] = useState(false)
  const restoringRef = useRef(false)
  const [restoreProblem, setRestoreProblem] = useState<string | null>(null)
  const live = useRef(state)
  const loads = useRef<Partial<Record<SourceRole, object>>>({})
  const loginGuards = useRef<Record<SourceRole, boolean>>({ official: false, commentary: false })
  const authEpochs = useRef<Partial<Record<LoginPlatform, number>>>({})
  const inFlightVerifyEpochs = useRef<Partial<Record<LoginPlatform, number>>>({})
  const confirmedAuthState = useRef<Partial<Record<LoginPlatform, { epoch: number; signedIn: boolean }>>>({})
  const unconfirmedVerifyPlatforms = useRef<Set<LoginPlatform>>(new Set())
  const retryVerifyAfterFailure = useRef<Set<LoginPlatform>>(new Set())
  const postBusyRetriedEpoch = useRef<Partial<Record<LoginPlatform, number>>>({})
  const deferredVerifyPlatforms = useRef<Set<LoginPlatform>>(new Set())
  const deferredErrorRetries = useRef<Partial<Record<SourceRole, {
    platform: LoginPlatform
    generation: number
    askedEntry?: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }
  }>>>({})
  const pendingImportReloads = useRef<Partial<Record<SourceRole, {
    platform: LoginPlatform
    generation: number
    askedEntry?: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }
    initialUrl: string | null
    initialQuality: string | null
  }>>>({})
  const scheduleVerifyRef = useRef<((targets: readonly LoginPlatform[], invalidateFirst: boolean) => void) | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const notesRevision = useRef<Record<SourceRole, number>>({ official: 0, commentary: 0 })
  // What each side last asked for, so a login or retry can run it again as typed.
  const asked = useRef<Partial<Record<SourceRole, { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }>>>({})
  const patch = useCallback((role: SourceRole, next: Partial<RoleLoad>) => {
    live.current = { ...live.current, [role]: { ...live.current[role], ...next } }
    setState(live.current)
  }, [])

  useEffect(() => {
    for (const role of SOURCE_ROLES) {
      const current = live.current[role]
      if (current.busy) continue
      const media = snapshot.media[role]
      const revision = session.sourceRevision(role)
      const downgrade = current.qualityDowngrade
      const revisionMoved = revision !== notesRevision.current[role]
      const descriptorChanged = Boolean(
        downgrade
        && (
          revision !== downgrade.sourceRevision
          || (media.descriptor !== null && (
            media.descriptor.url !== downgrade.sourceUrl
            || media.descriptor.sourceQuality !== downgrade.sourceQuality
          ))
        ),
      )
      const unloadedAfterAttach = media.status === 'empty' && revisionMoved
      if (unloadedAfterAttach) {
        if (!current.problem) delete asked.current[role]
        if (current.notes.length > 0 || downgrade || (!current.problem && current.login)) {
          patch(role, {
            notes: [],
            qualityDowngrade: null,
            ...(!current.problem ? { login: null, signedIn: false } : {}),
          })
        }
        continue
      }
      if ((revisionMoved || descriptorChanged) && (current.notes.length > 0 || downgrade || (!current.problem && current.login))) {
        patch(role, {
          notes: [],
          qualityDowngrade: null,
          ...(!current.problem ? { login: null, signedIn: false } : {}),
        })
      }
    }
  }, [
    patch,
    session,
    state.official.busy,
    state.commentary.busy,
    snapshot.media.official.status,
    snapshot.media.official.descriptor?.sourceQuality,
    snapshot.media.official.descriptor?.url,
    snapshot.media.commentary.status,
    snapshot.media.commentary.descriptor?.sourceQuality,
    snapshot.media.commentary.descriptor?.url,
  ])

  useEffect(() => {
    const next = { ...previous.current }
    for (const role of SOURCE_ROLES) {
      const media = snapshot.media[role]
      if (media.status !== 'ready' || !media.descriptor) continue
      const source = lastSource(media.descriptor)
      if (source) next[role] = source
      else delete next[role]
    }
    if (JSON.stringify(next) === JSON.stringify(previous.current)) return
    previous.current = next
    saveLastSources(next)
    setPreviousSources(next)
  }, [snapshot.media.official.status, snapshot.media.official.descriptor, snapshot.media.commentary.status, snapshot.media.commentary.descriptor])

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== LAST_SOURCES_STORAGE_KEY && event.key !== null) return
      const loaded = loadLastSources()
      previous.current = loaded
      setPreviousSources(loaded)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const connectRoom = useCallback((next: string, name?: string) => { session.connectDanmaku(next, 'manual', name) }, [session])
  const disconnectRoom = useCallback(() => { session.disconnectDanmaku() }, [session])

  // Loading is a request to watch: start playback rather than leave a loaded, still picture.
  const play = useCallback(() => { void session.setPlaying(true) }, [session])

  const finishAttachment = useCallback(async (role: SourceRole, generation: number, request: object): Promise<boolean> => {
    const current = () => generation === session.sourceRevision(role) && loads.current[role] === request
    if (!current()) return false
    const status = () => session.engine.getState()[role].status
    if (status() === 'error') return false
    if (status() !== 'empty') play()
    if (status() !== 'loading') return true
    return new Promise(resolve => {
      const finish = (ok: boolean) => { clearTimeout(timer); release(); resolve(ok) }
      const release = session.subscribe(() => {
        if (!current()) finish(false)
        else if (status() !== 'loading') finish(status() !== 'error')
      })
      const timer = setTimeout(() => finish(current() && status() !== 'error'), 15_000)
    })
  }, [play, session])

  const loadDescriptor = useCallback(async (role: SourceRole, descriptor: MediaDescriptor) => {
    const request = {}
    loads.current[role] = request
    patch(role, { busy: true, staleBuffer: session.snapshot.buffers[role], problem: null, notes: [], login: null, qualityDowngrade: null })
    try {
      onSourceAttaching?.(role)
      const loading = session.loadSource(role, descriptor)
      const generation = session.sourceRevision(role)
      notesRevision.current[role] = generation
      await loading
      if (!await finishAttachment(role, generation, request) || generation !== session.sourceRevision(role) || loads.current[role] !== request) return false
      return true
    } catch (error) {
      if (loads.current[role] === request) patch(role, { problem: displayError(error, '片源载入失败，请重试') })
      return false
    } finally { if (loads.current[role] === request) patch(role, { busy: false, staleBuffer: null }) }
  }, [finishAttachment, onSourceAttaching, patch, session])

  const syncDowngradeAuthForPlatform = useCallback((platform: LoginPlatform, signedIn: boolean, skipRole?: SourceRole) => {
    const targetAuth = signedIn ? 'signed-in' : 'signed-out'
    for (const r of SOURCE_ROLES) {
      if (r === skipRole) continue
      const currentLoad = live.current[r]
      if (currentLoad.loggingIn) {
        if (currentLoad.qualityDowngrade?.platform === platform || currentLoad.login === platform) {
          deferredVerifyPlatforms.current.add(platform)
        }
        continue
      }
      const downgrade = currentLoad.qualityDowngrade
      if (downgrade?.platform !== platform) continue
      if (downgrade.authState !== targetAuth || (!signedIn && currentLoad.signedIn)) {
        patch(r, {
          ...(!signedIn ? { signedIn: false } : {}),
          qualityDowngrade: { ...downgrade, authState: targetAuth },
        })
      }
    }
  }, [patch])

  /**
   * Offer a login for the load that asked. A step-down only needs one from someone not signed in;
   * a refusal may need a fresh login even when stored cookies are still there, except for hard
   * entitlement walls such as `members-only` where an already-signed-in account lacks membership.
   */
  const offerLogin = useCallback(async (
    role: SourceRole,
    platform: LoginPlatform,
    generation: number,
    refused: boolean,
    onlyWhenSignedOut = false,
    downgradeContext?: Pick<RoleQualityDowngrade, 'sourceUrl' | 'sourceQuality' | 'steppedDown'>,
  ) => {
    const updateDowngradeAuth = (authState: RoleQualityDowngrade['authState']): void => {
      if (!downgradeContext) return
      const existing = live.current[role].qualityDowngrade
      if (!existing || existing.sourceRevision !== generation || existing.sourceUrl !== downgradeContext.sourceUrl) return
      // Never overwrite an already-confirmed authState with `unknown` when a concurrent check already succeeded.
      if (authState === 'unknown' && existing.authState !== 'unknown') return
      if (existing.authState === authState) return
      patch(role, { qualityDowngrade: { ...existing, authState } })
    }
    const applyConfirmed = (signedIn: boolean): void => {
      updateDowngradeAuth(signedIn ? 'signed-in' : 'signed-out')
      if (signedIn && (!refused || onlyWhenSignedOut)) return
      const currentProblem = live.current[role].problem
      const replaceMisleadingYouTubeError = platform === 'youtube'
        && !signedIn
        && refused
        && currentProblem !== null
        && currentProblem.reason !== 'cookies-invalidated'
        && currentProblem.code !== 'login-required'
      patch(role, {
        ...(replaceMisleadingYouTubeError ? { problem: { ...YOUTUBE_LOGIN_REQUIRED_PROBLEM } } : {}),
        login: platform,
        signedIn,
      })
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const startAuthEpoch = authEpochs.current[platform] ?? 0
      const confirmedBefore = confirmedAuthState.current[platform]
      if (attempt > 0 && confirmedBefore && confirmedBefore.epoch === startAuthEpoch) {
        applyConfirmed(confirmedBefore.signedIn)
        return
      }
      try {
        const status = await apiClient.loginStatus()
        if (!mountedRef.current || generation !== session.sourceRevision(role)) return
        if (startAuthEpoch !== (authEpochs.current[platform] ?? 0)) continue
        if (!status.ok) {
          const confirmedAfter = confirmedAuthState.current[platform]
          if (confirmedAfter && confirmedAfter.epoch === startAuthEpoch) {
            applyConfirmed(confirmedAfter.signedIn)
            return
          }
          updateDowngradeAuth('unknown')
          if (refused) patch(role, { login: platform, signedIn: false })
          return
        }
        const signedIn = Boolean(status.value[platform]?.loggedIn)
        confirmedAuthState.current[platform] = { epoch: startAuthEpoch, signedIn }
        unconfirmedVerifyPlatforms.current.delete(platform)
        retryVerifyAfterFailure.current.delete(platform)
        applyConfirmed(signedIn)
        syncDowngradeAuthForPlatform(platform, signedIn, role)
        return
      } catch {
        if (!mountedRef.current || generation !== session.sourceRevision(role)) return
        if (startAuthEpoch !== (authEpochs.current[platform] ?? 0)) continue
        const confirmedAfter = confirmedAuthState.current[platform]
        if (confirmedAfter && confirmedAfter.epoch === startAuthEpoch) {
          applyConfirmed(confirmedAfter.signedIn)
          return
        }
        updateDowngradeAuth('unknown')
        if (refused) patch(role, { login: platform, signedIn: false })
        return
      }
    }
  }, [patch, session, syncDowngradeAuthForPlatform])

  const loadInput = useCallback(async (role: SourceRole, input: string, platform?: RoomPlatform, rawDirect?: DirectStreamOptions): Promise<boolean> => {
    if (isRtmpScheme(input) && hasExplicitDirectHeaders(rawDirect)) {
      patch(role, { problem: { message: 'RTMP 直播流不支持自定义 HTTP 请求头', code: 'invalid-arguments' }, login: null })
      return false
    }
    const validatedDirect = validateDirectOptions(rawDirect)
    if (validatedDirect === null) {
      patch(role, { problem: { message: '直链名称或请求头格式无效，请检查后重试', code: 'invalid-arguments' }, login: null })
      return false
    }
    let pluginSnapshot = pluginHost.getSnapshot()
    let resolved = resolveUiSourceInput(input, platform, validatedDirect, pluginSnapshot)
    const canWaitForCatalogOnRejection = !resolved.ok
      && resolved.reason === 'unsupported-page'
      && !isExplicitDirectMediaInput(input)
      && pluginHost.hasPendingInit()
    if (!resolved.ok && !canWaitForCatalogOnRejection) {
      patch(role, { problem: { message: resolved.message, reason: resolved.reason, ok: false }, login: null })
      return false
    }
    if (resolved.ok && !resolved.parsed.needsResolve) {
      const base = toDescriptor(resolved.parsed)
      asked.current[role] = { input, platform, ...(resolved.direct ? { direct: resolved.direct } : {}) }
      return loadDescriptor(role, resolved.direct?.label ? { ...base, label: resolved.direct.label, customLabel: true } : base)
    }

    const request = {}
    loads.current[role] = request
    patch(role, { busy: true, staleBuffer: session.snapshot.buffers[role], problem: null, notes: [], login: null, qualityDowngrade: null })
    let generation = session.beginSourceChange(role)
    let platformOf: PlatformId = resolved.ok ? resolved.parsed.platform : 'direct'
    try {
      // On cold start, wait briefly for the initial plugin/platform catalog before classifying
      // dynamic platforms, rejecting potential plugin domains, or checking pure-core missing-plugin status.
      const skipCatalogWait = resolved.ok && resolved.parsed.platform === 'direct' && isExplicitDirectMediaInput(input)
      if (canWaitForCatalogOnRejection || (!skipCatalogWait && pluginHost.hasPendingInit())) {
        pluginSnapshot = await pluginHost.whenReady()
        if (generation !== session.sourceRevision(role) || loads.current[role] !== request) return false
        resolved = resolveUiSourceInput(input, platform, validatedDirect, pluginSnapshot)
        if (!resolved.ok) {
          patch(role, { problem: { message: resolved.message, reason: resolved.reason, ok: false }, login: null })
          return false
        }
      }
      if (!resolved.ok) return false
      const parsed: SourceClassification = resolved.parsed
      const direct = resolved.direct
      asked.current[role] = { input, platform, ...(direct ? { direct } : {}) }
      platformOf = parsed.platform
      if (!parsed.needsResolve) {
        const base = toDescriptor(parsed)
        return loadDescriptor(role, direct?.label ? { ...base, label: direct.label, customLabel: true } : base)
      }
      // Pure-core / missing-plugin check must precede YouTube pre-login, tool checks, and resolution.
      if (resolved.missingPlugin) {
        patch(role, {
          problem: buildPluginRequiredProblem(platformOf, pluginSnapshot),
          login: null,
          signedIn: false,
        })
        return false
      }
      // Most YouTube live streams reject anonymous sessions with misleading bot-check / network errors.
      // Check YouTube login status first so signed-out viewers are prompted to sign in immediately.
      if (parsed.platform === 'youtube') {
        const loginCheck = await apiClient.loginStatus().catch(() => null)
        if (generation !== session.sourceRevision(role) || loads.current[role] !== request) return false
        if (loginCheck?.ok && loginCheck.value?.youtube && !loginCheck.value.youtube.loggedIn) {
          patch(role, {
            problem: { ...YOUTUBE_LOGIN_REQUIRED_PROBLEM },
            login: 'youtube',
            signedIn: false,
          })
          return false
        }
      }
      const youtubeQuality = parsed.platform === 'youtube' ? youtubeResolveQuality(session.settings) : null
      const preferHighestQuality = session.settings.autoHighestQuality
      const configuredRetain = normalizeBufferRetentionSeconds(session.settings.bufferRetentionSeconds)
      const retainSeconds = configuredRetain !== DEFAULT_BUFFER_RETENTION_SECONDS ? configuredRetain : undefined
      const excludeVideoCodecs = parsed.platform === 'youtube' ? detectUnsupportedYoutubeCodecs() : []
      const result = retainSeconds !== undefined
        ? await apiClient.resolve(
            parsed.url, parsed.platform, role, youtubeQuality?.quality,
            youtubeQuality ? youtubeQuality.preferAdaptive : (session.settings.preferAdaptive || undefined),
            hasDirectOptions(direct) ? direct : undefined,
            excludeVideoCodecs.length > 0 ? excludeVideoCodecs : undefined,
            preferHighestQuality,
            retainSeconds,
          )
        : excludeVideoCodecs.length > 0
          ? await apiClient.resolve(
              parsed.url, parsed.platform, role, youtubeQuality?.quality,
              youtubeQuality ? youtubeQuality.preferAdaptive : (session.settings.preferAdaptive || undefined),
              hasDirectOptions(direct) ? direct : undefined,
              excludeVideoCodecs,
              preferHighestQuality,
            )
          : await apiClient.resolve(
              parsed.url, parsed.platform, role, youtubeQuality?.quality,
              youtubeQuality ? youtubeQuality.preferAdaptive : (session.settings.preferAdaptive || undefined),
              hasDirectOptions(direct) ? direct : undefined,
              undefined,
              preferHighestQuality,
            )
      if (generation !== session.sourceRevision(role)) {
        if (result.ok && result.value.ok) {
          const orphan = result.value.stream
          if (orphan.producerId !== undefined || orphan.bufferGeneration !== undefined) {
            void apiClient.stopBuffer(role, {
              ...(orphan.producerId !== undefined ? { expectedProducerId: orphan.producerId } : {}),
              ...(orphan.bufferGeneration !== undefined ? { expectedBufferGeneration: orphan.bufferGeneration } : {}),
              ...(orphan.url ? { expectedUrl: orphan.url } : {}),
            }).catch(() => {})
          }
        }
        return false
      }
      if (!result.ok) {
        const detail = errorDetails(result)
        if (result.code === 'plugin-required') {
          const requiredPlatform = typeof detail.requiredPlatform === 'string' && detail.requiredPlatform
            ? detail.requiredPlatform as PlatformId
            : platformOf
          patch(role, {
            problem: {
              ...buildPluginRequiredProblem(requiredPlatform, pluginHost.getSnapshot(), result.message),
              detail,
            },
            login: null,
            signedIn: false,
          })
          return false
        }
        const toolName = typeof detail.tool === 'string' ? detail.tool : undefined
        patch(role, {
          problem: {
            message: result.message,
            hint: streamFailureHint(result.code),
            code: result.code,
            platform: platformOf,
            ...(toolName ? { tool: toolName } : {}),
            detail,
          },
        })
        if (canStreamLogin(platformOf) && (result.code === 'login-required' || (platformOf === 'douyin' && result.code === 'restricted'))) {
          void offerLogin(role, platformOf, generation, true)
        }
        return false
      }
      if (!result.value.ok) {
        const { failure } = result.value
        if (failure.code === 'plugin-required') {
          const requiredPlatform = (failure.requiredPlatform || platformOf) as PlatformId
          patch(role, {
            problem: {
              ...buildPluginRequiredProblem(requiredPlatform, pluginHost.getSnapshot(), failure.message, failure.hint),
              detail: errorDetails(failure),
            },
            login: null,
            signedIn: false,
          })
          return false
        }
        // A proxy that cannot be reached is not the platform's fault; say which to check.
        const hint = streamFailureHint(failure.reason) ?? failure.hint
        patch(role, {
          problem: {
            message: failure.message,
            hint,
            code: failure.code,
            reason: failure.reason,
            stage: failure.stage,
            platform: platformOf,
            detail: errorDetails(failure),
          },
        })
        if (platformOf === 'youtube' && failure.reason === 'cookies-invalidated') {
          void refreshLoginStatus().then((status) => {
            if (status && !status.youtube.loggedIn) notifyLoginStateChanged(['youtube'], 'logout')
          })
        }
        const blockedByHardRule = failure.reason === 'geo-restricted' || failure.reason === 'private' || failure.reason === 'room-banned'
        const signInCanHelp = !blockedByHardRule && (
          SIGN_IN_REFUSALS.has(failure.reason ?? '')
          || (!failure.reason && (platformOf === 'douyu' || platformOf === 'youtube' || platformOf === 'twitch' || platformOf === 'bilibili'))
        )
        const onlySignedOut = (platformOf === 'youtube' && failure.reason === 'members-only')
          || (!failure.reason && failure.code === 'restricted' && platformOf === 'bilibili')
        if (canStreamLogin(platformOf) && (failure.code === 'login-required' || (failure.code === 'restricted' && (signInCanHelp || platformOf === 'douyin')))) {
          void offerLogin(role, platformOf, generation, true, onlySignedOut)
        }
        return false
      }
      const stream = result.value.stream
      const hasNotes = Boolean(stream.notes?.length)
      const steppedDown = (stream.platform === 'douyu' && isDouyuQualitySteppedDown(stream.qualities, stream.quality))
        || (stream.platform === 'bilibili' && stream.quality !== undefined && Number(stream.quality) > 0 && Number(stream.quality) < 10000)
      const sharedDouyin = parsed.platform === 'douyin' && parseDouyinInput(parsed.url)?.kind !== 'room'
      const webRoom = sharedDouyin ? douyinDanmakuRoom({ input: parsed.url, danmakuRoom: stream.danmakuRoom })?.slice('douyin:'.length) : null
      const descriptor: MediaDescriptor = {
        ...toDescriptor(
          { ...parsed, platform: stream.platform, kind: stream.kind, label: stream.label },
          { url: stream.url, viaProxy: stream.requiresProxy },
        ),
        input: webRoom ? `https://live.douyin.com/${webRoom}` : input.trim(),
        sourceQualities: stream.qualities,
        sourceQuality: stream.quality,
        videoCodec: stream.videoCodec,
        audioCodec: stream.audioCodec,
        bufferGeneration: stream.bufferGeneration,
        ...(stream.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: stream.bufferRetainSeconds } : {}),
        producerId: stream.producerId,
        ...(stream.lowLatency ? { lowLatency: true } : {}),
        sourceRoom: stream.sourceRoom ?? stream.danmakuRoom,
        sourceChannel: stream.channel,
        danmakuRoom: stream.danmakuRoom,
        ...(stream.streamerName ? { streamerName: stream.streamerName } : {}),
        ...(stream.displayRoom ? { displayRoom: stream.displayRoom } : {}),
        ...(stream.platform === 'direct' && direct?.headers ? { directHeaders: direct.headers } : {}),
        ...(stream.platform === 'direct' && direct?.label ? { customLabel: true } : {}),
      }
      onSourceAttaching?.(role)
      const loading = session.loadSource(role, descriptor)
      generation = session.sourceRevision(role)
      notesRevision.current[role] = generation
      const qualityDowngrade: RoleQualityDowngrade | null = canStreamLogin(stream.platform) && (hasNotes || steppedDown)
        ? {
            platform: stream.platform,
            sourceUrl: descriptor.url,
            sourceQuality: descriptor.sourceQuality,
            sourceRevision: generation,
            authState: 'unknown',
            steppedDown,
          }
        : null
      patch(role, { notes: stream.notes ?? [], qualityDowngrade })
      // Offer sign-in using the post-attach revision so `session.loadSource` bumping the revision never drops the offer.
      if (stream.platform === 'twitch') {
        void offerLogin(role, 'twitch', generation, false)
      } else if (qualityDowngrade) {
        void offerLogin(role, qualityDowngrade.platform, generation, false, false, {
          sourceUrl: descriptor.url,
          sourceQuality: descriptor.sourceQuality,
          steppedDown,
        })
      }
      await loading
      // Removal and a newer source both invalidate any room that accompanied this load.
      if (!await finishAttachment(role, generation, request) || generation !== session.sourceRevision(role) || loads.current[role] !== request) return false
      if ((stream.platform === 'huya' || stream.platform === 'bilibili') && stream.notes?.length && session.snapshot.media[role].status !== 'error') {
        session.notice('warn', stream.notes.at(-1)!)
      }
      return true
    } catch (error) {
      if (generation === session.sourceRevision(role) && loads.current[role] === request) {
        const displayed = displayError(error, '片源载入失败，请重试')
        patch(role, { problem: { ...displayed, code: 'upstream-error', platform: platformOf } })
      }
      return false
    } finally {
      session.endSourceChange(role, generation)
      if (loads.current[role] === request) patch(role, { busy: false, staleBuffer: null })
    }
  }, [finishAttachment, loadDescriptor, offerLogin, onSourceAttaching, patch, session])

  const cancelLoad = useCallback((role: SourceRole) => {
    if (!live.current[role].busy) return
    delete loads.current[role]
    delete deferredErrorRetries.current[role]
    delete pendingImportReloads.current[role]
    session.unloadSource(role)
    patch(role, { busy: false, staleBuffer: null, problem: null, notes: [], login: null, qualityDowngrade: null })
  }, [patch, session])

  const supersedeLoad = useCallback((role: SourceRole) => {
    const hasPending = Boolean(loads.current[role] || live.current[role].busy || deferredErrorRetries.current[role] || pendingImportReloads.current[role])
    delete loads.current[role]
    delete deferredErrorRetries.current[role]
    delete pendingImportReloads.current[role]
    if (!hasPending) return
    // Bump sourceGeneration so any earlier in-flight resolve loses commit ownership,
    // then immediately end the transient change marker without unloading current playback.
    const gen = session.beginSourceChange(role)
    session.endSourceChange(role, gen)
    patch(role, { busy: false, staleBuffer: null, problem: null })
  }, [patch, session])

  const retry = useCallback(async (role: SourceRole): Promise<boolean> => {
    const currentLoad = live.current[role]
    const again = asked.current[role]
    const existing = session.snapshot.media[role].descriptor
    if (currentLoad.loggingIn || currentLoad.updatingTool) return false
    if (currentLoad.busy) {
      const buffer = session.snapshot.buffers[role]
      const phase = buffer !== currentLoad.staleBuffer ? buffer?.state : undefined
      if (phase !== 'reconnecting' && phase !== 'failed') return false
      cancelLoad(role)
    }
    if (again) {
      return await loadInput(role, again.input, again.platform, ...(again.direct ? [again.direct] : []))
    }
    if (existing?.input) {
      const roomPlatform = existing.platform === 'douyu' || existing.platform === 'bilibili' || existing.platform === 'huya' || existing.platform === 'douyin'
        ? existing.platform
        : undefined
      return await loadInput(role, existing.input, roomPlatform)
    }
    return false
  }, [cancelLoad, loadInput, session])

  const login = useCallback(async (role: SourceRole, overridePlatform?: LoginPlatform) => {
    const readSnapshot = () => (typeof session.flush === 'function' ? session.flush() : session.snapshot)
    const platform = overridePlatform ?? live.current[role].login
    const currentSnapshot = readSnapshot()
    const existing = currentSnapshot.media[role].descriptor
    const fallbackAgain: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions } | undefined = existing?.input ? {
      input: existing.input,
      platform: existing.platform === 'douyu' || existing.platform === 'bilibili' || existing.platform === 'huya' || existing.platform === 'douyin'
        ? existing.platform as RoomPlatform
        : undefined,
    } : undefined
    const askedEntry = asked.current[role]
    const again = askedEntry ?? fallbackAgain
    if (!platform || live.current[role].loggingIn || loginGuards.current[role] || currentSnapshot.qualityBusy[role]) return
    loginGuards.current[role] = true
    const generation = session.sourceRevision(role)
    const initialUrl = existing?.url
    const initialQuality = existing?.sourceQuality
    const stillCurrent = (): boolean => {
      const latest = readSnapshot()
      const currentDescriptor = latest.media[role].descriptor
      return generation === session.sourceRevision(role)
        && asked.current[role] === askedEntry
        && !latest.qualityBusy[role]
        && currentDescriptor?.url === initialUrl
        && currentDescriptor?.sourceQuality === initialQuality
    }
    try {
      patch(role, { loggingIn: true, problem: null })
      let loggedInNow = false
      try {
        const result = await apiClient.login(platform)
        if (!result.ok) {
          if (stillCurrent()) patch(role, { problem: result.code === 'login-cancelled' ? null : { ...displayError(result), code: result.code, platform } })
          return
        }
        loggedInNow = true
        patch(role, { loggingIn: false })
        void refreshLoginStatus()
      } catch (error) {
        if (stillCurrent()) patch(role, { problem: { ...displayError(error, '登录暂时失败，请重试'), code: 'login-failed', platform } })
        return
      } finally {
        if (!loggedInNow) patch(role, { loggingIn: false })
      }
      if (again && stillCurrent()) await loadInput(role, again.input, again.platform, ...(again.direct ? [again.direct] : []))
    } finally {
      loginGuards.current[role] = false
    }
  }, [loadInput, patch, session])

  const resolveRetryInput = useCallback((
    role: SourceRole,
    askedEntry?: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions },
  ): { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions } | undefined => {
    if (askedEntry) return askedEntry
    const currentSnapshot = typeof session.flush === 'function' ? session.flush() : session.snapshot
    const existing = currentSnapshot.media[role].descriptor
    if (!existing?.input) return undefined
    const roomPlatform = existing.platform === 'douyu' || existing.platform === 'bilibili' || existing.platform === 'huya' || existing.platform === 'douyin'
      ? existing.platform as RoomPlatform
      : undefined
    return { input: existing.input, platform: roomPlatform }
  }, [session])

  const reloadAfterImport = useCallback(async (
    role: SourceRole,
    platform: LoginPlatform,
    target?: ImportReloadTarget,
  ): Promise<boolean> => {
    const currentSnapshot = typeof session.flush === 'function' ? session.flush() : session.snapshot
    const currentLoad = live.current[role]
    const currentDescriptor = currentSnapshot.media[role].descriptor
    const generation = session.sourceRevision(role)
    if (target?.expectedSourceRevision !== undefined && generation !== target.expectedSourceRevision) return false
    if (target?.expectedUrl !== undefined && (currentDescriptor?.url ?? null) !== target.expectedUrl) return false
    if (target?.expectedQuality !== undefined && (currentDescriptor?.sourceQuality ?? null) !== target.expectedQuality) return false
    const matchesPlatform = currentDescriptor?.platform === platform
      || currentLoad.login === platform
      || currentLoad.qualityDowngrade?.platform === platform
    if (!matchesPlatform) return false
    // Error branches (resolver problem or media decode error) are handled by subscribeLoginStateChanged,
    // except when an active stream without `load.login` (e.g. downgrade or manual quality mismatch) has
    // a stale login-retryable problem for the same platform.
    const recoverableActiveStreamLoginProblem = Boolean(
      currentLoad.problem
      && isLoginRetryableProblem(currentLoad.problem)
      && currentLoad.problem.platform === platform
      && currentLoad.login !== platform
      && currentSnapshot.media[role].status !== 'error'
      && (currentLoad.qualityDowngrade?.platform === platform || currentDescriptor?.platform === platform),
    )
    if ((currentLoad.problem && !recoverableActiveStreamLoginProblem) || currentSnapshot.media[role].status === 'error') return false
    if (currentLoad.busy || currentLoad.loggingIn || currentLoad.updatingTool || currentSnapshot.qualityBusy[role]) {
      pendingImportReloads.current[role] = {
        platform,
        generation,
        askedEntry: asked.current[role],
        initialUrl: currentDescriptor?.url ?? null,
        initialQuality: currentDescriptor?.sourceQuality ?? null,
      }
      return false
    }
    // Prefer the active playing descriptor when it matches the imported platform so a previously
    // dismissed failed load of another room on the same platform cannot hijack recovery, while
    // cross-platform imports (e.g. YouTube retry while watching Bilibili) still use asked.current.
    const activeTarget: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions } | undefined =
      currentDescriptor?.input && currentDescriptor.platform === platform
        ? {
            input: currentDescriptor.input,
            platform: currentDescriptor.platform === 'douyu' || currentDescriptor.platform === 'bilibili'
              || currentDescriptor.platform === 'huya' || currentDescriptor.platform === 'douyin'
              ? currentDescriptor.platform as RoomPlatform
              : undefined,
          }
        : undefined
    const retryTarget = activeTarget ?? resolveRetryInput(role, asked.current[role])
    if (!retryTarget) return false
    delete pendingImportReloads.current[role]
    return await loadInput(role, retryTarget.input, retryTarget.platform, ...(retryTarget.direct ? [retryTarget.direct] : []))
  }, [loadInput, resolveRetryInput, session])

  const captureImportReload = useCallback((role: SourceRole, platform: LoginPlatform): (() => Promise<boolean>) => {
    const currentSnapshot = typeof session.flush === 'function' ? session.flush() : session.snapshot
    const generation = session.sourceRevision(role)
    const askedEntry = asked.current[role]
    const initialUrl = currentSnapshot.media[role].descriptor?.url ?? null
    const initialQuality = currentSnapshot.media[role].descriptor?.sourceQuality ?? null
    return async () => {
      if (asked.current[role] !== askedEntry) return false
      return await reloadAfterImport(role, platform, {
        expectedSourceRevision: generation,
        expectedUrl: initialUrl,
        expectedQuality: initialQuality,
      })
    }
  }, [reloadAfterImport, session])

  const updateToolAndRetry = useCallback(async (role: SourceRole) => {
    const currentLoad = live.current[role]
    const again = asked.current[role]
    if (currentLoad.busy || currentLoad.loggingIn || currentLoad.updatingTool) return
    const generation = session.sourceRevision(role)
    const stillCurrent = (): boolean => generation === session.sourceRevision(role) && asked.current[role] === again
    patch(role, { updatingTool: true })
    try {
      const result = await apiClient.updateYtdlp()
      if (!stillCurrent()) return
      if (!result.ok) {
        patch(role, { problem: { ...displayError(result, '更新 yt-dlp 失败，请检查代理后重试'), code: result.code, platform: 'youtube' } })
        return
      }
      const update = result.value.update
      if (update.phase === 'error') {
        patch(role, {
          problem: {
            message: update.message || '更新 yt-dlp 失败，请检查代理后重试',
            ...(update.errorHint ? { hint: update.errorHint } : {}),
            code: 'upstream-error',
            platform: 'youtube',
            detail: update.errorDetail,
          },
        })
        return
      }
      if (update.phase === 'cancelled') return
    } catch (error) {
      if (stillCurrent()) patch(role, { problem: { ...displayError(error, '更新 yt-dlp 失败，请重试'), code: 'upstream-error', platform: 'youtube' } })
      return
    } finally {
      patch(role, { updatingTool: false })
    }
    if (again && stillCurrent()) {
      await loadInput(role, again.input, again.platform, ...(again.direct ? [again.direct] : []))
    }
  }, [loadInput, patch, session])

  useEffect(() => {
    let active = true
    let queued = false
    let pendingPlatforms: Set<LoginPlatform> | 'all' | null = null
    const enqueuePlatforms = (targets: readonly LoginPlatform[]): void => {
      if (targets === ALL_LOGIN_PLATFORMS) pendingPlatforms = 'all'
      else if (pendingPlatforms !== 'all') {
        pendingPlatforms ??= new Set()
        for (const platform of targets) pendingPlatforms.add(platform)
      }
      if (!queued) {
        queued = true
        queueMicrotask(() => { void flush() })
      }
    }
    const flush = async (): Promise<void> => {
      const scope = pendingPlatforms
      pendingPlatforms = null
      queued = false
      if (!active || !scope) return
      const candidates = SOURCE_ROLES.flatMap((role) => {
        const currentLoad = live.current[role]
        const platform = currentLoad.login ?? currentLoad.qualityDowngrade?.platform ?? null
        if (!platform) return []
        if (scope !== 'all' && !scope.has(platform)) return []
        if (currentLoad.loggingIn) {
          deferredVerifyPlatforms.current.add(platform)
          return []
        }
        const epoch = authEpochs.current[platform] ?? 0
        inFlightVerifyEpochs.current[platform] = epoch
        return [{
          role,
          platform,
          generation: session.sourceRevision(role),
          again: asked.current[role],
          epoch,
          startedBusy: currentLoad.busy,
        }]
      })
      if (!candidates.length) return
      const status = await apiClient.loginStatus().catch(() => null)
      for (const { platform, epoch } of candidates) {
        if (inFlightVerifyEpochs.current[platform] === epoch) delete inFlightVerifyEpochs.current[platform]
      }
      if (!active) return
      const applyCandidateAuth = (
        role: SourceRole,
        platform: LoginPlatform,
        generation: number,
        again: { input: string; platform?: RoomPlatform; direct?: DirectStreamOptions } | undefined,
        isSignedIn: boolean,
      ): void => {
        if (generation !== session.sourceRevision(role) || asked.current[role] !== again) return
        const currentLoad = live.current[role]
        if (currentLoad.loggingIn) {
          deferredVerifyPlatforms.current.add(platform)
          return
        }
        if (isSignedIn) {
          const nextDowngrade = currentLoad.qualityDowngrade?.platform === platform
            ? { ...currentLoad.qualityDowngrade, authState: 'signed-in' as const }
            : currentLoad.qualityDowngrade
          if (currentLoad.login === platform) {
            const latestSnap = typeof session.flush === 'function' ? session.flush() : session.snapshot
            const hasSlotError = Boolean(currentLoad.problem || latestSnap.media[role].status === 'error')
            const retryTarget = resolveRetryInput(role, again)
            if (hasSlotError && retryTarget) {
              if (currentLoad.busy || currentLoad.updatingTool || latestSnap.qualityBusy[role]) {
                deferredErrorRetries.current[role] = { platform, generation, askedEntry: again }
              } else {
                delete deferredErrorRetries.current[role]
                void loadInput(role, retryTarget.input, retryTarget.platform, ...(retryTarget.direct ? [retryTarget.direct] : []))
              }
            } else {
              patch(role, { login: null, signedIn: true, qualityDowngrade: nextDowngrade })
            }
          } else if (nextDowngrade && currentLoad.qualityDowngrade?.authState !== 'signed-in') {
            patch(role, { qualityDowngrade: nextDowngrade })
          }
          return
        }
        const nextDowngrade = currentLoad.qualityDowngrade?.platform === platform
          ? { ...currentLoad.qualityDowngrade, authState: 'signed-out' as const }
          : currentLoad.qualityDowngrade
        if (
          (nextDowngrade && currentLoad.qualityDowngrade?.authState !== 'signed-out')
          || (currentLoad.signedIn && (currentLoad.login === platform || currentLoad.qualityDowngrade?.platform === platform))
        ) {
          patch(role, {
            signedIn: false,
            ...(nextDowngrade ? { qualityDowngrade: nextDowngrade } : {}),
          })
        }
      }
      if (!status?.ok) {
        const immediateRetries: LoginPlatform[] = []
        for (const { role, platform, generation, again, epoch, startedBusy } of candidates) {
          if ((authEpochs.current[platform] ?? 0) !== epoch) continue
          const confirmed = confirmedAuthState.current[platform]
          if (confirmed && confirmed.epoch === epoch) {
            applyCandidateAuth(role, platform, generation, again, confirmed.signedIn)
            continue
          }
          const nowLoad = live.current[role]
          if (nowLoad.busy || nowLoad.loggingIn) {
            deferredVerifyPlatforms.current.add(platform)
            continue
          }
          if (startedBusy && postBusyRetriedEpoch.current[platform] !== epoch) {
            postBusyRetriedEpoch.current[platform] = epoch
            immediateRetries.push(platform)
          } else if (retryVerifyAfterFailure.current.has(platform)) {
            retryVerifyAfterFailure.current.delete(platform)
            immediateRetries.push(platform)
          }
        }
        if (immediateRetries.length > 0) enqueuePlatforms(immediateRetries)
        return
      }
      for (const { role, platform, generation, again, epoch } of candidates) {
        if ((authEpochs.current[platform] ?? 0) !== epoch) continue
        const isSignedIn = Boolean(status.value?.[platform]?.loggedIn)
        confirmedAuthState.current[platform] = { epoch, signedIn: isSignedIn }
        unconfirmedVerifyPlatforms.current.delete(platform)
        retryVerifyAfterFailure.current.delete(platform)
        applyCandidateAuth(role, platform, generation, again, isSignedIn)
      }
    }
    const scheduleVerify = (targets: readonly LoginPlatform[], invalidateFirst: boolean): void => {
      if (targets.length === 0) return
      for (const platform of targets) {
        authEpochs.current[platform] = (authEpochs.current[platform] ?? 0) + 1
        unconfirmedVerifyPlatforms.current.add(platform)
      }
      if (invalidateFirst) {
        for (const role of SOURCE_ROLES) {
          const currentLoad = live.current[role]
          const downgrade = currentLoad.qualityDowngrade
          if (!downgrade || !targets.includes(downgrade.platform)) continue
          if (downgrade.authState !== 'unknown' || currentLoad.signedIn) {
            patch(role, {
              signedIn: false,
              qualityDowngrade: { ...downgrade, authState: 'unknown' },
            })
          }
        }
      }
      enqueuePlatforms(targets)
    }
    scheduleVerifyRef.current = scheduleVerify
    const releaseLogin = subscribeLoginStateChanged(({ platforms, action }) => {
      const targets = platforms ? platforms.filter(canLogin) : ALL_LOGIN_PLATFORMS
      scheduleVerify(targets, action === 'logout' || action === 'account')
    })
    let activeEmbedded = false
    let embeddedPlatform: LoginPlatform | null = null
    const releaseEmbedded = apiClient.subscribeEmbeddedLogin((embedded) => {
      const isLoginSession = Boolean(embedded && embedded.purpose === 'login')
      if (isLoginSession && embedded && canLogin(embedded.platform)) embeddedPlatform = embedded.platform
      if (activeEmbedded && !isLoginSession) {
        const targets = embeddedPlatform ? [embeddedPlatform] : ALL_LOGIN_PLATFORMS
        embeddedPlatform = null
        scheduleVerify(targets, false)
      }
      activeEmbedded = isLoginSession
    })
    const releaseDouyu = apiClient.subscribeDouyuAccounts((douyuSnapshot) => {
      const activeAccount = douyuSnapshot.activeAccountId
        ? douyuSnapshot.accounts.find((account) => account.id === douyuSnapshot.activeAccountId)
        : douyuSnapshot.accounts.find((account) => account.active)
      scheduleVerify(['douyu'], !activeAccount?.login?.loggedIn)
    })
    return () => {
      active = false
      scheduleVerifyRef.current = null
      releaseLogin()
      releaseEmbedded()
      releaseDouyu()
    }
  }, [loadInput, patch, resolveRetryInput, session])

  const [sharedLoginStatus] = useRemembered<LoginStatus | null>('login-status', null)
  const lastSharedLoginStatusRef = useRef<LoginStatus | null>(sharedLoginStatus)
  useEffect(() => {
    if (sharedLoginStatus === lastSharedLoginStatusRef.current) return
    lastSharedLoginStatusRef.current = sharedLoginStatus
    if (!sharedLoginStatus || unconfirmedVerifyPlatforms.current.size === 0) return
    const activePlatforms = new Set<LoginPlatform>()
    for (const role of SOURCE_ROLES) {
      const currentLoad = live.current[role]
      if (currentLoad.login) activePlatforms.add(currentLoad.login)
      if (currentLoad.qualityDowngrade) activePlatforms.add(currentLoad.qualityDowngrade.platform)
    }
    const ready: LoginPlatform[] = []
    for (const platform of [...unconfirmedVerifyPlatforms.current]) {
      if (!activePlatforms.has(platform)) {
        unconfirmedVerifyPlatforms.current.delete(platform)
        continue
      }
      if (!Object.hasOwn(sharedLoginStatus, platform)) continue
      const currentEpoch = authEpochs.current[platform] ?? 0
      const confirmed = confirmedAuthState.current[platform]
      if (confirmed && confirmed.epoch === currentEpoch) {
        syncDowngradeAuthForPlatform(platform, confirmed.signedIn)
        unconfirmedVerifyPlatforms.current.delete(platform)
        continue
      }
      if (inFlightVerifyEpochs.current[platform] === currentEpoch) {
        retryVerifyAfterFailure.current.add(platform)
      } else {
        ready.push(platform)
      }
    }
    if (ready.length > 0) scheduleVerifyRef.current?.(ready, false)
  }, [sharedLoginStatus, syncDowngradeAuthForPlatform])

  useEffect(() => {
    const ready: LoginPlatform[] = []
    for (const role of SOURCE_ROLES) {
      const currentLoad = live.current[role]
      const roleBusy = currentLoad.busy || currentLoad.loggingIn || currentLoad.updatingTool || snapshot.qualityBusy[role]
      const pendingReload = pendingImportReloads.current[role]
      if (pendingReload) {
        if (session.sourceRevision(role) !== pendingReload.generation || asked.current[role] !== pendingReload.askedEntry) {
          delete pendingImportReloads.current[role]
        } else if (!roleBusy) {
          delete pendingImportReloads.current[role]
          void reloadAfterImport(role, pendingReload.platform, {
            expectedSourceRevision: pendingReload.generation,
            expectedUrl: pendingReload.initialUrl,
            expectedQuality: pendingReload.initialQuality,
          })
        }
      }
      const pendingError = deferredErrorRetries.current[role]
      if (pendingError) {
        if (session.sourceRevision(role) !== pendingError.generation || asked.current[role] !== pendingError.askedEntry) {
          delete deferredErrorRetries.current[role]
        } else if (!roleBusy) {
          delete deferredErrorRetries.current[role]
          const { platform, generation, askedEntry } = pendingError
          void apiClient.loginStatus().then((status) => {
            if (!scheduleVerifyRef.current || !status.ok || !status.value?.[platform]?.loggedIn) return
            if (session.sourceRevision(role) !== generation || asked.current[role] !== askedEntry) return
            const latestLoad = live.current[role]
            const latestSnap = typeof session.flush === 'function' ? session.flush() : session.snapshot
            const busyNow = latestLoad.busy || latestLoad.loggingIn || latestLoad.updatingTool || latestSnap.qualityBusy[role]
            if (busyNow) {
              deferredErrorRetries.current[role] = pendingError
              return
            }
            const hasSlotError = Boolean(latestLoad.problem || latestSnap.media[role].status === 'error')
            const retryTarget = resolveRetryInput(role, askedEntry)
            if (latestLoad.login === platform && hasSlotError && retryTarget) {
              void loadInput(role, retryTarget.input, retryTarget.platform, ...(retryTarget.direct ? [retryTarget.direct] : []))
            }
          }).catch(() => { /* Keep current error state on transient loginStatus failure. */ })
        }
      }
      if (deferredVerifyPlatforms.current.size === 0 || roleBusy) continue
      const platform = currentLoad.login ?? currentLoad.qualityDowngrade?.platform ?? null
      if (platform && deferredVerifyPlatforms.current.has(platform)) {
        deferredVerifyPlatforms.current.delete(platform)
        ready.push(platform)
      }
    }
    if (deferredVerifyPlatforms.current.size > 0) {
      const stillReferenced = new Set<LoginPlatform>()
      for (const role of SOURCE_ROLES) {
        const currentLoad = live.current[role]
        if (currentLoad.login) stillReferenced.add(currentLoad.login)
        if (currentLoad.qualityDowngrade) stillReferenced.add(currentLoad.qualityDowngrade.platform)
      }
      for (const platform of [...deferredVerifyPlatforms.current]) {
        if (!stillReferenced.has(platform)) deferredVerifyPlatforms.current.delete(platform)
      }
    }
    if (ready.length > 0) scheduleVerifyRef.current?.(ready, false)
  }, [
    state.official.busy,
    state.official.loggingIn,
    state.official.updatingTool,
    snapshot.qualityBusy.official,
    state.commentary.busy,
    state.commentary.loggingIn,
    state.commentary.updatingTool,
    snapshot.qualityBusy.commentary,
    loadInput,
    reloadAfterImport,
    resolveRetryInput,
    session,
  ])

  const clearProblem = useCallback((role: SourceRole) => {
    const hasLoadedStream = session.snapshot.media[role].status !== 'empty'
    const isLoggingIn = live.current[role].loggingIn
    patch(role, {
      problem: null,
      ...(!hasLoadedStream && !isLoggingIn ? { login: null, signedIn: false } : {}),
    })
  }, [patch, session])

  const roomName = snapshot.danmaku.roomName ?? snapshot.danmaku.room
  const restorePrevious = useCallback(async (): Promise<boolean> => {
    if (restoringRef.current) return false
    const saved = { ...previous.current }
    const roles = SOURCE_ROLES.filter(role => saved[role] && !live.current[role].busy
      && ['empty', 'error'].includes(session.snapshot.media[role].status))
    if (!roles.length) return false
    restoringRef.current = true
    setRestoring(true)
    setRestoreProblem(null)
    try {
      const failures = await Promise.all(roles.map(async role => {
        const source = saved[role]!
        const platform = ['douyu', 'bilibili', 'huya', 'douyin'].includes(source.platform) ? source.platform as RoomPlatform : undefined
        const directOptions = source.platform === 'direct' && source.customLabel && source.label
          ? { label: source.label }
          : undefined
        try {
          return await loadInput(role, source.input, platform, ...(directOptions ? [directOptions] : []))
            && session.snapshot.media[role].status !== 'error' ? null : role
        }
        catch { patch(role, { busy: false, problem: { message: '载入失败，请检查网络后重试', code: 'connection-failed' } }); return role }
      }))
      const messages = failures.filter((role): role is SourceRole => role !== null)
        .map(role => `${ROLE_LABEL[role]}：${live.current[role].problem?.message ?? session.snapshot.media[role].error?.message ?? '恢复未完成，请检查片源后重试'}`)
      if (messages.length) setRestoreProblem(messages.join('；'))
      return messages.length === 0
    } finally { restoringRef.current = false; setRestoring(false) }
  }, [loadInput, patch, session])

  const value = useMemo(() => ({
    state,
    previousSources,
    restoring,
    restoreProblem,
    restorePrevious,
    loadInput,
    loadDescriptor,
    clearProblem,
    cancelLoad,
    supersedeLoad,
    retry,
    login,
    reloadAfterImport,
    captureImportReload,
    updateToolAndRetry,
    openSettings: onOpenSettings,
    roomName,
    connectRoom,
    disconnectRoom,
  }), [state, previousSources, restoring, restorePrevious, restoreProblem, loadInput, loadDescriptor, clearProblem, cancelLoad, supersedeLoad, retry, login, reloadAfterImport, captureImportReload, updateToolAndRetry, onOpenSettings, roomName, connectRoom, disconnectRoom])
  return <LoaderContext.Provider value={value}>{children}</LoaderContext.Provider>
}

export function useSourceLoader(): Loader {
  const loader = useContext(LoaderContext)
  if (!loader) throw new Error('useSourceLoader outside SourceLoaderProvider')
  return loader
}

export function useOptionalSourceLoader(): Loader | null {
  return useContext(LoaderContext)
}

function isDecodingMediaError(mediaError: Pick<MediaError, 'detail'> | boolean | null): boolean {
  if (!mediaError) return false
  if (mediaError === true) return true
  const type = typeof mediaError.detail?.type === 'string' ? mediaError.detail.type : ''
  const details = typeof mediaError.detail?.details === 'string' ? mediaError.detail.details : ''
  const code = mediaError.detail?.code
  if (type === 'networkError') return false
  if (type === 'MediaError') return code === 3 || code === 4
  if (type === 'mediaError') return !isHlsNonDecodeMediaError(details)
  if (type && type !== 'mediaError') return false
  return Boolean(mediaError.detail)
}

/** Login failures that should leave account retry/import actions available on an active stream. */
export function isLoginRetryableProblem(problem: Pick<RoleProblem, 'code'> | null | undefined): boolean {
  const code = problem?.code
  return typeof code === 'string' && (
    code.startsWith('login-')
    || code === 'proxy-unsupported'
    || code === 'chrome-not-found'
  )
}

export function deriveProblemActions(problem: RoleProblem | null, mediaError: Pick<MediaError, 'detail'> | boolean | null, load: RoleLoad) {
  const code = problem?.code ?? ''
  const reason = problem?.reason ?? ''
  const stage = problem?.stage ?? ''
  const platform = problem?.platform
  const hasMediaError = Boolean(mediaError)

  if (code === 'plugin-required') {
    return {
      canOpenPlugins: true,
      canLoginRetry: false,
      canUpdateYtDlp: false,
      canOpenNetwork: false,
      canOpenDecoding: false,
      canRetryPlain: !load.busy && !load.loggingIn,
    }
  }

  const canLoginRetry = Boolean(load.login && !load.busy && !load.loggingIn)
  const isYtDlpToolFailure = TOOL_ERROR_CODES.has(code) && (problem?.tool === 'yt-dlp' || /yt-dlp/i.test(problem?.message ?? ''))
  const isFfmpegToolFailure = TOOL_ERROR_CODES.has(code) && !isYtDlpToolFailure
  const isYouTubeExtractorFailure = platform === 'youtube' && (
    code === 'needs-manual-url'
    || (code === 'upstream-error' && (!stage || stage === 'resolve') && !NETWORK_SETTING_CODES.has(reason) && !DECODE_SETTING_CODES.has(reason) && !/^http-[45]\d{2}$/.test(reason))
  )
  const canUpdateYtDlp = isYtDlpToolFailure || isYouTubeExtractorFailure

  const canOpenNetwork = Boolean(problem) && (
    canUpdateYtDlp
    || stage === 'proxy'
    || stage === 'connect'
    || NETWORK_SETTING_CODES.has(reason)
    || NETWORK_SETTING_CODES.has(code)
  )

  const canOpenDecoding = isDecodingMediaError(mediaError) || DECODE_SETTING_CODES.has(reason) || DECODE_SETTING_CODES.has(code)

  const canRetryPlain = !canLoginRetry && !canUpdateYtDlp && !isFfmpegToolFailure && (
    hasMediaError
    || reason === 'geo-restricted'
    || (code === 'needs-manual-url' && platform !== 'youtube')
    || (code === 'upstream-error' && !NON_RETRYABLE_UPSTREAM_REASONS.has(reason))
    || NETWORK_SETTING_CODES.has(code) && !NON_RETRYABLE_UPSTREAM_REASONS.has(code)
  )

  return { canOpenPlugins: false, canLoginRetry, canUpdateYtDlp, canOpenNetwork, canOpenDecoding, canRetryPlain }
}

/**
 * The sign-in recommendation row when a stream is playing (e.g. Twitch top quality or
 * domestic original quality), or standalone login retry when mounted directly.
 */
export function LoginOffer({ role }: { role: SourceRole }): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const load = loader.state[role]
  if (load.busy || load.loggingIn || snapshot.qualityBusy[role]) return null
  if (!load.login) {
    // Only offer signed-in account check / re-login when auth was explicitly confirmed signed in and the source still matches.
    const downgrade = load.qualityDowngrade
    const media = snapshot.media[role]
    if (
      load.problem
      || !downgrade
      || downgrade.authState !== 'signed-in'
      || load.notes.length === 0
      || media.status === 'empty'
      || media.descriptor?.url !== downgrade.sourceUrl
      || media.descriptor?.sourceQuality !== downgrade.sourceQuality
    ) {
      return null
    }
    const platform = downgrade.platform
    const name = spaced(LOGIN_LABEL[platform])
    return (
      <span className="slot-login">
        <span className="slot-login-actions">
          {loader.openSettings && (
            <button type="button" className="btn-quiet small" onClick={() => loader.openSettings?.({ section: 'accounts', account: platform })}>
              检查账号
            </button>
          )}
          <BrowserImportButton
            platform={platform}
            prepareImport={() => ({ onImported: loader.captureImportReload?.(role, platform) })}
            hideWhenUnavailable
          />
          <button type="button" className="btn-solid small" onClick={() => void loader.login(role, platform)}>
            重新登录{name}
          </button>
        </span>
      </span>
    )
  }
  const platform = load.login
  const media = loader.slotMedia?.[role] ?? snapshot.media[role]
  const hasSlotError = Boolean(load.problem || media.status === 'error')
  const name = spaced(LOGIN_LABEL[platform])
  const qualityHint = !load.problem
    ? platform === 'twitch'
      ? '登录后可获取最高清画质'
      : platform !== 'douyin'
        ? '登录后可尝试原画'
        : null
    : null
  const buttonLabel = !load.problem && platform === 'twitch'
    ? `登录${name}`
    : load.signedIn ? `重新登录${name}并重试` : `登录${name}并重试`
  return (
    <span className="slot-login">
      {qualityHint && <span className="slot-login-text">{qualityHint}</span>}
      <span className="slot-login-actions">
        <BrowserImportButton
          platform={platform}
          prepareImport={!hasSlotError ? () => ({ onImported: loader.captureImportReload?.(role, platform) }) : undefined}
          hideWhenUnavailable
        />
        <button type="button" className="btn-solid small" onClick={() => void loader.login(role)}>{buttonLabel}</button>
      </span>
    </span>
  )
}

/**
 * Renders the active problem (resolver failure or media element decode error) with all
 * quick-fix buttons and the optional raw-error toggle aligned on a single horizontal row.
 */
export function SourceIssue({ role, className }: { role: SourceRole; className?: string }): React.ReactNode {
  const snapshot = useSessionSnapshot()
  const loader = useSourceLoader()
  const load = loader.state[role]
  const state = loader.slotMedia?.[role] ?? snapshot.media[role]
  const mediaError = !load.problem && state.status === 'error' ? state.error ?? null : null
  const problem = load.problem
  const buffer = snapshot.buffers[role]
  const openFeedback = useFeedbackEntry()
  const { update: liveToolUpdate, finished: liveToolFinished } = useLiveYtdlpUpdateState(load.updatingTool)
  const showToolProgress = load.updatingTool && !liveToolFinished
  const toolProgress = deriveToolUpdateProgress(liveToolUpdate)
  const [cancellingToolUpdate, setCancellingToolUpdate] = useState(false)
  const cancelInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    if (!load.updatingTool) {
      cancelInFlightRef.current = false
      setCancellingToolUpdate(false)
    }
  }, [load.updatingTool])
  const cancelToolUpdate = useCallback(async (): Promise<void> => {
    if (!showToolProgress || cancellingToolUpdate || cancelInFlightRef.current) return
    cancelInFlightRef.current = true
    setCancellingToolUpdate(true)
    try {
      const result = await apiClient.cancelYtdlpUpdate()
      if (!mountedRef.current) return
      const phase = result.ok ? result.value?.update?.phase : undefined
      if (!result.ok || (phase !== undefined && (phase === 'checking' || phase === 'downloading' || phase === 'verifying'))) {
        setCancellingToolUpdate(false)
      }
    } catch {
      if (mountedRef.current) setCancellingToolUpdate(false)
    } finally {
      cancelInFlightRef.current = false
    }
  }, [showToolProgress, cancellingToolUpdate])
  const currentBuffer = buffer && (!load.busy || buffer !== load.staleBuffer) ? buffer : null
  const activeLoginPlatform = load.login ?? load.qualityDowngrade?.platform ?? null
  const browserLoginHint = load.loggingIn && (activeLoginPlatform === 'youtube' || activeLoginPlatform === 'twitch')
    ? activeLoginPlatform === 'youtube'
      ? '请在弹出的浏览器窗口中登录 YouTube，登录完成后将自动关闭窗口并继续载入（如未自动关闭请手动关闭；独立窗口不加载浏览器代理插件，如页面无内容请确认系统代理或 YouTube 专用代理已开启）'
      : '请在弹出的浏览器窗口中登录 Twitch，完成后关闭该窗口（独立窗口不加载浏览器代理插件，如页面无内容请确认系统代理或 Twitch 专用代理已开启）'
    : null
  if (!problem && !mediaError && showToolProgress) {
    return (
      <div className="source-issue">
        <ToolUpdateProgressCollapse
          open
          update={liveToolUpdate}
          cancelling={cancellingToolUpdate}
          onCancel={() => void cancelToolUpdate()}
          compact
          spaced={false}
        />
      </div>
    )
  }
  if (!problem && !mediaError && browserLoginHint) {
    return (
      <div className="source-issue muted" role="status">
        <p className="source-issue-text">{browserLoginHint}</p>
      </div>
    )
  }
  if (!problem && (load.busy || !mediaError) && currentBuffer && (currentBuffer.failure || currentBuffer.state === 'failed')) {
    const summary = bufferStatusText(currentBuffer)
    const bufferError = currentBuffer.failure ?? { reason: currentBuffer.reason, message: summary }
    const canRetry = !load.busy || currentBuffer.state === 'reconnecting' || currentBuffer.state === 'failed'
    const canReport = Boolean(openFeedback && shouldShowErrorDetails(bufferError, undefined, summary))
    return (
      <div className={`source-issue ${className ?? 'muted'}`}>
        <p className="source-issue-text">{summary}</p>
        <ErrorActionRow error={bufferError} summary={summary}>
          <button type="button" className="btn-quiet small" disabled={!canRetry || load.loggingIn || load.updatingTool}
            onClick={() => void loader.retry(role)}>重试</button>
          {canReport && (
            <button type="button" className="btn-quiet small" onClick={() => openFeedback?.({ summary, detail: bufferError })}>
              反馈问题
            </button>
          )}
        </ErrorActionRow>
      </div>
    )
  }
  if (!problem && !mediaError) return null

  const text = problem
    ? `${problem.message}${problem.hint ? `，${problem.hint}` : ''}`
    : (errorMessage(mediaError) || '播放异常')
  const rawError = problem ?? mediaError
  const actions = deriveProblemActions(problem, mediaError, load)
  const busy = load.busy || load.loggingIn || load.updatingTool
  const loginName = load.login ? spaced(LOGIN_LABEL[load.login]) : ''
  const canReport = Boolean(!actions.canOpenPlugins && openFeedback && shouldShowErrorDetails(rawError, undefined, text))

  return (
    <div className={className ? `source-issue ${className}` : 'source-issue'} role="alert">
      <p className="source-issue-text">{text}</p>
      <div className="tool-update-slot">
        <ErrorActionRow error={rawError} summary={text}>
          {actions.canOpenPlugins && (
            <button
              type="button"
              className="btn-solid small"
              onClick={() => loader.openSettings?.({ section: 'plugins', pluginId: '__manage__' })}
            >
              {'前往「设置 > 插件」'}
            </button>
          )}
          {actions.canLoginRetry && load.login && (() => {
            const loginPlatform = load.login
            const importReload = !mediaError && isLoginRetryableProblem(problem) && loader.captureImportReload
              ? loader.captureImportReload
              : null
            return (
              <>
                <button type="button" className="btn-solid small" disabled={busy} onClick={() => void loader.login(role)}>
                  {load.signedIn ? `重新登录${loginName}并重试` : `登录${loginName}并重试`}
                </button>
                <BrowserImportButton
                  platform={loginPlatform}
                  disabled={busy}
                  prepareImport={importReload ? () => ({ onImported: importReload(role, loginPlatform) }) : undefined}
                  hideWhenUnavailable
                />
              </>
            )
          })()}
          {actions.canUpdateYtDlp && (
            <button
              type="button"
              className={`btn-solid small${showToolProgress ? ' btn-tool-updating' : ''}`}
              disabled={busy}
              onClick={() => void loader.updateToolAndRetry(role)}
            >
              {showToolProgress && (
                <span
                  className={`btn-tool-progress-fill${toolProgress.determinate ? '' : ' is-indeterminate'}`}
                  aria-hidden="true"
                  style={toolProgress.percent !== undefined ? { width: `${toolProgress.percent}%` } : undefined}
                />
              )}
              <span className="btn-tool-label">
                {showToolProgress ? toolProgress.buttonLabel : load.updatingTool ? '正在重试…' : '更新 yt-dlp 并重试'}
              </span>
            </button>
          )}
          {actions.canOpenNetwork && (
            <button type="button" className="btn-quiet small" onClick={() => loader.openSettings?.({ section: 'general', general: 'network' })}>
              网络设置
            </button>
          )}
          {actions.canOpenDecoding && (
            <button type="button" className="btn-quiet small" onClick={() => loader.openSettings?.({ section: 'general', general: 'playback', focusCompat: Date.now() })}>
              兼容与解码设置
            </button>
          )}
          {actions.canRetryPlain && (
            <button type="button" className="btn-quiet small" disabled={busy} onClick={() => void loader.retry(role)}>
              重试
            </button>
          )}
          {canReport && (
            <button type="button" className="btn-quiet small" onClick={() => openFeedback?.({ summary: text, detail: rawError })}>
              反馈问题
            </button>
          )}
        </ErrorActionRow>
        <ToolUpdateProgressCollapse
          open={showToolProgress}
          update={liveToolUpdate}
          cancelling={cancellingToolUpdate}
          onCancel={() => void cancelToolUpdate()}
          compact
        />
      </div>
      {browserLoginHint && <p className="muted" role="status">{browserLoginHint}</p>}
    </div>
  )
}
