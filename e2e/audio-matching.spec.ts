import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from './electron'
import { loadRecordingSource } from './recordingSources'
import { closeSourceDialog, loadSource, mediaTimes, openAlignOptions, openPlayer, seekBoth,
  setCheckedByLabel, setPlaying, waitForBothReady } from './helpers'

test('一路静音时按声音测量、回拨，并在独立窗口查看新声音的复核结果', async ({ page, electronApp }, testInfo) => {
  test.setTimeout(120_000)
  const ffmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }) }
  catch { test.skip(true, '需要可生成离线片源的 FFmpeg') }
  const root = path.resolve('.runtime-cache/audio-match-e2e')
  await mkdir(root, { recursive: true })
  const fixture = await mkdtemp(path.join(root, 'audio-match-'))
  try {
    // A common noise bed carries the lag. A distinct tone on each input identifies its spectrum trace.
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=5',
      '-f', 'lavfi', '-i', 'anoisesrc=color=pink:seed=113:amplitude=0.12',
      '-af', 'volume=0.08+0.92*abs(sin(1.1*t))*abs(sin(2.4*t)):eval=frame', '-t', '80', '-c:v', 'libx264',
      '-g', '5', '-c:a', 'aac', path.join(fixture, 'common.mp4')], { windowsHide: true })
    for (const frequency of [1000, 2000]) {
      const output = frequency === 1000 ? ['-movflags', '+faststart', 'source.mp4']
        : ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', 'index.m3u8']
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'common.mp4', '-f', 'lavfi',
        '-i', 'sine=frequency=' + frequency + ':sample_rate=48000', '-filter_complex',
        '[0:a][1:a]amix=inputs=2:duration=first:normalize=0[mixed]', '-map', '0:v:0', '-map', '[mixed]',
        '-c:v', 'copy', '-c:a', 'aac', ...output], { cwd: fixture, windowsHide: true })
    }
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'source.mp4', '-map', '0:v:0', '-c', 'copy',
      'no-audio.mp4'], { cwd: fixture, windowsHide: true })
    const url = '/test-sources/' + path.basename(fixture)
    for (const name of await readdir(fixture)) {
      if (name !== 'index.m3u8' && name !== 'init.mp4' && !name.endsWith('.m4s')) continue
      await page.route('app://app' + url + '/' + name, async route => {
        await route.fulfill({ contentType: name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
          body: await readFile(path.join(fixture, name)) })
      })
    }
    await openPlayer(page)
    await loadRecordingSource(page, 'official', path.join(fixture, 'source.mp4'))
    await loadSource(page, 'commentary', url + '/index.m3u8')
    await waitForBothReady(page)
    await setPlaying(page, false)
    await seekBoth(page, 10, 8)
    const options = await openAlignOptions(page)
    await setCheckedByLabel(options.getByRole('radio', { name: '音频匹配' }))
    const opened = electronApp.waitForEvent('window')
    await options.getByRole('button', { name: '音频匹配监视器' }).click()
    const monitor = await opened
    await expect(monitor.getByRole('heading', { name: '音频匹配监视器' })).toBeVisible()
    await expect(monitor.getByText('等待两路连续播放')).toBeVisible()
    const spectrum = monitor.getByRole('region', { name: '实时频谱' })
    await expect(spectrum.getByText('等待频谱样本')).toBeVisible()
    expect(await monitor.evaluate(() => typeof window.streamSyncer)).toBe('undefined')
    const again = await openAlignOptions(page)
    await again.getByRole('button', { name: '音频匹配监视器' }).click()
    expect(electronApp.windows()).toHaveLength(2)
    expect(await page.locator('video.media-element').evaluateAll(nodes => nodes.every(v => (v as HTMLVideoElement).paused))).toBe(true)
    const muteState = () => page.locator('video.media-element').evaluateAll(nodes =>
      nodes.map(node => ({ muted: (node as HTMLVideoElement).muted, volume: (node as HTMLVideoElement).volume })))
    await page.locator('video.media-element[data-role="official"]').evaluate(node => { (node as HTMLVideoElement).muted = true })
    const before = await muteState()
    await setPlaying(page, true)
    const wave = monitor.getByRole('img', { name: '画面音量包络' }).locator('polygon')
    await expect(wave).toBeAttached()
    const firstEnvelope = await wave.getAttribute('points')
    await expect.poll(() => wave.getAttribute('points')).not.toBe(firstEnvelope)
    await expect(monitor.getByRole('img', { name: '解说音量包络' }).locator('polygon')).toBeAttached()
    await expect(spectrum).toContainText('画面主峰 1000 Hz')
    await expect(spectrum).toContainText('解说主峰 2000 Hz')
    await expect(spectrum.locator('polyline')).toHaveCount(2)
    await page.getByRole('button', { name: '自动对齐', exact: true }).press('Enter')
    await expect(page.getByText('已对齐', { exact: true })).toBeAttached({ timeout: 70_000 })
    expect(Math.abs((await mediaTimes(page)).lag)).toBeLessThan(0.15)
    await expect(monitor.getByText('复核通过', { exact: true })).toBeVisible()
    for (const name of ['初测时差', '复核残差']) {
      await expect(monitor.getByRole('region', { name }).getByRole('img', { name: '候选时差相对得分' })).toBeVisible()
    }
    const initialLag = Number(await monitor.getByRole('region', { name: '初测时差' }).locator('.am-reading b').textContent())
    expect(initialLag).toBeGreaterThan(1400)
    expect(initialLag).toBeLessThan(2600)
    const residual = Number(await monitor.getByRole('region', { name: '复核残差' }).locator('.am-reading b').textContent())
    expect(Math.abs(residual)).toBeLessThanOrEqual(150)
    const screenshot = testInfo.outputPath('audio-monitor.png')
    await monitor.screenshot({ path: screenshot })
    await testInfo.attach('音频匹配监视器', { path: screenshot, contentType: 'image/png' })
    expect(await muteState()).toEqual(before)
    const measureOnly = await openAlignOptions(page)
    await measureOnly.getByRole('button', { name: '仅测量' }).click()
    await expect(monitor.getByText('测量完成', { exact: true })).toBeVisible()
    await expect(monitor.getByRole('region', { name: '复核残差' })).toContainText('仅测量无需复核')
    await page.keyboard.press('Escape')
    await loadRecordingSource(page, 'official', path.join(fixture, 'no-audio.mp4'), 'no-audio')
    await waitForBothReady(page)
    await setPlaying(page, true)
    const withoutAudio = await openAlignOptions(page)
    await withoutAudio.getByRole('button', { name: '仅测量' }).click()
    await expect(withoutAudio).toContainText('没有可采集的音轨')
    await expect(monitor.getByRole('status')).toContainText('没有可采集的音轨')
    await expect(monitor.getByRole('img', { name: '候选时差相对得分' })).toHaveCount(0)
    await expect(spectrum.getByText('等待频谱样本')).toBeVisible()
    await expect(spectrum.locator('polyline')).toHaveCount(0)
    await monitor.close()
    expect(electronApp.windows()).toHaveLength(1)
    await page.reload()
    await expect(page.getByRole('dialog', { name: '添加直播间' })).toBeVisible()
    await closeSourceDialog(page)
    const restored = await openAlignOptions(page)
    await expect(restored.getByRole('radio', { name: '音频匹配' })).toBeChecked()
    await setCheckedByLabel(restored.getByRole('radio', { name: '画面指纹' }))
    await expect(restored.getByRole('button', { name: '调整匹配区域' })).toBeVisible()
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})
