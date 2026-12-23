/** Main-process services without Electron imports or a network listener. */

import { InvalidNetworkPreferencePatch, isDomesticRouting, type NetworkPreferencePatch, type NetworkPreferencesService } from '../electron/networkPreferences'
import { DEFAULT_MEDIA_NETWORK, isOptionalMediaBooleanKey, isOptionalMediaOptionKey, timeoutSignal, validMediaNetwork } from './mediaNetworkOptions'
import { hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../src/core/directStream'
import { MAX_MEDIA_INPUT_LENGTH } from '../src/core/mediaInput'
import { isRtmpScheme } from '../src/core/rtmpUrl'
import { types as utilTypes } from 'node:util'
import { diagnosticDetails } from './errorDetails'
import { ERROR_TEXT } from './featureApiError'
import { httpErrorDetails } from './httpError'
import { type NetworkContext } from './networkPolicy'
import { StreamFailureError, classifyNetworkFailure, httpFailure, sanitizeRefusalDetail, streamFailureForCode, streamFailureHint, type StreamFailure } from './networkFailure'
import appPackage from '../package.json'
import { createDouyuRoomResolver, parseDouyuRoom, validDouyuRoom, type DouyuRoomResult, type ResolveDouyuRoom } from './platforms/douyuRoom'
import { resolveHuyaDanmakuRoom, type HuyaDanmakuRoom } from './platforms/huyaDanmaku'
import { resolveDouyinDanmakuRoom } from './platforms/douyinDanmaku'
import { createNetworkSocket } from './danmaku/networkSocket'
import type { ApiResult } from '../src/app/apiClient'
import { mediaRequestPolicy, type ProxyConfig } from './config'
import { mediaChild, mediaEntry, type MediaAccess } from './mediaAccess'
import { DanmakuRelay } from './danmaku/relay'
import { danmakuRoom } from './danmaku/types'
import { detectPlatform, resolveStream, type PlatformKind, type ResolveResult } from './platforms'
import { BUILTIN_PLATFORM_KINDS, parseExcludeVideoCodecs, type YouTubeLowBitrateCodec } from './platforms/types'
import { isValidPluginPlatformId } from '../packages/plugin-sdk'
import type { PlatformHostRouter } from '../electron/plugins/platformHost'
import { isYouTubeFormatFailure, isYouTubeRefusal, YOUTUBE_FORMAT_FAILURES, YOUTUBE_REFUSALS } from './platforms/youtube'
import { checkUrlSyntax, ProxyError, safeFetch } from './safeFetch'
import { isValidBufferRetentionSeconds, type SourceRole } from '../src/core/types'
import type { BufferState } from '../electron/bufferManager'
import type { LoginPlatform, LoginResult, LoginStatus } from '../electron/login'
import { isLoginPlatform } from '../electron/cookies'
import { isDecoderMode, isDirectCompositionMode, type DecoderPreferencesService } from '../electron/decoderPreferences'
import type { ToolsService } from '../electron/toolsService'
import type { AcquisitionDiagnosticsService } from '../electron/diagnosticContracts'
import { DouyuAccountError, isDouyuAccountId, type DouyuAccountManager } from '../electron/douyuAccounts'
import { DouyuTaskError, type DouyuTaskManager } from '../electron/douyuTasks'
import { DOUYU_TASK_KINDS, DOUYU_TASK_POLICIES, isDouyuActivityKind, type DouyuTaskKind, type DouyuTaskPolicy, type DouyuTasksSnapshot } from './douyu/types'
import { readMessageSchedule } from './douyu/taskConfig'
import { readPlatformBytes, readPlatformText } from './platformResponse'
import type { FeatureApi } from './featureApi'
import type { FeatureCallContext, FeatureEvent } from '../electron/featureContracts'
import type { DouyinMessageSender } from './douyin/messageSender'
import { douyinMessageRoom, douyinMessageText } from '../src/core/douyinMessage'
import type { HuyaMessageSender } from './huya/messageSender'
import { huyaMessageColor, huyaMessageRoom, huyaMessageText } from '../src/core/huyaMessage'
import type { BilibiliMessageSender } from './bilibili/messageSender'
import { bilibiliEmoteUnique, bilibiliMessageColor, bilibiliMessageReply, bilibiliMessageRoom, bilibiliMessageText } from '../src/core/bilibiliMessage'
import { isValidRgb24Color } from '../src/core/danmakuColor'
import { HardwareAccelerationError, type HardwareAccelerationService } from '../electron/startupGuard'
import { sanitizeStreamerName } from '../src/core/streamerName'

export interface AcquisitionService {
  resolve(input: string, platform: PlatformKind | undefined, role: SourceRole, quality?: string, preferAdaptive?: boolean, direct?: DirectStreamOptions, confirmedRoom?: string, excludeVideoCodecs?: YouTubeLowBitrateCodec[], preferHighestQuality?: boolean, compactStream?: boolean, retainSeconds?: number): Promise<ResolveResult>
  switchQuality(role: SourceRole, quality: string, retainSeconds?: number): Promise<ResolveResult>
  stop(role: SourceRole, expected?: { expectedProducerId?: number; expectedBufferGeneration?: number; expectedUrl?: string }): Promise<void>
  subscribe(listener: (state: BufferState) => void): () => void
  login(platform: LoginPlatform): Promise<LoginResult>
  loginStatus(): Promise<LoginStatus>
  logout(platform: LoginPlatform): Promise<void>
}

export type DesktopServiceDeps = {
  dataDir: string
  proxy: ProxyConfig
  relay?: DanmakuRelay
  fetchImpl?: typeof fetch
  registerMedia: (url: string, access?: MediaAccess, headers?: Record<string, string>) => string
  resolveDouyuRoom?: ResolveDouyuRoom
  resolveHuyaRoom?: (input: string) => Promise<HuyaDanmakuRoom>
  acquisition?: AcquisitionService
  decoderPreferences?: DecoderPreferencesService
  hardwareAcceleration?: HardwareAccelerationService
  networkPreferences?: NetworkPreferencesService
  tools?: ToolsService
  diagnostics?: AcquisitionDiagnosticsService
  douyuAccounts?: DouyuAccountManager
  douyuTasks?: DouyuTaskManager
  douyinMessages?: Pick<DouyinMessageSender, 'state' | 'send'>
  huyaMessages?: Pick<HuyaMessageSender, 'state' | 'send'> & Partial<Pick<HuyaMessageSender, 'getDanmakuColors'>>
  bilibiliMessages?: Pick<BilibiliMessageSender, 'state' | 'send'> & Partial<Pick<BilibiliMessageSender, 'getDanmakuColors' | 'setDanmakuColor'>>
  features?: FeatureApi
  platformHost?: PlatformHostRouter
  builtinPlatformsEnabled?: boolean
}

export type DesktopService = {
  invoke: (method: unknown, args: unknown, context?: FeatureCallContext & {
    readonly isCurrent?: () => boolean
    readonly signal?: AbortSignal
  }) => Promise<ApiResult<unknown>>
  relay: DanmakuRelay
  resolveDouyuRoom: ResolveDouyuRoom
  resolveHuyaRoom: (input: string) => Promise<HuyaDanmakuRoom>
  dispose: () => void
  subscribeBuffer?: (listener: (state: BufferState) => void) => () => void
  subscribeDouyuAccounts?: (listener: (state: import('./douyu/types').DouyuAccountsSnapshot) => void) => () => void
  subscribeDouyuTasks?: (listener: (state: DouyuTasksSnapshot) => void) => () => void
  subscribeFeatures?: (listener: (event: FeatureEvent) => void) => () => void
  setDouyuRoom?: (room: string | null) => void
}

const MAX_INPUT_LENGTH = 8_192
const MAX_ARGS_BYTES = 2 * 1_048_576 + 16_384
const MAX_VIDEO_CHUNK_ARGS_BYTES = 8 * 1_048_576
const MAX_VIDEO_CHUNK_BACKING_BYTES = 16 * 1_048_576
const MAX_VALUE_DEPTH = 32

function fail(code: string, message: string, detail?: unknown): ApiResult<never> {
  return detail === undefined ? { ok: false, code, message } : { ok: false, code, message, detail: diagnosticDetails(detail) }
}

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Reject executable/custom values before reading their properties or serializing them. */
function jsonData(value: unknown, seen = new Set<object>(), depth = 0): boolean {
  if (depth > MAX_VALUE_DEPTH) return false
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || (!Array.isArray(value) && !record(value)) || seen.has(value)) return false
  seen.add(value)
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!('value' in descriptor) || !jsonData(descriptor.value, seen, depth + 1)) return false
  }
  seen.delete(value)
  return true
}

