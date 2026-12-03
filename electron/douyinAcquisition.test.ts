import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../server/config'
import { syntheticDouyinPage, syntheticDouyinRoom } from '../server/platforms/fixtures/douyinFixture'
import { Acquisition } from './acquisition'
import type { BufferInput, BufferState } from './bufferManager'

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
    const cookieHeader = vi.fn(async (platform: 'douyu' | 'douyin', url?: string) => {
      expect(platform).toBe('douyin')
      expect(url).toBe('https://live.douyin.com/100')
      return 'sessionid=LOGGED_IN_FIXTURE'
    })
    const acquisition = new Acquisition({ proxy: resolveConfig({}).proxy, fetchImpl, mediaInput, runYtDlp,
      logins: { cookieHeader, login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() },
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

  it('pins auto-selected Douyin tier on reconnect and falls back explicitly with a propagated note when that tier vanishes', async () => {
    type Dependencies = ConstructorParameters<typeof Acquisition>[0]
    const listeners = new Set<(value: BufferState) => void>()
    const subscriberStates: BufferState[] = []
    let prepare: (() => Promise<BufferInput>) | undefined
    let phase = 0
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      phase += 1
      const room = syntheticDouyinRoom()
      const pull = JSON.parse(room.stream_url.live_core_sdk_data.pull_data.stream_data) as { data: Record<string, unknown> }
      if (phase === 2) {
        // Reconnect #1: a higher tier ('uhd') appears; auto-pinned reconnect must stay on 'origin' and rotate FLV -> HLS.
        pull.data.uhd = structuredClone(pull.data.origin)
      } else if (phase >= 3) {
        // Reconnect #2: 'origin' vanishes; explicit fallback to 'auto' selects 'sd' and emits a downgrade note.
        delete pull.data.origin
      }
      room.stream_url.live_core_sdk_data.pull_data.stream_data = JSON.stringify(pull).replaceAll('SYNTHETIC_', `SYNTHETIC_${phase}_`)
      return new Response(syntheticDouyinPage(room), { headers: { 'set-cookie': 'ttwid=ANONYMOUS_FIXTURE; Path=/' } })
    })
    const mediaInput = vi.fn<NonNullable<Dependencies['mediaInput']>>(async () => ({
      url: 'http://127.0.0.1:19000/media/fixture',
      proxyUrl: '',
    }))
    const acquisition = new Acquisition({
      proxy: resolveConfig({}).proxy,
      fetchImpl,
      mediaInput,
      runYtDlp: vi.fn(),
      logins: { cookieHeader: vi.fn(async () => ''), login: vi.fn(), logout: vi.fn(), loginStatus: vi.fn() },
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
    const unsub = acquisition.subscribe(state => subscriberStates.push(state))
    try {
      const initial = await acquisition.resolve('https://live.douyin.com/100', 'douyin', 'commentary')
      expect(initial).toMatchObject({ ok: true, stream: { quality: 'origin' } })

      // Reconnect #1 stays pinned on 'origin' (rotated to HLS) instead of drifting to newly-appeared 'uhd'.
      const r1 = await prepare!()
      r1.onRunPublished?.({ url: 'app://app/buffer/fixture/commentary/g1/index.m3u8', generation: 'g1', containerRotated: false })
      expect(acquisition.describe('commentary')).toMatchObject({ quality: 'origin' })
      expect(mediaInput.mock.calls[1]?.[0]).toBe('https://media.douyincdn.com/fixture-high.m3u8?sign=SYNTHETIC_2_HIGH')

      // Reconnect #2: 'origin' disappeared -> falls back explicitly to 'sd' with a propagated downgrade note.
      const r2 = await prepare!()
      r2.onRunPublished?.({ url: 'app://app/buffer/fixture/commentary/g1/index.m3u8', generation: 'g1', containerRotated: false })
      await new Promise(resolve => setTimeout(resolve, 0))
      const described = acquisition.describe('commentary')
      expect(described).toMatchObject({ quality: 'sd' })
      expect(described?.notes?.some(note => note.includes('原画质暂不可用'))).toBe(true)
      expect(subscriberStates.at(-1)?.stream?.notes?.some(note => note.includes('原画质暂不可用'))).toBe(true)
    } finally {
      unsub()
      acquisition.dispose()
    }
  })
})
