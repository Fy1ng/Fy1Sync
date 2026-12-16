/** Recording test sources must play smoothly before matching is explicitly requested. */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from './electron'
import { loadSource, openAlignOptions, openPlayer, seekBoth, setCheckedByLabel, setPlaying, waitForBothReady } from './helpers'
import { registerRecordingSource } from './recordingSources'

test('录像测试片源在两种对齐模式空闲时均正常播放, 且不加载已移除的旧 OCR Worker', async ({ page, electronApp }) => {
  test.setTimeout(90_000)
  const files = {
    official: process.env.STREAM_SYNC_PLAYBACK_OFFICIAL
      || fileURLToPath(new URL('../public/test-sources/auto-official.mp4', import.meta.url)),
    commentary: process.env.STREAM_SYNC_PLAYBACK_COMMENTARY
      || fileURLToPath(new URL('../public/test-sources/auto-commentary.mp4', import.meta.url)),
  } as const
  test.skip(!existsSync(files.official) || !existsSync(files.commentary), '缺少录像测试源，先运行 npm run fixtures')
  const spawnedWorkers: string[] = []
  page.on('worker', worker => {
    spawnedWorkers.push(worker.url())
  })
  // Register app:// recording routes before the initial navigation so Chromium's media loader binds the route interceptor.
  const inputs = {
    official: await registerRecordingSource(page, files.official, 'official'),
    commentary: await registerRecordingSource(page, files.commentary, 'commentary'),
  } as const
  await openPlayer(page)
  for (const role of ['official', 'commentary'] as const) {
    await loadSource(page, role, inputs[role])
  }
  await waitForBothReady(page)
  await seekBoth(page, 8, 8)
  await setPlaying(page, true)
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLVideoElement>('video.media-element')]
    .every(video => !video.seeking && video.readyState >= 3)), { timeout: 20_000 }).toBe(true)
  const gpu = await electronApp.evaluate(({ app }) => app.getGPUFeatureStatus())
  const media = await page.context().newCDPSession(page)
  const decoderProperties: unknown[] = []
  media.on('Media.playerPropertiesChanged', event => decoderProperties.push(event))
  await media.send('Media.enable')
  const reports = []
  for (const mode of ['画面指纹', '音频匹配']) {
    const options = await openAlignOptions(page)
    await setCheckedByLabel(options.getByRole('radio', { name: mode, exact: true }))
    await page.keyboard.press('Escape')
    const measurements = await page.evaluate(async () => {
      const videos = [...document.querySelectorAll<HTMLVideoElement>('video.media-element')]
      const before = videos.map(video => ({ role: video.dataset.role, time: video.currentTime, quality: video.getVideoPlaybackQuality() }))
      const longTasks: number[] = []
      const observer = new PerformanceObserver(list => { longTasks.push(...list.getEntries().map(entry => entry.duration)) })
      observer.observe({ type: 'longtask' })
      const startedAt = performance.now()
      await new Promise(resolve => setTimeout(resolve, 4000))
      observer.disconnect()
      const elapsed = (performance.now() - startedAt) / 1000
      return { elapsed, longTasks, videos: videos.map((video, index) => {
        const quality = video.getVideoPlaybackQuality()
        return { role: video.dataset.role, width: video.videoWidth, height: video.videoHeight,
          advanced: video.currentTime - before[index]!.time, beforeTime: before[index]!.time, afterTime: video.currentTime,
          paused: video.paused, seeking: video.seeking, rate: video.playbackRate, readyState: video.readyState,
          totalFrames: quality.totalVideoFrames - before[index]!.quality.totalVideoFrames,
          droppedFrames: quality.droppedVideoFrames - before[index]!.quality.droppedVideoFrames }
      }) }
    })
    reports.push({ mode, ...measurements })
    expect(spawnedWorkers.filter(url => url.includes('recognition.worker'))).toHaveLength(0)
    if (mode === '画面指纹') {
      // Idle frame-fingerprint mode must not spin up the audio matching worker before switching to audio mode.
      expect(spawnedWorkers.filter(url => url.includes('audioMatch.worker'))).toHaveLength(0)
    }
  }
  await test.info().attach('recording-source-playback', { body: JSON.stringify({ gpu, decoderProperties, reports }, null, 2), contentType: 'application/json' })
  for (const report of reports) for (const video of report.videos) {
    expect(video.advanced, JSON.stringify(report)).toBeGreaterThan(3.5)
    expect(video.totalFrames - video.droppedFrames, JSON.stringify(report)).toBeGreaterThan(75)
    expect(video.droppedFrames / Math.max(1, video.totalFrames), JSON.stringify(report)).toBeLessThan(.05)
  }
})
