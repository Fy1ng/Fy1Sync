/**
 * The room's chat, released in step with the voice, and a line to send into it.
 *
 * Windowed with TanStack Virtual: a busy room releases hundreds of messages a minute and
 * only the visible rows are in the DOM. Rows wrap, so each is measured as it renders. The
 * list is anchored to its end: it follows new messages while at the bottom, and once the
 * reader scrolls up it holds the row they are reading still, also while the oldest
 * messages are dropped from the front. A way back down is offered meanwhile.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import type { DisplayError } from '../core/errorDetails'
import { useVirtualizer } from '@tanstack/react-virtual'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSelector } from '../app/SessionContext'
import { shortcutTitle } from '../app/shortcuts'
import type { DanmakuMessage } from '../core/danmakuTimeline'
import { sourceDanmakuRoom } from '../core/sourceDanmaku'
import { useComposer } from './composer'
import { DanmakuColorPicker, danmakuInputTextStyle, type ColorPopoverControl } from './DanmakuColorPicker'
import { useDanmakuActions } from './danmakuActions'
import { useDanmakuRate } from './insights/RoomInsights'
import type { RecordsTab } from './records/DanmakuRecords'
import type { SettingsSection, SettingsTarget } from './SettingsSheet'
import { Icon, Popover, Segmented, usePopover } from './kit'
import { supportsMotion } from './motion'
import { PLATFORM_LABEL, ROLE_LABEL, parseDanmakuRoomInput, parseRoomInput, useSourceLoader, type RoomPlatform } from './sources'
import { remember } from '../app/remembered'
import { useChatFollow } from './useChatFollow'
import { DouyinComposer } from './DouyinComposer'
import { useDouyinComposer } from './douyinComposerContext'
import { HuyaComposer } from './HuyaComposer'
import { useHuyaComposer } from './huyaComposerContext'
import { PlatformComposer } from './PlatformComposer'
import { usePlatformComposer } from './platformComposerContext'
import { useDanmakuLaunch } from './danmakuLaunch'
import { bilibiliReplyTargetFor, canRepeatBilibiliMessage, isBilibiliSendRoom } from './platformChatSupport'
import { danmakuRoom, isReadOnlyDanmakuPlatform, isReadOnlyDanmakuRoom } from '../../server/danmaku/types'
import { DouyuLotteryCard, DouyuLotteryCommandGroup, type DouyuLotteryView } from './douyu/douyuLottery'
import { BilibiliGiftLabel, BilibiliMessage, BilibiliSenderBadges, BilibiliSuperChatFeed } from './BilibiliMessage'
import { DouyinDanmakuIdentity, DouyinDanmakuText } from './DouyinDanmakuContent'
import { huyaChatColorHex } from '../core/huyaChat'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { RestrictedChatStatus } from './insights/PlatformRoomInsights'
import { BrowserImportButton } from './login/BrowserLoginImport'

/** A one-line row; longer messages wrap and are measured. */
const ROW = 30

