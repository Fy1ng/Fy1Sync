import {
  FEEDBACK_GITHUB_ISSUE_BASE_URL,
  FEEDBACK_ISSUE_TEMPLATE,
  MAX_FEEDBACK_ISSUE_URL_LENGTH,
  type FeedbackAppInfo,
  type FeedbackContext,
  type FeedbackDecoderSummary,
  type FeedbackLoginSummary,
  type FeedbackNetworkSummary,
} from '../../electron/feedbackContracts'
import { sanitizeDiagnosticReport } from '../../electron/diagnosticSanitizer'
import { errorDetails, redactErrorText, type ErrorDetails } from '../core/errorDetails'
import { createFeedbackReport } from './diagnosticReport'
import type { AppSettings } from './settings'
import { resolveAutoSwitchSensitivity, type AutoSwitchSensitivitySettings } from '../sync/autoSwitchCommentary'

export interface FeedbackTrigger {
  /** Human-readable summary of the triggering problem or error. */
  summary?: string
  /** Optional raw or redacted error object; always rebuilt and scrubbed before display or export. */
  detail?: unknown
  /** Optional sanitized playback telemetry snapshot when launched from PlaybackStatsHud. */
  telemetrySummary?: string
}

export interface FeedbackIdentity {
  userDataDir?: string | null
  homeDir?: string | null
  username?: string | null
  hostname?: string | null
  userDomain?: string | null
}

export interface FeedbackRendererSettings {
  autoHighestQuality: boolean
  performanceMode: boolean
  autoSwitchCommentary: boolean
  autoSwitchBackToOfficial: boolean
  autoSwitchSensitivity?: AutoSwitchSensitivitySettings
  liveAutoDriftCatchup: boolean
  showManualAdjustControls: boolean
  largeStepSeconds: number
  smallStepSeconds: number
  seekThresholdSeconds: number
  shortcutsEnabled: boolean
  danmakuEnabled: boolean
  danmakuOverCamera: boolean
  danmakuHoverPause: boolean
  cameraUpscale: AppSettings['cameraUpscale']
}

export interface FormatFeedbackReportInput {
  context: FeedbackContext
  playback: unknown
  settings?: Partial<FeedbackRendererSettings> | null
  includeLog: boolean
  locale?: string | null
  trigger?: FeedbackTrigger | null
}

export interface GitHubFeedbackUrlResult {
  url: string
  truncated: boolean
  truncationKind: 'none' | 'log-tail' | 'summary'
}

const LOG_HEADING = '## 最近日志'
const DIAGNOSTICS_HEADING = '## 诊断摘要'
const LOG_FENCE = '````'
const MAX_VERSION_PARAM = 64
const MAX_OS_PARAM = 96

const PLATFORM_NAMES: Record<FeedbackAppInfo['platform'], string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
  unknown: 'Unknown OS',
}

const TOOL_SOURCE_LABEL: Record<string, string> = {
  bundled: '内置',
  managed: '在线更新',
  external: '自定义',
  PATH: '系统 PATH',
  none: '未配置',
  unknown: '未知',
}

const ROLE_LABEL: Record<string, string> = {
  official: '画面',
  commentary: '解说',
  extra: '附加流',
}

const OPERATION_LABEL: Record<string, string> = {
  open: '打开',
  reconnect: '重连',
  'hls-recovery': '恢复',
}

const DOMESTIC_ROUTING_LABEL: Record<FeedbackNetworkSummary['domesticRouting'], string> = {
  direct: '国内直连',
  system: '跟随系统代理',
  unknown: '未知',
}

const MEDIA_ROUTING_LABEL: Record<FeedbackNetworkSummary['mediaRouting'], string> = {
  platform: '按平台连接',
  system: '全部使用系统代理',
  direct: '全部直连',
  custom: '自定义代理',
  unknown: '未知',
}

