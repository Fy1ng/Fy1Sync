import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { UpscaleDiagnostics } from '../src/media/upscale/renderer'
import { expect, test } from './electron'
import { fixturesReady, loadBothFixtures, openCameraFraming, openPlayer, revealOverlay, setCheckedByLabel } from './helpers'

const evidence = path.resolve('.runtime-cache/codex-s2b-20261101/validation/ui')

test('S2b 三档, 倍率, 同帧长按原图及短按快切', async ({ page }) => {
  test.setTimeout(30_000)
  test.skip(!fixturesReady(), '缺少本地测试源')
  await mkdir(evidence, { recursive: true })
  await openPlayer(page)
  await loadBothFixtures(page)
  const envHasWebGpu = await page.evaluate(async () => {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(opts?: unknown): Promise<unknown> } }).gpu
    try { return Boolean(await gpu?.requestAdapter({ powerPreference: 'high-performance' })) } catch { return false }
  })
  test.skip(!envHasWebGpu, '当前运行环境无可用 WebGPU 适配器')
  await openCameraFraming(page)
  await page.getByRole('dialog', { name: '摄像头小窗', exact: true }).getByRole('button', { name: '保存', exact: true }).click()
  const overlay = page.locator('.camera-overlay')
  await expect(overlay).toBeVisible()
  await expect(overlay).not.toHaveAttribute('data-upscale-reason', 'unsupported', { timeout: 30_000 })
  const reports: unknown[] = []
  for (const [tier, label] of [['off', '关'], ['performance', '省电'], ['quality', '画质']] as const) {
    await revealOverlay(page)
    await page.locator('.dock').getByRole('button', { name: '主播摄像头', exact: true }).click()
    const menu = page.getByRole('dialog', { name: '主播摄像头', exact: true })
    await setCheckedByLabel(menu.getByRole('radiogroup', { name: '小窗画质增强' }).getByRole('radio', { name: label, exact: true }))
    await expect(menu).toContainText('源裁剪:')
    await expect(menu).toContainText('输出物理:')
    await expect(menu).toContainText('实际倍率:')
    await expect(overlay).toHaveAttribute('data-upscale-mode', tier === 'off' ? '2d' : 'webgpu')
    if (tier === 'quality') await expect(overlay).toHaveAttribute('data-upscale-effective-tier', 'quality')
    await page.screenshot({ path: path.join(evidence, `${tier}-menu.png`) })
    await page.keyboard.press('Escape')
    if (tier === 'off') continue
    const gpu = overlay.locator('.camera-canvas-gpu')
    await overlay.focus()
    await page.keyboard.down('o')
    await expect(overlay).toHaveAttribute('data-upscale-compare', 'original')
    const before = await gpu.evaluate((canvas) => (canvas as HTMLCanvasElement & { upscaleDiagnostics: UpscaleDiagnostics }).upscaleDiagnostics)
    await page.screenshot({ path: path.join(evidence, `${tier}-hold-original.png`) })
    const after = await gpu.evaluate((canvas) => (canvas as HTMLCanvasElement & { upscaleDiagnostics: UpscaleDiagnostics }).upscaleDiagnostics)
    expect(after.frames).toBe(before.frames)
    await page.keyboard.up('o')
    await expect(overlay).toHaveAttribute('data-upscale-compare', 'processed')
    // Long press (>= 220ms) holds original comparison and must NOT swap main role on release.
    const bounds = await overlay.boundingBox()
    if (!bounds) throw new Error('摄像头小窗不可见')
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.down()
    await expect(overlay).toHaveAttribute('data-upscale-compare', 'original')
    await page.mouse.up()
    await expect(overlay).toHaveAttribute('data-upscale-compare', 'processed')
    await expect(page.locator('.theater-main video[data-role="official"]')).toHaveCount(1)
    await expect(overlay).toBeVisible()
    reports.push({ tier, before, after })
  }
  // Short click (< 220ms) after the tier loop triggers S5 quick-switch to commentary main stage.
  const bounds = await overlay.boundingBox()
  if (!bounds) throw new Error('摄像头小窗不可见')
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  await expect(page.locator('.theater-main video[data-role="commentary"]')).toHaveCount(1)
  await expect(overlay).toHaveCount(0)
  await writeFile(path.join(evidence, 'ui.json'), JSON.stringify(reports, null, 2) + '\n')
})
