import type { AudioMatch, LagCurve } from './audioMatch'
import type { AutoSyncPhase } from './autoSync'

export const MONITOR_CHANNEL = 'fy1sync-audio-monitor-v1'
export const WAVE_BUCKET_SAMPLES = 256
export const WAVE_BUCKETS = 500

export interface AudioProbe {
  match: AudioMatch
  curve?: LagCurve | null
}

export interface SpectrumPair {
  official: Float32Array
  commentary: Float32Array
}

export interface AudioMonitorSnapshot {
  enabled: boolean
  phase: AutoSyncPhase
  message: string
  dryRun: boolean
  finishedAt: number | null
  capture: {
    timebase: 'media' | 'playback'
    official: number[]
    commentary: number[]
    spectrum: SpectrumPair | null
    bufferedSeconds: number
    computing: boolean
    initial: AudioProbe | null
    verification: AudioProbe | null
  } | null
}

/** Peak envelope at a fixed scale, from -60 dBFS (0) to full scale (1). */
export function waveEnvelope(samples: Float32Array): number[] {
  const peaks: number[] = []
  for (let start = 0; start < samples.length; start += WAVE_BUCKET_SAMPLES) {
    let peak = 0
    for (let i = start; i < Math.min(samples.length, start + WAVE_BUCKET_SAMPLES); i++) {
      peak = Math.max(peak, Math.abs(samples[i]!))
    }
    peaks.push(Math.min(1, Math.max(0, 1 + Math.log10(Math.max(0.001, peak)) / 3)))
  }
  return peaks
}
