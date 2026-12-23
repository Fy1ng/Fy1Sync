import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

  it('renders 官方预装 and 热修复覆盖 badges, recovery notice, and invokes restoreBundledPlugins for single and batch restore', async () => {
    const invoke = vi.fn(async (method: string, args?: unknown) => {
      if (method === 'restoreBundledPlugins') {
        return {
          ok: true,
          value: {
            safeMode: false,
            hostState: 'running',
            crashCount: 0,
            plugins: [],
            bundledPlugins: [],
          },
        }
      }
      if (method === 'getPluginLogs') return { ok: true, value: [] }
      return { ok: true, value: args ?? {} }
    })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: () => () => {},
    } satisfies StreamSyncerBridge)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        registryRecovered: true,
        plugins: [
          {
            id: 'fy1.platform-bilibili',
            name: '哔哩哔哩平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            bundledVersion: '1.0.0',
            bundledAvailable: true,
            sourcePath: '/plugins/installed/fy1.platform-bilibili/1.0.0-aaaaaaaa',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'running',
            installedAt: 1,
            updatedAt: 1,
          },
          {
            id: 'fy1.platform-douyin',
            name: '抖音平台插件',
            version: '1.0.2',
            source: 'installed',
            origin: 'user',
            bundledVersion: '1.0.0',
            bundledAvailable: true,
            sourcePath: '/plugins/installed/fy1.platform-douyin/1.0.2-bbbbbbbb',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'running',
            installedAt: 2,
            updatedAt: 2,
          },
        ],
        bundledPlugins: [
          { id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', version: '1.0.0', dismissed: false },
          { id: 'fy1.platform-douyin', name: '抖音平台插件', version: '1.0.0', dismissed: false },
          { id: 'fy1.platform-huya', name: '虎牙平台插件', version: '1.0.0', dismissed: true },
          { id: 'fy1.platform-twitch', name: 'Twitch 平台插件', version: '1.1.0', dismissed: false },
        ],
      })
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    expect(screen.getByText('官方预装')).toBeInTheDocument()
    expect(screen.getByText('热修复覆盖')).toBeInTheDocument()
    expect(screen.getByText('插件注册表已从异常备份恢复')).toBeInTheDocument()

    const restoreSection = screen.getByRole('region', { name: '可恢复的预装插件' })
    expect(restoreSection).toHaveTextContent('虎牙平台插件')
    expect(restoreSection).toHaveTextContent('Twitch 平台插件')
    expect(restoreSection).not.toHaveTextContent('哔哩哔哩平台插件')

    // Per-plugin restore button sends { id }
    const huyaRow = within(restoreSection).getByText('虎牙平台插件').closest('li')!
    fireEvent.click(within(huyaRow).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restoreBundledPlugins', { id: 'fy1.platform-huya' })
    })

    // Batch restore button sends undefined
    fireEvent.click(within(restoreSection).getByRole('button', { name: '恢复全部预装插件' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restoreBundledPlugins', undefined)
    })
  })
})
