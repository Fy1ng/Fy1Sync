import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useSession } from '../../app/SessionContext'
import { displayError } from '../../core/errorDetails'
import { savedRoomCanonicalKey, savedRoomKey } from '../../core/savedRoomIdentity'
import type { SourceRole } from '../../core/types'
import {
  SEARCH_PLATFORMS,
  type LiveSearchItem,
  type LiveSearchPlatform,
  type LiveSearchPlatformState,
  type LiveSearchStatus,
} from '../../../electron/featureContracts'
import { Icon, Segmented, Sheet } from '../kit'
import { addSavedRoom, removeSavedRoom, useSavedRooms, type SavedRoom } from '../savedRooms'
import { PLATFORM_LABEL, ROLE_LABEL, useSourceLoader } from '../sources'
import './liveSearch.css'

export type LiveSearchTarget = SourceRole | 'extra' | null

type PlatformFilter = 'all' | LiveSearchPlatform
type StatusFilter = 'all' | 'live' | 'not-live'

const RECENT_STORAGE_KEY = 'fy1sync:live-search-recent'
const MAX_RECENT_QUERIES = 6

const STATUS_LABEL: Record<LiveSearchStatus, string> = {
  live: '直播中',
  replay: '回放中',
  offline: '未开播',
}

const TARGET_BANNER_LABEL: Record<Exclude<LiveSearchTarget, null>, string> = {
  official: '当前目标：载入到「画面」',
  commentary: '当前目标：载入到「解说」',
  extra: '当前目标：添加到「同屏观看」',
}

function readRecentQueries(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 100)
      .slice(0, MAX_RECENT_QUERIES)
  } catch {
    return []
  }
}

function writeRecentQueries(queries: readonly string[]): void {
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(queries.slice(0, MAX_RECENT_QUERIES)))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function formatViewerCount(count: number | null, fallbackText?: string): string | null {
  if (fallbackText && fallbackText.trim()) return fallbackText.trim()
  if (count === null || !Number.isFinite(count) || count <= 0) return null
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿`
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万`
  return String(Math.round(count))
}

function statusRank(status: LiveSearchStatus): number {
  return status === 'live' ? 0 : status === 'replay' ? 1 : 2
}

function sortMergedItems(items: readonly LiveSearchItem[], query: string): LiveSearchItem[] {
  const normalized = query.trim().toLowerCase()
  const plain = normalized.replace(/^@/, '')
  const tier = (item: LiveSearchItem): number => {
    const nick = item.nickname.toLowerCase()
    const displayRoom = (item.displayRoom ?? '').toLowerCase().replace(/^@/, '')
    if (nick === normalized || item.roomId.toLowerCase() === plain || (displayRoom && displayRoom === plain)) return 0
    return 1
  }
  return [...items].sort((a, b) => {
    const statusDiff = statusRank(a.status) - statusRank(b.status)
    if (statusDiff !== 0) return statusDiff
    const tierDiff = tier(a) - tier(b)
    if (tierDiff !== 0) return tierDiff
    if (a.relevanceRank !== b.relevanceRank) return a.relevanceRank - b.relevanceRank
    const va = a.viewerCount ?? -1
    const vb = b.viewerCount ?? -1
    if (va !== vb) return vb - va
    return a.id.localeCompare(b.id)
  })
}

function findSavedMatch(rooms: readonly SavedRoom[] | null, item: LiveSearchItem): SavedRoom | null {
  if (!rooms) return null
  const key = savedRoomKey(item.platform, item.url)
  return rooms.find(room => room.platform === item.platform
    && (savedRoomKey(room.platform, room.input) === key || savedRoomCanonicalKey(room) === key)) ?? null
}

