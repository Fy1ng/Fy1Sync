import { ErrorText, useErrorState } from '../ui/ErrorDetails'
import type { FeedbackTrigger } from '../ui/feedbackEntry'
import { displayError } from '../core/errorDetails'
/**
 * 设置: everything that is not watching, in one window. Sections run across the top; each
 * keeps its own pages down the left. Nothing here is needed to start watching.
 *
 * Frame matching regions are configured in place while both streams stay loaded.
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import type { DecoderPreferenceState, DecoderPreferenceUpdate } from '../../electron/decoderPreferences'
import type { HardwareAccelerationDisableReason, HardwareAccelerationState } from '../../electron/startupGuard'
import { isWindows } from '../app/platform'
import type { NetworkPreferencePatch, NetworkPreferenceState } from '../../electron/networkPreferences'
import { DEFAULT_MEDIA_NETWORK, isMaskedProxyUrl, isPlatformProxyEnabled, MASKED_PROXY_PREFIX, PROXY_URL_KEYS, proxyUrlHasCredentials, validMediaProxyUrl, type MediaNetworkOptions, type ProxyUrlKey } from '../../server/mediaNetworkOptions'
import type { LoginPlatform, LoginStatus } from '../../electron/login'
import type { ToolsStatus } from '../../electron/toolsService'
import { DOUYIN_LOGIN_CHANGED_EVENT, type DouyinSendState } from '../core/douyinMessage'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { AppUpdateSettings } from './about/AppUpdate'
import { FeedbackReport } from './about/FeedbackReport'
import { CaptureSettings } from './capture/Capture'
import { DouyuDesk } from './douyu/DouyuDesk'
import { RoomInsights } from './insights/RoomInsights'
import { PlatformRoomInsights } from './insights/PlatformRoomInsights'
import { DanmakuRecords, type RecordsTab } from './records/DanmakuRecords'
import { Range, Segmented, Sheet, SideTabs, Switch, useSlidingIndicator } from './kit'
import { canAnimateElement, EASE_OUT } from './motion'
import { remember, useRemembered } from '../app/remembered'
import { FrameHashSettings } from './FrameHashSettings'
import { ToolUpdateProgressCollapse } from './ToolUpdateProgress'
import { isReadOnlyDanmakuRoom } from '../../server/danmaku/types'
import { PlatformAccount } from './login/PlatformAccount'
import { refreshLoginStatus } from './login/status'
import { AccountAvatar, BrowserImportButton, BrowserLoginImportProvider, ManualCookieImportButton } from './login/BrowserLoginImport'
import { ReadError } from './ReadError'
import { InlineConfirm } from './InlineConfirm'
import {
  autoAlignMaxOffsetForRetention,
  BUFFER_RETENTION_PRESETS,
  DEFAULT_BUFFER_RETENTION_SECONDS,
  MAX_BUFFER_RETENTION_SECONDS,
  MIN_BUFFER_RETENTION_SECONDS,
  SOURCE_ROLES,
} from '../core/types'
import { ShortcutSettings } from './ShortcutSettings'
import { DockCustomizer } from './DockCustomizer'
import { PluginSettingsSection } from './plugins/PluginSettingsSection'
import { usePluginHost } from '../plugins/pluginHost'
import { buildSettingsSearchCatalog, searchSettingsCatalog, type SettingsSearchEntry } from './settingsSearch'
import { setSavedRoomNotify, useSavedRoomsState } from './savedRooms'
import { PLATFORM_LABEL } from './sources'
import { applyLiveNotices, syncLiveNotices, useLiveNotices } from './douyu/followingNotices'
import type { PlatformId } from '../core/types'

export type BuiltinSettingsSection = 'accounts' | 'plugins' | 'records' | 'insights' | 'frame-matching' | 'general'
export type SettingsSection = BuiltinSettingsSection
export type GeneralPage = 'playback' | 'capture' | 'network' | 'shortcuts' | 'about'

/** Where 设置 opens, and for 弹幕记录 which page and user. */
export interface SettingsTarget {
  section: SettingsSection
  general?: GeneralPage
  account?: LoginPlatform
  accountSubTab?: string
  pluginId?: string
  pluginSubTab?: string
  focusGroup?: string
  records?: { tab: RecordsTab; uid?: string }
  focusFeedback?: number
  feedbackTrigger?: FeedbackTrigger | null
  focusCompat?: number
}

const BUILTIN_SECTIONS: { id: BuiltinSettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'accounts', label: '账号' },
  { id: 'plugins', label: '插件' },
  { id: 'records', label: '弹幕记录' },
  { id: 'insights', label: '房间数据' },
  { id: 'frame-matching', label: '画面匹配' },
]

