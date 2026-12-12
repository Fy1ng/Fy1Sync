import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from './electron'
import { loadRecordingSource } from './recordingSources'
import { closeSourceDialog, loadSource, mediaTimes, openAlignOptions, openPlayer, seekBoth,
  setCheckedByLabel, setPlaying, waitForBothReady } from './helpers'

test('一路静音时按声音测量、回拨与复核，仅调试版提供监视器', async ({ page, electronApp }, testInfo) => {
  test.setTimeout(120_000)
  const ffmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }) }
  catch { test.skip(true, '需要可生成离线片源的 FFmpeg') }
  const root = path.resolve('e2e/.data')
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
    await setCheckedByLabel(options.getByRole('switch', { name: /比赛中保持对齐/ }))
    await setCheckedByLabel(options.getByRole('radio', { name: '2 分钟' }))
    await setCheckedByLabel(options.getByRole('radio', { name: '音频匹配' }))
    await expect(options.getByRole('radiogroup', { name: '画面复查间隔' })).toHaveCount(0)
    const appDir = path.resolve(process.env.STREAM_SYNC_E2E_APP_DIR || 'dist')
    let debug = false
    if (!process.env.STREAM_SYNC_E2E_EXECUTABLE) {
      debug = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8')).debug === true
      const assets = await readdir(path.join(appDir, 'client/assets'))
      for (const ext of ['.js', '.css']) {
        expect(assets.some(file => file.startsWith('AudioMonitorPage-') && file.endsWith(ext))).toBe(debug)
      }
    }
    const button = options.getByRole('button', { name: '音频匹配监视器' })
    const monitor = debug ? (await Promise.all([electronApp.waitForEvent('window'), button.click()]))[0] : null
    const spectrum = monitor?.getByRole('region', { name: '实时频谱' })
    if (monitor && spectrum) {
      await expect(monitor.getByRole('heading', { name: '音频匹配监视器' })).toBeVisible()
      await expect(monitor.getByText('等待两路连续播放')).toBeVisible()
      await expect(spectrum.getByText('等待频谱样本')).toBeVisible()
      expect(await monitor.evaluate(() => typeof window.streamSyncer)).toBe('undefined')
      const again = await openAlignOptions(page)
      await again.getByRole('button', { name: '音频匹配监视器' }).click()
      expect(electronApp.windows()).toHaveLength(2)
    } else {
      await expect(button).toHaveCount(0)
      expect(await page.evaluate(() => window.streamSyncer!.invoke('openAudioMonitor', undefined))).toMatchObject({ ok: false, code: 'unknown-method' })
      expect(await page.evaluate(async () => (await fetch('/audio-monitor')).status)).toBe(404)
      await page.keyboard.press('Escape')
    }
    expect(await page.locator('video.media-element').evaluateAll(nodes => nodes.every(v => (v as HTMLVideoElement).paused))).toBe(true)
    const muteState = () => page.locator('video.media-element').evaluateAll(nodes =>
      nodes.map(node => ({ muted: (node as HTMLVideoElement).muted, volume: (node as HTMLVideoElement).volume })))
    await page.locator('video.media-element[data-role="official"]').evaluate(node => { (node as HTMLVideoElement).muted = true })
    const before = await muteState()
    await setPlaying(page, true)
    if (monitor && spectrum) {
      const wave = monitor.getByRole('img', { name: '画面音量包络' }).locator('polygon')
      await expect(wave).toBeAttached()
      const firstEnvelope = await wave.getAttribute('points')
      await expect.poll(() => wave.getAttribute('points')).not.toBe(firstEnvelope)
      await expect(monitor.getByRole('img', { name: '解说音量包络' }).locator('polygon')).toBeAttached()
      await expect(spectrum).toContainText('画面主峰 1000 Hz')
      await expect(spectrum).toContainText('解说主峰 2000 Hz')
      await expect(spectrum.locator('polyline')).toHaveCount(2)
    }
    await page.getByRole('button', { name: '自动对齐', exact: true }).press('Enter')
    await page.getByRole('button', { name: '对齐选项', exact: true }).press('Enter')
    const progress = page.getByRole('dialog', { name: '对齐选项', exact: true })
    await expect(progress.getByRole('status')).toContainText('复核中', { timeout: 40_000 })
    await expect(progress).not.toContainText('秒后')
    await expect(progress.getByRole('status')).toContainText('已锁定，持续跟踪', { timeout: 70_000 })
    await expect(progress.getByRole('status')).toContainText('上次复核剩余偏差')
    await page.keyboard.press('Escape')
    expect(Math.abs((await mediaTimes(page)).lag)).toBeLessThan(0.15)
    if (monitor) {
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
    }
    expect(await muteState()).toEqual(before)
    // Stall commentary after lock, with the next scheduled run still two minutes away.
    const timings = await page.evaluateHandle(async () => {
      const video = (role: string) => document.querySelector<HTMLVideoElement>('video[data-role=' + role + ']')!
      const picture = video('official'), caster = video('commentary')
      const result = { seeks: 0, casterRateChanged: false, reactionMs: -1, recoveryMs: -1 }
      let resumed = Infinity
      for (const v of [picture, caster]) v.addEventListener('seeking', () => result.seeks++)
      caster.addEventListener('ratechange', () => { if (caster.playbackRate !== 1) result.casterRateChanged = true })
      picture.addEventListener('ratechange', () => {
        const elapsed = performance.now() - resumed
        if (elapsed >= 0 && picture.playbackRate < 0.99 && result.reactionMs < 0) result.reactionMs = elapsed
        if (picture.playbackRate === 1 && result.reactionMs >= 0 && result.recoveryMs < 0) result.recoveryMs = elapsed
      })
      caster.pause()
      // Count decoded media time: 420 ms of wall time can advance the picture much less.
      // Also ensure the net positive lag clears the 0.25 s assertion even if pre-stall lag was near -0.15 s.
      const resumeAt = picture.currentTime + 0.42
      const deadline = performance.now() + 5000
      while (picture.currentTime < resumeAt || picture.currentTime - caster.currentTime < 0.32) {
        if (performance.now() >= deadline) throw Error('测试画面在解说停顿期间没有前进 420 毫秒')
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      resumed = performance.now()
      await caster.play()
      return result
    })
    expect((await mediaTimes(page)).lag).toBeGreaterThan(0.25)
    await expect.poll(() => timings.evaluate(x => x.reactionMs), { timeout: 3500 }).toBeGreaterThanOrEqual(0)
    await expect.poll(async () => Math.abs((await mediaTimes(page)).lag), { timeout: 20_000 }).toBeLessThan(0.08)
    await expect.poll(() => page.locator('video[data-role=official]').evaluate((v: HTMLVideoElement) => v.playbackRate), { timeout: 5000 }).toBe(1)
    const recovery = await timings.jsonValue()
    expect(recovery).toMatchObject({ seeks: 0, casterRateChanged: false })
    await testInfo.attach('单路停顿实测', { contentType: 'application/json', body: JSON.stringify(recovery) })
    await timings.dispose()
    const measureOnly = await openAlignOptions(page)
    if (debug) {
      await measureOnly.getByRole('button', { name: '仅测量' }).click()
      if (monitor) {
        await expect(monitor.getByText('测量完成', { exact: true })).toBeVisible()
        await expect(monitor.getByRole('region', { name: '复核残差' })).toContainText('仅测量无需复核')
      } else {
        await expect(measureOnly).toContainText('测量时两路相差')
      }
    } else {
      await expect(measureOnly.getByRole('button', { name: '仅测量' })).toHaveCount(0)
    }
    await page.keyboard.press('Escape')
    await loadRecordingSource(page, 'official', path.join(fixture, 'no-audio.mp4'), 'no-audio')
    await waitForBothReady(page)
    await setPlaying(page, true)
    if (debug) {
      const withoutAudio = await openAlignOptions(page)
      await withoutAudio.getByRole('button', { name: '仅测量' }).click()
      await expect(withoutAudio).toContainText('没有可采集的音轨')
    } else {
      await page.getByRole('button', { name: '自动对齐', exact: true }).press('Enter')
      const withoutAudio = await openAlignOptions(page)
      await expect(withoutAudio).toContainText('没有可采集的音轨', { timeout: 20_000 })
    }
    if (monitor && spectrum) {
      await expect(monitor.getByRole('status')).toContainText('没有可采集的音轨')
      await expect(monitor.getByRole('img', { name: '候选时差相对得分' })).toHaveCount(0)
      await expect(spectrum.getByText('等待频谱样本')).toBeVisible()
      await expect(spectrum.locator('polyline')).toHaveCount(0)
      await monitor.close()
    }
    expect(electronApp.windows()).toHaveLength(1)
    await page.reload()
    await expect(page.getByRole('dialog', { name: '添加直播间' })).toBeVisible()
    await closeSourceDialog(page)
    const restored = await openAlignOptions(page)
    await expect(restored.getByRole('radio', { name: '音频匹配' })).toBeChecked()
    await setCheckedByLabel(restored.getByRole('radio', { name: '画面指纹' }))
    await expect(restored.getByRole('button', { name: '调整匹配区域' })).toBeVisible()
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    if (path.dirname(fixture) !== root) throw new Error('无效的测试目录')
    await rm(fixture, { recursive: true, force: true })
  }
})

