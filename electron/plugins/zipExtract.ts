import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import type { PluginManifest } from '../../packages/plugin-sdk'
import { normalizePluginRelativePath, parsePluginManifest } from './manifest'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_ENTRY_COUNT = 1024
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

export class ZipExtractError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ZipExtractError'
  }
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 65535)
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(offset + 20)
      if (offset + 22 + commentLen === buf.length) return offset
    }
  }
  throw new ZipExtractError('invalid-archive', '插件包不是有效的 .fy / ZIP 归档')
}

function validateEntryPath(rawName: string): string {
  const cleaned = rawName.replace(/\/+$/, '')
  let normalized: string
  try {
    normalized = normalizePluginRelativePath(cleaned, 'archive-entry')
  } catch (error) {
    throw new ZipExtractError('invalid-archive', error instanceof Error ? error.message : '归档包含非法路径')
  }
  for (const seg of normalized.split('/')) {
    if (/[<>:"|?*]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ') || WINDOWS_RESERVED_NAME.test(seg)) {
      throw new ZipExtractError('invalid-archive', `归档包含非法路径段: ${normalized}`)
    }
  }
  return normalized
}

type VerifiedZipEntry =
  | { readonly kind: 'dir'; readonly relPath: string }
  | { readonly kind: 'file'; readonly relPath: string; readonly content: Buffer }

/**
 * Shared ZIP verifier that enforces archive structure, path-traversal protection, symlink
 * rejection, bidirectional file/directory collision checks, size budgets, local headers,
 * decompression integrity, and CRC32 for EVERY entry in the archive.
 */
function visitVerifiedPluginZip(
  archive: Buffer,
  onEntry: (entry: VerifiedZipEntry) => void,
): { exactFilePaths: Set<string> } {
  if (!Buffer.isBuffer(archive) || archive.length < 22 || archive.length > MAX_ARCHIVE_BYTES) {
    throw new ZipExtractError('invalid-archive', '插件包大小超出限制或格式无效')
  }

  const eocdOffset = findEocdOffset(archive)
  const diskNum = archive.readUInt16LE(eocdOffset + 4)
  const cdDisk = archive.readUInt16LE(eocdOffset + 6)
  const entryCount = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipExtractError('invalid-archive', '暂不支持分卷、空包或 ZIP64 格式插件包')
  }
  if (entryCount > MAX_ENTRY_COUNT) {
    throw new ZipExtractError('invalid-archive', `插件包文件数量超过上限 (${MAX_ENTRY_COUNT})`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipExtractError('invalid-archive', '插件包中央目录越界')
  }

  const seenLower = new Set<string>()
  const dirPrefixes = new Set<string>()
  const filePathsLower = new Set<string>()
  const exactFilePaths = new Set<string>()
  let totalUncompressed = 0
  let cursor = cdOffset

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipExtractError('invalid-archive', '插件包中央目录项损坏')
    }
    if (archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new ZipExtractError('invalid-archive', '插件包中央目录签名无效')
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
      throw new ZipExtractError('invalid-archive', '插件包文件名越界')
    }
    const rawName = archive.subarray(nameStart, nameStart + nameLen).toString('utf8')
    cursor = nextCursor

    if (flags & 0x0001) {
      throw new ZipExtractError('invalid-archive', '不支持加密插件包')
    }
    if (method !== 0 && method !== 8) {
      throw new ZipExtractError('invalid-archive', `不支持的压缩方式 (${method})`)
    }
    // Reject UNIX symlinks / special files when external attributes encode POSIX mode.
    const hostOs = versionMadeBy >> 8
    const unixMode = (externalAttr >>> 16) & 0xf000
    if (hostOs === 3 && unixMode === 0xa000) {
      throw new ZipExtractError('invalid-archive', `插件包禁止包含符号链接: ${rawName}`)
    }

    if (rawName.endsWith('/')) {
      if (rawName === '/' || rawName === './') continue
      const relDir = validateEntryPath(rawName)
      const parts = relDir.split('/')
      for (let depth = 1; depth <= parts.length; depth++) {
        const prefixLower = parts.slice(0, depth).join('/').toLowerCase()
        if (filePathsLower.has(prefixLower)) {
          throw new ZipExtractError('invalid-archive', `插件包目录与已有文件冲突: ${relDir}`)
        }
        dirPrefixes.add(prefixLower)
      }
      onEntry({ kind: 'dir', relPath: relDir })
      continue
    }

    const relPath = validateEntryPath(rawName)
    const lower = relPath.toLowerCase()
    if (seenLower.has(lower) || dirPrefixes.has(lower)) {
      throw new ZipExtractError('invalid-archive', `插件包存在重名或冲突路径: ${relPath}`)
    }
    seenLower.add(lower)
    filePathsLower.add(lower)
    exactFilePaths.add(relPath)

    const parts = relPath.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const parentLower = parts.slice(0, depth).join('/').toLowerCase()
      if (filePathsLower.has(parentLower)) {
        throw new ZipExtractError('invalid-archive', `插件包路径与文件冲突: ${relPath}`)
      }
      dirPrefixes.add(parentLower)
    }

    if (uncompressedSize > MAX_SINGLE_FILE_BYTES) {
      throw new ZipExtractError('invalid-archive', `单文件体积超过上限: ${relPath}`)
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipExtractError('invalid-archive', '插件包总解压体积超过上限')
    }

    if (localOffset + 30 > cdOffset) {
      throw new ZipExtractError('invalid-archive', '插件包本地文件头越界')
    }
    if (archive.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new ZipExtractError('invalid-archive', '插件包本地文件头签名无效')
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26)
    const localExtraLen = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > cdOffset) {
      throw new ZipExtractError('invalid-archive', '插件包压缩数据区越界')
    }

    const compressedSlice = archive.subarray(dataStart, dataEnd)
    let content: Buffer
    if (method === 0) {
      if (compressedSlice.length !== uncompressedSize) {
        throw new ZipExtractError('invalid-archive', `未压缩项大小不匹配: ${relPath}`)
      }
      content = compressedSlice
    } else {
      try {
        content = inflateRawSync(compressedSlice, { maxOutputLength: MAX_SINGLE_FILE_BYTES })
      } catch {
        throw new ZipExtractError('invalid-archive', `插件包解压失败: ${relPath}`)
      }
      if (content.length !== uncompressedSize) {
        throw new ZipExtractError('invalid-archive', `解压后大小不匹配: ${relPath}`)
      }
    }

    const actualCrc = crc32(content) >>> 0
    if (actualCrc !== expectedCrc) {
      throw new ZipExtractError('invalid-archive', `文件校验和损坏: ${relPath}`)
    }

    onEntry({ kind: 'file', relPath, content })
  }

  return { exactFilePaths }
}

