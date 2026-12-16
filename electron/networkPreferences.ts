import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DomesticRouting, NetworkPolicy, ProxySummary } from '../server/networkPolicy'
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
  proxyUrlHasCredentials,
  validMediaNetwork,
  validMediaProxyUrl,
  validMediaSourceRule,
  type MediaNetworkOptions,
  type MediaSourceRule,
  type MediaSourceRuleChanges,
  type ProxyUrlKey,
  type UnavailableMediaCredentials,
} from '../server/mediaNetworkOptions'
import { assertRegularPath, containedPath, sleepSync } from './privateStorage'

export interface NetworkCredentialsUnavailableState {
  all: boolean
  proxyKeys: ProxyUrlKey[]
  headerOrigins: string[]
  corrupt?: boolean
}
export interface NetworkPreferenceState {
  domesticRouting: DomesticRouting
  systemProxy: ProxySummary
  media?: MediaNetworkOptions
  credentialsUnavailable?: NetworkCredentialsUnavailableState
}
export interface NetworkPreferencePatch {
  domesticRouting?: DomesticRouting
  media?: Partial<Omit<MediaNetworkOptions, 'sourceRules'>>
  sourceRules?: MediaSourceRuleChanges
  resetUnavailableCredentials?: boolean
}
export interface NetworkPreferencesService {
  get(): Promise<NetworkPreferenceState>
  set(mode: DomesticRouting, media?: MediaNetworkOptions): Promise<NetworkPreferenceState>
  patch(changes: NetworkPreferencePatch): Promise<NetworkPreferenceState>
}
export interface NetworkCredentialProtection {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
  getSelectedStorageBackend?(): string
}
export type NetworkStorageStage = 'directory' | 'read' | 'parse' | 'decrypt' | 'encrypt' | 'migrate' | 'write'
export interface NetworkStorageIssue {
  stage: NetworkStorageStage
  reason: string
  code?: string
  errno?: number
}
export interface NetworkPreferencesOptions {
  protection?: NetworkCredentialProtection
  onStorageIssue?: (issue: NetworkStorageIssue) => void
  /** Internal flag used by NetworkPreferences.open() to avoid sync I/O before async init. */
  deferLoad?: boolean
}

export class InvalidNetworkPreferencePatch extends Error {}
export function isDomesticRouting(value: unknown): value is DomesticRouting { return value === 'direct' || value === 'system' }

const PREFERENCES_FILE = 'network-preferences.json'
const MAX_PREFERENCES_BYTES = 4 * 1_048_576
const MAX_PROTECTED_SECRETS_PLAINTEXT_BYTES = 2 * 1_048_576
const MAX_SOURCE_RULES_BYTES = 512 * 1024
const PROTECTED_SECRETS_SCHEMA_VERSION = 1
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const PROXY_KEY_SET: ReadonlySet<string> = new Set(PROXY_URL_KEYS)
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const READ_RETRY_DELAYS_MS = [25, 50, 100] as const
const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const
const PROBE_PROXY_PLACEHOLDER = 'http://127.0.0.1:1'

const STRICT_RECOVERY_MEDIA: Readonly<MediaNetworkOptions> = Object.freeze({
  ...DEFAULT_MEDIA_NETWORK,
  allowPrivate: false,
  verifyTls: true,
  verifyProxyTls: true,
  twitchDirectSegments: false,
  youtubePreferLowBitrate: false,
})

const EMPTY_UNAVAILABLE_CREDENTIALS: Readonly<UnavailableMediaCredentials> = Object.freeze({
  all: false,
  proxyKeys: Object.freeze([]),
  headerOrigins: Object.freeze([]),
})

interface PersistedProtectedSecrets {
  schemaVersion: 1
  ciphertext: string
  proxyKeys: ProxyUrlKey[]
  headerOrigins: string[]
}

interface UnresolvedSecretsState {
  envelope: PersistedProtectedSecrets | null
  corruptEnvelope: boolean
  all: boolean
  proxyKeys: Set<ProxyUrlKey>
  headerOrigins: Set<string>
}

interface FileIdentity {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeMs: bigint
}

interface MigrationCandidate {
  identity: FileIdentity
  mode: DomesticRouting
  media: MediaNetworkOptions
}

type PreferenceFileReadResult =
  | { kind: 'missing' }
  | { kind: 'unsafe'; issue: NetworkStorageIssue }
  | { kind: 'read-error'; issue: NetworkStorageIssue }
  | { kind: 'parse-error'; issue: NetworkStorageIssue }
  | { kind: 'ok'; value: unknown; identity: FileIdentity }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function hasDangerousOwnKey(value: Record<string, unknown>): boolean {
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) return true
  }
  return false
}

function errnoMetadata(error: unknown): { code?: string; errno?: number } {
  if (!error || typeof error !== 'object') return {}
  const candidate = error as NodeJS.ErrnoException
  const code = typeof candidate.code === 'string' && /^[A-Za-z0-9._:-]{1,40}$/.test(candidate.code) ? candidate.code : undefined
  const errno = typeof candidate.errno === 'number' && Number.isSafeInteger(candidate.errno) ? candidate.errno : undefined
  return { ...(code ? { code } : {}), ...(errno !== undefined ? { errno } : {}) }
}

function protectionUsable(protection: NetworkCredentialProtection | undefined): protection is NetworkCredentialProtection {
  if (!protection) return false
  try {
    if (!protection.isEncryptionAvailable()) return false
    const hasBackendQuery = typeof protection.getSelectedStorageBackend === 'function'
    const backend = hasBackendQuery ? protection.getSelectedStorageBackend!() : undefined
    if (backend === 'basic_text') return false
    if (process.platform === 'linux' && hasBackendQuery && (!backend || backend === 'unknown')) return false
    return true
  } catch {
    return false
  }
}

function canonicalHttpOrigin(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = new URL(raw)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === raw) return parsed.origin
  } catch { /* Invalid origin. */ }
  return undefined
}

function hasSensitiveFields(media: Readonly<MediaNetworkOptions>): boolean {
  for (const key of PROXY_URL_KEYS) {
    const value = media[key]
    if (typeof value === 'string' && value !== '' && proxyUrlHasCredentials(value)) return true
  }
  return (media.sourceRules ?? []).some(rule => Object.keys(rule.headers).length > 0)
}

function rawMediaHasPlaintextSecrets(rawMedia: Record<string, unknown>): boolean {
  for (const key of PROXY_URL_KEYS) {
    const value = rawMedia[key]
    if (typeof value === 'string' && value !== '' && proxyUrlHasCredentials(value)) return true
  }
  if (Array.isArray(rawMedia.sourceRules)) {
    for (const entry of rawMedia.sourceRules) {
      if (isPlainObject(entry) && isPlainObject(entry.headers) && Object.keys(entry.headers).length > 0) return true
    }
  }
  return false
}

