// Pure signature matching, shared in behavior with the isolated feasibility experiment.
export const WIDTH = 128
export const HEIGHT = 72
export const MAX_SCENE_EXTRA_MASK_AREA = 0.45
const GRID_X = 4
const GRID_Y = 3
const MAX_CHAIN_GAP_SEC = 1.2
const MAX_CHAIN_OFFSET_SPREAD_SEC = 0.45
const OVERLAP_WINDOW_HALF_WIDTH_SEC = 0.35
const COVERAGE_PAIR_HALF_WIDTH_SEC = 0.25
const DEFAULT_MAX_SCENE_WORK_MS = 40
const DEFAULT_MAX_COMPARE_CALLS = 12_000
export const DEFAULT_SCENE_SENSITIVITY = 50
const COS = Array.from({ length: 4 }, (_, k) =>
  Array.from({ length: 8 }, (_, x) => Math.cos(Math.PI * (2 * x + 1) * k / 16)))

function lerpThreshold(low, mid, high, sensitivity) {
  if (sensitivity <= 50) {
    const t = sensitivity / 50
    return low + (mid - low) * t
  }
  const t = (sensitivity - 50) / 50
  return mid + (high - mid) * t
}

/**
 * Map a 0..100 visual sensitivity score (0 = most conservative, 50 = standard, 100 = most sensitive)
 * to monotonic scene comparison thresholds while preserving strict deadbands (`shifted < same < diverged`)
 * and exact zero-false-negative pruning invariants across the entire range.
 */
export function resolveSceneThresholds(sensitivity = DEFAULT_SCENE_SENSITIVITY) {
  const s = typeof sensitivity === 'number' && Number.isFinite(sensitivity)
    ? Math.min(100, Math.max(0, sensitivity))
    : DEFAULT_SCENE_SENSITIVITY
  return {
    sensitivity: s,
    sameCoarse: lerpThreshold(0.32, 0.26, 0.20, s),
    sameDetail: lerpThreshold(0.078, 0.058, 0.038, s),
    sameLuma: lerpThreshold(0.26, 0.20, 0.14, s),
    sameTightDetail: lerpThreshold(0.044, 0.032, 0.020, s),
    sameTightLuma: lerpThreshold(0.13, 0.09, 0.06, s),
    shiftedCoarse: lerpThreshold(0.28, 0.24, 0.19, s),
    shiftedDetail: lerpThreshold(0.068, 0.052, 0.036, s),
    shiftedLuma: lerpThreshold(0.23, 0.18, 0.13, s),
    shiftedTightDetail: lerpThreshold(0.038, 0.028, 0.018, s),
    shiftedTightLuma: lerpThreshold(0.10, 0.07, 0.05, s),
    divergeCoarse: lerpThreshold(0.42, 0.33, 0.24, s),
    divergeDetail: lerpThreshold(0.096, 0.068, 0.044, s),
    divergeStrongDetail: lerpThreshold(0.135, 0.095, 0.061, s),
    divergeLuma: lerpThreshold(0.36, 0.26, 0.17, s),
  }
}

const DEFAULT_SCENE_THRESHOLDS = resolveSceneThresholds(DEFAULT_SCENE_SENSITIVITY)

function maskWidth(r) { return Math.max(0, r.width ?? r.w ?? 0) }
function maskHeight(r) { return Math.max(0, r.height ?? r.h ?? 0) }

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export function fingerprint(gray, masks = []) {
  if (gray.length !== WIDTH * HEIGHT) throw new Error('invalid normalized frame size')
  const detail = new Float32Array(WIDTH * HEIGHT / 4)
  const valid = new Uint8Array(detail.length)
  const hashes = []
  const luma = new Float32Array(GRID_X * GRID_Y)
  let mean = 0
  let count = 0
  const visible = (x, y) => !masks.some(r => x >= r.x * WIDTH && y >= r.y * HEIGHT
    && x < (r.x + maskWidth(r)) * WIDTH && y < (r.y + maskHeight(r)) * HEIGHT)
  for (let y = 0; y < HEIGHT; y += 2) for (let x = 0; x < WIDTH; x += 2) {
    const i = y / 2 * WIDTH / 2 + x / 2
    if (!visible(x, y)) continue
    valid[i] = 1
    detail[i] = gray[y * WIDTH + x]
    mean += detail[i]
    count++
  }
  if (count < detail.length / 4) throw new Error('insufficient visible area')
  mean /= count
  for (let i = 0; i < detail.length; i++) if (valid[i]) detail[i] -= mean
  for (let by = 0; by < GRID_Y; by++) for (let bx = 0; bx < GRID_X; bx++) {
    const blockIndex = by * GRID_X + bx
    const tile = new Float64Array(64)
    let visibleCount = 0
    let visibleSum = 0
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      let sum = 0
      // Each 32x24 block is reduced to 8x8 with box averaging.
      for (let yy = 0; yy < 3; yy++) for (let xx = 0; xx < 4; xx++) {
        const sx = bx * 32 + x * 4 + xx
        const sy = by * 24 + y * 3 + yy
        if (visible(sx, sy)) { const v = gray[sy * WIDTH + sx]; sum += v; visibleSum += v; visibleCount++ }
        else sum += 128
      }
      tile[y * 8 + x] = sum / 12
    }
    luma[blockIndex] = visibleCount >= 32 * 24 * 0.5 ? visibleSum / visibleCount / 255 : -1
    if (visibleCount < 32 * 24 * 0.9) { hashes.push(null); continue }
    const coefficients = []
    for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) {
      if (u === 0 && v === 0) continue
      let sum = 0
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) sum += tile[y * 8 + x] * COS[u][x] * COS[v][y]
      coefficients.push(sum)
    }
    const threshold = median(coefficients)
    hashes.push(coefficients.reduce((bits, c, i) => bits | (c > threshold ? 1 << i : 0), 0))
  }
  return { hashes, detail, valid, mean, luma }
}

const POPCOUNT8 = new Uint8Array(256)
for (let i = 1; i < 256; i++) POPCOUNT8[i] = POPCOUNT8[i >> 1] + (i & 1)

function popcount(bits) {
  if ((bits & ~0xffff) === 0) return POPCOUNT8[bits & 255] + POPCOUNT8[bits >>> 8]
  let count = 0
  while (bits) { bits &= bits - 1; count++ }
  return count
}

export function coarseDistance(a, b) {
  let sum = 0
  let count = 0
  for (let i = 0; i < a.hashes.length; i++) {
    if (a.hashes[i] === null || b.hashes[i] === null) continue
    sum += popcount(a.hashes[i] ^ b.hashes[i])
    count += 15
  }
  return count ? sum / count : Infinity
}

export function detailDistance(a, b) {
  let sum = 0
  let count = 0
  for (let i = 0; i < a.detail.length; i++) if (a.valid[i] && b.valid[i]) {
    sum += Math.abs(a.detail[i] - b.detail[i])
    count++
  }
  return count ? sum / count / 255 : Infinity
}

function packSingleFrame(frame) {
  const fp = frame.fp
  const srcHashes = fp.hashes
  const hashLen = srcHashes.length
  const hashes = new Int32Array(hashLen)
  let hashMask = 0
  let hashesIn16Bit = hashLen <= 30
  for (let h = 0; h < hashLen; h++) {
    const value = srcHashes[h]
    if (value !== null) {
      hashes[h] = value
      if (h < 30) hashMask |= 1 << h
      if ((value & ~0xffff) !== 0) hashesIn16Bit = false
    }
  }
  const detail = fp.detail
  const valid = fp.valid
  let validCount = 0
  for (let k = 0; k < detail.length; k++) {
    if (valid[k]) validCount++
  }
  return {
    pts: frame.pts,
    fp,
    hashes,
    hashLen,
    hashMask,
    allHashesValid: hashesIn16Bit && hashMask === ((1 << hashLen) - 1),
    hashesIn16Bit,
    detail,
    valid,
    validCount,
    allValid: validCount === detail.length,
  }
}

function packMatchFrames(frames) {
  const packed = new Array(frames.length)
  for (let i = 0; i < frames.length; i++) {
    packed[i] = packSingleFrame(frames[i])
  }
  return packed
}

/**
 * Bounded, lazily-allocated pairwise distance cache for incremental fine matching.
 *
 * Stores ONLY pure pairwise distance outcomes (state + IEEE-754 Float64 cost) keyed by
 * monotonic per-role `frameId` slots so repeated match polls skip already-evaluated pairs
 * while preserving exact row-major traversal, float accumulation order, `refined` counts,
 * DP tie-breaking, and bit-identical results with stateless `matchFrames()`.
 */
export class FramePairDistanceCache {
  constructor(capacity = 720) {
    this.capacity = Math.max(1, Math.floor(capacity))
    this.maxCoarse = Number.NaN
    this.maxDetail = Number.NaN
    this.rowIds = new Float64Array(this.capacity)
    this.colIds = new Float64Array(this.capacity)
    this.rowPacked = new Array(this.capacity).fill(null)
    this.colPacked = new Array(this.capacity).fill(null)
    this.seenRowGen = new Uint32Array(this.capacity)
    this.seenColGen = new Uint32Array(this.capacity)
    this.gen = 0
    this.stateMatrix = null
    this.costMatrix = null
  }

  clear() {
    this.rowIds.fill(0)
    this.colIds.fill(0)
    this.rowPacked.fill(null)
    this.colPacked.fill(null)
    if (this.stateMatrix) this.stateMatrix.fill(0)
  }

  clearRole(side) {
    if (side === 'a' || side === 'official') {
      this.rowIds.fill(0)
      this.rowPacked.fill(null)
    } else if (side === 'b' || side === 'commentary') {
      this.colIds.fill(0)
      this.colPacked.fill(null)
    } else {
      this.clear()
    }
  }

  prepare(a, b, maxCoarse, maxDetail) {
    const cap = this.capacity
    if (a.length > cap || b.length > cap) return null
    if (this.maxCoarse !== maxCoarse || this.maxDetail !== maxDetail) {
      this.clear()
      this.maxCoarse = maxCoarse
      this.maxDetail = maxDetail
    }
    if (!this.stateMatrix || !this.costMatrix) {
      this.stateMatrix = new Uint8Array(cap * cap)
      this.costMatrix = new Float64Array(cap * cap)
    }
    this.gen += 1
    if (this.gen >= 0xffffffff) {
      this.seenRowGen.fill(0)
      this.seenColGen.fill(0)
      this.gen = 1
    }
    const gen = this.gen
    const stateMatrix = this.stateMatrix
    const rowIds = this.rowIds
    const colIds = this.colIds
    const rowPacked = this.rowPacked
    const colPacked = this.colPacked
    const seenRowGen = this.seenRowGen
    const seenColGen = this.seenColGen

    // Pre-validate IDs and modulo slot uniqueness before mutating cache rows/columns.
    const slotsA = new Int32Array(a.length)
    for (let i = 0; i < a.length; i++) {
      const id = a[i].frameId
      if (!Number.isSafeInteger(id) || id <= 0) return null
      const slot = id % cap
      if (seenRowGen[slot] === gen) return null
      seenRowGen[slot] = gen
      slotsA[i] = slot
    }
    const slotsB = new Int32Array(b.length)
    for (let j = 0; j < b.length; j++) {
      const id = b[j].frameId
      if (!Number.isSafeInteger(id) || id <= 0) return null
      const slot = id % cap
      if (seenColGen[slot] === gen) return null
      seenColGen[slot] = gen
      slotsB[j] = slot
    }

    const packedA = new Array(a.length)
    for (let i = 0; i < a.length; i++) {
      const slot = slotsA[i]
      const id = a[i].frameId
      if (rowIds[slot] !== id) {
        rowIds[slot] = id
        rowPacked[slot] = packSingleFrame(a[i])
        stateMatrix.fill(0, slot * cap, (slot + 1) * cap)
      }
      packedA[i] = rowPacked[slot]
    }
    const packedB = new Array(b.length)
    for (let j = 0; j < b.length; j++) {
      const slot = slotsB[j]
      const id = b[j].frameId
      if (colIds[slot] !== id) {
        colIds[slot] = id
        colPacked[slot] = packSingleFrame(b[j])
        for (let r = 0; r < cap; r++) stateMatrix[r * cap + slot] = 0
      }
      packedB[j] = colPacked[slot]
    }
    return { cap, slotsA, slotsB, packedA, packedB, stateMatrix, costMatrix: this.costMatrix }
  }
}

