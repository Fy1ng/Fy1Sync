import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session, SessionSnapshot } from '../app/session'
import { DEFAULT_CAMERA_WINDOW, type CameraConfig } from '../app/camera'
import type { CameraControls } from '../app/useCamera'
import { DEFAULT_SETTINGS } from '../app/settings'
import { CameraUpscaler, CameraUpscalerInitError, probeWebGpu, type UpscaleDiagnostics } from '../media/upscale/renderer'
import { CameraButton } from '../studio/CameraButton'
import { useCameraUpscale } from './useCameraUpscale'

const context = vi.hoisted(() => ({
  session: null as unknown as Session,
  snapshot: null as unknown as SessionSnapshot,
  generation: 1,
}))
vi.mock('../app/SessionContext', () => ({ useSession: () => context.session, useSessionSnapshot: () => context.snapshot }))
vi.mock('../media/upscale/renderer', async importOriginal => {
  const original = await importOriginal<typeof import('../media/upscale/renderer')>()
  return {
    CameraUpscaler: { create: vi.fn() },
    CameraUpscalerInitError: original.CameraUpscalerInitError,
    probeWebGpu: vi.fn(),
  }
})

type CreateOptions = Parameters<typeof CameraUpscaler.create>[0]
interface PendingRenderer {
  config: CreateOptions
  update: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  setCompareOriginal: ReturnType<typeof vi.fn>
  setInteracting: ReturnType<typeof vi.fn>
  diagnostics: ReturnType<typeof vi.fn>
  resolve(initialDiag?: Partial<UpscaleDiagnostics>): Promise<void>
  reject(error: Error): Promise<void>
}

let pending: PendingRenderer[]
let video: HTMLVideoElement
const config: CameraConfig = {
  crop: { x: 0.1, y: 0.2, w: 0.3, h: 0.2 }, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1,
}

function Probe({
  camera = config,
  width = 600,
  height = 400,
  deferResize = false,
  mountCanvas = true,
  withMenu = false,
  onNotifyPainted,
  onSetInteraction,
}: {
  camera?: CameraConfig
  width?: number
  height?: number
  deferResize?: boolean
  mountCanvas?: boolean
  withMenu?: boolean
  onNotifyPainted?: (fn: () => void) => void
  onSetInteraction?: (fn: (next: { dragging: boolean; resizing: boolean }) => void) => void
}): React.ReactNode {
  const upscale = useCameraUpscale(camera, width, height, deferResize)
  onNotifyPainted?.(upscale.notifyFallbackPainted)
  onSetInteraction?.(upscale.setInteraction)
  const cameraControls: CameraControls = {
    available: true,
    config: camera,
    setEnabled: vi.fn(),
    setWindow: vi.fn(),
    setCrop: vi.fn(),
    clear: vi.fn(),
  } as unknown as CameraControls
  return <div
    data-testid="state"
    data-mode={upscale.state.mode}
    data-reason={upscale.state.reason}
    data-supported={String(upscale.state.supported)}
    data-source={`${upscale.state.sourceWidth}x${upscale.state.sourceHeight}`}
    data-output={`${upscale.state.outputWidth}x${upscale.state.outputHeight}`}
    data-scale={upscale.state.scale}
    data-effective-tier={upscale.state.effectiveTier}
    data-compare={upscale.state.compareOriginal}
    data-needs-fallback={String(upscale.needsFallbackPaint)}
  >
    {mountCanvas && upscale.active && <canvas key={upscale.canvasKey} ref={upscale.canvas} />}
    {withMenu && <CameraButton camera={cameraControls} onFrame={vi.fn()} upscale={upscale.state} />}
    <button onPointerDown={() => upscale.setCompareOriginal(true)} onPointerUp={() => upscale.setCompareOriginal(false)}>原图</button>
  </div>
}

