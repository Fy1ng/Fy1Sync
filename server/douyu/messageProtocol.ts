/** Bounded wire helpers for account-owned, one-shot Douyu gateway connections. */
import { createHash } from 'node:crypto'
import { encodeFrame, serializeStt } from '../danmaku/douyuProtocol'

export const MAX_TEXT_UNITS = 500
export const MAX_TEXT_BYTES = 2_000
export const MAX_SIGN_ITERATIONS = 10_000
export const MAX_FRAME_BYTES = 262_144
export const MAX_BUFFER_BYTES = 1_048_576
export const MAX_TOTAL_BYTES = 2_097_152
export const MAX_COOLDOWN_MS = 86_400_000
export type GatewayMessage = Record<string, string>

export class MessageProtocolError extends Error {
  readonly stage?: string
  readonly frameType?: string
  constructor(stage?: string, frameType?: string) {
    super('Unsupported Douyu message protocol.')
    this.name = 'MessageProtocolError'
    if (stage) this.stage = stage
    if (frameType && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(frameType)) this.frameType = frameType
  }
}
const invalid = (stage?: string, frameType?: string): never => { throw new MessageProtocolError(stage, frameType) }
const CRITICAL_GATEWAY_TYPES = new Set([
  'loginres', 'livres', 'keeplive', 'initcl', 'fdm', 'chatres', 'error', 'blst', 'gbi', 'bgbi', 'memberinfores',
])
function extractUnambiguousNonCriticalType(payload: string): string | null {
  if (!payload.endsWith('/') || payload.includes('\0')) return null
  const segments = payload.slice(0, -1).split('/')
  if (segments.length > 1_024) return null
  let found: string | null = null
  for (const segment of segments) {
    if (!segment.startsWith('type@=')) continue
    if (found !== null) return null
    const rawType = segment.slice(6)
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(rawType)) return null
    found = rawType
  }
  if (!found || CRITICAL_GATEWAY_TYPES.has(found)) return null
  return found
}
function isUnambiguousFdmPayload(payload: string): boolean {
  if (!payload.endsWith('/') || payload.includes('\0')) return false
  const segments = payload.slice(0, -1).split('/')
  if (segments.length > 1_024) return false
  let found: string | null = null
  for (const segment of segments) {
    if (!segment.startsWith('type@=')) continue
    if (found !== null) return false
    found = segment.slice(6)
  }
  return found === 'fdm'
}
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

export function unsigned(value: unknown, maximum: number): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))) return null
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 && number <= maximum ? number : null
}

function wellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

export function normalizeMessageText(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_TEXT_UNITS || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) || !wellFormed(value)) return null
  const text = value.trim()
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return null
  // Mirrors nodeCombine followed by the gateway's chatmessage hook.
  return text.replace(/\\/g, '\\\\').replace(/\\/g, '\uff3c').replace(/\uff3c\uff3c/g, '\uff3c')
}

export interface MessageCredentials {
  uid: string
  did: string
  username: string
  password: string
  ltkid: string
  biz: string
  stk: string
  jwt: string
}

const COOKIE_NAMES = new Set(['acf_uid', 'acf_did', 'dy_did', 'did', 'acf_username', 'acf_auth_wl', 'acf_ltkid', 'acf_biz', 'acf_stk', 'acf_dmjwt_token'])

