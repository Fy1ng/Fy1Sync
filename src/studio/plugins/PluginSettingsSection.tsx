import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { useSession, useSessionSnapshot } from '../../app/SessionContext'
import { useRemembered } from '../../app/remembered'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { SideTabs, Switch } from '../kit'
import { InlineConfirmButtons } from '../InlineConfirm'
import { usePluginHost } from '../../plugins/pluginHost'
import { PluginErrorBoundary } from '../../plugins/PluginErrorBoundary'
import { pluginDockItemId, setDockItemVisible } from '../dockCustomization'
import type {
  PluginHostProcessState,
  PluginLogEntry,
  PluginPlatformCapability,
  PluginSummary,
} from '../../../packages/plugin-sdk'
import './plugins.css'

const MANAGE_TAB_ID = '__manage__'

const PLUGIN_HOST_STATE_BADGE: Partial<Record<PluginHostProcessState, string>> = {
  starting: '进程启动中',
  restarting: '进程重启中',
  faulted: '进程异常（已暂停）',
}

const PLATFORM_CAPABILITY_LABEL: Record<PluginPlatformCapability, string> = {
  stream: '取流',
  danmaku: '弹幕',
  'danmaku-send': '发弹幕',
  search: '搜索',
  'room-metadata': '房间信息',
  following: '关注',
  'room-features': '房间扩展',
  gift: '送礼',
}

