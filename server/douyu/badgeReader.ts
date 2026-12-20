/** Read-only Douyu fan-badge HTML page reader & parser for core badge-age insights. */

import { parse, type DefaultTreeAdapterTypes, type ParserError } from 'parse5'
import { hostAllowed } from '../config'
import { dnsResolver, safeFetch } from '../safeFetch'
import type { DouyuActionDependencies } from './actions'
import { abortable, cancelBody, cancelled } from './actionHttp'
import { readPlatformText } from '../platformResponse'

const HOST = 'www.douyu.com'
const ORIGIN = `https://${HOST}`
const BADGES_URL = `${ORIGIN}/member/cp/getFansBadgeList`
const MAX_HTML_BYTES = 1_048_576
const MAX_ROWS = 128
const MAX_UNIX_SECONDS = 253_402_300_799
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'
const INERT_ELEMENTS = new Set(['script', 'style', 'template', 'noscript', 'textarea', 'iframe', 'object', 'embed', 'select', 'xmp', 'plaintext'])
const EMPTY_BADGE_TEXT = new Set(['暂无粉丝牌', '暂无粉丝徽章', '您还没有粉丝牌', '你还没有粉丝牌'])
const CONTROL_TEXT = /[\x00-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\uD800-\uDFFF]/gu

type HtmlNode = DefaultTreeAdapterTypes.Node
type HtmlElement = DefaultTreeAdapterTypes.Element

export interface DouyuBadgeRow {
  room: string
  badgeName: string
  acquiredAt: number | null
  heldDays: number | null
}

function fail(): never { throw new Error('斗鱼粉丝牌页面数据无法确认，请刷新后重试') }
function isElement(node: HtmlNode): node is HtmlElement { return 'tagName' in node }
function ignored(node: HtmlNode): boolean {
  return isElement(node) && (node.namespaceURI !== HTML_NAMESPACE || INERT_ELEMENTS.has(node.tagName))
}
function attr(node: HtmlElement, name: string): string | undefined {
  return node.attrs.find(attribute => attribute.name === name)?.value
}
function marked(node: HtmlElement): boolean {
  return (attr(node, 'class') ?? '').split(/[\t\n\f\r ]+/).includes('fans-badge-list')
}
function normalizedText(value: string): string {
  return value.replace(CONTROL_TEXT, '').replace(/\s+/gu, ' ').trim()
}

function descendants(root: HtmlNode, visitor: (node: HtmlNode, depth: number) => boolean | void, onIgnored?: (node: HtmlNode) => void): void {
  let visited = 0
  const walk = (node: HtmlNode, depth: number) => {
    if (++visited > 20_000 || depth > 128) fail()
    if (ignored(node)) { onIgnored?.(node); return }
    if (visitor(node, depth) === false) return
    if ('childNodes' in node) for (const child of node.childNodes) walk(child, depth + 1)
  }
  walk(root, 0)
}

function rowText(row: HtmlElement): string {
  const parts: string[] = []
  descendants(row, node => {
    if (node !== row && isElement(node) && node.tagName === 'table') return false
    if (node.nodeName === '#text' && 'value' in node) parts.push(node.value)
  })
  return normalizedText(parts.join(' '))
}

function rowFingerprint(row: HtmlElement): string {
  const parts: unknown[] = []
  descendants(row, (node, depth) => {
    if (node !== row && isElement(node) && node.tagName === 'table') return false
    if (isElement(node)) {
      parts.push([depth, node.tagName, node.attrs.map(item => [item.name, item.value]).sort(([l], [r]) => l! < r! ? -1 : l! > r! ? 1 : 0)])
    } else if (node.nodeName === '#text' && 'value' in node) {
      const value = node.value.replace(/\s+/gu, ' ').trim()
      if (value) parts.push([depth, 'text', value])
    }
  })
  const result = JSON.stringify(parts)
  if (result.length > 16_384) fail()
  return result
}

function inHeaderOrFooter(row: HtmlElement, table: HtmlElement): boolean {
  for (let node = row.parentNode; node && node !== table; node = 'parentNode' in node ? node.parentNode : null) {
    if (isElement(node) && (node.tagName === 'thead' || node.tagName === 'tfoot')) return true
  }
  return false
}