export const ChatDrawer = memo(function ChatDrawer({ onClose, onPopout, poppedOut = false, onOpenSettings, onOpenRecords, onDisconnectRoom, douyuLottery, platformActivities, restrictedChatSources = [] }: {
  onClose: () => void
  onPopout?: () => void
  poppedOut?: boolean
  onOpenSettings: (section?: SettingsSection, account?: SettingsTarget['account']) => void
  onOpenRecords: (tab: RecordsTab, uid?: string) => void
  onDisconnectRoom?: () => void
  douyuLottery?: DouyuLotteryView
  platformActivities?: React.ReactNode
  restrictedChatSources?: SourceRole[]
}): React.ReactNode {
  const session = useSession()
  const { danmaku, toggleSidebarShortcut, shortcutsEnabled } = useSessionSelector(
    (s) => ({
      danmaku: s.danmaku,
      toggleSidebarShortcut: s.settings.shortcuts.toggleSidebar,
      shortcutsEnabled: s.settings.shortcutsEnabled,
    }),
    (a, b) =>
      a.danmaku === b.danmaku
      && a.toggleSidebarShortcut === b.toggleSidebarShortcut
      && a.shortcutsEnabled === b.shortcutsEnabled,
  )
  const roomMenu = usePopover()
  const connectionFailure = danmaku as typeof danmaku & { errorDetail?: unknown; detail?: unknown }
  const readOnly = isReadOnlyDanmakuRoom(danmaku.room) || (!danmaku.room && restrictedChatSources.length > 0)
  const composer = useComposer()
  const douyuColorControl = useRef<ColorPopoverControl | null>(null)
  const platformComposer = usePlatformComposer()
  const huyaComposer = useHuyaComposer()
  const douyinComposer = useDouyinComposer()
  const launch = useDanmakuLaunch()
  const subscribeRecovery = useCallback(
    (listener: () => void) => (launch ? launch.subscribeRecovery(listener) : () => {}),
    [launch],
  )
  const storedRecovery = useSyncExternalStore(
    subscribeRecovery,
    () => (launch ? launch.getRecovery() : null),
  )
  const drawerRecovery = storedRecovery && storedRecovery.room === danmaku.room ? storedRecovery : null
  const { roomName } = useSourceLoader()
  const rate = useDanmakuRate(readOnly ? null : danmaku.room)
  // One menu for the whole list, anchored to the button it was opened from; each open gets a unique cycle seq.
  const [rowMenu, setRowMenu] = useState<{ seq: number; message: DanmakuMessage; anchor: HTMLElement } | null>(null)
  const rowMenuSeqRef = useRef(0)
  const rowMenuRef = useRef(rowMenu)
  rowMenuRef.current = rowMenu
  const lastRowMenuRef = useRef<{ seq: number; message: DanmakuMessage; anchor: HTMLElement } | null>(null)
  if (rowMenu) lastRowMenuRef.current = rowMenu
  const closeRowMenu = useCallback((expectedSeq?: number): void => {
    if (expectedSeq !== undefined && rowMenuRef.current?.seq !== expectedSeq) return
    rowMenuRef.current = null
    setRowMenu(null)
  }, [])
  const [rowNote, setRowNote] = useState<string | DisplayError | null>(null)
  const box = useRef<HTMLTextAreaElement | null>(null)
  const subscribe = useCallback((listener: () => void) => session.subscribeChat(listener), [session])
  const messages = useSyncExternalStore(subscribe, () => session.chatHistory())
  const entries = useMemo(() => {
    const result: { messages: DanmakuMessage[]; activityKey: string | null }[] = []
    for (const message of messages) {
      const activityKey = message.platformActivityKey ?? (message.douyuLotteryActivityId && message.room ? `${message.room}:${message.douyuLotteryActivityId}` : null)
      const previous = result.at(-1)
      if (previous && activityKey && previous.activityKey === activityKey) previous.messages.push(message)
      else result.push({ messages: [message], activityKey })
    }
    return result
  }, [messages])
  const total = useSyncExternalStore(subscribe, () => session.chatCount())

  const scroller = useRef<HTMLDivElement | null>(null)
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    getItemKey: (index) => entries[index]!.messages[0]!.id,
    overscan: 6,
    anchorTo: 'end',
    // Reading anchors still belong to the virtualizer; explicit follow intent handles the end.
    followOnAppend: false,
    scrollEndThreshold: 1,
    // Start at the end, but as a real offset. A sentinel like MAX_SAFE_INTEGER is never read back
    // while the list is too short to scroll, since no scroll event fires, so the virtualizer
    // went on computing the visible range from that far-off offset. It kept only the newest row
    // plus overscan, and the rows above went missing while the list was still filling up.
    initialOffset: () => Math.max(0, entries.length * ROW - (scroller.current?.clientHeight ?? 0)),
  })
  const totalSize = virtualizer.getTotalSize()
  const { unread, jump, onScroll } = useChatFollow(scroller, virtualizer, total, entries.length, danmaku.room, totalSize)
  const jumpLabel = unread > 0 ? `${unread > 99 ? '99+' : unread} 条新弹幕` : null
  const [jumpExit, setJumpExit] = useState<{ prevUnread: number; leavingLabel: string | null }>({
    prevUnread: unread,
    leavingLabel: null,
  })
  const lastJumpLabelRef = useRef<string | null>(jumpLabel)
  if (jumpLabel !== null) lastJumpLabelRef.current = jumpLabel

  let leavingJumpLabel = jumpExit.leavingLabel
  if (unread !== jumpExit.prevUnread) {
    if (unread > 0) {
      leavingJumpLabel = null
    } else if (jumpExit.prevUnread > 0 && supportsMotion() && lastJumpLabelRef.current) {
      leavingJumpLabel = lastJumpLabelRef.current
    } else {
      leavingJumpLabel = null
    }
    setJumpExit({ prevUnread: unread, leavingLabel: leavingJumpLabel })
  }

  useEffect(() => {
    if (!leavingJumpLabel) return
    const timer = setTimeout(() => {
      setJumpExit(current => (current.leavingLabel ? { ...current, leavingLabel: null } : current))
    }, 180)
    return () => clearTimeout(timer)
  }, [leavingJumpLabel])

  // "回复" from the picture writes into the box; follow it there.
  useEffect(() => {
    if (composer.focusRequest === 0) return
    const node = box.current
    if (!node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [composer.focusRequest])

  // Close or refresh an open row menu when its backing optimistic/server row is retracted or updated.
  useEffect(() => {
    const open = rowMenuRef.current
    if (!open) return
    const latest = messages.find(item => item.id === open.message.id)
    if (!latest) {
      rowMenuRef.current = null
      setRowMenu(null)
    } else if (latest !== open.message) {
      const next = { ...open, message: latest }
      rowMenuRef.current = next
      setRowMenu(next)
    }
  }, [messages])

  const rows = virtualizer.getVirtualItems()
  const composing = useRef(false)
  const rowContents = (message: DanmakuMessage) => <>
    <span className="msg-body">
      <span className="msg-user">{message.user}</span>
      <span className="msg-text" style={message.huyaChat ? { color: huyaChatColorHex(message.huyaChat.textColor) } : undefined}>
        {message.platform === 'bilibili' ? <>
          <BilibiliSenderBadges sender={message.bilibiliSender} />{' '}
          {message.bilibiliGift ? <BilibiliGiftLabel gift={message.bilibiliGift} /> : <BilibiliMessage {...message} />}
        </> : message.platform === 'douyin' ? <>
          <DouyinDanmakuIdentity douyin={message.douyin} />{' '}
          <DouyinDanmakuText text={message.text} douyin={message.douyin} />
        </> : <>
          {message.huyaChat?.kind === 'on-tv-barrage' && <small>上电视 </small>}
          {message.huyaChat?.sender?.fansBadge?.name && <small>{message.huyaChat.sender.fansBadge.name} </small>}
          {message.text}
        </>}
      </span>
    </span>
    {message.duplicateCount !== undefined && message.duplicateCount > 1 && (
      <span className="msg-count num" title="相同弹幕的合并次数">×{message.duplicateCount}</span>
    )}
    {!message.system && !message.gift && !message.huyaGift && !message.bilibiliGift && (
      <span className="msg-actions">
        {!readOnly && !isReadOnlyDanmakuPlatform(message.platform) && <button type="button" className="msg-plus" disabled={!composer.canSendText(message.text)}
          aria-label={`+1：${message.text}`} title={composer.repeatProblem(message.text) ?? '发送相同内容'}
          onClick={() => void composer.repeat(message.text)}>+1</button>}
        {platformComposer && canRepeatBilibiliMessage(danmaku.room, message) && <button type="button" className="msg-plus" disabled={!platformComposer.canSendText(message.text)}
          aria-label={`+1：${message.text}`} title={platformComposer.repeatProblem(message.text) ?? '发送相同内容'}
          onClick={() => void platformComposer.repeat(message.text)}>+1</button>}
        <button type="button" className="msg-more" aria-label={`更多操作：${message.text}`} title="更多操作"
          onClick={(event) => {
            setRowNote(null)
            const next = { seq: ++rowMenuSeqRef.current, message, anchor: event.currentTarget }
            rowMenuRef.current = next
            lastRowMenuRef.current = next
            setRowMenu(next)
          }}>
          <Icon name="more" />
        </button>
      </span>
    )}
  </>

  return (
    <aside className={`drawer ${poppedOut ? 'is-popped-out' : ''}`.trim()} aria-label="弹幕">
      <header className="drawer-head">
        {!poppedOut && (
          <button type="button" className="icon-btn" onClick={onClose} aria-label="收起弹幕" title={shortcutTitle('收起弹幕', toggleSidebarShortcut, shortcutsEnabled)}>
            <Icon name="collapseRight" />
          </button>
        )}
        <button
          type="button"
          className="drawer-title drawer-room-trigger"
          {...roomMenu.trigger}
          aria-label={roomName ? `弹幕房间：${roomName}` : '切换弹幕房间'}
          title="点击切换、重连或断开弹幕房间"
        >
          <span className="drawer-dot" data-on={danmaku.connected} aria-hidden="true" />
          <span className="drawer-room-name">{roomName ? `房间 ${roomName}` : '弹幕'}</span>
          <Icon name="chevron" />
        </button>
        <span className="drawer-tools">
          {!poppedOut && onPopout && (
            <button type="button" className="icon-btn" onClick={onPopout} aria-label="弹出弹幕悬浮窗" title="弹出为独立悬浮窗（支持置顶与跨屏）">
              <Icon name="popout" />
            </button>
          )}
          {!readOnly && <button type="button" className="icon-btn" onClick={() => onOpenRecords('history')} aria-label="弹幕记录与收藏" title="弹幕记录与收藏">
            <Icon name="history" />
          </button>}
          {(danmaku.room || restrictedChatSources.length > 0) && (
            <button type="button" className="icon-btn" onClick={() => onOpenSettings('insights')} aria-label="房间数据" title="房间数据">
              <Icon name="stats" />
            </button>
          )}
          <button type="button" className="icon-btn" data-tour="topbar-settings" onClick={() => onOpenSettings()} aria-label="设置" title="设置">
            <Icon name="gear" />
          </button>
        </span>
      </header>
      <Popover {...roomMenu.popover} className="danmaku-room-pop" label="弹幕房间">
        <DanmakuRoomMenu onDone={roomMenu.close} onDisconnectRoom={onDisconnectRoom} />
      </Popover>

      {douyuLottery && <DouyuLotteryCard view={douyuLottery} />}
      {platformActivities}
      {danmaku.room?.startsWith('bilibili:') && danmaku.bilibiliSuperChats && (
        <BilibiliSuperChatFeed room={danmaku.room} state={danmaku.bilibiliSuperChats} />
      )}
      {restrictedChatSources.map(role => <RestrictedChatStatus key={role} role={role} />)}

      <div className="drawer-feed">
        <div className="drawer-scroll" ref={scroller} role="log" aria-live="off" aria-label="弹幕列表" tabIndex={0}
          onScroll={() => {
            onScroll()
            closeRowMenu()
          }}>
          {messages.length === 0 ? (
            <p className="drawer-empty">
              {danmaku.connected ? '已连接，暂无弹幕' : danmaku.room ? danmaku.error ? <ErrorText error={connectionFailure.errorDetail ?? connectionFailure.detail ?? { message: danmaku.error }} message={danmaku.error} /> : '正在连接…' : restrictedChatSources.length > 0 ? null : '载入直播间后显示弹幕'}
            </p>
          ) : (
            <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
              {rows.map((row) => {
                const entry = entries[row.index]!
                const message = entry.messages[0]!
                const position = { transform: `translateY(${row.start}px)` }
                return entry.activityKey
                  ? <div key={row.key} data-index={row.index} ref={virtualizer.measureElement} className="msg-group" style={position}>
                    <DouyuLotteryCommandGroup
                      count={entry.messages.length}
                      renderChildren={() => entry.messages.map(item => <div className="msg" key={item.id}>{rowContents(item)}</div>)}
                    />
                  </div>
                  : <div key={row.key} data-index={row.index} ref={virtualizer.measureElement}
                    data-optimistic={message.optimistic || message.optimisticHuya ? 'true' : undefined}
                    className={`msg ${message.gift || message.huyaGift ? 'is-gift' : ''}`.trim()} style={position}>{rowContents(message)}</div>
              })}
            </div>
          )}
        </div>
        {(() => {
          const activeMenu = rowMenu ?? lastRowMenuRef.current
          const anchorConnected = Boolean(activeMenu?.anchor.isConnected)
          return (
            <Popover
              open={rowMenu !== null}
              anchor={anchorConnected ? activeMenu!.anchor : null}
              instantClose={!anchorConnected}
              onClose={() => closeRowMenu(activeMenu?.seq)}
              className="row-menu"
              label={activeMenu ? `弹幕操作：${activeMenu.message.text}` : '弹幕操作'}
            >
              {activeMenu && (
                <RowActions
                  key={activeMenu.seq}
                  message={activeMenu.message}
                  note={rowNote}
                  setNote={note => { if (rowMenuRef.current?.seq === activeMenu.seq) setRowNote(note) }}
                  close={() => closeRowMenu(activeMenu.seq)}
                  onReply={() => {
                    if (rowMenuRef.current?.seq !== activeMenu.seq) return
                    composer.reply(activeMenu.message.user, activeMenu.message.text)
                    closeRowMenu(activeMenu.seq)
                  }}
                />
              )}
            </Popover>
          )
        })()}
        {unread > 0 && (
          <button type="button" className="drawer-jump" onClick={jump}>{jumpLabel}</button>
        )}
        {unread === 0 && leavingJumpLabel && (
          <span
            className="drawer-jump is-leaving"
            aria-hidden="true"
            onAnimationEnd={() => setJumpExit(current => (current.leavingLabel ? { ...current, leavingLabel: null } : current))}
          >
            {leavingJumpLabel}
          </span>
        )}
      </div>

      {drawerRecovery && (
        <div className="drawer-recovery" role="status">
          <span className="drawer-recovery-text">
            {drawerRecovery.kind === 'uncertain'
              ? `未确认发送结果（原文：${drawerRecovery.text}）`
              : `上一条发送未完成：${drawerRecovery.reason}`}
          </span>
          <span className="drawer-recovery-actions">
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                if (drawerRecovery.platform === 'douyu') {
                  composer.setDraft(drawerRecovery.text)
                  composer.requestFocus()
                } else if (drawerRecovery.platform === 'bilibili') {
                  platformComposer?.setDraft(drawerRecovery.text)
                  if (drawerRecovery.replyTarget) platformComposer?.startReply(drawerRecovery.replyTarget)
                  else platformComposer?.clearReply()
                  platformComposer?.requestFocus()
                } else if (drawerRecovery.platform === 'huya') {
                  huyaComposer?.setDraft(drawerRecovery.text)
                  huyaComposer?.requestFocus()
                } else if (drawerRecovery.platform === 'douyin') {
                  douyinComposer?.setDraft(drawerRecovery.text)
                  douyinComposer?.requestFocus()
                }
                launch?.clearRecovery()
              }}
            >
              覆盖重填
            </button>
            <button type="button" className="link-btn" onClick={() => launch?.clearRecovery()}>忽略</button>
          </span>
        </div>
      )}

      {danmaku.room?.startsWith('douyin:') && <DouyinComposer key={danmaku.room} room={danmaku.room} connected={danmaku.connected}
        onLogin={() => onOpenSettings('accounts', 'douyin')} />}
      {danmaku.room?.startsWith('huya:') && <HuyaComposer key={danmaku.room} room={danmaku.room} connected={danmaku.connected}
        onLogin={() => onOpenSettings('accounts', 'huya')} />}
      {isBilibiliSendRoom(danmaku.room) && <PlatformComposer onLogin={() => onOpenSettings('accounts', 'bilibili')} />}
      {!readOnly && <form className={`say${composer.room && /^[1-9]\d{0,11}$/.test(composer.room) ? ' has-color' : ''}`}
        onKeyDown={(event) => {
          if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => { event.preventDefault(); if (!composing.current) void composer.sendDraft() }}>
        <textarea ref={box} rows={1} value={composer.draft} disabled={!composer.canEdit} aria-label="弹幕内容"
          placeholder={composer.canEdit ? '发送弹幕' : '弹幕内容'}
          spellCheck={false}
          style={danmakuInputTextStyle('douyu', composer.selectedColor, composer.selectedColorHex)}
          onChange={(event) => composer.setDraft(event.target.value)}
          onFocus={() => { void composer.refreshAccounts() }}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={() => { composing.current = false }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && douyuColorControl.current?.isOpen()) {
              event.preventDefault()
              event.stopPropagation()
              douyuColorControl.current.close()
              return
            }
            if (event.key !== 'Enter') return
            if (event.repeat) { event.preventDefault(); return }
            if (event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            void composer.sendDraft()
          }} />
        {composer.room && /^[1-9]\d{0,11}$/.test(composer.room) && (
          <DanmakuColorPicker
            platform="douyu"
            room={composer.room}
            canLoad={danmaku.connected && composer.account?.loggedIn === true && !composer.account.busy && composer.account.canSend !== false}
            canSelect={composer.canEdit}
            selectedColor={composer.selectedColor}
            selectedColorHex={composer.selectedColorHex}
            palette={composer.colorPalette}
            loading={composer.colorLoading}
            saving={composer.colorSaving}
            error={composer.colorError}
            controlRef={douyuColorControl}
            onLoadPalette={composer.loadColorPalette}
            onSelectColor={composer.selectColor}
          />
        )}
        <button
          type="submit"
          className="say-send"
          disabled={!!composer.blockedReason || !!composer.draftProblem}
          title={composer.remaining > 0 ? `发言冷却中，请在 ${composer.remaining} 秒后发送` : undefined}
        >
          {composer.remaining > 0 ? `${composer.remaining}s` : '发送'}
        </button>
        <p className="say-meta">
          {composer.needsRelogin
            ? <>
              <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>重新登录 {composer.account?.label}</button>
              <BrowserImportButton platform="douyu" accountId={composer.account?.id} className="link-btn" hideWhenUnavailable />
            </>
            : composer.account?.loggedIn
              ? <span>以 {composer.account.label} 发送</span>
              : <>
                <button type="button" className="link-btn" onClick={() => { remember('douyu:tab', 'accounts'); onOpenSettings('accounts', 'douyu') }}>登录斗鱼</button>
                <BrowserImportButton platform="douyu" accountId={composer.account?.id} className="link-btn" hideWhenUnavailable />
              </>}
          {composer.affixes.enabled && composer.draft.length > 0 && <span title="在弹幕设置中修改">含前后缀</span>}
          {composer.composedLength > composer.lengthLimit * 0.8 && <span className="num">{composer.composedLength}/{composer.lengthLimit}</span>}
          {rate !== null && <span className="num muted say-rate" title="每分钟收到的弹幕数">{Math.round(rate)} 条/分</span>}
        </p>
        {composer.draft.length > 0 && composer.draftProblem && <p className="say-note is-warn"><ErrorText error={composer.draftErrorDetail ?? composer.draftProblem} message={composer.draftProblem} /></p>}
        {composer.needsRelogin && composer.blockedReason && <p className="say-note is-warn" role="status"><ErrorText error={composer.blockedDetail ?? composer.blockedReason} message={composer.blockedReason} /></p>}
        {/* A send that cannot go out says why, instead of Enter silently doing nothing. */}
        {composer.draft.length > 0 && !composer.needsRelogin && !composer.draftProblem && composer.blockedReason && composer.remaining === 0 && (
          <p className="say-note is-warn" role="status">{composer.blockedDetail ? <ErrorText error={composer.blockedDetail} message={composer.blockedReason} /> : composer.blockedReason}</p>
        )}
        {composer.configurationError && <p className="say-note is-warn" role="alert"><ErrorText error={composer.configurationDetail ?? composer.configurationError} message={composer.configurationError} /></p>}
      </form>}
    </aside>
  )
})

