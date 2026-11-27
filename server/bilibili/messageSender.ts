/** One explicit plain-text HTTP danmaku send for Bilibili. Credentials never leave main. */
import type { ProxyConfig } from '../config'
import { diagnosticDetails } from '../errorDetails'
import { httpErrorDetails } from '../httpError'
import { networkContext, routeCandidates, type NetworkContext } from '../networkPolicy'
import { safeFetch } from '../safeFetch'
import { abortable, cancelBody, readPayload } from '../douyu/actionHttp'
import { signBilibili } from '../danmaku/bilibiliClient'
import { bilibiliId, bilibiliRoomNumber } from '../../src/core/bilibiliMetadata'
import {
  BILIBILI_MESSAGE_HARD_LIMIT,
  BILIBILI_SEND_COOLDOWN_MS,
  bilibiliCredentialStatus,
  bilibiliEmoteUnique,
  bilibiliMessageCodePointLength,
  bilibiliMessageReply,
  bilibiliMessageRoom,
  bilibiliMessageText,
  type PlatformMessageInput,
  type PlatformMessageOutcome,
  type PlatformSendState,
} from '../../src/core/bilibiliMessage'

const LIVE_ORIGIN = 'https://live.bilibili.com'
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav'
const ROOM_USER_INFO_URL = 'https://api.live.bilibili.com/xlive/web-room/v1/index/getInfoByUser'
const SEND_URL = 'https://api.live.bilibili.com/msg/send'
const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]
const TIMEOUT_MS = 15_000
const STATE_CACHE_MS = 15_000
const STATE_FAILURE_CACHE_MS = 2_500
const ROOM_LIMIT_CACHE_MS = 60_000
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const outcome = (
  status: PlatformMessageOutcome['status'],
  message: string,
  nextAllowedAt: number | null = null,
  detail?: unknown,
): PlatformMessageOutcome => ({
  status,
  message,
  nextAllowedAt,
  ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
})

