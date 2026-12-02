import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '../app/apiClient'
import type { BufferState } from '../../electron/bufferManager'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { primeMediaElement } from '../test/setup'
import { Intake } from './Intake'
import { SourceChip } from './SourceChip'
import { reorderSavedRooms, resetSavedRooms, type SavedRoom } from './savedRooms'
import { SourceLoaderProvider, useSourceLoader } from './sources'

let session: Session
let bufferEvent: (state: BufferState) => void
const saved: SavedRoom = { id: 'saved', role: 'official', platform: 'huya', input: '12345', label: '测试收藏', savedAt: 0 }
beforeEach(() => {
  resetSavedRooms()
  vi.stubGlobal('streamSyncer', { invoke: vi.fn(async () => ({ ok: true, value: {} })) })
  vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => ({ ok: true, value: method === 'listSavedRooms' ? [saved] : {} }) as never)
  vi.spyOn(apiClient, 'subscribeBuffer').mockImplementation(listener => { bufferEvent = listener; return () => {} })
  session = new Session({ createSampler: () => null })
})
afterEach(() => { cleanup(); resetSavedRooms(); session.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function mount(children: React.ReactNode) {
  return render(<SessionProvider session={session}><SourceLoaderProvider>{children}</SourceLoaderProvider></SessionProvider>)
}

const direct = '/clip.mp4'
const resolveFailure = { ok: false as const, code: 'test', message: '载入失败' }

function deferResolveFailure() {
  let fail!: () => void
  const resolve = vi.spyOn(apiClient, 'resolve').mockImplementationOnce(() => new Promise(done => {
    fail = () => done(resolveFailure)
  })).mockResolvedValue(resolveFailure)
  return { resolve, fail: () => fail() }
}

describe('source attachment and intake drafts', () => {
  it('can retry an empty source on its fifth reconnect and stop the new attempt before either resolve returns', async () => {
    const replies: Array<(result: Awaited<ReturnType<typeof apiClient.resolve>>) => void> = []
    const resolve = vi.spyOn(apiClient, 'resolve').mockImplementation(() => new Promise(done => replies.push(done)))
    const stop = vi.spyOn(apiClient, 'stopBuffer')
    const attach = vi.spyOn(session, 'loadSource')
    mount(<SourceChip role="official" />)
    fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
    const field = screen.getByRole('textbox', { name: '画面链接' })
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6657' } })
    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    act(() => {
      bufferEvent({ role: 'official', state: 'reconnecting', seconds: 0, attempt: 5,
        failure: { stage: 'connect', code: 'connection-refused', message: '无法连接直播服务器' } })
      session.flush()
    })
    expect(screen.getByText(/第 5 次重试/)).toBeVisible()
    const retry = screen.getByRole('button', { name: '重试' })
    expect(retry).toBeEnabled()
    fireEvent.click(retry)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(resolve.mock.calls[1]).toEqual(resolve.mock.calls[0])
    await act(async () => { replies[0]!(resolveFailure) })
    expect(screen.queryByText('载入失败')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消载入' }))
    expect(screen.getByRole('button', { name: '载入' })).toBeEnabled()
    expect(stop.mock.calls.every(([role]) => role === 'official')).toBe(true)
    expect(stop).toHaveBeenCalledWith('official')
    await act(async () => { replies[1]!({ ok: true, value: { ok: true, stream: {
      platform: 'douyu', channel: '6657', kind: 'hls', url: 'app://app/buffer/old', label: '旧请求', requiresProxy: false,
    } } }) })
    expect(attach).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/12345' } })
    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    expect(resolve.mock.lastCall?.[0]).toBe('https://live.bilibili.com/12345')
    await act(async () => { replies[2]!(resolveFailure) })
  })

  it('allows cancelling a pending intake load and submitting a different link immediately', async () => {
    const { resolve, fail } = deferResolveFailure()
    mount(<Intake onClose={() => {}} onSchedule={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6657' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    fireEvent.click(screen.getByRole('button', { name: '取消载入' }))
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/12345' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加' })) })
    await act(async () => { fail() })
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(field).toHaveValue('https://live.bilibili.com/12345')
  })

  it('keeps the intake input empty after cancelling without retyping when the cancelled resolve rejects late', async () => {
    const { fail } = deferResolveFailure()
    mount(<Intake onClose={() => {}} onSchedule={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: 'https://www.douyu.com/6657' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(field).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: '取消载入' }))
    await act(async () => { fail() })
    expect(field).toHaveValue('')
  })

  it('hides the previous buffer failure while resolving a replacement and keeps buffer failures visible alongside media errors', async () => {
    let reply!: (result: Awaited<ReturnType<typeof apiClient.resolve>>) => void
    const resolve = vi.spyOn(apiClient, 'resolve').mockImplementation(() => new Promise(done => { reply = done }))
    let loader!: ReturnType<typeof useSourceLoader>
    function Controls() { loader = useSourceLoader(); return <SourceChip role="official" /> }
    mount(<Controls />)
    await session.loadSource('official', { kind: 'progressive', url: direct, input: direct, label: '旧源', loop: false, viaProxy: false })
    act(() => {
      bufferEvent({ role: 'official', state: 'failed', seconds: 0, reason: 'upstream-ended',
        failure: { stage: 'connect', code: 'connection-refused', message: '无法连接直播服务器' } })
      session.flush()
    })
    fireEvent.click(screen.getByRole('button', { name: /画面：/ }))
    expect(screen.getByText(/本地缓冲失败/)).toBeVisible()

    const field = screen.getByRole('textbox', { name: '画面链接' })
    fireEvent.change(field, { target: { value: 'https://live.bilibili.com/12345' } })
    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    expect(screen.queryByText(/本地缓冲失败/)).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()

    act(() => {
      bufferEvent({ role: 'official', state: 'reconnecting', seconds: 0, attempt: 1,
        failure: { stage: 'http', status: 503, code: 'upstream-http-error', message: '服务暂不可用' } })
      session.flush()
    })
    expect(screen.getByText(/第 1 次重试/)).toBeVisible()
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()

    await act(async () => { reply(resolveFailure) })
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/载入失败/)).toBeVisible()
    expect(screen.getByText(/第 1 次重试/)).toBeVisible()

    act(() => {
      loader.clearProblem('official')
      const video = session.engine.element('official')
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'not decodable' } })
      video.dispatchEvent(new Event('error'))
      session.flush()
    })
    expect(screen.getByText(/第 1 次重试/)).toBeVisible()
    expect(screen.getByText('不支持该媒体格式或编码')).toBeVisible()
  })

  it('keeps the replacement buffer state when an older local attachment finishes stopping', async () => {
    let finishStop!: () => void
    const ok = { ok: true as const, value: { ok: true as const } }
    vi.spyOn(apiClient, 'stopBuffer').mockImplementationOnce(() => new Promise(done => { finishStop = () => done(ok) })).mockResolvedValue(ok)
    const pending = session.loadSource('official', { input: direct, url: direct, label: '本地', kind: 'progressive', loop: false, viaProxy: false })
    session.unloadSource('official')
    session.beginSourceChange('official')
    bufferEvent({ role: 'official', state: 'reconnecting', seconds: 0, attempt: 1 })
    finishStop()
    await pending
    expect(session.flush().buffers.official?.state).toBe('reconnecting')
  })

  it('leaves the source panel open after a rejected direct attachment and retries in place', async () => {
    mount(<SourceChip role="official" />)
    fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
    const field = screen.getByRole('textbox', { name: '画面链接' })
    const load = vi.spyOn(session, 'loadSource')
    fireEvent.change(field, { target: { value: direct } })
    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    const video = session.engine.element('official')
    await waitFor(() => expect(session.engine.getState().official.attachMode).toBeTruthy())
    act(() => {
      Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'not decodable' } })
      video.dispatchEvent(new Event('error'))
    })
    const retry = await screen.findByRole('button', { name: '载入' })
    expect(field).toHaveValue(direct)
    fireEvent.click(retry)
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await act(async () => { primeMediaElement(video) })
    await waitFor(() => expect(screen.queryByRole('textbox', { name: '画面链接' })).toBeNull())
  })

  it.each(['ready', 'error'] as const)('accepts a slow attachment without a loader error, even if it later becomes %s', async (status) => {
    vi.useFakeTimers()
    try {
      let loader!: ReturnType<typeof useSourceLoader>
      function Controls() { loader = useSourceLoader(); return <SourceChip role="official" /> }
      mount(<Controls />)
      fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
      fireEvent.change(screen.getByRole('textbox', { name: '画面链接' }), { target: { value: direct } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '载入' })) })
      expect(loader.state.official.busy).toBe(true)
      expect(session.engine.getState().official.status).toBe('loading')
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(session.engine.getState().official.status).toBe('loading')
      expect(loader.state.official).toMatchObject({ problem: null, busy: false })
      expect(screen.getByRole('button', { name: /^画面：/ })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('textbox', { name: '画面链接' })).toBeNull()

      const video = session.engine.element('official')
      await act(async () => {
        if (status === 'ready') primeMediaElement(video)
        else {
          Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: 'not decodable' } })
          video.dispatchEvent(new Event('error'))
        }
      })
      expect(screen.getByRole('button', { name: /^画面：/ })).toHaveAttribute('data-status', status)
      expect(loader.state.official.problem).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears a submitted bare room immediately and restores it and its platform on failure', async () => {
    const { resolve, fail } = deferResolveFailure()
    const close = vi.fn()
    mount(<Intake onClose={close} onSchedule={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: '12345' } })
    fireEvent.click(screen.getByRole('radio', { name: '哔哩哔哩' }))
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(field).toHaveValue('')
    expect(screen.queryByRole('radiogroup', { name: '选择房间号所属平台' })).toBeNull()
    await act(async () => { fail() })
    await screen.findByRole('alert')
    expect(field).toHaveValue('12345')
    expect(screen.getByRole('radio', { name: '哔哩哔哩' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]?.slice(0, 3)).toEqual(['12345', 'bilibili', 'official'])
    expect(close).not.toHaveBeenCalled()
  })

  it.each(['edit', 'switch', 'switch-back'] as const)('does not restore an old submission after a draft %s', async (mode) => {
    const { fail } = deferResolveFailure()
    mount(<Intake onClose={vi.fn()} onSchedule={() => {}} />)
    fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.change(field, { target: { value: '12345' } })
    fireEvent.click(screen.getByRole('radio', { name: '哔哩哔哩' }))
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    if (mode !== 'edit') {
      fireEvent.click(screen.getByRole('radio', { name: /^解说/ }))
      expect(field).toHaveValue('')
      if (mode === 'switch-back') fireEvent.click(screen.getByRole('radio', { name: /^画面/ }))
    } else fireEvent.change(field, { target: { value: '67890' } })
    await act(async () => { fail() })
    expect(field).toHaveValue(mode === 'edit' ? '67890' : '')
    expect(screen.queryByRole('radio', { name: '哔哩哔哩', checked: true })).toBeNull()
  })

  it('fills the source panel from a failed favorite so it can be retried there', async () => {
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: false, code: 'test', message: '载入失败' })
    mount(<SourceChip role="official" />)
    fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
    fireEvent.click(await screen.findByRole('button', { name: /测试收藏/ }))
    await screen.findByRole('alert')
    expect(screen.getByRole('textbox', { name: '画面链接' })).toHaveValue('12345')
    expect(screen.getByRole('radio', { name: '虎牙' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '载入' }))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    expect(resolve.mock.calls[1]?.slice(0, 3)).toEqual(['https://www.huya.com/12345', 'huya', 'official'])
  })

  it('loads a bare YouTube video ID from the quick favorites list as its watch URL and highlights only the active stage', async () => {
    const channelId = 'UC1234567890123456789012'
    const channelUrl = `https://www.youtube.com/channel/${channelId}/live`
    const stageA: SavedRoom = {
      id: 'yt-a', role: 'official', platform: 'youtube', input: 'https://youtu.be/StageA12345', label: 'A 舞台', savedAt: 2,
      metadata: { roomId: channelId, url: channelUrl, nickname: 'PGL', title: 'PGL Stream A', avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 2 },
    }
    const stageB: SavedRoom = {
      id: 'yt-b', role: 'official', platform: 'youtube', input: 'StageB67890', label: 'B 舞台', savedAt: 1,
      metadata: { roomId: channelId, url: channelUrl, nickname: 'PGL', title: 'PGL Stream B', avatarUrl: null, coverUrl: null, status: 'live', lastStartedAt: null, startTimeSource: null, collectedAt: 1 },
    }
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method) => ({ ok: true, value: method === 'listSavedRooms' ? [stageA, stageB] : {} }) as never)
    const resolve = vi.spyOn(apiClient, 'resolve').mockResolvedValue({ ok: false, code: 'test', message: '载入失败' })
    await act(async () => {
      await session.loadSource('official', { kind: 'progressive', url: direct, input: 'https://www.youtube.com/watch?v=StageA12345', label: 'YouTube 直播', loop: false, viaProxy: true, platform: 'youtube' })
      primeMediaElement(session.engine.element('official'))
    })
    mount(<SourceChip role="official" />)
    fireEvent.click(screen.getByRole('button', { name: /^画面：/ }))
    const btnA = await screen.findByRole('button', { name: /PGL Stream A/ })
    const btnB = screen.getByRole('button', { name: /PGL Stream B/ })
    expect(btnA).toHaveAttribute('aria-current', 'true')
    expect(btnA).toBeDisabled()
    expect(btnB).not.toHaveAttribute('aria-current')
    expect(btnB).not.toBeDisabled()
    fireEvent.click(btnB)
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect(resolve.mock.calls[0]?.slice(0, 3)).toEqual(['https://www.youtube.com/watch?v=StageB67890', 'youtube', 'official'])
  })

  it.each(['draft', 'loading'] as const)('does not close for a first frame with the other side %s', async mode => {
    const close = vi.fn()
    const { resolve, fail } = deferResolveFailure()
    mount(<Intake onClose={close} onSchedule={() => {}} />)
    const field = screen.getByRole('textbox', { name: '直播间链接' })
    fireEvent.click(screen.getByRole('radio', { name: /解说/ }))
    fireEvent.change(field, { target: { value: mode === 'draft' ? direct : '12345' } })
    if (mode === 'loading') {
      fireEvent.click(screen.getByRole('radio', { name: '斗鱼' }))
      fireEvent.click(screen.getByRole('button', { name: '添加' }))
      expect(field).toHaveValue('')
      expect(resolve).toHaveBeenCalled()
    }
    await act(async () => {
      await session.loadSource('official', { kind: 'progressive', url: direct, input: direct, label: '第一路', loop: false, viaProxy: false })
      const video = session.engine.element('official')
      primeMediaElement(video)
      Object.defineProperty(video, 'videoWidth', { value: 640 })
      video.dispatchEvent(new Event('loadeddata'))
    })
    expect(session.snapshot.media.official.firstFrame).toBe(true)
    expect(close).not.toHaveBeenCalled()
    if (mode === 'loading') await act(async () => { fail() })
    expect(field).toHaveValue(mode === 'draft' ? direct : '12345')
    expect(close).not.toHaveBeenCalled()
  })

  it('offers no local file picker or drop instructions in either entry point', async () => {
    const { container } = mount(<><Intake onClose={vi.fn()} onSchedule={() => {}} /><SourceChip role="official" /></>)
    fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
    expect(container.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByText('本地文件')).toBeNull()
    expect(screen.queryByText(/支持将视频文件拖入窗口|已拖入/)).toBeNull()
  })

  it('displays SavedList in persisted custom order and updates immediately after reordering', async () => {
    const first: SavedRoom = { id: 'o1', role: 'official', platform: 'douyu', input: '100', label: '画面收藏一', savedAt: 100 }
    const comment: SavedRoom = { id: 'c1', role: 'commentary', platform: 'bilibili', input: '200', label: '解说收藏一', savedAt: 200 }
    const second: SavedRoom = { id: 'o2', role: 'official', platform: 'huya', input: '300', label: '画面收藏二', savedAt: 300 }
    let current = [first, comment, second]
    vi.spyOn(apiClient, 'feature').mockImplementation(async (method, args) => {
      if (method === 'listSavedRooms') return { ok: true, value: structuredClone(current) } as never
      if (method === 'reorderSavedRooms') {
        const { ids } = args as { ids: string[] }
        const byId = new Map(current.map(room => [room.id, room]))
        current = ids.map(id => byId.get(id)!).filter(Boolean)
        return { ok: true, value: structuredClone(current) } as never
      }
      return { ok: true, value: {} } as never
    })

    mount(<SourceChip role="official" />)
    fireEvent.click(screen.getByRole('button', { name: '画面：未载入' }))
    const list = await screen.findByRole('list', { name: '画面收藏列表' })
    const names = () => within(list).getAllByRole('button').map(button => button.textContent)
    expect(names().map(text => text?.includes('画面收藏一'))).toEqual([true, false])
    expect(names().map(text => text?.includes('画面收藏二'))).toEqual([false, true])

    await act(async () => {
      expect(await reorderSavedRooms(['o2', 'c1', 'o1'])).toBeNull()
    })
    expect(names().map(text => text?.includes('画面收藏二'))).toEqual([true, false])
    expect(names().map(text => text?.includes('画面收藏一'))).toEqual([false, true])
  })
})
