import { describe, expect, it, vi } from 'vitest'
import type {
  PluginDanmakuSessionEmitter,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import {
  CONNECT_TIMEOUT_MS,
  DouyuDanmakuSessionManager,
  DouyuPluginDanmakuClient,
  INBOUND_TIMEOUT_MS,
  KEEPALIVE_INTERVAL_MS,
  MAX_GIFT_MESSAGES_PER_SECOND,
  RECONNECT_BASE_MS,
} from './danmakuClient'
import {
  colorForIndex,
  decodeFrames,
  encodeFrame,
  escapeStt,
  parseDouyuRankList,
  parseDouyuRoomSignal,
  parseStt,
  serializeStt,
  SERVER_MESSAGE_TYPE,
  toChatMessage,
  toGiftMessage,
  unescapeStt,
} from './danmakuProtocol'

function createFakeSocketHandle() {
  const sent: Array<string | Uint8Array> = []
  const openListeners = new Set<() => void>()
  const messageListeners = new Set<(data: string | Uint8Array) => void>()
  const closeListeners = new Set<(ev: { code: number; reason: string; wasClean: boolean }) => void>()
  const errorListeners = new Set<(msg: string) => void>()
  let closed = false

  const handle: PluginNetSocketHandle = {
    socketId: `sock-${Math.random().toString(36).slice(2, 8)}`,
    send(data) { sent.push(data) },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      for (const fn of [...closeListeners]) fn({ code, reason, wasClean: true })
    },
    onOpen(fn) { openListeners.add(fn); return () => { openListeners.delete(fn) } },
    onMessage(fn) { messageListeners.add(fn); return () => { messageListeners.delete(fn) } },
    onClose(fn) { closeListeners.add(fn); return () => { closeListeners.delete(fn) } },
    onError(fn) { errorListeners.add(fn); return () => { errorListeners.delete(fn) } },
  }

  return {
    handle,
    sent,
    isClosed: () => closed,
    triggerOpen: () => { for (const fn of [...openListeners]) fn() },
    pushServerStt: (fields: Record<string, string | number>) => {
      const frame = encodeFrame(serializeStt(fields), SERVER_MESSAGE_TYPE)
      for (const fn of [...messageListeners]) fn(new Uint8Array(frame))
    },
    pushRaw: (buf: Uint8Array) => {
      for (const fn of [...messageListeners]) fn(buf)
    },
    triggerClose: (code = 1006, reason = 'drop') => {
      closed = true
      for (const fn of [...closeListeners]) fn({ code, reason, wasClean: false })
    },
  }
}

