import fs from 'node:fs'
import path from 'node:path'
import type { DouyuAccountManager } from '../douyuAccounts'
import type { DouyuTaskManager } from '../douyuTasks'
import type { DouyuMessageSender } from '../../server/douyu/messageSender'
import type { DouyuInsightsGateway } from '../../server/douyu/insightsGateway'
import type { DouyuInsightsService } from '../../server/douyu/insightsService'
import { parseDouyuRoom, validDouyuRoom, type ResolveDouyuRoom } from '../../server/platforms/douyuRoom'
import { ERROR_TEXT } from '../../server/featureApiError'
import type { PlatformHostRouter } from './platformHost'
import type { ProxyConfig } from '../../server/config'
import { safeFetch } from '../../server/safeFetch'
import { readPlatformText } from '../../server/platformResponse'
import { containedPath } from '../privateStorage'
import { DouyuWriteLeaseBroker } from './writeLeaseBroker'
import type {
  DouyuGiftPriceItem,
  DouyuWriteLeaseAcquireResult,
  DouyuWriteLeaseContext,
  DouyuWriteLeaseStatus,
  PluginNetRequest,
  PluginNetResponse,
} from '../../packages/plugin-sdk'

const MAX_LEGACY_AUTOMATIONS_BYTES = 1024 * 1024
const ALLOWED_CSRF_COOKIE_NAMES = new Set(['cvl_csrf_token', 'acf_ccn'])
const SAFE_CSRF_COOKIE_VALUE = /^[A-Za-z0-9._~+/=:-]{1,512}$/

/**
 * Appends strictly allowlisted, non-session CSRF cookies (e.g. `cvl_csrf_token` from
 * `/japi/carnival/nc/common/generateCsrf` or fallback `acf_ccn=1`) onto `www.douyu.com`
 * requests only when absent from the account cookie jar. Never overrides existing jar
 * cookies and never accepts auth/session cookie names.
 */
function mergeSupplementalCsrfCookies(baseCookie: string, rawHeader: string | undefined, hostname: string): string {
  if (!rawHeader || hostname !== 'www.douyu.com') return baseCookie
  const existing = new Set<string>()
  for (const part of baseCookie.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0) existing.add(part.slice(0, idx).trim())
  }
  const additions: string[] = []
  for (const part of rawHeader.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const idx = trimmed.indexOf('=')
    if (idx <= 0) continue
    const name = trimmed.slice(0, idx).trim()
    const value = trimmed.slice(idx + 1).trim()
    if (!ALLOWED_CSRF_COOKIE_NAMES.has(name) || existing.has(name) || !SAFE_CSRF_COOKIE_VALUE.test(value)) continue
    existing.add(name)
    additions.push(`${name}=${value}`)
  }
  return additions.length > 0 ? `${baseCookie}; ${additions.join('; ')}` : baseCookie
}

export interface DouyuPluginBridgeDeps {
  userDataDir: string
  proxy: ProxyConfig
  accounts?: DouyuAccountManager
  tasks?: DouyuTaskManager
  sender?: DouyuMessageSender
  insightsGateway?: DouyuInsightsGateway
  insights?: DouyuInsightsService
  resolveRoom: ResolveDouyuRoom
  platformHost?: PlatformHostRouter
  builtinPlatformsEnabled?: boolean
  fetchImpl?: typeof fetch
  /** Optional hook allowing offline E2E tests to inject deterministic Douyu responses. */
  offlineNetHandler?: (input: PluginNetRequest, signal: AbortSignal) => Promise<PluginNetResponse | null>
  /** Strict offline E2E fail-closed guard: unmatched Douyu plugin HTTP requests reject immediately without real network egress. */
  offlineFailClosed?: boolean
  /** Optional hook allowing offline E2E tests to inject deterministic balance reads. */
  offlineBalanceHandler?: (accountId: string, room: string) => Promise<{
    uid: string
    checkedAt: number
    balances: { YUCHI: number | null; YUWAN: number | null }
  } | null>
  emitHostEvent: (topic: string, data: unknown) => void
}

