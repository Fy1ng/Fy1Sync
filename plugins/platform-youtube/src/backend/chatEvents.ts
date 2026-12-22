/**
 * YouTube live chat event models, replay deduplication, Data API v3 parser
 * (full port of `server/platforms/youtubeChatEvents.ts`), and InnerTube `get_live_chat`
 * action/renderer parser converting live chat items to Fy1Sync `ChatMessage` and `RoomSignal`.
 */

import { asArray, asRecord, cleanText, YOUTUBE_CHANNEL_ID_RE, YOUTUBE_PLATFORM_ID, YOUTUBE_VIDEO_ID_RE } from './constants'

export type YouTubeVideoTarget = Readonly<{ videoId: string; channelId?: string }>
export type YouTubeChatIdentity = Readonly<{ videoId: string; channelId: string; liveChatId: string }>

export function youtubeRecord(value: unknown): Record<string, unknown> {
  return asRecord(value)
}

export function youtubeOpaqueId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value) ? value : undefined
}

export function youtubeChannelId(value: unknown): string | undefined {
  return typeof value === 'string' && YOUTUBE_CHANNEL_ID_RE.test(value) ? value : undefined
}

export function youtubeVideoId(value: unknown): string | undefined {
  return typeof value === 'string' && YOUTUBE_VIDEO_ID_RE.test(value) ? value : undefined
}

export interface YouTubeAuthor {
  channelId?: string
  name?: string
  owner?: boolean
  moderator?: boolean
  member?: boolean
  verified?: boolean
  badges?: readonly string[]
}

type PaidMessage = { amountMicros?: string; currency?: string; amountDisplay?: string; tier?: number }
type PollContent = {
  kind: 'poll'
  status: 'active' | 'closed' | 'unknown'
  question?: string
  options: { text: string; tally?: string }[]
}

export type YouTubeChatContent =
  | { kind: 'text' }
  | (PaidMessage & { kind: 'super-chat' | 'fan-funding'; comment?: string })
  | (PaidMessage & { kind: 'super-sticker'; stickerId?: string; altText?: string; language?: string })
  | { kind: 'membership'; level?: string; upgrade?: boolean }
  | { kind: 'membership-milestone'; level?: string; months?: number; comment?: string }
  | { kind: 'membership-gift'; count?: number; level?: string }
  | { kind: 'membership-received'; level?: string; gifterChannelId?: string; giftMessageId?: string }
  | { kind: 'gift'; name?: string; jewels?: number; comboCount?: number; altText?: string; language?: string }
  | PollContent
  | { kind: 'members-only'; enabled: boolean }
  | { kind: 'user-banned'; channelId?: string; banType?: 'permanent' | 'temporary'; durationSeconds?: string }
  | { kind: 'system' }

export type YouTubeChatMessage = {
  id: string
  publishedAt: number
  receivedAt: number
  author: YouTubeAuthor
  text?: string
  content: YouTubeChatContent
}

type ChatChange =
  | { type: 'upsert'; message: YouTubeChatMessage }
  | { type: 'remove'; id: string; eventId: string; reason: 'deleted' | 'retracted' | 'tombstone'; publishedAt: number; receivedAt: number }
  | { type: 'ended'; eventId?: string; publishedAt: number; receivedAt: number }

export type YouTubeChatEvent = { identity: YouTubeChatIdentity } & ChatChange

/** Standard Fy1Sync ChatMessage emitted over `PluginDanmakuSessionEmitter.message`. */
export interface PluginYouTubeChatMessage {
  readonly id: string
  readonly text: string
  readonly username: string
  readonly color: number
  readonly level: number
  readonly receivedAt: number
  readonly room: string
  readonly system: boolean
  readonly platform: 'youtube'
  readonly youtube: {
    readonly kind: YouTubeChatContent['kind']
    readonly authorChannelId?: string
    readonly badges?: readonly string[]
    readonly owner?: boolean
    readonly moderator?: boolean
    readonly member?: boolean
    readonly verified?: boolean
    readonly amountDisplay?: string
    readonly memberLevel?: string
    readonly publishedAt?: number
  }
}

