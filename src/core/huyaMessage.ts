/** Plain text only. No paid messages, gifts, scheduling or automatic retries. */
import { HUYA_DEFAULT_COLOR, isValidRgb24Color } from './danmakuColor'

export { HUYA_DEFAULT_COLOR }
export const HUYA_MESSAGE_LIMIT = 30
export const HUYA_SEND_COOLDOWN_MS = 5_000

export function huyaMessageText(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  return text.length > 0 && text.length <= HUYA_MESSAGE_LIMIT ? text : null
}

export function huyaMessageRoom(value: unknown): value is string {
  return typeof value === 'string' && /^huya:[1-9]\d{0,15}$/.test(value)
}

export function huyaMessageColor(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === HUYA_DEFAULT_COLOR) return HUYA_DEFAULT_COLOR
  return isValidRgb24Color(value) ? value : null
}

export interface HuyaSendState {
  loggedIn: boolean
  canSend: boolean
  loginState?: 'authenticated' | 'signed-out' | 'expired' | 'unavailable' | 'authenticating'
  /** Monotonic main-process Huya account/session epoch. */
  accountEpoch: number
  /** Authoritative global send cooldown deadline (Unix ms), or null when clear. */
  nextAllowedAt: number | null
  /** Public account identity, never authentication material. */
  uid?: string
  nickname?: string
  message: string
  detail?: import('./errorDetails').ErrorDetails
}

export interface HuyaMessageInput {
  room: string
  text: string
  expectedUid: string
  expectedEpoch: number
  /** Optional Huya bullet color (`-1` default white, or 24-bit RGB `0..0xffffff`). */
  color?: number
}

export interface HuyaMessageOutcome {
  status: 'accepted' | 'waiting-user' | 'failed'
  message: string
  nextAllowedAt: number | null
  /** Account epoch captured at send start. */
  accountEpoch: number
  /** Ephemeral opaque main-signed correlation key for exact live echo reconciliation. */
  echoKey?: string
  /** Verified public display nickname returned by the room receipt, if any. */
  nickname?: string
  detail?: import('./errorDetails').ErrorDetails
  /** Fixed categories and bounded numeric codes only, never raw responses or tokens. */
  diagnostic?: {
    reason:
      | 'verify-cookie-failed'
      | 'identity-anonymous'
      | 'send-auth-rejected'
      | 'bind-phone-required'
      | 'rate-limited'
      | 'room-locked'
      | 'channel-unavailable'
      | 'color-not-unlocked'
      | 'platform-rejected'
      | 'invalid-receipt'
      | 'receipt-received'
    frameworkCode?: number
    rpcCode?: number
    platformCode?: number
    validateCode?: number
  }
}
