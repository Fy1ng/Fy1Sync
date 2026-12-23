import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { PluginFrontendContext, PluginRuntimeSnapshot, PluginSummary } from '../../packages/plugin-sdk'
import { forgetAll } from '../app/remembered'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { PluginSettingsSection } from '../studio/plugins/PluginSettingsSection'
import { PluginErrorBoundary } from './PluginErrorBoundary'
import { getDynamicPlatformLabels, pluginHost, RendererPluginHost } from './pluginHost'

const sessions: Session[] = []

function makeSummary(overrides: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id: 'fy1.test-ui',
    name: 'Test UI Plugin',
    version: '1.0.0',
    source: 'dev',
    sourcePath: '/fixture/test-ui',
    enabled: true,
    status: 'enabled',
    generation: 1,
    hasBackend: false,
    hasFrontend: true,
    frontendEntry: 'frontend.mjs',
    styles: ['styles.css'],
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeSnapshot(plugins: PluginSummary[], hostState: PluginRuntimeSnapshot['hostState'] = 'running'): PluginRuntimeSnapshot {
  return { safeMode: false, hostState, crashCount: 0, plugins }
}

beforeEach(() => {
  forgetAll()
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'listDouyuAccounts') return { ok: true, value: { revision: 1, activeAccountId: null, accounts: [] } }
      if (method === 'getDouyuTasks') return { ok: true, value: { activeAccountId: null, currentRoom: null, retainedRooms: [], tasks: [], runtime: { foreground: true, locked: false, suspended: false } } }
      return { ok: true, value: {} }
    }) as unknown as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeDouyuAccounts: () => () => {},
    subscribeDouyuTasks: () => () => {},
    subscribeFeatures: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  act(() => {
    pluginHost.applyRuntimeSnapshot(makeSnapshot([], 'idle'))
  })
  forgetAll()
  vi.unstubAllGlobals()
  document.querySelectorAll('link[data-fy1-plugin]').forEach(el => el.remove())
})

