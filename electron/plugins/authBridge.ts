import type { DouyuAccountManager } from '../douyuAccounts'
import type { LoginManager } from '../login'
import { isLoginPlatform, type CookieHeaderPlatform } from '../cookies'
import type { PluginPlatformAuthStatus } from '../../packages/plugin-sdk'

export interface PluginAuthOfflineHandler {
  getStatus?(platform: string): Promise<PluginPlatformAuthStatus | null> | PluginPlatformAuthStatus | null
  getRevisionSync?(platform: string): { readonly revision: string; readonly busy: boolean } | null | undefined
  getCredentialRevisionSync?(platform: string): number | null | undefined
  getCookieHeader?(platform: string, url: string, options?: { readonly accountId?: string }): Promise<string | null | undefined>
  getAuthorization?(platform: string, url: string): Promise<string | null | undefined>
  getPlatformCredentials?(platform: string, scope?: string): Promise<unknown>
}

export interface PluginAuthBridgeDeps {
  logins?: Pick<
    LoginManager,
    | 'localLoginStatus'
    | 'loginInProgress'
    | 'readRevision'
    | 'cookieHeader'
    | 'twitchAuthorization'
    | 'readHuyaSendCredentials'
    | 'douyinSigningMaterial'
    | 'withYoutubeReadOnlyCookies'
  > & Partial<Pick<LoginManager, 'savedUserId' | 'credentialRevision'>>
  douyuAccounts?: Pick<
    DouyuAccountManager,
    'activeAccountId' | 'activeLoginStatus' | 'activeCookieHeader' | 'cookieHeader' | 'isBusy' | 'snapshot' | 'subscribe' | 'subscribeSnapshots'
  >
  emitHostEvent?: (topic: string, data: unknown) => void
  offlineAuthHandler?: PluginAuthOfflineHandler
  /** Strict offline E2E fail-closed guard (e.g. packaged + offlineE2e): never read live LoginManager/DouyuAccountManager when no offline handler handles the request. */
  offlineFailClosed?: boolean
}

/**
 * Generalized Main-process authentication bridge for platform plugins.
 * Wraps LoginManager and DouyuAccountManager so plugins never read raw cookie stores
 * directly and always receive consistent revision epochs + `auth:changed` notifications.
 */
export class PluginAuthBridge {
  private douyuRevision = 1
  private readonly extraRevisions = new Map<string, number>()
  private readonly accountEpochs = new Map<string, number>()
  private readonly offlineSyncCache = new Map<string, { revision: string; busy: boolean }>()
  private readonly offlineCredRevCache = new Map<string, number>()
  private readonly releases: Array<() => void> = []
  private offlineHandler?: PluginAuthOfflineHandler
  private disposed = false

  constructor(private readonly deps: PluginAuthBridgeDeps = {}) {
    this.offlineHandler = deps.offlineAuthHandler
    if (deps.douyuAccounts) {
      this.releases.push(deps.douyuAccounts.subscribe(() => {
        this.douyuRevision += 1
        this.notifyAuthChanged('douyu')
      }))
    }
  }

  setOfflineHandler(handler?: PluginAuthOfflineHandler): void {
    this.offlineHandler = handler
    this.clearOfflineSyncCache(true)
  }

  /** Clear cached offline auth revision/busy snapshots (e.g. when an offline auth layer is replaced/removed) and notify plugins. */
  clearOfflineSyncCache(notify = true): string[] {
    const cachedPlatforms = [...this.offlineSyncCache.keys()]
    this.offlineSyncCache.clear()
    this.offlineCredRevCache.clear()
    if (notify && !this.disposed) {
      for (const platform of cachedPlatforms) {
        this.notifyAuthChanged(platform)
      }
    }
    return cachedPlatforms
  }

  /** Monotonic Main-owned account epoch (initial 1) preserved across plugin worker reloads. */
  getAccountEpochSync(platform: string): number {
    return this.accountEpochs.get(platform) ?? 1
  }

  /** Advance Main's authoritative epoch when built-in sender revokes locally so built-in -> plugin hot-swap never regresses. */
  syncExternalAccountEpoch(platform: string, epoch: number): void {
    if (this.disposed || !Number.isSafeInteger(epoch) || epoch < 1) return
    const current = this.getAccountEpochSync(platform)
    if (epoch > current) {
      this.accountEpochs.set(platform, epoch)
    }
  }

  /** Fast synchronous credential revision probe for atomic Main-side write guards. */
  getCredentialRevisionSync(platform: string): number | undefined {
    if (this.offlineHandler?.getCredentialRevisionSync) {
      const mocked = this.offlineHandler.getCredentialRevisionSync(platform)
      if (typeof mocked === 'number' && Number.isSafeInteger(mocked)) return mocked
    }
    if (this.deps.offlineFailClosed) {
      return undefined
    }
    if (isLoginPlatform(platform) && this.deps.logins?.credentialRevision) {
      return this.deps.logins.credentialRevision(platform)
    }
    if (this.offlineHandler) {
      return this.offlineCredRevCache.get(platform)
    }
    return undefined
  }

