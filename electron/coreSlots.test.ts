import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CoreLockTimeoutError,
  CoreSlotBusyError,
  FY1SYNC_NSIS_INSTALL_REG_KEY,
  FY1SYNC_NSIS_UNINSTALL_REG_KEY,
  acquireSlotLease,
  canPerformCoreSlotUpdateSync,
  commitVerifiedCoreSlotSync,
  coreCatalogWatermarkPath,
  coreFailedVersionsPath,
  coreSlotDir,
  coreSlotReceiptPath,
  coreStatePath,
  createMemoryLockProvider,
  createWindowsPipeLockProvider,
  fallbackFromCorruptCommittedSlotSync,
  installKeyHash,
  markCoreCleanCloseSync,
  markCoreSafeRestartHandoffSync,
  prepareCoreBootSync,
  readCoreSlotReceiptSync,
  readCoreSlotStateSync,
  readFailedCoreVersionsSync,
  readInstalledRuntimeFingerprintSync,
  reconcileNsisUninstallRegistrySync,
  recordFailedCoreVersionSync,
  rollbackVerifiedCoreSlotSync,
  stageAndSwitchCoreSlotSync,
  syncNsisUninstallRegistrySync,
  userDataKeyHash,
  verifyNsisInstallRegistrySync,
  withInstallMutex,
} from './coreSlots'
import {
  readInstallCatalogWatermarkSync,
  resetRotatedInstallCatalogWatermarkSync,
  writeInstallCatalogWatermarkSync,
} from './coreCatalogWatermark'
import { computeRuntimeFingerprint } from './coreUpdateContainer'
import type { OnlineUpdateSource, SignedUpdateCatalog } from './onlineUpdateContracts'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar') as { createPackage(src: string, dest: string): Promise<void> }

const roots: string[] = []
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

async function makeTempRoot(prefix = 'fy1sync-core-slots-'): Promise<string> {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), prefix))
  roots.push(dir)
  return dir
}

async function buildSlotPayload(workDir: string, version: string, mainBody = 'module.exports = {}'): Promise<{
  asarPath: string
  runtimePath: string
  asarDigest: { sha256: string; bytes: number }
  runtimeDigest: { sha256: string; bytes: number }
}> {
  const stage = path.join(workDir, `stage-${version}-${Math.random().toString(36).slice(2)}`)
  await mkdir(path.join(stage, 'electron'), { recursive: true })
  await writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'fy1sync', version, main: 'electron/main.cjs' }))
  await writeFile(path.join(stage, 'electron', 'main.cjs'), mainBody)
  const asarPath = path.join(workDir, `core-${version}-${Math.random().toString(36).slice(2)}.asar`)
  await createPackage(stage, asarPath)
  const runtimePath = path.join(workDir, `runtime-${version}-${Math.random().toString(36).slice(2)}.cjs`)
  await writeFile(runtimePath, `// runtime ${version}\n`)
  const asarBytes = await readFile(asarPath)
  const runtimeBytes = await readFile(runtimePath)
  return {
    asarPath,
    runtimePath,
    asarDigest: { sha256: sha256(asarBytes), bytes: asarBytes.length },
    runtimeDigest: { sha256: sha256(runtimeBytes), bytes: runtimeBytes.length },
  }
}

