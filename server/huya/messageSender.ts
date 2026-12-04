/** One explicit plain-text Huya danmaku send. Credentials and raw upstream bodies never leave main. */
import { createHash } from 'node:crypto'
import { parse } from 'parse5'
import type { ProxyConfig } from '../config'
import { diagnosticDetails } from '../errorDetails'
import { networkContext, routeCandidates, type NetworkContext } from '../networkPolicy'
import { readPlatformText } from '../platformResponse'
import { safeFetch, type Resolver } from '../safeFetch'
import { abortable, cancelBody, readPayload } from '../douyu/actionHttp'
import { createNetworkSocket } from '../danmaku/networkSocket'
import type { WebSocketLike } from '../danmaku/types'
import { loginIdentityUrl, parseLoginIdentity } from '../../electron/loginIdentity'
import {
  HUYA_SEND_COOLDOWN_MS,
  huyaMessageRoom,
  huyaMessageText,
  type HuyaMessageInput,
  type HuyaMessageOutcome,
  type HuyaSendState,
} from '../../src/core/huyaMessage'
import {
  decodeHuyaSendFrame,
  encodeHuyaSendMessageRequest,
  encodeHuyaVerifyCookieRequest,
  HUYA_WS_URL,
  MAX_HUYA_COOKIE_BYTES,
  MAX_HUYA_SEND_FRAME,
  type HuyaSendFrame,
} from './messageProtocol'

const ORIGIN = 'https://www.huya.com'
const SEND_COOKIE_URL = 'https://cdnws.api.huya.com/'
const CHECK_LOGIN_URL = loginIdentityUrl('huya')
const CHECK_NICK_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaOutside&do=checkUserNick'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36'
const TIMEOUT_MS = 15_000
const WS_TIMEOUT_MS = 8_000
const WS_MAX_FRAGMENTS = 64
const RATE_LIMIT_COOLDOWN_MS = 15_000
const STATE_CACHE_MS = 15_000
const STATE_FAILURE_CACHE_MS = 2_500
const MAX_PAGE_LENGTH = 2 * 1_048_576
const MAX_ROOM_JSON_LENGTH = 65_536
const MAX_STREAM_LENGTH = 1_048_576
const MAX_JSON_DEPTH = 32
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'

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

function sanitizeNickname(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return undefined
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  return clean || undefined
}

