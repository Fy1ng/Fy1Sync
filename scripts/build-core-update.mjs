import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

const require = createRequire(import.meta.url)
const { extractFile } = require('@electron/asar')

const root = fileURLToPath(new URL('../', import.meta.url))
export const CORE_CONTAINER_MAGIC = Buffer.from('FY1CORE1', 'ascii')
export const CORE_CONTAINER_HEADER_BYTES = 16
const MAX_CORE_ARCHIVE_BYTES = 64 * 1024 * 1024
const MAX_CORE_ASAR_BYTES = 64 * 1024 * 1024
const MAX_CORE_RUNTIME_BYTES = 16 * 1024 * 1024
const MAX_ASAR_HEADER_BYTES = 8 * 1024 * 1024

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Pure in-memory bounded reader for one top-level embedded file inside a physical ASAR buffer. */
export function readAsarEmbeddedFileFromBuffer(asarBuffer, entryName, maxEntryBytes = 512 * 1024) {
  if (!Buffer.isBuffer(asarBuffer) || asarBuffer.length < 16 || asarBuffer.length > MAX_CORE_ASAR_BYTES) {
    throw new Error('ASAR buffer size is outside allowed bounds')
  }
  if (typeof entryName !== 'string' || !entryName || entryName.includes('/') || entryName.includes('\\') || entryName === '.' || entryName === '..') {
    throw new Error(`Invalid ASAR entry name: ${String(entryName)}`)
  }
  const headerSizeField = asarBuffer.readUInt32LE(0)
  const headerPickleSize = asarBuffer.readUInt32LE(4)
  const headerStringPickleSize = asarBuffer.readUInt32LE(8)
  const headerStringLength = asarBuffer.readUInt32LE(12)
  if (headerSizeField !== 4
    || headerPickleSize < 8
    || headerPickleSize > MAX_ASAR_HEADER_BYTES
    || headerStringPickleSize > headerPickleSize - 4
    || headerStringLength > headerStringPickleSize - 4
    || 8 + headerPickleSize > asarBuffer.length) {
    throw new Error('Invalid ASAR pickle header')
  }
  const parsed = JSON.parse(asarBuffer.subarray(16, 16 + headerStringLength).toString('utf8'))
  const files = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.files : null
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('ASAR header is missing files table')
  }
  const entry = Object.getOwnPropertyDescriptor(files, entryName)?.value
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.unpacked === true || typeof entry.link === 'string') {
    throw new Error(`ASAR is missing regular embedded entry: ${entryName}`)
  }
  const size = entry.size
  const offsetRaw = entry.offset
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > maxEntryBytes
    || typeof offsetRaw !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(offsetRaw)) {
    throw new Error(`Invalid ASAR entry metadata for ${entryName}`)
  }
  const dataStart = 8 + headerPickleSize
  const offset = Number(offsetRaw)
  if (!Number.isSafeInteger(offset) || dataStart + offset + size > asarBuffer.length) {
    throw new Error(`ASAR entry ${entryName} exceeds buffer bounds`)
  }
  return Buffer.from(asarBuffer.subarray(dataStart + offset, dataStart + offset + size))
}

export function packCoreUpdateBuffer(asarBytes, networkRuntimeBytes) {
  if (!Buffer.isBuffer(asarBytes) || asarBytes.length < 1 || asarBytes.length > MAX_CORE_ASAR_BYTES) {
    throw new Error('Core app.asar size is outside allowed bounds')
  }
  if (!Buffer.isBuffer(networkRuntimeBytes) || networkRuntimeBytes.length < 1 || networkRuntimeBytes.length > MAX_CORE_RUNTIME_BYTES) {
    throw new Error('Core network-runtime.cjs size is outside allowed bounds')
  }
  const asarGzip = gzipSync(asarBytes, { level: 9 })
  const runtimeGzip = gzipSync(networkRuntimeBytes, { level: 9 })
  const totalBytes = CORE_CONTAINER_HEADER_BYTES + asarGzip.length + runtimeGzip.length
  if (totalBytes > MAX_CORE_ARCHIVE_BYTES) {
    throw new Error(`Core update container exceeds 64 MiB limit (${totalBytes} bytes)`)
  }
  const header = Buffer.alloc(CORE_CONTAINER_HEADER_BYTES)
  CORE_CONTAINER_MAGIC.copy(header, 0)
  header.writeUInt32LE(asarGzip.length, 8)
  header.writeUInt32LE(runtimeGzip.length, 12)
  const container = Buffer.concat([header, asarGzip, runtimeGzip])
  return {
    container,
    sha256: sha256(container),
    bytes: container.length,
    asar: { sha256: sha256(asarBytes), bytes: asarBytes.length },
    networkRuntime: { sha256: sha256(networkRuntimeBytes), bytes: networkRuntimeBytes.length },
  }
}

