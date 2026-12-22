/**
 * External session store for active native gift operations & unacknowledged receipts.
 *
 * Lives outside React component mount state so that:
 * - RPC timeouts (>60s) never falsely clear `busy` while backend execution is still running;
 * - Reopening the panel or disconnecting the room mid-flight preserves live status & receipt;
 * - Studio's unified floating-panel guard can read `isBusy()` synchronously at any moment.
 */

import { useSyncExternalStore } from 'react'
import type {
  PluginGiftExecutionResult,
  PluginGiftOperationState,
} from '../../../packages/plugin-sdk'

export interface GiftSessionOperation {
  readonly clientToken: string
  readonly operationId: string
  readonly providerKey: string
  readonly platform: string
  readonly platformLabel: string
  readonly roomId: string
  readonly accountId: string | null
  readonly label: string
  readonly trackReceiptOnComplete: boolean
  readonly status: 'running' | 'completed' | 'waiting-user' | 'cancelled' | 'failed'
  readonly result: PluginGiftExecutionResult | null
  readonly error: string | null
  readonly errorDetail?: unknown
  readonly rpcTimedOut: boolean
  readonly updatedAt: number
}

export interface GiftSessionSnapshot {
  readonly activeOperation: GiftSessionOperation | null
  readonly unacknowledgedReceipt: boolean
}

const INITIAL_SNAPSHOT: GiftSessionSnapshot = {
  activeOperation: null,
  unacknowledgedReceipt: false,
}

let tokenSeq = 0

const MAX_SETTLED_IDS = 64

class GiftSessionStore {
  private snapshot: GiftSessionSnapshot = INITIAL_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly settledOps = new Map<string, number>()

  private recordSettled(operationId: string, updatedAt: number): void {
    if (!operationId || operationId.startsWith('pending:')) return
    const prev = this.settledOps.get(operationId)
    this.settledOps.set(operationId, Math.max(prev ?? 0, updatedAt))
    while (this.settledOps.size > MAX_SETTLED_IDS) {
      const oldest = this.settledOps.keys().next().value
      if (!oldest) break
      this.settledOps.delete(oldest)
    }
  }

  getSnapshot = (): GiftSessionSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  isBusy = (): boolean => this.snapshot.activeOperation?.status === 'running'

  hasUnacknowledgedReceipt = (): boolean => this.snapshot.unacknowledgedReceipt

  beginOperation(input: {
    operationId: string
    providerKey: string
    platform: string
    platformLabel: string
    roomId: string
    accountId: string | null
    label: string
    trackReceiptOnComplete: boolean
  }): string {
    const clientToken = `gift-op-${++tokenSeq}`
    this.set({
      activeOperation: {
        ...input,
        clientToken,
        status: 'running',
        result: null,
        error: null,
        rpcTimedOut: false,
        updatedAt: Date.now(),
      },
      unacknowledgedReceipt: false,
    })
    return clientToken
  }

  markRpcTimedOut(clientToken: string): void {
    const current = this.snapshot.activeOperation
    if (!current || current.clientToken !== clientToken || current.status !== 'running') return
    this.set({
      ...this.snapshot,
      activeOperation: {
        ...current,
        rpcTimedOut: true,
        updatedAt: Date.now(),
      },
    })
  }

  finishOperation(
    clientToken: string,
    outcome: {
      result?: PluginGiftExecutionResult
      error?: string
      errorDetail?: unknown
      forceReceipt?: boolean
    },
  ): void {
    const current = this.snapshot.activeOperation
    if (!current || current.clientToken !== clientToken) return
    // If backend push already settled this exact operation with a structured result, keep it.
    if (current.status !== 'running' && current.result && !outcome.result) return
    const nextStatus = outcome.result ? outcome.result.status : 'failed'
    const shouldRetainReceipt = Boolean(
      outcome.forceReceipt
      || current.trackReceiptOnComplete
      || nextStatus !== 'completed',
    )
    const resolvedOpId = outcome.result?.operationId || current.operationId
    const now = Date.now()
    this.recordSettled(resolvedOpId, now)
    this.set({
      activeOperation: {
        ...current,
        operationId: resolvedOpId,
        status: nextStatus,
        result: outcome.result ?? current.result,
        error: outcome.error ?? (outcome.result ? null : current.error),
        errorDetail: outcome.errorDetail,
        rpcTimedOut: false,
        updatedAt: Math.max(current.updatedAt, now),
      },
      unacknowledgedReceipt: shouldRetainReceipt,
    })
  }

