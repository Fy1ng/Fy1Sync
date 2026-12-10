import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient, type ApiResult } from '../../app/apiClient'
import type { OnlineUpdateItemState, OnlineUpdateSourceId, OnlineUpdateState } from '../../../electron/onlineUpdateContracts'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
import { Icon, Sheet } from '../kit'
import { extractPrimaryReleaseNotes, parseInlineNoteTokens, type ReleaseNoteBlock } from './releaseNotes'
import './about.css'

const SOURCE: Record<OnlineUpdateSourceId, string> = { gitcode: 'GitCode', github: 'GitHub' }
const RELEASE_PAGE: Record<OnlineUpdateSourceId, string> = {
  github: 'https://github.com/Fy1ng/Fy1Sync/releases', gitcode: 'https://gitcode.com/Fy1ng/Fy1Sync/releases',
}
type Operation = 'source' | 'check' | 'download-application' | 'apply' | 'read'
type UpdateResult = ApiResult<OnlineUpdateState | { accepted: boolean }>

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}
function formatBytes(bytes: number): string { return `${(bytes / 1_048_576).toFixed(1)} MB` }

function InlineNoteText({ text }: { text: string }): React.ReactNode {
  return parseInlineNoteTokens(text).map((token, index) => {
    if (token.kind === 'bold') return <strong key={index}>{token.text}</strong>
    if (token.kind === 'code') return <code key={index}>{token.text}</code>
    return <span key={index}>{token.text}</span>
  })
}

