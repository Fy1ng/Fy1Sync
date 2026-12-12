/**
 * This room's danmaku over the PiP picture.
 *
 * The same rule as the main player: a message is parked on a timeline keyed by the video's
 * media time and released only when playback reaches it, so it appears with the picture it
 * was written against. The window owns its own processor (duplicates, suspected bots),
 * configured from the shared display preferences.
 *
 * Deliberately lighter than the main stage: no hover menu, no gift notices, text only.
 * Motion, measuring and lanes are the main stage's `ScrollingLayer`.
 */

import { useEffect, useRef, useState } from 'react'
import { displayError } from '../../core/errorDetails'
import { apiClient } from '../../app/apiClient'
import { AREA_FRACTION, type LaneLayout } from '../../core/danmakuLanes'
import { DanmakuProcessor, danmakuLaneHeight, type DanmakuPreferences } from '../../core/danmakuProcessing'
import { DanmakuTimeline, LiveEdgeClock, scheduleTimeFor, type DanmakuMessage } from '../../core/danmakuTimeline'
import { readTimebase } from '../../media/timebase'
import { colorForIndex } from '../../../server/danmaku/douyuProtocol'
import { ScrollingLayer, type LayerEntry } from '../danmakuLayer'
import { bilibiliColor, bilibiliId, copyBilibiliMetadata } from '../../core/bilibiliMetadata'
import { createBilibiliSuperChatState, updateBilibiliSuperChats } from '../../core/bilibiliSuperChats'
import { huyaChatColorHex, readHuyaChatMetadata } from '../../core/huyaChat'
import { BilibiliSuperChatFeed, fillBilibiliMessage } from '../BilibiliMessage'
import type { ChatMessage } from '../../../server/danmaku/types'

const FONT_SIZE = 15
/** Seconds a message takes to cross the window, whatever its width. */
const CROSS_SECONDS = 7

interface Shown { groupId: string | null; text: string }

