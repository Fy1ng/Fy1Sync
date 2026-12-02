import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeGifWithFfmpeg, MediaCapture } from './mediaCapture'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvR0AAAAASUVORK5CYII='
const roots: string[] = []
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'syncer-capture-test-')); roots.push(root)
  const choose = vi.fn(async (kind: 'png' | 'gif') => path.join(root, `export.${kind}`))
  const encode = vi.fn(async (input: { output: string }, _signal: AbortSignal) => { await fs.writeFile(input.output, 'GIF89a-fixture') })
  const save = vi.fn()
  const capture = new MediaCapture({ root, load: () => undefined, save, chooseDestination: choose, encode })
  return { root, capture, choose, encode, save }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('syncer-capture-test-')) throw new Error('Unsafe fixture cleanup')
    await fs.rm(root, { recursive: true, force: true })
  }
})
describe('opt-in frame capture', () => {
  it('performs no capture work while disabled and saves only the submitted video frame', async () => {
    const f = await fixture()
    await expect(f.capture.screenshot(PNG)).rejects.toMatchObject({ code: 'disabled' })
    expect(f.choose).not.toHaveBeenCalled()
    await f.capture.configure(true)
    const saved = await f.capture.screenshot(PNG)
    expect(saved.status).toBe('saved')
    expect(await fs.readFile(saved.path!)).toEqual(Buffer.from(PNG, 'base64'))
    await f.capture.dispose()
  })
  it('encodes ordered bounded frames and removes private staging afterwards', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const job = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    await f.capture.append(job.id, 0, PNG)
    await expect(f.capture.append(job.id, 0, PNG)).rejects.toMatchObject({ code: 'invalid-arguments' })
    await f.capture.append(job.id, 1, PNG)
    await expect(f.capture.append(job.id, 2, PNG)).rejects.toMatchObject({ code: 'invalid-arguments' })
    expect((await f.capture.finish(job.id)).status).toBe('saved')
    expect(f.encode).toHaveBeenCalledOnce()
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    await f.capture.dispose()
  })
  it('disabling cancels staged recordings without encoding or exporting', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const job = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    await f.capture.append(job.id, 0, PNG)
    await f.capture.configure(false)
    expect(f.capture.state().recordings).toEqual([])
    expect(f.encode).not.toHaveBeenCalled()
    expect(f.choose).not.toHaveBeenCalled()
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    await f.capture.dispose()
  })
  it('rejects forged images and out-of-bound recording options', async () => {
    const f = await fixture(); await f.capture.configure(true)
    await expect(f.capture.screenshot(Buffer.from('not png').toString('base64'))).rejects.toMatchObject({ code: 'invalid-arguments' })
    expect(() => f.capture.begin({ fps: 60, seconds: 300, width: 4096 })).toThrow()
    expect(f.choose).not.toHaveBeenCalled()
    await f.capture.dispose()
  })
  it('cancelAll aborts active encoding without permanently disposing the capture service', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const signals: AbortSignal[] = []
    let encodeStarted!: () => void
    const started = new Promise<void>(resolve => { encodeStarted = resolve })
    f.encode.mockImplementationOnce((_input: { output: string }, signal: AbortSignal) => {
      signals.push(signal)
      encodeStarted()
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const job = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    await f.capture.append(job.id, 0, PNG)
    await f.capture.append(job.id, 1, PNG)
    const finishing = f.capture.finish(job.id).catch(error => error)
    await started

    expect(await f.capture.cancelAll()).toBe(true)
    expect(signals[0]?.aborted).toBe(true)
    expect(await finishing).toMatchObject({ code: 'capture-failed' })
    expect(f.capture.state().recordings).toEqual([])
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    // Capture remains usable for a reopened player window.
    const next = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    expect(next.phase).toBe('recording')
    expect(await f.capture.cancelAll()).toBe(true)
    expect(await f.capture.cancelAll()).toBe(false)
    await f.capture.dispose()
  })
  it('cancelAll waits for an already in-flight cancel(id) whose encoder exits asynchronously', async () => {
    const f = await fixture(); await f.capture.configure(true)
    let releaseExit!: () => void
    const exitGate = new Promise<void>(resolve => { releaseExit = resolve })
    let encodeStarted!: () => void
    const started = new Promise<void>(resolve => { encodeStarted = resolve })
    f.encode.mockImplementationOnce((_input: { output: string }, signal: AbortSignal) => {
      encodeStarted()
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => { void exitGate.then(() => reject(new Error('exited'))) }, { once: true })
      })
    })
    const job = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    await f.capture.append(job.id, 0, PNG)
    await f.capture.append(job.id, 1, PNG)
    const finishing = f.capture.finish(job.id).catch(error => error)
    await started

    const firstCancel = f.capture.cancel(job.id)
    let cancelAllSettled = false
    const secondCancel = f.capture.cancelAll().then(result => { cancelAllSettled = true; return result })
    await Promise.resolve()
    await Promise.resolve()
    expect(cancelAllSettled).toBe(false)

    releaseExit()
    expect(await firstCancel).toEqual({ cancelled: true })
    expect(await secondCancel).toBe(true)
    expect(await finishing).toMatchObject({ code: 'capture-failed' })
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    await f.capture.dispose()
  })
  it('cancelAll waits for finish() settlement even while awaiting save destination', async () => {
    const f = await fixture(); await f.capture.configure(true)
    let releaseDialog!: (dest: string) => void
    f.choose.mockImplementationOnce(() => new Promise<string>(resolve => { releaseDialog = resolve }))
    const job = f.capture.begin({ fps: 2, seconds: 1, width: 320 })
    await f.capture.append(job.id, 0, PNG)
    await f.capture.append(job.id, 1, PNG)
    const finishing = f.capture.finish(job.id).catch(error => error)
    for (let i = 0; i < 4; i++) await Promise.resolve()

    let cancelAllSettled = false
    const cancelling = f.capture.cancelAll().then(result => { cancelAllSettled = true; return result })
    await Promise.resolve()
    await Promise.resolve()
    expect(cancelAllSettled).toBe(false)

    releaseDialog(path.join(f.root, 'export.gif'))
    expect(await cancelling).toBe(true)
    expect(await finishing).toMatchObject({ code: 'cancelled' })
    expect(f.encode).not.toHaveBeenCalled()
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    await f.capture.dispose()
  })

  it('does not poison job.work after a write failure and prevents finish with missing frames', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const job = f.capture.begin({ fps: 2, seconds: 2, width: 320 })
    const writeSpy = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    try {
      await expect(f.capture.append(job.id, 0, PNG)).rejects.toMatchObject({ code: 'capture-failed' })
    } finally { writeSpy.mockRestore() }
    await expect(f.capture.append(job.id, 1, PNG)).resolves.toMatchObject({ frames: 1 })
    // accepted is 2, but only 1 frame actually wrote to disk -> finish must fail cleanly without invoking encode.
    await expect(f.capture.finish(job.id)).rejects.toMatchObject({ code: 'capture-failed' })
    expect(f.encode).not.toHaveBeenCalled()
    await f.capture.dispose()
  })

  it('escapes percent signs in GIF input directory paths and bounds close waits after SIGKILL', async () => {
    vi.useFakeTimers()
    try {
      const argsSeen: string[][] = []
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() }) as unknown as ChildProcess
      const fakeSpawn = vi.fn((_cmd: string, args: string[]) => { argsSeen.push(args); return child }) as unknown as typeof spawn
      const controller = new AbortController()
      const encoding = encodeGifWithFfmpeg('ffmpeg', {
        directory: 'C:\\Users\\100%Test\\capture-jobs\\id',
        output: 'C:\\Users\\100%Test\\out.gif',
        fps: 10,
        width: 320,
      }, controller.signal, { spawn: fakeSpawn, timeoutMs: 100, killTimeoutMs: 50 })
      const rejected = expect(encoding).rejects.toMatchObject({ code: 'capture-failed' })
      expect(argsSeen[0]![argsSeen[0]!.indexOf('-i') + 1]).toContain('100%%Test')
      expect(argsSeen[0]!.at(-1)).toBe('C:\\Users\\100%Test\\out.gif')
      // Child ignores SIGKILL and never emits close -> bounded killTimeoutMs still settles.
      await vi.advanceTimersByTimeAsync(150)
      await rejected
      expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    } finally { vi.useRealTimers() }
  })
})
