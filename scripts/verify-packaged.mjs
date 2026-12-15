/** Opt-in local verification only; never loads cookies or a live platform URL. */
import { _electron, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packagedNodeProbeProgram, probePackagedNetwork } from './packaged-network-probe.mjs'
import { assertProviderDependencies } from './provider-dependencies.mjs'
import { probePackagedFfmpeg } from './packaged-ffmpeg-probe.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const packageMetadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const networkOnly = process.argv.includes('--network-only')
const evidence = path.resolve(root, process.env.STREAM_SYNC_PACKAGE_EVIDENCE ?? '.runtime-cache/p7-20261023')
if (!evidence.startsWith(path.join(root, '.runtime-cache') + path.sep)) throw new Error('Package evidence must be under the local runtime cache')
const report = JSON.parse(await readFile(path.join(evidence, 'package-report.json'), 'utf8'))
const zip = report.artifacts.find(item => item.file.endsWith('.zip')).file
// Each verification extracts into an empty owned directory, never over a prior build.
const extracted = path.join(evidence, 'zip-run-' + randomUUID().slice(0, 8))
await mkdir(extracted)
function run(exe, args, env, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    let out = '', err = ''; const child = spawn(exe, args, { env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill(), timeout)
    child.stdout.on('data', b => { out += b; if (out.length > 32768) child.kill() })
    child.stderr.on('data', b => { err = (err + b).slice(-8192) })
    child.once('error', e => { clearTimeout(timer); reject(e) })
    child.once('close', code => { clearTimeout(timer); code === 0 ? resolve(out.trim()) : reject(new Error(`${path.basename(exe)} failed, exit=${code}: ${err}`)) })
  })
}
await run(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', extracted], process.env, 180_000)
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/^STREAM_SYNC_/i.test(key) && !/^(?:ELECTRON_RUN_AS_NODE|NODE_OPTIONS|NODE_PATH|PATH)$/i.test(key)))
cleanEnv.PATH = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') + ';' + (process.env.SystemRoot ?? 'C:\\Windows')

async function closeApplication(application) {
  const windows = application.windows(), child = application.process()
  await application.close()
  if (child.exitCode === null && child.signalCode === null) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Packaged application did not exit after closing')), 10_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
  const lifecycle = { windows: windows.length, allWindowsClosed: windows.every(page => page.isClosed()), exitCode: child.exitCode, signal: child.signalCode }
  if (!lifecycle.allWindowsClosed || lifecycle.exitCode !== 0 || lifecycle.signal !== null) throw new Error('Packaged application did not close cleanly: ' + JSON.stringify(lifecycle))
  return lifecycle
}

async function verifyMainNetwork(exe, runtimePath, label) {
  const profile = path.join(evidence, `profile-network-${label}-${randomUUID()}`)
  await mkdir(profile)
  await mkdir(path.join(profile, 'temp'))
  let application, result
  try {
    // A new blank profile has no sources, credentials or scheduled platform tasks.
    // Do not enable offlineE2e here: its intentional fetch replacement also blocks
    // loopback HTTP and would test that replacement instead of the installed runtime.
    application = await _electron.launch({ executablePath: exe, args: ['--mute-audio', '--disable-background-networking'], timeout: 30_000,
      env: { ...cleanEnv, TEMP: path.join(profile, 'temp'), TMP: path.join(profile, 'temp'),
        STREAM_SYNC_USER_DATA_DIR: profile, STREAM_SYNC_DATA_DIR: path.join(profile, 'data') } })
    const page = await application.firstWindow({ timeout: 30_000 })
    await page.waitForURL('app://app/**')
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.waitForFunction(() => !!window.streamSyncer)
    // Keep Chromium offline without touching the Node networking globals under test.
    await application.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }))
    })
    const probe = await application.evaluate(probePackagedNetwork, { runtimePath, mode: 'main', expectedVersion: packageMetadata.dependencies.undici })
    if (probe.electron !== packageMetadata.devDependencies.electron || pageErrors.length) throw new Error('Packaged main network probe had a runtime or page error')
    result = { ...probe, profile: 'new-blank', offlineFetchReplacement: false, pageErrors }
  } finally {
    if (application) {
      const lifecycle = await closeApplication(application)
      if (result) result.lifecycle = lifecycle
    }
    if (path.dirname(profile) !== evidence || !path.basename(profile).startsWith('profile-network-')) throw new Error('Unsafe packaged network profile cleanup')
    await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    if (result) result.profileRemoved = true
  }
  return result
}

