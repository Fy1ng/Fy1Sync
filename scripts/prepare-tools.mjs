/** Fixed inputs only. Run explicitly at build time; application startup never invokes this. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, cp, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProviderDependencies } from './provider-dependencies.mjs'
import { writeFfmpegFixtures } from './ffmpeg-fixtures.mjs'
import { macMinimumSystemVersion, npmCliPath, packagingTarget, validateToolAsset } from './packaging-platform.mjs'
import { buildMacFfmpeg, fileIdentity, loadMacBuild, machoArchitectures, machoHasSignature, macBuildPaths, macRun, verifyMacRuntime } from './build-ffmpeg-mac.mjs'
import { buildLinuxFfmpeg, elfArchitecture, linuxBuildPaths, loadLinuxBuild, verifyLinuxRuntime } from './build-ffmpeg-linux.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const target = packagingTarget()
const tar = target.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar'
let lock = JSON.parse(await readFile(path.join(root, 'packaging', 'tools-lock.json'), 'utf8'))
const staging = path.join(root, '.packaging'), downloads = path.join(staging, 'downloads')
// Built into tools-next and swapped in only after every check passes.
const work = path.join(staging, 'work'), output = path.join(staging, 'tools-next'), finalOutput = path.join(staging, 'tools')
const task = path.join(work, 'tmp')
if (lock.schema !== 1 || lock.target !== 'win32-x64' || !Array.isArray(lock.assets)) throw new Error('Invalid tool lock')
let nativeBuild
if (target.platform === 'darwin') {
  const nativeLock = JSON.parse(await readFile(path.join(root, 'packaging', 'tools-mac-lock.json'), 'utf8'))
  const sourceLock = JSON.parse(await readFile(path.join(root, 'packaging', 'ffmpeg', 'build-lock.json'), 'utf8'))
  if (nativeLock.schema !== 1 || !nativeLock.targets?.includes(target.target) || nativeLock.ytdlpVersion !== lock.ytdlpVersion || nativeLock.minimumSystemVersion !== macMinimumSystemVersion) throw new Error('Invalid macOS tool lock')
  const nativePaths = macBuildPaths(root, sourceLock.buildId, target.arch)
  if (!await lstat(nativePaths.output).catch(error => { if (error.code === 'ENOENT') return null; throw error })) await buildMacFfmpeg([])
  nativeBuild = await loadMacBuild(sourceLock, target.arch)
  const assets = lock.assets.filter(entry => ['yt-dlp-source.tar.gz', 'provider-source.tar.gz', 'provider-plugin.zip'].includes(entry.name))
  for (const archive of nativeBuild.manifest.archives) assets.push({ name: archive.name, size: archive.size, sha256: archive.sha256, origin: 'native-local-build' })
  const buildManifest = await fileIdentity(path.join(nativeBuild.output, 'build-manifest.json'), `build-manifest-mac-${target.arch}.json`)
  assets.push({ ...buildManifest, origin: 'native-local-build' }, ...nativeLock.assets)
  lock = { ...lock, target: target.target, minimumSystemVersion: macMinimumSystemVersion, ffmpegRuntimeOrigin: 'native-local-build', assets }
}
if (target.platform === 'linux') {
  const nativeLock = JSON.parse(await readFile(path.join(root, 'packaging', 'tools-linux-lock.json'), 'utf8'))
  const sourceLock = JSON.parse(await readFile(path.join(root, 'packaging', 'ffmpeg', 'build-lock.json'), 'utf8'))
  if (nativeLock.schema !== 1 || !nativeLock.targets?.includes(target.target) || nativeLock.ytdlpVersion !== lock.ytdlpVersion) throw new Error('Invalid Linux tool lock')
  const nativePaths = linuxBuildPaths(root, sourceLock.buildId, target.arch)
  if (!await lstat(nativePaths.output).catch(error => { if (error.code === 'ENOENT') return null; throw error })) await buildLinuxFfmpeg([])
  nativeBuild = await loadLinuxBuild(sourceLock, target.arch)
  const assets = lock.assets.filter(entry => ['yt-dlp-source.tar.gz', 'provider-source.tar.gz', 'provider-plugin.zip'].includes(entry.name))
  for (const archive of nativeBuild.manifest.archives) assets.push({ name: archive.name, size: archive.size, sha256: archive.sha256, origin: 'native-local-build' })
  assets.push({ ...await fileIdentity(path.join(nativeBuild.output, 'build-manifest.json'), `build-manifest-linux-${target.arch}.json`), origin: 'native-local-build' },
    nativeLock.assets.find(entry => entry.name === (target.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux')))
  lock = { ...lock, target: target.target, minimumDistribution: nativeLock.minimumDistribution, ffmpegRuntimeOrigin: 'native-local-build', assets }
}
function run(executable, args, cwd = root, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = '', errors = ''
    child.stdout.on('data', bytes => { text += bytes; if (text.length > 8 * 1048576) child.kill() })
    child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-8192) })
    const timer = setTimeout(() => { child.kill() }, 300_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(text.trim()) : reject(new Error(`Tool preparation command failed (${path.basename(executable)}, exit ${code}): ${errors}`)) })
  })
}
async function hash(file) {
  const h = createHash('sha256')
  for await (const bytes of createReadStream(file)) h.update(bytes)
  return h.digest('hex')
}
async function valid(file, asset) {
  try { return (await stat(file)).size === asset.size && await hash(file) === asset.sha256 } catch { return false }
}
const allowedHosts = new Set(['github.com', 'codeload.github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
async function download(asset, destination) {
  let current = asset.url
  const temporary = path.join(task, asset.name + '.partial')
  const signal = AbortSignal.timeout(180_000)
  try {
    for (let count = 0; count <= 4; count++) {
      const url = new URL(current)
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts.has(url.hostname)) throw new Error('Untrusted build download destination')
      const response = await fetch(current, { signal, redirect: 'manual', headers: { 'User-Agent': 'Fy1Sync-Reproducible-Build', 'Accept-Encoding': 'identity' } })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel()
        const location = response.headers.get('location')
        if (!location || count === 4) throw new Error('Too many build download redirects')
        current = new URL(location, current).href; continue
      }
      if (response.status !== 200 || !response.body) throw new Error('Build input unavailable; keep the verified local cache')
      const file = await open(temporary, 'w')
      let size = 0
      try {
        for await (const bytes of response.body) {
          size += bytes.length
          if (size > asset.size) throw new Error('Build download size exceeded')
          await file.writeFile(bytes)
        }
      } finally { await file.close() }
      if (!await valid(temporary, asset)) throw new Error('Build input SHA256/size mismatch')
      await rename(temporary, destination)
      return
    }
    throw new Error('Build input download failed')
  } finally { await rm(temporary, { force: true }) }
}
async function reset(directory) {
  if (path.dirname(directory) !== staging || !['work', 'tools', 'tools-next'].includes(path.basename(directory))) throw new Error('Unsafe staging cleanup path')
  if ((await lstat(directory).catch(() => null))?.isSymbolicLink()) throw new Error('Staging cannot be a symlink')
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
}
async function extract(name, destination, expectedRoot) {
  await mkdir(destination, { recursive: true })
  const archive = path.join(downloads, name)
  const names = (await run(tar, ['-tf', archive])).split(/\r?\n/)
  if (names.length > 30_000 || names.some(name => !name.startsWith(expectedRoot + '/') || name.includes('\\') || name.split('/').some(part => part === '..' || part === '.') || /^[A-Za-z]:/.test(name))) throw new Error('Unexpected archive layout')
  if (/^[lh]/m.test(await run(tar, ['-tvf', archive]))) throw new Error('Links are forbidden in source archives')
  await run(tar, ['-xf', archive, '-C', destination])
  return path.join(destination, expectedRoot)
}
async function extractManifestArchive(name, destination, manifest, requiredFiles) {
  const asset = lock.assets.find(entry => entry.name === name)
  const archive = manifest.archives.find(entry => entry.name === name)
  if (!archive || archive.size !== asset.size || archive.sha256 !== asset.sha256 || !Array.isArray(archive.files)) throw new Error('Manifest archive identity differs from tool lock: ' + name)
  const expected = archive.files.map(entry => entry.name).sort()
  const names = (await run(tar, ['-tf', path.join(downloads, name)])).split(/\r?\n/).sort()
  if (new Set(expected).size !== expected.length || JSON.stringify(names) !== JSON.stringify(expected)
    || names.some(name => !/^[A-Za-z0-9_.\/-]+$/.test(name) || name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..'))
    || (requiredFiles && JSON.stringify(names) !== JSON.stringify(requiredFiles))) throw new Error('Unexpected FFmpeg archive file inventory: ' + name)
  await mkdir(destination, { recursive: true })
  await run(tar, ['-xf', path.join(downloads, name), '-C', destination])
  if (JSON.stringify((await files(destination)).sort()) !== JSON.stringify(expected)) throw new Error('Extracted FFmpeg inventory differs: ' + name)
  for (const entry of archive.files) if (!await valid(path.join(destination, entry.name), entry)) throw new Error('FFmpeg member SHA256/size mismatch: ' + entry.name)
  return destination
}
async function verifyFfmpeg(directory, manifest) {
  const env = { ...process.env, PATH: path.join(process.env.SystemRoot, 'System32'), APPDATA: task, LOCALAPPDATA: task, TEMP: task, TMP: task }
  const evidence = []
  for (const name of ['ffmpeg', 'ffprobe']) {
    const exe = path.join(directory, name + '.exe')
    const version = await run(exe, ['-version'], task, env)
    const license = await run(exe, ['-hide_banner', '-L'], task, env)
    const buildconf = await run(exe, ['-hide_banner', '-buildconf'], task, env)
    if (new RegExp(`^${name} version (\\S+)`).exec(version)?.[1] !== lock.ffmpegVersion
      || !/GNU General Public License.*either version 2 of the License, or \(at your option\) any later version\./.test(license.replace(/\s+/g, ' '))
      || !/--enable-gpl(?:\s|$)/.test(buildconf) || /--enable-(nonfree|version3)(?:\s|$)/.test(buildconf) || !/--enable-shared(?:\s|$)/.test(buildconf)) throw new Error(name + ' is not the locked GPL 2.0+ shared build')
    evidence.push(version, license, buildconf)
  }
  const exe = path.join(directory, 'ffmpeg.exe')
  const tls = await run(exe, ['-hide_banner', '-h', 'protocol=tls'], task, env)
  if (!/^\s+-tls_verify\s+.*\(default true\)/m.test(tls)) throw new Error('FFmpeg TLS verification is not enabled by default')
  for (const [kind, query] of Object.entries({ protocol: 'protocols', demuxer: 'demuxers', muxer: 'muxers', decoder: 'decoders', encoder: 'encoders', bsf: 'bsfs', filter: 'filters' })) {
    const text = await run(exe, ['-hide_banner', '-' + query], task, env)
    let names
    if (kind === 'protocol') names = [...text.matchAll(/^ {2,}(\w+) *$/gm)].map(m => m[1])
    else if (kind === 'bsf') names = [...text.matchAll(/^(\w+) *$/gm)].map(m => m[1])
    else if (['demuxer', 'muxer'].includes(kind)) names = [...text.matchAll(/^\s*[D.E ]{1,3}\s+(\w+)(?:,\S+)*\s+/gm)].map(m => m[1])
    else if (kind === 'filter') names = [...text.matchAll(/^\s*[TSC.]{2,3}\s+(\w+)\s+\S+->/gm)].map(m => m[1])
    else names = [...text.matchAll(/^\s*[VAS][A-Z.]{5}\s+(\w+)\s+/gm)].map(m => m[1])
    if (JSON.stringify([...new Set(names)].sort()) !== JSON.stringify(manifest.assertions.runtimeCapabilities[kind])) throw new Error('FFmpeg runtime capability set differs from manifest: ' + kind)
  }
  const fixtureDir = path.join(work, 'ffmpeg-fixtures'), fixture = await writeFfmpegFixtures(fixtureDir)
  const gif = path.join(fixtureDir, 'probe.gif'), copied = path.join(fixtureDir, 'copy.mp4')
  await run(exe, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', fixture.png, '-vf', 'format=rgb8', gif], task, env)
  const gifBytes = await readFile(gif)
  if (!/^GIF8[79]a$/.test(gifBytes.subarray(0, 6).toString()) || gifBytes.readUInt16LE(6) !== 16 || gifBytes.readUInt16LE(8) !== 16 || gifBytes.at(-1) !== 0x3b) throw new Error('FFmpeg PNG to GIF smoke failed')
  await run(exe, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', fixture.mp4, '-c', 'copy', copied], task, env)
  const probe = JSON.parse(await run(path.join(directory, 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', copied], task, env))
  if (probe.streams?.length !== 1 || probe.streams[0].codec_name !== 'h264' || probe.streams[0].width !== 160 || probe.streams[0].height !== 90 || Number(probe.format?.duration) !== 2) throw new Error('FFmpeg MP4 copy/ffprobe smoke failed')
  const overlayed = path.join(fixtureDir, 'overlay.mp4')
  await run(exe, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', fixture.mp4, '-i', fixture.png, '-filter_complex', '[1:v]scale=32:32[cam];[0:v][cam]overlay=8:8:eof_action=pass:repeatlast=0:shortest=0,format=yuv420p[v]', '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-movflags', '+faststart', overlayed], task, env)
  const overlayProbe = JSON.parse(await run(path.join(directory, 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', overlayed], task, env))
  if (overlayProbe.streams?.length !== 1 || overlayProbe.streams[0].codec_name !== 'h264' || overlayProbe.streams[0].width !== 160 || overlayProbe.streams[0].height !== 90) throw new Error('FFmpeg overlay+libx264 smoke failed')
  console.log('FFmpeg exact version, GPL 2.0+, TLS defaults, 7 capability sets, PNG/GIF, MP4 copy and overlay+libx264 verified offline')
  return evidence.join('\n\n') + '\n'
}
async function files(directory, prefix = '') {
  const result = []
  for (const e of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix + e.name
    if (e.isSymbolicLink()) throw new Error('Symlink in prepared resources')
    if (e.isDirectory()) result.push(...await files(path.join(directory, e.name), relative + '/'))
    else if (e.isFile()) result.push(relative)
  }
  return result
}
async function pruneRuntime(directory) {
  for (const e of await readdir(directory, { withFileTypes: true })) {
    const destination = path.join(directory, e.name)
    if (e.isSymbolicLink()) throw new Error('Symlink in runtime dependencies')
    if ((e.isDirectory() && ['test', 'tests', '__tests__', 'coverage', '.cache', '.github'].includes(e.name)) || (e.isFile() && (/\.(map|tsbuildinfo)$/.test(e.name) || e.name === '.gitkeep'))) {
      await rm(destination, { recursive: e.isDirectory(), force: true })
    } else if (e.isDirectory()) await pruneRuntime(destination)
  }
}
async function retainLicenses(from, destination, checksums) {
  const names = (await readdir(from, { withFileTypes: true })).filter(e => e.isFile() && /^(LICENSE|LICENCE|COPYING|NOTICE)(?:$|[._-])/i.test(e.name)).map(e => e.name)
  if (!names.length) throw new Error('Missing original third-party license files: ' + path.basename(from))
  await mkdir(destination, { recursive: true })
  for (const name of names) {
    if (checksums && checksums[name] !== await hash(path.join(from, name))) throw new Error('Third-party license cache differs from locked source')
    await cp(path.join(from, name), path.join(destination, name))
  }
  return names
}
async function retainApplicationLicenses(licenses) {
  const npmLock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8')), npmIndex = []
  for (const [relative, locked] of Object.entries(npmLock.packages)) {
    if (!relative || locked.dev) continue
    if (!relative.startsWith('node_modules/') || relative.split('/').includes('..')) throw new Error('Unexpected production dependency path')
    const installed = path.join(root, relative), metadata = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'))
    if (metadata.version !== locked.version) throw new Error('Installed UI runtime version differs from lock')
    const licenseFiles = await retainLicenses(installed, path.join(licenses, 'application-npm', metadata.name.replaceAll('/', '__') + '-' + metadata.version))
    npmIndex.push({ name: metadata.name, version: metadata.version, license: metadata.license, licenseFiles, source: locked.resolved, integrity: locked.integrity })
  }
  await writeFile(path.join(licenses, 'application-npm-dependencies.json'), JSON.stringify(npmIndex, null, 2) + '\n')
  const cargoLock = await readFile(path.join(root, 'Cargo.lock'), 'utf8'), cargoIndex = []
  const crates = path.join(downloads, 'rust')
  await mkdir(crates, { recursive: true })
  for (const section of cargoLock.split('[[package]]').slice(1)) {
    if (!/^source = "registry\+/m.test(section)) continue
    const name = /^name = "([A-Za-z0-9_-]+)"/m.exec(section)?.[1], version = /^version = "([A-Za-z0-9.+_-]+)"/m.exec(section)?.[1], checksum = /^checksum = "([a-f0-9]{64})"/m.exec(section)?.[1]
    if (!name || !version || !checksum) throw new Error('Invalid locked Rust dependency')
    const archive = path.join(crates, `${name}-${version}.crate`)
    if (await hash(archive).catch(() => '') !== checksum) {
      const response = await fetch(`https://static.crates.io/crates/${name}/${name}-${version}.crate`, { redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { 'Accept-Encoding': 'identity' } })
      if (response.status !== 200 || !response.body) throw new Error('Locked Rust source unavailable: ' + name)
      const temporary = path.join(task, `${name}-${version}.crate.partial`), handle = await open(temporary, 'w')
      let length = 0
      try {
        for await (const bytes of response.body) { length += bytes.length; if (length > 16 * 1048576) throw new Error('Rust source exceeds size limit'); await handle.writeFile(bytes) }
      } finally { await handle.close() }
      if (!length || await hash(temporary) !== checksum) { await rm(temporary, { force: true }); throw new Error('Rust source checksum differs from Cargo.lock: ' + name) }
      await rename(temporary, archive)
    }
    const entryNames = (await run(tar, ['-tf', archive])).split(/\r?\n/)
    const selected = entryNames.filter(item => item.startsWith(`${name}-${version}/`) && item.split('/').length === 2 && /^(LICENSE|LICENCE|COPYING|NOTICE)(?:$|[._-])/i.test(item.split('/')[1]))
    if (!selected.length) throw new Error('Rust source lacks expected license files: ' + name)
    const source = path.join(work, 'rust', `${name}-${version}`)
    await mkdir(path.dirname(source), { recursive: true })
    await run(tar, ['-xf', archive, '-C', path.dirname(source), ...selected])
    const licenseFiles = await retainLicenses(source, path.join(licenses, 'application-rust', `${name}-${version}`))
    cargoIndex.push({ name, version, checksum, licenseFiles, source: `https://crates.io/crates/${name}/${version}` })
  }
  await writeFile(path.join(licenses, 'application-rust-dependencies.json'), JSON.stringify(cargoIndex, null, 2) + '\n')
}
await mkdir(downloads, { recursive: true })
await reset(work)
await mkdir(task)
for (const asset of lock.assets) {
  validateToolAsset(asset)
  const destination = path.join(downloads, asset.name)
  if (!await valid(destination, asset)) {
    const local = nativeBuild && asset.origin === 'native-local-build'
      ? path.join(nativeBuild.output, asset.name.startsWith('build-manifest-') ? 'build-manifest.json' : asset.name)
      : path.join(staging, 'ffmpeg-build', 'out', lock.ffmpegBuildId, asset.name)
    if (await valid(local, asset)) {
      await cp(local, destination)
      if (!await valid(destination, asset)) throw new Error('Copied build cache SHA256/size mismatch: ' + asset.name)
      console.log('Using verified local build output: ' + asset.name)
    } else {
      if (asset.origin === 'native-local-build') throw new Error('Verified native FFmpeg output is unavailable; no remote alternative is used')
      if (await lstat(local).catch(() => null)) console.warn('Ignoring local build output with mismatched SHA256/size: ' + asset.name)
      try { await download(asset, destination) } catch (error) {
        throw new Error('Unable to fetch locked asset ' + asset.name + '. If the repository is private, build FFmpeg locally first or provide the verified cache in .packaging/downloads/. No alternative build is used.', { cause: error })
      }
    }
  }
  console.log(`Verified ${asset.name}: ${asset.sha256}`)
}
await reset(output)
const manifestName = nativeBuild ? `build-manifest-${target.artifactPlatform}-${target.arch}.json` : 'build-manifest.json'
const manifest = JSON.parse(await readFile(path.join(downloads, manifestName), 'utf8'))
if (manifest.schemaVersion !== 1 || manifest.buildId !== lock.ffmpegBuildId || manifest.revision + '-' + manifest.extraVersion !== lock.ffmpegVersion) throw new Error('FFmpeg manifest build identity mismatch')
const runtimeName = nativeBuild?.runtimeName ?? 'fy1sync-ffmpeg-' + lock.ffmpegBuildId + '-win-x64.zip'
const sourceName = nativeBuild?.sourceName ?? 'fy1sync-ffmpeg-' + lock.ffmpegBuildId + '-source.zip'
const runtimeFiles = manifest.assertions.files.map(entry => entry.name).sort()
await extractManifestArchive(runtimeName, path.join(output, 'ffmpeg'), manifest, runtimeFiles)
const ffmpegSource = await extractManifestArchive(sourceName, path.join(work, 'ffmpeg-source'), manifest)
const provider = await extract('provider-source.tar.gz', path.join(work, 'provider'), 'bgutil-ytdlp-pot-provider-2.0.2')
const ytSource = await extract('yt-dlp-source.tar.gz', path.join(work, 'ytdlp-source'), 'yt-dlp')
const ytdlpAsset = target.platform === 'linux' ? (target.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux') : nativeBuild ? 'yt-dlp_macos' : 'yt-dlp.exe'
const ytdlpName = nativeBuild ? 'yt-dlp' : 'yt-dlp.exe'
await cp(path.join(downloads, ytdlpAsset), path.join(output, ytdlpName))
let ffmpegBuild
if (nativeBuild) {
  for (const name of ['ffmpeg', 'ffprobe']) await chmod(path.join(output, 'ffmpeg', name), 0o755)
  await chmod(path.join(output, ytdlpName), 0o755)
  const binary = await readFile(path.join(output, ytdlpName))
  if (target.platform === 'darwin' ? !machoArchitectures(binary).includes(target.arch) : elfArchitecture(binary) !== target.arch) throw new Error('yt-dlp does not support the native CPU')
  const checked = await (target.platform === 'darwin' ? verifyMacRuntime : verifyLinuxRuntime)(path.join(output, 'ffmpeg'), JSON.parse(await readFile(path.join(root, 'packaging', 'ffmpeg', 'build-lock.json'), 'utf8')), target.arch, task)
  ffmpegBuild = Object.values(checked.evidence).join('\n\n')
} else ffmpegBuild = await verifyFfmpeg(path.join(output, 'ffmpeg'), manifest)
const ytdlpEnvironment = { ...process.env, HOME: task, APPDATA: task, LOCALAPPDATA: task, TMPDIR: task, TEMP: task, TMP: task }
if (await run(path.join(output, ytdlpName), ['--ignore-config', '--no-cache-dir', '--version'], task, ytdlpEnvironment) !== lock.ytdlpVersion) throw new Error('Unexpected yt-dlp version')
const server = path.join(provider, 'server')
const dependencyPatch = JSON.parse(await readFile(path.join(root, 'packaging', 'provider-dependency-patches.json'), 'utf8'))
if (dependencyPatch.schema !== 1 || dependencyPatch.providerVersion !== lock.providerVersion) throw new Error('Invalid provider dependency patch')
const providerPackage = JSON.parse(await readFile(path.join(server, 'package.json'), 'utf8'))
providerPackage.overrides = { ...providerPackage.overrides, ...dependencyPatch.overrides }
for (const name of dependencyPatch.removedDependencies) delete providerPackage.dependencies[name]
for (const name of dependencyPatch.removedAllowScripts) delete providerPackage.allowScripts[name]
await writeFile(path.join(server, 'package.json'), JSON.stringify(providerPackage, null, 2) + '\n')
await cp(path.join(root, 'packaging', 'provider-package-lock.json'), path.join(server, 'package-lock.json'))
const npmCli = npmCliPath()
const npmEnvironment = { ...process.env, npm_config_cache: path.join(staging, 'npm-cache'), npm_config_audit: 'false', npm_config_fund: 'false' }
// The checked-in patched lock fixes every registry tarball and integrity. Do not run install scripts.
// Script mode invokes JS entry points directly, so no executable symlinks are needed.
await run(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--bin-links=false', '--no-audit', '--no-fund'], server, npmEnvironment)
await assertProviderDependencies(path.join(server, 'node_modules'))
await run(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(server, 'tsconfig.json'), '--noCheck', '--incremental', 'false', '--sourceMap', 'false'])
const providerOut = path.join(output, 'provider')
await mkdir(path.join(providerOut, 'plugin'), { recursive: true })
await cp(path.join(downloads, 'provider-plugin.zip'), path.join(providerOut, 'plugin', 'bgutil-ytdlp-pot-provider.zip'))
await mkdir(path.join(providerOut, 'server'), { recursive: true })
for (const name of ['build', 'node_modules', 'package.json', 'package-lock.json']) await cp(path.join(server, name), path.join(providerOut, 'server', name), { recursive: true })
// Executable links are not needed by the provider's script-mode runtime.
await rm(path.join(providerOut, 'server', 'node_modules', '.bin'), { recursive: true, force: true })
await pruneRuntime(path.join(providerOut, 'server'))
await assertProviderDependencies(path.join(providerOut, 'server', 'node_modules'))
const licenses = path.join(output, 'licenses')
await mkdir(path.join(licenses, 'sources'), { recursive: true })
for (const name of [sourceName, 'provider-source.tar.gz', 'yt-dlp-source.tar.gz']) await cp(path.join(downloads, name), path.join(licenses, 'sources', name))
await cp(path.join(ffmpegSource, 'licenses'), path.join(licenses, 'ffmpeg'), { recursive: true })
await cp(path.join(ffmpegSource, 'packaging', 'ffmpeg', 'patches'), path.join(licenses, 'ffmpeg', 'packaging', 'ffmpeg', 'patches'), { recursive: true })
await cp(path.join(downloads, manifestName), path.join(licenses, 'ffmpeg', 'build-manifest.json'))
for (const [from, to] of [['COPYING.GPLv3', 'GPLv3.txt'], ['COPYING.LGPLv2.1', 'LGPLv2.1.txt']]) await cp(path.join(ffmpegSource, 'licenses', 'ffmpeg', from), path.join(licenses, to))
await cp(path.join(root, 'server', 'douyin', 'fixtures', 'f2-LICENSE.txt'), path.join(licenses, 'Apache-2.0.txt'))
await cp(path.join(provider, 'LICENSE'), path.join(licenses, 'provider-GPLv3.txt'))
await cp(path.join(ytSource, 'LICENSE'), path.join(licenses, 'yt-dlp-LICENSE.txt'))
await cp(path.join(root, 'LICENSE'), path.join(licenses, 'Fy1Sync-LICENSE.txt'))
await cp(path.join(root, 'packaging', 'THIRD-PARTY-NOTICES.md'), path.join(licenses, 'THIRD-PARTY-NOTICES.md'))
for (const fontName of ['inter', 'noto-sans-sc', 'barlow-semi-condensed', 'smiley-sans']) {
  await mkdir(path.join(licenses, 'fonts', fontName), { recursive: true })
  await cp(path.join(root, 'src', 'studio', 'fonts', fontName, 'OFL.txt'), path.join(licenses, 'fonts', fontName, 'OFL.txt'))
}
await mkdir(path.join(licenses, 'fonts', 'dinish'), { recursive: true })
await cp(path.join(root, 'src', 'recognition', 'basic-glyphs', 'DINish-OFL.txt'), path.join(licenses, 'fonts', 'dinish', 'OFL.txt'))
await mkdir(path.join(licenses, 'ported'), { recursive: true })
await cp(path.join(root, 'server', 'platforms', 'fixtures', 'huya-biliup-LICENSE.txt'), path.join(licenses, 'ported', 'huya-biliup-LICENSE.txt'))
await cp(path.join(root, 'server', 'danmaku', 'fixtures', 'douyin-LICENSE.txt'), path.join(licenses, 'ported', 'douyin-LICENSE.txt'))
await cp(path.join(root, 'server', 'danmaku', 'douyinProtocol-NOTICE.txt'), path.join(licenses, 'ported', 'douyinProtocol-NOTICE.txt'))
await cp(path.join(root, 'server', 'douyin', 'fixtures', 'douyinLottery-NOTICE.txt'), path.join(licenses, 'ported', 'douyinLottery-NOTICE.txt'))
await mkdir(path.join(licenses, 'douyin-http'), { recursive: true })
for (const name of ['f2-LICENSE.txt', 'f2-NOTICE.txt', 'catbus-LICENSE.txt', 'catbus-NOTICE.txt', 'dtk-LICENSE.txt', 'dtk-NOTICE.txt']) await cp(path.join(root, 'server', 'douyin', 'fixtures', name), path.join(licenses, 'douyin-http', name))
if (nativeBuild) {
  await writeFile(path.join(output, 'tools-lock.json'), JSON.stringify(lock, null, 2) + '\n')
  const platformLock = `tools-${target.artifactPlatform}-lock.json`
  await cp(path.join(root, 'packaging', platformLock), path.join(licenses, platformLock))
} else await cp(path.join(root, 'packaging', 'tools-lock.json'), path.join(output, 'tools-lock.json'))
await cp(path.join(root, 'packaging', 'provider-dependency-patches.json'), path.join(licenses, 'provider-dependency-patches.json'))
await retainApplicationLicenses(licenses)
await writeFile(path.join(licenses, 'FFmpeg-build.txt'), ffmpegBuild)
const dependencyLock = JSON.parse(await readFile(path.join(server, 'package-lock.json'), 'utf8'))
const dependencies = []
for (const [name, value] of Object.entries(dependencyLock.packages)) {
  if (!name || value.dev) continue
  dependencies.push({ package: name.replace(/^node_modules\//, ''), version: value.version, license: value.license ?? 'See package license', source: value.resolved, integrity: value.integrity })
}
await writeFile(path.join(licenses, 'provider-dependencies.json'), JSON.stringify(dependencies, null, 2) + '\n')
const inventory = await files(output)
await writeFile(path.join(output, 'inventory.json'), JSON.stringify(await Promise.all(inventory.map(async name => {
  const entry = { file: name, size: (await stat(path.join(output, name))).size, sha256: await hash(path.join(output, name)) }
  if (target.platform === 'darwin' && (name === ytdlpName || (name.startsWith('ffmpeg/') && runtimeFiles.includes(name.slice(7))))) {
    // Canonical unsigned hashes distinguish code-signature changes from payload changes.
    const temporary = path.join(task, path.basename(name) + '.unsigned')
    await cp(path.join(output, name), temporary)
    if (machoHasSignature(await readFile(temporary))) await macRun('/usr/bin/codesign', ['--remove-signature', temporary], { cwd: task })
    const unsigned = await fileIdentity(temporary)
    entry.unsignedSize = unsigned.size
    entry.unsignedSha256 = unsigned.sha256
    await rm(temporary, { force: true })
  }
  return entry
})), null, 2) + '\n')
console.log(`Prepared ${inventory.length} verified runtime/license files under .packaging/tools. No network is needed at app startup.`)
// Swap in the verified output; the previous one is replaced only now.
await reset(finalOutput)
await rm(finalOutput, { recursive: true })
await rename(output, finalOutput)
await rm(work, { recursive: true, force: true })
