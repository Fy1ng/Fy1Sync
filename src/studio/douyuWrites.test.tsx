/**
 * Douyu sending and account-action entries are enabled by default without an experimental gate.
 */

import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { forgetAll } from '../app/remembered'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { SETTINGS_KEY } from '../app/settings'
import type { SourceRole } from '../core/types'
import { ChatDrawer } from './ChatDrawer'
import { ComposerProvider } from './composer'
import { DanmakuActionsProvider } from './danmakuActions'
import { SettingsSheet, type SettingsSection, type SettingsTarget } from './SettingsSheet'
import { SourceLoaderProvider } from './sources'

const sessions: Session[] = []

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(450)
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'getDouyuTasks') return { ok: true, value: { tasks: [] } }
      if (method === 'getDouyuAutomations') return { ok: true, value: { tasks: [] } }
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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

describe('ChatDrawer Douyu default-enabled controls', () => {
  it('renders Douyu composer and row actions by default even with legacy douyuWrites: false in storage', async () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ douyuWrites: false }))
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.connectDanmaku('6657')
    session.flush()

    render(<ChatWithSettings session={session} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByRole('note', { name: '斗鱼发弹幕提示' })).toBeNull()
    expect(screen.queryByRole('button', { name: '前往开启' })).toBeNull()
    expect(screen.getByRole('textbox', { name: '弹幕内容' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument()

    act(() => {
      session.pushDanmaku({ text: '默认开启测试', user: '观众', color: '#fff', platform: 'douyu', sender: { uid: '42' } })
      session.drainDanmaku()
      session.flush()
    })
    expect(screen.getByRole('button', { name: '+1：默认开启测试' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '更多操作：默认开启测试' }))
    expect(screen.getByRole('button', { name: '回复' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '禁言' })).toBeInTheDocument()
  })

  it('still shows the Douyu composer when official stream is restricted and commentary chat is Douyu', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    session.connectDanmaku('6657')
    session.flush()

    render(<ChatWithSettings session={session} restrictedChatSources={['official']} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.getByRole('textbox', { name: '弹幕内容' })).toBeInTheDocument()
    expect(screen.queryByRole('note', { name: '斗鱼发弹幕提示' })).toBeNull()
  })

  it.each([
    { label: 'Huya room', room: 'huya:660000', restricted: [] as SourceRole[] },
    { label: 'Bilibili room', room: 'bilibili:21452505', restricted: [] as SourceRole[] },
    { label: 'Douyin room', room: 'douyin:12345', restricted: [] as SourceRole[] },
    { label: 'YouTube room', room: 'youtube:abc', restricted: [] as SourceRole[] },
    { label: 'Twitch room', room: 'twitch:eslcs', restricted: [] as SourceRole[] },
    { label: 'empty room with restricted official source', room: null, restricted: ['official'] as SourceRole[] },
  ])('does not show the Douyu composer for $label', async ({ room, restricted }) => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    if (room) session.connectDanmaku(room)
    session.flush()

    render(<ChatWithSettings session={session} restrictedChatSources={restricted} />)
    await act(async () => { await Promise.resolve() })

    expect(screen.queryByRole('textbox', { name: '弹幕内容' })).toBeNull()
    expect(screen.queryByRole('note', { name: '斗鱼发弹幕提示' })).toBeNull()
  })

  it('shows Douyu cooldown countdown directly on the send button instead of the meta row', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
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

  it('renders danmaku rate at the bottom status row instead of the drawer header', async () => {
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
      expect(document.querySelector('.say-meta')).toHaveTextContent('42 条/分')
    })
    expect(document.querySelector('.drawer-head')).not.toHaveTextContent('条/分')
  })
})
