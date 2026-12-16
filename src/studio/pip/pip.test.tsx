/**
 * The enhanced PiP window against a stubbed bridge: nothing here reaches main or a platform.
 * What matters is what main is told and when: ready only after real playback, progress
 * read off the element, sends bound to a freshly read context, and nothing left behind.
 */

import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StreamSyncerBridge } from '../../../electron/contracts'
import type { FeatureEvent } from '../../../electron/featureContracts'
import type { PipState } from '../../../electron/pipManager'
import { primeMediaElement } from '../../test/setup'
import { SETTINGS_KEY } from '../../app/settings'
import { DEFAULT_DANMAKU_PREFERENCES } from '../../core/danmakuProcessing'
import { Session } from '../../app/session'
import { SessionProvider } from '../../app/SessionContext'
import { PipButton } from '../PipButton'
import PipPage, { sendBlock } from './PipPage'
import { PipSettings } from './PipSettings'

type Call = { method: string; args: unknown }

function pipState(patch: Partial<PipState> = {}): PipState {
  return {
    phase: 'opening',
    streamId: 'official',
    source: { platform: 'douyu', url: '/test-sources/official.mp4', kind: 'progressive', label: '测试', channel: 'x', requiresProxy: false, sourceRoom: '9999' },
    options: { lowPower: false, recoverStalls: true, width: 480, height: 270 },
    audioOwner: 'main',
    recoveryRevision: 0,
    recoveryAttempts: 0,
    message: null,
    sendContext: { accountId: 'acc-1', room: '9999', canAttempt: true },
    ...patch,
  }
}

let calls: Call[]
let featureListeners: Set<(event: FeatureEvent) => void>
let featureReleases: number
let danmakuRooms: string[]
let danmakuReleases: number
let states: PipState[]
let frameCallbacks: Array<() => void>

function invoked(method: string): Call[] {
  return calls.filter((call) => call.method === method)
}

it('shows the complete send failure without storing the submitted draft in its details', async () => {
  install(pipState({ phase: 'ready' }))
  const mock = vi.mocked(window.streamSyncer!.invoke)
  const original = mock.getMockImplementation()!
  mock.mockImplementation((async (method: string, args: unknown) => method === 'sendComposedDouyuMessage'
    ? { ok: false, code: 'PIP_SEND_503', message: '画中画发送失败', detail: { status: 503, requestId: 'pip-send', token: 'private-token' } }
    : original(method as never, args as never)) as StreamSyncerBridge['invoke'])
  render(<PipPage />)
  await flush()
  const input = screen.getByLabelText('发送弹幕')
  const form = input.closest('form')!
  fireEvent.change(input, { target: { value: '测试发送草稿' } })
  fireEvent.click(within(form).getByRole('button', { name: '发送' }))
  fireEvent.click(await within(form).findByRole('button', { name: '查看原始错误' }))
  const details = within(form).getByRole('region', { name: '原始错误信息' })
  expect(JSON.parse(details.querySelector('code')!.textContent!)).toMatchObject({ code: 'PIP_SEND_503', detail: { status: 503, requestId: 'pip-send', token: '[redacted]' } })
  expect(details.textContent).not.toContain('测试发送草稿')
  expect(input).toHaveValue('测试发送草稿')
  expect(mock.mock.calls.filter(([method]) => method === 'sendComposedDouyuMessage')).toHaveLength(1)
})

function install(initial: PipState, handlers: Record<string, (args: unknown) => unknown> = {}): void {
  states = [initial]
  vi.stubGlobal('streamSyncer', {
    invoke: vi.fn(async (method: string, args: unknown) => {
      calls.push({ method, args })
      if (handlers[method]) return { ok: true, value: handlers[method]!(args) }
      if (method === 'getEnhancedPip') return { ok: true, value: states.length > 1 ? states.shift()! : states[0]! }
      if (method === 'reportEnhancedPip') return { ok: true, value: states[0]! }
      if (method === 'getDanmakuFeatures') return { ok: false, code: 'x', message: 'x' }
      if (method === 'activateDouyuRoom') return { ok: true, value: { room: (args as { room: string }).room } }
      if (method === 'sendComposedDouyuMessage') return { ok: true, value: { status: 'succeeded', message: '发送成功', nextAllowedAt: null } }
      return { ok: true, value: states[0]! }
    }) as StreamSyncerBridge['invoke'],
    subscribeDanmaku: (room: string) => {
      danmakuRooms.push(room)
      return () => { danmakuReleases += 1 }
    },
    subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
      featureListeners.add(listener)
      return () => { featureListeners.delete(listener); featureReleases += 1 }
    },
  } satisfies StreamSyncerBridge)
}

