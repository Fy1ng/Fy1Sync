import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { displayError, errorDetails, errorMessage, shouldShowErrorDetails, type DisplayError, type ErrorDetails as ErrorFields } from '../core/errorDetails'
import { useFeedbackEntry } from './feedbackEntry'
import './errorDetails.css'

function useErrorDetailsDisclosure(error: unknown, summary?: string, onOpenChange?: (open: boolean) => void, controlledOpen?: boolean) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<DisplayError | null>(null)
  const mountedRef = useRef(true)
  const copyGenerationRef = useRef(0)
  const id = useId()
  const fields = errorDetails(error)
  const visible = shouldShowErrorDetails(error, fields, summary)
  const content = visible ? JSON.stringify(fields, null, 2) : ''
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      copyGenerationRef.current += 1
    }
  }, [])
  useEffect(() => {
    copyGenerationRef.current += 1
    setCopied(false)
    setCopyError(null)
  }, [open, content])
  const toggle = () => {
    const next = !open
    copyGenerationRef.current += 1
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
    setCopied(false)
    setCopyError(null)
  }
  const copy = () => {
    const generation = ++copyGenerationRef.current
    void Promise.resolve().then(() => navigator.clipboard.writeText(content)).then(() => {
      if (!mountedRef.current || copyGenerationRef.current !== generation) return
      setCopied(true)
      setCopyError(null)
    }, caught => {
      if (!mountedRef.current || copyGenerationRef.current !== generation) return
      setCopied(false)
      setCopyError(displayError(caught, '复制失败，可选择下方内容手动复制'))
    })
  }
  return { visible, open, copied, copyError, id, content, fields, toggle, copy }
}

function ErrorDetailsPanel({ id, copied, copyError, content, summary, fields, onCopy }: {
  id: string
  copied: boolean
  copyError: DisplayError | null
  content: string
  summary?: string
  fields: ErrorFields
  onCopy: () => void
}): React.ReactNode {
  const openFeedback = useFeedbackEntry()
  return <span id={id} className="error-details-panel" role="region" aria-label="原始错误信息" onClick={event => event.stopPropagation()}>
    <span className="error-details-toolbar">
      <span>认证信息已脱敏</span>
      <span className="error-details-toolbar-actions">
        {openFeedback && (
          <button type="button" onClick={() => openFeedback({ summary, detail: fields })}>
            反馈此问题
          </button>
        )}
        <button type="button" onClick={onCopy}>{copied ? '已复制' : '复制错误信息'}</button>
      </span>
    </span>
    {copyError && <span role="alert"><ErrorText error={copyError} /></span>}
    <code className="error-details-code" tabIndex={0}>{content}</code>
  </span>
}

/** Each error owns its fields, so concurrent operations with the same summary cannot be confused. */
export function ErrorDetailsButton({ error, summary, label = '查看原始错误', onOpenChange, open }: {
  error: unknown
  summary?: string
  label?: string
  onOpenChange?: (open: boolean) => void
  open?: boolean
}): React.ReactNode {
  const state = useErrorDetailsDisclosure(error, summary, onOpenChange, open)
  if (!state.visible) return null
  return <span className="error-details" onClick={event => event.stopPropagation()}>
    <button type="button" className="error-details-toggle" aria-expanded={state.open} aria-controls={state.id} onClick={state.toggle}>
      {state.open ? '收起原始错误' : label}
    </button>
    {state.open && <ErrorDetailsPanel id={state.id} copied={state.copied} copyError={state.copyError} content={state.content} summary={summary} fields={state.fields} onCopy={state.copy} />}
  </span>
}

/**
 * Single horizontal row for quick-fix buttons plus optional raw-error toggle.
 * Every button stays on one horizontal line while the expanded diagnostic panel renders underneath.
 */
export function ErrorActionRow({ error, summary, children }: { error?: unknown; summary?: string; children?: React.ReactNode }): React.ReactNode {
  const state = useErrorDetailsDisclosure(error, summary)
  const hasActions = Boolean(children) || state.visible
  if (!hasActions) return null
  return <>
    <span className="error-action-row" onClick={event => event.stopPropagation()}>
      {children}
      {state.visible && (
        <button type="button" className="error-details-toggle" aria-expanded={state.open} aria-controls={state.id} onClick={state.toggle}>
          {state.open ? '收起原始错误' : '查看原始错误'}
        </button>
      )}
    </span>
    {state.visible && state.open && <ErrorDetailsPanel id={state.id} copied={state.copied} copyError={state.copyError} content={state.content} summary={summary} fields={state.fields} onCopy={state.copy} />}
  </>
}

/** Phrasing content: safe inside existing paragraphs, inline status rows and toast text. */
export function ErrorText({ error, message, summary }: { error: unknown; message?: React.ReactNode; summary?: string }): React.ReactNode {
  const textSummary = summary ?? (typeof message === 'string' ? message : undefined)
  return <>{message ?? errorMessage(error)} <ErrorDetailsButton error={error} summary={textSummary} /></>
}

export interface ErrorSetter {
  (update: (previous: string) => unknown): void
  (value: unknown): void
}
/** Preserve existing summary-string state while retaining the complete failure beside it. */
export function useErrorState(initial: string | null = ''): [string, ErrorSetter, ErrorFields | null] {
  const [state, setState] = useState<DisplayError | null>(() => initial ? displayError(initial) : null)
  const update = useCallback((next: unknown) => {
    setState(previous => {
      const value = typeof next === 'function' ? (next as (previous: string) => unknown)(previous?.message ?? '') : next
      if (value === null || value === undefined || value === '') return null
      if (typeof next === 'function' && value === previous?.message) return previous
      return displayError(value)
    })
  }, [])
  return [state?.message ?? '', update, state?.detail ?? null]
}
