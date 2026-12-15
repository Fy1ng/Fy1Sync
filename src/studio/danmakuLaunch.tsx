/**
 * Studio-level launch & boomerang coordinator for the right-edge quick danmaku bar.
 *
 * Bridges QuickDanmakuBar (origin/return target geometry + draft restoration), the four
 * platform composers (optimistic dispatch + settlement), and DanmakuStage (spring launch
 * into a scrolling lane, off-mode upward pop-fade, one-time self-echo overlay dedup, and
 * explicit-failure boomerang return).
 */

import { createContext, useContext, useEffect, useRef } from 'react'
import { useSessionSelector } from '../app/SessionContext'
import type { BilibiliReplyTarget } from '../core/bilibiliMessage'
import type { BilibiliEmote } from '../core/bilibiliMetadata'
import type { DanmakuMessage } from '../core/danmakuTimeline'

export type QuickDanmakuPlatform = 'douyu' | 'bilibili' | 'huya' | 'douyin'

export interface ScreenBox {
  left: number
  top: number
  width: number
  height: number
}

export interface QuickLaunchRequest {
  launchId: string
  room: string
  platform: QuickDanmakuPlatform
  /** Rendered text on screen (for Douyu, includes affixes; for Bilibili stickers, emote alt text). */
  text: string
  /** Raw draft text typed by user (null for sticker-only sends that do not use the textbox). */
  restoreText: string | null
  user: string
  color?: string
  originRect: ScreenBox | null
  /** For Huya: binds launch animation to Session's existing optimistic DanmakuMessage.id. */
  boundMessageId?: string
  /** For Bilibili inline emotes or big image stickers. */
  emotes?: BilibiliEmote[]
  emoteKind?: 'inline' | 'image'
  /** For Bilibili native reply restoration on explicit failure. */
  replyTarget?: BilibiliReplyTarget | null
}

export interface EchoDedupSpec {
  launchId: string
  room: string
  platform: 'douyu' | 'bilibili' | 'douyin'
  text?: string
  bilibiliDmid?: string
  douyinMessageId?: string
  isSticker?: boolean
}

export interface LaunchFailureNotice {
  launchId: string
  room: string
  platform: QuickDanmakuPlatform
  restoreText: string | null
  replyTarget?: BilibiliReplyTarget | null
  reason: string
  /** Fallback restore when QuickDanmakuBar unmounted mid-flight (returns true if draft was restored). */
  fallbackRestore?: () => boolean
}

export interface UnrecoveredSendNotice {
  launchId: string
  room: string
  platform: QuickDanmakuPlatform
  kind: 'failed' | 'uncertain'
  text: string
  replyTarget?: BilibiliReplyTarget | null
  reason: string
}

export interface StageLaunchHandler {
  onBeginLaunch: (request: QuickLaunchRequest) => void
  onFailLaunch: (failure: LaunchFailureNotice, onLanded: () => void) => void
  onCancelLaunch: (launchId: string) => void
  onCancelPlatformLaunches?: (platform: QuickDanmakuPlatform) => void
  onClearRoom: () => void
}

export interface QuickBarReturnHandler {
  getTargetRect: () => ScreenBox | null
  prepareForReturn: (failure: LaunchFailureNotice) => ScreenBox | null
  onBoomerangLanded: (failure: LaunchFailureNotice) => void
  onUncertainOutcome: (notice: LaunchFailureNotice) => void
  onUncertainResolved?: (launchId: string) => void
}

interface ActiveDedupEntry extends EchoDedupSpec {
  expiresAt: number
}

const ECHO_DEDUP_TTL_MS = 20_000
const ECHO_DEDUP_MAX = 32
const CONSUMED_LAUNCH_MAX = 64
const BOUND_LAUNCH_TTL_MS = 10_000

function normalizeDedupText(text: string | undefined): string {
  return (text ?? '').trim()
}

export class DanmakuLaunchController {
  private seq = 0
  private activeRoom: string | null = null
  private stageHandler: StageLaunchHandler | null = null
  private quickBarHandler: QuickBarReturnHandler | null = null
  private readonly boundByMessageId = new Map<string, { request: QuickLaunchRequest; expiresAt: number }>()
  private readonly dedupEntries: ActiveDedupEntry[] = []
  /** Tracks launches whose echo already arrived & consumed their one-time dedup entry (prevents confirmLaunch from recreating it). */
  private readonly consumedLaunchIds = new Set<string>()
  private readonly terminalLaunchIds = new Set<string>()
  private readonly platformEpoch = new Map<QuickDanmakuPlatform, number>()
  private recovery: UnrecoveredSendNotice | null = null
  private readonly recoveryListeners = new Set<() => void>()

