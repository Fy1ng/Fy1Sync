import { build } from 'vite'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readAsarEmbeddedFileFromBuffer, unpackCoreUpdateBuffer } from './build-core-update.mjs'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
export const MAX_METADATA_BYTES = 256 * 1024
const MAX_LEGACY_FRONTEND_BYTES = 48 * 1024 * 1024
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024
const MAX_CORE_ARCHIVE_BYTES = 64 * 1024 * 1024
export const MAX_HISTORY_ENTRIES = 1024
export const MAX_HISTORY_BYTES = 64 * 1024 * 1024
const HISTORY_NAME = /^[1-9][0-9]{0,15}-[a-f0-9]{64}\.json$/
export const MANIFEST_FILENAMES = ['manifest.json', 'manifest.txt']
export const MANIFEST_V2_FILENAME = 'manifest-v2.txt'
const object = value => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const DATA_SIGNER_FINGERPRINT = '382f23c7d15a6bdb8a173d124028b86784b05f2c30ebbdf9547fc3af4183343a'

/** Publisher and installed client use the same signature, path and compatibility validators. */
export async function loadOnlineUpdateValidators(workDir) {
  const directory = await makeDirectory(path.resolve(workDir ?? path.join(projectRoot, '.runtime-cache', `online-update-release-${randomUUID()}`)))
  const entry = path.join(directory, `entry-${randomUUID()}.mjs`)
  const output = `validators-${randomUUID()}.cjs`
  const source = name => JSON.stringify(path.join(projectRoot, ...name.split('/')).replaceAll('\\', '/'))
  await writeFile(entry, [
    `export { parseOnlineUpdateSource, verifyOnlineUpdateCatalog, verifyOnlineUpdateCatalogV1, verifyOnlineUpdateCatalogV2 } from ${source('electron/onlineUpdateManifest.ts')};`,
    `export { compareAppVersions } from ${source('electron/appUpdateService.ts')};`,
    `export { computeRuntimeFingerprint } from ${source('electron/coreUpdateContainer.ts')};`,
    '',
  ].join('\n'), { flag: 'wx' })
  await build({
    configFile: false, root: projectRoot, logLevel: 'warn', ssr: { noExternal: ['undici'] },
    build: {
      ssr: entry, outDir: directory, emptyOutDir: false, minify: false, sourcemap: false, target: 'node24',
      rollupOptions: { external: [/^node:/], output: { format: 'cjs', entryFileNames: output, codeSplitting: false } },
    },
  })
  return import(pathToFileURL(path.join(directory, output)).href)
}

function within(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target))
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

export async function isMacSystemRootLink(cursor, index, platform = process.platform, fs = { readlink, lstat }) {
  if (platform !== 'darwin' || index !== 0 || !['/var', '/tmp', '/etc'].includes(cursor)) return false
  const target = `/private${cursor}`
  try {
    const link = await fs.readlink(cursor)
    if (link !== target && link !== target.slice(1)) return false
    const parent = await fs.lstat('/private')
    if (!parent.isDirectory() || parent.isSymbolicLink()) return false
    const info = await fs.lstat(target)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/** Check every existing component, not just the leaf, before accessing release data. */
async function regularPath(target, directory) {
  const absolute = path.resolve(target), parsed = path.parse(absolute)
  const components = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)
  let cursor = parsed.root
  for (let index = 0; index < components.length; index++) {
    cursor = path.join(cursor, components[index])
    let info
    try { info = await lstat(cursor) } catch (error) {
      if (error.code === 'ENOENT') return path.join(cursor, ...components.slice(index + 1))
      throw new Error('无法检查更新发布路径。')
    }
    const needsDirectory = index < components.length - 1 || directory
    if (info.isSymbolicLink() && needsDirectory && await isMacSystemRootLink(cursor, index)) {
      // Use the canonical prefix for subsequent checks and directory isolation comparisons.
      cursor = `/private${cursor}`
      continue
    }
    if (info.isSymbolicLink() || (needsDirectory ? !info.isDirectory() : !info.isFile())) {
      throw new Error('更新发布路径只允许普通文件和目录，不允许符号链接或目录联接。')
    }
  }
  return cursor
}

async function makeDirectory(directory) {
  const absolute = await regularPath(directory, true)
  await mkdir(absolute, { recursive: true, mode: 0o700 })
  await regularPath(absolute, true)
  return realpath(absolute)
}

async function limitedFile(file, limit) {
  await regularPath(file, false)
  const info = await lstat(file)
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > limit) throw new Error('输入文件为空, 不是普通文件或超过大小上限.')
  const bytes = await readFile(file)
  if (bytes.length !== info.size || bytes.length > limit) throw new Error('输入文件在读取时发生变化或超过大小上限.')
  return bytes
}

async function jsonFile(file, limit = MAX_METADATA_BYTES) {
  const bytes = await limitedFile(file, limit)
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new Error('输入 JSON 无法解析, 不会发布.') }
}

