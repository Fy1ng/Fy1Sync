import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { Session } from './session'
import { SessionProvider } from './SessionContext'
import { setCameraStoreForTests, useCamera } from './useCamera'
import { cameraLegacyKeys, CameraStore, DEFAULT_CAMERA_WINDOW } from './camera'

let session: Session
afterEach(() => { cleanup(); session?.dispose(); setCameraStoreForTests(null) })
const crop = { x: 0.1, y: 0.2, w: 0.3, h: 0.2 }
const config = { crop, window: DEFAULT_CAMERA_WINDOW, enabled: true, updatedAt: 1 }
async function setup(input = '6657', sourceRoom: string | undefined = '6979222') {
  session = new Session({ createSampler: () => null })
  const store = new CameraStore(null)
  setCameraStoreForTests(store)
  await session.loadSource('commentary', { input, sourceRoom, platform: 'douyu', label: '斗鱼 6979222', kind: 'progressive', url: 'app://app/media/fixture', loop: false, viaProxy: false })
  return { store, view: () => renderHook(useCamera, { wrapper: ({ children }) => <SessionProvider session={session}>{children}</SessionProvider> }) }
}
describe('camera follows confirmed video identity', () => {
  it('restores each room crop and placement after switching rooms and recreating the local store', async () => {
    const values = new Map<string, string>()
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
    await setup()
    setCameraStoreForTests(new CameraStore(storage))
    const view = () => renderHook(useCamera, { wrapper: ({ children }) => <SessionProvider session={session}>{children}</SessionProvider> })
    const hook = view()
    const firstWindow = { ...DEFAULT_CAMERA_WINDOW, x: 0.42, y: 0.38, width: 0.3 }
    act(() => hook.result.current.save(crop))
    act(() => hook.result.current.setWindow(firstWindow))
    await act(() => session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, platform: 'douyin', input: 'https://live.douyin.com/123', sourceRoom: '900001', danmakuRoom: 'douyin:123' }))
    expect(hook.result.current.config).toBeNull()
    const secondCrop = { x: 0.6, y: 0.5, w: 0.2, h: 0.3 }
    const secondWindow = { ...DEFAULT_CAMERA_WINDOW, x: 0.15, y: 0.65, width: 0.18 }
    act(() => hook.result.current.save(secondCrop))
    act(() => hook.result.current.setWindow(secondWindow))
    hook.unmount()
    setCameraStoreForTests(new CameraStore(storage))
    await session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, sourceRoom: '900002', label: '新的直播标题' })
    const restored = view()
    expect(restored.result.current.room).toBe('douyin:123')
    expect(restored.result.current.config).toMatchObject({ crop: secondCrop, window: secondWindow, enabled: true })
    await act(() => session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, platform: 'douyu', input: '6979222', sourceRoom: '6979222', danmakuRoom: undefined }))
    expect(restored.result.current.config).toMatchObject({ crop, window: firstWindow, enabled: true })
  })

  it('binds Bilibili and Twitch to their own video input while independent chat changes', async () => {
    const { view } = await setup()
    await session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, platform: 'bilibili', input: 'https://live.bilibili.com/100', sourceRoom: undefined, danmakuRoom: undefined })
    const hook = view()
    act(() => hook.result.current.save(crop))
    act(() => { session.connectDanmaku('222'); session.flush() })
    expect(hook.result.current.room).toBe('bilibili:100')
    expect(hook.result.current.config?.crop).toEqual(crop)
    await act(() => session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, platform: 'twitch', input: 'https://www.twitch.tv/ESLCS' }))
    expect(hook.result.current.room).toBe('twitch:eslcs')
    expect(hook.result.current.config).toBeNull()
  })

  it('shares alias and canonical source settings and ignores independent chat changes', async () => {
    const { store, view } = await setup()
    const hook = view()
    expect(hook.result.current.room).toBe('douyu:6979222')
    act(() => hook.result.current.save(crop))
    expect(store.get('douyu:6979222')?.crop).toEqual(crop)
    act(() => { session.connectDanmaku('1234'); session.flush() })
    expect(session.snapshot.danmaku.room).toBe('1234')
    expect(hook.result.current.room).toBe('douyu:6979222')
    await act(() => session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, input: '6979222' }))
    expect(hook.result.current.config?.crop).toEqual(crop)
  })
  it('copies confirmed legacy alias settings without deleting or overriding canonical records', async () => {
    const { store, view } = await setup('https://douyu.com/6657')
    store.set('douyu:6657', config)
    const hook = view()
    expect(hook.result.current.config?.crop).toEqual(crop)
    expect(store.get('douyu:6657')).toEqual(store.get('douyu:6979222'))
    store.set('douyu:6979222', { ...config, enabled: false })
    hook.unmount()
    expect(view().result.current.config?.enabled).toBe(false)
    expect(store.get('douyu:6657')?.enabled).toBe(true)
  })
  it('does not guess mappings when the video identity is unconfirmed', async () => {
    expect(cameraLegacyKeys({ platform: 'douyu', input: '6657' })).toEqual([])
    const { store, view } = await setup('6657')
    await session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, sourceRoom: undefined })
    store.set('douyu:6979222', config)
    expect(view().result.current.config).toBeNull()
    expect(store.get('douyu:6657')).toBeNull()
  })
  it('keeps explicit removal effective after alias compatibility copying', async () => {
    const { store, view } = await setup()
    store.set('douyu:6657', config)
    const hook = view()
    expect(hook.result.current.config).not.toBeNull()
    act(() => hook.result.current.remove())
    expect(hook.result.current.config).toBeNull()
    hook.unmount()
    expect(view().result.current.config).toBeNull()
  })
  it('preserves an existing canonical configuration loaded using the real ID', async () => {
    const { store, view } = await setup('6979222')
    store.set('douyu:6979222', config)
    expect(view().result.current.config?.crop).toEqual(crop)
  })
})


