import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../config'
import { createPinnedDispatcher } from '../safeFetch'
import { createProxyDispatcher } from '../proxyDispatcher'
import { HuyaTarsReader, HuyaTarsWriter } from '../platforms/huyaWup'
import type { WebSocketLike } from '../danmaku/types'
import fixtures from './fixtures/huya-send-fixtures.json'
import { HUYA_WS_CMD, MAX_HUYA_COOKIE_BYTES, MAX_HUYA_SEND_FRAME } from './messageProtocol'
import {
  buildHuyaNormalRoomColorPalette,
  buildHuyaWsCookieHeader,
  HuyaMessageSender,
  isHuyaFansSignedToday,
  parseHuyaSendRoom,
  sanitizeHuyaMessageId,
  type HuyaMessageSenderDependencies,
} from './messageSender'

const CHECK_LOGIN_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaLogin&do=checkLogin'
const CHECK_NICK_URL = 'https://l.huya.com/udb_web/udbport2.php?m=HuyaOutside&do=checkUserNick'
const SEND_COOKIE_URL = 'https://cdnws.api.huya.com/'
const ROOM_URL = 'https://www.huya.com/660000'
const AUTH_COOKIE = 'udb_uid=54321; udb_biztoken=fixture-secret-token; guid=fixture-guid'
const ROOM_HTML = fixtures.htmlRooms.normal

const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))

function verifyRspFrame(validate: number): Uint8Array {
  const body = new HuyaTarsWriter()
  body.int(0, validate)
  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.VERIFY_COOKIE_RSP)
  cmd.bytes(1, body.finish())
  return new Uint8Array(cmd.finish())
}

function sendRspFrame(options: {
  requestId: number
  statusMap?: Record<string, string>
  rpcCode?: number
  status?: number
  toast?: string
  notice?: { uid?: bigint; nickname?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint; content?: string; messageId?: string }
}): Uint8Array {
  const entries: Array<[string, Uint8Array]> = []
  if (options.rpcCode !== undefined) {
    const code = new HuyaTarsWriter()
    code.int(0, options.rpcCode)
    entries.push(['', code.finish()])
  }
  if (options.status !== undefined) {
    const rsp = new HuyaTarsWriter()
    rsp.head(0, 10)
    rsp.int(0, options.status)
    if (options.notice) {
      rsp.head(1, 10)
      if (options.notice.uid !== undefined || options.notice.nickname !== undefined) {
        rsp.head(0, 10)
        if (options.notice.uid !== undefined) rsp.int64(0, options.notice.uid)
        if (options.notice.nickname !== undefined) rsp.string(2, options.notice.nickname)
        rsp.head(0, 11)
      }
      if (options.notice.topSid !== undefined) rsp.int64(1, options.notice.topSid)
      if (options.notice.subSid !== undefined) rsp.int64(2, options.notice.subSid)
      if (options.notice.content !== undefined) rsp.string(3, options.notice.content)
      if (options.notice.presenterUid !== undefined) rsp.int64(11, options.notice.presenterUid)
      if (options.notice.messageId !== undefined) rsp.string(20, options.notice.messageId)
      rsp.head(0, 11)
    }
    rsp.string(2, options.toast ?? '')
    rsp.head(0, 11)
    entries.push(['tRsp', rsp.finish()])
  }
  const map = new HuyaTarsWriter()
  map.head(0, 8)
  map.int(0, entries.length)
  for (const [key, value] of entries) {
    map.string(0, key)
    map.bytes(1, value)
  }
  const packet = new HuyaTarsWriter()
  packet.int(1, 3)
  packet.int(2, 0)
  packet.int(3, 0)
  packet.int(4, options.requestId)
  packet.string(5, 'liveui')
  packet.string(6, 'sendMessage')
  packet.bytes(7, map.finish())
  packet.int(8, 0)
  packet.head(9, 8)
  packet.int(0, 0)
  const statusEntries = Object.entries(options.statusMap ?? {})
  packet.head(10, 8)
  packet.int(0, statusEntries.length)
  for (const [k, v] of statusEntries) {
    packet.string(0, k)
    packet.string(1, v)
  }
  const body = packet.finish()
  const len = Buffer.alloc(4)
  len.writeUInt32BE(body.length + 4)
  const cmd = new HuyaTarsWriter()
  cmd.int(0, HUYA_WS_CMD.WUP_RSP)
  cmd.bytes(1, Buffer.concat([len, body]))
  return new Uint8Array(cmd.finish())
}

function inspectOutgoing(bytes: Uint8Array): { cmd: number; requestId?: number; content?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint } {
  const outer = new HuyaTarsReader(bytes, 262_144)
  let cmd = -1
  let body: Uint8Array | undefined
  while (!outer.done) {
    const [tag, type] = outer.head()
    if (tag === 0) cmd = Number(outer.int(type))
    else if (tag === 1) body = outer.bytes(type)
    else outer.skip(type)
  }
  if (cmd !== HUYA_WS_CMD.WUP_REQ || !body) return { cmd }
  const packet = new HuyaTarsReader(body.subarray(4), 262_144)
  let requestId: number | undefined
  let payload: Uint8Array | undefined
  while (!packet.done) {
    const [tag, type] = packet.head()
    if (tag === 4) requestId = Number(packet.int(type))
    else if (tag === 7) payload = packet.bytes(type)
    else packet.skip(type)
  }
  if (!payload) return { cmd, requestId }
  const map = new HuyaTarsReader(payload, 262_144)
  map.head()
  const count = map.size()
  for (let i = 0; i < count; i++) {
    map.head()
    const key = map.string(6)
    const [, vt] = map.head()
    const val = map.bytes(vt)
    if (key !== 'tReq') continue
    const req = new HuyaTarsReader(val, 262_144)
    req.head()
    let topSid: bigint | undefined
    let subSid: bigint | undefined
    let presenterUid: bigint | undefined
    let content: string | undefined
    while (!req.done) {
      const [tag, type] = req.head()
      if (type === 11) break
      if (tag === 1) topSid = req.int(type)
      else if (tag === 2) subSid = req.int(type)
      else if (tag === 3) content = req.string(type)
      else if (tag === 8) presenterUid = req.int(type)
      else req.skip(type)
    }
    return { cmd, requestId, content, topSid, subSid, presenterUid }
  }
  return { cmd, requestId }
}

function createMockSocket(handler: (ctx: {
  emit: (type: string, event: any) => void
  sent: Array<{ cmd: number; requestId?: number; content?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint }>
  closed: () => boolean
}) => (parsed: { cmd: number; requestId?: number; content?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint }) => void) {
  const sent: Array<{ cmd: number; requestId?: number; content?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint }> = []
  let closeCount = 0
  const factory = vi.fn((): WebSocketLike => {
    let closed = false
    const listeners = new Map<string, Set<(event: any) => void>>()
    const emit = (type: string, event: any) => {
      for (const listener of listeners.get(type) ?? []) listener(event)
    }
    const onSend = handler({ emit, sent, closed: () => closed })
    queueMicrotask(() => { if (!closed) emit('open', {}) })
    return {
      send(data) {
        if (!(data instanceof Uint8Array)) throw new Error('Expected binary payload')
        const parsed = inspectOutgoing(data)
        sent.push(parsed)
        onSend(parsed)
      },
      close() { closed = true; closeCount++; listeners.clear() },
      addEventListener(type, listener) {
        let entries = listeners.get(type)
        if (!entries) { entries = new Set(); listeners.set(type, entries) }
        entries.add(listener)
      },
    }
  })
  return { factory, sent, get closeCount() { return closeCount } }
}

