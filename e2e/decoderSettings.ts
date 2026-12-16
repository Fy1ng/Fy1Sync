import { expect, type RunningApplication } from './electron'
import { invoke, openSettings, setCheckedByLabel } from './helpers'

/** The production UI/IPC is the only writer; restart retains one disposable profile. */
export async function openCompatDetails(dialog: ReturnType<RunningApplication['page']['getByRole']>) {
  const details = dialog.locator('details').filter({ hasText: '兼容与排障' })
  if (!(await details.evaluate(node => (node as HTMLDetailsElement).open))) {
    await details.locator('summary').click()
  }
  await expect(details).toHaveAttribute('open', '')
  return details
}

export async function selectSoftwareDecoding(running: RunningApplication, enabled: boolean) {
  const dialog = await openSettings(running.page, '播放与对齐')
  const details = await openCompatDetails(dialog)
  const checkbox = details.getByRole('switch', { name: /^软件解码/ })
  await expect(checkbox).toBeEnabled()
  await setCheckedByLabel(checkbox, enabled)
  await expect(checkbox).toBeEnabled()
  await expect.poll(async () => {
    const state = await invoke(running.page, 'getDecoderPreferences', undefined)
    return state.ok && state.value.mode
  }).toBe(enabled ? 'software' : 'auto')
}

export async function decodingStartup(running: RunningApplication) {
  const preferences = await invoke(running.page, 'getDecoderPreferences', undefined)
  const switches = await running.application.evaluate(async ({ app }) => {
    const info = await app.getGPUInfo('complete') as { auxAttributes?: { overlayInfo?: Record<string, unknown> } }
    return {
      videoDisabled: app.commandLine.hasSwitch('disable-accelerated-video-decode'),
      gpuDisabled: app.commandLine.hasSwitch('disable-gpu'),
      gpuCompositingDisabled: app.commandLine.hasSwitch('disable-gpu-compositing'),
      directCompositionDisabled: app.commandLine.hasSwitch('disable-direct-composition'),
      videoOverlaysWorkaround: app.commandLine.getSwitchValue('disable_direct_composition_video_overlays'),
      overlayInfo: info.auxAttributes?.overlayInfo ?? null,
      features: app.getGPUFeatureStatus(),
    }
  })
  return { preferences, switches }
}
