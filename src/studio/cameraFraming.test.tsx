/**
 * The camera framing sheet must come up usable: its preview canvas mounts a commit after the
 * sheet itself (Sheet waits for the dialog to open), and it has to start reading frames then.
 */

import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import { CameraStore, DEFAULT_CAMERA_WINDOW } from '../app/camera'
import { primeMediaElement } from '../test/setup'
import { CameraFraming } from './CameraFraming'

const sample = vi.hoisted(() => vi.fn())
const tighten = vi.hoisted(() => vi.fn())
vi.mock('../ui/cameraFrames', async importOriginal => ({ ...await importOriginal<typeof import('../ui/cameraFrames')>(), sampleCameraFrames: sample }))
vi.mock('../ui/cameraTighten', () => ({ tightenCamera: tighten }))
beforeEach(() => { sample.mockReset().mockResolvedValue({ frames: new Uint8Array(), width: 80, height: 60 }); tighten.mockReset() })

const sessions: Session[] = []
afterEach(() => {
  cleanup()
  while (sessions.length > 0) sessions.pop()?.dispose()
  vi.restoreAllMocks()
})

describe('摄像头小窗', () => {
  it('shows the commentary frame and enables 保存 once it is open', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    const video = session.engine.element('commentary')
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 1280 }, videoHeight: { configurable: true, value: 720 } })
    primeMediaElement(video, { duration: 60, currentTime: 3 })
    const drawn = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: drawn } as unknown as CanvasRenderingContext2D)

    render(<StrictMode><SessionProvider session={session}>
      <CameraFraming initial={null} onSave={() => {}} onRemove={null} onClose={() => {}} />
    </SessionProvider></StrictMode>)

    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled())
    expect(drawn).toHaveBeenCalled()
  })

  it('paints consecutive 60fps frames without dropping them to a 60ms throttle', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    const video = session.engine.element('commentary')
    let rvfc: VideoFrameRequestCallback | undefined
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 1280 },
      videoHeight: { configurable: true, value: 720 },
      requestVideoFrameCallback: {
        configurable: true,
        value: vi.fn((next: VideoFrameRequestCallback) => { rvfc = next; return 1 }),
      },
      cancelVideoFrameCallback: { configurable: true, value: vi.fn() },
    })
    primeMediaElement(video, { duration: 60, currentTime: 3 })
    const drawn = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: drawn } as unknown as CanvasRenderingContext2D)

    render(<SessionProvider session={session}>
      <CameraFraming initial={null} onSave={() => {}} onRemove={null} onClose={() => {}} />
    </SessionProvider>)

    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled())
    drawn.mockClear()

    act(() => {
      rvfc?.(100, { mediaTime: 3.016 } as VideoFrameCallbackMetadata)
      rvfc?.(116, { mediaTime: 3.033 } as VideoFrameCallbackMetadata)
      rvfc?.(133, { mediaTime: 3.05 } as VideoFrameCallbackMetadata)
    })
    expect(drawn).toHaveBeenCalledTimes(3)
  })

  const rough = { x: 0.1, y: 0.2, w: 0.4, h: 0.4 }
  const fitted = { x: 0.12, y: 0.22, w: 0.35, h: 0.35 }
  async function open(onRemove: (() => boolean) | null = null, initial = rough) {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    const video = session.engine.element('commentary')
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 1280 }, videoHeight: { configurable: true, value: 720 } })
    primeMediaElement(video, { duration: 60, currentTime: 3 })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    const save = vi.fn()
    const close = vi.fn()
    render(<SessionProvider session={session}><CameraFraming initial={initial} onSave={save} onRemove={onRemove} onClose={close} /></SessionProvider>)
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled())
    return { save, video, close }
  }

  it('confirms removal in place, keeping the crop and placement after a failed write', async () => {
    const memory = new Map<string, string>()
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { memory.set(key, value) }),
    }
    const room = 'douyu:9999'
    const config = { crop: rough, window: { ...DEFAULT_CAMERA_WINDOW, x: 0.4, y: 0.3 }, enabled: true, updatedAt: 1 }
    const store = new CameraStore(storage)
    store.set(room, config)
    storage.setItem.mockImplementationOnce(() => { throw new Error('storage full') })
    const remove = vi.fn(() => store.remove(room))
    const { close } = await open(remove)
    const button = (name: string) => screen.getByRole('button', { name })
    const trigger = '删除此房间的小窗设置'

    fireEvent.click(button(trigger))
    expect(remove).not.toHaveBeenCalled()
    expect(button('取消')).toHaveFocus()
    fireEvent.click(button('取消'))
    expect(button(trigger)).toHaveFocus()
    fireEvent.click(button(trigger))
    expect(fireEvent.keyDown(button('取消'), { key: 'Escape' })).toBe(false)
    expect(button(trigger)).toBeInTheDocument()
    expect(close).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()

    fireEvent.click(button(trigger))
    fireEvent.click(button('确认删除'))
    expect(await screen.findByRole('alert')).toHaveTextContent('小窗设置删除失败，请重试')
    expect(button(trigger)).toBeEnabled()
    expect(store.get(room)).toEqual(config)
    expect(new CameraStore(storage).get(room)).toEqual(config)

    fireEvent.click(button(trigger))
    expect(remove).toHaveBeenCalledTimes(1)
    fireEvent.click(button('确认删除'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(remove).toHaveBeenCalledTimes(2)
    expect(new CameraStore(storage).get(room)).toBeNull()
  })

  it('says the fit is partial when a side stayed put, unless that side is on the edge of the picture', async () => {
    await open()
    tighten.mockResolvedValue({ roi: { x: rough.x, y: 0.22, w: 0.37, h: 0.35 }, found: [false, true, true, true], ambiguous: false })
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    expect(await screen.findByRole('status')).toHaveTextContent('已部分贴边，其余可手动调整')
    cleanup()
    // A camera against the left edge: the left side cannot move and is already right.
    await open(null, { ...rough, x: 0 })
    tighten.mockResolvedValue({ roi: { x: 0, y: 0.22, w: 0.37, h: 0.35 }, found: [false, true, true, true], ambiguous: false })
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    expect(await screen.findByRole('status')).toHaveTextContent('已贴边，确认后可保存')
  })

  it('keeps ambiguous results unchanged and lets the viewer undo an accepted fit before saving', async () => {
    const { save } = await open()
    tighten.mockResolvedValue({ roi: fitted, found: [true, true, true, true], ambiguous: true })
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    expect(await screen.findByRole('status')).toHaveTextContent('选框未改动')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(save).toHaveBeenLastCalledWith(rough)
    tighten.mockResolvedValue({ roi: fitted, found: [true, true, true, true], ambiguous: false })
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    const undo = await screen.findByRole('button', { name: '撤回贴边' })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(save).toHaveBeenLastCalledWith(fitted)
    fireEvent.click(undo)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(save).toHaveBeenLastCalledWith(rough)
  })

  it('does not apply a late worker result after a source seek cancels the analysis', async () => {
    const { save, video } = await open()
    let finish!: (value: unknown) => void
    tighten.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    await waitFor(() => expect(tighten).toHaveBeenCalledOnce())
    fireEvent(video, new Event('seeking'))
    await act(async () => { finish({ roi: fitted, found: [true, true, true, true], ambiguous: false }) })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(save).toHaveBeenCalledWith(rough)
    expect(screen.getByRole('status')).toHaveTextContent('画面已变化')
    expect(screen.queryByRole('button', { name: '撤回贴边' })).toBeNull()
  })

  it('explains paused sampling instead of reporting an unexplained generic failure', async () => {
    const { save } = await open()
    sample.mockRejectedValue(new Error('解说已暂停. 请恢复播放后重新贴边.'))
    fireEvent.click(screen.getByRole('button', { name: '贴边' }))
    expect(await screen.findByRole('status')).toHaveTextContent('解说已暂停')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(save).toHaveBeenCalledWith(rough)
    expect(tighten).not.toHaveBeenCalled()
  })

  it('adapts stage aspect ratio to portrait streams and flips top-edge size badges inside the stage', async () => {
    const session = new Session({ createSampler: () => null })
    sessions.push(session)
    const video = session.engine.element('commentary')
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 1080 }, videoHeight: { configurable: true, value: 1920 } })
    primeMediaElement(video, { duration: 60, currentTime: 3 })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(304)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(540)

    const { container } = render(
      <SessionProvider session={session}>
        <CameraFraming initial={{ x: 0, y: 0, w: 0.4, h: 0.25 }} onSave={() => {}} onRemove={null} onClose={() => {}} />
      </SessionProvider>,
    )
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled())
    const stage = container.querySelector<HTMLElement>('.framing-stage')!
    expect(stage.style.getPropertyValue('--framing-aspect')).toBe('1080 / 1920')
    const roiWindow = container.querySelector<HTMLElement>('.roi-window')!
    expect(roiWindow).toHaveAttribute('data-flush-w', 'true')
    expect(roiWindow).toHaveAttribute('data-flush-n', 'true')
    const sizeBadge = container.querySelector<HTMLElement>('.roi-size')!
    expect(sizeBadge).toHaveAttribute('data-size-pos', 'inside')
  })
})