  private notifyRecovery(): void {
    for (const listener of this.recoveryListeners) {
      try { listener() } catch { /* Ignore subscriber errors. */ }
    }
  }

  subscribeRecovery(listener: () => void): () => void {
    this.recoveryListeners.add(listener)
    return () => { this.recoveryListeners.delete(listener) }
  }

  getRecovery(): UnrecoveredSendNotice | null {
    return this.recovery
  }

  setRecovery(next: UnrecoveredSendNotice | null): void {
    if (this.recovery === next) return
    this.recovery = next
    this.notifyRecovery()
  }

  clearRecovery(launchId?: string): void {
    if (!this.recovery) return
    if (launchId !== undefined && this.recovery.launchId !== launchId) return
    this.recovery = null
    this.notifyRecovery()
  }

  setActiveRoom(room: string | null): void {
    if (this.activeRoom === room) return
    this.activeRoom = room
    this.boundByMessageId.clear()
    this.dedupEntries.length = 0
    this.consumedLaunchIds.clear()
    this.terminalLaunchIds.clear()
    if (this.recovery !== null) {
      this.recovery = null
      this.notifyRecovery()
    }
    this.stageHandler?.onClearRoom()
  }

  /**
   * Invalidates in-flight launches, boomerang landings, dedup entries, and recovery notices
   * for one platform when its account switches or signs out in the same room.
   */
  clearContext(platform: QuickDanmakuPlatform): void {
    this.platformEpoch.set(platform, (this.platformEpoch.get(platform) ?? 0) + 1)
    for (const [messageId, entry] of this.boundByMessageId) {
      if (entry.request.platform === platform) this.boundByMessageId.delete(messageId)
    }
    for (let i = this.dedupEntries.length - 1; i >= 0; i -= 1) {
      if (this.dedupEntries[i]!.platform === platform) {
        this.markTerminal(this.dedupEntries[i]!.launchId)
        this.dedupEntries.splice(i, 1)
      }
    }
    if (this.recovery?.platform === platform) {
      this.recovery = null
      this.notifyRecovery()
    }
    this.stageHandler?.onCancelPlatformLaunches?.(platform)
  }

  registerStage(handler: StageLaunchHandler): () => void {
    this.stageHandler = handler
    return () => {
      if (this.stageHandler === handler) this.stageHandler = null
    }
  }

  registerQuickBar(handler: QuickBarReturnHandler): () => void {
    this.quickBarHandler = handler
    return () => {
      if (this.quickBarHandler === handler) this.quickBarHandler = null
    }
  }

  getQuickBarTargetRect(): ScreenBox | null {
    return this.quickBarHandler?.getTargetRect() ?? null
  }

  prepareQuickBarForReturn(failure: LaunchFailureNotice): ScreenBox | null {
    return this.quickBarHandler?.prepareForReturn(failure) ?? this.quickBarHandler?.getTargetRect() ?? null
  }

  beginLaunch(input: Omit<QuickLaunchRequest, 'launchId'>): string {
    const launchId = `ql-${++this.seq}`
    const request: QuickLaunchRequest = { ...input, launchId }
    const now = Date.now()
    this.prune(now)

    // Session owns exact echo reconciliation for bound Bilibili/Douyin/Huya sends; only unbound
    // launches (and bound Douyu sends whose gateway response may omit deliveryId) need text dedup.
    if (request.platform !== 'huya' && (!request.boundMessageId || request.platform === 'douyu')) {
      this.pushDedup({
        launchId,
        room: request.room,
        platform: request.platform,
        text: request.text,
        isSticker: request.emoteKind === 'image',
      }, now)
    }

    if (request.boundMessageId) {
      if (this.stageHandler) {
        this.stageHandler.onBeginLaunch(request)
      } else {
        this.boundByMessageId.set(request.boundMessageId, {
          request,
          expiresAt: now + BOUND_LAUNCH_TTL_MS,
        })
      }
    } else {
      this.stageHandler?.onBeginLaunch(request)
    }
    return launchId
  }

