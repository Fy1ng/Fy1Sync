import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferManager, buildFfmpegArgs, parseHlsSegments, type BufferClock, type BufferState, type BufferInput } from './bufferManager'
import { AdaptivePullError, type AdaptivePullOptions } from './adaptivePuller'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import { StreamFailureError } from '../server/networkFailure'

const source = { videoUrl: 'https://rr1.googlevideo.com/v?sig=PRIVATE_VIDEO', audioUrl: 'https://rr1.googlevideo.com/a?sig=PRIVATE_AUDIO', videoContainer: 'webm' as const, height: 1440 }
const input: BufferInput = { url: 'https://rr1.googlevideo.com/hls?sig=PRIVATE_HLS', adaptive: source }
class Child extends EventEmitter {
  stdin = new PassThrough()
  stderr = new PassThrough()
  stdout = new PassThrough()
  stdio = [this.stdin, this.stdout, this.stderr, new PassThrough()]
  kill() { this.emit('close', 1); return true }
}
async function settle(test: () => boolean) { await vi.waitFor(() => expect(test()).toBe(true), { timeout: 2000, interval: 5 }) }
const fixtures: { root: string; manager: BufferManager }[] = []
async function fixture(retainSeconds = 180) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-adaptive-'))
  const states: BufferState[] = [], children: Child[] = [], args: string[][] = []
  const timers = new Map<number, () => void>()
  let serial = 0, time = 0
  const clock: BufferClock = { now: () => time, setTimeout: fn => { timers.set(++serial, fn); return serial }, clearTimeout: id => { timers.delete(id as number) } }
  const advance = async () => {
    const callbacks = [...timers.values()]; timers.clear(); time += 1000
    callbacks.forEach(fn => fn())
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
  const pulls: { fail: (error: Error) => void; signal: AbortSignal; progress?: AdaptivePullOptions['progress'] }[] = []
  const close = vi.fn()
  const manager = new BufferManager({ userDataDir: root, ffmpegPath: 'ffmpeg', clock, retainSeconds, deleteGraceMs: 0,
    adaptiveTransport: async () => ({ audioInput: 'pipe:3', extraPipe: true, close }),
    spawn: (_file, command) => { const child = new Child(); children.push(child); args.push(command); return child },
    pullAdaptive: async (_source, options) => new Promise<void>((_resolve, reject) => {
      pulls.push({ fail: reject, signal: options.signal, progress: options.progress })
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }), killTree: async child => { child.kill() },
  })
  manager.subscribe(state => states.push(state))
  const current = () => states.filter(item => item.role === 'official').at(-1)!
  const f = { root, manager, states, children, args, advance, pulls, close, current }
  fixtures.push(f)
  return f
}
afterEach(async () => { for (const f of fixtures.splice(0)) { await f.manager.dispose(); await rm(f.root, { recursive: true, force: true }) } })
async function manifest(f: Awaited<ReturnType<typeof fixture>>, childIndex: number, durations = [2, 2]) {
  const rawPath = f.args[childIndex]!.at(-1)!
  const directory = path.dirname(rawPath)
  const runMatch = /^raw_(\d+)\.m3u8$/.exec(path.basename(rawPath))
  const run = runMatch ? Number(runMatch[1]) : childIndex
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-MAP:URI="init_${run}.mp4"`, '#EXT-X-MEDIA-SEQUENCE:0']
  await writeFile(path.join(directory, `init_${run}.mp4`), 'init')
  for (let n = 0; n < durations.length; n++) {
    const uri = `segment_${run}_${String(n).padStart(9, '0')}.m4s`
    await writeFile(path.join(directory, uri), 'fragment')
    lines.push(`#EXTINF:${durations[n]},`, uri)
  }
  await writeFile(rawPath, lines.join('\n') + '\n')
  f.children[childIndex]!.stdout.write('frame=120\nout_time_us=4000000\n')
  return directory
}

