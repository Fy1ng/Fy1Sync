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

    expect(screen.queryByRole('button', { name: '加载本地开发目录' })).toBeNull()
    const hostSection = screen.getByRole('region', { name: '插件宿主与导入' })
    fireEvent.click(within(hostSection).getByRole('button', { name: '查看宿主日志' }))

    const logRegion = await within(hostSection).findByRole('region', { name: '插件运行日志' })
    expect(logRegion).toHaveTextContent('斗鱼签到跳过 (client-sign)')
    expect(logRegion).toHaveTextContent('"errorCode":6305')
    expect(logRegion).toHaveTextContent('"category":"already-signed"')
    expect(logRegion).toHaveTextContent('"count":"1"')
    expect(logRegion).toHaveTextContent('[无法序列化详情]')

    fireEvent.click(within(logRegion).getByRole('button', { name: '收起' }))
    expect(within(hostSection).queryByRole('region', { name: '插件运行日志' })).toBeNull()
  })

  it('renders per-plugin logs inline inside the clicked card, drops stale out-of-order log responses, and hides generation numbers and dev-dir button', async () => {
    let resolveSlowDouyu: ((res: { ok: true; value: PluginLogEntry[] }) => void) | null = null
    const invoke = vi.fn((method: string, args?: unknown) => {
      if (method === 'getPluginLogs') {
        const req = (args ?? {}) as { id?: string }
        if (req.id === 'fy1.platform-douyu') {
          return new Promise<{ ok: true; value: PluginLogEntry[] }>((resolve) => {
            resolveSlowDouyu = resolve
          })
        }
        if (req.id === 'fy1.platform-twitch') {
          return Promise.resolve({
            ok: true,
            value: [{
              timestamp: Date.UTC(2026, 11, 21, 5, 0, 0),
              pluginId: 'fy1.platform-twitch',
              level: 'info' as const,
              message: 'Twitch 日志已加载',
            }],
          })
        }
        return Promise.resolve({
          ok: true,
          value: [{
            timestamp: Date.UTC(2026, 11, 21, 5, 1, 0),
            pluginId: 'host',
            level: 'info' as const,
            message: '宿主总日志已加载',
          }],
        })
      }
      return Promise.resolve({ ok: true, value: {} })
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
        builtinPlatformsEnabled: false,
        platforms: [],
        plugins: [
          {
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.1',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/plugins/douyu',
            enabled: true,
            status: 'enabled',
            generation: 3,
            hasBackend: true,
            hasFrontend: true,
            styles: [],
            hostState: 'running',
            installedAt: 1,
            updatedAt: 1,
          },
          {
            id: 'fy1.platform-twitch',
            name: 'Twitch 平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/plugins/twitch',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'idle',
            installedAt: 2,
            updatedAt: 2,
          },
        ],
      })
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    const hostSection = screen.getByRole('region', { name: '插件宿主与导入' })
    expect(screen.queryByRole('button', { name: '加载本地开发目录' })).toBeNull()

    const douyuCard = screen.getByText('斗鱼平台插件').closest('li')!
    const twitchCard = screen.getByText('Twitch 平台插件').closest('li')!
    expect(douyuCard).toHaveAttribute('data-generation', '3')
    expect(douyuCard).not.toHaveTextContent('#3')
    expect(twitchCard).toHaveAttribute('data-generation', '1')
    expect(twitchCard).not.toHaveTextContent('#1')

    // Click Douyu logs (slow request in flight), then immediately switch to Twitch logs (fast response).
    fireEvent.click(within(douyuCard).getByRole('button', { name: '日志' }))
    expect(within(douyuCard).getByRole('region', { name: '插件运行日志' })).toBeInTheDocument()

    fireEvent.click(within(twitchCard).getByRole('button', { name: '日志' }))
    expect(within(douyuCard).queryByRole('region', { name: '插件运行日志' })).toBeNull()
    expect(within(hostSection).queryByRole('region', { name: '插件运行日志' })).toBeNull()
    const twitchLogs = await within(twitchCard).findByRole('region', { name: '插件运行日志' })
    await waitFor(() => {
      expect(twitchLogs).toHaveTextContent('Twitch 日志已加载')
    })

    // Resolve stale slow Douyu log response AFTER switching to Twitch -> must be ignored!
    await act(async () => {
      resolveSlowDouyu?.({
        ok: true,
        value: [{
          timestamp: Date.UTC(2026, 11, 21, 4, 59, 0),
          pluginId: 'fy1.platform-douyu',
          level: 'warn',
          message: '过期斗鱼日志不应覆盖',
        }],
      })
      await Promise.resolve()
    })
    expect(twitchLogs).toHaveTextContent('Twitch 日志已加载')
    expect(twitchLogs).not.toHaveTextContent('过期斗鱼日志不应覆盖')

    // Switching to host logs moves log panel directly beneath toolbar and closes card inline logs.
    fireEvent.click(within(hostSection).getByRole('button', { name: '查看宿主日志' }))
    expect(within(twitchCard).queryByRole('region', { name: '插件运行日志' })).toBeNull()
    const hostLogs = await within(hostSection).findByRole('region', { name: '插件运行日志' })
    await waitFor(() => {
      expect(hostLogs).toHaveTextContent('宿主总日志已加载')
    })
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

  it('renders 官方预装 and 热修复覆盖 badges, drives real plugins-state transitions on single/partial/full restore, and reports partial failures accurately', async () => {
    let featureListener: ((event: { topic: string; data: unknown }) => void) | null = null
    let batchMode: 'partial-fail' | 'full-ok' = 'partial-fail'

    let currentSnapshot = {
      safeMode: false,
      hostState: 'running' as const,
      crashCount: 0,
      registryRecovered: true as boolean | undefined,
      plugins: [
        {
          id: 'fy1.platform-bilibili',
          name: '哔哩哔哩平台插件',
          version: '1.0.0',
          source: 'installed' as const,
          origin: 'bundled' as const,
          bundledVersion: '1.0.0',
          bundledAvailable: true,
          sourcePath: '/plugins/installed/fy1.platform-bilibili/1.0.0-aaaaaaaa-11111111',
          enabled: true,
          status: 'enabled' as const,
          generation: 1,
          hasBackend: true,
          hasFrontend: false,
          styles: [] as string[],
          hostState: 'running' as const,
          installedAt: 1,
          updatedAt: 1,
        },
        {
          id: 'fy1.platform-douyin',
          name: '抖音平台插件',
          version: '1.0.2',
          source: 'installed' as const,
          origin: 'user' as const,
          bundledVersion: '1.0.0',
          bundledAvailable: true,
          sourcePath: '/plugins/installed/fy1.platform-douyin/1.0.2-bbbbbbbb-22222222',
          enabled: true,
          status: 'enabled' as const,
          generation: 1,
          hasBackend: true,
          hasFrontend: false,
          styles: [] as string[],
          hostState: 'running' as const,
          installedAt: 2,
          updatedAt: 2,
        },
      ],
      bundledPlugins: [
        { id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', version: '1.0.0', dismissed: false },
        { id: 'fy1.platform-douyin', name: '抖音平台插件', version: '1.0.0', dismissed: false },
        { id: 'fy1.platform-huya', name: '虎牙平台插件', version: '1.0.0', dismissed: true },
        { id: 'fy1.platform-twitch', name: 'Twitch 平台插件', version: '1.1.0', dismissed: false },
        { id: 'fy1.platform-youtube', name: 'YouTube 平台插件', version: '1.0.0', dismissed: true },
      ],
    }

    const emitState = () => {
      featureListener?.({ topic: 'plugins-state', data: currentSnapshot })
    }

    const invoke = vi.fn(async (method: string, args?: unknown) => {
      if (method === 'getPluginsState') return { ok: true, value: currentSnapshot }
      if (method === 'restoreBundledPlugins') {
        const req = (args ?? {}) as { id?: string }
        if (req.id === 'fy1.platform-huya') {
          currentSnapshot = {
            ...currentSnapshot,
            // Single restore keeps registryRecovered: true!
            registryRecovered: true,
            plugins: [
              ...currentSnapshot.plugins,
              {
                id: 'fy1.platform-huya',
                name: '虎牙平台插件',
                version: '1.0.0',
                source: 'installed',
                origin: 'bundled',
                bundledVersion: '1.0.0',
                bundledAvailable: true,
                sourcePath: '/plugins/installed/fy1.platform-huya/1.0.0-cccccccc-33333333',
                enabled: true,
                status: 'enabled',
                generation: 1,
                hasBackend: true,
                hasFrontend: false,
                styles: [],
                hostState: 'running',
                installedAt: 3,
                updatedAt: 3,
              },
            ],
            bundledPlugins: currentSnapshot.bundledPlugins.map(b =>
              b.id === 'fy1.platform-huya' ? { ...b, dismissed: false } : b,
            ),
          }
          emitState()
          return { ok: true, value: { snapshot: currentSnapshot, restored: ['fy1.platform-huya'], skipped: [], failed: [] } }
        }
        if (batchMode === 'partial-fail') {
          currentSnapshot = {
            ...currentSnapshot,
            registryRecovered: undefined,
            plugins: [
              ...currentSnapshot.plugins,
              {
                id: 'fy1.platform-twitch',
                name: 'Twitch 平台插件',
                version: '1.1.0',
                source: 'installed',
                origin: 'bundled',
                bundledVersion: '1.1.0',
                bundledAvailable: true,
                sourcePath: '/plugins/installed/fy1.platform-twitch/1.1.0-dddddddd-44444444',
                enabled: true,
                status: 'enabled',
                generation: 1,
                hasBackend: true,
                hasFrontend: false,
                styles: [],
                hostState: 'running',
                installedAt: 4,
                updatedAt: 4,
              },
            ],
            bundledPlugins: currentSnapshot.bundledPlugins.map(b =>
              b.id === 'fy1.platform-twitch' ? { ...b, dismissed: false } : b,
            ),
          }
          emitState()
          return {
            ok: true,
            value: {
              snapshot: currentSnapshot,
              restored: ['fy1.platform-twitch'],
              skipped: ['fy1.platform-bilibili', 'fy1.platform-douyin', 'fy1.platform-huya'],
              failed: [{ id: 'fy1.platform-youtube', message: '预装插件包 SHA-256 校验失败: platform-youtube.fy' }],
            },
          }
        }
        currentSnapshot = {
          ...currentSnapshot,
          registryRecovered: undefined,
          plugins: [
            ...currentSnapshot.plugins,
            {
              id: 'fy1.platform-youtube',
              name: 'YouTube 平台插件',
              version: '1.0.0',
              source: 'installed',
              origin: 'bundled',
              bundledVersion: '1.0.0',
              bundledAvailable: true,
              sourcePath: '/plugins/installed/fy1.platform-youtube/1.0.0-eeeeeeee-55555555',
              enabled: true,
              status: 'enabled',
              generation: 1,
              hasBackend: true,
              hasFrontend: false,
              styles: [],
              hostState: 'running',
              installedAt: 5,
              updatedAt: 5,
            },
          ],
          bundledPlugins: currentSnapshot.bundledPlugins.map(b => ({ ...b, dismissed: false })),
        }
        emitState()
        return {
          ok: true,
          value: {
            snapshot: currentSnapshot,
            restored: ['fy1.platform-youtube'],
            skipped: ['fy1.platform-bilibili', 'fy1.platform-douyin', 'fy1.platform-huya', 'fy1.platform-twitch'],
            failed: [],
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
      subscribeFeatures: (listener) => {
        featureListener = listener
        return () => { featureListener = null }
      },
    } satisfies StreamSyncerBridge)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    await act(async () => {
      pluginHost.start()
      await pluginHost.whenReady(500)
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    const installedSection = screen.getByRole('region', { name: '已安装插件' })
    expect(within(installedSection).getAllByText('官方预装')).toHaveLength(1)
    expect(within(installedSection).getByText('热修复覆盖')).toBeInTheDocument()
    expect(screen.getByText('插件注册表已从异常备份恢复')).toBeInTheDocument()

    const restoreSection = screen.getByRole('region', { name: '可恢复的预装插件' })
    expect(restoreSection).toHaveTextContent('虎牙平台插件')
    expect(restoreSection).toHaveTextContent('Twitch 平台插件')
    expect(restoreSection).toHaveTextContent('YouTube 平台插件')
    expect(within(installedSection).queryByText('虎牙平台插件')).toBeNull()

    // 1. Single-plugin restore moves Huya into Installed with 官方预装 badge, while keeping recovery banner & remaining restorable items!
    const huyaRow = within(restoreSection).getByText('虎牙平台插件').closest('li')!
    fireEvent.click(within(huyaRow).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restoreBundledPlugins', { id: 'fy1.platform-huya' })
      expect(within(installedSection).getByText('虎牙平台插件')).toBeInTheDocument()
      expect(screen.getByText('已恢复预装插件「虎牙平台插件」')).toBeInTheDocument()
      expect(within(restoreSection).getByRole('button', { name: '恢复全部预装插件' })).not.toBeDisabled()
    })
    expect(within(installedSection).getAllByText('官方预装')).toHaveLength(2)
    expect(within(restoreSection).queryByText('虎牙平台插件')).toBeNull()
    expect(screen.getByText('插件注册表已从异常备份恢复')).toBeInTheDocument()

    // 2. Batch restore with partial failure adds Twitch to Installed, keeps YouTube restorable, and renders explicit partial failure error!
    fireEvent.click(within(restoreSection).getByRole('button', { name: '恢复全部预装插件' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restoreBundledPlugins', undefined)
      expect(within(installedSection).getByText('Twitch 平台插件')).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('部分预装插件恢复失败')
      expect(within(restoreSection).getByRole('button', { name: '恢复全部预装插件' })).not.toBeDisabled()
    })
    expect(screen.getByRole('alert')).toHaveTextContent('fy1.platform-youtube')
    expect(within(restoreSection).getByText('YouTube 平台插件')).toBeInTheDocument()
    expect(screen.queryByText('插件注册表已从异常备份恢复')).toBeNull()

    // 3. Final batch restore succeeds for YouTube -> removes 可恢复的预装插件 section completely!
    batchMode = 'full-ok'
    fireEvent.click(within(restoreSection).getByRole('button', { name: '恢复全部预装插件' }))
    await waitFor(() => {
      expect(within(installedSection).getByText('YouTube 平台插件')).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: '可恢复的预装插件' })).toBeNull()
    })
    expect(screen.getByText('已恢复 1 个预装插件')).toBeInTheDocument()
    expect(within(installedSection).getAllByText('官方预装')).toHaveLength(4)
  })

  it('always renders unlock action in recovery banner even when all bundled plugins were restored one by one and restorable list is empty', async () => {
    let featureListener: ((event: { topic: string; data: unknown }) => void) | null = null
    let currentSnapshot = {
      safeMode: false,
      hostState: 'running' as const,
      crashCount: 0,
      registryRecovered: true as boolean | undefined,
      plugins: [
        {
          id: 'fy1.platform-bilibili',
          name: '哔哩哔哩平台插件',
          version: '1.0.0',
          source: 'installed' as const,
          origin: 'bundled' as const,
          bundledVersion: '1.0.0',
          bundledAvailable: true,
          sourcePath: '/plugins/installed/fy1.platform-bilibili/1.0.0-aaaaaaaa-11111111',
          enabled: true,
          status: 'enabled' as const,
          generation: 1,
          hasBackend: true,
          hasFrontend: false,
          styles: [] as string[],
          hostState: 'running' as const,
          installedAt: 1,
          updatedAt: 1,
        },
      ],
      bundledPlugins: [
        { id: 'fy1.platform-bilibili', name: '哔哩哔哩平台插件', version: '1.0.0', dismissed: false },
      ],
    }

    const invoke = vi.fn(async (method: string) => {
      if (method === 'getPluginsState') return { ok: true, value: currentSnapshot }
      if (method === 'restoreBundledPlugins') {
        currentSnapshot = { ...currentSnapshot, registryRecovered: undefined }
        featureListener?.({ topic: 'plugins-state', data: currentSnapshot })
        return {
          ok: true,
          value: { snapshot: currentSnapshot, restored: [], skipped: ['fy1.platform-bilibili'], failed: [] },
        }
      }
      return { ok: true, value: [] }
    })
    vi.stubGlobal('streamSyncer', {
      invoke: invoke as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: (listener) => {
        featureListener = listener
        return () => { featureListener = null }
      },
    } satisfies StreamSyncerBridge)

    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    await act(async () => {
      pluginHost.start()
      await pluginHost.whenReady(500)
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    // Restorable list is empty, yet recovery banner STILL shows the unlock button!
    expect(screen.queryByRole('region', { name: '可恢复的预装插件' })).toBeNull()
    expect(screen.getByText('插件注册表已从异常备份恢复')).toBeInTheDocument()
    const unlockBtn = screen.getByRole('button', { name: '解除恢复锁定' })
    fireEvent.click(unlockBtn)

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restoreBundledPlugins', undefined)
      expect(screen.queryByText('插件注册表已从异常备份恢复')).toBeNull()
      expect(screen.getByText('已解除恢复锁定，所有预装插件均已就绪')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '导入插件包 (.fy)' })).not.toBeDisabled()
    })
  })

  it('omits toolbar host status and dormant standby badge for dormant platform plugins without marking platform failed', () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'idle',
        crashCount: 0,
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'bilibili',
            label: '哔哩哔哩',
            ownerPluginId: 'fy1.platform-bilibili',
            ownerGeneration: 0,
            source: 'plugin',
            state: 'dormant',
            domains: ['live.bilibili.com'],
            mediaHosts: ['*.hdslb.com'],
            capabilities: ['stream', 'danmaku'],
          },
        ],
        plugins: [
          {
            id: 'fy1.platform-bilibili',
            name: '哔哩哔哩平台插件',
            version: '1.0.0',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/plugins/bili',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'idle',
            crashCount: 0,
            platforms: [
              {
                id: 'bilibili',
                label: '哔哩哔哩',
                domains: ['live.bilibili.com'],
                capabilities: ['stream', 'danmaku'],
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

    expect(screen.queryByText(/宿主状态/)).toBeNull()
    expect(screen.queryByText(/待命/)).toBeNull()
    const card = screen.getByText('哔哩哔哩平台插件').closest('li')!
    expect(card).toHaveAttribute('data-host-state', 'idle')
    const platformBadge = screen.getByText('平台：哔哩哔哩')
    expect(platformBadge).not.toHaveClass('is-failed')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('filters installed plugins by name, id, platform, and capability, handles empty state, and clears on Escape without bubbling', () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'douyu',
            label: '斗鱼',
            ownerPluginId: 'fy1.platform-douyu',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['www.douyu.com'],
            mediaHosts: [],
            capabilities: ['stream', 'danmaku', 'gift'],
          },
          {
            id: 'twitch',
            label: 'Twitch',
            ownerPluginId: 'fy1.platform-twitch',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'dormant',
            domains: ['www.twitch.tv'],
            mediaHosts: [],
            capabilities: ['stream', 'search'],
          },
        ],
        plugins: [
          {
            id: 'fy1.platform-douyu',
            name: '斗鱼平台插件',
            version: '1.0.1',
            description: '支持斗鱼直播取流、弹幕与送礼',
            author: 'Fy1Sync',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/plugins/douyu',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: true,
            styles: [],
            hostState: 'running',
            platforms: [
              {
                id: 'douyu',
                label: '斗鱼',
                domains: ['www.douyu.com'],
                capabilities: ['stream', 'danmaku', 'gift'],
              },
            ],
            installedAt: 1,
            updatedAt: 1,
          },
          {
            id: 'fy1.platform-twitch',
            name: 'Twitch 平台插件',
            version: '1.0.0',
            description: '支持 Twitch 多画质取流与搜索',
            author: 'Fy1Sync',
            source: 'installed',
            origin: 'bundled',
            sourcePath: '/plugins/twitch',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: false,
            styles: [],
            hostState: 'idle',
            platforms: [
              {
                id: 'twitch',
                label: 'Twitch',
                domains: ['www.twitch.tv'],
                capabilities: ['stream', 'search'],
              },
            ],
            installedAt: 2,
            updatedAt: 2,
          },
          {
            id: 'fy1.douyu-ex-pilot',
            name: 'DouyuEx 扩展',
            version: '0.2.0',
            description: '斗鱼签到、续牌与背包估价辅助',
            author: 'Community',
            source: 'dev',
            sourcePath: '/dev/douyuex',
            enabled: true,
            status: 'enabled',
            generation: 1,
            hasBackend: true,
            hasFrontend: true,
            styles: [],
            hostState: 'running',
            installedAt: 3,
            updatedAt: 3,
          },
        ],
      })
    })

    const onParentKeyDown = vi.fn()
    render(
      <div onKeyDown={onParentKeyDown}>
        <SessionProvider session={session}>
          <PluginSettingsSection />
        </SessionProvider>
      </div>,
    )

    const installedSection = screen.getByRole('region', { name: '已安装插件' })
    const searchInput = within(installedSection).getByRole('searchbox', { name: '搜索已安装插件' })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (3)' })).toBeInTheDocument()

    // Filter by capability Chinese label (`送礼`) -> matches only official Douyu platform plugin
    fireEvent.change(searchInput, { target: { value: '送礼' } })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (1 / 3)' })).toBeInTheDocument()
    expect(within(installedSection).getByText('斗鱼平台插件')).toBeInTheDocument()
    expect(within(installedSection).queryByText('Twitch 平台插件')).toBeNull()
    expect(within(installedSection).queryByText('DouyuEx 扩展')).toBeNull()

    // Multi-token AND case-insensitive search (`官方预装 TWITCH`) -> narrows 2 bundled plugins down to Twitch only
    fireEvent.change(searchInput, { target: { value: '官方预装 TWITCH' } })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (1 / 3)' })).toBeInTheDocument()
    expect(within(installedSection).getByText('Twitch 平台插件')).toBeInTheDocument()
    expect(within(installedSection).queryByText('斗鱼平台插件')).toBeNull()

    // Filter by source tag (`开发目录`) -> matches DouyuEx dev plugin
    fireEvent.change(searchInput, { target: { value: '开发目录' } })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (1 / 3)' })).toBeInTheDocument()
    expect(within(installedSection).getByText('DouyuEx 扩展')).toBeInTheDocument()

    // Unmatched query shows empty state + clear action
    fireEvent.change(searchInput, { target: { value: '不存在的插件xyz' } })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (0 / 3)' })).toBeInTheDocument()
    expect(within(installedSection).getByRole('status')).toHaveTextContent('未找到与「不存在的插件xyz」匹配的插件')
    fireEvent.click(within(installedSection).getByRole('button', { name: '清空搜索' }))
    expect(searchInput).toHaveValue('')
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (3)' })).toBeInTheDocument()

    // Pressing Escape when non-empty clears the search query and stops propagation to parent dialog
    fireEvent.change(searchInput, { target: { value: 'douyu' } })
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (2 / 3)' })).toBeInTheDocument()
    onParentKeyDown.mockClear()
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(searchInput).toHaveValue('')
    expect(onParentKeyDown).not.toHaveBeenCalled()
    expect(within(installedSection).getByRole('heading', { name: '已安装插件 (3)' })).toBeInTheDocument()

    // Pressing Escape when already empty allows parent dialog Escape handling to work normally
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(onParentKeyDown).toHaveBeenCalledTimes(1)
  })

  it('hides plugin list search input when no plugins are installed', () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    const installedSection = screen.getByRole('region', { name: '已安装插件' })
    expect(within(installedSection).queryByRole('searchbox', { name: '搜索已安装插件' })).toBeNull()
  })
})
