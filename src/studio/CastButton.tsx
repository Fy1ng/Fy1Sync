import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CastAnchorsInput, CastState, CastStreamFormat } from '../../electron/cast/castManager'
import type { CastFirewallStatus } from '../../electron/cast/windowsFirewall'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { SourceRole } from '../core/types'
import { displayError } from '../core/errorDetails'
import { ErrorText, useErrorState } from '../ui/ErrorDetails'
import { Icon, Popover, Segmented, Switch, usePopover } from './kit'
import { buildQrSvgPath, encodeQrMatrix } from './qrSvg'

const ROLE_LABELS: Record<SourceRole, string> = {
  official: '画面',
  commentary: '解说',
}

const IS_WINDOWS_CLIENT = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string'
}

function isCastDevice(value: CastState['activeDevice']): boolean {
  return !!value
    && typeof value.id === 'string'
    && typeof value.friendlyName === 'string'
    && typeof value.address === 'string'
    && (value.manufacturer === undefined || typeof value.manufacturer === 'string')
    && (value.modelName === undefined || typeof value.modelName === 'string')
}

function readCastState(value: unknown): CastState | null {
  if (!value || typeof value !== 'object') return null
  const state = value as CastState
  const { phase, interfaces, devices, activeDevice, endpoints, compatibility, stats, syncStatus } = state
  if (phase !== 'idle' && phase !== 'starting' && phase !== 'active' && phase !== 'rebuilding' && phase !== 'error') return null
  if (!Array.isArray(interfaces) || !interfaces.every(item => item
    && typeof item.address === 'string' && typeof item.name === 'string' && typeof item.isVirtual === 'boolean')) return null
  if (!Array.isArray(devices) || !devices.every(isCastDevice) || (activeDevice !== null && !isCastDevice(activeDevice))) return null
  if (!isNullableString(state.selectedInterface) || !isNullableString(state.notice) || !isNullableString(state.error)) return null
  if (typeof state.scanning !== 'boolean' || typeof state.noClientWarning !== 'boolean') return null
  if (endpoints !== null && (!endpoints || typeof endpoints.hlsUrl !== 'string'
    || typeof endpoints.watchUrl !== 'string' || !isNullableString(endpoints.tsUrl))) return null
  if (compatibility !== null && (!compatibility || !isNullableString(compatibility.videoCodec)
    || typeof compatibility.supportsTsOutput !== 'boolean')) return null
  if (!stats || !Number.isFinite(stats.activeClients) || !syncStatus) return null
  if (syncStatus.pcAheadSeconds !== null && !Number.isFinite(syncStatus.pcAheadSeconds)) return null
  if (syncStatus.updatedAt !== null && !Number.isFinite(syncStatus.updatedAt)) return null
  const clientState = syncStatus.clientState
  if (clientState !== null && clientState !== 'playing' && clientState !== 'paused' && clientState !== 'buffering') return null
  return state
}

function resolveSelectedInterface(previous: string, state: CastState | null): string {
  if (!state) return ''
  if (previous && state.interfaces.some(item => item.address === previous)) {
    return previous
  }
  return state.selectedInterface ?? state.interfaces[0]?.address ?? ''
}

function isCastActive(state: CastState | null): boolean {
  return state !== null && (state.phase === 'active' || state.phase === 'rebuilding' || state.phase === 'starting')
}

