import { spawn } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { locateTool } from '../electron/toolLocator'
import { APP_ORIGIN, expect, launchApplication, test } from './electron'
import { closeSourceDialog, loadSource, openPlayer, setPlaying } from './helpers'

const SPIKE_FLV = path.resolve('.runtime-cache/llhls-spike/s2/live_4s_gop.flv')

async function createFlvFixture(targetPath: string): Promise<boolean> {
  if (existsSync(SPIKE_FLV)) {
    await copyFile(SPIKE_FLV, targetPath)
    return true
  }
  const ffmpeg = await locateTool('ffmpeg').catch(() => null)
  if (!ffmpeg) return false
  return await new Promise<boolean>(resolve => {
    const child = spawn(ffmpeg, [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=28',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=28',
      '-c:v', 'libx264', '-profile:v', 'high', '-bf', '2', '-g', '120', '-keyint_min', '120', '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-f', 'flv', targetPath,
    ], { windowsHide: true, stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
}

test.describe('experimental LL-HLS sub-second local DVR', () => {
  test.beforeAll(async () => {
    try { await locateTool('ffmpeg') }
    catch { test.skip(true, '缺少可执行 ffmpeg, 请设置 STREAM_SYNC_FFMPEG 或将 ffmpeg 加入 PATH.') }
  })

  test('streams sub-second fMP4 parts ahead of 4s GOP seals through app://, preserves rewind non-catchup, and drains waiters on stop', async () => {
    test.setTimeout(120_000)
    let fixtureCreated = false
    const running = await launchApplication('llhls-dvr', {
      seedUserData: async userDataDir => {
        await mkdir(userDataDir, { recursive: true })
        fixtureCreated = await createFlvFixture(path.join(userDataDir, 'llhls-e2e-fixture.flv'))
      },
    })
    try {
      test.skip(!fixtureCreated, '当前环境的 ffmpeg 不包含 libx264 编码器，无法生成 4s GOP 测试样片。')
      const { page, application } = running
      await page.goto(APP_ORIGIN + '/')
      await page.evaluate(() => {
        localStorage.setItem('stream-sync.onboarding.v1', JSON.stringify({ version: 1, status: 'skipped' }))
      })
      await openPlayer(page)

      const { url } = await application.evaluate(async () => {
        const harness = (globalThis as typeof globalThis & {
          __streamSyncerTest?: {
            bufferFixture(opts?: { lowLatency?: boolean; useUserDataFlv?: boolean }): Promise<{ url: string }>
          }
        }).__streamSyncerTest
        if (!harness) throw new Error('Main-process E2E buffer hook is unavailable')
        return await harness.bufferFixture({ lowLatency: true, useUserDataFlv: true })
      })
      expect(url.startsWith(APP_ORIGIN + '/buffer/')).toBe(true)

      // Wait for cold-start first full 4s GOP + initial parts to publish with LL-HLS capability headers
      await expect.poll(async () => page.evaluate(async playlist => {
        const res = await fetch(playlist, { cache: 'no-store' })
        if (!res.ok) return null
        const text = await res.text()
        const hasLlHeader = res.headers.get('x-fy1-llhls') === '1'
        const hasSeq1 = /^#EXT-X-MEDIA-SEQUENCE:1$/m.test(text)
        const hasPart = /^#EXT-X-PART:/m.test(text)
        const hasHint = /^#EXT-X-PRELOAD-HINT:TYPE=PART/m.test(text)
        const hasBlock = /CAN-BLOCK-RELOAD=YES/.test(text)
        return hasLlHeader && hasSeq1 && hasPart && hasHint && hasBlock
      }, url), { timeout: 25_000, intervals: [250, 500] }).toBe(true)

      await loadSource(page, 'official', url.slice(APP_ORIGIN.length))
      await closeSourceDialog(page)

      const video = page.locator('video[data-role="official"]')
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.readyState), { timeout: 20_000 }).toBeGreaterThanOrEqual(2)
      await setPlaying(page, true)
      await expect.poll(() => video.evaluate((node: HTMLVideoElement) => !node.paused && node.currentTime > 0.5), { timeout: 15_000 }).toBe(true)

      // Observe real Chromium buffered.end advances over 4.5s on a 4s-GOP stream:
      // sub-second LL-HLS must produce >= 4 distinct sub-second (~0.5s) steps rather than a single 4s jump.
      const subSecondSteps = await video.evaluate(async (node: HTMLVideoElement) => {
        const steps: number[] = []
        let lastEnd = node.buffered.length > 0 ? node.buffered.end(node.buffered.length - 1) : 0
        const deadline = performance.now() + 4_500
        while (performance.now() < deadline) {
          if (node.buffered.length > 0) {
            const end = node.buffered.end(node.buffered.length - 1)
            if (end - lastEnd >= 0.2 && end - lastEnd <= 1.2) {
              steps.push(Number((end - lastEnd).toFixed(3)))
              lastEnd = end
            } else if (end > lastEnd + 1.2) {
              lastEnd = end
            }
          }
          await new Promise(r => setTimeout(r, 120))
        }
        return {
          steps,
          width: node.videoWidth,
          height: node.videoHeight,
          errorCode: node.error?.code ?? null,
          rate: node.playbackRate,
        }
      })
      expect(subSecondSteps.errorCode).toBeNull()
      expect(subSecondSteps.width).toBe(640)
      expect(subSecondSteps.height).toBe(360)
      expect(subSecondSteps.rate).toBe(1)
      expect(subSecondSteps.steps.length).toBeGreaterThanOrEqual(4)

      // Verify real rendered pixels are readable for countdown recognition
      const pixelOk = await video.evaluate((node: HTMLVideoElement) => {
        const c = document.createElement('canvas')
        c.width = 4; c.height = 4
        const ctx = c.getContext('2d')
        if (!ctx) return false
        ctx.drawImage(node, 0, 0, 4, 4)
        return ctx.getImageData(0, 0, 4, 4).data.some(v => v > 0)
      })
      expect(pixelOk).toBe(true)

      // Rewind 4s into DVR window and confirm playback never auto-catches up or alters playbackRate
      const rewind = await video.evaluate(async (node: HTMLVideoElement) => {
        const before = node.currentTime
        const floor = node.seekable.length ? node.seekable.start(0) : 0
        const target = Math.max(floor + 0.5, before - 4)
        let rateChanges = 0
        const onRate = () => { if (node.playbackRate !== 1) rateChanges++ }
        node.addEventListener('ratechange', onRate)
        node.currentTime = target
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 2500)
          node.addEventListener('seeked', () => { clearTimeout(t); resolve() }, { once: true })
        })
        const afterSeek = node.currentTime
        const wallStart = performance.now()
        await new Promise(r => setTimeout(r, 3000))
        const wallSec = (performance.now() - wallStart) / 1000
        const afterHold = node.currentTime
        const liveEnd = node.seekable.length ? node.seekable.end(node.seekable.length - 1) : afterHold
        node.removeEventListener('ratechange', onRate)
        return {
          before,
          afterSeek,
          afterHold,
          wallSec,
          liveEnd,
          rateChanges,
          finalRate: node.playbackRate,
          errorCode: node.error?.code ?? null,
        }
      })
      expect(rewind.errorCode).toBeNull()
      expect(rewind.rateChanges).toBe(0)
      expect(rewind.finalRate).toBe(1)
      expect(rewind.afterHold - rewind.afterSeek).toBeLessThanOrEqual(rewind.wallSec + 0.75)
      expect(rewind.liveEnd - rewind.afterHold).toBeGreaterThan(2.5)

      // Stopping the role buffer must drain every blocking reload waiter to 0
      await page.evaluate(async () => {
        await window.streamSyncer?.invoke('stopBuffer', { role: 'official' })
      })
      await expect.poll(async () => application.evaluate(() => {
        const harness = (globalThis as typeof globalThis & { __streamSyncerTest?: { bufferWaiterCount(): number } }).__streamSyncerTest
        return harness?.bufferWaiterCount() ?? -1
      }), { timeout: 5_000 }).toBe(0)
    } finally {
      await running.close()
    }
  })
})
