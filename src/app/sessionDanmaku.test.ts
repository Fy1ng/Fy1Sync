
/** IPC subscription tests keep filtering, media-time scheduling and profiles real. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MediaEngine } from '../media/mediaEngine'
import { primeMediaElement } from '../test/setup'
import type { MediaDescriptor } from '../core/types'
import { CHAT_HISTORY_LIMIT, Session } from './session'
import { apiClient } from './apiClient'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { DanmakuEvent } from './apiClient'
import { type SettingsStorage } from './settings'
import { parseStt, toChatMessage } from '../../server/danmaku/douyuProtocol'
import { parseBilibiliRoomEvent } from '../../server/danmaku/bilibiliEvents'
import { bilibiliReplay, bilibiliReplayRoom } from '../../server/danmaku/bilibiliReplayFixture'

/** The only fake boundary is the typed preload, including its cancellation handle. */
class StubDanmakuSubscription {
  static instances: StubDanmakuSubscription[] = []
  closed = false

  constructor(readonly room: string, private readonly listener: (event: DanmakuEvent) => void) {
    StubDanmakuSubscription.instances.push(this)
  }

  close(): void { this.closed = true }

  emit(event: string, data: unknown): void {
    // Deliberately allow late delivery: ApiClient must discard queued events on close.
    this.listener({ event, data })
  }
}

function preload(): StreamSyncerBridge {
  return {
    invoke: vi.fn(async () => ({ ok: true, value: { presets: [] } })) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: (room, listener) => {
      const subscription = new StubDanmakuSubscription(room, listener)
      return () => subscription.close()
    },
  }
}

function memoryStorage(): SettingsStorage {
  const entries = new Map<string, string>()
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
  }
}

function descriptor(): MediaDescriptor {
  return {
    kind: 'progressive',
    url: 'https://example.test/commentary.mp4',
    input: 'https://example.test/commentary.mp4',
    label: '解说直播',
    loop: false,
    viaProxy: false,
  }
}

async function readySource(session: Session, role: 'official' | 'commentary', source: Partial<MediaDescriptor>): Promise<void> {
  await session.loadSource(role, { ...descriptor(), ...source })
  primeMediaElement(session.engine.element(role))
  await Promise.resolve()
}

const sessions: Session[] = []

async function makeSession(options: { commentaryTime?: number; load?: boolean } = {}): Promise<{
  session: Session
  engine: MediaEngine
}> {
  const engine = new MediaEngine()
  const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null })
  sessions.push(session)
  if (options.load !== false) {
    await session.loadSource('commentary', descriptor())
    primeMediaElement(engine.element('commentary'), {
      duration: 600,
      currentTime: options.commentaryTime ?? 100,
    })
    // Playing, as the scheduling tests assume: a paused commentary releases chat at once.
    setPaused(engine.element('commentary'), false)
  }
  return { session, engine }
}

function setPaused(element: HTMLMediaElement, paused: boolean): void {
  Object.defineProperty(element, 'paused', { configurable: true, value: paused })
  element.dispatchEvent(new Event(paused ? 'pause' : 'play'))
}

beforeEach(() => {
  StubDanmakuSubscription.instances = []
  vi.stubGlobal('streamSyncer', preload())
})

afterEach(() => {
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.unstubAllGlobals()
})