export interface PluginYouTubeChatSignal {
  readonly platform: 'youtube'
  readonly kind: 'message-deleted' | 'author-deleted' | 'chat-ended' | 'mode-change'
  readonly room: string
  readonly receivedAt: number
  readonly messageId?: string
  readonly data?: Record<string, unknown>
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function unsigned(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d{1,20}$/.test(value)) return value
  return count(value)?.toString()
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function youtubeTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function paid(details: Record<string, unknown>): PaidMessage {
  return {
    amountMicros: unsigned(details.amountMicros),
    currency: text(details.currency),
    amountDisplay: text(details.amountDisplayString),
    tier: count(details.tier),
  }
}

function poll(details: Record<string, unknown>): PollContent {
  const metadata = youtubeRecord(details.metadata)
  const options = Array.isArray(metadata.options)
    ? metadata.options.flatMap(raw => {
        const option = youtubeRecord(raw)
        const label = text(option.optionText)
        return label ? [{ text: label, tally: unsigned(option.tally) }] : []
      })
    : []
  return {
    kind: 'poll',
    status: details.status === 'active' || details.status === 'closed' ? details.status : 'unknown',
    question: text(metadata.questionText),
    options,
  }
}

function contentFor(snippet: Record<string, unknown>): { content: YouTubeChatContent; fallback?: string } | undefined {
  switch (snippet.type) {
    case 'textMessageEvent':
      return { content: { kind: 'text' }, fallback: text(youtubeRecord(snippet.textMessageDetails).messageText) }
    case 'superChatEvent':
    case 'fanFundingEvent': {
      const superChat = snippet.type === 'superChatEvent'
      const details = youtubeRecord(superChat ? snippet.superChatDetails : snippet.fanFundingEventDetails)
      const comment = text(details.userComment)
      return { content: { kind: superChat ? 'super-chat' : 'fan-funding', ...paid(details), comment }, fallback: comment }
    }
    case 'superStickerEvent': {
      const details = youtubeRecord(snippet.superStickerDetails)
      const meta = youtubeRecord(details.superStickerMetadata)
      const altText = text(meta.altText)
      return {
        content: { kind: 'super-sticker', ...paid(details), stickerId: youtubeOpaqueId(meta.stickerId), altText, language: text(meta.language) },
        fallback: altText,
      }
    }
    case 'newSponsorEvent': {
      const details = youtubeRecord(snippet.newSponsorDetails)
      return { content: { kind: 'membership', level: text(details.memberLevelName), upgrade: flag(details.isUpgrade) } }
    }
    case 'memberMilestoneChatEvent': {
      const details = youtubeRecord(snippet.memberMilestoneChatDetails)
      const comment = text(details.userComment)
      return {
        content: { kind: 'membership-milestone', level: text(details.memberLevelName), months: count(details.memberMonth), comment },
        fallback: comment,
      }
    }
    case 'membershipGiftingEvent': {
      const details = youtubeRecord(snippet.membershipGiftingDetails)
      return { content: { kind: 'membership-gift', count: count(details.giftMembershipsCount), level: text(details.giftMembershipsLevelName) } }
    }
    case 'giftMembershipReceivedEvent': {
      const details = youtubeRecord(snippet.giftMembershipReceivedDetails)
      return {
        content: {
          kind: 'membership-received',
          level: text(details.memberLevelName),
          gifterChannelId: youtubeChannelId(details.gifterChannelId),
          giftMessageId: youtubeOpaqueId(details.associatedMembershipGiftingMessageId),
        },
      }
    }
    case 'giftEvent': {
      const details = youtubeRecord(snippet.giftDetails)
      const name = text(details.giftName)
      const altText = text(details.altText)
      return {
        content: {
          kind: 'gift',
          name,
          jewels: count(details.jewelsAmount),
          comboCount: count(details.comboCount),
          altText,
          language: text(details.language),
        },
        fallback: altText ?? name,
      }
    }
    case 'pollEvent': {
      const content = poll(youtubeRecord(snippet.pollDetails))
      return { content, fallback: content.question }
    }
    case 'sponsorOnlyModeStartedEvent':
    case 'sponsorOnlyModeEndedEvent':
      return { content: { kind: 'members-only', enabled: snippet.type === 'sponsorOnlyModeStartedEvent' } }
    case 'userBannedEvent': {
      const details = youtubeRecord(snippet.userBannedDetails)
      return {
        content: {
          kind: 'user-banned',
          channelId: youtubeChannelId(youtubeRecord(details.bannedUserDetails).channelId),
          banType: details.banType === 'permanent' || details.banType === 'temporary' ? details.banType : undefined,
          durationSeconds: unsigned(details.banDurationSeconds),
        },
      }
    }
    default:
      return undefined
  }
}

function parseChange(raw: unknown, identity: YouTubeChatIdentity, receivedAt: number): ChatChange | undefined {
  const resource = youtubeRecord(raw)
  const id = youtubeOpaqueId(resource.id)
  const snippet = youtubeRecord(resource.snippet)
  const publishedAt = youtubeTimestamp(snippet.publishedAt)
  if (!id || snippet.liveChatId !== identity.liveChatId || publishedAt === undefined) return undefined
  switch (snippet.type) {
    case 'chatEndedEvent':
      return { type: 'ended', eventId: id, publishedAt, receivedAt }
    case 'tombstone':
      return { type: 'remove', id, eventId: id, reason: 'tombstone', publishedAt, receivedAt }
    case 'messageDeletedEvent':
    case 'messageRetractedEvent': {
      const deleted = snippet.type === 'messageDeletedEvent'
      const target = youtubeOpaqueId(
        deleted
          ? youtubeRecord(snippet.messageDeletedDetails).deletedMessageId
          : youtubeRecord(snippet.messageRetractedDetails).retractedMessageId,
      )
      return target ? { type: 'remove', id: target, eventId: id, reason: deleted ? 'deleted' : 'retracted', publishedAt, receivedAt } : undefined
    }
  }
  const parsed = contentFor(snippet)
  if (!parsed) return undefined
  const author = youtubeRecord(resource.authorDetails)
  return {
    type: 'upsert',
    message: {
      id,
      publishedAt,
      receivedAt,
      content: parsed.content,
      text: parsed.content.kind === 'text'
        ? parsed.fallback ?? text(snippet.displayMessage)
        : text(snippet.displayMessage) ?? parsed.fallback,
      author: {
        channelId: youtubeChannelId(author.channelId) ?? youtubeChannelId(snippet.authorChannelId),
        name: text(author.displayName),
        owner: flag(author.isChatOwner),
        moderator: flag(author.isChatModerator),
        member: flag(author.isChatSponsor),
        verified: flag(author.isVerified),
      },
    },
  }
}

type SeenMessage = {
  kind: YouTubeChatContent['kind']
  publishedAt: number
  combo?: number
  pollStatus?: PollContent['status']
  pollSnapshots?: Set<string>
}

const DEFAULT_MAX_SEEN_MESSAGES = 8_192
const MAX_POLL_SNAPSHOTS = 64

export class YouTubeChatReplay {
  private readonly seen = new Map<string, SeenMessage | 'removed'>()
  private readonly maxSeen: number
  private ended = false