describe('adaptive producer in the existing buffer state machine', () => {
  it('re-resolves after expiry then automatically falls back after two failures without changing its capability', async () => {
    const f = await fixture()
    const resolve = vi.fn(async (hlsOnly?: boolean) => hlsOnly ? { url: input.url, qualityHeight: 1080 } : input)
    const { url } = await f.manager.start('official', resolve)
    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance(); await settle(() => f.current().seconds === 4)
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.pulls.length === 2)
    expect(resolve.mock.calls.map(call => call[0])).toEqual([false, false])
    await manifest(f, 1)
    await f.advance(); await settle(() => f.current().seconds === 8)
    f.children[1]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.children.length === 3)
    expect(resolve.mock.calls.map(call => call[0])).toEqual([false, false, true])
    expect(f.args[2]).toContain('-hls_segment_type')
    await manifest(f, 2)
    await f.advance(); await settle(() => f.current().seconds === 12)
    expect(f.current()).toMatchObject({ state: 'ready', notice: { code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080 } })
    const body = await (await f.manager.handle(new Request(url))).text()
    expect(body.match(/#EXT-X-DISCONTINUITY\n/g)).toHaveLength(2)
    expect(body.match(/#EXT-X-MAP:/g)).toHaveLength(3)
    expect(JSON.stringify(f.states)).not.toMatch(/PRIVATE|googlevideo|Cookie|pipe:3/)
  })

  it('retains fMP4 by EXTINF sum and removes an init only after its last fragment leaves the window', async () => {
    const f = await fixture(8)
    const { url } = await f.manager.start('official', async () => input)
    await settle(() => f.children.length === 1)
    const directory = await manifest(f, 0, [3, 3, 3])
    await f.advance(); await settle(() => f.current().seconds === 9)
    f.children[0]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.children.length === 2)
    await manifest(f, 1, [2])
    await f.advance(); await settle(() => f.current().seconds === 8)
    expect(await readFile(path.join(directory, 'init_0.mp4'), 'utf8')).toBe('init')
    await manifest(f, 1, [2, 2, 2, 2])
    await f.advance()
    await settle(() => f.current().seconds === 8)
    await settle(() => f.states.at(-1)?.state === 'ready')
    await vi.waitFor(async () => expect(await readdir(directory)).not.toContain('init_0.mp4'))
    const body = await (await f.manager.handle(new Request(url))).text()
    expect(body).toContain('#EXT-X-VERSION:7')
    expect(body).toContain('#EXT-X-MAP:URI="init_1.mp4"')
    expect(body).not.toContain('init_0.mp4')
    expect(parseHlsSegments(body).segments).toHaveLength(4)
    const init = await f.manager.handle(new Request(url.replace('index.m3u8', 'init_1.mp4')))
    expect(init.headers.get('content-type')).toBe('video/mp4')
    const segment = await f.manager.handle(new Request(url.replace('index.m3u8', 'segment_1_000000000.m4s'), { headers: { range: 'bytes=0-3' } }))
    expect(segment.status).toBe(206)
    expect(await segment.text()).toBe('frag')
  })

  it('aborts the puller and closes the local transport on stop', async () => {
    const f = await fixture()
    await f.manager.start('official', async () => input)
    await settle(() => f.pulls.length === 1)
    await f.manager.stop('official')
    expect(f.pulls[0]!.signal.aborted).toBe(true)
    expect(f.close).toHaveBeenCalled()
    await f.advance()
    expect(f.children).toHaveLength(1)
    expect(f.current().state).toBe('stopped')
  })

  it('counts token re-resolution failures toward the same fallback budget', async () => {
    const f = await fixture()
    let attempts = 0
    await f.manager.start('official', async hlsOnly => {
      if (hlsOnly) return { url: input.url, qualityHeight: 720 }
      if (attempts++ > 0) throw new Error('PRIVATE token provider failure')
      return input
    })
    await settle(() => f.pulls.length === 1)
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.current().retryInMs === 0)
    await f.advance(); await settle(() => f.children.length === 2)
    // Deferred notice publication: fallback notice must NOT commit before the fallback run seals a segment.
    expect(f.current().notice).toBeUndefined()
    await manifest(f, 1)
    await f.advance(); await settle(() => f.current().notice !== undefined)
    expect(f.current().notice).toEqual({ code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 720 })
  })

  it('rejects publication completely (no segments, playlist, ready, or notice) when onRunPublished returns false, then updates notice across subsequent fallbacks', async () => {
    const f = await fixture()
    let accepted = false
    let hlsCalls = 0
    const { url } = await f.manager.start('official', async hlsOnly => {
      if (!hlsOnly) return input
      hlsCalls++
      return {
        url: input.url,
        qualityHeight: hlsCalls === 3 ? 720 : 1080,
        toCodecHint: hlsCalls === 1 ? 'vp9' : hlsCalls === 2 ? 'vp9' : 'h264',
        onRunPublished: () => accepted,
      }
    })
    await settle(() => f.pulls.length === 1)
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.pulls.length === 2)
    f.pulls[1]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().retryInMs === 0)
    await f.advance(); await settle(() => f.children.length === 3)
    expect(f.current().notice).toBeUndefined()

    // Publication rejected by onRunPublished (e.g. auth invalidated before commit):
    // must NOT commit notice, must NOT enter ready, must NOT publish segment_2_* into playlist, and must enter cleanup/retry.
    await manifest(f, 2)
    await f.advance()
    await settle(() => f.current().state === 'reconnecting' && f.current().reason === 'publish-rejected')
    expect(f.current().notice).toBeUndefined()
    expect(f.states.some(s => s.state === 'ready')).toBe(false)
    const rejectedPlaylistRes = await f.manager.handle(new Request(url))
    if (rejectedPlaylistRes.status === 200) {
      expect(await rejectedPlaylistRes.text()).not.toContain('segment_2_')
    }

    // Advance to Run 3 (accepted = true, VP9 @ 1080p) -> publishes segments and commits VP9 notice.
    accepted = true
    await f.advance(); await settle(() => f.children.length === 4)
    expect(f.current().notice).toBeUndefined()
    await manifest(f, 3)
    await f.advance()
    await settle(() => f.current().notice?.toCodec === 'vp9')
    expect(f.current().notice).toEqual({ code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080, toCodec: 'vp9' })
    const vp9Playlist = await (await f.manager.handle(new Request(url))).text()
    expect(vp9Playlist).toContain('segment_3_')
    expect(vp9Playlist).not.toContain('segment_2_')

    // Subsequent fallback run (H.264 @ 720p) updates committed notice once published and accepted.
    f.children[3]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.children.length === 5)
    // Notice still stays at prior VP9 before Run 4 seals & publishes!
    expect(f.current().notice).toEqual({ code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 1080, toCodec: 'vp9' })
    await manifest(f, 4)
    await f.advance()
    await settle(() => f.current().notice?.toCodec === 'h264')
    expect(f.current().notice).toEqual({ code: 'youtube-adaptive-fallback', fromHeight: 1440, toHeight: 720, toCodec: 'h264' })
  })

  it('bounds repeated HLS-only resolve failures under reconnectAttempts=0 to youtube-fallback-exhausted without marking unresolved formats excluded', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    const resolveCalls: Array<{ hlsOnly: boolean | undefined; options: unknown }> = []
    let call = 0
    await f.manager.start('official', async (hlsOnly, options) => {
      resolveCalls.push({ hlsOnly, options })
      call++
      if (call === 1) return { ...input, network, youtubeCodecFallback: true }
      if (call === 2) return { ...input, network, youtubeCodecFallback: true }
      // All subsequent HLS-only resolves fail with a retryable error (run.resolved === false).
      throw new Error('transient extractor outage')
    })
    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance()
    await settle(() => f.current().state === 'ready')

    // Adaptive fails twice -> enters HLS-only fallback (step 1 of 4).
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.pulls.length === 2)
    f.pulls[1]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().retryInMs === 0)

    // Repeated unresolved HLS-only failures MUST still exhaust the 4-step budget cleanly instead of looping forever.
    for (let tick = 0; tick < 25 && f.current().state !== 'failed'; tick++) {
      await f.advance()
    }
    await settle(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({
      state: 'failed',
      reason: 'youtube-fallback-exhausted',
      retriesRemaining: 0,
      failure: { code: 'youtube-fallback-exhausted', nonRetryable: true },
    })
    // Every retry after an unresolved run (index >= 3) must NOT pass excludeFailed: true.
    for (const entry of resolveCalls.slice(3)) {
      expect(entry.options).toBeUndefined()
    }
  })

  it('does not burn fallback steps or pass excludeFailed when publish rejection is first discovered in finishRun final refresh after FFmpeg exits', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    const resolveCalls: Array<{ hlsOnly: boolean | undefined; options: unknown }> = []
    let allowPublish = true
    const { url } = await f.manager.start('official', async (hlsOnly, options) => {
      resolveCalls.push({ hlsOnly, options })
      if (!hlsOnly) return { ...input, network, youtubeCodecFallback: true }
      return {
        url: 'https://rr1.googlevideo.com/compat-1080.m3u8',
        network,
        youtubeCodecFallback: true,
        qualityHeight: 1080,
        toCodecHint: 'h264',
        canPublishRun: () => allowPublish,
      }
    })
    // Run 0 (adaptive): publish segments so session is already playing.
    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance()
    await settle(() => f.current().state === 'ready')

    // Fail adaptive twice -> enters HLS-only fallback (youtubeCodecFallbackSteps = 1).
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.pulls.length === 2)
    f.pulls[1]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().retryInMs === 0)
    await f.advance(); await settle(() => f.children.length === 3)

    // Run 2 (HLS-only): fail once before publishing so hlsCandidateAttempts becomes 1.
    f.children[2]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.children.length === 4)

    // Run 3 (HLS-only, hlsCandidateAttempts === 1): writes sealed segments, auth invalidates,
    // and FFmpeg exits BEFORE the next poll so finishRun()'s final refresh discovers publish rejection!
    allowPublish = false
    await manifest(f, 3)
    f.children[3]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting' && f.current().reason === 'publish-rejected')

    // Rejected Run 3 segments must NOT appear in the live playlist.
    const livePlaylist = await (await f.manager.handle(new Request(url))).text()
    expect(livePlaylist).toContain('segment_0_')
    expect(livePlaylist).not.toContain('segment_3_')
    expect(f.current().notice).toBeUndefined()

    // Next resolve (Run 4) MUST NOT receive { excludeFailed: true }!
    allowPublish = true
    await f.advance(); await settle(() => f.children.length === 5)
    expect(resolveCalls.at(-1)).toEqual({ hlsOnly: true, options: undefined })

    // With auth restored, the same compatible HLS format publishes cleanly and commits notice.
    await manifest(f, 4)
    await f.advance()
    await settle(() => f.current().state === 'ready' && f.current().notice?.toCodec === 'h264')
    const recoveredPlaylist = await (await f.manager.handle(new Request(url))).text()
    expect(recoveredPlaylist).toContain('segment_4_')
    expect(recoveredPlaylist).not.toContain('segment_3_')
  })

  it('steps an already-playing YouTube HLS-only session under reconnectAttempts=0 across 403, timeout, and resolve errors to youtube-fallback-exhausted', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    const resolveCalls: Array<{ hlsOnly: boolean | undefined; options: unknown }> = []
    let step = 0
    await f.manager.start('official', async (hlsOnly, options) => {
      resolveCalls.push({ hlsOnly, options })
      step++
      if (step === 1) {
        // Initial adaptive run publishes segments first so session.segments.length > 0.
        return { ...input, network, youtubeCodecFallback: true }
      }
      if (step === 2) {
        // Fallback step 1 (hlsOnly): separated VP9 HLS, will fail with HTTP 403.
        return {
          url: 'https://rr1.googlevideo.com/vp9.m3u8',
          network,
          youtubeCodecFallback: true,
          videoCodec: 'vp9',
          qualityHeight: 1080,
          toCodecHint: 'vp9',
          readFailure: () => ({ stage: 'http', source: 'media', status: 403, code: 'http-403', message: 'HTTP 403' }),
        }
      }
      if (step === 3) {
        // Intervening resolve failure: must NOT burn a format exclusion or exhaust prematurely.
        throw new Error('temporary dns blip')
      }
      // Subsequent HLS candidates fail before publishing with non-403 error / exit until 4-step budget exhausts.
      return {
        url: `https://rr1.googlevideo.com/hls-${step}.m3u8`,
        network,
        youtubeCodecFallback: true,
        qualityHeight: 1080,
        toCodecHint: 'h264',
      }
    })

    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance()
    await settle(() => f.current().state === 'ready')

    // Adaptive fails twice -> steps to HLS-only (step 1 of 4).
    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance(); await settle(() => f.children.length >= 2)
    // Run 1 (still adaptive? wait: step 2 returned HLS with resetFailures=true after published run 0!)
    // Actually because run 0 published, adaptiveAttempts was 1 (< 2) and run 1 received resetFailures=true;
    // Now run 1 fails with HTTP 403 before publishing -> triggers step to hlsOnly with excludeFailed: true!
    f.children[1]!.emit('close', 1)
    await settle(() => f.current().state === 'reconnecting')
    // Drive through the remaining fallback steps until exhausted.
    for (let tick = 0; tick < 20 && f.current().state !== 'failed'; tick++) {
      await f.advance()
      const latestChild = f.children.at(-1)
      if (latestChild && f.current().state === 'buffering') {
        latestChild.emit('close', 1)
        await new Promise<void>(resolve => setTimeout(resolve, 15))
      }
    }
    await settle(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({
      state: 'failed',
      reason: 'youtube-fallback-exhausted',
      retriesRemaining: 0,
      failure: { code: 'youtube-fallback-exhausted', nonRetryable: true },
    })
    // Intervening source-resolve-failed (step 3) must NOT pass excludeFailed: true on its retry (step 4).
    expect(resolveCalls[3]?.options).toBeUndefined()
  })

  it('keeps the adaptive producer alive without reconnecting when pullAdaptive recovers from early 404s', async () => {
    const { pullAdaptive } = await import('./adaptivePuller')
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-adaptive-404-'))
    let pullsFor101 = 0
    const children: Child[] = []
    const states: BufferState[] = []
    const manager = new BufferManager({
      userDataDir: root, ffmpegPath: 'ffmpeg', pollIntervalMs: 25, deleteGraceMs: 0,
      adaptiveTransport: async () => ({ audioInput: 'pipe:3', extraPipe: true, close: vi.fn() }),
      spawn: () => { const child = new Child(); children.push(child); return child },
      pullAdaptive: (adaptiveSource, options) => pullAdaptive(adaptiveSource, {
        ...options,
        resolve: async () => ['142.250.0.1'],
        sleep: async () => {},
        fetchImpl: (async (raw) => {
          const sq = Number(new URL(String(raw)).searchParams.get('sq'))
          if (sq === 101 && ++pullsFor101 <= 4) {
            return new Response('pending', { status: 404, headers: { 'x-head-seqnum': '100' } })
          }
          if (sq <= 101) {
            return new Response(`chunk-${sq}`, { status: 200, headers: { 'x-head-seqnum': sq >= 101 ? '101' : '100' } })
          }
          return await new Promise<Response>((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }) as typeof fetch,
      }),
      killTree: async child => { child.kill() },
    })
    manager.subscribe(state => states.push(state))
    try {
      await manager.start('official', async () => ({
        url: input.url,
        adaptive: {
          ...source,
          videoUrl: 'https://rr1.googlevideo.com/v?sig=PRIVATE_VIDEO&dur=2.000',
          audioUrl: 'https://rr1.googlevideo.com/a?sig=PRIVATE_AUDIO&dur=2.000',
        },
      }))
      const received: string[] = []
      await settle(() => children.length === 1)
      children[0]!.stdin.on('data', chunk => received.push(chunk.toString()))
      await vi.waitFor(() => expect(received.join('')).toContain('chunk-101'), { timeout: 2000, interval: 10 })
      expect(pullsFor101).toBeGreaterThanOrEqual(5)
      expect(children).toHaveLength(1)
      expect(states.some(state => state.state === 'reconnecting' || state.state === 'failed')).toBe(false)
    } finally {
      await manager.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('tracks pullAdaptive received/written progress under DEFAULT_MEDIA_NETWORK to keep slow startups alive while recovering silent hangs', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await f.manager.start('official', async () => ({ ...input, network }))
    await settle(() => f.pulls.length === 1)
    expect(typeof f.pulls[0]!.progress).toBe('function')

    // Continuously report received/written progress for 65s (beyond the 50s zero-config idle limit)
    // before any segment seals -> slow startup must NOT be falsely stalled!
    f.pulls[0]!.progress!({ track: 'probe', phase: 'received', sq: 0, head: 10, bytes: 0 })
    for (let step = 1; step <= 65; step++) {
      if (step % 5 === 0) {
        f.pulls[0]!.progress!({ track: 'video', phase: 'received', sq: step, head: step + 2, bytes: 65536 })
        f.pulls[0]!.progress!({ track: 'video', phase: 'written', sq: step, head: step + 2, bytes: 65536 })
      }
      await f.advance()
    }
    expect(f.children).toHaveLength(1)
    expect(f.states.some(s => s.state === 'stalled' || s.state === 'reconnecting' || s.state === 'failed')).toBe(false)

    // Once silent (no progress, no packets, no sealed segment) for the bounded zero-config idle window (50s),
    // BufferManager must stall, abort pullAdaptive, and reconnect.
    for (let step = 0; step < 52; step++) await f.advance()
    await settle(() => f.states.some(s => s.state === 'stalled'))
    expect(f.pulls[0]!.signal.aborted).toBe(true)
    await settle(() => f.pulls.length >= 2)
  })

  it('terminates immediately on mid-stream deterministic refusal under DEFAULT_MEDIA_NETWORK without falling back to HLS or looping', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    let calls = 0
    const resolve = vi.fn(async () => {
      calls++
      if (calls === 1) return { ...input, network }
      throw new StreamFailureError({
        stage: 'resolve',
        code: 'restricted',
        reason: 'cookies-invalidated',
        message: 'raw untrusted',
      })
    })
    await f.manager.start('official', resolve)
    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance()
    await settle(() => f.current().state === 'ready')

    f.pulls[0]!.fail(new AdaptivePullError('adaptive-expired', 403))
    await settle(() => f.current().state === 'reconnecting')
    await f.advance()
    await settle(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({
      state: 'failed',
      reason: 'cookies-invalidated',
      retriesRemaining: 0,
      failure: { stage: 'resolve', code: 'restricted', reason: 'cookies-invalidated', nonRetryable: true },
    })
    for (let i = 0; i < 5; i++) await f.advance()
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('preserves playback-not-ready/stall failure when aborting pullAdaptive during stall recovery', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await f.manager.start('official', async () => ({ ...input, network }))
    await settle(() => f.pulls.length === 1)
    // Simulate real pullAdaptive rejecting with a generic abort/network error as soon as run.abort fires.
    f.pulls[0]!.signal.addEventListener('abort', () => {
      f.pulls[0]!.fail(Object.assign(new Error('aborted by stall'), { code: 'ECONNRESET' }))
    }, { once: true })

    for (let step = 0; step < 52; step++) await f.advance()
    await settle(() => f.states.some(s => s.state === 'reconnecting'))
    const reconnecting = f.states.find(s => s.state === 'reconnecting')
    expect(reconnecting?.failure).toMatchObject({ stage: 'playback-not-ready', code: 'playback-not-ready' })
    expect(reconnecting?.failure?.code).not.toBe('connection-failed')
  })

  it('never lets final exit refresh clearing an old stderr 404 wipe out a newer adaptive deterministic refusal', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await f.manager.start('official', async () => ({ ...input, network }))
    await settle(() => f.pulls.length === 1)
    await manifest(f, 0)
    await f.advance()
    await settle(() => f.current().state === 'ready')

    // 1. Old transient stderr 404 arrives.
    f.children[0]!.stderr.write('Server returned 404 Not Found\n')
    await f.advance()

    // 2. Two unpublished recovery segments are written, then pullAdaptive fails with deterministic login-required.
    const raw = f.args[0]!.at(-1)!
    const dir = path.dirname(raw)
    await writeFile(path.join(dir, 'segment_0_000000002.m4s'), 'm4s-2')
    await writeFile(path.join(dir, 'segment_0_000000003.m4s'), 'm4s-3')
    await writeFile(raw, [
      '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-MAP:URI="init_0.mp4"',
      '#EXTINF:2,', 'segment_0_000000000.m4s',
      '#EXTINF:2,', 'segment_0_000000001.m4s',
      '#EXTINF:2,', 'segment_0_000000002.m4s',
      '#EXTINF:2,', 'segment_0_000000003.m4s',
    ].join('\n') + '\n')
    f.pulls[0]!.fail(new StreamFailureError({ stage: 'resolve', code: 'login-required', message: 'raw SECRET' }))

    await settle(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({
      state: 'failed',
      reason: 'login-required',
      retriesRemaining: 0,
      failure: { stage: 'resolve', code: 'login-required', nonRetryable: true },
    })
    expect(f.states.some(s => s.state === 'reconnecting')).toBe(false)
    expect(JSON.stringify(f.current())).not.toContain('SECRET')
  })
})

describe('adaptive mux boundaries', () => {
  it.each(['webm', 'mp4'] as const)('feeds concatenated %s video and MP4 audio via distinct inputs without signed URLs', videoContainer => {
    const args = buildFfmpegArgs({ ...input, adaptive: { ...source, videoContainer } }, '/buffer', 1)
    expect(args.filter(value => value === '-i')).toHaveLength(2)
    expect(args).toContain('pipe:0'); expect(args).toContain('pipe:3')
    expect(args).toContain('fmp4'); expect(args).toContain('copy')
    expect(args.join(' ')).not.toMatch(/PRIVATE|concat|googlevideo/)
  })
  it('allocates larger video probesize and analyzeduration for 4K adaptive streams while keeping audio tight', () => {
    const uhdArgs = buildFfmpegArgs({ ...input, adaptive: { ...source, height: 2160 } }, '/buffer', 1)
    const videoSectionEnd = uhdArgs.indexOf('pipe:0')
    const videoSection = uhdArgs.slice(0, videoSectionEnd)
    const audioSection = uhdArgs.slice(videoSectionEnd, uhdArgs.indexOf('pipe:3'))
    expect(videoSection[videoSection.indexOf('-probesize') + 1]).toBe('8388608')
    expect(videoSection[videoSection.indexOf('-analyzeduration') + 1]).toBe('2000000')
    expect(audioSection[audioSection.indexOf('-probesize') + 1]).toBe('1048576')
    expect(audioSection[audioSection.indexOf('-analyzeduration') + 1]).toBe('1000000')

    const qhdArgs = buildFfmpegArgs({ ...input, adaptive: { ...source, height: 1440 } }, '/buffer', 1)
    const qhdVideo = qhdArgs.slice(0, qhdArgs.indexOf('pipe:0'))
    expect(qhdVideo[qhdVideo.indexOf('-probesize') + 1]).toBe('4194304')
    expect(qhdVideo[qhdVideo.indexOf('-analyzeduration') + 1]).toBe('1000000')
  })
  it('supports only a generated Windows local audio pipe', () => {
    const pipe = '\\\\.\\pipe\\stream-syncer-aabb-1234'
    expect(buildFfmpegArgs(input, '/buffer', 0, pipe)).toContain(pipe)
    expect(() => buildFfmpegArgs(input, '/buffer', 0, 'https://evil.example/audio')).toThrow()
  })
  it.each(['../init_0.mp4', 'https://evil.example/init.mp4', 'init_0.mp4?secret', 'raw_0.m3u8'])('rejects unowned fMP4 init URI %s', init => {
    expect(() => parseHlsSegments(`#EXTM3U\n#EXT-X-MAP:URI="${init}"\n#EXTINF:2,\nsegment_0_000000000.m4s\n`)).toThrow()
  })
  it('requires an initialization section for fragmented MP4', () => {
    expect(() => parseHlsSegments('#EXTM3U\n#EXTINF:2,\nsegment_0_000000000.m4s\n')).toThrow()
  })
  it('forces fMP4 for AV1/VP9 without -tag:v hvc1 while preserving HEVC, E-AC-3, and RTMP output flags', () => {
    for (const codec of ['av1', 'vp9'] as const) {
      const args = buildFfmpegArgs({ url: 'https://manifest.googlevideo.com/v.m3u8', videoCodec: codec }, '/buffer', 1)
      expect(args).toContain('-hls_segment_type')
      expect(args[args.indexOf('-hls_segment_type') + 1]).toBe('fmp4')
      expect(args).not.toContain('hvc1')
    }
    const hevcArgs = buildFfmpegArgs({ url: 'https://live.example.invalid/hevc.m3u8', videoCodec: 'hevc' }, '/buffer', 1)
    expect(hevcArgs[hevcArgs.indexOf('-hls_segment_type') + 1]).toBe('fmp4')
    expect(hevcArgs).toContain('hvc1')

    const eac3Args = buildFfmpegArgs({ url: 'https://live.example.invalid/dolby.m3u8', audioCodec: 'eac3' }, '/buffer', 1)
    expect(eac3Args[eac3Args.indexOf('-hls_segment_type') + 1]).toBe('fmp4')
    expect(eac3Args).not.toContain('hvc1')

    const rtmpArgs = buildFfmpegArgs({
      url: 'rtmp://live.example.com/app/stream',
      rtmp: { url: 'rtmp://live.example.com/app/stream' },
    }, '/buffer', 1)
    expect(rtmpArgs[rtmpArgs.indexOf('-hls_segment_type') + 1]).toBe('fmp4')
    expect(rtmpArgs).not.toContain('aac_adtstoasc')
  })
})

describe('adaptive mux with local generated media', () => {
  const ffmpeg = process.env.STREAM_SYNC_FFMPEG || 'ffmpeg'
  const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || ffmpeg
  const ffprobe = process.env.STREAM_SYNC_FFPROBE || 'ffprobe'
  const available = [fixtureFfmpeg, ffmpeg, ffprobe].every(tool => {
    try { execFileSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 }); return true }
    catch { return false }
  })

  it.skipIf(!available)('remuxes VP9 and AAC from the production transport into readable fMP4 without network access', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-adaptive-local-'))
    let manager: BufferManager | undefined
    const run = (tool: string, args: string[]) => execFileSync(tool, args, { cwd: root, windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] })
    try {
      run(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-t', '4.5', '-an', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '60', 'video.webm'])
      run(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '4.5', '-vn', '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'audio.mp4'])
      const [videoBytes, audioBytes] = await Promise.all([readFile(path.join(root, 'video.webm')), readFile(path.join(root, 'audio.mp4'))])
      const states: BufferState[] = []
      manager = new BufferManager({ userDataDir: root, ffmpegPath: ffmpeg, readySeconds: 2, pollIntervalMs: 20, maxReconnects: 0,
        // Only media acquisition is replaced: ffmpeg, its dual-input transport,
        // playlist publication and capability reads all use the production path.
        pullAdaptive: async (_source, options) => new Promise<void>((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('fixture stopped')), { once: true })
          // Live producers keep their inputs open. Requiring output before EOF
          // catches probing deadlocks that an offline .end() fixture would hide.
          options.video.write(videoBytes)
          options.audio.write(audioBytes)
        }),
      })
      manager.subscribe(state => states.push(state))
      const { url } = await manager.start('official', async () => input)
      await vi.waitFor(() => expect(states.some(state => state.seconds >= 4)).toBe(true), { timeout: 15_000, interval: 25 })
      const playlist = await (await manager.handle(new Request(url))).text()
      const segments = parseHlsSegments(playlist).segments
      expect(segments.length).toBeGreaterThanOrEqual(2)
      expect(segments.every(segment => segment.init && segment.uri.endsWith('.m4s'))).toBe(true)
      const first = segments[0]!
      const base = url.slice(0, url.lastIndexOf('/') + 1)
      const init = await manager.handle(new Request(base + first.init!))
      const fragment = await manager.handle(new Request(base + first.uri))
      expect(init.status).toBe(200)
      expect(fragment.status).toBe(200)
      await writeFile(path.join(root, 'sample.mp4'), Buffer.concat([
        Buffer.from(await init.arrayBuffer()), Buffer.from(await fragment.arrayBuffer()),
      ]))
      const probe = JSON.parse(run(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-of', 'json', 'sample.mp4']).toString()) as {
        streams: { codec_type: string; codec_name: string }[]
      }
      expect(probe.streams).toEqual(expect.arrayContaining([
        expect.objectContaining({ codec_type: 'video', codec_name: 'vp9' }),
        expect.objectContaining({ codec_type: 'audio', codec_name: 'aac' }),
      ]))
    } finally {
      await manager?.dispose()
      if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('syncer-adaptive-local-')) throw new Error('Invalid fixture cleanup path')
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)
})
