import { MAX_OFFSET_SECONDS, resolveOffsetLimits, SOURCE_ROLES, type OffsetLimit, type SourceRole } from '../core/types'
import { DEBUG_BUILD } from '../core/buildMode'
import { AUDIO_RATE, blockSpectrumDbfs } from './audioMatch'
import { WAVE_BUCKETS, WAVE_BUCKET_SAMPLES, waveEnvelope, type AudioProbe, type AudioMonitorSnapshot, type SpectrumPair } from './audioMonitor'
import type { MatchMeasurement, MatchRequest, MatchSampler } from './matchSampler'
import type { SourceAudioHistory } from './sourceAudioHistory'
import workletUrl from './pairedAudio.worklet.js?url&no-inline'

interface Options {
  source?: Record<SourceRole, SourceAudioHistory>
  video(role: SourceRole): HTMLVideoElement
  revision(role: SourceRole): string
  paused(): boolean
  maxOffsetSeconds?: () => OffsetLimit
  onStatus(status: string): void
}
type CaptureVideo = HTMLVideoElement & { captureStream?: () => MediaStream }
interface Block { frame: number; a: Float32Array; b: Float32Array }
interface SourceWindow { officialEnd: number; commentaryEnd: number; size: number }
const HISTORY = 72 * AUDIO_RATE

export class AudioSampler implements MatchSampler {
  private context?: AudioContext
  private processor?: AudioWorkletNode
  private worker?: Worker
  private release: (() => void)[] = []
  private tracks: Partial<Record<SourceRole, MediaStreamTrack>> = {}
  private blocks: Block[] = []
  private lastBlockAt = -Infinity
  private since = 0
  private epoch = 0
  private revision = ''
  private error = ''
  private disposed = false
  private id = 0
  private pending?: { id: number; finish(result: AudioProbe | null): void }
  private initial: AudioProbe | null = null
  private verification: AudioProbe | null = null
  private readonly envelopes = DEBUG_BUILD ? new WeakMap<Block, { official: number[]; commentary: number[] }>() : null
  private latestSpectrum?: { block: Block; pair: SpectrumPair }

  constructor(private readonly options: Options) {
    this.revision = this.currentRevision()
    void this.start().catch(() => this.fail('无法采集播放器音轨，请检查音源或切换匹配方式'))
  }

  get usesSourceClock(): boolean { return Boolean(this.options.source) }

  private fail(message: string): void {
    if (this.disposed || this.error) return
    this.error = message
    this.stopCapture()
    this.options.onStatus(message)
  }

  private currentRevision(): string {
    return SOURCE_ROLES.map(role => this.options.revision(role) + ':' + (this.options.source?.[role].version ?? 0)).join('|')
  }

  private reset = (): void => {
    this.blocks = []
    if (DEBUG_BUILD) this.latestSpectrum = undefined
    this.lastBlockAt = -Infinity
    this.epoch++
    this.since = Math.ceil((this.context?.currentTime ?? 0) * AUDIO_RATE)
    this.revision = this.currentRevision()
    this.pending?.finish(null)
  }

  private async start(): Promise<void> {
    if (this.options.source) {
      this.startWorker()
      return
    }
    const context = this.context = new AudioContext({ sampleRate: AUDIO_RATE })
    await context.audioWorklet.addModule(workletUrl)
    if (this.disposed) return
    const processor = this.processor = new AudioWorkletNode(context, 'paired-audio', {
      numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
    })
    processor.connect(context.destination)
    processor.onprocessorerror = () => this.fail('音频采集已中断，请重新选择匹配方式')
    processor.port.onmessage = (event: MessageEvent<Block>) => this.append(event.data)
    context.onstatechange = () => { if (context.state !== 'running') this.reset() }
    for (const [index, role] of SOURCE_ROLES.entries()) {
      const video = this.options.video(role) as CaptureVideo
      if (!video.captureStream) throw Error('captureStream unavailable')
      const stream = video.captureStream()
      let source: MediaStreamAudioSourceNode | undefined
      const bind = (): void => {
        for (const track of stream.getVideoTracks()) track.stop()
        const audio = stream.getAudioTracks().find(t => t.readyState === 'live')
        if (audio === this.tracks[role]) return
        source?.disconnect()
        this.tracks[role] = audio
        if (audio) {
          source = context.createMediaStreamSource(new MediaStream([audio]))
          source.connect(processor, 0, index)
        }
        this.reset()
      }
      const events = ['seeking', 'waiting', 'pause', 'ratechange', 'emptied', 'ended']
      this.release.push(() => {
        stream.removeEventListener('addtrack', bind); stream.removeEventListener('removetrack', bind)
        for (const event of events) video.removeEventListener(event, this.reset)
        source?.disconnect()
        for (const track of stream.getTracks()) track.stop()
      })
      stream.addEventListener('addtrack', bind); stream.addEventListener('removetrack', bind)
      for (const event of events) video.addEventListener(event, this.reset)
      bind()
    }
    this.startWorker()
    if (context.state === 'suspended') await context.resume()
  }

