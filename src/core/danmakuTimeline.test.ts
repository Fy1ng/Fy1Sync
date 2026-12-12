import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DANMAKU_TIMELINE_CAPACITY,
  MAX_DANMAKU_TIMELINE_CAPACITY,
  DanmakuTimeline,
  LiveEdgeClock,
  danmakuTimelineCapacityForRetention,
  scheduleTimeFor,
  type DanmakuMessage,
} from './danmakuTimeline'
import {
  DanmakuLaneAllocator,
  PinnedSlotAllocator,
  estimateTextWidth,
  maxDanmakuLanes,
} from './danmakuLanes'
import { compileDanmakuFilter } from './danmakuFilter'

function message(id: string, scheduleTime: number): DanmakuMessage {
  return { id, text: id, user: 'u', color: '#fff', scheduleTime, receivedAt: 0 }
}

describe('DanmakuTimeline', () => {
  it('holds messages until playback reaches their schedule time', () => {
    const timeline = new DanmakuTimeline()
    timeline.push(message('a', 10))
    timeline.push(message('b', 12))

    expect(timeline.advance(9.9)).toEqual([])
    expect(timeline.advance(10).map((m) => m.id)).toEqual(['a'])
    expect(timeline.advance(11.5)).toEqual([])
    expect(timeline.advance(12).map((m) => m.id)).toEqual(['b'])
  })

  it('releases real gift and sender facts at the same delayed media time without rewriting them', () => {
    const timeline = new DanmakuTimeline()
    const gift: DanmakuMessage = Object.freeze({
      ...message('gift', 100), text: '粉丝荧光棒 x 2',
      sender: Object.freeze({ uid: '42', level: 28, nobleLevel: 3 }),
      gift: Object.freeze({ kind: 'prop', id: '268', count: 2 }),
    })
    timeline.push(gift)
    expect(timeline.advance(95)).toEqual([])
    expect(timeline.advance(100)).toEqual([gift])
    expect(gift.sender?.nobleLevel).toBe(3)
    expect(gift.gift).toEqual({ kind: 'prop', id: '268', count: 2 })
    expect(timeline.advance(101)).toEqual([])
  })

  it('keeps the queue ordered regardless of arrival order', () => {
    const timeline = new DanmakuTimeline({ maxLagSeconds: 60 })
    timeline.push(message('late', 30))
    timeline.push(message('early', 10))
    timeline.push(message('mid', 20))

    expect(timeline.advance(30).map((m) => m.id)).toEqual(['early', 'mid', 'late'])
  })

  it('releases in schedule order when pumped frame by frame', () => {
    const timeline = new DanmakuTimeline()
    timeline.push(message('late', 3))
    timeline.push(message('early', 1))
    timeline.push(message('mid', 2))

    const seen: string[] = []
    for (let t = 0; t <= 3; t += 1) {
      seen.push(...timeline.advance(t).map((m) => m.id))
    }
    expect(seen).toEqual(['early', 'mid', 'late'])
  })

  it('inherits the sync offset: a rewound commentary delays danmaku', () => {
    // Commentary live edge is at 100s; a message arrives now, so it belongs to
    // media time 100. The commentary has been rewound 5s to match a delayed
    // official picture, so it is playing 95.
    const timeline = new DanmakuTimeline()
    const scheduleTime = scheduleTimeFor({
      currentTime: 95,
      timebase: { kind: 'live', seekableEnd: 100 },
    })
    expect(scheduleTime).toBe(100)
    timeline.push(message('spoiler', scheduleTime))

    // Still nothing at the rewound playhead: no spoilers.
    expect(timeline.advance(95)).toEqual([])
    expect(timeline.advance(99.9)).toEqual([])
    // Shows up exactly when the picture catches up.
    expect(timeline.advance(100).map((m) => m.id)).toEqual(['spoiler'])
  })

  it('schedules against current time for VOD sources', () => {
    expect(scheduleTimeFor({ currentTime: 42, timebase: { kind: 'vod' } })).toBe(42)
  })

  it('expires messages left far behind a forward jump', () => {
    const timeline = new DanmakuTimeline({ maxLagSeconds: 5 })
    timeline.push(message('stale', 10))
    timeline.push(message('fresh', 28))

    expect(timeline.advance(30).map((m) => m.id)).toEqual(['fresh'])
    expect(timeline.stats().expired).toBe(1)
    expect(timeline.stats().released).toBe(1)
  })

  it('does not expire the queue after a backwards seek', () => {
    const timeline = new DanmakuTimeline({ maxLagSeconds: 5 })
    timeline.advance(100)
    timeline.push(message('pending', 100))
    timeline.handleSeek(95)

    expect(timeline.playhead).toBe(95)
    expect(timeline.advance(95)).toEqual([])
    expect(timeline.advance(100).map((m) => m.id)).toEqual(['pending'])
    expect(timeline.stats().expired).toBe(0)
  })

  it('preserves imminent playhead messages and thins distant tail entries past capacity', () => {
    const timeline = new DanmakuTimeline({ capacity: 3 })
    timeline.advance(0)
    for (let index = 0; index < 5; index += 1) {
      timeline.push(message(`m${index}`, index))
    }
    expect(timeline.stats().pending).toBe(3)
    expect(timeline.stats().overflowed).toBe(2)
    const released = timeline.advance(5).map((m) => m.id)
    expect(released).toHaveLength(3)
    expect(released[0]).toBe('m0')
  })

  it('uses a default capacity sized for busy delayed live streams', () => {
    expect(DEFAULT_DANMAKU_TIMELINE_CAPACITY).toBeGreaterThanOrEqual(10_000)
  })

  it('purges already-expired history before thinning upcoming messages on overflow', () => {
    const timeline = new DanmakuTimeline({ capacity: 3, maxLagSeconds: 5 })
    timeline.push(message('old-1', 80))
    timeline.push(message('old-2', 82))
    timeline.handleSeek(100)
    timeline.push(message('due-1', 101))
    timeline.push(message('due-2', 102))
    timeline.push(message('due-3', 103))

    expect(timeline.stats()).toMatchObject({ pending: 3, expired: 2, overflowed: 0 })
    expect(timeline.advance(104).map((m) => m.id)).toEqual(['due-1', 'due-2', 'due-3'])
  })

  it('prevents playhead starvation under sustained high-density delayed replay', () => {
    // 60 s delay × 5 msg/s = 300 messages in flight (>2.5x oversubscribed against capacity 120).
    const timeline = new DanmakuTimeline({ capacity: 120, maxLagSeconds: 8 })
    const releasedBySecond: number[] = []
    for (let second = 0; second < 100; second += 1) {
      for (let i = 0; i < 5; i += 1) {
        timeline.push(message(`s${second}-${i}`, second + 60 + i * 0.1))
      }
      const due = timeline.advance(second)
      if (second >= 61) releasedBySecond.push(due.length)
    }
    expect(timeline.stats().overflowed).toBeGreaterThan(100)
    expect(releasedBySecond.length).toBeGreaterThan(30)
    // Every single second after the 60 s delay window must still deliver messages.
    expect(releasedBySecond.every((count) => count > 0)).toBe(true)
  })

  it('prefers keeping gift messages over ordinary chat when thinning the tail', () => {
    const timeline = new DanmakuTimeline({ capacity: 4 })
    timeline.advance(0)
    timeline.push(message('imminent', 1))
    timeline.push({ ...message('gift', 20), system: true, gift: { kind: 'prop', id: '268', count: 1 } })
    for (let index = 0; index < 8; index += 1) {
      timeline.push(message(`chat-${index}`, 21 + index))
    }
    const released = [
      ...timeline.advance(1),
      ...timeline.advance(20),
      ...timeline.advance(28),
    ].map((m) => m.id)
    expect(released).toContain('imminent')
    expect(released).toContain('gift')
  })

  it('reset clears counters and queue', () => {
    const timeline = new DanmakuTimeline()
    timeline.push(message('a', 1))
    timeline.advance(1)
    timeline.reset()
    expect(timeline.stats()).toEqual({ pending: 0, released: 0, expired: 0, overflowed: 0 })
    expect(timeline.playhead).toBe(0)
  })
})