const results = []
for (const [label, folder] of [['unpacked', path.join(root, '.release', 'win-unpacked')], ['zip', extracted]]) {
  const profile = path.join(evidence, `profile-${label}-${randomUUID()}`)
  await mkdir(profile)
  await mkdir(path.join(profile, 'temp'))
  let application, result
  try {
    const exe = path.join(folder, 'Fy1Sync.exe'), tools = path.join(folder, 'resources', 'tools')
    const coreRuntimePath = path.join(folder, 'resources', 'core', 'a', 'network-runtime.cjs')
    const runtimePath = await stat(coreRuntimePath).then(() => coreRuntimePath, () => path.join(folder, 'resources', 'app.asar.unpacked', 'electron', 'network-runtime.cjs'))
    const runtimeEnv = { ...cleanEnv, TEMP: path.join(profile, 'temp'), TMP: path.join(profile, 'temp') }
    const env = { ...runtimeEnv, STREAM_SYNC_E2E: '1', STREAM_SYNC_OFFLINE_E2E: '1', STREAM_SYNC_USER_DATA_DIR: profile, STREAM_SYNC_DATA_DIR: path.join(profile, 'data') }
    const childEnv = { ...runtimeEnv, ELECTRON_RUN_AS_NODE: '1', XDG_CACHE_HOME: path.join(profile, 'provider-cache') }
    const nodeNetworks = []
    for (const mode of ['direct', 'node-options']) {
      const networkEnv = { ...childEnv, NODE_PATH: '', NODE_OPTIONS: mode === 'node-options' ? `--require="${runtimePath.replaceAll('\\', '/')}"` : '' }
      const network = JSON.parse(await run(exe, ['-e', packagedNodeProbeProgram({ runtimePath, mode, expectedVersion: packageMetadata.dependencies.undici })], networkEnv))
      if (network.node.electron !== packageMetadata.devDependencies.electron || network.worker.electron !== packageMetadata.devDependencies.electron) throw new Error('Unexpected packaged Electron runtime version')
      nodeNetworks.push(network)
    }
    if (networkOnly) {
      const result = { label, executable: exe, nodeNetworks, mainProcess: 'not-run', ui: 'not-run' }
      results.push(result)
      await writeFile(path.join(evidence, `${label}-network.json`), JSON.stringify(result, null, 2) + '\n')
      continue
    }
    const mainNetwork = await verifyMainNetwork(exe, runtimePath, label)
    await assertProviderDependencies(path.join(tools, 'provider', 'server', 'node_modules'))
    application = await _electron.launch({ executablePath: exe, env, args: ['--mute-audio'], timeout: 30_000 })
    const page = await application.firstWindow({ timeout: 30_000 })
    await page.waitForURL('app://app/**')
    let requests = 0; const errors = []
    page.on('request', request => { if (/^https?:/.test(request.url())) requests++ })
    page.on('pageerror', error => errors.push(error.message))
    await page.waitForFunction(() => !!window.streamSyncer)
    const status = await page.evaluate(() => window.streamSyncer.invoke('getToolsStatus', undefined))
    if (!status.ok || status.value.tools.some(tool => tool.source !== 'bundled' || !tool.available || /失败|不可用/.test(tool.version)) || !status.value.provider.available || status.value.provider.source !== 'bundled' || status.value.fixturesAvailable) throw new Error('Packaged tools were not selected from bundled resources')
    const provider = await run(exe, [path.join(tools, 'provider', 'server', 'build', 'generate_once.js'), '--version'], childEnv)
    if (provider !== '2.0.2') throw new Error('Unexpected packaged provider version')
    // The application intentionally no longer rewrites Windows ACLs. Verify the actual
    // storage contract: a regular directory inside this disposable userData, not global cache.
    const cacheIsolated = await application.evaluate(({ app }, expectedProfile) => {
      const fs = process.getBuiltinModule('node:fs'), path = process.getBuiltinModule('node:path')
      const base = fs.realpathSync(app.getPath('userData'))
      if (base !== fs.realpathSync(expectedProfile)) throw new Error('Unexpected package verification profile')
      const cache = path.join(base, 'provider-cache'), info = fs.lstatSync(cache)
      if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(fs.realpathSync(cache)) !== base) throw new Error('Provider cache escapes the isolated profile')
      return true
    }, profile)
    await expect(page).toHaveTitle('Fy1Sync')
    const intake = page.getByRole('dialog', { name: '添加直播间', exact: true })
    await expect(intake).toBeVisible()
    await expect(page.getByRole('button', { name: '载入测试片源', exact: true })).toHaveCount(0)
    // Load a local video through the Studio intake route; file drag-and-drop is intentionally disabled in Studio.tsx.
    const media = path.join(root, 'public', 'test-sources', 'official.mp4')
    const mediaBytes = await readFile(media)
    const copiedMedia = path.join(profile, 'remux.mp4')
    await run(path.join(tools, 'ffmpeg', 'ffmpeg.exe'), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', media, '-t', '2', '-c', 'copy', copiedMedia], cleanEnv)
    const probe = JSON.parse(await run(path.join(tools, 'ffmpeg', 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', copiedMedia], cleanEnv))
    if (!probe.streams?.some(stream => stream.width === 1280 && stream.height === 720)) throw new Error('Packaged ffmpeg/ffprobe remux failed')
    const ffmpegChecks = await probePackagedFfmpeg({ ffmpeg: path.join(tools, 'ffmpeg', 'ffmpeg.exe'), directory: path.join(evidence, `ffmpeg-${label}-${randomUUID()}`), env: runtimeEnv })
    const localInput = '/test-sources/verify/official.mp4'
    await page.route(`app://app${localInput}`, async route => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '')
      const start = range ? Number(range[1]) : 0
      const end = range?.[2] ? Math.min(Number(range[2]), mediaBytes.length - 1) : mediaBytes.length - 1
      if (start > end || start >= mediaBytes.length) {
        await route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${mediaBytes.length}` } })
        return
      }
      await route.fulfill({
        status: range ? 206 : 200,
        contentType: 'video/mp4',
        headers: {
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${mediaBytes.length}` } : {}),
        },
        body: mediaBytes.subarray(start, end + 1),
      })
    })
    await intake.getByRole('radiogroup', { name: '添加到', exact: true }).getByRole('radio', { name: /^画面/ }).click()
    await intake.getByRole('textbox', { name: '直播间链接', exact: true }).fill(localInput)
    await intake.getByRole('button', { name: '添加', exact: true }).click()
    const video = page.locator('video.media-element[data-role=official]')
    await expect.poll(() => video.evaluate(v => v.readyState)).toBeGreaterThanOrEqual(2)
    if (await intake.count() > 0) {
      const startButton = intake.getByRole('button', { name: '开始观看', exact: true })
      if (await startButton.isVisible().catch(() => false)) await startButton.click()
    }
    await expect(intake).toHaveCount(0)
    await expect(page.locator('main.theater')).toBeVisible()
    await expect.poll(() => video.evaluate(v => v.paused)).toBe(false)
    const first = await video.evaluate(v => v.currentTime)
    await expect.poll(() => video.evaluate(v => v.currentTime), { timeout: 12_000 }).toBeGreaterThan(first + 2)
    const playback = await video.evaluate(v => ({ width: v.videoWidth, height: v.videoHeight, currentTime: v.currentTime, paused: v.paused }))
    await page.screenshot({ path: path.join(evidence, `${label}-playback.png`) })
    if (requests || errors.length) throw new Error('Packaged offline playback emitted external requests or page errors')
    result = { label, executable: exe, packageArtifacts: report.artifacts, nodeNetworks, mainNetwork, status: status.value, providerDependencies: { canvas: false, nativeFiles: 0 }, provider, providerCacheIsolated: cacheIsolated, remuxProbe: probe, ffmpegChecks, playback, externalRequests: requests, pageErrors: errors }
    results.push(result)
  } finally {
    if (application) {
      const lifecycle = await closeApplication(application)
      if (result) result.lifecycle = lifecycle
    }
    if (path.dirname(profile) !== evidence || !path.basename(profile).startsWith('profile-')) throw new Error('Unsafe packaged profile cleanup')
    await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    if (result) result.profileRemoved = true
  }
  await writeFile(path.join(evidence, `${label}-runtime.json`), JSON.stringify(result, null, 2) + '\n')
}
await writeFile(path.join(evidence, networkOnly ? 'packaged-network.json' : 'packaged-runtime.json'), JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
