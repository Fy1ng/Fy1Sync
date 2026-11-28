/**
 * 开播提醒: one card per favourite that has just started streaming, in the top right corner of the window.
 * It is drawn in the browser's top layer, so neither the chat drawer nor any panel or sheet covers it.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PlatformId } from '../../core/types'
import { Icon } from '../kit'
import {
  dismissSavedRoomLiveNotice, holdSavedRoomLiveNotice, SAVED_ROOM_LIVE_NOTICE_MS, savedRoomLiveNoticeSpent,
  useSavedRoomLiveNotices, type SavedRoomLiveNotice,
} from '../savedRooms'
import { PLATFORM_LABEL } from '../sources'

/** Chromium has native popovers; jsdom (the unit tests) does not, and gets a plain fixed box. */
const NATIVE_POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype

/** jsdom knows neither showModal nor :modal; there an open dialog stands in for a modal one. */
const MODAL_SELECTOR = (() => { try { return typeof CSS !== 'undefined' && CSS.supports('selector(:modal)') } catch { return false } })()

function topModal(): HTMLElement | null {
  const open = [...document.querySelectorAll<HTMLElement>('dialog[open]')]
  return (MODAL_SELECTOR ? open.filter(node => node.matches(':modal')) : open).at(-1) ?? null
}

function isHovered(node: HTMLElement | null): boolean {
  if (!node || !NATIVE_POPOVER) return false
  try { return node.matches(':hover') } catch { return false }
}

/**
 * The open modal sheet, if any. Everything outside a modal dialog is inert, so while one is open the cards
 * have to live inside it to be hovered and closed.
 */
function useModalHost(active: boolean): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!active) { setHost(null); return }
    const read = (): void => setHost(topModal())
    read()
    const observer = new MutationObserver(read)
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
    return () => observer.disconnect()
  }, [active])
  return host
}

export function LiveNotices(): React.ReactNode {
  const notices = useSavedRoomLiveNotices()
  const shown = notices.length > 0
  const host = useModalHost(shown)
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !NATIVE_POPOVER) return
    // The top layer stacks in opening order: open last to be above whatever is there, and again after anything else opens.
    const raise = (): void => {
      if (node.matches(':popover-open')) node.hidePopover()
      node.showPopover()
      for (const card of node.querySelectorAll<HTMLElement>('.live-notice[data-held="true"]')) {
        const key = card.dataset.noticeKey
        if (key && !isHovered(card)) holdSavedRoomLiveNotice(key, false)
      }
    }
    raise()
    const onToggle = (event: Event): void => {
      if (event.target !== node && (event as ToggleEvent).newState === 'open') raise()
    }
    document.addEventListener('toggle', onToggle, true)
    return () => document.removeEventListener('toggle', onToggle, true)
  }, [shown, host])
  if (!shown) return null
  const list = (
    <div ref={ref} className="live-notices" popover={NATIVE_POPOVER ? 'manual' : undefined} role="region" aria-label="开播提醒">
      {notices.map(notice => <LiveNoticeCard key={notice.key} notice={notice} />)}
    </div>
  )
  return host ? createPortal(list, host) : list
}

function LiveNoticeCard({ notice }: { notice: SavedRoomLiveNotice }): React.ReactNode {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const held = notice.since === null
  // Moving across a modal <dialog> portal unmounts the old card without firing pointerleave.
  // Release on unmount and only re-hold if the pointer is genuinely resting over the new node.
  useLayoutEffect(() => {
    if (isHovered(cardRef.current)) holdSavedRoomLiveNotice(notice.key, true)
    return () => holdSavedRoomLiveNotice(notice.key, false)
  }, [notice.key])
  useEffect(() => {
    if (!held) return
    const releaseIfOutside = (event: PointerEvent): void => {
      const card = cardRef.current
      if (!card) return
      const rect = card.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        holdSavedRoomLiveNotice(notice.key, false)
      }
    }
    const release = (): void => holdSavedRoomLiveNotice(notice.key, false)
    document.addEventListener('pointermove', releaseIfOutside, true)
    window.addEventListener('blur', release)
    return () => {
      document.removeEventListener('pointermove', releaseIfOutside, true)
      window.removeEventListener('blur', release)
    }
  }, [held, notice.key])
  useEffect(() => {
    if (held) return
    const timer = setTimeout(() => dismissSavedRoomLiveNotice(notice.key), SAVED_ROOM_LIVE_NOTICE_MS - savedRoomLiveNoticeSpent(notice))
    return () => clearTimeout(timer)
  }, [held, notice])
  const platform = PLATFORM_LABEL[notice.platform as PlatformId] ?? '其他平台'
  return (
    <div ref={cardRef} className="live-notice" role="status" aria-label={`${notice.name}（${platform}）已开播`}
      data-held={held} data-notice-key={notice.key}
      onPointerEnter={() => holdSavedRoomLiveNotice(notice.key, true)} onPointerLeave={() => holdSavedRoomLiveNotice(notice.key, false)}>
      {notice.avatarUrl
        ? <img className="live-notice-avatar" src={notice.avatarUrl} alt="" draggable={false} onError={event => { event.currentTarget.style.visibility = 'hidden' }} />
        : <span className="live-notice-avatar is-placeholder" aria-hidden="true">{notice.name.slice(0, 1)}</span>}
      <span className="live-notice-copy">
        <span className="live-notice-name">{notice.name}<small>{platform}</small></span>
        <span className="live-notice-what"><b>已开播</b>{notice.title && <span>{notice.title}</span>}</span>
      </span>
      <button type="button" className="icon-btn small" aria-label={`关闭 ${notice.name} 的开播提醒`} title="关闭" onClick={() => dismissSavedRoomLiveNotice(notice.key)}>
        <Icon name="close" />
      </button>
      {/* Remounted whenever the countdown stops or resumes, so the bar always starts from the time already spent. */}
      <span key={notice.since ?? 'held'} className="live-notice-time" aria-hidden="true"
        style={{ animationDuration: `${SAVED_ROOM_LIVE_NOTICE_MS}ms`, animationDelay: `-${savedRoomLiveNoticeSpent(notice)}ms` }} />
    </div>
  )
}