/**
 * Main-process transitional bridge exposing Douyu runtime context, monotonic
 * revision epochs, proxy-aware networking, and the single-write-lane lease broker
 * to plugins running in the UtilityProcess.
 */
export class DouyuPluginBridge {
  private accountEpoch = 1
  private roomEpoch = 1
  private writeEpoch = 1
  private readonly leases: DouyuWriteLeaseBroker | null
  private readonly pendingNetAborts = new Map<string, AbortController>()
  private readonly releases: Array<() => void> = []
  private disposed = false

  constructor(private readonly deps: DouyuPluginBridgeDeps) {
    this.leases = deps.tasks
      ? new DouyuWriteLeaseBroker({
          tasks: deps.tasks,
          isAccountReady: accountId => this.isAccountReadySync(accountId),
          onLeaseAborted: payload => this.deps.emitHostEvent('douyu:leaseAborted', payload),
          onWriteSettled: accountId => {
            this.writeEpoch += 1
            this.deps.emitHostEvent('douyu:writeSettled', {
              accountId,
              writeEpoch: this.writeEpoch,
            })
          },
        })
      : null

    if (deps.accounts) {
      this.releases.push(deps.accounts.subscribeSnapshots((snapshot) => {
        this.accountEpoch += 1
        this.deps.emitHostEvent('douyu:accounts', {
          accountEpoch: this.accountEpoch,
          snapshot,
        })
      }))
      this.releases.push(deps.accounts.subscribe((event) => {
        this.accountEpoch += 1
        this.deps.emitHostEvent('douyu:accountEvent', {
          accountEpoch: this.accountEpoch,
          event,
        })
      }))
    }

    if (deps.tasks) {
      let lastRoomKey = ''
      this.releases.push(deps.tasks.subscribe((snapshot) => {
        const roomKey = JSON.stringify([
          snapshot.activeAccountId,
          snapshot.currentRoom,
          snapshot.retainedRooms,
          snapshot.runtime,
        ])
        if (roomKey !== lastRoomKey) {
          lastRoomKey = roomKey
          this.roomEpoch += 1
        }
        // Any task snapshot transition can reflect a finished account write.
        this.writeEpoch += 1
        this.deps.emitHostEvent('douyu:tasks', {
          roomEpoch: this.roomEpoch,
          writeEpoch: this.writeEpoch,
          snapshot,
        })
      }))
    }
  }

  hasActiveWrites(): boolean {
    return this.leases?.hasActiveWrites() ?? false
  }

  onWorkerGenerationExit(workerGeneration: number): void {
    this.leases?.onWorkerGenerationExit(workerGeneration)
    for (const [key, controller] of [...this.pendingNetAborts.entries()]) {
      if (key.startsWith(`${workerGeneration}:`)) {
        this.pendingNetAborts.delete(key)
        controller.abort()
      }
    }
  }

  isAccountReadySync(accountId: string): boolean {
    const accounts = this.deps.accounts
    if (!accounts) return false
    return accounts.activeAccountId === accountId && !accounts.isBusy(accountId)
  }

  async getAccountsSnapshot(): Promise<{ accountEpoch: number; snapshot: unknown }> {
    const snapshot = this.deps.accounts ? await this.deps.accounts.snapshot() : { activeAccountId: null, accounts: [] }
    return { accountEpoch: this.accountEpoch, snapshot }
  }

  getTasksSnapshot(): { roomEpoch: number; writeEpoch: number; snapshot: unknown } {
    const snapshot = this.deps.tasks
      ? this.deps.tasks.snapshot()
      : { activeAccountId: null, currentRoom: null, retainedRooms: [], runtime: { foreground: false, locked: false, suspended: false }, tasks: [] }
    return { roomEpoch: this.roomEpoch, writeEpoch: this.writeEpoch, snapshot }
  }

