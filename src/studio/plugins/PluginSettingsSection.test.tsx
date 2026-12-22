import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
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

  it('renders declared platform badges, capability chips, and per-plugin faulted host status on plugin cards', () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 2,
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'mocktv',
            label: 'MockTV',
            ownerPluginId: 'fy1.mocktv-platform',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['live.mocktv.example'],
            mediaHosts: ['*.cdn.mocktv.example'],
            capabilities: ['stream', 'danmaku', 'search'],
          },
          {
            id: 'bilibili',
            label: '哔哩哔哩',
            ownerPluginId: 'fy1.bili-faulted',
            ownerGeneration: 3,
            source: 'plugin',
            state: 'failed',
            domains: ['live.bilibili.com'],
            mediaHosts: [],
            capabilities: ['stream'],
          },
        ],
        plugins: [
          {
            id: 'fy1.mocktv-platform',
            name: 'MockTV 平台插件',
            version: '1.2.0',
            description: '支持 MockTV 直播取流与弹幕',
            source: 'installed',
            sourcePath: '/plugins/mocktv',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'running',
            platforms: [
              {
                id: 'mocktv',
                label: 'MockTV',
                domains: ['live.mocktv.example'],
                capabilities: ['stream', 'danmaku', 'search'],
              },
            ],
            installedAt: 1,
            updatedAt: 1,
          },
          {
            id: 'fy1.bili-faulted',
            name: 'Bilibili 平台插件',
            version: '0.9.0',
            source: 'installed',
            sourcePath: '/plugins/bili',
            enabled: true,
            status: 'error',
            generation: 3,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'faulted',
            crashCount: 3,
            platforms: [
              {
                id: 'bilibili',
                label: '哔哩哔哩',
                domains: ['live.bilibili.com'],
                capabilities: ['stream'],
              },
            ],
            installedAt: 1,
            updatedAt: 1,
          },
        ],
      })
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    expect(screen.getByText('平台：MockTV')).toBeInTheDocument()
    expect(screen.getAllByText('取流').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('弹幕')).toBeInTheDocument()
    expect(screen.getByText('搜索')).toBeInTheDocument()

    const biliBadge = screen.getByText('平台：哔哩哔哩')
    expect(biliBadge).toHaveClass('is-failed')
    expect(screen.getByText('进程异常（已暂停）')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('插件进程连续异常已暂停（累计 3 次）')
  })
})
