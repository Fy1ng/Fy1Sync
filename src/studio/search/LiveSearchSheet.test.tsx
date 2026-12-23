import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { LiveSearchSheet } from './LiveSearchSheet'
import { apiClient } from '../../app/apiClient'
import { SessionProvider } from '../../app/SessionContext'
import type { Session } from '../../app/session'
import { pluginHost } from '../../plugins/pluginHost'
import { LoaderContext, type Loader } from '../sources'
import type { LiveSearchResponse } from '../../../electron/featureContracts'

function makeSession(): Session {
  return {
    notice: vi.fn(),
  } as unknown as Session
}

function makeLoader(loadResult = true): { loader: Loader; loadInput: ReturnType<typeof vi.fn> } {
  const loadInput = vi.fn(async () => loadResult)
  const loader: Loader = {
    state: {
      official: { busy: false, loggingIn: false, updatingTool: false, problem: null, notes: [], login: null, signedIn: false, staleBuffer: null },
      commentary: { busy: false, loggingIn: false, updatingTool: false, problem: null, notes: [], login: null, signedIn: false, staleBuffer: null },
    },
    restoring: false,
    restoreProblem: null,
    previousSources: {},
    loadInput,
    loadDescriptor: vi.fn(async () => true),
    restorePrevious: vi.fn(async () => true),
    clearProblem: vi.fn(),
    cancelLoad: vi.fn(),
    retry: vi.fn(async () => true),
    login: vi.fn(async () => {}),
    updateToolAndRetry: vi.fn(async () => {}),
    roomName: null,
    connectRoom: vi.fn(),
    disconnectRoom: vi.fn(),
  }
  return { loader, loadInput }
}

const SAMPLE_RESPONSE: LiveSearchResponse = {
  query: 'CS2',
  searchedAt: 1_700_000_000_000,
  items: [
    {
      id: 'douyu:63136',
      platform: 'douyu',
      roomId: '63136',
      displayRoom: '6657',
      url: 'https://www.douyu.com/63136',
      nickname: '玩机器',
      title: 'PGL Major 淘汰赛解说',
      category: 'CS2',
      status: 'live',
      viewerCount: 397000,
      viewerText: '39.7万',
      coverUrl: null,
      avatarUrl: null,
      relevanceRank: 0,
    },
    {
      id: 'huya:825801',
      platform: 'huya',
      roomId: '825801',
      url: 'https://www.huya.com/825801',
      nickname: '完美世界电竞频道一',
      title: '赛前预告',
      category: 'CS2',
      status: 'offline',
      viewerCount: null,
      coverUrl: null,
      avatarUrl: null,
      relevanceRank: 0,
    },
  ],
  platforms: [
    { platform: 'douyu', ok: true, count: 1 },
    { platform: 'huya', ok: true, count: 1 },
    { platform: 'bilibili', ok: true, count: 0 },
    { platform: 'twitch', ok: false, count: 0, error: 'Twitch 搜索需要可用的系统代理', errorCode: 'proxy-required' },
    { platform: 'youtube', ok: true, count: 0 },
  ],
}

