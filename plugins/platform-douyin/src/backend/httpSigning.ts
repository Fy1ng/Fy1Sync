/**
 * Self-contained Douyin HTTP signing primitives:
 * - Portable SM3 + A-Bogus query signer (`douyinSm3`, `signDouyinHttpQuery`)
 * - Browser UA normalization & guard header diagnostics
 * - Signing material validation & cookie fingerprint binding (`douyinCookieFingerprint`,
 *   `validateDouyinSigningMaterial`, `parseDouyinSigningSnapshot`, `extractDouyinSigningMaterial`)
 * - SecureSDK TicketGuard headers & PageGuard cookie (`signDouyinTicketHeaders`, `signDouyinPageGuard`)
 * - Anonymous signing resources (pinned peer cert + server timestamp calibration)
 * - Anonymous `msToken` bootstrap (`acquireDouyinHttpToken`)
 * - Current-user login identity parser (`DOUYIN_LOGIN_IDENTITY_URL`, `parseDouyinLoginIdentity`)
 */

import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomInt,
  sign,
  timingSafeEqual,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import type { PluginNetRequest, PluginNetResponse } from '../../../../packages/plugin-sdk'
import {
  abortable,
  asRecord,
  DOUYIN_ORIGIN,
  DOUYIN_PLATFORM_ID,
  DOUYIN_REFERER,
  DOUYIN_USER_AGENT,
  extractSetCookies,
  isValidUint64Id,
  readHeaderCaseInsensitive,
} from './constants'

// ---------------------------------------------------------------------------
// 1. Browser context & guard diagnostics
// ---------------------------------------------------------------------------

export function douyinBrowserUserAgent(raw?: string): string {
  if (typeof raw !== 'string' || raw.length > 512 || /[\x00-\x1f\x7f]/.test(raw)) return DOUYIN_USER_AGENT
  const value = raw
    .replace(/\b(?:Electron|Fy1Sync|stream-syncer)\/[^\s]+\s*/gi, '')
    .replace(/\bHeadlessChrome\//g, 'Chrome/')
    .trim()
  return /\bChrome\/\d+\.\d+\.\d+\.\d+\b/.test(value) ? value : DOUYIN_USER_AGENT
}

export function douyinBrowserVersion(userAgent: string): string {
  return /\bChrome\/(\d+\.\d+\.\d+\.\d+)\b/.exec(userAgent)?.[1]
    ?? /\bChrome\/([^\s]+)/.exec(DOUYIN_USER_AGENT)![1]!
}

export interface DouyinGuardDiagnostics {
  guardResultPresent?: true
  guardResult?: number
  guardSecurityResultPresent?: true
  guardSecurityResult?: number
}

export function douyinGuardDiagnostics(headers: Readonly<Record<string, string>> | undefined): DouyinGuardDiagnostics {
  const result: DouyinGuardDiagnostics = {}
  for (const [header, present, code] of [
    ['bd-ticket-guard-result', 'guardResultPresent', 'guardResult'],
    ['bd-ticket-guard-sec-result', 'guardSecurityResultPresent', 'guardSecurityResult'],
  ] as const) {
    const raw = readHeaderCaseInsensitive(headers, header)
    if (raw === null) continue
    result[present] = true
    if (/^-?\d{1,8}$/.test(raw)) result[code] = Number(raw)
  }
  return result
}

// ---------------------------------------------------------------------------
// 2. Portable SM3 & A-Bogus HTTP query signer (F2 Apache-2.0 port)
// ---------------------------------------------------------------------------

const ABOGUS_ALPHABET = 'Dkdpgh2ZmsQB80/MfvV36XI1R45-WUAlEixNLwoqYTOPuzKFjJnry79HbGcaStCe'
const UA_ALPHABET = 'ckdp1h4ZKsUB80/Mfvw36XIgR25+WQAlEi7NLboqYTOPuzmFjJnryx9HVGDaStCe'
const ABOGUS_STATE = [
  121, 243, 55, 234, 103, 36, 47, 228, 30, 231, 106, 6, 115, 95, 78, 101, 250, 207, 198, 50, 139, 227, 220, 105, 97,
  143, 34, 28, 194, 215, 18, 100, 159, 160, 43, 8, 169, 217, 180, 120, 247, 45, 90, 11, 27, 197, 46, 3, 84, 72, 5, 68,
  62, 56, 221, 75, 144, 79, 73, 161, 178, 81, 64, 187, 134, 117, 186, 118, 16, 241, 130, 71, 89, 147, 122, 129, 65, 40,
  88, 150, 110, 219, 199, 255, 181, 254, 48, 4, 195, 248, 208, 32, 116, 167, 69, 201, 17, 124, 125, 104, 96, 83, 80,
  127, 236, 108, 154, 126, 204, 15, 20, 135, 112, 158, 13, 1, 188, 164, 210, 237, 222, 98, 212, 77, 253, 42, 170, 202,
  26, 22, 29, 182, 251, 10, 173, 152, 58, 138, 54, 141, 185, 33, 157, 31, 252, 132, 233, 235, 102, 196, 191, 223, 240,
  148, 39, 123, 92, 82, 128, 109, 57, 24, 38, 113, 209, 245, 2, 119, 153, 229, 189, 214, 230, 174, 232, 63, 52, 205,
  86, 140, 66, 175, 111, 171, 246, 133, 238, 193, 99, 60, 74, 91, 225, 51, 76, 37, 145, 211, 166, 151, 213, 206, 0,
  200, 244, 176, 218, 44, 184, 172, 49, 216, 93, 168, 53, 21, 183, 41, 67, 85, 224, 155, 226, 242, 87, 177, 146, 70,
  190, 12, 162, 19, 137, 114, 25, 165, 163, 192, 23, 59, 9, 94, 179, 107, 35, 7, 142, 131, 239, 203, 149, 136, 61, 249,
  14, 156,
]
const ABOGUS_ORDER = [
  18, 20, 52, 26, 30, 34, 58, 38, 40, 53, 42, 21, 27, 54, 55, 31, 35, 57, 39, 41, 43, 22, 28, 32, 60, 36, 23, 29, 33,
  37, 44, 45, 59, 46, 47, 48, 49, 50, 24, 25, 65, 66, 70, 71,
]
const FINGERPRINT = '1920|1080|1920|1080|0|0|0|0|1920|1080|1920|1080|1920|1080|24|24|Win32'
const rotate = (n: number, count: number) => (n << (count & 31)) | (n >>> ((32 - count) & 31))

export function douyinSm3(input: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64)
  padded.set(input)
  padded[input.length] = 128
  const view = new DataView(padded.buffer)
  view.setBigUint64(padded.length - 8, BigInt(input.length) * 8n)
  const hash = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600, 0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e]
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = new Int32Array(68)
    for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4)
    for (let i = 16; i < 68; i++) {
      const x = words[i - 16]! ^ words[i - 9]! ^ rotate(words[i - 3]!, 15)
      words[i] = x ^ rotate(x, 15) ^ rotate(x, 23) ^ rotate(words[i - 13]!, 7) ^ words[i - 6]!
    }
    let [a, b, c, d, e, f, g, h] = hash as [number, number, number, number, number, number, number, number]
    for (let i = 0; i < 64; i++) {
      const ss1 = rotate((rotate(a, 12) + e + rotate(i < 16 ? 0x79cc4519 : 0x7a879d8a, i)) | 0, 7)
      const ss2 = ss1 ^ rotate(a, 12)
      const ff = i < 16 ? a ^ b ^ c : (a & b) | (a & c) | (b & c)
      const gg = i < 16 ? e ^ f ^ g : (e & f) | (~e & g)
      const tt1 = (ff + d + ss2 + (words[i]! ^ words[i + 4]!)) | 0
      const tt2 = (gg + h + ss1 + words[i]!) | 0
      d = c
      c = rotate(b, 9)
      b = a
      a = tt1
      h = g
      g = rotate(f, 19)
      f = e
      e = tt2 ^ rotate(tt2, 9) ^ rotate(tt2, 17)
    }
    ;[a, b, c, d, e, f, g, h].forEach((value, i) => {
      hash[i] = hash[i]! ^ value
    })
  }
  const result = new Uint8Array(32)
  const output = new DataView(result.buffer)
  hash.forEach((value, i) => output.setInt32(i * 4, value))
  return result
}

