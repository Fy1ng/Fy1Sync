import { ErrorText, useErrorState } from '../ui/ErrorDetails'
import { displayError } from '../core/errorDetails'
/**
 * 设置: everything that is not watching, in one window. Sections run across the top; each
 * keeps its own pages down the left. Nothing here is needed to start watching.
 *
 * Frame matching regions are configured in place while both streams stay loaded.
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { createFeedbackReport } from '../app/diagnosticReport'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { DecoderPreferenceState, DecoderPreferenceUpdate } from '../../electron/decoderPreferences'
import type { HardwareAccelerationDisableReason, HardwareAccelerationState } from '../../electron/startupGuard'
import { isWindows } from '../app/platform'
import type { NetworkPreferencePatch, NetworkPreferenceState } from '../../electron/networkPreferences'
import { applySourceRuleChanges, DEFAULT_MEDIA_NETWORK, isMaskedProxyUrl, MASKED_PROXY_PREFIX, proxyUrlHasCredentials, validMediaNetwork, validMediaProxyUrl, validMediaSourceRule, type MediaNetworkOptions, type MediaSourceRule } from '../../server/mediaNetworkOptions'
import type { LoginPlatform, LoginStatus } from '../../electron/login'
import type { ToolsStatus } from '../../electron/toolsService'
import { DOUYIN_LOGIN_CHANGED_EVENT, type DouyinSendState } from '../core/douyinMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { AppUpdateSettings } from './about/AppUpdate'
import { CaptureSettings } from './capture/Capture'
import { DouyuDesk } from './douyu/DouyuDesk'
import { RoomInsights } from './insights/RoomInsights'
import { PlatformRoomInsights } from './insights/PlatformRoomInsights'
import { DanmakuRecords, type RecordsTab } from './records/DanmakuRecords'
import { Segmented, Sheet, SideTabs, Switch, useSlidingIndicator } from './kit'
import { canAnimateElement, EASE_OUT } from './motion'
import { PipSettings } from './pip/PipSettings'
import { remember, useRemembered } from '../app/remembered'
import { FrameHashSettings } from './FrameHashSettings'
import { isReadOnlyDanmakuRoom } from '../../server/danmaku/types'
import { PlatformAccount } from './login/PlatformAccount'
import { refreshLoginStatus } from './login/status'
import { AccountAvatar, BrowserImportButton, BrowserLoginImportProvider, ManualCookieImportButton } from './login/BrowserLoginImport'
import { ReadError } from './ReadError'
import { InlineConfirm } from './InlineConfirm'
import { ShortcutSettings } from './ShortcutSettings'

export type SettingsSection = 'accounts' | 'records' | 'insights' | 'frame-matching' | 'general'
export type GeneralPage = 'align' | 'quality' | 'shortcuts' | 'network' | 'decoding' | 'pip' | 'capture' | 'tools' | 'about'

/** Where 设置 opens, and for 弹幕记录 which page and user. */
export interface SettingsTarget { section: SettingsSection; general?: GeneralPage; account?: LoginPlatform; records?: { tab: RecordsTab; uid?: string } }

const SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'accounts', label: '账号' },
  { id: 'records', label: '弹幕记录' },
  { id: 'insights', label: '房间数据' },
  { id: 'frame-matching', label: '画面匹配' },
]

export function SettingsSheet({ target, room, onClose, onWatch, onFill, onStartOnboarding }: {
  target: SettingsTarget
  /** The connected danmaku room; 房间数据 and 弹幕记录 are about it. */
  room: string | null
  onClose: () => void
  onWatch: (room: string) => void
  onFill: (text: string) => void
  onStartOnboarding?: () => void
}): React.ReactNode {
  const [section, setSection] = useState<SettingsSection>(target.section)
  const networkDraft = useRef<NetworkDraftStatus | null>(null)
  const [leave, setLeave] = useState<(() => void) | null>(null)
  const tabsRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const bodyAnimRef = useRef<Animation | null>(null)
  const prevSectionRef = useRef(section)
  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, section)
  const requestLeave = (action: () => void): void => {
    if (networkDraft.current?.dirty || networkDraft.current?.pending) setLeave(() => action)
    else { setLeave(null); action() }
  }
  const close = (): void => requestLeave(onClose)
  const huya = isReadOnlyDanmakuRoom(room)
  useEffect(() => { if (target.section !== section) requestLeave(() => setSection(target.section)) }, [target])
  useEffect(() => { remember('settings:section', section) }, [section])
  useLayoutEffect(() => {
    if (prevSectionRef.current === section) return
    prevSectionRef.current = section
    const node = bodyRef.current
    if (!node || !canAnimateElement(node)) return
    bodyAnimRef.current?.cancel()
    bodyAnimRef.current = node.animate(
      [
        { opacity: 0.45, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 150, easing: EASE_OUT },
    )
    const active = bodyAnimRef.current
    const clear = (): void => { if (bodyAnimRef.current === active) bodyAnimRef.current = null }
    active.onfinish = clear
    active.oncancel = clear
  }, [section])
  useEffect(() => () => { bodyAnimRef.current?.cancel() }, [])
  return (
    <Sheet title="设置" onClose={close} wide>
      <div className="settings">
        <nav ref={tabsRef} className="settings-tabs" role="tablist" aria-label="设置分区" data-sliding={tabBox ? 'true' : undefined}>
          {SECTIONS.map((item) => {
            const active = section === item.id
            return (
              <button key={item.id} type="button" role="tab" aria-selected={active}
                className={active ? 'is-on' : undefined}
                data-slide-active={active ? 'true' : undefined}
                onClick={() => { if (item.id !== section) requestLeave(() => setSection(item.id)) }}>
                {item.label}
              </button>
            )
          })}
          {tabBox && (
            <span
              className="settings-tab-indicator"
              aria-hidden="true"
              data-animate={tabAnimate ? 'true' : undefined}
              style={{
                width: `${Math.max(0, tabBox.width - 28)}px`,
                transform: `translate3d(${tabBox.left + 14}px, 0, 0)`,
              }}
            />
          )}
        </nav>
        <div ref={bodyRef} className="settings-body" role="tabpanel" aria-label={SECTIONS.find((item) => item.id === section)?.label}>
          {section === 'general' && (
            <General
              target={target}
              networkDraft={networkDraft}
              requestLeave={requestLeave}
              leave={leave}
              onContinue={() => setLeave(null)}
              onStartOnboarding={onStartOnboarding ? () => requestLeave(() => { onClose(); onStartOnboarding() }) : undefined}
            />
          )}
          {section === 'accounts' && <AccountSettings target={target} onWatch={(next) => { onWatch(next); onClose() }} />}
          {huya && section === 'records' && <p className="settings-empty">弹幕记录仅支持斗鱼</p>}
          {section === 'records' && !huya && (
            <DanmakuRecords initialTab={target.records?.tab ?? 'history'} initialUid={target.records?.uid} room={room}
              onFill={(text) => { onFill(text); onClose() }} />
          )}
          {section === 'insights' && <>
            {room && !huya && <RoomInsights room={room} />}
            <PlatformRoomInsights room={room} />
          </>}
          {section === 'frame-matching' && <div className="settings-page">
            <FrameHashSettings />
          </div>}
        </div>
      </div>
    </Sheet>
  )
}

const ACCOUNT_PLATFORMS: { id: LoginPlatform; label: string }[] = [
  { id: 'douyu', label: '斗鱼' },
  { id: 'bilibili', label: '哔哩哔哩' },
  { id: 'huya', label: '虎牙' },
  { id: 'douyin', label: '抖音' },
  { id: 'youtube', label: 'YouTube' },
  { id: 'twitch', label: 'Twitch' },
]

function AccountSettings({ target, onWatch }: { target: SettingsTarget; onWatch: (room: string) => void }): React.ReactNode {
  return <BrowserLoginImportProvider><AccountPages target={target} onWatch={onWatch} /></BrowserLoginImportProvider>
}
function AccountPages({ target, onWatch }: { target: SettingsTarget; onWatch: (room: string) => void }): React.ReactNode {
  const [saved, setPlatform] = useRemembered<LoginPlatform>('settings:account-platform', target.account ?? 'douyu')
  const platform = ACCOUNT_PLATFORMS.some(item => item.id === saved) ? saved : 'douyu'
  useEffect(() => { if (target.account) setPlatform(target.account) }, [target, setPlatform])
  const navigation = { label: '账号平台', tabs: ACCOUNT_PLATFORMS, value: platform, onChange: setPlatform }
  const aside = <BrowserImportButton batch />
  if (platform === 'douyu') return <DouyuDesk onWatch={onWatch} platformNavigation={navigation} accountAside={aside} />
  return <SideTabs {...navigation} aside={aside}>
    <div className="settings-page">
      {platform === 'youtube' ? <YouTubeAccount /> : platform === 'twitch' ? <TwitchAccount /> : platform === 'douyin' ? <DouyinAccount /> : <PlatformAccount key={platform} platform={platform} />}
    </div>
  </SideTabs>
}

const GENERAL: { id: GeneralPage; label: string }[] = [
  { id: 'align', label: '对齐' },
  { id: 'quality', label: '画质' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'network', label: '网络' },
  { id: 'decoding', label: '解码' },
  { id: 'pip', label: '画中画' },
  { id: 'capture', label: '截图与 GIF' },
  { id: 'tools', label: '取流工具' },
  { id: 'about', label: '关于' },
]

interface NetworkDraftStatus { dirty: boolean; pending: boolean }
interface NetworkNavigation {
  target: SettingsTarget
  networkDraft: React.RefObject<NetworkDraftStatus | null>
  requestLeave: (action: () => void) => void
  leave: (() => void) | null
  onContinue: () => void
  onStartOnboarding?: () => void
}

function General({ target, networkDraft, requestLeave, leave, onContinue, onStartOnboarding }: NetworkNavigation): React.ReactNode {
  const [saved, setPage] = useRemembered<GeneralPage>('settings:general', target.general ?? 'align')
  const page = GENERAL.some(item => item.id === saved) ? saved : 'align'
  useEffect(() => { if (target.general) setPage(target.general) }, [target, setPage])
  return (
    <SideTabs label="通用" value={page} onChange={next => { if (next !== page) requestLeave(() => setPage(next)) }} tabs={GENERAL}>
      <div className="settings-page">
        {page === 'align' && <AlignPrefs />}
        {page === 'quality' && <QualityPrefs />}
        {page === 'shortcuts' && <ShortcutSettings />}
        {page === 'network' && <Network networkDraft={networkDraft} leave={leave} onContinue={onContinue} />}
        {page === 'decoding' && <Decoding />}
        {page === 'pip' && <Group title="画中画"><PipSettings /></Group>}
        {page === 'capture' && <Group title="截图与 GIF"><CaptureSettings /></Group>}
        {page === 'tools' && <Tools onOpenNetwork={() => setPage('network')} />}
        {page === 'about' && <Group title="关于"><AppUpdateSettings onStartOnboarding={onStartOnboarding} /></Group>}
      </div>
    </SideTabs>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }): React.ReactNode {
  return (
    <section className="group" aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  )
}

