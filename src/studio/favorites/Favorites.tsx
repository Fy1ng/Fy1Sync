import { useEffect, useRef, useState } from 'react'
import { Sheet, Icon, Switch } from '../kit'
import { useSession, useSessionSnapshot } from '../../app/SessionContext'
import { EMPTY_DIRECT_DRAFT, hasDirectOptions, parseDirectDraft, type DirectStreamDraft } from '../../core/directStream'
import { displayMediaInput } from '../../core/mediaInput'
import { parseSourceInput } from '../../core/mediaSources'
import { isRtmpScheme } from '../../core/rtmpUrl'
import { PLATFORM_LABEL, ROLE_LABEL, useSourceLoader, type RoomPlatform } from '../sources'
import { addSavedRoom, refreshSavedRooms, removeSavedRoom, reorderSavedRoomIds, reorderSavedRooms, setSavedRoomNotify, setSavedRoomsPanelOpen, useSavedRoomsState, type SavedRoom } from '../savedRooms'
import type { PlatformId, SourceRole } from '../../core/types'
import { savedRoomTarget } from '../../core/savedRoomIdentity'
import { DirectStreamFields } from '../DirectStreamFields'
import { ReadError } from '../ReadError'
import './favorites.css'

const PLATFORMS = ['douyu', 'bilibili', 'huya', 'douyin', 'twitch', 'youtube', 'direct'] as const
type FavoritePlatform = typeof PLATFORMS[number]
type DropPosition = 'before' | 'after'
const STATUS = { live: '直播中', offline: '未开播', replay: '回放中', unknown: '状态未知' }
const time = (value: number): string => new Date(value).toLocaleString('zh-CN', { hour12: false })

function resolveDropPosition(
  element: HTMLElement,
  clientY: number,
  rooms: readonly SavedRoom[],
  sourceId: string,
  targetId: string,
  fallback?: DropPosition,
): DropPosition {
  const rect = element.getBoundingClientRect()
  if (rect.height > 0 && Number.isFinite(clientY)) return clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  if (fallback) return fallback
  const from = rooms.findIndex(room => room.id === sourceId)
  const to = rooms.findIndex(room => room.id === targetId)
  return from > to ? 'before' : 'after'
}

function RoomTimes({ room }: { room: SavedRoom }): React.ReactNode {
  if (room.platform === 'direct') {
    const headerCount = Object.keys(room.headers ?? {}).length
    return <span className="favorite-times">
      {headerCount > 0 && <span className="favorite-facts">附带 {headerCount} 项请求头</span>}
      <span className="favorite-facts">纯直播流直链</span>
    </span>
  }
  const metadata = room.metadata
  return <span className="favorite-times">
    {metadata?.lastStartedAt != null && <span className="favorite-facts">{`${metadata.startTimeSource === 'observed' ? '首次检测到直播' : '最近开播'}：${time(metadata.lastStartedAt)}`}</span>}
    <span className="favorite-facts">{metadata ? `更新于 ${time(metadata.collectedAt)}` : '直播状态待获取'}</span>
  </span>
}

export function RoomSummary({ room, showTimes = true }: { room: SavedRoom; showTimes?: boolean }): React.ReactNode {
  const isDirect = room.platform === 'direct'
  const metadata = room.metadata
  const status = metadata?.status ?? 'unknown'
  return <span className="favorite-summary">
    {metadata?.avatarUrl ? <img className="favorite-avatar" src={metadata.avatarUrl} alt="" loading="lazy" draggable={false} onLoad={event => { event.currentTarget.style.visibility = '' }} onError={event => { event.currentTarget.style.visibility = 'hidden' }} />
      : <span className="favorite-avatar favorite-placeholder" aria-hidden="true">{(metadata?.nickname || room.label).slice(0, 1)}</span>}
    <span className="favorite-copy">
      <span className="favorite-name">{metadata?.nickname || room.label} <small>{PLATFORM_LABEL[room.platform as PlatformId] ?? '其他平台'}</small></span>
      <span className="favorite-title">{isDirect ? displayMediaInput(room.input) : (metadata?.title || room.label)}</span>
      <span className="favorite-facts">
        <span className={`favorite-status ${isDirect ? '' : `is-${status}`}`.trim()}>
          {isDirect ? '直链片源' : room.refreshError && metadata ? `上次更新时${STATUS[status]}` : STATUS[status]}
        </span>
      </span>
      {showTimes && <RoomTimes room={room} />}
    </span>
  </span>
}

