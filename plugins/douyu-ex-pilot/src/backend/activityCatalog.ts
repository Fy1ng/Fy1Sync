/** Fixed official destinations and bounded requests shared by automation adapters. */
import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { hostAllowed, dnsResolver, safeFetch } from './coreShim'
import { abortable, cancelled, MAX_TIMEOUT_MS, record } from './actionHttp'
import { parseRewardJson, rewardCredentials, rewardInteger } from './rewardProtocol'
import type { DouyuAutomationDependencies, DouyuAutomationOutcome, DouyuAutomationRequest } from './automationTypes'

export const DOUYU_AUTOMATION_ORIGIN = 'https://www.douyu.com'
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
export type AutomationFaultCode =
  | 'login'
  | 'verification'
  | 'rate-limit'
  | 'eligibility'
  | 'retired'
  | 'rejected'
  | 'unavailable'
  | 'invalid-response'
  | 'already-signed'
  | 'unknown-result'
  | 'capacity'
export class AutomationFault extends Error {
  constructor(
    readonly code: AutomationFaultCode,
    readonly definiteRefusal = false,
    readonly errorCode?: number | null,
  ) {
    super('Douyu automation unavailable.')
    this.name = 'AutomationFault'
  }
}
export const automationActive = (signal: AbortSignal): void => { if (signal.aborted) throw cancelled() }
export const automationNumber = rewardInteger
function signedAutomationNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null
  if (typeof value === 'string' && /^-?(?:0|[1-9][0-9]{0,15})$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}
export const automationId = (value: unknown): string | null => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value)
  ? value : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null
export const automationData = (raw: unknown): Record<string, unknown> => {
  const value = typeof raw === 'string' ? parseRewardJson(raw) : raw
  const data = record(value)
  if (!data) throw new AutomationFault('invalid-response')
  return data
}
export const automationArray = (raw: unknown, maximum = 2_000): unknown[] => {
  if (!Array.isArray(raw) || raw.length > maximum) throw new AutomationFault('invalid-response')
  return raw
}

export function automationEnvelope(raw: unknown, yuba = false): Record<string, unknown> {
  const envelope = automationData(raw)
  attention(200, envelope)
  const accepted = yuba ? automationNumber(envelope.status_code) === 200 || automationNumber(envelope.error) === 0
    : automationNumber(envelope.error) === 0
  if (!accepted || ['error', 'code', 'result'].some(key => Object.hasOwn(envelope, key) && automationNumber(envelope[key]) !== 0)
    || Object.hasOwn(envelope, 'status_code') && automationNumber(envelope.status_code) !== 200) throw new AutomationFault('invalid-response')
  return automationData(envelope.data)
}

/** Accepts official error=0 / status_code=200 responses whose `data` may be empty (`[]`, `null`, `""`). */
export function automationEnvelopeAny(raw: unknown, yuba = false): Record<string, unknown> {
  const envelope = automationData(raw)
  attention(200, envelope)
  const accepted = yuba ? automationNumber(envelope.status_code) === 200 || automationNumber(envelope.error) === 0
    : automationNumber(envelope.error) === 0
  if (!accepted || ['error', 'code', 'result'].some(key => Object.hasOwn(envelope, key) && automationNumber(envelope[key]) !== 0)
    || Object.hasOwn(envelope, 'status_code') && automationNumber(envelope.status_code) !== 200) throw new AutomationFault('invalid-response')
  return record(envelope.data) ?? {}
}