describe('Douyu STT protocol encode/decode & parsers', () => {
  it('round-trips escaped STT payloads and coalesced/fragmented binary frames', () => {
    const raw = serializeStt({ type: 'chatmsg', txt: 'hello @ / world', nn: 'User@1/2' })
    expect(escapeStt('a@b/c')).toBe('a@Ab@Sc')
    expect(unescapeStt('a@Ab@Sc')).toBe('a@b/c')
    expect(parseStt(raw)).toEqual({ type: 'chatmsg', txt: 'hello @ / world', nn: 'User@1/2' })

    const f1 = encodeFrame(serializeStt({ type: 'loginres', userid: '0' }), SERVER_MESSAGE_TYPE)
    const f2 = encodeFrame(raw, SERVER_MESSAGE_TYPE)
    const combined = Buffer.concat([f1, f2])
    const split = Math.floor(f1.byteLength + 6)

    const part1 = decodeFrames(combined.subarray(0, split))
    expect(part1.invalid).toBeUndefined()
    expect(part1.payloads).toHaveLength(1)
    expect(parseStt(part1.payloads[0]!).type).toBe('loginres')

    const part2 = decodeFrames(Buffer.concat([part1.rest, combined.subarray(split)]))
    expect(part2.invalid).toBeUndefined()
    expect(part2.payloads).toHaveLength(1)
    expect(parseStt(part2.payloads[0]!).txt).toBe('hello @ / world')
    expect(part2.rest.byteLength).toBe(0)

    // Corrupted mismatched length header triggers invalid=true.
    const corrupt = Buffer.from(f1)
    corrupt.writeUInt32LE(999, 4)
    expect(decodeFrames(corrupt).invalid).toBe(true)
  })

  it('converts chatmsg, dgb gifts/props, badges, colors, and room signals', () => {
    expect(colorForIndex(0)).toBe('#ffffff')
    expect(colorForIndex(6)).toBe('#ff69b4')
    expect(colorForIndex(99)).toBe('#ffffff')

    const chat = toChatMessage(
      { type: 'chatmsg', cid: 'c1', txt: '666', nn: '张三', col: '2', level: '35', uid: '123456', nl: '3', brid: '6979222', bnn: '机器粉', bl: '18', dms: '500' },
      '6979222',
      10_000,
    )
    expect(chat).toEqual({
      id: 'c1',
      text: '666',
      username: '张三',
      color: 2,
      level: 35,
      receivedAt: 10_000,
      room: '6979222',
      system: false,
      platform: 'douyu',
      dms: 500,
      sender: {
        uid: '123456',
        level: 35,
        nobleLevel: 3,
        fansBadge: { room: '6979222', name: '机器粉', level: 18 },
      },
    })

    const gift = toGiftMessage({ type: 'dgb', rid: '6979222', gpf: '0', gfid: '824', gfcnt: '5', nn: '粉丝A', uid: '99' }, '6979222', 20_000)
    expect(gift).toMatchObject({
      text: '粉丝荧光棒 x 5',
      username: '粉丝A',
      system: true,
      platform: 'douyu',
      gift: { kind: 'gift', id: '824', count: 5 },
    })

    const prop = toGiftMessage({ type: 'dgb', rid: '6979222', gpf: '1', pid: '268', nn: '粉丝B' }, '6979222', 20_001)
    expect(prop).toMatchObject({ text: '粉丝荧光棒 x 1', gift: { kind: 'prop', id: '268', count: 1 } })
    expect(toGiftMessage({ type: 'dgb', rid: '111111', gpf: '0', gfid: '824' }, '6979222', 20_002)).toBeNull()

    expect(parseDouyuRoomSignal({ type: 'rss', rid: '6979222', ss: '1', ivl: '0' }, '6979222', 30_000)).toEqual({
      platform: 'douyu',
      kind: 'live',
      room: '6979222',
      receivedAt: 30_000,
      live: true,
      replay: false,
    })
    expect(parseDouyuRoomSignal({ type: 'oni', rid: '6979222', vn: '42' }, '6979222', 30_001)).toEqual({
      platform: 'douyu',
      kind: 'nobles',
      room: '6979222',
      receivedAt: 30_001,
      count: 42,
    })

    const encodedRow = escapeStt(serializeStt({ uid: '101', nickname: '榜一大哥', gold: '50000' }))
    expect(parseDouyuRankList(`${encodedRow}/`)).toEqual([
      { uid: '101', nickname: '榜一大哥', gold: 50000, contribution: 500 },
    ])
  })
})

