import { describe, expect, it, vi } from 'vitest'
import { DouyuTaskManager } from '../douyuTasks'
import { DouyuWriteLeaseBroker } from './writeLeaseBroker'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeFixture() {
  const tasks = new DouyuTaskManager({
    load: () => undefined,
    save() {},
    run: async () => ({ status: 'succeeded', message: 'ok' }),
    sendMessage: async () => ({ status: 'succeeded', message: 'ok', nextAllowedAt: null }),
  })
  tasks.setActiveAccount('default')
  tasks.setRoom('6657')
  tasks.setRuntime({ foreground: true, locked: false, suspended: false })

  let accountReady = true
  const onLeaseAborted = vi.fn()
  const onWriteSettled = vi.fn()
  const broker = new DouyuWriteLeaseBroker({
    tasks,
    isAccountReady: id => accountReady && id === 'default',
    onLeaseAborted,
    onWriteSettled,
  })
  return {
    tasks,
    broker,
    onLeaseAborted,
    onWriteSettled,
    setAccountReady(v: boolean) { accountReady = v },
    dispose() { broker.dispose(); tasks.dispose() },
  }
}

describe('DouyuWriteLeaseBroker', () => {
  it('enforces queued -> granted -> submitted -> settled on the single write lane', async () => {
    const f = makeFixture()
    try {
      expect(f.broker.hasActiveWrites()).toBe(false)
      const lease = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(lease.status).toBe('granted')
      if (lease.status !== 'granted') throw new Error('expected granted')
      expect(f.broker.hasActiveWrites()).toBe(true)

      // A second concurrent acquire on the same account must see `busy` while the first lease holds the lane.
      const second = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(second.status).toBe('busy')

      const http = deferred<string>()
      const writePromise = f.broker.runBoundWrite(lease.leaseId, 1, async () => http.promise)
      expect(f.broker.status(lease.operationId)).toMatchObject({ state: 'submitted', submitted: true, inFlight: 1, settled: false })

      http.resolve('receipt-ok')
      expect(await writePromise).toEqual({ ok: true, value: 'receipt-ok', dispatched: true })
      expect(f.onWriteSettled).toHaveBeenCalledWith('default')
      expect(f.broker.status(lease.operationId)).toMatchObject({ state: 'submitted', submitted: true, inFlight: 0, settled: false })

      const rel = await f.broker.release(lease.leaseId, 1)
      expect(rel).toEqual({ released: true, settled: true })
      expect(f.broker.hasActiveWrites()).toBe(false)
      expect(f.broker.status(lease.operationId)).toMatchObject({ state: 'settled', submitted: true, settled: true })

      // Lane is now genuinely free for the next operation.
      const next = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(next.status).toBe('granted')
    } finally {
      f.dispose()
    }
  })

  it('prevents dispatch when cancelled after grant and before runBoundWrite', async () => {
    const f = makeFixture()
    try {
      const lease = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease.status !== 'granted') throw new Error('expected granted')

      const cancelled = f.broker.cancel(lease.operationId)
      expect(cancelled).toEqual({ cancelled: true, submitted: false })
      expect(f.broker.hasActiveWrites()).toBe(false)

      const dispatch = vi.fn(async () => 'never')
      const res = await f.broker.runBoundWrite(lease.leaseId, 1, dispatch)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.dispatched).toBe(false)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      f.dispose()
    }
  })

  it('keeps the write lane held until in-flight HTTP settles even after cancel or worker crash', async () => {
    const f = makeFixture()
    try {
      const lease = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease.status !== 'granted') throw new Error('expected granted')

      const http = deferred<string>()
      let observedSignal: AbortSignal | undefined
      const writePromise = f.broker.runBoundWrite(lease.leaseId, 1, (signal) => {
        observedSignal = signal
        return http.promise
      })

      // Simulate worker crash mid-HTTP!
      f.broker.onWorkerGenerationExit(1)
      expect(observedSignal?.aborted).toBe(true)
      expect(f.broker.hasActiveWrites()).toBe(true)
      expect(f.broker.status(lease.operationId)).toMatchObject({ submitted: true, inFlight: 1, aborted: true, settled: false })

      // A newly restarted generation (gen 2) MUST STILL see `busy` while gen 1's HTTP is in flight!
      const gen2Attempt = await f.broker.acquire(2, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(gen2Attempt.status).toBe('busy')

      // Late writes from stale generation are rejected before dispatch.
      const stale = await f.broker.runBoundWrite(lease.leaseId, 2, async () => 'bad')
      expect(stale).toMatchObject({ ok: false, code: 'stale-worker', dispatched: false })

      // Once the real HTTP promise settles, the lane releases cleanly and ledger keeps submitted=true.
      http.reject(new Error('network reset'))
      const res = await writePromise
      expect(res).toMatchObject({ ok: false, code: 'request-failed', dispatched: true })
      expect(f.broker.hasActiveWrites()).toBe(false)
      expect(f.broker.status(lease.operationId)).toMatchObject({ state: 'settled', submitted: true, settled: true })

      const afterSettle = await f.broker.acquire(2, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(afterSettle.status).toBe('granted')
    } finally {
      f.dispose()
    }
  })

  it('notifies onLeaseAborted when DouyuTaskManager aborts the lane (e.g. account switch)', async () => {
    const f = makeFixture()
    try {
      const lease = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease.status !== 'granted') throw new Error('expected granted')

      // Switching away from the active account causes DouyuTaskManager to abort the lane signal.
      f.tasks.setActiveAccount('00000000-0000-4000-8000-000000000002')
      expect(f.onLeaseAborted).toHaveBeenCalledWith({
        operationId: lease.operationId,
        leaseId: lease.leaseId,
        workerGeneration: 1,
      })
      expect(f.broker.hasActiveWrites()).toBe(false)
    } finally {
      f.dispose()
    }
  })

  it('binds synchronous WebSocket writes atomically via dispatchBoundSync and holds the lane until finish()', async () => {
    const f = makeFixture()
    try {
      const lease = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease.status !== 'granted') throw new Error('expected granted')

      let written = 0
      const dispatched = f.broker.dispatchBoundSync(lease.leaseId, 1, () => {
        written += 1
      })
      expect(dispatched.ok).toBe(true)
      if (!dispatched.ok) throw new Error('expected ok')
      expect(written).toBe(1)
      expect(f.broker.status(lease.operationId)).toMatchObject({
        state: 'submitted',
        submitted: true,
        inFlight: 1,
        settled: false,
      })

      // Cancelling AFTER dispatch records submitted=true and keeps the lane occupied until finish()!
      const cancelled = f.broker.cancel(lease.operationId)
      expect(cancelled).toEqual({ cancelled: true, submitted: true })
      expect(f.broker.hasActiveWrites()).toBe(true)
      const contender = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(contender.status).toBe('busy')

      // Idempotent finish() frees inFlight, emits onWriteSettled once, and settles the aborted lane.
      dispatched.finish()
      dispatched.finish()
      expect(f.onWriteSettled).toHaveBeenCalledTimes(1)
      expect(f.broker.hasActiveWrites()).toBe(false)
      expect(f.broker.status(lease.operationId)).toMatchObject({
        state: 'settled',
        submitted: true,
        inFlight: 0,
        settled: true,
      })

      const next = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      expect(next.status).toBe('granted')
    } finally {
      f.dispose()
    }
  })

  it('blocks dispatchBoundSync before writing when account readiness drops, room switches, or screen locks', async () => {
    const f = makeFixture()
    try {
      // 1. Account readiness drops right before sync write.
      const lease1 = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease1.status !== 'granted') throw new Error('expected granted')
      f.setAccountReady(false)
      const write1 = vi.fn()
      expect(f.broker.dispatchBoundSync(lease1.leaseId, 1, write1)).toMatchObject({
        ok: false,
        code: 'account-changed',
        dispatched: false,
      })
      expect(write1).not.toHaveBeenCalled()
      await f.broker.release(lease1.leaseId, 1)

      // 2. Room switch aborts the lane before sync write.
      f.setAccountReady(true)
      const lease2 = await f.broker.acquire(1, { accountId: 'default', originRoom: '6657', rooms: ['6657'] })
      if (lease2.status !== 'granted') throw new Error('expected granted')
      f.tasks.setRoom('9999')
      const write2 = vi.fn()
      expect(f.broker.dispatchBoundSync(lease2.leaseId, 1, write2)).toMatchObject({
        ok: false,
        dispatched: false,
      })
      expect(write2).not.toHaveBeenCalled()

      // 3. Screen lock aborts the lane before sync write.
      const lease3 = await f.broker.acquire(1, { accountId: 'default', originRoom: '9999', rooms: ['9999'] })
      if (lease3.status !== 'granted') throw new Error('expected granted')
      f.tasks.setRuntime({ foreground: true, locked: true, suspended: false })
      const write3 = vi.fn()
      expect(f.broker.dispatchBoundSync(lease3.leaseId, 1, write3)).toMatchObject({
        ok: false,
        dispatched: false,
      })
      expect(write3).not.toHaveBeenCalled()
    } finally {
      f.dispose()
    }
  })
})