describe('LiveEdgeClock', () => {
  it('carries the edge forward between segment readings instead of stepping', () => {
    const clock = new LiveEdgeClock()
    // seekableEnd reads 100 for four seconds, then jumps to 104.
    const times = [0, 1000, 2000, 3000].map((ms) => clock.estimate(100, ms))
    expect(times).toEqual([100, 101, 102, 103])
    expect(clock.estimate(104, 4000)).toBe(104)
    expect(clock.estimate(104, 4500)).toBe(104.5)
  })

  it('never goes backwards on a short segment, but restarts on a new stream', () => {
    const clock = new LiveEdgeClock()
    clock.estimate(100, 0)
    expect(clock.estimate(100, 3000)).toBe(103)
    // The next segment was only two seconds long.
    expect(clock.estimate(102, 3100)).toBe(103)
    // A reload starts the playlist over near zero.
    expect(clock.estimate(6, 4000)).toBe(6)
  })

  it('stops carrying the edge when readings stop', () => {
    const clock = new LiveEdgeClock()
    clock.estimate(100, 0)
    expect(clock.estimate(100, 60_000)).toBe(115)
  })

  it('spreads live messages arriving within one segment across distinct schedule times', () => {
    const clock = new LiveEdgeClock()
    const live = { currentTime: 90, timebase: { kind: 'live' as const, seekableEnd: 100 } }
    const scheduled = [0, 400, 800, 1200].map((ms) => scheduleTimeFor(live, { clock, nowMs: ms }))
    expect(new Set(scheduled).size).toBe(4)
  })
})

