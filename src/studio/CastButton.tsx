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

export function CastButton(): React.ReactNode {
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
  const [firewallBusy, setFirewallBusy] = useState(false)
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem, problemDetail] = useErrorState()
  const savedMuteRef = useRef<{ official: boolean; commentary: boolean } | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAutoFollowAtRef = useRef(0)

  const officialLoaded = media.official.status !== 'empty'
  const commentaryLoaded = media.commentary.status !== 'empty'
  const anyLoaded = officialLoaded || commentaryLoaded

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

  // Subscribe to main-process cast state updates.
  useEffect(() => {
    let live = true
    const off = apiClient.subscribeFeatures(event => {
      if (!live || event.topic !== 'cast' || !event.data || typeof event.data !== 'object') return
      const next = event.data as CastState
      setCast(next)
      if (next.selectedInterface) {
        setSelectedInterface(prev => prev || next.selectedInterface!)
      }
    })
    void apiClient.feature('getCastState', undefined).then(result => {
      if (!live || !result.ok) return
      setCast(result.value)
      if (result.value.selectedInterface) setSelectedInterface(result.value.selectedInterface)
    }).catch(() => {})
    return () => { live = false; off() }
  }, [])

  // Decision 3 (Option B): automatically scan LAN DLNA devices when opening the popover,
  // and query read-only Windows firewall status (no UAC).
  useEffect(() => {
    if (!menu.open) return
    let cancelled = false
    setProblem(null)
    void apiClient.feature('getCastFirewallStatus', undefined).then(res => {
      if (!cancelled && res.ok) setFirewall(res.value)
    }).catch(() => {})
    void apiClient.feature('getCastState', undefined).then(result => {
      if (cancelled || !result.ok) return
      setCast(result.value)
      const iface = selectedInterface || result.value.selectedInterface || undefined
      if (iface) setSelectedInterface(iface)
      void apiClient.feature('scanCastDevices', iface ? { bindAddress: iface } : undefined).then(scanRes => {
        if (!cancelled && scanRes.ok) setCast(scanRes.value)
      }).catch(() => {})
    }).catch(() => {})
    return () => { cancelled = true }
  }, [menu.open])

  const castActive = cast !== null && (cast.phase === 'active' || cast.phase === 'rebuilding' || cast.phase === 'starting')

  // Continuously sample and report steady 1.0x renderer fragment anchors while casting.
  useEffect(() => {
    if (!cast || (cast.phase !== 'active' && cast.phase !== 'rebuilding')) return
    const report = () => {
      const pair = session.engine.castAnchorPair()
      if (pair) {
        void apiClient.feature('reportCastAnchor', {
          official: pair.official,
          commentary: pair.commentary,
        }).catch(() => {})
        return
      }
      const singleOfficial = session.engine.castAnchor('official')
      const singleCommentary = session.engine.castAnchor('commentary')
      if (singleOfficial || singleCommentary) {
        void apiClient.feature('reportCastAnchor', {
          ...(singleOfficial ? { official: singleOfficial } : {}),
          ...(singleCommentary ? { commentary: singleCommentary } : {}),
        }).catch(() => {})
      }
    }
    report()
    const timer = setInterval(report, 1_000)
    return () => clearInterval(timer)
  }, [cast?.phase, session])

  // Restore local mute state when cast stops or component unmounts.
  const restoreLocalMute = useCallback(() => {
    if (!savedMuteRef.current) return
    const prev = savedMuteRef.current
    savedMuteRef.current = null
    session.setMuted('official', prev.official)
    session.setMuted('commentary', prev.commentary)
  }, [session])

  useEffect(() => {
    if (cast && (cast.phase === 'idle' || cast.phase === 'error')) {
      restoreLocalMute()
    }
  }, [cast?.phase, restoreLocalMute])

  // Optional auto-follow: keep PC video + danmaku aligned with the cast client's reported playhead.
  useEffect(() => {
    if (!followCastProgress || cast?.phase !== 'active') return
    const sync = cast.syncStatus
    if (sync.clientState !== 'playing' || sync.pcAheadSeconds === null) return
    if (Math.abs(sync.pcAheadSeconds) <= 0.8) return
    const now = Date.now()
    if (now - lastAutoFollowAtRef.current < 5_000) return
    lastAutoFollowAtRef.current = now
    void session.seekLinkedPlayback(-sync.pcAheadSeconds)
  }, [followCastProgress, cast?.phase, cast?.syncStatus.updatedAt, cast?.syncStatus.pcAheadSeconds, cast?.syncStatus.clientState, session])

  useEffect(() => () => {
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

  const applyLocalMuteIfEnabled = useCallback(() => {
    if (!muteLocalOnCast) return
    if (!savedMuteRef.current) {
      savedMuteRef.current = {
        official: session.snapshot.settings.muted.official,
        commentary: session.snapshot.settings.muted.commentary,
      }
    }
    session.setMuted('official', true)
    session.setMuted('commentary', true)
  }, [muteLocalOnCast, session])

  const startOrPush = async (deviceId?: string | null) => {
    setBusy(true)
    setProblem(null)
    try {
      if (deviceId && cast?.phase === 'active' && cast.endpoints) {
        const res = await apiClient.feature('pushCastDevice', { deviceId, format })
        if (!res.ok) { setProblem(res); return }
        setCast(res.value)
        if (res.value.error) setProblem(displayError(res.value.error, res.value.error))
        return
      }
      const anchors = sampleCurrentAnchors()
      const res = await apiClient.feature('startCast', {
        ...(selectedInterface ? { bindAddress: selectedInterface } : {}),
        videoRole,
        audioRole,
        format,
        ...(deviceId ? { deviceId } : {}),
        ...(anchors ? { anchors } : {}),
      })
      if (!res.ok) { setProblem(res); return }
      setCast(res.value)
      if (res.value.phase === 'active' || res.value.phase === 'rebuilding') {
        applyLocalMuteIfEnabled()
      }
      if (res.value.error) setProblem(displayError(res.value.error, res.value.error))
    } catch (caught) {
      setProblem(displayError(caught, '局域网投屏操作失败'))
    } finally {
      setBusy(false)
    }
  }

  const stopCast = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const res = await apiClient.feature('stopCast', undefined)
      if (!res.ok) { setProblem(res); return }
      setCast(res.value)
      restoreLocalMute()
    } catch (caught) {
      setProblem(displayError(caught, '停止投屏失败'))
    } finally {
      setBusy(false)
    }
  }

  const triggerScan = async (ifaceOverride?: string) => {
    setProblem(null)
    const iface = ifaceOverride ?? (selectedInterface || undefined)
    try {
      const res = await apiClient.feature('scanCastDevices', iface ? { bindAddress: iface } : undefined)
      if (!res.ok) { setProblem(res); return }
      setCast(res.value)
    } catch (caught) {
      setProblem(displayError(caught, '扫描局域网设备失败'))
    }
  }

  const syncPcToCast = async () => {
    const ahead = cast?.syncStatus.pcAheadSeconds
    if (ahead === null || ahead === undefined || Math.abs(ahead) < 0.05) return
    lastAutoFollowAtRef.current = Date.now()
    await session.seekLinkedPlayback(-ahead)
  }

  const updateFirewall = async (action: 'allow' | 'remove') => {
    setFirewallBusy(true)
    setProblem(null)
    try {
      const res = await apiClient.feature(action === 'allow' ? 'allowCastFirewall' : 'removeCastFirewall', undefined)
      if (!res.ok) { setProblem(res); return }
      setFirewall(res.value)
    } catch (caught) {
      setProblem(displayError(caught, '防火墙规则操作失败'))
    } finally {
      setFirewallBusy(false)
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

  if (!anyLoaded) return null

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
          detail="避免电脑与电视/平板回声叠音"
          checked={muteLocalOnCast}
          onChange={checked => {
            setMuteLocalOnCast(checked)
            if (castActive) {
              if (checked) applyLocalMuteIfEnabled()
              else restoreLocalMute()
            }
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
              <span>扫码播放（iPad / iPhone Safari）与局域网地址</span>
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
                  使用同局域网的 iPad / iPhone 相机扫码可在 Safari 打开播放页并尝试系统隔空播放（AirPlay）；也可复制下方地址在支持局域网 HLS/TS 的播放器中打开。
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
                  detail="自动调整本机画面与弹幕，贴近投屏端播放位置"
                  checked={followCastProgress}
                  onChange={setFollowCastProgress}
                />
              </div>
            )}
          </div>
        )}

        {firewall?.supported && (
          <div className="cast-section">
            <div className="cast-section-head">
              <span>Windows 防火墙</span>
              <span className={`cast-clients ${firewall.ruleExists && firewall.programMatches ? 'is-connected' : ''}`.trim()}>
                {firewall.ruleExists
                  ? firewall.programMatches ? '已放行（专用/公用）' : '规则路径需更新'
                  : '未配置专用放行规则'}
              </span>
            </div>
            <div className="cast-copy-row">
              <button type="button" className="cast-copy-btn" disabled={firewallBusy} onClick={() => void updateFirewall('allow')}>
                {firewallBusy ? '处理中…' : '配置放行（管理员）'}
              </button>
              <button
                type="button"
                className="cast-copy-btn"
                disabled={firewallBusy || !firewall.ruleExists}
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