export function SettingsSheet({ target, room, onClose, onWatch, onFill, onStartOnboarding, onOpenFavorites }: {
  target: SettingsTarget
  /** The connected danmaku room; 房间数据 and 弹幕记录 are about it. */
  room: string | null
  onClose: () => void
  onWatch: (room: string) => void
  onFill: (text: string) => void
  onStartOnboarding?: () => void
  onOpenFavorites?: () => void
}): React.ReactNode {
  const { runtime: pluginRuntime, settingsSections, playerDockActions, giftProviders } = usePluginHost()
  const sections: { id: SettingsSection; label: string }[] = BUILTIN_SECTIONS
  const normalizeSection = (raw: string): SettingsSection => (
    BUILTIN_SECTIONS.some(item => item.id === raw) ? raw as SettingsSection : 'general'
  )
  const [section, setSection] = useState<SettingsSection>(() => normalizeSection(target.section))
  const effectiveSection: SettingsSection = normalizeSection(section)
  const [feedbackScrollToken, setFeedbackScrollToken] = useState<number>(() => target.focusFeedback ?? 0)
  const [feedbackTrigger, setFeedbackTrigger] = useState<FeedbackTrigger | null>(() => target.feedbackTrigger ?? null)
  const [compatFocusToken, setCompatFocusToken] = useState<number>(() => target.focusCompat ?? 0)
  const overrideSeqRef = useRef(1)
  const nextOverrideToken = (): number => {
    overrideSeqRef.current += 1
    return overrideSeqRef.current
  }
  const [generalOverride, setGeneralOverride] = useState<{ page: GeneralPage; token: number } | null>(() => (
    target.general ? { page: target.general, token: target.focusFeedback ?? target.focusCompat ?? 1 } : null
  ))
  const [accountOverride, setAccountOverride] = useState<{ account?: LoginPlatform; subTab?: string; token: number } | null>(() => (
    target.account || target.accountSubTab ? { account: target.account, subTab: target.accountSubTab, token: 1 } : null
  ))
  const [pluginOverride, setPluginOverride] = useState<{ pluginId?: string; subTab?: string; token: number } | null>(() => (
    target.pluginId || target.pluginSubTab ? { pluginId: target.pluginId, subTab: target.pluginSubTab, token: 1 } : null
  ))
  const [groupFocus, setGroupFocus] = useState<{ label: string; token: number } | null>(() => (
    target.focusGroup ? { label: target.focusGroup, token: 1 } : null
  ))
  const [searchQuery, setSearchQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchBoxRef = useRef<HTMLDivElement | null>(null)
  const tabsRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const bodyAnimRef = useRef<Animation | null>(null)
  const prevSectionRef = useRef(effectiveSection)
  const { box: tabBox, animate: tabAnimate } = useSlidingIndicator(tabsRef, effectiveSection)
  const huya = isReadOnlyDanmakuRoom(room)

  const searchCatalog = useMemo(
    () => buildSettingsSearchCatalog({
      plugins: pluginRuntime.plugins,
      settingsSections,
      playerDockActions,
      hasGiftProviders: giftProviders.length > 0,
    }),
    [pluginRuntime.plugins, settingsSections, playerDockActions, giftProviders.length],
  )
  const searchMatches = useMemo(
    () => searchSettingsCatalog(searchCatalog, searchQuery),
    [searchCatalog, searchQuery],
  )

  useEffect(() => {
    setSection(normalizeSection(target.section))
    if (target.general) {
      setGeneralOverride({ page: target.general, token: nextOverrideToken() })
    }
    if (target.account || target.accountSubTab) {
      setAccountOverride({ account: target.account, subTab: target.accountSubTab, token: nextOverrideToken() })
    }
    if (target.pluginId || target.pluginSubTab) {
      setPluginOverride({ pluginId: target.pluginId, subTab: target.pluginSubTab, token: nextOverrideToken() })
    }
    if (target.focusGroup) {
      setGroupFocus({ label: target.focusGroup, token: nextOverrideToken() })
    }
    if (target.focusCompat !== undefined) {
      setCompatFocusToken(current => Math.max(current + 1, target.focusCompat!))
    }
    if (target.focusFeedback !== undefined) {
      setFeedbackScrollToken(current => Math.max(current + 1, target.focusFeedback!))
    }
    if (target.feedbackTrigger !== undefined) {
      setFeedbackTrigger(target.feedbackTrigger ?? null)
    } else if (target.focusFeedback === undefined) {
      setFeedbackTrigger(null)
    }
  }, [target])
  useEffect(() => { remember('settings:section', effectiveSection) }, [effectiveSection])
  useEffect(() => { setSearchActiveIndex(0) }, [searchQuery])

  // Ctrl+K / Cmd+K inside the Settings sheet focuses the search bar.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Close search dropdown when clicking outside the search box.
  useEffect(() => {
    if (!searchOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (searchBoxRef.current && event.target instanceof Node && !searchBoxRef.current.contains(event.target)) {
        setSearchOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [searchOpen])

  // Scroll & briefly highlight a targeted settings group after search jump or direct navigation.
  useEffect(() => {
    if (!groupFocus) return
    const label = groupFocus.label
    let timer: ReturnType<typeof setTimeout> | null = null
    const frame = requestAnimationFrame(() => {
      const body = bodyRef.current
      if (!body) return
      const candidates = body.querySelectorAll<HTMLElement>('section.group[aria-label], section[aria-label]')
      const matched = [...candidates].find(node => node.getAttribute('aria-label') === label)
      if (!matched) return
      matched.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
      matched.classList.remove('is-search-hit')
      void matched.offsetWidth
      matched.classList.add('is-search-hit')
      timer = setTimeout(() => { matched.classList.remove('is-search-hit') }, 1600)
    })
    return () => {
      cancelAnimationFrame(frame)
      if (timer) clearTimeout(timer)
    }
  }, [groupFocus, effectiveSection, generalOverride, accountOverride, pluginOverride])

  const jumpToSearchEntry = (entry: SettingsSearchEntry): void => {
    const dest = entry.target
    setSection(normalizeSection(dest.section))
    if (dest.general) {
      setGeneralOverride({ page: dest.general, token: nextOverrideToken() })
    }
    if (dest.account || dest.accountSubTab) {
      setAccountOverride({ account: dest.account, subTab: dest.accountSubTab, token: nextOverrideToken() })
    }
    if (dest.pluginId || dest.pluginSubTab) {
      setPluginOverride({ pluginId: dest.pluginId, subTab: dest.pluginSubTab, token: nextOverrideToken() })
    }
    if (dest.focusGroup) {
      setGroupFocus({ label: dest.focusGroup, token: nextOverrideToken() })
    }
    setSearchQuery('')
    setSearchOpen(false)
  }

  const jumpToDockSettings = (): void => {
    setSection('general')
    setGeneralOverride({ page: 'playback', token: nextOverrideToken() })
    setGroupFocus({ label: '底部控制栏', token: nextOverrideToken() })
  }

  const jumpToFeedback = (): void => {
    setSection('general')
    setGeneralOverride({ page: 'about', token: nextOverrideToken() })
    setFeedbackScrollToken(current => current + 1)
  }
  useLayoutEffect(() => {
    if (prevSectionRef.current === effectiveSection) return
    prevSectionRef.current = effectiveSection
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
  }, [effectiveSection])
  useEffect(() => () => { bodyAnimRef.current?.cancel() }, [])
  return (
    <Sheet
      title="设置"
      onClose={onClose}
      wide
      headerActions={
        <button
          type="button"
          className="settings-feedback-jump"
          onClick={jumpToFeedback}
        >
          反馈问题
        </button>
      }
    >
      <div className="settings">
        <div className="settings-header-bar">
          <nav ref={tabsRef} className="settings-tabs" role="tablist" aria-label="设置分区" data-sliding={tabBox ? 'true' : undefined}>
            {sections.map((item) => {
              const active = effectiveSection === item.id
              return (
                <button key={item.id} type="button" role="tab" aria-selected={active}
                  className={active ? 'is-on' : undefined}
                  data-slide-active={active ? 'true' : undefined}
                  onClick={() => { if (item.id !== effectiveSection) setSection(item.id) }}>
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
          <div className="settings-header-tools">
            <div ref={searchBoxRef} className="settings-search">
              <input
                ref={searchInputRef}
                type="search"
                className="text-input settings-search-input"
                aria-label="搜索设置项"
                placeholder="搜索设置项…"
                value={searchQuery}
                onFocus={() => setSearchOpen(true)}
                onChange={(event) => {
                  setSearchQuery(event.target.value)
                  setSearchOpen(true)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    if (searchQuery || searchOpen) {
                      event.preventDefault()
                      event.stopPropagation()
                      setSearchQuery('')
                      setSearchOpen(false)
                    }
                    return
                  }
                  if (!searchQuery.trim() || searchMatches.length === 0) return
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    setSearchActiveIndex(current => (current + 1) % searchMatches.length)
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setSearchActiveIndex(current => (current - 1 + searchMatches.length) % searchMatches.length)
                  } else if (event.key === 'Enter') {
                    event.preventDefault()
                    const chosen = searchMatches[searchActiveIndex] ?? searchMatches[0]
                    if (chosen) jumpToSearchEntry(chosen.entry)
                  }
                }}
              />
              {searchOpen && searchQuery.trim() !== '' && (
                <div className="settings-search-results" role="listbox" aria-label="设置搜索结果">
                  {searchMatches.length === 0 ? (
                    <p className="muted settings-search-empty">未找到与「{searchQuery.trim()}」相关的设置项</p>
                  ) : (
                    searchMatches.map((match, idx) => (
                      <button
                        key={match.entry.id}
                        type="button"
                        role="option"
                        aria-selected={idx === searchActiveIndex}
                        className={`settings-search-item${idx === searchActiveIndex ? ' is-active' : ''}`}
                        onMouseEnter={() => setSearchActiveIndex(idx)}
                        onClick={() => jumpToSearchEntry(match.entry)}
                      >
                        <span className="settings-search-item-title">{match.entry.title}</span>
                        <span className="settings-search-item-path">{match.entry.path}</span>
                        <span className="settings-search-item-desc muted">{match.entry.description}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        <div ref={bodyRef} className="settings-body" role="tabpanel" aria-label={sections.find((item) => item.id === effectiveSection)?.label}>
          {effectiveSection === 'general' && (
            <General
              target={target}
              generalOverride={generalOverride}
              onConsumeGeneralOverride={() => setGeneralOverride(null)}
              compatFocusToken={compatFocusToken}
              feedbackScrollToken={feedbackScrollToken}
              onConsumeFeedbackScroll={() => setFeedbackScrollToken(0)}
              feedbackTrigger={feedbackTrigger}
              onClearFeedbackTrigger={() => setFeedbackTrigger(null)}
              onStartOnboarding={onStartOnboarding ? () => { onClose(); onStartOnboarding() } : undefined}
              onOpenFavorites={onOpenFavorites}
            />
          )}
          {effectiveSection === 'accounts' && (
            <AccountSettings
              target={target}
              accountOverride={accountOverride}
              onConsumeAccountOverride={() => setAccountOverride(null)}
            />
          )}
          {effectiveSection === 'plugins' && (
            <PluginSettingsSection
              room={room}
              requestedPluginId={pluginOverride?.pluginId}
              requestedPluginSubTab={pluginOverride?.subTab}
              requestedToken={pluginOverride?.token}
              onConsumeOverride={() => setPluginOverride(null)}
              onWatch={(next) => { onWatch(next); onClose() }}
              onClose={onClose}
              onOpenDockSettings={jumpToDockSettings}
            />
          )}
          {huya && effectiveSection === 'records' && <p className="settings-empty">弹幕记录仅支持斗鱼</p>}
          {effectiveSection === 'records' && !huya && (
            <DanmakuRecords initialTab={target.records?.tab ?? 'history'} initialUid={target.records?.uid} room={room}
              onFill={(text) => { onFill(text); onClose() }} />
          )}
          {effectiveSection === 'insights' && <>
            {room && !huya && <RoomInsights room={room} />}
            <PlatformRoomInsights room={room} />
          </>}
          {effectiveSection === 'frame-matching' && <div className="settings-page">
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

function AccountSettings({ target, accountOverride, onConsumeAccountOverride }: {
  target: SettingsTarget
  accountOverride: { account?: LoginPlatform; subTab?: string; token: number } | null
  onConsumeAccountOverride: () => void
}): React.ReactNode {
  return (
    <BrowserLoginImportProvider>
      <AccountPages
        target={target}
        accountOverride={accountOverride}
        onConsumeAccountOverride={onConsumeAccountOverride}
      />
    </BrowserLoginImportProvider>
  )
}
function AccountPages({ target, accountOverride, onConsumeAccountOverride }: {
  target: SettingsTarget
  accountOverride: { account?: LoginPlatform; subTab?: string; token: number } | null
  onConsumeAccountOverride: () => void
}): React.ReactNode {
  const [saved, setPlatform] = useRemembered<LoginPlatform>('settings:account-platform', accountOverride?.account ?? target.account ?? 'douyu')
  const [appliedAccountToken, setAppliedAccountToken] = useState<number | undefined>(accountOverride?.token)
  const [pendingPlatform, setPendingPlatform] = useState<LoginPlatform | null>(accountOverride?.account ?? null)
  const consumeRef = useRef(onConsumeAccountOverride)
  consumeRef.current = onConsumeAccountOverride

  if (accountOverride && accountOverride.token !== appliedAccountToken) {
    setAppliedAccountToken(accountOverride.token)
    if (accountOverride.account) setPendingPlatform(accountOverride.account)
  }

  useEffect(() => {
    if (!accountOverride) return
    if (accountOverride.account) setPlatform(accountOverride.account)
    setPendingPlatform(null)
    consumeRef.current()
  }, [accountOverride, setPlatform])

  const desiredPlatform = pendingPlatform ?? saved
  const platform = ACCOUNT_PLATFORMS.some(item => item.id === desiredPlatform) ? desiredPlatform : 'douyu'
  const handleSelectPlatform = (next: LoginPlatform): void => {
    setPendingPlatform(null)
    setPlatform(next)
  }
  const navigation = { label: '账号平台', tabs: ACCOUNT_PLATFORMS, value: platform, onChange: handleSelectPlatform }
  const aside = <BrowserImportButton batch />
  return (
    <SideTabs {...navigation} aside={aside}>
      {platform === 'douyu' ? (
        <DouyuDesk />
      ) : (
        <div className="settings-page">
          {platform === 'youtube' ? <YouTubeAccount /> : platform === 'twitch' ? <TwitchAccount /> : platform === 'douyin' ? <DouyinAccount /> : <PlatformAccount key={platform} platform={platform} />}
        </div>
      )}
    </SideTabs>
  )
}

const GENERAL: { id: GeneralPage; label: string }[] = [
  { id: 'playback', label: '播放与对齐' },
  { id: 'capture', label: '录制与截图' },
  { id: 'network', label: '网络' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'about', label: '关于与维护' },
]

function General({
  target,
  generalOverride,
  onConsumeGeneralOverride,
  compatFocusToken,
  feedbackScrollToken,
  onConsumeFeedbackScroll,
  feedbackTrigger,
  onClearFeedbackTrigger,
  onStartOnboarding,
  onOpenFavorites,
}: {
  target: SettingsTarget
  generalOverride: { page: GeneralPage; token: number } | null
  onConsumeGeneralOverride: () => void
  compatFocusToken: number
  feedbackScrollToken: number
  onConsumeFeedbackScroll: () => void
  feedbackTrigger: FeedbackTrigger | null
  onClearFeedbackTrigger: () => void
  onStartOnboarding?: () => void
  onOpenFavorites?: () => void
}): React.ReactNode {
  const [saved, setPage] = useRemembered<GeneralPage>('settings:general', generalOverride?.page ?? target.general ?? 'playback')
  const page = GENERAL.some(item => item.id === saved) ? saved : 'playback'
  const [feedbackOpen, setFeedbackOpen] = useState<boolean>(() => feedbackScrollToken > 0 || feedbackTrigger !== null)
  const consumeOverrideRef = useRef(onConsumeGeneralOverride)
  consumeOverrideRef.current = onConsumeGeneralOverride
  useEffect(() => {
    if (!generalOverride) return
    setPage(generalOverride.page)
    consumeOverrideRef.current()
  }, [generalOverride, setPage])
  useEffect(() => {
    if (feedbackScrollToken > 0 || feedbackTrigger !== null) setFeedbackOpen(true)
  }, [feedbackScrollToken, feedbackTrigger])
  return (
    <SideTabs label="通用" value={page} onChange={setPage} tabs={GENERAL}>
      <div className="settings-page">
        {page === 'playback' && <PlaybackAndAlign compatFocusToken={compatFocusToken} onOpenFavorites={onOpenFavorites} />}
        {page === 'capture' && <CaptureSettings />}
        {page === 'network' && <Network />}
        {page === 'shortcuts' && <ShortcutSettings />}
        {page === 'about' && <>
          <Group title="关于"><AppUpdateSettings onStartOnboarding={onStartOnboarding} /></Group>
          <Tools onOpenNetwork={() => setPage('network')} />
          <Group title="反馈问题">
            <details
              className="fh-details"
              open={feedbackOpen}
              onToggle={(event) => {
                const isOpen = event.currentTarget.open
                setFeedbackOpen(isOpen)
                if (!isOpen && feedbackScrollToken > 0) onConsumeFeedbackScroll()
              }}
            >
              <summary className="fh-summary">展开反馈表单与脱敏诊断日志</summary>
              {feedbackOpen && (
                <div className="fh-details-body">
                  <FeedbackReport
                    trigger={feedbackTrigger}
                    onClearTrigger={onClearFeedbackTrigger}
                    scrollToken={feedbackScrollToken}
                    onScrollConsumed={onConsumeFeedbackScroll}
                  />
                </div>
              )}
            </details>
          </Group>
        </>}
      </div>
    </SideTabs>
  )
}

function Group({ title, sectionRef, children }: { title: string; sectionRef?: React.RefObject<HTMLElement | null>; children: React.ReactNode }): React.ReactNode {
  return (
    <section ref={sectionRef} className="group" aria-label={title}>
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
    setMessage(logout ? '' : '请在弹出的浏览器窗口中登录，登录完成后将自动关闭窗口（如未自动关闭请手动关闭）')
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
            : youtubeSource === 'browser-import' && youtube?.youtubeKeepalive ? <span className="muted">（手动导入 · 自动续期）</span>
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
      {youtubeSource === 'browser-import' && !youtube?.youtubeKeepalive && (
        <p className="note-warn">
          当前登录态来自浏览器导入，日常浏览器后台会自动轮换 Google 凭据，容易频繁掉线。建议点击「重新登录」改用独立窗口登录以持久保持登录态。
        </p>
      )}
      {youtubeSource === 'browser-import' && youtube?.youtubeKeepalive && (
        <p className="muted">
          当前手动导入的登录态已开启后台自动续期；请勿在原浏览器窗口中继续打开 YouTube，以免触发会话轮换失效。
        </p>
      )}
      <p className="muted">观看会员直播或触发验证时，通过独立窗口登录 YouTube（支持 Chrome、Edge、Firefox，比浏览器导入更稳定）；无内容请先确认代理已开启。</p>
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

type BufferRetentionMode = `${(typeof BUFFER_RETENTION_PRESETS)[number]}` | 'custom'

const BUFFER_RETENTION_OPTIONS: { value: BufferRetentionMode; label: string }[] = [
  ...BUFFER_RETENTION_PRESETS.map((seconds) => ({
    value: `${seconds}` as BufferRetentionMode,
    label: seconds < 60 ? `${seconds} 秒` : `${seconds / 60} 分钟`,
  })),
  { value: 'custom', label: '自定义' },
]

function formatBufferRetentionLabel(seconds: number): string {
  const rounded = Math.round(seconds)
  if (rounded >= 60 && rounded % 60 === 0) return `${rounded} 秒（${rounded / 60} 分钟）`
  return `${rounded} 秒`
}

function isBufferRetentionPreset(seconds: number): boolean {
  return (BUFFER_RETENTION_PRESETS as readonly number[]).includes(seconds)
}

function LiveNotificationSettings({ onOpenFavorites }: { onOpenFavorites?: () => void }): React.ReactNode {
  const mounted = useMounted()
  const session = useSession()
  const { settings } = useSessionSnapshot()
  const { rooms, loading, error: loadError, retry } = useSavedRoomsState()
  const legacyDouyu = useLiveNotices()
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set())
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    void syncLiveNotices()
  }, [])

  const watchableRooms = useMemo(
    () => (rooms ?? []).filter(room => room.platform !== 'direct'),
    [rooms],
  )
  const enabledCount = watchableRooms.filter(room => room.notify === true).length

  const toggleRoomNotify = async (roomId: string, next: boolean): Promise<void> => {
    setBusyIds(prev => new Set(prev).add(roomId))
    setActionError(null)
    try {
      const problem = await setSavedRoomNotify(roomId, next)
      if (mounted.current && problem) setActionError(problem)
    } catch {
      if (mounted.current) setActionError('开播提醒设置更新失败，请稍后重试')
    } finally {
      if (mounted.current) {
        setBusyIds(prev => {
          const copy = new Set(prev)
          copy.delete(roomId)
          return copy
        })
      }
    }
  }

  return (
    <>
      <Switch
        label="开播时发送系统通知"
        detail="收藏夹中已开启提醒的任意平台直播间开播时推送桌面通知；应用内开播卡片不受此开关影响"
        checked={settings.savedRoomSystemNotice}
        onChange={(savedRoomSystemNotice) => session.updateSettings({ savedRoomSystemNotice })}
      />
      <div className="live-notify-summary">
        <span className="muted">
          {rooms === null && loading
            ? '正在读取收藏夹直播间…'
            : rooms === null && loadError
              ? '暂时无法读取收藏夹直播间'
              : watchableRooms.length === 0
                ? '收藏夹中暂无可提醒的直播间，可在收藏夹添加任意平台直播间'
                : `已收藏 ${watchableRooms.length} 个直播间，其中 ${enabledCount} 个已开启开播提醒`}
        </span>
        {onOpenFavorites && (
          <button type="button" className="btn-quiet small" onClick={onOpenFavorites}>
            打开收藏夹
          </button>
        )}
      </div>
      {loadError && <ReadError error={loadError} onRetry={retry} />}
      {actionError && <p className="form-error" role="alert">{actionError}</p>}
      {watchableRooms.length > 0 && (
        <ul className="live-notify-list" aria-label="收藏直播间开播提醒">
          {watchableRooms.map((room) => {
            const roomName = room.metadata?.nickname || room.label
            const platformLabel = PLATFORM_LABEL[room.platform as PlatformId] ?? room.platform
            const status = room.metadata?.status ?? 'unknown'
            const statusText = status === 'live' ? '直播中' : status === 'replay' ? '回放中' : status === 'offline' ? '未开播' : ''
            return (
              <li key={room.id} className="live-notify-row">
                <div className="live-notify-info">
                  <span className="live-notify-name" title={roomName}>{roomName}</span>
                  <span className="plugin-source-tag">{platformLabel}</span>
                  {statusText && (
                    <span className={`live-notify-state${status === 'live' ? ' is-live' : ''}`}>{statusText}</span>
                  )}
                </div>
                <Switch
                  label=""
                  ariaLabel={`开播提醒 ${roomName}`}
                  checked={room.notify === true}
                  disabled={busyIds.has(room.id)}
                  onChange={(checked) => void toggleRoomNotify(room.id, checked)}
                />
              </li>
            )
          })}
        </ul>
      )}
      {(legacyDouyu.enabled || legacyDouyu.monitorError || legacyDouyu.error) && (
        <div className="live-notify-legacy" role={legacyDouyu.error && !legacyDouyu.enabled && !legacyDouyu.monitorError ? 'alert' : 'status'}>
          <div className="live-notify-legacy-text">
            {legacyDouyu.enabled || legacyDouyu.monitorError ? (
              <>
                <span className="muted">
                  {legacyDouyu.monitorError
                    ? `旧版斗鱼关注提醒异常：${legacyDouyu.monitorError}`
                    : '检测到旧版斗鱼关注列表开播提醒仍在运行，建议改用上方跨平台收藏夹提醒。'}
                </span>
                {legacyDouyu.error && (
                  <p className="form-error" role="alert">
                    <ErrorText error={legacyDouyu.errorDetail ?? legacyDouyu.error} message={legacyDouyu.error} />
                  </p>
                )}
              </>
            ) : (
              <p className="form-error">
                旧版斗鱼关注提醒状态读取失败：<ErrorText error={legacyDouyu.errorDetail ?? legacyDouyu.error} message={legacyDouyu.error} />
              </p>
            )}
          </div>
          <div className="live-notify-legacy-actions">
            {legacyDouyu.error && !legacyDouyu.enabled && !legacyDouyu.monitorError && (
              <button
                type="button"
                className="btn-quiet small"
                disabled={legacyDouyu.pending}
                onClick={() => void syncLiveNotices()}
              >
                重试
              </button>
            )}
            <button
              type="button"
              className="btn-quiet small"
              disabled={legacyDouyu.pending}
              onClick={() => void applyLiveNotices({ enabled: false, scope: legacyDouyu.scope, rooms: legacyDouyu.rooms, accountId: null })}
            >
              关闭旧版提醒
            </button>
          </div>
        </div>
      )}
    </>
  )
}

function PlaybackAndAlign({ compatFocusToken = 0, onOpenFavorites }: { compatFocusToken?: number; onOpenFavorites?: () => void }): React.ReactNode {
  const session = useSession()
  const { settings, media, offsetLimits } = useSessionSnapshot()
  const retentionSeconds = settings.bufferRetentionSeconds
  const [customRetentionOpen, setCustomRetentionOpen] = useState(() => !isBufferRetentionPreset(retentionSeconds))
  const [retentionDraft, setRetentionDraft] = useState(() => String(retentionSeconds))
  useEffect(() => {
    setRetentionDraft(String(retentionSeconds))
    if (!isBufferRetentionPreset(retentionSeconds)) setCustomRetentionOpen(true)
  }, [retentionSeconds])
  const retentionMode: BufferRetentionMode = customRetentionOpen || !isBufferRetentionPreset(retentionSeconds)
    ? 'custom'
    : (`${retentionSeconds}` as BufferRetentionMode)
  const trimmedRetention = retentionDraft.trim()
  const parsedRetention = /^\d+$/.test(trimmedRetention) ? Number(trimmedRetention) : Number.NaN
  const retentionDraftValid = Number.isSafeInteger(parsedRetention)
    && parsedRetention >= MIN_BUFFER_RETENTION_SECONDS
    && parsedRetention <= MAX_BUFFER_RETENTION_SECONDS
  const autoAlignCap = autoAlignMaxOffsetForRetention(retentionSeconds)
  const activeLocalRetentions = SOURCE_ROLES
    .filter((role) => Boolean(media[role].descriptor?.url.includes('/buffer/')))
    .map((role) => offsetLimits[role])
  const pendingReloadRetentions = [...new Set(activeLocalRetentions.filter((active) => active !== retentionSeconds))]
  const handleRetentionMode = (mode: BufferRetentionMode): void => {
    if (mode === 'custom') {
      setCustomRetentionOpen(true)
      setRetentionDraft(String(retentionSeconds))
      return
    }
    const next = Number(mode)
    setCustomRetentionOpen(false)
    setRetentionDraft(String(next))
    session.updateSettings({ bufferRetentionSeconds: next })
  }
  const handleRetentionInput = (raw: string): void => {
    setRetentionDraft(raw)
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return
    const next = Number(trimmed)
    if (next >= MIN_BUFFER_RETENTION_SECONDS && next <= MAX_BUFFER_RETENTION_SECONDS) {
      session.updateSettings({ bufferRetentionSeconds: next })
    }
  }
  const handleRetentionBlur = (): void => {
    if (!retentionDraftValid) {
      setRetentionDraft(String(retentionSeconds))
    }
  }
  return (
    <>
      <Group title="画质">
        <Switch
          label="自动使用最高画质"
          detail="关闭后优先 1080p 或常规原画，兼顾流畅与省流"
          checked={settings.autoHighestQuality}
          onChange={(autoHighestQuality) => session.updateSettings({ autoHighestQuality })}
        />
        <Switch
          label="极端流畅模式（低配 / 多路分屏）"
          detail="新增分屏优先轻量画质，并简化弹幕与模糊效果（不影响主画面）"
          checked={settings.performanceMode}
          onChange={(performanceMode) => session.updateSettings({ performanceMode })}
        />
      </Group>
      <Group title="底部控制栏">
        <DockCustomizer />
      </Group>
      <Group title="开播提醒">
        <LiveNotificationSettings onOpenFavorites={onOpenFavorites} />
      </Group>
      <Group title="本地回看缓存">
        <div className="field-stack">
          <Segmented
            label="本地回看缓存"
            value={retentionMode}
            onChange={handleRetentionMode}
            options={BUFFER_RETENTION_OPTIONS}
          />
          {retentionMode === 'custom' && (
            <div className="auto-switch-custom">
              <Range
                label="缓存时长"
                value={retentionSeconds}
                min={MIN_BUFFER_RETENTION_SECONDS}
                max={MAX_BUFFER_RETENTION_SECONDS}
                step={10}
                format={formatBufferRetentionLabel}
                onChange={(value) => {
                  setRetentionDraft(String(value))
                  session.updateSettings({ bufferRetentionSeconds: value })
                }}
              />
              <div className="buffer-retention-input-row">
                <label className="buffer-retention-input">
                  <span className="muted">精确秒数</span>
                  <input
                    type="number"
                    className="text-input"
                    inputMode="numeric"
                    aria-label="自定义本地回看缓存秒数"
                    aria-invalid={!retentionDraftValid}
                    min={MIN_BUFFER_RETENTION_SECONDS}
                    max={MAX_BUFFER_RETENTION_SECONDS}
                    step={1}
                    value={retentionDraft}
                    onChange={(event) => handleRetentionInput(event.target.value)}
                    onBlur={handleRetentionBlur}
                  />
                  <span className="muted">秒</span>
                </label>
                <button
                  type="button"
                  className="btn-quiet small"
                  disabled={retentionSeconds === DEFAULT_BUFFER_RETENTION_SECONDS}
                  onClick={() => {
                    setRetentionDraft(String(DEFAULT_BUFFER_RETENTION_SECONDS))
                    session.updateSettings({ bufferRetentionSeconds: DEFAULT_BUFFER_RETENTION_SECONDS })
                  }}
                >
                  恢复默认（3 分钟）
                </button>
              </div>
              {!retentionDraftValid && (
                <p className="form-error">请输入 {MIN_BUFFER_RETENTION_SECONDS} 到 {MAX_BUFFER_RETENTION_SECONDS} 之间的整数秒</p>
              )}
            </div>
          )}
          <p className="muted">
            {retentionSeconds > autoAlignCap
              ? `手动回退上限随缓存放宽至 ±${retentionSeconds} 秒，自动画面匹配最高支持 ${autoAlignCap} 秒；修改后下次载入直播生效（高码率长缓存会占用更多临时磁盘空间）`
              : `同时决定最大对齐与回退范围（当前 ±${retentionSeconds} 秒）；修改后下次载入直播生效`}
          </p>
          {pendingReloadRetentions.length > 0 && (
            <p className="muted" role="status">
              当前播放中的直播仍沿用 {pendingReloadRetentions.map((value) => `${value} 秒`).join(' / ')}缓存，重新载入后将使用新的 {retentionSeconds} 秒设置
            </p>
          )}
        </div>
      </Group>
      <Decoding focusToken={compatFocusToken} />
    </>
  )
}

const modeName = (mode: DecoderPreferenceState['mode']): string => mode === 'software' ? '软件解码' : '硬件解码'

function withNetworkDefaults(media?: Partial<MediaNetworkOptions>): MediaNetworkOptions & {
  youtubeProxyUrl: string
  twitchProxyUrl: string
  twitchDirectSegments: boolean
  youtubePreferLowBitrate: boolean
  youtubeForceIpv4: boolean
} {
  return {
    ...DEFAULT_MEDIA_NETWORK,
    ...media,
    youtubeProxyUrl: media?.youtubeProxyUrl ?? '',
    twitchProxyUrl: media?.twitchProxyUrl ?? '',
    twitchDirectSegments: media?.twitchDirectSegments ?? true,
    youtubePreferLowBitrate: media?.youtubePreferLowBitrate ?? true,
    youtubeForceIpv4: media?.youtubeForceIpv4 ?? false,
  }
}

type NetworkRoutingChoice = 'platform' | 'platform-proxy' | 'system' | 'direct' | 'custom'

function mergeNetworkPatch(
  base: NetworkPreferencePatch | null,
  incoming: NetworkPreferencePatch,
): NetworkPreferencePatch {
  if (!base) {
    return {
      ...(incoming.domesticRouting !== undefined ? { domesticRouting: incoming.domesticRouting } : {}),
      ...(incoming.media ? { media: { ...incoming.media } } : {}),
      ...(incoming.resetUnavailableCredentials ? { resetUnavailableCredentials: true } : {}),
    }
  }
  return {
    ...(base.domesticRouting !== undefined ? { domesticRouting: base.domesticRouting } : {}),
    ...(incoming.domesticRouting !== undefined ? { domesticRouting: incoming.domesticRouting } : {}),
    ...(base.media || incoming.media ? { media: { ...base.media, ...incoming.media } } : {}),
    ...(base.resetUnavailableCredentials || incoming.resetUnavailableCredentials ? { resetUnavailableCredentials: true } : {}),
  }
}

type NetworkSaveEvent =
  | { kind: 'state' }
  | { kind: 'saved'; value: NetworkPreferenceState; patch: NetworkPreferencePatch; drained: boolean; hadError: boolean }
  | { kind: 'error'; error: unknown; message?: string; patch: NetworkPreferencePatch; drained: boolean }

/** Module-level serialized save coordinator so close/reopen never reorders in-flight and queued writes. */
class NetworkSaveCoordinator {
  inFlight: NetworkPreferencePatch | null = null
  queued: NetworkPreferencePatch | null = null
  saving = false
  private listeners = new Set<(event: NetworkSaveEvent) => void>()

  subscribe(listener: (event: NetworkSaveEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: NetworkSaveEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  enqueue(patch: NetworkPreferencePatch): void {
    this.queued = mergeNetworkPatch(this.queued, patch)
    this.emit({ kind: 'state' })
    void this.drain()
  }

  clearQueuedRouting(): void {
    if (!this.queued?.media || (!Object.hasOwn(this.queued.media, 'routing') && !Object.hasOwn(this.queued.media, 'platformProxyEnabled'))) return
    const restMedia = { ...this.queued.media }
    delete restMedia.routing
    delete restMedia.platformProxyEnabled
    if (restMedia.proxyUrl === '') delete restMedia.proxyUrl
    const hasMedia = Object.keys(restMedia).length > 0
    if (this.queued.domesticRouting !== undefined || hasMedia || this.queued.resetUnavailableCredentials) {
      this.queued = {
        ...(this.queued.domesticRouting !== undefined ? { domesticRouting: this.queued.domesticRouting } : {}),
        ...(hasMedia ? { media: restMedia } : {}),
        ...(this.queued.resetUnavailableCredentials ? { resetUnavailableCredentials: true } : {}),
      }
    } else {
      this.queued = null
    }
    this.emit({ kind: 'state' })
  }

  private async drain(): Promise<void> {
    if (this.saving) return
    this.saving = true
    let hadError = false
    try {
      while (this.queued) {
        const nextPatch = this.queued
        this.queued = null
        this.inFlight = nextPatch
        this.emit({ kind: 'state' })
        try {
          const result = await apiClient.setNetworkPreferences({ patch: nextPatch })
          this.inFlight = null
          const drained = !this.queued
          if (result.ok) {
            this.emit({ kind: 'saved', value: result.value, patch: nextPatch, drained, hadError })
          } else {
            hadError = true
            this.emit({ kind: 'error', error: result, patch: nextPatch, drained })
          }
        } catch (caught) {
          this.inFlight = null
          hadError = true
          const drained = !this.queued
          this.emit({ kind: 'error', error: displayError(caught, '网络设置保存失败，请重试'), patch: nextPatch, drained })
        }
      }
    } finally {
      this.saving = false
      this.inFlight = null
      this.emit({ kind: 'state' })
    }
  }
}

const networkSaveQueue = new NetworkSaveCoordinator()

function validateProxyValue(
  key: ProxyUrlKey,
  value: string,
  requireNonEmpty: boolean,
  hasSavedCustomProxy: boolean,
): string | null {
  if (value === '') {
    if (!requireNonEmpty) return null
    return hasSavedCustomProxy
      ? '自定义代理模式需要填写代理地址；可切换其他连接方式或清除已保存的代理'
      : '自定义代理模式需要填写代理地址，支持 HTTP、HTTPS 和 SOCKS5'
  }
  if (value.startsWith(MASKED_PROXY_PREFIX) || isMaskedProxyUrl(value)) {
    return '请重新输入完整的代理地址和凭据，或清空该地址'
  }
  if (!validMediaProxyUrl(value)) {
    if (key === 'youtubeProxyUrl') return '请检查 YouTube 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5'
    if (key === 'twitchProxyUrl') return '请检查 Twitch 专用代理地址，仅支持 HTTP、HTTPS 和 SOCKS5'
    return '请检查取流代理地址，仅支持 HTTP、HTTPS 和 SOCKS5'
  }
  return null
}

function ProxyAddressField({ label, value, savedValue, placeholder, hint, maskedHint, disabled, error, clearAction, onChange, onCommit }: {
  label: string
  value: string
  savedValue: string
  placeholder: string
  hint: string
  maskedHint?: string
  disabled: boolean
  error?: string
  clearAction?: { label: string; onClick: () => void }
  onChange: (next: string) => void
  onCommit: () => void
}): React.ReactNode {
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const revealButtonRef = useRef<HTMLButtonElement | null>(null)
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
            ref={revealButtonRef}
            className="btn-quiet small"
            type="button"
            disabled={disabled}
            aria-pressed={revealed}
            aria-label={`${revealed ? '隐藏' : '显示'}${label}`}
            onMouseDown={event => event.preventDefault()}
            onClick={() => setRevealed(current => !current)}
            onBlur={event => {
              if (inputRef.current && event.relatedTarget === inputRef.current) return
              onCommit()
            }}
          >
            {revealed ? '隐藏' : '显示'}
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        id={inputId}
        className="text-input"
        type={hidden ? 'password' : 'text'}
        aria-label={label}
        aria-invalid={Boolean(error)}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        onChange={event => onChange(event.target.value)}
        onBlur={event => {
          if (revealButtonRef.current && event.relatedTarget === revealButtonRef.current) return
          onCommit()
        }}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onCommit()
          }
        }}
      />
      <small>{hint}</small>
      {untouchedMasked && <small>{maskedHint ?? '已保存带账号凭据的代理地址；未修改将保留原凭据，清空可移除'}</small>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {clearAction && (
        <div className="row-end">
          <button
            className="btn-quiet small"
            type="button"
            onMouseDown={event => event.preventDefault()}
            onClick={clearAction.onClick}
          >
            {clearAction.label}
          </button>
        </div>
      )}
    </div>
  )
}

function Network(): React.ReactNode {
  const mounted = useMounted()
  const [saved, setSavedState] = useState<NetworkPreferenceState | null>(null)
  const [, setQueueTick] = useState(0)
  const [proxyDrafts, setProxyDraftsState] = useState<Partial<Record<ProxyUrlKey, string>>>({})
  const [fieldErrors, setFieldErrorsState] = useState<Partial<Record<ProxyUrlKey, string>>>({})
  const [pendingCustomRouting, setPendingCustomRoutingState] = useState(false)
  const [error, setError, errorDetail] = useErrorState()
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()

  const savedRef = useRef<NetworkPreferenceState | null>(null)
  const proxyDraftsRef = useRef<Partial<Record<ProxyUrlKey, string>>>({})
  const fieldErrorsRef = useRef<Partial<Record<ProxyUrlKey, string>>>({})
  const pendingCustomRoutingRef = useRef(false)
  const readVersionRef = useRef(0)
  const refreshAfterSaveRef = useRef(false)

  const setSaved = (next: NetworkPreferenceState): void => {
    savedRef.current = next
    if (mounted.current) setSavedState(next)
  }

  const setPendingCustomRouting = (next: boolean): void => {
    pendingCustomRoutingRef.current = next
    if (mounted.current) setPendingCustomRoutingState(next)
  }

  const updateProxyDraft = (key: ProxyUrlKey, value: string | undefined): void => {
    const next = { ...proxyDraftsRef.current }
    if (value === undefined) delete next[key]
    else next[key] = value
    proxyDraftsRef.current = next
    if (mounted.current) setProxyDraftsState(next)
  }

  const setFieldError = (key: ProxyUrlKey, next: string | undefined): void => {
    const previous = fieldErrorsRef.current
    if (previous[key] === next) return
    const updated = { ...previous }
    if (!next) delete updated[key]
    else updated[key] = next
    fieldErrorsRef.current = updated
    if (mounted.current) setFieldErrorsState(updated)
  }

  const refresh = async (): Promise<void> => {
    const version = ++readVersionRef.current
    const current = () => mounted.current && version === readVersionRef.current
    setLoadError('')
    try {
      const result = await apiClient.getNetworkPreferences()
      if (!current()) return
      if (result.ok) {
        if (networkSaveQueue.saving) {
          if (!savedRef.current) setSaved(result.value)
          return
        }
        setSaved(result.value)
        if (result.value.media?.routing === 'custom' && proxyDraftsRef.current.proxyUrl !== '') {
          setPendingCustomRouting(false)
        }
      } else {
        setLoadError(result)
      }
    } catch (caught) {
      if (current()) setLoadError(displayError(caught, '网络设置读取失败，请重试'))
    }
  }

  useEffect(() => {
    const releaseQueue = networkSaveQueue.subscribe(event => {
      if (!mounted.current) return
      setQueueTick(tick => tick + 1)
      if (event.kind === 'state') {
        return
      }
      if (event.kind === 'saved') {
        readVersionRef.current++
        setSaved(event.value)
        if (event.patch.media?.routing === 'custom' && !networkSaveQueue.queued?.media?.routing) {
          setPendingCustomRouting(false)
        }
        if (event.patch.media) {
          for (const key of PROXY_URL_KEYS) {
            if (Object.hasOwn(event.patch.media, key) && proxyDraftsRef.current[key] === event.patch.media[key]) {
              updateProxyDraft(key, undefined)
            }
          }
        }
        setLoadError('')
        if (!event.hadError) setError('')
        if (event.drained) {
          if (refreshAfterSaveRef.current) {
            refreshAfterSaveRef.current = false
            void refresh()
          }
        }
        return
      }
      setError(event.error as Parameters<typeof setError>[0])
      if (event.drained && refreshAfterSaveRef.current) {
        refreshAfterSaveRef.current = false
        void refresh()
      }
    })
    const unsubscribe = apiClient.subscribeFeatures(event => {
      if (event.topic !== 'network-preferences-changed') return
      if (networkSaveQueue.saving) refreshAfterSaveRef.current = true
      else void refresh()
    })
    void refresh()
    return () => { readVersionRef.current++; releaseQueue(); unsubscribe() }
  }, [])

  const enqueuePatch = (patch: NetworkPreferencePatch): void => {
    if (!savedRef.current) return
    setError('')
    networkSaveQueue.enqueue(patch)
  }

  const inFlightPatch = networkSaveQueue.inFlight
  const queuedPatch = networkSaveQueue.queued
  const savedMedia = withNetworkDefaults(saved?.media)
  const effectiveDomesticRouting =
    queuedPatch?.domesticRouting
    ?? inFlightPatch?.domesticRouting
    ?? saved?.domesticRouting
    ?? 'direct'
  const effectiveMedia = withNetworkDefaults({
    ...savedMedia,
    ...inFlightPatch?.media,
    ...queuedPatch?.media,
    ...(pendingCustomRouting ? { routing: 'custom' as const } : {}),
  })

  const proxyValue = (key: ProxyUrlKey): string => proxyDrafts[key] ?? effectiveMedia[key]

  const handleProxyChange = (key: ProxyUrlKey, next: string): void => {
    updateProxyDraft(key, next)
    setFieldError(key, undefined)
    setError('')
  }

  const commitProxy = (key: ProxyUrlKey, options?: { forceRoutingCustom?: boolean }): void => {
    if (!savedRef.current) return
    const currentSavedMedia = withNetworkDefaults(savedRef.current.media)
    const savedValue = currentSavedMedia[key]
    const pendingValue = networkSaveQueue.queued?.media?.[key] ?? networkSaveQueue.inFlight?.media?.[key]
    const committedOrPendingValue = pendingValue ?? savedValue
    const rawValue = proxyDraftsRef.current[key] ?? committedOrPendingValue
    const committedOrPendingRouting =
      networkSaveQueue.queued?.media?.routing
      ?? networkSaveQueue.inFlight?.media?.routing
      ?? currentSavedMedia.routing
    const needsCustomRouting = key === 'proxyUrl'
      && Boolean(options?.forceRoutingCustom || pendingCustomRoutingRef.current)

    if (rawValue === committedOrPendingValue && (!needsCustomRouting || committedOrPendingRouting === 'custom')) {
      setFieldError(key, undefined)
      if (rawValue === savedValue && pendingValue === undefined) updateProxyDraft(key, undefined)
      return
    }

    if (needsCustomRouting && rawValue === savedValue && isMaskedProxyUrl(savedValue)) {
      setFieldError(key, undefined)
      updateProxyDraft(key, undefined)
      enqueuePatch({ media: { routing: 'custom' } })
      return
    }

    const requireNonEmpty = key === 'proxyUrl' && (needsCustomRouting || committedOrPendingRouting === 'custom')
    const problem = validateProxyValue(key, rawValue, requireNonEmpty, key === 'proxyUrl' && currentSavedMedia.proxyUrl !== '')
    if (problem) {
      setFieldError(key, problem)
      return
    }

    setFieldError(key, undefined)
    const mediaPatch: Partial<Omit<MediaNetworkOptions, 'sourceRules'>> = {}
    if (rawValue !== committedOrPendingValue) mediaPatch[key] = rawValue
    // Always pair routing: 'custom' whenever persisted OR pending routing is not 'custom'
    // (covers both an earlier custom failure and an in-flight clear-to-platform write).
    if (needsCustomRouting && (currentSavedMedia.routing !== 'custom' || committedOrPendingRouting !== 'custom')) {
      mediaPatch.routing = 'custom'
    }
    if (Object.keys(mediaPatch).length > 0) {
      enqueuePatch({ media: mediaPatch })
    }
  }

  const clearSavedCustomProxy = (): void => {
    if (!savedRef.current) return
    setPendingCustomRouting(false)
    setFieldError('proxyUrl', undefined)
    updateProxyDraft('proxyUrl', '')
    enqueuePatch({ media: { routing: 'platform', platformProxyEnabled: false, proxyUrl: '' } })
  }

  const clearPlatformProxyDrafts = (): void => {
    setFieldError('youtubeProxyUrl', undefined)
    setFieldError('twitchProxyUrl', undefined)
    updateProxyDraft('youtubeProxyUrl', undefined)
    updateProxyDraft('twitchProxyUrl', undefined)
  }

  const handleRoutingChange = (nextChoice: NetworkRoutingChoice): void => {
    if (!savedRef.current) return
    const currentSavedMedia = withNetworkDefaults(savedRef.current.media)
    const committedOrPendingMedia = withNetworkDefaults({
      ...currentSavedMedia,
      ...networkSaveQueue.inFlight?.media,
      ...networkSaveQueue.queued?.media,
    })
    const savedPlatformProxy = isPlatformProxyEnabled(
      currentSavedMedia,
      savedRef.current.credentialsUnavailable?.proxyKeys,
    )
    const committedOrPendingRouting = committedOrPendingMedia.routing
    const committedOrPendingPlatformProxy = isPlatformProxyEnabled(
      committedOrPendingMedia,
      savedRef.current.credentialsUnavailable?.proxyKeys,
    )

    if (nextChoice === 'custom') {
      clearPlatformProxyDrafts()
      const pendingProxy = networkSaveQueue.queued?.media?.proxyUrl ?? networkSaveQueue.inFlight?.media?.proxyUrl
      const currentProxy = proxyDraftsRef.current.proxyUrl ?? pendingProxy ?? currentSavedMedia.proxyUrl
      if (!currentProxy) {
        networkSaveQueue.clearQueuedRouting()
        setPendingCustomRouting(true)
        setFieldError('proxyUrl', undefined)
        setError('')
        return
      }
      if (proxyDraftsRef.current.proxyUrl !== undefined && proxyDraftsRef.current.proxyUrl !== currentSavedMedia.proxyUrl) {
        networkSaveQueue.clearQueuedRouting()
        setPendingCustomRouting(true)
        commitProxy('proxyUrl', { forceRoutingCustom: true })
        return
      }
      setPendingCustomRouting(false)
      if (committedOrPendingRouting !== 'custom') enqueuePatch({ media: { routing: 'custom' } })
      return
    }

    setPendingCustomRouting(false)
    setFieldError('proxyUrl', undefined)
    const shouldClearSavedProxy = proxyDraftsRef.current.proxyUrl === '' && currentSavedMedia.proxyUrl !== ''
    const mediaPatch: Partial<Omit<MediaNetworkOptions, 'sourceRules'>> = {}

    if (nextChoice === 'platform' || nextChoice === 'platform-proxy') {
      const wantPlatformProxy = nextChoice === 'platform-proxy'
      if (!wantPlatformProxy) clearPlatformProxyDrafts()
      // Always pair routing: 'platform' whenever persisted OR pending routing is not 'platform'
      // so an earlier failed routing write cannot leave platformProxyEnabled stranded on direct/system.
      if (currentSavedMedia.routing !== 'platform' || committedOrPendingRouting !== 'platform') {
        mediaPatch.routing = 'platform'
      }
      if (savedPlatformProxy !== wantPlatformProxy || committedOrPendingPlatformProxy !== wantPlatformProxy) {
        mediaPatch.platformProxyEnabled = wantPlatformProxy
      }
    } else {
      clearPlatformProxyDrafts()
      if (currentSavedMedia.routing !== nextChoice || committedOrPendingRouting !== nextChoice) {
        mediaPatch.routing = nextChoice
      }
    }

    if (shouldClearSavedProxy) mediaPatch.proxyUrl = ''
    if (Object.keys(mediaPatch).length > 0) {
      enqueuePatch({ media: mediaPatch })
    }
  }

  const resetUnavailableCredentials = () => {
    setFieldErrorsState({})
    fieldErrorsRef.current = {}
    setProxyDraftsState({})
    proxyDraftsRef.current = {}
    setPendingCustomRouting(false)
    enqueuePatch({ resetUnavailableCredentials: true })
  }

  const proxy = saved?.systemProxy
  const credentialsUnavailable = saved?.credentialsUnavailable
  const unavailableCredentialLabels = credentialsUnavailable
    ? [
        ...(credentialsUnavailable.proxyKeys.includes('proxyUrl') ? ['自定义代理'] : []),
        ...(credentialsUnavailable.proxyKeys.includes('youtubeProxyUrl') ? ['YouTube 专用代理'] : []),
        ...(credentialsUnavailable.proxyKeys.includes('twitchProxyUrl') ? ['Twitch 专用代理'] : []),
        ...(credentialsUnavailable.headerOrigins.length > 0 ? ['自定义来源请求头'] : []),
      ]
    : []
  const customWaitingForAddress = pendingCustomRouting && !savedMedia.proxyUrl
  const showClearCustomProxyAction = effectiveMedia.routing === 'custom'
    && savedMedia.proxyUrl !== ''
    && proxyDrafts.proxyUrl === ''
  const platformProxyEnabled = isPlatformProxyEnabled(effectiveMedia, credentialsUnavailable?.proxyKeys)
  const selectedRouting: NetworkRoutingChoice = effectiveMedia.routing === 'platform'
    ? (platformProxyEnabled ? 'platform-proxy' : 'platform')
    : effectiveMedia.routing
  const legacyAdvancedIssues = [
    ...(effectiveMedia.fallbackDirect ? ['代理连接失败后允许直连'] : []),
    ...(!effectiveMedia.allowPrivate ? ['已禁止访问本机和局域网'] : []),
  ]
  return (
    <Group title="网络">
      {!saved && !loadError && <p className="muted" role="status">正在读取</p>}
      {proxy?.fallbackReason === 'socks4-unsupported' && (
        <p className="note-warn">系统代理被识别为 SOCKS4（Windows 系统代理中的纯 SOCKS 配置通常会按 SOCKS4 返回），暂不支持；请在代理软件改用 HTTP／混合端口，或在下方将「取流连接方式」改为「自定义代理」（支持 socks5://）或「全部直接连接」。</p>
      )}
      {proxy?.fallbackReason === 'proxy-type-unsupported' && (
        <p className="note-warn">当前系统代理类型不受支持或地址无效；如已关闭代理软件仍提示此问题，请检查系统代理是否残留失效配置，或在下方将「取流连接方式」改为「全部直接连接」或「自定义代理」。</p>
      )}
      {proxy?.fallbackReason === 'proxy-resolution-failed' && (
        <p className="note-warn">无法读取系统代理，请检查系统代理或 PAC 设置，也可在下方直接切换为「全部直接连接」或「自定义代理」。</p>
      )}
      {credentialsUnavailable && (
        <div className="field-stack">
          <p className="note-warn">
            {credentialsUnavailable.corrupt
              ? '已保存的网络加密凭据已损坏，受影响的连接已被阻止；清除后可重新配置。'
              : `已保存的加密凭据当前无法解密（${unavailableCredentialLabels.join('、') || '网络凭据'}），受影响的连接已被阻止；清除后可重新填写。`}
          </p>
          <div>
            <button
              className="btn-quiet small"
              type="button"
              disabled={networkSaveQueue.saving}
              onClick={resetUnavailableCredentials}
            >
              清除无法读取的凭据
            </button>
          </div>
        </div>
      )}
      {saved && (
        <div className="field-stack">
          <Switch
            label="国内平台直接连接"
            checked={effectiveDomesticRouting === 'direct'}
            onChange={on => enqueuePatch({ domesticRouting: on ? 'direct' : 'system' })}
          />
          <label className="field-stack">
            <span>取流连接方式</span>
            <select
              value={selectedRouting}
              onChange={event => handleRoutingChange(event.target.value as NetworkRoutingChoice)}
            >
              <option value="platform">
                {effectiveDomesticRouting === 'direct'
                  ? '自动分流（国内直连，海外走系统代理）'
                  : '自动分流（已关闭国内直连，均走系统代理）'}
              </option>
              <option value="platform-proxy">为 YouTube / Twitch 单独指定代理</option>
              <option value="system">全部使用系统代理</option>
              <option value="direct">全部直接连接</option>
              <option value="custom">自定义代理</option>
            </select>
          </label>
          {selectedRouting === 'custom' && (
            <ProxyAddressField
              label="取流代理地址"
              value={proxyValue('proxyUrl')}
              savedValue={savedMedia.proxyUrl}
              placeholder="http://127.0.0.1:7890"
              hint={customWaitingForAddress
                ? '填写代理地址后按回车或移开焦点生效；支持 HTTP、HTTPS 和 SOCKS5，可在地址中指定代理账号'
                : '支持 HTTP、HTTPS 和 SOCKS5，可在地址中指定代理账号'}
              maskedHint="已保存带账号凭据的代理地址；未修改将保留原凭据，清空并切换连接方式可移除"
              disabled={false}
              error={fieldErrors.proxyUrl}
              clearAction={showClearCustomProxyAction ? { label: '清除代理并切回自动分流', onClick: clearSavedCustomProxy } : undefined}
              onChange={value => handleProxyChange('proxyUrl', value)}
              onCommit={() => commitProxy('proxyUrl')}
            />
          )}
          {selectedRouting === 'platform-proxy' && <>
            <ProxyAddressField
              label="YouTube 专用代理地址"
              value={proxyValue('youtubeProxyUrl')}
              savedValue={savedMedia.youtubeProxyUrl}
              placeholder="留空则跟随系统代理，如 http://127.0.0.1:7890"
              hint="用于 YouTube 与取流工具更新，支持 HTTP/HTTPS/SOCKS5"
              disabled={false}
              error={fieldErrors.youtubeProxyUrl}
              onChange={value => handleProxyChange('youtubeProxyUrl', value)}
              onCommit={() => commitProxy('youtubeProxyUrl')}
            />
            <ProxyAddressField
              label="Twitch 专用代理地址"
              value={proxyValue('twitchProxyUrl')}
              savedValue={savedMedia.twitchProxyUrl}
              placeholder="留空则跟随系统代理，如 http://127.0.0.1:7890"
              hint="用于 Twitch 解析与拉流，支持 HTTP/HTTPS/SOCKS5"
              disabled={false}
              error={fieldErrors.twitchProxyUrl}
              onChange={value => handleProxyChange('twitchProxyUrl', value)}
              onCommit={() => commitProxy('twitchProxyUrl')}
            />
          </>}
          <Switch
            label="Twitch 视频分片尝试直连"
            detail="控制面走代理，视频分片优先直连以省流量，失败自动回退"
            checked={effectiveMedia.twitchDirectSegments}
            onChange={value => enqueuePatch({ media: { twitchDirectSegments: value } })}
          />
          <Switch
            label="YouTube 省流编码优先（AV1／VP9）"
            detail="同画质优先低码率编码（约省 25%–35% 流量），不可用时自动回退"
            checked={effectiveMedia.youtubePreferLowBitrate}
            onChange={value => enqueuePatch({ media: { youtubePreferLowBitrate: value } })}
          />
          <Switch
            label="YouTube 直连强制使用 IPv4"
            detail="仅在未使用代理直连 YouTube（如路由器透明代理）时生效，同时作用于解析、拉流与账号验证；默认会在检测到 IPv6 异常时自动回退 IPv4"
            checked={effectiveMedia.youtubeForceIpv4}
            onChange={value => enqueuePatch({ media: { youtubeForceIpv4: value } })}
          />
          {legacyAdvancedIssues.length > 0 && (
            <div className="field-stack">
              <p className="note-warn">
                当前沿用旧版网络策略（{legacyAdvancedIssues.join('、')}）。如需切回标准默认行为，可点击恢复默认。
              </p>
              <div>
                <button
                  className="btn-quiet small"
                  type="button"
                  disabled={networkSaveQueue.saving}
                  onClick={() => enqueuePatch({ media: { fallbackDirect: false, allowPrivate: true } })}
                >
                  恢复默认网络策略
                </button>
              </div>
            </div>
          )}
        </div>
      )}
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
          <span>GPU 硬件加速</span>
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
  if (!showCard && !loadError) return null
  const disabled = busy || restarting || !verified

  return (
    <div className="field-stack" ref={rootRef}>
      <div className="row-split">
        <span>GPU 硬件加速</span>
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

function Decoding({ focusToken = 0 }: { focusToken?: number } = {}): React.ReactNode {
  const windows = isWindows()
  const mounted = useMounted()
  const sectionRef = useRef<HTMLElement | null>(null)
  const [state, setState] = useRemembered<DecoderPreferenceState | null>('decoder', null)
  const [hwState, setHwState] = useRemembered<HardwareAccelerationState | null>('hardware-acceleration', null)
  const [hwVerified, setHwVerified] = useState(false)
  const [pending, setPending] = useState(() => state === null)
  const [restarting, setRestarting] = useState(false)
  const [error, setError, errorDetail] = useErrorState()
  const [loadError, setLoadError, loadErrorDetail] = useErrorState()
  const [hwLoadError, setHwLoadError, hwLoadErrorDetail] = useErrorState()
  useEffect(() => {
    if (focusToken <= 0) return
    sectionRef.current?.scrollIntoView?.({ behavior: 'auto', block: 'nearest' })
  }, [focusToken])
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
    if (pending || restarting || !state) return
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
  const restartApp = async (): Promise<void> => {
    if (pending || restarting) return
    setRestarting(true)
    setError('')
    try {
      const result = await apiClient.restartApplication()
      if (!mounted.current) return
      if (!result.ok) {
        setRestarting(false)
        setError(result)
      } else if (!result.value?.restarting) {
        setRestarting(false)
        setError('重启应用失败，请手动重启')
      }
    } catch (caught) {
      if (mounted.current) {
        setRestarting(false)
        setError(displayError(caught, '重启应用失败，请手动重启'))
      }
    }
  }
  const hwDisabled = hwState?.enabled === false
  const decoderRestartPending = Boolean(
    (state?.restartRequired && !state.forcedByCommandLine)
    || (windows && state?.directCompositionRestartRequired && !state.directCompositionForcedByCommandLine),
  )
  return (
    <Group title="解码与显示" sectionRef={sectionRef}>
        {!state && !loadError && <p className="muted" role="status">正在读取解码设置</p>}
        <Switch label="软件解码" detail="仅切换视频解码方式，画面出现花屏、绿屏或黑屏时启用（不影响界面 GPU 加速），重启应用后生效"
          checked={state?.mode === 'software'} disabled={pending || restarting || !state} onChange={(on) => void save({ mode: on ? 'software' : 'auto' })} />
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
              detail="全屏闪烁或刷新率异常时启用，关闭 DirectComposition 合成（重启生效）"
              checked={state?.directComposition === 'disabled'}
              disabled={pending || restarting || !state}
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
        {decoderRestartPending && (
          restarting ? (
            <p className="muted" role="status">正在重启应用以应用解码设置…</p>
          ) : (
            <div className="row-end">
              <button type="button" className="btn-solid small" disabled={pending} onClick={() => void restartApp()}>
                立即重启生效
              </button>
            </div>
          )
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

export function Tools({ onOpenNetwork }: { onOpenNetwork?: () => void } = {}): React.ReactNode {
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
  const ytdlpTool = status?.tools.find((tool) => tool.name === 'yt-dlp')
  const secondaryTools = status?.tools.filter((tool) => tool.name !== 'yt-dlp') ?? []
  const showProvider = Boolean(status?.provider && (status.tools.length > 0 || status.provider.version))
  const hasExternalFfmpeg = Boolean(status?.tools.some((tool) => tool.name === 'ffmpeg' && tool.source !== 'bundled'))
  const hasStallDiagnostics = Boolean(playbackDiagnostics.official || playbackDiagnostics.commentary)
  const hasSecondaryDetails = secondaryTools.length > 0 || showProvider || Boolean(egress) || hasExternalFfmpeg || hasStallDiagnostics
  const secondaryNeedsAttention = Boolean(egress?.problem || hasExternalFfmpeg || hasStallDiagnostics)
  const [detailsOpen, setDetailsOpen] = useState(secondaryNeedsAttention)
  useLayoutEffect(() => {
    if (secondaryNeedsAttention) setDetailsOpen(true)
  }, [secondaryNeedsAttention])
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
  const showRestorePrevious = Boolean(update?.previousVersion)
  const showRestoreBundled = Boolean(update?.activeVersion && status?.canRestoreBundled !== false)
  return (
    <Group title="取流工具">
      {!status && !loadError && <p className="muted" role="status">正在读取取流工具状态</p>}
      {status?.tools.length === 0 && !loadError && <p className="muted">暂无取流工具</p>}
      {ytdlpTool && (
        <dl className="facts">
          <div>
            <dt>{ytdlpTool.name}</dt>
            <dd className="num">{ytdlpTool.version}<span className="muted"> · {SOURCE_NAME[ytdlpTool.source]}</span></dd>
          </div>
        </dl>
      )}
      {rollbackSummary && <p className="muted">{rollbackSummary}</p>}
      <div className="tool-update-slot">
        <div className="row-end">
          {showRestorePrevious && (
            <button type="button" className="btn-quiet small" disabled={running}
              title={`恢复至上一版本 ${update!.previousVersion}`}
              onClick={() => void act('previous')}>恢复上一版本</button>
          )}
          {showRestoreBundled && (
            <button type="button" className="btn-quiet small" disabled={running}
              title={status?.bundledYtdlpVersion ? `恢复至内置版本 ${status.bundledYtdlpVersion}` : undefined}
              onClick={() => void act('bundled')}>恢复内置版本</button>
          )}
          <button type="button" className="btn-solid small" disabled={running || !status} onClick={() => void act()}>更新 yt-dlp</button>
        </div>
        <ToolUpdateProgressCollapse
          open={updating}
          update={update}
          cancelling={cancelling}
          onCancel={() => void cancel()}
        />
      </div>
      {updating ? null : update && update.phase === 'error' ? (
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
      {hasSecondaryDetails && (
        <details
          className="fh-details"
          open={detailsOpen}
          onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
        >
          <summary className="fh-summary">组件与诊断详情</summary>
          <div className="fh-details-body">
            <dl className="facts">
              {secondaryTools.map((tool) => (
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
            {hasExternalFfmpeg && (
              <p className="note-warn">正在使用外部 ffmpeg，请确认它会校验 HTTPS 证书</p>
            )}
            {egress?.detail && (
              <p className={egress.problem ? 'note-warn' : 'muted'}>{egress.detail}</p>
            )}
            {hasStallDiagnostics && <dl className="facts">
              {(['official', 'commentary'] as const).map(role => {
                const stall = playbackDiagnostics[role]
                return stall && <div key={role}>
                  <dt>{role === 'official' ? '画面' : '解说'}最近卡顿</dt>
                  <dd>{(stall.durationMs / 1000).toFixed(1)} 秒{stall.ongoing ? '（尚未恢复）' : ''}，{stall.hint}</dd>
                </div>
              })}
            </dl>}
          </div>
        </details>
      )}
    </Group>
  )
}
