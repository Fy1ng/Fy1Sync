import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Page } from '@playwright/test'
import type { ApplicationUpdateEntry, CoreUpdateEntry, OnlineUpdateSource, OnlineUpdateSourceId, SignedUpdateCatalog } from '../electron/onlineUpdateContracts'
import { packCoreContainer } from '../electron/coreUpdateContainer'
import appPackage from '../package.json' with { type: 'json' }
import { expect, launchApplication, test } from './electron'
import { fixturesReady, invoke, openSettings } from './helpers'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar') as { createPackage(src: string, dest: string): Promise<void> }

interface WireOnlineUpdateCatalog {
  kind: 'fy1sync-update-catalog'
  schemaVersion: 1
  revision: number
  frontend: Record<string, unknown> | null
  application: ApplicationUpdateEntry | null
}

const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')

function publisher() {
  const keys = generateKeyPairSync('ed25519')
  const source: OnlineUpdateSource = {
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    mirrors: [
      { id: 'github', manifestUrl: 'https://updates.example.org/manifest.json' },
      { id: 'gitcode', manifestUrl: 'https://gitcode.example.org/manifest.json' },
    ],
  }
  const envelope = (catalog: WireOnlineUpdateCatalog): SignedUpdateCatalog => {
    const payload = Buffer.from(JSON.stringify(catalog))
    return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
  }
  const installerBytes = Buffer.from('SYNTHETIC_NON_EXECUTABLE_INSTALLER_FIXTURE')
  const application = (
    version = '999.0.0',
    notes = 'Synthetic installer metadata only. This E2E must never execute an installer.',
  ): ApplicationUpdateEntry => ({
    version,
    platform: 'win32',
    arch: 'x64',
    sha256: digest(installerBytes),
    bytes: installerBytes.length,
    notes,
    downloads: {
      github: { url: 'https://updates.example.org/installer.exe', redirectOrigins: [] },
      gitcode: { url: 'https://gitcode.example.org/installer.exe', redirectOrigins: [] },
    },
  })
  const release = (revision: number, appEntry: ApplicationUpdateEntry | null = application(), legacyFrontend: Record<string, unknown> | null = null) => {
    const signed = envelope({
      kind: 'fy1sync-update-catalog',
      schemaVersion: 1,
      revision,
      frontend: legacyFrontend,
      application: appEntry,
    })
    const responses = (ids: OnlineUpdateSourceId[] = ['github', 'gitcode']): Record<string, string> => Object.fromEntries(
      source.mirrors.filter(mirror => ids.includes(mirror.id)).map(mirror => [mirror.manifestUrl, encode(signed)]),
    )
    return { signed, responses }
  }
  return { source, application, release, envelope }
}

async function dismissOnboarding(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: '跳过引导', exact: true })
  if (await skip.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await skip.click()
    await expect(skip).toBeHidden()
  }
}

async function state(page: Page) {
  const result = await invoke(page, 'getOnlineUpdateState', undefined)
  if (!result.ok) throw new Error(`Cannot read online update state: ${result.code}`)
  return result.value
}

