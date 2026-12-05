import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { LoginManager, LoginError, type PlatformLoginStatus } from './login'
import { privateDirectory } from './privateStorage'
import { PrivateJsonStore } from './privateJsonStore'
import type { DouyuAccountsSnapshot } from '../server/douyu/types'
import type { BrowserCookie, BrowserAccountIdentity } from './cookies'
import type { DouyuImportTarget } from './browserImportContracts'

type AccountRecord = { id: string; createdAt: number }
export interface AccountStorage { version: 1; accounts: AccountRecord[]; activeAccountId: string | null }
type AccountLogin = Pick<LoginManager, 'login' | 'loginStatus' | 'logout' | 'cookieHeader' | 'dispose'>
  & Partial<Pick<LoginManager, 'importCookies' | 'savedUserId'>>
type AccountEvent = { type: 'changed' } | { type: 'invalidated'; accountId: string } | { type: 'removed'; accountId: string }

export type DouyuAccountErrorCode = 'invalid-arguments' | 'account-not-found' | 'account-limit' | 'account-busy' | 'no-active-account' | 'storage-failed' | 'disposed'
export class DouyuAccountError extends Error {
  constructor(readonly code: DouyuAccountErrorCode) {
    super({
      'invalid-arguments': '账号参数无效',
      'account-not-found': '斗鱼账号不存在',
      'account-limit': '最多保存 16 个斗鱼账号',
      'account-busy': '账号正在登录或退出，请稍后重试',
      'no-active-account': '请先选择当前斗鱼账号',
      'storage-failed': '斗鱼账号配置读写失败，请重试',
      disposed: '斗鱼账号管理已关闭',
    }[code])
  }
}

export function isDouyuAccountId(value: unknown): value is string {
  return typeof value === 'string' && (value === 'default' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value))
}

function defaultAccountLabel(id: string, index: number): string {
  return id === 'default' ? '默认账号' : `账号 ${Math.max(1, index + 1)}`
}

function validLegacyLabel(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 40
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
}

function initialStorage(now: number): AccountStorage {
  // Keep the original profile and cookies in place, including its existing login session.
  return { version: 1, activeAccountId: 'default', accounts: [{ id: 'default', createdAt: now }] }
}

function readStorage(raw: unknown, now: number): AccountStorage {
  if (raw === undefined) return initialStorage(now)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DouyuAccountError('storage-failed')
  const value = raw as AccountStorage
  if (Object.keys(value).some(key => !['version', 'accounts', 'activeAccountId'].includes(key)) || value.version !== 1
    || !Array.isArray(value.accounts) || value.accounts.length > 16) throw new DouyuAccountError('storage-failed')
  const ids = new Set<string>()
  for (const record of value.accounts) {
    const entry = record as AccountRecord & { label?: unknown }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => !['id', 'label', 'createdAt'].includes(key))
      || !isDouyuAccountId(entry.id) || ids.has(entry.id) || !Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0
      || (entry.label !== undefined && !validLegacyLabel(entry.label))) throw new DouyuAccountError('storage-failed')
    ids.add(entry.id)
  }
  if (value.activeAccountId !== null && !ids.has(value.activeAccountId)) throw new DouyuAccountError('storage-failed')
  return { version: 1, activeAccountId: value.activeAccountId, accounts: value.accounts.map(({ id, createdAt }) => ({ id, createdAt })) }
}

const emptyLogin = (): PlatformLoginStatus => ({ loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false })

export interface DouyuAccountManagerOptions {
  defaultLogin: AccountLogin
  createLogin?: (accountRoot: string) => AccountLogin
  store?: { load(): unknown; save(value: AccountStorage): void }
  now?: () => number
  id?: () => string
}

export class DouyuAccountManager {
  private registry: AccountStorage
  private readonly store: { load(): unknown; save(value: AccountStorage): void }
  private readonly managers = new Map<string, AccountLogin>()
  private readonly busy = new Set<string>()
  private readonly revisions = new Map<string, number>()
  private readonly listeners = new Set<(event: AccountEvent) => void>()
  private readonly snapshotListeners = new Set<{ listener: (snapshot: DouyuAccountsSnapshot) => void; revision: number }>()
  private snapshotRevision = 0
  private publishingSnapshot = false
  private snapshotRequested = false
  private disposed = false