function useMounted(): React.RefObject<boolean> {
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  return mounted
}

function YouTubeAccount(): React.ReactNode {
  const mounted = useMounted()
  // Shown from the last read at once; the read on open only brings it up to date.
  const [status, setStatus] = useRemembered<LoginStatus | null>('login-status', null)
  const [checking, setChecking] = useState(() => status === null)
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const readRevision = useRef(0)
  const pending = useRef(false)
  const previousStatus = useRef(status)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError, errorDetail] = useErrorState()
  const refresh = async (): Promise<void> => {
    const started = ++readRevision.current
    if (mounted.current) { setChecking(true); setLoadError('') }
    let failed = false
    const next = await refreshLoginStatus((message, detail) => {
      failed = true
      if (mounted.current && started === readRevision.current) setLoadError({ message, detail })
    })
    if (!mounted.current || started !== readRevision.current) return
    if (next?.youtube) { setStatus(next); setLoadError('') }
    else if (!failed) setLoadError('账号状态读取失败，请重试')
    setChecking(false)
  }
  useEffect(() => {
    if (status !== previousStatus.current) {
      previousStatus.current = status
      if (status?.youtube) { setLoadError(''); setChecking(false) }
    }
  }, [status, setLoadError])
  useEffect(() => {
    void refresh()
    let refreshQueued = false
    const scheduleRefresh = (): void => {
      if (pending.current || refreshQueued) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (!mounted.current || pending.current) return
        setError('')
        setMessage('')
        void refresh()
      })
    }
    return subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('youtube')) scheduleRefresh()
    })
  }, [])

  const act = async (logout: boolean): Promise<void> => {
    if (pending.current || busy) return
    pending.current = true
    setBusy(true)
    setError('')
    setMessage(logout ? '' : '请在弹出的浏览器窗口中登录，完成后关闭该窗口')
    try {
      const result = logout ? await apiClient.logout('youtube') : await apiClient.login('youtube')
      if (mounted.current) {
        if (result.ok || result.code === 'login-cancelled') setMessage(result.ok ? (logout ? '已退出' : '已登录，重新载入画面后生效') : '已取消登录')
        else { setMessage(''); setError(result) }
      }
      await refresh()
    } catch (error) {
      if (mounted.current) { setMessage(''); setError(displayError(error, '账号操作失败，请重试')) }
    } finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  const youtube = status?.youtube
  const youtubeSource = youtube?.loggedIn ? youtube.loginSource : undefined

  return (
    <Group title="YouTube">
      <div className="row-split account-row-split">
        <span className="account-identity">
          {youtube?.nickname && <><AccountAvatar username={youtube.nickname} avatar={youtube.avatar} /><b>{youtube.nickname}</b></>}
          {loadError ? '登录状态读取失败' : status === null ? '正在检查登录状态' : youtube?.loggedIn ? '已登录' : '未登录'}
          {youtubeSource === 'official' ? <span className="muted">（独立窗口登录）</span>
            : youtubeSource === 'browser-import' ? <span className="note-warn">（浏览器导入，易失效）</span> : null}
          {youtube?.loggedIn && youtube.expiresAt ? <span className="muted">，{new Date(youtube.expiresAt * 1000).toLocaleDateString('zh-CN')} 到期</span> : null}
        </span>
        <span className="row-end account-row-actions">
          <ManualCookieImportButton platform="youtube" disabled={busy} />
          <BrowserImportButton platform="youtube" disabled={busy} />
          {youtube?.cookieCount ? <InlineConfirm label="退出" confirmLabel="确认退出" disabled={busy} danger={false} onConfirm={() => act(true)} /> : null}
          <button type="button" className="btn-solid small" disabled={busy || checking || status === null} onClick={() => void act(false)}>{youtube?.loggedIn ? '重新登录' : '登录'}</button>
        </span>
      </div>
      {youtubeSource === 'browser-import' && (
        <p className="note-warn">
          当前登录态来自浏览器导入，日常浏览器后台会自动轮换 Google 凭据，容易频繁掉线。建议点击「重新登录」改用独立窗口登录以持久保持登录态。
        </p>
      )}
      <p className="muted">观看会员直播或提示需要验证时，请点击「{youtube?.loggedIn ? '重新登录' : '登录'}」通过独立窗口登录 YouTube（支持系统 Chrome、Edge 或 Firefox，比浏览器导入更稳定）</p>
      {message && <p className="muted" role="status">{message}</p>}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </Group>
  )
}

function TwitchAccount(): React.ReactNode {
  const mounted = useMounted()
  const [status, setStatus] = useRemembered<LoginStatus | null>('login-status', null)
  const [checking, setChecking] = useState(() => status === null)
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const readRevision = useRef(0)
  const pending = useRef(false)
  const previousStatus = useRef(status)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError, errorDetail] = useErrorState()
  const refresh = async (): Promise<void> => {
    const started = ++readRevision.current
    if (mounted.current) { setChecking(true); setLoadError('') }
    let failed = false
    const next = await refreshLoginStatus((message, detail) => {
      failed = true
      if (mounted.current && started === readRevision.current) setLoadError({ message, detail })
    })
    if (!mounted.current || started !== readRevision.current) return
    if (next?.twitch) { setStatus(next); setLoadError('') }
    else if (!failed) setLoadError('账号状态读取失败，请重试')
    setChecking(false)
  }
  useEffect(() => {
    if (status !== previousStatus.current) {
      previousStatus.current = status
      if (status?.twitch) { setLoadError(''); setChecking(false) }
    }
  }, [status, setLoadError])
  useEffect(() => {
    void refresh()
    let refreshQueued = false
    const scheduleRefresh = (): void => {
      if (pending.current || refreshQueued) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (!mounted.current || pending.current) return
        setError('')
        setMessage('')
        void refresh()
      })
    }
    return subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('twitch')) scheduleRefresh()
    })
  }, [])

  const act = async (logout: boolean): Promise<void> => {
    if (pending.current || busy) return
    pending.current = true
    setBusy(true)
    setError('')
    setMessage(logout ? '' : '请在弹出的浏览器窗口中登录，完成后关闭该窗口')
    try {
      const result = logout ? await apiClient.logout('twitch') : await apiClient.login('twitch')
      if (mounted.current) {
        if (result.ok || result.code === 'login-cancelled') setMessage(result.ok ? (logout ? '已退出' : '已登录，重新载入画面后生效') : '已取消登录')
        else { setMessage(''); setError(result) }
      }
      await refresh()
    } catch (error) {
      if (mounted.current) { setMessage(''); setError(displayError(error, '账号操作失败，请重试')) }
    } finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  const twitch = status?.twitch

  return (
    <Group title="Twitch">
      <div className="row-split account-row-split">
        <span className="account-identity">
          {twitch?.nickname && <><AccountAvatar username={twitch.nickname} avatar={twitch.avatar} /><b>{twitch.nickname}</b></>}
          {loadError ? '登录状态读取失败' : status === null ? '正在检查登录状态' : twitch?.loggedIn ? '已登录' : '未登录'}
          {twitch?.expiresAt ? <span className="muted">，{new Date(twitch.expiresAt * 1000).toLocaleDateString('zh-CN')} 到期</span> : null}
        </span>
        <span className="row-end account-row-actions">
          <ManualCookieImportButton platform="twitch" disabled={busy} />
          <BrowserImportButton platform="twitch" disabled={busy} />
          {twitch?.cookieCount ? <InlineConfirm label="退出" confirmLabel="确认退出" disabled={busy} danger={false} onConfirm={() => act(true)} /> : null}
          <button type="button" className="btn-solid small" disabled={busy || checking || status === null} onClick={() => void act(false)}>{twitch?.loggedIn ? '重新登录' : '登录'}</button>
        </span>
      </div>
      <p className="muted">获取 1440P 及以上画质直播流时，请登录或从浏览器导入 Twitch 账号（支持 Chrome、Edge、Firefox）</p>
      {message && <p className="muted" role="status">{message}</p>}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </Group>
  )
}

