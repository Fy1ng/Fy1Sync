import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { CastMuxer } from './castMuxer'
import { isAllowedCastClient, normalizeIpv4 } from './networkInterfaces'

export interface CastServerEndpoints {
  baseUrl: string
  hlsUrl: string
  tsUrl: string | null
  watchUrl: string
  bindAddress: string
  port: number
}

export interface CastClientTelemetry {
  clientIp: string
  /** Seconds behind CastMuxer's published live tail that the client is currently playing. */
  edgeLagSeconds: number
  state: 'playing' | 'paused' | 'buffering'
  receivedAt: number
}

export interface CastServerStats {
  activeClients: number
  connectedAddresses: string[]
  totalRequests: number
  lastClientAddress: string | null
  lastClientAt: number | null
}

export interface CastServerOptions {
  bindAddress: string
  netmask: string
  /** Max distinct LAN client IP addresses allowed concurrently (default 4). */
  maxClients?: number
  /** Max concurrent in-flight HTTP requests across all clients (default 24). */
  maxConcurrentRequests?: number
  /** Sliding TTL in ms for polling-only HLS players that do not hold an SSE connection (default 8000). */
  clientActiveTtlMs?: number
  getMuxer: () => CastMuxer | null
  /** Optional directories from recently retired muxers kept readable briefly across rebuilds. */
  getFallbackDirectories?: () => readonly string[]
  onStatsChange?: (stats: CastServerStats) => void
  onClientTelemetry?: (telemetry: CastClientTelemetry | null) => void
}

const SEGMENT_FILE = /^(?:segment_\d+_\d{9}\.(?:ts|m4s)|init_\d+\.mp4)$/
const MAX_CLIENTS_DEFAULT = 4
const MAX_CONCURRENT_REQUESTS_DEFAULT = 24
const CLIENT_ACTIVE_TTL_MS_DEFAULT = 8_000
const MAX_TELEMETRY_BYTES = 1024

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | false | null {
  if (header === undefined) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2]) || size === 0) return false
  if (!match[1]) {
    const suffix = Number(match[2])
    return Number.isSafeInteger(suffix) && suffix > 0
      ? { start: Math.max(0, size - suffix), end: size - 1 }
      : false
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return false
  return { start, end: Math.min(end, size - 1) }
}