/** The actions behind a row's "更多操作": the same ones the hover menu over the picture offers. */
function RowActions({ message, note, setNote, close, onReply }: {
  message: DanmakuMessage
  note: string | DisplayError | null
  setNote: (note: string | DisplayError | null) => void
  close: () => void
  onReply: () => void
}): React.ReactNode {
  const composer = useComposer()
  const platformComposer = usePlatformComposer()
  const actions = useDanmakuActions()
  const danmakuRoom = useSessionSelector((s) => s.danmaku.room)
  const readOnly = isReadOnlyDanmakuPlatform(message.platform) || isReadOnlyDanmakuRoom(danmakuRoom)
  const bilibiliReply = platformComposer ? bilibiliReplyTargetFor(danmakuRoom, message) : null
  const uid = message.sender?.uid
  const favoriteRevision = useRef(0)
  return (
    <>
      <span className="row-menu-user">{message.user}{!readOnly && uid && <span className="num muted"> {uid}</span>}</span>
      {!readOnly && <button type="button" className="menu-item" disabled={!composer.canEdit} onClick={onReply}>回复</button>}
      {platformComposer && bilibiliReply && (
        <button type="button" className="menu-item" disabled={!platformComposer.canEdit}
          onClick={() => { platformComposer.startReply(bilibiliReply); close() }}>回复</button>
      )}
      {!readOnly && <button type="button" className="menu-item" onClick={() => { const mine = ++favoriteRevision.current; void actions.favorite(message).then(note => { if (mine === favoriteRevision.current) setNote(note) }) }}>收藏</button>}
      <button type="button" className="menu-item" disabled={actions.copying} onClick={() => { void actions.copy(message.text); close() }}>复制</button>
      {!readOnly && uid && actions.showDetails && (
        <button type="button" className="menu-item" onClick={() => { actions.showDetails?.(message); close() }}>用户详情</button>
      )}
      {!readOnly && uid && <button type="button" className="menu-item" onClick={() => { actions.history(uid); close() }}>历史弹幕</button>}
      {!readOnly && uid && <button type="button" className="menu-item" onClick={() => { actions.mute(message); close() }}>禁言</button>}
      <button type="button" className="menu-item is-danger" onClick={() => { actions.block(message.user); close() }}>屏蔽此用户</button>
      {note && <p className="lane" role="status">{typeof note === 'string' ? note : <ErrorText error={note.detail ?? note} message={note.message} />}</p>}
    </>
  )
}

