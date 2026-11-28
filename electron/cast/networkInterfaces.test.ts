import type os from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  isAllowedCastClient,
  isExcludedRangeIpv4,
  isPrivateLanIpv4,
  listLanInterfaces,
  normalizeIpv4,
} from './networkInterfaces'

describe('networkInterfaces', () => {
  it('filters out loopback, link-local, public, and TUN 198.18/15 ranges and sorts physical LAN ahead of virtual adapters', () => {
    const raw: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
      Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      Mihomo: [{ address: '198.18.0.1', netmask: '255.254.0.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '198.18.0.1/15' }],
      'vEthernet (WSL)': [{ address: '172.24.16.1', netmask: '255.255.240.0', family: 'IPv4', mac: '00:15:5d:00:00:01', internal: false, cidr: '172.24.16.1/20' }],
      'APIPA': [{ address: '169.254.12.34', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:02', internal: false, cidr: '169.254.12.34/16' }],
      Public: [{ address: '8.8.8.8', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:03', internal: false, cidr: '8.8.8.8/24' }],
      'Wi-Fi': [{ address: '192.168.1.23', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.23/24' }],
    }
    const list = listLanInterfaces(raw)
    expect(list.map(i => ({ name: i.name, address: i.address, isVirtual: i.isVirtual }))).toEqual([
      { name: 'Wi-Fi', address: '192.168.1.23', isVirtual: false },
      { name: 'vEthernet (WSL)', address: '172.24.16.1', isVirtual: true },
    ])
  })

  it('validates RFC1918 private LAN addresses and normalizes IPv4-mapped IPv6', () => {
    expect(normalizeIpv4('::ffff:192.168.1.50')).toBe('192.168.1.50')
    expect(isPrivateLanIpv4('192.168.1.50')).toBe(true)
    expect(isPrivateLanIpv4('10.0.0.2')).toBe(true)
    expect(isPrivateLanIpv4('172.16.0.1')).toBe(true)
    expect(isPrivateLanIpv4('172.32.0.1')).toBe(false)
    expect(isPrivateLanIpv4('198.18.0.1')).toBe(false)
    expect(isExcludedRangeIpv4('198.18.0.1')).toBe(true)
    expect(isExcludedRangeIpv4('169.254.1.1')).toBe(true)
  })

  it('allows private LAN clients and rejects public/fake-IP/loopback when bound to a LAN address', () => {
    expect(isAllowedCastClient('::ffff:192.168.1.88', '192.168.1.23', '255.255.255.0')).toBe(true)
    expect(isAllowedCastClient('10.0.1.5', '192.168.1.23', '255.255.255.0')).toBe(true)
    expect(isAllowedCastClient('1.2.3.4', '192.168.1.23', '255.255.255.0')).toBe(false)
    expect(isAllowedCastClient('198.18.0.5', '192.168.1.23', '255.255.255.0')).toBe(false)
    expect(isAllowedCastClient('127.0.0.1', '192.168.1.23', '255.255.255.0')).toBe(false)
    expect(isAllowedCastClient('127.0.0.1', '127.0.0.1', '255.0.0.0')).toBe(true)
  })
})
