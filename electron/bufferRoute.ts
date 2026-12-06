import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { isStreamId, type StreamId } from './streamIdentity'

export type BufferRole = StreamId

export interface LlhlsRouteState {
  canBlockReload: boolean
  lastSealedSn: number
  openSn: number
  openPartCount: number
}

export interface LlhlsRoutePartBacking {
  /** Backing sealed segment filename on disk once the parent GOP has been sealed. */
  segmentUri?: string
  byteOffset: number
  byteLength: number
}

interface BlockingWaiter {
  msn: number
  part: number | null
  resolve: (result: 'ready' | 'timeout' | 'cancelled' | 'aborted') => void
  timer: ReturnType<typeof setTimeout>
  cleanup: () => void
}

interface PartWaiter {
  filename: string
  resolve: (result: 'ready' | 'timeout' | 'cancelled' | 'aborted') => void
  timer: ReturnType<typeof setTimeout>
  cleanup: () => void
}

interface ActiveRole {
  generation: string
  roleDir: string
  directory: string
  playlist?: Uint8Array<ArrayBuffer>
  segments: Map<string, Uint8Array<ArrayBuffer>>
  segmentBytes: number
  parts: Map<string, LlhlsRoutePartBacking>
  llState?: LlhlsRouteState
  playlistWaiters: Set<BlockingWaiter>
  partWaiters: Set<PartWaiter>
}

interface BufferRouteFs {
  lstat: typeof lstat
  open: typeof open
  realpath: typeof realpath
}

export interface BufferRouteOptions {
  blockingReloadTimeoutMs?: number
  partPreloadTimeoutMs?: number
  maxBlockingWaitersPerRole?: number
  maxPartWaitersPerRole?: number
}

const defaultFs: BufferRouteFs = { lstat, open, realpath }
const TOKEN = /^[a-zA-Z0-9_-]{1,128}$/
const FILE = /^(?:index\.m3u8|segment_\d+_\d{9}\.(?:ts|m4s)|init_\d+\.mp4|part_\d+_\d+_\d+\.m4s)$/
const PART_FILE = /^part_(\d+)_(\d+)_(\d+)\.m4s$/
const QUERY_UINT = /^\d{1,12}$/
const MAX_CACHED_SEGMENT_BYTES = 16 * 1_048_576
const MAX_ROLE_SEGMENT_CACHE_BYTES = 32 * 1_048_576
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
const DEFAULT_BLOCKING_RELOAD_TIMEOUT_MS = 4_000
const DEFAULT_PART_PRELOAD_TIMEOUT_MS = 3_000
const DEFAULT_MAX_BLOCKING_WAITERS = 8
const DEFAULT_MAX_PART_WAITERS = 8
const MAX_BLOCKING_MSN_AHEAD = 2
const MAX_BLOCKING_PART_INDEX = 64
const utf8Encoder = new TextEncoder()

/** A capability route for published files in the current session only. */
export class BufferRoute {
  private readonly roles = new Map<BufferRole, ActiveRole>()
  private readonly blockingTimeoutMs: number
  private readonly partPreloadTimeoutMs: number
  private readonly maxBlockingWaiters: number
  private readonly maxPartWaiters: number

  constructor(
    private readonly sessionId: string,
    private readonly sessionRoot: string,
    private readonly fsOps: BufferRouteFs = defaultFs,
    private readonly trustedRoot?: string,
    options: BufferRouteOptions = {},
  ) {
    if (!TOKEN.test(sessionId)) throw new Error('invalid buffer session')
    this.blockingTimeoutMs = options.blockingReloadTimeoutMs ?? DEFAULT_BLOCKING_RELOAD_TIMEOUT_MS
    this.partPreloadTimeoutMs = options.partPreloadTimeoutMs ?? DEFAULT_PART_PRELOAD_TIMEOUT_MS
    this.maxBlockingWaiters = options.maxBlockingWaitersPerRole ?? DEFAULT_MAX_BLOCKING_WAITERS
    this.maxPartWaiters = options.maxPartWaitersPerRole ?? DEFAULT_MAX_PART_WAITERS
  }

