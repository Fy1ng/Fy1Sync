import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../../app/apiClient'
import { remember, remembered } from '../../app/remembered'
import { Sheet } from '../kit'
import { refreshLoginStatus } from './status'
import { notifyLoginStateChanged } from '../../core/loginEvents'
import type { LoginPlatform, LoginStatus } from '../../../electron/cookies'
import { IMPORT_PLATFORMS, IMPORT_PLATFORM_NAMES, type BrowserImportAccount, type BrowserImportOutcome,
  type BrowserImportPreview, type BrowserImportProfile, type DouyuImportTarget } from '../../../electron/browserImportContracts'
import type { DouyuAccountSummary } from '../../../server/douyu/types'
import { ManualCookieImportDialog } from './ManualCookieImport'
import './browserImport.css'

export function hasOfficialYoutubeLogin(status: LoginStatus | null | undefined): boolean {
  return Boolean(status?.youtube?.loggedIn && status.youtube.loginSource === 'official')
}

type YoutubeLoginKind = 'official' | 'browser-import' | 'none'

function youtubeLoginKind(status: LoginStatus | null | undefined): YoutubeLoginKind {
  if (!status?.youtube?.loggedIn) return 'none'
  return status.youtube.loginSource === 'official' ? 'official' : 'browser-import'
}

export interface BrowserImportOpenOptions {
  onImported?: (platform: LoginPlatform) => void | Promise<unknown>
  onClose?: (imported: boolean) => void
}

type ImportRequest =
  | {
    mode: 'browser'
    id: string
    sessionId: string
    platform?: LoginPlatform
    accountId?: string
    onImported?: BrowserImportOpenOptions['onImported']
    onClose?: BrowserImportOpenOptions['onClose']
  }
  | {
    mode: 'manual'
    id: string
    sessionId: string
    platform: LoginPlatform
    accountId?: string
    onImported?: BrowserImportOpenOptions['onImported']
    onClose?: BrowserImportOpenOptions['onClose']
  }

const ImportContext = createContext<{
  open: (platform?: LoginPlatform, accountId?: string, options?: BrowserImportOpenOptions) => void
  openManual: (platform: LoginPlatform, accountId?: string, options?: BrowserImportOpenOptions) => void
} | null>(null)

function invokeAsyncCallback(callback: (() => void | Promise<unknown>) | undefined): void {
  if (!callback) return
  void Promise.resolve().then(() => callback()).catch(() => { /* Keep saved import result intact. */ })
}

export function BrowserLoginImportProvider({ children, onOpenChange }: {
  children: React.ReactNode
  onOpenChange?: (open: boolean) => void
}): React.ReactNode {
  const parent = useContext(ImportContext)
  if (parent) return <>{children}</>
  return <BrowserLoginImportProviderHost onOpenChange={onOpenChange}>{children}</BrowserLoginImportProviderHost>
}

function BrowserLoginImportProviderHost({ children, onOpenChange }: {
  children: React.ReactNode
  onOpenChange?: (open: boolean) => void
}): React.ReactNode {
  const [request, setRequest] = useState<ImportRequest | null>(null)
  const importedSessionRef = useRef<string | null>(null)
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  useEffect(() => {
    onOpenChangeRef.current?.(request !== null)
  }, [request])
  useEffect(() => () => {
    onOpenChangeRef.current?.(false)
  }, [])

  const notifyImported = (sessionId: string, platform: LoginPlatform, callback?: BrowserImportOpenOptions['onImported']): void => {
    importedSessionRef.current = sessionId
    invokeAsyncCallback(callback ? () => callback(platform) : undefined)
  }

  const closeRequest = (closing: ImportRequest): void => {
    setRequest(current => (current?.id === closing.id ? null : current))
    const didImport = importedSessionRef.current === closing.sessionId
    if (didImport) importedSessionRef.current = null
    try {
      closing.onClose?.(didImport)
    } catch { /* Ignore caller cleanup errors. */ }
  }

  const switchToManual = (current: Extract<ImportRequest, { mode: 'browser' }>): void => {
    if (!current.platform) return
    setRequest(active => {
      if (!active || active.id !== current.id) return active
      return {
        mode: 'manual',
        id: crypto.randomUUID(),
        sessionId: current.sessionId,
        platform: current.platform!,
        accountId: current.accountId,
        onImported: current.onImported,
        onClose: current.onClose,
      }
    })
  }

  return <ImportContext.Provider value={{
    open: (platform, accountId, options) => {
      const sessionId = crypto.randomUUID()
      importedSessionRef.current = null
      setRequest({ mode: 'browser', id: crypto.randomUUID(), sessionId, platform, accountId, onImported: options?.onImported, onClose: options?.onClose })
    },
    openManual: (platform, accountId, options) => {
      const sessionId = crypto.randomUUID()
      importedSessionRef.current = null
      setRequest({ mode: 'manual', id: crypto.randomUUID(), sessionId, platform, accountId, onImported: options?.onImported, onClose: options?.onClose })
    },
  }}>
    {children}
    {request?.mode === 'browser' && (
      <BrowserImportDialog
        key={request.id}
        request={request}
        onSwitchToManual={() => switchToManual(request)}
        onImported={(platform) => notifyImported(request.sessionId, platform, request.onImported)}
        onClose={() => closeRequest(request)}
      />
    )}
    {request?.mode === 'manual' && (
      <ManualCookieImportDialog
        key={request.id}
        request={request}
        onImported={(platform) => notifyImported(request.sessionId, platform, request.onImported)}
        onClose={() => closeRequest(request)}
      />
    )}
  </ImportContext.Provider>
}

