import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { Sheet } from '../kit'
import { usePluginHost } from '../../plugins/pluginHost'
import type { PluginPackagePreview, PluginSummary } from '../../../packages/plugin-sdk'
import './plugins.css'

const SUPPORTS_POPOVER = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype
const MAX_DROPPED_ARCHIVES = 16

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  const types = Array.from(dataTransfer.types ?? [])
  if (types.includes('Files')) return true
  const items = Array.from(dataTransfer.items ?? [])
  return items.some(item => item.kind === 'file')
}

function resolveDroppedFilePath(file: File): string {
  const fromBridge = window.streamSyncer?.getFilePath?.(file)
  if (typeof fromBridge === 'string' && fromBridge.trim()) return fromBridge.trim()
  const legacyPath = (file as File & { path?: unknown }).path
  return typeof legacyPath === 'string' && legacyPath.trim() ? legacyPath.trim() : ''
}

function isDroppedPluginArchive(fileName: string, filePath: string): boolean {
  return /\.(?:fy|zip)$/i.test(fileName) || /\.(?:fy|zip)$/i.test(filePath)
}

function isPluginPackagePreview(value: unknown): value is PluginPackagePreview {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.requestId === 'string'
    && record.requestId.trim().length > 0
    && typeof record.filePath === 'string'
    && typeof record.fileName === 'string'
    && typeof record.valid === 'boolean'
}

/**
 * Global Fy1Sync-styled confirmation modal and full-window file-drop guidance overlay.
 * Handles both OS `.fy` file-association launches and drag-and-drop of `.fy` / `.zip` packages
 * anywhere inside the application window (including above open modal Sheets).
 */
