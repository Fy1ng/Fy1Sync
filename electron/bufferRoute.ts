import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { isStreamId, type StreamId } from './streamIdentity'

export type BufferRole = StreamId
interface ActiveRole {
  generation: string
  roleDir: string
  directory: string
  playlist?: Uint8Array<ArrayBuffer>
  segments: Map<string, Uint8Array<ArrayBuffer>>
  segmentBytes: number
}
interface BufferRouteFs {
  lstat: typeof lstat
  open: typeof open
  realpath: typeof realpath
}
const defaultFs: BufferRouteFs = { lstat, open, realpath }
const TOKEN = /^[a-zA-Z0-9_-]{1,128}$/
const FILE = /^(?:index\.m3u8|segment_\d+_\d{9}\.(?:ts|m4s)|init_\d+\.mp4)$/
const MAX_CACHED_SEGMENT_BYTES = 16 * 1_048_576
const MAX_ROLE_SEGMENT_CACHE_BYTES = 32 * 1_048_576
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
const utf8Encoder = new TextEncoder()

/** A capability route for published files in the current session only. */
export class BufferRoute {
  private readonly roles = new Map<BufferRole, ActiveRole>()
  constructor(
    private readonly sessionId: string,
    private readonly sessionRoot: string,
    private readonly fsOps: BufferRouteFs = defaultFs,
  ) {
    if (!TOKEN.test(sessionId)) throw new Error('invalid buffer session')
  }
  activate(role: BufferRole, generation: string, directory: string): string {
    const roleDir = path.resolve(this.sessionRoot, role)
    const resolved = path.resolve(directory)
    const nested = path.dirname(resolved) === roleDir && TOKEN.test(path.basename(resolved))
    if (!isStreamId(role) || !TOKEN.test(generation) || (resolved !== roleDir && !nested)) {
      throw new Error('invalid buffer directory')
    }
    this.roles.set(role, { generation, roleDir, directory: resolved, segments: new Map(), segmentBytes: 0 })
    return `app://app/buffer/${this.sessionId}/${role}/${generation}/index.m3u8`
  }
  setPlaylist(role: BufferRole, generation: string, content: string): void {
    const active = this.roles.get(role)
    if (!active || active.generation !== generation) return
    active.playlist = utf8Encoder.encode(content)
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
    while (active.segmentBytes > MAX_ROLE_SEGMENT_CACHE_BYTES && active.segments.size > 1) {
      const oldest = active.segments.keys().next().value!
      // Keep init segments pinned ahead of older media chunks when evicting.
      let victim = oldest
      if (victim.startsWith('init_')) {
        const candidate = [...active.segments.keys()].find(name => !name.startsWith('init_'))
        if (candidate) victim = candidate
      }
      const removed = active.segments.get(victim)!
      active.segments.delete(victim)
      active.segmentBytes = Math.max(0, active.segmentBytes - removed.byteLength)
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
  deactivate(role: BufferRole): void { this.roles.delete(role) }
  clear(): void { this.roles.clear() }

  private async verifyBase(active: ActiveRole): Promise<{ sessionRoot: string; directory: string } | null> {
    const resolvedSession = path.resolve(this.sessionRoot)
    const nested = active.directory !== active.roleDir
    try {
      const [sessionInfo, sessionRoot, parent, roleInfo, roleDir, nestedInfo, nestedDir] = await Promise.all([
        this.fsOps.lstat(resolvedSession), this.fsOps.realpath(resolvedSession), this.fsOps.realpath(path.dirname(resolvedSession)),
        this.fsOps.lstat(active.roleDir), this.fsOps.realpath(active.roleDir),
        ...(nested ? [this.fsOps.lstat(active.directory), this.fsOps.realpath(active.directory)] as const : []),
      ])
      // A system parent may have an alias (macOS /var), but the session, role and generation must be real directories.
      if (!sessionInfo.isDirectory() || sessionInfo.isSymbolicLink()
        || path.relative(path.join(parent, path.basename(resolvedSession)), sessionRoot) !== '') return null
      if (!roleInfo.isDirectory() || roleInfo.isSymbolicLink()
        || path.relative(path.join(sessionRoot, path.basename(active.roleDir)), roleDir) !== ''
        || !inside(sessionRoot, roleDir)) return null
      if (!nested) return { sessionRoot, directory: roleDir }
      if (!nestedInfo || !nestedDir || !nestedInfo.isDirectory() || nestedInfo.isSymbolicLink()
        || path.relative(path.join(roleDir, path.basename(active.directory)), nestedDir) !== ''
        || !inside(roleDir, nestedDir)) return null
      return { sessionRoot, directory: nestedDir }
    } catch {
      return null
    }
  }

  async handle(request: Request): Promise<Response> {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
    let url: URL
    try { url = new URL(request.url) } catch { return new Response(null, { status: 403 }) }
    if (url.protocol !== 'app:' || url.hostname !== 'app' || url.port || url.username || url.password || url.search || url.hash) return new Response(null, { status: 403 })
    const parts = url.pathname.split('/')
    if (parts.length !== 6 || parts[1] !== 'buffer' || parts[2] !== this.sessionId || !isStreamId(parts[3]) || !FILE.test(parts[5]!)) return new Response(null, { status: 404 })
    const role = parts[3] as BufferRole
    const active = this.roles.get(role)
    if (!active || parts[4] !== active.generation) return new Response(null, { status: 404 })
    const filePart = parts[5]!
    const candidate = path.resolve(active.directory, filePart)
    if (!inside(active.directory, candidate)) return new Response(null, { status: 403 })
    // Serve published playlists and hot sealed segments directly from memory after
    // directory verification to avoid Windows file-lock retries and AV scan stalls.
    const cachedBytes = parts[5] === 'index.m3u8' ? active.playlist : active.segments.get(parts[5]!)
    if (cachedBytes !== undefined) {
      const base = await this.verifyBase(active)
      if (!base) return new Response(null, { status: 403 })
      if (this.roles.get(role) !== active) return new Response(null, { status: 404 })
      const bytes = cachedBytes
      const headers = new Headers({
        'content-type': parts[5] === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : parts[5]!.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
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
        // index.m3u8 is atomically replaced via rename() by BufferManager: an in-flight read opened
        // right before or right after rename() legitimately matches preInfo or postInfo respectively;
        // if a single request spans two back-to-back legitimate renames (A -> B -> C), retry once.
        // Immutable media/init segments allow zero retries and must match both preInfo and postInfo.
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
      const size = Number(info.size)
      // Read tiny HLS playlists in one shot and close the handle immediately to avoid Windows
      // file-sharing locks against atomic playlist replacement.
      if (filePart === 'index.m3u8') {
        if (size > MAX_PLAYLIST_BYTES) { await handle.close(); return new Response(null, { status: 413 }) }
        const bytes = await readAllAndClose(handle, size)
        handle = undefined
        return bufferedResponse(request, bytes, 'application/vnd.apple.mpegurl')
      }
      const headers = new Headers({
        'content-type': filePart.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
      })
      const range = parseRange(request.headers.get('range'), size)
      if (range === false) { await handle.close(); headers.set('content-range', `bytes */${size}`); return new Response(null, { status: 416, headers }) }
      const start = range?.start ?? 0
      const end = range?.end ?? size - 1
      headers.set('content-length', String(Math.max(0, end - start + 1)))
      if (range) headers.set('content-range', `bytes ${start}-${end}/${size}`)
      const status = range ? 206 : 200
      if (request.method === 'HEAD' || size === 0 || request.signal.aborted) { await handle.close(); return new Response(null, { status, headers }) }
      const stream = handle.createReadStream({ start, end, autoClose: true })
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