describe('DouyuPluginDanmakuClient session lifecycle', () => {
  it('completes loginreq+joingroup+mrkl handshake, streams chat/gifts/signals, rate-limits gifts, reconnects, and tears down cleanly', async () => {
    const openedReqs: PluginNetSocketRequest[] = []
    const sockets: Array<ReturnType<typeof createFakeSocketHandle>> = []
    const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = []
    let nextTimerId = 1
    let clock = 100_000

    const manager = new DouyuDanmakuSessionManager({
      openSocket: async (req) => {
        openedReqs.push(req)
        const s = createFakeSocketHandle()
        sockets.push(s)
        return s.handle
      },
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { id: nextTimerId++, fn, ms, cleared: false }
        timers.push(entry)
        return entry
      },
      clearTimer: (handle) => {
        const entry = handle as { cleared?: boolean }
        if (entry) entry.cleared = true
      },
    })

    const messages: Array<Record<string, unknown>> = []
    const observed: Array<Record<string, unknown>> = []
    const signals: Array<Record<string, unknown>> = []
    const states: Array<{ state: string; detail?: string }> = []
    const emit: PluginDanmakuSessionEmitter = {
      message: m => messages.push(m),
      observedMessage: m => observed.push(m),
      signal: s => signals.push(s),
      state: (state, detail) => states.push({ state, detail }),
    }

    manager.openSession({ sessionId: 's1', platform: 'douyu', room: '6979222' }, emit)
    await Promise.resolve()
    expect(openedReqs[0]).toEqual({ url: 'wss://danmuproxy.douyu.com:8506/', platform: 'douyu' })
    expect(states[0]).toEqual({ state: 'connecting', detail: undefined })

    const sock1 = sockets[0]!
    sock1.triggerOpen()
    expect(sock1.sent).toHaveLength(2)
    const sentPayloads = sock1.sent.map(buf => parseStt(decodeFrames(Buffer.from(buf as Uint8Array)).payloads[0]!))
    expect(sentPayloads[0]).toEqual({ type: 'loginreq', roomid: '6979222' })
    expect(sentPayloads[1]).toEqual({ type: 'joingroup', rid: '6979222', gid: '-9999' })

    // Server replies loginres -> connected!
    sock1.pushServerStt({ type: 'loginres', userid: '0' })
    expect(states.at(-1)?.state).toBe('connected')

    // Fire keepalive timer (40s) -> sends mrkl!
    const keepaliveTimer = timers.find(t => !t.cleared && t.ms === KEEPALIVE_INTERVAL_MS)
    expect(keepaliveTimer).toBeDefined()
    clock += KEEPALIVE_INTERVAL_MS
    keepaliveTimer!.fn()
    const mrkl = parseStt(decodeFrames(Buffer.from(sock1.sent.at(-1) as Uint8Array)).payloads[0]!)
    expect(mrkl.type).toBe('mrkl')

    // Receive chat, rss live signal, and 15 gifts in 1 second (only 12 forwarded to message, all 15 to observedMessage).
    sock1.pushServerStt({ type: 'chatmsg', cid: 'm1', txt: '加油', nn: '观众1', col: '1', level: '10' })
    sock1.pushServerStt({ type: 'rss', rid: '6979222', ss: '1', ivl: '0' })
    for (let i = 0; i < MAX_GIFT_MESSAGES_PER_SECOND + 3; i++) {
      sock1.pushServerStt({ type: 'dgb', rid: '6979222', gpf: '0', gfid: '824', gfcnt: '1', nn: `U${i}` })
    }
    expect(messages).toHaveLength(1 + MAX_GIFT_MESSAGES_PER_SECOND)
    expect(observed).toHaveLength(1 + MAX_GIFT_MESSAGES_PER_SECOND + 3)
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ kind: 'live', live: true, replay: false })
    expect(manager.querySession('s1', 'stats')).toMatchObject({ room: '6979222', state: 'connected', receivedCount: 16 })

    // Unexpected close schedules exponential backoff reconnect.
    sock1.triggerClose(1006, 'network-drop')
    expect(states.at(-1)).toMatchObject({ state: 'reconnecting', detail: 'network-drop' })
    const reconnectTimer = timers.find(t => !t.cleared && t.ms === RECONNECT_BASE_MS)
    expect(reconnectTimer).toBeDefined()
    reconnectTimer!.fn()
    await Promise.resolve()
    expect(sockets).toHaveLength(2)

    // Close session tears down socket and clears all active timers.
    manager.closeSession('s1')
    expect(sockets[1]!.isClosed()).toBe(true)
    expect(states.at(-1)?.state).toBe('closed')
    expect(manager.activeSessionCount()).toBe(0)
    expect(timers.every(t => t.cleared || t === keepaliveTimer || t === reconnectTimer)).toBe(true)
  })

  it('closes late-resolving socket immediately when closeSession is called mid-open', async () => {
    let resolveOpen!: (h: PluginNetSocketHandle) => void
    const lateSocket = createFakeSocketHandle()
    const manager = new DouyuDanmakuSessionManager({
      openSocket: () => new Promise<PluginNetSocketHandle>((resolve) => { resolveOpen = resolve }),
    })
    const emit: PluginDanmakuSessionEmitter = {
      message: vi.fn(),
      observedMessage: vi.fn(),
      signal: vi.fn(),
      state: vi.fn(),
    }

    manager.openSession({ sessionId: 's-cancel', platform: 'douyu', room: '6979222' }, emit)
    manager.closeSession('s-cancel')
    resolveOpen(lateSocket.handle)
    await Promise.resolve()
    await Promise.resolve()

    expect(lateSocket.isClosed()).toBe(true)
    expect(lateSocket.sent).toHaveLength(0)
  })
})