describe('Session danmaku transport', () => {
  it('keeps Bilibili metadata and rejects a replayed SC after a same-room removal', async () => {
    const { session, engine } = await makeSession()
    const room = `bilibili:${bilibiliReplayRoom}`
    const now = Date.now()
    session.connectDanmaku(room)
    setPaused(engine.element('commentary'), true)
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('state', { state: 'connected', room })
    const inline = parseBilibiliRoomEvent(bilibiliReplay.inline, bilibiliReplayRoom, now)
    source.emit('danmaku', inline)
    expect(session.drainDanmaku()).toMatchObject([{ room, platform: 'bilibili', text: '你好[笑]', emotes: [{ text: '[笑]' }] }])

    const superChat = parseBilibiliRoomEvent({ ...bilibiliReplay.superChat, data: { ...bilibiliReplay.superChat.data,
      start_time: Math.floor(now / 1000), end_time: Math.floor(now / 1000) + 90,
    } }, bilibiliReplayRoom, now)
    source.emit('danmaku', superChat)
    session.drainDanmaku()
    expect(session.flush().danmaku.bilibiliSuperChats?.active).toHaveLength(1)
    source.emit('room-signal', parseBilibiliRoomEvent(bilibiliReplay.deleteSuperChat, bilibiliReplayRoom, now))
    source.emit('danmaku', superChat)
    session.drainDanmaku()
    expect(session.flush().danmaku.bilibiliSuperChats?.active).toHaveLength(0)
  })

  it('retains canonical room and arrival time across media delay, while rejecting another room', async () => {
    const { session, engine } = await makeSession()
    session.connectDanmaku('100')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('state', { state: 'connected', room: '200' })
    source.emit('danmaku', { platform: 'douyu', room: '100', text: 'wrong room', receivedAt: 10 })
    source.emit('danmaku', { platform: 'douyu', room: '200', text: '本房弹幕', receivedAt: 11 })

    setPaused(engine.element('commentary'), true)
    expect(session.drainDanmaku()).toMatchObject([{ text: '本房弹幕', room: '200', receivedAt: 11 }])
  })

  it('delays Douyin chat with commentary and rejects cross-platform or wrong-room events', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    session.configureDanmakuProcessing({ filterSuspectedBots: true })
    session.connectDanmaku('douyin:100')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('state', { state: 'connected', room: 'douyin:100' })
    source.emit('state', { state: 'connected', room: 'douyin:200' })
    expect(session.flush().danmaku.room).toBe('douyin:100')
    source.emit('danmaku', { platform: 'douyu', room: '100', text: 'wrong platform' })
    source.emit('danmaku', { platform: 'huya', room: 'huya:100', text: 'wrong platform' })
    source.emit('danmaku', { platform: 'douyin', room: 'douyin:200', text: 'wrong room' })
    source.emit('danmaku', { platform: 'douyin', room: 'douyin:100', text: '抖音加油', username: '观众', sender: { uid: '42' }, dms: 10 })
    engine.element('commentary').currentTime = 95
    expect(session.drainDanmaku()).toEqual([])
    engine.element('commentary').currentTime = 100
    const messages = session.drainDanmaku()
    expect(messages).toEqual([expect.objectContaining({ text: '抖音加油', platform: 'douyin', scheduleTime: 100 })])
    expect(messages[0]).not.toHaveProperty('sender')
    expect(messages[0]).not.toHaveProperty('dms')
    session.connectDanmaku('288016')
    source.emit('danmaku', { platform: 'douyin', room: 'douyin:100', text: 'stale message' })
    expect(session.drainDanmaku()).toEqual([])
  })
  it('normalizes a Huya alias through state without turning the room into a Douyu room', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('huya:kpl')
    const source = StubDanmakuSubscription.instances[0]!
    expect(source.room).toBe('huya:kpl')
    source.emit('state', { state: 'connected', room: 'huya:660000' })
    expect(session.flush().danmaku).toMatchObject({ room: 'huya:660000', connected: true })
    source.emit('state', { state: 'connected', room: '288016' })
    expect(session.flush().danmaku.room).toBe('huya:660000')
    source.emit('danmaku', { platform: 'douyu', text: 'wrong platform', username: '观众' })
    expect(session.drainDanmaku()).toEqual([])
    source.emit('state', { state: 'connected', room: 'huya:1234567890123456' })
    expect(session.flush().danmaku.room).toBe('huya:1234567890123456')
  })

  it('schedules Huya chat against commentary media time and ignores Douyu sender metadata and scores', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    session.configureDanmakuProcessing({ filterSuspectedBots: true })
    session.connectDanmaku('huya:660000')
    StubDanmakuSubscription.instances[0]!.emit('danmaku', { platform: 'huya', text: '虎牙加油', username: '观众',
      sender: { uid: '42', level: 12 }, dms: 12 })
    engine.element('commentary').currentTime = 95
    expect(session.drainDanmaku()).toEqual([])
    engine.element('commentary').currentTime = 100
    const [message] = session.drainDanmaku()
    expect(message).toMatchObject({ text: '虎牙加油', user: '观众', platform: 'huya', scheduleTime: 100 })
    expect(message).not.toHaveProperty('sender')
    expect(message).not.toHaveProperty('dms')
    expect(session.chatHistory()).toEqual([message])
  })

  it('hides Huya gifts by default and uses the existing visibility and blocked-user settings', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('huya:660000')
    const source = StubDanmakuSubscription.instances[0]!
    const payload = { platform: 'huya', text: '赠送虎粮 x2', username: '观众', system: true,
      huyaGift: { id: '1', count: 2, name: '虎粮' } }
    source.emit('danmaku', payload)
    expect(session.drainDanmaku()).toEqual([])
    session.updateDanmakuSettings({ showGifts: true, density: 0.1, filter: { blockedPatterns: ['礼物'], blockedUsers: ['屏蔽观众'], maxLength: 1 } })
    source.emit('danmaku', { ...payload, username: '屏蔽观众' })
    source.emit('danmaku', { ...payload, huyaGift: { id: '1', count: -1 } })
    source.emit('danmaku', { ...payload, huyaGift: undefined })
    source.emit('danmaku', payload)
    payload.huyaGift.count = 999
    expect(session.drainDanmaku()).toEqual([expect.objectContaining({ platform: 'huya', system: true, text: '赠送虎粮 x2', huyaGift: { id: '1', count: 2, name: '虎粮' } })])
  })

  it('does not accept Huya metadata into a legacy numeric Douyu subscription', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('state', { state: 'connected', room: 'huya:288016' })
    source.emit('danmaku', { platform: 'huya', text: 'wrong platform', username: '观众' })
    source.emit('danmaku', { text: 'legacy Douyu', username: '观众' })
    expect(session.flush().danmaku.room).toBe('288016')
    expect(session.drainDanmaku()).toEqual([expect.objectContaining({ text: 'legacy Douyu', platform: 'douyu' })])
  })

  it('drops gift notices unless they are switched on', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    const gift = { kind: 'prop' as const, id: '268', count: 1 }
    session.pushDanmaku({ text: '粉丝荧光棒 x 1', user: '观众', color: '#fff', gift })
    session.pushDanmaku({ text: '普通弹幕', user: '观众', color: '#fff' })
    engine.element('commentary').currentTime = 101
    expect(session.drainDanmaku().map((message) => message.text)).toEqual(['普通弹幕'])
  })

  it('retains copied gift and sender facts on the commentary timeline', async () => {
    const { session } = await makeSession({ commentaryTime: 100 })
    session.updateDanmakuSettings({ showGifts: true })
    session.connectDanmaku('288016')
    const payload = { text: '粉丝荧光棒 x 2', username: '送礼观众', color: 0, system: true,
      sender: { uid: '42', level: 12, nobleLevel: 0 }, gift: { kind: 'prop', id: '268', count: 2 } }
    StubDanmakuSubscription.instances[0]!.emit('danmaku', payload)
    payload.gift.count = 99
    payload.sender.uid = '100'
    const [message] = session.drainDanmaku()
    expect(message).toMatchObject({ text: '粉丝荧光棒 x 2', user: '送礼观众', scheduleTime: 100,
      sender: { uid: '42', level: 12, nobleLevel: 0 }, gift: { kind: 'prop', id: '268', count: 2 } })
    expect(session.chatHistory()[0]).toEqual(message)
  })

  it('drops malformed gift/system messages instead of converting them into repeatable chat', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('danmaku', { text: 'system', system: true })
    source.emit('danmaku', { text: 'broken gift', gift: { kind: 'prop', id: '268', count: -1 } })
    source.emit('danmaku', { text: '我想送荧光棒', username: '观众' })
    expect(session.drainDanmaku()).toEqual([expect.objectContaining({ text: '我想送荧光棒' })])
    expect(session.chatHistory()[0]).not.toHaveProperty('gift')
  })

  it('applies user blocking to gifts while keeping them independent of chat patterns and density', async () => {
    const { session } = await makeSession()
    session.updateDanmakuSettings({ showGifts: true, density: 0.1, filter: { blockedPatterns: ['荧光棒'], blockedUsers: ['隐藏观众'], maxLength: 1 } })
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const gift = { kind: 'prop' as const, id: '268', count: 1 }
    session.pushDanmaku({ text: '粉丝荧光棒 x 1', user: '隐藏观众', color: '#fff', gift })
    session.pushDanmaku({ text: '粉丝荧光棒 x 1', user: '普通观众', color: '#fff', gift })
    expect(session.drainDanmaku()).toEqual([expect.objectContaining({ user: '普通观众', gift })])
    vi.mocked(Math.random).mockRestore()
  })

  it.each(['manual', 'official', 'commentary'] as const)('restores the %s room and its origin after suspend', async origin => {
    const { session } = await makeSession()
    session.connectDanmaku('288016', origin, '88')
    session.suspend()
    expect(session.flush().danmaku.room).toBeNull()
    await session.boot()
    expect(StubDanmakuSubscription.instances.at(-1)?.room).toBe('288016')
    expect(session.flush().danmaku).toMatchObject({ room: '288016', roomName: '88' })
    expect(session.hasManualDanmakuRoom()).toBe(origin === 'manual')
    if (origin !== 'manual') {
      session.unloadSource(origin)
      expect(session.flush().danmaku.room).toBeNull()
    }
  })

  it('does not bring back a room that was disconnected before leaving', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    session.disconnectDanmaku()
    session.suspend()
    const before = StubDanmakuSubscription.instances.length
    await session.boot()
    expect(StubDanmakuSubscription.instances).toHaveLength(before)
    expect(session.flush().danmaku.room).toBeNull()
  })

  it('restores a canonical room without forgetting the playable source alias', async () => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform: 'huya', input: 'https://www.huya.com/kpl', sourceRoom: 'kpl' })
    StubDanmakuSubscription.instances.at(-1)!.emit('state', { state: 'connected', room: 'huya:660000' })
    session.suspend()
    await session.boot()
    expect(StubDanmakuSubscription.instances.at(-1)?.room).toBe('huya:660000')
    expect(session.isDanmakuRoom('huya:kpl')).toBe(true)
    expect(session.flush().danmaku.roomName).toBe('kpl')
    expect(session.hasManualDanmakuRoom()).toBe(false)
  })

  it.each(['288016', 'huya:660000'])('removing commentary clears its %s chat, pending messages and late relay events', async room => {
    const { session } = await makeSession()
    session.updateSettings({ sidebarVisible: true })
    session.connectDanmaku(room, 'commentary')
    const subscription = StubDanmakuSubscription.instances.at(-1)!
    const platform = room.startsWith('huya:') ? 'huya' : 'douyu'
    subscription.emit('state', { room, state: 'connected' })
    subscription.emit('danmaku', { text: 'shown before removal', username: 'viewer', platform })
    expect(session.drainDanmaku()).toHaveLength(1)
    subscription.emit('danmaku', { text: 'pending before removal', username: 'viewer', platform })
    expect(session.flush().danmaku.pending).toBe(1)

    session.unloadSource('commentary')
    expect(subscription.closed).toBe(true)
    expect(session.chatHistory()).toEqual([])
    expect(session.drainDanmaku()).toEqual([])
    expect(session.flush()).toMatchObject({ media: { commentary: { status: 'empty' } },
      danmaku: { room: null, connected: false, pending: 0, dropped: 0, error: null }, settings: { sidebarVisible: true } })
    subscription.emit('state', { room, state: 'connected' })
    subscription.emit('danmaku', { text: 'late after removal', username: 'viewer', platform })
    expect(session.drainDanmaku()).toEqual([])
    expect(session.flush().danmaku.room).toBeNull()

    session.connectDanmaku(room)
    const replacement = StubDanmakuSubscription.instances.at(-1)!
    replacement.emit('state', { room, state: 'connected' })
    replacement.emit('danmaku', { text: 'fresh connection', username: 'viewer', platform })
    expect(session.drainDanmaku()).toEqual([expect.objectContaining({ text: 'fresh connection' })])
    expect(session.flush().danmaku).toMatchObject({ room, connected: true })
  })

  it.each(['unload', 'disconnect'])('does not restore suspended chat after an explicit %s', async action => {
    const { session } = await makeSession()
    session.connectDanmaku('288016', 'commentary')
    session.suspend()
    if (action === 'unload') session.unloadSource('commentary')
    else session.disconnectDanmaku()
    session.suspend()
    const before = StubDanmakuSubscription.instances.length
    await session.boot()
    expect(StubDanmakuSubscription.instances).toHaveLength(before)
    expect(session.flush().danmaku.room).toBeNull()
  })

  it('keeps commentary chat and the sidebar preference when only the official picture is removed', async () => {
    const { session } = await makeSession()
    await session.loadSource('official', { ...descriptor(), label: 'official' })
    session.updateSettings({ sidebarVisible: true })
    session.connectDanmaku('288016', 'commentary')
    const subscription = StubDanmakuSubscription.instances.at(-1)!
    subscription.emit('state', { room: '288016', state: 'connected' })
    subscription.emit('danmaku', { text: 'keep this room', username: 'viewer' })
    session.drainDanmaku()
    session.unloadSource('official')
    expect(subscription.closed).toBe(false)
    expect(session.chatHistory()).toEqual([expect.objectContaining({ text: 'keep this room' })])
    expect(session.flush()).toMatchObject({ danmaku: { room: '288016', connected: true }, settings: { sidebarVisible: true } })
  })

  it('subscribes to the relay with a structured room id', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    expect(StubDanmakuSubscription.instances).toHaveLength(1)
    expect(StubDanmakuSubscription.instances[0]?.room).toBe('288016')
    expect(session.flush().danmaku.room).toBe('288016')
  })

  it.each([
    ['douyu', { danmakuRoom: '601' }, '601'],
    ['huya', { sourceRoom: '602' }, 'huya:602'],
    ['douyin', { sourceRoom: '7000000000000000000', danmakuRoom: 'douyin:603' }, 'douyin:603'],
    ['bilibili', { sourceRoom: '604', danmakuRoom: 'bilibili:604' }, 'bilibili:604'],
  ] as const)('automatically connects the resolved %s picture room', async (platform, fields, room) => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform, ...fields })
    expect(session.flush().danmaku.room).toBe(room)
    expect(StubDanmakuSubscription.instances.map(item => item.room)).toEqual([room])
    expect(session.hasManualDanmakuRoom()).toBe(false)
  })

  it.each(['youtube', 'twitch', 'direct', 'file'] as const)('does not use incidental room metadata for %s', async platform => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform, sourceRoom: '604', danmakuRoom: '604' })
    expect(session.flush().danmaku.room).toBeNull()
    expect(StubDanmakuSubscription.instances).toHaveLength(0)
  })

  it('automatically connects explicit youtube:<videoId> danmakuRoom and switches when a YouTube channel starts a new video', async () => {
    const { session } = await makeSession({ load: false })
    // Never guess YouTube live chat from channel sourceRoom alone.
    await readySource(session, 'official', { platform: 'youtube', sourceRoom: 'UCxxxxxxxxxxxxxxxxxxxxxx' })
    expect(session.flush().danmaku.room).toBeNull()
    expect(StubDanmakuSubscription.instances).toHaveLength(0)

    // Explicit youtube:<videoId> from platform-youtube auto-subscribes.
    await readySource(session, 'official', {
      platform: 'youtube',
      sourceRoom: 'UCxxxxxxxxxxxxxxxxxxxxxx',
      danmakuRoom: 'youtube:dQw4w9WgXcQ',
    })
    expect(session.flush().danmaku.room).toBe('youtube:dQw4w9WgXcQ')
    expect(StubDanmakuSubscription.instances.map(item => item.room)).toEqual(['youtube:dQw4w9WgXcQ'])
    expect(session.hasManualDanmakuRoom()).toBe(false)
    const firstSub = StubDanmakuSubscription.instances[0]!

    // Switching to a new video on the same YouTube channel drops the old room and re-subscribes.
    await readySource(session, 'official', {
      platform: 'youtube',
      sourceRoom: 'UCxxxxxxxxxxxxxxxxxxxxxx',
      danmakuRoom: 'youtube:abcdefghijk',
    })
    expect(firstSub.closed).toBe(true)
    expect(session.flush().danmaku.room).toBe('youtube:abcdefghijk')
    expect(StubDanmakuSubscription.instances.map(item => item.room)).toEqual(['youtube:dQw4w9WgXcQ', 'youtube:abcdefghijk'])
    expect(StubDanmakuSubscription.instances[1]!.closed).toBe(false)
  })

  it.each(['douyu', 'huya', 'douyin', 'bilibili'] as const)('does not connect a %s source without a room key', async platform => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'commentary', { platform, input: 'https://example.test/live' })
    expect(StubDanmakuSubscription.instances).toHaveLength(0)
  })

  it('drops the old automatic room at replacement start and follows commentary until it is removed', async () => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform: 'douyu', danmakuRoom: '601' })
    const picture = StubDanmakuSubscription.instances.at(-1)!
    const loading = session.loadSource('commentary', { ...descriptor(), platform: 'bilibili', danmakuRoom: 'bilibili:602' })
    expect(picture.closed).toBe(true)
    expect(session.flush().danmaku.room).toBeNull()
    await loading
    primeMediaElement(session.engine.element('commentary'))
    await Promise.resolve()
    expect(session.flush().danmaku.room).toBe('bilibili:602')
    const commentary = StubDanmakuSubscription.instances.at(-1)!
    await readySource(session, 'official', { platform: 'huya', sourceRoom: '603' })
    expect(commentary.closed).toBe(false)
    const noRoom = session.loadSource('commentary', { ...descriptor(), platform: 'direct' })
    expect(commentary.closed).toBe(true)
    await noRoom
    primeMediaElement(session.engine.element('commentary'))
    expect(session.flush().danmaku.room).toBeNull()
    session.unloadSource('commentary')
    expect(session.flush().danmaku.room).toBe('huya:603')
    expect(StubDanmakuSubscription.instances.filter(item => !item.closed).map(item => item.room)).toEqual(['huya:603'])
    session.unloadSource('official')
    expect(session.flush().danmaku.room).toBeNull()
  })

  it('disconnects on an official replacement and resumes automatic selection only on a later load', async () => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform: 'douyu', danmakuRoom: '601' })
    const picture = StubDanmakuSubscription.instances.at(-1)!
    const replacement = session.loadSource('official', { ...descriptor(), platform: 'douyu', danmakuRoom: '602' })
    expect(picture.closed).toBe(true)
    await replacement
    primeMediaElement(session.engine.element('official'))
    await Promise.resolve()
    expect(session.flush().danmaku.room).toBe('602')
    session.connectDanmaku('777')
    session.disconnectDanmaku()
    expect(session.hasManualDanmakuRoom()).toBe(false)
    primeMediaElement(session.engine.element('official'))
    await Promise.resolve()
    expect(session.flush().danmaku.room).toBeNull()
    await readySource(session, 'official', { platform: 'douyu', danmakuRoom: '603' })
    expect(session.flush().danmaku.room).toBe('603')
  })

  it('retries only the selected room, including a missing subscription, without changing its origin', async () => {
    const { session } = await makeSession({ load: false })
    await readySource(session, 'official', { platform: 'huya', sourceRoom: '601' })
    const retry = vi.spyOn(apiClient, 'reconnectDanmaku').mockResolvedValue({ ok: false, code: 'room-not-subscribed', message: '未连接' })
    await session.retryDanmaku('602')
    expect(retry).not.toHaveBeenCalled()
    const previous = StubDanmakuSubscription.instances.at(-1)!
    await session.retryDanmaku('huya:601')
    expect(retry).toHaveBeenCalledExactlyOnceWith('huya:601')
    expect(previous.closed).toBe(true)
    expect(session.hasManualDanmakuRoom()).toBe(false)
    expect(session.flush().danmaku.room).toBe('huya:601')
    session.unloadSource('official')
    expect(session.flush().danmaku.room).toBeNull()
  })

  it('keeps a manual room when either source is loaded, replaced or removed', async () => {
    const { session } = await makeSession({ load: false })
    session.connectDanmaku('bilibili:601')
    const manual = StubDanmakuSubscription.instances.at(-1)!
    await readySource(session, 'official', { platform: 'douyu', danmakuRoom: '602' })
    await readySource(session, 'commentary', { platform: 'huya', sourceRoom: '603' })
    await readySource(session, 'official', { platform: 'douyin', danmakuRoom: 'douyin:604' })
    await readySource(session, 'commentary', { platform: 'direct' })
    session.unloadSource('commentary')
    session.unloadSource('official')
    expect(manual.closed).toBe(false)
    expect(StubDanmakuSubscription.instances).toEqual([manual])
    expect(session.flush().danmaku.room).toBe('bilibili:601')
  })

  it('keeps room data intact without path encoding', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('a b/c')
    expect(StubDanmakuSubscription.instances[0]?.room).toBe('a b/c')
  })

  it('ignores unrelated relay event types', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    StubDanmakuSubscription.instances[0]!.emit('unexpected', { text: 'ignored' })
    expect(session.flush().danmaku.pending).toBe(0)
    expect(session.flush().danmaku.connected).toBe(false)
  })

  it('parks a relayed message against commentary media time', async () => {
    const { session } = await makeSession({ commentaryTime: 100 })
    session.connectDanmaku('288016')
    StubDanmakuSubscription.instances[0]!.emit('danmaku', { text: '好球', username: '观众', color: 0 })
    expect(session.flush().danmaku.pending).toBe(1)
    // Scheduled at the playhead it arrived on, so it is due immediately — the delay only
    // appears once the commentary is rewound behind that point.
    const [message] = session.drainDanmaku()
    expect(message?.text).toBe('好球')
    expect(message?.scheduleTime).toBeCloseTo(100, 3)
  })

  it('preserves the nickname and colour from a parsed Douyu message through the chat timeline', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const payload = toChatMessage(parseStt(
      'type@=chatmsg/cid@=nickname-regression/nn@=观众@A甲@S乙/txt@=好球/col@=2/',
    ), '288016', 123)
    StubDanmakuSubscription.instances[0]!.emit('danmaku', payload)

    expect(session.drainDanmaku()).toEqual([expect.objectContaining({
      text: '好球', user: '观众@甲/乙', color: '#1e87f0',
    })])
    expect(session.chatHistory()).toEqual([expect.objectContaining({
      text: '好球', user: '观众@甲/乙',
    })])
  })

  it('applies the username blocklist to a parsed Douyu nickname before releasing it', async () => {
    const { session } = await makeSession()
    session.updateDanmakuSettings({
      filter: { blockedPatterns: [], blockedUsers: ['刷屏机'], maxLength: 0 },
    })
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('danmaku', toChatMessage(parseStt(
      'type@=chatmsg/nn@=刷屏机/txt@=应屏蔽/',
    ), '288016', 123))
    source.emit('danmaku', toChatMessage(parseStt(
      'type@=chatmsg/nn@=普通观众/txt@=好球/',
    ), '288016', 124))

    expect(session.drainDanmaku()).toEqual([expect.objectContaining({
      text: '好球', user: '普通观众',
    })])
    expect(session.chatHistory()).toHaveLength(1)
  })

  it('records released messages for the chat list, bounded and cleared on disconnect', async () => {
    const { session } = await makeSession({ commentaryTime: 100 })
    session.connectDanmaku('288016')
    let notified = 0
    const stop = session.subscribeChat(() => { notified += 1 })
    const source = StubDanmakuSubscription.instances[0]!
    for (let n = 0; n < CHAT_HISTORY_LIMIT + 5; n += 1) source.emit('danmaku', { text: `m${n}`, username: 'u', color: 0 })
    // Parked messages are not chat yet; only released ones are.
    expect(session.chatHistory()).toHaveLength(0)
    session.drainDanmaku()
    expect(notified).toBe(1)
    const history = session.chatHistory()
    expect(history.length).toBeLessThanOrEqual(CHAT_HISTORY_LIMIT)
    expect(history.at(-1)?.text).toBe(`m${CHAT_HISTORY_LIMIT + 4}`)
    expect(session.chatCount()).toBeGreaterThanOrEqual(history.length)
    session.disconnectDanmaku()
    expect(session.chatHistory()).toHaveLength(0)
    stop()
  })

  it('ignores a message with no usable text', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('danmaku', { text: '', username: 'a' })
    source.emit('danmaku', { text: 42, username: 'a' })
    source.emit('danmaku', 'not json at all')
    expect(session.flush().danmaku.pending).toBe(0)
  })

  it.each([undefined, '', '   ', null, 42])('fills in an unusable nickname (%j) and missing colour', async (username) => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    StubDanmakuSubscription.instances[0]!.emit('danmaku', { text: '来了', username })
    const [message] = session.drainDanmaku()
    expect(message?.user).toBe('匿名')
    expect(message?.color).toBe('#ffffff')
  })

  it('reports the upstream relay state rather than local subscription success', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!

    // A local subscription exists before main has connected to Douyu.
    source.emit('state', { room: '288016', state: 'connecting' })
    expect(session.flush().danmaku.connected).toBe(false)
    expect(session.flush().danmaku.error).toBe('正在连接弹幕服务器')

    source.emit('state', { room: '288016', state: 'connected' })
    expect(session.flush().danmaku.connected).toBe(true)
    expect(session.flush().danmaku.error).toBeNull()

    source.emit('state', { room: '288016', state: 'closed' })
    expect(session.flush().danmaku.connected).toBe(false)
    expect(session.flush().danmaku.error).toBe('弹幕连接已关闭')
  })

  it('prefers the relay detail over the generic text', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    StubDanmakuSubscription.instances[0]!.emit('state', { state: 'closed', detail: '房间未开播' })
    expect(session.flush().danmaku.error).toBe('房间未开播')
  })

  it('survives a malformed state frame', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    const source = StubDanmakuSubscription.instances[0]!
    source.emit('state', { state: 'connected' })
    source.emit('state', '{oops')
    expect(session.flush().danmaku.connected).toBe(true)
  })

  it('replaces an existing subscription instead of stacking them', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('111')
    session.connectDanmaku('222')
    expect(StubDanmakuSubscription.instances[0]?.closed).toBe(true)
    expect(session.flush().danmaku.room).toBe('222')
  })

  it('clears parked messages on disconnect', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    StubDanmakuSubscription.instances[0]!.emit('danmaku', { text: '一' })
    session.disconnectDanmaku()
    const { danmaku } = session.flush()
    expect(danmaku.room).toBeNull()
    expect(danmaku.connected).toBe(false)
    expect(danmaku.pending).toBe(0)
  })

  it('reports unavailable desktop transport', async () => {
    vi.stubGlobal('streamSyncer', undefined)
    const { session } = await makeSession()
    session.connectDanmaku('288016')
    expect(session.flush().danmaku.error).toContain('弹幕连接失败')
  })

  it('ignores events queued before a room switch or disconnect', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('111')
    const stale = StubDanmakuSubscription.instances[0]!
    session.connectDanmaku('222')
    stale.emit('state', { state: 'connected' })
    stale.emit('danmaku', { text: 'old room' })
    expect(session.flush().danmaku.connected).toBe(false)
    expect(session.flush().danmaku.pending).toBe(0)
    session.disconnectDanmaku()
    StubDanmakuSubscription.instances[1]!.emit('state', { state: 'connected' })
    expect(session.flush().danmaku.room).toBeNull()
    expect(session.flush().danmaku.connected).toBe(false)
  })
})