function SearchThumb({ item }: { item: LiveSearchItem }): React.ReactNode {
  const [coverFailed, setCoverFailed] = useState(false)
  const [avatarFailed, setAvatarFailed] = useState(false)
  const showCover = Boolean(item.coverUrl && !coverFailed)
  const showAvatar = Boolean(item.avatarUrl && !avatarFailed)
  const viewers = item.status === 'live' ? formatViewerCount(item.viewerCount, item.viewerText) : null

  return (
    <div className={`search-thumb${showCover ? '' : ' is-fallback'}`}>
      {showCover ? (
        <img
          className="search-cover"
          src={item.coverUrl!}
          alt=""
          loading="lazy"
          onError={() => setCoverFailed(true)}
        />
      ) : (
        <div className="search-cover-fallback" aria-hidden="true">
          {showAvatar ? (
            <img
              className="search-fallback-avatar"
              src={item.avatarUrl!}
              alt=""
              loading="lazy"
              onError={() => setAvatarFailed(true)}
            />
          ) : (
            <span className="search-fallback-initial">{item.nickname.slice(0, 1).toUpperCase()}</span>
          )}
        </div>
      )}
      <span className={`search-status-badge is-${item.status}`}>
        {item.status === 'live' && <span className="search-live-dot" aria-hidden="true" />}
        {STATUS_LABEL[item.status]}
      </span>
      <span className="search-platform-badge">{PLATFORM_LABEL[item.platform]}</span>
      {viewers && <span className="search-viewer-badge">{viewers}</span>}
    </div>
  )
}

