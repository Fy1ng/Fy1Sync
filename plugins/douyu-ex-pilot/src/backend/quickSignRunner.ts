/**
 * One-click Douyu check-in & reward runner for DouyuEx.
 * Orchestrates multiple check-in and claim actions sequentially over Main's
 * single account write lane, streaming per-item progress and supporting
 * immediate cancellation or account-change invalidation.
 */

import { randomUUID } from 'node:crypto'
import type { DouyuAccountOperationContext, DouyuTaskPolicy, PluginDouyuTaskPort } from './coreShim'
import { validDouyuRoom } from './coreShim'
import type { DouyuAutomationOutcome, DouyuAutomationRequest } from './automationTypes'
import {
  QUICK_SIGN_KINDS,
  QUICK_SIGN_LABEL,
  ROOM_SCOPED_QUICK_SIGN_KINDS,
  isQuickSignKind,
  type QuickSignItemState,
  type QuickSignItemStatus,
  type QuickSignKind,
  type QuickSignSnapshot,
} from '../shared/quickSignTypes'

export {
  QUICK_SIGN_KINDS,
  QUICK_SIGN_LABEL,
  ROOM_SCOPED_QUICK_SIGN_KINDS,
  isQuickSignKind,
  type QuickSignItemState,
  type QuickSignItemStatus,
  type QuickSignKind,
  type QuickSignSnapshot,
}

export interface StartQuickSignInput {
  accountId: string
  liveOnly?: boolean
  room: string | null
  kinds: QuickSignKind[]
  policy?: DouyuTaskPolicy
}

const MAX_STEPS_PER_KIND = 500
const BUSY_RETRY_DELAY_MS = 1_500
const MAX_BUSY_RETRIES = 3
/**
 * Continuous-poll reward actions (`watch-points`, `level-reward`) normally return `scheduled`
 * indefinitely when no claimable rewards remain. In one-click mode we drain currently claimable
 * rewards and finish immediately once nothing claimable is left (`current === null`), leaving
 * long-running monitoring to scheduled batch tasks.
 */
const DRAIN_ONCE_KINDS: ReadonlySet<QuickSignKind> = new Set(['watch-points', 'level-reward'])
const IDLE_POLL_THRESHOLD_MS = 30_000

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function buildQuickSignRequest(
  taskId: string,
  accountId: string,
  kind: QuickSignKind,
  room: string | null,
  options: { arena?: 'actqzs' | 'cardArena'; badgeRooms?: readonly string[] } = {},
): DouyuAutomationRequest | null {
  switch (kind) {
    case 'yuba-sign-all':
      return {
        taskId,
        accountId,
        kind,
        target: { type: 'batch', source: 'followed-yuba' },
        options: { yubaMode: 'fast' },
      }
    case 'client-sign':
    case 'points-sign':
    case 'watch-points':
      return {
        taskId,
        accountId,
        kind,
        target: { type: 'account' },
        options: {},
      }
    case 'arena-sign':
      return {
        taskId,
        accountId,
        kind,
        target: { type: 'batch', source: 'followed-rooms' },
        options: { arena: options.arena ?? 'actqzs' },
      }
    case 'fans-home-sign': {
      const badgeRooms = options.badgeRooms
      if (badgeRooms && badgeRooms.length >= 1 && badgeRooms.length <= 100) {
        return {
          taskId,
          accountId,
          kind,
          target: { type: 'batch', source: 'selected-rooms', rooms: [...badgeRooms] },
          options: {},
        }
      }
      return {
        taskId,
        accountId,
        kind,
        target: { type: 'batch', source: 'followed-rooms' },
        options: {},
      }
    }
    case 'level-reward':
    case 'anchor-star-sign':
      if (!room || !validDouyuRoom(room)) return null
      return {
        taskId,
        accountId,
        kind,
        target: { type: 'room', room },
        options: {},
      }
  }
}

const isEligibilityWaiting = (outcome: DouyuAutomationOutcome): boolean =>
  outcome.status === 'waiting-user'
  && (outcome.progress?.completed ?? 0) === 0
  && outcome.message.includes('官方参与条件未满足或当前活动未开放')

export class QuickSignRunner {
  private readonly listeners = new Set<(snapshot: QuickSignSnapshot) => void>()
  private readonly now: () => number
  private readonly newId: () => string
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<boolean>

  private state: QuickSignSnapshot = {
    runId: null,
    accountId: null,
    room: null,
    liveOnly: true,
    running: false,
    startedAt: null,
    finishedAt: null,
    items: [],
  }
  private activeRun: {
    runId: string
    accountId: string
    controller: AbortController
    taskIds: string[]
  } | null = null
  private disposed = false

  constructor(private readonly deps: {
    queue: PluginDouyuTaskPort
    run: (request: DouyuAutomationRequest, signal: AbortSignal) => Promise<DouyuAutomationOutcome>
    forget?: (taskId: string) => void
    readFanBadgeRooms?: (accountId: string, signal: AbortSignal) => Promise<string[]>
    now?: () => number
    id?: () => string
    sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>
  }) {
    this.now = deps.now ?? Date.now
    this.newId = deps.id ?? (() => randomUUID().replace(/-/g, '').slice(0, 16))
    this.sleep = deps.sleep ?? sleepAbortable
  }

