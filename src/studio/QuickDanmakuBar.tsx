/**
 * Right-edge floating quick-danmaku bar shown while the chat sidebar is closed.
 *
 * - Collapsed: a slim glass pull-tab tucked on the right edge above the bottom dock,
 *   auto-hiding in lockstep with the theater chrome when the pointer rests.
 * - Expanded: slides smoothly leftward into a compact composer supporting Douyu, Bilibili
 *   (including emotes and native replies), Huya and Douyin via shared Studio contexts.
 * - Post-send cadence: after sending, holds open for a short empty-input grace period
 *   (AUTO_COLLAPSE_IDLE_MS) without stalling on a stationary pointer left over the Send
 *   button; typing, IME composition, opening the emote picker, replying or pinning cancels
 *   auto-collapse; Escape or clicking the video collapses immediately and returns focus.
 * - Failure boomerang catch: if an optimistic send is explicitly rejected, reopens (if
 *   collapsed), catches the returning danmaku with a micro-bounce, and restores the draft
 *   (or offers one-click refill if the viewer already started typing a new message).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { remember } from '../app/remembered'
import { useSessionSnapshot } from '../app/SessionContext'
import { shortcutTitle } from '../app/shortcuts'
import type { BilibiliReplyTarget } from '../core/bilibiliMessage'
import { ErrorDetailsButton, ErrorText } from '../ui/ErrorDetails'
import { BilibiliEmotePicker, type EmotePopoverControl } from './BilibiliEmotePicker'
import { useComposer } from './composer'
import {
  useDanmakuLaunch,
  type LaunchFailureNotice,
  type QuickDanmakuPlatform,
  type ScreenBox,
  type UnrecoveredSendNotice,
} from './danmakuLaunch'
import { DOUYIN_MESSAGE_LIMIT, useDouyinComposer } from './douyinComposerContext'
import { useDouyuWrites } from './douyuWrites'
import { HUYA_MESSAGE_LIMIT, useHuyaComposer } from './huyaComposerContext'
import { Icon } from './kit'
import { BrowserImportButton } from './login/BrowserLoginImport'
import { canAnimateElement, EASE_SPRING } from './motion'
import { isBilibiliSendRoom } from './platformChatSupport'
import { usePlatformComposer } from './platformComposerContext'
import type { SettingsSection, SettingsTarget } from './SettingsSheet'
import { deliveryText } from './useStudioComposer'

export const QUICK_DANMAKU_IDLE_MS = 3000

const EXPANDED_ESTIMATE_WIDTH = 396
const EXPANDED_ESTIMATE_HEIGHT = 48

export function quickDanmakuPlatformForRoom(room: string | null | undefined): QuickDanmakuPlatform | null {
  if (!room) return null
  if (/^[1-9][0-9]{0,11}$/.test(room)) return 'douyu'
  if (room.startsWith('huya:')) return 'huya'
  if (room.startsWith('douyin:')) return 'douyin'
  if (isBilibiliSendRoom(room)) return 'bilibili'
  return null
}

function readScreenBox(node: HTMLElement | null): ScreenBox | null {
  if (!node || !node.isConnected) return null
  const rect = node.getBoundingClientRect()
  if (rect.width <= 0 && rect.height <= 0) return null
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

const NOOP_SUBSCRIBE = () => () => {}

export function QuickDanmakuBar({
  open,
  focusToken,
  onOpenChange,
  onOpenSettings,
  onPointerHoverChange,
}: {
  open: boolean
  focusToken: number
  onOpenChange: (open: boolean) => void
  onOpenSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  onPointerHoverChange?: (hovering: boolean) => void
}): React.ReactNode {
  const { danmaku, settings } = useSessionSnapshot()
  const platform = quickDanmakuPlatformForRoom(danmaku.room)
  const writes = useDouyuWrites()
  const douyu = useComposer()
  const bilibili = usePlatformComposer()
  const huya = useHuyaComposer()
  const douyin = useDouyinComposer()
  const launch = useDanmakuLaunch()

  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLTextAreaElement | null>(null)
  const emoteControlRef = useRef<EmotePopoverControl | null>(null)
  const catchAnimRef = useRef<Animation | null>(null)
  const composingRef = useRef(false)
  const [composing, setComposing] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [sentSinceOpen, setSentSinceOpen] = useState(false)
  const [emoteOpen, setEmoteOpen] = useState(false)
  const [countdownSeq, setCountdownSeq] = useState(0)
  const subscribeRecovery = useCallback(
    (listener: () => void) => (launch ? launch.subscribeRecovery(listener) : NOOP_SUBSCRIBE()),
    [launch],
  )
  const storedRecovery = useSyncExternalStore(
    subscribeRecovery,
    () => (launch ? launch.getRecovery() : null),
  )
  const unrestoredFailure: UnrecoveredSendNotice | null = storedRecovery && storedRecovery.room === danmaku.room
    ? storedRecovery
    : null

  const openRef = useRef(open)
  openRef.current = open
  const platformRef = useRef(platform)
  platformRef.current = platform
  const roomRef = useRef(danmaku.room)
  roomRef.current = danmaku.room

  const activeDraft = platform === 'douyu'
    ? (writes ? douyu.draft : '')
    : platform === 'bilibili'
      ? (bilibili?.draft ?? '')
      : platform === 'huya'
        ? (huya?.draft ?? '')
        : platform === 'douyin'
          ? (douyin?.draft ?? '')
          : ''

  const activePending = platform === 'douyu'
    ? (writes && douyu.pending)
    : platform === 'bilibili'
      ? Boolean(bilibili?.pending)
      : platform === 'huya'
        ? Boolean(huya?.pending)
        : platform === 'douyin'
          ? Boolean(douyin?.pending)
          : false

  const activeReplyTarget = platform === 'bilibili' ? (bilibili?.replyTarget ?? null) : null

  const activeNoticeStatus = platform === 'douyu'
    ? (writes ? douyu.notice?.status ?? null : null)
    : platform === 'bilibili'
      ? (bilibili?.notice?.status ?? null)
      : platform === 'huya'
        ? (huya?.notice?.status ?? null)
        : platform === 'douyin'
          ? (douyin?.notice?.status ?? null)
          : null

  const hasBlockingFeedback = activeNoticeStatus === 'failed'
    || activeNoticeStatus === 'waiting-user'
    || unrestoredFailure !== null
    || (platform === 'douyu' && !writes)
    || (platform === 'douyu' && writes && !douyu.canEdit)
    || (platform === 'bilibili' && !bilibili?.canEdit)
    || (platform === 'huya' && !huya?.editable)
    || (platform === 'douyin' && !douyin?.editable)

  const collapseBar = useCallback((returnFocusToStage = false) => {
    emoteControlRef.current?.close()
    setEmoteOpen(false)
    setSentSinceOpen(false)
    onOpenChange(false)
    if (returnFocusToStage) {
      const active = document.activeElement
      if (active instanceof HTMLElement && rootRef.current?.contains(active)) {
        active.blur()
      }
    }
  }, [onOpenChange])

  // Reset transient per-open flags on close or room switch (never wipe a pending recovery banner on open!).
  useEffect(() => {
    setSentSinceOpen(false)
    setEmoteOpen(false)
    if (open) {
      onPointerHoverChange?.(false)
    } else {
      composingRef.current = false
      setComposing(false)
    }
  }, [open, danmaku.room, onPointerHoverChange])

  // Focus textarea when opened or when focusToken bumps (shortcut / reply / boomerang return).
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      const node = boxRef.current
      if (!node || node.disabled) return
      node.focus({ preventScroll: true })
      node.setSelectionRange(node.value.length, node.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [open, focusToken, platform])

  // Cancel any catch bounce animation on unmount.
  useEffect(() => () => { catchAnimRef.current?.cancel() }, [])

  const triggerCatchBounce = useCallback(() => {
    const target = panelRef.current ?? rootRef.current
    if (!target || !canAnimateElement(target)) return
    catchAnimRef.current?.cancel()
    catchAnimRef.current = target.animate(
      [
        { transform: 'translate3d(0, 0, 0) scale(1)' },
        { transform: 'translate3d(5px, 1px, 0) scale(0.985)', offset: 0.3 },
        { transform: 'translate3d(-3px, 0, 0) scale(1.012)', offset: 0.65 },
        { transform: 'translate3d(0, 0, 0) scale(1)' },
      ],
      { duration: 240, easing: EASE_SPRING },
    )
    const active = catchAnimRef.current
    const clear = (): void => { if (catchAnimRef.current === active) catchAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [])

  const restoreForPlatform = useCallback((
    targetPlatform: QuickDanmakuPlatform,
    text: string | null,
    replyTarget?: BilibiliReplyTarget | null,
  ): boolean => {
    if (!text) return true
    switch (targetPlatform) {
      case 'douyu': return douyu.restoreDraftIfEmpty(text)
      case 'bilibili': return bilibili?.restoreDraftIfEmpty(text, replyTarget) ?? false
      case 'huya': return huya?.restoreDraftIfEmpty(text) ?? false
      case 'douyin': return douyin?.restoreDraftIfEmpty(text) ?? false
    }
  }, [douyu, bilibili, huya, douyin])

  const estimateTargetBox = useCallback((): ScreenBox | null => {
    const liveInput = readScreenBox(boxRef.current)
    if (liveInput) return liveInput
    const rootBox = readScreenBox(rootRef.current)
    if (!rootBox) return null
    // When collapsed, estimate where the expanded textarea will land (flush right, same bottom).
    const right = rootBox.left + rootBox.width
    const left = Math.max(12, right - EXPANDED_ESTIMATE_WIDTH)
    return {
      left: left + 12,
      top: rootBox.top + Math.max(0, (rootBox.height - EXPANDED_ESTIMATE_HEIGHT) / 2),
      width: Math.max(120, right - left - 120),
      height: 34,
    }
  }, [])

  const latestCallbacksRef = useRef({
    onOpenChange,
    restoreForPlatform,
    triggerCatchBounce,
    estimateTargetBox,
  })
  latestCallbacksRef.current = {
    onOpenChange,
    restoreForPlatform,
    triggerCatchBounce,
    estimateTargetBox,
  }

  // Register boomerang landing & uncertain-outcome hooks with DanmakuLaunchController.
  useLayoutEffect(() => {
    if (!launch || !platform) return
    return launch.registerQuickBar({
      getTargetRect: () => latestCallbacksRef.current.estimateTargetBox(),
      prepareForReturn: (failure: LaunchFailureNotice) => {
        if (failure.room !== roomRef.current) return null
        if (!openRef.current) {
          latestCallbacksRef.current.onOpenChange(true)
        }
        setSentSinceOpen(false)
        return latestCallbacksRef.current.estimateTargetBox()
      },
      onBoomerangLanded: (failure: LaunchFailureNotice) => {
        if (failure.room !== roomRef.current) return
        setSentSinceOpen(false)
        if (!openRef.current) latestCallbacksRef.current.onOpenChange(true)
        latestCallbacksRef.current.triggerCatchBounce()
        if (failure.restoreText) {
          const restored = latestCallbacksRef.current.restoreForPlatform(
            failure.platform,
            failure.restoreText,
            failure.replyTarget,
          )
          if (!restored) {
            launch.setRecovery({
              launchId: failure.launchId,
              room: failure.room,
              platform: failure.platform,
              kind: 'failed',
              text: failure.restoreText,
              replyTarget: failure.replyTarget,
              reason: failure.reason,
            })
          } else {
            launch.clearRecovery()
            requestAnimationFrame(() => {
              const node = boxRef.current
              if (!node || node.disabled) return
              node.focus({ preventScroll: true })
              node.setSelectionRange(node.value.length, node.value.length)
            })
          }
        }
      },
      onUncertainOutcome: (notice: LaunchFailureNotice) => {
        if (notice.room !== roomRef.current) return
        setSentSinceOpen(false)
        if (!openRef.current) latestCallbacksRef.current.onOpenChange(true)
      },
    })
  }, [launch, platform])

  // Auto-collapse grace timer: ticks ONLY after a send, while empty, unpinned, idle, and error-free.
  // Explicitly ignores a stationary pointer left hovering on the Send button.
  const autoCollapseArmed = open
    && !pinned
    && sentSinceOpen
    && activeDraft.length === 0
    && !composing
    && !activePending
    && !emoteOpen
    && !activeReplyTarget
    && !hasBlockingFeedback

  useEffect(() => {
    if (!autoCollapseArmed) return
    const timer = window.setTimeout(() => {
      collapseBar(true)
    }, QUICK_DANMAKU_IDLE_MS)
    return () => window.clearTimeout(timer)
  }, [autoCollapseArmed, countdownSeq, collapseBar])

  // Outside click collapses immediately (except clicks inside top-layer popovers or hover danmaku menu).
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (rootRef.current?.contains(target)) return
      if (target.closest('.pop, [popover], .dm-menu')) return
      collapseBar(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, collapseBar])

  // Global Escape while expanded (never intercept Escape when a modal dialog/sheet is open above).
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"]')) return
      if (emoteControlRef.current?.isOpen()) {
        event.preventDefault()
        event.stopPropagation()
        emoteControlRef.current.close()
        return
      }
      if (platformRef.current === 'bilibili' && bilibili?.replyTarget) {
        event.preventDefault()
        event.stopPropagation()
        bilibili.clearReply()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      collapseBar(true)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, bilibili, collapseBar])

  if (!platform) return null

  const readOriginRect = (): ScreenBox | null => readScreenBox(boxRef.current) ?? readScreenBox(panelRef.current)

  const dispatchSend = (): void => {
    if (composingRef.current) return
    const originRect = readOriginRect()
    launch?.clearRecovery()
    if (platform === 'douyu') {
      if (!writes || douyu.blockedReason || douyu.draftProblem) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void douyu.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'bilibili') {
      if (!bilibili?.canSendDraft) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void bilibili.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'huya') {
      if (!huya || huya.blocked) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void huya.sendDraft({ originRect, clearOnDispatch: true })
      return
    }
    if (platform === 'douyin') {
      if (!douyin || douyin.blocked) return
      setSentSinceOpen(true)
      setCountdownSeq(seq => seq + 1)
      void douyin.sendDraft({ originRect, clearOnDispatch: true })
    }
  }

  const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') return // handled by capture listener above
    if (event.key !== 'Enter') return
    if (event.repeat) {
      event.preventDefault()
      return
    }
    if (event.shiftKey || composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    dispatchSend()
  }

  const handleInputChange = (value: string): void => {
    if (platform === 'douyu') douyu.setDraft(value)
    else if (platform === 'bilibili') bilibili?.setDraft(value)
    else if (platform === 'huya') huya?.setDraft(value)
    else if (platform === 'douyin') douyin?.setDraft(value)
  }

  const handleInputFocus = (): void => {
    if (platform === 'douyu') void douyu.refreshAccounts()
    else if (platform === 'bilibili') void bilibili?.refresh()
    else if (platform === 'huya') void huya?.refresh(false)
    else if (platform === 'douyin') void douyin?.refresh()
  }

  const insertBilibiliEmoteText = (emoteText: string): void => {
    if (!bilibili) return
    const node = boxRef.current
    const currentDraft = bilibili.draft
    const start = node?.selectionStart ?? currentDraft.length
    const end = node?.selectionEnd ?? currentDraft.length
    const next = `${currentDraft.slice(0, start)}${emoteText}${currentDraft.slice(end)}`
    bilibili.setDraft(next)
    const caret = start + emoteText.length
    requestAnimationFrame(() => {
      const target = boxRef.current
      if (!target) return
      target.focus({ preventScroll: true })
      target.setSelectionRange(caret, caret)
    })
  }

  const handleRefillFailed = (): void => {
    if (!unrestoredFailure) return
    const { text, replyTarget } = unrestoredFailure
    if (platform === 'douyu') douyu.setDraft(text)
    else if (platform === 'bilibili') {
      bilibili?.setDraft(text)
      if (replyTarget) bilibili?.startReply(replyTarget)
      else bilibili?.clearReply()
    } else if (platform === 'huya') huya?.setDraft(text)
    else if (platform === 'douyin') douyin?.setDraft(text)
    launch?.clearRecovery()
    requestAnimationFrame(() => {
      const node = boxRef.current
      if (!node || node.disabled) return
      node.focus({ preventScroll: true })
      node.setSelectionRange(node.value.length, node.value.length)
    })
  }

  const hasUnsentDraft = activeDraft.trim().length > 0 || activeReplyTarget !== null
  const tabTitle = shortcutTitle('快捷发弹幕', settings.shortcuts.quickDanmaku, settings.shortcutsEnabled)

  // Compute platform-specific input props, status & diagnostics cleanly.
  const douyuDelivery = platform === 'douyu' ? deliveryText(douyu.delivery) : null
  const editable = platform === 'douyu'
    ? (writes && douyu.canEdit)
    : platform === 'bilibili'
      ? Boolean(bilibili?.canEdit)
      : platform === 'huya'
        ? Boolean(huya?.editable)
        : Boolean(douyin?.editable)

  const sendDisabled = platform === 'douyu'
    ? (!writes || Boolean(douyu.blockedReason) || Boolean(douyu.draftProblem))
    : platform === 'bilibili'
      ? !bilibili?.canSendDraft
      : platform === 'huya'
        ? Boolean(!huya || huya.blocked)
        : Boolean(!douyin || douyin.blocked)

  const remaining = platform === 'douyu'
    ? douyu.remaining
    : platform === 'bilibili'
      ? (bilibili?.remaining ?? 0)
      : platform === 'huya'
        ? (huya?.remaining ?? 0)
        : (douyin?.remaining ?? 0)

  const placeholder = platform === 'bilibili' && bilibili?.replyTarget
    ? `回复 @${bilibili.replyTarget.username}`
    : editable
      ? '发条弹幕，回车直飞…'
      : '弹幕内容'

  const inputAriaLabel = platform === 'douyu'
    ? '快捷斗鱼弹幕内容'
    : platform === 'bilibili'
      ? '快捷哔哩哔哩弹幕内容'
      : platform === 'huya'
        ? '快捷虎牙弹幕内容'
        : '快捷抖音弹幕内容'

  const canSendBilibiliEmote = Boolean(bilibili && bilibili.canEdit && !bilibili.pending && bilibili.remaining === 0)
  const biliMissingCsrf = Boolean(
    bilibili?.account?.loggedIn === true
    && bilibili.account.canSend === false
    && (bilibili.account.missingCredentialFields?.includes('bili_jct')
      || bilibili.account.detail?.code === 'bilibili-csrf-missing'
      || bilibili.account.detail?.code === 'bilibili-credential-mismatch'),
  )
  const biliNeedsLogin = Boolean(
    bilibili?.account && !biliMissingCsrf && !bilibili.account.loggedIn
    && bilibili.account.loginState !== 'unavailable' && bilibili.account.loginState !== 'authenticating',
  )

  return (
    <div
      ref={rootRef}
      className="quick-say"
      data-open={open ? 'true' : 'false'}
      data-pinned={pinned ? 'true' : undefined}
    >
      {!open ? (
        <button
          type="button"
          className="quick-say-tab"
          aria-label="快捷发弹幕"
          aria-expanded={false}
          title={tabTitle}
          onPointerEnter={() => onPointerHoverChange?.(true)}
          onPointerLeave={() => onPointerHoverChange?.(false)}
          onClick={() => onOpenChange(true)}
        >
          <Icon name="send" />
          <span className="quick-say-tab-label">发弹幕</span>
          {hasUnsentDraft && <span className="quick-say-draft-dot" aria-hidden="true" />}
        </button>
      ) : (
        <div
          ref={panelRef}
          className="quick-say-panel"
          role="region"
          aria-label="快捷发弹幕"
          onKeyDown={event => {
            if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
              event.preventDefault()
            }
          }}
        >
          {autoCollapseArmed && (
            <span
              key={countdownSeq}
              className="quick-say-countdown"
              aria-hidden="true"
              style={{ '--quick-say-idle-ms': `${QUICK_DANMAKU_IDLE_MS}ms` } as React.CSSProperties}
            />
          )}

          {platform === 'douyu' && !writes ? (
            <div className="quick-say-gate">
              <span className="muted">斗鱼发弹幕默认关闭，需开启实验性写操作</span>
              <div className="quick-say-gate-actions">
                <button
                  type="button"
                  className="btn-solid small"
                  title="前往「设置 > 账号 > 斗鱼 > 实验性」"
                  onClick={() => {
                    remember('douyu:tab', 'experimental')
                    collapseBar(false)
                    onOpenSettings('accounts', 'douyu')
                  }}
                >
                  前往开启
                </button>
                <button
                  type="button"
                  className="icon-btn quick-say-tool"
                  aria-label="收起快捷发弹幕"
                  title="收起（Esc）"
                  onClick={() => collapseBar(true)}
                >
                  <Icon name="collapseRight" />
                </button>
              </div>
            </div>
          ) : (
            <form
              className={`quick-say-form${platform === 'bilibili' ? ' has-emote' : ''}`}
              onSubmit={event => {
                event.preventDefault()
                dispatchSend()
              }}
            >
              {platform === 'bilibili' && bilibili?.replyTarget && (
                <div className="say-reply quick-say-reply" role="status">
                  <span className="say-reply-label">回复 @{bilibili.replyTarget.username}</span>
                  <button type="button" className="link-btn" aria-label="取消回复" onClick={bilibili.clearReply}>取消</button>
                </div>
              )}

              <div className="quick-say-row">
                <textarea
                  ref={boxRef}
                  rows={1}
                  aria-label={inputAriaLabel}
                  value={activeDraft}
                  disabled={!editable}
                  spellCheck={false}
                  placeholder={placeholder}
                  onFocus={handleInputFocus}
                  onChange={event => handleInputChange(event.target.value)}
                  onCompositionStart={() => { composingRef.current = true; setComposing(true) }}
                  onCompositionEnd={() => { composingRef.current = false; setComposing(false) }}
                  onKeyDown={handleTextareaKeyDown}
                />

                {platform === 'bilibili' && bilibili?.room && (
                  <BilibiliEmotePicker
                    room={bilibili.room}
                    canEdit={bilibili.canEdit}
                    canSendEmote={canSendBilibiliEmote}
                    controlRef={emoteControlRef}
                    onOpenChange={setEmoteOpen}
                    onInsertText={insertBilibiliEmoteText}
                    onSendEmote={(unique, emote) => {
                      const originRect = readOriginRect()
                      setSentSinceOpen(true)
                      setCountdownSeq(seq => seq + 1)
                      void bilibili.sendEmote(unique, emote, { originRect })
                    }}
                  />
                )}

                <button
                  type="submit"
                  className="say-send quick-say-send"
                  disabled={sendDisabled}
                  title={remaining > 0 ? `冷却中（${remaining}s）` : '发送弹幕（Enter）'}
                  onMouseDown={event => event.preventDefault()}
                >
                  {remaining > 0 ? `${remaining}s` : '发送'}
                </button>

                <button
                  type="button"
                  className={`icon-btn quick-say-tool${pinned ? ' is-active' : ''}`}
                  aria-pressed={pinned}
                  aria-label={pinned ? '取消固定展开' : '固定展开'}
                  title={pinned ? '已固定展开（发完不自动收起），点击取消' : '固定展开（发完不自动收起）'}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => setPinned(current => !current)}
                >
                  <Icon name="pin" />
                </button>

                <button
                  type="button"
                  className="icon-btn quick-say-tool"
                  aria-label="收起快捷发弹幕"
                  title="收起（Esc）"
                  onClick={() => collapseBar(true)}
                >
                  <Icon name="collapseRight" />
                </button>
              </div>

              <div className="quick-say-meta">
                {platform === 'douyu' && <>
                  {douyu.needsRelogin ? <>
                    <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>
                      重新登录 {douyu.account?.label}
                    </button>
                    <BrowserImportButton platform="douyu" accountId={douyu.account?.id} className="link-btn" hideWhenUnavailable />
                  </> : douyu.account?.loggedIn ? (
                    <span>以 {douyu.account.label} 发送</span>
                  ) : <>
                    <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>
                      登录斗鱼
                    </button>
                    <BrowserImportButton platform="douyu" accountId={douyu.account?.id} className="link-btn" hideWhenUnavailable />
                  </>}
                  {douyu.affixes.enabled && douyu.draft.length > 0 && <span title="在弹幕设置中修改">含前后缀</span>}
                  {douyu.composedLength > douyu.lengthLimit * 0.8 && <span className="num">{douyu.composedLength}/{douyu.lengthLimit}</span>}
                </>}

                {platform === 'bilibili' && bilibili && <>
                  {bilibili.account?.loggedIn && (
                    <span>
                      {bilibili.account.canSend
                        ? `以 ${bilibili.account.nickname || '当前哔哩哔哩账号'} 发送`
                        : `当前哔哩哔哩账号：${bilibili.account.nickname || '已登录'}`}
                    </span>
                  )}
                  {biliMissingCsrf && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'bilibili')}>重新登录哔哩哔哩</button>
                    <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
                  </>}
                  {biliNeedsLogin && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'bilibili')}>
                      {bilibili.account?.loginState === 'expired' ? '重新登录哔哩哔哩' : '登录哔哩哔哩'}
                    </button>
                    <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
                  </>}
                  {bilibili.maxLength !== undefined
                    ? <span className="num">{bilibili.draftLength}/{bilibili.maxLength}</span>
                    : bilibili.draftLength > 0 && <span className="num">{bilibili.draftLength} 字</span>}
                </>}

                {platform === 'huya' && huya && <>
                  {huya.account?.loggedIn && (
                    <span>{huya.account.canSend ? `以 ${huya.account.nickname || '当前虎牙账号'} 发送` : `当前虎牙账号：${huya.account.nickname || '已验证'}`}</span>
                  )}
                  {huya.needsReloginCookie && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'huya')}>重新登录虎牙</button>
                    <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
                  </>}
                  {huya.account && !huya.needsReloginCookie && !huya.account.loggedIn && huya.account.loginState !== 'unavailable' && huya.account.loginState !== 'authenticating' && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'huya')}>
                      {huya.account.loginState === 'expired' ? '重新登录虎牙' : '登录虎牙'}
                    </button>
                    <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
                  </>}
                  <span className="num">{huya.normalizedLength}/{HUYA_MESSAGE_LIMIT}</span>
                </>}

                {platform === 'douyin' && douyin && <>
                  {douyin.account?.loggedIn && (
                    <span>{douyin.account.canSend ? `以 ${douyin.account.nickname || '当前抖音账号'} 发送` : `当前抖音账号：${douyin.account.nickname || '已验证'}`}</span>
                  )}
                  {douyin.signingUnavailable && <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>抖音账号设置</button>}
                  {douyin.needsSigningLogin && <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>重新登录抖音</button>}
                  {douyin.account && !douyin.signingUnavailable && !douyin.needsSigningLogin && !douyin.account.loggedIn && douyin.account.loginState !== 'unavailable' && douyin.account.loginState !== 'authenticating' && <>
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts', 'douyin')}>
                      {douyin.account.loginState === 'expired' ? '重新登录抖音' : '登录抖音'}
                    </button>
                    <BrowserImportButton platform="douyin" className="link-btn" hideWhenUnavailable />
                  </>}
                  <span className="num">{douyin.draft.length}/{DOUYIN_MESSAGE_LIMIT}</span>
                </>}

                {pinned && <span className="quick-say-pin-badge">已固定</span>}
              </div>

              {unrestoredFailure && (
                <p className="say-note is-warn" role="status">
                  <span>
                    {unrestoredFailure.kind === 'uncertain'
                      ? `未确认发送结果（原文：${unrestoredFailure.text}）`
                      : `上一条发送未完成：${unrestoredFailure.reason}`}
                  </span>
                  <button type="button" className="link-btn" onClick={handleRefillFailed}>
                    {activeDraft.length > 0 || activeReplyTarget !== null ? '覆盖重填' : '重填原文'}
                  </button>
                  <button type="button" className="link-btn" onClick={() => launch?.clearRecovery()}>忽略</button>
                </p>
              )}

              {platform === 'douyu' && <>
                {douyu.draft.length > 0 && douyu.draftProblem && (
                  <p className="say-note is-warn"><ErrorText error={douyu.draftErrorDetail ?? douyu.draftProblem} message={douyu.draftProblem} /></p>
                )}
                {douyu.needsRelogin && douyu.blockedReason && (
                  <p className="say-note is-warn" role="status"><ErrorText error={douyu.blockedDetail ?? douyu.blockedReason} message={douyu.blockedReason} /></p>
                )}
                {douyu.draft.length > 0 && !douyu.needsRelogin && !douyu.draftProblem && !douyu.notice && douyu.blockedReason && douyu.remaining === 0 && (
                  <p className="say-note is-warn" role="status">{douyu.blockedDetail ? <ErrorText error={douyu.blockedDetail} message={douyu.blockedReason} /> : douyu.blockedReason}</p>
                )}
                {douyu.notice && douyu.notice.status !== 'succeeded' && (
                  <p className="say-note" data-state={douyu.notice.status} role="status">
                    <ErrorText error={douyu.notice.detail ?? douyu.notice.message} message={douyu.notice.message} />
                  </p>
                )}
                {douyu.configurationError && (
                  <p className="say-note is-warn" role="alert"><ErrorText error={douyu.configurationDetail ?? douyu.configurationError} message={douyu.configurationError} /></p>
                )}
                {douyu.deliveryError && (
                  <p className="say-note is-warn" role="alert"><ErrorText error={douyu.deliveryErrorDetail ?? douyu.deliveryError} message={douyu.deliveryError} /></p>
                )}
                {douyuDelivery && douyu.delivery && (douyu.delivery.gateway === 'rejected' || douyu.delivery.gateway === 'unknown' || douyu.delivery.roomEcho === 'not-observed') && (
                  <p className="say-note is-warn">{douyuDelivery}<ErrorDetailsButton error={douyu.delivery} /></p>
                )}
              </>}

              {platform === 'bilibili' && bilibili && <>
                {bilibili.draftProblem && <p className="say-note is-warn">{bilibili.draftProblem}</p>}
                {!bilibili.canEdit && (
                  <p className="say-note">
                    {!bilibili.connected
                      ? '弹幕未连接'
                      : bilibili.account && bilibili.account.loginState !== 'authenticating'
                        ? <ErrorText error={bilibili.accountFailure ?? bilibili.account.message} message={bilibili.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {bilibili.notice && bilibili.notice.status !== 'accepted' && (
                  <p className="say-note" data-state={bilibili.notice.status} role="status">
                    <ErrorText error={bilibili.notice.detail ?? bilibili.notice.diagnostic ?? bilibili.notice.message} message={bilibili.notice.message} />
                  </p>
                )}
              </>}

              {platform === 'huya' && huya && <>
                {huya.invalid && <p className="say-note is-warn">请输入不超过 {HUYA_MESSAGE_LIMIT} 字的单行弹幕</p>}
                {!huya.editable && (
                  <p className="say-note">
                    {!huya.connected
                      ? '弹幕未连接'
                      : huya.account && huya.account.loginState !== 'authenticating'
                        ? <ErrorText error={huya.accountFailure ?? huya.account.message} message={huya.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {huya.notice && huya.notice.status !== 'accepted' && huya.notice.message && (
                  <p className="say-note" data-state={huya.notice.status} role="status">
                    <ErrorText error={huya.notice.detail ?? huya.notice.diagnostic ?? huya.notice.message} message={huya.notice.message} />
                  </p>
                )}
              </>}

              {platform === 'douyin' && douyin && <>
                {douyin.invalid && <p className="say-note is-warn">请输入不超过 {DOUYIN_MESSAGE_LIMIT} 字的单行弹幕</p>}
                {!douyin.editable && (
                  <p className="say-note">
                    {!douyin.connected
                      ? '弹幕未连接'
                      : douyin.account && douyin.account.loginState !== 'authenticating'
                        ? <ErrorText error={douyin.accountFailure ?? douyin.account.message} message={douyin.account.message} />
                        : '正在检查账号'}
                  </p>
                )}
                {douyin.notice && douyin.notice.status !== 'accepted' && (
                  <p className="say-note" data-state={douyin.notice.status} role="status">
                    <ErrorText error={douyin.notice.detail ?? douyin.notice.diagnostic ?? douyin.notice.message} message={douyin.notice.message} />
                  </p>
                )}
              </>}
            </form>
          )}
        </div>
      )}
    </div>
  )
}