function encodeCustomBase64(bytes: Uint8Array, alphabet: string): string {
  const standard = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  return Buffer.from(bytes).toString('base64').replace(/[A-Za-z0-9+/]/g, value => alphabet[standard.indexOf(value)]!)
}

function uaBytes(value: string): Uint8Array {
  const state = Array.from({ length: 256 }, (_, i) => i)
  const key = [0, 1, 14]
  let j = 0
  for (let i = 0; i < 256; i++) {
    j = (j + state[i]! + key[i % 3]!) & 255
    ;[state[i], state[j]] = [state[j]!, state[i]!]
  }
  j = 0
  let i = 0
  return Uint8Array.from(Buffer.from(value, 'ascii'), (byte) => {
    i = (i + 1) & 255
    j = (j + state[i]!) & 255
    ;[state[i], state[j]] = [state[j]!, state[i]!]
    return byte ^ state[(state[i]! + state[j]!) & 255]!
  })
}

export interface DouyinHttpSignerValues {
  start: number
  end: number
  random: readonly [number, number, number]
}

export function signDouyinHttpQuery(query: string, userAgent: string, values?: DouyinHttpSignerValues): string {
  if (
    typeof query !== 'string'
    || !query
    || query.length > 16_384
    || /[^\x21-\x7e]/.test(query)
    || /(?:^|&)a_bogus=/.test(query)
    || !userAgent
    || userAgent.length > 512
    || /[^\x20-\x7e]/.test(userAgent)
  ) {
    throw new Error('Invalid HTTP signing input')
  }
  const start = values?.start ?? Date.now()
  const digest = (value: string) => douyinSm3(douyinSm3(Buffer.from(`${value}cus`)))
  const params = digest(query)
  const body = digest('')
  const ua = douyinSm3(Buffer.from(encodeCustomBase64(uaBytes(userAgent), UA_ALPHABET)))
  const end = values?.end ?? Date.now()
  const random = values?.random ?? [randomInt(10000), randomInt(10000), randomInt(10000)]
  if (
    ![start, end].every(value => Number.isSafeInteger(value) && value >= 0 && value < 2 ** 48)
    || end < start
    || random.length !== 3
    || random.some(value => !Number.isInteger(value) || value < 0 || value >= 10000)
  ) {
    throw new Error('Invalid HTTP signing entropy')
  }
  const fields: Record<number, number> = {
    18: 44,
    31: 1,
    37: 14,
    38: params[21]!,
    39: params[22]!,
    40: body[21]!,
    41: body[22]!,
    42: ua[23]!,
    43: ua[24]!,
    48: 3,
    57: 6383 & 255,
    58: 6383 >>> 8,
    65: FINGERPRINT.length,
  }
  for (let i = 0; i < 4; i++) {
    fields[20 + i] = Math.floor(start / 2 ** ((3 - i) * 8)) & 255
    fields[44 + i] = Math.floor(end / 2 ** ((3 - i) * 8)) & 255
  }
  fields[24] = Math.floor(start / 2 ** 32)
  fields[25] = Math.floor(start / 2 ** 40)
  fields[49] = Math.floor(end / 2 ** 32)
  fields[50] = Math.floor(end / 2 ** 40)

  const bytes = ABOGUS_ORDER.map(id => fields[id] ?? 0)
  const checksum = bytes.reduce((value, byte) => value ^ byte, 0)
  bytes.push(...Buffer.from(FINGERPRINT), checksum)

  const state = [...ABOGUS_STATE]
  const encrypted: number[] = []
  let index = state[1]!
  let initial = 0
  let next = 0
  bytes.forEach((byte, offset) => {
    let sum: number
    if (!offset) {
      initial = state[index]!
      sum = index + initial
      state[1] = initial
      state[index] = index
    } else {
      sum = initial + next
    }
    encrypted.push(byte ^ state[sum & 255]!)
    next = state[(offset + 2) & 255]!
    const swapped = (index + next) & 255
    initial = state[swapped]!
    state[swapped] = state[(offset + 2) & 255]!
    state[(offset + 2) & 255] = initial
    index = swapped
  })
  const prefix = random.flatMap(n => [
    (n & 255 & 170) | 1,
    (n & 255 & 85) | 2,
    ((n >>> 8) & 170) | 5,
    ((n >>> 8) & 85) | 40,
  ])
  return encodeCustomBase64(Uint8Array.from([...prefix, ...encrypted]), ABOGUS_ALPHABET)
}

