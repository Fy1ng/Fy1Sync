import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
if (process.platform === 'darwin') {
  await (await import('./check-package-mac.mjs')).checkMacPackage()
  process.exit(0)
}
if (process.platform === 'linux') {
  await (await import('./check-package-linux.mjs')).checkLinuxPackage()
  process.exit(0)
}
import { fingerprintRelease, verifyPackageArchive } from './package-archive.mjs'
import { unpackCoreUpdateBuffer } from './build-core-update.mjs'
import { assertRequiredPackageLicenses } from './packaging-platform.mjs'
import {
  containsForbiddenBundledSlug,
  expectedAsarBundledPluginPaths,
  verifyAsarBundledPlugins,
} from './bundled-plugins.mjs'
const require = createRequire(import.meta.url)
const { extractFile, listPackage } = require('@electron/asar')
const root = fileURLToPath(new URL('../', import.meta.url))
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const evidence = path.resolve(root, process.env.STREAM_SYNC_PACKAGE_EVIDENCE ?? '.runtime-cache/p7-20261023')
if (!evidence.startsWith(path.join(root, '.runtime-cache') + path.sep)) throw new Error('Package evidence must be under the local runtime cache')
await mkdir(evidence, { recursive: true })
const directory = path.join(root, '.release', 'win-unpacked')
const resources = path.join(directory, 'resources')
const forbidden = /(?:^|\/)(?:test-sources|cookies|login-cookies|browser-profile|\.runtime-cache|\.tools|\.git|\.env[^/]*)(?:\/|$)/i
function forbiddenPath(name) {
  if (containsForbiddenBundledSlug(name)) return true
  // This is locked undici implementation code, not browser/account cookie data.
  if (/^(?:resources\/tools\/)?provider\/server\/node_modules\/undici\/lib\/web\/cookies(?:\/|$)/.test(name)) return false
  return forbidden.test(name)
}
async function hash(file) { const h = createHash('sha256'); for await (const bytes of createReadStream(file)) h.update(bytes); return h.digest('hex') }
async function walk(dir, prefix = '') {
  const result = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) throw new Error('Symlink in release')
    const relative = prefix + e.name
    if (forbiddenPath(relative)) throw new Error('Forbidden release path: ' + relative)
    if (e.isDirectory()) result.push(...await walk(path.join(dir, e.name), relative + '/'))
    else result.push(relative)
  }
  return result
}
// 1. Verify minimal immutable outer bootstrapper `resources/app.asar`.
const bootstrapAsarPath = path.join(resources, 'app.asar')
const bootstrapAsar = listPackage(bootstrapAsarPath).map(name => name.replaceAll('\\', '/').replace(/^\//, ''))
if (bootstrapAsar.length !== 2 || !bootstrapAsar.includes('package.json') || !bootstrapAsar.includes('bootstrap.cjs')) {
  throw new Error('Unexpected outer bootstrapper ASAR entries: ' + bootstrapAsar.join(', '))
}
const bootstrapMetadata = JSON.parse(extractFile(bootstrapAsarPath, 'package.json').toString('utf8'))
if (bootstrapMetadata.name !== 'fy1sync' || bootstrapMetadata.version !== version || bootstrapMetadata.main !== 'bootstrap.cjs') {
  throw new Error('Unexpected outer bootstrapper package.json metadata')
}
const bootstrapCode = extractFile(bootstrapAsarPath, 'bootstrap.cjs')
if (!bootstrapCode.length || !bootstrapCode.equals(await readFile(path.join(root, 'dist', 'bootstrap', 'bootstrap.cjs')))) {
  throw new Error('Outer bootstrap.cjs differs from verified build')
}
const legacyUnpacked = await lstat(path.join(resources, 'app.asar.unpacked')).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
if (legacyUnpacked) throw new Error('Windows A/B build must not ship legacy resources/app.asar.unpacked')
if (!(await stat(path.join(directory, 'Fy1Sync.exe'))).isFile()) throw new Error('Fy1Sync executable is missing')

// 2. Verify initial A/B core slot (`resources/core/state.json`, `a/slot.json`, `a/app.asar`, `a/network-runtime.cjs`).
const coreRoot = path.join(resources, 'core')
const coreStatePath = path.join(coreRoot, 'state.json')
const coreSlotAReceiptPath = path.join(coreRoot, 'a', 'slot.json')
const coreAsarPath = path.join(coreRoot, 'a', 'app.asar')
const coreNetworkRuntimePath = path.join(coreRoot, 'a', 'network-runtime.cjs')
const coreState = JSON.parse(await readFile(coreStatePath, 'utf8'))
const coreSlotAReceiptStat = await lstat(coreSlotAReceiptPath)
const coreAsarStat = await lstat(coreAsarPath)
const coreNetworkRuntimeStat = await lstat(coreNetworkRuntimePath)
if (!coreSlotAReceiptStat.isFile() || coreSlotAReceiptStat.isSymbolicLink()
  || !coreAsarStat.isFile() || coreAsarStat.isSymbolicLink()
  || !coreNetworkRuntimeStat.isFile() || coreNetworkRuntimeStat.isSymbolicLink()) {
  throw new Error('Core slot A files must be regular physical files')
}
const coreSlotAReceipt = JSON.parse(await readFile(coreSlotAReceiptPath, 'utf8'))
const coreAsarRaw = await readFile(coreAsarPath)
const coreNetworkRuntimeRaw = await readFile(coreNetworkRuntimePath)
if (!coreNetworkRuntimeRaw.equals(await readFile(path.join(root, 'dist', 'electron', 'network-runtime.cjs')))) {
  throw new Error('Core slot A network-runtime.cjs differs from verified build')
}
const coreAsarSha = createHash('sha256').update(coreAsarRaw).digest('hex')
const coreNetworkRuntimeSha = createHash('sha256').update(coreNetworkRuntimeRaw).digest('hex')
if (coreState.schemaVersion !== 1 || coreState.phase !== 'committed' || coreState.activeSlot !== 'a' || coreState.version !== version
  || coreState.asarSha256 !== coreAsarSha || coreState.asarBytes !== coreAsarRaw.length
  || coreState.networkRuntimeSha256 !== coreNetworkRuntimeSha || coreState.networkRuntimeBytes !== coreNetworkRuntimeRaw.length) {
  throw new Error('Packaged resources/core/state.json does not match core slot A files')
}
if (coreSlotAReceipt.schemaVersion !== 1 || coreSlotAReceipt.slot !== 'a' || coreSlotAReceipt.committed !== true
  || coreSlotAReceipt.version !== version || coreSlotAReceipt.asarSha256 !== coreAsarSha
  || coreSlotAReceipt.asarBytes !== coreAsarRaw.length || coreSlotAReceipt.networkRuntimeSha256 !== coreNetworkRuntimeSha
  || coreSlotAReceipt.networkRuntimeBytes !== coreNetworkRuntimeRaw.length) {
  throw new Error('Packaged resources/core/a/slot.json does not match core slot A files')
}
const asar = listPackage(coreAsarPath).map(name => name.replaceAll('\\', '/').replace(/^\//, ''))
const applicationMetadata = JSON.parse(extractFile(coreAsarPath, 'package.json').toString('utf8'))
if (applicationMetadata.name !== 'fy1sync' || applicationMetadata.version !== version || applicationMetadata.main !== 'electron/main.cjs') {
  throw new Error('Unexpected Fy1Sync core application metadata')
}
const allowedBundledPluginPaths = expectedAsarBundledPluginPaths(root)
for (const name of asar) {
  if (containsForbiddenBundledSlug(name)) throw new Error('Forbidden plugin entry in core ASAR: ' + name)
  if (!/^(?:package\.json|electron(?:\/(?:main|preload|login-card-preload|plugin-worker)\.cjs)?|electron\/icon\.png|client(?:\/assets)?|client\/index\.html|client\/assets\/(?:[A-Za-z0-9_.-]+\.(?:js|css|wasm|woff2)|live-action-span-[A-Za-z0-9_-]+\.bin))$/.test(name)
    && !allowedBundledPluginPaths.has(name)) {
    throw new Error('Unexpected core ASAR entry: ' + name)
  }
}
const bundledPluginsCheck = await verifyAsarBundledPlugins({ asarPath: coreAsarPath, rootDir: root })
const spanAsarEntries = asar.filter(name => /^client\/assets\/live-action-span-[A-Za-z0-9_-]+\.bin$/.test(name))
if (spanAsarEntries.length !== 1) throw new Error(`Expected exactly 1 packaged SPAN weights entry in core ASAR, found ${spanAsarEntries.length}`)
const spanManifest = JSON.parse(await readFile(path.join(root, 'src', 'media', 'upscale', 'models', 'live-action-span.json'), 'utf8'))
const spanAsarBytes = extractFile(coreAsarPath, path.normalize(spanAsarEntries[0]))
if (spanAsarBytes.length !== spanManifest.bytes || createHash('sha256').update(spanAsarBytes).digest('hex') !== spanManifest.sha256) {
  throw new Error('Packaged SPAN weights in core ASAR differ from live-action-span.json')
}
const loginCardEntry = extractFile(coreAsarPath, path.normalize('electron/login-card-preload.cjs'))
if (!loginCardEntry.length || !loginCardEntry.equals(await readFile(path.join(root, 'dist', 'electron', 'login-card-preload.cjs')))) throw new Error('The isolated login preload is missing or differs from the verified build')
if (!extractFile(coreAsarPath, path.normalize('electron/icon.png')).equals(await readFile(path.join(root, 'packaging', 'icon.png')))) throw new Error('The runtime application icon differs from the release artwork')
const fyPluginIconPath = path.join(resources, 'icons', 'fy-plugin.ico')
const fyPluginIconStat = await lstat(fyPluginIconPath)
if (!fyPluginIconStat.isFile() || fyPluginIconStat.isSymbolicLink()
  || !(await readFile(fyPluginIconPath)).equals(await readFile(path.join(root, 'packaging', 'fy-plugin.ico')))) {
  throw new Error('The packaged .fy plugin file icon is missing or differs from the release artwork')
}
const browserHelper = path.join(resources, 'native', 'browser-credentials.exe')
const browserHelperManifest = JSON.parse(await readFile(path.join(resources, 'native', 'browser-credentials.json'), 'utf8'))
if (browserHelperManifest.protocolVersion !== 1 || browserHelperManifest.file !== 'browser-credentials.exe'
  || (await stat(browserHelper)).size !== browserHelperManifest.size || await hash(browserHelper) !== browserHelperManifest.sha256
  || !extractFile(coreAsarPath, path.normalize('electron/main.cjs')).includes(Buffer.from(browserHelperManifest.sha256))) {
  throw new Error('The native browser credential helper differs from the trusted main-process build')
}
const actual = await walk(path.join(resources, 'tools'))
await assertRequiredPackageLicenses({ toolsDir: path.join(resources, 'tools'), electronLicenseDir: directory })
const inventory = JSON.parse(await readFile(path.join(resources, 'tools', 'inventory.json'), 'utf8'))
const expected = new Set(inventory.map(e => e.file)); expected.add('inventory.json')
if (actual.length !== expected.size || actual.some(name => !expected.has(name))) throw new Error('Tool resource inventory differs from packaged files')
for (const entry of inventory) {
  if (typeof entry.file !== 'string' || entry.file.includes('\\') || entry.file.startsWith('/') || entry.file.split('/').includes('..')) throw new Error('Invalid inventory entry')
  const file = path.join(resources, 'tools', entry.file)
  if ((await stat(file)).size !== entry.size || await hash(file) !== entry.sha256) throw new Error('Packaged tool hash mismatch: ' + entry.file)
}
const releaseFiles = (await readdir(path.join(root, '.release'))).filter(name => name.startsWith(`Fy1Sync-${version}-`) && /\.(zip|exe|bin)$/.test(name))
const expectedArtifacts = new Set([
  `Fy1Sync-${version}-win-x64-portable.zip`,
  `Fy1Sync-${version}-win-x64-nsis.exe`,
  `Fy1Sync-${version}-win-x64-core.bin`,
])
if (releaseFiles.length !== expectedArtifacts.size || releaseFiles.some(name => !expectedArtifacts.has(name))) throw new Error('The named Fy1Sync ZIP, NSIS, and core.bin artifacts are required')
const artifacts = []
const unpacked = await fingerprintRelease(directory, { forbiddenPath })
for (const name of releaseFiles) {
  const file = path.join(root, '.release', name)
  const artifact = { file, size: (await stat(file)).size, sha256: await hash(file) }
  artifacts.push(artifact)
  if (name.endsWith('.zip')) {
    artifact.contents = await verifyPackageArchive(file, unpacked, { forbiddenPath })
  } else if (name.endsWith('.bin')) {
    const unpackedCore = unpackCoreUpdateBuffer(await readFile(file))
    if (!unpackedCore.asarBytes.equals(coreAsarRaw) || !unpackedCore.networkRuntimeBytes.equals(coreNetworkRuntimeRaw)) {
      throw new Error('Core update archive contents differ from packaged resources/core/a files')
    }
    artifact.core = { asar: unpackedCore.asar, networkRuntime: unpackedCore.networkRuntime }
  }
}
const report = {
  bootstrapAsarEntries: bootstrapAsar,
  asarEntries: asar,
  bundledPlugins: bundledPluginsCheck.manifest.plugins.map(entry => ({
    slug: entry.slug,
    id: entry.id,
    version: entry.version,
    bytes: entry.bytes,
    sha256: entry.sha256,
  })),
  bundledPluginsTotalBytes: bundledPluginsCheck.totalBytes,
  toolFiles: actual.length,
  artifacts,
  status: 'local-evaluation-only',
  ffmpegBuildId: JSON.parse(await readFile(path.join(resources, 'tools', 'tools-lock.json'), 'utf8')).ffmpegBuildId,
}
await writeFile(path.join(evidence, 'package-report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
