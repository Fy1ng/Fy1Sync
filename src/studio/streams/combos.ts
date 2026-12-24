/**
 * Full watch-scene combos ("观赛组合"): sanitized persistence, canonical source matching,
 * and serialized concurrent restore coordination.
 *
 * Security hygiene mirrors `src/app/lastSources.ts`:
 * - NEVER persist RTMP/RTMPS URLs (commonly carry stream keys), custom HTTP headers,
 *   file/blob URLs, or ephemeral resolved media URLs.
 *
 * Concurrency guarantees (verified against `SourceLoaderProvider` and `StreamSessions`):
 * - `ComboRestoreCoordinator` serializes the session-mutation phase across overlapping restores.
 * - Reused synced roles always invoke `supersedeSyncedRole(role)` so an earlier in-flight
 *   resolve cannot commit over a reused source.
 * - Each restore pulls a fresh authoritative `getStreamSessions` snapshot AFTER awaiting any
 *   superseded restore's already-dispatched opens, then closes unmatched sessions BEFORE opening
 *   new ones, preventing ghost sessions and spurious `stream-limit` failures.
 */

import { isValidPluginPlatformId } from '../../../packages/plugin-sdk'
import { parseDouyinInput } from '../../core/douyinInput'
import { getPlatformLabel, parseSourceInput } from '../../core/mediaSources'
import { isRtmpScheme } from '../../core/rtmpUrl'
import { savedRoomInput } from '../../core/savedRoomIdentity'
import { roomFromInput } from '../../core/sourceDanmaku'
import { formatPlatformDisplayName, isGenericPlatformRoomLabel, sanitizeDisplayRoom, sanitizeStreamerName } from '../../core/streamerName'
import type { MediaDescriptor, PlatformId, SourceRole } from '../../core/types'
import type { OpenStreamInput, StreamSessionView } from '../../../electron/streamSessions'
import type { RoomPlatform } from '../sources'
import { createPresetTree, isSplitPresetId, listLeaves, normalizeTree, type SplitNode, type SplitPresetId } from './splitTree'
import type { SlotContent, SplitWorkspaceState } from './workspaceState'

export const WATCH_COMBOS_STORAGE_KEY = 'studio.watchCombos.v1'
export const MAX_WATCH_COMBOS = 32
const MAX_COMBO_NAME_LENGTH = 48
const MAX_STORAGE_BYTES = 262_144

const BUILTIN_ALLOWED_PLATFORMS: ReadonlySet<string> = new Set([
  'youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct', 'test',
])
const ROOM_PLATFORMS: ReadonlySet<string> = new Set(['douyu', 'bilibili', 'huya', 'douyin'])
const RTMP_SCHEME_TEXT = /rtmps?:\/\//i

function isPersistableComboPlatform(platform: unknown): platform is PlatformId {
  return typeof platform === 'string' && (BUILTIN_ALLOWED_PLATFORMS.has(platform) || isValidPluginPlatformId(platform))
}

export interface SanitizedComboSource {
  readonly input: string
  readonly platform: PlatformId
  readonly label: string
  readonly customLabel?: boolean
  readonly quality?: string
  readonly streamerName?: string
  readonly displayRoom?: string
}

export interface WatchComboExtraSlot {
  readonly source: SanitizedComboSource
  readonly muted: boolean
  readonly volume: number
}

export interface WatchComboSlot {
  readonly slotId: string
  readonly kind: 'primary' | 'secondary' | 'extra' | 'empty'
  readonly extra?: WatchComboExtraSlot
}

export interface WatchComboSyncedRole {
  readonly source: SanitizedComboSource
  readonly muted?: boolean
  readonly volume?: number
}

export interface WatchCombo {
  readonly id: string
  readonly name: string
  readonly updatedAt: number
  readonly tree: SplitNode
  readonly presetId: SplitPresetId | null
  readonly borderless: boolean
  readonly secondaryInSplit: boolean
  readonly synced: {
    readonly mainRole: SourceRole
    readonly official: WatchComboSyncedRole | null
    readonly commentary: WatchComboSyncedRole | null
  }
  readonly slots: readonly WatchComboSlot[]
}

interface PersistedCombosV1 {
  version: 1
  items: WatchCombo[]
}

function defaultStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

function clampVolume(value: unknown, fallback = 1): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/rtmps?:\/\/[^\r\n]*/gi, '')
    .trim()
    .slice(0, 200)
}

export function sanitizeComboName(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_COMBO_NAME_LENGTH)
}

/** Validate and sanitize a persisted or captured stream source (never retains secrets/RTMP/headers). */
export function sanitizeComboSource(raw: unknown): SanitizedComboSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.hasDirectHeaders === true || record.headers !== undefined || record.direct !== undefined) return null
  const value = raw as Partial<SanitizedComboSource>
  if (
    typeof value.input !== 'string'
    || !value.input.trim()
    || value.input.length > 8192
    || /[\x00-\x1f\x7f]/.test(value.input)
    || !isPersistableComboPlatform(value.platform)
  ) {
    return null
  }
  if (isRtmpScheme(value.input)) return null
  let input = savedRoomInput(value.platform, value.input.trim())
  if (isRtmpScheme(input)) return null

  if (value.platform === 'test') {
    if (!/^\/test-sources\/(?:[\w-]+\/)*[\w.-]+\.(?:mp4|m3u8|webm|mov|mkv|ts)$/.test(input)) return null
  } else {
    if (!/^https?:\/\//i.test(input)) {
      if (input.startsWith('/') || input.includes('://')) return null
      input = `https://${input}`
    }
    try {
      const url = new URL(input)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || (url.port && value.platform !== 'direct')) {
        return null
      }
    } catch {
      return null
    }
  }

  const parsed = parseSourceInput(input)
  if (!parsed.ok) return null
  if (BUILTIN_ALLOWED_PLATFORMS.has(value.platform)) {
    if (parsed.platform !== value.platform) return null
  } else if (value.platform === 'ytdlp-generic') {
    if (parsed.platform !== 'direct') return null
  } else if (parsed.platform === 'test') {
    return null
  }

  const platform = value.platform as PlatformId
  const customLabel = platform === 'direct' && value.customLabel === true ? true : undefined
  const streamerName = platform === 'direct' || platform === 'test' ? undefined : sanitizeStreamerName(value.streamerName)
  const displayRoom = platform === 'direct' || platform === 'test' ? undefined : sanitizeDisplayRoom(value.displayRoom)
  const rawLabel = typeof value.label === 'string' ? cleanLabel(value.label) : ''
  const platformName = getPlatformLabel(platform)
  const label = rawLabel || (streamerName ? formatPlatformDisplayName(platformName, streamerName) : null) || input.slice(0, 200)
  const quality = typeof value.quality === 'string' && value.quality.trim() && value.quality.length <= 128 && !/[\x00-\x1f\x7f]/.test(value.quality)
    ? value.quality.trim()
    : undefined

  return {
    input,
    platform,
    label,
    ...(customLabel ? { customLabel } : {}),
    ...(quality ? { quality } : {}),
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
  }
}

/** Convert a live `MediaDescriptor` (official/commentary) into a safe persistable source. */
export function comboSourceFromDescriptor(descriptor: MediaDescriptor | null | undefined): SanitizedComboSource | null {
  if (!descriptor) return null
  if (descriptor.platform === 'file' || descriptor.kind === 'file') return null
  if (descriptor.directHeaders && Object.keys(descriptor.directHeaders).length > 0) return null
  if (isRtmpScheme(descriptor.input) || isRtmpScheme(descriptor.url)) return null
  const parsed = parseSourceInput(descriptor.input)
  const platform = descriptor.platform ?? (parsed.ok ? parsed.platform : 'direct')
  const input = platform === 'youtube' && /^UC[A-Za-z0-9_-]{22}$/.test(descriptor.sourceRoom ?? '')
    ? `https://www.youtube.com/channel/${descriptor.sourceRoom}/live`
    : descriptor.input
  const streamerName = platform === 'direct' || platform === 'test' ? undefined : sanitizeStreamerName(descriptor.streamerName)
  const displayRoom = platform === 'direct' || platform === 'test' ? undefined : sanitizeDisplayRoom(descriptor.displayRoom)
  const platformName = getPlatformLabel(platform)
  let preferredLabel = descriptor.label
  if (!(platform === 'direct' && descriptor.customLabel)) {
    if (streamerName) {
      preferredLabel = formatPlatformDisplayName(platformName, streamerName) ?? descriptor.label
    } else if (isGenericPlatformRoomLabel(descriptor.label)) {
      const vanityRoom = displayRoom ?? roomFromInput(input) ?? undefined
      preferredLabel = formatPlatformDisplayName(platformName, undefined, vanityRoom) ?? descriptor.label
    }
  }
  return sanitizeComboSource({
    input,
    platform,
    label: preferredLabel,
    customLabel: platform === 'direct' && descriptor.customLabel === true ? true : undefined,
    quality: descriptor.sourceQuality,
    streamerName,
    displayRoom,
  })
}