  notifyAuthChanged(platform: string, detail?: Record<string, unknown>): number {
    const currentEpoch = this.getAccountEpochSync(platform)
    if (this.disposed) return currentEpoch
    const accountEpoch = currentEpoch + 1
    this.accountEpochs.set(platform, accountEpoch)
    if (platform !== 'douyu' && !isLoginPlatform(platform)) {
      this.extraRevisions.set(platform, (this.extraRevisions.get(platform) ?? 0) + 1)
    }
    this.offlineSyncCache.delete(platform)
    const sync = this.getRevisionSync(platform)
    const revision = typeof detail?.revision === 'string' ? detail.revision : sync.revision
    const busy = typeof detail?.busy === 'boolean' ? detail.busy : sync.busy
    this.deps.emitHostEvent?.('auth:changed', {
      ...(detail ?? {}),
      platform,
      revision,
      busy,
      accountEpoch,
    })
    return accountEpoch
  }

  /** Fast synchronous revision & busy probe used right before HTTP/WS dispatch (`authEpoch` check). */
  getRevisionSync(platform: string): { readonly revision: string; readonly busy: boolean } {
    if (this.offlineHandler?.getRevisionSync) {
      const mocked = this.offlineHandler.getRevisionSync(platform)
      if (mocked) return mocked
    }
    if (this.offlineHandler) {
      const cached = this.offlineSyncCache.get(platform)
      if (cached) return cached
    }
    if (this.deps.offlineFailClosed) {
      return { revision: String(this.extraRevisions.get(platform) ?? 0), busy: false }
    }
    if (platform === 'douyu') {
      const accounts = this.deps.douyuAccounts
      const activeId = accounts?.activeAccountId ?? null
      const busy = Boolean(activeId && accounts?.isBusy(activeId))
      return { revision: `${this.douyuRevision}:${activeId ?? ''}`, busy }
    }
    if (isLoginPlatform(platform) && this.deps.logins) {
      return {
        revision: this.deps.logins.readRevision(platform),
        busy: this.deps.logins.loginInProgress(platform),
      }
    }
    return { revision: String(this.extraRevisions.get(platform) ?? 0), busy: false }
  }

  async getStatus(platform: string): Promise<PluginPlatformAuthStatus> {
    if (this.offlineHandler?.getStatus) {
      const mocked = await this.offlineHandler.getStatus(platform)
      if (mocked) {
        this.offlineSyncCache.set(platform, { revision: mocked.revision, busy: mocked.busy })
        return mocked.accountEpoch !== undefined
          ? mocked
          : { ...mocked, accountEpoch: this.getAccountEpochSync(platform) }
      }
      this.offlineSyncCache.delete(platform)
    }
    if (this.deps.offlineFailClosed) {
      throw new Error('默认离线测试禁止读取真实账号状态')
    }
    if (platform === 'douyu') {
      const accounts = this.deps.douyuAccounts
      const beforeEpoch = this.getAccountEpochSync('douyu')
      const beforeSync = this.getRevisionSync('douyu')
      if (!accounts) {
        return {
          platform: 'douyu',
          loggedIn: false,
          busy: false,
          revision: beforeSync.revision,
          accountEpoch: beforeEpoch,
        }
      }
      const [activeStatus, snap] = await Promise.all([
        accounts.activeLoginStatus().catch(() => null),
        accounts.snapshot().catch(() => null),
      ])
      const afterSync = this.getRevisionSync('douyu')
      const afterEpoch = this.getAccountEpochSync('douyu')
      const changedOrBusy = afterSync.busy || afterEpoch !== beforeEpoch || afterSync.revision !== beforeSync.revision
      const loggedIn = !changedOrBusy && Boolean(activeStatus?.loggedIn)
      const active = loggedIn ? snap?.accounts.find(acc => acc.id === snap.activeAccountId) : undefined
      return {
        platform: 'douyu',
        loggedIn,
        busy: afterSync.busy,
        revision: afterSync.revision,
        accountEpoch: afterEpoch,
        ...(loggedIn && (activeStatus?.nickname || active?.label) ? { nickname: activeStatus?.nickname ?? active?.label } : {}),
        ...(loggedIn && active?.uid ? { uid: active.uid } : {}),
        expiresAt: loggedIn ? (activeStatus?.expiresAt ?? null) : null,
      }
    }
    if (isLoginPlatform(platform) && this.deps.logins) {
      const beforeEpoch = this.getAccountEpochSync(platform)
      const beforeSync = this.getRevisionSync(platform)
      const all = await this.deps.logins.localLoginStatus().catch(() => null)
      const st = all?.[platform]
      const savedUid = st?.loggedIn && (platform === 'bilibili' || platform === 'huya' || platform === 'douyin')
        ? await this.deps.logins.savedUserId?.(platform).catch(() => undefined)
        : undefined
      const afterSync = this.getRevisionSync(platform)
      const afterEpoch = this.getAccountEpochSync(platform)
      const changedOrBusy = afterSync.busy || afterEpoch !== beforeEpoch || afterSync.revision !== beforeSync.revision
      const loggedIn = !changedOrBusy && Boolean(st?.loggedIn)
      const missing = loggedIn ? st?.missingCredentialFields : undefined
      const scopeUntrusted = platform === 'huya' && loggedIn && missing?.includes('cookie_scope') === true
      return {
        platform,
        loggedIn,
        busy: afterSync.busy,
        revision: afterSync.revision,
        accountEpoch: afterEpoch,
        ...(loggedIn && st?.nickname ? { nickname: st.nickname } : {}),
        ...(loggedIn && savedUid ? { uid: savedUid } : {}),
        expiresAt: loggedIn ? (st?.expiresAt ?? null) : null,
        ...(scopeUntrusted ? { scopeUntrusted: true } : {}),
        ...(missing?.length ? { missingCredentialFields: [...missing] } : {}),
      }
    }
    return {
      platform,
      loggedIn: false,
      busy: false,
      revision: this.getRevisionSync(platform).revision,
      accountEpoch: this.getAccountEpochSync(platform),
    }
  }

