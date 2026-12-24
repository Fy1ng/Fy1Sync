import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import {
  formatFeedbackPlatformOs,
  formatFeedbackReport,
  formatFeedbackVersion,
  pickSafeRendererSettings,
} from '../../app/feedbackReport'
import { useSession, useSessionSnapshot } from '../../app/SessionContext'
import type { FeedbackContext } from '../../../electron/feedbackContracts'
import { displayError } from '../../core/errorDetails'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { FeedbackEntryProvider, type FeedbackTrigger } from '../../ui/feedbackEntry'
import { Icon } from '../kit'
import { prefersReducedMotion } from '../motion'
import './about.css'

type FeedbackAction = 'github' | 'copy' | 'save' | 'open-log'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean'
}

function isValidFeedbackContext(raw: unknown): raw is FeedbackContext {
  if (!isRecord(raw)) return false
  if (raw.schemaVersion !== 1 || typeof raw.generatedAt !== 'number') return false
  const app = raw.app
  const decoder = raw.decoder
  const network = raw.network
  const login = raw.login
  const log = raw.log
  if (
    !isRecord(app)
    || !isNullableString(app.version)
    || !isNullableString(app.electron)
    || !isNullableString(app.node)
    || !isNullableString(app.osRelease)
    || typeof app.packaged !== 'boolean'
    || typeof app.platform !== 'string'
    || typeof app.arch !== 'string'
  ) return false
  if (
    !isRecord(decoder)
    || typeof decoder.mode !== 'string'
    || !(decoder.directComposition === null || decoder.directComposition === 'auto' || decoder.directComposition === 'disabled')
    || typeof decoder.hardwareAccelerationDisabled !== 'boolean'
    || !isNullableString(decoder.hardwareAccelerationReason)
  ) return false
  if (
    !isRecord(network)
    || typeof network.domesticRouting !== 'string'
    || typeof network.mediaRouting !== 'string'
    || typeof network.systemProxyType !== 'string'
    || typeof network.hasCustomProxy !== 'boolean'
    || typeof network.hasPlatformProxy !== 'boolean'
  ) return false
  if (
    !isRecord(login)
    || !isNullableBoolean(login.douyu)
    || !isNullableBoolean(login.bilibili)
    || !isNullableBoolean(login.huya)
    || !isNullableBoolean(login.douyin)
    || !isNullableBoolean(login.youtube)
    || !isNullableBoolean(login.twitch)
  ) return false
  if (
    !isRecord(log)
    || typeof log.available !== 'boolean'
    || typeof log.text !== 'string'
    || typeof log.truncated !== 'boolean'
    || typeof log.lineCount !== 'number'
  ) return false
  return true
}

