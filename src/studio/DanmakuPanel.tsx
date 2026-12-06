/**
 * How danmaku look over the picture, which ones never show, and what is added to the ones
 * sent. Every change applies live to the running layer, so there is no save button: the
 * picture behind is the preview.
 *
 * Two stores sit behind this panel. Look and blocking live in the renderer's settings;
 * spacing, duplicate handling, the bot filter, sender details and the prefix/suffix are kept
 * by the main process (so the PiP window shares them) and change only through its IPC, with
 * the saved value coming back as the source of truth.
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ErrorText, useErrorState } from '../ui/ErrorDetails'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { maxDanmakuLanes } from '../core/danmakuLanes'
import { danmakuLaneHeight, type DanmakuPreferences } from '../core/danmakuProcessing'
import type { MessageAffixes } from '../core/messageComposition'
import { useComposer } from './composer'
import { Icon, Range, Segmented, Switch } from './kit'
import { applyScrollOffsets, canAnimateElement, cancelSlotGhost, cloneVisualSubtree, EASE_EXIT, scheduleSlotGhost } from './motion'
import { isReadOnlyDanmakuRoom } from '../../server/danmaku/types'

const FALLBACK_STAGE_HEIGHT_PX = 720

function fallbackStageHeight(): number {
  return typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : FALLBACK_STAGE_HEIGHT_PX
}

export function DanmakuPanel({ onClose, stageRef }: {
  onClose: () => void
  stageRef?: RefObject<HTMLElement | null>
}): React.ReactNode {
  const session = useSession()
  const { settings, danmakuPreferences: prefs, danmaku: connection } = useSessionSnapshot()
  const readOnly = isReadOnlyDanmakuRoom(connection.room)
  const danmaku = settings.danmaku
  const writes = settings.douyuWrites
  const composer = useComposer()
  const panelRef = useRef<HTMLElement | null>(null)
  const [stageHeight, setStageHeight] = useState<number>(fallbackStageHeight)
  const [problem, setProblem, problemDetail] = useErrorState(null)

  // Keep the exit ghost inside `.theater` (ordinary z-index 45, never top-layer) so it never covers open modals.
  useLayoutEffect(() => {
    const node = panelRef.current
    const host = node?.closest<HTMLElement>('.theater') ?? null
    cancelSlotGhost(host, 'danmaku-panel')
    return () => {
      if (!node || !host || !host.isConnected || !canAnimateElement(node)) return
      const { clone, scrollPairs } = cloneVisualSubtree(node)
      clone.classList.add('is-exiting-ghost')
      scheduleSlotGhost(host, 'danmaku-panel', () => {
        host.appendChild(clone)
        applyScrollOffsets(scrollPairs)
        const anim = clone.animate(
          [
            { opacity: 1, transform: 'translateY(0) scale(1)' },
            { opacity: 0, transform: 'translateY(6px) scale(0.98)' },
          ],
          { duration: 130, easing: EASE_EXIT, fill: 'forwards' },
        )
        return { root: clone, animations: [anim], timeoutMs: 130 }
      })
    }
  }, [])

  useLayoutEffect(() => {
    const target = stageRef?.current
      ?? (typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.danmaku-stage') : null)
    const measure = (): void => {
      const measured = target?.clientHeight ?? 0
      setStageHeight(measured > 0 ? measured : fallbackStageHeight())
    }
    measure()
    if (!target || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    return () => observer.disconnect()
  }, [stageRef])

  const setPrefs = (patch: Partial<DanmakuPreferences>): void => {
    setProblem(null)
    void apiClient.feature('setDanmakuPreferences', patch).then((result) => {
      if (result.ok) session.configureDanmakuProcessing(result.value.preferences)
      else setProblem(result)
    }).catch(setProblem)
  }
  const set = session.updateDanmakuSettings.bind(session)
  const invalid = new Map(session.invalidPatterns.map((entry) => [entry.source, entry.message]))
  const laneHeight = danmakuLaneHeight(danmaku.fontSize, prefs.verticalGapPx)
  const maxStageLines = maxDanmakuLanes(stageHeight, laneHeight)
  const unlimitedSlot = maxStageLines + 1
  const lineSliderValue = danmaku.maxLines <= 0 ? unlimitedSlot : Math.min(danmaku.maxLines, maxStageLines)

  return (
    <aside ref={panelRef} className="float-panel" aria-label="弹幕设置" data-popover-open="true"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}>
      <header className="float-head">
        <h2>弹幕</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭弹幕设置"><Icon name="close" /></button>
      </header>
      <div className="float-body">
        <Switch label="显示弹幕" checked={danmaku.enabled} onChange={(enabled) => set({ enabled })} />
        <Switch label="鼠标悬停暂停弹幕" detail="关闭后鼠标划过弹幕不会停留或弹出菜单"
          checked={danmaku.hoverPause} onChange={(hoverPause) => set({ hoverPause })} />
        <Switch label="弹幕列表显示礼物" checked={danmaku.showGifts}
          onChange={(showGifts) => set({ showGifts })} />

        <Range label="字号" value={danmaku.fontSize} min={14} max={48} step={1} unit="px" onChange={(fontSize) => set({ fontSize })} />
        <Range label="速度" value={danmaku.speed} min={60} max={360} step={10} unit="" format={(v) => v < 130 ? '慢' : v > 220 ? '快' : '中'}
          onChange={(speed) => set({ speed })} />
        <Range label="透明度" value={Math.round((1 - danmaku.opacity) * 100)} min={0} max={80} step={5} unit="%"
          onChange={(value) => set({ opacity: 1 - value / 100 })} />
        <Range label="密度" value={Math.round(danmaku.density * 100)} min={10} max={100} step={10} unit="%"
          onChange={(value) => set({ density: value / 100 })} />
        <div className="field-stack">
          <span className="field-label">占用画面</span>
          <Segmented label="占用画面" value={danmaku.area} onChange={(area) => set({ area, maxLines: 0 })}
            options={[{ value: 'quarter', label: '顶部' }, { value: 'half', label: '上半屏' }, { value: 'full', label: '全屏' }]} />
        </div>
        <Range label="最大行数" value={lineSliderValue} min={1} max={unlimitedSlot} step={1} unit="行"
          format={(v) => v >= unlimitedSlot ? '不限' : `${v} 行`}
          onChange={(v) => set({ maxLines: v >= unlimitedSlot ? 0 : v })} />
        <Switch label="弹幕浮于摄像头上方" checked={danmaku.danmakuOverCamera}
          onChange={(danmakuOverCamera) => set({ danmakuOverCamera })} />

        <h3 className="float-sub">屏蔽</h3>
        <Chips label="关键词" placeholder="回车添加，支持正则表达式" values={danmaku.filter.blockedPatterns} invalid={invalid}
          onChange={(blockedPatterns) => set({ filter: { ...danmaku.filter, blockedPatterns } })} />
        <Chips label="用户" placeholder="回车添加用户名" values={danmaku.filter.blockedUsers}
          onChange={(blockedUsers) => set({ filter: { ...danmaku.filter, blockedUsers } })} />
        <Range label="长度上限" value={danmaku.filter.maxLength} min={0} max={80} step={5} unit="字"
          format={(v) => v === 0 ? '不限' : `${v} 字`}
          onChange={(maxLength) => set({ filter: { ...danmaku.filter, maxLength } })} />

        <h3 className="float-sub">处理</h3>
        <Range label="行间距" value={prefs.verticalGapPx} min={0} max={64} step={1} unit="px"
          onChange={(verticalGapPx) => setPrefs({ verticalGapPx })} />
        <div className="field-stack">
          <span className="field-label">重复弹幕</span>
          <Segmented label="重复弹幕" value={prefs.duplicateMode} onChange={(duplicateMode) => setPrefs({ duplicateMode })}
            options={[{ value: 'all', label: '全部显示' }, { value: 'single', label: '只显示一条' }, { value: 'combo', label: '合并计数' }]} />
        </div>
        {prefs.duplicateMode !== 'all' && (
          <Range label="重复判定时长" value={prefs.duplicateWindowSeconds} min={1} max={30} step={1} unit=" 秒"
            onChange={(duplicateWindowSeconds) => setPrefs({ duplicateWindowSeconds })} />
        )}
        {!readOnly && <>
          <Switch label="过滤疑似机器人弹幕" detail="可能误过滤正常弹幕"
            checked={prefs.filterSuspectedBots} onChange={(filterSuspectedBots) => setPrefs({ filterSuspectedBots })} />
          <Switch label="在弹幕菜单显示用户详情"
            checked={prefs.showUserDetails} onChange={(showUserDetails) => setPrefs({ showUserDetails })} />
          {writes && <>
            <h3 className="float-sub">发送</h3>
            <Affixes value={composer.affixes} onProblem={setProblem} />
          </>}
        </>}
        {problem && <p className="form-error" role="alert"><ErrorText error={problemDetail ?? problem} message={problem} /></p>}
      </div>
    </aside>
  )
}

function Chips({ label, placeholder, values, invalid, onChange }: {
  label: string; placeholder: string; values: string[]
  invalid?: Map<string, string>
  onChange: (values: string[]) => void
}): React.ReactNode {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const value = draft.trim()
    if (!value) return
    if (!values.includes(value)) onChange([...values, value])
    setDraft('')
  }
  return (
    <div className="chips" role="group" aria-label={`屏蔽${label}`}>
      <span className="field-label">{label}</span>
      <div className="chips-box">
        {values.map((value) => (
          <span key={value} className={`chip-tag ${invalid?.has(value) ? 'is-invalid' : ''}`.trim()} title={invalid?.get(value)}>
            {value}
            {invalid?.has(value) && <ErrorText error={{ source: value, message: invalid.get(value) }} message="" />}
            <button type="button" aria-label={`移除 ${value}`} onClick={() => onChange(values.filter((item) => item !== value))}>
              <Icon name="close" />
            </button>
          </span>
        ))}
        <input value={draft} placeholder={values.length === 0 ? placeholder : ''} aria-label={`添加屏蔽${label}`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); add() }
            else if (event.key === 'Backspace' && draft === '' && values.length > 0) onChange(values.slice(0, -1))
          }}
          onBlur={add} />
      </div>
    </div>
  )
}

/**
 * Prefix and suffix for typed messages ("+1" always goes out verbatim). Edited as drafts and
 * saved on blur, so every keystroke is not a write to disk.
 */
