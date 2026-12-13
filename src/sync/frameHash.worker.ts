import { evaluateSceneRelation, fingerprint, FramePairDistanceCache, matchFrames, WIDTH, HEIGHT, type HashFrame } from './frameHashCore.mjs'
import type { HashRequest, HashResponse } from './frameHashProtocol'
import type { SourceRole } from '../core/types'

interface Frame extends HashFrame { frameId: number; wall: number; capturedAt: number; seq: number }
const buffers = { official: [] as Frame[], commentary: [] as Frame[] }
const history = { official: [] as Frame[], commentary: [] as Frame[] }
const historyGen: Record<SourceRole, number> = { official: 0, commentary: 0 }
const historyVersion: Record<SourceRole, number> = { official: 0, commentary: 0 }
const nextFineFrameId: Record<SourceRole, number> = { official: 0, commentary: 0 }
const nextHistoryFrameId: Record<SourceRole, number> = { official: 0, commentary: 0 }
const finePairCache = new FramePairDistanceCache(720)
let coarsePairCache: FramePairDistanceCache | null = null
let lastCoarseScan: { key: string; match: ReturnType<typeof matchFrames> } | null = null
const epochs = { official: '', commentary: '' }
const latestPts: Record<SourceRole, number | null> = { official: null, commentary: null }
let since = -Infinity
function send(message: HashResponse): void { postMessage(message) }
function reset(role: SourceRole, preserveHistory = false): void {
  buffers[role] = []
  epochs[role] = ''
  finePairCache.clearRole(role)
  if (!preserveHistory) {
    history[role] = []
    latestPts[role] = null
    historyGen[role] += 1
    historyVersion[role] += 1
    coarsePairCache?.clearRole(role)
    lastCoarseScan = null
  }
}

const PEER_HISTORY_SECONDS = 75
const MIN_LOCAL_HISTORY_SECONDS = 45
const MAX_LOCAL_HISTORY_SECONDS = 195
const HISTORY_FRAME_INTERVAL = 0.19
const PEER_LOCAL_MAX_FRAMES = 400
let localHistorySeconds = PEER_HISTORY_SECONDS

function storageHistorySeconds(): number {
  return Math.max(PEER_HISTORY_SECONDS, localHistorySeconds)
}

function maxFramesForSeconds(seconds: number): number {
  return Math.max(PEER_LOCAL_MAX_FRAMES, Math.ceil(seconds / HISTORY_FRAME_INTERVAL) + 10)
}

function trimHistoryList(role: SourceRole): boolean {
  const list = history[role]
  if (!list.length) return false
  const limitSeconds = storageHistorySeconds()
  const limitFrames = maxFramesForSeconds(limitSeconds)
  let trimmed = false
  while (list.length > limitFrames || (list.length > 1 && list.at(-1)!.pts - list[0]!.pts > limitSeconds)) {
    list.shift()
    trimmed = true
  }
  if (trimmed) historyVersion[role] += 1
  return trimmed
}

function sliceWindowEndingAt(list: readonly Frame[], endPts: number, maxSeconds: number, maxFrames: number): Frame[] {
  if (!list.length) return []
  const upper = Number.isFinite(endPts) ? endPts : list.at(-1)!.pts
  const cutoff = upper - maxSeconds
  let endExclusive = list.length
  while (endExclusive > 0 && list[endExclusive - 1]!.pts > upper) endExclusive -= 1
  if (endExclusive === 0) return []
  let start = 0
  while (start < endExclusive && list[start]!.pts < cutoff) start += 1
  const minIndex = Math.max(start, endExclusive - maxFrames)
  return list.slice(minIndex, endExclusive)
}

function sliceRecentWindow(list: readonly Frame[], maxSeconds: number, maxFrames: number): Frame[] {
  if (!list.length) return []
  return sliceWindowEndingAt(list, list.at(-1)!.pts, maxSeconds, maxFrames)
}

/**
 * Anchor Peer Sync's trailing window to the current playhead after large rewinds (> half window)
 * so an expanded 195 s local history never traps Peer Sync on pre-rewind future frames.
 */
function peerWindowEndPts(role: SourceRole, list: readonly Frame[], windowSeconds: number): number {
  const maxPts = list.at(-1)!.pts
  const current = latestPts[role]
  if (current !== null && Number.isFinite(current) && maxPts - current > windowSeconds / 2) {
    return current
  }
  return maxPts
}

