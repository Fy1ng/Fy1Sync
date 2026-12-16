/** One explicit plain-text Huya danmaku send. Credentials and raw upstream bodies never leave main. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { parse } from 'parse5'
import type { ProxyConfig } from '../config'
import { diagnosticDetails } from '../errorDetails'
import { streamFailureForCode } from '../networkFailure'
import { networkContext, routeCandidates, type NetworkContext } from '../networkPolicy'
import { readPlatformText } from '../platformResponse'
import { safeFetch, type Resolver } from '../safeFetch'
import { abortable, cancelBody, readPayload } from '../douyu/actionHttp'
import { createNetworkSocket } from '../danmaku/networkSocket'
import type { WebSocketLike } from '../danmaku/types'
import {
  distinctHuyaNickname,
  fetchHuyaPublicProfile,
  HUYA_PUBLIC_PROFILE_TIMEOUT_MS,
  normalizeHuyaLoginName,
} from '../../electron/browserImportIdentity'
import type { HuyaSendCredentialSnapshot } from '../../electron/cookies'
import { loginIdentityUrl, parseLoginIdentity } from '../../electron/loginIdentity'
import {
  HUYA_DEFAULT_COLOR,
  HUYA_SEND_COOLDOWN_MS,
  huyaMessageColor,
  huyaMessageRoom,
  huyaMessageText,
  type HuyaMessageInput,
  type HuyaMessageOutcome,
  type HuyaSendState,
} from '../../src/core/huyaMessage'
import {
  HUYA_NORMAL_COLOR_DEFINITIONS,
  buildDefaultDanmakuColorPalette,
  isValidRgb24Color,
  rgbIntToHex,
  type DanmakuColorOption,
  type DanmakuColorPalette,
} from '../../src/core/danmakuColor'
import {
  decodeHuyaSendFrame,
  encodeHuyaGetBadgeItemRequest,
  encodeHuyaGetFansSignRequest,
  encodeHuyaQueryBadgeInfoListRequest,
  encodeHuyaSendMessageRequest,
  encodeHuyaVerifyCookieRequest,
  HUYA_WS_URL,
  MAX_HUYA_COOKIE_BYTES,
  MAX_HUYA_SEND_FRAME,
  type HuyaBadgeInfo,
  type HuyaSendFrame,
} from './messageProtocol'

const ORIGIN = 'https://www.huya.com'
const SEND_COOKIE_URL = 'https://cdnws.api.huya.com/'
const MATCH_MEDAL_CONFIG_URL = 'https://match.huya.com/match/teambadge/queryTeamMedalConfig'
const MATCH_USER_MEDAL_LIST_URL = 'https://match.huya.com/match/teambadge/queryUserTeamMedalList'
const COLOR_PALETTE_CACHE_MS = 120_000
const MAX_COLOR_PALETTES = 64
const CHECK_LOGIN_URL = loginIdentityUrl('huya')
const CHECK_NICK_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaOutside&do=checkUserNick'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const TIMEOUT_MS = 15_000
const WS_TIMEOUT_MS = 8_000
const WS_MAX_FRAGMENTS = 64
const RATE_LIMIT_COOLDOWN_MS = 15_000
const STATE_CACHE_MS = 120_000
const STATE_FAILURE_CACHE_MS = 2_500
const VERIFIED_IDENTITY_MAX_MS = 10 * 60_000
const LAST_AUTHENTICATED_GRACE_MS = 10 * 60_000
const NICKNAME_LOOKUP_TIMEOUT_MS = HUYA_PUBLIC_PROFILE_TIMEOUT_MS
const MAX_PAGE_LENGTH = 2 * 1_048_576
const MAX_ROOM_JSON_LENGTH = 65_536
const MAX_STREAM_LENGTH = 1_048_576
const MAX_JSON_DEPTH = 32
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'

export function normalizeHuyaBareRoom(room: unknown): string | null {
  if (typeof room !== 'string') return null
  const match = /^(?:huya:)?([1-9]\d{0,15})$/.exec(room)
  return match ? match[1]! : null
}

export function sanitizeHuyaMessageId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return undefined
  if (/[\x00-\x1f\x7f\ufeff]/.test(value) || value !== value.trim()) return undefined
  return value
}

export interface HuyaVerifiedIdentity {
  readonly uid: string
  readonly accountEpoch: number
  readonly deriveEchoKey: (room: string, rawMessageId: unknown) => string | undefined
}

/** Only domain-shared Huya UDB/WS cookies may be serialized into cdnws.api.huya.com frames. */
const HUYA_WS_COOKIE_ALLOWLIST = new Set([
  'udb_uid',
  'udb_biztoken',
  'udb_passdata',
  'udb_oar',
  'udb_n',
  'yyuid',
  'username',
  'hy_uid',
  'guid',
  '__yamid_tt1',
  '__yamid_new',
])

const JS_SCRIPT_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'module',
])

const TARGET_IDENTIFIERS = new Set(['TT_ROOM_DATA', 'TT_PROFILE_INFO', 'hyPlayerConfig'])
const DECL_KEYWORDS = new Set(['var', 'let', 'const'])
const GLOBAL_OBJECTS = new Set(['window', 'globalThis', 'self'])
const REGEX_PREFIX_KEYWORDS = new Set([
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
])
const NON_STATEMENT_END_KEYWORDS = new Set([
  'await',
  'case',
  'catch',
  'class',
  'const',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'of',
  'switch',
  'throw',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
])
const RESTRICTED_LINE_BREAK_KEYWORDS = new Set(['break', 'continue', 'debugger'])
const MAX_JS_CONTEXT_DEPTH = 256

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const record = (value: unknown): Record<string, unknown> =>
  isPlainObject(value) ? value : {}

const validUid = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= MAX_INT64

function positiveInt64(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= MAX_INT64 ? parsed : null
}

function isAbsentOrZeroId(value: unknown): boolean {
  return value === undefined || value === null || value === '' || value === 0 || value === '0'
}

const ALLOWED_FAILURE_CODES = new Set([
  'aborted',
  'timeout',
  'connection-timeout',
  'dns-failed',
  'connection-refused',
  'connection-reset',
  'tls-certificate',
  'tls-failed',
  'proxy-unreachable',
  'proxy-rejected',
  'huya-state-error',
  'huya-send-error',
  'huya-invalid-credentials',
  'huya-ambiguous-credentials',
  'huya-invalid-payload',
  'huya-unexpected-destination',
  'huya-identity-http-error',
  'huya-room-http-error',
  'huya-room-invalid',
  'huya-room-locked',
  'huya-send-channel-unavailable',
  'huya-account-changed',
  'huya-send-context-changed',
  'huya-send-cookie-unavailable',
  'huya-cookie-too-large',
  'huya-send-timeout',
  'huya-send-aborted',
  'huya-invalid-frame',
  'huya-ws-error',
  'huya-ws-closed',
])

const TRANSIENT_STREAM_CODES = new Set(['connection-timeout', 'dns-failed', 'connection-refused'])

interface ClassifiedHuyaFailure {
  detail: Record<string, unknown>
  transientForStateFallback: boolean
}

/**
 * Extract allowlisted diagnostic codes with explicit priority:
 * caller abort, ProxyError/StreamFailureError, TLS/cert, narrow transient transport codes,
 * allowlisted huya-* codes, and context-separated fallback (`huya-state-error` vs `huya-send-error`).
 */
function classifyHuyaFailure(value: unknown, context: 'state' | 'send'): ClassifiedHuyaFailure {
  const fallbackCode = context === 'state' ? 'huya-state-error' : 'huya-send-error'
  if (!value || typeof value !== 'object') return { detail: { code: fallbackCode }, transientForStateFallback: false }

  const chain: Record<string, unknown>[] = []
  let cursor: unknown = value
  for (let depth = 0; cursor && typeof cursor === 'object' && depth < 8; depth++) {
    const item = cursor as Record<string, unknown>
    chain.push(item)
    cursor = item.cause
  }

  const root = chain[0]!
  const extra: Record<string, unknown> = {}
  if (typeof root.status === 'number' && Number.isSafeInteger(root.status) && root.status >= 100 && root.status <= 599) {
    extra.status = root.status
  }
  if (typeof root.phase === 'string' && ['connecting', 'verifying', 'sending'].includes(root.phase)) {
    extra.phase = root.phase
  }

  // 1) Caller abort or context invalidation is never a transient network fallback.
  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    if (code === 'aborted' || code === 'huya-send-aborted' || code === 'huya-account-changed' || code === 'huya-send-context-changed') {
      return { detail: { ...extra, code }, transientForStateFallback: false }
    }
    if ((item instanceof DOMException || item.name === 'AbortError') && item.name === 'AbortError') {
      return { detail: { ...extra, code: 'aborted' }, transientForStateFallback: false }
    }
  }

  // 2) Explicit ProxyError / StreamFailureError carry structured refusal & transport causes.
  for (const item of chain) {
    if (item.name === 'StreamFailureError' && item.failure && typeof item.failure === 'object') {
      const failure = item.failure as { code?: unknown; status?: unknown }
      const fCode = typeof failure.code === 'string' ? failure.code : ''
      const fStatus = typeof failure.status === 'number' && Number.isSafeInteger(failure.status) && failure.status >= 100 && failure.status <= 599
        ? failure.status
        : undefined
      const detail: Record<string, unknown> = {
        ...extra,
        ...(fStatus !== undefined ? { status: fStatus } : {}),
        code: ALLOWED_FAILURE_CODES.has(fCode) ? fCode : (fCode || fallbackCode),
      }
      const transient = TRANSIENT_STREAM_CODES.has(fCode)
        || (fCode === 'http-failed' && fStatus !== undefined && (fStatus === 429 || fStatus >= 500))
      return { detail, transientForStateFallback: transient }
    }
    if (item.name === 'ProxyError') {
      const mapped = streamFailureForCode(item.reason)
      return {
        detail: { ...extra, code: mapped?.code ?? 'proxy-rejected' },
        transientForStateFallback: false,
      }
    }
  }

  // 3) TLS / certificate errors are policy/security failures, never transient fallback.
  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    const message = typeof item.message === 'string' ? item.message : ''
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERTIFICATE/i.test(code) || /certificate|cert verify|unable to verify|self[- ]signed/i.test(message)) {
      return { detail: { ...extra, code: 'tls-certificate' }, transientForStateFallback: false }
    }
    if (/ERR_TLS|ERR_SSL|TLS_FAILED/i.test(code)) {
      return { detail: { ...extra, code: 'tls-failed' }, transientForStateFallback: false }
    }
  }

  // 4) Explicit timeouts and narrow allowlisted transport codes.
  for (const item of chain) {
    const code = typeof item.code === 'string' ? item.code : ''
    if (item.name === 'TimeoutError' || code === 'timeout' || code === 'huya-send-timeout'
      || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
      return {
        detail: { ...extra, code: code === 'huya-send-timeout' ? code : 'connection-timeout' },
        transientForStateFallback: true,
      }
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'dns-failed') {
      return { detail: { ...extra, code: 'dns-failed' }, transientForStateFallback: true }
    }
    if (code === 'ECONNREFUSED' || code === 'connection-refused') {
      return { detail: { ...extra, code: 'connection-refused' }, transientForStateFallback: true }
    }
    if (code === 'ECONNRESET' || code === 'connection-reset') {
      return { detail: { ...extra, code: 'connection-reset' }, transientForStateFallback: true }
    }
  }

  // 5) Explicit Huya identity HTTP error: only 429 and 5xx are transient.
  if (typeof root.code === 'string' && root.code === 'huya-identity-http-error') {
    const status = typeof extra.status === 'number' ? extra.status : undefined
    return {
      detail: { ...extra, code: 'huya-identity-http-error' },
      transientForStateFallback: status !== undefined && (status === 429 || status >= 500),
    }
  }

  // 6) Other allowlisted codes (never implicitly transient).
  if (typeof root.code === 'string' && ALLOWED_FAILURE_CODES.has(root.code)) {
    return { detail: { ...extra, code: root.code }, transientForStateFallback: false }
  }

  return { detail: { ...extra, code: fallbackCode }, transientForStateFallback: false }
}

function outcome(
  status: HuyaMessageOutcome['status'],
  message: string,
  accountEpoch: number,
  nextAllowedAt: number | null = null,
  detail?: Record<string, unknown>,
  diagnostic?: HuyaMessageOutcome['diagnostic'],
  extra?: { echoKey?: string; nickname?: string },
): HuyaMessageOutcome {
  return {
    status,
    message,
    nextAllowedAt,
    accountEpoch,
    ...(extra?.echoKey ? { echoKey: extra.echoKey } : {}),
    ...(extra?.nickname ? { nickname: extra.nickname } : {}),
    ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}

function parseCookies(header: string): Map<string, string> {
  if (typeof header !== 'string' || header.length > 32_768 || /[\x00-\x1f\x7f]/.test(header)) {
    throw Object.assign(new Error('Invalid credentials'), { code: 'huya-invalid-credentials' })
  }
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\s]*)\s*$/.exec(part)
    if (!match) {
      if (part.trim()) throw Object.assign(new Error('Invalid credentials'), { code: 'huya-invalid-credentials' })
      continue
    }
    if (values.has(match[1]!)) throw Object.assign(new Error('Ambiguous credentials'), { code: 'huya-ambiguous-credentials' })
    values.set(match[1]!, match[2]!)
  }
  return values
}

function validCookieToken(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !/^(null|undefined)$/i.test(value)
}

function hasAuthentication(header: string): boolean {
  const values = parseCookies(header)
  return validUid(values.get('udb_uid')) && validCookieToken(values.get('udb_biztoken'))
}

function authenticationFingerprint(header: string): string {
  const values = parseCookies(header)
  const uid = values.get('udb_uid') ?? ''
  const token = values.get('udb_biztoken') ?? ''
  return createHash('sha256').update(`${uid}\0${token}`).digest('hex')
}

function cookieUid(header: string): string | undefined {
  const uid = parseCookies(header).get('udb_uid')
  return validUid(uid) ? uid : undefined
}

function cookieGuid(header: string): string {
  const raw = parseCookies(header).get('guid') ?? ''
  return raw.length <= 128 && !/[\x00-\x1f\x7f]/.test(raw) ? raw : ''
}

/** Serialize only allowlisted Huya auth/session cookies for WS protocol frames. */
export function buildHuyaWsCookieHeader(header: string): string {
  const values = parseCookies(header)
  const selected: string[] = []
  for (const [name, value] of values) {
    if (!HUYA_WS_COOKIE_ALLOWLIST.has(name) || !value) continue
    selected.push(`${name}=${value}`)
  }
  return selected.join('; ')
}

export interface HuyaSendRoomInfo {
  room: string
  presenterUid: bigint
  topSid: bigint
  subSid: bigint
  isSecret: boolean
}

export type HuyaSendRoomParseResult =
  | { ok: true; room: HuyaSendRoomInfo }
  | { ok: false; code: 'huya-room-invalid' | 'huya-room-locked' | 'huya-send-channel-unavailable' }

interface Parse5Node {
  nodeName?: string
  tagName?: string
  attrs?: Array<{ name: string; value: string }>
  childNodes?: Parse5Node[]
  value?: string
}

/** Extract only inline JavaScript <script> text bodies via parse5; ignores comments, titles, attributes and data scripts. */
function extractInlineJsScripts(rawHtml: string): string[] {
  const doc = parse(rawHtml) as unknown as Parse5Node
  const scripts: string[] = []
  const stack: Parse5Node[] = [doc]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.tagName === 'script') {
      const attrs = node.attrs ?? []
      const hasSrc = attrs.some(attr => attr.name.toLowerCase() === 'src')
      const typeAttr = attrs.find(attr => attr.name.toLowerCase() === 'type')?.value.trim().toLowerCase() ?? ''
      if (!hasSrc && JS_SCRIPT_TYPES.has(typeAttr)) {
        const parts: string[] = []
        for (const child of node.childNodes ?? []) {
          if (child.nodeName === '#text' && typeof child.value === 'string') parts.push(child.value)
        }
        if (parts.length > 0) scripts.push(parts.join(''))
      }
      continue
    }
    const children = node.childNodes
    if (children) {
      for (let idx = children.length - 1; idx >= 0; idx--) stack.push(children[idx]!)
    }
  }
  return scripts
}

const UNICODE_ID_START = /^\p{ID_Start}$/u
const UNICODE_ID_CONTINUE = /^[\p{ID_Continue}\u200c\u200d]$/u

function isLineTerminator(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029'
}

function isIdentStartAt(source: string, index: number): number {
  if (index >= source.length) return 0
  const code = source.charCodeAt(index)
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) return 1
  if (code >= 128) {
    const cp = source.codePointAt(index)!
    const glyph = String.fromCodePoint(cp)
    if (UNICODE_ID_START.test(glyph)) return cp > 0xffff ? 2 : 1
  }
  return 0
}

