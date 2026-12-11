import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OnlineUpdateItemState, OnlineUpdateState } from './onlineUpdateContracts'
import {
  OnlineUpdateScheduler,
  PERIODIC_UPDATE_CHECK_INTERVAL_MS,
  RESUME_UPDATE_CHECK_DELAY_MS,
} from './onlineUpdateScheduler'

function makeState(overrides: Partial<OnlineUpdateState> = {}, appOverrides: Partial<OnlineUpdateItemState> = {}): OnlineUpdateState {
  return {
    phase: 'idle',
    source: 'gitcode',
    availableSources: ['gitcode', 'github'],
    currentAppVersion: '0.8.0',
    checkedAt: Date.now(),
    message: '已检查 GitCode',
    ...overrides,
    application: {
      phase: 'current',
      mode: 'full',
      fallbackReason: null,
      version: '0.8.0',
      notes: null,
      downloadedBytes: 0,
      totalBytes: null,
      message: '当前完整应用已是最新可用版本',
      ...appOverrides,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('OnlineUpdateScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T10:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('defaults to 30 minutes and prompts immediately when a new version appears on a later periodic tick', async () => {
    expect(PERIODIC_UPDATE_CHECK_INTERVAL_MS).toBe(30 * 60_000)

    let current = makeState()
    const check = vi.fn(async () => current)
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => current,
      check,
      notify,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(check).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()

    // A new release is published while the app stays open.
    current = makeState({}, {
      phase: 'available',
      version: '0.9.0',
      notes: '## 更新内容\n\n- 新增 30 分钟定时检查更新',
    })

    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS - 1)
    expect(check).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(check).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      application: expect.objectContaining({ version: '0.9.0' }),
    }))

    // Same version on the next 30-minute tick does not re-prompt within the same session.
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledTimes(1)

    // A subsequent newer version immediately prompts on the next 30-minute tick.
    current = makeState({}, {
      phase: 'available',
      version: '0.9.1',
      notes: '## 更新内容\n\n- 紧急修复热更新问题',
    })
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(4)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      application: expect.objectContaining({ version: '0.9.1' }),
    }))

    scheduler.dispose()
  })

  it('retries prompting on the next tick when the window was not ready to receive the notification', async () => {
    const available = makeState({}, { phase: 'available', version: '0.9.0', notes: 'notes' })
    const check = vi.fn(async () => available)
    let deliverable = false
    const notify = vi.fn(() => deliverable)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => available,
      check,
      notify,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(notify).toHaveBeenCalledTimes(1)

    deliverable = true
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(notify).toHaveBeenCalledTimes(2)

    // Once delivered, subsequent checks for the same version are deduplicated.
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(notify).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('skips background checks during active downloads, manual checks, or blocked exit transitions and keeps the schedule alive', async () => {
    let localState = makeState({}, { phase: 'downloading', version: '0.9.0' })
    let canCheck = true
    const check = vi.fn(async () => localState)
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => localState,
      check,
      canCheck: () => canCheck,
      notify,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(check).not.toHaveBeenCalled()

    localState = makeState({ phase: 'checking' })
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).not.toHaveBeenCalled()

    localState = makeState({}, { phase: 'available', version: '0.9.0' })
    canCheck = false
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).not.toHaveBeenCalled()

    canCheck = true
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)

    scheduler.dispose()
  })

  it('re-arms after errors and does not notify on error states', async () => {
    const onError = vi.fn()
    let mode: 'throw' | 'error-state' | 'available' = 'throw'
    const check = vi.fn(async () => {
      if (mode === 'throw') throw new Error('network down')
      if (mode === 'error-state') return makeState({ phase: 'error', message: '检查失败' }, { phase: 'available', version: '0.9.0' })
      return makeState({}, { phase: 'available', version: '0.9.0' })
    })
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => makeState(),
      check,
      notify,
      onError,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(notify).not.toHaveBeenCalled()

    mode = 'error-state'
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()

    mode = 'available'
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledTimes(1)

    scheduler.dispose()
  })

  it('re-aligns checks after system sleep/resume using wall-clock elapsed time', async () => {
    let current = makeState()
    const check = vi.fn(async () => current)
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => current,
      check,
      notify,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(check).toHaveBeenCalledTimes(1)

    // Simulate OS sleeping for 45 minutes without advancing JS timers during sleep.
    vi.setSystemTime(Date.now() + 45 * 60_000)
    current = makeState({}, { phase: 'available', version: '0.9.0' })
    scheduler.onResume()

    await vi.advanceTimersByTimeAsync(RESUME_UPDATE_CHECK_DELAY_MS - 1)
    expect(check).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(check).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledTimes(1)

    // Short sleep of 10 minutes should check after the remaining 20 minutes.
    vi.setSystemTime(Date.now() + 10 * 60_000)
    scheduler.onResume()
    await vi.advanceTimersByTimeAsync(20 * 60_000 - 1)
    expect(check).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(check).toHaveBeenCalledTimes(3)

    // Repeated resumes after a clock rollback must not postpone an already-armed timer.
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    vi.setSystemTime(Date.now() - 60 * 60_000)
    scheduler.onResume()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    scheduler.onResume()
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1)
    expect(check).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(check).toHaveBeenCalledTimes(4)

    scheduler.dispose()
  })

  it('does not treat a skipped tick as a completed check when system resumes later', async () => {
    let localState = makeState({}, { phase: 'downloading', version: '0.9.0' })
    const check = vi.fn(async () => makeState({}, { phase: 'available', version: '0.9.0' }))
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => localState,
      check,
      notify,
    })

    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(check).not.toHaveBeenCalled()

    // Download finishes and system resumes after 35 minutes: should check after resume settle delay.
    localState = makeState({}, { phase: 'available', version: '0.9.0' })
    vi.setSystemTime(Date.now() + 35 * 60_000)
    scheduler.onResume()
    await vi.advanceTimersByTimeAsync(RESUME_UPDATE_CHECK_DELAY_MS)
    expect(check).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)

    scheduler.dispose()
  })

  it('supports forced explicit checks without disrupting the periodic schedule and stops cleanly on dispose', async () => {
    const first = deferred<OnlineUpdateState>()
    const available = makeState({}, { phase: 'available', version: '0.9.0' })
    let calls = 0
    const check = vi.fn(async () => {
      calls += 1
      if (calls === 1) return first.promise
      return available
    })
    const notify = vi.fn(() => true)
    const scheduler = new OnlineUpdateScheduler({
      getState: () => available,
      check,
      notify,
    })

    scheduler.start()
    const forced = scheduler.checkNow({ forcePrompt: true })
    first.resolve(available)
    await forced
    // Startup check notified once, and forced check re-notified even for the same version.
    expect(check).toHaveBeenCalledTimes(2)
    expect(notify).toHaveBeenCalledTimes(2)

    // Periodic schedule remains active after concurrent forced check.
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledTimes(2)

    // Dispose during an in-flight check suppresses late notifications and stops further ticks.
    const late = deferred<OnlineUpdateState>()
    check.mockImplementationOnce(() => late.promise)
    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS)
    expect(check).toHaveBeenCalledTimes(4)
    scheduler.dispose()
    late.resolve(makeState({}, { phase: 'available', version: '1.0.0' }))
    await Promise.resolve()
    await Promise.resolve()
    expect(notify).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(PERIODIC_UPDATE_CHECK_INTERVAL_MS * 2)
    expect(check).toHaveBeenCalledTimes(4)
  })
})