function DouyinAccount(): React.ReactNode {
  const mounted = useMounted()
  const [status, setStatus] = useRemembered<LoginStatus | null>('login-status', null)
  const [checking, setChecking] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError, errorDetail] = useErrorState()
  const [online,setOnline] = useState<DouyinSendState|null>(null)
  const pending = useRef(false)
  const readRevision = useRef(0)
  /** Resolves with the verified send state, or null when it could not be read. */
  const refresh = async (force = false): Promise<DouyinSendState | null> => {
    const started = ++readRevision.current
    setChecking(true)
    try {
      const result = await apiClient.loginStatus()
      if (!mounted.current || started !== readRevision.current) return null
      if (result.ok && result.value?.douyin) {
        setStatus(result.value); setError('')
        const verified=await apiClient.getDouyinSendState(force)
        if (!mounted.current || started !== readRevision.current) return null
        if (verified.ok && typeof verified.value?.loggedIn==='boolean' && typeof verified.value?.canSend==='boolean') {
          setOnline(verified.value)
          if (verified.value.loginState === 'unavailable') setError(displayError(verified.value, verified.value.message || '暂时无法确认抖音登录状态'))
          return verified.value
        } else {
          setOnline(null)
          setError(verified.ok ? displayError({ code: 'invalid-login-state' }, '暂时无法确认抖音登录状态') : verified)
        }
      }
      else setError(result.ok ? '暂时无法读取抖音登录状态' : result)
    } catch (error) {
      if (mounted.current && started === readRevision.current) setError(displayError(error, '抖音登录状态读取失败，请重试'))
    } finally { if (mounted.current && started === readRevision.current) setChecking(false) }
    return null
  }
  useEffect(() => {
    void refresh()
    let refreshQueued = false
    const scheduleRefresh = (): void => {
      if (pending.current || refreshQueued) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (!mounted.current || pending.current) return
        setError('')
        setMessage('')
        void refresh(true)
      })
    }
    window.addEventListener(DOUYIN_LOGIN_CHANGED_EVENT, scheduleRefresh)
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('douyin')) scheduleRefresh()
    })
    return () => {
      window.removeEventListener(DOUYIN_LOGIN_CHANGED_EVENT, scheduleRefresh)
      releaseLogin()
    }
  }, [])
  const act = async (logout: boolean): Promise<void> => {
    if (pending.current || busy) return
    pending.current = true
    setBusy(true)
    setError('')
    setMessage(logout ? '' : '正在登录抖音')
    try {
      const result = logout ? await apiClient.logout('douyin') : await apiClient.login('douyin')
      if (!mounted.current) return
      if (!result.ok) { setMessage(''); if (result.code !== 'login-cancelled') setError(result); return }
      if (logout) setOnline({ loggedIn: false, canSend: false, loginState: 'signed-out', message: '已退出抖音' })
      if (logout && status) setStatus({ ...status, douyin: { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false } })
      const signing=result.value as {signingReady?:boolean;signingProblem?:string}
      setMessage(logout ? '已退出抖音' : signing.signingReady===false
        ? '已登录，但暂时不能发送弹幕，请重新登录' : '已登录，正在检查能否发送弹幕')
      if (!logout && typeof signing.signingProblem==='string') setError({code:signing.signingProblem,message:'未能开启抖音弹幕发送'})
      const verified = await refresh(!logout)
      // The "checking" line describes work in progress; replace it with what the check found.
      if (!logout && mounted.current) setMessage(verified?.loggedIn !== true ? ''
        : verified.canSend ? '已登录，可以发送弹幕' : '已登录，但暂时不能发送弹幕，请重新登录')
    } catch (error) {
      if (mounted.current) { setMessage(''); setError(displayError(error, '抖音账号操作失败，请重试')) }
    } finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  const douyin = status?.douyin
  const loggedIn=online?.loggedIn === true
  const label=checking ? '正在检查登录状态' : !online ? '登录状态暂时无法确认' : online.loginState==='expired' ? '登录已失效' : online.loginState==='unavailable' ? '登录状态暂时无法确认' : online.loginState==='authenticating' ? '正在登录' : loggedIn ? online.canSend ? '已登录' : '已登录，暂不能发弹幕' : '未登录'
  return (
    <Group title="抖音">
      <div className="row-split account-row-split">
        <span className="account-identity">{douyin?.nickname && <><AccountAvatar username={douyin.nickname} avatar={douyin.avatar} /><b>{douyin.nickname}</b></>}
          {checking && !douyin ? '正在检查登录状态' : !douyin ? '登录状态未知' : label}
          {loggedIn && douyin?.expiresAt ? <span className="muted">，{new Date(douyin.expiresAt * 1000).toLocaleDateString('zh-CN')} 到期</span> : null}
        </span>
        <span className="row-end account-row-actions">
          <ManualCookieImportButton platform="douyin" disabled={busy} />
          <BrowserImportButton platform="douyin" disabled={busy} />
          {douyin?.cookieCount ? <InlineConfirm label="退出" confirmLabel="确认退出" disabled={busy || checking} danger={false} onConfirm={() => act(true)} /> : null}
          <button type="button" className="btn-solid small" disabled={busy || checking} onClick={() => void act(false)}>{douyin?.loggedIn || douyin?.authKeysPresent?.length ? '重新登录' : '登录'}</button>
        </span>
      </div>
      <p className="muted">退出或重新登录会清除原有的弹幕发送授权</p>
      {message && <p className="muted" role="status">{message}</p>}
      {error && <><p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>
        <button type="button" className="btn-quiet small" disabled={busy || checking} onClick={() => void refresh(true)}>重新检查登录状态</button></>}
    </Group>
  )
}

function QualityPrefs(): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  return (
    <Group title="画质">
      <Switch
        label="自动使用最高画质"
        detail="载入各平台直播间时自动选择当前可用的最高清晰度（如 4K、2K 超高清、1440p 等）；关闭后优先使用 1080p 或常规原画以兼顾流畅与省流"
        checked={settings.autoHighestQuality}
        onChange={(autoHighestQuality) => session.updateSettings({ autoHighestQuality })}
      />
    </Group>
  )
}

function AlignPrefs(): React.ReactNode {
  const session = useSession()
  const { settings } = useSessionSnapshot()
  return (
    <Group title="对齐">
      <Switch label="画面不一致时自动切解说" detail="对齐后若两路画面持续不一致，自动切换到解说画面"
        checked={settings.autoSwitchCommentary}
        onChange={(checked) => session.setAutoSwitchCommentary(checked)} />
      <Switch label="画面恢复后自动切回主画面" detail="两路重新回到同一比赛画面时，自动切回主画面"
        disabled={!settings.autoSwitchCommentary}
        checked={settings.autoSwitchBackToOfficial}
        onChange={(checked) => session.updateSettings({ autoSwitchBackToOfficial: checked })} />
      <Switch label="直播自动防漂移" detail="直播略微落后时后台静默微调速度追平，不影响双路对齐与手动回看"
        checked={settings.liveAutoDriftCatchup}
        onChange={(checked) => session.updateSettings({ liveAutoDriftCatchup: checked })} />
      <div className="field-stack">
        <span className="field-label">单击步长</span>
        <Segmented label="单击步长" value={settings.largeStepSeconds}
          onChange={(seconds) => session.updateSettings({ largeStepSeconds: Math.max(seconds, settings.smallStepSeconds) })}
          options={[2, 5, 10].map((value) => ({ value, label: `${value} 秒` }))} />
      </div>
      <div className="field-stack">
        <span className="field-label">按住 Shift 步长</span>
        <Segmented label="按住 Shift 步长" value={settings.smallStepSeconds}
          onChange={(seconds) => session.updateSettings({ smallStepSeconds: seconds, largeStepSeconds: Math.max(seconds, settings.largeStepSeconds) })}
          options={[0.1, 0.25, 0.5, 1].map((value) => ({ value, label: `${value} 秒` }))} />
      </div>
      <div className="field-stack">
        <span className="field-label">保持对齐的跳转门槛</span>
        <Segmented label="保持对齐的跳转门槛" value={settings.seekThresholdSeconds} onChange={(seconds) => session.setSeekThreshold(seconds)}
          options={[0.5, 1, 1.5, 2].map((value) => ({ value, label: `${value} 秒` }))} />
        <p className="muted">定时对齐时，偏差不超过此值会变速，不直接跳转</p>
      </div>
    </Group>
  )
}

const modeName = (mode: DecoderPreferenceState['mode']): string => mode === 'software' ? '软件解码' : '硬件解码'

/** What the system proxy is, in the words a proxy app uses. */
const PROXY_NAME: Record<NetworkPreferenceState['systemProxy']['type'], string> = {
  direct: '未设置，直接连接', HTTP: 'HTTP 代理', SOCKS: 'SOCKS 代理', PAC: '自动配置脚本（PAC）',
}

interface SourceRuleDraft { origin: string; headers: string; verifyTls: boolean; verifyProxyTls: boolean }
const EMPTY_SOURCE_DRAFT: SourceRuleDraft = { origin: '', headers: '', verifyTls: true, verifyProxyTls: true }
const SOURCE_PROBLEM = '请输入有效的 HTTP/HTTPS 来源，请求头每行使用「名称: 值」，名称不能重复'

function sourceDraftRule(editor: SourceRuleDraft): MediaSourceRule {
  const source = new URL(editor.origin.trim())
  if (source.protocol !== 'http:' && source.protocol !== 'https:') throw new Error('source')
  const pairs = editor.headers.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const colon = line.indexOf(':')
    if (colon < 1) throw new Error('header')
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()] as const
  })
  if (new Set(pairs.map(([name]) => name.toLowerCase())).size !== pairs.length) throw new Error('duplicate header')
  const rule = { origin: source.origin, headers: Object.fromEntries(pairs), verifyTls: editor.verifyTls, verifyProxyTls: editor.verifyProxyTls }
  if (!validMediaSourceRule(rule)) throw new Error('source')
  return rule
}

function withSourceRule(media: MediaNetworkOptions, rule: MediaSourceRule): MediaNetworkOptions {
  return { ...media, sourceRules: [...(media.sourceRules ?? []).filter(item => item.origin !== rule.origin), rule] }
}

type NetworkDraftValues = { domesticRouting: NetworkPreferenceState['domesticRouting']; media: MediaNetworkOptions }

function withNetworkDefaults(media?: Partial<MediaNetworkOptions>): MediaNetworkOptions & {
  youtubeProxyUrl: string
  twitchProxyUrl: string
  twitchDirectSegments: boolean
  youtubePreferLowBitrate: boolean
  lowLatencyLocalBuffer: boolean
} {
  return {
    ...DEFAULT_MEDIA_NETWORK,
    ...media,
    youtubeProxyUrl: media?.youtubeProxyUrl ?? '',
    twitchProxyUrl: media?.twitchProxyUrl ?? '',
    twitchDirectSegments: media?.twitchDirectSegments ?? false,
    youtubePreferLowBitrate: media?.youtubePreferLowBitrate ?? false,
    lowLatencyLocalBuffer: media?.lowLatencyLocalBuffer ?? false,
  }
}

function sameSourceRule(first: MediaSourceRule, second: MediaSourceRule): boolean {
  const headers = Object.entries(first.headers)
  return first.origin === second.origin && first.verifyTls === second.verifyTls && first.verifyProxyTls === second.verifyProxyTls
    && headers.length === Object.keys(second.headers).length
    && headers.every(([name, value]) => Object.hasOwn(second.headers, name) && second.headers[name] === value)
}

function networkPatch(saved: NetworkPreferenceState, { domesticRouting, media }: NetworkDraftValues): NetworkPreferencePatch {
  const { sourceRules: previousRules = [], ...previousMedia } = withNetworkDefaults(saved.media)
  const { sourceRules = [], ...nextMedia } = withNetworkDefaults(media)
  const fields = Object.entries(nextMedia).filter(([key, value]) => value !== previousMedia[key as keyof typeof previousMedia])
  const previousByOrigin = new Map(previousRules.map(rule => [rule.origin, rule]))
  const origins = new Set(sourceRules.map(rule => rule.origin))
  const upsert = sourceRules.filter(rule => {
    const previous = previousByOrigin.get(rule.origin)
    return !previous || !sameSourceRule(previous, rule)
  })
  const remove = previousRules.filter(rule => !origins.has(rule.origin)).map(rule => rule.origin)
  return {
    ...(domesticRouting !== saved.domesticRouting ? { domesticRouting } : {}),
    ...(fields.length ? { media: Object.fromEntries(fields) } : {}),
    ...(upsert.length || remove.length ? { sourceRules: { upsert, remove } } : {}),
  }
}