  confirmLaunch(launchId: string, update?: Partial<Omit<EchoDedupSpec, 'launchId'>>): void {
    if (!update) return
    // If the self-echo already arrived and consumed this launch's dedup token (or the launch was canceled/failed),
    // never recreate a fresh dedup entry that could swallow a subsequent message with the same text.
    if (this.consumedLaunchIds.has(launchId) || this.terminalLaunchIds.has(launchId)) return
    const existing = this.dedupEntries.find(entry => entry.launchId === launchId)
    if (existing) {
      if (update.bilibiliDmid) existing.bilibiliDmid = update.bilibiliDmid
      if (update.douyinMessageId) existing.douyinMessageId = update.douyinMessageId
      if (update.text) existing.text = update.text
      existing.expiresAt = Date.now() + ECHO_DEDUP_TTL_MS
      return
    }
    // Only refresh an already-live entry; never mint a brand-new entry after an expired/absent launch.
  }

  failLaunch(failure: LaunchFailureNotice): void {
    this.markTerminal(failure.launchId)
    this.removeDedup(failure.launchId)
    for (const [messageId, entry] of this.boundByMessageId) {
      if (entry.request.launchId === failure.launchId) this.boundByMessageId.delete(messageId)
    }
    if (this.activeRoom !== null && failure.room !== this.activeRoom) return

    const failureEpoch = this.platformEpoch.get(failure.platform) ?? 0
    let landed = false
    const finishLanding = (): void => {
      if (landed) return
      landed = true
      if (this.activeRoom !== null && failure.room !== this.activeRoom) return
      if ((this.platformEpoch.get(failure.platform) ?? 0) !== failureEpoch) return
      if (this.quickBarHandler) {
        this.quickBarHandler.onBoomerangLanded(failure)
      } else {
        // QuickDanmakuBar was unmounted mid-flight (e.g. viewer opened ChatDrawer): restore directly into shared composer,
        // or surface an explicit recovery banner in ChatDrawer if the viewer already typed a newer draft.
        const restored = failure.fallbackRestore ? failure.fallbackRestore() : false
        if (!restored && failure.restoreText) {
          this.setRecovery({
            launchId: failure.launchId,
            room: failure.room,
            platform: failure.platform,
            kind: 'failed',
            text: failure.restoreText,
            replyTarget: failure.replyTarget,
            reason: failure.reason,
          })
        }
      }
    }

    if (this.stageHandler && this.quickBarHandler) {
      this.stageHandler.onFailLaunch(failure, finishLanding)
    } else {
      // Remove any flying optimistic bullet if stage is mounted while QuickBar is gone (drawer opened).
      this.stageHandler?.onCancelLaunch(failure.launchId)
      this.quickBarHandler?.prepareForReturn(failure)
      finishLanding()
    }
  }

  settleUncertain(
    notice: LaunchFailureNotice,
    dedup?: Partial<Omit<EchoDedupSpec, 'launchId'>>,
  ): void {
    if (dedup) this.confirmLaunch(notice.launchId, dedup)
    for (const [messageId, entry] of this.boundByMessageId) {
      if (entry.request.launchId === notice.launchId) this.boundByMessageId.delete(messageId)
    }
    if (this.activeRoom !== null && notice.room !== this.activeRoom) return
    if (notice.restoreText) {
      this.setRecovery({
        launchId: notice.launchId,
        room: notice.room,
        platform: notice.platform,
        kind: 'uncertain',
        text: notice.restoreText,
        replyTarget: notice.replyTarget,
        reason: notice.reason,
      })
    }
    this.quickBarHandler?.onUncertainOutcome(notice)
  }

  resolveUncertain(launchId: string, room: string): void {
    if (this.activeRoom !== null && room !== this.activeRoom) return
    this.clearRecovery(launchId)
    this.quickBarHandler?.onUncertainResolved?.(launchId)
  }

  /** Called when Session's own optimistic-to-real upgrade already reconciled this launch's echo. */
  markLaunchReconciled(launchId: string): void {
    this.removeDedup(launchId)
    this.rememberBounded(this.consumedLaunchIds, launchId, CONSUMED_LAUNCH_MAX)
  }