function isIdentPartAt(source: string, index: number): number {
  if (index >= source.length) return 0
  const code = source.charCodeAt(index)
  if (
    (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95
    || code === 36
  ) {
    return 1
  }
  if (code >= 128) {
    const cp = source.codePointAt(index)!
    const glyph = String.fromCodePoint(cp)
    if (UNICODE_ID_CONTINUE.test(glyph)) return cp > 0xffff ? 2 : 1
  }
  return 0
}

function scanUnicodeEscapeLen(source: string, index: number, limit: number): number {
  if (index + 1 >= limit || source[index] !== '\\' || source[index + 1] !== 'u') return 0
  if (source[index + 2] === '{') {
    const close = source.indexOf('}', index + 3)
    if (close < 0 || close >= limit) return 0
    const hex = source.slice(index + 3, close)
    return /^[0-9a-fA-F]{1,6}$/.test(hex) ? close - index + 1 : 0
  }
  if (index + 6 <= limit && /^[0-9a-fA-F]{4}$/.test(source.slice(index + 2, index + 6))) return 6
  return 0
}

function skipWsAndComments(
  source: string,
  index: number,
  limit: number = source.length,
  atLineStart = false,
): { index: number; sawLineBreak: boolean; unterminated: boolean } {
  let pos = index
  let sawLineBreak = false
  let lineStart = atLineStart
  while (pos < limit) {
    const ch = source[pos]!
    if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff') {
      pos++
      continue
    }
    if (isLineTerminator(ch)) {
      sawLineBreak = true
      lineStart = true
      pos++
      continue
    }
    if (ch === '/' && pos + 1 < limit && source[pos + 1] === '/') {
      pos += 2
      while (pos < limit && !isLineTerminator(source[pos]!)) pos++
      continue
    }
    if (ch === '/' && pos + 1 < limit && source[pos + 1] === '*') {
      const end = source.indexOf('*/', pos + 2)
      if (end < 0 || end + 2 > limit) return { index: limit, sawLineBreak: true, unterminated: true }
      for (let i = pos + 2; i < end; i++) {
        if (isLineTerminator(source[i]!)) {
          sawLineBreak = true
          lineStart = true
          break
        }
      }
      pos = end + 2
      continue
    }
    // Annex B single-line HTML comments in browser <script> blocks.
    if (ch === '<' && source.slice(pos, pos + 4) === '<!--') {
      pos += 4
      while (pos < limit && !isLineTerminator(source[pos]!)) pos++
      continue
    }
    if (lineStart && ch === '-' && source.slice(pos, pos + 3) === '-->') {
      pos += 3
      while (pos < limit && !isLineTerminator(source[pos]!)) pos++
      continue
    }
    break
  }
  return { index: pos, sawLineBreak, unterminated: false }
}

function readIdentifier(source: string, index: number, limit: number = source.length): { ident: string; end: number } | null {
  let pos = index
  const startStep = isIdentStartAt(source, pos)
  if (startStep > 0) {
    pos += startStep
  } else {
    const esc = scanUnicodeEscapeLen(source, pos, limit)
    if (esc === 0) return null
    pos += esc
  }
  while (pos < limit) {
    const step = isIdentPartAt(source, pos)
    if (step > 0) { pos += step; continue }
    const esc = scanUnicodeEscapeLen(source, pos, limit)
    if (esc > 0) { pos += esc; continue }
    break
  }
  return { ident: source.slice(index, pos), end: pos }
}

function skipQuotedString(source: string, index: number, limit: number = source.length): number | null {
  const quote = source[index]!
  let pos = index + 1
  while (pos < limit) {
    const ch = source[pos]!
    if (ch === '\\') {
      if (pos + 1 >= limit) return null
      if (source[pos + 1] === '\r' && pos + 2 < limit && source[pos + 2] === '\n') pos += 3
      else pos += 2
      continue
    }
    if (ch === quote) return pos + 1
    if (ch === '\n' || ch === '\r') return null
    pos++
  }
  return null
}

type JsContext =
  | 'brace_stat'
  | 'brace_fn_expr'
  | 'brace_expr'
  | 'brace_tmpl'
  | 'paren_stat'
  | 'paren_block_head'
  | 'paren_fn_decl'
  | 'paren_fn_expr'
  | 'paren_expr'
  | 'bracket'

type JsTokenKind =
  | 'ident'
  | 'string'
  | 'number'
  | 'regex'
  | 'template_no_sub'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'punct'
  | 'eof'
  | 'invalid'

interface JsToken {
  kind: JsTokenKind
  value: string
  start: number
  end: number
  hadLineBreakBefore: boolean
  depthBefore: number
  atStatementStart: boolean
}

const MULTI_CHAR_PUNCTS = [
  '>>>=',
  '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...',
  '=>', '++', '--', '==', '!=', '<=', '>=', '<<', '>>', '&&', '||', '??', '**',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
] as const

const SINGLE_CHAR_PUNCTS = new Set([
  '{', '}', '(', ')', '[', ']', ';', ',', '.', ':', '?', '=', '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '<', '>',
])

/**
 * Context-stack ECMAScript lexical tokenizer tracking regex-vs-division context,
 * nested template `${...}` interpolations, statement vs expression braces/parens,
 * and strict top-level statement boundaries.
 */
class JsLexer {
  private readonly source: string
  private readonly limit: number
  private pos: number
  private readonly context: JsContext[]
  private exprAllowed = true
  private atStatementStart: boolean
  private canEndStatement = false
  private afterDot = false
  private restrictedLineBreak = false
  private prevWasStatementStartIdent = false
  private prevWasTopLevelAsync = false
  private pendingParen: 'paren_stat' | 'paren_block_head' | 'paren_fn_decl' | 'paren_fn_expr' | null = null
  private pendingBlockBrace: 'brace_stat' | 'brace_fn_expr' | 'brace_expr' | null = null
  private inFunctionHeader: { kind: 'paren_fn_decl' | 'paren_fn_expr'; depth: number } | null = null
  private inClassHeader: { kind: 'brace_stat' | 'brace_fn_expr'; depth: number } | null = null

  constructor(source: string, start = 0, limit = source.length, initialContext: JsContext[] = []) {
    this.source = source
    this.pos = start
    this.limit = Math.min(source.length, limit)
    this.context = [...initialContext]
    this.atStatementStart = this.inStatementScope()
  }

  get position(): number {
    return this.pos
  }

  get contextDepth(): number {
    return this.context.length
  }

  /** Advance cursor past an externally parsed expression literal (JSON or hyPlayerConfig). */
  seekAfterExpression(nextPos: number): void {
    this.pos = Math.min(this.limit, nextPos)
    this.exprAllowed = false
    this.atStatementStart = false
    this.canEndStatement = true
    this.afterDot = false
    this.restrictedLineBreak = false
    this.prevWasStatementStartIdent = false
    this.prevWasTopLevelAsync = false
    this.pendingParen = null
    this.pendingBlockBrace = null
  }

  /** True when the next non-whitespace/comment token is a standalone assignment `=` (not `==` or `=>`). */
  peekIsAssignmentEquals(): boolean {
    const skipped = skipWsAndComments(this.source, this.pos, this.limit, this.pos === 0)
    if (skipped.unterminated || skipped.index >= this.limit) return false
    const idx = skipped.index
    if (this.source[idx] !== '=') return false
    const next = this.source[idx + 1]
    return next !== '=' && next !== '>'
  }

  /** True when the next non-whitespace/comment token is `.` (not `...` and not a `.5` decimal). */
  peekIsPropertyDot(): boolean {
    const skipped = skipWsAndComments(this.source, this.pos, this.limit, this.pos === 0)
    if (skipped.unterminated || skipped.index >= this.limit) return false
    const idx = skipped.index
    if (this.source[idx] !== '.') return false
    const next = this.source[idx + 1]
    if (next === '.' && this.source[idx + 2] === '.') return false
    if (next !== undefined && next >= '0' && next <= '9') return false
    return true
  }

  private inStatementScope(): boolean {
    if (this.context.length === 0) return true
    const top = this.context[this.context.length - 1]
    return top === 'brace_stat' || top === 'brace_fn_expr'
  }

  private invalid(start: number): JsToken {
    const depthBefore = this.context.length
    this.pos = this.limit
    return {
      kind: 'invalid',
      value: '',
      start,
      end: this.limit,
      hadLineBreakBefore: false,
      depthBefore,
      atStatementStart: false,
    }
  }

  private scanTemplateChunk(start: number, isResume: boolean, hadLineBreakBefore: boolean, depthBefore: number): JsToken {
    let pos = start + 1
    while (pos < this.limit) {
      const ch = this.source[pos]!
      if (ch === '\\') {
        if (pos + 1 >= this.limit) return this.invalid(start)
        if (this.source[pos + 1] === '\r' && pos + 2 < this.limit && this.source[pos + 2] === '\n') pos += 3
        else pos += 2
        continue
      }
      if (ch === '`') {
        this.pos = pos + 1
        this.exprAllowed = false
        this.atStatementStart = false
        this.canEndStatement = true
        this.afterDot = false
        this.restrictedLineBreak = false
        this.prevWasStatementStartIdent = false
        this.prevWasTopLevelAsync = false
        this.pendingParen = null
        this.pendingBlockBrace = null
        return {
          kind: isResume ? 'template_tail' : 'template_no_sub',
          value: this.source.slice(start, this.pos),
          start,
          end: this.pos,
          hadLineBreakBefore,
          depthBefore,
          atStatementStart: false,
        }
      }
      if (ch === '$' && pos + 1 < this.limit && this.source[pos + 1] === '{') {
        if (this.context.length >= MAX_JS_CONTEXT_DEPTH) return this.invalid(start)
        this.pos = pos + 2
        this.context.push('brace_tmpl')
        this.exprAllowed = true
        this.atStatementStart = false
        this.canEndStatement = false
        this.afterDot = false
        this.restrictedLineBreak = false
        this.prevWasStatementStartIdent = false
        this.prevWasTopLevelAsync = false
        this.pendingParen = null
        this.pendingBlockBrace = null
        return {
          kind: isResume ? 'template_middle' : 'template_head',
          value: this.source.slice(start, this.pos),
          start,
          end: this.pos,
          hadLineBreakBefore,
          depthBefore,
          atStatementStart: false,
        }
      }
      pos++
    }
    return this.invalid(start)
  }

  private scanRegexLiteral(start: number, hadLineBreakBefore: boolean, depthBefore: number, tokenStmtStart: boolean): JsToken {
    let pos = start + 1
    let inClass = false
    while (pos < this.limit) {
      const ch = this.source[pos]!
      if (ch === '\\') {
        if (pos + 1 >= this.limit || isLineTerminator(this.source[pos + 1]!)) return this.invalid(start)
        pos += 2
        continue
      }
      if (isLineTerminator(ch)) return this.invalid(start)
      if (inClass) {
        if (ch === ']') inClass = false
        pos++
        continue
      }
      if (ch === '[') {
        inClass = true
        pos++
        continue
      }
      if (ch === '/') {
        pos++
        while (pos < this.limit) {
          const step = isIdentPartAt(this.source, pos)
          if (step === 0) break
          pos += step
        }
        this.pos = pos
        this.exprAllowed = false
        this.atStatementStart = false
        this.canEndStatement = true
        this.afterDot = false
        this.restrictedLineBreak = false
        this.prevWasStatementStartIdent = false
        this.prevWasTopLevelAsync = false
        this.pendingParen = null
        this.pendingBlockBrace = null
        return {
          kind: 'regex',
          value: this.source.slice(start, pos),
          start,
          end: pos,
          hadLineBreakBefore,
          depthBefore,
          atStatementStart: tokenStmtStart,
        }
      }
      pos++
    }
    return this.invalid(start)
  }

  private scanNumber(start: number, hadLineBreakBefore: boolean, depthBefore: number, tokenStmtStart: boolean): JsToken {
    let pos = start
    if (this.source[pos] === '0' && pos + 1 < this.limit && /[xXbBoO]/.test(this.source[pos + 1]!)) {
      pos += 2
      while (pos < this.limit && /[0-9a-fA-F_]/.test(this.source[pos]!)) pos++
      if (pos < this.limit && this.source[pos] === 'n') pos++
    } else {
      while (pos < this.limit && /[0-9_]/.test(this.source[pos]!)) pos++
      if (pos < this.limit && this.source[pos] === '.') {
        pos++
        while (pos < this.limit && /[0-9_]/.test(this.source[pos]!)) pos++
      }
      if (pos < this.limit && (this.source[pos] === 'e' || this.source[pos] === 'E')) {
        pos++
        if (pos < this.limit && (this.source[pos] === '+' || this.source[pos] === '-')) pos++
        while (pos < this.limit && /[0-9_]/.test(this.source[pos]!)) pos++
      }
      if (pos < this.limit && this.source[pos] === 'n') pos++
    }
    this.pos = pos
    this.exprAllowed = false
    this.atStatementStart = false
    this.canEndStatement = true
    this.afterDot = false
    this.restrictedLineBreak = false
    this.prevWasStatementStartIdent = false
    this.prevWasTopLevelAsync = false
    this.pendingParen = null
    this.pendingBlockBrace = null
    return {
      kind: 'number',
      value: this.source.slice(start, pos),
      start,
      end: pos,
      hadLineBreakBefore,
      depthBefore,
      atStatementStart: tokenStmtStart,
    }
  }