  activate(role: BufferRole, generation: string, directory: string): string {
    const roleDir = path.resolve(this.sessionRoot, role)
    const resolved = path.resolve(directory)
    const nested = path.dirname(resolved) === roleDir && TOKEN.test(path.basename(resolved))
    if (!isStreamId(role) || !TOKEN.test(generation) || (resolved !== roleDir && !nested)) {
      throw new Error('invalid buffer directory')
    }
    const previous = this.roles.get(role)
    if (previous) this.drainWaiters(previous, 'cancelled')
    this.roles.set(role, {
      generation,
      roleDir,
      directory: resolved,
      segments: new Map(),
      segmentBytes: 0,
      parts: new Map(),
      playlistWaiters: new Set(),
      partWaiters: new Set(),
    })
    return `app://app/buffer/${this.sessionId}/${role}/${generation}/index.m3u8`
  }

  setPlaylist(role: BufferRole, generation: string, content: string, llState?: LlhlsRouteState): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation) return
    active.playlist = utf8Encoder.encode(content)
    if (llState !== undefined) {
      active.llState = { ...llState }
    } else {
      active.llState = undefined
    }
    this.wakeSatisfiedPlaylistWaiters(active)
  }

  setSegment(role: BufferRole, generation: string, filename: string, bytes: Uint8Array<ArrayBuffer>): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation || !FILE.test(filename) || filename === 'index.m3u8') return
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CACHED_SEGMENT_BYTES) return
    const previous = active.segments.get(filename)
    if (previous) {
      active.segmentBytes -= previous.byteLength
      active.segments.delete(filename)
    }
    active.segments.set(filename, bytes)
    active.segmentBytes += bytes.byteLength
    this.trimSegmentCache(active)
  }

  /**
   * Register a published LL-HLS partial segment in the route table and RAM cache,
   * waking any preload-hint waiters for that exact part URI.
   */
  setPart(
    role: BufferRole,
    generation: string,
    filename: string,
    backing: LlhlsRoutePartBacking,
    bytes?: Uint8Array<ArrayBuffer>,
  ): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation || !PART_FILE.test(filename)) return
    active.parts.set(filename, { ...backing })
    const maxPartBytes = backing.segmentUri === undefined ? MAX_ROLE_SEGMENT_CACHE_BYTES : MAX_CACHED_SEGMENT_BYTES
    if (bytes && bytes.byteLength > 0 && bytes.byteLength <= maxPartBytes) {
      const previous = active.segments.get(filename)
      if (previous) {
        active.segmentBytes -= previous.byteLength
        active.segments.delete(filename)
      }
      active.segments.set(filename, bytes)
      active.segmentBytes += bytes.byteLength
      this.trimSegmentCache(active)
    }
    this.wakePartWaiters(active, filename)
  }

  /** Update backing sealed segment filename for parts once their parent GOP seals on disk. */
  bindSealedParts(role: BufferRole, generation: string, segmentUri: string, partFilenames: readonly string[]): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation) return
    for (const filename of partFilenames) {
      const existing = active.parts.get(filename)
      if (existing) existing.segmentUri = segmentUri
    }
    this.trimSegmentCache(active)
  }

  /** Remove expired part registrations that are no longer referenced by the published LL-HLS playlist. */
  evictParts(role: BufferRole, generation: string, partFilenames: readonly string[]): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation) return
    for (const filename of partFilenames) {
      active.parts.delete(filename)
      this.evictSegment(role, generation, filename)
    }
  }

  evictSegment(role: BufferRole, generation: string, filename: string): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation) return
    const existing = active.segments.get(filename)
    if (!existing) return
    active.segments.delete(filename)
    active.segmentBytes = Math.max(0, active.segmentBytes - existing.byteLength)
  }

  /** Count currently parked blocking-reload + preload-hint waiters (for diagnostics & tests). */
  activeWaiterCount(role?: BufferRole): number {
    if (role !== undefined) {
      const active = this.roles.get(role)
      return active ? active.playlistWaiters.size + active.partWaiters.size : 0
    }
    let total = 0
    for (const active of this.roles.values()) {
      total += active.playlistWaiters.size + active.partWaiters.size
    }
    return total
  }

  deactivate(role: BufferRole): void {
    const existing = this.roles.get(role)
    if (existing) this.drainWaiters(existing, 'cancelled')
    this.roles.delete(role)
  }

  clear(): void {
    for (const active of this.roles.values()) {
      this.drainWaiters(active, 'cancelled')
    }
    this.roles.clear()
  }

  private trimSegmentCache(active: ActiveRole): void {
    while (active.segmentBytes > MAX_ROLE_SEGMENT_CACHE_BYTES && active.segments.size > 1) {
      // Only evict entries that have a disk-backed fallback (sealed segments or sealed parts).
      // Never evict active init segments or unsealed parts without a segmentUri, because an
      // unsealed part's RAM buffer is its sole servable copy while still published in index.m3u8;
      // once the parent GOP seals (bounded by LlhlsSegmenter's 64 MiB/18s cap), bindSealedParts()
      // attaches segmentUri and re-runs trimSegmentCache() to reclaim back down to 32 MiB.
      let victim: string | undefined
      for (const name of active.segments.keys()) {
        if (name.startsWith('init_')) continue
        const part = active.parts.get(name)
        if (part && part.segmentUri === undefined) continue
        victim = name
        break
      }
      if (!victim) break
      const removed = active.segments.get(victim)!
      active.segments.delete(victim)
      active.segmentBytes = Math.max(0, active.segmentBytes - removed.byteLength)
    }
  }

  private isBlockingTargetSatisfied(llState: LlhlsRouteState | undefined, msn: number, part: number | null): boolean {
    if (!llState || !llState.canBlockReload) return false
    if (llState.lastSealedSn > 0 && msn <= llState.lastSealedSn) return true
    if (msn === llState.openSn && part !== null && llState.openPartCount > part) return true
    return false
  }

  private wakeSatisfiedPlaylistWaiters(active: ActiveRole): void {
    if (active.playlistWaiters.size === 0) return
    for (const waiter of [...active.playlistWaiters]) {
      if (!active.llState?.canBlockReload) {
        waiter.cleanup()
        waiter.resolve('cancelled')
      } else if (this.isBlockingTargetSatisfied(active.llState, waiter.msn, waiter.part)) {
        waiter.cleanup()
        waiter.resolve('ready')
      }
    }
  }

  private wakePartWaiters(active: ActiveRole, filename: string): void {
    if (active.partWaiters.size === 0) return
    for (const waiter of [...active.partWaiters]) {
      if (waiter.filename === filename) {
        waiter.cleanup()
        waiter.resolve('ready')
      }
    }
  }

  private drainWaiters(active: ActiveRole, result: 'cancelled' | 'timeout'): void {
    for (const waiter of [...active.playlistWaiters]) {
      waiter.cleanup()
      waiter.resolve(result)
    }
    for (const waiter of [...active.partWaiters]) {
      waiter.cleanup()
      waiter.resolve(result)
    }
  }

  private waitForPlaylistTarget(
    active: ActiveRole,
    msn: number,
    part: number | null,
    signal: AbortSignal,
  ): Promise<'ready' | 'timeout' | 'cancelled' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted')
    if (this.isBlockingTargetSatisfied(active.llState, msn, part)) return Promise.resolve('ready')

    // Cap per-role blocking waiters because Electron protocol.handle does not always propagate renderer fetch aborts.
    while (active.playlistWaiters.size >= this.maxBlockingWaiters) {
      const oldest = active.playlistWaiters.values().next().value
      if (!oldest) break
      oldest.cleanup()
      oldest.resolve('timeout')
    }

    return new Promise(resolve => {
      const onAbort = () => {
        waiter.cleanup()
        resolve('aborted')
      }
      const waiter: BlockingWaiter = {
        msn,
        part,
        resolve,
        timer: setTimeout(() => {
          waiter.cleanup()
          resolve('timeout')
        }, this.blockingTimeoutMs),
        cleanup: () => {
          clearTimeout(waiter.timer)
          signal.removeEventListener('abort', onAbort)
          active.playlistWaiters.delete(waiter)
        },
      }
      active.playlistWaiters.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private waitForPreloadPart(
    active: ActiveRole,
    filename: string,
    signal: AbortSignal,
  ): Promise<'ready' | 'timeout' | 'cancelled' | 'aborted'> {
    if (signal.aborted) return Promise.resolve('aborted')
    if (active.parts.has(filename)) return Promise.resolve('ready')

    while (active.partWaiters.size >= this.maxPartWaiters) {
      const oldest = active.partWaiters.values().next().value
      if (!oldest) break
      oldest.cleanup()
      oldest.resolve('timeout')
    }

    return new Promise(resolve => {
      const onAbort = () => {
        waiter.cleanup()
        resolve('aborted')
      }
      const waiter: PartWaiter = {
        filename,
        resolve,
        timer: setTimeout(() => {
          waiter.cleanup()
          resolve('timeout')
        }, this.partPreloadTimeoutMs),
        cleanup: () => {
          clearTimeout(waiter.timer)
          signal.removeEventListener('abort', onAbort)
          active.partWaiters.delete(waiter)
        },
      }
      active.partWaiters.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Verify `trustedRoot` (when supplied), `sessionRoot`, and every directory segment up to
   * `directory` sequentially (non-symlink, canonical parent match, strict containment) so
   * neither parent-directory redirection (`<userDataDir>/buffer`) nor parallel lstat/realpath
   * races can slip through.
   */
  async verifyDirectory(directory: string): Promise<{ sessionRoot: string; directory: string } | null> {
    const resolvedSession = path.resolve(this.sessionRoot)
    const resolvedDir = path.resolve(directory)
    if (!inside(resolvedSession, resolvedDir)) return null
    try {
      let current: string
      let sessionReal: string
      if (this.trustedRoot) {
        const resolvedTrust = path.resolve(this.trustedRoot)
        if (!inside(resolvedTrust, resolvedSession)) return null
        const trustParent = await this.fsOps.realpath(path.dirname(resolvedTrust))
        const trustInfo = await this.fsOps.lstat(resolvedTrust)
        if (!trustInfo.isDirectory() || trustInfo.isSymbolicLink()) return null
        const trustReal = await this.fsOps.realpath(resolvedTrust)
        if (path.relative(path.join(trustParent, path.basename(resolvedTrust)), trustReal) !== '') return null
        const sessionRel = path.relative(resolvedTrust, resolvedSession)
        if (!sessionRel || sessionRel.startsWith('..') || path.isAbsolute(sessionRel)) return null
        current = trustReal
        for (const part of sessionRel.split(path.sep)) {
          const next = path.join(current, part)
          const partInfo = await this.fsOps.lstat(next)
          if (!partInfo.isDirectory() || partInfo.isSymbolicLink()) return null
          const realNext = await this.fsOps.realpath(next)
          if (path.relative(path.join(current, part), realNext) !== '' || !inside(current, realNext)) return null
          current = realNext
        }
        sessionReal = current
      } else {
        const parentReal = await this.fsOps.realpath(path.dirname(resolvedSession))
        const sessionInfo = await this.fsOps.lstat(resolvedSession)
        if (!sessionInfo.isDirectory() || sessionInfo.isSymbolicLink()) return null
        sessionReal = await this.fsOps.realpath(resolvedSession)
        if (path.relative(path.join(parentReal, path.basename(resolvedSession)), sessionReal) !== '') return null
        current = sessionReal
      }
      const rel = path.relative(resolvedSession, resolvedDir)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
      for (const part of rel.split(path.sep)) {
        const next = path.join(current, part)
        const partInfo = await this.fsOps.lstat(next)
        if (!partInfo.isDirectory() || partInfo.isSymbolicLink()) return null
        const realNext = await this.fsOps.realpath(next)
        if (path.relative(path.join(current, part), realNext) !== '' || !inside(current, realNext)) return null
        current = realNext
      }
      return { sessionRoot: sessionReal, directory: current }
    } catch {
      return null
    }
  }

  /**
   * Read an immutable buffer file for RAM hot-cache warming with full pre-open and post-open
   * directory-chain, symlink, O_NOFOLLOW, inode, and byte-limit verification matching `handle()`.
   */
  async readVerifiedFile(directory: string, filename: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!FILE.test(filename) || filename === 'index.m3u8' || PART_FILE.test(filename)) return null
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const base = await this.verifyDirectory(directory)
      if (!base) return null
      const candidate = path.join(base.directory, filename)
      if (!inside(base.directory, candidate) || path.relative(base.directory, path.dirname(candidate)) !== '') return null
      const preInfo = await this.fsOps.lstat(candidate, { bigint: true })
      if (preInfo.isSymbolicLink() || !preInfo.isFile()) return null
      const preReal = await this.fsOps.realpath(candidate)
      if (path.relative(base.directory, path.dirname(preReal)) !== '' || !inside(base.directory, preReal)) return null
      const preSize = Number(preInfo.size)
      if (!Number.isSafeInteger(preSize) || preSize <= 0 || preSize > maxBytes) return null
      handle = await this.fsOps.open(preReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const openedInfo = await handle.stat({ bigint: true })
      const postBase = await this.verifyDirectory(directory)
      const postInfo = await this.fsOps.lstat(preReal, { bigint: true })
      const postReal = await this.fsOps.realpath(preReal)
      const sameIdentity = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
        (a.ino === 0n && b.ino === 0n) || (a.dev === b.dev && a.ino === b.ino)
      if (
        !postBase
        || path.relative(base.directory, postBase.directory) !== ''
        || !openedInfo.isFile()
        || postInfo.isSymbolicLink()
        || !postInfo.isFile()
        || path.relative(postBase.directory, path.dirname(postReal)) !== ''
        || !inside(postBase.directory, postReal)
        || !sameIdentity(openedInfo, preInfo)
        || !sameIdentity(openedInfo, postInfo)
      ) {
        return null
      }
      const size = Number(openedInfo.size)
      if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes) return null
      const bytes = new Uint8Array(new ArrayBuffer(size))
      let offset = 0
      while (offset < size) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset <= 0 || offset > maxBytes) return null
      return offset === size ? bytes : bytes.slice(0, offset)
    } catch {
      return null
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  private async verifyBase(active: ActiveRole): Promise<{ sessionRoot: string; directory: string } | null> {
    return this.verifyDirectory(active.directory)
  }

  async handle(request: Request): Promise<Response> {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
    let url: URL
    try { url = new URL(request.url) } catch { return new Response(null, { status: 403 }) }
    if (url.protocol !== 'app:' || url.hostname !== 'app' || url.port || url.username || url.password || url.hash) {
      return new Response(null, { status: 403 })
    }
    const parts = url.pathname.split('/')
    if (parts.length !== 6 || parts[1] !== 'buffer' || parts[2] !== this.sessionId || !isStreamId(parts[3]) || !FILE.test(parts[5]!)) {
      return url.search ? new Response(null, { status: 403 }) : new Response(null, { status: 404 })
    }
    const filePart = parts[5]!
    const llQuery = parseLlHlsQuery(url.search)
    if (llQuery === 'invalid' || (llQuery !== null && filePart !== 'index.m3u8')) {
      return new Response(null, { status: 403 })
    }

    const role = parts[3] as BufferRole
    const active = this.roles.get(role)
    if (!active || parts[4] !== active.generation) return new Response(null, { status: 404 })
    const candidate = path.resolve(active.directory, filePart)
    if (!inside(active.directory, candidate)) return new Response(null, { status: 403 })

    // Handle LL-HLS blocking playlist reload directives (`_HLS_msn` and optional `_HLS_part`) strictly on `index.m3u8`.
    if (filePart === 'index.m3u8' && llQuery !== null) {
      if (!active.llState?.canBlockReload) return new Response(null, { status: 400 })
      const horizonSn = active.llState.openSn + MAX_BLOCKING_MSN_AHEAD
      if (llQuery.msn > horizonSn || (llQuery.part !== null && llQuery.part > MAX_BLOCKING_PART_INDEX)) {
        return new Response(null, { status: 400 })
      }
      if (request.method === 'GET' && !this.isBlockingTargetSatisfied(active.llState, llQuery.msn, llQuery.part)) {
        const outcome = await this.waitForPlaylistTarget(active, llQuery.msn, llQuery.part, request.signal)
        if (outcome === 'aborted' || request.signal.aborted) return new Response(null, { status: 499 })
        if (outcome === 'cancelled' || this.roles.get(role) !== active) return new Response(null, { status: 404 })
      }
    }

    // Handle logical LL-HLS partial segment URIs (`part_<run>_<seq>_<partIdx>.m4s`).
    const partMatch = PART_FILE.exec(filePart)
    if (partMatch) {
      let backing = active.parts.get(filePart)
      if (!backing && request.method === 'GET' && active.llState?.canBlockReload) {
        const reqSn = Number(partMatch[2])
        const reqPart = Number(partMatch[3])
        const eligiblePreload = (reqSn === active.llState.openSn && reqPart <= active.llState.openPartCount + 1)
          || (reqSn === active.llState.openSn + 1 && reqPart === 0)
        if (eligiblePreload && reqPart <= MAX_BLOCKING_PART_INDEX) {
          const outcome = await this.waitForPreloadPart(active, filePart, request.signal)
          if (outcome === 'aborted' || request.signal.aborted) return new Response(null, { status: 499 })
          if (outcome === 'cancelled' || this.roles.get(role) !== active) return new Response(null, { status: 404 })
          backing = active.parts.get(filePart)
        }
      }
      const cachedPart = active.segments.get(filePart)
      if (cachedPart !== undefined) {
        const base = await this.verifyBase(active)
        if (!base) return new Response(null, { status: 403 })
        if (this.roles.get(role) !== active) return new Response(null, { status: 404 })
        return serveMemoryBytes(request, cachedPart, 'video/mp4')
      }
      if (!backing || !backing.segmentUri) {
        return new Response(null, { status: 404 })
      }
      return await this.serveVerifiedDiskFile(request, role, active, backing.segmentUri, {
        offset: backing.byteOffset,
        length: backing.byteLength,
      })
    }

    // Serve published playlists and hot sealed segments directly from memory after
    // directory verification to avoid Windows file-lock retries and AV scan stalls.
    const cachedBytes = filePart === 'index.m3u8' ? active.playlist : active.segments.get(filePart)
    if (cachedBytes !== undefined) {
      const base = await this.verifyBase(active)
      if (!base) return new Response(null, { status: 403 })
      if (this.roles.get(role) !== active) return new Response(null, { status: 404 })
      const contentType = filePart === 'index.m3u8'
        ? 'application/vnd.apple.mpegurl'
        : filePart.endsWith('.ts') ? 'video/mp2t' : 'video/mp4'
      const extraHeaders = filePart === 'index.m3u8' && active.llState?.canBlockReload
        ? { 'x-fy1-llhls': '1' }
        : undefined
      return serveMemoryBytes(request, cachedBytes, contentType, extraHeaders)
    }

    return await this.serveVerifiedDiskFile(request, role, active, filePart)
  }

  private async serveVerifiedDiskFile(
    request: Request,
    role: BufferRole,
    active: ActiveRole,
    filePart: string,
    subSlice?: { offset: number; length: number },
  ): Promise<Response> {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const maxAttempts = filePart === 'index.m3u8' ? 2 : 1
      let info!: Awaited<ReturnType<Awaited<ReturnType<typeof open>>['stat']>>
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const base = await this.verifyBase(active)
        if (!base) return new Response(null, { status: 403 })
        const target = path.join(base.directory, filePart)
        if (!inside(base.directory, target)) return new Response(null, { status: 403 })
        const [filename, preInfo] = await Promise.all([this.fsOps.realpath(target), this.fsOps.lstat(target, { bigint: true })])
        if (preInfo.isSymbolicLink() || !preInfo.isFile()
          || path.relative(base.directory, path.dirname(filename)) !== ''
          || !inside(base.directory, filename)) return new Response(null, { status: 403 })
        if (this.roles.get(role) !== active) return new Response(null, { status: 404 })
        handle = await this.fsOps.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        const [openedInfo, postBase, postReal] = await Promise.all([
          handle.stat({ bigint: true }),
          this.verifyBase(active),
          this.fsOps.realpath(filename),
        ])
        const postInfo = await this.fsOps.lstat(postReal, { bigint: true })
        const pathSafe = Boolean(
          postBase
          && path.relative(base.directory, postBase.directory) === ''
          && !postInfo.isSymbolicLink()
          && postInfo.isFile()
          && path.relative(postBase.directory, path.dirname(postReal)) === ''
          && inside(postBase.directory, postReal),
        )
        if (!pathSafe) {
          await handle.close()
          handle = undefined
          return new Response(null, { status: 403 })
        }
        const sameFileIdentity = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
          (a.ino === 0n && b.ino === 0n) || (a.dev === b.dev && a.ino === b.ino)
        const identityOk = filePart === 'index.m3u8'
          ? sameFileIdentity(openedInfo, preInfo) || sameFileIdentity(openedInfo, postInfo)
          : sameFileIdentity(openedInfo, preInfo) && sameFileIdentity(openedInfo, postInfo)
        if (identityOk) {
          info = openedInfo
          break
        }
        await handle.close()
        handle = undefined
        if (attempt + 1 >= maxAttempts) return new Response(null, { status: 403 })
      }
      if (!handle || !info.isFile() || this.roles.get(role) !== active) { await handle?.close(); return new Response(null, { status: 404 }) }
      const fileSize = Number(info.size)
      if (filePart === 'index.m3u8') {
        if (fileSize > MAX_PLAYLIST_BYTES) { await handle.close(); return new Response(null, { status: 413 }) }
        const bytes = await readAllAndClose(handle, fileSize)
        handle = undefined
        return bufferedResponse(request, bytes, 'application/vnd.apple.mpegurl')
      }

      const sliceBase = subSlice ? subSlice.offset : 0
      const logicalSize = subSlice ? subSlice.length : fileSize
      if (
        !Number.isSafeInteger(sliceBase)
        || !Number.isSafeInteger(logicalSize)
        || sliceBase < 0
        || logicalSize < 0
        || sliceBase + logicalSize > fileSize
      ) {
        await handle.close()
        return new Response(null, { status: 404 })
      }

      const headers = new Headers({
        'content-type': filePart.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
      })
      const range = parseRange(request.headers.get('range'), logicalSize)
      if (range === false) { await handle.close(); headers.set('content-range', `bytes */${logicalSize}`); return new Response(null, { status: 416, headers }) }
      const relStart = range?.start ?? 0
      const relEnd = range?.end ?? logicalSize - 1
      headers.set('content-length', String(Math.max(0, relEnd - relStart + 1)))
      if (range) headers.set('content-range', `bytes ${relStart}-${relEnd}/${logicalSize}`)
      const status = range ? 206 : 200
      if (request.method === 'HEAD' || logicalSize === 0 || request.signal.aborted) { await handle.close(); return new Response(null, { status, headers }) }
      const stream = handle.createReadStream({ start: sliceBase + relStart, end: sliceBase + relEnd, autoClose: true })
      const abort = () => stream.destroy()
      request.signal.addEventListener('abort', abort, { once: true })
      stream.once('close', () => request.signal.removeEventListener('abort', abort))
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array<ArrayBuffer>>, { status, headers })
    } catch {
      await handle?.close().catch(() => {})
      return new Response(null, { status: 404 })
    }
  }
}