function coarseDistancePacked(pa, pb, maxCoarse) {
  const len = pa.hashLen
  if (len === 12 && pa.allHashesValid && pb.allHashesValid && pb.hashLen === 12) {
    const ha = pa.hashes
    const hb = pb.hashes
    const maxBits = maxCoarse * 180 + 1e-9
    let sum = 0
    for (let h = 0; h < 12; h++) {
      const diff = ha[h] ^ hb[h]
      sum += POPCOUNT8[diff & 255] + POPCOUNT8[(diff >>> 8) & 255]
    }
    return sum > maxBits ? Infinity : sum / 180
  }
  if (!pa.hashesIn16Bit || !pb.hashesIn16Bit || pb.hashLen !== len) {
    return coarseDistance(pa.fp, pb.fp)
  }
  const shared = pa.hashMask & pb.hashMask
  if (shared === 0) return Infinity
  let sum = 0
  let count = 0
  const ha = pa.hashes
  const hb = pb.hashes
  for (let h = 0; h < len; h++) {
    if ((shared & (1 << h)) === 0) continue
    const diff = ha[h] ^ hb[h]
    sum += POPCOUNT8[diff & 255] + POPCOUNT8[(diff >>> 8) & 255]
    count += 15
  }
  return count ? sum / count : Infinity
}

function detailDistanceBounded(pa, pb, maxDetail) {
  const da = pa.detail
  const db = pb.detail
  const len = da.length
  const maxCommon = pa.validCount < pb.validCount ? pa.validCount : pb.validCount
  if (maxCommon === 0) return Infinity
  const maxSum = Number.isFinite(maxDetail) ? maxDetail * 255 * maxCommon + 1e-6 : Infinity
  let sum = 0
  if (pa.allValid && pb.allValid && db.length >= len) {
    for (let base = 0; base < len; base += 128) {
      const end = base + 128 < len ? base + 128 : len
      for (let k = base; k < end; k++) {
        const diff = da[k] - db[k]
        sum += diff < 0 ? -diff : diff
      }
      if (sum > maxSum) return Infinity
    }
    return sum / len / 255
  }
  const va = pa.valid
  const vb = pb.valid
  let count = 0
  for (let base = 0; base < len; base += 128) {
    const end = base + 128 < len ? base + 128 : len
    for (let k = base; k < end; k++) {
      if (va[k] && vb[k]) {
        const diff = da[k] - db[k]
        sum += diff < 0 ? -diff : diff
        count++
      }
    }
    if (sum > maxSum) return Infinity
  }
  return count ? sum / count / 255 : Infinity
}

const MAX_MATCH_FRAMES = 1200

function validateFrames(frames) {
  if (frames.length > MAX_MATCH_FRAMES) throw new Error(`experiment window exceeds ${MAX_MATCH_FRAMES} frames`)
  for (let i = 0; i < frames.length; i++) {
    if (!Number.isFinite(frames[i].pts) || (i && frames[i].pts <= frames[i - 1].pts)) {
      throw new Error('timestamp discontinuity: split the generation before matching')
    }
  }
}

export function matchFrames(a, b, options = {}) {
  validateFrames(a)
  validateFrames(b)
  if (a.length < 8 || b.length < 8) return { status: 'rejected', reason: 'short-window' }
  const minSpan = options.minSpan ?? 0.8
  const stepTolerance = options.stepTolerance ?? 0.065
  const maxCoarse = options.maxCoarse ?? 0.28
  const maxDetail = options.maxDetail ?? 0.055
  const maxGap = options.maxGap ?? 0.5
  const maxCost = maxDetail + maxCoarse * 0.03
  // Scale cost scoring with relaxed coarse thresholds so valid candidates stay strictly positive.
  const costScale = maxDetail === 0.055 && maxCoarse === 0.28 ? 0.065 : Math.max(0.065, maxCost + 0.005)
  const cached = options.pairCache?.prepare?.(a, b, maxCoarse, maxDetail) ?? null
  const candidates = []
  const buckets = new Map()
  let refined = 0
  // Offset hypotheses make the subsequent monotone alignment a narrow search.
  if (cached) {
    const { cap, slotsA, slotsB, packedA, packedB, stateMatrix, costMatrix } = cached
    for (let i = 0; i < packedA.length; i++) {
      const pa = packedA[i]
      const rowBase = slotsA[i] * cap
      for (let j = 0; j < packedB.length; j++) {
        const cell = rowBase + slotsB[j]
        const state = stateMatrix[cell]
        if (state === 0) {
          const pb = packedB[j]
          const coarse = coarseDistancePacked(pa, pb, maxCoarse)
          if (coarse > maxCoarse) {
            stateMatrix[cell] = 1
            continue
          }
          refined++
          const detail = detailDistanceBounded(pa, pb, maxDetail)
          if (detail > maxDetail) {
            stateMatrix[cell] = 2
            continue
          }
          const cost = detail + coarse * 0.03
          costMatrix[cell] = cost
          stateMatrix[cell] = 3
          const candidate = { i, j, offset: pa.pts - pb.pts, cost }
          candidates.push(candidate)
          const bucket = Math.round(candidate.offset / stepTolerance)
          buckets.set(bucket, (buckets.get(bucket) ?? 0) + Math.max(0, 1 - candidate.cost / costScale))
        } else if (state === 1) {
          continue
        } else if (state === 2) {
          refined++
          continue
        } else {
          refined++
          const cost = costMatrix[cell]
          const candidate = { i, j, offset: pa.pts - packedB[j].pts, cost }
          candidates.push(candidate)
          const bucket = Math.round(candidate.offset / stepTolerance)
          buckets.set(bucket, (buckets.get(bucket) ?? 0) + Math.max(0, 1 - candidate.cost / costScale))
        }
      }
    }
  } else {
    const packedA = packMatchFrames(a)
    const packedB = packMatchFrames(b)
    for (let i = 0; i < packedA.length; i++) {
      const pa = packedA[i]
      for (let j = 0; j < packedB.length; j++) {
        const pb = packedB[j]
        const coarse = coarseDistancePacked(pa, pb, maxCoarse)
        if (coarse > maxCoarse) continue
        refined++
        const detail = detailDistanceBounded(pa, pb, maxDetail)
        if (detail > maxDetail) continue
        const candidate = { i, j, offset: pa.pts - pb.pts, cost: detail + coarse * 0.03 }
        candidates.push(candidate)
        const bucket = Math.round(candidate.offset / stepTolerance)
        buckets.set(bucket, (buckets.get(bucket) ?? 0) + Math.max(0, 1 - candidate.cost / costScale))
      }
    }
  }
  if (!candidates.length) return { status: 'rejected', reason: 'no-candidates', refined }
  const hypotheses = [...buckets].sort((x, y) => y[1] - x[1]).slice(0, 12)
  const solutions = []
  for (const [bucket] of hypotheses) {
    const center = bucket * stepTolerance
    const local = candidates.filter(c => Math.abs(c.offset - center) <= stepTolerance)
      .sort((x, y) => x.i - y.i || x.j - y.j)
    let best = null
    // Bounded local dynamic programming. Skips allow unequal FPS and lost frames.
    for (let k = 0; k < local.length; k++) {
      const current = local[k]
      current.score = 1 - current.cost / costScale
      current.previous = null
      for (let p = k - 1; p >= 0; p--) {
        const previous = local[p]
        // `maxGap` bounds reference stream `a` directly; stream `b` is bounded within `maxGap + stepTolerance`.
        if (a[current.i].pts - a[previous.i].pts > maxGap) break
        if (previous.i >= current.i || previous.j >= current.j) continue
        if (Math.abs(current.offset - previous.offset) > stepTolerance) continue
        const score = previous.score + 1 - current.cost / costScale
        if (score > current.score) { current.score = score; current.previous = previous }
      }
      if (!best || current.score > best.score) best = current
    }
    if (!best) continue
    const pairs = []
    for (let p = best; p; p = p.previous) pairs.push(p)
    pairs.reverse()
    const span = a[pairs.at(-1).i].pts - a[pairs[0].i].pts
    if (pairs.length < 8 || span < minSpan) continue
    solutions.push({ pairs, span, score: best.score, offset: median(pairs.map(p => p.offset)) })
  }
  solutions.sort((x, y) => y.score - x.score)
  const best = solutions[0]
  if (!best) return { status: 'rejected', reason: 'insufficient-sequence', refined }
  const ambiguous = solutions.some(s => Math.abs(s.offset - best.offset) > stepTolerance * 2.5
    && s.pairs.length >= best.pairs.length * 0.75
    && (s.score >= best.score * 0.92 || s.score / s.pairs.length >= best.score / best.pairs.length * 0.98))
  if (ambiguous) {
    return { status: 'rejected', reason: 'ambiguous-sequence', refined }
  }
  const selected = best.pairs.map(p => ({ a: a[p.i].pts, b: b[p.j].pts, cost: p.cost }))
  const changes = selected.slice(1).map((_, i) => detailDistance(a[best.pairs[i].i].fp, a[best.pairs[i + 1].i].fp))
  if (median(changes) < (options.minMotion ?? 0.001)) {
    return { status: 'rejected', reason: 'static-sequence', refined }
  }
  // Similar static backgrounds can dominate pHash and pixel error. Verify that
  // the *changing* pixels agree across time, rather than just the backgrounds.
  const correlations = []
  const temporalStep = Math.max(1, Math.min(6, options.temporalStep ?? 1))
  const temporalBaselineSeconds = Number.isFinite(options.temporalBaselineSeconds) && options.temporalBaselineSeconds > 0
    ? options.temporalBaselineSeconds
    : 0
  const pairCorrelation = (previous, current) => {
    const ap = a[previous.i].fp
    const ac = a[current.i].fp
    const bp = b[previous.j].fp
    const bc = b[current.j].fp
    let dot = 0
    let energyA = 0
    let energyB = 0
    for (let p = 0; p < ac.detail.length; p++) {
      if (!ap.valid[p] || !ac.valid[p] || !bp.valid[p] || !bc.valid[p]) continue
      const da = ac.detail[p] - ap.detail[p]
      const db = bc.detail[p] - bp.detail[p]
      dot += da * db
      energyA += da * da
      energyB += db * db
    }
    return energyA && energyB ? dot / Math.sqrt(energyA * energyB) : null
  }
  if (temporalBaselineSeconds > 0) {
    // Use a time-based motion baseline so high-fps captures (30/60 fps) do not collapse
    // into a 50-100 ms diff dominated by compression noise and webcam motion.
    const minBaseline = temporalBaselineSeconds * 0.7
    let prevIdx = 0
    for (let i = temporalStep; i < best.pairs.length; i++) {
      const current = best.pairs[i]
      const curPts = a[current.i].pts
      while (prevIdx + 1 <= i - temporalStep && curPts - a[best.pairs[prevIdx + 1].i].pts >= temporalBaselineSeconds) {
        prevIdx++
      }
      if (curPts - a[best.pairs[prevIdx].i].pts < minBaseline) continue
      let corr = pairCorrelation(best.pairs[prevIdx], current)
      if (corr === null && prevIdx !== i - temporalStep) {
        // Fall back to `temporalStep` if the time baseline landed on an exact periodic-motion alias.
        corr = pairCorrelation(best.pairs[i - temporalStep], current)
      }
      correlations.push(corr ?? 0)
    }
  }
  if (!correlations.length) {
    for (let i = temporalStep; i < best.pairs.length; i++) {
      correlations.push(pairCorrelation(best.pairs[i - temporalStep], best.pairs[i]) ?? 0)
    }
  }
  const temporalCorrelation = median(correlations)
  if (temporalCorrelation < (options.minTemporalCorrelation ?? 0.85)) {
    return { status: 'rejected', reason: 'inconsistent-motion', refined, temporalCorrelation }
  }
  const offset = median(selected.map(p => p.a - p.b))
  const residual = median(selected.map(p => Math.abs(p.a - p.b - offset)))
  const frameInterval = frames => median(frames.slice(1).map((f, i) => f.pts - frames[i].pts))
  const uncertainty = Math.max(frameInterval(a), frameInterval(b)) / 2 + residual
  return { status: 'ok', offset, residual, span: best.span, pairs: selected, refined,
    temporalCorrelation, uncertainty,
    confidence: Math.min(1, selected.length / 20) * Math.max(0, 1 - residual / stepTolerance) * temporalCorrelation }
}