describe('Session danmaku filtering', () => {
  it('drops a message matching a blocked pattern', async () => {
    const { session } = await makeSession()
    session.updateDanmakuSettings({
      filter: { blockedPatterns: ['广告'], blockedUsers: [], maxLength: 0 },
    })
    session.pushDanmaku({ text: '这是广告', user: 'a', color: '#fff' })
    session.pushDanmaku({ text: '好球', user: 'a', color: '#fff' })
    expect(session.drainDanmaku().map((message) => message.text)).toEqual(['好球'])
  })

  it('drops a blocked user', async () => {
    const { session } = await makeSession()
    session.updateDanmakuSettings({
      filter: { blockedPatterns: [], blockedUsers: ['刷屏机'], maxLength: 0 },
    })
    session.pushDanmaku({ text: '一', user: '刷屏机', color: '#fff' })
    expect(session.drainDanmaku()).toHaveLength(0)
  })

  it('samples on arrival so a dropped message never takes a lane', async () => {
    const { session } = await makeSession()
    session.updateDanmakuSettings({ density: 0.5 })
    // Above the threshold: rejected. Density is a load control, not a visual one.
    vi.spyOn(Math, 'random').mockReturnValue(0.9)
    session.pushDanmaku({ text: '丢', user: 'a', color: '#fff' })
    expect(session.flush().danmaku.pending).toBe(0)

    vi.spyOn(Math, 'random').mockReturnValue(0.1)
    session.pushDanmaku({ text: '留', user: 'a', color: '#fff' })
    expect(session.flush().danmaku.pending).toBe(1)
  })

  it('keeps everything at full density without consulting the sampler', async () => {
    const { session } = await makeSession()
    const random = vi.spyOn(Math, 'random')
    session.pushDanmaku({ text: '一', user: 'a', color: '#fff' })
    expect(random).not.toHaveBeenCalled()
    expect(session.flush().danmaku.pending).toBe(1)
  })
})

