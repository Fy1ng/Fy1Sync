import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { PluginLogEntry } from '../../../packages/plugin-sdk'
import { Session } from '../../app/session'
import { SessionProvider } from '../../app/SessionContext'
import { forgetAll } from '../../app/remembered'
import { pluginHost } from '../../plugins/pluginHost'
import { PluginSettingsSection } from './PluginSettingsSection'

const sessions: Session[] = []
let fixtureLogs: PluginLogEntry[] = []

beforeEach(() => {
  forgetAll()
  pluginHost.resetForTest()
  fixtureLogs = []
  const invoke = vi.fn(async (method: string) => {
    if (method === 'getPluginLogs') return { ok: true, value: fixtureLogs }
    if (method === 'listPlugins') {
      return {
        ok: true,
        value: { safeMode: false, hostState: 'running', crashCount: 0, plugins: [] },
      }
    }
    return { ok: true, value: {} }
  })
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  for (const session of sessions.splice(0)) session.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('PluginSettingsSection logs', () => {
  it('renders structured log details and safely handles BigInt or unserializable objects without crashing', async () => {
    const cyclic: Record<string, unknown> = { toString: null }
    cyclic.self = cyclic
    fixtureLogs = [
      {
        timestamp: Date.UTC(2026, 11, 21, 4, 39, 45),
        pluginId: 'fy1.douyu-ex-pilot',
        level: 'info',
        message: '斗鱼签到跳过 (client-sign)',
        detail: {
          host: 'apiv2.douyucdn.cn',
          path: '/h5nc/sign/sendSign',
          status: 200,
          errorCode: 6305,
          category: 'already-signed',
        },
      },
      {
        timestamp: Date.UTC(2026, 11, 21, 4, 39, 46),
        pluginId: 'fy1.douyu-ex-pilot',
        level: 'warn',
        message: '大整数详情测试',
        detail: { count: 1n, toString: null },
      },
      {
        timestamp: Date.UTC(2026, 11, 21, 4, 39, 47),
        pluginId: 'fy1.douyu-ex-pilot',
        level: 'error',
        message: '循环引用详情测试',
        detail: cyclic,
      },
    ]

    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '查看宿主日志' }))

    const logRegion = await screen.findByRole('region', { name: '插件运行日志' })
    expect(logRegion).toHaveTextContent('斗鱼签到跳过 (client-sign)')
    expect(logRegion).toHaveTextContent('"errorCode":6305')
    expect(logRegion).toHaveTextContent('"category":"already-signed"')
    expect(logRegion).toHaveTextContent('"count":"1"')
    expect(logRegion).toHaveTextContent('[无法序列化详情]')
  })
})
