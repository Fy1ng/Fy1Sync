import path from 'node:path'
import {
  OPEN_PLUGIN_API_VERSION,
  OPEN_PLUGIN_SCHEMA_VERSION,
  type PluginManifest,
} from '../../packages/plugin-sdk'

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]{1,32})?$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export class PluginManifestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PluginManifestError'
  }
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
  if (typeof obj.version !== 'string' || !SEMVER_RE.test(obj.version)) {
    throw new PluginManifestError('invalid-manifest', '插件版本号必须符合 SemVer 格式 (如 1.0.0)')
  }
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

  if (!backend && !frontend && (!styles || styles.length === 0)) {
    throw new PluginManifestError('invalid-manifest', '插件清单至少需要声明 backend、frontend 或 styles 之一')
  }

  return {
    schemaVersion: OPEN_PLUGIN_SCHEMA_VERSION,
    apiVersion: OPEN_PLUGIN_API_VERSION,
    id: obj.id,
    name,
    version: obj.version,
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(homepage ? { homepage } : {}),
    ...(license ? { license } : {}),
    ...(backend ? { backend } : {}),
    ...(frontend ? { frontend } : {}),
    ...(styles && styles.length > 0 ? { styles } : {}),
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