const ALLOWED_FAILURE_CODES = new Set([
  'aborted',
  'timeout',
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

/** Extract only allowlisted diagnostic codes and numeric statuses; never forward arbitrary exception fields. */
function safeFailureDetail(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return { code: 'huya-send-error' }
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  if (typeof source.code === 'string' && ALLOWED_FAILURE_CODES.has(source.code)) result.code = source.code
  else if (value instanceof DOMException && value.name === 'AbortError') result.code = 'aborted'
  else if (value instanceof DOMException && value.name === 'TimeoutError') result.code = 'timeout'
  else result.code = 'huya-send-error'
  if (typeof source.status === 'number' && Number.isSafeInteger(source.status) && source.status >= 100 && source.status <= 599) {
    result.status = source.status
  }
  if (typeof source.phase === 'string' && ['connecting', 'verifying', 'sending'].includes(source.phase)) {
    result.phase = source.phase
  }
  return result
}

function outcome(
  status: HuyaMessageOutcome['status'],
  message: string,
  nextAllowedAt: number | null = null,
  detail?: Record<string, unknown>,
  diagnostic?: HuyaMessageOutcome['diagnostic'],
): HuyaMessageOutcome {
  return {
    status,
    message,
    nextAllowedAt,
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
  isLoginBusy?: () => boolean
  network?: () => NetworkContext
  fetchImpl?: typeof fetch
  resolve?: Resolver
  createSocket?: (url: string) => WebSocketLike
  now?: () => number
  userAgent?: string
}

export class HuyaMessageSender {
  private readonly lifetime = new AbortController()
  private active: AbortController | null = null
  private revision = 0
  private requestCounter = 0
  private nextAllowedAt: number | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private cachedState: { authentication: string; revision: number; expiresAt: number; value: HuyaSendState } | null = null
  private readingState: { authentication: string; revision: number; controller: AbortController; promise: Promise<HuyaSendState> } | null = null

  constructor(private readonly deps: HuyaMessageSenderDependencies) {
    this.now = deps.now ?? Date.now
    this.userAgent = deps.userAgent ?? USER_AGENT
  }

  /** Called before and after account transitions, including logout/import while sending. */
  invalidate(): void {
    this.revision++
    this.cachedState = null
    this.readingState?.controller.abort()
    this.readingState = null
    this.active?.abort()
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

  private async readFallbackNickname(header: string, loginName: unknown, signal: AbortSignal): Promise<string | undefined> {
    try {
      const response = await this.request(CHECK_NICK_URL, signal, header)
      if (response.ok) {
        const payload = record(await readPayload(response, signal))
        const found = sanitizeNickname(payload.userNick)
        if (found) return found
      } else {
        cancelBody(response)
      }
    } catch {
      signal.throwIfAborted()
    }
    return sanitizeNickname(loginName)
  }

  private async identity(header: string, signal: AbortSignal, withNickname = false) {
    const response = await this.request(CHECK_LOGIN_URL, signal, header)
    if (!response.ok) {
      cancelBody(response)
      throw Object.assign(new Error('Identity unavailable'), { code: 'huya-identity-http-error', status: response.status })
    }
    const raw = record(await readPayload(response, signal))
    const parsed = parseLoginIdentity('huya', raw)
    if (parsed.status === 'anonymous') this.cachedState = null
    if (parsed.status === 'authenticated') {
      const expectedCookieUid = cookieUid(header)
      if (!expectedCookieUid || parsed.uid !== expectedCookieUid) {
        this.cachedState = null
        return {
          status: 'anonymous' as const,
          detail: { status: response.status, code: 'huya-uid-mismatch' },
        }
      }
      const nickname = parsed.nickname ?? (withNickname ? await this.readFallbackNickname(header, raw.userName, signal) : undefined)
      return { status: 'authenticated' as const, uid: parsed.uid!, ...(nickname ? { nickname } : {}) }
    }
    return {
      status: parsed.status,
      detail: { status: response.status, code: `huya-identity-${parsed.status}` },
    }
  }

  async state(parent?: AbortSignal, refresh = false): Promise<HuyaSendState> {
    const signal = this.signal(parent)
    const revision = this.revision
    let key: string | null = null
    const busy = (): HuyaSendState => ({
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      message: '正在重新登录虎牙',
    })
    try {
      if (this.deps.isLoginBusy?.()) return busy()
      const header = await this.header(CHECK_LOGIN_URL, signal)
      if (this.deps.isLoginBusy?.()) return busy()
      if (revision !== this.revision || signal.aborted) throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      if (!hasAuthentication(header)) {
        if (cookieUid(header)) {
          return {
            loggedIn: false,
            canSend: false,
            loginState: 'expired',
            message: '虎牙登录凭据已过期，请重新登录',
            detail: diagnosticDetails({ code: 'huya-send-cookie-unavailable' }),
          }
        }
        return { loggedIn: false, canSend: false, loginState: 'signed-out', message: '登录虎牙后可发送弹幕' }
      }
      const authenticationKey = authenticationFingerprint(header)
      key = authenticationKey
      const cached = this.cachedState
      if (!refresh && cached && cached.authentication === authenticationKey && cached.revision === revision && this.now() < cached.expiresAt) {
        return structuredClone(cached.value)
      }
      let reading = this.readingState
      if (!reading || reading.authentication !== authenticationKey || reading.revision !== revision) {
        reading?.controller.abort()
        const controller = new AbortController()
        const sharedSignal = this.signal(controller.signal)
        const promise = this.readState(header, sharedSignal, revision).then(value => {
          if (revision === this.revision && !sharedSignal.aborted && !this.deps.isLoginBusy?.()) {
            this.cachedState = {
              authentication: authenticationKey,
              revision,
              value,
              expiresAt: this.now() + (value.loginState === 'authenticated' ? STATE_CACHE_MS : STATE_FAILURE_CACHE_MS),
            }
          }
          return value
        }).finally(() => {
          if (this.readingState?.promise === promise) this.readingState = null
        })
        reading = { authentication: authenticationKey, revision, controller, promise }
        this.readingState = reading
      }
      const value = await abortable(reading.promise, signal)
      if (this.deps.isLoginBusy?.()) return busy()
      if (revision !== this.revision || signal.aborted) throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      return structuredClone(value)
    } catch (error) {
      if (this.deps.isLoginBusy?.()) return busy()
      const value: HuyaSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法核对虎牙账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(safeFailureDetail(error)),
      }
      if (key !== null && revision === this.revision && !signal.aborted) {
        this.cachedState = { authentication: key, revision, value, expiresAt: this.now() + STATE_FAILURE_CACHE_MS }
      }
      return value
    }
  }

  private async readState(header: string, signal: AbortSignal, revision: number): Promise<HuyaSendState> {
    const identity = await this.identity(header, signal, true)
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
      throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
    }
    if (identity.status === 'anonymous') {
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'expired',
        message: '虎牙登录状态已失效，请重新登录',
        detail: diagnosticDetails(identity.detail),
      }
    }
    if (identity.status !== 'authenticated') {
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法确认虎牙账号状态，请刷新后重试',
        detail: diagnosticDetails(identity.detail),
      }
    }
    const rawSendHeader = await this.header(SEND_COOKIE_URL, signal)
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) {
      throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
    }
    const wsCookie = buildHuyaWsCookieHeader(rawSendHeader)
    const sendReady = hasAuthentication(wsCookie)
      && authenticationFingerprint(wsCookie) === authenticationFingerprint(header)
      && Buffer.byteLength(wsCookie, 'utf8') <= MAX_HUYA_COOKIE_BYTES
    if (!sendReady) {
      return {
        loggedIn: true,
        canSend: false,
        loginState: 'authenticated',
        uid: identity.uid,
        ...(identity.nickname ? { nickname: identity.nickname } : {}),
        message: '虎牙发送凭据未通过域名作用域校验或不完整，请使用内置登录、浏览器数据库导入或 Netscape/完整 JSON 导入后重试',
        detail: diagnosticDetails({ code: 'huya-send-cookie-unavailable' }),
      }
    }
    return {
      loggedIn: true,
      canSend: true,
      loginState: 'authenticated',
      uid: identity.uid,
      ...(identity.nickname ? { nickname: identity.nickname } : {}),
      message: '可发送普通文字弹幕',
    }
  }

  private nextRequestId(): number {
    this.requestCounter = this.requestCounter >= 0x7fff_fffe ? 1 : this.requestCounter + 1
    return this.requestCounter
  }

  private async dispatchOverWebSocket(
    params: {
      uid: bigint
      cookie: string
      guid: string
      room: HuyaSendRoomInfo
      text: string
      requestId: number
    },
    signal: AbortSignal,
    check: () => void,
    onDispatch: () => void,
  ): Promise<
    | { stage: 'verify-failed'; validate: number }
    | { stage: 'sent'; frame: Extract<HuyaSendFrame, { kind: 'send-message' }> }
  > {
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
    const text = huyaMessageText(input?.text)
    if (!text || !huyaMessageRoom(input?.room) || !validUid(input?.expectedUid)) {
      return outcome('failed', '弹幕内容或虎牙房间无效。普通文字最多 30 字，未发送弹幕。')
    }
    if (this.deps.isLoginBusy?.()) {
      return outcome('waiting-user', '虎牙正在重新登录，请等待登录完成。未发送弹幕。')
    }
    if (this.lifetime.signal.aborted || parent?.aborted || !current()) {
      return outcome('failed', '发送已取消。未发送弹幕。')
    }
    if (this.active) {
      return outcome('waiting-user', '上一条虎牙发送仍在等待结果')
    }
    if (this.nextAllowedAt !== null && this.nextAllowedAt > this.now()) {
      return outcome('waiting-user', '请等待虎牙发言冷却结束', this.nextAllowedAt)
    }

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    let dispatched = false
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision || !current() || this.deps.isLoginBusy?.()) {
        throw Object.assign(new Error('Send context changed'), { code: 'huya-send-context-changed' })
      }
    }

    try {
      const identityHeader = await this.header(CHECK_LOGIN_URL, signal)
      check()
      if (!hasAuthentication(identityHeader)) {
        return outcome('waiting-user', '请先登录虎牙。未发送弹幕。')
      }
      const identity = await this.identity(identityHeader, signal, false)
      check()
      if (identity.status === 'anonymous') {
        return outcome('waiting-user', '虎牙登录状态已失效，请重新登录。未发送弹幕。', null, identity.detail)
      }
      if (identity.status !== 'authenticated') {
        return outcome('waiting-user', '暂时无法核对虎牙发送账号，请检查网络并刷新后重试。未发送弹幕。', null, identity.detail)
      }
      if (identity.uid !== input.expectedUid) {
        return outcome('waiting-user', '虎牙发送账号已变化，请刷新账号状态。未发送弹幕。')
      }

      const roomNumber = input.room.slice(5)
      const pageResponse = await this.request(`${ORIGIN}/${roomNumber}`, signal)
      if (!pageResponse.ok) {
        cancelBody(pageResponse)
        return outcome('failed', '无法核对虎牙目标房间，未发送弹幕', null, { code: 'huya-room-http-error', status: pageResponse.status })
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
        return outcome('failed', '无法确认虎牙房间身份，未发送弹幕', null, { code: 'huya-room-invalid' })
      }
      const parsedRoom = parseHuyaSendRoom(pageHtml, roomNumber)
      check()
      if (!parsedRoom.ok) {
        if (parsedRoom.code === 'huya-room-locked') {
          return outcome('waiting-user', '虎牙房间已上锁，需在官方直播间解锁后发言。未发送弹幕。', null,
            { code: 'huya-room-locked' }, { reason: 'room-locked' })
        }
        if (parsedRoom.code === 'huya-send-channel-unavailable') {
          return outcome('failed', '虎牙房间发送频道信息不完整或存在冲突，为避免发往错误频道已中止发送。未发送弹幕。', null,
            { code: 'huya-send-channel-unavailable' }, { reason: 'channel-unavailable' })
        }
        return outcome('failed', '无法确认虎牙房间身份，未发送弹幕', null, { code: 'huya-room-invalid' })
      }
      const room = parsedRoom.room

      const rawSendHeader = await this.header(SEND_COOKIE_URL, signal)
      check()
      const wsCookie = buildHuyaWsCookieHeader(rawSendHeader)
      if (!hasAuthentication(wsCookie)) {
        return outcome('waiting-user', '虎牙发送凭据未通过域名作用域校验或不完整，请重新登录后再试。未发送弹幕。', null,
          { code: 'huya-send-cookie-unavailable' })
      }
      if (authenticationFingerprint(wsCookie) !== authenticationFingerprint(identityHeader)) {
        throw Object.assign(new Error('Account changed'), { code: 'huya-account-changed' })
      }
      if (Buffer.byteLength(wsCookie, 'utf8') > MAX_HUYA_COOKIE_BYTES) {
        return outcome('failed', '虎牙发送凭据超出限制，请重新登录后再试。未发送弹幕。', null, { code: 'huya-cookie-too-large' })
      }

      const uid = BigInt(identity.uid)
      const requestId = this.nextRequestId()
      const result = await this.dispatchOverWebSocket(
        { uid, cookie: wsCookie, guid: cookieGuid(wsCookie), room, text, requestId },
        signal,
        check,
        () => {
          check()
          this.nextAllowedAt = this.now() + HUYA_SEND_COOLDOWN_MS
          dispatched = true
        },
      )

      if (result.stage === 'verify-failed') {
        this.cachedState = null
        return outcome(
          'waiting-user',
          '虎牙发送通道未确认登录，请刷新账号或重新登录。未发送弹幕。',
          null,
          { reason: 'verify-cookie-failed', validateCode: result.validate },
          { reason: 'verify-cookie-failed', validateCode: result.validate },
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
          '虎牙发送通道未受理本次弹幕。不会自动重发。',
          this.nextAllowedAt,
          { reason: 'platform-rejected', ...codes },
          { reason: 'platform-rejected', ...codes },
        )
      }
      // 2) Missing tRsp fails closed as invalid-receipt.
      if (frame.status === undefined) {
        return outcome(
          'waiting-user',
          UNCERTAIN,
          this.nextAllowedAt,
          { reason: 'invalid-receipt', ...codes },
          { reason: 'invalid-receipt', ...codes },
        )
      }
      // 3) Omitted iStatus ALWAYS requires an affirmative outer rpcCode === 0 or frameworkCode === 0.
      if (!frame.explicitStatus && frame.rpcCode !== 0 && frame.frameworkCode !== 0) {
        return outcome(
          'waiting-user',
          UNCERTAIN,
          this.nextAllowedAt,
          { reason: 'invalid-receipt', ...codes },
          { reason: 'invalid-receipt', ...codes },
        )
      }
      // 4) Non-zero iStatus maps to specific platform rejection reasons.
      if (frame.status === 905) {
        return outcome(
          'waiting-user',
          '虎牙要求绑定手机号后才能发言，请在虎牙官方完成后重试。不会自动重发。',
          this.nextAllowedAt,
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
            '发送过于频繁，请稍后再试。不会自动重发。',
            this.nextAllowedAt,
            { reason: 'rate-limited', ...codes },
            { reason: 'rate-limited', ...codes },
          )
        }
        if (/登录/.test(toast)) {
          this.cachedState = null
          return outcome(
            'waiting-user',
            '虎牙发送接口未确认登录，请刷新账号状态。不会自动重发。',
            this.nextAllowedAt,
            { reason: 'platform-rejected', ...codes },
            { reason: 'platform-rejected', ...codes },
          )
        }
        const message = /禁言|封禁|权限/.test(toast)
          ? '虎牙提示当前账号暂无此房间发言权限或已被禁言。不会自动重发。'
          : '虎牙未受理本次弹幕，请到官方直播间确认状态。不会自动重发。'
        return outcome(
          'waiting-user',
          message,
          this.nextAllowedAt,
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
            this.nextAllowedAt,
            { reason: 'invalid-receipt', ...codes },
            { reason: 'invalid-receipt', ...codes },
          )
        }
      }
      return outcome(
        'accepted',
        '虎牙已接收，等待直播间确认。不会自动重发。',
        this.nextAllowedAt,
        undefined,
        { reason: 'receipt-received', ...codes },
      )
    } catch (error) {
      return outcome(
        dispatched ? 'waiting-user' : 'failed',
        dispatched ? UNCERTAIN : '无法完成虎牙发送前检查，未发送弹幕',
        dispatched ? this.nextAllowedAt : null,
        safeFailureDetail(error),
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
