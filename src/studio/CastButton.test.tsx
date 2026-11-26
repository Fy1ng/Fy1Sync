import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CastState } from '../../electron/cast/castManager'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { CastButton } from './CastButton'

function idleCastState(overrides: Partial<CastState> = {}): CastState {
  return {
    phase: 'idle',
    interfaces: [{ name: 'Wi-Fi', address: '192.168.1.23', netmask: '255.255.255.0', cidr: '192.168.1.23/24', isVirtual: false, priority: 1 }],
    selectedInterface: '192.168.1.23',
    scanning: false,
    devices: [],
    activeDevice: null,
    videoRole: 'official',
    audioRole: 'commentary',
    format: 'hls',
    endpoints: null,
    compatibility: null,
    stats: { activeClients: 0, connectedAddresses: [], totalRequests: 0, lastClientAddress: null, lastClientAt: null },
    syncStatus: { pcAheadSeconds: null, castEdgeLagSeconds: null, clientState: null, updatedAt: null },
    noClientWarning: false,
    notice: null,
    error: null,
    ...overrides,
  }
}

describe('CastButton', () => {
  let session: Session
  const featureSpy = vi.spyOn(apiClient, 'feature')
  const subscribeSpy = vi.spyOn(apiClient, 'subscribeFeatures')

  beforeEach(() => {
    session = new Session()
    subscribeSpy.mockReturnValue(() => {})
    featureSpy.mockReset()
  })

  afterEach(() => {
    session.dispose()
    featureSpy.mockReset()
  })

  it('stays hidden until a source is loaded, auto-scans on open, starts LAN cast with QR, and mutes/restores local audio', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const scannedState = idleCastState({
      devices: [{
        id: 'uuid:tv-1',
        friendlyName: '客厅电视',
        manufacturer: 'Sony',
        address: '192.168.1.50',
        location: 'http://192.168.1.50:8080/desc.xml',
        avTransportControlUrl: 'http://192.168.1.50:8080/ctl',
      }],
    })
    const activeState = idleCastState({
      phase: 'active',
      devices: scannedState.devices,
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.ts',
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
      compatibility: {
        videoCodec: 'h264',
        audioCodec: 'aac',
        videoContainer: 'mpegts',
        audioContainer: 'mpegts',
        supportsTsOutput: true,
        supportsFmp4Output: true,
        recommendedOutput: 'mpegts',
      },
    })

    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: true, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: scannedState } as never
      if (method === 'startCast') return { ok: true, value: activeState } as never
      if (method === 'stopCast') return { ok: true, value: baseState } as never
      return { ok: true, value: { accepted: true } } as never
    })

    const { rerender } = render(
      <SessionProvider session={session}>
        <CastButton />
      </SessionProvider>,
    )
    expect(screen.queryByRole('button', { name: '局域网投屏' })).toBeNull()

    await session.loadSource('official', {
      input: 'official',
      url: 'app://app/test-sources/official.mp4',
      kind: 'file',
      label: 'Official',
      viaProxy: false,
      loop: false,
    })
    session.setMuted('official', false)
    session.flush()
    rerender(
      <SessionProvider session={session}>
        <CastButton />
      </SessionProvider>,
    )

    const trigger = await screen.findByRole('button', { name: '局域网投屏' })
    await user.click(trigger)

    // Decision 3 (Option B): opening the popover triggers SSDP device scan automatically.
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('scanCastDevices', { bindAddress: '192.168.1.23' }))
    expect(await screen.findByText('客厅电视')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    await waitFor(() => expect(screen.getByRole('img', { name: '局域网扫码播放二维码' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '复制 HLS (.m3u8)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制 TS (.ts)' })).toBeInTheDocument()
    expect(session.snapshot.settings.muted.official).toBe(true)

    await user.click(screen.getByRole('button', { name: '停止投屏并释放端口' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('stopCast', undefined))
    expect(session.snapshot.settings.muted.official).toBe(false)
  })
})
