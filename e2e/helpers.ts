/** Shared fixture media helpers; playback and all app IPC remain real. */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type ElectronApplication, type Locator, type Page } from '@playwright/test'
import type { DesktopMethod, DesktopMethods } from '../electron/contracts'
import type { ApiResult } from '../src/app/apiClient'
import { danmakuRoom, type ChatMessage } from '../server/danmaku/types'
import type { DouyuTaskKind } from '../server/douyu/types'
import { APP_ORIGIN, expect } from './electron'

/** Use the actual preload bridge, retaining the transport result wrapper. */
export async function invoke<K extends DesktopMethod>(
  page: Page,
  method: K,
  args: DesktopMethods[K]['args'],
): Promise<ApiResult<DesktopMethods[K]['result']>> {
  return page.evaluate(({ method, args }) => {
    if (!window.streamSyncer) throw new Error('Electron preload bridge is missing')
    return window.streamSyncer.invoke(method, args)
  }, { method, args })
}

/** Ground truth from `scripts/generate-test-sources.mjs`: commentary trails official by 5 s. */
export const FIXTURE_DELAY_SECONDS = 5

/** v0.4 sync gates. Detection is the estimate, divergence is what verification measured. */
export const MAX_DETECTION_ERROR_SECONDS = 0.25
export const MAX_DIVERGENCE_SECONDS = 0.35

export const FIXTURES = {
  official: '/test-sources/official.mp4',
  commentary: '/test-sources/commentary.mp4',
  commentaryHls: '/test-sources/commentary-hls/index.m3u8',
} as const

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const fixtureDir = path.join(projectRoot, 'public', 'test-sources')

function builtFixtureDir(): string | null {
  if (process.env.STREAM_SYNC_E2E_EXECUTABLE) return null
  const appDir = process.env.STREAM_SYNC_E2E_APP_DIR || path.join(projectRoot, 'dist')
  return path.join(appDir, 'client', 'test-sources')
}

function hasFixtureFiles(names: readonly string[]): boolean {
  const dirs = [fixtureDir, builtFixtureDir()].filter((dir): dir is string => Boolean(dir))
  return dirs.every((dir) => names.every((name) => existsSync(path.join(dir, name))))
}

/** True when `npm run fixtures` has been generated and mirrored into the built client assets. */
export function fixturesReady(): boolean {
  return hasFixtureFiles(['official.mp4', 'commentary.mp4'])
}

export function hlsFixtureReady(): boolean {
  return hasFixtureFiles(['commentary-hls/index.m3u8'])
}

/**
 * Fail a spec on the first uncaught page error.
 *
 * Without this a React render crash shows up as a confusing timeout on some later
 * selector, several steps away from the actual break.
 */
export function failOnPageError(page: Page): void {
  page.on('pageerror', (error) => {
    throw new Error(`页面抛出异常：${error.message}`)
  })
}

/** Open the player and wait for the shell, dismissing the cold-start source dialog. */
export async function openPlayer(page: Page): Promise<void> {
  failOnPageError(page)
  await page.goto(APP_ORIGIN + '/')
  await expect(page.locator('.studio')).toBeVisible()
  await expect(sourceDialog(page)).toBeVisible()
  await closeSourceDialog(page)
}

export function sourceDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: '添加直播间' })
}

export async function openSourceDialog(page: Page): Promise<Locator> {
  const dialog = sourceDialog(page)
  if (!(await dialog.isVisible())) {
    // In the player 添加直播间 comes back only from its own button, shown while both sides are empty.
    await page.getByRole('button', { name: '添加直播间', exact: true }).click()
  }
  await expect(dialog).toBeVisible()
  return dialog
}

export async function dismissOnboardingIfVisible(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: '跳过引导', exact: true })
  if (await skip.isVisible().catch(() => false)) {
    await skip.click()
    await expect(skip).toBeHidden()
  }
}

