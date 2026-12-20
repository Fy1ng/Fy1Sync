import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron, expect, test as baseTest, type ElectronApplication, type Page } from '@playwright/test'
import type { OnlineUpdateSource } from '../electron/onlineUpdateContracts'
import { assertStrictOfflineLaunch } from './offlineGuard'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const testDataRoot = process.env.STREAM_SYNC_E2E_DATA_ROOT || path.join(projectRoot, 'e2e', '.data')

export const APP_ORIGIN = 'app://app'
export const visibleE2eWindows = process.env.STREAM_SYNC_E2E_VISIBLE === '1'

export interface RunningApplication {
  application: ElectronApplication
  page: Page
  restart(nextExtraArgs?: string[]): Promise<void>
  close(): Promise<void>
  setOnlineUpdateResponses(responses: Record<string, string>, fail?: boolean, statuses?: Record<string, number>): Promise<void>
}

/** Launch the built application with a disposable profile and data directory. */
export async function launchApplication(label: string, options: { softwareVideo?: boolean; liveNetwork?: boolean
  strictOffline?: boolean
  windowMode?: 'single' | 'split'
  extraEnv?: Record<string, string>
  extraArgs?: string[]
  onlineUpdates?: {
    source: OnlineUpdateSource
    responses: Record<string, string>
    statuses?: Record<string, number>
    autoCheck?: boolean
    checkIntervalMs?: number
    installSupported?: boolean
    coreSupported?: boolean
    installDir?: string
    currentRuntimeFingerprint?: string | null
    activeCoreSlot?: 'a' | 'b' | null
    requireNsisRegistry?: boolean
  }
  seedUserData?: (userDataDir: string) => Promise<void> | void
} = {}): Promise<RunningApplication> {
  const dataDir = path.join(testDataRoot, randomUUID().slice(0, 12))
  const strict = options.strictOffline === true
    ? assertStrictOfflineLaunch({
      projectRoot,
      dataRoot: testDataRoot,
      dataDir,
      env: process.env,
      extraEnv: options.extraEnv,
      liveNetwork: options.liveNetwork,
    })
    : null
  await mkdir(dataDir, { recursive: true })
  const temporaryDir = path.join(dataDir, 'temp')
  await mkdir(temporaryDir)
  const env: Record<string, string> = strict ? { ...strict.sanitizedEnv } : {}
  if (!strict) {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value
    }
  }
  Object.assign(env, {
    ...(strict ? {} : (options.extraEnv ?? {})),
    STREAM_SYNC_E2E: '1',
    STREAM_SYNC_E2E_VISIBLE: visibleE2eWindows ? '1' : '0',
    STREAM_SYNC_USER_DATA_DIR: path.join(dataDir, 'userData'),
    STREAM_SYNC_DATA_DIR: path.join(dataDir, 'data'),
    ...(options.windowMode ? { STREAM_SYNC_WINDOW_MODE: options.windowMode } : {}),
    STREAM_SYNC_OFFLINE_E2E: strict
      ? '1'
      : (options.liveNetwork || process.env.STREAM_SYNC_LIVE_TESTS === '1' || process.env.STREAM_SYNC_YOUTUBE_ADAPTIVE === '1' ? '0' : '1'),
    TEMP: temporaryDir, TMP: temporaryDir, TMPDIR: temporaryDir,
  })
  const setOnlineUpdateResponses = async (responses: Record<string, string>, fail = false, statuses?: Record<string, number>) => {
    if (!options.onlineUpdates || env.STREAM_SYNC_OFFLINE_E2E !== '1') throw new Error('Online update fixture requires an offline test profile')
    const content = JSON.stringify({
      source: options.onlineUpdates.source,
      responses,
      fail,
      ...(statuses ?? options.onlineUpdates.statuses ? { statuses: statuses ?? options.onlineUpdates.statuses } : {}),
      ...(options.onlineUpdates.autoCheck ? { autoCheck: true } : {}),
      ...(options.onlineUpdates.checkIntervalMs !== undefined ? { checkIntervalMs: options.onlineUpdates.checkIntervalMs } : {}),
      ...(options.onlineUpdates.installSupported !== undefined ? { installSupported: options.onlineUpdates.installSupported } : {}),
      ...(options.onlineUpdates.coreSupported !== undefined ? { coreSupported: options.onlineUpdates.coreSupported } : {}),
      ...(options.onlineUpdates.installDir !== undefined ? { installDir: options.onlineUpdates.installDir } : {}),
      ...(options.onlineUpdates.currentRuntimeFingerprint !== undefined ? { currentRuntimeFingerprint: options.onlineUpdates.currentRuntimeFingerprint } : {}),
      ...(options.onlineUpdates.activeCoreSlot !== undefined ? { activeCoreSlot: options.onlineUpdates.activeCoreSlot } : {}),
      ...(options.onlineUpdates.requireNsisRegistry !== undefined ? { requireNsisRegistry: options.onlineUpdates.requireNsisRegistry } : {}),
    })
    if (Buffer.byteLength(content) > 96 * 1_048_576) throw new Error('Online update fixture exceeds the offline transport limit')
    await mkdir(env.STREAM_SYNC_DATA_DIR!, { recursive: true })
    const fixture = path.join(env.STREAM_SYNC_DATA_DIR!, 'online-update-fixture.json')
    const temporary = fixture + '.tmp'
    await writeFile(temporary, content)
    await rename(temporary, fixture)
  }
  if (options.onlineUpdates) await setOnlineUpdateResponses(options.onlineUpdates.responses)
  if (options.seedUserData) {
    await mkdir(env.STREAM_SYNC_USER_DATA_DIR!, { recursive: true })
    await options.seedUserData(env.STREAM_SYNC_USER_DATA_DIR!)
  }

  let application: ElectronApplication | undefined
  let page: Page
  let extraArgs = options.extraArgs ?? []
  const launch = async () => {
    const useExecutable = !strict && Boolean(process.env.STREAM_SYNC_E2E_EXECUTABLE)
    const entryArg = strict
      ? strict.mainEntry
      : path.join(process.env.STREAM_SYNC_E2E_APP_DIR || path.join(projectRoot, 'dist'), 'electron', 'main.cjs')
    application = await _electron.launch({
      ...(useExecutable ? { executablePath: process.env.STREAM_SYNC_E2E_EXECUTABLE } : {}),
      args: [...(useExecutable ? [] : [entryArg]), ...extraArgs, '--autoplay-policy=no-user-gesture-required', '--mute-audio',
        ...((options.softwareVideo ?? process.env.STREAM_SYNC_E2E_SOFTWARE_VIDEO === '1') ? ['--disable-accelerated-video-decode'] : [])],
      cwd: projectRoot,
      env,
      timeout: 30_000,
    })
    page = await application.firstWindow({ timeout: 30_000 })
    await page.waitForURL(APP_ORIGIN + '/**', { timeout: 30_000 })
    await page.waitForFunction(() => typeof window.streamSyncer?.invoke === 'function')
    if (env.STREAM_SYNC_OFFLINE_E2E === '1') await application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest?: { setDouyuRoomFixture(mapping: Record<string, string>): void } }
      main.__streamSyncerTest!.setDouyuRoomFixture({ '288016': '288016' })
    })
  }
  const cleanup = async () => {
    // Only this invocation's UUID directory under the known fixture root is disposable.
    if (path.dirname(path.resolve(dataDir)) !== path.resolve(testDataRoot)) throw new Error('Invalid E2E profile cleanup path')
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  }
  try {
    await launch()
    return {
      get application() { return application! },
      get page() { return page },
      setOnlineUpdateResponses,
      async restart(nextExtraArgs?: string[]) {
        if (nextExtraArgs !== undefined) extraArgs = nextExtraArgs
        await application!.close()
        await launch()
      },
      async close() {
        try {
          await application?.close()
        } finally {
          await cleanup()
        }
      },
    }
  } catch (error) {
    await application?.close().catch(() => undefined)
    await cleanup()
    throw new Error(`Electron E2E 启动失败 (${label}). 请先 npm run build, 并在可启动 Chromium restricted token 的沙箱外终端运行 npx playwright test. ` + String(error))
  }
}

/** Every scenario owns a real app; no browser fixture or renderer bridge mock is used. */
export const test = baseTest.extend<{ electronApp: ElectronApplication }>({
  electronApp: async ({}, use, testInfo) => {
    const running = await launchApplication(testInfo.title)
    try {
      await use(running.application)
    } finally {
      await running.close()
    }
  },
  page: async ({ electronApp }, use) => {
    await use(await electronApp.firstWindow())
  },
})

export { expect }