export function PluginInstallPrompt({
  onInstalled,
  onDropNotice,
  onDropError,
}: {
  onInstalled?: (plugin: PluginSummary, safeMode: boolean) => void
  onDropNotice?: (message: string) => void
  onDropError?: (message: string) => void
}): React.ReactNode {
  const { runtime } = usePluginHost()
  const [preview, setPreview] = useState<PluginPackagePreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')
  const mountedRef = useRef(true)
  const readSeqRef = useRef(0)
  const busyRef = useRef(false)
  const dragDepthRef = useRef(0)
  const draggingRef = useRef(false)
  const dropOverlayRef = useRef<HTMLDivElement | null>(null)
  const onDropNoticeRef = useRef(onDropNotice)
  const onDropErrorRef = useRef(onDropError)
  busyRef.current = busy
  draggingRef.current = draggingFiles
  onDropNoticeRef.current = onDropNotice
  onDropErrorRef.current = onDropError

  const refresh = useCallback(async () => {
    const seq = ++readSeqRef.current
    try {
      const res = await apiClient.feature('getPendingPluginInstall', undefined)
      if (!mountedRef.current || readSeqRef.current !== seq) return
      if (res.ok) {
        const nextPreview = isPluginPackagePreview(res.value) ? res.value : null
        setPreview((prev) => {
          if (prev?.requestId !== nextPreview?.requestId) setError('')
          return nextPreview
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

  useEffect(() => {
    const resetDrag = (): void => {
      dragDepthRef.current = 0
      if (draggingRef.current) {
        draggingRef.current = false
        setDraggingFiles(false)
      }
    }

    const handleDragEnter = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      dragDepthRef.current += 1
      if (!draggingRef.current) {
        draggingRef.current = true
        setDraggingFiles(true)
      }
    }

    const handleDragOver = (event: DragEvent): void => {
      if (!hasDraggedFiles(event.dataTransfer)) return
      event.preventDefault()
      if (event.dataTransfer) {
        try { event.dataTransfer.dropEffect = 'copy' } catch { /* Ignore read-only dataTransfer in tests. */ }
      }
      if (!draggingRef.current) {
        dragDepthRef.current = Math.max(1, dragDepthRef.current)
        draggingRef.current = true
        setDraggingFiles(true)
      }
    }

    const handleDragLeave = (event: DragEvent): void => {
      if (!draggingRef.current && dragDepthRef.current === 0) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current <= 0 || event.relatedTarget === null) {
        resetDrag()
      }
    }

    const handleDrop = (event: DragEvent): void => {
      const files = Array.from(event.dataTransfer?.files ?? [])
      const looksLikeFileDrop = hasDraggedFiles(event.dataTransfer) || files.length > 0
      if (!looksLikeFileDrop) {
        resetDrag()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      resetDrag()
      if (files.length === 0) return

      const candidates = files.map(file => ({
        name: file.name,
        path: resolveDroppedFilePath(file),
      }))
      const archiveCandidates = candidates.filter(item => isDroppedPluginArchive(item.name, item.path))
      if (archiveCandidates.length === 0) {
        onDropErrorRef.current?.('仅支持拖入 .fy 或 .zip 格式的插件包')
        return
      }

      const caseInsensitiveFs = window.streamSyncer?.platform === 'win32'
      const seen = new Set<string>()
      const resolvedPaths: string[] = []
      let unresolvedCount = 0
      let truncatedCount = 0
      for (const item of archiveCandidates) {
        if (!item.path) {
          unresolvedCount += 1
          continue
        }
        const key = caseInsensitiveFs ? item.path.toLowerCase() : item.path
        if (seen.has(key)) continue
        seen.add(key)
        if (resolvedPaths.length >= MAX_DROPPED_ARCHIVES) {
          truncatedCount += 1
          continue
        }
        resolvedPaths.push(item.path)
      }
      if (resolvedPaths.length === 0) {
        onDropErrorRef.current?.('无法获取本地文件路径，请点击「导入插件包」选择文件')
        return
      }
      if (unresolvedCount > 0) {
        onDropErrorRef.current?.(`有 ${unresolvedCount} 个插件包无法获取本地路径，已跳过`)
      }
      if (truncatedCount > 0) {
        onDropErrorRef.current?.(`单次最多处理 ${MAX_DROPPED_ARCHIVES} 个插件包，其余 ${truncatedCount} 个已跳过`)
      }

      void (async () => {
        let queuedCount = 0
        for (const filePath of resolvedPaths) {
          try {
            const res = await apiClient.feature('openPluginPackagePrompt', { filePath })
            if (!mountedRef.current) return
            if (!res.ok) {
              onDropErrorRef.current?.(res.message || '无法打开插件包')
              continue
            }
            if (res.value.status === 'opened') {
              void refresh()
            } else if (res.value.status === 'queued') {
              queuedCount += 1
            }
          } catch (caught) {
            if (!mountedRef.current) return
            onDropErrorRef.current?.(displayError(caught, '无法打开插件包').message)
          }
        }
        if (queuedCount > 0 && mountedRef.current) {
          onDropNoticeRef.current?.(`已加入插件安装队列（${queuedCount} 个），处理完当前弹窗后继续`)
        }
      })()
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && draggingRef.current) {
        resetDrag()
      }
    }

    window.addEventListener('dragenter', handleDragEnter, true)
    window.addEventListener('dragover', handleDragOver, true)
    window.addEventListener('dragleave', handleDragLeave, true)
    window.addEventListener('drop', handleDrop, true)
    window.addEventListener('dragend', resetDrag, true)
    window.addEventListener('blur', resetDrag)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('dragenter', handleDragEnter, true)
      window.removeEventListener('dragover', handleDragOver, true)
      window.removeEventListener('dragleave', handleDragLeave, true)
      window.removeEventListener('drop', handleDrop, true)
      window.removeEventListener('dragend', resetDrag, true)
      window.removeEventListener('blur', resetDrag)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [refresh])

  useLayoutEffect(() => {
    const node = dropOverlayRef.current
    if (!draggingFiles || !node || !SUPPORTS_POPOVER) return
    try {
      if (!node.matches(':popover-open')) node.showPopover()
    } catch { /* Ignore detached or unsupported popover environments. */ }
    return () => {
      try {
        if (node.matches(':popover-open')) node.hidePopover()
      } catch { /* Ignore if already closed. */ }
    }
  }, [draggingFiles])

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

  const manifest = preview?.manifest
  const requestId = preview?.requestId ?? ''
  const isUpdate = Boolean(preview?.existing)
  const title = !preview?.valid ? '无法打开插件包' : isUpdate ? '更新插件' : '安装插件'

  return (
    <>
      {draggingFiles && (
        <div
          ref={dropOverlayRef}
          className="plugin-drop-guide"
          popover={SUPPORTS_POPOVER ? 'manual' : undefined}
          role="status"
          aria-live="polite"
          data-keep-manual-popover="true"
        >
          <div className="plugin-drop-guide-frame">
            <div className="plugin-drop-guide-card">
              <svg className="plugin-drop-guide-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M12 3.75v10.5m0 0-3.75-3.75M12 14.25l3.75-3.75M4.5 15.75v2.5A1.75 1.75 0 0 0 6.25 20h11.5a1.75 1.75 0 0 0 1.75-1.75v-2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <strong>松开即可导入插件包</strong>
              <p className="muted">支持 .fy / .zip 格式 · 松手后将打开安装确认窗口</p>
            </div>
          </div>
        </div>
      )}

      {preview && (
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
                    插件可以为播放器添加新功能并联网工作，请确认该插件包来自官方或可信作者后再安装。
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
                  {preview.error || '所选文件不是有效的 Fy1Sync 插件包。'}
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
      )}
    </>
  )
}