/**
 * Inspects a `.fy` / `.zip` buffer purely in memory without extracting files to disk.
 * Fully validates every archive entry (structure, collisions, local headers, decompression, CRC32),
 * parses root `plugin.json`, and verifies every declared entry file exists with exact casing.
 */
export function inspectPluginZipManifest(archive: Buffer): PluginManifest {
  let manifestBuffer: Buffer | null = null
  const { exactFilePaths } = visitVerifiedPluginZip(archive, (entry) => {
    if (entry.kind === 'file' && entry.relPath === 'plugin.json') {
      if (entry.content.length > MAX_MANIFEST_BYTES) {
        throw new ZipExtractError('invalid-manifest', 'plugin.json 体积超出限制')
      }
      manifestBuffer = entry.content
    }
  })

  if (!manifestBuffer) {
    throw new ZipExtractError('invalid-manifest', '插件包根目录缺少 plugin.json')
  }
  let rawManifest: unknown
  try {
    rawManifest = JSON.parse((manifestBuffer as Buffer).toString('utf8'))
  } catch {
    throw new ZipExtractError('invalid-manifest', 'plugin.json 不是有效的 JSON')
  }
  const manifest = parsePluginManifest(rawManifest)
  const declared = [
    ...(manifest.backend ? [manifest.backend] : []),
    ...(manifest.frontend ? [manifest.frontend] : []),
    ...(manifest.styles ?? []),
  ]
  for (const entry of declared) {
    if (!exactFilePaths.has(entry)) {
      throw new ZipExtractError('invalid-manifest', `插件包缺少清单声明的文件: ${entry}`)
    }
  }
  return manifest
}

/**
 * Extract a `.fy` / `.zip` buffer into an empty staging directory.
 * Uses the exact same archive verification pass as `inspectPluginZipManifest`.
 */
export function extractPluginZipToDirectory(archive: Buffer, targetDir: string): string[] {
  const extractedFiles: string[] = []
  mkdirSync(targetDir, { recursive: true })
  visitVerifiedPluginZip(archive, (entry) => {
    if (entry.kind === 'dir') {
      mkdirSync(path.join(targetDir, entry.relPath), { recursive: true })
      return
    }
    const destPath = path.join(targetDir, entry.relPath)
    mkdirSync(path.dirname(destPath), { recursive: true })
    writeFileSync(destPath, entry.content)
    extractedFiles.push(entry.relPath)
  })
  return extractedFiles
}