test('application update check, mirror switching, bad signature/stale mirror retention, and legacy frontend cache cleanup', async ({}, testInfo) => {
  const published = publisher()
  const initial = published.release(2, published.application('999.0.0'), { revision: 9, opaque: true })
  const hashA = 'a'.repeat(64)
  let seededUserData = ''
  const running = await launchApplication('application online update and legacy cleanup', {
    onlineUpdates: { source: published.source, responses: initial.responses(['gitcode']) },
    seedUserData: async userDataDir => {
      seededUserData = userDataDir
      const legacyAssets = path.join(userDataDir, 'online-updates', 'frontend', 'releases', hashA, 'client', 'assets')
      const installersDir = path.join(userDataDir, 'online-updates', 'installers')
      await mkdir(legacyAssets, { recursive: true })
      await mkdir(installersDir, { recursive: true })
      await writeFile(path.join(userDataDir, 'online-updates', 'frontend', 'selection.json'), '{"schemaVersion":1}')
      await writeFile(path.join(userDataDir, 'online-updates', 'frontend', 'releases', hashA, 'proof.json'), '{}')
      await writeFile(path.join(userDataDir, 'online-updates', 'frontend', 'releases', hashA, 'client', 'index.html'), '<html/>')
      await writeFile(path.join(legacyAssets, 'app.js'), 'console.log("legacy")')
      await writeFile(path.join(installersDir, 'keep-note.txt'), 'untouched')
    },
  })
  try {
    await expect(running.page.locator('.studio')).toBeVisible()
    // Background cleanup removes legacy online-updates/frontend/ while keeping sibling online-updates entries intact.
    await expect.poll(async () => (await readdir(path.join(seededUserData, 'online-updates'))).includes('frontend'), { timeout: 10_000 }).toBe(false)
    expect(await readFile(path.join(seededUserData, 'online-updates', 'installers', 'keep-note.txt'), 'utf8')).toBe('untouched')

    await dismissOnboarding(running.page)
    const settings = await openSettings(running.page, '关于与维护')
    const source = settings.getByRole('combobox', { name: '更新来源' })
    await expect(source).toHaveValue('gitcode')
    await expect(settings.getByRole('button', { name: '回退界面' })).toHaveCount(0)
    expect(await state(running.page)).toMatchObject({ source: 'gitcode', checkedAt: null, currentAppVersion: appPackage.version })

    await settings.getByRole('button', { name: '检查更新', exact: true }).click()
    await expect(settings.getByText('在线更新不适用于当前应用')).toBeVisible()
    await expect(settings.getByRole('link', { name: '从发布页下载完整应用', exact: true })).toHaveAttribute('href', 'https://gitcode.com/Fy1ng/Fy1Sync/releases')
    await settings.screenshot({ path: testInfo.outputPath('application-update-about.png') })

    // Bad signature on GitHub and stale revision on GitCode both fail without losing verified state.
    const stale = published.envelope({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 1, frontend: null, application: null })
    const badSig = { ...initial.signed, signature: Buffer.alloc(64).toString('base64') }
    await running.setOnlineUpdateResponses({
      [published.source.mirrors[0]!.manifestUrl]: encode(badSig),
      [published.source.mirrors[1]!.manifestUrl]: encode(stale),
    })
    expect(await invoke(running.page, 'checkOnlineUpdate', undefined)).toMatchObject({ ok: true, value: { phase: 'error', source: 'gitcode', application: { version: '999.0.0' } } })
    await source.selectOption('github')
    await expect(source).toHaveValue('github')
    expect(await invoke(running.page, 'checkOnlineUpdate', undefined)).toMatchObject({ ok: true, value: { phase: 'error', source: 'github', application: { version: '999.0.0' } } })
  } finally {
    await running.close()
  }
})

