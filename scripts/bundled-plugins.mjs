import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, inflateRawSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')

const defaultRepoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))

export const BUNDLED_PLUGINS_CONFIG_REL = 'packaging/bundled-plugins.json'
export const BUNDLED_CONFIG_SCHEMA_VERSION = 1
export const BUNDLED_MANIFEST_SCHEMA_VERSION = 1

/** Hardcoded denylist so pilot/experimental plugins can never enter official release bundles. */
export const FORBIDDEN_BUNDLED_SLUGS = new Set(['douyu-ex-pilot'])
export const FORBIDDEN_BUNDLED_IDS = new Set(['fy1.douyu-ex-pilot'])

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]{1,32})?$/
const SHA256_RE = /^[a-f0-9]{64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_ENTRY_COUNT = 1024

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function normalizePosixPath(raw) {
  return String(raw).replaceAll('\\', '/').replace(/^\//, '')
}

function normalizeZipRelativePath(raw, label) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ZIP path in ${label}: expected string`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid ZIP path in ${label}: "${raw}"`)
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.includes('\\') || trimmed.includes(':')) {
    throw new Error(`Invalid ZIP path in ${label}: must be a relative POSIX path ("${raw}")`)
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /[<>:"|?*]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ') || WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new Error(`Invalid ZIP path segment in ${label}: "${raw}"`)
    }
  }
  return segments.join('/')
}

/**
 * Returns the matched forbidden bundled plugin slug if `relativePath` references one
 * anywhere in its path (case-insensitively), or `null` otherwise.
 */
export function containsForbiddenBundledSlug(relativePath) {
  const normalized = normalizePosixPath(relativePath).toLowerCase()
  for (const forbidden of FORBIDDEN_BUNDLED_SLUGS) {
    if (normalized.includes(forbidden)) return forbidden
  }
  return null
}

function assertAllowedSlug(rawSlug, sourceLabel) {
  if (typeof rawSlug !== 'string') {
    throw new Error(`Invalid bundled plugin slug in ${sourceLabel}: expected string, got ${typeof rawSlug}`)
  }
  if (rawSlug !== rawSlug.trim() || rawSlug.length === 0 || CONTROL_CHAR_RE.test(rawSlug)) {
    throw new Error(`Invalid bundled plugin slug in ${sourceLabel}: "${rawSlug}"`)
  }
  if (rawSlug.includes('/') || rawSlug.includes('\\') || rawSlug.includes('..') || rawSlug.includes(':')) {
    throw new Error(`Bundled plugin slug in ${sourceLabel} must not contain path traversal or separators: "${rawSlug}"`)
  }
  if (FORBIDDEN_BUNDLED_SLUGS.has(rawSlug.toLowerCase())) {
    throw new Error(`Forbidden bundled plugin slug "${rawSlug}" in ${sourceLabel}: official release bundles must never include it`)
  }
  if (!SLUG_RE.test(rawSlug)) {
    throw new Error(`Invalid bundled plugin slug "${rawSlug}" in ${sourceLabel}: must match ${SLUG_RE}`)
  }
  return rawSlug
}

function assertAllowedPluginId(rawId, sourceLabel) {
  if (typeof rawId !== 'string' || !PLUGIN_ID_RE.test(rawId)) {
    throw new Error(`Invalid plugin.json id in ${sourceLabel}: "${String(rawId)}"`)
  }
  if (FORBIDDEN_BUNDLED_IDS.has(rawId.toLowerCase())) {
    throw new Error(`Forbidden bundled plugin id "${rawId}" in ${sourceLabel}: official release bundles must never include it`)
  }
  return rawId
}

/**
 * Load and strictly validate `packaging/bundled-plugins.json`.
 * Rejects invalid schema, non-array plugins, invalid slugs, path traversal,
 * duplicate slugs, and any hardcoded forbidden slug (e.g. `douyu-ex-pilot`).
 */
