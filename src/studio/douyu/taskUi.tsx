import type { FormEvent, ReactNode } from 'react'
import { Icon } from '../kit'
import { ErrorText } from '../../ui/ErrorDetails'
import type { Lane } from './taskActions'

/** Progress, outcome or failure for a pane or a task row. */
export function LaneLine({ lane, onDismiss }: { lane: Lane; onDismiss?: () => void }): ReactNode {
  if (lane.error) return <p className="form-error" role="alert">
    <ErrorText error={lane.errorDetail ?? lane.error} message={lane.error} />
    {onDismiss && <button type="button" className="btn-quiet small" aria-label="关闭提示" title="关闭提示" onClick={onDismiss}><Icon name="close" /></button>}
  </p>
  if (lane.pending || lane.notice) return <p className="lane" role="status">{lane.pending || lane.notice}</p>
  return null
}

export function TaskFormButtons({ disabled, onCancel }: { disabled: boolean; onCancel: () => void }): ReactNode {
  return <div className="row-end">
    <button type="button" className="btn-quiet" onClick={onCancel}>取消</button>
    <button type="submit" className="btn-solid" disabled={disabled}>添加并启动</button>
    <button type="submit" className="btn-quiet" value="add-only" disabled={disabled}>仅添加</button>
  </div>
}

export function startsOnSubmit(event: FormEvent<HTMLFormElement>): boolean {
  event.preventDefault()
  return (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') !== 'add-only'
}
