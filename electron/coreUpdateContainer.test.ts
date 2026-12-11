import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CORE_CONTAINER_MAGIC,
  CoreContainerError,
  computeRuntimeFingerprint,
  packCoreContainer,
  parseCoreContainerHeader,
  readPhysicalAsarEmbeddedFile,
  unpackCoreContainerToFiles,
  verifyPhysicalAsarMetadata,
} from './coreUpdateContainer'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar') as { createPackage(src: string, dest: string): Promise<void> }

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function makeTempRoot(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), prefix))
  roots.push(dir)
  return dir
}

async function createSyntheticAsar(root: string, pkg: Record<string, unknown>, extraFiles: Record<string, string> = {}): Promise<{ path: string; bytes: Buffer }> {
  const stage = path.join(root, `asar-stage-${Math.random().toString(36).slice(2)}`)
  await mkdir(path.join(stage, 'electron'), { recursive: true })
  await writeFile(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2))
  await writeFile(path.join(stage, 'electron', 'main.cjs'), 'module.exports = { ok: true }\n')
  for (const [rel, content] of Object.entries(extraFiles)) {
    const target = path.join(stage, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  const dest = path.join(root, `app-${Math.random().toString(36).slice(2)}.asar`)
  await createPackage(stage, dest)
  return { path: dest, bytes: await readFile(dest) }
}

describe('core update container & runtime fingerprint', () => {
  it('computes deterministic runtimeFingerprint and changes whenever any runtime input changes', () => {
    const base = {
      bootstrapCodeSha256: 'a'.repeat(64),
      electronVersion: '44.9.3',
      browserCredentialsSha256: 'b'.repeat(64),
      browserCredentialsProtocolVersion: 1,
      toolsInventorySha256: 'c'.repeat(64),
    }
    const fp1 = computeRuntimeFingerprint(base)
    const fp2 = computeRuntimeFingerprint({ ...base })
    expect(fp1).toMatch(/^[a-f0-9]{64}$/)
    expect(fp1).toBe(fp2)
    expect(computeRuntimeFingerprint({ ...base, bootstrapCodeSha256: 'd'.repeat(64) })).not.toBe(fp1)
    expect(computeRuntimeFingerprint({ ...base, electronVersion: '45.0.0' })).not.toBe(fp1)
    expect(computeRuntimeFingerprint({ ...base, browserCredentialsSha256: 'e'.repeat(64) })).not.toBe(fp1)
    expect(computeRuntimeFingerprint({ ...base, browserCredentialsProtocolVersion: 2 })).not.toBe(fp1)
    expect(computeRuntimeFingerprint({ ...base, toolsInventorySha256: 'f'.repeat(64) })).not.toBe(fp1)

    expect(() => computeRuntimeFingerprint({ ...base, bootstrapCodeSha256: 'short' })).toThrow()
    expect(() => computeRuntimeFingerprint({ ...base, electronVersion: 'invalid' })).toThrow()
    expect(() => computeRuntimeFingerprint({ ...base, browserCredentialsProtocolVersion: 0 })).toThrow()
  })

  it('packs, verifies, and stream-unpacks a valid FY1CORE1 container round-trip', async () => {
    const root = await makeTempRoot('fy1sync-core-container-')
    const asar = await createSyntheticAsar(root, { name: 'fy1sync', version: '0.9.1', main: 'electron/main.cjs' })
    const runtimeBytes = Buffer.from('// synthetic network runtime\nmodule.exports = {}\n', 'utf8')
    const packed = packCoreContainer({ asarBytes: asar.bytes, networkRuntimeBytes: runtimeBytes })

    const archivePath = path.join(root, 'Fy1Sync-0.9.1-win-x64-core.bin')
    await writeFile(archivePath, packed.container)
    const outDir = path.join(root, 'out')
    await mkdir(outDir)
    const asarDest = path.join(outDir, 'app.asar')
    const runtimeDest = path.join(outDir, 'network-runtime.cjs')

    await unpackCoreContainerToFiles({
      archivePath,
      expectedBytes: packed.bytes,
      expectedSha256: packed.sha256,
      expectedAsar: packed.asar,
      expectedNetworkRuntime: packed.networkRuntime,
      expectedVersion: '0.9.1',
      asarDestPath: asarDest,
      networkRuntimeDestPath: runtimeDest,
    })

    expect(await readFile(asarDest)).toEqual(asar.bytes)
    expect(await readFile(runtimeDest)).toEqual(runtimeBytes)
    expect(verifyPhysicalAsarMetadata(asarDest, '0.9.1')).toEqual({ name: 'fy1sync', version: '0.9.1' })
  })

  it('rejects corrupt magic, trailing bytes, hash mismatches, gzip expansion overflow, and version mismatches', async () => {
    const root = await makeTempRoot('fy1sync-core-container-')
    const asar = await createSyntheticAsar(root, { name: 'fy1sync', version: '0.9.1', main: 'electron/main.cjs' })
    const runtimeBytes = Buffer.from('runtime-v1', 'utf8')
    const packed = packCoreContainer({ asarBytes: asar.bytes, networkRuntimeBytes: runtimeBytes })

    // Invalid magic
    const badMagic = Buffer.from(packed.container)
    badMagic.write('BADMAGIC', 0, 'ascii')
    expect(() => parseCoreContainerHeader(badMagic, badMagic.length)).toThrow(CoreContainerError)

    // Trailing extra bytes
    expect(() => parseCoreContainerHeader(packed.container, packed.bytes + 1)).toThrow(CoreContainerError)

    // Wrong version in embedded package.json
    const archivePath = path.join(root, 'core.bin')
    await writeFile(archivePath, packed.container)
    const outDir = path.join(root, 'out')
    await mkdir(outDir)
    await expect(unpackCoreContainerToFiles({
      archivePath,
      expectedBytes: packed.bytes,
      expectedSha256: packed.sha256,
      expectedAsar: packed.asar,
      expectedNetworkRuntime: packed.networkRuntime,
      expectedVersion: '0.9.2',
      asarDestPath: path.join(outDir, 'app.asar'),
      networkRuntimeDestPath: path.join(outDir, 'network-runtime.cjs'),
    })).rejects.toMatchObject({ code: 'asar-metadata-mismatch' })

    // Gzip bomb exceeding expected uncompressed ceiling (rejected before full expansion)
    const bigZeroPayload = Buffer.alloc(1024 * 1024, 0)
    const bombGzip = gzipSync(bigZeroPayload, { level: 9 })
    const rtGzip = gzipSync(runtimeBytes, { level: 9 })
    const header = Buffer.alloc(16)
    CORE_CONTAINER_MAGIC.copy(header, 0)
    header.writeUInt32LE(bombGzip.length, 8)
    header.writeUInt32LE(rtGzip.length, 12)
    const bombContainer = Buffer.concat([header, bombGzip, rtGzip])
    const bombPath = path.join(root, 'bomb.bin')
    await writeFile(bombPath, bombContainer)
    await expect(unpackCoreContainerToFiles({
      archivePath: bombPath,
      expectedBytes: bombContainer.length,
      expectedSha256: createHash('sha256').update(bombContainer).digest('hex'),
      expectedAsar: { sha256: createHash('sha256').update(bigZeroPayload).digest('hex'), bytes: 1024 },
      expectedNetworkRuntime: packed.networkRuntime,
      expectedVersion: '0.9.1',
      asarDestPath: path.join(outDir, 'bomb.asar'),
      networkRuntimeDestPath: path.join(outDir, 'bomb-runtime.cjs'),
    })).rejects.toThrow()

    // Invalid ASAR top-level entry path
    expect(() => readPhysicalAsarEmbeddedFile(asar.path, '../escape')).toThrow(CoreContainerError)
  })
})