// A_media = slope * B_media + intercept. Never interpret intercept as live delay.
export function fitMapping(pairs, { epoch } = {}) {
  if (pairs.length < 8) throw new Error('insufficient mapping evidence')
  const centerB = median(pairs.map(p => p.b))
  const centerA = median(pairs.map(p => p.a))
  const slopes = []
  for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
    const span = pairs[j].b - pairs[i].b
    if (span >= 10) slopes.push((pairs[j].a - pairs[i].a) / span)
  }
  const slope = slopes.length ? median(slopes) : 1
  const intercept = median(pairs.map(p => p.a - slope * (p.b - centerB)))
  const mad = median(pairs.map(p => Math.abs(p.a - (intercept + slope * (p.b - centerB)))))
  return { slope, originB: centerB, originA: intercept, centerA, mad, driftEstimated: slopes.length > 0, epoch }
}

export function playbackResidual(mapping, a, b) {
  // Epoch identifies the pair's source generations plus discontinuity revisions.
  if (!a.playing || !b.playing || mapping.epoch === undefined
    || mapping.epoch !== a.epoch || mapping.epoch !== b.epoch) throw new Error('stale or stalled playback observation')
  const wall = Math.max(a.wallMs, b.wallMs)
  if (Math.abs(a.wallMs - b.wallMs) > 100) throw new Error('observations too far apart')
  const currentA = a.media + (wall - a.wallMs) / 1000 * a.rate
  const currentB = b.media + (wall - b.wallMs) / 1000 * b.rate
  // Positive means A is ahead, matching the existing official/commentary convention.
  return currentA - (mapping.originA + mapping.slope * (currentB - mapping.originB))
}

export class FingerprintWindow {
  constructor(seconds = 60, maxFrames = 900) { this.seconds = seconds; this.maxFrames = maxFrames; this.frames = []; this.generation = null }
  push(frame, generation) {
    if (generation !== this.generation || (this.frames.length && frame.pts <= this.frames.at(-1).pts)) this.frames = []
    this.generation = generation
    this.frames.push(frame)
    while (this.frames.length > this.maxFrames || frame.pts - this.frames[0].pts > this.seconds) this.frames.shift()
  }
}

const DW = WIDTH / 2
const DH = HEIGHT / 2
const DETAIL_PIXELS = DW * DH
const BLOCK_COUNT = GRID_X * GRID_Y

function frameTime(frame) {
  return frame.capturedAt !== undefined ? frame.capturedAt : frame.wall
}

function trimmedMean(values) {
  const sorted = [...values].sort((x, y) => x - y)
  const drop = Math.min(3, Math.floor(sorted.length * 0.25))
  const keep = Math.max(1, sorted.length - drop)
  let sum = 0
  for (let i = 0; i < keep; i++) sum += sorted[i]
  return sum / keep
}

function normalizeSceneMasks(extraMasks) {
  if (!extraMasks || !extraMasks.length) return []
  const valid = []
  let area = 0
  for (let i = 0; i < extraMasks.length; i++) {
    const r = extraMasks[i]
    const w = maskWidth(r)
    const h = maskHeight(r)
    if (w <= 0 || h <= 0) continue
    valid.push({ x: r.x, y: r.y, width: w, height: h })
    area += w * h
  }
  return area < MAX_SCENE_EXTRA_MASK_AREA ? valid : []
}

function buildExtraMaskBitmap(activeMasks) {
  if (!activeMasks.length) return null
  const bitmap = new Uint8Array(DETAIL_PIXELS)
  for (let dy = 0; dy < DH; dy++) {
    const sy = dy * 2
    const row = dy * DW
    for (let dx = 0; dx < DW; dx++) {
      const sx = dx * 2
      for (let m = 0; m < activeMasks.length; m++) {
        const r = activeMasks[m]
        if (sx >= r.x * WIDTH && sy >= r.y * HEIGHT
          && sx < (r.x + r.width) * WIDTH && sy < (r.y + r.height) * HEIGHT) {
          bitmap[row + dx] = 1
          break
        }
      }
    }
  }
  return bitmap
}

function trimmedMeanFromScratch(buf, len) {
  for (let i = 1; i < len; i++) {
    const v = buf[i]
    let j = i - 1
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j]
      j--
    }
    buf[j + 1] = v
  }
  const drop = Math.min(3, Math.floor(len * 0.25))
  const keep = Math.max(1, len - drop)
  let sum = 0
  for (let i = 0; i < keep; i++) sum += buf[i]
  return sum / keep
}

function createSceneCompareContext(bitmap, thresholds = DEFAULT_SCENE_THRESHOLDS) {
  const blockExtraCounts = new Int32Array(BLOCK_COUNT)
  if (bitmap) {
    for (let by = 0; by < GRID_Y; by++) {
      const y0 = by * 12
      const y1 = y0 + 12
      for (let bx = 0; bx < GRID_X; bx++) {
        const bi = by * GRID_X + bx
        const x0 = bx * 16
        const x1 = x0 + 16
        let extra = 0
        for (let dy = y0; dy < y1; dy++) {
          const row = dy * DW
          for (let dx = x0; dx < x1; dx++) {
            if (bitmap[row + dx]) extra++
          }
        }
        blockExtraCounts[bi] = extra
      }
    }
  }
  return {
    bitmap,
    thresholds,
    blockExtraCounts,
    validGroups: [],
    frameStats: new Map(),
    strictCache: new Map(),
    scratchLuma: new Float64Array(BLOCK_COUNT),
    scratchCoarse: new Float64Array(BLOCK_COUNT),
    scratchDetail: new Float64Array(BLOCK_COUNT),
    scratchSorted: new Float64Array(BLOCK_COUNT),
  }
}

function getValidGroup(valid, ctx) {
  const groups = ctx.validGroups
  const u32 = (valid.byteOffset & 3) === 0 && valid.byteLength === DETAIL_PIXELS
    ? new Uint32Array(valid.buffer, valid.byteOffset, DETAIL_PIXELS >> 2)
    : null
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]
    if (u32 && group.u32) {
      let same = true
      const gu = group.u32
      for (let i = 0; i < gu.length; i++) {
        if (u32[i] !== gu[i]) { same = false; break }
      }
      if (same) return group
    } else {
      let same = true
      const gv = group.valid
      for (let i = 0; i < DETAIL_PIXELS; i++) {
        if ((valid[i] ? 1 : 0) !== gv[i]) { same = false; break }
      }
      if (same) return group
    }
  }
  const normalizedValid = new Uint8Array(DETAIL_PIXELS)
  const blockPixelIndices = new Array(BLOCK_COUNT)
  const blockPixelSubCells = new Array(BLOCK_COUNT)
  const blockPixelParity = new Array(BLOCK_COUNT)
  const blockPixelParity4 = new Array(BLOCK_COUNT)
  const subCellCounts = new Int32Array(BLOCK_COUNT * 12)
  const parityCounts = new Int32Array(BLOCK_COUNT * 4)
  const parity4Counts = new Int32Array(BLOCK_COUNT * 4)
  const validBlocksList = []
  let commonCount = 0
  const bitmap = ctx.bitmap
  for (let by = 0; by < GRID_Y; by++) {
    const y0 = by * 12
    const y1 = y0 + 12
    for (let bx = 0; bx < GRID_X; bx++) {
      const bi = by * GRID_X + bx
      const x0 = bx * 16
      const x1 = x0 + 16
      const subBase = bi * 12
      const parBase = bi * 4
      const indices = []
      const subCells = []
      const parities = []
      const parities4 = []
      for (let dy = y0; dy < y1; dy++) {
        const row = dy * DW
        const sy = (dy - y0) >> 2
        const py = (dy & 1) << 1
        const py4 = dy & 2
        for (let dx = x0; dx < x1; dx++) {
          const idx = row + dx
          const v = valid[idx] ? 1 : 0
          normalizedValid[idx] = v
          if (v && !(bitmap && bitmap[idx])) {
            const sub = sy * 4 + ((dx - x0) >> 2)
            const par = py | (dx & 1)
            const par4 = py4 | ((dx & 2) >> 1)
            indices.push(idx)
            subCells.push(sub)
            parities.push(par)
            parities4.push(par4)
            subCellCounts[subBase + sub]++
            parityCounts[parBase + par]++
            parity4Counts[parBase + par4]++
          }
        }
      }
      const typed = Int32Array.from(indices)
      blockPixelIndices[bi] = typed
      blockPixelSubCells[bi] = Uint8Array.from(subCells)
      blockPixelParity[bi] = Uint8Array.from(parities)
      blockPixelParity4[bi] = Uint8Array.from(parities4)
      commonCount += typed.length
      if (typed.length >= 96) validBlocksList.push(bi)
    }
  }
  const group = {
    valid: normalizedValid,
    u32: new Uint32Array(normalizedValid.buffer, normalizedValid.byteOffset, DETAIL_PIXELS >> 2),
    commonCount,
    blockPixelIndices,
    blockPixelSubCells,
    blockPixelParity,
    blockPixelParity4,
    subCellCounts,
    parityCounts,
    parity4Counts,
    validBlocks: Int32Array.from(validBlocksList),
  }
  groups.push(group)
  return group
}

function getFrameStats(fp, ctx) {
  let stats = ctx.frameStats.get(fp)
  if (stats) return stats
  const group = getValidGroup(fp.valid, ctx)
  const hasMean = Number.isFinite(fp.mean)
  const mean = hasMean ? fp.mean : 0
  const detail = fp.detail
  const blockAvgGray = new Float64Array(BLOCK_COUNT)
  const hashVals = new Int32Array(BLOCK_COUNT)
  let totalDetailSum = 0
  let usableCoarseMask = 0
  for (let bi = 0; bi < BLOCK_COUNT; bi++) {
    const indices = group.blockPixelIndices[bi]
    const len = indices.length
    let sum = 0
    for (let i = 0; i < len; i++) {
      sum += detail[indices[i]]
    }
    totalDetailSum += sum
    if (len >= 96) {
      blockAvgGray[bi] = sum / len + mean
      if (ctx.blockExtraCounts[bi] <= 19 && fp.hashes[bi] !== null) {
        usableCoarseMask |= 1 << bi
        hashVals[bi] = fp.hashes[bi]
      }
    }
  }
  stats = { group, hasMean, totalDetailSum, blockAvgGray, subCellCentered: null, parityCentered: null, parity4Centered: null, usableCoarseMask, hashVals }
  ctx.frameStats.set(fp, stats)
  return stats
}

function getSubCellCentered(fp, stats) {
  if (stats.subCellCentered) return stats.subCellCentered
  const group = stats.group
  const detail = fp.detail
  const subCellCentered = new Float64Array(BLOCK_COUNT * 12)
  for (let bi = 0; bi < BLOCK_COUNT; bi++) {
    const subBase = bi * 12
    const indices = group.blockPixelIndices[bi]
    const subCells = group.blockPixelSubCells[bi]
    const len = indices.length
    for (let i = 0; i < len; i++) {
      subCellCentered[subBase + subCells[i]] += detail[indices[i]]
    }
  }
  const visMean = group.commonCount > 0 ? stats.totalDetailSum / group.commonCount : 0
  const subCounts = group.subCellCounts
  for (let c = 0; c < BLOCK_COUNT * 12; c++) {
    const count = subCounts[c]
    subCellCentered[c] = count > 0 ? subCellCentered[c] - count * visMean : 0
  }
  stats.subCellCentered = subCellCentered
  return subCellCentered
}

function getParityCentered(fp, stats) {
  if (stats.parityCentered) return stats.parityCentered
  const group = stats.group
  const detail = fp.detail
  const parityCentered = new Float64Array(BLOCK_COUNT * 4)
  for (let bi = 0; bi < BLOCK_COUNT; bi++) {
    const parBase = bi * 4
    const indices = group.blockPixelIndices[bi]
    const parities = group.blockPixelParity[bi]
    const len = indices.length
    for (let i = 0; i < len; i++) {
      parityCentered[parBase + parities[i]] += detail[indices[i]]
    }
  }
  const visMean = group.commonCount > 0 ? stats.totalDetailSum / group.commonCount : 0
  const parCounts = group.parityCounts
  for (let c = 0; c < BLOCK_COUNT * 4; c++) {
    const count = parCounts[c]
    parityCentered[c] = count > 0 ? parityCentered[c] - count * visMean : 0
  }
  stats.parityCentered = parityCentered
  return parityCentered
}