function validVideoChunkArgs(args: unknown): boolean {
  if (!record(args) || utilTypes.isProxy(args)) return false
  const keys = Reflect.ownKeys(args)
  if (keys.length !== 3 || !keys.every(key => key === 'id' || key === 'index' || key === 'chunk')) return false
  const idDesc = Object.getOwnPropertyDescriptor(args, 'id')
  const indexDesc = Object.getOwnPropertyDescriptor(args, 'index')
  const chunkDesc = Object.getOwnPropertyDescriptor(args, 'chunk')
  if (!idDesc || !('value' in idDesc) || !indexDesc || !('value' in indexDesc) || !chunkDesc || !('value' in chunkDesc)) return false
  const { value: id } = idDesc
  const { value: index } = indexDesc
  const { value: chunk } = chunkDesc
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) return false
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return false
  if (!utilTypes.isUint8Array(chunk) || utilTypes.isProxy(chunk)) return false
  const proto = Object.getPrototypeOf(chunk)
  if (proto !== Uint8Array.prototype && !Buffer.isBuffer(chunk)) return false
  return chunk.byteLength >= 1
    && chunk.byteLength <= MAX_VIDEO_CHUNK_ARGS_BYTES
    && chunk.buffer.byteLength <= MAX_VIDEO_CHUNK_BACKING_BYTES
}

function fields(args: unknown, required: string[], optional: string[] = []): args is Record<string, unknown> {
  return record(args)
    && required.every((key) => Object.hasOwn(args, key))
    && Object.keys(args).every((key) => required.includes(key) || optional.includes(key))
}

function isNetworkPreferencePatch(value: unknown): value is NetworkPreferencePatch {
  if (!fields(value, [], ['domesticRouting', 'media', 'sourceRules', 'resetUnavailableCredentials'])
    || !Object.values(value).some(field => field !== undefined)) return false
  const { domesticRouting, media, sourceRules, resetUnavailableCredentials } = value
  if (domesticRouting !== undefined && !isDomesticRouting(domesticRouting)) return false
  if (resetUnavailableCredentials !== undefined && typeof resetUnavailableCredentials !== 'boolean') return false
  if (media !== undefined && (!record(media) || Object.entries(media).some(([key, field]) =>
    key === 'sourceRules'
    || (!Object.hasOwn(DEFAULT_MEDIA_NETWORK, key) && !isOptionalMediaOptionKey(key))
    || field === undefined
    || (isOptionalMediaBooleanKey(key) && typeof field !== 'boolean')))) return false
  return sourceRules === undefined || (fields(sourceRules, ['upsert', 'remove'])
    && validMediaNetwork({ ...DEFAULT_MEDIA_NETWORK, sourceRules: sourceRules.upsert }) && Array.isArray(sourceRules.upsert)
    && Array.isArray(sourceRules.remove) && sourceRules.remove.every(origin => typeof origin === 'string'))
}

function isPlatform(value: unknown, platformHost?: PlatformHostRouter): value is PlatformKind {
  if (typeof value !== 'string') return false
  if (BUILTIN_PLATFORM_KINDS.has(value)) return true
  return isValidPluginPlatformId(value) && Boolean(platformHost?.hasPlatform(value))
}

function isRole(value: unknown): value is SourceRole { return value === 'official' || value === 'commentary' }

/** Only fixture-relative paths may bypass remote-media registration. */
function fixturePath(input: string): boolean {
  return /^\/test-sources\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:m3u8|m3u|mp4|webm|mov|mkv|ts)$/.test(input)
}

export function sanitizedFailure(result: ResolveResult): ResolveResult {
  if (result.ok) return result
  const detail = diagnosticDetails(result.failure.detail ?? result.failure)
  // YouTube's fixed refusal wording says what to do about it; the generic line below would hide that.
  const reason = result.failure.reason
  if (result.failure.code === 'restricted' && isYouTubeRefusal(reason)) {
    const refusalDetail = sanitizeRefusalDetail(
      { stage: 'resolve', code: 'restricted', reason, message: YOUTUBE_REFUSALS[reason].message, nonRetryable: true },
      result.failure.detail ?? result.failure,
    )
    return { ok: false, failure: { code: 'restricted', reason, ...YOUTUBE_REFUSALS[reason], ...(refusalDetail ? { detail: refusalDetail } : {}) } }
  }
  if (result.failure.code === 'needs-manual-url' && isYouTubeFormatFailure(reason)) {
    return { ok: false, failure: { code: 'needs-manual-url', reason, ...YOUTUBE_FORMAT_FAILURES[reason], detail } }
  }
  if (result.failure.code === 'plugin-required') {
    const requiredPlatform = result.failure.requiredPlatform
    return {
      ok: false,
      failure: {
        code: 'plugin-required',
        ...(requiredPlatform ? { requiredPlatform } : {}),
        message: result.failure.message || '该平台尚未安装或启用对应的平台插件',
        hint: result.failure.hint || '请在「设置 > 插件」导入或启用对应平台的 .fy 插件包，也可粘贴视频直链',
        ...(detail ? { detail } : {}),
      },
    }
  }
  const network = streamFailureForCode(reason)
    ?? (result.failure.code === 'upstream-error' && result.failure.stage ? classifyNetworkFailure(undefined, result.failure.stage) : undefined)
  if (network) return resolvedFailure({ ...network, ...(result.failure.source ? { source: result.failure.source } : {}), detail })
  const messages: Record<Exclude<import('./platforms/types').ResolveFailureCode, 'plugin-required'>, string> = {
    'unsupported-url': '无法识别该媒体地址或平台',
    'not-live': '直播当前未开始或受限制',
    'room-not-found': '未找到该直播间',
    'upstream-error': '无法获取平台播放信息',
    'login-required': '平台要求登录或登录信息已失效',
    restricted: '平台限制了此媒体的访问',
    'needs-manual-url': '平台没有提供可播放地址',
  }
  const preservedReason = reason === 'room-banned'
    || reason === 'sign-in'
    || (result.failure.code === 'unsupported-url' && reason === 'quality-unavailable')
    ? reason
    : undefined
  const message = preservedReason === 'room-banned' ? '直播间正在整改或已被封禁' : messages[result.failure.code]
  const isPlatformRefusal = result.failure.code === 'not-live'
    || result.failure.code === 'room-not-found'
    || result.failure.code === 'login-required'
    || result.failure.code === 'restricted'
  const outDetail = isPlatformRefusal
    ? sanitizeRefusalDetail(
      {
        stage: 'resolve',
        code: result.failure.code,
        ...(preservedReason ? { reason: preservedReason } : {}),
        message,
        ...(result.failure.status !== undefined ? { status: result.failure.status } : {}),
        nonRetryable: true,
      },
      result.failure.detail ?? result.failure,
    )
    : detail
  return { ok: false, failure: {
    code: result.failure.code,
    ...(preservedReason ? { reason: preservedReason } : {}),
    message,
    ...(outDetail ? { detail: outDetail } : {}),
    hint: preservedReason === 'room-banned'
      ? '请在对应平台官网确认直播间状态'
      : result.failure.code === 'restricted' || result.failure.code === 'login-required'
        ? '请在「设置 > 账号」登录后重新载入，也可粘贴视频直链'
        : '请检查地址及开播状态，也可粘贴视频直链',
  } }
}