function extractSensitiveFields(media: Readonly<MediaNetworkOptions>): {
  publicMedia: MediaNetworkOptions
  proxyUrls: Record<string, string>
  sourceRuleHeaders: Record<string, Record<string, string>>
  proxyKeys: ProxyUrlKey[]
  headerOrigins: string[]
} {
  const publicMedia = structuredClone(normalizeMediaNetwork(media))
  const proxyUrls: Record<string, string> = Object.create(null)
  const sourceRuleHeaders: Record<string, Record<string, string>> = Object.create(null)

  for (const key of PROXY_URL_KEYS) {
    const value = publicMedia[key]
    if (typeof value === 'string' && value !== '' && proxyUrlHasCredentials(value)) {
      proxyUrls[key] = value
      if (key === 'proxyUrl') publicMedia.proxyUrl = ''
      else delete publicMedia[key]
    }
  }

  for (const rule of publicMedia.sourceRules ?? []) {
    const entries = Object.entries(rule.headers)
    if (entries.length > 0) {
      const headersCopy: Record<string, string> = Object.create(null)
      for (const [name, headerValue] of entries) headersCopy[name] = headerValue
      sourceRuleHeaders[rule.origin] = headersCopy
      rule.headers = {}
    }
  }

  const proxyKeys = (Object.keys(proxyUrls) as ProxyUrlKey[]).sort()
  const headerOrigins = Object.keys(sourceRuleHeaders).sort()
  return { publicMedia, proxyUrls, sourceRuleHeaders, proxyKeys, headerOrigins }
}

function parseProtectedSecretsEnvelope(raw: unknown): PersistedProtectedSecrets | null {
  if (!isPlainObject(raw) || hasDangerousOwnKey(raw)) return null
  const keys = Object.keys(raw)
  if (keys.length !== 4
    || !Object.hasOwn(raw, 'schemaVersion')
    || !Object.hasOwn(raw, 'ciphertext')
    || !Object.hasOwn(raw, 'proxyKeys')
    || !Object.hasOwn(raw, 'headerOrigins')) {
    return null
  }
  if (raw.schemaVersion !== PROTECTED_SECRETS_SCHEMA_VERSION) return null
  if (typeof raw.ciphertext !== 'string' || !raw.ciphertext || raw.ciphertext.length % 4 !== 0
    || Buffer.byteLength(raw.ciphertext, 'utf8') > MAX_PREFERENCES_BYTES
    || !BASE64_STRICT_RE.test(raw.ciphertext)) {
    return null
  }
  const decoded = Buffer.from(raw.ciphertext, 'base64')
  if (!decoded.length || decoded.toString('base64') !== raw.ciphertext) return null

  if (!Array.isArray(raw.proxyKeys) || !Array.isArray(raw.headerOrigins)) return null
  const seenProxyKeys = new Set<ProxyUrlKey>()
  const proxyKeys: ProxyUrlKey[] = []
  for (const item of raw.proxyKeys) {
    if (typeof item !== 'string' || !PROXY_KEY_SET.has(item) || seenProxyKeys.has(item as ProxyUrlKey)) return null
    seenProxyKeys.add(item as ProxyUrlKey)
    proxyKeys.push(item as ProxyUrlKey)
  }
  const seenOrigins = new Set<string>()
  const headerOrigins: string[] = []
  for (const item of raw.headerOrigins) {
    const origin = canonicalHttpOrigin(item)
    if (!origin || origin !== item || seenOrigins.has(origin)) return null
    seenOrigins.add(origin)
    headerOrigins.push(origin)
  }
  if (proxyKeys.length === 0 && headerOrigins.length === 0) return null
  return {
    schemaVersion: 1,
    ciphertext: raw.ciphertext,
    proxyKeys,
    headerOrigins,
  }
}

function sortedArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function decryptProtectedSecrets(
  envelope: PersistedProtectedSecrets,
  protection: NetworkCredentialProtection | undefined,
): { ok: true; proxyUrls: Record<string, string>; sourceRuleHeaders: Record<string, Record<string, string>> } | { ok: false; reason: string } {
  if (!protectionUsable(protection)) return { ok: false, reason: 'backend-unavailable' }
  let plaintext: string
  try {
    plaintext = protection.decryptString(Buffer.from(envelope.ciphertext, 'base64'))
  } catch {
    return { ok: false, reason: 'decrypt-failed' }
  }
  if (typeof plaintext !== 'string') return { ok: false, reason: 'decrypt-failed' }
  if (Buffer.byteLength(plaintext, 'utf8') > MAX_PROTECTED_SECRETS_PLAINTEXT_BYTES) {
    return { ok: false, reason: 'secrets-too-large' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext) as unknown
  } catch {
    return { ok: false, reason: 'decrypt-failed' }
  }
  if (!isPlainObject(parsed) || hasDangerousOwnKey(parsed) || parsed.version !== 1) {
    return { ok: false, reason: 'decrypt-failed' }
  }
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'proxyUrls' && key !== 'sourceRuleHeaders') {
      return { ok: false, reason: 'decrypt-failed' }
    }
  }

  const proxyUrls: Record<string, string> = Object.create(null)
  if (Object.hasOwn(parsed, 'proxyUrls') && parsed.proxyUrls !== undefined) {
    if (!isPlainObject(parsed.proxyUrls) || hasDangerousOwnKey(parsed.proxyUrls)) {
      return { ok: false, reason: 'decrypt-failed' }
    }
    for (const [key, value] of Object.entries(parsed.proxyUrls)) {
      if (!PROXY_KEY_SET.has(key) || typeof value !== 'string' || !validMediaProxyUrl(value) || !proxyUrlHasCredentials(value)) {
        return { ok: false, reason: 'decrypt-failed' }
      }
      proxyUrls[key] = value
    }
  }

  const sourceRuleHeaders: Record<string, Record<string, string>> = Object.create(null)
  if (Object.hasOwn(parsed, 'sourceRuleHeaders') && parsed.sourceRuleHeaders !== undefined) {
    if (!isPlainObject(parsed.sourceRuleHeaders) || hasDangerousOwnKey(parsed.sourceRuleHeaders)) {
      return { ok: false, reason: 'decrypt-failed' }
    }
    for (const [origin, rawHeaders] of Object.entries(parsed.sourceRuleHeaders)) {
      const canonical = canonicalHttpOrigin(origin)
      if (!canonical || canonical !== origin || !isPlainObject(rawHeaders) || hasDangerousOwnKey(rawHeaders)) {
        return { ok: false, reason: 'decrypt-failed' }
      }
      const entries = Object.entries(rawHeaders)
      if (entries.length === 0) return { ok: false, reason: 'decrypt-failed' }
      const headersCopy: Record<string, string> = Object.create(null)
      for (const [headerName, headerValue] of entries) {
        if (typeof headerValue !== 'string') return { ok: false, reason: 'decrypt-failed' }
        headersCopy[headerName] = headerValue
      }
      if (!validMediaSourceRule({ origin, headers: { ...headersCopy }, verifyTls: true, verifyProxyTls: true })) {
        return { ok: false, reason: 'decrypt-failed' }
      }
      sourceRuleHeaders[origin] = headersCopy
    }
  }

  const actualProxyKeys = Object.keys(proxyUrls).sort()
  const expectedProxyKeys = [...envelope.proxyKeys].sort()
  const actualOrigins = Object.keys(sourceRuleHeaders).sort()
  const expectedOrigins = [...envelope.headerOrigins].sort()
  if (!sortedArraysEqual(actualProxyKeys, expectedProxyKeys) || !sortedArraysEqual(actualOrigins, expectedOrigins)) {
    return { ok: false, reason: 'secrets-index-mismatch' }
  }

  return { ok: true, proxyUrls, sourceRuleHeaders }
}