// ---------------------------------------------------------------------------
// 3. Signing material validation & snapshot parsing
// ---------------------------------------------------------------------------

export const DOUYIN_SIGNING_ORIGIN = 'https://live.douyin.com' as const
export const DOUYIN_SIGNING_AID = 6383 as const
export const DOUYIN_SIGNING_SCENE = 'web_protect' as const

export interface DouyinSigningCaptureContext {
  accountUid: string
  cookieFingerprint: string
  userAgent: string
}

export interface DouyinSigningSnapshot extends DouyinSigningCaptureContext {
  origin: typeof DOUYIN_SIGNING_ORIGIN
  cryptData: string
  serverData: string
  certificate?: string
}

export interface DouyinSigningMaterial extends DouyinSigningCaptureContext {
  schemaVersion: 1
  origin: typeof DOUYIN_SIGNING_ORIGIN
  aid: typeof DOUYIN_SIGNING_AID
  scene: typeof DOUYIN_SIGNING_SCENE
  privateKeyPem: string
  publicKeyPem: string
  ticket: string
  tsSign: string
  clientCertificate: string
  certificatePem?: string
  aesSignSafari?: string
  capturedAt: number
}

export class DouyinSigningMaterialError extends Error {
  readonly code = 'douyin-signing-material-invalid'
  constructor() {
    super('抖音发送签名材料缺失或不匹配')
  }
}

const safeText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)

export function douyinCookieFingerprint(header: string): string {
  if (typeof header !== 'string' || header.length > 32768 || /[\x00-\x1f\x7f]/.test(header)) {
    throw new DouyinSigningMaterialError()
  }
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const matched = /^\s*(sessionid|sessionid_ss)=([^;\s]+)\s*$/.exec(part)
    if (!matched) continue
    if (values.has(matched[1]!)) throw new DouyinSigningMaterialError()
    values.set(matched[1]!, matched[2]!)
  }
  if (!values.get('sessionid') && !values.get('sessionid_ss')) throw new DouyinSigningMaterialError()
  return createHash('sha256')
    .update(JSON.stringify([values.get('sessionid') || '', values.get('sessionid_ss') || '']))
    .digest('hex')
}

