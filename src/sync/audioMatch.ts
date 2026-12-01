import { DEBUG_BUILD } from '../core/buildMode'

/** Paired mono PCM on the same presentation clock. Positive lag means official leads. */
export const AUDIO_RATE = 16000
const SIZE = 1024
const HOP = 160
const BANDS = 96
const WINDOW = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (SIZE - 1)))
const WINDOW_SUM = WINDOW.reduce((a, b) => a + b, 0)
export const AUDIO_BIN_HZ = AUDIO_RATE / SIZE
export const SPECTRUM_FLOOR_DBFS = -90
const BINS = Int32Array.from({ length: BANDS }, (_, i) => Math.round(12 + i * 467 / (BANDS - 1)))

const fftTables = new Map<number, { indices: Uint32Array; cos: Float64Array; sin: Float64Array }>()
function fft(real: Float64Array, imag: Float64Array, inverse = false): void {
  const size = real.length
  let table = fftTables.get(size)
  if (!table) {
    const indices = new Uint32Array(size)
    for (let i = 1; i < size; i++) indices[i] = (indices[i >> 1]! >> 1) | ((i & 1) * size / 2)
    table = { indices, cos: Float64Array.from({ length: size / 2 }, (_, i) => Math.cos(2 * Math.PI * i / size)),
      sin: Float64Array.from({ length: size / 2 }, (_, i) => Math.sin(2 * Math.PI * i / size)) }
    fftTables.set(size, table)
  }
  for (let i = 0; i < size; i++) {
    const j = table.indices[i]!
    if (i < j) {
      const r = real[i]!, v = imag[i]!
      real[i] = real[j]!; imag[i] = imag[j]!; real[j] = r; imag[j] = v
    }
  }
  for (let half = 1; half < size; half *= 2) {
    const step = size / (2 * half)
    for (let start = 0; start < size; start += 2 * half) {
      for (let j = 0; j < half; j++) {
        const a = start + j, b = a + half, k = j * step
        const c = table.cos[k]!, s = inverse ? table.sin[k]! : -table.sin[k]!
        const r = c * real[b]! - s * imag[b]!, v = s * real[b]! + c * imag[b]!
        real[b] = real[a]! - r; imag[b] = imag[a]! - v
        real[a] = real[a]! + r; imag[a] = imag[a]! + v
      }
    }
  }
  if (inverse) for (let i = 0; i < size; i++) { real[i] = real[i]! / size; imag[i] = imag[i]! / size }
}

/** 1024-sample Hann-windowed FFT shared by local and peer audio matching. */
export function transformWindow(samples: Float32Array, start: number, real: Float64Array, imag: Float64Array): void {
  for (let i = 0; i < SIZE; i++) real[i] = samples[start + i]! * WINDOW[i]!
  imag.fill(0)
  fft(real, imag)
}

/** Single-sided bin amplitudes in dBFS, averaged in power over half-overlapping Hann windows. */
export function blockSpectrumDbfs(samples: Float32Array): Float32Array {
  const levels = new Float32Array(SIZE / 2 + 1)
  const frames = 1 + Math.floor((samples.length - SIZE) / (SIZE / 2))
  if (frames < 1) return levels.fill(SPECTRUM_FLOOR_DBFS)
  const real = new Float64Array(SIZE), imag = new Float64Array(SIZE)
  const power = new Float64Array(levels.length)
  for (let frame = 0; frame < frames; frame++) {
    transformWindow(samples, frame * (SIZE / 2), real, imag)
    for (let bin = 0; bin < power.length; bin++) {
      power[bin] = power[bin]! + real[bin]! ** 2 + imag[bin]! ** 2
    }
  }
  for (let bin = 0; bin < levels.length; bin++) {
    const sides = bin === 0 || bin === SIZE / 2 ? 1 : 2
    const amplitude = sides * Math.sqrt(power[bin]! / frames) / WINDOW_SUM
    levels[bin] = Math.max(SPECTRUM_FLOOR_DBFS, 20 * Math.log10(amplitude))
  }
  return levels
}