it('restores the legacy room fallback for a local source without confirmed sourceRoom', async () => {
  const { store, view } = await setup()
  await session.loadSource('commentary', { ...session.engine.getState().commentary.descriptor!, platform: 'direct', input: '/test-sources/commentary.mp4', sourceRoom: undefined })
  store.set('direct:6979222', config)
  session.connectDanmaku('6979222')
  session.flush()
  const hook = view()
  expect(hook.result.current.room).toBe('direct:6979222')
  expect(hook.result.current.config?.crop).toEqual(crop)
})

it('uses an ephemeral in-memory camera key for RTMP commentary without writing to storage, survives failed source changes and patches, isolates reloads, and cleans up on unmount', async () => {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
  await setup()
  const store = new CameraStore(storage)
  setCameraStoreForTests(store)

  await session.loadSource('commentary', {
    platform: 'direct',
    input: 'rtmps://edge.example.com/live/SECRET_STREAM_KEY',
    label: 'RTMP 解说',
    kind: 'progressive',
    url: 'app://app/media/rtmp-fixture',
    loop: false,
    viaProxy: false,
  })
  const view = () => renderHook(useCamera, { wrapper: ({ children }) => <SessionProvider session={session}>{children}</SessionProvider> })
  const hook = view()

  const firstRoom = hook.result.current.room
  expect(firstRoom).toMatch(/^direct:rtmp-session:\d+:\d+$/)
  expect(firstRoom).not.toContain('SECRET_STREAM_KEY')

  act(() => hook.result.current.save(crop))
  expect(hook.result.current.config?.crop).toEqual(crop)
  expect(values.size).toBe(0)

  // Failed source change and metadata patch keep the same generation and preserve the in-memory crop.
  act(() => {
    const ticket = session.beginSourceChange('commentary')
    session.endSourceChange('commentary', ticket)
    session.engine.patchDescriptor('commentary', { videoCodec: 'hevc' })
    session.flush()
  })
  expect(hook.result.current.room).toBe(firstRoom)
  expect(hook.result.current.config?.crop).toEqual(crop)

  // Loading a new RTMP stream bumps generation and isolates camera state.
  await act(() => session.loadSource('commentary', {
    platform: 'direct',
    input: 'rtmps://edge.example.com/live/SECOND_SECRET_KEY',
    label: 'RTMP 二路',
    kind: 'progressive',
    url: 'app://app/media/rtmp-fixture-2',
    loop: false,
    viaProxy: false,
  }))
  const secondRoom = hook.result.current.room
  expect(secondRoom).toMatch(/^direct:rtmp-session:\d+:\d+$/)
  expect(secondRoom).not.toBe(firstRoom)
  expect(hook.result.current.config).toBeNull()
  act(() => hook.result.current.save(crop))
  expect(store.get(secondRoom!)).not.toBeNull()
  expect(values.size).toBe(0)

  // Unmounting cleans up ephemeral in-memory entries.
  hook.unmount()
  expect(store.get(secondRoom!)).toBeNull()
  expect(values.size).toBe(0)
})