/** Extract a safe persistable source from an active extra `StreamSessionView` + optional user intent. */
export function comboSourceFromSession(
  view: StreamSessionView,
  intent?: SanitizedComboSource | null,
): SanitizedComboSource | null {
  const stream = view.stream
  if (stream) {
    if (stream.platform === 'direct' && isRtmpScheme(view.input)) return null
    const platform = stream.platform as PlatformId
    let input = intent?.input ?? view.input
    if (platform === 'youtube' && /^UC[A-Za-z0-9_-]{22}$/.test(stream.sourceRoom ?? '')) {
      input = `https://www.youtube.com/channel/${stream.sourceRoom}/live`
    } else if (ROOM_PLATFORMS.has(platform) && !/^https?:\/\//i.test(input)) {
      const room = stream.channel || stream.sourceRoom || view.input
      input = savedRoomInput(platform, room)
    }
    const candidate = sanitizeComboSource({
      input,
      platform,
      label: stream.streamerName
        ? (formatPlatformDisplayName(getPlatformLabel(platform), sanitizeStreamerName(stream.streamerName)) ?? stream.label)
        : (stream.label || intent?.label || view.input),
      customLabel: platform === 'direct' && Boolean(stream.label && stream.label !== stream.channel) ? true : intent?.customLabel,
      quality: stream.quality ?? intent?.quality,
      streamerName: stream.streamerName ?? intent?.streamerName,
      displayRoom: stream.displayRoom ?? intent?.displayRoom,
    })
    if (candidate) return candidate
  }
  return intent ? sanitizeComboSource(intent) : null
}

/** Stable identity key used to match live streams against combo targets without reloading. */
export function canonicalSourceKey(source: Pick<SanitizedComboSource, 'platform' | 'input'> | null | undefined): string | null {
  if (!source) return null
  const platform = source.platform
  const trimmed = source.input.trim()
  if (!trimmed) return null
  if (platform === 'douyu' || platform === 'bilibili' || platform === 'huya') {
    const room = roomFromInput(trimmed)
    if (room) return `${platform}:${room.toLowerCase()}`
  }
  if (platform === 'douyin') {
    const parsed = parseDouyinInput(trimmed)
    if (parsed?.kind === 'room') return `douyin:${parsed.room.toLowerCase()}`
  }
  try {
    const url = new URL(trimmed)
    const normalizedPath = url.pathname.replace(/\/+$/, '') || '/'
    return `${platform}:${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${normalizedPath}${url.search}`
  } catch {
    return `${platform}:${trimmed.toLowerCase()}`
  }
}

export function isRoomPlatform(platform: PlatformId): platform is RoomPlatform {
  return ROOM_PLATFORMS.has(platform)
}

/** Build `OpenStreamInput` from a sanitized combo source (never carries stored custom headers). */
export function openInputFromComboSource(
  source: SanitizedComboSource,
  preferHighestQuality?: boolean,
  excludeVideoCodecs?: OpenStreamInput['excludeVideoCodecs'],
  compactStream?: boolean,
  retainSeconds?: number,
): OpenStreamInput {
  return {
    input: source.input,
    ...(source.platform !== 'test' ? { platform: source.platform as OpenStreamInput['platform'] } : {}),
    ...(source.quality ? { quality: source.quality } : {}),
    ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
    ...(compactStream ? { compactStream: true } : {}),
    ...(retainSeconds !== undefined ? { retainSeconds } : {}),
    ...(source.platform === 'direct' && source.customLabel && source.label
      ? { direct: { label: source.label } }
      : {}),
    ...(source.platform === 'youtube' && excludeVideoCodecs?.length ? { excludeVideoCodecs } : {}),
  }
}

