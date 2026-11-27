import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SANDBOX_FALLBACK_MAX_AGE_MS,
  STARTUP_STATE_FILE,
  StartupGuard,
  TRANSIENT_CHROMIUM_CACHES,
  WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
  WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED,
  buildNoSandboxRelaunchArgs,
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
      disableSandboxFallback: false,
      selfHealed: false,
      cachesPurged: [],
    })
    first.markWindowCreated()
    first.markCleanExit()

    const second = new StartupGuard(root, { now: () => 200 })
    const secondBoot = second.beginBoot()
    expect(secondBoot.disableHardwareAcceleration).toBe(false)
    expect(secondBoot.disableSandboxFallback).toBe(false)
    expect(secondBoot.state.uncleanBoots).toBe(0)
    second.markHealthy()
    second.markCleanExit()
    expect(second.snapshot()).toMatchObject({
      uncleanBoots: 0,
      gpuCrashCount: 0,
      rendererCrashCount: 0,
      disableHardwareAcceleration: false,
      disableSandboxFallback: false,
      sandboxFallbackAttempts: 0,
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
    expect(relaunched.beginBoot().disableSandboxFallback).toBe(false)
  })

  it('triggers a single sandbox fallback relaunch on Windows 0x80000003 startup crash and blocks loops', () => {
    const root = makeTempRoot()
    expect(isWindowsSandboxInitCrash({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
    })).toBe(true)
    expect(isWindowsSandboxInitCrash({
      platform: 'linux',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
    })).toBe(false)
    expect(isWindowsSandboxInitCrash({
      platform: 'win32',
      reason: 'oom',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
    })).toBe(false)
    expect(isWindowsSandboxInitCrash({
      platform: 'win32',
      reason: 'crashed',
      exitCode: -1,
    })).toBe(false)

    // Normal GPU crash or non-0x80000003 renderer crash keeps sandbox enabled.
    const normalBoot = new StartupGuard(root, { now: () => 1_000 })
    expect(normalBoot.beginBoot()).toMatchObject({
      disableHardwareAcceleration: false,
      disableSandboxFallback: false,
    })
    normalBoot.markWindowCreated()
    expect(normalBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: -1073741819,
      bootCompleted: false,
    })).toBe(false)
    expect(normalBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: true,
    })).toBe(false)
    expect(normalBoot.snapshot().disableSandboxFallback).toBe(false)

    // First Windows startup 0x80000003 crash arms one automatic fallback relaunch.
    expect(normalBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(true)
    expect(normalBoot.snapshot()).toMatchObject({
      disableHardwareAcceleration: false,
      disableSandboxFallback: true,
      sandboxFallbackAttempts: 1,
      lastStage: 'clean-exit',
    })
    // Immediate second crash in the same process never loops.
    expect(normalBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(false)

    // Relaunched instance boots with --no-sandbox, keeps GPU enabled, and refuses another automatic relaunch.
    const fallbackBoot = new StartupGuard(root, { forceNoSandbox: true, now: () => 2_000 })
    const fallbackDecision = fallbackBoot.beginBoot()
    expect(fallbackDecision.disableSandboxFallback).toBe(true)
    expect(fallbackDecision.disableHardwareAcceleration).toBe(false)
    expect(fallbackDecision.state.uncleanBoots).toBe(0)
    expect(fallbackBoot.shouldRelaunchForPersistedSandboxFallback({
      platform: 'win32',
      argv: ['Fy1Sync.exe', '--no-sandbox'],
    })).toBe(false)
    expect(fallbackBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(false)
    fallbackBoot.markHealthy()
    fallbackBoot.markCleanExit()

    // Next double-click launch without CLI args still remembers fallback and asks to relaunch with --no-sandbox once.
    const nextLaunch = new StartupGuard(root, { now: () => 3_000 })
    const nextDecision = nextLaunch.beginBoot()
    expect(nextDecision.disableSandboxFallback).toBe(true)
    expect(nextLaunch.shouldRelaunchForPersistedSandboxFallback({
      platform: 'win32',
      argv: ['Fy1Sync.exe'],
    })).toBe(true)
    expect(nextLaunch.shouldRelaunchForPersistedSandboxFallback({
      platform: 'win32',
      argv: ['Fy1Sync.exe', '--no-sandbox'],
    })).toBe(false)
    expect(nextLaunch.shouldRelaunchForPersistedSandboxFallback({
      platform: 'win32',
      argv: ['Fy1Sync.exe'],
      e2e: true,
    })).toBe(false)
    expect(buildNoSandboxRelaunchArgs(['Fy1Sync.exe', '--enable-sandbox', '--foo=1', '--no-sandbox'])).toEqual([
      '--foo=1',
      '--no-sandbox',
    ])

    // Explicit --enable-sandbox clears persisted fallback and restores default sandboxed startup.
    const restored = new StartupGuard(root, { forceSandbox: true, now: () => 4_000 })
    const restoredDecision = restored.beginBoot()
    expect(restoredDecision.disableSandboxFallback).toBe(false)
    expect(restoredDecision.state.disableSandboxFallback).toBe(false)
    expect(restoredDecision.state.sandboxFallbackAttempts).toBe(0)
    expect(restored.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(false)
    restored.markHealthy()
    restored.markCleanExit()

    const normalAgain = new StartupGuard(root, { now: () => 5_000 })
    expect(normalAgain.beginBoot().disableSandboxFallback).toBe(false)
  })

  it('preserves or enables sandbox fallback during manual safe restart only when requested or already active', () => {
    const root = makeTempRoot()
    const guard = new StartupGuard(root, { now: () => 1_000 })
    guard.beginBoot()
    guard.prepareSafeRestart()
    expect(guard.snapshot().disableSandboxFallback).toBe(false)

    guard.prepareSafeRestart({ disableSandboxFallback: true })
    expect(guard.snapshot()).toMatchObject({
      disableHardwareAcceleration: true,
      disableSandboxFallback: true,
      sandboxFallbackAttempts: 1,
    })

    const next = new StartupGuard(root, { now: () => 2_000 })
    expect(next.beginBoot()).toMatchObject({
      disableHardwareAcceleration: true,
      disableSandboxFallback: true,
    })
  })

  it('recognizes unsigned 0x80000003 exit codes, strips parameterized sandbox flags, and allows a fresh fallback after --enable-sandbox reset', () => {
    expect(isWindowsSandboxInitCrash({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED,
    })).toBe(true)
    expect(buildNoSandboxRelaunchArgs([
      'Fy1Sync.exe',
      '--enable-sandbox=1',
      '--no-sandbox=true',
      '--foo=bar',
    ])).toEqual(['--foo=bar', '--no-sandbox'])

    const root = makeTempRoot()
    const first = new StartupGuard(root, { now: () => 1_000 })
    first.beginBoot()
    expect(first.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(true)

    const reset = new StartupGuard(root, { forceSandbox: true, now: () => 2_000 })
    expect(reset.beginBoot()).toMatchObject({
      disableSandboxFallback: false,
      state: { disableSandboxFallback: false, sandboxFallbackAttempts: 0 },
    })
    reset.markCleanExit()

    // After explicit reset, a future normal launch may arm one automatic fallback again if conflict returns.
    const next = new StartupGuard(root, { now: () => 3_000 })
    expect(next.beginBoot().disableSandboxFallback).toBe(false)
    expect(next.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE_UNSIGNED,
      bootCompleted: false,
    })).toBe(true)
    expect(next.snapshot()).toMatchObject({
      disableSandboxFallback: true,
      sandboxFallbackAttempts: 1,
    })
  })

  it('never blames sandbox during a frontend hot-update trial and auto-restores sandbox on upgrade or expiry', () => {
    const root = makeTempRoot()
    const trialBoot = new StartupGuard(root, { appVersion: '0.2.0', electronVersion: '35.0.0', now: () => 10_000 })
    trialBoot.beginBoot()
    expect(trialBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
      frontendTrial: true,
    })).toBe(false)
    expect(trialBoot.snapshot().disableSandboxFallback).toBe(false)

    // Arm on non-trial crash.
    expect(trialBoot.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
      frontendTrial: false,
    })).toBe(true)
    expect(trialBoot.snapshot()).toMatchObject({
      disableSandboxFallback: true,
      sandboxFallbackVersion: '0.2.0|35.0.0',
      sandboxFallbackArmedAt: 10_000,
    })

    // Same app+Electron version within max age keeps fallback active.
    const sameVersion = new StartupGuard(root, { appVersion: '0.2.0', electronVersion: '35.0.0', now: () => 20_000 })
    expect(sameVersion.beginBoot().disableSandboxFallback).toBe(true)
    sameVersion.markCleanExit()

    // App or Electron upgrade automatically re-enables OS sandbox.
    const upgraded = new StartupGuard(root, { appVersion: '0.2.1', electronVersion: '35.0.0', now: () => 30_000 })
    expect(upgraded.beginBoot()).toMatchObject({
      disableSandboxFallback: false,
      state: { disableSandboxFallback: false, sandboxFallbackAttempts: 0 },
    })

    // Re-arm and verify TTL expiry also restores OS sandbox automatically.
    expect(upgraded.requestSandboxFallbackRelaunch({
      platform: 'win32',
      reason: 'crashed',
      exitCode: WINDOWS_SANDBOX_BREAKPOINT_EXIT_CODE,
      bootCompleted: false,
    })).toBe(true)
    const expired = new StartupGuard(root, {
      appVersion: '0.2.1',
      electronVersion: '35.0.0',
      now: () => 30_000 + SANDBOX_FALLBACK_MAX_AGE_MS,
    })
    expect(expired.beginBoot()).toMatchObject({
      disableSandboxFallback: false,
      state: { disableSandboxFallback: false, sandboxFallbackAttempts: 0 },
    })
  })
})
