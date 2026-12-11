import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DomesticRouting, NetworkPolicy, ProxySummary } from '../server/networkPolicy'
import { StreamFailureError } from '../server/networkFailure'
import {
  applySourceRuleChanges,
  DEFAULT_MEDIA_NETWORK,
  isMaskedProxyUrl,
  isOptionalMediaOptionKey,
  maskProxyUrlCredentials,
  normalizeMediaNetwork,
  OPTIONAL_MEDIA_BOOLEAN_KEYS,
  OPTIONAL_MEDIA_PROXY_KEYS,
  PROXY_URL_KEYS,
  validMediaNetwork,
  validMediaProxyUrl,
  validMediaSourceRule,
  type MediaNetworkOptions,
  type MediaSourceRule,
  type MediaSourceRuleChanges,
} from '../server/mediaNetworkOptions'
import {
  verifyAndHardenExistingPrivateFile,
  verifyAndHardenExistingPrivateFileSync,
  verifyPrivateTargetForReplace,
  writePrivateFileAtomic,
} from './privateStorage'

export interface NetworkPreferenceState { domesticRouting: DomesticRouting; systemProxy: ProxySummary; media?: MediaNetworkOptions }
export interface NetworkPreferencePatch {
  domesticRouting?: DomesticRouting
  media?: Partial<Omit<MediaNetworkOptions, 'sourceRules'>>
  sourceRules?: MediaSourceRuleChanges
}
export interface NetworkPreferencesService {
  get(): Promise<NetworkPreferenceState>
  set(mode: DomesticRouting, media?: MediaNetworkOptions): Promise<NetworkPreferenceState>
  patch(changes: NetworkPreferencePatch): Promise<NetworkPreferenceState>
}
export interface NetworkPreferencesStorageGuard {
  verifyExistingSync: (file: string) => boolean
  verifyExisting: (file: string) => Promise<boolean>
  verifyReplaceTarget: (file: string) => Promise<void>
  writePrivateAtomic: (file: string, content: string) => Promise<void>
}
export interface NetworkPreferencesOptions {
  storageGuard?: Partial<NetworkPreferencesStorageGuard>
  /** Internal flag used by NetworkPreferences.open() to avoid sync I/O before async init. */
  deferLoad?: boolean
}

export class InvalidNetworkPreferencePatch extends Error {}
export function isDomesticRouting(value: unknown): value is DomesticRouting { return value === 'direct' || value === 'system' }

const PREFERENCES_FILE = 'network-preferences.json'
const MAX_PREFERENCES_BYTES = 2 * 1_048_576
const MAX_SOURCE_RULES_BYTES = 512 * 1024

const DEFAULT_STORAGE_GUARD: NetworkPreferencesStorageGuard = {
  verifyExistingSync: verifyAndHardenExistingPrivateFileSync,
  verifyExisting: verifyAndHardenExistingPrivateFile,
  verifyReplaceTarget: verifyPrivateTargetForReplace,
  writePrivateAtomic: writePrivateFileAtomic,
}

const STRICT_UNTRUSTED_MEDIA: Readonly<MediaNetworkOptions> = Object.freeze({
  ...DEFAULT_MEDIA_NETWORK,
  allowPrivate: false,
  verifyTls: true,
  verifyProxyTls: true,
})

function canonicalHttpOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = new URL(raw)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === raw) return parsed.origin
  } catch { /* Invalid origin. */ }
  return undefined
}