describe('DouyuPluginDanmakuClient watchdog, liveness, and protocol refusals', () => {
  function createFakeTimers() {
    let clock = 100_000
    let nextId = 1
    const entries = new Map<number, { fn: () => void; at: number; delay: number }>()
    return {
      now: () => clock,
      get size() { return entries.size },
      setTimer: (fn: () => void, ms: number) => {
        const id = nextId++
        entries.set(id, { fn, at: clock + ms, delay: ms })
        return id
      },
      clearTimer: (handle: unknown) => {
        entries.delete(handle as number)
      },
      delays: () => [...entries.values()].map(e => e.delay),
      callbacks: () => [...entries.values()].map(e => e.fn),
      advance: (ms: number) => {
        const target = clock + ms
        for (;;) {
          let earliestId: number | null = null
          let earliestAt = target + 1
          for (const [id, entry] of entries) {
            if (entry.at <= target && entry.at < earliestAt) {
              earliestAt = entry.at
              earliestId = id
            }
          }
          if (earliestId === null) break
          const item = entries.get(earliestId)!
          entries.delete(earliestId)
          clock = item.at
          item.fn()
        }
        clock = target
      },
    }
  }

  function setupWatchdogHarness(room = '6979222') {
    const timers = createFakeTimers()
    const sockets: Array<ReturnType<typeof createFakeSocketHandle>> = []
    const messages: Array<Record<string, unknown>> = []
    const states: Array<[string, string | undefined]> = []
    const client = new DouyuPluginDanmakuClient(
      room,
      {
        message: m => messages.push(m),
        observedMessage: () => {},
        signal: () => {},
        state: (state, detail) => states.push([state, detail]),
      },
      {
        openSocket: async () => {
          const sock = createFakeSocketHandle()
          sockets.push(sock)
          return sock.handle
        },
        now: timers.now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      },
    )
    return {
      client,
      timers,
      sockets,
      messages,
      states,
      get socket() { return sockets.at(-1)! },
    }
  }

  it('keeps a quiet room alive with the normal mrkl and keeplive replies', async () => {
    const harness = setupWatchdogHarness()
    harness.client.connect()
    await Promise.resolve()
    harness.socket.triggerOpen()
    harness.socket.pushServerStt({ type: 'loginres', userid: '0' })

    for (let index = 0; index < 6; index++) {
      harness.timers.advance(KEEPALIVE_INTERVAL_MS)
      harness.socket.pushServerStt(index % 2 ? { type: 'keeplive', tick: '123' } : { type: 'mrkl' })
      expect(harness.client.state).toBe('connected')
    }
    expect(harness.messages).toEqual([])
    expect(harness.sockets).toHaveLength(1)
    expect(harness.socket.sent).toHaveLength(8)

    harness.client.close()
    expect(harness.timers.size).toBe(0)
  })

  it('reconnects a half-open socket after two unanswered heartbeat periods', async () => {
    const harness = setupWatchdogHarness()
    harness.client.connect()
    await Promise.resolve()
    harness.socket.triggerOpen()
    harness.socket.pushServerStt({ type: 'loginres', userid: '0' })

    const inactive = harness.socket
    harness.timers.advance(INBOUND_TIMEOUT_MS - 1)
    expect(harness.client.state).toBe('connected')
    expect(inactive.sent).toHaveLength(4)

    harness.timers.advance(1)
    expect(inactive.isClosed()).toBe(true)
    expect(harness.client.state).toBe('reconnecting')
    expect(harness.states.at(-1)?.[1]).toContain('长时间')
    expect(harness.timers.delays()).toEqual([RECONNECT_BASE_MS])
    harness.client.close()
  })

  it('refreshes liveness on actual chat but not unknown or wrong-room frames', async () => {
    const harness = setupWatchdogHarness('6979222')
    harness.client.connect()
    await Promise.resolve()
    harness.socket.triggerOpen()
    harness.socket.pushServerStt({ type: 'loginres', userid: '0' })

    harness.timers.advance(80_000)
    harness.socket.pushServerStt({ type: 'chatmsg', txt: 'still here' })
    harness.timers.advance(80_000)
    harness.socket.pushServerStt({ type: 'unknown', value: 'x' })
    harness.socket.pushServerStt({ type: 'chatmsg', rid: '123', txt: 'other room' })
    expect(harness.client.state).toBe('connected')
    expect(harness.messages).toHaveLength(1)

    harness.timers.advance(10_000)
    expect(harness.client.state).toBe('reconnecting')
    harness.client.close()
  })

  it.each([
    { type: 'error', code: '59' },
    { type: 'loginres', code: '1' },
  ])('reconnects an explicit protocol refusal: %o', async (payload) => {
    const harness = setupWatchdogHarness()
    harness.client.connect()
    await Promise.resolve()
    harness.socket.triggerOpen()
    harness.socket.pushServerStt(payload)

    expect(harness.client.state).toBe('reconnecting')
    expect(harness.messages).toEqual([])
    expect(harness.timers.delays()).toEqual([RECONNECT_BASE_MS])
    harness.client.close()
  })

  it('ignores a cancelled watchdog on the same socket and after replacement', async () => {
    const harness = setupWatchdogHarness()
    harness.client.connect()
    const initialWatchdog = harness.timers.callbacks()[0]!
    await Promise.resolve()
    harness.socket.triggerOpen()
    harness.socket.pushServerStt({ type: 'loginres', userid: '0' })

    initialWatchdog()
    expect(harness.client.state).toBe('connected')

    const oldCallbacks = harness.timers.callbacks()
    harness.socket.triggerClose(1006, 'drop')
    harness.timers.advance(RECONNECT_BASE_MS)
    await Promise.resolve()

    for (const callback of oldCallbacks) callback()
    expect(harness.client.state).toBe('connecting')
    expect(harness.sockets).toHaveLength(2)
    expect(harness.timers.delays()).toEqual([CONNECT_TIMEOUT_MS])
    harness.client.close()
  })
})