function buildWatchPageHtml(hlsRelativePath: string, title = 'Fy1Sync 局域网播放'): string {
  const safeTitle = title.replace(/[<>&"']/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0c0f14; color: #edf1f7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; flex-direction: column; min-height: 100vh; }
  header { padding: 14px 16px 8px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h1 { font-size: 16px; margin: 0; font-weight: 600; }
  .badge { font-size: 12px; color: #9fb0c7; }
  main { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 8px 16px 24px; gap: 14px; }
  video { width: 100%; max-width: 960px; aspect-ratio: 16/9; background: #000; border-radius: 10px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; }
  button { appearance: none; border: 1px solid #2c3748; background: #192230; color: #edf1f7; border-radius: 8px; padding: 10px 14px; font-size: 14px; cursor: pointer; }
  button.primary { background: #2663eb; border-color: #3b76f6; }
  button:disabled { opacity: 0.45; }
  .hint { max-width: 640px; font-size: 13px; color: #9fb0c7; line-height: 1.5; text-align: center; margin: 0; }
  .status { font-size: 13px; color: #7dd3fc; min-height: 18px; }
</style>
</head>
<body>
<header>
  <h1>${safeTitle}</h1>
  <span class="badge">仅当前局域网会话有效</span>
</header>
<main>
  <video id="player" controls playsinline webkit-playsinline x-webkit-airplay="allow" autoplay preload="auto" src="${hlsRelativePath}"></video>
  <div class="actions">
    <button id="airplay" class="primary" type="button" hidden>隔空播放 (AirPlay)</button>
    <button id="reload" type="button">追回最新直播</button>
    <button id="copy" type="button">复制 HLS 地址</button>
  </div>
  <div id="status" class="status"></div>
  <p class="hint">在 iPhone / iPad 的 Safari 中可直接播放，并可通过播放器或上方「隔空播放」尝试投送到 Apple TV（AirPlay 接力效果需以实际 tvOS 设备为准）。页面会实时向电脑汇报在线状态与播放进度，方便电脑端同步画面与弹幕。</p>
</main>
<script>
(() => {
  const video = document.getElementById('player');
  const airplayBtn = document.getElementById('airplay');
  const reloadBtn = document.getElementById('reload');
  const copyBtn = document.getElementById('copy');
  const statusEl = document.getElementById('status');
  const hlsUrl = new URL('${hlsRelativePath}', location.href).href;
  const telemetryUrl = new URL('./telemetry', location.href).href;
  const eventsUrl = new URL('./events', location.href).href;
  let es = null;

  function connectEvents() {
    if (typeof EventSource !== 'function') return;
    try {
      es = new EventSource(eventsUrl);
    } catch {}
  }
  connectEvents();

  function readTelemetry() {
    let pdtMs = null;
    if (typeof video.getStartDate === 'function') {
      try {
        const start = video.getStartDate();
        if (start && Number.isFinite(start.getTime()) && Number.isFinite(video.currentTime)) {
          pdtMs = start.getTime() + video.currentTime * 1000;
        }
      } catch {}
    }
    let seekableLagSeconds = null;
    try {
      if (video.seekable && video.seekable.length > 0 && Number.isFinite(video.currentTime)) {
        const end = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(end)) seekableLagSeconds = Math.max(0, end - video.currentTime);
      }
    } catch {}
    const state = video.paused ? 'paused' : (video.readyState < 3 ? 'buffering' : 'playing');
    return { state, pdtMs, seekableLagSeconds };
  }

  function sendTelemetry() {
    const payload = readTelemetry();
    if (payload.pdtMs === null && payload.seekableLagSeconds === null) return;
    fetch(telemetryUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  }

  function sendBye() {
    try { if (es) { es.close(); es = null; } } catch {}
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon(telemetryUrl, new Blob([JSON.stringify({ event: 'bye' })], { type: 'application/json' }));
      }
    } catch {}
  }

  window.addEventListener('pagehide', sendBye);
  window.addEventListener('beforeunload', sendBye);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !es) connectEvents();
  });

  setInterval(sendTelemetry, 1000);
  video.addEventListener('playing', () => { statusEl.textContent = '正在播放'; sendTelemetry(); });
  video.addEventListener('pause', () => { statusEl.textContent = '已暂停'; sendTelemetry(); });
  video.addEventListener('waiting', () => { statusEl.textContent = '正在缓冲…'; sendTelemetry(); });
  video.addEventListener('seeked', sendTelemetry);

  if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
    airplayBtn.hidden = false;
    airplayBtn.addEventListener('click', () => {
      try { video.webkitShowPlaybackTargetPicker(); } catch (err) { statusEl.textContent = '无法唤起隔空播放：' + err; }
    });
  }
  reloadBtn.addEventListener('click', () => {
    try {
      if (video.seekable && video.seekable.length > 0) {
        const liveEnd = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(liveEnd) && liveEnd - video.currentTime > 3) {
          video.currentTime = Math.max(video.seekable.start(0), liveEnd - 2.5);
          video.play().catch(() => {});
          statusEl.textContent = '已跳至最新直播';
          sendTelemetry();
          return;
        }
      }
    } catch {}
    video.src = hlsUrl + '?r=' + Date.now();
    video.load();
    video.play().catch(() => {});
    statusEl.textContent = '正在重新载入流…';
  });
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(hlsUrl);
      statusEl.textContent = '已复制 HLS 地址';
    } catch {
      prompt('请手动复制 HLS 地址：', hlsUrl);
    }
  });
  video.addEventListener('error', () => { statusEl.textContent = '播放受阻，可点击「追回最新直播」或复制地址到支持 HLS 的播放器。'; });
})();
</script>
</body>
</html>`
}

/**
 * On-demand single-interface LAN HTTP server for cast streams.
 * - Binds strictly to the user-selected IPv4 address (never 0.0.0.0).
 * - Requires a 128-bit per-session path token and private/same-subnet client IP.
 * - Exposes only the active cast HLS playlist/segments, optional complete-segment
 *   `/live.ts` endpoint, and lightweight same-origin `/watch` Safari playback page.
 */
export class CastServer {
  readonly token = randomBytes(16).toString('hex')
  private readonly maxClients: number
  private readonly maxConcurrentRequests: number
  private readonly clientActiveTtlMs: number
  private server?: Server
  private boundPort = 0
  private inFlightRequests = 0
  private readonly recentClientSeen = new Map<string, number>()
  private readonly streamingClients = new Map<string, number>()
  private readonly sseClients = new Map<string, Set<ServerResponse>>()
  private readonly sseClientIps = new Set<string>()
  private lastTelemetryClientIp: string | null = null
  private pruneTimer?: ReturnType<typeof setInterval>
  private ssePingTimer?: ReturnType<typeof setInterval>
  private totalRequests = 0
  private lastClientAddress: string | null = null
  private lastClientAt: number | null = null
  private closed = false

  constructor(private readonly options: CastServerOptions) {
    this.maxClients = options.maxClients ?? MAX_CLIENTS_DEFAULT
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? MAX_CONCURRENT_REQUESTS_DEFAULT
    this.clientActiveTtlMs = options.clientActiveTtlMs ?? CLIENT_ACTIVE_TTL_MS_DEFAULT
  }

  private pruneExpiredClients(now = Date.now()): boolean {
    let changed = false
    for (const [ip, seenAt] of this.recentClientSeen) {
      if ((this.streamingClients.get(ip) ?? 0) > 0 || (this.sseClients.get(ip)?.size ?? 0) > 0) continue
      if (now - seenAt > this.clientActiveTtlMs) {
        this.recentClientSeen.delete(ip)
        changed = true
      }
    }
    return changed
  }

  private connectedClientList(now = Date.now()): string[] {
    this.pruneExpiredClients(now)
    const ips = new Set<string>(this.recentClientSeen.keys())
    for (const [ip, count] of this.streamingClients) {
      if (count > 0) ips.add(ip)
    }
    for (const [ip, sockets] of this.sseClients) {
      if (sockets.size > 0) ips.add(ip)
    }
    return [...ips].sort()
  }

  get stats(): CastServerStats {
    const connectedAddresses = this.connectedClientList()
    return {
      activeClients: connectedAddresses.length,
      connectedAddresses,
      totalRequests: this.totalRequests,
      lastClientAddress: this.lastClientAddress,
      lastClientAt: this.lastClientAt,
    }
  }

  endpoints(tsAvailable: boolean): CastServerEndpoints {
    const baseUrl = `http://${this.options.bindAddress}:${this.boundPort}/cast/${this.token}`
    return {
      baseUrl,
      hlsUrl: `${baseUrl}/index.m3u8`,
      tsUrl: tsAvailable ? `${baseUrl}/live.ts` : null,
      watchUrl: `${baseUrl}/watch`,
      bindAddress: this.options.bindAddress,
      port: this.boundPort,
    }
  }

  async start(): Promise<CastServerEndpoints> {
    if (this.closed) throw new Error('cast server already closed')
    const bindAddress = normalizeIpv4(this.options.bindAddress)
    if (!bindAddress || bindAddress === '0.0.0.0') {
      throw new Error('投屏服务仅允许绑定指定单一 IPv4 接口，禁止绑定 0.0.0.0')
    }
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'cache-control': 'no-store' })
        res.end()
      })
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, bindAddress, () => {
        server.removeListener('error', reject)
        const addr = server.address() as AddressInfo | null
        if (!addr || typeof addr.port !== 'number') {
          reject(new Error('无法获取投屏监听端口'))
          return
        }
        this.boundPort = addr.port
        resolve()
      })
    })
    this.pruneTimer = setInterval(() => {
      if (!this.closed && this.pruneExpiredClients()) this.emitStats()
    }, 2_000)
    this.pruneTimer.unref?.()
    this.ssePingTimer = setInterval(() => {
      if (this.closed) return
      for (const sockets of this.sseClients.values()) {
        for (const res of sockets) {
          if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n')
        }
      }
    }, 10_000)
    this.ssePingTimer.unref?.()
    return this.endpoints(true)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.pruneTimer !== undefined) {
      clearInterval(this.pruneTimer)
      this.pruneTimer = undefined
    }
    if (this.ssePingTimer !== undefined) {
      clearInterval(this.ssePingTimer)
      this.ssePingTimer = undefined
    }
    for (const sockets of this.sseClients.values()) {
      for (const res of sockets) {
        try { res.end() } catch {}
      }
    }
    this.sseClients.clear()
    this.sseClientIps.clear()
    this.recentClientSeen.clear()
    this.streamingClients.clear()
    this.lastTelemetryClientIp = null
    const server = this.server
    this.server = undefined
    if (!server) return
    server.closeAllConnections?.()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
  }

  private emitStats(): void {
    try {
      this.options.onStatsChange?.(this.stats)
    } catch {
      /* Isolate stats listeners. */
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const commonHeaders: Record<string, string> = {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    const remote = req.socket.remoteAddress
    if (!isAllowedCastClient(remote, this.options.bindAddress, this.options.netmask)) {
      res.writeHead(403, commonHeaders)
      res.end()
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://cast.local').pathname
    } catch {
      res.writeHead(400, commonHeaders)
      res.end()
      return
    }
    const prefix = `/cast/${this.token}/`
    if (!pathname.startsWith(prefix)) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }
    const resource = pathname.slice(prefix.length)
    if (!resource || resource.includes('/') || resource.includes('\\') || resource.includes('..')) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }
    if (resource === 'telemetry') {
      if (req.method !== 'POST') {
        res.writeHead(405, { ...commonHeaders, allow: 'POST' })
        res.end()
        return
      }
      await this.handleTelemetry(req, res, normalizeIpv4(remote) ?? remote ?? 'unknown', commonHeaders)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...commonHeaders, allow: 'GET, HEAD' })
      res.end()
      return
    }

    const clientIp = normalizeIpv4(remote) ?? remote ?? 'unknown'
    const now = Date.now()
    const knownClients = this.connectedClientList(now)
    const isKnownClient = knownClients.includes(clientIp)
    if (
      this.inFlightRequests >= this.maxConcurrentRequests
      || (!isKnownClient && knownClients.length >= this.maxClients)
    ) {
      res.writeHead(503, { ...commonHeaders, 'retry-after': '1' })
      res.end()
      return
    }

    if (resource === 'events') {
      this.handleEvents(req, res, clientIp, commonHeaders)
      return
    }

    this.inFlightRequests += 1
    this.totalRequests += 1
    // If this IP uses an SSE /watch session, SSE owns its instant online/offline presence;
    // otherwise track via short sliding window for external HLS players.
    if (!this.sseClientIps.has(clientIp)) {
      this.recentClientSeen.set(clientIp, now)
    }
    this.lastClientAddress = clientIp
    this.lastClientAt = now
    this.emitStats()

    let released = false
    let trackedStream = false
    const release = () => {
      if (released) return
      released = true
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1)
      if (trackedStream) {
        const remaining = Math.max(0, (this.streamingClients.get(clientIp) ?? 1) - 1)
        if (remaining === 0) this.streamingClients.delete(clientIp)
        else this.streamingClients.set(clientIp, remaining)
      }
      if (!this.sseClientIps.has(clientIp)) {
        this.recentClientSeen.set(clientIp, Date.now())
      }
      this.emitStats()
    }
    res.once('close', release)
    res.once('finish', release)

    if (resource === 'watch') {
      const html = Buffer.from(buildWatchPageHtml('./index.m3u8'), 'utf8')
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.byteLength),
        'content-security-policy': "default-src 'self'; media-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      })
      res.end(req.method === 'HEAD' ? undefined : html)
      return
    }

    const muxer = this.options.getMuxer()
    const snapshot = muxer?.outputSnapshot()
    if (!muxer || !snapshot) {
      res.writeHead(503, { ...commonHeaders, 'retry-after': '1' })
      res.end()
      return
    }

    if (resource === 'index.m3u8') {
      let body: Buffer
      try {
        body = await readFile(snapshot.playlistPath)
      } catch {
        res.writeHead(503, { ...commonHeaders, 'retry-after': '1' })
        res.end()
        return
      }
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'application/vnd.apple.mpegurl',
        'content-length': String(body.byteLength),
        'transfermode.dlna.org': 'Streaming',
      })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }

    if (resource === 'live.ts') {
      if (snapshot.outputContainer !== 'mpegts') {
        res.writeHead(415, commonHeaders)
        res.end()
        return
      }
      res.writeHead(200, {
        ...commonHeaders,
        'content-type': 'video/mp2t',
        'transfermode.dlna.org': 'Streaming',
        'contentfeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      trackedStream = true
      this.streamingClients.set(clientIp, (this.streamingClients.get(clientIp) ?? 0) + 1)
      const abort = new AbortController()
      req.once('close', () => abort.abort())
      res.once('close', () => abort.abort())
      try {
        for await (const chunk of muxer.streamCompleteTsSegments(abort.signal)) {
          if (abort.signal.aborted || res.destroyed) break
          if (!res.write(chunk)) {
            await new Promise<void>(resolve => {
              const done = () => {
                abort.signal.removeEventListener('abort', done)
                res.removeListener('drain', done)
                resolve()
              }
              abort.signal.addEventListener('abort', done, { once: true })
              res.once('drain', done)
            })
          }
        }
      } catch {
        /* Client disconnect or muxer stopped. */
      }
      if (!res.writableEnded) res.end()
      return
    }

    if (!SEGMENT_FILE.test(resource)) {
      res.writeHead(404, commonHeaders)
      res.end()
      return
    }

    const candidateDirs = [snapshot.directory, ...(this.options.getFallbackDirectories?.() ?? [])]
    for (const dir of candidateDirs) {
      const candidate = path.resolve(dir, resource)
      if (!inside(dir, candidate)) continue
      try {
        const [baseReal, fileReal, fileLstat, fileStat] = await Promise.all([
          realpath(dir),
          realpath(candidate),
          lstat(candidate),
          stat(candidate),
        ])
        if (fileLstat.isSymbolicLink() || !inside(baseReal, fileReal) || !fileStat.isFile()) {
          res.writeHead(403, commonHeaders)
          res.end()
          return
        }
        const range = parseByteRange(req.headers.range, fileStat.size)
        if (range === false) {
          res.writeHead(416, { ...commonHeaders, 'content-range': `bytes */${fileStat.size}` })
          res.end()
          return
        }
        const start = range?.start ?? 0
        const end = range?.end ?? Math.max(0, fileStat.size - 1)
        const contentLength = fileStat.size === 0 ? 0 : end - start + 1
        res.writeHead(range ? 206 : 200, {
          ...commonHeaders,
          'content-type': resource.endsWith('.ts') ? 'video/mp2t' : 'video/mp4',
          'accept-ranges': 'bytes',
          'content-length': String(contentLength),
          ...(range ? { 'content-range': `bytes ${start}-${end}/${fileStat.size}` } : {}),
          'transfermode.dlna.org': 'Streaming',
        })
        if (req.method === 'HEAD' || contentLength === 0) {
          res.end()
          return
        }
        const stream = createReadStream(fileReal, { start, end, autoClose: true })
        const destroyStream = () => stream.destroy()
        req.once('close', destroyStream)
        stream.once('error', () => { if (!res.writableEnded) res.end() })
        stream.pipe(res)
        return
      } catch {
        // Try next candidate directory (e.g. recently retired muxer during rebuild).
      }
    }
    res.writeHead(404, commonHeaders)
    res.end()
  }

  private handleEvents(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    commonHeaders: Record<string, string>,
  ): void {
    res.writeHead(200, {
      ...commonHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write('event: ready\ndata: {"ok":true}\n\n')

    let set = this.sseClients.get(clientIp)
    if (!set) {
      set = new Set()
      this.sseClients.set(clientIp, set)
    }
    set.add(res)
    this.sseClientIps.add(clientIp)
    this.recentClientSeen.delete(clientIp)
    this.totalRequests += 1
    this.lastClientAddress = clientIp
    this.lastClientAt = Date.now()
    this.emitStats()

    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      const current = this.sseClients.get(clientIp)
      if (current) {
        current.delete(res)
        if (current.size === 0) {
          this.sseClients.delete(clientIp)
          this.recentClientSeen.delete(clientIp)
          if (this.lastTelemetryClientIp === clientIp) {
            this.lastTelemetryClientIp = null
            try { this.options.onClientTelemetry?.(null) } catch {}
          }
        }
      }
      this.emitStats()
    }
    req.once('close', cleanup)
    res.once('close', cleanup)
  }

  private async handleTelemetry(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    commonHeaders: Record<string, string>,
  ): Promise<void> {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.byteLength
      if (bytes > MAX_TELEMETRY_BYTES) {
        res.writeHead(413, commonHeaders)
        res.end()
        return
      }
      chunks.push(buf)
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    } catch {
      res.writeHead(400, commonHeaders)
      res.end()
      return
    }
    if (parsed.event === 'bye') {
      const sockets = this.sseClients.get(clientIp)
      if (sockets) {
        for (const sock of sockets) {
          try { sock.end() } catch {}
        }
        this.sseClients.delete(clientIp)
      }
      this.recentClientSeen.delete(clientIp)
      if (this.lastTelemetryClientIp === clientIp) {
        this.lastTelemetryClientIp = null
        try { this.options.onClientTelemetry?.(null) } catch {}
      }
      this.emitStats()
      res.writeHead(204, commonHeaders)
      res.end()
      return
    }

    const state = parsed.state === 'playing' || parsed.state === 'paused' || parsed.state === 'buffering'
      ? parsed.state
      : 'playing'
    const pdtMs = typeof parsed.pdtMs === 'number' && Number.isFinite(parsed.pdtMs) ? parsed.pdtMs : null
    const seekableLag = typeof parsed.seekableLagSeconds === 'number' && Number.isFinite(parsed.seekableLagSeconds)
      ? parsed.seekableLagSeconds
      : null

    const snapshot = this.options.getMuxer()?.outputSnapshot()
    let edgeLagSeconds: number | null = null
    if (pdtMs !== null && snapshot?.lastSegmentEndPdtMs != null) {
      const candidate = (snapshot.lastSegmentEndPdtMs - pdtMs) / 1_000
      if (Number.isFinite(candidate) && candidate >= -2 && candidate <= 120) {
        edgeLagSeconds = Math.max(0, candidate)
      }
    }
    if (edgeLagSeconds === null && seekableLag !== null && seekableLag >= 0 && seekableLag <= 120) {
      edgeLagSeconds = seekableLag
    }

    if (edgeLagSeconds !== null) {
      this.lastTelemetryClientIp = clientIp
      try {
        this.options.onClientTelemetry?.({
          clientIp,
          edgeLagSeconds: Math.round(edgeLagSeconds * 100) / 100,
          state,
          receivedAt: Date.now(),
        })
      } catch {}
    }

    res.writeHead(204, commonHeaders)
    res.end()
  }
}
