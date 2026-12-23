import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeMaxInstallDir, packagingTarget } from './packaging-platform.mjs'
import { stageBundledPlugins, verifyAsarBundledPlugins } from './bundled-plugins.mjs'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar')

const root = fileURLToPath(new URL('../', import.meta.url))
const target = packagingTarget()
const preparedLock = JSON.parse(await readFile(path.join(root, '.packaging', 'tools', 'tools-lock.json'), 'utf8'))
if (preparedLock.target !== target.target) throw new Error('预备工具与当前打包平台/架构不一致, 请重新运行 tools:prepare')

async function listRelativeFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  const result = []
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error(`Symlink in staged resources: ${prefix}${entry.name}`)
    const relative = prefix + entry.name
    if (entry.isDirectory()) {
      result.push(...await listRelativeFiles(path.join(directory, entry.name), relative + '/'))
    } else if (entry.isFile()) {
      result.push(relative)
    }
  }
  return result
}

// Verify Electron and Chromium license files exist in electronDist before packaging on all platforms.
for (const name of ['LICENSE', 'LICENSES.chromium.html']) {
  const licensePath = path.join(root, 'node_modules', 'electron', 'dist', name)
  const info = await stat(licensePath).catch(() => null)
  const linkInfo = await lstat(licensePath).catch(() => null)
  if (!info || !linkInfo || !linkInfo.isFile() || linkInfo.isSymbolicLink() || info.size <= 0) {
    throw new Error(`Electron 发行版缺失许可证文件: node_modules/electron/dist/${name}`)
  }
}

