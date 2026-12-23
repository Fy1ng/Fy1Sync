/**
 * Extra streams: one stable video per id, closing disposes it, the add form sends what was
 * typed, and seek keys on a focused window do not reach the player's own shortcuts.
 * Mounted under StrictMode, which runs every effect's cleanup once before running it again.
 */

import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { FeatureEvent } from '../../../electron/featureContracts'
import type { StreamSessionView, StreamSessionsSnapshot } from '../../../electron/streamSessions'
import { BrowserLoginImportProvider } from '../login/BrowserLoginImport'
import { ExtraStreams, openInputFor, reconcileIncomingSnapshot } from './ExtraStreams'
import { pluginHost } from '../../plugins/pluginHost'
import * as loginStatusModule from '../login/status'
import { notifyLoginStateChanged } from '../../core/loginEvents'
import { MediaRegistry } from './mediaRegistry'
import { FOCUS_AUTO_PAUSE_DELAY_MS, StreamWindow } from './StreamWindow'
import { WORKSPACE_STORAGE_KEY } from './workspaceState'
import { MAX_ENTRIES, arrangeStreams, boundLayout, clampRect, defaultRect, movedRect, pruneLayout, readLayout, readLayoutPreference, resizedRect,
  selectLayoutMode, writeLayout, writeLayoutPreference } from './layout'
import type { MediaError } from '../../media/hlsController'

const fakes = vi.hoisted(() => ({ created: [] as FakeMediaShape[] }))
interface FakeMediaShape {
  id: string
  video: HTMLVideoElement
  disposed: boolean
  load: ReturnType<typeof vi.fn>
  isLive: ReturnType<typeof vi.fn>
  pauseForHidden: ReturnType<typeof vi.fn>
  resumeFromHidden: ReturnType<typeof vi.fn>
  emitError: (error: MediaError | null) => void
  controls: { seekBy: ReturnType<typeof vi.fn>; returnToLive: ReturnType<typeof vi.fn>; toggleNativePip: ReturnType<typeof vi.fn> }
}

vi.mock('../../media/independentMedia', () => ({
  IndependentMedia: class {
    readonly video: HTMLVideoElement
    disposed = false
    load = vi.fn(async () => {})
    isLive = vi.fn(() => true)
    pauseForHidden = vi.fn(() => {
      if (this.disposed || this.video.paused) return false
      this.video.pause()
      return true
    })
    resumeFromHidden = vi.fn(async () => {
      if (this.disposed) return false
      await this.video.play()
      return true
    })
    private readonly errorListeners = new Set<(error: MediaError | null) => void>()
    subscribeErrors(listener: (error: MediaError | null) => void): () => void { this.errorListeners.add(listener); listener(null); return () => { this.errorListeners.delete(listener) } }
    emitError(error: MediaError | null): void { for (const listener of this.errorListeners) listener(error) }
    controls = {
      seekBy: vi.fn(async () => ({ ok: true, target: 0, clamped: true, reason: null })),
      returnToLive: vi.fn(async () => ({ ok: true, target: 10, clamped: false, reason: null })),
      toggleNativePip: vi.fn(async () => ({ ok: false, active: false, reason: 'unsupported' })),
    }
    constructor(readonly id: string) {
      this.video = document.createElement('video')
      this.video.dataset.streamId = id
      this.video.muted = true
      fakes.created.push(this as unknown as FakeMediaShape)
    }
    mount(container: HTMLElement | null): void {
      if (this.disposed || !container) { this.video.remove(); return }
      if (this.video.parentElement !== container) container.appendChild(this.video)
    }
    dispose(): void { this.disposed = true; this.video.remove() }
  },
}))

const ID = `stream-${'a'.repeat(32)}`
const ID_2 = `stream-${'b'.repeat(32)}`

function view(id: string, patch: Partial<StreamSessionView> = {}): StreamSessionView {
  return {
    id: id as StreamSessionView['id'],
    input: '6979222',
    phase: 'ready',
    stream: {
      platform: 'douyu', url: `/media/${id}.m3u8`, kind: 'hls', label: '斗鱼 6979222', channel: '6979222', requiresProxy: false,
      qualities: [{ id: 'origin', label: '原画' }, { id: 'hd', label: '超清' }], quality: 'origin',
    },
    buffer: null,
    error: null,
    ...patch,
  }
}

let listeners: Array<(event: FeatureEvent) => void>
let sessions: StreamSessionView[]
let invoke: ReturnType<typeof vi.fn>

const snapshot = (): StreamSessionsSnapshot => ({ maxExtraStreams: 16, sessions: structuredClone(sessions) })
const push = (data: StreamSessionsSnapshot): void => act(() => { for (const listener of listeners) listener({ topic: 'streams', data }) })
const flush = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
  pluginHost.applyRuntimeSnapshot({ safeMode: false, hostState: 'idle', crashCount: 0, plugins: [], platforms: [], builtinPlatformsEnabled: true })
  fakes.created.length = 0
  listeners = []
  sessions = [view(ID)]
  invoke = vi.fn(async (method: string, args: unknown) => {
    switch (method) {
      case 'getStreamSessions': return { ok: true, value: snapshot() }
      case 'getEnhancedPip': return { ok: true, value: { phase: 'closed', streamId: null } }
      case 'closeStreamSession': {
        sessions = sessions.filter((item) => item.id !== (args as { id: string }).id)
        return { ok: true, value: snapshot() }
      }
      case 'openStreamSession': {
        const opened = view(ID_2, { input: (args as { input: string }).input, phase: 'opening', stream: null })
        sessions = [...sessions, opened]
        return { ok: true, value: opened }
      }
      case 'switchStreamSessionQuality': return { ok: true, value: view(ID) }
      default: return { ok: false, code: 'unexpected', message: method }
    }
  })
  vi.stubGlobal('streamSyncer', {
    invoke: invoke as unknown as StreamSyncerBridge['invoke'],
    subscribeDanmaku: () => () => {},
    subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
      listeners.push(listener)
      return () => { listeners = listeners.filter((item) => item !== listener) }
    },
  } satisfies StreamSyncerBridge)
})

afterEach(() => {
  pluginHost.resetForTest()
  vi.unstubAllGlobals()
})

function renderStreams(adding = false, onAddingChange = vi.fn()) {
  const tree = (open: boolean) => (
    <StrictMode><div className="studio"><ExtraStreams adding={open} onAddingChange={onAddingChange} /></div></StrictMode>
  )
  const utils = render(tree(adding))
  return { ...utils, onAddingChange, rerenderWith: (open: boolean) => utils.rerender(tree(open)) }
}

const windowFor = (id: string): HTMLElement => document.querySelector<HTMLElement>(`.xs-window[data-stream-id="${id}"]`)!