describe('compileDanmakuFilter', () => {
  it('passes ordinary messages', () => {
    const filter = compileDanmakuFilter()
    expect(filter.reject({ text: '这波好强', user: '路人' })).toBeNull()
  })

  it('blocks by regex, case-insensitively', () => {
    const filter = compileDanmakuFilter({
      blockedPatterns: ['广告|加群'],
      blockedUsers: [],
      maxLength: 0,
    })
    expect(filter.reject({ text: '快来加群', user: 'a' })).toBe('pattern')
    expect(filter.reject({ text: 'AD', user: 'a' })).toBeNull()
  })

  it('blocks by username regardless of case and padding', () => {
    const filter = compileDanmakuFilter({
      blockedPatterns: [],
      blockedUsers: [' SpamBot '],
      maxLength: 0,
    })
    expect(filter.reject({ text: 'hi', user: 'spambot' })).toBe('user')
    expect(filter.reject({ text: 'hi', user: 'someone' })).toBeNull()
  })

  it('reports invalid patterns instead of throwing, and ignores them', () => {
    const filter = compileDanmakuFilter({
      blockedPatterns: ['(unclosed', '好'],
      blockedUsers: [],
      maxLength: 0,
    })
    expect(filter.invalidPatterns).toHaveLength(1)
    expect(filter.invalidPatterns[0]?.source).toBe('(unclosed')
    expect(filter.reject({ text: '好球', user: 'a' })).toBe('pattern')
  })

  it('applies the length limit and drops blank text', () => {
    const filter = compileDanmakuFilter({ blockedPatterns: [], blockedUsers: [], maxLength: 4 })
    expect(filter.reject({ text: '12345', user: 'a' })).toBe('length')
    expect(filter.reject({ text: '1234', user: 'a' })).toBeNull()
    expect(filter.reject({ text: '   ', user: 'a' })).toBe('empty')
  })
})

