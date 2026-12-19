import { mkdir, writeFile } from 'node:fs/promises'
import { test } from '@playwright/test'
import { expect, launchApplication } from './electron'
import { decodingRegion, decodingStartup, selectSoftwareDecoding } from './decoderSettings'
import { closeSourceDialog, loadSource, openPlayer, openSettings, setPlaying } from './helpers'

test('decoder preference survives restarts through UI and does not interrupt current playback', async ({}, testInfo) => {
  const running = await launchApplication('decoder-settings', { softwareVideo: false })
  const evidence: unknown[] = []
  try {
    await openPlayer(running.page)
    evidence.push(await decodingStartup(running))
    expect(evidence[0]).toMatchObject({ preferences: { ok: true, value: { mode: 'auto', effectiveMode: 'auto', restartRequired: false } }, switches: { videoDisabled: false, gpuDisabled: false, gpuCompositingDisabled: false } })
    await loadSource(running.page, 'official', '/test-sources/official.mp4')
    await closeSourceDialog(running.page)
    // Verify top-right notifications stay visibly clear of the Settings sheet close button on taller 1280x960 viewports.
    await running.page.setViewportSize({ width: 1280, height: 960 })
    const settingsAt960 = await openSettings(running.page, '播放与对齐')
    const loadToast = running.page.locator('.notice-center .toast').first()
    await expect(loadToast).toBeVisible()
    const closeAt960 = settingsAt960.getByRole('button', { name: '关闭', exact: true })
    await expect.poll(async () => {
      const toastBox = await loadToast.boundingBox()
      const closeBox = await closeAt960.boundingBox()
      return Boolean(toastBox && closeBox && toastBox.y >= closeBox.y + closeBox.height - 1)
    }).toBe(true)
    await closeAt960.click()
    await expect(settingsAt960).toBeHidden()
    const video = running.page.locator('video[data-role="official"]')
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(2)
    await setPlaying(running.page, true)
    const before = await video.evaluate((node: HTMLVideoElement) => ({ time: node.currentTime, src: node.currentSrc }))
    await selectSoftwareDecoding(running, true)
    await expect(running.page.getByText('重启后改为软件解码，当前仍是硬件解码', { exact: true })).toBeVisible()
    await expect(running.page.getByRole('button', { name: '立即重启生效', exact: true })).toBeVisible()
    await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(before.time)
    expect(await video.evaluate((node: HTMLVideoElement) => ({ paused: node.paused, src: node.currentSrc }))).toEqual({ paused: false, src: before.src })
    evidence.push(await decodingStartup(running))
    const closeBtn = running.page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭', exact: true })
    await closeBtn.click()
    await expect(running.page.getByRole('dialog', { name: '设置', exact: true })).toBeHidden()
    await running.page.setViewportSize({ width: 1280, height: 720 })
    const pendingDialog = await openSettings(running.page, '播放与对齐')
    await expect(pendingDialog.getByText('兼容与排障', { exact: true })).toHaveCount(0)
    await expect(pendingDialog.getByRole('switch', { name: /^软件解码/ })).toBeChecked()
    await expect(pendingDialog.getByRole('button', { name: '立即重启生效', exact: true })).toBeVisible()
    await mkdir(testInfo.outputDir, { recursive: true })
    await running.page.screenshot({ path: testInfo.outputPath('decoder-pending-desktop.png'), fullPage: true, animations: 'disabled' })
    await running.page.setViewportSize({ width: 1024, height: 700 })
    await decodingRegion(pendingDialog).scrollIntoViewIfNeeded()
    await running.page.screenshot({ path: testInfo.outputPath('decoder-pending-narrow.png'), fullPage: true, animations: 'disabled' })
    await running.restart()
    await openPlayer(running.page)
    evidence.push(await decodingStartup(running))
    expect(evidence[2]).toMatchObject({ preferences: { ok: true, value: { mode: 'software', effectiveMode: 'software', restartRequired: false, forcedByCommandLine: false } }, switches: { videoDisabled: true, gpuDisabled: false, gpuCompositingDisabled: false } })
    const settings = await openSettings(running.page, '播放与对齐')
    const region = decodingRegion(settings)
    await expect(region.getByRole('switch', { name: /^软件解码/ })).toBeChecked()
    await expect(region.locator('.note-warn')).toHaveCount(0)
    await expect(region.getByRole('button', { name: '立即重启生效', exact: true })).toHaveCount(0)
    await selectSoftwareDecoding(running, false)
    evidence.push(await decodingStartup(running))
    expect(evidence[3]).toMatchObject({ preferences: { ok: true, value: { mode: 'auto', effectiveMode: 'software', restartRequired: true } } })
    await running.restart()
    evidence.push(await decodingStartup(running))
    expect(evidence[4]).toMatchObject({ preferences: { ok: true, value: { mode: 'auto', effectiveMode: 'auto', restartRequired: false } }, switches: { videoDisabled: false, gpuDisabled: false, gpuCompositingDisabled: false } })
  } finally {
    await mkdir(testInfo.outputDir, { recursive: true })
    await writeFile(testInfo.outputPath('decoder-settings.json'), JSON.stringify(evidence, null, 2))
    await running.close()
  }
})