export function loadBundledPluginConfig(rootDir = defaultRepoRoot, configPath) {
  const resolvedRoot = path.resolve(rootDir ?? defaultRepoRoot)
  const resolvedConfigPath = configPath
    ? path.resolve(configPath)
    : path.join(resolvedRoot, 'packaging', 'bundled-plugins.json')

  let parsed
  try {
    parsed = JSON.parse(readFileSync(resolvedConfigPath, 'utf8'))
  } catch (error) {
    throw new Error(`Failed to read bundled plugins config (${resolvedConfigPath}): ${error.message}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid bundled plugins config (${resolvedConfigPath}): expected JSON object`)
  }
  if (parsed.schemaVersion !== BUNDLED_CONFIG_SCHEMA_VERSION) {
    throw new Error(`Unsupported bundled plugins config schemaVersion in ${resolvedConfigPath}: expected ${BUNDLED_CONFIG_SCHEMA_VERSION}, got ${String(parsed.schemaVersion)}`)
  }
  if (!Array.isArray(parsed.plugins)) {
    throw new Error(`Invalid bundled plugins config (${resolvedConfigPath}): "plugins" must be an array of slugs`)
  }

  const seen = new Set()
  const plugins = []
  for (const item of parsed.plugins) {
    const slug = assertAllowedSlug(item, resolvedConfigPath)
    if (seen.has(slug)) {
      throw new Error(`Duplicate bundled plugin slug "${slug}" in ${resolvedConfigPath}`)
    }
    seen.add(slug)
    plugins.push(slug)
  }

  return {
    schemaVersion: BUNDLED_CONFIG_SCHEMA_VERSION,
    plugins,
    configPath: resolvedConfigPath,
  }
}

/**
 * Return the exact Set of allowed ASAR entry paths under `plugins/`
 * (`plugins`, `plugins/manifest.json`, and each `plugins/<slug>.fy`) derived
 * from `packaging/bundled-plugins.json`.
 */
export function expectedAsarBundledPluginPaths(rootDir = defaultRepoRoot, configPath) {
  const config = loadBundledPluginConfig(rootDir, configPath)
  const allowed = new Set(['plugins', 'plugins/manifest.json'])
  for (const slug of config.plugins) {
    allowed.add(`plugins/${slug}.fy`)
  }
  return allowed
}

/**
 * Fully inspect and verify a `.fy` ZIP archive buffer in memory:
 * enforces ZIP structure, EOCD/CD/local headers, symlink & path-traversal rejection,
 * decompression bounds, CRC32 on every entry, valid root `plugin.json`,
 * declared entry file existence, and forbidden plugin ID guard.
 */