function validateCombo(raw: unknown): WatchCombo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Partial<WatchCombo>
  if (typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.id)) return null
  const name = typeof value.name === 'string' ? sanitizeComboName(value.name) : ''
  if (!name) return null
  const tree = normalizeTree(value.tree)
  if (!tree) return null
  const leaves = listLeaves(tree)
  const leafSet = new Set(leaves.map((l) => l.id))
  const presetId: SplitPresetId | null = isSplitPresetId(value.presetId) && leaves.length === listLeaves(createPresetTree(value.presetId)).length
    ? value.presetId
    : (leaves.length === 1 ? '1x1' : null)

  const rawSynced = value.synced && typeof value.synced === 'object' ? value.synced : null
  const mainRole: SourceRole = rawSynced?.mainRole === 'commentary' ? 'commentary' : 'official'
  const parseSyncedRole = (entry: unknown): WatchComboSyncedRole | null => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const rec = entry as Partial<WatchComboSyncedRole>
    const source = sanitizeComboSource(rec.source)
    if (!source) return null
    return {
      source,
      ...(typeof rec.muted === 'boolean' ? { muted: rec.muted } : {}),
      ...(typeof rec.volume === 'number' && Number.isFinite(rec.volume) ? { volume: clampVolume(rec.volume) } : {}),
    }
  }
  const official = parseSyncedRole(rawSynced?.official)
  const commentary = parseSyncedRole(rawSynced?.commentary)

  const slotMap = new Map<string, WatchComboSlot>()
  if (Array.isArray(value.slots)) {
    for (const item of value.slots) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Partial<WatchComboSlot>
      if (typeof rec.slotId !== 'string' || !leafSet.has(rec.slotId) || slotMap.has(rec.slotId)) continue
      if (rec.kind === 'primary' || rec.kind === 'secondary' || rec.kind === 'empty') {
        slotMap.set(rec.slotId, { slotId: rec.slotId, kind: rec.kind })
      } else if (rec.kind === 'extra' && rec.extra && typeof rec.extra === 'object') {
        const source = sanitizeComboSource(rec.extra.source)
        if (source) {
          slotMap.set(rec.slotId, {
            slotId: rec.slotId,
            kind: 'extra',
            extra: {
              source,
              muted: typeof rec.extra.muted === 'boolean' ? rec.extra.muted : true,
              volume: clampVolume(rec.extra.volume, 1),
            },
          })
        } else {
          slotMap.set(rec.slotId, { slotId: rec.slotId, kind: 'empty' })
        }
      }
    }
  }

  let hasPrimary = false
  let hasSecondary = false
  const normalizedSlots: WatchComboSlot[] = leaves.map((leaf) => {
    const entry = slotMap.get(leaf.id)
    if (entry?.kind === 'primary' && !hasPrimary) {
      hasPrimary = true
      return entry
    }
    if (entry?.kind === 'secondary' && !hasSecondary) {
      hasSecondary = true
      return entry
    }
    if (entry?.kind === 'extra' && entry.extra) {
      return entry
    }
    return { slotId: leaf.id, kind: 'empty' }
  })
  if (!hasPrimary) {
    normalizedSlots[0] = { slotId: leaves[0]!.id, kind: 'primary' }
  }

  const secondaryInSplit = value.secondaryInSplit === true && hasSecondary
  const finalSlots = secondaryInSplit
    ? normalizedSlots
    : normalizedSlots.map((slot) => (slot.kind === 'secondary' ? { slotId: slot.slotId, kind: 'empty' as const } : slot))

  return {
    id: value.id,
    name,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now(),
    tree,
    presetId,
    borderless: value.borderless === true,
    secondaryInSplit,
    synced: { mainRole, official, commentary },
    slots: finalSlots,
  }
}