const MESSAGES: Record<AutomationFaultCode, string> = {
  login: '账号登录已失效或发生变化，请在该账号的官方页面重新登录',
  verification: '官方要求人工验证，请打开该账号的官方页面处理后手动恢复',
  'rate-limit': '官方限制了请求频率，任务已暂停，请稍后核对状态',
  eligibility: '官方参与条件未满足或当前活动未开放，本次已停止',
  retired: '斗鱼官方已下线该签到接口，无需再执行',
  rejected: '斗鱼官方拒绝了本次签到请求，请在官方页面核对状态',
  unavailable: '无法安全读取官方任务信息，本次已停止',
  'invalid-response': '无法确认当前任务信息，已暂停。请到斗鱼核对。',
  'already-signed': '官方提示已经签到，请核对状态后再继续',
  'unknown-result': '操作已可能提交，结果尚无法确认。本次不会自动重发，请在官方页面核对。',
  capacity: '当前批次任务过多，请结束后重新安排',
}

export function automationFailure(error: unknown, submitted: boolean): DouyuAutomationOutcome {
  const fault = error instanceof AutomationFault ? error : new AutomationFault('unavailable')
  if (submitted && fault.code === 'rejected' && typeof fault.errorCode === 'number') {
    return {
      status: 'waiting-user',
      message: `官方返回错误码 ${fault.errorCode}，结果尚无法确认。本次不会自动重发，请在官方页面核对。`,
    }
  }
  const code = submitted ? 'unknown-result' : fault.code
  const message = code === 'rejected' && typeof fault.errorCode === 'number'
    ? `斗鱼官方拒绝了本次签到请求（错误码 ${fault.errorCode}），请核对状态`
    : MESSAGES[code]
  return { status: code === 'unavailable' && !submitted ? 'failed' : 'waiting-user', message }
}

function attention(status: number, raw: unknown): void {
  if (status === 401) throw new AutomationFault('login', true)
  if (status === 429) throw new AutomationFault('rate-limit', true)
  if (status === 404 || status === 405) throw new AutomationFault('retired', true, status)
  if (status === 400 || status === 403) throw new AutomationFault('rejected', false, status)
  if (status < 200 || status >= 300) throw new AutomationFault('unavailable')
  const result = record(raw)
  if (!result) return
  const error = signedAutomationNumber(result.error)
  const code = signedAutomationNumber(result.status_code)
  const isOk = error === 0 || (error === null && code === 200)
  // 1. Verified semantic numeric codes (definite refusals only).
  if ([300, 901, 902, 1002, 1022, 1006900016].includes(error ?? Number.NaN) || [4250, 4206].includes(code ?? Number.NaN)) {
    throw new AutomationFault('login', true, error ?? code)
  }
  if ([3004, 1020440010, 1020440030].includes(error ?? Number.NaN) || code === 3004 || result.result === 170001) {
    throw new AutomationFault('verification', true, error ?? code)
  }
  if (!isOk && error === 8) {
    throw new AutomationFault('retired', true, error)
  }
  if (!isOk && [31200, 635, 6305, 31000, 31202, 31203, 31204].includes(error ?? Number.NaN)) {
    throw new AutomationFault('already-signed', true, error)
  }
  if (!isOk && code === 3002) {
    throw new AutomationFault('eligibility', true, code)
  }
  const text = [result.msg, result.message].filter((value): value is string => typeof value === 'string' && value.length < 512).join(' ')
  if (!isOk && error === 1006 && !/csrf/i.test(text)) {
    throw new AutomationFault('eligibility', true, error)
  }
  // 2. Free-form text hints: login/verification/rate-limit on an unenumerated (including negative)
  //    code keep definiteRefusal = false so ambiguous server text can never clear the replay ledger
  //    or trigger fallback POST retries.
  if (/验证码|人机验证|安全验证|滑块|captcha|geetest|绑定手机/i.test(text)) {
    throw new AutomationFault('verification', false, error ?? code)
  }
  if (/未登[录陆]|请.{0,8}登[录陆]|登[录陆].{0,8}(过期|失效|失败)|登录信息获取失败|token.{0,12}(expired|invalid)|login\s*required/i.test(text)) {
    throw new AutomationFault('login', false, error ?? code)
  }
  if (/太频繁|频率|过于频繁|too.many|rate.limit/i.test(text)) {
    throw new AutomationFault('rate-limit', false, error ?? code)
  }
  if (!isOk && /功能已下线|接口已下线|服务已下线|活动已下线/i.test(text)) {
    throw new AutomationFault('retired', true, error ?? code)
  }
  if (!isOk && /已签到|今日已签|今天已签|已签过|已经签过|已经签到|已打卡|今日已打|今天已打|重复签到|请勿重复|今日已领|已经领取|每日仅[可限]签|每天仅[可限]签|今日签到次数已|already.{0,12}(check.?in|signed)/i.test(text)) {
    throw new AutomationFault('already-signed', true, error ?? code)
  }
  if (!isOk && /不满足|未满足|无资格|没有资格|权限不足|活动.{0,8}(结束|关闭|未开始|不存在|下线)|未开启|未加入|未开通|非钻粉|不是.{0,8}钻粉|仅.{0,4}钻粉|非房间粉丝|非粉丝|无粉丝牌|没有粉丝牌|未拥有粉丝牌|未关注|未开播|被关闭|已解散|已封禁|not.eligible/i.test(text)) {
    throw new AutomationFault('eligibility', true, error ?? code)
  }
  if ((error !== null && error !== 0) || (error === null && code !== null && code !== 200)) {
    // Unclassified non-zero (including negative) error codes MUST NOT clear the replay ledger.
    throw new AutomationFault('rejected', false, error ?? code)
  }
}