function mergeDecryptedSecrets(
  rawMedia: Record<string, unknown>,
  proxyUrls: Record<string, string>,
  sourceRuleHeaders: Record<string, Record<string, string>>,
): { merged: Record<string, unknown>; unmatchedHeaderOrigins: string[] } | null {
  if (hasDangerousOwnKey(rawMedia)) return null
  // Reject mixed plaintext+ciphertext credentials anywhere in a protected file.
  for (const key of PROXY_URL_KEYS) {
    const plain = rawMedia[key]
    if (typeof plain === 'string' && plain !== '' && proxyUrlHasCredentials(plain)) return null
  }
  const merged: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(rawMedia)) {
    merged[key] = value
  }
  for (const [key, secretUrl] of Object.entries(proxyUrls)) {
    const plain = rawMedia[key]
    if (key === 'proxyUrl') {
      if (plain !== '') return null
    } else if (plain !== undefined && plain !== '') {
      return null
    }
    merged[key] = secretUrl
  }

  const secretOrigins = Object.keys(sourceRuleHeaders)
  const matchedOrigins = new Set<string>()
  if (Object.hasOwn(rawMedia, 'sourceRules') && rawMedia.sourceRules !== undefined) {
    if (Array.isArray(rawMedia.sourceRules)) {
      const seenOrigins = new Set<string>()
      const mergedRules: unknown[] = []
      for (const entry of rawMedia.sourceRules) {
        if (!isPlainObject(entry) || hasDangerousOwnKey(entry)) {
          mergedRules.push(entry)
          continue
        }
        const origin = canonicalHttpOrigin(entry.origin)
        if (!origin || seenOrigins.has(origin)) {
          mergedRules.push(entry)
          continue
        }
        seenOrigins.add(origin)
        if (!isPlainObject(entry.headers) || hasDangerousOwnKey(entry.headers)) {
          mergedRules.push(entry)
          continue
        }
        if (Object.keys(entry.headers).length > 0) {
          // Plaintext headers are forbidden in a file that carries protectedSecrets.
          return null
        }
        if (Object.hasOwn(sourceRuleHeaders, origin)) {
          matchedOrigins.add(origin)
          const headersOut: Record<string, string> = {}
          for (const [headerName, headerValue] of Object.entries(sourceRuleHeaders[origin]!)) {
            headersOut[headerName] = headerValue
          }
          const copy: Record<string, unknown> = Object.create(null)
          for (const [entryKey, entryVal] of Object.entries(entry)) copy[entryKey] = entryVal
          copy.headers = headersOut
          mergedRules.push(copy)
        } else {
          mergedRules.push(entry)
        }
      }
      merged.sourceRules = mergedRules
    }
  }
  const unmatchedHeaderOrigins = secretOrigins.filter(origin => !matchedOrigins.has(origin))
  return { merged, unmatchedHeaderOrigins }
}