export function validateDouyinSigningMaterial(value: unknown): DouyinSigningMaterial {
  try {
    const data = asRecord(value)
    if (
      data.schemaVersion !== 1
      || data.origin !== DOUYIN_SIGNING_ORIGIN
      || data.aid !== DOUYIN_SIGNING_AID
      || data.scene !== DOUYIN_SIGNING_SCENE
      || !isValidUint64Id(data.accountUid)
      || typeof data.cookieFingerprint !== 'string'
      || !/^[a-f0-9]{64}$/.test(data.cookieFingerprint)
      || !safeText(data.userAgent, 512)
      || douyinBrowserUserAgent(data.userAgent) !== data.userAgent
      || !safeText(data.ticket, 4096)
      || !safeText(data.tsSign, 8192)
      || !/^ts\.[12]/.test(data.tsSign)
      || !safeText(data.clientCertificate, 8192)
      || typeof data.privateKeyPem !== 'string'
      || data.privateKeyPem.length > 8192
      || typeof data.publicKeyPem !== 'string'
      || data.publicKeyPem.length > 4096
      || !Number.isSafeInteger(data.capturedAt)
      || (data.capturedAt as number) <= 0
      || (data.certificatePem !== undefined && (typeof data.certificatePem !== 'string' || data.certificatePem.length > 16384))
      || (data.aesSignSafari !== undefined && !safeText(data.aesSignSafari, 8192))
    ) {
      throw new DouyinSigningMaterialError()
    }
    const privateKey = createPrivateKey(data.privateKeyPem)
    const supplied = createPublicKey(data.publicKeyPem)
    if (
      privateKey.asymmetricKeyType !== 'ec'
      || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      || supplied.asymmetricKeyType !== 'ec'
      || supplied.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
    ) {
      throw new DouyinSigningMaterialError()
    }
    const derived = createPublicKey(privateKey)
    const a = derived.export({ format: 'der', type: 'spki' })
    const b = supplied.export({ format: 'der', type: 'spki' })
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new DouyinSigningMaterialError()
    const publicJwk = derived.export({ format: 'jwk' })
    const raw = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(publicJwk.x!, 'base64url'),
      Buffer.from(publicJwk.y!, 'base64url'),
    ]).toString('base64')
    if (data.clientCertificate !== `pub.${raw}`) throw new DouyinSigningMaterialError()
    return {
      schemaVersion: 1,
      origin: DOUYIN_SIGNING_ORIGIN,
      aid: DOUYIN_SIGNING_AID,
      scene: DOUYIN_SIGNING_SCENE,
      accountUid: data.accountUid,
      cookieFingerprint: data.cookieFingerprint,
      userAgent: data.userAgent,
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      publicKeyPem: derived.export({ format: 'pem', type: 'spki' }).toString(),
      ticket: data.ticket,
      tsSign: data.tsSign,
      clientCertificate: data.clientCertificate,
      capturedAt: data.capturedAt as number,
      ...(data.certificatePem === undefined ? {} : { certificatePem: data.certificatePem as string }),
      ...(data.aesSignSafari === undefined ? {} : { aesSignSafari: data.aesSignSafari as string }),
    }
  } catch {
    throw new DouyinSigningMaterialError()
  }
}

export function parseDouyinSigningSnapshot(snapshot: DouyinSigningSnapshot, capturedAt = Date.now()): DouyinSigningMaterial {
  try {
    if (
      typeof snapshot.cryptData !== 'string'
      || snapshot.cryptData.length > 32768
      || typeof snapshot.serverData !== 'string'
      || snapshot.serverData.length > 32768
    ) {
      throw new DouyinSigningMaterialError()
    }
    const crypt = asRecord(JSON.parse(snapshot.cryptData))
    const server = asRecord(JSON.parse(snapshot.serverData))
    const privatePem = crypt.ec_privateKey ?? server.private_key
    const privateKey = createPrivateKey(String(privatePem ?? ''))
    const publicPem = typeof crypt.ec_publicKey === 'string'
      ? crypt.ec_publicKey
      : createPublicKey(privateKey).export({ format: 'pem', type: 'spki' }).toString()
    return validateDouyinSigningMaterial({
      schemaVersion: 1,
      origin: snapshot.origin,
      aid: DOUYIN_SIGNING_AID,
      scene: DOUYIN_SIGNING_SCENE,
      accountUid: snapshot.accountUid,
      cookieFingerprint: snapshot.cookieFingerprint,
      userAgent: snapshot.userAgent,
      privateKeyPem: privatePem,
      publicKeyPem: publicPem,
      ticket: server.ticket,
      tsSign: server.ts_sign,
      clientCertificate: server.client_cert,
      capturedAt,
      ...(snapshot.certificate ? { certificatePem: snapshot.certificate } : {}),
      ...(server.aes_sign_safari ? { aesSignSafari: server.aes_sign_safari } : {}),
    })
  } catch {
    throw new DouyinSigningMaterialError()
  }
}

/** Accepts either a host `DouyinSigningMaterial`, a `DouyinSigningSnapshot`, or `{ signing }` wrapper. */
export function extractDouyinSigningMaterial(raw: unknown): DouyinSigningMaterial | null {
  if (raw === null || raw === undefined) return null
  const rec = asRecord(raw)
  if (Object.hasOwn(rec, 'signing')) {
    return extractDouyinSigningMaterial(rec.signing)
  }
  if (typeof rec.cryptData === 'string' && typeof rec.serverData === 'string') {
    return parseDouyinSigningSnapshot(rec as unknown as DouyinSigningSnapshot)
  }
  return validateDouyinSigningMaterial(rec)
}

// ---------------------------------------------------------------------------
// 4. TicketGuard & PageGuard signer
// ---------------------------------------------------------------------------

export type DouyinTicketSigningErrorCode = 'douyin-ticket-signing-invalid' | 'douyin-ticket-signing-unsupported'

export class DouyinTicketSigningError extends Error {
  constructor(readonly code: DouyinTicketSigningErrorCode = 'douyin-ticket-signing-invalid') {
    super(code)
  }
}