function getParity4Centered(fp, stats) {
  if (stats.parity4Centered) return stats.parity4Centered
  const group = stats.group
  const detail = fp.detail
  const parity4Centered = new Float64Array(BLOCK_COUNT * 4)
  for (let bi = 0; bi < BLOCK_COUNT; bi++) {
    const parBase = bi * 4
    const indices = group.blockPixelIndices[bi]
    const parities = group.blockPixelParity4[bi]
    const len = indices.length
    for (let i = 0; i < len; i++) {
      parity4Centered[parBase + parities[i]] += detail[indices[i]]
    }
  }
  const visMean = group.commonCount > 0 ? stats.totalDetailSum / group.commonCount : 0
  const parCounts = group.parity4Counts
  for (let c = 0; c < BLOCK_COUNT * 4; c++) {
    const count = parCounts[c]
    parity4Centered[c] = count > 0 ? parity4Centered[c] - count * visMean : 0
  }
  stats.parity4Centered = parity4Centered
  return parity4Centered
}

function hasCommonPairablePixels(a, b, bitmap, ctx = null) {
  if (!Number.isFinite(a.mean) || !Number.isFinite(b.mean)) return false
  if (ctx) {
    const statsA = getFrameStats(a, ctx)
    const statsB = getFrameStats(b, ctx)
    if (statsA.group === statsB.group) {
      return statsA.group.commonCount >= 96 * 4 && statsA.group.validBlocks.length >= 4
    }
  }
  let commonCount = 0
  let validBlocks = 0
  for (let by = 0; by < GRID_Y; by++) {
    const y0 = by * 12
    const y1 = y0 + 12
    for (let bx = 0; bx < GRID_X; bx++) {
      const x0 = bx * 16
      const x1 = x0 + 16
      let validCount = 0
      for (let dy = y0; dy < y1; dy++) {
        const row = dy * DW
        for (let dx = x0; dx < x1; dx++) {
          const idx = row + dx
          if (bitmap && bitmap[idx]) continue
          if (a.valid[idx] && b.valid[idx]) validCount++
        }
      }
      commonCount += validCount
      if (validCount >= 96) validBlocks++
    }
  }
  return commonCount >= 96 * 4 && validBlocks >= 4
}

function comparePairWithBitmap(a, b, bitmap, ctx = null) {
  if (!Number.isFinite(a.mean) || !Number.isFinite(b.mean)) return null
  if (ctx) {
    const statsA = getFrameStats(a, ctx)
    const statsB = getFrameStats(b, ctx)
    if (statsA.group === statsB.group) {
      const group = statsA.group
      const validBlocks = group.validBlocks
      const k = validBlocks.length
      if (group.commonCount < 96 * 4 || k < 4) return null
      const deltaMean = (statsA.totalDetailSum - statsB.totalDetailSum) / group.commonCount
      const detailA = a.detail
      const detailB = b.detail
      const avgA = statsA.blockAvgGray
      const avgB = statsB.blockAvgGray
      const sharedCoarseMask = statsA.usableCoarseMask & statsB.usableCoarseMask
      const hashA = statsA.hashVals
      const hashB = statsB.hashVals
      const scratchDetail = ctx.scratchDetail
      const scratchLuma = ctx.scratchLuma
      const scratchCoarse = ctx.scratchCoarse
      let coarseCount = 0
      for (let i = 0; i < k; i++) {
        const bi = validBlocks[i]
        const indices = group.blockPixelIndices[bi]
        const len = indices.length
        let detailSum = 0
        for (let p = 0; p < len; p++) {
          const idx = indices[p]
          detailSum += Math.abs((detailA[idx] - detailB[idx]) - deltaMean)
        }
        scratchDetail[i] = detailSum / len / 255
        scratchLuma[i] = Math.abs(avgA[bi] - avgB[bi]) / 255
        if ((sharedCoarseMask & (1 << bi)) !== 0) {
          scratchCoarse[coarseCount++] = popcount(hashA[bi] ^ hashB[bi]) / 15
        }
      }
      const detail = trimmedMeanFromScratch(scratchDetail, k)
      const luma = trimmedMeanFromScratch(scratchLuma, k)
      const coarse = coarseCount > 0
        ? trimmedMeanFromScratch(scratchCoarse, coarseCount)
        : Math.min(0.5, detail * 4.5)
      return { coarse, detail, luma, cost: detail + coarse * 0.08 + luma * 0.05, blocks: k }
    }
  }
  const blockValidCounts = new Int32Array(BLOCK_COUNT)
  const blockExtraCounts = new Int32Array(BLOCK_COUNT)
  const blockSumA = new Float64Array(BLOCK_COUNT)
  const blockSumB = new Float64Array(BLOCK_COUNT)
  let diffMeanSum = 0
  let commonCount = 0

  for (let by = 0; by < GRID_Y; by++) {
    const y0 = by * 12
    const y1 = y0 + 12
    for (let bx = 0; bx < GRID_X; bx++) {
      const bi = by * GRID_X + bx
      const x0 = bx * 16
      const x1 = x0 + 16
      let validCount = 0
      let extraCount = 0
      let sumA = 0
      let sumB = 0
      for (let dy = y0; dy < y1; dy++) {
        const row = dy * DW
        for (let dx = x0; dx < x1; dx++) {
          const idx = row + dx
          if (bitmap && bitmap[idx]) { extraCount++; continue }
          if (!a.valid[idx] || !b.valid[idx]) continue
          const da = a.detail[idx]
          const db = b.detail[idx]
          validCount++
          sumA += da
          sumB += db
          diffMeanSum += da - db
        }
      }
      blockValidCounts[bi] = validCount
      blockExtraCounts[bi] = extraCount
      blockSumA[bi] = sumA
      blockSumB[bi] = sumB
      commonCount += validCount
    }
  }
  if (commonCount < 96 * 4) return null
  const deltaMean = diffMeanSum / commonCount

  const blockDetails = []
  const blockCoarses = []
  const blockLumas = []
  for (let by = 0; by < GRID_Y; by++) {
    const y0 = by * 12
    const y1 = y0 + 12
    for (let bx = 0; bx < GRID_X; bx++) {
      const bi = by * GRID_X + bx
      const validCount = blockValidCounts[bi]
      if (validCount < 96) continue
      const x0 = bx * 16
      const x1 = x0 + 16
      let detailSum = 0
      for (let dy = y0; dy < y1; dy++) {
        const row = dy * DW
        for (let dx = x0; dx < x1; dx++) {
          const idx = row + dx
          if (bitmap && bitmap[idx]) continue
          if (!a.valid[idx] || !b.valid[idx]) continue
          detailSum += Math.abs((a.detail[idx] - b.detail[idx]) - deltaMean)
        }
      }
      blockDetails.push(detailSum / validCount / 255)
      const avgGrayA = blockSumA[bi] / validCount + a.mean
      const avgGrayB = blockSumB[bi] / validCount + b.mean
      blockLumas.push(Math.abs(avgGrayA - avgGrayB) / 255)
      if (blockExtraCounts[bi] <= 19 && a.hashes[bi] !== null && b.hashes[bi] !== null) {
        blockCoarses.push(popcount(a.hashes[bi] ^ b.hashes[bi]) / 15)
      }
    }
  }
  if (blockDetails.length < 4 || blockLumas.length === 0) return null
  const detail = trimmedMean(blockDetails)
  const luma = trimmedMean(blockLumas)
  const coarse = blockCoarses.length ? trimmedMean(blockCoarses) : Math.min(0.5, detail * 4.5)
  return { coarse, detail, luma, cost: detail + coarse * 0.08 + luma * 0.05, blocks: blockDetails.length }
}

/**
 * Exact zero-false-negative 0-pixel lower-bound rejection for a single pair `(a, b)`.
 * Uses exact luma, coarse Hamming, 4x4 sub-cell, and 2x2 parity triangle-inequality bounds.
 * Returns `true` ONLY when `isStrictShiftedPair(a, b, ctx)` is mathematically guaranteed `false`.
 */
function canFastRejectPair(a, b, statsA, statsB, ctx) {
  const cacheFalse = () => {
    let row = ctx.strictCache.get(a)
    if (!row) { row = new Map(); ctx.strictCache.set(a, row) }
    row.set(b, false)
    return true
  }
  if (!statsA.hasMean || !statsB.hasMean) return cacheFalse()
  if (statsA.group !== statsB.group) return false
  const group = statsA.group
  const validBlocks = group.validBlocks
  const k = validBlocks.length
  if (group.commonCount < 96 * 4 || k < 4) return cacheFalse()

  const t = ctx.thresholds
  const avgA = statsA.blockAvgGray
  const avgB = statsB.blockAvgGray
  const scratchLuma = ctx.scratchLuma
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    scratchLuma[i] = Math.abs(avgA[bi] - avgB[bi]) / 255
  }
  const luma = trimmedMeanFromScratch(scratchLuma, k)
  if (luma > t.shiftedLuma + 1e-12) return cacheFalse()

  const sharedCoarseMask = statsA.usableCoarseMask & statsB.usableCoarseMask
  let hasCoarse = false
  let coarse = 0
  if (sharedCoarseMask !== 0) {
    const hashA = statsA.hashVals
    const hashB = statsB.hashVals
    const scratchCoarse = ctx.scratchCoarse
    let coarseCount = 0
    for (let i = 0; i < k; i++) {
      const bi = validBlocks[i]
      if ((sharedCoarseMask & (1 << bi)) !== 0) {
        scratchCoarse[coarseCount++] = popcount(hashA[bi] ^ hashB[bi]) / 15
      }
    }
    if (coarseCount > 0) {
      hasCoarse = true
      coarse = trimmedMeanFromScratch(scratchCoarse, coarseCount)
      if (luma > t.shiftedTightLuma + 1e-12 && coarse > t.shiftedCoarse + 1e-12) return cacheFalse()
    }
  }

  const detailLimit = hasCoarse && coarse > t.shiftedCoarse + 1e-12 ? t.shiftedTightDetail : t.shiftedDetail
  const subCenteredA = getSubCellCentered(a, statsA)
  const subCenteredB = getSubCellCentered(b, statsB)
  const blockLb = ctx.scratchDetail
  const sortBuf = ctx.scratchSorted
  const trimmedMeanOfBlockLb = () => {
    for (let i = 0; i < k; i++) sortBuf[i] = blockLb[i]
    return trimmedMeanFromScratch(sortBuf, k)
  }
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    const base = bi * 12
    let lbSum = 0
    for (let s = 0; s < 12; s++) {
      lbSum += Math.abs(subCenteredA[base + s] - subCenteredB[base + s])
    }
    blockLb[i] = lbSum / group.blockPixelIndices[bi].length / 255
  }
  if (trimmedMeanOfBlockLb() > detailLimit + 1e-12) return cacheFalse()

  const parCenteredA = getParityCentered(a, statsA)
  const parCenteredB = getParityCentered(b, statsB)
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    const base = bi * 4
    let lbSum = 0
    for (let s = 0; s < 4; s++) {
      lbSum += Math.abs(parCenteredA[base + s] - parCenteredB[base + s])
    }
    const parLb = lbSum / group.blockPixelIndices[bi].length / 255
    if (parLb > blockLb[i]) blockLb[i] = parLb
  }
  if (trimmedMeanOfBlockLb() > detailLimit + 1e-12) return cacheFalse()

  const par4CenteredA = getParity4Centered(a, statsA)
  const par4CenteredB = getParity4Centered(b, statsB)
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    const base = bi * 4
    let lbSum = 0
    for (let s = 0; s < 4; s++) {
      lbSum += Math.abs(par4CenteredA[base + s] - par4CenteredB[base + s])
    }
    const par4Lb = lbSum / group.blockPixelIndices[bi].length / 255
    if (par4Lb > blockLb[i]) blockLb[i] = par4Lb
  }
  if (trimmedMeanOfBlockLb() > detailLimit + 1e-12) return cacheFalse()
  return false
}

