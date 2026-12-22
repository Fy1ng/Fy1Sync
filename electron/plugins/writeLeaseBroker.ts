import { randomUUID } from 'node:crypto'
import type { DouyuTaskManager } from '../douyuTasks'
import type { DouyuAccountOperationContext } from '../../server/douyu/types'
import type {
  DouyuWriteLeaseAcquireResult,
  DouyuWriteLeaseContext,
  DouyuWriteLeaseStatus,
} from '../../packages/plugin-sdk'

export interface WriteLeaseBrokerDeps {
  tasks: Pick<DouyuTaskManager, 'runAccountOperation'>
  isAccountReady: (accountId: string) => boolean
  onLeaseAborted?: (payload: { operationId: string; leaseId: string; workerGeneration: number }) => void
  onWriteSettled?: (accountId: string) => void
  id?: () => string
}

interface ActiveLease {
  readonly operationId: string
  readonly leaseId: string
  readonly workerGeneration: number
  readonly accountId: string
  readonly context: DouyuAccountOperationContext
  state: 'queued' | 'granted' | 'submitted' | 'settled'
  submitted: boolean
  inFlight: number
  workerReleased: boolean
  aborted: boolean
  settled: boolean
  error?: string
  readonly opAbort: AbortController
  laneSignal?: AbortSignal
  releaseLane?: () => void
  grantResolve?: (granted: boolean) => void
  runPromise?: Promise<unknown>
}

const MAX_LEDGER_ENTRIES = 200

/**
 * Bridges UtilityProcess plugin write requests onto Main's single `DouyuTaskManager`
 * account-write lane.
 *
 * Key safety invariants (from architecture review):
 * 1. `operationId` and AbortController are created in Main BEFORE queuing.
 * 2. Transitions follow `queued -> granted -> submitted -> settled`.
 * 3. `submitted` is flipped ONLY right before Main dispatches a real network write,
 *    after re-verifying account readiness and lease liveness.
 * 4. Cancellation returns promptly to the caller, while any already-dispatched write
 *    CONTINUES holding the single write lane until actual HTTP settlement.
 * 5. Worker death cancels queued/unsubmitted leases immediately and refuses new writes
 *    from that generation, but NEVER frees the lane prematurely while a Main HTTP write
 *    is still in flight.
 */
export class DouyuWriteLeaseBroker {
  private readonly byOperation = new Map<string, ActiveLease>()
  private readonly byLease = new Map<string, ActiveLease>()
  private readonly settlingRuns = new Map<string, Promise<unknown>>()
  private readonly ledger = new Map<string, DouyuWriteLeaseStatus>()
  private readonly id: () => string

  constructor(private readonly deps: WriteLeaseBrokerDeps) {
    this.id = deps.id ?? randomUUID
  }

  hasActiveWrites(): boolean {
    for (const lease of this.byOperation.values()) {
      if (!lease.settled && (lease.inFlight > 0 || lease.state === 'granted' || lease.state === 'submitted')) {
        return true
      }
    }
    return false
  }

  async acquire(
    workerGeneration: number,
    rawContext: DouyuWriteLeaseContext,
  ): Promise<DouyuWriteLeaseAcquireResult> {
    if (this.settlingRuns.size > 0) {
      await Promise.allSettled([...this.settlingRuns.values()])
    }
    const operationId = this.id()
    const leaseId = this.id()
    const context: DouyuAccountOperationContext = {
      accountId: rawContext.accountId,
      originRoom: rawContext.originRoom,
      rooms: [...rawContext.rooms],
      ...(rawContext.scope === 'account' ? { scope: 'account' as const } : {}),
      ...(rawContext.policy ? { policy: rawContext.policy } : {}),
    }

    const record: ActiveLease = {
      operationId,
      leaseId,
      workerGeneration,
      accountId: context.accountId,
      context,
      state: 'queued',
      submitted: false,
      inFlight: 0,
      workerReleased: false,
      aborted: false,
      settled: false,
      opAbort: new AbortController(),
    }
    this.byOperation.set(operationId, record)
    this.byLease.set(leaseId, record)
    this.recordLedger(record)

    const grantedPromise = new Promise<boolean>((resolve) => {
      record.grantResolve = resolve
    })

    const runPromise = this.deps.tasks.runAccountOperation(
      context,
      (laneSignal) => {
        if (record.aborted || laneSignal.aborted || !this.deps.isAccountReady(record.accountId)) {
          record.aborted = true
          record.grantResolve?.(false)
          record.grantResolve = undefined
          return Promise.resolve(null)
        }
        record.laneSignal = laneSignal
        record.state = 'granted'
        this.recordLedger(record)
        const onLaneAbort = () => {
          record.aborted = true
          this.recordLedger(record)
          this.deps.onLeaseAborted?.({
            operationId: record.operationId,
            leaseId: record.leaseId,
            workerGeneration: record.workerGeneration,
          })
          this.maybeSettleLane(record)
        }
        laneSignal.addEventListener('abort', onLaneAbort, { once: true })
        return new Promise<null>((resolveLane) => {
          record.releaseLane = () => {
            laneSignal.removeEventListener('abort', onLaneAbort)
            resolveLane(null)
          }
          record.grantResolve?.(true)
          record.grantResolve = undefined
          if (record.aborted || record.workerReleased || laneSignal.aborted) {
            this.maybeSettleLane(record)
          }
        })
      },
      record.opAbort.signal,
    )

    const settledRun = runPromise.then((outcome) => {
      if (record.grantResolve) {
        record.grantResolve(false)
        record.grantResolve = undefined
      }
      if (record.inFlight === 0) {
        this.finalizeRecord(record, outcome.status === 'failed' ? 'write-lane-failed' : undefined)
      }
    }).catch((error) => {
      if (record.grantResolve) {
        record.grantResolve(false)
        record.grantResolve = undefined
      }
      if (record.inFlight === 0) {
        this.finalizeRecord(record, error instanceof Error ? error.message : 'write-lane-error')
      }
    })
    record.runPromise = settledRun

    const raceOutcome = await Promise.race([
      grantedPromise.then(granted => ({ kind: 'grant' as const, granted })),
      runPromise.then(outcome => ({ kind: 'outcome' as const, outcome })),
    ])

    if (raceOutcome.kind === 'grant' && raceOutcome.granted) {
      return {
        status: 'granted',
        operationId,
        leaseId,
        workerGeneration,
      }
    }

    if (raceOutcome.kind === 'outcome') {
      if (raceOutcome.outcome.status === 'busy') return { status: 'busy', operationId }
      if (raceOutcome.outcome.status === 'unavailable') return { status: 'unavailable', operationId }
      return { status: 'cancelled', operationId }
    }

    const settledOutcome = await runPromise.catch(() => ({ status: 'cancelled' as const }))
    if (settledOutcome.status === 'busy') return { status: 'busy', operationId }
    if (settledOutcome.status === 'unavailable') return { status: 'unavailable', operationId }
    return { status: 'cancelled', operationId }
  }

