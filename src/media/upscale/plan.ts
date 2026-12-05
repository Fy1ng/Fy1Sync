/** Pure sizing and pass decisions, independent of the GPU and the video element. */
export type UpscaleTier = 'off' | 'performance' | 'quality'

export interface PixelCrop { x: number; y: number; width: number; height: number }
export interface OutputSize { width: number; height: number }
export type UpscalePass = 'crop' | 'temporal' | 'bilinear' | 'span' | 'easu' | 'rcas'

export function outputSize(cssWidth: number, cssHeight: number, dpr: number, limit = 2560): OutputSize {
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 2560
  const ratio = Number.isFinite(dpr) && dpr > 0 ? Math.min(dpr, safeLimit) : 1
  const wCss = Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 1
  const hCss = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 1
  // Normalize large finite CSS dimensions before multiplying by DPR so multiplication never overflows to Infinity.
  const maxCss = Math.max(wCss, hCss)
  const preScale = maxCss > safeLimit ? safeLimit / maxCss : 1
  const width = Math.max(1, Math.round(wCss * preScale * ratio))
  const height = Math.max(1, Math.round(hCss * preScale * ratio))
  const scale = Math.min(1, safeLimit / Math.max(width, height))
  return {
    width: Math.min(safeLimit, Math.max(1, Math.round(width * scale))),
    height: Math.min(safeLimit, Math.max(1, Math.round(height * scale))),
  }
}

export interface PassPlanConstraints {
  spanAllowed?: boolean
  temporalAllowed?: boolean
  fsrAllowed?: boolean
}

export function passPlan(
  tier: UpscaleTier,
  crop: OutputSize,
  output: OutputSize,
  constraints?: PassPlanConstraints,
): { scale: number; effectiveTier: UpscaleTier; passes: UpscalePass[] } {
  const safeCropW = Number.isFinite(crop.width) && crop.width > 0 ? crop.width : 1
  const safeCropH = Number.isFinite(crop.height) && crop.height > 0 ? crop.height : 1
  const safeOutW = Number.isFinite(output.width) && output.width > 0 ? output.width : 1
  const safeOutH = Number.isFinite(output.height) && output.height > 0 ? output.height : 1
  const scale = Math.max(safeOutW / safeCropW, safeOutH / safeCropH)
  if (tier === 'off') return { scale, effectiveTier: 'off', passes: [] }
  const temporal = constraints?.temporalAllowed !== false ? (['temporal'] as const) : ([] as const)
  const fsrAllowed = constraints?.fsrAllowed !== false
  if (scale <= 1) return { scale, effectiveTier: 'off', passes: ['crop', ...temporal, 'bilinear'] }
  if (tier === 'quality' && scale > 1.2 && constraints?.spanAllowed !== false) {
    const tail = scale > 2 && fsrAllowed ? (['easu', 'rcas'] as const) : (['bilinear'] as const)
    return { scale, effectiveTier: 'quality', passes: ['crop', ...temporal, 'span', ...tail] }
  }
  if (!fsrAllowed) {
    return { scale, effectiveTier: 'off', passes: ['crop', ...temporal, 'bilinear'] }
  }
  return { scale, effectiveTier: 'performance', passes: ['crop', ...temporal, 'easu', 'rcas'] }
}