async function optionalManifest(directory, name) {
  try { return await limitedFile(path.join(directory, name), MAX_METADATA_BYTES) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

const optionalManifests = directory => Promise.all(MANIFEST_FILENAMES.map(name => optionalManifest(directory, name)))

function positive(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label}必须是正安全整数.`)
  return value
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}

const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
/** Matches `electron/onlineUpdateService.ts` exact comparison (including `downloads` key order). */
const clientSameApplication = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const clientSameCore = (left, right) => JSON.stringify(left) === JSON.stringify(right)

function publicKeyFor(key) {
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('应用更新发布私钥必须使用 Ed25519.')
  return createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
}

/** Key generation is explicit and never replaces an existing application or data signing key. */
export async function generateOnlineUpdateKeys(directory) {
  const destination = await makeDirectory(directory)
  const privatePath = path.join(destination, 'private-key.pem')
  const publicPath = path.join(destination, 'public-key.spki.txt')
  for (const file of [privatePath, publicPath]) {
    try { await lstat(file); throw new Error('指定目录已有密钥, 不会覆盖.') } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const { privateKey } = generateKeyPairSync('ed25519')
  const publicKey = publicKeyFor(privateKey)
  await writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
  try { await writeFile(publicPath, `${publicKey}\n`, { flag: 'wx', mode: 0o600 }) } catch (error) {
    await regularPath(privatePath, false)
    await unlink(privatePath)
    throw error
  }
  return { privatePath, publicPath, publicKey }
}

/** Hash and optionally copy from one bounded descriptor, without buffering a whole installer. */
async function installerDigest(file, destination) {
  await regularPath(file, false)
  const handle = await open(file, 'r')
  let output
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size < 64 || before.size > MAX_INSTALLER_BYTES) throw new Error('安装包不是有效的普通文件或超过 1 GiB 上限.')
    const header = Buffer.alloc(Math.min(before.size, 1024 * 1024))
    await handle.read(header, 0, header.length, 0)
    const pe = header.readUInt32LE(60)
    if (header.toString('ascii', 0, 2) !== 'MZ' || pe < 64 || pe > header.length - 4 || !header.subarray(pe, pe + 4).equals(Buffer.from('PE\0\0'))) {
      throw new Error('安装包必须是有效的 Windows PE 可执行文件.')
    }
    if (destination) {
      await regularPath(destination, false)
      output = await open(destination, 'wx', 0o644)
    }
    const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024)
    let bytes = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, bytes)
      if (!bytesRead) break
      bytes += bytesRead
      if (bytes > MAX_INSTALLER_BYTES || bytes > before.size) throw new Error('安装包在读取时增大, 不会发布.')
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      if (output) await output.writeFile(chunk)
    }
    const after = await handle.stat()
    if (bytes !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('安装包在读取时发生变化, 不会发布.')
    if (output) await output.sync()
    return { sha256: hash.digest('hex'), bytes }
  } finally { await handle.close(); await output?.close() }
}

/** Verify a FY1CORE1 core archive, check embedded ASAR package metadata, and compute exact digests. */
async function coreArchiveDigest(file, expectedVersion) {
  const bytes = await limitedFile(file, MAX_CORE_ARCHIVE_BYTES)
  const unpacked = unpackCoreUpdateBuffer(bytes)
  if (expectedVersion) {
    const pkg = JSON.parse(readAsarEmbeddedFileFromBuffer(unpacked.asarBytes, 'package.json', 64 * 1024).toString('utf8'))
    if (pkg.name !== 'fy1sync' || pkg.version !== expectedVersion || pkg.main !== 'electron/main.cjs') {
      throw new Error('增量核心包内的应用标识或版本号与声明不符.')
    }
  }
  return {
    sha256: unpacked.sha256,
    bytes: unpacked.bytes,
    asar: unpacked.asar,
    networkRuntime: unpacked.networkRuntime,
    rawBytes: bytes,
  }
}

async function assertPublicDestination(directory) {
  let names
  try { names = await readdir(directory) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  // Retain read-only validation of legacy `frontends/` directories when reusing an existing output root.
  const allowed = ['manifest.json', 'manifest.txt', 'manifest-v2.txt', 'frontends', 'installers', 'cores', 'history', 'history-v2']
  if (names.some(name => !allowed.includes(name))) throw new Error('公开输出目录包含非更新发布文件, 请使用空目录或已有更新发布目录.')
  for (const manifestName of ['manifest.json', 'manifest.txt', 'manifest-v2.txt']) {
    if (names.includes(manifestName)) await regularPath(path.join(directory, manifestName), false)
  }
  for (const histDir of ['history', 'history-v2']) {
    if (names.includes(histDir)) await regularPath(path.join(directory, histDir), true)
  }
  for (const kind of ['frontends', 'installers', 'cores']) {
    if (!names.includes(kind)) continue
    const folder = await regularPath(path.join(directory, kind), true)
    const artifacts = await readdir(folder)
    if (artifacts.length > (kind === 'frontends' ? 1024 : 512)
      || new Set(artifacts.map(name => name.slice(0, 64))).size > 512) throw new Error('发布目录的历史文件过多, 请另建输出目录并关联 --previous.')
    for (const name of artifacts) {
      const pattern = kind === 'frontends'
        ? /^[a-f0-9]{64}\.(?:json|txt)$/
        : kind === 'installers'
          ? /^[a-f0-9]{64}\.exe$/
          : /^[a-f0-9]{64}\.bin$/
      if (!pattern.test(name)) throw new Error('公开输出目录包含非内容寻址文件.')
      const filePath = path.join(folder, name)
      const actual = kind === 'frontends'
        ? digest(await limitedFile(filePath, MAX_LEGACY_FRONTEND_BYTES))
        : kind === 'installers'
          ? (await installerDigest(filePath)).sha256
          : (await coreArchiveDigest(filePath)).sha256
      if (actual !== name.slice(0, 64)) throw new Error('已有发布文件已损坏, 不会覆盖或修改清单.')
    }
  }
}

async function removeTemporary(root, target) {
  if (path.dirname(target) !== root || !path.basename(target).startsWith('.online-update-')) throw new Error('临时发布文件路径无效.')
  try { await regularPath(target, false); await unlink(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function immutableInstaller(directory, entry, input) {
  const target = path.join(directory, `${entry.sha256}.exe`)
  await regularPath(target, false)
  try {
    if (!same(await installerDigest(target), { sha256: entry.sha256, bytes: entry.bytes })) throw new Error('已有安装包内容不一致, 不会覆盖.')
    return
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = path.join(directory, `.online-update-${randomUUID()}.tmp`)
  try {
    if (!same(await installerDigest(input, temporary), { sha256: entry.sha256, bytes: entry.bytes })) throw new Error('安装包在签名准备期间发生变化, 不会发布.')
    await regularPath(target, false)
    await rename(temporary, target)
  } finally { await removeTemporary(directory, temporary) }
}

async function immutableCoreArchive(directory, entry, rawBytes) {
  const target = path.join(directory, `${entry.sha256}.bin`)
  await regularPath(target, false)
  try {
    const existing = await coreArchiveDigest(target, entry.version)
    if (existing.sha256 !== entry.sha256 || existing.bytes !== entry.bytes) throw new Error('已有增量核心包内容不一致, 不会覆盖.')
    return
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = path.join(directory, `.online-update-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o644)
    try { await handle.writeFile(rawBytes); await handle.sync() } finally { await handle.close() }
    await regularPath(target, false)
    await rename(temporary, target)
  } finally { await removeTemporary(directory, temporary) }
}

