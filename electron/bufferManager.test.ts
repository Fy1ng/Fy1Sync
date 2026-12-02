import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferManager, buildFfmpegArgs, cleanProxyEnvironment, killProcessTree, parseHlsSegments, type BufferClock, type BufferState, type BufferManagerOptions } from './bufferManager'
import { ToolError } from './toolLocator'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'

class FakeChild extends EventEmitter {
  pid = 12345
  stderr = new PassThrough()
  stdout = new PassThrough()
  kill = vi.fn(() => { this.emit('close', null, 'SIGKILL'); return true })
}
class FakeClock implements BufferClock {
  time = 0
  serial = 0
  timers = new Map<number, { at: number; callback: () => void }>()
  now = () => this.time
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.serial; this.timers.set(id, { at: this.time + delay, callback }); return id }
  clearTimeout = (handle: unknown) => { this.timers.delete(handle as number) }
  async advance(ms: number) {
    const target = this.time + ms
    for (;;) {
      const next = [...this.timers].sort((a, b) => a[1].at - b[1].at).find(([, timer]) => timer.at <= target)
      if (!next) break
      this.time = next[1].at
      this.timers.delete(next[0])
      next[1].callback()
      await drain()
    }
    this.time = target
    await drain()
  }
}
async function drain() { for (let n = 0; n < 30; n++) await new Promise<void>(resolve => setImmediate(resolve)) }
async function until(predicate: () => boolean) {
  for (let n = 0; n < 200; n++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('condition did not settle')
}
const fixtures: { root: string; manager: BufferManager }[] = []
async function fixture(options: Partial<BufferManagerOptions> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-buffer-'))
  const clock = new FakeClock()
  const children: FakeChild[] = [], commands: { file: string; args: string[]; options: unknown }[] = [], states: BufferState[] = []
  const spawn = vi.fn((file: string, args: string[], options: unknown) => {
    const child = new FakeChild()
    children.push(child); commands.push({ file, args, options }); return child
  })
  const killTree = vi.fn(async child => { child.kill('SIGKILL') })
  const manager = new BufferManager({ userDataDir: root, ffmpegPath: 'fake-ffmpeg', spawn, killTree, clock, pollIntervalMs: 100, stallTimeoutMs: 10_000, backoffMs: [1000, 2000], maxReconnects: 2, deleteGraceMs: 0, ...options })
  manager.subscribe(state => states.push(state))
  const f = { root, manager, clock, spawn, killTree, children, commands, states, current: () => states.filter(state => state.role === 'official').at(-1)! }
  fixtures.push(f)
  return f
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) { await f.manager.dispose(); await rm(f.root, { recursive: true, force: true }) }
})
async function writeManifest(f: Awaited<ReturnType<typeof fixture>>, commandIndex: number, durations: number[], sequence = 0) {
  const command = f.commands[commandIndex]!, manifest = command.args.at(-1)!, directory = path.dirname(manifest)
  const run = /raw_(\d+)\.m3u8$/.exec(manifest)![1]
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:60', `#EXT-X-MEDIA-SEQUENCE:${sequence}`]
  for (let index = 0; index < durations.length; index++) {
    const filename = `segment_${run}_${String(sequence + index).padStart(9, '0')}.ts`
    await writeFile(path.join(directory, filename), `segment ${index}`)
    lines.push(`#EXTINF:${durations[index]},`, filename)
  }
  await writeFile(manifest, lines.join('\n') + '\n')
  f.children[commandIndex]!.stdout.write('frame=120\nout_time_us=4000000\nprogress=continue\n')
  return directory
}
async function start(f: Awaited<ReturnType<typeof fixture>>, resolve = vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8?private-token=hidden' }))) {
  const result = await f.manager.start('official', resolve)
  await until(() => f.children.length > 0 || f.current().state === 'failed')
  return { ...result, resolve }
}