export function readWatchCombos(storage: Storage | null = defaultStorage()): WatchCombo[] {
  try {
    const raw = storage?.getItem(WATCH_COMBOS_STORAGE_KEY)
    if (!raw || raw.length > MAX_STORAGE_BYTES) return []
    const containsRtmp = RTMP_SCHEME_TEXT.test(raw)
    const parsed = JSON.parse(raw) as Partial<PersistedCombosV1> | null
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) {
      if (containsRtmp) writeWatchCombos([], storage)
      return []
    }
    const items: WatchCombo[] = []
    const seenIds = new Set<string>()
    for (const entry of parsed.items) {
      const validated = validateCombo(entry)
      if (!validated || seenIds.has(validated.id)) continue
      seenIds.add(validated.id)
      items.push(validated)
      if (items.length >= MAX_WATCH_COMBOS) break
    }
    if (containsRtmp) writeWatchCombos(items, storage)
    return items
  } catch {
    return []
  }
}

export function writeWatchCombos(items: readonly WatchCombo[], storage: Storage | null = defaultStorage()): void {
  const safe: WatchCombo[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const validated = validateCombo(item)
    if (!validated || seen.has(validated.id)) continue
    seen.add(validated.id)
    safe.push(validated)
    if (safe.length >= MAX_WATCH_COMBOS) break
  }
  try {
    storage?.setItem(WATCH_COMBOS_STORAGE_KEY, JSON.stringify({ version: 1, items: safe } satisfies PersistedCombosV1))
  } catch { /* Quota or privacy mode. */ }
}

