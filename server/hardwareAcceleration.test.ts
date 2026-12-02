import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDesktopService, type DesktopService } from './api'
import { resolveConfig } from './config'
import {
  StartupGuard,
  createHardwareAccelerationService,
  type HardwareAccelerationService,
} from '../electron/startupGuard'

describe('hardware acceleration recovery IPC service', () => {
  let directory: string
  let guard: StartupGuard
  let scheduleRestart: ReturnType<typeof vi.fn<() => void>>
  let hardwareAcceleration: HardwareAccelerationService
  let service: DesktopService

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'stream-sync-hw-accel-ipc-'))
    const seed = new StartupGuard(directory, { appVersion: '0.6.1', now: () => 1_000 })
    seed.beginBoot()
    seed.recordGpuCrash()
    seed.recordGpuCrash()

    guard = new StartupGuard(directory, { appVersion: '0.6.1', now: () => 2_000 })
    guard.beginBoot()
    scheduleRestart = vi.fn<() => void>()
    hardwareAcceleration = createHardwareAccelerationService({
      guard,
      isPrimary: id => id === 1,
      scheduleRestart,
    })
    service = createDesktopService({
      dataDir: directory,
      proxy: resolveConfig({}).proxy,
      registerMedia: url => url,
      hardwareAcceleration,
    })
  })

  afterEach(async () => {
    service.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  it('exposes safe-mode state and persists deferred or immediate recovery', async () => {
    expect(await service.invoke('getHardwareAccelerationState', undefined, { senderId: 1 })).toEqual({
      ok: true,
      value: {
        enabled: false,
        safeModeActive: true,
        persistedSafeMode: true,
        reason: 'gpu-crash',
        forcedByCommandLine: false,
        recoveryPending: false,
        probing: false,
        probeTrigger: null,
        canRecover: true,
        canRestartToRecover: true,
      },
    })

    expect(await service.invoke('recoverHardwareAcceleration', { restart: false }, { senderId: 1 })).toMatchObject({
      ok: true,
      value: {
        restarting: false,
        state: {
          enabled: false,
          safeModeActive: true,
          persistedSafeMode: false,
          recoveryPending: true,
          canRecover: false,
          canRestartToRecover: true,
        },
      },
    })
    expect(scheduleRestart).not.toHaveBeenCalled()

    expect(await service.invoke('recoverHardwareAcceleration', { restart: true }, { senderId: 1 })).toMatchObject({
      ok: true,
      value: {
        restarting: true,
        state: { recoveryPending: true },
      },
    })
    expect(scheduleRestart).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, null, [], {}, { restart: 'true' }, { restart: 1 }, { restart: false, extra: true }])(
    'rejects invalid recovery arguments %j without mutating state',
    async args => {
      const spy = vi.spyOn(hardwareAcceleration, 'recover')
      expect(await service.invoke('recoverHardwareAcceleration', args, { senderId: 1 })).toMatchObject({
        ok: false,
        code: 'invalid-arguments',
      })
      expect(spy).not.toHaveBeenCalled()
    },
  )

  it('rejects read arguments, non-primary senders, and sanitizes unexpected write errors', async () => {
    expect(await service.invoke('getHardwareAccelerationState', {}, { senderId: 1 })).toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
    expect(await service.invoke('recoverHardwareAcceleration', { restart: false }, { senderId: 2 })).toMatchObject({
      ok: false,
      code: 'forbidden',
    })
    vi.spyOn(hardwareAcceleration, 'recover').mockImplementationOnce(() => {
      throw new Error('C:/Users/private/startup-state.json: EPERM')
    })
    expect(await service.invoke('recoverHardwareAcceleration', { restart: false }, { senderId: 1 })).toEqual({
      ok: false,
      code: 'settings-write-failed',
      message: '硬件加速恢复设置保存失败，请重试',
    })
  })
})