interface Auth {
  uid: string
  fingerprint: string
  cookie: string
  csrf: string | null
  yubaCsrf: string | null
  token: string | null
}
export interface AutomationContext {
  task: DouyuAutomationRequest
  signal: AbortSignal
  submitted: boolean
  writeRefused?: boolean
  identity?: { uid: string; fingerprint: string }
  onWrite?: () => void
  onDefiniteRefusal?: () => void
}
export interface AutomationHttpOptions {
  method?: 'GET' | 'POST'
  auth?: 'main' | 'yuba' | 'token-header' | 'token-form' | 'dy-token' | 'public'
  /** Fields are constructed by an adapter from validated IDs, never passed through IPC. */
  fields?: Record<string, string>
  encoding?: 'form' | 'multipart' | 'json'
  referer?: string
  limit?: number
  text?: boolean
  /** Some official read-only methods use POST. They do not consume a write slot attempt. */
  readOnlyPost?: boolean
  /** Carnival uses its own official CSRF cookie (`cvl_csrf_token`) instead of `ctn`. */
  carnivalCsrf?: boolean
  /** Dynamically fetched official `cvl_csrf_token` from `/japi/carnival/nc/common/generateCsrf`. */
  csrfTokenOverride?: string
  /** Skip attaching `ctn`/`csrfToken` (used when calling `generateCsrf` itself). */
  skipCsrf?: boolean
}

export function automationRecipient(context: AutomationContext, receipt: Record<string, unknown>): void {
  if (['uid', 'userId', 'user_id', 'receiverUid', 'receiver_uid', 'claimUid', 'claim_uid']
    .some(name => Object.hasOwn(receipt, name) && automationId(receipt[name]) !== context.identity?.uid)) throw new AutomationFault('invalid-response')
  if (['error', 'code', 'result'].some(name => Object.hasOwn(receipt, name) && automationNumber(receipt[name]) !== 0)) throw new AutomationFault('invalid-response')
}

const AUTOMATION_COOKIE_FIELDS = new Set([
  'acf_uid', 'acf_auth', 'acf_auth_wl', 'acf_dmjwt_token', 'acf_stk', 'acf_ltkid', 'acf_biz', 'acf_ct',
  'acf_ccn', 'acf_yb_t', 'cvl_csrf_token',
])

