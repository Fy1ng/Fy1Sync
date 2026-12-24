import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REQUIRED_TOOL_LICENSE_FILES,
  assertRequiredPackageLicenses,
  computeMaxInstallDir,
  macCapabilities,
  macConfigure,
  macMinimumSystemVersion,
  macNativeBuildEnvironment,
  macPackagingEnvironment,
  macRuntimeFiles,
  nativeMacArch,
  npmCliPath,
  packagingTarget,
  prepareBuilderCache,
  validateToolAsset,
} from './packaging-platform.mjs'
import { assertProviderDependencies } from './provider-dependencies.mjs'
import { resolveIsolatedLoginSource } from './studio-login.mjs'
import { defaultDevUserDataDir, resolveDevUserDataDir, resolveElectronLaunchEnv } from './start-electron.mjs'
import { resolveDevLaunchEnv } from './start-dev.mjs'

const lock = JSON.parse(await readFile(new URL('../packaging/ffmpeg/build-lock.json', import.meta.url), 'utf8'))
const config = createRequire(import.meta.url)('../electron-builder.config.cjs')
const windowsToolLock = JSON.parse(await readFile(new URL('../packaging/tools-lock.json', import.meta.url), 'utf8'))
const macToolLock = JSON.parse(await readFile(new URL('../packaging/tools-mac-lock.json', import.meta.url), 'utf8'))
const linuxToolLock = JSON.parse(await readFile(new URL('../packaging/tools-linux-lock.json', import.meta.url), 'utf8'))

test('all actual Windows/macOS/Linux tool assets pass the same preparation validation and share yt-dlp version', () => {
  for (const asset of [...windowsToolLock.assets, ...macToolLock.assets, ...linuxToolLock.assets]) assert.equal(validateToolAsset(asset), asset, asset.name)
  assert.ok(macToolLock.assets.some(asset => asset.name === 'yt-dlp_macos'))
  assert.ok(linuxToolLock.assets.some(asset => asset.name === 'yt-dlp_linux'))
  assert.ok(linuxToolLock.assets.some(asset => asset.name === 'yt-dlp_linux_aarch64'))
  assert.equal(macToolLock.ytdlpVersion, windowsToolLock.ytdlpVersion)
  assert.equal(linuxToolLock.ytdlpVersion, windowsToolLock.ytdlpVersion)
})

test('tool asset validation rejects path traversal, separators, invalid lengths/hashes and sizes', () => {
  const asset = macToolLock.assets.find(entry => entry.name === 'yt-dlp_macos')
  for (const name of ['', '.', '..', '../yt-dlp_macos', 'nested/yt-dlp_macos', 'nested\\yt-dlp_macos', '/yt-dlp_macos', 'C:yt-dlp_macos', 'yt-dlp\n', null, 7, ['yt-dlp_macos']]) assert.throws(() => validateToolAsset({ ...asset, name }))
  for (const sha256 of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), null, 12]) assert.throws(() => validateToolAsset({ ...asset, sha256 }))
  for (const size of [0, -1, 1.5, NaN, Infinity, '37180736', 256 * 1048576 + 1, Number.MAX_SAFE_INTEGER]) assert.throws(() => validateToolAsset({ ...asset, size }))
  assert.throws(() => validateToolAsset(null))
  assert.equal(validateToolAsset({ ...asset, size: 256 * 1048576 }).size, 256 * 1048576)
})

test('macOS app, supplementary lock and native clang/zlib/FFmpeg flags share the 13.0 baseline', () => {
  assert.equal(macMinimumSystemVersion, '13.0')
  assert.equal(macToolLock.minimumSystemVersion, macMinimumSystemVersion)
  assert.equal(config.mac.minimumSystemVersion, macMinimumSystemVersion)
  const environment = macNativeBuildEnvironment()
  assert.equal(environment.MACOSX_DEPLOYMENT_TARGET, macMinimumSystemVersion)
  assert.equal(environment.CC, '/usr/bin/clang')
  for (const key of ['CFLAGS', 'LDFLAGS']) assert.ok(environment[key].split(' ').includes('-mmacosx-version-min=13.0'))
  for (const arch of ['arm64', 'x64']) {
    const configure = macConfigure(lock, arch)
    for (const kind of ['cflags', 'ldflags']) assert.match(configure.find(value => value.startsWith('--extra-' + kind + '=')), /-mmacosx-version-min=13\.0(?: |$)/)
  }
})

test('native packaging accepts only the supported platform/architecture pairs', () => {
  assert.equal(packagingTarget('win32', 'x64').executableSuffix, '.exe')
  for (const arch of ['arm64', 'x64']) assert.equal(packagingTarget('darwin', arch).target, `darwin-${arch}`)
  for (const arch of ['arm64', 'x64']) assert.equal(packagingTarget('linux', arch).target, `linux-${arch}`)
  for (const [platform, arch] of [['linux', 'ia32'], ['win32', 'arm64'], ['darwin', 'ia32']]) assert.throws(() => packagingTarget(platform, arch))
})

test('macOS packaging rejects cross-architecture tools, universal and unsupported flags', () => {
  assert.equal(nativeMacArch([], 'arm64', 'darwin').arch, 'arm64')
  assert.equal(nativeMacArch(['--x64'], 'x64', 'darwin').arch, 'x64')
  assert.throws(() => nativeMacArch(['--x64'], 'arm64', 'darwin'))
  assert.throws(() => nativeMacArch(['--arm64'], 'x64', 'win32'))
  for (const args of [['--universal'], ['--arm64', '--x64'], ['dmg'], ['--publish']]) assert.throws(() => nativeMacArch(args, 'arm64', 'darwin'))
})

test('macOS configure keeps the locked GPL/media settings and changes only native platform details', () => {
  for (const arch of ['arm64', 'x64']) {
    const options = macConfigure(lock, arch)
    for (const option of lock.configure.filter(value => /^--(?:enable-(?:gpl|libx264|libdav1d|swresample|protocol|demuxer|muxer|decoder|encoder|parser|bsf|filter)(?:=|$)|disable-(?:nonfree|version3|autodetect|everything)|enable-shared|disable-static)/.test(value))) assert.ok(options.includes(option), option)
    assert.ok(options.includes('--enable-securetransport'))
    assert.ok(options.includes('--disable-asm'))
    assert.ok(options.includes('--install-name-dir=@rpath'))
    assert.ok(options.includes('--arch=' + (arch === 'arm64' ? 'aarch64' : 'x86_64')))
    assert.ok(options.every(value => !/schannel|w32threads$|static-libgcc|winpthread|no-insert-timestamp/.test(value) || value === '--disable-w32threads'))
  }
  assert.deepEqual(macCapabilities(lock).protocol, ['crypto', 'file', 'http', 'httpproxy', 'https', 'pipe', 'tcp', 'tls'])
  assert.deepEqual(macCapabilities(lock).decoder, lock.capabilities.decoder)
  assert.equal(macRuntimeFiles(lock).length, 8)
  assert.ok(macRuntimeFiles(lock).includes('libavcodec.63.dylib'))
  assert.ok(macRuntimeFiles(lock).includes('libswresample.7.dylib'))
})

