import { _electron, expect, test } from '@playwright/test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { visibleE2eWindows } from './electron'

test('普通模式在生成播放地址前失败后仍能一键导出脱敏诊断', async () => {
  test.skip(!visibleE2eWindows, '本用例必须以 STREAM_SYNC_E2E=0 验证普通模式且不启用隐藏测试窗口; 设置 STREAM_SYNC_E2E_VISIBLE=1')
  const root = process.cwd()
  const dataRoot = path.join(root, 'e2e/.data')
  await mkdir(dataRoot, { recursive: true })
  const directory = await mkdtemp(path.join(dataRoot, 'diagnostics-'))
  const profile = path.join(directory, 'profile')
  const bootstrap = path.join(directory, 'ordinary-main.cjs')
  // Keep the app in its ordinary runtime mode, while this isolated test blocks external fetches.
  await writeFile(bootstrap, `Object.defineProperty(globalThis, 'fetch', { configurable: true, get: () => async () => { throw new Error('Offline diagnostic test'); }, set() {} });
require(${JSON.stringify(path.join(root, 'dist/electron/main.cjs'))});
`)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined
    && !/^STREAM_SYNC_|^ELECTRON_RUN_AS_NODE$|^NODE_OPTIONS$|^NODE_PATH$/i.test(name))) as Record<string, string>
  Object.assign(env, { STREAM_SYNC_E2E: '0', STREAM_SYNC_E2E_VISIBLE: visibleE2eWindows ? '1' : '0', STREAM_SYNC_USER_DATA_DIR: profile, STREAM_SYNC_DATA_DIR: profile,
    STREAM_SYNC_FFMPEG: path.join(directory, 'PRIVATE_PATH_missing-ffmpeg.exe'),
    STREAM_SYNC_FFPROBE: path.join(directory, 'PRIVATE_PATH_missing-ffprobe.exe'),
    STREAM_SYNC_YTDLP: path.join(directory, 'PRIVATE_PATH_missing-ytdlp.exe'),
  })
  const application = await _electron.launch({ args: [bootstrap, '--mute-audio'], cwd: root, env, timeout: 30_000 })
  try {
    const page = await application.firstWindow()
    await page.waitForURL('app://app/**')
    await page.waitForFunction(() => !!window.streamSyncer?.invoke)
    expect(await application.evaluate(() => ({ mode: process.env.STREAM_SYNC_E2E,
      testHook: '__streamSyncerTest' in globalThis }))).toEqual({ mode: '0', testHook: false })
    const before = await page.evaluate(() => window.streamSyncer!.invoke('getAcquisitionDiagnostics', undefined))
    expect(before).toMatchObject({ ok: true, value: { attempts: [] } })
    let resolvePage = page
    if (new URL(page.url()).pathname === '/start') {
      // Start Menu cannot directly start stream acquisition; resolution belongs to the Player window.
      expect(await page.evaluate(() => window.streamSyncer!.invoke('resolve', {
        input: 'https://www.youtube.com/watch?v=abcdefghijk', platform: 'youtube', role: 'official',
      }))).toMatchObject({ ok: false, code: 'forbidden' })
      const playerPromise = application.waitForEvent('window')
      await page.evaluate(() => window.streamSyncer!.invoke('openPlayerWindow', undefined))
      resolvePage = await playerPromise
      await resolvePage.waitForURL('app://app/player')
      await resolvePage.waitForFunction(() => !!window.streamSyncer?.invoke)
    }
    const failure = await resolvePage.evaluate(() => window.streamSyncer!.invoke('resolve', {
      input: 'https://www.youtube.com/watch?v=abcdefghijk', platform: 'youtube', role: 'official',
    }))
    expect(failure).toMatchObject({ ok: false, code: 'tool-not-executable' })

    await page.evaluate(() => {
      const original = HTMLAnchorElement.prototype.click
      HTMLAnchorElement.prototype.click = function () {
        if (this.download === 'Fy1Sync-feedback.txt') {
          const captured = window as typeof window & { __exportedReportText?: string }
          void fetch(this.href).then(response => response.text()).then(text => { captured.__exportedReportText = text })
          return
        }
        original.call(this)
      }
    })
    const skipTour = page.getByRole('button', { name: '跳过引导', exact: true })
    if (await skipTour.isVisible()) await skipTour.click()
    const skip = page.getByRole('button', { name: '跳过', exact: true })
    if (await skip.isVisible()) await skip.click()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('tab', { name: '通用', exact: true }).click()
    await settings.getByRole('tab', { name: '取流工具', exact: true }).click()
    await expect(settings.getByText(/最近卡顿|暂未记录到卡顿/)).toHaveCount(0)
    await expect(settings.getByRole('button', { name: '导出播放诊断', exact: true })).toHaveCount(0)
    await expect(settings.getByRole('button', { name: '导出诊断报告', exact: true })).toHaveCount(0)

    await settings.getByRole('tab', { name: '关于', exact: true }).click()
    const preview = settings.getByLabel('反馈内容预览')
    await expect(preview).toBeVisible()
    await expect(preview).toContainText('tool-not-executable')
    const previewText = (await preview.textContent()) ?? ''

    const saveButton = settings.getByRole('button', { name: '保存为文本文件', exact: true })
    await expect(saveButton).toBeEnabled()
    await saveButton.click()
    await expect(settings).toContainText('反馈内容已保存为文本文件')
    await expect.poll(() => page.evaluate(() => typeof (window as typeof window & { __exportedReportText?: string }).__exportedReportText === 'string')).toBe(true)
    const exportedText = await page.evaluate(() => (window as typeof window & { __exportedReportText?: string }).__exportedReportText ?? '')
    expect(exportedText).toBe(previewText)
    expect(exportedText).toContain('## 环境')
    expect(exportedText).toContain('tool-not-executable')
    expect(exportedText).not.toMatch(/PRIVATE_PATH|abcdefghijk|Cookie|userData|https:\/\/|proxyUrl|stderr/)
    expect(exportedText).not.toContain(directory)
  } finally {
    await application.close()
    if (path.dirname(directory) !== dataRoot || !path.basename(directory).startsWith('diagnostics-')) throw new Error('Invalid diagnostic test cleanup path')
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  }
})
