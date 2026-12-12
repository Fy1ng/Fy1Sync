import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from './electron'
import { loadSource, mediaTimes, openAlignOptions, openPlayer, seekBoth, setCheckedByLabel, setPlaying, waitForBothReady } from './helpers'

test('离线 TS 与 fMP4 共同变速时按源时间戳测量并持续复核', async ({ page }, testInfo) => {
  test.setTimeout(140_000)
  const ffmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || process.env.STREAM_SYNC_FFMPEG || 'ffmpeg'
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }) }
  catch { test.skip(true, '需要完整版 FFmpeg 生成带已知时差的本地 HLS 片源') }
  const root = path.resolve('e2e/.data')
  await mkdir(root, { recursive: true })
  const fixture = await mkdtemp(path.join(root, 'source-audio-clock-'))
  const delayMs = 4320
  const encode = (args: string[]) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], {
    cwd: fixture, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  try {
    encode(['-f', 'lavfi', '-i', 'color=black:s=96x64:r=5', '-f', 'lavfi', '-i',
      'anoisesrc=color=pink:seed=729:amplitude=0.18:sample_rate=48000', '-t', '100', '-g', '5',
      '-c:v', 'libx264', '-c:a', 'aac', '-b:a', '112k', 'common.mp4'])
    const prefix = '/test-sources/' + path.basename(fixture)
    for (const role of ['official', 'commentary'] as const) {
      await mkdir(path.join(fixture, role))
      const output = role === 'official' ? ['-c:a', 'copy', '-hls_segment_type', 'mpegts']
        : ['-af', 'adelay=' + delayMs + ':all=1', '-c:a', 'aac', '-b:a', '112k', '-hls_segment_type', 'fmp4']
      encode(['-i', 'common.mp4', '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-f', 'hls',
        '-hls_time', '2', '-hls_playlist_type', 'vod', ...output, role + '/index.m3u8'])
      await page.route('app://app' + prefix + '/' + role + '/*', async route => {
        const file = path.basename(new URL(route.request().url()).pathname)
        const contentType = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
          : file.endsWith('.ts') ? 'video/mp2t' : 'video/mp4'
        await route.fulfill({ contentType, body: await readFile(path.join(fixture, role, file)) })
      })
    }

    // If either source silently falls back to the presentation-clock sampler this
    // scenario cannot match, even at 1x. Actual media decode and analysis run unmocked.
    await page.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, 'captureStream', { configurable: true, value: undefined })
      const outputs: { blocks: number; first: number; last: number }[] = []
      Object.assign(window, { __sourceAudioOutputs: outputs })
      const Decoder = AudioDecoder
      window.AudioDecoder = class extends Decoder {
        constructor(options: AudioDecoderInit) {
          const record = { blocks: 0, first: 0, last: 0 }
          super({ ...options, output(audio) {
            if (!record.blocks) record.first = audio.timestamp
            record.last = audio.timestamp
            record.blocks++
            options.output(audio)
          } })
          outputs.push(record)
        }
      }
    })
    await openPlayer(page)
    await loadSource(page, 'official', prefix + '/official/index.m3u8')
    await loadSource(page, 'commentary', prefix + '/commentary/index.m3u8')
    await waitForBothReady(page)
    await setPlaying(page, false)
    await seekBoth(page, 18, 18)
    const options = await openAlignOptions(page)
    await setCheckedByLabel(options.getByRole('switch', { name: /比赛中保持对齐/ }), false)
    await setCheckedByLabel(options.getByRole('radio', { name: '音频匹配' }))
    await page.keyboard.press('Escape')
    await setPlaying(page, true)
    await page.evaluate(() => {
      for (const video of document.querySelectorAll<HTMLVideoElement>('video.media-element')) video.playbackRate = 1.04
    })
    const appDir = path.resolve(process.env.STREAM_SYNC_E2E_APP_DIR || 'dist')
    const debug = !process.env.STREAM_SYNC_E2E_EXECUTABLE
      && JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8')).debug === true
    const panel = await openAlignOptions(page)
    const expected = delayMs / 1000 + (await mediaTimes(page)).lag
    let actual: number | null = null
    if (debug) {
      await panel.getByRole('button', { name: '仅测量' }).click()
      const reading = panel.getByText(/测量时两路相差/)
      await expect(reading).toBeVisible({ timeout: 35_000 })
      actual = Number((await reading.innerText()).match(/([\d.]+) 秒/)?.[1])
      expect(Math.abs(actual - expected)).toBeLessThan(0.12)
      const outputs = await page.evaluate(() =>
        (window as Window & { __sourceAudioOutputs?: { blocks: number; first: number; last: number }[] }).__sourceAudioOutputs ?? [])
      expect(outputs.filter(output => output.blocks > 1 && output.last > output.first).length).toBeGreaterThanOrEqual(2)
    } else {
      await expect(panel.getByRole('button', { name: '仅测量' })).toHaveCount(0)
    }

    await setCheckedByLabel(panel.getByRole('switch', { name: /比赛中保持对齐/ }))
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '自动对齐', exact: true }).press('Enter')
    const status = (await openAlignOptions(page)).getByRole('status')
    await expect(status).toContainText('已锁定，持续跟踪', { timeout: 38_000 })
    if (!debug) {
      const outputs = await page.evaluate(() =>
        (window as Window & { __sourceAudioOutputs?: { blocks: number; first: number; last: number }[] }).__sourceAudioOutputs ?? [])
      expect(outputs.filter(output => output.blocks > 1 && output.last > output.first).length).toBeGreaterThanOrEqual(2)
    }
    const rates = await page.evaluateHandle(() => {
      const official = document.querySelector<HTMLVideoElement>('video.media-element[data-role="official"]')!
      const commentary = document.querySelector<HTMLVideoElement>('video.media-element[data-role="commentary"]')!
      const nativeRate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate')!
      let groupRate = 1
      let officialNudge = official.playbackRate
      // Compose the simulated shared speed with PlaybackRateArbiter's local drift nudge on `official`,
      // matching how real peerGroupRate composes multiplicatively instead of fighting the arbiter.
      Object.defineProperty(official, 'playbackRate', {
        configurable: true,
        get() { return nativeRate.get!.call(this) as number },
        set(value: number) {
          officialNudge = value
          nativeRate.set!.call(this, Math.round(groupRate * officialNudge * 1000) / 1000)
        },
      })
      let ticks = 0
      const start = performance.now()
      const apply = () => {
        groupRate = [1.04, 1.025, 0.98][ticks++ % 3]!
        nativeRate.set!.call(official, Math.round(groupRate * officialNudge * 1000) / 1000)
        nativeRate.set!.call(commentary, groupRate)
      }
      apply()
      const interval = window.setInterval(apply, 1000)
      return {
        elapsed: () => performance.now() - start,
        finish: () => {
          window.clearInterval(interval)
          delete (official as { playbackRate?: number }).playbackRate
          nativeRate.set!.call(official, officialNudge)
          nativeRate.set!.call(commentary, 1)
        },
      }
    })
    try {
      // The continuous lock expires after 30 s without fresh audio evidence.
      // Require it to stay visible throughout an entire expiry period.
      while ((await rates.evaluate(r => r.elapsed())) < 33_000) {
        await expect(status).toHaveAttribute('data-tracking', 'true', { timeout: 1200 })
        await page.waitForTimeout(700)
      }
      const final = await mediaTimes(page)
      expect(Math.abs(final.lag + delayMs / 1000)).toBeLessThan(0.14)
      await testInfo.attach('媒体时戳测量', { contentType: 'application/json', body: JSON.stringify({
        delayMs, expected, measured: actual, finalPlaybackDifference: final.lag, trackedForMs: await rates.evaluate(r => r.elapsed()),
      }) })
    } finally { await rates.evaluate(r => r.finish()); await rates.dispose() }
  } catch (error) {
    const state = await page.evaluate(() => ({
      status: document.querySelector('.align-status')?.textContent,
      decoders: (window as Window & { __sourceAudioOutputs?: { blocks: number; first: number; last: number }[] }).__sourceAudioOutputs,
      players: [...document.querySelectorAll<HTMLVideoElement>('video.media-element')].map(video => ({
        role: video.dataset.role, time: video.currentTime, rate: video.playbackRate, ready: video.readyState,
        buffered: Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]),
      })),
    })).catch(() => ({}))
    await testInfo.attach('失败时的播放器状态', { contentType: 'application/json', body: JSON.stringify(state) })
    throw error
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    if (path.dirname(fixture) !== root) throw new Error('无效的测试目录')
    await rm(fixture, { recursive: true, force: true })
  }
})
