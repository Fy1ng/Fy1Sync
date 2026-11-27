import { afterEach, expect, it, vi } from 'vitest'
import { BilibiliRoomMetrics, bilibiliWatchEvidenceStatus, summarizeBilibiliRoom } from './bilibiliRoomInsights'
import { parseBilibiliEmotePackages, readBilibiliEmoteCatalog } from './bilibiliEmotes'
import { readBilibiliRoomIdentity } from './bilibiliWeb'
import { parseBilibiliRoomEvent, type BilibiliChatMessage, type BilibiliCountSignal } from '../danmaku/bilibiliEvents'
import { parseJsonPreservingUnsafeIntegers } from '../../src/core/bilibiliMetadata'
import { bilibiliReplay, bilibiliReplayAt as checkedAt, bilibiliReplayRoom as canonical } from '../danmaku/bilibiliReplayFixture'
import { safeFetch } from '../safeFetch'

vi.mock('../safeFetch', () => ({ safeFetch: vi.fn() }))
afterEach(() => vi.resetAllMocks())

it('keeps latest pushes per room and excludes gifts and SC from the local text count', () => {
  const room = `bilibili:${canonical}`
  const metrics = new BilibiliRoomMetrics()
  const watched = parseBilibiliRoomEvent(bilibiliReplay.watched, canonical, checkedAt) as BilibiliCountSignal
  metrics.observe(watched)
  metrics.observe({ ...watched, receivedAt: checkedAt - 1, count: 99 })
  const messages = [bilibiliReplay.text, bilibiliReplay.inline, bilibiliReplay.gift, bilibiliReplay.superChat]
    .map(raw => parseBilibiliRoomEvent(raw, canonical, checkedAt) as BilibiliChatMessage)
  messages.push({ ...messages[0]!, room: 'bilibili:123457' })
  expect(summarizeBilibiliRoom({ room, messages, rate: { receivedLastMinute: 2 }, capacity: 10_000, truncated: false, checkedAt }, metrics.read(room)))
    .toMatchObject({ messages: 2, users: 1, superChats: 1, superChatYuan: 30, metrics: { watched: { count: 1024, checkedAt } } })
  expect(metrics.read('bilibili:123457')).toEqual({})
  expect(metrics.read(room).likes).toBeUndefined()
})

function respond(body: unknown): void {
  vi.mocked(safeFetch).mockResolvedValueOnce({
    response: new Response(JSON.stringify(body)),
    finalUrl: new URL('https://api.live.bilibili.com/'),
  })
}

it('binds short rooms to the canonical room and leaves personal watch fields unknown', async () => {
  respond({ code: 0, data: { room_id: 123456, short_id: 6, uid: 111, live_status: 1, live_time: checkedAt / 1000 } })
  const identity = await readBilibiliRoomIdentity('6')
  expect(identity).toEqual({ room: canonical, anchorUid: '111', live: true, liveStartedAt: checkedAt })
  expect(bilibiliWatchEvidenceStatus(identity, 'test-slot', checkedAt)).toMatchObject({
    room: canonical, accountRef: 'test-slot', reason: 'no-verified-reader', todaySeconds: null,
    cumulativeSeconds: null, watchTaskProgress: null, liveStartedAt: checkedAt,
  })
  expect(bilibiliWatchEvidenceStatus(identity, null, checkedAt)).toMatchObject({ accountRef: null, reason: 'login-required' })
  expect(bilibiliWatchEvidenceStatus({ room: '123457', live: false }, 'other-slot', checkedAt)).toMatchObject({
    room: '123457', accountRef: 'other-slot', reason: 'session-unconfirmed', liveStartedAt: null, watchTaskProgress: null,
  })
  respond({ code: 0, data: { room_id: 123456, short_id: 7, live_status: 1 } })
  await expect(readBilibiliRoomIdentity('6')).rejects.toThrow('未返回可核对')
})

it('uses native catalog labels and assets while leaving account send permission unverified', async () => {
  const packages = [{ pkg_name: '目录', emoticons: [
    { emoticon_id: 7, emoji: '[图]', url: '//i0.hdslb.com/bfs/emote/a.png', unlock_need_level: 5 },
    { emoji: '[外链]', url: 'https://external.test/bfs/emote/a.png' },
  ] }]
  const emotes = parseBilibiliEmotePackages(packages)[0]?.emotes
  expect(emotes).toEqual([{ id: '7', text: '[图]', url: 'https://i0.hdslb.com/bfs/emote/a.png', requiredMedalLevel: 5 }])
  const typedPackages = parseBilibiliEmotePackages([
    { pkg_name: '通用表情', pkg_type: 3, emoticons: [{ emoticon_id: 1, emoji: '[dog]', url: 'https://i0.hdslb.com/bfs/emote/dog.png', perm: 1 }] },
    { pkg_name: '房间表情', pkg_type: 2, emoticons: [{ emoticon_id: 2, emoji: '点赞', url: 'https://i0.hdslb.com/bfs/emote/like.png', emoticon_unique: 'room_123_2', perm: 0, unlock_need_level: 3 }] },
  ])
  expect(typedPackages).toEqual([
    { name: '通用表情', pkgType: 3, emotes: [{ id: '1', text: '[dog]', url: 'https://i0.hdslb.com/bfs/emote/dog.png', requiredMedalLevel: undefined, unlocked: true }] },
    { name: '房间表情', pkgType: 2, emotes: [{ id: '2', text: '点赞', url: 'https://i0.hdslb.com/bfs/emote/like.png', requiredMedalLevel: 3, unique: 'room_123_2', unlocked: false }] },
  ])
  respond({ code: 0, data: { data: packages } })
  await expect(readBilibiliEmoteCatalog(canonical, 'test-slot', async () => 'fixture=1')).resolves.toMatchObject({
    sendPermission: 'unverified', accountRef: 'test-slot', room: canonical, packages: [{ name: '目录', emotes }],
  })
  respond({ code: -101 })
  await expect(readBilibiliEmoteCatalog(canonical, 'test-slot', async () => '')).rejects.toMatchObject({ code: 'login-required' })
  const signal = AbortSignal.abort()
  await expect(readBilibiliEmoteCatalog(canonical, 'test-slot', async () => '', signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(safeFetch).toHaveBeenCalledTimes(2)
})

it('preserves 64-bit Bilibili UIDs above Number.MAX_SAFE_INTEGER in DANMU_MSG JSON and nested extra JSON', () => {
  const bigUid = '349312345678901234'
  const rawJson = `{"cmd":"DANMU_MSG","info":[[0,1,25,16777215,1700000000000,0,0,"",0,0,0,"",0,{},{},{"extra":"{\\"id_str\\":\\"dmid_64\\",\\"user\\":{\\"uid\\":${bigUid}}}"}],"精准大号弹幕",[${bigUid},"大号观众",0],[]]}`
  const parsed = parseBilibiliRoomEvent(parseJsonPreservingUnsafeIntegers(rawJson), canonical, checkedAt) as BilibiliChatMessage
  expect(parsed).toMatchObject({
    bilibiliUid: bigUid,
    bilibiliDmid: 'dmid_64',
    text: '精准大号弹幕',
    username: '大号观众',
  })
})
