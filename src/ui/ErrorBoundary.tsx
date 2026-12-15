/**
 * Last line of defence around the tree.
 *
 * A render crash in a player is worse than in most apps: the media elements survive
 * inside the engine, so an unmounted tree leaves audio playing with no controls. Showing
 * a reload panel keeps the user in charge of that.
 */

import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { apiClient } from '../app/apiClient'
import { formatCrashFallbackReport } from '../app/feedbackReport'
import { ErrorText } from './ErrorDetails'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
  feedbackBusy: boolean
  feedbackStatus: string
}

async function tryCopyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (!clipboard || typeof clipboard.writeText !== 'function') return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export class ErrorBoundary extends Component<Props, State> {
  private mounted = false

  override state: State = { error: null, feedbackBusy: false, feedbackStatus: '' }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error, feedbackBusy: false, feedbackStatus: '' }
  }

  override componentDidMount(): void {
    this.mounted = true
  }

  override componentWillUnmount(): void {
    this.mounted = false
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // The console is the only sink here; there is no telemetry endpoint by design.
    console.error('渲染出错', error, info.componentStack)
  }

  private readonly handleReportCrash = async (): Promise<void> => {
    const { error, feedbackBusy } = this.state
    if (!error || feedbackBusy) return
    this.setState({ feedbackBusy: true, feedbackStatus: '' })
    const platform = typeof window !== 'undefined' ? window.streamSyncer?.platform : undefined
    const locale = typeof navigator !== 'undefined' ? navigator.language : undefined
    const report = formatCrashFallbackReport(error, platform, locale)
    try {
      const copied = await tryCopyText(report)
      if (!this.mounted) return
      const result = await apiClient.feature('openFeedbackIssue', { report })
      if (!this.mounted) return
      if (!result.ok) {
        this.setState({
          feedbackStatus: copied
            ? '未能打开 GitHub，脱敏崩溃信息已复制到剪贴板，可手动前往 GitHub 提交'
            : '未能打开 GitHub 反馈页，请刷新后在「设置 → 通用 → 关于」中提交反馈',
        })
        return
      }
      if (result.value.skipped) {
        this.setState({
          feedbackStatus: copied ? '当前为离线模式，脱敏崩溃信息已复制到剪贴板' : '当前为离线模式，反馈链接已就绪',
        })
        return
      }
      this.setState({
        feedbackStatus: copied ? '已打开 GitHub 反馈页，脱敏崩溃信息也已复制到剪贴板' : '已打开 GitHub 反馈页',
      })
    } catch {
      if (this.mounted) {
        this.setState({ feedbackStatus: '未能打开 GitHub 反馈页，请刷新后重试' })
      }
    } finally {
      if (this.mounted) this.setState({ feedbackBusy: false })
    }
  }

  override render(): ReactNode {
    const { error, feedbackBusy, feedbackStatus } = this.state
    if (!error) return this.props.children
    return (
      <div className="crash" role="alert">
        <h1>页面出错了</h1>
        <p className="crash-message"><ErrorText error={error} /></p>
        <p className="crash-hint">
          请先刷新页面。若仍打不开，点击「清除偏好并刷新」，将重置音量、对齐和弹幕等播放器设置。
        </p>
        <div className="crash-actions">
          <button type="button" onClick={() => window.location.reload()}>
            刷新页面
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              try {
                window.localStorage.removeItem('stream-sync.settings.v1')
              } catch {
                // Private mode or a blocked quota. Reloading is still worth trying.
              }
              window.location.reload()
            }}
          >
            清除偏好并刷新
          </button>
          <button
            type="button"
            className="ghost"
            disabled={feedbackBusy}
            onClick={() => void this.handleReportCrash()}
          >
            {feedbackBusy ? '正在打开…' : '在 GitHub 上反馈'}
          </button>
        </div>
        {feedbackStatus && <p className="crash-hint" role="status">{feedbackStatus}</p>}
      </div>
    )
  }
}
