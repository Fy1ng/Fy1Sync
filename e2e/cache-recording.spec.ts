/**
 * End-to-end verification for cache-backed dual-stream recording, recording settings panel,
 * stop-time Export Preview modal with draggable/snappable camera overlay, real FFmpeg
 * composited & lossless MP4 export, and real Chromium <video> decoding/playback validation.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Page } from '@playwright/test'
import { locateTool } from '../electron/toolLocator'
import { APP_ORIGIN, expect, launchApplication, test } from './electron'
import {
  closeSourceDialog,
  fixturesReady,
  hlsFixtureReady,
  invoke,
  loadSource,
  openCameraFraming,
  openPlayer,
  openSettings,
  revealOverlay,
  setCheckedByLabel,
  setPlaying,
} from './helpers'

const execFileAsync = promisify(execFile)
const builtOfficial = fileURLToPath(new URL('../dist/client/test-sources/official.mp4', import.meta.url))
const builtCommentaryHls = fileURLToPath(new URL('../dist/client/test-sources/commentary-hls/index.m3u8', import.meta.url))

async function probeMp4(ffprobePath: string, filePath: string): Promise<{
  videoCodec: string | null
  audioCodec: string | null
  width: number
  height: number
  duration: number
}> {
  const { stdout } = await execFileAsync(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration',
    '-of', 'json',
    filePath,
  ], { windowsHide: true })
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>
    format?: { duration?: string }
  }
  const v = parsed.streams?.find(s => s.codec_type === 'video')
  const a = parsed.streams?.find(s => s.codec_type === 'audio')
  return {
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    width: Number(v?.width ?? 0),
    height: Number(v?.height ?? 0),
    duration: Number(parsed.format?.duration ?? 0),
  }
}

/** Decode and play an exported MP4 inside the real Chromium media pipeline. */
async function verifyChromiumVideoPlayback(page: Page, mp4Path: string): Promise<{
  width: number
  height: number
  duration: number
  advancedSeconds: number
  nonEmptyPixels: boolean
}> {
  const base64 = (await readFile(mp4Path)).toString('base64')
  return page.evaluate(async (encoded) => {
    const binary = atob(encoded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }))
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.style.position = 'fixed'
    video.style.left = '-9999px'
    video.style.width = '320px'
    video.style.height = '180px'
    document.body.appendChild(video)
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Exported MP4 timed out waiting for loadeddata')), 15_000)
        video.onerror = () => {
          clearTimeout(timer)
          reject(new Error(`Exported MP4 decode error: code=${video.error?.code ?? 'unknown'} msg=${video.error?.message ?? ''}`))
        }
        video.onloadeddata = () => {
          clearTimeout(timer)
          resolve()
        }
        video.src = blobUrl
        video.load()
      })
      if (video.error) throw new Error(`Unexpected video.error: ${video.error.code}`)
      const startTime = video.currentTime
      await video.play()
      const deadline = performance.now() + 8_000
      while (video.currentTime - startTime < 0.25 && performance.now() < deadline) {
        const mediaError = video.error as MediaError | null
        if (mediaError) throw new Error(`Playback error mid-stream: ${mediaError.code}`)
        await new Promise(resolve => setTimeout(resolve, 60))
      }
      const advancedSeconds = video.currentTime - startTime
      video.pause()
      const canvas = document.createElement('canvas')
      canvas.width = 16
      canvas.height = 16
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(video, 0, 0, 16, 16)
      const data = ctx.getImageData(0, 0, 16, 16).data
      let nonEmptyPixels = false
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 0 || data[i + 1]! > 0 || data[i + 2]! > 0) {
          nonEmptyPixels = true
          break
        }
      }
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        duration: video.duration,
        advancedSeconds,
        nonEmptyPixels,
      }
    } finally {
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
      URL.revokeObjectURL(blobUrl)
    }
  }, base64)
}