  constructor(private readonly root: string, private readonly options: DouyuAccountManagerOptions) {
    this.store = options.store ?? new PrivateJsonStore<AccountStorage>(root, 'douyu/accounts.json')
    try { this.registry = readStorage(this.store.load(), (options.now ?? Date.now)()) }
    catch { throw new DouyuAccountError('storage-failed') }
  }

  get activeAccountId(): string | null { return this.registry.activeAccountId }
  hasAccount(id: string): boolean { return this.registry.accounts.some(account => account.id === id) }
  isBusy(id: string): boolean { return this.busy.has(id) }

  subscribe(listener: (event: AccountEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  subscribeSnapshots(listener: (snapshot: DouyuAccountsSnapshot) => void): () => void {
    if (this.disposed) return () => {}
    const entry = { listener, revision: -1 }
    this.snapshotListeners.add(entry)
    this.publishSnapshots()
    return () => { this.snapshotListeners.delete(entry) }
  }

  private publishSnapshots(): void {
    if (this.disposed || !this.snapshotListeners.size) return
    this.snapshotRequested = true
    if (this.publishingSnapshot) return
    this.publishingSnapshot = true
    void (async () => {
      try {
        while (this.snapshotRequested && !this.disposed && this.snapshotListeners.size) {
          this.snapshotRequested = false
          const snapshot = await this.snapshot()
          if (this.disposed) break
          for (const entry of this.snapshotListeners) {
            // A listener can synchronously change accounts; publish a fresh view afterwards.
            if (snapshot.revision !== this.snapshotRevision) { this.snapshotRequested = true; break }
            if (entry.revision >= snapshot.revision) continue
            entry.revision = snapshot.revision
            try { entry.listener(structuredClone(snapshot)) } catch { /* One view cannot interrupt other account observers. */ }
          }
        }
      } catch { /* Storage errors remain available through the explicit snapshot request. */ }
      finally { this.publishingSnapshot = false }
    })()
  }

  private emit(event: AccountEvent): void {
    this.snapshotRevision++
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* A closed view cannot interrupt credential invalidation. */ }
    }
    this.publishSnapshots()
  }

  private invalidate(id: string): void {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
    this.emit({ type: 'invalidated', accountId: id })
  }

  private check(id?: string): AccountRecord | undefined {
    if (this.disposed) throw new DouyuAccountError('disposed')
    if (id === undefined) return undefined
    const record = this.registry.accounts.find(account => account.id === id)
    if (!record || !isDouyuAccountId(id)) throw new DouyuAccountError('account-not-found')
    return record
  }

  private save(next: AccountStorage, event: AccountEvent = { type: 'changed' }): void {
    try { this.store.save(structuredClone(next)) } catch { throw new DouyuAccountError('storage-failed') }
    this.registry = next
    this.emit(event)
  }

  private manager(id: string): AccountLogin {
    this.check(id)
    if (id === 'default') return this.options.defaultLogin
    let manager = this.managers.get(id)
    if (!manager) {
      try {
        const accountRoot = privateDirectory(this.root, path.join(this.root, 'douyu', 'account-data', id))
        manager = this.options.createLogin?.(accountRoot) ?? new LoginManager(accountRoot)
        this.managers.set(id, manager)
      } catch { throw new DouyuAccountError('storage-failed') }
    }
    return manager
  }