describe('Session danmaku and sync', () => {
  it('holds danmaku back by the amount the commentary was rewound', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    await session.loadSource('official', {
      ...descriptor(),
      url: 'https://example.test/official.mp4',
    })
    primeMediaElement(engine.element('official'), { duration: 600, currentTime: 100 })

    // A message that arrives now belongs to media time 100.
    session.pushDanmaku({ text: '现在', user: 'a', color: '#fff' })
    // Rewinding the commentary to 95 puts the playhead behind the message.
    await session.applyOffset(-5)
    expect(engine.element('commentary').currentTime).toBeCloseTo(95, 3)
    expect(session.drainDanmaku()).toHaveLength(0)

    // Playing back up to 100 releases it, in step with the picture it belongs to.
    engine.element('commentary').currentTime = 100
    expect(session.drainDanmaku().map((message) => message.text)).toEqual(['现在'])
  })

  it('shows chat as it arrives while the commentary is paused', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    await session.applyOffset(-5)
    setPaused(engine.element('commentary'), true)
    // Held back by the offset while playing; paused, it would never come and then expire.
    session.pushDanmaku({ text: '暂停时', user: 'a', color: '#fff' })
    expect(session.drainDanmaku().map((message) => message.text)).toEqual(['暂停时'])
  })

  it('expires danmaku left far behind a forward seek', async () => {
    const { session, engine } = await makeSession({ commentaryTime: 100 })
    session.pushDanmaku({ text: '旧', user: 'a', color: '#fff' })
    // 8 s is the timeline's lag budget; 60 s ahead is a seek, not a stall.
    engine.element('commentary').currentTime = 160
    expect(session.drainDanmaku()).toHaveLength(0)
    expect(session.flush().danmaku.dropped).toBeGreaterThan(0)
  })

  it('advances duplicate-suppression wall clock when only official is loaded or after commentary unloads', async () => {
    let clock = 10_000
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null, now: () => clock })
    sessions.push(session)
    await readySource(session, 'official', { url: 'https://example.test/official.mp4' })
    session.configureDanmakuProcessing({ duplicateMode: 'combo', duplicateWindowSeconds: 5 })

    session.pushDanmaku({ text: '666', user: 'u1', color: '#fff' })
    session.pushDanmaku({ text: '666', user: 'u2', color: '#fff' })
    const first = session.drainDanmaku()
    expect(first).toHaveLength(1)
    expect(first[0]?.duplicateCount).toBe(2)

    clock += 6_000
    session.pushDanmaku({ text: '666', user: 'u3', color: '#fff' })
    const second = session.drainDanmaku()
    expect(second).toHaveLength(1)
    expect(second[0]?.duplicateCount).toBe(1)

    // Also verify unloading commentary continues advancing duplicate suppression on wall clock.
    await readySource(session, 'commentary', { url: 'https://example.test/commentary.mp4' })
    primeMediaElement(engine.element('commentary'), { duration: 600, currentTime: 50 })
    setPaused(engine.element('commentary'), false)
    session.pushDanmaku({ text: '好球', user: 'u1', color: '#fff' })
    expect(session.drainDanmaku()).toHaveLength(1)
    session.unloadSource('commentary')
    session.pushDanmaku({ text: '好球', user: 'u2', color: '#fff' })
    expect(session.drainDanmaku()).toHaveLength(0)
    clock += 6_000
    session.pushDanmaku({ text: '好球', user: 'u3', color: '#fff' })
    expect(session.drainDanmaku()).toHaveLength(1)
  })

  it('reconciles Huya 0ms optimistic send across both echo orders, late huya-echo-meta, retractions, filters/merges, and peerWaitHold', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let clock = 50_000
      const engine = new MediaEngine()
      const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null, now: () => clock })
      sessions.push(session)
      session.connectDanmaku('huya:660000')
      const sub = StubDanmakuSubscription.instances.at(-1)!
      sub.emit('state', { room: 'huya:660000', state: 'connected' })

      const overlayEvents: Array<{ kind: string; id: string; message?: { id: string; user: string; optimisticHuya?: boolean } }> = []
      session.subscribeHuyaOverlayEvents(event => overlayEvents.push(event))

      // 1) 0ms optimistic send appears immediately in chatHistory and drainDanmaku WITHOUT incrementing chatTotal.
      const id1 = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '好球1', user: '本地昵称', accountEpoch: 1 })
      expect(id1).not.toBeNull()
      expect(session.chatHistory()).toMatchObject([{ id: id1, text: '好球1', user: '本地昵称', optimisticHuya: true }])
      expect(session.chatCount()).toBe(0)
      const immediate1 = session.drainDanmaku()
      expect(immediate1.map(m => m.id)).toEqual([id1])
      session.markHuyaOverlaySpawned(id1!)

      // Confirm with echoKey + server nickname -> upgrades temp row/bullet; then real broadcast arrives -> replaces in-place, chatTotal = 1, upgrades bullet, drops dup!
      session.confirmHuyaOptimisticSend({ localId: id1!, accountEpoch: 1, echoKey: 'ek-1', nickname: '回执真昵称' })
      expect(session.chatHistory()[0]?.user).toBe('回执真昵称')
      sub.emit('danmaku', {
        room: 'huya:660000',
        platform: 'huya',
        text: '好球1',
        username: '回执真昵称',
        receivedAt: clock,
        huyaDeliveryToken: 10,
        huyaAccountEpoch: 1,
        huyaEchoKey: 'ek-1',
      })
      expect(session.drainDanmaku()).toEqual([]) // Already on-screen: upgraded in-place, no duplicate bullet!
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatHistory()[0]?.optimisticHuya).toBeUndefined()
      expect(session.chatCount()).toBe(1)
      expect(overlayEvents.at(-1)).toMatchObject({ kind: 'upgrade', id: id1, message: { user: '回执真昵称' } })

      // Duplicate with same echoKey MUST be dropped completely.
      sub.emit('danmaku', {
        room: 'huya:660000',
        platform: 'huya',
        text: '好球1',
        username: '回执真昵称',
        receivedAt: clock,
        huyaDeliveryToken: 11,
        huyaAccountEpoch: 1,
        huyaEchoKey: 'ek-1',
      })
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatCount()).toBe(1)

      // 2) Real arrives FIRST with ONLY huyaDeliveryToken -> spawns -> late huya-echo-meta attaches echoKey -> confirm retracts temp!
      const id2 = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '延迟元信息', user: '回执真昵称', accountEpoch: 1 })!
      expect(session.drainDanmaku().map(m => m.id)).toEqual([id2])
      session.markHuyaOverlaySpawned(id2)
      sub.emit('danmaku', {
        room: 'huya:660000',
        platform: 'huya',
        text: '延迟元信息',
        username: '回执真昵称',
        receivedAt: clock,
        huyaDeliveryToken: 20,
        huyaAccountEpoch: 1,
      })
      const spawnedReal2 = session.drainDanmaku()
      expect(spawnedReal2).toHaveLength(1)
      session.markHuyaOverlaySpawned(spawnedReal2[0]!.id)
      sub.emit('huya-echo-meta', {
        room: 'huya:660000',
        huyaDeliveryToken: 20,
        huyaAccountEpoch: 1,
        huyaEchoKey: 'ek-2',
      })
      session.confirmHuyaOptimisticSend({ localId: id2, accountEpoch: 1, echoKey: 'ek-2' })
      expect(session.chatHistory().filter(m => m.text === '延迟元信息')).toHaveLength(1)
      expect(session.chatHistory().find(m => m.id === id2)).toBeUndefined()
      expect(session.chatCount()).toBe(2)
      expect(overlayEvents.at(-1)).toEqual({ kind: 'retract', id: id2 })

      // 3) Accepted WITHOUT echoKey, failure retraction, and TTL expiry NEVER decrement chatTotal.
      const idNoKey = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '无键回执', user: '回执真昵称', accountEpoch: 1 })!
      session.confirmHuyaOptimisticSend({ localId: idNoKey, accountEpoch: 1 })
      expect(session.chatHistory().find(m => m.id === idNoKey)).toBeUndefined()
      expect(session.chatCount()).toBe(2)

      const idTtl = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '超时撤回', user: '回执真昵称', accountEpoch: 1 })!
      expect(session.chatHistory().find(m => m.id === idTtl)).toBeDefined()
      clock += 15_100
      vi.advanceTimersByTime(15_100)
      expect(session.chatHistory().find(m => m.id === idTtl)).toBeUndefined()
      expect(session.chatCount()).toBe(2)

      // 4a) Inline huyaEchoKey self-sent message is exempt from combo-merge, keeps selfSent: true, and settles cleanly without mutating another user's row.
      session.configureDanmakuProcessing({ duplicateMode: 'combo', duplicateWindowSeconds: 10 })
      sub.emit('danmaku', { room: 'huya:660000', platform: 'huya', text: '666', username: '路人甲', receivedAt: clock })
      expect(session.drainDanmaku()).toHaveLength(1)
      const countBeforeMerge = session.chatCount()
      const idSelf666 = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '666', user: '回执真昵称', accountEpoch: 1 })!
      expect(session.drainDanmaku().map(m => m.id)).toEqual([idSelf666])
      session.markHuyaOverlaySpawned(idSelf666)
      session.confirmHuyaOptimisticSend({ localId: idSelf666, accountEpoch: 1, echoKey: 'ek-self-666' })
      sub.emit('danmaku', {
        room: 'huya:660000',
        platform: 'huya',
        text: '666',
        username: '回执真昵称',
        receivedAt: clock,
        huyaDeliveryToken: 30,
        huyaAccountEpoch: 1,
        huyaEchoKey: 'ek-self-666',
      })
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatCount()).toBe(countBeforeMerge + 1)
      expect(session.chatHistory().find(m => m.user === '路人甲')?.duplicateCount).toBe(1)
      expect(session.chatHistory().find(m => m.user === '回执真昵称' && m.text === '666')).toMatchObject({ selfSent: true })

      // 4b) Slice message arriving WITHOUT inline huyaEchoKey gets combo-merged into 路人甲 (never marking 路人甲 selfSent),
      // then late huya-echo-meta recovers the user's own standalone selfSent message and consumes pendingHuyaSends cleanly.
      sub.emit('danmaku', { room: 'huya:660000', platform: 'huya', text: '777', username: '路人甲', receivedAt: clock })
      expect(session.drainDanmaku()).toHaveLength(1)
      const countBeforeLateMerge = session.chatCount()
      const idLateMerged = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '777', user: '回执真昵称', accountEpoch: 1 })!
      session.confirmHuyaOptimisticSend({ localId: idLateMerged, accountEpoch: 1, echoKey: 'ek-late-merged' })
      sub.emit('danmaku', {
        room: 'huya:660000',
        platform: 'huya',
        text: '777',
        username: '回执真昵称',
        receivedAt: clock,
        huyaDeliveryToken: 31,
        huyaAccountEpoch: 1,
      })
      // Drain merges unattributed 777 into 路人甲 while idLateMerged stays queued (not yet spawned).
      expect(session.drainDanmaku().map(m => m.id)).toEqual([idLateMerged])
      expect(session.chatHistory().find(m => m.user === '路人甲' && m.text === '777')).toMatchObject({ duplicateCount: 2 })
      expect(session.chatHistory().find(m => m.user === '路人甲' && m.text === '777')?.selfSent).toBeUndefined()
      // Late meta recovers user's own standalone row & bullet and consumes idLateMerged cleanly without double-spawning.
      sub.emit('huya-echo-meta', {
        room: 'huya:660000',
        huyaDeliveryToken: 31,
        huyaAccountEpoch: 1,
        huyaEchoKey: 'ek-late-merged',
      })
      expect(session.chatCount()).toBe(countBeforeLateMerge + 1)
      expect(session.chatHistory().find(m => m.id === idLateMerged)).toBeUndefined()
      expect(session.chatHistory().find(m => m.user === '回执真昵称' && m.text === '777')).toMatchObject({ selfSent: true })
      expect(session.drainDanmaku().map(m => ({ text: m.text, selfSent: m.selfSent }))).toEqual([{ text: '777', selfSent: true }])

      // 5) Account epoch advance retracts pending optimistic sends from older epoch cleanly.
      const idEpochStale = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '切号撤回', user: '回执真昵称', accountEpoch: 1 })!
      const countBeforeEpoch = session.chatCount()
      expect(session.chatHistory().find(m => m.id === idEpochStale)).toBeDefined()
      session.advanceHuyaAccountEpoch(2)
      expect(session.chatHistory().find(m => m.id === idEpochStale)).toBeUndefined()
      expect(session.chatCount()).toBe(countBeforeEpoch)

      // 6) peerWaitHold holds temporary optimistic floating overlay too.
      await readySource(session, 'commentary', { url: 'https://example.test/commentary.mp4' })
      setPaused(engine.element('commentary'), true)
      ;(session as unknown as { peerWaitHold: unknown }).peerWaitHold = { role: 'commentary', deadline: clock + 5_000 }
      const idHeld = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '同步等待中', user: '回执真昵称', accountEpoch: 2 })!
      expect(idHeld).not.toBeNull()
      expect(session.drainDanmaku()).toEqual([])
      ;(session as unknown as { peerWaitHold: unknown }).peerWaitHold = null
      expect(session.drainDanmaku().map(m => m.id)).toEqual([idHeld])

      // 7) Medium #4: Upstream disconnect (error / reconnecting / closed) retracts pending optimistic rows/bullets and clears echo correlation while preserving real history.
      const realHistoryBefore = session.chatHistory().filter(m => !m.optimisticHuya).length
      const idDisconnect = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '断线需撤回', user: '回执真昵称', accountEpoch: 2 })!
      expect(session.chatHistory().find(m => m.id === idDisconnect)).toBeDefined()
      sub.emit('state', { room: 'huya:660000', state: 'reconnecting' })
      expect(session.chatHistory().find(m => m.id === idDisconnect)).toBeUndefined()
      expect(session.chatHistory().filter(m => !m.optimisticHuya)).toHaveLength(realHistoryBefore)
      expect(overlayEvents.at(-1)).toEqual({ kind: 'retract', id: idDisconnect })

      sub.emit('state', { room: 'huya:660000', state: 'connected' })
      const idError = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '报错需撤回', user: '回执真昵称', accountEpoch: 2 })!
      expect(session.chatHistory().find(m => m.id === idError)).toBeDefined()
      sub.emit('error', { code: 'upstream-error' })
      expect(session.chatHistory().find(m => m.id === idError)).toBeUndefined()
      expect(session.chatHistory().filter(m => !m.optimisticHuya)).toHaveLength(realHistoryBefore)

      // 8) Low #1: Full CHAT_HISTORY_LIMIT real history MUST NOT lose a real row when an optimistic send is appended and retracted.
      sub.emit('state', { room: 'huya:660000', state: 'connected' })
      for (let i = 0; i < CHAT_HISTORY_LIMIT; i++) {
        sub.emit('danmaku', { room: 'huya:660000', platform: 'huya', text: `real-fill-${i}`, username: `u${i}`, receivedAt: clock + i })
      }
      session.drainDanmaku()
      const fullBefore = session.chatHistory().map(m => m.id)
      expect(fullBefore).toHaveLength(CHAT_HISTORY_LIMIT)
      const idFullTemp = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '满历史临时项', user: '回执真昵称', accountEpoch: 2 })!
      expect(session.chatHistory()).toHaveLength(CHAT_HISTORY_LIMIT + 1)
      session.retractHuyaOptimisticSend(idFullTemp)
      expect(session.chatHistory().map(m => m.id)).toEqual(fullBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('attributes selfSent across Douyu, Huya late-meta recovery, and Douyin both arrival orders without bypassing media scheduling', async () => {
    let clock = 100_000
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null, now: () => clock })
    sessions.push(session)

    // --- 1) Douyu: UID-based selfSent attribution + filter/density/combo exemption + logout/switch clear ---
    session.connectDanmaku('288016')
    const douyuSub = StubDanmakuSubscription.instances.at(-1)!
    douyuSub.emit('state', { room: '288016', state: 'connected' })
    session.setDouyuSelfAccount('288016', '778899')
    session.updateDanmakuSettings({ density: 0, filter: { blockedPatterns: ['屏蔽词'], blockedUsers: [] } })
    session.configureDanmakuProcessing({ duplicateMode: 'combo', duplicateWindowSeconds: 10 })
    douyuSub.emit('danmaku', { room: '288016', platform: 'douyu', text: '屏蔽词', username: '别人', sender: { uid: '111111' }, receivedAt: clock })
    douyuSub.emit('danmaku', { room: '288016', platform: 'douyu', text: '屏蔽词', username: '我自己', sender: { uid: '778899' }, receivedAt: clock })
    const douyuOut = session.drainDanmaku()
    expect(douyuOut).toHaveLength(1)
    expect(douyuOut[0]).toMatchObject({ user: '我自己', text: '屏蔽词', selfSent: true })

    // Switching Douyu UID stops attributing old UID.
    session.setDouyuSelfAccount('288016', '999999')
    session.updateDanmakuSettings({ density: 1, filter: { blockedPatterns: [], blockedUsers: [] } })
    douyuSub.emit('danmaku', { room: '288016', platform: 'douyu', text: '非当前号', username: '旧号', sender: { uid: '778899' }, receivedAt: clock })
    expect(session.drainDanmaku()[0]?.selfSent).toBeUndefined()

    // --- 2) Huya: pre-timeline filter drop respects scheduleTime on late meta; confirm->meta upgrades flying real bullet; post-drain before confirm avoids duplicate ---
    await readySource(session, 'commentary', { url: 'https://example.test/commentary.mp4' })
    const commentary = engine.element('commentary')
    // Live-like rewind: commentary is at 10s while live seekableEnd is at 15s -> scheduleTime is 15s (future!).
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 15, currentTime: 10 })
    setPaused(commentary, false)
    session.connectDanmaku('huya:660000')
    const huyaSub = StubDanmakuSubscription.instances.at(-1)!
    huyaSub.emit('state', { room: 'huya:660000', state: 'connected' })
    const overlayEvents: Array<{ kind: string; id: string; message?: { id: string; selfSent?: boolean } }> = []
    session.subscribeHuyaOverlayEvents(event => overlayEvents.push(event))

    // 2a) Pre-timeline filtered message recovers onto timeline (NOT immediate overlay) and waits until playhead reaches scheduleTime.
    // Two delivery tokens carrying the same echoKey must stay idempotent and produce only ONE recovered message!
    session.updateDanmakuSettings({ density: 0, filter: { blockedPatterns: ['过滤词'], blockedUsers: [] } })
    huyaSub.emit('danmaku', {
      room: 'huya:660000', platform: 'huya', text: '过滤词', username: '虎牙自己', receivedAt: clock,
      huyaDeliveryToken: 701, huyaAccountEpoch: 1,
    })
    huyaSub.emit('danmaku', {
      room: 'huya:660000', platform: 'huya', text: '过滤词', username: '虎牙自己', receivedAt: clock,
      huyaDeliveryToken: 704, huyaAccountEpoch: 1,
    })
    expect(session.drainDanmaku()).toEqual([])
    huyaSub.emit('huya-echo-meta', { room: 'huya:660000', huyaDeliveryToken: 701, huyaAccountEpoch: 1, huyaEchoKey: 'ek-pre-tl' })
    huyaSub.emit('huya-echo-meta', { room: 'huya:660000', huyaDeliveryToken: 704, huyaAccountEpoch: 1, huyaEchoKey: 'ek-pre-tl' })
    // Still at mediaTime=10 < scheduleTime=15: must NOT leak early!
    expect(session.drainDanmaku()).toEqual([])
    expect(session.chatHistory()).toHaveLength(0)
    // Advance commentary to 15s -> now releases ONCE with selfSent: true!
    commentary.currentTime = 15
    const releasedPreTl = session.drainDanmaku()
    expect(releasedPreTl).toHaveLength(1)
    expect(releasedPreTl[0]).toMatchObject({ text: '过滤词', selfSent: true })
    expect(session.chatHistory()).toHaveLength(1)

    // 2b) Real bullet spawns without echoKey -> confirm arrives -> late meta upgrades ALREADY-FLYING real bullet AND retracts temp!
    session.updateDanmakuSettings({ density: 1, filter: { blockedPatterns: [], blockedUsers: [] } })
    const tempFlying = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '飞出后晚到meta', user: '虎牙自己', accountEpoch: 1 })!
    expect(session.drainDanmaku().map(m => m.id)).toEqual([tempFlying])
    session.markHuyaOverlaySpawned(tempFlying)
    huyaSub.emit('danmaku', {
      room: 'huya:660000', platform: 'huya', text: '飞出后晚到meta', username: '虎牙自己', receivedAt: clock,
      huyaDeliveryToken: 702, huyaAccountEpoch: 1,
    })
    const realFlying = session.drainDanmaku()
    expect(realFlying).toHaveLength(1)
    expect(realFlying[0]?.selfSent).toBeUndefined()
    session.markHuyaOverlaySpawned(realFlying[0]!.id)
    session.confirmHuyaOptimisticSend({ localId: tempFlying, accountEpoch: 1, echoKey: 'ek-flying-late' })
    overlayEvents.length = 0
    huyaSub.emit('huya-echo-meta', { room: 'huya:660000', huyaDeliveryToken: 702, huyaAccountEpoch: 1, huyaEchoKey: 'ek-flying-late' })
    expect(overlayEvents).toEqual([
      expect.objectContaining({ kind: 'upgrade', id: realFlying[0]!.id, message: expect.objectContaining({ id: realFlying[0]!.id, selfSent: true }) }),
      { kind: 'retract', id: tempFlying },
    ])

    // 2c) Post-drain combo-merge recovered BEFORE confirm (queued in pendingImmediateOverlay): subsequent confirm must NOT double-spawn!
    session.configureDanmakuProcessing({ duplicateMode: 'combo', duplicateWindowSeconds: 10 })
    huyaSub.emit('danmaku', { room: 'huya:660000', platform: 'huya', text: '双发防重', username: '路人乙', receivedAt: clock })
    expect(session.drainDanmaku()).toHaveLength(1)
    const tempDupGuard = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '双发防重', user: '虎牙自己', accountEpoch: 1 })!
    expect(session.drainDanmaku().map(m => m.id)).toEqual([tempDupGuard])
    session.markHuyaOverlaySpawned(tempDupGuard)
    huyaSub.emit('danmaku', {
      room: 'huya:660000', platform: 'huya', text: '双发防重', username: '虎牙自己', receivedAt: clock,
      huyaDeliveryToken: 703, huyaAccountEpoch: 1,
    })
    expect(session.drainDanmaku()).toEqual([]) // Merged into 路人乙
    huyaSub.emit('huya-echo-meta', { room: 'huya:660000', huyaDeliveryToken: 703, huyaAccountEpoch: 1, huyaEchoKey: 'ek-nodup' })
    // Confirm runs BEFORE next drainDanmaku -> must drop queued duplicate and upgrade flying temp in-place!
    overlayEvents.length = 0
    session.confirmHuyaOptimisticSend({ localId: tempDupGuard, accountEpoch: 1, echoKey: 'ek-nodup' })
    expect(session.drainDanmaku()).toEqual([])
    expect(overlayEvents).toEqual([
      expect.objectContaining({ kind: 'upgrade', id: tempDupGuard, message: expect.objectContaining({ text: '双发防重', selfSent: true }) }),
    ])

    // --- 3) Douyin: HTTP-first, WS-first, pre-timeline filter/density recovery, post-drain combo recovery, and generation/epoch guards ---
    session.connectDanmaku('douyin:100')
    const dySub = StubDanmakuSubscription.instances.at(-1)!
    dySub.emit('state', { room: 'douyin:100', state: 'connected' })
    session.configureDanmakuProcessing({ duplicateMode: 'combo', duplicateWindowSeconds: 10 })
    session.updateDanmakuSettings({ density: 1, filter: { blockedPatterns: [], blockedUsers: [] } })

    // 3a) HTTP-first
    const h1 = session.beginDouyinSend('douyin:100')!
    session.finishDouyinSend(h1, { messageId: '9001' })
    dySub.emit('danmaku', {
      id: 'douyin:555:9001', room: 'douyin:100', platform: 'douyin', text: '抖音先回执', username: '我', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()[0]).toMatchObject({ text: '抖音先回执', selfSent: true })

    // 3b) WS-first (already flying on screen -> finishDouyinSend upgrades row + emits overlay upgrade)
    const h2 = session.beginDouyinSend('douyin:100')!
    dySub.emit('danmaku', {
      id: 'douyin:555:9002', room: 'douyin:100', platform: 'douyin', text: '抖音先回传', username: '我', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    const dyFlying = session.drainDanmaku()
    expect(dyFlying).toHaveLength(1)
    expect(dyFlying[0]?.selfSent).toBeUndefined()
    overlayEvents.length = 0
    session.finishDouyinSend(h2, { messageId: '9002' })
    expect(session.chatHistory().find(m => m.id === dyFlying[0]!.id)?.selfSent).toBe(true)
    expect(overlayEvents).toEqual([
      expect.objectContaining({ kind: 'upgrade', id: dyFlying[0]!.id, message: expect.objectContaining({ id: dyFlying[0]!.id, selfSent: true }) }),
    ])

    // 3c) WS-first pre-timeline filter/density drop while in-flight -> restores onto timeline respecting scheduleTime
    primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 26, currentTime: 20 })
    setPaused(commentary, false)
    session.updateDanmakuSettings({ density: 0, filter: { blockedPatterns: ['屏蔽抖音'], blockedUsers: [] } })
    const h3 = session.beginDouyinSend('douyin:100')!
    dySub.emit('danmaku', {
      id: 'douyin:555:9003', room: 'douyin:100', platform: 'douyin', text: '屏蔽抖音', username: '我', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()).toEqual([])
    session.finishDouyinSend(h3, { messageId: '9003' })
    expect(session.drainDanmaku()).toEqual([]) // Still at 20s < 26s!
    commentary.currentTime = 26
    expect(session.drainDanmaku()).toMatchObject([{ text: '屏蔽抖音', selfSent: true }])

    // 3d) WS-first post-drain combo-merge while in-flight -> recovers standalone selfSent row without marking other user's row
    session.updateDanmakuSettings({ density: 1, filter: { blockedPatterns: [], blockedUsers: [] } })
    dySub.emit('danmaku', {
      id: 'douyin:555:9010', room: 'douyin:100', platform: 'douyin', text: '牛啊', username: '路人丙', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()).toHaveLength(1)
    const h4 = session.beginDouyinSend('douyin:100')!
    dySub.emit('danmaku', {
      id: 'douyin:555:9011', room: 'douyin:100', platform: 'douyin', text: '牛啊', username: '我', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()).toEqual([])
    expect(session.chatHistory().find(m => m.user === '路人丙')?.duplicateCount).toBe(2)
    session.finishDouyinSend(h4, { messageId: '9011' })
    expect(session.chatHistory().find(m => m.user === '路人丙')?.selfSent).toBeUndefined()
    expect(session.drainDanmaku()).toMatchObject([{ text: '牛啊', user: '我', selfSent: true }])

    // 3e) Stale handle rejected after clearDouyinSelfHistory() AND after leaving + re-entering SAME room
    const hCleared = session.beginDouyinSend('douyin:100')!
    session.clearDouyinSelfHistory()
    session.finishDouyinSend(hCleared, { messageId: '9020' })
    dySub.emit('danmaku', {
      id: 'douyin:555:9020', room: 'douyin:100', platform: 'douyin', text: '旧号回执', username: '旧', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()[0]?.selfSent).toBeUndefined()

    const hReenter = session.beginDouyinSend('douyin:100')!
    session.disconnectDanmaku()
    session.connectDanmaku('douyin:100')
    const dySub2 = StubDanmakuSubscription.instances.at(-1)!
    dySub2.emit('state', { room: 'douyin:100', state: 'connected' })
    session.finishDouyinSend(hReenter, { messageId: '9021' })
    dySub2.emit('danmaku', {
      id: 'douyin:555:9021', room: 'douyin:100', platform: 'douyin', text: '重进同房旧回执', username: '旧', receivedAt: clock,
      douyin: { roomId: '555', method: 'WebcastChatMessage', plainTextExact: true },
    })
    expect(session.drainDanmaku()[0]?.selfSent).toBeUndefined()
  })

  it('reconciles unified optimistic sends across Douyu, Bilibili, Douyin and Huya with exact 1 bullet and 1 chatTotal even across 30s alignment delay and WS-first arrival', async () => {
    vi.useFakeTimers()
    let clock = 500_000
    const featureListeners = new Set<(event: { topic: string; data: unknown }) => void>()
    const featureSubSpy = vi.spyOn(apiClient, 'subscribeFeatures').mockImplementation(listener => {
      featureListeners.add(listener)
      return () => { featureListeners.delete(listener) }
    })
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage(), createSampler: () => null, now: () => clock })
    sessions.push(session)

    try {
      await readySource(session, 'commentary', { url: 'https://example.test/commentary.mp4' })
      const commentary = engine.element('commentary')
      // Live commentary rewound 30s behind live edge so real WS echoes park on timeline for 30s!
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 40, currentTime: 10 })
      setPaused(commentary, false)

      // --- 1) Douyu: WS-first (douyu-delivery + danmaku BEFORE IPC returns) AND 30s delayed echo after 15s TTL finalization ---
      session.connectDanmaku('6979222')
      const douyuSub = StubDanmakuSubscription.instances.at(-1)!
      douyuSub.emit('state', { room: '6979222', state: 'connected' })

      // 1a) WS-first: douyu-delivery push + danmaku arrive while sendComposedDouyuMessage is still in flight -> IPC returns waiting-user + awaitingRoomEcho!
      let resolveDouyu1!: (value: unknown) => void
      const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation((method) => {
        if (method === 'sendComposedDouyuMessage') return new Promise(done => { resolveDouyu1 = done }) as never
        return Promise.resolve({ ok: true, value: null }) as never
      })
      const onWsFirstUncertain = vi.fn()
      const send1 = session.submitDouyuSend({
        accountId: 'acc-1', room: '6979222', rawText: '先到回声', displayText: '先到回声', user: '浮影Fying', mode: 'message',
        onUncertain: onWsFirstUncertain,
      })
      const drained1 = session.drainDanmaku()
      expect(drained1).toHaveLength(1)
      session.markOverlaySpawned(drained1[0]!.id)
      // Main observes room echo BEFORE sendComposedDouyuMessage resolves!
      for (const listener of featureListeners) {
        listener({
          topic: 'douyu-delivery',
          data: { id: 'del-ws-first', accountId: 'acc-1', room: '6979222', sentAt: clock, deadlineAt: clock + 15_000, gateway: 'pending', roomEcho: 'observed', observedAt: clock + 100, messageId: 'dy-cid-1' },
        })
      }
      douyuSub.emit('danmaku', { id: 'dy-cid-1', room: '6979222', platform: 'douyu', text: '先到回声', username: '浮影Fying', color: 0, receivedAt: clock + 100, sender: { uid: '888', level: 12 } })
      expect(session.drainDanmaku()).toEqual([])
      resolveDouyu1({ ok: true, value: { status: 'waiting-user', message: '发送结果未确认', nextAllowedAt: null, deliveryId: 'del-ws-first', detail: { awaitingRoomEcho: true, reason: 'socket-closed' } } })
      await send1
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatHistory()[0]).toMatchObject({ text: '先到回声', selfSent: true, douyuMessageId: 'dy-cid-1', sender: { uid: '888', level: 12 } })
      expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
      expect(session.chatCount()).toBe(1)
      expect(onWsFirstUncertain).not.toHaveBeenCalled()
      expect(session.snapshot.notices.filter(n => n.kind === 'warn')).toHaveLength(0)

      // 1b) Douyu 30s alignment delay: gateway succeeded -> 15s TTL finalizes -> late echo at 30s upgrades without double-spawning or double-counting!
      featureSpy.mockResolvedValueOnce({ ok: true, value: { status: 'succeeded', message: '已发送', nextAllowedAt: null, deliveryId: 'del-late-30s', gatewayAccepted: true } } as never)
      await session.submitDouyuSend({ accountId: 'acc-1', room: '6979222', rawText: '延迟三十秒', displayText: '延迟三十秒', user: '浮影Fying', mode: 'message' })
      const drainedLate = session.drainDanmaku()
      expect(drainedLate).toHaveLength(1)
      session.markOverlaySpawned(drainedLate[0]!.id)
      // Advance 15.1s -> accepted send finalizes (NEVER retracts!), chatCount becomes 2.
      clock += 15_100
      vi.advanceTimersByTime(15_100)
      expect(session.chatHistory()).toHaveLength(2)
      expect(session.chatHistory()[1]?.optimistic).toBeUndefined()
      expect(session.chatCount()).toBe(2)
      // At 30s, douyu-delivery + danmaku arrive -> upgrades in-place, ZERO new bullet, ZERO extra chatCount!
      clock += 15_000
      for (const listener of featureListeners) {
        listener({
          topic: 'douyu-delivery',
          data: { id: 'del-late-30s', accountId: 'acc-1', room: '6979222', sentAt: clock - 30_000, deadlineAt: clock + 5_000, gateway: 'accepted', roomEcho: 'observed', observedAt: clock, messageId: 'dy-cid-30s' },
        })
      }
      douyuSub.emit('danmaku', { id: 'dy-cid-30s', room: '6979222', platform: 'douyu', text: '延迟三十秒', username: '真昵称', color: 0, receivedAt: clock, sender: { uid: '888', level: 20 } })
      commentary.currentTime = 45
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(2)
      expect(session.chatHistory()[1]).toMatchObject({ user: '真昵称', sender: { uid: '888', level: 20 } })
      expect(session.chatCount()).toBe(2)
      featureSpy.mockRestore()

      // --- 2) Bilibili: 0ms optimistic + 30s delay TTL finalization -> exact 1 bullet and 1 chatTotal ---
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 80, currentTime: 50 })
      session.connectDanmaku('bilibili:600001')
      const biliSub = StubDanmakuSubscription.instances.at(-1)!
      biliSub.emit('state', { room: 'bilibili:600001', state: 'connected' })
      const countBeforeBili = session.chatCount()
      const biliSpy = vi.spyOn(apiClient, 'sendPlatformMessage').mockResolvedValueOnce({
        ok: true,
        value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: 'bili-dm-30s' },
      })
      await session.submitBilibiliSend({ room: 'bilibili:600001', expectedUid: '42001', nickname: 'B站号', text: 'B站延迟去重', displayText: 'B站延迟去重' })
      const biliDrained = session.drainDanmaku()
      expect(biliDrained).toHaveLength(1)
      session.markOverlaySpawned(biliDrained[0]!.id)
      clock += 15_100
      vi.advanceTimersByTime(15_100)
      expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
      expect(session.chatCount()).toBe(countBeforeBili + 1)
      biliSub.emit('danmaku', {
        room: 'bilibili:600001', platform: 'bilibili', text: 'B站延迟去重', username: 'B站真名', color: 0xffffff,
        bilibiliUid: '42001', bilibiliDmid: 'bili-dm-30s', bilibiliSender: { guardLevel: 2 }, receivedAt: clock,
      })
      commentary.currentTime = 85
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatHistory()[0]).toMatchObject({ user: 'B站真名', bilibiliSender: { guardLevel: 2 } })
      expect(session.chatCount()).toBe(countBeforeBili + 1)
      biliSpy.mockRestore()

      // --- 3) Douyin: never swallows another viewer's identical text; reconciles own messageId cleanly ---
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 90, currentTime: 90 })
      session.connectDanmaku('douyin:100')
      const dySub = StubDanmakuSubscription.instances.at(-1)!
      dySub.emit('state', { room: 'douyin:100', state: 'connected' })
      const countBeforeDy = session.chatCount()
      let resolveDy!: (value: unknown) => void
      const dySpy = vi.spyOn(apiClient, 'sendDouyinMessage').mockReturnValueOnce(new Promise(done => { resolveDy = done }) as never)
      const dyPromise = session.submitDouyinSend({ room: 'douyin:100', expectedUid: '555', nickname: '抖音号', text: '666' })
      const dyOpt = session.drainDanmaku()
      expect(dyOpt).toHaveLength(1)
      session.markOverlaySpawned(dyOpt[0]!.id)
      // Another viewer sends '666' while our send is dispatching -> MUST NOT be swallowed!
      dySub.emit('danmaku', {
        id: 'douyin:100:999001', room: 'douyin:100', platform: 'douyin', text: '666', username: '路人甲', receivedAt: clock,
        douyin: { roomId: '100', method: 'WebcastChatMessage', plainTextExact: true },
      })
      const otherViewerOut = session.drainDanmaku()
      expect(otherViewerOut).toHaveLength(1)
      expect(otherViewerOut[0]).toMatchObject({ user: '路人甲', text: '666' })
      expect(otherViewerOut[0]?.selfSent).toBeUndefined()
      // Now IPC resolves with our own messageId '999002', and later WS echoes '999002' -> exact 1 self bullet & 1 self chatTotal!
      resolveDy({ ok: true, value: { status: 'accepted', message: '已受理', nextAllowedAt: null, messageId: '999002' } })
      await dyPromise
      dySub.emit('danmaku', {
        id: 'douyin:100:999002', room: 'douyin:100', platform: 'douyin', text: '666', username: '抖音真名', receivedAt: clock,
        douyin: { roomId: '100', method: 'WebcastChatMessage', plainTextExact: true },
      })
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(2)
      expect(session.chatCount()).toBe(countBeforeDy + 2) // 1 other viewer + 1 self
      dySpy.mockRestore()

      // --- 4) Huya: accepted send TTL finalizes (never retracts) and late 30s echo does NOT duplicate ---
      primeMediaElement(commentary, { duration: Infinity, seekableStart: 0, seekableEnd: 130, currentTime: 100 })
      session.connectDanmaku('huya:660000')
      const huyaSub = StubDanmakuSubscription.instances.at(-1)!
      huyaSub.emit('state', { room: 'huya:660000', state: 'connected' })
      const countBeforeHuya = session.chatCount()
      const huyaId = session.beginHuyaOptimisticSend({ room: 'huya:660000', text: '虎牙延迟30秒', user: '虎牙本地', accountEpoch: 1 })!
      const huyaOpt = session.drainDanmaku()
      expect(huyaOpt).toHaveLength(1)
      session.markOverlaySpawned(huyaOpt[0]!.id)
      session.confirmHuyaOptimisticSend({ localId: huyaId, accountEpoch: 1, echoKey: 'ek-late-30s' })
      // Advance 15.1s -> accepted Huya send finalizes instead of retracting!
      clock += 15_100
      vi.advanceTimersByTime(15_100)
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatHistory()[0]?.optimisticHuya).toBeUndefined()
      expect(session.chatCount()).toBe(countBeforeHuya + 1)
      // Late echo arrives at 30s -> upgrades in-place without second bullet or second chatCount!
      huyaSub.emit('danmaku', {
        room: 'huya:660000', platform: 'huya', text: '虎牙延迟30秒', username: '虎牙真昵称', receivedAt: clock,
        huyaDeliveryToken: 910, huyaAccountEpoch: 1, huyaEchoKey: 'ek-late-30s',
      })
      commentary.currentTime = 135
      expect(session.drainDanmaku()).toEqual([])
      expect(session.chatHistory()).toHaveLength(1)
      expect(session.chatHistory()[0]).toMatchObject({ user: '虎牙真昵称', selfSent: true })
      expect(session.chatCount()).toBe(countBeforeHuya + 1)

      // --- 5) Regression: Douyu awaiting-echo stale in-flight getDouyuDelivery after douyu-delivery push MUST NOT re-arm failure timer or retract,
      // and transient uid=null under the same accountId MUST NOT invalidate the Douyu session ---
      session.connectDanmaku('6979222')
      const douyuSub2 = StubDanmakuSubscription.instances.at(-1)!
      douyuSub2.emit('state', { room: '6979222', state: 'connected' })
      session.setDouyuSelfAccount('6979222', '888', 'acc-1')
      let resolveDeliveryRead!: (value: unknown) => void
      const featSpy2 = vi.spyOn(apiClient, 'feature').mockImplementation(method => {
        if (method === 'sendComposedDouyuMessage') {
          return Promise.resolve({
            ok: true,
            value: { status: 'waiting-user', message: '发送结果未确认', nextAllowedAt: null, deliveryId: 'del-race-1', detail: { awaitingRoomEcho: true, reason: 'gateway-closed-after-dispatch' } },
          }) as never
        }
        if (method === 'getDouyuDelivery') return new Promise(done => { resolveDeliveryRead = done }) as never
        return Promise.resolve({ ok: true, value: null }) as never
      })
      const onRaceReject = vi.fn()
      const onRaceUncertain = vi.fn()
      await session.submitDouyuSend({
        accountId: 'acc-1', room: '6979222', rawText: '竞态不误撤', displayText: '竞态不误撤', user: '浮影Fying', mode: 'message',
        onUncertain: onRaceUncertain, onRejected: onRaceReject,
      })
      // Transient uid=null with same accountId MUST NOT invalidate Douyu session or retract awaiting-echo message!
      session.setDouyuSelfAccount('6979222', null, 'acc-1')
      expect(session.chatHistory()).toMatchObject([{ text: '竞态不误撤', optimistic: true }])
      // Before getDouyuDelivery resolves, douyu-delivery push confirms observation (danmaku itself not yet arrived).
      for (const listener of featureListeners) {
        listener({
          topic: 'douyu-delivery',
          data: { id: 'del-race-1', accountId: 'acc-1', room: '6979222', sentAt: clock, deadlineAt: clock + 5_000, gateway: 'unknown', roomEcho: 'observed', observedAt: clock + 100, messageId: 'dy-race-msg-1' },
        })
      }
      // Now stale in-flight getDouyuDelivery returns pending with an earlier deadline -> MUST be ignored!
      resolveDeliveryRead({
        ok: true,
        value: { id: 'del-race-1', accountId: 'acc-1', room: '6979222', sentAt: clock, deadlineAt: clock + 1_000, gateway: 'unknown', roomEcho: 'pending', observedAt: null, messageId: null },
      })
      await Promise.resolve()
      clock += 20_000
      vi.advanceTimersByTime(20_000)
      await Promise.resolve()
      expect(onRaceUncertain).not.toHaveBeenCalled()
      expect(onRaceReject).not.toHaveBeenCalled()
      expect(session.snapshot.notices.filter(n => n.text.includes('发送结果未确认'))).toHaveLength(0)
      expect(session.chatHistory()).toMatchObject([{ text: '竞态不误撤', selfSent: true }])
      expect(session.chatHistory()[0]?.optimistic).toBeUndefined()
      featSpy2.mockRestore()

      // --- 6) Regression: Bilibili transient uid=null read MUST NOT invalidate session, cooldown or in-flight optimistic send ---
      session.connectDanmaku('bilibili:600001')
      const biliSub2 = StubDanmakuSubscription.instances.at(-1)!
      biliSub2.emit('state', { room: 'bilibili:600001', state: 'connected' })
      session.setBilibiliSelfAccount('bilibili:600001', '42001', false)
      session.syncBilibiliCooldown(clock + 10_000)
      let resolveBiliRace!: (value: unknown) => void
      const biliSpy2 = vi.spyOn(apiClient, 'sendPlatformMessage').mockReturnValueOnce(new Promise(done => { resolveBiliRace = done }) as never)
      const onBiliRaceReject = vi.fn()
      const biliRacePromise = session.submitBilibiliSend({
        room: 'bilibili:600001', expectedUid: '42001', nickname: 'B站号', text: '瞬态刷新保护', displayText: '瞬态刷新保护', onRejected: onBiliRaceReject,
      })
      // Transient unavailable account read sets uid=null while in-flight.
      session.setBilibiliSelfAccount('bilibili:600001', null, true)
      expect(session.isPlatformSendPending('bilibili')).toBe(true)
      expect(session.bilibiliNextAllowedAt).toBe(clock + 10_000)
      expect(session.chatHistory()).toMatchObject([{ text: '瞬态刷新保护', optimistic: true }])
      // Send fails -> MUST still retract, alert in top-right, and restore draft!
      resolveBiliRace({ ok: true, value: { status: 'failed', message: '瞬态期间失败', nextAllowedAt: null } })
      await biliRacePromise
      expect(onBiliRaceReject).toHaveBeenCalledOnce()
      expect(session.snapshot.notices.some(n => n.kind === 'warn' && n.text === '瞬态期间失败')).toBe(true)
      expect(session.chatHistory()).toHaveLength(0)
      biliSpy2.mockRestore()
    } finally {
      featureSubSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('renders 0ms optimistic danmaku in the selected color and forwards color for Bilibili and Huya sends', async () => {
    const { session } = await makeSession()
    session.connectDanmaku('bilibili:600001')
    StubDanmakuSubscription.instances.at(-1)!.emit('state', { room: 'bilibili:600001', state: 'connected' })
    const biliSpy = vi.spyOn(apiClient, 'sendPlatformMessage').mockResolvedValueOnce({
      ok: true,
      value: { status: 'accepted', message: 'ok', nextAllowedAt: null, messageId: 'bili-color-1' },
    })
    await session.submitBilibiliSend({
      room: 'bilibili:600001',
      expectedUid: '42001',
      nickname: 'B站彩字',
      text: '青色测试',
      displayText: '青色测试',
      color: 65532,
    })
    expect(biliSpy).toHaveBeenCalledWith(expect.objectContaining({
      room: 'bilibili:600001',
      text: '青色测试',
      color: 65532,
    }))
    expect(session.chatHistory()).toMatchObject([{ text: '青色测试', color: '#00fffc' }])
    biliSpy.mockRestore()

    session.connectDanmaku('huya:660000')
    StubDanmakuSubscription.instances.at(-1)!.emit('state', { room: 'huya:660000', state: 'connected' })
    const huyaSpy = vi.spyOn(apiClient, 'sendHuyaMessage').mockResolvedValueOnce({
      ok: true,
      value: { status: 'accepted', message: '', nextAllowedAt: null, accountEpoch: 1, echoKey: 'ek-color-1' },
    })
    await session.submitHuyaSend({
      room: 'huya:660000',
      expectedUid: '54321',
      expectedEpoch: 1,
      nickname: '虎牙彩字',
      text: '荧光绿测试',
      color: 0x66ff99,
    })
    expect(huyaSpy).toHaveBeenCalledWith(expect.objectContaining({
      room: 'huya:660000',
      text: '荧光绿测试',
      color: 0x66ff99,
    }))
    expect(session.chatHistory()).toMatchObject([{ text: '荧光绿测试', color: '#66ff99' }])
    huyaSpy.mockRestore()
  })

  it('freezes danmaku on the media timeline during commentary Pause-to-Rewind without releasing early, while normal user pause still releases', async () => {
    let mono = 10_000
    const engine = new MediaEngine()
    const session = new Session({
      engine,
      storage: memoryStorage(),
      createSampler: () => null,
      monotonicNow: () => mono,
      measureFrames: async req => {
        const residual = req.fresh ? 0 : -1.0 // commentary leads by 1.0s -> Pause-to-Rewind pauses commentary
        const total = req.appliedOffsetSeconds + residual
        return {
          samples: { official: 24, commentary: 24 },
          estimate: {
            status: 'ok',
            residualSeconds: residual,
            totalOffsetSeconds: total,
            direction: 'commentary',
            rewindSeconds: Math.abs(total),
            confidence: 0.96,
            officialAnchorSpread: 0.01,
            commentaryAnchorSpread: 0.01,
            officialEvents: 24,
            commentaryEvents: 24,
          },
        }
      },
    })
    sessions.push(session)

    await session.loadSource('official', { ...descriptor(), label: '官方流' })
    await session.loadSource('commentary', { ...descriptor(), label: '解说流' })
    primeMediaElement(engine.element('official'), { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 100 })
    primeMediaElement(engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 100 })
    await session.setPlaying(true)

    // Enqueue a future danmaku message at live edge 100, then rewind playhead to 98 so it sits 2s in the future.
    session.pushDanmaku({ text: '防剧透弹幕', user: '观众', color: '#fff' })
    primeMediaElement(engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 100, currentTime: 98 })
    expect(session.drainDanmaku()).toEqual([])

    let drainedDuringHold: number | null = null
    vi.spyOn(session.autoSync as unknown as { sleep(ms: number): Promise<void> }, 'sleep').mockImplementation(async ms => {
      mono += ms
      for (const role of ['official', 'commentary'] as const) {
        const v = engine.element(role)
        if (!v.paused) {
          primeMediaElement(v, { duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: v.currentTime + ms / 1000 })
        }
      }
      if (session.flush().autoSync.holdingRole === 'commentary' && drainedDuringHold === null) {
        expect(engine.element('commentary').paused).toBe(true)
        // Must stay frozen (NOT call releaseAll() and dump future spoiler messages!).
        drainedDuringHold = session.drainDanmaku().length
      }
    })

    const res = await session.syncNow()
    expect(res.phase, JSON.stringify(res)).toBe('done')
    expect(drainedDuringHold).toBe(0)
    expect(session.chatHistory()).toHaveLength(0)

    // After resuming and advancing commentary to 100.5, the queued message releases cleanly on schedule.
    primeMediaElement(engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: 100.5 })
    expect(session.drainDanmaku()).toMatchObject([{ text: '防剧透弹幕' }])

    // Contrast: normal user pause STILL releases queued danmaku immediately as before.
    session.pushDanmaku({ text: '手动暂停弹幕', user: '观众', color: '#fff' })
    primeMediaElement(engine.element('commentary'), { duration: Infinity, seekableStart: 0, seekableEnd: 120, currentTime: 99 })
    await session.setPlaying(false)
    expect(session.drainDanmaku()).toMatchObject([{ text: '手动暂停弹幕' }])
  })
})