function ProxyAddressField({ label, value, savedValue, placeholder, hint, disabled, onChange }: {
  label: string
  value: string
  savedValue: string
  placeholder: string
  hint: string
  disabled: boolean
  onChange: (next: string) => void
}): React.ReactNode {
  const inputId = useId()
  const [revealed, setRevealed] = useState(false)
  useEffect(() => { setRevealed(false) }, [savedValue])
  useEffect(() => { if (!value) setRevealed(false) }, [value])
  const untouchedMasked = isMaskedProxyUrl(value) && value === savedValue
  const editableSensitive = !untouchedMasked && (proxyUrlHasCredentials(value) || (value !== '' && value !== savedValue))
  const hidden = editableSensitive && !revealed
  return (
    <div className="field-stack">
      <div className="row-split">
        <label htmlFor={inputId}>{label}</label>
        {editableSensitive && (
          <button
            className="btn-quiet small"
            type="button"
            disabled={disabled}
            aria-pressed={revealed}
            aria-label={`${revealed ? '隐藏' : '显示'}${label}`}
            onClick={() => setRevealed(current => !current)}
          >
            {revealed ? '隐藏' : '显示'}
          </button>
        )}
      </div>
      <input
        id={inputId}
        className="text-input"
        type={hidden ? 'password' : 'text'}
        aria-label={label}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        onChange={event => onChange(event.target.value)}
      />
      <small>{hint}</small>
      {untouchedMasked && <small>已保存带账号凭据的代理地址；未修改将保留原凭据，清空可移除</small>}
    </div>
  )
}

function sourceEditorFor(rule?: MediaSourceRule): SourceRuleDraft {
  return rule ? { origin: rule.origin, headers: Object.entries(rule.headers).map(([name, value]) => `${name}: ${value}`).join('\n'),
    verifyTls: rule.verifyTls, verifyProxyTls: rule.verifyProxyTls } : { ...EMPTY_SOURCE_DRAFT }
}

function SourceNetworkRules({ rules, onRemove, disabled, editor, onEdit, onSelect, onAdd, problem, originInput }: {
  rules: MediaSourceRule[]; onRemove: (origin: string) => void; disabled: boolean
  editor: SourceRuleDraft; onEdit: (editor: SourceRuleDraft) => void; onSelect: (origin: string | null) => void; onAdd: () => void; problem: string
  originInput: React.RefObject<HTMLInputElement | null>
}): React.ReactNode {
  const change = <K extends keyof SourceRuleDraft>(key: K, value: SourceRuleDraft[K]): void => onEdit({ ...editor, [key]: value })
  return <div className="field-stack">
    <span className="field-label">按来源配置</span>
    <p className="muted">请求头仅发往此来源（协议、域名和端口），点击保存时一并保存编辑框内容</p>
    {rules.map(rule => <div className="row-split" key={rule.origin}>
      <span title={rule.origin} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{rule.origin}（{Object.keys(rule.headers).length} 个请求头）</span>
      <span className="row-end" style={{ flexShrink: 0 }}>
        <button className="btn-quiet small" type="button" aria-label={`编辑来源 ${rule.origin}`} disabled={disabled} onClick={() => onSelect(rule.origin)}>编辑</button>
        <button className="btn-quiet small" type="button" aria-label={`移除来源 ${rule.origin}`} disabled={disabled} onClick={() => {
          onRemove(rule.origin)
          if (URL.parse(editor.origin.trim())?.origin === rule.origin) onSelect(null)
        }}>移除</button>
      </span>
    </div>)}
    <label className="field-stack"><span>来源地址</span><input className="text-input" ref={originInput} value={editor.origin} disabled={disabled}
      aria-invalid={!!problem} placeholder="https://example.com:8443" onChange={event => change('origin', event.target.value)} /></label>
    <label className="field-stack"><span>来源请求头</span><textarea className="text-input" value={editor.headers} disabled={disabled} rows={4}
      aria-invalid={!!problem} placeholder={'Referer: https://example.com/\nUser-Agent: MyPlayer'} onChange={event => change('headers', event.target.value)} spellCheck={false} /></label>
    <Switch label="校验该来源服务器证书" checked={editor.verifyTls} disabled={disabled} onChange={value => change('verifyTls', value)} />
    <Switch label="校验该来源 HTTPS 代理证书" checked={editor.verifyProxyTls} disabled={disabled} onChange={value => change('verifyProxyTls', value)} />
    <p className="muted">此处的证书设置也适用于带登录信息的取流连接</p>
    <button className="btn-quiet small" type="button" disabled={disabled || !editor.origin.trim()} onClick={onAdd}>加入来源设置</button>
    {problem && <p className="form-error" role="alert">{problem}</p>}
  </div>
}

