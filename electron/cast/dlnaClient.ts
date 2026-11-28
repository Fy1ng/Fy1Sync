import { isPrivateLanIpv4, normalizeIpv4 } from './networkInterfaces'

export interface DlnaDevice {
  id: string
  friendlyName: string
  manufacturer?: string
  modelName?: string
  address: string
  location: string
  avTransportControlUrl: string
  connectionManagerControlUrl?: string
  supportsHlsHint?: boolean
  supportsMpegTsHint?: boolean
}

export interface DlnaFetchOptions {
  signal?: AbortSignal
  timeoutMs?: number
  allowLoopback?: boolean
  fetchImpl?: typeof fetch
}

const MAX_XML_BYTES = 256 * 1024
const AV_TRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1'
const CONNECTION_MANAGER_SERVICE = 'urn:schemas-upnp-org:service:ConnectionManager:1'

export function validateDlnaUrl(rawUrl: string, allowLoopback = false): URL {
  if (!rawUrl || rawUrl.length > 2048 || /[\r\n\0]/.test(rawUrl)) {
    throw new Error('invalid DLNA URL')
  }
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.hash) {
    throw new Error('DLNA URL must use plain HTTP without credentials')
  }
  const host = normalizeIpv4(parsed.hostname)
  if (!host) throw new Error('DLNA URL must use a literal IPv4 address')
  if (allowLoopback && host === '127.0.0.1') return parsed
  if (!isPrivateLanIpv4(host)) throw new Error('DLNA URL must point to a private LAN IPv4 address')
  return parsed
}