  constructor(
    private readonly identity: YouTubeChatIdentity,
    private readonly broadcastStartedAt?: number,
    maxSeen = DEFAULT_MAX_SEEN_MESSAGES,
  ) {
    this.maxSeen = Number.isSafeInteger(maxSeen) && maxSeen > 0 ? maxSeen : DEFAULT_MAX_SEEN_MESSAGES
  }

  private rememberSeen(id: string, value: SeenMessage | 'removed'): void {
    this.seen.delete(id)
    while (this.seen.size >= this.maxSeen) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
    this.seen.set(id, value)
  }

  applyPage(payload: unknown, receivedAt: number): YouTubeChatEvent[] {
    if (this.ended) return []
    const page = youtubeRecord(payload)
    const items: unknown[] = Array.isArray(page.items) ? page.items : []
    const changes = items.map(item => parseChange(item, this.identity, receivedAt))
      .filter(change => change !== undefined)
    const activePoll = parseChange(page.activePollItem, this.identity, receivedAt)
    if (activePoll?.type === 'upsert' && activePoll.message.content.kind === 'poll') changes.push(activePoll)

    const events: YouTubeChatEvent[] = []
    let end: Extract<ChatChange, { type: 'ended' }> | undefined
    for (const change of changes) {
      const publishedAt = change.type === 'upsert' ? change.message.publishedAt : change.publishedAt
      if (this.broadcastStartedAt !== undefined && publishedAt < this.broadcastStartedAt) continue
      if (change.type === 'ended') {
        end ??= change
      } else if (change.type === 'remove') {
        if (this.seen.get(change.id) === 'removed') continue
        this.rememberSeen(change.id, 'removed')
        events.push({ ...change, identity: this.identity })
      } else if (this.accept(change.message)) {
        events.push({ ...change, identity: this.identity })
      }
    }
    const offlineAt = youtubeTimestamp(page.offlineAt)
    if (end) {
      this.ended = true
      events.push({ ...end, identity: this.identity })
    } else if (offlineAt !== undefined && (this.broadcastStartedAt === undefined || offlineAt >= this.broadcastStartedAt)) {
      this.ended = true
      events.push({ type: 'ended', publishedAt: offlineAt, receivedAt, identity: this.identity })
    }
    return events
  }

