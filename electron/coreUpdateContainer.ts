import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, gzipSync } from 'node:zlib'
import { UPDATE_LIMITS, type CoreUpdateFileDigest } from './onlineUpdateContracts'

/**
 * Unpatched physical filesystem module (`original-fs` inside Electron, `node:fs` in plain Node).
 * Prevents Electron's virtual ASAR interceptor from treating physical `.asar` files as directories
 * during both synchronous and asynchronous core update operations without mutating `process.noAsar`.
 */
export const physicalFs: typeof fs = (() => {
  try {
    const builtin = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('original-fs')
    if (builtin && typeof (builtin as typeof fs).openSync === 'function' && (builtin as typeof fs).promises) {
      return builtin as typeof fs
    }
  } catch { /* Plain Node.js has no original-fs module; node:fs is already physical. */ }
  return fs
})()

export const CORE_CONTAINER_MAGIC = Buffer.from('FY1CORE1', 'ascii')
export const CORE_CONTAINER_HEADER_BYTES = 16
export const CORE_RUNTIME_FORMAT_VERSION = 1
const MAX_ASAR_HEADER_BYTES = 8 * 1024 * 1024
const MAX_PACKAGE_JSON_BYTES = 64 * 1024

export interface RuntimeFingerprintInput {
  bootstrapCodeSha256: string
  electronVersion: string
  browserCredentialsSha256: string
  browserCredentialsProtocolVersion: number
  toolsInventorySha256: string
}

const HASH64_RE = /^[a-f0-9]{64}$/

/**
 * Computes a deterministic 64-char lowercase hex SHA-256 fingerprint covering every external
 * runtime, bootstrapper, native helper, and tool inventory dependency outside the two A/B core
 * files (`app.asar` and `network-runtime.cjs`). Deliberately excludes `team-logos/manifest.json`
 * (which embeds a build timestamp and has online fallback).
 */