function createSender(patch: Partial<HuyaMessageSenderDependencies> = {}) {
  let time = 10_000
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === CHECK_LOGIN_URL) {
      expect(new Headers(init?.headers).get('cookie')).toContain('udb_biztoken=fixture-secret-token')
      return Response.json({ isLogined: true, uid: '54321', userNick: '虎牙测试号' })
    }
    if (url === ROOM_URL) {
      // Room metadata read is anonymous and must not receive login cookies.
      expect(new Headers(init?.headers).has('cookie')).toBe(false)
      return new Response(ROOM_HTML)
    }
    throw new Error(`Unexpected URL ${url}`)
  })
  const mockWs = createMockSocket(({ emit }) => (parsed) => {
    if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
      queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
    } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
      queueMicrotask(() => emit('message', {
        data: sendRspFrame({
          requestId: parsed.requestId!,
          rpcCode: 0,
          status: 0,
          notice: {
            uid: 54321n,
            topSid: 100001n,
            subSid: 100002n,
            presenterUid: 100003n,
            content: parsed.content,
            messageId: 'huya-msg-1',
          },
        }),
      }))
    }
  })
  const sender = new HuyaMessageSender({
    proxy: resolveConfig({}).proxy,
    cookieHeader: vi.fn(async () => AUTH_COOKIE),
    fetchImpl,
    resolve: async () => ['93.184.216.34'],
    createSocket: mockWs.factory,
    now: () => time,
    ...patch,
  })
  return { sender, fetchImpl, mockWs, advance: (ms: number) => { time += ms } }
}