function resolvedFailure(failure: StreamFailure): ResolveResult {
  const safe = streamFailureForCode(failure.code) ?? classifyNetworkFailure(undefined, failure.stage)
  const source = failure.source === 'page' || failure.source === 'media' ? failure.source : undefined
  return { ok: false, failure: { code: 'upstream-error', stage: safe.stage, reason: safe.code, message: safe.message,
    hint: streamFailureHint(safe.code), detail: diagnosticDetails(failure.detail ?? failure),
    ...(source ? { source } : {}),
    ...(safe.status === undefined ? {} : { status: safe.status }) } }
}

/** The Electron IPC boundary checks the sender before calling any service method. */
export function createDesktopService(deps: DesktopServiceDeps): DesktopService {
  const resolveHuyaRoom = deps.resolveHuyaRoom ?? (input => resolveHuyaDanmakuRoom(input, createResolverDeps(deps.proxy, deps.registerMedia, deps.fetchImpl).fetchText))
  const builtinPlatformsEnabled = deps.builtinPlatformsEnabled ?? deps.platformHost?.builtinPlatformsEnabled ?? false
  const relay = deps.relay ?? new DanmakuRelay({
    ...(deps.platformHost ? { platformHost: deps.platformHost } : {}),
    builtinPlatformsEnabled,
    huya: { resolveRoom: resolveHuyaRoom },
    douyin: {
      resolveRoom: webRoom => resolveDouyinDanmakuRoom(webRoom, createResolverDeps(deps.proxy, deps.registerMedia, deps.fetchImpl)),
      createSocket: (url, headers) => createNetworkSocket(url, 'douyin', { headers }),
    },
  })
  let disposed = false
  const builtinResolveRoom = deps.resolveDouyuRoom ?? createDouyuRoomResolver(deps.proxy, deps.fetchImpl).resolve
  const resolveRoom: ResolveDouyuRoom = async (input: string): Promise<DouyuRoomResult> => {
    const platformHost = deps.platformHost
    const builtinEnabled = deps.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false
    if (platformHost && (platformHost.isPluginOwned('douyu') || !builtinEnabled)) {
      const delegated = await platformHost.resolveRoom('douyu', input, undefined, { requireExplicitMethod: true })
      if (delegated.handled) {
        if (!delegated.ok) {
          const code = delegated.code === 'plugin-required'
            || delegated.code === 'room-not-found'
            || delegated.code === 'unsupported-url'
            || delegated.code === 'not-live'
            || delegated.code === 'login-required'
            || delegated.code === 'restricted'
            || delegated.code === 'needs-manual-url'
            ? delegated.code
            : 'upstream-error'
          return {
            ok: false,
            failure: {
              code,
              message: delegated.message,
              ...(code === 'plugin-required'
                ? {
                    requiredPlatform: 'douyu',
                    hint: '请在「设置 > 插件」导入或启用对应平台的 .fy 插件包，也可粘贴视频直链',
                  }
                : {}),
            },
          }
        }
        const roomId = validDouyuRoom(delegated.resolution.roomId)
        if (!roomId) {
          return {
            ok: false,
            failure: { code: 'upstream-error', message: '斗鱼平台插件返回的房间身份无效' },
          }
        }
        const displayRoom = delegated.resolution.displayRoom ? validDouyuRoom(delegated.resolution.displayRoom) ?? undefined : undefined
        return {
          ok: true,
          identity: {
            room: roomId,
            inputRoom: parseDouyuRoom(input) ?? input.trim(),
            ...(displayRoom ? { displayRoom } : {}),
            ...(delegated.resolution.streamerName ? { streamerName: delegated.resolution.streamerName } : {}),
          },
        }
      }
    }
    if (!builtinEnabled) {
      return {
        ok: false,
        failure: {
          code: 'plugin-required',
          requiredPlatform: 'douyu',
          message: ERROR_TEXT['plugin-required'],
          hint: '请在「设置 > 插件」导入或启用对应平台的 .fy 插件包，也可粘贴视频直链',
        },
      }
    }
    platformHost?.recordBuiltinCall('douyu', 'resolve-room')
    return builtinResolveRoom(input)
  }
  const fetchBilibiliAnchor = createBilibiliAnchorNameFetcher(deps.proxy, deps.fetchImpl)

  return {
    relay,
    resolveHuyaRoom: input => disposed ? Promise.reject(new Error('本地服务已关闭')) : resolveHuyaRoom(input),
    resolveDouyuRoom: input => disposed ? Promise.resolve({ ok: false, failure: { code: 'upstream-error', message: '本地服务已关闭' } }) : resolveRoom(input),
    subscribeBuffer: deps.acquisition ? (listener) => deps.acquisition!.subscribe(listener) : undefined,
    subscribeDouyuAccounts: deps.douyuAccounts ? listener => deps.douyuAccounts!.subscribeSnapshots(listener) : undefined,
    subscribeDouyuTasks: deps.douyuTasks ? listener => deps.douyuTasks!.subscribe(listener) : undefined,
    subscribeFeatures: deps.features ? listener => {
      const emit = (event: FeatureEvent) => { if (!disposed) listener(event) }
      const releases = [deps.features?.subscribe(emit)]
      return () => { for (const release of releases) release?.() }
    } : undefined,
    setDouyuRoom: deps.douyuTasks ? room => deps.douyuTasks!.setRoom(room) : undefined,
    async invoke(method, args, context) {
      if (disposed) return fail('service-closed', '本地服务已关闭')
      if (typeof method !== 'string') return fail('not-found', '未知本地接口')
      try {
        if (method === 'appendVideoChunk') {
          if (!validVideoChunkArgs(args)) return fail('invalid-arguments', '接口参数必须是有效的数据对象')
          if (deps.features?.has(method)) return deps.features.invoke(method, args, context)
          return fail('not-found', '未知本地接口')
        }
        if (!jsonData(args)) return fail('invalid-arguments', '接口参数必须是有效的数据对象')
        const serialized = JSON.stringify(args)
        const argumentLimit = method === 'savePlaybackScreenshot' || method === 'appendGifFrame' ? 12 * 1_048_576 : MAX_ARGS_BYTES
        if (serialized !== undefined && Buffer.byteLength(serialized) > argumentLimit) {
          return fail('too-large', '接口参数超过大小上限')
        }
        if (deps.features?.has(method)) return deps.features.invoke(method, args, context)

        switch (method) {
          case 'getDouyinSendState': {
            if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args)
              || Object.keys(args).length !== 1 || (args as { refresh?: unknown }).refresh !== true)) return fail('invalid-arguments', '抖音账号刷新参数无效')
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('douyin', 'danmakuSend.getState', { refresh: args !== undefined }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.douyinMessages) return fail('not-available', '抖音发送服务不可用')
            return { ok:true, value:await deps.douyinMessages.state(undefined, args !== undefined) }
          }
          case 'sendDouyinMessage': {
            if (!fields(args, ['room','text','expectedUid']) || !douyinMessageRoom(args.room) || !douyinMessageText(args.text)
              || typeof args.expectedUid !== 'string' || !/^[1-9]\d{0,19}$/.test(args.expectedUid)) return fail('invalid-arguments', '抖音发送参数无效')
            if (!context?.isCurrent?.()) return fail('room-changed', '请先在当前窗口连接目标抖音房间')
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('douyin', 'danmakuSend.send', {
                room: args.room,
                text: douyinMessageText(args.text)!,
                expectedUid: args.expectedUid,
              }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.douyinMessages) return fail('not-available', '抖音发送服务不可用')
            return { ok:true, value:await deps.douyinMessages.send({ room:args.room, text:douyinMessageText(args.text)!, expectedUid:args.expectedUid }, undefined, context.isCurrent) }
          }
          case 'getHuyaSendState': {
            if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args)
              || Object.keys(args).length !== 1 || (args as { refresh?: unknown }).refresh !== true)) {
              return fail('invalid-arguments', '虎牙账号刷新参数无效')
            }
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('huya', 'danmakuSend.getState', { refresh: args !== undefined }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.huyaMessages) return fail('not-available', '虎牙发送服务不可用')
            return { ok: true, value: await deps.huyaMessages.state(undefined, args !== undefined) }
          }
          case 'getHuyaDanmakuColors': {
            if (!fields(args, ['room'], ['refresh']) || !huyaMessageRoom(args.room)
              || (args.refresh !== undefined && typeof args.refresh !== 'boolean')) {
              return fail('invalid-arguments', '虎牙弹幕颜色查询参数无效')
            }
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('huya', 'danmakuSend.getColors', { room: args.room, refresh: args.refresh === true }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.huyaMessages?.getDanmakuColors) return fail('not-available', '虎牙弹幕颜色服务不可用')
            return { ok: true, value: await deps.huyaMessages.getDanmakuColors(args.room, context?.signal, args.refresh === true) }
          }
          case 'sendHuyaMessage': {
            const validFields = fields(args, ['room', 'text', 'expectedUid', 'expectedEpoch'], ['color'])
            const text = validFields ? huyaMessageText(args.text) : null
            const color = validFields ? huyaMessageColor(args.color) : null
            if (!validFields || !huyaMessageRoom(args.room) || !text || color === null
              || typeof args.expectedUid !== 'string' || !/^[1-9]\d{0,19}$/.test(args.expectedUid)
              || BigInt(args.expectedUid) > 0x7fff_ffff_ffff_ffffn
              || typeof args.expectedEpoch !== 'number' || !Number.isSafeInteger(args.expectedEpoch) || args.expectedEpoch < 1) {
              return fail('invalid-arguments', '虎牙发送参数无效')
            }
            if (!context?.isCurrent?.()) return fail('room-changed', '请先在当前窗口连接目标虎牙房间')
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('huya', 'danmakuSend.send', {
                room: args.room,
                text,
                expectedUid: args.expectedUid,
                expectedEpoch: args.expectedEpoch,
                ...(color !== undefined ? { color } : {}),
              }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.huyaMessages) return fail('not-available', '虎牙发送服务不可用')
            return {
              ok: true,
              value: await deps.huyaMessages.send(
                {
                  room: args.room,
                  text,
                  expectedUid: args.expectedUid,
                  expectedEpoch: args.expectedEpoch,
                  ...(color !== undefined ? { color } : {}),
                },
                context.signal,
                context.isCurrent,
              ),
            }
          }
          case 'getPlatformSendState': {
            if (!fields(args, ['room'], ['refresh']) || typeof args.room !== 'string'
              || (args.refresh !== undefined && args.refresh !== true)) {
              return fail('invalid-arguments', '平台账号状态参数无效')
            }
            const rawRoom: string = args.room
            if (bilibiliMessageRoom(rawRoom as unknown)) {
              if (deps.platformHost) {
                const delegated = await deps.platformHost.callDanmakuSend('bilibili', 'danmakuSend.getState', { room: rawRoom, refresh: args.refresh === true }, context?.signal)
                if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
              }
              if (!deps.bilibiliMessages) return fail('not-available', '哔哩哔哩发送服务不可用')
              return { ok: true, value: await deps.bilibiliMessages.state(rawRoom, undefined, args.refresh === true) }
            }
            if (deps.platformHost && rawRoom.includes(':')) {
              const parsed = danmakuRoom(rawRoom)
              if (parsed.platform !== 'douyu' && deps.platformHost.isPluginOwned(parsed.platform)) {
                const delegated = await deps.platformHost.callDanmakuSend(parsed.platform, 'danmakuSend.getState', { room: rawRoom, refresh: args.refresh === true }, context?.signal)
                if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
              }
            }
            return fail('invalid-arguments', '暂不支持该平台发送弹幕')
          }
          case 'getBilibiliDanmakuColors': {
            if (!fields(args, ['room'], ['refresh']) || !bilibiliMessageRoom(args.room)
              || (args.refresh !== undefined && typeof args.refresh !== 'boolean')) {
              return fail('invalid-arguments', '哔哩哔哩弹幕颜色查询参数无效')
            }
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('bilibili', 'danmakuSend.getColors', { room: args.room, refresh: args.refresh === true }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.bilibiliMessages?.getDanmakuColors) return fail('not-available', '哔哩哔哩弹幕颜色服务不可用')
            return { ok: true, value: await deps.bilibiliMessages.getDanmakuColors(args.room, context?.signal, args.refresh === true) }
          }
          case 'setBilibiliDanmakuColor': {
            if (!fields(args, ['room', 'expectedUid', 'color']) || !bilibiliMessageRoom(args.room)
              || typeof args.expectedUid !== 'string' || !/^[1-9]\d{0,19}$/.test(args.expectedUid)
              || !isValidRgb24Color(args.color)) {
              return fail('invalid-arguments', '哔哩哔哩弹幕颜色设置参数无效')
            }
            if (!context?.isCurrent?.()) return fail('room-changed', '请先在当前窗口连接目标直播间')
            if (deps.platformHost) {
              const delegated = await deps.platformHost.callDanmakuSend('bilibili', 'danmakuSend.setColor', {
                room: args.room,
                expectedUid: args.expectedUid,
                color: args.color,
              }, context?.signal)
              if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
            }
            if (!deps.bilibiliMessages?.setDanmakuColor) return fail('not-available', '哔哩哔哩弹幕颜色服务不可用')
            return {
              ok: true,
              value: await deps.bilibiliMessages.setDanmakuColor(
                { room: args.room, expectedUid: args.expectedUid, color: args.color },
                context.signal,
                context.isCurrent,
              ),
            }
          }
          case 'sendPlatformMessage': {
            if (!fields(args, ['room', 'text'], ['expectedUid', 'reply', 'dmType', 'color']) || typeof args.room !== 'string') {
              return fail('invalid-arguments', '弹幕发送参数无效')
            }
            const rawRoom: string = args.room
            if (bilibiliMessageRoom(rawRoom as unknown)) {
              const isEmote = args.dmType === 1
              if (args.dmType !== undefined && args.dmType !== 1) {
                return fail('invalid-arguments', '哔哩哔哩弹幕类型无效')
              }
              const color = bilibiliMessageColor(args.color)
              const text = isEmote ? bilibiliEmoteUnique(args.text) : bilibiliMessageText(args.text)
              const reply = bilibiliMessageReply(args.reply)
              if (!text || reply === null || color === null || (isEmote && (reply !== undefined || color !== undefined))
                || typeof args.expectedUid !== 'string' || !/^[1-9]\d{0,19}$/.test(args.expectedUid)) {
                return fail('invalid-arguments', '哔哩哔哩发送参数无效')
              }
              if (!context?.isCurrent?.()) return fail('room-changed', '请先在当前窗口连接目标直播间')
              const payload = {
                room: rawRoom,
                text,
                expectedUid: args.expectedUid,
                ...(isEmote ? { dmType: 1 as const } : {}),
                ...(reply ? { reply } : {}),
                ...(!isEmote && color !== undefined ? { color } : {}),
              }
              if (deps.platformHost) {
                const delegated = await deps.platformHost.callDanmakuSend('bilibili', 'danmakuSend.send', payload, context?.signal)
                if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
              }
              if (!deps.bilibiliMessages) return fail('not-available', '哔哩哔哩发送服务不可用')
              return {
                ok: true,
                value: await deps.bilibiliMessages.send(
                  payload,
                  context.signal,
                  context.isCurrent,
                ),
              }
            }
            if (deps.platformHost && rawRoom.includes(':')) {
              const parsed = danmakuRoom(rawRoom)
              const text = typeof args.text === 'string' ? args.text.trim() : ''
              if (parsed.platform !== 'douyu' && deps.platformHost.isPluginOwned(parsed.platform) && text.length > 0 && text.length <= 500) {
                if (!context?.isCurrent?.()) return fail('room-changed', '请先在当前窗口连接目标直播间')
                const delegated = await deps.platformHost.callDanmakuSend(parsed.platform, 'danmakuSend.send', {
                  ...args,
                  room: rawRoom,
                  text,
                }, context?.signal)
                if (delegated.handled) return delegated.ok ? { ok: true, value: delegated.value } : fail(delegated.code, delegated.message)
              }
            }
            return fail('invalid-arguments', '暂不支持该平台发送弹幕')
          }
          case 'listDouyuAccounts': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.douyuAccounts) return fail('not-available', '斗鱼账号配置不可用，请检查本地配置后重试')
            return { ok: true, value: await deps.douyuAccounts.snapshot() }
          }
          case 'addDouyuAccount': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.douyuAccounts) return fail('not-available', '斗鱼账号配置不可用')
            return { ok: true, value: await deps.douyuAccounts.add() }
          }
          case 'loginDouyuAccount':
          case 'loginDouyuYubaAccount':
          case 'activateDouyuAccount':
          case 'logoutDouyuAccount':
          case 'removeDouyuAccount': {
            if (!fields(args, ['id']) || !isDouyuAccountId(args.id)) return fail('invalid-arguments', '账号参数无效')
            const accounts = deps.douyuAccounts
            if (!accounts) return fail('not-available', '斗鱼账号配置不可用')
            if (!accounts.hasAccount(args.id)) return fail('account-not-found', '斗鱼账号不存在')
            if (accounts.isBusy(args.id)) return fail('account-busy', '账号正在登录或退出，请稍后重试')
            if (method === 'removeDouyuAccount') {
              deps.douyuTasks?.removeAccount(args.id)
              return { ok: true, value: await accounts.remove(args.id) }
            }
            const action = method === 'loginDouyuAccount' ? 'login' : method === 'loginDouyuYubaAccount' ? 'loginYuba'
              : method === 'activateDouyuAccount' ? 'activate' : 'logout'
            return { ok: true, value: await accounts[action](args.id) }
          }
          case 'openDouyuTaskRoom': {
            if (!fields(args, ['id']) || typeof args.id !== 'string' || args.id.length > 64) return fail('invalid-arguments', '任务参数无效')
            const accounts = deps.douyuAccounts
            const tasks = deps.douyuTasks
            if (!accounts || !tasks) return fail('not-available', '斗鱼任务管理不可用')
            const task = tasks.snapshot().tasks.find(item => item.id === args.id)
            if (!task || !isDouyuActivityKind(task.kind)) return fail('task-not-found', '活动任务不存在')
            if (task.accountId !== accounts.activeAccountId) return fail('no-active-account', '请先切换到任务所属账号')
            if (accounts.isBusy(task.accountId)) return fail('account-busy', '该账号的官方窗口已打开，请先完成并关闭窗口')
            tasks.pause(task.id, '官方房间已打开，完成人工处理后请手动启动任务')
            tasks.pauseAccount(task.accountId, '官方房间已打开，完成人工处理后请手动启动任务')
            return { ok: true, value: await accounts.openRoom(task.accountId, task.officialRoom ?? task.room, task.kind === 'auto-fish' ? 'fish-act' : 'room') }
          }
          case 'getDouyuTasks': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.douyuTasks) return fail('not-available', '斗鱼任务配置不可用，原文件已保留')
            return { ok: true, value: deps.douyuTasks.snapshot() }
          }
          case 'sendDouyuMessage': {
            if (!fields(args, ['accountId', 'room', 'text', 'color']) || !isDouyuAccountId(args.accountId)
              || typeof args.room !== 'string' || !/^[1-9]\d{0,11}$/.test(args.room)
              || typeof args.text !== 'string' || !args.text.trim() || args.text.length > 500
              || !Number.isInteger(args.color) || Number(args.color) < 0 || Number(args.color) > 6) {
              return fail('invalid-arguments', '弹幕参数无效')
            }
            const accounts = deps.douyuAccounts
            const tasks = deps.douyuTasks
            const message = { accountId: args.accountId, room: args.room, text: args.text, color: Number(args.color) }
            if (!accounts || !tasks) return fail('not-available', '斗鱼发送服务不可用')
            if (message.accountId !== accounts.activeAccountId) return fail('no-active-account', '当前账号已变化，请确认后重新操作')
            if (accounts.isBusy(message.accountId)) return fail('account-busy', '账号正在登录或退出，请稍后发送')
            if (tasks.snapshot().currentRoom !== message.room) return fail('room-changed', '当前房间已变化，请确认房间后重新操作')
            if (!(await accounts.activeLoginStatus()).loggedIn) return fail('login-required', '请到「设置 > 账号 > 斗鱼」登录当前账号')
            if (disposed) return fail('service-closed', '本地服务已关闭')
            if (message.accountId !== accounts.activeAccountId || accounts.isBusy(message.accountId)) return fail('no-active-account', '账号状态已变化，请确认后重新操作')
            return { ok: true, value: await tasks.sendMessage(message) }
          }
          case 'createDouyuTask': {
            if (!fields(args, ['accountId', 'roomInput', 'kind', 'policy', 'repeatMinutes'], ['message']) || !isDouyuAccountId(args.accountId)
              || typeof args.roomInput !== 'string' || args.roomInput.length > MAX_INPUT_LENGTH || !DOUYU_TASK_KINDS.includes(args.kind as DouyuTaskKind)
              || !DOUYU_TASK_POLICIES.includes(args.policy as DouyuTaskPolicy)) {
              return fail('invalid-arguments', '任务参数无效')
            }
            const message = args.kind === 'message-loop' ? readMessageSchedule(args.message) : null
            if (isDouyuActivityKind(args.kind) && args.repeatMinutes !== null) return fail('invalid-arguments', '活动任务按官方状态安排时间，不接受重复周期')
            if (args.kind === 'message-loop' ? !message || args.repeatMinutes !== null
              : Object.hasOwn(args, 'message') || (args.repeatMinutes !== null && (!Number.isInteger(args.repeatMinutes) || Number(args.repeatMinutes) < 60 || Number(args.repeatMinutes) > 43200))) {
              return fail('invalid-arguments', '任务参数无效')
            }
            const input = { accountId: args.accountId, kind: args.kind as DouyuTaskKind, policy: args.policy as DouyuTaskPolicy,
              repeatMinutes: args.repeatMinutes as number | null, ...(message ? { message } : {}) }
            if (!deps.douyuTasks || !deps.douyuAccounts) return fail('not-available', '斗鱼任务管理不可用')
            const resolved = await resolveRoom(args.roomInput)
            if (!resolved.ok) return fail(resolved.failure.code, resolved.failure.message)
            if (disposed) return fail('service-closed', '本地服务已关闭')
            if (!deps.douyuAccounts.hasAccount(input.accountId)) return fail('account-not-found', '斗鱼账号不存在')
            return { ok: true, value: deps.douyuTasks.create({ ...input, room: resolved.identity.room }) }
          }
          case 'setDouyuTaskPolicy': {
            if (!fields(args, ['id', 'policy']) || typeof args.id !== 'string' || args.id.length > 64
              || !DOUYU_TASK_POLICIES.includes(args.policy as DouyuTaskPolicy)) return fail('invalid-arguments', '任务参数无效')
            if (!deps.douyuTasks) return fail('not-available', '斗鱼任务管理不可用')
            return { ok: true, value: deps.douyuTasks.setPolicy(args.id, args.policy as DouyuTaskPolicy) }
          }
          case 'startDouyuTask':
          case 'pauseDouyuTask':
          case 'removeDouyuTask': {
            if (!fields(args, ['id']) || typeof args.id !== 'string' || args.id.length > 64) return fail('invalid-arguments', '任务参数无效')
            if (!deps.douyuTasks || !deps.douyuAccounts) return fail('not-available', '斗鱼任务管理不可用')
            if (method === 'startDouyuTask') {
              const task = deps.douyuTasks.snapshot().tasks.find(task => task.id === args.id)
              if (!task) return fail('task-not-found', '任务不存在')
              if (task.accountId !== deps.douyuAccounts.activeAccountId) return fail('no-active-account', '请先切换到任务所属账号')
              if (deps.douyuAccounts.isBusy(task.accountId)) return fail('account-busy', '账号正在登录或退出，请稍后启动任务')
              if (!(await deps.douyuAccounts.activeLoginStatus()).loggedIn) return fail('login-required', '请先登录当前斗鱼账号')
              if (disposed || task.accountId !== deps.douyuAccounts.activeAccountId || deps.douyuAccounts.isBusy(task.accountId)) return fail('no-active-account', '账号状态已变化，请重新操作')
              return { ok: true, value: deps.douyuTasks.start(args.id) }
            }
            return { ok: true, value: method === 'pauseDouyuTask' ? deps.douyuTasks.pause(args.id) : deps.douyuTasks.remove(args.id) }
          }
          case 'retainDouyuTaskRoom':
          case 'closeDouyuTaskRoom': {
            if (!fields(args, method === 'retainDouyuTaskRoom' ? ['room', 'retain'] : ['room'])
              || typeof args.room !== 'string' || !/^[1-9][0-9]{0,11}$/.test(args.room)
              || (method === 'retainDouyuTaskRoom' && typeof args.retain !== 'boolean')) return fail('invalid-arguments', '房间参数无效')
            if (!deps.douyuTasks) return fail('not-available', '斗鱼任务管理不可用')
            return { ok: true, value: method === 'retainDouyuTaskRoom' ? deps.douyuTasks.retainRoom(args.room, args.retain as boolean) : deps.douyuTasks.closeRoom(args.room) }
          }
          case 'resolveDouyuRoom': {
            if (!fields(args, ['input']) || typeof args.input !== 'string' || args.input.length > MAX_INPUT_LENGTH) return fail('invalid-arguments', '房间身份查询参数无效')
            return { ok: true, value: await resolveRoom(args.input) }
          }
          case 'getAcquisitionDiagnostics': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.diagnostics) return fail('not-available', '取流诊断不可用')
            return { ok: true, value: await deps.diagnostics.report() }
          }
          case 'getToolsStatus':
          case 'updateYtdlp':
          case 'cancelYtdlpUpdate': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.tools) return fail('not-available', '工具管理不可用')
            return { ok: true, value: await (method === 'getToolsStatus' ? deps.tools.status() : method === 'updateYtdlp' ? deps.tools.update() : deps.tools.cancelUpdate()) }
          }
          case 'restoreYtdlp': {
            if (!fields(args, ['target']) || (args.target !== 'previous' && args.target !== 'bundled')) return fail('invalid-arguments', '恢复工具参数无效')
            if (!deps.tools) return fail('not-available', '工具管理不可用')
            return { ok: true, value: await deps.tools.restore(args.target) }
          }
          case 'getNetworkPreferences': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            return deps.networkPreferences ? { ok: true, value: await deps.networkPreferences.get() } : fail('not-available', '网络设置不可用')
          }
          case 'setNetworkPreferences': {
            if (fields(args, ['patch']) && isNetworkPreferencePatch(args.patch)) {
              if (!deps.networkPreferences) return fail('not-available', '网络设置不可用')
              try { return { ok: true, value: await deps.networkPreferences.patch(args.patch) } }
              catch (error) {
                if (error instanceof InvalidNetworkPreferencePatch) {
                  const message = error.message && error.message !== 'Invalid network preferences'
                    ? error.message
                    : '合并后的网络设置无效，请检查代理地址和来源规则'
                  return fail('invalid-arguments', message)
                }
                throw error
              }
            }
            if (!fields(args, ['domesticRouting'], ['media']) || !isDomesticRouting(args.domesticRouting)
              || args.media !== undefined && !validMediaNetwork(args.media, { allowMaskedProxy: true })) return fail('invalid-arguments', '网络设置无效')
            if (!deps.networkPreferences) return fail('not-available', '网络设置不可用')
            try {
              return { ok: true, value: await deps.networkPreferences.set(args.domesticRouting,
                ...(args.media === undefined ? [] : [args.media])) }
            } catch (error) {
              if (error instanceof InvalidNetworkPreferencePatch) {
                const message = error.message && error.message !== 'Invalid network preferences'
                  ? error.message
                  : '网络设置无效'
                return fail('invalid-arguments', message)
              }
              throw error
            }
          }
          case 'getDecoderPreferences': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.decoderPreferences) return fail('not-available', '解码设置不可用')
            return { ok: true, value: deps.decoderPreferences.get() }
          }
          case 'setDecoderPreferences': {
            if (!fields(args, [], ['mode', 'directComposition'])
              || (args.mode === undefined && args.directComposition === undefined)
              || (args.mode !== undefined && !isDecoderMode(args.mode))
              || (args.directComposition !== undefined && !isDirectCompositionMode(args.directComposition))) {
              return fail('invalid-arguments', '解码设置参数无效')
            }
            if (!deps.decoderPreferences) return fail('not-available', '解码设置不可用')
            try {
              return {
                ok: true,
                value: await deps.decoderPreferences.set({
                  ...(args.mode !== undefined ? { mode: args.mode } : {}),
                  ...(args.directComposition !== undefined ? { directComposition: args.directComposition } : {}),
                }),
              }
            } catch { return fail('settings-write-failed', '解码设置保存失败，请重试') }
          }
          case 'health': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            return { ok: true, value: { ok: true, version: appPackage.version, proxyEnabled: deps.proxy.enabled, danmakuRooms: relay.roomCount } }
          }
          case 'getHardwareAccelerationState': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.hardwareAcceleration) return fail('not-available', '硬件加速状态不可用')
            return { ok: true, value: deps.hardwareAcceleration.get() }
          }
          case 'recoverHardwareAcceleration': {
            if (!fields(args, ['restart']) || typeof args.restart !== 'boolean') return fail('invalid-arguments', '硬件加速恢复参数无效')
            if (!deps.hardwareAcceleration) return fail('not-available', '硬件加速恢复功能不可用')
            try { return { ok: true, value: await deps.hardwareAcceleration.recover({ restart: args.restart }, context) } }
            catch (error) {
              if (error instanceof HardwareAccelerationError) return fail(error.code, error.message)
              return fail('settings-write-failed', '硬件加速恢复设置保存失败，请重试')
            }
          }
          case 'resolve': {
            if (!fields(args, ['input'], ['platform', 'role', 'quality', 'preferAdaptive', 'preferHighestQuality', 'direct', 'excludeVideoCodecs', 'retainSeconds'])) return fail('invalid-arguments', '媒体解析参数无效')
            if (typeof args.input !== 'string' || args.input.trim().length === 0) {
              return fail('missing-input', '缺少要解析的地址或频道名')
            }
            const excludeVideoCodecs = parseExcludeVideoCodecs(args.excludeVideoCodecs)
            if (excludeVideoCodecs === null) {
              return fail('invalid-arguments', '视频编码排除参数无效')
            }
            if (args.input.length > MAX_MEDIA_INPUT_LENGTH
              || (args.role !== undefined && !isRole(args.role))
              || (args.preferAdaptive !== undefined && typeof args.preferAdaptive !== 'boolean')
              || (args.preferHighestQuality !== undefined && typeof args.preferHighestQuality !== 'boolean')
              || (args.retainSeconds !== undefined && !isValidBufferRetentionSeconds(args.retainSeconds))
              || (args.quality !== undefined && (typeof args.quality !== 'string' || args.quality.length > 128))) {
              return fail('invalid-arguments', '媒体地址过长或平台参数无效')
            }
            const input = args.input.trim()
            if (isRtmpScheme(input) && /[\x00-\x1f\x7f]/.test(args.input)) {
              return fail('invalid-arguments', '媒体地址包含无效控制字符')
            }
            if (isRtmpScheme(input) && hasExplicitDirectHeaders(args.direct)) {
              return fail('invalid-arguments', 'RTMP 直播流不支持自定义 HTTP 请求头')
            }
            const directOptions = validateDirectOptions(args.direct)
            if (directOptions === null) {
              return fail('invalid-arguments', '直链参数或请求头格式无效')
            }
            if (deps.platformHost?.whenCatalogPrepared) {
              const prep = await deps.platformHost.whenCatalogPrepared(context?.signal)
              if (!prep.ok) {
                return fail(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable', prep.message)
              }
            }
            if (args.platform !== undefined && !isPlatform(args.platform, deps.platformHost)) {
              return fail('invalid-arguments', '媒体地址过长或平台参数无效')
            }
            const ignoreFallbackForDirect = hasExplicitDirectHeaders(directOptions)
            if (
              directOptions
              && detectPlatform(
                input,
                args.platform as PlatformKind | undefined,
                deps.platformHost,
                ignoreFallbackForDirect ? { ignoreFallback: true } : undefined,
              ) !== 'direct'
            ) {
              return fail('invalid-arguments', '仅纯直播流直链支持自定义请求头与名称')
            }
            const preferHighestQuality = args.preferHighestQuality as boolean | undefined
            const retainSeconds = args.retainSeconds as number | undefined
            if (deps.acquisition) {
              const role = args.role as SourceRole ?? 'official'
              const platform = args.platform as PlatformKind | undefined
              const quality = args.quality as string | undefined
              const resolved = retainSeconds !== undefined
                ? await deps.acquisition.resolve(input, platform, role, quality, args.preferAdaptive as boolean | undefined, directOptions, undefined, excludeVideoCodecs, preferHighestQuality, undefined, retainSeconds)
                : preferHighestQuality !== undefined
                  ? await deps.acquisition.resolve(input, platform, role, quality, args.preferAdaptive as boolean | undefined, directOptions, undefined, excludeVideoCodecs, preferHighestQuality)
                  : excludeVideoCodecs
                    ? await deps.acquisition.resolve(input, platform, role, quality, args.preferAdaptive as boolean | undefined, directOptions, undefined, excludeVideoCodecs)
                    : directOptions
                      ? await deps.acquisition.resolve(input, platform, role, quality, args.preferAdaptive as boolean | undefined, directOptions)
                      : args.preferAdaptive !== undefined
                        ? await deps.acquisition.resolve(input, platform, role, quality, args.preferAdaptive as boolean)
                        : await deps.acquisition.resolve(input, platform, role, quality)
              return { ok: true, value: sanitizedFailure(resolved) }
            }
            if (fixturePath(input) && (args.platform === undefined || args.platform === 'direct')) {
              return { ok: true, value: { ok: true, stream: {
                platform: 'direct', url: input, kind: /\.m3u8?$/.test(input) ? 'hls' : 'progressive',
                label: directOptions?.label ?? '本地测试源', channel: 'fixture', requiresProxy: false,
              } } }
            }
            // Resolution owns this lookup only until it has checked the returned target.
            const registered = new Map<string, string>()
            const register = (url: string): string => {
              const opaque = `pending-media:${registered.size + 1}`
              registered.set(opaque, url)
              return opaque
            }
            const resolverDeps = {
              ...createResolverDeps(deps.proxy, register, deps.fetchImpl),
              ...(args.quality ? { quality: args.quality as string } : {}),
              ...(args.preferAdaptive !== undefined ? { preferAdaptive: args.preferAdaptive as boolean } : {}),
              ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
              resolveDouyuRoom: resolveRoom,
              fetchBilibiliAnchorName: (uid: string) => fetchBilibiliAnchor(uid),
              ...(directOptions?.headers ? { directHeaders: directOptions.headers } : {}),
              ...(directOptions?.label ? { directLabel: directOptions.label } : {}),
            }
            const result = await resolveStream(
              input,
              resolverDeps,
              args.platform as PlatformKind | undefined,
              deps.platformHost || deps.builtinPlatformsEnabled !== undefined || ignoreFallbackForDirect || context?.signal
                ? {
                    ...(deps.platformHost ? { platformHost: deps.platformHost } : {}),
                    ...(deps.builtinPlatformsEnabled !== undefined ? { builtinPlatformsEnabled: deps.builtinPlatformsEnabled } : {}),
                    ...(ignoreFallbackForDirect ? { ignoreFallback: true } : {}),
                    ...(context?.signal ? { signal: context.signal } : {}),
                  }
                : undefined,
            )
            if (!result.ok) return { ok: true, value: sanitizedFailure(result) }
            const rawUrl = registered.get(result.stream.url) ?? result.stream.url
            if (isRtmpScheme(rawUrl)) return fail('not-available', 'RTMP 直播流需要本地媒体缓冲服务支持')
            const target = checkUrlSyntax(rawUrl, mediaRequestPolicy(deps.proxy))
            if (!target.ok) return fail(target.reason, streamFailureForCode(target.reason)?.message ?? '媒体地址被应用的安全策略拒绝')
            if (target.url.username || target.url.password) return fail('invalid-url', '媒体地址不能包含登录凭据')
            const url = deps.registerMedia(rawUrl, result.stream.mediaAccess, result.stream.headers)
            const { headers: _headers, audioUrl: _audioUrl, adaptive: _adaptive, mediaAccess: _access, douyuWatchCdn: _cdn, ...publicStream } = result.stream
            return { ok: true, value: { ok: true, stream: { ...publicStream, url, requiresProxy: false, notes: [] } } }
          }
          case 'switchQuality': {
            if (!fields(args, ['role', 'quality'], ['retainSeconds']) || !isRole(args.role) || typeof args.quality !== 'string'
              || args.quality.length === 0 || args.quality.length > 128
              || (args.retainSeconds !== undefined && !isValidBufferRetentionSeconds(args.retainSeconds))) return fail('invalid-arguments', '画质参数无效')
            if (!deps.acquisition) return fail('not-available', '取流服务不可用')
            const retainSeconds = args.retainSeconds as number | undefined
            return {
              ok: true,
              value: sanitizedFailure(
                retainSeconds !== undefined
                  ? await deps.acquisition.switchQuality(args.role, args.quality, retainSeconds)
                  : await deps.acquisition.switchQuality(args.role, args.quality),
              ),
            }
          }
          case 'stopBuffer': {
            if (!fields(args, ['role'], ['expectedProducerId', 'expectedBufferGeneration', 'expectedUrl']) || !isRole(args.role)) {
              return fail('invalid-arguments', '片源角色无效')
            }
            const expectedProducerId = args.expectedProducerId
            if (expectedProducerId !== undefined
              && (typeof expectedProducerId !== 'number' || !Number.isInteger(expectedProducerId) || expectedProducerId < 0)) {
              return fail('invalid-arguments', '生产者标识无效')
            }
            const expectedBufferGeneration = args.expectedBufferGeneration
            if (expectedBufferGeneration !== undefined
              && (typeof expectedBufferGeneration !== 'number' || !Number.isInteger(expectedBufferGeneration) || expectedBufferGeneration < 0)) {
              return fail('invalid-arguments', '缓冲代次无效')
            }
            const expectedUrl = args.expectedUrl
            if (expectedUrl !== undefined && (typeof expectedUrl !== 'string' || expectedUrl.length === 0 || expectedUrl.length > 512)) {
              return fail('invalid-arguments', '缓冲地址无效')
            }
            await deps.acquisition?.stop(
              args.role,
              (expectedProducerId !== undefined || expectedBufferGeneration !== undefined || expectedUrl !== undefined)
                ? { expectedProducerId, expectedBufferGeneration, expectedUrl }
                : undefined,
            )
            return { ok: true, value: { ok: true } }
          }
          case 'loginStatus': {
            if (args !== undefined) return fail('invalid-arguments', '此接口不接受参数')
            if (!deps.acquisition) return fail('not-available', '账号服务不可用')
            return { ok: true, value: await deps.acquisition.loginStatus() }
          }
          case 'login':
          case 'logout': {
            if (!fields(args, ['platform']) || !isLoginPlatform(args.platform)) {
              return fail('invalid-arguments', '不支持的登录平台')
            }
            if (!deps.acquisition) return fail('not-available', '账号服务不可用')
            if (method === 'login') return { ok: true, value: await deps.acquisition.login(args.platform) }
            await deps.acquisition.logout(args.platform)
            return { ok: true, value: { ok: true } }
          }
          default: return fail('not-found', '未知本地接口')
        }
      } catch (error) {
        const detail = diagnosticDetails(error)
        if (utilTypes.isProxy(error)) return fail('internal-error', '本地服务无法完成此操作', detail)
        if (error instanceof DouyuAccountError || error instanceof DouyuTaskError) return fail(error.code, error.message, detail)
        if (error instanceof ProxyError) return fail(error.reason, classifyNetworkFailure(error).message, detail)
        // Tool errors contain only stable codes, never executable paths or child output.
        if (error instanceof Error && 'tool' in error && 'code' in error
          && ['tool-missing', 'tool-invalid-path', 'tool-not-executable'].includes(String(error.code))) {
          return fail(String(error.code), `找不到可用的 ${String(error.tool)}，请重新安装应用`, detail)
        }
        if (error instanceof Error && error.name === 'LoginError' && 'code' in error) {
          const messages: Record<string, string> = {
            'chrome-not-found': '未找到系统 Chrome、Edge 或 Firefox 浏览器，请先安装其中之一后重试',
            'login-busy': '登录操作正在进行，请先完成当前登录页面',
            'login-cancelled': '登录操作已取消',
            'login-incomplete': record(args) && args.platform === 'youtube'
              ? 'YouTube 登录未完成，原账号已保留。请在弹出的浏览器窗口完成登录后再关闭该窗口；如页面加载不出内容，请先确认系统代理或 YouTube 专用代理已生效'
              : record(args) && args.platform === 'twitch'
                ? 'Twitch 登录未完成，原账号已保留。请在弹出的浏览器窗口完成登录后再关闭该窗口；如页面加载不出内容，请先确认系统代理或 Twitch 专用代理已生效'
                : '登录未完成，原账号已保留，请重试',
            'login-failed': record(args) && args.platform === 'douyin' ? '抖音内嵌登录未完成，请在应用内重试' : '平台登录失败，请关闭登录页面后重试',
            'cookie-storage-failed': '登录信息保存失败，请重试',
            'proxy-unsupported': record(args) && args.platform === 'twitch'
              ? '当前 Twitch 自定义代理包含鉴权或不被所选登录浏览器支持，请改用无鉴权的本地 HTTP/SOCKS5 代理或换用 Chrome/Edge 后重试'
              : '当前 YouTube 自定义代理包含鉴权或不被所选登录浏览器支持，请改用无鉴权的本地 HTTP/SOCKS5 代理或换用 Chrome/Edge 后重试',
          }
          return fail(String(error.code), messages[String(error.code)] ?? '账号操作失败', detail)
        }
        if (method === 'resolve' || method === 'switchQuality') {
          return { ok: true, value: resolvedFailure(classifyNetworkFailure(error, 'resolve')) }
        }
        return fail('internal-error', '本地服务无法完成此操作', detail)
      }
    },
    dispose() {
      disposed = true
      deps.features?.dispose()
      relay.closeAll()
    },
  }
}