  private startWorker(): void {
    const worker = this.worker = new Worker(new URL('./audioMatch.worker.ts', import.meta.url), { type: 'module', name: 'audio-matching' })
    worker.onmessage = ({ data }: MessageEvent<AudioProbe & { id: number }>) => {
      if (data.id === this.pending?.id) this.pending.finish(data)
    }
    worker.onerror = () => this.fail('音频匹配计算失败，请重新选择匹配方式')
  }

  private playable(): boolean {
    return !this.options.paused() && SOURCE_ROLES.every(role => {
      const video = this.options.video(role)
      return !video.paused && !video.seeking && !video.ended && video.readyState >= 3
        && (this.usesSourceClock || video.playbackRate === 1)
    })
  }

  private append(block: Block): void {
    if (this.disposed || this.error) return
    if (this.currentRevision() !== this.revision) {
      this.reset()
      return
    }
    if (!this.playable()) {
      if (this.blocks.length || this.pending || this.latestSpectrum) this.reset()
      else this.since = Math.ceil((this.context?.currentTime ?? 0) * AUDIO_RATE)
      return
    }
    if (block.frame < this.since) return
    const last = this.blocks.at(-1)
    if (last && block.frame !== last.frame + last.a.length) { this.reset(); return }
    this.blocks.push(block)
    this.lastBlockAt = performance.now()
    while (block.frame - this.blocks[0]!.frame >= HISTORY) this.blocks.shift()
  }

  private hasRecentAudio(): boolean {
    return this.context?.state === 'running' && performance.now() - this.lastBlockAt < 1000
  }

  private sourceWindow(seconds: number, after?: Record<SourceRole, number>): SourceWindow | null {
    const history = this.options.source
    if (!history) return null
    const a = history.official.range(this.options.video('official').currentTime, seconds, after?.official)
    const b = history.commentary.range(this.options.video('commentary').currentTime, seconds, after?.commentary)
    if (!a || !b) return null
    return { officialEnd: a.end, commentaryEnd: b.end, size: Math.min(a.end - a.first, b.end - b.first) }
  }

  private async querySource(window: SourceWindow): Promise<AudioProbe | null> {
    const history = this.options.source!
    const a = history.official.copy(window.officialEnd - window.size, window.officialEnd)
    const b = history.commentary.copy(window.commentaryEnd - window.size, window.commentaryEnd)
    const probe = await this.querySamples(a, b)
    if (!probe) return null
    // For matched indices i,j, officialPTS(i) - commentaryPTS(j) is a content mapping.
    // Evaluate the residual at BOTH current playheads after the worker finishes.
    const headDifference = this.options.video('official').currentTime - this.options.video('commentary').currentTime
    const correction = headDifference - (window.officialEnd - window.commentaryEnd) / AUDIO_RATE
    if (probe.match.ok) probe.match.lag += correction
    if (DEBUG_BUILD && probe.curve) {
      probe.curve.peakLag += correction
      probe.curve.runnerLag += correction
      probe.curve.radius += Math.abs(correction)
      for (const point of probe.curve.points) point.lag += correction
    }
    return probe
  }