function recoverPersistedV2Media(rawMedia: Record<string, unknown>): { validCore: boolean; media: MediaNetworkOptions } {
  const core: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(rawMedia)) {
    if (!isOptionalMediaOptionKey(key)) core[key] = field
  }
  if (validMediaNetwork(core)) {
    const media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK, ...core }
    for (const key of OPTIONAL_MEDIA_PROXY_KEYS) {
      const proxy = rawMedia[key]
      if (typeof proxy === 'string' && proxy !== '' && validMediaProxyUrl(proxy)) {
        media[key] = proxy
      }
    }
    for (const key of OPTIONAL_MEDIA_BOOLEAN_KEYS) {
      if (rawMedia[key] === true) {
        media[key] = true
      }
    }
    return { validCore: true, media: normalizeMediaNetwork(media) }
  }

  // Corrupted core recovery: never silently relax enabled TLS/private protections or source-level TLS overrides.
  const conservative: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK }
  if (rawMedia.allowPrivate === false || (Object.hasOwn(rawMedia, 'allowPrivate') && typeof rawMedia.allowPrivate !== 'boolean')) {
    conservative.allowPrivate = false
  }
  if (rawMedia.verifyTls === true || (Object.hasOwn(rawMedia, 'verifyTls') && typeof rawMedia.verifyTls !== 'boolean')) {
    conservative.verifyTls = true
  }
  if (rawMedia.verifyProxyTls === true || (Object.hasOwn(rawMedia, 'verifyProxyTls') && typeof rawMedia.verifyProxyTls !== 'boolean')) {
    conservative.verifyProxyTls = true
  }

  const retainedRules: MediaSourceRule[] = []
  const seenOrigins = new Set<string>()
  const perOriginFloor = new Map<string, { verifyTls: boolean; verifyProxyTls: boolean }>()
  const globalRuleFloor = { verifyTls: false, verifyProxyTls: false }
  const raiseOriginFloor = (origin: string, verifyTls: boolean, verifyProxyTls: boolean) => {
    const existing = perOriginFloor.get(origin) ?? { verifyTls: false, verifyProxyTls: false }
    if (verifyTls) existing.verifyTls = true
    if (verifyProxyTls) existing.verifyProxyTls = true
    perOriginFloor.set(origin, existing)
  }

  if (Object.hasOwn(rawMedia, 'sourceRules') && rawMedia.sourceRules !== undefined) {
    if (!Array.isArray(rawMedia.sourceRules)) {
      globalRuleFloor.verifyTls = true
      globalRuleFloor.verifyProxyTls = true
    } else {
      for (const entry of rawMedia.sourceRules) {
        const isObj = Boolean(entry && typeof entry === 'object' && !Array.isArray(entry))
        const obj = isObj ? entry as Record<string, unknown> : undefined
        const needsTls = !(obj && obj.verifyTls === false)
        const needsProxyTls = !(obj && obj.verifyProxyTls === false)
        if (validMediaSourceRule(entry)) {
          if (!seenOrigins.has(entry.origin) && JSON.stringify([...retainedRules, entry]).length <= MAX_SOURCE_RULES_BYTES) {
            seenOrigins.add(entry.origin)
            retainedRules.push(structuredClone(entry))
          } else {
            raiseOriginFloor(entry.origin, entry.verifyTls, entry.verifyProxyTls)
          }
        } else {
          const origin = canonicalHttpOrigin(obj?.origin)
          if (origin) {
            raiseOriginFloor(origin, needsTls, needsProxyTls)
          } else {
            if (needsTls) globalRuleFloor.verifyTls = true
            if (needsProxyTls) globalRuleFloor.verifyProxyTls = true
          }
        }
      }
    }
  }

  if (globalRuleFloor.verifyTls) conservative.verifyTls = true
  if (globalRuleFloor.verifyProxyTls) conservative.verifyProxyTls = true
  for (const rule of retainedRules) {
    const floor = perOriginFloor.get(rule.origin)
    if (globalRuleFloor.verifyTls || floor?.verifyTls) rule.verifyTls = true
    if (globalRuleFloor.verifyProxyTls || floor?.verifyProxyTls) rule.verifyProxyTls = true
  }
  for (const [origin, floor] of perOriginFloor) {
    if (!seenOrigins.has(origin)) {
      if (floor.verifyTls) conservative.verifyTls = true
      if (floor.verifyProxyTls) conservative.verifyProxyTls = true
    }
  }
  conservative.sourceRules = retainedRules
  return { validCore: false, media: conservative }
}

function readVerifiedPreferenceJson(file: string): unknown {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const metadata = fstatSync(fd)
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > MAX_PREFERENCES_BYTES) return null
    const buffer = Buffer.alloc(MAX_PREFERENCES_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (!count) break
      length += count
    }
    const bytes = buffer.subarray(0, length)
    return bytes.length <= MAX_PREFERENCES_BYTES ? JSON.parse(bytes.toString('utf8')) : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function maskMediaForRenderer(media: MediaNetworkOptions): MediaNetworkOptions {
  const masked = structuredClone(media)
  masked.proxyUrl = maskProxyUrlCredentials(masked.proxyUrl)
  if (masked.youtubeProxyUrl) masked.youtubeProxyUrl = maskProxyUrlCredentials(masked.youtubeProxyUrl)
  if (masked.twitchProxyUrl) masked.twitchProxyUrl = maskProxyUrlCredentials(masked.twitchProxyUrl)
  return masked
}