export function LiveSearchSheet({
  onClose,
  targetRole = null,
  onOpenExtraStream,
}: {
  onClose: () => void
  /** Pre-locks card primary action when opened from 画面 / 解说 / 同屏观看. */
  targetRole?: LiveSearchTarget
  /** Provided in the player window so cards can also open into 同屏观看. */
  onOpenExtraStream?: (item: LiveSearchItem) => Promise<boolean>
}): React.ReactNode {
  const session = useSession()
  const loader = useSourceLoader()
  const savedRooms = useSavedRooms()

  const [lockedTarget, setLockedTarget] = useState<LiveSearchTarget>(targetRole)
  const [input, setInput] = useState('')
  const [searchedQuery, setSearchedQuery] = useState('')
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [recentQueries, setRecentQueries] = useState<string[]>(readRecentQueries)

  const [resultsByPlatform, setResultsByPlatform] = useState<Partial<Record<LiveSearchPlatform, LiveSearchItem[]>>>({})
  const [platformStates, setPlatformStates] = useState<Partial<Record<LiveSearchPlatform, LiveSearchPlatformState>>>({})
  const [loadingPlatforms, setLoadingPlatforms] = useState<ReadonlySet<LiveSearchPlatform>>(new Set())
  const [globalError, setGlobalError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(new Set())
  const [savingIds, setSavingIds] = useState<ReadonlySet<string>>(new Set())

  const inputRef = useRef<HTMLInputElement | null>(null)
  const searchGenRef = useRef(0)
  const platformSeqRef = useRef<Partial<Record<LiveSearchPlatform, number>>>({})
  const busyActionsRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setLockedTarget(targetRole)
  }, [targetRole])

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const recordRecent = useCallback((query: string) => {
    setRecentQueries(previous => {
      const next = [query, ...previous.filter(item => item.toLowerCase() !== query.toLowerCase())].slice(0, MAX_RECENT_QUERIES)
      writeRecentQueries(next)
      return next
    })
  }, [])

  const runSearch = useCallback(async (
    rawQuery: string,
    platforms: readonly LiveSearchPlatform[],
    options: { replace: boolean; refresh?: boolean },
  ): Promise<void> => {
    const query = rawQuery.trim()
    if (!query || platforms.length === 0) return

    if (options.replace) {
      searchGenRef.current += 1
      platformSeqRef.current = {}
    }
    const gen = searchGenRef.current
    const myPlatformSeq: Partial<Record<LiveSearchPlatform, number>> = {}
    for (const platform of platforms) {
      const nextSeq = (platformSeqRef.current[platform] ?? 0) + 1
      platformSeqRef.current[platform] = nextSeq
      myPlatformSeq[platform] = nextSeq
    }

    setGlobalError(null)
    setActionError(null)
    if (options.replace) {
      setSearchedQuery(query)
      setResultsByPlatform({})
      setPlatformStates({})
      recordRecent(query)
      setLoadingPlatforms(new Set(platforms))
    } else {
      setLoadingPlatforms(previous => {
        const next = new Set(previous)
        for (const platform of platforms) next.add(platform)
        return next
      })
    }

    const activePlatformsForThisCall = (): LiveSearchPlatform[] => (
      platforms.filter(platform => platformSeqRef.current[platform] === myPlatformSeq[platform])
    )

    try {
      const response = await apiClient.feature('searchLiveRooms', {
        query,
        platforms: [...platforms],
        ...(options.refresh ? { refresh: true } : {}),
      })
      if (!mountedRef.current || searchGenRef.current !== gen) return
      const accepted = activePlatformsForThisCall()
      if (accepted.length === 0) return
      if (!response.ok) {
        setGlobalError(displayError(response, '搜索服务暂不可用，请稍后重试').message)
        return
      }
      const acceptedSet = new Set<LiveSearchPlatform>(accepted)
      const value = response.value
      const grouped: Partial<Record<LiveSearchPlatform, LiveSearchItem[]>> = {}
      for (const platform of accepted) grouped[platform] = []
      for (const item of value.items) {
        if (acceptedSet.has(item.platform)) {
          ;(grouped[item.platform] ??= []).push(item)
        }
      }
      setResultsByPlatform(previous => ({ ...previous, ...grouped }))
      setPlatformStates(previous => {
        const next: Partial<Record<LiveSearchPlatform, LiveSearchPlatformState>> = { ...previous }
        for (const state of value.platforms) {
          if (acceptedSet.has(state.platform)) next[state.platform] = state
        }
        return next
      })
    } catch (caught) {
      if (!mountedRef.current || searchGenRef.current !== gen) return
      if (activePlatformsForThisCall().length === 0) return
      setGlobalError(displayError(caught, '搜索请求失败，请稍后重试').message)
    } finally {
      if (mountedRef.current && searchGenRef.current === gen) {
        const completed = activePlatformsForThisCall()
        if (completed.length > 0) {
          setLoadingPlatforms(previous => {
            const next = new Set(previous)
            for (const platform of completed) next.delete(platform)
            return next
          })
        }
      }
    }
  }, [recordRecent])

  const submitSearch = (overrideQuery?: string, refresh = false): void => {
    const query = (overrideQuery ?? input).trim()
    if (!query) return
    if (overrideQuery !== undefined) setInput(query)
    const platforms = platformFilter === 'all' ? SEARCH_PLATFORMS : [platformFilter]
    void runSearch(query, platforms, { replace: true, refresh })
  }

  const selectPlatformFilter = (next: PlatformFilter): void => {
    setPlatformFilter(next)
    if (!searchedQuery) return
    if (next === 'all') {
      const missing = SEARCH_PLATFORMS.filter(platform => !platformStates[platform] && !loadingPlatforms.has(platform))
      if (missing.length > 0) {
        void runSearch(searchedQuery, missing, { replace: false })
      }
    } else if (!platformStates[next] && !loadingPlatforms.has(next)) {
      void runSearch(searchedQuery, [next], { replace: false })
    }
  }

  const retryPlatforms = (platforms: readonly LiveSearchPlatform[]): void => {
    if (!searchedQuery || platforms.length === 0) return
    void runSearch(searchedQuery, platforms, { replace: false, refresh: true })
  }

  const allItems = useMemo(() => {
    const merged: LiveSearchItem[] = []
    for (const platform of SEARCH_PLATFORMS) {
      const list = resultsByPlatform[platform]
      if (list) merged.push(...list)
    }
    return searchedQuery ? sortMergedItems(merged, searchedQuery) : []
  }, [resultsByPlatform, searchedQuery])

  const platformScopedItems = useMemo(() => (
    platformFilter === 'all' ? allItems : allItems.filter(item => item.platform === platformFilter)
  ), [allItems, platformFilter])

  const visibleItems = useMemo(() => {
    if (statusFilter === 'live') return platformScopedItems.filter(item => item.status === 'live')
    if (statusFilter === 'not-live') return platformScopedItems.filter(item => item.status !== 'live')
    return platformScopedItems
  }, [platformScopedItems, statusFilter])

  const liveCount = useMemo(
    () => platformScopedItems.filter(item => item.status === 'live').length,
    [platformScopedItems],
  )
  const notLiveCount = platformScopedItems.length - liveCount

  const visibleFailures = useMemo(() => {
    const candidates = platformFilter === 'all' ? SEARCH_PLATFORMS : [platformFilter]
    return candidates
      .map(platform => platformStates[platform])
      .filter((state): state is LiveSearchPlatformState => Boolean(state && !state.ok))
  }, [platformFilter, platformStates])

  const isBusy = loadingPlatforms.size > 0

  const handleLoadRole = async (item: LiveSearchItem, role: SourceRole): Promise<void> => {
    const key = `${item.id}:${role}`
    if (busyActionsRef.current.has(key)) return
    busyActionsRef.current.add(key)
    setBusyActions(new Set(busyActionsRef.current))
    setActionError(null)
    try {
      const ok = await loader.loadInput(role, item.url)
      if (!mountedRef.current) return
      if (ok) {
        onClose()
      } else {
        const message = `载入到${ROLE_LABEL[role]}失败，请检查开播状态、代理或登录信息后重试`
        setActionError(message)
        session.notice('warn', message)
      }
    } catch {
      if (!mountedRef.current) return
      const message = `载入到${ROLE_LABEL[role]}失败，请稍后重试`
      setActionError(message)
      session.notice('warn', message)
    } finally {
      busyActionsRef.current.delete(key)
      if (mountedRef.current) setBusyActions(new Set(busyActionsRef.current))
    }
  }

  const handleOpenExtra = async (item: LiveSearchItem): Promise<void> => {
    if (!onOpenExtraStream) return
    const key = `${item.id}:extra`
    if (busyActionsRef.current.has(key)) return
    busyActionsRef.current.add(key)
    setBusyActions(new Set(busyActionsRef.current))
    setActionError(null)
    try {
      const ok = await onOpenExtraStream(item)
      if (!mountedRef.current) return
      if (ok) onClose()
    } catch {
      if (!mountedRef.current) return
      setActionError('同屏直播间打开失败，请稍后重试')
    } finally {
      busyActionsRef.current.delete(key)
      if (mountedRef.current) setBusyActions(new Set(busyActionsRef.current))
    }
  }

  const handleToggleSave = async (item: LiveSearchItem): Promise<void> => {
    if (savingIds.has(item.id)) return
    setSavingIds(previous => new Set(previous).add(item.id))
    setActionError(null)
    try {
      const existing = findSavedMatch(savedRooms, item)
      if (existing) {
        const problem = await removeSavedRoom(existing.id)
        if (mountedRef.current && problem) setActionError(problem)
      } else {
        const defaultRole: SourceRole = lockedTarget === 'official' || lockedTarget === 'commentary'
          ? lockedTarget
          : (item.platform === 'twitch' || item.platform === 'youtube' ? 'official' : 'commentary')
        const label = (item.nickname || item.displayRoom || item.roomId).slice(0, 100)
        const problem = await addSavedRoom({
          role: defaultRole,
          platform: item.platform,
          input: item.url,
          label,
        })
        if (mountedRef.current && problem) setActionError(problem)
      }
    } catch {
      if (mountedRef.current) setActionError('收藏操作失败，请稍后重试')
    } finally {
      if (mountedRef.current) {
        setSavingIds(previous => {
          const next = new Set(previous)
          next.delete(item.id)
          return next
        })
      }
    }
  }

  return (
    <Sheet title="搜索直播间" onClose={onClose} wide>
      <div className="search-sheet-body">
        {lockedTarget && (
          <div className="search-target-bar" role="status">
            <span>{TARGET_BANNER_LABEL[lockedTarget]}</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => setLockedTarget(null)}
            >
              切换为自由选择
            </button>
          </div>
        )}

        <form
          className="search-form"
          onSubmit={(event) => {
            event.preventDefault()
            submitSearch()
          }}
        >
          <div className="search-input-wrap">
            <Icon name="search" />
            <input
              ref={inputRef}
              type="search"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              maxLength={100}
              spellCheck={false}
              autoComplete="off"
              aria-label="搜索直播间关键词"
              placeholder="输入主播名、房间名或赛事关键词，按回车搜索"
            />
            {input && (
              <button
                type="button"
                className="icon-btn small search-clear"
                aria-label="清空关键词"
                onClick={() => {
                  setInput('')
                  inputRef.current?.focus()
                }}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
          <button type="submit" className="btn-solid" disabled={!input.trim() || isBusy}>
            {isBusy ? '搜索中…' : '搜索'}
          </button>
          {searchedQuery && (
            <button
              type="button"
              className="btn-glass"
              disabled={isBusy}
              title="重新从各平台拉取最新搜索结果"
              onClick={() => submitSearch(searchedQuery, true)}
            >
              <Icon name="refresh" />
              <span>刷新</span>
            </button>
          )}
        </form>

        <div className="search-filters">
          <div className="search-platforms" role="tablist" aria-label="按平台筛选">
            <button
              type="button"
              role="tab"
              aria-selected={platformFilter === 'all'}
              className={`search-pill${platformFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => selectPlatformFilter('all')}
            >
              <span>全部</span>
              {searchedQuery && <span className="search-pill-count">{allItems.length}</span>}
            </button>
            {SEARCH_PLATFORMS.map(platform => {
              const state = platformStates[platform]
              const loading = loadingPlatforms.has(platform)
              const failed = Boolean(state && !state.ok)
              return (
                <button
                  key={platform}
                  type="button"
                  role="tab"
                  aria-selected={platformFilter === platform}
                  className={`search-pill${platformFilter === platform ? ' is-active' : ''}${failed ? ' is-warn' : ''}`}
                  title={failed ? state?.error : undefined}
                  onClick={() => selectPlatformFilter(platform)}
                >
                  <span>{PLATFORM_LABEL[platform]}</span>
                  {loading ? (
                    <span className="search-pill-count">…</span>
                  ) : failed ? (
                    <span className="search-pill-warn" aria-label="搜索受限">!</span>
                  ) : state ? (
                    <span className="search-pill-count">{state.count}</span>
                  ) : null}
                </button>
              )
            })}
          </div>

          <Segmented<StatusFilter>
            label="按开播状态筛选"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: searchedQuery ? `全部 (${platformScopedItems.length})` : '全部状态' },
              { value: 'live', label: searchedQuery ? `直播中 (${liveCount})` : '仅看直播中' },
              { value: 'not-live', label: searchedQuery ? `未开播 (${notLiveCount})` : '未开播' },
            ]}
          />
        </div>

        {globalError && <p className="form-error" role="alert">{globalError}</p>}
        {actionError && <p className="form-error" role="alert">{actionError}</p>}

        {visibleFailures.length > 0 && (
          <div className="search-warnings" role="status">
            <div className="search-warnings-text">
              {visibleFailures.map(failure => (
                <span key={failure.platform}>
                  <strong>{PLATFORM_LABEL[failure.platform]}</strong>：{failure.error ?? '暂不可用'}
                </span>
              ))}
            </div>
            <button
              type="button"
              className="btn-quiet small"
              disabled={isBusy}
              onClick={() => retryPlatforms(visibleFailures.map(item => item.platform))}
            >
              重试受限平台
            </button>
          </div>
        )}

        {!searchedQuery ? (
          <div className="search-idle">
            <p className="search-idle-hint">
              支持同时搜索斗鱼、虎牙、哔哩哔哩、Twitch 与 YouTube 直播间；海外平台需在设置中开启系统代理。
            </p>
            {recentQueries.length > 0 && (
              <div className="search-recent">
                <div className="search-recent-head">
                  <span>最近搜索</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setRecentQueries([])
                      writeRecentQueries([])
                    }}
                  >
                    清空
                  </button>
                </div>
                <div className="search-recent-list">
                  {recentQueries.map(term => (
                    <button
                      key={term}
                      type="button"
                      className="btn-glass small"
                      onClick={() => submitSearch(term)}
                    >
                      {term}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : isBusy && visibleItems.length === 0 ? (
          <div className="search-empty" role="status">
            正在搜索「{searchedQuery}」…
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="search-empty" role="status">
            {platformScopedItems.length > 0 && statusFilter !== 'all'
              ? '当前开播状态筛选下没有匹配结果，可切换为「全部」查看。'
              : `未找到与「${searchedQuery}」相关的直播间。`}
          </div>
        ) : (
          <ul className="search-grid" aria-label="直播间搜索结果">
            {visibleItems.map(item => {
              const saved = findSavedMatch(savedRooms, item)
              const saving = savingIds.has(item.id)
              const officialActionBusy = busyActions.has(`${item.id}:official`)
              const commentaryActionBusy = busyActions.has(`${item.id}:commentary`)
              const officialBusy = loader.state.official.busy || officialActionBusy
              const commentaryBusy = loader.state.commentary.busy || commentaryActionBusy
              const extraBusy = busyActions.has(`${item.id}:extra`)
              const roomTag = item.displayRoom
                ? item.displayRoom.startsWith('@') ? item.displayRoom : `房号 ${item.displayRoom}`
                : item.platform === 'youtube' ? '' : `房号 ${item.roomId}`
              return (
                <li key={item.id} className={`search-card is-${item.status}`}>
                  <SearchThumb item={item} />
                  <div className="search-card-body">
                    <div className="search-card-meta">
                      <span className="search-card-nick" title={item.nickname}>{item.nickname}</span>
                      {roomTag && <span className="search-card-room">{roomTag}</span>}
                    </div>
                    <p className="search-card-title" title={item.title || STATUS_LABEL[item.status]}>
                      {item.title || (item.status === 'offline' ? '当前未开播' : '暂无直播间标题')}
                    </p>
                    {item.category && <span className="search-card-category">{item.category}</span>}
                    <div className="search-card-actions">
                      {lockedTarget === 'official' ? (
                        <button
                          type="button"
                          className="btn-solid small"
                          disabled={officialBusy}
                          onClick={() => void handleLoadRole(item, 'official')}
                        >
                          {officialActionBusy ? '载入中…' : '载入画面'}
                        </button>
                      ) : lockedTarget === 'commentary' ? (
                        <button
                          type="button"
                          className="btn-solid small"
                          disabled={commentaryBusy}
                          onClick={() => void handleLoadRole(item, 'commentary')}
                        >
                          {commentaryActionBusy ? '载入中…' : '载入解说'}
                        </button>
                      ) : lockedTarget === 'extra' && onOpenExtraStream ? (
                        <button
                          type="button"
                          className="btn-solid small"
                          disabled={extraBusy}
                          onClick={() => void handleOpenExtra(item)}
                        >
                          {extraBusy ? '打开中…' : '同屏观看'}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn-glass small"
                            disabled={officialBusy}
                            onClick={() => void handleLoadRole(item, 'official')}
                          >
                            {officialActionBusy ? '载入中…' : '载入画面'}
                          </button>
                          <button
                            type="button"
                            className="btn-glass small"
                            disabled={commentaryBusy}
                            onClick={() => void handleLoadRole(item, 'commentary')}
                          >
                            {commentaryActionBusy ? '载入中…' : '载入解说'}
                          </button>
                          {onOpenExtraStream && (
                            <button
                              type="button"
                              className="btn-quiet small"
                              disabled={extraBusy}
                              onClick={() => void handleOpenExtra(item)}
                            >
                              {extraBusy ? '打开中…' : '同屏'}
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        className={`icon-btn small search-save-btn${saved ? ' is-saved' : ''}`}
                        aria-pressed={Boolean(saved)}
                        aria-label={saved ? `取消收藏 ${item.nickname}` : `收藏 ${item.nickname}`}
                        title={saved ? '已收藏（点击取消）' : '加入收藏夹'}
                        disabled={saving || savedRooms === null}
                        onClick={() => void handleToggleSave(item)}
                      >
                        <Icon name="star" />
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Sheet>
  )
}