  monitorSnapshot(): AudioMonitorSnapshot['capture'] {
    if (!DEBUG_BUILD || !this.envelopes) return null
    const source = this.options.source
    if (source) {
      const window = this.sourceWindow(72)
      const size = Math.min(window?.size ?? 0, WAVE_BUCKETS * WAVE_BUCKET_SAMPLES)
      const a = window ? source.official.copy(window.officialEnd - size, window.officialEnd) : new Float32Array()
      const b = window ? source.commentary.copy(window.commentaryEnd - size, window.commentaryEnd) : new Float32Array()
      return { timebase: 'media', official: waveEnvelope(a), commentary: waveEnvelope(b),
        spectrum: a.length >= 1024 ? { official: blockSpectrumDbfs(a.subarray(-4096)), commentary: blockSpectrumDbfs(b.subarray(-4096)) } : null,
        bufferedSeconds: (window?.size ?? 0) / AUDIO_RATE, computing: !!this.pending,
        initial: this.initial, verification: this.verification }
    }
    const official: number[] = [], commentary: number[] = []
    const last = this.blocks.at(-1), first = this.blocks[0]
    const live = first && last && this.hasRecentAudio() && this.playable()
    if (live) {
      if (this.latestSpectrum?.block !== last) {
        this.latestSpectrum = { block: last, pair: { official: blockSpectrumDbfs(last.a), commentary: blockSpectrumDbfs(last.b) } }
      }
      const count = Math.ceil(WAVE_BUCKETS * WAVE_BUCKET_SAMPLES / last.a.length)
      for (const block of this.blocks.slice(-count)) {
        let envelope = this.envelopes.get(block)
        if (!envelope) {
          envelope = { official: waveEnvelope(block.a), commentary: waveEnvelope(block.b) }
          this.envelopes.set(block, envelope)
        }
        official.push(...envelope.official); commentary.push(...envelope.commentary)
      }
    }
    return { timebase: 'playback', official: official.slice(-WAVE_BUCKETS), commentary: commentary.slice(-WAVE_BUCKETS),
      spectrum: live ? this.latestSpectrum!.pair : null,
      bufferedSeconds: live ? (last.frame + last.a.length - first.frame) / AUDIO_RATE : 0,
      computing: !!this.pending, initial: this.initial, verification: this.verification }
  }

  async probeResidual(windowSeconds = 6.144): Promise<number | null> {
    if (!this.worker || this.pending || !this.playable()) return null
    if (this.options.source) {
      const revision = this.currentRevision()
      const window = this.sourceWindow(windowSeconds)
      if (!window || window.size < 6 * AUDIO_RATE) return null
      const probe = await this.querySource(window)
      return !this.disposed && this.playable() && this.currentRevision() === revision && probe?.match.ok ? probe.match.lag : null
    }
    if (!this.hasRecentAudio()) return null
    const epoch = this.epoch
    const count = Math.max(24, Math.ceil(windowSeconds * AUDIO_RATE / 4096))
    const blocks = this.blocks.slice(-count)
    if (blocks.length < 24) return null
    const probe = await this.query(blocks)
    return epoch === this.epoch && this.playable() && this.hasRecentAudio() && probe?.match.ok ? probe.match.lag : null
  }

  private query(blocks: readonly Block[] = this.blocks): Promise<AudioProbe | null> {
    const size = blocks.reduce((sum, block) => sum + block.a.length, 0)
    const a = new Float32Array(size), b = new Float32Array(size)
    let start = 0
    for (const block of blocks) { a.set(block.a, start); b.set(block.b, start); start += block.a.length }
    return this.querySamples(a, b)
  }

  private querySamples(a: Float32Array, b: Float32Array): Promise<AudioProbe | null> {
    return new Promise(resolve => {
      const id = ++this.id
      const finish = (value: AudioProbe | null): void => {
        clearTimeout(timer)
        if (this.pending?.id === id) this.pending = undefined
        resolve(value)
      }
      const timer = setTimeout(() => finish(null), 5000)
      this.pending?.finish(null)
      this.pending = { id, finish }
      this.worker!.postMessage({ id, a, b }, [a.buffer, b.buffer])
    })
  }