/** Platform requests keep the existing per-hop SSRF policy and fixed platform headers. */
export function createResolverDeps(proxy: ProxyConfig, registerMedia: (url: string) => string, fetchImpl?: typeof fetch, network?: NetworkContext) {
  let playlistAccess: MediaAccess | undefined
  const request = async (url: string, init?: RequestInit, mode: 'text' | 'binary' | 'page' = 'text') => {
    try {
      const signal = timeoutSignal(proxy.requestTimeoutMs, network?.signal)
      const { response, finalUrl } = await safeFetch(url, { ...proxy, enabled: true }, {
        method: init?.method ?? 'GET',
        headers: { accept: 'application/json, text/plain, */*', ...(init?.headers as Record<string, string> | undefined) },
        body: typeof init?.body === 'string' ? init.body : init?.body instanceof Uint8Array ? new Uint8Array(init.body) : undefined,
        signal,
        fetchImpl, network,
      })
      if (!response.ok) {
        throw new StreamFailureError(httpFailure(response.status, await httpErrorDetails(response), 'page'))
      }
      if (mode === 'binary') return await readPlatformBytes(response, signal)
      const text = await readPlatformText(response, signal)
      return mode === 'page' ? { text, finalUrl: finalUrl.href, setCookie: response.headers.getSetCookie() } : text
    } catch (error) {
      throw new StreamFailureError(classifyNetworkFailure(error))
    }
  }
  return {
    fetchJson: async (url: string, init?: RequestInit): Promise<unknown> => {
      const text = await request(url, init) as string
      try { return JSON.parse(text) as unknown } catch (error) { throw new Error('平台返回的数据格式无效', { cause: error }) }
    },
    fetchText: async (url: string, init?: RequestInit) => await request(url, init) as string,
    fetchBytes: async (url: string, init?: RequestInit) => await request(url, init, 'binary') as Uint8Array,
    fetchPage: async (url: string, init?: RequestInit) => await request(url, init, 'page') as import('./platforms/types').PlatformPage,
    fetchPlaylist: async (url: string) => {
      const signal = timeoutSignal(network?.media?.requestTimeoutMs ?? proxy.requestTimeoutMs, network?.signal)
      playlistAccess = mediaChild(mediaEntry(url))
      const { response, finalUrl } = await safeFetch(url, mediaRequestPolicy(proxy), { signal, fetchImpl, network, mediaAccess: playlistAccess })
      if (!response.ok) { await response.body?.cancel(); throw new StreamFailureError(httpFailure(response.status, undefined, 'media')) }
      return { text: await readPlatformText(response, signal), finalUrl: finalUrl.href }
    },
    mediaAccess: () => playlistAccess ? mediaChild(playlistAccess) : undefined,
    proxify: registerMedia,
  }
}