function parseLlHlsQuery(search: string): { msn: number; part: number | null } | null | 'invalid' {
  if (!search) return null
  if (!search.startsWith('?')) return 'invalid'
  const raw = search.slice(1)
  if (!raw) return 'invalid'
  const pairs = raw.split('&')
  if (pairs.length > 2) return 'invalid'
  let msn: number | undefined
  let part: number | undefined
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0 || pair.indexOf('=', eq + 1) !== -1) return 'invalid'
    const key = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    if (!QUERY_UINT.test(value)) return 'invalid'
    const num = Number(value)
    if (!Number.isSafeInteger(num) || num < 0) return 'invalid'
    if (key === '_HLS_msn') {
      if (msn !== undefined) return 'invalid'
      msn = num
    } else if (key === '_HLS_part') {
      if (part !== undefined) return 'invalid'
      part = num
    } else {
      return 'invalid'
    }
  }
  if (msn === undefined) return 'invalid'
  return { msn, part: part ?? null }
}

function serveMemoryBytes(
  request: Request,
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'content-type': contentType,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
    ...(extraHeaders ?? {}),
  })
  const range = parseRange(request.headers.get('range'), bytes.byteLength)
  if (range === false) { headers.set('content-range', `bytes */${bytes.byteLength}`); return new Response(null, { status: 416, headers }) }
  const start = range?.start ?? 0
  const end = range?.end ?? bytes.byteLength - 1
  headers.set('content-length', String(Math.max(0, end - start + 1)))
  if (range) headers.set('content-range', `bytes ${start}-${end}/${bytes.byteLength}`)
  const status = range ? 206 : 200
  if (request.method === 'HEAD' || bytes.byteLength === 0 || request.signal.aborted) return new Response(null, { status, headers })
  return new Response(bytes.subarray(start, end + 1), { status, headers })
}