export function unpackCoreUpdateBuffer(container) {
  if (!Buffer.isBuffer(container) || container.length < CORE_CONTAINER_HEADER_BYTES + 2 || container.length > MAX_CORE_ARCHIVE_BYTES) {
    throw new Error('Core update container size is outside allowed bounds')
  }
  if (!container.subarray(0, 8).equals(CORE_CONTAINER_MAGIC)) {
    throw new Error('Core update container magic mismatch')
  }
  const asarGzipLen = container.readUInt32LE(8)
  const runtimeGzipLen = container.readUInt32LE(12)
  if (asarGzipLen < 1 || runtimeGzipLen < 1 || CORE_CONTAINER_HEADER_BYTES + asarGzipLen + runtimeGzipLen !== container.length) {
    throw new Error('Core update container slot header length mismatch')
  }
  const asarStart = CORE_CONTAINER_HEADER_BYTES
  const asarEnd = asarStart + asarGzipLen
  const asarBytes = gunzipSync(container.subarray(asarStart, asarEnd), { maxOutputLength: MAX_CORE_ASAR_BYTES })
  const networkRuntimeBytes = gunzipSync(container.subarray(asarEnd, asarEnd + runtimeGzipLen), { maxOutputLength: MAX_CORE_RUNTIME_BYTES })
  return {
    asarBytes,
    networkRuntimeBytes,
    sha256: sha256(container),
    bytes: container.length,
    asar: { sha256: sha256(asarBytes), bytes: asarBytes.length },
    networkRuntime: { sha256: sha256(networkRuntimeBytes), bytes: networkRuntimeBytes.length },
  }
}

export async function buildCoreUpdateArtifact({
  unpackedDir = path.join(root, '.release', 'win-unpacked'),
  outputDir = path.join(root, '.release'),
  expectedVersion,
} = {}) {
  const version = expectedVersion ?? JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version
  const coreRoot = path.join(unpackedDir, 'resources', 'core')
  const statePath = path.join(coreRoot, 'state.json')
  const asarPath = path.join(coreRoot, 'a', 'app.asar')
  const runtimePath = path.join(coreRoot, 'a', 'network-runtime.cjs')

  for (const file of [statePath, asarPath, runtimePath]) {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new Error(`Invalid packaged core input file: ${file}`)
    }
  }

  const state = JSON.parse(await readFile(statePath, 'utf8'))
  const asarBytes = await readFile(asarPath)
  const runtimeBytes = await readFile(runtimePath)
  const asarSha = sha256(asarBytes)
  const runtimeSha = sha256(runtimeBytes)
  if (state.schemaVersion !== 1 || state.phase !== 'committed' || state.activeSlot !== 'a'
    || state.version !== version || state.asarSha256 !== asarSha || state.asarBytes !== asarBytes.length
    || state.networkRuntimeSha256 !== runtimeSha || state.networkRuntimeBytes !== runtimeBytes.length) {
    throw new Error('Packaged resources/core/state.json does not match resources/core/a files or package version')
  }

  const embeddedPkg = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8'))
  if (embeddedPkg.name !== 'fy1sync' || embeddedPkg.version !== version || embeddedPkg.main !== 'electron/main.cjs') {
    throw new Error('Packaged core app.asar package.json metadata mismatch')
  }

  const packed = packCoreUpdateBuffer(asarBytes, runtimeBytes)
  const roundTrip = unpackCoreUpdateBuffer(packed.container)
  if (!roundTrip.asarBytes.equals(asarBytes) || !roundTrip.networkRuntimeBytes.equals(runtimeBytes)) {
    throw new Error('Core update container round-trip verification failed')
  }

  const outputName = `Fy1Sync-${version}-win-x64-core.bin`
  const outputPath = path.join(outputDir, outputName)
  const tempPath = path.join(outputDir, `.${outputName}-${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o644)
    await handle.writeFile(packed.container)
    await handle.sync()
    await handle.close()
    handle = null
    await rename(tempPath, outputPath)
  } finally {
    await handle?.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }

  return {
    file: outputPath,
    name: outputName,
    version,
    sha256: packed.sha256,
    bytes: packed.bytes,
    asar: packed.asar,
    networkRuntime: packed.networkRuntime,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildCoreUpdateArtifact()
  console.log(JSON.stringify(result, null, 2))
}
