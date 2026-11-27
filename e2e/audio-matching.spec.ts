import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from './electron'
import { loadRecordingSource } from './recordingSources'
import { closeSourceDialog, loadSource, mediaTimes, openAlignOptions, openPlayer, revealOverlay, seekBoth,
  setCheckedByLabel, setPlaying, waitForBothReady } from './helpers'

test('一路静音时按声音测量、回拨，并用新的声音复核', async ({ page }) => {
  test.setTimeout(120_000)
  const ffmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
  try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }) }
  catch { test.skip(true, '需要可生成离线片源的 FFmpeg') }
  const root = path.resolve('.runtime-cache/audio-match-e2e')
  await mkdir(root, { recursive: true })
  const fixture = await mkdtemp(path.join(root, 'audio-match-'))
  try {
    // Identical audio, featureless video. Only the deliberately different playheads can explain the lag.
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=5',
      '-f', 'lavfi', '-i', 'anoisesrc=color=pink:seed=113:amplitude=0.05', '-t', '80', '-c:v', 'libx264',
      '-g', '5', '-c:a', 'aac', '-movflags', '+faststart', path.join(fixture, 'source.mp4')], { windowsHide: true })
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'source.mp4', '-c', 'copy', '-f', 'hls',
      '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', 'index.m3u8'], { cwd: fixture, windowsHide: true })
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
    await page.keyboard.press('Escape')
    const muteState = () => page.locator('video.media-element').evaluateAll(nodes =>
      nodes.map(node => ({ muted: (node as HTMLVideoElement).muted, volume: (node as HTMLVideoElement).volume })))
    await page.locator('video.media-element[data-role="official"]').evaluate(node => { (node as HTMLVideoElement).muted = true })
    const before = await muteState()
    await setPlaying(page, true)
    await revealOverlay(page)
    await page.getByRole('button', { name: '自动对齐', exact: true }).click()
    await expect(page.getByText('已对齐', { exact: true })).toBeAttached({ timeout: 70_000 })
    expect(Math.abs((await mediaTimes(page)).lag)).toBeLessThan(0.15)
    expect(await muteState()).toEqual(before)
    await loadRecordingSource(page, 'official', path.join(fixture, 'no-audio.mp4'), 'no-audio')
    await waitForBothReady(page)
    await setPlaying(page, true)
    const withoutAudio = await openAlignOptions(page)
    await withoutAudio.getByRole('button', { name: '仅测量' }).click()
    await expect(withoutAudio).toContainText('没有可采集的音轨')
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