  async isAccountReady(accountId: string): Promise<{ ready: boolean; accountEpoch: number }> {
    const accounts = this.deps.accounts
    if (!accounts || !this.isAccountReadySync(accountId)) {
      return { ready: false, accountEpoch: this.accountEpoch }
    }
    const status = await accounts.activeLoginStatus().catch(() => ({ loggedIn: false }))
    const ready = status.loggedIn && this.isAccountReadySync(accountId)
    return { ready, accountEpoch: this.accountEpoch }
  }

  async getCookieHeader(accountId: string, url: string): Promise<string | null> {
    const accounts = this.deps.accounts
    if (!accounts || !this.isAccountReadySync(accountId)) return null
    try {
      const cookie = await accounts.cookieHeader(accountId, url)
      return this.isAccountReadySync(accountId) ? cookie : null
    } catch {
      return null
    }
  }

  async resolveRoom(input: string, callerPluginId?: string): Promise<unknown> {
    const platformHost = this.deps.platformHost
    if (callerPluginId && platformHost?.getOwnerPluginId('douyu') === callerPluginId) {
      throw Object.assign(
        new Error('斗鱼平台插件不能在 resolveRoom 中重入调用 ctx.douyu.resolveRoom'),
        { code: 'reentrant-platform-call' },
      )
    }
    const builtinEnabled = this.deps.builtinPlatformsEnabled ?? platformHost?.builtinPlatformsEnabled ?? false
    if (platformHost && (platformHost.isPluginOwned('douyu') || !builtinEnabled)) {
      const delegated = await platformHost.resolveRoom('douyu', input, undefined, { requireExplicitMethod: true })
      if (delegated.handled) {
        if (!delegated.ok) {
          return {
            ok: false,
            failure: {
              code: delegated.code === 'plugin-required'
                ? 'plugin-required'
                : delegated.code === 'room-not-found'
                  ? 'room-not-found'
                  : delegated.code === 'reentrant-platform-call'
                    ? 'reentrant-platform-call'
                    : 'upstream-error',
              message: delegated.message,
              ...(delegated.code === 'plugin-required' ? { requiredPlatform: 'douyu' } : {}),
            },
          }
        }
        const roomId = validDouyuRoom(delegated.resolution.roomId)
        if (!roomId) {
          return { ok: false, failure: { code: 'upstream-error', message: '斗鱼平台插件返回的房间身份无效' } }
        }
        return {
          ok: true,
          identity: {
            room: roomId,
            inputRoom: parseDouyuRoom(input) ?? input.trim(),
            ...(delegated.resolution.displayRoom ? { displayRoom: delegated.resolution.displayRoom } : {}),
            ...(delegated.resolution.streamerName ? { streamerName: delegated.resolution.streamerName } : {}),
          },
        }
      }
    }
    if (!builtinEnabled) {
      return {
        ok: false,
        failure: { code: 'plugin-required', requiredPlatform: 'douyu', message: ERROR_TEXT['plugin-required'] },
      }
    }
    platformHost?.recordBuiltinCall('douyu', 'resolve-room')
    return this.deps.resolveRoom(input)
  }

  async readFollowedRooms(accountId: string, signal?: AbortSignal): Promise<unknown> {
    if (!this.deps.insightsGateway) throw new Error('斗鱼关注列表读取服务不可用')
    if (!this.isAccountReadySync(accountId)) throw new Error('账号状态已变化，请重新操作')
    return this.deps.insightsGateway.readFollowedRooms(accountId, signal ?? new AbortController().signal)
  }

  async inspectBalance(accountId: string, room: string, signal?: AbortSignal): Promise<unknown> {
    if (!this.isAccountReadySync(accountId)) throw new Error('账号状态已变化，请重新操作')
    if (this.deps.offlineBalanceHandler) {
      const mocked = await this.deps.offlineBalanceHandler(accountId, room)
      if (mocked) return mocked
    }
    if (!this.deps.sender) throw new Error('斗鱼余额读取服务不可用')
    const state = await this.deps.sender.inspect(accountId, room, signal ?? new AbortController().signal, 'balance')
    return {
      uid: state.uid,
      checkedAt: state.checkedAt,
      balances: { YUCHI: state.balance.gold, YUWAN: state.balance.silver },
    }
  }