export function CastButton({ hidden = false }: { hidden?: boolean } = {}): React.ReactNode {
  const session = useSession()
  const { media } = useSessionSnapshot()
  const menu = usePopover()
  const [cast, setCast] = useState<CastState | null>(null)
  const [selectedInterface, setSelectedInterface] = useState<string>('')
  const [videoRole, setVideoRole] = useState<SourceRole>('official')
  const [audioRole, setAudioRole] = useState<SourceRole>('commentary')
  const [format, setFormat] = useState<CastStreamFormat>('hls')
  const [muteLocalOnCast, setMuteLocalOnCast] = useState(true)
  const [followCastProgress, setFollowCastProgress] = useState(false)
  const [firewall, setFirewall] = useState<CastFirewallStatus | null>(null)
  const [firewallFailed, setFirewallFailed] = useState(false)
  const [firewallBusy, setFirewallBusy] = useState(false)
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem, problemDetail] = useErrorState()
  const localMuteAppliedRef = useRef(false)
  const muteLocalOnCastRef = useRef(muteLocalOnCast)
  const castRef = useRef<CastState | null>(null)
  const castOpSeqRef = useRef(0)
  const castStateRevRef = useRef(0)
  const querySeqRef = useRef(0)
  const scanSeqRef = useRef(0)
  const firewallQuerySeqRef = useRef(0)
  const firewallOpSeqRef = useRef(0)
  const firewallWriteRevRef = useRef(0)
  const firewallBusyRef = useRef(false)
  const mountedRef = useRef(true)
  const selectedInterfaceRef = useRef('')
  const autoStopInFlightRef = useRef(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAutoFollowAtRef = useRef(0)

  muteLocalOnCastRef.current = muteLocalOnCast
  castRef.current = cast
  selectedInterfaceRef.current = selectedInterface

  const officialLoaded = media.official.status !== 'empty'
  const commentaryLoaded = media.commentary.status !== 'empty'
  const anyLoaded = officialLoaded || commentaryLoaded

  // Restore session-temporary local mute without ever overwriting persisted localStorage settings.
  const restoreLocalMute = useCallback(() => {
    if (!localMuteAppliedRef.current) return
    localMuteAppliedRef.current = false
    session.setTransientMute('official', null)
    session.setTransientMute('commentary', null)
  }, [session])

  const syncLocalMute = useCallback((active: boolean, wantMute: boolean) => {
    if (active && wantMute) {
      if (!localMuteAppliedRef.current) {
        localMuteAppliedRef.current = true
        session.setTransientMute('official', true)
        session.setTransientMute('commentary', true)
      }
    } else {
      restoreLocalMute()
    }
  }, [session, restoreLocalMute])

  const applyCastState = useCallback((value: unknown, options?: { authoritative?: boolean }) => {
    if (options?.authoritative) castStateRevRef.current += 1
    const next = readCastState(value)
    castRef.current = next
    setCast(next)
    setSelectedInterface(prev => resolveSelectedInterface(prev, next))
    syncLocalMute(isCastActive(next), muteLocalOnCastRef.current)
    return next
  }, [syncLocalMute])

  const applyQueryCastState = useCallback((value: unknown, baseRev: number, querySeq: number): CastState | null => {
    if (baseRev !== castStateRevRef.current || querySeq !== querySeqRef.current) {
      return castRef.current
    }
    return applyCastState(value)
  }, [applyCastState])

  const applyScanCastState = useCallback((value: unknown, baseRev: number, scanSeq: number): void => {
    if (scanSeq !== scanSeqRef.current) return
    if (baseRev === castStateRevRef.current) {
      applyCastState(value)
      return
    }
    const scanned = readCastState(value)
    if (!scanned) return
    setCast(current => {
      if (!current) return current
      const merged: CastState = { ...current, devices: scanned.devices, scanning: scanned.scanning }
      castRef.current = merged
      return merged
    })
  }, [applyCastState])

  // Keep default video/audio role valid when only one source is loaded.
  useEffect(() => {
    if (officialLoaded && commentaryLoaded) return
    if (officialLoaded && !commentaryLoaded) {
      setVideoRole('official')
      setAudioRole('official')
    } else if (!officialLoaded && commentaryLoaded) {
      setVideoRole('commentary')
      setAudioRole('commentary')
    }
  }, [officialLoaded, commentaryLoaded])

  const refreshFirewallStatus = useCallback(() => {
    if (firewallBusyRef.current) return
    const baseRev = firewallWriteRevRef.current
    const seq = ++firewallQuerySeqRef.current
    setFirewallFailed(false)
    void apiClient.feature('getCastFirewallStatus', undefined).then(res => {
      if (!mountedRef.current || seq !== firewallQuerySeqRef.current || baseRev !== firewallWriteRevRef.current || firewallBusyRef.current) return
      if (res.ok) {
        setFirewall(res.value)
        setFirewallFailed(false)
      } else {
        setFirewallFailed(true)
      }
    }).catch(() => {
      if (!mountedRef.current || seq !== firewallQuerySeqRef.current || baseRev !== firewallWriteRevRef.current || firewallBusyRef.current) return
      setFirewallFailed(true)
    })
  }, [])

  // Subscribe to main-process cast state updates, prewarm firewall status, and refresh interfaces on OS network changes.
  useEffect(() => {
    mountedRef.current = true
    let live = true
    const off = apiClient.subscribeFeatures(event => {
      if (live && event.topic === 'cast') applyCastState(event.data, { authoritative: true })
    })
    const refreshState = () => {
      const baseRev = castStateRevRef.current
      const querySeq = ++querySeqRef.current
      void apiClient.feature('getCastState', undefined).then(result => {
        if (live && result?.ok) applyQueryCastState(result.value, baseRev, querySeq)
      }).catch(() => {})
    }
    refreshState()
    refreshFirewallStatus()
    const onNetworkChange = () => refreshState()
    window.addEventListener('online', onNetworkChange)
    window.addEventListener('offline', onNetworkChange)
    return () => {
      live = false
      mountedRef.current = false
      firewallQuerySeqRef.current += 1
      firewallOpSeqRef.current += 1
      off()
      window.removeEventListener('online', onNetworkChange)
      window.removeEventListener('offline', onNetworkChange)
    }
  }, [applyCastState, applyQueryCastState, refreshFirewallStatus])

  // Decision 3 (Option B): refresh LAN interfaces, automatically scan LAN DLNA devices when
  // opening the popover, and refresh read-only Windows firewall status (no UAC).
  useEffect(() => {
    if (!menu.open) return
    let cancelled = false
    setProblem(null)
    refreshFirewallStatus()
    const baseRev = castStateRevRef.current
    const querySeq = ++querySeqRef.current
    const scanTokenBefore = scanSeqRef.current
    void apiClient.feature('getCastState', undefined).then(result => {
      if (cancelled || !result?.ok) return
      const next = applyQueryCastState(result.value, baseRev, querySeq)
      if (scanTokenBefore !== scanSeqRef.current) return
      const iface = resolveSelectedInterface(selectedInterfaceRef.current, next)
      const scanBaseRev = castStateRevRef.current
      const scanSeq = ++scanSeqRef.current
      void apiClient.feature('scanCastDevices', iface ? { bindAddress: iface } : undefined).then(scanRes => {
        if (!cancelled && scanRes?.ok) applyScanCastState(scanRes.value, scanBaseRev, scanSeq)
      }).catch(() => {})
    }).catch(() => {})
    return () => { cancelled = true }
  }, [menu.open, applyQueryCastState, applyScanCastState, refreshFirewallStatus])

  const castActive = isCastActive(cast)

  useEffect(() => {
    if (hidden && !castActive) menu.close()
  }, [hidden, castActive, menu.close])

  // Continuously sample and report renderer fragment anchors while casting, immediately
  // re-reporting when playbackRate recovers back to 1.0x after a brief micro-nudge.
  useEffect(() => {
    if (!cast || (cast.phase !== 'active' && cast.phase !== 'rebuilding')) return
    const report = () => {
      const pair = session.engine.castAnchorPair(undefined, { allowMicroRateNudge: true })
      if (pair) {
        void apiClient.feature('reportCastAnchor', {
          official: pair.official,
          commentary: pair.commentary,
        }).catch(() => {})
        return
      }
      const singleOfficial = session.engine.castAnchor('official', { allowMicroRateNudge: true })
      const singleCommentary = session.engine.castAnchor('commentary', { allowMicroRateNudge: true })
      if (singleOfficial || singleCommentary) {
        void apiClient.feature('reportCastAnchor', {
          ...(singleOfficial ? { official: singleOfficial } : {}),
          ...(singleCommentary ? { commentary: singleCommentary } : {}),
        }).catch(() => {})
      }
    }
    report()
    const timer = setInterval(report, 1_000)
    const onRateChange = () => report()
    const officialEl = session.engine.element('official')
    const commentaryEl = session.engine.element('commentary')
    officialEl.addEventListener('ratechange', onRateChange)
    commentaryEl.addEventListener('ratechange', onRateChange)
    return () => {
      clearInterval(timer)
      officialEl.removeEventListener('ratechange', onRateChange)
      commentaryEl.removeEventListener('ratechange', onRateChange)
    }
  }, [cast?.phase, session])

  useEffect(() => {
    syncLocalMute(castActive, muteLocalOnCast)
  }, [castActive, muteLocalOnCast, syncLocalMute])

  useEffect(() => {
    session.setCastActive(castActive)
  }, [castActive, session])

  useEffect(() => () => {
    session.setCastActive(false)
  }, [session])

  // Stop LAN cast automatically when all media sources have been unloaded so ports do not linger.
  useEffect(() => {
    if (anyLoaded || !castActive) {
      autoStopInFlightRef.current = false
      return
    }
    if (autoStopInFlightRef.current) return
    autoStopInFlightRef.current = true
    const opSeq = ++castOpSeqRef.current
    // Keep controls busy until auto-stop finishes so the user cannot fire a concurrent stopCast.
    setBusy(true)
    void apiClient.feature('stopCast', undefined).then(res => {
      if (opSeq !== castOpSeqRef.current) return
      if (res.ok) applyCastState(res.value, { authoritative: true })
      else syncLocalMute(isCastActive(castRef.current), muteLocalOnCastRef.current)
    }).catch(() => {
      if (opSeq === castOpSeqRef.current) {
        syncLocalMute(isCastActive(castRef.current), muteLocalOnCastRef.current)
      }
    }).finally(() => {
      autoStopInFlightRef.current = false
      if (opSeq === castOpSeqRef.current) setBusy(false)
    })
  }, [anyLoaded, castActive, applyCastState, syncLocalMute])

  // Optional auto-follow: keep PC video + danmaku aligned with the cast client's reported playhead.
  // Passes `{ internal: true, silentAtEdge: true }` so cross-branch sync does not classify this as manual seek.
  useEffect(() => {
    if (!followCastProgress || cast?.phase !== 'active') return
    const sync = cast.syncStatus
    if (sync.clientState !== 'playing' || sync.pcAheadSeconds === null || sync.updatedAt === null) return
    if (Math.abs(sync.pcAheadSeconds) <= 0.8) return
    const now = Date.now()
    if (now - sync.updatedAt > 10_000) return
    if (now - lastAutoFollowAtRef.current < 5_000) return
    lastAutoFollowAtRef.current = now
    void session.seekLinkedPlayback(-sync.pcAheadSeconds, { internal: true, silentAtEdge: true })
  }, [followCastProgress, cast?.phase, cast?.syncStatus.updatedAt, cast?.syncStatus.pcAheadSeconds, cast?.syncStatus.clientState, session])

  useEffect(() => () => {
    castOpSeqRef.current += 1
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    restoreLocalMute()
  }, [restoreLocalMute])

  const sampleCurrentAnchors = useCallback((): CastAnchorsInput | undefined => {
    const pair = session.engine.castAnchorPair()
    if (pair) return { official: pair.official, commentary: pair.commentary }
    const off = session.engine.castAnchor('official')
    const com = session.engine.castAnchor('commentary')
    if (!off && !com) return undefined
    return { ...(off ? { official: off } : {}), ...(com ? { commentary: com } : {}) }
  }, [session])

  const startOrPush = async (deviceId?: string | null) => {
    const opSeq = ++castOpSeqRef.current
    setBusy(true)
    setProblem(null)
    try {
      if (deviceId && cast?.phase === 'active' && cast.endpoints) {
        const res = await apiClient.feature('pushCastDevice', { deviceId, format })
        if (opSeq !== castOpSeqRef.current) return
        if (!res.ok) { setProblem(res); return }
        const next = applyCastState(res.value, { authoritative: true })
        if (next?.error) setProblem(displayError(next.error, next.error))
        return
      }
      const effectiveInterface = resolveSelectedInterface(selectedInterface, cast)
      if (effectiveInterface !== selectedInterface) setSelectedInterface(effectiveInterface)
      const anchors = sampleCurrentAnchors()
      const res = await apiClient.feature('startCast', {
        ...(effectiveInterface ? { bindAddress: effectiveInterface } : {}),
        videoRole,
        audioRole,
        format,
        ...(deviceId ? { deviceId } : {}),
        ...(anchors ? { anchors } : {}),
      })
      if (opSeq !== castOpSeqRef.current) return
      if (!res.ok) { setProblem(res); return }
      const next = applyCastState(res.value, { authoritative: true })
      if (next?.error) setProblem(displayError(next.error, next.error))
    } catch (caught) {
      if (opSeq === castOpSeqRef.current) setProblem(displayError(caught, '局域网投屏操作失败'))
    } finally {
      if (opSeq === castOpSeqRef.current) setBusy(false)
    }
  }

  const stopCast = async () => {
    const opSeq = ++castOpSeqRef.current
    setBusy(true)
    setProblem(null)
    try {
      const res = await apiClient.feature('stopCast', undefined)
      if (opSeq !== castOpSeqRef.current) return
      if (!res.ok) { setProblem(res); return }
      applyCastState(res.value, { authoritative: true })
    } catch (caught) {
      if (opSeq === castOpSeqRef.current) setProblem(displayError(caught, '停止投屏失败'))
    } finally {
      if (opSeq === castOpSeqRef.current) setBusy(false)
    }
  }

  const triggerScan = async (ifaceOverride?: string) => {
    setProblem(null)
    const scanSeq = ++scanSeqRef.current
    let iface = ifaceOverride
    if (!iface) {
      const baseRev = castStateRevRef.current
      const querySeq = ++querySeqRef.current
      const stateRes = await apiClient.feature('getCastState', undefined).catch(() => null)
      if (scanSeq !== scanSeqRef.current) return
      if (stateRes?.ok) {
        const next = applyQueryCastState(stateRes.value, baseRev, querySeq)
        iface = resolveSelectedInterface(selectedInterfaceRef.current, next) || undefined
      } else {
        iface = selectedInterfaceRef.current || undefined
      }
    }
    try {
      const scanBaseRev = castStateRevRef.current
      const res = await apiClient.feature('scanCastDevices', iface ? { bindAddress: iface } : undefined)
      if (scanSeq !== scanSeqRef.current) return
      if (!res.ok) { setProblem(res); return }
      applyScanCastState(res.value, scanBaseRev, scanSeq)
    } catch (caught) {
      if (scanSeq === scanSeqRef.current) setProblem(displayError(caught, '扫描局域网设备失败'))
    }
  }

  const syncPcToCast = async () => {
    const ahead = cast?.syncStatus.pcAheadSeconds
    if (ahead === null || ahead === undefined || Math.abs(ahead) < 0.05) return
    lastAutoFollowAtRef.current = Date.now()
    await session.seekLinkedPlayback(-ahead)
  }

  const updateFirewall = async (action: 'allow' | 'remove') => {
    const opSeq = ++firewallOpSeqRef.current
    firewallWriteRevRef.current += 1
    firewallQuerySeqRef.current += 1
    firewallBusyRef.current = true
    setFirewallBusy(true)
    setProblem(null)
    try {
      const res = await apiClient.feature(action === 'allow' ? 'allowCastFirewall' : 'removeCastFirewall', undefined)
      if (!mountedRef.current || opSeq !== firewallOpSeqRef.current) return
      if (!res.ok) { setProblem(res); return }
      firewallWriteRevRef.current += 1
      setFirewall(res.value)
      setFirewallFailed(false)
    } catch (caught) {
      if (mountedRef.current && opSeq === firewallOpSeqRef.current) setProblem(displayError(caught, '防火墙规则操作失败'))
    } finally {
      if (opSeq === firewallOpSeqRef.current) {
        firewallBusyRef.current = false
        if (mountedRef.current) setFirewallBusy(false)
      }
    }
  }

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedLabel(label)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedLabel(null), 1_800)
    } catch {
      setProblem('无法写入剪贴板，请手动复制')
    }
  }

  const qrSvg = useMemo(() => {
    const watchUrl = cast?.endpoints?.watchUrl
    if (!watchUrl) return null
    try {
      return buildQrSvgPath(encodeQrMatrix(watchUrl))
    } catch {
      return null
    }
  }, [cast?.endpoints?.watchUrl])

  if ((!anyLoaded && !castActive) || (hidden && !castActive)) return null

  const interfaces = cast?.interfaces ?? []
  const devices = cast?.devices ?? []
  const endpoints = cast?.endpoints ?? null
  const compat = cast?.compatibility ?? null
  const showNonH264Hint = Boolean(compat && !compat.supportsTsOutput)

  return (
    <div className="cast-control">
      <button
        type="button"
        className={`icon-btn ${castActive ? 'is-on' : ''}`.trim()}
        {...menu.trigger}
        aria-label="局域网投屏"
        title={cast?.activeDevice ? `投屏中：${cast.activeDevice.friendlyName}` : castActive ? '局域网投屏运行中' : '局域网投屏'}
      >
        <Icon name="cast" />
      </button>
      <Popover {...menu.popover} className="cast-menu" label="局域网投屏">
        <div className="cast-head">
          <strong>局域网投屏</strong>
          <span className={`cast-phase ${cast?.phase === 'active' ? 'is-live' : ''}`.trim()}>
            {cast?.phase === 'active'
              ? cast.activeDevice ? `已推送 · ${cast.activeDevice.friendlyName}` : '局域网流已开启'
              : cast?.phase === 'starting'
                ? '正在启动…'
                : cast?.phase === 'rebuilding'
                  ? '正在重新同步…'
                  : '未开启'}
          </span>
        </div>

        {interfaces.length > 1 ? (
          <label className="cast-field">
            <span>局域网网卡</span>
            <select
              value={selectedInterface}
              disabled={castActive || busy}
              onChange={event => {
                const nextIp = event.target.value
                setSelectedInterface(nextIp)
                void triggerScan(nextIp)
              }}
            >
              {interfaces.map(item => (
                <option key={item.address} value={item.address}>
                  {item.address} ({item.name}{item.isVirtual ? ' · 虚拟/代理' : ''})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="cast-meta">
            {interfaces[0]
              ? `局域网接口：${interfaces[0].address} (${interfaces[0].name})`
              : '未检测到可用的局域网私网 IPv4 网卡'}
          </p>
        )}

        {officialLoaded && commentaryLoaded && (
          <div className="cast-tracks">
            <div className="cast-row">
              <span>投屏画面</span>
              <Segmented<SourceRole>
                label="投屏画面来源"
                value={videoRole}
                disabled={castActive || busy}
                onChange={setVideoRole}
                options={[
                  { value: 'official', label: ROLE_LABELS.official },
                  { value: 'commentary', label: ROLE_LABELS.commentary },
                ]}
              />
            </div>
            <div className="cast-row">
              <span>投屏声音</span>
              <Segmented<SourceRole>
                label="投屏声音来源"
                value={audioRole}
                disabled={castActive || busy}
                onChange={setAudioRole}
                options={[
                  { value: 'commentary', label: ROLE_LABELS.commentary },
                  { value: 'official', label: ROLE_LABELS.official },
                ]}
              />
            </div>
          </div>
        )}

        <div className="cast-row">
          <span>推送格式</span>
          <Segmented<CastStreamFormat>
            label="推送格式"
            value={format}
            disabled={busy}
            onChange={setFormat}
            options={[
              { value: 'hls', label: 'HLS (默认)' },
              { value: 'mpegts', label: 'TS (兼容)' },
            ]}
          />
        </div>

        <Switch
          label="投屏时静音本机"
          checked={muteLocalOnCast}
          onChange={checked => {
            muteLocalOnCastRef.current = checked
            setMuteLocalOnCast(checked)
            syncLocalMute(castActive, checked)
          }}
        />

        <div className="cast-actions">
          {castActive ? (
            <button type="button" className="menu-item is-danger" disabled={busy} onClick={() => void stopCast()}>
              停止投屏并释放端口
            </button>
          ) : (
            <button
              type="button"
              className="menu-item cast-primary"
              disabled={busy || interfaces.length === 0}
              onClick={() => void startOrPush(null)}
            >
              开启局域网地址（扫码 / 播放器）
            </button>
          )}
        </div>

        <div className="cast-section">
          <div className="cast-section-head">
            <span>局域网电视 / DLNA 设备</span>
            <button type="button" className="cast-link-btn" disabled={cast?.scanning || interfaces.length === 0} onClick={() => void triggerScan()}>
              {cast?.scanning ? '扫描中…' : '刷新'}
            </button>
          </div>
          {devices.length === 0 ? (
            <p className="cast-empty">
              {cast?.scanning ? '正在通过选定网卡搜索 DLNA 设备…' : '暂未发现 DLNA 电视，可点击刷新或使用下方扫码/地址方式播放'}
            </p>
          ) : (
            <ul className="cast-device-list">
              {devices.map(device => (
                <li key={device.id} className="cast-device-item">
                  <div className="cast-device-info">
                    <strong>{device.friendlyName}</strong>
                    <small>{[device.manufacturer, device.modelName, device.address].filter(Boolean).join(' · ')}</small>
                  </div>
                  <button
                    type="button"
                    className="cast-push-btn"
                    disabled={busy}
                    onClick={() => void startOrPush(device.id)}
                  >
                    {cast?.activeDevice?.id === device.id ? '重推' : '推送'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {endpoints && (
          <div className="cast-section cast-share">
            <div className="cast-section-head">
              <span>扫码播放（手机 / 平板浏览器）与局域网地址</span>
              <span className={`cast-clients ${(cast?.stats.activeClients ?? 0) > 0 ? 'is-connected' : ''}`.trim()}>
                {(cast?.stats.activeClients ?? 0) > 0
                  ? `已连接 ${cast!.stats.activeClients}`
                  : '等待连接'}
              </span>
            </div>
            {qrSvg && (
              <div className="cast-qr-wrap">
                <svg className="cast-qr" viewBox={qrSvg.viewBox} role="img" aria-label="局域网扫码播放二维码">
                  <rect width="100%" height="100%" fill="#ffffff" />
                  <path d={qrSvg.pathData} fill="#111111" />
                </svg>
                <p className="cast-qr-note">
                  同一局域网内的 Android 和 iOS 手机、平板均可扫码在浏览器中低延迟播放。iOS Safari 同时支持隔空播放（AirPlay）。也可复制下方地址在支持 HLS/TS 的播放器中打开。
                </p>
              </div>
            )}
            <div className="cast-copy-row">
              <button type="button" className="cast-copy-btn" onClick={() => void copyText('hls', endpoints.hlsUrl)}>
                {copiedLabel === 'hls' ? '已复制 HLS' : '复制 HLS (.m3u8)'}
              </button>
              {endpoints.tsUrl && (
                <button type="button" className="cast-copy-btn" onClick={() => void copyText('ts', endpoints.tsUrl!)}>
                  {copiedLabel === 'ts' ? '已复制 TS' : '复制 TS (.ts)'}
                </button>
              )}
              <button type="button" className="cast-copy-btn" onClick={() => void copyText('watch', endpoints.watchUrl)}>
                {copiedLabel === 'watch' ? '已复制网页' : '复制扫码页'}
              </button>
            </div>
            {cast?.syncStatus.pcAheadSeconds !== null && cast?.syncStatus.pcAheadSeconds !== undefined && (
              <div className="cast-sync-box">
                <div className="cast-section-head">
                  <span className={Math.abs(cast.syncStatus.pcAheadSeconds) <= 0.6 ? 'cast-sync-ok' : 'cast-sync-lag'}>
                    {Math.abs(cast.syncStatus.pcAheadSeconds) <= 0.6
                      ? '本机与投屏端已基本同步'
                      : cast.syncStatus.pcAheadSeconds > 0
                        ? `投屏端落后本机 ${cast.syncStatus.pcAheadSeconds.toFixed(1)}s`
                        : `本机落后投屏端 ${Math.abs(cast.syncStatus.pcAheadSeconds).toFixed(1)}s`}
                  </span>
                  <button
                    type="button"
                    className="cast-push-btn"
                    disabled={Math.abs(cast.syncStatus.pcAheadSeconds) < 0.2}
                    onClick={() => void syncPcToCast()}
                  >
                    本机对齐投屏进度
                  </button>
                </div>
                <Switch
                  label="自动跟随投屏进度"
                  checked={followCastProgress}
                  onChange={setFollowCastProgress}
                />
              </div>
            )}
          </div>
        )}

        {(firewall?.supported || (firewall === null && IS_WINDOWS_CLIENT)) && (
          <div className="cast-section">
            <div className="cast-section-head">
              <span>Windows 防火墙</span>
              <span className={`cast-clients ${firewall?.ruleExists && firewall.programMatches ? 'is-connected' : ''}`.trim()}>
                {firewall === null
                  ? firewallFailed ? '状态检查失败' : '检查中…'
                  : firewall.ruleExists
                    ? firewall.programMatches ? '已放行（仅局域网 TCP）' : '规则需更新'
                    : '未配置专用放行规则'}
              </span>
            </div>
            <div className="cast-copy-row">
              <button type="button" className="cast-copy-btn" disabled={firewallBusy || (firewall === null && !firewallFailed)} onClick={() => void updateFirewall('allow')}>
                {firewallBusy ? '处理中…' : '配置放行（管理员）'}
              </button>
              <button
                type="button"
                className="cast-copy-btn"
                disabled={firewallBusy || !firewall?.ruleExists}
                onClick={() => void updateFirewall('remove')}
              >
                清理规则（管理员）
              </button>
            </div>
          </div>
        )}

        {showNonH264Hint && (
          <p className="cast-warn">
            当前视频编码为 {compat?.videoCodec?.toUpperCase()}，多数电视 DLNA 仅支持 H.264，且无法输出 MPEG-TS。建议在底栏将画质切为 1080p60（H.264），或使用支持 fMP4 HLS 的播放器打开链接。
          </p>
        )}

        {cast?.notice && <p className="cast-notice">{cast.notice}</p>}

        {cast?.noClientWarning && (
          <div className="cast-warn" role="status">
            <strong>暂未收到外部设备连接请求，请排查：</strong>
            <ol>
              <li>Windows 防火墙是否已放行 Fy1Sync（若当前 Wi-Fi/以太网被设为「公用网络」，放行专用网络后仍可能被拦截）；</li>
              <li>电视 / iPad 与电脑是否在同一局域网且路由器关闭了 AP 隔离；</li>
              <li>上方网卡是否误选了代理/虚拟机网卡。</li>
            </ol>
          </div>
        )}

        {problem && (
          <p className="form-error" role="alert">
            <ErrorText error={problemDetail ?? problem} message={problem} />
          </p>
        )}
      </Popover>
    </div>
  )
}