export function inspectFyArchiveBuffer(archive, label = 'plugin.fy') {
  if (!Buffer.isBuffer(archive) || archive.length < 22 || archive.length > MAX_ARCHIVE_BYTES) {
    throw new Error(`Invalid .fy archive (${label}): buffer size out of bounds`)
  }

  let eocdOffset = -1
  const minOffset = Math.max(0, archive.length - 22 - 65535)
  for (let offset = archive.length - 22; offset >= minOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) === EOCD_SIG && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid .fy archive (${label}): ZIP EOCD header not found`)
  }

  const diskNum = archive.readUInt16LE(eocdOffset + 4)
  const cdDisk = archive.readUInt16LE(eocdOffset + 6)
  const entryCount = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error(`Invalid .fy archive (${label}): empty, multi-disk, or ZIP64 archives are not allowed`)
  }
  if (entryCount > MAX_ENTRY_COUNT) {
    throw new Error(`Invalid .fy archive (${label}): entry count ${entryCount} exceeds limit (${MAX_ENTRY_COUNT})`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error(`Invalid .fy archive (${label}): central directory out of bounds`)
  }

  const seenLower = new Set()
  const dirPrefixes = new Set()
  const filePathsLower = new Set()
  const exactFilePaths = new Set()
  let manifestBuffer = null
  let totalUncompressed = 0
  let cursor = cdOffset

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error(`Invalid .fy archive (${label}): truncated central directory entry`)
    }
    if (archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error(`Invalid .fy archive (${label}): bad central directory signature`)
    }
    const versionMadeBy = archive.readUInt16LE(cursor + 4)
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const expectedCrc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const externalAttr = archive.readUInt32LE(cursor + 38)
    const localOffset = archive.readUInt32LE(cursor + 42)

    const nameStart = cursor + 46
    const nextCursor = nameStart + nameLen + extraLen + commentLen
    if (nextCursor > cdOffset + cdSize) {
      throw new Error(`Invalid .fy archive (${label}): central directory filename out of bounds`)
    }
    const rawName = archive.subarray(nameStart, nameStart + nameLen).toString('utf8')
    cursor = nextCursor

    if (flags & 0x0001) {
      throw new Error(`Invalid .fy archive (${label}): encrypted entries are not allowed`)
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`Invalid .fy archive (${label}): unsupported compression method ${method}`)
    }
    const hostOs = versionMadeBy >> 8
    const unixMode = (externalAttr >>> 16) & 0xf000
    if (hostOs === 3 && unixMode === 0xa000) {
      throw new Error(`Invalid .fy archive (${label}): symlinks are forbidden (${rawName})`)
    }

    if (rawName.endsWith('/')) {
      if (rawName === '/' || rawName === './') continue
      const relDir = normalizeZipRelativePath(rawName.replace(/\/+$/, ''), label)
      const parts = relDir.split('/')
      for (let depth = 1; depth <= parts.length; depth += 1) {
        const prefixLower = parts.slice(0, depth).join('/').toLowerCase()
        if (filePathsLower.has(prefixLower)) {
          throw new Error(`Invalid .fy archive (${label}): directory collides with file "${relDir}"`)
        }
        dirPrefixes.add(prefixLower)
      }
      continue
    }

    const relPath = normalizeZipRelativePath(rawName, label)
    const lower = relPath.toLowerCase()
    if (seenLower.has(lower) || dirPrefixes.has(lower)) {
      throw new Error(`Invalid .fy archive (${label}): duplicate or colliding entry "${relPath}"`)
    }
    seenLower.add(lower)
    filePathsLower.add(lower)
    exactFilePaths.add(relPath)

    const parts = relPath.split('/')
    for (let depth = 1; depth < parts.length; depth += 1) {
      const parentLower = parts.slice(0, depth).join('/').toLowerCase()
      if (filePathsLower.has(parentLower)) {
        throw new Error(`Invalid .fy archive (${label}): file collides with directory "${relPath}"`)
      }
      dirPrefixes.add(parentLower)
    }

    if (uncompressedSize > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`Invalid .fy archive (${label}): file "${relPath}" exceeds size limit`)
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error(`Invalid .fy archive (${label}): total uncompressed size exceeds limit`)
    }

    if (localOffset + 30 > cdOffset || archive.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new Error(`Invalid .fy archive (${label}): invalid local file header for "${relPath}"`)
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26)
    const localExtraLen = archive.readUInt16LE(localOffset + 28)
    if (localOffset + 30 + localNameLen > cdOffset) {
      throw new Error(`Invalid .fy archive (${label}): local file header name out of bounds for "${relPath}"`)
    }
    const localRawName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8')
    if (localRawName !== rawName) {
      throw new Error(`Invalid .fy archive (${label}): local file header name "${localRawName}" mismatches central directory "${rawName}"`)
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) {
      throw new Error(`Invalid .fy archive (${label}): compressed payload out of bounds for "${relPath}"`)
    }

    const compressedSlice = archive.subarray(dataStart, dataEnd)
    let content
    if (method === 0) {
      if (compressedSlice.length !== uncompressedSize) {
        throw new Error(`Invalid .fy archive (${label}): stored entry size mismatch for "${relPath}"`)
      }
      content = compressedSlice
    } else {
      try {
        content = inflateRawSync(compressedSlice, { maxOutputLength: MAX_SINGLE_FILE_BYTES })
      } catch (error) {
        throw new Error(`Invalid .fy archive (${label}): failed to inflate "${relPath}": ${error.message}`)
      }
      if (content.length !== uncompressedSize) {
        throw new Error(`Invalid .fy archive (${label}): inflated size mismatch for "${relPath}"`)
      }
    }

    if ((crc32(content) >>> 0) !== expectedCrc) {
      throw new Error(`Invalid .fy archive (${label}): CRC32 mismatch for "${relPath}"`)
    }

    if (relPath === 'plugin.json') {
      if (content.length > MAX_MANIFEST_BYTES) {
        throw new Error(`Invalid .fy archive (${label}): plugin.json exceeds size limit`)
      }
      manifestBuffer = content
    }
  }

  if (!manifestBuffer) {
    throw new Error(`Invalid .fy archive (${label}): missing root plugin.json`)
  }

  let manifest
  try {
    manifest = JSON.parse(manifestBuffer.toString('utf8'))
  } catch (error) {
    throw new Error(`Invalid .fy archive (${label}): plugin.json is not valid JSON (${error.message})`)
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`Invalid .fy archive (${label}): plugin.json must be a JSON object`)
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Invalid .fy archive (${label}): unsupported plugin.json schemaVersion "${String(manifest.schemaVersion)}"`)
  }
  const id = assertAllowedPluginId(manifest.id, label)
  if (typeof manifest.name !== 'string' || CONTROL_CHAR_RE.test(manifest.name) || manifest.name.trim().length === 0 || [...manifest.name.trim()].length > 64) {
    throw new Error(`Invalid .fy archive (${label}): invalid plugin.json name`)
  }
  const name = manifest.name.trim()
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    throw new Error(`Invalid .fy archive (${label}): invalid plugin.json version "${String(manifest.version)}"`)
  }

  const declared = []
  if (manifest.backend !== undefined) declared.push(normalizeZipRelativePath(manifest.backend, `${label}#backend`))
  if (manifest.frontend !== undefined) declared.push(normalizeZipRelativePath(manifest.frontend, `${label}#frontend`))
  if (manifest.styles !== undefined) {
    if (!Array.isArray(manifest.styles)) {
      throw new Error(`Invalid .fy archive (${label}): plugin.json styles must be an array`)
    }
    for (const stylePath of manifest.styles) {
      declared.push(normalizeZipRelativePath(stylePath, `${label}#styles`))
    }
  }
  if (declared.length === 0) {
    throw new Error(`Invalid .fy archive (${label}): plugin.json must declare at least one of backend, frontend, or styles`)
  }
  for (const entryPath of declared) {
    if (!exactFilePaths.has(entryPath)) {
      throw new Error(`Invalid .fy archive (${label}): missing declared entry "${entryPath}"`)
    }
  }

  return {
    manifest: { ...manifest, id, name, version: manifest.version },
    files: [...exactFilePaths].sort(),
    sha256: sha256Hex(archive),
    bytes: archive.length,
  }
}