function spectrum(samples: Float32Array, frames: number): Float32Array {
  const result = new Float32Array(frames * BANDS * 2)
  const r = new Float64Array(SIZE), v = new Float64Array(SIZE)
  for (let t = 0; t < frames; t++) {
    transformWindow(samples, t * HOP, r, v)
    let maxPower = 0
    for (const k of BINS) maxPower = Math.max(maxPower, r[k]! ** 2 + v[k]! ** 2)
    const floor = Math.max(1e-8, maxPower * 0.02 ** 2)
    for (let b = 0; b < BANDS; b++) {
      const k = BINS[b]!, idx = 2 * (b * frames + t)
      const scale = Math.sqrt(Math.max(floor, r[k]! ** 2 + v[k]! ** 2))
      result[idx] = r[k]! / scale; result[idx + 1] = v[k]! / scale
    }
  }
  return result
}

function channel(size: number, frames: number) {
  return { r: new Float64Array(size), v: new Float64Array(size), sumR: new Float64Array(frames + 1),
    sumV: new Float64Array(frames + 1), power: new Float64Array(frames + 1) }
}
function transformBand(ch: ReturnType<typeof channel>, data: Float32Array, band: number, frames: number): void {
  for (let i = 0; i < frames; i++) {
    const k = 2 * (band * frames + i), r = data[k]!, v = data[k + 1]!
    ch.r[i] = r; ch.v[i] = v
    ch.sumR[i + 1] = ch.sumR[i]! + r; ch.sumV[i + 1] = ch.sumV[i]! + v
    ch.power[i + 1] = ch.power[i]! + r * r + v * v
  }
  ch.r.fill(0, frames); ch.v.fill(0, frames)
  fft(ch.r, ch.v)
}

/** IFFT(conj(A) * B), optionally retaining only the cross-spectrum phase. */
function correlate(ar: Float64Array, av: Float64Array, br: Float64Array, bv: Float64Array, phat: boolean): void {
  for (let i = 0; i < ar.length; i++) {
    const r = ar[i]! * br[i]! + av[i]! * bv[i]!, v = ar[i]! * bv[i]! - av[i]! * br[i]!
    const scale = phat ? Math.max(1e-9, Math.hypot(r, v)) : 1
    ar[i] = r / scale; av[i] = v / scale
  }
  fft(ar, av, true)
}

function coherence(x: Float32Array, y: Float32Array, frames: number, radius: number): Float64Array {
  const size = 2 ** Math.ceil(Math.log2(2 * frames - 1))
  const a = channel(size, frames), b = channel(size, frames)
  const scores = new Float64Array(2 * radius + 1)
  for (let band = 0; band < BANDS; band++) {
    transformBand(a, x, band, frames); transformBand(b, y, band, frames)
    correlate(a.r, a.v, b.r, b.v, false)
    for (let lag = -radius; lag <= radius; lag++) {
      const ia = Math.max(0, -lag), ib = Math.max(0, lag), n = frames - Math.abs(lag)
      const ar = a.sumR[ia + n]! - a.sumR[ia]!, av = a.sumV[ia + n]! - a.sumV[ia]!
      const br = b.sumR[ib + n]! - b.sumR[ib]!, bv = b.sumV[ib + n]! - b.sumV[ib]!
      const ea = a.power[ia + n]! - a.power[ia]! - (ar * ar + av * av) / n
      const eb = b.power[ib + n]! - b.power[ib]! - (br * br + bv * bv) / n
      const k = (size + lag) % size, r = a.r[k]! - (ar * br + av * bv) / n
      const v = a.v[k]! - (ar * bv - av * br) / n
      scores[lag + radius] = scores[lag + radius]! + n * (r * r + v * v) / Math.max(1e-12, ea * eb)
    }
  }
  return scores
}

