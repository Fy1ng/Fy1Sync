import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GPU_SHADER_CACHES,
  HardwareAccelerationError,
  STARTUP_STATE_FILE,
  StartupGuard,
  TRANSIENT_CHROMIUM_CACHES,
  WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
  WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED,
  buildSafeRestartArgs,
  createHardwareAccelerationService,
  effectiveDecoderPreferenceState,
  isVersionUpgrade,
  isWindowsSandboxInitCrash,
  purgeTransientChromiumCaches,
} from './startupGuard'

const roots: string[] = []

function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-startup-guard-test-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('fy1sync-startup-guard-test-')) {
      throw new Error('Unexpected test cleanup path')
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('StartupGuard and transient cache self-healing', () => {
  it('tracks normal boot, healthy state, and short-lived clean exits without disabling GPU', () => {
    const root = makeTempRoot()
    const first = new StartupGuard(root, { now: () => 100 })
    expect(first.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      selfHealed: false,
      cachesPurged: [],
    })
    first.markWindowCreated()
    first.markCleanExit()

    const second = new StartupGuard(root, { now: () => 200 })
    const secondBoot = second.beginBoot()
    expect(secondBoot.disableHardwareAcceleration).toBe(false)
    expect(secondBoot.state.uncleanBoots).toBe(0)
    second.markHealthy()
    second.markCleanExit()
    expect(second.snapshot()).toMatchObject({
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: false,
      lastStage: 'clean-exit',
    })
  })

  it('auto-disables hardware acceleration and purges only allow-listed caches after GPU crash loop', () => {
    const root = makeTempRoot()
    for (const cache of TRANSIENT_CHROMIUM_CACHES) {
      const dir = path.join(root, cache)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'entry.bin'), 'corrupt-shader')
    }
    // User credentials, cookies, saved rooms, and local storage must never be touched.
    for (const preserved of ['login-cookies', 'douyu', 'rooms', 'events', 'Local Storage']) {
      const dir = path.join(root, preserved)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'keep.json'), '{"ok":true}')
    }

    const crashing = new StartupGuard(root, { now: () => 1_000 })
    expect(crashing.beginBoot().disableHardwareAcceleration).toBe(false)
    crashing.markWindowCreated()
    crashing.recordGpuCrash()
    crashing.recordGpuCrash()
    // Simulate Chromium C++ LOG(FATAL) 0x80000003 killing the process before before-quit.

    const recovered = new StartupGuard(root, { now: () => 2_000 })
    const decision = recovered.beginBoot()
    expect(decision.disableHardwareAcceleration).toBe(true)
    expect(decision.selfHealed).toBe(true)
    expect(decision.cachesPurged).toEqual([...TRANSIENT_CHROMIUM_CACHES])
    for (const cache of TRANSIENT_CHROMIUM_CACHES) {
      expect(fs.existsSync(path.join(root, cache))).toBe(false)
    }
    for (const preserved of ['login-cookies', 'douyu', 'rooms', 'events', 'Local Storage']) {
      expect(fs.readFileSync(path.join(root, preserved, 'keep.json'), 'utf8')).toBe('{"ok":true}')
    }

    recovered.markHealthy()
    recovered.markCleanExit()

    // Subsequent launch stays in stable software mode without repeatedly wiping HTTP cache once healthy.
    fs.mkdirSync(path.join(root, 'Cache'), { recursive: true })
    const third = new StartupGuard(root, { now: () => 3_000 })
    const thirdDecision = third.beginBoot()
    expect(thirdDecision.disableHardwareAcceleration).toBe(true)
    expect(thirdDecision.selfHealed).toBe(false)
    expect(fs.existsSync(path.join(root, 'Cache'))).toBe(true)

    // Explicit CLI flag --enable-hardware-acceleration resets safe mode.
    const reenabled = new StartupGuard(root, { forceHardwareAcceleration: true, now: () => 4_000 })
    expect(reenabled.beginBoot().disableHardwareAcceleration).toBe(false)
  })

  it('triggers safe-mode self-healing after repeated interrupted boots even without JS crash callbacks', () => {
    const root = makeTempRoot()
    fs.mkdirSync(path.join(root, 'GPUCache'), { recursive: true })

    new StartupGuard(root).beginBoot()
    const second = new StartupGuard(root)
    expect(second.beginBoot().disableHardwareAcceleration).toBe(false)

    const third = new StartupGuard(root)
    const decision = third.beginBoot()
    expect(decision.disableHardwareAcceleration).toBe(true)
    expect(decision.selfHealed).toBe(true)
    expect(decision.cachesPurged).toContain('GPUCache')
  })

  it('supports manual prepareSafeRestart, tolerates corrupt state, and never follows cache junctions', () => {
    const root = makeTempRoot()
    const outside = makeTempRoot()
    fs.writeFileSync(path.join(outside, 'external.txt'), 'protected')
    fs.symlinkSync(outside, path.join(root, 'GPUCache'), process.platform === 'win32' ? 'junction' : 'dir')
    fs.mkdirSync(path.join(root, 'Code Cache'), { recursive: true })
    fs.writeFileSync(path.join(root, STARTUP_STATE_FILE), '\u0000\u0000{corrupt')

    expect(purgeTransientChromiumCaches(root, ['GPUCache', 'login-cookies'])).toEqual([])
    expect(fs.readFileSync(path.join(outside, 'external.txt'), 'utf8')).toBe('protected')

    const guard = new StartupGuard(root)
    const purged = guard.prepareSafeRestart()
    expect(purged).toEqual(['Code Cache'])
    expect(fs.readFileSync(path.join(outside, 'external.txt'), 'utf8')).toBe('protected')

    const relaunched = new StartupGuard(root)
    expect(relaunched.beginBoot().disableHardwareAcceleration).toBe(true)
    expect(relaunched.hardwareAccelerationState()).toMatchObject({
      enabled: false,
      safeModeActive: true,
      persistedSafeMode: true,
      reason: 'manual-safe-restart',
      canRecover: true,
      canRestartToRecover: true,
    })
  })

  it('recovers hardware acceleration via a single-shot probe and re-engages safe mode on first probe crash', () => {
    const root = makeTempRoot()
    const crashing = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    crashing.beginBoot()
    crashing.recordGpuCrash()
    crashing.recordGpuCrash()

    // Safe mode boot on same version stays disabled and exposes recovery metadata.
    const safeMode = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    const safeDecision = safeMode.beginBoot()
    expect(safeDecision.disableHardwareAcceleration).toBe(true)
    expect(safeDecision.disableReason).toBe('gpu-crash')
    expect(safeMode.hardwareAccelerationState()).toEqual({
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
    })

    // User arms recovery BEFORE markHealthy() fires; markHealthy() during safe mode must preserve the armed probe.
    const pendingState = safeMode.prepareHardwareAccelerationRecovery()
    expect(pendingState).toMatchObject({
      enabled: false,
      safeModeActive: true,
      persistedSafeMode: false,
      recoveryPending: true,
      canRecover: false,
      canRestartToRecover: true,
    })
    safeMode.markHealthy()
    safeMode.markCleanExit()
    expect(safeMode.snapshot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: 'pending',
      lastStage: 'clean-exit',
    })

    // Create GPU shader cache + HTTP cache to verify recovery probe purges only GPU shader caches.
    fs.mkdirSync(path.join(root, 'GPUCache'), { recursive: true })
    fs.mkdirSync(path.join(root, 'Cache'), { recursive: true })

    // Next launch runs the single-shot recovery probe with hardware acceleration enabled.
    const probeFailed = new StartupGuard(root, { appVersion: '0.6.1', now: () => 3_000 })
    const probeDecision = probeFailed.beginBoot()
    expect(probeDecision).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'user-recovery',
      disableReason: null,
    })
    expect(probeDecision.cachesPurged).toEqual(['GPUCache'])
    expect(fs.existsSync(path.join(root, 'GPUCache'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'Cache'))).toBe(true)
    expect(probeFailed.hardwareAccelerationState()).toMatchObject({
      enabled: true,
      safeModeActive: false,
      probing: true,
      probeTrigger: 'user-recovery',
    })

    // Simulate a hard crash during the probe boot (before markHealthy / before-quit).
    probeFailed.markWindowCreated()
    const afterCrash = new StartupGuard(root, { appVersion: '0.6.1', now: () => 4_000 })
    const fallbackDecision = afterCrash.beginBoot()
    expect(fallbackDecision).toMatchObject({
      disableHardwareAcceleration: true,
      selfHealed: true,
      hardwareAccelerationProbe: false,
      disableReason: 'unclean-boot',
    })
    expect(afterCrash.snapshot()).toMatchObject({
      disableHardwareAcceleration: true,
      safeModeReason: 'unclean-boot',
      disabledAppVersion: '0.6.1',
    })
    afterCrash.markHealthy()

    // User retries again after updating drivers and this time reaches markHealthy().
    afterCrash.prepareHardwareAccelerationRecovery()
    afterCrash.markCleanExit()
    const probeSuccess = new StartupGuard(root, { appVersion: '0.6.1', now: () => 5_000 })
    expect(probeSuccess.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'user-recovery',
    })
    probeSuccess.markWindowCreated()
    probeSuccess.markHealthy()
    expect(probeSuccess.snapshot().hardwareAccelerationProbe).toBeUndefined()
    expect(probeSuccess.hardwareAccelerationState()).toMatchObject({
      enabled: true,
      safeModeActive: false,
      persistedSafeMode: false,
      probing: false,
      canRecover: false,
      canRestartToRecover: false,
    })
    probeSuccess.markCleanExit()

    // Subsequent normal launch runs with hardware acceleration without probing.
    const normal = new StartupGuard(root, { appVersion: '0.6.1', now: () => 6_000 })
    expect(normal.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: false,
      probeTrigger: null,
    })
  })

  it('re-engages safe mode immediately on a single GPU or renderer crash during a recovery probe', () => {
    for (const kind of ['gpu', 'renderer'] as const) {
      const root = makeTempRoot()
      const initial = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
      initial.beginBoot()
      initial.prepareSafeRestart()

      const safe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
      safe.beginBoot()
      safe.prepareHardwareAccelerationRecovery()
      safe.markCleanExit()

      const probing = new StartupGuard(root, { appVersion: '0.6.1', now: () => 3_000 })
      expect(probing.beginBoot().hardwareAccelerationProbe).toBe(true)
      if (kind === 'gpu') probing.recordGpuCrash()
      else probing.recordRendererCrash()

      expect(probing.snapshot()).toMatchObject({
        disableHardwareAcceleration: true,
        safeModeReason: kind === 'gpu' ? 'gpu-crash' : 'renderer-crash',
        disabledAppVersion: '0.6.1',
      })
      // Even if markHealthy fires after Chromium internally falls back to SwiftShader, safe mode stays armed for next launch.
      probing.markHealthy()
      expect(probing.snapshot().disableHardwareAcceleration).toBe(true)
      expect(probing.hardwareAccelerationState()).toMatchObject({
        enabled: true,
        safeModeActive: false,
        persistedSafeMode: true,
        reason: kind === 'gpu' ? 'gpu-crash' : 'renderer-crash',
        canRecover: true,
        canRestartToRecover: false,
      })
    }
  })

  it('probes hardware acceleration once on SemVer upgrade for crash-triggered safe mode, preserves legacy/manual safe mode, and rejects downgrades', () => {
    expect(isVersionUpgrade('0.6.1', '0.6.2')).toBe(true)
    expect(isVersionUpgrade('0.6.2-beta.1', '0.6.2')).toBe(true)
    expect(isVersionUpgrade('0.6.2', '0.6.2')).toBe(false)
    expect(isVersionUpgrade('0.6.2', '0.6.1')).toBe(false)
    expect(isVersionUpgrade('0.6.2', '0.6.2-beta.1')).toBe(false)
    expect(isVersionUpgrade(undefined, '0.6.2')).toBe(false)
    expect(isVersionUpgrade('1.0.0-01', '1.0.0')).toBe(false)
    expect(isVersionUpgrade('1.0.0', '1.0.0+bad..meta')).toBe(false)
    expect(isVersionUpgrade('1.0.0-9007199254740992', '1.0.0-9007199254740993')).toBe(true)

    // Legacy v0.6.1 state without safeModeReason or disabledAppVersion stays in safe mode for explicit UI recovery.
    const legacyRoot = makeTempRoot()
    fs.writeFileSync(path.join(legacyRoot, STARTUP_STATE_FILE), JSON.stringify({
      version: 1,
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: true,
      lastStage: 'clean-exit',
      updatedAt: 1_000,
    }))
    const legacyBoot = new StartupGuard(legacyRoot, { appVersion: '0.6.2', now: () => 2_000 })
    expect(legacyBoot.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      hardwareAccelerationProbe: false,
      disableReason: 'persisted',
    })

    // Crash-triggered safe mode in 0.6.1 auto-probes once upon upgrading to 0.6.2.
    const root = makeTempRoot()
    const crashing = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    crashing.beginBoot()
    crashing.recordGpuCrash()
    crashing.recordGpuCrash()
    const safeOnOld = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_500 })
    expect(safeOnOld.beginBoot().disableHardwareAcceleration).toBe(true)
    safeOnOld.markHealthy()
    safeOnOld.markCleanExit()

    for (const cache of GPU_SHADER_CACHES) fs.mkdirSync(path.join(root, cache), { recursive: true })
    fs.mkdirSync(path.join(root, 'Cache'), { recursive: true })

    // Upgrade to 0.6.2 triggers a single-shot auto-probe and clears only GPU shader caches.
    const upgraded = new StartupGuard(root, { appVersion: '0.6.2', now: () => 2_000 })
    const upgradeDecision = upgraded.beginBoot()
    expect(upgradeDecision).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'app-upgrade',
    })
    expect(upgradeDecision.cachesPurged).toEqual([...GPU_SHADER_CACHES])
    expect(fs.existsSync(path.join(root, 'Cache'))).toBe(true)

    // If the upgrade probe crashes, 0.6.2 locks safe mode and does NOT keep retrying on 0.6.2 or on downgrade to 0.6.1.
    const crashedUpgrade = new StartupGuard(root, { appVersion: '0.6.2', now: () => 3_000 })
    expect(crashedUpgrade.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      selfHealed: true,
      disableReason: 'unclean-boot',
    })
    crashedUpgrade.markHealthy()
    crashedUpgrade.markCleanExit()

    const stableOnSameVersion = new StartupGuard(root, { appVersion: '0.6.2', now: () => 4_000 })
    expect(stableOnSameVersion.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      selfHealed: false,
      hardwareAccelerationProbe: false,
    })
    stableOnSameVersion.markHealthy()
    stableOnSameVersion.markCleanExit()

    const downgraded = new StartupGuard(root, { appVersion: '0.6.1', now: () => 4_500 })
    expect(downgraded.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      hardwareAccelerationProbe: false,
    })
    downgraded.markHealthy()
    downgraded.markCleanExit()

    // Upgrading strictly higher to 0.6.3 retries once and succeeds after markHealthy().
    const nextUpgrade = new StartupGuard(root, { appVersion: '0.6.3', now: () => 5_000 })
    expect(nextUpgrade.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'app-upgrade',
    })
    nextUpgrade.markHealthy()
    nextUpgrade.markCleanExit()
    expect(new StartupGuard(root, { appVersion: '0.6.3', now: () => 6_000 }).beginBoot().disableHardwareAcceleration).toBe(false)

    // Manual safe restart must NOT be silently auto-probed on upgrade.
    const manualRoot = makeTempRoot()
    const manual = new StartupGuard(manualRoot, { appVersion: '0.6.2', now: () => 1_000 })
    manual.prepareSafeRestart()
    const afterUpgradeManual = new StartupGuard(manualRoot, { appVersion: '0.6.3', now: () => 2_000 })
    expect(afterUpgradeManual.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      hardwareAccelerationProbe: false,
      disableReason: 'manual-safe-restart',
    })
  })

  it('refuses to start a recovery or upgrade probe when persisting the active probe sentinel fails', () => {
    const root = makeTempRoot()
    const seed = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    seed.beginBoot()
    seed.prepareSafeRestart()
    const safe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    safe.beginBoot()
    safe.prepareHardwareAccelerationRecovery()
    safe.markCleanExit()

    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    })
    try {
      const blockedUserProbe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 3_000 })
      expect(blockedUserProbe.beginBoot()).toMatchObject({
        disableHardwareAcceleration: true,
        hardwareAccelerationProbe: false,
      })

      const upgradeRoot = makeTempRoot()
      fs.writeFileSync(path.join(upgradeRoot, STARTUP_STATE_FILE), JSON.stringify({
        version: 1,
        uncleanBoots: 0,
        gpuCrashCount: 0,
        rendererCrashCount: 0,
        disableHardwareAcceleration: true,
        safeModeReason: 'gpu-crash',
        disabledAppVersion: '0.6.1',
        lastStage: 'clean-exit',
        updatedAt: 1_000,
      }))
      const blockedUpgradeProbe = new StartupGuard(upgradeRoot, { appVersion: '0.6.2', now: () => 3_000 })
      expect(blockedUpgradeProbe.beginBoot()).toMatchObject({
        disableHardwareAcceleration: true,
        hardwareAccelerationProbe: false,
      })
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('does not fail an unrun pending probe when a --disable-gpu session crashes or interrupts', () => {
    const root = makeTempRoot()
    const seed = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    seed.prepareSafeRestart()
    const safe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    safe.beginBoot()
    safe.prepareHardwareAccelerationRecovery()
    safe.markCleanExit()

    // Launch with --disable-gpu and encounter repeated interrupted exits + renderer crashes.
    for (let attempt = 0; attempt < 3; attempt++) {
      const cliRun = new StartupGuard(root, { forceDisableGpu: true, appVersion: '0.6.1', now: () => 3_000 + attempt * 100 })
      expect(cliRun.beginBoot()).toMatchObject({
        disableHardwareAcceleration: true,
        hardwareAccelerationProbe: false,
        disableReason: 'command-line',
      })
      cliRun.markWindowCreated()
      cliRun.recordRendererCrash()
      cliRun.recordRendererCrash()
      expect(cliRun.snapshot()).toMatchObject({
        hardwareAccelerationProbe: 'pending',
        disableHardwareAcceleration: false,
        uncleanBoots: 0,
        rendererCrashCount: 0,
      })
    }

    // Removing --disable-gpu must still execute the pending recovery probe with clean counters,
    // even across a short-lived clean exit before markHealthy().
    const realProbe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 4_000 })
    expect(realProbe.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'user-recovery',
    })
    realProbe.markCleanExit()
    const secondProbe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 5_000 })
    expect(secondProbe.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'user-recovery',
    })
  })

  it('preserves crash counts and stage recorded during the current boot even if markHealthy runs later', () => {
    const root = makeTempRoot()
    const guard = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    guard.beginBoot()
    guard.markWindowCreated()
    guard.recordGpuCrash()
    expect(guard.snapshot().gpuCrashCount).toBe(1)
    guard.markHealthy()
    expect(guard.snapshot()).toMatchObject({
      gpuCrashCount: 1,
      lastStage: 'window-created',
    })
    guard.recordGpuCrash()
    expect(guard.snapshot()).toMatchObject({
      gpuCrashCount: 2,
      disableHardwareAcceleration: true,
      safeModeReason: 'gpu-crash',
    })
  })

  it('reconciles effectiveDecoderPreferenceState with StartupGuard safe mode without falsely flagging CLI overrides', () => {
    expect(effectiveDecoderPreferenceState(
      { mode: 'auto', effectiveMode: 'auto', restartRequired: false, forcedByCommandLine: false },
      true,
    )).toEqual({
      mode: 'auto',
      effectiveMode: 'software',
      restartRequired: false,
      forcedByCommandLine: false,
    })
    expect(effectiveDecoderPreferenceState(
      { mode: 'software', effectiveMode: 'auto', restartRequired: true, forcedByCommandLine: false },
      true,
    )).toEqual({
      mode: 'software',
      effectiveMode: 'software',
      restartRequired: false,
      forcedByCommandLine: false,
    })
    expect(effectiveDecoderPreferenceState(
      { mode: 'auto', effectiveMode: 'software', restartRequired: true, forcedByCommandLine: true },
      true,
    )).toEqual({
      mode: 'auto',
      effectiveMode: 'software',
      restartRequired: true,
      forcedByCommandLine: true,
    })
    const normal = { mode: 'software' as const, effectiveMode: 'auto' as const, restartRequired: true, forcedByCommandLine: false }
    expect(effectiveDecoderPreferenceState(normal, false)).toBe(normal)
  })

  it('does not persist forceDisableGpu overrides into startup-state.json', () => {
    const root = makeTempRoot()
    const forced = new StartupGuard(root, { forceDisableGpu: true, appVersion: '0.6.1', now: () => 1_000 })
    expect(forced.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      disableReason: 'command-line',
    })
    expect(forced.hardwareAccelerationState()).toMatchObject({
      enabled: false,
      safeModeActive: false,
      persistedSafeMode: false,
      forcedByCommandLine: true,
      reason: 'command-line',
      canRecover: false,
      canRestartToRecover: false,
    })
    forced.markHealthy()
    forced.markCleanExit()

    // Removing --disable-gpu restores hardware acceleration automatically on next launch.
    const normal = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    expect(normal.beginBoot().disableHardwareAcceleration).toBe(false)
  })

  it('throws and keeps in-memory state intact when recovery persistence fails', () => {
    const root = makeTempRoot()
    const guard = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    guard.prepareSafeRestart()
    const safe = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    safe.beginBoot()
    // Replace startup-state.json with a directory so atomic write/rename fails cleanly.
    fs.rmSync(path.join(root, STARTUP_STATE_FILE))
    fs.mkdirSync(path.join(root, STARTUP_STATE_FILE))

    expect(() => safe.prepareHardwareAccelerationRecovery()).toThrow(HardwareAccelerationError)
    expect(safe.snapshot().disableHardwareAcceleration).toBe(true)
    expect(safe.hardwareAccelerationState().persistedSafeMode).toBe(true)
  })

  it('enforces authorization, CLI guards, idempotency, and restart serialization in HardwareAccelerationService', () => {
    const root = makeTempRoot()
    const seed = new StartupGuard(root, { appVersion: '0.6.1', now: () => 1_000 })
    seed.prepareSafeRestart()
    const guard = new StartupGuard(root, { appVersion: '0.6.1', now: () => 2_000 })
    guard.beginBoot()
    const scheduleRestart = vi.fn()
    let allowRestart = true
    const service = createHardwareAccelerationService({
      guard,
      isPrimary: id => id === 1,
      canRestart: () => allowRestart,
      scheduleRestart,
    })

    // Non-primary sender is rejected before mutating state.
    expect(() => service.recover({ restart: false }, { senderId: 2 })).toThrowError(expect.objectContaining({ code: 'forbidden' }))
    expect(guard.snapshot().disableHardwareAcceleration).toBe(true)

    // Deferred recovery clears safe mode without restarting, and repeated non-restart calls are idempotent.
    const deferred = service.recover({ restart: false }, { senderId: 1 })
    expect(deferred).toMatchObject({ restarting: false, state: { recoveryPending: true, persistedSafeMode: false, canRestartToRecover: true } })
    expect(service.recover({ restart: false }, { senderId: 1 })).toMatchObject({ restarting: false, state: { recoveryPending: true } })
    expect(scheduleRestart).not.toHaveBeenCalled()

    // Restart blocked while quitting/updating.
    allowRestart = false
    expect(() => service.recover({ restart: true }, { senderId: 1 })).toThrowError(expect.objectContaining({ code: 'busy' }))
    expect(scheduleRestart).not.toHaveBeenCalled()

    // Restart succeeds once and rejects re-entrant calls.
    allowRestart = true
    expect(service.recover({ restart: true }, { senderId: 1 })).toMatchObject({ restarting: true, state: { recoveryPending: true } })
    expect(scheduleRestart).toHaveBeenCalledTimes(1)
    expect(() => service.recover({ restart: true }, { senderId: 1 })).toThrowError(expect.objectContaining({ code: 'busy' }))

    // CLI-forced GPU disable rejects restart recovery.
    const cliGuard = new StartupGuard(makeTempRoot(), { forceDisableGpu: true, appVersion: '0.6.1' })
    cliGuard.beginBoot()
    const cliService = createHardwareAccelerationService({ guard: cliGuard, scheduleRestart: vi.fn() })
    expect(() => cliService.recover({ restart: true })).toThrowError(expect.objectContaining({ code: 'forced-by-command-line' }))
    expect(() => cliService.recover({ restart: false })).toThrowError(expect.objectContaining({ code: 'forced-by-command-line' }))
  })

  it.each([WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE, WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED])(
    'records Windows startup breakpoint %s without persisting a sandbox override', exitCode => {
      expect(isWindowsSandboxInitCrash({ platform: 'win32', reason: 'crashed', exitCode })).toBe(true)
      expect(isWindowsSandboxInitCrash({ platform: 'linux', reason: 'crashed', exitCode })).toBe(false)
      expect(isWindowsSandboxInitCrash({ platform: 'win32', reason: 'oom', exitCode })).toBe(false)
      expect(isWindowsSandboxInitCrash({ platform: 'win32', reason: 'crashed', exitCode: -1 })).toBe(false)

      const root = makeTempRoot()
      const guard = new StartupGuard(root, { now: () => 1000 })
      guard.beginBoot()
      guard.markWindowCreated()
      guard.recordRendererCrash()
      const stateFile = path.join(root, STARTUP_STATE_FILE)
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      expect(state).toMatchObject({ rendererCrashCount: 1, lastStage: 'window-created', disableHardwareAcceleration: false })
      expect(state).not.toHaveProperty('disableSandboxFallback')
      expect(state).not.toHaveProperty('sandboxFallbackAttempts')

      const next = new StartupGuard(root, { now: () => 2000 })
      expect(next.beginBoot()).toMatchObject({ disableHardwareAcceleration: false, state: { rendererCrashCount: 1 } })
      expect(buildSafeRestartArgs(['Fy1Sync.exe', '--disable-gpu'])).toEqual(['--disable-gpu'])
    },
  )

  it('drops sandbox fallback state from old launches and sandbox overrides from recovery arguments', () => {
    const root = makeTempRoot()
    const stateFile = path.join(root, STARTUP_STATE_FILE)
    const guard = new StartupGuard(root, { now: () => 1000 })
    guard.beginBoot()
    guard.markCleanExit()
    fs.writeFileSync(stateFile, JSON.stringify({ ...guard.snapshot(), disableSandboxFallback: true,
      sandboxFallbackAttempts: 1, sandboxFallbackVersion: '0.6.1|44.0.0', sandboxFallbackArmedAt: 1000 }))

    const recovered = new StartupGuard(root, { now: () => 2000 })
    const { state } = recovered.beginBoot()
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual(state)
    for (const key of ['disableSandboxFallback', 'sandboxFallbackAttempts', 'sandboxFallbackVersion', 'sandboxFallbackArmedAt']) {
      expect(state).not.toHaveProperty(key)
    }
    recovered.prepareSafeRestart()
    expect(recovered.snapshot()).toMatchObject({ disableHardwareAcceleration: true, lastStage: 'clean-exit' })
    expect(recovered.snapshot()).not.toHaveProperty('disableSandboxFallback')
    expect(buildSafeRestartArgs(['Fy1Sync.exe', '--no-sandbox', '--no-sandbox=true', '--foo=bar'])).toEqual(['--foo=bar'])
  })

  it('preserves interrupted normal-boot crash evidence across intervening --disable-gpu sessions', () => {
    // Case A: 2 consecutive interrupted normal boots followed by a --disable-gpu session still arms safe mode.
    const rootA = makeTempRoot()
    const boot1 = new StartupGuard(rootA, { appVersion: '0.7.3', now: () => 1_000 })
    boot1.beginBoot() // interrupted (leaves lastStage='booting', uncleanBoots=0)
    const boot2 = new StartupGuard(rootA, { appVersion: '0.7.3', now: () => 2_000 })
    expect(boot2.beginBoot()).toMatchObject({ disableHardwareAcceleration: false, state: { uncleanBoots: 1 } }) // also interrupted
    boot2.recordGpuCrash() // gpuCrashCount = 1 before interruption
    const cliRun = new StartupGuard(rootA, { forceDisableGpu: true, appVersion: '0.7.3', now: () => 3_000 })
    expect(cliRun.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      disableReason: 'command-line',
      state: { disableHardwareAcceleration: true, safeModeReason: 'unclean-boot', uncleanBoots: 0, gpuCrashCount: 0, lastStage: 'clean-exit' },
    })
    // Window creation, markHealthy, and markCleanExit during --disable-gpu keep clean-exit settled
    // without falsely incrementing uncleanBoots or blocking future app-upgrade probes.
    cliRun.markWindowCreated()
    expect(cliRun.snapshot().lastStage).toBe('clean-exit')
    cliRun.markHealthy()
    cliRun.markCleanExit()
    const normalAfter = new StartupGuard(rootA, { appVersion: '0.7.3', now: () => 4_000 })
    expect(normalAfter.beginBoot()).toMatchObject({ disableHardwareAcceleration: true, disableReason: 'unclean-boot' })
    normalAfter.markHealthy()
    normalAfter.markCleanExit()

    // Upgrading to 0.7.4 after --disable-gpu settled safe mode must still run the single-shot app-upgrade probe.
    const upgraded = new StartupGuard(rootA, { appVersion: '0.7.4', now: () => 5_000 })
    expect(upgraded.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'app-upgrade',
    })

    // Case A2: 2 interrupted boots on 0.7.3 -> first boot on 0.7.4 with --disable-gpu -> next normal boot on 0.7.4
    // must NOT stamp disabledAppVersion='0.7.4' and MUST still trigger the 0.7.4 app-upgrade probe.
    const rootA2 = makeTempRoot()
    new StartupGuard(rootA2, { appVersion: '0.7.3', now: () => 1_000 }).beginBoot()
    new StartupGuard(rootA2, { appVersion: '0.7.3', now: () => 2_000 }).beginBoot()
    const first074Cli = new StartupGuard(rootA2, { forceDisableGpu: true, appVersion: '0.7.4', now: () => 3_000 })
    expect(first074Cli.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      disableReason: 'command-line',
      state: { disableHardwareAcceleration: true, disabledAppVersion: '0.7.3', uncleanBoots: 0, lastStage: 'clean-exit' },
    })
    first074Cli.markCleanExit()
    const normal074 = new StartupGuard(rootA2, { appVersion: '0.7.4', now: () => 4_000 })
    expect(normal074.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      hardwareAccelerationProbe: true,
      probeTrigger: 'app-upgrade',
    })

    // Case B: 1 interrupted normal boot + healthy --disable-gpu session + 1 interrupted normal boot -> enters safe mode.
    const rootB = makeTempRoot()
    const b1 = new StartupGuard(rootB, { appVersion: '0.7.3', now: () => 1_000 })
    b1.beginBoot() // interrupted normal boot #1
    const cli = new StartupGuard(rootB, { forceDisableGpu: true, appVersion: '0.7.3', now: () => 2_000 })
    expect(cli.beginBoot()).toMatchObject({ disableHardwareAcceleration: true, disableReason: 'command-line', state: { uncleanBoots: 1 } })
    cli.markHealthy()
    cli.markCleanExit()
    expect(cli.snapshot().uncleanBoots).toBe(1)

    const b2 = new StartupGuard(rootB, { appVersion: '0.7.3', now: () => 3_000 })
    expect(b2.beginBoot()).toMatchObject({ disableHardwareAcceleration: false, state: { uncleanBoots: 1 } }) // interrupted normal boot #2
    const b3 = new StartupGuard(rootB, { appVersion: '0.7.3', now: () => 4_000 })
    expect(b3.beginBoot()).toMatchObject({ disableHardwareAcceleration: true, selfHealed: true, disableReason: 'unclean-boot' })

    // Case C: --enable-hardware-acceleration + --disable-gpu together leaves clean-exit, not a false interrupted boot.
    const rootC = makeTempRoot()
    const bothFlags = new StartupGuard(rootC, { forceHardwareAcceleration: true, forceDisableGpu: true, appVersion: '0.7.3', now: () => 1_000 })
    expect(bothFlags.beginBoot()).toMatchObject({ disableHardwareAcceleration: true, disableReason: 'command-line', state: { lastStage: 'clean-exit' } })
    bothFlags.markCleanExit()
    const nextNormal = new StartupGuard(rootC, { appVersion: '0.7.3', now: () => 2_000 })
    expect(nextNormal.beginBoot()).toMatchObject({ disableHardwareAcceleration: false, state: { uncleanBoots: 0 } })
  })
})
