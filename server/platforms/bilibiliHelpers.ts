/** Pure Bilibili room-URL parser and packet framing helper shared by core dispatch and offline test fixtures. */

export function parseBilibiliRoom(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed.length === 0) return null
  if (/^\d{1,12}$/.test(trimmed)) return trimmed

  let url: URL
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
  } catch {
    return null
  }
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null
  if (!url.hostname.toLowerCase().startsWith('live.')) return null

  const segments = url.pathname.split('/').filter(Boolean)
  for (const segment of segments.reverse()) {
    if (/^\d{1,12}$/.test(segment)) return segment
  }
  return null
}

export type BilibiliRoom = { room: string; token: string; endpoint: string; uid: number; uidRaw?: string; buvid: string }

export function isBilibiliDanmakuEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'wss:' && /^[a-z0-9-]+\.chat\.bilibili\.com$/.test(url.hostname)
      && ['', '2245'].includes(url.port) && url.pathname === '/sub'
      && !url.search && !url.hash && !url.username && !url.password
  } catch { return false }
}

export function bilibiliPacket(op: number, body: string): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.from(body)
  const packet = Buffer.alloc(16 + bytes.length)
  packet.writeUInt32BE(packet.length, 0)
  packet.writeUInt16BE(16, 4)
  packet.writeUInt16BE(1, 6)
  packet.writeUInt32BE(op, 8)
  packet.writeUInt32BE(1, 12)
  bytes.copy(packet, 16)
  return new Uint8Array(packet)
}