describe('BufferManager', () => {
  it('stops at an authorization failure before the first HEVC segment', async () => {
    const f = await fixture()
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.flv', videoCodec: 'hevc' as const })))
    f.children[0]!.stderr.write('HTTP error 403 Forbidden')
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({ failure: { status: 403 }, retriesRemaining: 0 })
    await f.clock.advance(3000)
    expect(f.children).toHaveLength(1)
  })
  it('rotates pre-segment CDNs up to preSegmentAuthLimit before failing fast on 401/403, and still reconnects after segments exist', async () => {
    const f = await fixture({ maxReconnects: 5, backoffMs: [100, 200] })
    let line = 0
    await start(f, vi.fn(async () => ({
      url: `https://cdn-${line++}.example/live.flv`,
      preSegmentAuthLimit: 2,
    })))
    // First CDN returns 403 -> rotates to backup CDN instead of failing immediately.
    f.children[0]!.stderr.write('HTTP error 403 Forbidden')
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(100)
    await until(() => f.children.length === 2)
    expect(f.commands[1]!.args).toContain('https://cdn-1.example/live.flv')
    // Second CDN also returns 403 -> preSegmentAuthLimit (2) exhausted -> fails fast.
    f.children[1]!.stderr.write('HTTP error 401 Unauthorized')
    f.children[1]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({ failure: { status: 401, source: 'media' }, retriesRemaining: 0 })
    await f.clock.advance(3000)
    expect(f.children).toHaveLength(2)

    // Mid-stream 403 after segments already exist keeps normal reconnect behavior.
    const mid = await fixture({ maxReconnects: 3, backoffMs: [100] })
    await start(mid, vi.fn(async () => ({ url: 'https://cdn.example/live.flv', preSegmentAuthLimit: 1 })))
    await writeManifest(mid, 0, [2, 2])
    await mid.clock.advance(100)
    await until(() => mid.current().state === 'ready')
    mid.children[0]!.stderr.write('HTTP error 403 Forbidden')
    mid.children[0]!.emit('close', 1)
    await until(() => mid.current().state === 'reconnecting')
    await mid.clock.advance(100)
    await until(() => mid.children.length === 2)
  })
  it('stages candidate buffers in isolation and atomically swaps on commit or preserves active buffer on discard', async () => {
    const f = await fixture()
    const first = await start(f, vi.fn(async () => ({ url: 'https://cdn.example/active.flv' })))
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    const activeDir = path.dirname(f.commands[0]!.args.at(-1)!)
    expect((await f.manager.handle(new Request(first.url))).status).toBe(200)

    // Stage candidate 1 and discard it -> active buffer and route stay 100% intact.
    const stagedStates: BufferState[] = []
    const cand1 = await f.manager.stage('official', vi.fn(async () => ({ url: 'https://cdn.example/cand1.flv' })), state => stagedStates.push(state))
    await until(() => f.children.length === 2)
    const cand1Dir = path.dirname(f.commands[1]!.args.at(-1)!)
    expect(cand1Dir).not.toBe(activeDir)
    await cand1.discard()
    expect(f.children[1]!.kill).toHaveBeenCalled()
    await expect(readdir(cand1Dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await f.manager.handle(new Request(first.url))).status).toBe(200)

    // Stage candidate 2, wait for segments, and commit -> swaps route and cleans up old buffer.
    const cand2 = await f.manager.stage('official', vi.fn(async () => ({ url: 'https://cdn.example/cand2.flv' })), state => stagedStates.push(state))
    await until(() => f.children.length === 3)
    await writeManifest(f, 2, [2, 2])
    await f.clock.advance(100)
    await until(() => stagedStates.some(s => s.state === 'ready'))
    const committed = await cand2.commit()
    expect(committed.url).not.toBe(first.url)
    expect((await f.manager.handle(new Request(committed.url))).status).toBe(200)
    expect((await f.manager.handle(new Request(first.url))).status).toBe(404)
    await until(() => vi.mocked(f.children[0]!.kill).mock.calls.length > 0)
    await vi.waitFor(async () => {
      await expect(readdir(activeDir)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })
  it('commits atomically and keeps the new buffer alive even when deleting the old buffer directory throws EBUSY', async () => {
    let blockedDir: string | undefined
    const ebusyAttempts: string[] = []
    const f = await fixture({
      removeDir: async (target) => {
        if (blockedDir && path.resolve(target) === path.resolve(blockedDir)) {
          ebusyAttempts.push(target)
          throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })
        }
        await rm(target, { recursive: true, force: true })
      },
    })
    const first = await start(f, vi.fn(async () => ({ url: 'https://cdn.example/active.flv' })))
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    blockedDir = path.dirname(f.commands[0]!.args.at(-1)!)

    const stagedStates: BufferState[] = []
    const candidate = await f.manager.stage('official', vi.fn(async () => ({ url: 'https://cdn.example/next.flv' })), state => stagedStates.push(state))
    await until(() => f.children.length === 2)
    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    await until(() => stagedStates.some(s => s.state === 'ready'))

    const committed = await candidate.commit()
    expect(committed.url).not.toBe(first.url)
    expect((await f.manager.handle(new Request(committed.url))).status).toBe(200)
    expect((await f.manager.handle(new Request(first.url))).status).toBe(404)
    expect(f.manager.stateOf('official')).toMatchObject({ state: 'ready', url: committed.url })
    await until(() => ebusyAttempts.length > 0)
    // Calling discard() after a successful commit must remain a safe no-op.
    await candidate.discard()
    expect((await f.manager.handle(new Request(committed.url))).status).toBe(200)
    // Release lock before teardown.
    blockedDir = undefined
  })
  it('rotates playback generation in an isolated directory without ever exposing the new container manifest on the old URL', async () => {
    const f = await fixture({ backoffMs: [100] })
    let run = 0
    const rotated: Array<{ url: string; generation: string }> = []
    const published: Array<{ url: string; generation: string; containerRotated: boolean }> = []
    const first = await start(f, vi.fn(async () => ({
      url: run === 0 ? 'https://cdn.example/hevc.m3u8' : 'https://cdn.example/avc.flv',
      ...(run++ === 0 ? { videoCodec: 'hevc' as const, inputContainer: 'fmp4' as const } : { inputContainer: 'flv' as const }),
      onUrlRotated: (url: string, generation: string) => rotated.push({ url, generation }),
      onRunPublished: (info: { url: string; generation: string; containerRotated: boolean }) => published.push(info),
    })))
    // Run 0: publish fMP4 segments with EXT-X-MAP.
    const oldDir = path.dirname(f.commands[0]!.args.at(-1)!)
    await writeFile(path.join(oldDir, 'init_0.mp4'), 'init-bytes')
    await writeFile(path.join(oldDir, 'segment_0_000000000.m4s'), 'm4s-0')
    await writeFile(path.join(oldDir, 'segment_0_000000001.m4s'), 'm4s-1')
    await writeFile(path.join(oldDir, 'raw_0.m3u8'), [
      '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-MAP:URI="init_0.mp4"',
      '#EXTINF:2,', 'segment_0_000000000.m4s',
      '#EXTINF:2,', 'segment_0_000000001.m4s',
    ].join('\n') + '\n')
    f.children[0]!.stdout.write('frame=60\nout_time_us=4000000\n')
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(await readFile(path.join(oldDir, 'index.m3u8'), 'utf8')).toContain('#EXT-X-MAP:URI="init_0.mp4"')

    // Reconnect switches to TS container in a brand-new isolated generation directory.
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(100)
    await until(() => f.children.length === 2)
    const newDir = path.dirname(f.commands[1]!.args.at(-1)!)
    expect(newDir).not.toBe(oldDir)

    // Before run 1 seals its first TS segment, the old URL still serves the untouched fMP4 manifest.
    const preRotation = await f.manager.handle(new Request(first.url))
    expect(preRotation.status).toBe(200)
    const preText = await preRotation.text()
    expect(preText).toContain('#EXT-X-MAP:URI="init_0.mp4"')
    expect(preText).not.toContain('.ts')

    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    await until(() => rotated.length === 1)

    const playlist = await readFile(path.join(newDir, 'index.m3u8'), 'utf8')
    expect(playlist).toContain('#EXT-X-VERSION:3')
    expect(playlist).toContain('segment_1_000000000.ts')
    expect(playlist).not.toContain('EXT-X-MAP')
    expect(playlist).not.toContain('.m4s')
    expect(rotated[0]!.url).not.toBe(first.url)
    expect(published.at(-1)).toMatchObject({ url: rotated[0]!.url, containerRotated: true })
    expect((await f.manager.handle(new Request(first.url))).status).toBe(404)
    const postRotation = await f.manager.handle(new Request(rotated[0]!.url))
    expect(postRotation.status).toBe(200)
    expect(await postRotation.text()).toContain('segment_1_000000000.ts')
  })
  it('selects fMP4 output without aac_adtstoasc for AVC + E-AC-3 inputs so hls.js never receives EC-3 in MPEG-TS', () => {
    const args = buildFfmpegArgs({ url: 'https://cdn.example/dolby-avc.m3u8', audioCodec: 'eac3', inputContainer: 'fmp4' }, '/tmp/buf', 0)
    expect(args).toContain('-hls_segment_type')
    expect(args).toContain('fmp4')
    expect(args).not.toContain('hvc1')
    expect(args).not.toContain('aac_adtstoasc')
  })
  it('fails fast before first segment on incompatible codec/bitstream-filter errors', async () => {
    const f = await fixture()
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/dolby.flv', videoCodec: 'hevc' as const, inputContainer: 'flv' as const })))
    f.children[0]!.stderr.write('[hls @ 0x1] sample rate not set\nCould not write header (incorrect codec parameters ?): Invalid argument\n')
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({ failure: { code: 'media-codec-unsupported' }, retriesRemaining: 0 })
    await f.clock.advance(3000)
    expect(f.children).toHaveLength(1)
  })
  it('keeps unlimited playback waiting and retrying until stopped, beyond the old timeout and retry budget', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8', network })))
    expect(f.commands[0]!.args[f.commands[0]!.args.indexOf('-rw_timeout') + 1]).toBe('0')
    expect(f.commands[0]!.args[f.commands[0]!.args.indexOf('-tls_verify') + 1]).toBe('0')
    await f.clock.advance(15000)
    expect(f.children).toHaveLength(1)
    expect(f.current().state).not.toBe('failed')
    for (let index = 0; index < 4; index++) {
      f.children[index]!.emit('close', 1)
      await until(() => f.current().state === 'reconnecting')
      await f.clock.advance(2000)
      await until(() => f.children.length === index + 2)
    }
    expect(f.states.some(state => state.state === 'failed')).toBe(false)
    expect(f.current().retriesRemaining).toBeUndefined()
    await f.manager.stop('official')
    expect(f.current().state).toBe('stopped')
    const privateArgs = buildFfmpegArgs({ url: 'https://cdn.example/live.flv', network, headers: { Cookie: 'synthetic=1' } }, '/fixture', 0)
    expect(privateArgs[privateArgs.indexOf('-tls_verify') + 1]).toBe('1')
  })

  it('recovers from a mid-stream stall under DEFAULT_MEDIA_NETWORK once video has started', async () => {
    const f = await fixture({ stallTimeoutMs: 10_000 })
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8', network })))
    await writeManifest(f, 0, [2, 2])
    f.children[0]!.stdout.write('frame=120\nout_time_us=4000000\n')
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    // Stop at the stall deadline before the reconnect timer can fire.
    await f.clock.advance(10_000)
    await until(() => f.current().state === 'reconnecting')
    expect(f.states.some(state => state.state === 'stalled')).toBe(true)
    await f.clock.advance(1000)
    await until(() => f.children.length === 2)
  })

  it('honors a user-selected finite playback retry budget', async () => {
    const f = await fixture()
    const network = { route: async () => ({ kind: 'direct' as const }), media: { ...DEFAULT_MEDIA_NETWORK, reconnectAttempts: 1 } }
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8', network })))
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(1000)
    await until(() => f.children.length === 2)
    f.children[1]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current().retriesRemaining).toBe(0)
  })
  it('publishes complete video on EOF before the first poll without skipping readiness', async () => {
    const f = await fixture()
    await start(f)
    await writeManifest(f, 0, [2, 2, 2])
    expect(f.states.some(state => state.state === 'ready')).toBe(false)
    f.children[0]!.emit('close', 0)
    await until(() => f.states.some(state => state.state === 'reconnecting'))
    const ready = f.states.findIndex(state => state.state === 'ready')
    const reconnecting = f.states.findIndex(state => state.state === 'reconnecting')
    expect(ready).toBeGreaterThanOrEqual(0)
    expect(ready).toBeLessThan(reconnecting)
    expect(f.states[ready]).toMatchObject({ seconds: 6, hasVideo: true, completeSegments: 3 })
  })
  it('runs one shell-free copy mux child per role and never publishes inputs or stderr', async () => {
    const f = await fixture(), { url } = await start(f)
    await f.manager.start('commentary', async () => ({ url: 'https://cdn.example/commentary.flv', headers: { Referer: 'https://www.douyu.com/' } }))
    await until(() => f.children.length === 2)
    expect(url).toMatch(/^app:\/\/app\/buffer\/[\w-]+\/official\/[\w-]+\/index.m3u8$/)
    expect(f.commands[0]!.options).toMatchObject({ shell: false, windowsHide: true })
    expect(f.commands[0]!.args).toContain('copy')
    expect(f.commands[1]!.args).toContain('Referer: https://www.douyu.com/\r\n')
    f.children[0]!.stderr.write('Cookie: private-cookie-value https://signed.example/?token=hidden')
    expect(JSON.stringify(f.states)).not.toMatch(/private-token|private-cookie|cdn\.example|syncer-buffer|signed\.example/)
    expect(f.current()).toMatchObject({ state: 'buffering', seconds: 0 })
  })
  it('moves from buffering to ready using actual durations', async () => {
    const f = await fixture(), { url } = await start(f)
    await writeManifest(f, 0, [1.5])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 1.5)
    expect(f.current().state).toBe('buffering')
    await writeManifest(f, 0, [1.5, 3])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(f.current().seconds).toBe(4.5)
    expect(await (await f.manager.handle(new Request(url))).text()).toContain('#EXTINF:3.000000,')
  })
  it('tracks stitched commercial break segment ranges and drops them once evicted', async () => {
    let ad = true
    const f = await fixture({ retainSeconds: 6 })
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/twitch.m3u8', readCommercialBreak: () => ad })))
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(f.current().commercialBreak).toEqual({ live: true, ranges: [[0, 4]] })

    ad = false
    await writeManifest(f, 0, [2, 2, 2, 2])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 6)
    // First 2 s ad segment shifted out under retainSeconds=6; remaining window has 2 s ad + 4 s live.
    expect(f.current().commercialBreak).toEqual({ live: false, ranges: [[0, 2]] })

    await writeManifest(f, 0, [2, 2, 2, 2, 2])
    await f.clock.advance(100)
    await until(() => f.current().completeSegments === 3 && f.current().commercialBreak === undefined)
    expect(f.current()).not.toHaveProperty('commercialBreak')
  })
  it('requires video packet progress even when sealed audio-only segments exist', async () => {
    const f = await fixture()
    await start(f)
    const command = f.commands[0]!, manifest = command.args.at(-1)!, directory = path.dirname(manifest)
    await writeFile(path.join(directory, 'segment_0_000000000.ts'), 'audio-only')
    await writeFile(manifest, '#EXTM3U\n#EXTINF:4,\nsegment_0_000000000.ts\n')
    await f.clock.advance(100)
    await until(() => f.current().seconds === 4)
    expect(f.current()).toMatchObject({ state: 'buffering', hasVideo: false, completeSegments: 1 })
    f.children[0]!.stdout.write('frame=1\n')
    expect(f.current()).toMatchObject({ state: 'ready', hasVideo: true })
  })
  it('lets video progress reach a long GOP boundary beyond the old 25 second stall limit', async () => {
    const f = await fixture({ stallTimeoutMs: 25_000, firstSegmentTimeoutMs: 120_000 })
    await start(f)
    for (let second = 1; second <= 30; second++) {
      f.children[0]!.stdout.write(`frame=${second * 10}\nout_time_us=${second * 1000000}\n`)
      await f.clock.advance(1000)
    }
    expect(f.killTree).not.toHaveBeenCalled()
    expect(f.children).toHaveLength(1)
    await writeManifest(f, 0, [30])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(f.current()).toMatchObject({ completeSegments: 1, hasVideo: true })
    for (let second = 31; second <= 60; second++) {
      f.children[0]!.stdout.write(`frame=${second * 10}\nout_time_us=${second * 1000000}\n`)
      await f.clock.advance(1000)
    }
    expect(f.killTree).not.toHaveBeenCalled()
  })
  it('bounds the first sealing deadline even while packet counters keep advancing', async () => {
    const f = await fixture({ stallTimeoutMs: 25_000, firstSegmentTimeoutMs: 30_000, maxReconnects: 0 })
    await start(f)
    for (let second = 1; second <= 30; second++) {
      f.children[0]!.stdout.write(`frame=${second * 10}\n`)
      await f.clock.advance(1000)
    }
    await until(() => f.current().state === 'failed')
    expect(f.current()).toMatchObject({ failure: { stage: 'playback-not-ready' }, retriesRemaining: 0 })
  })
  it('prefers the gateway network failure over FFmpeg generic HTTP 502', async () => {
    const f = await fixture({ maxReconnects: 0 })
    const networkFailure = { stage: 'connect' as const, code: 'tls-certificate', message: '服务器证书校验失败.' }
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8', readFailure: () => networkFailure })))
    f.children[0]!.stderr.write('Server returned 502 Bad Gateway')
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current().failure).toEqual(networkFailure)
  })
  it.each([
    ['Server returned 403 Forbidden', 'http', 'http-403'],
    ['Connection refused', 'connect', 'connection-refused'],
    ['certificate verify failed', 'connect', 'tls-certificate'],
    ['proxy connection rejected with 407', 'proxy', 'proxy-rejected'],
  ])('classifies %s without retaining signed URLs or cookies', async (text, stage, code) => {
    const f = await fixture({ maxReconnects: 0 })
    await start(f)
    f.children[0]!.stderr.write(`${text} https://private.invalid/?sig=PRIVATE Cookie=PRIVATE`)
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    expect(f.current().failure).toMatchObject({ stage, code })
    expect(JSON.stringify(f.states)).not.toContain('PRIVATE')
    expect(f.current().failure?.detail).toBeDefined()
  })
  it('passes an explicit proxy and removes inherited proxy environment variables on spawn', async () => {
    const f = await fixture()
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.m3u8', proxyUrl: 'http://127.0.0.1:3128' })))
    const command = f.commands[0]!
    expect(command.args[command.args.indexOf('-http_proxy') + 1]).toBe('http://127.0.0.1:3128')
    const environment = (command.options as { env: NodeJS.ProcessEnv }).env
    expect(Object.keys(environment).filter(name => /^(http|https|all|no)_proxy$/i.test(name))).toEqual([])
    expect(cleanProxyEnvironment({ http_proxy: 'private', HTTPS_PROXY: 'private', All_Proxy: 'private', no_proxy: '*', PATH: 'keep' })).toEqual({ PATH: 'keep' })
  })
  it('keeps a partial retained buffer below the ready threshold while its producer restarts', async () => {
    const f = await fixture(), { url } = await start(f)
    await writeManifest(f, 0, [0.033333])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 0.033333)
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(1000)
    await until(() => f.children.length === 2)
    expect(f.current()).toMatchObject({ state: 'buffering', seconds: 0.033333 })
    expect(f.states.some(state => state.state === 'ready' && state.seconds < 4)).toBe(false)
    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(f.current().seconds).toBeCloseTo(4.033333)
    expect((await f.manager.handle(new Request(url))).status).toBe(200)
  })
  it('retains at least 180 seconds by EXTINF sum even with long irregular segments', async () => {
    const f = await fixture(), { url } = await start(f)
    const directory = await writeManifest(f, 0, [5, 45, 60, 61, 59, 20])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 200)
    const response = await f.manager.handle(new Request(url)), body = await response.text()
    expect(parseHlsSegments(body).segments.map(segment => segment.duration)).toEqual([60, 61, 59, 20])
    expect(body).toContain('#EXT-X-MEDIA-SEQUENCE:2')
    await until(() => f.current().state === 'ready')
    expect((await readdir(directory)).filter(name => name.endsWith('.ts'))).toHaveLength(4)
  })
  it('bounds the published playlist when ffmpeg uses more than 90 short segments', async () => {
    const f = await fixture(), { url } = await start(f)
    await writeManifest(f, 0, Array(200).fill(1))
    await f.clock.advance(100)
    await until(() => f.current().seconds === 180)
    const body = await (await f.manager.handle(new Request(url))).text()
    expect(parseHlsSegments(body).segments).toHaveLength(180)
    expect(body).toContain('#EXT-X-MEDIA-SEQUENCE:20')
  })
  it.skipIf(process.platform !== 'win32')('keeps a rolling live buffer running when a playlist reader briefly blocks atomic replacement', async () => {
    const f = await fixture(), { url, resolve } = await start(f)
    const directory = await writeManifest(f, 0, Array(90).fill(2))
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    const index = path.join(directory, 'index.m3u8')
    const previous = await readFile(index, 'utf8')
    const reader = await open(index, 'r')
    try {
      await writeManifest(f, 0, Array(91).fill(2))
      await f.clock.advance(100)
      // Windows cannot replace this open target, as during a BufferRoute response read.
      await new Promise(resolve => setTimeout(resolve, 35))
      expect(await readFile(index, 'utf8')).toBe(previous)
    } finally { await reader.close() }
    await vi.waitFor(async () => {
      const body = await (await f.manager.handle(new Request(url))).text()
      expect(body).toContain('#EXT-X-MEDIA-SEQUENCE:1')
      expect(body).toContain('segment_0_000000090.ts')
    }, { timeout: 1000, interval: 10 })
    expect(f.current()).toMatchObject({ state: 'ready', seconds: 180, completeSegments: 90 })
    expect(f.states.some(state => state.state === 'failed')).toBe(false)
    expect(f.killTree).not.toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledTimes(1)
  })
  it.skipIf(process.platform !== 'win32')('bounds replacement retries and keeps the last complete playlist when a reader never releases it', async () => {
    const f = await fixture()
    await start(f)
    const directory = await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    const index = path.join(directory, 'index.m3u8')
    const previous = await readFile(index, 'utf8')
    const reader = await open(index, 'r')
    try {
      await writeManifest(f, 0, [2, 2, 2])
      await f.clock.advance(100)
      await until(() => f.current().state === 'failed')
      expect(f.current()).toMatchObject({ reason: 'buffer-write-failed', retriesRemaining: 0 })
      expect(await readFile(index, 'utf8')).toBe(previous)
      expect(f.killTree).toHaveBeenCalledTimes(1)
    } finally { await reader.close() }
  })
  it.skipIf(process.platform !== 'win32')('does not publish or restart a session stopped during a blocked playlist replacement', async () => {
    const f = await fixture(), { url, resolve } = await start(f)
    const directory = await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    const reader = await open(path.join(directory, 'index.m3u8'), 'r')
    try {
      await writeManifest(f, 0, [2, 2, 2])
      await f.clock.advance(100)
      const stopped = f.manager.stop('official')
      await reader.close()
      await stopped
    } finally { await reader.close() }
    await f.clock.advance(10_000)
    expect(f.current().state).toBe('stopped')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect((await f.manager.handle(new Request(url))).status).toBe(404)
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('re-resolves after EOF, preserves the local URL and marks discontinuity', async () => {
    const f = await fixture(), { url, resolve } = await start(f)
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 4)
    f.children[0]!.emit('close', 0)
    await until(() => f.current().state === 'reconnecting')
    expect(f.current()).toMatchObject({ attempt: 1, retryInMs: 1000 })
    await f.clock.advance(999)
    expect(resolve).toHaveBeenCalledTimes(1)
    await f.clock.advance(1)
    await until(() => f.children.length === 2)
    expect(resolve).toHaveBeenCalledTimes(2)
    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().seconds === 8)
    const body = await (await f.manager.handle(new Request(url))).text()
    expect(body.match(/#EXT-X-DISCONTINUITY\n/g)).toHaveLength(1)
    expect(body).toContain('segment_1_000000000.ts')
  })
  it('opens each Huya FLV signature once and obtains a new line and signature after EOF or a stall', async () => {
    const f = await fixture({ stallTimeoutMs: 200 })
    let sequence = 0
    const resolve = vi.fn(async () => ({
      url: `https://line-${++sequence}.example/live.flv?wsSecret=PRIVATE_${sequence}&codec=264&ratio=0`,
      headers: { Referer: 'https://www.huya.com/' },
    }))
    const { url } = await start(f, resolve)
    f.children[0]!.emit('close', 0)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(1000)
    await until(() => f.children.length === 2)
    await f.clock.advance(200)
    await until(() => f.current().state === 'reconnecting')
    expect(f.killTree).toHaveBeenCalledWith(f.children[1])
    await f.clock.advance(2000)
    await until(() => f.children.length === 3)
    expect(resolve).toHaveBeenCalledTimes(3)
    const inputs = f.commands.map(command => command.args[command.args.indexOf('-i') + 1])
    expect(inputs).toEqual([1, 2, 3].map(index => `https://line-${index}.example/live.flv?wsSecret=PRIVATE_${index}&codec=264&ratio=0`))
    for (const command of f.commands) {
      expect(command.args.filter(arg => arg === '-i')).toHaveLength(1)
      expect(command.args.some(arg => arg.startsWith('-reconnect'))).toBe(false)
      expect(command.args).toContain('Referer: https://www.huya.com/\r\n')
      expect(command.args).toContain('copy')
    }
    expect((await f.manager.handle(new Request(url))).status).toBe(200)
    expect(JSON.stringify(f.states)).not.toMatch(/PRIVATE|line-[123]\.example/)
  })
  it('stops retrying after the bounded consecutive failure budget', async () => {
    const f = await fixture(), { resolve } = await start(f)
    f.children[0]!.emit('close', 1)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(1000)
    await until(() => f.children.length === 2)
    f.children[1]!.emit('close', 1)
    await until(() => f.current().attempt === 2)
    expect(f.current().retryInMs).toBe(2000)
    await f.clock.advance(2000)
    await until(() => f.children.length === 3)
    f.children[2]!.emit('close', 1)
    await until(() => f.current().state === 'failed')
    await f.clock.advance(10_000)
    expect(resolve).toHaveBeenCalledTimes(3)
    expect(f.current().reason).toBe('upstream-ended')
  })
  it('kills a stalled child before scheduling a fresh resolver attempt', async () => {
    const f = await fixture({ stallTimeoutMs: 200 }), { resolve } = await start(f)
    await f.clock.advance(200)
    await until(() => f.current().state === 'reconnecting')
    expect(f.states.some(state => state.state === 'stalled')).toBe(true)
    expect(f.killTree).toHaveBeenCalledWith(f.children[0])
    await f.clock.advance(1000)
    await until(() => resolve.mock.calls.length === 2)
  })
  it('stops a role without touching the other role, cancels retries and deletes its directory', async () => {
    const f = await fixture(), { url } = await start(f)
    await f.manager.start('commentary', async () => ({ url: 'https://cdn.example/commentary.flv' }))
    await until(() => f.children.length === 2)
    const directory = path.dirname(f.commands[0]!.args.at(-1)!)
    await f.manager.stop('official')
    expect(f.current().state).toBe('stopped')
    expect((await f.manager.handle(new Request(url))).status).toBe(404)
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.children[1]!.kill).not.toHaveBeenCalled()
    await f.clock.advance(1000)
    expect(f.children).toHaveLength(2)
  })
  it('restarts with a distinct capability so stale renderer requests cannot read new content', async () => {
    const f = await fixture(), first = await start(f)
    const second = await f.manager.start('official', async () => ({ url: 'https://cdn.example/new.flv' }))
    await until(() => f.children.length === 2)
    expect(second.url).not.toBe(first.url)
    expect((await f.manager.handle(new Request(first.url))).status).toBe(404)
    expect(f.killTree).toHaveBeenCalledTimes(1)
  })
  it('can stop while source resolution is pending without launching an orphan child', async () => {
    const f = await fixture()
    let complete!: (value: { url: string }) => void
    const resolving = new Promise<{ url: string }>(resolve => { complete = resolve })
    await f.manager.start('official', () => resolving)
    await f.manager.stop('official')
    complete({ url: 'https://cdn.example/late.flv' })
    await drain()
    expect(f.children).toHaveLength(0)
    expect(f.current().state).toBe('stopped')
  })
  it('reports missing tools without leaking the exception or retrying', async () => {
    const f = await fixture({ ffmpegPath: async () => { throw new ToolError('tool-missing', 'ffmpeg') } })
    await f.manager.start('official', async () => ({ url: 'https://cdn.example/live.flv' }))
    await until(() => f.current().state === 'failed')
    expect(f.current().reason).toBe('tool-missing')
    expect(f.children).toHaveLength(0)
    expect(f.clock.timers.size).toBe(0)
  })
  it('retries resolver failures without forwarding private errors', async () => {
    const f = await fixture({ maxReconnects: 0 })
    await f.manager.start('official', async () => { throw new Error('Cookie: secret-source-error') })
    await until(() => f.current().state === 'failed')
    expect(f.current().reason).toBe('source-resolve-failed')
    expect(JSON.stringify(f.states)).not.toContain('secret-source-error')
  })
  it('disposes idempotently and removes the entire session', async () => {
    const f = await fixture()
    await start(f)
    const session = path.dirname(path.dirname(f.commands[0]!.args.at(-1)!))
    await f.manager.dispose()
    await f.manager.dispose()
    await expect(readdir(session)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.clock.timers.size).toBe(0)
    await expect(f.manager.start('official', async () => ({ url: 'https://example.com' }))).rejects.toThrow('已关闭')
  })

  it('waits for in-flight staged discard() and cross-container mkdir before dispose() resolves', async () => {
    let releaseKill!: () => void
    const killGate = new Promise<void>(resolve => { releaseKill = resolve })
    let blockedDiscardKill = false
    let releaseReconnectMkdir!: () => void
    const reconnectMkdirGate = new Promise<void>(resolve => { releaseReconnectMkdir = resolve })
    let mkdirCalls = 0
    let enteredReconnectMkdir = false

    const f = await fixture({
      maxReconnects: 3,
      backoffMs: [100],
      killTree: vi.fn(async child => {
        if (!blockedDiscardKill) {
          blockedDiscardKill = true
          await killGate
        }
        child.kill('SIGKILL')
      }),
      makeDir: async dir => {
        mkdirCalls += 1
        // 1: active start dir, 2: staged candidate dir, 3: cross-container reconnect dir on active
        if (mkdirCalls === 3) {
          enteredReconnectMkdir = true
          await reconnectMkdirGate
        }
        await mkdir(dir, { recursive: true })
      },
    })

    let activeAttempt = 0
    await start(f, vi.fn(async () => ({
      url: activeAttempt++ === 0 ? 'https://cdn.example/ts.flv' : 'https://cdn.example/fmp4.flv',
      videoCodec: activeAttempt > 1 ? 'hevc' as const : undefined,
    })))
    const staged = await f.manager.stage('official', vi.fn(async () => ({ url: 'https://cdn.example/candidate.flv' })))
    await until(() => f.children.length === 2)

    // Trigger both an in-flight discard() (blocked on killTree) and a cross-container reconnect mkdir.
    const discarding = staged.discard()
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    f.children[0]!.emit('close', 0)
    await until(() => f.current().state === 'reconnecting')
    await f.clock.advance(100)
    await until(() => enteredReconnectMkdir)

    let disposed = false
    const disposing = f.manager.dispose().then(() => { disposed = true })
    await drain()
    expect(disposed).toBe(false)

    // Releasing only killGate is not enough while cross-container mkdir is still pending.
    releaseKill()
    await discarding
    await drain()
    expect(disposed).toBe(false)

    releaseReconnectMkdir()
    await disposing
    expect(disposed).toBe(true)
    const sessionRoot = path.dirname(path.dirname(path.dirname(f.commands[0]!.args.at(-1)!)))
    await expect(readdir(sessionRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains and later sweeps retired directories that stay EBUSY past the short retry window', async () => {
    let lockedDir: string | null = null
    let lockEnabled = true
    const removeCalls = new Map<string, number>()
    const f = await fixture({
      removeDir: async target => {
        const normalized = path.resolve(target)
        removeCalls.set(normalized, (removeCalls.get(normalized) ?? 0) + 1)
        if (lockEnabled && lockedDir && normalized === path.resolve(lockedDir)) {
          const err = new Error('resource busy') as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        await rm(target, { recursive: true, force: true })
      },
    })

    const first = await start(f, vi.fn(async () => ({ url: 'https://cdn.example/old.flv' })))
    await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    lockedDir = path.resolve(path.dirname(f.commands[0]!.args.at(-1)!))

    const staged = await f.manager.stage('official', vi.fn(async () => ({ url: 'https://cdn.example/new.flv' })))
    await until(() => f.children.length === 2)
    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    const committed = staged.commit()
    expect(committed.url).not.toBe(first.url)

    // Let the initial 5-attempt short retry loop exhaust while EBUSY persists (~200ms wall time).
    await vi.waitFor(() => expect(removeCalls.get(lockedDir!) ?? 0).toBeGreaterThanOrEqual(5), { timeout: 2000 })
    // Directory still exists while locked.
    expect(await readdir(lockedDir)).toBeDefined()

    // Unlock and advance the fake clock past the periodic cleanup sweep (500ms) -> directory must be deleted!
    lockEnabled = false
    await f.clock.advance(500)
    await vi.waitFor(async () => {
      await expect(readdir(lockedDir!)).rejects.toMatchObject({ code: 'ENOENT' })
    }, { timeout: 2000 })
  })

  it('still deletes the session directory during cleanup even if killTree rejects', async () => {
    const f = await fixture({ killTree: vi.fn(async () => { throw new Error('taskkill failed') }) })
    await start(f)
    const directory = path.dirname(f.commands[0]!.args.at(-1)!)
    await f.manager.stop('official')
    expect(f.current().state).toBe('stopped')
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('treats an already-exited child as terminated in killProcessTree instead of rejecting on taskkill 128', async () => {
    // Case A: child exited naturally while buffered stdout keeps 'close' pending (Windows taskkill 128 race).
    const child = nodeSpawn(process.execPath, ['-e', 'process.stdout.write("done"); process.exit(0)'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout?.pause()
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
    const killing = killProcessTree(child)
    setTimeout(() => { child.stdout?.resume(); child.stderr?.resume() }, 30)
    await expect(killing).resolves.toBeUndefined()

    // Case B: child has already both exited and closed before killProcessTree is called.
    const closedChild = nodeSpawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    await new Promise<void>(resolve => closedChild.once('close', () => resolve()))
    await expect(killProcessTree(closedChild)).resolves.toBeUndefined()
  })

  it('automatically retries without aac_adtstoasc when FFmpeg reports non-AAC audio incompatibility', async () => {
    const f = await fixture({ maxReconnects: 0 })
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/live.mkv', fmp4: true })))
    expect(f.commands[0]!.args).toContain('aac_adtstoasc')
    f.children[0]!.stderr.write("Codec 'opus' (86076) is not supported by the bitstream filter 'aac_adtstoasc'.\nError initializing bitstream filter: aac_adtstoasc\n")
    f.children[0]!.emit('close', 1)
    await until(() => f.clock.timers.size > 0)
    await f.clock.advance(0)
    await until(() => f.children.length === 2)
    expect(f.commands[1]!.args).not.toContain('aac_adtstoasc')
    expect(f.commands[1]!.args).toContain('fmp4')
    expect(f.states.some(state => state.state === 'failed')).toBe(false)
    await writeManifest(f, 1, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
  })

  it('reaches ready for audio-only streams and reconnects mid-stream stalls under DEFAULT_MEDIA_NETWORK', async () => {
    const f = await fixture({ stallTimeoutMs: 10_000, firstSegmentTimeoutMs: 30_000 })
    const network = { route: async () => ({ kind: 'direct' as const }), media: DEFAULT_MEDIA_NETWORK }
    await start(f, vi.fn(async () => ({ url: 'https://cdn.example/audio.m3u8', network })))
    const command = f.commands[0]!, manifest = command.args.at(-1)!, directory = path.dirname(manifest)
    await writeFile(path.join(directory, 'segment_0_000000000.ts'), 'audio-seg-1')
    await writeFile(path.join(directory, 'segment_0_000000001.ts'), 'audio-seg-2')
    await writeFile(manifest, '#EXTM3U\n#EXTINF:2,\nsegment_0_000000000.ts\n#EXTINF:2,\nsegment_0_000000001.ts\n')
    f.children[0]!.stdout.write('bitrate=128kbits/s\nout_time_us=4000000\nprogress=continue\n')
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    expect(f.current()).toMatchObject({ state: 'ready', hasVideo: false, audioOnly: true, completeSegments: 2 })
    // Mid-stream stall on audio-only stream under DEFAULT_MEDIA_NETWORK still reconnects.
    // Stop at the stall deadline (10_000 ms) before the 1_000 ms reconnect timer can fire.
    await f.clock.advance(10_000)
    await until(() => f.current().state === 'reconnecting')
    expect(f.states.some(state => state.state === 'stalled')).toBe(true)
  })

  it.skipIf(process.platform !== 'win32')('tolerates a transiently locked evicted segment and deletes it on a later poll', async () => {
    const f = await fixture({ retainSeconds: 4, deleteGraceMs: 0 })
    await start(f)
    const directory = await writeManifest(f, 0, [2, 2])
    await f.clock.advance(100)
    await until(() => f.current().state === 'ready')
    const firstSegment = path.join(directory, 'segment_0_000000000.ts')
    const holder = await open(firstSegment, 'r')
    try {
      await writeManifest(f, 0, [2, 2, 2])
      await f.clock.advance(100)
      expect(f.current().state).toBe('ready')
      expect(f.states.some(state => state.state === 'failed')).toBe(false)
    } finally { await holder.close() }
    await f.clock.advance(1_100)
    await vi.waitFor(async () => expect(await readdir(directory)).not.toContain('segment_0_000000000.ts'))
    expect(f.current().state).toBe('ready')
  })

  it('refuses to warm the hot-segment RAM cache or serve segments through a symlinked role directory', async () => {
    const f = await fixture()
    const { url } = await start(f)
    const directory = path.dirname(f.commands[0]!.args.at(-1)!)
    const outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-outside-hotcache-'))
    try {
      await writeFile(path.join(outside, 'segment_0_000000000.ts'), 'secret-outside-0')
      await writeFile(path.join(outside, 'segment_0_000000001.ts'), 'secret-outside-1')
      await writeFile(path.join(outside, 'raw_0.m3u8'), '#EXTM3U\n#EXTINF:2,\nsegment_0_000000000.ts\n#EXTINF:2,\nsegment_0_000000001.ts\n')
      // Replace the role directory with a junction/symlink pointing outside the session root.
      await rm(directory, { recursive: true, force: true })
      await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir')
      await f.clock.advance(100)
      const segUrl = new URL('segment_0_000000000.ts', url).href
      const res = await f.manager.handle(new Request(segUrl))
      expect(res.status).toBe(403)
      // Also confirm readVerifiedBufferFile did not cache outside bytes into BufferRoute's RAM cache.
      const routeRoles = (f.manager as unknown as { route: { roles: Map<string, { segments: Map<string, Uint8Array> }> } }).route.roles
      expect(routeRoles.get('official')?.segments.size ?? 0).toBe(0)
    } finally {
      await f.manager.dispose()
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('ffmpeg argument and manifest boundaries', () => {
  it('allows an explicit realtime local fixture without enabling file access for remote media', () => {
    const directory = path.resolve('fixture'), input = pathToFileURL(path.join(directory, 'test.m3u8')).toString()
    const remote = buildFfmpegArgs({ url: 'https://cdn.example/live.m3u8' }, directory, 0)
    expect(remote[remote.indexOf('-protocol_whitelist') + 1]).not.toContain('file')
    // ffmpeg tunnels through a system http_proxy with its `httpproxy` protocol; without it on
    // the whitelist every remote input fails to open on a machine that has a proxy set.
    expect(remote[remote.indexOf('-protocol_whitelist') + 1]!.split(',')).toContain('httpproxy')
    expect(remote[remote.indexOf('-http_proxy') + 1]).toBe('')
    expect(remote[remote.indexOf('-tls_verify') + 1]).toBe('1')
    const http = buildFfmpegArgs({ url: 'http://127.0.0.1:12345/media/opaque' }, directory, 0)
    expect(http).not.toContain('-tls_verify')
    expect(http[http.indexOf('-http_proxy') + 1]).toBe('')
    expect(() => buildFfmpegArgs({ url: input }, directory, 0)).toThrow()
    const local = buildFfmpegArgs({ url: input, realtime: true }, directory, 0)
    expect(local).toContain('-re')
    expect(local).toContain(path.join(directory, 'test.m3u8'))
  })
  it.each(['ftp://example.com/a', 'http://user:password@example.com/a', 'https://example.com/a\n-bad'])('rejects an unsafe input: %s', url => {
    expect(() => buildFfmpegArgs({ url }, '/buffer', 0)).toThrow()
  })
  it('relaxes segment extension checks and enables segment retries only for an explicitly marked local HLS capability', () => {
    const capability = 'http://127.0.0.1:12345/media/11111111-1111-4111-8111-111111111111'
    const args = buildFfmpegArgs({ url: capability, gatewayHls: true, proxyUrl: '' }, '/buffer', 0)
    expect(args.slice(args.indexOf('-f'), args.indexOf('-i'))).toEqual(['-f', 'hls', '-extension_picky', '0', '-seg_max_retry', '3'])
    expect(args[args.indexOf('-protocol_whitelist') + 1]).not.toContain('file')
    expect(buildFfmpegArgs({ url: capability }, '/buffer', 0)).not.toContain('-extension_picky')
    expect(buildFfmpegArgs({ url: capability }, '/buffer', 0)).not.toContain('-seg_max_retry')
    expect(buildFfmpegArgs({ url: 'https://cdn.example/live.m3u8' }, '/buffer', 0)).not.toContain('-extension_picky')
    expect(buildFfmpegArgs({ url: 'https://cdn.example/live.m3u8' }, '/buffer', 0)).not.toContain('-seg_max_retry')
    const huyaFlv = buildFfmpegArgs({ url: 'https://line.example/live.flv?wsSecret=PRIVATE', headers: { Referer: 'https://www.huya.com/' } }, '/buffer', 0)
    expect(huyaFlv).not.toContain('-seg_max_retry')
    expect(huyaFlv.some(arg => arg.startsWith('-reconnect'))).toBe(false)
  })
  it.each([
    'https://cdn.example/media/11111111-1111-4111-8111-111111111111',
    'http://localhost:12345/media/11111111-1111-4111-8111-111111111111',
    'http://127.0.0.1/media/11111111-1111-4111-8111-111111111111',
    'http://127.0.0.1:12345/media/opaque',
    'http://127.0.0.1:12345/other/11111111-1111-4111-8111-111111111111',
    'http://127.0.0.1:12345/media/11111111-1111-4111-8111-111111111111?upstream=invalid',
    'http://127.0.0.1:12345/media/11111111-1111-4111-8111-111111111111#fragment',
  ])('rejects a non-capability input claiming the local HLS relaxation: %s', url => {
    expect(() => buildFfmpegArgs({ url, gatewayHls: true }, '/buffer', 0)).toThrow('invalid gateway HLS input')
    expect(() => buildFfmpegArgs({ url: 'http://127.0.0.1:12345/media/11111111-1111-4111-8111-111111111111', audioUrl: url, gatewayHls: true }, '/buffer', 0)).toThrow('invalid gateway HLS input')
  })
  it('copies HEVC into fMP4 with the hvc1 sample entry and omits aac_adtstoasc for E-AC-3, fMP4, and FLV inputs', () => {
    const args = buildFfmpegArgs({ url: 'https://line.example/live.flv', videoCodec: 'hevc' }, '/buffer', 0)
    expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', 'copy'])
    expect(args.slice(args.indexOf('-tag:v'), args.indexOf('-tag:v') + 2)).toEqual(['-tag:v', 'hvc1'])
    expect(args.slice(args.indexOf('-hls_segment_type'), args.indexOf('-hls_segment_type') + 2)).toEqual(['-hls_segment_type', 'fmp4'])

    const eac3Ts = buildFfmpegArgs({ url: 'https://line.example/dolby.m3u8', videoCodec: 'hevc', audioCodec: 'eac3', inputContainer: 'ts' }, '/buffer', 1)
    expect(eac3Ts).not.toContain('aac_adtstoasc')
    expect(eac3Ts).toEqual(expect.arrayContaining(['-tag:v', 'hvc1', '-hls_segment_type', 'fmp4']))

    const fmp4Input = buildFfmpegArgs({ url: 'https://line.example/live.m3u8', videoCodec: 'hevc', inputContainer: 'fmp4' }, '/buffer', 2)
    expect(fmp4Input).not.toContain('aac_adtstoasc')

    const flvInput = buildFfmpegArgs({ url: 'https://line.example/live.flv', videoCodec: 'hevc', inputContainer: 'flv' }, '/buffer', 3)
    expect(flvInput).not.toContain('aac_adtstoasc')

    const tsAacInput = buildFfmpegArgs({ url: 'https://line.example/live.m3u8', videoCodec: 'hevc', inputContainer: 'ts' }, '/buffer', 4)
    expect(tsAacInput).toEqual(expect.arrayContaining(['-bsf:a', 'aac_adtstoasc']))
  })
  it('builds dual-input fMP4 copy args for separated gateway HLS streams', () => {
    const video = 'http://127.0.0.1:12345/media/11111111-1111-4111-8111-111111111111'
    const audio = 'http://127.0.0.1:12345/media/22222222-2222-4222-8222-222222222222'
    const args = buildFfmpegArgs({ url: video, audioUrl: audio, gatewayHls: true, proxyUrl: '' }, '/buffer', 2)
    expect(args.filter(arg => arg === '-i')).toHaveLength(2)
    expect(args.filter(arg => arg === '-extension_picky')).toHaveLength(2)
    expect(args.filter(arg => arg === '-seg_max_retry')).toHaveLength(2)
    expect(args.filter(arg => arg === '-thread_queue_size')).toHaveLength(1)
    expect(args.indexOf('-thread_queue_size')).toBeGreaterThan(args.lastIndexOf('-i'))
    expect(args.filter(arg => arg === '-protocol_whitelist')).toHaveLength(2)
    expect(args).toContain(video)
    expect(args).toContain(audio)
    expect(args).toEqual(expect.arrayContaining(['-map', '0:v:0', '-map', '1:a:0', '-bsf:a', 'aac_adtstoasc', '-hls_segment_type', 'fmp4']))
  })
  it('rejects header injection', () => {
    expect(() => buildFfmpegArgs({ url: 'https://cdn.example/live', headers: { Referer: 'https://example.com/\r\nCookie: injected' } }, '/buffer', 0)).toThrow()
    expect(() => buildFfmpegArgs({ url: 'https://cdn.example/live', headers: { 'Bad\nName': 'value' } }, '/buffer', 0)).toThrow()
  })
  it('parses fractional durations and program timestamps', () => {
    expect(parseHlsSegments('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-PROGRAM-DATE-TIME:2026-10-19T00:00:00.000+00:00\n#EXTINF:2.125,\nsegment_1_000000010.ts\n')).toMatchObject({ sequence: 10, segments: [{ duration: 2.125, programDateTime: '2026-10-19T00:00:00.000+00:00' }] })
  })
  it.each(['../private.ts', 'file:///secret.ts', 'https://evil.example/segment.ts', 'segment_0_000000000.ts?secret', 'other.ts'])('rejects unowned segment references: %s', uri => {
    expect(() => parseHlsSegments(`#EXTM3U\n#EXTINF:2,\n${uri}\n`)).toThrow()
  })
  it.each(['NaN', '-1', '0', 'Infinity', '99999999'])('rejects invalid EXTINF duration: %s', value => {
    expect(() => parseHlsSegments(`#EXTM3U\n#EXTINF:${value},\nsegment_0_000000000.ts\n`)).toThrow()
  })
  it('uses a relative FFmpeg segment template when directory contains percent signs', () => {
    const directory = path.resolve('C:/Users/100%dReal/buffer')
    const args = buildFfmpegArgs({ url: 'https://cdn.example/live.m3u8' }, directory, 2)
    const segArg = args[args.indexOf('-hls_segment_filename') + 1]!
    const manifestArg = args.at(-1)!
    expect(segArg).toBe('segment_2_%09d.ts')
    expect(manifestArg).toContain('100%dReal')
    expect(manifestArg).toMatch(/raw_2\.m3u8$/)
  })
})

describe('fMP4 output on the real ffmpeg', () => {
  const ffmpeg = process.env.STREAM_SYNC_FFMPEG || 'ffmpeg'
  const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || ffmpeg
  const available = [fixtureFfmpeg, ffmpeg].every(tool => {
    try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); return true } catch { return false }
  })

  it.skipIf(!available)('remuxes fallback HLS/TS AAC into MP4 instead of failing after its first video frame', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'syncer-fmp4-aac-'))
    try {
      const input = path.join(directory, 'input.ts')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4.5', '-c:v', 'libx264', '-g', '60', '-c:a', 'aac', '-f', 'mpegts', input],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const args = buildFfmpegArgs({ url: pathToFileURL(input).href, realtime: true }, directory, 3, 'pipe:3', true).filter(arg => arg !== '-re')
      execFileSync(ffmpeg, args, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const playlist = parseHlsSegments(await readFile(path.join(directory, 'raw_3.m3u8'), 'utf8'))
      expect(playlist.segments.reduce((sum, segment) => sum + segment.duration, 0)).toBeGreaterThanOrEqual(4)
      expect(playlist.segments.every(segment => segment.init === 'init_3.mp4')).toBe(true)
    } finally {
      if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('syncer-fmp4-aac-')) throw new Error('Invalid fixture cleanup path')
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(!available)('writes the init segment next to the playlist, not into the working directory', async () => {
    // ffmpeg looks for '/' in the playlist path to place init_<n>.mp4; a Windows path with
    // backslashes made it fall back to the process cwd, so the player could never load it.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'syncer-fmp4-'))
    const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'syncer-cwd-'))
    try {
      const input = path.join(directory, 'input.mp4')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30', '-t', '2.5',
        '-c:v', 'libx264', input], { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const args = buildFfmpegArgs({ url: 'https://cdn.example/live.m3u8' }, directory, 7, 'pipe:3', true)
      const output = args.slice(args.indexOf('-c'))
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', input, ...output],
        { cwd: elsewhere, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      expect(await readdir(elsewhere)).toEqual([])
      const written = await readdir(directory)
      expect(written).toContain('init_7.mp4')
      expect(written).toContain('raw_7.m3u8')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  it.skipIf(!available)('remuxes separated video and audio inputs into fMP4 HLS segments', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'syncer-fmp4-dual-'))
    try {
      const video = path.join(directory, 'video.ts')
      const audio = path.join(directory, 'audio.ts')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-t', '4.5', '-an', '-c:v', 'libx264', '-g', '60', '-f', 'mpegts', video], { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '4.5', '-vn', '-c:a', 'aac', '-f', 'mpegts', audio], { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const args = buildFfmpegArgs({ url: pathToFileURL(video).href, audioUrl: pathToFileURL(audio).href, realtime: true }, directory, 4)
        .filter(arg => arg !== '-re')
      execFileSync(ffmpeg, args, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const playlist = parseHlsSegments(await readFile(path.join(directory, 'raw_4.m3u8'), 'utf8'))
      expect(playlist.segments.reduce((sum, segment) => sum + segment.duration, 0)).toBeGreaterThanOrEqual(4)
      expect(playlist.segments.every(segment => segment.init === 'init_4.mp4')).toBe(true)
    } finally {
      if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('syncer-fmp4-dual-')) throw new Error('Invalid fixture cleanup path')
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(!available)('remuxes Enhanced FLV HEVC+AAC, CodecID-12 FLV HEVC+AAC, and fMP4/TS HEVC+E-AC-3 into hvc1 fMP4 without aac_adtstoasc errors', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'syncer-fmp4-hevc-'))
    const toCodecId12Flv = (buf: Buffer) => {
      const out = [buf.subarray(0, 9), buf.subarray(9, 13)]
      let pos = 13
      while (pos + 11 <= buf.length) {
        const tagType = buf[pos]!
        const dataSize = (buf[pos + 1]! << 16) | (buf[pos + 2]! << 8) | buf[pos + 3]!
        const ts = buf.subarray(pos + 4, pos + 8)
        const streamId = buf.subarray(pos + 8, pos + 11)
        const body = buf.subarray(pos + 11, pos + 11 + dataSize)
        pos += 11 + dataSize + 4
        let next = body
        if (tagType === 9 && body.length >= 5 && (body[0]! & 0x80)) {
          const ft = (body[0]! >> 4) & 0x07
          const pt = body[0]! & 0x0f
          if (pt === 0) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 0, 0, 0, 0]), body.subarray(5)])
          else if (pt === 1) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 1]), body.subarray(5)])
          else if (pt === 3) next = Buffer.concat([Buffer.from([(ft << 4) | 12, 1, 0, 0, 0]), body.subarray(5)])
          else if (pt === 2) next = Buffer.from([(ft << 4) | 12, 2, 0, 0, 0])
        }
        const hdr = Buffer.alloc(11)
        hdr[0] = tagType
        hdr[1] = (next.length >> 16) & 0xff
        hdr[2] = (next.length >> 8) & 0xff
        hdr[3] = next.length & 0xff
        ts.copy(hdr, 4)
        streamId.copy(hdr, 8)
        const prev = Buffer.alloc(4)
        prev.writeUInt32BE(11 + next.length, 0)
        out.push(hdr, next, prev)
      }
      return Buffer.concat(out)
    }
    try {
      // 1. Enhanced FLV HEVC+AAC -> fMP4
      const eflv = path.join(directory, 'hevc_aac.flv')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx265', '-x265-params', 'log-level=error:keyint=30', '-c:a', 'aac', '-f', 'flv', eflv],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const argsEflv = buildFfmpegArgs({ url: pathToFileURL(eflv).href, realtime: true, videoCodec: 'hevc', inputContainer: 'flv' }, directory, 10).filter(arg => arg !== '-re')
      execFileSync(ffmpeg, argsEflv, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plEflv = parseHlsSegments(await readFile(path.join(directory, 'raw_10.m3u8'), 'utf8'))
      expect(plEflv.segments.every(s => s.init === 'init_10.mp4')).toBe(true)
      expect((await readFile(path.join(directory, 'init_10.mp4'))).includes(Buffer.from('hvc1'))).toBe(true)

      // 2. Legacy CodecID 12 FLV HEVC+AAC -> fMP4
      const legacyFlv = path.join(directory, 'hevc_c12.flv')
      await writeFile(legacyFlv, toCodecId12Flv(await readFile(eflv)))
      const argsC12 = buildFfmpegArgs({ url: pathToFileURL(legacyFlv).href, realtime: true, videoCodec: 'hevc', inputContainer: 'flv' }, directory, 11).filter(arg => arg !== '-re')
      execFileSync(ffmpeg, argsC12, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plC12 = parseHlsSegments(await readFile(path.join(directory, 'raw_11.m3u8'), 'utf8'))
      expect(plC12.segments.every(s => s.init === 'init_11.mp4')).toBe(true)
      expect((await readFile(path.join(directory, 'init_11.mp4'))).includes(Buffer.from('hvc1'))).toBe(true)

      // 3. fMP4 HLS HEVC+E-AC-3 -> fMP4 (must succeed without aac_adtstoasc)
      const eac3InDir = path.join(directory, 'eac3_in')
      await mkdir(eac3InDir, { recursive: true })
      const eac3M3u8 = path.join(eac3InDir, 'in.m3u8')
      const fwd = (p: string) => (process.platform === 'win32' ? p.replaceAll('\\', '/') : p)
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx265', '-x265-params', 'log-level=error:keyint=30', '-tag:v', 'hvc1', '-c:a', 'eac3',
        '-f', 'hls', '-hls_time', '2', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'in_init.mp4',
        '-hls_segment_filename', fwd(path.join(eac3InDir, 'seg_%03d.m4s')), fwd(eac3M3u8)],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const argsEac3 = buildFfmpegArgs({ url: pathToFileURL(eac3M3u8).href, realtime: true, videoCodec: 'hevc', audioCodec: 'eac3', inputContainer: 'fmp4' }, directory, 12).filter(arg => arg !== '-re')
      expect(argsEac3).not.toContain('aac_adtstoasc')
      execFileSync(ffmpeg, argsEac3, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plEac3 = parseHlsSegments(await readFile(path.join(directory, 'raw_12.m3u8'), 'utf8'))
      expect(plEac3.segments.every(s => s.init === 'init_12.mp4')).toBe(true)
      const initEac3 = await readFile(path.join(directory, 'init_12.mp4'))
      expect(initEac3.includes(Buffer.from('hvc1'))).toBe(true)
      expect(initEac3.includes(Buffer.from('ec-3'))).toBe(true)

      // 4. TS HEVC+E-AC-3 -> fMP4 (must succeed without aac_adtstoasc)
      const tsEac3 = path.join(directory, 'hevc_eac3.ts')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx265', '-x265-params', 'log-level=error:keyint=30', '-c:a', 'eac3', '-f', 'mpegts', tsEac3],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const argsTsEac3 = buildFfmpegArgs({ url: pathToFileURL(tsEac3).href, realtime: true, videoCodec: 'hevc', audioCodec: 'eac3', inputContainer: 'ts' }, directory, 13).filter(arg => arg !== '-re')
      execFileSync(ffmpeg, argsTsEac3, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plTsEac3 = parseHlsSegments(await readFile(path.join(directory, 'raw_13.m3u8'), 'utf8'))
      expect(plTsEac3.segments.every(s => s.init === 'init_13.mp4')).toBe(true)

      // 5. fMP4 HLS AVC+E-AC-3 -> avc1 + ec-3 fMP4 (never MPEG-TS PMT 0x87 which hls.js rejects)
      const avcEac3InDir = path.join(directory, 'avc_eac3_in')
      await mkdir(avcEac3InDir, { recursive: true })
      const avcEac3M3u8 = path.join(avcEac3InDir, 'in.m3u8')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx264', '-g', '30', '-c:a', 'eac3',
        '-f', 'hls', '-hls_time', '2', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'in_init.mp4',
        '-hls_segment_filename', fwd(path.join(avcEac3InDir, 'seg_%03d.m4s')), fwd(avcEac3M3u8)],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const argsAvcEac3 = buildFfmpegArgs({ url: pathToFileURL(avcEac3M3u8).href, realtime: true, audioCodec: 'eac3', inputContainer: 'fmp4' }, directory, 14).filter(arg => arg !== '-re')
      expect(argsAvcEac3).toContain('fmp4')
      expect(argsAvcEac3).not.toContain('hvc1')
      expect(argsAvcEac3).not.toContain('aac_adtstoasc')
      execFileSync(ffmpeg, argsAvcEac3, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plAvcEac3 = parseHlsSegments(await readFile(path.join(directory, 'raw_14.m3u8'), 'utf8'))
      expect(plAvcEac3.segments.every(s => s.init === 'init_14.mp4')).toBe(true)
      const initAvcEac3 = await readFile(path.join(directory, 'init_14.mp4'))
      expect(initAvcEac3.includes(Buffer.from('avc1'))).toBe(true)
      expect(initAvcEac3.includes(Buffer.from('ec-3'))).toBe(true)

      // 6. TS AVC+E-AC-3 -> avc1 + ec-3 fMP4
      const tsAvcEac3 = path.join(directory, 'avc_eac3.ts')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx264', '-g', '30', '-c:a', 'eac3', '-f', 'mpegts', tsAvcEac3],
      { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const argsTsAvcEac3 = buildFfmpegArgs({ url: pathToFileURL(tsAvcEac3).href, realtime: true, audioCodec: 'eac3', inputContainer: 'ts' }, directory, 15).filter(arg => arg !== '-re')
      execFileSync(ffmpeg, argsTsAvcEac3, { cwd: directory, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const plTsAvcEac3 = parseHlsSegments(await readFile(path.join(directory, 'raw_15.m3u8'), 'utf8'))
      expect(plTsAvcEac3.segments.every(s => s.init === 'init_15.mp4')).toBe(true)
      const initTsAvcEac3 = await readFile(path.join(directory, 'init_15.mp4'))
      expect(initTsAvcEac3.includes(Buffer.from('avc1'))).toBe(true)
      expect(initTsAvcEac3.includes(Buffer.from('ec-3'))).toBe(true)
    } finally {
      if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('syncer-fmp4-hevc-')) throw new Error('Invalid fixture cleanup path')
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(!available)('remuxes Opus direct streams into fMP4 via automatic aac_adtstoasc fallback even in a %d directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-100%d-opus-'))
    const manager = new BufferManager({ userDataDir: root, ffmpegPath: ffmpeg, readySeconds: 2, pollIntervalMs: 25, maxReconnects: 0 })
    const states: BufferState[] = []
    manager.subscribe(state => { if (state.role === 'official') states.push(state) })
    try {
      const input = path.join(root, 'input.mkv')
      execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4.5', '-c:v', 'libx264', '-g', '60', '-c:a', 'libopus', input],
      { cwd: root, windowsHide: true, timeout: 15_000, stdio: 'pipe' })
      const { url } = await manager.start('official', async () => ({ url: pathToFileURL(input).href, realtime: true, fmp4: true }))
      await vi.waitFor(() => expect(states.some(state => state.state === 'ready')).toBe(true), { timeout: 15_000, interval: 25 })
      const body = await (await manager.handle(new Request(url))).text()
      const parsed = parseHlsSegments(body)
      expect(parsed.segments.length).toBeGreaterThanOrEqual(1)
      expect(parsed.segments.every(segment => segment.uri.endsWith('.m4s'))).toBe(true)
    } finally {
      await manager.dispose()
      if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('syncer-100%d-opus-')) throw new Error('Invalid fixture cleanup path')
      await rm(root, { recursive: true, force: true })
    }
  }, 25_000)
})

describe('opt-in real long GOP readiness', () => {
  it.skipIf(process.env.STREAM_SYNC_LONG_GOP !== '1')('waits for a 30 second keyframe interval without restarting before its first sealed video segment', async () => {
    const base = path.resolve('.runtime-cache', 'codex-network-impl-20261030')
    await mkdir(base, { recursive: true })
    const root = await mkdtemp(path.join(base, 'long-gop-'))
    const input = path.join(root, 'long-gop.mp4')
    const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG || 'ffmpeg'
    const ffmpeg = process.env.STREAM_SYNC_FFMPEG || path.resolve('.packaging/tools/ffmpeg/ffmpeg.exe')
    execFileSync(fixtureFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10',
      '-t', '36', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '300', '-keyint_min', '300', '-sc_threshold', '0', input],
    { windowsHide: true, timeout: 15_000, stdio: 'pipe' })
    const states: BufferState[] = []
    const began = Date.now()
    const manager = new BufferManager({ userDataDir: root, ffmpegPath: ffmpeg, maxReconnects: 0, pollIntervalMs: 100,
      stallTimeoutMs: 25_000, firstSegmentTimeoutMs: 120_000 })
    const observed: { elapsedMs: number; state: BufferState }[] = []
    manager.subscribe(state => { if (state.role === 'official') { states.push(state); observed.push({ elapsedMs: Date.now() - began, state }) } })
    try {
      await manager.start('official', async () => ({ url: pathToFileURL(input).href, realtime: true }))
      await vi.waitFor(() => expect(states.some(state => state.state === 'ready')).toBe(true), { timeout: 40_000, interval: 100 })
      const ready = observed.find(item => item.state.state === 'ready')!
      expect(ready.elapsedMs).toBeGreaterThanOrEqual(28_000)
      expect(ready.state).toMatchObject({ hasVideo: true, completeSegments: 1 })
      expect(states.some(state => ['stalled', 'reconnecting', 'failed'].includes(state.state))).toBe(false)
      await writeFile(path.join(root, 'result.json'), JSON.stringify({ firstReadyMs: ready.elapsedMs, states: observed }, null, 2))
    } finally {
      await manager.dispose()
    }
  }, 50_000)
})