export async function closeSourceDialog(page: Page): Promise<void> {
  const dialog = sourceDialog(page)
  // The cold-start dialog opens from an effect, so it may not be up on the first paint.
  if (await dialog.isVisible().catch(() => false)) {
    await dismissOnboardingIfVisible(page)
    const dismiss = dialog.getByRole('button', { name: /^(跳过|开始观看)$/ })
    if (await dismiss.isVisible()) await dismiss.click({ timeout: 2_000 }).catch(async error => {
      // Onboarding can mount asynchronously after the first paint and cover the skip button.
      if (await page.getByRole('button', { name: '跳过引导', exact: true }).isVisible().catch(() => false)) {
        await dismissOnboardingIfVisible(page)
        if (await dismiss.isVisible()) await dismiss.click({ timeout: 2_000 })
        return
      }
      // The first presented frame can dismiss intake while the click is being dispatched.
      if (await dialog.isVisible()) throw error
    })
    await expect(dialog).toBeHidden()
  }
}

/** A loaded source is edited from its top-bar popover. */
export function rolePanel(dialog: Locator, role: 'official' | 'commentary'): Locator {
  return dialog.page().getByRole('dialog', { name: role === 'official' ? '画面片源' : '解说片源', exact: true })
}

/** Open a native popover from its trigger. */
async function openPopoverTrigger(trigger: Locator): Promise<void> {
  await trigger.click()
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
}

export async function openSourcePanel(page: Page, role: 'official' | 'commentary'): Promise<Locator> {
  await closeSourceDialog(page)
  const panel = rolePanel(sourceDialog(page), role)
  if (!(await panel.isVisible())) {
    await revealOverlay(page)
    await openPopoverTrigger(page.locator(`.chip[data-role="${role}"]`))
  }
  await expect(panel).toBeVisible()
  return panel
}

/** Add a source through intake while it is up, otherwise in that side's popover. */
export async function loadSource(
  page: Page,
  role: 'official' | 'commentary',
  url: string,
  timeout = 45_000,
): Promise<void> {
  const chip = page.locator(`.chip[data-role="${role}"]`)
  if (await sourceDialog(page).isVisible()) {
    await dismissOnboardingIfVisible(page)
    const dialog = sourceDialog(page)
    await dialog.getByRole('radiogroup', { name: '添加到' }).getByRole('radio', { name: new RegExp(`^${role === 'official' ? '画面' : '解说'}`) }).click()
    await dismissOnboardingIfVisible(page)
    await dialog.getByRole('textbox', { name: '直播间链接' }).fill(url)
    const platform = dialog.getByRole('radiogroup', { name: '选择房间号所属平台' })
    if (await platform.isVisible()) await platform.getByRole('radio', { name: '斗鱼', exact: true }).click()
    await dialog.getByRole('textbox', { name: '直播间链接' }).press('Enter')
  } else {
    const panel = rolePanel(sourceDialog(page), role)
    if (!(await panel.isVisible())) {
      await revealOverlay(page)
      await openPopoverTrigger(chip)
    }
    await expect(panel).toBeVisible()
    await panel.getByRole('textbox', { name: role === 'official' ? '画面链接' : '解说链接' }).fill(url)
    await panel.getByRole('button', { name: '载入', exact: true }).click()
    await expect(panel).toBeHidden({ timeout })
  }
  await expect(chip).not.toHaveAttribute('data-status', /^(empty|loading)$/, { timeout })
  await closeSourceDialog(page)
  if (role === 'commentary' && process.env.STREAM_SYNC_S2_RECOGNITION) {
    await openCameraFraming(page)
    await page.getByRole('dialog', { name: '摄像头小窗', exact: true }).getByRole('button', { name: '保存', exact: true }).click()
    if (process.env.STREAM_SYNC_S2_RECOGNITION === 'quality') {
      await revealOverlay(page)
      await openPopoverTrigger(page.locator('.dock').getByRole('button', { name: '主播摄像头', exact: true }))
      await setCheckedByLabel(page.getByRole('radiogroup', { name: '摄像头超分' }).getByRole('radio', { name: '画质', exact: true }))
      await page.keyboard.press('Escape')
      await expect(page.locator('.camera-overlay')).toHaveAttribute('data-upscale-tier', 'quality')
    }
    await expect(page.locator('.camera-overlay')).toHaveAttribute('data-upscale-mode', 'webgpu')
  }
}

