/**
 * Douyin receive-only danmaku session manager for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `douyinDanmaku.ts` and `douyinClient.ts`:
 * - Resolves room metadata & dynamic IM push server through `ctx.net.request` (logged-in cookies
 *   stay strictly on exact `live.douyin.com` HTTP paths; WS handshake only uses anonymous `ttwid`).
 * - Opens WebSocket via `ctx.net.openSocket`, sends heartbeats & ACKs, handles reconnect backoff
 *   & watchdogs, emits `message`, `observedMessage`, `signal`, and `state`.
 * - Implements `querySession(sessionId, kind, args)` so `platformRoomFeatures` / Douyin lottery
 *   reads active room session info (`webRoom`, `roomId`, `userUniqueId`, `uniqueId`, `ttwid`,
 *   `cookie`, `userAgent`, `lotteryClues`) without `instanceof DouyinDanmakuClient`.
 */

import type {
  PluginAuthContext,
  PluginDanmakuSessionEmitter,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import {
  DOUYIN_ANONYMOUS_SESSION_URL,
  DOUYIN_ORIGIN,
  DOUYIN_PLATFORM_ID,
  DOUYIN_REFERER,
  DOUYIN_USER_AGENT,
  extractSetCookies,
  isValidUint64Id,
  MAX_DOUYIN_RESPONSE_BYTES,
} from './constants'
import {
  decodeDouyinFrame,
  decodeDouyinResponse,
  encodeDouyinHeartbeat,
  MAX_DOUYIN_FRAME,
  type DouyinLotteryClue,
} from './danmakuProtocol'
import { DouyinSigner } from './danmakuSigner'
import { parseDouyinPage } from './pageParser'

const invalid = () => new Error('无法读取抖音弹幕连接信息')
const cleanHeader = (input: unknown, max = 32_768): string =>
  typeof input === 'string' && input.length <= max && !/[\x00-\x1f\x7f]/.test(input) ? input : ''
const MAX_LOTTERY_CLUES = 16

export interface DouyinDanmakuRoom {
  webRoom: string
  roomId: string
  userUniqueId: string
  anchorId?: string
  /** Only a freshly acquired anonymous ttwid, never the full logged-in HTTP cookie header. */
  cookie: string
  userAgent: string
  cursor: string
  internalExt: string
  pushServer: string
  heartbeatMs: number
}

export interface DouyinDanmakuDiagnostics {
  frames: number
  malformedFrames: number
  chats: number
  signals: number
  unknownMessages: number
  acknowledgements: number
}

export interface DouyinDanmakuDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
    openSocket?(input: PluginNetSocketRequest): Promise<PluginNetSocketHandle>
  }
  readonly auth?: Pick<PluginAuthContext, 'getCookieHeader'>
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly signer?: DouyinSigner
}

/** Dynamic upstream endpoints remain within the observed official websocket host family. */
export function validateDouyinPushServer(raw: string): string {
  if (!raw || raw.length > 512 || /[\x00-\x20\x7f]/.test(raw)) throw invalid()
  const value = raw.startsWith('https://')
    ? raw.replace(/^https:/, 'wss:')
    : raw.includes('://')
      ? raw
      : `wss://${raw}`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalid()
  }
  if (url.pathname === '/') url.pathname = '/webcast/im/push/v2/'
  if (
    url.protocol !== 'wss:'
    || !/^webcast[1-9][0-9]{0,2}-ws-web-(?:lf|hl|lq)\.douyin\.com$/.test(url.hostname)
    || url.username
    || url.password
    || url.port
    || url.hash
    || url.search
    || url.pathname !== '/webcast/im/push/v2/'
  ) {
    throw invalid()
  }
  return url.href
}

function anonymousTtwidCookie(setCookies: readonly string[]): string {
  for (const raw of setCookies) {
    const first = raw.split(';', 1)[0]!.trim()
    if (/^ttwid=[^;\x00-\x20\x7f]{1,4096}$/.test(first)) return first
  }
  return ''
}