function recoverPersistedV2Media(rawMedia: Record<string, unknown>): { validCore: boolean; media: MediaNetworkOptions } {
  const safeRaw: Record<string, unknown> = Object.create(null)
  let hadDangerousKey = false
  for (const [key, field] of Object.entries(rawMedia)) {
    if (DANGEROUS_KEYS.has(key)) {
      hadDangerousKey = true
      continue
    }
    safeRaw[key] = field
  }

  const core: Record<string, unknown> = Object.create(null)
  for (const [key, field] of Object.entries(safeRaw)) {
    if (!isOptionalMediaOptionKey(key)) core[key] = field
  }
  if (!hadDangerousKey && validMediaNetwork(core)) {
    const media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK, ...core }
    for (const key of OPTIONAL_MEDIA_PROXY_KEYS) {
      const proxy = safeRaw[key]
      if (typeof proxy === 'string' && proxy !== '' && validMediaProxyUrl(proxy)) {
        media[key] = proxy
      }
    }
    for (const key of OPTIONAL_MEDIA_BOOLEAN_KEYS) {
      if (key === 'platformProxyEnabled') {
        if (typeof safeRaw[key] === 'boolean') media[key] = safeRaw[key]
        else if (Object.hasOwn(safeRaw, key)) media[key] = false
        continue
      }
      if (key === 'twitchDirectSegments' || key === 'youtubePreferLowBitrate') {
        if (typeof safeRaw[key] === 'boolean') media[key] = safeRaw[key]
        else if (Object.hasOwn(safeRaw, key)) media[key] = false
        continue
      }
      if (safeRaw[key] === true) {
        media[key] = true
      }
    }
    return { validCore: true, media: normalizeMediaNetwork(media) }
  }

  // Corrupted core recovery: never silently relax enabled TLS/private protections or source-level TLS overrides.
  const conservative: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK }
  if (typeof safeRaw.platformProxyEnabled === 'boolean') {
    conservative.platformProxyEnabled = safeRaw.platformProxyEnabled
  } else if (Object.hasOwn(safeRaw, 'platformProxyEnabled')) {
    conservative.platformProxyEnabled = false
  }
  for (const key of ['twitchDirectSegments', 'youtubePreferLowBitrate'] as const) {
    if (typeof safeRaw[key] === 'boolean') conservative[key] = safeRaw[key]
    else if (Object.hasOwn(safeRaw, key)) conservative[key] = false
  }
  if (safeRaw.allowPrivate === false || (Object.hasOwn(safeRaw, 'allowPrivate') && typeof safeRaw.allowPrivate !== 'boolean')) {
    conservative.allowPrivate = false
  }
  if (safeRaw.verifyTls === true || (Object.hasOwn(safeRaw, 'verifyTls') && typeof safeRaw.verifyTls !== 'boolean')) {
    conservative.verifyTls = true
  }
  if (safeRaw.verifyProxyTls === true || (Object.hasOwn(safeRaw, 'verifyProxyTls') && typeof safeRaw.verifyProxyTls !== 'boolean')) {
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

  if (Object.hasOwn(safeRaw, 'sourceRules') && safeRaw.sourceRules !== undefined) {
    if (!Array.isArray(safeRaw.sourceRules)) {
      globalRuleFloor.verifyTls = true
      globalRuleFloor.verifyProxyTls = true
    } else {
      for (const entry of safeRaw.sourceRules) {
        const isObj = isPlainObject(entry) && !hasDangerousOwnKey(entry)
        const obj = isObj ? entry : undefined
        const needsTls = !(obj && obj.verifyTls === false)
        const needsProxyTls = !(obj && obj.verifyProxyTls === false)
        if (isObj && validMediaSourceRule(entry)) {
          if (!seenOrigins.has(entry.origin) && Buffer.byteLength(JSON.stringify([...retainedRules, entry]), 'utf8') <= MAX_SOURCE_RULES_BYTES) {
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

function sameIdentity(left: FileIdentity, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs
}

function readPreferenceFileSyncOnce(directory: string, file: string): PreferenceFileReadResult {
  const root = resolve(directory)
  let rootBefore: fs.BigIntStats
  try {
    rootBefore = fs.lstatSync(root, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'read-error', issue: { stage: 'directory', reason: 'directory-stat-failed', ...errnoMetadata(error) } }
  }
  if (rootBefore.isSymbolicLink()) return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-symlink' } }
  if (!rootBefore.isDirectory()) return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-not-regular' } }

  let safeFile: string
  try {
    safeFile = containedPath(root, file)
  } catch {
    return { kind: 'unsafe', issue: { stage: 'read', reason: 'path-outside-root' } }
  }

  let preStat: fs.BigIntStats
  try {
    preStat = fs.lstatSync(safeFile, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'read-error', issue: { stage: 'read', reason: 'file-stat-failed', ...errnoMetadata(error) } }
  }
  if (preStat.isSymbolicLink()) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-symlink' } }
  if (!preStat.isFile()) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-not-regular' } }
  if (preStat.nlink !== 1n) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-hardlink' } }
  if (preStat.size > BigInt(MAX_PREFERENCES_BYTES)) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-too-large' } }

  const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  let fd: number | undefined
  let rawText: string
  const identity: FileIdentity = { dev: preStat.dev, ino: preStat.ino, size: preStat.size, mtimeMs: preStat.mtimeMs }
  try {
    fd = fs.openSync(safeFile, openFlags)
    const fdStat = fs.fstatSync(fd, { bigint: true })
    if (!fdStat.isFile() || fdStat.nlink !== 1n || !sameIdentity(identity, fdStat) || fdStat.size > BigInt(MAX_PREFERENCES_BYTES)) {
      return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    }
    const expectedBytes = Number(fdStat.size)
    const buffer = Buffer.alloc(expectedBytes + 1)
    let offset = 0
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null)
      if (!count) break
      offset += count
    }
    if (offset !== expectedBytes) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    const postFdStat = fs.fstatSync(fd, { bigint: true })
    if (!sameIdentity(identity, postFdStat)) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    rawText = buffer.subarray(0, offset).toString('utf8')
  } catch (error) {
    return { kind: 'read-error', issue: { stage: 'read', reason: 'read-failed', ...errnoMetadata(error) } }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* Ignore close errors. */ }
    }
  }

  try {
    const rootAfter = fs.lstatSync(root, { bigint: true })
    if (rootAfter.isSymbolicLink() || !rootAfter.isDirectory() || rootAfter.dev !== rootBefore.dev || rootAfter.ino !== rootBefore.ino) {
      return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-changed-during-read' } }
    }
    containedPath(root, safeFile)
    const postStat = fs.lstatSync(safeFile, { bigint: true })
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.nlink !== 1n || !sameIdentity(identity, postStat)) {
      return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code && RETRYABLE_FS_CODES.has(code)) {
      return { kind: 'read-error', issue: { stage: 'read', reason: 'read-failed', ...errnoMetadata(error) } }
    }
    return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
  }

  try {
    return { kind: 'ok', value: JSON.parse(rawText) as unknown, identity }
  } catch {
    return { kind: 'parse-error', issue: { stage: 'parse', reason: 'invalid-json' } }
  }
}

function readPreferenceFileSync(directory: string, file: string): PreferenceFileReadResult {
  for (let attempt = 0; ; attempt += 1) {
    const result = readPreferenceFileSyncOnce(directory, file)
    if (result.kind !== 'read-error') return result
    const delay = READ_RETRY_DELAYS_MS[attempt]
    if (delay === undefined || !result.issue.code || !RETRYABLE_FS_CODES.has(result.issue.code)) return result
    sleepSync(delay)
  }
}

async function readPreferenceFileAsyncOnce(directory: string, file: string): Promise<PreferenceFileReadResult> {
  const root = resolve(directory)
  let rootBefore: fs.BigIntStats
  try {
    rootBefore = await fsp.lstat(root, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'read-error', issue: { stage: 'directory', reason: 'directory-stat-failed', ...errnoMetadata(error) } }
  }
  if (rootBefore.isSymbolicLink()) return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-symlink' } }
  if (!rootBefore.isDirectory()) return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-not-regular' } }

  let safeFile: string
  try {
    safeFile = containedPath(root, file)
  } catch {
    return { kind: 'unsafe', issue: { stage: 'read', reason: 'path-outside-root' } }
  }

  let preStat: fs.BigIntStats
  try {
    preStat = await fsp.lstat(safeFile, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'read-error', issue: { stage: 'read', reason: 'file-stat-failed', ...errnoMetadata(error) } }
  }
  if (preStat.isSymbolicLink()) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-symlink' } }
  if (!preStat.isFile()) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-not-regular' } }
  if (preStat.nlink !== 1n) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-hardlink' } }
  if (preStat.size > BigInt(MAX_PREFERENCES_BYTES)) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-too-large' } }

  const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  let handle: fsp.FileHandle | undefined
  let rawText: string
  const identity: FileIdentity = { dev: preStat.dev, ino: preStat.ino, size: preStat.size, mtimeMs: preStat.mtimeMs }
  try {
    handle = await fsp.open(safeFile, openFlags)
    const fdStat = await handle.stat({ bigint: true })
    if (!fdStat.isFile() || fdStat.nlink !== 1n || !sameIdentity(identity, fdStat) || fdStat.size > BigInt(MAX_PREFERENCES_BYTES)) {
      return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    }
    const expectedBytes = Number(fdStat.size)
    const buffer = Buffer.alloc(expectedBytes + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== expectedBytes) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    const postFdStat = await handle.stat({ bigint: true })
    if (!sameIdentity(identity, postFdStat)) return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    rawText = buffer.subarray(0, offset).toString('utf8')
  } catch (error) {
    return { kind: 'read-error', issue: { stage: 'read', reason: 'read-failed', ...errnoMetadata(error) } }
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
    }
  }

  try {
    const rootAfter = await fsp.lstat(root, { bigint: true })
    if (rootAfter.isSymbolicLink() || !rootAfter.isDirectory() || rootAfter.dev !== rootBefore.dev || rootAfter.ino !== rootBefore.ino) {
      return { kind: 'unsafe', issue: { stage: 'directory', reason: 'directory-changed-during-read' } }
    }
    containedPath(root, safeFile)
    const postStat = await fsp.lstat(safeFile, { bigint: true })
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.nlink !== 1n || !sameIdentity(identity, postStat)) {
      return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code && RETRYABLE_FS_CODES.has(code)) {
      return { kind: 'read-error', issue: { stage: 'read', reason: 'read-failed', ...errnoMetadata(error) } }
    }
    return { kind: 'unsafe', issue: { stage: 'read', reason: 'file-changed-during-read' } }
  }

  try {
    return { kind: 'ok', value: JSON.parse(rawText) as unknown, identity }
  } catch {
    return { kind: 'parse-error', issue: { stage: 'parse', reason: 'invalid-json' } }
  }
}

async function readPreferenceFileAsync(directory: string, file: string): Promise<PreferenceFileReadResult> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await readPreferenceFileAsyncOnce(directory, file)
    if (result.kind !== 'read-error') return result
    const delay = READ_RETRY_DELAYS_MS[attempt]
    if (delay === undefined || !result.issue.code || !RETRYABLE_FS_CODES.has(result.issue.code)) return result
    await new Promise<void>(resolveTimer => setTimeout(resolveTimer, delay))
  }
}

function maskMediaForRenderer(media: MediaNetworkOptions): MediaNetworkOptions {
  const masked = structuredClone(media)
  masked.proxyUrl = maskProxyUrlCredentials(masked.proxyUrl)
  if (masked.youtubeProxyUrl) masked.youtubeProxyUrl = maskProxyUrlCredentials(masked.youtubeProxyUrl)
  if (masked.twitchProxyUrl) masked.twitchProxyUrl = maskProxyUrlCredentials(masked.twitchProxyUrl)
  return masked
}