describe('RendererPluginHost', () => {
  it('rejects stale-generation dynamic imports and cleans up CSS links on disable', async () => {
    const host = new RendererPluginHost()
    let resolveGen1!: (mod: unknown) => void
    let gen1Activated = false
    let gen2Activated = false

    host.setImporter((url: string) => {
      if (url.includes('/1/')) {
        return new Promise((resolve) => { resolveGen1 = resolve })
      }
      return Promise.resolve({
        activate(ctx: PluginFrontendContext) {
          gen2Activated = true
          ctx.slots.registerSettingsSection({ id: 'gen2-sec', label: 'Gen 2 Section', render: () => <div>gen2</div> })
        },
      })
    })

    // Start loading gen 1, then supersede immediately with gen 2 before gen 1 resolves.
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 1 })]))
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 2 })]))

    await waitFor(() => expect(gen2Activated).toBe(true))
    expect(host.getSnapshot().settingsSections.map(s => s.contribution.id)).toEqual(['gen2-sec'])
    expect(document.querySelectorAll('link[data-fy1-plugin="fy1.test-ui"]')).toHaveLength(1)

    // Now gen 1 resolves late -> MUST be discarded without calling activate or clobbering gen 2!
    resolveGen1({
      activate(ctx: PluginFrontendContext) {
        gen1Activated = true
        ctx.slots.registerSettingsSection({ id: 'stale-gen1', label: 'Stale', render: () => <div>stale</div> })
      },
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(gen1Activated).toBe(false)
    expect(host.getSnapshot().settingsSections.map(s => s.contribution.id)).toEqual(['gen2-sec'])

    // Disabling plugin removes both its slots and its injected stylesheet <link>.
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 2, enabled: false, status: 'disabled' })]))
    expect(host.getSnapshot().settingsSections).toEqual([])
    expect(document.querySelectorAll('link[data-fy1-plugin="fy1.test-ui"]')).toHaveLength(0)
  })

  it('preserves active unified plugin tab across transient hot reload, toggles per-plugin dock button, and falls back on uninstall', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    let releaseGen2!: (mod: unknown) => void
    pluginHost.setImporter((url: string) => {
      if (url.includes('/1/')) {
        return Promise.resolve({
          activate(ctx: PluginFrontendContext) {
            ctx.slots.registerSettingsSection({
              id: 'pilot-main',
              label: '试点插件',
              render: () => <div>插件页 V1</div>,
            })
            ctx.slots.registerPlayerDockAction({
              id: 'pilot-btn',
              label: '试点按钮',
              description: '测试底栏按钮',
              renderButton: () => <button type="button">btn</button>,
              renderPanel: () => null,
            })
          },
        })
      }
      return new Promise((resolve) => { releaseGen2 = resolve })
    })

    await act(async () => {
      pluginHost.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 1, styles: [] })]))
      await Promise.resolve()
    })

    render(
      <SessionProvider session={session}>
        <PluginSettingsSection />
      </SessionProvider>,
    )

    // Switch to plugin tab inside unified 设置 -> 插件.
    fireEvent.click(await screen.findByRole('tab', { name: '试点插件' }))
    expect(await screen.findByText('插件页 V1')).toBeInTheDocument()

    // Per-plugin dock button visibility switch updates global dockLayout.hidden.
    const dockSwitch = screen.getByRole('switch', { name: /试点按钮/ })
    expect(dockSwitch).toBeChecked()
    await act(async () => { fireEvent.click(dockSwitch) })
    expect(session.snapshot.settings.dockLayout.hidden).toContain('plugin:fy1.test-ui:pilot-btn')

    // Trigger hot reload (gen 1 -> gen 2 pending): holds reload placeholder instead of snapping back to 插件管理!
    act(() => {
      pluginHost.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 2, styles: [] })]))
    })
    expect(await screen.findByText('插件热重载中…')).toBeInTheDocument()

    // Complete gen 2 import: exact plugin tab restores with V2 content!
    await act(async () => {
      releaseGen2({
        activate(ctx: PluginFrontendContext) {
          ctx.slots.registerSettingsSection({
            id: 'pilot-main',
            label: '试点插件',
            render: () => <div>插件页 V2</div>,
          })
        },
      })
      await Promise.resolve()
    })
    expect(await screen.findByText('插件页 V2')).toBeInTheDocument()

    // Uninstall plugin -> gracefully falls back to 插件管理 tab.
    act(() => {
      pluginHost.applyRuntimeSnapshot(makeSnapshot([], 'idle'))
    })
    expect(screen.queryByRole('tab', { name: '试点插件' })).toBeNull()
    expect(await screen.findByRole('tab', { name: '插件管理' })).toHaveAttribute('aria-selected', 'true')
  })

  it('stages followingProviders until async activate completes and revokes stale registrations if disabled mid-activation', async () => {
    const host = new RendererPluginHost()
    let releaseSlowActivate!: () => void
    host.setImporter((url: string) => {
      if (url.includes('/1/')) {
        return Promise.resolve({
          async activate(ctx: PluginFrontendContext) {
            ctx.slots.registerFollowingProvider({
              id: 'slow-following',
              platform: 'bilibili',
              label: '慢插件',
              readFollowing: async () => ({ providerId: 'slow-following', platform: 'bilibili', checkedAt: 1, coverage: 'all-pages', channels: [] }),
            })
            await new Promise<void>(resolve => { releaseSlowActivate = resolve })
          },
        })
      }
      return Promise.resolve({
        activate(ctx: PluginFrontendContext) {
          ctx.slots.registerFollowingProvider({
            id: 'live-following',
            platform: 'bilibili',
            label: '正常关注插件',
            replacesBuiltin: true,
            readFollowing: async () => ({ providerId: 'live-following', platform: 'bilibili', checkedAt: 2, coverage: 'all-pages', channels: [] }),
          })
        },
      })
    })

    // Start gen 1 whose activate() stays pending, then disable BEFORE activate resolves.
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 1, styles: [] })]))
    await waitFor(() => expect(releaseSlowActivate).toBeTypeOf('function'))
    // Staged registration must NOT leak before activate() settles.
    expect(host.getSnapshot().followingProviders).toEqual([])
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 1, enabled: false, status: 'disabled', styles: [] })]))
    releaseSlowActivate()
    await Promise.resolve()
    await Promise.resolve()
    expect(host.getSnapshot().followingProviders).toEqual([])

    // Enable gen 2 -> provider activates cleanly and is removed upon disable.
    host.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 2, styles: [] })]))
    await waitFor(() => expect(host.getSnapshot().followingProviders).toHaveLength(1))
    expect(host.getSnapshot().followingProviders[0]?.contribution.id).toBe('live-following')
    host.applyRuntimeSnapshot(makeSnapshot([], 'idle'))
    expect(host.getSnapshot().followingProviders).toEqual([])
  })

  it('exposes platforms catalog, builtinPlatformsEnabled flag, and dynamic label map on snapshot', () => {
    const host = new RendererPluginHost()
    expect(host.getSnapshot().platforms).toEqual([])
    expect(host.getSnapshot().builtinPlatformsEnabled).toBe(false)
    expect(getDynamicPlatformLabels(host.getSnapshot())).toEqual({})

    host.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'running',
      crashCount: 0,
      plugins: [],
      builtinPlatformsEnabled: true,
      platforms: [],
    })
    expect(host.getSnapshot().builtinPlatformsEnabled).toBe(true)

    host.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'running',
      crashCount: 0,
      plugins: [],
      builtinPlatformsEnabled: false,
      platforms: [
        {
          id: 'mocktv',
          label: 'MockTV',
          ownerPluginId: 'fy1.mocktv',
          ownerGeneration: 1,
          source: 'plugin',
          state: 'ready',
          domains: ['live.mocktv.example'],
          mediaHosts: ['*.cdn.mocktv.example'],
          capabilities: ['stream', 'danmaku'],
        },
        {
          id: 'youtube',
          label: 'YouTube',
          ownerPluginId: null,
          ownerGeneration: null,
          source: 'plugin',
          state: 'missing',
          domains: ['youtube.com'],
          mediaHosts: [],
          capabilities: [],
        },
      ],
    })

    const snap = host.getSnapshot()
    expect(snap.builtinPlatformsEnabled).toBe(false)
    expect(snap.platforms).toHaveLength(2)
    expect(snap.platforms[0]?.id).toBe('mocktv')
    expect(getDynamicPlatformLabels(snap)).toEqual({
      mocktv: 'MockTV',
      youtube: 'YouTube',
    })
    expect(snap.initialized).toBe(true)
  })

  it('tracks initialized state and resolves whenReady() once initial getPluginsState settles or on bounded timeout', async () => {
    let resolveState!: (value: unknown) => void
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn((method: string) => {
        if (method === 'getPluginsState') {
          return new Promise((resolve) => { resolveState = resolve })
        }
        throw new Error(`Unexpected bridge call: ${method}`)
      }) as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeDouyuAccounts: () => () => {},
      subscribeDouyuTasks: () => () => {},
      subscribeFeatures: () => () => {},
    } satisfies StreamSyncerBridge)

    const host = new RendererPluginHost()
    expect(host.getSnapshot().initialized).toBe(false)
    expect(host.hasPendingInit()).toBe(false)

    host.start()
    expect(host.hasPendingInit()).toBe(true)

    const readyPromise = host.whenReady(500)
    resolveState({
      ok: true,
      value: {
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          {
            id: 'mocktv',
            label: 'MockTV',
            ownerPluginId: 'fy1.mocktv',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['live.mocktv.example'],
            mediaHosts: [],
            capabilities: ['stream'],
          },
        ],
      },
    })

    const snap = await readyPromise
    expect(snap.initialized).toBe(true)
    expect(host.hasPendingInit()).toBe(false)
    expect(snap.builtinPlatformsEnabled).toBe(false)
    expect(snap.platforms.map(p => p.id)).toEqual(['mocktv'])

    // Timeout fallback when bridge hangs must resolve cleanly without throwing.
    vi.stubGlobal('streamSyncer', {
      invoke: vi.fn(() => new Promise(() => {})) as unknown as StreamSyncerBridge['invoke'],
      subscribeDanmaku: () => () => {},
      subscribeFeatures: () => () => {},
    } satisfies StreamSyncerBridge)
    const slowHost = new RendererPluginHost()
    const timedOut = await slowHost.whenReady(20)
    expect(timedOut.initialized).toBe(false)
    expect(timedOut.platforms).toEqual([])
  })
})

describe('PluginErrorBoundary', () => {
  it('isolates render errors from external plugin UI and resets on generation bump', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let shouldThrow = true
      function FlakyPlugin(): React.ReactNode {
        if (shouldThrow) throw new Error('plugin exploded')
        return <div>recovered ok</div>
      }

      const view = render(
        <div>
          <span>Host Shell Alive</span>
          <PluginErrorBoundary pluginId="fy1.flaky" generation={1} label="故障插件">
            <FlakyPlugin />
          </PluginErrorBoundary>
        </div>,
      )
      expect(screen.getByText('Host Shell Alive')).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('故障插件')
      expect(screen.getByRole('alert')).toHaveTextContent('plugin exploded')

      shouldThrow = false
      view.rerender(
        <div>
          <span>Host Shell Alive</span>
          <PluginErrorBoundary pluginId="fy1.flaky" generation={2} label="故障插件">
            <FlakyPlugin />
          </PluginErrorBoundary>
        </div>,
      )
      expect(screen.getByText('recovered ok')).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })
})