/**
 * Exact zero-false-negative predicate equivalent to `Boolean(comp && isStrictShiftedMetric(comp))`.
 * Uses precomputed frame stats for O(1) exact luma/coarse gates and exact lower-bound early block exit.
 */
function isStrictShiftedPair(a, b, ctx) {
  let row = ctx.strictCache.get(a)
  if (row && row.has(b)) return row.get(b)
  let matched = false
  if (Number.isFinite(a.mean) && Number.isFinite(b.mean)) {
    const statsA = getFrameStats(a, ctx)
    const statsB = getFrameStats(b, ctx)
    if (statsA.group === statsB.group) {
      const group = statsA.group
      const validBlocks = group.validBlocks
      const k = validBlocks.length
      if (group.commonCount >= 96 * 4 && k >= 4) {
        const t = ctx.thresholds
        const avgA = statsA.blockAvgGray
        const avgB = statsB.blockAvgGray
        const scratchLuma = ctx.scratchLuma
        for (let i = 0; i < k; i++) {
          const bi = validBlocks[i]
          scratchLuma[i] = Math.abs(avgA[bi] - avgB[bi]) / 255
        }
        const luma = trimmedMeanFromScratch(scratchLuma, k)
        if (luma <= t.shiftedLuma) {
          const sharedCoarseMask = statsA.usableCoarseMask & statsB.usableCoarseMask
          let hasCoarse = false
          let coarse = 0
          if (sharedCoarseMask !== 0) {
            const hashA = statsA.hashVals
            const hashB = statsB.hashVals
            const scratchCoarse = ctx.scratchCoarse
            let coarseCount = 0
            for (let i = 0; i < k; i++) {
              const bi = validBlocks[i]
              if ((sharedCoarseMask & (1 << bi)) !== 0) {
                scratchCoarse[coarseCount++] = popcount(hashA[bi] ^ hashB[bi]) / 15
              }
            }
            if (coarseCount > 0) {
              hasCoarse = true
              coarse = trimmedMeanFromScratch(scratchCoarse, coarseCount)
            }
          }
          if (!(luma > t.shiftedTightLuma && hasCoarse && coarse > t.shiftedCoarse)) {
            const detailLimit = luma <= t.shiftedTightLuma && hasCoarse && coarse > t.shiftedCoarse ? t.shiftedTightDetail : t.shiftedDetail
            const deltaMean = (statsA.totalDetailSum - statsB.totalDetailSum) / group.commonCount
            // Exact triangle-inequality lower bound over zero-centered 4x4 sub-cells: sum(|sum_cell|) <= sum(|pixel|).
            const subCenteredA = getSubCellCentered(a, statsA)
            const subCenteredB = getSubCellCentered(b, statsB)
            const scratchDetail = ctx.scratchDetail
            for (let i = 0; i < k; i++) {
              const bi = validBlocks[i]
              const base = bi * 12
              let lbSum = 0
              for (let s = 0; s < 12; s++) {
                lbSum += Math.abs(subCenteredA[base + s] - subCenteredB[base + s])
              }
              scratchDetail[i] = lbSum / group.blockPixelIndices[bi].length / 255
            }
            if (trimmedMeanFromScratch(scratchDetail, k) <= detailLimit + 1e-12) {
              const detailA = a.detail
              const detailB = b.detail
              const drop = Math.min(3, Math.floor(k * 0.25))
              const keep = Math.max(1, k - drop)
              const thresholdSum = detailLimit * keep + 1e-12
              const sorted = ctx.scratchSorted
              let aborted = false
              for (let m = 0; m < k; m++) {
                const bi = validBlocks[m]
                const indices = group.blockPixelIndices[bi]
                const len = indices.length
                let detailSum = 0
                for (let p = 0; p < len; p++) {
                  const idx = indices[p]
                  detailSum += Math.abs((detailA[idx] - detailB[idx]) - deltaMean)
                }
                const bd = detailSum / len / 255
                let ins = m
                while (ins > 0 && sorted[ins - 1] > bd) {
                  sorted[ins] = sorted[ins - 1]
                  ins--
                }
                sorted[ins] = bd
                const done = m + 1
                const endC = done - drop - 1
                if (endC >= 0) {
                  let minSum = 0
                  for (let s = 0; s <= endC; s++) minSum += sorted[s]
                  if (minSum > thresholdSum) {
                    aborted = true
                    break
                  }
                }
              }
              if (!aborted) {
                let keepSum = 0
                for (let s = 0; s < keep; s++) keepSum += sorted[s]
                const detail = keepSum / keep
                const finalCoarse = hasCoarse ? coarse : Math.min(0.5, detail * 4.5)
                matched = isStrictShiftedMetric({ coarse: finalCoarse, detail, luma }, t)
              }
            }
          }
        }
      }
    } else {
      const comp = comparePairWithBitmap(a, b, ctx.bitmap)
      matched = Boolean(comp && isStrictShiftedMetric(comp, ctx.thresholds))
    }
  }
  if (!row) {
    row = new Map()
    ctx.strictCache.set(a, row)
  }
  row.set(b, matched)
  return matched
}

export function comparePair(a, b, extraMasks = []) {
  const activeMasks = normalizeSceneMasks(extraMasks)
  const bitmap = buildExtraMaskBitmap(activeMasks)
  return comparePairWithBitmap(a, b, bitmap)
}

function isSameSceneMetric(comp, t = DEFAULT_SCENE_THRESHOLDS) {
  return (comp.coarse <= t.sameCoarse && comp.detail <= t.sameDetail && comp.luma <= t.sameLuma)
    || (comp.detail <= t.sameTightDetail && comp.luma <= t.sameTightLuma)
}

function isStrictShiftedMetric(comp, t = DEFAULT_SCENE_THRESHOLDS) {
  return (comp.coarse <= t.shiftedCoarse && comp.detail <= t.shiftedDetail && comp.luma <= t.shiftedLuma)
    || (comp.detail <= t.shiftedTightDetail && comp.luma <= t.shiftedTightLuma)
}

function selectTail(frames, nowWall, windowMs, maxCount) {
  if (!frames.length) return []
  const recent = frames.filter(f => nowWall - frameTime(f) <= windowMs)
  if (recent.length <= maxCount) return recent
  const picked = []
  const step = (recent.length - 1) / (maxCount - 1)
  for (let i = 0; i < maxCount; i++) picked.push(recent[Math.round(i * step)])
  return picked
}

function measureSharedTemporalMotion(pairs, bitmap) {
  if (pairs.length < 3) return { isStatic: true, correlation: 0 }
  const step = pairs.length >= 5 ? 2 : 1
  const corrs = []
  const rmsAs = []
  const rmsBs = []
  for (let i = step; i < pairs.length; i++) {
    const prev = pairs[i - step]
    const cur = pairs[i]
    const ap = prev.a
    const ac = cur.a
    const bp = prev.b
    const bc = cur.b
    const useMeanA = ap.mean !== undefined && ac.mean !== undefined
    const useMeanB = bp.mean !== undefined && bc.mean !== undefined
    let dot = 0
    let energyA = 0
    let energyB = 0
    let count = 0
    for (let idx = 0; idx < DETAIL_PIXELS; idx++) {
      if (bitmap && bitmap[idx]) continue
      if (!ap.valid[idx] || !ac.valid[idx] || !bp.valid[idx] || !bc.valid[idx]) continue
      const da = useMeanA ? (ac.detail[idx] + ac.mean) - (ap.detail[idx] + ap.mean) : ac.detail[idx] - ap.detail[idx]
      const db = useMeanB ? (bc.detail[idx] + bc.mean) - (bp.detail[idx] + bp.mean) : bc.detail[idx] - bp.detail[idx]
      dot += da * db
      energyA += da * da
      energyB += db * db
      count++
    }
    if (count < 96 * 4) return { isStatic: true, correlation: 0 }
    rmsAs.push(Math.sqrt(energyA / count))
    rmsBs.push(Math.sqrt(energyB / count))
    corrs.push(energyA > 0 && energyB > 0 ? dot / Math.sqrt(energyA * energyB) : 0)
  }
  if (!corrs.length) return { isStatic: true, correlation: 0 }
  if (median(rmsAs) < 2.0 || median(rmsBs) < 2.0) {
    return { isStatic: true, correlation: 0 }
  }
  return { isStatic: false, correlation: median(corrs) }
}

function findBestMonotoneChain(candidates, needed, minSpan, budget = null, stopOnFirst = false) {
  if (candidates.length < needed) return null
  const sorted = [...candidates].sort((x, y) => x.ti - y.ti || x.pi - y.pi)
  const n = sorted.length

  // Exact maximal offset-band decomposition: any valid chain has offsets inside `[o*, o* + MAX_CHAIN_OFFSET_SPREAD_SEC]`
  // for some candidate's offset `o*`, so inside each band the spread constraint holds automatically and
  // per-(node, length) minimum `startPts` is strictly dominating (monotonic under adding candidate frames).
  const rawOffsets = sorted.map(c => c.offset).sort((x, y) => x - y)
  const uniqueOffsets = []
  for (let i = 0; i < rawOffsets.length; i++) {
    if (!uniqueOffsets.length || rawOffsets[i] - uniqueOffsets[uniqueOffsets.length - 1] > 1e-9) {
      uniqueOffsets.push(rawOffsets[i])
    }
  }
  const bands = []
  let right = 0
  let prevRight = -1
  for (let left = 0; left < uniqueOffsets.length; left++) {
    if (right < left) right = left
    while (
      right + 1 < uniqueOffsets.length
      && uniqueOffsets[right + 1] - uniqueOffsets[left] <= MAX_CHAIN_OFFSET_SPREAD_SEC + 1e-9
    ) {
      right++
    }
    if (right === prevRight) continue
    prevRight = right
    bands.push([uniqueOffsets[left], uniqueOffsets[right]])
    if (right === uniqueOffsets.length - 1) break
  }

  let bestChain = null
  let bestLen = 0
  let bestSpan = -1

  for (let bi = 0; bi < bands.length; bi++) {
    if (budget) {
      budget.workSteps++
      if (checkBudget(budget, false)) return null
    }
    const bandMin = bands[bi][0] - 1e-12
    const bandMax = bands[bi][1] + 1e-12
    const band = []
    let distinctTi = 0
    let lastTi = -1
    for (let i = 0; i < n; i++) {
      const c = sorted[i]
      if (c.offset >= bandMin && c.offset <= bandMax) {
        band.push(c)
        if (c.ti !== lastTi) {
          distinctTi++
          lastTi = c.ti
        }
      }
    }
    const m = band.length
    if (m < needed || distinctTi < needed) continue
    const maxL = stopOnFirst ? needed : distinctTi
    const stride = maxL + 1
    const dpStart = new Float64Array(m * stride).fill(Infinity)
    const dpPrev = new Int32Array(m * stride).fill(-1)
    const dpPrevL = new Int32Array(m * stride).fill(0)

    let bandBestNode = -1
    let bandBestL = 0
    let bandBestSpan = -1

    for (let i = 0; i < m; i++) {
      if (budget) {
        budget.workSteps++
        if (checkBudget(budget, false)) return null
      }
      const cur = band[i]
      const iBase = i * stride
      dpStart[iBase + 1] = cur.tPts
      for (let j = i - 1; j >= 0; j--) {
        if (budget) {
          budget.workSteps++
          if (checkBudget(budget, false)) return null
        }
        const prev = band[j]
        if (prev.ti >= cur.ti || prev.pi >= cur.pi) continue
        if (cur.tPts <= prev.tPts || cur.pPts <= prev.pPts) continue
        if (cur.tPts - prev.tPts > MAX_CHAIN_GAP_SEC || cur.pPts - prev.pPts > MAX_CHAIN_GAP_SEC) continue
        const jBase = j * stride
        for (let pl = 1; pl <= maxL; pl++) {
          const pStart = dpStart[jBase + pl]
          if (!Number.isFinite(pStart)) continue
          const nl = pl < maxL ? pl + 1 : maxL
          if (pStart < dpStart[iBase + nl] - 1e-12) {
            dpStart[iBase + nl] = pStart
            dpPrev[iBase + nl] = j
            dpPrevL[iBase + nl] = pl
          }
        }
      }
      for (let l = needed; l <= maxL; l++) {
        const startPts = dpStart[iBase + l]
        if (!Number.isFinite(startPts)) continue
        const span = cur.tPts - startPts
        if (span + 1e-12 < minSpan) continue
        if (stopOnFirst) {
          const chain = []
          let node = i
          let curL = l
          while (node >= 0) {
            chain.push(band[node])
            const idx = node * stride + curL
            node = dpPrev[idx]
            curL = dpPrevL[idx]
          }
          chain.reverse()
          return chain
        }
        if (l > bandBestL || (l === bandBestL && span > bandBestSpan)) {
          bandBestL = l
          bandBestSpan = span
          bandBestNode = i
        }
      }
    }

    if (bandBestNode >= 0 && (bandBestL > bestLen || (bandBestL === bestLen && bandBestSpan > bestSpan))) {
      const chain = []
      let node = bandBestNode
      let curL = bandBestL
      while (node >= 0) {
        chain.push(band[node])
        const idx = node * stride + curL
        node = dpPrev[idx]
        curL = dpPrevL[idx]
      }
      chain.reverse()
      bestChain = chain
      bestLen = bandBestL
      bestSpan = bandBestSpan
    }
  }
  return bestChain
}

