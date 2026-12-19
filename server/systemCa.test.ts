import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemCaController, installNodeSystemCaCertificates } from './systemCa'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('installNodeSystemCaCertificates', () => {
  it('merges OS root CAs additively with bundled CAs and stays idempotent', () => {
    let active = ['CERT_A', 'CERT_B']
    const setDefaultCACertificates = vi.fn((certs: readonly string[]) => { active = [...certs] })
    const api = {
      getCACertificates: (type?: 'default' | 'system' | 'bundled' | 'extra') =>
        type === 'system' ? ['CERT_B', 'CERT_SYS_1', 'CERT_SYS_2'] : active,
      setDefaultCACertificates,
    }

    expect(installNodeSystemCaCertificates(api)).toEqual({ installed: true, total: 4, added: 2 })
    expect(setDefaultCACertificates).toHaveBeenCalledTimes(1)
    expect(active).toEqual(['CERT_A', 'CERT_B', 'CERT_SYS_1', 'CERT_SYS_2'])

    // Second call is a no-op once system CAs are already merged.
    expect(installNodeSystemCaCertificates(api)).toEqual({ installed: false, total: 4, added: 0 })
    expect(setDefaultCACertificates).toHaveBeenCalledTimes(1)
  })

  it('degrades safely when runtime lacks CA APIs or the OS certificate store throws', () => {
    expect(installNodeSystemCaCertificates({})).toEqual({ installed: false, total: 0, added: 0 })
    expect(installNodeSystemCaCertificates({
      getCACertificates: () => { throw new Error('store unavailable') },
      setDefaultCACertificates: vi.fn(),
    })).toEqual({ installed: false, total: 0, added: 0 })
  })
})