/** CookieStore orders/selects duplicates while domain information is still available. */
function inspectMessageCredentials(header: unknown): { credentials: MessageCredentials | null; missingFields: string[] } {
  const invalid = (...missingFields: string[]) => ({ credentials: null, missingFields })
  if (typeof header !== 'string' || header.length > 32_768 || /[\x00-\x1f\x7f]/.test(header)) return invalid('Cookie')
  const fields = new Map<string, string>()
  for (const part of header.split(';')) {
    if (!part.trim()) continue
    const separator = part.indexOf('=')
    if (separator <= 0) return invalid('Cookie')
    const name = part.slice(0, separator).trim()
    if (!COOKIE_NAMES.has(name)) continue
    if (fields.has(name)) continue
    let value: string
    try { value = decodeURIComponent(part.slice(separator + 1).trim()) } catch { return invalid(name) }
    if (value.length > 4_096 || /[\s\x00-\x1f\x7f-\x9f]/.test(value) || !wellFormed(value) || /^(null|undefined)$/i.test(value)) return invalid(name)
    fields.set(name, value)
  }
  const uid = fields.get('acf_uid') ?? ''
  const did = ['acf_did', 'dy_did', 'did'].map(name => fields.get(name)).find(value => /^[a-fA-F0-9]{32}$/.test(value ?? '')) ?? ''
  const username = fields.get('acf_username') ?? ''
  const missingFields: string[] = []
  if (!/^[1-9][0-9]{0,19}$/.test(uid)) missingFields.push('acf_uid')
  if (!did) missingFields.push('acf_did', 'dy_did', 'did')
  if (!username || username.length > 256) missingFields.push('acf_username')
  const password = fields.get('acf_auth_wl') ?? ''
  const jwt = fields.get('acf_dmjwt_token') ?? ''
  const ltkid = fields.get('acf_ltkid') ?? ''
  const biz = fields.get('acf_biz') ?? ''
  const stk = fields.get('acf_stk') ?? ''
  for (const name of ['acf_auth_wl', 'acf_dmjwt_token', 'acf_ltkid', 'acf_biz', 'acf_stk']) {
    const value = fields.get(name)
    if (value && !/^[A-Za-z0-9._~+\/=:-]+$/.test(value)) missingFields.push(name)
  }
  if (!password && !jwt && !(ltkid && biz && stk)) {
    for (const name of ['acf_auth_wl', 'acf_dmjwt_token', 'acf_ltkid', 'acf_biz', 'acf_stk']) if (!fields.get(name)) missingFields.push(name)
  }
  return missingFields.length ? invalid(...missingFields) : { credentials: { uid, did, username, password, ltkid, biz, stk, jwt }, missingFields }
}

export function messageCredentials(header: unknown): MessageCredentials | null { return inspectMessageCredentials(header).credentials }

/** Public diagnostic: fixed field names only, never credential values or raw errors. */
export function messageCredentialStatus(header: unknown): { canSend: boolean; missingCredentialFields: string[] } {
  const result = inspectMessageCredentials(header)
  return { canSend: result.credentials !== null, missingCredentialFields: result.missingFields }
}

type SigningKey = { key: string; version: string }
export type MessageSigningKeys = { nonce: string; iterations: number; login: SigningKey; heartbeat: SigningKey }
export type MessageChallenge = { nonce: string; iterations: number }

const boundedAscii = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && /^[\x21-\x7e]+$/.test(value)
function keyPart(value: unknown): SigningKey {
  const data = object(value)
  if (!boundedAscii(data?.key, 1_024) || !boundedAscii(data?.key_ver, 32) || !/^[A-Za-z0-9_.-]+$/.test(data.key_ver)) return invalid()
  return { key: data.key, version: data.key_ver }
}

export function messageSigningKeys(payload: unknown): MessageSigningKeys {
  const envelope = object(payload)
  const data = object(envelope?.data)
  const cpp = object(data?.cpp)
  const iterations = unsigned(data?.enc_time, MAX_SIGN_ITERATIONS)
  if (envelope?.error !== 0 || !boundedAscii(data?.rand_str, 512) || iterations === null) return invalid()
  return { nonce: data.rand_str, iterations, login: keyPart(cpp?.danmu), heartbeat: keyPart(cpp?.heartbeat) }
}

export function messageChallenge(message: GatewayMessage): MessageChallenge {
  const iterations = unsigned(message.its, MAX_SIGN_ITERATIONS)
  if (!boundedAscii(message.nonce, 512) || iterations === null) return invalid()
  return { nonce: message.nonce, iterations }
}

const md5 = (value: string): string => createHash('md5').update(value, 'utf8').digest('hex')