test('两路时钟照常前进时发现节目内容错位并在下一次定时对齐前纠偏', async ({ page }, testInfo) => {
  test.setTimeout(100_000)
  const ffmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }) }
  catch { test.skip(true, '需要可生成离线片源的 FFmpeg') }
  const root = path.resolve('e2e/.data')
  await mkdir(root, { recursive: true })
  const fixture = await mkdtemp(path.join(root, 'content-drift-'))
  const encode = (args: string[]) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args],
    { cwd: fixture, windowsHide: true })
  try {
    encode(['-f', 'lavfi', '-i', 'color=black:s=96x64:r=5', '-f', 'lavfi', '-i',
      'anoisesrc=color=pink:seed=721:amplitude=0.15:sample_rate=48000', '-t', '75', '-c:v', 'libx264',
      '-g', '5', '-c:a', 'aac', '-movflags', '+faststart', 'picture.mp4'])
    // Remove 320 ms of sound at 28 s. Both containers retain continuous, normally advancing timestamps.
    encode(['-i', 'picture.mp4', '-filter_complex',
      '[0:a]asplit=2[a][b];[a]atrim=end_sample=1344000[a0];[b]atrim=start_sample=1359360,asetpts=PTS-STARTPTS[b0];[a0][b0]concat=n=2:v=0:a=1[out]',
      '-map', '0:v', '-map', '[out]', '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', 'caster.mp4'])
    const prefix = '/test-sources/' + path.basename(fixture)
    for (const stage of ['picture', 'caster']) {
      await mkdir(path.join(fixture, stage))
      encode(['-i', stage + '.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_segment_type', 'fmp4', stage + '/index.m3u8'])
      await page.route('app://app' + prefix + '/' + stage + '/*', async route => {
        const name = path.basename(new URL(route.request().url()).pathname)
        await route.fulfill({ contentType: name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
          body: await readFile(path.join(fixture, stage, name)) })
      })
    }
    await openPlayer(page)
    await loadSource(page, 'official', prefix + '/picture/index.m3u8')
    await loadSource(page, 'commentary', prefix + '/caster/index.m3u8')
    await waitForBothReady(page)
    await setPlaying(page, false)
    await seekBoth(page, 2, 2)
    const options = await openAlignOptions(page)
    await setCheckedByLabel(options.getByRole('switch', { name: /比赛中保持对齐/ }))
    await setCheckedByLabel(options.getByRole('radio', { name: '2 分钟' }))
    await setCheckedByLabel(options.getByRole('radio', { name: '音频匹配' }))
    await page.keyboard.press('Escape')
    await setPlaying(page, true)
    await page.getByRole('button', { name: '自动对齐', exact: true }).press('Enter')
    const status = (await openAlignOptions(page)).getByRole('status')
    await expect(status).toContainText('已锁定，持续跟踪', { timeout: 25_000 })
    await page.keyboard.press('Escape')
    const before = await mediaTimes(page)
    expect(before.commentary).toBeLessThan(28)
    expect(Math.abs(before.lag)).toBeLessThan(0.12)
    await expect.poll(async () => (await mediaTimes(page)).commentary, { timeout: 28_000 }).toBeGreaterThan(28)
    const picture = page.locator('video[data-role=official]')
    await expect.poll(() => picture.evaluate((v: HTMLVideoElement) => v.playbackRate), { timeout: 14_000 }).toBeGreaterThan(1.01)
    await expect.poll(async () => Math.abs((await mediaTimes(page)).lag - 0.32), { timeout: 18_000 }).toBeLessThan(0.08)
    const after = await mediaTimes(page)
    await testInfo.attach('节目漂移实测', { contentType: 'application/json',
      body: JSON.stringify({ injectedAt: 28, injectedSeconds: 0.32, before, after, residual: after.lag - 0.32 }) })
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    if (path.dirname(fixture) !== root) throw new Error('无效的测试目录')
    await rm(fixture, { recursive: true, force: true })
  }
})
