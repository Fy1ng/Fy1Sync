/** UI-only send/repeat/reply predicates for non-Douyu platforms. Main-process Douyu isolation stays untouched. */
import { bilibiliId } from '../core/bilibiliMetadata'
import { bilibiliMessageRoom, bilibiliMessageText, type BilibiliReplyTarget } from '../core/bilibiliMessage'
import type { DanmakuMessage } from '../core/danmakuTimeline'

export function isBilibiliSendRoom(room: string | null | undefined): room is string {
  return bilibiliMessageRoom(room)
}

/** Regular Bilibili chat rows only: excludes gifts, Super Chats, system notices and whole-image emotes. */
export function canRepeatBilibiliMessage(
  room: string | null | undefined,
  message: DanmakuMessage | null | undefined,
): boolean {
  if (!isBilibiliSendRoom(room) || !message || message.platform !== 'bilibili') return false
  if (message.system || message.gift || message.huyaGift || message.bilibiliGift || message.superChat) return false
  if (message.bilibiliEmoteKind === 'image') return false
  return bilibiliMessageText(message.text) !== null
}

/** Native Bilibili reply requires both a valid sender uid (`reply_mid`) and danmaku id_str (`replay_dmid`). */
export function bilibiliReplyTargetFor(
  room: string | null | undefined,
  message: DanmakuMessage | null | undefined,
): BilibiliReplyTarget | null {
  if (!isBilibiliSendRoom(room) || !message || message.platform !== 'bilibili') return null
  if (message.system || message.gift || message.huyaGift || message.bilibiliGift || message.superChat) return null
  if (message.bilibiliEmoteKind === 'image') return null
  const mid = bilibiliId(message.bilibiliUid)
  const dmid = typeof message.bilibiliDmid === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(message.bilibiliDmid)
    ? message.bilibiliDmid
    : undefined
  if (!mid || !dmid) return null
  const username = message.user.trim() || '匿名'
  const preview = message.text.trim().slice(0, 32)
  return { mid, dmid, username, ...(preview ? { preview } : {}) }
}
