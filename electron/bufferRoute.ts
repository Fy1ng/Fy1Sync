import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { isStreamId, type StreamId } from './streamIdentity'

export type BufferRole = StreamId
interface ActiveRole { generation: string; roleDir: string; directory: string; verified?: Promise<{ sessionRoot: string; directory: string } | null> }
const TOKEN = /^[a-zA-Z0-9_-]{1,128}$/
const FILE = /^(?:index\.m3u8|segment_\d+_\d{9}\.(?:ts|m4s)|init_\d+\.mp4)$/

/** A capability route for published files in the current session only. */
export class BufferRoute {
  private readonly roles = new Map<BufferRole, ActiveRole>()
  constructor(private readonly sessionId: string, private readonly sessionRoot: string) {
    if (!TOKEN.test(sessionId)) throw new Error('invalid buffer session')
  }
  activate(role: BufferRole, generation: string, directory: string): string {
    const roleDir = path.resolve(this.sessionRoot, role)
    const resolved = path.resolve(directory)
    const nested = path.dirname(resolved) === roleDir && TOKEN.test(path.basename(resolved))
    if (!isStreamId(role) || !TOKEN.test(generation) || (resolved !== roleDir && !nested)) {
      throw new Error('invalid buffer directory')
    }
    this.roles.set(role, { generation, roleDir, directory: resolved })
    return `app://app/buffer/${this.sessionId}/${role}/${generation}/index.m3u8`
  }
  deactivate(role: BufferRole): void { this.roles.delete(role) }
  clear(): void { this.roles.clear() }

  private verifyBase(active: ActiveRole): Promise<{ sessionRoot: string; directory: string } | null> {
    const resolvedSession = path.resolve(this.sessionRoot)
    const nested = active.directory !== active.roleDir
    active.verified ??= Promise.all([
      lstat(resolvedSession), realpath(resolvedSession), realpath(path.dirname(resolvedSession)),
      lstat(active.roleDir), realpath(active.roleDir),
      ...(nested ? [lstat(active.directory), realpath(active.directory)] as const : []),
    ]).then(([sessionInfo, sessionRoot, parent, roleInfo, roleDir, nestedInfo, nestedDir]) => {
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
    }).catch(() => { active.verified = undefined; return null })
    return active.verified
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
    const candidate = path.resolve(active.directory, parts[5]!)
    if (!inside(active.directory, candidate)) return new Response(null, { status: 403 })
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const [base, filename, fileInfo] = await Promise.all([
        this.verifyBase(active), realpath(candidate), lstat(candidate),
      ])
      if (!base || fileInfo.isSymbolicLink() || !inside(base.directory, filename)) return new Response(null, { status: 403 })
      if (this.roles.get(role) !== active) return new Response(null, { status: 404 })
      handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const info = await handle.stat()
      if (!info.isFile() || this.roles.get(role) !== active) { await handle.close(); return new Response(null, { status: 404 }) }
      const headers = new Headers({
        'content-type': parts[5] === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : parts[5]!.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
      })
      const range = parseRange(request.headers.get('range'), info.size)
      if (range === false) { await handle.close(); headers.set('content-range', `bytes */${info.size}`); return new Response(null, { status: 416, headers }) }
      const start = range?.start ?? 0
      const end = range?.end ?? info.size - 1
      headers.set('content-length', String(Math.max(0, end - start + 1)))
      if (range) headers.set('content-range', `bytes ${start}-${end}/${info.size}`)
      const status = range ? 206 : 200
      if (request.method === 'HEAD' || info.size === 0 || request.signal.aborted) { await handle.close(); return new Response(null, { status, headers }) }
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