function validateMediaWithOptionalCustomPlaceholder(
  media: MediaNetworkOptions,
  allowEmptyCustomProxy: boolean,
  options: { allowMaskedProxy?: boolean } = {},
): boolean {
  if (allowEmptyCustomProxy && media.routing === 'custom' && media.proxyUrl === '') {
    return validMediaNetwork({ ...media, proxyUrl: PROBE_PROXY_PLACEHOLDER }, options)
  }
  return validMediaNetwork(media, options)
}

export class NetworkPreferences implements NetworkPreferencesService {
  onChanged?: () => void
  private mode: DomesticRouting = 'direct'
  private media: MediaNetworkOptions = { ...DEFAULT_MEDIA_NETWORK }
  private writes: Promise<unknown> = Promise.resolve()
  private policy?: NetworkPolicy
  private issue?: NetworkStorageIssue
  private unresolvedSecrets: UnresolvedSecretsState | null = null
  private loadDegradedReason: 'read-error' | 'unsafe' | null = null
  private pendingMigration: MigrationCandidate | null = null
  private writeGeneration = 0
  private readonly protection?: NetworkCredentialProtection
  private readonly onStorageIssue?: (issue: NetworkStorageIssue) => void

  static async open(directory: string, options: Omit<NetworkPreferencesOptions, 'deferLoad'> = {}): Promise<NetworkPreferences> {
    const instance = new NetworkPreferences(directory, { ...options, deferLoad: true })
    await instance.loadAsync()
    return instance
  }

  constructor(private readonly directory: string, options: NetworkPreferencesOptions = {}) {
    this.protection = options.protection
    this.onStorageIssue = options.onStorageIssue
    if (!options.deferLoad) this.loadSync()
  }

  get storageIssue(): NetworkStorageIssue | undefined {
    return this.issue ? { ...this.issue } : undefined
  }

  unavailableCredentials = (): Readonly<UnavailableMediaCredentials> => {
    const unresolved = this.unresolvedSecrets
    if (!unresolved) return EMPTY_UNAVAILABLE_CREDENTIALS
    return Object.freeze({
      all: unresolved.all,
      proxyKeys: Object.freeze([...unresolved.proxyKeys]),
      headerOrigins: Object.freeze([...unresolved.headerOrigins]),
    })
  }

  private recordIssue(issue: NetworkStorageIssue): void {
    this.issue = { ...issue }
    try { this.onStorageIssue?.({ ...issue }) } catch { /* Observer failures must never interrupt storage. */ }
  }

  private applyStrictRecovery(issue: NetworkStorageIssue): void {
    this.recordIssue(issue)
    this.mode = 'direct'
    this.media = structuredClone(STRICT_RECOVERY_MEDIA)
    this.unresolvedSecrets = null
    this.pendingMigration = null
  }

  private loadSync(): void {
    const file = join(this.directory, PREFERENCES_FILE)
    const result = readPreferenceFileSync(this.directory, file)
    this.applyReadResult(result)
    // Never launch unawaited disk I/O from the synchronous constructor.
    this.pendingMigration = null
  }

  private async loadAsync(): Promise<void> {
    const file = join(this.directory, PREFERENCES_FILE)
    const result = await readPreferenceFileAsync(this.directory, file)
    this.applyReadResult(result)
    const candidate = this.pendingMigration
    this.pendingMigration = null
    if (candidate) {
      await this.migratePlaintextSecrets(candidate)
    }
  }

  private applyReadResult(result: PreferenceFileReadResult): void {
    if (result.kind === 'missing') {
      this.loadDegradedReason = null
      return
    }
    if (result.kind === 'read-error' || result.kind === 'unsafe') {
      this.loadDegradedReason = result.kind
      this.applyStrictRecovery(result.issue)
      return
    }
    if (result.kind !== 'ok') {
      this.loadDegradedReason = null
      this.applyStrictRecovery(result.issue)
      return
    }
    this.loadDegradedReason = null
    this.applyPersisted(result.value, result.identity)
  }

  private async tryRecoverFromReadError(): Promise<boolean> {
    if (this.loadDegradedReason !== 'read-error') return true
    const file = join(this.directory, PREFERENCES_FILE)
    const result = await readPreferenceFileAsync(this.directory, file)
    if (result.kind === 'read-error') return false
    this.mode = 'direct'
    this.media = { ...DEFAULT_MEDIA_NETWORK }
    this.unresolvedSecrets = null
    this.issue = undefined
    this.pendingMigration = null
    this.applyReadResult(result)
    this.pendingMigration = null
    this.policy?.invalidate()
    return true
  }

  private applyPersisted(value: unknown, identity: FileIdentity): void {
    if (!isPlainObject(value) || hasDangerousOwnKey(value)) {
      this.applyStrictRecovery({ stage: 'parse', reason: 'invalid-schema' })
      return
    }
    const keys = Object.keys(value)
    if (value.version === 1 && keys.length === 2 && isDomesticRouting(value.domesticRouting)) {
      this.mode = value.domesticRouting
      return
    }
    const hasProtectedSecrets = Object.hasOwn(value, 'protectedSecrets')
    const validKeyCount = hasProtectedSecrets ? keys.length === 4 : keys.length === 3
    if (value.version !== 2 || !validKeyCount || !isDomesticRouting(value.domesticRouting)
      || !isPlainObject(value.media)) {
      this.applyStrictRecovery({ stage: 'parse', reason: 'invalid-schema' })
      return
    }
    const rawMedia = value.media

    if (!hasProtectedSecrets) {
      if (!hasDangerousOwnKey(rawMedia) && validMediaNetwork(rawMedia)) {
        this.mode = value.domesticRouting
        this.media = normalizeMediaNetwork(structuredClone(rawMedia))
        if (hasSensitiveFields(this.media)) {
          if (protectionUsable(this.protection)) {
            this.pendingMigration = {
              identity,
              mode: this.mode,
              media: structuredClone(this.media),
            }
          } else if (this.protection !== undefined) {
            this.recordIssue({ stage: 'migrate', reason: 'backend-unavailable' })
          }
        }
        return
      }
      const recovered = recoverPersistedV2Media(rawMedia)
      if (recovered.validCore) this.mode = value.domesticRouting
      this.media = recovered.media
      return
    }

    if (rawMediaHasPlaintextSecrets(rawMedia)) {
      this.applyCorruptEnvelopeFallback(value.domesticRouting, rawMedia, { stage: 'parse', reason: 'secrets-mixed-plaintext' })
      return
    }

    const envelope = parseProtectedSecretsEnvelope(value.protectedSecrets)
    if (!envelope) {
      this.applyCorruptEnvelopeFallback(value.domesticRouting, rawMedia, { stage: 'parse', reason: 'invalid-secrets-envelope' })
      return
    }

    const decrypted = decryptProtectedSecrets(envelope, this.protection)
    if (!decrypted.ok) {
      if (decrypted.reason === 'secrets-index-mismatch') {
        this.applyCorruptEnvelopeFallback(value.domesticRouting, rawMedia, { stage: 'decrypt', reason: decrypted.reason })
        return
      }
      this.applyUndecryptableEnvelopeFallback(value.domesticRouting, rawMedia, envelope, { stage: 'decrypt', reason: decrypted.reason })
      return
    }

    const mergeResult = mergeDecryptedSecrets(rawMedia, decrypted.proxyUrls, decrypted.sourceRuleHeaders)
    if (!mergeResult) {
      this.applyCorruptEnvelopeFallback(value.domesticRouting, rawMedia, { stage: 'decrypt', reason: 'secrets-merge-conflict' })
      return
    }
    const { merged, unmatchedHeaderOrigins } = mergeResult

    if (unmatchedHeaderOrigins.length === 0 && !hasDangerousOwnKey(merged) && validMediaNetwork(merged)) {
      this.mode = value.domesticRouting
      this.media = normalizeMediaNetwork(structuredClone(merged))
      return
    }
    const recovered = recoverPersistedV2Media(merged)
    if (rawMedia.routing === 'custom') {
      if (typeof merged.proxyUrl === 'string' && validMediaProxyUrl(merged.proxyUrl)) {
        recovered.media.routing = 'custom'
        recovered.media.proxyUrl = merged.proxyUrl
      } else {
        recovered.media.routing = 'custom'
        recovered.media.proxyUrl = ''
        this.recordIssue({ stage: 'parse', reason: 'invalid-custom-proxy' })
        this.unresolvedSecrets = {
          envelope: null,
          corruptEnvelope: true,
          all: true,
          proxyKeys: new Set(PROXY_URL_KEYS),
          headerOrigins: new Set([...(recovered.media.sourceRules ?? []).map(rule => rule.origin), ...unmatchedHeaderOrigins]),
        }
      }
    }
    for (const key of OPTIONAL_MEDIA_PROXY_KEYS) {
      const decryptedProxy = decrypted.proxyUrls[key]
      if (typeof decryptedProxy === 'string' && validMediaProxyUrl(decryptedProxy)) {
        recovered.media[key] = decryptedProxy
      }
    }
    const retainedRuleOrigins = new Set((recovered.media.sourceRules ?? []).map(rule => rule.origin))
    const droppedHeaderOrigins = [...new Set([
      ...unmatchedHeaderOrigins,
      ...Object.keys(decrypted.sourceRuleHeaders).filter(origin => !retainedRuleOrigins.has(origin)),
    ])]
    if (droppedHeaderOrigins.length > 0 && !this.unresolvedSecrets) {
      this.recordIssue({ stage: 'parse', reason: 'invalid-source-rule' })
      this.unresolvedSecrets = {
        envelope: null,
        corruptEnvelope: true,
        all: false,
        proxyKeys: new Set(),
        headerOrigins: new Set(droppedHeaderOrigins),
      }
    }
    if (recovered.validCore) this.mode = value.domesticRouting
    this.media = normalizeMediaNetwork(recovered.media)
  }

