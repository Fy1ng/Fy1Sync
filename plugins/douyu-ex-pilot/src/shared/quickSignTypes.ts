/**
 * Pure runtime-agnostic One-Click Check-In constants & types shared between
 * DouyuEx backend (UtilityProcess) and frontend (Renderer). Must NEVER import Node modules.
 */

export const QUICK_SIGN_KINDS = [
  'followed-room-sign',
  'yuba-sign-all',
  'client-sign',
  'arena-sign',
  'fans-home-sign',
  'diamond-fans-sign',
  'points-sign',
  'watch-points',
  'level-reward',
  'anchor-star-sign',
] as const

export type QuickSignKind = (typeof QUICK_SIGN_KINDS)[number]

export const QUICK_SIGN_LABEL: Record<QuickSignKind, string> = {
  'followed-room-sign': '关注房间签到',
  'yuba-sign-all': '批量鱼吧签到',
  'client-sign': '客户端签到',
  'arena-sign': '右侧活动签到',
  'fans-home-sign': '粉丝家园签到',
  'diamond-fans-sign': '钻粉联赛签到',
  'points-sign': '积分签到',
  'watch-points': '观看积分',
  'level-reward': '等级任务奖励',
  'anchor-star-sign': '星推签到',
}

export const ROOM_SCOPED_QUICK_SIGN_KINDS: ReadonlySet<QuickSignKind> = new Set([
  'level-reward',
  'anchor-star-sign',
])

export type QuickSignItemState =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'skipped'
  | 'waiting-user'
  | 'failed'
  | 'cancelled'

export interface QuickSignItemStatus {
  kind: QuickSignKind
  label: string
  status: QuickSignItemState
  message: string | null
  completed?: number
  total?: number | null
}

export interface QuickSignSnapshot {
  runId: string | null
  accountId: string | null
  room: string | null
  liveOnly: boolean
  running: boolean
  startedAt: number | null
  finishedAt: number | null
  items: QuickSignItemStatus[]
}

export function isQuickSignKind(value: unknown): value is QuickSignKind {
  return typeof value === 'string' && (QUICK_SIGN_KINDS as readonly string[]).includes(value)
}
