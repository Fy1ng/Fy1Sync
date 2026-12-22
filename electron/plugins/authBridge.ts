import type { DouyuAccountManager } from '../douyuAccounts'
import type { LoginManager } from '../login'
import { isLoginPlatform, type CookieHeaderPlatform } from '../cookies'
import type { PluginPlatformAuthStatus } from '../../packages/plugin-sdk'

export interface PluginAuthOfflineHandler {
  getStatus?(platform: string): Promise<PluginPlatformAuthStatus | null> | PluginPlatformAuthStatus | null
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
  > & Partial<Pick<LoginManager, 'savedUserId'>>
  douyuAccounts?: Pick<
    DouyuAccountManager,
    'activeAccountId' | 'activeLoginStatus' | 'activeCookieHeader' | 'cookieHeader' | 'isBusy' | 'snapshot' | 'subscribe' | 'subscribeSnapshots'
  >
  emitHostEvent?: (topic: string, data: unknown) => void
  offlineAuthHandler?: PluginAuthOfflineHandler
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
  }

  /** Monotonic Main-owned account epoch (initial 1) preserved across plugin worker reloads. */
  getAccountEpochSync(platform: string): number {
    return this.accountEpochs.get(platform) ?? 1
  }

  notifyAuthChanged(platform: string, detail?: Record<string, unknown>): number {
    const currentEpoch = this.getAccountEpochSync(platform)
    if (this.disposed) return currentEpoch
    const accountEpoch = currentEpoch + 1
    this.accountEpochs.set(platform, accountEpoch)
    if (platform !== 'douyu' && !isLoginPlatform(platform)) {
      this.extraRevisions.set(platform, (this.extraRevisions.get(platform) ?? 0) + 1)
    }
    const sync = this.getRevisionSync(platform)
    this.deps.emitHostEvent?.('auth:changed', {
      ...(detail ?? {}),
      platform,
      revision: typeof detail?.revision === 'string' ? detail.revision : sync.revision,
      busy: typeof detail?.busy === 'boolean' ? detail.busy : sync.busy,
      accountEpoch,
    })
    return accountEpoch
  }

  /** Fast synchronous revision & busy probe used right before HTTP dispatch (`authEpoch` check). */
  getRevisionSync(platform: string): { readonly revision: string; readonly busy: boolean } {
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
        return mocked.accountEpoch !== undefined
          ? mocked
          : { ...mocked, accountEpoch: this.getAccountEpochSync(platform) }
      }
    }
    if (platform === 'douyu') {
      const accounts = this.deps.douyuAccounts
      const sync = this.getRevisionSync('douyu')
      if (!accounts) {
        return {
          platform: 'douyu',
          loggedIn: false,
          busy: false,
          revision: sync.revision,
          accountEpoch: this.getAccountEpochSync('douyu'),
        }
      }
      const [activeStatus, snap] = await Promise.all([
        accounts.activeLoginStatus().catch(() => null),
        accounts.snapshot().catch(() => null),
      ])
      const active = snap?.accounts.find(acc => acc.id === snap.activeAccountId)
      return {
        platform: 'douyu',
        loggedIn: Boolean(activeStatus?.loggedIn),
        busy: sync.busy,
        revision: this.getRevisionSync('douyu').revision,
        accountEpoch: this.getAccountEpochSync('douyu'),
        ...(activeStatus?.nickname || active?.label ? { nickname: activeStatus?.nickname ?? active?.label } : {}),
        ...(active?.uid ? { uid: active.uid } : {}),
        expiresAt: activeStatus?.expiresAt ?? null,
      }
    }
    if (isLoginPlatform(platform) && this.deps.logins) {
      const busy = this.deps.logins.loginInProgress(platform)
      const revision = this.deps.logins.readRevision(platform)
      const all = await this.deps.logins.localLoginStatus().catch(() => null)
      const st = all?.[platform]
      const savedUid = st?.loggedIn && (platform === 'bilibili' || platform === 'huya' || platform === 'douyin')
        ? await this.deps.logins.savedUserId?.(platform).catch(() => undefined)
        : undefined
      const missing = st?.missingCredentialFields
      const scopeUntrusted = platform === 'huya' && Boolean(st?.loggedIn) && missing?.includes('cookie_scope') === true
      return {
        platform,
        loggedIn: Boolean(st?.loggedIn),
        busy,
        revision,
        accountEpoch: this.getAccountEpochSync(platform),
        ...(st?.nickname ? { nickname: st.nickname } : {}),
        ...(savedUid ? { uid: savedUid } : {}),
        expiresAt: st?.expiresAt ?? null,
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
      if (mocked !== undefined) return mocked
    }
    if (platform === 'huya' && this.deps.logins) {
      return this.deps.logins.readHuyaSendCredentials()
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
