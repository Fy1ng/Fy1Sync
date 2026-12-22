/**
 * Typed frontend bridge connecting DouyuEx React components to the Fy1Sync
 * plugin host context (shared native UI kit, hooks, RPC invoke, and event subscriptions).
 */

import type { ComponentType, FormEvent, ReactNode, RefObject } from 'react'
import type { PluginCallResult, PluginFrontendContext } from '../../../../packages/plugin-sdk'
import type { DouyuAccountsSnapshot, DouyuRoomResult, DouyuTaskPolicy, DouyuTasksSnapshot } from '../backend/coreShim'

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

export type DouyuTaskKind = 'room-sign' | 'yuba-sign' | 'message-loop' | 'auto-fish' | 'gift-packet' | 'treasure-box'
export type LocalMessageTemplate = 'cheer' | 'thanks' | 'good-game'

export interface MessageSelection {
  mode: 'sequential' | 'random' | 'automatic'
  texts: string[]
  template: LocalMessageTemplate
}

export interface DouyuMessageSchedule {
  text: string
  colors: number[]
  intervalSeconds: number
  initialDelaySeconds: number
  maxRuns: number | null
  maxDurationSeconds?: number | null
  selection?: MessageSelection
}

export interface DouyuTaskView {
  id: string
  accountId: string
  room: string
  kind: DouyuTaskKind
  policy: DouyuTaskPolicy
  repeatMinutes: number | null
  createdAt: number
  status: 'paused' | 'queued' | 'running' | 'waiting-user' | 'succeeded' | 'failed' | 'stopped'
  reason: string | null
  lastRunAt: number | null
  nextRunAt: number | null
  lastResult: string | null
  errorDetail?: unknown
  message?: DouyuMessageSchedule
  completedRuns?: number
  deadlineAt?: number
  officialRoom?: string
}

export interface DouyuActivityOptions {
  version?: 1
  fishing?: { mode?: 'all' | 'contest' }
  treasure?: { crossRoom?: boolean; claimDelayMs?: number }
}

export interface DouyuTasksSnapshotTyped extends Omit<DouyuTasksSnapshot, 'tasks'> {
  tasks: DouyuTaskView[]
}

export interface DouyuData {
  all: DouyuAccountsSnapshot['accounts']
  accounts: DouyuAccountsSnapshot | null
  active: DouyuAccountsSnapshot['accounts'][number] | null
  tasks: DouyuTasksSnapshotTyped | null
  taskActions?: {
    lane: Lane
    busy: boolean
    rows: Array<{ task: DouyuTaskView; removed: boolean }>
    rowLane: (id: string) => Lane
    dismiss: (id: string) => void
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    act: (pending: string, work: () => Promise<any>, done: string, rowId?: string) => Promise<boolean>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    add: (work: () => Promise<any>, start?: (task: any) => Promise<any>) => Promise<boolean>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    remove: (task: any, work: () => Promise<any>) => Promise<boolean>
  }
  loading: boolean
  tasksLoading?: boolean
  accountsBusy: boolean
  accountsReadError: string
  accountsReadDetail?: unknown
  tasksReadError?: string
  tasksReadDetail?: unknown
  reloadAccounts: () => Promise<void>
  reloadTasks?: () => Promise<void>
  accountLane?: Lane
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accountAction?: (pending: string, work: () => Promise<any>, done: string | ((snapshot: DouyuAccountsSnapshot) => any)) => Promise<boolean>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  startRoomTask?: (task: any) => Promise<any>
  openTaskRoom?: (id: string) => Promise<unknown>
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
    detail?: string
    ariaLabel?: string
    disabled?: boolean
  }>
  ErrorText: ComponentType<{ error?: unknown; message?: string }>
  ErrorDetailsButton: ComponentType<{ error?: unknown }>
  useErrorState: (initial?: string) => [string, (value: unknown) => void, unknown]
  InlineConfirm: ComponentType<{
    label: string
    confirmLabel: string
    disabled?: boolean
    danger?: boolean
    onConfirm: () => void | Promise<unknown>
  }>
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
  douyuLive: {
    getSnapshot: () => {
      readonly accounts: DouyuAccountsSnapshot | null
      readonly tasks: DouyuTasksSnapshotTyped | null
      readonly version: number
    }
    subscribe: (listener: () => void) => () => void
    refresh: () => Promise<void>
  }
  accountName: (account: DouyuAccountsSnapshot['accounts'][number]) => string
  roomTaskStartBlock: (account: DouyuAccountsSnapshot['accounts'][number] | undefined, activeId: string | null) => string
  colorForIndex: (index: number) => string
  isDouyuActivityKind: (kind: DouyuTaskKind) => boolean
  readMessageSchedule: (raw: unknown) => DouyuMessageSchedule | null
  composeMessage: (text: string) => string
  LOCAL_MESSAGE_TEMPLATES: Record<LocalMessageTemplate, readonly string[]>
  isMessageTooLongError: (err: unknown) => boolean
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
  loginDouyuYuba: (id: string) => Promise<PluginCallResult<DouyuAccountsSnapshot>>
  douyuTasksApi: {
    create: (input: {
      accountId: string
      roomInput: string
      kind: DouyuTaskKind
      policy: DouyuTaskPolicy
      repeatMinutes: number | null
      message?: DouyuMessageSchedule
    }) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    start: (id: string) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    pause: (id: string) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    remove: (id: string) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    setPolicy: (id: string, policy: DouyuTaskPolicy) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    retainRoom: (room: string, retain: boolean) => Promise<PluginCallResult<DouyuTasksSnapshotTyped>>
    openRoom: (id: string) => Promise<PluginCallResult<unknown>>
    getActivityOptions: () => Promise<PluginCallResult<DouyuActivityOptions>>
    setActivityOptions: (next: DouyuActivityOptions) => Promise<PluginCallResult<DouyuActivityOptions>>
  }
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