export function parseDouyuBadgeRows(html: string, now: number): DouyuBadgeRow[] {
  if (!Number.isSafeInteger(now) || now < 0) fail()
  if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) fail()
  const errors: ParserError[] = []
  const document = parse(html, {
    scriptingEnabled: true,
    sourceCodeLocationInfo: true,
    onParseError: error => {
      if (errors.length >= 1_000) fail()
      if (error.code !== 'missing-doctype' && error.code !== 'non-conforming-doctype') errors.push(error)
    },
  })
  const tables: Array<{ table: HtmlElement; marker: HtmlElement }> = []
  descendants(document, node => {
    if (!isElement(node)) return
    if (node.tagName === 'title' && /登录|登錄|\blog[ -]?in\b|\bsign[ -]?in\b/i.test(rowText(node))) fail()
    if (node.tagName !== 'table') return
    let marker: HtmlElement | undefined
    for (let parent: HtmlNode | null = node; parent; parent = 'parentNode' in parent ? parent.parentNode : null) {
      if (isElement(parent) && marked(parent)) { marker = parent; break }
    }
    if (!marker) return
    tables.push({ table: node, marker })
    if (tables.length > 8) fail()
    return false
  }, node => {
    if (!isElement(node) || node.namespaceURI === HTML_NAMESPACE) return
    const location = node.sourceCodeLocation
    if (location?.startTag && !location.endTag && !html.slice(location.startTag.startOffset, location.startTag.endOffset).trimEnd().endsWith('/>')) fail()
  })
  if (!tables.length) fail()
  const found = new Map<string, { row: DouyuBadgeRow; fingerprint: string }>()
  let rowCount = 0
  let emptyTables = 0
  for (const { table, marker } of tables) {
    const location = table.sourceCodeLocation
    const markerLocation = marker.sourceCodeLocation?.startTag
    if (!location?.startTag || !location.endTag || !markerLocation) fail()
    if (errors.some(error => (error.startOffset >= location.startOffset && error.startOffset < location.endOffset)
      || (error.startOffset >= markerLocation.startOffset && error.startOffset < markerLocation.endOffset))) fail()
    let targetRows = 0
    let explicitEmpty = false
    descendants(table, node => {
      if (!isElement(node)) return
      if (node !== table && node.tagName === 'table') return false
      if (node.tagName !== 'tr') return
      const cells = node.childNodes.filter((child): child is HtmlElement => isElement(child) && ['td', 'th'].includes(child.tagName))
      const room = attr(node, 'data-fans-room')
      if (room !== undefined) {
        if (!node.sourceCodeLocation?.startTag || !/^[1-9][0-9]{0,11}$/.test(room)
          || !cells.some(cell => cell.tagName === 'td') || ++rowCount > MAX_ROWS) fail()
        targetRows++
        const fingerprint = rowFingerprint(node)
        const previous = found.get(room)
        if (previous && previous.fingerprint !== fingerprint) fail()
        if (!previous) {
          const raw = attr(node, 'data-fans-gbdgts')
          const seconds = raw && /^[1-9][0-9]{0,11}$/.test(raw) ? Number(raw) : null
          const acquiredAt = seconds !== null && seconds <= MAX_UNIX_SECONDS && seconds * 1000 <= now ? seconds * 1000 : null
          const heldDays = acquiredAt === null ? null : Math.floor((now - acquiredAt) / 86_400_000)
          found.set(room, {
            row: { room, badgeName: `房间 ${room}`, acquiredAt, heldDays },
            fingerprint,
          })
        }
      } else {
        if (node.attrs.some(attribute => attribute.name.startsWith('data-fans-'))) fail()
        if (inHeaderOrFooter(node, table) || cells.some(cell => cell.tagName === 'th')) return false
        const text = rowText(node)
        if (EMPTY_BADGE_TEXT.has(text.replace(/\s+/gu, '').replace(/[.。!！]$/u, ''))) explicitEmpty = true
        else if (text) fail()
      }
      return false
    })
    if ((!targetRows && !explicitEmpty) || (targetRows && explicitEmpty)) fail()
    if (explicitEmpty) emptyTables++
  }
  if (emptyTables && found.size) fail()
  return [...found.values()].map(({ row }) => ({ ...row }))
}

export async function readDouyuBadgePage(
  accountId: string,
  deps: DouyuActionDependencies,
  signal: AbortSignal,
): Promise<{ html: string }> {
  if (signal.aborted) throw cancelled()
  if (!deps.proxy.enabled || !hostAllowed(HOST, deps.proxy.hosts)) throw new Error('粉丝牌读取已禁用')
  const cookie = await abortable(deps.cookieHeader(accountId, BADGES_URL), signal)
  if (!cookie) throw new Error('当前斗鱼账号未登录')
  const network = typeof deps.network === 'function' ? deps.network() : deps.network
  const { response } = await safeFetch(BADGES_URL, {
    ...deps.proxy,
    hosts: [HOST],
    maxRedirects: 0,
    allowNonStandardPorts: false,
  }, {
    method: 'GET',
    signal,
    ...(network ? { network } : {}),
    resolve: deps.resolve ?? dnsResolver,
    headers: {
      Cookie: cookie,
      Referer: `${ORIGIN}/`,
      Accept: 'text/html,application/xhtml+xml,*/*',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    },
    fetchImpl: async (input, init) => {
      const target = new URL(String(input))
      if (target.origin !== ORIGIN) throw new Error('Unexpected redirect')
      return (deps.request ?? fetch)(input, init)
    },
  })
  if (response.status !== 200 || response.redirected || (response.url && response.url !== BADGES_URL)) {
    cancelBody(response)
    throw new Error('斗鱼粉丝牌页面读取失败')
  }
  const html = await readPlatformText(response, signal)
  if (!html.trim()) fail()
  return { html }
}