function cookies(header: string): Map<string, string> {
  if (typeof header !== 'string' || header.length > 32_768 || /[\x00-\x1f\x7f]/.test(header)) {
    throw new Error('Invalid credentials')
  }
  const values = new Map<string, string>()
  for (const part of header.split(';')) {
    const match = /^\s*([!#$%&'*+.^_`|~A-Za-z0-9-]+)=([^;\s]*)\s*$/.exec(part)
    if (!match) {
      if (part.trim()) throw new Error('Invalid credentials')
      continue
    }
    if (values.has(match[1]!)) throw new Error('Ambiguous credentials')
    values.set(match[1]!, match[2]!)
  }
  return values
}

function authentication(header: string): string {
  const values = cookies(header)
  return JSON.stringify([values.get('SESSDATA') || '', values.get('DedeUserID') || '', values.get('bili_jct') || ''])
}

function hasBasicAuth(header: string): boolean {
  const values = cookies(header)
  return Boolean(values.get('SESSDATA') && /^[1-9]\d{0,19}$/.test(values.get('DedeUserID') ?? ''))
}

function sanitizeNickname(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clean = value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40)
  return clean || undefined
}

function extractWbiKey(navData: Record<string, unknown>): string | undefined {
  const wbi = record(navData.wbi_img)
  const seed = [wbi.img_url, wbi.sub_url]
    .map(url => typeof url === 'string' ? url.split('/').pop()!.split('.')[0] : '')
    .join('')
  if (!/^[0-9a-f]{64}$/i.test(seed)) return undefined
  return MIXIN.map(index => seed[index]).join('').slice(0, 32)
}

function parseModeInfoMessageId(data: Record<string, unknown>): string | undefined {
  const modeInfo = record(data.mode_info)
  let extra: Record<string, unknown> = {}
  if (typeof modeInfo.extra === 'string' && modeInfo.extra.length <= 16_384) {
    try { extra = record(JSON.parse(modeInfo.extra)) } catch { extra = {} }
  } else {
    extra = record(modeInfo.extra)
  }
  const idStr = typeof extra.id_str === 'string' ? extra.id_str.trim() : ''
  return /^[A-Za-z0-9_-]{1,80}$/.test(idStr) ? idStr : undefined
}

interface NavIdentity {
  status: 'authenticated' | 'anonymous' | 'unavailable'
  uid?: string
  nickname?: string
  wbiKey?: string
  detail?: import('../../src/core/errorDetails').ErrorDetails
}

export interface BilibiliMessageSenderDependencies {
  proxy: ProxyConfig
  cookieHeader: (url: string) => Promise<string>
  isLoginBusy?: () => boolean
  network?: () => NetworkContext
  userAgent?: string
  now?: () => number
  fetchImpl?: typeof fetch
  resolve?: (host: string) => Promise<string[]>
}

export class BilibiliMessageSender {
  private readonly lifetime = new AbortController()
  private active: AbortController | null = null
  private revision = 0
  private nextAllowedAt: number | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private cachedState: {
    authentication: string
    revision: number
    expiresAt: number
    wbiKey?: string
    value: PlatformSendState
  } | null = null
  private readingState: {
    authentication: string
    revision: number
    controller: AbortController
    promise: Promise<{ value: PlatformSendState; wbiKey?: string }>
  } | null = null
  private readonly roomLimits = new Map<string, { revision: number; authentication: string; expiresAt: number; length: number }>()

  constructor(private readonly deps: BilibiliMessageSenderDependencies) {
    this.now = deps.now ?? Date.now
    this.userAgent = deps.userAgent?.trim() || DEFAULT_USER_AGENT
  }

  /** Called before and after account transitions, login/logout or browser imports. */
  invalidate(): void {
    this.revision++
    this.cachedState = null
    this.readingState?.controller.abort()
    this.readingState = null
    this.roomLimits.clear()
    this.active?.abort()
  }

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
  }

  private signal(parent?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(TIMEOUT_MS), ...(parent ? [parent] : [])])
  }

  private async header(url: string, signal: AbortSignal): Promise<string> {
    const result = await abortable(this.deps.cookieHeader(url), signal)
    cookies(result)
    return result
  }

  private singleCandidateNetwork(): NetworkContext {
    const context = this.deps.network?.() ?? networkContext('bilibili')
    return {
      route: async raw => {
        const route = routeCandidates(await context.route(raw)).find(item => item.kind !== 'unsupported')
        return route ?? { kind: 'unsupported' }
      },
    }
  }

  private async request(
    url: string,
    hosts: readonly string[],
    header: string,
    signal: AbortSignal,
    options: {
      method: 'GET' | 'POST'
      referer: string
      body?: string
      contentType?: string
      dispatch?: () => void
    },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      Referer: options.referer,
      Origin: LIVE_ORIGIN,
      Accept: 'application/json, text/plain, */*',
      Cookie: header,
      ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
    }
    signal.throwIfAborted()
    options.dispatch?.()
    const work = safeFetch(
      url,
      { ...this.deps.proxy, enabled: true, hosts: [...hosts], allowNonStandardPorts: false, maxRedirects: 0 },
      {
        method: options.method,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal,
        network: this.singleCandidateNetwork(),
        fetchImpl: this.deps.fetchImpl,
        resolve: this.deps.resolve,
      },
    )
    void work.then(result => { if (signal.aborted) cancelBody(result.response) }, () => {})
    const result = await abortable(work, signal)
    if (result.finalUrl.href !== url) {
      cancelBody(result.response)
      throw new Error('Unexpected action destination')
    }
    return result.response
  }

  private async readNav(header: string, signal: AbortSignal): Promise<NavIdentity> {
    const response = await this.request(NAV_URL, ['api.bilibili.com'], header, signal, {
      method: 'GET',
      referer: `${LIVE_ORIGIN}/`,
    })
    if (!response.ok) {
      throw Object.assign(new Error('Identity unavailable'), await httpErrorDetails(response))
    }
    const raw = record(await readPayload(response, signal))
    const code = typeof raw.code === 'number' && Number.isSafeInteger(raw.code) ? raw.code : undefined
    const data = record(raw.data)
    if (code === -101 || (code === 0 && data.isLogin === false)) {
      this.cachedState = null
      return {
        status: 'anonymous',
        detail: diagnosticDetails({ status: response.status, platformCode: code }),
      }
    }
    const uid = bilibiliId(data.mid)
    if (code === 0 && data.isLogin === true && uid) {
      return {
        status: 'authenticated',
        uid,
        nickname: sanitizeNickname(data.uname),
        wbiKey: extractWbiKey(data),
      }
    }
    return {
      status: 'unavailable',
      detail: diagnosticDetails({ status: response.status, platformCode: code }),
    }
  }

  /**
   * Read room-specific danmaku length limit via `getInfoByUser` (WBI-signed when nav provided `wbi_img`).
   * Failures MUST NOT block sending; `1003212` remains the server-side fallback.
   */
  private async readRoomLimit(
    roomId: string,
    header: string,
    authKey: string,
    revision: number,
    wbiKey: string | undefined,
    signal: AbortSignal,
    refresh: boolean,
  ): Promise<number | undefined> {
    const cached = this.roomLimits.get(roomId)
    if (!refresh && cached && cached.revision === revision && cached.authentication === authKey && this.now() < cached.expiresAt) {
      return cached.length
    }
    try {
      const params: Record<string, string> = { room_id: roomId }
      const query = wbiKey
        ? signBilibili({ ...params, wts: String(Math.floor(this.now() / 1000)) }, wbiKey)
        : new URLSearchParams(params).toString()
      const url = `${ROOM_USER_INFO_URL}?${query}`
      const response = await this.request(url, ['api.live.bilibili.com'], header, signal, {
        method: 'GET',
        referer: `${LIVE_ORIGIN}/${roomId}`,
      })
      if (!response.ok) {
        cancelBody(response)
        return undefined
      }
      const root = record(await readPayload(response, signal))
      if (root.code !== 0) return undefined
      const property = record(record(root.data).property)
      const danmu = record(property.danmu)
      const rawLength = danmu.length
      if (typeof rawLength === 'number' && Number.isSafeInteger(rawLength) && rawLength > 0 && rawLength <= BILIBILI_MESSAGE_HARD_LIMIT) {
        if (revision === this.revision && !signal.aborted) {
          this.roomLimits.set(roomId, {
            revision,
            authentication: authKey,
            expiresAt: this.now() + ROOM_LIMIT_CACHE_MS,
            length: rawLength,
          })
        }
        return rawLength
      }
      return undefined
    } catch {
      return undefined
    }
  }

  private async readBaseState(
    sendHeader: string,
    signal: AbortSignal,
    revision: number,
  ): Promise<{ value: PlatformSendState; wbiKey?: string }> {
    const navHeader = await this.header(NAV_URL, signal)
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) throw new Error('Account changed')
    const identity = await this.readNav(navHeader, signal)
    if (revision !== this.revision || signal.aborted || this.deps.isLoginBusy?.()) throw new Error('Account changed')
    const latestSendHeader = await this.header(SEND_URL, signal)
    if (revision !== this.revision || authentication(sendHeader) !== authentication(latestSendHeader)) {
      throw new Error('Account changed')
    }
    if (identity.status === 'anonymous') {
      return {
        value: {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'expired',
          message: '哔哩哔哩登录已失效，请重新登录',
          detail: identity.detail,
        },
      }
    }
    if (identity.status !== 'authenticated' || !identity.uid) {
      return {
        value: {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'unavailable',
          message: '暂时无法确认哔哩哔哩账号状态，请刷新后重试',
          detail: identity.detail,
        },
      }
    }
    const credential = bilibiliCredentialStatus(latestSendHeader)
    if (!credential.canSend) {
      return {
        wbiKey: identity.wbiKey,
        value: {
          platform: 'bilibili',
          loggedIn: true,
          canSend: false,
          loginState: 'authenticated',
          uid: identity.uid,
          nickname: identity.nickname,
          missingCredentialFields: credential.missingCredentialFields,
          message: '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送',
          detail: diagnosticDetails({ code: 'bilibili-csrf-missing', missingCredentialFields: credential.missingCredentialFields }),
        },
      }
    }
    return {
      wbiKey: identity.wbiKey,
      value: {
        platform: 'bilibili',
        loggedIn: true,
        canSend: true,
        loginState: 'authenticated',
        uid: identity.uid,
        nickname: identity.nickname,
        message: '可发送普通文字弹幕',
      },
    }
  }

  async state(room?: string, parent?: AbortSignal, refresh = false): Promise<PlatformSendState> {
    const signal = this.signal(parent)
    const revision = this.revision
    let authKey: string | null = null
    const busy = (): PlatformSendState => ({
      platform: 'bilibili',
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      message: '正在重新登录哔哩哔哩',
    })
    try {
      if (this.deps.isLoginBusy?.()) return busy()
      const sendHeader = await this.header(SEND_URL, signal)
      if (this.deps.isLoginBusy?.()) return busy()
      if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
      if (!hasBasicAuth(sendHeader)) {
        return {
          platform: 'bilibili',
          loggedIn: false,
          canSend: false,
          loginState: 'signed-out',
          message: '登录哔哩哔哩后可发送弹幕',
        }
      }
      authKey = authentication(sendHeader)
      let base: PlatformSendState
      let wbiKey: string | undefined
      const cached = this.cachedState
      if (!refresh && cached && cached.authentication === authKey && cached.revision === revision && this.now() < cached.expiresAt) {
        base = structuredClone(cached.value)
        wbiKey = cached.wbiKey
      } else {
        let reading = this.readingState
        if (!reading || reading.authentication !== authKey || reading.revision !== revision) {
          reading?.controller.abort()
          const controller = new AbortController()
          const sharedSignal = this.signal(controller.signal)
          const promise = this.readBaseState(sendHeader, sharedSignal, revision).then(result => {
            if (revision === this.revision && !sharedSignal.aborted && !this.deps.isLoginBusy?.()) {
              this.cachedState = {
                authentication: authKey!,
                revision,
                wbiKey: result.wbiKey,
                value: result.value,
                expiresAt: this.now() + (result.value.loginState === 'authenticated' ? STATE_CACHE_MS : STATE_FAILURE_CACHE_MS),
              }
            }
            return result
          }).finally(() => {
            if (this.readingState?.promise === promise) this.readingState = null
          })
          reading = { authentication: authKey, revision, controller, promise }
          this.readingState = reading
        }
        const resolved = await abortable(reading.promise, signal)
        if (this.deps.isLoginBusy?.()) return busy()
        if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
        base = structuredClone(resolved.value)
        wbiKey = resolved.wbiKey
      }
      if (base.canSend && bilibiliMessageRoom(room)) {
        const roomId = room.slice(9)
        const maxLength = await this.readRoomLimit(roomId, sendHeader, authKey, revision, wbiKey, signal, refresh)
        if (this.deps.isLoginBusy?.()) return busy()
        if (revision !== this.revision || signal.aborted) throw new Error('Account changed')
        if (maxLength !== undefined) base.maxLength = maxLength
      }
      return base
    } catch (error) {
      if (this.deps.isLoginBusy?.()) return busy()
      const value: PlatformSendState = {
        platform: 'bilibili',
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法核对哔哩哔哩账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(error),
      }
      if (authKey !== null && revision === this.revision && !signal.aborted) {
        this.cachedState = {
          authentication: authKey,
          revision,
          value,
          expiresAt: this.now() + STATE_FAILURE_CACHE_MS,
        }
      }
      return value
    }
  }

  async send(
    input: PlatformMessageInput,
    parent?: AbortSignal,
    current: () => boolean = () => true,
  ): Promise<PlatformMessageOutcome> {
    const isEmote = input?.dmType === 1
    if (input?.dmType !== undefined && input.dmType !== 1) {
      return outcome('failed', '哔哩哔哩弹幕类型无效，未发送弹幕。')
    }
    const text = isEmote ? bilibiliEmoteUnique(input?.text) : bilibiliMessageText(input?.text)
    const reply = bilibiliMessageReply(input?.reply)
    if (!text || !bilibiliMessageRoom(input?.room) || !bilibiliId(input?.expectedUid) || reply === null || (isEmote && reply !== undefined)) {
      return outcome('failed', '弹幕内容、回复目标或哔哩哔哩房间无效，未发送弹幕。')
    }
    if (this.deps.isLoginBusy?.()) return outcome('waiting-user', '哔哩哔哩正在重新登录，请等待登录完成。未发送弹幕。')
    if (this.lifetime.signal.aborted || parent?.aborted || !current()) return outcome('failed', '发送已取消。未发送弹幕。')
    if (this.active) return outcome('waiting-user', '上一条哔哩哔哩发送仍在等待结果')
    if (this.nextAllowedAt !== null && this.nextAllowedAt > this.now()) {
      return outcome('waiting-user', '请等待哔哩哔哩发言冷却结束', this.nextAllowedAt)
    }

    const roomId = bilibiliRoomNumber(input.room.slice(9))
    if (!roomId) return outcome('failed', '哔哩哔哩房间号无效，未发送弹幕。')

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    let dispatched = false
    const check = () => {
      signal.throwIfAborted()
      if (revision !== this.revision || !current() || this.deps.isLoginBusy?.()) throw new Error('Send context changed')
    }

    try {
      const sendHeader = await this.header(SEND_URL, signal)
      check()
      if (!hasBasicAuth(sendHeader)) return outcome('waiting-user', '请先登录哔哩哔哩。未发送弹幕。')
      const credential = bilibiliCredentialStatus(sendHeader)
      if (!credential.canSend) {
        return outcome('waiting-user', '当前哔哩哔哩登录缺少发弹幕凭据（bili_jct），请重新登录后再发送。未发送弹幕。', null, {
          code: 'bilibili-csrf-missing',
          missingCredentialFields: credential.missingCredentialFields,
        })
      }
      const authKey = authentication(sendHeader)
      const cachedLimit = this.roomLimits.get(roomId)
      if (!isEmote && cachedLimit && cachedLimit.revision === revision && cachedLimit.authentication === authKey
        && this.now() < cachedLimit.expiresAt && bilibiliMessageCodePointLength(text) > cachedLimit.length) {
        return outcome('failed', `弹幕超过当前直播间字数上限（最多 ${cachedLimit.length} 字），未发送弹幕。`)
      }

      const navHeader = await this.header(NAV_URL, signal)
      check()
      const identity = await this.readNav(navHeader, signal)
      check()
      if (identity.status === 'anonymous') {
        return outcome('waiting-user', '哔哩哔哩登录已失效，未发送弹幕。请重新登录。', null, identity.detail)
      }
      if (identity.status !== 'authenticated' || !identity.uid) {
        return outcome('waiting-user', '暂时无法核对哔哩哔哩发送账号，请检查网络并刷新后重试。未发送弹幕。', null, identity.detail)
      }
      if (identity.uid !== input.expectedUid) {
        return outcome('waiting-user', '哔哩哔哩发送账号已变化，请刷新账号状态。未发送弹幕。')
      }

      const latestSendHeader = await this.header(SEND_URL, signal)
      check()
      if (authentication(latestSendHeader) !== authKey) throw new Error('Account changed')
      const cookieMap = cookies(latestSendHeader)
      const csrf = cookieMap.get('bili_jct')
      if (!csrf || cookieMap.get('DedeUserID') !== identity.uid) {
        return outcome('waiting-user', '哔哩哔哩发送凭据已变化，请刷新账号状态。未发送弹幕。')
      }

      const form = new URLSearchParams({
        roomid: roomId,
        msg: text,
        rnd: String(Math.floor(this.now() / 1000)),
        fontsize: '25',
        color: '16777215',
        mode: '1',
        bubble: '0',
        room_type: '0',
        jumpfrom: '0',
        statistics: '{"appId":100,"platform":5}',
        csrf,
        csrf_token: csrf,
      })
      if (isEmote) {
        form.set('dm_type', '1')
      } else if (reply) {
        form.set('reply_mid', reply.mid)
        form.set('reply_attr', '0')
        form.set('replay_dmid', reply.dmid)
      }

      check()
      const response = await this.request(SEND_URL, ['api.live.bilibili.com'], latestSendHeader, signal, {
        method: 'POST',
        referer: `${LIVE_ORIGIN}/${roomId}`,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
        body: form.toString(),
        dispatch: () => {
          check()
          this.nextAllowedAt = this.now() + BILIBILI_SEND_COOLDOWN_MS
          dispatched = true
        },
      })

      const report = (
        value: PlatformMessageOutcome,
        reason: NonNullable<PlatformMessageOutcome['diagnostic']>['reason'],
        platformCode?: number,
      ): PlatformMessageOutcome => ({
        ...value,
        diagnostic: {
          reason,
          httpStatus: response.status,
          ...(platformCode === undefined ? {} : { platformCode }),
        },
        ...(value.status === 'accepted'
          ? {}
          : {
              detail: diagnosticDetails(value.detail ?? {
                reason,
                status: response.status,
                statusText: response.statusText,
                ...(platformCode === undefined ? {} : { platformCode }),
              }),
            }),
      })

      if (response.status === 429) {
        const retry = response.headers.get('retry-after') ?? ''
        const seconds = /^\d{1,5}$/.test(retry) ? Math.max(5, Math.min(300, Number(retry))) : 30
        this.nextAllowedAt = Math.max(this.nextAllowedAt ?? 0, this.now() + seconds * 1000)
        const detail = await httpErrorDetails(response)
        return report(outcome('waiting-user', '发送过于频繁，请稍后再试。不会自动重发。', this.nextAllowedAt, detail), 'rate-limited')
      }

      const rawPayload = await readPayload(response, signal)
      check()
      const root = record(rawPayload)
      const platformCode = typeof root.code === 'number' && Number.isSafeInteger(root.code) ? root.code : undefined

      if (platformCode !== undefined && platformCode !== 0) {
        if (platformCode === -101) {
          this.cachedState = null
          return report(outcome('waiting-user', '哔哩哔哩登录已失效，请重新登录。不会自动重发。', this.nextAllowedAt), 'login-required', platformCode)
        }
        if (platformCode === -111) {
          this.cachedState = null
          return report(outcome('waiting-user', '哔哩哔哩安全校验（CSRF）未通过，请重新登录后再试。不会自动重发。', this.nextAllowedAt), 'csrf-invalid', platformCode)
        }
        if (platformCode === -400) {
          return report(outcome('waiting-user', '哔哩哔哩拒绝了本次请求参数。不会自动重发。', this.nextAllowedAt), 'platform-rejected', platformCode)
        }
        if (platformCode === 10031) {
          return report(outcome('waiting-user', '发送频率过快，请稍后再试。不会自动重发。', this.nextAllowedAt), 'rate-limited', platformCode)
        }
        if (platformCode === 1003212) {
          return report(outcome('waiting-user', '弹幕超出当前直播间字数限制。不会自动重发。', this.nextAllowedAt), 'length-exceeded', platformCode)
        }
        return report(
          outcome('waiting-user', `哔哩哔哩未受理本次弹幕（错误码 ${platformCode}）。不会自动重发。`, this.nextAllowedAt),
          'platform-rejected',
          platformCode,
        )
      }

      if (!response.ok) {
        return report(
          outcome('waiting-user', response.status === 403 ? '哔哩哔哩拒绝了此次发送。不会自动重发。' : UNCERTAIN, this.nextAllowedAt),
          'http-rejected',
          platformCode,
        )
      }

      if (platformCode !== 0) {
        return report(outcome('waiting-user', UNCERTAIN, this.nextAllowedAt), 'invalid-receipt', platformCode)
      }

      const messageField = typeof root.message === 'string' ? root.message.trim() : ''
      const msgField = typeof root.msg === 'string' ? root.msg.trim() : ''
      const silentNotice = messageField || msgField
      if (silentNotice !== '') {
        if (silentNotice === 'msg in 1s') {
          return report(outcome('waiting-user', '发送间隔过短，请稍后再试。不会自动重发。', this.nextAllowedAt), 'rate-limited', 0)
        }
        const silentMessage = silentNotice === 'msg repeat'
          ? '弹幕内容与近期发言重复，已被平台拦截。不会自动重发。'
          : silentNotice === 'max limit exceeded'
            ? '弹幕触发平台发言上限限制，未上屏。不会自动重发。'
            : '弹幕已被平台过滤，未上屏。不会自动重发。'
        return report(outcome('failed', silentMessage, this.nextAllowedAt), 'silent-filtered', 0)
      }

      const messageId = parseModeInfoMessageId(record(root.data))
      return {
        ...report(outcome('accepted', '哔哩哔哩已接收，等待直播间确认。不会自动重发。', this.nextAllowedAt), 'receipt-received', 0),
        ...(messageId ? { messageId } : {}),
      }
    } catch (error) {
      return outcome(
        dispatched ? 'waiting-user' : 'failed',
        dispatched ? UNCERTAIN : '无法完成哔哩哔哩发送前检查，未发送弹幕',
        dispatched ? this.nextAllowedAt : null,
        error,
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
