import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
/**
 * Other live rooms on the same screen (handoff items 01, 05, 06, 09).
 *
 * The backend owns the sessions; this follows its `streams` snapshot, gives each extra stream
 * a pane or floating window, and keeps the viewer's layout. The two
 * synchronized roles are not here: these streams have no offset and no alignment, only their
 * own playback.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { apiClient } from '../../app/apiClient'
import { useOptionalSession } from '../../app/SessionContext'
import { loadSettings, youtubeResolveQuality, type AppSettings } from '../../app/settings'
import { EMPTY_DIRECT_DRAFT, hasDirectDraft, hasDirectOptions, parseDirectDraft, type DirectStreamDraft, type DirectStreamOptions } from '../../core/directStream'
import { parseSourceInput } from '../../core/mediaSources'
import { isRtmpScheme } from '../../core/rtmpUrl'
import { detectUnsupportedYoutubeCodecs } from '../../media/quality'
import type { PipState } from '../../../electron/pipManager'
import type { OpenStreamInput, StreamSessionView, StreamSessionsSnapshot } from '../../../electron/streamSessions'
import type { StageInsets } from '../../ui/floatingWindow'
import { DirectStreamFields, isDirectStreamInput } from '../DirectStreamFields'
import { Icon, Popover, Segmented } from '../kit'
import { prefersReducedMotion } from '../motion'
import { BrowserImportButton, type BrowserImportOpenOptions } from '../login/BrowserLoginImport'
import { refreshLoginStatus } from '../login/status'
import { PLATFORM_LABEL, parseRoomInput, type RoomPlatform } from '../sources'
import { arrangeStreams, clampRect, defaultRect, pruneLayout, readLayout, readLayoutPreference, selectLayoutMode,
  writeLayout, writeLayoutPreference, type Bounds, type Layout, type Rect, type StreamLayoutMode } from './layout'
import { MediaRegistry } from './mediaRegistry'
import { StreamWindow } from './StreamWindow'
import './streams.css'

const EXTRA_ID = /^stream-[a-f0-9]{32}$/

const isSnapshot = (value: unknown): value is StreamSessionsSnapshot =>
  !!value && typeof value === 'object' && Array.isArray((value as StreamSessionsSnapshot).sessions)
const isPipState = (value: unknown): value is PipState =>
  !!value && typeof value === 'object' && typeof (value as PipState).phase === 'string'

/** The 同屏观看 panel's id, which the top bar's + button names as its popover target. */
export const ADD_STREAM_POPOVER = 'add-stream'

interface AddStreamDraft {
  text: string
  roomPlatform: RoomPlatform
  directDraft: DirectStreamDraft
  directOpen: boolean
  youtubeLoginNeeded: boolean
  problem: unknown
}