function signedProof(bytes, directory, validators, source, expectedSchema = 1) {
  if (bytes.length > MAX_METADATA_BYTES) throw new Error('签名更新清单超过 256 KiB 上限.')
  let envelope
  try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new Error('历史签名清单无法解析.') }
  const catalog = expectedSchema === 2 && validators.verifyOnlineUpdateCatalogV2
    ? validators.verifyOnlineUpdateCatalogV2(envelope, source)
    : expectedSchema === 1 && validators.verifyOnlineUpdateCatalogV1
      ? validators.verifyOnlineUpdateCatalogV1(envelope, source)
      : validators.verifyOnlineUpdateCatalog(envelope, source)
  if (catalog.schemaVersion !== expectedSchema) {
    throw new Error(`签名清单 schemaVersion 不符，预期 ${expectedSchema}，实际 ${catalog.schemaVersion}`)
  }
  const name = `${catalog.revision}-${digest(Buffer.from(envelope.payload, 'base64'))}.json`
  // Preserve verified original bytes so compact historical manifests never bloat past MAX_METADATA_BYTES on archival.
  return { catalog, envelope, directory, name, bytes: Buffer.from(bytes) }
}

async function signedHistory(directory, validators, source, maxHistoryBytes = MAX_HISTORY_BYTES, subdir = 'history', expectedSchema = 1) {
  const history = await regularPath(path.join(directory, subdir), true)
  let names
  try { names = await readdir(history) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  if (names.length > MAX_HISTORY_ENTRIES) throw new Error('签名发布历史超过 1024 条上限, 不会丢弃历史或继续签名.')
  const proofs = []
  let total = 0
  for (const name of names.sort()) {
    if (!HISTORY_NAME.test(name)) throw new Error('发布历史目录只允许不可变签名清单, 不允许其他文件.')
    const bytes = await limitedFile(path.join(history, name), MAX_METADATA_BYTES)
    total += bytes.length
    if (total > maxHistoryBytes) throw new Error('签名发布历史超过 64 MiB 上限, 不会丢弃历史或继续签名.')
    const proof = signedProof(bytes, directory, validators, source, expectedSchema)
    if (proof.name !== name) throw new Error('发布历史文件名与签名 revision 或 payload 哈希不一致.')
    proofs.push(proof)
  }
  return proofs
}

function uniqueHistory(proofs, maxHistoryBytes = MAX_HISTORY_BYTES) {
  const entries = new Map(), revisions = new Map()
  let total = 0
  for (const proof of proofs) {
    if (proof.bytes.length > MAX_METADATA_BYTES) throw new Error('签名更新清单超过 256 KiB 上限.')
    const previous = revisions.get(proof.catalog.revision)
    if (previous !== undefined && previous !== proof.name) throw new Error('历史清单存在同版本不同签名 payload, 请检查发布历史.')
    revisions.set(proof.catalog.revision, proof.name)
    if (entries.has(proof.name)) {
      const existing = entries.get(proof.name)
      if (!same(existing.envelope, proof.envelope)) throw new Error('历史清单签名存在冲突.')
      if (proof.bytes.length > existing.bytes.length) {
        total += proof.bytes.length - existing.bytes.length
        if (total > maxHistoryBytes) throw new Error('签名发布历史超过数量或大小上限, 不会丢弃历史或继续签名.')
        entries.set(proof.name, proof)
      }
      continue
    }
    total += proof.bytes.length
    if (entries.size >= MAX_HISTORY_ENTRIES || total > maxHistoryBytes) throw new Error('签名发布历史超过数量或大小上限, 不会丢弃历史或继续签名.')
    entries.set(proof.name, proof)
  }
  return [...entries.values()].sort((a, b) => a.catalog.revision - b.catalog.revision)
}

/**
 * Null withdraws the application channel but never clears its authenticated version high-water mark.
 * Historical records retain semantic comparison (`same`) so existing branches with non-canonical
 * mirror key order can still recover by bumping `application.version`.
 */
function assertHistory(proofs, compareVersions) {
  let previous = null, application = null
  for (const proof of proofs) {
    const current = proof.catalog
    if (current.application) {
      const compared = application ? compareVersions(current.application.version, application.version) : 1
      if (compared < 0 || (compared === 0 && (!same(application, current.application) || previous?.application === null))) {
        throw new Error('历史安装包存在回退, 同版本不同内容或撤回后复用旧版本; 请提高应用版本或显式撤回.')
      }
      application = current.application
    }
    previous = current
  }
}

/**
 * Enforces v2 core channel monotonicity:
 * - Same-version core withdrawal (`core: null`) is allowed (emergency kill-switch while keeping `application`).
 * - Once withdrawn for a version, `core` cannot be re-enabled for that same version.
 * - Same-version core content/hash/fingerprint/downloads cannot be silently replaced.
 */
function assertCoreHistory(proofsV2, compareVersions) {
  assertHistory(proofsV2, compareVersions)
  let previous = null, coreHigh = null
  const withdrawnVersions = new Set()
  for (const proof of proofsV2) {
    const current = proof.catalog
    if (current.application === null && current.core !== null) {
      throw new Error('v2 历史清单存在应用已撤回但核心通道仍开启的非法状态.')
    }
    if (current.application === null && previous?.application) {
      withdrawnVersions.add(previous.application.version)
    }
    if (current.core === null && previous?.core && current.application?.version === previous.core.version) {
      withdrawnVersions.add(previous.core.version)
    }
    if (current.core) {
      if (!current.application || current.core.version !== current.application.version) {
        throw new Error('v2 历史清单中增量核心版本与完整应用版本不一致.')
      }
      if (withdrawnVersions.has(current.core.version)) {
        throw new Error('已撤回增量核心的版本不允许同版本重新启用，请提高应用版本号.')
      }
      const compared = coreHigh ? compareVersions(current.core.version, coreHigh.version) : 1
      if (compared < 0 || (compared === 0 && !same(coreHigh, current.core))) {
        throw new Error('历史增量核心包存在回退或同版本不同内容，请提高应用版本号或显式撤回.')
      }
      coreHigh = current.core
    }
    previous = current
  }
}

function assertCrossVersionAlignment(proofsV1, proofsV2) {
  const byRevV1 = new Map(proofsV1.map(proof => [proof.catalog.revision, proof]))
  for (const proofV2 of proofsV2) {
    const matchingV1 = byRevV1.get(proofV2.catalog.revision)
    if (matchingV1 && !same(matchingV1.catalog.application, proofV2.catalog.application)) {
      throw new Error(`同一 revision ${proofV2.catalog.revision} 的 v1 与 v2 清单 application 投影不一致.`)
    }
  }
}

async function immutableHistory(directory, proof) {
  if (proof.bytes.length > MAX_METADATA_BYTES) throw new Error('签名更新清单超过 256 KiB 上限.')
  const target = path.join(directory, proof.name)
  await regularPath(target, false)
  try {
    if (!same(await jsonFile(target), proof.envelope)) throw new Error('已有历史签名清单内容不一致, 不会覆盖.')
    return
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = path.join(directory, `.online-update-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o644)
    try { await handle.writeFile(proof.bytes); await handle.sync() } finally { await handle.close() }
    await regularPath(target, false)
    await rename(temporary, target)
  } finally { await removeTemporary(directory, temporary) }
}

/**
 * Shared full branch history & manifest verification used by both fast and slow publishing paths.
 * Verifies both v1 (`manifest.json`/`manifest.txt`/`history/`) and v2 (`manifest-v2.txt`/`history-v2/`).
 */
export async function loadVerifiedBranchHistory(branchDir, validators, source, maxHistoryBytes = MAX_HISTORY_BYTES) {
  const resolved = await regularPath(branchDir, true)
  const manifestBytesList = await optionalManifests(resolved)
  const presentManifestNames = []
  const visibleProofs = []
  let previousManifest
  for (let index = 0; index < MANIFEST_FILENAMES.length; index++) {
    const name = MANIFEST_FILENAMES[index]
    const bytes = manifestBytesList[index]
    if (!bytes) continue
    const verified = signedProof(bytes, resolved, validators, source, 1)
    presentManifestNames.push(name)
    if (visibleProofs.length === 0) {
      previousManifest = path.join(resolved, name)
    } else if (!same(visibleProofs[0].envelope, verified.envelope) || !same(visibleProofs[0].catalog, verified.catalog)) {
      throw new Error('分支内 manifest.json 与 manifest.txt 签名内容不一致')
    }
    visibleProofs.push(verified)
  }
  const historyProofs = await signedHistory(resolved, validators, source, maxHistoryBytes, 'history', 1)
  const allProofs = uniqueHistory([...historyProofs, ...visibleProofs], maxHistoryBytes)
  assertHistory(allProofs, validators.compareAppVersions)

  const manifestV2Bytes = await optionalManifest(resolved, MANIFEST_V2_FILENAME)
  const visibleProofsV2 = manifestV2Bytes ? [signedProof(manifestV2Bytes, resolved, validators, source, 2)] : []
  const previousManifestV2 = manifestV2Bytes ? path.join(resolved, MANIFEST_V2_FILENAME) : undefined
  const historyProofsV2 = await signedHistory(resolved, validators, source, maxHistoryBytes, 'history-v2', 2)
  const allProofsV2 = uniqueHistory([...historyProofsV2, ...visibleProofsV2], maxHistoryBytes)
  assertCoreHistory(allProofsV2, validators.compareAppVersions)
  assertCrossVersionAlignment(allProofs, allProofsV2)

  const maxV1Revision = allProofs.reduce((max, item) => Math.max(max, item.catalog.revision), 0)
  const maxV2Revision = allProofsV2.reduce((max, item) => Math.max(max, item.catalog.revision), 0)
  const maxRevision = Math.max(maxV1Revision, maxV2Revision)
  return {
    previousManifest,
    existingCatalog: visibleProofs[0]?.catalog ?? null,
    existingEnvelope: visibleProofs[0]?.envelope ?? null,
    presentManifestNames,
    previousManifestV2,
    existingCatalogV2: visibleProofsV2[0]?.catalog ?? null,
    existingEnvelopeV2: visibleProofsV2[0]?.envelope ?? null,
    hasV2Manifest: Boolean(manifestV2Bytes),
    maxV1Revision,
    maxV2Revision,
    maxRevision,
    historyProofs,
    allProofs,
    historyProofsV2,
    allProofsV2,
  }
}

/** Prepare authenticated artifacts locally. No request, Git command or release upload is performed. */
export async function prepareOnlineUpdateRelease(options) {
  const validators = options.validators ?? await loadOnlineUpdateValidators(options.workDir)
  const maxHistoryBytes = options.maxHistoryBytes === undefined ? MAX_HISTORY_BYTES : positive(options.maxHistoryBytes, '历史字节上限 ')
  const catalogRevision = positive(options.catalogRevision, '清单 revision ')
  const destination = await regularPath(options.destination, true)
  const privateKeyPath = await regularPath(options.privateKeyPath, false)
  const sourcePath = await regularPath(options.sourcePath, false)
  if (within(destination, privateKeyPath) || within(path.dirname(privateKeyPath), destination)
    || within(destination, sourcePath) || within(path.dirname(sourcePath), destination)) {
    throw new Error('公开输出必须与私钥目录和来源配置目录隔离.')
  }
  if (options.dropApplication && (options.applicationDescriptorPath || options.installerPath)) throw new Error('不能同时更新和撤回同一个通道.')
  if (!!options.applicationDescriptorPath !== !!options.installerPath) throw new Error('完整应用更新必须同时指定 --application 和 --installer.')
  if (options.dropCore && (options.coreDescriptorPath || options.coreArchivePath)) throw new Error('不能同时更新和撤回增量核心通道.')
  if (!!options.coreDescriptorPath !== !!options.coreArchivePath) throw new Error('增量核心更新必须同时指定 --core-descriptor 和 --core.')
  if (options.dropApplication && (options.coreDescriptorPath || options.coreArchivePath)) throw new Error('撤回完整应用通道时不允许同时发布增量核心包.')

  let privateKey
  try { privateKey = createPrivateKey(await limitedFile(privateKeyPath, 16_384)) } catch { throw new Error('无法读取有效的应用更新发布私钥.') }
  const publicKey = publicKeyFor(privateKey)
  const source = validators.parseOnlineUpdateSource(await jsonFile(sourcePath, 16_384))
  if (source && digest(Buffer.from(source.publicKey, 'base64')) === DATA_SIGNER_FINGERPRINT) {
    throw new Error('应用代码更新不能使用数据发布密钥.')
  }
  if (!source || source.publicKey !== publicKey) throw new Error('发布私钥与来源配置的公钥不匹配.')
  await assertPublicDestination(destination)

  const destinationManifests = await optionalManifests(destination)
  const destinationManifestV2 = await optionalManifest(destination, MANIFEST_V2_FILENAME)
  const destinationHistory = await signedHistory(destination, validators, source, maxHistoryBytes, 'history', 1)
  const destinationHistoryV2 = await signedHistory(destination, validators, source, maxHistoryBytes, 'history-v2', 2)
  const visibleManifests = destinationManifests.filter(Boolean).map(bytes => signedProof(bytes, destination, validators, source, 1))
  const visibleManifestsV2 = destinationManifestV2 ? [signedProof(destinationManifestV2, destination, validators, source, 2)] : []
  const importedHistory = []
  const importedHistoryV2 = []
  const importedHistoryDirs = new Set([destination])

  if (options.previousManifest) {
    const previousPath = await regularPath(options.previousManifest, false)
    const containingDirectory = path.dirname(previousPath), name = path.basename(previousPath)
    const previousDirectory = path.basename(containingDirectory) === 'history' && HISTORY_NAME.test(name) ? path.dirname(containingDirectory) : containingDirectory
    if (previousDirectory !== destination || !destinationManifests[MANIFEST_FILENAMES.indexOf(name)]) {
      visibleManifests.push(signedProof(await limitedFile(previousPath, MAX_METADATA_BYTES), previousDirectory, validators, source, 1))
    }
    if (!importedHistoryDirs.has(previousDirectory)) {
      importedHistoryDirs.add(previousDirectory)
      if (MANIFEST_FILENAMES.includes(name)) {
        const sibling = await optionalManifest(previousDirectory, MANIFEST_FILENAMES.find(filename => filename !== name))
        if (sibling) visibleManifests.push(signedProof(sibling, previousDirectory, validators, source, 1))
      }
      const prevV2 = await optionalManifest(previousDirectory, MANIFEST_V2_FILENAME)
      if (prevV2) visibleManifestsV2.push(signedProof(prevV2, previousDirectory, validators, source, 2))
      importedHistory.push(...await signedHistory(previousDirectory, validators, source, maxHistoryBytes, 'history', 1))
      importedHistoryV2.push(...await signedHistory(previousDirectory, validators, source, maxHistoryBytes, 'history-v2', 2))
    }
  }
  if (options.previousHistoryDir) {
    const historyRoot = await regularPath(options.previousHistoryDir, true)
    if (!importedHistoryDirs.has(historyRoot)) {
      importedHistoryDirs.add(historyRoot)
      const prevV2 = await optionalManifest(historyRoot, MANIFEST_V2_FILENAME)
      if (prevV2) visibleManifestsV2.push(signedProof(prevV2, historyRoot, validators, source, 2))
      importedHistory.push(...await signedHistory(historyRoot, validators, source, maxHistoryBytes, 'history', 1))
      importedHistoryV2.push(...await signedHistory(historyRoot, validators, source, maxHistoryBytes, 'history-v2', 2))
    }
  }

  const previousCatalogs = uniqueHistory([...destinationHistory, ...importedHistory, ...visibleManifests], maxHistoryBytes)
  const previousCatalogsV2 = uniqueHistory([...destinationHistoryV2, ...importedHistoryV2, ...visibleManifestsV2], maxHistoryBytes)
  assertHistory(previousCatalogs, validators.compareAppVersions)
  assertCoreHistory(previousCatalogsV2, validators.compareAppVersions)
  assertCrossVersionAlignment(previousCatalogs, previousCatalogsV2)

  if (previousCatalogs.some(proof => catalogRevision <= proof.catalog.revision)
    || previousCatalogsV2.some(proof => catalogRevision <= proof.catalog.revision)) {
    throw new Error('新清单 revision 必须大于全部已签名历史清单, 包括未完成发布的预留版本.')
  }

  const emitV2 = Boolean(
    options.emitV2
    || options.coreDescriptorPath
    || options.coreArchivePath
    || options.dropCore
    || previousCatalogsV2.length > 0,
  )

  // A signed reservation from a failed preparation must not resurrect an inactive channel.
  const previous = [...visibleManifests].sort((a, b) => a.catalog.revision - b.catalog.revision).at(-1)
  const previousV2 = [...visibleManifestsV2].sort((a, b) => a.catalog.revision - b.catalog.revision).at(-1)
  let application = options.dropApplication ? null : previous?.catalog.application ?? null
  if (options.applicationDescriptorPath) {
    const descriptor = await jsonFile(options.applicationDescriptorPath)
    if (!object(descriptor) || Object.keys(descriptor).length !== 5 || Object.keys(descriptor).some(key => !['version', 'platform', 'arch', 'notes', 'downloads'].includes(key))) {
      throw new Error('安装包描述只允许 version, platform, arch, notes, downloads; 哈希和大小由工具计算.')
    }
    if (!options.installerPath.toLowerCase().endsWith('.exe')) throw new Error('安装包必须是 .exe 文件.')
    application = { ...descriptor, ...await installerDigest(options.installerPath) }
  }
  if (!previous && !application && !options.dropApplication) throw new Error('必须指定安装包或显式撤回通道, 不会误发布空清单.')

  let core = null
  let coreRawBytes = null
  if (emitV2) {
    if (options.dropApplication || options.dropCore || !application) {
      core = null
    } else if (options.coreDescriptorPath) {
      const descriptor = await jsonFile(options.coreDescriptorPath)
      const allowedCoreKeys = ['version', 'platform', 'arch', 'runtimeFingerprint', 'downloads']
      if (!object(descriptor) || Object.keys(descriptor).length !== allowedCoreKeys.length
        || Object.keys(descriptor).some(key => !allowedCoreKeys.includes(key))) {
        throw new Error('增量核心描述只允许 version, platform, arch, runtimeFingerprint, downloads; 哈希和大小由工具计算.')
      }
      if (!options.coreArchivePath.toLowerCase().endsWith('.bin')) throw new Error('增量核心包必须是 .bin 文件.')
      if (descriptor.version !== application.version) throw new Error('增量核心版本必须与完整应用版本一致.')
      const measured = await coreArchiveDigest(options.coreArchivePath, descriptor.version)
      if (options.expectedCoreDigest) {
        const expected = options.expectedCoreDigest
        if (measured.sha256 !== expected.sha256
          || measured.bytes !== expected.bytes
          || !same(measured.asar, expected.asar)
          || !same(measured.networkRuntime, expected.networkRuntime)) {
          throw new Error('增量核心包在交叉校验后发生变化，拒绝签发.')
        }
      }
      coreRawBytes = measured.rawBytes
      core = {
        version: descriptor.version,
        platform: descriptor.platform,
        arch: descriptor.arch,
        runtimeFingerprint: descriptor.runtimeFingerprint,
        sha256: measured.sha256,
        bytes: measured.bytes,
        asar: measured.asar,
        networkRuntime: measured.networkRuntime,
        downloads: descriptor.downloads,
      }
    } else if (previousV2?.catalog.core && application && previousV2.catalog.core.version === application.version) {
      core = previousV2.catalog.core
    }
  }

  // Always serialize 5 wire keys with `frontend: null` for v1 so existing clients (<= v0.9.0) remain compatible.
  const wireCatalogV1 = { kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: catalogRevision, frontend: null, application }
  const payloadV1 = Buffer.from(JSON.stringify(canonical(wireCatalogV1)))
  const envelopeV1 = { payload: payloadV1.toString('base64'), signature: sign(null, payloadV1, privateKey).toString('base64') }
  const manifestV1 = Buffer.from(`${JSON.stringify(envelopeV1, null, 2)}\n`)
  if (manifestV1.length > MAX_METADATA_BYTES) throw new Error('签名更新清单超过 256 KiB 上限.')
  const newProof = signedProof(manifestV1, destination, validators, source, 1)
  if (newProof.catalog.application) {
    for (const old of previousCatalogs.map(item => item.catalog.application).filter(Boolean)) {
      const compared = validators.compareAppVersions(newProof.catalog.application.version, old.version)
      if (compared < 0 || (compared === 0 && (!clientSameApplication(newProof.catalog.application, old)
        || previous?.catalog.application === null || previousCatalogs.at(-1)?.catalog.application === null))) {
        throw new Error('安装包变更, 镜像键顺序与既有签名不一致或撤回后重新发布时必须提高应用版本, 不允许降级或复用旧版本.')
      }
    }
  }
  const nextHistory = uniqueHistory([...previousCatalogs, newProof], maxHistoryBytes)
  assertHistory(nextHistory, validators.compareAppVersions)

  let manifestV2 = null
  let newProofV2 = null
  let nextHistoryV2 = []
  if (emitV2) {
    const wireCatalogV2 = {
      kind: 'fy1sync-update-catalog',
      schemaVersion: 2,
      revision: catalogRevision,
      application,
      core,
    }
    const payloadV2 = Buffer.from(JSON.stringify(canonical(wireCatalogV2)))
    const envelopeV2 = { payload: payloadV2.toString('base64'), signature: sign(null, payloadV2, privateKey).toString('base64') }
    manifestV2 = Buffer.from(`${JSON.stringify(envelopeV2, null, 2)}\n`)
    if (manifestV2.length > MAX_METADATA_BYTES) throw new Error('v2 签名更新清单超过 256 KiB 上限.')
    newProofV2 = signedProof(manifestV2, destination, validators, source, 2)
    if (newProofV2.catalog.core) {
      for (const oldCore of previousCatalogsV2.map(item => item.catalog.core).filter(Boolean)) {
        const compared = validators.compareAppVersions(newProofV2.catalog.core.version, oldCore.version)
        if (compared < 0 || (compared === 0 && !clientSameCore(newProofV2.catalog.core, oldCore))) {
          throw new Error('增量核心包变更或镜像键顺序与既有签名不一致时必须提高应用版本.')
        }
      }
    }
    nextHistoryV2 = uniqueHistory([...previousCatalogsV2, newProofV2], maxHistoryBytes)
    assertCoreHistory(nextHistoryV2, validators.compareAppVersions)
    assertCrossVersionAlignment(nextHistory, nextHistoryV2)
  }

  await makeDirectory(destination)
  const lockPath = path.join(destination, '.online-update-release.lock')
  let lock
  try { lock = await open(lockPath, 'wx', 0o600) } catch { throw new Error('发布目录正被使用或残留发布锁, 请先检查原有任务.') }
  const temporaryManifests = MANIFEST_FILENAMES.map(() => path.join(destination, `.online-update-${randomUUID()}.tmp`))
  const temporaryManifestV2 = emitV2 ? path.join(destination, `.online-update-${randomUUID()}.tmp`) : null
  try {
    const currentManifests = await optionalManifests(destination)
    if (currentManifests.some((current, index) => current === null ? destinationManifests[index] !== null : !destinationManifests[index]?.equals(current))) throw new Error('输出目录清单已被其他任务修改, 请重新检查发布版本.')
    const currentManifestV2 = await optionalManifest(destination, MANIFEST_V2_FILENAME)
    if (currentManifestV2 === null ? destinationManifestV2 !== null : !destinationManifestV2?.equals(currentManifestV2)) throw new Error('输出目录 v2 清单已被其他任务修改, 请重新检查发布版本.')
    const currentHistory = await signedHistory(destination, validators, source, maxHistoryBytes, 'history', 1)
    if (!same(currentHistory.map(proof => [proof.name, proof.envelope]), destinationHistory.map(proof => [proof.name, proof.envelope]))) throw new Error('输出目录签名历史已被其他任务修改, 请重新检查发布版本.')
    const currentHistoryV2 = await signedHistory(destination, validators, source, maxHistoryBytes, 'history-v2', 2)
    if (!same(currentHistoryV2.map(proof => [proof.name, proof.envelope]), destinationHistoryV2.map(proof => [proof.name, proof.envelope]))) throw new Error('输出目录 v2 签名历史已被其他任务修改, 请重新检查发布版本.')

    const historyDirectory = await makeDirectory(path.join(destination, 'history'))
    for (const proof of nextHistory) await immutableHistory(historyDirectory, proof)
    if (emitV2) {
      const historyV2Directory = await makeDirectory(path.join(destination, 'history-v2'))
      for (const proof of nextHistoryV2) await immutableHistory(historyV2Directory, proof)
    }
    if (options.installerPath && newProof.catalog.application) {
      await immutableInstaller(await makeDirectory(path.join(destination, 'installers')), newProof.catalog.application, options.installerPath)
    }
    if (options.coreArchivePath && newProofV2?.catalog.core && coreRawBytes) {
      await immutableCoreArchive(await makeDirectory(path.join(destination, 'cores')), newProofV2.catalog.core, coreRawBytes)
    }

    for (const temporary of temporaryManifests) {
      const handle = await open(temporary, 'wx', 0o644)
      try { await handle.writeFile(manifestV1); await handle.sync() } finally { await handle.close() }
    }
    if (temporaryManifestV2 && manifestV2) {
      const handle = await open(temporaryManifestV2, 'wx', 0o644)
      try { await handle.writeFile(manifestV2); await handle.sync() } finally { await handle.close() }
    }

    const manifestPaths = MANIFEST_FILENAMES.map(name => path.join(destination, name))
    for (const target of manifestPaths) await regularPath(target, false)
    for (const [index, target] of manifestPaths.entries()) await rename(temporaryManifests[index], target)
    if (temporaryManifestV2) {
      const v2Path = path.join(destination, MANIFEST_V2_FILENAME)
      await regularPath(v2Path, false)
      await rename(temporaryManifestV2, v2Path)
    }
  } finally {
    try {
      for (const temporary of temporaryManifests) await removeTemporary(destination, temporary)
      if (temporaryManifestV2) await removeTemporary(destination, temporaryManifestV2)
    } finally {
      await lock.close()
      await regularPath(lockPath, false)
      await unlink(lockPath)
    }
  }
  return {
    catalog: newProof.catalog,
    catalogV2: newProofV2?.catalog ?? null,
    source,
    destination,
    manifestPath: path.join(destination, 'manifest.json'),
    manifestV2Path: emitV2 ? path.join(destination, MANIFEST_V2_FILENAME) : null,
  }
}

export const help = `应用更新离线发布工具

生成独立的 Ed25519 应用发布密钥, 不覆盖已有密钥:
  node scripts/online-update-release.mjs keygen --out <private-dir>

生成完整应用更新清单 (可选同时签发 v2 增量核心清单):
  node scripts/online-update-release.mjs prepare --application <descriptor.json> --installer <setup.exe> --catalog-revision <n> --out <public-dir> --key <private-key.pem> --source <source.json>

可选参数:
  --previous <manifest.json|manifest.txt> 前次签名清单, 所在目录须保留 history/
  --core-descriptor <core.json>           增量核心包描述 (version, platform, arch, runtimeFingerprint, downloads)
  --core <Fy1Sync-*-win-x64-core.bin>     增量核心包二进制文件
  --emit-v2                               同时签发 manifest-v2.txt 与 history-v2/
  --drop-core                             显式撤回增量核心通道 (保留完整安装包通道)
  --drop-application                      显式撤回完整应用通道 (同时撤回增量核心通道)

完整安装包描述包含 version, platform, arch, notes, downloads.
history/ 与 history-v2/ 分别保留不可变 v1/v2 签名历史, 撤回或准备失败不重置版本.
本工具只生成本地文件, 不联网, 不上传, 不执行 Git 命令或安装包. 私钥不进入输出目录.
`

function argumentsFor(argv) {
  const args = {}, flags = new Set(['--drop-application', '--drop-core', '--emit-v2'])
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    if (!/^--[a-z0-9-]+$/.test(name) || Object.hasOwn(args, name)) throw new Error('命令参数无效或重复.')
    if (flags.has(name)) { args[name] = true; continue }
    const value = argv[++index]
    if (!value || value.startsWith('--')) throw new Error('命令参数缺少值.')
    args[name] = value
  }
  return args
}

export async function runOnlineUpdateRelease(argv) {
  if (!argv.length || ['help', '--help', '-h'].includes(argv[0])) { process.stdout.write(help); return }
  const command = argv[0], args = argumentsFor(argv.slice(1))
  if (command === 'keygen') {
    if (!args['--out'] || Object.keys(args).some(key => key !== '--out')) throw new Error('keygen 只接受 --out <private-dir>.')
    await generateOnlineUpdateKeys(args['--out'])
    process.stdout.write('应用更新密钥已生成到指定私有目录. 私钥不会输出到终端.\n')
    return
  }
  if (command !== 'prepare') throw new Error('未知命令, 请使用 --help.')
  const allowed = ['--catalog-revision', '--out', '--key', '--source', '--previous', '--application', '--installer', '--core-descriptor', '--core', '--emit-v2', '--drop-application', '--drop-core']
  if (Object.keys(args).some(name => !allowed.includes(name)) || ['--out', '--key', '--source', '--catalog-revision'].some(name => typeof args[name] !== 'string')) throw new Error('prepare 参数缺失或包含未知选项, 请使用 --help.')
  if (!/^[1-9][0-9]*$/.test(args['--catalog-revision'])) throw new Error('revision 必须是正安全整数.')
  const result = await prepareOnlineUpdateRelease({
    destination: args['--out'], privateKeyPath: args['--key'], sourcePath: args['--source'], catalogRevision: Number(args['--catalog-revision']),
    previousManifest: args['--previous'], applicationDescriptorPath: args['--application'], installerPath: args['--installer'],
    coreDescriptorPath: args['--core-descriptor'], coreArchivePath: args['--core'],
    emitV2: args['--emit-v2'] === true,
    dropApplication: args['--drop-application'] === true,
    dropCore: args['--drop-core'] === true,
  })
  process.stdout.write(`已离线生成应用更新清单 revision ${result.catalog.revision}. 尚未上传或发布.\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runOnlineUpdateRelease(process.argv.slice(2)) } catch (error) {
    process.stderr.write(`更新发布准备失败: ${error instanceof Error ? error.message : '未知错误'}\n`)
    process.exitCode = 1
  }
}
