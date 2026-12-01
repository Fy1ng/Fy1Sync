import dgram from 'node:dgram'
import { isPrivateLanIpv4, normalizeIpv4 } from './networkInterfaces'

export interface SsdpDiscoveryHit {
  location: string
  usn: string
  st: string
  server?: string
  address: string
}

export interface SsdpDiscoverOptions {
  /** Specific LAN IPv4 address to bind and route multicast through (avoids TUN hijacking). */
  bindAddress?: string
  /** Multiple LAN IPv4 addresses to probe in parallel on multi-NIC hosts. */
  bindAddresses?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  /** Allow loopback targets in unit tests only. */
  allowLoopback?: boolean
}

const SSDP_MULTICAST = '239.255.255.250'
const SSDP_PORT = 1900
const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:service:AVTransport:1',
  'urn:schemas-upnp-org:device:MediaRenderer:1',
] as const

export function buildSsdpSearchPacket(searchTarget: string, mxSeconds = 2): Buffer {
  const lines = [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${SSDP_MULTICAST}:${SSDP_PORT}`,
    'MAN: "ssdp:discover"',
    `MX: ${mxSeconds}`,
    `ST: ${searchTarget}`,
    '',
    '',
  ]
  return Buffer.from(lines.join('\r\n'), 'utf8')
}

export function parseSsdpResponse(
  raw: string,
  senderAddress: string,
  allowLoopback = false,
): SsdpDiscoveryHit | null {
  const lines = raw.split(/\r?\n/)
  const first = lines[0]?.trim() ?? ''
  if (!/^HTTP\/1\.[01]\s+200\b/i.test(first)) return null
  const headers = new Map<string, string>()
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!headers.has(key)) headers.set(key, value)
  }
  const normalizedSender = normalizeIpv4(senderAddress)
  if (!normalizedSender) return null
  if (!(allowLoopback && normalizedSender === '127.0.0.1') && !isPrivateLanIpv4(normalizedSender)) return null
  const location = headers.get('location')
  if (!location || !isSafeSsdpLocation(location, allowLoopback)) return null
  // Prevent cross-host LAN SSRF: the advertised LOCATION host must match the UDP responder IP.
  let locationHost: string | null = null
  try {
    locationHost = normalizeIpv4(new URL(location).hostname)
  } catch {
    return null
  }
  if (!locationHost || locationHost !== normalizedSender) return null
  const st = headers.get('st') ?? ''
  const usn = headers.get('usn') ?? location
  const server = headers.get('server')
  return {
    location,
    usn,
    st,
    ...(server ? { server } : {}),
    address: normalizedSender,
  }
}

export function isSafeSsdpLocation(rawUrl: string, allowLoopback = false): boolean {
  if (!rawUrl || rawUrl.length > 1024 || /[\r\n\0]/.test(rawUrl)) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.hash) return false
  const host = normalizeIpv4(parsed.hostname)
  if (!host) return false
  if (allowLoopback && host === '127.0.0.1') return true
  return isPrivateLanIpv4(host)
}

async function discoverSsdpOnInterface(
  bindAddress: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  allowLoopback: boolean,
): Promise<SsdpDiscoveryHit[]> {
  if (signal?.aborted) return []
  const hits = new Map<string, SsdpDiscoveryHit>()

  return await new Promise<SsdpDiscoveryHit[]>((resolve, reject) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    let settled = false
    let burstTimer: ReturnType<typeof setTimeout> | undefined
    let stopTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (burstTimer !== undefined) clearTimeout(burstTimer)
      if (stopTimer !== undefined) clearTimeout(stopTimer)
      signal?.removeEventListener('abort', onAbort)
      try { socket.close() } catch { /* Already closed. */ }
      if (err) reject(err)
      else resolve([...hits.values()])
    }
    const onAbort = () => finish()
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.on('error', error => {
      // If we already bound and sent packets, degrade gracefully to collected hits.
      if (hits.size > 0) finish()
      else finish(error)
    })

    socket.on('message', (msg, rinfo) => {
      const hit = parseSsdpResponse(msg.toString('utf8'), rinfo.address, allowLoopback)
      if (!hit) return
      if (!hits.has(hit.location)) hits.set(hit.location, hit)
    })

    const sendBurst = () => {
      for (const st of SEARCH_TARGETS) {
        const packet = buildSsdpSearchPacket(st, 2)
        socket.send(packet, 0, packet.length, SSDP_PORT, SSDP_MULTICAST, () => {})
      }
    }

    socket.bind(0, bindAddress, () => {
      if (settled) return
      try {
        socket.setMulticastInterface(bindAddress)
        socket.setMulticastTTL(2)
      } catch {
        /* Some virtual/restricted adapters reject multicast options; still attempt send. */
      }
      sendBurst()
      burstTimer = setTimeout(() => {
        if (!settled) sendBurst()
      }, 450)
      stopTimer = setTimeout(() => finish(), timeoutMs)
    })
  })
}

/**
 * Perform a bounded SSDP M-SEARCH for UPnP AVTransport/MediaRenderer devices across one
 * or more explicitly selected LAN interfaces (avoiding TUN hijacking). Closes every UDP
 * socket immediately upon completion or abort.
 */
export async function discoverSsdpRenderers(options: SsdpDiscoverOptions): Promise<SsdpDiscoveryHit[]> {
  const allowLoopback = Boolean(options.allowLoopback)
  const rawList = [
    ...(options.bindAddress ? [options.bindAddress] : []),
    ...(options.bindAddresses ?? []),
  ]
  const uniqueAddresses: string[] = []
  for (const raw of rawList) {
    const normalized = normalizeIpv4(raw)
    if (!normalized) throw new Error('无效的局域网网卡地址')
    if (!allowLoopback && !isPrivateLanIpv4(normalized)) {
      throw new Error('SSDP 仅允许绑定局域网私网 IPv4 接口')
    }
    if (!uniqueAddresses.includes(normalized)) uniqueAddresses.push(normalized)
  }
  if (uniqueAddresses.length === 0) throw new Error('无效的局域网网卡地址')
  if (options.signal?.aborted) return []

  const timeoutMs = Math.min(8_000, Math.max(500, options.timeoutMs ?? 2_800))
  if (uniqueAddresses.length === 1) {
    return await discoverSsdpOnInterface(uniqueAddresses[0]!, timeoutMs, options.signal, allowLoopback)
  }
  const settled = await Promise.allSettled(
    uniqueAddresses.map(addr => discoverSsdpOnInterface(addr, timeoutMs, options.signal, allowLoopback)),
  )
  const merged = new Map<string, SsdpDiscoveryHit>()
  let firstError: unknown
  let anySucceeded = false
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      anySucceeded = true
      for (const hit of item.value) {
        if (!merged.has(hit.location)) merged.set(hit.location, hit)
      }
    } else if (firstError === undefined) {
      firstError = item.reason
    }
  }
  if (!anySucceeded && firstError !== undefined) throw firstError
  return [...merged.values()]
}
