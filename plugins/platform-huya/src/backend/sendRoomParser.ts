/**
 * Strict, eval-free inline-script room parser (`parseHuyaSendRoom`) for Huya danmaku sending
 * and color privilege verification. Uses allowlisted `parse5` + bounded ECMAScript lexer.
 */

import { parse } from 'parse5'
import { isPlainObject } from './constants'

const MAX_PAGE_LENGTH = 2 * 1_048_576
const MAX_ROOM_JSON_LENGTH = 65_536
const MAX_STREAM_LENGTH = 1_048_576
const MAX_JSON_DEPTH = 32
const MAX_INT64 = 0x7fff_ffff_ffff_ffffn
const MAX_JS_CONTEXT_DEPTH = 256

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
  'await', 'case', 'default', 'delete', 'do', 'else', 'export', 'extends',
  'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void', 'yield',
])
const NON_STATEMENT_END_KEYWORDS = new Set([
  'await', 'case', 'catch', 'class', 'const', 'default', 'delete', 'do',
  'else', 'export', 'extends', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'let', 'new', 'of', 'switch', 'throw', 'try', 'typeof',
  'var', 'void', 'while', 'with',
])
const RESTRICTED_LINE_BREAK_KEYWORDS = new Set(['break', 'continue', 'debugger'])
const UNICODE_ID_START = /^\p{ID_Start}$/u
const UNICODE_ID_CONTINUE = /^[\p{ID_Continue}\u200c\u200d]$/u

export interface HuyaSendRoomInfo {
  readonly room: string
  readonly presenterUid: bigint
  readonly topSid: bigint
  readonly subSid: bigint
  readonly isSecret: boolean
}

export type HuyaSendRoomParseResult =
  | { readonly ok: true; readonly room: HuyaSendRoomInfo }
  | { readonly ok: false; readonly code: 'huya-room-invalid' | 'huya-room-locked' | 'huya-send-channel-unavailable' }

interface Parse5Node {
  nodeName?: string
  tagName?: string
  attrs?: Array<{ name: string; value: string }>
  childNodes?: Parse5Node[]
  value?: string
}

function positiveInt64(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= MAX_INT64 ? parsed : null
}

function isAbsentOrZeroId(value: unknown): boolean {
  return value === undefined || value === null || value === '' || value === 0 || value === '0'
}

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

  get position(): number { return this.pos }
  get contextDepth(): number { return this.context.length }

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

  peekIsAssignmentEquals(): boolean {
    const skipped = skipWsAndComments(this.source, this.pos, this.limit, this.pos === 0)
    if (skipped.unterminated || skipped.index >= this.limit) return false
    const idx = skipped.index
    if (this.source[idx] !== '=') return false
    const next = this.source[idx + 1]
    return next !== '=' && next !== '>'
  }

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
    return { kind: 'invalid', value: '', start, end: this.limit, hadLineBreakBefore: false, depthBefore, atStatementStart: false }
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
      if (ch === '[') { inClass = true; pos++; continue }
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
      return { kind: 'eof', value: '', start: this.pos, end: this.pos, hadLineBreakBefore: hadLineBreak, depthBefore, atStatementStart: this.atStatementStart }
    }

    const start = this.pos
    const ch = this.source[start]!

    if (hadLineBreak && this.inStatementScope()) {
      if (this.restrictedLineBreak) {
        this.exprAllowed = true
        this.atStatementStart = true
      } else if (this.canEndStatement) {
        const nextCanBeginStatement = ch === ';' || ch === '{' || ch === '}' || ch === '#'
          || isIdentStartAt(this.source, start) > 0 || scanUnicodeEscapeLen(this.source, start, this.limit) > 0
        if (nextCanBeginStatement) this.atStatementStart = true
      }
    }
    const tokenStmtStart = this.atStatementStart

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
      return { kind: 'string', value: this.source.slice(start, end), start, end, hadLineBreakBefore: hadLineBreak, depthBefore, atStatementStart: tokenStmtStart }
    }

    if (ch === '`') return this.scanTemplateChunk(start, false, hadLineBreak, depthBefore)
    if (ch === '/' && this.exprAllowed) return this.scanRegexLiteral(start, hadLineBreak, depthBefore, tokenStmtStart)
    if ((ch >= '0' && ch <= '9') || (ch === '.' && start + 1 < this.limit && this.source[start + 1]! >= '0' && this.source[start + 1]! <= '9')) {
      return this.scanNumber(start, hadLineBreak, depthBefore, tokenStmtStart)
    }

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
      return { kind: 'ident', value: this.source.slice(start, body.end), start, end: body.end, hadLineBreakBefore: hadLineBreak, depthBefore, atStatementStart: tokenStmtStart }
    }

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
          this.inFunctionHeader = { kind: tokenStmtStart || wasTopLevelAsync ? 'paren_fn_decl' : 'paren_fn_expr', depth: this.context.length }
          this.exprAllowed = false
          this.canEndStatement = false
        } else if (word === 'class') {
          this.inClassHeader = { kind: tokenStmtStart ? 'brace_stat' : 'brace_fn_expr', depth: this.context.length }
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
      return { kind: 'ident', value: ident.ident, start, end: ident.end, hadLineBreakBefore: hadLineBreak, depthBefore, atStatementStart: tokenStmtStart }
    }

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
      if (top === 'brace_tmpl') return this.scanTemplateChunk(start, true, hadLineBreak, depthBefore)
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

    return { kind: 'punct', value: punct, start, end, hadLineBreakBefore: hadLineBreak, depthBefore, atStatementStart: tokenStmtStart }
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
        try { return { ok: true, value: JSON.parse(source.slice(start, i + 1)) as unknown, end: i + 1 } } catch { return { ok: false } }
      }
    }
  }
  return { ok: false }
}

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
        try { return { ok: true, value: JSON.parse(unescaped) as unknown, end: i } } catch { return { ok: false } }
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
  let decodedText: string
  try { decodedText = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return null }
  try {
    const parsed = JSON.parse(decodedText) as unknown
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
    const decoded = decodeBase64JsonObject(source.slice(start + 1, close), maxLen)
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
        const decoded = decodeBase64JsonObject(source.slice(bodyStart, pos), maxLen)
        return decoded ? { ok: true, stream: decoded, end: pos + closeEntity.length } : { ok: false }
      }
      pos++
    }
    return { ok: false }
  }
  return { ok: false }
}