  async getCookieHeader(platform: string, url: string, options?: { readonly accountId?: string }): Promise<string | null> {
    if (this.offlineHandler?.getCookieHeader) {
      const mocked = await this.offlineHandler.getCookieHeader(platform, url, options)
      if (mocked !== undefined) return mocked
    }
    if (this.deps.offlineFailClosed) {
      throw new Error('默认离线测试禁止读取真实账号 Cookie')
    }
    if (platform === 'douyu') {
      const accounts = this.deps.douyuAccounts
      if (!accounts) return null
      try {
        const header = options?.accountId
          ? await accounts.cookieHeader(options.accountId, url)
          : await accounts.activeCookieHeader(url)
        return header || null
      } catch {
        return null
      }
    }
    if ((platform === 'bilibili' || platform === 'huya' || platform === 'douyin') && this.deps.logins) {
      if (this.deps.logins.loginInProgress(platform)) return null
      try {
        const header = await this.deps.logins.cookieHeader(platform as CookieHeaderPlatform, url)
        return header || null
      } catch {
        return null
      }
    }
    return null
  }

  async getAuthorization(platform: string, url: string): Promise<string | null> {
    if (this.offlineHandler?.getAuthorization) {
      const mocked = await this.offlineHandler.getAuthorization(platform, url)
      if (mocked !== undefined) return mocked
    }
    if (this.deps.offlineFailClosed) {
      throw new Error('默认离线测试禁止读取真实账号授权')
    }
    if (platform === 'twitch' && this.deps.logins) {
      if (this.deps.logins.loginInProgress('twitch')) return null
      try {
        const header = await this.deps.logins.twitchAuthorization(url)
        return header || null
      } catch {
        return null
      }
    }
    return null
  }

  async getPlatformCredentials(platform: string, scope?: string): Promise<unknown> {
    if (this.offlineHandler?.getPlatformCredentials) {
      const mocked = await this.offlineHandler.getPlatformCredentials(platform, scope)
      if (mocked !== undefined) {
        if (mocked && typeof mocked === 'object' && typeof (mocked as { credentialRevision?: unknown }).credentialRevision === 'number') {
          this.offlineCredRevCache.set(platform, (mocked as { credentialRevision: number }).credentialRevision)
        }
        return mocked
      }
    }
    if (this.deps.offlineFailClosed) {
      throw new Error('默认离线测试禁止读取真实平台凭据')
    }
    if (platform === 'huya' && this.deps.logins) {
      const snap = await this.deps.logins.readHuyaSendCredentials()
      if (scope === 'check') {
        return { ...snap, sendHeader: '', hasSendAuth: false, scopeTrusted: false }
      }
      return snap
    }
    if (platform === 'douyin' && this.deps.logins) {
      const header = await this.deps.logins.cookieHeader('douyin', 'https://live.douyin.com/')
      if (!header) return null
      const signing = await this.deps.logins.douyinSigningMaterial(header)
      if (scope === 'signing') return signing
      return { cookieHeader: header, signing }
    }
    if (platform === 'youtube' && this.deps.logins && scope === 'read-only-cookies') {
      return this.deps.logins.withYoutubeReadOnlyCookies(async cookies => structuredClone(cookies))
    }
    if (platform === 'douyu' && this.deps.douyuAccounts && scope === 'accounts') {
      return this.deps.douyuAccounts.snapshot()
    }
    return null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const release of this.releases.splice(0)) {
      try { release() } catch { /* Best-effort cleanup. */ }
    }
  }
}
