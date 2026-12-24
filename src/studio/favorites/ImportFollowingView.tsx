import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { displayError } from '../../core/errorDetails'
import { subscribeLoginStateChanged } from '../../core/loginEvents'
import { savedRoomCanonicalKey, savedRoomKey } from '../../core/savedRoomIdentity'
import type { PlatformId, SourceRole } from '../../core/types'
import type { LoginPlatform } from '../../../electron/login'
import {
  FOLLOWING_PLATFORMS,
  isFollowingPlatform,
  type FollowedChannelItem,
  type FollowingAccountSummary,
  type FollowingCoverage,
  type FollowingFeedScope,
  type FollowingPlatform,
  type FollowingSourceSummary,
  type ImportSavedRoomsResult,
  type SavedRoom,
} from '../../../electron/featureContracts'
import type {
  PluginFollowedChannel,
  PluginFollowedListResult,
  PluginFollowingProviderContribution,
} from '../../../packages/plugin-sdk'
import { usePluginHost, type RegisteredFollowingProvider } from '../../plugins/pluginHost'
import type { SettingsTarget } from '../SettingsSheet'
import { Icon, Switch } from '../kit'
import { ReadError } from '../ReadError'
import { PLATFORM_LABEL } from '../sources'
import { importSavedRooms } from '../savedRooms'

const MAX_SAVED_ROOMS = 100
const SAFE_PROXY_AVATAR_RE = /^\/search-image\/[a-f0-9]{32}$/
const STATUS_LABEL: Record<FollowedChannelItem['status'], string> = {
  live: '直播中',
  replay: '回放中',
  offline: '未开播',
  unknown: '待检测',
}

interface ResolvedFollowingSource {
  key: string
  kind: 'builtin' | 'plugin'
  platform: FollowingPlatform
  label: string
  loggedIn: boolean
  busy: boolean
  feedScope: FollowingFeedScope
  supportsLiveStatus: boolean
  scopeUntrusted?: boolean
  accountLabel?: string
  accounts?: FollowingAccountSummary[]
  pluginProvider?: RegisteredFollowingProvider
  replacesBuiltin?: boolean
  loginTarget?: SettingsTarget
}

interface NormalizedFollowingList {
  sourceKey: string
  platform: FollowingPlatform
  checkedAt: number
  coverage: FollowingCoverage
  feedScope: FollowingFeedScope
  supportsLiveStatus: boolean
  channels: FollowedChannelItem[]
  notice: string | null
}

function sanitizeText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, max)
}

function sanitizeProxyAvatar(raw: unknown): string | null {
  return typeof raw === 'string' && SAFE_PROXY_AVATAR_RE.test(raw) ? raw : null
}

function normalizePluginChannel(raw: PluginFollowedChannel, expectedPlatform: FollowingPlatform): FollowedChannelItem | null {
  if (!raw || typeof raw !== 'object') return null
  const platform = isFollowingPlatform(raw.platform) ? raw.platform : expectedPlatform
  if (platform !== expectedPlatform) return null
  const id = sanitizeText(raw.id, 128)
  const input = sanitizeText(raw.input, 500)
  const roomId = sanitizeText(raw.roomId, 128) || id
  const nickname = sanitizeText(raw.nickname, 100) || roomId
  if (!id || !input || !nickname) return null
  const status = raw.status === 'live' || raw.status === 'offline' || raw.status === 'replay' || raw.status === 'unknown'
    ? raw.status
    : 'unknown'
  const title = sanitizeText(raw.title, 200)
  const area = sanitizeText(raw.area, 60)
  const url = sanitizeText(raw.url, 500) || input
  const startedAt = typeof raw.startedAt === 'number' && Number.isSafeInteger(raw.startedAt) && raw.startedAt >= 0 ? raw.startedAt : null
  const popularity = typeof raw.popularity === 'number' && Number.isSafeInteger(raw.popularity) && raw.popularity >= 0 ? raw.popularity : null
  return {
    id,
    platform,
    input,
    roomId,
    nickname,
    title,
    avatarUrl: sanitizeProxyAvatar(raw.avatarUrl),
    status,
    startedAt,
    popularity,
    ...(area ? { area } : {}),
    url,
  }
}

