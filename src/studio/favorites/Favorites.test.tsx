import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Favorites } from './Favorites'
import { reorderSavedRoomIds, reorderSavedRooms, resetSavedRooms, savedFor, useSavedRooms } from '../savedRooms'
import type { FeatureEvent, SavedRoom } from '../../../electron/featureContracts'

const { loadInput, notice, updateSettings, settings } = vi.hoisted(() => ({ loadInput: vi.fn(async () => true), notice: vi.fn(), updateSettings: vi.fn(),
  settings: { savedRoomSystemNotice: true } }))
vi.mock('../sources', async original => ({ ...(await original<object>()), useSourceLoader: () => ({ loadInput, state: { official: { busy: false }, commentary: { busy: false } } }) }))
vi.mock('../../app/SessionContext', () => ({ useSession: () => ({ notice, updateSettings }), useSessionSnapshot: () => ({ settings }) }))
const NOW = Date.parse('2026-11-15T00:00:00Z')
const initial: SavedRoom = { id: 'one', role: 'official', input: '100', platform: 'douyu', label: '原始收藏', savedAt: NOW - 1000,
  metadata: { roomId: '100', url: 'https://www.douyu.com/100', nickname: '测试主播', title: '缓存标题', avatarUrl: null, coverUrl: null,
    status: 'live', lastStartedAt: NOW - 60_000, startTimeSource: 'platform', collectedAt: NOW } }
let rooms: SavedRoom[]
let listeners: Set<(event: FeatureEvent) => void>
const invoke = vi.fn(async (method: string, args: unknown) => {
  if (method === 'listSavedRooms' || method === 'refreshSavedRooms') return { ok: true, value: structuredClone(rooms) }
  if (method === 'saveRoom') {
    const room = { ...args as SavedRoom, id: 'two', savedAt: NOW }
    rooms.push(room)
    return { ok: true, value: room }
  }
  if (method === 'removeSavedRoom') {
    rooms = rooms.filter(room => room.id !== (args as { id: string }).id)
    return { ok: true, value: { removed: true } }
  }
  if (method === 'setSavedRoomNotify') {
    const input = args as { id: string; notify: boolean }
    const room = rooms.find(room => room.id === input.id)!
    if (input.notify) room.notify = true
    else delete room.notify
    return { ok: true, value: structuredClone(room) }
  }
  if (method === 'reorderSavedRooms') {
    const { ids } = args as { ids: string[] }
    const byId = new Map(rooms.map(room => [room.id, room]))
    rooms = ids.map(id => byId.get(id)!).filter(Boolean)
    return { ok: true, value: structuredClone(rooms) }
  }
  return { ok: false, message: '测试不支持此接口' }
})
beforeEach(() => {
  resetSavedRooms(); rooms = [structuredClone(initial)]; listeners = new Set(); invoke.mockClear(); loadInput.mockClear()
  vi.stubGlobal('streamSyncer', { invoke, subscribeFeatures: (listener: (event: FeatureEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) } })
})
afterEach(() => { cleanup(); resetSavedRooms(); vi.unstubAllGlobals() })
const publish = () => act(() => { for (const listener of listeners) listener({ topic: 'saved-rooms', data: { rooms: structuredClone(rooms) } }) })