test('builder keeps Windows targets and exposes architecture-labelled macOS DMG/ZIP', () => {
  assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }, { target: 'zip', arch: ['x64'] }])
  assert.equal(config.nsis.artifactName, 'Fy1Sync-${version}-win-x64-nsis.${ext}')
  assert.equal(config.artifactName, 'Fy1Sync-${version}-win-x64-portable.${ext}')
  assert.deepEqual(config.mac.target, ['dmg', 'zip'])
  assert.deepEqual(config.linux.target, ['deb', 'AppImage', 'tar.gz'])
  assert.equal(config.mac.artifactName, 'Fy1Sync-${version}-mac-${arch}.${ext}')
  assert.ok(config.files.includes('electron/login-card-preload.cjs'))
  assert.equal(config.copyright, 'Copyright (C) 2026 Fy1ng')
})

test('macOS builder config defaults to valid ad-hoc signing and preserves DMG drag layout with certificates', async () => {
  const req = createRequire(import.meta.url)
  const configPath = req.resolve('../electron-builder.config.cjs')
  const { validateConfiguration } = req('../node_modules/app-builder-lib/out/util/config/config.js')
  const { log } = req('../node_modules/builder-util')
  const loadWithEnv = overrides => {
    const keys = ['CSC_LINK', 'CSC_NAME', 'CSC_KEYCHAIN', 'APPLE_ID', 'APPLE_API_KEY', 'APPLE_KEYCHAIN_PROFILE']
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
    try {
      for (const key of keys) delete process.env[key]
      Object.assign(process.env, overrides)
      delete req.cache[configPath]
      return req(configPath)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      delete req.cache[configPath]
    }
  }
  const expectedDmgContents = [
    { x: 140, y: 110, type: 'file', name: 'Fy1Sync.app' },
    { x: 400, y: 110, type: 'link', path: '/Applications' },
  ]
  const adhoc = loadWithEnv({})
  await validateConfiguration({ ...adhoc }, log)
  assert.equal(adhoc.mac.identity, '-')
  assert.equal(adhoc.mac.hardenedRuntime, false)
  assert.equal(adhoc.mac.timestamp, 'none')
  assert.equal(adhoc.mac.extraFiles, undefined)
  assert.deepEqual(adhoc.mac.extraResources.map(entry => entry.to), ['LICENSE.electron.txt', 'LICENSES.chromium.html'])
  assert.equal(adhoc.dmg.background, 'packaging/dmg-background.png')
  assert.deepEqual(adhoc.dmg.contents, expectedDmgContents)
  const adhocIgnore = new RegExp(adhoc.mac.signIgnore[0])
  assert.equal(adhocIgnore.test('/tmp/Fy1Sync.app'), false)
  assert.equal(adhocIgnore.test('/tmp/Fy1Sync.app/Contents/MacOS/Fy1Sync'), false)
  assert.equal(adhocIgnore.test('/tmp/Fy1Sync.app/Contents/Frameworks/Fy1Sync Helper.app'), false)
  assert.equal(adhocIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/yt-dlp'), true)
  assert.equal(adhocIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/ffmpeg/ffmpeg'), true)

  const signed = loadWithEnv({ CSC_LINK: 'certificate.p12' })
  await validateConfiguration({ ...signed }, log)
  assert.equal(signed.mac.identity, undefined)
  assert.equal(signed.mac.hardenedRuntime, true)
  assert.equal(signed.mac.timestamp, undefined)
  assert.equal(signed.dmg.background, 'packaging/dmg-background.png')
  assert.deepEqual(signed.dmg.contents, expectedDmgContents)
  const signedIgnore = new RegExp(signed.mac.signIgnore[0])
  assert.equal(signedIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/yt-dlp'), false)
  assert.equal(signedIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/yt-dlp-LICENSE.txt'), true)
  assert.equal(signedIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/team-logos/events/logos/a.png'), true)
  assert.equal(signedIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/ffmpeg/ffmpeg'), false)
  assert.equal(signedIgnore.test('/tmp/Fy1Sync.app/Contents/Resources/tools/ffmpeg/libavcodec.63.dylib'), false)

  const notarized = loadWithEnv({ CSC_LINK: 'certificate.p12', APPLE_ID: 'dev@example.com' })
  await validateConfiguration({ ...notarized }, log)
  assert.equal(notarized.dmg.background, undefined)
  assert.deepEqual(notarized.dmg.contents, expectedDmgContents)

  const bg1x = await readFile(fileURLPath('../packaging/dmg-background.png'))
  const bg2x = await readFile(fileURLPath('../packaging/dmg-background@2x.png'))
  const parsePngMetrics = bytes => {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    let cursor = 8, ppmX = 0, ppmY = 0, unit = 0
    while (cursor + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(cursor), type = bytes.toString('ascii', cursor + 4, cursor + 8)
      if (type === 'pHYs') {
        ppmX = bytes.readUInt32BE(cursor + 8)
        ppmY = bytes.readUInt32BE(cursor + 12)
        unit = bytes.readUInt8(cursor + 16)
      }
      assert.equal(['tEXt', 'zTXt', 'iTXt', 'tIME'].includes(type), false, 'Unexpected metadata chunk: ' + type)
      cursor += length + 12
    }
    return { width, height, ppmX, ppmY, unit }
  }
  const m1 = parsePngMetrics(bg1x), m2 = parsePngMetrics(bg2x)
  assert.deepEqual(m1, { width: 540, height: 436, ppmX: 2835, ppmY: 2835, unit: 1 })
  assert.deepEqual(m2, { width: 1080, height: 872, ppmX: 5670, ppmY: 5670, unit: 1 })

  // Verify dedicated .fy plugin file icon assets across Windows (.ico), macOS (.icns) and Linux (512px MIME PNG + XML) plus clean 1024px source PNG.
  assert.equal(adhoc.mac.fileAssociations[0].icon, 'packaging/fy.icns')
  assert.equal(adhoc.linux.fileAssociations[0].icon, 'packaging/fy-plugin-source.png')
  assert.ok(Array.isArray(adhoc.deb.fpm) && adhoc.deb.fpm.some(entry => entry.endsWith('=/usr/share/icons/hicolor/512x512/mimetypes/application-x-fy1sync-plugin.png')))
  assert.ok(Array.isArray(adhoc.deb.fpm) && adhoc.deb.fpm.some(entry => entry.endsWith('=/usr/share/mime/packages/z-fy1sync-plugin.xml')))
  const fy512 = await readFile(fileURLPath('../packaging/fy-plugin-512.png'))
  const fy512Metrics = parsePngMetrics(fy512)
  assert.equal(fy512Metrics.width, 512)
  assert.equal(fy512Metrics.height, 512)
  const fyMimeXml = await readFile(fileURLPath('../packaging/fy-mime.xml'), 'utf8')
  assert.match(fyMimeXml, /<mime-type type="application\/x-fy1sync-plugin">/)
  assert.match(fyMimeXml, /<icon name="application-x-fy1sync-plugin"\/>/)
  if (process.platform === 'win32') {
    assert.ok(adhoc.extraResources.some(entry => entry.from === 'packaging/fy-plugin.ico' && entry.to === 'icons/fy-plugin.ico'))
  }
  const fySource = await readFile(fileURLPath('../packaging/fy-plugin-source.png'))
  const fySourceMetrics = parsePngMetrics(fySource)
  assert.equal(fySourceMetrics.width, 1024)
  assert.equal(fySourceMetrics.height, 1024)
  const fyIco = await readFile(fileURLPath('../packaging/fy-plugin.ico'))
  assert.equal(fyIco.readUInt16LE(0), 0)
  assert.equal(fyIco.readUInt16LE(2), 1)
  const icoCount = fyIco.readUInt16LE(4)
  assert.ok(icoCount >= 7, 'fy-plugin.ico must include multi-resolution frames')
  const icoWidths = []
  for (let i = 0; i < icoCount; i++) {
    const off = 6 + i * 16
    icoWidths.push(fyIco[off] === 0 ? 256 : fyIco[off])
    const dataOff = fyIco.readUInt32LE(off + 12)
    assert.equal(fyIco.subarray(dataOff, dataOff + 4).toString('hex'), '89504e47')
  }
  for (const required of [16, 24, 32, 48, 64, 128, 256]) {
    assert.ok(icoWidths.includes(required), `fy-plugin.ico missing ${required}px frame`)
  }
  const fyIcns = await readFile(fileURLPath('../packaging/fy.icns'))
  assert.equal(fyIcns.subarray(0, 4).toString('ascii'), 'icns')
  assert.equal(fyIcns.readUInt32BE(4), fyIcns.length)
  const icnsTypes = new Set()
  for (let cursor = 8; cursor < fyIcns.length;) {
    const type = fyIcns.subarray(cursor, cursor + 4).toString('ascii')
    const len = fyIcns.readUInt32BE(cursor + 4)
    assert.ok(len >= 16 && cursor + len <= fyIcns.length)
    icnsTypes.add(type)
    cursor += len
  }
  for (const requiredType of ['icp4', 'icp5', 'ic07', 'ic08', 'ic09', 'ic10']) {
    assert.ok(icnsTypes.has(requiredType), `fy.icns missing ${requiredType}`)
  }
})

test('macOS packaging environment strips blank CI secrets and enables identity auto-discovery for CSC_LINK', async () => {
  const withoutSecrets = macPackagingEnvironment({
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    CSC_LINK: '',
    CSC_KEY_PASSWORD: '   ',
    APPLE_ID: '',
  }, '/repo')
  assert.equal(withoutSecrets.CSC_LINK, undefined)
  assert.equal(withoutSecrets.CSC_KEY_PASSWORD, undefined)
  assert.equal(withoutSecrets.APPLE_ID, undefined)
  assert.equal(withoutSecrets.CSC_IDENTITY_AUTO_DISCOVERY, 'false')

  const withCert = macPackagingEnvironment({
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    CSC_LINK: 'base64-p12',
    APPLE_ID: '',
  }, '/repo')
  assert.equal(withCert.CSC_LINK, 'base64-p12')
  assert.equal(withCert.APPLE_ID, undefined)
  assert.equal(withCert.CSC_IDENTITY_AUTO_DISCOVERY, 'true')

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-provider-native-'))
  try {
    await mkdir(path.join(tempDir, 'quickjs-wasi', 'extensions', 'url'), { recursive: true })
    await writeFile(path.join(tempDir, 'quickjs-wasi', 'extensions', 'url', 'url.so'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))
    await assertProviderDependencies(tempDir)
    await writeFile(path.join(tempDir, 'quickjs-wasi', 'extensions', 'url', 'elf.so'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))
    await assert.rejects(assertProviderDependencies(tempDir), /elf\.so/)
    await rm(path.join(tempDir, 'quickjs-wasi', 'extensions', 'url', 'elf.so'))
    await writeFile(path.join(tempDir, 'addon.dylib'), 'macho')
    await assert.rejects(assertProviderDependencies(tempDir), /addon\.dylib/)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('downloaded CommonJS builder helpers execute beneath an ESM source project', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-builder-cache-'))
  try {
    await writeFile(path.join(directory, 'package.json'), '{"type":"module"}\n')
    const cache = path.join(directory, 'cache'), bundle = path.join(cache, 'icons-bundle')
    await mkdir(bundle, { recursive: true })
    const helper = path.join(bundle, 'icon-tool.js')
    await writeFile(helper, 'console.log(require("node:fs").existsSync(process.argv[1]))\n')
    assert.notEqual(spawnSync(process.execPath, [helper], { encoding: 'utf8' }).status, 0)
    await prepareBuilderCache(cache)
    const outcome = spawnSync(process.execPath, [helper], { encoding: 'utf8' })
    assert.equal(outcome.status, 0, outcome.stderr)
    assert.equal(outcome.stdout.trim(), 'true')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('npm CLI discovery uses a real npm entry without shell command construction', () => {
  const current = npmCliPath()
  assert.equal(npmCliPath({ npm_execpath: current }, '/missing/node'), current)
  assert.throws(() => npmCliPath({ npm_execpath: '/missing/npm-cli.js' }, '/missing/node'))
})

test('NSIS installer.nsh normalizes trailing Fy1Sync segment, guards uninstaller, and isolates process checks', async () => {
  const installerNshPath = fileURLPath('../packaging/installer.nsh')
  const installerNsh = await readFile(installerNshPath, 'utf8')

  assert.equal(installerNsh.includes('${StrContains}'), false, 'installer.nsh must not use substring StrContains matching')
  assert.match(installerNsh, /!macro fy1NormalizeInstDir/)
  assert.match(installerNsh, /!macro customPageAfterChangeDir[\s\S]*?!define MUI_PAGE_CUSTOMFUNCTION_PRE fy1InstFilesPre/)
  const macroBody = name => installerNsh.match(new RegExp(`!macro ${name}\\b[^\\r\\n]*\\r?\\n([\\s\\S]*?)!macroend`))?.[1]
  assert.match(macroBody('customUnInit'), /!insertmacro fy1RequireUninstallTarget/)
  assert.match(macroBody('customCheckAppRunning'), /!ifdef BUILD_UNINSTALLER\s+!insertmacro fy1RequireUninstallTarget/)
  const uninstallGuard = macroBody('fy1RequireUninstallTarget')
  assert.match(uninstallGuard, /ReadRegStr \$R6 HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/)
  assert.match(uninstallGuard, /Call un\.fy1IsSafeUninstallDirectory/)
  assert.match(uninstallGuard, /SetErrorLevel 2\s+Quit/)
  const fallbackKill = macroBody('fy1KillRunningProcesses').split('${Else}')[1]
  assert.deepEqual([...fallbackKill.matchAll(/\btaskkill\b[^\r\n]*?\/IM "([^"]+)"/gi)].map(match => match[1]), ['${APP_EXECUTABLE_FILENAME}'])
  assert.doesNotMatch(fallbackKill, /\btaskkill\b[^\r\n]*?\/T\b/i)
  assert.match(installerNsh, /!macro customCheckAppRunning[\s\S]*?SetEnvironmentVariable\(t "FY1SYNC_CHECK_DIR"/)
  assert.equal(/StartsWith\(['"`]\$INSTDIR/.test(installerNsh), false, 'customCheckAppRunning must never interpolate $INSTDIR into PowerShell strings')
  assert.doesNotMatch(installerNsh, /\b(?:IDOK|IDRETRY)\s+\+\d+/, 'installer.nsh must use named labels instead of numeric relative jumps across System::Call')
  assert.match(installerNsh, /!macro customInstall[\s\S]*?!insertmacro fy1GrantSandboxReadAccess "\$INSTDIR"[\s\S]*?!insertmacro fy1RegisterFyFileAssociation[\s\S]*?RMDir "\$LOCALAPPDATA\\fy1sync-updater"/)
  const registerFyMacro = macroBody('fy1RegisterFyFileAssociation')
  assert.ok(registerFyMacro, 'fy1RegisterFyFileAssociation macro must exist')
  assert.match(registerFyMacro, /\$R6\\resources\\icons\\fy-plugin\.ico/)
  assert.match(registerFyMacro, /WriteRegStr HKCU "Software\\Classes\\Fy1Sync\.fy\\DefaultIcon" "" '\$R7'/)
  assert.match(registerFyMacro, /WriteRegStr HKCU "Software\\Classes\\Fy1Sync\.fy\\shell\\open\\command" "" '"\$appExe" "%1"'/)
  assert.match(registerFyMacro, /ReadRegStr \$R6 HKCU "Software\\Classes\\\.fy" ""/)
  assert.match(registerFyMacro, /ReadRegStr \$R7 HKLM "Software\\Classes\\\.fy" ""/)
  const unregisterFyMacro = macroBody('fy1UnregisterFyFileAssociation')
  assert.ok(unregisterFyMacro, 'fy1UnregisterFyFileAssociation macro must exist')
  assert.match(unregisterFyMacro, /DeleteRegKey HKCU "Software\\Classes\\Fy1Sync\.fy"/)
  assert.match(unregisterFyMacro, /DeleteRegKey \/ifempty HKCU "Software\\Classes\\\.fy"/)
  const grantMacro = macroBody('fy1GrantSandboxReadAccess')
  assert.ok(grantMacro, 'fy1GrantSandboxReadAccess macro must exist')
  assert.match(grantMacro, /!insertmacro fy1StripTrailingSlashes/)
  assert.match(grantMacro, /GetFileAttributesW\(w r0\) i \.r0/)
  assert.match(grantMacro, /IntOp \$0 \$0 & 0x410/)
  assert.match(grantMacro, /nsExec::Exec '"\$SYSDIR\\icacls\.exe" "\$R7" \/grant "\*S-1-15-2-1:\(OI\)\(CI\)\(RX\)" \/Q'/)
  assert.match(grantMacro, /nsExec::Exec '"\$SYSDIR\\icacls\.exe" "\$R7" \/grant "\*S-1-15-2-2:\(OI\)\(CI\)\(RX\)" \/Q'/)
  assert.doesNotMatch(grantMacro, /\bExecWait\b/i, 'fy1GrantSandboxReadAccess must use nsExec::Exec to avoid console flashes')
  assert.doesNotMatch(grantMacro, /\s\/T\b/i, 'fy1GrantSandboxReadAccess must rely on NTFS inheritance rather than recursive /T traversal')
  assert.match(installerNsh, /!macro customUnInstall[\s\S]*?RMDir "\$LOCALAPPDATA\\fy1sync-updater"/)

  const customInitMatch = installerNsh.match(/!macro customInit\r?\n([\s\S]*?)!macroend/)
  assert.ok(customInitMatch, 'customInit macro must exist')
  const customInit = customInitMatch[1]
  assert.match(customInit, /!insertmacro fy1NormalizeInstDir "\$INSTDIR" \$R7\s*\r?\n\s*StrCpy \$INSTDIR \$R7/)
  assert.match(customInit, /\$\{If\}\s+\$\{isForAllUsers\}[\s\S]*?\$\{IfNot\}\s+\$\{Silent\}\s*\r?\n\s*MessageBox\s+MB_OK\|MB_ICONSTOP/)
  assert.match(customInit, /\$\{If\}\s+\$R8\s*>\s*\$\{STREAM_SYNC_MAX_INSTALL_DIR\}[\s\S]*?\$\{If\}\s+\$\{Silent\}\s*\r?\n\s*SetErrorLevel\s+2\s*\r?\n\s*Quit\s*\r?\n\s*\$\{EndIf\}/)
  assert.match(customInit, /\$\{If\}\s+\$\{isUpdated\}\s*\r?\n\s*MessageBox\s+MB_OK\|MB_ICONSTOP[\s\S]*?Quit\s*\r?\n\s*\$\{EndIf\}/)
  assert.match(customInit, /MessageBox\s+MB_OK\|MB_ICONEXCLAMATION/)

  if (process.platform !== 'win32') return
  const cacheCandidates = [
    fileURLPath('../.packaging/builder-cache'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache') : '',
  ].filter(Boolean)
  let makensis = null, pluginsDir = null
  for (const dir of cacheCandidates) {
    makensis ??= await findCachedFile(dir, full => path.basename(full) === 'makensis.exe')
    pluginsDir ??= await findCachedFile(dir, full => path.basename(full) === 'StdUtils.dll' && full.includes('x86-unicode'))
    if (makensis && pluginsDir) break
  }
  if (!makensis || !pluginsDir) return

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-nsis-init-'))
  const existingCustom = path.join(tempRoot, 'custom-dir')
  const sandboxParent = path.join(tempRoot, '测试 (x64) & Apps')
  const sandboxDir = path.join(sandboxParent, 'Fy1Sync')
  const sandboxJunctionParent = path.join(tempRoot, 'junction-host')
  const sandboxJunction = path.join(sandboxJunctionParent, 'Fy1Sync')
  const sandboxJunctionTarget = path.join(tempRoot, 'junction-target')
  const maxDirectoryLength = Math.max(100, existingCustom.length, sandboxDir.length + 10, sandboxJunction.length + 10)
  const registryKey = `Software\\Fy1Sync-NSIS-Test-${path.basename(tempRoot)}`
  try {
    await mkdir(path.join(tempRoot, '.packaging'), { recursive: true })
    await writeFile(path.join(tempRoot, '.packaging', 'install-path-limit.nsh'), `!define STREAM_SYNC_MAX_INSTALL_DIR ${maxDirectoryLength}\n`)
    const nsisInclude = fileURLPath('../node_modules/app-builder-lib/templates/nsis/include')
    const outExe = path.join(tempRoot, 'harness.exe')
    const unGenExe = path.join(tempRoot, 'ungen.exe')
    const outUnExe = path.join(tempRoot, 'unharness.exe')
    const outPathFile = path.join(tempRoot, 'resolved-instdir.txt')
    const stubCmdExe = path.join(tempRoot, 'stub-cmd.exe')
    const stubCmdScript = path.join(tempRoot, 'stub-cmd.nsi')
    const stubStateFile = path.join(tempRoot, 'stub-running.state')
    const stubLogFile = path.join(tempRoot, 'stub-calls.log')
    const afterCheckFile = path.join(tempRoot, 'after-check.txt')
    const scriptPath = path.join(tempRoot, 'harness.nsi')
    await writeFile(stubCmdScript, [
      'Unicode true',
      'RequestExecutionLevel user',
      'SilentInstall silent',
      `OutFile "${stubCmdExe}"`,
      'Section "main"',
      `  FileOpen $1 "${stubLogFile}" a`,
      '  FileSeek $1 0 END',
      `  IfFileExists "${stubStateFile}" 0 closed`,
      `  Delete "${stubStateFile}"`,
      '  FileWrite $1 "probe-running$\\r$\\n"',
      '  FileClose $1',
      '  SetErrorLevel 0',
      '  Quit',
      'closed:',
      '  FileWrite $1 "after-prompt-call$\\r$\\n"',
      '  FileClose $1',
      '  SetErrorLevel 1',
      'SectionEnd',
      '',
    ].join('\n'))
    const compileStub = spawnSync(makensis, ['-WX', '-INPUTCHARSET', 'UTF8', stubCmdScript], { encoding: 'utf8', windowsHide: true })
    assert.equal(compileStub.status, 0, `${compileStub.stdout}\n${compileStub.stderr}`)
    const script = [
      'Unicode true',
      'RequestExecutionLevel user',
      'Name "Fy1Sync"',
      'InstallDir "$LOCALAPPDATA\\Programs\\Fy1Sync"',
      '!ifndef BUILD_UNINSTALLER',
      `OutFile "${outExe}"`,
      '!else',
      `OutFile "${unGenExe}"`,
      '!endif',
      `!addincludedir "${nsisInclude}"`,
      `!addplugindir /x86-unicode "${path.dirname(pluginsDir)}"`,
      `!include "${path.join(nsisInclude, 'StdUtils.nsh')}"`,
      '!macro _isUpdated _a _b _t _f',
      '  ${StdUtils.TestParameter} $R9 "updated"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      '!macroend',
      '!define isUpdated `"" isUpdated ""`',
      '!macro _isForAllUsers _a _b _t _f',
      '  ${StdUtils.TestParameter} $R9 "allusers"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      '!macroend',
      '!define isForAllUsers `"" isForAllUsers ""`',
      `!include "${installerNshPath}"`,
      '!define APP_EXECUTABLE_FILENAME "Fy1Sync.exe"',
      '!define UNINSTALL_FILENAME "Uninstall Fy1Sync.exe"',
      '!include "MUI2.nsh"',
      '!insertmacro customHeader',
      'Var isForceCurrentInstall',
      'Var CmdPath',
      'Var PowerShellPath',
      '!ifndef BUILD_UNINSTALLER',
      'Var newDesktopLink',
      'Var appExe',
      '!include "StrContains.nsh"',
      'Function instFilesPre',
      '  ${StrContains} $0 "${APP_FILENAME}" $INSTDIR',
      '  ${If} $0 == ""',
      '    StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"',
      '  ${EndIf}',
      'FunctionEnd',
      '!insertmacro customPageAfterChangeDir',
      '!insertmacro MUI_PAGE_INSTFILES',
      '!insertmacro customFinishPage',
      '!insertmacro MUI_LANGUAGE "SimpChinese"',
      'LangString appRunning ${LANG_SIMPCHINESE} "App running"',
      'LangString appClosing ${LANG_SIMPCHINESE} "App closing"',
      'LangString appCannotBeClosed ${LANG_SIMPCHINESE} "App cannot be closed"',
      'Function .onInit',
      '  StrCpy $newDesktopLink ""',
      '  StrCpy $appExe ""',
      '  !insertmacro customInstallMode',
      '  StrCmp $isForceCurrentInstall "1" +1 +1',
      '  !insertmacro customInit',
      `  FileOpen $0 "${outPathFile}" w`,
      '  FileWrite $0 "$INSTDIR"',
      '  FileClose $0',
      'FunctionEnd',
      'Section "noop"',
      '  ${If} $INSTDIR == "__FY1SYNC_UNREACHABLE__"',
      '    !insertmacro customInstall',
      '  ${EndIf}',
      '  ${StdUtils.TestParameter} $0 "grant-sandbox-acl"',
      '  ${If} $0 == "true"',
      '    !insertmacro fy1GrantSandboxReadAccess "$INSTDIR\\"',
      '  ${Else}',
      '    ${StdUtils.TestParameter} $0 "simulate-running"',
      '    ${If} $0 == "true"',
      `      StrCpy $CmdPath "${stubCmdExe}"`,
      '    ${Else}',
      '      StrCpy $CmdPath "$EXEDIR\\missing-cmd.exe"',
      '    ${EndIf}',
      '    StrCpy $PowerShellPath "$EXEDIR\\missing-powershell.exe"',
      '    !insertmacro customCheckAppRunning',
      '    ${StdUtils.TestParameter} $0 "simulate-running"',
      '    ${If} $0 == "true"',
      `      FileOpen $0 "${afterCheckFile}" w`,
      '      FileWrite $0 "continued"',
      '      FileClose $0',
      '    ${EndIf}',
      '    ${If} ${isUpdated}',
      '      SetRegView 64',
      '      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"',
      '    ${EndIf}',
      '  ${EndIf}',
      'SectionEnd',
      '!else',
      'Var oldDesktopLink',
      '!insertmacro MUI_UNPAGE_INSTFILES',
      '!insertmacro MUI_LANGUAGE "SimpChinese"',
      'LangString appRunning ${LANG_SIMPCHINESE} "App running"',
      'LangString appClosing ${LANG_SIMPCHINESE} "App closing"',
      'LangString appCannotBeClosed ${LANG_SIMPCHINESE} "App cannot be closed"',
      'Section "writeUninstaller"',
      `  WriteUninstaller "${outUnExe}"`,
      'SectionEnd',
      'Function un.checkAppRunning',
      '  StrCpy $CmdPath "$EXEDIR\\missing-cmd.exe"',
      '  StrCpy $PowerShellPath "$EXEDIR\\missing-powershell.exe"',
      '  !insertmacro customCheckAppRunning',
      'FunctionEnd',
      'Function un.onInit',
      '  StrCpy $isForceCurrentInstall "1"',
      '  StrCmp $isForceCurrentInstall "1" +1 +1',
      '  SetRegView 64',
      '  ${StdUtils.TestParameter} $0 "check-safe-path"',
      '  ${If} $0 == "true"',
      '    !insertmacro fy1StripTrailingSlashes "$INSTDIR" $R7',
      '    Call un.fy1IsSafeUninstallDirectory',
      '    ${If} $R9 == 1',
      '      SetErrorLevel 0',
      '    ${Else}',
      '      SetErrorLevel 2',
      '    ${EndIf}',
      '    Quit',
      '  ${EndIf}',
      '  ${If} ${Silent}',
      '    Call un.checkAppRunning',
      '  ${EndIf}',
      '  !insertmacro customUnInit',
      'FunctionEnd',
      'Section "un.test"',
      '  ${If} $INSTDIR == "__FY1SYNC_UNREACHABLE__"',
      '    StrCpy $oldDesktopLink ""',
      '    !insertmacro customUnInstall',
      '  ${EndIf}',
      '  Delete "$INSTDIR\\Fy1Sync.exe"',
      '  DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"',
      'SectionEnd',
      '!endif',
      '',
    ].join('\n')
    await writeFile(scriptPath, script)
    const compileArgs = [
      '-WX',
      '-INPUTCHARSET', 'UTF8',
      `-DPROJECT_DIR=${tempRoot}`,
      '-DAPP_FILENAME=Fy1Sync',
      '-DAPP_DESCRIPTION=Fy1Sync',
      '-DAPP_ID=cn.fy1ng.fy1sync',
      '-DAPP_INSTALLER_STORE_FILE=__fy1sync-unused-test-store.exe',
      `-DINSTALL_REGISTRY_KEY=${registryKey}`,
    ]
    const compileInstaller = spawnSync(makensis, [...compileArgs, scriptPath], { encoding: 'utf8', windowsHide: true })
    assert.equal(compileInstaller.status, 0, `${compileInstaller.stdout}\n${compileInstaller.stderr}`)

    const compileUninstaller = spawnSync(makensis, [...compileArgs, '-DBUILD_UNINSTALLER', scriptPath], { encoding: 'utf8', windowsHide: true })
    assert.equal(compileUninstaller.status, 0, `${compileUninstaller.stdout}\n${compileUninstaller.stderr}`)

    const run = (file, args) => spawnSync(file, args, { windowsHide: true, windowsVerbatimArguments: true }).status
    assert.equal(run(unGenExe, ['/S']), 0)

    const runUninstaller = (directory, ...flags) => run(outUnExe, ['/S', ...flags, `_?=${directory}`])
    const profile = process.env.USERPROFILE
    const windows = process.env.WINDIR
    for (const directory of [path.parse(windows).root, windows, path.join(windows, 'System32'), profile,
      path.dirname(profile), path.join(profile, 'Desktop'), path.join(profile, 'Downloads'),
      process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].filter(Boolean)) {
      assert.equal(runUninstaller(directory, '--check-safe-path'), 2, directory)
    }
    assert.equal(runUninstaller(tempRoot, '--check-safe-path'), 0)
    const junction = path.join(tempRoot, 'junction')
    await mkdir(existingCustom)
    await symlink(existingCustom, junction, 'junction')
    assert.equal(runUninstaller(junction, '--check-safe-path'), 2)
    assert.equal(runUninstaller(tempRoot), 2, 'An unregistered directory must be rejected')

    const runInstaller = (...args) => run(outExe, args)

    assert.equal(runInstaller('/S', '/D=C:\\Fy1Sync'), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), 'C:\\Fy1Sync')

    // Silent install into a parent directory must append \Fy1Sync.
    assert.equal(runInstaller('/S', '/D=C:\\Apps'), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), 'C:\\Apps\\Fy1Sync')

    // Ancestor or prefix substring containing Fy1Sync must still append \Fy1Sync.
    assert.equal(runInstaller('/S', '/D=C:\\Users\\Fy1Sync\\Desktop'), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), 'C:\\Users\\Fy1Sync\\Desktop\\Fy1Sync')

    assert.equal(runInstaller('/S', '/D=D:\\Fy1SyncDownloads\\'), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), 'D:\\Fy1SyncDownloads\\Fy1Sync')

    // Case-insensitive exact leaf match must not double-append \Fy1Sync\Fy1Sync.
    assert.equal(runInstaller('/S', '/D=D:\\Apps\\fy1sync\\'), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), 'D:\\Apps\\fy1sync')

    // A legacy custom location survives an in-place update and can then be uninstalled.
    const appExe = path.join(existingCustom, 'Fy1Sync.exe')
    const legacyUninstaller = path.join(existingCustom, 'Uninstall Fy1Sync.exe')
    await writeFile(appExe, 'stub')
    await writeFile(legacyUninstaller, 'old uninstaller')
    assert.equal(runUninstaller(existingCustom), 2, 'Application markers alone must not authorize uninstall')
    assert.equal(runInstaller('--updated', '/S', `/D=${existingCustom}`), 0)
    assert.equal(await readFile(outPathFile, 'utf8'), existingCustom)
    await rm(legacyUninstaller)
    await rm(appExe)
    assert.equal(runUninstaller(existingCustom), 2, 'A matching record without application files must be rejected')
    await writeFile(appExe, 'updated app')
    assert.equal(runUninstaller(existingCustom, '--updated'), 0)
    await assert.rejects(stat(appExe), { code: 'ENOENT' })

    await writeFile(appExe, 'updated app')
    await writeFile(legacyUninstaller, await readFile(outUnExe))
    assert.equal(runInstaller('--updated', '/S', `/D=${existingCustom}`), 0)
    assert.equal(run(legacyUninstaller, ['/S', `_?=${existingCustom}`]), 0)
    await assert.rejects(stat(appExe), { code: 'ENOENT' })

    // Non-updated running-app prompt (/SD IDOK) must jump cleanly past Quit, invoke process close, and continue.
    await writeFile(stubStateFile, 'running')
    assert.equal(runInstaller('--simulate-running', '/S', '/D=C:\\Fy1Sync'), 0)
    assert.equal(await readFile(afterCheckFile, 'utf8'), 'continued')
    const stubCalls = (await readFile(stubLogFile, 'utf8')).trim().split(/\r?\n/)
    assert.equal(stubCalls[0], 'probe-running', 'Expected initial probe to detect simulated running app')
    assert.ok(stubCalls.includes('after-prompt-call'), 'Expected /SD IDOK branch to continue into process-close step instead of quitting')
    await assert.rejects(stat(stubStateFile), { code: 'ENOENT' })

    const longDirectory = `C:\\${'a'.repeat(maxDirectoryLength - 10)}\\Fy1Sync`
    assert.equal(longDirectory.length, maxDirectoryLength + 1)
    assert.equal(runInstaller('/S', `/D=${longDirectory}`), 2)
    assert.equal(runInstaller('--updated', '/S', `/D=${longDirectory}`), 2)
    assert.equal(runInstaller('/S', '/allusers', '/D=C:\\Fy1Sync'), 2)

    // Reproduce Windows 11 AppContainer package-SID inheritance without ALL APPLICATION PACKAGES,
    // verify compiled 32-bit NSIS grants both S-1-15-2-1 and S-1-15-2-2 (OI)(CI)(RX) across CJK/space/& paths,
    // propagates inheritance to extracted files, and skips reparse-point targets.
    const icaclsExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe')
    const powershellExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const readAclRules = targetPath => {
      const probe = spawnSync(powershellExe, [
        '-NoProfile', '-NonInteractive', '-Command',
        '$acl = Get-Acl -LiteralPath $env:FY1_ACL_TARGET; $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [PSCustomObject]@{ sid = $_.IdentityReference.Value; access = $_.AccessControlType.ToString(); rights = $_.FileSystemRights.ToString(); inherit = $_.InheritanceFlags.ToString(); inherited = $_.IsInherited } } | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, FY1_ACL_TARGET: targetPath } })
      assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`)
      const raw = probe.stdout.trim()
      if (!raw) return []
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : [parsed]
    }
    const hasSandboxRx = (rules, sid, { requirePropagating = false, requireInherited = false, strictReadOnly = false } = {}) => rules.some(rule =>
      rule.sid === sid
      && rule.access === 'Allow'
      && (strictReadOnly
        ? /\bReadAndExecute\b/i.test(rule.rights) && !/\b(?:Write|Modify|Delete|FullControl|ChangePermissions|TakeOwnership)\b/i.test(rule.rights)
        : /\b(?:ReadAndExecute|FullControl)\b/i.test(rule.rights))
      && (!requirePropagating || (/ContainerInherit/i.test(rule.inherit) && /ObjectInherit/i.test(rule.inherit)))
      && (!requireInherited || rule.inherited === true))
    const hasElevatedWriteRights = (rules, sid) => rules.some(rule =>
      rule.sid === sid
      && rule.access === 'Allow'
      && /\b(?:Write|Modify|Delete|FullControl|ChangePermissions|TakeOwnership)\b/i.test(rule.rights))

    const straySid = 'S-1-15-2-999-999-999'
    await mkdir(sandboxParent, { recursive: true })
    assert.equal(spawnSync(icaclsExe, [sandboxParent, '/inheritance:d', '/Q'], { windowsHide: true }).status, 0)
    spawnSync(icaclsExe, [sandboxParent, '/remove:g', '*S-1-15-2-1', '/Q'], { windowsHide: true })
    spawnSync(icaclsExe, [sandboxParent, '/remove:g', '*S-1-15-2-2', '/Q'], { windowsHide: true })
    assert.equal(spawnSync(icaclsExe, [sandboxParent, '/grant', `*${straySid}:(OI)(CI)(RX)`, '/Q'], { windowsHide: true }).status, 0)

    const nestedCoreDir = path.join(sandboxDir, 'resources', 'core', 'a')
    const icudtlFile = path.join(sandboxDir, 'icudtl.dat')
    const coreAsarFile = path.join(nestedCoreDir, 'app.asar')
    await mkdir(nestedCoreDir, { recursive: true })
    await writeFile(icudtlFile, 'icu')
    await writeFile(coreAsarFile, 'asar')

    const beforeDirRules = readAclRules(sandboxDir)
    assert.equal(hasSandboxRx(beforeDirRules, straySid), true, 'Expected test directory to inherit stray AppContainer SID')
    assert.equal(hasSandboxRx(beforeDirRules, 'S-1-15-2-1'), false, 'Expected S-1-15-2-1 to be absent before install')
    assert.equal(hasSandboxRx(beforeDirRules, 'S-1-15-2-2'), false, 'Expected S-1-15-2-2 to be absent before install')

    // Pass trailing backslash to also exercise fy1StripTrailingSlashes before icacls quoting.
    assert.equal(runInstaller('--grant-sandbox-acl', '/S', `/D=${sandboxDir}\\`), 0)

    const afterDirRules = readAclRules(sandboxDir)
    assert.equal(hasSandboxRx(afterDirRules, straySid), true, 'Existing ACEs must be preserved')
    assert.equal(hasSandboxRx(afterDirRules, 'S-1-15-2-1', { requirePropagating: true, strictReadOnly: true }), true, 'Install dir must grant S-1-15-2-1 (OI)(CI)(RX)')
    assert.equal(hasSandboxRx(afterDirRules, 'S-1-15-2-2', { requirePropagating: true, strictReadOnly: true }), true, 'Install dir must grant S-1-15-2-2 (OI)(CI)(RX)')
    assert.equal(hasElevatedWriteRights(afterDirRules, 'S-1-15-2-1'), false, 'S-1-15-2-1 must not receive write/delete/full-control rights')
    assert.equal(hasElevatedWriteRights(afterDirRules, 'S-1-15-2-2'), false, 'S-1-15-2-2 must not receive write/delete/full-control rights')

    for (const extractedFile of [icudtlFile, coreAsarFile]) {
      const fileRules = readAclRules(extractedFile)
      assert.equal(hasSandboxRx(fileRules, 'S-1-15-2-1', { requireInherited: true, strictReadOnly: true }), true, `Expected S-1-15-2-1 inheritance on ${extractedFile}`)
      assert.equal(hasSandboxRx(fileRules, 'S-1-15-2-2', { requireInherited: true, strictReadOnly: true }), true, `Expected S-1-15-2-2 inheritance on ${extractedFile}`)
      assert.equal(hasElevatedWriteRights(fileRules, 'S-1-15-2-1'), false, `S-1-15-2-1 must remain read/execute-only on ${extractedFile}`)
      assert.equal(hasElevatedWriteRights(fileRules, 'S-1-15-2-2'), false, `S-1-15-2-2 must remain read/execute-only on ${extractedFile}`)
    }

    // Reparse-point install targets must be skipped cleanly without modifying the target directory's ACL.
    await mkdir(sandboxJunctionParent, { recursive: true })
    await mkdir(sandboxJunctionTarget, { recursive: true })
    assert.equal(spawnSync(icaclsExe, [sandboxJunctionTarget, '/inheritance:d', '/Q'], { windowsHide: true }).status, 0)
    spawnSync(icaclsExe, [sandboxJunctionTarget, '/remove:g', '*S-1-15-2-1', '/Q'], { windowsHide: true })
    spawnSync(icaclsExe, [sandboxJunctionTarget, '/remove:g', '*S-1-15-2-2', '/Q'], { windowsHide: true })
    await symlink(sandboxJunctionTarget, sandboxJunction, 'junction')
    assert.equal(runInstaller('--grant-sandbox-acl', '/S', `/D=${sandboxJunction}`), 0)
    const targetRules = readAclRules(sandboxJunctionTarget)
    assert.equal(hasSandboxRx(targetRules, 'S-1-15-2-1'), false, 'Junction target must not receive S-1-15-2-1')
    assert.equal(hasSandboxRx(targetRules, 'S-1-15-2-2'), false, 'Junction target must not receive S-1-15-2-2')
  } finally {
    spawnSync('reg.exe', ['delete', `HKCU\\${registryKey}`, '/f', '/reg:64'], { windowsHide: true })
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('studio-login and dev Electron launchers enforce isolated userData directories', () => {
  const fakeWinEnv = {
    APPDATA: 'C:\\Users\\Demo\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local',
  }
  assert.throws(() => resolveIsolatedLoginSource(undefined, { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /--from/)
  assert.throws(() => resolveIsolatedLoginSource('   ', { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /--from/)
  assert.throws(() => resolveIsolatedLoginSource('C:\\Users\\Demo\\AppData\\Roaming\\Fy1Sync', { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /禁止/)
  assert.throws(() => resolveIsolatedLoginSource('c:\\users\\demo\\appdata\\roaming\\fy1sync\\cookies', { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /禁止/)
  assert.throws(() => resolveIsolatedLoginSource('C:\\Users\\Demo\\AppData\\Roaming\\Stream Syncer', { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /禁止/)
  assert.throws(() => resolveIsolatedLoginSource('C:\\Users\\Demo\\AppData\\Roaming', { env: fakeWinEnv, platform: 'win32', homedir: 'C:\\Users\\Demo' }), /禁止/)
  assert.throws(() => resolveIsolatedLoginSource('/Users/demo/Library/Application Support/Fy1Sync', { env: {}, platform: 'darwin', homedir: '/Users/demo' }), /禁止/)
  assert.throws(() => resolveIsolatedLoginSource('/home/demo/.config/Fy1Sync', { env: {}, platform: 'linux', homedir: '/home/demo' }), /禁止/)

  const isolated = resolveIsolatedLoginSource('C:\\Temp\\fy1sync-isolated-test', {
    env: fakeWinEnv,
    platform: 'win32',
    homedir: 'C:\\Users\\Demo',
  })
  assert.equal(isolated, 'C:\\Temp\\fy1sync-isolated-test')

  const launchDefault = resolveElectronLaunchEnv({}, { ELECTRON_RUN_AS_NODE: '1' })
  assert.equal(launchDefault.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(launchDefault.STREAM_SYNC_USER_DATA_DIR, defaultDevUserDataDir)
  assert.equal(path.dirname(defaultDevUserDataDir), path.resolve(os.tmpdir()))
  assert.match(path.basename(defaultDevUserDataDir), /^fy1sync-dev-user-data-[0-9a-f]{10}$/)
  assert.equal(defaultDevUserDataDir.includes('.runtime-cache'), false)
  assert.notEqual(
    resolveDevUserDataDir({ projectRoot: 'C:\\Work\\Fy1Sync', tempDir: 'C:\\Temp', platform: 'win32' }),
    resolveDevUserDataDir({ projectRoot: 'C:\\Work\\Fy1Sync-wt', tempDir: 'C:\\Temp', platform: 'win32' }),
  )
  assert.equal(
    resolveDevUserDataDir({ projectRoot: 'C:\\Work\\Fy1Sync', tempDir: 'C:\\Temp', platform: 'win32' }),
    resolveDevUserDataDir({ projectRoot: 'c:\\work\\fy1sync', tempDir: 'C:\\Temp', platform: 'win32' }),
  )

  const launchOverride = resolveElectronLaunchEnv({ STREAM_SYNC_USER_DATA_DIR: '/tmp/custom-e2e' }, {})
  assert.equal(launchOverride.STREAM_SYNC_USER_DATA_DIR, '/tmp/custom-e2e')

  const devDefault = resolveDevLaunchEnv({ STREAM_SYNC_USER_DATA_DIR: '  ' })
  assert.equal(devDefault.STREAM_SYNC_DEV, '1')
  assert.equal(devDefault.STREAM_SYNC_USER_DATA_DIR, defaultDevUserDataDir)
})

test('computeMaxInstallDir includes tools, team-logos, native and unpacked paths', () => {
  const baseline = computeMaxInstallDir({
    toolFiles: ['yt-dlp.exe'],
    teamLogoFiles: ['manifest.json'],
    nativeFiles: ['browser-credentials.exe'],
  })
  assert.equal(baseline.maximumInstalledPath, 248)
  assert.equal(baseline.maximumDirectoryLength, 248 - 1 - 'resources/app.asar.unpacked/electron/network-runtime.cjs'.length)

  const longNative = 'licenses/windows-x86_64-msvc-0.53.1/LICENSE-APACHE-2.0-WITH-LLVM-EXCEPTION.txt'
  const withNative = computeMaxInstallDir({
    toolFiles: ['yt-dlp.exe'],
    teamLogoFiles: ['events/logos/' + 'a'.repeat(64) + '.webp'],
    nativeFiles: [longNative],
  })
  const expectedLongest = Math.max(
    ('resources/team-logos/events/logos/' + 'a'.repeat(64) + '.webp').length,
    ('resources/native/' + longNative).length,
  )
  assert.equal(withNative.longestRelative, expectedLongest)
  assert.equal(withNative.maximumDirectoryLength, 247 - expectedLongest)

  assert.throws(() => computeMaxInstallDir({ toolFiles: ['a'.repeat(210)] }), /too deep/)
  assert.throws(() => computeMaxInstallDir({ nativeFiles: ['bad\\backslash.txt'] }), /Invalid packaged relative path/)
})

test('open-source font OFL texts, ported notices, Rust crate licenses and provider basic-ftp patch stay compliant', async () => {
  const sourceLicensePaths = [
    '../src/studio/fonts/inter/OFL.txt',
    '../src/studio/fonts/noto-sans-sc/OFL.txt',
    '../src/studio/fonts/barlow-semi-condensed/OFL.txt',
    '../src/studio/fonts/smiley-sans/OFL.txt',
    '../src/recognition/basic-glyphs/DINish-OFL.txt',
    '../server/platforms/fixtures/huya-biliup-LICENSE.txt',
    '../server/danmaku/fixtures/douyin-LICENSE.txt',
    '../server/danmaku/douyinProtocol-NOTICE.txt',
    '../server/douyin/fixtures/douyinLottery-NOTICE.txt',
    '../server/douyin/fixtures/f2-LICENSE.txt',
  ]
  for (const rel of sourceLicensePaths) {
    const info = await stat(fileURLPath(rel))
    assert.ok(info.isFile() && info.size > 0, `Missing license source ${rel}`)
  }

  const notices = await readFile(fileURLPath('../packaging/THIRD-PARTY-NOTICES.md'), 'utf8')
  for (const expectedSnippet of [
    'licenses/fonts/inter/OFL.txt',
    'licenses/fonts/noto-sans-sc/OFL.txt',
    'licenses/fonts/barlow-semi-condensed/OFL.txt',
    'licenses/fonts/smiley-sans/OFL.txt',
    'licenses/fonts/dinish/OFL.txt',
    'licenses/ported/huya-biliup-LICENSE.txt',
    'licenses/ported/douyin-LICENSE.txt',
    'licenses/ported/douyinProtocol-NOTICE.txt',
    'licenses/ported/douyinLottery-NOTICE.txt',
    'licenses/Apache-2.0.txt',
    'OpenSSL 3.5.4',
    'ISC License',
    'basic-ftp 6.2.1 -> 6.2.6',
  ]) {
    assert.ok(notices.includes(expectedSnippet), `THIRD-PARTY-NOTICES.md must document ${expectedSnippet}`)
  }

  for (const crateToml of [
    '../crates/core/Cargo.toml',
    '../crates/wasm/Cargo.toml',
    '../crates/cli/Cargo.toml',
    '../crates/browser-credentials/Cargo.toml',
  ]) {
    const toml = await readFile(fileURLPath(crateToml), 'utf8')
    assert.match(toml, /^license\s*=\s*"GPL-3\.0-or-later"/m, `${crateToml} must declare GPL-3.0-or-later`)
  }

  const providerPatches = JSON.parse(await readFile(fileURLPath('../packaging/provider-dependency-patches.json'), 'utf8'))
  const providerLock = JSON.parse(await readFile(fileURLPath('../packaging/provider-package-lock.json'), 'utf8'))
  assert.equal(providerPatches.overrides['basic-ftp'], '6.2.6')
  assert.equal(providerLock.packages['node_modules/basic-ftp'].version, '6.2.6')
  assert.equal(providerLock.packages['node_modules/basic-ftp'].resolved, 'https://registry.npmjs.org/basic-ftp/-/basic-ftp-6.2.6.tgz')
  for (const [pkgKey, entry] of Object.entries(providerLock.packages)) {
    if (!pkgKey || entry.dev) continue
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//, `Unexpected registry URL for ${pkgKey}`)
  }

  const tempPkg = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-license-check-'))
  try {
    const toolsDir = path.join(tempPkg, 'tools')
    const electronDir = path.join(tempPkg, 'electron')
    await mkdir(electronDir, { recursive: true })
    for (const rel of REQUIRED_TOOL_LICENSE_FILES) {
      const target = path.join(toolsDir, ...rel.split('/'))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, 'license-text')
    }
    await writeFile(path.join(electronDir, 'LICENSE.electron.txt'), 'mit')
    await writeFile(path.join(electronDir, 'LICENSES.chromium.html'), '<html>chromium</html>')
    await assertRequiredPackageLicenses({ toolsDir, electronLicenseDir: electronDir })

    await rm(path.join(toolsDir, 'licenses', 'fonts', 'smiley-sans', 'OFL.txt'))
    await assert.rejects(
      assertRequiredPackageLicenses({ toolsDir, electronLicenseDir: electronDir }),
      /smiley-sans\/OFL\.txt/,
    )
    await writeFile(path.join(toolsDir, 'licenses', 'fonts', 'smiley-sans', 'OFL.txt'), 'ofl')
    await rm(path.join(electronDir, 'LICENSES.chromium.html'))
    await assert.rejects(
      assertRequiredPackageLicenses({ toolsDir, electronLicenseDir: electronDir }),
      /LICENSES\.chromium\.html/,
    )
  } finally {
    await rm(tempPkg, { recursive: true, force: true })
  }
})

function fileURLPath(relative) {
  return fileURLToPath(new URL(relative, import.meta.url))
}

async function findCachedFile(dir, predicate) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return null }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await findCachedFile(full, predicate)
      if (nested) return nested
    } else if (predicate(full)) {
      return full
    }
  }
  return null
}