function addHistoryFrame(role: SourceRole, frame: Frame): void {
  const list = history[role]
  const { pts } = frame
  const last = list.at(-1)
  const limitSeconds = storageHistorySeconds()
  let changed = false
  if (last && pts < last.pts - limitSeconds) {
    list.length = 0
    historyGen[role] += 1
    coarsePairCache?.clearRole(role)
    changed = true
  }
  // Rewinding on the same timeline can fill gaps without duplicating samples or discarding newer frames.
  if (!list.length || pts > list.at(-1)!.pts) {
    if (!list.length || pts - list.at(-1)!.pts >= HISTORY_FRAME_INTERVAL) {
      list.push({ ...frame, frameId: ++nextHistoryFrameId[role] })
      changed = true
    }
  } else {
    const index = list.findIndex(existing => existing.pts >= pts)
    const prev = list[index - 1]
    if ((!prev || pts - prev.pts >= HISTORY_FRAME_INTERVAL) && list[index]!.pts - pts >= HISTORY_FRAME_INTERVAL) {
      list.splice(index, 0, { ...frame, frameId: ++nextHistoryFrameId[role] })
      changed = true
    }
  }
  const limitFrames = maxFramesForSeconds(limitSeconds)
  while (list.length > limitFrames || (list.length > 1 && list.at(-1)!.pts - list[0]!.pts > limitSeconds)) {
    list.shift()
    changed = true
  }
  if (changed) historyVersion[role] += 1
}
function spanOf(frames: readonly HashFrame[]): number {
  return frames.length >= 2 ? Math.max(0, frames.at(-1)!.pts - frames[0]!.pts) : 0
}

const DETAIL_LENGTH = (WIDTH * HEIGHT) / 4
const HASH_COUNT = 12
const MAX_REMOTE_PEER_FRAMES = 400
const MIN_ACCEPTED_PAIRS = 20
const MIN_ACCEPTED_SPAN = 1.25
const FINE_MAX_RESIDUAL = 0.045
const COARSE_MAX_RESIDUAL = 0.1

function isAcceptedMatch(match: ReturnType<typeof matchFrames>, coarse: boolean): boolean {
  return match.status === 'ok'
    && match.offset !== undefined
    && (match.pairs?.length ?? 0) >= MIN_ACCEPTED_PAIRS
    && (match.span ?? 0) >= MIN_ACCEPTED_SPAN
    && (match.residual ?? Infinity) <= (coarse ? COARSE_MAX_RESIDUAL : FINE_MAX_RESIDUAL)
}

function isDiagnosticRejection(reason: string | undefined): boolean {
  return reason === 'ambiguous-sequence' || reason === 'static-sequence' || reason === 'inconsistent-motion'
}

function isValidRemoteFrames(frames: unknown): frames is HashFrame[] {
  if (!Array.isArray(frames) || frames.length > MAX_REMOTE_PEER_FRAMES) return false
  let prevPts = -Infinity
  for (let i = 0; i < frames.length; i++) {
    const item = frames[i] as HashFrame | null | undefined
    if (!item || typeof item !== 'object' || !Number.isFinite(item.pts) || item.pts <= prevPts) return false
    prevPts = item.pts
    const fp = item.fp
    if (!fp || typeof fp !== 'object') return false
    if (!Array.isArray(fp.hashes) || fp.hashes.length !== HASH_COUNT) return false
    if (!(fp.detail instanceof Float32Array) || fp.detail.length !== DETAIL_LENGTH) return false
    if (!(fp.valid instanceof Uint8Array) || fp.valid.length !== DETAIL_LENGTH) return false
  }
  return true
}