  cancelLaunch(launchId: string): void {
    this.markTerminal(launchId)
    this.removeDedup(launchId)
    for (const [messageId, entry] of this.boundByMessageId) {
      if (entry.request.launchId === launchId) this.boundByMessageId.delete(messageId)
    }
    this.stageHandler?.onCancelLaunch(launchId)
  }

  consumePendingLaunchForMessage(messageId: string): QuickLaunchRequest | null {
    const entry = this.boundByMessageId.get(messageId)
    if (!entry) return null
    this.boundByMessageId.delete(messageId)
    if (Date.now() > entry.expiresAt) return null
    return entry.request
  }

  matchAndConsumeEchoDedup(message: DanmakuMessage): { launchId: string } | null {
    if (!message.selfSent) return null
    const now = Date.now()
    this.prune(now)
    const msgRoom = message.room ?? this.activeRoom
    if (!msgRoom) return null
    const msgPlatform = message.platform ?? 'douyu'
    if (msgPlatform !== 'douyu' && msgPlatform !== 'bilibili' && msgPlatform !== 'douyin') return null
    const msgText = normalizeDedupText(message.text)

    const index = this.dedupEntries.findIndex(entry => {
      if (entry.room !== msgRoom || entry.platform !== msgPlatform) return false
      if (msgPlatform === 'bilibili') {
        if (entry.bilibiliDmid && message.bilibiliDmid) {
          return entry.bilibiliDmid === message.bilibiliDmid
        }
        if (entry.isSticker) {
          return message.bilibiliEmoteKind === 'image'
            && (!entry.text || normalizeDedupText(entry.text) === msgText)
        }
        return normalizeDedupText(entry.text) === msgText
      }
      if (msgPlatform === 'douyin') {
        if (entry.douyinMessageId && message.douyinMessageId) {
          return entry.douyinMessageId === message.douyinMessageId
        }
        return normalizeDedupText(entry.text) === msgText
      }
      return normalizeDedupText(entry.text) === msgText
    })

    if (index < 0) return null
    const [matched] = this.dedupEntries.splice(index, 1)
    if (!matched) return null
    this.rememberBounded(this.consumedLaunchIds, matched.launchId, CONSUMED_LAUNCH_MAX)
    return { launchId: matched.launchId }
  }

  private markTerminal(launchId: string): void {
    this.rememberBounded(this.terminalLaunchIds, launchId, CONSUMED_LAUNCH_MAX)
  }

  private rememberBounded(set: Set<string>, value: string, limit: number): void {
    if (set.has(value)) return
    if (set.size >= limit) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(value)
  }

  private pushDedup(spec: EchoDedupSpec, now: number): void {
    this.prune(now)
    while (this.dedupEntries.length >= ECHO_DEDUP_MAX) {
      this.dedupEntries.shift()
    }
    this.dedupEntries.push({ ...spec, expiresAt: now + ECHO_DEDUP_TTL_MS })
  }

  private removeDedup(launchId: string): void {
    for (let i = this.dedupEntries.length - 1; i >= 0; i -= 1) {
      if (this.dedupEntries[i]!.launchId === launchId) {
        this.dedupEntries.splice(i, 1)
      }
    }
  }

  private prune(now: number): void {
    for (let i = this.dedupEntries.length - 1; i >= 0; i -= 1) {
      if (this.dedupEntries[i]!.expiresAt <= now) {
        this.dedupEntries.splice(i, 1)
      }
    }
    for (const [id, entry] of this.boundByMessageId) {
      if (entry.expiresAt <= now) this.boundByMessageId.delete(id)
    }
  }
}

const DanmakuLaunchContext = createContext<DanmakuLaunchController | null>(null)

export function DanmakuLaunchProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const danmakuRoom = useSessionSelector((s) => s.danmaku.room)
  const controllerRef = useRef<DanmakuLaunchController | null>(null)
  if (!controllerRef.current) controllerRef.current = new DanmakuLaunchController()
  const controller = controllerRef.current

  useEffect(() => {
    controller.setActiveRoom(danmakuRoom)
  }, [controller, danmakuRoom])

  return (
    <DanmakuLaunchContext.Provider value={controller}>
      {children}
    </DanmakuLaunchContext.Provider>
  )
}

export function useDanmakuLaunch(): DanmakuLaunchController | null {
  return useContext(DanmakuLaunchContext)
}