function Affixes({ value, onProblem }: { value: MessageAffixes; onProblem: (problem: unknown) => void }): React.ReactNode {
  const [prefix, setPrefix] = useState(value.prefix)
  const [suffix, setSuffix] = useState(value.suffix)
  useEffect(() => { setPrefix(value.prefix); setSuffix(value.suffix) }, [value.prefix, value.suffix])
  const save = (patch: Partial<MessageAffixes>): void => {
    onProblem(null)
    void apiClient.feature('setMessageAffixes', patch).then((result) => { if (!result.ok) onProblem(result) }).catch(onProblem)
  }
  return (
    <>
      <Switch label="前缀与后缀" detail="仅手动发送时添加；+1 原样发送" checked={value.enabled}
        onChange={(enabled) => save({ enabled })} />
      {value.enabled && (
        <div className="affixes">
          <input className="text-input" value={prefix} maxLength={128} aria-label="前缀" placeholder="前缀"
            onChange={(event) => setPrefix(event.target.value)} onBlur={() => { if (prefix !== value.prefix) save({ prefix }) }} />
          <input className="text-input" value={suffix} maxLength={128} aria-label="后缀" placeholder="后缀"
            onChange={(event) => setSuffix(event.target.value)} onBlur={() => { if (suffix !== value.suffix) save({ suffix }) }} />
          <p className="muted affixes-preview">预览：{prefix}弹幕内容{suffix}</p>
        </div>
      )}
    </>
  )
}
