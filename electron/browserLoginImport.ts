import { randomUUID } from 'node:crypto'
import { cookieDomainAllowed, detectYoutubeBoundSession, douyinBrowserCookieFingerprint, douyinBrowserSigningServerProofs,
  hasAuthenticationCookies, type BrowserCookie, type CookieScopeProvenance, type LoginPlatform } from './cookies'
import type { BrowserCookieReadFunction } from './browserCookieReader'
import { eraseBrowserWebStorage } from './browserWebStorage'
import { browserCloser, type BrowserCloseFunction } from './browserCloser'
import { discoverBrowserProfiles, publicBrowserProfile, type DiscoveredBrowserProfile } from './browserProfiles'
import { BrowserImportError, importAbort } from './browserImportError'
import type { BrowserIdentityVerifier, ImportedIdentity } from './browserImportIdentity'
import { eraseDouyinSigningSnapshot, matchDouyinSigningStorage } from './douyinSigningCapture'
import { douyinBrowserUserAgent } from '../server/douyin/httpContext'
import type { DouyinSigningSnapshot } from '../server/douyin/signingMaterial'
import { IMPORT_PLATFORMS, IMPORT_PLATFORM_NAMES, type BrowserImportCloseResult, type BrowserImportPreview,
  type BrowserImportOutcome, type BrowserImportSources, type DouyuImportTarget, type ImportBrowser,
  type ManualCookieImportPreview } from './browserImportContracts'
import { parseManualCookies } from './manualCookieParser'

