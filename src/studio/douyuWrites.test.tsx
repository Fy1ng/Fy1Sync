/**
 * 斗鱼写操作 is off until the viewer confirms the risk.
 */

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { forgetAll, remember, remembered } from '../app/remembered'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { DEFAULT_SETTINGS, mergeSettings } from '../app/settings'
import type { SourceRole } from '../core/types'
import { ChatDrawer } from './ChatDrawer'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { DouyuWritesPane } from './douyuWrites'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { SourceLoaderProvider } from './sources'

const sessions: Session[] = []
let rooms: { id: string; status: string; nextRunAt: number | null }[] = []
let batches: typeof rooms = []
let failPause = false
let failRead = false
let finishPause: (() => void) | null = null
let waitPause = false
let paused: string[] = []

beforeEach(() => {
  rooms = []; batches = []; paused = []; failPause = false; failRead = false; waitPause = false; finishPause = null
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string, args: unknown) => {
      if (failRead && method === 'getDouyuTasks') return { ok: false, code: 'read-failed', message: '读取失败' }
      if (method === 'getDouyuTasks') return { ok: true, value: { tasks: rooms } }
      if (method === 'getDouyuAutomations') return { ok: true, value: { tasks: batches } }
      if (method === 'pauseDouyuTask' || method === 'pauseDouyuAutomation') {
        if (failPause) return { ok: false, code: 'pause-failed', message: '暂停失败' }
        if (waitPause) await new Promise<void>(resolve => { finishPause = resolve })
        const id = (args as { id: string }).id
        paused.push(id)
        const tasks = method === 'pauseDouyuTask' ? rooms : batches
        const task = tasks.find(item => item.id === id)!
        task.status = 'paused'; task.nextRunAt = null
        return { ok: true, value: { tasks } }
      }
      if (method === 'getDanmakuFeatures') return { ok: true, value: { affixes: { enabled: false, prefix: '', suffix: '' } } }
      if (method === 'listDouyuAccounts') return { ok: true, value: { activeAccountId: 'default', accounts: [{ id: 'default', label: '主号', busy: false, login: { loggedIn: true } }] } }
      if (method === 'getDouyinSendState') return { ok: true, value: { loggedIn: false, canSend: false, message: '登录抖音后可发送弹幕' } }
      if (method === 'getDanmakuRate') return { ok: true, value: { rate: 0 } }
      if (method === 'listBrowserLoginBrowsers') return { ok: true, value: { browsers: [] } }
      return { ok: false, code: 'unexpected', message: 'unexpected' }
    }) as unknown as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: () => () => {},
    subscribeDouyuTasks: () => () => {},
    subscribeDouyuAccounts: () => () => {},
  } satisfies StreamSyncerBridge)
})
afterEach(() => {
  cleanup()
  for (const session of sessions.splice(0)) session.dispose()
  forgetAll()
  localStorage.clear()
  vi.unstubAllGlobals()
})

function renderPane(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  render(<SessionProvider session={session}><DouyuWritesPane /></SessionProvider>)
  return session
}

