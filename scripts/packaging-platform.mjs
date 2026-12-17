import { existsSync } from 'node:fs'
import { lstat, mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import macToolLock from '../packaging/tools-mac-lock.json' with { type: 'json' }

export const macMinimumSystemVersion = macToolLock.minimumSystemVersion
if (macMinimumSystemVersion !== '13.0') throw new Error('macOS 构建基线必须与 Electron 44 的 macOS 13 最低要求一致')

export const REQUIRED_TOOL_LICENSE_FILES = Object.freeze([
  'licenses/Fy1Sync-LICENSE.txt',
  'licenses/THIRD-PARTY-NOTICES.md',
  'licenses/GPLv3.txt',
  'licenses/LGPLv2.1.txt',
  'licenses/Apache-2.0.txt',
  'licenses/provider-GPLv3.txt',
  'licenses/yt-dlp-LICENSE.txt',
  'licenses/fonts/inter/OFL.txt',
  'licenses/fonts/noto-sans-sc/OFL.txt',
  'licenses/fonts/barlow-semi-condensed/OFL.txt',
  'licenses/fonts/smiley-sans/OFL.txt',
  'licenses/fonts/dinish/OFL.txt',
  'licenses/ported/huya-biliup-LICENSE.txt',
  'licenses/ported/douyin-LICENSE.txt',
  'licenses/ported/douyinProtocol-NOTICE.txt',
  'licenses/ported/douyinLottery-NOTICE.txt',
  'licenses/douyin-http/f2-LICENSE.txt',
  'licenses/douyin-http/f2-NOTICE.txt',
  'licenses/douyin-http/catbus-LICENSE.txt',
  'licenses/douyin-http/catbus-NOTICE.txt',
  'licenses/douyin-http/dtk-LICENSE.txt',
  'licenses/douyin-http/dtk-NOTICE.txt',
])

export async function assertRequiredPackageLicenses({ toolsDir, electronLicenseDir }) {
  for (const relative of REQUIRED_TOOL_LICENSE_FILES) {
    const target = path.join(toolsDir, ...relative.split('/'))
    const info = await lstat(target).catch(() => null)
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new Error(`Missing or empty packaged license file: resources/tools/${relative}`)
    }
  }
  for (const name of ['LICENSE.electron.txt', 'LICENSES.chromium.html']) {
    const target = path.join(electronLicenseDir, name)
    const info = await stat(target).catch(() => null)
    const linkInfo = await lstat(target).catch(() => null)
    if (!info || !linkInfo || !linkInfo.isFile() || linkInfo.isSymbolicLink() || info.size <= 0) {
      throw new Error(`Missing or empty Electron/Chromium license file: ${name}`)
    }
  }
}

export function computeMaxInstallDir({
  toolFiles = [],
  teamLogoFiles = [],
  nativeFiles = [],
  extraRelativePaths = [],
} = {}) {
  const candidates = [
    'Fy1Sync.exe',
    'Uninstall Fy1Sync.exe',
    'LICENSE.electron.txt',
    'LICENSES.chromium.html',
    'resources/app.asar',
    'resources/app.asar.unpacked/electron/network-runtime.cjs',
    'resources/tools/inventory.json',
    ...toolFiles.map(file => 'resources/tools/' + file),
    ...teamLogoFiles.map(file => 'resources/team-logos/' + file),
    ...nativeFiles.map(file => 'resources/native/' + file),
    ...extraRelativePaths,
  ]
  for (const entry of candidates) {
    if (typeof entry !== 'string' || !entry || entry.includes('\\') || entry.startsWith('/')) {
      throw new Error(`Invalid packaged relative path candidate: ${entry}`)
    }
  }
  const longestRelative = Math.max(...candidates.map(entry => entry.length))
  // The legacy NSIS filesystem implementation cannot reliably uninstall > MAX_PATH files.
  // Keep every installed resource path at <=248 UTF-16 units, with room for Windows suffixes.
  const maximumDirectoryLength = 248 - 1 - longestRelative
  if (maximumDirectoryLength < 40) throw new Error('Packaged resource paths are too deep for safe NSIS installation')
  return { longestRelative, maximumDirectoryLength, maximumInstalledPath: 248 }
}

export async function prepareBuilderCache(directory) {
  await mkdir(directory, { recursive: true })
  const root = await lstat(directory), metadata = path.join(directory, 'package.json')
  const file = await lstat(metadata).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!root.isDirectory() || root.isSymbolicLink() || file && (!file.isFile() || file.isSymbolicLink())) throw new Error('打包工具缓存必须使用普通目录和文件')
  // Downloaded builder helpers are CommonJS .js files, independent of the source project's ESM scope.
  await writeFile(metadata, JSON.stringify({ private: true, type: 'commonjs' }) + '\n')
}

export function validateToolAsset(asset) {
  if (!asset || typeof asset.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(asset.name)
    || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 256 * 1048576) throw new Error('Invalid locked asset')
  return asset
}

export function macNativeBuildEnvironment() {
  const minimumFlag = '-mmacosx-version-min=' + macMinimumSystemVersion
  return { MACOSX_DEPLOYMENT_TARGET: macMinimumSystemVersion, CC: '/usr/bin/clang', AR: '/usr/bin/ar', RANLIB: '/usr/bin/ranlib', CFLAGS: '-O3 ' + minimumFlag + ' -ffile-prefix-map=@BUILD_WORK@=.', LDFLAGS: minimumFlag }
}