  private accept(message: YouTubeChatMessage): boolean {
    const previous = this.seen.get(message.id)
    const content = message.content
    const combo = content.kind === 'gift' ? content.comboCount : undefined
    const pollStatus = content.kind === 'poll' ? content.status : undefined
    const pollSnapshot = content.kind === 'poll' ? JSON.stringify(content) : undefined
    if (previous === 'removed') return false
    let pollSnapshots = previous?.pollSnapshots
    if (previous) {
      if (previous.kind !== content.kind || message.publishedAt < previous.publishedAt) return false
      if (content.kind === 'gift') {
        if (combo === undefined || (previous.combo !== undefined && combo <= previous.combo)) return false
      } else if (pollSnapshot !== undefined) {
        if (pollSnapshots?.has(pollSnapshot) || (previous.pollStatus === 'closed' && pollStatus !== 'closed')
          || (previous.pollStatus === 'active' && pollStatus === 'unknown')) return false
      } else {
        return false
      }
    }
    if (pollSnapshot !== undefined) {
      pollSnapshots ??= new Set()
      if (pollSnapshots.size >= MAX_POLL_SNAPSHOTS) {
        const oldest = pollSnapshots.values().next().value
        if (oldest !== undefined) pollSnapshots.delete(oldest)
      }
      pollSnapshots.add(pollSnapshot)
    }
    this.rememberSeen(message.id, { kind: content.kind, publishedAt: message.publishedAt, combo, pollStatus, pollSnapshots })
    return true
  }
}

// ---------------------------------------------------------------------------
// InnerTube `get_live_chat` Renderer & Action Parsing
// ---------------------------------------------------------------------------

const COLOR_DEFAULT = 0xffffff
const COLOR_OWNER = 0xffd600
const COLOR_MODERATOR = 0x5e84f1
const COLOR_MEMBER = 0x2ba640
const COLOR_SUPERCHAT_FALLBACK = 0xffca28

/** Render InnerTube `runs` (plain text + standard/custom emoji shortcuts) into clean text. */
export function renderInnertubeMessageRuns(raw: unknown, maxLength = 500): string {
  if (typeof raw === 'string') return cleanText(raw, maxLength)
  const rec = asRecord(raw)
  if (typeof rec.simpleText === 'string') return cleanText(rec.simpleText, maxLength)
  if (!Array.isArray(rec.runs)) return ''
  const parts: string[] = []
  for (const rawPart of rec.runs) {
    const part = asRecord(rawPart)
    if (typeof part.text === 'string') {
      parts.push(part.text)
      continue
    }
    const emoji = asRecord(part.emoji)
    if (Object.keys(emoji).length > 0) {
      const shortcuts = Array.isArray(emoji.shortcuts) ? emoji.shortcuts : []
      const shortcut = typeof shortcuts[0] === 'string' && shortcuts[0].trim() ? shortcuts[0].trim() : ''
      const emojiId = typeof emoji.emojiId === 'string' && emoji.emojiId.trim() ? emoji.emojiId.trim() : ''
      const label = cleanText(asRecord(asRecord(asRecord(emoji.image).accessibility).accessibilityData).label, 64)
      if (emoji.isCustomEmoji === true) {
        parts.push(shortcut || (label ? `:${label}:` : emojiId))
      } else {
        parts.push(emojiId || shortcut || (label ? `:${label}:` : ''))
      }
    }
  }
  return cleanText(parts.join(''), maxLength)
}

function parseAuthorBadges(rawBadges: unknown): {
  readonly owner: boolean
  readonly moderator: boolean
  readonly member: boolean
  readonly verified: boolean
  readonly badges: string[]
} {
  let owner = false
  let moderator = false
  let member = false
  let verified = false
  const badges: string[] = []
  for (const rawBadge of asArray(rawBadges)) {
    const renderer = asRecord(asRecord(rawBadge).liveChatAuthorBadgeRenderer)
    if (Object.keys(renderer).length === 0) continue
    const iconType = typeof asRecord(renderer.icon).iconType === 'string'
      ? String(asRecord(renderer.icon).iconType).toUpperCase()
      : ''
    const tooltip = cleanText(renderer.tooltip, 80)
    if (iconType === 'OWNER') {
      owner = true
      badges.push(tooltip || '主播')
    } else if (iconType === 'MODERATOR') {
      moderator = true
      badges.push(tooltip || '房管')
    } else if (iconType === 'VERIFIED') {
      verified = true
      badges.push(tooltip || '已认证')
    } else if (renderer.customThumbnail || /member|会员|sponsor/i.test(tooltip)) {
      member = true
      badges.push(tooltip || '频道会员')
    } else if (tooltip) {
      badges.push(tooltip)
    }
  }
  return { owner, moderator, member, verified, badges }
}

function parseTimestampUsec(value: unknown, fallbackMs: number): number {
  if (typeof value === 'string' && /^\d{10,20}$/.test(value)) {
    const ms = Math.floor(Number(value) / 1000)
    if (Number.isSafeInteger(ms) && ms >= 946_684_800_000) return ms
  } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e14 ? Math.floor(value / 1000) : Math.floor(value)
    if (Number.isSafeInteger(ms) && ms >= 946_684_800_000) return ms
  }
  return fallbackMs
}

