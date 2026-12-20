import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  pluginId: string
  generation: number
  label?: string
  fallback?: ReactNode
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Isolates React render errors thrown by external plugin UI slots. */
export class PluginErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidUpdate(prevProps: Props): void {
    if (prevProps.pluginId !== this.props.pluginId || prevProps.generation !== this.props.generation) {
      if (this.state.error !== null) this.setState({ error: null })
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[plugin-ui:${this.props.pluginId}]`, error, info.componentStack)
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    if (this.props.fallback !== undefined) return this.props.fallback
    return (
      <div className="plugin-slot-error" role="alert">
        <p className="form-error">
          插件界面「{this.props.label ?? this.props.pluginId}」渲染出错：{this.state.error.message || '未知错误'}
        </p>
        <button type="button" className="btn-quiet small" onClick={() => this.setState({ error: null })}>
          重试渲染
        </button>
      </div>
    )
  }
}