function formatLogTime(timestamp: number): string {
  const d = new Date(timestamp)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

function formatLogDetail(detail: unknown): string | null {
  if (detail === undefined || detail === null) return null
  let text = ''
  if (typeof detail === 'string') {
    text = detail.trim()
  } else if (typeof detail === 'bigint') {
    text = detail.toString()
  } else {
    try {
      text = JSON.stringify(detail, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)) ?? ''
    } catch {
      try {
        text = String(detail)
      } catch {
        return '[无法序列化详情]'
      }
    }
  }
  if (!text || text === '{}') return null
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

function matchesPluginSearch(plugin: PluginSummary, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const parts: string[] = [
    plugin.name,
    plugin.id,
    plugin.version,
    plugin.description ?? '',
    plugin.author ?? '',
    plugin.license ?? '',
    plugin.source === 'dev' ? '开发目录' : plugin.origin === 'bundled' ? '官方预装' : '插件包',
    plugin.origin === 'user' && plugin.bundledAvailable ? '热修复覆盖' : '',
  ]
  for (const platform of plugin.platforms ?? []) {
    parts.push(platform.id, platform.label, ...(platform.domains ?? []))
    for (const cap of platform.capabilities ?? []) {
      parts.push(cap, PLATFORM_CAPABILITY_LABEL[cap] ?? '')
    }
  }
  const haystack = parts.join(' ').toLowerCase()
  return tokens.every(token => haystack.includes(token))
}

export function PluginSettingsSection({
  room = null,
  requestedPluginId,
  requestedPluginSubTab,
  requestedToken,
  onConsumeOverride,
  onWatch,
  onClose,
  onOpenDockSettings,
}: {
  room?: string | null
  requestedPluginId?: string
  requestedPluginSubTab?: string
  requestedToken?: number
  onConsumeOverride?: () => void
  onWatch?: (room: string) => void
  onClose?: () => void
  onOpenDockSettings?: () => void
} = {}): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const { runtime, frontendErrors, reloadingIds, settingsSections, playerDockActions } = usePluginHost()
  const [rememberedTab, setSelectedTab] = useRemembered<string>('settings:plugins-tab', MANAGE_TAB_ID)
  const consumeRef = useRef(onConsumeOverride)
  consumeRef.current = onConsumeOverride
  const requestKey = requestedPluginId ? `${requestedToken ?? 0}:${requestedPluginId}:${requestedPluginSubTab ?? ''}` : ''
  const [appliedRequestKey, setAppliedRequestKey] = useState<string>(requestKey)
  const [pendingPluginId, setPendingPluginId] = useState<string | null>(requestedPluginId ?? null)
  const [pendingSubTab, setPendingSubTab] = useState<{ pluginId: string; subTab: string; token: number } | null>(() => (
    requestedPluginId && requestedPluginSubTab
      ? { pluginId: requestedPluginId, subTab: requestedPluginSubTab, token: requestedToken ?? 1 }
      : null
  ))

  if (requestKey && requestKey !== appliedRequestKey) {
    setAppliedRequestKey(requestKey)
    if (requestedPluginId) {
      setPendingPluginId(requestedPluginId)
      setPendingSubTab(
        requestedPluginSubTab
          ? { pluginId: requestedPluginId, subTab: requestedPluginSubTab, token: requestedToken ?? 1 }
          : null,
      )
    }
  }

  const handleSelectTab = useCallback((nextTab: string) => {
    setPendingPluginId(null)
    setPendingSubTab(null)
    setSelectedTab(nextTab)
  }, [setSelectedTab])

  const pluginEntries = useMemo(() => {
    const byId = new Map<string, {
      id: string
      label: string
      summary?: PluginSummary
      sections: typeof settingsSections
      dockActions: typeof playerDockActions
      icon?: React.ReactNode
      order: number
    }>()

    const summaries = new Map(runtime.plugins.map(p => [p.id, p]))
    const addPlugin = (pluginId: string): NonNullable<ReturnType<typeof byId.get>> => {
      let existing = byId.get(pluginId)
      if (!existing) {
        const summary = summaries.get(pluginId)
        existing = {
          id: pluginId,
          label: summary?.name ?? pluginId,
          summary,
          sections: [],
          dockActions: [],
          order: 100,
        }
        byId.set(pluginId, existing)
      }
      return existing
    }

    for (const sec of settingsSections) {
      const entry = addPlugin(sec.pluginId)
      entry.sections = [...entry.sections, sec]
      if (entry.sections.length === 1) {
        entry.label = sec.contribution.label || entry.label
        entry.order = sec.contribution.order ?? entry.order
        if (sec.contribution.icon) {
          try { entry.icon = sec.contribution.icon() as React.ReactNode } catch { /* isolate icon render errors */ }
        }
      }
    }

    for (const dock of playerDockActions) {
      const entry = addPlugin(dock.pluginId)
      entry.dockActions = [...entry.dockActions, dock]
    }

    return [...byId.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label, 'zh-CN'))
  }, [runtime.plugins, settingsSections, playerDockActions])

  const tabs = useMemo(() => [
    { id: MANAGE_TAB_ID, label: '插件管理' },
    ...pluginEntries.map(entry => ({
      id: entry.id,
      label: entry.label,
      icon: entry.icon,
    })),
  ], [pluginEntries])

  const desiredTab = pendingPluginId ?? rememberedTab
  const hasExact = tabs.some(tab => tab.id === desiredTab)
  const isReloadingSelected = !hasExact && desiredTab !== MANAGE_TAB_ID && reloadingIds.includes(desiredTab)
  const activeTab = hasExact ? desiredTab : (isReloadingSelected ? desiredTab : MANAGE_TAB_ID)
  const activeEntry = activeTab === MANAGE_TAB_ID ? null : (pluginEntries.find(entry => entry.id === activeTab) ?? null)

  useEffect(() => {
    if (!pendingPluginId) return
    if (!tabs.some(tab => tab.id === pendingPluginId)) return
    setSelectedTab(pendingPluginId)
    setPendingPluginId(null)
    consumeRef.current?.()
  }, [pendingPluginId, tabs, setSelectedTab])
  const hiddenSet = useMemo(() => new Set(settings.dockLayout.hidden), [settings.dockLayout.hidden])

  const handleDockButtonToggle = (dockId: string, visible: boolean): void => {
    session.updateSettings({
      dockLayout: setDockItemVisible(settings.dockLayout, dockId, visible),
    })
  }

  return (
    <SideTabs
      label="插件"
      value={hasExact ? activeTab : MANAGE_TAB_ID}
      onChange={handleSelectTab}
      tabs={tabs}
      aside={
        <span className="plugin-aside-count">
          已安装 <b>{runtime.plugins.length}</b> 个插件
        </span>
      }
    >
      {activeTab === MANAGE_TAB_ID && (
        <PluginManagerPane
          openablePluginIds={new Set(pluginEntries.map(e => e.id))}
          onOpenPlugin={(id) => handleSelectTab(id)}
          frontendErrors={frontendErrors}
        />
      )}

      {activeEntry && (
        <div className="settings-page plugin-workspace-page">
          {activeEntry.dockActions.length > 0 && (
            <section className="group plugin-dock-toggles" aria-label="播放器底栏按钮">
              <div className="plugin-dock-toggles-head">
                <h3>播放器底栏按钮</h3>
                {onOpenDockSettings && (
                  <button type="button" className="btn-quiet small" onClick={onOpenDockSettings}>
                    自定义底栏顺序
                  </button>
                )}
              </div>
              <div className="plugin-dock-toggle-list">
                {activeEntry.dockActions.map((action) => {
                  const dockId = pluginDockItemId(action.pluginId, action.contribution.id)
                  const visible = !hiddenSet.has(dockId)
                  return (
                    <Switch
                      key={dockId}
                      checked={visible}
                      label={`在底栏显示「${action.contribution.label}」按钮`}
                      detail={action.contribution.description}
                      onChange={(checked) => handleDockButtonToggle(dockId, checked)}
                    />
                  )
                })}
              </div>
            </section>
          )}

          {activeEntry.sections.map((sec) => (
            <PluginErrorBoundary
              key={sec.key}
              pluginId={sec.pluginId}
              generation={sec.generation}
              label={sec.contribution.label}
            >
              {sec.contribution.render({
                room,
                requestedSubTab: pendingSubTab?.pluginId === sec.pluginId ? pendingSubTab.subTab : undefined,
                requestedSubTabToken: pendingSubTab?.pluginId === sec.pluginId ? pendingSubTab.token : undefined,
                onWatch: (nextRoom) => { onWatch?.(nextRoom) },
                onClose: () => { onClose?.() },
              }) as React.ReactNode}
            </PluginErrorBoundary>
          ))}

          {activeEntry.sections.length === 0 && (
            <p className="muted">该插件未提供额外设置页面，你可以在上方控制其底栏按钮的显示与隐藏。</p>
          )}
        </div>
      )}

      {!activeEntry && isReloadingSelected && (
        <div className="settings-page">
          <p className="muted" role="status">插件热重载中…</p>
        </div>
      )}
    </SideTabs>
  )
}

