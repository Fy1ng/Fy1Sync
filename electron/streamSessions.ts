import { randomUUID } from 'node:crypto'
import type { Acquisition } from './acquisition'
import type { BufferState } from './bufferManager'
import { isExtraStreamId, isStreamId, type StreamId } from './streamIdentity'
import { detectPlatform, type PlatformKind, type ResolvedStream, type ResolveResult } from '../server/platforms'
import { BUILTIN_PLATFORM_KINDS, parseExcludeVideoCodecs, type YouTubeLowBitrateCodec } from '../server/platforms/types'
import { isValidPluginPlatformId } from '../packages/plugin-sdk'
import type { PlatformHostRouter } from './plugins/platformHost'
import { sanitizedFailure } from '../server/api'
import { classifyNetworkFailure } from '../server/networkFailure'
import { hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../src/core/directStream'
import { displayMediaInput, MAX_MEDIA_INPUT_LENGTH } from '../src/core/mediaInput'
import { isRtmpScheme } from '../src/core/rtmpUrl'
import { isValidBufferRetentionSeconds } from '../src/core/types'

export interface OpenStreamInput {
  input: string
  platform?: PlatformKind
  quality?: string
  preferAdaptive?: boolean
  preferHighestQuality?: boolean
  compactStream?: boolean
  retainSeconds?: number
  direct?: DirectStreamOptions
  excludeVideoCodecs?: YouTubeLowBitrateCodec[]
}
export interface StreamSessionView {
  id: StreamId
  input: string
  phase: 'opening' | 'ready' | 'failed'
  /** True while a quality switch is probing in the background over an active stream. */
  switching?: boolean
  /** Monotonic buffer generation; only changes when a new playback buffer is published. */
  bufferGeneration?: number
  /** Explicit local DVR retention window (seconds) requested on this stream session. */
  retainSeconds?: number
  stream: ResolvedStream | null
  buffer: BufferState | null
  error: string | null
  errorDetail?: import('../src/core/errorDetails').ErrorDetails
}
export interface StreamSessionsSnapshot { maxExtraStreams: number; sessions: StreamSessionView[] }
export class StreamSessionError extends Error {
  constructor(readonly code: 'invalid-arguments' | 'stream-limit' | 'stream-not-found' | 'stream-cancelled' | 'disposed') {
    super({ 'invalid-arguments': '直播会话参数无效', 'stream-limit': '已达到当前直播会话资源上限',
      'stream-not-found': '直播会话不存在', 'stream-cancelled': '直播会话已关闭', disposed: '直播会话服务已关闭' }[code])
  }
}
type Runtime = { view: StreamSessionView; revision: number; fallbackBufferGen: number; source: OpenStreamInput }
type AcquisitionPort = Pick<Acquisition, 'resolve' | 'switchQuality' | 'restart' | 'stop' | 'subscribe' | 'describe'>

/**
 * Pure monotonic buffer progress fields whose updates can be coalesced across the wall
 * without delaying structural, playback-state, error, URL, or metadata transitions.
 */
const PROGRESS_ONLY_BUFFER_KEYS: ReadonlySet<string> = new Set(['seconds', 'completeSegments'])
export const STREAM_PROGRESS_COALESCE_MS = 400

function isProgressOnlyBufferChange(previous: BufferState | null, next: BufferState): boolean {
  if (!previous) return false
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
  for (const key of keys) {
    if (PROGRESS_ONLY_BUFFER_KEYS.has(key)) continue
    const prevVal = (previous as unknown as Record<string, unknown>)[key]
    const nextVal = (next as unknown as Record<string, unknown>)[key]
    if (prevVal === nextVal) continue
    if (prevVal && nextVal && typeof prevVal === 'object' && typeof nextVal === 'object') {
      if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue
    }
    return false
  }
  return true
}

/** Extra streams share acquisition and capability routes, not synchronization state. */
export class StreamSessions {
  private readonly sessions = new Map<StreamId, Runtime>()
  private readonly listeners = new Set<(value: StreamSessionsSnapshot) => void>()
  private readonly release: () => void
  private readonly progressCoalesceMs: number
  private readonly platformHost?: PlatformHostRouter
  private progressTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  constructor(
    private readonly acquisition: AcquisitionPort,
    private readonly streamLimit: number | (() => number) = 16,
    private readonly id: () => string = () => `stream-${randomUUID().replaceAll('-', '')}`,
    options: { progressCoalesceMs?: number; platformHost?: PlatformHostRouter } = {},
  ) {
    if (!Number.isSafeInteger(this.maxExtraStreams()) || this.maxExtraStreams() < 0) throw new StreamSessionError('invalid-arguments')
    this.progressCoalesceMs = Math.max(0, Math.floor(options.progressCoalesceMs ?? STREAM_PROGRESS_COALESCE_MS))
    this.platformHost = options.platformHost
    this.release = acquisition.subscribe(state => {
      const session = this.sessions.get(state.role)
      if (!session) return
      const previousBuffer = session.view.buffer
      session.view.buffer = { ...state }
      let urgentMetaChanged = false
      if (session.view.phase === 'ready' && !session.view.switching && session.view.stream) {
        const current = session.view.stream
        const urlChanged = Boolean(state.url && state.url !== current.url)
        const meta = state.stream
        const metaChanged = Boolean(meta && (
          meta.quality !== current.quality
          || meta.videoCodec !== current.videoCodec
          || meta.audioCodec !== current.audioCodec
          || (meta.bufferGeneration !== undefined && meta.bufferGeneration !== current.bufferGeneration)
          || (meta.bufferRetainSeconds !== undefined && meta.bufferRetainSeconds !== current.bufferRetainSeconds)
          || (meta.qualities !== undefined && JSON.stringify(meta.qualities) !== JSON.stringify(current.qualities))
          || (meta.notes !== undefined && JSON.stringify(meta.notes) !== JSON.stringify(current.notes ?? []))
        ))
        if (urlChanged || metaChanged) {
          urgentMetaChanged = true
          const described = acquisition.describe(state.role)
          if (described) {
            session.view.stream = structuredClone(described)
            if (urlChanged || (described.bufferGeneration !== undefined && described.bufferGeneration !== session.view.bufferGeneration)) {
              session.view.bufferGeneration = described.bufferGeneration ?? ++session.fallbackBufferGen
            }
          } else if (meta) {
            session.view.stream = {
              ...current,
              ...(state.url ? { url: state.url } : {}),
              quality: meta.quality,
              videoCodec: meta.videoCodec,
              audioCodec: meta.audioCodec,
              ...(meta.qualities !== undefined ? { qualities: structuredClone(meta.qualities) } : {}),
              ...(meta.bufferGeneration !== undefined ? { bufferGeneration: meta.bufferGeneration } : {}),
              ...(meta.bufferRetainSeconds !== undefined ? { bufferRetainSeconds: meta.bufferRetainSeconds } : {}),
              ...(meta.notes !== undefined ? { notes: [...meta.notes] } : {}),
            }
            if (urlChanged || (meta.bufferGeneration !== undefined && meta.bufferGeneration !== session.view.bufferGeneration)) {
              session.view.bufferGeneration = meta.bufferGeneration ?? ++session.fallbackBufferGen
            }
          }
        }
      }
      if (!urgentMetaChanged && this.progressCoalesceMs > 0 && isProgressOnlyBufferChange(previousBuffer, state)) {
        this.scheduleProgressPublish()
      } else {
        this.publish()
      }
    })
  }
  snapshot(): StreamSessionsSnapshot {
    return structuredClone({ maxExtraStreams: this.maxExtraStreams(), sessions: [...this.sessions.values()].map(s => s.view) })
  }
  subscribe(listener: (value: StreamSessionsSnapshot) => void): () => void {
    if (!this.disposed) this.listeners.add(listener)
    listener(this.snapshot())
    return () => { this.listeners.delete(listener) }
  }
  refreshLimits(): void { if (!this.disposed) this.publish() }
  async open(raw: OpenStreamInput): Promise<StreamSessionView> {
    this.alive()
    const input = readOpenStream(raw, this.platformHost ? { platformHost: this.platformHost } : undefined)
    const limit = this.maxExtraStreams()
    if (limit > 0 && this.sessions.size >= limit) throw new StreamSessionError('stream-limit')
    const id = this.id()
    if (!isExtraStreamId(id) || this.sessions.has(id)) throw new StreamSessionError('invalid-arguments')
    const runtime: Runtime = {
      revision: 0,
      fallbackBufferGen: 0,
      source: structuredClone(input),
      view: {
        id,
        input: displayMediaInput(input.input),
        phase: 'opening',
        ...(input.retainSeconds !== undefined ? { retainSeconds: input.retainSeconds } : {}),
        stream: null,
        buffer: null,
        error: null,
      },
    }
    this.sessions.set(id, runtime)
    this.publish()
    return this.acquire(runtime, () => this.resolveFromSource(id, runtime.source))
  }
  async switchQuality(id: StreamId, quality: string, retainSeconds?: number): Promise<StreamSessionView> {
    this.alive()
    if (typeof quality !== 'string' || !quality || quality.length > 128) throw new StreamSessionError('invalid-arguments')
    if (retainSeconds !== undefined && !isValidBufferRetentionSeconds(retainSeconds)) throw new StreamSessionError('invalid-arguments')
    const runtime = this.require(id)
    const view = await this.acquire(
      runtime,
      () => retainSeconds !== undefined
        ? this.acquisition.switchQuality(id, quality, retainSeconds)
        : this.acquisition.switchQuality(id, quality),
      { preserveActive: true },
    )
    if (view.phase === 'ready' && !view.error) {
      runtime.source = {
        ...runtime.source,
        quality,
        ...(retainSeconds !== undefined ? { retainSeconds } : {}),
      }
      if (retainSeconds !== undefined) {
        runtime.view = { ...runtime.view, retainSeconds }
      }
    }
    return runtime.view
  }
  async restart(id: StreamId, options?: { excludeVideoCodecs?: readonly YouTubeLowBitrateCodec[]; retainSeconds?: number }): Promise<StreamSessionView> {
    this.alive()
    const runtime = this.require(id)
    const validatedExclusions = options?.excludeVideoCodecs !== undefined
      ? parseExcludeVideoCodecs(options.excludeVideoCodecs)
      : undefined
    if (validatedExclusions === null) throw new StreamSessionError('invalid-arguments')
    const retainSeconds = options?.retainSeconds
    if (retainSeconds !== undefined && !isValidBufferRetentionSeconds(retainSeconds)) throw new StreamSessionError('invalid-arguments')
    const mergedExclusions = mergeExcludeVideoCodecs(runtime.source.excludeVideoCodecs, validatedExclusions)
    if (mergedExclusions) {
      runtime.source = { ...runtime.source, excludeVideoCodecs: mergedExclusions }
    }
    if (retainSeconds !== undefined) {
      runtime.source = { ...runtime.source, retainSeconds }
      runtime.view = { ...runtime.view, retainSeconds }
    }
    const restartOptions = mergedExclusions || retainSeconds !== undefined
      ? {
          ...(mergedExclusions ? { excludeVideoCodecs: mergedExclusions } : {}),
          ...(retainSeconds !== undefined ? { retainSeconds } : {}),
        }
      : undefined
    return this.acquire(runtime, () => runtime.view.stream && this.acquisition.describe(id)
      ? (restartOptions ? this.acquisition.restart(id, restartOptions) : this.acquisition.restart(id))
      : this.resolveFromSource(id, runtime.source))
  }
  private resolveFromSource(id: StreamId, input: OpenStreamInput): Promise<ResolveResult> {
    if (input.retainSeconds !== undefined) {
      return this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive, input.direct, undefined, input.excludeVideoCodecs, input.preferHighestQuality, input.compactStream, input.retainSeconds)
    }
    if (input.compactStream !== undefined) {
      return this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive, input.direct, undefined, input.excludeVideoCodecs, input.preferHighestQuality, input.compactStream)
    }
    if (input.preferHighestQuality !== undefined) {
      return this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive, input.direct, undefined, input.excludeVideoCodecs, input.preferHighestQuality)
    }
    if (input.excludeVideoCodecs?.length) {
      return this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive, input.direct, undefined, input.excludeVideoCodecs)
    }
    return input.direct
      ? this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive, input.direct)
      : this.acquisition.resolve(input.input, input.platform, id, input.quality, input.preferAdaptive)
  }
  describe(id: StreamId): ResolvedStream | null {
    if (!isStreamId(id) || this.disposed) return null
    return this.acquisition.describe(id)
  }
  async close(id: StreamId): Promise<StreamSessionsSnapshot> {
    this.alive()
    const runtime = this.require(id)
    ++runtime.revision
    this.sessions.delete(id)
    this.publish()
    await this.acquisition.stop(id)
    return this.snapshot()
  }
  async closeAll(): Promise<void> {
    if (this.disposed || this.sessions.size === 0) return
    const ids = [...this.sessions.keys()]
    for (const runtime of this.sessions.values()) ++runtime.revision
    this.sessions.clear()
    this.publish()
    await Promise.allSettled(ids.map(id => this.acquisition.stop(id)))
  }
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearProgressTimer()
    this.release()
    const ids = [...this.sessions.keys()]
    for (const runtime of this.sessions.values()) ++runtime.revision
    this.sessions.clear()
    this.listeners.clear()
    await Promise.all(ids.map(id => this.acquisition.stop(id)))
  }
  private async acquire(runtime: Runtime, operation: () => Promise<ResolveResult>, options: { preserveActive?: boolean } = {}): Promise<StreamSessionView> {
    const preserveActive = Boolean(options.preserveActive && runtime.view.phase === 'ready' && runtime.view.stream)
    const revision = ++runtime.revision
    if (preserveActive) {
      runtime.view.switching = true
    } else {
      runtime.view.phase = 'opening'
      delete runtime.view.switching
    }
    runtime.view.error = null
    delete runtime.view.errorDetail
    this.publish()
    let result: ResolveResult
    try { result = sanitizedFailure(await operation()) }
    catch (error) {
      const failure = classifyNetworkFailure(error, 'resolve')
      result = sanitizedFailure({ ok: false, failure: { code: 'upstream-error', stage: failure.stage, reason: failure.code, message: failure.message, detail: failure.detail } })
    }
    if (this.disposed || this.sessions.get(runtime.view.id) !== runtime || runtime.revision !== revision) throw new StreamSessionError('stream-cancelled')
    delete runtime.view.switching
    if (result.ok) {
      const previous = runtime.view.stream
      const next = structuredClone(result.stream)
      const sameBuffer = preserveActive && previous !== null && (
        next.bufferGeneration !== undefined && runtime.view.bufferGeneration !== undefined
          ? next.bufferGeneration === runtime.view.bufferGeneration && next.url === previous.url
          : next.url === previous.url && next.kind === previous.kind && next.quality === previous.quality
      )
      runtime.view.stream = next
      runtime.view.phase = 'ready'
      if (!sameBuffer) {
        runtime.view.bufferGeneration = next.bufferGeneration ?? ++runtime.fallbackBufferGen
      }
    } else {
      const live = preserveActive ? this.acquisition.describe(runtime.view.id) : null
      const buffer = runtime.view.buffer
      const bufferDead = Boolean(
        buffer
        && (buffer.state === 'failed' || buffer.state === 'stopped')
        && (!buffer.url || !live || buffer.url === live.url),
      )
      if (preserveActive && live && !bufferDead) {
        // Keep the active healthy stream playing; surface switch probe failure as an alert only.
        runtime.view.stream = structuredClone(live)
        runtime.view.phase = 'ready'
        runtime.view.error = result.failure.message
        runtime.view.errorDetail = result.failure.detail
      } else {
        runtime.view.phase = 'failed'
        runtime.view.error = result.failure.message
        runtime.view.errorDetail = result.failure.detail
      }
    }
    this.publish()
    return structuredClone(runtime.view)
  }
  private require(id: StreamId): Runtime {
    if (!isExtraStreamId(id)) throw new StreamSessionError('invalid-arguments')
    const value = this.sessions.get(id)
    if (!value) throw new StreamSessionError('stream-not-found')
    return value
  }
  private maxExtraStreams(): number { return typeof this.streamLimit === 'function' ? this.streamLimit() : this.streamLimit }
  private alive(): void { if (this.disposed) throw new StreamSessionError('disposed') }
  private clearProgressTimer(): void {
    if (this.progressTimer !== null) {
      clearTimeout(this.progressTimer)
      this.progressTimer = null
    }
  }
  private scheduleProgressPublish(): void {
    if (this.disposed || this.listeners.size === 0 || this.progressTimer !== null) return
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null
      if (!this.disposed) this.publish()
    }, this.progressCoalesceMs)
  }
  private publish(): void {
    this.clearProgressTimer()
    if (this.disposed || this.listeners.size === 0) return
    for (const listener of this.listeners) { try { listener(this.snapshot()) } catch { /* Isolate renderer observers. */ } }
  }
}