function push(state: PipState): void {
  act(() => { for (const listener of featureListeners) listener({ topic: 'pip', data: state }) })
}

const flush = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
  window.localStorage.removeItem(SETTINGS_KEY)
  calls = []
  featureListeners = new Set()
  featureReleases = 0
  danmakuRooms = []
  danmakuReleases = 0
  frameCallbacks = []
  Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', {
    configurable: true,
    value(callback: () => void) { frameCallbacks.push(callback); return frameCallbacks.length },
  })
  Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', { configurable: true, value() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).requestVideoFrameCallback
  delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).cancelVideoFrameCallback
})

function presentFrame(): void {
  act(() => { for (const callback of frameCallbacks.splice(0)) callback() })
}

describe('the PiP window', () => {
  it.each(['youtube', 'twitch'] as const)('does not subscribe to Douyu or show a send bar for %s', async platform => {
    install(pipState({ phase: 'ready', source: { ...pipState().source!, platform, danmakuRoom: '9999' } }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual([])
    expect(screen.queryByLabelText('发送弹幕')).toBeNull()
    expect(invoked('activateDouyuRoom')).toHaveLength(0)
    expect(screen.getByText(`${platform === 'youtube' ? 'YouTube' : 'Twitch'} 聊天不可用`)).toBeInTheDocument()
  })

  it.each([
    { platform: 'huya' as const, room: 'huya:9999' },
    { platform: 'bilibili' as const, room: 'bilibili:9999' },
    { platform: 'douyin' as const, room: 'douyin:100' },
  ])('uses only namespaced read-only chat for $platform', async ({ platform, room }) => {
    install(pipState({ phase: 'ready', source: { ...pipState().source!, platform, danmakuRoom: room },
      sendContext: { accountId: 'acc-1', room: null, canAttempt: false } }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual([room])
    expect(screen.queryByLabelText('发送弹幕')).toBeNull()
  })

  it('uses the main-provided Douyu room for an associated direct source without showing the Douyu send bar', async () => {
    install(pipState({ phase: 'ready', source: { ...pipState().source!, platform: 'direct', sourceRoom: '1111' } }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual(['9999'])
    expect(screen.queryByLabelText('发送弹幕')).toBeNull()
    expect(invoked('activateDouyuRoom')).toHaveLength(0)
  })

  it('does not choose a room for an unassociated direct source', async () => {
    install(pipState({ phase: 'ready', source: { ...pipState().source!, platform: 'direct', sourceRoom: undefined, danmakuRoom: '9999' },
      sendContext: { accountId: 'acc-1', room: null, canAttempt: false } }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual([])
    expect(screen.queryByLabelText('发送弹幕')).toBeNull()
  })

  it('releases the old room and follows only the source supplied by main', async () => {
    install(pipState({ phase: 'ready' }))
    render(<PipPage />)
    await flush()
    push(pipState({ phase: 'ready', streamId: 'commentary', source: { ...pipState().source!, platform: 'bilibili', sourceRoom: '200' },
      sendContext: { accountId: 'acc-1', room: null, canAttempt: false } }))
    await flush()
    expect(danmakuRooms).toEqual(['9999', 'bilibili:200'])
    expect(danmakuReleases).toBe(1)
    expect(screen.queryByLabelText('发送弹幕')).toBeNull()
    push(pipState({ phase: 'closed', streamId: null, source: null, sendContext: { accountId: null, room: null, canAttempt: false } }))
    await flush()
    expect(danmakuRooms).toEqual(['9999', 'bilibili:200'])
    expect(danmakuReleases).toBe(2)
  })

  it('reports ready only once frames are presented, then a pause as not playing', async () => {
    install(pipState())
    const { container } = render(<StrictMode><PipPage /></StrictMode>)
    await flush()
    await flush()
    const video = container.querySelector('video')!
    expect(video).toBeTruthy()
    expect(video.getAttribute('src')).toBe('/test-sources/official.mp4')
    // play() resolved, but there is no picture yet.
    expect(video.paused).toBe(false)
    expect(invoked('reportEnhancedPip')).toHaveLength(0)

    primeMediaElement(video, { currentTime: 3, duration: 600 })
    await act(async () => { await video.play() })
    expect(invoked('reportEnhancedPip')).toHaveLength(0)

    presentFrame()
    await waitFor(() => expect(invoked('reportEnhancedPip')).toHaveLength(1))
    expect(invoked('reportEnhancedPip')[0]!.args).toEqual({ ready: true, playing: true, mediaTime: 3, frameCount: 1 })

    act(() => video.pause())
    await waitFor(() => expect(invoked('reportEnhancedPip')).toHaveLength(2))
    expect(invoked('reportEnhancedPip')[1]!.args).toMatchObject({ ready: true, playing: false, mediaTime: 3 })
  })

  it('reloads the same source on the same element when recovery is asked for', async () => {
    install(pipState({ phase: 'ready' }))
    const { container } = render(<PipPage />)
    await flush()
    const video = container.querySelector('video')!
    const load = vi.spyOn(video, 'load')
    push(pipState({ phase: 'ready', recoveryRevision: 1, recoveryAttempts: 1 }))
    await flush()
    expect(load).toHaveBeenCalled()
    expect(container.querySelector('video')).toBe(video)
    expect(video.getAttribute('src')).toBe('/test-sources/official.mp4')
  })

  it('subscribes only to the selected room', async () => {
    install(pipState({ phase: 'ready' }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual(['9999'])
  })

  it('shows the send bar by default for Douyu even when storage is empty or holds legacy douyuWrites: false', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ douyuWrites: false }))
    install(pipState({ phase: 'ready', sendContext: { accountId: 'acc-1', room: '9999', canAttempt: true } }))
    render(<PipPage />)
    await flush()
    expect(danmakuRooms).toEqual(['9999'])
    expect(screen.getByLabelText('发送弹幕')).toBeEnabled()
    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument()
  })

  it('keeps the send bar off with a reason when sending may not be attempted', async () => {
    install(pipState({ phase: 'ready', sendContext: { accountId: null, room: '9999', canAttempt: false } }))
    render(<PipPage />)
    await flush()
    const input = screen.getByLabelText('发送弹幕')
    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('placeholder', '未登录斗鱼账号')
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    expect(screen.getByText('未登录斗鱼账号')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
    expect(sendBlock({ accountId: null, room: '9999', canAttempt: true })).toBe('未登录斗鱼账号')
    expect(sendBlock({ accountId: 'a', room: null, canAttempt: true })).toBe('未关联斗鱼直播间')
  })

  it('reads the context again right before sending and uses that one', async () => {
    install(pipState({ phase: 'ready' }))
    render(<PipPage />)
    await flush()
    // The account changed while the bar was open.
    states.unshift(pipState({ phase: 'ready', sendContext: { accountId: 'acc-2', room: '9999', canAttempt: true } }))
    const input = screen.getByLabelText('发送弹幕')
    fireEvent.change(input, { target: { value: '你好' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    await flush()
    expect(invoked('sendComposedDouyuMessage')).toHaveLength(0)

    const reads = invoked('getEnhancedPip').length
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(invoked('sendComposedDouyuMessage')).toHaveLength(1))
    expect(invoked('getEnhancedPip').length).toBe(reads + 1)
    const order = calls.map((call) => call.method).filter((method) => ['getEnhancedPip', 'activateDouyuRoom', 'sendComposedDouyuMessage'].includes(method))
    expect(order.slice(-3)).toEqual(['getEnhancedPip', 'activateDouyuRoom', 'sendComposedDouyuMessage'])
    expect(invoked('sendComposedDouyuMessage')[0]!.args).toEqual({ accountId: 'acc-2', room: '9999', text: '你好', color: 0, mode: 'message' })
    expect(await screen.findByText('发送成功')).toBeInTheDocument()
    expect(input).toHaveValue('')
  })

  it('does not send when the fresh context forbids it', async () => {
    install(pipState({ phase: 'ready' }))
    render(<PipPage />)
    await flush()
    states.unshift(pipState({ phase: 'ready', sendContext: { accountId: 'acc-1', room: '9999', canAttempt: false } }))
    const input = screen.getByLabelText('发送弹幕')
    fireEvent.change(input, { target: { value: '你好' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByText('当前不可发送', { selector: '.pip-outcome' })).toBeInTheDocument()
    expect(invoked('sendComposedDouyuMessage')).toHaveLength(0)
  })

  it('waits quietly for douyu-delivery push on awaitingRoomEcho waiting-user, honors douyu-cooldown, and restores draft on not-observed', async () => {
    install(pipState({ phase: 'ready', sendContext: { accountId: 'acc-1', room: '9999', canAttempt: true } }), {
      sendComposedDouyuMessage: () => ({
        status: 'waiting-user',
        message: '发送结果未确认，请到斗鱼核对，本次不自动重发',
        nextAllowedAt: null,
        deliveryId: 'pip-del-1',
        detail: { awaitingRoomEcho: true, reason: 'socket-closed' },
      }),
      getDouyuDelivery: () => ({
        id: 'pip-del-1',
        accountId: 'acc-1',
        room: '9999',
        sentAt: Date.now(),
        deadlineAt: Date.now() + 15_000,
        gateway: 'unknown',
        roomEcho: 'pending',
        observedAt: null,
        messageId: null,
      }),
    })
    render(<PipPage />)
    await flush()

    const input = screen.getByLabelText('发送弹幕')
    fireEvent.change(input, { target: { value: '小窗等待回声' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(invoked('sendComposedDouyuMessage')).toHaveLength(1))
    // Cleared immediately and does NOT flash waiting-user while room echo is pending!
    expect(input).toHaveValue('')
    expect(screen.queryByText(/未确认/)).toBeNull()

    // Mismatched room/account douyu-delivery push is ignored; matching push confirms cleanly.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'douyu-delivery', data: { id: 'pip-del-1', accountId: 'other', room: '9999', roomEcho: 'observed', gateway: 'unknown', sentAt: 0, deadlineAt: 1, observedAt: 1, messageId: 'm1' } })
      }
    })
    expect(screen.queryByText('发送成功')).toBeNull()
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'douyu-delivery', data: { id: 'pip-del-1', accountId: 'acc-1', room: '9999', roomEcho: 'observed', gateway: 'unknown', sentAt: 0, deadlineAt: 1, observedAt: 1, messageId: 'm1' } })
      }
    })
    expect(await screen.findByText('发送成功')).toBeInTheDocument()

    // Shared douyu-cooldown disables submit with countdown.
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'douyu-cooldown', data: { accountId: 'acc-1', room: '9999', nextAllowedAt: Date.now() + 4_500 } })
      }
    })
    expect(screen.getByRole('button', { name: /[1-5]s/ })).toBeDisabled()

    // Switching PiP to another room/account resets old cooldown immediately so new context is not locked!
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'pip', data: pipState({ phase: 'ready', sendContext: { accountId: 'acc-2', room: '9999', canAttempt: true } }) })
      }
    })
    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument()

    // If getEnhancedPip reports switched account in cooldown mid-flight, old account draft MUST NOT be restored into the new account's box!
    states.unshift(pipState({ phase: 'ready', sendContext: { accountId: 'acc-3', room: '9999', canAttempt: true, nextAllowedAt: Date.now() + 5_000 } }))
    fireEvent.change(input, { target: { value: '切号冷却不回填' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByText(/秒后发送/, { selector: '.pip-outcome' })).toBeInTheDocument()
    expect(input).toHaveValue('')

    // Switch to acc-4 without cooldown, then getEnhancedPip reports sign-out mid-flight -> draft MUST NOT restore into signed-out box!
    act(() => {
      for (const listener of featureListeners) {
        listener({ topic: 'pip', data: pipState({ phase: 'ready', sendContext: { accountId: 'acc-4', room: '9999', canAttempt: true } }) })
      }
    })
    states.unshift(pipState({ phase: 'ready', sendContext: { accountId: null, room: '9999', canAttempt: false } }))
    fireEvent.change(input, { target: { value: '旧号私密草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByText('未登录斗鱼账号', { selector: '.pip-outcome' })).toBeInTheDocument()
    expect(input).toHaveValue('')
  })

  it('releases every subscription and the video on unmount', async () => {
    install(pipState({ phase: 'ready' }))
    const { container, unmount } = render(<StrictMode><PipPage /></StrictMode>)
    await flush()
    const video = container.querySelector('video')!
    expect(featureListeners.size).toBeGreaterThan(0)
    unmount()
    expect(featureListeners.size).toBe(0)
    expect(featureReleases).toBeGreaterThan(0)
    expect(danmakuReleases).toBe(danmakuRooms.length)
    expect(video.isConnected).toBe(false)
  })

  it('restores remembered audible volume when unmuting after dragging to zero (including 0.05)', async () => {
    install(pipState({ phase: 'ready', audioOwner: 'pip' }))
    const { container } = render(<PipPage />)
    await flush()
    const video = container.querySelector('video')!
    const slider = screen.getByRole('slider', { name: '音量' })

    fireEvent.change(slider, { target: { value: '0.65' } })
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    fireEvent.change(slider, { target: { value: '0' } })
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    expect(slider).toHaveValue('0')
    expect(screen.getByRole('button', { name: '取消静音' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '取消静音' }))
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    expect(video.muted).toBe(false)
    expect(video.volume).toBeCloseTo(0.65, 3)
    expect(slider).toHaveValue('0.65')
    expect(screen.getByRole('button', { name: '静音' })).toHaveAttribute('aria-pressed', 'false')

    // Smallest non-zero slider step (0.05) must also be remembered and restored.
    fireEvent.change(slider, { target: { value: '0.05' } })
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    fireEvent.change(slider, { target: { value: '0' } })
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    fireEvent.click(screen.getByRole('button', { name: '取消静音' }))
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    expect(video.muted).toBe(false)
    expect(video.volume).toBeCloseTo(0.05, 3)
    expect(slider).toHaveValue('0.05')
  })

  it.each([true, false])('restores default audible volume 0.5 only on unmute click when starting at zero volume (muted=%s)', async (initialMuted) => {
    install(pipState({ phase: 'ready', audioOwner: 'pip' }))
    const { container } = render(<PipPage />)
    await flush()
    const video = container.querySelector('video')!
    // Reset to zero before unmuting by mounting a fresh PipPage whose video starts at 0.
    cleanup()
    const origCreate = document.createElement.bind(document)
    const spy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const element = origCreate(tagName, options)
      if (tagName.toLowerCase() === 'video') {
        ;(element as HTMLVideoElement).volume = 0
        ;(element as HTMLVideoElement).muted = initialMuted
      }
      return element
    }) as typeof document.createElement)
    try {
      const view = render(<PipPage />)
      await flush()
      const freshVideo = view.container.querySelector('video')!
      if (initialMuted) {
        act(() => {
          freshVideo.muted = true
          freshVideo.dispatchEvent(new Event('volumechange'))
        })
      }
      // Before user clicks unmute, zero volume must stay untouched.
      expect(freshVideo.volume).toBe(0)
      expect(freshVideo.muted).toBe(initialMuted)
      const slider = screen.getByRole('slider', { name: '音量' })
      expect(slider).toHaveValue('0')
      const unmuteBtn = screen.getByRole('button', { name: '取消静音' })
      expect(unmuteBtn).toHaveAttribute('aria-pressed', 'true')

      fireEvent.click(unmuteBtn)
      act(() => { freshVideo.dispatchEvent(new Event('volumechange')) })
      expect(freshVideo.volume).toBeCloseTo(0.5, 3)
      expect(freshVideo.muted).toBe(false)
      expect(slider).toHaveValue('0.5')
      expect(screen.getByRole('button', { name: '静音' })).toHaveAttribute('aria-pressed', 'false')
    } finally {
      spy.mockRestore()
    }
    expect(video).toBeTruthy()
  })

  it('preserves existing non-zero volume when unmuting a muted video', async () => {
    install(pipState({ phase: 'ready', audioOwner: 'pip' }))
    const { container } = render(<PipPage />)
    await flush()
    const video = container.querySelector('video')!
    act(() => {
      video.volume = 0.3
      video.muted = true
      video.dispatchEvent(new Event('volumechange'))
    })
    expect(screen.getByRole('slider', { name: '音量' })).toHaveValue('0')
    fireEvent.click(screen.getByRole('button', { name: '取消静音' }))
    act(() => { video.dispatchEvent(new Event('volumechange')) })
    expect(video.muted).toBe(false)
    expect(video.volume).toBeCloseTo(0.3, 3)
    expect(screen.getByRole('slider', { name: '音量' })).toHaveValue('0.3')
  })

  it('shows the failure main reports', async () => {
    install(pipState({ phase: 'failed', message: '画中画窗口已失去响应' }))
    render(<PipPage />)
    await flush()
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('画中画窗口已失去响应')
    expect(status).toHaveAttribute('data-error', 'true')
    expect(status.querySelector('.pip-status-error')).toHaveTextContent('画中画窗口已失去响应')
  })

  it('marks plain-text source errors without details as selectable errors, separates loading text from coexisting diagnostics, and keeps pure loading non-error', async () => {
    // 1. Pure opening/loading state has no data-error marker.
    install(pipState({ phase: 'opening' }), {
      getDanmakuFeatures: () => ({ preferences: DEFAULT_DANMAKU_PREFERENCES }),
    })
    const view = render(<PipPage />)
    await flush()
    const loadingStatus = screen.getByRole('status')
    expect(loadingStatus).toHaveTextContent('正在载入画面')
    expect(loadingStatus).not.toHaveAttribute('data-error')
    expect(loadingStatus.querySelector('.pip-status-error')).toBeNull()

    // 2. Loading text coexisting with preferenceError marks container data-error="true" while keeping loading span non-error and diagnostic span selectable.
    view.unmount()
    install(pipState({ phase: 'opening' }))
    const withDiag = render(<PipPage />)
    await flush()
    const mixedStatus = screen.getByRole('status')
    expect(mixedStatus).toHaveAttribute('data-error', 'true')
    expect(mixedStatus.querySelector('.pip-status-error')).toBeNull()
    expect(mixedStatus.querySelector('.pip-diagnostic')).not.toBeNull()

    // 3. Plain-text sourceProblem without sourceDetail still marks data-error="true" and .pip-status-error.
    withDiag.unmount()
    install(pipState({ phase: 'ready', source: null }), {
      getDanmakuFeatures: () => ({ preferences: DEFAULT_DANMAKU_PREFERENCES }),
      getStreamPlayback: () => null,
    })
    render(<PipPage />)
    await flush()
    const sourceErrorStatus = screen.getByRole('status')
    expect(sourceErrorStatus).toHaveTextContent('画面来源尚未就绪')
    expect(sourceErrorStatus).toHaveAttribute('data-error', 'true')
    expect(sourceErrorStatus.querySelector('.pip-status-error')).toHaveTextContent('画面来源尚未就绪')
    expect(screen.queryByRole('button', { name: '查看原始错误' })).toBeNull()
  })
})