interface Candidate {
  id: string
  platform: LoginPlatform
  cookies: BrowserCookie[]
  identity: ImportedIdentity
  cookieScope: CookieScopeProvenance
  douyinSigning?: DouyinSigningSnapshot | null
  youtubeBoundSession?: boolean
}
interface Preview {
  id: string
  kind: 'browser' | 'manual'
  expiresAt: number
  candidates: Candidate[]
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
}
export interface BrowserImportWriteOptions {
  douyinSigning?: DouyinSigningSnapshot | null
  cookieScope?: CookieScopeProvenance
  youtubeKeepalive?: boolean
}
export interface BrowserLoginImportOptions {
  supported?: boolean
  /** Packaged offline fail-closed guard: rejects scan & manual preview before touching real readers or network. */
  offlineDisabled?: boolean
  discover?: () => Promise<DiscoveredBrowserProfile[]>
  detectDefaultBrowser?: () => Promise<ImportBrowser | undefined>
  closeBrowser?: BrowserCloseFunction
  read: BrowserCookieReadFunction
  verify: BrowserIdentityVerifier
  write: (platform: LoginPlatform, cookies: BrowserCookie[], identity: ImportedIdentity,
    target: DouyuImportTarget | undefined, signal: AbortSignal,
    options?: BrowserImportWriteOptions) => Promise<Pick<BrowserImportOutcome, 'accountId' | 'signingReady'>>
  userAgent?: string
  now?: () => number
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{32,36}$/.test(value)
const invalid = () => new BrowserImportError('browser-import-invalid-request')
function exact(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && required.every(field => Object.hasOwn(value, field)) && Object.keys(value).every(field => [...required, ...optional].includes(field))
}
function target(value: unknown): DouyuImportTarget | undefined {
  if (value === undefined) return undefined
  if (!exact(value, ['kind'], ['accountId'])) throw invalid()
  if ((value.kind === 'auto' || value.kind === 'new') && !Object.hasOwn(value, 'accountId')) return { kind: value.kind }
  if (value.kind === 'existing' && typeof value.accountId === 'string' && (value.accountId === 'default' || validId(value.accountId))) {
    return { kind: 'existing', accountId: value.accountId }
  }
  throw invalid()
}
function erase(candidates: Candidate[]): void {
  for (const candidate of candidates) {
    for (const cookie of candidate.cookies) cookie.value = ''
    eraseDouyinSigningSnapshot(candidate.douyinSigning)
  }
}

/** Preview secrets are bounded, short-lived, and owned solely by the trusted main window. */
export class BrowserLoginImport {
  private operation: { id: string; controller: AbortController } | null = null
  private preview: Preview | null = null
  private disposed = false
  constructor(private readonly options: BrowserLoginImportOptions) {}
  private now(): number { return (this.options.now ?? Date.now)() }
  private ensureNotDisposed(): void {
    if (this.disposed) throw new BrowserImportError('browser-import-cancelled')
  }
  private available(): void {
    this.ensureNotDisposed()
    if (!(this.options.supported ?? process.platform === 'win32')) throw new BrowserImportError('browser-import-unsupported')
  }
  private async profiles(): Promise<DiscoveredBrowserProfile[]> { return (this.options.discover ?? discoverBrowserProfiles)() }
  async sources(): Promise<BrowserImportSources> {
    this.ensureNotDisposed()
    if (this.options.offlineDisabled) return { supported: false, profiles: [] }
    const supported = this.options.supported ?? process.platform === 'win32'
    if (!supported) return { supported: false, profiles: [] }
    const [profiles, defaultBrowser] = await Promise.all([
      this.profiles(),
      this.options.detectDefaultBrowser ? this.options.detectDefaultBrowser().catch(() => undefined) : Promise.resolve(undefined),
    ])
    return {
      supported: true,
      profiles: profiles.map(publicBrowserProfile),
      ...(defaultBrowser ? { defaultBrowser } : {}),
    }
  }
  async scan(value: unknown): Promise<BrowserImportPreview> {
    this.available()
    if (this.options.offlineDisabled) throw new BrowserImportError('browser-import-verification-failed')
    if (!exact(value, ['requestId', 'profileId', 'platforms']) || !validId(value.requestId) || !validId(value.profileId)
      || !Array.isArray(value.platforms) || !value.platforms.length || value.platforms.length > IMPORT_PLATFORMS.length
      || value.platforms.some(platform => !IMPORT_PLATFORMS.includes(platform))
      || new Set(value.platforms).size !== value.platforms.length) throw invalid()
    if (this.operation) throw new BrowserImportError('browser-import-busy')
    if (this.preview) this.cancel(this.preview.id)
    const controller = new AbortController()
    const operation = { id: value.requestId, controller }
    this.operation = operation
    let read: Awaited<ReturnType<BrowserCookieReadFunction>> | undefined
    const candidates: Candidate[] = []
    try {
      const profile = (await this.profiles()).find(profile => profile.id === value.profileId)
      importAbort(controller.signal)
      if (!profile) throw new BrowserImportError('browser-import-profile-missing')
      const platforms = value.platforms as LoginPlatform[]
      read = await this.options.read(profile, platforms, controller.signal)
      importAbort(controller.signal)
      const accounts = await Promise.all(platforms.map(async platform => {
        const id = randomUUID()
        const cookies = read!.cookies.filter(cookie => cookieDomainAllowed(cookie.domain, platform)).map(cookie => ({ ...cookie }))
        const unavailable = (message: string) => ({ id, platform, state: 'unavailable' as const, cookieCount: cookies.length, message })
        if (!hasAuthenticationCookies(cookies, platform)) {
          for (const cookie of cookies) cookie.value = ''
          if (read!.decryptionFailedPlatforms?.includes(platform)) return unavailable('平台凭据无法解密，请检查 Windows 授权或使用官方登录')
          return { id, platform, state: 'signed-out' as const, cookieCount: cookies.length, message: '请先在此浏览器用户中登录平台' }
        }
        try {
          const identity = await this.options.verify(platform, cookies, controller.signal)
          importAbort(controller.signal)
          if (!identity) {
            for (const cookie of cookies) cookie.value = ''
            return { id, platform, state: 'signed-out' as const, cookieCount: cookies.length, message: '登录已失效，请先在浏览器重新登录' }
          }
          let douyinSigning: DouyinSigningSnapshot | null = null
          if (platform === 'douyin' && identity.uid && read!.douyinStorage?.length) {
            try {
              const nowSeconds = this.now() / 1000
              douyinSigning = matchDouyinSigningStorage(read!.douyinStorage, {
                accountUid: identity.uid,
                cookieFingerprint: douyinBrowserCookieFingerprint(cookies, nowSeconds),
                userAgent: douyinBrowserUserAgent(this.options.userAgent),
              }, douyinBrowserSigningServerProofs(cookies, nowSeconds))
            } catch { douyinSigning = null }
          }
          const youtubeBoundSession = platform === 'youtube' && detectYoutubeBoundSession(cookies, this.now() / 1000)
          candidates.push({
            id,
            platform,
            cookies,
            identity,
            cookieScope: 'verified',
            ...(douyinSigning ? { douyinSigning } : {}),
            ...(youtubeBoundSession ? { youtubeBoundSession: true } : {}),
          })
          return { id, platform, state: 'ready' as const, cookieCount: cookies.length,
            username: identity.username, ...(identity.avatar ? { avatar: identity.avatar } : {}),
            ...(youtubeBoundSession ? { youtubeBoundSession: true } : {}) }
        } catch (error) {
          for (const cookie of cookies) cookie.value = ''
          importAbort(controller.signal)
          return unavailable(error instanceof BrowserImportError ? error.message : '暂时无法确认平台登录状态，请重试')
        }
      }))
      importAbort(controller.signal)
      const result = { id: operation.id, profile: publicBrowserProfile(profile), expiresAt: this.now() + 5 * 60 * 1000, accounts }
      const timer = setTimeout(() => this.cancel(result.id), 5 * 60 * 1000)
      timer.unref?.()
      this.preview = { id: result.id, kind: 'browser', expiresAt: result.expiresAt, candidates, controller, timer }
      return structuredClone(result)
    } catch (error) { erase(candidates); throw error }
    finally {
      if (read) {
        for (const cookie of read.cookies) cookie.value = ''
        eraseBrowserWebStorage(read.douyinStorage)
      }
      if (this.operation === operation) this.operation = null
    }
  }
  async previewManual(value: unknown): Promise<ManualCookieImportPreview> {
    this.ensureNotDisposed()
    if (this.options.offlineDisabled) throw new BrowserImportError('browser-import-verification-failed')
    if (!exact(value, ['requestId', 'platform', 'rawText']) || !validId(value.requestId)
      || typeof value.platform !== 'string' || !IMPORT_PLATFORMS.includes(value.platform as LoginPlatform)
      || typeof value.rawText !== 'string') throw invalid()
    if (this.operation) throw new BrowserImportError('browser-import-busy')
    if (this.preview) this.cancel(this.preview.id)
    const platform = value.platform as LoginPlatform
    const controller = new AbortController()
    const operation = { id: value.requestId, controller }
    this.operation = operation
    let cookies: BrowserCookie[] = []
    let committed = false
    try {
      const parsed = parseManualCookies(value.rawText, platform, this.now() / 1000)
      cookies = parsed.cookies
      importAbort(controller.signal)
      const identity = await this.options.verify(platform, cookies, controller.signal)
      importAbort(controller.signal)
      if (!identity) throw new BrowserImportError('manual-cookie-expired')
      const candidateId = randomUUID()
      const youtubeBoundSession = platform === 'youtube' && detectYoutubeBoundSession(cookies, this.now() / 1000)
      const candidate: Candidate = {
        id: candidateId,
        platform,
        cookies,
        identity,
        cookieScope: parsed.cookieScope,
        ...(youtubeBoundSession ? { youtubeBoundSession: true } : {}),
      }
      const expiresAt = this.now() + 5 * 60 * 1000
      const result: ManualCookieImportPreview = {
        id: operation.id,
        platform,
        format: parsed.format,
        expiresAt,
        account: {
          id: candidateId,
          platform,
          state: 'ready',
          cookieCount: cookies.length,
          username: identity.username,
          ...(identity.avatar ? { avatar: identity.avatar } : {}),
          ...(youtubeBoundSession ? { youtubeBoundSession: true } : {}),
        },
        skippedCount: parsed.skipped,
      }
      const timer = setTimeout(() => this.cancel(result.id), 5 * 60 * 1000)
      timer.unref?.()
      this.preview = { id: result.id, kind: 'manual', expiresAt, candidates: [candidate], controller, timer }
      committed = true
      return structuredClone(result)
    } catch (error) {
      if (!committed) for (const cookie of cookies) cookie.value = ''
      importAbort(controller.signal)
      if (error instanceof BrowserImportError) throw error
      throw new BrowserImportError('browser-import-verification-failed')
    } finally {
      if (this.operation === operation) this.operation = null
    }
  }
  async apply(value: unknown): Promise<{ outcomes: BrowserImportOutcome[] }> {
    this.ensureNotDisposed()
    if (!exact(value, ['previewId', 'accountIds'], ['douyuTarget', 'youtubeKeepalive']) || !validId(value.previewId)
      || !Array.isArray(value.accountIds) || !value.accountIds.length || value.accountIds.length > IMPORT_PLATFORMS.length
      || value.accountIds.some(id => !validId(id)) || new Set(value.accountIds).size !== value.accountIds.length
      || (value.youtubeKeepalive !== undefined && typeof value.youtubeKeepalive !== 'boolean')) throw invalid()
    const douyuTarget = target(value.douyuTarget)
    const requestedYoutubeKeepalive = value.youtubeKeepalive === true
    if (this.operation) throw new BrowserImportError('browser-import-busy')
    const preview = this.preview
    if (!preview || preview.id !== value.previewId || preview.expiresAt <= this.now()) {
      if (preview?.id === value.previewId) this.cancel(preview.id)
      throw new BrowserImportError('browser-import-preview-expired')
    }
    if (requestedYoutubeKeepalive && preview.kind !== 'manual') throw invalid()
    if (preview.kind === 'browser') this.available()
    const candidates = value.accountIds.map(id => preview.candidates.find(candidate => candidate.id === id))
    if (candidates.some(candidate => !candidate)) throw invalid()
    if (requestedYoutubeKeepalive && candidates.some(candidate => (
      candidate!.platform !== 'youtube'
      || candidate!.youtubeBoundSession
      || detectYoutubeBoundSession(candidate!.cookies, this.now() / 1000)
    ))) {
      throw invalid()
    }
    clearTimeout(preview.timer)
    const operation = { id: preview.id, controller: preview.controller }
    this.operation = operation
    const outcomes: BrowserImportOutcome[] = []
    try {
      for (const candidate of candidates as Candidate[]) {
        try {
          importAbort(operation.controller.signal)
          const identity = await this.options.verify(candidate.platform, candidate.cookies, operation.controller.signal)
          importAbort(operation.controller.signal)
          if (!identity || identity.uid !== candidate.identity.uid
            || identity.uid === undefined && identity.username !== candidate.identity.username) {
            throw new BrowserImportError(
              !identity && preview.kind === 'manual' ? 'manual-cookie-expired' : 'browser-import-verification-failed',
            )
          }
          const enableYoutubeKeepalive = preview.kind === 'manual' && candidate.platform === 'youtube' && requestedYoutubeKeepalive
          if (enableYoutubeKeepalive && (candidate.youtubeBoundSession || detectYoutubeBoundSession(candidate.cookies, this.now() / 1000))) {
            throw invalid()
          }
          const writeOptions: BrowserImportWriteOptions = {
            ...(candidate.douyinSigning ? { douyinSigning: candidate.douyinSigning } : {}),
            cookieScope: candidate.cookieScope,
            ...(enableYoutubeKeepalive ? { youtubeKeepalive: true } : {}),
          }
          const saved = await this.options.write(candidate.platform, candidate.cookies, identity, douyuTarget, operation.controller.signal, writeOptions)
          const douyinMessage = preview.kind === 'manual'
            ? '已导入账号。仅导入 Cookie 无法补全弹幕发送所需的设备签名授权，需通过应用内登录补全'
            : '已导入账号，但暂时不能发送弹幕，请重新登录'
          const huyaScopeMessage = '已导入虎牙账号。当前导入方式缺少 Cookie 域名作用域信息，暂不支持虎牙弹幕发送；如需发弹幕请使用应用内登录、浏览器数据库导入或 Netscape/含完整作用域的 JSON 导入'
          outcomes.push({ platform: candidate.platform, imported: true, username: identity.username, ...saved,
            message: candidate.platform === 'douyin' && saved.signingReady === false
              ? douyinMessage
              : candidate.platform === 'huya' && candidate.cookieScope === 'unverified'
                ? huyaScopeMessage
                : enableYoutubeKeepalive
                  ? '已导入账号（已开启后台自动续期，请勿在原无痕或独立窗口外继续使用该会话）'
                  : '已导入账号' })
        } catch (error) {
          outcomes.push({ platform: candidate.platform, imported: false, username: candidate.identity.username,
            message: operation.controller.signal.aborted ? '已取消，未导入'
              : error instanceof BrowserImportError ? error.message : `${IMPORT_PLATFORM_NAMES[candidate.platform]}账号保存失败，原有账号已保留` })
        }
      }
      return { outcomes }
    } finally {
      erase(preview.candidates)
      if (this.preview === preview) this.preview = null
      if (this.operation === operation) this.operation = null
    }
  }
  async closeBrowser(value: unknown): Promise<BrowserImportCloseResult> {
    this.available()
    if (!exact(value, ['requestId', 'profileId']) || !validId(value.requestId) || !validId(value.profileId)) throw invalid()
    if (this.operation) throw new BrowserImportError('browser-import-busy')
    const controller = new AbortController()
    const operation = { id: value.requestId, controller }
    this.operation = operation
    try {
      const profile = (await this.profiles()).find(entry => entry.id === value.profileId)
      importAbort(controller.signal)
      if (!profile) throw new BrowserImportError('browser-import-profile-missing')
      const close = this.options.closeBrowser ?? browserCloser()
      const result = await close(profile, controller.signal)
      importAbort(controller.signal)
      return { status: result.status, browserName: profile.browserName }
    } finally {
      if (this.operation === operation) this.operation = null
    }
  }
  cancel(id: unknown): { cancelled: boolean } {
    if (!validId(id)) throw invalid()
    let cancelled = false
    if (this.operation?.id === id) { this.operation.controller.abort(); cancelled = true }
    if (this.preview?.id === id) {
      this.preview.controller.abort()
      clearTimeout(this.preview.timer)
      if (!this.operation || this.operation.id !== id) erase(this.preview.candidates)
      this.preview = null
      cancelled = true
    }
    return { cancelled }
  }
  hasActiveSession(): boolean {
    if (this.preview && this.preview.expiresAt <= this.now()) {
      this.cancel(this.preview.id)
    }
    return this.operation !== null || this.preview !== null
  }
  release(): void {
    if (this.operation) this.cancel(this.operation.id)
    if (this.preview) this.cancel(this.preview.id)
  }
  dispose(): void { this.disposed = true; this.release() }
}
