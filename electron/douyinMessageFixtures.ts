/** Disposable offline transports. Only the E2E bootstrap can construct this fixture. */
import { generateKeyPairSync } from 'node:crypto'
import { syntheticDouyinPage, syntheticDouyinRoom } from '../server/platforms/fixtures/douyinFixture'
import { syntheticDouyinFrame } from '../server/danmaku/fixtures/douyin-synthetic'
import { DOUYIN_USER_AGENT, type DouyinDanmakuRoom } from '../server/platforms/douyinDanmaku'
import type { NetworkWebSocketLike } from '../server/danmaku/types'
import { DOUYIN_SIGNING_TIME_URL } from '../server/douyin/signingResources'
import {
  DOUYIN_SIGNING_ORIGIN,
  douyinCookieFingerprint,
  parseDouyinSigningSnapshot,
  type DouyinSigningMaterial,
} from '../server/douyin/signingMaterial'
import type { PluginNetRequest, PluginNetResponse, PluginPlatformAuthStatus } from '../packages/plugin-sdk'

const SYNTHETIC_DOUYIN_COOKIE = 'sessionid=synthetic-offline-only; UIFID=synthetic-offline-device'

function encodeVarint(value: bigint): number[] {
  let remaining = value
  const out: number[] = []
  while (remaining >= 0x80n) {
    out.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

function encodeProtoField(id: number, value: bigint | string | Uint8Array): Uint8Array {
  if (typeof value === 'bigint') {
    return Uint8Array.from([...encodeVarint(BigInt(id) << 3n), ...encodeVarint(value)])
  }
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  return Uint8Array.from([...encodeVarint((BigInt(id) << 3n) | 2n), ...encodeVarint(BigInt(bytes.byteLength)), ...bytes])
}

function encodeOfflineDouyinImFetchResponse(): Uint8Array<ArrayBuffer> {
  const parts = [
    encodeProtoField(2, 'synthetic-cursor'),
    encodeProtoField(5, 'synthetic-internal'),
    encodeProtoField(8, 15n),
    encodeProtoField(9, 1n),
    encodeProtoField(14, 'wss://webcast100-ws-web-hl.douyin.com/webcast/im/push/v2/'),
  ]
  return Uint8Array.from(parts.flatMap(part => [...part]))
}

function makeOfflineDouyinSsrPage(webRoom = '100'): string {
  const state = {
    roomStore: {
      roomInfo: {
        web_rid: webRoom,
        roomId: '9000000000000000001',
        room: syntheticDouyinRoom(),
      },
    },
  }
  const payload = ['$', 'div', null, { state, user_unique_id: '9000000000000000002' }]
  return `<html><script>self.__pace_f.push(${JSON.stringify([1, `0:${JSON.stringify(payload)}\n`])})</script></html>`
}

function buildSyntheticDouyinSigningMaterial(): DouyinSigningMaterial {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const rawPub = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from(jwk.y!, 'base64url'),
  ]).toString('base64')
  return parseDouyinSigningSnapshot({
    origin: DOUYIN_SIGNING_ORIGIN,
    accountUid: '12345',
    cookieFingerprint: douyinCookieFingerprint(SYNTHETIC_DOUYIN_COOKIE),
    userAgent: DOUYIN_USER_AGENT,
    cryptData: JSON.stringify({
      ec_privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      ec_publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    }),
    serverData: JSON.stringify({
      ticket: 'synthetic-offline-ticket-1',
      ts_sign: 'ts.2.synthetic-offline',
      client_cert: `pub.${rawPub}`,
    }),
  }, Date.now())
}