export function ExtraStreams({ adding, onAddingChange, onOpenSearch, primaryRef, safeInsets, children }: {
  /** The "同屏观看" form is open. */
  adding: boolean
  onAddingChange: (adding: boolean) => void
  onOpenSearch?: () => void
  primaryRef?: React.Ref<HTMLDivElement>
  safeInsets?: StageInsets
  children?: (split: boolean) => React.ReactNode
}): React.ReactNode {
  const [registry] = useState(() => new MediaRegistry())
  const [snapshot, setSnapshot] = useState<StreamSessionsSnapshot | null>(null)
  const [pip, setPip] = useState<PipState | null>(null)
  const [streamError, setStreamError, streamDetail] = useErrorState()
  const [pipError, setPipError, pipDetail] = useErrorState()
  const [layout, setLayout] = useState<Layout>(readLayout)
  const [preference, setPreference] = useState(readLayoutPreference)
  const [order, setOrder] = useState<string[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [bounds, setBounds] = useState<Bounds>({ w: 0, h: 0 })
  const stage = useRef<HTMLDivElement | null>(null)
  const splitDrag = useRef<{ pointerId: number; offset: number } | null>(null)
  const savedLayout = useRef(layout)
  const previousIds = useRef<ReadonlySet<string>>(new Set())
  // Windows closed here; a late response must not bring one back.
  const closed = useRef(new Set<string>())

  useEffect(() => {
    registry.hold()
    return () => registry.release()
  }, [registry])

  // Subscribe first, then read: a push that lands before the read answers is newer than it.
  useEffect(() => {
    let live = true
    let pushedStreams = false
    let pushedPip = false
    const off = apiClient.subscribeFeatures((event) => {
      if (!live) return
      if (event.topic === 'streams' && isSnapshot(event.data)) { pushedStreams = true; setSnapshot(event.data); setStreamError(null) }
      else if (event.topic === 'pip' && isPipState(event.data)) { pushedPip = true; setPip(event.data); setPipError(null) }
    })
    void apiClient.feature('getStreamSessions', undefined).then((result) => {
      if (!live || pushedStreams) return
      if (!result.ok) setStreamError(result)
      else if (isSnapshot(result.value)) setSnapshot(result.value)
      else setStreamError(displayError({ code: 'invalid-stream-snapshot' }, '无法读取同屏播放状态'))
    }).catch(caught => { if (live && !pushedStreams) setStreamError(caught) })
    void apiClient.feature('getEnhancedPip', undefined).then((result) => {
      if (!live || pushedPip) return
      if (!result.ok) setPipError(result)
      else if (isPipState(result.value)) setPip(result.value)
      else setPipError(displayError({ code: 'invalid-pip-state' }, '无法读取画中画状态'))
    }).catch(caught => { if (live && !pushedPip) setPipError(caught) })
    return () => { live = false; off() }
  }, [])

  useLayoutEffect(() => {
    const node = stage.current
    if (!node) return
    const measure = (): void => setBounds((value) =>
      value.w === node.clientWidth && value.h === node.clientHeight ? value : { w: node.clientWidth, h: node.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const sessions = (snapshot?.sessions ?? []).filter((view) => EXTRA_ID.test(view.id) && !closed.current.has(view.id))
  const idsKey = sessions.map((view) => view.id).join(',')
  const arrangement = arrangeStreams(preference, sessions.length, bounds)
  const split = arrangement.kind === 'split' ? arrangement : null
  const floating = arrangement.kind === 'floating'

  // A stream that is gone takes its video, its saved window and its place in the stack with it.
  useEffect(() => {
    if (!snapshot) return
    const live = new Set(idsKey ? idsKey.split(',') : [])
    const previous = previousIds.current
    previousIds.current = live
    registry.retain(live)
    setLayout((value) => pruneLayout(value, new Set(Object.keys(value).filter(id => !previous.has(id) || live.has(id)))))
    setOrder((value) => value.every((id) => live.has(id)) ? value : value.filter((id) => live.has(id)))
    setSelected((value) => value && !live.has(value) ? null : value)
  }, [idsKey, registry, snapshot])

  // A new window gets a place once the theater has a size, and keeps it.
  useEffect(() => {
    if (!floating || bounds.w <= 0 || bounds.h <= 0 || !idsKey) return
    const ids = idsKey.split(',')
    setLayout((value) => {
      const missing = ids.filter((id) => !value[id])
      if (missing.length === 0) return value
      const next = { ...value }
      for (const id of missing) next[id] = defaultRect(ids.indexOf(id), bounds, safeInsets)
      return next
    })
  }, [bounds, floating, idsKey, safeInsets])

  useEffect(() => {
    if (savedLayout.current === layout) return
    writeLayout(layout)
    savedLayout.current = layout
  }, [layout])

  const select = useCallback((id: string) => {
    setSelected(id)
    setOrder((value) => value.at(-1) === id ? value : [...value.filter((item) => item !== id), id])
  }, [])

  const commitRect = useCallback((id: string, rect: Rect) => setLayout((value) => ({ ...value, [id]: rect })), [])

  /** Results of open/switch/restart update only a session that is still listed. */
  const applyView = useCallback((view: StreamSessionView, insert = false) => {
    if (closed.current.has(view.id)) return
    setSnapshot((value) => {
      if (!value) return insert ? { maxExtraStreams: Number.MAX_SAFE_INTEGER, sessions: [view] } : value
      const present = value.sessions.some((item) => item.id === view.id)
      if (!present && !insert) return value
      return { ...value, sessions: present ? value.sessions.map((item) => item.id === view.id ? view : item) : [...value.sessions, view] }
    })
  }, [])

  const removeLocal = useCallback((id: string) => {
    closed.current.add(id)
    registry.dispose(id)
    setSnapshot((value) => value && { ...value, sessions: value.sessions.filter((item) => item.id !== id) })
  }, [registry])

  const full = snapshot !== null && snapshot.maxExtraStreams > 0 && sessions.length >= snapshot.maxExtraStreams
  const session = useOptionalSession()
  const [savedDraft, setSavedDraft] = useState<AddStreamDraft | null>(null)
  const submitLockRef = useRef(false)
  const fullRef = useRef(full)
  fullRef.current = full
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const pendingImportRef = useRef<{
    token: string
    draft: AddStreamDraft
    retryConsumed: boolean
    retryInFlight: boolean
    succeeded: boolean
    dialogClosed: boolean
  } | null>(null)

  const prepareYoutubeImport = useCallback((draft: AddStreamDraft): BrowserImportOpenOptions => {
    const entry = {
      token: crypto.randomUUID(),
      draft,
      retryConsumed: false,
      retryInFlight: false,
      succeeded: false,
      dialogClosed: false,
    }
    pendingImportRef.current = entry
    setSavedDraft(draft)
    onAddingChange(false)

    const keepDraft = (next: Partial<AddStreamDraft>): void => {
      const updated: AddStreamDraft = { ...entry.draft, ...next }
      entry.draft = updated
      if (mountedRef.current) setSavedDraft(updated)
    }

    const onImported = async (): Promise<void> => {
      if (!mountedRef.current || entry.retryConsumed) return
      entry.retryConsumed = true
      entry.retryInFlight = true
      try {
        if (fullRef.current) {
          keepDraft({ youtubeLoginNeeded: false, problem: '同屏已满，关闭一路后可继续添加' })
          return
        }
        if (submitLockRef.current) return
        submitLockRef.current = true
        try {
          const status = await apiClient.loginStatus().catch(() => null)
          if (!mountedRef.current) return
          if (!status?.ok || !status.value?.youtube?.loggedIn) {
            keepDraft({ youtubeLoginNeeded: true, problem: 'YouTube 登录态尚未确认，请重试或使用独立窗口登录' })
            return
          }
          if (fullRef.current) {
            keepDraft({ youtubeLoginNeeded: false, problem: '同屏已满，关闭一路后可继续添加' })
            return
          }
          const parsedDirect = parseDirectDraft(entry.draft.directDraft, entry.draft.text)
          if (!parsedDirect.ok) {
            keepDraft({ youtubeLoginNeeded: false, directOpen: true, problem: parsedDirect.message })
            return
          }
          const result = await apiClient.feature(
            'openStreamSession',
            openInputFor(entry.draft.text, entry.draft.roomPlatform, parsedDirect.options, session?.settings ?? loadSettings()),
          )
          if (!mountedRef.current) return
          if (result.ok) {
            entry.succeeded = true
            if (pendingImportRef.current === entry) setSavedDraft(null)
            applyView(result.value, true)
            select(result.value.id)
            onAddingChange(false)
          } else {
            keepDraft({ youtubeLoginNeeded: false, problem: result })
          }
        } catch (caught) {
          if (mountedRef.current) {
            keepDraft({ youtubeLoginNeeded: false, problem: displayError(caught, '同屏直播间打开失败') })
          }
        } finally {
          submitLockRef.current = false
        }
      } finally {
        entry.retryInFlight = false
        if (mountedRef.current && entry.dialogClosed) {
          if (pendingImportRef.current === entry) pendingImportRef.current = null
          if (!entry.succeeded) {
            setSavedDraft(entry.draft)
            onAddingChange(true)
          }
        }
      }
    }

    const onClose = (): void => {
      entry.dialogClosed = true
      if (entry.retryInFlight) return
      if (pendingImportRef.current === entry) pendingImportRef.current = null
      if (!mountedRef.current) return
      if (entry.succeeded) {
        setSavedDraft(null)
      } else {
        setSavedDraft(entry.draft)
        onAddingChange(true)
      }
    }

    return { onImported, onClose }
  }, [applyView, onAddingChange, select, session])

  const changeMode = (mode: StreamLayoutMode): void => {
    const next = selectLayoutMode(preference, mode)
    setPreference(next)
    writeLayoutPreference(next)
  }
  const setRatio = (ratio: number): void => {
    if (!split || split.min === split.max) return
    const next = { ...preference, ratio: Math.min(split.max, Math.max(split.min, ratio)) }
    setPreference(next)
    writeLayoutPreference(next)
  }
  const positionOnAxis = (event: PointerEvent): number => {
    const box = stage.current!.getBoundingClientRect()
    return split?.direction === 'side-by-side' ? event.clientX - box.left : event.clientY - box.top
  }

  return (
    <div className="streams-stage" ref={stage} data-split={split?.direction}
      style={split ? {
        '--xs-primary': `${split.ratio}fr`, '--xs-secondary': `${1 - split.ratio}fr`,
        '--xs-divider': `${split.divider}px`, '--xs-stream-share': `${split.streamShare * 100}%`,
      } as CSSProperties : undefined}>
      <div className="streams-primary" ref={primaryRef}>
        {children?.(split !== null)}
        {(streamError || pipError) && <div className="extra-streams">
          {streamError && <p className="xs-state-error" role="alert"><ErrorText error={streamDetail ?? streamError} message={streamError} /></p>}
          {pipError && <p className="xs-state-error" role="alert"><ErrorText error={pipDetail ?? pipError} message={pipError} /></p>}
        </div>}
      </div>
      {split && (split.divider > 0 ? (
        <div className="xs-divider" role="separator" aria-label="分屏分隔线"
          aria-orientation={split.direction === 'side-by-side' ? 'vertical' : 'horizontal'}
          aria-valuemin={Math.round(split.min * 100)} aria-valuemax={Math.round(split.max * 100)} aria-valuenow={Math.round(split.ratio * 100)}
          aria-disabled={split.min === split.max || undefined} tabIndex={split.min < split.max ? 0 : undefined}
          onPointerDown={(event) => {
            if (event.button !== 0 || split.min === split.max) return
            const space = (split.direction === 'side-by-side' ? bounds.w : bounds.h) - split.divider
            splitDrag.current = { pointerId: event.pointerId, offset: positionOnAxis(event) - split.ratio * space }
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            const drag = splitDrag.current
            if (!drag || drag.pointerId !== event.pointerId) return
            const space = (split.direction === 'side-by-side' ? bounds.w : bounds.h) - split.divider
            if (space > 0) setRatio((positionOnAxis(event) - drag.offset) / space)
          }}
          onLostPointerCapture={() => { splitDrag.current = null }}
          onKeyDown={(event) => {
            const [back, forward] = split.direction === 'side-by-side' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
            const ratio = event.key === back ? split.ratio - 0.02 : event.key === forward ? split.ratio + 0.02
              : event.key === 'Home' ? split.min : event.key === 'End' ? split.max : null
            if (ratio === null) return
            event.preventDefault()
            setRatio(ratio)
          }} />
      ) : <div aria-hidden="true" />)}
      <div className={split ? 'xs-split-streams' : 'extra-streams'}>
        {sessions.map((view, index) => {
          const stacked = order.indexOf(view.id)
          return (
            <StreamWindow
              key={view.id}
              view={view}
              placement={floating ? {
                rect: clampRect(layout[view.id] ?? defaultRect(index, bounds, safeInsets), bounds, safeInsets),
                bounds,
                insets: safeInsets,
                z: stacked < 0 ? 1 : stacked + 2,
              } : null}
              selected={selected === view.id}
              pip={pip}
              registry={registry}
              onSelect={select}
              onRect={commitRect}
              onView={applyView}
              onClosed={removeLocal}
              onPip={setPip}
            />
          )
        })}
      </div>
      <Popover
        id={ADD_STREAM_POPOVER}
        open={adding}
        onOpen={() => onAddingChange(true)}
        onClose={() => {
          if (!pendingImportRef.current) setSavedDraft(null)
          onAddingChange(false)
        }}
        className="xs-add"
        label="同屏观看"
      >
        <AddStreamForm
          mode={preference.mode}
          onModeChange={changeMode}
          full={full}
          initialDraft={savedDraft}
          submitLockRef={submitLockRef}
          onPrepareYoutubeImport={prepareYoutubeImport}
          onOpenSearch={onOpenSearch ? () => {
            setSavedDraft(null)
            onAddingChange(false)
            onOpenSearch()
          } : undefined}
          onOpened={(view, closeForm) => {
            applyView(view, true)
            select(view.id)
            if (closeForm) {
              setSavedDraft(null)
              onAddingChange(false)
            }
          }}
        />
      </Popover>
    </div>
  )
}

/** What to send for what was typed: a bare room needs its platform, a link speaks for itself. */
export function openInputFor(
  text: string,
  roomPlatform: RoomPlatform,
  direct?: DirectStreamOptions,
  qualitySettings?: Partial<Pick<AppSettings, 'autoHighestQuality' | 'youtubeDefaultQuality' | 'preferAdaptive'>>,
): OpenStreamInput {
  const preferHighestQuality = typeof qualitySettings?.autoHighestQuality === 'boolean'
    ? qualitySettings.autoHighestQuality
    : undefined
  const typed = parseRoomInput(text)
  if (typed) {
    return {
      input: typed.room,
      platform: typed.platform ?? roomPlatform,
      ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
    }
  }
  const trimmed = text.trim()
  const isRtmp = isRtmpScheme(trimmed)
  const effectiveDirect = isRtmp
    ? (direct?.label ? { label: direct.label } : undefined)
    : direct
  const parsed = parseSourceInput(isRtmp ? text : trimmed)
  if (parsed.ok && parsed.platform === 'direct') {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : parsed.url
    return {
      input: normalized,
      ...(normalized !== trimmed || hasDirectOptions(effectiveDirect) ? { platform: 'direct' } : {}),
      ...(hasDirectOptions(effectiveDirect) ? { direct: effectiveDirect } : {}),
    }
  }
  if (parsed.ok && parsed.platform === 'youtube') {
    const excludeVideoCodecs = detectUnsupportedYoutubeCodecs()
    const resolved = qualitySettings ? youtubeResolveQuality(qualitySettings) : null
    return {
      input: trimmed,
      ...(resolved?.quality ? { quality: resolved.quality } : {}),
      ...(resolved?.preferAdaptive ? { preferAdaptive: true } : {}),
      ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
      ...(excludeVideoCodecs.length > 0 ? { excludeVideoCodecs } : {}),
    }
  }
  return {
    input: trimmed,
    ...(preferHighestQuality !== undefined ? { preferHighestQuality } : {}),
  }
}

function AddStreamForm({
  full,
  mode,
  onModeChange,
  initialDraft,
  submitLockRef,
  onPrepareYoutubeImport,
  onOpenSearch,
  onOpened,
}: {
  full: boolean
  mode: StreamLayoutMode
  onModeChange: (mode: StreamLayoutMode) => void
  initialDraft: AddStreamDraft | null
  submitLockRef: React.MutableRefObject<boolean>
  onPrepareYoutubeImport: (draft: AddStreamDraft) => BrowserImportOpenOptions
  onOpenSearch?: () => void
  onOpened: (view: StreamSessionView, closeForm: boolean) => void
}): React.ReactNode {
  const session = useOptionalSession()
  const [text, setText] = useState(() => initialDraft?.text ?? '')
  const [roomPlatform, setRoomPlatform] = useState<RoomPlatform>(() => initialDraft?.roomPlatform ?? 'douyu')
  const [directDraft, setDirectDraft] = useState<DirectStreamDraft>(() => initialDraft?.directDraft ?? { ...EMPTY_DIRECT_DRAFT })
  const [directOpen, setDirectOpen] = useState(() => initialDraft?.directOpen ?? false)
  const [busy, setBusy] = useState(false)
  const [youtubeLoginNeeded, setYoutubeLoginNeeded] = useState(() => initialDraft?.youtubeLoginNeeded ?? false)
  const [loggingInYoutube, setLoggingInYoutube] = useState(false)
  const [problem, setProblem, problemDetail] = useErrorState()
  const inputVersionRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    if (initialDraft?.problem) setProblem(initialDraft.problem)
    return () => { mountedRef.current = false }
  }, [])
  const bareRoom = parseRoomInput(text)?.platform === null
  const directConfigured = isRtmpScheme(text) ? Boolean(directDraft.label.trim()) : hasDirectDraft(directDraft)
  const directVisible = !bareRoom && (text.trim() === '' || isDirectStreamInput(text) || directOpen || directConfigured)
  const subrowMode: 'platform' | 'direct' | 'none' = bareRoom ? 'platform' : (directVisible ? 'direct' : 'none')
  const [subrowExit, setSubrowExit] = useState<{ prevMode: 'platform' | 'direct' | 'none'; leaving: 'direct' | 'platform' | null; platform: RoomPlatform; handoff: boolean }>({
    prevMode: subrowMode,
    leaving: null,
    platform: roomPlatform,
    handoff: false,
  })
  if (subrowMode !== subrowExit.prevMode) {
    const leaving = prefersReducedMotion() || subrowExit.prevMode === 'none' ? null : subrowExit.prevMode
    setSubrowExit({
      prevMode: subrowMode,
      leaving,
      platform: roomPlatform,
      handoff: leaving !== null && subrowMode !== 'none',
    })
  }
  useEffect(() => {
    if (!subrowExit.leaving) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))
    }, 130)
    return () => window.clearTimeout(timer)
  }, [subrowExit.leaving])
  useEffect(() => {
    if (!subrowExit.handoff) return
    const timer = window.setTimeout(() => {
      setSubrowExit(current => (current.handoff ? { ...current, handoff: false } : current))
    }, 270)
    return () => window.clearTimeout(timer)
  }, [subrowExit.handoff])
  const hasSubrow = subrowMode !== 'none' || subrowExit.leaving !== null

  const submitStreamLocked = async (skipYoutubeLoginCheck = false): Promise<void> => {
    const submittedText = text
    const submittedPlatform = roomPlatform
    const submittedDirect = directDraft
    const submittedVersion = inputVersionRef.current
    if (full || !submittedText.trim()) return
    if (isRtmpScheme(submittedText) && /[\x00-\x1f\x7f]/.test(submittedText)) {
      setYoutubeLoginNeeded(false)
      setProblem('RTMP 直播流地址格式无效，请检查是否包含非法控制字符')
      return
    }
    const parsedDirect = parseDirectDraft(submittedDirect, submittedText)
    if (!parsedDirect.ok) {
      setYoutubeLoginNeeded(false)
      setProblem(parsedDirect.message)
      setDirectOpen(true)
      return
    }
    setBusy(true)
    setYoutubeLoginNeeded(false)
    setProblem(null)
    try {
      if (!skipYoutubeLoginCheck && !parseRoomInput(submittedText)) {
        const trimmed = submittedText.trim()
        const parsed = parseSourceInput(isRtmpScheme(trimmed) ? submittedText : trimmed)
        if (parsed.ok && parsed.platform === 'youtube') {
          const status = await apiClient.loginStatus().catch(() => null)
          if (!mountedRef.current || inputVersionRef.current !== submittedVersion) return
          if (status?.ok && status.value?.youtube && !status.value.youtube.loggedIn) {
            setYoutubeLoginNeeded(true)
            setProblem('观看 YouTube 直播需要先登录 YouTube 账号，登录后将自动重新载入')
            return
          }
        }
      }
      const result = await apiClient.feature('openStreamSession', openInputFor(submittedText, submittedPlatform, parsedDirect.options, session?.settings ?? loadSettings()))
      if (!mountedRef.current) return
      if (result.ok) onOpened(result.value, inputVersionRef.current === submittedVersion)
      else if (inputVersionRef.current === submittedVersion) setProblem(result)
    } catch (caught) {
      if (mountedRef.current && inputVersionRef.current === submittedVersion) setProblem(displayError(caught, '同屏直播间打开失败'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const submitStream = async (skipYoutubeLoginCheck = false): Promise<void> => {
    if (submitLockRef.current || busy || loggingInYoutube || full || !text.trim()) return
    submitLockRef.current = true
    try {
      await submitStreamLocked(skipYoutubeLoginCheck)
    } finally {
      submitLockRef.current = false
    }
  }

  const loginYoutubeAndRetry = async (): Promise<void> => {
    if (submitLockRef.current || busy || loggingInYoutube) return
    submitLockRef.current = true
    setLoggingInYoutube(true)
    setProblem(null)
    let signedInNow = false
    try {
      const result = await apiClient.login('youtube')
      if (!mountedRef.current) return
      if (!result.ok) {
        if (result.code !== 'login-cancelled') setProblem(result)
        return
      }
      signedInNow = true
      setYoutubeLoginNeeded(false)
      void refreshLoginStatus()
      if (mountedRef.current) {
        setLoggingInYoutube(false)
        await submitStreamLocked(true)
      }
    } catch (caught) {
      if (mountedRef.current && !signedInNow) setProblem(displayError(caught, '登录暂时失败，请重试'))
    } finally {
      if (mountedRef.current) setLoggingInYoutube(false)
      submitLockRef.current = false
    }
  }

  return (
    <form className="xs-add-form" onSubmit={(event) => {
      event.preventDefault()
      if (!loggingInYoutube) void submitStream()
    }}>
      <div className="xs-add-head">
        <p className="xs-add-title">同屏观看</p>
        {onOpenSearch && (
          <button
            type="button"
            className="btn-quiet small"
            disabled={full}
            onClick={onOpenSearch}
          >
            <Icon name="search" />
            <span>搜索直播间</span>
          </button>
        )}
      </div>
      <Segmented label="同屏布局" value={mode} onChange={onModeChange}
        options={[{ value: 'side-by-side', label: '左右分屏' }, { value: 'stacked', label: '上下分屏' },
          { value: 'custom', label: '自定义' }, { value: 'floating', label: '悬浮窗' }]} />
      <div className="link-row">
        <input value={text} autoFocus spellCheck={false} onChange={(event) => {
          const next = event.target.value
          inputVersionRef.current++
          setText(next)
          if (parseRoomInput(next)?.platform === null && directOpen) setDirectOpen(false)
          setYoutubeLoginNeeded(false)
          setProblem(null)
        }}
          aria-label="直播间房间号或链接" placeholder="直播间链接、房间号或 HTTP / RTMP 直链" />
        <button type="submit" className="btn-solid" disabled={busy || loggingInYoutube || full || text.trim() === ''}>
          {busy ? '打开中' : '打开'}
        </button>
      </div>
      {hasSubrow && (
        <div className="source-subrow" data-handoff={subrowExit.handoff || undefined}>
          {!bareRoom && (
            <DirectStreamFields
              input={text}
              draft={directDraft}
              open={directOpen}
              disabled={busy || loggingInYoutube || full}
              onToggle={() => setDirectOpen(open => !open)}
              onChange={next => { inputVersionRef.current++; setDirectDraft(next); setYoutubeLoginNeeded(false); setProblem(null) }}
            />
          )}
          {bareRoom && (
            <div className="source-subrow-enter">
              <Segmented label="房间号所属平台" value={roomPlatform} onChange={next => { inputVersionRef.current++; setRoomPlatform(next) }}
                options={[{ value: 'douyu', label: PLATFORM_LABEL.douyu }, { value: 'bilibili', label: PLATFORM_LABEL.bilibili }, { value: 'huya', label: PLATFORM_LABEL.huya }, { value: 'douyin', label: PLATFORM_LABEL.douyin }]} />
            </div>
          )}
          {subrowExit.leaving === 'platform' && !bareRoom && (
            <div
              className="source-subrow-leaving"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <div className="seg">
                {(['douyu', 'bilibili', 'huya', 'douyin'] as const).map(platform => (
                  <span key={platform} className={`source-seg-ghost${subrowExit.platform === platform ? ' is-on' : ''}`}>
                    {PLATFORM_LABEL[platform]}
                  </span>
                ))}
              </div>
            </div>
          )}
          {subrowExit.leaving === 'direct' && bareRoom && (
            <div
              className="source-subrow-leaving is-end"
              aria-hidden="true"
              inert
              onAnimationEnd={() => setSubrowExit(current => (current.leaving ? { ...current, leaving: null } : current))}
            >
              <span className="btn-quiet small direct-toggle">
                <Icon name="tune" />
                <span>纯流选项</span>
              </span>
            </div>
          )}
        </div>
      )}
      {full && <p className="muted">同屏已满，关闭一路后可继续添加</p>}
      {problem && (
        <div className="form-error" role="alert">
          <p><ErrorText error={problemDetail ?? problem} message={problem} /></p>
          {youtubeLoginNeeded && (
            <div className="error-action-row">
              <button type="button" className="btn-solid small" disabled={busy || loggingInYoutube} onClick={() => void loginYoutubeAndRetry()}>
                {loggingInYoutube ? '等待登录…' : '登录 YouTube 并重试'}
              </button>
              <BrowserImportButton
                platform="youtube"
                disabled={busy || loggingInYoutube}
                prepareImport={() => onPrepareYoutubeImport({
                  text,
                  roomPlatform,
                  directDraft,
                  directOpen,
                  youtubeLoginNeeded: true,
                  problem: problemDetail ?? problem,
                })}
                hideWhenUnavailable
              />
            </div>
          )}
        </div>
      )}
    </form>
  )
}