describe('DanmakuLaneAllocator', () => {
  const layout = { laneHeight: 30, areaHeight: 300, width: 1000, speed: 200 }

  it('derives lane count from the usable area', () => {
    expect(new DanmakuLaneAllocator(layout).laneCount).toBe(10)
    expect(new DanmakuLaneAllocator({ ...layout, areaHeight: 95 }).laneCount).toBe(3)
  })

  it('fills lanes top-down and reuses a lane once the tail cleared', () => {
    const allocator = new DanmakuLaneAllocator({ ...layout, areaHeight: 60 })
    const first = allocator.allocateScroll(0, 200)
    const second = allocator.allocateScroll(0, 200)
    expect(first?.lane).toBe(0)
    expect(second?.lane).toBe(1)
    expect(first?.top).toBe(0)
    expect(second?.top).toBe(30)
    // travel = width + messageWidth = 1200px at 200px/s
    expect(first?.durationSeconds).toBeCloseTo(6, 5)

    // Lanes busy until 200/200 = 1s.
    expect(allocator.allocateScroll(0.5, 200)).toBeNull()
    expect(allocator.allocateScroll(1, 200)?.lane).toBe(0)
  })

  it('counts free lanes and stretches or delays the waits on busy ones', () => {
    const allocator = new DanmakuLaneAllocator({ ...layout, areaHeight: 60 })
    allocator.allocateScroll(0, 200) // lane 0 busy until 1s
    expect(allocator.freeLanes(0)).toBe(1)
    // Twice as fast: the remaining second halves.
    allocator.rescale(0, 0.5)
    expect(allocator.allocateScroll(0.49, 10)?.lane).toBe(1)
    expect(allocator.allocateScroll(0.5, 10)?.lane).toBe(0)
    allocator.reset()
    allocator.allocateScroll(0, 200)
    allocator.delay(0.5)
    allocator.extend(0, 0.25)
    expect(allocator.freeLanes(1.7)).toBe(1)
    expect(allocator.freeLanes(1.75)).toBe(2)
  })

  it('recomputes lanes when the layout changes', () => {
    const allocator = new DanmakuLaneAllocator(layout)
    allocator.setLayout({ ...layout, areaHeight: 60 })
    expect(allocator.laneCount).toBe(2)
  })

  it('caps lane count with maxLanes while respecting full-stage capacity', () => {
    expect(maxDanmakuLanes(1080, 34)).toBe(31)
    expect(maxDanmakuLanes(0, 34)).toBe(1)
    expect(new DanmakuLaneAllocator({ ...layout, maxLanes: 3 }).laneCount).toBe(3)
    expect(new DanmakuLaneAllocator({ ...layout, maxLanes: 0 }).laneCount).toBe(10)
    expect(new DanmakuLaneAllocator({ ...layout, areaHeight: 95, maxLanes: 8 }).laneCount).toBe(3)
    const allocator = new DanmakuLaneAllocator(layout)
    allocator.setLayout({ ...layout, maxLanes: 2 })
    expect(allocator.laneCount).toBe(2)
    expect(allocator.allocateScroll(0, 200)?.lane).toBe(0)
    expect(allocator.allocateScroll(0, 200)?.lane).toBe(1)
    expect(allocator.allocateScroll(0, 200)).toBeNull()
  })
})

describe('PinnedSlotAllocator', () => {
  it('hands out slots and frees them after the dwell time', () => {
    const allocator = new PinnedSlotAllocator(2)
    expect(allocator.allocate(0, 4)).toBe(0)
    expect(allocator.allocate(0, 4)).toBe(1)
    expect(allocator.allocate(1, 4)).toBeNull()
    expect(allocator.allocate(4, 4)).toBe(0)
  })
})

describe('estimateTextWidth', () => {
  it('treats CJK as full width and latin as narrower', () => {
    expect(estimateTextWidth('四个汉字', 20)).toBe(80)
    expect(estimateTextWidth('abcd', 20)).toBe(44)
  })
})

describe('dynamic DanmakuTimeline capacity scaling', () => {
  it('scales capacity proportionally with retention and caps at MAX_DANMAKU_TIMELINE_CAPACITY', () => {
    expect(danmakuTimelineCapacityForRetention(30)).toBe(DEFAULT_DANMAKU_TIMELINE_CAPACITY)
    expect(danmakuTimelineCapacityForRetention(180)).toBe(12_000)
    expect(danmakuTimelineCapacityForRetention(300)).toBe(20_000)
    expect(danmakuTimelineCapacityForRetention(600)).toBe(MAX_DANMAKU_TIMELINE_CAPACITY)
    expect(danmakuTimelineCapacityForRetention(1200)).toBe(MAX_DANMAKU_TIMELINE_CAPACITY)
  })

  it('trims excess queued messages when shrinking capacity and accepts more when expanding', () => {
    const timeline = new DanmakuTimeline({ capacity: 10, maxLagSeconds: 60 })
    for (let i = 1; i <= 8; i++) timeline.push(message(`m${i}`, i))
    expect(timeline.stats().pending).toBe(8)

    timeline.setCapacity(3)
    expect(timeline.stats().pending).toBe(3)
    expect(timeline.stats().overflowed).toBe(5)

    timeline.setCapacity(6)
    for (let i = 9; i <= 11; i++) timeline.push(message(`m${i}`, i))
    expect(timeline.stats().pending).toBe(6)
    const released = timeline.advance(20).map(m => m.id)
    expect(released).toHaveLength(6)
    expect(released[0]).toBe('m1')
    expect(released.slice(-3)).toEqual(['m9', 'm10', 'm11'])
  })
})