  private applyUndecryptableEnvelopeFallback(
    domesticRouting: DomesticRouting,
    rawMedia: Record<string, unknown>,
    envelope: PersistedProtectedSecrets,
    issue: NetworkStorageIssue,
  ): void {
    if (rawMedia.routing === 'custom' && rawMedia.proxyUrl === '' && !envelope.proxyKeys.includes('proxyUrl')) {
      this.applyCorruptEnvelopeFallback(domesticRouting, rawMedia, { stage: 'decrypt', reason: 'secrets-index-mismatch' })
      return
    }
    this.recordIssue(issue)
    const customProxyEncrypted = rawMedia.routing === 'custom'
      && rawMedia.proxyUrl === ''
      && envelope.proxyKeys.includes('proxyUrl')
    const probeMedia: Record<string, unknown> = Object.create(null)
    for (const [key, field] of Object.entries(rawMedia)) {
      if (!DANGEROUS_KEYS.has(key)) probeMedia[key] = field
    }
    if (customProxyEncrypted) probeMedia.proxyUrl = PROBE_PROXY_PLACEHOLDER

    const recovered = recoverPersistedV2Media(probeMedia)
    if (customProxyEncrypted) {
      recovered.media.routing = 'custom'
      recovered.media.proxyUrl = ''
    }
    if (recovered.validCore) this.mode = domesticRouting
    this.media = recovered.media
    this.unresolvedSecrets = {
      envelope: structuredClone(envelope),
      corruptEnvelope: false,
      all: false,
      proxyKeys: new Set(envelope.proxyKeys),
      headerOrigins: new Set(envelope.headerOrigins),
    }
  }

  private applyCorruptEnvelopeFallback(
    domesticRouting: DomesticRouting,
    rawMedia: Record<string, unknown>,
    issue: NetworkStorageIssue,
  ): void {
    this.recordIssue(issue)
    const wasCustomEmpty = rawMedia.routing === 'custom' && rawMedia.proxyUrl === ''
    const probeMedia: Record<string, unknown> = Object.create(null)
    for (const [key, field] of Object.entries(rawMedia)) {
      if (DANGEROUS_KEYS.has(key)) continue
      if (PROXY_KEY_SET.has(key) && typeof field === 'string' && field !== '' && proxyUrlHasCredentials(field)) {
        if (key === 'proxyUrl') probeMedia.proxyUrl = ''
        continue
      }
      if (key === 'sourceRules' && Array.isArray(field)) {
        probeMedia.sourceRules = field.map(entry => {
          if (!isPlainObject(entry) || hasDangerousOwnKey(entry)) return entry
          const copy: Record<string, unknown> = Object.create(null)
          for (const [k, v] of Object.entries(entry)) copy[k] = v
          if (isPlainObject(copy.headers) && Object.keys(copy.headers).length > 0) copy.headers = {}
          return copy
        })
        continue
      }
      probeMedia[key] = field
    }
    const preserveCustomBlock = rawMedia.routing === 'custom' && (wasCustomEmpty || probeMedia.proxyUrl === '')
    if (preserveCustomBlock) probeMedia.proxyUrl = PROBE_PROXY_PLACEHOLDER

    const recovered = recoverPersistedV2Media(probeMedia)
    if (preserveCustomBlock) {
      recovered.media.routing = 'custom'
      recovered.media.proxyUrl = ''
    }
    if (recovered.validCore) this.mode = domesticRouting
    this.media = recovered.media
    this.unresolvedSecrets = {
      envelope: null,
      corruptEnvelope: true,
      all: true,
      proxyKeys: new Set(PROXY_URL_KEYS),
      headerOrigins: new Set((recovered.media.sourceRules ?? []).map(rule => rule.origin)),
    }
  }

  domesticRouting = (): DomesticRouting => this.mode
  mediaOptions = (): Readonly<MediaNetworkOptions> => structuredClone(this.media)
  extraStreamLimit = (): number => this.media.maxExtraStreams ?? 0
  attach(policy: NetworkPolicy): void { this.policy = policy }

  private async buildState(): Promise<NetworkPreferenceState> {
    const systemProxy = await this.policy?.summary().catch(() => ({ type: 'PAC' as const, fallbackReason: 'proxy-resolution-failed' })) ?? { type: 'direct' as const }
    const unavailable = this.unresolvedSecrets
    return {
      domesticRouting: this.mode,
      media: maskMediaForRenderer(this.media),
      systemProxy,
      ...(unavailable ? {
        credentialsUnavailable: {
          all: unavailable.all,
          proxyKeys: [...unavailable.proxyKeys],
          headerOrigins: [...unavailable.headerOrigins],
          ...(unavailable.corruptEnvelope ? { corrupt: true } : {}),
        },
      } : {}),
    }
  }