function parseHyPlayerConfig(
  source: string,
  index: number,
  maxLen: number,
): { ok: true; stream?: Record<string, unknown>; end: number } | { ok: false } {
  const start = skipWsAndComments(source, index).index
  if (source[start] !== '{') return { ok: false }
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
          if (source[valStart] === '{') {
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
    if (tok.kind === 'punct' && tok.value === ',' && lexer.contextDepth === 1) expectingKey = true
    else if (tok.depthBefore === 1) expectingKey = false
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

  const parseAssignedTarget = (script: string, lexer: JsLexer, targetName: string): boolean => {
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

  const liveInfos: Record<string, unknown>[] = []
  const streamLines: Record<string, unknown>[] = []
  for (const stream of scanned.streams) {
    if (stream.data === undefined) continue
    if (!Array.isArray(stream.data) || stream.data.length > 100) return { ok: false, code: 'huya-room-invalid' }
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

  let isSecret: boolean | null = null
  for (const roomObj of scanned.rooms) {
    const canonical = positiveInt64(roomObj.profileRoom)
    if (canonical === null || String(canonical) !== expectedRoom) return { ok: false, code: 'huya-room-invalid' }
    const secret = parseStrictSecretFlag(roomObj.isSecret)
    if (!secret.ok) return { ok: false, code: 'huya-room-invalid' }
    if (isSecret !== null && isSecret !== secret.value) return { ok: false, code: 'huya-room-invalid' }
    isSecret = secret.value
  }

  for (const profileObj of scanned.profiles) {
    if (!Object.prototype.hasOwnProperty.call(profileObj, 'profileRoom') || profileObj.profileRoom === undefined) continue
    const profileRoom = positiveInt64(profileObj.profileRoom)
    if (profileRoom === null || String(profileRoom) !== expectedRoom) return { ok: false, code: 'huya-room-invalid' }
  }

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

  let channelPair: { topSid: bigint; subSid: bigint } | null = null
  const mergeChannelPair = (
    current: { topSid: bigint; subSid: bigint } | null,
    extracted: { ok: true; pair: { topSid: bigint; subSid: bigint } | null } | { ok: false },
  ): { ok: true; pair: { topSid: bigint; subSid: bigint } | null } | { ok: false } => {
    if (!extracted.ok) return { ok: false }
    if (extracted.pair !== null) {
      if (current !== null && (current.topSid !== extracted.pair.topSid || current.subSid !== extracted.pair.subSid)) {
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

  if (isSecret === true) return { ok: false, code: 'huya-room-locked' }
  if (presenterUid === null) return { ok: false, code: 'huya-room-invalid' }
  if (channelPair === null) return { ok: false, code: 'huya-send-channel-unavailable' }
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
