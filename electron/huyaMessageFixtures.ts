/** Disposable offline transports for Huya receive & send. Only the non-packaged offline E2E bootstrap can construct this fixture. */
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { HuyaTarsReader, HuyaTarsWriter } from '../server/platforms/huyaWup'
import type { NetworkWebSocketLike, WebSocketLike } from '../server/danmaku/types'
import type { HuyaDanmakuRoom } from '../server/platforms/huyaDanmaku'
import type { HuyaSliceClientDeps } from '../server/danmaku/huyaSliceClient'
import { encodeHuyaHeartbeat } from '../server/danmaku/huyaProtocol'
import fixtures from '../server/huya/fixtures/huya-send-fixtures.json'
import { HUYA_WS_CMD, HUYA_WS_UA } from '../server/huya/messageProtocol'
import type { HuyaSendCredentialSnapshot } from './cookies'
import type { PluginNetRequest, PluginNetResponse, PluginPlatformAuthStatus } from '../packages/plugin-sdk'

export const HUYA_FIXTURE_ROOM = '660000'
export const HUYA_FIXTURE_UID = 54321n
export const HUYA_FIXTURE_TOP_SID = 100001n
export const HUYA_FIXTURE_SUB_SID = 100002n
export const HUYA_FIXTURE_PRESENTER_UID = 100003n

export type HuyaSendFixtureScenario =
  | 'accepted'
  | 'verify-cookie-failed'
  | 'bind-phone'
  | 'rate-limited'
  | 'platform-rejected'
  | 'room-locked'
  | 'missing-channel'
  | 'unverified-cookie'
  | 'unknown'
  | 'logged-out'
  | 'hold-after-verify'

export interface HuyaFixtureSentRecord {
  room: string
  text: string
  uid: string
  topSid: string
  subSid: string
  presenterUid: string
  requestId: number
  verifiedCookie: boolean
}

const SCENARIOS: readonly HuyaSendFixtureScenario[] = [
  'accepted',
  'verify-cookie-failed',
  'bind-phone',
  'rate-limited',
  'platform-rejected',
  'room-locked',
  'missing-channel',
  'unverified-cookie',
  'unknown',
  'logged-out',
  'hold-after-verify',
]

const SYNTHETIC_COOKIE = 'udb_uid=54321; udb_biztoken=synthetic-offline-only; guid=synthetic-offline-guid'
const SLICE_URL = 'https://slice.offline.huya.com/chat'
const DATA_URI = 514_595
const PADDING_URI = 1_024_547
const HUYA_HEARTBEAT_FRAME = encodeHuyaHeartbeat()

function makeSlicePaddingPacket(): Uint8Array {
  const packet = Buffer.alloc(18)
  packet.writeUInt16LE(18, 8)
  packet.writeUInt32LE(8, 10)
  packet.writeUInt32LE(PADDING_URI, 14)
  return new Uint8Array(packet)
}

function encodeOfflineEchoPushBody(content: string, messageId: string, numericMsgId: bigint): Buffer {
  const notice = new HuyaTarsWriter()
  notice.head(0, 10)
  notice.int64(0, HUYA_FIXTURE_UID)
  notice.string(2, '离线虎牙测试账号')
  notice.head(0, 11)
  notice.int64(1, HUYA_FIXTURE_TOP_SID)
  notice.int64(2, HUYA_FIXTURE_SUB_SID)
  notice.string(3, content)
  // Distinct broadcast-only format/bullet color (0xff6600) so E2E verifies real echo settlement (never satisfied by white optimistic items).
  notice.head(5, 10)
  notice.int(0, 0xff6600)
  notice.head(0, 11)
  notice.head(6, 10)
  notice.int(0, 0xff6600)
  notice.head(0, 11)
  notice.int64(11, HUYA_FIXTURE_PRESENTER_UID)
  notice.string(20, messageId)

  const push = new HuyaTarsWriter()
  push.int(0, 0)
  push.int(1, 1400)
  push.bytes(2, notice.finish())
  push.int64(5, numericMsgId)
  return push.finish()
}

function encodeOfflineCdnwsEchoFrame(pushBody: Buffer): Uint8Array {
  const cmd = new HuyaTarsWriter()
  cmd.int(0, 7)
  cmd.bytes(1, pushBody)
  return new Uint8Array(cmd.finish())
}

function encodeOfflineSliceEchoPacket(pushBody: Buffer, sequence: number): Uint8Array {
  const compressed = deflateSync(pushBody)
  const block = Buffer.alloc(19 + compressed.length)
  block.set([200, 0, 3])
  block.writeUInt16LE(4000, 3)
  block.writeUInt16LE(1, 5)
  block.writeUInt32LE(sequence, 7)
  block.writeUInt16LE(48, 11)
  block.writeUInt16LE(compressed.length, 13)
  block.set(compressed, 15)

  const packet = Buffer.alloc(18 + block.length)
  packet.writeUInt16LE(packet.length, 8)
  packet.writeUInt32LE(packet.length - 10, 10)
  packet.writeUInt32LE(DATA_URI, 14)
  packet.set(block, 18)
  return new Uint8Array(packet)
}