  next(): JsToken {
    const skipped = skipWsAndComments(this.source, this.pos, this.limit, this.pos === 0)
    if (skipped.unterminated) return this.invalid(this.pos)
    const hadLineBreak = skipped.sawLineBreak
    this.pos = skipped.index
    const depthBefore = this.context.length

    if (this.pos >= this.limit) {
      return {
        kind: 'eof',
        value: '',
        start: this.pos,
        end: this.pos,
        hadLineBreakBefore: hadLineBreak,
        depthBefore,
        atStatementStart: this.atStatementStart,
      }
    }

    const start = this.pos
    const ch = this.source[start]!

    // Apply ASI statement-start transitions ONLY when a line break follows a token that can
    // legally terminate a statement, WITHOUT spuriously enabling regex after division-eligible tokens.
    if (hadLineBreak && this.inStatementScope()) {
      if (this.restrictedLineBreak) {
        this.exprAllowed = true
        this.atStatementStart = true
      } else if (this.canEndStatement) {
        const nextCanBeginStatement =
          ch === ';'
          || ch === '{'
          || ch === '}'
          || ch === '#'
          || isIdentStartAt(this.source, start) > 0
          || scanUnicodeEscapeLen(this.source, start, this.limit) > 0
        if (nextCanBeginStatement) this.atStatementStart = true
      }
    }
    const tokenStmtStart = this.atStatementStart

    // 1. Quoted strings
    if (ch === '\'' || ch === '"') {
      const end = skipQuotedString(this.source, start, this.limit)
      if (end === null) return this.invalid(start)
      this.pos = end
      this.exprAllowed = false
      this.atStatementStart = false
      this.canEndStatement = true
      this.afterDot = false
      this.restrictedLineBreak = false
      this.prevWasStatementStartIdent = false
      this.prevWasTopLevelAsync = false
      this.pendingParen = null
      this.pendingBlockBrace = null
      return {
        kind: 'string',
        value: this.source.slice(start, end),
        start,
        end,
        hadLineBreakBefore: hadLineBreak,
        depthBefore,
        atStatementStart: tokenStmtStart,
      }
    }

    // 2. Template literal start
    if (ch === '`') {
      return this.scanTemplateChunk(start, false, hadLineBreak, depthBefore)
    }

    // 3. Regex literal (when lexical context allows expression start)
    if (ch === '/' && this.exprAllowed) {
      return this.scanRegexLiteral(start, hadLineBreak, depthBefore, tokenStmtStart)
    }

    // 4. Numeric literals (including leading-dot decimals like `.5`)
    if ((ch >= '0' && ch <= '9') || (ch === '.' && start + 1 < this.limit && this.source[start + 1]! >= '0' && this.source[start + 1]! <= '9')) {
      return this.scanNumber(start, hadLineBreak, depthBefore, tokenStmtStart)
    }

    // 5. Private identifiers (`#field`)
    if (ch === '#' && isIdentStartAt(this.source, start + 1) > 0) {
      const body = readIdentifier(this.source, start + 1, this.limit)!
      this.pos = body.end
      this.exprAllowed = false
      this.atStatementStart = false
      this.canEndStatement = true
      this.afterDot = false
      this.restrictedLineBreak = false
      this.prevWasStatementStartIdent = false
      this.prevWasTopLevelAsync = false
      this.pendingParen = null
      this.pendingBlockBrace = null
      return {
        kind: 'ident',
        value: this.source.slice(start, body.end),
        start,
        end: body.end,
        hadLineBreakBefore: hadLineBreak,
        depthBefore,
        atStatementStart: tokenStmtStart,
      }
    }

    // 6. Identifiers and keywords
    const ident = readIdentifier(this.source, start, this.limit)
    if (ident) {
      const wasAfterDot = this.afterDot
      const wasTopLevelAsync = this.prevWasTopLevelAsync && !hadLineBreak
      this.pos = ident.end
      this.afterDot = false
      this.restrictedLineBreak = false
      this.prevWasStatementStartIdent = false
      this.prevWasTopLevelAsync = false
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.atStatementStart = false

      if (wasAfterDot) {
        this.exprAllowed = false
        this.canEndStatement = true
      } else {
        const word = ident.ident
        if (word === 'function') {
          this.inFunctionHeader = {
            kind: tokenStmtStart || wasTopLevelAsync ? 'paren_fn_decl' : 'paren_fn_expr',
            depth: this.context.length,
          }
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'class') {
          this.inClassHeader = {
            kind: tokenStmtStart ? 'brace_stat' : 'brace_fn_expr',
            depth: this.context.length,
          }
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'if' || word === 'while' || word === 'for' || word === 'with') {
          this.pendingParen = 'paren_stat'
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'switch') {
          this.pendingParen = 'paren_block_head'
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'catch') {
          this.pendingParen = 'paren_block_head'
          this.pendingBlockBrace = 'brace_stat'
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'try' || word === 'finally' || word === 'static') {
          this.pendingBlockBrace = 'brace_stat'
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'else' || word === 'do') {
          this.pendingBlockBrace = 'brace_stat'
          this.exprAllowed = true
          this.canEndStatement = false
        } else if (RESTRICTED_LINE_BREAK_KEYWORDS.has(word)) {
          this.exprAllowed = false
          this.canEndStatement = true
          this.restrictedLineBreak = true
        } else if (REGEX_PREFIX_KEYWORDS.has(word)) {
          this.exprAllowed = true
          this.canEndStatement = !NON_STATEMENT_END_KEYWORDS.has(word)
        } else {
          this.exprAllowed = false
          this.canEndStatement = !NON_STATEMENT_END_KEYWORDS.has(word)
          if (tokenStmtStart && this.inStatementScope()) {
            this.prevWasStatementStartIdent = true
            if (word === 'async') this.prevWasTopLevelAsync = true
          }
        }
      }

      return {
        kind: 'ident',
        value: ident.ident,
        start,
        end: ident.end,
        hadLineBreakBefore: hadLineBreak,
        depthBefore,
        atStatementStart: tokenStmtStart,
      }
    }

    // 7. Punctuators (longest match first, with `?.` disambiguated from `?` + `.5`)
    let punct = ''
    if (ch === '?' && start + 1 < this.limit && this.source[start + 1] === '.') {
      const afterDotChar = this.source[start + 2]
      punct = afterDotChar !== undefined && afterDotChar >= '0' && afterDotChar <= '9' ? '?' : '?.'
    } else {
      for (const candidate of MULTI_CHAR_PUNCTS) {
        if (start + candidate.length <= this.limit && this.source.startsWith(candidate, start)) {
          punct = candidate
          break
        }
      }
      if (!punct && SINGLE_CHAR_PUNCTS.has(ch)) punct = ch
    }
    if (!punct) return this.invalid(start)

    const end = start + punct.length
    const wasStmtLabelIdent = this.prevWasStatementStartIdent
    this.pos = end
    this.afterDot = false
    this.restrictedLineBreak = false
    this.prevWasStatementStartIdent = false
    this.prevWasTopLevelAsync = false

    if (punct === '}') {
      if (this.context.length === 0) return this.invalid(start)
      const top = this.context.pop()!
      this.pendingParen = null
      this.pendingBlockBrace = null
      if (top === 'brace_tmpl') {
        return this.scanTemplateChunk(start, true, hadLineBreak, depthBefore)
      }
      if (top === 'brace_stat') {
        this.exprAllowed = true
        this.canEndStatement = true
        this.atStatementStart = this.inStatementScope()
      } else if (top === 'brace_fn_expr' || top === 'brace_expr') {
        this.exprAllowed = false
        this.canEndStatement = true
        this.atStatementStart = false
      } else {
        return this.invalid(start)
      }
    } else if (punct === '{') {
      if (this.context.length >= MAX_JS_CONTEXT_DEPTH) return this.invalid(start)
      let kind: 'brace_stat' | 'brace_fn_expr' | 'brace_expr'
      if (this.inClassHeader && this.inClassHeader.depth === this.context.length) {
        kind = this.inClassHeader.kind
        this.inClassHeader = null
      } else if (this.pendingBlockBrace) {
        kind = this.pendingBlockBrace
      } else if (tokenStmtStart && this.inStatementScope()) {
        kind = 'brace_stat'
      } else if (!this.exprAllowed) {
        kind = 'brace_stat'
      } else {
        kind = 'brace_expr'
      }
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.context.push(kind)
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = kind === 'brace_stat' || kind === 'brace_fn_expr'
    } else if (punct === '(') {
      if (this.context.length >= MAX_JS_CONTEXT_DEPTH) return this.invalid(start)
      let kind: JsContext = 'paren_expr'
      if (this.inFunctionHeader && this.inFunctionHeader.depth === this.context.length) {
        kind = this.inFunctionHeader.kind
        this.inFunctionHeader = null
      } else if (this.pendingParen) {
        kind = this.pendingParen
      }
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.context.push(kind)
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = false
    } else if (punct === ')') {
      if (this.context.length === 0) return this.invalid(start)
      const top = this.context.pop()!
      this.pendingParen = null
      this.pendingBlockBrace = null
      if (top === 'paren_stat') {
        this.exprAllowed = true
        this.pendingBlockBrace = 'brace_stat'
        this.canEndStatement = false
        this.atStatementStart = false
      } else if (top === 'paren_block_head' || top === 'paren_fn_decl') {
        this.exprAllowed = false
        this.pendingBlockBrace = 'brace_stat'
        this.canEndStatement = false
        this.atStatementStart = false
      } else if (top === 'paren_fn_expr') {
        this.exprAllowed = false
        this.pendingBlockBrace = 'brace_fn_expr'
        this.canEndStatement = false
        this.atStatementStart = false
      } else if (top === 'paren_expr') {
        this.exprAllowed = false
        this.canEndStatement = true
        this.atStatementStart = false
      } else {
        return this.invalid(start)
      }
    } else if (punct === '[') {
      if (this.context.length >= MAX_JS_CONTEXT_DEPTH) return this.invalid(start)
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.context.push('bracket')
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = false
    } else if (punct === ']') {
      if (this.context.length === 0 || this.context.pop() !== 'bracket') return this.invalid(start)
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.exprAllowed = false
      this.canEndStatement = true
      this.atStatementStart = false
    } else if (punct === ';') {
      this.pendingParen = null
      this.pendingBlockBrace = null
      if (this.inFunctionHeader && this.inFunctionHeader.depth === this.context.length) this.inFunctionHeader = null
      if (this.inClassHeader && this.inClassHeader.depth === this.context.length) this.inClassHeader = null
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = this.inStatementScope()
    } else if (punct === '=>') {
      this.pendingParen = null
      this.pendingBlockBrace = 'brace_stat'
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = false
    } else if (punct === '.' || punct === '?.') {
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.afterDot = true
      this.exprAllowed = false
      this.canEndStatement = false
      this.atStatementStart = false
    } else if (punct === '++' || punct === '--') {
      this.pendingParen = null
      this.pendingBlockBrace = null
      this.exprAllowed = false
      this.canEndStatement = true
      this.atStatementStart = false
    } else if (punct === ':') {
      this.pendingParen = null
      this.pendingBlockBrace = wasStmtLabelIdent && this.inStatementScope() ? 'brace_stat' : null
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = false
    } else {
      this.pendingParen = null
      this.pendingBlockBrace = null
      if (punct !== '*' && this.inFunctionHeader && this.inFunctionHeader.depth === this.context.length) {
        this.inFunctionHeader = null
      }
      this.exprAllowed = true
      this.canEndStatement = false
      this.atStatementStart = false
    }

    return {
      kind: 'punct',
      value: punct,
      start,
      end,
      hadLineBreakBefore: hadLineBreak,
      depthBefore,
      atStatementStart: tokenStmtStart,
    }
  }
}