  async snapshot(): Promise<DouyuAccountsSnapshot> {
    while (true) {
      this.check()
      const revision = this.snapshotRevision
      const current = this.registry
      try {
        const accounts = await Promise.all(current.accounts.map(async (account, index) => {
          const manager = this.manager(account.id)
          const login = (await manager.loginStatus()).douyu
          const rawUid = login.loggedIn ? await manager.savedUserId?.('douyu') : undefined
          const uid = typeof rawUid === 'string' && /^[1-9][0-9]{0,19}$/.test(rawUid) ? rawUid : undefined
          return {
            id: account.id, label: (login.loggedIn && login.nickname) || defaultAccountLabel(account.id, index),
            ...(uid ? { uid } : {}),
            active: account.id === current.activeAccountId, busy: this.busy.has(account.id), login,
          }
        }))
        this.check()
        if (revision !== this.snapshotRevision) continue
        return { revision, activeAccountId: current.activeAccountId, accounts }
      } catch (error) {
        this.check()
        if (revision !== this.snapshotRevision) continue
        throw error
      }
    }
  }

  private labelFor(id: string): string {
    this.check(id)
    const index = this.registry.accounts.findIndex(account => account.id === id)
    return defaultAccountLabel(id, index)
  }

  async add(): Promise<DouyuAccountsSnapshot> {
    this.check()
    if (this.registry.accounts.length >= 16) throw new DouyuAccountError('account-limit')
    const id = (this.options.id ?? randomUUID)()
    if (!isDouyuAccountId(id) || id === 'default' || this.hasAccount(id)) throw new DouyuAccountError('invalid-arguments')
    this.save({ ...this.registry, accounts: [...this.registry.accounts, { id, createdAt: (this.options.now ?? Date.now)() }] })
    return this.snapshot()
  }

  async activate(id: string): Promise<DouyuAccountsSnapshot> {
    this.check(id)
    if (this.busy.has(id)) throw new DouyuAccountError('account-busy')
    const old = this.activeAccountId
    if (old !== id) {
      this.save({ ...this.registry, activeAccountId: id })
      if (old) this.invalidate(old)
    }
    return this.snapshot()
  }

  private async credentialOperation(id: string, operation: (manager: AccountLogin) => Promise<unknown>): Promise<void> {
    this.check(id)
    if (this.busy.has(id)) throw new DouyuAccountError('account-busy')
    this.busy.add(id)
    this.invalidate(id)
    try { await operation(this.manager(id)) }
    catch (error) {
      if (error instanceof LoginError || error instanceof DouyuAccountError) throw error
      throw new LoginError('login-failed')
    } finally { this.busy.delete(id); this.invalidate(id); this.emit({ type: 'changed' }) }
  }

  async login(id: string): Promise<DouyuAccountsSnapshot> {
    const label = this.labelFor(id)
    await this.credentialOperation(id, manager => manager.login('douyu', undefined, label))
    return this.snapshot()
  }

  /** Match the verified UID before choosing a target; importing does not activate background tasks. */
  async importCookies(cookies: BrowserCookie[], identity: BrowserAccountIdentity, target: DouyuImportTarget = { kind: 'auto' }, signal?: AbortSignal): Promise<string> {
    this.check()
    if (!identity.uid || !/^[1-9][0-9]{0,19}$/.test(identity.uid)) throw new DouyuAccountError('invalid-arguments')
    let id: string | undefined
    let created = false
    if (target.kind === 'existing') { this.check(target.accountId); id = target.accountId }
    if (target.kind === 'auto' || target.kind === 'new') {
      for (const account of [...this.registry.accounts]) {
        if (this.busy.has(account.id)) continue
        const manager = this.manager(account.id)
        if (await manager.savedUserId?.('douyu') === identity.uid) { id = account.id; break }
      }
      if (!id && target.kind === 'auto' && this.registry.accounts.some(account => account.id === 'default') && !this.busy.has('default')) {
        const defaultManager = this.manager('default')
        const status = (await defaultManager.loginStatus()).douyu
        if (!status.loggedIn && !(await defaultManager.savedUserId?.('douyu'))) id = 'default'
      }
    }
    if (signal?.aborted) throw new LoginError('login-cancelled')
    if (!id) {
      const previous = new Set(this.registry.accounts.map(account => account.id))
      await this.add()
      id = this.registry.accounts.find(account => !previous.has(account.id))?.id
      if (!id) throw new DouyuAccountError('storage-failed')
      created = true
    }
    const selected = id
    try {
      await this.credentialOperation(selected, async manager => {
        if (!manager.importCookies) throw new DouyuAccountError('storage-failed')
        await manager.importCookies('douyu', cookies, identity, signal)
      })
      const shouldActivate = this.activeAccountId === null
        || (!this.busy.has(this.activeAccountId) && !(await this.activeLoginStatus()).loggedIn)
      if (shouldActivate) await this.activate(selected)
      return selected
    } catch (error) {
      if (created) {
        const manager = this.managers.get(selected)
        this.managers.delete(selected)
        await manager?.dispose()
        this.save({ ...this.registry, activeAccountId: this.activeAccountId === selected ? null : this.activeAccountId,
          accounts: this.registry.accounts.filter(account => account.id !== selected) })
      }
      throw error
    }
  }