  snapshot(): QuickSignSnapshot {
    return structuredClone(this.state)
  }

  subscribe(listener: (snapshot: QuickSignSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot())
    return () => { this.listeners.delete(listener) }
  }

  start(input: StartQuickSignInput): QuickSignSnapshot {
    if (this.disposed) throw new Error('一键签到服务已关闭')
    if (this.activeRun) throw new Error('一键签到正在进行中，请等待完成或先停止')
    const uniqueKinds = [...new Set(input.kinds)].filter(isQuickSignKind)
    if (uniqueKinds.length === 0) throw new Error('请至少选择一项签到内容')

    const runId = `qs_${this.newId()}`
    const room = input.room && validDouyuRoom(input.room) ? input.room : null
    const controller = new AbortController()
    const items: QuickSignItemStatus[] = uniqueKinds.map(kind => ({
      kind,
      label: QUICK_SIGN_LABEL[kind],
      status: 'pending',
      message: null,
    }))

    this.activeRun = {
      runId,
      accountId: input.accountId,
      controller,
      taskIds: [],
    }
    this.state = {
      runId,
      accountId: input.accountId,
      room,
      liveOnly: Boolean(input.liveOnly),
      running: true,
      startedAt: this.now(),
      finishedAt: null,
      items,
    }
    this.publish()
    // Allow one-click check-in to keep running when the user switches to another desktop window,
    // while still halting automatically on screen lock, system suspend, or account change.
    void this.executeRun(runId, input.accountId, room, input.policy ?? 'background-unlocked', controller)
    return this.snapshot()
  }

  cancel(reason = '已手动停止'): QuickSignSnapshot {
    if (!this.activeRun) return this.snapshot()
    this.activeRun.controller.abort()
    for (const item of this.state.items) {
      if (item.status === 'pending' || item.status === 'running') {
        item.status = 'cancelled'
        item.message = reason
      }
    }
    this.state.running = false
    this.state.finishedAt = this.now()
    const oldTaskIds = [...this.activeRun.taskIds]
    this.activeRun = null
    for (const id of oldTaskIds) this.deps.forget?.(id)
    this.publish()
    return this.snapshot()
  }

  invalidateAccount(accountId: string): void {
    if (this.activeRun && this.activeRun.accountId === accountId) {
      this.cancel('账号状态已变化，已停止一键签到')
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.activeRun) {
      this.cancel('插件已卸载，一键签到已停止')
    }
    this.listeners.clear()
  }