async function readAllAndClose(handle: Awaited<ReturnType<typeof open>>, expectedSize: number): Promise<Buffer> {
  try {
    const buffer = Buffer.allocUnsafe(expectedSize)
    let offset = 0
    while (offset < expectedSize) {
      const { bytesRead } = await handle.read(buffer, offset, expectedSize - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    return offset === expectedSize ? buffer : buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

function bufferedResponse(request: Request, bytes: Uint8Array, contentType: string): Response {
  const headers = new Headers({
    'content-type': contentType,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
  })
  const range = parseRange(request.headers.get('range'), bytes.byteLength)
  if (range === false) {
    headers.set('content-range', `bytes */${bytes.byteLength}`)
    return new Response(null, { status: 416, headers })
  }
  const start = range?.start ?? 0
  const end = range?.end ?? bytes.byteLength - 1
  const slice = bytes.byteLength === 0 ? Buffer.alloc(0) : bytes.subarray(start, end + 1)
  headers.set('content-length', String(slice.byteLength))
  if (range) headers.set('content-range', `bytes ${start}-${end}/${bytes.byteLength}`)
  const status = range ? 206 : 200
  if (request.method === 'HEAD' || slice.byteLength === 0 || request.signal.aborted) {
    return new Response(null, { status, headers })
  }
  return new Response(new Uint8Array(slice), { status, headers })
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
function parseRange(value: string | null, length: number): { start: number; end: number } | false | null {
  if (value === null) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2]) || length === 0) return false
  if (!match[1]) {
    const suffix = Number(match[2])
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, length - suffix), end: length - 1 } : false
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : length - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= length || start > end) return false
  return { start, end: Math.min(end, length - 1) }
}
