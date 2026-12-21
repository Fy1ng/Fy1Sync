import { describe, expect, it, vi } from 'vitest'
import { QuickSignRunner } from './quickSignRunner'
import type { DouyuAutomationRequest } from './automationTypes'
import type { PluginDouyuTaskPort } from './coreShim'

function createFakeQueue(): PluginDouyuTaskPort {
  return {
    snapshot: () => ({
      activeAccountId: 'acc-1',
      currentRoom: '288016',
      retainedRooms: [],
      runtime: { foreground: true, locked: false, suspended: false },
      tasks: [],
    }),
    subscribe: () => () => {},
    runAccountOperation: async (_ctx, run, signal) => {
      if (signal.aborted) return { status: 'cancelled', started: false }
      const value = await run(signal)
      return { status: 'completed', value }
    },
  }
}

describe('QuickSignRunner', () => {
  it('runs selected kinds sequentially with background-unlocked policy and skips room-scoped kinds without a room', async () => {
    const requests: DouyuAutomationRequest[] = []
    const policies: Array<string | undefined> = []
    let stepCalls = 0
    const queue = createFakeQueue()
    const origRun = queue.runAccountOperation
    queue.runAccountOperation = async (ctx, run, signal) => {
      policies.push(ctx.policy)
      return origRun(ctx, run, signal)
    }
    const runner = new QuickSignRunner({
      queue,
      sleep: async () => true,
      run: async (req) => {
        requests.push(req)
        if (req.kind === 'yuba-sign-all' && stepCalls++ === 0) {
          return {
            status: 'scheduled',
            message: '已处理 1/2',
            nextRunAt: Date.now() + 100,
            progress: { completed: 1, total: 2, skipped: 0, current: '9999', evidence: 'receipt-received' },
          }
        }
        return {
          status: 'succeeded',
          message: `${req.kind} 完成`,
          progress: { completed: 2, total: 2, skipped: 0, current: null, evidence: 'official-state' },
        }
      },
    })

    runner.start({
      accountId: 'acc-1',
      room: null,
      kinds: ['yuba-sign-all', 'client-sign', 'level-reward'],
    })

    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    const snap = runner.snapshot()
    expect(snap.items.map(i => [i.kind, i.status])).toEqual([
      ['yuba-sign-all', 'succeeded'],
      ['client-sign', 'succeeded'],
      ['level-reward', 'skipped'],
    ])
    expect(requests[0]?.kind).toBe('yuba-sign-all')
    expect(requests[0]?.options).toEqual({ yubaMode: 'fast' })
    expect(policies.every(p => p === 'background-unlocked')).toBe(true)
  })

  it('cancels an active run cleanly and marks unfinished items cancelled', async () => {
    let releaseStep!: () => void
    const runner = new QuickSignRunner({
      queue: createFakeQueue(),
      sleep: async (_ms, signal) => !signal.aborted,
      run: async (_req, signal) => new Promise((resolve) => {
        releaseStep = () => resolve({ status: 'succeeded', message: 'ok' })
        signal.addEventListener('abort', () => resolve({ status: 'failed', message: 'aborted' }), { once: true })
      }),
    })

    runner.start({
      accountId: 'acc-1',
      liveOnly: false,
      room: '288016',
      kinds: ['client-sign', 'points-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().items[0]?.status).toBe('running'))
    const cancelled = runner.cancel('测试停止')
    expect(cancelled.running).toBe(false)
    expect(cancelled.items.every(i => i.status === 'cancelled')).toBe(true)
    releaseStep()
  })

  it('invalidates active run when active account changes', async () => {
    const runner = new QuickSignRunner({
      queue: createFakeQueue(),
      sleep: async () => new Promise(() => {}),
      run: async () => ({ status: 'scheduled', message: 'wait', nextRunAt: Date.now() + 5_000 }),
    })

    runner.start({
      accountId: 'acc-1',
      liveOnly: true,
      room: null,
      kinds: ['client-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().items[0]?.status).toBe('running'))
    runner.invalidateAccount('acc-1')
    expect(runner.snapshot().running).toBe(false)
    expect(runner.snapshot().items[0]?.status).toBe('cancelled')
  })

  it('finishes continuous-poll reward tasks once claimable items are drained instead of looping for hours', async () => {
    const calls: string[] = []
    const sleepCalls: number[] = []
    let levelStep = 0
    const now = 1_000_000
    const runner = new QuickSignRunner({
      queue: createFakeQueue(),
      now: () => now,
      sleep: async (ms) => {
        sleepCalls.push(ms)
        return true
      },
      run: async (req) => {
        calls.push(req.kind)
        if (req.kind === 'watch-points') {
          return {
            status: 'scheduled',
            message: '暂无官方确认可领取的观看积分，稍后检查',
            nextRunAt: now + 300_000,
            progress: { completed: 0, skipped: 0, total: null, current: null, evidence: 'none' },
          }
        }
        if (req.kind === 'level-reward') {
          levelStep += 1
          if (levelStep === 1) {
            return {
              status: 'scheduled',
              message: '已由官方状态确认领取等级任务奖励，等待下一项',
              nextRunAt: now + 5_000,
              progress: { completed: 1, skipped: 0, total: null, current: 'task-1', evidence: 'official-state' },
            }
          }
          return {
            status: 'scheduled',
            message: '暂无已完成且未领取的等级任务，稍后重新检查',
            nextRunAt: now + 60_000,
            progress: { completed: 1, skipped: 0, total: null, current: null, evidence: 'official-state' },
          }
        }
        return {
          status: 'succeeded',
          message: '星推签到完成',
          progress: { completed: 1, skipped: 0, total: 1, current: null, evidence: 'receipt-received' },
        }
      },
    })

    runner.start({
      accountId: 'acc-1',
      liveOnly: true,
      room: '288016',
      kinds: ['watch-points', 'level-reward', 'anchor-star-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    const snap = runner.snapshot()
    expect(snap.items.map(i => [i.kind, i.status])).toEqual([
      ['watch-points', 'skipped'],
      ['level-reward', 'succeeded'],
      ['anchor-star-sign', 'succeeded'],
    ])
    expect(snap.items[0]?.message).toBe('暂无官方确认可领取的观看积分')
    expect(snap.items[1]?.message).toBe('已领取 1 项可领奖励')
    expect(calls).toEqual(['watch-points', 'level-reward', 'level-reward', 'anchor-star-sign'])
    expect(sleepCalls).toEqual([5_000])
  })

  it('respects full nextRunAt wait duration without truncating to 15 seconds', async () => {
    const sleepCalls: number[] = []
    let step = 0
    const now = 2_000_000
    const runner = new QuickSignRunner({
      queue: createFakeQueue(),
      now: () => now,
      sleep: async (ms) => {
        sleepCalls.push(ms)
        return true
      },
      run: async () => {
        step += 1
        if (step === 1) {
          return {
            status: 'scheduled',
            message: '等待下一步',
            nextRunAt: now + 25_000,
            progress: { completed: 1, skipped: 0, total: 2, current: '288016', evidence: 'receipt-received' },
          }
        }
        return {
          status: 'succeeded',
          message: '完成',
          progress: { completed: 2, skipped: 0, total: 2, current: null, evidence: 'receipt-received' },
        }
      },
    })

    runner.start({
      accountId: 'acc-1',
      room: '288016',
      kinds: ['fans-home-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    expect(sleepCalls).toEqual([25_000])
  })

  it('falls back from actqzs to cardArena, skips when neither monthly arena is open, and scopes fan signs to badge rooms', async () => {
    const requests: DouyuAutomationRequest[] = []
    const readFanBadgeRooms = vi.fn(async () => ['1001', '1002'])
    const runner = new QuickSignRunner({
      queue: createFakeQueue(),
      sleep: async () => true,
      readFanBadgeRooms,
      run: async (req) => {
        requests.push(req)
        if (req.kind === 'arena-sign') {
          return { status: 'waiting-user', message: '官方参与条件未满足或当前活动未开放，本次已停止', progress: { completed: 0, total: 1, skipped: 0, current: null, evidence: 'none' } }
        }
        return { status: 'succeeded', message: '已完成', progress: { completed: 2, total: 2, skipped: 0, current: null, evidence: 'receipt-received' } }
      },
    })

    runner.start({
      accountId: 'acc-1',
      room: '288016',
      kinds: ['arena-sign', 'fans-home-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    const snap = runner.snapshot()
    expect(snap.items.map(i => [i.kind, i.status])).toEqual([
      ['arena-sign', 'skipped'],
      ['fans-home-sign', 'succeeded'],
    ])
    expect(snap.items[0]?.message).toBe('当前暂无进行中的右侧月度活动')
    expect(requests.filter(r => r.kind === 'arena-sign').map(r => r.options.arena)).toEqual(['actqzs', 'cardArena'])
    expect(readFanBadgeRooms).toHaveBeenCalledTimes(1)
    expect(requests.find(r => r.kind === 'fans-home-sign')?.target).toEqual({ type: 'batch', source: 'selected-rooms', rooms: ['1001', '1002'] })
  })

  it('halts the entire run and cancels remaining pending items when write lane becomes unavailable (e.g. lock/suspend)', async () => {
    let calls = 0
    const queue = createFakeQueue()
    queue.runAccountOperation = async (_ctx, run, signal) => {
      calls += 1
      if (calls === 1) return { status: 'unavailable' }
      return { status: 'completed', value: await run(signal) }
    }
    const runner = new QuickSignRunner({
      queue,
      sleep: async () => true,
      run: async () => ({ status: 'succeeded', message: '完成' }),
    })

    runner.start({
      accountId: 'acc-1',
      room: '288016',
      kinds: ['client-sign', 'points-sign', 'anchor-star-sign'],
    })

    await vi.waitFor(() => expect(runner.snapshot().running).toBe(false))
    const snap = runner.snapshot()
    expect(calls).toBe(1)
    expect(snap.items.map(i => [i.kind, i.status])).toEqual([
      ['client-sign', 'waiting-user'],
      ['points-sign', 'cancelled'],
      ['anchor-star-sign', 'cancelled'],
    ])
  })
})