  private async executeRun(
    runId: string,
    accountId: string,
    room: string | null,
    policy: DouyuTaskPolicy,
    controller: AbortController,
  ): Promise<void> {
    const isCurrent = () => !this.disposed && this.activeRun?.runId === runId && !controller.signal.aborted

    let badgeRoomsLoaded = false
    let badgeRooms: string[] | null = null
    let haltedByUnavailable = false

    try {
      for (const item of this.state.items) {
        if (!isCurrent() || haltedByUnavailable) break

        let itemBadgeRooms: string[] | undefined
        if (item.kind === 'fans-home-sign' && this.deps.readFanBadgeRooms) {
          if (!badgeRoomsLoaded) {
            badgeRoomsLoaded = true
            try {
              const raw = await this.deps.readFanBadgeRooms(accountId, controller.signal)
              if (!isCurrent()) break
              badgeRooms = [...new Set(raw.filter(validDouyuRoom))]
            } catch {
              if (!isCurrent()) break
              badgeRooms = null
            }
          }
          if (badgeRooms !== null) {
            if (badgeRooms.length === 0) {
              item.status = 'skipped'
              item.message = '当前账号暂无粉丝牌，已跳过'
              this.publish()
              continue
            }
            itemBadgeRooms = badgeRooms
          }
        }

        const baseTaskId = `${runId}_${item.kind}`
        const arenaVariants: ReadonlyArray<'actqzs' | 'cardArena'> = item.kind === 'arena-sign' ? ['actqzs', 'cardArena'] : ['actqzs']

        let completedArenaFallback = false
        for (let variantIdx = 0; variantIdx < arenaVariants.length; variantIdx++) {
          if (!isCurrent()) break
          const arenaVariant = arenaVariants[variantIdx]!
          const taskId = variantIdx === 0 ? baseTaskId : `${baseTaskId}_${arenaVariant}`
          this.activeRun?.taskIds.push(taskId)
          const request = buildQuickSignRequest(taskId, accountId, item.kind, room, {
            arena: arenaVariant,
            badgeRooms: itemBadgeRooms,
          })
          if (!request) {
            item.status = 'skipped'
            item.message = '当前未在斗鱼直播间，已跳过'
            this.publish()
            completedArenaFallback = true
            break
          }

          item.status = 'running'
          item.message = variantIdx === 0 ? '执行中…' : '正在检查月度卡牌活动…'
          this.publish()

          let busyRetries = 0
          let stepCount = 0
          let retryNextArena = false
          while (isCurrent() && stepCount < MAX_STEPS_PER_KIND) {
            stepCount += 1
            const opContext: DouyuAccountOperationContext = {
              accountId,
              originRoom: room,
              rooms: room ? [room] : [],
              scope: 'account',
              policy,
            }
            const opOutcome = await this.deps.queue.runAccountOperation(
              opContext,
              signal => this.deps.run(request, signal),
              controller.signal,
            )
            if (!isCurrent()) break

            if (opOutcome.status === 'busy') {
              busyRetries += 1
              if (busyRetries > MAX_BUSY_RETRIES) {
                item.status = 'waiting-user'
                item.message = '当前账号有其他写入操作正在进行，请稍后重试'
                break
              }
              item.message = '等待其他写入操作完成…'
              this.publish()
              const ok = await this.sleep(BUSY_RETRY_DELAY_MS, controller.signal)
              if (!ok) break
              continue
            }
            busyRetries = 0

            if (opOutcome.status === 'unavailable') {
              item.status = 'waiting-user'
              item.message = '账号未登录或系统处于锁屏/休眠状态，已停止本轮签到'
              haltedByUnavailable = true
              break
            }
            if (opOutcome.status === 'cancelled') {
              item.status = 'cancelled'
              item.message = opOutcome.started ? '已取消，已提交请求请核对结果' : '已取消'
              break
            }
            if (opOutcome.status === 'failed') {
              item.status = 'failed'
              item.message = '执行失败，请稍后重试'
              break
            }

            const prevCompleted = item.completed ?? 0
            const outcome = opOutcome.value
            if (outcome.progress) {
              item.completed = outcome.progress.completed
              item.total = outcome.progress.total
            }
            if (outcome.status === 'scheduled') {
              const waitMs = outcome.nextRunAt ? Math.max(0, outcome.nextRunAt - this.now()) : 1_000
              const nextCompleted = outcome.progress?.completed ?? prevCompleted
              const drainDone = DRAIN_ONCE_KINDS.has(item.kind) && (
                outcome.progress?.current === null
                || (waitMs >= IDLE_POLL_THRESHOLD_MS && nextCompleted <= prevCompleted)
              )
              if (drainDone) {
                if (nextCompleted > 0) {
                  item.status = 'succeeded'
                  item.message = `已领取 ${nextCompleted} 项可领奖励`
                } else {
                  item.status = 'skipped'
                  item.message = outcome.message.replace(/，稍后(?:重新)?检查$/, '') || '当前暂无可领取奖励'
                }
                break
              }
              item.message = outcome.message
              this.publish()
              const ok = await this.sleep(waitMs, controller.signal)
              if (!ok) break
              continue
            }
            if (outcome.status === 'succeeded') {
              if (outcome.progress?.total === 0) {
                item.status = 'skipped'
                item.message = outcome.message || '当前无可签到的目标'
              } else {
                item.status = 'succeeded'
                item.message = outcome.message
              }
              break
            }
            if (outcome.status === 'waiting-user') {
              if (item.kind === 'arena-sign' && isEligibilityWaiting(outcome)) {
                if (variantIdx + 1 < arenaVariants.length) {
                  retryNextArena = true
                  break
                }
                item.status = 'skipped'
                item.message = '当前暂无进行中的右侧月度活动'
                break
              }
              if ((item.kind === 'points-sign' || item.kind === 'watch-points') && isEligibilityWaiting(outcome)) {
                item.status = 'skipped'
                item.message = '当前积分活动已结束或暂未开放'
                break
              }
              if (outcome.message.includes('官方已下线')) {
                item.status = 'skipped'
                item.message = outcome.message
                break
              }
              item.status = 'waiting-user'
              item.message = outcome.message
              break
            }
            item.status = 'failed'
            item.message = outcome.message
            break
          }

          this.deps.forget?.(taskId)
          if (retryNextArena) continue
          completedArenaFallback = true
          break
        }

        if (isCurrent() && completedArenaFallback && item.status === 'running') {
          item.status = 'waiting-user'
          item.message = '达到单次步数上限，请到批量任务中继续'
        }
        if (haltedByUnavailable && isCurrent()) {
          for (const remaining of this.state.items) {
            if (remaining.status === 'pending') {
              remaining.status = 'cancelled'
              remaining.message = '因账号不可用或锁屏/休眠，已停止后续签到'
            }
          }
          this.publish()
          break
        }
        this.publish()
      }
    } catch {
      if (isCurrent()) {
        for (const item of this.state.items) {
          if (item.status === 'running') {
            item.status = 'failed'
            item.message = '执行中断，请稍后重试'
          }
        }
      }
    } finally {
      if (this.activeRun?.runId === runId) {
        const taskIds = [...this.activeRun.taskIds]
        this.activeRun = null
        for (const id of taskIds) this.deps.forget?.(id)
        this.state.running = false
        this.state.finishedAt = this.now()
        this.publish()
      }
    }
  }

  private publish(): void {
    const snap = this.snapshot()
    for (const listener of [...this.listeners]) {
      try { listener(snap) } catch { /* isolate subscriber errors */ }
    }
  }
}
