import { useEffect, useState } from 'react'
import { MONITOR_CHANNEL, WAVE_BUCKETS, type AudioMonitorSnapshot, type AudioProbe, type SpectrumPair } from '../sync/audioMonitor'
import { AUDIO_BIN_HZ, AUDIO_RATE, SPECTRUM_FLOOR_DBFS, type LagCurve } from '../sync/audioMatch'
import './audioMonitor.css'

const phases = { idle: '等待测量', sampling: '初次测量', estimating: '估算时差', applying: '调整播放',
  verifying: '正在复核', done: '复核通过', failed: '未能完成' }

function useMonitor(): AudioMonitorSnapshot | null {
  const [snapshot, setSnapshot] = useState<AudioMonitorSnapshot | null>(null)
  useEffect(() => {
    document.title = '音频匹配监视器 · Fy1Sync'
    const channel = new BroadcastChannel(MONITOR_CHANNEL)
    let last = 0
    channel.onmessage = ({ data }: MessageEvent<AudioMonitorSnapshot>) => {
      if (!data || typeof data.enabled !== 'boolean') return
      last = performance.now()
      setSnapshot(data)
    }
    const read = () => {
      if (performance.now() - last > 3000) setSnapshot(null)
      channel.postMessage('snapshot')
    }
    read()
    const timer = window.setInterval(read, 250)
    return () => { window.clearInterval(timer); channel.close() }
  }, [])
  return snapshot
}

function Wave({ label, peaks }: { label: string; peaks: number[] }) {
  const start = WAVE_BUCKETS - peaks.length
  const outline = peaks.map((peak, i) => (start + i + 0.5) + ',' + (46 - peak * 44).toFixed(1)).join(' ')
  return <div className="am-wave">
    <span>{label}</span>
    <svg viewBox={'0 0 ' + WAVE_BUCKETS + ' 48'} preserveAspectRatio="none" role="img" aria-label={label + '音量包络'}>
      {peaks.length > 0 && <polygon points={start + ',46 ' + outline + ' ' + WAVE_BUCKETS + ',46'} />}
    </svg>
  </div>
}

const firstBin = 2
const octaves = Math.log2(AUDIO_RATE / 2 / (firstBin * AUDIO_BIN_HZ))
const traces = [{ role: 'official', label: '画面' }, { role: 'commentary', label: '解说' }] as const

function spectrumTrace(levels?: Float32Array) {
  const points: string[] = []
  let peakBin = 0, peakLevel = SPECTRUM_FLOOR_DBFS
  if (levels) for (let bin = firstBin; bin < levels.length; bin++) {
    const level = levels[bin]!
    const x = Math.log2(bin / firstBin) / octaves * 512
    points.push(x.toFixed(2) + ',' + Math.max(0, -level).toFixed(2))
    if (level > peakLevel) { peakLevel = level; peakBin = bin }
  }
  return { points: points.join(' '), peakHz: peakBin ? Math.round(peakBin * AUDIO_BIN_HZ) : null }
}

function Spectrum({ pair }: { pair?: SpectrumPair | null }) {
  const signals = traces.map(trace => ({ ...trace, ...spectrumTrace(pair?.[trace.role]) }))
  return <section aria-labelledby="am-spectrum-title" className="am-spectrum">
    <div className="am-heading"><h2 id="am-spectrum-title">实时频谱</h2><span>幅度 dBFS · 对数频率轴</span></div>
    <div className="am-spectrum-body">
      <div className="am-db-scale" aria-hidden="true"><span>0</span><span>−30</span><span>−60</span><span>−90</span></div>
      <div className="am-spectrum-plot">
        <svg viewBox="0 0 512 90" preserveAspectRatio="none" role="img" aria-label="画面和解说的频率与幅度">
          {signals.map(signal => signal.points && <polyline key={signal.role} className={'am-' + signal.role} points={signal.points} />)}
        </svg>
        {!pair && <span className="am-spectrum-empty">等待频谱样本</span>}
      </div>
      <div className="am-hz-scale" aria-hidden="true"><span>31.25 Hz</span><span>125 Hz</span><span>500 Hz</span><span>2 kHz</span><span>8 kHz</span></div>
    </div>
    <div className="am-spectrum-legend">{signals.map(signal => <span key={signal.role} className={'am-' + signal.role}>
      {signal.label}主峰 <b>{signal.peakHz === null ? '—' : signal.peakHz + ' Hz'}</b>
    </span>)}</div>
  </section>
}

