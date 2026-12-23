import path from 'node:path'
import {
  isValidPluginPlatformId,
  OPEN_PLUGIN_API_VERSION,
  OPEN_PLUGIN_SCHEMA_VERSION,
  PLUGIN_PLATFORM_CAPABILITIES,
  type PluginManifest,
  type PluginManifestPlatform,
  type PluginPlatformCapability,
} from '../../packages/plugin-sdk'

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const HOST_PATTERN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const CAPABILITY_NAME_RE = /^[a-z][a-z0-9._-]{1,47}$/
const PLATFORM_CAPABILITY_SET: ReadonlySet<string> = new Set(PLUGIN_PLATFORM_CAPABILITIES)

export class PluginManifestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PluginManifestError'
  }
}

export interface ParsedPluginSemver {
  readonly major: bigint
  readonly minor: bigint
  readonly patch: bigint
  readonly prerelease: readonly string[]
}

/** Parse a plugin SemVer string matching `parsePluginManifest` rules (strict SemVer 2.0.0 without build metadata). */
export function parsePluginSemver(value: unknown): ParsedPluginSemver | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const match = SEMVER_RE.exec(value)
  if (!match) return null
  const prereleaseRaw = match[4]
  if (prereleaseRaw !== undefined && prereleaseRaw.length > 32) return null
  const prerelease = prereleaseRaw ? prereleaseRaw.split('.') : []
  if (prerelease.some(part => /^0[0-9]+$/.test(part))) return null
  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    prerelease,
  }
}

/** SemVer 2.0.0 precedence comparison for plugin versions. Returns -1, 0, or 1. */
export function comparePluginSemver(left: string, right: string): -1 | 0 | 1 {
  const a = parsePluginSemver(left)
  const b = parsePluginSemver(right)
  if (!a || !b) {
    throw new PluginManifestError('invalid-manifest', `插件版本号无效: ${!a ? left : right}`)
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 || bPre.length === 0) {
    if (aPre.length === bPre.length) return 0
    return aPre.length > 0 ? -1 : 1
  }
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const x = aPre[i]
    const y = bPre[i]
    if (x === y) continue
    if (x === undefined) return -1
    if (y === undefined) return 1
    const numX = /^[0-9]+$/.test(x)
    const numY = /^[0-9]+$/.test(y)
    if (numX !== numY) return numX ? -1 : 1
    if (numX) {
      const bx = BigInt(x)
      const by = BigInt(y)
      if (bx !== by) return bx < by ? -1 : 1
      continue
    }
    return x < y ? -1 : 1
  }
  return 0
}

/** Normalize and validate a relative POSIX asset path inside a plugin root directory. */
export function normalizePluginRelativePath(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${fieldName} 必须是字符串`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${fieldName} 路径无效`)
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.includes('\\') || trimmed.includes(':')) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${fieldName} 必须是相对 POSIX 路径`)
  }
  const segments = trimmed.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${fieldName} 不允许包含越界路径段`)
  }
  return segments.join('/')
}

/** Resolve a relative asset path strictly inside `rootDir`. Returns null if it escapes. */
export function resolveInsidePluginRoot(rootDir: string, relativePath: string): string | null {
  try {
    const normalized = normalizePluginRelativePath(relativePath, 'path')
    const base = path.resolve(rootDir)
    const full = path.resolve(base, normalized)
    const rel = path.relative(base, full)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return full
  } catch {
    return null
  }
}

function readOptionalText(raw: unknown, field: string, maxLen: number): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${field} 格式无效`)
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if ([...trimmed].length > maxLen) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${field} 超过长度上限`)
  }
  return trimmed
}

