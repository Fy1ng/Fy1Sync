import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { PluginFrontendContext, PluginRuntimeSnapshot, PluginSummary } from '../../packages/plugin-sdk'
import { forgetAll } from '../app/remembered'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { DouyuDesk } from '../studio/douyu/DouyuDesk'
import { PluginErrorBoundary } from './PluginErrorBoundary'
import { pluginHost, RendererPluginHost } from './pluginHost'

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

  it('preserves active DouyuDesk plugin sub-tab across transient hot reload and falls back on uninstall', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)

    let releaseGen2!: (mod: unknown) => void
    pluginHost.setImporter((url: string) => {
      if (url.includes('/1/')) {
        return Promise.resolve({
          activate(ctx: PluginFrontendContext) {
            ctx.slots.registerAccountSubTab({
              platform: 'douyu',
              id: 'pilot-bag',
              label: '试点背包',
              render: () => <div>背包 V1</div>,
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
        <DouyuDesk onWatch={() => {}} />
      </SessionProvider>,
    )

    // Switch to plugin tab.
    fireEvent.click(await screen.findByRole('tab', { name: '试点背包' }))
    expect(await screen.findByText('背包 V1')).toBeInTheDocument()

    // Trigger hot reload (gen 1 -> gen 2 pending): DouyuDesk holds the tab placeholder instead of snapping back to 账号!
    act(() => {
      pluginHost.applyRuntimeSnapshot(makeSnapshot([makeSummary({ generation: 2, styles: [] })]))
    })
    expect(await screen.findByText('插件热重载中…')).toBeInTheDocument()

    // Complete gen 2 import: exact plugin tab restores with V2 content!
    await act(async () => {
      releaseGen2({
        activate(ctx: PluginFrontendContext) {
          ctx.slots.registerAccountSubTab({
            platform: 'douyu',
            id: 'pilot-bag',
            label: '试点背包',
            render: () => <div>背包 V2</div>,
          })
        },
      })
      await Promise.resolve()
    })
    expect(await screen.findByText('背包 V2')).toBeInTheDocument()

    // Uninstall plugin -> gracefully falls back to 账号 tab.
    act(() => {
      pluginHost.applyRuntimeSnapshot(makeSnapshot([], 'idle'))
    })
    expect(screen.queryByRole('tab', { name: '试点背包' })).toBeNull()
    expect(await screen.findByRole('tab', { name: '账号' })).toHaveAttribute('aria-selected', 'true')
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