export class NetworkPreferences implements NetworkPreferencesService {
  onChanged?: () => void
  private mode: DomesticRouting = 'direct'
  private media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK }
  private writes: Promise<unknown> = Promise.resolve()
  private policy?: NetworkPolicy
  private untrustedError?: StreamFailureError
  private readonly storageGuard: NetworkPreferencesStorageGuard

  static async open(directory: string, options: Omit<NetworkPreferencesOptions, 'deferLoad'> = {}): Promise<NetworkPreferences> {
    const instance = new NetworkPreferences(directory, { ...options, deferLoad: true })
    await instance.loadAsync()
    return instance
  }

  constructor(private readonly directory: string, options: NetworkPreferencesOptions = {}) {
    this.storageGuard = { ...DEFAULT_STORAGE_GUARD, ...options.storageGuard }
    if (!options.deferLoad) this.loadSync()
  }

  get storageError(): StreamFailureError | undefined { return this.untrustedError }

  private markUntrusted(cause?: unknown): void {
    const error = new StreamFailureError({
      stage: 'proxy',
      code: 'network-storage-untrusted',
      message: '网络配置文件权限或所有者校验失败，已阻止使用不安全配置',
    })
    if (cause !== undefined) error.cause = cause
    this.untrustedError = error
    this.mode = 'direct'
    this.media = structuredClone(STRICT_UNTRUSTED_MEDIA)
  }

  private loadSync(): void {
    const file = join(this.directory, PREFERENCES_FILE)
    let exists: boolean
    try {
      exists = this.storageGuard.verifyExistingSync(file)
    } catch (error) {
      this.markUntrusted(error)
      return
    }
    if (!exists) return
    this.applyPersisted(readVerifiedPreferenceJson(file))
  }

  private async loadAsync(): Promise<void> {
    const file = join(this.directory, PREFERENCES_FILE)
    let exists: boolean
    try {
      exists = await this.storageGuard.verifyExisting(file)
    } catch (error) {
      this.markUntrusted(error)
      return
    }
    if (!exists) return
    this.applyPersisted(readVerifiedPreferenceJson(file))
  }

  private applyPersisted(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const record = value as Record<string, unknown>
    if (record.version === 1 && Object.keys(record).length === 2 && isDomesticRouting(record.domesticRouting)) {
      this.mode = record.domesticRouting
      return
    }
    if (record.version === 2 && Object.keys(record).length === 3 && isDomesticRouting(record.domesticRouting)
      && record.media && typeof record.media === 'object' && !Array.isArray(record.media)) {
      const recovered = recoverPersistedV2Media(record.media as Record<string, unknown>)
      if (recovered.validCore) this.mode = record.domesticRouting
      this.media = recovered.media
    }
  }

  domesticRouting = (): DomesticRouting => {
    if (this.untrustedError) throw this.untrustedError
    return this.mode
  }
  mediaOptions = (): Readonly<MediaNetworkOptions> => {
    if (this.untrustedError) throw this.untrustedError
    return structuredClone(this.media)
  }
  extraStreamLimit = (): number => this.untrustedError ? 0 : (this.media.maxExtraStreams ?? 0)
  attach(policy: NetworkPolicy): void { this.policy = policy }

  async get(): Promise<NetworkPreferenceState> {
    if (this.untrustedError) throw this.untrustedError
    const systemProxy = await this.policy?.summary().catch(() => ({ type: 'PAC' as const, fallbackReason: 'proxy-resolution-failed' })) ?? { type: 'direct' as const }
    return { domesticRouting: this.mode, media: maskMediaForRenderer(this.media), systemProxy }
  }

  set(mode: DomesticRouting, media?: MediaNetworkOptions): Promise<NetworkPreferenceState> {
    if (this.untrustedError) return Promise.reject(this.untrustedError)
    if (!isDomesticRouting(mode)) return Promise.reject(new Error('Invalid domestic routing'))
    if (media !== undefined && !validMediaNetwork(media, { allowMaskedProxy: true })) return Promise.reject(new Error('Invalid media network options'))
    const requestedMedia = media === undefined ? undefined : structuredClone({ ...DEFAULT_MEDIA_NETWORK, ...media })
    return this.write(() => ({ mode, media: requestedMedia ?? this.media }))
  }

  patch(changes: NetworkPreferencePatch): Promise<NetworkPreferenceState> {
    if (this.untrustedError) return Promise.reject(this.untrustedError)
    const requested = structuredClone(changes)
    return this.write(() => {
      const mode = requested.domesticRouting ?? this.mode
      const media = { ...this.media, ...requested.media }
      if (requested.sourceRules) media.sourceRules = applySourceRuleChanges(media.sourceRules ?? [], requested.sourceRules)
      return { mode, media }
    })
  }

  private write(next: () => { mode: DomesticRouting; media: MediaNetworkOptions }): Promise<NetworkPreferenceState> {
    const work = this.writes.then(async () => {
      if (this.untrustedError) throw this.untrustedError
      const { mode, media: nextMedia } = next()
      const candidate: MediaNetworkOptions = { ...nextMedia }
      for (const key of PROXY_URL_KEYS) {
        const submitted = candidate[key]
        if (typeof submitted !== 'string' || !submitted || !isMaskedProxyUrl(submitted)) continue
        const saved = this.media[key]
        if (!saved || submitted !== maskProxyUrlCredentials(saved)) {
          throw new InvalidNetworkPreferencePatch('代理地址已变更，请重新输入完整代理地址')
        }
        candidate[key] = saved
      }
      const normalized = normalizeMediaNetwork(candidate)
      if (!isDomesticRouting(mode) || !validMediaNetwork(normalized)) {
        throw new InvalidNetworkPreferencePatch('Invalid network preferences')
      }
      await mkdir(this.directory, { recursive: true })
      const finalPath = join(this.directory, PREFERENCES_FILE)
      await this.storageGuard.verifyReplaceTarget(finalPath)
      const temporary = join(this.directory, `.network-preferences-${randomUUID()}.tmp`)
      await this.storageGuard.writePrivateAtomic(temporary, JSON.stringify({ version: 2, domesticRouting: mode, media: normalized }) + '\n')
      try {
        await rename(temporary, finalPath)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
      this.mode = mode
      this.media = structuredClone(normalized)
      this.policy?.invalidate()
      try { this.onChanged?.() } catch { /* Observers cannot invalidate a saved preference. */ }
      return this.get()
    })
    this.writes = work.catch(() => {})
    return work
  }
}