describe('PiP settings', () => {
  it('switches the options in main and offers recovery while a window is open', async () => {
    install(pipState({ phase: 'ready' }), {
      setEnhancedPipOptions: (args) => pipState({ phase: 'ready', options: { ...pipState().options, ...(args as object) } }),
    })
    render(<div className="studio"><PipSettings /></div>)
    await flush()
    expect(screen.getByText('已打开')).toBeInTheDocument()
    const lowPower = screen.getByRole('switch', { name: /低功耗/ })
    expect(lowPower).not.toBeChecked()
    fireEvent.click(lowPower)
    await waitFor(() => expect(lowPower).toBeChecked())
    expect(invoked('setEnhancedPipOptions')[0]!.args).toEqual({ lowPower: true })
    expect(screen.queryByRole('switch', { name: /卡顿时自动恢复/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '恢复画面' }))
    await waitFor(() => expect(invoked('recoverEnhancedPip')).toHaveLength(1))
  })

  it('hides recovery when no window is open', async () => {
    install(pipState({ phase: 'closed', streamId: null, source: null }))
    render(<div className="studio"><PipSettings /></div>)
    await flush()
    expect(screen.getByText('未打开')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复画面' })).toBeNull()
  })
})

describe('PipButton dock popover', () => {
  it('exposes 低功耗 toggle and 恢复画面 action inside the dock PiP popover', async () => {
    install(pipState({ phase: 'ready' }), {
      setEnhancedPipOptions: (args) => pipState({ phase: 'ready', options: { ...pipState().options, ...(args as object) } }),
    })
    const session = new Session({ createSampler: () => null })
    try {
      await act(async () => {
        await session.loadSource('official', {
          kind: 'progressive',
          url: '/test-sources/official.mp4',
          input: '/test-sources/official.mp4',
          label: '测试',
          loop: true,
          viaProxy: false,
          platform: 'douyu',
        })
      })
      render(<SessionProvider session={session}><div className="studio"><PipButton /></div></SessionProvider>)
      await flush()
      fireEvent.click(screen.getByRole('button', { name: '画中画' }))
      const menu = screen.getByRole('dialog', { name: '画中画' })
      const lowPower = within(menu).getByRole('switch', { name: /低功耗/ })
      expect(lowPower).not.toBeChecked()
      fireEvent.click(lowPower)
      await waitFor(() => expect(lowPower).toBeChecked())
      expect(invoked('setEnhancedPipOptions')[0]!.args).toEqual({ lowPower: true })

      fireEvent.click(within(menu).getByRole('button', { name: '恢复画面' }))
      await waitFor(() => expect(invoked('recoverEnhancedPip')).toHaveLength(1))

      push(pipState({ phase: 'closed', streamId: null, source: null }))
      await flush()
      expect(within(menu).queryByRole('button', { name: '恢复画面' })).toBeNull()
    } finally {
      session.dispose()
    }
  })
})