test('update privileges stay in the main window and removed frontend IPC methods/kinds are rejected', async () => {
  test.skip(!fixturesReady(), 'Run npm run fixtures to prepare isolated PiP playback media')
  const published = publisher(), release = published.release(2)
  const running = await launchApplication('online update window authorization', { onlineUpdates: { source: published.source, responses: release.responses() } })
  try {
    const checked = await invoke(running.page, 'checkOnlineUpdate', undefined)
    expect(checked).toMatchObject({ ok: true, value: { application: { phase: 'incompatible', version: '999.0.0' } } })
    expect(await invoke(running.page, 'downloadOnlineUpdate', { kind: 'application' })).toMatchObject({ ok: true, value: { application: { phase: 'incompatible' } } })

    // Primary window rejects removed `frontend` channel kind and removed preload methods.
    const primaryRejected = await running.page.evaluate(async () => {
      const api = window.streamSyncer! as unknown as { invoke(method: string, args: unknown): Promise<unknown> }
      return {
        downloadFrontend: await api.invoke('downloadOnlineUpdate', { kind: 'frontend' }),
        applyFrontend: await api.invoke('applyOnlineUpdate', { kind: 'frontend' }),
        rollback: await api.invoke('rollbackFrontendUpdate', undefined),
        ready: await api.invoke('reportFrontendReady', { bridgeVersion: 4 }),
      }
    })
    expect(primaryRejected.downloadFrontend).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(primaryRejected.applyFrontend).toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(primaryRejected.rollback).toMatchObject({ ok: false, code: 'unknown-method' })
    expect(primaryRejected.ready).toMatchObject({ ok: false, code: 'unknown-method' })

    // Secondary PiP window is denied all online update methods even with valid `application` arguments.
    expect(await invoke(running.page, 'resolve', { input: '/test-sources/official.mp4', role: 'official' })).toMatchObject({ ok: true, value: { ok: true } })
    const created = running.application.waitForEvent('window')
    expect(await invoke(running.page, 'openEnhancedPip', { id: 'official' })).toMatchObject({ ok: true })
    const pip = await created
    await pip.waitForURL('app://app/pip')
    const results = await pip.evaluate(async () => {
      const api = window.streamSyncer!
      return Promise.all([
        api.invoke('getOnlineUpdateState', undefined),
        api.invoke('setOnlineUpdateSource', { source: 'github' }),
        api.invoke('checkOnlineUpdate', undefined),
        api.invoke('downloadOnlineUpdate', { kind: 'application' }),
        api.invoke('cancelOnlineUpdate', undefined),
        api.invoke('applyOnlineUpdate', { kind: 'application' }),
      ])
    })
    expect(results).toHaveLength(6)
    for (const result of results) expect(result).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await state(running.page)).toMatchObject({ source: 'gitcode', application: { phase: 'incompatible', version: '999.0.0' } })
    expect(await invoke(running.page, 'closeEnhancedPip', undefined)).toMatchObject({ ok: true })
  } finally {
    await running.close()
  }
})

test('启动健康计时自动调度检查并弹出新版本提示, 稍后不会打开发布页', async () => {
  const published = publisher(), release = published.release(2)
  const running = await launchApplication('startup application update prompt', {
    onlineUpdates: { source: published.source, responses: release.responses(), autoCheck: true },
  })
  try {
    const check = () => running.application.evaluate(() => {
      const fixture = globalThis as typeof globalThis & { __streamSyncerTest: { checkStartupUpdate(): Promise<void> } }
      return fixture.__streamSyncerTest.checkStartupUpdate()
    })
    await running.application.evaluate(({ shell }) => {
      const urls: string[] = []
      Object.assign(globalThis, { previewReleaseUrls: urls })
      shell.openExternal = async url => { urls.push(url) }
    })
    const releaseUrls = () => running.application.evaluate(() => (globalThis as typeof globalThis & { previewReleaseUrls: string[] }).previewReleaseUrls)
    const prompt = running.page.getByRole('dialog', { name: '发现新版本' })

    // Verify automatic scheduling via healthyBootTimer without calling __streamSyncerTest.checkStartupUpdate().
    await expect(prompt).toBeVisible({ timeout: 10_000 })
    await expect(prompt.getByText('999.0.0', { exact: true })).toBeVisible()
    await expect(prompt.getByText(appPackage.version, { exact: true })).toBeVisible()
    await expect(prompt.getByRole('region', { name: '主要更新内容' })).toContainText('Synthetic installer metadata only.')
    expect(await prompt.evaluate(node => node.matches(':modal'))).toBe(true)
    expect(running.application.windows()).toHaveLength(1)
    await prompt.getByRole('button', { name: '稍后' }).click()
    await expect(prompt).toHaveCount(0)

    await check()
    await expect(prompt).toBeVisible()
    await running.page.keyboard.press('Escape')
    await expect(prompt).toHaveCount(0)
    expect(await releaseUrls()).toEqual([])

    await check()
    await prompt.getByRole('link', { name: '打开发布页' }).click()
    await expect.poll(releaseUrls).toEqual(['https://gitcode.com/Fy1ng/Fy1Sync/releases'])
    await expect(prompt).toHaveCount(0)

    const manifest = published.source.mirrors[1]!.manifestUrl
    await running.setOnlineUpdateResponses({ [manifest]: encode({ ...release.signed, signature: Buffer.alloc(64).toString('base64') }) })
    await check()
    await expect(prompt).toHaveCount(0)
    await running.setOnlineUpdateResponses({ [manifest]: encode(published.envelope({
      kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 3, frontend: null, application: null,
    })) })
    await check()
    await expect(prompt).toHaveCount(0)
  } finally {
    await running.close()
  }
})