  async loginYuba(id: string): Promise<DouyuAccountsSnapshot> {
    const label = this.labelFor(id)
    await this.credentialOperation(id, manager => manager.login('douyu', 'yuba', label))
    return this.snapshot()
  }

  async openRoom(id: string, room: string, page: 'room' | 'fish-act' = 'room'): Promise<DouyuAccountsSnapshot> {
    if (typeof room !== 'string' || !/^[1-9][0-9]{0,11}$/.test(room)) throw new DouyuAccountError('invalid-arguments')
    if (page !== 'room' && page !== 'fish-act') throw new DouyuAccountError('invalid-arguments')
    if (this.activeAccountId !== id) throw new DouyuAccountError('no-active-account')
    const label = this.labelFor(id)
    await this.credentialOperation(id, manager => manager.login('douyu', `${page}:${room}`, label))
    return this.snapshot()
  }

  async logout(id: string): Promise<DouyuAccountsSnapshot> {
    await this.credentialOperation(id, manager => manager.logout('douyu'))
    return this.snapshot()
  }

  async remove(id: string): Promise<DouyuAccountsSnapshot> {
    await this.credentialOperation(id, async manager => {
      await manager.logout('douyu')
      this.check(id)
      this.save({ ...this.registry, activeAccountId: this.activeAccountId === id ? null : this.activeAccountId,
        accounts: this.registry.accounts.filter(account => account.id !== id) }, { type: 'removed', accountId: id })
      const owned = this.managers.get(id)
      this.managers.delete(id)
      await owned?.dispose()
    })
    return this.snapshot()
  }

  async activeLoginStatus(): Promise<PlatformLoginStatus> {
    this.check()
    return this.activeAccountId ? (await this.manager(this.activeAccountId).loginStatus()).douyu : emptyLogin()
  }

  async loginActive(): Promise<import('./login').LoginResult> {
    const id = this.activeAccountId
    if (!id) throw new DouyuAccountError('no-active-account')
    await this.login(id)
    if (this.activeAccountId !== id) throw new DouyuAccountError('no-active-account')
    const { cookieCount, authKeysPresent } = await this.activeLoginStatus()
    return { cookieCount, authKeysPresent }
  }

  async logoutActive(): Promise<void> {
    if (this.activeAccountId) await this.logout(this.activeAccountId)
  }

  /** This capability is main-process-only and bound to the active account revision. */
  async cookieHeader(id: string, requestUrl?: string): Promise<string> {
    this.check(id)
    if (this.activeAccountId !== id || this.busy.has(id)) throw new DouyuAccountError('no-active-account')
    const revision = this.revisions.get(id) ?? 0
    const header = await this.manager(id).cookieHeader('douyu', requestUrl)
    if (this.disposed || this.activeAccountId !== id || this.busy.has(id) || (this.revisions.get(id) ?? 0) !== revision) throw new DouyuAccountError('no-active-account')
    return header
  }

  async activeCookieHeader(requestUrl?: string): Promise<string> {
    const id = this.activeAccountId
    if (!id || this.busy.has(id)) return ''
    return this.cookieHeader(id, requestUrl)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const account of this.registry.accounts) this.invalidate(account.id)
    this.listeners.clear()
    this.snapshotListeners.clear()
    await Promise.allSettled([...this.managers.values()].map(manager => manager.dispose()))
    this.managers.clear()
  }
}