async function createInstallLayout(version = '0.9.0'): Promise<{
  root: string
  installDir: string
  stageDir: string
  userDataA: string
  userDataB: string
  initialPayload: Awaited<ReturnType<typeof buildSlotPayload>>
}> {
  const root = await makeTempRoot()
  const installDir = path.join(root, 'install')
  const stageDir = path.join(root, 'staging')
  const userDataA = path.join(root, 'profile-a')
  const userDataB = path.join(root, 'profile-b')
  await mkdir(path.join(installDir, 'resources', 'core', 'a'), { recursive: true })
  await mkdir(path.join(installDir, 'resources', 'native'), { recursive: true })
  await mkdir(path.join(installDir, 'resources', 'tools'), { recursive: true })
  await mkdir(stageDir, { recursive: true })
  await mkdir(userDataA, { recursive: true })
  await mkdir(userDataB, { recursive: true })

  await writeFile(path.join(installDir, 'Fy1Sync.exe'), 'MZ-fake-exe')
  await writeFile(path.join(installDir, 'Uninstall Fy1Sync.exe'), 'MZ-fake-uninst')

  // Outer bootstrapper ASAR
  const bootStage = path.join(stageDir, 'bootstrap-stage')
  await mkdir(bootStage, { recursive: true })
  await writeFile(path.join(bootStage, 'package.json'), JSON.stringify({ name: 'fy1sync', version, main: 'bootstrap.cjs' }))
  await writeFile(path.join(bootStage, 'bootstrap.cjs'), '// immutable bootstrapper\n')
  await createPackage(bootStage, path.join(installDir, 'resources', 'app.asar'))

  // Native helper & tools inventory for runtimeFingerprint
  const nativeExe = Buffer.from('native-browser-credentials-binary')
  await writeFile(path.join(installDir, 'resources', 'native', 'browser-credentials.exe'), nativeExe)
  await writeFile(path.join(installDir, 'resources', 'native', 'browser-credentials.json'), JSON.stringify({
    file: 'browser-credentials.exe',
    protocolVersion: 1,
    size: nativeExe.length,
    sha256: sha256(nativeExe),
  }))
  await writeFile(path.join(installDir, 'resources', 'tools', 'inventory.json'), JSON.stringify([{ file: 'yt-dlp.exe', size: 10, sha256: '1'.repeat(64) }]))

  const initialPayload = await buildSlotPayload(stageDir, version)
  await writeFile(path.join(coreSlotDir(installDir, 'a'), 'app.asar'), await readFile(initialPayload.asarPath))
  await writeFile(path.join(coreSlotDir(installDir, 'a'), 'network-runtime.cjs'), await readFile(initialPayload.runtimePath))
  await writeFile(coreSlotReceiptPath(installDir, 'a'), JSON.stringify({
    schemaVersion: 1,
    slot: 'a',
    version,
    asarSha256: initialPayload.asarDigest.sha256,
    asarBytes: initialPayload.asarDigest.bytes,
    networkRuntimeSha256: initialPayload.runtimeDigest.sha256,
    networkRuntimeBytes: initialPayload.runtimeDigest.bytes,
    committed: true,
  }, null, 2))
  await writeFile(coreStatePath(installDir), JSON.stringify({
    schemaVersion: 1,
    phase: 'committed',
    activeSlot: 'a',
    version,
    asarSha256: initialPayload.asarDigest.sha256,
    asarBytes: initialPayload.asarDigest.bytes,
    networkRuntimeSha256: initialPayload.runtimeDigest.sha256,
    networkRuntimeBytes: initialPayload.runtimeDigest.bytes,
  }, null, 2))

  return { root, installDir, stageDir, userDataA, userDataB, initialPayload }
}