async function tryWriteClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (!clipboard || typeof clipboard.writeText !== 'function') return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function FeedbackReport({
  trigger = null,
  onClearTrigger,
  scrollToken = 0,
  onScrollConsumed,
}: {
  trigger?: FeedbackTrigger | null
  onClearTrigger?: () => void
  scrollToken?: number
  onScrollConsumed?: () => void
} = {}): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const includeLogId = useId()
  const sectionRef = useRef<HTMLElement | null>(null)
  const [context, setContext] = useState<FeedbackContext | null>(null)
  const [playbackSnapshot, setPlaybackSnapshot] = useState<unknown>(null)
  const [includeLog, setIncludeLog] = useState(true)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<FeedbackAction | null>(null)
  const [notice, setNotice] = useState('')
  const [loadError, setLoadError, loadErrorDetail] = useErrorState('')
  const [actionError, setActionError, actionErrorDetail] = useErrorState('')
  const mountedRef = useRef(true)
  const generationRef = useRef(0)
  const actionPendingRef = useRef(false)
  const sessionRef = useRef(session)
  sessionRef.current = session

  const loadContext = useCallback(async () => {
    const generation = ++generationRef.current
    setLoading(true)
    setLoadError('')
    try {
      const result = await apiClient.feature('getFeedbackContext', undefined)
      if (!mountedRef.current || generationRef.current !== generation) return
      if (!result.ok) {
        setLoadError(result)
        return
      }
      if (!isValidFeedbackContext(result.value)) {
        setLoadError('诊断内容格式异常，请重试')
        return
      }
      setContext(result.value)
      setPlaybackSnapshot(sessionRef.current.exportPlaybackDiagnostics())
    } catch (caught) {
      if (mountedRef.current && generationRef.current === generation) {
        setLoadError(displayError(caught, '诊断内容生成失败，请重试'))
      }
    } finally {
      if (mountedRef.current && generationRef.current === generation) {
        setLoading(false)
      }
    }
  }, [setLoadError])

  useEffect(() => {
    mountedRef.current = true
    void loadContext()
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      actionPendingRef.current = false
    }
  }, [loadContext])

  const onScrollConsumedRef = useRef(onScrollConsumed)
  onScrollConsumedRef.current = onScrollConsumed

  useEffect(() => {
    if (scrollToken <= 0) return
    const node = sectionRef.current
    if (!node) return
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' })
    }
    onScrollConsumedRef.current?.()
  }, [scrollToken])

  const locale = typeof navigator !== 'undefined' && typeof navigator.language === 'string' ? navigator.language : ''

  const reportText = useMemo(() => {
    if (!context) return ''
    return formatFeedbackReport({
      context,
      playback: playbackSnapshot,
      settings: pickSafeRendererSettings(settings),
      includeLog,
      locale,
      trigger,
    })
  }, [context, playbackSnapshot, settings, includeLog, locale, trigger])

  const hasReport = Boolean(context && reportText)
  const actionDisabled = !hasReport || loading || busy !== null

  const handleOpenGitHub = async (): Promise<void> => {
    if (!context || !reportText || actionPendingRef.current || loading) return
    actionPendingRef.current = true
    setBusy('github')
    setNotice('')
    setActionError('')
    const text = reportText
    const version = formatFeedbackVersion(context.app)
    const os = formatFeedbackPlatformOs(context.app)
    try {
      const copied = await tryWriteClipboard(text)
      if (!mountedRef.current) return
      const result = await apiClient.feature('openFeedbackIssue', { report: text, version, os })
      if (!mountedRef.current) return
      if (!result.ok) {
        setActionError(result)
        if (copied) setNotice('完整内容已复制到剪贴板，可手动前往 GitHub 提交')
        return
      }
      if (result.value.skipped) {
        setNotice(copied ? '当前为离线模式，反馈链接已就绪，完整内容已复制到剪贴板' : '当前为离线模式，反馈链接已就绪')
        return
      }
      if (result.value.truncated) {
        const scope = result.value.truncationKind === 'summary' ? '链接中仅保留部分摘要' : '链接中已保留最新部分'
        setNotice(
          copied
            ? `已打开 GitHub 反馈页（${scope}，完整内容已复制到剪贴板，可直接粘贴补充）`
            : `已打开 GitHub 反馈页（${scope}；未能自动复制，请点「复制反馈内容」手动补充）`,
        )
        return
      }
      setNotice(copied ? '已打开 GitHub 反馈页，完整内容已复制到剪贴板' : '已打开 GitHub 反馈页')
    } catch (caught) {
      if (mountedRef.current) {
        setActionError(displayError(caught, '打开 GitHub 反馈页失败，请重试'))
      }
    } finally {
      actionPendingRef.current = false
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleCopy = async (): Promise<void> => {
    if (!reportText || actionPendingRef.current || loading) return
    actionPendingRef.current = true
    setBusy('copy')
    setNotice('')
    setActionError('')
    try {
      const copied = await tryWriteClipboard(reportText)
      if (!mountedRef.current) return
      if (copied) {
        setNotice('反馈内容已复制到剪贴板')
      } else {
        setActionError('未能写入剪贴板，请直接选中预览框内容或保存为文本文件')
      }
    } finally {
      actionPendingRef.current = false
      if (mountedRef.current) setBusy(null)
    }
  }

  const handleSave = (): void => {
    if (!reportText || actionPendingRef.current || loading) return
    actionPendingRef.current = true
    setBusy('save')
    setNotice('')
    setActionError('')
    let url: string | undefined
    try {
      const blob = new Blob([reportText], { type: 'text/plain;charset=utf-8' })
      url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'Fy1Sync-feedback.txt'
      link.click()
      setNotice('反馈内容已保存为文本文件')
    } catch (caught) {
      setActionError(displayError(caught, '保存文本文件失败，请重试'))
    } finally {
      if (url) URL.revokeObjectURL(url)
      actionPendingRef.current = false
      setBusy(null)
    }
  }

  const handleOpenLogFolder = async (): Promise<void> => {
    if (actionPendingRef.current) return
    actionPendingRef.current = true
    setBusy('open-log')
    setNotice('')
    setActionError('')
    try {
      const result = await apiClient.feature('openFeedbackLogFolder', undefined)
      if (!mountedRef.current) return
      if (!result.ok) {
        setActionError(result.code === 'not-available'
          ? { message: '尚未找到本地日志文件，或暂时无法打开日志目录', detail: result.detail }
          : result)
      } else {
        setNotice(result.value.target === 'file' ? '已在文件管理器中定位本地日志文件' : '已打开本地日志文件夹')
      }
    } catch (caught) {
      if (mountedRef.current) {
        setActionError(displayError(caught, '打开本地日志文件失败，请重试'))
      }
    } finally {
      actionPendingRef.current = false
      if (mountedRef.current) setBusy(null)
    }
  }

  return (
    <FeedbackEntryProvider onOpenFeedback={null}>
      <section ref={sectionRef} className="about-feedback" aria-label="反馈问题">
        <p className="muted about-feedback-hint">
          发送、复制或保存的就是下方内容。登录凭据、代理地址、直播间链接与本机路径已自动隐藏；想先删改可保存为文件再编辑。
        </p>
        {trigger && (trigger.summary || trigger.detail || trigger.telemetrySummary) && (
          <div className="about-feedback-trigger" role="status">
            <span className="about-feedback-trigger-text">
              <Icon name="check" />
              <span>
                {trigger.telemetrySummary
                  ? '已附带当前播放统计信息（已脱敏）'
                  : '已附带刚才触发的报错信息（已脱敏）'}
              </span>
            </span>
            {onClearTrigger && (
              <button type="button" className="btn-quiet small" disabled={busy !== null} onClick={onClearTrigger}>
                移除
              </button>
            )}
          </div>
        )}
      <div className="about-feedback-controls">
        <label className="about-feedback-check" htmlFor={includeLogId}>
          <input
            id={includeLogId}
            type="checkbox"
            checked={includeLog}
            disabled={busy !== null}
            onChange={event => {
              setIncludeLog(event.target.checked)
              setNotice('')
              setActionError('')
            }}
          />
          <span>附上最近日志</span>
        </label>
        <button
          type="button"
          className="btn-quiet small"
          disabled={loading || busy !== null}
          onClick={() => {
            setNotice('')
            setActionError('')
            void loadContext()
          }}
        >
          {loading ? '正在刷新…' : '刷新'}
        </button>
      </div>
      {loadError && !context ? (
        <div className="about-update-error">
          <p className="form-error" role="alert">
            <ErrorText error={loadErrorDetail ?? loadError} message={loadError} />
          </p>
          <button type="button" className="btn-quiet small" disabled={loading || busy !== null} onClick={() => void loadContext()}>
            重试
          </button>
        </div>
      ) : loading && !context ? (
        <p className="muted about-feedback-loading" role="status">正在生成脱敏诊断内容…</p>
      ) : (
        <pre className="about-feedback-preview" tabIndex={0} aria-label="反馈内容预览">{reportText}</pre>
      )}
      {loadError && context && (
        <p className="form-error" role="alert">
          <ErrorText error={loadErrorDetail ?? loadError} message={loadError} />
        </p>
      )}
      <div className="about-feedback-actions">
        <button
          type="button"
          className="btn-solid small"
          disabled={actionDisabled}
          onClick={() => void handleOpenGitHub()}
        >
          {busy === 'github' ? '正在打开…' : '在 GitHub 上反馈'}
          {busy !== 'github' && <Icon name="link" />}
        </button>
        <button
          type="button"
          className="btn-quiet small"
          disabled={actionDisabled}
          onClick={() => void handleCopy()}
        >
          {busy === 'copy' ? '正在复制…' : '复制反馈内容'}
        </button>
        <button
          type="button"
          className="btn-quiet small"
          disabled={actionDisabled}
          onClick={handleSave}
        >
          保存为文本文件
        </button>
        <button
          type="button"
          className="btn-quiet small"
          disabled={busy !== null}
          onClick={() => void handleOpenLogFolder()}
        >
          {busy === 'open-log' ? '正在打开…' : '打开日志文件'}
        </button>
      </div>
      {notice && <p className="muted" role="status">{notice}</p>}
      {actionError && (
        <p className="form-error" role="alert">
          <ErrorText error={actionErrorDetail ?? actionError} message={actionError} />
        </p>
      )}
      </section>
    </FeedbackEntryProvider>
  )
}