describe('createSystemCaController', () => {
  it('tracks TTL, respects generation guards on markPreferred/invalidate, and skips temp files on Windows/Linux', async () => {
    let now = 10_000
    const controller = createSystemCaController({ now: () => now, cacheTtlMs: 60_000, platform: 'win32' })
    expect(controller.isPreferred()).toBe(false)
    expect(await controller.acquireCaBundle?.()).toBeUndefined()

    const gen0 = controller.currentGeneration()
    controller.markPreferred(gen0)
    expect(controller.isPreferred()).toBe(true)

    now += 60_001
    expect(controller.isPreferred()).toBe(false)

    // Generation mismatch prevents stale writes or stale clears.
    const gen1 = controller.currentGeneration()
    controller.invalidate()
    controller.markPreferred(gen1)
    expect(controller.isPreferred()).toBe(false)

    const gen2 = controller.currentGeneration()
    controller.markPreferred(gen2)
    controller.invalidate(gen1)
    expect(controller.isPreferred()).toBe(true)
    controller.invalidate(gen2)
    expect(controller.isPreferred()).toBe(false)
    await controller.dispose?.()
  })

  it('reclaims darwin PEM bundles via ref-counted leases, cleans up write failures immediately, and survives concurrent dispose()', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-sysca-test-'))
    tempDirs.push(tmpRoot)
    const tlsApi = {
      getCACertificates: (type?: 'default' | 'system' | 'bundled' | 'extra') => type === 'system'
        ? ['-----BEGIN CERTIFICATE-----\nSYS\n-----END CERTIFICATE-----']
        : ['-----BEGIN CERTIFICATE-----\nDEF\n-----END CERTIFICATE-----'],
    }
    const controller = createSystemCaController({ platform: 'darwin', tmpDir: tmpRoot, tlsApi })

    const lease1 = await controller.acquireCaBundle?.()
    expect(lease1).toBeDefined()
    expect(existsSync(lease1!.path)).toBe(true)
    const contents = await readFile(lease1!.path, 'utf8')
    expect(contents).toContain('DEF')
    expect(contents).toContain('SYS')
    if (process.platform !== 'win32') {
      expect((await stat(lease1!.path)).mode & 0o777).toBe(0o600)
    }

    // Second acquire reuses the same bundle path until invalidated.
    const lease2 = await controller.acquireCaBundle?.()
    expect(lease2?.path).toBe(lease1!.path)
    lease2!.release()

    // invalidate() keeps the leased bundle alive while lease1 is held, then reclaims it immediately on release().
    controller.invalidate()
    expect(existsSync(lease1!.path)).toBe(true)
    const lease3 = await controller.acquireCaBundle?.()
    expect(lease3).toBeDefined()
    expect(lease3!.path).not.toBe(lease1!.path)

    lease1!.release()
    await vi.waitFor(() => expect(existsSync(lease1!.path)).toBe(false))

    // Unleased bundle is reclaimed immediately upon invalidate().
    lease3!.release()
    const path3 = lease3!.path
    controller.invalidate()
    await vi.waitFor(() => expect(existsSync(path3)).toBe(false))
    await controller.dispose?.()
    expect(await controller.acquireCaBundle?.()).toBeUndefined()

    // Write failure cleans up the freshly created temp directory immediately and does not poison subsequent retries.
    const failRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-sysca-fail-'))
    tempDirs.push(failRoot)
    let failNextWrite = true
    const failController = createSystemCaController({
      platform: 'darwin',
      tmpDir: failRoot,
      tlsApi,
      writeFileImpl: (async (...args: Parameters<typeof writeFile>) => {
        if (failNextWrite) {
          failNextWrite = false
          throw new Error('disk full')
        }
        return writeFile(...args)
      }) as typeof writeFile,
    })
    expect(await failController.acquireCaBundle?.()).toBeUndefined()
    expect(await readdir(failRoot)).toEqual([])
    const recoveredLease = await failController.acquireCaBundle?.()
    expect(recoveredLease).toBeDefined()
    expect(existsSync(recoveredLease!.path)).toBe(true)
    recoveredLease!.release()
    failController.invalidate()
    await vi.waitFor(async () => expect(await readdir(failRoot)).toEqual([]))
    await failController.dispose?.()

    // Aborted caller during bundle creation does not hold a leaked ref; invalidate() reclaims immediately without dispose().
    const abortRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-sysca-abort-'))
    tempDirs.push(abortRoot)
    let markAbortWriteStarted!: () => void
    const abortWriteStarted = new Promise<void>(resolve => { markAbortWriteStarted = resolve })
    let releaseAbortWrite!: () => void
    const abortWriteGate = new Promise<void>(resolve => { releaseAbortWrite = resolve })
    const abortController = createSystemCaController({
      platform: 'darwin',
      tmpDir: abortRoot,
      tlsApi,
      writeFileImpl: (async (...args: Parameters<typeof writeFile>) => {
        markAbortWriteStarted()
        await abortWriteGate
        return writeFile(...args)
      }) as typeof writeFile,
    })
    const callerAbort = new AbortController()
    const abortedAcquire = abortController.acquireCaBundle!(callerAbort.signal)
    await abortWriteStarted
    callerAbort.abort()
    releaseAbortWrite()
    expect(await abortedAcquire).toBeUndefined()
    abortController.invalidate()
    await vi.waitFor(async () => expect(await readdir(abortRoot)).toEqual([]))
    await abortController.dispose?.()

    // Concurrent dispose() during bundle creation leaves zero leftover directories.
    const raceRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-sysca-race-'))
    tempDirs.push(raceRoot)
    let markWriteStarted!: () => void
    const writeStarted = new Promise<void>(resolve => { markWriteStarted = resolve })
    let releaseWrite!: () => void
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })
    const raceController = createSystemCaController({
      platform: 'darwin',
      tmpDir: raceRoot,
      tlsApi,
      writeFileImpl: (async (...args: Parameters<typeof writeFile>) => {
        markWriteStarted()
        await writeGate
        return writeFile(...args)
      }) as typeof writeFile,
    })
    const pendingAcquire = raceController.acquireCaBundle!()
    await writeStarted
    const disposing = raceController.dispose!()
    releaseWrite()
    expect(await pendingAcquire).toBeUndefined()
    await disposing
    expect(await readdir(raceRoot)).toEqual([])
  })
})