describe('A/B core slot state machine, leases, rollback, and registry sync', () => {
  it('computes live runtimeFingerprint from installed physical files', async () => {
    const { installDir } = await createInstallLayout('0.9.0')
    const fp = readInstalledRuntimeFingerprintSync(installDir, '44.9.3')
    const expected = computeRuntimeFingerprint({
      bootstrapCodeSha256: sha256(Buffer.from('// immutable bootstrapper\n')),
      electronVersion: '44.9.3',
      browserCredentialsSha256: sha256(Buffer.from('native-browser-credentials-binary')),
      browserCredentialsProtocolVersion: 1,
      toolsInventorySha256: sha256(await readFile(path.join(installDir, 'resources', 'tools', 'inventory.json'))),
    })
    expect(fp).toBe(expected)
    expect(canPerformCoreSlotUpdateSync(installDir, { requireNsisRegistry: false })).toBe(true)
  })

  it('stages into inactive slot B, verifies owner boot, allows concurrent observer, and commits cleanly', async () => {
    const { installDir, stageDir, userDataA, userDataB } = await createInstallLayout('0.9.0')
    const provider = createMemoryLockProvider()
    const v091 = await buildSlotPayload(stageDir, '0.9.1')
    const coreSha = '9'.repeat(64)

    // Boot v0.9.0 on slot A
    const bootA = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(bootA).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed', isVerificationOwner: false })

    // Stage and switch to slot B while slot A is running
    const switched = stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: coreSha,
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })
    expect(switched.targetSlot).toBe('b')
    bootA.releaseSlotLease()

    // First boot on slot B claims verification ownership
    const bootB1 = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(bootB1).toMatchObject({ activeSlot: 'b', version: '0.9.1', phase: 'verifying', isVerificationOwner: true, txId: switched.txId })

    // Concurrent second profile boots as read-only observer without mutating state or counting failure
    const bootB2 = prepareCoreBootSync({ installDir, userDataDir: userDataB, provider })
    expect(bootB2).toMatchObject({ activeSlot: 'b', version: '0.9.1', phase: 'verifying', isVerificationOwner: false })

    // Healthy commit atomically promotes slot B to committed
    const committed = commitVerifiedCoreSlotSync({ installDir, txId: bootB1.txId!, bootId: bootB1.bootId, provider })
    expect(committed).toEqual({ committed: true, version: '0.9.1' })
    expect(readCoreSlotStateSync(installDir)).toMatchObject({ phase: 'committed', activeSlot: 'b', version: '0.9.1' })
    bootB1.releaseAttemptLease()
    bootB1.releaseSlotLease()
    bootB2.releaseSlotLease()
  })

  it('refuses overwriting an occupied inactive slot and enforces mutex timeout', async () => {
    const { installDir, stageDir } = await createInstallLayout('0.9.0')
    const provider = createMemoryLockProvider()
    const v091 = await buildSlotPayload(stageDir, '0.9.1')

    // Occupy slot B with another profile lease
    const leaseB = acquireSlotLease(installDir, 'b', 'other-boot', provider)
    expect(() => stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: '8'.repeat(64),
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })).toThrow(CoreSlotBusyError)
    leaseB.release()

    // Mutex contention throws CoreLockTimeoutError when timeout expires
    const held = withInstallMutex(installDir, () => {
      expect(() => withInstallMutex(installDir, () => 'never', provider, 0)).toThrow(CoreLockTimeoutError)
      return 'ok'
    }, provider)
    expect(held).toBe('ok')
  })

  it('allows repeated clean closes without rollback, scopes safe-restart handoff by userData, and rolls back on dead attempt crash', async () => {
    const { installDir, stageDir, userDataA, userDataB } = await createInstallLayout('0.9.0')
    const provider = createMemoryLockProvider()
    const v091 = await buildSlotPayload(stageDir, '0.9.1')
    const coreSha = '7'.repeat(64)

    stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: coreSha,
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })

    // 1. Clean close before 3s commit -> does NOT count as failure
    const attempt1 = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(markCoreCleanCloseSync({ installDir, txId: attempt1.txId!, bootId: attempt1.bootId, provider })).toBe(true)
    attempt1.releaseAttemptLease()
    attempt1.releaseSlotLease()

    // 2. Retry succeeds in claiming verification again, then triggers StartupGuard safe-restart handoff for profile A
    const attempt2 = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(attempt2).toMatchObject({ activeSlot: 'b', phase: 'verifying', isVerificationOwner: true })
    expect(markCoreSafeRestartHandoffSync({ installDir, txId: attempt2.txId!, bootId: attempt2.bootId, userDataDir: userDataA, provider })).toBe(true)
    attempt2.releaseAttemptLease()
    attempt2.releaseSlotLease()

    // 3. Different profile B launching does NOT consume profile A's handoff exemption
    const bystander = prepareCoreBootSync({ installDir, userDataDir: userDataB, provider })
    expect(bystander).toMatchObject({ activeSlot: 'b', phase: 'verifying', isVerificationOwner: false })
    bystander.releaseSlotLease()

    // 4. Original profile A claims the single handoff exemption, then crashes (leases dropped without outcome)
    const attempt3 = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(attempt3).toMatchObject({ activeSlot: 'b', phase: 'verifying', isVerificationOwner: true })
    attempt3.releaseAttemptLease()
    attempt3.releaseSlotLease()

    // 5. Next boot detects dead attempt with null outcome -> automatically rolls back to slot A and locks failed version
    const recovered = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider, now: () => 123_456 })
    expect(recovered).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed', rolledBackOnBoot: true })
    expect(readCoreSlotStateSync(installDir)).toMatchObject({ phase: 'committed', activeSlot: 'a', version: '0.9.0' })
    expect(readFailedCoreVersionsSync(installDir)).toEqual([
      expect.objectContaining({ version: '0.9.1', coreSha256: coreSha, status: 'rolled-back', reason: 'previous-attempt-crashed', recordedAt: 123_456 }),
    ])
    recovered.releaseSlotLease()
  })

  it('replays rollback from failed-versions.json on power loss and recovers corrupt state.json by scanning slots', async () => {
    const { installDir, stageDir, userDataA } = await createInstallLayout('0.9.0')
    const provider = createMemoryLockProvider()
    const v091 = await buildSlotPayload(stageDir, '0.9.1')
    const coreSha = '6'.repeat(64)

    const switched = stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: coreSha,
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })

    // Simulate power loss after failed-versions.json was written but before state.json was updated
    recordFailedCoreVersionSync(installDir, {
      version: '0.9.1',
      coreSha256: coreSha,
      txId: switched.txId,
      status: 'rolled-back',
      reason: 'power-loss-replay',
      recordedAt: 555,
    })

    const replayed = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(replayed).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed', rolledBackOnBoot: true })
    replayed.releaseSlotLease()

    // Now corrupt state.json completely: recovery must scan slots and pick non-failed slot A (ignoring failed slot B!)
    await writeFile(coreStatePath(installDir), '{corrupt-json')
    const healed = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(healed).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed' })
    healed.releaseSlotLease()

    // Explicit rollback helper also restores previous slot cleanly
    await rm(coreFailedVersionsPath(installDir), { force: true })
    const v092 = await buildSlotPayload(stageDir, '0.9.2')
    stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v092.asarPath,
      stagedNetworkRuntimePath: v092.runtimePath,
      targetVersion: '0.9.2',
      coreSha256: '5'.repeat(64),
      expectedAsar: v092.asarDigest,
      expectedNetworkRuntime: v092.runtimeDigest,
      provider,
    })
    const boot92 = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(rollbackVerifiedCoreSlotSync({ installDir, txId: boot92.txId!, bootId: boot92.bootId, reason: 'require-throw', provider })).toBe(true)
    expect(readCoreSlotStateSync(installDir)).toMatchObject({ phase: 'committed', activeSlot: 'a', version: '0.9.0' })
    boot92.releaseAttemptLease()
    boot92.releaseSlotLease()
  })

  it('verifies and syncs HKCU NSIS registry keys after commit and mirrors install-scoped catalog watermarks', async () => {
    const { installDir } = await createInstallLayout('0.9.0')
    if (process.platform === 'win32') {
      const execCalls: string[][] = []
      const fakeExec = vi.fn((_cmd: string, args: readonly string[]) => {
        execCalls.push([...args])
        if (args[0] === 'query' && args[1] === FY1SYNC_NSIS_INSTALL_REG_KEY) {
          return `\r\n${FY1SYNC_NSIS_INSTALL_REG_KEY}\r\n    InstallLocation    REG_SZ    ${installDir}\r\n`
        }
        if (args[0] === 'query' && args[1] === FY1SYNC_NSIS_UNINSTALL_REG_KEY) {
          return `\r\n${FY1SYNC_NSIS_UNINSTALL_REG_KEY}\r\n    UninstallString    REG_SZ    "${path.join(installDir, 'Uninstall Fy1Sync.exe')}" /currentuser\r\n`
        }
        return ''
      }) as unknown as typeof import('node:child_process').execFileSync

      expect(verifyNsisInstallRegistrySync(installDir, fakeExec)).toBe(true)
      expect(syncNsisUninstallRegistrySync(installDir, '0.9.1', fakeExec)).toEqual({ ok: true })
      expect(execCalls.some(args => args[0] === 'add' && args.includes('DisplayVersion') && args.includes('0.9.1'))).toBe(true)
      expect(execCalls.some(args => args[0] === 'add' && args.includes('DisplayName') && args.includes('Fy1Sync 0.9.1'))).toBe(true)

      // Real Windows Named Pipe synchronous exclusivity smoke test
      const winProvider = createWindowsPipeLockProvider()
      const pipeName = `fy1sync-core-unit-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const first = winProvider.tryAcquireExclusive(pipeName)
      expect(first).not.toBeNull()
      expect(winProvider.tryAcquireExclusive(pipeName)).toBeNull()
      expect(winProvider.listActiveNames(pipeName)).toContain(pipeName)
      first!.release()
      const second = winProvider.tryAcquireExclusive(pipeName)
      expect(second).not.toBeNull()
      second!.release()
    }

    // Install-scoped catalog watermark persists highest authenticated v1/v2 envelopes across profiles
    const keys = generateKeyPairSync('ed25519')
    const source: OnlineUpdateSource = {
      publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      mirrors: [{ id: 'github', manifestUrl: 'https://updates.example.org/manifest.txt' }],
    }
    const signEnvelope = (wire: Record<string, unknown>): SignedUpdateCatalog => {
      const payload = Buffer.from(JSON.stringify(wire))
      return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
    }
    const v2Rev2 = signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 2, revision: 2, application: null, core: null })
    const v1Rev3 = signEnvelope({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 3, frontend: null, application: null })
    const provider = createMemoryLockProvider()
    writeInstallCatalogWatermarkSync(installDir, source, { latestV2: v2Rev2 }, provider)
    writeInstallCatalogWatermarkSync(installDir, source, { latestV1: v1Rev3 }, provider)
    const wm = readInstallCatalogWatermarkSync(installDir, source)
    expect(wm.status).toBe('ok')
    expect(wm.latestV2?.revision).toBe(2)
    expect(wm.latestV1?.revision).toBe(3)
  })

  it('refuses recovering half-staged or uncommitted slots, falls back on committed slot truncation/corruption, and reconciles registry DisplayVersion', async () => {
    const { installDir, stageDir, userDataA } = await createInstallLayout('0.9.0')
    const provider = createMemoryLockProvider()
    const v091 = await buildSlotPayload(stageDir, '0.9.1')

    // 1. Stage v0.9.1 into slot B (slot.json has committed: false)
    const switched = stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: '4'.repeat(64),
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })
    expect(readCoreSlotReceiptSync(installDir, 'b')?.committed).toBe(false)

    // Corrupt state.json with empty failed-versions.json -> MUST recover committed slot A (0.9.0), NEVER uncommitted slot B (0.9.1)
    await writeFile(coreStatePath(installDir), '{corrupt')
    const recoveredFromUncommitted = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(recoveredFromUncommitted).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed' })
    recoveredFromUncommitted.releaseSlotLease()

    // 2. Now properly commit slot B (0.9.1), which flips b/slot.json committed -> true
    stageAndSwitchCoreSlotSync({
      installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: '4'.repeat(64),
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })
    const bootB = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(commitVerifiedCoreSlotSync({ installDir, txId: bootB.txId!, bootId: bootB.bootId, provider })).toEqual({ committed: true, version: '0.9.1' })
    expect(readCoreSlotReceiptSync(installDir, 'b')?.committed).toBe(true)
    bootB.releaseAttemptLease()
    bootB.releaseSlotLease()

    // 3. Same-size corruption during require(): fallbackFromCorruptCommittedSlotSync switches cleanly to committed slot A
    const fallback = fallbackFromCorruptCommittedSlotSync({ installDir, failedSlot: 'b', provider })
    expect(fallback).toEqual({ recovered: true, fallbackSlot: 'a', version: '0.9.0' })
    expect(readCoreSlotStateSync(installDir)).toMatchObject({ phase: 'committed', activeSlot: 'a', version: '0.9.0' })

    // 4. Truncate active committed slot A -> prepareCoreBootSync detects size mismatch and heals using committed slot B
    await writeFile(path.join(coreSlotDir(installDir, 'a'), 'app.asar'), 'truncated')
    const healedToB = prepareCoreBootSync({ installDir, userDataDir: userDataA, provider })
    expect(healedToB).toMatchObject({ activeSlot: 'b', version: '0.9.1', phase: 'committed', rolledBackOnBoot: true })
    healedToB.releaseSlotLease()

    // 4b. Single-slot install where only state.json size field is corrupted (files & slot.json intact) still self-heals
    const single = await createInstallLayout('0.9.0')
    const singleState = readCoreSlotStateSync(single.installDir)
    expect(singleState?.phase).toBe('committed')
    await writeFile(coreStatePath(single.installDir), JSON.stringify({ ...singleState, asarBytes: 1 }))
    const healedSingle = prepareCoreBootSync({ installDir: single.installDir, userDataDir: single.userDataA, provider })
    expect(healedSingle).toMatchObject({ activeSlot: 'a', version: '0.9.0', phase: 'committed', rolledBackOnBoot: false })
    healedSingle.releaseSlotLease()

    // 4c. Corrupting active committed slot files aborts stageAndSwitchCoreSlotSync without re-certifying corrupt receipt
    const corruptActive = await createInstallLayout('0.9.0')
    await writeFile(path.join(coreSlotDir(corruptActive.installDir, 'a'), 'network-runtime.cjs'), '// tampered runtime\n')
    const beforeReceipt = readCoreSlotReceiptSync(corruptActive.installDir, 'a')
    expect(() => stageAndSwitchCoreSlotSync({
      installDir: corruptActive.installDir,
      currentActiveSlot: 'a',
      stagedAsarPath: v091.asarPath,
      stagedNetworkRuntimePath: v091.runtimePath,
      targetVersion: '0.9.1',
      coreSha256: '3'.repeat(64),
      expectedAsar: v091.asarDigest,
      expectedNetworkRuntime: v091.runtimeDigest,
      provider,
    })).toThrow(/哈希与预期不符/)
    expect(readCoreSlotReceiptSync(corruptActive.installDir, 'a')).toEqual(beforeReceipt)

    // 5. Physical directory identity maps trailing-slash (and case variants on case-insensitive filesystems) to identical lock keys
    expect(installKeyHash(installDir)).toBe(installKeyHash(`${installDir}${path.sep}`))
    if (process.platform === 'win32' || process.platform === 'darwin') {
      expect(userDataKeyHash(userDataA)).toBe(userDataKeyHash(userDataA.toUpperCase()))
    }

    // 6. Watermark fails closed on corrupt JSON, missing required fields, or untrusted key mismatch;
    //    only trusted key-rotation evidence resets an old watermark.
    const keys = generateKeyPairSync('ed25519')
    const source: OnlineUpdateSource = {
      publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      mirrors: [{ id: 'github', manifestUrl: 'https://updates.example.org/manifest.txt' }],
    }
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('missing')
    await writeFile(coreCatalogWatermarkPath(installDir), '{corrupt-watermark')
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('error')
    expect(writeInstallCatalogWatermarkSync(installDir, source, {}, provider).ok).toBe(false)

    // Missing required keys -> fail closed
    const keyHash = sha256(Buffer.from(source.publicKey, 'utf8'))
    await writeFile(coreCatalogWatermarkPath(installDir), JSON.stringify({ schemaVersion: 1, publicKeyHash: keyHash, latestV1: null }))
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('error')

    // All-null watermark proofs (no v1 or v2 catalog present) -> fail closed
    await writeFile(coreCatalogWatermarkPath(installDir), JSON.stringify({
      schemaVersion: 1,
      publicKeyHash: keyHash,
      latestV1: null,
      latestV2: null,
      applicationHigh: null,
    }))
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('error')

    // Arbitrary mismatched publicKeyHash -> fail closed (never treated as missing!)
    const fakeOldKeyHash = 'a'.repeat(64)
    await writeFile(coreCatalogWatermarkPath(installDir), JSON.stringify({
      schemaVersion: 1,
      publicKeyHash: fakeOldKeyHash,
      latestV1: null,
      latestV2: null,
      applicationHigh: null,
    }))
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('error')
    // Wrong expectedOldKeyHash refuses reset; matching trusted old key hash resets cleanly
    expect(resetRotatedInstallCatalogWatermarkSync(installDir, 'b'.repeat(64), keyHash, provider)).toBe(false)
    expect(resetRotatedInstallCatalogWatermarkSync(installDir, fakeOldKeyHash, keyHash, provider)).toBe(true)
    expect(readInstallCatalogWatermarkSync(installDir, source).status).toBe('missing')

    // 7. Lazy registry DisplayVersion reconciliation on Windows uses live committed state.json version under lock
    if (process.platform === 'win32') {
      const execCalls: string[][] = []
      let currentDisplayVersion = '0.9.0'
      const fakeExec = vi.fn((_cmd: string, args: readonly string[]) => {
        execCalls.push([...args])
        if (args[0] === 'query' && args[1] === FY1SYNC_NSIS_INSTALL_REG_KEY) {
          return `\r\n${FY1SYNC_NSIS_INSTALL_REG_KEY}\r\n    InstallLocation    REG_SZ    ${installDir}\r\n`
        }
        if (args[0] === 'query' && args[1] === FY1SYNC_NSIS_UNINSTALL_REG_KEY && args[3] === 'UninstallString') {
          return `\r\n${FY1SYNC_NSIS_UNINSTALL_REG_KEY}\r\n    UninstallString    REG_SZ    "${path.join(installDir, 'Uninstall Fy1Sync.exe')}" /currentuser\r\n`
        }
        if (args[0] === 'query' && args[1] === FY1SYNC_NSIS_UNINSTALL_REG_KEY && args[3] === 'DisplayVersion') {
          return `\r\n${FY1SYNC_NSIS_UNINSTALL_REG_KEY}\r\n    DisplayVersion    REG_SZ    ${currentDisplayVersion}\r\n`
        }
        if (args[0] === 'add' && args.includes('DisplayVersion')) {
          currentDisplayVersion = args[args.indexOf('/d') + 1]!
        }
        return ''
      }) as unknown as typeof import('node:child_process').execFileSync

      // Even if a delayed older process passes fallback '0.9.0', live state.json is committed at '0.9.1' and wins!
      expect(reconcileNsisUninstallRegistrySync(installDir, '0.9.0', fakeExec, provider)).toEqual({ synced: true, version: '0.9.1' })
      expect(currentDisplayVersion).toBe('0.9.1')
      expect(reconcileNsisUninstallRegistrySync(installDir, '0.9.0', fakeExec, provider)).toEqual({ synced: false, skipped: true, version: '0.9.1' })
      expect(execCalls.filter(args => args[0] === 'add' && args.includes('DisplayVersion'))).toHaveLength(1)
    }
    expect(switched.targetSlot).toBe('b')
  })
})
