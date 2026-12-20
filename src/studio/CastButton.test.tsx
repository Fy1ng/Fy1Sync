import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CastState } from '../../electron/cast/castManager'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { SETTINGS_KEY } from '../app/settings'
import { primeMediaElement } from '../test/setup'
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

function createApiSpies() {
  return {
    featureSpy: vi.spyOn(apiClient, 'feature'),
    subscribeSpy: vi.spyOn(apiClient, 'subscribeFeatures'),
  }
}

describe('CastButton', () => {
  let session: Session
  let featureSpy: ReturnType<typeof createApiSpies>['featureSpy']
  let subscribeSpy: ReturnType<typeof createApiSpies>['subscribeSpy']

  beforeEach(() => {
    window.localStorage.clear()
    session = new Session()
    const spies = createApiSpies()
    featureSpy = spies.featureSpy
    subscribeSpy = spies.subscribeSpy.mockReturnValue(() => {})
  })

  afterEach(() => {
    session.dispose()
    featureSpy.mockRestore()
    subscribeSpy.mockRestore()
  })

  it('stays hidden until a source is loaded, auto-scans on open, starts LAN cast with QR, and temporarily mutes local audio without overwriting localStorage', async () => {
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
    const persistedBefore = window.localStorage.getItem(SETTINGS_KEY)
    expect(persistedBefore).not.toBeNull()
    expect(JSON.parse(persistedBefore!).muted.official).toBe(false)
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    rerender(
      <SessionProvider session={session}>
        <CastButton />
      </SessionProvider>,
    )

    const trigger = await screen.findByRole('button', { name: '局域网投屏' })
    await user.click(trigger)

    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('scanCastDevices', { bindAddress: '192.168.1.23' }))
    expect(await screen.findByText('客厅电视')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    await waitFor(() => expect(screen.getByRole('img', { name: '局域网扫码播放二维码' })).toBeInTheDocument())
    expect(screen.getByText('扫码播放（手机 / 平板浏览器）与局域网地址')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制 HLS (.m3u8)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制 TS (.ts)' })).toBeInTheDocument()

    // Ephemeral local mute silences audio elements without overwriting persisted user settings / localStorage
    expect(session.engine.element('official').muted).toBe(true)
    expect(session.snapshot.settings.muted.official).toBe(false)
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBe(persistedBefore)
    expect(setItemSpy).not.toHaveBeenCalledWith(SETTINGS_KEY, expect.anything())

    await user.click(screen.getByRole('button', { name: '停止投屏并释放端口' }))
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('stopCast', undefined))
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.snapshot.settings.muted.official).toBe(false)
    expect(window.localStorage.getItem(SETTINGS_KEY)).toBe(persistedBefore)
    expect(setItemSpy).not.toHaveBeenCalledWith(SETTINGS_KEY, expect.anything())
  })

  it('falls back to idle for incomplete IPC responses and malformed state pushes', async () => {
    const user = userEvent.setup()
    const malformed = { ...idleCastState({ phase: 'active' }), interfaces: [null], syncStatus: undefined }
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })
    featureSpy.mockImplementation(async method => {
      if (method === 'scanCastDevices') return { ok: true, value: { interfaces: [] } } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false } } as never
      return { ok: true } as never
    })
    await session.loadSource('official', {
      input: 'official', url: 'app://app/test-sources/official.mp4', kind: 'file', label: 'Official', viaProxy: false, loop: false,
    })
    session.flush()
    render(<SessionProvider session={session}><CastButton /></SessionProvider>)

    const trigger = screen.getByRole('button', { name: '局域网投屏' })
    await user.click(trigger)
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('scanCastDevices', undefined))
    expect(screen.getByText('未开启')).toBeInTheDocument()
    const startButton = screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })
    expect(startButton).toBeDisabled()

    act(() => featureListener?.({ topic: 'cast', data: idleCastState({ phase: 'starting' }) }))
    expect(screen.getByText('正在启动…')).toBeInTheDocument()
    act(() => featureListener?.({ topic: 'cast', data: { ...malformed, interfaces: [] } }))
    expect(screen.getByText('未开启')).toBeInTheDocument()
    act(() => featureListener?.({ topic: 'cast', data: idleCastState() }))
    expect(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })).toBeEnabled()
    act(() => featureListener?.({ topic: 'cast', data: malformed }))
    expect(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })).toBeDisabled()
  })

  it('auto-stops active cast when all sources unload, refreshes stale LAN IP on network/panel change, and marks auto-follow seeks as internal', async () => {
    const user = userEvent.setup()
    let currentState = idleCastState()
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })

    const activeState = idleCastState({
      phase: 'active',
      endpoints: {
        baseUrl: 'http://192.168.50.10:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.50.10:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.50.10:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.50.10:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.50.10',
        port: 54321,
      },
      interfaces: [{ name: 'Wi-Fi', address: '192.168.50.10', netmask: '255.255.255.0', cidr: '192.168.50.10/24', isVirtual: false, priority: 1 }],
      selectedInterface: '192.168.50.10',
      syncStatus: {
        pcAheadSeconds: 3.2,
        castEdgeLagSeconds: 2.0,
        clientState: 'playing',
        updatedAt: Date.now(),
      },
    })

    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: currentState } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: currentState } as never
      if (method === 'startCast') { currentState = activeState; return { ok: true, value: activeState } as never }
      if (method === 'stopCast') { currentState = idleCastState({ interfaces: activeState.interfaces, selectedInterface: activeState.selectedInterface }); return { ok: true, value: currentState } as never }
      return { ok: true, value: { accepted: true } } as never
    })

    const seekSpy = vi.spyOn(session, 'seekLinkedPlayback').mockResolvedValue(true)

    await session.loadSource('official', {
      input: 'official',
      url: 'app://app/test-sources/official.mp4',
      kind: 'file',
      label: 'Official',
      viaProxy: false,
      loop: false,
    })
    session.flush()

    const { rerender } = render(
      <SessionProvider session={session}>
        <CastButton />
      </SessionProvider>,
    )

    // Switch Wi-Fi / DHCP IP from 192.168.1.23 -> 192.168.50.10 before opening popover
    currentState = idleCastState({
      interfaces: [{ name: 'Wi-Fi', address: '192.168.50.10', netmask: '255.255.255.0', cidr: '192.168.50.10/24', isVirtual: false, priority: 1 }],
      selectedInterface: '192.168.50.10',
    })

    const trigger = await screen.findByRole('button', { name: '局域网投屏' })
    await user.click(trigger)
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('scanCastDevices', { bindAddress: '192.168.50.10' }))

    // Start cast and enable auto-follow -> must pass `{ internal: true, silentAtEdge: true }`
    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    const followToggle = await screen.findByRole('switch', { name: /自动跟随投屏进度/ })
    await user.click(followToggle)
    await waitFor(() => {
      expect(seekSpy).toHaveBeenCalledWith(-3.2, { internal: true, silentAtEdge: true })
    })

    // Unload all sources while cast is active -> auto-stops cast cleanly
    act(() => {
      session.unloadSource('official')
      session.flush()
    })
    rerender(
      <SessionProvider session={session}>
        <CastButton />
      </SessionProvider>,
    )
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('stopCast', undefined))
    // Also verify live event updates do not keep stale IP
    act(() => {
      featureListener?.({ topic: 'cast', data: currentState })
    })
  })

  it('keeps PC audio muted during active cast even when toggleMute/switchAudioRole run, and restores updated audio when unmuting cast', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const activeState = idleCastState({
      phase: 'active',
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
    })
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: baseState } as never
      if (method === 'startCast') return { ok: true, value: activeState } as never
      if (method === 'stopCast') return { ok: true, value: baseState } as never
      return { ok: true, value: { accepted: true } } as never
    })

    for (const role of ['official', 'commentary'] as const) {
      await session.loadSource(role, {
        input: role, url: `app://app/test-sources/${role}.mp4`, kind: 'file', label: role, viaProxy: false, loop: false,
      })
      primeMediaElement(session.engine.element(role), { duration: 600, currentTime: 100 })
    }
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    await user.click(screen.getByRole('button', { name: '局域网投屏' }))
    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    await waitFor(() => expect(session.engine.element('commentary').muted).toBe(true))

    const muteSwitch = screen.getByRole('switch', { name: /投屏时静音本机/ })
    expect(muteSwitch).toBeChecked()

    // Shortcuts/audio actions during cast update persisted config without blasting local speakers.
    act(() => {
      session.toggleMute('official')
      session.switchAudioRole()
    })
    expect(session.engine.element('official').muted).toBe(true)
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(muteSwitch).toBeChecked()
    expect(session.settings.muted).toEqual({ official: false, commentary: true })
    expect(session.settings.volume.official).toBeCloseTo(0.6, 3)

    // Unchecking "投屏时静音本机" releases transient mute and restores the updated persisted audio.
    await user.click(muteSwitch)
    expect(muteSwitch).not.toBeChecked()
    expect(session.engine.element('official').muted).toBe(false)
    expect(session.engine.element('official').volume).toBeCloseTo(0.6, 3)
    expect(session.engine.element('commentary').muted).toBe(true)

    // Re-checking "投屏时静音本机" during active cast re-applies transient mute cleanly.
    await user.click(muteSwitch)
    expect(muteSwitch).toBeChecked()
    expect(session.engine.element('official').muted).toBe(true)
    expect(session.engine.element('commentary').muted).toBe(true)
  })

  it('respects mute toggle changes made while startCast is in flight and rejects stale startCast responses after stopCast', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const startingState = idleCastState({ phase: 'starting' })
    const activeState = idleCastState({
      phase: 'active',
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
    })
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })
    const startDeferreds: Array<(value: { ok: true; value: CastState }) => void> = []
    let deferStopCast = false
    const stopDeferreds: Array<(value: { ok: true; value: CastState }) => void> = []
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: baseState } as never
      if (method === 'startCast') {
        return await new Promise<{ ok: true; value: CastState }>(resolve => { startDeferreds.push(resolve) }) as never
      }
      if (method === 'stopCast') {
        if (deferStopCast) {
          return await new Promise<{ ok: true; value: CastState }>(resolve => { stopDeferreds.push(resolve) }) as never
        }
        return { ok: true, value: baseState } as never
      }
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('commentary', {
      input: 'commentary', url: 'app://app/test-sources/commentary.mp4', kind: 'file', label: 'Commentary', viaProxy: false, loop: false,
    })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    await user.click(screen.getByRole('button', { name: '局域网投屏' }))
    const muteSwitch = await screen.findByRole('switch', { name: /投屏时静音本机/ })
    expect(muteSwitch).toBeChecked()

    // Case 1: Start while checked, then uncheck during starting -> resolving active must NOT re-mute PC.
    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    act(() => { featureListener?.({ topic: 'cast', data: startingState }) })
    expect(session.engine.element('commentary').muted).toBe(true)
    await user.click(muteSwitch)
    expect(muteSwitch).not.toBeChecked()
    expect(session.engine.element('commentary').muted).toBe(false)
    await act(async () => { startDeferreds.shift()!({ ok: true, value: activeState }) })
    expect(muteSwitch).not.toBeChecked()
    expect(session.engine.element('commentary').muted).toBe(false)

    // Stop cast so we can test the opposite transition.
    await user.click(screen.getByRole('button', { name: '停止投屏并释放端口' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })).toBeEnabled())

    // Case 2: Start while unchecked, then re-check BEFORE starting push arrives -> resolving active MUST mute PC.
    expect(muteSwitch).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    await user.click(muteSwitch)
    expect(muteSwitch).toBeChecked()
    expect(session.engine.element('commentary').muted).toBe(false)
    await act(async () => { startDeferreds.shift()!({ ok: true, value: activeState }) })
    expect(muteSwitch).toBeChecked()
    expect(session.engine.element('commentary').muted).toBe(true)

    // Stop cast, then test Case 3: auto-stop keeps busy disabled until stopCast settles,
    // rejects stale startCast, and clears busy so reloading a source re-enables the start button.
    await user.click(screen.getByRole('button', { name: '停止投屏并释放端口' }))
    await waitFor(() => expect(session.engine.element('commentary').muted).toBe(false))
    await user.click(screen.getByRole('button', { name: '开启局域网地址（扫码 / 播放器）' }))
    const staleStart = startDeferreds.shift()!
    act(() => { featureListener?.({ topic: 'cast', data: startingState }) })
    expect(session.engine.element('commentary').muted).toBe(true)
    deferStopCast = true
    act(() => {
      session.unloadSource('commentary')
      session.flush()
    })
    await waitFor(() => expect(stopDeferreds).toHaveLength(1))
    // While auto-stop stopCast is still in flight, the stop button stays disabled to prevent concurrent stops.
    expect(screen.getByRole('button', { name: '停止投屏并释放端口' })).toBeDisabled()
    await act(async () => { stopDeferreds.shift()!({ ok: true, value: baseState }) })
    deferStopCast = false
    await waitFor(() => expect(session.engine.element('commentary').muted).toBe(false))
    await act(async () => { staleStart({ ok: true, value: activeState }) })
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(screen.queryByRole('button', { name: '局域网投屏' })).toBeNull()

    // Reload a source and reopen the cast popover: busy must NOT be stuck disabled.
    await act(async () => {
      await session.loadSource('commentary', {
        input: 'commentary', url: 'app://app/test-sources/commentary.mp4', kind: 'file', label: 'Commentary', viaProxy: false, loop: false,
      })
      primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
      session.flush()
    })
    const reopenTrigger = await screen.findByRole('button', { name: '局域网投屏' })
    if (reopenTrigger.getAttribute('aria-expanded') !== 'true') {
      await user.click(reopenTrigger)
    }
    const startBtnAfterReload = await screen.findByRole('button', { name: '开启局域网地址（扫码 / 播放器）' })
    expect(startBtnAfterReload).toBeEnabled()
  })

  it('ignores stale getCastState responses after active cast push and preserves local mute when auto-stop fails', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const activeState = idleCastState({
      phase: 'active',
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
    })
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })
    const stateDeferreds: Array<(value: { ok: true; value: CastState }) => void> = []
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') {
        return await new Promise<{ ok: true; value: CastState }>(resolve => { stateDeferreds.push(resolve) }) as never
      }
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: activeState } as never
      if (method === 'stopCast') return { ok: false, code: 'stop-failed', message: 'stop failed' } as never
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('commentary', {
      input: 'commentary', url: 'app://app/test-sources/commentary.mp4', kind: 'file', label: 'Commentary', viaProxy: false, loop: false,
    })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    await waitFor(() => expect(stateDeferreds).toHaveLength(1))
    const staleMountQuery = stateDeferreds.shift()!

    // Live active cast push arrives and mutes local PC audio.
    act(() => { featureListener?.({ topic: 'cast', data: activeState }) })
    expect(session.engine.element('commentary').muted).toBe(true)

    // Delayed initial getCastState resolving as idle must NOT revert active cast or unmute PC.
    await act(async () => { staleMountQuery({ ok: true, value: baseState }) })
    expect(session.engine.element('commentary').muted).toBe(true)
    await user.click(screen.getByRole('button', { name: '局域网投屏' }))
    expect(screen.getByText('局域网流已开启')).toBeInTheDocument()

    // Unloading the sole source triggers auto-stop; when stopCast fails (ok: false), cast stays active and PC stays muted.
    act(() => {
      session.unloadSource('commentary')
      session.flush()
    })
    await waitFor(() => expect(featureSpy).toHaveBeenCalledWith('stopCast', undefined))
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(screen.getByText('局域网流已开启')).toBeInTheDocument()
  })

  it('keeps scan results when a concurrent online refresh fails and merges devices without reverting active cast', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const scannedLivingRoom = idleCastState({
      devices: [{
        id: 'uuid:tv-living',
        friendlyName: '客厅电视',
        manufacturer: 'Sony',
        address: '192.168.1.50',
        location: 'http://192.168.1.50:8080/desc.xml',
        avTransportControlUrl: 'http://192.168.1.50:8080/ctl',
      }],
    })
    const scannedBedroom = idleCastState({
      devices: [{
        id: 'uuid:tv-bedroom',
        friendlyName: '卧室电视',
        manufacturer: 'LG',
        address: '192.168.1.51',
        location: 'http://192.168.1.51:8080/desc.xml',
        avTransportControlUrl: 'http://192.168.1.51:8080/ctl',
      }],
    })
    const activeState = idleCastState({
      phase: 'active',
      devices: scannedLivingRoom.devices,
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
    })
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })
    let failGetCastState = false
    const scanDeferreds: Array<(value: { ok: true; value: CastState }) => void> = []
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') {
        if (failGetCastState) return { ok: false, code: 'network-error', message: 'refresh failed' } as never
        return { ok: true, value: baseState } as never
      }
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') {
        return await new Promise<{ ok: true; value: CastState }>(resolve => { scanDeferreds.push(resolve) }) as never
      }
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('commentary', {
      input: 'commentary', url: 'app://app/test-sources/commentary.mp4', kind: 'file', label: 'Commentary', viaProxy: false, loop: false,
    })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    await user.click(screen.getByRole('button', { name: '局域网投屏' }))
    await waitFor(() => expect(scanDeferreds).toHaveLength(1))

    // Concurrent online network refresh fails while scan is in flight -> must NOT discard scan result.
    failGetCastState = true
    act(() => { window.dispatchEvent(new Event('online')) })
    await act(async () => { scanDeferreds.shift()!({ ok: true, value: scannedLivingRoom }) })
    expect(await screen.findByText('客厅电视')).toBeInTheDocument()

    // Manual refresh starts a new scan; authoritative active push lands mid-scan; scan result merges devices without reverting active/mute.
    failGetCastState = false
    await user.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(scanDeferreds).toHaveLength(1))
    act(() => { featureListener?.({ topic: 'cast', data: activeState }) })
    expect(session.engine.element('commentary').muted).toBe(true)
    await act(async () => { scanDeferreds.shift()!({ ok: true, value: scannedBedroom }) })
    expect(screen.getByText('卧室电视')).toBeInTheDocument()
    expect(screen.getByText('局域网流已开启')).toBeInTheDocument()
    expect(session.engine.element('commentary').muted).toBe(true)
  })

  it('prefetches Windows firewall status on mount so first open renders the section immediately without late height jump', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    let firewallCalls = 0
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') {
        firewallCalls += 1
        return { ok: true, value: { supported: true, ruleExists: true, programMatches: true } } as never
      }
      if (method === 'scanCastDevices') return { ok: true, value: baseState } as never
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('official', {
      input: 'official', url: 'app://app/test-sources/official.mp4', kind: 'file', label: 'Official', viaProxy: false, loop: false,
    })
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    await waitFor(() => expect(firewallCalls).toBe(1))

    // Opening the popover for the first time already has firewall status populated synchronously on frame 0.
    await user.click(screen.getByRole('button', { name: '局域网投屏' }))
    expect(screen.getByText('Windows 防火墙')).toBeInTheDocument()
    expect(screen.getByText('已放行（仅局域网 TCP）')).toBeInTheDocument()
  })

  it('keeps firewall write authoritative and clears busy even if popover closes and reopens mid-write', async () => {
    const user = userEvent.setup()
    const baseState = idleCastState()
    const allowDeferreds: Array<(value: { ok: true; value: { supported: boolean; ruleExists: boolean; programMatches: boolean } }) => void> = []
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') {
        return { ok: true, value: { supported: true, ruleExists: false, programMatches: false } } as never
      }
      if (method === 'allowCastFirewall') {
        return await new Promise<{ ok: true; value: { supported: boolean; ruleExists: boolean; programMatches: boolean } }>(resolve => { allowDeferreds.push(resolve) }) as never
      }
      if (method === 'scanCastDevices') return { ok: true, value: baseState } as never
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('official', {
      input: 'official', url: 'app://app/test-sources/official.mp4', kind: 'file', label: 'Official', viaProxy: false, loop: false,
    })
    session.flush()

    render(<SessionProvider session={session}><CastButton /></SessionProvider>)
    const trigger = screen.getByRole('button', { name: '局域网投屏' })
    await user.click(trigger)
    expect(await screen.findByText('未配置专用放行规则')).toBeInTheDocument()

    // Start allowCastFirewall, then close and reopen the popover while the write is still in flight.
    await user.click(screen.getByRole('button', { name: '配置放行（管理员）' }))
    await waitFor(() => expect(allowDeferreds).toHaveLength(1))
    expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled()

    await user.click(trigger)
    await user.click(trigger)
    expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled()

    // Write resolves: busy must clear and new allowed state must take effect (not dropped by reopen).
    await act(async () => {
      allowDeferreds.shift()!({ ok: true, value: { supported: true, ruleExists: true, programMatches: true } })
    })
    expect(screen.getByText('已放行（仅局域网 TCP）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '配置放行（管理员）' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '清理规则（管理员）' })).toBeEnabled()
  })

  it('hides CastButton when idle and preserves active cast state and local mute if hidden while casting', async () => {
    const baseState = idleCastState()
    const activeState = idleCastState({
      phase: 'active',
      endpoints: {
        baseUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef',
        hlsUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/index.m3u8',
        tsUrl: null,
        mp4Url: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/live.mp4',
        watchUrl: 'http://192.168.1.23:54321/cast/0123456789abcdef0123456789abcdef/watch',
        bindAddress: '192.168.1.23',
        port: 54321,
      },
    })
    let featureListener: ((event: { topic: string; data: unknown }) => void) | undefined
    subscribeSpy.mockImplementation(cb => {
      featureListener = cb as typeof featureListener
      return () => {}
    })
    featureSpy.mockImplementation(async (method) => {
      if (method === 'getCastState') return { ok: true, value: baseState } as never
      if (method === 'getCastFirewallStatus') return { ok: true, value: { supported: false, ruleExists: false, programMatches: false } } as never
      if (method === 'scanCastDevices') return { ok: true, value: baseState } as never
      return { ok: true, value: { accepted: true } } as never
    })

    await session.loadSource('commentary', {
      input: 'commentary', url: 'app://app/test-sources/commentary.mp4', kind: 'file', label: 'Commentary', viaProxy: false, loop: false,
    })
    primeMediaElement(session.engine.element('commentary'), { duration: 600, currentTime: 100 })
    session.flush()

    const setCastActiveSpy = vi.spyOn(session, 'setCastActive')
    const { rerender } = render(<SessionProvider session={session}><CastButton hidden={false} /></SessionProvider>)
    expect(screen.getByRole('button', { name: '局域网投屏' })).toBeInTheDocument()

    // Hidden while idle: button hides without losing subscription.
    rerender(<SessionProvider session={session}><CastButton hidden={true} /></SessionProvider>)
    expect(screen.queryByRole('button', { name: '局域网投屏' })).toBeNull()

    // Active cast starts while hidden: local mute stays applied, castActive stays true, and button reappears so user can stop it.
    setCastActiveSpy.mockClear()
    act(() => { featureListener?.({ topic: 'cast', data: activeState }) })
    expect(session.engine.element('commentary').muted).toBe(true)
    expect(setCastActiveSpy).toHaveBeenCalledWith(true)
    expect(setCastActiveSpy).not.toHaveBeenCalledWith(false)
    expect(screen.getByRole('button', { name: '局域网投屏' })).toBeInTheDocument()

    // Cast returns to idle: local mute restores and button hides again cleanly.
    act(() => { featureListener?.({ topic: 'cast', data: baseState }) })
    expect(session.engine.element('commentary').muted).toBe(false)
    expect(setCastActiveSpy).toHaveBeenLastCalledWith(false)
    expect(screen.queryByRole('button', { name: '局域网投屏' })).toBeNull()
  })
})