export function BrowserImportButton({
  platform,
  accountId,
  disabled = false,
  batch = false,
  label,
  className,
  onOpen,
  onImported,
  onClose,
  prepareImport,
  hideWhenUnavailable = false,
}: {
  platform?: LoginPlatform
  accountId?: string
  disabled?: boolean
  batch?: boolean
  label?: string
  className?: string
  onOpen?: () => void
  onImported?: BrowserImportOpenOptions['onImported']
  onClose?: BrowserImportOpenOptions['onClose']
  prepareImport?: () => BrowserImportOpenOptions | void
  hideWhenUnavailable?: boolean
}): React.ReactNode {
  const imports = useContext(ImportContext)
  if (hideWhenUnavailable && !imports) return null
  return <button type="button" className={className ?? (batch ? 'btn-quiet small browser-import-batch' : 'btn-quiet small')}
    title="支持从 Edge、Chrome、Brave 等 Chromium 内核浏览器或 Firefox 导入已登录账号"
    disabled={disabled || !imports} onClick={() => {
      const prepared = prepareImport?.()
      onOpen?.()
      const mergedOnImported = prepared?.onImported ?? onImported
      const mergedOnClose = prepared?.onClose ?? onClose
      imports?.open(
        platform,
        accountId,
        (mergedOnImported || mergedOnClose) ? { onImported: mergedOnImported, onClose: mergedOnClose } : undefined,
      )
    }}>
    {label ?? (batch ? '批量导入账号' : '从浏览器导入')}
  </button>
}
export function ManualCookieImportButton({ platform, accountId, disabled = false }: {
  platform: LoginPlatform; accountId?: string; disabled?: boolean
}): React.ReactNode {
  const imports = useContext(ImportContext)
  return <button type="button" className="btn-quiet small"
    title="通过粘贴文本或选择本地 Cookie 文件手动导入账号"
    disabled={disabled || !imports} onClick={() => imports?.openManual(platform, accountId)}>
    导入 Cookie
  </button>
}
export function AccountAvatar({ username, avatar }: { username: string; avatar?: string }): React.ReactNode {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [avatar])
  return <span className="browser-account-avatar" aria-hidden={!avatar || failed ? 'true' : undefined}>
    {avatar && !failed ? <img src={avatar} alt={`${username}的头像`} onError={() => setFailed(true)} /> : username.trim().slice(0, 1) || '?'}
  </span>
}

export async function refreshAccounts(outcomes?: readonly BrowserImportOutcome[]): Promise<DouyuAccountSummary[] | null> {
  const imported = outcomes?.filter(outcome => outcome.imported).map(outcome => outcome.platform) ?? []
  const [, douyu] = await Promise.allSettled([
    refreshLoginStatus().catch(() => null),
    apiClient.listDouyuAccounts(),
  ])
  const douyuAccounts = douyu.status === 'fulfilled' && douyu.value.ok ? douyu.value.value : null
  if (douyuAccounts) remember('douyu:accounts', douyuAccounts)
  if (imported.length > 0) notifyLoginStateChanged(imported, 'import')
  return douyuAccounts ? douyuAccounts.accounts : null
}

