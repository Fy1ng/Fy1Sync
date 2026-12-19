import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeGifWithFfmpeg, MediaCapture, type CaptureDestinationKind } from './mediaCapture'
import { createDesktopService } from '../server/api'
import { FeatureApi } from '../server/featureApi'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvR0AAAAASUVORK5CYII='
const roots: string[] = []
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'syncer-capture-test-')); roots.push(root)
  const choose = vi.fn(async (kind: CaptureDestinationKind) => path.join(root, `export.${kind}`))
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

const MP4_CHUNK_0 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16, 0x41)])
const MP4_CHUNK_1 = Buffer.alloc(32, 0x42)
const WEBM_CHUNK = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24, 0x55)])

describe('video recording lifecycle and IPC binary validation', () => {
  it('streams MP4 and WebM chunks sequentially, verifies container magic, and saves atomically', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const job = await f.capture.beginVideo({ format: 'mp4' }, 10)
    expect(job.phase).toBe('recording')
    await expect(f.capture.appendVideoChunk(job.id, 0, MP4_CHUNK_0, 10)).resolves.toMatchObject({ chunks: 1, bytes: MP4_CHUNK_0.byteLength })
    await expect(f.capture.appendVideoChunk(job.id, 0, MP4_CHUNK_1, 10)).rejects.toMatchObject({ code: 'invalid-arguments' })
    await expect(f.capture.appendVideoChunk(job.id, 1, MP4_CHUNK_1, 999)).rejects.toMatchObject({ code: 'recording-not-found' })
    await expect(f.capture.appendVideoChunk(job.id, 1, MP4_CHUNK_1, 10)).resolves.toMatchObject({
      chunks: 2,
      bytes: MP4_CHUNK_0.byteLength + MP4_CHUNK_1.byteLength,
    })
    const exported = await f.capture.finishVideo(job.id, 10)
    expect(exported.status).toBe('saved')
    expect(await fs.readFile(exported.path!)).toEqual(Buffer.concat([MP4_CHUNK_0, MP4_CHUNK_1]))
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])

    // WebM container also verifies EBML header and saves cleanly.
    const webmJob = await f.capture.beginVideo({ format: 'webm' }, 10)
    await f.capture.appendVideoChunk(webmJob.id, 0, WEBM_CHUNK, 10)
    const webmOut = await f.capture.finishVideo(webmJob.id, 10)
    expect(webmOut.status).toBe('saved')
    expect(await fs.readFile(webmOut.path!)).toEqual(WEBM_CHUNK)
    await f.capture.dispose()
  })

  it('falls back to exclusive staged sibling temp file on EXDEV without corrupting existing destination', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const existingTarget = path.join(f.root, 'export.mp4')
    await fs.writeFile(existingTarget, Buffer.from('original-content'))
    const job = await f.capture.beginVideo({ format: 'mp4' })
    await f.capture.appendVideoChunk(job.id, 0, MP4_CHUNK_0)

    const realRename = fs.rename.bind(fs)
    let simulatedExdev = false
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (!simulatedExdev) {
        simulatedExdev = true
        throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
      }
      return realRename(oldPath, newPath)
    })
    try {
      const exported = await f.capture.finishVideo(job.id)
      expect(exported.status).toBe('saved')
      expect(simulatedExdev).toBe(true)
      expect(renameSpy).toHaveBeenCalledTimes(2)
      expect(await fs.readFile(existingTarget)).toEqual(MP4_CHUNK_0)
      const leftover = (await fs.readdir(f.root)).filter(name => name.startsWith('.fy1sync-recording-'))
      expect(leftover).toEqual([])
    } finally {
      renameSpy.mockRestore()
    }
    await f.capture.dispose()
  })

  it('reserves the shared recording slot synchronously before async fs.open and enforces mutual exclusion', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const realOpen = fs.open.bind(fs)
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve })
    const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      await openGate
      return realOpen(...args)
    })
    try {
      const first = f.capture.beginVideo({ format: 'mp4' })
      await expect(f.capture.beginVideo({ format: 'webm' })).rejects.toMatchObject({ code: 'capture-busy' })
      expect(() => f.capture.begin({ fps: 2, seconds: 1, width: 320 })).toThrow()
      releaseOpen()
      const started = await first
      expect(started.phase).toBe('recording')
      expect(await f.capture.cancelVideo(started.id)).toEqual({ cancelled: true })
    } finally {
      openSpy.mockRestore()
    }
    await f.capture.dispose()
  })

  it('latches video chunk write failures permanently and rejects forged container headers', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const job = await f.capture.beginVideo({ format: 'mp4' })
    await f.capture.appendVideoChunk(job.id, 0, MP4_CHUNK_0)

    const jobMap = (f.capture as unknown as { videoJobs: Map<string, { handle: { write: (...args: unknown[]) => Promise<unknown> } }> }).videoJobs
    const handle = jobMap.get(job.id)!.handle
    const writeSpy = vi.spyOn(handle, 'write').mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
    try {
      await expect(f.capture.appendVideoChunk(job.id, 1, MP4_CHUNK_1)).rejects.toMatchObject({ code: 'capture-failed' })
    } finally {
      writeSpy.mockRestore()
    }
    // Further appends and finish must stay blocked permanently after a failed chunk write.
    await expect(f.capture.appendVideoChunk(job.id, 2, MP4_CHUNK_1)).rejects.toMatchObject({ code: 'capture-failed' })
    await expect(f.capture.finishVideo(job.id)).rejects.toMatchObject({ code: 'capture-failed' })
    await f.capture.cancelVideo(job.id)

    // Forged header must be rejected before opening save dialog.
    const bad = await f.capture.beginVideo({ format: 'mp4' })
    await f.capture.appendVideoChunk(bad.id, 0, Buffer.from('not-an-mp4-container-at-all'))
    await expect(f.capture.finishVideo(bad.id)).rejects.toMatchObject({ code: 'capture-failed' })
    expect(f.choose).not.toHaveBeenCalled()
    await f.capture.dispose()
  })

  it('cancels video recording cleanly on releaseSender, configure(false), and during save dialog', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const j1 = await f.capture.beginVideo({ format: 'mp4' }, 42)
    await f.capture.appendVideoChunk(j1.id, 0, MP4_CHUNK_0, 42)
    expect(await f.capture.releaseSender(99)).toBe(false)
    expect(await f.capture.releaseSender(42)).toBe(true)
    expect(f.capture.state().videoRecordings).toEqual([])
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])

    const j2 = await f.capture.beginVideo({ format: 'mp4' }, 42)
    await f.capture.appendVideoChunk(j2.id, 0, MP4_CHUNK_0, 42)
    let dialogOpened!: () => void
    const opened = new Promise<void>(resolve => { dialogOpened = resolve })
    let releaseDialog!: (dest: string) => void
    f.choose.mockImplementationOnce(() => {
      dialogOpened()
      return new Promise<string>(resolve => { releaseDialog = resolve })
    })
    const finishing = f.capture.finishVideo(j2.id, 42).catch(error => error)
    await opened
    const cancelling = f.capture.configure(false)
    releaseDialog(path.join(f.root, 'should-not-save.mp4'))
    await cancelling
    expect(await finishing).toMatchObject({ code: 'disabled' })
    await expect(fs.stat(path.join(f.root, 'should-not-save.mp4'))).rejects.toThrow()
    expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    await f.capture.dispose()
  })

  it('routes Uint8Array video chunks through real DesktopService binary validation while rejecting malformed inputs', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const features = new FeatureApi({
      beginVideoRecording: (args, ctx) => f.capture.beginVideo(args, ctx.senderId),
      appendVideoChunk: (args, ctx) => f.capture.appendVideoChunk(args.id, args.index, args.chunk, ctx.senderId),
      finishVideoRecording: (args, ctx) => f.capture.finishVideo(args.id, ctx.senderId),
      cancelVideoRecording: (args, ctx) => f.capture.cancelVideo(args.id, ctx.senderId),
    })
    const service = createDesktopService({
      dataDir: f.root,
      proxy: { enabled: false, hosts: [], allowNonStandardPorts: false, maxRedirects: 3, requestTimeoutMs: 5_000 },
      registerMedia: (url) => url,
      features,
    })
    try {
      const begun = await service.invoke('beginVideoRecording', { format: 'mp4' }, { senderId: 7 })
      expect(begun.ok).toBe(true)
      const id = (begun as { ok: true; value: { id: string } }).value.id

      const validChunk = new Uint8Array(MP4_CHUNK_0)
      const appended = await service.invoke('appendVideoChunk', { id, index: 0, chunk: validChunk }, { senderId: 7 })
      expect(appended).toEqual({
        ok: true,
        value: { id, format: 'mp4', chunks: 1, bytes: MP4_CHUNK_0.byteLength, phase: 'recording' },
      })

      // Reject getter properties, extra fields, non-Uint8Array, empty chunk, and oversized backing buffers.
      const withGetter = { id, index: 1 }
      Object.defineProperty(withGetter, 'chunk', { enumerable: true, get: () => validChunk })
      expect(await service.invoke('appendVideoChunk', withGetter, { senderId: 7 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('appendVideoChunk', { id, index: 1, chunk: validChunk, extra: 1 }, { senderId: 7 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('appendVideoChunk', { id, index: 1, chunk: [1, 2, 3] }, { senderId: 7 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      expect(await service.invoke('appendVideoChunk', { id, index: 1, chunk: new Uint8Array(0) }, { senderId: 7 })).toMatchObject({ ok: false, code: 'invalid-arguments' })
      const hugeBacking = new Uint8Array(new ArrayBuffer(17 * 1024 * 1024), 0, 16)
      expect(await service.invoke('appendVideoChunk', { id, index: 1, chunk: hugeBacking }, { senderId: 7 })).toMatchObject({ ok: false, code: 'invalid-arguments' })

      const finished = await service.invoke('finishVideoRecording', { id }, { senderId: 7 })
      expect(finished).toMatchObject({ ok: true, value: { status: 'saved' } })
    } finally {
      await service.dispose?.()
      await f.capture.dispose()
    }
  })

  it('propagates fsync EIO during finishVideo instead of reporting saved', async () => {
    const f = await fixture(); await f.capture.configure(true)
    const realOpen = fs.open.bind(fs)
    let closeCalls = 0
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode)
      if (String(target).endsWith('recording.mp4') && flags === 'wx') {
        const realClose = handle.close.bind(handle)
        handle.sync = async () => {
          const eio = new Error('synthetic fsync EIO') as NodeJS.ErrnoException
          eio.code = 'EIO'
          throw eio
        }
        handle.close = async () => {
          closeCalls++
          return realClose()
        }
      }
      return handle
    })
    try {
      const job = await f.capture.beginVideo({ format: 'mp4' }, 9)
      await f.capture.appendVideoChunk(job.id, 0, MP4_CHUNK_0, 9)
      await expect(f.capture.finishVideo(job.id, 9)).rejects.toMatchObject({ code: 'capture-failed' })
      expect(closeCalls).toBe(1)
      expect(f.choose).not.toHaveBeenCalled()
      expect(await fs.readdir(path.join(f.root, 'capture-jobs'))).toEqual([])
    } finally {
      openSpy.mockRestore()
      await f.capture.dispose()
    }
  })

  it('reports hasActiveWork while a video recording is active and blocks new work after beginShutdown', async () => {
    const f = await fixture(); await f.capture.configure(true)
    try {
      expect(f.capture.hasActiveWork()).toBe(false)
      const job = await f.capture.beginVideo({ format: 'mp4' }, 9)
      expect(f.capture.hasActiveWork()).toBe(true)
      await f.capture.cancelVideo(job.id, 9)
      expect(f.capture.hasActiveWork()).toBe(false)

      f.capture.beginShutdown()
      expect(() => f.capture.begin({ fps: 8, seconds: 5, width: 640 }, 9)).toThrow(/已取消/)
      await expect(f.capture.beginVideo({ format: 'mp4' }, 9)).rejects.toMatchObject({ code: 'cancelled' })
      expect(f.capture.hasActiveWork()).toBe(false)
    } finally {
      await f.capture.dispose()
    }
  })
})