function normalizePluginResult(
  sourceKey: string,
  platform: FollowingPlatform,
  raw: PluginFollowedListResult,
): NormalizedFollowingList {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.channels)) {
    throw new Error('插件返回的关注列表格式无效')
  }
  const seen = new Set<string>()
  const channels: FollowedChannelItem[] = []
  for (const item of raw.channels.slice(0, 1000)) {
    const normalized = normalizePluginChannel(item, platform)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    channels.push(normalized)
  }
  const hasLiveOrOffline = channels.some(item => item.status === 'live' || item.status === 'offline' || item.status === 'replay')
  return {
    sourceKey,
    platform,
    checkedAt: typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : Date.now(),
    coverage: raw.coverage === 'partial' ? 'partial' : 'all-pages',
    feedScope: raw.feedScope === 'live-only' ? 'live-only' : 'all',
    supportsLiveStatus: hasLiveOrOffline,
    channels,
    notice: typeof raw.notice === 'string' && raw.notice.trim() ? sanitizeText(raw.notice, 240) : null,
  }
}

function toSettingsTarget(platform: FollowingPlatform, contrib?: PluginFollowingProviderContribution): SettingsTarget {
  const custom = contrib?.loginTarget
  if (custom?.account && isFollowingPlatform(custom.account)) {
    return { section: 'accounts', account: custom.account as LoginPlatform }
  }
  return { section: 'accounts', account: platform as LoginPlatform }
}

function formatImportSummary(result: ImportSavedRoomsResult): string {
  const parts: string[] = []
  if (result.addedCount > 0) parts.push(`已导入 ${result.addedCount} 个直播间`)
  else parts.push('未新增直播间')
  if (result.skippedExistingCount > 0) parts.push(`跳过已收藏 ${result.skippedExistingCount} 个`)
  if (result.skippedLimitCount > 0) parts.push(`超出 100 个收藏上限 ${result.skippedLimitCount} 个`)
  if (result.invalidCount > 0) parts.push(`跳过无效条目 ${result.invalidCount} 个`)
  return parts.join('，')
}