function candidatePlot(curve: LagCurve) {
  const x = (lag: number) => 2 + (lag / curve.radius + 1) * 148
  const y = (value: number) => 69 - value * 62
  const points = curve.points.map(p => x(p.lag).toFixed(2) + ',' + y(p.strength).toFixed(2)).join(' ')
  return <div className="am-curve">
    <svg viewBox="0 0 300 72" preserveAspectRatio="none" role="img" aria-label="候选时差相对得分">
      <path className="am-zero" d="M150 0V70" />
      <polyline points={points} />
      <circle cx={x(curve.runnerLag)} cy={y(curve.runnerStrength)} r="2.8" className="am-runner" />
      <circle cx={x(curve.peakLag)} cy={y(1)} r="3" className="am-winner" />
    </svg>
    <div className="am-scale"><span>−{curve.radius.toFixed(2)} s</span><span>0</span><span>+{curve.radius.toFixed(2)} s</span></div>
  </div>
}

function Evidence({ title, probe, empty }: { title: string; probe?: AudioProbe | null; empty: string }) {
  const match = probe?.match
  const curve = probe?.curve
  const lag = match?.ok ? Math.round(match.lag * 1000) : null
  return <section className="am-evidence" aria-label={title}>
    <h3>{title}</h3>
    <div className="am-reading">
      <b>{lag === null ? '—' : (lag > 0 ? '+' : '') + lag}</b>{lag !== null && <small>ms</small>}
      {lag !== null && <span>{lag === 0 ? '同一时刻' : lag > 0 ? '画面领先' : '解说领先'}</span>}
    </div>
    {curve ? candidatePlot(curve) : <div className="am-empty-curve">{probe ? '当前样本没有候选曲线' : empty}</div>}
    {curve && <p className="am-ratio">粗匹配主次峰比 <b>{curve.peakRatio.toFixed(2)} 倍</b></p>}
    {curve?.refinement && <p className="am-ratio">精匹配峰值对比度 <b>{curve.refinement.contrast.toFixed(1)}</b>（门槛 {curve.refinement.required}）</p>}
    {match && !match.ok && <p className="am-rejected">{!curve ? match.message : !curve.refinement
      ? '粗匹配未能区分主峰与次峰' : curve.refinement.contrast < curve.refinement.required
      ? '精匹配峰值对比度不足' : '精匹配未能排除第二个候选时差'}</p>}
  </section>
}

export default function AudioMonitorPage() {
  const snapshot = useMonitor()
  const capture = snapshot?.capture
  const phase = snapshot?.phase ?? 'idle'
  const phaseText = !snapshot ? '连接主窗口中' : !snapshot.enabled ? '未启用音频匹配'
    : phase === 'done' && snapshot.dryRun ? '测量完成' : phases[phase]
  const seconds = capture?.bufferedSeconds ?? 0
  const message = !snapshot ? '等待主播放器发送采样数据'
    : !snapshot.enabled || phase === 'failed' ? snapshot.message
    : capture?.computing ? '正在比较候选时差'
    : phase === 'verifying' ? '正在采集调整后的新声音'
    : phase === 'done' ? (snapshot.dryRun ? '仅测量已完成，播放位置保持不变' : '已用新采集的声音确认剩余时差')
    : phase === 'applying' ? '正在调整两路播放位置'
    : phase === 'sampling' ? snapshot.message
    : seconds ? '在主窗口点击「仅测量」或「自动对齐」可查看本次匹配' : snapshot.message
  return <main className="audio-monitor">
    <header><h1>音频匹配监视器</h1><div className="am-state">
      <span className="am-phase" data-phase={phase}>{phaseText}</span>
      {snapshot?.finishedAt != null && <time>上次完成于 {new Date(snapshot.finishedAt).toLocaleTimeString('zh-CN', { hour12: false })}</time>}
    </div></header>
    <Spectrum pair={capture?.spectrum} />
    <section className="am-input" aria-labelledby="am-wave-title">
      <div className="am-heading"><h2 id="am-wave-title">两路声音</h2><span>最近 8 秒 · 峰值包络</span></div>
      <div className="am-scope">
        <Wave label="画面" peaks={capture?.official ?? []} />
        <Wave label="解说" peaks={capture?.commentary ?? []} />
        {!seconds && <div className="am-no-input">等待两路连续播放</div>}
      </div>
      <div className="am-scale am-time"><span>−8 s</span><span>−6</span><span>−4</span><span>−2</span><span>现在</span></div>
      <div className="am-caption"><span>{capture?.timebase === 'media' ? '源媒体时间' : '播放采样时钟'} · −60 至 0 dBFS</span><span>连续样本 <b>{seconds.toFixed(1)} s</b></span></div>
    </section>
    <section aria-labelledby="am-lag-title">
      <div className="am-heading"><h2 id="am-lag-title">候选时差</h2><span>● 主峰　○ 次峰</span></div>
      <div className="am-evidence-pair">
        <Evidence title="初测时差" probe={capture?.initial} empty="等待初次测量" />
        <Evidence title="复核残差" probe={capture?.verification} empty={snapshot?.dryRun ? '仅测量无需复核' : '等待调整后的新样本'} />
      </div>
      <p className="am-caption">横轴为候选时差，正值表示画面领先。每张曲线按自身最高得分归一化。</p>
    </section>
    <footer role="status">{message}</footer>
  </main>
}
