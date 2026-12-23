import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../server/config'
import * as platformResolvers from '../server/platforms'
import { syntheticDouyinPage, syntheticDouyinRoom } from '../server/platforms/fixtures/douyinFixture'
import { Acquisition } from './acquisition'
import type { BufferInput, BufferState } from './bufferManager'
import { createInProcessPluginHost } from './plugins/testPluginHost'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]) }))
afterEach(() => vi.restoreAllMocks())

describe('Douyin acquisition and refreshed playback inputs', () => {
  it('refreshes metadata on reconnect and quality changes while exposing only local playback', async () => {
    type Dependencies = ConstructorParameters<typeof Acquisition>[0]
    const listeners = new Set<(value: BufferState) => void>()
    const inputs: BufferInput[] = []
    let prepare: (() => Promise<BufferInput>) | undefined
    let revision = 0
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      expect(String(input)).toBe('https://live.douyin.com/100')
      const room = syntheticDouyinRoom()
      room.stream_url.live_core_sdk_data.pull_data.stream_data = room.stream_url.live_core_sdk_data.pull_data.stream_data.replaceAll('SYNTHETIC_', `SYNTHETIC_${++revision}_`)
      return new Response(syntheticDouyinPage(room), { headers: { 'set-cookie': 'ttwid=ANONYMOUS_FIXTURE; Path=/' } })
    })
    let mediaCall = 0
    const mediaInput = vi.fn<NonNullable<Dependencies['mediaInput']>>(async () => {
      const id = ++mediaCall
      return { url: 'http://127.0.0.1:19000/media/fixture', proxyUrl: '', readBytes: () => id * 1024 }
    })
    const runYtDlp = vi.fn<Dependencies['runYtDlp']>()
    const cookieHeader = vi.fn(async (platform: 'douyu' | 'bilibili' | 'huya' | 'douyin', url?: string) => {
      expect(platform).toBe('douyin')
      expect(url).toBe('https://live.douyin.com/100')
      return 'sessionid=LOGGED_IN_FIXTURE'
    })
    const proxy = resolveConfig({}).proxy
    const logins = { cookieHeader, login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() }
    const host = createInProcessPluginHost({ proxy, fetchImpl, runYtDlp, logins, dns: async () => ['8.8.8.8'] })
    const acquisition = new Acquisition({ proxy, fetchImpl, mediaInput, runYtDlp,
      platformHost: host.platformHost,
      logins,
      buffer: {
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
        start: vi.fn(async (role, resolve) => {
          prepare = resolve
          inputs.push(await resolve())
          for (const listener of listeners) listener({ role, state: 'ready', seconds: 4, hasVideo: true, completeSegments: 1 })
          return { url: `app://app/buffer/fixture/${role}/generation-${revision}/index.m3u8` }
        }),
        stop: vi.fn(async () => {}),
      },
    })
    const origDispose = acquisition.dispose.bind(acquisition)
    acquisition.dispose = () => { origDispose(); host.dispose() }
    try {
      const initial = await acquisition.resolve('https://live.douyin.com/100', 'douyin', 'commentary')
      expect(initial).toMatchObject({ ok: true, stream: { platform: 'douyin', kind: 'hls', quality: 'origin',
        url: 'app://app/buffer/fixture/commentary/generation-1/index.m3u8' } })
      const reconnected = await prepare!()
      expect(reconnected.url).toBe('http://127.0.0.1:19000/media/fixture')
      expect(reconnected.gatewayHls).toBe(true)
      expect(inputs[0]?.readBytes?.()).toBe(1024)
      expect(reconnected.readBytes?.()).toBe(2048)
      const lower = await acquisition.switchQuality('commentary', 'sd')
      expect(lower).toMatchObject({ ok: true, stream: { quality: 'sd' } })
      expect(mediaInput.mock.calls.map(call => call[0])).toEqual([
        'https://media.douyincdn.com/fixture-high.flv?sign=SYNTHETIC_1_HIGH',
        'https://media.douyincdn.com/fixture-high.m3u8?sign=SYNTHETIC_2_HIGH',
        'https://media.douyincdn.com/fixture-low.flv?sign=SYNTHETIC_3_LOW',
      ])
      for (const call of mediaInput.mock.calls) {
        expect(call[1]).toMatchObject({ Referer: 'https://live.douyin.com/' })
        expect(call[1]).not.toHaveProperty('Cookie')
      }
      expect(JSON.stringify([initial, lower, acquisition.describe('commentary')])).not.toMatch(/SYNTHETIC_|ANONYMOUS_FIXTURE|LOGGED_IN_FIXTURE|media\.douyincdn|Cookie|User-Agent/)
      expect(cookieHeader).toHaveBeenCalledTimes(3)
      expect(runYtDlp).not.toHaveBeenCalled()
      expect(fetchImpl).toHaveBeenCalledTimes(3)
    } finally { acquisition.dispose() }
  })

  it('pins auto-selected Douyin tier on reconnect, falls back only on quality-unavailable, and never falls back on invalid share links', async () => {
    type Dependencies = ConstructorParameters<typeof Acquisition>[0]
    const listeners = new Set<(value: BufferState) => void>()
    const subscriberStates: BufferState[] = []
    let prepare: (() => Promise<BufferInput>) | undefined
    let phase = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      phase += 1
      const room = syntheticDouyinRoom()
      const pull = JSON.parse(room.stream_url.live_core_sdk_data.pull_data.stream_data) as { data: Record<string, unknown> }
      if (phase === 1) {
        // Initial auto load: only 'sd' (rank 40) is offered so auto selects 'sd'.
        delete pull.data.origin
      } else if (phase === 2) {
        // Reconnect #1: higher-ranked 'origin' (rank 100) appears; pinned auto must stay on 'sd' (rotating FLV -> HLS) instead of drifting up.
      } else if (phase === 3) {
        // Reconnect #2: 'sd' vanishes -> missing-quality failure carries reason='quality-unavailable' and falls back once to 'auto' ('origin').
        delete pull.data.sd
      } else if (phase === 4) {
        // Fallback auto re-resolve still returns 'origin'.
        delete pull.data.sd
      } else {
        // Reconnect #3: invalid share page without room info returns unsupported-url WITHOUT reason='quality-unavailable'; must NOT trigger auto fallback.
        return new Response('<html>not a douyin room</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      }
      room.stream_url.live_core_sdk_data.pull_data.stream_data = JSON.stringify(pull).replaceAll('SYNTHETIC_', `SYNTHETIC_${phase}_`)
      return new Response(syntheticDouyinPage(room), { headers: { 'set-cookie': 'ttwid=ANONYMOUS_FIXTURE; Path=/' } })
    })
    const mediaInput = vi.fn<NonNullable<Dependencies['mediaInput']>>(async () => ({
      url: 'http://127.0.0.1:19000/media/fixture',
      proxyUrl: '',
    }))
    const proxy = resolveConfig({}).proxy
    const logins = { cookieHeader: vi.fn(async () => ''), login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() }
    const runYtDlp = vi.fn()
    const host = createInProcessPluginHost({ proxy, fetchImpl, runYtDlp, logins, dns: async () => ['8.8.8.8'] })
    const acquisition = new Acquisition({
      proxy,
      fetchImpl,
      mediaInput,
      runYtDlp,
      platformHost: host.platformHost,
      logins,
      buffer: {
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
        start: vi.fn(async (role, resolve) => {
          prepare = resolve
          await resolve()
          for (const listener of listeners) listener({ role, state: 'ready', seconds: 4, hasVideo: true, completeSegments: 1, generation: 'g1' })
          return { url: 'app://app/buffer/fixture/commentary/g1/index.m3u8', generation: 'g1' }
        }),
        stop: vi.fn(async () => {}),
      },
    })
    const origDispose = acquisition.dispose.bind(acquisition)
    acquisition.dispose = () => { origDispose(); host.dispose() }
    const unsub = acquisition.subscribe(state => subscriberStates.push(state))
    try {
      const initial = await acquisition.resolve('https://live.douyin.com/100', 'douyin', 'commentary')
      expect(initial).toMatchObject({ ok: true, stream: { quality: 'sd' } })

      // Reconnect #1: even though higher-ranked 'origin' appeared, pinned auto stays on 'sd' and rotates FLV -> HLS.
      const r1 = await prepare!()
      r1.onRunPublished?.({ url: 'app://app/buffer/fixture/commentary/g1/index.m3u8', generation: 'g1', containerRotated: false })
      expect(acquisition.describe('commentary')).toMatchObject({ quality: 'sd' })
      expect(mediaInput.mock.calls[1]?.[0]).toBe('https://media.douyincdn.com/fixture-low.m3u8?sign=SYNTHETIC_2_LOW')

      // Reconnect #2: 'sd' disappeared -> explicit fallback to 'auto' ('origin') with propagated downgrade note.
      const r2 = await prepare!()
      r2.onRunPublished?.({ url: 'app://app/buffer/fixture/commentary/g1/index.m3u8', generation: 'g1', containerRotated: false })
      await new Promise(resolve => setTimeout(resolve, 0))
      const described = acquisition.describe('commentary')
      expect(described).toMatchObject({ quality: 'origin' })
      expect(described?.notes?.some(note => note.includes('原画质暂不可用'))).toBe(true)
      expect(subscriberStates.at(-1)?.stream?.notes?.some(note => note.includes('原画质暂不可用'))).toBe(true)

      // Reconnect #3: non-quality unsupported-url (e.g. invalid share link without reason='quality-unavailable')
      // must NOT trigger an 'auto' fallback re-resolve.
      const resolveSpy = vi.spyOn(platformResolvers, 'resolveStream').mockResolvedValueOnce({
        ok: false,
        failure: {
          code: 'unsupported-url',
          message: '无法从抖音分享链接识别直播间',
          hint: '请检查分享链接',
        },
      })
      try {
        await expect(prepare!()).rejects.toThrow()
        expect(resolveSpy).toHaveBeenCalledTimes(1)
      } finally {
        resolveSpy.mockRestore()
      }
    } finally {
      unsub()
      acquisition.dispose()
    }
  })
})
