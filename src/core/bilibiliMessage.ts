/** Plain-text Bilibili live danmaku contracts and validation. No gifts, SC, scheduling or automatic retries. */

export const BILIBILI_MESSAGE_DEFAULT_LIMIT = 20
export const BILIBILI_MESSAGE_HARD_LIMIT = 500
export const BILIBILI_SEND_COOLDOWN_MS = 5_000

export type PlatformSendPlatform = 'bilibili'

export interface BilibiliMessageReply {
  /** Target user mid (`reply_mid`). */
  mid: string
  /** Target danmaku id_str (`replay_dmid`). */
  dmid: string
}

export interface BilibiliReplyTarget extends BilibiliMessageReply {
  username: string
  preview?: string
}

export interface PlatformSendState {
  platform: PlatformSendPlatform
  loggedIn: boolean
  canSend: boolean
  loginState?: 'authenticated' | 'signed-out' | 'expired' | 'unavailable' | 'authenticating'
  /** Public account identity, never authentication material. */
  uid?: string
  nickname?: string
  /** Room-specific danmaku length limit reported by `getInfoByUser`, omitted if unavailable. */
  maxLength?: number
  missingCredentialFields?: string[]
  message: string
  detail?: import('./errorDetails').ErrorDetails
}

export interface PlatformMessageInput {
  room: string
  text: string
  expectedUid: string
  reply?: BilibiliMessageReply
  /** `1` for Bilibili whole-image emote (`msg` holds `emoticon_unique`). */
  dmType?: 1
}

export interface PlatformMessageOutcome {
  status: 'accepted' | 'waiting-user' | 'failed'
  message: string
  nextAllowedAt: number | null
  messageId?: string
  detail?: import('./errorDetails').ErrorDetails
  /** Fixed categories and bounded numeric codes only, never raw upstream responses or tokens. */
  diagnostic?: {
    reason:
      | 'receipt-received'
      | 'silent-filtered'
      | 'rate-limited'
      | 'login-required'
      | 'csrf-invalid'
      | 'length-exceeded'
      | 'platform-rejected'
      | 'http-rejected'
      | 'invalid-receipt'
    httpStatus: number
    platformCode?: number
  }
}

export function bilibiliMessageCodePointLength(text: string): number {
  return [...text].length
}

/**
 * Validate danmaku text by Unicode code points.
 * Local limit checks use code points so multi-byte CJK/emoji are never falsely blocked;
 * Bilibili's server (`1003212`) remains the authoritative fallback.
 */
export function bilibiliMessageText(value: unknown, maxLength?: number): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  const count = bilibiliMessageCodePointLength(text)
  if (count === 0 || count > BILIBILI_MESSAGE_HARD_LIMIT) return null
  if (maxLength !== undefined && Number.isSafeInteger(maxLength) && maxLength > 0 && count > maxLength) return null
  return text
}

export function bilibiliEmoteUnique(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  return text.length > 0 && text.length <= 128 ? text : null
}

export function bilibiliMessageRoom(value: unknown): value is string {
  return typeof value === 'string' && /^bilibili:[1-9]\d{0,11}$/.test(value)
}

export function bilibiliMessageReply(value: unknown): BilibiliMessageReply | null | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  const keys = Object.keys(candidate)
  if (keys.length !== 2 || !Object.hasOwn(candidate, 'mid') || !Object.hasOwn(candidate, 'dmid')) return null
  if (typeof candidate.mid !== 'string' || !/^[1-9]\d{0,19}$/.test(candidate.mid)) return null
  if (typeof candidate.dmid !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(candidate.dmid)) return null
  return { mid: candidate.mid, dmid: candidate.dmid }
}

function parseCookieHeader(header: string): Map<string, string> | null {
  if (typeof header !== 'string' || header.length > 32_768 || /[\x00-\x1f\x7f]/.test(header)) return null
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\s]*)\s*$/.exec(part)
    if (!match) {
      if (part.trim()) return null
      continue
    }
    if (values.has(match[1]!)) return null
    values.set(match[1]!, match[2]!)
  }
  return values
}

function validCookieField(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && !/[\x00-\x20\x7f;]/.test(value) && !/^(null|undefined)$/i.test(value)
}

/** Check local send readiness for Bilibili (`/msg/send` requires SESSDATA, DedeUserID and bili_jct). */
export function bilibiliCredentialStatus(header: string): { canSend: boolean; missingCredentialFields?: string[] } {
  const values = parseCookieHeader(header)
  if (!values) return { canSend: false, missingCredentialFields: ['SESSDATA', 'DedeUserID', 'bili_jct'] }
  const missing: string[] = []
  if (!validCookieField(values.get('SESSDATA'))) missing.push('SESSDATA')
  const uid = values.get('DedeUserID')
  if (!uid || !/^[1-9]\d{0,19}$/.test(uid)) missing.push('DedeUserID')
  if (!validCookieField(values.get('bili_jct'))) missing.push('bili_jct')
  return missing.length === 0 ? { canSend: true } : { canSend: false, missingCredentialFields: missing }
}
