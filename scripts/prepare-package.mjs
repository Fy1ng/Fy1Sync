import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeMaxInstallDir, packagingTarget } from './packaging-platform.mjs'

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
for (const name of ['main.cjs', 'preload.cjs', 'login-card-preload.cjs', 'network-runtime.cjs', 'icon.png']) await cp(path.join(root, 'dist', 'electron', name), path.join(destination, 'electron', name))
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
if (target.platform === 'win32') {
  const limits = computeMaxInstallDir({
    toolFiles: toolInventory.map(entry => entry.file),
    teamLogoFiles,
    nativeFiles,
    extraRelativePaths: clientAssetPaths,
  })
  await writeFile(path.join(root, '.packaging', 'install-path-limit.nsh'), `!define STREAM_SYNC_MAX_INSTALL_DIR ${limits.maximumDirectoryLength}\n`)
  await writeFile(path.join(root, '.packaging', 'install-path-limit.json'), JSON.stringify(limits, null, 2) + '\n')
}
console.log('Prepared minimal release app: .packaging/app (no fixtures, source maps, cookies or profiles).')