/**
 * Build a validated bundled `manifest.json` object from an ordered list of `{ slug, buffer }` items.
 * Enforces unique slugs, unique IDs, forbidden guards, and full internal ZIP inspection.
 */
export function buildBundledManifest(items, sourceLabel = 'bundled-plugins') {
  const seenSlugs = new Set()
  const seenIds = new Set()
  const plugins = []
  let totalBytes = 0

  for (const item of items) {
    const slug = assertAllowedSlug(item.slug, sourceLabel)
    if (seenSlugs.has(slug)) {
      throw new Error(`Duplicate bundled plugin slug "${slug}" in ${sourceLabel}`)
    }
    seenSlugs.add(slug)

    const inspected = inspectFyArchiveBuffer(item.buffer, `${slug}.fy`)
    if (seenIds.has(inspected.manifest.id)) {
      throw new Error(`Duplicate bundled plugin id "${inspected.manifest.id}" detected in "${slug}.fy"`)
    }
    seenIds.add(inspected.manifest.id)

    totalBytes += inspected.bytes
    plugins.push({
      slug,
      id: inspected.manifest.id,
      name: inspected.manifest.name,
      version: inspected.manifest.version,
      file: `${slug}.fy`,
      sha256: inspected.sha256,
      bytes: inspected.bytes,
    })
  }

  return {
    manifest: {
      schemaVersion: BUNDLED_MANIFEST_SCHEMA_VERSION,
      plugins,
    },
    totalBytes,
  }
}

/**
 * Validate a parsed `plugins/manifest.json` object against the configured slug list.
 */