describe('favorite rooms panel', () => {
  it.each([undefined, false, true])('shows the saved notification state %s and toggles it', async notify => {
    rooms[0]!.notify = notify
    render(<Favorites onClose={() => {}} />)
    const toggle = await screen.findByRole('switch', { name: '开播提醒 测试主播' })
    if (notify === true) expect(toggle).toBeChecked()
    else expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('setSavedRoomNotify', { id: 'one', notify: notify !== true }))
    await waitFor(() => {
      if (notify === true) expect(toggle).not.toBeChecked()
      else expect(toggle).toBeChecked()
      expect(toggle).not.toBeDisabled()
    })
  })

  it('uses the saved label for the notification switch when there is no streamer name', async () => {
    rooms[0]!.metadata!.nickname = ''
    render(<Favorites onClose={() => {}} />)
    expect(await screen.findByRole('switch', { name: '开播提醒 原始收藏' })).not.toBeChecked()
  })

  it('shows a notification update error and leaves the saved switch state unchanged', async () => {
    render(<Favorites onClose={() => {}} />)
    const toggle = await screen.findByRole('switch', { name: '开播提醒 测试主播' })
    invoke.mockResolvedValueOnce({ ok: false, code: 'unavailable', message: '开播提醒保存失败' } as never)
    fireEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('开播提醒保存失败')
    expect(toggle).not.toBeChecked()
    expect(toggle).not.toBeDisabled()
  })

  it('does not show a notification switch for a direct source', async () => {
    rooms = [{ ...initial, platform: 'direct', metadata: undefined, notify: true }]
    render(<Favorites onClose={() => {}} />)
    await screen.findByRole('list', { name: '收藏直播间列表' })
    expect(screen.queryByRole('switch', { name: /^开播提醒 / })).toBeNull()
  })

  it('keeps a pushed snapshot when the notification response arrives later', async () => {
    render(<Favorites onClose={() => {}} />)
    const toggle = await screen.findByRole('switch', { name: '开播提醒 测试主播' })
    const oldResponse = { ...structuredClone(rooms[0]!), notify: true }
    let finish!: (value: { ok: true; value: SavedRoom }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    fireEvent.click(toggle)
    expect(toggle).toBeDisabled()
    rooms[0]!.notify = true
    rooms[0]!.metadata!.title = '提醒响应前的新标题'
    rooms[0]!.metadata!.collectedAt = NOW + 1000
    publish()
    await act(async () => finish({ ok: true, value: oldResponse }))
    expect(toggle).toBeChecked()
    expect(toggle).not.toBeDisabled()
    expect(screen.getByText('提醒响应前的新标题')).toBeInTheDocument()
    expect(screen.queryByText('缓存标题')).toBeNull()
  })

  it('keeps the system notification choice with the settings, on by default', async () => {
    updateSettings.mockClear()
    render(<Favorites onClose={vi.fn()} />)
    const toggle = await screen.findByRole('switch', { name: '开播时发送系统通知应用内的开播提醒卡片不受此开关影响' })
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ savedRoomSystemNotice: false })
  })

  it.each(['failure', 'rejected', 'invalid'] as const)('keeps a %s list read separate from loading and empty, then retries', async (failure) => {
    if (failure === 'rejected') invoke.mockRejectedValueOnce(new Error('read failed'))
    else invoke.mockResolvedValueOnce((failure === 'failure'
      ? { ok: false, code: 'unavailable', message: '收藏读取失败' }
      : { ok: true, value: null }) as never)
    const view = render(<Favorites onClose={() => {}} />)
    expect(screen.getByText('正在读取收藏')).toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent(failure === 'rejected' ? '无法连接 Fy1Sync' : '收藏读取失败')
    expect(screen.queryByText('正在读取收藏')).toBeNull()
    expect(screen.queryByText(/还没有收藏/)).toBeNull()
    view.unmount()
    render(<Favorites onClose={() => {}} />)
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('测试主播')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(invoke.mock.calls.filter(([method]) => method === 'listSavedRooms')).toHaveLength(2)
  })

  it('shows the empty state only after a successful empty list read', async () => {
    rooms = []
    render(<Favorites onClose={() => {}} />)
    expect(screen.queryByText(/还没有收藏/)).toBeNull()
    expect(await screen.findByText(/还没有收藏/)).toBeInTheDocument()
    expect(screen.queryByText('正在读取收藏')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('does not replace a pushed list with a failed older list read', async () => {
    let finish!: (value: { ok: false; code: string; message: string }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    render(<Favorites onClose={() => {}} />)
    publish()
    await act(async () => finish({ ok: false, code: 'unavailable', message: '旧读取失败' }))
    expect(screen.getByText('测试主播')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps receiving background updates while the panel is closed', async () => {
    const view = render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    expect(screen.getByLabelText('默认载入画面').textContent).toBe('画面')
    view.unmount()
    rooms[0]!.refreshError = '更新失败，显示上次信息'
    publish()
    render(<Favorites onClose={() => {}} />)
    await screen.findByText('更新失败，显示上次信息')
    expect(screen.getByText('缓存标题')).toBeTruthy()
  })

  it('shows cached data after failed collection and updates when a new successful snapshot arrives', async () => {
    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    expect(screen.getByText('缓存标题')).toBeTruthy()
    rooms[0]!.refreshError = '更新失败，显示上次信息'
    publish()
    expect(screen.getByText('缓存标题')).toBeTruthy()
    expect(screen.getByText('上次更新时直播中')).toBeTruthy()
    rooms[0]!.metadata!.title = '最新标题'; rooms[0]!.metadata!.status = 'offline'; rooms[0]!.refreshError = null
    publish()
    expect(screen.getByText('最新标题')).toBeTruthy()
    expect(screen.getByText('未开播')).toBeTruthy()
    expect(screen.queryByText('缓存标题')).toBeNull()
  })

  it('filters by platform and searches streamer, title and room id', async () => {
    rooms.push({ ...initial, id: 'two', platform: 'bilibili', label: '哔哩收藏', metadata: { ...initial.metadata!, nickname: '另一主播', title: '赛事直播', roomId: '200' } })
    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    fireEvent.change(screen.getByLabelText('搜索收藏直播间'), { target: { value: '赛事' } })
    expect(screen.queryByText('测试主播')).toBeNull()
    expect(screen.getByText('另一主播')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('筛选收藏平台'), { target: { value: 'douyu' } })
    expect(screen.getByText('没有匹配的收藏直播间')).toBeTruthy()
  })

  it('saves an offline room without loading playback and can load either target explicitly', async () => {
    const onClose = vi.fn()
    render(<Favorites onClose={onClose} />)
    await screen.findByText('测试主播')
    fireEvent.change(screen.getByLabelText('收藏平台'), { target: { value: 'douyin' } })
    fireEvent.change(screen.getByLabelText('收藏直播间链接或房间号'), { target: { value: '12345' } })
    fireEvent.click(screen.getByRole('button', { name: '收藏房间' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('saveRoom', { platform: 'douyin', input: '12345', role: 'official', label: '12345' }))
    expect(loadInput).not.toHaveBeenCalled()
    const first = within(screen.getByRole('list', { name: '收藏直播间列表' })).getAllByRole('listitem')[1]!
    fireEvent.click(within(first).getByRole('button', { name: '载入解说' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith('commentary', 'https://www.douyu.com/100', 'douyu'))
    expect(onClose).toHaveBeenCalled()
  })

  it('does not overwrite a pushed snapshot with an older initial list response', async () => {
    let finish!: (value: { ok: boolean; value: SavedRoom[] }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    function Reader(): React.ReactNode { const current = useSavedRooms(); return <span>{current?.[0]?.metadata?.title ?? '读取中'}</span> }
    render(<Reader />)
    rooms[0]!.metadata!.title = '事件带来的新标题'
    publish()
    await act(async () => finish({ ok: true, value: [initial] }))
    expect(screen.getByText('事件带来的新标题')).toBeTruthy()
  })

  it('loads the specific YouTube stage stream instead of a legacy channel metadata URL and matches savedFor per stage', async () => {
    const channelId = 'UC1234567890123456789012'
    const channelUrl = `https://www.youtube.com/channel/${channelId}/live`
    const stageA: SavedRoom = {
      id: 'stage-a', role: 'official', platform: 'youtube', input: 'https://www.youtube.com/watch?v=StageA12345', label: 'A 舞台', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: channelId, url: channelUrl, nickname: 'PGL', title: 'PGL Stream A' },
    }
    const stageB: SavedRoom = {
      id: 'stage-b', role: 'official', platform: 'youtube', input: 'https://youtu.be/StageB67890', label: 'B 舞台', savedAt: NOW - 1000,
      metadata: { ...initial.metadata!, roomId: channelId, url: 'https://www.youtube.com/watch?v=StageB67890', nickname: 'PGL', title: 'PGL Stream B' },
    }
    rooms = [stageA, stageB]
    expect(savedFor(rooms, 'official', { kind: 'hls', url: '', input: 'https://www.youtube.com/watch?v=StageA12345', label: 'YouTube', loop: false, viaProxy: true, platform: 'youtube' })?.id).toBe('stage-a')
    expect(savedFor(rooms, 'official', { kind: 'hls', url: '', input: 'https://www.youtube.com/live/StageB67890', label: 'YouTube', loop: false, viaProxy: true, platform: 'youtube' })?.id).toBe('stage-b')
    expect(savedFor(rooms, 'official', { kind: 'hls', url: '', input: channelUrl, label: 'YouTube', loop: false, viaProxy: true, platform: 'youtube' })).toBeNull()

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('PGL Stream A')
    const cards = within(screen.getByRole('list', { name: '收藏直播间列表' })).getAllByRole('listitem')
    fireEvent.click(within(cards[0]!).getByRole('button', { name: '载入画面' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=StageA12345', undefined))
    fireEvent.click(within(cards[1]!).getByRole('button', { name: '载入画面' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith('official', 'https://www.youtube.com/watch?v=StageB67890', undefined))
  })

  it('live-reorders cards during pointer drag without up/down buttons, persists once on release, and reverses unequal-height swaps cleanly', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    const third: SavedRoom = { ...initial, id: 'three', input: '300', platform: 'huya', label: '三号', savedAt: NOW - 3000,
      metadata: { ...initial.metadata!, roomId: '300', nickname: '三号主播', title: '标题三' } }
    rooms = [structuredClone(initial), second, third]

    const heights: Record<string, number> = { one: 200, two: 40, three: 100 }
    const gap = 12
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'LI' && this.dataset.roomId) {
        const list = this.parentElement
        let top = 0
        if (list) {
          for (const child of list.children) {
            if (child === this) break
            const id = (child as HTMLElement).dataset.roomId ?? ''
            top += (heights[id] ?? 100) + gap
          }
        }
        const height = heights[this.dataset.roomId] ?? 100
        return { top, bottom: top + height, left: 0, right: 320, width: 320, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })

    try {
      render(<Favorites onClose={() => {}} />)
      await screen.findByText('测试主播')
      const list = screen.getByRole('list', { name: '收藏直播间列表' })
      const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))
      expect(orderedIds()).toEqual(['one', 'two', 'three'])

      // Up/down move buttons are removed.
      expect(screen.queryByRole('button', { name: /^上移 / })).toBeNull()
      expect(screen.queryByRole('button', { name: /^下移 / })).toBeNull()

      // Drag tall card 'one' (200px) from near its bottom (y=180) past short card 'two' (40px, mid=232):
      // live DOM order updates DURING pointermove before pointerup and before any IPC call!
      const items = within(list).getAllByRole('listitem')
      fireEvent.pointerDown(items[0]!, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 180 })
      // Unrelated secondary pointerId is ignored.
      fireEvent.pointerMove(window, { pointerId: 2, pointerType: 'mouse', clientX: 100, clientY: 420 })
      expect(orderedIds()).toEqual(['one', 'two', 'three'])

      // Move +40px down -> dragTop=40, dragBottom=240 > two.mid(232) -> live swap to ['two', 'one', 'three'].
      fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 220 })
      expect(orderedIds()).toEqual(['two', 'one', 'three'])
      expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)

      // Drag back to the exact starting pixel (y=180 -> dragTop=0 < two.mid(20)) -> reverses cleanly back to ['one', 'two', 'three'] with ZERO IPC on release!
      fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 180 })
      expect(orderedIds()).toEqual(['one', 'two', 'three'])
      fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 180 })
      expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)

      // Same-frame pointermove + pointerup at the same coordinates BEFORE React commits DOM must NOT reverse the swap!
      const freshItems = within(list).getAllByRole('listitem')
      const makePointer = (type: string, pointerId: number, clientY: number) => {
        const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY })
        Object.defineProperty(ev, 'pointerId', { value: pointerId })
        Object.defineProperty(ev, 'pointerType', { value: 'mouse' })
        return ev
      }
      act(() => {
        freshItems[0]!.dispatchEvent(makePointer('pointerdown', 3, 180))
        window.dispatchEvent(makePointer('pointermove', 3, 220))
        window.dispatchEvent(makePointer('pointerup', 3, 220))
      })
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['two', 'one', 'three'] }))
      expect(orderedIds()).toEqual(['two', 'one', 'three'])

      // Drag 'one' (now middle) past 'three' and release -> persists ONCE with ['two', 'three', 'one'].
      const midItems = within(list).getAllByRole('listitem')
      fireEvent.pointerDown(midItems[1]!, { pointerId: 4, pointerType: 'mouse', button: 0, clientX: 100, clientY: 232 })
      fireEvent.pointerMove(window, { pointerId: 4, pointerType: 'mouse', clientX: 100, clientY: 320 })
      expect(orderedIds()).toEqual(['two', 'three', 'one'])

      // Dragging far past the bottom or top of the list must clamp translateY strictly inside list bounds.
      fireEvent.pointerMove(window, { pointerId: 4, pointerType: 'mouse', clientX: 100, clientY: 1200 })
      const draggedAtBottom = within(list).getAllByRole('listitem').find(item => item.getAttribute('data-room-id') === 'one')!
      expect(draggedAtBottom.style.transform).toBe('translateY(0px)')

      fireEvent.pointerMove(window, { pointerId: 4, pointerType: 'mouse', clientX: 100, clientY: -500 })
      expect(orderedIds()).toEqual(['one', 'two', 'three'])
      const draggedAtTop = within(list).getAllByRole('listitem').find(item => item.getAttribute('data-room-id') === 'one')!
      expect(draggedAtTop.style.transform).toBe('translateY(0px)')

      // Move back past bottom and release to commit ['two', 'three', 'one'].
      fireEvent.pointerMove(window, { pointerId: 4, pointerType: 'mouse', clientX: 100, clientY: 420 })
      expect(orderedIds()).toEqual(['two', 'three', 'one'])
      fireEvent.pointerUp(window, { pointerId: 4, pointerType: 'mouse', clientX: 100, clientY: 420 })
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['two', 'three', 'one'] }))
      expect(orderedIds()).toEqual(['two', 'three', 'one'])
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('supports keyboard reordering on the drag handle and locks reordering while filtering or searching', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    rooms = [structuredClone(initial), second]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))

    const secondHandle = screen.getByRole('button', { name: '调整 二号主播 顺序，按上下方向键移动' })
    secondHandle.focus()
    fireEvent.keyDown(secondHandle, { key: 'ArrowUp' })
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['two', 'one'] }))
    expect(orderedIds()).toEqual(['two', 'one'])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: '调整 二号主播 顺序，按上下方向键移动' })))

    // Filtering locks drag and keyboard reorder and explains why.
    fireEvent.change(screen.getByLabelText('筛选收藏平台'), { target: { value: 'bilibili' } })
    expect(screen.getByRole('status')).toHaveTextContent('当前处于筛选或搜索状态，清空后可拖动卡片实时调整收藏顺序')
    expect(screen.getByRole('button', { name: '调整 二号主播 顺序，按上下方向键移动' })).toHaveAttribute('aria-disabled', 'true')

    // Clearing filter restores reorder.
    fireEvent.change(screen.getByLabelText('筛选收藏平台'), { target: { value: 'all' } })
    expect(screen.getByRole('button', { name: '调整 二号主播 顺序，按上下方向键移动' })).not.toHaveAttribute('aria-disabled')

    // Searching also locks reordering.
    fireEvent.change(screen.getByLabelText('搜索收藏直播间'), { target: { value: '主播' } })
    expect(screen.getByRole('status')).toHaveTextContent('当前处于筛选或搜索状态，清空后可拖动卡片实时调整收藏顺序')
    const callsBefore = invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms').length
    const lockedHandle = screen.getByRole('button', { name: '调整 二号主播 顺序，按上下方向键移动' })
    fireEvent.keyDown(lockedHandle, { key: 'ArrowDown' })
    expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(callsBefore)
  })

  it('rolls back optimistic order and shows an alert when reorder persistence fails', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    rooms = [structuredClone(initial), second]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))

    let rejectReorder!: (value: { ok: false; code: string; message: string }) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { rejectReorder = resolve }))

    const firstHandle = screen.getByRole('button', { name: '调整 测试主播 顺序，按上下方向键移动' })
    fireEvent.keyDown(firstHandle, { key: 'ArrowDown' })
    expect(orderedIds()).toEqual(['two', 'one'])

    // A background metadata update arriving while reorder is in flight keeps the optimistic order
    // and preserves its fresh metadata even if the reorder later rolls back.
    rooms[0]!.metadata!.title = '并发更新后的标题'
    publish()
    expect(orderedIds()).toEqual(['two', 'one'])
    expect(screen.getByText('并发更新后的标题')).toBeInTheDocument()

    await act(async () => rejectReorder({ ok: false, code: 'storage-failed', message: '本地设置读取或保存失败，请检查配置后重试' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('本地设置读取或保存失败，请检查配置后重试')
    expect(orderedIds()).toEqual(['one', 'two'])
    expect(screen.getByText('并发更新后的标题')).toBeInTheDocument()
  })

  it('computes pure drag reorder permutations accurately', () => {
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'a', 'b', 'before')).toBeNull()
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'a', 'b', 'after')).toEqual(['b', 'a', 'c'])
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'a', 'c', 'before')).toEqual(['b', 'a', 'c'])
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a'])
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b'])
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'c', 'b', 'after')).toBeNull()
    expect(reorderSavedRoomIds(['a', 'b', 'c'], 'missing', 'a', 'before')).toBeNull()
  })

  it('rolls back consecutive failed reorders to the last confirmed order and ignores stale reorder success after room removal', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    const third: SavedRoom = { ...initial, id: 'three', input: '300', platform: 'huya', label: '三号', savedAt: NOW - 3000,
      metadata: { ...initial.metadata!, roomId: '300', nickname: '三号主播', title: '标题三' } }
    rooms = [structuredClone(initial), second, third]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))

    let failFirst!: (value: { ok: false; code: string; message: string }) => void
    let failSecond!: (value: { ok: false; code: string; message: string }) => void
    invoke
      .mockImplementationOnce(() => new Promise(resolve => { failFirst = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { failSecond = resolve }))

    let p1!: Promise<string | null>, p2!: Promise<string | null>
    await act(async () => {
      p1 = reorderSavedRooms(['two', 'one', 'three'])
      p2 = reorderSavedRooms(['two', 'three', 'one'])
    })
    expect(orderedIds()).toEqual(['two', 'three', 'one'])

    await act(async () => {
      failFirst({ ok: false, code: 'storage-failed', message: '失败1' })
      failSecond({ ok: false, code: 'storage-failed', message: '失败2' })
      await Promise.all([p1, p2])
    })
    expect(orderedIds()).toEqual(['one', 'two', 'three'])

    // A late reorder response must not resurrect a room removed concurrently by a broadcast.
    let resolveLate!: (value: { ok: true; value: SavedRoom[] }) => void
    const snapshotWithThree = structuredClone(rooms)
    invoke.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve }))
    let p3!: Promise<string | null>
    await act(async () => {
      p3 = reorderSavedRooms(['two', 'one', 'three'])
    })
    rooms = rooms.filter(room => room.id !== 'three')
    publish()
    expect(orderedIds()).toEqual(['one', 'two'])
    await act(async () => {
      resolveLate({ ok: true, value: [snapshotWithThree[1]!, snapshotWithThree[0]!, snapshotWithThree[2]!] })
      await p3
    })
    expect(orderedIds()).toEqual(['one', 'two'])
  })

  it('cancels live drag on Escape without closing the dialog, ignores touch body scroll, and preserves drag across metadata refresh', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    const third: SavedRoom = { ...initial, id: 'three', input: '300', platform: 'huya', label: '三号', savedAt: NOW - 3000,
      metadata: { ...initial.metadata!, roomId: '300', nickname: '三号主播', title: '标题三' } }
    rooms = [structuredClone(initial), second, third]

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'LI' && this.dataset.roomId) {
        const list = this.parentElement
        const idx = list ? [...list.children].indexOf(this) : 0
        const top = idx * 112
        return { top, bottom: top + 100, left: 0, right: 320, width: 320, height: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })

    try {
      const onClose = vi.fn()
      render(<Favorites onClose={onClose} />)
      await screen.findByText('测试主播')
      const list = screen.getByRole('list', { name: '收藏直播间列表' })
      const dialog = screen.getByRole('dialog', { name: '收藏直播间' })
      const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))

      // Touch drag starting on card body (outside grip handle) does NOT start sorting so touch scrolling stays intact.
      const items = within(list).getAllByRole('listitem')
      fireEvent.pointerDown(items[0]!, { pointerId: 10, pointerType: 'touch', clientX: 150, clientY: 50 })
      fireEvent.pointerMove(window, { pointerId: 10, pointerType: 'touch', clientX: 150, clientY: 200 })
      expect(orderedIds()).toEqual(['one', 'two', 'three'])
      fireEvent.pointerUp(window, { pointerId: 10, pointerType: 'touch', clientX: 150, clientY: 200 })

      // Start a mouse drag, live-swap, receive background metadata refresh (must preserve drag & fresh title), then cancel with Escape.
      fireEvent.pointerDown(items[0]!, { pointerId: 11, pointerType: 'mouse', button: 0, clientX: 100, clientY: 50 })
      fireEvent.pointerMove(window, { pointerId: 11, pointerType: 'mouse', clientX: 100, clientY: 160 })
      expect(orderedIds()).toEqual(['two', 'one', 'three'])

      rooms[0]!.metadata!.title = '拖拽期间刷新的标题'
      publish()
      expect(orderedIds()).toEqual(['two', 'one', 'three'])
      expect(screen.getByText('拖拽期间刷新的标题')).toBeInTheDocument()

      // First Escape (and held repeat) cancels ONLY the drag and keeps the dialog open.
      fireEvent.keyDown(dialog, { key: 'Escape' })
      fireEvent.keyDown(dialog, { key: 'Escape', repeat: true })
      expect(orderedIds()).toEqual(['one', 'two', 'three'])
      expect(onClose).not.toHaveBeenCalled()
      expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)

      // Releasing Escape and pressing a second independent Escape closes the dialog normally.
      fireEvent.keyUp(window, { key: 'Escape' })
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)

      // Background room removal cancels an active drag cleanly.
      const currentItems = within(list).getAllByRole('listitem')
      fireEvent.pointerDown(currentItems[0]!, { pointerId: 12, pointerType: 'mouse', button: 0, clientX: 100, clientY: 50 })
      fireEvent.pointerMove(window, { pointerId: 12, pointerType: 'mouse', clientX: 100, clientY: 160 })
      expect(orderedIds()).toEqual(['two', 'one', 'three'])
      rooms = rooms.filter(room => room.id !== 'one')
      publish()
      expect(orderedIds()).toEqual(['two', 'three'])
      fireEvent.pointerUp(window, { pointerId: 12, pointerType: 'mouse', clientX: 100, clientY: 160 })
      expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('redacts RTMP stream keys in Favorites summary, saves RTMP without HTTP headers, and loads raw URL on click', async () => {
    rooms = [{
      id: 'rtmp-one',
      role: 'official',
      platform: 'direct',
      input: 'rtmps://edge.example.com:8443/live/SECRET_FAV_KEY?auth=1',
      label: 'RTMP 收藏源',
      savedAt: NOW - 500,
    }]
    render(<Favorites onClose={() => {}} />)
    await screen.findByText('RTMP 收藏源')
    expect(screen.getByText('rtmps://edge.example.com:8443/')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('SECRET_FAV_KEY')

    fireEvent.click(screen.getByRole('button', { name: '载入画面' }))
    await waitFor(() => expect(loadInput).toHaveBeenCalledWith(
      'official',
      'rtmps://edge.example.com:8443/live/SECRET_FAV_KEY?auth=1',
      undefined,
      { label: 'RTMP 收藏源' },
    ))

    // Adding a new RTMP favorite hides HTTP headers and sends no headers property.
    fireEvent.change(screen.getByLabelText('收藏平台'), { target: { value: 'direct' } })
    fireEvent.change(screen.getByLabelText('收藏直播间链接或房间号'), {
      target: { value: 'rtmp://push.example.com/live/NEW_KEY' },
    })
    fireEvent.click(screen.getByRole('button', { name: '纯流选项' }))
    expect(screen.queryByLabelText('直链 Referer')).toBeNull()
    fireEvent.change(screen.getByLabelText('直链名称'), { target: { value: '新增 RTMP' } })
    fireEvent.click(screen.getByRole('button', { name: '收藏房间' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('saveRoom', {
      platform: 'direct',
      input: 'rtmp://push.example.com/live/NEW_KEY',
      role: 'official',
      label: '新增 RTMP',
    }))
  })
})