export function computeRuntimeFingerprint(input: RuntimeFingerprintInput): string {
  if (!HASH64_RE.test(input.bootstrapCodeSha256)) throw new Error('Invalid bootstrapCodeSha256')
  if (typeof input.electronVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(input.electronVersion)) {
    throw new Error('Invalid electronVersion')
  }
  if (!HASH64_RE.test(input.browserCredentialsSha256)) throw new Error('Invalid browserCredentialsSha256')
  if (!Number.isSafeInteger(input.browserCredentialsProtocolVersion) || input.browserCredentialsProtocolVersion < 1) {
    throw new Error('Invalid browserCredentialsProtocolVersion')
  }
  if (!HASH64_RE.test(input.toolsInventorySha256)) throw new Error('Invalid toolsInventorySha256')

  const canonical = JSON.stringify({
    browserCredentialsProtocolVersion: input.browserCredentialsProtocolVersion,
    browserCredentialsSha256: input.browserCredentialsSha256,
    bootstrapCodeSha256: input.bootstrapCodeSha256,
    electronVersion: input.electronVersion,
    formatVersion: CORE_RUNTIME_FORMAT_VERSION,
    toolsInventorySha256: input.toolsInventorySha256,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export class CoreContainerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'CoreContainerError'
  }
}

export interface PackedCoreContainer {
  container: Buffer
  sha256: string
  bytes: number
  asar: CoreUpdateFileDigest
  networkRuntime: CoreUpdateFileDigest
}

/**
 * Packs `app.asar` and `network-runtime.cjs` into the fixed 2-slot FY1CORE1 binary container.
 * Uses no file names or directory tables, preventing path traversal and polyglot ambiguity.
 */
export function packCoreContainer(input: { asarBytes: Buffer; networkRuntimeBytes: Buffer }): PackedCoreContainer {
  if (!Buffer.isBuffer(input.asarBytes) || input.asarBytes.length < 1 || input.asarBytes.length > UPDATE_LIMITS.coreAsarBytes) {
    throw new CoreContainerError('invalid-asar-size', 'app.asar 大小超出核心包允许范围')
  }
  if (!Buffer.isBuffer(input.networkRuntimeBytes) || input.networkRuntimeBytes.length < 1 || input.networkRuntimeBytes.length > UPDATE_LIMITS.coreNetworkRuntimeBytes) {
    throw new CoreContainerError('invalid-runtime-size', 'network-runtime.cjs 大小超出核心包允许范围')
  }

  const asarGzip = gzipSync(input.asarBytes, { level: 9 })
  const networkRuntimeGzip = gzipSync(input.networkRuntimeBytes, { level: 9 })
  const totalBytes = CORE_CONTAINER_HEADER_BYTES + asarGzip.length + networkRuntimeGzip.length
  if (totalBytes > UPDATE_LIMITS.coreArchiveBytes) {
    throw new CoreContainerError('container-too-large', '增量核心包体积超过 64 MiB 上限')
  }

  const header = Buffer.alloc(CORE_CONTAINER_HEADER_BYTES)
  CORE_CONTAINER_MAGIC.copy(header, 0)
  header.writeUInt32LE(asarGzip.length, 8)
  header.writeUInt32LE(networkRuntimeGzip.length, 12)
  const container = Buffer.concat([header, asarGzip, networkRuntimeGzip])

  return {
    container,
    sha256: createHash('sha256').update(container).digest('hex'),
    bytes: container.length,
    asar: {
      sha256: createHash('sha256').update(input.asarBytes).digest('hex'),
      bytes: input.asarBytes.length,
    },
    networkRuntime: {
      sha256: createHash('sha256').update(input.networkRuntimeBytes).digest('hex'),
      bytes: input.networkRuntimeBytes.length,
    },
  }
}

export interface CoreContainerHeader {
  asarGzipLen: number
  networkRuntimeGzipLen: number
}

export function parseCoreContainerHeader(header: Uint8Array, expectedTotalBytes: number): CoreContainerHeader {
  if (header.byteLength < CORE_CONTAINER_HEADER_BYTES) {
    throw new CoreContainerError('truncated-header', '增量核心包头部不完整')
  }
  const view = Buffer.from(header.buffer, header.byteOffset, CORE_CONTAINER_HEADER_BYTES)
  if (!view.subarray(0, 8).equals(CORE_CONTAINER_MAGIC)) {
    throw new CoreContainerError('invalid-magic', '增量核心包格式标识无效')
  }
  const asarGzipLen = view.readUInt32LE(8)
  const networkRuntimeGzipLen = view.readUInt32LE(12)
  if (asarGzipLen < 1 || networkRuntimeGzipLen < 1) {
    throw new CoreContainerError('invalid-slot-length', '增量核心包槽位长度无效')
  }
  if (CORE_CONTAINER_HEADER_BYTES + asarGzipLen + networkRuntimeGzipLen !== expectedTotalBytes) {
    throw new CoreContainerError('header-length-mismatch', '增量核心包长度与头部声明不一致')
  }
  return { asarGzipLen, networkRuntimeGzipLen }
}

/**
 * Pure-Node bounded reader for a single top-level embedded file inside a physical ASAR archive.
 * Does not activate Electron's virtual ASAR filesystem and rejects unpacked, symlink, or oversized entries.
 */
export function readPhysicalAsarEmbeddedFile(asarPath: string, entryName: string, maxEntryBytes = MAX_PACKAGE_JSON_BYTES): Buffer {
  if (!entryName || entryName.includes('/') || entryName.includes('\\') || entryName === '.' || entryName === '..') {
    throw new CoreContainerError('invalid-asar-entry', 'ASAR 条目名称无效')
  }
  const fd = physicalFs.openSync(asarPath, 'r')
  try {
    const stat = physicalFs.fstatSync(fd)
    if (!stat.isFile() || stat.size < 16 || stat.size > UPDATE_LIMITS.coreAsarBytes) {
      throw new CoreContainerError('invalid-asar-file', 'ASAR 文件大小异常')
    }
    const prefix = Buffer.alloc(16)
    if (physicalFs.readSync(fd, prefix, 0, 16, 0) !== 16) {
      throw new CoreContainerError('truncated-asar', 'ASAR 文件头不完整')
    }
    const headerSizeField = prefix.readUInt32LE(0)
    const headerPickleSize = prefix.readUInt32LE(4)
    const headerStringPickleSize = prefix.readUInt32LE(8)
    const headerStringLength = prefix.readUInt32LE(12)
    if (headerSizeField !== 4
      || headerPickleSize < 8
      || headerPickleSize > MAX_ASAR_HEADER_BYTES
      || headerStringPickleSize > headerPickleSize - 4
      || headerStringLength > headerStringPickleSize - 4
      || 8 + headerPickleSize > stat.size) {
      throw new CoreContainerError('invalid-asar-pickle', 'ASAR 头部结构无效')
    }
    const headerBuf = Buffer.alloc(headerStringLength)
    if (physicalFs.readSync(fd, headerBuf, 0, headerStringLength, 16) !== headerStringLength) {
      throw new CoreContainerError('truncated-asar-header', 'ASAR 头部 JSON 读取失败')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(headerBuf.toString('utf8')) as unknown
    } catch {
      throw new CoreContainerError('invalid-asar-json', 'ASAR 头部 JSON 无法解析')
    }
    const files = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      ? (parsed as { files?: unknown }).files
      : null
    if (!files || typeof files !== 'object' || Array.isArray(files)) {
      throw new CoreContainerError('missing-asar-files', 'ASAR 缺少文件索引')
    }
    const entry = Object.getOwnPropertyDescriptor(files, entryName)?.value as Record<string, unknown> | undefined
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.unpacked === true || typeof entry.link === 'string') {
      throw new CoreContainerError('missing-asar-entry', `ASAR 缺少普通内嵌条目 ${entryName}`)
    }
    const size = entry.size
    const offsetRaw = entry.offset
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > maxEntryBytes
      || typeof offsetRaw !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(offsetRaw)) {
      throw new CoreContainerError('invalid-asar-entry-meta', `ASAR 条目 ${entryName} 元数据无效`)
    }
    const dataStart = 8 + headerPickleSize
    const offset = Number(offsetRaw)
    if (!Number.isSafeInteger(offset) || dataStart + offset + size > stat.size) {
      throw new CoreContainerError('asar-entry-out-of-bounds', `ASAR 条目 ${entryName} 越界`)
    }
    const content = Buffer.alloc(size)
    if (physicalFs.readSync(fd, content, 0, size, dataStart + offset) !== size) {
      throw new CoreContainerError('truncated-asar-entry', `ASAR 条目 ${entryName} 读取不完整`)
    }
    return content
  } finally {
    physicalFs.closeSync(fd)
  }
}