/** Accumulate short GCC-PHAT correlations so an isolated loud passage cannot dominate. */
function refine(x: Float32Array, y: Float32Array, coarse: number): { lag: number; contrast: number } {
  const size = 8192, span = 320, ia = Math.max(0, -coarse), ib = Math.max(0, coarse)
  const overlap = Math.min(x.length - ia, y.length - ib)
  const ar = new Float64Array(size), av = new Float64Array(size)
  const br = new Float64Array(size), bv = new Float64Array(size)
  const sums = new Float64Array(2 * span + 1)
  const blocks = Math.min(48, Math.floor(overlap / size))
  for (let j = 0; j < blocks; j++) {
    const start = Math.floor(j * (overlap - size) / Math.max(1, blocks - 1))
    ar.set(x.subarray(ia + start, ia + start + size)); br.set(y.subarray(ib + start, ib + start + size))
    av.fill(0); bv.fill(0); fft(ar, av); fft(br, bv)
    correlate(ar, av, br, bv, true)
    for (let d = -span; d <= span; d++) sums[d + span] = sums[d + span]! + ar[(d + size) % size]! ** 2
  }
  let peak = 0, background = 0, count = 0
  for (let k = 1; k < sums.length; k++) if (sums[k]! > sums[peak]!) peak = k
  for (let k = 0; k < sums.length; k++) if (Math.abs(k - peak) > 8) { background += sums[k]!; count++ }
  return { lag: (coarse + peak - span) / AUDIO_RATE, contrast: sums[peak]! / Math.max(1e-12, background / count) }
}

export type AudioMatch = { ok: true; lag: number; peakRatio: number; frames: number } | { ok: false; message: string }
export interface LagCurve {
  radius: number
  peakLag: number
  runnerLag: number
  runnerStrength: number
  peakRatio: number
  refinement: { contrast: number; required: number } | null
  points: { lag: number; strength: number }[]
}
export function matchAudio(x: Float32Array, y: Float32Array, onCurve?: (curve: LagCurve) => void): AudioMatch {
  const length = Math.min(x.length, y.length), frames = 1 + Math.floor((length - SIZE) / HOP)
  if (frames < 550) return { ok: false, message: '正在积累两路声音，请继续播放' }
  for (const samples of [x, y]) {
    let power = 0
    for (let i = 0; i < length; i++) power += samples[i]! ** 2
    if (power / length < 1e-10) return { ok: false, message: '至少一路音轨没有可辨认的声音' }
  }
  const radius = Math.min(6000, frames - 300)
  const scores = coherence(spectrum(x, frames), spectrum(y, frames), frames, radius)
  let peak = 0
  for (let k = 1; k < scores.length; k++) if (scores[k]! > scores[peak]!) peak = k
  let runner = peak > 15 ? 0 : scores.length - 1
  for (let k = 0; k < scores.length; k++) if (Math.abs(k - peak) > 15 && scores[k]! > scores[runner]!) runner = k
  const peakRatio = scores[peak]! / Math.max(1e-12, scores[runner]!)
  let match: AudioMatch = { ok: false, message: '未找到唯一的共同声音，请等游戏音效或现场声更清楚时重试' }
  let refinement: LagCurve['refinement'] = null
  if (peakRatio >= 1.08) {
    const fine = refine(x, y, (peak - radius) * HOP)
    const required = peakRatio >= 1.35 ? 7 : 14
    if (DEBUG_BUILD && onCurve) refinement = { contrast: fine.contrast, required }
    if (fine.contrast >= required) {
      const alternative = refine(x, y, (runner - radius) * HOP)
      if (fine.contrast > 1.75 * alternative.contrast) {
        match = { ok: true, lag: fine.lag, peakRatio, frames: frames - Math.abs(peak - radius) }
      }
    }
  }
  if (DEBUG_BUILD && onCurve && scores[peak]! > 0) {
    const seconds = (index: number) => (index - radius) * HOP / AUDIO_RATE
    const points: LagCurve['points'] = []
    const stride = Math.ceil(scores.length / 200)
    for (let left = 0; left < scores.length; left += stride) {
      let best = left
      for (let k = left + 1; k < Math.min(left + stride, scores.length); k++) {
        if (scores[k]! > scores[best]!) best = k
      }
      points.push({ lag: seconds(best), strength: scores[best]! / scores[peak]! })
    }
    onCurve({ radius: -seconds(0), peakLag: seconds(peak), runnerLag: seconds(runner),
      runnerStrength: scores[runner]! / scores[peak]!, peakRatio, refinement, points })
  }
  return match
}