function Network({ networkDraft, leave, onContinue }: Pick<NetworkNavigation, 'networkDraft' | 'leave' | 'onContinue'>): React.ReactNode {
  const mounted = useMounted()
  const [values, setValues] = useState<{ saved: NetworkPreferenceState; draft: NetworkDraftValues } | null>(null)
  const [pending, setPending] = useState(true)
  const [error, setError, errorDetail] = useErrorState()
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const [selectedOrigin, selectOrigin] = useState<string | null>(null)
  const [editedSource, setEditedSource] = useState<{ editor: SourceRuleDraft; original?: MediaSourceRule } | null>(null)
  const [sourceProblem, setSourceProblem] = useState('')
  const [message, setMessage] = useState('')
  const originInput = useRef<HTMLInputElement | null>(null)
  const saving = useRef(false)
  const readVersion = useRef(0)
  const refreshAfterSave = useRef(false)
  const state = values?.saved
  const draft = values ? withNetworkDefaults(values.draft.media) : withNetworkDefaults()
  const domesticRouting = values?.draft.domesticRouting ?? 'direct'
  const selectedRule = draft.sourceRules?.find(rule => rule.origin === selectedOrigin)
  const editor = editedSource?.editor ?? sourceEditorFor(selectedRule)
  const hasSourceDraft = !!editor.origin.trim() || !!editor.headers.trim() || !editor.verifyTls || !editor.verifyProxyTls
  let candidate: MediaNetworkOptions = draft
  let invalidSource = false
  if (editedSource && hasSourceDraft) {
    try {
      const rule = sourceDraftRule(editor)
      if (!editedSource.original || !sameSourceRule(editedSource.original, rule)) candidate = withSourceRule(draft, rule)
    } catch { invalidSource = true }
  }
  const patch = state && networkPatch(state, { domesticRouting, media: candidate })
  const dirty = !!patch && (invalidSource || Object.keys(patch).length > 0)
  networkDraft.current = { dirty, pending: saving.current }
  useEffect(() => () => { networkDraft.current = null }, [networkDraft])
  const setSaved = (saved: NetworkPreferenceState, preserveDraft: boolean): void => {
    setValues(previous => {
      const edits = preserveDraft && previous ? networkPatch(previous.saved, previous.draft) : {}
      const media = withNetworkDefaults({ ...saved.media, ...edits.media })
      if (edits.sourceRules) media.sourceRules = applySourceRuleChanges(media.sourceRules ?? [], edits.sourceRules)
      return { saved, draft: { domesticRouting: edits.domesticRouting ?? saved.domesticRouting, media } }
    })
  }
  const selectSource = (origin: string | null): void => {
    selectOrigin(origin)
    setEditedSource(null)
    setSourceProblem('')
    setMessage('')
    setError('')
  }
  const refresh = async (showPending = true): Promise<void> => {
    const version = ++readVersion.current
    const current = () => mounted.current && version === readVersion.current
    if (showPending) setPending(true)
    setLoadError('')
    try {
      const result = await apiClient.getNetworkPreferences()
      if (!current()) return
      if (result.ok) setSaved(result.value, true)
      else setLoadError(result)
    } catch (caught) {
      if (current()) setLoadError(displayError(caught, '网络设置读取失败，请重试'))
    } finally { if (current() && !saving.current) setPending(false) }
  }
  useEffect(() => {
    const unsubscribe = apiClient.subscribeFeatures(event => {
      if (event.topic !== 'network-preferences-changed') return
      if (saving.current) refreshAfterSave.current = true
      else void refresh(false)
    })
    void refresh()
    return () => { readVersion.current++; unsubscribe() }
  }, [])
  const proxy = state?.systemProxy
  const updateDraft = (update: (previous: NetworkDraftValues) => NetworkDraftValues): void => {
    setValues(previous => previous ? { ...previous, draft: update(previous.draft) } : previous)
    setMessage('')
    setError('')
  }
  const change = <K extends keyof MediaNetworkOptions>(key: K, value: MediaNetworkOptions[K]): void => {
    updateDraft(previous => ({ ...previous, media: { ...previous.media, [key]: value } }))
  }
  const addSource = (): void => {
    try {
      const rule = sourceDraftRule(editor)
      if (!editedSource?.original || !sameSourceRule(editedSource.original, rule)) {
        updateDraft(previous => ({ ...previous, media: withSourceRule(previous.media, rule) }))
      }
      selectSource(null)
    } catch { setSourceProblem(SOURCE_PROBLEM); originInput.current?.focus() }
  }
  const discard = (): void => {
    if (state) setSaved(state, false)
    selectSource(null)
  }
  const saveMedia = async (): Promise<boolean> => {
    if (pending || !patch || saving.current || !dirty) return false
    if (invalidSource) { setSourceProblem(SOURCE_PROBLEM); originInput.current?.focus(); return false }
    if (!validMediaNetwork({ ...DEFAULT_MEDIA_NETWORK, sourceRules: candidate.sourceRules })) {
      setSourceProblem('来源设置总大小超出限制，请减少请求头内容'); originInput.current?.focus(); return false
    }
    const modifiedMedia = patch.media
    if (modifiedMedia) {
      for (const key of ['proxyUrl', 'youtubeProxyUrl', 'twitchProxyUrl'] as const) {
        const next = modifiedMedia[key]
        if (typeof next === 'string' && (next.startsWith(MASKED_PROXY_PREFIX) || isMaskedProxyUrl(next))) {
          setError('请重新输入完整的代理地址和凭据，或清空该地址')
          return false
        }
      }
    }
    if (!validMediaNetwork(candidate, { allowMaskedProxy: true })) {
      const invalidPlatformProxy = (['youtubeProxyUrl', 'twitchProxyUrl'] as const).find(key => {
        const value = candidate[key]
        return typeof value === 'string' && value !== '' && !isMaskedProxyUrl(value) && !validMediaProxyUrl(value)
      })
      setError(invalidPlatformProxy === 'youtubeProxyUrl'
        ? '请检查 YouTube 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5'
        : invalidPlatformProxy === 'twitchProxyUrl'
          ? '请检查 Twitch 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5'
          : '请检查代理地址和网络参数')
      return false
    }
    saving.current = true
    networkDraft.current = { dirty, pending: true }
    setPending(true)
    setError('')
    setSourceProblem('')
    setMessage('')
    try {
      const result = await apiClient.setNetworkPreferences({ patch })
      if (!mounted.current) return false
      if (result.ok) {
        readVersion.current++
        setSaved(result.value, false)
        selectSource(null)
        setLoadError('')
        setMessage('网络设置已保存')
        return true
      }
      setError(result)
      return false
    } catch (caught) {
      if (mounted.current) setError(displayError(caught, '网络设置保存失败，请重试'))
      return false
    } finally {
      saving.current = false
      if (mounted.current) {
        setPending(false)
        if (refreshAfterSave.current) {
          refreshAfterSave.current = false
          void refresh(false)
        }
      }
    }
  }
  const finishLeave = async (save: boolean): Promise<void> => {
    if (saving.current) return
    const action = leave
    const success = save ? !dirty || await saveMedia() : true
    if (!save) discard()
    onContinue()
    if (success) action?.()
  }
  return (
    <Group title="网络">
      {leave && <div className="writes-confirm" role="alertdialog" aria-label="未保存的网络设置">
        <p>{pending ? '正在保存网络设置' : dirty ? '网络设置有未保存改动' : '网络设置已保存'}</p>
        <div className="row-end">
          <button className="btn-solid small" type="button" disabled={pending} onClick={() => void finishLeave(true)}>保存</button>
          <button className="btn-quiet small" type="button" disabled={pending} onClick={() => void finishLeave(false)}>放弃</button>
          <button className="btn-quiet small" type="button" disabled={pending} onClick={() => { onContinue(); originInput.current?.focus() }} autoFocus>继续编辑</button>
        </div>
      </div>}
      <div className="row-split">
        <span>系统代理</span>
        <span className="muted">{loadError ? '读取失败' : proxy ? PROXY_NAME[proxy.type] : '正在读取'}</span>
      </div>
      {proxy?.fallbackReason === 'socks4-unsupported' && (
        <p className="note-warn">不支持 SOCKS4，请改用 HTTP 或 SOCKS5 代理</p>
      )}
      {proxy?.fallbackReason === 'proxy-type-unsupported' && (
        <p className="note-warn">不支持当前系统代理，请改用 HTTP 或 SOCKS5 代理</p>
      )}
      {proxy?.fallbackReason === 'proxy-resolution-failed' && <p className="note-warn">无法读取系统代理，请检查系统代理设置</p>}
      <p className="muted">选择「按平台连接」时，YouTube 和 Twitch 默认使用系统代理，也可分别指定专用代理。</p>
      {state && <>
      <Switch label="国内平台直接连接" detail="适用于按平台连接，保存后下次载入直播间生效"
        checked={domesticRouting === 'direct'} disabled={pending} onChange={on => updateDraft(previous => ({ ...previous, domesticRouting: on ? 'direct' : 'system' }))} />
      <form className="field-stack" onSubmit={event => { event.preventDefault(); void saveMedia() }}>
        <span className="field-label">取流网络</span>
        <p className="muted">保存后需重新载入片源</p>
        <label className="field-stack">
          <span>取流连接方式</span>
          <select value={draft.routing} disabled={pending || !state} onChange={event => change('routing', event.target.value as MediaNetworkOptions['routing'])}>
            <option value="platform">按平台连接</option><option value="system">全部使用系统代理</option>
            <option value="direct">全部直接连接</option><option value="custom">自定义代理</option>
          </select>
        </label>
        {draft.routing === 'custom' && (
          <ProxyAddressField
            label="取流代理地址"
            value={draft.proxyUrl}
            savedValue={state.media?.proxyUrl ?? ''}
            placeholder="http://127.0.0.1:7890"
            hint="支持 HTTP、HTTPS 和 SOCKS5，可在地址中指定代理账号"
            disabled={pending || !state}
            onChange={value => change('proxyUrl', value)}
          />
        )}
        {draft.routing === 'platform' && <>
          <ProxyAddressField
            label="YouTube 专用代理地址"
            value={draft.youtubeProxyUrl}
            savedValue={state.media?.youtubeProxyUrl ?? ''}
            placeholder="留空则跟随系统代理，如 http://127.0.0.1:7890"
            hint="仅用于 YouTube 解析、拉流与取流工具更新；支持 HTTP、HTTPS 和 SOCKS5，可在地址中指定代理账号"
            disabled={pending || !state}
            onChange={value => change('youtubeProxyUrl', value)}
          />
          <ProxyAddressField
            label="Twitch 专用代理地址"
            value={draft.twitchProxyUrl}
            savedValue={state.media?.twitchProxyUrl ?? ''}
            placeholder="留空则跟随系统代理，如 http://127.0.0.1:7890"
            hint="仅用于 Twitch 解析与拉流；支持 HTTP、HTTPS 和 SOCKS5，可在地址中指定代理账号"
            disabled={pending || !state}
            onChange={value => change('twitchProxyUrl', value)}
          />
        </>}
        <Switch
          label="Twitch 视频分片尝试直连"
          detail="控制面走代理，视频分片优先直连以节省代理流量；直连失败或超时自动回退代理"
          checked={draft.twitchDirectSegments}
          disabled={pending || !state}
          onChange={value => change('twitchDirectSegments', value)}
        />
        <Switch
          label="YouTube 省流编码优先（AV1／VP9）"
          detail="同画质优先选用低码率 AV1 或 VP9 编码（约省 25%–35% 流量），默认关闭以保持 1080p 快启；不可用或无法解码时自动回退兼容流"
          checked={draft.youtubePreferLowBitrate}
          disabled={pending || !state}
          onChange={value => change('youtubePreferLowBitrate', value)}
        />
        <Switch
          label="低延迟本地缓冲（实验性）"
          detail="对连续直播流（FLV／RTMP）使用约 0.5 秒流式子分块与低延迟播放列表，将本地安全余量压低至约 1.5–2 秒，同时保留 3 分钟回看；默认关闭，下次载入片源生效，异常时自动回退常规模式"
          checked={draft.lowLatencyLocalBuffer}
          disabled={pending || !state}
          onChange={value => change('lowLatencyLocalBuffer', value)}
        />
        <Switch label="代理连接失败后允许直连" checked={draft.fallbackDirect} disabled={pending || !state}
          onChange={value => change('fallbackDirect', value)} />
        <Switch label="校验取流服务器证书" checked={draft.verifyTls} disabled={pending || !state}
          onChange={value => change('verifyTls', value)} />
        <Switch label="校验 HTTPS 代理证书" checked={draft.verifyProxyTls} disabled={pending || !state}
          onChange={value => change('verifyProxyTls', value)} />
        <Switch label="允许媒体访问本机和局域网" checked={draft.allowPrivate} disabled={pending || !state}
          onChange={value => change('allowPrivate', value)} />
        <p className="muted">关闭校验会降低连接安全性。带登录信息的取流连接默认校验证书，可按来源修改。</p>
        {([
          ['maxRedirects', '重定向次数', 1], ['requestTimeoutMs', '请求超时秒数', 1000],
          ['startupTimeoutMs', '首次播放等待秒数', 1000], ['stallTimeoutMs', '断流等待秒数', 1000],
          ['reconnectAttempts', '失败重试次数', 1],
          ['maxExtraStreams', '同屏直播数量上限', 1],
        ] as const).map(([key, label, scale]) => <label className="field-stack" key={key}>
          <span>{label}</span><input className="text-input" type="number" min="0" max={key === 'maxExtraStreams' ? Number.MAX_SAFE_INTEGER : Math.floor(2_147_483_647 / scale)} step="1"
            value={(draft[key] ?? 0) / scale} disabled={pending || !state}
            onChange={event => change(key, (Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : 0) * scale)} />
        </label>)}
        <small>0 表示不限</small>
        <SourceNetworkRules rules={draft.sourceRules ?? []} disabled={pending} editor={editor}
          onRemove={origin => updateDraft(previous => ({ ...previous, media: { ...previous.media,
            sourceRules: previous.media.sourceRules?.filter(rule => rule.origin !== origin),
          } }))}
          onEdit={next => { setEditedSource({ editor: next, original: editedSource ? editedSource.original : selectedRule }); setSourceProblem(''); setMessage(''); setError('') }}
          onSelect={selectSource} onAdd={addSource} problem={sourceProblem} originInput={originInput} />
        <div className="row-end">
          <button type="button" className="btn-quiet small" disabled={pending || (!dirty && !hasSourceDraft)} onClick={discard}>放弃改动</button>
          <button type="submit" className="btn small" disabled={pending || !dirty}>保存取流网络设置</button>
        </div>
      </form>
      </>}
      {message && <p className="muted" role="status">{message}</p>}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </Group>
  )
}

const HARDWARE_ACCELERATION_REASON: Record<HardwareAccelerationDisableReason, string> = {
  'gpu-crash': '此前检测到 GPU 进程多次异常退出',
  'renderer-crash': '此前检测到渲染进程多次异常退出',
  'unclean-boot': '此前应用启动连续异常中断',
  'manual-safe-restart': '此前手动选择了「以兼容模式重启」',
  'command-line': '本次启动设置了 --disable-gpu 参数或 STREAM_SYNC_DISABLE_GPU 环境变量',
  persisted: '检测到历史安全兼容模式记录',
}

function isHardwareAccelerationState(value: unknown): value is HardwareAccelerationState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.enabled === 'boolean'
    && typeof record.safeModeActive === 'boolean'
    && typeof record.persistedSafeMode === 'boolean'
    && typeof record.forcedByCommandLine === 'boolean'
    && typeof record.recoveryPending === 'boolean'
}