/** Danmaku room switcher, reconnect & disconnect controls anchored to the ChatDrawer header. */
function DanmakuRoomMenu({ onDone, onDisconnectRoom }: {
  onDone: () => void
  onDisconnectRoom?: () => void
}): React.ReactNode {
  const session = useSession()
  const { danmaku, officialDescriptor, commentaryDescriptor } = useSessionSelector(
    (s) => ({
      danmaku: s.danmaku,
      officialDescriptor: s.media.official.descriptor,
      commentaryDescriptor: s.media.commentary.descriptor,
    }),
    (a, b) =>
      a.danmaku === b.danmaku
      && a.officialDescriptor === b.officialDescriptor
      && a.commentaryDescriptor === b.commentaryDescriptor,
  )
  const { roomName, connectRoom, disconnectRoom } = useSourceLoader()
  const [editing, setEditing] = useState(false)
  const [room, setRoom] = useState('')
  const [platform, setPlatform] = useState<RoomPlatform>('douyu')
  const [resolving, setResolving] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lookupSeqRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      lookupSeqRef.current += 1
    }
  }, [])
  const bare = parseRoomInput(room)?.platform === null
  const parsed = parseDanmakuRoomInput(room, platform)

  const loadedChats = SOURCE_ROLES.flatMap((role) => {
    const descriptor = role === 'official' ? officialDescriptor : commentaryDescriptor
    const chat = sourceDanmakuRoom(descriptor)
    return chat ? [{ role, chat }] : []
  })

  const cancelPendingLookup = (): void => {
    lookupSeqRef.current += 1
    setResolving(false)
  }

  const disconnect = (): void => {
    cancelPendingLookup()
    onDisconnectRoom?.()
    disconnectRoom()
    setEditing(false)
  }

  return (
    <div className="source-panel">
      {!editing ? (
        <div className="row-split">
          <span className="muted" role="status">
            {danmaku.room ? `${PLATFORM_LABEL[danmakuRoom(danmaku.room).platform]}弹幕` : '弹幕'}：{
              danmaku.connected ? `已连接房间 ${roomName}` : danmaku.error
                ? <ErrorText error={danmaku.errorDetail} message={danmaku.error} />
                : danmaku.room ? `正在连接房间 ${roomName}` : '未连接'}
          </span>
          <span className="row-end">
            <button type="button" className="btn-quiet small" onClick={() => setEditing(true)}>
              {danmaku.room ? '更换房间' : '连接'}
            </button>
            {danmaku.room && <button type="button" className="btn-quiet small" onClick={disconnect}>断开</button>}
          </span>
        </div>
      ) : (
        <div className="field-stack">
          <form className="link-row" onSubmit={(event) => {
            event.preventDefault()
            if (!parsed || resolving) return
            setError(null)
            if (parsed.douyuLookup) {
              const seq = ++lookupSeqRef.current
              setResolving(true)
              void apiClient.resolveDouyuRoom(parsed.douyuLookup).then(result => {
                if (!mountedRef.current || lookupSeqRef.current !== seq) return
                if (!result.ok) {
                  setError(result.message)
                } else if (!result.value.ok) {
                  setError(result.value.failure.message)
                } else {
                  connectRoom(result.value.identity.room, result.value.identity.displayRoom ?? parsed.name)
                  setEditing(false)
                  onDone()
                }
              }).catch(() => {
                if (mountedRef.current && lookupSeqRef.current === seq) setError('弹幕房间查询失败，请重试')
              }).finally(() => {
                if (mountedRef.current && lookupSeqRef.current === seq) setResolving(false)
              })
              return
            }
            cancelPendingLookup()
            connectRoom(parsed.key, parsed.platform === 'douyu' ? undefined : parsed.name)
            setEditing(false)
            onDone()
          }}>
            <input value={room} autoFocus onChange={(event) => { setRoom(event.target.value); setError(null) }}
              aria-label="弹幕房间号" placeholder="房间号或斗鱼/B站/虎牙/抖音链接" />
            <button type="submit" className="btn-solid" disabled={!parsed || resolving}>{resolving ? '查询中' : '连接'}</button>
            {danmaku.room && (
              <button type="button" className="btn-quiet" onClick={disconnect}>断开</button>
            )}
          </form>
          {bare && (
            <Segmented label="弹幕房间所属平台" value={platform} onChange={next => { setPlatform(next); setError(null) }}
              options={[
                { value: 'douyu', label: PLATFORM_LABEL.douyu },
                { value: 'bilibili', label: PLATFORM_LABEL.bilibili },
                { value: 'huya', label: PLATFORM_LABEL.huya },
                { value: 'douyin', label: PLATFORM_LABEL.douyin },
              ]} />
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}

      {loadedChats.map(({ role, chat }) => {
        if (session.isDanmakuRoom(chat.key)) return null
        return (
          <div key={`${role}:${chat.key}`} className="row-split">
            <span className="muted" role="status">
              {ROLE_LABEL[role]}（{PLATFORM_LABEL[chat.platform]} {chat.name ?? danmakuRoom(chat.key).room}） · 未选择此房间
            </span>
            <button type="button" className="btn-quiet small" onClick={() => { cancelPendingLookup(); connectRoom(chat.key, chat.name); onDone() }}>
              选择此房间弹幕
            </button>
          </div>
        )
      })}

      {danmaku.room && (
        <button type="button" className="btn-quiet small" disabled={retrying} onClick={() => {
          const target = danmaku.room
          if (!target) return
          setRetrying(true)
          void session.retryDanmaku(target).finally(() => setRetrying(false))
        }}>
          重新连接此房间弹幕
        </button>
      )}
    </div>
  )
}