export function ImportFollowingView({
  rooms,
  onBack,
  onOpenSettings,
}: {
  rooms: readonly SavedRoom[]
  onBack: () => void
  onOpenSettings?: (target: SettingsTarget) => void
}): React.ReactNode {
  const pluginHost = usePluginHost()
  const [builtinSources, setBuiltinSources] = useState<FollowingSourceSummary[] | null>(null)
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [sourcesError, setSourcesError] = useState<string | null>(null)
  const [pluginLoginMap, setPluginLoginMap] = useState<Record<string, boolean>>({})

  const [selectedSourceKey, setSelectedSourceKey] = useState<string | null>(null)
  const [list, setList] = useState<NormalizedFollowingList | null>(null)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<{ code?: string; message: string } | null>(null)

  const [query, setQuery] = useState('')
  const [liveOnly, setLiveOnly] = useState(false)
  const [hideSaved, setHideSaved] = useState(false)
  const [role, setRole] = useState<SourceRole>('official')
  const [notify, setNotify] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [importing, setImporting] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'warn' | 'error'; text: string } | null>(null)
  const [loginEpochByPlatform, setLoginEpochByPlatform] = useState<Partial<Record<FollowingPlatform, number>>>({})

  const loadGenRef = useRef(0)
  const activeRequestIdRef = useRef<string | null>(null)
  const activeAbortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  const cancelInFlight = useCallback((): void => {
    activeAbortRef.current?.abort()
    activeAbortRef.current = null
    const reqId = activeRequestIdRef.current
    activeRequestIdRef.current = null
    if (reqId) {
      void apiClient.feature('cancelFollowingRead', { requestId: reqId }).catch(() => undefined)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadGenRef.current += 1
      cancelInFlight()
    }
  }, [cancelInFlight])

  const loadSources = useCallback(async (): Promise<void> => {
    setSourcesLoading(true)
    setSourcesError(null)
    try {
      const res = await apiClient.feature('listFollowingSources', undefined)
      if (!mountedRef.current) return
      if (!res.ok || !Array.isArray(res.value)) {
        setSourcesError(res.ok ? '读取关注来源失败，请重试' : displayError(res).message)
        return
      }
      setBuiltinSources(res.value)
    } catch (caught) {
      if (mountedRef.current) {
        setSourcesError(displayError(caught, '读取关注来源失败，请重试').message)
      }
    } finally {
      if (mountedRef.current) setSourcesLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSources()
  }, [loadSources])

  useEffect(() => {
    return subscribeLoginStateChanged(change => {
      const affected = change.platforms && change.platforms.length > 0
        ? change.platforms.filter(isFollowingPlatform)
        : [...FOLLOWING_PLATFORMS]
      if (affected.length > 0) {
        setLoginEpochByPlatform(prev => {
          const next = { ...prev }
          for (const platform of affected) {
            next[platform] = (next[platform] ?? 0) + 1
          }
          return next
        })
      }
      void loadSources()
    })
  }, [loadSources])

  // Inspect plugin-registered following providers for login status safely.
  useEffect(() => {
    const providers = pluginHost.followingProviders
    if (providers.length === 0) {
      setPluginLoginMap({})
      return
    }
    let cancelled = false
    void Promise.all(providers.map(async entry => {
      const key = `${entry.key}@${entry.generation}`
      if (typeof entry.contribution.isLoggedIn !== 'function') return [key, true] as const
      try {
        const loggedIn = Boolean(await entry.contribution.isLoggedIn())
        return [key, loggedIn] as const
      } catch {
        return [key, false] as const
      }
    })).then(entries => {
      if (cancelled) return
      setPluginLoginMap(Object.fromEntries(entries))
    })
    return () => { cancelled = true }
  }, [pluginHost.followingProviders])

  const { sources, takeoverConflicts } = useMemo(() => {
    const validPlugins = pluginHost.followingProviders.filter(entry => {
      const c = entry.contribution
      return isFollowingPlatform(c.platform)
        && typeof c.id === 'string' && c.id.trim().length > 0
        && typeof c.label === 'string' && c.label.trim().length > 0
        && typeof c.readFollowing === 'function'
    })

    const replacementsByPlatform = new Map<FollowingPlatform, RegisteredFollowingProvider[]>()
    for (const entry of validPlugins) {
      if (entry.contribution.replacesBuiltin !== true) continue
      const p = entry.contribution.platform as FollowingPlatform
      const existing = replacementsByPlatform.get(p) ?? []
      existing.push(entry)
      replacementsByPlatform.set(p, existing)
    }

    const conflicts: string[] = []
    const acceptedReplacement = new Map<FollowingPlatform, RegisteredFollowingProvider>()
    for (const [platform, listForPlatform] of replacementsByPlatform.entries()) {
      if (listForPlatform.length === 1) {
        acceptedReplacement.set(platform, listForPlatform[0]!)
      } else if (listForPlatform.length > 1) {
        const names = listForPlatform.map(item => sanitizeText(item.contribution.label, 40) || item.pluginId).join('、')
        conflicts.push(`${PLATFORM_LABEL[platform as PlatformId] ?? platform} 存在多个插件同时请求接管关注来源（${names}），已拒绝接管并保留内置来源`)
      }
    }

    const builtinMap = new Map((builtinSources ?? []).map(src => [src.platform, src]))
    const resolved: ResolvedFollowingSource[] = []

    for (const platform of FOLLOWING_PLATFORMS) {
      const replacement = acceptedReplacement.get(platform)
      if (replacement) {
        const loginKey = `${replacement.key}@${replacement.generation}`
        const hasLoginCheck = typeof replacement.contribution.isLoggedIn === 'function'
        const loginKnown = !hasLoginCheck || Object.prototype.hasOwnProperty.call(pluginLoginMap, loginKey)
        resolved.push({
          key: `plugin:${replacement.key}`,
          kind: 'plugin',
          platform,
          label: sanitizeText(replacement.contribution.label, 40) || PLATFORM_LABEL[platform as PlatformId] || platform,
          loggedIn: hasLoginCheck ? Boolean(pluginLoginMap[loginKey]) : true,
          busy: !loginKnown,
          feedScope: 'all',
          supportsLiveStatus: true,
          pluginProvider: replacement,
          replacesBuiltin: true,
          loginTarget: toSettingsTarget(platform, replacement.contribution),
        })
        continue
      }
      const src = builtinMap.get(platform)
      resolved.push({
        key: `builtin:${platform}`,
        kind: 'builtin',
        platform,
        label: PLATFORM_LABEL[platform as PlatformId] ?? platform,
        loggedIn: src?.loggedIn ?? false,
        busy: src?.busy ?? false,
        feedScope: src?.feedScope ?? (platform === 'douyin' ? 'live-only' : 'all'),
        supportsLiveStatus: src?.supportsLiveStatus ?? (platform !== 'youtube'),
        scopeUntrusted: src?.scopeUntrusted,
        accountLabel: src?.accountLabel,
        accounts: src?.accounts,
        loginTarget: { section: 'accounts', account: platform as LoginPlatform },
      })
    }

    // Append additive (non-replacing) plugin providers after built-in sources.
    for (const entry of validPlugins) {
      if (entry.contribution.replacesBuiltin === true) continue
      const platform = entry.contribution.platform as FollowingPlatform
      const loginKey = `${entry.key}@${entry.generation}`
      const hasLoginCheck = typeof entry.contribution.isLoggedIn === 'function'
      const loginKnown = !hasLoginCheck || Object.prototype.hasOwnProperty.call(pluginLoginMap, loginKey)
      resolved.push({
        key: `plugin:${entry.key}`,
        kind: 'plugin',
        platform,
        label: sanitizeText(entry.contribution.label, 40) || `${PLATFORM_LABEL[platform as PlatformId] ?? platform} 插件`,
        loggedIn: hasLoginCheck ? Boolean(pluginLoginMap[loginKey]) : true,
        busy: !loginKnown,
        feedScope: 'all',
        supportsLiveStatus: true,
        pluginProvider: entry,
        replacesBuiltin: false,
        loginTarget: toSettingsTarget(platform, entry.contribution),
      })
    }

    return { sources: resolved, takeoverConflicts: conflicts }
  }, [builtinSources, pluginHost.followingProviders, pluginLoginMap])

  // Choose initial source once builtinSources arrives, or recover if a plugin provider unmounts.
  useEffect(() => {
    if (sourcesLoading && builtinSources === null) return
    setSelectedSourceKey(current => {
      if (current && sources.some(src => src.key === current)) return current
      const firstLoggedIn = sources.find(src => src.loggedIn)
      return (firstLoggedIn ?? sources[0])?.key ?? null
    })
  }, [sources, sourcesLoading, builtinSources])

  const activeSource = useMemo(
    () => sources.find(src => src.key === selectedSourceKey) ?? null,
    [sources, selectedSourceKey],
  )
  const activePluginGeneration = activeSource?.pluginProvider?.generation ?? 0
  const activeLoginEpoch = activeSource ? (loginEpochByPlatform[activeSource.platform] ?? 0) : 0
  const activeDouyuAccountId = activeSource?.platform === 'douyu'
    ? activeSource.accounts?.find(acc => acc.active)?.id
    : undefined

  const fetchSourceChannels = useCallback(async (source: ResolvedFollowingSource, refresh: boolean): Promise<void> => {
    cancelInFlight()
    const gen = ++loadGenRef.current
    setListLoading(true)
    setListError(null)
    setFeedback(null)
    if (!refresh) {
      setList(null)
      setSelectedIds(new Set())
    }

    if (source.kind === 'plugin' && source.busy) {
      setListLoading(true)
      setList(null)
      return
    }
    if (!source.loggedIn) {
      setListLoading(false)
      setList(null)
      return
    }
    if (source.scopeUntrusted) {
      setListLoading(false)
      setList(null)
      setListError({
        code: 'following-scope-untrusted',
        message: '当前虎牙账号缺少 Cookie 作用域信息，请使用应用内登录，或通过浏览器数据库及包含完整作用域的 Cookie 文件重新导入',
      })
      return
    }

    if (source.kind === 'plugin' && source.pluginProvider) {
      const providerEntry = source.pluginProvider
      const controller = new AbortController()
      activeAbortRef.current = controller
      try {
        const raw = await providerEntry.contribution.readFollowing({
          refresh,
          signal: controller.signal,
        })
        if (!mountedRef.current || gen !== loadGenRef.current || controller.signal.aborted) return
        const normalized = normalizePluginResult(source.key, source.platform, raw)
        setList(normalized)
        setSelectedIds(new Set())
      } catch (caught) {
        if (!mountedRef.current || gen !== loadGenRef.current || controller.signal.aborted) return
        setListError({ message: displayError(caught, '插件读取关注列表失败，请稍后重试').message })
      } finally {
        if (mountedRef.current && gen === loadGenRef.current) {
          if (activeAbortRef.current === controller) activeAbortRef.current = null
          setListLoading(false)
        }
      }
      return
    }

    const reqId = `flw-${Date.now()}-${++requestSeqRef.current}`
    activeRequestIdRef.current = reqId
    try {
      const res = await apiClient.feature('readFollowingChannels', {
        platform: source.platform,
        ...(source.platform === 'douyu' && activeDouyuAccountId ? { accountId: activeDouyuAccountId } : {}),
        refresh,
        requestId: reqId,
      })
      if (!mountedRef.current || gen !== loadGenRef.current) return
      if (!res.ok) {
        if (res.code === 'cancelled') return
        setListError({ code: res.code, message: displayError(res).message })
        return
      }
      const value = res.value
      setList({
        sourceKey: source.key,
        platform: value.platform,
        checkedAt: value.checkedAt,
        coverage: value.coverage,
        feedScope: value.feedScope,
        supportsLiveStatus: value.supportsLiveStatus,
        channels: value.channels,
        notice: value.notice,
      })
      if (refresh) setSelectedIds(new Set())
    } catch (caught) {
      if (!mountedRef.current || gen !== loadGenRef.current) return
      setListError({ message: displayError(caught, '读取关注列表失败，请稍后重试').message })
    } finally {
      if (mountedRef.current && gen === loadGenRef.current) {
        if (activeRequestIdRef.current === reqId) activeRequestIdRef.current = null
        setListLoading(false)
      }
    }
  }, [activeDouyuAccountId, cancelInFlight])

  // Trigger channel load whenever active source, login state, plugin generation, or Douyu active account changes.
  useEffect(() => {
    if (!activeSource) return
    setQuery('')
    setLiveOnly(false)
    setSelectedIds(new Set())
    setFeedback(null)
    void fetchSourceChannels(activeSource, false)
  }, [
    activeSource?.key,
    activeSource?.loggedIn,
    activeSource?.kind === 'plugin' ? activeSource.busy : false,
    activeSource?.scopeUntrusted,
    activePluginGeneration,
    activeLoginEpoch,
    activeDouyuAccountId,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    fetchSourceChannels,
  ])

  const savedKeysByRole = useMemo(() => {
    const official = new Set<string>()
    const commentary = new Set<string>()
    for (const room of rooms) {
      const target = room.role === 'official' ? official : commentary
      target.add(`${room.platform}\0${savedRoomKey(room.platform, room.input)}`)
      target.add(`${room.platform}\0${savedRoomCanonicalKey(room)}`)
    }
    return { official, commentary }
  }, [rooms])

  const selectedRoleKeys = role === 'official' ? savedKeysByRole.official : savedKeysByRole.commentary
  const otherRoleKeys = role === 'official' ? savedKeysByRole.commentary : savedKeysByRole.official
  const otherRoleLabel = role === 'official' ? '解说' : '画面'

  const isSavedInSelectedRole = useCallback((channel: FollowedChannelItem): boolean => {
    return selectedRoleKeys.has(`${channel.platform}\0${savedRoomKey(channel.platform, channel.input)}`)
  }, [selectedRoleKeys])

  const isSavedInOtherRole = useCallback((channel: FollowedChannelItem): boolean => {
    return otherRoleKeys.has(`${channel.platform}\0${savedRoomKey(channel.platform, channel.input)}`)
  }, [otherRoleKeys])

  const remainingCapacity = Math.max(0, MAX_SAVED_ROOMS - rooms.length)

  // Drop selected channels that become already-saved (e.g. after switching role or receiving a cross-window update)
  // and trim selection if remaining capacity shrinks externally.
  useEffect(() => {
    if (!list) return
    setSelectedIds(current => {
      if (current.size === 0) return current
      const validIds = new Set<string>()
      for (const ch of list.channels) {
        if (!current.has(ch.id)) continue
        if (isSavedInSelectedRole(ch)) continue
        if (validIds.size >= remainingCapacity) break
        validIds.add(ch.id)
      }
      if (validIds.size === current.size && [...validIds].every(id => current.has(id))) {
        return current
      }
      return validIds
    })
  }, [list, isSavedInSelectedRole, remainingCapacity])

  const supportsLiveFilter = list ? list.supportsLiveStatus : (activeSource?.supportsLiveStatus ?? true)
  const effectiveLiveOnly = supportsLiveFilter && liveOnly

  const filteredChannels = useMemo(() => {
    const channels = list?.channels ?? []
    const needle = query.trim().toLocaleLowerCase()
    return channels.filter(channel => {
      if (effectiveLiveOnly && channel.status !== 'live') return false
      if (hideSaved && isSavedInSelectedRole(channel)) return false
      if (!needle) return true
      return [channel.nickname, channel.title, channel.roomId, channel.area]
        .some(value => value?.toLocaleLowerCase().includes(needle))
    })
  }, [list, query, effectiveLiveOnly, hideSaved, isSavedInSelectedRole])

  const selectableFiltered = useMemo(
    () => filteredChannels.filter(ch => !isSavedInSelectedRole(ch)),
    [filteredChannels, isSavedInSelectedRole],
  )

  const toggleSelect = (channel: FollowedChannelItem): void => {
    if (importing || isSavedInSelectedRole(channel)) return
    setFeedback(null)
    setSelectedIds(current => {
      const next = new Set(current)
      if (next.has(channel.id)) {
        next.delete(channel.id)
        return next
      }
      if (next.size >= remainingCapacity) {
        setFeedback({
          kind: 'warn',
          text: remainingCapacity === 0
            ? `收藏夹已满（最多 ${MAX_SAVED_ROOMS} 个），请先取消部分收藏`
            : `当前还可收藏 ${remainingCapacity} 个直播间，已达上限`,
        })
        return current
      }
      next.add(channel.id)
      return next
    })
  }

  const selectVisible = (): void => {
    if (importing || selectableFiltered.length === 0) return
    setFeedback(null)
    let capped = false
    setSelectedIds(current => {
      const next = new Set(current)
      for (const ch of selectableFiltered) {
        if (next.has(ch.id)) continue
        if (next.size >= remainingCapacity) {
          capped = true
          break
        }
        next.add(ch.id)
      }
      return next
    })
    if (capped) {
      setFeedback({
        kind: 'warn',
        text: remainingCapacity === 0
          ? `收藏夹已满（最多 ${MAX_SAVED_ROOMS} 个），请先取消部分收藏`
          : `已按剩余可收藏上限（${remainingCapacity} 个）自动勾选`,
      })
    }
  }

  const handleImport = async (): Promise<void> => {
    if (importing || !list || selectedIds.size === 0) return
    const items = list.channels
      .filter(ch => selectedIds.has(ch.id) && !isSavedInSelectedRole(ch))
      .map(ch => ({
        platform: ch.platform,
        input: ch.input,
        label: ch.nickname.slice(0, 100),
      }))
    if (items.length === 0) return
    setImporting(true)
    setFeedback(null)
    try {
      const res = await importSavedRooms({ role, notify, items })
      if (!mountedRef.current) return
      if (!res.ok) {
        setFeedback({ kind: 'error', text: displayError(res, '批量导入失败，请稍后重试').message })
        return
      }
      setSelectedIds(new Set())
      setFeedback({
        kind: res.value.addedCount > 0 ? 'info' : 'warn',
        text: formatImportSummary(res.value),
      })
    } catch (caught) {
      if (mountedRef.current) {
        setFeedback({ kind: 'error', text: displayError(caught, '批量导入失败，请稍后重试').message })
      }
    } finally {
      if (mountedRef.current) setImporting(false)
    }
  }

  const douyuExtraAccounts = activeSource?.platform === 'douyu' && (activeSource.accounts?.length ?? 0) > 1
  const canOpenLogin = Boolean(onOpenSettings && activeSource?.loginTarget)

  return (
    <div className="following-import">
      <div className="following-header-bar">
        <button type="button" className="btn-quiet small" disabled={importing} onClick={onBack}>
          <Icon name="back" />返回收藏
        </button>
        <div className="following-platform-tabs" role="tablist" aria-label="选择导入平台">
          {sources.map(src => {
            const active = src.key === activeSource?.key
            return (
              <button
                key={src.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={`following-platform-tab${active ? ' is-active' : ''}${src.loggedIn ? ' is-logged-in' : ''}`}
                disabled={importing}
                onClick={() => setSelectedSourceKey(src.key)}
              >
                <span className={`following-login-dot${src.loggedIn ? ' is-on' : ''}`} aria-hidden="true" />
                <span>{src.label}</span>
                {src.kind === 'plugin' && !src.replacesBuiltin && <span className="following-plugin-tag">插件</span>}
              </button>
            )
          })}
        </div>
      </div>

      {takeoverConflicts.map((msg, idx) => (
        <p key={idx} className="following-banner is-warn" role="status">{msg}</p>
      ))}
      {sourcesError && <ReadError error={sourcesError} onRetry={() => void loadSources()} />}

      {activeSource && (
        <div className="following-meta-bar">
          <div className="following-account-meta">
            {activeSource.loggedIn ? (
              <>
                <span className="following-account-label">
                  {activeSource.accountLabel ? `当前账号：${activeSource.accountLabel}` : `${activeSource.label}已登录`}
                </span>
                {douyuExtraAccounts && canOpenLogin && (
                  <button
                    type="button"
                    className="btn-quiet small"
                    disabled={importing}
                    onClick={() => onOpenSettings?.(activeSource.loginTarget!)}
                  >
                    切换账号
                  </button>
                )}
              </>
            ) : (
              <span className="following-account-label is-muted">当前未登录 {activeSource.label}</span>
            )}
          </div>
          {activeSource.loggedIn && !activeSource.scopeUntrusted && (
            <button
              type="button"
              className="btn-quiet small"
              disabled={listLoading || importing}
              onClick={() => void fetchSourceChannels(activeSource, true)}
            >
              <Icon name="refresh" />{listLoading ? '读取中' : '刷新列表'}
            </button>
          )}
        </div>
      )}

      {list?.notice && (
        <p className={`following-banner${list.coverage === 'partial' ? ' is-warn' : ''}`} role="status">
          {list.notice}
        </p>
      )}

      {feedback && (
        <p
          className={feedback.kind === 'error' ? 'form-error' : `following-banner${feedback.kind === 'warn' ? ' is-warn' : ' is-success'}`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          {feedback.kind !== 'error' && feedback.kind !== 'warn' && <Icon name="check" />}
          <span>{feedback.text}</span>
        </p>
      )}

      {sourcesLoading && builtinSources === null ? (
        <div className="following-state" role="status">正在读取平台账号状态…</div>
      ) : !activeSource ? (
        <div className="following-state">暂无可用的关注来源</div>
      ) : activeSource.kind === 'plugin' && activeSource.busy ? (
        <div className="following-state" role="status">正在读取 {activeSource.label} 状态…</div>
      ) : !activeSource.loggedIn || listError?.code === 'following-login-required' ? (
        <div className="following-state following-login-prompt">
          <p className="following-state-title">尚未登录 {activeSource.label}</p>
          <p className="following-state-detail">登录后即可读取该平台的关注列表并一键导入收藏夹</p>
          <div className="following-state-actions">
            {canOpenLogin && (
              <button
                type="button"
                className="btn-solid"
                onClick={() => onOpenSettings?.(activeSource.loginTarget!)}
              >
                前往登录
              </button>
            )}
            <button type="button" className="btn-quiet" onClick={() => void loadSources()}>
              重新检测
            </button>
          </div>
        </div>
      ) : listError?.code === 'following-scope-untrusted' ? (
        <div className="following-state following-login-prompt">
          <p className="following-state-title">需要重新验证虎牙登录作用域</p>
          <p className="following-state-detail">{listError.message}</p>
          <div className="following-state-actions">
            {canOpenLogin && (
              <button
                type="button"
                className="btn-solid"
                onClick={() => onOpenSettings?.(activeSource.loginTarget!)}
              >
                前往账号设置
              </button>
            )}
            <button type="button" className="btn-quiet" onClick={() => void loadSources()}>
              重新检测
            </button>
          </div>
        </div>
      ) : listError ? (
        <ReadError error={listError.message} onRetry={() => void fetchSourceChannels(activeSource, true)} />
      ) : listLoading && !list ? (
        <div className="following-state" role="status">正在读取 {activeSource.label} 关注列表…</div>
      ) : list ? (
        <>
          <div className="following-filters">
            <input
              type="search"
              aria-label="搜索关注主播"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="搜索主播名、标题或房间号"
              disabled={importing}
            />
            <div className="following-filter-controls">
              <label className={`following-chip${effectiveLiveOnly ? ' is-checked' : ''}${!supportsLiveFilter ? ' is-disabled' : ''}`}>
                <input
                  type="checkbox"
                  checked={effectiveLiveOnly}
                  disabled={!supportsLiveFilter || importing}
                  onChange={event => setLiveOnly(event.target.checked)}
                />
                <span>仅看直播中</span>
              </label>
              <label className={`following-chip${hideSaved ? ' is-checked' : ''}`}>
                <input
                  type="checkbox"
                  checked={hideSaved}
                  disabled={importing}
                  onChange={event => setHideSaved(event.target.checked)}
                />
                <span>隐藏已收藏</span>
              </label>
              <div className="following-select-btns">
                <button
                  type="button"
                  className="btn-quiet small"
                  disabled={importing || selectableFiltered.length === 0 || remainingCapacity === 0}
                  onClick={selectVisible}
                >
                  全选当前
                </button>
                <button
                  type="button"
                  className="btn-quiet small"
                  disabled={importing || selectedIds.size === 0}
                  onClick={() => setSelectedIds(new Set())}
                >
                  清空选择
                </button>
              </div>
            </div>
          </div>

          {filteredChannels.length === 0 ? (
            <div className="following-state">
              {list.channels.length === 0
                ? (list.feedScope === 'live-only' ? '当前没有正在直播的关注主播' : `该 ${activeSource.label} 账号暂无可导入的关注直播间`)
                : '没有匹配的关注直播间'}
            </div>
          ) : (
            <ul className="following-list" aria-label="关注直播间列表">
              {filteredChannels.map(channel => {
                const alreadySaved = isSavedInSelectedRole(channel)
                const savedOther = !alreadySaved && isSavedInOtherRole(channel)
                const checked = !alreadySaved && selectedIds.has(channel.id)
                return (
                  <li
                    key={channel.id}
                    className={`following-row${checked ? ' is-selected' : ''}${alreadySaved ? ' is-saved' : ''}`}
                    onClick={() => toggleSelect(channel)}
                  >
                    <input
                      type="checkbox"
                      aria-label={`选择 ${channel.nickname}`}
                      checked={alreadySaved || checked}
                      disabled={alreadySaved || importing}
                      onClick={event => event.stopPropagation()}
                      onChange={() => toggleSelect(channel)}
                    />
                    {channel.avatarUrl ? (
                      <img
                        className="following-avatar"
                        src={channel.avatarUrl}
                        alt=""
                        loading="lazy"
                        draggable={false}
                        onError={event => { event.currentTarget.style.visibility = 'hidden' }}
                      />
                    ) : (
                      <span className="following-avatar following-avatar-fallback" aria-hidden="true">
                        {channel.nickname.slice(0, 1)}
                      </span>
                    )}
                    <span className="following-row-copy">
                      <span className="following-row-top">
                        <span className="following-row-name">{channel.nickname}</span>
                        <span className={`following-status is-${channel.status}`}>{STATUS_LABEL[channel.status]}</span>
                        {channel.area && <span className="following-row-area">{channel.area}</span>}
                      </span>
                      <span className="following-row-sub">
                        {channel.title || `房间 ${channel.roomId}`}
                      </span>
                    </span>
                    <span className="following-row-badges">
                      {alreadySaved && <span className="following-saved-badge">已收藏</span>}
                      {savedOther && <span className="following-saved-badge is-other">已收藏为{otherRoleLabel}</span>}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}

          <div className="following-footer">
            <div className="following-footer-options">
              <label className="following-role-picker">
                <span>默认载入</span>
                <select
                  aria-label="导入默认载入位置"
                  value={role}
                  disabled={importing}
                  onChange={event => { setRole(event.target.value as SourceRole); setFeedback(null) }}
                >
                  <option value="official">画面</option>
                  <option value="commentary">解说</option>
                </select>
              </label>
              <Switch
                label="同时开启开播提醒"
                checked={notify}
                disabled={importing}
                onChange={setNotify}
              />
            </div>
            <div className="following-footer-submit">
              <span className="following-capacity">
                已选 {selectedIds.size} 个 · 还可收藏 {remainingCapacity} 个
              </span>
              <button
                type="button"
                className="btn-solid"
                disabled={importing || selectedIds.size === 0 || remainingCapacity === 0}
                onClick={() => void handleImport()}
              >
                {importing ? '导入中…' : `导入已选 (${selectedIds.size})`}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}
