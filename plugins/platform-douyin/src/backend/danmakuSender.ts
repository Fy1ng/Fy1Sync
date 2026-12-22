/**
 * Douyin plain-text danmaku sender for the standalone Douyin plugin.
 * Full behavioral parity with Fy1Sync's `server/douyin/messageSender.ts` and `src/core/douyinMessage.ts`:
 * - Uses `ctx.auth.getStatus('douyin')`, `ctx.auth.getCookieHeader('douyin', url)`,
 *   and `ctx.auth.getPlatformCredentials('douyin', 'signing')` (accepting either validated
 *   `DouyinSigningMaterial` or raw `DouyinSigningSnapshot`).
 * - Verifies signing readiness, cooldown (5s / 429 retry-after), auth-epoch stability,
 *   cookie fingerprint & account UID match, and room live status before dispatching ONE signed GET.
 * - Never performs blind retries on uncertain outcomes; redacts all secrets from diagnostics.
 */

import type {
  PluginAuthContext,
  PluginNetRequest,
  PluginNetResponse,
} from '../../../../packages/plugin-sdk'
import {
  abortable,
  asRecord,
  diagnosticDetails,
  DOUYIN_ORIGIN,
  DOUYIN_PLATFORM_ID,
  DOUYIN_REFERER,
  httpResponseErrorDetails,
  isValidUint64Id,
  MAX_DOUYIN_RESPONSE_BYTES,
  readHeaderCaseInsensitive,
  type ErrorDetails,
} from './constants'
import {
  acquireDouyinHttpToken,
  DOUYIN_LOGIN_IDENTITY_URL,
  douyinBrowserUserAgent,
  douyinBrowserVersion,
  douyinCookieFingerprint,
  douyinGuardDiagnostics,
  DouyinSigningResources,
  extractDouyinSigningMaterial,
  parseDouyinLoginIdentity,
  signDouyinHttpQuery,
  signDouyinPageGuard,
  signDouyinTicketHeaders,
  type DouyinSigningMaterial,
} from './httpSigning'
import { parseDouyinPage } from './pageParser'

export const DOUYIN_MESSAGE_LIMIT = 50
const SEND_URL = `${DOUYIN_ORIGIN}/webcast/room/chat/`
const COOLDOWN_MS = 5_000
const TIMEOUT_MS = 15_000
const STATE_CACHE_MS = 15_000
const STATE_FAILURE_CACHE_MS = 2_500
const MAX_JSON_BYTES = 1_048_576
const UNCERTAIN = '未能确认发送结果。请先到官方直播间核对，不要重复发送。'
const SEND_UNAVAILABLE = '请重新登录抖音后再发送'

export function douyinMessageText(value: unknown): string | null {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f\ud800-\udfff]/u.test(value)) return null
  const text = value.trim()
  return text.length > 0 && text.length <= DOUYIN_MESSAGE_LIMIT ? text : null
}

export function douyinMessageRoom(value: unknown): value is string {
  return typeof value === 'string' && /^douyin:[1-9]\d{0,19}$/.test(value) && isValidUint64Id(value.slice(7))
}

export interface DouyinSendState {
  loggedIn: boolean
  canSend: boolean
  loginState?: 'authenticated' | 'signed-out' | 'expired' | 'unavailable' | 'authenticating'
  uid?: string
  nickname?: string
  message: string
  detail?: ErrorDetails
}

export interface DouyinMessageInput {
  room: string
  text: string
  expectedUid: string
}

export interface DouyinMessageOutcome {
  status: 'accepted' | 'waiting-user' | 'failed'
  message: string
  nextAllowedAt: number | null
  messageId?: string
  detail?: ErrorDetails
  diagnostic?: {
    reason:
      | 'verification-required'
      | 'rate-limited'
      | 'http-rejected'
      | 'platform-rejected'
      | 'invalid-receipt'
      | 'receipt-received'
    httpStatus: number
    platformCode?: number
    guardResultPresent?: true
    guardResult?: number
    guardSecurityResultPresent?: true
    guardSecurityResult?: number
  }
}