  async get(): Promise<NetworkPreferenceState> {
    if (this.loadDegradedReason === 'read-error') {
      const recovery = this.writes.then(() => this.tryRecoverFromReadError())
      this.writes = recovery.catch(() => {})
      await recovery
    }
    return this.buildState()
  }

  set(mode: DomesticRouting, media?: MediaNetworkOptions): Promise<NetworkPreferenceState> {
    if (!isDomesticRouting(mode)) return Promise.reject(new Error('Invalid domestic routing'))
    const allowEmptyCustom = Boolean(this.unresolvedSecrets && (this.unresolvedSecrets.all || this.unresolvedSecrets.proxyKeys.has('proxyUrl')))
    if (media !== undefined && !validateMediaWithOptionalCustomPlaceholder(media, allowEmptyCustom, { allowMaskedProxy: true })) {
      return Promise.reject(new Error('Invalid media network options'))
    }
    const requestedMedia = media === undefined ? undefined : structuredClone({ ...DEFAULT_MEDIA_NETWORK, ...media })
    return this.write({ kind: 'set', mode, requestedMedia })
  }

  patch(changes: NetworkPreferencePatch): Promise<NetworkPreferenceState> {
    const requested = structuredClone(changes)
    return this.write({ kind: 'patch', requested })
  }

  private migratePlaintextSecrets(candidate: MigrationCandidate): Promise<void> {
    const generationAtEnqueue = this.writeGeneration
    const task = this.writes.then(async () => {
      if (this.writeGeneration !== generationAtEnqueue || this.unresolvedSecrets) return
      const finalPath = join(this.directory, PREFERENCES_FILE)
      try {
        const safeFile = containedPath(this.directory, finalPath)
        const currentStat = await fsp.lstat(safeFile, { bigint: true })
        if (currentStat.isSymbolicLink() || !currentStat.isFile() || currentStat.nlink !== 1n
          || !sameIdentity(candidate.identity, currentStat)) {
          return
        }
        const serialized = this.serializePayload(candidate.mode, candidate.media, null)
        await this.commitSerializedToDisk(serialized, candidate.identity)
      } catch (error) {
        this.recordIssue({ stage: 'migrate', reason: 'migrate-failed', ...errnoMetadata(error) })
      }
    })
    this.writes = task.catch(() => {})
    return task
  }

  private resolveUnresolvedPlan(
    action: { kind: 'set'; mode: DomesticRouting; requestedMedia?: MediaNetworkOptions } | { kind: 'patch'; requested: NetworkPreferencePatch },
    candidate: MediaNetworkOptions,
  ): { preserveEnvelope: PersistedProtectedSecrets | null; nextUnresolved: UnresolvedSecretsState | null } {
    const unresolved = this.unresolvedSecrets
    if (!unresolved) return { preserveEnvelope: null, nextUnresolved: null }

    if (action.kind === 'patch' && action.requested.resetUnavailableCredentials === true) {
      if (candidate.routing === 'custom' && candidate.proxyUrl === '') {
        candidate.routing = 'platform'
      }
      return { preserveEnvelope: null, nextUnresolved: null }
    }

    if (unresolved.corruptEnvelope) {
      throw new InvalidNetworkPreferencePatch('网络配置文件中的加密凭据已损坏，请先在网络设置中清除无法读取的凭据后再保存')
    }

    if (action.kind === 'patch') {
      const { requested } = action
      const touchedProxyCount = [...unresolved.proxyKeys].filter(key =>
        Boolean(requested.media && Object.hasOwn(requested.media, key))).length
      const touchedOriginCount = [...unresolved.headerOrigins].filter(origin =>
        Boolean(requested.sourceRules && (requested.sourceRules.remove.includes(origin)
          || requested.sourceRules.upsert.some(rule => rule.origin === origin)))).length
      const addressed = touchedProxyCount + touchedOriginCount
      const total = unresolved.proxyKeys.size + unresolved.headerOrigins.size

      if (addressed === 0) {
        if (hasSensitiveFields(candidate)) {
          throw new InvalidNetworkPreferencePatch('已有加密凭据当前无法解密，请先清除或重新填写受影响的凭据后再保存新的凭据')
        }
        return { preserveEnvelope: unresolved.envelope, nextUnresolved: unresolved }
      }
      if (addressed < total) {
        throw new InvalidNetworkPreferencePatch('多条已保存的加密凭据当前无法解密，请先在网络设置中清除无法读取的凭据后再重新配置')
      }
      return { preserveEnvelope: null, nextUnresolved: null }
    }

    // Legacy set() semantics when unresolved secrets exist (valid intact envelope).
    const { requestedMedia } = action
    if (requestedMedia === undefined) {
      return { preserveEnvelope: unresolved.envelope, nextUnresolved: unresolved }
    }

    let untouchedCount = 0
    let replacedCount = 0
    const total = unresolved.proxyKeys.size + unresolved.headerOrigins.size
    for (const key of unresolved.proxyKeys) {
      const submitted = requestedMedia[key]
      if (submitted === undefined || submitted === '') untouchedCount += 1
      else replacedCount += 1
    }
    const rulesByOrigin = new Map((requestedMedia.sourceRules ?? []).map(rule => [rule.origin, rule]))
    for (const origin of unresolved.headerOrigins) {
      const submittedRule = rulesByOrigin.get(origin)
      if (!submittedRule) {
        throw new InvalidNetworkPreferencePatch('部分已保存的加密凭据当前无法解密，请先清除或重新填写受影响的凭据后再保存')
      }
      if (Object.keys(submittedRule.headers).length === 0) untouchedCount += 1
      else replacedCount += 1
    }

    if (untouchedCount === total) {
      if (hasSensitiveFields(candidate)) {
        throw new InvalidNetworkPreferencePatch('已有加密凭据当前无法解密，请先清除或重新填写受影响的凭据后再保存新的凭据')
      }
      return { preserveEnvelope: unresolved.envelope, nextUnresolved: unresolved }
    }
    if (replacedCount === total) {
      return { preserveEnvelope: null, nextUnresolved: null }
    }
    throw new InvalidNetworkPreferencePatch('多条已保存的加密凭据当前无法解密，请先在网络设置中清除无法读取的凭据后再重新配置')
  }

  private serializePayload(
    mode: DomesticRouting,
    normalized: MediaNetworkOptions,
    preservedEnvelope: PersistedProtectedSecrets | null,
  ): string {
    let record: Record<string, unknown>
    if (preservedEnvelope) {
      record = {
        version: 2,
        domesticRouting: mode,
        media: normalized,
        protectedSecrets: preservedEnvelope,
      }
    } else if (hasSensitiveFields(normalized)) {
      if (!protectionUsable(this.protection)) {
        this.recordIssue({ stage: 'encrypt', reason: 'backend-unavailable' })
        throw new InvalidNetworkPreferencePatch('当前系统加密保护不可用，无法安全保存含账号密码的代理或自定义请求头')
      }
      const extracted = extractSensitiveFields(normalized)
      const secretPayload = JSON.stringify({
        version: 1,
        ...(extracted.proxyKeys.length > 0 ? { proxyUrls: extracted.proxyUrls } : {}),
        ...(extracted.headerOrigins.length > 0 ? { sourceRuleHeaders: extracted.sourceRuleHeaders } : {}),
      })
      if (Buffer.byteLength(secretPayload, 'utf8') > MAX_PROTECTED_SECRETS_PLAINTEXT_BYTES) {
        this.recordIssue({ stage: 'encrypt', reason: 'secrets-too-large' })
        throw new InvalidNetworkPreferencePatch('网络凭据配置超过大小限制')
      }
      let encrypted: Buffer
      try {
        encrypted = this.protection.encryptString(secretPayload)
      } catch (error) {
        this.recordIssue({ stage: 'encrypt', reason: 'encrypt-failed', ...errnoMetadata(error) })
        throw new InvalidNetworkPreferencePatch('系统加密网络凭据失败，原配置已保留')
      }
      if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
        this.recordIssue({ stage: 'encrypt', reason: 'encrypt-failed' })
        throw new InvalidNetworkPreferencePatch('系统加密网络凭据失败，原配置已保留')
      }
      const envelope: PersistedProtectedSecrets = {
        schemaVersion: 1,
        ciphertext: encrypted.toString('base64'),
        proxyKeys: extracted.proxyKeys,
        headerOrigins: extracted.headerOrigins,
      }
      record = {
        version: 2,
        domesticRouting: mode,
        media: extracted.publicMedia,
        protectedSecrets: envelope,
      }
    } else {
      record = {
        version: 2,
        domesticRouting: mode,
        media: normalized,
      }
    }