  async readBadgeAges(accountId: string, signal?: AbortSignal): Promise<unknown> {
    if (!this.deps.insightsGateway) throw new Error('斗鱼粉丝牌获取日期服务不可用')
    if (!this.isAccountReadySync(accountId)) throw new Error('请先登录并激活所选斗鱼账号')
    return this.deps.insightsGateway.readBadgeAges(accountId, signal ?? new AbortController().signal)
  }

  reportGiftPrices(room: string, prices: readonly DouyuGiftPriceItem[]): void {
    if (!this.deps.insights || !/^[1-9][0-9]{0,11}$/.test(room) || !Array.isArray(prices)) return
    this.deps.insights.setRoomGiftPrices(room, prices.map(item => ({
      kind: 'gift' as const,
      id: item.id,
      amountMinor: item.amountMinor,
      currency: 'YUCHI' as const,
      checkedAt: item.checkedAt,
      source: item.source,
    })))
  }

  readLegacyAutomations(): { exists: boolean; raw?: unknown; corrupt?: boolean } {
    try {
      const legacyFile = containedPath(this.deps.userDataDir, path.join(this.deps.userDataDir, 'douyu/automations.json'))
      if (!fs.existsSync(legacyFile)) return { exists: false }
      const stat = fs.lstatSync(legacyFile)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LEGACY_AUTOMATIONS_BYTES) {
        return { exists: true, corrupt: true }
      }
      const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8')) as unknown
      return { exists: true, raw: parsed }
    } catch {
      return { exists: true, corrupt: true }
    }
  }

  async acquireWriteLease(
    workerGeneration: number,
    context: DouyuWriteLeaseContext,
  ): Promise<DouyuWriteLeaseAcquireResult> {
    if (!this.leases) {
      return { status: 'unavailable', operationId: '' }
    }
    return this.leases.acquire(workerGeneration, context)
  }

  cancelWriteLease(operationId: string): { cancelled: boolean; submitted: boolean } {
    if (!this.leases) return { cancelled: false, submitted: false }
    return this.leases.cancel(operationId)
  }

  async releaseWriteLease(leaseId: string, workerGeneration: number): Promise<{ released: boolean; settled: boolean }> {
    if (!this.leases) return { released: false, settled: true }
    return this.leases.release(leaseId, workerGeneration)
  }

  getWriteLeaseStatus(operationId: string): DouyuWriteLeaseStatus | null {
    return this.leases?.status(operationId) ?? null
  }

  dispatchLeaseSocketWrite(
    workerGeneration: number,
    leaseId: string,
    write: () => void,
  ):
    | { ok: true; dispatched: true; finish: () => void }
    | { ok: false; code: string; message: string; dispatched: boolean } {
    if (!this.leases) {
      return { ok: false, code: 'unavailable', message: '写入通道不可用', dispatched: false }
    }
    return this.leases.dispatchBoundSync(leaseId, workerGeneration, write)
  }

  abortNetRequest(workerGeneration: number, requestId: string): void {
    const key = `${workerGeneration}:${requestId}`
    const controller = this.pendingNetAborts.get(key)
    if (controller) {
      this.pendingNetAborts.delete(key)
      controller.abort()
    }
  }

  async netRequest(workerGeneration: number, input: PluginNetRequest): Promise<PluginNetResponse> {
    if (this.disposed) throw new Error('插件宿主已关闭')
    const controller = new AbortController()
    const key = input.requestId ? `${workerGeneration}:${input.requestId}` : null
    if (key) this.pendingNetAborts.set(key, controller)

    const executeHttp = async (signal: AbortSignal): Promise<PluginNetResponse> => {
      if (this.deps.offlineNetHandler) {
        const intercepted = await this.deps.offlineNetHandler(input, signal)
        if (intercepted) return intercepted
      }

      const parsedUrl = new URL(input.url)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('插件网络请求仅支持 HTTP/HTTPS 协议')
      }
      if (this.deps.offlineFailClosed) {
        throw new Error(`默认离线测试禁止斗鱼插件网络请求: ${parsedUrl.origin}${parsedUrl.pathname}`)
      }

      const headers: Record<string, string> = { ...(input.headers ?? {}) }
      let supplementalCsrf: string | undefined
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === 'x-fy1-csrf-cookie') {
          supplementalCsrf = headers[existing]
          delete headers[existing]
        }
      }
      if (input.douyuAccountId) {
        const accounts = this.deps.accounts
        if (!accounts || !this.isAccountReadySync(input.douyuAccountId)) {
          throw new Error('斗鱼账号状态已变化，无法附带凭据')
        }
        const cookie = await accounts.cookieHeader(input.douyuAccountId, parsedUrl.href)
        if (!cookie) throw new Error('当前斗鱼账号未登录或凭据已失效')
        if (!this.isAccountReadySync(input.douyuAccountId)) {
          throw new Error('斗鱼账号状态已变化，已中止请求')
        }
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === 'cookie') delete headers[existing]
        }
        headers.cookie = mergeSupplementalCsrfCookies(cookie, supplementalCsrf, parsedUrl.hostname.toLowerCase())
      }

      const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, 120_000)
        : this.deps.proxy.requestTimeoutMs
      const maxRedirects = input.redirect === 'manual' ? 0 : this.deps.proxy.maxRedirects

      // Open plugins can target arbitrary hostnames (except Douyu-cookie calls stay scoped to proxy host policy).
      const hosts = input.douyuAccountId
        ? this.deps.proxy.hosts
        : [...new Set([...this.deps.proxy.hosts, parsedUrl.hostname.toLowerCase()])]

      const policy: ProxyConfig = {
        ...this.deps.proxy,
        hosts,
        maxRedirects,
        requestTimeoutMs: timeoutMs,
      }

      const requestBody = input.body instanceof Uint8Array ? new Uint8Array(input.body) : input.body
      const { response, finalUrl } = await safeFetch(parsedUrl.href, policy, {
        method: input.method ?? 'GET',
        headers,
        ...(requestBody !== undefined ? { body: requestBody } : {}),
        signal,
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      })
      const bodyText = await readPlatformText(response, signal)
      const outHeaders: Record<string, string> = {}
      response.headers.forEach((value, name) => {
        if (name.toLowerCase() !== 'set-cookie') outHeaders[name.toLowerCase()] = value
      })
      const setCookies = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')!] : [])
      if (setCookies.length > 0) {
        outHeaders['set-cookie'] = setCookies.join('\n')
      }
      return {
        status: response.status,
        ok: response.ok,
        url: finalUrl.href,
        headers: outHeaders,
        bodyText,
        dispatched: true,
      }
    }

    try {
      if (input.leaseId) {
        if (!this.leases) throw new Error('写入通道不可用')
        const result = await this.leases.runBoundWrite(
          input.leaseId,
          workerGeneration,
          (leaseSignal) => {
            const combined = AbortSignal.any([controller.signal, leaseSignal])
            return executeHttp(combined)
          },
        )
        if (!result.ok) {
          const err = new Error(result.message) as Error & { code?: string; dispatched?: boolean }
          err.code = result.code
          err.dispatched = result.dispatched
          throw err
        }
        return result.value
      }
      return await executeHttp(controller.signal)
    } finally {
      if (key) this.pendingNetAborts.delete(key)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const release of this.releases) {
      try { release() } catch { /* Best-effort cleanup. */ }
    }
    this.releases.length = 0
    for (const controller of this.pendingNetAborts.values()) controller.abort()
    this.pendingNetAborts.clear()
    this.leases?.dispose()
  }
}