/** 设置 opens from its gear: in the top bar while the chat is closed, in the chat header otherwise. */
export async function openSettingsSection(page: Page, section: '通用' | '账号' | '斗鱼' | '插件' | '弹幕记录' | '房间数据' | '画面匹配'): Promise<Locator> {
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  if (!(await settings.isVisible())) {
    await closeSourceDialog(page)
    await revealOverlay(page)
    await page.getByRole('button', { name: '设置', exact: true }).first().click()
  }
  await expect(settings).toBeVisible()
  await settings.getByRole('tablist', { name: '设置分区' }).getByRole('tab', { name: section === '斗鱼' ? '账号' : section, exact: true }).click()
  if (section === '斗鱼') await settings.getByRole('tablist', { name: '账号平台', exact: true }).getByRole('tab', { name: '斗鱼', exact: true }).click()
  return settings
}

/** Platform accounts use 账号; the remaining preference pages use 通用. */
export async function openSettings(page: Page, pageName = 'YouTube'): Promise<Locator> {
  const platform = ['斗鱼', '哔哩哔哩', '虎牙', '抖音', 'YouTube'].includes(pageName)
  const settings = await openSettingsSection(page, platform ? '账号' : '通用')
  await settings.getByRole('tablist', { name: platform ? '账号平台' : '通用', exact: true }).getByRole('tab', { name: pageName, exact: true }).click()
  return settings
}

/** Douyu sits directly as a flat platform tab under 账号. */
export async function openDouyuDesk(page: Page): Promise<Locator> {
  return openSettingsSection(page, '斗鱼')
}

export async function openDouyuTab(page: Page, tab: string): Promise<Locator> {
  const desk = await openDouyuDesk(page)
  if (tab === '账号') return desk
  throw new Error(`Unexpected Douyu account sub-tab "${tab}" — core 账号 -> 斗鱼 is now flat without nested sub-tabs`)
}

export function builtPilotPluginPaths(): { dir: string; archive: string } {
  const base = path.join(projectRoot, 'dist', 'plugins')
  return {
    dir: path.join(base, 'douyu-ex-pilot'),
    archive: path.join(base, 'douyu-ex-pilot.fy'),
  }
}

export function pilotPluginBuilt(): boolean {
  const { dir, archive } = builtPilotPluginPaths()
  return existsSync(path.join(dir, 'plugin.json')) && existsSync(archive)
}

/**
 * Installs or loads the built standalone DouyuEx pilot plugin through the real
 * `设置 → 插件` UI (stubbing only the native OS file/folder picker dialog).
 */
export async function openDouyuExTab(
  page: Page,
  subTab: '房间与扩展' | '批量任务' | '粉丝牌' | '背包' | '关于与致谢',
): Promise<Locator> {
  const settings = await openSettingsSection(page, '插件')
  await settings.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: 'DouyuEx', exact: true }).click()
  await settings.getByRole('tablist', { name: 'DouyuEx 功能页' }).getByRole('tab', { name: new RegExp('^' + subTab) }).click()
  return settings
}

export async function installPilotPluginInUi(
  page: Page,
  application: ElectronApplication,
  mode: 'package' | 'dev' = 'package',
): Promise<Locator> {
  const { dir, archive } = builtPilotPluginPaths()
  const settings = await openSettingsSection(page, '插件')
  await settings.getByRole('tablist', { name: '插件' }).getByRole('tab', { name: '插件管理', exact: true }).click()
  if (mode === 'package') {
    await application.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] })
    }, archive)
    await settings.getByRole('button', { name: '导入插件包 (.fy)', exact: true }).click()
  } else {
    // Dev directory button is intentionally hidden from end-user UI; mount dev fixture via retained IPC.
    await expect(settings.getByRole('button', { name: '加载本地开发目录', exact: true })).toHaveCount(0)
    const result = await invoke(page, 'loadDevPluginDirectory', { dirPath: dir })
    expect(result.ok).toBe(true)
  }
  const douyuExCard = settings.locator('.plugin-card').filter({ hasText: 'DouyuEx' })
  await expect(douyuExCard).toHaveCount(1, { timeout: 15_000 })
  await expect(douyuExCard).toHaveAttribute('data-host-state', 'running', { timeout: 15_000 })
  return settings
}

/** Studio switches and segmented radios are clicked through their visible labels. */
export async function setCheckedByLabel(input: Locator, checked = true): Promise<void> {
  await expect(input).toBeEnabled()
  if (await input.isChecked() !== checked) await input.locator('..').click()
  await expect(input).toBeChecked({ checked })
}