const SYSTEM_PROXY_LABEL: Record<FeedbackNetworkSummary['systemProxyType'], string> = {
  direct: '未设置（直连）',
  HTTP: 'HTTP 代理',
  SOCKS: 'SOCKS 代理',
  PAC: 'PAC 自动脚本',
  unknown: '未知',
}

const HW_REASON_LABEL: Record<string, string> = {
  'gpu-crash': 'GPU 异常保护',
  'renderer-crash': '渲染异常保护',
  'unclean-boot': '异常退出保护',
  'manual-safe-restart': '手动安全重启',
  persisted: '已持久启用安全模式',
  'command-line': '命令行参数禁用',
}

const CAMERA_UPSCALE_LABEL: Record<string, string> = {
  off: '关',
  performance: '流畅',
  quality: '清晰',
}

const AUTO_SWITCH_SENSITIVITY_LABEL: Record<AutoSwitchSensitivitySettings['preset'], string> = {
  conservative: '保守',
  balanced: '标准',
  sensitive: '灵敏',
  custom: '自定义',
}

function formatAutoSwitchSensitivity(raw: AutoSwitchSensitivitySettings | undefined): string {
  if (!raw) return ''
  const resolved = resolveAutoSwitchSensitivity(raw)
  const label = AUTO_SWITCH_SENSITIVITY_LABEL[resolved.preset]
  if (resolved.preset === 'custom') {
    return `，灵敏度 ${label}(差异${resolved.visual}%/切出${resolved.divergeSeconds}s/切回${resolved.recoverSeconds}s)`
  }
  return `，灵敏度 ${label}`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isWordBoundarySafe(token: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(token)
}

function replaceIdentityToken(text: string, rawToken: string | null | undefined, replacement: string, minLength: number): string {
  if (!rawToken) return text
  const token = rawToken.trim()
  if (token.length < minLength) return text
  const escaped = escapeRegExp(token)
  const pattern = isWordBoundarySafe(token)
    ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
    : new RegExp(escaped, 'gi')
  return text.replace(pattern, replacement)
}

function replacePathToken(text: string, rawPath: string | null | undefined, replacement: string): string {
  if (!rawPath) return text
  const normalized = rawPath.trim().replace(/[\\/]+$/, '')
  if (normalized.length < 3) return text
  const slashVariant = normalized.replace(/\\/g, '/')
  const backslashVariant = normalized.replace(/\//g, '\\')
  const jsonEscapedBackslash = backslashVariant.replace(/\\/g, '\\\\')
  let result = text
  for (const variant of new Set([jsonEscapedBackslash, backslashVariant, slashVariant])) {
    if (variant.length < 3) continue
    result = result.replace(new RegExp(escapeRegExp(variant), 'gi'), replacement)
  }
  return result
}

/**
 * Aggressive feedback-export scrubber: strips all URLs (including IPv6 hosts and stream keys),
 * arbitrary absolute Windows/UNC/POSIX paths, emails, IPs, credentials, stack frames, and OS identity tokens.
 */
export function scrubFeedbackText(value: string, identity: FeedbackIdentity = {}): string {
  let text = redactErrorText(value)
  text = replacePathToken(text, identity.userDataDir, '[app-data]')
  text = replacePathToken(text, identity.homeDir, '[user]')
  text = text
    // Remove every URL completely (including bracketed IPv6 hosts, never keeping host/port/stream pathname).
    .replace(/\b(?:https?|wss?|rtmps?|socks(?:4a?|5h?)?|file|ftp):\/\/(?:\[[0-9A-Fa-f:.]+\]|[^\s<>"'`)\]}]+)[^\s<>"'`)\]}]*/gi, '[url]')
    // Remove protocol-relative URLs (including IPv6).
    .replace(/(^|[\s([{"'`])\/\/(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?(?:\/[^\s<>"'`)\]}]*)?/g, '$1[url]')
    // Remove additional secret key/value pairs (e.g. access_key, secret_key, client_secret, refresh_token).
    .replace(/(["']?(?:access|secret|private|client|refresh|api)[_-]?(?:key|secret|token|id)["']?\s*[:=]\s*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi, '$1[redacted]')
    // Strip JS/Node stack trace frames before path scrubbing so symbol + file frames do not survive.
    .replace(/\s+at\s+(?:async\s+)?(?:[^\r\n()]{1,120}\s+\([^\r\n)]+\)|(?:file:\/\/|[A-Za-z]:[\\/]|\/)[^\r\n]+)/g, ' [stack-omitted]')
    // Remove UNC paths (both raw \\host\share and JSON-escaped \\\\host\\share).
    .replace(/(?:\\{4}|\\{2})[^\s\\/"'`<>|*?,;:()[\]{}]+(?:\\{2}|\\)[^\s"'`<>|*?\]}]+/g, '[unc-path]')
    // Remove Windows drive paths (both raw C:\... and JSON-escaped C:\\... and C:/...).
    .replace(/\b[A-Za-z]:(?:\\{2}|\\|\/)[^\r\n"'`<>|*?\]}]+/g, '[path]')
    // Remove trailing path segments left after prior [user]/[app-data] prefix redaction (e.g. [user]\Private Project\file.json).
    .replace(/\[(?:user|app-data)\](?:\\{1,2}|\/)[^\r\n"'`<>|*?\]}]+/gi, '[path]')
    // Remove multi-segment POSIX absolute paths (any root including non-ASCII segments like /项目/private/file.txt).
    .replace(/(^|[\s([{"'`:=])\/[^\s"'`<>|*?)\]}/]+(?:\/[^\s"'`<>|*?)\]}/]+)+/g, '$1[path]')
    // Remove email addresses.
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    // Remove non-loopback IPv4 literals.
    .replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, ip => (ip === '127.0.0.1' ? ip : '[ip]'))
  text = replaceIdentityToken(text, identity.username, '[user]', 3)
  text = replaceIdentityToken(text, identity.hostname, '[host]', 3)
  text = replaceIdentityToken(text, identity.userDomain, '[domain]', 4)
  return text
}

/** Extract only safe non-identifying preference flags for the feedback summary. */
export function pickSafeRendererSettings(settings: AppSettings): FeedbackRendererSettings {
  return {
    autoHighestQuality: settings.autoHighestQuality,
    performanceMode: settings.performanceMode,
    autoSwitchCommentary: settings.autoSwitchCommentary,
    autoSwitchBackToOfficial: settings.autoSwitchBackToOfficial,
    autoSwitchSensitivity: { ...settings.autoSwitchSensitivity },
    liveAutoDriftCatchup: settings.liveAutoDriftCatchup,
    showManualAdjustControls: settings.showManualAdjustControls,
    largeStepSeconds: settings.largeStepSeconds,
    smallStepSeconds: settings.smallStepSeconds,
    seekThresholdSeconds: settings.seekThresholdSeconds,
    shortcutsEnabled: settings.shortcutsEnabled,
    danmakuEnabled: settings.danmaku.enabled,
    danmakuOverCamera: settings.danmaku.danmakuOverCamera,
    danmakuHoverPause: settings.danmaku.hoverPause,
    cameraUpscale: settings.cameraUpscale,
  }
}

function cleanSingleLine(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || !value) return ''
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLength)
}

export function formatFeedbackPlatformOs(app: FeedbackAppInfo): string {
  const name = PLATFORM_NAMES[app.platform] ?? 'Unknown OS'
  const release = cleanSingleLine(app.osRelease, 48)
  const arch = app.arch !== 'unknown' ? ` (${app.arch})` : ''
  return `${name}${release ? ` ${release}` : ''}${arch}`.trim()
}

export function formatFeedbackVersion(app: FeedbackAppInfo): string {
  const version = cleanSingleLine(app.version, 48) || '未知'
  return `${version}${app.packaged ? '' : ' (dev)'}`
}

function onOff(value: boolean | null | undefined): string {
  if (value === true) return '开'
  if (value === false) return '关'
  return '未知'
}

function formatLoginLine(login: FeedbackLoginSummary): string {
  const entries: [string, boolean | null][] = [
    ['斗鱼', login.douyu],
    ['哔哩哔哩', login.bilibili],
    ['虎牙', login.huya],
    ['抖音', login.douyin],
    ['YouTube', login.youtube],
    ['Twitch', login.twitch],
  ]
  const signedIn = entries.filter(([, state]) => state === true).map(([name]) => name)
  const unknown = entries.every(([, state]) => state === null)
  if (unknown) return '状态未知'
  return signedIn.length > 0 ? `已登录 ${signedIn.join(' / ')}` : '均未登录'
}

function formatDecoderLine(decoder: FeedbackDecoderSummary): string {
  const mode = decoder.mode === 'software' ? '软件解码' : decoder.mode === 'auto' ? '硬件解码' : '未知'
  const parts = [mode]
  if (decoder.directComposition !== null) {
    parts.push(`防全屏闪烁兼容 ${decoder.directComposition === 'disabled' ? '开' : '关'}`)
  }
  if (decoder.hardwareAccelerationDisabled) {
    const reason = decoder.hardwareAccelerationReason ? HW_REASON_LABEL[decoder.hardwareAccelerationReason] ?? decoder.hardwareAccelerationReason : '已触发'
    parts.push(`硬解安全模式: ${reason}`)
  }
  return parts.join(' / ')
}

function formatNetworkLine(network: FeedbackNetworkSummary): string {
  const parts = [
    DOMESTIC_ROUTING_LABEL[network.domesticRouting] ?? '未知',
    `取流: ${MEDIA_ROUTING_LABEL[network.mediaRouting] ?? '未知'}`,
    `系统代理: ${SYSTEM_PROXY_LABEL[network.systemProxyType] ?? '未知'}`,
  ]
  if (network.hasCustomProxy) parts.push('已配置自定义代理')
  if (network.hasPlatformProxy) parts.push('已配置平台专用代理')
  return parts.join(' / ')
}

function neutralizeFences(text: string): string {
  return text.replace(/`{3,}/g, match => match.split('').join(' '))
}

const SAFE_TRIGGER_DETAIL_KEYS = ['name', 'code', 'reason', 'errno', 'syscall', 'status', 'statusCode', 'stage', 'kind', 'message'] as const

function extractSafeTriggerFields(raw: unknown): Record<string, string | number | boolean> | null {
  if (raw === null || raw === undefined) return null
  const fields: ErrorDetails = errorDetails(raw)
  const out: Record<string, string | number | boolean> = {}
  const collect = (source: ErrorDetails, prefix: string, depth: number): void => {
    for (const key of SAFE_TRIGGER_DETAIL_KEYS) {
      const value = source[key]
      const targetKey = prefix ? `${prefix}.${key}` : key
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        if (!(targetKey in out)) out[targetKey] = value
      } else if (typeof value === 'string') {
        const cleaned = cleanSingleLine(scrubFeedbackText(value), 200)
        if (cleaned && !(targetKey in out)) out[targetKey] = cleaned
      }
    }
    if (depth >= 2) return
    for (const childKey of ['detail', 'cause'] as const) {
      const nested = source[childKey]
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        collect(nested, prefix ? `${prefix}.${childKey}` : childKey, depth + 1)
      }
    }
  }
  collect(fields, '', 0)
  return Object.keys(out).length > 0 ? out : null
}

/** Build a standalone scrubbed report for the ErrorBoundary crash screen when Settings cannot mount. */
export function formatCrashFallbackReport(error: unknown, platform?: string, locale?: string): string {
  const safeFields = extractSafeTriggerFields(error)
  const lines: string[] = [
    '## 环境',
    '',
    `- 触发场景: 渲染界面异常崩溃（ErrorBoundary）`,
    `- 平台: ${cleanSingleLine(platform, 32) || 'unknown'}`,
  ]
  const cleanLocale = cleanSingleLine(locale, 32)
  if (cleanLocale) lines.push(`- 语言: ${cleanLocale}`)
  lines.push('', '## 触发报错', '')
  if (safeFields) {
    for (const [key, value] of Object.entries(safeFields)) {
      lines.push(`- ${key}: ${String(value)}`)
    }
  } else {
    lines.push('- 未能提取结构化报错信息')
  }
  return lines.join('\n') + '\n'
}

/**
 * Render a deterministic, privacy-safe Markdown report shared across preview, clipboard,
 * saved text file, and GitHub issue prefill.
 */
export function formatFeedbackReport(input: FormatFeedbackReportInput): string {
  const { context, includeLog } = input
  const sanitizedAcquisition = context.acquisition ? sanitizeDiagnosticReport(context.acquisition) : null
  const combined = createFeedbackReport(sanitizedAcquisition ?? {}, input.playback)
  const app = context.app
  const locale = cleanSingleLine(input.locale ?? '', 32)

  const lines: string[] = [
    '## 环境',
    '',
    `- Fy1Sync: ${cleanSingleLine(app.version, 48) || '未知'}（${app.packaged ? '正式打包' : '开发模式'}）`,
    `- 系统: ${formatFeedbackPlatformOs(app)}`,
    `- 运行时: Electron ${cleanSingleLine(app.electron, 32) || '未知'} / Node ${cleanSingleLine(app.node, 32) || '未知'}`,
  ]
  if (locale) lines.push(`- 语言: ${locale}`)

  if (input.trigger) {
    const cleanSummary = cleanSingleLine(
      typeof input.trigger.summary === 'string' ? scrubFeedbackText(input.trigger.summary) : '',
      200,
    )
    const safeFields = extractSafeTriggerFields(input.trigger.detail)
    if (cleanSummary || safeFields) {
      lines.push('', '## 触发报错', '')
      if (cleanSummary) lines.push(`- 提示: ${cleanSummary}`)
      if (safeFields) {
        for (const [key, value] of Object.entries(safeFields)) {
          if (key === 'message' && value === cleanSummary) continue
          lines.push(`- ${key}: ${String(value)}`)
        }
      }
    }
    if (typeof input.trigger.telemetrySummary === 'string' && input.trigger.telemetrySummary.trim()) {
      const cleanTelemetry = neutralizeFences(
        sliceCodePointSafe(scrubFeedbackText(input.trigger.telemetrySummary).trim(), 1200),
      )
      if (cleanTelemetry) {
        lines.push('', '## 实时播放统计', '', `${LOG_FENCE}text`, cleanTelemetry, LOG_FENCE)
      }
    }
  }

  lines.push('', '## 工具与登录态', '')
  if (sanitizedAcquisition) {
    for (const item of sanitizedAcquisition.tools.items) {
      const state = item.available
        ? `${item.version ?? '可用'}（${TOOL_SOURCE_LABEL[item.source] ?? item.source}）`
        : '不可用'
      lines.push(`- ${item.name}: ${state}`)
    }
    const provider = sanitizedAcquisition.tools.provider
    const providerState = provider.available === true
      ? `${provider.version ?? '可用'}（${TOOL_SOURCE_LABEL[provider.source] ?? provider.source}）`
      : provider.available === false ? '不可用' : '未知'
    lines.push(`- bgutil-ytdlp-pot-provider: ${providerState}`)
  } else {
    lines.push('- 取流工具: 状态暂不可用')
  }
  lines.push(`- 账号登录: ${formatLoginLine(context.login)}`)

  lines.push('', '## 关键设置', '')
  lines.push(`- 解码: ${formatDecoderLine(context.decoder)}`)
  lines.push(`- 网络: ${formatNetworkLine(context.network)}`)
  if (input.settings) {
    const s = input.settings
    lines.push(`- 画质与性能: 自动最高画质 ${onOff(s.autoHighestQuality)} / 极端流畅模式 ${onOff(s.performanceMode)} / 摄像头超分 ${CAMERA_UPSCALE_LABEL[s.cameraUpscale ?? 'off'] ?? '关'}`)
    const stepText = typeof s.largeStepSeconds === 'number' && typeof s.smallStepSeconds === 'number'
      ? `${s.largeStepSeconds}s / Shift ${s.smallStepSeconds}s` : '未知'
    const thresholdText = typeof s.seekThresholdSeconds === 'number' ? `${s.seekThresholdSeconds}s` : '未知'
    const sensitivityText = formatAutoSwitchSensitivity(s.autoSwitchSensitivity)
    lines.push(`- 对齐与控制: 画面不一致切解说 ${onOff(s.autoSwitchCommentary)}（自动切回 ${onOff(s.autoSwitchBackToOfficial)}${sensitivityText}） / 防漂移 ${onOff(s.liveAutoDriftCatchup)} / 步长 ${stepText} / 跳转门槛 ${thresholdText} / 快捷键 ${onOff(s.shortcutsEnabled)}`)
    lines.push(`- 弹幕: ${onOff(s.danmakuEnabled)} / 浮于摄像头上方 ${onOff(s.danmakuOverCamera)} / 悬停暂停 ${onOff(s.danmakuHoverPause)}`)
  }

  lines.push('', DIAGNOSTICS_HEADING, '')
  for (const roleKey of ['official', 'commentary'] as const) {
    const role = combined.playback[roleKey]
    const label = ROLE_LABEL[roleKey]
    const parts = [`采样 ${role.sampleCount} 次`]
    if (role.latest) {
      if (role.latest.bufferAhead !== null) parts.push(`缓冲 ${role.latest.bufferAhead.toFixed(1)}s`)
      if (role.latest.localBuffer) parts.push(`本地切片 ${role.latest.localBuffer.state} (${role.latest.localBuffer.seconds?.toFixed(1) ?? '-'}s)`)
    }
    if (role.lastStall) {
      const sec = role.lastStall.durationMs !== null ? `${(role.lastStall.durationMs / 1000).toFixed(1)}s` : '-'
      parts.push(`最近卡顿 ${sec} (${role.lastStall.category}${role.lastStall.ongoing ? ', 尚未恢复' : ''})`)
    } else {
      parts.push('无卡顿记录')
    }
    lines.push(`- 播放（${label}）: ${parts.join('，')}`)
  }

  const attempts = sanitizedAcquisition?.attempts ?? []
  if (attempts.length === 0) {
    lines.push('- 取流记录: 暂无')
  } else {
    lines.push(`- 取流记录（共 ${attempts.length} 次${sanitizedAcquisition && sanitizedAcquisition.droppedAttempts > 0 ? `，已丢弃更早 ${sanitizedAcquisition.droppedAttempts} 次` : ''}）:`)
    for (const attempt of attempts) {
      const summaryEvents = attempt.events.map(event => {
        const flags: string[] = []
        if (event.code) flags.push(event.code)
        if (event.route) flags.push(`route=${event.route}`)
        if (event.routeReason) flags.push(event.routeReason)
        if (event.client) flags.push(`client=${event.client}`)
        if (event.stopReason) flags.push(`stop=${event.stopReason}`)
        if (event.warnings && event.warnings.length > 0) flags.push(`warn=${event.warnings.join('+')}`)
        const detail = flags.length > 0 ? `(${flags.join(', ')})` : ''
        return `${event.stage}:${event.status}${detail}`
      })
      const compactEvents = summaryEvents.length > 10
        ? [...summaryEvents.slice(0, 3), `…(+${summaryEvents.length - 8})`, ...summaryEvents.slice(-5)]
        : summaryEvents
      lines.push(`  - #${attempt.id} [${ROLE_LABEL[attempt.role] ?? attempt.role}/${OPERATION_LABEL[attempt.operation] ?? attempt.operation}] ${attempt.status}: ${compactEvents.join(' -> ')}`)
    }
  }

  if (includeLog) {
    lines.push('', LOG_HEADING, '')
    if (!context.log.available || !context.log.text.trim()) {
      lines.push('（当前暂无本地启动或异常日志）')
    } else {
      const safeLog = neutralizeFences(context.log.text.trimEnd())
      lines.push(`${LOG_FENCE}text`)
      if (context.log.truncated) lines.push('…（仅保留最近日志尾部）')
      lines.push(safeLog)
      lines.push(LOG_FENCE)
    }
  }

  return lines.join('\n') + '\n'
}

/** Replace lone UTF-16 surrogates with U+FFFD so encodeURIComponent never throws URIError. */
export function sanitizeWellFormedUtf16(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!
        i += 1
      } else {
        out += '\uFFFD'
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD'
    } else {
      out += value[i]!
    }
  }
  return out
}

/** Strict RFC 3986 query value encoding matching GitHub's accepted URL characters. */
function encodeQueryValue(value: string): string {
  return encodeURIComponent(sanitizeWellFormedUtf16(value)).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

export function sliceCodePointSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return sanitizeWellFormedUtf16(text)
  if (maxUnits <= 0) return ''
  let end = maxUnits
  const last = text.charCodeAt(end - 1)
  // Avoid cutting between a UTF-16 high surrogate and low surrogate.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return sanitizeWellFormedUtf16(text.slice(0, end))
}

/**
 * Construct a GitHub new-issue URL for Fy1Sync's bug_report.yml form while mathematically
 * guaranteeing `url.length <= maxUrlLength` via progressive trimming:
 * 1) full report -> 2) trim oldest log lines -> 3) drop log body -> 4) trim oldest attempts -> 5) hard floor slice.
 */
export function buildGitHubFeedbackUrl(options: {
  report: string
  version?: string
  os?: string
  maxUrlLength?: number
}): GitHubFeedbackUrlResult {
  const maxUrl = Math.max(512, options.maxUrlLength ?? MAX_FEEDBACK_ISSUE_URL_LENGTH)
  const version = cleanSingleLine(options.version, MAX_VERSION_PARAM)
  const os = cleanSingleLine(options.os, MAX_OS_PARAM)
  const prefixParts = [`template=${encodeQueryValue(FEEDBACK_ISSUE_TEMPLATE)}`]
  if (version) prefixParts.push(`version=${encodeQueryValue(version)}`)
  if (os) prefixParts.push(`os=${encodeQueryValue(os)}`)
  const prefix = `${FEEDBACK_GITHUB_ISSUE_BASE_URL}?${prefixParts.join('&')}&diagnostics=`
  const makeUrl = (diagnostics: string): string => `${prefix}${encodeQueryValue(diagnostics)}`

  const fullReport = options.report.trimEnd()
  const fullUrl = makeUrl(fullReport)
  if (fullUrl.length <= maxUrl) {
    return { url: fullUrl, truncated: false, truncationKind: 'none' }
  }

  // Tier 2: trim oldest lines inside `## 最近日志` fence, keeping newest lines.
  const lines = fullReport.split('\n')
  const logHeadingIndex = lines.indexOf(LOG_HEADING)
  if (logHeadingIndex !== -1) {
    const fenceStart = lines.findIndex((line, index) => index > logHeadingIndex && line.startsWith('```'))
    const fenceEnd = fenceStart !== -1
      ? lines.findIndex((line, index) => index > fenceStart && line === lines[fenceStart]!.replace(/[a-z]+$/i, ''))
      : -1
    if (fenceStart !== -1 && fenceEnd > fenceStart + 1) {
      const logLines = lines.slice(fenceStart + 1, fenceEnd)
      const head = lines.slice(0, fenceStart + 1)
      const tail = lines.slice(fenceEnd)
      let low = 0
      let high = logLines.length
      let bestUrl: string | null = null
      while (low <= high) {
        const keep = Math.floor((low + high) / 2)
        if (keep === 0) {
          low = 1
          continue
        }
        const candidateText = [
          ...head,
          ...(keep < logLines.length ? ['…（更早日志已省略，完整内容请粘贴补充）'] : []),
          ...logLines.slice(logLines.length - keep),
          ...tail,
        ].join('\n')
        const candidateUrl = makeUrl(candidateText)
        if (candidateUrl.length <= maxUrl) {
          bestUrl = candidateUrl
          low = keep + 1
        } else {
          high = keep - 1
        }
      }
      if (bestUrl) return { url: bestUrl, truncated: true, truncationKind: 'log-tail' }
    }

    // Tier 2b: omit log section body altogether while keeping environment, settings and diagnostics.
    const withoutLog = [
      ...lines.slice(0, logHeadingIndex),
      LOG_HEADING,
      '',
      '（日志较长未放入链接，请粘贴剪贴板或本地文件中的完整内容）',
    ].join('\n')
    const withoutLogUrl = makeUrl(withoutLog)
    if (withoutLogUrl.length <= maxUrl) {
      return { url: withoutLogUrl, truncated: true, truncationKind: 'summary' }
    }
  }

  // Tier 3: trim oldest acquisition attempt lines under `## 诊断摘要`, keeping newest attempts.
  const baseLines = logHeadingIndex !== -1 ? lines.slice(0, logHeadingIndex) : lines
  const diagIndex = baseLines.indexOf(DIAGNOSTICS_HEADING)
  if (diagIndex !== -1) {
    const attemptIndices: number[] = []
    for (let i = diagIndex + 1; i < baseLines.length; i++) {
      if (baseLines[i]!.startsWith('  - #')) attemptIndices.push(i)
    }
    if (attemptIndices.length > 0) {
      const firstAttempt = attemptIndices[0]!
      const lastAttempt = attemptIndices[attemptIndices.length - 1]!
      const beforeAttempts = baseLines.slice(0, firstAttempt)
      const attemptLines = baseLines.slice(firstAttempt, lastAttempt + 1)
      const afterAttempts = baseLines.slice(lastAttempt + 1)
      const note = logHeadingIndex !== -1
        ? ['', LOG_HEADING, '', '（报告较长未全部放入链接，请粘贴完整内容）']
        : []
      let low = 0
      let high = attemptLines.length
      let bestUrl: string | null = null
      while (low <= high) {
        const keep = Math.floor((low + high) / 2)
        const keptAttempts = keep === 0
          ? ['  - …（取流记录较长已省略，请粘贴完整报告）']
          : [
              ...(keep < attemptLines.length ? ['  - …（更早取流记录已省略）'] : []),
              ...attemptLines.slice(attemptLines.length - keep),
            ]
        const candidateText = [...beforeAttempts, ...keptAttempts, ...afterAttempts, ...note].join('\n')
        const candidateUrl = makeUrl(candidateText)
        if (candidateUrl.length <= maxUrl) {
          bestUrl = candidateUrl
          low = keep + 1
        } else {
          high = keep - 1
        }
      }
      if (bestUrl) return { url: bestUrl, truncated: true, truncationKind: 'summary' }
    }
  }

  // Tier 4: hard-floor binary search guaranteeing `url.length <= maxUrl` for any input.
  const suffix = '\n\n…（报告较长已截断，请粘贴完整内容）'
  if (makeUrl(suffix.trimStart()).length > maxUrl) {
    // Even suffix doesn't fit (extremely tight custom maxUrl); clip raw prefix cleanly.
    const emptyUrl = makeUrl('')
    return { url: emptyUrl.slice(0, maxUrl), truncated: true, truncationKind: 'summary' }
  }
  const sourceText = baseLines.join('\n').trimEnd()
  let low = 0
  let high = sourceText.length
  let best = makeUrl(suffix.trimStart())
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = makeUrl(sliceCodePointSafe(sourceText, mid) + suffix)
    if (candidate.length <= maxUrl) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return { url: best, truncated: true, truncationKind: 'summary' }
}
