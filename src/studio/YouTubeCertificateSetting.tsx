import { useEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { InlineConfirm } from './InlineConfirm'

export function YouTubeCertificateSetting(): React.ReactNode {
  const [subject, setSubject] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const revision = useRef(0)

  useEffect(() => {
    const refresh = async () => {
      if (pending.current) return
      const id = ++revision.current
      const result = await apiClient.youtubeCertificate('get')
      if (id !== revision.current) return
      if (result.ok) { setSubject(result.value.subject); setError('') }
      else setError(result.message)
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => { revision.current++; window.removeEventListener('focus', refresh) }
  }, [])

  const change = async (action: 'choose' | 'remove') => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    const id = ++revision.current
    try {
      const result = await apiClient.youtubeCertificate(action)
      if (id !== revision.current) return
      if (result.ok) { setSubject(result.value.subject); setError('') }
      else setError(result.message)
    } finally {
      pending.current = false
      if (id === revision.current) setBusy(false)
    }
  }

  return <section className="field-stack" aria-label="YouTube CA 证书">
    <span>YouTube CA 证书</span>
    <span className="muted" aria-live="polite">{subject ?? (subject === null ? '未配置' : error ? '' : '正在读取…')}</span>
    <span className="muted">选择用于 YouTube 取流和播放的 CA 公共证书（PEM 或 DER）。更改后请重新启动 Fy1Sync。</span>
    <div className="row-end">
      <button type="button" className="btn-quiet small" disabled={busy} onClick={() => void change('choose')}>{subject ? '更换证书' : '选择证书'}</button>
      {(subject || (subject === undefined && error)) && <InlineConfirm label="移除证书" confirmLabel="确认移除" disabled={busy} onConfirm={() => change('remove')} />}
    </div>
    {error && <p className="note-warn" role="alert">{error}</p>}
  </section>
}