  applyBackendState(
    provider: { providerKey: string; platform: string; platformLabel: string },
    state: PluginGiftOperationState | null,
  ): void {
    const current = this.snapshot.activeOperation
    if (!state) {
      // Backend restarted or cleared state while we were waiting past an RPC timeout:
      // never leave the UI stuck busy forever, record settled monotonically, and surface an uncertain-outcome receipt.
      if (current && current.providerKey === provider.providerKey && current.status === 'running' && current.rpcTimedOut) {
        const now = Date.now()
        this.recordSettled(current.operationId, now)
        this.set({
          activeOperation: {
            ...current,
            status: 'failed',
            error: '无法确认赠送结果。请在官方直播间与背包中核对，此处不会自动重送。',
            rpcTimedOut: false,
            updatedAt: Math.max(current.updatedAt, now),
          },
          unacknowledgedReceipt: true,
        })
      }
      return
    }

    const matchesCurrent = Boolean(
      current
      && current.providerKey === provider.providerKey
      && (current.operationId === state.operationId
        || (current.status === 'running' && current.operationId.startsWith('pending:'))),
    )

    if (state.status === 'running') {
      // Terminal state is strictly monotonic per operationId: a late `running` snapshot
      // from an earlier poll must never overwrite a settled receipt or resurrect a dismissed op.
      if (this.settledOps.has(state.operationId)) return
      // Never allow another provider's late `running` snapshot to hijack an active execution or unacknowledged receipt.
      if (current && current.providerKey !== provider.providerKey && (current.status === 'running' || this.snapshot.unacknowledgedReceipt)) {
        return
      }
      if (current && current.providerKey === provider.providerKey && current.status === 'running' && !matchesCurrent && state.updatedAt <= current.updatedAt) {
        return
      }
      if (current && current.operationId === state.operationId) {
        if (current.status !== 'running') return
        if (state.updatedAt < current.updatedAt) return
      }
      const nextOp: GiftSessionOperation = {
        clientToken: matchesCurrent && current ? current.clientToken : `gift-op-${++tokenSeq}`,
        operationId: state.operationId,
        providerKey: provider.providerKey,
        platform: provider.platform,
        platformLabel: provider.platformLabel,
        roomId: state.roomId,
        accountId: state.accountId ?? current?.accountId ?? null,
        label: state.label ?? current?.label ?? '正在赠送礼物',
        trackReceiptOnComplete: matchesCurrent && current ? current.trackReceiptOnComplete : true,
        status: 'running',
        result: null,
        error: null,
        rpcTimedOut: matchesCurrent && current ? current.rpcTimedOut : false,
        updatedAt: Math.max(matchesCurrent && current ? current.updatedAt : 0, state.updatedAt),
      }
      this.set({ activeOperation: nextOp, unacknowledgedReceipt: false })
      return
    }

    // Terminal backend event: record settled monotonically and apply only if it matches an operation we own.
    this.recordSettled(state.operationId, state.updatedAt)
    if (!matchesCurrent || !current) return
    if (current.status !== 'running' && state.updatedAt < current.updatedAt) return
    const nextResult = state.result ?? null
    const shouldRetainReceipt = Boolean(
      current.trackReceiptOnComplete
      || state.status !== 'completed',
    )
    this.set({
      activeOperation: {
        ...current,
        operationId: state.operationId,
        status: state.status,
        result: nextResult,
        error: nextResult ? null : current.error,
        rpcTimedOut: false,
        updatedAt: Math.max(current.updatedAt, state.updatedAt),
      },
      unacknowledgedReceipt: shouldRetainReceipt,
    })
  }

  dismissReceipt(): void {
    if (this.isBusy()) return
    if (!this.snapshot.activeOperation && !this.snapshot.unacknowledgedReceipt) return
    this.set(INITIAL_SNAPSHOT)
  }

  resetForTest(): void {
    this.settledOps.clear()
    this.set(INITIAL_SNAPSHOT)
  }

  private set(next: GiftSessionSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* Isolate subscriber errors. */ }
    }
  }
}

export const giftSessionStore = new GiftSessionStore()

export function useGiftSession(): GiftSessionSnapshot {
  return useSyncExternalStore(
    giftSessionStore.subscribe,
    giftSessionStore.getSnapshot,
    giftSessionStore.getSnapshot,
  )
}