self.onmessage = (event: MessageEvent<HashRequest>) => {
  const request = event.data
  try {
    if (request.type === 'reset') {
      for (const role of request.role ? [request.role] : ['official', 'commentary'] as const) reset(role, request.preserveHistory)
    } else if (request.type === 'configure') {
      const requested = Number.isFinite(request.maxHistorySeconds) ? request.maxHistorySeconds : PEER_HISTORY_SECONDS
      const next = Math.max(MIN_LOCAL_HISTORY_SECONDS, Math.min(MAX_LOCAL_HISTORY_SECONDS, Math.round(requested)))
      if (next !== localHistorySeconds) {
        localHistorySeconds = next
        trimHistoryList('official')
        trimHistoryList('commentary')
        lastCoarseScan = null
        const targetCap = maxFramesForSeconds(localHistorySeconds)
        if (coarsePairCache && coarsePairCache.capacity !== targetCap) {
          coarsePairCache = null
        } else {
          coarsePairCache?.clear()
        }
      }
    } else if (request.type === 'fresh') {
      since = request.since
    } else if (request.type === 'frame') {
      const { role, pts, wall, epoch, width, height, pixels } = request
      if (epochs[role] !== epoch || (buffers[role].length && pts <= buffers[role].at(-1)!.pts)) reset(role, true)
      epochs[role] = epoch
      if (width * height * 4 !== pixels.length || width * height > 131072) throw new Error('画面取样尺寸无效')
      const gray = new Uint8Array(WIDTH * HEIGHT)
      for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
        const index = (Math.min(height - 1, Math.floor((y + 0.5) * height / HEIGHT)) * width
          + Math.min(width - 1, Math.floor((x + 0.5) * width / WIDTH))) * 4
        gray[y * WIDTH + x] = Math.round(pixels[index]! * 0.299 + pixels[index + 1]! * 0.587 + pixels[index + 2]! * 0.114)
      }
      const frame: Frame = {
        frameId: ++nextFineFrameId[role],
        pts,
        wall,
        capturedAt: request.capturedAt ?? wall,
        seq: request.seq ?? request.id,
        fp: fingerprint(gray, request.masks.map(r => ({ x: r.x, y: r.y, width: r.w, height: r.h }))),
      }
      buffers[role].push(frame)
      while (buffers[role].length > 720 || pts - buffers[role][0]!.pts > 12) buffers[role].shift()
      addHistoryFrame(role, frame)
      latestPts[role] = pts
      send({ type: 'ack', id: request.id, role, epoch, accepted: true, ...(request.seq !== undefined ? { seq: request.seq } : {}) })
    } else if (request.type === 'scene') {
      try {
        const commentaryMasks = request.commentaryMasks.map(r => ({ x: r.x, y: r.y, width: r.w, height: r.h }))
        const mappingGen = request.verifiedMappingHistoryGen
        const usableMapping = request.verifiedMapping && (
          !mappingGen
          || (mappingGen.official === historyGen.official && mappingGen.commentary === historyGen.commentary)
        )
          ? request.verifiedMapping
          : null
        const relation = evaluateSceneRelation(buffers.official, buffers.commentary, {
          commentaryMasks,
          historyA: history.official,
          historyB: history.commentary,
          appliedOffsetSeconds: request.appliedOffsetSeconds,
          verifiedMapping: usableMapping,
          requireVerifiedMapping: request.requireVerifiedMapping,
          ...(request.sensitivity !== undefined ? { sensitivity: request.sensitivity } : {}),
          nowWall: request.nowWall,
          minCapturedAt: request.minCapturedAt,
        })
        send({ type: 'scene', id: request.id, relation, historyGen: { ...historyGen } })
      } catch {
        // Always settle scene requests with an ID-matched terminal response; never fall through to id-less 'error'.
        send({ type: 'scene', id: request.id, relation: { status: 'insufficient' }, historyGen: { ...historyGen } })
      }
    } else if (request.type === 'export-peer-window') {
      try {
        const list = history[request.role]
        if (!list.length) {
          send({ type: 'peer-window', id: request.id, role: request.role, frames: [] })
          return
        }
        const windowSeconds = Math.max(5, Math.min(75, Number.isFinite(request.maxSeconds) ? request.maxSeconds : 60))
        const endPts = peerWindowEndPts(request.role, list, windowSeconds)
        // Keep scene-only fields (`mean`, `luma`, `seq`, `capturedAt`) strictly worker-internal.
        const slice = sliceWindowEndingAt(list, endPts, windowSeconds, MAX_REMOTE_PEER_FRAMES)
          .map(f => ({
            pts: f.pts,
            fp: {
              hashes: [...f.fp.hashes],
              detail: new Float32Array(f.fp.detail),
              valid: new Uint8Array(f.fp.valid),
            },
          }))
        send({ type: 'peer-window', id: request.id, role: request.role, frames: slice })
      } catch {
        // Never allow peer-window export errors to poison the shared local sampler error state.
        send({ type: 'peer-window', id: request.id, role: request.role, frames: [] })
      }
    } else if (request.type === 'match-peer') {
      const list = history[request.role]
      const local = list.length
        ? sliceWindowEndingAt(list, peerWindowEndPts(request.role, list, PEER_HISTORY_SECONDS), PEER_HISTORY_SECONDS, PEER_LOCAL_MAX_FRAMES)
        : []
      try {
        const remote = request.remoteFrames
        if (!isValidRemoteFrames(remote)) {
          send({ type: 'peer-match', id: request.id, match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: spanOf(local) })
          return
        }
        const result = local.length >= 8 && remote.length >= 8
          ? matchFrames(local, remote, { stepTolerance: 0.25, maxDetail: 0.075, minSpan: 1.5, temporalStep: 3, maxGap: 0.9 })
          : { status: 'rejected' as const, reason: 'short-window' }
        send({ type: 'peer-match', id: request.id, match: result, localSpan: spanOf(local) })
      } catch {
        // Isolate untrusted remote peer matching failures from global worker error state.
        send({ type: 'peer-match', id: request.id, match: { status: 'rejected', reason: 'invalid-remote-frames' }, localSpan: spanOf(local) })
      }
    } else {
      const a = buffers.official.filter(f => !request.fresh || f.wall >= since)
      const b = buffers.commentary.filter(f => !request.fresh || f.wall >= since)
      // Readback can skip different frames per role. A wider temporal baseline
      // compares sustained motion without requiring identical adjacent gaps.
      // During fresh post-seek verification, skip matching until enough frames and reference
      // span exist to satisfy the acceptance gate, matching `matchFrames`'s `a`-span contract.
      const freshTooShort = request.fresh
        && (a.length < MIN_ACCEPTED_PAIRS || b.length < MIN_ACCEPTED_PAIRS
          || spanOf(a) < MIN_ACCEPTED_SPAN)
      let result: ReturnType<typeof matchFrames> = freshTooShort
        ? { status: 'rejected', reason: 'short-window' }
        : matchFrames(a, b, { temporalStep: 3, temporalBaselineSeconds: 0.35, pairCache: finePairCache })
      let coarse = false
      const localMaxFrames = maxFramesForSeconds(localHistorySeconds)
      const localHistoryA = localHistorySeconds < storageHistorySeconds()
        ? sliceRecentWindow(history.official, localHistorySeconds, localMaxFrames)
        : history.official
      const localHistoryB = localHistorySeconds < storageHistorySeconds()
        ? sliceRecentWindow(history.commentary, localHistorySeconds, localMaxFrames)
        : history.commentary
      // Fall back to the coarse history window whenever the 12 s fine buffer does not meet
      // the full acceptance gate (e.g. ~11 s live offset edge overlap or 25/30 fps jitter).
      if (!request.fresh && !isAcceptedMatch(result, false)) {
        // Compute visual head gap invariant to arbitrary per-stream PTS origins.
        const fineVisualGap = result.status === 'ok' && result.offset !== undefined && a.length > 0 && b.length > 0
          ? Math.abs((a.at(-1)!.pts - b.at(-1)!.pts) - result.offset)
          : Infinity
        const fineConverging = result.status === 'ok'
          && result.offset !== undefined
          && (result.residual ?? Infinity) <= FINE_MAX_RESIDUAL
          && (result.pairs?.length ?? 0) >= 14
          && (result.span ?? 0) >= 0.9
          && fineVisualGap < 9.0
          && Math.min(spanOf(a), spanOf(b)) < 2.5
        const coarseKey = `${localHistorySeconds}:${historyGen.official}:${historyGen.commentary}:${historyVersion.official}:${historyVersion.commentary}`
        let found: ReturnType<typeof matchFrames>
        if (lastCoarseScan?.key === coarseKey) {
          found = lastCoarseScan.match
        } else {
          if (!coarsePairCache || coarsePairCache.capacity !== localMaxFrames) {
            coarsePairCache = new FramePairDistanceCache(localMaxFrames)
          }
          found = matchFrames(localHistoryA, localHistoryB, {
            stepTolerance: 0.25,
            maxDetail: 0.075,
            minSpan: 1.5,
            temporalStep: 3,
            maxGap: 0.9,
            pairCache: coarsePairCache,
          })
          lastCoarseScan = { key: coarseKey, match: found }
        }
        if (isAcceptedMatch(found, true)) {
          // If the fine buffer is actively converging on an in-window match (< 9 s visual gap),
          // avoid preempting it with a noisy low-pair coarse estimate, while accepting strong coarse matches immediately.
          const coarseTight = (found.residual ?? Infinity) <= 0.055 && (found.pairs?.length ?? 0) >= 25
          if (!fineConverging || coarseTight) {
            result = found
            coarse = true
          }
        } else if (found.status === 'rejected' && isDiagnosticRejection(found.reason) && !isDiagnosticRejection(result.reason) && !fineConverging) {
          result = found
          coarse = true
        }
      }
      send({ type: 'result', id: request.id, match: result,
        counts: { official: a.length, commentary: b.length },
        historySpan: { official: spanOf(localHistoryA), commentary: spanOf(localHistoryB) },
        coarse,
        historyGen: { ...historyGen } })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '画面匹配失败'
    send({ type: 'error', message: message === 'insufficient visible area'
      ? '忽略区域过大，请至少保留四分之一画面' : message })
    if (request.type === 'frame') {
      send({ type: 'ack', id: request.id, role: request.role, epoch: request.epoch, accepted: false, ...(request.seq !== undefined ? { seq: request.seq } : {}) })
    }
  }
}