function cookieFields(header: string): Map<string, string> {
  if (!header || header.length > 32_768 || !/^[\x20-\x7e]+$/.test(header)) throw new AutomationFault('login')
  const fields = new Map<string, string>()
  for (const part of header.split(';')) {
    if (!part.trim()) continue
    const separator = part.indexOf('=')
    const name = separator < 1 ? '' : part.slice(0, separator).trim()
    if (!/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(name)) throw new AutomationFault('login')
    if (!AUTOMATION_COOKIE_FIELDS.has(name)) continue
    const encoded = part.slice(separator + 1).trim()
    if (/[\s\x00-\x1f\x7f"\\,;]/.test(encoded) || fields.has(name)) throw new AutomationFault('login')
    let value: string
    try { value = decodeURIComponent(encoded) } catch { throw new AutomationFault('login') }
    if (value.length > 8_192 || /[\x00-\x1f\x7f]/.test(value)) throw new AutomationFault('login')
    fields.set(name, value)
  }
  return fields
}

/** No caller-configured destination is accepted; this is an internal, fixed-host transport. */
export class DouyuAutomationHttp {
  constructor(readonly deps: DouyuAutomationDependencies) {}
  now(): number {
    const now = (this.deps.now ?? Date.now)()
    if (!Number.isSafeInteger(now) || now < 1_577_836_800_000 || now > 4_102_444_800_000) throw new AutomationFault('unavailable')
    return now
  }

  async identity(context: AutomationContext): Promise<Auth> {
    automationActive(context.signal)
    const header = await abortable(this.deps.cookieHeader(context.task.accountId, `${DOUYU_AUTOMATION_ORIGIN}/`), context.signal)
    automationActive(context.signal)
    let credentials: ReturnType<typeof rewardCredentials>
    try { credentials = rewardCredentials(header) } catch { throw new AutomationFault('login') }
    const fields = cookieFields(header)
    const fingerprint = createHash('sha256').update(credentials.fingerprint).digest('hex')
    if (context.identity && (context.identity.uid !== credentials.uid || context.identity.fingerprint !== fingerprint)) throw new AutomationFault('login')
    context.identity ??= { uid: credentials.uid, fingerprint }
    const tokenFields = ['acf_uid', 'acf_biz', 'acf_stk', 'acf_ct', 'acf_ltkid'].map(key => fields.get(key))
    const token = tokenFields.every(value => value && /^[A-Za-z0-9._~-]{1,2048}$/.test(value) && !/^(null|undefined)$/i.test(value)) ? tokenFields.join('_') : null
    return { uid: credentials.uid, fingerprint, cookie: header, csrf: credentials.csrf, yubaCsrf: fields.get('acf_yb_t') ?? null, token }
  }

  async ensureCarnivalCsrf(context: AutomationContext): Promise<string> {
    await this.identity(context)
    const existingHeader = await abortable(this.deps.cookieHeader(context.task.accountId, `${DOUYU_AUTOMATION_ORIGIN}/`), context.signal)
    const existingToken = cookieFields(existingHeader).get('cvl_csrf_token')
    if (existingToken && /^[A-Za-z0-9._~+/=:-]{1,512}$/.test(existingToken)) return existingToken
    const { response } = await this.fetchChecked(context, `${DOUYU_AUTOMATION_ORIGIN}/japi/carnival/nc/common/generateCsrf`, {
      method: 'POST',
      auth: 'main',
      encoding: 'json',
      readOnlyPost: true,
      skipCsrf: true,
      fields: {},
    })
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : [])
    for (const entry of setCookies) {
      const match = /(?:^|[,\s])cvl_csrf_token=([A-Za-z0-9._~+/=:-]{1,512})(?:;|$)/.exec(entry.trim())
      if (match?.[1]) return match[1]
    }
    throw new AutomationFault('login')
  }

  async request(context: AutomationContext, address: string, options: AutomationHttpOptions = {}): Promise<unknown> {
    const { payload } = await this.fetchChecked(context, address, options)
    return payload
  }

  private async fetchChecked(context: AutomationContext, address: string, options: AutomationHttpOptions = {}): Promise<{ response: Response; payload: unknown }> {
    const url = new URL(address)
    const mode = options.auth ?? 'main'
    const publicRequest = mode === 'public'
    const method = options.method ?? 'GET'
    const isWrite = method === 'POST' && !options.readOnlyPost
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash
      || !['www.douyu.com', 'yuba.douyu.com', 'apiv2.douyucdn.cn', 'mapi-yuba.douyu.com', 'webconf.douyucdn.cn'].includes(url.hostname)
      || !this.deps.proxy.enabled || !hostAllowed(url.hostname, this.deps.proxy.hosts)) throw new AutomationFault('unavailable')
    if (publicRequest && (method !== 'GET' || !['webconf.douyucdn.cn', 'www.douyu.com'].includes(url.hostname))) throw new AutomationFault('unavailable')
    if (!publicRequest) await this.identity(context)
    const { response } = await safeFetch(url.href, { ...this.deps.proxy, hosts: [url.hostname], maxRedirects: 0,
      allowNonStandardPorts: false }, {
      method, signal: context.signal,
      resolve: async host => {
        const addresses = await abortable((this.deps.resolve ?? dnsResolver)(host), context.signal)
        if (!Array.isArray(addresses) || !addresses.length || addresses.length > 64 || addresses.some(value => !isIP(value))) throw new AutomationFault('unavailable')
        return addresses
      },
      fetchImpl: async (checked, init) => {
        const auth = publicRequest ? null : await this.identity(context)
        const headers: Record<string, string> = {
          Accept: 'application/json, text/plain, */*',
          'Cache-Control': 'no-cache',
          Pragma: 'no-cache',
          'User-Agent': BROWSER_USER_AGENT,
        }
        let fields = { ...options.fields }
        if (auth) {
          if (mode.startsWith('token') || mode === 'dy-token') {
            if (!auth.token) throw new AutomationFault('login')
            if (mode === 'token-form') fields = { ...fields, token: auth.token }
            else if (mode === 'dy-token') { headers['dy-token'] = auth.token; headers['dy-client'] = 'pc' }
            else { headers.token = auth.token; headers[url.hostname === 'mapi-yuba.douyu.com' ? 'client' : 'aid'] = url.hostname === 'mapi-yuba.douyu.com' ? 'android' : 'android1' }
          } else {
            if (!['www.douyu.com', 'yuba.douyu.com'].includes(url.hostname)) throw new AutomationFault('unavailable')
            const scoped = await abortable(this.deps.cookieHeader(context.task.accountId, url.href), context.signal)
            const scopedFields = cookieFields(scoped)
            const mainFields = cookieFields(auth.cookie)
            if (['acf_uid', 'acf_auth', 'acf_auth_wl', 'acf_dmjwt_token', 'acf_stk', 'acf_ltkid', 'acf_biz', 'acf_ct']
              .some(name => scopedFields.has(name) && scopedFields.get(name) !== mainFields.get(name))) throw new AutomationFault('login')
            if (mode === 'main' && scopedFields.get('acf_uid') !== auth.uid) throw new AutomationFault('login')
            await this.identity(context)
            let effectiveCookie = scoped
            headers['X-Requested-With'] = 'XMLHttpRequest'
            if (method === 'POST' && !options.skipCsrf) {
              if (mode === 'yuba') {
                const csrf = scopedFields.get('acf_yb_t')
                if (!csrf || !/^[A-Za-z0-9._~+/-]{1,2048}={0,2}$/.test(csrf)) throw new AutomationFault('login')
                headers['X-CSRF-TOKEN'] = csrf
              } else if (options.carnivalCsrf) {
                const existing = scopedFields.get('cvl_csrf_token')
                const csrf = existing && /^[A-Za-z0-9._~+/=:-]{1,2048}$/.test(existing) ? existing : options.csrfTokenOverride
                if (!csrf || !/^[A-Za-z0-9._~+/=:-]{1,2048}$/.test(csrf)) throw new AutomationFault('login')
                if (!existing && options.csrfTokenOverride) {
                  headers['x-fy1-csrf-cookie'] = `cvl_csrf_token=${csrf}`
                  effectiveCookie = `${effectiveCookie}; cvl_csrf_token=${csrf}`
                }
                fields = { ...fields, csrfToken: csrf }
              } else {
                const existing = scopedFields.get('acf_ccn')
                const csrf = existing && /^[A-Za-z0-9._~+/=:-]{1,2048}$/.test(existing) ? existing : '1'
                if (!existing) {
                  headers['x-fy1-csrf-cookie'] = 'acf_ccn=1'
                  effectiveCookie = `${effectiveCookie}; acf_ccn=1`
                }
                fields = { ...fields, ctn: csrf }
              }
            }
            headers.Cookie = effectiveCookie
          }
        }
        if (options.referer) {
          const referer = new URL(options.referer)
          if (referer.origin !== url.origin) throw new AutomationFault('unavailable')
          headers.Referer = referer.href
        }
        let body: BodyInit | undefined
        if (method === 'POST') {
          if (mode === 'main' || mode === 'yuba') {
            headers.Origin = url.origin
          }
          if (options.encoding === 'json') {
            headers['Content-Type'] = 'application/json'
            body = JSON.stringify(fields)
          } else if (options.encoding === 'multipart') {
            const boundary = `----Fy1SyncFormBoundary${randomBytes(12).toString('hex')}`
            const parts = Object.entries(fields).map(([key, value]) => {
              const safeName = key.replace(/[\r\n"]/g, '')
              return `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${value}\r\n`
            })
            headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`
            body = `${parts.join('')}--${boundary}--\r\n`
          } else { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(fields).toString() }
        }
        automationActive(context.signal)
        if (isWrite) { context.onWrite?.(); context.submitted = true }
        const pending = (this.deps.request ?? fetch)(checked, { ...init, headers, body }).then(async result => {
          if (context.signal.aborted || result.redirected || result.url && result.url !== url.href) {
            await result.body?.cancel().catch(() => {})
            automationActive(context.signal)
            throw new AutomationFault('unavailable')
          }
          return result
        })
        return isWrite ? await pending : await abortable(pending, context.signal)
      },
    })
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {})
      if (!(publicRequest && response.status === 404)) {
        this.logDiagnostic(context, url, response.status, null, 'http-error', 'warn')
      }
      this.inspect(context, isWrite, response.status, null)
    }
    const text = await this.readText(response, context.signal, options.limit ?? 262_144)
    if (!publicRequest) await this.identity(context)
    if (options.text) return { response, payload: text }
    let payload: unknown
    try {
      payload = parseRewardJson(text)
    } catch {
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const isVerifiedH5LoginPage = url.hostname === 'apiv2.douyucdn.cn'
        && (contentType.includes('text/html') || /^\s*<html\b/i.test(text))
        && /<div\s+class=["']txt["']>\s*登录信息获取失败\s*<\/div>/.test(text)
      if (isVerifiedH5LoginPage) {
        this.logDiagnostic(context, url, response.status, null, 'html-login-required')
        if (isWrite) {
          context.writeRefused = true
          context.onDefiniteRefusal?.()
        }
        throw new AutomationFault('login', true)
      }
      this.logDiagnostic(context, url, response.status, null, 'non-json-response')
      throw new AutomationFault('invalid-response')
    }
    this.inspect(context, isWrite, response.status, payload, url)
    return { response, payload }
  }

  private logDiagnostic(
    context: AutomationContext,
    url: URL,
    status: number,
    errorCode: number | null,
    category: string,
    level: 'info' | 'warn' = 'warn',
  ): void {
    // Log ONLY fixed internal categories and numeric codes, never upstream response text/headers.
    const label = level === 'info'
      ? `斗鱼签到跳过 (${context.task.kind})`
      : `斗鱼接口异常 (${context.task.kind})`
    this.deps.log?.(level, label, {
      host: url.hostname,
      path: url.pathname,
      status,
      ...(errorCode !== null ? { errorCode } : {}),
      category,
    })
  }

  private inspect(context: AutomationContext, isWrite: boolean, status: number, payload: unknown, url?: URL): void {
    try { attention(status, payload) } catch (error) {
      if (url && error instanceof AutomationFault) {
        const benign = error.code === 'already-signed' || error.code === 'eligibility' || error.code === 'retired'
        this.logDiagnostic(context, url, status, error.errorCode ?? null, error.code, benign ? 'info' : 'warn')
      }
      // A later read refusal does not prove that an earlier write was refused.
      if (isWrite && error instanceof AutomationFault && error.definiteRefusal) {
        context.writeRefused = true
        context.onDefiniteRefusal?.()
      }
      throw error
    }
  }

  private async readText(response: Response, signal: AbortSignal, limit: number): Promise<string> {
    const declared = response.headers.get('content-length')
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_048_576 || declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit) || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw new AutomationFault('invalid-response')
    }
    const reader = response.body.getReader()
    let cancellation: Promise<unknown> | undefined
    const cancel = () => { cancellation ??= reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        automationActive(signal)
        const chunk = await reader.read()
        automationActive(signal)
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > limit || chunks.length >= 4_096) throw new AutomationFault('invalid-response')
        chunks.push(chunk.value)
      }
      try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } catch { throw new AutomationFault('invalid-response') }
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
      await cancellation
      reader.releaseLock()
    }
  }
}

export interface DouyuArenaActivity { kind: 'actqzs' | 'cardArena'; id: string; alias: string; startsAt: number; endsAt: number; source: string }
export interface DouyuPointsActivity { alias: string; signAlias: string; startsAt: number; endsAt: number; source: string }

function configJson(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string') throw new AutomationFault('invalid-response')
  const match = /^\s*DYConfigCallback\((\{[\s\S]*\})\);?\s*$/.exec(text)
  if (!match) throw new AutomationFault('invalid-response')
  return automationData(parseRewardJson(match[1]!))
}

/** Only public official pages/configuration can supply an activity identity. */
export class DouyuActivityCatalog {
  constructor(private readonly http: DouyuAutomationHttp) {}

  async arena(context: AutomationContext, kind: 'actqzs' | 'cardArena'): Promise<DouyuArenaActivity> {
    const now = this.http.now()
    const china = new Date(now + 8 * 3_600_000)
    const candidates = [0, -1, 1].map(offset => {
      const date = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth() + offset, 1))
      return `${kind}${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`
    })
    for (const alias of candidates) {
      automationActive(context.signal)
      const source = `https://webconf.douyucdn.cn/resource/common/activity/${alias}_w.json`
      try {
        const config = configJson(await this.http.request(context, source, { auth: 'public', text: true, limit: 1_048_576 }))
        const settings = automationData(automationData(config.data).activity_setting)
        const id = automationId(settings.activity_id)
        const start = automationNumber(settings.activity_start_time)
        const end = automationNumber(settings.activity_end_time)
        if (!id || settings.activity_alias_name !== alias || start === null || end === null || start >= end
          || !Number.isSafeInteger(start * 1_000) || !Number.isSafeInteger(end * 1_000)
          || Object.hasOwn(settings, 'system_switch') && automationNumber(settings.system_switch) !== 1) continue
        if (start * 1_000 <= now && now < end * 1_000) return { kind, id, alias, startsAt: start * 1_000, endsAt: end * 1_000, source }
      } catch (error) { automationActive(context.signal); if (error instanceof AutomationFault && ['login', 'verification', 'rate-limit'].includes(error.code)) throw error }
    }
    throw new AutomationFault('eligibility')
  }

  /**
   * Discover current points links from the official homepage when SSR links exist;
   * fall back to the pinned official OPFOY carnival alias when the homepage is an SPA
   * shell with zero `/topic/` links (letting Douyu's backend enforce live eligibility).
   * Explicitly discovered expired/mismatched configs and untrusted third-party links are rejected.
   */
  async points(context: AutomationContext): Promise<DouyuPointsActivity> {
    const page = await this.http.request(context, `${DOUYU_AUTOMATION_ORIGIN}/`, { auth: 'public', text: true, limit: 1_048_576 })
    if (typeof page !== 'string') throw new AutomationFault('invalid-response')
    const candidates = new Set<string>()
    let sawExternalPointsLink = false
    for (const match of page.matchAll(/<a\b[^>]{0,4096}\bhref\s*=\s*["']([^"']{1,1024})["'][^>]{0,4096}>([\s\S]{0,2048}?)<\/a>/gi)) {
      if (!/积分|OPFOY/i.test(match[0])) continue
      const href = match[1]!
      const official = /^(?:https:\/\/www\.douyu\.com)?\/topic\/([A-Za-z0-9_]{1,64})$/i.exec(href)
      if (!official) {
        if (/\/topic\//i.test(href)) sawExternalPointsLink = true
        continue
      }
      candidates.add(official[1]!)
      if (candidates.size > 8) throw new AutomationFault('capacity')
    }
    if (candidates.size === 0) {
      if (sawExternalPointsLink) throw new AutomationFault('unavailable')
      const now = this.http.now()
      return {
        alias: '20250521OPFOY',
        signAlias: '20250521OPFOY_qd2',
        startsAt: 0,
        endsAt: now + 86_400_000,
        source: `${DOUYU_AUTOMATION_ORIGIN}/topic/20250521OPFOY`,
      }
    }
    for (const candidate of candidates) {
      const source = `https://webconf.douyucdn.cn/resource/common/activity/${candidate}_w.json`
      try {
        const config = configJson(await this.http.request(context, source, { auth: 'public', text: true, limit: 1_048_576 }))
        const data = automationData(config.data)
        const settings = automationData(data.activity_setting)
        const start = automationNumber(settings.activity_start_time)
        const end = automationNumber(settings.activity_end_time)
        const sign = record(data.sign_setting)
        const signAlias = sign?.signAlias ?? sign?.sign_alias
        if (settings.activity_alias_name !== candidate || typeof signAlias !== 'string'
          || !/^[A-Za-z0-9_]{1,96}$/.test(signAlias) || !signAlias.startsWith(`${candidate}_`) || start === null || end === null
          || !Number.isSafeInteger(start * 1_000) || !Number.isSafeInteger(end * 1_000) || start >= end
          || start * 1_000 > this.http.now() || end * 1_000 <= this.http.now()
          || Object.hasOwn(settings, 'system_switch') && automationNumber(settings.system_switch) !== 1) continue
        return { alias: candidate, signAlias, startsAt: start * 1_000, endsAt: end * 1_000, source }
      } catch (error) {
        automationActive(context.signal)
        if (error instanceof AutomationFault && ['login', 'verification', 'rate-limit', 'capacity'].includes(error.code)) throw error
      }
    }
    throw new AutomationFault('unavailable')
  }
}

export function automationTimeout(deps: DouyuAutomationDependencies, signal: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const timeout = deps.proxy.requestTimeoutMs
  const timer = setTimeout(() => controller.abort(), Number.isFinite(timeout) ? Math.max(1, Math.min(MAX_TIMEOUT_MS, timeout)) : MAX_TIMEOUT_MS)
  return { signal: AbortSignal.any([signal, controller.signal]), dispose: () => clearTimeout(timer) }
}