function mergeExcludeVideoCodecs(
  first?: readonly YouTubeLowBitrateCodec[],
  second?: readonly YouTubeLowBitrateCodec[],
): YouTubeLowBitrateCodec[] | undefined {
  const merged = new Set<YouTubeLowBitrateCodec>([...(first ?? []), ...(second ?? [])])
  if (!merged.size) return undefined
  const ordered: YouTubeLowBitrateCodec[] = []
  if (merged.has('av1')) ordered.push('av1')
  if (merged.has('vp9')) ordered.push('vp9')
  return ordered
}

export function readOpenStream(
  raw: unknown,
  options?: { readonly platformHost?: PlatformHostRouter; readonly allowOpenPlatform?: boolean },
): OpenStreamInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new StreamSessionError('invalid-arguments')
  const value = raw as Record<string, unknown>
  const platformValid = value.platform === undefined
    || (typeof value.platform === 'string' && (
      BUILTIN_PLATFORM_KINDS.has(value.platform)
      || (isValidPluginPlatformId(value.platform) && (options?.allowOpenPlatform === true || options?.platformHost?.hasPlatform(value.platform) === true))
    ))
  if (Object.keys(value).some(k => !['input', 'platform', 'quality', 'preferAdaptive', 'preferHighestQuality', 'compactStream', 'retainSeconds', 'direct', 'excludeVideoCodecs'].includes(k))
    || typeof value.input !== 'string' || !value.input.trim() || value.input.length > MAX_MEDIA_INPUT_LENGTH
    || !platformValid
    || (value.quality !== undefined && (typeof value.quality !== 'string' || !value.quality || value.quality.length > 128))
    || (value.preferAdaptive !== undefined && typeof value.preferAdaptive !== 'boolean')
    || (value.preferHighestQuality !== undefined && typeof value.preferHighestQuality !== 'boolean')
    || (value.compactStream !== undefined && typeof value.compactStream !== 'boolean')
    || (value.retainSeconds !== undefined && !isValidBufferRetentionSeconds(value.retainSeconds))) throw new StreamSessionError('invalid-arguments')
  const excludeVideoCodecs = parseExcludeVideoCodecs(value.excludeVideoCodecs)
  if (excludeVideoCodecs === null) throw new StreamSessionError('invalid-arguments')
  const trimmed = value.input.trim()
  if (isRtmpScheme(trimmed) && (/[\x00-\x1f\x7f]/.test(value.input) || hasExplicitDirectHeaders(value.direct))) {
    throw new StreamSessionError('invalid-arguments')
  }
  const direct = validateDirectOptions(value.direct)
  if (direct === null) throw new StreamSessionError('invalid-arguments')
  const platform = value.platform as PlatformKind | undefined
  if (
    direct
    && detectPlatform(
      trimmed,
      platform,
      options?.platformHost,
      hasExplicitDirectHeaders(direct) ? { ignoreFallback: true } : undefined,
    ) !== 'direct'
  ) throw new StreamSessionError('invalid-arguments')
  return { input: trimmed, ...(platform ? { platform } : {}),
    ...(value.quality ? { quality: value.quality as string } : {}),
    ...(value.preferAdaptive !== undefined ? { preferAdaptive: value.preferAdaptive as boolean } : {}),
    ...(value.preferHighestQuality !== undefined ? { preferHighestQuality: value.preferHighestQuality as boolean } : {}),
    ...(value.compactStream !== undefined ? { compactStream: value.compactStream as boolean } : {}),
    ...(value.retainSeconds !== undefined ? { retainSeconds: value.retainSeconds as number } : {}),
    ...(direct ? { direct } : {}),
    ...(excludeVideoCodecs ? { excludeVideoCodecs } : {}) }
}
