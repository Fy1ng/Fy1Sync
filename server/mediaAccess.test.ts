import { describe, expect, it } from 'vitest'
import { isFakeIpv6Address, localMediaAddress, MediaAccessScope } from './mediaAccess'

describe('per-source media network authority', () => {
  it('accepts an explicitly selected LAN source and same-origin resources on its chosen port', () => {
    const scope = new MediaAccessScope('http://nas.lan:8080/live.m3u8')
    expect(scope.permits(new URL('http://nas.lan:8080/live.m3u8'), ['192.168.1.2'], true)).toBe(true)
    expect(scope.permits(new URL('http://nas.lan:8080/segment.ts'), ['192.168.1.2'], false)).toBe(true)
    expect(scope.permits(new URL('http://nas.lan:8000/admin'), ['192.168.1.2'], false)).toBe(false)
    expect(scope.permits(new URL('http://127.0.0.1:8080/secret'), ['127.0.0.1'], false)).toBe(false)
    expect(scope.permits(new URL('https://cdn.example/segment.ts'), ['93.184.216.34'], false)).toBe(true)
  })
  it('permits public CDN discovery but rejects local redirects, subresources and DNS rebinding', () => {
    const scope = new MediaAccessScope('https://media.example/live.m3u8')
    expect(scope.permits(new URL('https://media.example/live.m3u8'), ['93.184.216.34'], true)).toBe(true)
    expect(scope.permits(new URL('https://other.example:8443/segment.ts'), ['1.1.1.1'], false)).toBe(true)
    expect(scope.permits(new URL('http://127.0.0.1/secret'), ['127.0.0.1'], false)).toBe(false)
    expect(scope.permits(new URL('http://metadata.example/secret'), ['169.254.169.254'], false)).toBe(false)
    expect(scope.permits(new URL('https://media.example/segment.ts'), ['127.0.0.1'], false)).toBe(false)
    expect(scope.permits(new URL('https://media.example/live.m3u8'), ['127.0.0.1'], true)).toBe(false)
  })
  it('preserves delegated proxy DNS and accepts Fake-IP answers without treating them as LAN authority', () => {
    const scope = new MediaAccessScope('https://media.example/live.m3u8')
    expect(scope.permits(new URL('https://media.example/live.m3u8'), [], true)).toBe(true)
    expect(scope.permits(new URL('https://cdn.example/segment.ts'), [], false)).toBe(true)
    expect(scope.permits(new URL('http://localhost/secret'), [], false)).toBe(false)
    expect(scope.permits(new URL('https://cdn.example/segment.ts'), ['198.18.0.2'], false)).toBe(true)
    expect(scope.permits(new URL('https://cdn.example/segment.ts'), ['fc00::1'], false)).toBe(true)
    expect(scope.permits(new URL('https://cdn.example/segment.ts'), ['fdfe:dcba:9876::1'], false)).toBe(true)
    // Cross-origin literal IPv6 Fake-IP URLs remain blocked; exemption is restricted to DNS results on real hostnames.
    expect(scope.permits(new URL('http://[fc00::1]:8080/admin'), ['fc00::1'], false)).toBe(false)
    expect(scope.permits(new URL('http://[fdfe:dcba:9876::1]:8080/admin'), ['fdfe:dcba:9876::1'], false)).toBe(false)
    expect(scope.permits(new URL('https://media.example/segment.ts'), ['192.168.1.1'], false)).toBe(false)
    expect(scope.permits(new URL('https://media.example/segment.ts'), ['fd00::1'], false)).toBe(false)
  })
  it('rejects a public hostname resolving to loopback or private IP on hop 0 without elevating localOrigin', () => {
    const scope = new MediaAccessScope('https://evil.example:8080/live.m3u8')
    expect(scope.permits(new URL('https://evil.example:8080/live.m3u8'), ['127.0.0.1'], true)).toBe(false)
    expect(scope.permits(new URL('https://evil.example:8080/segment.ts'), ['127.0.0.1'], false)).toBe(false)
    expect(scope.permits(new URL('https://evil.example:8080/live.m3u8'), ['192.168.1.5'], true)).toBe(false)
  })
  it('enforces the same hop-0 private IP protection, canonical default ports, and rebinding guard for RTMP/RTMPS', () => {
    // Public RTMP/RTMPS hostname resolving to private IP on hop 0 MUST be rejected.
    const rtmpPublic = new MediaAccessScope('rtmp://evil-rtmp.example/live/key')
    expect(rtmpPublic.isExplicitLocalHost).toBe(false)
    expect(rtmpPublic.origin).toBe('rtmp://evil-rtmp.example')
    expect(rtmpPublic.permits(new URL('rtmp://evil-rtmp.example:1935/live/key'), ['127.0.0.1'], true)).toBe(false)
    expect(rtmpPublic.permits(new URL('rtmp://evil-rtmp.example/live/key'), ['192.168.1.2'], true)).toBe(false)
    expect(rtmpPublic.permits(new URL('rtmp://evil-rtmp.example:1935/live/key'), ['93.184.216.34'], true)).toBe(true)
    expect(rtmpPublic.classifiedPublic).toBe(true)
    expect(rtmpPublic.permits(new URL('rtmp://evil-rtmp.example/live/key'), ['127.0.0.1'], true)).toBe(false)

    // Explicit local RTMP host allows its canonical origin (1935 === default), rejects other ports/hosts.
    const rtmpLocal = new MediaAccessScope('rtmp://127.0.0.1:1935/live/obs')
    expect(rtmpLocal.isExplicitLocalHost).toBe(true)
    expect(rtmpLocal.origin).toBe('rtmp://127.0.0.1')
    expect(rtmpLocal.permits(new URL('rtmp://127.0.0.1/live/obs'), ['127.0.0.1'], true)).toBe(true)
    expect(rtmpLocal.permits(new URL('rtmp://127.0.0.1:1936/live/obs'), ['127.0.0.1'], false)).toBe(false)

    // Non-default port :80 on rtmp:// stays distinct from default port 1935.
    const rtmpPort80 = new MediaAccessScope('rtmp://127.0.0.1:80/live/obs')
    expect(rtmpPort80.origin).toBe('rtmp://127.0.0.1:80')
    expect(rtmpPort80.permits(new URL('rtmp://127.0.0.1:80/live/obs'), ['127.0.0.1'], true)).toBe(true)
    expect(rtmpPort80.permits(new URL('rtmp://127.0.0.1:1935/live/obs'), ['127.0.0.1'], false)).toBe(false)
  })
  it.each([
    '::1', '::', 'fd00::1', 'fc00:4000::1', 'fc01::1', 'fdfe:dcba:9877::1', 'fe80::1', 'fec0::1',
    '::ffff:127.0.0.1', '::ffff:c0a8:101', '::ffff:0:127.0.0.1', '::ffff:0:c0a8:101',
    '64:ff9b::c0a8:101', '64:ff9b:1::127.0.0.1', '64:ff9b:1::8.8.8.8',
    '2002:7f00:1::1', '2002:c0a8:101::1', '2002:a00:1::1',
    '2001:0000:4136:e378:8000:63bf:80ff:fffe', '2001::1',
  ])('recognizes local IPv6 target %s', address => {
    expect(localMediaAddress(address)).toBe(true)
    expect(isFakeIpv6Address(address)).toBe(false)
  })
  it.each([
    '198.18.1.2', '198.19.0.3', '93.184.216.34',
    'fc00::1', 'fc00:3fff:ffff::1', 'fdfe:dcba:9876::1', '2001:2::1',
    '2606:4700:4700::1111', '::ffff:8.8.8.8', '2002:5db8:d822::1',
  ])('does not classify %s as a local service', address => {
    expect(localMediaAddress(address)).toBe(false)
  })
  it('identifies transparent-proxy Fake-IPv6 prefix boundaries accurately', () => {
    expect(isFakeIpv6Address('fc00::1')).toBe(true)
    expect(isFakeIpv6Address('fc00:3fff:ffff:ffff::1')).toBe(true)
    expect(isFakeIpv6Address('fdfe:dcba:9876::1')).toBe(true)
    expect(isFakeIpv6Address('fc00:4000::1')).toBe(false)
    expect(isFakeIpv6Address('fdfe:dcba:9877::1')).toBe(false)
    expect(isFakeIpv6Address('fd00::1')).toBe(false)
    expect(isFakeIpv6Address('198.18.0.1')).toBe(false)
  })
})