function argbToRgb24(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return (Math.trunc(raw) >>> 0) & 0xffffff
  }
  return fallback
}

function roleColor(roles: { owner: boolean; moderator: boolean; member: boolean }): number {
  if (roles.owner) return COLOR_OWNER
  if (roles.moderator) return COLOR_MODERATOR
  if (roles.member) return COLOR_MEMBER
  return COLOR_DEFAULT
}

function roleLevel(roles: { owner: boolean; moderator: boolean; member: boolean }): number {
  if (roles.owner) return 3
  if (roles.moderator) return 2
  if (roles.member) return 1
  return 0
}

export interface ParsedInnertubeChatAction {
  readonly messages: PluginYouTubeChatMessage[]
  readonly signals: PluginYouTubeChatSignal[]
  readonly ended: boolean
}

function parseChatItemRenderer(
  rawItem: unknown,
  room: string,
  receivedAt: number,
): PluginYouTubeChatMessage | null {
  const item = asRecord(rawItem)

  // 1. Standard text / emoji chat message
  if (item.liveChatTextMessageRenderer) {
    const r = asRecord(item.liveChatTextMessageRenderer)
    const id = youtubeOpaqueId(r.id)
    const msgText = renderInnertubeMessageRuns(r.message, 500)
    if (!id || !msgText) return null
    const roles = parseAuthorBadges(r.authorBadges)
    const username = renderInnertubeMessageRuns(r.authorName, 100) || 'YouTube 观众'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    return {
      id,
      text: msgText,
      username,
      color: roleColor(roles),
      level: roleLevel(roles),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'text',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        ...(roles.owner ? { owner: true } : {}),
        ...(roles.moderator ? { moderator: true } : {}),
        ...(roles.member ? { member: true } : {}),
        ...(roles.verified ? { verified: true } : {}),
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 2. Super Chat (paid message)
  if (item.liveChatPaidMessageRenderer) {
    const r = asRecord(item.liveChatPaidMessageRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const amountDisplay = renderInnertubeMessageRuns(r.purchaseAmountText, 64)
    const comment = renderInnertubeMessageRuns(r.message, 500)
    const combinedText = amountDisplay
      ? (comment ? `[SC ${amountDisplay}] ${comment}` : `[SC ${amountDisplay}]`)
      : comment
    if (!combinedText) return null
    const roles = parseAuthorBadges(r.authorBadges)
    const username = renderInnertubeMessageRuns(r.authorName, 100) || 'YouTube 观众'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    const color = argbToRgb24(r.headerBackgroundColor ?? r.bodyBackgroundColor, COLOR_SUPERCHAT_FALLBACK)
    return {
      id,
      text: combinedText,
      username,
      color,
      level: Math.max(roleLevel(roles), 1),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'super-chat',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        ...(roles.owner ? { owner: true } : {}),
        ...(roles.moderator ? { moderator: true } : {}),
        ...(roles.member ? { member: true } : {}),
        ...(roles.verified ? { verified: true } : {}),
        ...(amountDisplay ? { amountDisplay } : {}),
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 3. Super Sticker
  if (item.liveChatPaidStickerRenderer) {
    const r = asRecord(item.liveChatPaidStickerRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const amountDisplay = renderInnertubeMessageRuns(r.purchaseAmountText, 64)
    const stickerAlt = cleanText(
      asRecord(asRecord(asRecord(r.sticker).accessibility).accessibilityData).label,
      120,
    )
    const combinedText = amountDisplay
      ? `[贴纸 ${amountDisplay}]${stickerAlt ? ` ${stickerAlt}` : ''}`
      : (stickerAlt || '[超级贴纸]')
    const roles = parseAuthorBadges(r.authorBadges)
    const username = renderInnertubeMessageRuns(r.authorName, 100) || 'YouTube 观众'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    const color = argbToRgb24(r.backgroundColor ?? r.moneyChipBackgroundColor, COLOR_SUPERCHAT_FALLBACK)
    return {
      id,
      text: combinedText,
      username,
      color,
      level: Math.max(roleLevel(roles), 1),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'super-sticker',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        ...(roles.owner ? { owner: true } : {}),
        ...(roles.moderator ? { moderator: true } : {}),
        ...(roles.member ? { member: true } : {}),
        ...(roles.verified ? { verified: true } : {}),
        ...(amountDisplay ? { amountDisplay } : {}),
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 4. Membership / Milestone
  if (item.liveChatMembershipItemRenderer) {
    const r = asRecord(item.liveChatMembershipItemRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const primary = renderInnertubeMessageRuns(r.headerPrimaryText, 200)
    const subtext = renderInnertubeMessageRuns(r.headerSubtext, 200)
    const comment = renderInnertubeMessageRuns(r.message, 400)
    const isMilestone = Boolean(primary || comment)
    const parts = [primary, subtext, comment].filter(Boolean)
    const combinedText = parts.length > 0 ? `[会员] ${parts.join(' · ')}` : '[会员] 加入频道会员'
    const roles = parseAuthorBadges(r.authorBadges)
    const username = renderInnertubeMessageRuns(r.authorName, 100) || 'YouTube 会员'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    return {
      id,
      text: combinedText,
      username,
      color: COLOR_MEMBER,
      level: Math.max(roleLevel(roles), 1),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: isMilestone ? 'membership-milestone' : 'membership',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        member: true,
        ...(roles.owner ? { owner: true } : {}),
        ...(roles.moderator ? { moderator: true } : {}),
        ...(roles.verified ? { verified: true } : {}),
        ...(subtext ? { memberLevel: subtext } : {}),
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 5. Gifted memberships purchase announcement
  if (item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer) {
    const r = asRecord(item.liveChatSponsorshipsGiftPurchaseAnnouncementRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const header = asRecord(asRecord(r.header).liveChatSponsorshipsHeaderRenderer)
    const primary = renderInnertubeMessageRuns(header.primaryText, 240)
    const roles = parseAuthorBadges(header.authorBadges)
    const username = renderInnertubeMessageRuns(header.authorName, 100) || 'YouTube 观众'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    return {
      id,
      text: primary ? `[赠礼会员] ${primary}` : '[赠礼会员] 赠送了频道会员',
      username,
      color: COLOR_MEMBER,
      level: Math.max(roleLevel(roles), 1),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'membership-gift',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        ...(roles.member ? { member: true } : {}),
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 6. Gifted membership redemption announcement
  if (item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer) {
    const r = asRecord(item.liveChatSponsorshipsGiftRedemptionAnnouncementRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const msg = renderInnertubeMessageRuns(r.message, 240)
    const roles = parseAuthorBadges(r.authorBadges)
    const username = renderInnertubeMessageRuns(r.authorName, 100) || 'YouTube 观众'
    const authorChannelId = youtubeChannelId(r.authorExternalChannelId)
    return {
      id,
      text: msg ? `[获赠会员] ${msg}` : '[获赠会员] 获得了获赠频道会员',
      username,
      color: COLOR_MEMBER,
      level: Math.max(roleLevel(roles), 1),
      receivedAt,
      room,
      system: false,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'membership-received',
        ...(authorChannelId ? { authorChannelId } : {}),
        ...(roles.badges.length > 0 ? { badges: roles.badges } : {}),
        member: true,
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  // 7. Chat mode change system notice (e.g. members-only / slow mode)
  if (item.liveChatModeChangeMessageRenderer) {
    const r = asRecord(item.liveChatModeChangeMessageRenderer)
    const id = youtubeOpaqueId(r.id)
    if (!id) return null
    const mainText = renderInnertubeMessageRuns(r.text, 240)
    const subtext = renderInnertubeMessageRuns(r.subtext, 240)
    const combined = [mainText, subtext].filter(Boolean).join(' · ')
    if (!combined) return null
    return {
      id,
      text: combined,
      username: 'YouTube',
      color: COLOR_DEFAULT,
      level: 0,
      receivedAt,
      room,
      system: true,
      platform: YOUTUBE_PLATFORM_ID,
      youtube: {
        kind: 'system',
        publishedAt: parseTimestampUsec(r.timestampUsec, receivedAt),
      },
    }
  }

  return null
}

/** Parse `continuationContents.liveChatContinuation.actions` from InnerTube `get_live_chat`. */
export function parseInnertubeChatActions(
  rawActions: unknown,
  room: string,
  receivedAt: number,
): ParsedInnertubeChatAction {
  const messages: PluginYouTubeChatMessage[] = []
  const signals: PluginYouTubeChatSignal[] = []
  let ended = false

  for (const rawAction of asArray(rawActions)) {
    const action = asRecord(rawAction)
    if (action.addChatItemAction) {
      const parsed = parseChatItemRenderer(asRecord(action.addChatItemAction).item, room, receivedAt)
      if (parsed) messages.push(parsed)
      continue
    }
    if (action.replaceChatItemAction) {
      const parsed = parseChatItemRenderer(asRecord(action.replaceChatItemAction).replacementItem, room, receivedAt)
      if (parsed) messages.push(parsed)
      continue
    }
    if (action.markChatItemAsDeletedAction) {
      const targetId = youtubeOpaqueId(asRecord(action.markChatItemAsDeletedAction).targetItemId)
      if (targetId) {
        signals.push({
          platform: YOUTUBE_PLATFORM_ID,
          kind: 'message-deleted',
          room,
          receivedAt,
          messageId: targetId,
        })
      }
      continue
    }
    if (action.markChatItemsByAuthorAsDeletedAction) {
      const channelId = youtubeChannelId(asRecord(action.markChatItemsByAuthorAsDeletedAction).externalChannelId)
      if (channelId) {
        signals.push({
          platform: YOUTUBE_PLATFORM_ID,
          kind: 'author-deleted',
          room,
          receivedAt,
          data: { channelId },
        })
      }
      continue
    }
    if (action.liveChatEnded || action.closeLiveChatActionPanelAction) {
      if (action.liveChatEnded) {
        ended = true
        signals.push({
          platform: YOUTUBE_PLATFORM_ID,
          kind: 'chat-ended',
          room,
          receivedAt,
        })
      }
    }
  }

  return { messages, signals, ended }
}
