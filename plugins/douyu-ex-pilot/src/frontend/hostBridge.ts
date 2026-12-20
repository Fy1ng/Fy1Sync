/**
 * Typed frontend bridge connecting DouyuEx pilot React components to the Fy1Sync
 * plugin host context (shared native UI kit, hooks, RPC invoke, and event subscriptions).
 */

import type { ComponentType, FormEvent, ReactNode, RefObject } from 'react'
import type { PluginCallResult, PluginFrontendContext } from '../../../../packages/plugin-sdk'
import type { DouyuAccountsSnapshot, DouyuRoomResult, DouyuTasksSnapshot } from '../backend/coreShim'

export interface DouyuBadgeAgeItem {
  room: string
  badgeName: string
  acquiredAt: number | null
  heldDays: number | null
}

export interface DouyuBadgeAges {
  accountId: string
  checkedAt: number
  coverage: string
  badges: DouyuBadgeAgeItem[]
}

export interface DouyuData {
  all: DouyuAccountsSnapshot['accounts']
  accounts: DouyuAccountsSnapshot | null
  active: DouyuAccountsSnapshot['accounts'][number] | null
  tasks: DouyuTasksSnapshot | null
  loading: boolean
  accountsBusy: boolean
  accountsReadError: string
  accountsReadDetail?: unknown
  reloadAccounts: () => Promise<void>
}

export interface Lane {
  pending: string
  notice: string
  error: string
  errorDetail?: unknown
}

export interface HostUiKit {
  Icon: ComponentType<{ name: string }>
  Segmented: <T extends string | number>(props: {
    value: T
    options: ReadonlyArray<{ value: T; label: string }>
    onChange: (value: T) => void
    label: string
    disabled?: boolean
  }) => ReactNode
  Switch: ComponentType<{
    checked: boolean
    onChange: (checked: boolean) => void
    label?: string
    ariaLabel?: string
    disabled?: boolean
  }>
  ErrorText: ComponentType<{ error?: unknown; message?: string }>
  ErrorDetailsButton: ComponentType<{ error?: unknown }>
  useErrorState: (initial?: string) => [string, (value: unknown) => void, unknown]
  InlineConfirmButtons: ComponentType<{
    label: string
    disabled?: boolean
    cancelDisabled?: boolean
    onConfirm: () => void
    onCancel: () => void
  }>
  ReadError: ComponentType<{ error: string; detail?: unknown; onRetry: () => void }>
  LaneLine: ComponentType<{ lane: Lane; onDismiss?: () => void }>
  TaskFormButtons: ComponentType<{ disabled: boolean; onCancel: () => void }>
  startsOnSubmit: (event: FormEvent<HTMLFormElement>) => boolean
  useSlidingIndicator: (
    ref: RefObject<HTMLElement | null>,
    activeKey: string | null,
    deps?: readonly unknown[],
  ) => { box: { left: number; width: number } | null; animate: boolean }
  useRemembered: <T>(key: string | null, fallback: T) => [T, (next: T) => void]
  remember: (key: string, value: unknown) => void
  useDouyu: () => DouyuData
  accountName: (account: DouyuAccountsSnapshot['accounts'][number]) => string
  useTaskActions: <Snapshot extends { tasks: Array<{ id: string }> }>(options: {
    snapshot: Snapshot | null
    valid: (value: unknown) => value is Snapshot
    apply: (value: Snapshot | null) => void
    revision: RefObject<number>
    mounted: RefObject<boolean>
    invalidMessage: string
  }) => {
    lane: Lane
    busy: boolean
    rows: Array<{ task: Snapshot['tasks'][number]; removed: boolean }>
    rowLane: (id: string) => Lane
    dismiss: (id: string) => void
    act: (pending: string, work: () => Promise<PluginCallResult<Snapshot>>, done: string, rowId?: string) => Promise<boolean>
    add: (work: () => Promise<PluginCallResult<Snapshot>>, start?: (task: Snapshot['tasks'][number]) => Promise<PluginCallResult<Snapshot>>) => Promise<boolean>
    remove: (task: Snapshot['tasks'][number], work: () => Promise<PluginCallResult<Snapshot>>) => Promise<boolean>
  }
  displayError: (error: unknown, fallback?: string) => { message: string; detail?: unknown }
  errorDetails: (error: unknown) => unknown
  resolveDouyuRoom: (input: string) => Promise<PluginCallResult<DouyuRoomResult>>
  motion: {
    applyScrollOffsets: (pairs: unknown) => void
    canAnimateElement: (el: Element | null | undefined) => boolean
    cancelSlotGhost: (host: Element | null | undefined, slot: string) => void
    cloneVisualSubtree: (el: HTMLElement) => { clone: HTMLElement; scrollPairs: unknown }
    EASE_EXIT: string
    EASE_OUT: string
    scheduleSlotGhost: (host: Element, slot: string, factory: () => unknown) => void
  }
}

let activeCtx: PluginFrontendContext | null = null

export function setActivePluginContext(ctx: PluginFrontendContext | null): void {
  activeCtx = ctx
}

export function requirePluginContext(): PluginFrontendContext {
  if (!activeCtx) throw new Error('DouyuEx 插件上下文尚未初始化')
  return activeCtx
}

export function hostUi(): HostUiKit {
  return requirePluginContext().ui as unknown as HostUiKit
}

export function pluginInvoke<T = unknown>(method: string, args?: unknown): Promise<PluginCallResult<T>> {
  return requirePluginContext().invoke<T>(method, args)
}

export function pluginSubscribe(topic: string, listener: (data: unknown) => void): () => void {
  return requirePluginContext().subscribe(topic, listener)
}