function preparedSigningMaterial(material: DouyinSigningMaterial): {
  material: DouyinSigningMaterial
  privateKey: KeyObject
  rawPublicKey: string
} {
  try {
    if (!material || typeof material !== 'object') throw new DouyinTicketSigningError()
    if (
      material.aesSignSafari !== undefined
      || (typeof material.tsSign === 'string' && !/^ts\.[12]/.test(material.tsSign))
      || (typeof material.clientCertificate === 'string' && !material.clientCertificate.startsWith('pub.'))
      || (material.certificatePem !== undefined && material.certificatePem !== material.clientCertificate)
    ) {
      throw new DouyinTicketSigningError('douyin-ticket-signing-unsupported')
    }
    const valid = validateDouyinSigningMaterial(material)
    const privateKey = createPrivateKey(valid.privateKeyPem)
    const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
    const rawPublicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x!, 'base64url'),
      Buffer.from(jwk.y!, 'base64url'),
    ]).toString('base64')
    return { material: valid, privateKey, rawPublicKey }
  } catch (error) {
    throw error instanceof DouyinTicketSigningError ? error : new DouyinTicketSigningError()
  }
}

function validateTimestampSeconds(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_577_836_800 || value >= 4_102_444_800) {
    throw new DouyinTicketSigningError()
  }
  return value
}

function loadPeerKey(raw: string): KeyObject {
  if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new DouyinTicketSigningError()
  }
  const key = createPublicKey(raw)
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new DouyinTicketSigningError()
  }
  return key
}

function deriveTicketHmac(privateKey: KeyObject, peerPublicKeyPem: string, raw: string): string {
  const shared = diffieHellman({ privateKey, publicKey: loadPeerKey(peerPublicKeyPem) })
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 32))
  try {
    return createHmac('sha256', key).update(raw, 'utf8').digest('base64')
  } finally {
    shared.fill(0)
    key.fill(0)
  }
}