const presentedDiag = (overrides: Partial<UpscaleDiagnostics> = {}): UpscaleDiagnostics => ({
  tier: 'quality',
  effectiveTier: 'quality',
  passes: ['crop', 'temporal', 'span', 'bilinear'],
  sourceWidth: 226,
  sourceHeight: 128,
  scale: 313 / 226,
  width: 313,
  height: 177,
  frames: 1,
  inferenceFrames: 1,
  presented: true,
  presentationGeneration: 0,
  lastMediaTime: 0,
  compareOriginal: false,
  precision: 'f32',
  timing: 'queue-latency',
  gpu: { count: 0, p50: 0, p95: 0, max: 0 },
  samples: [],
  lifetime: { count: 0, p50: 0, p95: 0, max: 0 },
  histogram: [],
  frameInterval: 1000 / 60,
  adapter: null,
  ...overrides,
})

beforeEach(() => {
  pending = []
  context.generation = 1
  video = document.createElement('video')
  Object.defineProperties(video, { videoWidth: { configurable: true, value: 1920 }, videoHeight: { configurable: true, value: 1080 } })
  context.session = {
    engine: {
      element: () => video,
      playbackRevisions: () => ({ generation: context.generation, observationRevision: 1, discontinuities: 0, seekRevision: 0 }),
    },
    notice: vi.fn(),
    updateSettings: vi.fn(),
  } as unknown as Session
  context.snapshot = {
    settings: { ...DEFAULT_SETTINGS, cameraUpscale: 'quality' },
    pipPresentationReduced: false,
    media: { commentary: { descriptor: { input: 'fixture-a' } } },
  } as unknown as SessionSnapshot
  vi.mocked(probeWebGpu).mockReset().mockResolvedValue(true)
  vi.mocked(CameraUpscaler.create).mockReset().mockImplementation((options) => {
    let resolve!: (instance: CameraUpscaler) => void
    let reject!: (error: Error) => void
    const promise = new Promise<CameraUpscaler>((done, fail) => { resolve = done; reject = fail })
    const update = vi.fn()
    const dispose = vi.fn()
    const setCompareOriginal = vi.fn()
    const setInteracting = vi.fn()
    const diagnostics = vi.fn(() => presentedDiag({ presented: false }))
    pending.push({
      config: options,
      update,
      dispose,
      setCompareOriginal,
      setInteracting,
      diagnostics,
      resolve: async (initialDiag?: Partial<UpscaleDiagnostics>) => {
        if (initialDiag) diagnostics.mockReturnValue(presentedDiag(initialDiag))
        await act(async () => {
          resolve({ update, dispose, setCompareOriginal, setInteracting, diagnostics } as unknown as CameraUpscaler)
          await promise
        })
      },
      reject: async (error: Error) => {
        await act(async () => {
          reject(error)
          await promise.catch(() => {})
        })
      },
    })
    return promise
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('camera GPU ownership', () => {
  it('reports display geometry while off and refreshes metadata and DPR', async () => {
    context.snapshot.settings.cameraUpscale = 'off'
    render(<Probe width={300} height={200} />)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'off'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-source', '576x216')
    expect(screen.getByTestId('state')).toHaveAttribute('data-output', '300x200')
    vi.stubGlobal('devicePixelRatio', 2)
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 1280 }, videoHeight: { configurable: true, value: 720 } })
    act(() => video.dispatchEvent(new Event('loadedmetadata')))
    expect(screen.getByTestId('state')).toHaveAttribute('data-source', '384x144')
    expect(screen.getByTestId('state')).toHaveAttribute('data-output', '600x400')
    expect(screen.getByTestId('state')).toHaveAttribute('data-effective-tier', 'off')
    expect(CameraUpscaler.create).not.toHaveBeenCalled()
  })

  it('uses actual renderer geometry, requires presented===true, and handles first-frame onState arriving before .then()', async () => {
    render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    // Sole onState({ presented: true }) emitted synchronously during create() before .then() adopts instance!
    act(() => pending[0]!.config.onState?.(presentedDiag({
      tier: 'quality', effectiveTier: 'performance', sourceWidth: 226, sourceHeight: 128,
      width: 270, height: 152, scale: 270 / 226, presented: true,
    })))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    await pending[0]!.resolve()
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    expect(screen.getByTestId('state')).toHaveAttribute('data-source', '226x128')
    expect(screen.getByTestId('state')).toHaveAttribute('data-output', '270x152')
    expect(screen.getByTestId('state')).toHaveAttribute('data-scale', String(270 / 226))
    expect(screen.getByTestId('state')).toHaveAttribute('data-effective-tier', 'performance')

    // Missing or false `presented` must never prematurely activate WebGPU.
    act(() => pending[0]!.config.onState?.({ tier: 'quality' } as UpscaleDiagnostics))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
  })

  it('does not recreate on patchDescriptor (same generation) but recreates on same-descriptor reload (incremented generation)', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')

    // patchDescriptor replaces descriptor object without incrementing playbackRevisions.generation.
    context.snapshot = {
      ...context.snapshot,
      media: { commentary: { descriptor: { input: 'fixture-a', sourceQuality: '1080p' } } },
    } as unknown as SessionSnapshot
    view.rerender(<Probe />)
    expect(CameraUpscaler.create).toHaveBeenCalledTimes(1)
    expect(pending[0]!.dispose).not.toHaveBeenCalled()

    // load() with the EXACT same descriptor object increments playbackRevisions.generation.
    context.generation = 2
    context.snapshot = { ...context.snapshot }
    view.rerender(<Probe />)
    // Immediately falls back to 2d on the exact render that mounts the new canvas (no black flash!).
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(pending[1]!.config.canvas).not.toBe(pending[0]!.config.canvas)
  })

  it('isolates rapid source switch reverse-order resolution and React StrictMode double-effect', async () => {
    const view = render(<StrictMode><Probe /></StrictMode>)
    await waitFor(() => expect(pending).toHaveLength(1))
    // Rapid source switch while pending[0] is still initializing aborts pending[0] and starts pending[1] on a new canvas.
    context.generation = 2
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-b' } } } } as unknown as SessionSnapshot
    view.rerender(<StrictMode><Probe /></StrictMode>)
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0]!.config.signal?.aborted).toBe(true)
    expect(pending[1]!.config.signal?.aborted).toBe(false)
    expect(pending[1]!.config.canvas).not.toBe(pending[0]!.config.canvas)
    // Resolve pending[1] FIRST, then stale pending[0] SECOND (reverse order!).
    await pending[1]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    await pending[0]!.resolve({ presented: true })
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(pending[0]!.update).not.toHaveBeenCalled()
    expect(pending[1]!.dispose).not.toHaveBeenCalled()
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    view.unmount()
    expect(pending[1]!.dispose).toHaveBeenCalledTimes(1)
  })

  it('guards 2D fallback commit handoff against stale old-generation onState({ presented: true })', async () => {
    let notifyPainted: (() => void) | null = null
    render(<Probe onNotifyPainted={fn => { notifyPainted = fn }} />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true, presentationGeneration: 0 })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')

    let handoffResolved = false
    let handoffPromise!: Promise<void>
    act(() => {
      handoffPromise = Promise.resolve(pending[0]!.config.onBeforeCanvasReconfigure?.(1)).then(() => { handoffResolved = true })
    })
    // Phase 1: waiting for 2D background paint — GPU stays visible, handoff NOT resolved yet!
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    expect(screen.getByTestId('state')).toHaveAttribute('data-needs-fallback', 'true')
    expect(handoffResolved).toBe(false)

    // Phase 2: 2D painted, inject stale generation-0 onState({ presented: true }) in same batch!
    act(() => {
      notifyPainted!()
      pending[0]!.config.onState?.(presentedDiag({ presented: true, presentationGeneration: 0 }))
    })
    await handoffPromise
    expect(handoffResolved).toBe(true)
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')

    // Even after commit, stale generation-0 is still rejected; generation-1 restores WebGPU!
    act(() => pending[0]!.config.onState?.(presentedDiag({ presented: true, presentationGeneration: 0 })))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    act(() => pending[0]!.config.onState?.(presentedDiag({ presented: true, presentationGeneration: 1 })))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
  })

  it('tracks real mounted canvas node when stage hides (width 0) and remounts', async () => {
    const view = render(<Probe mountCanvas={false} />)
    await act(async () => { await Promise.resolve() })
    expect(CameraUpscaler.create).not.toHaveBeenCalled()
    view.rerender(<Probe mountCanvas />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    view.rerender(<Probe mountCanvas={false} />)
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    view.rerender(<Probe mountCanvas />)
    await waitFor(() => expect(pending).toHaveLength(2))
  })

  it('forwards temporary comparison without rebuilding and clears it on source changes', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    const original = screen.getByRole('button', { name: '原图' })
    fireEvent.pointerDown(original)
    expect(pending[0]!.setCompareOriginal).toHaveBeenLastCalledWith(true)
    expect(screen.getByTestId('state')).toHaveAttribute('data-compare', 'true')
    fireEvent.pointerUp(original)
    expect(pending[0]!.setCompareOriginal).toHaveBeenLastCalledWith(false)
    expect(CameraUpscaler.create).toHaveBeenCalledTimes(1)
    fireEvent.pointerDown(original)
    context.generation = 2
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-b' } } } } as unknown as SessionSnapshot
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('state')).toHaveAttribute('data-compare', 'false')
  })

  it('applies the latest display size, crop and metadata after asynchronous initialization', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]!.config.options.cssWidth).toBe(600)
    const camera = { ...config, crop: { x: 0.2, y: 0.1, w: 0.25, h: 0.5 } }
    view.rerender(<Probe camera={camera} width={900} height={600} />)
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 3840 }, videoHeight: { configurable: true, value: 2160 } })
    act(() => { video.dispatchEvent(new Event('loadedmetadata')); window.dispatchEvent(new Event('resize')) })
    await pending[0]!.resolve()
    expect(pending[0]!.update).toHaveBeenLastCalledWith(expect.objectContaining({
      crop: { x: 768, y: 216, width: 960, height: 1080 }, cssWidth: 900, cssHeight: 600, tier: 'quality',
    }))
    expect(CameraUpscaler.create).toHaveBeenCalledTimes(1)
  })

  it.each(['disable', 'unmount'] as const)('disposes a pending initialization after %s without adopting it', async (action) => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    if (action === 'disable') view.rerender(<Probe camera={{ ...config, enabled: false }} />)
    else view.unmount()
    await pending[0]!.resolve()
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(pending[0]!.update).not.toHaveBeenCalled()
  })

  it('uses the fallback during PiP low power and releases an active renderer without flashing blank GPU on resume', async () => {
    context.snapshot.pipPresentationReduced = true
    const view = render(<Probe />)
    await waitFor(() => expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'low-power'))
    expect(CameraUpscaler.create).not.toHaveBeenCalled()
    context.snapshot = { ...context.snapshot, pipPresentationReduced: false }
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    context.snapshot = { ...context.snapshot, pipPresentationReduced: true }
    view.rerender(<Probe />)
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'low-power')

    // Resuming from PiP low power MUST stay in 2d until new renderer confirms presented===true!
    context.snapshot = { ...context.snapshot, pipPresentationReduced: false }
    view.rerender(<Probe />)
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    await waitFor(() => expect(pending).toHaveLength(2))
    await pending[1]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
  })

  it('allows one device-loss reinitialization (init or runtime) and falls back to 2d/device-lost if retry rejects', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    // Init-time device-lost triggers exactly 1 retry!
    await pending[0]!.reject(new CameraUpscalerInitError('device-lost', 'lost during compile'))
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]!.config.canvas).not.toBe(pending[0]!.config.canvas)
    // Retry rejection settles as 2d / device-lost / supported: true.
    await pending[1]!.reject(new Error('adapter unavailable'))
    await waitFor(() => {
      expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
      expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'device-lost')
      expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'true')
    })
    expect(view.container.querySelector('canvas')).toBeNull()
    view.rerender(<Probe camera={{ ...config, enabled: false }} />)
    view.rerender(<Probe />)
    expect(CameraUpscaler.create).toHaveBeenCalledTimes(2)
  })

  it('falls back to 2d canvas with device-lost reason if reinitialization rejects after runtime device loss', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    vi.mocked(CameraUpscaler.create).mockRejectedValueOnce(new Error('adapter unavailable'))
    act(() => pending[0]!.config.onFailure?.('device-lost'))
    await waitFor(() => {
      expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
      expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'device-lost')
      expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'true')
    })
    expect(pending[0]!.dispose).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('canvas')).toBeNull()
  })

  it('preserves an overload cap across hide/show and room changes without changing preferences', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    act(() => pending[0]!.config.onDowngrade?.('performance'))
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]!.config.options.tier).toBe('performance')
    await pending[1]!.resolve({ presented: true })
    view.rerender(<Probe camera={{ ...config, enabled: false }} />)
    expect(pending[1]!.dispose).toHaveBeenCalledTimes(1)
    context.generation = 2
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-b' } } } } as unknown as SessionSnapshot
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(3))
    expect(pending[2]!.config.options.tier).toBe('performance')
    await pending[2]!.resolve({ presented: true })
    act(() => pending[2]!.config.onDowngrade?.('off'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'overload')
    expect(pending[2]!.dispose).toHaveBeenCalledTimes(1)
    expect(context.snapshot.settings.cameraUpscale).toBe('quality')
    expect(context.session.updateSettings).not.toHaveBeenCalled()
    expect(context.session.notice).toHaveBeenCalledTimes(2)
  })

  it('keeps FSR 1 active on span-unavailable downgrade and recovers from failure on tier switch or source reload without locking supported', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })
    act(() => pending[0]!.config.onDowngrade?.('performance', 'span-unavailable'))
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]!.config.options.tier).toBe('performance')
    expect(context.session.notice).toHaveBeenLastCalledWith('warn', '摄像头画质增强模型不可用，已自动降为省电')
    await pending[1]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'span-unavailable')

    // Render error falls back to 2D while keeping supported=true, and switching tier recovers.
    act(() => pending[1]!.config.onFailure?.('render-error'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'render-error')
    expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'true')
    context.snapshot = { ...context.snapshot, settings: { ...context.snapshot.settings, cameraUpscale: 'performance' } }
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(3))
    expect(pending[2]!.config.options.tier).toBe('performance')
    await pending[2]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })

    // Exhausted device-lost falls back to 2D, and reloading/changing stream generation allows recovery.
    act(() => pending[2]!.config.onFailure?.('device-lost'))
    await waitFor(() => expect(pending).toHaveLength(4))
    await pending[3]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })
    act(() => pending[3]!.config.onFailure?.('device-lost'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'device-lost')
    context.generation = 2
    context.snapshot = {
      ...context.snapshot,
      media: { ...context.snapshot.media, commentary: { ...context.snapshot.media.commentary, descriptor: { input: 'fixture-reloaded' } as SessionSnapshot['media']['commentary']['descriptor'] } },
    }
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(5))
    await pending[4]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')

    // Transient unsupported init rejection hides controls for this generation but does not permanently lock out new generations!
    context.generation = 3
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-c' } } } } as unknown as SessionSnapshot
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(6))
    await pending[5]!.reject(new CameraUpscalerInitError('unsupported', 'device failed'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'unsupported')
    expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'false')

    context.generation = 4
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-d' } } } } as unknown as SessionSnapshot
    view.rerender(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(7))
    await pending[6]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'true')
  })

  it('resets device-loss retry budget when source changes while unmounted and reports post-recovery render-error accurately', async () => {
    const view = render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true })

    // Exhaust the single retry on generation 1, let retry succeed & present, then hit an independent render-error!
    act(() => pending[0]!.config.onFailure?.('device-lost'))
    await waitFor(() => expect(pending).toHaveLength(2))
    await pending[1]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')

    act(() => pending[1]!.config.onFailure?.('render-error'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'render-error')

    // Unmount overlay completely, switch stream generation while unmounted, and remount:
    // the new generation MUST get a fresh single device-loss retry!
    view.unmount()
    context.generation = 2
    context.snapshot = { ...context.snapshot, media: { commentary: { descriptor: { input: 'fixture-unmounted-switch' } } } } as unknown as SessionSnapshot
    render(<Probe />)
    await waitFor(() => expect(pending).toHaveLength(3))
    await pending[2]!.resolve({ presented: true })
    act(() => pending[2]!.config.onFailure?.('device-lost'))
    await waitFor(() => expect(pending).toHaveLength(4))
    await pending[3]!.resolve({ presented: true })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
  })

  it('recovers through the real CameraButton menu on transient device-failed retry and round-trip tier switch', async () => {
    let view!: ReturnType<typeof render>
    vi.mocked(context.session.updateSettings).mockImplementation((patch) => {
      if (patch.cameraUpscale) {
        context.snapshot = { ...context.snapshot, settings: { ...context.snapshot.settings, cameraUpscale: patch.cameraUpscale } }
        view.rerender(<Probe withMenu />)
      }
    })
    view = render(<Probe withMenu />)
    await waitFor(() => expect(pending).toHaveLength(1))

    // 1. Transient requestDevice() failure after adapter probe preserves 2D/unsupported contract while exposing menu retry.
    await pending[0]!.reject(new CameraUpscalerInitError('unsupported', 'requestDevice failed'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'unsupported')
    expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'false')

    fireEvent.click(screen.getByRole('button', { name: '主播摄像头' }))
    expect(screen.queryByRole('radiogroup', { name: '小窗画质增强' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试画质增强' }))
    await waitFor(() => expect(pending).toHaveLength(2))
    await pending[1]!.resolve({ presented: true, tier: 'quality', effectiveTier: 'quality' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
    expect(screen.getByTestId('state')).toHaveAttribute('data-supported', 'true')

    // 2. Quality tier hits render-error -> real menu switches to performance -> switches back to quality and retries cleanly!
    act(() => pending[1]!.config.onFailure?.('render-error'))
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', '2d')
    expect(screen.getByTestId('state')).toHaveAttribute('data-reason', 'render-error')

    fireEvent.click(screen.getByRole('button', { name: '主播摄像头' }))
    fireEvent.click(screen.getByRole('radio', { name: '省电' }))
    await waitFor(() => expect(pending).toHaveLength(3))
    await pending[2]!.resolve({ presented: true, tier: 'performance', effectiveTier: 'performance' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')

    fireEvent.click(screen.getByRole('radio', { name: '画质' }))
    await waitFor(() => expect(pending).toHaveLength(4))
    expect(pending[3]!.config.options.tier).toBe('quality')
    await pending[3]!.resolve({ presented: true, tier: 'quality', effectiveTier: 'quality' })
    expect(screen.getByTestId('state')).toHaveAttribute('data-mode', 'webgpu')
  })

  it('defers ResizeObserver and renderer.update while resizing, then applies final geometry once on release and forwards setInteracting', async () => {
    const observers: { cb: () => void; disconnect: ReturnType<typeof vi.fn> }[] = []
    class FakeResizeObserver {
      disconnect = vi.fn()
      observe = vi.fn()
      constructor(cb: () => void) { observers.push({ cb, disconnect: this.disconnect }) }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)

    let setInteraction!: (next: { dragging: boolean; resizing: boolean }) => void
    const view = render(<Probe width={320} height={180} onSetInteraction={(fn) => { setInteraction = fn }} />)
    await waitFor(() => expect(pending).toHaveLength(1))
    await pending[0]!.resolve({ presented: true, tier: 'quality', effectiveTier: 'quality' })
    pending[0]!.update.mockClear()
    const observerCountBefore = observers.length

    // Enter resize interaction: ResizeObserver fires repeatedly, props change -> zero renderer.update calls.
    act(() => setInteraction({ dragging: true, resizing: true }))
    expect(pending[0]!.setInteracting).toHaveBeenCalledWith(true)
    view.rerender(<Probe width={500} height={280} deferResize onSetInteraction={(fn) => { setInteraction = fn }} />)
    act(() => { observers.at(-1)?.cb() })
    view.rerender(<Probe width={720} height={405} deferResize onSetInteraction={(fn) => { setInteraction = fn }} />)
    act(() => { observers.at(-1)?.cb() })
    expect(pending[0]!.update).not.toHaveBeenCalled()
    expect(observers).toHaveLength(observerCountBefore)

    // End resize interaction -> single final renderer.update and setInteracting(false).
    act(() => setInteraction({ dragging: false, resizing: false }))
    expect(pending[0]!.setInteracting).toHaveBeenLastCalledWith(false)
    view.rerender(<Probe width={720} height={405} deferResize={false} onSetInteraction={(fn) => { setInteraction = fn }} />)
    expect(pending[0]!.update).toHaveBeenCalledTimes(1)
    expect(pending[0]!.update).toHaveBeenLastCalledWith(expect.objectContaining({ cssWidth: 720, cssHeight: 405 }))
  })
})
