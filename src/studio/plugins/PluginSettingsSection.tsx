import { useCallback, useEffect, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { Switch } from '../kit'
import { InlineConfirmButtons } from '../InlineConfirm'
import { usePluginHost } from '../../plugins/pluginHost'
import type { PluginHostProcessState, PluginLogEntry, PluginSummary } from '../../../packages/plugin-sdk'
import './plugins.css'

const HOST_STATE_LABEL: Record<PluginHostProcessState, string> = {
  idle: '空闲（无运行中后端插件）',
  starting: '正在启动',
  running: '运行中',
  restarting: '正在重启',
  faulted: '已暂停（连续异常）',
}

function formatLogTime(timestamp: number): string {
  const d = new Date(timestamp)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

export function PluginSettingsSection(): React.ReactNode {
  const { runtime, frontendErrors } = usePluginHost()
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError, errorDetail] = useErrorState('')
  const [confirmUninstall, setConfirmUninstall] = useState<string | null>(null)
  const [removeData, setRemoveData] = useState(false)
  const [logsOpenId, setLogsOpenId] = useState<string | null>(null)
  const [logs, setLogs] = useState<PluginLogEntry[]>([])
  const [dragOver, setDragOver] = useState(false)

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
    const res = await apiClient.feature('getPluginLogs', pluginId ? { id: pluginId } : undefined)
    if (res.ok) setLogs(res.value)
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

  const handleLoadDevDir = () => void runAction('load-dev', async () => {
    const res = await apiClient.feature('loadDevPluginDirectory', undefined)
    if (!res.ok) { setError(res); return }
    if (res.value.status === 'cancelled') return
    setNotice(`已加载开发目录插件「${res.value.plugin?.name ?? ''}」`)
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
    setNotice(`已热重载「${plugin.name}」(第 ${res.value.generation} 代)`)
  })

  const handleUninstall = (plugin: PluginSummary) => void runAction(`uninstall:${plugin.id}`, async () => {
    const res = await apiClient.feature('uninstallPlugin', { id: plugin.id, removeData })
    if (!res.ok) { setError(res); return }
    setConfirmUninstall(null)
    setRemoveData(false)
    if (logsOpenId === plugin.id) setLogsOpenId(null)
    setNotice(`已移除插件「${plugin.name}」${plugin.source === 'dev' ? '（开发源码目录未删除）' : ''}`)
  })

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    const file = event.dataTransfer.files?.[0] as (File & { path?: string }) | undefined
    if (!file) return
    if (!/\.(?:fy1plugin|zip)$/i.test(file.name)) {
      setError('仅支持拖入 .fy1plugin 或 .zip 格式的插件包')
      return
    }
    const filePath = window.streamSyncer?.getFilePath?.(file)
      ?? (typeof file.path === 'string' ? file.path : '')
    if (!filePath) {
      setError('无法获取本地文件路径，请点击「导入插件包」选择文件')
      return
    }
    void runAction('drop-install', async () => {
      const res = await apiClient.feature('installPluginPackage', { filePath })
      if (!res.ok) { setError(res); return }
      if (res.value.status === 'installed') {
        setNotice(`已导入插件「${res.value.plugin?.name ?? ''}」`)
      }
    })
  }

  return (
    <div
      className={`settings-page plugin-settings${dragOver ? ' is-drag-over' : ''}`}
      onDragOver={(event) => { event.preventDefault(); setDragOver(true) }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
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

      <div className="plugin-banner is-notice">
        <p className="muted">
          开放插件模式：插件运行在独立 Node 子进程与原生前端扩展槽中，具备完整代码运行与网络访问能力，请仅安装来自可信来源的插件。
        </p>
      </div>

      <section className="group" aria-label="插件宿主与导入">
        <div className="plugin-toolbar">
          <div className="plugin-toolbar-actions">
            <button type="button" className="btn-solid small" disabled={!!busyAction} onClick={handleInstallPackage}>
              导入插件包 (.fy1plugin)
            </button>
            <button type="button" className="btn-quiet small" disabled={!!busyAction} onClick={handleLoadDevDir}>
              加载本地开发目录
            </button>
            <button type="button" className="btn-quiet small" disabled={!!busyAction || runtime.safeMode} onClick={handleRestartHost}>
              重启插件宿主
            </button>
            <button
              type="button"
              className="btn-quiet small"
              onClick={() => setLogsOpenId(current => (current === '__all__' ? null : '__all__'))}
            >
              {logsOpenId === '__all__' ? '收起宿主日志' : '查看宿主日志'}
            </button>
          </div>
          <div className="plugin-host-meta">
            <span className={`plugin-host-badge is-${runtime.hostState}`}>
              宿主状态：{HOST_STATE_LABEL[runtime.hostState]}
            </span>
          </div>
        </div>
        <p className="muted plugin-drop-hint">也可以直接把 .fy1plugin 或 .zip 插件包拖入此区域安装。</p>
        {runtime.hostError && <p className="form-error" role="alert">{runtime.hostError}</p>}
        {notice && <p className="lane" role="status">{notice}</p>}
        {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
      </section>

      <section className="group" aria-label="已安装插件">
        <h3>已安装插件 ({runtime.plugins.length})</h3>
        {runtime.plugins.length === 0 ? (
          <p className="muted">尚未安装任何插件。点击上方「导入插件包」或「加载本地开发目录」即可体验。</p>
        ) : (
          <ul className="plugin-list">
            {runtime.plugins.map((plugin) => {
              const uiError = frontendErrors[plugin.id]
              const combinedError = plugin.lastError || uiError
              const isRemoving = confirmUninstall === plugin.id
              return (
                <li key={plugin.id} className="plugin-card" data-status={plugin.status}>
                  <div className="plugin-card-head">
                    <div className="plugin-card-title">
                      <strong>{plugin.name}</strong>
                      <span className="num muted">v{plugin.version}</span>
                      <span className="plugin-source-tag">
                        {plugin.source === 'dev' ? '开发目录' : '插件包'}
                      </span>
                      <span className="muted num">#{plugin.generation}</span>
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
                  <p className="muted num plugin-card-meta">
                    ID: {plugin.id}
                    {plugin.author ? ` · 作者: ${plugin.author}` : ''}
                    {plugin.hasBackend ? ' · 后端' : ''}
                    {plugin.hasFrontend ? ' · 前端' : ''}
                  </p>
                  {combinedError && (
                    <p className="form-error" role="alert">最近错误：{combinedError}</p>
                  )}
                  <div className="plugin-card-actions">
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
                      onClick={() => setLogsOpenId(current => (current === plugin.id ? null : plugin.id))}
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
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {logsOpenId !== null && (
        <section className="group plugin-logs-box" aria-label="插件运行日志">
          <div className="step-head">
            <h3>{logsOpenId === '__all__' ? '宿主与全部插件日志' : `插件日志 (${logsOpenId})`}</h3>
            <button
              type="button"
              className="btn-quiet small"
              onClick={() => void loadLogs(logsOpenId === '__all__' ? null : logsOpenId)}
            >
              刷新日志
            </button>
          </div>
          {logs.length === 0 ? (
            <p className="muted">暂无日志记录</p>
          ) : (
            <ul className="plugin-log-list num">
              {logs.map((entry, idx) => (
                <li key={`${entry.timestamp}-${idx}`} data-level={entry.level}>
                  <span className="muted">[{formatLogTime(entry.timestamp)}]</span>{' '}
                  <span className="plugin-log-level">[{entry.level.toUpperCase()}]</span>{' '}
                  <span className="muted">({entry.pluginId})</span>{' '}
                  <span>{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