export type DouyinSendFixtureScenario = 'accepted' | 'challenge' | 'unknown' | 'logged-out' | 'token-unavailable' | 'http-forbidden' | 'rate-limited' | 'saved-login'
export class DouyinMessageFixtures {
  enabled = false
  private scenario: DouyinSendFixtureScenario = 'accepted'
  private sent: Array<{ room: string; text: string; signed: boolean; ticketSigned: boolean; pageGuard: boolean }> = []
  private tokenRequests = 0
  private authRevision = 1
  private cachedSigningMaterial: DouyinSigningMaterial | null = null
  enable(scenario: DouyinSendFixtureScenario): void {
    if (!['accepted','challenge','unknown','logged-out','token-unavailable','http-forbidden','rate-limited','saved-login'].includes(scenario)) throw new Error('Invalid Douyin send fixture')
    this.enabled = true; this.scenario = scenario; this.authRevision += 1; this.sent = []; this.tokenRequests = 0
  }
  get usesStoredLogin(): boolean { return this.scenario === 'saved-login' }
  header = async (_url: string): Promise<string> => !this.enabled || this.scenario === 'logged-out' ? ''
    : SYNTHETIC_DOUYIN_COOKIE
  signingMaterial(): DouyinSigningMaterial | null {
    if (!this.enabled || this.scenario === 'logged-out' || this.usesStoredLogin) return null
    this.cachedSigningMaterial ??= buildSyntheticDouyinSigningMaterial()
    return this.cachedSigningMaterial
  }
  pluginAuthRevision(): { readonly revision: string; readonly busy: boolean } | null {
    if (!this.enabled || this.usesStoredLogin) return null
    return { revision: String(this.authRevision), busy: false }
  }
  pluginAuthStatus(): PluginPlatformAuthStatus | null {
    if (!this.enabled || this.usesStoredLogin) return null
    const loggedIn = this.scenario !== 'logged-out'
    return {
      platform: 'douyin',
      loggedIn,
      busy: false,
      revision: String(this.authRevision),
      ...(loggedIn ? { uid: '12345', nickname: '离线抖音测试账号' } : {}),
      expiresAt: null,
    }
  }
  async pluginNetRequest(input: PluginNetRequest, signal: AbortSignal): Promise<PluginNetResponse | null> {
    if (!this.enabled) return null
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const url = new URL(input.url)
    const method = (input.method ?? 'GET').toUpperCase()
    if (url.origin === 'https://live.douyin.com' && url.pathname === '/100' && method === 'GET') {
      const headers = new Headers(input.headers)
      // Only DouyinMessageSender sets `Origin: https://live.douyin.com` and requires `x-tt-argus: 1`;
      // DouyinDanmakuClient fetches the SSR page with optional cookies and no Origin header.
      const isSenderRoomCheck = headers.get('origin') === 'https://live.douyin.com'
      if (isSenderRoomCheck && headers.get('x-tt-argus') !== '1') {
        return { status: 403, ok: false, url: input.url, headers: {}, bodyText: 'Synthetic gateway rejection', dispatched: true }
      }
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyText: makeOfflineDouyinSsrPage('100'),
        setCookies: ['ttwid=synthetic-anonymous; Path=/; Secure'],
        dispatched: true,
      }
    }
    if (url.origin === 'https://live.douyin.com' && url.pathname === '/webcast/im/fetch/' && method === 'GET') {
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/octet-stream' },
        bodyText: '',
        bodyBytes: encodeOfflineDouyinImFetchResponse(),
        dispatched: true,
      }
    }
    if (url.origin === 'https://ttwid.bytedance.com' && url.pathname === '/ttwid/union/register/' && method === 'POST') {
      return {
        status: 200,
        ok: true,
        url: input.url,
        headers: { 'content-type': 'application/json' },
        bodyText: '{}',
        setCookies: ['ttwid=synthetic-anonymous; Path=/; Secure'],
        dispatched: true,
      }
    }
    if (
      (url.href === DOUYIN_SIGNING_TIME_URL && method === 'POST')
      || (url.origin === 'https://mssdk.bytedance.com' && url.pathname === '/web/r/token' && method === 'POST')
      || (url.origin === 'https://live.douyin.com' && (url.pathname === '/webcast/user/me/' || url.pathname === '/webcast/room/chat/') && method === 'GET')
    ) {
      const res = await this.request(input.url, {
        method,
        headers: input.headers,
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
        signal,
      })
      const headers: Record<string, string> = {}
      res.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
      return {
        status: res.status,
        ok: res.ok,
        url: input.url,
        headers,
        bodyText: await res.text(),
        dispatched: true,
      }
    }
    return null
  }
  request: typeof fetch = async (input, init) => {
    if (!this.enabled) throw new Error('Douyin send fixture is disabled')
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href===DOUYIN_SIGNING_TIME_URL && init?.method==='POST') {
      const headers=new Headers(init.headers)
      if (headers.has('cookie') || headers.has('authorization')) throw new Error('Credential leak in synthetic clock request')
      return new Response(null,{headers:{'bd-ticket-guard-ts':String(Math.floor(Date.now()/1000))}})
    }
    if (url.origin === 'https://mssdk.bytedance.com' && url.pathname === '/web/r/token' && init?.method === 'POST') {
      const headers = new Headers(init.headers)
      if (headers.has('cookie') || headers.has('authorization')) throw new Error('Credential leak in offline token bootstrap')
      this.tokenRequests++
      return new Response(null,{ status:this.scenario === 'token-unavailable' ? 503 : 200,headers:{ 'x-ms-token':'a'.repeat(164) } })
    }
    if (url.origin !== 'https://live.douyin.com' || init?.method !== 'GET') throw new Error('Unexpected offline action')
    if (new Headers(init.headers).get('x-tt-argus') !== '1') return new Response('Synthetic gateway rejection',{ status:403 })
    if (url.pathname === '/webcast/user/me/') {
      const authenticated=!this.usesStoredLogin || /(?:^|;\s*)sessionid=synthetic-embedded-session(?:;|$)/.test(new Headers(init.headers).get('cookie')??'')
      return Response.json(authenticated ? { status_code:0,data:{id_str:'12345',nickname:'离线抖音测试账号'} } : {status_code:20003})
    }
    if (url.pathname === '/100') return new Response(syntheticDouyinPage())
    if (url.pathname !== '/webcast/room/chat/' || url.searchParams.get('room_id') !== '9000000000000000001' || this.sent.length >= 16) throw new Error('Unexpected offline target')
    const text = url.searchParams.get('content') ?? ''
    const headers=new Headers(init.headers)
    const ticketSigned=!!headers.get('bd-ticket-guard-client-data') && headers.get('bd-ticket-guard-version')==='2'
    const pageGuard=/(?:^|;\s*)bd-web-sign-page-guard=/.test(headers.get('cookie')||'')
    if (this.usesStoredLogin && (!ticketSigned || !pageGuard)) throw new Error('Stored-login fixture requires the complete ticket-signing path')
    this.sent.push({ room:url.searchParams.get('room_id')!, text, signed:!!url.searchParams.get('a_bogus'),ticketSigned,pageGuard })
    if (this.scenario === 'challenge') return Response.json({ status_code:500 },{ status:403, headers:{ 'bdturing-verify':'synthetic-offline-challenge' } })
    if (this.scenario === 'http-forbidden') return new Response('Synthetic gateway rejection',{ status:403 })
    if (this.scenario === 'rate-limited') return new Response(null,{ status:429,headers:{ 'retry-after':'60' } })
    if (this.scenario === 'unknown') throw new Error('Synthetic lost response')
    return Response.json({ status_code:0, data:{ msg_id_str:'9000000000000000003', content:text } })
  }
  room(webRoom: string): DouyinDanmakuRoom {
    if (!this.enabled || webRoom !== '100') throw new Error('Unexpected offline room')
    return { webRoom, roomId:'9000000000000000001', userUniqueId:'9000000000000000002', cookie:'ttwid=synthetic-anonymous',
      userAgent:DOUYIN_USER_AGENT, cursor:'synthetic-cursor', internalExt:'synthetic-internal', pushServer:'wss://webcast100-ws-web-hl.douyin.com/webcast/im/push/v2/', heartbeatMs:15000 }
  }
  socket(): NetworkWebSocketLike {
    const listeners = new Map<string,(event: { data?: Uint8Array }) => void>()
    let closed = false
    let openScheduled = false
    return {
      binaryType: 'arraybuffer',
      send() {},
      close() { closed = true; listeners.clear() },
      addEventListener(type, listener) {
        listeners.set(type, listener)
        if (type === 'open' && !openScheduled) {
          openScheduled = true
          queueMicrotask(() => {
            if (!closed) {
              listeners.get('open')?.({})
              listeners.get('message')?.({ data: syntheticDouyinFrame() })
            }
          })
        }
      },
    }
  }
  snapshot() { return { scenario:this.scenario, tokenRequests:this.tokenRequests, sent:this.sent.map(value => ({ ...value })) } }
}