test('Windows disables DirectComposition video overlays by default and persists fullscreen flicker compatibility mode across restarts', async () => {
  test.skip(process.platform !== 'win32', 'Windows DirectComposition presentation compatibility only applies on win32')
  // Hosted CI Windows VMs use virtual display adapters without hardware GPU compositing/DirectComposition;
  // always verify settings UI, restart persistence and Chromium CLI switches, and verify live GPU hardware
  // capabilities when not running in software-video mode.
  const expectHardwareGpu = process.env.STREAM_SYNC_E2E_SOFTWARE_VIDEO !== '1'
  const running = await launchApplication('windows-presentation-settings', { softwareVideo: false })
  try {
    await openPlayer(running.page)
    const initial = await decodingStartup(running)
    expect(initial).toMatchObject({
      preferences: {
        ok: true,
        value: {
          mode: 'auto',
          effectiveMode: 'auto',
          directComposition: 'auto',
          effectiveDirectComposition: 'auto',
          directCompositionRestartRequired: false,
          directCompositionForcedByCommandLine: false,
        },
      },
      switches: {
        videoDisabled: false,
        gpuDisabled: false,
        gpuCompositingDisabled: false,
        directCompositionDisabled: false,
        videoOverlaysWorkaround: '1',
        ...(expectHardwareGpu ? {
          overlayInfo: { directComposition: true, supportsOverlays: false },
          features: { gpu_compositing: 'enabled', video_decode: 'enabled' },
        } : {}),
      },
    })
    if (initial.switches.overlayInfo) {
      expect(initial.switches.overlayInfo).toMatchObject({ supportsOverlays: false })
    }

    const dialog = await openSettings(running.page, '播放与对齐')
    const region = decodingRegion(dialog)
    const compat = region.getByRole('switch', { name: /^防全屏闪烁兼容模式/ })
    await expect(compat).toBeEnabled()
    await expect(compat).not.toBeChecked()
    await compat.locator('..').click()
    await expect(compat).toBeChecked()
    await expect(dialog.getByText('重启后启用防全屏闪烁兼容模式，当前仍是默认合成模式', { exact: true })).toBeVisible()
    await expect(region.getByRole('button', { name: '立即重启生效', exact: true })).toBeVisible()

    await running.restart()
    await openPlayer(running.page)
    const compatBoot = await decodingStartup(running)
    expect(compatBoot).toMatchObject({
      preferences: {
        ok: true,
        value: {
          mode: 'auto',
          directComposition: 'disabled',
          effectiveDirectComposition: 'disabled',
          directCompositionRestartRequired: false,
        },
      },
      switches: {
        videoDisabled: false,
        gpuDisabled: false,
        gpuCompositingDisabled: false,
        directCompositionDisabled: true,
        ...(expectHardwareGpu ? {
          overlayInfo: { directComposition: false, supportsOverlays: false },
          features: { gpu_compositing: 'enabled', video_decode: 'enabled' },
        } : {}),
      },
    })
    if (compatBoot.switches.overlayInfo) {
      expect(compatBoot.switches.overlayInfo).toMatchObject({ directComposition: false, supportsOverlays: false })
    }

    const reopened = await openSettings(running.page, '播放与对齐')
    const regionReopened = decodingRegion(reopened)
    const compatAfter = regionReopened.getByRole('switch', { name: /^防全屏闪烁兼容模式/ })
    await expect(compatAfter).toBeChecked()
    await compatAfter.locator('..').click()
    await expect(compatAfter).not.toBeChecked()
    await expect(reopened.getByText('重启后恢复默认合成模式，当前仍是防全屏闪烁兼容模式', { exact: true })).toBeVisible()
    await expect(regionReopened.getByRole('button', { name: '立即重启生效', exact: true })).toBeVisible()

    await running.restart()
    await openPlayer(running.page)
    const restored = await decodingStartup(running)
    expect(restored).toMatchObject({
      preferences: {
        ok: true,
        value: {
          directComposition: 'auto',
          effectiveDirectComposition: 'auto',
          directCompositionRestartRequired: false,
        },
      },
      switches: {
        directCompositionDisabled: false,
        videoOverlaysWorkaround: '1',
        ...(expectHardwareGpu ? {
          overlayInfo: { directComposition: true, supportsOverlays: false },
          features: { gpu_compositing: 'enabled', video_decode: 'enabled' },
        } : {}),
      },
    })
    if (restored.switches.overlayInfo) {
      expect(restored.switches.overlayInfo).toMatchObject({ supportsOverlays: false })
    }
  } finally {
    await running.close()
  }
})