/** Open the ordinary task form inside 设置 -> 插件 -> DouyuEx -> 房间与扩展. */
export async function openTaskForm(page: Page, kind: DouyuTaskKind, room: string, daily = false): Promise<Locator> {
  const desk = await openDouyuExTab(page, '房间与扩展')
  await desk.getByRole('button', { name: '新任务', exact: true }).click()
  const form = desk.locator('.new-form')
  const names: Record<DouyuTaskKind, string> = {
    'room-sign': '直播间签到', 'yuba-sign': '本房间鱼吧签到', 'message-loop': '定时弹幕',
    'auto-fish': '钓鱼', 'gift-packet': '抢红包', 'treasure-box': '开宝箱',
  }
  await setCheckedByLabel(form.getByRole('radiogroup', { name: '任务类型', exact: true }).getByRole('radio', { name: names[kind], exact: true }))
  await form.getByRole('textbox', { name: '任务房间号或地址', exact: true }).fill(room)
  await setCheckedByLabel(form.getByRole('radiogroup', { name: '执行条件', exact: true }).getByRole('radio', { name: '锁屏时也运行', exact: true }))
  if (daily) await setCheckedByLabel(form.getByRole('switch', { name: '每天签到一次', exact: true }))
  return form
}

export async function openDanmakuSettings(page: Page): Promise<Locator> {
  const panel = page.getByRole('complementary', { name: '弹幕设置' })
  if (!(await panel.isVisible())) {
    await revealOverlay(page)
    await page.getByRole('button', { name: '弹幕设置', exact: true }).click()
  }
  await expect(panel).toBeVisible()
  return panel
}

async function openDanmakuRoomPanel(page: Page): Promise<Locator> {
  const drawer = page.getByRole('complementary', { name: '弹幕', exact: true })
  if (!(await drawer.isVisible().catch(() => false))) {
    await revealOverlay(page)
    const expand = page.getByRole('button', { name: '展开弹幕', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
  }
  await expect(drawer).toBeVisible()
  const panel = page.getByRole('dialog', { name: '弹幕房间', exact: true })
  if (!(await panel.isVisible())) {
    await openPopoverTrigger(drawer.locator('.drawer-room-trigger'))
  }
  await expect(panel).toBeVisible()
  return panel
}

export async function connectDanmaku(page: Page, room = '288016'): Promise<void> {
  if (await page.locator('.chip[data-role="commentary"]').getAttribute('data-status') === 'empty') {
    await loadSource(page, 'commentary', FIXTURES.commentary)
  }
  const panel = await openDanmakuRoomPanel(page)
  await panel.getByRole('button', { name: /^(连接|更换房间)$/ }).click()
  await panel.getByRole('textbox', { name: '弹幕房间号' }).fill(room)
  await panel.getByRole('button', { name: '连接', exact: true }).click()
  const expectedRoom = danmakuRoom(room).room
  const escapedRoom = expectedRoom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const roomLabel = new RegExp(`房间 ${escapedRoom}$`)
  const drawerTitle = page.getByRole('complementary', { name: '弹幕', exact: true }).locator('.drawer-title')
  await expect.poll(async () => await drawerTitle.filter({ hasText: roomLabel }).isVisible()).toBe(true)
  if (await panel.isVisible()) {
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
  }
}

export async function disconnectDanmaku(page: Page): Promise<void> {
  const panel = await openDanmakuRoomPanel(page)
  await panel.getByRole('button', { name: '断开', exact: true }).click()
  // When both media sources are empty, disconnecting closes the drawer and unmounts the popover;
  // when a stream remains loaded, the drawer stays open in disconnected state with the popover showing 未连接.
  await expect.poll(async () => {
    if (!(await panel.isVisible().catch(() => false))) return 'closed'
    const text = await panel.textContent().catch(() => '') ?? ''
    return text.includes('未连接') ? 'disconnected' : 'pending'
  }).not.toBe('pending')
  if (await panel.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
  }
}

export async function openAlignOptions(page: Page): Promise<Locator> {
  const trigger = page.getByRole('button', { name: '对齐选项', exact: true })
  const panel = page.getByRole('dialog', { name: '对齐选项', exact: true })
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
    if (await panel.isVisible()) await expect(panel).toBeHidden()
    await revealOverlay(page)
    await openPopoverTrigger(trigger)
  }
  await expect(panel).toHaveAttribute('data-popover-open', 'true')
  await expect(panel).toBeVisible()
  return panel
}

export async function setManualAdjustControlsVisible(page: Page, visible = true): Promise<void> {
  const panel = await openAlignOptions(page)
  await setCheckedByLabel(panel.getByRole('switch', { name: /^显示手动调整按钮/ }), visible)
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
}

/** The camera lives in the dock: one press frames it, then a menu offers re-framing. */
export async function openCameraFraming(page: Page): Promise<Locator> {
  await closeSourceDialog(page)
  await revealOverlay(page)
  const first = page.locator('.dock').getByRole('button', { name: '框选主播摄像头', exact: true })
  if (await first.isVisible()) await first.click()
  else {
    await openPopoverTrigger(page.locator('.dock').getByRole('button', { name: '主播摄像头', exact: true }))
    await page.getByRole('dialog', { name: '主播摄像头', exact: true }).getByRole('button', { name: '重新框选', exact: true }).click()
  }
  const dialog = page.getByRole('dialog', { name: '摄像头小窗', exact: true })
  await expect(dialog).toBeVisible()
  return dialog
}

/** Load both fixtures and wait until each element actually has a duration. */
export async function loadBothFixtures(
  page: Page,
  commentaryUrl: string = FIXTURES.commentary,
): Promise<void> {
  await loadSource(page, 'official', FIXTURES.official)
  await loadSource(page, 'commentary', commentaryUrl)
  await closeSourceDialog(page)
  await waitForBothReady(page)
}

export async function waitForBothReady(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll<HTMLVideoElement>('video.media-element')).filter(
            (video) => video.readyState >= 2 && Number.isFinite(video.duration),
          ).length,
        ),
      { timeout: 30_000, message: '两个片源都应加载出时长' },
    )
    .toBe(2)
}