function encodeOfflineChatSignalResponse(presenterUid: bigint, nowMs: number): Uint8Array {
  const wsTime = Math.max(1, Math.floor(nowMs / 1000)).toString(16)
  const auth = `wsSecret=${'a'.repeat(32)}&wsTime=${wsTime}`

  const tRsp = new HuyaTarsWriter()
  tRsp.head(0, 10)
  tRsp.int64(0, presenterUid)
  tRsp.string(1, `chat-${presenterUid}`)
  tRsp.int(2, 2)
  tRsp.string(3, auth)
  tRsp.int(4, 300)
  tRsp.string(5, 'slice.offline.huya.com/huyalive')
  tRsp.string(6, String(HUYA_FIXTURE_TOP_SID))
  tRsp.string(7, String(HUYA_FIXTURE_SUB_SID))
  tRsp.head(0, 11)

  const code = new HuyaTarsWriter()
  code.int(0, 0)

  const map = new HuyaTarsWriter()
  map.head(0, 8)
  map.int(0, 2)
  map.string(0, '')
  map.bytes(1, code.finish())
  map.string(0, 'tRsp')
  map.bytes(1, tRsp.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, 'mediaui')
  packet.string(6, 'getP2PStreamInfo')
  packet.bytes(7, map.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function readOutgoingWupTarget(data: Uint8Array): { servant?: string; func?: string } {
  if (data.byteLength < 4) return {}
  const advertised = Buffer.from(data.buffer, data.byteOffset, 4).readUInt32BE()
  if (advertised !== data.byteLength) return {}
  const reader = new HuyaTarsReader(data.subarray(4), 262_144)
  let servant: string | undefined
  let func: string | undefined
  while (!reader.done) {
    const [tag, type] = reader.head()
    if (tag === 5) servant = reader.string(type)
    else if (tag === 6) func = reader.string(type)
    else reader.skip(type)
  }
  return { servant, func }
}

function encodeOfflineOnTvNonePanel(): Uint8Array {
  const panel = new HuyaTarsWriter()
  panel.head(0, 10)
  panel.int(0, 0)
  panel.head(0, 11)

  const code = new HuyaTarsWriter()
  code.int(0, 0)

  const payload = new HuyaTarsWriter()
  payload.head(0, 8)
  payload.int(0, 2)
  payload.string(0, '')
  payload.bytes(1, code.finish())
  payload.string(0, 'tRsp')
  payload.bytes(1, panel.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 1)
  packet.string(5, 'revenueui')
  packet.string(6, 'getOnTVPanel')
  packet.bytes(7, payload.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  return new Uint8Array(Buffer.concat([len, body]))
}

function encodeHeartbeatResponse(): Uint8Array {
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, 0)
  packet.string(5, 'onlineui')
  packet.string(6, 'OnUserHeartBeat')
  packet.bytes(7, new Uint8Array())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.WUP_RSP)
  cmd.bytes(1, Buffer.concat([len, body]))
  return new Uint8Array(cmd.finish())
}

function encodeVerifyCookieRsp(validate: number): Uint8Array {
  const body = new HuyaTarsWriter()
  body.int(0, validate)
  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
  cmd.bytes(1, body.finish())
  return new Uint8Array(cmd.finish())
}

function encodeSendMessageRsp(requestId: number, status: number, toast: string, content: string, messageId = 'huya-offline-msg-1'): Uint8Array {
  const rspBody = new HuyaTarsWriter()
  rspBody.head(0, 10)
  rspBody.int(0, status)
  rspBody.head(1, 10)
  rspBody.head(0, 10)
  rspBody.int64(0, HUYA_FIXTURE_UID)
  rspBody.string(2, '离线虎牙测试账号')
  rspBody.head(0, 11)
  rspBody.int64(1, HUYA_FIXTURE_TOP_SID)
  rspBody.int64(2, HUYA_FIXTURE_SUB_SID)
  rspBody.string(3, content)
  rspBody.int64(11, HUYA_FIXTURE_PRESENTER_UID)
  rspBody.string(20, messageId)
  rspBody.head(0, 11)
  rspBody.string(2, toast)
  rspBody.head(0, 11)

  const rpcCode = new HuyaTarsWriter()
  rpcCode.int(0, 0)

  const map = new HuyaTarsWriter()
  map.head(0, 8)
  map.int(0, 2)
  map.string(0, '')
  map.bytes(1, rpcCode.finish())
  map.string(0, 'tRsp')
  map.bytes(1, rspBody.finish())

  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, requestId)
  packet.string(5, 'liveui')
  packet.string(6, 'sendMessage')
  packet.bytes(7, map.finish())
  packet.int(8, 0)
  for (const tag of [9, 10]) { packet.head(tag, 8); packet.int(0, 0) }
  const body = packet.finish()
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length + 4)
  const wup = Buffer.concat([length, body])

  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.WUP_RSP)
  cmd.bytes(1, wup)
  return new Uint8Array(cmd.finish())
}