const BILIBILI_ANCHOR_API = 'https://api.live.bilibili.com/live_user/v1/Master/info'
const BILIBILI_ANCHOR_TTL_MS = 10 * 60_000
const BILIBILI_ANCHOR_CACHE_MAX = 64
const BILIBILI_ANCHOR_TIMEOUT_MS = 1_500

/** Best-effort public Bilibili anchor nickname lookup by numeric UID; never sends cookies and never fails stream startup. */
export function createBilibiliAnchorNameFetcher(
  proxy: ProxyConfig,
  fetchImpl?: typeof fetch,
): (uid: string, network?: NetworkContext) => Promise<string | null> {
  const cache = new Map<string, { name: string | null; expiresAt: number }>()
  return async (uid: string, network?: NetworkContext): Promise<string | null> => {
    if (!/^[1-9]\d{0,19}$/.test(uid) || network?.signal?.aborted) return null
    const now = Date.now()
    const hit = cache.get(uid)
    if (hit && hit.expiresAt > now) return hit.name
    try {
      const signal = timeoutSignal(Math.min(proxy.requestTimeoutMs, BILIBILI_ANCHOR_TIMEOUT_MS), network?.signal)
      const { response } = await safeFetch(`${BILIBILI_ANCHOR_API}?uid=${uid}`, { ...proxy, enabled: true }, {
        method: 'GET',
        headers: {
          accept: 'application/json, text/plain, */*',
          Referer: 'https://live.bilibili.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
        },
        signal,
        fetchImpl,
        network,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      const text = await readPlatformText(response, signal)
      const parsed = JSON.parse(text) as { code?: unknown; data?: { info?: { uname?: unknown } } }
      if (parsed?.code !== 0) return null
      const name = sanitizeStreamerName(parsed?.data?.info?.uname) ?? null
      if (cache.size >= BILIBILI_ANCHOR_CACHE_MAX) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(uid, { name, expiresAt: now + BILIBILI_ANCHOR_TTL_MS })
      return name
    } catch {
      return null
    }
  }
}