const destination = path.join(root, '.packaging', 'app')
if (path.dirname(destination) !== path.join(root, '.packaging')) throw new Error('Invalid staging destination')
await rm(destination, { recursive: true, force: true })
await mkdir(path.join(destination, 'electron'), { recursive: true })
await mkdir(path.join(destination, 'client', 'assets'), { recursive: true })
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
await writeFile(path.join(destination, 'package.json'), JSON.stringify({
  name: pkg.name, version: pkg.version, description: pkg.description, license: pkg.license,
  homepage: 'https://github.com/Fy1ng/Fy1Sync',
  main: 'electron/main.cjs',
}, null, 2) + '\n')
for (const name of ['main.cjs', 'preload.cjs', 'login-card-preload.cjs', 'network-runtime.cjs', 'plugin-worker.cjs', 'icon.png']) await cp(path.join(root, 'dist', 'electron', name), path.join(destination, 'electron', name))
let nativeFiles = []
if (target.platform === 'win32') {
  const nativeDestination = path.join(root, '.packaging', 'native')
  if (path.dirname(nativeDestination) !== path.join(root, '.packaging')) throw new Error('Invalid native staging destination')
  await rm(nativeDestination, { recursive: true, force: true })
  await cp(path.join(root, 'dist', 'native'), nativeDestination, { recursive: true })
  nativeFiles = await listRelativeFiles(nativeDestination)
}
await cp(path.join(root, 'dist', 'client', 'index.html'), path.join(destination, 'client', 'index.html'))
const assets = path.join(root, 'dist', 'client', 'assets')
const clientAssetPaths = ['resources/app.asar']
const spanManifest = JSON.parse(await readFile(path.join(root, 'src', 'media', 'upscale', 'models', 'live-action-span.json'), 'utf8'))
const spanWeightFiles = []
const stagedJsFiles = []
for (const entry of await readdir(assets, { withFileTypes: true })) {
  if (!entry.isFile() || !/^(?:[A-Za-z0-9_.-]+\.(?:js|css|wasm|woff2)|live-action-span-[A-Za-z0-9_-]+\.bin)$/.test(entry.name)) continue
  if (/^live-action-span-[A-Za-z0-9_-]+\.bin$/.test(entry.name)) spanWeightFiles.push(entry.name)
  if (entry.name.endsWith('.js')) stagedJsFiles.push(entry.name)
  await cp(path.join(assets, entry.name), path.join(destination, 'client', 'assets', entry.name))
}
if (spanWeightFiles.length !== 1) {
  throw new Error(`Expected exactly 1 packaged SPAN weights asset in dist/client/assets, found ${spanWeightFiles.length}`)
}
const spanWeightName = spanWeightFiles[0]
const spanWeightBytes = await readFile(path.join(destination, 'client', 'assets', spanWeightName))
const spanWeightSha = createHash('sha256').update(spanWeightBytes).digest('hex')
if (spanWeightBytes.length !== spanManifest.bytes || spanWeightSha !== spanManifest.sha256) {
  throw new Error(`Packaged SPAN weights hash/size mismatch for ${spanWeightName}`)
}
let spanReferenced = false
for (const jsName of stagedJsFiles) {
  const jsText = await readFile(path.join(destination, 'client', 'assets', jsName), 'utf8')
  if (jsText.includes(spanWeightName)) { spanReferenced = true; break }
}
if (!spanReferenced) {
  throw new Error(`Packaged JS bundles do not reference staged SPAN weights asset ${spanWeightName}`)
}
const toolInventory = JSON.parse(await readFile(path.join(root, '.packaging', 'tools', 'inventory.json'), 'utf8'))
const teamLogosDir = path.join(root, '.packaging', 'team-logos')
const teamLogoFiles = await lstat(teamLogosDir).then(() => listRelativeFiles(teamLogosDir), () => [])
// Stage official bundled `.fy` plugins + `manifest.json` directly into `.packaging/app/plugins`
// BEFORE Windows copies `.packaging/app` into `core-stage` (so Windows A/B core ASAR + core.bin
// and macOS/Linux app.asar all carry the exact same verified official bundled plugin set).
const bundledPlugins = await stageBundledPlugins({
  rootDir: root,
  outputDir: path.join(destination, 'plugins'),
})
console.log(`Staged ${bundledPlugins.manifest.plugins.length} bundled official plugins (${bundledPlugins.totalBytes} bytes) into .packaging/app/plugins.`)
if (target.platform === 'win32') {
  const coreStageDir = path.join(root, '.packaging', 'core-stage')
  const coreDestDir = path.join(root, '.packaging', 'core')
  const coreSlotADir = path.join(coreDestDir, 'a')
  const bootstrapDestDir = path.join(root, '.packaging', 'bootstrap-app')
  for (const dir of [coreStageDir, coreDestDir, bootstrapDestDir]) {
    if (path.dirname(dir) !== path.join(root, '.packaging')) throw new Error(`Invalid staging directory: ${dir}`)
    await rm(dir, { recursive: true, force: true })
  }
  // Stage A/B core ASAR contents without `network-runtime.cjs` (stored physically alongside `app.asar`).
  await cp(destination, coreStageDir, { recursive: true })
  await rm(path.join(coreStageDir, 'electron', 'network-runtime.cjs'), { force: true })
  await mkdir(coreSlotADir, { recursive: true })
  const coreAsarPath = path.join(coreSlotADir, 'app.asar')
  await createPackage(coreStageDir, coreAsarPath)
  await rm(coreStageDir, { recursive: true, force: true })
  await verifyAsarBundledPlugins({ asarPath: coreAsarPath, rootDir: root })

  const coreNetworkRuntimePath = path.join(coreSlotADir, 'network-runtime.cjs')
  await cp(path.join(root, 'dist', 'electron', 'network-runtime.cjs'), coreNetworkRuntimePath)
  const coreAsarBytes = await readFile(coreAsarPath)
  const coreRuntimeBytes = await readFile(coreNetworkRuntimePath)
  const coreAsarSha = createHash('sha256').update(coreAsarBytes).digest('hex')
  const coreRuntimeSha = createHash('sha256').update(coreRuntimeBytes).digest('hex')
  await writeFile(path.join(coreSlotADir, 'slot.json'), JSON.stringify({
    schemaVersion: 1,
    slot: 'a',
    version: pkg.version,
    asarSha256: coreAsarSha,
    asarBytes: coreAsarBytes.length,
    networkRuntimeSha256: coreRuntimeSha,
    networkRuntimeBytes: coreRuntimeBytes.length,
    committed: true,
  }, null, 2) + '\n')
  await writeFile(path.join(coreDestDir, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    phase: 'committed',
    activeSlot: 'a',
    version: pkg.version,
    asarSha256: coreAsarSha,
    asarBytes: coreAsarBytes.length,
    networkRuntimeSha256: coreRuntimeSha,
    networkRuntimeBytes: coreRuntimeBytes.length,
  }, null, 2) + '\n')

  // Stage minimal immutable outer `resources/app.asar` bootstrapper.
  await mkdir(bootstrapDestDir, { recursive: true })
  await writeFile(path.join(bootstrapDestDir, 'package.json'), JSON.stringify({
    name: pkg.name, version: pkg.version, description: pkg.description, license: pkg.license,
    homepage: 'https://github.com/Fy1ng/Fy1Sync',
    main: 'bootstrap.cjs',
  }, null, 2) + '\n')
  await cp(path.join(root, 'dist', 'bootstrap', 'bootstrap.cjs'), path.join(bootstrapDestDir, 'bootstrap.cjs'))

  const limits = computeMaxInstallDir({
    toolFiles: toolInventory.map(entry => entry.file),
    teamLogoFiles,
    nativeFiles,
    extraRelativePaths: [
      ...clientAssetPaths,
      'resources/icons/fy-plugin.ico',
      'resources/core/state.json',
      'resources/core/failed-versions.json',
      'resources/core/catalog-watermark.json',
      'resources/core/a/slot.json',
      'resources/core/a/app.asar',
      'resources/core/a/network-runtime.cjs',
      'resources/core/b/slot.json',
      'resources/core/b/app.asar',
      'resources/core/b/network-runtime.cjs',
      'resources/core/b/.network-runtime.cjs-00000000-0000-0000-0000-000000000000.tmp',
    ],
  })
  await writeFile(path.join(root, '.packaging', 'install-path-limit.nsh'), `!define STREAM_SYNC_MAX_INSTALL_DIR ${limits.maximumDirectoryLength}\n`)
  await writeFile(path.join(root, '.packaging', 'install-path-limit.json'), JSON.stringify(limits, null, 2) + '\n')
}
console.log('Prepared minimal release app: .packaging/app (no fixtures, source maps, cookies or profiles).')
