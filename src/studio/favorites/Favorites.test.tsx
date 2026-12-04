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

  it('reorders cards via drag-and-drop and ignores no-op or external drops', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    const third: SavedRoom = { ...initial, id: 'three', input: '300', platform: 'huya', label: '三号', savedAt: NOW - 3000,
      metadata: { ...initial.metadata!, roomId: '300', nickname: '三号主播', title: '标题三' } }
    rooms = [structuredClone(initial), second, third]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))
    expect(orderedIds()).toEqual(['one', 'two', 'three'])

    // External drop without an internal dragStart is ignored.
    fireEvent.drop(within(list).getAllByRole('listitem')[2]!)
    expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)

    // Drag first card onto third card -> moves to the end.
    const items = within(list).getAllByRole('listitem')
    fireEvent.dragStart(items[0]!)
    fireEvent.dragOver(items[2]!)
    fireEvent.drop(items[2]!)
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['two', 'three', 'one'] }))
    expect(orderedIds()).toEqual(['two', 'three', 'one'])

    // Drag last card back to the top using top-half bounding rect ('before').
    const dragEvent = (type: string, clientY: number) => new MouseEvent(type, { bubbles: true, cancelable: true, clientY })
    const afterDown = within(list).getAllByRole('listitem')
    vi.spyOn(afterDown[0]!, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 200, left: 0, right: 300, width: 300, height: 100, x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(afterDown[2]!)
    fireEvent(afterDown[0]!, dragEvent('dragover', 110))
    expect(afterDown[0]).toHaveClass('is-drop-before')
    fireEvent(afterDown[0]!, dragEvent('drop', 110))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['one', 'two', 'three'] }))
    expect(orderedIds()).toEqual(['one', 'two', 'three'])

    // Dropping card 0 before card 1 is a no-op and must not call IPC.
    const afterUp = within(list).getAllByRole('listitem')
    vi.spyOn(afterUp[1]!, 'getBoundingClientRect').mockReturnValue({
      top: 200, bottom: 300, left: 0, right: 300, width: 300, height: 100, x: 0, y: 200, toJSON: () => ({}),
    })
    const callsBefore = invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms').length
    fireEvent.dragStart(afterUp[0]!)
    fireEvent(afterUp[1]!, dragEvent('dragover', 210))
    expect(afterUp[1]).not.toHaveClass('is-drop-before')
    fireEvent(afterUp[1]!, dragEvent('drop', 210))
    expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(callsBefore)
  })

  it('provides accessible move up/down buttons and disables reordering while filtering or searching', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    rooms = [structuredClone(initial), second]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const orderedIds = () => within(list).getAllByRole('listitem').map(item => item.getAttribute('data-room-id'))

    expect(screen.getByRole('button', { name: '上移 测试主播' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下移 测试主播' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '上移 二号主播' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '下移 二号主播' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '上移 二号主播' }))
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('reorderSavedRooms', { ids: ['two', 'one'] }))
    expect(orderedIds()).toEqual(['two', 'one'])

    // Filtering locks drag and move buttons and explains why.
    fireEvent.change(screen.getByLabelText('筛选收藏平台'), { target: { value: 'bilibili' } })
    expect(screen.getByRole('status')).toHaveTextContent('当前处于筛选或搜索状态，清空后可拖动或上下移动调整收藏顺序')
    expect(within(list).getAllByRole('listitem')[0]).toHaveAttribute('draggable', 'false')
    expect(screen.getByRole('button', { name: '上移 二号主播' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下移 二号主播' })).toBeDisabled()

    // Clearing filter restores drag and move buttons.
    fireEvent.change(screen.getByLabelText('筛选收藏平台'), { target: { value: 'all' } })
    expect(within(list).getAllByRole('listitem')[0]).toHaveAttribute('draggable', 'true')
    expect(screen.getByRole('button', { name: '下移 二号主播' })).toBeEnabled()

    // Searching also locks reordering.
    fireEvent.change(screen.getByLabelText('搜索收藏直播间'), { target: { value: '主播' } })
    expect(screen.getByRole('status')).toHaveTextContent('当前处于筛选或搜索状态，清空后可拖动或上下移动调整收藏顺序')
    const filteredItems = within(list).getAllByRole('listitem')
    expect(filteredItems[0]).toHaveAttribute('draggable', 'false')
    const callsBefore = invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms').length
    fireEvent.dragStart(filteredItems[0]!)
    fireEvent.drop(filteredItems[1]!)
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

    fireEvent.click(screen.getByRole('button', { name: '下移 测试主播' }))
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

  it('uses live drop coordinates over stale dragover and clears drag state if the dragged room disappears', async () => {
    const second: SavedRoom = { ...initial, id: 'two', input: '200', platform: 'bilibili', label: '二号', savedAt: NOW - 2000,
      metadata: { ...initial.metadata!, roomId: '200', nickname: '二号主播', title: '标题二' } }
    const third: SavedRoom = { ...initial, id: 'three', input: '300', platform: 'huya', label: '三号', savedAt: NOW - 3000,
      metadata: { ...initial.metadata!, roomId: '300', nickname: '三号主播', title: '标题三' } }
    rooms = [structuredClone(initial), second, third]

    render(<Favorites onClose={() => {}} />)
    await screen.findByText('测试主播')
    const list = screen.getByRole('list', { name: '收藏直播间列表' })
    const items = within(list).getAllByRole('listitem')
    vi.spyOn(items[1]!, 'getBoundingClientRect').mockReturnValue({
      top: 100, bottom: 200, left: 0, right: 300, width: 300, height: 100, x: 0, y: 100, toJSON: () => ({}),
    })
    const dragEvent = (type: string, clientY: number) => new MouseEvent(type, { bubbles: true, cancelable: true, clientY })

    // Drag item 0 over bottom half of item 1, then release on top half of item 1 -> no-op.
    fireEvent.dragStart(items[0]!)
    fireEvent(items[1]!, dragEvent('dragover', 190))
    expect(items[1]).toHaveClass('is-drop-after')
    fireEvent(items[1]!, dragEvent('drop', 110))
    expect(invoke.mock.calls.filter(([method]) => method === 'reorderSavedRooms')).toHaveLength(0)

    // Remove the currently dragged item in the background while 2 items remain -> clears stale drag state.
    fireEvent.dragStart(items[0]!)
    fireEvent(items[1]!, dragEvent('dragover', 190))
    expect(items[1]).toHaveClass('is-drop-after')
    rooms = rooms.filter(room => room.id !== 'one')
    publish()
    const remaining = within(list).getAllByRole('listitem')
    expect(remaining[0]).not.toHaveClass('is-drop-after')
    fireEvent(remaining[1]!, dragEvent('dragover', 190))
    expect(remaining[1]).not.toHaveClass('is-drop-after')
    expect(remaining[1]).not.toHaveClass('is-drop-before')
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