export interface DouyinMessageSenderDeps {
  readonly net: {
    request(input: PluginNetRequest, signal?: AbortSignal): Promise<PluginNetResponse>
  }
  readonly auth?: Pick<PluginAuthContext, 'getStatus' | 'getCookieHeader' | 'getPlatformCredentials'>
  readonly now?: () => number
  readonly monotonic?: () => number
  readonly userAgent?: string
  readonly signingResources?: Pick<DouyinSigningResources, 'peerPublicKey' | 'timestampSeconds' | 'invalidate' | 'dispose'>
  /** Explicit offline test mode only when no real signing material is supplied. */
  readonly syntheticProtocol?: true
}

interface SigningContext {
  material: DouyinSigningMaterial
  peerPublicKeyPem: string
}

function outcome(
  status: DouyinMessageOutcome['status'],
  message: string,
  nextAllowedAt: number | null = null,
  detail?: unknown,
): DouyinMessageOutcome {
  return {
    status,
    message,
    nextAllowedAt,
    ...(detail === undefined ? {} : { detail: diagnosticDetails(detail) }),
  }
}

function parseCookies(header: string): Map<string, string> {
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

function authFingerprintKey(header: string): string {
  const values = parseCookies(header)
  return JSON.stringify([values.get('sessionid') || '', values.get('sessionid_ss') || ''])
}

function hasAuthentication(header: string): boolean {
  const values = parseCookies(header)
  return Boolean(values.get('sessionid') || values.get('sessionid_ss'))
}

function parseJsonBody(bodyText: string): Record<string, unknown> {
  if (!bodyText || Buffer.byteLength(bodyText) > MAX_JSON_BYTES) return {}
  try {
    return asRecord(JSON.parse(bodyText))
  } catch {
    return {}
  }
}

export class DouyinMessageSender {
  private readonly lifetime = new AbortController()
  private active: AbortController | null = null
  private revision = 0
  private nextAllowedAt: number | null = null
  private readonly now: () => number
  private readonly userAgent: string
  private readonly resources: Pick<DouyinSigningResources, 'peerPublicKey' | 'timestampSeconds' | 'invalidate' | 'dispose'>
  private cachedState: { authentication: string; authRevision: string; revision: number; expiresAt: number; value: DouyinSendState } | null = null
  private readingState: { authentication: string; authRevision: string; revision: number; controller: AbortController; promise: Promise<DouyinSendState> } | null = null

  constructor(private readonly deps: DouyinMessageSenderDeps) {
    this.now = deps.now ?? Date.now
    this.userAgent = douyinBrowserUserAgent(deps.userAgent)
    this.resources = deps.signingResources ?? new DouyinSigningResources({
      net: deps.net,
      now: deps.now,
      monotonic: deps.monotonic,
      userAgent: this.userAgent,
    })
  }

  /** Called on `auth:changed` for Douyin or plugin deactivation. */
  invalidate(): void {
    this.revision++
    this.cachedState = null
    this.readingState?.controller.abort()
    this.readingState = null
    this.active?.abort()
    this.resources.invalidate()
  }

  dispose(): void {
    this.invalidate()
    this.lifetime.abort()
    this.resources.dispose()
  }

  private signal(parent?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(TIMEOUT_MS), ...(parent ? [parent] : [])])
  }

  private async readAuthStatus(signal: AbortSignal): Promise<{ busy: boolean; revision: string }> {
    if (!this.deps.auth?.getStatus) return { busy: false, revision: '0' }
    const status = await abortable(this.deps.auth.getStatus(DOUYIN_PLATFORM_ID), signal)
    signal.throwIfAborted()
    return { busy: Boolean(status.busy), revision: String(status.revision ?? '0') }
  }

  private async readCookieHeader(url: string, signal: AbortSignal): Promise<string> {
    if (!this.deps.auth?.getCookieHeader) return ''
    const raw = (await abortable(this.deps.auth.getCookieHeader(DOUYIN_PLATFORM_ID, url), signal)) ?? ''
    parseCookies(raw)
    return raw
  }

  private async signingContext(header: string, signal: AbortSignal, accountUid?: string): Promise<SigningContext | null> {
    if (!this.deps.auth?.getPlatformCredentials) return null
    const raw = await abortable(this.deps.auth.getPlatformCredentials(DOUYIN_PLATFORM_ID, 'signing'), signal)
    signal.throwIfAborted()
    if (raw === null || raw === undefined) return null
    const material = extractDouyinSigningMaterial(raw)
    if (!material) return null
    if (
      material.cookieFingerprint !== douyinCookieFingerprint(header)
      || (accountUid !== undefined && material.accountUid !== accountUid)
    ) {
      throw Object.assign(new Error('暂时不能发送弹幕，请重新登录抖音'), { code: 'douyin-signing-material-invalid' })
    }
    return {
      material,
      peerPublicKeyPem: await this.resources.peerPublicKey(signal),
    }
  }

  private async request(
    url: string,
    header: string,
    signal: AbortSignal,
    referer: string = DOUYIN_REFERER,
    signing: SigningContext | null = null,
    beforeDispatch?: () => Promise<void> | void,
    expectedAuthRevision?: string,
  ): Promise<PluginNetResponse> {
    const headers: Record<string, string> = {
      'User-Agent': signing?.material.userAgent ?? this.userAgent,
      Referer: referer,
      Cookie: header,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Origin: DOUYIN_ORIGIN,
      'x-tt-argus': '1',
    }
    const values = parseCookies(header)
    const uifid = values.get('UIFID') || values.get('UIFID_TEMP')
    if (uifid) headers.uifid = uifid

    if (signing) {
      const timestamp = await this.resources.timestampSeconds(signal)
      signal.throwIfAborted()
      headers.Cookie = `${header.split(';').map(value => value.trim()).filter(value => value && !value.startsWith('bd-web-sign-page-guard=')).join('; ')}; ${signDouyinPageGuard(signing.material, timestamp, signing.peerPublicKeyPem)}`
      if (new URL(url).pathname === '/webcast/room/chat/') {
        Object.assign(headers, signDouyinTicketHeaders(signing.material, url, timestamp, signing.peerPublicKeyPem))
      }
    }

    signal.throwIfAborted()
    await beforeDispatch?.()
    signal.throwIfAborted()

    // Use `authCheckOnly: true` alongside `authPlatform` + `authEpoch` so Main synchronously enforces
    // non-busy & revision match right before dispatch WITHOUT overwriting our signed Cookie (`bd-web-sign-page-guard`).
    const response = await abortable(
      this.deps.net.request({
        url,
        method: 'GET',
        platform: DOUYIN_PLATFORM_ID,
        networkPurpose: 'api',
        redirect: 'manual',
        timeoutMs: TIMEOUT_MS,
        maxBytes: MAX_DOUYIN_RESPONSE_BYTES,
        headers,
        ...(expectedAuthRevision !== undefined
          ? { authPlatform: DOUYIN_PLATFORM_ID, authEpoch: expectedAuthRevision, authCheckOnly: true }
          : {}),
      }, signal),
      signal,
    )
    if (response.url !== url) {
      throw new Error('Unexpected action destination')
    }
    return response
  }

  private async fetchIdentity(
    header: string,
    signal: AbortSignal,
    signing: SigningContext | null = null,
    expectedAuthRevision?: string,
  ) {
    const response = await this.request(
      DOUYIN_LOGIN_IDENTITY_URL,
      header,
      signal,
      DOUYIN_REFERER,
      signing,
      undefined,
      expectedAuthRevision,
    )
    if (!response.ok) {
      throw Object.assign(
        new Error('Identity unavailable'),
        httpResponseErrorDetails(response),
        douyinGuardDiagnostics(response.headers),
      )
    }
    const raw = parseJsonBody(response.bodyText)
    const identity = parseDouyinLoginIdentity(raw)
    if (identity.status === 'anonymous') this.cachedState = null
    return {
      ...identity,
      ...(identity.status === 'authenticated'
        ? {}
        : {
            detail: diagnosticDetails({
              status: response.status,
              identityStatus: identity.status,
              platformCode: raw.status_code,
              message: raw.status_msg ?? raw.message,
              ...douyinGuardDiagnostics(response.headers),
            }),
          }),
    }
  }

  async getState(parent?: AbortSignal, refresh = false): Promise<DouyinSendState> {
    const signal = this.signal(parent)
    const revision = this.revision
    let authKey: string | null = null
    let authRev = '0'
    const busyState = (): DouyinSendState => ({
      loggedIn: false,
      canSend: false,
      loginState: 'authenticating',
      message: '正在重新登录抖音',
    })
    try {
      const authStatus = await this.readAuthStatus(signal)
      if (authStatus.busy) return busyState()
      authRev = authStatus.revision

      const header = await this.readCookieHeader(DOUYIN_LOGIN_IDENTITY_URL, signal)
      const afterCookie = await this.readAuthStatus(signal)
      if (afterCookie.busy) return busyState()
      if (revision !== this.revision || afterCookie.revision !== authRev || signal.aborted) {
        throw new Error('Account changed')
      }
      if (!hasAuthentication(header)) {
        return {
          loggedIn: false,
          canSend: false,
          loginState: 'signed-out',
          message: '登录抖音后可发送弹幕',
        }
      }

      const authenticationKey = authFingerprintKey(header)
      authKey = authenticationKey
      const cached = this.cachedState
      if (
        !refresh
        && cached
        && cached.authentication === authenticationKey
        && cached.authRevision === authRev
        && cached.revision === revision
        && this.now() < cached.expiresAt
      ) {
        return structuredClone(cached.value)
      }

      let reading = this.readingState
      if (
        !reading
        || reading.authentication !== authenticationKey
        || reading.authRevision !== authRev
        || reading.revision !== revision
      ) {
        reading?.controller.abort()
        const controller = new AbortController()
        const sharedSignal = this.signal(controller.signal)
        const promise = this.readState(header, sharedSignal, revision, authRev)
          .then((value) => {
            if (revision === this.revision && !sharedSignal.aborted) {
              this.cachedState = {
                authentication: authenticationKey,
                authRevision: authRev,
                revision,
                value,
                expiresAt: this.now() + (value.loginState === 'authenticated' ? STATE_CACHE_MS : STATE_FAILURE_CACHE_MS),
              }
            }
            return value
          })
          .finally(() => {
            if (this.readingState?.promise === promise) this.readingState = null
          })
        reading = { authentication: authenticationKey, authRevision: authRev, revision, controller, promise }
        this.readingState = reading
      }

      const value = await abortable(reading.promise, signal)
      const finalAuth = await this.readAuthStatus(signal)
      if (finalAuth.busy) return busyState()
      if (revision !== this.revision || finalAuth.revision !== authRev || signal.aborted) {
        throw new Error('Account changed')
      }
      return structuredClone(value)
    } catch (error) {
      const checkBusy = await this.deps.auth?.getStatus(DOUYIN_PLATFORM_ID).catch(() => null)
      if (checkBusy?.busy) return busyState()
      const value: DouyinSendState = {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法核对抖音账号状态，请检查网络并刷新后重试',
        detail: diagnosticDetails(error),
      }
      if (authKey !== null && revision === this.revision && !signal.aborted) {
        this.cachedState = {
          authentication: authKey,
          authRevision: authRev,
          revision,
          value,
          expiresAt: this.now() + STATE_FAILURE_CACHE_MS,
        }
      }
      return value
    }
  }

  private async readState(
    header: string,
    signal: AbortSignal,
    revision: number,
    expectedAuthRev: string,
  ): Promise<DouyinSendState> {
    let signing: SigningContext | null = null
    let preparationProblem: unknown
    try {
      signing = await this.signingContext(header, signal)
    } catch (error) {
      signal.throwIfAborted()
      preparationProblem = error
    }
    const identity = await this.fetchIdentity(header, signal, signing, expectedAuthRev)
    const authAfterIdentity = await this.readAuthStatus(signal)
    if (revision !== this.revision || signal.aborted || authAfterIdentity.busy || authAfterIdentity.revision !== expectedAuthRev) {
      throw new Error('Account changed')
    }
    const sendHeader = await this.readCookieHeader(SEND_URL, signal)
    if (revision !== this.revision || authFingerprintKey(header) !== authFingerprintKey(sendHeader)) {
      throw new Error('Account changed')
    }
    const canSend = signing !== null || (!preparationProblem && this.deps.syntheticProtocol === true)
    if (identity.status === 'anonymous') {
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'expired',
        message: canSend ? '暂时无法确认登录，请刷新账号状态' : SEND_UNAVAILABLE,
        detail: diagnosticDetails({
          ...identity.detail,
          ...(canSend ? {} : { code: 'douyin-signing-material-missing' }),
          ...(preparationProblem ? { preparation: diagnosticDetails(preparationProblem) } : {}),
        }),
      }
    }
    if (identity.status !== 'authenticated') {
      return {
        loggedIn: false,
        canSend: false,
        loginState: 'unavailable',
        message: '暂时无法确认抖音账号状态，请刷新后重试',
        detail: identity.detail,
      }
    }
    if (signing && signing.material.accountUid !== identity.uid) {
      return {
        loggedIn: true,
        canSend: false,
        loginState: 'authenticated',
        uid: identity.uid,
        nickname: identity.nickname,
        message: SEND_UNAVAILABLE,
        detail: diagnosticDetails({ code: 'douyin-signing-material-missing' }),
      }
    }
    return {
      loggedIn: true,
      canSend,
      loginState: 'authenticated',
      uid: identity.uid,
      nickname: identity.nickname,
      message: canSend
        ? '可发送普通文字弹幕'
        : preparationProblem
          ? '已登录，暂时不能发送弹幕，请刷新后重试'
          : SEND_UNAVAILABLE,
      ...(canSend
        ? {}
        : {
            detail: preparationProblem
              ? diagnosticDetails(preparationProblem)
              : diagnosticDetails({ code: 'douyin-signing-material-missing' }),
          }),
    }
  }

  async send(input: DouyinMessageInput, parent?: AbortSignal): Promise<DouyinMessageOutcome> {
    const text = douyinMessageText(input?.text)
    if (!text || !douyinMessageRoom(input?.room) || !isValidUint64Id(input?.expectedUid)) {
      return outcome('failed', '弹幕内容或抖音房间无效。普通文字最多 50 字，未发送弹幕。')
    }
    if (this.lifetime.signal.aborted || parent?.aborted) {
      return outcome('failed', '发送已取消。未发送弹幕。')
    }
    if (this.active) {
      return outcome('waiting-user', '上一条抖音发送仍在等待结果')
    }
    if (this.nextAllowedAt !== null && this.nextAllowedAt > this.now()) {
      return outcome('waiting-user', '请等待抖音发言冷却结束', this.nextAllowedAt)
    }

    const owner = new AbortController()
    const signal = this.signal(AbortSignal.any([owner.signal, ...(parent ? [parent] : [])]))
    this.active = owner
    const revision = this.revision
    const previousNextAllowedAt = this.nextAllowedAt
    let dispatched = false

    try {
      const initialAuth = await this.readAuthStatus(signal)
      if (initialAuth.busy) {
        return outcome('waiting-user', '抖音正在重新登录，请等待登录完成。未发送弹幕。')
      }
      const startAuthRev = initialAuth.revision

      const checkContext = async () => {
        signal.throwIfAborted()
        if (revision !== this.revision) {
          throw Object.assign(new Error('Send context changed'), { code: 'auth-changed', dispatched: false })
        }
        const st = await this.readAuthStatus(signal)
        if (st.busy || st.revision !== startAuthRev) {
          throw Object.assign(new Error('Send context changed'), { code: 'auth-changed', dispatched: false })
        }
      }

      const identityHeader = await this.readCookieHeader(DOUYIN_LOGIN_IDENTITY_URL, signal)
      await checkContext()
      if (!hasAuthentication(identityHeader)) {
        return outcome('waiting-user', '请先登录抖音。未发送弹幕。')
      }

      const signing = await this.signingContext(identityHeader, signal, input.expectedUid)
      await checkContext()
      if (!signing && this.deps.syntheticProtocol !== true) {
        return outcome('waiting-user', `${SEND_UNAVAILABLE}，本次未发送`, null, { code: 'douyin-signing-material-missing' })
      }

      const identity = await this.fetchIdentity(identityHeader, signal, signing, startAuthRev)
      await checkContext()
      if (identity.status === 'anonymous') {
        return outcome('waiting-user', '暂时无法确认登录，未发送弹幕。请刷新账号状态。', null, identity.detail)
      }
      if (identity.status !== 'authenticated') {
        return outcome('waiting-user', '暂时无法核对抖音发送账号，请检查网络并刷新后重试。未发送弹幕。', null, identity.detail)
      }
      if (identity.uid !== input.expectedUid) {
        return outcome('waiting-user', '抖音发送账号已变化，请刷新账号状态。未发送弹幕。')
      }

      const webRoom = input.room.slice(7)
      const pageUrl = `${DOUYIN_ORIGIN}/${webRoom}`
      const pageHeader = await this.readCookieHeader(pageUrl, signal)
      await checkContext()
      if (authFingerprintKey(pageHeader) !== authFingerprintKey(identityHeader)) {
        throw new Error('Account changed')
      }
      const pageResponse = await this.request(pageUrl, pageHeader, signal, DOUYIN_REFERER, signing, undefined, startAuthRev)
      if (!pageResponse.ok) {
        return outcome('failed', '无法核对抖音目标房间，未发送弹幕', null, httpResponseErrorDetails(pageResponse))
      }
      const room = parseDouyinPage(pageResponse.bodyText, webRoom)
      await checkContext()
      if (!room || room.webRoom !== webRoom || !isValidUint64Id(room.roomId)) {
        return outcome('failed', '无法确认抖音房间身份，未发送弹幕', null, {
          code: 'douyin-room-invalid',
          status: pageResponse.status,
        })
      }
      if (room.status !== 2 && room.status !== '2') {
        return outcome('waiting-user', '抖音房间当前未开播，未发送弹幕')
      }

      let header = await this.readCookieHeader(SEND_URL, signal)
      await checkContext()
      if (authFingerprintKey(header) !== authFingerprintKey(identityHeader)) {
        throw new Error('Account changed')
      }

      const storedToken = parseCookies(header).get('msToken')
      let token = storedToken && storedToken.length <= 4096 && /^[A-Za-z0-9_+/=-]+$/.test(storedToken)
        ? storedToken
        : ''
      if (!token) {
        try {
          token = await acquireDouyinHttpToken(
            { net: this.deps.net, now: this.deps.now, userAgent: signing?.material.userAgent ?? this.userAgent },
            signal,
          )
        } catch (error) {
          await checkContext()
          return outcome('failed', '未发送弹幕，请检查网络后重试', null, error)
        }
        await checkContext()
        header = await this.readCookieHeader(SEND_URL, signal)
        await checkContext()
        if (authFingerprintKey(header) !== authFingerprintKey(identityHeader)) {
          throw new Error('Account changed')
        }
      }

      const userAgent = signing?.material.userAgent ?? this.userAgent
      const params = new URLSearchParams({
        aid: '6383',
        app_name: 'douyin_web',
        live_id: '1',
        device_platform: 'web',
        language: 'zh-CN',
        enter_from: 'web_live',
        cookie_enabled: 'true',
        screen_width: '1920',
        screen_height: '1080',
        browser_language: 'zh-CN',
        browser_platform: 'Win32',
        browser_name: 'Chrome',
        browser_version: douyinBrowserVersion(userAgent),
        os_name: 'Windows',
        os_version: '10',
        room_id: room.roomId,
        content: text,
        type: '0',
        rtf_content: '',
        paste_edit_method: 'non_paste',
        msToken: token,
      })
      const query = params.toString()
      const signature = signDouyinHttpQuery(query, userAgent)
      const url = `${SEND_URL}?${query}&a_bogus=${encodeURIComponent(signature)}`
      await checkContext()

      const response = await this.request(url, header, signal, pageUrl, signing, async () => {
        await checkContext()
        this.nextAllowedAt = this.now() + COOLDOWN_MS
        dispatched = true
      }, startAuthRev)

      const report = (
        value: DouyinMessageOutcome,
        reason: NonNullable<DouyinMessageOutcome['diagnostic']>['reason'],
        platformCode?: number,
      ): DouyinMessageOutcome => ({
        ...value,
        diagnostic: {
          reason,
          httpStatus: response.status,
          ...(platformCode === undefined ? {} : { platformCode }),
          ...douyinGuardDiagnostics(response.headers),
        },
        ...(value.status === 'accepted'
          ? {}
          : {
              detail: diagnosticDetails(
                value.detail
                  ? { ...value.detail, reason }
                  : {
                      reason,
                      status: response.status,
                      ...(platformCode === undefined ? {} : { platformCode }),
                      ...douyinGuardDiagnostics(response.headers),
                    },
              ),
            }),
      })

      const challenge = Boolean(
        readHeaderCaseInsensitive(response.headers, 'bdturing-verify')?.trim()
        || readHeaderCaseInsensitive(response.headers, 'x-tt-verify-passport-decision')?.trim(),
      )
      if (challenge) {
        return report(
          outcome('waiting-user', '请在官方直播间完成验证并核对本次发送结果。不会自动重发。', this.nextAllowedAt),
          'verification-required',
        )
      }

      if (response.status === 429) {
        const retry = readHeaderCaseInsensitive(response.headers, 'retry-after') ?? ''
        const seconds = /^\d{1,5}$/.test(retry) ? Math.max(5, Math.min(300, Number(retry))) : 30
        this.nextAllowedAt = Math.max(this.nextAllowedAt ?? 0, this.now() + seconds * 1000)
        const detail = httpResponseErrorDetails(response)
        return report(
          outcome('waiting-user', '发送过于频繁，请稍后再试。不会自动重发。', this.nextAllowedAt, detail),
          'rate-limited',
        )
      }

      const root = parseJsonBody(response.bodyText)
      const data = asRecord(root.data)
      await checkContext()

      const platformCode = typeof root.status_code === 'number' && Number.isSafeInteger(root.status_code)
        ? root.status_code
        : undefined
      if (data.shark_decision_conf) {
        return report(
          outcome('waiting-user', '请在官方直播间完成验证并核对本次发送结果。不会自动重发。', this.nextAllowedAt),
          'verification-required',
          platformCode,
        )
      }

      const platformErrors: Record<number, string> = {
        20003: '抖音发送接口未确认登录，请刷新账号状态',
        50001: '抖音提示当前账号已被禁言',
        50004: '抖音拒绝了本次弹幕内容',
        50008: '抖音提示弹幕超过平台当前长度限制',
        40001: '抖音拒绝了本次发言权限',
      }
      if (platformCode === 20003) this.cachedState = null
      if (platformCode !== undefined && platformCode !== 0) {
        return report(
          outcome('waiting-user', `${platformErrors[platformCode] ?? '抖音未受理本次弹幕'}。不会自动重发。`, this.nextAllowedAt, {
            status: response.status,
            platformCode,
            message: root.status_msg ?? root.message,
          }),
          'platform-rejected',
          platformCode,
        )
      }

      if (!response.ok) {
        return report(
          outcome(
            'waiting-user',
            response.status === 403 ? '抖音拒绝了此次发送。不会自动重发。' : UNCERTAIN,
            this.nextAllowedAt,
          ),
          'http-rejected',
          platformCode,
        )
      }

      const msgId = isValidUint64Id(data.msg_id_str)
        ? data.msg_id_str
        : typeof data.msg_id === 'number' && Number.isSafeInteger(data.msg_id) && data.msg_id > 0
          ? String(data.msg_id)
          : null
      const responseUser = asRecord(data.user)
      if (
        root.status_code !== 0
        || !msgId
        || data.content !== text
        || (responseUser.id_str !== undefined && responseUser.id_str !== identity.uid)
        || (data.room_id_str !== undefined && data.room_id_str !== room.roomId)
      ) {
        return report(outcome('waiting-user', UNCERTAIN, this.nextAllowedAt), 'invalid-receipt', platformCode)
      }

      return {
        ...report(
          outcome('accepted', '抖音已接收，等待直播间确认。不会自动重发。', this.nextAllowedAt),
          'receipt-received',
          platformCode,
        ),
        messageId: msgId,
      }
    } catch (error) {
      const errObj = error && typeof error === 'object' ? (error as { code?: unknown; dispatched?: unknown }) : null
      const confirmedNotDispatched = errObj?.dispatched === false || errObj?.code === 'auth-changed'
      if (confirmedNotDispatched) {
        this.nextAllowedAt = previousNextAllowedAt
      }
      const wasDispatched = dispatched && !confirmedNotDispatched
      return outcome(
        wasDispatched ? 'waiting-user' : 'failed',
        wasDispatched
          ? UNCERTAIN
          : errObj?.code === 'auth-changed'
            ? '抖音账号状态已变化，已中止发送。未发送弹幕。'
            : '无法完成抖音发送前检查，未发送弹幕',
        wasDispatched ? this.nextAllowedAt : null,
        error,
      )
    } finally {
      if (this.active === owner) this.active = null
    }
  }
}