test('运行中定时检查发现新版自动覆盖弹窗并展示主要更新内容, 同版本关闭后不重复打扰且更高版本会再次弹出', async ({}, testInfo) => {
  const published = publisher()
  const currentRelease = published.release(2, published.application(appPackage.version, '## 更新内容\n\n- 当前已是最新版'))
  const running = await launchApplication('periodic application update prompt', {
    onlineUpdates: {
      source: published.source,
      responses: currentRelease.responses(),
      autoCheck: true,
      checkIntervalMs: 400,
    },
  })
  try {
    await expect(running.page.locator('.studio')).toBeVisible()
    await dismissOnboarding(running.page)
    const prompt = running.page.getByRole('dialog', { name: '发现新版本' })

    // Wait for startup healthy check to complete against the current version: no prompt should appear.
    await expect.poll(async () => (await state(running.page)).checkedAt, { timeout: 10_000 }).not.toBeNull()
    await expect(prompt).toHaveCount(0)

    // Publish a newer version while the application remains running.
    const nextNotes = [
      '# Fy1Sync 999.0.0',
      '',
      '## 更新内容',
      '',
      '- 更新推送与界面体验升级:',
      '  - 支持运行期间每 **30 分钟** 定时检查更新, 发现新版自动弹窗提示.',
      '  - 更新提示框内直接展示主要更新内容并支持 `Escape` 快捷键关闭.',
      '- 优化播放稳定性与同步收敛精度.',
      '',
      '## 更新方式',
      '',
      'Windows x64 安装版可在启动提示中查看新版.',
    ].join('\n')
    const firstUpdate = published.release(3, published.application('999.0.0', nextNotes))
    await running.setOnlineUpdateResponses(firstUpdate.responses())

    // Periodic timer discovers 999.0.0 without restart or manual check.
    await expect(prompt).toBeVisible({ timeout: 10_000 })
    expect(await prompt.evaluate(node => node.matches(':modal'))).toBe(true)
    await expect(prompt.getByText('999.0.0', { exact: true })).toBeVisible()
    const notesRegion = prompt.getByRole('region', { name: '主要更新内容' })
    await expect(notesRegion).toBeVisible()
    await expect(notesRegion).toContainText('更新推送与界面体验升级:')
    await expect(notesRegion).toContainText('30 分钟')
    await expect(notesRegion).toContainText('优化播放稳定性与同步收敛精度.')
    await expect(notesRegion).not.toContainText('Windows x64 安装版可在启动提示中查看新版.')
    await running.page.screenshot({ path: testInfo.outputPath('periodic-update-prompt.png') })

    // Dismissing 999.0.0 suppresses repeated prompts on subsequent periodic checks for the same version.
    const checkedBeforeDismiss = (await state(running.page)).checkedAt!
    await prompt.getByRole('button', { name: '稍后' }).click()
    await expect(prompt).toHaveCount(0)
    await expect.poll(async () => (await state(running.page)).checkedAt ?? 0, { timeout: 10_000 }).toBeGreaterThan(checkedBeforeDismiss)
    await expect(prompt).toHaveCount(0)

    // Publishing an even newer version triggers the modal again on the next periodic tick.
    const secondUpdate = published.release(4, published.application('999.1.0', '## 更新内容\n\n- 紧急修复高码率直播断流问题.'))
    await running.setOnlineUpdateResponses(secondUpdate.responses())
    await expect(prompt).toBeVisible({ timeout: 10_000 })
    await expect(prompt.getByText('999.1.0', { exact: true })).toBeVisible()
    await expect(prompt.getByRole('region', { name: '主要更新内容' })).toContainText('紧急修复高码率直播断流问题.')
  } finally {
    await running.close()
  }
})

