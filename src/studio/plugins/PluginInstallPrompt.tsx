import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { Sheet } from '../kit'
import { usePluginHost } from '../../plugins/pluginHost'
import type { PluginPackagePreview, PluginSummary } from '../../../packages/plugin-sdk'
import './plugins.css'

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * Global confirmation modal shown when a `.fy` plugin package is opened via OS file association
 * (double-click from Explorer / Finder / desktop shell, both cold-start and warm single-instance).
 */
export function PluginInstallPrompt({
  onInstalled,
}: {
  onInstalled?: (plugin: PluginSummary, safeMode: boolean) => void
}): React.ReactNode {
  const { runtime } = usePluginHost()
  const [preview, setPreview] = useState<PluginPackagePreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')
  const mountedRef = useRef(true)
  const readSeqRef = useRef(0)
  const busyRef = useRef(false)
  busyRef.current = busy

  const refresh = useCallback(async () => {
    const seq = ++readSeqRef.current
    try {
      const res = await apiClient.feature('getPendingPluginInstall', undefined)
      if (!mountedRef.current || readSeqRef.current !== seq) return
      if (res.ok) {
        setPreview((prev) => {
          if (prev?.requestId !== res.value?.requestId) setError('')
          return res.value
        })
      }
    } catch {
      // Ignore outside Electron runtime (e.g. standalone unit tests without plugin handlers).
    }
  }, [setError])

  useEffect(() => {
    mountedRef.current = true
    void refresh()
    const release = apiClient.subscribeFeatures((event) => {
      if (event.topic === 'plugin-install-prompt') {
        void refresh()
      }
    })
    return () => {
      mountedRef.current = false
      release()
    }
  }, [refresh])

  const handleDismiss = useCallback(async (expectedRequestId: string) => {
    if (busyRef.current || !preview || preview.requestId !== expectedRequestId) return
    setPreview(prev => (prev?.requestId === expectedRequestId ? null : prev))
    setError('')
    try {
      await apiClient.feature('dismissPendingPluginInstall', { requestId: expectedRequestId })
      if (mountedRef.current) void refresh()
    } catch {
      // Best-effort clear.
    }
  }, [preview, refresh, setError])

  const handleConfirm = useCallback(async (expectedRequestId: string) => {
    if (busyRef.current || !preview || !preview.valid || preview.requestId !== expectedRequestId) return
    setBusy(true)
    setError('')
    try {
      const res = await apiClient.feature('confirmPendingPluginInstall', { requestId: expectedRequestId })
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(res)
        return
      }
      setPreview(prev => (prev?.requestId === expectedRequestId ? null : prev))
      if (res.value.plugin) {
        onInstalled?.(res.value.plugin, runtime.safeMode)
      }
      void refresh()
    } catch (caught) {
      if (mountedRef.current) setError(displayError(caught, '插件安装失败，请重试'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }, [preview, onInstalled, refresh, runtime.safeMode, setError])

  if (!preview) return null

  const manifest = preview.manifest
  const requestId = preview.requestId
  const isUpdate = Boolean(preview.existing)
  const title = !preview.valid ? '无法打开插件包' : isUpdate ? '更新插件' : '安装插件'

  return (
    <Sheet key={requestId} title={title} onClose={() => { if (!busy) void handleDismiss(requestId) }}>
      <div className="plugin-install-prompt">
        {preview.valid && manifest ? (
          <>
            <div className="plugin-install-hero">
              <div className="plugin-card-title">
                <strong>{manifest.name}</strong>
                <span className="num muted">v{manifest.version}</span>
                {manifest.license && <span className="plugin-source-tag">{manifest.license}</span>}
                {isUpdate && preview.existing && (
                  <span className="plugin-source-tag is-update">
                    将覆盖 v{preview.existing.version}
                  </span>
                )}
              </div>
              {manifest.description && (
                <p className="plugin-install-desc">{manifest.description}</p>
              )}
              <p className="muted num plugin-card-meta">
                ID: {manifest.id}
                {manifest.author ? ` · 作者: ${manifest.author}` : ''}
                {manifest.hasBackend ? ' · 后端' : ''}
                {manifest.hasFrontend ? ' · 前端' : ''}
              </p>
            </div>

            <div className="plugin-install-source">
              <span className="muted">来源文件</span>
              <code className="plugin-install-path" title={preview.filePath}>
                {preview.fileName} ({formatBytes(preview.fileSize)})
              </code>
              <span className="muted plugin-install-fullpath" title={preview.filePath}>
                {preview.filePath}
              </span>
            </div>

            <div className="plugin-banner is-notice">
              <p className="muted">
                开放插件拥有独立后端进程与前端界面扩展能力，请确认该 .fy 文件来自可信来源后再安装。
              </p>
            </div>

            {runtime.safeMode && (
              <div className="plugin-banner is-warn" role="status">
                <p className="muted">
                  当前处于插件安全模式，安装后插件会保留在列表中，退出安全模式后自动启用。
                </p>
              </div>
            )}

            {error && (
              <p className="form-error" role="alert">
                <ErrorText error={errorDetail ?? error} message={error} />
              </p>
            )}

            <div className="plugin-install-actions">
              <button
                type="button"
                className="btn-quiet"
                disabled={busy}
                onClick={() => void handleDismiss(requestId)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-solid"
                disabled={busy}
                onClick={() => void handleConfirm(requestId)}
              >
                {busy ? '正在安装…' : isUpdate ? '确认更新' : '确认安装'}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="form-error" role="alert">
              {preview.error || '所选 .fy 文件不是有效的 Fy1Sync 插件包。'}
            </p>
            <div className="plugin-install-source">
              <span className="muted">来源文件</span>
              <span className="muted plugin-install-fullpath" title={preview.filePath}>
                {preview.filePath}
              </span>
            </div>
            <div className="plugin-install-actions">
              <button type="button" className="btn-solid" onClick={() => void handleDismiss(requestId)}>
                知道了
              </button>
            </div>
          </>
        )}
      </div>
    </Sheet>
  )
}