export function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function unescapeXml(text: string): string {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function readXmlTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${tagName}>`, 'i')
  const match = re.exec(xml)
  return match ? unescapeXml(match[1]!.trim()) : undefined
}

function resolveSameOriginControlUrl(
  effectiveBaseUrl: URL,
  locationOrigin: string,
  rawControlUrl: string | undefined,
  allowLoopback: boolean,
): string | null {
  if (!rawControlUrl) return null
  let resolved: URL
  try {
    resolved = new URL(rawControlUrl, effectiveBaseUrl)
  } catch {
    return null
  }
  try {
    validateDlnaUrl(resolved.href, allowLoopback)
  } catch {
    return null
  }
  if (resolved.origin !== locationOrigin) return null
  return resolved.href
}

export function parseDlnaDeviceXml(xml: string, locationUrl: string, allowLoopback = false): DlnaDevice | null {
  const locationBase = validateDlnaUrl(locationUrl, allowLoopback)
  let effectiveBase = locationBase
  const rawUrlBase = readXmlTag(xml, 'URLBase')
  if (rawUrlBase) {
    let parsedUrlBase: URL
    try {
      parsedUrlBase = validateDlnaUrl(rawUrlBase, allowLoopback)
    } catch {
      return null
    }
    if (parsedUrlBase.origin !== locationBase.origin) return null
    effectiveBase = parsedUrlBase
  }
  const serviceBlocks = xml.match(/<(?:[a-zA-Z0-9_-]+:)?service(?:\s[^>]*)?>[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?service>/gi) ?? []
  let avControlRaw: string | undefined
  let cmControlRaw: string | undefined
  for (const block of serviceBlocks) {
    const serviceType = readXmlTag(block, 'serviceType') ?? ''
    const controlUrl = readXmlTag(block, 'controlURL')
    if (serviceType.toLowerCase() === AV_TRANSPORT_SERVICE.toLowerCase() && controlUrl) {
      avControlRaw = controlUrl
    } else if (serviceType.toLowerCase() === CONNECTION_MANAGER_SERVICE.toLowerCase() && controlUrl) {
      cmControlRaw = controlUrl
    }
  }
  const avTransportControlUrl = resolveSameOriginControlUrl(effectiveBase, locationBase.origin, avControlRaw, allowLoopback)
  if (!avTransportControlUrl) return null

  const connectionManagerControlUrl = resolveSameOriginControlUrl(effectiveBase, locationBase.origin, cmControlRaw, allowLoopback) ?? undefined
  const friendlyName = readXmlTag(xml, 'friendlyName') || `DLNA 设备 (${locationBase.hostname})`
  const manufacturer = readXmlTag(xml, 'manufacturer')
  const modelName = readXmlTag(xml, 'modelName')
  const udn = readXmlTag(xml, 'UDN') || `${locationBase.origin}${avTransportControlUrl}`
  return {
    id: udn,
    friendlyName,
    ...(manufacturer ? { manufacturer } : {}),
    ...(modelName ? { modelName } : {}),
    address: locationBase.hostname,
    location: locationBase.href,
    avTransportControlUrl,
    ...(connectionManagerControlUrl ? { connectionManagerControlUrl } : {}),
  }
}

async function readBoundedText(response: Response, signal: AbortSignal): Promise<string> {
  const length = Number(response.headers.get('content-length'))
  if (length > MAX_XML_BYTES) throw new Error('DLNA response exceeded size limit')
  if (!response.body) return ''

  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const decoder = new TextDecoder()
    let text = ''
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return text + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_XML_BYTES) throw new Error('DLNA response exceeded size limit')
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

async function fetchBoundedText(
  url: string,
  init: RequestInit,
  options: DlnaFetchOptions,
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController()
  const signal = controller.signal
  const timeoutMs = options.timeoutMs ?? 3_000
  options.signal?.throwIfAborted()
  const timer = setTimeout(() => controller.abort(new DOMException('DLNA request timed out', 'TimeoutError')), timeoutMs)
  const onAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      ...init,
      redirect: 'error',
      signal,
    })
    signal.throwIfAborted()
    if (!response.ok && init.method === 'GET') {
      controller.abort()
      void response.body?.cancel().catch(() => {})
      return { ok: false, status: response.status, text: '' }
    }
    const text = await readBoundedText(response, signal)
    return { ok: response.ok, status: response.status, text }
  } catch (error) {
    controller.abort()
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Safely fetch and parse a UPnP device description XML from a LAN IPv4 address.
 * Blocks redirects, non-LAN targets, and oversized payloads.
 */
export async function fetchDlnaDevice(
  locationUrl: string,
  options: DlnaFetchOptions = {},
): Promise<DlnaDevice | null> {
  const validated = validateDlnaUrl(locationUrl, options.allowLoopback)
  const timeoutMs = options.timeoutMs ?? 3_000
  const deadline = performance.now() + timeoutMs
  const response = await fetchBoundedText(validated.href, { method: 'GET' }, { ...options, timeoutMs })
  if (!response.ok) return null
  const device = parseDlnaDeviceXml(response.text, validated.href, options.allowLoopback)
  if (!device) return null

  const remainingMs = deadline - performance.now()
  if (device.connectionManagerControlUrl && remainingMs > 0) {
    try {
      const sinkInfo = await querySinkProtocolInfo(device.connectionManagerControlUrl, { ...options, timeoutMs: remainingMs })
      if (sinkInfo) {
        const lower = sinkInfo.toLowerCase()
        device.supportsHlsHint = lower.includes('mpegurl') || lower.includes('m3u8')
        device.supportsMpegTsHint = lower.includes('video/mp2t') || lower.includes('mpeg_ts')
      }
    } catch {
      /* ConnectionManager GetProtocolInfo is best-effort only. */
    }
  }
  return device
}

async function soapRequest(
  controlUrl: string,
  serviceType: string,
  action: string,
  bodyXml: string,
  options: DlnaFetchOptions = {},
): Promise<string> {
  const validated = validateDlnaUrl(controlUrl, options.allowLoopback)
  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
    + '<s:Body>'
    + `<u:${action} xmlns:u="${escapeXml(serviceType)}">${bodyXml}</u:${action}>`
    + '</s:Body>'
    + '</s:Envelope>'

  const { ok, status, text } = await fetchBoundedText(validated.href, {
    method: 'POST',
    headers: {
      'content-type': 'text/xml; charset="utf-8"',
      soapaction: `"${serviceType}#${action}"`,
    },
    body: envelope,
  }, options)
  if (!ok) {
    const upnpCode = readXmlTag(text, 'errorCode')
    const upnpDesc = readXmlTag(text, 'errorDescription')
    throw new Error(
      upnpCode
        ? `DLNA ${action} 失败 (UPnP ${upnpCode}${upnpDesc ? `: ${upnpDesc}` : ''})`
        : `DLNA ${action} 失败 (HTTP ${status})`,
    )
  }
  return text
}

async function querySinkProtocolInfo(controlUrl: string, options: DlnaFetchOptions): Promise<string | null> {
  const xml = await soapRequest(controlUrl, CONNECTION_MANAGER_SERVICE, 'GetProtocolInfo', '', {
    ...options,
    timeoutMs: Math.min(options.timeoutMs ?? 2_000, 2_000),
  })
  return readXmlTag(xml, 'Sink') ?? null
}

export function buildDidlLite(params: { url: string; title: string; mimeType: string }): string {
  const dlnaFlags = 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
  const protocolInfo = `http-get:*:${params.mimeType}:${dlnaFlags}`
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
    + 'xmlns:dc="http://purl.org/dc/elements/1.1/" '
    + 'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
    + '<item id="0" parentID="-1" restricted="1">'
    + `<dc:title>${escapeXml(params.title)}</dc:title>`
    + '<upnp:class>object.item.videoItem.videoBroadcast</upnp:class>'
    + `<res protocolInfo="${escapeXml(protocolInfo)}">${escapeXml(params.url)}</res>`
    + '</item>'
    + '</DIDL-Lite>'
  )
}

export async function dlnaSetUriAndPlay(
  device: DlnaDevice,
  params: { mediaUrl: string; title: string; mimeType: string },
  options: DlnaFetchOptions = {},
): Promise<void> {
  const didl = buildDidlLite({ url: params.mediaUrl, title: params.title, mimeType: params.mimeType })
  await soapRequest(
    device.avTransportControlUrl,
    AV_TRANSPORT_SERVICE,
    'SetAVTransportURI',
    `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(params.mediaUrl)}</CurrentURI><CurrentURIMetaData>${escapeXml(didl)}</CurrentURIMetaData>`,
    options,
  )
  await soapRequest(
    device.avTransportControlUrl,
    AV_TRANSPORT_SERVICE,
    'Play',
    '<InstanceID>0</InstanceID><Speed>1</Speed>',
    options,
  )
}

export async function dlnaStop(device: DlnaDevice, options: DlnaFetchOptions = {}): Promise<void> {
  await soapRequest(
    device.avTransportControlUrl,
    AV_TRANSPORT_SERVICE,
    'Stop',
    '<InstanceID>0</InstanceID>',
    { ...options, timeoutMs: options.timeoutMs ?? 1_500 },
  )
}

export async function dlnaGetTransportState(device: DlnaDevice, options: DlnaFetchOptions = {}): Promise<string | null> {
  const xml = await soapRequest(
    device.avTransportControlUrl,
    AV_TRANSPORT_SERVICE,
    'GetTransportInfo',
    '<InstanceID>0</InstanceID>',
    options,
  )
  return readXmlTag(xml, 'CurrentTransportState') ?? null
}