function combineHttpCookie(loggedIn: string, anonymous: string): string {
  if (!loggedIn) return anonymous
  const parts = loggedIn.split(';').map(value => value.trim()).filter(value => value && !value.startsWith('ttwid='))
  if (anonymous) parts.push(anonymous)
  const result = parts.join('; ')
  if (!cleanHeader(result)) throw invalid()
  return result
}

export async function resolveDouyinDanmakuRoom(
  webRoom: string,
  deps: Pick<DouyinDanmakuDeps, 'net' | 'auth'>,
  signal?: AbortSignal,
): Promise<DouyinDanmakuRoom> {
  if (!isValidUint64Id(webRoom)) throw invalid()

  const requestCookie = async (url: string): Promise<string> => {
    const raw = (await deps.auth?.getCookieHeader(DOUYIN_PLATFORM_ID, url)) ?? ''
    const value = cleanHeader(raw)
    if (raw && !value) throw invalid()
    return value
  }

  const pageUrl = `${DOUYIN_ORIGIN}/${webRoom}`
  const loggedIn = await requestCookie(pageUrl)
  const baseHeaders: Record<string, string> = { 'User-Agent': DOUYIN_USER_AGENT, Referer: DOUYIN_REFERER }
  const page = await deps.net.request({
    url: pageUrl,
    method: 'GET',
    platform: DOUYIN_PLATFORM_ID,
    networkPurpose: 'api',
    maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
    headers: { ...baseHeaders, ...(loggedIn ? { Cookie: loggedIn } : {}) },
  }, signal)

  if (!page.ok || (page.url !== `${DOUYIN_ORIGIN}/${webRoom}` && page.url !== `${DOUYIN_ORIGIN}/${webRoom}/`)) {
    throw invalid()
  }
  const room = parseDouyinPage(page.bodyText, webRoom)
  if (!room || room.webRoom !== webRoom || !room.roomId || !isValidUint64Id(room.roomId)) throw invalid()
  if (room.status !== 2 && room.status !== '2') throw new Error('抖音直播间当前未开播')

  // The page repeats its anonymous request identity. Conflicting identities are rejected.
  const ids = new Set([...page.bodyText.matchAll(/\buser_unique_id\\?":\s*\\?"([1-9]\d{0,19})\\?"/g)].map(match => match[1]!))
  if (ids.size !== 1) throw invalid()
  const userUniqueId = [...ids][0]!
  if (!isValidUint64Id(userUniqueId)) throw invalid()

  let cookie = anonymousTtwidCookie(extractSetCookies(page))
  if (!cookie) {
    const registration = await deps.net.request({
      url: DOUYIN_ANONYMOUS_SESSION_URL,
      method: 'POST',
      platform: DOUYIN_PLATFORM_ID,
      networkPurpose: 'api',
      maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
      headers: { 'User-Agent': DOUYIN_USER_AGENT, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        region: 'cn',
        aid: 6383,
        needFid: false,
        service: 'www.douyin.com',
        migrate_info: { ticket: '', source: 'node' },
        cbUrlProtocol: 'https',
        union: true,
      }),
    }, signal)
    if (!registration.ok || registration.url !== DOUYIN_ANONYMOUS_SESSION_URL) throw invalid()
    cookie = anonymousTtwidCookie(extractSetCookies(registration))
  }
  if (!cookie) throw invalid()

  const params = new URLSearchParams({
    resp_content_type: 'protobuf',
    did_rule: '3',
    device_id: '',
    app_name: 'douyin_web',
    endpoint: 'live_pc',
    support_wrds: '1',
    user_unique_id: userUniqueId,
    identity: 'audience',
    need_persist_msg_count: '15',
    insert_task_id: '',
    live_reason: '',
    room_id: room.roomId,
    version_code: '180800',
    last_rtt: '0',
    live_id: '1',
    aid: '6383',
    fetch_rule: '1',
    cursor: '',
    internal_ext: '',
    device_platform: 'web',
    cookie_enabled: 'true',
    screen_width: '1920',
    screen_height: '1080',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Mozilla',
    browser_version: DOUYIN_USER_AGENT.slice(8),
    browser_online: 'true',
    tz_name: 'Asia/Shanghai',
    msToken: '',
  })
  const apiUrl = `${DOUYIN_ORIGIN}/webcast/im/fetch/?${params.toString()}`
  const apiRes = await deps.net.request({
    url: apiUrl,
    method: 'GET',
    platform: DOUYIN_PLATFORM_ID,
    networkPurpose: 'api',
    responseType: 'bytes',
    maxBytes: MAX_DOUYIN_FRAME,
    headers: { ...baseHeaders, Cookie: combineHttpCookie(await requestCookie(apiUrl), cookie) },
  }, signal)

  const bytes = apiRes.bodyBytes
  if (!apiRes.ok || !bytes || !bytes.length || bytes.length > MAX_DOUYIN_FRAME) throw invalid()
  const response = decodeDouyinResponse(bytes)
  if (!response.cursor || !response.internalExt || !response.pushServer) throw invalid()

  return {
    webRoom,
    roomId: room.roomId,
    userUniqueId,
    ...(room.anchorId && isValidUint64Id(room.anchorId) ? { anchorId: room.anchorId } : {}),
    cookie,
    userAgent: DOUYIN_USER_AGENT,
    cursor: response.cursor,
    internalExt: response.internalExt,
    pushServer: validateDouyinPushServer(response.pushServer),
    heartbeatMs: response.heartbeatMs,
  }
}

/** Build one ephemeral signed WS URL. It must never cross IPC or enter logs. */
export function douyinWebSocketRequest(
  room: DouyinDanmakuRoom,
  signer = new DouyinSigner(),
): { url: string; headers: Record<string, string> } {
  if (
    !isValidUint64Id(room.webRoom)
    || !isValidUint64Id(room.roomId)
    || !isValidUint64Id(room.userUniqueId)
    || room.userAgent !== DOUYIN_USER_AGENT
    || !/^ttwid=[^;\x00-\x20\x7f]{1,4096}$/.test(room.cookie)
    || !cleanHeader(room.cursor, 8192)
    || !cleanHeader(room.internalExt, 8192)
    || !Number.isFinite(room.heartbeatMs)
    || room.heartbeatMs < 10_000
    || room.heartbeatMs > 60_000
  ) {
    throw invalid()
  }
  const url = new URL(validateDouyinPushServer(room.pushServer))
  url.search = new URLSearchParams({
    app_name: 'douyin_web',
    version_code: '180800',
    webcast_sdk_version: '1.0.15',
    update_version_code: '1.0.15',
    compress: 'gzip',
    device_platform: 'web',
    cookie_enabled: 'true',
    screen_width: '1920',
    screen_height: '1080',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Mozilla',
    browser_version: room.userAgent.slice(8),
    browser_online: 'true',
    tz_name: 'Asia/Shanghai',
    cursor: room.cursor,
    internal_ext: room.internalExt,
    host: DOUYIN_ORIGIN,
    aid: '6383',
    live_id: '1',
    did_rule: '3',
    endpoint: 'live_pc',
    support_wrds: '1',
    user_unique_id: room.userUniqueId,
    im_path: '/webcast/im/fetch/',
    identity: 'audience',
    need_persist_msg_count: '15',
    insert_task_id: '',
    live_reason: '',
    room_id: room.roomId,
    heartbeatDuration: '0',
    signature: signer.sign(room.roomId, room.userUniqueId),
  }).toString()
  return {
    url: url.href,
    headers: {
      'User-Agent': room.userAgent,
      Origin: DOUYIN_ORIGIN,
      Referer: DOUYIN_REFERER,
      // Strictly anonymous ttwid only — never logged-in session cookies!
      Cookie: room.cookie,
    },
  }
}

export function douyinBinaryFrame(raw: unknown): Uint8Array | null {
  try {
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    const size = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get?.call(raw)
    return typeof size === 'number' ? new Uint8Array(raw as ArrayBuffer) : null
  } catch {
    return null
  }
}

export interface DouyinSessionQueryMetadata {
  readonly webRoom: string
  readonly roomId: string
  readonly userUniqueId: string
  readonly uniqueId: string
  readonly anchorId?: string
  readonly cookie: string
  readonly ttwid: string
  readonly userAgent: string
  readonly lotteryClues: readonly DouyinLotteryClue[]
}

export type DouyinDanmakuState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'

export class DouyinDanmakuSession {
  readonly room: string
  private socket: PluginNetSocketHandle | null = null
  private socketCleanups: Array<() => void> = []
  private metadata: DouyinDanmakuRoom | null = null
  private connectController: AbortController | null = null
  private lotteryScope: AbortController | null = null
  private generation = 0
  private resolving = false
  private closedByUser = false
  private stateValue: DouyinDanmakuState = 'idle'
  private reconnect: unknown = null
  private keepalive: unknown = null
  private watchdog: unknown = null
  private watchdogRevision = 0
  private attempts = 0
  private openedAt: number | null = null
  private heartbeatMs = 10_000
  private readonly seen = new Set<string>()
  private readonly lotteryClues: DouyinLotteryClue[] = []
  private readonly signer: DouyinSigner
  private readonly stats: DouyinDanmakuDiagnostics = {
    frames: 0,
    malformedFrames: 0,
    chats: 0,
    signals: 0,
    unknownMessages: 0,
    acknowledgements: 0,
  }
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(
    rawRoom: string,
    private readonly emit: PluginDanmakuSessionEmitter,
    private readonly deps: DouyinDanmakuDeps,
  ) {
    const webRoom = rawRoom.startsWith('douyin:') ? rawRoom.slice(7) : rawRoom
    if (!isValidUint64Id(webRoom)) throw new Error('无效的抖音弹幕房间')
    this.room = webRoom
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
    this.signer = deps.signer ?? new DouyinSigner()
  }

  get state(): DouyinDanmakuState {
    return this.stateValue
  }

  get diagnostics(): Readonly<DouyinDanmakuDiagnostics> {
    return { ...this.stats }
  }

  getLotterySignal(): AbortSignal | null {
    if (this.stateValue !== 'connected' || !this.metadata) return null
    return (this.lotteryScope ??= new AbortController()).signal
  }

  getConnectedMetadata(): DouyinSessionQueryMetadata | null {
    const metadata = this.metadata
    if (this.stateValue !== 'connected' || !metadata) return null
    return {
      webRoom: metadata.webRoom,
      roomId: metadata.roomId,
      userUniqueId: metadata.userUniqueId,
      uniqueId: metadata.userUniqueId,
      ...(metadata.anchorId ? { anchorId: metadata.anchorId } : {}),
      cookie: metadata.cookie,
      ttwid: metadata.cookie,
      userAgent: metadata.userAgent,
      lotteryClues: [...this.lotteryClues],
    }
  }

  query(kind: string): unknown {
    if (kind === 'lottery-metadata') {
      return this.getConnectedMetadata()
    }
    if (kind === 'lottery-clues') {
      return [...this.lotteryClues]
    }
    if (kind === 'diagnostics') {
      return this.diagnostics
    }
    if (kind === 'session-info' || kind === 'metadata' || kind === 'room-info') {
      const connected = this.getConnectedMetadata()
      if (connected) {
        return { state: this.stateValue, ...connected, diagnostics: this.diagnostics }
      }
      const meta = this.metadata
      return {
        state: this.stateValue,
        webRoom: this.room,
        roomId: meta?.roomId ?? null,
        userUniqueId: meta?.userUniqueId ?? null,
        uniqueId: meta?.userUniqueId ?? null,
        ...(meta?.anchorId ? { anchorId: meta.anchorId } : {}),
        ttwid: meta?.cookie ?? null,
        lotteryClues: [...this.lotteryClues],
        diagnostics: this.diagnostics,
      }
    }
    return null
  }

  connect(): void {
    if (this.socket || this.resolving) return
    if (this.reconnect !== null) {
      this.clearTimer(this.reconnect)
      this.reconnect = null
    }
    this.closedByUser = false
    this.resolving = true
    const generation = ++this.generation
    const controller = new AbortController()
    this.connectController = controller
    this.setState('connecting')
    if (generation !== this.generation || this.closedByUser) return
    this.armWatchdog(30_000, '抖音弹幕房间解析超时，正在重新连接')

    void this.openAsync(generation, controller.signal)
  }

  private async openAsync(generation: number, signal: AbortSignal): Promise<void> {
    try {
      const metadata = await resolveDouyinDanmakuRoom(this.room, this.deps, signal)
      if (generation !== this.generation || this.closedByUser || signal.aborted) return
      if (metadata.webRoom !== this.room) throw new Error('Invalid room identity')
      const openSocket = this.deps.net.openSocket
      if (!openSocket) throw new Error('宿主未提供 WebSocket 连接能力')
      const request = douyinWebSocketRequest(metadata, this.signer)
      this.metadata = metadata
      this.heartbeatMs = Math.max(10_000, Math.min(60_000, metadata.heartbeatMs))
      this.armWatchdog(15_000, '抖音弹幕连接超时，正在重新连接')

      const socket = await openSocket({
        url: request.url,
        platform: DOUYIN_PLATFORM_ID,
        headers: request.headers,
      })

      if (generation !== this.generation || this.closedByUser || signal.aborted) {
        // Close immediately so no socket ever leaks if closeSession raced with openSocket!
        try { socket.close(1000, 'session-closed') } catch { /* Best-effort cleanup. */ }
        return
      }

      this.resolving = false
      this.socket = socket
      const current = () => this.socket === socket && generation === this.generation && !this.closedByUser
      const offOpen = socket.onOpen(() => {
        if (!current()) return
        this.openedAt = this.now()
        this.armWatchdog(15_000, '抖音弹幕未收到有效回应，正在重新连接')
        if (this.send(encodeDouyinHeartbeat())) this.startKeepalive()
      })
      const offMessage = socket.onMessage((data) => {
        if (current()) this.ingest(data)
      })
      const offError = socket.onError(() => {
        if (current()) this.scheduleReconnect('抖音弹幕连接出错，正在重新连接')
      })
      const offClose = socket.onClose(() => {
        if (current()) this.scheduleReconnect('抖音弹幕连接已断开，正在重新连接')
      })
      this.socketCleanups = [offOpen, offMessage, offError, offClose]
    } catch {
      if (generation === this.generation && !this.closedByUser) {
        this.scheduleReconnect('无法连接抖音弹幕房间，请检查登录状态或出网设置')
      }
    }
  }

  close(): void {
    this.closedByUser = true
    this.teardown()
    this.seen.clear()
    this.lotteryClues.length = 0
    if (this.stateValue !== 'closed') {
      this.setState('closed')
    }
  }

  private ingest(raw: unknown): void {
    const socket = this.socket
    const metadata = this.metadata
    if (!socket || !metadata || this.openedAt === null) return
    this.add('frames')
    const bytes = douyinBinaryFrame(raw)
    if (!bytes || bytes.length > MAX_DOUYIN_FRAME) {
      this.add('malformedFrames')
      return
    }
    const result = decodeDouyinFrame(bytes, this.room, metadata.roomId, this.now(), metadata)
    if (result.malformed) {
      this.add('malformedFrames')
      return
    }
    if (!result.valid) return
    this.add('unknownMessages', result.unknownMessages)
    if (result.ack) {
      if (!this.send(result.ack)) return
      this.add('acknowledgements')
    }
    if (result.liveEnded) {
      this.scheduleReconnect('抖音直播已结束，正在等待重新开播')
      return
    }
    if (result.heartbeatMs) this.heartbeatMs = result.heartbeatMs
    if (this.now() - this.openedAt >= 30_000) this.attempts = 0
    this.armWatchdog(135_000, '抖音弹幕长时间未收到回应，正在重新连接')
    if (this.stateValue !== 'connected') this.setState('connected')

    for (const clue of result.lotteryClues) {
      this.lotteryClues.push(clue)
      if (this.lotteryClues.length > MAX_LOTTERY_CLUES) this.lotteryClues.shift()
    }

    for (const signal of result.signals) {
      if (this.socket !== socket || this.closedByUser) return
      this.add('signals')
      this.emit.signal(signal as unknown as Record<string, unknown>)
    }

    for (const message of result.messages) {
      if (this.socket !== socket || this.closedByUser) return
      if (this.seen.has(message.id)) continue
      this.seen.add(message.id)
      if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!)
      this.add('chats')
      this.emit.observedMessage(message as unknown as Record<string, unknown>)
      if (this.socket !== socket || this.closedByUser) return
      this.emit.message(message as unknown as Record<string, unknown>)
    }
  }

  private send(bytes: Uint8Array<ArrayBuffer>): boolean {
    if (!this.socket || bytes.length > 16_384) return false
    try {
      this.socket.send(bytes)
      return true
    } catch {
      this.scheduleReconnect('抖音弹幕协议确认失败，正在重新连接')
      return false
    }
  }

  private startKeepalive(): void {
    if (this.keepalive !== null) this.clearTimer(this.keepalive)
    const generation = this.generation
    this.keepalive = this.setTimer(() => {
      this.keepalive = null
      if (generation === this.generation && this.socket && this.send(encodeDouyinHeartbeat())) {
        this.startKeepalive()
      }
    }, this.heartbeatMs)
  }

  private armWatchdog(delay: number, detail: string): void {
    if (this.watchdog !== null) this.clearTimer(this.watchdog)
    const revision = ++this.watchdogRevision
    this.watchdog = this.setTimer(() => {
      if (revision !== this.watchdogRevision || this.closedByUser) return
      this.watchdog = null
      this.scheduleReconnect(detail)
    }, delay)
  }

  private scheduleReconnect(detail: string): void {
    if (this.closedByUser) return
    this.teardown()
    this.attempts = Math.min(this.attempts + 1, 6)
    const delay = Math.min(1_000 * 2 ** (this.attempts - 1), 30_000)
    this.setState('reconnecting', detail)
    if (this.closedByUser) return
    this.reconnect = this.setTimer(() => {
      this.reconnect = null
      this.connect()
    }, delay)
  }

  private teardown(): void {
    this.generation++
    this.watchdogRevision++
    const connectController = this.connectController
    this.connectController = null
    connectController?.abort()
    const lotteryScope = this.lotteryScope
    this.lotteryScope = null
    for (const handle of [this.keepalive, this.watchdog, this.reconnect]) {
      if (handle !== null) this.clearTimer(handle)
    }
    this.keepalive = null
    this.watchdog = null
    this.reconnect = null
    for (const cleanup of this.socketCleanups.splice(0)) {
      try { cleanup() } catch { /* Best-effort cleanup. */ }
    }
    const socket = this.socket
    this.socket = null
    this.metadata = null
    this.resolving = false
    this.openedAt = null
    lotteryScope?.abort()
    try {
      socket?.close()
    } catch {
      // Already closed.
    }
  }

  private add(key: keyof DouyinDanmakuDiagnostics, value = 1): void {
    this.stats[key] = Math.min(Number.MAX_SAFE_INTEGER, this.stats[key] + value)
  }

  private setState(state: DouyinDanmakuState, detail?: string): void {
    this.stateValue = state
    this.emit.state(state, detail)
  }
}

export class DouyinDanmakuSessionManager {
  private readonly sessions = new Map<string, DouyinDanmakuSession>()

  constructor(private readonly deps: DouyinDanmakuDeps) {}

  openSession(sessionId: string, room: string, emit: PluginDanmakuSessionEmitter): void {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      this.sessions.delete(sessionId)
      existing.close()
    }
    const session = new DouyinDanmakuSession(room, emit, this.deps)
    this.sessions.set(sessionId, session)
    session.connect()
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.sessions.delete(sessionId)
    session.close()
  }

  querySession(sessionId: string, kind: string): unknown {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    return session.query(kind)
  }

  getConnectedSessionByWebRoom(webRoom: string): DouyinDanmakuSession | null {
    for (const session of this.sessions.values()) {
      if (session.room === webRoom && session.state === 'connected') return session
    }
    return null
  }

  activeCount(): number {
    return this.sessions.size
  }

  disposeAll(): void {
    for (const session of [...this.sessions.values()]) {
      session.close()
    }
    this.sessions.clear()
  }
}