  async measure(request: MatchRequest): Promise<MatchMeasurement> {
    const samples = { official: 0, commentary: 0 }
    if (DEBUG_BUILD) {
      this.verification = null
      if (!request.fresh) this.initial = null
    }
    if (request.fresh) this.reset()
    const revision = this.currentRevision(), deadline = performance.now() + Math.max(26000, request.windowMs)
    const after = request.fresh && this.usesSourceClock ? {
      official: this.options.video('official').currentTime, commentary: this.options.video('commentary').currentTime,
    } : undefined
    let lastFrame = -Infinity, message = '正在积累两路声音，请继续播放'
    if (this.context?.state === 'suspended') void this.context.resume().catch(() => {})
    while (performance.now() < deadline && !request.signal.aborted && !this.disposed) {
      if (this.error) return { samples, message: this.error }
      if (this.currentRevision() !== revision || !this.playable()) return { samples, message: '播放已暂停、缓冲或跳转，请稳定播放后重试' }
      if (!this.usesSourceClock && this.worker && SOURCE_ROLES.some(role => this.tracks[role]?.readyState !== 'live')) {
        return { samples, message: '至少一路没有可采集的音轨，请检查音源或切换到画面指纹' }
      }
      const first = this.blocks[0], last = this.blocks.at(-1)
      const window = this.sourceWindow(72, after)
      const endFrame = window?.officialEnd ?? (last && last.frame + last.a.length)
      const size = window?.size ?? (first && endFrame && this.hasRecentAudio() ? endFrame - first.frame : 0)
      if (endFrame !== undefined && size >= 6 * AUDIO_RATE && endFrame - lastFrame >= 3 * AUDIO_RATE) {
        lastFrame = endFrame
        const epoch = this.epoch
        const probe = window ? await this.querySource(window) : await this.query()
        if (this.error) return { samples, message: this.error }
        if (this.disposed || request.signal.aborted || epoch !== this.epoch || (!window && !this.hasRecentAudio())
          || !this.playable() || this.currentRevision() !== revision) {
          return { samples, message: '音频匹配已中断，请重试' }
        }
        if (DEBUG_BUILD) {
          if (request.fresh) this.verification = probe
          else this.initial = probe
        }
        const match = probe?.match
        if (match?.ok) {
          const total = request.appliedOffsetSeconds + match.lag
          const round = (value: number): number => Math.round(value * 1000) / 1000
          const limits = resolveOffsetLimits(this.options.maxOffsetSeconds?.() ?? MAX_OFFSET_SECONDS)
          const directionalLimit = Number.isFinite(total)
            ? (total >= 0 ? limits.official : limits.commentary)
            : Math.max(limits.official, limits.commentary)
          if (!Number.isFinite(total) || Math.abs(round(total)) > directionalLimit) {
            return {
              samples,
              reason: 'offset-out-of-range',
              limitSeconds: directionalLimit,
              ...(Number.isFinite(match.lag) ? { measuredResidualSeconds: round(match.lag) } : {}),
              ...(Number.isFinite(total) ? { measuredOffsetSeconds: round(total) } : {}),
              message: Number.isFinite(total)
                ? `两路相差约 ${Math.round(Math.abs(total))} 秒（最多支持 ${directionalLimit} 秒），请确认是同一局或先追新`
                : `两路偏差超出 ${directionalLimit} 秒可调整范围，请确认是同一局或先追新`,
            }
          }
          this.options.onStatus('已找到共同声音')
          samples.official = samples.commentary = match.frames
          return { samples, estimate: { status: 'ok', totalOffsetSeconds: total, residualSeconds: match.lag,
            direction: Math.abs(total) <= 0.1 ? 'none' : total > 0 ? 'official' : 'commentary',
            rewindSeconds: Math.abs(total) <= 0.1 ? 0 : Math.abs(total),
            confidence: 1 - 1 / match.peakRatio, officialAnchorSpread: 0, commentaryAnchorSpread: 0,
            officialEvents: match.frames, commentaryEvents: match.frames } }
        }
        if (match) { message = match.message; this.options.onStatus(message) }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    if (lastFrame === -Infinity && !this.disposed && !request.signal.aborted) message = '尚未取得足够的连续声音，请检查播放状态或音轨'
    return { samples, message: this.disposed || request.signal.aborted ? '音频匹配已取消' : message }
  }

  private stopCapture(): void {
    this.pending?.finish(null)
    for (const stop of this.release.splice(0)) stop()
    if (this.context) this.context.onstatechange = null
    this.processor?.port.close()
    this.processor?.disconnect()
    this.worker?.terminate()
    if (this.context && this.context.state !== 'closed') void this.context.close().catch(() => {})
    this.context = undefined
    this.blocks = []
  }

  dispose(): void {
    this.disposed = true
    this.stopCapture()
  }
}
