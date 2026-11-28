import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dlnaSetUriAndPlay,
  dlnaStop,
  fetchDlnaDevice,
  parseDlnaDeviceXml,
  validateDlnaUrl,
} from './dlnaClient'
import { buildSsdpSearchPacket, isSafeSsdpLocation, parseSsdpResponse } from './ssdp'

const servers: http.Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.()
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
})

describe('SSDP & DLNA SSRF protection and SOAP control', () => {
  it('builds valid M-SEARCH packets and rejects non-LAN or malformed SSDP locations', () => {
    const packet = buildSsdpSearchPacket('urn:schemas-upnp-org:service:AVTransport:1').toString('utf8')
    expect(packet).toContain('M-SEARCH * HTTP/1.1\r\n')
    expect(packet).toContain('HOST: 239.255.255.250:1900\r\n')
    expect(packet).toContain('ST: urn:schemas-upnp-org:service:AVTransport:1\r\n')

    expect(isSafeSsdpLocation('http://192.168.1.50:49152/description.xml')).toBe(true)
    expect(isSafeSsdpLocation('http://127.0.0.1:49152/description.xml')).toBe(false)
    expect(isSafeSsdpLocation('http://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isSafeSsdpLocation('http://8.8.8.8/desc.xml')).toBe(false)
    expect(isSafeSsdpLocation('https://192.168.1.50/desc.xml')).toBe(false)
    expect(isSafeSsdpLocation('http://tv.local/desc.xml')).toBe(false)

    const okResp = 'HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.50:8080/desc.xml\r\nUSN: uuid:tv-1\r\nST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n'
    expect(parseSsdpResponse(okResp, '192.168.1.50')).toMatchObject({
      location: 'http://192.168.1.50:8080/desc.xml',
      usn: 'uuid:tv-1',
    })
    const evilResp = 'HTTP/1.1 200 OK\r\nLOCATION: http://127.0.0.1:8080/secret\r\n\r\n'
    expect(parseSsdpResponse(evilResp, '192.168.1.50')).toBeNull()

    // Reject spoofed LOCATION pointing to another LAN host (cross-host LAN SSRF)
    const spoofedLanResp = 'HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.1:80/desc.xml\r\nUSN: uuid:router\r\n\r\n'
    expect(parseSsdpResponse(spoofedLanResp, '192.168.1.50')).toBeNull()
  })

  it('rejects cross-origin controlURLs and resolves same-origin <URLBase> while rejecting cross-origin <URLBase>', () => {
    const xml = `<root><device><friendlyName>Evil TV</friendlyName><UDN>uuid:evil</UDN><serviceList><service>
      <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
      <controlURL>http://192.168.1.99:9000/control</controlURL>
    </service></serviceList></device></root>`
    expect(parseDlnaDeviceXml(xml, 'http://192.168.1.50:8080/desc.xml')).toBeNull()
    expect(() => validateDlnaUrl('http://127.0.0.1:8080/x')).toThrow()

    const xmlWithUrlBase = `<root>
      <URLBase>http://192.168.1.50:8080/api/upnp/</URLBase>
      <device>
        <friendlyName>Living Room TV</friendlyName>
        <UDN>uuid:tv-urlbase</UDN>
        <serviceList>
          <service>
            <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
            <controlURL>control/avtransport</controlURL>
          </service>
        </serviceList>
      </device>
    </root>`
    const parsedWithBase = parseDlnaDeviceXml(xmlWithUrlBase, 'http://192.168.1.50:8080/desc.xml')
    expect(parsedWithBase?.avTransportControlUrl).toBe('http://192.168.1.50:8080/api/upnp/control/avtransport')

    const xmlWithEvilUrlBase = `<root>
      <URLBase>http://192.168.1.99:8080/api/</URLBase>
      <device>
        <friendlyName>Spoofed TV</friendlyName>
        <UDN>uuid:tv-evil-base</UDN>
        <serviceList>
          <service>
            <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
            <controlURL>control/avtransport</controlURL>
          </service>
        </serviceList>
      </device>
    </root>`
    expect(parseDlnaDeviceXml(xmlWithEvilUrlBase, 'http://192.168.1.50:8080/desc.xml')).toBeNull()
  })

  it('times out a stalled DLNA response body after receiving headers', async () => {
    vi.useFakeTimers()
    try {
      const cancel = vi.fn()
      const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('<root>')) },
        cancel,
      })))
      const request = fetchDlnaDevice('http://192.168.1.50/desc.xml', { timeoutMs: 100, fetchImpl })
      const rejected = expect(request).rejects.toMatchObject({ name: 'TimeoutError' })
      await vi.advanceTimersByTimeAsync(100)
      await rejected
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('propagates upstream cancellation after DLNA response headers arrive', async () => {
    const abort = new AbortController()
    const cancel = vi.fn()
    let markReading!: () => void
    const reading = new Promise<void>(resolve => { markReading = resolve })
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      pull() { markReading() },
      cancel,
    }, { highWaterMark: 0 })))
    const request = fetchDlnaDevice('http://192.168.1.50/desc.xml', { signal: abort.signal, fetchImpl })
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await reading
    abort.abort()
    await rejected
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels oversized streamed XML immediately without waiting for EOF or cancellation', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (pull.mock.calls.length <= 2) controller.enqueue(new Uint8Array(150 * 1024))
    })
    let signal: AbortSignal | null | undefined
    const fetchImpl: typeof fetch = async (_url, init) => {
      signal = init?.signal
      return new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }))
    }
    await expect(fetchDlnaDevice('http://192.168.1.50/desc.xml', { fetchImpl })).rejects.toThrow('size limit')
    expect(pull).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(signal?.aborted).toBe(true)
  })

  it('completes device discovery XML parsing, SetAVTransportURI + Play, and Stop against a local mock renderer', async () => {
    const soapActions: string[] = []
    const soapBodies: string[] = []
    const server = http.createServer((req, res) => {
      if (req.url === '/desc.xml') {
        res.writeHead(200, { 'content-type': 'text/xml' })
        res.end(`<root><device>
          <friendlyName>客厅电视 &amp; Box</friendlyName>
          <manufacturer>TestCorp</manufacturer>
          <modelName>TV-4K</modelName>
          <UDN>uuid:test-tv-1</UDN>
          <serviceList>
            <service>
              <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
              <controlURL>/upnp/control/avtransport</controlURL>
            </service>
            <service>
              <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
              <controlURL>/upnp/control/cm</controlURL>
            </service>
          </serviceList>
        </device></root>`)
        return
      }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const action = String(req.headers.soapaction ?? '')
        soapActions.push(action)
        soapBodies.push(Buffer.concat(chunks).toString('utf8'))
        res.writeHead(200, { 'content-type': 'text/xml' })
        if (action.includes('GetProtocolInfo')) {
          res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:GetProtocolInfoResponse xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"><Sink>http-get:*:application/vnd.apple.mpegurl:*,http-get:*:video/mp2t:*</Sink></u:GetProtocolInfoResponse></s:Body></s:Envelope>')
        } else {
          res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><ok/></s:Body></s:Envelope>')
        }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port

    const device = await fetchDlnaDevice(`http://127.0.0.1:${port}/desc.xml`, { allowLoopback: true })
    expect(device).not.toBeNull()
    expect(device!).toMatchObject({
      id: 'uuid:test-tv-1',
      friendlyName: '客厅电视 & Box',
      manufacturer: 'TestCorp',
      modelName: 'TV-4K',
      supportsHlsHint: true,
      supportsMpegTsHint: true,
    })

    await dlnaSetUriAndPlay(device!, {
      mediaUrl: 'http://192.168.1.23:55555/cast/abc/index.m3u8',
      title: 'Fy1Sync',
      mimeType: 'application/vnd.apple.mpegurl',
    }, { allowLoopback: true })
    await dlnaStop(device!, { allowLoopback: true })

    expect(soapActions.map(a => a.split('#')[1]?.replaceAll('"', ''))).toEqual([
      'GetProtocolInfo',
      'SetAVTransportURI',
      'Play',
      'Stop',
    ])
    expect(soapBodies[1]).toContain('http://192.168.1.23:55555/cast/abc/index.m3u8')
    expect(soapBodies[1]).toContain('application/vnd.apple.mpegurl')
  })
})