interface ParsedOutgoingFrame {
  cmd: number
  md5?: string
  wup?: Uint8Array
  verify?: { uid?: bigint; ua?: string; cookie?: string; guid?: string }
  wupPacket?: {
    version?: bigint
    requestId?: number
    servant?: string
    func?: string
    tReq?: { uid?: bigint; topSid?: bigint; subSid?: bigint; content?: string; presenterUid?: bigint }
  }
}

/** Strict wire inspection of outgoing TARS/WUP frames (including MD5, UserId, and distinct channel IDs). */
function parseOutgoingFrame(data: Uint8Array): ParsedOutgoingFrame {
  const outer = new HuyaTarsReader(data, 262_144)
  let cmd = -1
  let body: Uint8Array | undefined
  let md5: string | undefined
  while (!outer.done) {
    const [tag, type] = outer.head()
    if (tag === 0) cmd = Number(outer.int(type))
    else if (tag === 1) body = outer.bytes(type)
    else if (tag === 6) md5 = outer.string(type)
    else outer.skip(type)
  }
  if (cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ && body) {
    const reader = new HuyaTarsReader(body, 262_144)
    const verify: ParsedOutgoingFrame['verify'] = {}
    while (!reader.done) {
      const [tag, type] = reader.head()
      if (tag === 0) verify.uid = reader.int(type)
      else if (tag === 1) verify.ua = reader.string(type)
      else if (tag === 2) verify.cookie = reader.string(type)
      else if (tag === 3) verify.guid = reader.string(type)
      else reader.skip(type)
    }
    return { cmd, verify }
  }
  if (cmd !== HUYA_WS_CMD.WUP_REQ || !body || body.length < 4) return { cmd, md5 }
  const advertisedLength = Buffer.from(body.subarray(0, 4)).readUInt32BE()
  if (advertisedLength !== body.length) throw new Error('Invalid outgoing WUP length prefix')
  const packet = new HuyaTarsReader(body.subarray(4), 262_144)
  let version: bigint | undefined
  let requestId: number | undefined
  let servant: string | undefined
  let func: string | undefined
  let payload: Uint8Array | undefined
  while (!packet.done) {
    const [tag, type] = packet.head()
    if (tag === 1) version = packet.int(type)
    else if (tag === 4) requestId = Number(packet.int(type))
    else if (tag === 5) servant = packet.string(type)
    else if (tag === 6) func = packet.string(type)
    else if (tag === 7) payload = packet.bytes(type)
    else packet.skip(type)
  }
  const wupPacket: NonNullable<ParsedOutgoingFrame['wupPacket']> = { version, requestId, servant, func }
  if (payload && servant === 'liveui' && func === 'sendMessage') {
    const map = new HuyaTarsReader(payload, 262_144)
    map.head()
    const count = map.size()
    for (let index = 0; index < count; index++) {
      map.head()
      const key = map.string(6)
      const [, valueType] = map.head()
      const value = map.bytes(valueType)
      if (key !== 'tReq') continue
      const req = new HuyaTarsReader(value, 262_144)
      req.head()
      const tReq: NonNullable<NonNullable<ParsedOutgoingFrame['wupPacket']>['tReq']> = {}
      while (!req.done) {
        const [tag, type] = req.head()
        if (type === 11) break
        if (tag === 0 && type === 10) {
          while (!req.done) {
            const [uTag, uType] = req.head()
            if (uType === 11) break
            if (uTag === 0) tReq.uid = req.int(uType)
            else req.skip(uType)
          }
        } else if (tag === 1) tReq.topSid = req.int(type)
        else if (tag === 2) tReq.subSid = req.int(type)
        else if (tag === 3) tReq.content = req.string(type)
        else if (tag === 8) tReq.presenterUid = req.int(type)
        else req.skip(type)
      }
      wupPacket.tReq = tReq
    }
  }
  return { cmd, md5, wup: body, wupPacket }
}

export class HuyaMessageFixtures {
  enabled = false
  private scenario: HuyaSendFixtureScenario = 'accepted'
  private sent: HuyaFixtureSentRecord[] = []
  private pendingVerifyReleases: Array<() => void> = []
  private readonly receiveBroadcasts = new Set<(frame: Uint8Array) => void>()
  private readonly sliceBroadcasts = new Set<(chunk: Uint8Array) => void>()
  private echoSeq = 0
  private credRevision = 1
  private readonly now: () => number

  private identityReads = 0
  private roomPageReads = 0
  private sendCookieReads = 0
  private sendSocketOpens = 0
  private verifyRequests = 0
  private receiveSocketOpens = 0
  private receiveHeartbeats = 0
  private sliceSignalRequests = 0
  private sliceStreamOpens = 0
  private onTvPanelReads = 0

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  private resetSendCounters(): void {
    this.sent = []
    this.pendingVerifyReleases = []
    this.identityReads = 0
    this.roomPageReads = 0
    this.sendCookieReads = 0
    this.sendSocketOpens = 0
    this.verifyRequests = 0
  }