function PluginManagerPane({
  openablePluginIds,
  onOpenPlugin,
  frontendErrors,
}: {
  openablePluginIds: ReadonlySet<string>
  onOpenPlugin: (pluginId: string) => void
  frontendErrors: Readonly<Record<string, string>>
}): React.ReactNode {
  const { runtime, platforms } = usePluginHost()
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError, errorDetail] = useErrorState('')
  const [confirmUninstall, setConfirmUninstall] = useState<string | null>(null)
  const [removeData, setRemoveData] = useState(false)
  const [logsOpenId, setLogsOpenId] = useState<string | null>(null)
  const [logs, setLogs] = useState<PluginLogEntry[]>([])
  const [pluginQuery, setPluginQuery] = useState('')
  const logsRequestSeqRef = useRef(0)

  const runAction = useCallback(async (key: string, work: () => Promise<void>) => {
    if (busyAction) return
    setBusyAction(key)
    setError('')
    setNotice('')
    try {
      await work()
    } catch (caught) {
      setError(displayError(caught, '插件操作失败，请重试'))
    } finally {
      setBusyAction(null)
    }
  }, [busyAction, setError])

  const loadLogs = useCallback(async (pluginId: string | null) => {
    const seq = ++logsRequestSeqRef.current
    const res = await apiClient.feature('getPluginLogs', pluginId ? { id: pluginId } : undefined)
    if (seq !== logsRequestSeqRef.current) return
    if (res.ok) setLogs(res.value)
  }, [])

  const toggleLogs = useCallback((targetId: string) => {
    setLogsOpenId((current) => {
      const next = current === targetId ? null : targetId
      if (next !== current) {
        logsRequestSeqRef.current += 1
        setLogs([])
      }
      return next
    })
  }, [])

  const closeLogs = useCallback(() => {
    logsRequestSeqRef.current += 1
    setLogsOpenId(null)
    setLogs([])
  }, [])

  useEffect(() => {
    if (logsOpenId !== null) void loadLogs(logsOpenId === '__all__' ? null : logsOpenId)
  }, [logsOpenId, runtime, loadLogs])

  const handleInstallPackage = () => void runAction('install-pkg', async () => {
    const res = await apiClient.feature('installPluginPackage', undefined)
    if (!res.ok) { setError(res); return }
    if (res.value.status === 'cancelled') return
    setNotice(`已安装插件「${res.value.plugin?.name ?? ''}」`)
  })

  const handleRestartHost = () => void runAction('restart-host', async () => {
    const res = await apiClient.feature('restartPluginHost', undefined)
    if (!res.ok) { setError(res); return }
    setNotice('插件后端宿主已重启')
  })

  const handleExitSafeMode = () => void runAction('exit-safe', async () => {
    const res = await apiClient.feature('exitPluginSafeMode', undefined)
    if (!res.ok) { setError(res); return }
    setNotice('正在退出安全模式并重启应用…')
  })

  const handleToggle = (plugin: PluginSummary, enabled: boolean) => void runAction(`toggle:${plugin.id}`, async () => {
    const res = await apiClient.feature('setPluginEnabled', { id: plugin.id, enabled })
    if (!res.ok) { setError(res); return }
    setNotice(`${enabled ? '已启用' : '已停用'}「${plugin.name}」`)
  })

  const handleReload = (plugin: PluginSummary) => void runAction(`reload:${plugin.id}`, async () => {
    const res = await apiClient.feature('reloadPlugin', { id: plugin.id })
    if (!res.ok) { setError(res); return }
    setNotice(`已热重载「${plugin.name}」`)
  })

  const handleUninstall = (plugin: PluginSummary) => void runAction(`uninstall:${plugin.id}`, async () => {
    const res = await apiClient.feature('uninstallPlugin', { id: plugin.id, removeData })
    if (!res.ok) { setError(res); return }
    setConfirmUninstall(null)
    setRemoveData(false)
    if (logsOpenId === plugin.id) closeLogs()
    setNotice(`已移除插件「${plugin.name}」${plugin.source === 'dev' ? '（开发源码目录未删除）' : ''}`)
  })

  const handleRestoreBundled = (pluginId?: string, pluginName?: string) => void runAction(
    pluginId ? `restore:${pluginId}` : 'restore:all',
    async () => {
      const res = await apiClient.feature('restoreBundledPlugins', pluginId ? { id: pluginId } : undefined)
      if (!res.ok) { setError(res); return }
      const { restored, skipped, failed } = res.value
      if (failed.length > 0) {
        const detail = failed.map(item => `${item.id}（${item.message}）`).join('；')
        if (restored.length > 0) {
          setNotice(`已恢复 ${restored.length} 个预装插件`)
          setError(`部分预装插件恢复失败：${detail}`)
        } else {
          setError(`恢复预装插件失败：${detail}`)
        }
        return
      }
      if (restored.length > 0) {
        setNotice(pluginName ? `已恢复预装插件「${pluginName}」` : `已恢复 ${restored.length} 个预装插件`)
      } else if (skipped.length > 0) {
        setNotice(
          pluginName
            ? `「${pluginName}」已有更新版本或开发目录，未覆盖`
            : (runtime.registryRecovered ? '已解除恢复锁定，所有预装插件均已就绪' : '所有预装插件均已是最新或由更高版本/开发目录接管'),
        )
      } else {
        setNotice('没有需要恢复的预装插件')
      }
    },
  )

  const installedPluginIds = useMemo(() => new Set(runtime.plugins.map(p => p.id)), [runtime.plugins])
  const restorableBundled = useMemo(
    () => (runtime.bundledPlugins ?? []).filter(item => item.dismissed || !installedPluginIds.has(item.id)),
    [runtime.bundledPlugins, installedPluginIds],
  )
  const trimmedPluginQuery = pluginQuery.trim()
  const filteredPlugins = useMemo(() => {
    if (!trimmedPluginQuery) return runtime.plugins
    const tokens = trimmedPluginQuery.toLowerCase().split(/\s+/).filter(Boolean)
    return runtime.plugins.filter(plugin => matchesPluginSearch(plugin, tokens))
  }, [runtime.plugins, trimmedPluginQuery])

  return (
    <div className="settings-page plugin-settings">
      {runtime.safeMode && (
        <div className="plugin-banner is-warn" role="alert">
          <div>
            <strong>当前处于插件安全模式</strong>
            <p className="muted">{runtime.safeModeReason ?? '本次启动已暂停加载所有第三方插件。你可以在此停用或移除异常插件，然后恢复正常启动。'}</p>
          </div>
          <button type="button" className="btn-solid small" disabled={!!busyAction} onClick={handleExitSafeMode}>
            退出安全模式并重启
          </button>
        </div>
      )}

      {runtime.registryRecovered && (
        <div className="plugin-banner is-warn" role="status">
          <div>
            <strong>插件注册表已从异常备份恢复</strong>
            <p className="muted">
              {restorableBundled.length > 0
                ? '为避免静默覆盖旧配置，本次启动未自动重新安装官方预装插件。可在下方按需手动恢复，或一键恢复全部并解除锁定。'
                : '所有预装插件均已安装或恢复，可点击右侧按钮解除恢复锁定。'}
            </p>
          </div>
          <button
            type="button"
            className="btn-solid small"
            disabled={!!busyAction}
            onClick={() => handleRestoreBundled()}
          >
            {restorableBundled.length > 0 ? '恢复全部并解除锁定' : '解除恢复锁定'}
          </button>
        </div>
      )}

      <div className="plugin-banner is-notice">
        <p className="muted">
          开放插件模式：插件可以为播放器添加新功能并联网工作，权限较高，请仅安装来自官方或可信作者的插件。
        </p>
      </div>

      <section className="group" aria-label="插件宿主与导入">
        <div className="plugin-toolbar">
          <div className="plugin-toolbar-actions">
            <button type="button" className="btn-solid small" disabled={!!busyAction} onClick={handleInstallPackage}>
              导入插件包 (.fy)
            </button>
            <button type="button" className="btn-quiet small" disabled={!!busyAction || runtime.safeMode} onClick={handleRestartHost}>
              重启插件宿主
            </button>
            <button
              type="button"
              className="btn-quiet small"
              onClick={() => toggleLogs('__all__')}
            >
              {logsOpenId === '__all__' ? '收起宿主日志' : '查看宿主日志'}
            </button>
          </div>
        </div>
        <p className="muted plugin-drop-hint">也可以把 .fy 或 .zip 插件包直接拖入窗口任意位置，或在资源管理器中双击 .fy 文件安装。</p>
        {runtime.hostError && <p className="form-error" role="alert">{runtime.hostError}</p>}
        {notice && <p className="lane" role="status">{notice}</p>}
        {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
        {logsOpenId === '__all__' && (
          <PluginLogPanel
            variant="host"
            title="宿主与全部插件日志"
            logs={logs}
            onRefresh={() => void loadLogs(null)}
            onClose={closeLogs}
          />
        )}
      </section>

      <section className="group" aria-label="已安装插件">
        <div className="plugin-list-head">
          <h3 className="num">
            {trimmedPluginQuery
              ? `已安装插件 (${filteredPlugins.length} / ${runtime.plugins.length})`
              : `已安装插件 (${runtime.plugins.length})`}
          </h3>
          {runtime.plugins.length > 0 && (
            <input
              type="search"
              className="text-input plugin-search-input"
              aria-label="搜索已安装插件"
              placeholder="搜索插件名称、平台或能力…"
              value={pluginQuery}
              onChange={(event) => setPluginQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && pluginQuery) {
                  event.preventDefault()
                  event.stopPropagation()
                  setPluginQuery('')
                }
              }}
            />
          )}
        </div>
        {runtime.plugins.length === 0 ? (
          <p className="muted">尚未安装任何插件。点击上方「导入插件包」或直接拖入 .fy 文件即可体验。</p>
        ) : filteredPlugins.length === 0 ? (
          <div className="plugin-search-empty" role="status">
            <p className="muted">未找到与「{trimmedPluginQuery}」匹配的插件</p>
            <button type="button" className="btn-quiet small" onClick={() => setPluginQuery('')}>
              清空搜索
            </button>
          </div>
        ) : (
          <ul className="plugin-list">
            {filteredPlugins.map((plugin) => {
              const uiError = frontendErrors[plugin.id]
              const combinedError = plugin.lastError || uiError
              const isRemoving = confirmUninstall === plugin.id
              const canOpen = openablePluginIds.has(plugin.id)
              const declaredPlatforms = plugin.platforms ?? []
              const isDormantPlugin = Boolean(
                !runtime.safeMode
                && plugin.enabled
                && plugin.status === 'enabled'
                && plugin.hasBackend
                && plugin.hostState === 'idle'
                && declaredPlatforms.some(p =>
                  platforms.some(item => item.id === p.id && item.ownerPluginId === plugin.id && item.state === 'dormant'),
                ),
              )
              const pluginHostBadge = isDormantPlugin
                ? '待命（按需启动）'
                : (plugin.hostState ? PLUGIN_HOST_STATE_BADGE[plugin.hostState] : undefined)
              const pluginHostBadgeClass = isDormantPlugin ? 'dormant' : plugin.hostState
              return (
                <li
                  key={plugin.id}
                  className="plugin-card"
                  data-status={plugin.status}
                  data-host-state={plugin.hostState}
                  data-generation={plugin.generation}
                >
                  <div className="plugin-card-head">
                    <div className="plugin-card-title">
                      <strong>{plugin.name}</strong>
                      <span className="num muted">v{plugin.version}</span>
                      {plugin.source === 'dev' ? (
                        <span className="plugin-source-tag">开发目录</span>
                      ) : plugin.origin === 'bundled' ? (
                        <span className="plugin-source-tag is-bundled">官方预装</span>
                      ) : (
                        <>
                          <span className="plugin-source-tag">插件包</span>
                          {plugin.origin === 'user' && plugin.bundledAvailable && (
                            <span className="plugin-source-tag is-hotfix">热修复覆盖</span>
                          )}
                        </>
                      )}
                      {plugin.license && (
                        <span className="plugin-source-tag">{plugin.license}</span>
                      )}
                      {pluginHostBadge && (
                        <span className={`plugin-host-badge is-${pluginHostBadgeClass}`}>
                          {pluginHostBadge}
                        </span>
                      )}
                    </div>
                    <Switch
                      checked={plugin.enabled}
                      disabled={!!busyAction}
                      label={plugin.enabled ? '已启用' : '已停用'}
                      ariaLabel={`启用插件 ${plugin.name}`}
                      onChange={(checked) => handleToggle(plugin, checked)}
                    />
                  </div>
                  {plugin.description && <p className="muted plugin-card-desc">{plugin.description}</p>}
                  {declaredPlatforms.length > 0 && (
                    <div className="plugin-card-platforms" aria-label="插件声明平台">
                      {declaredPlatforms.map((platform) => {
                        const caps = platform.capabilities ?? []
                        const catalogEntry = platforms.find(item => item.id === platform.id && item.ownerPluginId === plugin.id)
                        const failed = catalogEntry?.state === 'failed'
                        return (
                          <div key={platform.id} className="plugin-platform-group">
                            <span className={`plugin-platform-badge${failed ? ' is-failed' : ''}`}>
                              平台：{platform.label}
                            </span>
                            {caps.length > 0 && (
                              <span className="plugin-platform-caps">
                                {caps.map((cap) => (
                                  <span key={cap} className="plugin-capability-chip">
                                    {PLATFORM_CAPABILITY_LABEL[cap] ?? cap}
                                  </span>
                                ))}
                              </span>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <p className="muted num plugin-card-meta">
                    ID: {plugin.id}
                    {plugin.author ? ` · 作者: ${plugin.author}` : ''}
                    {plugin.hasBackend ? ' · 后端' : ''}
                    {plugin.hasFrontend ? ' · 前端' : ''}
                    {plugin.homepage ? (
                      <>
                        {' · '}
                        <a className="plugin-ext-link" href={plugin.homepage} target="_blank" rel="noreferrer">
                          项目主页
                        </a>
                      </>
                    ) : null}
                  </p>
                  {combinedError ? (
                    <p className="form-error" role="alert">最近错误：{combinedError}</p>
                  ) : plugin.hostState === 'faulted' ? (
                    <p className="form-error" role="alert">
                      插件进程连续异常已暂停{plugin.crashCount ? `（累计 ${plugin.crashCount} 次）` : ''}，请查看日志后热重载或重启插件宿主。
                    </p>
                  ) : null}
                  <div className="plugin-card-actions">
                    {canOpen && (
                      <button
                        type="button"
                        className="btn-solid small"
                        onClick={() => onOpenPlugin(plugin.id)}
                      >
                        打开设置
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-quiet small"
                      disabled={!!busyAction || !plugin.enabled || runtime.safeMode}
                      onClick={() => handleReload(plugin)}
                    >
                      热重载
                    </button>
                    <button
                      type="button"
                      className="btn-quiet small"
                      onClick={() => toggleLogs(plugin.id)}
                    >
                      {logsOpenId === plugin.id ? '收起日志' : '日志'}
                    </button>
                    {isRemoving ? (
                      <div className="plugin-uninstall-confirm">
                        {plugin.source === 'installed' && (
                          <label className="plugin-remove-data">
                            <input type="checkbox" checked={removeData} onChange={(e) => setRemoveData(e.target.checked)} />
                            <span>同时清除插件数据</span>
                          </label>
                        )}
                        <InlineConfirmButtons
                          label="确认移除"
                          disabled={!!busyAction}
                          cancelDisabled={false}
                          onConfirm={() => handleUninstall(plugin)}
                          onCancel={() => { setConfirmUninstall(null); setRemoveData(false) }}
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn-quiet small is-danger"
                        disabled={!!busyAction}
                        onClick={() => { setConfirmUninstall(plugin.id); setRemoveData(false) }}
                      >
                        移除
                      </button>
                    )}
                  </div>
                  {logsOpenId === plugin.id && (
                    <PluginLogPanel
                      variant="card"
                      title={`${plugin.name} 日志`}
                      logs={logs}
                      onRefresh={() => void loadLogs(plugin.id)}
                      onClose={closeLogs}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {restorableBundled.length > 0 && (
        <section className="group plugin-bundled-restore" aria-label="可恢复的预装插件">
          <div className="plugin-bundled-restore-head">
            <div>
              <h3>可恢复的预装插件 ({restorableBundled.length})</h3>
              <p className="muted">已移除或未启用的官方预装插件不会在重启时自动重新安装，你可以随时一键恢复。</p>
            </div>
            <button
              type="button"
              className="btn-quiet small"
              disabled={!!busyAction}
              onClick={() => handleRestoreBundled()}
            >
              恢复全部预装插件
            </button>
          </div>
          <ul className="plugin-bundled-restore-list">
            {restorableBundled.map((item) => (
              <li key={item.id} className="plugin-bundled-restore-row">
                <div className="plugin-bundled-restore-info">
                  <strong>{item.name}</strong>
                  <span className="num muted">v{item.version}</span>
                  <span className="num muted">{item.id}</span>
                </div>
                <button
                  type="button"
                  className="btn-quiet small"
                  disabled={!!busyAction}
                  onClick={() => handleRestoreBundled(item.id, item.name)}
                >
                  恢复
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

function PluginLogPanel({
  variant,
  title,
  logs,
  onRefresh,
  onClose,
}: {
  variant: 'host' | 'card'
  title: string
  logs: readonly PluginLogEntry[]
  onRefresh: () => void
  onClose: () => void
}): React.ReactNode {
  return (
    <div className={`plugin-logs-box is-${variant}`} role="region" aria-label="插件运行日志">
      <div className="plugin-logs-head">
        <h4>{title}</h4>
        <div className="plugin-logs-head-actions">
          <button type="button" className="btn-quiet small" onClick={onRefresh}>
            刷新日志
          </button>
          <button type="button" className="btn-quiet small" onClick={onClose}>
            收起
          </button>
        </div>
      </div>
      {logs.length === 0 ? (
        <p className="muted plugin-logs-empty">暂无日志记录</p>
      ) : (
        <ul className="plugin-log-list num">
          {logs.map((entry, idx) => {
            const detailText = formatLogDetail(entry.detail)
            return (
              <li key={`${entry.timestamp}-${idx}`} data-level={entry.level}>
                <span className="muted">[{formatLogTime(entry.timestamp)}]</span>{' '}
                <span className="plugin-log-level">[{entry.level.toUpperCase()}]</span>{' '}
                <span className="muted">({entry.pluginId})</span>{' '}
                <span>{entry.message}</span>
                {detailText && <span className="muted plugin-log-detail"> {detailText}</span>}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