function HardwareAccelerationSection({ state, verified, loadError, loadErrorDetail, onRetry, onStateChange }: {
  state: HardwareAccelerationState | null
  verified: boolean
  loadError: string
  loadErrorDetail: unknown
  onRetry: () => void
  onStateChange: (next: HardwareAccelerationState) => void
}): React.ReactNode {
  const mounted = useMounted()
  const [busy, setBusy] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [error, setError, errorDetail] = useErrorState()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const restoreFocus = useRef(false)

  const cancelConfirm = (): void => {
    restoreFocus.current = true
    setConfirmRestart(false)
  }

  useEffect(() => {
    if (confirmRestart) cancelRef.current?.focus()
    else if (restoreFocus.current) {
      restoreFocus.current = false
      triggerRef.current?.focus()
    }
  }, [confirmRestart])

  useEffect(() => {
    const node = rootRef.current
    if (!confirmRestart || !node) return
    const dialog = node.closest('dialog')
    const scope: HTMLElement = dialog ?? node
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof Element)) return
      if (event.target.closest('dialog') !== dialog) return
      event.preventDefault()
      event.stopPropagation()
      if (!busy && !restarting) cancelConfirm()
    }
    scope.addEventListener('keydown', onKey, true)
    return () => scope.removeEventListener('keydown', onKey, true)
  }, [confirmRestart, busy, restarting])

  if (!state && !loadError) return null

  const recover = async (restart: boolean): Promise<void> => {
    if (busy || restarting || !verified) return
    setBusy(true)
    setError('')
    try {
      const result = await apiClient.recoverHardwareAcceleration(restart)
      if (!mounted.current) return
      if (result.ok) {
        onStateChange(result.value.state)
        setConfirmRestart(false)
        if (result.value.restarting) setRestarting(true)
      } else {
        setError(result)
      }
    } catch (caught) {
      if (mounted.current) setError(displayError(caught, '硬件加速恢复设置保存失败，请重试'))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  if (!state) {
    return (
      <div className="field-stack" ref={rootRef}>
        <div className="row-split">
          <span>硬件加速</span>
          <span className="muted">读取失败</span>
        </div>
        <ReadError error={loadError} detail={loadErrorDetail} onRetry={onRetry} />
      </div>
    )
  }

  const reasonText = state.reason ? HARDWARE_ACCELERATION_REASON[state.reason] : HARDWARE_ACCELERATION_REASON.persisted
  const statusLabel = state.forcedByCommandLine
    ? '已禁用（启动参数强制）'
    : state.safeModeActive
      ? (state.recoveryPending ? '已禁用（待重启恢复）' : '已禁用（安全兼容模式）')
      : state.persistedSafeMode
        ? '已启用（下次启动将降级）'
        : state.probing
          ? '已启用（正在验证稳定性）'
          : '已启用'
  const showCard = state.safeModeActive || state.forcedByCommandLine || state.persistedSafeMode || state.recoveryPending
  const disabled = busy || restarting || !verified

  return (
    <div className="field-stack" ref={rootRef}>
      <div className="row-split">
        <span>硬件加速</span>
        <span className={showCard ? 'note-warn' : 'muted'}>{statusLabel}</span>
      </div>
      {showCard && (
        <div className="safe-mode-card">
          {state.forcedByCommandLine ? (
            <>
              <p className="note-warn">本次启动通过启动参数或环境变量禁用了硬件加速，可能导致高 CPU 占用或播放卡顿</p>
              <p className="muted cli-hint">请移除 --disable-gpu 参数或 STREAM_SYNC_DISABLE_GPU 环境变量后重启应用以恢复硬件加速。</p>
              {state.persistedSafeMode && (
                <>
                  <p className="muted">同时检测到历史安全兼容模式标记，可先清除该标记，避免移除启动参数后仍保持禁用。</p>
                  <div className="row-end">
                    <button type="button" className="btn-quiet small" disabled={disabled} onClick={() => void recover(false)}>
                      清除安全兼容模式标记
                    </button>
                  </div>
                </>
              )}
              {!state.persistedSafeMode && state.recoveryPending && (
                <p className="muted" role="status">已清除安全兼容模式标记，移除启动参数并重启后即可恢复硬件加速。</p>
              )}
            </>
          ) : state.safeModeActive ? (
            <>
              {state.recoveryPending ? (
                <>
                  <p className="note-warn">已安排在下次启动时恢复硬件加速，当前会话仍处于安全兼容模式（重启应用后生效）</p>
                  <p className="muted">若重启后再次发生启动异常，应用仍会自动退回安全兼容模式。</p>
                </>
              ) : (
                <>
                  <p className="note-warn">当前处于安全兼容模式（已禁用硬件加速），可能导致高 CPU 占用或播放卡顿</p>
                  <p className="muted">触发原因：{reasonText}。恢复后若再次发生启动异常，应用仍会自动退回安全兼容模式。</p>
                </>
              )}
              {restarting ? (
                <p className="muted" role="status">正在重启应用以恢复硬件加速…</p>
              ) : confirmRestart ? (
                <div className="field-stack" role="group" aria-label="确认重启以恢复硬件加速">
                  <p className="muted">将结束当前播放并立即重启应用，是否继续？</p>
                  <div className="row-end">
                    <button type="button" className="btn-quiet small" ref={cancelRef} disabled={disabled} onClick={cancelConfirm}>取消</button>
                    <button type="button" className="btn-solid small" disabled={disabled} onClick={() => void recover(true)}>确认立即重启</button>
                  </div>
                </div>
              ) : (
                <div className="row-end">
                  {state.canRecover && (
                    <button type="button" className="btn-quiet small" disabled={disabled} onClick={() => void recover(false)}>
                      恢复硬件加速（重启后生效）
                    </button>
                  )}
                  {state.canRestartToRecover && (
                    <button type="button" className="btn-solid small" ref={triggerRef} disabled={disabled} onClick={() => setConfirmRestart(true)}>
                      {state.recoveryPending ? '立即重启应用' : '重新启用硬件加速并重启'}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="note-warn">本次运行检测到异常，下次启动将自动进入安全兼容模式（禁用硬件加速）</p>
              <p className="muted">触发原因：{reasonText}。若驱动或环境问题已排除，可取消下次降级。</p>
              <div className="row-end">
                <button type="button" className="btn-quiet small" disabled={disabled} onClick={() => void recover(false)}>
                  保持硬件加速（取消下次降级）
                </button>
              </div>
            </>
          )}
          {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
        </div>
      )}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={onRetry} />}
    </div>
  )
}

function Decoding(): React.ReactNode {
  const windows = isWindows()
  const mounted = useMounted()
  const [state, setState] = useRemembered<DecoderPreferenceState | null>('decoder', null)
  const [hwState, setHwState] = useRemembered<HardwareAccelerationState | null>('hardware-acceleration', null)
  const [hwVerified, setHwVerified] = useState(false)
  const [pending, setPending] = useState(() => state === null)
  const [error, setError, errorDetail] = useErrorState()
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const [hwLoadError, setHwLoadError, hwLoadErrorDetail] = useErrorState()
  const refresh = async (): Promise<void> => {
    setPending(true)
    setHwVerified(false)
    setLoadError('')
    setHwLoadError('')
    try {
      const [decoderSettled, hwSettled] = await Promise.allSettled([
        apiClient.getDecoderPreferences(),
        apiClient.getHardwareAccelerationState(),
      ])
      if (!mounted.current) return
      let decoderOk = false
      if (decoderSettled.status === 'fulfilled') {
        if (decoderSettled.value.ok) {
          setState(decoderSettled.value.value)
          decoderOk = true
        } else {
          setLoadError(decoderSettled.value)
        }
      } else {
        setLoadError(displayError(decoderSettled.reason, '解码设置读取失败，请重试'))
      }
      if (hwSettled.status === 'fulfilled') {
        if (hwSettled.value.ok) {
          if (isHardwareAccelerationState(hwSettled.value.value)) {
            setHwState(hwSettled.value.value)
            setHwVerified(true)
          } else {
            // Clear stale remembered cache when an unconfigured bridge returns an empty payload.
            setHwState(null)
          }
        } else if (decoderOk) {
          setHwLoadError(hwSettled.value)
        }
      } else if (decoderOk) {
        setHwLoadError(displayError(hwSettled.reason, '硬件加速状态读取失败，请重试'))
      }
    } finally { if (mounted.current) setPending(false) }
  }
  useEffect(() => { void refresh() }, [])
  useEffect(() => {
    if (!hwVerified || !hwState?.probing) return
    let polls = 0
    const timer = setInterval(() => {
      polls += 1
      const exhausted = polls >= 6
      void apiClient.getHardwareAccelerationState().then(result => {
        if (!mounted.current) return
        if (result.ok && isHardwareAccelerationState(result.value)) {
          setHwState(result.value)
          if (!result.value.probing) { clearInterval(timer); return }
        }
        if (exhausted) {
          clearInterval(timer)
          setHwVerified(false)
          setHwLoadError('硬件加速验证状态暂时无法刷新，请重试')
        }
      }).catch(() => {
        if (mounted.current && exhausted) {
          clearInterval(timer)
          setHwVerified(false)
          setHwLoadError('硬件加速验证状态暂时无法刷新，请重试')
        }
      })
    }, 1_000)
    return () => clearInterval(timer)
  }, [hwVerified, hwState?.probing, mounted, setHwState, setHwLoadError])
  const save = async (update: DecoderPreferenceUpdate): Promise<void> => {
    if (pending || !state) return
    setPending(true)
    setError('')
    try {
      const result = await apiClient.setDecoderPreferences(update)
      if (result.ok) remember('decoder', result.value)
      if (!mounted.current) return
      if (!result.ok) setError(result)
    } catch (caught) {
      if (mounted.current) setError(displayError(caught, '解码设置保存失败，请重试'))
    } finally { if (mounted.current) setPending(false) }
  }
  const hwDisabled = hwState?.enabled === false
  return (
    <Group title="解码">
      {!state && !loadError && <p className="muted" role="status">正在读取解码设置</p>}
      <Switch label="软件解码" detail="画面出现花屏、绿屏或黑屏时启用，重启应用后生效"
        checked={state?.mode === 'software'} disabled={pending || !state} onChange={(on) => void save({ mode: on ? 'software' : 'auto' })} />
      {state?.forcedByCommandLine ? (
        <p className="muted cli-hint">本次启动通过命令行参数强制使用软件解码，移除 --disable-accelerated-video-decode 并重启后按上方设置生效</p>
      ) : state?.restartRequired && (
        <p className="note-warn">重启后改为{modeName(state.mode)}，当前仍是{modeName(state.effectiveMode)}</p>
      )}
      {hwDisabled && state?.mode === 'software' && !state.restartRequired && !state.forcedByCommandLine && (
        <p className="muted">已启用软件解码；即使后续恢复硬件加速，也会保持软件解码</p>
      )}
      {windows && (
        <>
          <Switch
            label="防全屏闪烁兼容模式"
            detail="已默认关闭视频硬件覆盖层；若 Windows 全屏播放仍出现画面闪烁、闪白或刷新率异常（如开启 G-Sync、FreeSync 或 HDR），请启用此项关闭 DirectComposition 合成（仍保留硬件解码），重启应用后生效"
            checked={state?.directComposition === 'disabled'}
            disabled={pending || !state}
            onChange={(on) => void save({ directComposition: on ? 'disabled' : 'auto' })}
          />
          {state?.directCompositionForcedByCommandLine ? (
            <p className="muted cli-hint">本次启动通过命令行参数 --disable-direct-composition 禁用了 DirectComposition 合成，移除该启动参数并重启后按上方设置生效</p>
          ) : state?.directCompositionRestartRequired && (
            <p className="note-warn">
              {state.directComposition === 'disabled'
                ? '重启后启用防全屏闪烁兼容模式，当前仍是默认合成模式'
                : '重启后恢复默认合成模式，当前仍是防全屏闪烁兼容模式'}
            </p>
          )}
        </>
      )}
      <HardwareAccelerationSection
        state={hwState}
        verified={hwVerified}
        loadError={loadError ? '' : hwLoadError}
        loadErrorDetail={loadError ? undefined : hwLoadErrorDetail}
        onRetry={() => void refresh()}
        onStateChange={(next) => { setHwState(next); setHwVerified(true); setHwLoadError('') }}
      />
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
    </Group>
  )
}

const SOURCE_NAME = { external: '自定义', managed: '已更新', bundled: '内置', PATH: '系统' } as const
const NETWORK_UPDATE_ERROR_REASONS = new Set([
  'proxy-unreachable',
  'proxy-rejected',
  'proxy-unsupported',
  'rate-limited',
  'tls-certificate',
  'timeout',
  'network-interrupted',
  'http-status',
  'network',
])

function isNetworkRelatedUpdateError(reason: ToolsStatus['update']['errorReason']): boolean {
  return !reason || NETWORK_UPDATE_ERROR_REASONS.has(reason)
}

const VALID_UPDATE_PHASES = new Set([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'ready',
  'current',
  'restored',
  'cancelled',
  'error',
])
const VALID_PROVIDER_SOURCES = new Set(['external', 'bundled', 'none'])
const VALID_UPDATE_ERROR_REASONS = new Set([
  'proxy-unreachable',
  'proxy-rejected',
  'proxy-unsupported',
  'rate-limited',
  'tls-certificate',
  'timeout',
  'network-interrupted',
  'http-status',
  'untrusted-destination',
  'file-locked',
  'storage',
  'checksum',
  'verification',
  'release',
  'limit',
  'network',
])
const VALID_EGRESS_MODES = new Set(['platform', 'system', 'custom', 'direct'])
const VALID_EGRESS_PROTOCOLS = new Set(['http', 'https', 'socks5', 'direct', 'unsupported', 'unavailable'])
const VALID_EGRESS_PROBLEMS = new Set(['socks4-unsupported', 'proxy-type-unsupported', 'proxy-resolution-failed'])

function isValidToolsStatus(value: unknown): value is ToolsStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<ToolsStatus>
  if (!Array.isArray(candidate.tools)) return false
  for (const tool of candidate.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false
    if (typeof tool.name !== 'string' || typeof tool.version !== 'string' || typeof tool.available !== 'boolean'
      || typeof tool.source !== 'string' || !Object.hasOwn(SOURCE_NAME, tool.source)) return false
  }
  const update = candidate.update
  if (!update || typeof update !== 'object' || Array.isArray(update)) return false
  if (typeof update.phase !== 'string' || !VALID_UPDATE_PHASES.has(update.phase)
    || typeof update.message !== 'string'
    || typeof update.downloadedBytes !== 'number' || !Number.isFinite(update.downloadedBytes)
    || typeof update.totalBytes !== 'number' || !Number.isFinite(update.totalBytes)
    || (update.bytesPerSecond !== undefined && (typeof update.bytesPerSecond !== 'number' || !Number.isFinite(update.bytesPerSecond)))
    || (update.downloadedVersion !== undefined && typeof update.downloadedVersion !== 'string')
    || (update.activeVersion !== undefined && typeof update.activeVersion !== 'string')
    || (update.previousVersion !== undefined && typeof update.previousVersion !== 'string')
    || (update.errorReason !== undefined && (typeof update.errorReason !== 'string' || !VALID_UPDATE_ERROR_REASONS.has(update.errorReason)))
    || (update.errorHint !== undefined && typeof update.errorHint !== 'string')) return false
  if (candidate.bundledYtdlpVersion !== undefined && typeof candidate.bundledYtdlpVersion !== 'string') return false
  if (candidate.canRestoreBundled !== undefined && typeof candidate.canRestoreBundled !== 'boolean') return false
  if (candidate.bundledAvailable !== undefined && typeof candidate.bundledAvailable !== 'boolean') return false
  if (candidate.externalYtdlp !== undefined && typeof candidate.externalYtdlp !== 'boolean') return false
  if (candidate.fixturesAvailable !== undefined && typeof candidate.fixturesAvailable !== 'boolean') return false
  if (candidate.provider !== undefined) {
    const provider = candidate.provider
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)
      || typeof provider.available !== 'boolean'
      || typeof provider.source !== 'string' || !VALID_PROVIDER_SOURCES.has(provider.source)
      || (provider.version !== undefined && typeof provider.version !== 'string')) return false
  }
  if (candidate.updateEgress !== undefined) {
    const egress = candidate.updateEgress
    if (!egress || typeof egress !== 'object' || Array.isArray(egress)
      || typeof egress.label !== 'string'
      || typeof egress.mode !== 'string' || !VALID_EGRESS_MODES.has(egress.mode)
      || typeof egress.protocol !== 'string' || !VALID_EGRESS_PROTOCOLS.has(egress.protocol)
      || typeof egress.fallbackDirect !== 'boolean'
      || (egress.detail !== undefined && typeof egress.detail !== 'string')
      || (egress.problem !== undefined && (typeof egress.problem !== 'string' || !VALID_EGRESS_PROBLEMS.has(egress.problem)))) return false
  }
  return true
}

function formatToolBytes(bytes: number): string {
  if (bytes < 1_048_576) return `${Math.max(0, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1_048_576).toFixed(1)} MB`
}

function formatToolSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`
  if (bytesPerSecond < 1_048_576) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`
  return `${(bytesPerSecond / 1_048_576).toFixed(2)} MB/s`
}

export function Tools({ onOpenNetwork }: { onOpenNetwork?: () => void } = {}): React.ReactNode {
  const session = useSession()
  const { playbackDiagnostics } = useSessionSnapshot()
  const mounted = useMounted()
  const [status, setStatus] = useRemembered<ToolsStatus | null>('tools-status', null)
  const [action, setAction] = useState<'update' | 'restore' | null>(null)
  const [lastFailedAction, setLastFailedAction] = useRemembered<'update' | 'previous' | 'bundled' | null>('tools-last-failed-action', null)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError, errorDetail] = useErrorState()
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const requestRevision = useRef(0)
  const activeRefreshes = useRef(new Set<Promise<void>>())
  const actionInFlight = useRef(false)
  const cancelInFlight = useRef(false)
  const pendingNetworkRefresh = useRef(false)
  const exportPending = useRef(false)
  const [exporting, setExporting] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [exportError, setExportError, exportErrorDetail] = useErrorState()
  const updating = action === 'update' || (!!status && ['checking', 'downloading', 'verifying'].includes(status.update.phase))
  const updatingRef = useRef(updating)
  updatingRef.current = updating
  const previousUpdating = useRef(updating)
  const running = action !== null || updating
  const refresh = async (): Promise<void> => {
    const revision = ++requestRevision.current
    setLoadError('')
    let run!: Promise<void>
    run = (async () => {
      try {
        const result = await apiClient.getToolsStatus()
        if (!mounted.current || revision !== requestRevision.current) return
        if (result.ok && isValidToolsStatus(result.value)) {
          setStatus(result.value)
          if (result.value.update.phase !== 'error') setLastFailedAction(null)
        } else {
          setLoadError(result.ok ? '取流工具状态读取失败，请重试' : result)
        }
      } catch (caught) {
        if (mounted.current && revision === requestRevision.current) setLoadError(displayError(caught, '取流工具状态读取失败，请重试'))
      }
    })().finally(() => {
      activeRefreshes.current.delete(run)
    })
    activeRefreshes.current.add(run)
    await run
  }
  useEffect(() => {
    const unsubscribe = apiClient.subscribeFeatures(event => {
      if (event.topic !== 'network-preferences-changed') return
      if (actionInFlight.current || updatingRef.current) pendingNetworkRefresh.current = true
      else void refresh()
    })
    void refresh()
    return () => { requestRevision.current++; unsubscribe() }
  }, [])
  useEffect(() => {
    if (previousUpdating.current && !updating && pendingNetworkRefresh.current && !actionInFlight.current) {
      pendingNetworkRefresh.current = false
      void refresh()
    }
    previousUpdating.current = updating
  }, [updating])
  useEffect(() => {
    if (!updating) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const waitIdleRefreshes = async (): Promise<void> => {
      while (activeRefreshes.current.size > 0) {
        await Promise.allSettled([...activeRefreshes.current])
      }
    }
    const schedule = (): void => {
      if (!active || !mounted.current) return
      timer = setTimeout(() => { void poll() }, 400)
    }
    const poll = async (): Promise<void> => {
      await waitIdleRefreshes()
      if (!active || !mounted.current) return
      await refresh()
      schedule()
    }
    if (activeRefreshes.current.size > 0) {
      void waitIdleRefreshes().finally(() => schedule())
    } else {
      schedule()
    }
    return () => { active = false; clearTimeout(timer) }
  }, [updating, mounted])
  const act = async (target?: 'previous' | 'bundled'): Promise<void> => {
    if (running || actionInFlight.current) return
    actionInFlight.current = true
    setAction(target ? 'restore' : 'update')
    setError('')
    try {
      const result = target ? await apiClient.restoreYtdlp(target) : await apiClient.updateYtdlp()
      if (result.ok && isValidToolsStatus(result.value)) {
        remember('tools-status', result.value)
        remember('tools-last-failed-action', result.value.update.phase === 'error' ? (target ?? 'update') : null)
      }
      if (!mounted.current) return
      requestRevision.current++
      if (result.ok && isValidToolsStatus(result.value)) {
        setStatus(result.value)
        setLoadError('')
        setLastFailedAction(result.value.update.phase === 'error' ? (target ?? 'update') : null)
      } else {
        setError(result.ok ? (target ? '恢复版本结果异常，请重试' : '更新 yt-dlp 结果异常，请重试') : result)
      }
    } catch (caught) {
      if (mounted.current) {
        requestRevision.current++
        setError(displayError(caught, target ? '恢复版本失败，请重试' : '更新 yt-dlp 失败，请重试'))
      }
    } finally {
      actionInFlight.current = false
      if (mounted.current) {
        setAction(null)
        if (pendingNetworkRefresh.current) {
          pendingNetworkRefresh.current = false
          void refresh()
        }
      }
    }
  }
  const cancel = async (): Promise<void> => {
    if (!updating || cancelling || cancelInFlight.current) return
    cancelInFlight.current = true
    setCancelling(true)
    setError('')
    try {
      const result = await apiClient.cancelYtdlpUpdate()
      if (!mounted.current) return
      requestRevision.current++
      if (result.ok && isValidToolsStatus(result.value)) {
        setStatus(result.value)
        setLoadError('')
        setLastFailedAction(null)
      } else {
        setError(result.ok ? '取消更新结果异常，请重试' : result)
      }
    } catch (caught) {
      if (mounted.current) {
        requestRevision.current++
        setError(displayError(caught, '取消更新失败，请重试'))
      }
    } finally {
      cancelInFlight.current = false
      if (mounted.current) setCancelling(false)
    }
  }
  const update = status?.update
  const egress = status?.updateEgress
  const showProvider = Boolean(status?.provider && (status.tools.length > 0 || status.provider.version))
  const rollbackSummary = status?.externalYtdlp
    ? '当前使用自定义 yt-dlp，在线更新与版本回滚不会覆盖自定义路径'
    : update?.activeVersion
      ? `当前已启用更新版 yt-dlp ${update.activeVersion}${update.previousVersion ? `，可恢复上一版本 ${update.previousVersion}` : ''}${status?.bundledAvailable ? `，或恢复内置版本${status.bundledYtdlpVersion ? ` ${status.bundledYtdlpVersion}` : ''}` : ''}`
      : update?.previousVersion
        ? `当前使用内置版本${status?.bundledYtdlpVersion ? ` ${status.bundledYtdlpVersion}` : ''}，可随时恢复上一版本 ${update.previousVersion}`
        : ''
  const retryRestoreTarget = lastFailedAction === 'previous' || lastFailedAction === 'bundled' ? lastFailedAction : undefined
  const retryLabel = retryRestoreTarget === 'previous' ? '重试恢复上一版本' : retryRestoreTarget === 'bundled' ? '重试恢复内置版本' : '重试更新'
  const showNetworkShortcut = Boolean(onOpenNetwork && !retryRestoreTarget && isNetworkRelatedUpdateError(update?.errorReason))
  const determinate = update?.phase === 'verifying' || (update?.phase === 'downloading' && update.totalBytes > 0)
  const percent = update?.phase === 'verifying'
    ? 100
    : update?.phase === 'downloading' && update.totalBytes > 0
      ? Math.min(100, Math.max(0, Math.floor(update.downloadedBytes * 100 / update.totalBytes)))
      : undefined
  const progressTitle = update?.phase === 'downloading'
    ? (update.downloadedVersion ? `正在下载 yt-dlp ${update.downloadedVersion}` : update.message || '正在下载…')
    : update?.phase === 'verifying' ? '正在校验 yt-dlp…' : update?.message || '正在检查更新…'
  const exportReport = async (): Promise<void> => {
    if (exportPending.current) return
    exportPending.current = true
    setExporting(true)
    setExportMessage('')
    setExportError('')
    let url: string | undefined
    try {
      const result = await apiClient.getAcquisitionDiagnostics()
      if (!mounted.current) return
      if (!result.ok) { setExportError(displayError(result, '诊断报告暂时无法生成，请重试')); return }
      const report = createFeedbackReport(result.value, session.exportPlaybackDiagnostics())
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
      url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'Fy1Sync-diagnostics.json'
      link.click()
      setExportMessage('诊断报告已导出')
    } catch (error) {
      if (mounted.current) setExportError(displayError(error, '诊断报告导出失败，请重试'))
    } finally {
      if (url) URL.revokeObjectURL(url)
      exportPending.current = false
      if (mounted.current) setExporting(false)
    }
  }
  return (
    <Group title="取流工具">
      {!status && !loadError && <p className="muted" role="status">正在读取取流工具状态</p>}
      {status?.tools.length === 0 && !loadError && <p className="muted">暂无取流工具</p>}
      <dl className="facts">
        {status?.tools.map((tool) => (
          <div key={tool.name}><dt>{tool.name}</dt><dd className="num">{tool.version}<span className="muted"> · {SOURCE_NAME[tool.source]}</span></dd></div>
        ))}
        {showProvider && status?.provider && (
          <div>
            <dt>bgutil-ytdlp-pot-provider</dt>
            <dd className="num">
              {status.provider.available ? (
                status.provider.source === 'external'
                  ? <>{status.provider.version && status.provider.version !== '外部配置' ? status.provider.version : '已启用'}<span className="muted"> · 外部配置</span></>
                  : <>{status.provider.version || '已就绪'}<span className="muted"> · 内置</span></>
              ) : '不可用'}
            </dd>
          </div>
        )}
        {egress && (
          <div>
            <dt>更新代理出口</dt>
            <dd className={egress.problem ? 'note-warn' : undefined}>{egress.label}</dd>
          </div>
        )}
      </dl>
      {status?.tools.some((tool) => tool.name === 'ffmpeg' && tool.source !== 'bundled') && (
        <p className="note-warn">正在使用外部 ffmpeg，请确认它会校验 HTTPS 证书</p>
      )}
      {egress?.detail && (
        <p className={egress.problem ? 'note-warn' : 'muted'}>{egress.detail}</p>
      )}
      {rollbackSummary && <p className="muted">{rollbackSummary}</p>}
      <div className="row-end">
        <button type="button" className="btn-quiet small" disabled={running || !update?.previousVersion}
          title={update?.previousVersion ? `恢复至上一版本 ${update.previousVersion}` : undefined}
          onClick={() => void act('previous')}>恢复上一版本</button>
        <button type="button" className="btn-quiet small" disabled={running || !update?.activeVersion || status?.canRestoreBundled === false}
          title={status?.bundledYtdlpVersion ? `恢复至内置版本 ${status.bundledYtdlpVersion}` : undefined}
          onClick={() => void act('bundled')}>恢复内置版本</button>
        <button type="button" className="btn-solid small" disabled={running || !status} onClick={() => void act()}>更新 yt-dlp</button>
      </div>
      {updating ? (
        <div className="tool-update-card">
          <div className="tool-update-head">
            <span className="tool-update-title" role="status">{progressTitle}</span>
            {percent !== undefined && <span className="tool-update-pct num">{percent}%</span>}
          </div>
          <div
            className={`tool-progress-track${determinate ? '' : ' is-indeterminate'}`}
            role="progressbar"
            aria-label="yt-dlp 更新进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div className="tool-progress-fill" style={percent !== undefined ? { width: `${percent}%` } : undefined} />
          </div>
          <div className="tool-update-foot">
            <span className="tool-update-stats num muted">
              {update?.phase === 'downloading' ? (
                <>
                  <span>{formatToolBytes(update.downloadedBytes)}{update.totalBytes > 0 ? ` / ${formatToolBytes(update.totalBytes)}` : ''}</span>
                  {update.bytesPerSecond && update.bytesPerSecond > 0 ? <span className="tool-update-speed">{formatToolSpeed(update.bytesPerSecond)}</span> : null}
                </>
              ) : update?.phase === 'verifying' ? '校验 SHA256 与可执行版本' : '正在连接 GitHub 官方发布源'}
            </span>
            <button type="button" className="btn-quiet small" disabled={cancelling} onClick={() => void cancel()}>
              {cancelling ? '正在取消…' : '取消'}
            </button>
          </div>
        </div>
      ) : update && update.phase === 'error' ? (
        <div className="tool-update-card">
          <p className="form-error" role="status">
            <ErrorText error={update.errorDetail ?? { message: update.message }} message={update.message} />
          </p>
          {update.errorHint && <p className="muted">{update.errorHint}</p>}
          <div className="row-end">
            {showNetworkShortcut && (
              <button type="button" className="btn-quiet small" disabled={running} onClick={onOpenNetwork}>
                前往网络设置
              </button>
            )}
            <button
              type="button"
              className="btn-quiet small"
              disabled={running || !status || (retryRestoreTarget === 'previous' && !update.previousVersion) || (retryRestoreTarget === 'bundled' && !update.activeVersion)}
              onClick={() => void act(retryRestoreTarget)}
            >
              {retryLabel}
            </button>
          </div>
        </div>
      ) : update && update.phase !== 'idle' && (
        <p className="muted" role="status">{update.message}</p>
      )}
      {loadError && <ReadError error={loadError} detail={loadErrorDetail} onRetry={() => void refresh()} />}
      {error && <p className="form-error" role="alert"><ErrorText error={errorDetail ?? error} message={error} /></p>}
      {(playbackDiagnostics.official || playbackDiagnostics.commentary) && <dl className="facts">
        {(['official', 'commentary'] as const).map(role => {
          const stall = playbackDiagnostics[role]
          return stall && <div key={role}>
            <dt>{role === 'official' ? '画面' : '解说'}最近卡顿</dt>
            <dd>{(stall.durationMs / 1000).toFixed(1)} 秒{stall.ongoing ? '（尚未恢复）' : ''}，{stall.hint}</dd>
          </div>
        })}
      </dl>}
      <p className="muted">诊断报告仅保存到本机</p>
      <div className="row-end">
        <button type="button" className="btn-quiet small" disabled={exporting} onClick={() => void exportReport()}>
          {exporting ? '正在导出' : '导出诊断报告'}
        </button>
      </div>
      {exportMessage && <p className="muted" role="status">{exportMessage}</p>}
      {exportError && <p className="form-error" role="alert"><ErrorText error={exportErrorDetail ?? exportError} message={exportError} /></p>}
    </Group>
  )
}
