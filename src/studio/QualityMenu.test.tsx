import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamSyncerBridge } from '../../electron/contracts'
import { apiClient } from '../app/apiClient'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { notifyLoginStateChanged } from '../core/loginEvents'
import { describeLevels } from '../media/quality'
import { pluginHost } from '../plugins/pluginHost'
import { primeMediaElement } from '../test/setup'
import { QualityMenu, deriveQualityDowngradeNotice, qualityCodecTags } from './QualityMenu'
import { refreshLoginStatus } from './login/status'
import { SourceLoaderProvider, useSourceLoader } from './sources'
import { Studio } from './Studio'

const sessions: Session[] = []
let douyuLoggedIn = false
let bilibiliLoggedIn = false
let youtubeLoggedIn = false

function makeSession(): Session {
  const session = new Session({ createSampler: () => null })
  sessions.push(session)
  return session
}

beforeEach(() => {
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  douyuLoggedIn = false
  bilibiliLoggedIn = false
  youtubeLoggedIn = false
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string) => {
      if (method === 'loginStatus') {
        return {
          ok: true,
          value: {
            douyu: { loggedIn: douyuLoggedIn },
            youtube: { loggedIn: youtubeLoggedIn },
            twitch: { loggedIn: false },
            bilibili: { loggedIn: bilibiliLoggedIn },
            huya: { loggedIn: false },
            douyin: { loggedIn: false },
          },
        }
      }
      if (method === 'getToolsStatus') return { ok: true, value: { tools: [], fixturesAvailable: false } }
      if (method === 'getEmbeddedLogin') return { ok: true, value: null }
      return { ok: true, value: { presets: [] } }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  cleanup()
  pluginHost.resetForTest()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('QualityMenu and dock quality feedback', () => {
  it('disables login-gated Douyu and Bilibili options when signed out and unlocks them on sign-in', async () => {
    const session = makeSession()
    const changeSpy = vi.spyOn(session, 'changeSourceQuality').mockResolvedValue(undefined)
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: '6829849',
      label: '斗鱼 6829849',
      loop: false,
      viaProxy: false,
      platform: 'douyu',
      sourceQuality: '4',
      sourceQualities: [
        { id: '0', label: '原画1080P60', requiresLogin: true },
        { id: '4', label: '蓝光4M' },
        { id: '3', label: '超清' },
      ],
    })
    await session.loadSource('commentary', {
      kind: 'hls',
      url: 'app://app/buffer/commentary/index.m3u8',
      input: 'https://live.bilibili.com/6',
      label: '哔哩哔哩直播 · 6',
      loop: false,
      viaProxy: false,
      platform: 'bilibili',
      sourceQuality: '250',
      sourceQualities: [
        { id: '10000', label: '原画', requiresLogin: true },
        { id: '400', label: '蓝光', requiresLogin: true },
        { id: '250', label: '超清' },
        { id: '150', label: '高清', requiresLogin: true },
      ],
    })
    session.flush()

    render(<StrictMode><SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider></StrictMode>)

    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const officialDialog = screen.getByRole('dialog', { name: '画面清晰度' })
    const officialItems = within(officialDialog).getAllByRole('menuitemradio')
    expect(officialItems[0]).toBeDisabled()
    expect(officialItems[0]).toHaveTextContent('原画1080P60')
    expect(officialItems[0]).toHaveTextContent('需登录')
    expect(officialItems[1]).toBeEnabled()
    expect(officialItems[2]).toBeEnabled()
    fireEvent.click(officialItems[0]!)
    expect(changeSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '解说清晰度' }))
    const commentaryDialog = screen.getByRole('dialog', { name: '解说清晰度' })
    const commentaryItems = within(commentaryDialog).getAllByRole('menuitemradio')
    expect(commentaryItems.map((item) => (item as HTMLButtonElement).disabled)).toEqual([true, true, false, true])

    douyuLoggedIn = true
    bilibiliLoggedIn = true
    act(() => notifyLoginStateChanged(['douyu', 'bilibili'], 'login'))

    await waitFor(() => {
      const unlocked = within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!
      expect(unlocked).toBeEnabled()
      expect(unlocked).not.toHaveTextContent('需登录')
    })
    const unlockedBilibili = within(screen.getByRole('dialog', { name: '解说清晰度' })).getAllByRole('menuitemradio')
    expect(unlockedBilibili.every((item) => !(item as HTMLButtonElement).disabled)).toBe(true)
    fireEvent.click(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!)
    expect(changeSpy).toHaveBeenCalledWith('official', '0')
  })

  it('keeps unsupported Huya HDR visible while allowing supported SDR selections', async () => {
    vi.stubGlobal('MediaSource', { isTypeSupported: (contentType: string) => !contentType.includes('hvc1.2') })
    const session = makeSession()
    const changeSpy = vi.spyOn(session, 'changeSourceQuality').mockResolvedValue(undefined)
    await session.loadSource('official', {
      kind: 'progressive', url: 'app://app/media/huya', input: 'https://www.huya.com/123456', label: '虎牙 123456',
      loop: false, viaProxy: false, platform: 'huya', sourceQuality: '4000', sourceQualities: [
        { id: '14100', label: '2K HDR', videoCodec: 'hevc', hdr: true },
        { id: '0', label: '原画', videoCodec: 'hevc' },
        { id: '4000', label: '蓝光4M' },
      ],
    })
    session.flush()
    render(<SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const hdr = screen.getByRole('menuitemradio', { name: /2K HDR/ })
    expect(hdr).toBeDisabled()
    expect(hdr).toHaveTextContent('设备不支持 HEVC')
    fireEvent.click(hdr)
    expect(changeSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitemradio', { name: '原画' }))
    expect(changeSpy).toHaveBeenCalledExactlyOnceWith('official', '0')
  })

  it('disables unsupported Bilibili HEVC and Dolby E-AC-3 tiers while allowing AVC options', async () => {
    vi.stubGlobal('MediaSource', {
      isTypeSupported: (mime: string) => !mime.includes('hvc1') && !mime.includes('ec-3'),
    })
    const session = makeSession()
    const changeSpy = vi.spyOn(session, 'changeSourceQuality').mockResolvedValue(undefined)
    await session.loadSource('official', {
      kind: 'hls', url: 'app://app/buffer/official/index.m3u8', input: 'https://live.bilibili.com/6', label: '哔哩哔哩直播 · 6',
      loop: false, viaProxy: false, platform: 'bilibili', sourceQuality: '250', sourceQualities: [
        { id: '30000', label: '杜比', audioCodec: 'eac3' },
        { id: '20000', label: '4K', videoCodec: 'hevc' },
        { id: '10000', label: '原画' },
        { id: '250', label: '超清' },
      ],
    })
    session.flush()
    render(<SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dolby = screen.getByRole('menuitemradio', { name: /杜比/ })
    expect(dolby).toBeDisabled()
    expect(dolby).toHaveTextContent('设备不支持杜比音频')
    const fourK = screen.getByRole('menuitemradio', { name: /4K/ })
    expect(fourK).toBeDisabled()
    expect(fourK).toHaveTextContent('设备不支持 HEVC')
    fireEvent.click(fourK)
    expect(changeSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('menuitemradio', { name: '原画' }))
    expect(changeSpy).toHaveBeenCalledExactlyOnceWith('official', '10000')
  })

  it.each(['only decodes 1080p', 'never decodes a frame'])('restores the previous Huya quality when a 4K switch %s', async (outcome) => {
    const session = makeSession()
    const stream = { platform: 'huya' as const, kind: 'progressive' as const, label: '虎牙 123456', channel: '123456', requiresProxy: false,
      qualities: [{ id: '20000', label: '4K', height: 2160, videoCodec: 'hevc' as const }, { id: '4000', label: '蓝光4M' }],
    }
    await session.loadSource('official', {
      ...stream, url: 'app://app/media/old', input: 'https://www.huya.com/123456', loop: false, viaProxy: false,
      sourceQuality: '4000', sourceQualities: stream.qualities,
    })
    const video = session.engine.element('official')
    primeMediaElement(video)
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 1920 }, videoHeight: { configurable: true, value: 1080 },
    })
    await session.setPlaying(true)
    const change = vi.spyOn(apiClient, 'switchQuality').mockImplementation(async (_role, quality) => ({
      ok: true, value: { ok: true, stream: { ...stream, url: 'app://app/media/' + quality, quality } },
    }))
    try {
      if (outcome === 'never decodes a frame') {
        vi.useFakeTimers()
        Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      }
      const pending = session.changeSourceQuality('official', '20000')
      if (outcome === 'never decodes a frame') await vi.advanceTimersByTimeAsync(10_000)
      await pending
      expect(change.mock.calls).toEqual([['official', '20000'], ['official', '4000']])
      expect(session.flush().media.official.descriptor?.sourceQuality).toBe('4000')
      expect(video.paused).toBe(false)
    } finally { change.mockRestore() }
  })

  it('disables a lone compatible quality and explains why no other option exists', async () => {
    const session = makeSession()
    const changeSpy = vi.spyOn(session, 'changeSourceQuality')
    await session.loadSource('official', {
      kind: 'progressive',
      url: 'app://app/buffer/official/index.m3u8',
      input: 'https://live.douyin.com/12345',
      label: '抖音 / 12345',
      loop: false,
      viaProxy: false,
      platform: 'douyin',
      sourceQuality: 'origin',
      sourceQualities: [{ id: 'origin', label: '原画' }],
    })
    session.flush()

    render(<StrictMode><SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider></StrictMode>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
    const onlyItem = within(dialog).getByRole('menuitemradio')
    expect(onlyItem).toBeDisabled()
    expect(onlyItem).toHaveAttribute('aria-checked', 'true')
    expect(within(dialog).getByText('当前直播间仅提供此画质')).toBeInTheDocument()
    fireEvent.click(onlyItem)
    expect(changeSpy).not.toHaveBeenCalled()
  })

  it('omits the phantom menu for single-rendition local HLS buffers and avoids 0 kbps labels', async () => {
    const syntheticLevels = describeLevels([{ bitrate: 1 }])
    expect(syntheticLevels).toEqual([
      { level: -1, label: '自动' },
      { level: 0, label: '未知', detail: undefined },
    ])

    const session = makeSession()
    await session.loadSource('official', {
      kind: 'progressive',
      url: 'app://app/buffer/official/index.m3u8',
      input: 'https://example.invalid/single.m3u8',
      label: '单路直链',
      loop: false,
      viaProxy: false,
      platform: 'direct',
    })
    // Simulate a single-variant hls.js level list (自动 + 1 rendition).
    ;(session.engine as unknown as { state: Record<string, { quality: typeof syntheticLevels }> }).state.official!.quality = syntheticLevels
    session.flush()

    const { container } = render(<StrictMode><SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider></StrictMode>)
    expect(container.querySelector('.quality-pair')).toBeNull()
  })

  it('keeps the player dock visible while a quality switch is in progress', async () => {
    vi.useFakeTimers()
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'progressive',
      url: 'https://example.test/official.mp4',
      input: 'https://www.huya.com/998',
      label: '虎牙 998',
      loop: false,
      viaProxy: false,
      platform: 'huya',
      sourceQuality: '4000',
      sourceQualities: [{ id: '0', label: '原画' }, { id: '4000', label: '蓝光4M' }],
    })
    primeMediaElement(session.engine.element('official'))
    await session.setPlaying(true)
    session.flush()

    let resolveSwitch!: (value: Awaited<ReturnType<typeof apiClient.switchQuality>>) => void
    vi.spyOn(apiClient, 'switchQuality').mockImplementation(() => new Promise((resolve) => { resolveSwitch = resolve }))

    const { container } = render(<StrictMode><SessionProvider session={session}><Studio /></SessionProvider></StrictMode>)
    const theater = container.querySelector('.theater')!
    act(() => { vi.advanceTimersByTime(4_000) })
    expect(theater).toHaveAttribute('data-chrome', 'off')

    let pending!: Promise<void>
    act(() => {
      pending = session.changeSourceQuality('official', '0')
      session.flush()
    })
    expect(screen.getByRole('button', { name: '画面清晰度' })).toHaveTextContent('切换中')
    expect(theater).toHaveAttribute('data-chrome', 'on')

    act(() => { vi.advanceTimersByTime(5_000) })
    expect(theater).toHaveAttribute('data-chrome', 'on')

    await act(async () => {
      resolveSwitch({
        ok: true,
        value: {
          ok: true,
          stream: {
            platform: 'huya',
            kind: 'progressive',
            url: 'https://example.test/official-next.mp4',
            label: '虎牙 998',
            channel: '998',
            requiresProxy: false,
            quality: '0',
            qualities: [{ id: '0', label: '原画' }, { id: '4000', label: '蓝光4M' }],
          },
        },
      })
      await pending
      session.flush()
    })

    act(() => { vi.advanceTimersByTime(4_000) })
    expect(theater).toHaveAttribute('data-chrome', 'off')
  })

  it('keeps quality button labels single-line and lets folded dock controls wrap cleanly', async () => {
    const css = readFileSync(join(process.cwd(), 'src/studio/studio.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const style = document.createElement('style')
    style.textContent = [...css.matchAll(/[^{}]*\{[^{}]*\}/g)]
      .map(match => match[0])
      .filter(rule => {
        const selector = rule.split('{')[0]!
        return selector.includes('.quality-pair') || selector.includes('.quality-btn') || selector.includes('.dock-right')
      })
      .join('\n')
    document.head.append(style)
    try {
      const session = makeSession()
      await session.loadSource('official', {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '0',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
      })
      session.flush()
      const { container } = render(
        <StrictMode>
          <SessionProvider session={session}>
            <div className="studio">
              <div className="dock-row" data-fold="three">
                <div className="dock-right">
                  <QualityMenu />
                </div>
              </div>
            </div>
          </SessionProvider>
        </StrictMode>,
      )
      const dockRight = container.querySelector('.dock-right')!
      const pair = container.querySelector('.quality-pair')!
      const button = screen.getByRole('button', { name: '画面清晰度' })
      expect(getComputedStyle(dockRight).flexWrap).toBe('wrap')
      expect(getComputedStyle(pair).flex).toBe('0 0 auto')
      expect(getComputedStyle(button).whiteSpace).toBe('nowrap')
    } finally {
      style.remove()
    }
  })

  it('displays active tier and codec/HDR/Dolby badges clearly in the quality menu', async () => {
    vi.stubGlobal('MediaSource', { isTypeSupported: () => true })
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: 'https://www.huya.com/660000',
      label: '虎牙 660000',
      loop: false,
      viaProxy: false,
      platform: 'huya',
      sourceQuality: '14100',
      videoCodec: 'hevc',
      sourceQualities: [
        { id: '14100', label: '2K', videoCodec: 'hevc', hdr: true },
        { id: '0', label: '原画', videoCodec: 'hevc' },
        { id: '4000', label: '蓝光4M' },
      ],
    })
    session.flush()

    expect(qualityCodecTags({ id: '14100', label: '2K', videoCodec: 'hevc', hdr: true })).toEqual(['HEVC', 'HDR'])
    expect(qualityCodecTags({ id: '399', label: '1080p60', videoCodec: 'av1' })).toEqual(['AV1'])
    expect(qualityCodecTags({ id: '303', label: '1080p60', videoCodec: 'vp9' })).toEqual(['VP9'])
    expect(qualityCodecTags({ id: '30000', label: '超清', audioCodec: 'eac3' })).toEqual(['杜比'])

    render(<StrictMode><SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider></StrictMode>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
    expect(within(dialog).getByText('当前实际：2K · HEVC / HDR')).toBeInTheDocument()
    const items = within(dialog).getAllByRole('menuitemradio')
    expect(items[0]).toHaveTextContent('HEVC · HDR')
    expect(items[1]).toHaveTextContent('HEVC')
  })

  it('shows transparent downgrade guidance with account check and re-login for signed-in Douyu/Bilibili step-downs without falsely claiming login expired', async () => {
    douyuLoggedIn = true
    bilibiliLoggedIn = true
    const onOpenSettings = vi.fn()
    const session = makeSession()
    const loadSpy = vi.spyOn(session, 'loadSource')
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'bilibili',
          kind: 'hls',
          url: 'app://app/buffer/official/index.m3u8',
          label: '哔哩哔哩直播 · 6',
          channel: '6',
          requiresProxy: false,
          quality: '250',
          qualities: [
            { id: '10000', label: '原画' },
            { id: '250', label: '超清' },
          ],
          notes: ['所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）'],
        },
      },
    })
    const loginSpy = vi.spyOn(apiClient, 'login').mockResolvedValue({
      ok: true,
      value: { cookieCount: 3, authKeysPresent: ['SESSDATA'] },
    })

    function LoadTrigger(): React.ReactNode {
      const loader = useSourceLoader()
      return <button type="button" onClick={() => void loader.loadInput('official', 'https://live.bilibili.com/6')}>load-bili</button>
    }

    render(
      <SessionProvider session={session}>
        <SourceLoaderProvider onOpenSettings={onOpenSettings}>
          <div className="studio">
            <LoadTrigger />
            <QualityMenu />
          </div>
        </SourceLoaderProvider>
      </SessionProvider>,
    )

    // Pre-mark media ready when loadSource is called so finishAttachment completes immediately.
    loadSpy.mockImplementationOnce(async (role, descriptor) => {
      await Session.prototype.loadSource.call(session, role, { ...descriptor, kind: 'progressive' })
      primeMediaElement(session.engine.element(role))
      session.flush()
    })

    fireEvent.click(screen.getByRole('button', { name: 'load-bili' }))
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: '画面清晰度' })).toHaveTextContent('超清'))

    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
    const status = await within(dialog).findByRole('status')
    expect(status).toHaveTextContent('所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）')
    expect(status.textContent).not.toContain('登录已失效')
    expect(status.textContent).not.toContain('登录一定失效')

    fireEvent.click(within(dialog).getByRole('button', { name: '检查账号' }))
    expect(onOpenSettings).toHaveBeenCalledWith({ section: 'accounts', account: 'bilibili' })

    // Re-open menu and trigger convenient re-login.
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const reopened = screen.getByRole('dialog', { name: '画面清晰度' })
    fireEvent.click(within(reopened).getByRole('button', { name: '重新登录哔哩哔哩' }))
    await waitFor(() => expect(loginSpy).toHaveBeenCalledWith('bilibili'))
    await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2))
  })

  it('derives neutral downgrade notices only on real step-downs, suppresses voluntary lower-tier alarms, and disambiguates duplicate quality names', () => {
    const voluntaryLowTier = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
      },
      signedIn: true,
      resolvedStepDown: false,
    })
    expect(voluntaryLowTier).toBeNull()

    const anonymousVoluntaryLowTier = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '3',
        sourceQualities: [
          { id: '0', label: '原画1080P60', requiresLogin: true },
          { id: '4', label: '蓝光4M' },
          { id: '3', label: '超清' },
        ],
      },
      signedIn: false,
      resolvedStepDown: false,
      loginOffer: null,
    })
    expect(anonymousVoluntaryLowTier).toBeNull()

    const douyuNotice = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
      },
      signedIn: true,
      resolvedStepDown: true,
    })
    expect(douyuNotice).toMatchObject({ platform: 'douyu', signedIn: true, offerAccountCheck: true })
    expect(douyuNotice?.message).toContain('蓝光4M')
    expect(douyuNotice?.message).toContain('原画1080P60')
    expect(douyuNotice?.message).not.toContain('登录已失效')

    const mismatchNotice = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
      },
      signedIn: true,
      requestedQuality: { id: '0', label: '原画1080P60' },
    })
    expect(mismatchNotice?.message).toContain('所选画质「原画1080P60」未生效')
    expect(mismatchNotice?.message).toContain('蓝光4M')

    const sanitizedNote = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '//cdn.example/tier?sig=LEAK_LABEL' }],
      },
      notes: ['//cdn.example/fail?sig=SECRET'],
      signedIn: true,
    })
    expect(sanitizedNote?.message).not.toContain('cdn.example')
    expect(sanitizedNote?.message).not.toContain('SECRET')
    expect(sanitizedNote?.message).not.toContain('LEAK_LABEL')

    const sanitizedPathNote = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: 'C:/cache/private.m3u8' }],
      },
      notes: ['C:/cache/private.m3u8'],
      signedIn: false,
      authKnown: false,
    })
    expect(sanitizedPathNote?.message).not.toContain('private.m3u8')
    expect(sanitizedPathNote?.message).not.toContain('C:/cache')
    expect(sanitizedPathNote?.platform).toBeNull()

    for (const leakyNote of ['已切换为/cache/private', '已切换为/cache/私有目录', '已切换为/private']) {
      const inlinePosixPath = deriveQualityDowngradeNotice({
        descriptor: {
          kind: 'hls',
          url: 'app://app/buffer/official/index.m3u8',
          input: '6829849',
          label: '斗鱼 6829849',
          loop: false,
          viaProxy: false,
          platform: 'douyu',
          sourceQuality: '4',
          sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
        },
        notes: [leakyNote],
        signedIn: true,
      })
      expect(inlinePosixPath?.message).not.toContain('/')
      expect(inlinePosixPath?.message).not.toContain('private')
      expect(inlinePosixPath?.message).not.toContain('私有目录')
    }

    const unknownAuthStepDown = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: '6829849',
        label: '斗鱼 6829849',
        loop: false,
        viaProxy: false,
        platform: 'douyu',
        sourceQuality: '4',
        sourceQualities: [{ id: '0', label: '原画1080P60' }, { id: '4', label: '蓝光4M' }],
      },
      signedIn: false,
      authKnown: false,
      resolvedStepDown: true,
    })
    expect(unknownAuthStepDown?.platform).toBeNull()
    expect(unknownAuthStepDown?.offerAccountCheck).toBe(false)

    const ytFallback = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: 'https://www.youtube.com/watch?v=abcdefghijk',
        label: 'YouTube 直播',
        loop: false,
        viaProxy: false,
        platform: 'youtube',
        sourceQuality: '1080',
        sourceQualities: [{ id: '2160', label: '4K60', adaptive: true, height: 2160 }, { id: '1080', label: '1080p60', height: 1080 }],
      },
      bufferNotice: { code: 'youtube-adaptive-fallback', fromHeight: 2160, toHeight: 1080 },
      signedIn: false,
    })
    expect(ytFallback).toEqual({
      message: '已自动回退为 1080p 以保证流畅播放',
      platform: null,
      signedIn: false,
      offerAccountCheck: false,
    })

    const ytSameHeightH264 = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: 'https://www.youtube.com/watch?v=abcdefghijk',
        label: 'YouTube 直播',
        loop: false,
        viaProxy: false,
        platform: 'youtube',
        sourceQuality: '301',
        sourceQualities: [{ id: '301', label: '1080p60', height: 1080 }],
      },
      bufferNotice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'h264' },
      signedIn: false,
    })
    expect(ytSameHeightH264?.message).toBe('省流编码取流失败，已自动回退为兼容 H.264 直播流')

    const ytSameHeightVp9 = deriveQualityDowngradeNotice({
      descriptor: {
        kind: 'hls',
        url: 'app://app/buffer/official/index.m3u8',
        input: 'https://www.youtube.com/watch?v=abcdefghijk',
        label: 'YouTube 直播',
        loop: false,
        viaProxy: false,
        platform: 'youtube',
        sourceQuality: '616',
        sourceQualities: [{ id: '616', label: '1080p60', height: 1080, videoCodec: 'vp9' }],
      },
      bufferNotice: { code: 'youtube-adaptive-fallback', fromHeight: 1080, toHeight: 1080, toCodec: 'vp9' },
      signedIn: false,
    })
    expect(ytSameHeightVp9?.message).toBe('省流编码取流失败，已自动回退为兼容 VP9 直播流')
  })

  it('gives duplicate quality labels distinct accessible names even when codecs also match', async () => {
    vi.stubGlobal('MediaSource', { isTypeSupported: () => true })
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: 'https://www.huya.com/660000',
      label: '虎牙 660000',
      loop: false,
      viaProxy: false,
      platform: 'huya',
      sourceQuality: '0',
      sourceQualities: [
        { id: '0', label: '原画' },
        { id: '20000', label: '原画', videoCodec: 'hevc' },
        { id: '720a', label: '720p' },
        { id: '720b', label: '720p' },
        { id: '720c', label: '720p AVC #1' },
        { id: '720d', label: '720p AVC  #1' },
      ],
    })
    session.flush()
    render(<SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
    const items = within(dialog).getAllByRole('menuitemradio')
    const accessibleNames = items.map(item => (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().replace(/\s+/g, ' '))
    expect(new Set(accessibleNames).size).toBe(items.length)
    expect(within(dialog).getByRole('menuitemradio', { name: '原画 AVC' })).toBeInTheDocument()
    expect(within(dialog).getByRole('menuitemradio', { name: '原画 HEVC' })).toBeInTheDocument()
  })

  it('re-verifies active Douyu sign-in after removing a non-active account instead of permanently locking tiers', async () => {
    douyuLoggedIn = true
    const session = makeSession()
    const changeSpy = vi.spyOn(session, 'changeSourceQuality').mockResolvedValue(undefined)
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: '6829849',
      label: '斗鱼 6829849',
      loop: false,
      viaProxy: false,
      platform: 'douyu',
      sourceQuality: '4',
      sourceQualities: [
        { id: '0', label: '原画1080P60', requiresLogin: true },
        { id: '4', label: '蓝光4M' },
      ],
    })
    session.flush()

    render(<StrictMode><SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider></StrictMode>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    await waitFor(() => {
      expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeEnabled()
    })

    // Deleting a non-active Douyu account emits `logout`, while the active account remains signed in.
    act(() => notifyLoginStateChanged(['douyu'], 'logout'))
    await waitFor(() => {
      const topTier = within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!
      expect(topTier).toBeEnabled()
      expect(topTier).not.toHaveTextContent('需登录')
    })

    fireEvent.click(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!)
    expect(changeSpy).toHaveBeenCalledWith('official', '0')
  })

  it('keeps login-gated tiers disabled across logout and account switch even if a stale loginStatus resolves signed-in', async () => {
    douyuLoggedIn = true
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: '6829849',
      label: '斗鱼 6829849',
      loop: false,
      viaProxy: false,
      platform: 'douyu',
      sourceQuality: '4',
      sourceQualities: [
        { id: '0', label: '原画1080P60', requiresLogin: true },
        { id: '4', label: '蓝光4M' },
      ],
    })
    session.flush()

    render(<SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    await waitFor(() => {
      expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeEnabled()
    })

    type LoginStatusResult = Awaited<ReturnType<typeof apiClient.loginStatus>>
    const makeStatus = (signedIn: boolean): LoginStatusResult => ({
      ok: true,
      value: {
        douyu: { loggedIn: signedIn, cookieCount: signedIn ? 2 : 0, authKeysPresent: [], hasSessionCookies: signedIn, expiresAt: null },
        youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      },
    })

    let phase: 1 | 2 | 3 = 1
    const waves: Record<1 | 2 | 3, Array<(result: LoginStatusResult) => void>> = { 1: [], 2: [], 3: [] }
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockImplementation(
      () => new Promise<LoginStatusResult>((resolve) => { waves[phase].push(resolve) }),
    )
    try {
      // Phase 1: logout triggers in-flight loginStatus reads.
      act(() => notifyLoginStateChanged(['douyu'], 'logout'))
      expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeDisabled()

      // Phase 2: immediately switch to an unsigned-in Douyu account.
      phase = 2
      act(() => notifyLoginStateChanged(['douyu'], 'account'))

      // Stale phase-1 reads settle with loggedIn=true (even poisoning the shared cache); epoch guard must reject them.
      await act(async () => {
        for (const resolve of waves[1]) resolve(makeStatus(true))
        await Promise.resolve()
      })
      const stillLocked = within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!
      expect(stillLocked).toBeDisabled()
      expect(stillLocked).toHaveTextContent('需登录')

      // Phase-2 reads settle with loggedIn=false; tier remains disabled.
      await act(async () => {
        for (const resolve of waves[2]) resolve(makeStatus(false))
        await Promise.resolve()
      })
      expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeDisabled()

      // Phase 3: switch back to a signed-in Douyu account and verify it unlocks.
      phase = 3
      act(() => notifyLoginStateChanged(['douyu'], 'account'))
      await act(async () => {
        for (const resolve of waves[3]) resolve(makeStatus(true))
        await Promise.resolve()
      })
      await waitFor(() => {
        expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeEnabled()
      })
    } finally {
      statusSpy.mockRestore()
    }
  })

  it('recovers from a transient menu loginStatus IPC failure after non-active Douyu account removal when subsequent shared reads succeed', async () => {
    douyuLoggedIn = true
    const session = makeSession()
    await session.loadSource('official', {
      kind: 'hls',
      url: 'app://app/buffer/official/index.m3u8',
      input: '6829849',
      label: '斗鱼 6829849',
      loop: false,
      viaProxy: false,
      platform: 'douyu',
      sourceQuality: '4',
      sourceQualities: [
        { id: '0', label: '原画1080P60', requiresLogin: true },
        { id: '4', label: '蓝光4M' },
      ],
    })
    session.flush()

    render(<SessionProvider session={session}><div className="studio"><QualityMenu /></div></SessionProvider>)
    fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
    await waitFor(() => {
      expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeEnabled()
    })

    const signedInPayload = () => ({
      ok: true as const,
      value: {
        douyu: { loggedIn: true, cookieCount: 2, authKeysPresent: [], hasSessionCookies: true, expiresAt: null },
        youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      },
    })

    // First two post-logout reads fail (simulating menu verification failure), then subsequent reads succeed.
    let calls = 0
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockImplementation(async () => {
      calls += 1
      if (calls <= 2) return { ok: false, code: 'upstream-error', message: 'transient ipc failure' }
      return signedInPayload()
    })
    try {
      act(() => notifyLoginStateChanged(['douyu'], 'logout'))
      await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2))
      await waitFor(() => {
        expect(within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]).toBeDisabled()
      })

      // Subsequent shared status read succeeds without another login event; menu must re-verify and unlock.
      await act(async () => {
        await refreshLoginStatus()
      })
      await waitFor(() => {
        const topTier = within(screen.getByRole('dialog', { name: '画面清晰度' })).getAllByRole('menuitemradio')[0]!
        expect(topTier).toBeEnabled()
        expect(topTier).not.toHaveTextContent('需登录')
      })
    } finally {
      statusSpy.mockRestore()
    }
  })

  it('re-verifies qualityDowngrade authState when switching Douyu accounts while a source load is still busy', async () => {
    douyuLoggedIn = true
    const session = makeSession()
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'douyu',
          kind: 'progressive',
          url: 'app://app/media/douyu-stepdown',
          label: '斗鱼 6829849',
          channel: '6829849',
          requiresProxy: false,
          quality: '4',
          qualities: [
            { id: '0', label: '原画1080P60', requiresLogin: true },
            { id: '4', label: '蓝光4M' },
          ],
        },
      },
    })

    type LoginStatusResult = Awaited<ReturnType<typeof apiClient.loginStatus>>
    const makeStatus = (signedIn: boolean): LoginStatusResult => ({
      ok: true,
      value: {
        douyu: { loggedIn: signedIn, cookieCount: signedIn ? 2 : 0, authKeysPresent: [], hasSessionCookies: signedIn, expiresAt: null },
        youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      },
    })

    let resolveInitialOfferStatus!: (result: LoginStatusResult) => void
    let callCount = 0
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<LoginStatusResult>((resolve) => { resolveInitialOfferStatus = resolve })
      }
      return Promise.resolve(makeStatus(false))
    })

    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness(): React.ReactNode {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return <button type="button" onClick={() => void loader.loadInput('official', '6829849')}>load-douyu</button>
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <div className="studio">
              <Harness />
              <QualityMenu />
            </div>
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      // Start loading: stream attaches with status='loading' so loader stays busy waiting for first frame.
      fireEvent.click(screen.getByRole('button', { name: 'load-douyu' }))
      await waitFor(() => expect(loaderRef.current?.state.official.qualityDowngrade?.platform).toBe('douyu'))
      expect(loaderRef.current?.state.official.busy).toBe(true)

      // Switch to an unsigned-in Douyu account while load is still busy, then resolve the stale initial offerLogin read as signed-in.
      douyuLoggedIn = false
      act(() => notifyLoginStateChanged(['douyu'], 'account'))
      await act(async () => {
        resolveInitialOfferStatus(makeStatus(true))
        await Promise.resolve()
      })

      // Finish attachment so load becomes idle.
      await act(async () => {
        primeMediaElement(session.engine.element('official'))
        session.flush()
      })

      await waitFor(() => expect(loaderRef.current?.state.official.busy).toBe(false))
      await waitFor(() => expect(loaderRef.current?.state.official.qualityDowngrade?.authState).toBe('signed-out'))

      fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
      const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
      expect(await within(dialog).findByRole('button', { name: '登录斗鱼' })).toBeInTheDocument()
    } finally {
      resolveSpy.mockRestore()
      statusSpy.mockRestore()
    }
  })

  it('retries auth verification when a busy-time flush fails after load completion and never lets a failing offerLogin retry clobber confirmed authState', async () => {
    douyuLoggedIn = true
    const session = makeSession()
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'douyu',
          kind: 'progressive',
          url: 'app://app/media/douyu-race',
          label: '斗鱼 6829849',
          channel: '6829849',
          requiresProxy: false,
          quality: '4',
          qualities: [
            { id: '0', label: '原画1080P60', requiresLogin: true },
            { id: '4', label: '蓝光4M' },
          ],
        },
      },
    })

    type LoginStatusResult = Awaited<ReturnType<typeof apiClient.loginStatus>>
    const makeStatus = (signedIn: boolean): LoginStatusResult => ({
      ok: true,
      value: {
        douyu: { loggedIn: signedIn, cookieCount: signedIn ? 2 : 0, authKeysPresent: [], hasSessionCookies: signedIn, expiresAt: null },
        youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      },
    })
    const failStatus: LoginStatusResult = { ok: false, code: 'upstream-error', message: 'transient ipc failure' }

    const pendingReads: Array<(result: LoginStatusResult) => void> = []
    let mode: 'queue' | 'signed-out' = 'queue'
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockImplementation(() => {
      if (mode === 'signed-out') return Promise.resolve(makeStatus(false))
      return new Promise<LoginStatusResult>((resolve) => { pendingReads.push(resolve) })
    })

    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness(): React.ReactNode {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return <button type="button" onClick={() => void loader.loadInput('official', '6829849')}>load-race</button>
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Harness />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      // 1. Start load -> offerLogin starts initial read (pendingReads[0]) while busy=true.
      fireEvent.click(screen.getByRole('button', { name: 'load-race' }))
      await waitFor(() => expect(loaderRef.current?.state.official.qualityDowngrade?.platform).toBe('douyu'))
      expect(loaderRef.current?.state.official.busy).toBe(true)
      expect(pendingReads.length).toBe(1)

      // 2. Switch Douyu account while busy=true -> flush() starts read (pendingReads[1]).
      act(() => notifyLoginStateChanged(['douyu'], 'account'))
      await waitFor(() => expect(pendingReads.length).toBe(2))

      // 3. Finish load BEFORE flush()'s IPC settles, so busy becomes false while flush() is still in flight.
      await act(async () => {
        primeMediaElement(session.engine.element('official'))
        session.flush()
      })
      await waitFor(() => expect(loaderRef.current?.state.official.busy).toBe(false))

      // 4. First let stale initial offerLogin (pendingReads[0]) settle -> triggers offerLogin retry (pendingReads[2]) at epoch 1.
      await act(async () => {
        pendingReads[0]!(makeStatus(true))
        await Promise.resolve()
      })
      await waitFor(() => expect(pendingReads.length).toBe(3))

      // 5. Now flush() (pendingReads[1]) fails AFTER busy became false -> must automatically trigger post-busy retry!
      mode = 'signed-out'
      await act(async () => {
        pendingReads[1]!(failStatus)
        await Promise.resolve()
      })
      await waitFor(() => expect(loaderRef.current?.state.official.qualityDowngrade?.authState).toBe('signed-out'))

      // 6. Now offerLogin's epoch-1 retry (pendingReads[2]) fails -> must NOT overwrite confirmed 'signed-out' back to 'unknown'!
      await act(async () => {
        pendingReads[2]!(failStatus)
        await Promise.resolve()
      })
      expect(loaderRef.current?.state.official.qualityDowngrade?.authState).toBe('signed-out')
    } finally {
      resolveSpy.mockRestore()
      statusSpy.mockRestore()
    }
  })

  it('propagates confirmed platform auth across concurrent official and commentary loads on the same platform even if one flush fails', async () => {
    const session = makeSession()
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockImplementation(async (_url, _platform, role) => ({
      ok: true,
      value: {
        ok: true,
        stream: {
          platform: 'douyu',
          kind: 'progressive',
          url: `app://app/media/douyu-${role}`,
          label: `斗鱼 ${role === 'official' ? '6829849' : '112233'}`,
          channel: role === 'official' ? '6829849' : '112233',
          requiresProxy: false,
          quality: '4',
          qualities: [
            { id: '0', label: '原画1080P60', requiresLogin: true },
            { id: '4', label: '蓝光4M' },
          ],
        },
      },
    }))

    type LoginStatusResult = Awaited<ReturnType<typeof apiClient.loginStatus>>
    const makeStatus = (signedIn: boolean): LoginStatusResult => ({
      ok: true,
      value: {
        douyu: { loggedIn: signedIn, cookieCount: signedIn ? 2 : 0, authKeysPresent: [], hasSessionCookies: signedIn, expiresAt: null },
        youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        twitch: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        bilibili: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        huya: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
        douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], hasSessionCookies: false, expiresAt: null },
      },
    })
    const failStatus: LoginStatusResult = { ok: false, code: 'upstream-error', message: 'transient ipc failure' }

    const pendingReads: Array<(result: LoginStatusResult) => void> = []
    const statusSpy = vi.spyOn(apiClient, 'loginStatus').mockImplementation(
      () => new Promise<LoginStatusResult>((resolve) => { pendingReads.push(resolve) }),
    )

    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness(): React.ReactNode {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return (
        <>
          <button type="button" onClick={() => void loader.loadInput('official', '6829849')}>load-official</button>
          <button type="button" onClick={() => void loader.loadInput('commentary', '112233')}>load-commentary</button>
        </>
      )
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Harness />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      // 1. Official starts loading (pendingReads[0] = official initial offerLogin).
      fireEvent.click(screen.getByRole('button', { name: 'load-official' }))
      await waitFor(() => expect(loaderRef.current?.state.official.qualityDowngrade?.platform).toBe('douyu'))
      expect(loaderRef.current?.state.official.busy).toBe(true)
      expect(pendingReads.length).toBe(1)

      // 2. Switch to unsigned-in Douyu account while official is busy -> official flush starts (pendingReads[1]).
      act(() => notifyLoginStateChanged(['douyu'], 'account'))
      await waitFor(() => expect(pendingReads.length).toBe(2))

      // 3. Commentary loads on Douyu at the new epoch -> commentary offerLogin starts (pendingReads[2]).
      fireEvent.click(screen.getByRole('button', { name: 'load-commentary' }))
      await waitFor(() => expect(loaderRef.current?.state.commentary.qualityDowngrade?.platform).toBe('douyu'))
      expect(pendingReads.length).toBe(3)

      // 4. Commentary's offerLogin confirms signed-out FIRST; must also sync official immediately.
      await act(async () => {
        pendingReads[2]!(makeStatus(false))
        await Promise.resolve()
      })
      expect(loaderRef.current?.state.commentary.qualityDowngrade?.authState).toBe('signed-out')
      expect(loaderRef.current?.state.official.qualityDowngrade?.authState).toBe('signed-out')

      // 5. Official finishes loading and its in-flight flush (pendingReads[1]) fails -> official must stay 'signed-out'.
      await act(async () => {
        primeMediaElement(session.engine.element('official'))
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
      })
      await waitFor(() => expect(loaderRef.current?.state.official.busy).toBe(false))
      await act(async () => {
        pendingReads[1]!(failStatus)
        pendingReads[0]!(makeStatus(true))
        await Promise.resolve()
      })
      expect(loaderRef.current?.state.official.qualityDowngrade?.authState).toBe('signed-out')
      expect(loaderRef.current?.state.commentary.qualityDowngrade?.authState).toBe('signed-out')
    } finally {
      resolveSpy.mockRestore()
      statusSpy.mockRestore()
    }
  })

  it('deduplicates HEVC in active quality summary and syncs/clears reconnect downgrade notes across buffer generations', async () => {
    let receiveBuffer!: (state: import('../../electron/bufferManager').BufferState) => void
    const subSpy = vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation((listener) => {
      receiveBuffer = listener
      return () => {}
    })
    try {
      const session = makeSession()
      await session.loadSource('official', {
        url: 'app://app/buffer/official/g1/index.m3u8',
        kind: 'hls',
        input: 'https://www.twitch.tv/esl_cs',
        label: 'Twitch / ESL',
        loop: false,
        viaProxy: true,
        platform: 'twitch',
        videoCodec: 'hevc',
        sourceQuality: '1440p60:hevc',
        bufferGeneration: 1,
        sourceQualities: [
          { id: '1440p60:hevc', label: '1440p60 (HEVC)', height: 1440, fps: 60, videoCodec: 'hevc' },
          { id: '1080p60:hevc', label: '1080p60 (HEVC)', height: 1080, fps: 60, videoCodec: 'hevc' },
        ],
      })

      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <div className="studio">
              <QualityMenu />
            </div>
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
      const dialog = screen.getByRole('dialog', { name: '画面清晰度' })
      expect(within(dialog).getByText('当前实际：1440p60 (HEVC)')).toBeInTheDocument()
      expect(within(dialog).queryByRole('status')).toBeNull()

      // Reconnect rotates buffer URL/generation (exercising reviveLocalBuffer) and publishes a sanitized note.
      act(() => {
        receiveBuffer({
          role: 'official',
          state: 'ready',
          seconds: 8,
          hasVideo: true,
          completeSegments: 2,
          url: 'app://app/buffer/official/g2/index.m3u8',
          stream: {
            quality: '1080p60:hevc',
            videoCodec: 'hevc',
            bufferGeneration: 2,
            notes: ['所选画质不可用，已切换为 1080p60 (HEVC)'],
          },
        })
        session.flush()
      })

      await waitFor(() => {
        expect(session.engine.getState().official.descriptor?.url).toBe('app://app/buffer/official/g2/index.m3u8')
        expect(within(dialog).getByText('当前实际：1080p60 (HEVC)')).toBeInTheDocument()
        expect(within(dialog).getByRole('status')).toHaveTextContent('所选画质不可用，已切换为 1080p60 (HEVC)')
      })

      // Subsequent reconnect on the rotated generation returning to the requested tier with empty notes clears the stale downgrade notice.
      act(() => {
        receiveBuffer({
          role: 'official',
          state: 'ready',
          seconds: 12,
          hasVideo: true,
          completeSegments: 3,
          url: 'app://app/buffer/official/g2/index.m3u8',
          stream: {
            quality: '1440p60:hevc',
            videoCodec: 'hevc',
            bufferGeneration: 2,
            notes: [],
          },
        })
        session.flush()
      })

      await waitFor(() => {
        expect(within(dialog).getByText('当前实际：1440p60 (HEVC)')).toBeInTheDocument()
        expect(within(dialog).queryByRole('status')).toBeNull()
      })
    } finally {
      subSpy.mockRestore()
    }
  })

  it('keeps QualityMenu login and browser-import actions usable after login-retryable failures and reloads downgraded streams on import', async () => {
    const session = makeSession()
    let resolveCount = 0
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockImplementation(async () => {
      resolveCount += 1
      return {
        ok: true,
        value: {
          ok: true,
          stream: {
            kind: 'progressive',
            url: `app://app/media/twitch-g${resolveCount}`,
            channel: 'eslcs',
            label: 'Twitch eslcs',
            platform: 'twitch',
            quality: resolveCount === 1 ? '720p60' : '1080p60',
            qualities: [
              { id: '1080p60', label: '1080p60', requiresLogin: true },
              { id: '720p60', label: '720p60' },
            ],
            requiresProxy: true,
            notes: [],
            bufferGeneration: resolveCount,
          },
        },
      }
    })
    const loginSpy = vi.spyOn(apiClient, 'login')
      .mockResolvedValueOnce({ ok: false, code: 'proxy-unsupported', message: '当前 Twitch 自定义代理不受支持' })
      .mockResolvedValueOnce({ ok: false, code: 'login-incomplete', message: 'Twitch 登录未完成' })
      .mockResolvedValueOnce({ ok: true, value: { cookieCount: 1, authKeysPresent: ['auth-token'] } })
    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness() {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return (
        <div className="studio">
          <QualityMenu />
        </div>
      )
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Harness />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      let loadPromise: Promise<boolean>
      await act(async () => {
        loadPromise = loaderRef.current!.loadInput('official', 'https://www.twitch.tv/eslcs')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
      await act(async () => {
        primeMediaElement(session.engine.element('official'))
        session.flush()
        await loadPromise!
      })

      // 1. Trigger login from QualityMenu -> fails with proxy-unsupported; menu must keep 登录 Twitch retryable.
      fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '画面清晰度' })).getByRole('button', { name: '登录 Twitch' }))
      await waitFor(() => expect(loaderRef.current!.state.official.problem?.code).toBe('proxy-unsupported'))

      fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
      const retryBtnAfterProxy = within(screen.getByRole('dialog', { name: '画面清晰度' })).getByRole('button', { name: '登录 Twitch' })
      expect(retryBtnAfterProxy).toBeEnabled()

      // 2. Retry fails with login-incomplete -> still retryable; third attempt succeeds and reloads the stream.
      fireEvent.click(retryBtnAfterProxy)
      await waitFor(() => expect(loaderRef.current!.state.official.problem?.code).toBe('login-incomplete'))

      fireEvent.click(screen.getByRole('button', { name: '画面清晰度' }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '画面清晰度' })).getByRole('button', { name: '登录 Twitch' }))
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2))
      await act(async () => {
        primeMediaElement(session.engine.element('official'))
        session.flush()
      })
      await waitFor(() => expect(loaderRef.current!.state.official.busy).toBe(false))
      expect(loginSpy).toHaveBeenCalledTimes(3)
      expect(loaderRef.current!.state.official.problem).toBeNull()
    } finally {
      resolveSpy.mockRestore()
      loginSpy.mockRestore()
    }
  })

  it('allows reloadAfterImport to recover a downgraded stream after a prior failed login attempt when load.login is null', async () => {
    const session = makeSession()
    bilibiliLoggedIn = true
    let resolveCount = 0
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockImplementation(async () => {
      resolveCount += 1
      return {
        ok: true,
        value: {
          ok: true,
          stream: {
            kind: 'progressive',
            url: `app://app/media/bilibili-g${resolveCount}`,
            channel: '6',
            label: '哔哩哔哩直播 · 6',
            platform: 'bilibili',
            quality: resolveCount === 1 ? '250' : '10000',
            qualities: [
              { id: '10000', label: '原画', requiresLogin: true },
              { id: '250', label: '超清' },
            ],
            requiresProxy: false,
            notes: resolveCount === 1 ? ['当前账号暂未获取到哔哩哔哩原画，已自动切换为超清'] : [],
            bufferGeneration: resolveCount,
          },
        },
      }
    })
    const loginSpy = vi.spyOn(apiClient, 'login').mockResolvedValueOnce({
      ok: false,
      code: 'login-incomplete',
      message: '登录未完成',
    })
    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness() {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return (
        <div className="studio">
          <QualityMenu />
        </div>
      )
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Harness />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      let loadPromise: Promise<boolean>
      await act(async () => {
        loadPromise = loaderRef.current!.loadInput('commentary', 'https://live.bilibili.com/6')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
      await act(async () => {
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
        await loadPromise!
      })

      // Signed-in downgraded stream has login=null and qualityDowngrade={ platform: 'bilibili' }.
      expect(loaderRef.current!.state.commentary.login).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '解说清晰度' }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '解说清晰度' })).getByRole('button', { name: '重新登录哔哩哔哩' }))
      await waitFor(() => expect(loaderRef.current!.state.commentary.problem?.code).toBe('login-incomplete'))

      // QualityMenu still offers 重新登录哔哩哔哩, and browser-import reload recovers cleanly instead of returning false.
      fireEvent.click(screen.getByRole('button', { name: '解说清晰度' }))
      expect(within(screen.getByRole('dialog', { name: '解说清晰度' })).getByRole('button', { name: '重新登录哔哩哔哩' })).toBeEnabled()

      let reloadPromise: Promise<boolean>
      await act(async () => {
        reloadPromise = loaderRef.current!.reloadAfterImport!('commentary', 'bilibili')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(2))
      let reloaded = false
      await act(async () => {
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
        reloaded = await reloadPromise!
      })
      expect(reloaded).toBe(true)
      expect(loaderRef.current!.state.commentary.problem).toBeNull()
    } finally {
      resolveSpy.mockRestore()
      loginSpy.mockRestore()
    }
  })

  it('recovers via reloadAfterImport after a manual quality-switch mismatch and failed re-login when both load.login and qualityDowngrade are null', async () => {
    const session = makeSession()
    bilibiliLoggedIn = true
    let resolveCount = 0
    const resolveSpy = vi.spyOn(apiClient, 'resolve').mockImplementation(async () => {
      resolveCount += 1
      return {
        ok: true,
        value: {
          ok: true,
          stream: {
            kind: 'progressive',
            url: `app://app/media/bilibili-manual-g${resolveCount}`,
            channel: '6',
            label: '哔哩哔哩直播 · 6',
            platform: 'bilibili',
            quality: resolveCount === 1 ? '10000' : '20000',
            qualities: [
              { id: '20000', label: '4K', requiresLogin: true },
              { id: '10000', label: '原画', requiresLogin: true },
            ],
            requiresProxy: false,
            notes: [],
            bufferGeneration: resolveCount,
          },
        },
      }
    })
    // Manual switch to 4K returns same 10000 stream (creating a menu-local switchMismatch while load.qualityDowngrade stays null).
    const switchSpy = vi.spyOn(session, 'changeSourceQuality').mockResolvedValue(undefined)
    const loginSpy = vi.spyOn(apiClient, 'login').mockResolvedValueOnce({
      ok: false,
      code: 'login-incomplete',
      message: '登录未完成',
    })
    const loaderRef: { current: ReturnType<typeof useSourceLoader> | null } = { current: null }
    function Harness() {
      const loader = useSourceLoader()
      loaderRef.current = loader
      return (
        <div className="studio">
          <QualityMenu />
        </div>
      )
    }

    try {
      render(
        <SessionProvider session={session}>
          <SourceLoaderProvider>
            <Harness />
          </SourceLoaderProvider>
        </SessionProvider>,
      )

      let loadPromise: Promise<boolean>
      await act(async () => {
        loadPromise = loaderRef.current!.loadInput('commentary', 'https://live.bilibili.com/6')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(1))
      await act(async () => {
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
        await loadPromise!
      })

      expect(loaderRef.current!.state.commentary.login).toBeNull()
      expect(loaderRef.current!.state.commentary.qualityDowngrade).toBeNull()

      // Simulate a previously failed load of room B (999) that the user dismissed while keeping room A (6) playing:
      // asked.current now points to 999, but browser-import recovery on A must still reload room A (6), never B (999).
      resolveSpy.mockResolvedValueOnce({
        ok: true,
        value: { ok: false, failure: { code: 'not-live', message: '房间 B 未开播' } },
      })
      await act(async () => {
        await loaderRef.current!.loadInput('commentary', 'https://live.bilibili.com/999')
        loaderRef.current!.clearProblem('commentary')
        session.flush()
      })

      // Manual switch to 4K does not change actual quality (10000) -> menu derives local downgrade notice.
      fireEvent.click(screen.getByRole('button', { name: '解说清晰度' }))
      await act(async () => {
        fireEvent.click(within(screen.getByRole('dialog', { name: '解说清晰度' })).getByRole('menuitemradio', { name: '4K' }))
      })
      expect(switchSpy).toHaveBeenCalledWith('commentary', '20000')

      // Trigger re-login from the manual-mismatch downgrade notice -> fails with login-incomplete.
      fireEvent.click(screen.getByRole('button', { name: '解说清晰度' }))
      fireEvent.click(within(screen.getByRole('dialog', { name: '解说清晰度' })).getByRole('button', { name: '重新登录哔哩哔哩' }))
      await waitFor(() => expect(loaderRef.current!.state.commentary.problem?.code).toBe('login-incomplete'))

      // Browser-import reload must recover room A (6) instead of stale asked room B (999), and clear the stale login problem.
      let reloadPromise: Promise<boolean>
      await act(async () => {
        reloadPromise = loaderRef.current!.reloadAfterImport!('commentary', 'bilibili')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(3))
      expect(resolveSpy.mock.calls.at(-1)?.slice(0, 3)).toEqual(['https://live.bilibili.com/6', 'bilibili', 'commentary'])
      let reloaded = false
      await act(async () => {
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
        reloaded = await reloadPromise!
      })
      expect(reloaded).toBe(true)
      expect(loaderRef.current!.state.commentary.problem).toBeNull()

      // Cross-platform import guard: while watching Bilibili, a dismissed failed YouTube load preserves
      // login='youtube' and asked.current; importing YouTube must reload YouTube, NOT Bilibili.
      await act(async () => {
        await loaderRef.current!.loadInput('commentary', 'https://www.youtube.com/watch?v=abcdefghijk')
        loaderRef.current!.clearProblem('commentary')
        session.flush()
      })
      await waitFor(() => expect(loaderRef.current!.state.commentary.login).toBe('youtube'))
      youtubeLoggedIn = true
      resolveSpy.mockResolvedValueOnce({
        ok: true,
        value: {
          ok: true,
          stream: {
            kind: 'progressive',
            url: 'app://app/media/youtube-g1',
            channel: 'abcdefghijk',
            label: 'YouTube abcdefghijk',
            platform: 'youtube',
            quality: '1080p60',
            qualities: [{ id: '1080p60', label: '1080p60' }],
            requiresProxy: true,
            notes: [],
            bufferGeneration: 4,
          },
        },
      })
      let ytReloadPromise: Promise<boolean>
      await act(async () => {
        ytReloadPromise = loaderRef.current!.reloadAfterImport!('commentary', 'youtube')
      })
      await waitFor(() => expect(resolveSpy).toHaveBeenCalledTimes(4))
      expect(resolveSpy.mock.calls.at(-1)?.slice(0, 3)).toEqual(['https://www.youtube.com/watch?v=abcdefghijk', 'youtube', 'commentary'])
      let ytReloaded = false
      await act(async () => {
        primeMediaElement(session.engine.element('commentary'))
        session.flush()
        ytReloaded = await ytReloadPromise!
      })
      expect(ytReloaded).toBe(true)
    } finally {
      resolveSpy.mockRestore()
      switchSpy.mockRestore()
      loginSpy.mockRestore()
    }
  })
})