  enable(scenario: HuyaSendFixtureScenario): void {
    if (!SCENARIOS.includes(scenario)) throw new Error('Invalid Huya send fixture')
    this.enabled = true
    this.scenario = scenario
    this.credRevision += 1
    this.resetSendCounters()
  }

  disable(): void {
    this.enabled = false
    this.credRevision += 1
    this.resetSendCounters()
  }

  releasePendingVerify(): number {
    const callbacks = this.pendingVerifyReleases.splice(0)
    for (const release of callbacks) release()
    return callbacks.length
  }

  // ---- Receive-side offline fixtures (always active in offlineE2e, independent of send fixture enabled state) ----

  receiveRoom(room: string): HuyaDanmakuRoom {
    if (room !== HUYA_FIXTURE_ROOM) throw new Error('Unexpected offline Huya room')
    return {
      room: HUYA_FIXTURE_ROOM,
      presenterUid: HUYA_FIXTURE_PRESENTER_UID,
      topSid: HUYA_FIXTURE_TOP_SID,
      subSid: HUYA_FIXTURE_SUB_SID,
    }
  }

  /** Receive socket speaking real TARS registration (cmd 16->17) and heartbeat (OnUserHeartBeat) offline. */
  receiveSocket(): WebSocketLike {
    this.receiveSocketOpens++
    const listeners = new Map<string, Set<(event: any) => void>>()
    let closed = false
    const emit = (type: string, event: any) => {
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    const pushFrame = (frame: Uint8Array) => {
      if (!closed) emit('message', { data: frame })
    }
    this.receiveBroadcasts.add(pushFrame)
    queueMicrotask(() => { if (!closed) emit('open', {}) })
    return {
      send: data => {
        if (closed || !(data instanceof Uint8Array)) return
        if (Buffer.compare(data, HUYA_HEARTBEAT_FRAME) === 0) {
          this.receiveHeartbeats++
          queueMicrotask(() => { if (!closed) emit('message', { data: encodeHeartbeatResponse() }) })
          return
        }
        const parsed = parseOutgoingFrame(data)
        if (parsed.cmd === 16) {
          const rsp = new HuyaTarsWriter()
          rsp.int(0, 0)
          rsp.head(1, 9)
          rsp.int(0, 1)
          rsp.string(0, `chat:${HUYA_FIXTURE_PRESENTER_UID}`)
          const cmd = new HuyaTarsWriter()
          cmd.int(0, 17)
          cmd.bytes(1, rsp.finish())
          queueMicrotask(() => { if (!closed) emit('message', { data: new Uint8Array(cmd.finish()) }) })
          return
        }
        if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.wupPacket?.func === 'OnUserHeartBeat') {
          this.receiveHeartbeats++
          queueMicrotask(() => { if (!closed) emit('message', { data: encodeHeartbeatResponse() }) })
        }
      },
      close: () => { closed = true; listeners.clear(); this.receiveBroadcasts.delete(pushFrame) },
      addEventListener(type, listener) {
        let entries = listeners.get(type)
        if (!entries) { entries = new Set(); listeners.set(type, entries) }
        entries.add(listener)
      },
    }
  }