export function packagingTarget(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return { platform, arch, target: 'win32-x64', executableSuffix: '.exe', artifactPlatform: 'win' }
  if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return { platform, arch, target: `darwin-${arch}`, executableSuffix: '', artifactPlatform: 'mac' }
  if (platform === 'linux' && ['arm64', 'x64'].includes(arch)) return { platform, arch, target: `linux-${arch}`, executableSuffix: '', artifactPlatform: 'linux' }
  throw new Error('本地打包仅支持 Windows x64 或 macOS/Linux arm64/x64')
}

export function linuxConfigure(lock, arch) {
  packagingTarget('linux', arch)
  const omit = ['--target-os=', '--arch=', '--cc=', '--enable-schannel', '--disable-pthreads', '--enable-w32threads', '--cpu=', '--extra-cflags=', '--extra-ldflags=', '--extra-libs=']
  return [...lock.configure.filter(value => !omit.some(prefix => value.startsWith(prefix))),
    '--target-os=linux', `--arch=${arch === 'arm64' ? 'aarch64' : 'x86_64'}`, '--cc=/usr/bin/gcc',
    '--enable-gnutls', '--enable-protocol=dtls,udp', '--enable-pthreads', '--disable-w32threads', '--disable-asm', '--enable-pic',
    '--extra-cflags=-fPIC -I../zlib-prefix/include -I../deps-prefix/include', '--extra-ldflags=-L../zlib-prefix/lib -L../deps-prefix/lib']
}

export function linuxRuntimeFiles(lock) {
  return ['ffmpeg', 'ffprobe', ...Object.entries(lock.abi).map(([name, abi]) => `lib${name}.so.${abi.split('.')[0]}`)].sort()
}

export function nativeMacArch(args = [], arch = process.arch, platform = process.platform) {
  const target = packagingTarget(platform, arch)
  if (target.platform !== 'darwin') throw new Error('macOS 打包必须在 macOS 本机执行')
  const requested = args.filter(value => value.startsWith('--'))
  if (requested.some(value => !['--arm64', '--x64'].includes(value)) || requested.length > 1 || args.length !== requested.length) throw new Error('用法: npm run package:mac -- [--arm64|--x64]')
  if (requested.length && requested[0] !== '--' + arch) throw new Error('工具和 Electron 必须与当前 Node 架构一致, 请使用目标架构的原生 macOS 主机和 Node')
  return target
}

export function macConfigure(lock, arch) {
  packagingTarget('darwin', arch)
  const omit = ['--target-os=', '--arch=', '--cc=', '--enable-schannel', '--disable-pthreads', '--enable-w32threads', '--cpu=', '--extra-cflags=', '--extra-ldflags=', '--extra-libs=']
  return [
    ...lock.configure.filter(value => !omit.some(prefix => value.startsWith(prefix))),
    '--target-os=darwin', `--arch=${arch === 'arm64' ? 'aarch64' : 'x86_64'}`, '--cc=/usr/bin/clang',
    '--enable-securetransport', '--enable-pthreads', '--disable-w32threads', '--disable-asm',
    `--extra-cflags=-mmacosx-version-min=${macMinimumSystemVersion} -I../zlib-prefix/include -I../deps-prefix/include`,
    `--extra-ldflags=-mmacosx-version-min=${macMinimumSystemVersion} -L../zlib-prefix/lib -L../deps-prefix/lib -Wl,-rpath,@executable_path`,
    '--install-name-dir=@rpath',
  ]
}

export function macCapabilities(lock) {
  // Secure Transport implements TLS only; Schannel's implicit DTLS/UDP are not used by the app.
  return { ...lock.capabilities, protocol: lock.capabilities.protocol.filter(name => !['dtls', 'udp'].includes(name)) }
}

export function macRuntimeFiles(lock) {
  return ['ffmpeg', 'ffprobe', ...Object.entries(lock.abi).map(([name, abi]) => `lib${name}.${abi.split('.')[0]}.dylib`)].sort()
}

export function macPackagingEnvironment(base = process.env, root) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (/^(?:CSC_|APPLE_)/.test(key) && typeof env[key] === 'string' && env[key].trim().length === 0) {
      delete env[key]
    }
  }
  const hasSigningCertificate = [env.CSC_LINK, env.CSC_NAME, env.CSC_KEYCHAIN]
    .some(value => typeof value === 'string' && value.trim().length > 0)
  env.CSC_IDENTITY_AUTO_DISCOVERY = hasSigningCertificate ? 'true' : (env.CSC_IDENTITY_AUTO_DISCOVERY ?? 'false')
  if (root) {
    const electronCache = path.join(root, '.packaging', 'electron-cache')
    env.ELECTRON_BUILDER_CACHE = path.join(root, '.packaging', 'builder-cache')
    env.ELECTRON_CACHE = electronCache
    env.electron_config_cache = electronCache
    env.npm_config_cache = path.join(root, '.packaging', 'npm-cache')
  }
  return env
}

export function npmCliPath(environment = process.env, executable = process.execPath) {
  const candidates = [environment.npm_execpath,
    path.join(path.dirname(executable), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(executable), '../lib/node_modules/npm/bin/npm-cli.js')].filter(Boolean)
  const found = candidates.find(file => path.basename(file) === 'npm-cli.js' && existsSync(file))
  if (!found) throw new Error('找不到 npm-cli.js, 请通过 npm run 执行, 并安装完整的 Node.js/npm')
  return found
}