export function validateBundledManifest(rawManifest, expectedSlugs, sourceLabel = 'plugins/manifest.json') {
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    throw new Error(`Invalid ${sourceLabel}: expected JSON object`)
  }
  if (rawManifest.schemaVersion !== BUNDLED_MANIFEST_SCHEMA_VERSION) {
    throw new Error(`Unsupported ${sourceLabel} schemaVersion: expected ${BUNDLED_MANIFEST_SCHEMA_VERSION}, got ${String(rawManifest.schemaVersion)}`)
  }
  if (!Array.isArray(rawManifest.plugins)) {
    throw new Error(`Invalid ${sourceLabel}: "plugins" must be an array`)
  }
  if (rawManifest.plugins.length !== expectedSlugs.length) {
    throw new Error(`${sourceLabel} plugin count mismatch: expected ${expectedSlugs.length}, found ${rawManifest.plugins.length}`)
  }

  const seenSlugs = new Set()
  const seenIds = new Set()
  const seenFiles = new Set()
  const entries = []

  for (let i = 0; i < rawManifest.plugins.length; i += 1) {
    const entry = rawManifest.plugins[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid ${sourceLabel} entry at index ${i}: expected object`)
    }
    const slug = assertAllowedSlug(entry.slug, `${sourceLabel}[${i}]`)
    const expectedSlug = expectedSlugs[i]
    if (slug !== expectedSlug) {
      throw new Error(`${sourceLabel} entry at index ${i} slug mismatch: expected "${expectedSlug}", got "${slug}"`)
    }
    if (seenSlugs.has(slug)) {
      throw new Error(`Duplicate slug "${slug}" in ${sourceLabel}`)
    }
    seenSlugs.add(slug)

    const id = assertAllowedPluginId(entry.id, `${sourceLabel}[${slug}]`)
    if (seenIds.has(id)) {
      throw new Error(`Duplicate plugin id "${id}" in ${sourceLabel}`)
    }
    seenIds.add(id)

    if (typeof entry.name !== 'string' || CONTROL_CHAR_RE.test(entry.name) || entry.name.trim().length === 0 || entry.name !== entry.name.trim()) {
      throw new Error(`Invalid name in ${sourceLabel}[${slug}]`)
    }
    if (typeof entry.version !== 'string' || !SEMVER_RE.test(entry.version)) {
      throw new Error(`Invalid version in ${sourceLabel}[${slug}]: "${String(entry.version)}"`)
    }
    const expectedFile = `${slug}.fy`
    if (entry.file !== expectedFile) {
      throw new Error(`Invalid file in ${sourceLabel}[${slug}]: expected "${expectedFile}", got "${String(entry.file)}"`)
    }
    if (seenFiles.has(entry.file)) {
      throw new Error(`Duplicate file "${entry.file}" in ${sourceLabel}`)
    }
    seenFiles.add(entry.file)

    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`Invalid sha256 in ${sourceLabel}[${slug}]: "${String(entry.sha256)}"`)
    }
    if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > MAX_ARCHIVE_BYTES) {
      throw new Error(`Invalid bytes in ${sourceLabel}[${slug}]: ${String(entry.bytes)}`)
    }

    entries.push({
      slug,
      id,
      name: entry.name,
      version: entry.version,
      file: entry.file,
      sha256: entry.sha256,
      bytes: entry.bytes,
    })
  }

  return {
    schemaVersion: BUNDLED_MANIFEST_SCHEMA_VERSION,
    plugins: entries,
  }
}

function assertManifestEntryMatchesArchive(entry, archiveBuffer, label) {
  if (archiveBuffer.length !== entry.bytes) {
    throw new Error(`Bundled plugin byte size mismatch for ${label}: manifest=${entry.bytes}, actual=${archiveBuffer.length}`)
  }
  const actualSha = sha256Hex(archiveBuffer)
  if (actualSha !== entry.sha256) {
    throw new Error(`Bundled plugin SHA-256 mismatch for ${label}: manifest=${entry.sha256}, actual=${actualSha}`)
  }
  const inspected = inspectFyArchiveBuffer(archiveBuffer, label)
  if (inspected.manifest.id !== entry.id) {
    throw new Error(`Bundled plugin id mismatch for ${label}: manifest="${entry.id}", archive="${inspected.manifest.id}"`)
  }
  if (inspected.manifest.name !== entry.name) {
    throw new Error(`Bundled plugin name mismatch for ${label}: manifest="${entry.name}", archive="${inspected.manifest.name}"`)
  }
  if (inspected.manifest.version !== entry.version) {
    throw new Error(`Bundled plugin version mismatch for ${label}: manifest="${entry.version}", archive="${inspected.manifest.version}"`)
  }
  return inspected
}

function assertSafeOutputDir(resolvedOutputDir, resolvedRootDir) {
  const normalizedOut = path.resolve(resolvedOutputDir)
  const normalizedRoot = path.resolve(resolvedRootDir)
  const sourcePluginsDir = path.join(normalizedRoot, 'plugins')
  const parsed = path.parse(normalizedOut)
  if (normalizedOut === parsed.root || normalizedOut === normalizedRoot || normalizedOut === sourcePluginsDir) {
    throw new Error(`Refusing to clear unsafe bundled plugin outputDir: ${normalizedOut}`)
  }
}

/**
 * Build (or reuse verified prebuilt) bundled official `.fy` archives listed in
 * `packaging/bundled-plugins.json`, inspect every `.fy` archive directly,
 * and write ONLY `<slug>.fy` + `manifest.json` into a clean `outputDir`.
 */
export async function stageBundledPlugins({
  rootDir = defaultRepoRoot,
  outputDir,
  configPath,
  buildIfMissing = true,
  rebuild = true,
  pluginsDir,
  sourceDistDir,
  buildPluginImpl,
  allowedBackendPackages,
} = {}) {
  if (!outputDir || typeof outputDir !== 'string') {
    throw new Error('stageBundledPlugins requires a target outputDir')
  }
  const resolvedRootDir = path.resolve(rootDir ?? defaultRepoRoot)
  const resolvedOutputDir = path.resolve(outputDir)
  const resolvedPluginsDir = path.resolve(pluginsDir ?? path.join(resolvedRootDir, 'plugins'))
  const resolvedSourceDistDir = path.resolve(sourceDistDir ?? path.join(resolvedRootDir, 'dist', 'plugins'))
  assertSafeOutputDir(resolvedOutputDir, resolvedRootDir)

  const config = loadBundledPluginConfig(resolvedRootDir, configPath)

  let buildPluginFn = buildPluginImpl ?? null
  const getBuildPlugin = async () => {
    if (!buildPluginFn) {
      const mod = await import('./build-plugins.mjs')
      buildPluginFn = mod.buildPlugin
    }
    return buildPluginFn
  }

  const tempBuildRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-stage-'))
  try {
    const stagedArchives = []

    for (const slug of config.plugins) {
      const pluginSrcDir = path.join(resolvedPluginsDir, slug)
      const srcManifestPath = path.join(pluginSrcDir, 'plugin.json')
      const srcManifestStat = await lstat(srcManifestPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
      if (!srcManifestStat || !srcManifestStat.isFile() || srcManifestStat.isSymbolicLink()) {
        throw new Error(`Configured bundled plugin "${slug}" source manifest not found: ${srcManifestPath}`)
      }
      const srcManifest = JSON.parse(await readFile(srcManifestPath, 'utf8'))
      assertAllowedPluginId(srcManifest.id, srcManifestPath)

      let archiveBuffer = null
      let files = null

      if (!rebuild) {
        const prebuiltPath = path.join(resolvedSourceDistDir, `${slug}.fy`)
        const prebuiltStat = await lstat(prebuiltPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
        if (prebuiltStat) {
          if (!prebuiltStat.isFile() || prebuiltStat.isSymbolicLink()) {
            throw new Error(`Prebuilt bundled plugin archive must be a regular file: ${prebuiltPath}`)
          }
          const candidate = await readFile(prebuiltPath)
          const inspected = inspectFyArchiveBuffer(candidate, prebuiltPath)
          if (inspected.manifest.id !== srcManifest.id || inspected.manifest.version !== srcManifest.version) {
            throw new Error(`Prebuilt archive "${prebuiltPath}" does not match source plugin.json (${srcManifest.id}@${srcManifest.version})`)
          }
          archiveBuffer = candidate
          files = inspected.files
        } else if (!buildIfMissing) {
          throw new Error(`Prebuilt bundled plugin archive missing (and buildIfMissing=false): ${prebuiltPath}`)
        }
      }

      if (!archiveBuffer) {
        const buildPlugin = await getBuildPlugin()
        const tempOutDir = path.join(tempBuildRoot, slug)
        const tempArchivePath = path.join(tempBuildRoot, `${slug}.fy`)
        const built = await buildPlugin({
          repoRoot: resolvedRootDir,
          pluginSrcDir,
          dirName: slug,
          outDir: tempOutDir,
          archivePath: tempArchivePath,
          ...(allowedBackendPackages ? { allowedBackendPackages } : {}),
        })
        archiveBuffer = await readFile(built.archivePath)
        files = built.files
      }

      stagedArchives.push({ slug, buffer: archiveBuffer, files })
    }

    const { manifest, totalBytes } = buildBundledManifest(stagedArchives, config.configPath)

    // Write atomically only after every plugin has built and passed full inspection.
    await rm(resolvedOutputDir, { recursive: true, force: true })
    await mkdir(resolvedOutputDir, { recursive: true })
    for (const item of stagedArchives) {
      await writeFile(path.join(resolvedOutputDir, `${item.slug}.fy`), item.buffer)
    }
    const manifestPath = path.join(resolvedOutputDir, 'manifest.json')
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

    // Self-verify the staged directory before returning.
    await verifyBundledPluginsDir({
      dir: resolvedOutputDir,
      rootDir: resolvedRootDir,
      configPath: config.configPath,
    })

    const filesBySlug = new Map(stagedArchives.map(item => [item.slug, item.files]))
    const results = manifest.plugins.map(entry => ({
      id: entry.id,
      slug: entry.slug,
      dirName: entry.slug,
      archivePath: path.join(resolvedOutputDir, entry.file),
      bytes: entry.bytes,
      sha256: entry.sha256,
      files: filesBySlug.get(entry.slug) ?? [],
      manifest: entry,
    }))

    return {
      config,
      manifest,
      manifestPath,
      outputDir: resolvedOutputDir,
      totalBytes,
      results,
    }
  } finally {
    await rm(tempBuildRoot, { recursive: true, force: true })
  }
}

/**
 * Strictly verify a physical bundled plugins directory (`outputDir` or `dist/plugins`)
 * against `packaging/bundled-plugins.json`:
 * - no missing or extra files, no subdirectories, no symlinks, no forbidden slugs
 * - valid `manifest.json` matching config order and schema
 * - every `.fy` matches `manifest.json` bytes, SHA-256, and internal ZIP `plugin.json`
 */
export async function verifyBundledPluginsDir({
  dir,
  rootDir = defaultRepoRoot,
  configPath,
} = {}) {
  if (!dir || typeof dir !== 'string') {
    throw new Error('verifyBundledPluginsDir requires a directory path')
  }
  const resolvedRootDir = path.resolve(rootDir ?? defaultRepoRoot)
  const resolvedDir = path.resolve(dir)
  const config = loadBundledPluginConfig(resolvedRootDir, configPath)

  const dirStat = await lstat(resolvedDir).catch(error => {
    throw new Error(`Bundled plugins directory is missing or unreadable (${resolvedDir}): ${error.message}`)
  })
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Bundled plugins directory must be a regular directory: ${resolvedDir}`)
  }

  const dirEntries = await readdir(resolvedDir, { withFileTypes: true })
  const actualFiles = new Set()
  for (const entry of dirEntries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink is forbidden in bundled plugins directory: ${entry.name}`)
    }
    const forbidden = containsForbiddenBundledSlug(entry.name)
    if (forbidden) {
      throw new Error(`Forbidden plugin artifact "${entry.name}" found in bundled plugins directory (${resolvedDir})`)
    }
    if (entry.isDirectory()) {
      throw new Error(`Unexpected unpacked directory "${entry.name}" in bundled plugins directory (${resolvedDir})`)
    }
    if (!entry.isFile()) {
      throw new Error(`Non-regular entry "${entry.name}" in bundled plugins directory (${resolvedDir})`)
    }
    actualFiles.add(entry.name)
  }

  const expectedFiles = new Set(['manifest.json', ...config.plugins.map(slug => `${slug}.fy`)])
  for (const actual of actualFiles) {
    if (!expectedFiles.has(actual)) {
      throw new Error(`Unexpected extra file "${actual}" in bundled plugins directory (${resolvedDir})`)
    }
  }
  for (const expected of expectedFiles) {
    if (!actualFiles.has(expected)) {
      throw new Error(`Missing required file "${expected}" in bundled plugins directory (${resolvedDir})`)
    }
  }

  const manifestPath = path.join(resolvedDir, 'manifest.json')
  let rawManifest
  try {
    rawManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Failed to parse bundled manifest (${manifestPath}): ${error.message}`)
  }
  const manifest = validateBundledManifest(rawManifest, config.plugins, manifestPath)

  let totalBytes = 0
  const inspectedBySlug = new Map()
  for (const entry of manifest.plugins) {
    const filePath = path.join(resolvedDir, entry.file)
    const fileStat = await lstat(filePath)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error(`Bundled plugin archive must be a regular file: ${filePath}`)
    }
    const buffer = await readFile(filePath)
    const inspected = assertManifestEntryMatchesArchive(entry, buffer, filePath)
    inspectedBySlug.set(entry.slug, inspected)
    totalBytes += buffer.length
  }

  return {
    config,
    manifest,
    totalBytes,
    files: [...actualFiles].sort(),
    inspectedBySlug,
  }
}