function ReleaseNoteBlocks({ blocks }: { blocks: readonly ReleaseNoteBlock[] }): React.ReactNode {
  return blocks.map((block, index) => {
    if (block.kind === 'heading') {
      return <h4 key={index} className="startup-update-notes-heading">{block.text}</h4>
    }
    if (block.kind === 'paragraph') {
      return <p key={index} className="startup-update-notes-paragraph"><InlineNoteText text={block.text} /></p>
    }
    return (
      <ul key={index} className="startup-update-notes-list">
        {block.items.map((item, itemIndex) => (
          <li key={itemIndex} className={item.children.length > 0 ? 'is-group' : undefined}>
            <span className="startup-update-notes-item-text"><InlineNoteText text={item.text} /></span>
            {item.children.length > 0 && (
              <ul className="startup-update-notes-sublist">
                {item.children.map((child, childIndex) => (
                  <li key={childIndex}><InlineNoteText text={child} /></li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    )
  })
}

export function StartupUpdatePrompt(): React.ReactNode {
  const [state, setState] = useState<OnlineUpdateState | null>(null)
  useLayoutEffect(() => apiClient.subscribeFeatures(event => {
    if (event.topic === 'startup-update') setState(event.data as OnlineUpdateState)
  }), [])
  if (!state?.application.version) return null
  const close = () => setState(null)
  const noteBlocks = extractPrimaryReleaseNotes(state.application.notes)
  return (
    <Sheet title="发现新版本" onClose={close}>
      <div className="sheet-body startup-update-body">
        <div className="startup-update-versions">
          <div><span>当前版本</span><strong className="num">{state.currentAppVersion}</strong></div>
          <Icon name="forward" />
          <div><span>可用版本</span><strong className="num">{state.application.version}</strong></div>
        </div>
        {noteBlocks.length > 0 && (
          <section className="startup-update-notes" aria-label="主要更新内容">
            <span className="startup-update-notes-label">主要更新内容</span>
            <div className="startup-update-notes-body">
              <ReleaseNoteBlocks blocks={noteBlocks} />
            </div>
          </section>
        )}
        <p className="muted">{state.application.phase === 'incompatible' ? '前往发布页查看更新说明，下载适用于当前系统的版本。'
          : '前往发布页查看更新说明，也可以在设置的关于页下载和安装。'}</p>
        <div className="startup-update-actions">
          <button type="button" className="btn-quiet" onClick={close}>稍后</button>
          <a className="btn-solid" href={RELEASE_PAGE[state.source]} target="_blank" rel="noreferrer" onClick={close}>打开发布页<Icon name="link" /></a>
        </div>
      </div>
    </Sheet>
  )
}

function isDownloading(state: OnlineUpdateState | null): boolean {
  return state?.application.phase === 'downloading'
}
function hasActionableApplication(state: OnlineUpdateState): boolean {
  return state.application.version !== null && ['downloading', 'available', 'ready', 'error'].includes(state.application.phase)
}

export function AppUpdateSettings({ onStartOnboarding }: { onStartOnboarding?: () => void } = {}): React.ReactNode {
  const [state, setState] = useState<OnlineUpdateState | null>(null)
  const [busy, setBusy] = useState<Operation | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')
  const [notice, setNotice] = useState('')
  const lifetime = useRef<object | null>(null)
  const pending = useRef<object | null>(null)
  const cancelPending = useRef<object | null>(null)
  const revision = useRef(0)

  const reread = async (owner: object): Promise<void> => {
    const requestedRevision = ++revision.current
    try {
      const result = await apiClient.feature('getOnlineUpdateState', undefined)
      if (lifetime.current !== owner || requestedRevision !== revision.current) return
      if (result.ok) setState(result.value)
      else setError(current => current || result)
    } catch (caught) {
      if (lifetime.current === owner && requestedRevision === revision.current) setError(current => current || displayError(caught, '读取更新状态失败，请重试'))
    }
  }

  useEffect(() => {
    const owner = {}
    lifetime.current = owner
    const release = apiClient.subscribeFeatures(event => {
      if (lifetime.current !== owner || event.topic !== 'online-update') return
      ++revision.current
      setState(event.data as OnlineUpdateState)
    })
    void reread(owner)
    return () => { lifetime.current = null; pending.current = null; cancelPending.current = null; release() }
  }, [])

  const perform = async (operation: Operation, request: () => Promise<UpdateResult>): Promise<void> => {
    const owner = lifetime.current
    if (!owner || pending.current || cancelPending.current) return
    if (operation !== 'read' && (!state || state.phase === 'checking' || isDownloading(state))) return
    if (state?.phase === 'unconfigured' && (operation === 'source' || operation === 'check' || operation === 'download-application')) return
    const token = {}
    pending.current = token
    const submittedRevision = ++revision.current
    setBusy(operation)
    setError('')
    setNotice('')
    try {
      const result = await request()
      if (lifetime.current !== owner || pending.current !== token) return
      if (!result.ok) {
        setError(result)
        if (operation !== 'read') await reread(owner)
      } else if ('accepted' in result.value) {
        if (!result.value.accepted) setNotice('操作已取消')
      } else if (submittedRevision === revision.current) {
        // A pushed state can be newer than a delayed command response.
        setState(result.value)
      }
    } catch (caught) {
      if (lifetime.current !== owner || pending.current !== token) return
      setError(displayError(caught, '更新操作未能完成，请重新读取状态后重试'))
      if (operation !== 'read') await reread(owner)
    } finally {
      if (pending.current === token) {
        pending.current = null
        if (lifetime.current === owner) setBusy(null)
      }
    }
  }

  const cancel = async (): Promise<void> => {
    const owner = lifetime.current
    if (!owner || cancelPending.current || (!isDownloading(state) && busy !== 'download-application')) return
    const token = {}
    cancelPending.current = token
    const submittedRevision = ++revision.current
    setCancelling(true)
    setError('')
    try {
      const result = await apiClient.feature('cancelOnlineUpdate', undefined)
      if (lifetime.current !== owner || cancelPending.current !== token) return
      if (result.ok) {
        if (submittedRevision === revision.current) setState(result.value)
        if (result.value.phase === 'idle' && result.value.application.phase === 'available') setNotice('已取消下载')
      } else { setError(result); await reread(owner) }
    } catch (caught) {
      if (lifetime.current === owner && cancelPending.current === token) {
        setError(displayError(caught, '取消下载失败，请重新读取状态后重试'))
        await reread(owner)
      }
    } finally {
      if (cancelPending.current === token) {
        cancelPending.current = null
        if (lifetime.current === owner) setCancelling(false)
      }
    }
  }

  const changeSource = (source: string): void => {
    if ((source !== 'github' && source !== 'gitcode') || !state?.availableSources.includes(source) || source === state.source) return
    void perform('source', () => apiClient.feature('setOnlineUpdateSource', { source }))
  }
  const downloading = isDownloading(state) || busy === 'download-application'
  const checking = busy === 'check' || state?.phase === 'checking'
  const disabled = !state || busy !== null || cancelling || checking || downloading
  const networkDisabled = disabled || state?.phase === 'unconfigured'
  const actionable = state ? busy === 'download-application' || hasActionableApplication(state) : false
  const item = state && actionable ? state.application : null
  const total = item?.totalBytes != null && item.totalBytes > 0 ? item.totalBytes : null
  const status = busy === 'source' ? '正在保存来源…' : checking ? '正在检查更新…'
    : state?.phase === 'unconfigured' ? '此版本不支持在线更新' : state?.phase === 'error' ? state.message || '更新未完成'
      : downloading ? '正在下载并校验更新' : item?.phase === 'ready' ? '已下载并校验'
        : actionable ? '有可用更新'
          : state?.application.phase === 'error' ? '更新未完成'
            : state?.application.phase === 'incompatible' ? '在线更新不适用于当前应用'
              : state ? state.checkedAt === null ? '尚未检查更新' : '已是最新版本' : '正在读取更新状态…'
  const consequence = item?.phase === 'ready'
    ? '将结束播放、退出应用并打开安装向导'
    : '下载后需退出应用并打开安装向导'
  const incompatible = state?.application.phase === 'incompatible' ? state.application : null
  const failedApplication = state?.application.phase === 'error'
    ? state.application as OnlineUpdateItemState & { errorDetail?: unknown }
    : null
  const channelError = Boolean(!checking && !downloading && failedApplication)

  return (
    <>
      <dl className="facts about-version-facts">
        <div><dt>应用版本</dt><dd className="num">{state?.currentAppVersion ?? '-'}</dd></div>
        {state?.checkedAt != null && <div><dt>上次检查</dt><dd className="num">{formatTime(state.checkedAt)}</dd></div>}
        <div><dt>许可</dt><dd>GPL-3.0-or-later</dd></div>
      </dl>
      <label className="field-row">
        <span>更新来源</span>
        <select className="text-input" aria-label="更新来源" value={state?.source ?? 'gitcode'} disabled={networkDisabled}
          onChange={event => changeSource(event.target.value)}>
          {(Object.keys(SOURCE) as OnlineUpdateSourceId[]).map(source => <option key={source} value={source}
            disabled={!state?.availableSources.includes(source)}>{SOURCE[source]}</option>)}
        </select>
      </label>
      <section className="about-update" aria-label="应用更新">
        <div className="row-split">
          <p className={`about-status is-${state?.phase === 'error' ? 'error' : item?.phase ?? 'idle'}`} role="status">
            {state?.phase === 'error' && !checking
              ? <ErrorText error={state.errorDetail ?? { message: status }} message={status} /> : status}
          </p>
          <button type="button" className="btn-quiet small" disabled={networkDisabled}
            onClick={() => void perform('check', () => apiClient.feature('checkOnlineUpdate', undefined))}>{checking ? '正在检查…' : '检查更新'}</button>
        </div>
        {actionable && item && <div className="about-update-action">
          <button type="button" className="btn-solid small" disabled={disabled}
            onClick={() => void (item.phase === 'ready'
              ? perform('apply', () => apiClient.feature('applyOnlineUpdate', { kind: 'application' }))
              : perform('download-application', () => apiClient.feature('downloadOnlineUpdate', { kind: 'application' })))}>更新到 {item.version}</button>
          <p className="muted">{consequence}</p>
        </div>}
        {downloading && <div className="about-update-progress">
          <progress aria-label="更新下载进度" max={100}
            value={item?.phase === 'downloading' && total ? Math.min(100, Math.max(0, item.downloadedBytes / total * 100)) : undefined} />
          <span className="num muted">{formatBytes(item?.downloadedBytes ?? 0)}{total ? ` / ${formatBytes(total)}` : ''}</span>
          <button type="button" className="btn-quiet small" disabled={cancelling}
            onClick={() => void cancel()}>{cancelling ? '正在取消…' : '取消下载'}</button>
        </div>}
        {failedApplication && (() => {
          const summary = `完整应用更新失败：${failedApplication.message || '请重试'}`
          return <p className="form-error" role="alert">
            <ErrorText error={failedApplication.errorDetail ?? { message: summary }} message={summary} />
          </p>
        })()}
        {(state?.phase === 'unconfigured' || (!checking && state?.phase === 'error') || channelError || incompatible) && <p className="muted">
          {incompatible && <>{incompatible.message || '此更新不适用于当前应用'} </>}
          <a href={RELEASE_PAGE[state?.source ?? 'gitcode']} target="_blank" rel="noreferrer">从发布页下载完整应用</a>
        </p>}
        {item?.notes && <details className="about-notes">
          <summary>更新说明</summary>
          <pre>{item.notes}</pre>
        </details>}
      </section>
      {notice && <p className="muted" role="status">{notice}</p>}
      {error && <div className="about-update-error">
        <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>
        <button type="button" className="btn-quiet small" disabled={busy !== null || cancelling}
          onClick={() => void perform('read', () => apiClient.feature('getOnlineUpdateState', undefined))}>重新读取状态</button>
      </div>}
      {onStartOnboarding && (
        <div className="row-split">
          <span className="muted">交互式功能教学</span>
          <button type="button" className="btn-quiet small" onClick={onStartOnboarding}>
            重新查看新手引导
          </button>
        </div>
      )}
    </>
  )
}