test('更新弹窗支持应用内直接下载增量核心包, 以及增量包缺失时自动回退为完整安装包', async ({}, testInfo) => {
  const workDir = await mkdtemp(path.join(await realpath(tmpdir()), 'fy1sync-e2e-core-'))
  const installDir = path.join(workDir, 'install')
  const stageDir = path.join(workDir, 'stage')
  await mkdir(path.join(installDir, 'resources', 'core', 'a'), { recursive: true })
  await mkdir(stageDir, { recursive: true })
  await writeFile(path.join(installDir, 'Fy1Sync.exe'), 'MZ-app')
  await writeFile(path.join(installDir, 'Uninstall Fy1Sync.exe'), 'MZ-uninst')

  const makeCoreAsar = async (ver: string) => {
    const dir = path.join(stageDir, `asar-${ver}`)
    await mkdir(path.join(dir, 'electron'), { recursive: true })
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'fy1sync', version: ver, main: 'electron/main.cjs' }))
    await writeFile(path.join(dir, 'electron', 'main.cjs'), `module.exports = { version: ${JSON.stringify(ver)} }\n`)
    const out = path.join(stageDir, `app-${ver}.asar`)
    await createPackage(dir, out)
    return readFile(out)
  }

  const baseAsar = await makeCoreAsar(appPackage.version)
  const baseRuntime = Buffer.from('// base runtime\n')
  await writeFile(path.join(installDir, 'resources', 'core', 'a', 'app.asar'), baseAsar)
  await writeFile(path.join(installDir, 'resources', 'core', 'a', 'network-runtime.cjs'), baseRuntime)
  await writeFile(path.join(installDir, 'resources', 'core', 'state.json'), JSON.stringify({
    schemaVersion: 1,
    phase: 'committed',
    activeSlot: 'a',
    version: appPackage.version,
    asarSha256: digest(baseAsar),
    asarBytes: baseAsar.length,
    networkRuntimeSha256: digest(baseRuntime),
    networkRuntimeBytes: baseRuntime.length,
  }))

  const nextAsar = await makeCoreAsar('999.2.0')
  const nextRuntime = Buffer.from('// next runtime 999.2.0\n')
  const packedCore = packCoreContainer({ asarBytes: nextAsar, networkRuntimeBytes: nextRuntime })
  const fullInstaller = Buffer.alloc(65_536, 0x4d)
  const runtimeFingerprint = 'e'.repeat(64)

  const keys = generateKeyPairSync('ed25519')
  const source: OnlineUpdateSource = {
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    mirrors: [
      { id: 'github', manifestUrl: 'https://updates.example.org/manifest.txt' },
      { id: 'gitcode', manifestUrl: 'https://gitcode.example.org/manifest.txt' },
    ],
  }
  const signV2 = (catalog: Record<string, unknown>): SignedUpdateCatalog => {
    const payload = Buffer.from(JSON.stringify(catalog))
    return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
  }
  const appEntry: ApplicationUpdateEntry = {
    version: '999.2.0',
    platform: 'win32',
    arch: 'x64',
    sha256: digest(fullInstaller),
    bytes: fullInstaller.length,
    notes: '## 更新内容\n\n- 支持应用内直接增量更新（约 9.5 MB）\n- 失败自动回退为完整安装包并保留原版本',
    downloads: {
      github: { url: 'https://updates.example.org/setup.exe', redirectOrigins: [] },
      gitcode: { url: 'https://gitcode.example.org/setup.exe', redirectOrigins: [] },
    },
  }
  const coreEntry: CoreUpdateEntry = {
    version: '999.2.0',
    platform: 'win32',
    arch: 'x64',
    runtimeFingerprint,
    sha256: packedCore.sha256,
    bytes: packedCore.bytes,
    asar: packedCore.asar,
    networkRuntime: packedCore.networkRuntime,
    downloads: {
      github: { url: 'https://updates.example.org/core.bin', redirectOrigins: [] },
      gitcode: { url: 'https://gitcode.example.org/core.bin', redirectOrigins: [] },
    },
  }
  const v2Signed = signV2({
    kind: 'fy1sync-update-catalog',
    schemaVersion: 2,
    revision: 2,
    application: appEntry,
    core: coreEntry,
  })
  const baseResponses: Record<string, string> = {
    'https://updates.example.org/manifest-v2.txt': encode(v2Signed),
    'https://gitcode.example.org/manifest-v2.txt': encode(v2Signed),
    'https://updates.example.org/core.bin': packedCore.container.toString('base64'),
    'https://gitcode.example.org/core.bin': packedCore.container.toString('base64'),
    'https://updates.example.org/setup.exe': fullInstaller.toString('base64'),
    'https://gitcode.example.org/setup.exe': fullInstaller.toString('base64'),
  }

  // 1. Happy path: in-modal incremental core download -> ready "重启并更新"
  const runningCore = await launchApplication('in-modal incremental core download', {
    onlineUpdates: {
      source,
      responses: baseResponses,
      autoCheck: true,
      installSupported: true,
      coreSupported: true,
      installDir,
      currentRuntimeFingerprint: runtimeFingerprint,
      activeCoreSlot: 'a',
      requireNsisRegistry: false,
    },
  })
  try {
    await expect(runningCore.page.locator('.studio')).toBeVisible()
    await dismissOnboarding(runningCore.page)
    const prompt = runningCore.page.getByRole('dialog', { name: '发现新版本' })
    await expect(prompt).toBeVisible({ timeout: 10_000 })
    await expect(prompt.getByText('增量更新', { exact: true })).toBeVisible()
    const downloadBtn = prompt.getByRole('button', { name: /^立即更新/ })
    await expect(downloadBtn).toBeVisible()
    await runningCore.page.screenshot({ path: testInfo.outputPath('modal-incremental-available.png') })

    await downloadBtn.click()
    await expect.poll(async () => {
      const current = await state(runningCore.page)
      return current.phase === 'error' || current.application.phase === 'ready'
    }, { timeout: 10_000 }).toBe(true)
    const afterDownload = await state(runningCore.page)
    if (afterDownload.phase === 'error') throw new Error(`Core download failed: ${JSON.stringify(afterDownload.errorDetail)}`)
    expect(afterDownload).toMatchObject({
      phase: 'idle',
      application: { phase: 'ready', mode: 'core', version: '999.2.0' },
    })
    await expect(prompt.getByRole('button', { name: '重启并更新', exact: true })).toBeVisible({ timeout: 5_000 })
    await runningCore.page.screenshot({ path: testInfo.outputPath('modal-incremental-ready.png') })
  } finally {
    await runningCore.close()
  }

  // 2. Fallback path: core.bin returns 404 -> seamlessly falls back in-modal to full NSIS installer
  const runningFallback = await launchApplication('in-modal core to full auto-fallback', {
    onlineUpdates: {
      source,
      responses: baseResponses,
      statuses: { 'https://gitcode.example.org/core.bin': 404 },
      autoCheck: true,
      installSupported: true,
      coreSupported: true,
      installDir,
      currentRuntimeFingerprint: runtimeFingerprint,
      activeCoreSlot: 'a',
      requireNsisRegistry: false,
    },
  })
  try {
    await expect(runningFallback.page.locator('.studio')).toBeVisible()
    await dismissOnboarding(runningFallback.page)
    const prompt = runningFallback.page.getByRole('dialog', { name: '发现新版本' })
    await expect(prompt).toBeVisible({ timeout: 10_000 })
    await prompt.getByRole('button', { name: /^立即更新/ }).click()
    await expect(prompt.getByRole('button', { name: '退出并安装', exact: true })).toBeVisible({ timeout: 10_000 })
    await expect(prompt.getByText('完整安装包', { exact: true })).toBeVisible()
    await expect(prompt.getByText(/已自动切换为完整安装包/)).toBeVisible()
    await runningFallback.page.screenshot({ path: testInfo.outputPath('modal-fallback-ready.png') })
    expect(await state(runningFallback.page)).toMatchObject({
      phase: 'idle',
      application: { phase: 'ready', mode: 'full', version: '999.2.0' },
    })
  } finally {
    await runningFallback.close()
    await rm(workDir, { recursive: true, force: true })
  }
})