function parseHostPatternList(raw: unknown, field: string, maxItems: number): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new PluginManifestError('invalid-manifest', `插件清单字段 ${field} 必须是最多 ${maxItems} 项的数组`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || CONTROL_CHAR_RE.test(item)) {
      throw new PluginManifestError('invalid-manifest', `插件清单字段 ${field} 包含无效域名项`)
    }
    const normalized = item.trim().toLowerCase()
    if (!normalized || normalized.length > 253 || !HOST_PATTERN_RE.test(normalized)) {
      throw new PluginManifestError('invalid-manifest', `插件清单字段 ${field} 域名格式无效: ${item}`)
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

function parseManifestPlatforms(raw: unknown): PluginManifestPlatform[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 16) {
    throw new PluginManifestError('invalid-manifest', '插件清单字段 platforms 必须是最多 16 项的数组')
  }
  const seenIds = new Set<string>()
  const out: PluginManifestPlatform[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PluginManifestError('invalid-manifest', '插件清单 platforms 中的每一项都必须是对象')
    }
    const rec = item as Record<string, unknown>
    if (!isValidPluginPlatformId(rec.id)) {
      throw new PluginManifestError('invalid-manifest', `插件声明的平台 ID 无效或使用了保留名: ${String(rec.id)}`)
    }
    if (seenIds.has(rec.id)) {
      throw new PluginManifestError('invalid-manifest', `插件清单重复声明了平台 ID: ${rec.id}`)
    }
    seenIds.add(rec.id)
    const label = readOptionalText(rec.label, `platforms[${rec.id}].label`, 40)
    if (!label) {
      throw new PluginManifestError('invalid-manifest', `插件声明的平台 ${rec.id} 缺少名称 label`)
    }
    const domains = parseHostPatternList(rec.domains, `platforms[${rec.id}].domains`, 32)
    const mediaHosts = parseHostPatternList(rec.mediaHosts, `platforms[${rec.id}].mediaHosts`, 32)
    const socketHosts = parseHostPatternList(rec.socketHosts, `platforms[${rec.id}].socketHosts`, 32)
    let referer: string | undefined
    if (rec.referer !== undefined) {
      const rawRef = readOptionalText(rec.referer, `platforms[${rec.id}].referer`, 256)
      if (rawRef) {
        let parsedRef: URL
        try {
          parsedRef = new URL(rawRef)
        } catch {
          throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 的 referer 必须是有效的 http/https 链接`)
        }
        if (parsedRef.protocol !== 'https:' && parsedRef.protocol !== 'http:') {
          throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 的 referer 仅支持 http/https 协议`)
        }
        referer = parsedRef.href
      }
    }
    let capabilities: PluginPlatformCapability[] | undefined
    if (rec.capabilities !== undefined) {
      if (!Array.isArray(rec.capabilities) || rec.capabilities.length > PLUGIN_PLATFORM_CAPABILITIES.length) {
        throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 的 capabilities 格式无效`)
      }
      const capSeen = new Set<PluginPlatformCapability>()
      capabilities = []
      for (const cap of rec.capabilities) {
        if (typeof cap !== 'string' || !PLATFORM_CAPABILITY_SET.has(cap)) {
          throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 声明了不支持的能力: ${String(cap)}`)
        }
        const typed = cap as PluginPlatformCapability
        if (!capSeen.has(typed)) {
          capSeen.add(typed)
          capabilities.push(typed)
        }
      }
    }
    if (rec.supportsRoomId !== undefined && typeof rec.supportsRoomId !== 'boolean') {
      throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 的 supportsRoomId 必须是布尔值`)
    }
    if (rec.isFallback !== undefined && typeof rec.isFallback !== 'boolean') {
      throw new PluginManifestError('invalid-manifest', `平台 ${rec.id} 的 isFallback 必须是布尔值`)
    }
    out.push({
      id: rec.id,
      label,
      ...(domains && domains.length > 0 ? { domains } : {}),
      ...(mediaHosts && mediaHosts.length > 0 ? { mediaHosts } : {}),
      ...(socketHosts && socketHosts.length > 0 ? { socketHosts } : {}),
      ...(referer ? { referer } : {}),
      ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
      ...(rec.supportsRoomId !== undefined ? { supportsRoomId: rec.supportsRoomId } : {}),
      ...(rec.isFallback ? { isFallback: true } : {}),
    })
  }
  return out
}

function parseHostCapabilities(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new PluginManifestError('invalid-manifest', '插件清单字段 hostCapabilities 必须是最多 32 项的数组')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !CAPABILITY_NAME_RE.test(item.trim())) {
      throw new PluginManifestError('invalid-manifest', `插件清单 hostCapabilities 包含无效能力标识: ${String(item)}`)
    }
    const normalized = item.trim()
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

export function parsePluginManifest(raw: unknown): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PluginManifestError('invalid-manifest', 'plugin.json 必须是 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== OPEN_PLUGIN_SCHEMA_VERSION) {
    throw new PluginManifestError('invalid-manifest', `不支持的插件清单版本: ${String(obj.schemaVersion)}`)
  }
  if (obj.apiVersion !== undefined && obj.apiVersion !== OPEN_PLUGIN_API_VERSION) {
    throw new PluginManifestError('invalid-manifest', `不支持的插件 API 版本: ${String(obj.apiVersion)}`)
  }
  if (typeof obj.id !== 'string' || !PLUGIN_ID_RE.test(obj.id)) {
    throw new PluginManifestError('invalid-manifest', '插件 ID 无效，仅允许小写字母、数字和 . _ -')
  }
  const name = readOptionalText(obj.name, 'name', 64)
  if (!name) {
    throw new PluginManifestError('invalid-manifest', '插件名称不能为空')
  }
  if (!parsePluginSemver(obj.version)) {
    throw new PluginManifestError('invalid-manifest', '插件版本号必须符合 SemVer 格式 (如 1.0.0)')
  }
  const version = obj.version as string
  const description = readOptionalText(obj.description, 'description', 256)
  const author = readOptionalText(obj.author, 'author', 64)
  const license = readOptionalText(obj.license, 'license', 64)
  let homepage: string | undefined
  if (obj.homepage !== undefined) {
    const rawHomepage = readOptionalText(obj.homepage, 'homepage', 256)
    if (rawHomepage) {
      let parsedUrl: URL
      try {
        parsedUrl = new URL(rawHomepage)
      } catch {
        throw new PluginManifestError('invalid-manifest', '插件清单字段 homepage 必须是有效的 http/https 链接')
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new PluginManifestError('invalid-manifest', '插件清单字段 homepage 仅支持 http/https 协议')
      }
      homepage = parsedUrl.href
    }
  }

  let backend: string | undefined
  if (obj.backend !== undefined) {
    backend = normalizePluginRelativePath(obj.backend, 'backend')
    if (!/\.(?:mjs|js|cjs)$/i.test(backend)) {
      throw new PluginManifestError('invalid-manifest', '后端入口仅支持 .mjs / .js / .cjs 文件')
    }
  }

  let frontend: string | undefined
  if (obj.frontend !== undefined) {
    frontend = normalizePluginRelativePath(obj.frontend, 'frontend')
    if (!/\.(?:mjs|js)$/i.test(frontend)) {
      throw new PluginManifestError('invalid-manifest', '前端入口仅支持 .mjs / .js 模块文件')
    }
  }

  let styles: string[] | undefined
  if (obj.styles !== undefined) {
    if (!Array.isArray(obj.styles) || obj.styles.length > 16) {
      throw new PluginManifestError('invalid-manifest', 'styles 字段必须是最多 16 项的数组')
    }
    const seen = new Set<string>()
    styles = []
    for (const item of obj.styles) {
      const normalized = normalizePluginRelativePath(item, 'styles')
      if (!/\.css$/i.test(normalized)) {
        throw new PluginManifestError('invalid-manifest', `样式文件必须是 .css: ${normalized}`)
      }
      if (!seen.has(normalized)) {
        seen.add(normalized)
        styles.push(normalized)
      }
    }
  }

  const platforms = parseManifestPlatforms(obj.platforms)
  const hostCapabilities = parseHostCapabilities(obj.hostCapabilities)

  if (!backend && !frontend && (!styles || styles.length === 0)) {
    throw new PluginManifestError('invalid-manifest', '插件清单至少需要声明 backend、frontend 或 styles 之一')
  }

  return {
    schemaVersion: OPEN_PLUGIN_SCHEMA_VERSION,
    apiVersion: OPEN_PLUGIN_API_VERSION,
    id: obj.id,
    name,
    version,
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(homepage ? { homepage } : {}),
    ...(license ? { license } : {}),
    ...(backend ? { backend } : {}),
    ...(frontend ? { frontend } : {}),
    ...(styles && styles.length > 0 ? { styles } : {}),
    ...(platforms && platforms.length > 0 ? { platforms } : {}),
    ...(hostCapabilities && hostCapabilities.length > 0 ? { hostCapabilities } : {}),
  }
}

const MIME_BY_EXT: Record<string, string> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
}

export function mimeTypeForPluginAsset(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}