describe('LiveSearchSheet', () => {
  beforeEach(() => {
    pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    pluginHost.resetForTest()
    vi.restoreAllMocks()
  })

  it('submits search explicitly, shows live and offline items by default, and filters by platform and status', async () => {
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') return { ok: true, value: SAMPLE_RESPONSE } as never
      return { ok: true, value: undefined } as never
    })

    const { loader, loadInput } = makeLoader(true)
    const onClose = vi.fn()
    const onOpenExtraStream = vi.fn(async () => true)

    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet onClose={onClose} onOpenExtraStream={onOpenExtraStream} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    const input = screen.getByRole('searchbox', { name: '搜索直播间关键词' })
    fireEvent.change(input, { target: { value: 'CS2' } })
    // Typing alone must NOT trigger upstream search requests.
    expect(featureSpy.mock.calls.filter(([m]) => m === 'searchLiveRooms')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: '搜索' }))

    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())
    expect(screen.getByText('完美世界电竞频道一')).toBeInTheDocument()
    // Non-blocking warning for failed platform appears alongside successful results.
    expect(screen.getByText(/Twitch 搜索需要可用的系统代理/)).toBeInTheDocument()

    // Filter to live-only hides offline room.
    fireEvent.click(screen.getByRole('radio', { name: '直播中 (1)' }))
    expect(screen.getByText('玩机器')).toBeInTheDocument()
    expect(screen.queryByText('完美世界电竞频道一')).not.toBeInTheDocument()

    // Switch back to all statuses, then filter by Huya platform.
    fireEvent.click(screen.getByRole('radio', { name: '全部 (2)' }))
    fireEvent.click(screen.getByRole('tab', { name: /虎牙/ }))
    expect(screen.queryByText('玩机器')).not.toBeInTheDocument()
    expect(screen.getByText('完美世界电竞频道一')).toBeInTheDocument()

    // Switch back to all and load into 画面.
    fireEvent.click(screen.getByRole('tab', { name: /全部/ }))
    const cards = screen.getAllByRole('listitem')
    fireEvent.click(within(cards[0]!).getByRole('button', { name: '载入画面' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith('official', 'https://www.douyu.com/63136'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('locks primary action when opened from 解说 and allows switching to free selection', async () => {
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') return { ok: true, value: SAMPLE_RESPONSE } as never
      return { ok: true, value: undefined } as never
    })

    const { loader, loadInput } = makeLoader(true)
    const onClose = vi.fn()

    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet targetRole="commentary" onClose={onClose} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    expect(screen.getByText('当前目标：载入到「解说」')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))

    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())
    const firstCard = screen.getAllByRole('listitem')[0]!
    expect(within(firstCard).getByRole('button', { name: '载入解说' })).toBeInTheDocument()
    expect(within(firstCard).queryByRole('button', { name: '载入画面' })).not.toBeInTheDocument()

    // Unlock to free selection shows both 载入画面 and 载入解说.
    fireEvent.click(screen.getByRole('button', { name: '切换为自由选择' }))
    expect(within(firstCard).getByRole('button', { name: '载入画面' })).toBeInTheDocument()
    expect(within(firstCard).getByRole('button', { name: '载入解说' })).toBeInTheDocument()

    fireEvent.click(within(firstCard).getByRole('button', { name: '载入解说' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith('commentary', 'https://www.douyu.com/63136'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('locks primary action to 同屏观看 when opened from extra streams popover', async () => {
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') return { ok: true, value: SAMPLE_RESPONSE } as never
      return { ok: true, value: undefined } as never
    })

    const { loader } = makeLoader(true)
    const onClose = vi.fn()
    const onOpenExtraStream = vi.fn(async () => true)

    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet targetRole="extra" onClose={onClose} onOpenExtraStream={onOpenExtraStream} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    expect(screen.getByText('当前目标：添加到「同屏观看」')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))

    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())
    const firstCard = screen.getAllByRole('listitem')[0]!
    fireEvent.click(within(firstCard).getByRole('button', { name: '同屏观看' }))
    await waitFor(() => expect(onOpenExtraStream).toHaveBeenCalledWith(SAMPLE_RESPONSE.items[0]))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('supports retrying failed platforms, incremental platform fetch, and toggling favorites', async () => {
    let savedList: Array<{ id: string; role: 'official' | 'commentary'; input: string; platform: string; label: string; savedAt: number }> = []
    const featureSpy = vi.spyOn(apiClient, 'feature').mockImplementation(async (method, args) => {
      if (method === 'listSavedRooms') return { ok: true, value: savedList } as never
      if (method === 'saveRoom') {
        const input = args as { role: 'official' | 'commentary'; input: string; platform: string; label: string }
        const created = { id: 'saved-1', ...input, savedAt: Date.now() }
        savedList = [created]
        return { ok: true, value: created } as never
      }
      if (method === 'removeSavedRoom') {
        savedList = []
        return { ok: true, value: { removed: true } } as never
      }
      if (method === 'searchLiveRooms') {
        const req = args as { query: string; platforms?: string[]; refresh?: boolean }
        if (req.refresh && req.platforms?.length === 1 && req.platforms[0] === 'twitch') {
          return {
            ok: true,
            value: {
              query: req.query,
              searchedAt: 1_700_000_005_000,
              items: [{
                id: 'twitch:eslcs',
                platform: 'twitch',
                roomId: 'eslcs',
                displayRoom: 'eslcs',
                url: 'https://www.twitch.tv/eslcs',
                nickname: 'ESLCS',
                title: 'IEM Live',
                status: 'live',
                viewerCount: 42000,
                coverUrl: null,
                avatarUrl: null,
                relevanceRank: 0,
              }],
              platforms: [{ platform: 'twitch', ok: true, count: 1 }],
            },
          } as never
        }
        return { ok: true, value: SAMPLE_RESPONSE } as never
      }
      return { ok: true, value: undefined } as never
    })

    const { loader } = makeLoader(true)
    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet onClose={vi.fn()} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())

    // Retry failed Twitch platform merges new Twitch result while preserving Douyu/Huya.
    fireEvent.click(screen.getByRole('button', { name: '重试受限平台' }))
    await waitFor(() => expect(screen.getByText('ESLCS')).toBeInTheDocument())
    expect(screen.getByText('玩机器')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试受限平台' })).not.toBeInTheDocument()

    // Save to favorites and then unsave.
    const starBtn = screen.getByRole('button', { name: '收藏 玩机器' })
    fireEvent.click(starBtn)
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏 玩机器' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '取消收藏 玩机器' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏 玩机器' })).toBeInTheDocument())

    expect(featureSpy).toHaveBeenCalledWith('saveRoom', expect.objectContaining({
      platform: 'douyu',
      input: 'https://www.douyu.com/63136',
      label: '玩机器',
    }))
  })

  it('preserves in-flight single-platform results when switching to 全部 mid-flight', async () => {
    let resolveDouyu!: (value: { ok: true; value: LiveSearchResponse }) => void
    let resolveRest!: (value: { ok: true; value: LiveSearchResponse }) => void
    vi.spyOn(apiClient, 'feature').mockImplementation((method, args) => {
      if (method === 'listSavedRooms') return Promise.resolve({ ok: true, value: [] }) as never
      if (method === 'searchLiveRooms') {
        const req = args as { platforms?: string[] }
        if (req.platforms?.length === 1 && req.platforms[0] === 'douyu') {
          return new Promise(resolve => { resolveDouyu = resolve }) as never
        }
        return new Promise(resolve => { resolveRest = resolve }) as never
      }
      return Promise.resolve({ ok: true, value: undefined }) as never
    })

    const { loader } = makeLoader(true)
    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet onClose={vi.fn()} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    // Pick Douyu first and submit.
    fireEvent.click(screen.getByRole('tab', { name: '斗鱼' }))
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))

    // Before Douyu returns, switch to 全部 to trigger the remaining 4 platforms.
    fireEvent.click(screen.getByRole('tab', { name: /全部/ }))

    // Resolve the remaining 4 platforms first, then Douyu settles afterwards.
    resolveRest({
      ok: true,
      value: {
        query: 'CS2',
        searchedAt: 2,
        items: [SAMPLE_RESPONSE.items[1]!],
        platforms: [
          { platform: 'huya', ok: true, count: 1 },
          { platform: 'bilibili', ok: true, count: 0 },
          { platform: 'twitch', ok: true, count: 0 },
          { platform: 'youtube', ok: true, count: 0 },
        ],
      },
    })
    await waitFor(() => expect(screen.getByText('完美世界电竞频道一')).toBeInTheDocument())

    resolveDouyu({
      ok: true,
      value: {
        query: 'CS2',
        searchedAt: 3,
        items: [SAMPLE_RESPONSE.items[0]!],
        platforms: [{ platform: 'douyu', ok: true, count: 1 }],
      },
    })
    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())
    expect(screen.getByText('完美世界电竞频道一')).toBeInTheDocument()
  })

  it('prevents duplicate extra-stream submission for the same card while another card is also in flight', async () => {
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') return { ok: true, value: SAMPLE_RESPONSE } as never
      return { ok: true, value: undefined } as never
    })

    const submitted: string[] = []
    const resolvers: Array<(ok: boolean) => void> = []
    const onOpenExtraStream = vi.fn((item) => {
      submitted.push(item.id)
      return new Promise<boolean>(resolve => { resolvers.push(resolve) })
    })

    const { loader } = makeLoader(true)
    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet targetRole="extra" onClose={vi.fn()} onOpenExtraStream={onOpenExtraStream} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(screen.getByText('玩机器')).toBeInTheDocument())

    const [cardA, cardB] = screen.getAllByRole('listitem')
    const btnA = within(cardA!).getByRole('button', { name: '同屏观看' })
    const btnB = within(cardB!).getByRole('button', { name: '同屏观看' })

    fireEvent.click(btnA)
    fireEvent.click(btnB)
    // Card A must stay disabled even after Card B starts opening.
    expect(btnA).toBeDisabled()
    expect(btnB).toBeDisabled()
    fireEvent.click(btnA)
    expect(submitted).toEqual(['douyu:63136', 'huya:825801'])

    resolvers.forEach(resolve => resolve(false))
    await waitFor(() => expect(btnA).not.toBeDisabled())
  })

  it('[Track4] derives searchable platforms dynamically from pluginHost: hides disabled Twitch, resets active filter, updates hint, supports 7th search plugin, and handles 0 search plugins cleanly', async () => {
    const makeEntry = (id: string, label: string, caps: readonly ('stream' | 'search')[], state: 'dormant' | 'ready' | 'missing' = 'dormant') => ({
      id,
      label,
      ownerPluginId: state === 'missing' ? null : `fy1.platform-${id}`,
      ownerGeneration: state === 'missing' ? null : 0,
      source: state === 'missing' ? 'builtin' as const : 'plugin' as const,
      state,
      domains: [],
      mediaHosts: [],
      capabilities: state === 'missing' ? [] : [...caps],
    })

    // 1. Start in pure-core with all 5 search plugins enabled + douyin (non-search) + ytdlp-generic (non-search).
    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      builtinPlatformsEnabled: false,
      platforms: [
        makeEntry('douyu', '斗鱼', ['stream', 'search']),
        makeEntry('huya', '虎牙', ['stream', 'search']),
        makeEntry('bilibili', '哔哩哔哩', ['stream', 'search']),
        makeEntry('douyin', '抖音', ['stream']),
        makeEntry('twitch', 'Twitch', ['stream', 'search']),
        makeEntry('youtube', 'YouTube', ['stream', 'search']),
        { ...makeEntry('ytdlp-generic', '通用取流', ['stream']), isFallback: true },
      ],
    })

    const searchPayloads: Array<{ query: string; platforms?: string[] }> = []
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method, args) => {
      if (method === 'listSavedRooms') return { ok: true, value: [] } as never
      if (method === 'searchLiveRooms') {
        const req = args as { query: string; platforms?: string[] }
        searchPayloads.push(req)
        const platforms = req.platforms ?? []
        const items = platforms.includes('mocktv')
          ? [{
              id: 'mocktv:room99',
              platform: 'mocktv',
              roomId: 'room99',
              url: 'https://mocktv.example/room99',
              nickname: 'MockCaster',
              title: 'MockTV 赛事直播',
              status: 'live' as const,
              viewerCount: 8800,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            }]
          : []
        return {
          ok: true,
          value: {
            query: req.query,
            searchedAt: 1_700_000_000_000,
            items,
            platforms: platforms.map(p => ({ platform: p, ok: true, count: p === 'mocktv' ? 1 : 0 })),
          },
        } as never
      }
      return { ok: true, value: undefined } as never
    })

    const openSettings = vi.fn()
    const onClose = vi.fn()
    const { loader } = makeLoader(true)
    loader.openSettings = openSettings

    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet onClose={onClose} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    // Select Twitch tab before disabling Twitch.
    const twitchTab = screen.getByRole('tab', { name: 'Twitch' })
    fireEvent.click(twitchTab)
    expect(twitchTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: '抖音' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '通用取流' })).toBeNull()

    // 2. Disable Twitch live -> tab disappears, filter auto-resets to 'all', hint drops Twitch, "全部" query omits Twitch!
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'idle',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makeEntry('douyu', '斗鱼', ['stream', 'search']),
          makeEntry('huya', '虎牙', ['stream', 'search']),
          makeEntry('bilibili', '哔哩哔哩', ['stream', 'search']),
          makeEntry('twitch', 'Twitch', [], 'missing'),
          makeEntry('youtube', 'YouTube', ['stream', 'search']),
        ],
      })
    })
    expect(screen.queryByRole('tab', { name: 'Twitch' })).toBeNull()
    expect(screen.getByRole('tab', { name: /^全部/ })).toHaveAttribute('aria-selected', 'true')
    const idleHint = document.querySelector('.search-idle-hint')?.textContent ?? ''
    expect(idleHint).not.toContain('Twitch')
    expect(idleHint).toContain('斗鱼')
    expect(idleHint).toContain('YouTube')

    const input = screen.getByRole('searchbox', { name: '搜索直播间关键词' })
    fireEvent.change(input, { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(searchPayloads).toHaveLength(1))
    expect(searchPayloads[0]?.platforms).toEqual(['douyu', 'huya', 'bilibili', 'youtube'])
    expect(screen.queryByText(/尚未安装或启用/)).toBeNull()

    // 3. Add a 7th search-capable plugin (`mocktv`, label `MockTV`) -> tab appears dynamically, search queries it, and result card renders its label!
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makeEntry('douyu', '斗鱼', ['stream', 'search']),
          makeEntry('huya', '虎牙', ['stream', 'search']),
          makeEntry('bilibili', '哔哩哔哩', ['stream', 'search']),
          makeEntry('youtube', 'YouTube', ['stream', 'search']),
          makeEntry('mocktv', 'MockTV', ['stream', 'search'], 'ready'),
        ],
      })
    })
    expect(screen.getByRole('tab', { name: 'MockTV' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'MockTV' }))
    await waitFor(() => expect(screen.getByText('MockCaster')).toBeInTheDocument())
    expect(screen.getAllByText('MockTV').length).toBeGreaterThanOrEqual(2) // tab + card badge

    // 4. Disable ALL search plugins (e.g. safeMode / pure-core with 0 search plugins) -> clean empty guidance + disabled submit + Settings navigation!
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: true,
        hostState: 'idle',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makeEntry('douyu', '斗鱼', [], 'missing'),
          makeEntry('huya', '虎牙', [], 'missing'),
          makeEntry('bilibili', '哔哩哔哩', [], 'missing'),
          makeEntry('twitch', 'Twitch', [], 'missing'),
          makeEntry('youtube', 'YouTube', [], 'missing'),
        ],
      })
    })
    const callsBeforeBlockedSubmit = searchPayloads.length
    expect(screen.getByText(/当前未启用任何支持直播搜索的平台插件/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '搜索' })).toBeDisabled()
    fireEvent.submit(input.closest('form')!)
    expect(searchPayloads).toHaveLength(callsBeforeBlockedSubmit)

    fireEvent.click(screen.getByRole('button', { name: '前往「设置 > 插件」' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(openSettings).toHaveBeenCalledWith({ section: 'plugins', pluginId: '__manage__' })
  })

  it('[Track4-R1-NB1] evicts cached results/state and drops stale in-flight responses when a search platform is disabled and re-enabled, while preserving normal dormant->ready boot wakes', async () => {
    const makePluginEntry = (
      id: string,
      label: string,
      state: 'dormant' | 'activating' | 'ready' | 'missing',
      gen: number | null,
      ownerPluginId: string | null = `fy1.platform-${id}`,
    ) => ({
      id,
      label,
      ownerPluginId: state === 'missing' ? null : ownerPluginId,
      ownerGeneration: state === 'missing' ? null : gen,
      source: state === 'missing' ? 'builtin' as const : 'plugin' as const,
      state,
      domains: [],
      mediaHosts: [],
      capabilities: state === 'missing' ? [] : ['stream' as const, 'search' as const],
    })

    pluginHost.applyRuntimeSnapshot({
      safeMode: false,
      hostState: 'idle',
      crashCount: 0,
      plugins: [],
      builtinPlatformsEnabled: false,
      platforms: [
        makePluginEntry('douyu', '斗鱼', 'dormant', 0),
        makePluginEntry('twitch', 'Twitch', 'dormant', 0),
      ],
    })

    let callSeq = 0
    let resolveFirstWake!: (value: { ok: true; value: LiveSearchResponse }) => void
    let resolveInFlightBeforeDisable!: (value: { ok: true; value: LiveSearchResponse }) => void
    const searchCalls: Array<{ platforms?: string[]; refresh?: boolean }> = []

    vi.spyOn(apiClient, 'feature').mockImplementation((method, args) => {
      if (method === 'listSavedRooms') return Promise.resolve({ ok: true, value: [] }) as never
      if (method === 'searchLiveRooms') {
        const req = args as { query: string; platforms?: string[]; refresh?: boolean }
        searchCalls.push({ platforms: req.platforms, refresh: req.refresh })
        callSeq += 1
        if (callSeq === 1) {
          return new Promise(resolve => { resolveFirstWake = resolve }) as never
        }
        if (callSeq === 2) {
          return new Promise(resolve => { resolveInFlightBeforeDisable = resolve }) as never
        }
        return Promise.resolve({
          ok: true,
          value: {
            query: req.query,
            searchedAt: 3,
            items: [{
              id: 'twitch:fresh',
              platform: 'twitch',
              roomId: 'fresh',
              url: 'https://www.twitch.tv/fresh',
              nickname: 'TwitchFreshStreamer',
              title: 'Fresh Live',
              status: 'live',
              viewerCount: 9999,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            }],
            platforms: [{ platform: 'twitch', ok: true, count: 1 }],
          },
        }) as never
      }
      return Promise.resolve({ ok: true, value: undefined }) as never
    })

    const { loader } = makeLoader(true)
    render(
      <SessionProvider session={makeSession()}>
        <LoaderContext.Provider value={loader}>
          <LiveSearchSheet onClose={vi.fn()} />
        </LoaderContext.Provider>
      </SessionProvider>,
    )

    // 1. Submit initial search while both plugins are dormant -> boot wake (dormant gen 0 -> activating gen 1 -> ready gen 1) MUST NOT drop the response!
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索直播间关键词' }), { target: { value: 'CS2' } })
    fireEvent.click(screen.getByRole('button', { name: '搜索' }))
    expect(searchCalls).toHaveLength(1)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makePluginEntry('douyu', '斗鱼', 'activating', 1),
          makePluginEntry('twitch', 'Twitch', 'ready', 1),
        ],
      })
    })
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makePluginEntry('douyu', '斗鱼', 'ready', 1),
          makePluginEntry('twitch', 'Twitch', 'ready', 1),
        ],
      })
    })

    await act(async () => {
      resolveFirstWake({
        ok: true,
        value: {
          query: 'CS2',
          searchedAt: 1,
          items: [
            {
              id: 'douyu:6657',
              platform: 'douyu',
              roomId: '6657',
              url: 'https://www.douyu.com/6657',
              nickname: 'DouyuKeeper',
              title: 'Douyu Live',
              status: 'live',
              viewerCount: 5000,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            },
            {
              id: 'twitch:old',
              platform: 'twitch',
              roomId: 'old',
              url: 'https://www.twitch.tv/old',
              nickname: 'TwitchOldStreamer',
              title: 'Old Live',
              status: 'live',
              viewerCount: 4000,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            },
          ],
          platforms: [
            { platform: 'douyu', ok: true, count: 1 },
            { platform: 'twitch', ok: true, count: 1 },
          ],
        },
      })
    })
    await waitFor(() => expect(screen.getByText('DouyuKeeper')).toBeInTheDocument())
    expect(screen.getByText('TwitchOldStreamer')).toBeInTheDocument()

    // 2. Start a refresh (in-flight request #2), then DISABLE Twitch before request #2 settles.
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    expect(searchCalls).toHaveLength(2)

    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makePluginEntry('douyu', '斗鱼', 'ready', 1),
          makePluginEntry('twitch', 'Twitch', 'missing', null),
        ],
      })
    })
    expect(screen.queryByText('TwitchOldStreamer')).toBeNull()

    // Stale in-flight response from BEFORE Twitch was disabled settles now -> Twitch portion MUST be dropped while Douyu succeeds!
    await act(async () => {
      resolveInFlightBeforeDisable({
        ok: true,
        value: {
          query: 'CS2',
          searchedAt: 2,
          items: [
            {
              id: 'douyu:6657',
              platform: 'douyu',
              roomId: '6657',
              url: 'https://www.douyu.com/6657',
              nickname: 'DouyuKeeper',
              title: 'Douyu Live',
              status: 'live',
              viewerCount: 5000,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            },
            {
              id: 'twitch:stale-inflight',
              platform: 'twitch',
              roomId: 'stale',
              url: 'https://www.twitch.tv/stale',
              nickname: 'TwitchStaleInFlight',
              title: 'Stale',
              status: 'live',
              viewerCount: 100,
              coverUrl: null,
              avatarUrl: null,
              relevanceRank: 0,
            },
          ],
          platforms: [
            { platform: 'douyu', ok: true, count: 1 },
            { platform: 'twitch', ok: true, count: 1 },
          ],
        },
      })
    })
    await waitFor(() => expect(screen.getByText('DouyuKeeper')).toBeInTheDocument())

    // 3. Re-enable Twitch -> neither old nor stale in-flight Twitch results may reappear, AND clicking Twitch tab fetches fresh results!
    act(() => {
      pluginHost.applyRuntimeSnapshot({
        safeMode: false,
        hostState: 'running',
        crashCount: 0,
        plugins: [],
        builtinPlatformsEnabled: false,
        platforms: [
          makePluginEntry('douyu', '斗鱼', 'ready', 1),
          makePluginEntry('twitch', 'Twitch', 'dormant', 0),
        ],
      })
    })
    expect(screen.queryByText('TwitchOldStreamer')).toBeNull()
    expect(screen.queryByText('TwitchStaleInFlight')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'Twitch' }))
    await waitFor(() => expect(searchCalls).toHaveLength(3))
    expect(searchCalls[2]?.platforms).toEqual(['twitch'])
    expect(await screen.findByText('TwitchFreshStreamer')).toBeInTheDocument()
  })
})