export function verifyPhysicalAsarMetadata(asarPath: string, expectedVersion: string): { name: string; version: string } {
  const raw = readPhysicalAsarEmbeddedFile(asarPath, 'package.json')
  let pkg: unknown
  try {
    pkg = JSON.parse(raw.toString('utf8')) as unknown
  } catch {
    throw new CoreContainerError('invalid-package-json', '核心包内 package.json 无法解析')
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new CoreContainerError('invalid-package-json', '核心包内 package.json 格式无效')
  }
  const { name, version, main } = pkg as Record<string, unknown>
  if (name !== 'fy1sync' || version !== expectedVersion || main !== 'electron/main.cjs') {
    throw new CoreContainerError('asar-metadata-mismatch', '核心包内应用标识或版本号与签名清单不符')
  }
  return { name, version }
}

async function gunzipBoundedSliceToFile(options: {
  archivePath: string
  start: number
  end: number
  expected: CoreUpdateFileDigest
  destPath: string
  signal?: AbortSignal
}): Promise<void> {
  const { archivePath, start, end, expected, destPath, signal } = options
  const destDir = path.dirname(destPath)
  const dirLinkBefore = await physicalFs.promises.lstat(destDir)
  if (dirLinkBefore.isSymbolicLink() || !dirLinkBefore.isDirectory()) {
    throw new CoreContainerError('unsafe-dest-dir', '核心包暂存目录不安全')
  }
  const dirStatBefore = await physicalFs.promises.stat(destDir, { bigint: true })
  const tempPath = `${destPath}.${randomUUID()}.tmp`
  let descriptor: Awaited<ReturnType<typeof physicalFs.promises.open>> | null = null
  let createdTemp = false
  let renamed = false
  let tempIdentity: { dev: bigint; ino: bigint } | null = null
  const hash = createHash('sha256')
  let writtenBytes = 0
  try {
    descriptor = await physicalFs.promises.open(tempPath, 'wx', 0o600)
    createdTemp = true
    const tempStat = await descriptor.stat({ bigint: true })
    tempIdentity = { dev: tempStat.dev, ino: tempStat.ino }
    const input = physicalFs.createReadStream(archivePath, { start, end: end - 1, highWaterMark: 128 * 1024 })
    const gunzip = createGunzip({ maxOutputLength: expected.bytes })
    const boundedWriter = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        if (signal?.aborted) {
          callback(new CoreContainerError('aborted', '核心包解压已取消'))
          return
        }
        writtenBytes += chunk.byteLength
        if (writtenBytes > expected.bytes) {
          callback(new CoreContainerError('decompressed-overflow', '核心包解压大小超过签名上限'))
          return
        }
        hash.update(chunk)
        void (async () => {
          let offset = 0
          while (offset < chunk.byteLength) {
            const result = await descriptor!.write(chunk, offset, chunk.byteLength - offset, null)
            if (!result.bytesWritten) throw new CoreContainerError('write-failed', '核心包写入失败')
            offset += result.bytesWritten
          }
        })().then(() => callback(), error => callback(error as Error))
      },
    })
    await pipeline(input, gunzip, boundedWriter, ...(signal ? [{ signal }] : []))
    if (writtenBytes !== expected.bytes) {
      throw new CoreContainerError('decompressed-size-mismatch', '核心包解压字节数与签名不符')
    }
    if (hash.digest('hex') !== expected.sha256) {
      throw new CoreContainerError('decompressed-hash-mismatch', '核心包解压哈希与签名不符')
    }
    await descriptor.sync()
    await descriptor.close()
    descriptor = null
    // Re-verify destination directory identity and reject symlink replacements before final rename.
    const dirLinkAfter = await physicalFs.promises.lstat(destDir)
    const dirStatAfter = await physicalFs.promises.stat(destDir, { bigint: true })
    if (dirLinkAfter.isSymbolicLink() || !dirLinkAfter.isDirectory()
      || dirStatAfter.dev !== dirStatBefore.dev || dirStatAfter.ino !== dirStatBefore.ino) {
      throw new CoreContainerError('dest-dir-changed', '核心包暂存目录在解压期间发生变更')
    }
    try {
      const existingDest = await physicalFs.promises.lstat(destPath)
      if (existingDest.isSymbolicLink() || !existingDest.isFile()) {
        throw new CoreContainerError('unsafe-dest-file', '核心包目标路径不安全')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    await physicalFs.promises.rename(tempPath, destPath)
    renamed = true
  } finally {
    await descriptor?.close().catch(() => {})
    if (createdTemp && !renamed && tempIdentity) {
      try {
        const dirLinkNow = await physicalFs.promises.lstat(destDir)
        const dirStatNow = await physicalFs.promises.stat(destDir, { bigint: true })
        if (!dirLinkNow.isSymbolicLink() && dirLinkNow.isDirectory()
          && dirStatNow.dev === dirStatBefore.dev && dirStatNow.ino === dirStatBefore.ino) {
          const tempLink = await physicalFs.promises.lstat(tempPath)
          const tempStatNow = await physicalFs.promises.stat(tempPath, { bigint: true })
          if (!tempLink.isSymbolicLink() && tempLink.isFile()
            && tempStatNow.dev === tempIdentity.dev && tempStatNow.ino === tempIdentity.ino) {
            await physicalFs.promises.unlink(tempPath)
          }
        }
      } catch { /* Never unlink across changed directories or mismatched file identities. */ }
    }
  }
}

