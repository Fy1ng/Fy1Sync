import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveNotices } from './LiveNotices'
import { resetSavedRooms, SAVED_ROOM_LIVE_NOTICE_MS } from '../savedRooms'
import type { FeatureEvent } from '../../../electron/featureContracts'

const NOW = Date.parse('2026-11-24T00:00:00Z')
let listeners: Set<(event: FeatureEvent) => void>
const live = (patch: Record<string, unknown> = {}): void => {
  const event = { topic: 'saved-room-live', data: { id: 'one', platform: 'douyu', name: '测试主播', title: '今晚的比赛', avatarUrl: '/room-image/avatar.jpg',
    url: 'https://www.douyu.com/100', at: NOW, ...patch } } as FeatureEvent
  act(() => { for (const listener of listeners) listener(event) })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetSavedRooms()
  listeners = new Set()
  vi.stubGlobal('streamSyncer', { invoke: vi.fn(), subscribeFeatures: (listener: (event: FeatureEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) } })
})
afterEach(() => { cleanup(); resetSavedRooms(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('LiveNotices', () => {
  it('shows nothing until a favourite goes live, then its avatar, name, platform and title', () => {
    const { container } = render(<LiveNotices />)
    expect(container).toBeEmptyDOMElement()
    act(() => { for (const listener of listeners) listener({ topic: 'saved-rooms', data: { rooms: [] } } as FeatureEvent) })
    expect(container).toBeEmptyDOMElement()
    live()
    const card = screen.getByRole('status', { name: '测试主播（斗鱼）已开播' })
    expect(card).toHaveTextContent('测试主播')
    expect(card).toHaveTextContent('斗鱼')
    expect(card).toHaveTextContent('已开播')
    expect(card).toHaveTextContent('今晚的比赛')
    expect(card.querySelector('img.live-notice-avatar')).toHaveAttribute('src', '/room-image/avatar.jpg')
    expect(screen.getByRole('region', { name: '开播提醒' })).toContainElement(card)
  })

  it('falls back to an initial when the room has no avatar', () => {
    render(<LiveNotices />)
    live({ avatarUrl: null })
    expect(screen.getByRole('status').querySelector('.live-notice-avatar.is-placeholder')).toHaveTextContent('测')
  })

  it('leaves after eight seconds', () => {
    render(<LiveNotices />)
    live()
    act(() => { vi.advanceTimersByTime(SAVED_ROOM_LIVE_NOTICE_MS - 1) })
    expect(screen.getByRole('status')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('status')).toBeNull()
    expect(SAVED_ROOM_LIVE_NOTICE_MS).toBe(8000)
  })

  it('stops the countdown while the pointer is on the card and carries on from the same place', () => {
    render(<LiveNotices />)
    live()
    act(() => { vi.advanceTimersByTime(3000) })
    const card = screen.getByRole('status')
    fireEvent.pointerEnter(card)
    expect(card).toHaveAttribute('data-held', 'true')
    expect(card.querySelector<HTMLElement>('.live-notice-time')!.style.animationDelay).toBe('-3000ms')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(screen.getByRole('status')).toBeInTheDocument()
    fireEvent.pointerLeave(screen.getByRole('status'))
    expect(screen.getByRole('status')).toHaveAttribute('data-held', 'false')
    act(() => { vi.advanceTimersByTime(4999) })
    expect(screen.getByRole('status')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('closes from its button', () => {
    render(<LiveNotices />)
    live()
    fireEvent.click(screen.getByRole('button', { name: '关闭 测试主播 的开播提醒' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps one card per room and stacks different rooms', () => {
    render(<LiveNotices />)
    live()
    live({ title: '第二次开播' })
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('第二次开播')
    live({ id: 'two', name: '另一位主播', platform: 'bilibili' })
    expect(screen.getAllByRole('status').map(card => card.getAttribute('aria-label'))).toEqual(['测试主播（斗鱼）已开播', '另一位主播（哔哩哔哩）已开播'])
  })

  it('moves into an open sheet, where the page outside is inert, and releases a held notice across portal moves', async () => {
    render(<LiveNotices />)
    live()
    act(() => { vi.advanceTimersByTime(3000) })
    fireEvent.pointerEnter(screen.getByRole('status'))
    expect(screen.getByRole('status')).toHaveAttribute('data-held', 'true')
    const sheet = document.createElement('dialog')
    sheet.setAttribute('open', '')
    try {
      await act(async () => { document.body.append(sheet) })
      const moved = screen.getByRole('status')
      expect(sheet).toContainElement(moved)
      expect(moved).toHaveAttribute('data-held', 'false')
      act(() => { vi.advanceTimersByTime(5000) })
      expect(screen.queryByRole('status')).toBeNull()
    } finally { sheet.remove() }
  })

  it('ignores malformed events and releases the subscription with the last reader', () => {
    const view = render(<LiveNotices />)
    live({ name: undefined })
    expect(screen.queryByRole('status')).toBeNull()
    expect(listeners.size).toBe(1)
    view.unmount()
    expect(listeners.size).toBe(0)
  })

  it('holds countdown independently for pointer hover and keyboard focus', () => {
    render(<LiveNotices />)
    live()
    act(() => { vi.advanceTimersByTime(3000) })
    const card = screen.getByRole('status')
    const close = screen.getByRole('button', { name: '关闭 测试主播 的开播提醒' })
    fireEvent.pointerEnter(card)
    fireEvent.focus(close)
    expect(card).toHaveAttribute('data-held', 'true')
    fireEvent.pointerLeave(card)
    expect(card).toHaveAttribute('data-held', 'true')
    act(() => { vi.advanceTimersByTime(20_000) })
    expect(screen.getByRole('status')).toBeInTheDocument()
    fireEvent.blur(close, { relatedTarget: document.body })
    expect(screen.getByRole('status')).toHaveAttribute('data-held', 'false')
    act(() => { vi.advanceTimersByTime(4999) })
    expect(screen.getByRole('status')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('syncs manual dismissals across windows and ignores a late IPC live event for an already-dismissed start', () => {
    const channels: Array<{ name: string; onmessage: ((ev: MessageEvent) => void) | null; postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []
    class FakeBroadcastChannel {
      name: string
      onmessage: ((ev: MessageEvent) => void) | null = null
      postMessage = vi.fn((data: unknown) => {
        for (const peer of channels) {
          if (peer !== this && peer.name === this.name) peer.onmessage?.({ data } as MessageEvent)
        }
      })
      close = vi.fn(() => {
        const index = channels.indexOf(this)
        if (index !== -1) channels.splice(index, 1)
      })
      constructor(name: string) {
        this.name = name
        channels.push(this)
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)

    render(<LiveNotices />)
    const sibling = new FakeBroadcastChannel('fy1sync:saved-room-live-dismiss')
    // Dismiss broadcast arrives BEFORE the live IPC event for the same { id, at }.
    act(() => { sibling.postMessage({ id: 'one', at: NOW }) })
    live({ id: 'one', at: NOW })
    expect(screen.queryByRole('status')).toBeNull()

    // A genuinely newer live start (different `at`) still shows, and dismissing it broadcasts to sibling.
    live({ id: 'one', at: NOW + 1000 })
    expect(screen.getByRole('status')).toBeInTheDocument()
    const siblingSpy = vi.fn()
    sibling.onmessage = siblingSpy
    fireEvent.click(screen.getByRole('button', { name: '关闭 测试主播 的开播提醒' }))
    expect(screen.queryByRole('status')).toBeNull()
    expect(siblingSpy).toHaveBeenCalledWith({ data: { id: 'one', at: NOW + 1000 } })
    sibling.close()
  })
})