/**
 * Verify bundled plugins inside an `app.asar` archive using `@electron/asar`
 * (`listPackage`, `statFile`, `extractFile`):
 * 1. Zero forbidden slugs (`douyu-ex-pilot*`) anywhere in the entire ASAR.
 * 2. Exact `plugins/` file set equals `['plugins/manifest.json', ...slugs.map(s => 'plugins/' + s + '.fy')]`
 *    with NO extra files, NO unpacked folders, NO `asarUnpack` entries, NO symlinks.
 * 3. `plugins/manifest.json` matches `packaging/bundled-plugins.json` exactly.
 * 4. Every `plugins/<slug>.fy` buffer matches `manifest.json` SHA-256, bytes, and
 *    internal ZIP `plugin.json` (`id`, `name`, `version`), with no duplicate or forbidden IDs.
 */
export async function verifyAsarBundledPlugins({
  asarPath,
  rootDir = defaultRepoRoot,
  configPath,
  expectedEntries,
} = {}) {
  if (!asarPath || typeof asarPath !== 'string') {
    throw new Error('verifyAsarBundledPlugins requires an asarPath')
  }
  const resolvedRootDir = path.resolve(rootDir ?? defaultRepoRoot)
  const resolvedAsarPath = path.resolve(asarPath)

  const asarStat = await lstat(resolvedAsarPath).catch(error => {
    throw new Error(`ASAR archive is missing or unreadable (${resolvedAsarPath}): ${error.message}`)
  })
  if (!asarStat.isFile() || asarStat.isSymbolicLink() || asarStat.size <= 0) {
    throw new Error(`ASAR archive must be a non-empty regular file: ${resolvedAsarPath}`)
  }

  // Always validate config (also triggers FORBIDDEN_BUNDLED_SLUGS guard).
  const config = loadBundledPluginConfig(resolvedRootDir, configPath)

  // Clear @electron/asar's header cache for this path so rewritten test archives are never stale.
  asar.uncache(resolvedAsarPath)

  const allEntries = asar.listPackage(resolvedAsarPath).map(normalizePosixPath)
  for (const name of allEntries) {
    const forbidden = containsForbiddenBundledSlug(name)
    if (forbidden) {
      throw new Error(`Forbidden plugin entry "${name}" found inside ASAR (${resolvedAsarPath})`)
    }
  }

  const pluginEntries = allEntries.filter(name => name === 'plugins' || name.startsWith('plugins/'))
  if (!pluginEntries.includes('plugins')) {
    throw new Error(`Missing "plugins" directory inside ASAR (${resolvedAsarPath})`)
  }

  const rootDirInfo = asar.statFile(resolvedAsarPath, 'plugins', false)
  if (!rootDirInfo || typeof rootDirInfo.files !== 'object' || rootDirInfo.unpacked === true || typeof rootDirInfo.link === 'string') {
    throw new Error(`ASAR "plugins" entry must be a packed directory (${resolvedAsarPath})`)
  }

  const actualPluginFiles = new Set()
  for (const entryName of pluginEntries) {
    if (entryName === 'plugins') continue
    const info = asar.statFile(resolvedAsarPath, entryName, false)
    if (!info || typeof info !== 'object') {
      throw new Error(`Unable to stat ASAR entry "${entryName}" (${resolvedAsarPath})`)
    }
    if (typeof info.files === 'object') {
      throw new Error(`Unexpected unpacked/nested directory "${entryName}" under plugins/ in ASAR (${resolvedAsarPath})`)
    }
    if (info.unpacked === true) {
      throw new Error(`Bundled plugin ASAR entry "${entryName}" must not be asarUnpacked (${resolvedAsarPath})`)
    }
    if (typeof info.link === 'string') {
      throw new Error(`Bundled plugin ASAR entry "${entryName}" must not be a symlink (${resolvedAsarPath})`)
    }
    actualPluginFiles.add(entryName)
  }

  const expectedPluginFiles = ['plugins/manifest.json', ...config.plugins.map(slug => `plugins/${slug}.fy`)]
  const expectedPluginFileSet = new Set(expectedPluginFiles)

  for (const actual of actualPluginFiles) {
    if (!expectedPluginFileSet.has(actual)) {
      throw new Error(`Unexpected extra entry "${actual}" under plugins/ in ASAR (${resolvedAsarPath})`)
    }
  }
  for (const expected of expectedPluginFileSet) {
    if (!actualPluginFiles.has(expected)) {
      throw new Error(`Missing required entry "${expected}" under plugins/ in ASAR (${resolvedAsarPath})`)
    }
  }

  if (expectedEntries !== undefined) {
    const normalizedExpected = new Set([...expectedEntries].map(normalizePosixPath))
    const actualToCompare = normalizedExpected.has('plugins')
      ? new Set(pluginEntries)
      : actualPluginFiles
    if (normalizedExpected.size !== actualToCompare.size || [...normalizedExpected].some(item => !actualToCompare.has(item))) {
      throw new Error(`ASAR plugins entries do not match caller expectedEntries (${resolvedAsarPath})`)
    }
  }

  const manifestRawBytes = asar.extractFile(resolvedAsarPath, 'plugins/manifest.json', false)
  let rawManifest
  try {
    rawManifest = JSON.parse(manifestRawBytes.toString('utf8'))
  } catch (error) {
    throw new Error(`Failed to parse plugins/manifest.json inside ASAR (${resolvedAsarPath}): ${error.message}`)
  }
  const manifest = validateBundledManifest(rawManifest, config.plugins, `${resolvedAsarPath}:plugins/manifest.json`)

  let totalBytes = 0
  const inspectedBySlug = new Map()
  for (const entry of manifest.plugins) {
    const asarEntryPath = `plugins/${entry.file}`
    const archiveBuffer = asar.extractFile(resolvedAsarPath, asarEntryPath, false)
    const inspected = assertManifestEntryMatchesArchive(entry, archiveBuffer, `${resolvedAsarPath}:${asarEntryPath}`)
    inspectedBySlug.set(entry.slug, inspected)
    totalBytes += archiveBuffer.length
  }

  return {
    config,
    manifest,
    totalBytes,
    entries: [...actualPluginFiles].sort(),
    inspectedBySlug,
  }
}