async function waitBufferDuration(page: Page, playlistUrl: string, minSeconds: number): Promise<void> {
  await expect.poll(async () => page.evaluate(async (playlist) => {
    const response = await fetch(playlist, { cache: 'no-store' })
    if (!response.ok) return 0
    const text = await response.text()
    return [...text.matchAll(/^#EXTINF:([\d.]+)/gm)].reduce((sum, match) => sum + Number(match[1]), 0)
  }, playlistUrl), {
    timeout: 45_000,
    intervals: [250, 500, 1_000],
    message: `等待本地缓冲达到 ${minSeconds} 秒 (${playlistUrl})`,
  }).toBeGreaterThanOrEqual(minSeconds)
}

test.describe('缓存复用录屏、设置面板与 FFmpeg 合成/无损导出', () => {
  test.skip(
    !fixturesReady() || !hlsFixtureReady() || !existsSync(builtOfficial) || !existsSync(builtCommentaryHls),
    '缺少构建后的本地测试源，请先 npm run fixtures 和 npm run build.',
  )

  let ffprobePath = ''
  test.beforeAll(async () => {
    try {
      await locateTool('ffmpeg')
      ffprobePath = await locateTool('ffprobe')
    } catch {
      test.skip(true, '缺少内置 ffmpeg/ffprobe，请先执行 npm run tools:prepare.')
    }
  })

  test('设置面板录屏参数随开关展开并持久化，且重启后保留', async () => {
    const running = await launchApplication('capture-settings-persist')
    try {
      await openPlayer(running.page)
      const settings = await openSettings(running.page, '录制与截图')
      const enableSwitch = settings.getByRole('switch', { name: /^启用录制与截图/ })
      await expect(enableSwitch).not.toBeChecked()
      await expect(settings.getByLabel('录屏参数设置')).toHaveCount(0)

      await setCheckedByLabel(enableSwitch)
      const panel = settings.getByLabel('录屏参数设置')
      await expect(panel).toBeVisible()
      await expect(panel.getByRole('radiogroup', { name: '默认录制画面' }).getByRole('radio', { name: '源画面', exact: true })).toBeChecked()
      await expect(panel.getByRole('radiogroup', { name: '默认录制声音' }).getByRole('radio', { name: '解说声音', exact: true })).toBeChecked()
      await expect(panel.getByRole('switch', { name: /^默认包含框选后的摄像头/ })).toBeChecked()

      // Capture visual verification screenshot of expanded recording settings panel.
      await mkdir('.runtime-cache', { recursive: true })
      await panel.scrollIntoViewIfNeeded()
      await running.page.screenshot({ path: '.runtime-cache/planb-verify-settings.png', animations: 'disabled' })

      // Change preferences and verify persistence across real Electron restart.
      await panel.getByRole('radiogroup', { name: '合成分辨率' }).getByText('720p', { exact: true }).click()
      await panel.getByRole('radiogroup', { name: '合成画质' }).getByText('均衡', { exact: true }).click()
      await panel.getByRole('radiogroup', { name: '最近回看默认时长' }).getByText('1 分钟', { exact: true }).click()

      await expect.poll(async () => {
        const res = await invoke(running.page, 'getCaptureState', undefined)
        return res.ok ? res.value.settings.preferences : null
      }).toMatchObject({
        resolution: '720p',
        quality: 'balanced',
        replaySeconds: 60,
        videoSource: 'official',
        audioSource: 'commentary',
        includeCamera: true,
      })

      await running.restart()
      const restored = await invoke(running.page, 'getCaptureState', undefined)
      expect(restored).toMatchObject({
        ok: true,
        value: {
          settings: {
            enabled: true,
            preferences: {
              resolution: '720p',
              quality: 'balanced',
              replaySeconds: 60,
              videoSource: 'official',
              audioSource: 'commentary',
              includeCamera: true,
            },
          },
        },
      })
    } finally {
      await running.close()
    }
  })

  test('双路缓存录屏支持导出预览拖拽定位摄像头合成 MP4，以及回看快剪无损直出并经 Chromium 真机解码播放', async ({ page, electronApp }) => {
    test.setTimeout(150_000)
    await mkdir('.runtime-cache', { recursive: true })

    // Redirect native save dialogs to disposable userData files (recording each saved path).
    await electronApp.evaluate(({ app, dialog }) => {
      const state = globalThis as typeof globalThis & { __savedExports?: string[] }
      state.__savedExports = []
      dialog.showSaveDialog = async (...args: unknown[]) => {
        const options = args.at(-1) as { defaultPath?: string }
        const index = (state.__savedExports?.length ?? 0) + 1
        const name = options.defaultPath?.endsWith('.mp4')
          ? `export-${index}-${options.defaultPath.replace(/[^\w.-]+/g, '_')}`
          : `export-${index}.mp4`
        const filePath = app.getPath('userData') + '/' + name
        state.__savedExports!.push(filePath)
        return { canceled: false, filePath }
      }
    })

    await openPlayer(page)
    // Enable capture via standalone 录制与截图 page inside Settings -> 通用.
    const settings = await openSettings(page, '录制与截图')
    await setCheckedByLabel(settings.getByRole('switch', { name: /^启用录制与截图/ }))
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settings).toBeHidden()

    // Start real rolling FFmpeg HLS buffers for BOTH official and commentary streams.
    const buffers = await electronApp.evaluate(async () => {
      const harness = (globalThis as typeof globalThis & {
        __streamSyncerTest?: {
          bufferFixture(options?: { role?: 'official' | 'commentary'; source?: 'official' | 'commentary' | 'commentary-hls' }): Promise<{ url: string }>
        }
      }).__streamSyncerTest
      if (!harness) throw new Error('Main-process E2E buffer hook is unavailable')
      const [official, commentary] = await Promise.all([
        harness.bufferFixture({ role: 'official', source: 'official' }),
        harness.bufferFixture({ role: 'commentary', source: 'commentary-hls' }),
      ])
      return { officialUrl: official.url, commentaryUrl: commentary.url }
    })

    expect(buffers.officialUrl.startsWith(APP_ORIGIN + '/buffer/')).toBe(true)
    expect(buffers.commentaryUrl.startsWith(APP_ORIGIN + '/buffer/')).toBe(true)

    // Wait for both rolling HLS buffers to accumulate sealed media segments.
    await Promise.all([
      waitBufferDuration(page, buffers.officialUrl, 6),
      waitBufferDuration(page, buffers.commentaryUrl, 6),
    ])

    // Load both buffered streams into the real player UI and frame a streamer camera on commentary.
    await loadSource(page, 'official', buffers.officialUrl.slice(APP_ORIGIN.length))
    await loadSource(page, 'commentary', buffers.commentaryUrl.slice(APP_ORIGIN.length))
    await closeSourceDialog(page)
    await setPlaying(page, true)

    await expect.poll(() => page.locator('video[data-role="official"]').evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 25_000 }).toBeGreaterThanOrEqual(2)
    await expect.poll(() => page.locator('video[data-role="commentary"]').evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 25_000 }).toBeGreaterThanOrEqual(2)

    await openCameraFraming(page)
    const camDialog = page.getByRole('dialog', { name: '摄像头小窗', exact: true })
    await expect(camDialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled({ timeout: 15_000 })
    await camDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.locator('.camera-overlay')).toBeVisible()

    // Open dock capture popover and verify cache-backed recording controls + screenshot.
    await revealOverlay(page)
    const trigger = page.locator('.dock').getByRole('button', { name: '录制与截图', exact: true })
    await trigger.click()
    const popover = page.getByRole('dialog', { name: '录制与截图', exact: true })
    await expect(popover).toBeVisible()
    await expect(popover.getByText('导出最近回看', { exact: true })).toBeVisible()
    await expect(popover.getByRole('button', { name: '录屏设置', exact: true })).toBeVisible()
    await page.screenshot({ path: '.runtime-cache/planb-verify-popover.png', animations: 'disabled' })

    // Verify 录屏设置 quick jump opens Settings -> 通用 -> 录制与截图 directly.
    await popover.getByRole('button', { name: '录屏设置', exact: true }).click()
    const jumpedSettings = page.getByRole('dialog', { name: '设置', exact: true })
    await expect(jumpedSettings).toBeVisible()
    await expect(jumpedSettings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '录制与截图', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(jumpedSettings.getByLabel('录屏参数设置')).toBeVisible()
    await jumpedSettings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(jumpedSettings).toBeHidden()

    await revealOverlay(page)
    await trigger.click()
    await expect(popover).toBeVisible()

    // 1. Cache-backed recording -> stop -> auto-open Export Preview modal.
    await popover.getByRole('button', { name: '开始录屏', exact: true }).click()
    await expect(popover.getByRole('button', { name: '停止并预览导出', exact: true })).toBeVisible({ timeout: 15_000 })

    // Wait for at least 3 seconds of pinned segments in cache recording.
    await expect.poll(async () => {
      const state = await invoke(page, 'getCaptureState', undefined)
      return state.ok ? state.value.cacheRecording?.durationSeconds ?? 0 : 0
    }, { timeout: 25_000, intervals: [300, 600, 1_000] }).toBeGreaterThanOrEqual(3)

    await popover.getByRole('button', { name: '停止并预览导出', exact: true }).click()

    // Export Preview modal opens automatically with real FFmpeg-extracted RGBA canvases!
    const exportDialog = page.getByRole('dialog', { name: '导出录屏', exact: true })
    await expect(exportDialog).toBeVisible({ timeout: 20_000 })

    // Wait for both main video preview canvas and cropped camera canvas to paint real non-zero pixels.
    await expect.poll(async () => exportDialog.locator('.export-main-canvas').evaluate((canvas: HTMLCanvasElement) => {
      if (canvas.width < 2 || canvas.height < 2) return false
      const data = canvas.getContext('2d')?.getImageData(0, 0, Math.min(32, canvas.width), Math.min(32, canvas.height)).data
      if (!data) return false
      for (let i = 0; i < data.length; i += 4) if (data[i]! > 0 || data[i + 1]! > 0 || data[i + 2]! > 0) return true
      return false
    }), { timeout: 20_000 }).toBe(true)

    const camBox = exportDialog.getByRole('region', { name: '拖拽调整主播摄像头位置', exact: true })
    await expect(camBox).toBeVisible()
    await expect.poll(async () => exportDialog.locator('.export-cam-canvas').evaluate((canvas: HTMLCanvasElement) => {
      return canvas.width >= 2 && canvas.height >= 2
    }), { timeout: 15_000 }).toBe(true)

    // Snap camera to top-right corner and drag slightly to verify interactive custom positioning.
    await exportDialog.getByRole('button', { name: '右上', exact: true }).click()
    const beforeDrag = await camBox.boundingBox()
    expect(beforeDrag).not.toBeNull()
    await page.mouse.move(beforeDrag!.x + beforeDrag!.width / 2, beforeDrag!.y + beforeDrag!.height / 2)
    await page.mouse.down()
    await page.mouse.move(beforeDrag!.x + beforeDrag!.width / 2 - 48, beforeDrag!.y + beforeDrag!.height / 2 + 28, { steps: 6 })
    await page.mouse.up()
    const afterDrag = await camBox.boundingBox()
    expect(afterDrag).not.toBeNull()
    expect(afterDrag!.x).toBeLessThan(beforeDrag!.x - 20)
    expect(afterDrag!.y).toBeGreaterThan(beforeDrag!.y + 10)

    await page.screenshot({ path: '.runtime-cache/planb-verify-export-modal.png', animations: 'disabled' })

    // Export composited MP4 with bundled FFmpeg (libx264 + overlay + rounded border + AAC).
    await expect(exportDialog.getByRole('button', { name: '合成导出 MP4', exact: true })).toBeVisible()
    await exportDialog.getByRole('button', { name: '合成导出 MP4', exact: true }).click()
    await expect(exportDialog).toBeHidden({ timeout: 45_000 })

    const savedPaths = await electronApp.evaluate(() => (globalThis as typeof globalThis & { __savedExports?: string[] }).__savedExports ?? [])
    expect(savedPaths.length).toBe(1)
    const compositedMp4 = savedPaths[0]!
    expect((await stat(compositedMp4)).size).toBeGreaterThan(4_096)

    const compositedProbe = await probeMp4(ffprobePath, compositedMp4)
    expect(compositedProbe.videoCodec).toBe('h264')
    expect(compositedProbe.audioCodec).toBe('aac')
    expect(compositedProbe.width).toBeGreaterThan(0)
    expect(compositedProbe.height).toBeGreaterThan(0)
    expect(compositedProbe.duration).toBeGreaterThan(1)

    const compositedPlay = await verifyChromiumVideoPlayback(page, compositedMp4)
    expect(compositedPlay.width).toBe(compositedProbe.width)
    expect(compositedPlay.height).toBe(compositedProbe.height)
    expect(compositedPlay.duration).toBeGreaterThan(1)
    expect(compositedPlay.advancedSeconds).toBeGreaterThanOrEqual(0.25)
    expect(compositedPlay.nonEmptyPixels).toBe(true)

    // 2. Quick replay clip ('导出最近回看' -> 30 秒) -> turn off camera -> verify lossless '-c:v copy' export & Chromium decode!
    await revealOverlay(page)
    await trigger.click()
    await expect(popover).toBeVisible()
    await popover.getByRole('button', { name: '30 秒', exact: true }).click()

    await expect(exportDialog).toBeVisible({ timeout: 20_000 })
    const includeCamSwitch = exportDialog.getByRole('switch', { name: /^包含框选后的摄像头/ })
    await setCheckedByLabel(includeCamSwitch, false)
    await expect(exportDialog.getByText('无损直出 MP4 · 零重编码', { exact: true })).toBeVisible()
    await exportDialog.getByRole('button', { name: '无损导出 MP4', exact: true }).click()
    await expect(exportDialog).toBeHidden({ timeout: 30_000 })

    const savedPathsAfter = await electronApp.evaluate(() => (globalThis as typeof globalThis & { __savedExports?: string[] }).__savedExports ?? [])
    expect(savedPathsAfter.length).toBe(2)
    const losslessMp4 = savedPathsAfter[1]!
    expect((await stat(losslessMp4)).size).toBeGreaterThan(4_096)

    const losslessProbe = await probeMp4(ffprobePath, losslessMp4)
    expect(losslessProbe.videoCodec).toBeTruthy()
    expect(losslessProbe.duration).toBeGreaterThan(1)

    const losslessPlay = await verifyChromiumVideoPlayback(page, losslessMp4)
    expect(losslessPlay.width).toBe(losslessProbe.width)
    expect(losslessPlay.height).toBe(losslessProbe.height)
    expect(losslessPlay.duration).toBeGreaterThan(1)
    expect(losslessPlay.advancedSeconds).toBeGreaterThanOrEqual(0.25)
    expect(losslessPlay.nonEmptyPixels).toBe(true)
  })
})
