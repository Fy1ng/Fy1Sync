import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../../electron/contracts'
import { forgetAll } from '../../../../src/app/remembered'
import { installTestPluginContext, PILOT_PLUGIN_ID } from './testHostHelper'
import { DouyuExPanel } from './DouyuExPanel'
import { DouyuExSettingsPage, DOUYU_EX_UPSTREAM_REPO } from './DouyuExSettingsPage'

const loggedInAccount = {
  id: 'default',
  label: '默认账号',
  active: true,
  busy: false,
  login: { loggedIn: true, nickname: '小斗鱼', cookieCount: 4, authKeysPresent: ['acf_uid'], hasSessionCookies: true, expiresAt: null },
}

let disposeCtx: (() => void) | null = null
let featureListener: ((event: { topic: string; data: unknown }) => void) | null = null
let taskListener: ((snapshot: unknown) => void) | null = null
const calls: Array<{ method: string; args: unknown }> = []

beforeEach(() => {
  forgetAll()
  calls.length = 0
  featureListener = null
  taskListener = null

  let tasksSnapshot = {
    activeAccountId: 'default',
    currentRoom: '288016',
    retainedRooms: [] as string[],
    runtime: { foreground: true, locked: false, suspended: false },
    tasks: [] as Array<Record<string, unknown>>,
  }

  const invoke = vi.fn(async (method: string, args?: unknown) => {
    calls.push({ method, args })
    if (method === 'listDouyuAccounts') {
      return { ok: true, value: { revision: 1, activeAccountId: 'default', accounts: [loggedInAccount] } }
    }
    if (method === 'getDouyuTasks') {
      return { ok: true, value: tasksSnapshot }
    }
    if (method === 'createDouyuTask') {
      const input = args as { accountId: string; roomInput: string; kind: string; policy: string }
      const nextTask = {
        id: `task-${input.kind}`,
        accountId: input.accountId,
        room: input.roomInput,
        kind: input.kind,
        policy: input.policy,
        repeatMinutes: null,
        createdAt: 1,
        status: 'paused',
        reason: null,
        lastRunAt: null,
        nextRunAt: null,
        lastResult: null,
      }
      tasksSnapshot = { ...tasksSnapshot, tasks: [...tasksSnapshot.tasks, nextTask] }
      taskListener?.(tasksSnapshot)
      return { ok: true, value: tasksSnapshot }
    }
    if (method === 'startDouyuTask') {
      const id = (args as { id: string }).id
      tasksSnapshot = {
        ...tasksSnapshot,
        tasks: tasksSnapshot.tasks.map(t => (t.id === id ? { ...t, status: 'running' } : t)),
      }
      taskListener?.(tasksSnapshot)
      return { ok: true, value: tasksSnapshot }
    }
    if (method === 'pauseDouyuTask') {
      const id = (args as { id: string }).id
      tasksSnapshot = {
        ...tasksSnapshot,
        tasks: tasksSnapshot.tasks.map(t => (t.id === id ? { ...t, status: 'paused' } : t)),
      }
      taskListener?.(tasksSnapshot)
      return { ok: true, value: tasksSnapshot }
    }
    if (method === 'pluginInvoke') {
      const req = args as { pluginId: string; method: string; args?: Record<string, unknown> }
      if (req.method === 'getQuickSignState') {
        return {
          ok: true,
          value: { runId: null, accountId: null, room: null, liveOnly: true, running: false, startedAt: null, finishedAt: null, items: [] },
        }
      }
      if (req.method === 'startQuickSign') {
        const snap = {
          runId: 'qs_1',
          accountId: 'default',
          room: '288016',
          liveOnly: req.args?.liveOnly !== false,
          running: false,
          startedAt: 1,
          finishedAt: 2,
          items: [{ kind: 'client-sign', label: '客户端签到', status: 'succeeded', message: '完成' }],
        }
        featureListener?.({ topic: 'plugin-event', data: { pluginId: PILOT_PLUGIN_ID, topic: 'quick-sign', data: snap } })
        return { ok: true, value: snap }
      }
      if (req.method === 'getRenewalTargets') {
        return {
          ok: true,
          value: {
            accountId: 'default',
            checkedAt: 1,
            targets: [{ room: '288016', badgeName: '斗鱼牌', level: 12, anchorName: '测试主播', live: true }],
          },
        }
      }
      if (req.method === 'previewRenewal') {
        return {
          ok: true,
          value: {
            id: 'plan-1',
            accountId: 'default',
            createdAt: 1,
            expiresAt: Date.now() + 60_000,
            totalQuantity: 1,
            message: '预览就绪',
            rows: [
              {
                room: '288016',
                badgeName: '斗鱼牌',
                status: 'ready',
                gift: { propId: '268', name: '粉丝荧光棒', quantity: 1, stock: 10, expiresAt: null },
                reason: null,
              },
            ],
          },
        }
      }
      if (req.method === 'executeRenewal') {
        return {
          ok: true,
          value: {
            planId: 'plan-1',
            status: 'completed',
            message: '完成',
            rows: [{ room: '288016', badgeName: '斗鱼牌', propName: '粉丝荧光棒', quantity: 1, status: 'receipt-received', message: '成功' }],
          },
        }
      }
      if (req.method === 'getAutomations') {
        return { ok: true, value: { tasks: [] } }
      }
    }
    return { ok: true, value: {} }
  })

  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: (listener) => { taskListener = listener as (snapshot: unknown) => void; return () => {} },
    subscribeFeatures: (listener) => { featureListener = listener as (ev: { topic: string; data: unknown }) => void; return () => {} },
  } satisfies StreamSyncerBridge)

  disposeCtx = installTestPluginContext()
})