function BrowserImportDialog({ request, onSwitchToManual, onImported, onClose }: {
  request: Extract<ImportRequest, { mode: 'browser' }>
  onSwitchToManual: () => void
  onImported: (platform: LoginPlatform) => void
  onClose: () => void
}): React.ReactNode {
  const imports = useContext(ImportContext)
  const [profiles, setProfiles] = useState<BrowserImportProfile[]>([])
  const [browserName, setBrowserName] = useState('')
  const [profileId, setProfileId] = useState('')
  const [phase, setPhase] = useState<'loading' | 'choose' | 'closing' | 'scanning' | 'preview' | 'importing' | 'result'>('loading')
  const [supported, setSupported] = useState(true)
  const [preview, setPreview] = useState<BrowserImportPreview | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState('')
  const [errorCode, setErrorCode] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmClose, setConfirmClose] = useState(false)
  const [confirmYoutubeId, setConfirmYoutubeId] = useState<string | null>(null)
  const [youtubeLogin, setYoutubeLogin] = useState<YoutubeLoginKind>(() => youtubeLoginKind(remembered<LoginStatus>('login-status')))
  const [outcomes, setOutcomes] = useState<BrowserImportOutcome[]>([])
  const [douyuAccounts, setDouyuAccounts] = useState<DouyuAccountSummary[]>([])
  const [douyuTarget, setDouyuTarget] = useState(request.accountId ?? 'auto')
  const live = useRef(true)
  const pending = useRef(false)
  const previewRef = useRef<BrowserImportPreview | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const closeRequestIdRef = useRef<string | null>(null)
  const closeTriggerRef = useRef<HTMLButtonElement | null>(null)
  const cancelCloseRef = useRef<HTMLButtonElement | null>(null)
  const restoreCloseFocusRef = useRef(false)
  const youtubeCheckboxRef = useRef<HTMLInputElement | null>(null)
  const cancelYoutubeConfirmRef = useRef<HTMLButtonElement | null>(null)
  const restoreYoutubeFocusRef = useRef(false)
  const cancelling = useRef(false)
  const [stopRequested, setStopRequested] = useState(false)

  const readYoutubeLogin = async (): Promise<YoutubeLoginKind> => {
    if (request.platform && request.platform !== 'youtube') return 'none'
    try {
      const result = await apiClient.loginStatus()
      if (result.ok && result.value?.youtube) {
        remember('login-status', result.value)
        const kind = youtubeLoginKind(result.value)
        if (live.current) setYoutubeLogin(kind)
        return kind
      }
    } catch { /* Fall back to last remembered login status. */ }
    const rememberedKind = youtubeLoginKind(remembered<LoginStatus>('login-status'))
    if (live.current) setYoutubeLogin(rememberedKind)
    return rememberedKind
  }

  const load = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setPhase('loading'); setError(''); setErrorCode(''); setNotice(''); setConfirmClose(false); setConfirmYoutubeId(null)
    try {
      const result = await apiClient.listBrowserImportProfiles()
      if (!live.current) return
      if (!result.ok) { setError(result.message); setErrorCode(result.code); return }
      setProfiles(result.value.profiles); setSupported(result.value.supported)
      const preferredBrowser = result.value.defaultBrowser
      const first = (preferredBrowser
        ? result.value.profiles.find(profile => profile.browser === preferredBrowser && profile.isDefault)
          ?? result.value.profiles.find(profile => profile.browser === preferredBrowser)
        : undefined)
        ?? result.value.profiles.find(profile => profile.browserName === 'Microsoft Edge' && profile.isDefault)
        ?? result.value.profiles[0]
      setBrowserName(first?.browserName ?? ''); setProfileId(first?.id ?? '')
    } finally { pending.current = false; if (live.current) setPhase('choose') }
  }
  useEffect(() => {
    live.current = true
    void load()
    void readYoutubeLogin()
    if (!request.platform || request.platform === 'douyu') void apiClient.listDouyuAccounts().then(result => {
      if (live.current && result.ok) setDouyuAccounts(result.value.accounts)
    })
    return () => {
      live.current = false
      void apiClient.cancelBrowserImport(request.id)
      if (closeRequestIdRef.current) void apiClient.cancelBrowserImport(closeRequestIdRef.current)
    }
  }, [])

  useLayoutEffect(() => {
    if (confirmClose) {
      cancelCloseRef.current?.focus()
    } else if (restoreCloseFocusRef.current) {
      restoreCloseFocusRef.current = false
      closeTriggerRef.current?.focus()
    }
  }, [confirmClose])

  useLayoutEffect(() => {
    if (confirmYoutubeId) {
      cancelYoutubeConfirmRef.current?.focus()
    } else if (restoreYoutubeFocusRef.current) {
      restoreYoutubeFocusRef.current = false
      youtubeCheckboxRef.current?.focus()
    }
  }, [confirmYoutubeId])

  useEffect(() => {
    if (!confirmClose && !confirmYoutubeId) return
    const dialog = contentRef.current?.closest('dialog')
    const dismiss = (event: Event): void => {
      event.preventDefault()
      event.stopPropagation()
      if (confirmYoutubeId) {
        restoreYoutubeFocusRef.current = true
        setConfirmYoutubeId(null)
        return
      }
      restoreCloseFocusRef.current = true
      setConfirmClose(false)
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
  }, [confirmClose, confirmYoutubeId])

  const reset = (): void => {
    if (previewRef.current) void apiClient.cancelBrowserImport(previewRef.current.id)
    previewRef.current = null; setPreview(null); setSelected([]); setError(''); setErrorCode(''); setNotice(''); setConfirmClose(false); setConfirmYoutubeId(null); setOutcomes([]); setPhase('choose')
  }
  const cancelCloseConfirm = (): void => {
    restoreCloseFocusRef.current = true
    setConfirmClose(false)
  }
  const cancelYoutubeConfirm = (): void => {
    restoreYoutubeFocusRef.current = true
    setConfirmYoutubeId(null)
  }
  const confirmYoutubeSelect = (): void => {
    if (!confirmYoutubeId) return
    const id = confirmYoutubeId
    restoreYoutubeFocusRef.current = true
    setConfirmYoutubeId(null)
    setSelected(current => current.includes(id) ? current : [...current, id])
  }
  const closeBrowser = async (): Promise<void> => {
    if (pending.current || !profileId) return
    pending.current = true
    restoreCloseFocusRef.current = false
    setConfirmClose(false)
    setConfirmYoutubeId(null)
    const previousPhase = phase === 'preview' || phase === 'result' ? phase : 'choose'
    const closeRequestId = crypto.randomUUID()
    closeRequestIdRef.current = closeRequestId
    setPhase('closing'); setError(''); setErrorCode(''); setNotice('')
    try {
      const result = await apiClient.closeImportBrowser({ requestId: closeRequestId, profileId })
      if (!live.current) return
      if (!result.ok) { setError(result.message); setErrorCode(result.code); setPhase(previousPhase); return }
      if (result.value.status === 'window-open') {
        setError(`${result.value.browserName} 仍有可见窗口未关闭。请保存浏览内容，手动退出浏览器后再试。`)
      } else {
        setNotice(result.value.status === 'closed'
          ? `已关闭 ${result.value.browserName}，现在可以点击「识别账号」继续`
          : `${result.value.browserName} 当前未运行，可直接点击「识别账号」`)
      }
      setPhase(previousPhase)
    } finally {
      if (closeRequestIdRef.current === closeRequestId) closeRequestIdRef.current = null
      pending.current = false
    }
  }
  const scan = async (): Promise<void> => {
    if (pending.current || !profileId) return
    pending.current = true
    setPhase('scanning'); setError(''); setErrorCode(''); setNotice(''); setConfirmClose(false); setConfirmYoutubeId(null); setOutcomes([])
    try {
      const [result] = await Promise.all([
        apiClient.previewBrowserLogins({ requestId: request.id, profileId,
          platforms: request.platform ? [request.platform] : [...IMPORT_PLATFORMS] }),
        readYoutubeLogin(),
      ])
      if (!live.current) { if (result.ok) void apiClient.cancelBrowserImport(result.value.id); return }
      if (!result.ok) { setError(result.message); setErrorCode(result.code); setPhase('choose'); return }
      previewRef.current = result.value; setPreview(result.value)
      // Never auto-select YouTube: daily browser background cookie rotation invalidates imported sessions.
      setSelected(result.value.accounts
        .filter(account => account.state === 'ready' && account.platform !== 'youtube')
        .map(account => account.id))
      setPhase('preview')
    } finally { pending.current = false }
  }
  const apply = async (): Promise<void> => {
    if (pending.current || !preview || !selected.length) return
    pending.current = true; cancelling.current = false; setStopRequested(false); setPhase('importing'); setError(''); setErrorCode(''); setNotice(''); setConfirmClose(false); setConfirmYoutubeId(null)
    const target: DouyuImportTarget = douyuTarget === 'auto' ? { kind: 'auto' } : douyuTarget === 'new' ? { kind: 'new' }
      : { kind: 'existing', accountId: douyuTarget }
    let savedOutcomes: BrowserImportOutcome[] | undefined
    try {
      const result = await apiClient.importBrowserLogins({ previewId: preview.id, accountIds: selected,
        ...(preview.accounts.some(account => account.platform === 'douyu' && selected.includes(account.id)) ? { douyuTarget: target } : {}) })
      if (result.ok) {
        savedOutcomes = result.value.outcomes
      } else if (live.current) {
        setError(result.message); setErrorCode(result.code); setPhase('preview')
      }
    } catch {
      if (live.current) {
        setError('导入账号失败，请重试'); setErrorCode(''); setPhase('preview')
      }
    } finally { pending.current = false }
    if (!savedOutcomes) return
    const refreshedDouyu = await refreshAccounts(savedOutcomes)
    const matched = savedOutcomes.find(outcome => outcome.imported && (!request.platform || outcome.platform === request.platform))
    if (matched) onImported(matched.platform)
    if (live.current) {
      if (refreshedDouyu) setDouyuAccounts(refreshedDouyu)
      setOutcomes(savedOutcomes)
      setPhase('result')
    }
  }
  const close = (): void => {
    if (phase !== 'importing') { onClose(); return }
    if (cancelling.current) return
    cancelling.current = true; setStopRequested(true); setError(''); setErrorCode('')
    void apiClient.cancelBrowserImport(previewRef.current?.id ?? request.id).then(result => {
      if (live.current && !result.ok) { setError(result.message); setErrorCode(result.code); cancelling.current = false; setStopRequested(false) }
    }).catch(() => {
      if (live.current) { setError('停止导入失败，请重试'); setErrorCode(''); cancelling.current = false; setStopRequested(false) }
    })
  }
  useEffect(() => {
    if (phase !== 'importing') return
    const dialog = contentRef.current?.closest('dialog')
    const cancel = (event: Event): void => { event.preventDefault(); close() }
    dialog?.addEventListener('cancel', cancel)
    return () => dialog?.removeEventListener('cancel', cancel)
  }, [phase])
  const busy = phase === 'loading' || phase === 'closing' || phase === 'scanning' || phase === 'importing'
  const choices = profiles.filter(profile => profile.browserName === browserName)
  const selectedProfile = profiles.find(profile => profile.id === profileId) ?? null
  const suggestClose = errorCode === 'browser-import-browser-in-use' || errorCode === 'browser-import-timeout'
  const hasDouyu = preview?.accounts.some(account => account.platform === 'douyu' && selected.includes(account.id))
  const confirmYoutubeAccount = confirmYoutubeId ? preview?.accounts.find(account => account.id === confirmYoutubeId) : undefined
  const title = request.platform ? `从浏览器导入 ${IMPORT_PLATFORM_NAMES[request.platform]} 账号` : '批量导入账号'

  return <Sheet title={title} onClose={close}>
    <div className="browser-import-dialog" ref={contentRef}>
      {request.platform === 'youtube' && <p className="note-warn">
        {youtubeLogin === 'official'
          ? '当前已有独立窗口登录态，不建议使用浏览器导入覆盖。日常浏览器在后台会自动轮换 Google 登录凭据，导入后很容易失效并触发真人验证。'
          : '不建议从日常浏览器导入 YouTube：浏览器在后台会自动轮换 Google 登录凭据，导入后容易频繁失效并触发真人验证。更稳妥的方式是在 YouTube 账号页使用独立窗口登录。'}
      </p>}
      <div className="browser-import-selectors">
        <label>浏览器<select className="text-input" aria-label="浏览器" value={browserName} disabled={busy || !profiles.length}
          onChange={event => { reset(); setBrowserName(event.target.value); setProfileId(profiles.find(profile => profile.browserName === event.target.value)?.id ?? '') }}>
          {!profiles.length && <option value="">暂无浏览器</option>}
          {[...new Set(profiles.map(profile => profile.browserName))].map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>浏览器用户<select className="text-input" aria-label="浏览器用户" value={profileId} disabled={busy || !choices.length}
          onChange={event => { reset(); setProfileId(event.target.value) }}>
          {!choices.length && <option value="">暂无浏览器用户</option>}
          {choices.map(profile => <option key={profile.id} value={profile.id}>{profile.name}{profile.isDefault ? '（默认）' : ''}</option>)}
        </select></label>
      </div>
      {!supported && <div className="row-split account-row-split">
        <p role="status">仅支持在 Windows 导入浏览器账号</p>
        {request.platform && imports && (
          <button type="button" className="btn-quiet small" disabled={busy} onClick={onSwitchToManual}>
            改用手动导入 Cookie
          </button>
        )}
      </div>}
      {supported && !profiles.length && phase !== 'loading' && <p role="status">未找到浏览器用户。打开 Edge、Chrome、Brave 等 Chromium 内核浏览器或 Firefox 后，请刷新浏览器列表。</p>}
      <div className="browser-import-toolbar">
        <div className="browser-import-toolbar-actions">
          <button type="button" className="btn-quiet small" disabled={busy} onClick={() => void load()}>刷新浏览器列表</button>
          {supported && request.platform && imports && (
            <button type="button" className="btn-quiet small" disabled={busy} onClick={onSwitchToManual}>
              手动导入 Cookie
            </button>
          )}
        </div>
        <div className="browser-import-toolbar-actions">
          <button type="button" ref={closeTriggerRef}
            className={suggestClose ? 'btn-quiet small is-danger' : 'btn-quiet small'}
            disabled={busy || !profileId || !supported}
            onClick={() => { setNotice(''); setConfirmYoutubeId(null); setConfirmClose(true) }}>关闭浏览器</button>
          <button type="button" className="btn-solid small" disabled={busy || !profileId || !supported} onClick={() => void scan()}>识别账号</button>
        </div>
      </div>
      {confirmClose && selectedProfile && <div className="writes-confirm browser-import-close-confirm" role="alertdialog" aria-label={`确认关闭 ${selectedProfile.browserName}`}>
        <p className="note-warn">将请求关闭 {selectedProfile.browserName} 的窗口。请先保存浏览内容，并处理浏览器弹出的提示。所有窗口关闭后，仍在运行的后台进程可能会被强制结束。</p>
        <span className="row-end">
          <button type="button" ref={cancelCloseRef} className="btn-quiet small" disabled={busy} onClick={cancelCloseConfirm}>暂不关闭</button>
          <button type="button" className="btn-solid small is-danger" disabled={busy} onClick={() => void closeBrowser()}>确认关闭</button>
        </span>
      </div>}
      {phase === 'closing' && selectedProfile && <p role="status" className="browser-import-progress">正在关闭 {selectedProfile.browserName}…</p>}
      {phase === 'scanning' && <p role="status" className="browser-import-progress">正在识别账号。如出现 Windows 授权提示，请完成授权。</p>}
      {phase === 'loading' && <p role="status">正在查找浏览器用户…</p>}
      {notice && !busy && <p role="status" className="browser-import-notice">{notice}</p>}
      {preview && phase !== 'choose' && <>
        <div className="browser-import-list" aria-label="识别到的平台账号">
          {preview.accounts.map(account => <AccountChoice key={account.id} account={account}
            checked={selected.includes(account.id)} disabled={busy || phase === 'result'}
            youtubeWarning={account.platform === 'youtube' ? (youtubeLogin === 'official' ? 'official' : 'general') : undefined}
            onChange={(checked, input) => {
              if (!checked) {
                if (confirmYoutubeId === account.id) setConfirmYoutubeId(null)
                setSelected(current => current.filter(id => id !== account.id))
                return
              }
              if (account.platform === 'youtube') {
                youtubeCheckboxRef.current = input
                setConfirmClose(false)
                setConfirmYoutubeId(account.id)
                return
              }
              setSelected(current => current.includes(account.id) ? current : [...current, account.id])
            }} />)}
        </div>
        {confirmYoutubeId && phase === 'preview' && <div className="writes-confirm browser-import-close-confirm" role="alertdialog" aria-label="确认勾选 YouTube 浏览器导入">
          <p className="note-warn">
            {confirmYoutubeAccount?.youtubeBoundSession
              ? (youtubeLogin === 'official'
                ? '检测到已有独立窗口登录态，且该浏览器开启了硬件设备绑定（DBSC），导入的 YouTube 凭据通常约 10 分钟就会失效并触发真人验证。强烈建议保留独立窗口登录态。'
                : '检测到该浏览器开启了硬件设备绑定（DBSC），导入的 YouTube 凭据通常约 10 分钟就会失效并触发真人验证。强烈建议在 YouTube 账号页使用「独立窗口登录」以长期稳定保活。')
              : youtubeLogin === 'official'
                ? '检测到已有独立窗口登录态，不建议使用浏览器导入覆盖。日常浏览器在后台会自动轮换 Google 登录凭据，导入后很容易失效并触发真人验证。'
                : '不建议从日常浏览器导入 YouTube。日常浏览器在后台会自动轮换 Google 登录凭据，导入后很容易频繁失效并触发真人验证；更稳妥的方式是在 YouTube 账号页使用独立窗口登录。'}
          </p>
          <span className="row-end">
            <button type="button" ref={cancelYoutubeConfirmRef} className="btn-quiet small" disabled={busy} onClick={cancelYoutubeConfirm}>暂不勾选</button>
            <button type="button" className="btn-solid small is-danger" disabled={busy} onClick={confirmYoutubeSelect}>确认勾选</button>
          </span>
        </div>}
        {hasDouyu && phase !== 'result' && <label className="browser-import-target">斗鱼导入到
          <select className="text-input" aria-label="斗鱼导入到" value={douyuTarget} disabled={busy} onChange={event => setDouyuTarget(event.target.value)}>
            <option value="auto">自动匹配账号</option><option value="new">添加新账号</option>
            {douyuAccounts.map(account => <option key={account.id} value={account.id}>替换：{account.login.nickname || account.label}</option>)}
          </select>
        </label>}
        {phase !== 'result' && <p className="muted">除斗鱼外，导入会替换对应平台的当前账号</p>}
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {phase === 'importing' && <p role="status">{stopRequested ? '正在停止剩余导入，已导入的账号会保留' : '正在导入所选账号…'}</p>}
      {phase === 'result' && <div className="browser-import-results" role="status">
        {outcomes.map(outcome => <p key={outcome.platform} className={outcome.imported ? '' : 'form-error'}>
          <b>{IMPORT_PLATFORM_NAMES[outcome.platform]}</b>: {outcome.message}
        </p>)}
      </div>}
      {phase !== 'result' && <div className="browser-import-footer">
        <button type="button" className="btn-quiet small" onClick={close} disabled={stopRequested}>取消</button>
        <button type="button" className="btn-solid small" disabled={busy || !preview || !selected.length || phase !== 'preview'}
          onClick={() => void apply()}>{request.platform ? '导入账号' : `导入所选账号（${selected.length}）`}</button>
      </div>}
    </div>
  </Sheet>
}

function AccountChoice({ account, checked, disabled, youtubeWarning, onChange }: {
  account: BrowserImportAccount; checked: boolean; disabled: boolean; youtubeWarning?: 'official' | 'general'
  onChange: (checked: boolean, input: HTMLInputElement | null) => void
}): React.ReactNode {
  const name = IMPORT_PLATFORM_NAMES[account.platform]
  const username = account.username || name
  const warningNote = !account.message && account.state === 'ready' && youtubeWarning
    ? (account.youtubeBoundSession
      ? '检测到硬件设备绑定（DBSC），导入后约 10 分钟即失效，建议改用独立窗口登录'
      : youtubeWarning === 'official' ? '已有独立窗口登录态，不建议使用浏览器导入' : '日常浏览器会轮换凭据，导入后易失效，建议使用独立窗口登录')
    : undefined
  const note = account.message ?? warningNote
  return <label className={`browser-import-account ${account.state === 'ready' ? '' : 'is-unavailable'}`}>
    <input type="checkbox" aria-label={`导入${name}`} checked={checked} disabled={disabled || account.state !== 'ready'}
      onChange={event => onChange(event.target.checked, event.currentTarget)} />
    <AccountAvatar username={username} avatar={account.avatar} />
    <span className="browser-import-account-text"><b>{name}</b><span>{account.username || (account.state === 'signed-out' ? '未登录' : '暂时无法确认')}</span>
      {note && <small className={warningNote ? 'note-warn' : undefined}>{note}</small>}</span>
    <span className="browser-import-account-state">{account.state === 'ready' ? '已验证' : account.state === 'signed-out' ? '未登录' : '不可用'}</span>
  </label>
}