    const serialized = JSON.stringify(record) + '\n'
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PREFERENCES_BYTES) {
      this.recordIssue({ stage: 'write', reason: 'file-too-large' })
      throw new InvalidNetworkPreferencePatch('网络配置超过大小限制')
    }
    return serialized
  }

  private async commitSerializedToDisk(serialized: string, expectedExistingIdentity?: FileIdentity): Promise<void> {
    const root = resolve(this.directory)
    await fsp.mkdir(root, { recursive: true, mode: 0o700 })
    assertRegularPath(root, true)
    const rootStat = await fsp.lstat(root, { bigint: true })
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('网络配置目录无效')

    const finalPath = containedPath(root, join(root, PREFERENCES_FILE))
    const verifyFinalTarget = async (): Promise<void> => {
      try {
        const stat = await fsp.lstat(finalPath, { bigint: true })
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
          throw new Error('网络配置文件目标无效')
        }
        if (expectedExistingIdentity && !sameIdentity(expectedExistingIdentity, stat)) {
          throw new Error('网络配置文件已被并发修改')
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (expectedExistingIdentity) throw new Error('网络配置文件已不存在')
          return
        }
        throw error
      }
    }
    await verifyFinalTarget()

    const temporary = containedPath(root, join(root, `.network-preferences-${randomUUID()}.tmp`))
    let handle: fsp.FileHandle | undefined
    let tempStat: fs.BigIntStats | undefined
    let renamed = false
    try {
      handle = await fsp.open(temporary, 'wx', 0o600)
      tempStat = await handle.stat({ bigint: true })
      if (!tempStat.isFile() || tempStat.nlink !== 1n) throw new Error('网络配置临时文件无效')
      if (process.platform !== 'win32' && (Number(tempStat.mode) & 0o077) !== 0) {
        await handle.chmod(0o600)
      }
      await handle.writeFile(serialized, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined

      for (let attempt = 0; ; attempt += 1) {
        const currentRoot = await fsp.lstat(root, { bigint: true })
        if (currentRoot.isSymbolicLink() || !currentRoot.isDirectory()
          || currentRoot.dev !== rootStat.dev || currentRoot.ino !== rootStat.ino) {
          throw new Error('网络配置目录已变更')
        }
        containedPath(root, temporary)
        containedPath(root, finalPath)
        const currentTemp = await fsp.lstat(temporary, { bigint: true })
        if (currentTemp.isSymbolicLink() || !currentTemp.isFile() || currentTemp.nlink !== 1n
          || currentTemp.dev !== tempStat.dev || currentTemp.ino !== tempStat.ino) {
          throw new Error('网络配置临时文件已变更')
        }
        await verifyFinalTarget()
        try {
          await fsp.rename(temporary, finalPath)
          renamed = true
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          const delay = RENAME_RETRY_DELAYS_MS[attempt]
          if (delay !== undefined && code !== undefined && RETRYABLE_FS_CODES.has(code)) {
            await new Promise<void>(resolveTimer => setTimeout(resolveTimer, delay))
            continue
          }
          throw error
        }
      }
    } finally {
      if (handle) {
        await handle.close().catch(() => {})
      }
      if (!renamed && tempStat) {
        try {
          containedPath(root, temporary)
          const current = await fsp.lstat(temporary, { bigint: true })
          if (!current.isSymbolicLink() && current.isFile() && current.dev === tempStat.dev && current.ino === tempStat.ino) {
            await fsp.rm(temporary, { force: true })
          }
        } catch { /* Best-effort temp cleanup must not mask the write error. */ }
      }
    }
  }

  private write(
    action: { kind: 'set'; mode: DomesticRouting; requestedMedia?: MediaNetworkOptions } | { kind: 'patch'; requested: NetworkPreferencePatch },
  ): Promise<NetworkPreferenceState> {
    const work = this.writes.then(async () => {
      const explicitReset = action.kind === 'patch' && action.requested.resetUnavailableCredentials === true
      if (this.loadDegradedReason === 'read-error') {
        await this.tryRecoverFromReadError()
      }
      if (this.loadDegradedReason === 'read-error') {
        throw new InvalidNetworkPreferencePatch('原网络配置文件暂时无法读取，为避免覆盖原有配置已阻止本次保存，请稍后重试')
      }
      if (this.loadDegradedReason === 'unsafe' && !explicitReset) {
        throw new InvalidNetworkPreferencePatch('原网络配置文件状态异常，为避免覆盖原有配置已阻止本次保存')
      }

      const mode = action.kind === 'set' ? action.mode : (action.requested.domesticRouting ?? this.mode)
      const nextMedia: MediaNetworkOptions = action.kind === 'set'
        ? (action.requestedMedia ?? this.media)
        : (() => {
            const merged = { ...this.media, ...action.requested.media }
            if (action.requested.sourceRules) {
              merged.sourceRules = applySourceRuleChanges(merged.sourceRules ?? [], action.requested.sourceRules)
            }
            return merged
          })()

      const candidate: MediaNetworkOptions = structuredClone(nextMedia)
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
      const { preserveEnvelope, nextUnresolved } = this.resolveUnresolvedPlan(action, normalized)
      const allowEmptyCustom = Boolean(preserveEnvelope?.proxyKeys.includes('proxyUrl'))
      if (!isDomesticRouting(mode) || !validateMediaWithOptionalCustomPlaceholder(normalized, allowEmptyCustom)) {
        throw new InvalidNetworkPreferencePatch('Invalid network preferences')
      }

      const serialized = this.serializePayload(mode, normalized, preserveEnvelope)
      try {
        await this.commitSerializedToDisk(serialized)
      } catch (error) {
        this.recordIssue({ stage: 'write', reason: 'write-failed', ...errnoMetadata(error) })
        throw error
      }
      this.mode = mode
      this.media = structuredClone(normalized)
      this.unresolvedSecrets = nextUnresolved
      this.loadDegradedReason = null
      if (!nextUnresolved) this.issue = undefined
      this.writeGeneration += 1
      this.policy?.invalidate()
      try { this.onChanged?.() } catch { /* Observers cannot invalidate a saved preference. */ }
      return this.buildState()
    })
    this.writes = work.catch(() => {})
    return work
  }
}