export interface MediaTimes {
  official: number
  commentary: number
  /** Positive when commentary is behind official, matching the fixture's own convention. */
  lag: number
  paused: boolean
}

/**
 * Read both playheads in one evaluate, so the two reads are as close to simultaneous as
 * the main thread allows. Reading them in two round trips would add the round-trip time
 * straight into the measured lag.
 */
export async function mediaTimes(page: Page): Promise<MediaTimes> {
  return page.evaluate(() => {
    const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video.media-element'))
      .filter(video => video.currentSrc || video.getAttribute('src'))
    const find = (role: string): HTMLVideoElement | undefined =>
      videos.find((video) => video.dataset.role === role)
    const official = find('official')
    const commentary = find('commentary')
    const a = official?.currentTime ?? Number.NaN
    const b = commentary?.currentTime ?? Number.NaN
    return {
      official: a,
      commentary: b,
      lag: a - b,
      paused: videos.length === 0 || videos.some(video => video.paused),
    }
  })
}

/** Drive both elements to a known position without touching the sync machinery. */
export async function seekBoth(page: Page, official: number, commentary: number): Promise<void> {
  await page.evaluate(
    ([wantOfficial, wantCommentary]) => {
      const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video.media-element'))
      for (const video of videos) {
        const target = video.dataset.role === 'official' ? wantOfficial : wantCommentary
        if (typeof target === 'number') video.currentTime = target
      }
    },
    [official, commentary] as const,
  )
  await page.waitForTimeout(400)
}

/** Move the pointer onto the stage and wait for the overlay bar to become interactive. */
export async function revealOverlay(page: Page): Promise<void> {
  await page.locator('main.theater').hover({ position: { x: 20, y: 80 } })
  await expect(page.locator('main.theater')).toHaveAttribute('data-chrome', 'on')
  // The state changes before the 220 ms fade/translation finishes. A mouse click
  // must wait for the real dock to finish moving, not just for its state flag.
  await expect(page.locator('.dock')).toHaveCSS('opacity', '1')
  await expect(page.locator('.dock .dock-right')).toHaveCSS('pointer-events', 'auto')
  await expect(page.locator('.dock')).toHaveCSS('transform', 'none')
}

export async function setPlaying(page: Page, playing: boolean): Promise<void> {
  const button = page.locator('.dock .play')
  const paused = (await mediaTimes(page)).paused
  if (paused === !playing) return
  // Reveal the overlay bar first. It auto-hides during playback and is `pointer-events:
  // none` while hidden, so a click would land on the video behind it — which is what a
  // real user does too: move the pointer over the picture, then press.
  await revealOverlay(page)
  await button.click()
  await expect.poll(async () => (await mediaTimes(page)).paused, { timeout: 10_000 }).toBe(!playing)
}