export interface UnpackCoreContainerOptions {
  archivePath: string
  expectedBytes: number
  expectedSha256: string
  expectedAsar: CoreUpdateFileDigest
  expectedNetworkRuntime: CoreUpdateFileDigest
  expectedVersion: string
  asarDestPath: string
  networkRuntimeDestPath: string
  signal?: AbortSignal
}

/**
 * Verifies the downloaded FY1CORE1 archive (exact size, SHA-256, header bounds) and stream-decompresses
 * both fixed slots to destination files with strict pre-write size ceilings and metadata validation.
 */
export async function unpackCoreContainerToFiles(options: UnpackCoreContainerOptions): Promise<void> {
  const {
    archivePath, expectedBytes, expectedSha256, expectedAsar, expectedNetworkRuntime,
    expectedVersion, asarDestPath, networkRuntimeDestPath, signal,
  } = options
  if (expectedBytes < CORE_CONTAINER_HEADER_BYTES + 2 || expectedBytes > UPDATE_LIMITS.coreArchiveBytes) {
    throw new CoreContainerError('invalid-archive-limit', '增量核心包字节数超出允许上限')
  }
  if (expectedAsar.bytes < 1 || expectedAsar.bytes > UPDATE_LIMITS.coreAsarBytes
    || expectedNetworkRuntime.bytes < 1 || expectedNetworkRuntime.bytes > UPDATE_LIMITS.coreNetworkRuntimeBytes) {
    throw new CoreContainerError('invalid-slot-limit', '增量核心包解压大小超出允许上限')
  }

  // Pass 1: verify exact file size, SHA-256, and 16-byte header from one open handle.
  const handle = await physicalFs.promises.open(archivePath, 'r')
  let header: CoreContainerHeader
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size !== expectedBytes) {
      throw new CoreContainerError('archive-size-mismatch', '增量核心包文件大小与签名不一致')
    }
    const headerBuf = Buffer.alloc(CORE_CONTAINER_HEADER_BYTES)
    const first = await handle.read(headerBuf, 0, CORE_CONTAINER_HEADER_BYTES, 0)
    if (first.bytesRead !== CORE_CONTAINER_HEADER_BYTES) {
      throw new CoreContainerError('truncated-header', '增量核心包头部不完整')
    }
    header = parseCoreContainerHeader(headerBuf, expectedBytes)
    const hash = createHash('sha256')
    hash.update(headerBuf)
    const buf = Buffer.alloc(128 * 1024)
    let readTotal = CORE_CONTAINER_HEADER_BYTES
    for (;;) {
      signal?.throwIfAborted()
      const res = await handle.read(buf, 0, buf.length, readTotal)
      if (!res.bytesRead) break
      readTotal += res.bytesRead
      if (readTotal > expectedBytes) throw new CoreContainerError('archive-grew', '增量核心包在校验期间增大')
      hash.update(buf.subarray(0, res.bytesRead))
    }
    if (readTotal !== expectedBytes || hash.digest('hex') !== expectedSha256) {
      throw new CoreContainerError('archive-hash-mismatch', '增量核心包哈希校验失败')
    }
  } finally {
    await handle.close()
  }

  const asarStart = CORE_CONTAINER_HEADER_BYTES
  const asarEnd = asarStart + header.asarGzipLen
  const runtimeStart = asarEnd
  const runtimeEnd = runtimeStart + header.networkRuntimeGzipLen

  await gunzipBoundedSliceToFile({
    archivePath,
    start: asarStart,
    end: asarEnd,
    expected: expectedAsar,
    destPath: asarDestPath,
    signal,
  })
  await gunzipBoundedSliceToFile({
    archivePath,
    start: runtimeStart,
    end: runtimeEnd,
    expected: expectedNetworkRuntime,
    destPath: networkRuntimeDestPath,
    signal,
  })

  // Validate embedded package.json inside the physical unpacked ASAR.
  verifyPhysicalAsarMetadata(asarDestPath, expectedVersion)
  if (path.dirname(asarDestPath) !== path.dirname(networkRuntimeDestPath)) {
    throw new CoreContainerError('dest-mismatch', '暂存目标目录不一致')
  }
}