const base64Json = (value: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64')

export function signDouyinTicketHeaders(
  material: DouyinSigningMaterial,
  rawUrl: string,
  timestampSec: number,
  peerPublicKeyPem?: string,
): Record<string, string> {
  try {
    const input = preparedSigningMaterial(material)
    const timestamp = validateTimestampSeconds(timestampSec)
    if (typeof rawUrl !== 'string' || rawUrl.length > 16_384) throw new DouyinTicketSigningError()
    const url = new URL(rawUrl)
    if (url.origin !== input.material.origin || url.username || url.password || url.hash) {
      throw new DouyinTicketSigningError()
    }
    const raw = `ticket=${input.material.ticket}&path=${url.pathname}&timestamp=${timestamp}`
    const reqSign = peerPublicKeyPem === undefined
      ? sign('sha256', Buffer.from(raw, 'utf8'), { key: input.privateKey, dsaEncoding: 'der' }).toString('base64')
      : deriveTicketHmac(input.privateKey, peerPublicKeyPem, raw)
    const payload = {
      ts_sign: input.material.tsSign,
      req_content: 'ticket,path,timestamp',
      req_sign: reqSign,
      timestamp,
      t_trust: 1,
    }
    return {
      'bd-ticket-guard-ree-public-key': input.rawPublicKey,
      'bd-ticket-guard-web-version': input.material.tsSign.startsWith('ts.1') ? '1' : '2',
      'bd-ticket-guard-web-sign-type': peerPublicKeyPem === undefined ? '0' : '1',
      'bd-ticket-guard-version': '2',
      'bd-ticket-guard-client-data': base64Json(payload),
    }
  } catch (error) {
    throw error instanceof DouyinTicketSigningError ? error : new DouyinTicketSigningError()
  }
}

export function signDouyinPageGuard(
  material: DouyinSigningMaterial,
  timestampSec: number,
  peerPublicKeyPem: string,
): string {
  try {
    const input = preparedSigningMaterial(material)
    const timestamp = validateTimestampSeconds(timestampSec)
    const domain = new URL(input.material.origin).hostname
    const reqSign = deriveTicketHmac(
      input.privateKey,
      peerPublicKeyPem,
      `ticket=${input.material.ticket}&domain=${domain}&timestamp=${timestamp}`,
    )
    const payload = {
      ts_sign: input.material.tsSign,
      web_version: input.material.tsSign.startsWith('ts.1') ? '1' : '2',
      ree_public_key: input.rawPublicKey,
      web_sign_type: '1',
      req_content: 'ticket,domain,timestamp',
      req_sign: reqSign,
      timestamp,
      t_trust: 1,
    }
    return `bd-web-sign-page-guard=${encodeURIComponent(base64Json(payload))}`
  } catch (error) {
    throw error instanceof DouyinTicketSigningError ? error : new DouyinTicketSigningError()
  }
}

// ---------------------------------------------------------------------------
// 5. Anonymous signing resources (pinned peer cert + calibrated server timestamp)
// ---------------------------------------------------------------------------

export const DOUYIN_SIGNING_TIME_URL =
  'https://live.douyin.com/passport/user_info/get_sec_ts/?aid=6383&is_from_ttaccountsdk=1' as const
export const DOUYIN_SIGNING_TIME_TTL_MS = 5 * 60_000
export const DOUYIN_SIGNING_TIME_TIMEOUT_MS = 2_000
export const DOUYIN_SIGNING_PEER_TTL_MS = 24 * 60 * 60_000
export const DOUYIN_SIGNING_PEER_SOURCE = Object.freeze({
  url: 'https://lf-webcast-platform.bytetos.com/obj/webcast-platform-cdn/webcast/douyin_live/chunks/2722.06f25cc9.js',
  sdkSha256: 'bc8b0308a16f00ccf2a63cd07fd8c573350166186ad7ff75ae1f5de635d75f3d',
  certificateDerSha256: '4dbba9381f6a863b7f8372e008d207bd7c28adfc212f9021752d651744eccc6f',
  sn: '533240336124694022040808462028007165443034493949',
})

const PEER_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIEfTCCBCKgAwIBAgIUXWdS2tzmSoewCWfKFyiWMrJqs/0wCgYIKoZIzj0EAwIw
MTELMAkGA1UEBhMCQ04xIjAgBgNVBAMMGXRpY2tldF9ndWFyZF9jYV9lY2RzYV8y
NTYwIBcNMjIxMTE4MDUyMDA2WhgPMjA2OTEyMzExNjAwMDBaMCQxCzAJBgNVBAYT
AkNOMRUwEwYDVQQDEwxlY2llcy1zZXJ2ZXIwWTATBgcqhkjOPQIBBggqhkjOPQMB
BwNCAASE2llDPlfc8Rq+5J5HXhg4edFjPnCF3Ua7JBoiE/foP9m7L5ELIcvxCgEx
aRCHbQ8kCCK/ArZ4FX/qCobZAkToo4IDITCCAx0wDgYDVR0PAQH/BAQDAgWgMDEG
A1UdJQQqMCgGCCsGAQUFBwMBBggrBgEFBQcDAgYIKwYBBQUHAwMGCCsGAQUFBwME
MCkGA1UdDgQiBCABydxqGrVEHhtkCWTb/vicGpDZPFPDxv82wiuywUlkBDArBgNV
HSMEJDAigCAypWfqjmRIEo3MTk1Ae3MUm0dtU3qk0YDXeZSXeyJHgzCCAZQGCCsG
AQUFBwEBBIIBhjCCAYIwRgYIKwYBBQUHMAGGOmh0dHA6Ly9uZXh1cy1wcm9kdWN0
aW9uLmJ5dGVkYW5jZS5jb20vYXBpL2NlcnRpZmljYXRlL29jc3AwRgYIKwYBBQUH
MAGGOmh0dHA6Ly9uZXh1cy1wcm9kdWN0aW9uLmJ5dGVkYW5jZS5uZXQvYXBpL2Nl
cnRpZmljYXRlL29jc3AwdwYIKwYBBQUHMAKGa2h0dHA6Ly9uZXh1cy1wcm9kdWN0
aW9uLmJ5dGVkYW5jZS5jb20vYXBpL2NlcnRpZmljYXRlL2Rvd25sb2FkLzQ4RjlD
MEU3QjBDNUE3MDVCOTgyQkU1NTE3MDVGNjQ1QzhDODc4QTguY3J0MHcGCCsGAQUF
BzAChmtodHRwOi8vbmV4dXMtcHJvZHVjdGlvbi5ieXRlZGFuY2UubmV0L2FwaS9j
ZXJ0aWZpY2F0ZS9kb3dubG9hZC80OEY5QzBFN0IwQzVBNzA1Qjk4MkJFNTUxNzA1
RjY0NUM4Qzg3OEE4LmNydDCB5wYDVR0fBIHfMIHcMGygaqBohmZodHRwOi8vbmV4
dXMtcHJvZHVjdGlvbi5ieXRlZGFuY2UuY29tL2FwaS9jZXJ0aWZpY2F0ZS9jcmwv
NDhGOUMwRTdCMEM1QTcwNUI5ODJCRTU1MTcwNUY2NDVDOEM4NzhBOC5jcmwwbKBq
oGiGZmh0dHA6Ly9uZXh1cy1wcm9kdWN0aW9uLmJ5dGVkYW5jZS5uZXQvYXBpL2Nl
cnRpZmljYXRlL2NybC80OEY5QzBFN0IwQzVBNzA1Qjk4MkJFNTUxNzA1RjY0NUM4
Qzg3OEE4LmNybDAKBggqhkjOPQQDAgNJADBGAiEAqMjT5ADMdGMeaImoJK4J9jzE
LqZ573rNjsT3k14pK50CIQCLpWHVKWi71qqqrMjiSDvUhpyO1DpTPRHlavPRuaNm
ww==
-----END CERTIFICATE-----`

export type DouyinSigningResourceErrorCode =
  | 'douyin-signing-resource-unavailable'
  | 'douyin-signing-resource-cancelled'
  | 'douyin-signing-resource-clock-invalid'

export class DouyinSigningResourceError extends Error {
  constructor(readonly code: DouyinSigningResourceErrorCode = 'douyin-signing-resource-unavailable') {
    super(code)
    if (code === 'douyin-signing-resource-cancelled') this.name = 'AbortError'
  }
}

export interface DouyinSigningResourceDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
  readonly monotonic?: () => number
  readonly userAgent?: string
}

interface Clock {
  wall: number
  monotonic: number
}
interface TimeAnchor extends Clock {
  serverSeconds: number
}
interface TimestampFlight {
  controller: AbortController
  waiters: Set<symbol>
  promise: Promise<TimeAnchor>
}

const cancelledResource = () => new DouyinSigningResourceError('douyin-signing-resource-cancelled')

export class DouyinSigningResources {
  private disposed = false
  private anchor: TimeAnchor | undefined
  private peer: { clock: Clock; value: string } | undefined
  private flight: TimestampFlight | undefined

  constructor(private readonly deps: DouyinSigningResourceDeps) {}

  private check(signal: AbortSignal): void {
    if (signal.aborted || this.disposed) throw cancelledResource()
  }

  private clock(): Clock {
    try {
      const wall = (this.deps.now ?? Date.now)()
      const monotonic = (this.deps.monotonic ?? (() => performance.now()))()
      if (!Number.isFinite(wall) || wall < 0 || !Number.isFinite(monotonic) || monotonic < 0) throw new Error()
      return { wall, monotonic }
    } catch {
      throw new DouyinSigningResourceError('douyin-signing-resource-clock-invalid')
    }
  }

  private fresh(old: Clock, now: Clock, ttl: number): boolean {
    return now.monotonic >= old.monotonic && Math.max(now.monotonic - old.monotonic, now.wall - old.wall) < ttl
  }

  async peerPublicKey(signal: AbortSignal): Promise<string> {
    this.check(signal)
    const clock = this.clock()
    if (this.peer && this.fresh(this.peer.clock, clock, DOUYIN_SIGNING_PEER_TTL_MS)) return this.peer.value
    try {
      const certificate = new X509Certificate(PEER_CERTIFICATE)
      const key = certificate.publicKey
      if (
        createHash('sha256').update(certificate.raw).digest('hex') !== DOUYIN_SIGNING_PEER_SOURCE.certificateDerSha256
        || BigInt(`0x${certificate.serialNumber}`).toString() !== DOUYIN_SIGNING_PEER_SOURCE.sn
        || key.asymmetricKeyType !== 'ec'
        || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
        || clock.wall < Date.parse(certificate.validFrom)
        || clock.wall >= Date.parse(certificate.validTo)
      ) {
        throw new DouyinSigningResourceError()
      }
      this.check(signal)
      const value = key.export({ format: 'pem', type: 'spki' }).toString()
      this.peer = { clock, value }
      return value
    } catch (error) {
      throw error instanceof DouyinSigningResourceError ? error : new DouyinSigningResourceError()
    }
  }

  async timestampSeconds(signal: AbortSignal): Promise<number> {
    this.check(signal)
    const clock = this.clock()
    let anchor = this.anchor
    if (!anchor || !this.fresh(anchor, clock, DOUYIN_SIGNING_TIME_TTL_MS)) {
      this.anchor = undefined
      anchor = await this.join(this.flight ?? this.begin(), signal)
    }
    this.check(signal)
    const current = this.clock()
    if (!this.fresh(anchor, current, DOUYIN_SIGNING_TIME_TTL_MS)) {
      throw new DouyinSigningResourceError('douyin-signing-resource-clock-invalid')
    }
    return Math.floor(anchor.serverSeconds + (current.monotonic - anchor.monotonic) / 1000)
  }

  private begin(): TimestampFlight {
    const flight: TimestampFlight = { controller: new AbortController(), waiters: new Set(), promise: undefined! }
    this.flight = flight
    flight.promise = this.loadAnchor(flight.controller.signal)
      .then((anchor) => {
        if (flight.controller.signal.aborted || this.disposed || this.flight !== flight) throw cancelledResource()
        this.anchor = anchor
        return anchor
      })
      .catch((error) => {
        throw flight.controller.signal.aborted
          ? cancelledResource()
          : error instanceof DouyinSigningResourceError
            ? error
            : new DouyinSigningResourceError()
      })
      .finally(() => {
        if (this.flight === flight) this.flight = undefined
      })
    void flight.promise.catch(() => {})
    return flight
  }

  private join(flight: TimestampFlight, signal: AbortSignal): Promise<TimeAnchor> {
    return new Promise((resolve, reject) => {
      const token = Symbol()
      const finish = () => {
        signal.removeEventListener('abort', abort)
        flight.waiters.delete(token)
        if (flight.waiters.size === 0 && this.flight === flight) {
          this.flight = undefined
          flight.controller.abort()
        }
      }
      let done = false
      const complete = (work: () => void) => {
        if (!done) {
          done = true
          finish()
          work()
        }
      }
      const abort = () => complete(() => reject(cancelledResource()))
      flight.waiters.add(token)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      flight.promise.then(
        anchor => complete(() => (signal.aborted ? reject(cancelledResource()) : resolve(anchor))),
        error => complete(() => reject(error)),
      )
    })
  }

  private async loadAnchor(owner: AbortSignal): Promise<TimeAnchor> {
    const signal = AbortSignal.any([owner, AbortSignal.timeout(DOUYIN_SIGNING_TIME_TIMEOUT_MS)])
    const start = this.clock()
    try {
      const response = await abortable(
        this.deps.net.request({
          url: DOUYIN_SIGNING_TIME_URL,
          method: 'POST',
          platform: DOUYIN_PLATFORM_ID,
          networkPurpose: 'api',
          redirect: 'manual',
          timeoutMs: DOUYIN_SIGNING_TIME_TIMEOUT_MS,
          headers: {
            'User-Agent': douyinBrowserUserAgent(this.deps.userAgent),
            Accept: 'application/json',
            Origin: DOUYIN_ORIGIN,
            Referer: DOUYIN_REFERER,
          },
        }, signal),
        signal,
      )
      signal.throwIfAborted()
      const receipt = this.clock()
      const raw = readHeaderCaseInsensitive(response.headers, 'bd-ticket-guard-ts')
      const age = readHeaderCaseInsensitive(response.headers, 'age')
      if (
        !response.ok
        || response.url !== DOUYIN_SIGNING_TIME_URL
        || !raw
        || !/^[1-9]\d{9}$/.test(raw)
        || Number(raw) < 1_577_836_800
        || Number(raw) >= 4_102_444_800
        || (age !== null && age !== '0')
        || receipt.monotonic < start.monotonic
        || Math.max(receipt.monotonic - start.monotonic, receipt.wall - start.wall) > DOUYIN_SIGNING_TIME_TIMEOUT_MS
      ) {
        throw new DouyinSigningResourceError()
      }
      return { ...receipt, serverSeconds: Number(raw) }
    } catch (error) {
      if (owner.aborted) throw cancelledResource()
      throw error instanceof DouyinSigningResourceError ? error : new DouyinSigningResourceError()
    }
  }

  invalidate(): void {
    this.anchor = undefined
    this.peer = undefined
    const old = this.flight
    this.flight = undefined
    old?.controller.abort()
  }

  dispose(): void {
    this.disposed = true
    this.invalidate()
  }
}

// ---------------------------------------------------------------------------
// 6. Anonymous msToken bootstrap (pinned public F2 payload — zero cookies sent)
// ---------------------------------------------------------------------------

export const DOUYIN_HTTP_TOKEN_URL = 'https://mssdk.bytedance.com/web/r/token?ms_appid=6383' as const

const TOKEN_BOOTSTRAP = Object.freeze({
  magic: 538969122,
  version: 1,
  dataType: 8,
  strData:
    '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',
  ulr: 0,
})

export interface DouyinHttpTokenDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly now?: () => number
  readonly userAgent?: string
}

export async function acquireDouyinHttpToken(deps: DouyinHttpTokenDeps, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const response = await abortable(
    deps.net.request({
      url: DOUYIN_HTTP_TOKEN_URL,
      method: 'POST',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'api',
      redirect: 'manual',
      headers: {
        'User-Agent': douyinBrowserUserAgent(deps.userAgent ?? DOUYIN_USER_AGENT),
        'Content-Type': 'application/json; charset=utf-8',
        Origin: DOUYIN_ORIGIN,
        Referer: DOUYIN_REFERER,
      },
      body: JSON.stringify({ ...TOKEN_BOOTSTRAP, tspFromClient: (deps.now ?? Date.now)() }),
    }, signal),
    signal,
  )
  if (!response.ok || response.url !== DOUYIN_HTTP_TOKEN_URL) {
    throw new Error('Token bootstrap unavailable')
  }
  const fromHeader = readHeaderCaseInsensitive(response.headers, 'x-ms-token')
  const cookieTokens = extractSetCookies(response).flatMap(cookie => /^msToken=([^;]+)(?:;|$)/.exec(cookie.trim())?.[1] ?? [])
  const candidates = [...new Set([fromHeader, ...cookieTokens].filter((value): value is string => value !== null))]
  if (candidates.length !== 1 || !/^[A-Za-z0-9_+/=-]+$/.test(candidates[0]!) || ![164, 184].includes(candidates[0]!.length)) {
    throw new Error('Invalid token bootstrap response')
  }
  signal.throwIfAborted()
  return candidates[0]!
}

// ---------------------------------------------------------------------------
// 7. Login identity parser (matching electron/douyinLoginIdentity.ts)
// ---------------------------------------------------------------------------

export const DOUYIN_LOGIN_IDENTITY_URL =
  'https://live.douyin.com/webcast/user/me/?aid=6383&app_name=douyin_web&device_platform=web&room_id=0' as const

export interface DouyinLoginIdentity {
  status: 'authenticated' | 'anonymous' | 'unknown'
  uid?: string
  nickname?: string
}

export function parseDouyinLoginIdentity(payload: unknown): DouyinLoginIdentity {
  const unknown: DouyinLoginIdentity = { status: 'unknown' }
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return unknown
    const root = payload as Record<string, unknown>
    if (root.status_code === 20003) return { status: 'anonymous' }
    if (root.status_code !== 0 || !root.data || typeof root.data !== 'object' || Array.isArray(root.data)) return unknown
    const user = root.data as Record<string, unknown>
    if (
      user.is_login === false
      || user.isLogin === false
      || user.is_guest === true
      || user.is_anonymous === true
      || user.authenticated === false
      || user.id_str === '0'
    ) {
      return { status: 'anonymous' }
    }
    const uid = user.id_str
    if (!isValidUint64Id(uid)) return unknown
    const nickname = typeof user.nickname === 'string' && user.nickname.length <= 128 && !/[\x00-\x1f\x7f]/.test(user.nickname)
      ? user.nickname.trim()
      : ''
    return { status: 'authenticated', uid, ...(nickname ? { nickname } : {}) }
  } catch {
    return unknown
  }
}