/**
 * The capsule names the picture offset direction and reports any unfulfilled part of the request.
 * These are display-precision values; mediaTimes is the independent playback evidence.
 */
export async function offsetReadout(page: Page): Promise<{ requested: number; applied: number }> {
  const label = await page.locator('.capsule-readout').getAttribute('aria-label') ?? ''
  const magnitude = Number.parseFloat(label.match(/[\d.]+/)?.[0] ?? '0')
  const direction = label.startsWith('解说延后') || label.startsWith('画面提前') ? -1 : 1
  const caption = await page.locator('.capsule-caption').innerText()
  const shortfall = Number.parseFloat(caption.match(/(?:还差|相差)\s*([\d.]+)/)?.[1] ?? '0')
  return { requested: direction * magnitude || 0, applied: direction * (magnitude - shortfall) || 0 }
}

/**
 * Inject deterministic events at the main-process relay edge, never in the renderer.
 * The test-only main hook is absent without STREAM_SYNC_E2E=1. Actual preload event
 * delivery, subscription cleanup, session ingest and media scheduling stay exercised.
 */
export async function stubDanmakuStream(application: ElectronApplication, texts: string[]): Promise<void> {
  await application.evaluate((_electron, messages) => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number }
    }
    if (!main.__streamSyncerTest) throw new Error('Main-process E2E relay hook is unavailable')
    let sequence = 0
    const emit = () => {
      main.__streamSyncerTest?.emitDanmaku('288016', 'state', { room: '288016', state: 'connected' })
      for (const [index, text] of messages.entries()) {
        main.__streamSyncerTest?.emitDanmaku('288016', 'danmaku', {
          id: 'stub-' + sequence + '-' + index,
          text,
          username: '观众' + index,
          color: 0,
          level: 0, receivedAt: Date.now(), room: '288016', system: false,
        } satisfies ChatMessage)
      }
      sequence += 1
    }
    emit()
    // Continue after the room is connected; the process owns and clears this timer.
    setInterval(emit, 800)
  }, texts)
}

/**
 * Stress generator: `perSecond` distinct messages a second into the real relay, through the
 * main-process E2E hook (absent outside the harness, so nothing like this ships). Returns
 * a stop function. Runs in main so the rate does not depend on the renderer keeping up.
 */
export async function stressDanmaku(application: ElectronApplication, perSecond: number): Promise<() => Promise<void>> {
  await application.evaluate((_electron, rate) => {
    const main = globalThis as typeof globalThis & {
      __streamSyncerTest?: { emitDanmaku(room: string, event: string, data: unknown): number }
      __stressTimer?: ReturnType<typeof setInterval>
    }
    if (!main.__streamSyncerTest) throw new Error('Main-process E2E relay hook is unavailable')
    main.__streamSyncerTest.emitDanmaku('288016', 'state', { room: '288016', state: 'connected' })
    let sequence = 0
    const tickMs = 50
    const perTick = rate * tickMs / 1000
    let carry = 0
    main.__stressTimer = setInterval(() => {
      carry += perTick
      for (; carry >= 1; carry -= 1) {
        sequence += 1
        // A real room mixes one-liners with messages long enough to wrap to two or three lines, so
        // row heights vary: every seventh message wraps, every thirteenth runs longer still.
        const text = sequence % 13 === 0 ? `压测弹幕 #${sequence}，一条很长的弹幕，在侧栏里要换成三行以上才能放下，用来检查行高不同的消息混在一起时列表还稳不稳`
          : sequence % 7 === 0 ? `压测弹幕 #${sequence}，一条会换成两行显示的弹幕` : '压测弹幕 #' + sequence
        main.__streamSyncerTest?.emitDanmaku('288016', 'danmaku', {
          id: 'stress-' + sequence, text, username: '观众' + (sequence % 97), color: 0,
          level: 0, receivedAt: Date.now(), room: '288016', system: false,
        } satisfies ChatMessage)
      }
    }, tickMs)
  }, perSecond)
  return async () => {
    await application.evaluate(() => {
      const main = globalThis as typeof globalThis & { __stressTimer?: ReturnType<typeof setInterval> }
      clearInterval(main.__stressTimer)
    })
  }
}