function matchEscapedQuote(source: string, index: number): string | null {
  if (source[index] !== '&') return null
  const slice = source.slice(index, index + 6)
  if (/^&quot;/i.test(slice)) return slice.slice(0, 6)
  if (/^&#34;/i.test(slice)) return slice.slice(0, 5)
  if (/^&#x22;/i.test(slice)) return slice.slice(0, 6)
  return null
}

function unescapeBoundedJsonSlice(slice: string): string {
  return slice
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

/** Scan one bounded raw JSON object/array starting at index. */
function scanRawBoundedJson(source: string, index: number, maxLen: number): { ok: true; value: unknown; end: number } | { ok: false } {
  const start = skipWsAndComments(source, index).index
  const first = source[start]
  if (first !== '{' && first !== '[') return { ok: false }
  const stack: string[] = []
  let quoted = false
  let escaped = false
  const limit = Math.min(source.length, start + maxLen)
  for (let i = start; i < limit; i++) {
    const char = source[i]!
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']')
      if (stack.length > MAX_JSON_DEPTH) return { ok: false }
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return { ok: false }
      if (stack.length === 0) {
        try {
          return { ok: true, value: JSON.parse(source.slice(start, i + 1)) as unknown, end: i + 1 }
        } catch {
          return { ok: false }
        }
      }
    }
  }
  return { ok: false }
}

/**
 * Parse a bounded JSON object/array literal without whole-page HTML entity replacement.
 * Try raw JSON first; only if raw parsing fails AND outer JSON delimiters are HTML-escaped,
 * unescape and parse that bounded literal slice alone.
 */
function parseBoundedJsonLiteral(source: string, index: number, maxLen: number): { ok: true; value: unknown; end: number } | { ok: false } {
  const raw = scanRawBoundedJson(source, index, maxLen)
  if (raw.ok) return raw

  const start = skipWsAndComments(source, index).index
  const probe = source.slice(start, start + 32)
  if (!/^(?:\{|\[)\s*(?:&quot;|&#34;|&#x22;)/i.test(probe)) return { ok: false }

  const stack: string[] = []
  let quoted = false
  let escaped = false
  const limit = Math.min(source.length, start + maxLen * 2)
  let i = start
  while (i < limit) {
    const eq = matchEscapedQuote(source, i)
    if (quoted) {
      if (escaped) { escaped = false; i++; continue }
      if (source[i] === '\\') { escaped = true; i++; continue }
      if (eq) { quoted = false; i += eq.length; continue }
      i++
      continue
    }
    if (eq) { quoted = true; i += eq.length; continue }
    const char = source[i]!
    if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']')
      if (stack.length > MAX_JSON_DEPTH) return { ok: false }
      i++
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return { ok: false }
      i++
      if (stack.length === 0) {
        const unescaped = unescapeBoundedJsonSlice(source.slice(start, i))
        if (unescaped.length > maxLen) return { ok: false }
        try {
          return { ok: true, value: JSON.parse(unescaped) as unknown, end: i }
        } catch {
          return { ok: false }
        }
      }
    } else {
      i++
    }
  }
  return { ok: false }
}

function decodeBase64JsonObject(encoded: string, maxLen: number): Record<string, unknown> | null {
  if (encoded.length === 0 || encoded.length > maxLen || encoded.length % 4 === 1) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const rem = encoded.length % 4
  const padded = rem === 0 ? encoded : encoded + '='.repeat(4 - rem)
  if (padded.includes('=') && !/^[A-Za-z0-9+/]+={1,2}$/.test(padded)) return null
  const bytes = Buffer.from(padded, 'base64')
  if (bytes.toString('base64') !== padded) return null
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(text) as unknown
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseQuotedBase64Stream(source: string, index: number, maxLen: number): { ok: true; stream: Record<string, unknown>; end: number } | { ok: false } {
  const start = skipWsAndComments(source, index).index
  const ch = source[start]
  if (ch === '"' || ch === '\'') {
    const close = source.indexOf(ch, start + 1)
    if (close < 0 || close - start - 1 > maxLen) return { ok: false }
    const inner = source.slice(start + 1, close)
    const decoded = decodeBase64JsonObject(inner, maxLen)
    return decoded ? { ok: true, stream: decoded, end: close + 1 } : { ok: false }
  }
  const openEntity = matchEscapedQuote(source, start)
  if (openEntity) {
    const bodyStart = start + openEntity.length
    const limit = Math.min(source.length, bodyStart + maxLen + 6)
    let pos = bodyStart
    while (pos < limit) {
      const closeEntity = matchEscapedQuote(source, pos)
      if (closeEntity && closeEntity.toLowerCase() === openEntity.toLowerCase()) {
        const inner = source.slice(bodyStart, pos)
        const decoded = decodeBase64JsonObject(inner, maxLen)
        return decoded ? { ok: true, stream: decoded, end: pos + closeEntity.length } : { ok: false }
      }
      pos++
    }
    return { ok: false }
  }
  return { ok: false }
}

/**
 * Safely parse a bounded `hyPlayerConfig = { ... }` object literal without eval, extracting its
 * top-level `stream` property (inline JSON, bounded HTML-escaped JSON, or straight/HTML-escaped base64).
 */
function parseHyPlayerConfig(
  source: string,
  index: number,
  maxLen: number,
): { ok: true; stream?: Record<string, unknown>; end: number } | { ok: false } {
  const start = skipWsAndComments(source, index).index
  if (source[start] !== '{') return { ok: false }

  // Fast path: if the entire hyPlayerConfig is valid raw or bounded HTML-escaped JSON.
  const asJson = parseBoundedJsonLiteral(source, start, maxLen)
  if (asJson.ok) {
    if (!isPlainObject(asJson.value)) return { ok: false }
    const rawStream = asJson.value.stream
    if (rawStream === undefined) return { ok: true, end: asJson.end }
    if (isPlainObject(rawStream)) return { ok: true, stream: rawStream, end: asJson.end }
    if (typeof rawStream === 'string') {
      const decoded = decodeBase64JsonObject(rawStream, maxLen)
      return decoded ? { ok: true, stream: decoded, end: asJson.end } : { ok: false }
    }
    return { ok: false }
  }

  // General JS object literal path (handles sibling function properties, regexes, and nested templates).
  const limit = Math.min(source.length, start + maxLen * 2)
  const lexer = new JsLexer(source, start + 1, limit, ['brace_expr'])
  let expectingKey = true
  let foundStream = false
  let streamValue: Record<string, unknown> | undefined

  while (lexer.contextDepth > 0) {
    if (lexer.contextDepth === 1 && expectingKey) {
      const skipped = skipWsAndComments(source, lexer.position, limit)
      if (skipped.unterminated || skipped.index >= limit) return { ok: false }
      const keyPos = skipped.index
      const ch = source[keyPos]!
      if (ch === '}') {
        return { ok: true, ...(streamValue !== undefined ? { stream: streamValue } : {}), end: keyPos + 1 }
      }
      let keyName: string | null = null
      let afterKey = keyPos
      if (isIdentStartAt(source, keyPos) > 0) {
        const id = readIdentifier(source, keyPos, limit)!
        keyName = id.ident
        afterKey = id.end
      } else if (ch === '"' || ch === '\'') {
        const endQuote = skipQuotedString(source, keyPos, limit)
        if (endQuote === null) return { ok: false }
        keyName = source.slice(keyPos + 1, endQuote - 1)
        afterKey = endQuote
      } else {
        const openEq = matchEscapedQuote(source, keyPos)
        if (openEq) {
          let p = keyPos + openEq.length
          while (p < Math.min(limit, keyPos + 64)) {
            const closeEq = matchEscapedQuote(source, p)
            if (closeEq) {
              keyName = source.slice(keyPos + openEq.length, p)
              afterKey = p + closeEq.length
              break
            }
            p++
          }
        }
      }
      if (keyName === 'stream') {
        const afterWs = skipWsAndComments(source, afterKey, limit)
        if (afterWs.unterminated) return { ok: false }
        if (source[afterWs.index] === ':') {
          if (foundStream) return { ok: false }
          foundStream = true
          const valWs = skipWsAndComments(source, afterWs.index + 1, limit)
          if (valWs.unterminated) return { ok: false }
          const valStart = valWs.index
          const valChar = source[valStart]
          if (valChar === '{') {
            const parsed = parseBoundedJsonLiteral(source, valStart, maxLen)
            if (!parsed.ok || !isPlainObject(parsed.value)) return { ok: false }
            streamValue = parsed.value
            lexer.seekAfterExpression(parsed.end)
            expectingKey = false
            continue
          }
          const b64 = parseQuotedBase64Stream(source, valStart, maxLen)
          if (!b64.ok) return { ok: false }
          streamValue = b64.stream
          lexer.seekAfterExpression(b64.end)
          expectingKey = false
          continue
        }
      }
      expectingKey = false
    }

    const tok = lexer.next()
    if (tok.kind === 'eof' || tok.kind === 'invalid') return { ok: false }
    if (tok.kind === 'punct' && tok.value === '}' && lexer.contextDepth === 0) {
      return { ok: true, ...(streamValue !== undefined ? { stream: streamValue } : {}), end: tok.end }
    }
    if (tok.kind === 'punct' && tok.value === ',' && lexer.contextDepth === 1) {
      expectingKey = true
    } else if (tok.depthBefore === 1) {
      expectingKey = false
    }
  }

  return { ok: false }
}

interface ScannedPageAssignments {
  ok: true
  rooms: Record<string, unknown>[]
  profiles: Record<string, unknown>[]
  streams: Record<string, unknown>[]
}

function scanScriptAssignments(scripts: string[]): ScannedPageAssignments | { ok: false } {
  const rooms: Record<string, unknown>[] = []
  const profiles: Record<string, unknown>[] = []
  const streams: Record<string, unknown>[] = []

  const parseAssignedTarget = (
    script: string,
    lexer: JsLexer,
    targetName: string,
  ): boolean => {
    const eqTok = lexer.next()
    if (eqTok.kind !== 'punct' || eqTok.value !== '=') return false
    if (targetName === 'TT_ROOM_DATA' || targetName === 'TT_PROFILE_INFO') {
      const parsed = parseBoundedJsonLiteral(script, eqTok.end, MAX_ROOM_JSON_LENGTH)
      if (!parsed.ok || !isPlainObject(parsed.value)) return false
      if (targetName === 'TT_ROOM_DATA') rooms.push(parsed.value)
      else profiles.push(parsed.value)
      lexer.seekAfterExpression(parsed.end)
      return true
    }
    const parsed = parseHyPlayerConfig(script, eqTok.end, MAX_STREAM_LENGTH)
    if (!parsed.ok) return false
    if (parsed.stream !== undefined) streams.push(parsed.stream)
    lexer.seekAfterExpression(parsed.end)
    return true
  }

  for (const script of scripts) {
    const lexer = new JsLexer(script, 0, script.length)
    while (true) {
      const tok = lexer.next()
      if (tok.kind === 'invalid') return { ok: false }
      if (tok.kind === 'eof') {
        if (lexer.contextDepth > 0) return { ok: false }
        break
      }
      if (tok.kind !== 'ident' || tok.depthBefore !== 0 || !tok.atStatementStart) continue

      if (DECL_KEYWORDS.has(tok.value)) {
        const nameTok = lexer.next()
        if (nameTok.kind === 'invalid') return { ok: false }
        if (nameTok.kind === 'eof') {
          if (lexer.contextDepth > 0) return { ok: false }
          break
        }
        if (nameTok.kind === 'ident' && TARGET_IDENTIFIERS.has(nameTok.value) && lexer.peekIsAssignmentEquals()) {
          if (!parseAssignedTarget(script, lexer, nameTok.value)) return { ok: false }
        }
        continue
      }

      if (GLOBAL_OBJECTS.has(tok.value)) {
        if (!lexer.peekIsPropertyDot()) continue
        const dotTok = lexer.next()
        if (dotTok.kind !== 'punct' || dotTok.value !== '.') continue
        const nameTok = lexer.next()
        if (nameTok.kind === 'invalid') return { ok: false }
        if (nameTok.kind === 'eof') {
          if (lexer.contextDepth > 0) return { ok: false }
          break
        }
        if (nameTok.kind === 'ident' && TARGET_IDENTIFIERS.has(nameTok.value) && lexer.peekIsAssignmentEquals()) {
          if (!parseAssignedTarget(script, lexer, nameTok.value)) return { ok: false }
        }
        continue
      }

      if (TARGET_IDENTIFIERS.has(tok.value) && lexer.peekIsAssignmentEquals()) {
        if (!parseAssignedTarget(script, lexer, tok.value)) return { ok: false }
      }
    }
  }

  return { ok: true, rooms, profiles, streams }
}

function parseStrictSecretFlag(value: unknown): { ok: true; value: boolean } | { ok: false } {
  if (value === undefined || value === 0 || value === '0' || value === false) return { ok: true, value: false }
  if (value === 1 || value === '1' || value === true) return { ok: true, value: true }
  return { ok: false }
}

function collectIdCandidate(
  source: Record<string, unknown>,
  keys: readonly string[],
): { ok: true; value: bigint | null } | { ok: false } {
  let found: bigint | null = null
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue
    const raw = source[key]
    if (isAbsentOrZeroId(raw)) continue
    const parsed = positiveInt64(raw)
    if (parsed === null) return { ok: false }
    if (found !== null && found !== parsed) return { ok: false }
    found = parsed
  }
  return { ok: true, value: found }
}

function extractSameSourceChannelPair(
  source: Record<string, unknown>,
  topKeys: readonly string[],
  subKeys: readonly string[],
): { ok: true; pair: { topSid: bigint; subSid: bigint } | null } | { ok: false } {
  const top = collectIdCandidate(source, topKeys)
  const sub = collectIdCandidate(source, subKeys)
  if (!top.ok || !sub.ok) return { ok: false }
  if (top.value === null && sub.value === null) return { ok: true, pair: null }
  if (top.value === null || sub.value === null) return { ok: false }
  return { ok: true, pair: { topSid: top.value, subSid: sub.value } }
}

/**
 * Strictly reads authoritative channel IDs, presenter UID, and lock state from the canonical Huya room page.
 * Never performs whole-page entity replacement, never guesses channel IDs from UIDs, never stitches half-pairs
 * across sources, and validates all discovered assignments/conflicts before honoring room-locked state.
 */
export function parseHuyaSendRoom(raw: string, expectedRoom: string): HuyaSendRoomParseResult {
  if (typeof raw !== 'string' || raw.length > MAX_PAGE_LENGTH || !/^[1-9]\d{0,15}$/.test(expectedRoom)) {
    return { ok: false, code: 'huya-room-invalid' }
  }
  if (/找不到这个主播|正在整改中|房间已被封禁|主播已被封禁/.test(raw)) {
    return { ok: false, code: 'huya-room-invalid' }
  }

  const scripts = extractInlineJsScripts(raw)
  const scanned = scanScriptAssignments(scripts)
  if (!scanned.ok || scanned.rooms.length === 0) {
    return { ok: false, code: 'huya-room-invalid' }
  }

  // Validate stream structure for every discovered hyPlayerConfig.stream before any early exit.
  const liveInfos: Record<string, unknown>[] = []
  const streamLines: Record<string, unknown>[] = []
  for (const stream of scanned.streams) {
    if (stream.data === undefined) continue
    if (!Array.isArray(stream.data) || stream.data.length > 100) {
      return { ok: false, code: 'huya-room-invalid' }
    }
    if (stream.data.length === 0) continue
    const firstData = stream.data[0]
    if (!isPlainObject(firstData)) return { ok: false, code: 'huya-room-invalid' }
    if (firstData.gameLiveInfo !== undefined) {
      if (!isPlainObject(firstData.gameLiveInfo)) return { ok: false, code: 'huya-room-invalid' }
      liveInfos.push(firstData.gameLiveInfo)
    }
    if (firstData.gameStreamInfoList !== undefined) {
      if (!Array.isArray(firstData.gameStreamInfoList) || firstData.gameStreamInfoList.length > 100) {
        return { ok: false, code: 'huya-room-invalid' }
      }
      for (const item of firstData.gameStreamInfoList) {
        if (!isPlainObject(item)) return { ok: false, code: 'huya-room-invalid' }
        streamLines.push(item)
      }
    }
  }

  // Validate canonical room identity and lock state across EVERY TT_ROOM_DATA assignment.
  let isSecret: boolean | null = null
  for (const roomObj of scanned.rooms) {
    const canonical = positiveInt64(roomObj.profileRoom)
    if (canonical === null || String(canonical) !== expectedRoom) {
      return { ok: false, code: 'huya-room-invalid' }
    }
    const secret = parseStrictSecretFlag(roomObj.isSecret)
    if (!secret.ok) return { ok: false, code: 'huya-room-invalid' }
    if (isSecret !== null && isSecret !== secret.value) {
      return { ok: false, code: 'huya-room-invalid' }
    }
    isSecret = secret.value
  }

  // Validate EVERY TT_PROFILE_INFO assignment's profileRoom when present.
  for (const profileObj of scanned.profiles) {
    if (!Object.prototype.hasOwnProperty.call(profileObj, 'profileRoom') || profileObj.profileRoom === undefined) continue
    const profileRoom = positiveInt64(profileObj.profileRoom)
    if (profileRoom === null || String(profileRoom) !== expectedRoom) {
      return { ok: false, code: 'huya-room-invalid' }
    }
  }

  // Validate presenterUid consistency across ALL discovered sources.
  let presenterUid: bigint | null = null
  const mergePresenter = (
    current: bigint | null,
    candidate: { ok: true; value: bigint | null } | { ok: false },
  ): { ok: true; value: bigint | null } | { ok: false } => {
    if (!candidate.ok) return { ok: false }
    if (candidate.value !== null) {
      if (current !== null && current !== candidate.value) return { ok: false }
      return { ok: true, value: candidate.value }
    }
    return { ok: true, value: current }
  }
  for (const profileObj of scanned.profiles) {
    const merged = mergePresenter(presenterUid, collectIdCandidate(profileObj, ['lp', 'uid']))
    if (!merged.ok) return { ok: false, code: 'huya-room-invalid' }
    presenterUid = merged.value
  }
  for (const roomObj of scanned.rooms) {
    const merged = mergePresenter(presenterUid, collectIdCandidate(roomObj, ['uid']))
    if (!merged.ok) return { ok: false, code: 'huya-room-invalid' }
    presenterUid = merged.value
  }
  for (const liveObj of liveInfos) {
    const merged = mergePresenter(presenterUid, collectIdCandidate(liveObj, ['uid', 'lUid']))
    if (!merged.ok) return { ok: false, code: 'huya-room-invalid' }
    presenterUid = merged.value
  }
  for (const lineObj of streamLines) {
    const merged = mergePresenter(presenterUid, collectIdCandidate(lineObj, ['lPresenterUid']))
    if (!merged.ok) return { ok: false, code: 'huya-room-invalid' }
    presenterUid = merged.value
  }

  // Validate same-source completeness and cross-source agreement for ALL channel sources (even on locked rooms).
  let channelPair: { topSid: bigint; subSid: bigint } | null = null
  const mergeChannelPair = (
    current: { topSid: bigint; subSid: bigint } | null,
    extracted: { ok: true; pair: { topSid: bigint; subSid: bigint } | null } | { ok: false },
  ): { ok: true; pair: { topSid: bigint; subSid: bigint } | null } | { ok: false } => {
    if (!extracted.ok) return { ok: false }
    if (extracted.pair !== null) {
      if (current !== null
        && (current.topSid !== extracted.pair.topSid || current.subSid !== extracted.pair.subSid)) {
        return { ok: false }
      }
      return { ok: true, pair: extracted.pair }
    }
    return { ok: true, pair: current }
  }
  for (const roomObj of scanned.rooms) {
    const merged = mergeChannelPair(channelPair, extractSameSourceChannelPair(roomObj, ['id', 'topSid', 'lChannelId'], ['sid', 'subSid', 'lSubChannelId']))
    if (!merged.ok) return { ok: false, code: 'huya-send-channel-unavailable' }
    channelPair = merged.pair
  }
  for (const liveObj of liveInfos) {
    const merged = mergeChannelPair(channelPair, extractSameSourceChannelPair(liveObj, ['lChannelId', 'topSid'], ['lSubChannelId', 'subSid']))
    if (!merged.ok) return { ok: false, code: 'huya-send-channel-unavailable' }
    channelPair = merged.pair
  }

  // Only after zero syntax, identity, presenter, or channel conflicts may locked rooms skip channel/presenter presence.
  if (isSecret === true) {
    return { ok: false, code: 'huya-room-locked' }
  }
  if (presenterUid === null) {
    return { ok: false, code: 'huya-room-invalid' }
  }
  if (channelPair === null) {
    return { ok: false, code: 'huya-send-channel-unavailable' }
  }
  return {
    ok: true,
    room: {
      room: expectedRoom,
      presenterUid,
      topSid: channelPair.topSid,
      subSid: channelPair.subSid,
      isSecret: false,
    },
  }
}

async function toBytes(data: unknown): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
  throw Object.assign(new Error('Unexpected WebSocket payload'), { code: 'huya-invalid-payload' })
}

export interface HuyaMessageSenderDependencies {
  proxy: ProxyConfig
  cookieHeader: (url: string) => Promise<string>
  /** Production atomic credential snapshot across both checkLogin and cdnws send scopes. */
  readCredentials?: () => Promise<HuyaSendCredentialSnapshot>
  /** Sync credential generation probe (not bumped by metadata-only nickname persistence). */
  currentCredentialRevision?: () => number
  /** Ordered account/epoch invalidation hook wired to main features.publish. */
  onAccountChange?: (event: { accountEpoch: number }) => void
  /** Fire-and-forget conditional persistence for verified public display nicknames. */
  onVerifiedNickname?: (uid: string, nickname: string, credentialRevision: number) => Promise<boolean> | void
  /** Disable public user.huya.com profile lookup (e.g. offline fixtures). */
  disablePublicProfileLookup?: boolean
  isLoginBusy?: () => boolean
  network?: () => NetworkContext
  fetchImpl?: typeof fetch
  resolve?: Resolver
  createSocket?: (url: string) => WebSocketLike
  now?: () => number
  userAgent?: string
}

interface EvaluatedCredentials {
  checkLoginHeader: string
  sendHeader: string
  hasCheckAuth: boolean
  cookieUid: string | null
  authenticationKey: string | null
  scopeTrusted: boolean
  wsCookie: string
  wsCookieTooLarge: boolean
  sendReady: boolean
  expiresAtMs: number | null
  credentialRevision: number
  savedIdentity?: HuyaSendCredentialSnapshot['savedIdentity']
}

interface ReadingStateResult {
  state: HuyaSendState
  committedAuthGeneration: number
  committedCredentialRevision: number
  committedExpiresAtMs: number | null
  selfRevokedExpired?: boolean
  nicknamePromise?: Promise<void>
}

interface ReadingStateOwner {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  controller: AbortController
  promise: Promise<ReadingStateResult>
}

interface VerifiedSessionEntry {
  uid: string
  accountEpoch: number
  revision: number
  authGeneration: number
  credentialRevision: number
  authentication: string
  effectiveExpiresAt: number
  normalizedUserName?: string
}

interface LastAuthenticatedEntry {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  effectiveExpiresAt: number
  value: HuyaSendState
}

export interface HuyaNormalPrivilegeSnapshot {
  roomBadgeId: bigint
  usingBadgeId: bigint
  badges: readonly HuyaBadgeInfo[]
  fansSignCode: number
  fansSignPos: number
  fansSignFlag: bigint
}

/** Bounded 64-bit bitmask check for Huya daily fans sign-in (`iPos` is 1-based day index). */
export function isHuyaFansSignedToday(code: number, pos: number, signInFlag: bigint): boolean {
  if (code !== 0 || !Number.isInteger(pos) || pos < 1 || pos > 64) return false
  const mask = 1n << BigInt(pos - 1)
  return (BigInt.asUintN(64, signInFlag) & mask) !== 0n
}

export function buildHuyaNormalRoomColorPalette(
  room: string,
  privileges: HuyaNormalPrivilegeSnapshot,
  checkedAt: number,
): DanmakuColorPalette {
  const normalBadge = privileges.roomBadgeId > 0n
    ? privileges.badges.find(item => item.badgeId === privileges.roomBadgeId)
    : undefined
  const usingBadge = privileges.usingBadgeId > 0n
    ? privileges.badges.find(item => item.badgeId === privileges.usingBadgeId)
    : undefined
  const mergeUsing = usingBadge?.badgeCate === 1
  const badgeLevel = mergeUsing
    ? Math.max(normalBadge?.badgeLevel ?? 0, usingBadge.badgeLevel)
    : (normalBadge?.badgeLevel ?? 0)
  const sfFlag = mergeUsing
    ? Math.max(normalBadge?.sfFlag ?? 0, usingBadge.sfFlag)
    : (normalBadge?.sfFlag ?? 0)
  const sfVariety = mergeUsing
    ? Math.max(normalBadge?.sfVariety ?? 0, usingBadge.sfVariety)
    : (normalBadge?.sfVariety ?? 0)
  const vFlag = mergeUsing
    ? Math.max(normalBadge?.vFlag ?? 0, usingBadge.vFlag)
    : (normalBadge?.vFlag ?? 0)
  const isSuperFansPlus = sfVariety === 1
  const signedToday = isHuyaFansSignedToday(privileges.fansSignCode, privileges.fansSignPos, privileges.fansSignFlag)

  const options: DanmakuColorOption[] = HUYA_NORMAL_COLOR_DEFINITIONS.map(def => {
    let unlocked = false
    if (def.kind === 'default') unlocked = true
    else if (def.kind === 'badge') unlocked = badgeLevel >= (def.minLevel ?? 1) || isSuperFansPlus
    else if (def.kind === 'signin') unlocked = signedToday || isSuperFansPlus
    else if (def.kind === 'superfans') unlocked = sfFlag > 0 || vFlag === 1 || isSuperFansPlus
    else if (def.kind === 'superfans-plus') unlocked = isSuperFansPlus
    return {
      value: def.value,
      name: def.name,
      hex: def.hex,
      unlocked,
      group: def.group,
      ...(!unlocked && def.lockedHint ? { hint: def.lockedHint } : {}),
    }
  })

  return {
    platform: 'huya',
    room,
    verified: true,
    defaultColor: HUYA_DEFAULT_COLOR,
    options,
    checkedAt,
  }
}

interface HuyaMatchMedalConfig {
  matchId: number
  colors: Array<{ color: number; requiredLevel: number }>
}

export function parseHuyaTeamMedalConfig(raw: unknown): HuyaMatchMedalConfig | null {
  const root = record(raw)
  if (root.status !== 200) return null
  const data = record(root.data)
  const matchId = typeof data.matchId === 'number' && Number.isSafeInteger(data.matchId) && data.matchId > 0
    ? data.matchId
    : typeof data.matchId === 'string' && /^[1-9]\d{0,15}$/.test(data.matchId)
      ? Number(data.matchId)
      : 0
  if (!Number.isSafeInteger(matchId) || matchId <= 0) return null
  const colourLevelInfo = record(data.colourLevelInfo)
  const entries: Array<{ color: number; requiredLevel: number }> = []
  const seen = new Set<number>()
  for (const [rawKey, rawLevel] of Object.entries(colourLevelInfo)) {
    if (entries.length >= 32) break
    if (!/^\d{1,8}$/.test(rawKey)) continue
    const color = Number(rawKey)
    if (!isValidRgb24Color(color) || seen.has(color)) continue
    const requiredLevel = typeof rawLevel === 'number' && Number.isSafeInteger(rawLevel) && rawLevel >= 0
      ? rawLevel
      : typeof rawLevel === 'string' && /^\d{1,4}$/.test(rawLevel)
        ? Number(rawLevel)
        : null
    if (requiredLevel === null) continue
    seen.add(color)
    entries.push({ color, requiredLevel })
  }
  if (entries.length === 0) return null
  entries.sort((a, b) => (a.requiredLevel !== b.requiredLevel ? a.requiredLevel - b.requiredLevel : a.color - b.color))
  return { matchId, colors: entries }
}

type HuyaTeamMedalConfigResult =
  | { kind: 'match'; config: HuyaMatchMedalConfig }
  | { kind: 'not-match' }
  | { kind: 'error' }

function classifyHuyaTeamMedalConfig(raw: unknown): HuyaTeamMedalConfigResult {
  if (!isPlainObject(raw)) return { kind: 'error' }
  const root = record(raw)
  if (root.status !== 200) return { kind: 'error' }
  if (root.data === null || root.data === undefined) return { kind: 'not-match' }
  if (!isPlainObject(root.data)) return { kind: 'error' }
  const data = record(root.data)
  const rawMatchId = data.matchId
  const noMatch = rawMatchId === undefined || rawMatchId === null || rawMatchId === 0 || rawMatchId === '0' || rawMatchId === ''
  if (noMatch) return { kind: 'not-match' }
  const config = parseHuyaTeamMedalConfig(raw)
  return config ? { kind: 'match', config } : { kind: 'error' }
}

export function parseHuyaUserTeamMedalLevel(raw: unknown): number | null {
  const root = record(raw)
  if (root.status !== 200) return null
  const data = root.data
  const list: unknown[] = Array.isArray(data)
    ? data
    : isPlainObject(data)
      ? (Array.isArray(data.list)
        ? data.list
        : Array.isArray(data.medalList)
          ? data.medalList
          : Array.isArray(data.userTeamMedalList)
            ? data.userTeamMedalList
            : [data])
      : []
  let maxLevel = 0
  for (const rawItem of list.slice(0, 128)) {
    const item = record(rawItem)
    const candidate = item.level ?? item.iLevel ?? item.badgeLevel ?? item.medalLevel
    const parsed = typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : typeof candidate === 'string' && /^\d{1,4}$/.test(candidate)
        ? Number(candidate)
        : 0
    if (parsed > maxLevel) maxLevel = parsed
  }
  return maxLevel
}

interface CachedColorPaletteEntry {
  room: string
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  expiresAt: number
  palette: DanmakuColorPalette
}

interface CachedStateEntry {
  authentication: string
  revision: number
  authGeneration: number
  credentialRevision: number
  expiresAt: number
  value: HuyaSendState
}

export class HuyaMessageSender {
  private readonly lifetime = new AbortController()
  private readonly echoSecret = randomBytes(32)
  private active: AbortController | null = null
  private revision = 0
  private authGeneration = 0
  private accountEpoch = 1
  private requestCounter = 0
  private nextAllowedAt: number | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private lastVerifiedFingerprint: string | null = null
  private verified: VerifiedSessionEntry | null = null
  private lastAuthenticated: LastAuthenticatedEntry | null = null
  private verifiedNicknameCache: { authentication: string; uid: string; nickname: string } | null = null
  private cachedState: CachedStateEntry | null = null
  private readingState: ReadingStateOwner | null = null
  private activeNicknameEnhancement: AbortController | null = null
  private readonly colorPalettes = new Map<string, CachedColorPaletteEntry>()
  private readonly activeColorReads = new Set<AbortController>()

  constructor(private readonly deps: HuyaMessageSenderDependencies) {
    this.now = deps.now ?? Date.now
    this.userAgent = deps.userAgent ?? USER_AGENT
  }

  currentAccountEpoch(): number {
    return this.accountEpoch
  }

  private currentCredentialRevision(): number {
    return this.deps.currentCredentialRevision ? this.deps.currentCredentialRevision() : 0
  }

  private isCredentialRevisionCurrent(expected: number): boolean {
    return !this.deps.currentCredentialRevision || this.deps.currentCredentialRevision() === expected
  }

  private currentNextAllowedAt(): number | null {
    return this.nextAllowedAt !== null && this.nextAllowedAt > this.now() ? this.nextAllowedAt : null
  }

  private deriveEchoKeyFor(room: string, accountEpoch: number, uid: string, rawMessageId: unknown): string | undefined {
    const bareRoom = normalizeHuyaBareRoom(room)
    const msgId = sanitizeHuyaMessageId(rawMessageId)
    if (!bareRoom || !msgId || !validUid(uid) || !Number.isSafeInteger(accountEpoch) || accountEpoch < 1) return undefined
    return createHmac('sha256', this.echoSecret)
      .update(`${bareRoom}\0${accountEpoch}\0${uid}\0${msgId}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url')
  }

  /**
   * Synchronous verified session view for live receive decoding.
   * Bound by revision, authGeneration, credentialRevision, login busy state, and effective cookie expiry.
   */
  verifiedIdentity(): HuyaVerifiedIdentity | null {
    const entry = this.verified
    if (!entry) return null
    if (entry.revision !== this.revision
      || entry.authGeneration !== this.authGeneration
      || entry.accountEpoch !== this.accountEpoch
      || this.deps.isLoginBusy?.()
      || !this.isCredentialRevisionCurrent(entry.credentialRevision)
      || this.now() >= entry.effectiveExpiresAt) {
      return null
    }
    return {
      uid: entry.uid,
      accountEpoch: entry.accountEpoch,
      deriveEchoKey: (room: string, rawMessageId: unknown) => this.deriveEchoKeyFor(room, entry.accountEpoch, entry.uid, rawMessageId),
    }
  }

  private revokeAuth(options: { bumpEpoch?: boolean; abortActiveSend?: boolean; skipOwner?: ReadingStateOwner } = {}): void {
    this.cachedState = null
    this.lastAuthenticated = null
    this.verified = null
    this.verifiedNicknameCache = null
    this.lastVerifiedFingerprint = null
    this.activeNicknameEnhancement?.abort()
    this.activeNicknameEnhancement = null
    this.colorPalettes.clear()
    for (const controller of this.activeColorReads) controller.abort()
    this.activeColorReads.clear()
    if (this.readingState && this.readingState !== options.skipOwner) {
      this.readingState.controller.abort()
      this.readingState = null
    }
    this.authGeneration++
    if (options.bumpEpoch) {
      this.accountEpoch++
      try { this.deps.onAccountChange?.({ accountEpoch: this.accountEpoch }) } catch { /* Ignore observer errors. */ }
    }
    if (options.abortActiveSend) {
      this.active?.abort()
    }
  }

  /** Called before and after account transitions, including logout/import while sending. */
  invalidate(): void {
    this.revision++
    this.revokeAuth({ bumpEpoch: true, abortActiveSend: true })
  }

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
  }

  private signal(parent?: AbortSignal, timeoutMs = TIMEOUT_MS): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs), ...(parent ? [parent] : [])])
  }

  private singleRouteNetwork(): NetworkContext {
    const context = this.deps.network?.() ?? networkContext('huya')
    return {
      route: async raw => {
        const route = routeCandidates(await context.route(raw)).find(item => item.kind !== 'unsupported')
        return route ?? { kind: 'unsupported' }
      },
    }
  }

  private async header(url: string, signal: AbortSignal): Promise<string> {
    const result = await abortable(this.deps.cookieHeader(url), signal)
    parseCookies(result)
    return result
  }

  private evaluateSendHeader(
    checkLoginHeader: string,
    sendHeader: string,
    scopeTrusted: boolean,
    hasCheckAuth: boolean,
    expiresAtMs: number | null,
  ): { wsCookie: string; wsCookieTooLarge: boolean; sendReady: boolean } {
    if (!hasCheckAuth || !scopeTrusted || !sendHeader) {
      return { wsCookie: '', wsCookieTooLarge: false, sendReady: false }
    }
    const wsCookie = buildHuyaWsCookieHeader(sendHeader)
    const wsCookieTooLarge = Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES
    const expired = expiresAtMs !== null && this.now() >= expiresAtMs
    const sendReady = !expired
      && !wsCookieTooLarge
      && hasAuthentication(wsCookie)
      && authenticationFingerprint(wsCookie) === authenticationFingerprint(checkLoginHeader)
    return { wsCookie, wsCookieTooLarge, sendReady }
  }

  private async loadCredentialSnapshot(signal: AbortSignal, includeSendScope: boolean): Promise<EvaluatedCredentials> {
    if (this.deps.readCredentials) {
      const snap = await abortable(this.deps.readCredentials(), signal)
      parseCookies(snap.checkLoginHeader)
      if (snap.sendHeader) parseCookies(snap.sendHeader)
      const expired = snap.expiresAtMs !== null && this.now() >= snap.expiresAtMs
      const hasCheckAuth = !expired && snap.hasCheckAuth && hasAuthentication(snap.checkLoginHeader)
      const authenticationKey = hasCheckAuth ? authenticationFingerprint(snap.checkLoginHeader) : null
      const evaluated = this.evaluateSendHeader(
        snap.checkLoginHeader,
        snap.sendHeader,
        snap.scopeTrusted && snap.hasSendAuth,
        hasCheckAuth,
        snap.expiresAtMs,
      )
      return {
        checkLoginHeader: snap.checkLoginHeader,
        sendHeader: snap.sendHeader,
        hasCheckAuth,
        cookieUid: snap.cookieUid ?? cookieUid(snap.checkLoginHeader) ?? null,
        authenticationKey,
        scopeTrusted: snap.scopeTrusted,
        wsCookie: evaluated.wsCookie,
        wsCookieTooLarge: evaluated.wsCookieTooLarge,
        sendReady: evaluated.sendReady,
        expiresAtMs: snap.expiresAtMs,
        credentialRevision: snap.credentialRevision,
        savedIdentity: snap.savedIdentity,
      }
    }
    const credentialRevision = this.currentCredentialRevision()
    const checkLoginHeader = await this.header(CHECK_LOGIN_URL, signal)
    const hasCheckAuth = hasAuthentication(checkLoginHeader)
    const authenticationKey = hasCheckAuth ? authenticationFingerprint(checkLoginHeader) : null
    const sendHeader = includeSendScope && hasCheckAuth ? await this.header(SEND_COOKIE_URL, signal) : ''
    const evaluated = includeSendScope
      ? this.evaluateSendHeader(checkLoginHeader, sendHeader, true, hasCheckAuth, null)
      : { wsCookie: '', wsCookieTooLarge: false, sendReady: false }
    return {
      checkLoginHeader,
      sendHeader,
      hasCheckAuth,
      cookieUid: cookieUid(checkLoginHeader) ?? null,
      authenticationKey,
      scopeTrusted: true,
      wsCookie: evaluated.wsCookie,
      wsCookieTooLarge: evaluated.wsCookieTooLarge,
      sendReady: evaluated.sendReady,
      expiresAtMs: null,
      credentialRevision,
    }
  }

  private async request(url: string, signal: AbortSignal, cookie?: string): Promise<Response> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Referer: `${ORIGIN}/`,
      Accept: cookie ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(cookie ? { Cookie: cookie } : {}),
    }
    const target = new URL(url)
    const work = safeFetch(url, { ...this.deps.proxy, hosts: [target.hostname], maxRedirects: 0 }, {
      method: 'GET',
      headers,
      signal,
      network: this.singleRouteNetwork(),
      fetchImpl: this.deps.fetchImpl,
      resolve: this.deps.resolve,
    })
    void work.then(result => { if (signal.aborted) cancelBody(result.response) }, () => {})
    const result = await abortable(work, signal)
    if (result.finalUrl.href !== url) {
      cancelBody(result.response)
      throw Object.assign(new Error('Unexpected action destination'), { code: 'huya-unexpected-destination' })
    }
    return result.response
  }

  private async requestPublicProfile(url: string, init: RequestInit): Promise<Response> {
    const target = new URL(url)
    if (target.protocol !== 'https:' || target.hostname !== 'user.huya.com' || target.pathname !== '/user/getUserInfo'
      || target.port || target.username || target.password || !/^[1-9]\d{0,19}$/.test(target.searchParams.get('uid') ?? '')) {
      throw Object.assign(new Error('Unexpected public profile destination'), { code: 'huya-unexpected-destination' })
    }
    const signal = init.signal ?? this.lifetime.signal
    const work = safeFetch(url, { ...this.deps.proxy, hosts: ['user.huya.com'], maxRedirects: 0 }, {
      method: 'GET',
      headers: {
        'User-Agent': this.userAgent,
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      manualRedirect: true,
      signal,
      network: this.singleRouteNetwork(),
      fetchImpl: this.deps.fetchImpl,
      resolve: this.deps.resolve,
    })
    void work.then(result => { if (signal.aborted) cancelBody(result.response) }, () => {})
    const result = await abortable(work, signal)
    if (result.finalUrl.href !== url) {
      cancelBody(result.response)
      throw Object.assign(new Error('Unexpected public profile destination'), { code: 'huya-unexpected-destination' })
    }
    return result.response
  }

  /**
   * Independent cancellable nickname probe sharing ONE single 3s budget across both
   * checkUserNick and getUserInfo (never inherits auth timeout and never falls back to raw userName).
   */
  private async probePublicNickname(
    header: string,
    uid: string,
    rawUserName: unknown,
    ownerSignal: AbortSignal,
  ): Promise<string | undefined> {
    const controller = new AbortController()
    this.activeNicknameEnhancement?.abort()
    this.activeNicknameEnhancement = controller
    const startedAt = this.now()
    const deadline = startedAt + NICKNAME_LOOKUP_TIMEOUT_MS
    const budget = AbortSignal.timeout(NICKNAME_LOOKUP_TIMEOUT_MS)
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ownerSignal,
      controller.signal,
      budget,
    ])
    try {
      try {
        const response = await this.request(CHECK_NICK_URL, signal, header)
        if (response.ok) {
          const payload = record(await readPayload(response, signal))
          const found = distinctHuyaNickname(payload.userNick, rawUserName)
          if (found) return found
        } else {
          cancelBody(response)
        }
      } catch {
        if (signal.aborted) return undefined
      }
      const remainingMs = deadline - this.now()
      if (!this.deps.disablePublicProfileLookup && !signal.aborted && remainingMs > 0) {
        const profile = await fetchHuyaPublicProfile(
          uid,
          (url, init) => this.requestPublicProfile(url, init),
          signal,
          remainingMs,
        )
        const found = distinctHuyaNickname(profile.nickname, rawUserName)
        if (found) return found
      }
      return undefined
    } catch {
      return undefined
    } finally {
      if (this.activeNicknameEnhancement === controller) this.activeNicknameEnhancement = null
    }
  }

  private async checkLoginIdentity(header: string, signal: AbortSignal) {
    const response = await this.request(CHECK_LOGIN_URL, signal, header)
    if (!response.ok) {
      cancelBody(response)
      throw Object.assign(new Error('Identity unavailable'), { code: 'huya-identity-http-error', status: response.status })
    }
    const raw = record(await readPayload(response, signal))
    const parsed = parseLoginIdentity('huya', raw)
    if (parsed.status === 'authenticated') {
      const expectedCookieUid = cookieUid(header)
      if (!expectedCookieUid || parsed.uid !== expectedCookieUid) {
        return {
          status: 'anonymous' as const,
          detail: { status: response.status, code: 'huya-uid-mismatch' },
        }
      }
      const nickname = distinctHuyaNickname(parsed.nickname, raw.userName)
      return {
        status: 'authenticated' as const,
        uid: parsed.uid!,
        ...(nickname ? { nickname } : {}),
        rawUserName: raw.userName,
        normalizedUserName: normalizeHuyaLoginName(raw.userName),
      }
    }
    return {
      status: parsed.status,
      detail: { status: response.status, code: `huya-identity-${parsed.status}` },
    }
  }

  private stampState(value: HuyaSendState): HuyaSendState {
    // Preserve the snapshot's own verified accountEpoch; never stamp a stale state with a newer epoch.
    return {
      ...structuredClone(value),
      nextAllowedAt: this.currentNextAllowedAt(),
    }
  }

  async state(parent?: AbortSignal, refresh = false): Promise<HuyaSendState> {
    const signal = this.signal(parent)
    const busy = (): HuyaSendState => ({
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      accountEpoch: this.accountEpoch,
      nextAllowedAt: this.currentNextAllowedAt(),
      message: '正在重新登录虎牙',
    })
    let snapshot: EvaluatedCredentials | null = null
    let revision = this.revision
    let authGeneration = this.authGeneration
    try {
      if (this.deps.isLoginBusy?.()) return busy()
      snapshot = await this.loadCredentialSnapshot(signal, true)
      if (this.deps.isLoginBusy?.()) return busy()
      if (revision !== this.revision || signal.aborted) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (!snapshot.hasCheckAuth || !snapshot.authenticationKey) {
        const hadVerified = Boolean(this.verified || this.lastVerifiedFingerprint)
        const result: HuyaSendState = snapshot.cookieUid
          ? {
              loggedIn: false,
              canSend: false,
              loginState: 'expired',
              accountEpoch: this.accountEpoch,
              nextAllowedAt: this.currentNextAllowedAt(),
              message: '虎牙登录凭据已过期，请重新登录',
              detail: diagnosticDetails({ code: 'huya-send-cookie-unavailable' }),
            }
          : {
              loggedIn: false,
              canSend: false,
              loginState: 'signed-out',
              accountEpoch: this.accountEpoch,
              nextAllowedAt: this.currentNextAllowedAt(),
              message: '登录虎牙后可发送弹幕',
            }
        if (hadVerified || this.cachedState || this.lastAuthenticated || this.readingState) {
          this.revokeAuth({ bumpEpoch: hadVerified })
          result.accountEpoch = this.accountEpoch
        }
        return result
      }

      const authenticationKey = snapshot.authenticationKey
      if (this.lastVerifiedFingerprint && this.lastVerifiedFingerprint !== authenticationKey) {
        this.revokeAuth({ bumpEpoch: true })
      }
      revision = this.revision
      authGeneration = this.authGeneration

      const cached = this.cachedState
      if (!refresh
        && cached
        && cached.authentication === authenticationKey
        && cached.revision === revision
        && cached.authGeneration === authGeneration
        && cached.credentialRevision === snapshot.credentialRevision
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && this.now() < cached.expiresAt
        && (!cached.value.canSend || (
          snapshot.sendReady
          && (snapshot.expiresAtMs === null || this.now() < snapshot.expiresAtMs)
          && this.verified !== null
          && this.verified.authGeneration === authGeneration
          && this.verified.accountEpoch === cached.value.accountEpoch
        ))) {
        return this.stampState(cached.value)
      }

      let reading = this.readingState
      if (!reading
        || reading.authentication !== authenticationKey
        || reading.revision !== revision
        || reading.authGeneration !== authGeneration
        || reading.credentialRevision !== snapshot.credentialRevision) {
        reading?.controller.abort()
        const controller = new AbortController()
        const sharedSignal = this.signal(controller.signal)
        const owner: ReadingStateOwner = {
          authentication: authenticationKey,
          revision,
          authGeneration,
          credentialRevision: snapshot.credentialRevision,
          controller,
          promise: Promise.resolve() as unknown as Promise<ReadingStateResult>,
        }
        const capturedSnapshot = snapshot
        const promise = this.readStateOwner(capturedSnapshot, sharedSignal, owner).finally(() => {
          if (this.readingState === owner) this.readingState = null
        })
        owner.promise = promise
        this.readingState = owner
        reading = owner
      }

      // Only the core checkLogin verification shares the auth timeout signal.
      const core = await abortable(reading.promise, signal)
      if (core.nicknamePromise) {
        // Optional nickname probe runs strictly under its own shared 3s budget, never under auth TIMEOUT_MS.
        try {
          if (parent) await abortable(core.nicknamePromise, parent)
          else await core.nicknamePromise
        } catch {
          if (parent?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        }
      }
      if (this.deps.isLoginBusy?.()) return busy()
      if (parent?.aborted || this.lifetime.signal.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      }
      if (revision !== this.revision) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      // Preserve structured expired committed by THIS readingState owner itself.
      if (core.selfRevokedExpired) {
        return this.stampState(core.state)
      }
      if (core.state.loggedIn && core.state.canSend) {
        // Re-verify authGeneration, credentialRevision, verified identity, and expiry before returning canSend=true.
        const stillValid = core.committedAuthGeneration === this.authGeneration
          && this.isCredentialRevisionCurrent(core.committedCredentialRevision)
          && (core.committedExpiresAtMs === null || this.now() < core.committedExpiresAtMs)
          && this.verified !== null
          && this.verified.authGeneration === core.committedAuthGeneration
          && this.verified.accountEpoch === core.state.accountEpoch
        if (!stillValid) {
          return {
            loggedIn: false,
            canSend: false,
            loginState: 'unavailable',
            accountEpoch: this.accountEpoch,
            nextAllowedAt: this.currentNextAllowedAt(),
            message: '虎牙账号状态已变更，请刷新账号',
            detail: diagnosticDetails({ code: 'huya-account-changed' }),
          }
        }
      }
      return this.stampState(core.state)
    } catch (error) {
      if (this.deps.isLoginBusy?.()) return busy()
      const classified = classifyHuyaFailure(error, 'state')
      const last = this.lastAuthenticated
      if (!refresh
        && !parent?.aborted
        && classified.transientForStateFallback
        && snapshot
        && snapshot.hasCheckAuth
        && snapshot.authenticationKey
        && snapshot.sendReady
        && (snapshot.expiresAtMs === null || this.now() < snapshot.expiresAtMs)
        && last
        && last.authentication === snapshot.authenticationKey
        && last.revision === this.revision
        && last.authGeneration === this.authGeneration
        && last.credentialRevision === snapshot.credentialRevision
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && this.verified !== null
        && this.verified.authGeneration === this.authGeneration
        && this.verified.accountEpoch === last.value.accountEpoch
        && this.now() < last.effectiveExpiresAt) {
        return this.stampState(last.value)
      }
      // Waiters never write shared cache state; only return the classified result locally.
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '暂时无法核对虎牙账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(classified.detail),
      }
    }
  }

  private async readStateOwner(
    snapshot: EvaluatedCredentials,
    signal: AbortSignal,
    owner: ReadingStateOwner,
  ): Promise<ReadingStateResult> {
    const isOwnerCurrent = (): boolean =>
      this.readingState === owner
      && owner.revision === this.revision
      && owner.authGeneration === this.authGeneration
      && !signal.aborted
      && !this.deps.isLoginBusy?.()
      && this.isCredentialRevisionCurrent(owner.credentialRevision)

    const identity = await this.checkLoginIdentity(snapshot.checkLoginHeader, signal)
    if (!isOwnerCurrent()) {
      throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
    }

    if (identity.status === 'anonymous') {
      // Preserve structured expired result BEFORE revoking other in-flight work.
      const hadVerified = Boolean(this.verified || this.lastVerifiedFingerprint)
      const expiredResult: HuyaSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'expired',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '虎牙登录状态已失效，请重新登录',
        detail: diagnosticDetails(identity.detail),
      }
      this.revokeAuth({ bumpEpoch: hadVerified, skipOwner: owner })
      expiredResult.accountEpoch = this.accountEpoch
      return {
        state: expiredResult,
        committedAuthGeneration: this.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
        selfRevokedExpired: true,
      }
    }

    if (identity.status !== 'authenticated') {
      const unavailableResult: HuyaSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        message: '暂时无法确认虎牙账号状态，请刷新后重试',
        detail: diagnosticDetails(identity.detail),
      }
      if (isOwnerCurrent()) {
        this.cachedState = {
          authentication: owner.authentication,
          revision: owner.revision,
          authGeneration: owner.authGeneration,
          credentialRevision: owner.credentialRevision,
          value: unavailableResult,
          expiresAt: this.now() + STATE_FAILURE_CACHE_MS,
        }
      }
      return {
        state: unavailableResult,
        committedAuthGeneration: owner.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
      }
    }

    const uid = identity.uid
    const cachedNick = this.verifiedNicknameCache?.authentication === owner.authentication
      && this.verifiedNicknameCache.uid === uid
      ? distinctHuyaNickname(this.verifiedNicknameCache.nickname, identity.rawUserName)
      : undefined
    const savedNick = snapshot.savedIdentity?.nicknameVerified === true
      && snapshot.savedIdentity.uid === uid
      ? distinctHuyaNickname(snapshot.savedIdentity.username, identity.rawUserName)
      : undefined
    let nickname = identity.nickname ?? cachedNick ?? savedNick

    const now = this.now()
    const sendReady = snapshot.sendReady && (snapshot.expiresAtMs === null || now < snapshot.expiresAtMs)

    if (!sendReady) {
      const hadVerified = Boolean(this.verified || this.lastVerifiedFingerprint)
      const restrictedResult: HuyaSendState = {
        loggedIn: true,
        canSend: false,
        loginState: 'authenticated',
        accountEpoch: this.accountEpoch,
        nextAllowedAt: this.currentNextAllowedAt(),
        uid,
        ...(nickname ? { nickname } : {}),
        message: '虎牙发送凭据未通过域名作用域校验或不完整，请使用内置登录、浏览器数据库导入或 Netscape/完整 JSON 导入后重试',
        detail: diagnosticDetails({ code: snapshot.wsCookieTooLarge ? 'huya-cookie-too-large' : 'huya-send-cookie-unavailable' }),
      }
      if (hadVerified) {
        this.revokeAuth({ bumpEpoch: true, skipOwner: owner })
        restrictedResult.accountEpoch = this.accountEpoch
      } else if (isOwnerCurrent()) {
        this.cachedState = {
          authentication: owner.authentication,
          revision: owner.revision,
          authGeneration: owner.authGeneration,
          credentialRevision: owner.credentialRevision,
          value: restrictedResult,
          expiresAt: now + STATE_FAILURE_CACHE_MS,
        }
      }
      return {
        state: restrictedResult,
        committedAuthGeneration: owner.authGeneration,
        committedCredentialRevision: owner.credentialRevision,
        committedExpiresAtMs: snapshot.expiresAtMs,
      }
    }

    // Core auth succeeded: commit verified identity & cache FIRST before any optional nickname enhancement.
    const verifiedExpiresAt = Math.min(now + VERIFIED_IDENTITY_MAX_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
    const graceExpiresAt = Math.min(now + LAST_AUTHENTICATED_GRACE_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
    const readyResult: HuyaSendState = {
      loggedIn: true,
      canSend: true,
      loginState: 'authenticated',
      accountEpoch: this.accountEpoch,
      nextAllowedAt: this.currentNextAllowedAt(),
      uid,
      ...(nickname ? { nickname } : {}),
      message: '可发送普通文字弹幕',
    }
    this.lastVerifiedFingerprint = owner.authentication
    this.verified = {
      uid,
      accountEpoch: this.accountEpoch,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      credentialRevision: owner.credentialRevision,
      authentication: owner.authentication,
      effectiveExpiresAt: verifiedExpiresAt,
      normalizedUserName: identity.normalizedUserName,
    }
    this.lastAuthenticated = {
      authentication: owner.authentication,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      credentialRevision: owner.credentialRevision,
      effectiveExpiresAt: graceExpiresAt,
      value: structuredClone(readyResult),
    }
    this.cachedState = {
      authentication: owner.authentication,
      revision: owner.revision,
      authGeneration: owner.authGeneration,
      credentialRevision: owner.credentialRevision,
      value: structuredClone(readyResult),
      expiresAt: now + STATE_CACHE_MS,
    }
    let nicknamePromise: Promise<void> | undefined
    if (nickname) {
      this.verifiedNicknameCache = { authentication: owner.authentication, uid, nickname }
    } else {
      // Independent shared 3s nickname probe; never runs under auth TIMEOUT_MS and never degrades committed auth.
      nicknamePromise = this.probePublicNickname(snapshot.checkLoginHeader, uid, identity.rawUserName, owner.controller.signal).then(probed => {
        if (probed
          && owner.revision === this.revision
          && owner.authGeneration === this.authGeneration
          && !this.deps.isLoginBusy?.()
          && this.isCredentialRevisionCurrent(owner.credentialRevision)) {
          readyResult.nickname = probed
          this.verifiedNicknameCache = { authentication: owner.authentication, uid, nickname: probed }
          if (this.cachedState?.authentication === owner.authentication
            && this.cachedState.revision === owner.revision
            && this.cachedState.authGeneration === owner.authGeneration) {
            this.cachedState.value = structuredClone(readyResult)
          }
          if (this.lastAuthenticated?.authentication === owner.authentication
            && this.lastAuthenticated.revision === owner.revision
            && this.lastAuthenticated.authGeneration === owner.authGeneration) {
            this.lastAuthenticated.value = structuredClone(readyResult)
          }
          void Promise.resolve(this.deps.onVerifiedNickname?.(uid, probed, owner.credentialRevision)).catch(() => {})
        }
      }).catch(() => {})
    }

    return {
      state: readyResult,
      committedAuthGeneration: owner.authGeneration,
      committedCredentialRevision: owner.credentialRevision,
      committedExpiresAtMs: snapshot.expiresAtMs,
      ...(nicknamePromise ? { nicknamePromise } : {}),
    }
  }

  private nextRequestId(): number {
    this.requestCounter = this.requestCounter >= 0x7fff_fffe ? 1 : this.requestCounter + 1
    return this.requestCounter
  }

  private getFreshVerifiedColorPalette(
    bareRoom: string,
    authentication: string,
    revision: number,
    authGeneration: number,
    credentialRevision: number,
  ): DanmakuColorPalette | null {
    const cached = this.colorPalettes.get(bareRoom)
    if (!cached) return null
    if (
      cached.room !== bareRoom
      || cached.authentication !== authentication
      || cached.revision !== revision
      || cached.authGeneration !== authGeneration
      || cached.credentialRevision !== credentialRevision
      || !this.isCredentialRevisionCurrent(cached.credentialRevision)
      || this.now() >= cached.expiresAt
      || !cached.palette.verified
    ) {
      this.colorPalettes.delete(bareRoom)
      return null
    }
    return structuredClone(cached.palette)
  }

  private setVerifiedColorPalette(entry: CachedColorPaletteEntry): void {
    if (this.colorPalettes.size >= MAX_COLOR_PALETTES && !this.colorPalettes.has(entry.room)) {
      const oldest = this.colorPalettes.keys().next().value
      if (oldest !== undefined) this.colorPalettes.delete(oldest)
    }
    this.colorPalettes.set(entry.room, entry)
  }

  private async queryNormalPrivilegesOverWebSocket(
    params: { uid: bigint; cookie: string; guid: string; presenterUid: bigint },
    signal: AbortSignal,
    check: () => void,
  ): Promise<{ stage: 'verify-failed'; validate: number } | { stage: 'ok'; privileges: HuyaNormalPrivilegeSnapshot }> {
    check()
    const socket = this.deps.createSocket
      ? this.deps.createSocket(HUYA_WS_URL)
      : createNetworkSocket(HUYA_WS_URL, 'huya', {
        network: this.singleRouteNetwork(),
        resolve: this.deps.resolve,
        timeoutMs: WS_TIMEOUT_MS,
        webSocket: { maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: WS_MAX_FRAGMENTS },
      })
    socket.binaryType = 'arraybuffer'
    let settled = false
    let phase: 'connecting' | 'verifying' | 'querying' = 'connecting'
    let cleanupAbort = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }

    const badgeItemReqId = this.nextRequestId()
    const badgeListReqId = this.nextRequestId()
    const fansSignReqId = this.nextRequestId()

    let badgeItem: { badgeId: bigint } | null = null
    let badgeList: { usingBadgeId: bigint; badges: HuyaBadgeInfo[] } | null = null
    let fansSign: { code: number; pos: number; signInFlag: bigint } | null = null

    try {
      return await new Promise((resolve, reject) => {
        const fail = (error: unknown) => {
          if (settled) return
          settled = true
          clearTimer()
          reject(error instanceof Error ? error : Object.assign(new Error('Huya privilege query failed'), { code: 'huya-ws-error' }))
        }
        const finish = (result: { stage: 'verify-failed'; validate: number } | { stage: 'ok'; privileges: HuyaNormalPrivilegeSnapshot }) => {
          if (settled) return
          settled = true
          clearTimer()
          resolve(result)
        }
        const resetTimer = () => {
          clearTimer()
          timer = setTimeout(() => fail(Object.assign(new Error('Huya color query timeout'), { code: 'huya-send-timeout' })), WS_TIMEOUT_MS)
        }
        const onAbort = () => fail(Object.assign(new Error('Color query aborted'), { code: 'huya-send-aborted' }))
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        resetTimer()

        socket.addEventListener('open', () => {
          if (settled) return
          try {
            check()
            phase = 'verifying'
            resetTimer()
            socket.send(encodeHuyaVerifyCookieRequest({ uid: params.uid, cookie: params.cookie, guid: params.guid }))
          } catch (error) {
            fail(error)
          }
        })

        let queue = Promise.resolve()
        socket.addEventListener('message', (event: { data?: unknown }) => {
          if (settled) return
          queue = queue.then(async () => {
            if (settled) return
            const bytes = await toBytes(event.data)
            if (settled) return
            const frame = decodeHuyaSendFrame(bytes)
            if (frame.kind === 'other' || frame.kind === 'empty') return
            if (frame.kind === 'invalid') {
              fail(Object.assign(new Error('Invalid Huya response frame'), { code: 'huya-invalid-frame' }))
              return
            }
            if (phase === 'verifying') {
              if (frame.kind !== 'verify-cookie') return
              if (frame.validate !== 0) {
                finish({ stage: 'verify-failed', validate: frame.validate })
                return
              }
              check()
              phase = 'querying'
              resetTimer()
              socket.send(encodeHuyaGetBadgeItemRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                presenterUid: params.presenterUid,
                requestId: badgeItemReqId,
              }))
              socket.send(encodeHuyaQueryBadgeInfoListRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                requestId: badgeListReqId,
              }))
              socket.send(encodeHuyaGetFansSignRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                presenterUid: params.presenterUid,
                requestId: fansSignReqId,
              }))
              return
            }
            if (phase === 'querying') {
              if (frame.kind === 'badge-item' && frame.requestId === badgeItemReqId) {
                if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                  fail(Object.assign(new Error('Badge item RPC rejected'), { code: 'huya-ws-error' }))
                  return
                }
                badgeItem = { badgeId: frame.badgeId }
              } else if (frame.kind === 'badge-info-list' && frame.requestId === badgeListReqId) {
                if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                  fail(Object.assign(new Error('Badge list RPC rejected'), { code: 'huya-ws-error' }))
                  return
                }
                badgeList = { usingBadgeId: frame.usingBadgeId, badges: frame.badges }
              } else if (frame.kind === 'fans-sign' && frame.requestId === fansSignReqId) {
                if (!frame.hasResponse || (frame.frameworkCode !== undefined && frame.frameworkCode !== 0) || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
                  fail(Object.assign(new Error('Fans sign RPC rejected'), { code: 'huya-ws-error' }))
                  return
                }
                fansSign = { code: frame.code, pos: frame.pos, signInFlag: frame.signInFlag }
              }
              if (badgeItem && badgeList && fansSign) {
                finish({
                  stage: 'ok',
                  privileges: {
                    roomBadgeId: badgeItem.badgeId,
                    usingBadgeId: badgeList.usingBadgeId,
                    badges: badgeList.badges,
                    fansSignCode: fansSign.code,
                    fansSignPos: fansSign.pos,
                    fansSignFlag: fansSign.signInFlag,
                  },
                })
              }
            }
          }).catch(fail)
        })

        socket.addEventListener('error', () => fail(Object.assign(new Error('Huya WebSocket error'), { code: 'huya-ws-error' })))
        socket.addEventListener('close', () => fail(Object.assign(new Error('Huya WebSocket closed'), { code: 'huya-ws-closed' })))
      })
    } finally {
      clearTimer()
      cleanupAbort()
      try { socket.close() } catch { /* Socket teardown is idempotent. */ }
    }
  }

  /**
   * Read room-specific Huya danmaku color palette and unlock state (supporting both match rooms
   * and normal streamer rooms). Every authenticated call & cache write is bound to authGeneration,
   * credentialRevision, and expiry.
   */
  async getDanmakuColors(room: string, parent?: AbortSignal, refresh = false): Promise<DanmakuColorPalette> {
    if (!huyaMessageRoom(room)) {
      return buildDefaultDanmakuColorPalette('huya', String(room ?? ''), { notice: '虎牙房间号无效', checkedAt: this.now() })
    }
    const bareRoom = normalizeHuyaBareRoom(room)!
    if (this.deps.isLoginBusy?.()) {
      return buildDefaultDanmakuColorPalette('huya', room, { notice: '虎牙正在重新登录', checkedAt: this.now() })
    }
    const owner = new AbortController()
    this.activeColorReads.add(owner)
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    try {
      const sendState = await this.state(signal, false)
      if (!sendState.loggedIn || !sendState.canSend || !sendState.uid) {
        return buildDefaultDanmakuColorPalette('huya', room, { notice: sendState.message, checkedAt: this.now() })
      }
      const snapshot = await this.loadCredentialSnapshot(signal, true)
      const revision = this.revision
      const authGeneration = this.authGeneration
      const accountEpoch = this.accountEpoch
      const assertCurrent = () => {
        signal.throwIfAborted()
        if (
          revision !== this.revision
          || authGeneration !== this.authGeneration
          || accountEpoch !== this.accountEpoch
          || this.deps.isLoginBusy?.()
          || !this.isCredentialRevisionCurrent(snapshot.credentialRevision)
          || (snapshot.expiresAtMs !== null && this.now() >= snapshot.expiresAtMs)
        ) {
          throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
        }
      }
      assertCurrent()
      if (!snapshot.hasCheckAuth || !snapshot.authenticationKey || !snapshot.sendReady || !snapshot.wsCookie) {
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: '虎牙发送凭据未通过域名作用域校验或不完整，当前仅支持默认白色',
          checkedAt: this.now(),
        })
      }
      if (snapshot.cookieUid && snapshot.cookieUid !== sendState.uid) {
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: '虎牙账号状态已变更，请刷新后重试',
          checkedAt: this.now(),
        })
      }
      if (!refresh) {
        const cached = this.getFreshVerifiedColorPalette(
          bareRoom,
          snapshot.authenticationKey,
          revision,
          authGeneration,
          snapshot.credentialRevision,
        )
        if (cached) return cached
      }

      const pageResponse = await this.request(`${ORIGIN}/${bareRoom}`, signal)
      if (!pageResponse.ok) {
        cancelBody(pageResponse)
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: '暂时无法读取虎牙房间信息，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      const pageHtml = await readPlatformText(pageResponse, signal)
      assertCurrent()
      const parsedRoom = parseHuyaSendRoom(pageHtml, bareRoom)
      if (!parsedRoom.ok) {
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: parsedRoom.code === 'huya-room-locked' ? '虎牙房间已上锁' : '暂时无法确认虎牙房间信息，可点击刷新重试',
          checkedAt: this.now(),
        })
      }
      const roomInfo = parsedRoom.room

      // 1) Check public match-room team medal configuration (NEVER send cookies to this public endpoint).
      // Distinguish affirmative non-match responses from transient HTTP/network/server failures so a
      // failing match-room config probe never gets cached as a verified normal-room palette.
      let matchResult: HuyaTeamMedalConfigResult = { kind: 'error' }
      try {
        const configUrl = `${MATCH_MEDAL_CONFIG_URL}?pid=${roomInfo.presenterUid.toString()}`
        const configResp = await this.request(configUrl, signal)
        if (configResp.ok) {
          matchResult = classifyHuyaTeamMedalConfig(await readPayload(configResp, signal))
        } else {
          cancelBody(configResp)
          matchResult = { kind: 'error' }
        }
      } catch {
        matchResult = { kind: 'error' }
      }
      assertCurrent()

      if (matchResult.kind === 'error') {
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: '暂时无法确认虎牙赛事队徽配置，可点击刷新重试',
          checkedAt: this.now(),
        })
      }

      if (matchResult.kind === 'match') {
        const matchConfig = matchResult.config
        // Match room: acquire URL-scoped cookies strictly for the exact match.huya.com request URL.
        const medalUrl = `${MATCH_USER_MEDAL_LIST_URL}?matchId=${matchConfig.matchId}&pid=${roomInfo.presenterUid.toString()}`
        let matchHeader = ''
        try {
          matchHeader = await this.header(medalUrl, signal)
        } catch {
          matchHeader = ''
        }
        assertCurrent()
        const matchAuthValid = Boolean(
          matchHeader
          && hasAuthentication(matchHeader)
          && authenticationFingerprint(matchHeader) === snapshot.authenticationKey,
        )
        if (!matchAuthValid) {
          return {
            platform: 'huya',
            room,
            verified: false,
            defaultColor: HUYA_DEFAULT_COLOR,
            options: [
              { value: HUYA_DEFAULT_COLOR, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
              ...matchConfig.colors.map(item => ({
                value: item.color,
                name: `赛事 ${item.requiredLevel} 级`,
                hex: rgbIntToHex(item.color),
                unlocked: false,
                group: '赛事队徽',
                hint: '无法验证赛事队徽权限，请重新登录虎牙后重试',
              })),
            ],
            notice: '无法验证赛事队徽权限，当前仅支持默认白色',
            checkedAt: this.now(),
          }
        }
        const medalResp = await this.request(medalUrl, signal, matchHeader)
        if (!medalResp.ok) {
          cancelBody(medalResp)
          return buildDefaultDanmakuColorPalette('huya', room, {
            notice: '暂时无法读取赛事队徽等级，可点击刷新重试',
            checkedAt: this.now(),
          })
        }
        const userLevel = parseHuyaUserTeamMedalLevel(await readPayload(medalResp, signal))
        assertCurrent()
        if (userLevel === null) {
          return buildDefaultDanmakuColorPalette('huya', room, {
            notice: '未能验证赛事队徽等级，可点击刷新重试',
            checkedAt: this.now(),
          })
        }
        const checkedAt = this.now()
        const palette: DanmakuColorPalette = {
          platform: 'huya',
          room,
          verified: true,
          defaultColor: HUYA_DEFAULT_COLOR,
          options: [
            { value: HUYA_DEFAULT_COLOR, name: '默认白色', hex: '#ffffff', unlocked: true, group: '基础' },
            ...matchConfig.colors.map(item => {
              const unlocked = userLevel >= item.requiredLevel
              return {
                value: item.color,
                name: `赛事 Lv.${item.requiredLevel}`,
                hex: rgbIntToHex(item.color),
                unlocked,
                group: '赛事队徽',
                ...(!unlocked ? { hint: `需赛事队徽 ${item.requiredLevel} 级` } : {}),
              }
            }),
          ],
          checkedAt,
        }
        assertCurrent()
        this.setVerifiedColorPalette({
          room: bareRoom,
          authentication: snapshot.authenticationKey,
          revision,
          authGeneration,
          credentialRevision: snapshot.credentialRevision,
          expiresAt: checkedAt + COLOR_PALETTE_CACHE_MS,
          palette,
        })
        return structuredClone(palette)
      }

      // 2) Normal streamer room: query badge item, badge list, and fans sign-in over one short-lived WS.
      const wsResult = await this.queryNormalPrivilegesOverWebSocket(
        {
          uid: BigInt(sendState.uid),
          cookie: snapshot.wsCookie,
          guid: cookieGuid(snapshot.wsCookie),
          presenterUid: roomInfo.presenterUid,
        },
        signal,
        assertCurrent,
      )
      assertCurrent()
      if (wsResult.stage === 'verify-failed') {
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
          this.revokeAuth({ bumpEpoch: true })
        }
        return buildDefaultDanmakuColorPalette('huya', room, {
          notice: '虎牙登录状态已失效，请重新登录',
          checkedAt: this.now(),
        })
      }
      const checkedAt = this.now()
      const palette = buildHuyaNormalRoomColorPalette(room, wsResult.privileges, checkedAt)
      assertCurrent()
      this.setVerifiedColorPalette({
        room: bareRoom,
        authentication: snapshot.authenticationKey,
        revision,
        authGeneration,
        credentialRevision: snapshot.credentialRevision,
        expiresAt: checkedAt + COLOR_PALETTE_CACHE_MS,
        palette,
      })
      return structuredClone(palette)
    } catch {
      return buildDefaultDanmakuColorPalette('huya', room, {
        notice: '暂时无法读取虎牙弹幕颜色权限，可点击刷新重试',
        checkedAt: this.now(),
      })
    } finally {
      this.activeColorReads.delete(owner)
    }
  }

  private async dispatchOverWebSocket(
    params: {
      uid: bigint
      cookie: string
      guid: string
      room: HuyaSendRoomInfo
      text: string
      fontColor: number
      requestId: number
    },
    signal: AbortSignal,
    check: () => void,
    onDispatch: () => void,
  ): Promise<
    | { stage: 'verify-failed'; validate: number }
    | { stage: 'sent'; frame: Extract<HuyaSendFrame, { kind: 'send-message' }> }
  > {
    // Checkpoint 1: re-verify snapshot, epoch, and expiry BEFORE creating the WebSocket.
    check()
    const socket = this.deps.createSocket
      ? this.deps.createSocket(HUYA_WS_URL)
      : createNetworkSocket(HUYA_WS_URL, 'huya', {
        network: this.singleRouteNetwork(),
        resolve: this.deps.resolve,
        timeoutMs: WS_TIMEOUT_MS,
        webSocket: { maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: WS_MAX_FRAGMENTS },
      })
    socket.binaryType = 'arraybuffer'
    let settled = false
    let phase: 'connecting' | 'verifying' | 'sending' = 'connecting'
    let cleanupAbort = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined } }

    try {
      return await new Promise((resolve, reject) => {
        const fail = (error: unknown) => {
          if (settled) return
          settled = true
          clearTimer()
          reject(error instanceof Error ? error : Object.assign(new Error('Huya WebSocket send failed'), { code: 'huya-ws-error', phase }))
        }
        const finish = (result:
          | { stage: 'verify-failed'; validate: number }
          | { stage: 'sent'; frame: Extract<HuyaSendFrame, { kind: 'send-message' }> }) => {
          if (settled) return
          settled = true
          clearTimer()
          resolve(result)
        }
        const resetTimer = () => {
          clearTimer()
          timer = setTimeout(() => fail(Object.assign(new Error('Huya send timeout'), { code: 'huya-send-timeout', phase })), WS_TIMEOUT_MS)
        }
        const onAbort = () => fail(Object.assign(new Error('Send aborted'), { code: 'huya-send-aborted', phase }))
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
        resetTimer()

        socket.addEventListener('open', () => {
          if (settled) return
          try {
            // Checkpoint 2: re-verify BEFORE sending VerifyCookieReq.
            check()
            phase = 'verifying'
            resetTimer()
            socket.send(encodeHuyaVerifyCookieRequest({ uid: params.uid, cookie: params.cookie, guid: params.guid }))
          } catch (error) {
            fail(error)
          }
        })

        let queue = Promise.resolve()
        socket.addEventListener('message', (event: { data?: unknown }) => {
          if (settled) return
          queue = queue.then(async () => {
            if (settled) return
            const bytes = await toBytes(event.data)
            if (settled) return
            const frame = decodeHuyaSendFrame(bytes)
            if (frame.kind === 'other' || frame.kind === 'empty') return
            if (frame.kind === 'invalid') {
              fail(Object.assign(new Error('Invalid Huya response frame'), { code: 'huya-invalid-frame', phase }))
              return
            }
            if (phase === 'verifying') {
              if (frame.kind !== 'verify-cookie') return
              if (frame.validate !== 0) {
                finish({ stage: 'verify-failed', validate: frame.validate })
                return
              }
              // Checkpoint 3: re-verify BEFORE dispatching SendMessageReq.
              check()
              phase = 'sending'
              resetTimer()
              const packet = encodeHuyaSendMessageRequest({
                uid: params.uid,
                cookie: params.cookie,
                guid: params.guid,
                topSid: params.room.topSid,
                subSid: params.room.subSid,
                presenterUid: params.room.presenterUid,
                content: params.text,
                fontColor: params.fontColor,
                requestId: params.requestId,
              })
              onDispatch()
              socket.send(packet)
              return
            }
            if (phase === 'sending' && frame.kind === 'send-message' && frame.requestId === params.requestId) {
              finish({ stage: 'sent', frame })
            }
          }).catch(fail)
        })

        socket.addEventListener('error', () => fail(Object.assign(new Error('Huya WebSocket error'), { code: 'huya-ws-error', phase })))
        socket.addEventListener('close', () => fail(Object.assign(new Error('Huya WebSocket closed'), { code: 'huya-ws-closed', phase })))
      })
    } finally {
      clearTimer()
      cleanupAbort()
      try { socket.close() } catch { /* Socket teardown is idempotent. */ }
    }
  }

  async send(input: HuyaMessageInput, parent?: AbortSignal, current: () => boolean = () => true): Promise<HuyaMessageOutcome> {
    const sendEpoch = this.accountEpoch
    const text = huyaMessageText(input?.text)
    const parsedColor = huyaMessageColor(input?.color)
    if (!text || parsedColor === null || !huyaMessageRoom(input?.room) || !validUid(input?.expectedUid)
      || typeof input?.expectedEpoch !== 'number' || !Number.isSafeInteger(input.expectedEpoch) || input.expectedEpoch < 1) {
      return outcome('failed', '弹幕内容、颜色或虎牙房间无效。普通文字最多 30 字，未发送弹幕。', sendEpoch, this.currentNextAllowedAt())
    }
    const fontColor = parsedColor ?? HUYA_DEFAULT_COLOR
    if (this.lifetime.signal.aborted || parent?.aborted || !current()) {
      return outcome('failed', '发送已取消。', sendEpoch, this.currentNextAllowedAt())
    }
    if (input.expectedEpoch !== sendEpoch) {
      return outcome('failed', '虎牙登录状态已变化，请确认账号后重新发送。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-account-changed' })
    }
    if (this.deps.isLoginBusy?.()) {
      return outcome('waiting-user', '虎牙正在重新登录，请等待登录完成。', sendEpoch, this.currentNextAllowedAt())
    }
    if (this.active) {
      return outcome('waiting-user', '上一条虎牙发送仍在等待结果', sendEpoch, this.currentNextAllowedAt())
    }
    if (this.nextAllowedAt !== null && this.nextAllowedAt > this.now()) {
      return outcome('waiting-user', '请等待虎牙发言冷却结束', sendEpoch, this.nextAllowedAt)
    }

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    const authGeneration = this.authGeneration
    const bareRoom = normalizeHuyaBareRoom(input.room)!
    const sendUid = input.expectedUid
    let dispatched = false
    let snapshotCredRevision: number | null = null
    let snapshotExpiresAtMs: number | null = null

    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision
        || authGeneration !== this.authGeneration
        || sendEpoch !== this.accountEpoch
        || !current()
        || this.deps.isLoginBusy?.()) {
        throw Object.assign(new Error('Send context changed'), { code: 'huya-send-context-changed' })
      }
      if (snapshotCredRevision !== null && !this.isCredentialRevisionCurrent(snapshotCredRevision)) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (snapshotExpiresAtMs !== null && this.now() >= snapshotExpiresAtMs) {
        throw Object.assign(new Error('Account credentials expired'), { code: 'huya-account-changed' })
      }
    }

    try {
      const snapshot = await this.loadCredentialSnapshot(signal, Boolean(this.deps.readCredentials))
      snapshotCredRevision = snapshot.credentialRevision
      snapshotExpiresAtMs = snapshot.expiresAtMs
      check()
      if (!snapshot.hasCheckAuth || !snapshot.authenticationKey) {
        return outcome('waiting-user', '请先登录虎牙。', sendEpoch, this.currentNextAllowedAt())
      }
      const identity = await this.checkLoginIdentity(snapshot.checkLoginHeader, signal)
      check()
      if (identity.status === 'anonymous') {
        let revokedBySend = false
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
          this.revokeAuth({ bumpEpoch: true })
          revokedBySend = true
        }
        return outcome(
          'waiting-user',
          '虎牙登录状态已失效，请重新登录。',
          this.accountEpoch,
          this.currentNextAllowedAt(),
          identity.detail,
          revokedBySend ? { reason: 'identity-anonymous' } : undefined,
        )
      }
      if (identity.status !== 'authenticated') {
        return outcome('waiting-user', '暂时无法核对虎牙发送账号，请检查网络并刷新后重试。', sendEpoch, this.currentNextAllowedAt(), identity.detail)
      }
      if (identity.uid !== sendUid) {
        return outcome('waiting-user', '虎牙发送账号已变化，请刷新账号状态。', sendEpoch, this.currentNextAllowedAt())
      }

      const pageResponse = await this.request(`${ORIGIN}/${bareRoom}`, signal)
      if (!pageResponse.ok) {
        cancelBody(pageResponse)
        return outcome('failed', '无法核对虎牙目标房间，未发送弹幕', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-room-http-error', status: pageResponse.status })
      }
      let pageHtml: string
      try {
        pageHtml = await readPlatformText(pageResponse, signal)
      } catch (error) {
        if (signal.aborted) {
          throw (signal.reason instanceof Error || signal.reason instanceof DOMException ? signal.reason : error)
        }
        if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw error
        }
        return outcome('failed', '无法确认虎牙房间身份，未发送弹幕', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-room-invalid' })
      }
      const parsedRoom = parseHuyaSendRoom(pageHtml, bareRoom)
      check()
      if (!parsedRoom.ok) {
        if (parsedRoom.code === 'huya-room-locked') {
          return outcome('waiting-user', '虎牙房间已上锁，需在官方直播间解锁后发言。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-room-locked' }, { reason: 'room-locked' })
        }
        if (parsedRoom.code === 'huya-send-channel-unavailable') {
          return outcome('failed', '虎牙房间发送频道信息不完整或存在冲突，为避免发往错误频道已中止发送。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-send-channel-unavailable' }, { reason: 'channel-unavailable' })
        }
        return outcome('failed', '无法确认虎牙房间身份，未发送弹幕', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-room-invalid' })
      }
      const room = parsedRoom.room

      let wsCookie: string
      if (this.deps.readCredentials) {
        if (!snapshot.scopeTrusted || !snapshot.sendHeader) {
          return outcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-send-cookie-unavailable' })
        }
        if (snapshot.wsCookieTooLarge) {
          return outcome('failed', '虎牙发送凭据超出限制，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-cookie-too-large' })
        }
        if (!snapshot.sendReady) {
          return outcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-send-cookie-unavailable' })
        }
        wsCookie = snapshot.wsCookie
      } else {
        const rawSendHeader = await this.header(SEND_COOKIE_URL, signal)
        check()
        wsCookie = buildHuyaWsCookieHeader(rawSendHeader)
        if (!hasAuthentication(wsCookie)) {
          return outcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(),
            { code: 'huya-send-cookie-unavailable' })
        }
        if (authenticationFingerprint(wsCookie) !== snapshot.authenticationKey) {
          throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
        }
        if (Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES) {
          return outcome('failed', '虎牙发送凭据超出限制，请重新登录后再试。', sendEpoch, this.currentNextAllowedAt(), { code: 'huya-cookie-too-large' })
        }
      }

      const verifiedExpiresAt = Math.min(this.now() + VERIFIED_IDENTITY_MAX_MS, snapshot.expiresAtMs ?? Number.POSITIVE_INFINITY)
      this.lastVerifiedFingerprint = snapshot.authenticationKey
      this.verified = {
        uid: sendUid,
        accountEpoch: sendEpoch,
        revision,
        authGeneration,
        credentialRevision: snapshot.credentialRevision,
        authentication: snapshot.authenticationKey,
        effectiveExpiresAt: verifiedExpiresAt,
        normalizedUserName: identity.normalizedUserName,
      }

      if (fontColor !== HUYA_DEFAULT_COLOR) {
        const verifiedPalette = this.getFreshVerifiedColorPalette(
          bareRoom,
          snapshot.authenticationKey,
          revision,
          authGeneration,
          snapshot.credentialRevision,
        )
        if (verifiedPalette && !verifiedPalette.options.some(option => option.value === fontColor && option.unlocked)) {
          return outcome(
            'failed',
            '当前账号尚未解锁所选虎牙弹幕颜色，未发送弹幕。',
            sendEpoch,
            this.currentNextAllowedAt(),
            { reason: 'color-not-unlocked' },
            { reason: 'color-not-unlocked' },
          )
        }
      }

      const uid = BigInt(sendUid)
      const requestId = this.nextRequestId()
      const result = await this.dispatchOverWebSocket(
        { uid, cookie: wsCookie, guid: cookieGuid(wsCookie), room, text, fontColor, requestId },
        signal,
        check,
        () => {
          check()
          this.nextAllowedAt = this.now() + HUYA_SEND_COOLDOWN_MS
          dispatched = true
        },
      )

      if (result.stage === 'verify-failed') {
        // Direct send-side revocation against this send's snapshot (independent of readingState).
        let revokedBySend = false
        if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
          this.revokeAuth({ bumpEpoch: true })
          revokedBySend = true
        }
        return outcome(
          'waiting-user',
          '虎牙发送通道未确认登录，请刷新账号或重新登录。',
          this.accountEpoch,
          this.currentNextAllowedAt(),
          { reason: 'verify-cookie-failed', validateCode: result.validate },
          revokedBySend ? { reason: 'verify-cookie-failed', validateCode: result.validate } : undefined,
        )
      }

      const { frame } = result
      const codes = {
        ...(frame.frameworkCode !== undefined ? { frameworkCode: frame.frameworkCode } : {}),
        ...(frame.rpcCode !== undefined ? { rpcCode: frame.rpcCode } : {}),
        ...(frame.status !== undefined ? { platformCode: frame.status } : {}),
      }

      // Deterministic receipt precedence:
      // 1) Non-zero outer frameworkCode or rpcCode ALWAYS rejects as platform-rejected.
      if ((frame.frameworkCode !== undefined && frame.frameworkCode !== 0)
        || (frame.rpcCode !== undefined && frame.rpcCode !== 0)) {
        return outcome(
          'waiting-user',
          '虎牙发送通道未受理本次弹幕。',
          sendEpoch,
          this.currentNextAllowedAt(),
          { reason: 'platform-rejected', ...codes },
          { reason: 'platform-rejected', ...codes },
        )
      }
      // 2) Missing tRsp fails closed as invalid-receipt (truly uncertain after dispatch).
      if (frame.status === undefined) {
        return outcome(
          'waiting-user',
          UNCERTAIN,
          sendEpoch,
          this.currentNextAllowedAt(),
          { reason: 'invalid-receipt', ...codes },
          { reason: 'invalid-receipt', ...codes },
        )
      }
      // 3) Omitted iStatus ALWAYS requires an affirmative outer rpcCode === 0 or frameworkCode === 0.
      if (!frame.explicitStatus && frame.rpcCode !== 0 && frame.frameworkCode !== 0) {
        return outcome(
          'waiting-user',
          UNCERTAIN,
          sendEpoch,
          this.currentNextAllowedAt(),
          { reason: 'invalid-receipt', ...codes },
          { reason: 'invalid-receipt', ...codes },
        )
      }
      // 4) Non-zero iStatus maps to specific platform rejection reasons.
      if (frame.status === 905) {
        return outcome(
          'waiting-user',
          '虎牙要求绑定手机号后才能发言，请在虎牙官方完成后重试。',
          sendEpoch,
          this.currentNextAllowedAt(),
          { reason: 'bind-phone-required', ...codes },
          { reason: 'bind-phone-required', ...codes },
        )
      }
      if (frame.status !== 0) {
        const toast = frame.toast ?? ''
        if (/频繁|太快|稍后|休息/.test(toast)) {
          this.nextAllowedAt = Math.max(this.nextAllowedAt ?? 0, this.now() + RATE_LIMIT_COOLDOWN_MS)
          return outcome(
            'waiting-user',
            '发送过于频繁，请稍后再试。',
            sendEpoch,
            this.currentNextAllowedAt(),
            { reason: 'rate-limited', ...codes },
            { reason: 'rate-limited', ...codes },
          )
        }
        if (/登录/.test(toast)) {
          let revokedBySend = false
          if (revision === this.revision && authGeneration === this.authGeneration && this.isCredentialRevisionCurrent(snapshot.credentialRevision)) {
            this.revokeAuth({ bumpEpoch: true })
            revokedBySend = true
          }
          const reason = revokedBySend ? 'send-auth-rejected' as const : 'platform-rejected' as const
          return outcome(
            'waiting-user',
            '虎牙发送接口未确认登录，请刷新账号状态。',
            this.accountEpoch,
            this.currentNextAllowedAt(),
            { reason, ...codes },
            { reason, ...codes },
          )
        }
        const message = /禁言|封禁|权限/.test(toast)
          ? '虎牙提示当前账号暂无此房间发言权限或已被禁言。'
          : '虎牙未受理本次弹幕，请到官方直播间确认状态。'
        return outcome(
          'waiting-user',
          message,
          sendEpoch,
          this.currentNextAllowedAt(),
          { reason: 'platform-rejected', ...codes },
          { reason: 'platform-rejected', ...codes },
        )
      }

      // 5) Validate optional tNotice against sender, room channels, presenter, and text.
      const notice = frame.notice
      if (notice) {
        if ((notice.uid !== undefined && (notice.uid < 0n || (notice.uid > 0n && notice.uid !== uid)))
          || (notice.presenterUid !== undefined && (notice.presenterUid < 0n || (notice.presenterUid > 0n && notice.presenterUid !== room.presenterUid)))
          || (notice.topSid !== undefined && (notice.topSid < 0n || (notice.topSid > 0n && notice.topSid !== room.topSid)))
          || (notice.subSid !== undefined && (notice.subSid < 0n || (notice.subSid > 0n && notice.subSid !== room.subSid)))
          || (notice.content && notice.content !== text)) {
          return outcome(
            'waiting-user',
            UNCERTAIN,
            sendEpoch,
            this.currentNextAllowedAt(),
            { reason: 'invalid-receipt', ...codes },
            { reason: 'invalid-receipt', ...codes },
          )
        }
      }

      // Issue opaque echoKey ONLY when notice explicitly confirms matching sender uid + non-empty messageId,
      // signed with the captured canonical bare room, sendEpoch, and sendUid.
      const echoKey = notice?.uid !== undefined && notice.uid === uid && notice.messageId
        ? this.deriveEchoKeyFor(bareRoom, sendEpoch, sendUid, notice.messageId)
        : undefined
      const noticeNickname = notice?.uid !== undefined && notice.uid === uid
        ? distinctHuyaNickname(notice.nickname, identity.rawUserName)
        : undefined
      if (noticeNickname
        && revision === this.revision
        && authGeneration === this.authGeneration
        && sendEpoch === this.accountEpoch
        && this.isCredentialRevisionCurrent(snapshot.credentialRevision)
        && current()
        && !this.deps.isLoginBusy?.()) {
        this.verifiedNicknameCache = { authentication: snapshot.authenticationKey, uid: sendUid, nickname: noticeNickname }
        if (this.cachedState?.authentication === snapshot.authenticationKey
          && this.cachedState.revision === revision
          && this.cachedState.authGeneration === authGeneration) {
          this.cachedState.value = { ...this.cachedState.value, nickname: noticeNickname }
        }
        if (this.lastAuthenticated?.authentication === snapshot.authenticationKey
          && this.lastAuthenticated.revision === revision
          && this.lastAuthenticated.authGeneration === authGeneration) {
          this.lastAuthenticated.value = { ...this.lastAuthenticated.value, nickname: noticeNickname }
        }
        void Promise.resolve(this.deps.onVerifiedNickname?.(sendUid, noticeNickname, snapshot.credentialRevision)).catch(() => {})
      }

      return outcome(
        'accepted',
        '',
        sendEpoch,
        this.currentNextAllowedAt(),
        undefined,
        { reason: 'receipt-received', ...codes },
        { ...(echoKey ? { echoKey } : {}), ...(noticeNickname ? { nickname: noticeNickname } : {}) },
      )
    } catch (error) {
      const classified = classifyHuyaFailure(error, 'send')
      return outcome(
        dispatched ? 'waiting-user' : 'failed',
        dispatched ? UNCERTAIN : '无法完成虎牙发送前检查，未发送弹幕',
        sendEpoch,
        this.currentNextAllowedAt(),
        classified.detail,
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
