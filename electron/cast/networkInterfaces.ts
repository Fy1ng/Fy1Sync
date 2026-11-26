import os from 'node:os'

export interface LanInterface {
  name: string
  address: string
  netmask: string
  cidr: string | null
  isVirtual: boolean
  priority: number
}

const VIRTUAL_ADAPTER_PATTERN =
  /clash|mihomo|sing-box|v2ray|tun\b|tap\b|wintun|wireguard|tailscale|zerotier|hyper-v|vethernet|wsl|docker|vmware|virtualbox|vbox|hamachi|radmin|npcap|loopback|utun|awdl|llw/i

export function parseIpv4(raw: string): number | null {
  const normalized = normalizeIpv4(raw)
  if (!normalized) return null
  const parts = normalized.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

export function normalizeIpv4(raw: string | undefined | null): string | null {
  if (!raw) return null
  let text = raw.trim()
  if (text.startsWith('::ffff:')) text = text.slice(7)
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return null
  const octets = text.split('.').map(Number)
  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null
  return octets.join('.')
}

/** True strictly for RFC1918 private LAN IPv4 ranges (10/8, 172.16/12, 192.168/16). */
export function isPrivateLanIpv4(raw: string | undefined | null): boolean {
  const ip = parseIpv4(raw ?? '')
  if (ip === null) return false
  const a = (ip >>> 24) & 0xff
  const b = (ip >>> 16) & 0xff
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

/** True for RFC2544 / proxy fake-IP TUN range 198.18.0.0/15 or link-local 169.254.0.0/16. */
export function isExcludedRangeIpv4(raw: string | undefined | null): boolean {
  const ip = parseIpv4(raw ?? '')
  if (ip === null) return true
  const a = (ip >>> 24) & 0xff
  const b = (ip >>> 16) & 0xff
  if (a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function isVirtualAdapterName(name: string): boolean {
  return VIRTUAL_ADAPTER_PATTERN.test(name)
}

/**
 * Enumerate active local RFC1918 IPv4 interfaces suitable for single-interface LAN casting.
 * Link-local (169.254/16), loopback (127/8), and TUN fake-IP (198.18/15) ranges are excluded.
 * Physical LAN adapters sort ahead of virtual/VPN adapters.
 */
export function listLanInterfaces(
  raw: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanInterface[] {
  const result: LanInterface[] = []
  const seen = new Set<string>()
  for (const [name, entries] of Object.entries(raw)) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue
      const address = normalizeIpv4(info.address)
      if (!address || seen.has(address)) continue
      if (isExcludedRangeIpv4(address) || !isPrivateLanIpv4(address)) continue
      seen.add(address)
      const isVirtual = isVirtualAdapterName(name)
      const is192 = address.startsWith('192.168.')
      const is10 = address.startsWith('10.')
      const priority = (isVirtual ? 100 : 0) + (is192 ? 1 : is10 ? 2 : 3)
      result.push({
        name,
        address,
        netmask: normalizeIpv4(info.netmask) ?? '255.255.255.0',
        cidr: info.cidr ?? null,
        isVirtual,
        priority,
      })
    }
  }
  result.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name) || a.address.localeCompare(b.address))
  return result
}

/**
 * Validate whether an incoming HTTP client address is allowed to access the LAN cast server.
 * When bound to a LAN RFC1918 interface, allows clients on the same subnet or another RFC1918
 * private LAN address (home multi-VLAN routers), while rejecting public, link-local, or fake-IP
 * addresses. When bound to 127.0.0.1 (tests only), permits only 127.0.0.1.
 */
export function isAllowedCastClient(
  remoteAddress: string | undefined,
  boundAddress: string,
  netmask = '255.255.255.0',
): boolean {
  const remote = normalizeIpv4(remoteAddress)
  const bound = normalizeIpv4(boundAddress)
  if (!remote || !bound) return false
  if (bound === '127.0.0.1') return remote === '127.0.0.1'
  if (isExcludedRangeIpv4(remote) || !isPrivateLanIpv4(remote)) return false
  const remoteInt = parseIpv4(remote)
  const boundInt = parseIpv4(bound)
  const maskInt = parseIpv4(netmask)
  if (remoteInt === null || boundInt === null || maskInt === null) return false
  if (((remoteInt & maskInt) >>> 0) === ((boundInt & maskInt) >>> 0)) return true
  return isPrivateLanIpv4(remote)
}