export function PipDanmaku({ video, room, preferences, drawing, resetKey, onProblem }: {
  video: HTMLVideoElement | null
  /** Only this room is subscribed; null subscribes nothing. */
  room: string | null
  preferences: DanmakuPreferences
  /** False in low power: nothing is drawn and nothing is parked. */
  drawing: boolean
  /** Changes on each reload of the picture; the parked queue belongs to the old one. */
  resetKey: number
  onProblem: (problem: unknown) => void
}): React.ReactNode {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [superChats, setSuperChats] = useState(() => createBilibiliSuperChatState(''))
  const timeline = useRef(new DanmakuTimeline())
  const clock = useRef(new LiveEdgeClock())
  const processor = useRef(new DanmakuProcessor())
  const layer = useRef<ScrollingLayer<Shown> | null>(null)
  const size = useRef({ width: 0, height: 0 })
  const sequence = useRef(0)
  const pausedClock = useRef<{ media: number; wall: number } | null>(null)
  const wakeLoopRef = useRef<(() => void) | null>(null)
  const gap = useRef(preferences.verticalGapPx)
  gap.current = preferences.verticalGapPx
  const drawingRef = useRef(drawing)
  drawingRef.current = drawing
  const problemRef = useRef(onProblem)
  problemRef.current = onProblem

  const layout = (): LaneLayout => {
    const { width, height } = size.current
    const laneHeight = danmakuLaneHeight(FONT_SIZE, gap.current)
    return { laneHeight, areaHeight: Math.max(laneHeight, height * AREA_FRACTION.half), width, speed: Math.max(60, width / CROSS_SECONDS) }
  }

  const flush = (): void => { layer.current?.clear() }
  const resetQueue = (): void => {
    timeline.current.clear()
    clock.current.reset()
    processor.current.reset()
    pausedClock.current = null
    setSuperChats(createBilibiliSuperChatState(room ?? ''))
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const measure = (): void => {
      size.current = { width: host.clientWidth, height: host.clientHeight }
      layer.current?.setLayout(layout(), performance.now())
    }
    measure()
    layer.current ??= new ScrollingLayer(host, layout())
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => { layer.current?.setLayout(layout(), performance.now()) }, [preferences.verticalGapPx])
  // A new configuration resets the processor's duplicate groups by design.
  useEffect(() => { processor.current.configure(preferences) }, [preferences])
  useEffect(() => { resetQueue(); flush() }, [resetKey])
  useEffect(() => { if (!drawing) { resetQueue(); flush() } }, [drawing])

  // The subscription: one room, released on change and on unmount.
  useEffect(() => {
    problemRef.current(null)
    setSuperChats(createBilibiliSuperChatState(room ?? ''))
    if (!room || !video) return
    resetQueue()
    flush()
    let off: () => void = () => {}
    try {
      off = apiClient.subscribeDanmaku(room, ({ event, data }) => {
        if (event === 'danmaku') ingest(data)
        else if (event === 'room-signal' && room.startsWith('bilibili:') && data && typeof data === 'object') {
          const signal = data as { platform?: unknown; room?: unknown; kind?: unknown; ids?: unknown }
          if (signal.platform === 'bilibili' && signal.room === room && signal.kind === 'super-chat-delete' && Array.isArray(signal.ids)) {
            const ids = signal.ids.slice(0, 512).flatMap(id => bilibiliId(id) ?? [])
            setSuperChats(current => updateBilibiliSuperChats(current, {
              platform: 'bilibili', room: room as `bilibili:${string}`, kind: 'super-chat-delete', ids, receivedAt: Date.now(),
            }, Date.now()))
          }
        }
        else if (event === 'state' && data && typeof data === 'object') {
          const value = data as { state?: unknown; detail?: unknown }
          if (value.state === 'connected') problemRef.current(null)
          else if (value.state === 'closed') problemRef.current(displayError(data, typeof value.detail === 'string' ? value.detail : '弹幕连接已断开'))
        } else if (event === 'error') problemRef.current(displayError(data, '弹幕连接中断，正在重试'))
      })
    } catch (caught) {
      problemRef.current(displayError(caught, '弹幕连接失败'))
    }
    function ingest(data: unknown): void {
      if (!drawingRef.current || !video || !data || typeof data !== 'object') return
      const payload = data as Partial<ChatMessage>
      // Gift and system notices are the main stage's business; this overlay is chat only.
      if (typeof payload.text !== 'string' || !payload.text.trim() || payload.system === true || payload.gift !== undefined || payload.huyaGift !== undefined
        || payload.bilibiliGift || payload.douyin?.gift || (payload.room !== undefined && payload.room !== room)) return
      const timebase = readTimebase(video)
      const scheduleTime = timebase
        ? scheduleTimeFor({ currentTime: video.currentTime, timebase }, { clock: clock.current, nowMs: Date.now() })
        : video.currentTime
      const bilibili = payload.platform === 'bilibili' ? copyBilibiliMetadata(payload) : {}
      const huyaColor = payload.platform === 'huya' ? huyaChatColorHex(readHuyaChatMetadata(payload.huyaChat)?.bulletColor) : undefined
      timeline.current.push({
        id: `p${++sequence.current}`,
        text: payload.platform === 'douyin' ? payload.douyin?.emoji?.fallback || payload.text : payload.text,
        user: typeof payload.username === 'string' ? payload.username : '',
        color: payload.platform === 'bilibili' ? bilibiliColor(payload.color) : huyaColor ?? colorForIndex(typeof payload.color === 'number' ? payload.color : 0),
        ...(payload.platform ? { platform: payload.platform } : {}),
        ...bilibili,
        ...(typeof payload.dms === 'number' && Number.isFinite(payload.dms) ? { dms: payload.dms } : {}),
        scheduleTime,
        receivedAt: Number.isSafeInteger(payload.receivedAt) ? payload.receivedAt! : Date.now(),
      })
      wakeLoopRef.current?.()
    }
    return () => {
      off()
      resetQueue()
      flush()
    }
  }, [room, video])

  useEffect(() => {
    if (!drawing || !video || !room || typeof requestAnimationFrame === 'undefined') return
    const activeVideo = video
    const activeRoom = room
    const onSeeking = (): void => { if (activeVideo.currentTime < timeline.current.playhead) timeline.current.handleSeek(activeVideo.currentTime) }
    activeVideo.addEventListener('seeking', onSeeking)

    const entryFor = (message: DanmakuMessage, groupId: string | null): LayerEntry<Shown> => ({
      data: { groupId, text: message.text }, text: message.text, fontSize: FONT_SIZE,
      build: () => {
        const node = document.createElement('span')
        node.className = 'pip-dm'
        if (message.platform === 'bilibili') fillBilibiliMessage(node, message.text, message)
        else node.textContent = message.text
        if (message.color) node.style.color = message.color
        return node
      },
    })

    let stopped = false
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const scheduleNext = (): void => {
      if (stopped || frame || timer !== null) return
      timer = setTimeout(() => {
        timer = null
        if (!stopped && !frame) frame = requestAnimationFrame(tick)
      }, 16)
    }
    const wakeImmediate = (): void => {
      if (stopped || frame) return
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      frame = requestAnimationFrame(tick)
    }
    function tick(nowMs: number): void {
      frame = 0
      if (stopped) return
      // A paused picture does not hold chat back; the duplicate window keeps time on the wall clock.
      let mediaTime = activeVideo.currentTime
      if (activeVideo.paused) {
        pausedClock.current ??= { media: mediaTime, wall: Date.now() }
        mediaTime = pausedClock.current.media + (Date.now() - pausedClock.current.wall) / 1000
      } else pausedClock.current = null
      const released = activeVideo.paused ? timeline.current.releaseAll() : timeline.current.advance(mediaTime)
      const fresh: LayerEntry<Shown>[] = []
      for (const message of released) {
        if (message.superChat && activeRoom.startsWith('bilibili:')) {
          setSuperChats(current => updateBilibiliSuperChats(current, {
            ...copyBilibiliMetadata(message), id: message.id, text: message.text, username: message.user,
            platform: 'bilibili', room: activeRoom as `bilibili:${string}`, color: 0, level: 0, system: false, receivedAt: message.receivedAt,
          }, Date.now()))
          continue
        }
        const result = processor.current.process({ text: message.text, room: activeRoom, platform: message.platform, ...(message.dms !== undefined ? { dms: message.dms } : {}) }, mediaTime)
        if (result.kind === 'hide') continue
        if (result.kind === 'merge') {
          for (const item of layer.current?.items ?? []) {
            if (item.data.groupId !== result.groupId) continue
            item.node.textContent = `${item.data.text} ×${result.count}`
            layer.current?.refit(item)
          }
          continue
        }
        fresh.push(entryFor(message, result.groupId))
      }
      layer.current?.spawn(fresh, nowMs)
      layer.current?.sweep(nowMs)
      scheduleNext()
    }
    wakeLoopRef.current = wakeImmediate
    frame = requestAnimationFrame(tick)
    return () => {
      stopped = true
      wakeLoopRef.current = null
      if (timer !== null) clearTimeout(timer)
      if (frame) cancelAnimationFrame(frame)
      activeVideo.removeEventListener('seeking', onSeeking)
    }
  }, [drawing, video, room])

  useEffect(() => () => flush(), [])

  return <>
    <div className="pip-danmaku" ref={hostRef} aria-hidden="true" />
    {drawing && room?.startsWith('bilibili:') && <BilibiliSuperChatFeed room={room} state={superChats} />}
  </>
}
