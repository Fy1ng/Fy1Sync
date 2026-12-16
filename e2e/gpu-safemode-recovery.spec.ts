import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from '@playwright/test'
import appPackage from '../package.json' with { type: 'json' }
import { expect, launchApplication } from './electron'
import { decodingRegion, decodingStartup } from './decoderSettings'
import { invoke, openPlayer, openSettings } from './helpers'

test('StartupGuard safe mode is visible in Decoding settings and recovers hardware acceleration on restart', async () => {
  let seededUserData = ''
  const running = await launchApplication('gpu-safemode-recovery', {
    softwareVideo: false,
    async seedUserData(userDataDir) {
      seededUserData = userDataDir
      await writeFile(path.join(userDataDir, 'startup-state.json'), JSON.stringify({
        version: 1,
        uncleanBoots: 0,
        gpuCrashCount: 0,
        rendererCrashCount: 0,
        disableHardwareAcceleration: true,
        safeModeReason: 'gpu-crash',
        disabledAppVersion: appPackage.version,
        lastStage: 'clean-exit',
        updatedAt: Date.now(),
      }))
    },
  })
  try {
    await openPlayer(running.page)
    const initialStartup = await decodingStartup(running)
    // Safe mode disables accelerated video decode in Chromium and reports truthful software effectiveMode without false CLI flag.
    expect(initialStartup.switches.videoDisabled).toBe(true)
    expect(initialStartup.preferences).toMatchObject({
      ok: true,
      value: { mode: 'auto', effectiveMode: 'software', restartRequired: false, forcedByCommandLine: false },
    })

    const initialHw = await invoke(running.page, 'getHardwareAccelerationState', undefined)
    expect(initialHw).toMatchObject({
      ok: true,
      value: {
        enabled: false,
        safeModeActive: true,
        persistedSafeMode: true,
        reason: 'gpu-crash',
        forcedByCommandLine: false,
        recoveryPending: false,
        canRecover: true,
        canRestartToRecover: true,
      },
    })

    const settings = await openSettings(running.page, '播放与对齐')
    const region = decodingRegion(settings)
    await expect(region.getByText('GPU 硬件加速', { exact: true })).toBeVisible()
    await expect(region.getByText('当前处于安全兼容模式（已禁用硬件加速），可能导致高 CPU 占用或播放卡顿')).toBeVisible()
    await expect(region.getByText(/此前检测到 GPU 进程多次异常退出/)).toBeVisible()

    await region.getByRole('button', { name: '恢复硬件加速（重启后生效）', exact: true }).click()
    await expect(region.getByText('已安排在下次启动时恢复硬件加速，当前会话仍处于安全兼容模式（重启应用后生效）')).toBeVisible()

    const persisted = JSON.parse(await readFile(path.join(seededUserData, 'startup-state.json'), 'utf8')) as Record<string, unknown>
    expect(persisted).toMatchObject({ disableHardwareAcceleration: false, hardwareAccelerationProbe: 'pending' })

    await running.restart()
    await openPlayer(running.page)
    const recoveredStartup = await decodingStartup(running)
    expect(recoveredStartup.switches.videoDisabled).toBe(false)
    const recoveredHw = await invoke(running.page, 'getHardwareAccelerationState', undefined)
    expect(recoveredHw).toMatchObject({
      ok: true,
      value: {
        enabled: true,
        safeModeActive: false,
        persistedSafeMode: false,
        recoveryPending: false,
        canRecover: false,
      },
    })

    const settingsAfter = await openSettings(running.page, '播放与对齐')
    const regionAfter = decodingRegion(settingsAfter)
    await expect(regionAfter.getByRole('switch', { name: /^软件解码/ })).toBeEnabled()
    await expect(regionAfter.locator('.safe-mode-card')).toHaveCount(0)
    await expect(regionAfter.locator('.note-warn')).toHaveCount(0)
    await expect(regionAfter.getByText('GPU 硬件加速', { exact: true })).toHaveCount(0)
  } finally {
    await running.close()
  }
})