  /**
   * Execute a single Main-side network write bound to an active lease.
   * Marks `submitted = true` right before calling `dispatch`, and guarantees the lane
   * remains occupied until `dispatch` settles even if cancelled or the worker dies.
   */
  async runBoundWrite<T>(
    leaseId: string,
    workerGeneration: number,
    dispatch: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ ok: true; value: T; dispatched: true } | { ok: false; code: string; message: string; dispatched: boolean }> {
    const record = this.byLease.get(leaseId)
    if (!record || record.settled) {
      return { ok: false, code: 'lease-expired', message: '写入租约已失效，请重新操作', dispatched: false }
    }
    if (record.workerGeneration !== workerGeneration) {
      return { ok: false, code: 'stale-worker', message: '插件宿主已重启，请核对后重新操作', dispatched: false }
    }
    if (record.state !== 'granted' && record.state !== 'submitted') {
      return { ok: false, code: 'lease-not-granted', message: '写入租约尚未就绪', dispatched: false }
    }
    if (record.aborted || record.workerReleased || record.laneSignal?.aborted || record.opAbort.signal.aborted) {
      return { ok: false, code: 'lease-aborted', message: '写入操作已取消，未发送请求', dispatched: false }
    }
    if (!this.deps.isAccountReady(record.accountId)) {
      return { ok: false, code: 'account-changed', message: '账号状态已变化，未发送请求', dispatched: false }
    }

    const requestAbort = new AbortController()
    const onAbort = () => requestAbort.abort()
    record.opAbort.signal.addEventListener('abort', onAbort, { once: true })
    record.laneSignal?.addEventListener('abort', onAbort, { once: true })

    record.state = 'submitted'
    record.submitted = true
    record.inFlight += 1
    this.recordLedger(record)

    try {
      const value = await dispatch(requestAbort.signal)
      return { ok: true, value, dispatched: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : '写入请求未确认完成'
      record.error = message
      return { ok: false, code: 'request-failed', message, dispatched: true }
    } finally {
      record.opAbort.signal.removeEventListener('abort', onAbort)
      record.laneSignal?.removeEventListener('abort', onAbort)
      record.inFlight -= 1
      this.recordLedger(record)
      if (record.inFlight === 0) {
        this.deps.onWriteSettled?.(record.accountId)
        this.maybeSettleLane(record)
        if (record.settled && record.runPromise) {
          await record.runPromise
        }
      }
    }
  }

  /**
   * Execute a single synchronous Main-side write (e.g. a WebSocket frame send) bound to an active lease.
   * Atomically verifies lease liveness and account readiness, flips `submitted = true`, increments
   * `inFlight`, executes `write()` synchronously, and returns an idempotent `finish()` callback
   * that releases `inFlight` and settles the write lane once the transport closes.
   */
  dispatchBoundSync(
    leaseId: string,
    workerGeneration: number,
    write: () => void,
  ):
    | { ok: true; dispatched: true; finish: () => void }
    | { ok: false; code: string; message: string; dispatched: boolean } {
    const record = this.byLease.get(leaseId)
    if (!record || record.settled) {
      return { ok: false, code: 'lease-expired', message: '写入租约已失效，请重新操作', dispatched: false }
    }
    if (record.workerGeneration !== workerGeneration) {
      return { ok: false, code: 'stale-worker', message: '插件宿主已重启，请核对后重新操作', dispatched: false }
    }
    if (record.state !== 'granted' && record.state !== 'submitted') {
      return { ok: false, code: 'lease-not-granted', message: '写入租约尚未就绪', dispatched: false }
    }
    if (record.aborted || record.workerReleased || record.laneSignal?.aborted || record.opAbort.signal.aborted) {
      return { ok: false, code: 'lease-aborted', message: '写入操作已取消，未发送请求', dispatched: false }
    }
    if (!this.deps.isAccountReady(record.accountId)) {
      return { ok: false, code: 'account-changed', message: '账号状态已变化，未发送请求', dispatched: false }
    }

    record.state = 'submitted'
    record.submitted = true
    record.inFlight += 1
    this.recordLedger(record)

    let finished = false
    const finish = (error?: string) => {
      if (finished) return
      finished = true
      if (error && !record.error) record.error = error
      record.inFlight = Math.max(0, record.inFlight - 1)
      this.recordLedger(record)
      if (record.inFlight === 0) {
        this.deps.onWriteSettled?.(record.accountId)
        this.maybeSettleLane(record)
      }
    }

    try {
      write()
      return { ok: true, dispatched: true, finish: () => finish() }
    } catch (error) {
      const message = error instanceof Error ? error.message : '写入请求未确认完成'
      finish(message)
      return { ok: false, code: 'request-failed', message, dispatched: true }
    }
  }

  cancel(operationId: string): { cancelled: boolean; submitted: boolean } {
    const record = this.byOperation.get(operationId)
    if (!record) {
      const past = this.ledger.get(operationId)
      return { cancelled: false, submitted: past?.submitted ?? false }
    }
    const alreadySubmitted = record.submitted
    record.aborted = true
    record.opAbort.abort()
    this.recordLedger(record)
    this.maybeSettleLane(record)
    return { cancelled: true, submitted: alreadySubmitted }
  }

  async release(leaseId: string, workerGeneration: number): Promise<{ released: boolean; settled: boolean }> {
    const record = this.byLease.get(leaseId)
    if (!record) {
      const settling = this.settlingRuns.get(leaseId)
      if (settling) await settling
      return { released: false, settled: true }
    }
    if (record.workerGeneration !== workerGeneration) {
      return { released: false, settled: true }
    }
    record.workerReleased = true
    this.maybeSettleLane(record)
    if (record.settled && record.runPromise) {
      await record.runPromise
    }
    return { released: true, settled: record.settled }
  }

  /** Called whenever a UtilityProcess generation exits or is intentionally replaced. */
  onWorkerGenerationExit(workerGeneration: number): void {
    for (const record of [...this.byOperation.values()]) {
      if (record.workerGeneration !== workerGeneration) continue
      record.aborted = true
      record.workerReleased = true
      // Abort queued/unsubmitted ops immediately; in-flight writes keep the lane until settled.
      record.opAbort.abort()
      this.recordLedger(record)
      this.maybeSettleLane(record)
    }
  }

  status(operationId: string): DouyuWriteLeaseStatus | null {
    const active = this.byOperation.get(operationId)
    if (active) return this.toStatus(active)
    return this.ledger.get(operationId) ?? null
  }

  dispose(): void {
    for (const record of [...this.byOperation.values()]) {
      record.aborted = true
      record.workerReleased = true
      record.opAbort.abort()
      this.maybeSettleLane(record)
    }
  }

  private maybeSettleLane(record: ActiveLease): void {
    if (record.settled) return
    if (record.inFlight > 0) return
    if (!record.workerReleased && !record.aborted && !record.laneSignal?.aborted) return
    const release = record.releaseLane
    record.releaseLane = undefined
    const runPromise = record.runPromise
    this.finalizeRecord(record)
    if (runPromise) {
      const tracked = runPromise.finally(() => {
        if (this.settlingRuns.get(record.leaseId) === tracked) {
          this.settlingRuns.delete(record.leaseId)
        }
      })
      this.settlingRuns.set(record.leaseId, tracked)
    }
    release?.()
  }

  private finalizeRecord(record: ActiveLease, error?: string): void {
    if (record.settled) return
    record.settled = true
    record.state = 'settled'
    if (error && !record.error) record.error = error
    this.recordLedger(record)
    this.byOperation.delete(record.operationId)
    this.byLease.delete(record.leaseId)
  }

  private toStatus(record: ActiveLease): DouyuWriteLeaseStatus {
    return {
      operationId: record.operationId,
      state: record.state,
      submitted: record.submitted,
      inFlight: record.inFlight,
      aborted: record.aborted,
      settled: record.settled,
      ...(record.error ? { error: record.error } : {}),
    }
  }

  private recordLedger(record: ActiveLease): void {
    this.ledger.set(record.operationId, this.toStatus(record))
    if (this.ledger.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.ledger.keys().next().value
      if (oldest !== undefined) this.ledger.delete(oldest)
    }
  }
}
