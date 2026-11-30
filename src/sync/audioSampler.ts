import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { DEBUG_BUILD } from '../core/buildMode'
import { AUDIO_RATE, blockSpectrumDbfs } from './audioMatch'
import { WAVE_BUCKETS, WAVE_BUCKET_SAMPLES, waveEnvelope, type AudioProbe, type AudioMonitorSnapshot, type SpectrumPair } from './audioMonitor'
import type { MatchMeasurement, MatchRequest, MatchSampler } from './matchSampler'
import workletUrl from './pairedAudio.worklet.js?url&no-inline'

interface Options {
  video(role: SourceRole): HTMLVideoElement
  revision(role: SourceRole): string
  paused(): boolean
  onStatus(status: string): void
}
type CaptureVideo = HTMLVideoElement & { captureStream?: () => MediaStream }
interface Block { frame: number; a: Float32Array; b: Float32Array }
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

  private fail(message: string): void {
    if (this.disposed || this.error) return
    this.error = message
    this.stopCapture()
    this.options.onStatus(message)
  }

  private currentRevision(): string {
    return SOURCE_ROLES.map(role => this.options.revision(role)).join('|')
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
    const worker = this.worker = new Worker(new URL('./audioMatch.worker.ts', import.meta.url), { type: 'module', name: 'audio-matching' })
    worker.onmessage = ({ data }: MessageEvent<AudioProbe & { id: number }>) => {
      if (data.id === this.pending?.id) this.pending.finish(data)
    }
    worker.onerror = () => this.fail('音频匹配计算失败，请重新选择匹配方式')
    if (context.state === 'suspended') await context.resume()
  }

  private playable(): boolean {
    return !this.options.paused() && SOURCE_ROLES.every(role => {
      const video = this.options.video(role)
      return !video.paused && !video.seeking && !video.ended && video.readyState >= 3 && video.playbackRate === 1
    })
  }

  private append(block: Block): void {
    if (this.disposed || this.error) return
    if (this.currentRevision() !== this.revision || !this.playable()) { this.reset(); return }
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

  monitorSnapshot(): AudioMonitorSnapshot['capture'] {
    if (!DEBUG_BUILD || !this.envelopes) return null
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
    return { official: official.slice(-WAVE_BUCKETS), commentary: commentary.slice(-WAVE_BUCKETS),
      spectrum: live ? this.latestSpectrum!.pair : null,
      bufferedSeconds: live ? (last.frame + last.a.length - first.frame) / AUDIO_RATE : 0,
      computing: !!this.pending, initial: this.initial, verification: this.verification }
  }

  async probeResidual(): Promise<number | null> {
    if (!this.worker || this.pending || !this.playable() || !this.hasRecentAudio()) return null
    const epoch = this.epoch
    const blocks = this.blocks.slice(-24)
    if (blocks.length < 24) return null
    const probe = await this.query(blocks)
    return epoch === this.epoch && this.playable() && this.hasRecentAudio() && probe?.match.ok ? probe.match.lag : null
  }

  private query(blocks: readonly Block[] = this.blocks): Promise<AudioProbe | null> {
    const size = blocks.reduce((sum, block) => sum + block.a.length, 0)
    const a = new Float32Array(size), b = new Float32Array(size)
    let start = 0
    for (const block of blocks) { a.set(block.a, start); b.set(block.b, start); start += block.a.length }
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
    let lastFrame = -Infinity, message = '正在积累两路声音，请继续播放'
    if (this.context?.state === 'suspended') void this.context.resume().catch(() => {})
    while (performance.now() < deadline && !request.signal.aborted && !this.disposed) {
      if (this.error) return { samples, message: this.error }
      if (this.currentRevision() !== revision || !this.playable()) return { samples, message: '播放已暂停、缓冲或跳转，请稳定播放后重试' }
      if (this.worker && SOURCE_ROLES.some(role => this.tracks[role]?.readyState !== 'live')) {
        return { samples, message: '至少一路没有可采集的音轨，请检查音源或切换到画面指纹' }
      }
      const first = this.blocks[0], last = this.blocks.at(-1)
      if (first && last && this.hasRecentAudio() && last.frame + last.a.length - first.frame >= 6 * AUDIO_RATE
        && last.frame - lastFrame >= 3 * AUDIO_RATE) {
        lastFrame = last.frame
        const epoch = this.epoch
        const probe = await this.query()
        if (this.error) return { samples, message: this.error }
        if (this.disposed || request.signal.aborted || epoch !== this.epoch || !this.hasRecentAudio()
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
          if (!Number.isFinite(total) || Math.abs(total) > 60) return { samples, message: '两路偏差超出 60 秒可调整范围' }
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
    if (!this.blocks.length && !this.disposed && !request.signal.aborted) message = '尚未采集到两路声音，请检查播放状态或音轨'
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