afterEach(() => {
  disposeCtx?.()
  disposeCtx = null
  cleanup()
  vi.unstubAllGlobals()
})

describe('DouyuExPanel', () => {
  it('runs one-click check-in, previews & confirms renewal, and toggles auto-fish extension', async () => {
    render(
      <DouyuExPanel
        room="288016"
        onClose={() => {}}
        onOpenSettings={() => {}}
      />,
    )

    // 1. 一键签到
    const signBtn = await screen.findByRole('button', { name: /一键签到/ })
    await waitFor(() => expect(signBtn).toBeEnabled())
    fireEvent.click(signBtn)
    const progressList = await screen.findByRole('list', { name: '一键签到进度' })
    expect(within(progressList).getByText('客户端签到')).toBeInTheDocument()
    expect(calls.some(c => c.method === 'pluginInvoke' && (c.args as { method?: string })?.method === 'startQuickSign')).toBe(true)

    // 2. 一键续牌
    const tablist = screen.getByRole('tablist', { name: 'DouyuEx 功能分区' })
    fireEvent.click(within(tablist).getByRole('tab', { name: '一键续牌' }))
    fireEvent.click(screen.getByRole('button', { name: '读取并预览一键续牌' }))
    const preview = await screen.findByRole('region', { name: '一键续牌预览' })
    expect(preview).toHaveTextContent(/将用\s*1\s*个背包道具，送给\s*1\s*个房间/)
    fireEvent.click(screen.getByRole('button', { name: '确认一键续牌' }))
    expect(await screen.findByText(/续牌结果：已完成/)).toBeInTheDocument()

    // 3. 扩展功能 -> 自动钓鱼 toggle creates and starts the task
    fireEvent.click(within(tablist).getByRole('tab', { name: '扩展功能' }))
    const fishToggle = screen.getByRole('switch', { name: /自动钓鱼/ })
    fireEvent.click(fishToggle)
    await waitFor(() => {
      expect(calls.some(c => c.method === 'createDouyuTask' && (c.args as { kind?: string })?.kind === 'auto-fish')).toBe(true)
      expect(calls.some(c => c.method === 'startDouyuTask')).toBe(true)
    })
  })
})

describe('DouyuExSettingsPage', () => {
  it('renders MIT attribution and clickable upstream GitHub repository link under 关于与致谢', () => {
    render(<DouyuExSettingsPage room="288016" requestedSubTab="credits" />)
    expect(screen.getByText(/致谢原版 DouyuEx/)).toBeInTheDocument()
    expect(screen.getByText(/MIT License/)).toBeInTheDocument()
    const links = screen.getAllByRole('link', { name: /原版.*仓库/ })
    expect(links.length).toBeGreaterThanOrEqual(1)
    for (const link of links) {
      expect(link).toHaveAttribute('href', DOUYU_EX_UPSTREAM_REPO)
    }
  })
})