export function Favorites({ onClose }: { onClose: () => void }): React.ReactNode {
  const { rooms, error: loadError, loading, retry } = useSavedRoomsState()
  const loader = useSourceLoader()
  const session = useSession()
  const { settings } = useSessionSnapshot()
  useEffect(() => {
    setSavedRoomsPanelOpen(true)
    return () => setSavedRoomsPanelOpen(false)
  }, [])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [platform, setPlatform] = useState<FavoritePlatform>('douyu')
  const [input, setInput] = useState('')
  const [role, setRole] = useState<SourceRole>('official')
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>({ ...EMPTY_DIRECT_DRAFT })
  const [directOpen, setDirectOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState<Set<string>>(new Set())
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ id: string; position: DropPosition } | null>(null)
  const draggingIdRef = useRef<string | null>(null)
  const dragBlockedRef = useRef(false)
  const clearDrag = (): void => {
    draggingIdRef.current = null
    dragBlockedRef.current = false
    setDraggingId(null)
    setDropTarget(null)
  }
  const run = async (key: string, operation: () => Promise<string | null>): Promise<void> => {
    setWorking(previous => new Set(previous).add(key))
    setError(null)
    try { const problem = await operation(); if (problem) setError(problem) }
    catch { setError('操作失败，请稍后重试') }
    finally { setWorking(previous => { const next = new Set(previous); next.delete(key); return next }) }
  }
  const watch = async (room: SavedRoom, target: SourceRole): Promise<void> => {
    const source = savedRoomTarget(room)
    const directOptions = room.platform === 'direct'
      ? { ...(room.label ? { label: room.label } : {}), ...(!isRtmpScheme(source) && room.headers ? { headers: room.headers } : {}) }
      : undefined
    const ok = await loader.loadInput(
      target,
      source,
      ['douyu', 'bilibili', 'huya', 'douyin'].includes(room.platform) ? room.platform as RoomPlatform : undefined,
      ...(hasDirectOptions(directOptions) ? [directOptions] : []),
    )
    if (ok) onClose()
    else {
      const message = room.platform === 'direct' ? '直播流载入失败，请检查流地址或请求头后重试' : '直播间载入失败，请检查开播状态或登录信息后重试'
      setError(message)
      session.notice('warn', message)
    }
  }
  const search = query.trim().toLocaleLowerCase()
  const isFiltered = filter !== 'all' || search.length > 0
  const filtered = (rooms ?? []).filter(room => (filter === 'all' || room.platform === filter)
    && [room.label, isRtmpScheme(room.input) ? displayMediaInput(room.input) : room.input, room.metadata?.nickname, room.metadata?.title, room.metadata?.roomId].some(value => value?.toLocaleLowerCase().includes(search)))
  const hasMultiple = (rooms?.length ?? 0) > 1
  const canReorder = hasMultiple && !isFiltered
  const reorderBusy = working.has('reorder') || working.has('add') || [...working].some(key => key.startsWith('remove:'))
  const reorderDisabled = !canReorder || reorderBusy

  useEffect(() => {
    if (!canReorder || (draggingIdRef.current && !rooms?.some(room => room.id === draggingIdRef.current))) {
      clearDrag()
    }
  }, [canReorder, rooms])

  const moveRoom = (id: string, delta: -1 | 1): void => {
    if (reorderDisabled || !rooms) return
    const index = rooms.findIndex(item => item.id === id)
    const targetIndex = index + delta
    if (index === -1 || targetIndex < 0 || targetIndex >= rooms.length) return
    const nextIds = rooms.map(item => item.id)
    const [moved] = nextIds.splice(index, 1)
    nextIds.splice(targetIndex, 0, moved!)
    void run('reorder', () => reorderSavedRooms(nextIds))
  }

  return <Sheet title="收藏直播间" onClose={onClose} wide>
    <div className="favorites-body">
      <form className="favorites-add" aria-label="收藏新直播间" onSubmit={event => {
        event.preventDefault()
        void run('add', async () => {
          const trimmed = input.trim()
          if (platform === 'direct') {
            if (isRtmpScheme(trimmed) && /[\x00-\x1f\x7f]/.test(input)) {
              return 'RTMP 直播流地址格式无效，请检查是否包含非法控制字符'
            }
            const parsedDirect = parseDirectDraft(directDraft, trimmed)
            if (!parsedDirect.ok) {
              setDirectOpen(true)
              return parsedDirect.message
            }
            const parsedSource = parseSourceInput(isRtmpScheme(trimmed) ? input : trimmed)
            const fallbackLabel = parsedSource.ok ? parsedSource.label : trimmed.slice(0, 100)
            const label = (parsedDirect.options?.label ?? fallbackLabel).slice(0, 100)
            const problem = await addSavedRoom({
              role,
              platform,
              input: trimmed,
              label,
              ...(!isRtmpScheme(trimmed) && parsedDirect.options?.headers ? { headers: parsedDirect.options.headers } : {}),
            })
            if (!problem) {
              setInput('')
              setDirectDraft({ ...EMPTY_DIRECT_DRAFT })
              setDirectOpen(false)
            }
            return problem
          }
          const problem = await addSavedRoom({ role, platform, input: trimmed, label: trimmed.slice(0, 100) })
          if (!problem) setInput('')
          return problem
        })
      }}>
        <label>平台<select aria-label="收藏平台" value={platform} onChange={event => { setPlatform(event.target.value as FavoritePlatform); setError(null) }}>
          {PLATFORMS.map(value => <option key={value} value={value}>{PLATFORM_LABEL[value]}</option>)}
        </select></label>
        <label className="favorites-input">{platform === 'direct' ? '直播流地址' : '直播间'}<input aria-label="收藏直播间链接或房间号" value={input} maxLength={platform === 'direct' ? 4096 : 500} onChange={event => setInput(event.target.value)}
          placeholder={platform === 'youtube' ? 'YouTube 频道或直播链接，视频 ID' : platform === 'direct' ? 'm3u8、flv、ts、rtmp/rtmps 等直播流地址' : '直播间链接或房间号'} spellCheck={false} /></label>
        <label>默认载入<select aria-label="收藏默认载入位置" value={role} onChange={event => setRole(event.target.value as SourceRole)}>
          <option value="official">画面</option><option value="commentary">解说</option>
        </select></label>
        <button type="submit" className="btn-solid" disabled={!input.trim() || working.has('add')}>{working.has('add') ? '收藏中' : '收藏房间'}</button>
        {platform === 'direct' && (
          <div className="favorites-direct">
            <DirectStreamFields
              input={input}
              draft={directDraft}
              open={directOpen}
              disabled={working.has('add')}
              onToggle={() => setDirectOpen(open => !open)}
              onChange={next => { setDirectDraft(next); setError(null) }}
            />
          </div>
        )}
      </form>
      <div className="favorites-tools">
        <select aria-label="筛选收藏平台" value={filter} onChange={event => setFilter(event.target.value)}><option value="all">全部平台</option>
          {PLATFORMS.map(value => <option key={value} value={value}>{PLATFORM_LABEL[value]}</option>)}
        </select>
        <input aria-label="搜索收藏直播间" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索主播，标题或房间号" />
        <button type="button" className="btn-quiet" disabled={!rooms?.some(item => item.platform !== 'direct') || working.size > 0} onClick={() => void run('all', () => refreshSavedRooms())}>
          <Icon name="refresh" />{working.has('all') ? '刷新中' : '全部刷新'}</button>
        <Switch label="开播时发送系统通知" detail="应用内的开播提醒卡片不受此开关影响" checked={settings.savedRoomSystemNotice}
          onChange={enabled => session.updateSettings({ savedRoomSystemNotice: enabled })} />
      </div>
      {hasMultiple && (
        <p className={`favorites-sort-hint ${isFiltered ? 'is-locked' : ''}`.trim()} role={isFiltered ? 'status' : undefined}>
          {isFiltered
            ? '当前处于筛选或搜索状态，清空后可拖动或上下移动调整收藏顺序'
            : '拖动直播间卡片或使用上移、下移按钮调整顺序，自动同步到快捷收藏列表'}
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {loadError && <ReadError error={loadError} onRetry={retry} />}
      {rooms === null ? (loading && <p role="status">正在读取收藏</p>) : !filtered.length ? (!loadError && !loading && <p className="favorites-empty">{rooms.length ? '没有匹配的收藏直播间' : '还没有收藏，未开播的房间也能添加'}</p>) :
        <ul className="favorites-list" aria-label="收藏直播间列表">{filtered.map((room, index) => {
          const roomName = room.metadata?.nickname || room.label
          const isDragging = draggingId === room.id
          const isDropBefore = dropTarget?.id === room.id && dropTarget.position === 'before'
          const isDropAfter = dropTarget?.id === room.id && dropTarget.position === 'after'
          const itemBusy = working.has(room.id) || working.has(`remove:${room.id}`) || working.has('all') || working.has('reorder')
          const cardClass = [
            'favorite-card',
            !reorderDisabled ? 'is-draggable' : '',
            isDragging ? 'is-dragging' : '',
            isDropBefore ? 'is-drop-before' : '',
            isDropAfter ? 'is-drop-after' : '',
          ].filter(Boolean).join(' ')
          return <li
            key={room.id}
            className={cardClass}
            draggable={!reorderDisabled}
            data-room-id={room.id}
            onPointerDown={event => {
              dragBlockedRef.current = (event.target as HTMLElement | null)?.closest('button, input, select, textarea, a') !== null
            }}
            onPointerUp={() => { dragBlockedRef.current = false }}
            onPointerCancel={() => { dragBlockedRef.current = false }}
            onDragStart={event => {
              if (reorderDisabled || dragBlockedRef.current) {
                event.preventDefault()
                return
              }
              draggingIdRef.current = room.id
              setDraggingId(room.id)
              setDropTarget(null)
              if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', room.id)
              }
            }}
            onDragOver={event => {
              const sourceId = draggingIdRef.current
              if (reorderDisabled || !sourceId || !rooms) return
              if (!rooms.some(item => item.id === sourceId)) {
                clearDrag()
                return
              }
              event.preventDefault()
              if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
              if (sourceId === room.id) {
                setDropTarget(previous => previous ? null : previous)
                return
              }
              const position = resolveDropPosition(event.currentTarget, event.clientY, rooms, sourceId, room.id)
              const nextIds = reorderSavedRoomIds(rooms.map(item => item.id), sourceId, room.id, position)
              if (!nextIds) {
                setDropTarget(previous => previous ? null : previous)
                return
              }
              setDropTarget(previous => previous?.id === room.id && previous.position === position ? previous : { id: room.id, position })
            }}
            onDragLeave={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDropTarget(previous => previous?.id === room.id ? null : previous)
              }
            }}
            onDrop={event => {
              const sourceId = draggingIdRef.current
              const activeDrop = dropTarget
              clearDrag()
              if (reorderDisabled || !sourceId || !rooms || !rooms.some(item => item.id === sourceId)) return
              event.preventDefault()
              const position = resolveDropPosition(
                event.currentTarget,
                event.clientY,
                rooms,
                sourceId,
                room.id,
                activeDrop?.id === room.id ? activeDrop.position : undefined,
              )
              const nextIds = reorderSavedRoomIds(rooms.map(item => item.id), sourceId, room.id, position)
              if (nextIds) void run('reorder', () => reorderSavedRooms(nextIds))
            }}
            onDragEnd={clearDrag}
          >
            <div className="favorite-lead">
              {hasMultiple && (
                <span
                  className={`favorite-handle${reorderDisabled ? ' is-disabled' : ''}`}
                  aria-hidden="true"
                  title={isFiltered ? '清空筛选和搜索后可拖动排序' : '拖动调整顺序'}
                >
                  <Icon name="grip" />
                </span>
              )}
              <RoomSummary room={room} showTimes={false} />
            </div>
            <RoomTimes room={room} />
            {room.refreshError && <p className="favorite-warning" role="status">{room.refreshError}</p>}
            <div className="favorite-actions"><span className="favorite-role" aria-label={`默认载入${ROLE_LABEL[room.role]}`}>{ROLE_LABEL[room.role]}</span>
              {room.platform !== 'direct' && <Switch label="开播提醒" ariaLabel={`开播提醒 ${roomName}`} checked={room.notify === true}
                disabled={itemBusy} onChange={notify => void run(room.id, () => setSavedRoomNotify(room.id, notify))} />}
              <div className="favorite-buttons">
                {hasMultiple && (
                  <>
                    <button
                      type="button"
                      className="btn-quiet small favorite-move"
                      aria-label={`上移 ${roomName}`}
                      title={isFiltered ? '清空筛选和搜索后可调整顺序' : '上移'}
                      disabled={reorderDisabled || index === 0}
                      onClick={() => moveRoom(room.id, -1)}
                    >
                      <Icon name="arrowUp" />上移
                    </button>
                    <button
                      type="button"
                      className="btn-quiet small favorite-move"
                      aria-label={`下移 ${roomName}`}
                      title={isFiltered ? '清空筛选和搜索后可调整顺序' : '下移'}
                      disabled={reorderDisabled || index === filtered.length - 1}
                      onClick={() => moveRoom(room.id, 1)}
                    >
                      <Icon name="arrowDown" />下移
                    </button>
                  </>
                )}
                {room.platform !== 'direct' && (
                  <button type="button" className="btn-quiet small" disabled={itemBusy} onClick={() => void run(room.id, () => refreshSavedRooms(room.id))}>{working.has(room.id) ? '处理中' : '刷新'}</button>
                )}
                <button type="button" className="btn-quiet small is-danger" disabled={itemBusy} onClick={() => void run(`remove:${room.id}`, () => removeSavedRoom(room.id))}>取消收藏</button>
                <button type="button" className="btn-glass small" disabled={loader.state.official.busy} onClick={() => void watch(room, 'official')}>载入画面</button>
                <button type="button" className="btn-glass small" disabled={loader.state.commentary.busy} onClick={() => void watch(room, 'commentary')}>载入解说</button>
              </div>
            </div>
          </li>
        })}</ul>}
    </div>
  </Sheet>
}