describe('斗鱼写操作', () => {
  it('is off by default and only a boolean turns it on', () => {
    expect(DEFAULT_SETTINGS.douyuWrites).toBe(false)
    expect(mergeSettings({}).douyuWrites).toBe(false)
    expect(mergeSettings({ douyuWrites: 'yes' } as unknown).douyuWrites).toBe(false)
    expect(mergeSettings({ douyuWrites: true }).douyuWrites).toBe(true)
  })

  it('asks before turning on, and cancel leaves it off', () => {
    const session = renderPane()
    const toggle = screen.getByRole('switch', { name: /^斗鱼写操作/ })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(session.settings.douyuWrites).toBe(false)
    expect(screen.getByRole('group', { name: '确认打开斗鱼写操作' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(session.settings.douyuWrites).toBe(false)
    expect(screen.getByRole('switch', { name: /^斗鱼写操作/ })).not.toBeChecked()
  })

  it('turns on after confirming and off again in one click when no tasks are running', async () => {
    const session = renderPane()
    fireEvent.click(screen.getByRole('switch', { name: /^斗鱼写操作/ }))
    fireEvent.click(screen.getByRole('button', { name: '确认打开' }))
    expect(session.settings.douyuWrites).toBe(true)
    await waitFor(() => expect(screen.getByRole('switch', { name: /^斗鱼写操作/ })).toBeChecked())
    fireEvent.click(screen.getByRole('switch', { name: /^斗鱼写操作/ }))
    await waitFor(() => expect(session.settings.douyuWrites).toBe(false))
  })

  it('counts active, queued and scheduled room and batch tasks and leaves them running on cancel', async () => {
    rooms = [{ id: 'r1', status: 'running', nextRunAt: null }, { id: 'r2', status: 'succeeded', nextRunAt: 10 }, { id: 'r3', status: 'paused', nextRunAt: null }]
    batches = [{ id: 'b1', status: 'queued', nextRunAt: null }]
    const session = renderPane()
    session.updateSettings({ douyuWrites: true })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
    fireEvent.click(screen.getByRole('switch'))
    const confirmation = await screen.findByRole('group', { name: '确认关闭斗鱼写操作' })
    expect(confirmation).toHaveTextContent('有 3 个任务')
    expect(session.settings.douyuWrites).toBe(true)
    expect(paused).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(session.settings.douyuWrites).toBe(true)
    expect(paused).toEqual([])
  })

  it('pauses every active task before disabling and includes tasks added before confirmation', async () => {
    rooms = [{ id: 'r1', status: 'running', nextRunAt: null }, { id: 'r2', status: 'succeeded', nextRunAt: 10 }]
    batches = [{ id: 'b1', status: 'queued', nextRunAt: null }]
    const session = renderPane()
    session.updateSettings({ douyuWrites: true })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
    fireEvent.click(screen.getByRole('switch'))
    await screen.findByRole('group', { name: '确认关闭斗鱼写操作' })
    batches.push({ id: 'b2', status: 'queued', nextRunAt: null })
    fireEvent.click(screen.getByRole('button', { name: '全部暂停并关闭' }))
    await waitFor(() => expect(session.settings.douyuWrites).toBe(false))
    expect(paused.sort()).toEqual(['b1', 'b2', 'r1', 'r2'])
    expect([...rooms, ...batches].every(task => task.status === 'paused' && task.nextRunAt === null)).toBe(true)
  })

  it('keeps the write gate enabled while pause is pending', async () => {
    rooms = [{ id: 'r1', status: 'running', nextRunAt: null }]
    waitPause = true
    const session = renderPane()
    session.updateSettings({ douyuWrites: true })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
    fireEvent.click(screen.getByRole('switch'))
    await screen.findByRole('group', { name: '确认关闭斗鱼写操作' })
    fireEvent.click(screen.getByRole('button', { name: '全部暂停并关闭' }))
    await waitFor(() => expect(finishPause).not.toBeNull())
    expect(session.settings.douyuWrites).toBe(true)
    finishPause!()
    await waitFor(() => expect(session.settings.douyuWrites).toBe(false))
  })

  it('keeps the gate and confirmation when pausing fails and retries in place', async () => {
    batches = [{ id: 'b1', status: 'running', nextRunAt: null }]
    failPause = true
    const session = renderPane()
    session.updateSettings({ douyuWrites: true })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
    fireEvent.click(screen.getByRole('switch'))
    await screen.findByRole('group', { name: '确认关闭斗鱼写操作' })
    fireEvent.click(screen.getByRole('button', { name: '全部暂停并关闭' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('关闭未完成')
    expect(session.settings.douyuWrites).toBe(true)
    failPause = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(session.settings.douyuWrites).toBe(false))
    expect(paused).toEqual(['b1'])
  })

  it('keeps the gate enabled when the task count cannot be read and retries', async () => {
    failRead = true
    const session = renderPane()
    session.updateSettings({ douyuWrites: true })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
    fireEvent.click(screen.getByRole('switch'))
    expect(await screen.findByRole('alert')).toHaveTextContent('关闭未完成')
    expect(session.settings.douyuWrites).toBe(true)
    expect(screen.queryByRole('group', { name: '确认关闭斗鱼写操作' })).toBeNull()
    failRead = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(session.settings.douyuWrites).toBe(false))
  })
})

function ChatWithSettings({ session, restrictedChatSources = [] }: {
  session: Session
  restrictedChatSources?: SourceRole[]
}): React.ReactNode {
  const [settingsAt, setSettingsAt] = useState<SettingsTarget | null>(null)
  const openSettings = (section?: SettingsSection, account?: SettingsTarget['account']) => {
    setSettingsAt({ section: section ?? 'general', ...(account ? { account } : {}) })
  }
  return (
    <SessionProvider session={session}>
      <SourceLoaderProvider onOpenSettings={setSettingsAt}>
        <ComposerProvider>
          <DanmakuActionsProvider onOpenRecords={() => {}}>
            <ChatDrawer
              onClose={() => {}}
              onOpenSettings={openSettings}
              onOpenRecords={() => {}}
              restrictedChatSources={restrictedChatSources}
            />
            {settingsAt && (
              <SettingsSheet
                target={settingsAt}
                room={session.snapshot.danmaku.room}
                onClose={() => setSettingsAt(null)}
                onWatch={() => {}}
                onFill={() => {}}
              />
            )}
          </DanmakuActionsProvider>
        </ComposerProvider>
      </SourceLoaderProvider>
    </SessionProvider>
  )
}

describe('ChatDrawer Douyu write discovery hint', () => {
  it('guides viewers in a Douyu room straight to the experimental switch and preserves confirmation before enabling', async () => {
    // Simulate a previous visit to another platform and sub-tab in Settings.
    remember('settings:account-platform', 'bilibili')
    remember('douyu:tab', 'accounts')
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.connectDanmaku('6657')
    session.flush()

    render(<ChatWithSettings session={session} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByRole('textbox', { name: '弹幕内容' })).toBeNull()
    const hint = screen.getByRole('note', { name: '斗鱼发弹幕提示' })
    expect(hint).toHaveTextContent('斗鱼发弹幕默认关闭，需开启实验性写操作')

    fireEvent.click(within(hint).getByRole('button', { name: '前往开启' }))
    expect(remembered('douyu:tab')).toBe('experimental')
    expect(session.settings.douyuWrites).toBe(false)

    const dialog = await screen.findByRole('dialog', { name: '设置' })
    await waitFor(() => {
      expect(within(within(dialog).getByRole('tablist', { name: '账号平台' })).getByRole('tab', { name: '斗鱼' }))
        .toHaveAttribute('aria-selected', 'true')
      expect(within(within(dialog).getByRole('tablist', { name: '斗鱼' })).getByRole('tab', { name: '实验性' }))
        .toHaveAttribute('aria-selected', 'true')
    })

    const toggle = within(dialog).getByRole('switch', { name: /^斗鱼写操作/ })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(within(dialog).getByRole('group', { name: '确认打开斗鱼写操作' })).toBeInTheDocument()
    expect(session.settings.douyuWrites).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '确认打开' }))
    expect(session.settings.douyuWrites).toBe(true)

    await waitFor(() => {
      expect(screen.queryByRole('note', { name: '斗鱼发弹幕提示' })).toBeNull()
      expect(screen.getByRole('textbox', { name: '弹幕内容' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument()
    })

    // Turning Douyu writes back off restores the compact discovery hint.
    fireEvent.click(within(dialog).getByRole('switch', { name: /^斗鱼写操作/ }))
    await waitFor(() => {
      expect(session.settings.douyuWrites).toBe(false)
      expect(screen.queryByRole('textbox', { name: '弹幕内容' })).toBeNull()
      expect(screen.getByRole('note', { name: '斗鱼发弹幕提示' })).toBeInTheDocument()
    })
  })

  it('still shows the Douyu discovery hint when official stream is restricted and commentary chat is Douyu', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.connectDanmaku('6657')
    session.flush()

    render(<ChatWithSettings session={session} restrictedChatSources={['official']} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.getByRole('note', { name: '斗鱼发弹幕提示' })).toBeInTheDocument()
  })

  it.each([
    { label: 'Huya room', room: 'huya:660000', restricted: [] as SourceRole[] },
    { label: 'Bilibili room', room: 'bilibili:21452505', restricted: [] as SourceRole[] },
    { label: 'Douyin room', room: 'douyin:12345', restricted: [] as SourceRole[] },
    { label: 'YouTube room', room: 'youtube:abc', restricted: [] as SourceRole[] },
    { label: 'Twitch room', room: 'twitch:eslcs', restricted: [] as SourceRole[] },
    { label: 'empty room without restricted sources', room: null, restricted: [] as SourceRole[] },
    { label: 'empty room with restricted official source', room: null, restricted: ['official'] as SourceRole[] },
  ])('does not show the Douyu discovery hint for $label', async ({ room, restricted }) => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    if (room) session.connectDanmaku(room)
    session.flush()

    render(<ChatWithSettings session={session} restrictedChatSources={restricted} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByRole('note', { name: '斗鱼发弹幕提示' })).toBeNull()
    expect(screen.queryByRole('button', { name: '前往开启' })).toBeNull()
  })

  it('shows Douyu cooldown countdown directly on the send button instead of the meta row', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.updateSettings({ douyuWrites: true })
    session.connectDanmaku('6657')
    session.syncDouyuCooldown('default', '6657', Date.now() + 4_500)
    session.flush()

    render(<ChatWithSettings session={session} />)
    await act(async () => { await Promise.resolve() })

    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /^[1-5]s$/ })
      expect(btn).toBeDisabled()
      expect(btn).toHaveClass('say-send')
    })
    expect(document.querySelector('.say-meta')).not.toHaveTextContent(/[1-5]s/)
  })

  it('renders danmaku rate at the bottom status row instead of the drawer header in both write-on and write-off states', async () => {
    const invoke = vi.mocked(window.streamSyncer!.invoke)
    const original = invoke.getMockImplementation()!
    invoke.mockImplementation((async (method: string, args: unknown) => {
      if (method === 'getDanmakuRate') return { ok: true, value: { room: '6657', messagesPerMinute: 42.4, since: 1 } }
      return original(method as never, args as never)
    }) as StreamSyncerBridge['invoke'])

    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.connectDanmaku('6657')
    session.flush()

    render(<ChatWithSettings session={session} />)
    await waitFor(() => {
      expect(document.querySelector('.say-hint')).toHaveTextContent('42 条/分')
    })
    expect(document.querySelector('.drawer-head')).not.toHaveTextContent('条/分')

    act(() => { session.updateSettings({ douyuWrites: true }) })
    await waitFor(() => {
      expect(document.querySelector('.say-meta')).toHaveTextContent('42 条/分')
    })
    expect(document.querySelector('.drawer-head')).not.toHaveTextContent('条/分')
  })
})