describe('parseHuyaSendRoom (strict B1/M6/M8 parser)', () => {
  it('parses authoritative distinct topSid/subSid/presenterUid across var/let/const/window./bare declarations', () => {
    expect(parseHuyaSendRoom(fixtures.htmlRooms.normal, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })
    for (const prefix of ['var ', 'let ', 'const ', 'window.', 'globalThis.', 'self.', '']) {
      const html = `<html><body><script>${prefix}TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":"0"};\n${prefix}TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};</script></body></html>`
      expect(parseHuyaSendRoom(html, '660000')).toEqual({
        ok: true,
        room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
      })
    }
  })

  it('ignores markers in titles, HTML comments, non-JS scripts, JS comments and JS strings without whole-page entity replacement', () => {
    expect(parseHuyaSendRoom(fixtures.htmlRooms.htmlEntityTitle, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })
    expect(parseHuyaSendRoom(fixtures.htmlRooms.htmlEscapedJson, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })
    const spoofed = `<!doctype html><html><body>
      <script type="application/json">TT_ROOM_DATA = {"id":999991,"sid":999992,"profileRoom":660000}</script>
      <script src="https://cdn.example/app.js">var TT_ROOM_DATA = {"id":999993,"sid":999994,"profileRoom":660000};</script>
      <script>
        // var TT_ROOM_DATA = {"id":999995,"sid":999996,"profileRoom":660000};
        /* TT_ROOM_DATA = {"id":999997,"sid":999998,"profileRoom":660000}; */
        var s = "var TT_ROOM_DATA = {\\"id\\":999999,\\"sid\\":999999,\\"profileRoom\\":660000};";
        var t = \`TT_ROOM_DATA = {"id":888888,"sid":888888,"profileRoom":660000};\`;
        var re = /"/;
        var TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":0};
        var TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};
      </script></body></html>`
    expect(parseHuyaSendRoom(spoofed, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })
  })

  it('never extracts inert room data from regex literals inside nested template interpolations, control/function blocks, or division expressions', () => {
    // Exact Codex adversarial payload: regex `/}/` inside `${...}` must NOT close interpolation early.
    const inertOnly = `<!doctype html><html><body><script>
      const decoy = \`\${/}/.test('') ? \`; TT_ROOM_DATA = {"id":999991,"sid":999992,"profileRoom":660000,"isSecret":0}; TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};\` : ''}\`;
    </script></body></html>`
    expect(parseHuyaSendRoom(inertOnly, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })

    // Nested templates, regex character classes `/[/}]/`, escaped slashes `/\/}/`, regex after `if (x)`,
    // object literals inside `${...}`, division across newlines, property-named keywords (`obj.return / 2`),
    // and unexecuted function/conditional blocks must never leak forged room assignments.
    const complexDecoysWithRealRoom = `<!doctype html><html><body><script>
      const a = \`\${/}/.test('') ? \`; TT_ROOM_DATA = {"id":999991,"sid":999992,"profileRoom":660000};\` : ''}\`;
      const b = \`\${(() => {
        if (1) /}/g.test('}');
        const o = { r: /[/}]/, s: /\\/}/ };
        return \`nested \${/}/g.test(o.r.source) ? \`; TT_ROOM_DATA = {"id":999993,"sid":999994,"profileRoom":660000};\` : ''}\`;
      })()}\`;
      const ratio = 10
        / 2;
      const propDiv = obj.return / 2;
      function unused() {
        var TT_ROOM_DATA = {"id":999995,"sid":999996,"profileRoom":660000};
        var TT_PROFILE_INFO = {"lp":999999,"profileRoom":660000};
      }
      if (false) TT_ROOM_DATA = {"id":999997,"sid":999998,"profileRoom":660000};
      var TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":0}
      var TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000}
    </script></body></html>`
    expect(parseHuyaSendRoom(complexDecoysWithRealRoom, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    // Regex inside template interpolation inside `hyPlayerConfig` must NOT confuse top-level `stream` key scanning.
    const streamObj = { data: [{ gameLiveInfo: { lChannelId: 100001, lSubChannelId: 100002, uid: 100003 } }] }
    const hyConfigDecoy = `<script>
      var TT_ROOM_DATA = {"profileRoom":660000,"isSecret":0};
      var hyPlayerConfig = {
        helper: \`\${/}/.test('') ? \`, stream: {"data":[{"gameLiveInfo":{"lChannelId":999991,"lSubChannelId":999992,"uid":999999}}]}\` : ''}\`,
        fn: function () { if (1) /}/; return 1; },
        stream: ${JSON.stringify(streamObj)}
      };
    </script>`
    expect(parseHuyaSendRoom(hyConfigDecoy, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    // Any invalid token (unterminated comment/string/template, unmatched closing delimiter) or unclosed
    // delimiter at EOF must fail the ENTIRE room parse rather than accepting partial assignments.
    const validPrefix = 'var TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":0}; var TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};'
    for (const badTail of [
      '/* unterminated block comment',
      'var broken = "unterminated string\n',
      'var broken = `unterminated template',
      'var x = 1; }',
      'var x = 1; )',
      'if (true) {',
    ]) {
      expect(parseHuyaSendRoom(`<script>${validPrefix} ${badTail}</script>`, '660000')).toEqual({
        ok: false,
        code: 'huya-room-invalid',
      })
      expect(parseHuyaSendRoom(`<script>${validPrefix}</script><script>${badTail}</script>`, '660000')).toEqual({
        ok: false,
        code: 'huya-room-invalid',
      })
    }
  })

  it('supports hyPlayerConfig inline JSON, HTML-escaped JSON, straight-quoted base64, and HTML-escaped quoted base64 (M6)', () => {
    const streamObj = { data: [{ gameLiveInfo: { lChannelId: 100001, lSubChannelId: 100002, uid: 100003 } }] }
    const b64 = Buffer.from(JSON.stringify(streamObj)).toString('base64')

    const inlineJs = `<script>var TT_ROOM_DATA={"profileRoom":660000,"isSecret":0}; var hyPlayerConfig = { stream: ${JSON.stringify(streamObj)}, notExecuted: function () { throw new Error('no'); } };</script>`
    expect(parseHuyaSendRoom(inlineJs, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    const escapedJsonStream = JSON.stringify(streamObj).replace(/"/g, '&quot;')
    const escapedInline = `<script>var TT_ROOM_DATA={"profileRoom":660000,"isSecret":0}; var hyPlayerConfig = { stream: ${escapedJsonStream}, notExecuted: function () {} };</script>`
    expect(parseHuyaSendRoom(escapedInline, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    const straightB64 = `<script>var TT_ROOM_DATA={"profileRoom":660000}; var hyPlayerConfig={stream:"${b64}"};</script>`
    expect(parseHuyaSendRoom(straightB64, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    const escapedB64 = `<script>var TT_ROOM_DATA={"profileRoom":660000}; var hyPlayerConfig = { stream: &quot;${b64}&quot;, notExecuted: function () {} };</script>`
    expect(parseHuyaSendRoom(escapedB64, '660000')).toEqual({
      ok: true,
      room: { room: '660000', presenterUid: 100003n, topSid: 100001n, subSid: 100002n, isSecret: false },
    })

    // Malformed escaped base64 / JSON fails closed as huya-room-invalid.
    const badEscapedB64 = '<script>var TT_ROOM_DATA={"profileRoom":660000}; var hyPlayerConfig = { stream: &quot;!!!not-base64!!!&quot; };</script>'
    expect(parseHuyaSendRoom(badEscapedB64, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })
    const badB64Json = `<script>var TT_ROOM_DATA={"profileRoom":660000}; var hyPlayerConfig = { stream: &quot;${Buffer.from('not-json').toString('base64')}&quot; };</script>`
    expect(parseHuyaSendRoom(badB64Json, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })
  })

  it('refuses UID fallback, half-pair stitching, missing channels, conflicts, and validates all conflicts before room-locked (B1 & M8)', () => {
    // Missing topSid, missing subSid, or missing both -> huya-send-channel-unavailable (NEVER fall back to presenterUid or topSid).
    expect(parseHuyaSendRoom(fixtures.htmlRooms.missingTopSid, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })
    expect(parseHuyaSendRoom(fixtures.htmlRooms.missingSubSid, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })
    expect(parseHuyaSendRoom(fixtures.htmlRooms.missingBothChannels, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })

    // Half-pair across two sources (topSid in TT_ROOM_DATA, subSid only in gameLiveInfo) -> rejected!
    const stitched = `<script>
      var TT_ROOM_DATA = {"id":100001,"profileRoom":660000,"isSecret":0};
      var TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};
      var hyPlayerConfig = { stream: {"data":[{"gameLiveInfo":{"lSubChannelId":100002}}]} };
    </script>`
    expect(parseHuyaSendRoom(stitched, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })

    // Cross-source channel conflict -> rejected!
    const channelConflict = `<script>
      var TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":0};
      var TT_PROFILE_INFO = {"lp":100003,"profileRoom":660000};
      var hyPlayerConfig = { stream: {"data":[{"gameLiveInfo":{"lChannelId":200001,"lSubChannelId":200002}}]} };
    </script>`
    expect(parseHuyaSendRoom(channelConflict, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })

    // Clean locked room with no channels -> huya-room-locked.
    expect(parseHuyaSendRoom(fixtures.htmlRooms.locked, '660000')).toEqual({ ok: false, code: 'huya-room-locked' })

    // M8: locked room MUST NOT hide malformed hyPlayerConfig.stream, conflicting profileRoom, conflicting presenterUid, or conflicting channels!
    const lockedMalformedStream = '<script>var TT_ROOM_DATA={"profileRoom":660000,"isSecret":"1"}; var hyPlayerConfig={stream:{broken};</script>'
    expect(parseHuyaSendRoom(lockedMalformedStream, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })

    const lockedChannelConflict = `<script>
      var TT_ROOM_DATA = {"id":100001,"sid":100002,"profileRoom":660000,"isSecret":"1"};
      var hyPlayerConfig = { stream: {"data":[{"gameLiveInfo":{"lChannelId":999001,"lSubChannelId":999002}}]} };
    </script>`
    expect(parseHuyaSendRoom(lockedChannelConflict, '660000')).toEqual({ ok: false, code: 'huya-send-channel-unavailable' })

    const lockedWrongProfile = '<script>var TT_ROOM_DATA={"profileRoom":660000,"isSecret":"1"}; var TT_PROFILE_INFO={"profileRoom":660001,"lp":100003};</script>'
    expect(parseHuyaSendRoom(lockedWrongProfile, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })

    // Ambiguous/unrecognized isSecret fails closed.
    const badSecret = '<script>var TT_ROOM_DATA={"id":100001,"sid":100002,"profileRoom":660000,"isSecret":"maybe"}; var TT_PROFILE_INFO={"lp":100003};</script>'
    expect(parseHuyaSendRoom(badSecret, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })

    // Duplicate conflicting TT_ROOM_DATA fails closed.
    const dupRoom = '<script>var TT_ROOM_DATA={"id":100001,"sid":100002,"profileRoom":660000,"isSecret":0}; var TT_ROOM_DATA={"id":100001,"sid":100002,"profileRoom":660000,"isSecret":1};</script>'
    expect(parseHuyaSendRoom(dupRoom, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })

    // Banned or mismatched room fails closed.
    expect(parseHuyaSendRoom(fixtures.htmlRooms.normal, '660001')).toEqual({ ok: false, code: 'huya-room-invalid' })
    expect(parseHuyaSendRoom('<p>房间已被封禁</p>' + fixtures.htmlRooms.normal, '660000')).toEqual({ ok: false, code: 'huya-room-invalid' })
  })
})

describe('HuyaMessageSender state checks', () => {
  it('returns signed-out without network requests and authenticating while login is busy', async () => {
    const fetchImpl = vi.fn()
    let busy = true
    const sender = new HuyaMessageSender({
      proxy: resolveConfig({}).proxy,
      cookieHeader: async () => '',
      isLoginBusy: () => busy,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      resolve: async () => ['93.184.216.34'],
    })
    expect(await sender.state()).toMatchObject({ loggedIn: false, canSend: false, loginState: 'authenticating' })
    busy = false
    expect(await sender.state()).toMatchObject({ loggedIn: false, canSend: false, loginState: 'signed-out' })
    expect(fetchImpl).not.toHaveBeenCalled()
    sender.dispose()
  })

  it('verifies login, falls back to checkUserNick when userNick is empty, caches, and rejects UID mismatch', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: 1, uid: '54321', userNick: '', userName: 'fallback_login' })
      if (url === CHECK_NICK_URL) return Response.json({ userNick: '备用昵称' })
      throw new Error(`Unexpected ${url}`)
    })
    const { sender } = createSender({ fetchImpl })
    const first = await sender.state()
    expect(first).toEqual({
      loggedIn: true,
      canSend: true,
      loginState: 'authenticated',
      accountEpoch: 1,
      nextAllowedAt: null,
      uid: '54321',
      nickname: '备用昵称',
      message: '可发送普通文字弹幕',
    })
    expect(JSON.stringify(first)).not.toContain('fixture-secret-token')

    await sender.state()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await sender.state(undefined, true)
    // Cached verified nickname avoids re-probing checkUserNick on explicit refresh for the same account.
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    fetchImpl.mockResolvedValueOnce(Response.json({ isLogined: true, uid: '99999', userNick: '他人' }))
    const mismatched = await sender.state(undefined, true)
    expect(mismatched).toMatchObject({ loggedIn: false, canSend: false, loginState: 'expired' })
    sender.dispose()
  })

  it('marks canSend false if cdnws.api.huya.com send cookie scope is unavailable', async () => {
    const cookieHeader = vi.fn(async (url: string) => url === CHECK_LOGIN_URL ? AUTH_COOKIE : '')
    const { sender } = createSender({ cookieHeader })
    const state = await sender.state()
    expect(state).toMatchObject({
      loggedIn: true,
      canSend: false,
      loginState: 'authenticated',
      uid: '54321',
      detail: { code: 'huya-send-cookie-unavailable' },
    })
    sender.dispose()
  })
})

describe('HuyaMessageSender explicit send, receipt precedence (M7) and risk-control boundaries', () => {
  it('verifies cookie then sends WUP sendMessage once with distinct channel IDs, enforces cooldown and closes socket', async () => {
    const mockWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        const push = new HuyaTarsWriter()
        push.int(0, 7)
        push.bytes(1, new Uint8Array([0x00]))
        queueMicrotask(() => {
          emit('message', { data: new Uint8Array() })
          emit('message', { data: new Uint8Array(push.finish()) })
          emit('message', { data: fromHex(fixtures.wireVectorsHex.verifyCookieRspOmittedDefaultZero) })
        })
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => {
          emit('message', { data: new Uint8Array() })
          emit('message', {
            data: sendRspFrame({
              requestId: parsed.requestId!,
              rpcCode: 0,
              status: 0,
              notice: {
                uid: 54321n,
                topSid: 100001n,
                subSid: 100002n,
                presenterUid: 100003n,
                content: parsed.content,
                messageId: 'huya-msg-42',
              },
            }),
          })
        })
      }
    })
    const { sender, advance } = createSender({ createSocket: mockWs.factory })
    const result = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: ' 精彩团战 ' })
    expect(result).toMatchObject({
      status: 'accepted',
      message: '',
      accountEpoch: 1,
      nextAllowedAt: 15_000,
      diagnostic: { reason: 'receipt-received', rpcCode: 0, platformCode: 0 },
    })
    expect(typeof result.echoKey).toBe('string')
    expect(result.echoKey!.length).toBeGreaterThan(0)
    expect(result).not.toHaveProperty('messageId')
    expect(mockWs.sent.map(item => item.cmd)).toEqual([HUYA_WS_CMD.VERIFY_COOKIE_REQ, HUYA_WS_CMD.WUP_REQ])
    expect(mockWs.sent[1]).toMatchObject({ content: '精彩团战', topSid: 100001n, subSid: 100002n, presenterUid: 100003n })
    expect(mockWs.closeCount).toBe(1)
    expect(JSON.stringify(result)).not.toContain('fixture-secret-token')
    expect(JSON.stringify(result)).not.toContain('huya-msg-42')

    const cooled = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '第二条' })
    expect(cooled).toMatchObject({ status: 'waiting-user', nextAllowedAt: 15_000, accountEpoch: 1 })
    expect(mockWs.factory).toHaveBeenCalledTimes(1)

    advance(5_000)
    const second = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '第二条' })
    expect(second.status).toBe('accepted')
    expect(mockWs.factory).toHaveBeenCalledTimes(2)
    sender.dispose()
  })

  it('enforces M7 deterministic receipt precedence across all independent hex wire vectors', async () => {
    const cases: Array<{
      name: string
      vectorHex: string
      expectedStatus: 'accepted' | 'waiting-user'
      expectedReason: string
    }> = [
      {
        name: 'empty tRsp + rpcCode 0 -> accepted',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspEmptyTRspWithRpcZero,
        expectedStatus: 'accepted',
        expectedReason: 'receipt-received',
      },
      {
        name: 'empty tRsp + non-zero rpcCode -> platform-rejected',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspEmptyTRspWithNonZeroRpc,
        expectedStatus: 'waiting-user',
        expectedReason: 'platform-rejected',
      },
      {
        name: 'explicit iStatus 0 + non-zero frameworkCode -> platform-rejected',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspExplicitZeroWithNonZeroFramework,
        expectedStatus: 'waiting-user',
        expectedReason: 'platform-rejected',
      },
      {
        name: 'omitted iStatus + matching tNotice + rpcCode 0 -> accepted',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspOmittedStatusWithNoticeAndRpcZero,
        expectedStatus: 'accepted',
        expectedReason: 'receipt-received',
      },
      {
        name: 'omitted iStatus + matching tNotice + NO rpcCode/frameworkCode -> invalid-receipt',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspOmittedStatusWithNoticeNoCode,
        expectedStatus: 'waiting-user',
        expectedReason: 'invalid-receipt',
      },
      {
        name: 'empty tRsp + NO rpcCode/frameworkCode -> invalid-receipt',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspEmptyTRspNoCode,
        expectedStatus: 'waiting-user',
        expectedReason: 'invalid-receipt',
      },
      {
        name: 'missing tRsp + rpcCode 0 -> invalid-receipt',
        vectorHex: fixtures.wireVectorsHex.sendMessageRspMissingTRspWithRpcZero,
        expectedStatus: 'waiting-user',
        expectedReason: 'invalid-receipt',
      },
    ]

    for (const item of cases) {
      const mockWs = createMockSocket(({ emit }) => (parsed) => {
        if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
          queueMicrotask(() => emit('message', { data: fromHex(fixtures.wireVectorsHex.verifyCookieRspExplicitZero) }))
        } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ) {
          queueMicrotask(() => emit('message', { data: fromHex(item.vectorHex) }))
        }
      })
      const { sender } = createSender({ createSocket: mockWs.factory })
      const outcome = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '好球' })
      expect(outcome, item.name).toMatchObject({
        status: item.expectedStatus,
        diagnostic: { reason: item.expectedReason },
      })
      sender.dispose()
    }
  })

  it('refuses missing-channel and locked rooms BEFORE reading send cookies, opening WS, or setting cooldown', async () => {
    for (const [html, expectedStatus, expectedCode, expectedReason] of [
      [fixtures.htmlRooms.missingSubSid, 'failed', 'huya-send-channel-unavailable', 'channel-unavailable'],
      [fixtures.htmlRooms.missingTopSid, 'failed', 'huya-send-channel-unavailable', 'channel-unavailable'],
      [fixtures.htmlRooms.locked, 'waiting-user', 'huya-room-locked', 'room-locked'],
    ] as const) {
      const cookieReads: string[] = []
      const cookieHeader = vi.fn(async (url: string) => {
        cookieReads.push(url)
        return AUTH_COOKIE
      })
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321', userNick: '虎牙测试号' })
        return new Response(html)
      })
      const { sender, mockWs } = createSender({ cookieHeader, fetchImpl })
      const res = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })
      expect(res).toMatchObject({
        status: expectedStatus,
        nextAllowedAt: null,
        detail: { code: expectedCode },
        diagnostic: { reason: expectedReason },
      })
      expect(cookieReads).toEqual([CHECK_LOGIN_URL])
      expect(cookieReads).not.toContain(SEND_COOKIE_URL)
      expect(mockWs.factory).not.toHaveBeenCalled()
      sender.dispose()
    }
  })

  it('maps oversized or invalid-UTF-8 room Response bodies to huya-room-invalid while preserving abort semantics (L1)', async () => {
    // 1) Invalid UTF-8 bytes in a real Response -> huya-room-invalid.
    const invalidUtf8Fetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321' })
      return new Response(new Uint8Array([0xff, 0xfe, 0xfd]))
    })
    const { sender: utf8Sender, mockWs: utf8Ws } = createSender({ fetchImpl: invalidUtf8Fetch })
    expect(await utf8Sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
      status: 'failed',
      nextAllowedAt: null,
      detail: { code: 'huya-room-invalid' },
    })
    expect(utf8Ws.factory).not.toHaveBeenCalled()
    utf8Sender.dispose()

    // 2) Oversized Content-Length on a real Response -> huya-room-invalid.
    const oversizedFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321' })
      return new Response('x', { headers: { 'content-length': String(3 * 1_048_576) } })
    })
    const { sender: overSender, mockWs: overWs } = createSender({ fetchImpl: oversizedFetch })
    expect(await overSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
      status: 'failed',
      nextAllowedAt: null,
      detail: { code: 'huya-room-invalid' },
    })
    expect(overWs.factory).not.toHaveBeenCalled()
    overSender.dispose()

    // 3) Parent abort while reading room stream -> preserves aborted (NOT huya-room-invalid).
    const controller = new AbortController()
    const stalledFetch = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321' })
      const stream = new ReadableStream<Uint8Array>({
        start() {
          queueMicrotask(() => controller.abort())
        },
      })
      return new Response(stream)
    })
    const { sender: abortSender } = createSender({ fetchImpl: stalledFetch })
    const abortOutcome = await abortSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' }, controller.signal)
    expect(abortOutcome).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(abortOutcome.detail?.code).not.toBe('huya-room-invalid')
    abortSender.dispose()
  })

  it('aborts before sending sendMessage when VerifyCookie fails', async () => {
    const mockWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(3) }))
      }
    })
    const { sender } = createSender({ createSocket: mockWs.factory })
    const result = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })
    expect(result).toMatchObject({
      status: 'waiting-user',
      nextAllowedAt: null,
      diagnostic: { reason: 'verify-cookie-failed', validateCode: 3 },
    })
    expect(mockWs.sent.map(item => item.cmd)).toEqual([HUYA_WS_CMD.VERIFY_COOKIE_REQ])
    sender.dispose()
  })

  it('maps phone binding (905), rate limits, rejections and receipt mismatches to waiting-user without echoing raw upstream toast', async () => {
    const scenarios = [
      { status: 905, toast: 'RAW_SECRET_TOAST 绑定手机', reason: 'bind-phone-required', minNext: 15_000 },
      { status: 1001, toast: 'RAW_SECRET_TOAST 发言太频繁', reason: 'rate-limited', minNext: 25_000 },
      { status: 1002, toast: 'RAW_SECRET_TOAST 您已被禁言', reason: 'platform-rejected', minNext: 15_000 },
    ] as const
    for (const scenario of scenarios) {
      const mockWs = createMockSocket(({ emit }) => (parsed) => {
        if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
          queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
        } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
          queueMicrotask(() => emit('message', {
            data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: scenario.status, toast: scenario.toast }),
          }))
        }
      })
      const { sender } = createSender({ createSocket: mockWs.factory })
      const result = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })
      expect(result).toMatchObject({
        status: 'waiting-user',
        nextAllowedAt: scenario.minNext,
        diagnostic: { reason: scenario.reason, platformCode: scenario.status },
      })
      expect(JSON.stringify(result)).not.toContain('RAW_SECRET_TOAST')
      expect(mockWs.factory).toHaveBeenCalledTimes(1)
      sender.dispose()
    }

    const mismatchWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => emit('message', {
          data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 0, notice: { uid: 99999n, content: '测试' } }),
        }))
      }
    })
    const { sender } = createSender({ createSocket: mismatchWs.factory })
    expect(await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
      status: 'waiting-user',
      diagnostic: { reason: 'invalid-receipt' },
    })
    sender.dispose()
  })

  it('returns waiting-user without retry on disconnect after dispatch, and failed with no cooldown before dispatch', async () => {
    const dropAfterSend = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ) {
        queueMicrotask(() => emit('close', { code: 1006, reason: '' }))
      }
    })
    const { sender: afterSender } = createSender({ createSocket: dropAfterSend.factory })
    const afterResult = await afterSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })
    expect(afterResult).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('不要重复发送'),
      nextAllowedAt: 15_000,
    })
    expect(dropAfterSend.factory).toHaveBeenCalledTimes(1)
    afterSender.dispose()

    const dropBeforeSend = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('error', { message: 'udb_biztoken=fixture-secret-token' }))
      }
    })
    const { sender: beforeSender } = createSender({ createSocket: dropBeforeSend.factory })
    const beforeResult = await beforeSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })
    expect(beforeResult).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(JSON.stringify(beforeResult)).not.toContain('fixture-secret-token')
    beforeSender.dispose()
  })

  it('blocks oversized cookies, single-flight overlaps and mid-flight account/room changes', async () => {
    const bigCookie = `udb_uid=54321; udb_biztoken=${'x'.repeat(MAX_HUYA_COOKIE_BYTES)}`
    const { sender: bigSender, mockWs: bigWs } = createSender({ cookieHeader: async () => bigCookie })
    expect(await bigSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
      status: 'failed',
      nextAllowedAt: null,
    })
    expect(bigWs.factory).not.toHaveBeenCalled()
    bigSender.dispose()

    let releaseVerify!: () => void
    const slowWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        releaseVerify = () => emit('message', { data: verifyRspFrame(0) })
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => emit('message', { data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 0 }) }))
      }
    })
    const { sender: flightSender } = createSender({ createSocket: slowWs.factory })
    let stillCurrent = true
    const first = flightSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '第一条' }, undefined, () => stillCurrent)
    await vi.waitFor(() => expect(releaseVerify).toBeDefined())
    expect(await flightSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '并发' })).toMatchObject({
      status: 'waiting-user',
      message: '上一条虎牙发送仍在等待结果',
    })
    stillCurrent = false
    releaseVerify()
    expect(await first).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(slowWs.sent.map(item => item.cmd)).toEqual([HUYA_WS_CMD.VERIFY_COOKIE_REQ])
    flightSender.dispose()
  })

  it('rejects mismatched channel IDs, never echoes upstream HTTP error bodies, filters WS cookies and configures dispatcher bounds', async () => {
    expect(buildHuyaWsCookieHeader('udb_uid=54321; udb_biztoken=tok; guid=g1; unrelated_www_cookie=drop-me')).toBe('udb_uid=54321; udb_biztoken=tok; guid=g1')

    const failingFetch = vi.fn<typeof fetch>(async () => Response.json({ message: 'UNLABELED_RAW_TOKEN_VALUE' }, { status: 500 }))
    const { sender: errorSender } = createSender({ fetchImpl: failingFetch })
    const failedState = await errorSender.state(undefined, true)
    expect(failedState).toMatchObject({ loginState: 'unavailable', detail: { code: 'huya-identity-http-error', status: 500 } })
    expect(JSON.stringify(failedState)).not.toContain('UNLABELED_RAW_TOKEN_VALUE')
    errorSender.dispose()

    for (const badNotice of [
      { uid: 54321n, topSid: 999n, subSid: 100002n },
      { uid: 54321n, topSid: -1n, subSid: 100002n },
      { uid: 54321n, topSid: 100001n, subSid: 999n },
    ]) {
      const wrongChannelWs = createMockSocket(({ emit }) => (parsed) => {
        if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
        else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
          queueMicrotask(() => emit('message', {
            data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 0, notice: badNotice }),
          }))
        }
      })
      const { sender: chSender } = createSender({ createSocket: wrongChannelWs.factory })
      expect(await chSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
        status: 'waiting-user',
        diagnostic: { reason: 'invalid-receipt' },
      })
      chSender.dispose()
    }

    const { sender: partialSender } = createSender({ cookieHeader: async () => 'udb_uid=54321' })
    expect(await partialSender.state(undefined, true)).toMatchObject({ loggedIn: false, canSend: false, loginState: 'expired' })
    partialSender.dispose()

    const controller = new AbortController()
    const stalledWs = createMockSocket(() => () => {})
    const { sender: abortSender } = createSender({ createSocket: stalledWs.factory })
    const pending = abortSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' }, controller.signal)
    await vi.waitFor(() => expect(stalledWs.sent).toHaveLength(1))
    controller.abort()
    expect(await pending).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(stalledWs.closeCount).toBe(1)
    abortSender.dispose()

    // Named options expose WebSocket payload/fragment bounds on direct and proxy dispatchers cleanly.
    const pinned = createPinnedDispatcher('cdnws.api.huya.com', ['93.184.216.34'], {
      timeoutMs: 8_000,
      keepAliveTimeout: 4_000,
      connections: 1,
      verifyTls: true,
      webSocket: { maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: 64 },
    })
    const proxied = createProxyDispatcher({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890' }, 8_000, {
      connections: 1,
      webSocket: { maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: 64 },
    })
    try {
      expect((pinned as unknown as { webSocketOptions: unknown }).webSocketOptions).toEqual({ maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: 64 })
      expect((proxied as unknown as { webSocketOptions: unknown }).webSocketOptions).toEqual({ maxPayloadSize: MAX_HUYA_SEND_FRAME, maxFragments: 64 })
    } finally {
      await Promise.all([pinned.destroy(), proxied.destroy()])
    }
  })

  it('derives identical canonical opaque echoKey for huya:660000 send and 660000 receive, and omits echoKey when notice.uid is absent (Regression 1)', async () => {
    let noticePayload: { uid?: bigint; nickname?: string; topSid?: bigint; subSid?: bigint; presenterUid?: bigint; content?: string; messageId?: string } = {
      uid: 54321n,
      nickname: '回执真昵称',
      topSid: 100001n,
      subSid: 100002n,
      presenterUid: 100003n,
      content: '测试去重',
      messageId: 'msg-parity-1',
    }
    const ws = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => emit('message', {
          data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 0, notice: noticePayload }),
        }))
      }
    })
    let clock = 50_000
    const onVerifiedNickname = vi.fn(async () => { throw new Error('storage failure must never flip accepted') })
    const { sender } = createSender({
      now: () => clock,
      createSocket: ws.factory,
      readCredentials: async () => ({
        checkLoginHeader: AUTH_COOKIE,
        sendHeader: AUTH_COOKIE,
        hasCheckAuth: true,
        hasSendAuth: true,
        scopeTrusted: true,
        cookieUid: '54321',
        expiresAtMs: null,
        credentialRevision: 7,
        fileRevision: 7,
      }),
      currentCredentialRevision: () => 7,
      onVerifiedNickname,
    })

    const state = await sender.state(undefined, true)
    expect(state).toMatchObject({ loggedIn: true, canSend: true, accountEpoch: 1 })
    const outcome = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: state.accountEpoch, text: '测试去重' })
    expect(outcome).toMatchObject({
      status: 'accepted',
      message: '',
      accountEpoch: 1,
      nickname: '回执真昵称',
    })
    const verified = sender.verifiedIdentity()
    expect(verified).not.toBeNull()
    const receiveKey = verified!.deriveEchoKey('660000', 'msg-parity-1')
    expect(outcome.echoKey).toBe(receiveKey)
    expect(outcome.echoKey).not.toContain('msg-parity-1')
    expect(outcome.echoKey).not.toContain('54321')
    expect(onVerifiedNickname).toHaveBeenCalledWith('54321', '回执真昵称', 7)
    // Cached state reflects verified notice nickname.
    expect((await sender.state(undefined, false)).nickname).toBe('回执真昵称')

    // Missing notice.uid MUST still accept (empty message) but NEVER emit echoKey.
    clock += 10_000
    noticePayload = { topSid: 100001n, subSid: 100002n, content: '无UID回执', messageId: 'msg-no-uid' }
    const noUidOutcome = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '无UID回执' })
    expect(noUidOutcome).toMatchObject({ status: 'accepted', message: '' })
    expect(noUidOutcome.echoKey).toBeUndefined()
    sender.dispose()
  })

  it('separates state/send error codes, retains lastAuthenticated only for narrow background transient faults, and preserves structured expired on refresh', async () => {
    let clock = 10_000
    let mode: 'ok' | 'timeout' | 'http503' | 'tls' | 'unknown' | 'anonymous' = 'ok'
    const onAccountChange = vi.fn()
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url === CHECK_LOGIN_URL) {
        if (mode === 'ok') return Response.json({ isLogined: true, uid: '54321', userName: 'hy_private99', userNick: 'HY_PRIVATE99' })
        if (mode === 'timeout') throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })
        if (mode === 'http503') return new Response('busy', { status: 503 })
        if (mode === 'tls') throw Object.assign(new Error('cert expired'), { code: 'CERT_HAS_EXPIRED' })
        if (mode === 'unknown') throw new Error('unexpected non-transient state failure')
        return Response.json({ isLogined: false, uid: 0 })
      }
      if (url === CHECK_NICK_URL) return Response.json({ userNick: 'HY_PRIVATE99' })
      if (url.startsWith('https://user.huya.com/')) return Response.json({ code: 500 })
      throw new Error(`Unexpected ${url}`)
    })
    const { sender } = createSender({
      now: () => clock,
      fetchImpl,
      onAccountChange,
    })

    // Initial login succeeds; login-name-echoed userNick is omitted (never leaks hy_private99).
    const ready = await sender.state(undefined, true)
    expect(ready).toMatchObject({ loggedIn: true, canSend: true, loginState: 'authenticated', accountEpoch: 1 })
    expect(ready.nickname).toBeUndefined()
    expect(JSON.stringify(ready)).not.toContain('hy_private99')

    // After 125s (> STATE_CACHE_MS = 120s), background refresh=false hitting ETIMEDOUT or HTTP 503 keeps lastAuthenticated cleanly!
    clock += 125_000
    mode = 'timeout'
    const bgTimeout = await sender.state(undefined, false)
    expect(bgTimeout).toMatchObject({ loggedIn: true, canSend: true, loginState: 'authenticated', accountEpoch: 1 })

    clock += 125_000
    mode = 'http503'
    const bg503 = await sender.state(undefined, false)
    expect(bg503).toMatchObject({ loggedIn: true, canSend: true, loginState: 'authenticated', accountEpoch: 1 })

    // Explicit refresh=true MUST NOT mask transient failure and MUST report huya-state-error / huya-identity-http-error (NEVER huya-send-error).
    const explicit503 = await sender.state(undefined, true)
    expect(explicit503).toMatchObject({ loggedIn: false, canSend: false, loginState: 'unavailable', detail: { code: 'huya-identity-http-error', status: 503 } })

    mode = 'timeout'
    const explicitTimeout = await sender.state(undefined, true)
    expect(explicitTimeout).toMatchObject({ loggedIn: false, canSend: false, loginState: 'unavailable', detail: { code: 'connection-timeout' } })
    expect(explicitTimeout.detail?.code).not.toBe('huya-send-error')

    // Non-transient TLS cert error and unknown state errors are NEVER hidden even on background refresh=false, and NEVER report huya-send-error.
    clock += 125_000
    mode = 'tls'
    const bgTls = await sender.state(undefined, false)
    expect(bgTls).toMatchObject({ loggedIn: false, canSend: false, loginState: 'unavailable', detail: { code: 'tls-certificate' } })
    expect(bgTls.detail?.code).not.toBe('huya-send-error')

    clock += 125_000
    mode = 'unknown'
    const bgUnknown = await sender.state(undefined, false)
    expect(bgUnknown).toMatchObject({ loggedIn: false, canSend: false, loginState: 'unavailable', detail: { code: 'huya-state-error' } })
    expect(bgUnknown.detail?.code).not.toBe('huya-send-error')

    // Explicit anonymous response commits structured 'expired' (never self-aborted into 'unavailable'), bumps epoch, and emits onAccountChange!
    mode = 'ok'
    await sender.state(undefined, true)
    mode = 'anonymous'
    const expired = await sender.state(undefined, true)
    expect(expired).toMatchObject({ loggedIn: false, canSend: false, loginState: 'expired', accountEpoch: 2 })
    expect(onAccountChange).toHaveBeenCalledTimes(1)
    expect(sender.verifiedIdentity()).toBeNull()
    sender.dispose()
  })

  it('decouples slow nickname probe from core checkLogin, enforces 3 pre-send re-checks, scopeTrusted gate, expectedEpoch guard, and send-side revocation', async () => {
    let clock = 10_000
    let credRevision = 3
    let scopeTrusted = false
    let expiresAtMs: number | null = clock + 60_000
    const onAccountChange = vi.fn()

    // 1) Slow/hanging checkUserNick times out independently without degrading authenticated state!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const slowNickFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input)
        if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321', userNick: '' })
        if (url === CHECK_NICK_URL) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        if (url.startsWith('https://user.huya.com/')) return Response.json({ code: 500 })
        if (url === ROOM_URL) return new Response(ROOM_HTML)
        throw new Error(`Unexpected ${url}`)
      })
      const { sender: slowSender } = createSender({
        now: () => clock,
        fetchImpl: slowNickFetch,
      })
      const statePromise = slowSender.state(undefined, true)
      await vi.advanceTimersByTimeAsync(3_100)
      const resolved = await statePromise
      expect(resolved).toMatchObject({ loggedIn: true, canSend: true, loginState: 'authenticated' })
      expect(resolved.nickname).toBeUndefined()
      slowSender.dispose()
    } finally {
      vi.useRealTimers()
    }

    // 2) scopeTrusted=false & expectedEpoch mismatch refuse before WS; credentialRevision bump or expiry before VerifyCookieReq/SendMessageReq aborts pre-dispatch!
    let verifyReply: (() => void) | undefined
    const gatedWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        verifyReply = () => emit('message', { data: verifyRspFrame(0) })
      }
    })
    const { sender } = createSender({
      now: () => clock,
      createSocket: gatedWs.factory,
      onAccountChange,
      readCredentials: async () => ({
        checkLoginHeader: AUTH_COOKIE,
        sendHeader: scopeTrusted ? AUTH_COOKIE : '',
        hasCheckAuth: true,
        hasSendAuth: scopeTrusted,
        scopeTrusted,
        cookieUid: '54321',
        expiresAtMs,
        credentialRevision: credRevision,
        fileRevision: credRevision,
      }),
      currentCredentialRevision: () => credRevision,
    })

    // Unverified scope refuses send before opening socket.
    expect(await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '测试' })).toMatchObject({
      status: 'waiting-user',
      detail: { code: 'huya-send-cookie-unavailable' },
    })
    expect(gatedWs.factory).not.toHaveBeenCalled()

    // Mismatched expectedEpoch refuses before opening socket.
    scopeTrusted = true
    expect(await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 99, text: '测试' })).toMatchObject({
      status: 'failed',
      nextAllowedAt: null,
      detail: { code: 'huya-account-changed' },
    })
    expect(gatedWs.factory).not.toHaveBeenCalled()

    // Credential revision changes while VerifyCookieReq is in-flight -> aborted pre-dispatch without sending WUP_REQ!
    const inFlight = sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '修订变更测试' })
    await vi.waitFor(() => expect(verifyReply).toBeDefined())
    credRevision = 4
    verifyReply!()
    expect(await inFlight).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(gatedWs.sent.map(s => s.cmd)).toEqual([HUYA_WS_CMD.VERIFY_COOKIE_REQ])

    // Expiry passes while VerifyCookieReq is in-flight -> aborted pre-dispatch without sending WUP_REQ!
    verifyReply = undefined
    gatedWs.sent.length = 0
    const inFlightExp = sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '过期测试' })
    await vi.waitFor(() => expect(verifyReply).toBeDefined())
    clock = expiresAtMs! + 1
    verifyReply!()
    expect(await inFlightExp).toMatchObject({ status: 'failed', nextAllowedAt: null })
    expect(gatedWs.sent.map(s => s.cmd)).toEqual([HUYA_WS_CMD.VERIFY_COOKIE_REQ])

    // Send-side verify-cookie-failed revokes auth, bumps epoch, and fires onAccountChange even with no readingState!
    expiresAtMs = null
    const badVerifyWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(3) }))
      }
    })
    const { sender: revokeSender } = createSender({
      now: () => clock,
      createSocket: badVerifyWs.factory,
      onAccountChange,
    })
    expect(revokeSender.currentAccountEpoch()).toBe(1)
    const revoked = await revokeSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '失效测试' })
    expect(revoked).toMatchObject({ status: 'waiting-user', accountEpoch: 2, diagnostic: { reason: 'verify-cookie-failed' } })
    expect(revokeSender.currentAccountEpoch()).toBe(2)
    expect(onAccountChange).toHaveBeenCalledTimes(1)
    sender.dispose()
    revokeSender.dispose()
  })

  it('rejects non-canonical tag 20 whitespace, never stamps stale auth with a newer epoch after concurrent VerifyCookie revocation, and shares a single 3s nickname budget outside auth timeout', async () => {
    // 1) Distinct tag 20 values with leading/trailing whitespace or UTF-8 BOM MUST NOT collapse into the same key.
    expect(sanitizeHuyaMessageId('msg-1')).toBe('msg-1')
    expect(sanitizeHuyaMessageId('msg-1 ')).toBeUndefined()
    expect(sanitizeHuyaMessageId(' msg-1')).toBeUndefined()
    expect(sanitizeHuyaMessageId('\ufeffmsg-1')).toBeUndefined()

    // 2) High #1: state() committed auth and is awaiting nickname probe while a parallel send's VerifyCookie fails & revokes auth -> MUST NOT return canSend: true, accountEpoch: 2!
    let releaseNick!: () => void
    let markNickStarted!: () => void
    const nickStarted = new Promise<void>(resolve => { markNickStarted = resolve })
    const raceFetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321', userNick: '' })
      if (url === CHECK_NICK_URL) {
        markNickStarted()
        return await new Promise<Response>((done, reject) => {
          releaseNick = () => done(Response.json({ userNick: '慢昵称' }))
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      if (url === ROOM_URL) return new Response(ROOM_HTML)
      throw new Error(`Unexpected ${url}`)
    })
    const failVerifyWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(3) }))
      }
    })
    const { sender: raceSender } = createSender({
      fetchImpl: raceFetchImpl,
      createSocket: failVerifyWs.factory,
    })
    const pendingState = raceSender.state(undefined, true)
    await nickStarted
    // Core auth is committed at epoch 1; parallel send hits VerifyCookie failure and revokes auth -> epoch 2!
    const sendOutcome = await raceSender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '竞态撤销' })
    expect(sendOutcome).toMatchObject({ status: 'waiting-user', accountEpoch: 2, diagnostic: { reason: 'verify-cookie-failed' } })
    releaseNick?.()
    const staleState = await pendingState
    expect(staleState).toMatchObject({
      loggedIn: false,
      canSend: false,
      accountEpoch: 2,
      detail: { code: 'huya-account-changed' },
    })
    expect(raceSender.verifiedIdentity()).toBeNull()
    raceSender.dispose()

    // 3) Medium #2: slow 14s checkLogin + hanging 3s checkUserNick on explicit refresh=true MUST still return authenticated (NOT unavailable) and MUST NOT spend another 3s on getUserInfo!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let clock = 10_000
      let publicLookupCalls = 0
      const slowFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input)
        if (url === CHECK_LOGIN_URL) {
          await new Promise<void>(resolve => setTimeout(resolve, 14_000))
          return Response.json({ isLogined: true, uid: '54321', userNick: '' })
        }
        if (url === CHECK_NICK_URL) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        if (url.startsWith('https://user.huya.com/')) {
          publicLookupCalls++
          return Response.json({ code: 0, data: { uid: 54321, nick: '不应消耗第二个3秒' } })
        }
        throw new Error(`Unexpected ${url}`)
      })
      const { sender: slowSender } = createSender({
        now: () => clock,
        fetchImpl: slowFetch,
      })
      const refreshPromise = slowSender.state(undefined, true)
      clock += 14_000
      await vi.advanceTimersByTimeAsync(14_000)
      clock += 3_100
      await vi.advanceTimersByTimeAsync(3_100)
      const result = await refreshPromise
      expect(result).toMatchObject({
        loggedIn: true,
        canSend: true,
        loginState: 'authenticated',
        accountEpoch: 1,
      })
      expect(publicLookupCalls).toBe(0)
      slowSender.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('verifies Huya normal-room badge/sign-in/superfans color privileges, match-room URL-scoped cookies, and pre-dispatch locked-color blocking', async () => {
    // 1) Bounded bitmask checks for isHuyaFansSignedToday (1..64, out-of-range rejected, bit 63 signed int64 safe).
    expect(isHuyaFansSignedToday(0, 1, 1n)).toBe(true)
    expect(isHuyaFansSignedToday(0, 2, 1n)).toBe(false)
    expect(isHuyaFansSignedToday(0, 64, -0x8000_0000_0000_0000n)).toBe(true)
    expect(isHuyaFansSignedToday(0, 0, 1n)).toBe(false)
    expect(isHuyaFansSignedToday(0, 65, -1n)).toBe(false)
    expect(isHuyaFansSignedToday(-1, 1, 1n)).toBe(false)

    // 2) Normal room evaluation merges usingBadge when badgeCate === 1 and evaluates all 10 official colors.
    const normalPalette = buildHuyaNormalRoomColorPalette('huya:660000', {
      roomBadgeId: 5001n,
      usingBadgeId: 9001n,
      badges: [
        { badgeId: 5001n, badgeLevel: 2, vFlag: 0, badgeCate: 0, sfFlag: 0, sfVariety: 0 },
        { badgeId: 9001n, badgeLevel: 10, vFlag: 0, badgeCate: 1, sfFlag: 1, sfVariety: 0 },
      ],
      fansSignCode: 0,
      fansSignPos: 3,
      fansSignFlag: 4n,
    }, 10_000)
    expect(normalPalette.options.filter(item => item.unlocked).map(item => item.value)).toEqual([
      -1, 0x66ff99, 0xccff66, 0x22cece, 0xff706e, 0x85c4ff, 0xff6699,
    ])
    expect(normalPalette.options.find(item => item.value === 0xffcc00)?.unlocked).toBe(false)
    expect(normalPalette.options.find(item => item.value === 0xaa68ff)?.unlocked).toBe(false)

    // 3) Match room: queryTeamMedalConfig is sent WITHOUT cookies; queryUserTeamMedalList uses URL-scoped match.huya.com cookies.
    const requestedCookieUrls: string[] = []
    let matchCookieMode: 'valid' | 'missing' = 'valid'
    let configHadCookie = false
    const matchFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321', userNick: '虎牙观众' })
      if (url === ROOM_URL) return new Response(ROOM_HTML)
      if (url.startsWith('https://match.huya.com/match/teambadge/queryTeamMedalConfig')) {
        configHadCookie = new Headers(init?.headers).has('cookie')
        return Response.json({
          status: 200,
          data: { matchId: 888, colourLevelInfo: { '6750105': 1, '16738740': 6 } },
        })
      }
      if (url.startsWith('https://match.huya.com/match/teambadge/queryUserTeamMedalList')) {
        return Response.json({ status: 200, data: [{ level: 3 }] })
      }
      throw new Error(`Unexpected URL ${url}`)
    })
    const ws = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => emit('message', { data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 0 }) }))
      }
    })
    const { sender } = createSender({
      fetchImpl: matchFetch,
      createSocket: ws.factory,
      cookieHeader: async url => {
        requestedCookieUrls.push(url)
        if (url.startsWith('https://match.huya.com/')) {
          return matchCookieMode === 'valid' ? AUTH_COOKIE : ''
        }
        return AUTH_COOKIE
      },
    })

    const matchPalette = await sender.getDanmakuColors('huya:660000')
    expect(configHadCookie).toBe(false)
    expect(requestedCookieUrls.some(url => url.startsWith('https://match.huya.com/match/teambadge/queryUserTeamMedalList?matchId=888'))).toBe(true)
    expect(matchPalette.verified).toBe(true)
    expect(matchPalette.options.find(item => item.value === 6750105)?.unlocked).toBe(true)
    expect(matchPalette.options.find(item => item.value === 16738740)?.unlocked).toBe(false)

    // Pre-dispatch fail-closed when fresh verified cache proves color is locked.
    const blockedSend = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '未解锁颜色', color: 16738740 })
    expect(blockedSend).toMatchObject({ status: 'failed', diagnostic: { reason: 'color-not-unlocked' } })
    expect(ws.sent).toHaveLength(0)

    // Unlocked color dispatches cleanly.
    const okSend = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '赛事弹幕', color: 6750105 })
    expect(okSend.status).toBe('accepted')
    expect(ws.sent.filter(item => item.cmd === HUYA_WS_CMD.WUP_REQ)).toHaveLength(1)

    // Missing match.huya.com scoped cookie degrades cleanly to unverified palette without leaking checkLogin cookie.
    matchCookieMode = 'missing'
    const degraded = await sender.getDanmakuColors('huya:660000', undefined, true)
    expect(degraded.verified).toBe(false)
    expect(degraded.options.filter(item => item.unlocked).map(item => item.value)).toEqual([-1])
    sender.dispose()

    // Transient 503 OR incomplete match payload (positive matchId without colourLevelInfo) returns unverified palette without opening WS.
    for (const badConfigResp of [
      () => new Response('service unavailable', { status: 503 }),
      () => Response.json({ status: 200, data: { matchId: 123 } }),
    ]) {
      const failingConfigFetch = vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        if (url === CHECK_LOGIN_URL) return Response.json({ isLogined: true, uid: '54321', userNick: '虎牙观众' })
        if (url === ROOM_URL) return new Response(ROOM_HTML)
        if (url.startsWith('https://match.huya.com/match/teambadge/queryTeamMedalConfig')) {
          return badConfigResp()
        }
        throw new Error(`Unexpected URL ${url}`)
      })
      const failWs = createMockSocket(() => () => {})
      const { sender: failSender } = createSender({ fetchImpl: failingConfigFetch, createSocket: failWs.factory })
      const failedPalette = await failSender.getDanmakuColors('huya:660000')
      expect(failedPalette.verified).toBe(false)
      expect(failWs.factory).not.toHaveBeenCalled()
      failSender.dispose()
    }
  })

  it('rejects stale expectedEpoch before isLoginBusy and tags send-triggered anonymous revocation explicitly', async () => {
    let busy = false
    const { sender } = createSender({
      isLoginBusy: () => busy,
      fetchImpl: vi.fn<typeof fetch>(async (input) => {
        if (String(input) === CHECK_LOGIN_URL) return Response.json({ isLogined: false, uid: 0 })
        throw new Error(`Unexpected ${input}`)
      }),
    })
    try {
      // Simulate external re-login starting: invalidate() bumps epoch to 2 and sets isLoginBusy=true.
      sender.invalidate()
      busy = true
      const stale = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '旧epoch并发' })
      expect(stale).toMatchObject({
        status: 'failed',
        accountEpoch: 2,
        detail: { code: 'huya-account-changed' },
      })
      expect(stale.diagnostic).toBeUndefined()

      // Contrast: a matching-epoch send whose own checkLogin returns anonymous revokes auth and tags identity-anonymous.
      busy = false
      const revoked = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 2, text: '本次匿名撤销' })
      expect(revoked).toMatchObject({
        status: 'waiting-user',
        accountEpoch: 3,
        diagnostic: { reason: 'identity-anonymous' },
      })
    } finally {
      sender.dispose()
    }
  })

  it('tags send-auth-rejected only when send receipt login rejection itself revokes auth', async () => {
    const mockWs = createMockSocket(({ emit }) => (parsed) => {
      if (parsed.cmd === HUYA_WS_CMD.VERIFY_COOKIE_REQ) {
        queueMicrotask(() => emit('message', { data: verifyRspFrame(0) }))
      } else if (parsed.cmd === HUYA_WS_CMD.WUP_REQ && parsed.requestId) {
        queueMicrotask(() => emit('message', {
          data: sendRspFrame({ requestId: parsed.requestId!, rpcCode: 0, status: 1003, toast: 'RAW_SECRET 请先登录后发言' }),
        }))
      }
    })
    const { sender } = createSender({ createSocket: mockWs.factory })
    try {
      const result = await sender.send({ room: 'huya:660000', expectedUid: '54321', expectedEpoch: 1, text: '回执要求登录' })
      expect(result).toMatchObject({
        status: 'waiting-user',
        accountEpoch: 2,
        diagnostic: { reason: 'send-auth-rejected', platformCode: 1003 },
      })
      expect(JSON.stringify(result)).not.toContain('RAW_SECRET')
    } finally {
      sender.dispose()
    }
  })
})