describe('extra stream windows', () => {
  it('keeps exactly one video per id through StrictMode, snapshots and re-renders', async () => {
    const { rerenderWith } = renderStreams()
    await flush()
    const videos = document.querySelectorAll(`video[data-stream-id="${ID}"]`)
    expect(videos).toHaveLength(1)
    const first = videos[0]
    expect(fakes.created).toHaveLength(1)
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)

    // A buffer report is a new snapshot with the same source; it must not reload or rebuild.
    push({ maxExtraStreams: 16, sessions: [view(ID, { buffer: { role: ID as never, state: 'ready', seconds: 3 } })] })
    rerenderWith(true)
    rerenderWith(false)
    fireEvent.pointerDown(windowFor(ID))
    await flush()
    expect(document.querySelector(`video[data-stream-id="${ID}"]`)).toBe(first)
    expect(fakes.created).toHaveLength(1)
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)
    expect(windowFor(ID)).toHaveClass('is-selected')
  })

  it('switches through wall presets, borderless, and floating without remounting video or losing floating positions', async () => {
    const legacyKey = 'studio.extraStreams.layout.v1'
    const legacy = JSON.stringify({ [ID]: { x: 35, y: 80, w: 300, h: 200 } })
    localStorage.setItem(legacyKey, legacy)
    const { container } = renderStreams(true)
    await flush()
    const node = windowFor(ID)
    const video = node.querySelector('video')
    const stage = container.querySelector('.streams-stage')
    expect(stage).toHaveAttribute('data-split', 'wall')
    expect(screen.getByRole('radio', { name: '平铺分屏' })).toBeChecked()
    expect(node.querySelector('.xs-resize')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /上下两分/ }))
    expect(stage).toHaveAttribute('data-split', 'wall')
    expect(screen.getByRole('separator', { name: '分屏分隔线' })).toHaveAttribute('aria-orientation', 'horizontal')

    fireEvent.click(screen.getByRole('button', { name: /四分/ }))
    expect(document.querySelectorAll('.xs-empty-slot')).toHaveLength(2)

    fireEvent.click(screen.getByRole('switch', { name: /无边界模式/ }))
    expect(stage).toHaveAttribute('data-borderless', 'true')

    fireEvent.click(screen.getByRole('radio', { name: '悬浮窗' }))
    expect(stage).not.toHaveAttribute('data-split')
    expect(node.querySelector('.xs-resize')).not.toBeNull()
    expect(node).toHaveStyle({ left: '35px', top: '80px', width: '300px', height: '200px' })
    expect(localStorage.getItem(legacyKey)).toBe(legacy)
    expect(windowFor(ID)).toBe(node)
    expect(windowFor(ID).querySelector('video')).toBe(video)
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)
  })

  it('keeps old floating positions intact and renders interactive empty slots when picking a multi-slot preset on an empty stage', async () => {
    const legacyKey = 'studio.extraStreams.layout.v1'
    const legacy = JSON.stringify({ [ID]: { x: 35, y: 80, w: 300, h: 200 } })
    localStorage.setItem(legacyKey, legacy)
    sessions = []
    const { container } = renderStreams(true)
    await flush()
    expect(container.querySelector('.streams-stage')).not.toHaveAttribute('data-split')
    fireEvent.click(screen.getByRole('button', { name: /上下两分/ }))
    expect(container.querySelector('.streams-stage')).toHaveAttribute('data-split', 'wall')
    expect(container.querySelectorAll('.xs-empty-slot')).toHaveLength(1)
    expect(localStorage.getItem(legacyKey)).toBe(legacy)
  })

  it('adjusts, resets, and remembers BSP divider ratios within the measured stage', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1008)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(608)
    const { unmount } = renderStreams(true)
    await flush()
    const divider = screen.getByRole('separator', { name: '分屏分隔线' })
    expect(divider).toHaveAttribute('aria-orientation', 'vertical')
    expect(divider).toHaveAttribute('aria-valuenow', '50')
    fireEvent.keyDown(divider, { key: 'ArrowLeft' })
    const adjusted = Number(divider.getAttribute('aria-valuenow'))
    expect(adjusted).toBeLessThan(50)
    unmount()

    renderStreams(true)
    await flush()
    const restored = screen.getByRole('separator', { name: '分屏分隔线' })
    expect(Number(restored.getAttribute('aria-valuenow'))).toBe(adjusted)
    fireEvent.doubleClick(restored)
    expect(restored).toHaveAttribute('aria-valuenow', '50')
  })

  it('hot-swaps slots via pointer drag without reloading video or transferring audio, and supports temporary single-tile focus', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => ({}),
    })
    const { container } = renderStreams(false)
    await flush()

    const primaryNode = container.querySelector('.streams-primary') as HTMLElement
    const extraNode = windowFor(ID)
    const video = extraNode.querySelector('video')!
    // Unmute extra stream to prove audio ownership follows the stream entity across swap.
    fireEvent.click(within(extraNode).getByRole('button', { name: '取消静音' }))
    expect(video.muted).toBe(false)

    const initialPrimarySlot = primaryNode.getAttribute('data-slot-id')
    const initialExtraSlot = extraNode.getAttribute('data-slot-id')
    expect(initialPrimarySlot).toBe('slot-0')
    expect(initialExtraSlot).toBe('slot-1')

    // Drag the extra window header over the primary slot (x = 150, y = 200) to hot-swap.
    const head = extraNode.querySelector('.xs-head') as HTMLElement
    fireEvent.pointerDown(head, { button: 0, pointerId: 11, clientX: 750, clientY: 20 })
    fireEvent(window, Object.assign(new MouseEvent('pointermove', { clientX: 150, clientY: 200 }), { pointerId: 11 }))
    fireEvent(window, Object.assign(new MouseEvent('pointerup', { clientX: 150, clientY: 200 }), { pointerId: 11 }))

    expect(primaryNode.getAttribute('data-slot-id')).toBe('slot-1')
    expect(extraNode.getAttribute('data-slot-id')).toBe('slot-0')
    expect(windowFor(ID)).toBe(extraNode)
    expect(windowFor(ID).querySelector('video')).toBe(video)
    expect(video.muted).toBe(false)
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)

    // Temporary single-tile focus keeps non-focused panes mounted behind and exits on Escape.
    fireEvent.click(within(extraNode).getByRole('button', { name: '聚焦放大' }))
    expect(extraNode).toHaveClass('is-focused-slot')
    expect(primaryNode).toHaveClass('is-hidden-by-focus')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(extraNode).not.toHaveClass('is-focused-slot')
    expect(primaryNode).not.toHaveClass('is-hidden-by-focus')
  })

  it('splits a slot dynamically and merges space back when removing the empty slot', async () => {
    renderStreams(false)
    await flush()
    const extraNode = windowFor(ID)
    fireEvent.click(within(extraNode).getByRole('button', { name: '向下拆分' }))
    expect(document.querySelectorAll('.xs-empty-slot')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '移除此空位并合并空间' }))
    expect(document.querySelectorAll('.xs-empty-slot')).toHaveLength(0)
    expect(windowFor(ID)).not.toBeNull()
  })

  it('ignores an initial read that answers after a newer push', async () => {
    let answer: (value: unknown) => void = () => {}
    invoke.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    renderStreams()
    push({ maxExtraStreams: 16, sessions: [view(ID_2)] })
    answer({ ok: true, value: { maxExtraStreams: 16, sessions: [view(ID)] } })
    await flush()
    expect(windowFor(ID_2)).not.toBeNull()
    expect(windowFor(ID)).toBeNull()
  })

  it('closes through the backend and disposes that video', async () => {
    renderStreams()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await flush()
    expect(invoke).toHaveBeenCalledWith('closeStreamSession', { id: ID })
    expect(fakes.created[0]!.disposed).toBe(true)
    expect(windowFor(ID)).toBeNull()
  })

  it('disposes a video whose stream left the snapshot, and every video on unmount', async () => {
    sessions = [view(ID), view(ID_2)]
    const { unmount } = renderStreams()
    await flush()
    push({ maxExtraStreams: 16, sessions: [view(ID_2)] })
    await flush()
    expect(fakes.created.find((media) => media.id === ID)!.disposed).toBe(true)
    expect(fakes.created.find((media) => media.id === ID_2)!.disposed).toBe(false)
    unmount()
    await flush()
    expect(fakes.created.every((media) => media.disposed)).toBe(true)
    expect(listeners).toHaveLength(0)
  })

  it('seeks on arrow keys and keeps them from the player shortcuts', async () => {
    renderStreams()
    await flush()
    const seen: boolean[] = []
    const onWindowKey = (event: KeyboardEvent): void => { seen.push(event.defaultPrevented) }
    window.addEventListener('keydown', onWindowKey)
    const node = windowFor(ID)
    node.focus()
    expect(fireEvent.keyDown(node, { key: 'ArrowLeft', code: 'ArrowLeft' })).toBe(false)
    expect(fireEvent.keyDown(node, { key: 'ArrowRight', code: 'ArrowRight' })).toBe(false)
    window.removeEventListener('keydown', onWindowKey)
    expect(seen).toEqual([true, true])
    const controls = fakes.created[0]!.controls
    expect(controls.seekBy.mock.calls).toEqual([[-5], [5]])
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已到最新位置'))

    // The volume slider keeps its own arrows.
    expect(fireEvent.keyDown(screen.getByLabelText('音量'), { key: 'ArrowLeft' })).toBe(true)
    expect(controls.seekBy).toHaveBeenCalledTimes(2)
  })

  it('reports why the system picture-in-picture did not open', async () => {
    renderStreams()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '系统画中画' }))
    expect(fakes.created[0]!.controls.toggleNativePip).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('当前环境不支持系统画中画'))
    fireEvent.click(screen.getByRole('button', { name: '查看原始错误' }))
    expect(screen.getByRole('region', { name: '原始错误信息' })).toHaveTextContent('unsupported')
  })

  it('shows the attachment diagnostic fields and clears the failure on recovery', async () => {
    renderStreams()
    await flush()
    const media = fakes.created[0]!
    act(() => media.emitError({ fatal: true, message: 'HLS 分片失败', detail: { type: 'networkError', details: 'fragLoadError', status: 503, token: 'private-token' } }))
    fireEvent.click(await screen.findByRole('button', { name: '查看原始错误' }))
    const details = screen.getByRole('region', { name: '原始错误信息' })
    expect(JSON.parse(details.querySelector('code')!.textContent!)).toMatchObject({ message: 'HLS 分片失败', detail: { type: 'networkError', details: 'fragLoadError', status: 503, token: '[redacted]' } })
    act(() => media.emitError(null))
    expect(within(windowFor(ID)).queryByRole('button', { name: '查看原始错误' })).toBeNull()
    expect(screen.queryByText('HLS 分片失败')).toBeNull()
  })

  it('switches quality and opens the enhanced window for this stream', async () => {
    renderStreams()
    await flush()
    fireEvent.change(screen.getByLabelText('清晰度'), { target: { value: 'hd' } })
    await flush()
    expect(invoke).toHaveBeenCalledWith('switchStreamSessionQuality', { id: ID, quality: 'hd' })
    fireEvent.click(screen.getByRole('button', { name: '画中画' }))
    await flush()
    expect(invoke).toHaveBeenCalledWith('openEnhancedPip', { id: ID })
  })

  it('disables login-gated qualities in extra stream windows until the platform signs in', async () => {
    let douyuLoggedIn = false
    sessions = [view(ID, {
      stream: {
        platform: 'douyu', url: `/media/${ID}.m3u8`, kind: 'hls', label: '斗鱼 6829849', channel: '6829849', requiresProxy: false,
        qualities: [
          { id: '0', label: '原画1080P60', requiresLogin: true },
          { id: '4', label: '蓝光4M' },
          { id: '3', label: '超清' },
        ],
        quality: '4',
      },
    })]
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
      if (method === 'loginStatus') {
        return {
          ok: true,
          value: {
            douyu: { loggedIn: douyuLoggedIn },
            youtube: { loggedIn: false },
            twitch: { loggedIn: false },
            bilibili: { loggedIn: false },
            huya: { loggedIn: false },
            douyin: { loggedIn: false },
          },
        }
      }
      if (method === 'switchStreamSessionQuality') return { ok: true, value: sessions[0] }
      return { ok: false, code: 'unexpected', message: `${method}:${JSON.stringify(args)}` }
    })

    const { notifyLoginStateChanged } = await import('../../core/loginEvents')
    renderStreams()
    await flush()

    const select = screen.getByLabelText('清晰度') as HTMLSelectElement
    const options = within(select).getAllByRole('option') as HTMLOptionElement[]
    expect(options.map((item) => ({ text: item.textContent, disabled: item.disabled }))).toEqual([
      { text: '原画1080P60（需登录）', disabled: true },
      { text: '蓝光4M', disabled: false },
      { text: '超清', disabled: false },
    ])

    fireEvent.change(select, { target: { value: '0' } })
    await flush()
    expect(invoke).not.toHaveBeenCalledWith('switchStreamSessionQuality', expect.anything())

    douyuLoggedIn = true
    act(() => notifyLoginStateChanged(['douyu'], 'login'))
    await waitFor(() => expect((within(select).getAllByRole('option')[0] as HTMLOptionElement).disabled).toBe(false))
    expect(within(select).getAllByRole('option')[0]!.textContent).toBe('原画1080P60')

    fireEvent.change(select, { target: { value: '0' } })
    await flush()
    expect(invoke).toHaveBeenCalledWith('switchStreamSessionQuality', { id: ID, quality: '0' })
  })

  it('surfaces Huya 403 downgrade notices on initial extra stream load', async () => {
    const note = '虎牙拒绝播放 4K，已自动切换为 2K。请在官网确认该画质的观看权限'
    sessions = [view(ID, {
      stream: {
        platform: 'huya', url: `/media/${ID}.m3u8`, kind: 'hls', label: '虎牙 123456', channel: '123456', requiresProxy: false,
        qualities: [{ id: '20000', label: '4K', height: 2160 }, { id: '14000', label: '2K' }],
        quality: '14000',
        notes: [note],
      },
    })]
    renderStreams()
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent(note)
  })

  it('preserves IndependentMedia without reloading on same-generation no-op switch and shows alert without failure overlay on probe error', async () => {
    sessions = [view(ID, {
      bufferGeneration: 1,
      stream: {
        platform: 'bilibili', url: `/media/${ID}.m3u8`, kind: 'hls', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
        qualities: [{ id: '10000', label: '原画' }, { id: '250', label: '超清' }],
        quality: '250', bufferGeneration: 1,
      },
    })]
    let call = 0
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
      if (method === 'switchStreamSessionQuality') {
        call++
        if (call === 1) {
          // Same bufferGeneration no-op downgrade.
          return {
            ok: true,
            value: view(ID, {
              bufferGeneration: 1,
              stream: {
                ...sessions[0]!.stream!,
                quality: '250', bufferGeneration: 1,
                notes: ['所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）'],
              },
            }),
          }
        }
        // Probe failure while active buffer remains ready: phase stays ready, error populated.
        return {
          ok: true,
          value: view(ID, {
            phase: 'ready',
            bufferGeneration: 1,
            stream: sessions[0]!.stream!,
            error: '服务器返回 HTTP 403',
          }),
        }
      }
      return { ok: false, code: 'unexpected', message: `${method}:${JSON.stringify(args)}` }
    })

    const { container } = renderStreams()
    await flush()
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByLabelText('清晰度'), { target: { value: '10000' } })
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('所选画质不可用，已切换为超清（请检查哔哩哔哩登录状态或该直播间画质限制）')
    // Must NOT call load() a second time on same-generation no-op!
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByLabelText('清晰度'), { target: { value: '10000' } })
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('服务器返回 HTTP 403')
    // Must NOT cover healthy playback with a fullscreen failure overlay!
    expect(container.querySelector('.xs-overlay')).toBeNull()
    expect(fakes.created[0]!.load).toHaveBeenCalledTimes(1)
  })

  it('auto-falls back on initial Bilibili HEVC black screen and mounts third-tier fallback with accurate notice on Huya HEVC rollback', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '14100', label: '2K HDR', videoCodec: 'hevc' as const, hdr: true as const },
        { id: '0', label: '原画' },
        { id: '8000', label: '蓝光 8M' },
      ]
      sessions = [view(ID, {
        bufferGeneration: 1,
        stream: {
          platform: 'huya', url: `/media/${ID}-14100.m3u8`, kind: 'hls', label: '虎牙 123456', channel: '123456', requiresProxy: false,
          qualities, quality: '14100', videoCodec: 'hevc', bufferGeneration: 1,
        },
      })]
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          // Requested 0, backend downgraded to third tier 8000.
          const next = view(ID, {
            bufferGeneration: 2,
            stream: {
              ...sessions[0]!.stream!,
              url: `/media/${ID}-8000.m3u8`,
              quality: '8000',
              videoCodec: undefined,
              bufferGeneration: 2,
            },
          })
          sessions = [next]
          return { ok: true, value: next }
        }
        return { ok: false, code: 'unexpected', message: `${method}:${JSON.stringify(args)}` }
      })

      // Ensure the fake video has readyState < 2 before initial HEVC attachment runs waitForHevcPicture.
      const unready = vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(1)
      renderStreams()
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(10) })
        await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      } finally {
        unready.mockRestore()
      }

      expect(invoke).toHaveBeenCalledWith('switchStreamSessionQuality', { id: ID, quality: '0' })
      expect(fakes.created[0]!.load).toHaveBeenLastCalledWith(expect.objectContaining({
        url: `/media/${ID}-8000.m3u8`,
        sourceQuality: '8000',
      }))
      expect(screen.getByRole('alert')).toHaveTextContent('虎牙 2K HDR 未正常出画，已自动切换为 蓝光 8M')
    } finally {
      vi.useRealTimers()
    }
  })

  it('verifies HEVC first frame and restores previous tier when Bilibili manual switch is downgraded to another HEVC tier', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画' },
        { id: '400', label: '蓝光', videoCodec: 'hevc' as const },
        { id: '250', label: '超清' },
      ]
      sessions = [view(ID, {
        bufferGeneration: 1,
        stream: {
          platform: 'bilibili', url: `/media/${ID}-250.m3u8`, kind: 'hls', label: '哔哩哔哩直播 · 6', channel: '6', requiresProxy: false,
          qualities, quality: '250', bufferGeneration: 1,
        },
      })]
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const requested = (args as { quality: string }).quality
          if (requested === '10000') {
            // Backend downgrades 10000 -> 400/HEVC (actual !== requested).
            const next = view(ID, {
              bufferGeneration: 2,
              stream: {
                ...sessions[0]!.stream!,
                url: `/media/${ID}-400-hevc.m3u8`,
                quality: '400',
                videoCodec: 'hevc',
                bufferGeneration: 2,
              },
            })
            sessions = [next]
            return { ok: true, value: next }
          }
          const restored = view(ID, {
            bufferGeneration: 3,
            stream: {
              ...sessions[0]!.stream!,
              url: `/media/${ID}-250-restored.m3u8`,
              quality: '250',
              videoCodec: undefined,
              bufferGeneration: 3,
            },
          })
          sessions = [restored]
          return { ok: true, value: restored }
        }
        return { ok: false, code: 'unexpected', message: `${method}:${JSON.stringify(args)}` }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })

      fireEvent.change(screen.getByLabelText('清晰度'), { target: { value: '10000' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })

      expect(invoke).toHaveBeenCalledWith('switchStreamSessionQuality', { id: ID, quality: '10000' })
      expect(invoke).toHaveBeenCalledWith('switchStreamSessionQuality', { id: ID, quality: '250' })
      expect(fakes.created[0]!.load).toHaveBeenLastCalledWith(expect.objectContaining({
        url: `/media/${ID}-250-restored.m3u8`,
        sourceQuality: '250',
      }))
      expect(screen.getByRole('alert')).toHaveTextContent('哔哩哔哩 蓝光 未正常出画，已恢复原清晰度')
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels in-flight auto HEVC recovery when the user manually switches quality so stale error events cannot overwrite the manual choice', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '400', label: '蓝光' },
        { id: '250', label: '超清' },
      ]
      sessions = [view(ID, {
        bufferGeneration: 1,
        stream: {
          platform: 'bilibili',
          url: `/media/${ID}-10000-hevc.m3u8`,
          kind: 'hls',
          label: '哔哩哔哩直播 · 6',
          channel: '6',
          requiresProxy: false,
          qualities,
          quality: '10000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })]
      let resolveManual!: (value: unknown) => void
      const switchedTargets: string[] = []
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const quality = (args as { quality: string }).quality
          switchedTargets.push(quality)
          return await new Promise(resolve => { resolveManual = resolve })
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })

      // User manually switches to 400 while initial HEVC 10000 is awaiting first frame,
      // backend reports switching=true, and the old HEVC video emits an 'error' event.
      fireEvent.change(screen.getByLabelText('清晰度'), { target: { value: '400' } })
      push({ maxExtraStreams: 16, sessions: [view(ID, { ...sessions[0]!, switching: true })] })
      act(() => { video.dispatchEvent(new Event('error')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(11_000) })

      // Auto HEVC recovery MUST NOT issue a fallback request to '250'!
      expect(switchedTargets).toEqual(['400'])

      const next400 = view(ID, {
        bufferGeneration: 2,
        stream: { ...sessions[0]!.stream!, url: `/media/${ID}-400.m3u8`, quality: '400', videoCodec: undefined, bufferGeneration: 2 },
      })
      sessions = [next400]
      resolveManual({ ok: true, value: next400 })
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
      expect(switchedTargets).toEqual(['400'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('verifies the final mounted HEVC candidate even when recovery budget reaches 0 and clears black-screen failure when picture decodes', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '20000', label: '4K', videoCodec: 'hevc' as const },
        { id: '14100', label: '2K HDR', videoCodec: 'hevc' as const, hdr: true as const },
        { id: '10000', label: '原画 HEVC', videoCodec: 'hevc' as const },
        { id: '8000', label: '蓝光 8M', videoCodec: 'hevc' as const },
      ]
      sessions = [view(ID, {
        bufferGeneration: 1,
        stream: {
          platform: 'huya',
          url: `/media/${ID}-20000.m3u8`,
          kind: 'hls',
          label: '虎牙 123456',
          channel: '123456',
          requiresProxy: false,
          qualities,
          quality: '20000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })]
      let hops = 0
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          hops++
          const quality = (args as { quality: string }).quality
          if (hops === 3) {
            const v = fakes.created[0]!.video
            Object.defineProperty(v, 'readyState', { configurable: true, value: 4 })
            Object.defineProperty(v, 'videoWidth', { configurable: true, value: 1920 })
            Object.defineProperty(v, 'videoHeight', { configurable: true, value: 1080 })
          }
          const updated = view(ID, {
            bufferGeneration: hops + 1,
            stream: { ...sessions[0]!.stream!, url: `/media/${ID}-${quality}.m3u8`, quality, videoCodec: 'hevc', bufferGeneration: hops + 1 },
          })
          sessions = [updated]
          return { ok: true, value: updated }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      expect(hops).toBe(3)
      // Must NOT misreport the final working HEVC candidate as black-screen failure!
      expect(screen.queryByText(/请切换清晰度/)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues auto HEVC recovery across real backend switching:true pushes when an intermediate fallback hop fails preserving the bad stream', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '400', label: '蓝光' },
        { id: '250', label: '超清' },
      ]
      const initial = view(ID, {
        bufferGeneration: 1,
        switching: false,
        stream: {
          platform: 'bilibili',
          url: `/media/${ID}-10000.m3u8`,
          kind: 'hls',
          label: '哔哩哔哩 6',
          channel: '6',
          requiresProxy: false,
          qualities,
          quality: '10000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })
      sessions = [initial]
      const requested: string[] = []
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const quality = (args as { quality: string }).quality
          requested.push(quality)
          // Simulate real StreamSessions backend pushing switching:true before settling.
          sessions = [{ ...sessions[0]!, switching: true }]
          push(snapshot())
          await Promise.resolve()
          if (quality === '400') {
            const keptBad = { ...initial, switching: false, error: '蓝光不可用' }
            sessions = [keptBad]
            push(snapshot())
            return { ok: true, value: keptBad }
          }
          const recovered = view(ID, {
            bufferGeneration: 2,
            switching: false,
            error: null,
            stream: { ...initial.stream!, url: `/media/${ID}-250.m3u8`, quality: '250', videoCodec: undefined, bufferGeneration: 2 },
          })
          sessions = [recovered]
          push(snapshot())
          return { ok: true, value: recovered }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      expect(requested).toEqual(['400', '250'])
      expect(screen.getByText(/已自动切换为 超清/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues auto HEVC recovery to 250 when the dying old buffer pushes phase=failed before 400 fails', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '400', label: '蓝光' },
        { id: '250', label: '超清' },
      ]
      const initial = view(ID, {
        bufferGeneration: 1,
        switching: false,
        stream: {
          platform: 'bilibili',
          url: `/media/${ID}-10000.m3u8`,
          kind: 'hls',
          label: '哔哩哔哩 6',
          channel: '6',
          requiresProxy: false,
          qualities,
          quality: '10000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })
      sessions = [initial]
      const requested: string[] = []
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const quality = (args as { quality: string }).quality
          requested.push(quality)
          if (quality === '400') {
            // Simulate old buffer dying mid-recovery so backend pushes phase='failed' BEFORE 400 settles!
            const failedOld = { ...initial, phase: 'failed' as const, switching: true, error: '旧缓冲已断开' }
            sessions = [failedOld]
            push(snapshot())
            await Promise.resolve()
            const failed400 = { ...initial, phase: 'failed' as const, switching: false, error: '蓝光不可用' }
            sessions = [failed400]
            push(snapshot())
            return { ok: true, value: failed400 }
          }
          const recovered = view(ID, {
            bufferGeneration: 2,
            phase: 'ready',
            switching: false,
            error: null,
            stream: { ...initial.stream!, url: `/media/${ID}-250.m3u8`, quality: '250', videoCodec: undefined, bufferGeneration: 2 },
          })
          sessions = [recovered]
          push(snapshot())
          return { ok: true, value: recovered }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })

      expect(requested).toEqual(['400', '250'])
      expect(screen.getByText(/已自动切换为 超清/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents a late-settling cancelled auto HEVC recovery finally block from clearing a newer recovery loop active flags', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '400', label: '蓝光' },
        { id: '250', label: '超清' },
      ]
      const gen1 = view(ID, {
        bufferGeneration: 1,
        switching: false,
        stream: {
          platform: 'bilibili',
          url: `/media/${ID}-10000-g1.m3u8`,
          kind: 'hls',
          label: '哔哩哔哩 6',
          channel: '6',
          requiresProxy: false,
          qualities,
          quality: '10000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })
      const gen2 = view(ID, {
        bufferGeneration: 2,
        switching: false,
        stream: {
          ...gen1.stream!,
          url: `/media/${ID}-10000-g2.m3u8`,
          bufferGeneration: 2,
        },
      })
      sessions = [gen1]
      const requested: string[] = []
      let resolveOldA!: (v: unknown) => void
      let resolveNewB400!: (v: unknown) => void
      let callIdx = 0
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const quality = (args as { quality: string }).quality
          requested.push(quality)
          callIdx += 1
          if (callIdx === 1) {
            return new Promise(resolve => { resolveOldA = resolve })
          }
          if (callIdx === 2) {
            return new Promise(resolve => { resolveNewB400 = resolve })
          }
          const recovered = view(ID, {
            bufferGeneration: 3,
            phase: 'ready',
            switching: false,
            error: null,
            stream: { ...gen2.stream!, url: `/media/${ID}-250.m3u8`, quality: '250', videoCodec: undefined, bufferGeneration: 3 },
          })
          sessions = [recovered]
          push(snapshot())
          return { ok: true, value: recovered }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      // Gen 1 times out and starts hanging recovery A (call #1).
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      expect(requested).toEqual(['400'])

      // New HEVC stream gen 2 replaces gen 1 while A is still pending; gen 2 times out and starts recovery B (call #2).
      sessions = [gen2]
      push(snapshot())
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      expect(requested).toEqual(['400', '400'])

      // Now old cancelled A settles LATE (running A's finally block) -> MUST NOT clear B's autoSwitchingRef!
      await act(async () => {
        resolveOldA({ ok: false, code: 'stream-cancelled', message: 'cancelled' })
        await Promise.resolve()
      })
      // Dying old buffer pushes phase='failed' on B while B's 400 is still pending -> B MUST survive and continue to 250!
      sessions = [{ ...gen2, phase: 'failed', switching: true, error: '旧缓冲断开' }]
      push(snapshot())
      await act(async () => {
        resolveNewB400({ ok: true, value: { ...gen2, phase: 'failed', switching: false, error: '蓝光不可用' } })
        await vi.advanceTimersByTimeAsync(50)
      })

      expect(requested).toEqual(['400', '400', '250'])
      expect(screen.getByText(/已自动切换为 超清/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-triggers HEVC first-frame verification when a manual quality switch fails and preserves the exact same unverified HEVC stream', async () => {
    vi.useFakeTimers()
    try {
      const qualities = [
        { id: '10000', label: '原画', videoCodec: 'hevc' as const },
        { id: '400', label: '蓝光' },
        { id: '250', label: '超清' },
      ]
      const initial = view(ID, {
        bufferGeneration: 1,
        switching: false,
        stream: {
          platform: 'bilibili',
          url: `/media/${ID}-10000.m3u8`,
          kind: 'hls',
          label: '哔哩哔哩 6',
          channel: '6',
          requiresProxy: false,
          qualities,
          quality: '10000',
          videoCodec: 'hevc',
          bufferGeneration: 1,
        },
      })
      sessions = [initial]
      const requested: string[] = []
      let manualCall = true
      invoke.mockImplementation(async (method: string, args: unknown) => {
        if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
        if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
        if (method === 'switchStreamSessionQuality') {
          const quality = (args as { quality: string }).quality
          requested.push(quality)
          if (manualCall) {
            manualCall = false
            const preserved = { ...initial, switching: false, error: '蓝光切档失败' }
            sessions = [preserved]
            return { ok: true, value: preserved }
          }
          const recovered = view(ID, {
            bufferGeneration: 2,
            switching: false,
            error: null,
            stream: { ...initial.stream!, url: `/media/${ID}-${quality}.m3u8`, quality, videoCodec: undefined, bufferGeneration: 2 },
          })
          sessions = [recovered]
          return { ok: true, value: recovered }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      renderStreams()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      const video = fakes.created[0]!.video
      Object.defineProperty(video, 'readyState', { configurable: true, value: 1 })
      // User starts a manual switch before the 10s initial HEVC check completes; it fails preserving same url/gen.
      await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
      const qualitySelect = screen.getByLabelText('清晰度')
      fireEvent.change(qualitySelect, { target: { value: '400' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(20) })
      expect(requested).toEqual(['400'])

      // After the failed manual switch, HEVC verification MUST automatically restart on 10000 and recover!
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500) })
      await act(async () => { await vi.advanceTimersByTimeAsync(50) })
      expect(requested).toHaveLength(2)
      expect(screen.getByText(/未正常出画，已自动切换为/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts muted and unmutes from its own button', async () => {
    renderStreams()
    await flush()
    const video = fakes.created[0]!.video
    expect(video.muted).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '取消静音' }))
    expect(video.muted).toBe(false)
    expect(screen.getByRole('button', { name: '静音' })).toBeInTheDocument()
  })

  it('shows the failure and retries through the backend', async () => {
    sessions = [view(ID, { phase: 'failed', stream: null, error: '直播间未开播' })]
    renderStreams()
    await flush()
    expect(screen.getByText('直播间未开播')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    await flush()
    expect(invoke).toHaveBeenCalledWith('restartStreamSession', { id: ID })
  })

  it('clears dragging state when pointer capture is lost, fails, window blurs, or layout switches to split', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1008)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(608)
    writeLayoutPreference({ mode: 'floating', direction: 'side-by-side', ratio: 0.5 })
    const { unmount } = renderStreams(true)
    await flush()
    const win = windowFor(ID)!
    const head = win.querySelector('.xs-head') as HTMLElement

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    fireEvent.pointerDown(head, { button: 0, pointerId: 1, clientX: 50, clientY: 50, buttons: 1 })
    fireEvent.pointerMove(head, { pointerId: 1, clientX: 90, clientY: 80, buttons: 1 })
    expect(win.getAttribute('data-window-dragging')).toBe('true')

    // pointerup followed by lostpointercapture commits exactly once.
    setItemSpy.mockClear()
    fireEvent.pointerUp(head, { pointerId: 1 })
    fireEvent.lostPointerCapture(head, { pointerId: 1 })
    expect(win.getAttribute('data-window-dragging')).toBeNull()
    expect(setItemSpy.mock.calls.filter(([key]) => key === 'studio.extraStreams.layout.v1')).toHaveLength(1)

    // Window blur cancels an active drag without committing a new rect.
    const beforeBlur = readLayout()[ID]
    setItemSpy.mockClear()
    fireEvent.pointerDown(head, { button: 0, pointerId: 2, clientX: 50, clientY: 50, buttons: 1 })
    fireEvent.pointerMove(head, { pointerId: 2, clientX: 110, clientY: 95, buttons: 1 })
    expect(win.getAttribute('data-window-dragging')).toBe('true')

    fireEvent(window, new Event('blur'))
    expect(win.getAttribute('data-window-dragging')).toBeNull()
    expect(readLayout()[ID]).toEqual(beforeBlur)
    expect(setItemSpy.mock.calls.filter(([key]) => key === 'studio.extraStreams.layout.v1')).toHaveLength(0)

    // Pointer move after capture failure tracks on window and ends immediately if primary button is already released.
    const origSetCapture = head.setPointerCapture
    head.setPointerCapture = () => { throw new Error('capture-failed') }
    const beforeFallback = readLayout()[ID]!
    fireEvent.pointerDown(head, { button: 0, pointerId: 4, clientX: 100, clientY: 50, buttons: 1 })
    const windowDragMove = Object.assign(new MouseEvent('pointermove', { clientX: 60, clientY: 80, buttons: 1 }), { pointerId: 4, pointerType: 'mouse' })
    fireEvent(window, windowDragMove)
    expect(win.getAttribute('data-window-dragging')).toBe('true')
    const windowReleasedMove = Object.assign(new MouseEvent('pointermove', { clientX: 55, clientY: 85, buttons: 0 }), { pointerId: 4, pointerType: 'mouse' })
    fireEvent(window, windowReleasedMove)
    expect(win.getAttribute('data-window-dragging')).toBeNull()
    expect(readLayout()[ID]!.x).toBe(beforeFallback.x - 40)
    head.setPointerCapture = origSetCapture
    setItemSpy.mockRestore()

    const resize = win.querySelector('.xs-resize') as HTMLElement
    fireEvent.pointerDown(resize, { button: 0, pointerId: 3, clientX: 300, clientY: 200, buttons: 1 })
    fireEvent.pointerMove(resize, { pointerId: 3, clientX: 360, clientY: 250, buttons: 1 })
    expect(win.getAttribute('data-window-dragging')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: '平铺分屏' }))
    expect(windowFor(ID)!.getAttribute('data-window-dragging')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '悬浮窗' }))
    expect(windowFor(ID)!.getAttribute('data-window-dragging')).toBeNull()

    // Unmounting mid-drag removes all window listeners cleanly.
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const headAgain = windowFor(ID)!.querySelector('.xs-head') as HTMLElement
    fireEvent.pointerDown(headAgain, { button: 0, pointerId: 5, clientX: 50, clientY: 50, buttons: 1 })
    unmount()
    expect(removeSpy).toHaveBeenCalledWith('pointerup', expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith('pointercancel', expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith('blur', expect.any(Function))
  })
})

describe('the add form', () => {
  it('opens the typed room with the chosen platform, keeps the panel open, and clears the input', async () => {
    const { onAddingChange } = renderStreams(true)
    await flush()
    const field = screen.getByLabelText('直播间房间号或链接')
    fireEvent.change(field, { target: { value: '6979222' } })
    fireEvent.click(screen.getByRole('radio', { name: '哔哩哔哩' }))
    fireEvent.submit(field.closest('form')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('openStreamSession', { input: '6979222', platform: 'bilibili', preferHighestQuality: true })
    expect(onAddingChange).not.toHaveBeenCalledWith(false)
    expect(field).toHaveValue('')
    expect(windowFor(ID_2)).not.toBeNull()
  })

  it('keeps the panel open when opening live search or while a modal dialog is open above it', async () => {
    const onAddingChange = vi.fn()
    const onOpenSearch = vi.fn()
    render(
      <StrictMode>
        <div className="studio">
          <ExtraStreams adding onAddingChange={onAddingChange} onOpenSearch={onOpenSearch} />
        </div>
      </StrictMode>,
    )
    await flush()
    fireEvent.click(screen.getByRole('button', { name: '搜索直播间' }))
    expect(onOpenSearch).toHaveBeenCalledOnce()
    expect(onAddingChange).not.toHaveBeenCalledWith(false)

    // While an open modal <dialog> (e.g. LiveSearchSheet) sits above the panel, neither Escape nor clicks close it.
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(window, { key: 'Escape' })
      fireEvent.pointerDown(dialog)
      expect(onAddingChange).not.toHaveBeenCalledWith(false)
    } finally {
      dialog.remove()
    }

    // Once the modal dialog closes, Escape dismisses the panel normally.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onAddingChange).toHaveBeenCalledWith(false)
  })

  it('routes the first stream to the empty primary stage and sends subsequent streams to extra sessions', async () => {
    sessions = []
    let mainEmpty = true
    const loadIntoMain = vi.fn(async () => {
      mainEmpty = false
      return { ok: true as const }
    })
    const onAddingChange = vi.fn()
    const makeTree = () => (
      <StrictMode>
        <div className="studio">
          <ExtraStreams
            adding
            onAddingChange={onAddingChange}
            primaryFallback={{
              isMainEmpty: () => mainEmpty,
              loadIntoMain,
            }}
          />
        </div>
      </StrictMode>
    )
    const { rerender } = render(makeTree())
    await flush()

    // First room routes to primary stage instead of opening an extra stream session.
    const field = screen.getByLabelText('直播间房间号或链接')
    fireEvent.change(field, { target: { value: '6979222' } })
    fireEvent.click(screen.getByRole('radio', { name: '哔哩哔哩' }))
    fireEvent.submit(field.closest('form')!)
    await flush()

    expect(loadIntoMain).toHaveBeenCalledWith('6979222', 'bilibili', undefined)
    expect(invoke).not.toHaveBeenCalledWith('openStreamSession', expect.anything())
    expect(field).toHaveValue('')
    expect(onAddingChange).not.toHaveBeenCalledWith(false)

    // Rerender with main populated -> second room opens as an extra stream session.
    rerender(makeTree())
    fireEvent.change(field, { target: { value: '888888' } })
    fireEvent.submit(field.closest('form')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('openStreamSession', { input: '888888', platform: 'bilibili', preferHighestQuality: true })
  })

  it('opens a Huya vanity room using the selected platform', async () => {
    renderStreams(true)
    await flush()
    const field = screen.getByLabelText('直播间房间号或链接')
    fireEvent.change(field, { target: { value: 'kpl' } })
    fireEvent.click(screen.getByRole('radio', { name: '虎牙' }))
    fireEvent.submit(field.closest('form')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('openStreamSession', { input: 'kpl', platform: 'huya', preferHighestQuality: true })
  })

  it('shows the backend refusal and stays open', async () => {
    invoke.mockImplementation(async (method: string) => method === 'openStreamSession'
      ? { ok: false, code: 'stream-limit', message: '已达到当前直播会话资源上限' }
      : { ok: true, value: method === 'getStreamSessions' ? snapshot() : { phase: 'closed', streamId: null } })
    const { onAddingChange } = renderStreams(true)
    await flush()
    const field = screen.getByLabelText('直播间房间号或链接')
    fireEvent.change(field, { target: { value: 'https://www.twitch.tv/abc' } })
    fireEvent.submit(field.closest('form')!)
    await flush()
    expect(invoke).toHaveBeenCalledWith('openStreamSession', { input: 'https://www.twitch.tv/abc', preferHighestQuality: true })
    expect(screen.getByRole('alert')).toHaveTextContent('已达到当前直播会话资源上限')
    expect(onAddingChange).not.toHaveBeenCalledWith(false)
  })

  it('closes on Escape', async () => {
    const { onAddingChange } = renderStreams(true)
    await flush()
    fireEvent.keyDown(screen.getByLabelText('直播间房间号或链接'), { key: 'Escape' })
    expect(onAddingChange).toHaveBeenCalledWith(false)
  })

  it('reads a prefixed room and leaves links to the backend', () => {
    expect(openInputFor('b 21452505', 'douyu')).toEqual({ input: '21452505', platform: 'bilibili' })
    expect(openInputFor(' 9999 ', 'douyu')).toEqual({ input: '9999', platform: 'douyu' })
    expect(openInputFor(' 660000 ', 'huya')).toEqual({ input: '660000', platform: 'huya' })
    expect(openInputFor('虎牙 kpl', 'douyu')).toEqual({ input: 'kpl', platform: 'huya' })
    expect(openInputFor('https://m.huya.com/lpl', 'douyu')).toEqual({ input: 'https://m.huya.com/lpl' })
    expect(openInputFor(' https://www.youtube.com/watch?v=x ', 'douyu')).toEqual({ input: 'https://www.youtube.com/watch?v=x' })
    expect(openInputFor('kick.com/xqc', 'douyu')).toEqual(openInputFor('https://kick.com/xqc', 'douyu'))
    expect(openInputFor('twitch.tv/shroud', 'douyu')).toEqual(openInputFor('https://twitch.tv/shroud', 'douyu'))
    expect(openInputFor('youtube.com/watch?v=x', 'douyu')).toEqual(openInputFor('https://youtube.com/watch?v=x', 'douyu'))
    expect(openInputFor('http://cdn.example.com/live', 'douyu', { headers: { Referer: 'https://cdn.example.com/' } }))
      .toEqual({
        input: 'http://cdn.example.com/live',
        platform: 'direct',
        direct: { headers: { Referer: 'https://cdn.example.com/' } },
      })
  })
})

describe('window layout', () => {
  it('keeps windows inside the theater and above the minimum size', () => {
    const bounds = { w: 800, h: 450 }
    expect(clampRect({ x: 700, y: -20, w: 300, h: 200 }, bounds)).toEqual({ x: 500, y: 0, w: 300, h: 200 })
    expect(resizedRect({ x: 600, y: 300, w: 200, h: 150 }, 500, 500, bounds)).toEqual({ x: 580, y: 290, w: 220, h: 160 })
    expect(resizedRect({ x: 10, y: 10, w: 300, h: 200 }, -500, -500, bounds)).toMatchObject({ w: 220, h: 160 })
  })

  it('keeps floating stream windows clear of topbar and dock chrome insets', () => {
    const bounds = { w: 1000, h: 600 }
    const insets = { top: 60, bottom: 110 }
    expect(clampRect({ x: 20, y: 0, w: 300, h: 200 }, bounds, insets)).toEqual({ x: 20, y: 60, w: 300, h: 200 })
    expect(clampRect({ x: 20, y: 420, w: 300, h: 200 }, bounds, insets)).toEqual({ x: 20, y: 290, w: 300, h: 200 })
    expect(movedRect({ x: 100, y: 200, w: 300, h: 200 }, 0, 300, bounds, insets)).toEqual({ x: 100, y: 290, w: 300, h: 200 })
    expect(resizedRect({ x: 100, y: 200, w: 300, h: 200 }, 0, 300, bounds, insets)).toEqual({ x: 100, y: 200, w: 300, h: 290 })
    const opened = defaultRect(0, bounds, insets)
    expect(opened.y).toBeGreaterThanOrEqual(insets.top)
    expect(opened.y + opened.h).toBeLessThanOrEqual(bounds.h - insets.bottom)
  })

  it('stores a bounded set and drops closed streams', () => {
    const layout = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 5 }, (_, index) =>
      [`stream-${index.toString(16).padStart(32, '0')}`, { x: index, y: 0, w: 300, h: 200 }]))
    expect(Object.keys(boundLayout(layout))).toHaveLength(MAX_ENTRIES)
    writeLayout(layout)
    expect(Object.keys(readLayout())).toHaveLength(MAX_ENTRIES)
    const kept = pruneLayout({ [ID]: { x: 0, y: 0, w: 300, h: 200 }, [ID_2]: { x: 0, y: 0, w: 300, h: 200 } }, new Set([ID]))
    expect(Object.keys(kept)).toEqual([ID])
  })
})

describe('split layout', () => {
  const bounds = { w: 1008, h: 648 }
  const initial = { mode: 'side-by-side', direction: 'side-by-side', ratio: 0.5 } as const

  it('uses the whole stage without streams, independently of the saved mode', () => {
    for (const mode of ['side-by-side', 'stacked', 'custom', 'floating'] as const) {
      expect(arrangeStreams(selectLayoutMode(initial, mode), 0, bounds)).toEqual({ kind: 'single' })
    }
  })

  it.each(['side-by-side', 'stacked'] as const)('splits 50/50 in %s mode and shares only the extra pane', (mode) => {
    const preference = selectLayoutMode({ ...initial, ratio: 0.65 }, mode)
    expect(arrangeStreams(preference, 1, bounds)).toMatchObject({ kind: 'split', direction: mode, divider: 0, ratio: 0.5, streamShare: 1 })
    expect(arrangeStreams(preference, 4, bounds)).toMatchObject({ kind: 'split', direction: mode, divider: 0, ratio: 0.5, streamShare: 0.25 })
  })

  it('uses floating positions instead of dividing the stage', () => {
    expect(arrangeStreams(selectLayoutMode(initial, 'floating'), 4, bounds)).toEqual({ kind: 'floating' })
  })

  it('keeps the last direction and clamps the visible ratio, without changing the preference', () => {
    const custom = selectLayoutMode({ ...initial, ratio: 0.9 }, 'custom')
    expect(arrangeStreams(custom, 3, bounds)).toMatchObject({ direction: 'side-by-side', divider: 8, ratio: 0.78, min: 0.22, max: 0.78, streamShare: 1 / 3 })
    const stacked = selectLayoutMode(selectLayoutMode(initial, 'stacked'), 'floating')
    const above = selectLayoutMode({ ...stacked, ratio: 0.1 }, 'custom')
    expect(arrangeStreams(above, 2, bounds)).toMatchObject({ direction: 'stacked', ratio: 0.25, min: 0.25, max: 0.75, streamShare: 0.5 })
    expect(arrangeStreams(custom, 1, { w: 400, h: 648 })).toMatchObject({ ratio: 0.5, min: 0.5, max: 0.5 })
    expect(arrangeStreams(above, 1, { w: 1008, h: 300 })).toMatchObject({ ratio: 0.5, min: 0.5, max: 0.5 })
    expect(arrangeStreams(custom, 1, { w: 2208, h: 648 })).toMatchObject({ ratio: 0.9 })
  })

  it('defaults missing or invalid preferences and round-trips all modes without touching old positions', () => {
    const legacy = { [ID]: { x: 12, y: 65, w: 280, h: 160 } }
    writeLayout(legacy)
    expect(readLayoutPreference()).toEqual(initial)
    for (const mode of ['side-by-side', 'stacked', 'custom', 'floating'] as const) {
      const preference = selectLayoutMode({ ...initial, direction: 'stacked', ratio: 0.65 }, mode)
      writeLayoutPreference(preference)
      expect(readLayoutPreference()).toEqual(preference)
    }
    expect(readLayout()).toEqual(legacy)
    localStorage.setItem('studio.extraStreams.view.v1', '{')
    expect(readLayoutPreference()).toEqual(initial)
    localStorage.setItem('studio.extraStreams.view.v1', JSON.stringify({ mode: 'grid', ratio: 2 }))
    expect(readLayoutPreference()).toEqual(initial)
  })

  it('strips HTTP headers from RTMP extra-stream inputs while preserving custom labels', () => {
    expect(openInputFor('rtmps://edge.example.com/live/SECRET_KEY', 'douyu', {
      label: '同屏 RTMP',
      headers: { Referer: 'https://should-not-send.example/' },
    })).toEqual({
      input: 'rtmps://edge.example.com/live/SECRET_KEY',
      platform: 'direct',
      direct: { label: '同屏 RTMP' },
    })
    expect(openInputFor('rtmp://edge.example.com/live/SECRET_KEY', 'douyu', {
      headers: { Referer: 'https://should-not-send.example/' },
    })).toEqual({
      input: 'rtmp://edge.example.com/live/SECRET_KEY',
    })
  })

  it('proactively passes unsupported YouTube codecs on openInputFor and falls back in-place via restartStreamSession on AV1/VP9 decode failure', async () => {
    // 1. Proactive MediaSource.isTypeSupported gating attaches excludeVideoCodecs for YouTube.
    vi.stubGlobal('MediaSource', {
      isTypeSupported: (mime: string) => !mime.includes('av01'),
    })
    expect(openInputFor('https://www.youtube.com/watch?v=abcdefghijk', 'douyu')).toEqual({
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      excludeVideoCodecs: ['av1'],
    })

    // 2. Reactive StreamWindow AV1 decode failure invokes restartStreamSession({ id, excludeVideoCodecs: ['av1'] })
    // and reloads when bufferGeneration bumps on the same URL.
    vi.stubGlobal('MediaSource', { isTypeSupported: () => true })
    const ytUrl = 'app://app/buffer/session/extra/gen1/index.m3u8'
    sessions = [view(ID, {
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      bufferGeneration: 1,
      stream: {
        platform: 'youtube', url: ytUrl, kind: 'hls', label: 'YouTube 直播', channel: 'abcdefghijk', requiresProxy: false,
        quality: '399', videoCodec: 'av1', bufferGeneration: 1,
        qualities: [
          { id: '399', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
          { id: '301', label: '1080p60', height: 1080, fps: 60 },
        ],
      },
    })]
    invoke.mockImplementation(async (method: string) => {
      if (method === 'getStreamSessions') return { ok: true, value: snapshot() }
      if (method === 'getEnhancedPip') return { ok: true, value: { phase: 'closed', streamId: null } }
      if (method === 'restartStreamSession') {
        const nextView = view(ID, {
          input: 'https://www.youtube.com/watch?v=abcdefghijk',
          bufferGeneration: 2,
          stream: {
            platform: 'youtube', url: ytUrl, kind: 'hls', label: 'YouTube 直播', channel: 'abcdefghijk', requiresProxy: false,
            quality: '301', bufferGeneration: 2,
            qualities: [{ id: '301', label: '1080p60', height: 1080, fps: 60 }],
          },
        })
        sessions = [nextView]
        return { ok: true, value: nextView }
      }
      return { ok: false, code: 'unexpected', message: method }
    })

    renderStreams(false)
    await flush()
    await waitFor(() => expect(fakes.created.length).toBeGreaterThanOrEqual(1))
    const media = fakes.created[0]!
    expect(media.load).toHaveBeenCalledTimes(1)

    // Simulate fatal AV1 decode error on video element.
    act(() => {
      Object.defineProperty(media.video, 'error', { configurable: true, value: { code: 3, message: 'MEDIA_ERR_DECODE' } })
      media.video.dispatchEvent(new Event('error'))
      Object.defineProperty(media.video, 'error', { configurable: true, value: null })
    })

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('restartStreamSession', {
      id: ID,
      excludeVideoCodecs: ['av1'],
    }))
    // Same URL with bumped bufferGeneration=2 reloads cleanly.
    await waitFor(() => expect(media.load).toHaveBeenCalledTimes(2))
    expect(screen.getByText(/YouTube AV1 解码异常/)).toBeInTheDocument()
  })

  it('offers browser import next to YouTube pre-login gate, restores draft on cancel, and auto-opens stream on import', async () => {
    let youtubeLoggedIn = false
    const profile = { id: 'e'.repeat(32), browser: 'edge' as const, browserName: 'Microsoft Edge', name: '个人', isDefault: true }
    const ytAccount = { id: 'y'.repeat(32), platform: 'youtube' as const, state: 'ready' as const, username: 'YT 测试', cookieCount: 3 }
    const orig = invoke.getMockImplementation() as (method: string, args: unknown) => Promise<unknown>
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'loginStatus') return { ok: true, value: { youtube: { loggedIn: youtubeLoggedIn } } }
      if (method === 'listBrowserImportProfiles') return { ok: true, value: { supported: true, profiles: [profile] } }
      if (method === 'listDouyuAccounts') return { ok: true, value: { accounts: [], activeAccountId: null, revision: 0 } }
      if (method === 'previewBrowserLogins') {
        return { ok: true, value: { id: (args as { requestId: string }).requestId, profile, expiresAt: Date.now() + 300000, accounts: [ytAccount] } }
      }
      if (method === 'importBrowserLogins') {
        youtubeLoggedIn = true
        return { ok: true, value: { outcomes: [{ platform: 'youtube', imported: true, message: '已导入账号' }] } }
      }
      if (method === 'cancelBrowserImport') return { ok: true, value: { cancelled: true } }
      return orig(method, args)
    })

    function Host() {
      const [adding, setAdding] = useState(true)
      return (
        <div className="studio">
          <BrowserLoginImportProvider>
            <ExtraStreams adding={adding} onAddingChange={setAdding} />
          </BrowserLoginImportProvider>
        </div>
      )
    }

    render(<Host />)
    await flush()
    const input = screen.getByRole('textbox', { name: '直播间房间号或链接' })
    const ytUrl = 'https://www.youtube.com/watch?v=abcdefghijk'
    fireEvent.change(input, { target: { value: ytUrl } })
    fireEvent.submit(input.closest('form')!)

    const loginBtn = await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    const importBtn = screen.getByRole('button', { name: '从浏览器导入' })
    expect(importBtn.parentElement).toBe(loginBtn.parentElement)

    // 1. Cancelling import restores the popover and keeps the typed YouTube URL intact.
    fireEvent.click(importBtn)
    const dialog1 = await screen.findByRole('dialog', { name: '从浏览器导入 YouTube 账号' })
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }))
    expect(await screen.findByRole('textbox', { name: '直播间房间号或链接' })).toHaveValue(ytUrl)
    expect(invoke.mock.calls.filter(([method]) => method === 'openStreamSession')).toHaveLength(0)

    // 2. Completing YouTube import automatically opens the extra stream once.
    fireEvent.click(screen.getByRole('button', { name: '从浏览器导入' }))
    const dialog2 = await screen.findByRole('dialog', { name: '从浏览器导入 YouTube 账号' })
    await waitFor(() => expect(within(dialog2).getByRole('button', { name: '识别账号' })).toBeEnabled())
    fireEvent.click(within(dialog2).getByRole('button', { name: '识别账号' }))
    const ytBox = await within(dialog2).findByRole('checkbox', { name: '导入YouTube' })
    fireEvent.click(ytBox)
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认勾选' }))
    fireEvent.click(within(dialog2).getByRole('button', { name: '导入账号' }))

    await waitFor(() => expect(invoke.mock.calls.filter(([method]) => method === 'openStreamSession')).toHaveLength(1))
    expect(invoke).toHaveBeenCalledWith('openStreamSession', expect.objectContaining({ input: ytUrl }))
    fireEvent.click(within(dialog2).getByRole('button', { name: '关闭' }))
    // Panel stays open after importing & loading the stream, with input cleared for the next room.
    expect(screen.getByRole('textbox', { name: '直播间房间号或链接' })).toHaveValue('')
  })

  it('reuses unchanged StreamSessionView references across deep-cloned IPC snapshots so sibling StreamWindow does not re-render', async () => {
    const snap1: StreamSessionsSnapshot = {
      maxExtraStreams: 16,
      sessions: [
        view(ID, { buffer: { role: ID as StreamSessionView['id'], state: 'ready', seconds: 10 } }),
        view(ID_2, {
          stream: {
            platform: 'bilibili', url: `/media/${ID_2}.m3u8`, kind: 'hls', label: 'B站 222', channel: '222', requiresProxy: false,
            qualities: [{ id: 'origin', label: '原画' }], quality: 'origin',
          },
          buffer: { role: ID_2 as StreamSessionView['id'], state: 'ready', seconds: 20 },
        }),
      ],
    }
    const incoming2: StreamSessionsSnapshot = structuredClone(snap1)
    incoming2.sessions[0]!.buffer!.seconds = 14
    const snap2 = reconcileIncomingSnapshot(snap1, incoming2)
    expect(snap2.sessions[0]).not.toBe(snap1.sessions[0])
    expect(snap2.sessions[1]).toBe(snap1.sessions[1])

    const registry = new MediaRegistry()
    registry.hold()
    const onSelect = vi.fn()
    const onRect = vi.fn()
    const onView = vi.fn()
    const onClosed = vi.fn()
    const onPip = vi.fn()
    const onBeginSwapDrag = vi.fn()
    const onToggleFocus = vi.fn()
    const onSplit = vi.fn()

    function Wall({ current }: { current: StreamSessionsSnapshot }) {
      return (
        <>
          <StreamWindow
            view={current.sessions[0]!}
            placement={null}
            wallSlot={{
              slotId: 'slot-1',
              rect: { x: 0, y: 0, w: 400, h: 300 },
              style: { left: 0, top: 0, width: 400, height: 300, zIndex: 2 },
              focused: false,
              hiddenByFocus: false,
              dragSource: false,
              dragTarget: false,
              canSplit: true,
              onBeginSwapDrag,
              onToggleFocus,
              onSplit,
            }}
            selected={false}
            pip={null}
            registry={registry}
            onSelect={onSelect}
            onRect={onRect}
            onView={onView}
            onClosed={onClosed}
            onPip={onPip}
          />
          <StreamWindow
            view={current.sessions[1]!}
            placement={null}
            wallSlot={{
              slotId: 'slot-2',
              rect: { x: 400, y: 0, w: 400, h: 300 },
              style: { left: 400, top: 0, width: 400, height: 300, zIndex: 2 },
              focused: false,
              hiddenByFocus: false,
              dragSource: false,
              dragTarget: false,
              canSplit: true,
              onBeginSwapDrag,
              onToggleFocus,
              onSplit,
            }}
            selected={false}
            pip={null}
            registry={registry}
            onSelect={onSelect}
            onRect={onRect}
            onView={onView}
            onClosed={onClosed}
            onPip={onPip}
          />
        </>
      )
    }

    const useLoginSpy = vi.spyOn(loginStatusModule, 'useLoginStatus')
    const { rerender, unmount } = render(<Wall current={snap1} />)
    await flush()
    useLoginSpy.mockClear()

    // Stream A changed, Stream B kept identical reference -> StreamWindow renders ONLY once (for A), ZERO renders for B!
    rerender(<Wall current={snap2} />)
    await flush()
    expect(useLoginSpy).toHaveBeenCalledTimes(1)
    useLoginSpy.mockRestore()

    unmount()
    registry.release()
  })

  it('places a newly opened stream into the clicked non-first empty slot even when an early opening push arrives before RPC resolves', async () => {
    sessions = []
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify({
      version: 2,
      viewMode: 'wall',
      presetId: '2x2',
      borderless: false,
      secondaryInSplit: false,
      autoPromotedFromSingle: false,
      defaultTwoPanePreset: '1x2',
      tree: {
        kind: 'branch',
        id: 'root',
        axis: 'vertical',
        weights: [0.5, 0.5],
        children: [
          {
            kind: 'branch',
            id: 'top',
            axis: 'horizontal',
            weights: [0.5, 0.5],
            children: [
              { kind: 'leaf', id: 'slot-0' },
              { kind: 'leaf', id: 'slot-1' },
            ],
          },
          {
            kind: 'branch',
            id: 'bottom',
            axis: 'horizontal',
            weights: [0.5, 0.5],
            children: [
              { kind: 'leaf', id: 'slot-2' },
              { kind: 'leaf', id: 'slot-3' },
            ],
          },
        ],
      },
      slots: {
        'slot-0': { kind: 'primary' },
        'slot-1': { kind: 'empty' },
        'slot-2': { kind: 'empty' },
        'slot-3': { kind: 'empty' },
      },
    }))

    let resolveOpen!: (value: { ok: true; value: StreamSessionView }) => void
    const orig = invoke.getMockImplementation() as (method: string, args: unknown) => Promise<unknown>
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'openStreamSession') {
        const opening = view(ID_2, { input: '8888', phase: 'opening', stream: null })
        sessions = [opening]
        // Simulate main process pushing `opening` BEFORE openStreamSession RPC settles.
        for (const listener of listeners) listener({ topic: 'streams', data: snapshot() })
        return new Promise((resolve) => { resolveOpen = resolve })
      }
      return orig(method, args)
    })

    function Host() {
      const [adding, setAdding] = useState(false)
      return (
        <div className="studio">
          <ExtraStreams adding={adding} onAddingChange={setAdding} />
        </div>
      )
    }

    const { container } = render(<Host />)
    await flush()

    // Click the 2nd empty slot (slot-2, index 1 among the 3 empty placeholders), NOT the first empty slot (slot-1).
    const emptySlotButtons = screen.getAllByRole('button', { name: /添加直播间/ })
    expect(emptySlotButtons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(emptySlotButtons[1]!)

    const input = await screen.findByRole('textbox', { name: '直播间房间号或链接' })
    fireEvent.change(input, { target: { value: '8888' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => expect(resolveOpen).toBeDefined())
    const ready = view(ID_2, { input: '8888', phase: 'ready' })
    sessions = [ready]
    await act(async () => { resolveOpen({ ok: true, value: ready }) })
    await flush()

    const placed = container.querySelector<HTMLElement>('[data-slot-id="slot-2"]')
    expect(placed).not.toBeNull()
    expect(placed?.textContent).toContain('8888')
  })

  it('auto-pauses a muted hidden-by-focus tile after 4s and resumes on focus exit or unmute without clobbering unmuted streams', async () => {
    vi.useFakeTimers()
    try {
      const registry = new MediaRegistry()
      registry.hold()
      const streamView = view(ID)
      const noop = vi.fn()
      const makeSlot = (hiddenByFocus: boolean) => ({
        slotId: 'slot-1',
        rect: { x: 0, y: 0, w: 400, h: 300 },
        style: { left: 0, top: 0, width: 400, height: 300, zIndex: hiddenByFocus ? 0 : 2 },
        focused: false,
        hiddenByFocus,
        dragSource: false,
        dragTarget: false,
        canSplit: true,
        onBeginSwapDrag: noop,
        onToggleFocus: noop,
        onSplit: noop,
      })

      const { rerender, unmount } = render(
        <StreamWindow
          view={streamView}
          placement={null}
          wallSlot={makeSlot(false)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const fake = fakes.created[0]!
      // Simulate actively playing muted MSE live video with finite duration=60 and playhead 1s behind live edge.
      let paused = false
      Object.defineProperties(fake.video, {
        paused: { configurable: true, get: () => paused },
        duration: { configurable: true, value: 60 },
        currentTime: { configurable: true, value: 59 },
        seekable: { configurable: true, value: { length: 1, start: () => 0, end: () => 60 } },
      })
      fake.video.pause = vi.fn(() => { paused = true })
      fake.video.play = vi.fn(async () => { paused = false })

      // Covering the tile via focus mode waits 4s before auto-pausing.
      rerender(
        <StreamWindow
          view={streamView}
          placement={null}
          wallSlot={makeSlot(true)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS - 100) })
      expect(fake.pauseForHidden).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(100) })
      expect(fake.pauseForHidden).toHaveBeenCalledTimes(1)
      expect(paused).toBe(true)

      // Exiting focus mode resumes immediately.
      rerender(
        <StreamWindow
          view={streamView}
          placement={null}
          wallSlot={makeSlot(false)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      await act(async () => { await Promise.resolve() })
      expect(fake.resumeFromHidden).toHaveBeenCalledTimes(1)
      expect(paused).toBe(false)

      // Unmuted stream is NEVER auto-paused even when hidden by focus beyond 4s.
      fake.pauseForHidden.mockClear()
      fake.video.muted = false
      act(() => { fake.video.dispatchEvent(new Event('volumechange')) })
      rerender(
        <StreamWindow
          view={streamView}
          placement={null}
          wallSlot={makeSlot(true)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS + 2_000) })
      expect(fake.pauseForHidden).not.toHaveBeenCalled()

      // Rotating to a new bufferGeneration while already hiddenByFocus re-arms the 4s grace timer for the new playing generation.
      fake.video.muted = true
      act(() => { fake.video.dispatchEvent(new Event('volumechange')) })
      fake.pauseForHidden.mockClear()
      paused = false
      rerender(
        <StreamWindow
          view={view(ID, { bufferGeneration: 2 })}
          placement={null}
          wallSlot={makeSlot(true)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS) })
      expect(fake.pauseForHidden).toHaveBeenCalledTimes(1)

      unmount()
      registry.release()
    } finally {
      vi.useRealTimers()
    }
  })

  it('still auto-pauses a muted hidden-by-focus tile after YouTube AV1/VP9 verification exhausts retry budget', async () => {
    vi.useFakeTimers()
    try {
      const registry = new MediaRegistry()
      registry.hold()
      const ytUrl = 'app://app/buffer/session/extra/gen1/index.m3u8'
      const makeYtView = (gen: number, codec: 'av1' | 'vp9') => view(ID, {
        input: 'https://www.youtube.com/watch?v=abcdefghijk',
        bufferGeneration: gen,
        stream: {
          platform: 'youtube',
          url: ytUrl,
          kind: 'hls',
          label: 'YouTube 直播',
          channel: 'abcdefghijk',
          requiresProxy: false,
          quality: codec === 'av1' ? '399' : '303',
          videoCodec: codec,
          bufferGeneration: gen,
          qualities: [
            { id: '399', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'av1' },
            { id: '303', label: '1080p60', height: 1080, fps: 60, adaptive: true, videoCodec: 'vp9' },
          ],
        },
      })
      const makeSlot = (hiddenByFocus: boolean) => ({
        slotId: 'slot-1',
        rect: { x: 0, y: 0, w: 400, h: 300 },
        style: { left: 0, top: 0, width: 400, height: 300, zIndex: hiddenByFocus ? 0 : 2 },
        focused: false,
        hiddenByFocus,
        dragSource: false,
        dragTarget: false,
        canSplit: true,
        onBeginSwapDrag: vi.fn(),
        onToggleFocus: vi.fn(),
        onSplit: vi.fn(),
      })

      let currentView = makeYtView(1, 'av1')
      let restartCount = 0
      invoke.mockImplementation(async (method: string) => {
        if (method === 'restartStreamSession') {
          restartCount += 1
          currentView = makeYtView(restartCount + 1, 'vp9')
          return { ok: true, value: currentView }
        }
        return { ok: false, code: 'unexpected', message: method }
      })

      let rerenderFn!: (next: StreamSessionView) => void
      const onView = vi.fn((next: StreamSessionView) => {
        currentView = next
        rerenderFn(next)
      })
      const renderWindow = (v: StreamSessionView) => (
        <StreamWindow
          view={v}
          placement={null}
          wallSlot={makeSlot(true)}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={vi.fn()}
          onRect={vi.fn()}
          onView={onView}
          onClosed={vi.fn()}
          onPip={vi.fn()}
        />
      )

      const { rerender, unmount } = render(renderWindow(currentView))
      rerenderFn = (next: StreamSessionView) => rerender(renderWindow(next))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const fake = fakes.created[0]!
      let paused = false
      Object.defineProperties(fake.video, {
        paused: { configurable: true, get: () => paused },
        duration: { configurable: true, value: 60 },
        currentTime: { configurable: true, value: 59 },
        seekable: { configurable: true, value: { length: 1, start: () => 0, end: () => 60 } },
      })
      fake.video.pause = vi.fn(() => { paused = true })
      fake.video.play = vi.fn(async () => { paused = false })

      const triggerPictureTimeout = async () => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10_000)
          for (let i = 0; i < 6; i++) await Promise.resolve()
        })
      }

      // Attempt 1 (AV1 -> restart to gen2 VP9) and Attempt 2 (VP9 -> restart to gen3 VP9).
      await triggerPictureTimeout()
      await triggerPictureTimeout()
      expect(restartCount).toBe(2)

      // Attempt 3 on gen3 hits retry-budget exhaustion early return -> must still clear ytCodecAbort & bump verifyDoneNonce.
      fake.pauseForHidden.mockClear()
      await triggerPictureTimeout()
      expect(screen.getByText(/YouTube 省流编码未正常出画/)).toBeInTheDocument()
      expect(fake.pauseForHidden).not.toHaveBeenCalled()

      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS) })
      expect(fake.pauseForHidden).toHaveBeenCalledTimes(1)

      unmount()
      registry.release()
    } finally {
      vi.useRealTimers()
    }
  })

  it('auto-pauses muted extra streams when the window becomes hidden and resumes on visibility restore while preserving unmuted audio', async () => {
    vi.useFakeTimers()
    let hidden = false
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
    try {
      const registry = new MediaRegistry()
      registry.hold()
      const streamView = view(ID)
      const noop = vi.fn()
      const { unmount } = render(
        <StreamWindow
          view={streamView}
          placement={null}
          wallSlot={null}
          selected={false}
          pip={null}
          registry={registry}
          onSelect={noop}
          onRect={noop}
          onView={noop}
          onClosed={noop}
          onPip={noop}
        />,
      )
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const fake = fakes.created[0]!
      let paused = false
      Object.defineProperties(fake.video, {
        paused: { configurable: true, get: () => paused },
        duration: { configurable: true, value: 60 },
        currentTime: { configurable: true, value: 59 },
        seekable: { configurable: true, value: { length: 1, start: () => 0, end: () => 60 } },
      })
      fake.video.pause = vi.fn(() => { paused = true })
      fake.video.play = vi.fn(async () => { paused = false })

      hidden = true
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS) })
      expect(fake.pauseForHidden).toHaveBeenCalledTimes(1)
      expect(paused).toBe(true)

      hidden = false
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await Promise.resolve() })
      expect(fake.resumeFromHidden).toHaveBeenCalledTimes(1)
      expect(paused).toBe(false)

      // Unmuted stream keeps playing audio even when window is minimized/hidden.
      fake.pauseForHidden.mockClear()
      fake.video.muted = false
      act(() => { fake.video.dispatchEvent(new Event('volumechange')) })
      hidden = true
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      act(() => { vi.advanceTimersByTime(FOCUS_AUTO_PAUSE_DELAY_MS + 2_000) })
      expect(fake.pauseForHidden).not.toHaveBeenCalled()

      unmount()
      registry.release()
    } finally {
      hiddenSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('passes explicit preferHighestQuality: false and compactStream: true across platforms when performanceMode is enabled', () => {
    const perfSettings = { autoHighestQuality: true, performanceMode: true, youtubeDefaultQuality: 'highest' as const, preferAdaptive: true }
    expect(openInputFor('https://www.twitch.tv/eslcs', 'douyu', undefined, perfSettings)).toMatchObject({
      preferHighestQuality: false,
      compactStream: true,
    })
    expect(openInputFor('https://live.douyin.com/123456', 'douyu', undefined, perfSettings)).toMatchObject({
      preferHighestQuality: false,
      compactStream: true,
    })
    expect(openInputFor('6979222', 'douyu', undefined, perfSettings)).toMatchObject({
      preferHighestQuality: false,
      compactStream: true,
    })
    const yt = openInputFor('https://www.youtube.com/watch?v=abcdefghijk', 'douyu', undefined, perfSettings)
    expect(yt).toMatchObject({
      quality: '720p',
      preferHighestQuality: false,
      compactStream: true,
    })
    expect(yt.preferAdaptive).toBeUndefined()
  })

  it('clears targetSlotForAdd when adding closes externally (e.g. collapsing the top toolbar)', async () => {
    function Host() {
      const [adding, setAdding] = useState(true)
      return (
        <div className="studio">
          <button type="button" onClick={() => setAdding(false)}>外部关闭</button>
          <button type="button" onClick={() => setAdding(true)}>外部打开</button>
          <ExtraStreams adding={adding} onAddingChange={setAdding} />
        </div>
      )
    }

    render(<Host />)
    await flush()

    // Apply a 2-slot split preset so an empty split slot is created.
    fireEvent.click(screen.getByRole('button', { name: '主画面向右拆分' }))
    fireEvent.click(screen.getByRole('button', { name: '外部关闭' }))

    // Click 添加直播间 inside the empty split slot -> popover opens with 填入已选空位.
    fireEvent.click(screen.getByRole('button', { name: '添加直播间' }))
    expect(await screen.findByText('填入已选空位')).toBeInTheDocument()

    // Externally closing adding (without firing Popover.onClose) must clear targetSlotForAdd.
    fireEvent.click(screen.getByRole('button', { name: '外部关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '外部打开' }))
    expect(await screen.findByRole('textbox', { name: '直播间房间号或链接' })).toBeInTheDocument()
    expect(screen.queryByText('填入已选空位')).toBeNull()
  })

  it('keeps close-window and proxy-plugin guidance visible while logging into YouTube from the extra-stream add form', async () => {
    let finishLogin!: () => void
    const prevImpl = invoke.getMockImplementation() as ((method: string, args: unknown) => Promise<unknown>) | undefined
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'loginStatus') {
        return {
          ok: true,
          value: {
            youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          },
        }
      }
      if (method === 'login') {
        return await new Promise(resolve => {
          finishLogin = () => resolve({ ok: false, code: 'login-cancelled', message: '已取消登录' })
        })
      }
      return prevImpl ? prevImpl(method, args) : { ok: false, code: 'unexpected', message: method }
    })

    renderStreams(true)
    await flush()
    const input = await screen.findByRole('textbox', { name: '直播间房间号或链接' })
    fireEvent.change(input, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(input.closest('form')!)

    const loginBtn = await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    fireEvent.click(loginBtn)

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('请在弹出的浏览器窗口中登录 YouTube，登录完成后将自动关闭窗口并继续载入')
    expect(status).toHaveTextContent('独立窗口不加载浏览器代理插件')
    await act(async () => { finishLogin() })
    await waitFor(() => expect(screen.queryByText(/独立窗口不加载浏览器代理插件/)).toBeNull())
  })

  it('auto-reloads extra-stream add form when YouTube login completes externally', async () => {
    let ytLoggedIn = false
    const openedView = view(ID, {
      input: 'https://www.youtube.com/watch?v=abcdefghijk',
      stream: {
        platform: 'youtube',
        url: 'https://cdn.example/yt.m3u8',
        kind: 'hls',
        label: 'YouTube 直播',
        channel: 'abcdefghijk',
        requiresProxy: false,
      },
    })
    const prevImpl = invoke.getMockImplementation() as ((method: string, args: unknown) => Promise<unknown>) | undefined
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'loginStatus') {
        return {
          ok: true,
          value: {
            youtube: { loggedIn: ytLoggedIn, cookieCount: ytLoggedIn ? 4 : 0, authKeysPresent: ytLoggedIn ? ['LOGIN_INFO'] : [], expiresAt: null, hasSessionCookies: false },
          },
        }
      }
      if (method === 'openStreamSession') {
        sessions = [openedView]
        return { ok: true, value: openedView }
      }
      return prevImpl ? prevImpl(method, args) : { ok: false, code: 'unexpected', message: method }
    })

    renderStreams(true)
    await flush()
    const input = await screen.findByRole('textbox', { name: '直播间房间号或链接' })
    fireEvent.change(input, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(input.closest('form')!)

    await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    ytLoggedIn = true
    await act(async () => { notifyLoginStateChanged(['youtube'], 'login') })
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('openStreamSession', expect.objectContaining({ input: 'https://www.youtube.com/watch?v=abcdefghijk' })))
  })

  it('invalidates stale in-flight YouTube loginStatus checks when logout fires before the check resolves', async () => {
    let resolveStaleCheck!: (value: unknown) => void
    let statusCalls = 0
    const prevImpl = invoke.getMockImplementation() as ((method: string, args: unknown) => Promise<unknown>) | undefined
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'loginStatus') {
        statusCalls++
        if (statusCalls === 1) {
          return {
            ok: true,
            value: {
              youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
            },
          }
        }
        return await new Promise(resolve => { resolveStaleCheck = resolve })
      }
      return prevImpl ? prevImpl(method, args) : { ok: false, code: 'unexpected', message: method }
    })

    renderStreams(true)
    await flush()
    const input = await screen.findByRole('textbox', { name: '直播间房间号或链接' })
    fireEvent.change(input, { target: { value: 'https://www.youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(input.closest('form')!)

    await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    await act(async () => { notifyLoginStateChanged(['youtube'], 'login') })
    await waitFor(() => expect(statusCalls).toBe(2))
    await act(async () => { notifyLoginStateChanged(['youtube'], 'logout') })
    await act(async () => {
      resolveStaleCheck({
        ok: true,
        value: {
          youtube: { loggedIn: true, cookieCount: 4, authKeysPresent: ['LOGIN_INFO'], expiresAt: null, hasSessionCookies: false },
        },
      })
    })
    await flush()
    expect(invoke).not.toHaveBeenCalledWith('openStreamSession', expect.anything())
  })

  it('waits for cold-start plugin catalog before YouTube login precheck so pure-core generic fallback skips loginStatus while real YouTube still checks it', async () => {
    let resolvePluginsState!: (value: unknown) => void
    let loginStatusCalls = 0
    const prevImpl = invoke.getMockImplementation() as ((method: string, args: unknown) => Promise<unknown>) | undefined
    invoke.mockImplementation(async (method: string, args: unknown) => {
      if (method === 'getPluginsState') {
        return await new Promise((resolve) => { resolvePluginsState = resolve })
      }
      if (method === 'loginStatus') {
        loginStatusCalls++
        return {
          ok: true,
          value: {
            youtube: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false },
          },
        }
      }
      return prevImpl ? prevImpl(method, args) : { ok: false, code: 'unexpected', message: method }
    })

    pluginHost.resetForTest()
    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)

    renderStreams(true)
    await flush()
    const input = await screen.findByRole('textbox', { name: '直播间房间号或链接' })
    fireEvent.change(input, { target: { value: 'youtube.com/watch?v=abcdefghijk' } })
    fireEvent.submit(input.closest('form')!)

    expect(loginStatusCalls).toBe(0)
    await act(async () => {
      resolvePluginsState({
        ok: true,
        value: {
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [],
          platforms: [{
            id: 'ytdlp-generic',
            label: '通用取流',
            ownerPluginId: 'fy1.platform-ytdlp-generic',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: [],
            mediaHosts: [],
            capabilities: ['stream'],
            isFallback: true,
          }],
          builtinPlatformsEnabled: false,
        },
      })
    })

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'openStreamSession',
      expect.objectContaining({ input: 'https://youtube.com/watch?v=abcdefghijk' }),
    ))
    expect(loginStatusCalls).toBe(0)

    // When delayed catalog returns a real dedicated YouTube platform, loginStatus IS still enforced.
    pluginHost.resetForTest()
    pluginHost.start()
    expect(pluginHost.hasPendingInit()).toBe(true)
    fireEvent.change(input, { target: { value: 'youtube.com/watch?v=zyxwvutsrqp' } })
    fireEvent.submit(input.closest('form')!)
    expect(loginStatusCalls).toBe(0)
    await act(async () => {
      resolvePluginsState({
        ok: true,
        value: {
          safeMode: false,
          hostState: 'running',
          crashCount: 0,
          plugins: [],
          platforms: [{
            id: 'youtube',
            label: 'YouTube',
            ownerPluginId: 'fy1.platform-youtube',
            ownerGeneration: 1,
            source: 'plugin',
            state: 'ready',
            domains: ['youtube.com', 'www.youtube.com', 'youtu.be'],
            mediaHosts: [],
            capabilities: ['stream'],
          }],
          builtinPlatformsEnabled: false,
        },
      })
    })
    await screen.findByRole('button', { name: '登录 YouTube 并重试' })
    expect(loginStatusCalls).toBe(1)
  })

  it.each([600, 30])('sends explicit retainSeconds=180 on manual retry after a failed %d s extra stream when reset to default', async initialRetain => {
    sessions = [view(ID, { phase: 'failed', stream: null, buffer: null, retainSeconds: initialRetain, error: '直播间未开播' })]
    renderStreams()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    await flush()
    expect(invoke).toHaveBeenCalledWith('restartStreamSession', { id: ID, retainSeconds: 180 })
  })

  it('prefers live getBufferRetentionSeconds over stale localStorage on StreamWindow retry', async () => {
    const failedView = view(ID, { phase: 'failed', stream: null, buffer: null, retainSeconds: 600, error: '直播间未开播' })
    const registry = new MediaRegistry()
    try {
      render(
        <div className="studio">
          <StreamWindow
            view={failedView}
            placement={null}
            selected={false}
            pip={null}
            registry={registry}
            getBufferRetentionSeconds={() => 240}
            onSelect={() => {}}
            onRect={() => {}}
            onView={() => {}}
            onClosed={() => {}}
            onPip={() => {}}
          />
        </div>,
      )
      fireEvent.click(screen.getByRole('button', { name: /重试/ }))
      await flush()
      expect(invoke).toHaveBeenCalledWith('restartStreamSession', { id: ID, retainSeconds: 240 })
    } finally {
      registry.dispose(ID)
    }
  })
})