  /** Offline HuyaSliceClient transport (signature + HTTP stream feeding valid padding packets, zero network). */
  sliceDeps(): HuyaSliceClientDeps {
    return {
      requestSignal: async (presenterUid, signal) => {
        signal.throwIfAborted()
        if (presenterUid !== HUYA_FIXTURE_PRESENTER_UID) throw new Error('Unexpected offline Huya slice presenter')
        this.sliceSignalRequests++
        const issuedAt = this.now()
        return {
          url: SLICE_URL,
          host: 'slice.offline.huya.com',
          ttlSeconds: 300,
          issuedAt,
          expiresAt: issuedAt + 300_000,
          wsTime: '6ad3bc50',
        }
      },
      stream: async (url, _proxy, options) => {
        if (url !== SLICE_URL) throw new Error('Unexpected offline Huya slice stream URL')
        const signal = options.signal
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        this.sliceStreamOpens++
        options.onOpen?.()
        const padding = makeSlicePaddingPacket()
        await options.onChunk(padding)
        const pushSlice = (chunk: Uint8Array) => {
          if (!signal?.aborted) void Promise.resolve(options.onChunk(chunk)).catch(() => {})
        }
        this.sliceBroadcasts.add(pushSlice)
        try {
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
            if (signal?.aborted) { onAbort(); return }
            signal?.addEventListener('abort', onAbort, { once: true })
          })
        } finally {
          this.sliceBroadcasts.delete(pushSlice)
        }
        return { bytesRead: padding.byteLength, chunksRead: 1 }
      },
    }
  }

  /** Offline HuyaOnTvClient reader returning valid TARS `state = 0` (`none`) without network access. */
  onTvReadPanel = async (room: HuyaDanmakuRoom, signal: AbortSignal): Promise<Uint8Array> => {
    signal.throwIfAborted()
    if (room.room !== HUYA_FIXTURE_ROOM) throw new Error('Unexpected offline Huya OnTV room')
    this.onTvPanelReads++
    return encodeOfflineOnTvNonePanel()
  }

  // ---- Send-side offline fixtures (strictly fail-closed whenever this.enabled === false) ----

  header = async (url: string): Promise<string> => {
    if (!this.enabled) return ''
    if (url.startsWith('https://cdnws.api.huya.com/')) {
      this.sendCookieReads++
      if (this.scenario === 'logged-out' || this.scenario === 'unverified-cookie') return ''
      return SYNTHETIC_COOKIE
    }
    if (this.scenario === 'logged-out') return ''
    return SYNTHETIC_COOKIE
  }

  request: typeof fetch = async (input, init) => {
    if (!this.enabled) throw new Error('Offline Huya send fixture is disabled')
    const url = new URL(input instanceof Request ? input.url : String(input))
    if ((init?.method ?? 'GET') !== 'GET') throw new Error('Unexpected offline Huya method')
    if (url.href === 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin') {
      this.identityReads++
      return Response.json({ isLogined: true, uid: String(HUYA_FIXTURE_UID), userNick: '离线虎牙测试账号' })
    }
    if (url.href === `https://www.huya.com/${HUYA_FIXTURE_ROOM}`) {
      if (new Headers(init?.headers).has('cookie')) throw new Error('Room page request must not carry cookies')
      this.roomPageReads++
      if (this.scenario === 'room-locked') return new Response(fixtures.htmlRooms.locked)
      if (this.scenario === 'missing-channel') return new Response(fixtures.htmlRooms.missingSubSid)
      return new Response(fixtures.htmlRooms.normal)
    }
    throw new Error('Unexpected offline Huya target')
  }

  socket(): WebSocketLike {
    if (!this.enabled) throw new Error('Offline Huya send fixture is disabled')
    this.sendSocketOpens++
    const listeners = new Map<string, Set<(event: any) => void>>()
    let closed = false
    let verifiedCookie = false
    const emit = (type: string, event: any) => {
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    queueMicrotask(() => { if (!closed) emit('open', {}) })
    return {
      send: data => {
        if (closed || !(data instanceof Uint8Array) || this.sent.length >= 16) return
        const parsed = parseOutgoingFrame(data)
        if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
          const v = parsed.verify
          if (!v || v.uid !== HUYA_FIXTURE_UID || v.ua !== HUYA_WS_UA
            || !v.cookie?.includes('udb_uid=54321') || !v.cookie?.includes('udb_biztoken=synthetic-offline-only')
            || v.guid !== 'synthetic-offline-guid') {
            throw new Error('Invalid outgoing VerifyCookieReq frame')
          }
          this.verifyRequests++
          verifiedCookie = true
          const validate = this.scenario === 'verify-cookie-failed' ? 1 : 0
          const reply = () => {
            if (!closed) emit('message', { data: encodeVerifyCookieRsp(validate) })
          }
          if (this.scenario === 'hold-after-verify') {
            this.pendingVerifyReleases.push(reply)
          } else {
            queueMicrotask(reply)
          }
          return
        }
        if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.wup && parsed.wupPacket) {
          const expectedMd5 = createHash('md5').update(parsed.wup).digest('hex')
          const pkt = parsed.wupPacket
          const req = pkt.tReq
          if (!verifiedCookie
            || parsed.md5 !== expectedMd5
            || pkt.version !== 3n
            || pkt.servant !== 'liveui'
            || pkt.func !== 'sendMessage'
            || !pkt.requestId
            || !req
            || req.uid !== HUYA_FIXTURE_UID
            || req.topSid !== HUYA_FIXTURE_TOP_SID
            || req.subSid !== HUYA_FIXTURE_SUB_SID
            || req.presenterUid !== HUYA_FIXTURE_PRESENTER_UID
            || !req.content) {
            throw new Error('Invalid outgoing SendMessageReq frame')
          }
          this.sent.push({
            room: HUYA_FIXTURE_ROOM,
            text: req.content,
            uid: String(req.uid),
            topSid: String(req.topSid),
            subSid: String(req.subSid),
            presenterUid: String(req.presenterUid),
            requestId: pkt.requestId,
            verifiedCookie,
          })
          if (this.scenario === 'unknown') {
            queueMicrotask(() => { if (!closed) emit('close', { code: 1006, reason: '' }) })
            return
          }
          const status = this.scenario === 'bind-phone' ? 905
            : this.scenario === 'rate-limited' ? 1001
              : this.scenario === 'platform-rejected' ? 1002
                : 0
          const toast = this.scenario === 'rate-limited' ? '发言太频繁，请稍后再试'
            : this.scenario === 'platform-rejected' ? '发送受限'
              : ''
          const seq = ++this.echoSeq
          const messageId = `huya-offline-msg-${seq}`
          const sentContent = req.content!
          queueMicrotask(() => {
            if (!closed) emit('message', { data: encodeSendMessageRsp(pkt.requestId!, status, toast, sentContent, messageId) })
            if (status === 0 && !toast) {
              // Emit the matching uri 1400 echo with identical tag 20 over BOTH offline cdnws and slice transports.
              const pushBody = encodeOfflineEchoPushBody(sentContent, messageId, BigInt(90_000 + seq))
              const wsFrame = encodeOfflineCdnwsEchoFrame(pushBody)
              const slicePacket = encodeOfflineSliceEchoPacket(pushBody, 100 + seq)
              for (const deliver of [...this.receiveBroadcasts]) deliver(wsFrame)
              for (const deliver of [...this.sliceBroadcasts]) deliver(slicePacket)
            }
          })
        }
      },
      close() { closed = true; listeners.clear() },
      addEventListener(type, listener) {
        let entries = listeners.get(type)
        if (!entries) { entries = new Set(); listeners.set(type, entries) }
        entries.add(listener)
      },
    }
  }

  /** Protocol-boundary auth & network helpers for the real `fy1.platform-huya` plugin worker. */

  pluginCredentialRevision(): number {
    return this.credRevision
  }

  pluginAuthRevision(): { readonly revision: string; readonly busy: boolean } {
    return { revision: String(this.credRevision), busy: false }
  }

  pluginAuthStatus(): PluginPlatformAuthStatus {
    const loggedIn = this.enabled && this.scenario !== 'logged-out'
    const scopeUntrusted = loggedIn && this.scenario === 'unverified-cookie'
    return {
      platform: 'huya',
      loggedIn,
      busy: false,
      revision: String(this.credRevision),
      ...(loggedIn ? { uid: String(HUYA_FIXTURE_UID), nickname: '离线虎牙测试账号' } : {}),
      expiresAt: null,
      ...(scopeUntrusted ? { scopeUntrusted: true, missingCredentialFields: ['cookie_scope'] } : {}),
    }
  }

  async pluginCredentialSnapshot(scope?: string): Promise<HuyaSendCredentialSnapshot> {
    if (!this.enabled || this.scenario === 'logged-out') {
      return {
        checkLoginHeader: '',
        sendHeader: '',
        hasCheckAuth: false,
        hasSendAuth: false,
        scopeTrusted: false,
        cookieUid: null,
        expiresAtMs: null,
        credentialRevision: this.credRevision,
        fileRevision: this.credRevision,
      }
    }
    const checkLoginHeader = await this.header('https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin')
    if (scope === 'check') {
      return {
        checkLoginHeader,
        sendHeader: '',
        hasCheckAuth: Boolean(checkLoginHeader),
        hasSendAuth: false,
        scopeTrusted: false,
        cookieUid: String(HUYA_FIXTURE_UID),
        expiresAtMs: null,
        credentialRevision: this.credRevision,
        fileRevision: this.credRevision,
      }
    }
    const sendHeader = await this.header('https://cdnws.api.huya.com/')
    const hasSend = Boolean(sendHeader)
    return {
      checkLoginHeader,
      sendHeader,
      hasCheckAuth: Boolean(checkLoginHeader),
      hasSendAuth: hasSend,
      scopeTrusted: hasSend,
      cookieUid: String(HUYA_FIXTURE_UID),
      expiresAtMs: null,
      credentialRevision: this.credRevision,
      fileRevision: this.credRevision,
    }
  }

  receiveRoomHtml(room: string): string {
    this.receiveRoom(room)
    return `<!doctype html><html><body><script>var TT_ROOM_DATA = {"profileRoom":${HUYA_FIXTURE_ROOM},"topSid":${HUYA_FIXTURE_TOP_SID},"subSid":${HUYA_FIXTURE_SUB_SID},"state":"ON"}; var TT_PROFILE_INFO = {"uid":${HUYA_FIXTURE_PRESENTER_UID},"profileRoom":${HUYA_FIXTURE_ROOM}};</script></body></html>`
  }

  async pluginNetRequest(input: PluginNetRequest, signal: AbortSignal): Promise<PluginNetResponse | null> {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const url = new URL(input.url)
    const method = (input.method ?? 'GET').toUpperCase()
    if (url.href === `https://www.huya.com/${HUYA_FIXTURE_ROOM}` && method === 'GET') {
      const headers = input.headers ?? {}
      const hasAcceptLanguage = Object.keys(headers).some(k => k.toLowerCase() === 'accept-language')
      if (!hasAcceptLanguage) {
        return {
          status: 200,
          ok: true,
          url: input.url,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          bodyText: this.receiveRoomHtml(HUYA_FIXTURE_ROOM),
          dispatched: true,
        }
      }
      const res = await this.request(input.url, { method, headers })
      return {
        status: res.status,
        ok: res.ok,
        url: input.url,
        headers: { 'content-type': res.headers.get('content-type') ?? 'text/html; charset=utf-8' },
        bodyText: await res.text(),
        dispatched: true,
      }
    }
    if (url.href === 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin' && method === 'GET') {
      const res = await this.request(input.url, { method, headers: input.headers })
      return {
        status: res.status,
        ok: res.ok,
        url: input.url,
        headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
        bodyText: await res.text(),
        dispatched: true,
      }
    }
    if (url.origin === 'https://wup.huya.com' && method === 'POST') {
      const body = input.body instanceof Uint8Array
        ? input.body
        : ArrayBuffer.isView(input.body)
          ? new Uint8Array(input.body.buffer, input.body.byteOffset, input.body.byteLength)
          : null
      if (!body) return null
      const target = readOutgoingWupTarget(body)
      if (target.servant === 'mediaui' && target.func === 'getP2PStreamInfo') {
        this.sliceSignalRequests++
        return {
          status: 200,
          ok: true,
          url: input.url,
          headers: { 'content-type': 'application/octet-stream' },
          bodyText: '',
          bodyBytes: encodeOfflineChatSignalResponse(HUYA_FIXTURE_PRESENTER_UID, this.now()),
          dispatched: true,
        }
      }
      if (target.servant === 'revenueui' && target.func === 'getOnTVPanel') {
        const panelBytes = await this.onTvReadPanel(this.receiveRoom(HUYA_FIXTURE_ROOM), signal)
        return {
          status: 200,
          ok: true,
          url: input.url,
          headers: { 'content-type': 'application/octet-stream' },
          bodyText: '',
          bodyBytes: panelBytes,
          dispatched: true,
        }
      }
    }
    return null
  }

  openPluginSliceStream(url: string, signal: AbortSignal): AsyncIterable<Uint8Array> | null {
    const parsed = new URL(url)
    if (parsed.hostname !== 'slice.offline.huya.com') return null
    this.sliceStreamOpens++
    const broadcasts = this.sliceBroadcasts
    return {
      [Symbol.asyncIterator]() {
        const queue: Uint8Array[] = [makeSlicePaddingPacket()]
        let waiting: ((result: IteratorResult<Uint8Array>) => void) | null = null
        let closed = false
        const finish = () => {
          if (closed) return
          closed = true
          broadcasts.delete(pushChunk)
          signal.removeEventListener('abort', finish)
          const resolve = waiting
          waiting = null
          resolve?.({ value: undefined as unknown as Uint8Array, done: true })
        }
        const pushChunk = (chunk: Uint8Array) => {
          if (closed) return
          if (waiting) {
            const resolve = waiting
            waiting = null
            resolve({ value: chunk, done: false })
          } else {
            queue.push(chunk)
          }
        }
        broadcasts.add(pushChunk)
        if (signal.aborted) {
          finish()
        } else {
          signal.addEventListener('abort', finish, { once: true })
        }
        return {
          next(): Promise<IteratorResult<Uint8Array>> {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false })
            }
            if (closed) {
              return Promise.resolve({ value: undefined as unknown as Uint8Array, done: true })
            }
            return new Promise<IteratorResult<Uint8Array>>(resolve => {
              waiting = resolve
            })
          },
          return(): Promise<IteratorResult<Uint8Array>> {
            finish()
            return Promise.resolve({ value: undefined as unknown as Uint8Array, done: true })
          },
        }
      },
    }
  }

  /**
   * Unified `wss://cdnws.api.huya.com` offline socket for the real `fy1.platform-huya` worker.
   * Classifies receive (cmd 16 / heartbeat) vs send (VERIFY_COOKIE_REQ) on the first outgoing frame
   * so `receiveSocketOpens` and `sendSocketOpens` counters remain exact.
   */
  openPluginSocket(): NetworkWebSocketLike {
    const listeners = new Map<string, Set<(event: any) => void>>()
    let closed = false
    let openScheduled = false
    let mode: 'undecided' | 'receive' | 'send' = 'undecided'
    let verifiedCookie = false
    const emit = (type: string, event: any) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    }
    const pushReceiveFrame = (frame: Uint8Array) => {
      if (!closed) emit('message', { data: frame })
    }
    return {
      binaryType: 'arraybuffer',
      send: (data: string | ArrayBuffer | ArrayBufferView) => {
        if (closed || !(data instanceof Uint8Array)) return
        if (mode === 'undecided') {
          const isHeartbeat = Buffer.compare(data, HUYA_HEARTBEAT_FRAME) === 0
          const parsed = isHeartbeat ? null : parseOutgoingFrame(data)
          if (parsed?.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
            if (!this.enabled) {
              closed = true
              emit('error', { message: 'Offline Huya send fixture is disabled' })
              emit('close', { code: 1006, reason: '' })
              return
            }
            mode = 'send'
            this.sendSocketOpens++
          } else {
            mode = 'receive'
            this.receiveSocketOpens++
            this.receiveBroadcasts.add(pushReceiveFrame)
          }
        }
        if (mode === 'receive') {
          if (Buffer.compare(data, HUYA_HEARTBEAT_FRAME) === 0) {
            this.receiveHeartbeats++
            queueMicrotask(() => { if (!closed) emit('message', { data: encodeHeartbeatResponse() }) })
            return
          }
          const parsed = parseOutgoingFrame(data)
          if (parsed.cmd === 16) {
            const rsp = new HuyaTarsWriter()
            rsp.int(0, 0)
            rsp.head(1, 9)
            rsp.int(0, 1)
            rsp.string(0, `chat:${HUYA_FIXTURE_PRESENTER_UID}`)
            const cmd = new HuyaTarsWriter()
            cmd.int(0, 17)
            cmd.bytes(1, rsp.finish())
            queueMicrotask(() => { if (!closed) emit('message', { data: new Uint8Array(cmd.finish()) }) })
            return
          }
          if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.wupPacket?.func === 'OnUserHeartBeat') {
            this.receiveHeartbeats++
            queueMicrotask(() => { if (!closed) emit('message', { data: encodeHeartbeatResponse() }) })
          }
          return
        }
        if (this.sent.length >= 16) return
        const parsed = parseOutgoingFrame(data)
        if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
          const v = parsed.verify
          if (!v || v.uid !== HUYA_FIXTURE_UID || v.ua !== HUYA_WS_UA
            || !v.cookie?.includes('udb_uid=54321') || !v.cookie?.includes('udb_biztoken=synthetic-offline-only')
            || v.guid !== 'synthetic-offline-guid') {
            throw new Error('Invalid outgoing VerifyCookieReq frame')
          }
          this.verifyRequests++
          verifiedCookie = true
          const validate = this.scenario === 'verify-cookie-failed' ? 1 : 0
          const reply = () => {
            if (!closed) emit('message', { data: encodeVerifyCookieRsp(validate) })
          }
          if (this.scenario === 'hold-after-verify') {
            this.pendingVerifyReleases.push(reply)
          } else {
            queueMicrotask(reply)
          }
          return
        }
        if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.wup && parsed.wupPacket) {
          const expectedMd5 = createHash('md5').update(parsed.wup).digest('hex')
          const pkt = parsed.wupPacket
          const req = pkt.tReq
          if (!verifiedCookie
            || parsed.md5 !== expectedMd5
            || pkt.version !== 3n
            || pkt.servant !== 'liveui'
            || pkt.func !== 'sendMessage'
            || !pkt.requestId
            || !req
            || req.uid !== HUYA_FIXTURE_UID
            || req.topSid !== HUYA_FIXTURE_TOP_SID
            || req.subSid !== HUYA_FIXTURE_SUB_SID
            || req.presenterUid !== HUYA_FIXTURE_PRESENTER_UID
            || !req.content) {
            throw new Error('Invalid outgoing SendMessageReq frame')
          }
          this.sent.push({
            room: HUYA_FIXTURE_ROOM,
            text: req.content,
            uid: String(req.uid),
            topSid: String(req.topSid),
            subSid: String(req.subSid),
            presenterUid: String(req.presenterUid),
            requestId: pkt.requestId,
            verifiedCookie,
          })
          if (this.scenario === 'unknown') {
            queueMicrotask(() => { if (!closed) emit('close', { code: 1006, reason: '' }) })
            return
          }
          const status = this.scenario === 'bind-phone' ? 905
            : this.scenario === 'rate-limited' ? 1001
              : this.scenario === 'platform-rejected' ? 1002
                : 0
          const toast = this.scenario === 'rate-limited' ? '发言太频繁，请稍后再试'
            : this.scenario === 'platform-rejected' ? '发送受限'
              : ''
          const seq = ++this.echoSeq
          const messageId = `huya-offline-msg-${seq}`
          const sentContent = req.content!
          queueMicrotask(() => {
            if (!closed) emit('message', { data: encodeSendMessageRsp(pkt.requestId!, status, toast, sentContent, messageId) })
            if (status === 0 && !toast) {
              const pushBody = encodeOfflineEchoPushBody(sentContent, messageId, BigInt(90_000 + seq))
              const wsFrame = encodeOfflineCdnwsEchoFrame(pushBody)
              const slicePacket = encodeOfflineSliceEchoPacket(pushBody, 100 + seq)
              for (const deliver of [...this.receiveBroadcasts]) deliver(wsFrame)
              for (const deliver of [...this.sliceBroadcasts]) deliver(slicePacket)
            }
          })
        }
      },
      close: () => {
        closed = true
        this.receiveBroadcasts.delete(pushReceiveFrame)
        listeners.clear()
      },
      addEventListener(type, listener) {
        let entries = listeners.get(type)
        if (!entries) { entries = new Set(); listeners.set(type, entries) }
        entries.add(listener)
        if (type === 'open' && !openScheduled) {
          openScheduled = true
          queueMicrotask(() => { if (!closed) emit('open', {}) })
        }
      },
    }
  }

  snapshot() {
    return {
      enabled: this.enabled,
      scenario: this.scenario,
      identityReads: this.identityReads,
      roomPageReads: this.roomPageReads,
      sendCookieReads: this.sendCookieReads,
      sendSocketOpens: this.sendSocketOpens,
      verifyRequests: this.verifyRequests,
      receiveSocketOpens: this.receiveSocketOpens,
      receiveHeartbeats: this.receiveHeartbeats,
      sliceSignalRequests: this.sliceSignalRequests,
      sliceStreamOpens: this.sliceStreamOpens,
      onTvPanelReads: this.onTvPanelReads,
      sent: this.sent.map(entry => ({ ...entry })),
    }
  }
}
