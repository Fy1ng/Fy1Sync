import { isIP } from 'node:net'
import { isRtmpScheme, parseRtmpAuthority } from '../src/core/rtmpUrl'

/** Canonical origin and hostname supporting both HTTP(S) and non-special RTMP(S) schemes. */
export function mediaAuthority(raw: string | URL): { origin: string; hostname: string } {
  const text = typeof raw === 'string' ? raw : raw.href
  if (isRtmpScheme(text)) {
    const authority = parseRtmpAuthority(text, { allowCredentials: false, requireTerminator: false })
    if (!authority) throw new TypeError('Invalid RTMP URL')
    return { origin: authority.origin, hostname: authority.hostname }
  }
  const url = typeof raw === 'string' ? new URL(raw) : raw
  return { origin: url.origin, hostname: url.hostname.toLowerCase() }
}

/** Canonical origin supporting both HTTP(S) and non-special RTMP(S) schemes. */
export function mediaOrigin(raw: string | URL): string {
  return mediaAuthority(raw).origin
}

/** One explicit source authorizes its origin, never every private service in a playlist. */
export class MediaAccessScope {
  readonly origin: string
  private readonly explicitLocalHost: boolean
  private localOrigin: boolean | undefined

  constructor(raw: string) {
    const authority = mediaAuthority(raw)
    this.origin = authority.origin
    this.explicitLocalHost = localMediaHost(authority.hostname)
  }

  get isExplicitLocalHost(): boolean { return this.explicitLocalHost }
  get classifiedPublic(): boolean { return this.localOrigin === false }

  permits(url: URL, addresses: readonly string[], entry: boolean, commit = true): boolean {
    const authority = mediaAuthority(url)
    const local = localMediaHost(authority.hostname) || addresses.some(localMediaAddress)
    if (entry && authority.origin === this.origin && this.localOrigin === undefined) {
      // A public hostname resolving to a loopback/private address on hop 0 must not elevate localOrigin.
      if (local && !this.explicitLocalHost) return false
      if (commit) this.localOrigin = local && this.explicitLocalHost
      return true
    }
    // A source first reached publicly cannot rebind into the local network later.
    if (authority.origin === this.origin && this.localOrigin === true) return true
    return !local
  }
}

export interface MediaAccess { scope: MediaAccessScope; entry: boolean }
export const mediaEntry = (raw: string): MediaAccess => ({ scope: new MediaAccessScope(raw), entry: true })
export const mediaChild = (parent: MediaAccess): MediaAccess => ({ scope: parent.scope, entry: false })

export function localMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) return localMediaAddress(host) || isFakeIpv6Address(host)
  return !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|home|lan|home\.arpa)$/.test(host)
}

function ipv4FromWords(high: number, low: number): string {
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`
}

/** Standard transparent-proxy Fake-IPv6 pools (sing-box/Mihomo fc00::/18 and Mihomo classic fdfe:dcba:9876::/48). */
export function isFakeIpv6Address(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  if (!words) return false
  return isFakeIpv6Words(words)
}

function isFakeIpv6Words(words: readonly number[]): boolean {
  // fc00::/18 (sing-box / Mihomo default inet6_range) and fdfe:dcba:9876::/48 (Mihomo classic fake-ip-range6).
  return (words[0] === 0xfc00 && (words[1]! & 0xc000) === 0)
    || (words[0] === 0xfdfe && words[1] === 0xdcba && words[2] === 0x9876)
}

/** Fake-IP ranges such as IPv4 198.18/15 and IPv6 fc00::/18, fdfe:dcba:9876::/48 are not evidence of a local target. */
export function localMediaAddress(raw: string): boolean {
  const address = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254)
      || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)
      || (a === 100 && b! >= 64 && b! <= 127)
  }
  if (isIP(address) !== 6) return false
  const words = ipv6Words(address)
  if (!words) return true
  const [first] = words
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (words.slice(0, 5).every(word => word === 0) && (words[5] === 0xffff || words[5] === 0)) {
    if (words[5] === 0 && words[6] === 0 && words[7]! <= 1) return true
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0xffff && words[5] === 0) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052)
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) {
    return localMediaAddress(ipv4FromWords(words[6]!, words[7]!))
  }
  // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215)
  if (words[0] === 0x64 && words[1] === 0xff9b && words[2] === 0x0001) {
    return true
  }
  // 6to4 (2002::/16, RFC 3056)
  if (first === 0x2002) {
    return localMediaAddress(ipv4FromWords(words[1]!, words[2]!))
  }
  // Teredo (2001:0000::/32, RFC 4380)
  if (first === 0x2001 && words[1] === 0x0000) {
    return true
  }
  // Transparent-proxy Fake-IPv6 pools mirror IPv4 198.18/15 and must not be treated as LAN targets.
  if (isFakeIpv6Words(words)) {
    return false
  }
  return (first! & 0xfe00) === 0xfc00 || (first! & 0xffc0) === 0xfe80
    || (first! & 0xffc0) === 0xfec0 || (first! & 0xff00) === 0xff00
}

function ipv6Words(address: string): number[] | undefined {
  let value = address
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':')
    if (colon === -1) return undefined
    const bytes = value.slice(colon + 1).split('.').map(Number)
    if (bytes.length !== 4 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) return undefined
    value = value.slice(0, colon + 1) + ((bytes[0]! << 8) | bytes[1]!).toString(16) + ':' + ((bytes[2]! << 8) | bytes[3]!).toString(16)
  }
  const halves = value.split('::')
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  if (halves.length === 2 && left.length + right.length > 7) return undefined
  const parts = halves.length === 2 ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/i.test(part))) return undefined
  return parts.map(part => Number.parseInt(part, 16))
}