/** Official common_6a22e8b WebEncrypt.sign. No remote code is evaluated. */
export function signMessageGateway(type: 'login' | 'heartbeat', keys: MessageSigningKeys, room: string, did: string, timestamp: number, challenge?: MessageChallenge): { alg_ver: string; key_ver: string; sig: string } {
  const part = keys[type]
  if (challenge && unsigned(challenge.iterations, MAX_SIGN_ITERATIONS) === null) return invalid()
  // The official signer uses enc_time || key.enc_time: a zero server challenge
  // falls back to the seed iteration count while preserving the challenge nonce.
  const iterations = challenge?.iterations || keys.iterations
  if (unsigned(iterations, MAX_SIGN_ITERATIONS) === null || !Number.isSafeInteger(timestamp) || timestamp < 0) return invalid()
  let hash = challenge?.nonce ?? keys.nonce
  for (let index = 0; index < iterations; index++) hash = md5(hash + part.key)
  return { alg_ver: '1.0', key_ver: part.version, sig: md5(hash + part.key + room + did + timestamp) }
}

export function messageLogin(room: string, credentials: MessageCredentials, timestamp: number): Record<string, string | number> {
  const salt = "r5*^5;}2#${XF[h+;'./.Q'1;,-]f'p["
  return {
    type: 'loginreq', roomid: room, dfl: '', username: credentials.username,
    password: credentials.password, ltkid: credentials.ltkid, biz: credentials.biz,
    stk: credentials.stk, jwt: credentials.jwt, devid: credentials.did,
    ct: 0, pt: 2, cvr: '0', tvr: '7', apd: '', rt: timestamp,
    vk: md5(String(timestamp) + salt + credentials.did), ver: '20220825', aver: '218101901',
    dmbt: 'chrome', dmbv: '144',
  }
}

export function gatewayAddress(payload: unknown): string {
  const envelope = object(payload)
  const gateways = object(envelope?.data)?.wss
  if (envelope?.error !== 0 || !Array.isArray(gateways) || gateways.length < 1 || gateways.length > 16) return invalid()
  const addresses: string[] = []
  for (const item of gateways) {
    const gateway = object(item)
    const port = unsigned(gateway?.port, 6_675)
    if (gateway?.domain !== 'wsproxy.douyu.com' || port === null || port < 6_671) return invalid()
    const url = new URL(`wss://${gateway.domain}:${port}/`)
    if (url.protocol !== 'wss:' || url.hostname !== 'wsproxy.douyu.com' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.port !== String(port)) return invalid()
    addresses.push(url.href)
  }
  return addresses[0]!
}

export function encodeMessageFrame(fields: Record<string, string | number>): Buffer {
  const frame = encodeFrame(serializeStt(fields))
  if (frame.byteLength > MAX_FRAME_BYTES) return invalid()
  return frame
}

function unescape(value: string): string {
  if (/@(?![AS])/u.test(value)) return invalid()
  return value.replace(/@S/g, '/').replace(/@A/g, '@')
}

function parseSttFields(payload: string): GatewayMessage {
  if (!payload.endsWith('/') || payload.includes('\0')) return invalid()
  const parts = payload.slice(0, -1).split('/')
  if (parts.length > 1_024) return invalid()
  const fields: GatewayMessage = Object.create(null) as GatewayMessage
  for (const part of parts) {
    const separator = part.indexOf('@=')
    if (separator < 1) return invalid()
    const name = unescape(part.slice(0, separator))
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || Object.hasOwn(fields, name)) return invalid()
    fields[name] = unescape(part.slice(separator + 2))
  }
  return fields
}

export function parseMessagePayload(payload: string): GatewayMessage {
  const fields = parseSttFields(payload)
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(fields.type ?? '')) return invalid()
  return fields
}

export interface DouyuFdmColorEntry {
  color: number
  unlocked: boolean
  unlockLevel?: number
}

/**
 * Current gateway fdm.list is an STT array of STT records, with col/ul/ubl.
 * Official ChatToolBarServices (02d75) maps ul to the unlocked status. Only the
 * ordinary 1..6 palette with an explicit ul=1 is unlocked here; 0 stays default.
 */