export function captureWatchCombo(options: {
  id?: string
  name: string
  workspace: SplitWorkspaceState
  sessions: readonly StreamSessionView[]
  sourceIntentById: ReadonlyMap<string, SanitizedComboSource>
  readExtraAudio: (streamId: string) => { muted: boolean; volume: number }
  synced: {
    mainRole: SourceRole
    official: { descriptor: MediaDescriptor | null; muted: boolean; volume: number }
    commentary: { descriptor: MediaDescriptor | null; muted: boolean; volume: number }
  }
}): { combo: WatchCombo; skippedRtmpCount: number } {
  const sessionMap = new Map(options.sessions.map((s) => [s.id, s]))
  const leaves = listLeaves(options.workspace.tree)
  let skippedRtmpCount = 0

  const slots: WatchComboSlot[] = leaves.map((leaf) => {
    const content = options.workspace.slots[leaf.id]
    if (!content || content.kind === 'empty') return { slotId: leaf.id, kind: 'empty' }
    if (content.kind === 'primary') return { slotId: leaf.id, kind: 'primary' }
    if (content.kind === 'secondary') {
      return options.workspace.secondaryInSplit
        ? { slotId: leaf.id, kind: 'secondary' }
        : { slotId: leaf.id, kind: 'empty' }
    }
    const view = sessionMap.get(content.streamId as StreamSessionView['id'])
    if (!view) return { slotId: leaf.id, kind: 'empty' }
    const intent = options.sourceIntentById.get(content.streamId)
    const source = comboSourceFromSession(view, intent)
    if (!source) {
      if (isRtmpScheme(view.input)) skippedRtmpCount += 1
      return { slotId: leaf.id, kind: 'empty' }
    }
    const audio = options.readExtraAudio(content.streamId)
    return {
      slotId: leaf.id,
      kind: 'extra',
      extra: {
        source,
        muted: audio.muted,
        volume: clampVolume(audio.volume, 1),
      },
    }
  })

  const captureSynced = (entry: { descriptor: MediaDescriptor | null; muted: boolean; volume: number }): WatchComboSyncedRole | null => {
    if (!entry.descriptor) return null
    const source = comboSourceFromDescriptor(entry.descriptor)
    if (!source) {
      if (isRtmpScheme(entry.descriptor.input) || isRtmpScheme(entry.descriptor.url)) skippedRtmpCount += 1
      return null
    }
    return { source, muted: entry.muted, volume: clampVolume(entry.volume, 1) }
  }

  const official = captureSynced(options.synced.official)
  const commentary = captureSynced(options.synced.commentary)
  const secondaryRole: SourceRole = options.synced.mainRole === 'official' ? 'commentary' : 'official'
  const secondarySaved = secondaryRole === 'official' ? official : commentary
  const secondaryInSplit = options.workspace.secondaryInSplit && secondarySaved !== null
  const finalSlots = secondaryInSplit
    ? slots
    : slots.map((s) => (s.kind === 'secondary' ? { slotId: s.slotId, kind: 'empty' as const } : s))

  const id = options.id ?? `combo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const combo: WatchCombo = {
    id,
    name: sanitizeComboName(options.name) || '未命名组合',
    updatedAt: Date.now(),
    tree: options.workspace.tree,
    presetId: options.workspace.presetId,
    borderless: options.workspace.borderless,
    secondaryInSplit,
    synced: {
      mainRole: options.synced.mainRole,
      official,
      commentary,
    },
    slots: finalSlots,
  }
  return { combo, skippedRtmpCount }
}

export interface ExtraDiffPlan {
  readonly reused: ReadonlyArray<{
    readonly slotId: string
    readonly session: StreamSessionView
    readonly desired: WatchComboExtraSlot
  }>
  readonly toOpen: ReadonlyArray<{
    readonly slotId: string
    readonly desired: WatchComboExtraSlot
  }>
  readonly toClose: readonly StreamSessionView[]
}

/**
 * Compute a strict 1-to-1 greedy match between desired extra combo slots and live sessions
 * so identical rooms reuse their existing stream without reload and no session occupies 2 slots.
 */
export function planExtraStreamDiff(
  comboSlots: readonly WatchComboSlot[],
  liveSessions: readonly StreamSessionView[],
  sourceIntentById: ReadonlyMap<string, SanitizedComboSource>,
): ExtraDiffPlan {
  const claimedIds = new Set<string>()
  const sessionKey = new Map<string, string | null>()
  for (const s of liveSessions) {
    const src = comboSourceFromSession(s, sourceIntentById.get(s.id))
    sessionKey.set(s.id, canonicalSourceKey(src))
  }

  const reused: Array<{ slotId: string; session: StreamSessionView; desired: WatchComboExtraSlot }> = []
  const toOpen: Array<{ slotId: string; desired: WatchComboExtraSlot }> = []

  for (const slot of comboSlots) {
    if (slot.kind !== 'extra' || !slot.extra) continue
    const wantKey = canonicalSourceKey(slot.extra.source)
    let matched: StreamSessionView | null = null
    if (wantKey) {
      for (const session of liveSessions) {
        if (claimedIds.has(session.id) || session.phase === 'failed') continue
        if (sessionKey.get(session.id) === wantKey) {
          matched = session
          break
        }
      }
    }
    if (matched) {
      claimedIds.add(matched.id)
      reused.push({ slotId: slot.slotId, session: matched, desired: slot.extra })
    } else {
      toOpen.push({ slotId: slot.slotId, desired: slot.extra })
    }
  }

  const toClose = liveSessions.filter((s) => !claimedIds.has(s.id))
  return { reused, toOpen, toClose }
}

export interface ComboRestoreDeps {
  getCurrentSyncedDescriptor: (role: SourceRole) => MediaDescriptor | null
  getCurrentMainRole: () => SourceRole
  supersedeSyncedRole: (role: SourceRole) => void
  unloadSyncedRole: (role: SourceRole) => void
  loadSyncedRole: (role: SourceRole, source: SanitizedComboSource) => Promise<boolean>
  swapSyncedRoles: () => void
  setSyncedAudio: (role: SourceRole, audio: { muted?: boolean; volume?: number }) => void
  fetchLiveExtraSessions: () => Promise<readonly StreamSessionView[]>
  getExtraSourceIntent: (streamId: string) => SanitizedComboSource | undefined
  rememberExtraSourceIntent: (streamId: string, source: SanitizedComboSource) => void
  closeExtraSession: (streamId: string) => Promise<void>
  openExtraSession: (source: SanitizedComboSource) => Promise<{ ok: true; view: StreamSessionView } | { ok: false; message: string }>
  switchExtraQuality: (streamId: string, quality: string) => Promise<void>
  applyExtraAudio: (streamId: string, audio: { muted: boolean; volume: number }) => void
  applyWorkspaceLayout: (next: {
    tree: SplitNode
    presetId: SplitPresetId | null
    borderless: boolean
    secondaryInSplit: boolean
    slots: Record<string, SlotContent>
  }) => void
  assignExtraToSlot: (slotId: string, streamId: string) => void
}

export interface ComboRestoreResult {
  readonly status: 'completed' | 'cancelled'
  readonly failures: readonly string[]
}

/**
 * Serialized, race-free watch-scene combo restore coordinator.
 *
 * When restore B arrives while restore A is in flight:
 * 1. B immediately bumps `latestSeq` and revokes A's synced-role commit rights via `supersedeSyncedRole`.
 * 2. B awaits A's already-dispatched RPC tail (A stops dispatching any further opens/closes immediately).
 * 3. B pulls a fresh authoritative `fetchLiveExtraSessions()` snapshot so every session A opened is
 *    either reused by B or closed by B before B opens new sessions — zero leaked ghost streams!
 */
export class ComboRestoreCoordinator {
  private latestSeq = 0
  private tail: Promise<void> = Promise.resolve()
  private activeRestores = 0
  private readonly taintedSyncedRoles = new Set<SourceRole>()

  isActive(seq: number): boolean {
    return this.latestSeq === seq
  }

  isRestoring(): boolean {
    return this.activeRestores > 0
  }

  cancelAll(): void {
    this.latestSeq += 1
  }

  restore(combo: WatchCombo, deps: ComboRestoreDeps): Promise<ComboRestoreResult> {
    const seq = ++this.latestSeq
    this.activeRestores += 1
    // Immediately revoke any in-flight synced-role resolve from an earlier restore before awaiting tail.
    deps.supersedeSyncedRole('official')
    deps.supersedeSyncedRole('commentary')

    const run = async (): Promise<ComboRestoreResult> => {
      try {
        if (seq !== this.latestSeq) return { status: 'cancelled', failures: [] }
        const failures: string[] = []

        // 1) Synced official & commentary roles
        const syncedRoles: readonly SourceRole[] = ['official', 'commentary']
        const rolePromises: Promise<void>[] = []
        for (const role of syncedRoles) {
          const target = combo.synced[role]
          const currentDesc = deps.getCurrentSyncedDescriptor(role)
          const currentKey = canonicalSourceKey(comboSourceFromDescriptor(currentDesc))
          const targetKey = target ? canonicalSourceKey(target.source) : null
          const backendTainted = this.taintedSyncedRoles.has(role)

          if (!target) {
            // Always invoke unloadSyncedRole even when currentDesc is null so any pending backend
            // acquisition for this role is stopped cleanly via `stopBuffer(role)`.
            this.taintedSyncedRoles.delete(role)
            deps.unloadSyncedRole(role)
            continue
          }
          if (currentKey && targetKey && currentKey === targetKey && !backendTainted) {
            // Reuse without reload — no superseded backend resolve could have retired this role's active slot.
            deps.supersedeSyncedRole(role)
            deps.setSyncedAudio(role, { muted: target.muted, volume: target.volume })
            continue
          }
          this.taintedSyncedRoles.add(role)
          rolePromises.push((async () => {
            const ok = await deps.loadSyncedRole(role, target.source)
            if (seq !== this.latestSeq) return
            if (ok) {
              this.taintedSyncedRoles.delete(role)
              deps.setSyncedAudio(role, { muted: target.muted, volume: target.volume })
            } else {
              failures.push(`${role === 'official' ? '画面' : '解说'}（${target.source.label}）载入失败`)
            }
          })())
        }

      if (deps.getCurrentMainRole() !== combo.synced.mainRole) {
        deps.swapSyncedRoles()
      }

      // 2) Extra streams: fetch authoritative live snapshot after prior restore settled
      const freshSessions = await deps.fetchLiveExtraSessions()
      if (seq !== this.latestSeq) return { status: 'cancelled', failures: [] }

      const intentMap = new Map<string, SanitizedComboSource>()
      for (const s of freshSessions) {
        const intent = deps.getExtraSourceIntent(s.id)
        if (intent) intentMap.set(s.id, intent)
      }
      const diff = planExtraStreamDiff(combo.slots, freshSessions, intentMap)

      // Close unmatched streams FIRST to release `maxExtraStreams` quota before opening new ones.
      if (diff.toClose.length > 0) {
        await Promise.allSettled(diff.toClose.map((session) => deps.closeExtraSession(session.id)))
      }
      if (seq !== this.latestSeq) return { status: 'cancelled', failures: [] }

      // 3) Apply workspace tree & slot map for primary, secondary, and reused extras immediately.
      const reusedBySlot = new Map(diff.reused.map((item) => [item.slotId, item]))
      const secondaryRole: SourceRole = combo.synced.mainRole === 'official' ? 'commentary' : 'official'
      const wantSecondaryInSplit = combo.secondaryInSplit && combo.synced[secondaryRole] !== null
      const nextSlots: Record<string, SlotContent> = {}
      for (const slot of combo.slots) {
        if (slot.kind === 'primary') {
          nextSlots[slot.slotId] = { kind: 'primary' }
        } else if (slot.kind === 'secondary' && wantSecondaryInSplit) {
          nextSlots[slot.slotId] = { kind: 'secondary' }
        } else if (slot.kind === 'extra') {
          const reused = reusedBySlot.get(slot.slotId)
          nextSlots[slot.slotId] = reused ? { kind: 'extra', streamId: reused.session.id } : { kind: 'empty' }
        } else {
          nextSlots[slot.slotId] = { kind: 'empty' }
        }
      }

      deps.applyWorkspaceLayout({
        tree: combo.tree,
        presetId: combo.presetId,
        borderless: combo.borderless,
        secondaryInSplit: wantSecondaryInSplit,
        slots: nextSlots,
      })

      // Apply audio & optional quality switches on reused streams.
      const qualityPromises: Promise<void>[] = []
      for (const item of diff.reused) {
        deps.rememberExtraSourceIntent(item.session.id, item.desired.source)
        deps.applyExtraAudio(item.session.id, { muted: item.desired.muted, volume: item.desired.volume })
        const wantQuality = item.desired.source.quality
        if (wantQuality && item.session.stream?.quality && item.session.stream.quality !== wantQuality) {
          qualityPromises.push(
            deps.switchExtraQuality(item.session.id, wantQuality).catch(() => { /* Non-fatal quality mismatch. */ }),
          )
        }
      }

      // 4) Open missing extra streams with bounded concurrency so large combo restores do not
      // saturate CPU, network, or local FFmpeg startup all at once. Check cancellation before
      // each dispatch; any already-dispatched open finishes before `this.tail` settles so a
      // newer restore sees its session in `fetchLiveExtraSessions()` and reuses or closes it.
      const MAX_CONCURRENT_COMBO_OPENS = 2
      let nextOpenIndex = 0
      const openWorker = async (): Promise<void> => {
        while (nextOpenIndex < diff.toOpen.length) {
          if (seq !== this.latestSeq) return
          const item = diff.toOpen[nextOpenIndex++]!
          let result: Awaited<ReturnType<ComboRestoreDeps['openExtraSession']>>
          try {
            result = await deps.openExtraSession(item.desired.source)
          } catch (error) {
            if (seq !== this.latestSeq) return
            const detail = error instanceof Error && error.message ? error.message : '打开失败'
            failures.push(`${item.desired.source.label}：${detail}`)
            continue
          }
          if (seq !== this.latestSeq) return
          if (result.ok) {
            deps.rememberExtraSourceIntent(result.view.id, item.desired.source)
            deps.assignExtraToSlot(item.slotId, result.view.id)
            deps.applyExtraAudio(result.view.id, { muted: item.desired.muted, volume: item.desired.volume })
          } else {
            failures.push(`${item.desired.source.label}：${result.message}`)
          }
        }
      }
      const workerCount = Math.min(MAX_CONCURRENT_COMBO_OPENS, diff.toOpen.length)
      const openPromises = Array.from({ length: workerCount }, () => openWorker())

        await Promise.allSettled([...rolePromises, ...qualityPromises, ...openPromises])
        if (seq !== this.latestSeq) return { status: 'cancelled', failures: [] }
        return { status: 'completed', failures }
      } finally {
        this.activeRestores = Math.max(0, this.activeRestores - 1)
      }
    }

    const resultPromise = this.tail.then(run, run)
    this.tail = resultPromise.then(() => undefined, () => undefined)
    return resultPromise
  }
}