function checkBudget(budget, checkCalls = true) {
  if (budget.exceeded) return true
  if (checkCalls && budget.calls >= budget.maxCalls) {
    budget.exceeded = true
    return true
  }
  if (budget.workSteps >= budget.maxWorkSteps) {
    budget.exceeded = true
    return true
  }
  if (((budget.calls + budget.workSteps) & 63) === 0 && budget.now() - budget.startMs >= budget.maxMs) {
    budget.exceeded = true
    return true
  }
  return false
}

function mergePoolsBySeq(history, liveBuffer) {
  const merged = []
  const seenSeq = new Set()
  const seenRef = new Set()
  const add = (frames) => {
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i]
      if (f.seq !== undefined) {
        if (seenSeq.has(f.seq)) continue
        seenSeq.add(f.seq)
      } else {
        if (seenRef.has(f)) continue
        seenRef.add(f)
      }
      merged.push(f)
    }
  }
  add(history)
  add(liveBuffer)
  merged.sort((x, y) => x.pts - y.pts || frameTime(x) - frameTime(y))
  return merged
}

function selectSimultaneousCandidatesForFrame(ta, liveB) {
  const inRange = []
  for (let bi = 0; bi < liveB.length; bi++) {
    if (Math.abs(ta - frameTime(liveB[bi])) <= 650) inRange.push(bi)
  }
  if (inRange.length <= 24) return inRange
  // High-density short windows (e.g. 60 fps bursts): keep the 12 closest-in-time frames plus
  // 12 evenly spaced samples across the remaining +/-650 ms window so nearest matches are never lost.
  const byDist = [...inRange].sort((x, y) => Math.abs(ta - frameTime(liveB[x])) - Math.abs(ta - frameTime(liveB[y])))
  const pickedSet = new Set(byDist.slice(0, 12))
  const rest = inRange.filter(bi => !pickedSet.has(bi))
  const extra = Math.min(12, rest.length)
  if (extra > 0) {
    const step = extra === 1 ? 0 : (rest.length - 1) / (extra - 1)
    for (let i = 0; i < extra; i++) pickedSet.add(rest[Math.round(i * step)])
  }
  return [...pickedSet].sort((x, y) => x - y)
}

function matchSimultaneousPairs(recentA, liveB, ctx, budget) {
  const candidates = []
  for (let ai = 0; ai < recentA.length; ai++) {
    const fa = recentA[ai]
    const ta = frameTime(fa)
    const bIndices = selectSimultaneousCandidatesForFrame(ta, liveB)
    for (let k = 0; k < bIndices.length; k++) {
      const bi = bIndices[k]
      const fb = liveB[bi]
      if (checkBudget(budget, true)) return { pairs: [], budgeted: true }
      budget.calls++
      const comp = comparePairWithBitmap(fa.fp, fb.fp, ctx.bitmap, ctx)
      if (comp) candidates.push({ ai, bi, fa, fb, comp })
    }
  }
  if (!candidates.length) return { pairs: [], budgeted: false }
  // Strictly 1-to-1 monotone pairing maximizing matched count and minimizing total cost.
  candidates.sort((x, y) => x.ai - y.ai || x.bi - y.bi)
  const n = candidates.length
  const dpLen = new Int32Array(n)
  const dpCost = new Float64Array(n)
  const dpPrev = new Int32Array(n).fill(-1)
  let bestIdx = 0
  for (let i = 0; i < n; i++) {
    const cur = candidates[i]
    dpLen[i] = 1
    dpCost[i] = cur.comp.cost
    for (let j = i - 1; j >= 0; j--) {
      budget.workSteps++
      if (checkBudget(budget, false)) return { pairs: [], budgeted: true }
      const prev = candidates[j]
      if (prev.ai >= cur.ai || prev.bi >= cur.bi) continue
      const nextLen = dpLen[j] + 1
      const nextCost = dpCost[j] + cur.comp.cost
      if (nextLen > dpLen[i] || (nextLen === dpLen[i] && nextCost < dpCost[i])) {
        dpLen[i] = nextLen
        dpCost[i] = nextCost
        dpPrev[i] = j
      }
    }
    if (dpLen[i] > dpLen[bestIdx] || (dpLen[i] === dpLen[bestIdx] && dpCost[i] < dpCost[bestIdx])) {
      bestIdx = i
    }
  }
  const pairs = []
  for (let idx = bestIdx; idx >= 0; idx = dpPrev[idx]) pairs.push(candidates[idx])
  pairs.reverse()
  return { pairs, budgeted: false }
}

const SHIFTED_CHUNK_MAX_SPAN_SEC = 1.0
const SHIFTED_CHUNK_MAX_FRAMES = 12
const SHIFTED_CHUNK_MAX_JOIN_DETAIL = 0.075

function measureBlockMetricsSameGroup(statsA, statsB, fpA, fpB, ctx, outLuma, outDetail, outCoarse) {
  const group = statsA.group
  const validBlocks = group.validBlocks
  const k = validBlocks.length
  const deltaMean = (statsA.totalDetailSum - statsB.totalDetailSum) / group.commonCount
  const detailA = fpA.detail
  const detailB = fpB.detail
  const avgA = statsA.blockAvgGray
  const avgB = statsB.blockAvgGray
  const sharedCoarseMask = statsA.usableCoarseMask & statsB.usableCoarseMask
  const hashA = statsA.hashVals
  const hashB = statsB.hashVals
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    const indices = group.blockPixelIndices[bi]
    const len = indices.length
    let detailSum = 0
    for (let p = 0; p < len; p++) {
      const idx = indices[p]
      detailSum += Math.abs((detailA[idx] - detailB[idx]) - deltaMean)
    }
    outDetail[i] = detailSum / len / 255
    outLuma[i] = Math.abs(avgA[bi] - avgB[bi]) / 255
    outCoarse[i] = (sharedCoarseMask & (1 << bi)) !== 0 ? popcount(hashA[bi] ^ hashB[bi]) / 15 : -1
  }
  return sharedCoarseMask
}

function buildPoolChunks(pool, liveSet, ctx, budget) {
  const chunks = []
  const tmpLuma = new Float64Array(BLOCK_COUNT)
  const tmpDetail = new Float64Array(BLOCK_COUNT)
  const tmpCoarse = new Float64Array(BLOCK_COUNT)
  let pi = 0
  while (pi < pool.length) {
    budget.workSteps++
    if (checkBudget(budget, false)) return null
    const first = pool[pi]
    const firstStats = getFrameStats(first.fp, ctx)
    const group = firstStats.group
    const canChunk = firstStats.hasMean && group.commonCount >= 96 * 4 && group.validBlocks.length >= 4
    let end = pi + 1
    let minWall = frameTime(first)
    let maxWall = minWall
    let hasLive = liveSet ? liveSet.has(first) : true
    let radiusLuma = null
    let radiusDetail = null
    let radiusCoarse = null
    if (canChunk) {
      const k = group.validBlocks.length
      const drop = Math.min(3, Math.floor(k * 0.25))
      const scratchJoin = ctx.scratchDetail
      while (end < pool.length && end - pi < SHIFTED_CHUNK_MAX_FRAMES) {
        const next = pool[end]
        if (next.pts - first.pts > SHIFTED_CHUNK_MAX_SPAN_SEC) break
        budget.workSteps++
        if (checkBudget(budget, false)) return null
        const nextStats = getFrameStats(next.fp, ctx)
        if (!nextStats.hasMean || nextStats.group !== group || nextStats.usableCoarseMask !== firstStats.usableCoarseMask) break
        measureBlockMetricsSameGroup(firstStats, nextStats, first.fp, next.fp, ctx, tmpLuma, tmpDetail, tmpCoarse)
        // Allow up to `drop` flickering/HUD blocks to exceed the join threshold as long as the
        // trimmed block-radius mean stays tight; per-block exact radii preserve 0% false negatives.
        let exceedCount = 0
        for (let b = 0; b < k; b++) {
          const r = radiusDetail && radiusDetail[b] > tmpDetail[b] ? radiusDetail[b] : tmpDetail[b]
          scratchJoin[b] = r
          if (r > SHIFTED_CHUNK_MAX_JOIN_DETAIL) exceedCount++
        }
        if (exceedCount > drop || trimmedMeanFromScratch(scratchJoin, k) > SHIFTED_CHUNK_MAX_JOIN_DETAIL) break
        if (!radiusLuma) {
          radiusLuma = new Float64Array(k)
          radiusDetail = new Float64Array(k)
          radiusCoarse = new Float64Array(k)
        }
        for (let b = 0; b < k; b++) {
          if (tmpLuma[b] > radiusLuma[b]) radiusLuma[b] = tmpLuma[b]
          if (tmpDetail[b] > radiusDetail[b]) radiusDetail[b] = tmpDetail[b]
          if (tmpCoarse[b] >= 0 && tmpCoarse[b] > radiusCoarse[b]) radiusCoarse[b] = tmpCoarse[b]
        }
        const w = frameTime(next)
        if (w < minWall) minWall = w
        if (w > maxWall) maxWall = w
        if (liveSet && !hasLive && liveSet.has(next)) hasLive = true
        end++
      }
    }
    const count = end - pi
    chunks.push({
      startPi: pi,
      count,
      pivotPi: pi,
      midPts: count === 1 ? first.pts : (first.pts + pool[end - 1].pts) * 0.5,
      minWall,
      maxWall,
      hasLive,
      group: count > 1 ? group : null,
      usableCoarseMask: count > 1 ? firstStats.usableCoarseMask : 0,
      radiusLuma,
      radiusDetail,
      radiusCoarse,
    })
    pi = end
  }
  return chunks
}

function orderChunksNearTarget(chunks, targetPoolPts, liveOnly) {
  const filtered = liveOnly ? chunks.filter(c => c.hasLive) : chunks
  if (targetPoolPts === null || !Number.isFinite(targetPoolPts)) return filtered
  const near = []
  const far = []
  for (let i = 0; i < filtered.length; i++) {
    if (Math.abs(filtered[i].midPts - targetPoolPts) <= 4.0) near.push(filtered[i])
    else far.push(filtered[i])
  }
  return near.concat(far)
}

/**
 * Exact zero-false-negative metric-ball prune for a temporal chunk against a tail frame.
 * Runs 0-pixel luma & coarse gates first, then block-by-block L1 detail with exact lower-bound
 * early exit so diverged chunks abort after ~4 blocks while never missing a match.
 */