export function messageColorPaletteDetails(encoded: unknown): ReadonlyMap<number, DouyuFdmColorEntry> {
  if (typeof encoded !== 'string' || encoded.length > 8_192) return invalid()
  const details = new Map<number, DouyuFdmColorEntry>()
  if (!encoded) return details
  if (!encoded.endsWith('/')) return invalid()
  const rows = encoded.slice(0, -1).split('/')
  if (rows.length > 32) return invalid()
  const seen = new Set<number>()
  for (const row of rows) {
    const fields = parseSttFields(unescape(row))
    const color = unsigned(fields.col, 255)
    const unlocked = unsigned(fields.ul, 255)
    const unlockLevel = fields.ubl === undefined ? undefined : (unsigned(fields.ubl, 1_000) ?? undefined)
    if (color === null || unlocked === null || seen.has(color)) return invalid()
    seen.add(color)
    if (color >= 1 && color <= 6) {
      details.set(color, {
        color,
        unlocked: unlocked === 1,
        ...(unlockLevel !== undefined && unlockLevel > 0 ? { unlockLevel } : {}),
      })
    }
  }
  return details
}

export function messageColorPalette(encoded: unknown): ReadonlySet<number> {
  const details = messageColorPaletteDetails(encoded)
  const palette = new Set([0])
  for (const entry of details.values()) {
    if (entry.unlocked) palette.add(entry.color)
  }
  return palette
}

export class MessageFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private totalBytes = 0
  private frames = 0
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private readonly tolerateNonCritical: boolean
  private readonly tolerateMalformedFdm: boolean

  constructor(options: { tolerateNonCritical?: boolean; tolerateMalformedFdm?: boolean } = {}) {
    this.tolerateNonCritical = options.tolerateNonCritical === true
    this.tolerateMalformedFdm = options.tolerateMalformedFdm === true
  }

  feed(value: unknown): GatewayMessage[] {
    const data = value instanceof ArrayBuffer ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null
    if (!data || data.byteLength > MAX_BUFFER_BYTES) return invalid('frame-input')
    this.totalBytes += data.byteLength
    if (this.totalBytes > MAX_TOTAL_BYTES || this.buffer.byteLength + data.byteLength > MAX_BUFFER_BYTES) return invalid('frame-bounds')
    this.buffer = Buffer.concat([this.buffer, data])
    const messages: GatewayMessage[] = []
    let offset = 0
    while (offset + 4 <= this.buffer.byteLength) {
      const length = this.buffer.readUInt32LE(offset)
      if (length < 9 || length + 4 > MAX_FRAME_BYTES) return invalid('frame-length')
      const end = offset + 4 + length
      if (end > this.buffer.byteLength) break
      if (this.buffer.readUInt32LE(offset + 4) !== length || this.buffer.readUInt16LE(offset + 8) !== 690 || this.buffer[offset + 10] !== 0 || this.buffer[offset + 11] !== 0 || this.buffer[end - 1] !== 0) return invalid('frame-header')
      if (++this.frames > 1_024) return invalid('frame-count')
      let text: string
      try { text = this.decoder.decode(this.buffer.subarray(offset + 12, end - 1)) } catch { return invalid('frame-utf8') }
      try {
        messages.push(parseMessagePayload(text))
      } catch {
        const skippable = this.tolerateNonCritical ? extractUnambiguousNonCriticalType(text) : null
        const skippableFdm = !skippable && this.tolerateMalformedFdm && isUnambiguousFdmPayload(text)
        if (!skippable && !skippableFdm) {
          const match = /^type@=([A-Za-z_][A-Za-z0-9_]{0,31})\//.exec(text)
          return invalid('stt-parse', match?.[1])
        }
      }
      offset = end
    }
    this.buffer = Buffer.from(this.buffer.subarray(offset))
    return messages
  }

  clear(): void { this.buffer = Buffer.alloc(0) }
}

export function receiptMatch(message: GatewayMessage, expected: { uid: string; room: string; text: string; cst: string }): 'match' | 'mismatch' | 'unassociated' {
  for (const name of ['uid', 'userid', 'sender']) if (Object.hasOwn(message, name) && message[name] !== expected.uid) return 'mismatch'
  for (const name of ['rid', 'roomid']) if (Object.hasOwn(message, name) && message[name] !== expected.room) return 'mismatch'
  for (const name of ['txt', 'content']) if (Object.hasOwn(message, name) && message[name] !== expected.text) return 'mismatch'
  if (Object.hasOwn(message, 'cst')) return message.cst === expected.cst ? 'match' : 'mismatch'
  return message.uid === expected.uid && message.rid === expected.room && (message.txt === expected.text || message.content === expected.text) ? 'match' : 'unassociated'
}
