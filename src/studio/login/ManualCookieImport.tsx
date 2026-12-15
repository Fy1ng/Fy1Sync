import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { remember, remembered } from '../../app/remembered'
import { Sheet } from '../kit'
import type { LoginPlatform, LoginStatus } from '../../../electron/cookies'
import { IMPORT_PLATFORM_NAMES, type BrowserImportOutcome, type DouyuImportTarget,
  type ManualCookieFormat, type ManualCookieImportPreview } from '../../../electron/browserImportContracts'
import type { DouyuAccountSummary } from '../../../server/douyu/types'
import { AccountAvatar, hasOfficialYoutubeLogin, refreshAccounts } from './BrowserLoginImport'

const MAX_MANUAL_COOKIE_BYTES = 1024 * 1024
const FORMAT_LABELS: Record<ManualCookieFormat, string> = {
  header: 'Cookie 请求头',
  json: 'JSON',
  netscape: 'Netscape cookies.txt',
}

export interface ManualCookieImportRequest {
  id: string
  platform: LoginPlatform
  accountId?: string
}

export function ManualCookieImportDialog({ request, onImported, onClose }: {
  request: ManualCookieImportRequest
  onImported?: (platform: LoginPlatform) => void
  onClose: () => void
}): React.ReactNode {
  const { platform } = request
  const platformName = IMPORT_PLATFORM_NAMES[platform]
  const [rawText, setRawText] = useState('')
  const [phase, setPhase] = useState<'input' | 'verifying' | 'preview' | 'importing' | 'result'>('input')
  const [preview, setPreview] = useState<ManualCookieImportPreview | null>(null)
  const [confirmed, setConfirmed] = useState(true)
  const [confirmYoutube, setConfirmYoutube] = useState(false)
  const [youtubeKeepalive, setYoutubeKeepalive] = useState(false)
  const [youtubeOfficialLogin, setYoutubeOfficialLogin] = useState(() =>
    platform === 'youtube' && hasOfficialYoutubeLogin(remembered<LoginStatus>('login-status')))
  const [sourceFileName, setSourceFileName] = useState('')
  const [error, setError] = useState('')
  const [outcomes, setOutcomes] = useState<BrowserImportOutcome[]>([])
  const [douyuAccounts, setDouyuAccounts] = useState<DouyuAccountSummary[]>([])
  const [douyuTarget, setDouyuTarget] = useState(request.accountId ?? 'auto')
  const [stopRequested, setStopRequested] = useState(false)

  const live = useRef(true)
  const pending = useRef(false)
  const cancelling = useRef(false)
  const previewRef = useRef<ManualCookieImportPreview | null>(null)
  const activeRequestIdRef = useRef<string | null>(null)
  const fileSecretRef = useRef('')
  const contentRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const youtubeCheckboxRef = useRef<HTMLInputElement | null>(null)
  const cancelYoutubeConfirmRef = useRef<HTMLButtonElement | null>(null)
  const restoreYoutubeFocusRef = useRef(false)

  const clearLocalSecrets = (): void => {
    fileSecretRef.current = ''
    setRawText('')
    setSourceFileName('')
  }

  const readYoutubeOfficialLogin = async (): Promise<boolean> => {
    if (platform !== 'youtube') return false
    try {
      const result = await apiClient.loginStatus()
      if (result.ok && result.value?.youtube) {
        remember('login-status', result.value)
        const official = hasOfficialYoutubeLogin(result.value)
        if (live.current) setYoutubeOfficialLogin(official)
        return official
      }
    } catch { /* Fall back to last remembered login status. */ }
    const rememberedOfficial = hasOfficialYoutubeLogin(remembered<LoginStatus>('login-status'))
    if (live.current) setYoutubeOfficialLogin(rememberedOfficial)
    return rememberedOfficial
  }

  useEffect(() => {
    live.current = true
    void readYoutubeOfficialLogin()
    if (platform === 'douyu') {
      void apiClient.listDouyuAccounts().then(result => {
        if (live.current && result.ok) setDouyuAccounts(result.value.accounts)
      })
    }
    return () => {
      live.current = false
      fileSecretRef.current = ''
      if (activeRequestIdRef.current) void apiClient.cancelBrowserImport(activeRequestIdRef.current)
      if (previewRef.current) void apiClient.cancelBrowserImport(previewRef.current.id)
    }
  }, [platform])

  useLayoutEffect(() => {
    if (confirmYoutube) {
      cancelYoutubeConfirmRef.current?.focus()
    } else if (restoreYoutubeFocusRef.current) {
      restoreYoutubeFocusRef.current = false
      youtubeCheckboxRef.current?.focus()
    }
  }, [confirmYoutube])

  useEffect(() => {
    if (!confirmYoutube) return
    const dialog = contentRef.current?.closest('dialog')
    const dismiss = (event: Event): void => {
      event.preventDefault()
      event.stopPropagation()
      restoreYoutubeFocusRef.current = true
      setConfirmYoutube(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') dismiss(event)
    }
    dialog?.addEventListener('keydown', onKey, true)
    dialog?.addEventListener('cancel', dismiss)
    return () => {
      dialog?.removeEventListener('keydown', onKey, true)
      dialog?.removeEventListener('cancel', dismiss)
    }
  }, [confirmYoutube])

  const resetPreview = (): void => {
    if (previewRef.current) {
      void apiClient.cancelBrowserImport(previewRef.current.id)
      previewRef.current = null
    }
    setPreview(null)
    setConfirmYoutube(false)
    setYoutubeKeepalive(false)
    setOutcomes([])
    setPhase('input')
  }

  const verify = async (content: string, fromFile?: string): Promise<void> => {
    if (pending.current) return
    const encodedSize = new TextEncoder().encode(content).byteLength
    if (encodedSize > MAX_MANUAL_COOKIE_BYTES) {
      setError('导入内容过大（上限 1 MB），请仅导出对应平台的 Cookie 后重试')
      return
    }
    if (!content.trim()) {
      setError(fromFile ? '所选文件内容为空，请选择有效的 Cookie 文件' : '请先粘贴 Cookie 内容或选择本地文件')
      return
    }
    if (previewRef.current) {
      void apiClient.cancelBrowserImport(previewRef.current.id)
      previewRef.current = null
      setPreview(null)
    }
    pending.current = true
    const verifyRequestId = crypto.randomUUID()
    activeRequestIdRef.current = verifyRequestId
    setPhase('verifying')
    setError('')
    setConfirmYoutube(false)
    setYoutubeKeepalive(false)
    setOutcomes([])
    if (fromFile) {
      setSourceFileName(fromFile)
      fileSecretRef.current = content
    }
    try {
      const [result, officialYoutube] = await Promise.all([
        apiClient.previewManualCookies({ requestId: verifyRequestId, platform, rawText: content }),
        readYoutubeOfficialLogin(),
      ])
      if (!live.current) {
        if (result.ok) void apiClient.cancelBrowserImport(result.value.id)
        return
      }
      if (!result.ok) {
        setError(result.message)
        setPhase('input')
        return
      }
      previewRef.current = result.value
      setPreview(result.value)
      setConfirmed(!(platform === 'youtube' && officialYoutube))
      setPhase('preview')
    } catch {
      if (live.current) {
        setError('验证 Cookie 失败，请检查网络后重试')
        setPhase('input')
      }
    } finally {
      if (activeRequestIdRef.current === verifyRequestId) activeRequestIdRef.current = null
      pending.current = false
    }
  }

  const handleFileSelected = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || pending.current) return
    if (previewRef.current) resetPreview()
    setError('')
    setSourceFileName(file.name)
    fileSecretRef.current = ''
    if (file.size > MAX_MANUAL_COOKIE_BYTES) {
      setError('导入文件过大（上限 1 MB），请仅导出对应平台的 Cookie 后重试')
      return
    }
    let content: string
    try {
      content = await file.text()
    } catch {
      setError('读取所选 Cookie 文件失败，请检查文件权限或改用粘贴方式导入')
      return
    }
    if (!live.current) return
    if (new TextEncoder().encode(content).byteLength > MAX_MANUAL_COOKIE_BYTES) {
      setError('导入文件过大（上限 1 MB），请仅导出对应平台的 Cookie 后重试')
      return
    }
    if (!content.trim()) {
      setError('所选文件内容为空，请选择有效的 Cookie 文件')
      return
    }
    void verify(content, file.name)
  }

  const apply = async (): Promise<void> => {
    if (pending.current || !preview || !confirmed) return
    pending.current = true
    cancelling.current = false
    setStopRequested(false)
    setPhase('importing')
    setError('')
    setConfirmYoutube(false)
    const target: DouyuImportTarget = douyuTarget === 'auto'
      ? { kind: 'auto' }
      : douyuTarget === 'new'
        ? { kind: 'new' }
        : { kind: 'existing', accountId: douyuTarget }
    let savedOutcomes: BrowserImportOutcome[] | undefined
    try {
      const result = await apiClient.importBrowserLogins({
        previewId: preview.id,
        accountIds: [preview.account.id],
        ...(platform === 'douyu' ? { douyuTarget: target } : {}),
        ...(platform === 'youtube' && youtubeKeepalive && !preview.account.youtubeBoundSession ? { youtubeKeepalive: true } : {}),
      })
      if (result.ok) {
        savedOutcomes = result.value.outcomes
      } else if (live.current) {
        if (result.code === 'browser-import-preview-expired') {
          resetPreview()
          setError(result.message)
        } else {
          setError(result.message)
          setPhase('preview')
        }
      }
    } catch {
      if (live.current) {
        setError('导入账号失败，请重试')
        setPhase('preview')
      }
    } finally {
      pending.current = false
    }
    if (!savedOutcomes) return
    const refreshedDouyu = await refreshAccounts(savedOutcomes)
    const matched = savedOutcomes.find(outcome => outcome.imported && outcome.platform === platform)
    if (matched) {
      void Promise.resolve().then(() => onImported?.(matched.platform)).catch(() => { /* Keep saved import result intact. */ })
    }
    if (live.current) {
      if (refreshedDouyu) setDouyuAccounts(refreshedDouyu)
      previewRef.current = null
      setPreview(null)
      const allImported = savedOutcomes.length > 0 && savedOutcomes.every(outcome => outcome.imported)
      if (allImported) clearLocalSecrets()
      setOutcomes(savedOutcomes)
      setPhase('result')
    }
  }

  const close = (): void => {
    if (phase !== 'importing') {
      clearLocalSecrets()
      onClose()
      return
    }
    if (cancelling.current) return
    cancelling.current = true
    setStopRequested(true)
    setError('')
    void apiClient.cancelBrowserImport(previewRef.current?.id ?? request.id).then(result => {
      if (live.current && !result.ok) {
        setError(result.message)
        cancelling.current = false
        setStopRequested(false)
      }
    }).catch(() => {
      if (live.current) {
        setError('停止导入失败，请重试')
        cancelling.current = false
        setStopRequested(false)
      }
    })
  }

  useEffect(() => {
    if (phase !== 'importing') return
    const dialog = contentRef.current?.closest('dialog')
    const cancel = (event: Event): void => { event.preventDefault(); close() }
    dialog?.addEventListener('cancel', cancel)
    return () => dialog?.removeEventListener('cancel', cancel)
  }, [phase])

  const busy = phase === 'verifying' || phase === 'importing'
  const showInputArea = phase === 'input' || phase === 'verifying'
  const canVerifyCurrentSource = Boolean(rawText.trim() || fileSecretRef.current.trim())
  const hasFailedOutcome = outcomes.some(outcome => !outcome.imported)
  const needsYoutubeWarning = platform === 'youtube' && youtubeOfficialLogin
  const title = `导入 ${platformName} Cookie`

  return <Sheet title={title} onClose={close}>
    <div className="browser-import-dialog" ref={contentRef}>
      <p className="browser-import-notice">
        支持粘贴浏览器 Cookie 请求头、扩展导出的 JSON 或 Netscape cookies.txt，也可直接选择本地文件（上限 1 MB）。Cookie 仅在本地主进程校验与保存。
      </p>
      {platform === 'douyin' && phase !== 'result' && (
        <p className="note-warn" role="note">仅导入 Cookie 无法补全弹幕发送所需的设备签名授权，需通过应用内登录补全</p>
      )}
      {platform === 'youtube' && phase !== 'result' && (
        <p className="note-warn" role="note">
          {youtubeOfficialLogin
            ? '检测到已有 YouTube 独立窗口登录态，不建议使用手动导入 Cookie 覆盖。手动导出的 Cookie 默认不会自动续期，且易受原浏览器后台轮换影响而失效。'
            : <>直接从日常浏览器导出的 YouTube Cookie 会因后台轮换凭据而快速失效。建议优先在账号设置中点击 YouTube「登录」使用独立窗口登录；若需手动导入，请在无痕/隐私窗口登录 YouTube 后访问{' '}
              <a
                className="browser-import-inline-link"
                href="https://www.youtube.com/robots.txt"
                target="_blank"
                rel="noopener noreferrer"
              >
                https://www.youtube.com/robots.txt
              </a>
              {' '}导出 Cookie 并立即关闭无痕窗口（验证通过后可勾选开启后台自动续期），且保持与取流相同的代理出口。</>}
        </p>
      )}
      {showInputArea && <>
        <label className="field-stack manual-cookie-field">
          <span>Cookie 内容</span>
          <textarea
            className="text-input manual-cookie-textarea"
            aria-label="Cookie 内容"
            rows={5}
            spellCheck={false}
            autoComplete="off"
            value={rawText}
            disabled={busy}
            placeholder="粘贴 Cookie 请求头、JSON 或 Netscape cookies.txt 内容"
            onChange={event => {
              if (previewRef.current) resetPreview()
              setError('')
              fileSecretRef.current = ''
              setSourceFileName('')
              setRawText(event.target.value)
            }}
          />
        </label>
        <input
          ref={fileInputRef}
          className="manual-cookie-file-input"
          type="file"
          accept=".txt,.json,text/plain,application/json"
          aria-label="选择 Cookie 文件"
          disabled={busy}
          onChange={event => void handleFileSelected(event)}
        />
        <div className="browser-import-toolbar">
          <div className="browser-import-toolbar-actions">
            <button type="button" className="btn-quiet small" disabled={busy}
              onClick={() => fileInputRef.current?.click()}>选择文件</button>
            {sourceFileName && <span className="muted manual-cookie-file-name" title={sourceFileName}>文件：{sourceFileName}</span>}
          </div>
          <button type="button" className="btn-solid small" disabled={busy || !canVerifyCurrentSource}
            onClick={() => void verify(rawText.trim() ? rawText : fileSecretRef.current, rawText.trim() ? undefined : sourceFileName || undefined)}>
            验证 Cookie
          </button>
        </div>
      </>}
      {phase === 'verifying' && <p role="status" className="browser-import-progress">正在验证 {platformName} 登录凭据…</p>}
      {preview && phase !== 'input' && phase !== 'result' && <>
        <div className="browser-import-list" aria-label="验证通过的账号">
          <label className="browser-import-account">
            <input
              type="checkbox"
              aria-label={`导入${platformName}`}
              checked={confirmed}
              disabled={busy}
              onChange={event => {
                if (!event.target.checked) {
                  setConfirmYoutube(false)
                  setConfirmed(false)
                  return
                }
                if (needsYoutubeWarning) {
                  youtubeCheckboxRef.current = event.currentTarget
                  setConfirmYoutube(true)
                  return
                }
                setConfirmed(true)
              }}
            />
            <AccountAvatar username={preview.account.username || platformName} avatar={preview.account.avatar} />
            <span className="browser-import-account-text">
              <b>{platformName}</b>
              <span>{preview.account.username || platformName}</span>
              <small>
                已按 {FORMAT_LABELS[preview.format]} 解析 {preview.account.cookieCount} 条有效 Cookie
                {preview.skippedCount > 0 ? `（已忽略 ${preview.skippedCount} 条非目标或不支持项）` : ''}
              </small>
              {needsYoutubeWarning && <small>已有官方登录态，不建议使用手动导入 Cookie 覆盖</small>}
              {platform === 'youtube' && preview.account.youtubeBoundSession && (
                <small className="note-warn">检测到硬件设备绑定（DBSC）短期票据，导入后约 10 分钟即失效，建议改用独立窗口登录</small>
              )}
            </span>
            <span className="browser-import-account-state">已验证</span>
          </label>
        </div>
        {platform === 'youtube' && phase === 'preview' && (
          <label className={`browser-import-account ${preview.account.youtubeBoundSession ? 'is-unavailable' : ''}`}>
            <input
              type="checkbox"
              aria-label="开启 YouTube 后台自动续期"
              checked={youtubeKeepalive && !preview.account.youtubeBoundSession}
              disabled={busy || !confirmed || Boolean(preview.account.youtubeBoundSession)}
              onChange={event => setYoutubeKeepalive(event.target.checked)}
            />
            <span className="browser-import-account-text">
              <b>来自无痕／独立窗口，开启后台自动续期</b>
              <small>
                {preview.account.youtubeBoundSession
                  ? '该会话已启用硬件设备绑定（DBSC），无法通过后台续期保活，请使用独立窗口登录。'
                  : '仅在导出后立刻关闭该无痕窗口且不再于浏览器中打开 YouTube 时勾选；切勿对日常浏览器 Cookie 勾选，以免互相轮换顶掉线。'}
              </small>
            </span>
          </label>
        )}
        {confirmYoutube && phase === 'preview' && (
          <div className="writes-confirm browser-import-close-confirm" role="alertdialog" aria-label="确认勾选 YouTube 手动导入 Cookie">
            <p className="note-warn">
              检测到已有官方登录态，不建议使用手动导入 Cookie 覆盖。手动导出的 Cookie 默认不会自动续期，若原浏览器在后台轮换 Google 登录凭据，导入后很容易失效并触发真人验证。
            </p>
            <span className="row-end">
              <button type="button" ref={cancelYoutubeConfirmRef} className="btn-quiet small" disabled={busy}
                onClick={() => { restoreYoutubeFocusRef.current = true; setConfirmYoutube(false) }}>暂不勾选</button>
              <button type="button" className="btn-solid small is-danger" disabled={busy}
                onClick={() => { restoreYoutubeFocusRef.current = true; setConfirmYoutube(false); setConfirmed(true) }}>确认勾选</button>
            </span>
          </div>
        )}
        {platform === 'douyu' && <label className="browser-import-target">斗鱼导入到
          <select className="text-input" aria-label="斗鱼导入到" value={douyuTarget} disabled={busy}
            onChange={event => setDouyuTarget(event.target.value)}>
            <option value="auto">自动匹配账号</option>
            <option value="new">添加新账号</option>
            {douyuAccounts.map(account => (
              <option key={account.id} value={account.id}>替换：{account.login.nickname || account.label}</option>
            ))}
          </select>
        </label>}
        {platform !== 'douyu' && <p className="muted">导入会替换当前平台的登录账号</p>}
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {phase === 'importing' && <p role="status">{stopRequested ? '正在取消导入…' : '正在保存账号…'}</p>}
      {phase === 'result' && <div className="browser-import-results" role="status">
        {outcomes.map(outcome => <p key={outcome.platform} className={outcome.imported ? '' : 'form-error'}>
          <b>{IMPORT_PLATFORM_NAMES[outcome.platform]}</b>: {outcome.message}
        </p>)}
      </div>}
      {phase === 'result' ? (
        <div className="browser-import-footer">
          {hasFailedOutcome ? (
            <>
              <button type="button" className="btn-quiet small" onClick={close}>关闭</button>
              <button type="button" className="btn-solid small" onClick={() => { setError(''); setOutcomes([]); setPhase('input') }}>重新输入</button>
            </>
          ) : (
            <button type="button" className="btn-solid small" onClick={close}>完成</button>
          )}
        </div>
      ) : (
        <div className="browser-import-footer">
          <button type="button" className="btn-quiet small" onClick={close} disabled={stopRequested}>取消</button>
          <span className="row-end">
            {phase === 'preview' && (
              <button type="button" className="btn-quiet small" disabled={busy}
                onClick={() => { setError(''); resetPreview() }}>重新输入</button>
            )}
            <button type="button" className="btn-solid small"
              disabled={busy || !preview || !confirmed || phase !== 'preview'}
              onClick={() => void apply()}>导入账号</button>
          </span>
        </div>
      )}
    </div>
  </Sheet>
}