function canPruneChunkByPivot(ft, statsT, chunk, pool, tailIsOfficial, ctx) {
  const group = chunk.group
  if (!group || !statsT.hasMean || statsT.group !== group) return false
  const pivot = pool[chunk.pivotPi]
  const pivotStats = getFrameStats(pivot.fp, ctx)
  const validBlocks = group.validBlocks
  const k = validBlocks.length

  const fpA = tailIsOfficial ? ft.fp : pivot.fp
  const fpB = tailIsOfficial ? pivot.fp : ft.fp
  const stA = tailIsOfficial ? statsT : pivotStats
  const stB = tailIsOfficial ? pivotStats : statsT
  const avgA = stA.blockAvgGray
  const avgB = stB.blockAvgGray
  const radLuma = chunk.radiusLuma
  const scratchLuma = ctx.scratchLuma
  for (let i = 0; i < k; i++) {
    const bi = validBlocks[i]
    const d = Math.abs(avgA[bi] - avgB[bi]) / 255 - radLuma[i]
    scratchLuma[i] = d > 0 ? d : 0
  }
  const t = ctx.thresholds
  const minLuma = trimmedMeanFromScratch(scratchLuma, k)
  if (minLuma > t.shiftedLuma + 1e-9) {
    let row = ctx.strictCache.get(fpA)
    if (!row) { row = new Map(); ctx.strictCache.set(fpA, row) }
    row.set(fpB, false)
    return true
  }

  const sharedCoarseMask = stA.usableCoarseMask & stB.usableCoarseMask
  let hasCoarse = false
  let minCoarse = 0
  if (sharedCoarseMask !== 0) {
    const hashA = stA.hashVals
    const hashB = stB.hashVals
    const radCoarse = chunk.radiusCoarse
    const scratchCoarse = ctx.scratchCoarse
    let coarseCount = 0
    for (let i = 0; i < k; i++) {
      const bi = validBlocks[i]
      if ((sharedCoarseMask & (1 << bi)) !== 0) {
        const d = popcount(hashA[bi] ^ hashB[bi]) / 15 - radCoarse[i]
        scratchCoarse[coarseCount++] = d > 0 ? d : 0
      }
    }
    if (coarseCount > 0) {
      hasCoarse = true
      minCoarse = trimmedMeanFromScratch(scratchCoarse, coarseCount)
      if (minLuma > t.shiftedTightLuma + 1e-9 && minCoarse > t.shiftedCoarse + 1e-9) {
        let row = ctx.strictCache.get(fpA)
        if (!row) { row = new Map(); ctx.strictCache.set(fpA, row) }
        row.set(fpB, false)
        return true
      }
    }
  }

  const detailLimit = hasCoarse && minCoarse > t.shiftedCoarse + 1e-9 ? t.shiftedTightDetail : t.shiftedDetail
  const deltaMean = (stA.totalDetailSum - stB.totalDetailSum) / group.commonCount
  const detailA = fpA.detail
  const detailB = fpB.detail
  const radDetail = chunk.radiusDetail
  const drop = Math.min(3, Math.floor(k * 0.25))
  const keep = Math.max(1, k - drop)
  const thresholdSum = detailLimit * keep + 1e-9
  const sorted = ctx.scratchSorted
  for (let m = 0; m < k; m++) {
    const bi = validBlocks[m]
    const indices = group.blockPixelIndices[bi]
    const len = indices.length
    let detailSum = 0
    for (let p = 0; p < len; p++) {
      const idx = indices[p]
      detailSum += Math.abs((detailA[idx] - detailB[idx]) - deltaMean)
    }
    const lb = detailSum / len / 255 - radDetail[m]
    const val = lb > 0 ? lb : 0
    let ins = m
    while (ins > 0 && sorted[ins - 1] > val) {
      sorted[ins] = sorted[ins - 1]
      ins--
    }
    sorted[ins] = val
    const done = m + 1
    const endC = done - drop - 1
    if (endC >= 0) {
      let minSum = 0
      for (let s = 0; s <= endC; s++) minSum += sorted[s]
      if (minSum > thresholdSum) {
        let row = ctx.strictCache.get(fpA)
        if (!row) { row = new Map(); ctx.strictCache.set(fpA, row) }
        row.set(fpB, false)
        return true
      }
    }
  }
  return false
}

function hasShiftedSceneMatch(
  tail,
  pool,
  chunks,
  liveSet,
  tailIsOfficial,
  ctx,
  minSpan,
  budget,
  preferredOffset = null,
) {
  const needed = Math.max(3, Math.ceil(tail.length * 0.6))
  if (tail.length < needed || pool.length < needed) return { status: 'none' }

  const targetPoolPts = preferredOffset !== null && Number.isFinite(preferredOffset)
    ? (tailIsOfficial ? tail[tail.length >> 1].pts - preferredOffset : tail[tail.length >> 1].pts + preferredOffset)
    : null
  const orderedChunks = orderChunksNearTarget(chunks, targetPoolPts, liveSet !== null)
  const tailStats = tail.map(ft => getFrameStats(ft.fp, ctx))
  const tailWalls = tail.map(ft => frameTime(ft))

  const matches = []
  for (let ci = 0; ci < orderedChunks.length; ci++) {
    const chunk = orderedChunks[ci]
    if (chunk.count === 1) {
      const pi = chunk.startPi
      const fp = pool[pi]
      if (liveSet && !liveSet.has(fp)) continue
      const tp = chunk.minWall
      const fpStats = getFrameStats(fp.fp, ctx)
      for (let ti = 0; ti < tail.length; ti++) {
        if (Math.abs(tailWalls[ti] - tp) <= 650) continue
        const ft = tail[ti]
        const fpA = tailIsOfficial ? ft.fp : fp.fp
        const fpB = tailIsOfficial ? fp.fp : ft.fp
        const cachedRow = ctx.strictCache.get(fpA)
        let matched
        if (cachedRow && cachedRow.has(fpB)) {
          budget.workSteps++
          if (checkBudget(budget, false)) return { status: 'budgeted' }
          matched = cachedRow.get(fpB)
        } else {
          budget.workSteps++
          if (checkBudget(budget, false)) return { status: 'budgeted' }
          const stA = tailIsOfficial ? tailStats[ti] : fpStats
          const stB = tailIsOfficial ? fpStats : tailStats[ti]
          if (canFastRejectPair(fpA, fpB, stA, stB, ctx)) continue
          if (checkBudget(budget, true)) return { status: 'budgeted' }
          budget.calls++
          matched = isStrictShiftedPair(fpA, fpB, ctx)
        }
        if (!matched) continue
        const offset = tailIsOfficial ? ft.pts - fp.pts : fp.pts - ft.pts
        matches.push({ ti, pi, tPts: ft.pts, pPts: fp.pts, offset, ft, fp })
      }
      continue
    }

    for (let ti = 0; ti < tail.length; ti++) {
      const tw = tailWalls[ti]
      // Skip entire chunk if all its frames fall inside the +/-650 ms simultaneous exclusion band.
      if (chunk.minWall >= tw - 650 && chunk.maxWall <= tw + 650) continue
      if (checkBudget(budget, true)) return { status: 'budgeted' }
      budget.calls++
      const ft = tail[ti]
      if (canPruneChunkByPivot(ft, tailStats[ti], chunk, pool, tailIsOfficial, ctx)) continue
      const endPi = chunk.startPi + chunk.count
      for (let pi = chunk.startPi; pi < endPi; pi++) {
        const fp = pool[pi]
        if (liveSet && !liveSet.has(fp)) continue
        if (Math.abs(tw - frameTime(fp)) <= 650) continue
        const fpA = tailIsOfficial ? ft.fp : fp.fp
        const fpB = tailIsOfficial ? fp.fp : ft.fp
        const cachedRow = ctx.strictCache.get(fpA)
        let matched
        if (cachedRow && cachedRow.has(fpB)) {
          budget.workSteps++
          if (checkBudget(budget, false)) return { status: 'budgeted' }
          matched = cachedRow.get(fpB)
        } else {
          if (checkBudget(budget, true)) return { status: 'budgeted' }
          budget.calls++
          matched = isStrictShiftedPair(fpA, fpB, ctx)
        }
        if (!matched) continue
        const offset = tailIsOfficial ? ft.pts - fp.pts : fp.pts - ft.pts
        matches.push({ ti, pi, tPts: ft.pts, pPts: fp.pts, offset, ft, fp })
      }
    }
  }
  if (matches.length < needed) return { status: 'none' }

  // Overlapping windows centered on each distinct candidate offset eliminate fixed-grid boundary splits.
  const centers = []
  const sortedOffsets = matches.map(m => m.offset).sort((x, y) => x - y)
  for (let i = 0; i < sortedOffsets.length; i++) {
    const o = sortedOffsets[i]
    if (!centers.length || o - centers[centers.length - 1] >= 0.02) centers.push(o)
  }

  let foundStaticAmbiguity = false
  for (let c = 0; c < centers.length; c++) {
    budget.workSteps++
    if (checkBudget(budget, false)) return { status: 'budgeted' }
    const center = centers[c]
    const local = matches.filter(m => Math.abs(m.offset - center) <= OVERLAP_WINDOW_HALF_WIDTH_SEC)
    const chain = findBestMonotoneChain(local, needed, minSpan, budget)
    if (budget.exceeded) return { status: 'budgeted' }
    if (!chain) continue
    const motionPairs = chain.map(item => tailIsOfficial
      ? { a: item.ft.fp, b: item.fp.fp }
      : { a: item.fp.fp, b: item.ft.fp })
    const motion = measureSharedTemporalMotion(motionPairs, ctx.bitmap)
    if (!motion.isStatic && motion.correlation >= 0.80) {
      const last = chain[chain.length - 1]
      return {
        status: 'drifted',
        evidence: {
          direction: tailIsOfficial ? 'official-in-commentary' : 'commentary-in-official',
          tailLatestSeq: last.ft.seq ?? -1,
          tailLatestCapturedAt: frameTime(last.ft),
          matchedCount: chain.length,
          spanSeconds: Math.round((last.tPts - chain[0].tPts) * 1000) / 1000,
          offsetSeconds: Math.round(median(chain.map(item => item.offset)) * 1000) / 1000,
        },
      }
    }
    if (motion.isStatic) {
      foundStaticAmbiguity = true
    }
  }
  return foundStaticAmbiguity ? { status: 'static-ambiguous' } : { status: 'none' }
}

function tryClosestCoverageChain(byTi, d, tol, needed, minSpan) {
  const picked = []
  for (let ti = 0; ti < byTi.length; ti++) {
    const list = byTi[ti]
    if (!list.length) continue
    // Binary search for candidate in `list` (sorted by ascending `offset`) closest to `d`.
    let lo = 0
    let hi = list.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (list[mid].offset < d) lo = mid + 1
      else hi = mid
    }
    let best = list[lo]
    if (lo > 0 && Math.abs(list[lo - 1].offset - d) < Math.abs(best.offset - d)) {
      best = list[lo - 1]
    }
    if (Math.abs(best.offset - d) <= tol) picked.push(best)
  }
  if (picked.length < needed) return false
  return findBestMonotoneChain(picked, needed, minSpan) !== null
}

function hasContinuousMappedCoverage(tailA, poolB, tailB, poolA, mapping, ctx, minSpan, budget) {
  const delta = mapping.delta
  const uncertainty = Math.max(0.15, mapping.uncertainty ?? 0.15)
  const low = delta - uncertainty
  const high = delta + uncertainty
  const eps = COVERAGE_PAIR_HALF_WIDTH_SEC

  const neededA = Math.max(3, Math.ceil(tailB.length * 0.6))
  const neededB = Math.max(3, Math.ceil(tailA.length * 0.6))
  const dirA = []
  const dirB = []
  const byTiA = Array.from({ length: tailB.length }, () => [])
  const byTiB = Array.from({ length: tailA.length }, () => [])
  const events = [low, high]

  // Direction A: tailB mapped to poolA via offset d = ptsA - ptsB.
  if (tailB.length >= neededA && poolA.length >= neededA) {
    for (let ti = 0; ti < tailB.length; ti++) {
      const ft = tailB[ti]
      for (let pi = 0; pi < poolA.length; pi++) {
        budget.workSteps++
        if (checkBudget(budget, false)) return false
        const fp = poolA[pi]
        const offset = fp.pts - ft.pts
        if (offset + eps < low || offset - eps > high) continue
        if (!hasCommonPairablePixels(fp.fp, ft.fp, ctx.bitmap, ctx)) continue
        const cand = { ti, pi, tPts: ft.pts, pPts: fp.pts, offset }
        dirA.push(cand)
        byTiA[ti].push(cand)
        if (offset - eps > low && offset - eps < high) events.push(offset - eps)
        if (offset + eps > low && offset + eps < high) events.push(offset + eps)
      }
      byTiA[ti].sort((x, y) => x.offset - y.offset)
    }
  }

  // Direction B: tailA mapped to poolB via offset d = ptsA - ptsB.
  if (tailA.length >= neededB && poolB.length >= neededB) {
    for (let ti = 0; ti < tailA.length; ti++) {
      const ft = tailA[ti]
      for (let pi = 0; pi < poolB.length; pi++) {
        budget.workSteps++
        if (checkBudget(budget, false)) return false
        const fp = poolB[pi]
        const offset = ft.pts - fp.pts
        if (offset + eps < low || offset - eps > high) continue
        if (!hasCommonPairablePixels(ft.fp, fp.fp, ctx.bitmap, ctx)) continue
        const cand = { ti, pi, tPts: ft.pts, pPts: fp.pts, offset }
        dirB.push(cand)
        byTiB[ti].push(cand)
        if (offset - eps > low && offset - eps < high) events.push(offset - eps)
        if (offset + eps > low && offset + eps < high) events.push(offset + eps)
      }
      byTiB[ti].sort((x, y) => x.offset - y.offset)
    }
  }

  if (dirA.length < neededA && dirB.length < neededB) return false

  events.sort((x, y) => x - y)
  const unique = []
  for (let i = 0; i < events.length; i++) {
    if (!unique.length || events[i] - unique[unique.length - 1] > 1e-9) unique.push(events[i])
  }

  const testPoints = []
  for (let i = 0; i < unique.length; i++) {
    testPoints.push(unique[i])
    if (i + 1 < unique.length) testPoints.push((unique[i] + unique[i + 1]) / 2)
  }

  const tol = eps + 1e-9
  for (let i = 0; i < testPoints.length; i++) {
    budget.workSteps++
    if (checkBudget(budget, false)) return false
    const d = testPoints[i]
    if (dirA.length >= neededA) {
      if (tryClosestCoverageChain(byTiA, d, tol, neededA, minSpan)) continue
      const activeA = dirA.filter(c => Math.abs(c.offset - d) <= tol)
      const okA = activeA.length >= neededA && findBestMonotoneChain(activeA, neededA, minSpan, budget, true) !== null
      if (budget.exceeded) return false
      if (okA) continue
    }
    if (dirB.length >= neededB) {
      if (tryClosestCoverageChain(byTiB, d, tol, neededB, minSpan)) continue
      const activeB = dirB.filter(c => Math.abs(c.offset - d) <= tol)
      const okB = activeB.length >= neededB && findBestMonotoneChain(activeB, neededB, minSpan, budget, true) !== null
      if (budget.exceeded) return false
      if (okB) continue
    }
    return false
  }
  return true
}

function buildLiveEvidence(alignedPairs) {
  const last = alignedPairs[alignedPairs.length - 1]
  if (!last) return undefined
  return {
    officialSeq: last.fa.seq ?? -1,
    officialCapturedAt: frameTime(last.fa),
    commentarySeq: last.fb.seq ?? -1,
    commentaryCapturedAt: frameTime(last.fb),
  }
}

function extractVerifiedMappingFromMatched(alignedPairs, bitmap) {
  if (alignedPairs.length < 4) return undefined
  const span = alignedPairs[alignedPairs.length - 1].fa.pts - alignedPairs[0].fa.pts
  if (span < 0.5) return undefined
  const offsets = alignedPairs.map(p => p.fa.pts - p.fb.pts)
  let minOff = Infinity
  let maxOff = -Infinity
  for (let i = 0; i < offsets.length; i++) {
    if (offsets[i] < minOff) minOff = offsets[i]
    if (offsets[i] > maxOff) maxOff = offsets[i]
  }
  if (maxOff - minOff > 0.15) return undefined
  const motion = measureSharedTemporalMotion(alignedPairs.map(p => ({ a: p.fa.fp, b: p.fb.fp })), bitmap)
  if (motion.isStatic || motion.correlation < 0.85) return undefined
  const delta = median(offsets)
  const residual = median(offsets.map(o => Math.abs(o - delta)))
  const stepA = alignedPairs.length >= 2
    ? median(alignedPairs.slice(1).map((p, i) => p.fa.pts - alignedPairs[i].fa.pts))
    : 0.2
  const uncertainty = Math.max(0.15, residual + stepA / 2)
  return { delta, uncertainty }
}

export function evaluateSceneRelation(a, b, options = {}) {
  const minCapturedAt = Number.isFinite(options.minCapturedAt) ? options.minCapturedAt : Number.NEGATIVE_INFINITY
  const liveA = Number.isFinite(minCapturedAt) ? a.filter(f => frameTime(f) > minCapturedAt) : a
  const liveB = Number.isFinite(minCapturedAt) ? b.filter(f => frameTime(f) > minCapturedAt) : b
  if (!liveA.length || !liveB.length) return { status: 'insufficient' }

  const lastA = liveA[liveA.length - 1]
  const lastB = liveB[liveB.length - 1]
  const refWall = Number.isFinite(options.nowWall)
    ? options.nowWall
    : Math.max(frameTime(lastA), frameTime(lastB))
  if (refWall - frameTime(lastA) > 900 || refWall - frameTime(lastB) > 900) return { status: 'insufficient' }

  const recentA = selectTail(liveA, refWall, 850, 10)
  const recentB = selectTail(liveB, refWall, 850, 10)
  if (recentA.length < 3 || recentB.length < 3) return { status: 'insufficient' }

  const thresholds = options.sensitivity !== undefined
    ? resolveSceneThresholds(options.sensitivity)
    : DEFAULT_SCENE_THRESHOLDS
  const activeMasks = normalizeSceneMasks(options.commentaryMasks ?? [])
  const bitmap = buildExtraMaskBitmap(activeMasks)
  const ctx = createSceneCompareContext(bitmap, thresholds)
  const monotonicNow = options.monotonicNow ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const maxCalls = options.maxCompareCalls ?? DEFAULT_MAX_COMPARE_CALLS
  const budget = {
    calls: 0,
    maxCalls,
    workSteps: 0,
    maxWorkSteps: Math.max(maxCalls * 16, 200_000),
    startMs: monotonicNow(),
    maxMs: options.maxWorkMs ?? DEFAULT_MAX_SCENE_WORK_MS,
    now: monotonicNow,
    exceeded: false,
  }

  const simultaneous = matchSimultaneousPairs(recentA, liveB, ctx, budget)
  if (simultaneous.budgeted) return { status: 'insufficient', budgeted: true }
  const alignedPairs = simultaneous.pairs
  if (alignedPairs.length < 3) return { status: 'insufficient' }

  const liveEvidence = buildLiveEvidence(alignedPairs)
  const coarse = median(alignedPairs.map(p => p.comp.coarse))
  const detail = median(alignedPairs.map(p => p.comp.detail))
  const luma = median(alignedPairs.map(p => p.comp.luma))

  if (isSameSceneMetric({ coarse, detail, luma }, thresholds)) {
    const verifiedMapping = extractVerifiedMappingFromMatched(alignedPairs, bitmap)
    return {
      status: 'matched',
      coarse,
      detail,
      luma,
      ...(liveEvidence ? { liveEvidence } : {}),
      ...(verifiedMapping ? { verifiedMapping } : {}),
    }
  }

  const preferredOffset = options.verifiedMapping?.delta ?? null
  let staticAmbiguous = false

  // Build combined history+live pools and exact metric-ball chunk indices ONCE per side so
  // short live searches and extended history searches reuse the exact same index and cache.
  const poolA = mergePoolsBySeq(options.historyA ?? [], a)
  const poolB = mergePoolsBySeq(options.historyB ?? [], b)
  const liveSetA = new Set(a)
  const liveSetB = new Set(b)
  // Include history entries whose seq also appears in `a`/`b` (deduped by mergePoolsBySeq).
  const liveSeqA = new Set()
  for (let i = 0; i < a.length; i++) if (a[i].seq !== undefined) liveSeqA.add(a[i].seq)
  for (let i = 0; i < poolA.length; i++) if (poolA[i].seq !== undefined && liveSeqA.has(poolA[i].seq)) liveSetA.add(poolA[i])
  const liveSeqB = new Set()
  for (let i = 0; i < b.length; i++) if (b[i].seq !== undefined) liveSeqB.add(b[i].seq)
  for (let i = 0; i < poolB.length; i++) if (poolB[i].seq !== undefined && liveSeqB.has(poolB[i].seq)) liveSetB.add(poolB[i])

  const chunksB = buildPoolChunks(poolB, liveSetB, ctx, budget)
  if (!chunksB) return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
  const chunksA = buildPoolChunks(poolA, liveSetA, ctx, budget)
  if (!chunksA) return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }

  // 1. Short live-buffer shifted search (uses bounded 6-frame live tails vs full unfiltered live buffers).
  const shortTailA = selectTail(liveA, refWall, 850, 6)
  const shortTailB = selectTail(liveB, refWall, 850, 6)
  const shortA = hasShiftedSceneMatch(shortTailA, poolB, chunksB, liveSetB, true, ctx, 0.25, budget, preferredOffset)
  if (shortA.status === 'budgeted') return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
  if (shortA.status === 'drifted') {
    return { status: 'drifted', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}), shiftedEvidence: shortA.evidence }
  }
  if (shortA.status === 'static-ambiguous') staticAmbiguous = true

  const shortB = hasShiftedSceneMatch(shortTailB, poolA, chunksA, liveSetA, false, ctx, 0.25, budget, preferredOffset)
  if (shortB.status === 'budgeted') return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
  if (shortB.status === 'drifted') {
    return { status: 'drifted', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}), shiftedEvidence: shortB.evidence }
  }
  if (shortB.status === 'static-ambiguous') staticAmbiguous = true

  // 2. Extended combined history search (reusing the same metric-ball chunk indices and strictCache).
  const tailA = selectTail(liveA, refWall, 2000, 6)
  const tailB = selectTail(liveB, refWall, 2000, 6)

  const extA = hasShiftedSceneMatch(tailA, poolB, chunksB, null, true, ctx, 0.6, budget, preferredOffset)
  if (extA.status === 'budgeted') return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
  if (extA.status === 'drifted') {
    return { status: 'drifted', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}), shiftedEvidence: extA.evidence }
  }
  if (extA.status === 'static-ambiguous') staticAmbiguous = true

  const extB = hasShiftedSceneMatch(tailB, poolA, chunksA, null, false, ctx, 0.6, budget, preferredOffset)
  if (extB.status === 'budgeted') return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
  if (extB.status === 'drifted') {
    return { status: 'drifted', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}), shiftedEvidence: extB.evidence }
  }
  if (extB.status === 'static-ambiguous') staticAmbiguous = true

  if (staticAmbiguous) {
    return { status: 'uncertain', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}) }
  }

  // 3. Before declaring `diverged`, prove continuous mapped coverage across the credible mapping interval.
  const signedOffset = Number.isFinite(options.appliedOffsetSeconds) ? options.appliedOffsetSeconds : 0
  const hasLargeAppliedOffset = Math.abs(signedOffset) > 0.5
  const mapping = options.verifiedMapping ?? null
  if (mapping !== null) {
    const coverageMinSpan = Math.min(
      0.6,
      Math.max(
        0.25,
        Math.min(
          tailA.length >= 2 ? tailA[tailA.length - 1].pts - tailA[0].pts : 0,
          tailB.length >= 2 ? tailB[tailB.length - 1].pts - tailB[0].pts : 0,
        ) * 0.5,
      ),
    )
    const covered = hasContinuousMappedCoverage(tailA, poolB, tailB, poolA, mapping, ctx, coverageMinSpan, budget)
    if (budget.exceeded) {
      return { status: 'insufficient', coarse, detail, luma, budgeted: true, ...(liveEvidence ? { liveEvidence } : {}) }
    }
    if (!covered) {
      return { status: 'insufficient', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}) }
    }
  } else if (hasLargeAppliedOffset || options.requireVerifiedMapping) {
    return { status: 'insufficient', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}) }
  }

  if (
    (coarse >= thresholds.divergeCoarse && detail >= thresholds.divergeDetail)
    || detail >= thresholds.divergeStrongDetail
    || luma >= thresholds.divergeLuma
  ) {
    return { status: 'diverged', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}) }
  }
  return { status: 'uncertain', coarse, detail, luma, ...(liveEvidence ? { liveEvidence } : {}) }
}
