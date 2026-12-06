import { useEffect, useMemo, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import { emoteSource, type BilibiliEmote } from '../core/bilibiliMetadata'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import type { BilibiliEmoteCatalog, BilibiliEmoteItem, BilibiliEmotePackage } from '../../server/platforms/bilibiliEmotes'
import { Icon, Popover, usePopover } from './kit'

export interface EmotePopoverControl {
  isOpen: () => boolean
  close: () => void
}

function emoteTooltip(emote: BilibiliEmoteItem, locked: boolean, missingUnique: boolean): string {
  if (missingUnique) return `${emote.text}（暂不可发送）`
  if (!locked) return emote.text
  if (emote.requiredMedalLevel !== undefined && emote.requiredMedalLevel > 0) {
    return `${emote.text}（需粉丝勋章 ${emote.requiredMedalLevel} 级）`
  }
  return `${emote.text}（暂未解锁）`
}

function EmoteThumb({ url, text }: { url: string; text: string }): React.ReactNode {
  const [failed, setFailed] = useState(false)
  const src = emoteSource(url)
  if (failed || !src) return <span className="bili-emote-fallback">{text}</span>
  return (
    <img
      className="bili-emote-thumb"
      src={src}
      alt={text}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  )
}

export function BilibiliEmotePicker({
  room,
  canEdit,
  canSendEmote,
  controlRef,
  onOpenChange,
  onInsertText,
  onSendEmote,
}: {
  room: string
  canEdit: boolean
  canSendEmote: boolean
  controlRef?: React.RefObject<EmotePopoverControl | null>
  onOpenChange?: (open: boolean) => void
  onInsertText: (text: string) => void
  onSendEmote: (unique: string, emote: BilibiliEmote) => void
}): React.ReactNode {
  const pop = usePopover()
  const { close: closePopover } = pop
  const [catalog, setCatalog] = useState<BilibiliEmoteCatalog | null>(null)
  const [problem, setProblem] = useState('')
  const [generation, setGeneration] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [hoveredLabel, setHoveredLabel] = useState<string | null>(null)
  const stickerDispatchLock = useRef(false)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const openStateRef = useRef(pop.open)
  openStateRef.current = pop.open

  useEffect(() => {
    if (!controlRef) return
    controlRef.current = {
      isOpen: () => {
        if (openStateRef.current) return true
        const panel = typeof document !== 'undefined' ? document.getElementById(pop.popover.id) : null
        return Boolean(panel && typeof panel.matches === 'function' && panel.matches(':popover-open'))
      },
      close: () => closePopover(),
    }
    return () => { controlRef.current = null }
  }, [controlRef, closePopover, pop.popover.id])

  useEffect(() => {
    stickerDispatchLock.current = false
    closePopover()
    setCatalog(null)
    setProblem('')
    setActiveIndex(0)
    setHoveredLabel(null)
  }, [room, closePopover])

  useEffect(() => {
    if (canSendEmote) stickerDispatchLock.current = false
  }, [canSendEmote])

  useEffect(() => {
    const releaseFeatures = apiClient.subscribeFeatures(event => {
      if (event.topic === 'bilibili-lottery-invalidated') {
        setCatalog(null)
        setGeneration(previous => previous + 1)
      }
    })
    const releaseLogin = subscribeLoginStateChanged(({ platforms }) => {
      if (!platforms || platforms.includes('bilibili')) {
        setCatalog(null)
        setGeneration(previous => previous + 1)
      }
    })
    return () => {
      releaseFeatures()
      releaseLogin()
    }
  }, [])

  useEffect(() => {
    if (!pop.open || (catalog && `bilibili:${catalog.room}` === room)) return
    let active = true
    setProblem('')
    void apiClient.feature('getBilibiliEmoteCatalog', { room }).then(result => {
      if (!active) return
      if (result.ok && `bilibili:${result.value.room}` === room) {
        setCatalog(result.value)
        setActiveIndex(0)
      } else {
        setProblem(!result.ok && result.code === 'login-required' ? '请先登录哔哩哔哩' : '哔哩哔哩表情暂不可用')
      }
    }).catch(() => {
      if (active) setProblem('哔哩哔哩表情暂不可用')
    })
    return () => { active = false }
  }, [room, pop.open, generation, catalog])

  useEffect(() => {
    onOpenChange?.(pop.open)
  }, [pop.open, onOpenChange])

  useEffect(() => {
    if (!pop.open) {
      setHoveredLabel(null)
      if (canSendEmote) stickerDispatchLock.current = false
    }
  }, [pop.open, canSendEmote])

  const packages = useMemo<BilibiliEmotePackage[]>(
    () => (catalog?.packages ?? []).filter(group => group.emotes.length > 0),
    [catalog],
  )
  const safeIndex = activeIndex < packages.length ? activeIndex : 0
  const activeGroup = packages[safeIndex] ?? null
  const isInlineGroup = activeGroup ? activeGroup.pkgType === 3 : true

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (packages.length <= 1 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? packages.length - 1
        : (safeIndex + (event.key === 'ArrowRight' ? 1 : -1) + packages.length) % packages.length
    setActiveIndex(nextIndex)
    setHoveredLabel(null)
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <>
      <button
        type="button"
        className="icon-btn say-emote-btn"
        aria-label="选择表情"
        title="选择表情"
        {...pop.trigger}
      >
        <Icon name="smile" />
      </button>
      <Popover {...pop.popover} className="bili-emote-pop" label="哔哩哔哩表情选择器">
        {catalog ? (
          packages.length === 0 ? (
            <p className="bili-emote-status" role="status">官方未返回可用表情</p>
          ) : (
            <div className="bili-emote-picker">
              <div className="bili-emote-tabs" role="tablist" aria-label="表情分组" onKeyDown={onTabKeyDown}>
                {packages.map((group, index) => (
                  <button
                    key={`${group.name}:${index}`}
                    ref={node => { tabRefs.current[index] = node }}
                    type="button"
                    role="tab"
                    tabIndex={index === safeIndex ? 0 : -1}
                    aria-selected={index === safeIndex}
                    className={index === safeIndex ? 'is-on' : undefined}
                    onClick={() => {
                      setActiveIndex(index)
                      setHoveredLabel(null)
                    }}
                  >
                    {group.name}
                  </button>
                ))}
              </div>
              {activeGroup && (
                <div
                  className={`bili-emote-grid ${isInlineGroup ? 'is-inline' : 'is-large'}`}
                  role="tabpanel"
                  aria-label={activeGroup.name}
                  onPointerLeave={() => setHoveredLabel(null)}
                >
                  {activeGroup.emotes.map((emote, index) => {
                    const isInline = activeGroup.pkgType === 3
                    const isSticker = !isInline && Boolean(emote.unique)
                    const missingUnique = !isInline && !emote.unique
                    // Fail-closed: both sticker groups and guard/inline groups require explicit `unlocked === true`.
                    const locked = emote.unlocked !== true
                    const disabled = locked || missingUnique || (isSticker ? !canSendEmote : !canEdit)
                    const label = emoteTooltip(emote, locked, missingUnique)
                    return (
                      <button
                        key={`${emote.id ?? emote.unique ?? emote.text}:${index}`}
                        type="button"
                        className={`bili-emote-btn ${isSticker || missingUnique ? 'is-large' : 'is-inline'} ${locked || missingUnique ? 'is-locked' : ''}`.trim()}
                        title={label}
                        aria-label={label}
                        disabled={disabled}
                        onPointerEnter={() => setHoveredLabel(label)}
                        onFocus={() => setHoveredLabel(label)}
                        onBlur={() => setHoveredLabel(current => current === label ? null : current)}
                        onClick={() => {
                          if (locked || missingUnique) return
                          if (isSticker && emote.unique) {
                            if (stickerDispatchLock.current || !canSendEmote) return
                            stickerDispatchLock.current = true
                            onSendEmote(emote.unique, { text: emote.text, url: emote.url })
                            closePopover()
                          } else if (canEdit) {
                            onInsertText(emote.text)
                          }
                        }}
                      >
                        <EmoteThumb url={emote.url} text={emote.text} />
                      </button>
                    )
                  })}
                </div>
              )}
              <div className="bili-emote-foot" aria-live="polite">
                <span>{hoveredLabel ?? (!isInlineGroup ? '点击大表情将直接发送' : '\u00a0')}</span>
              </div>
            </div>
          )
        ) : (
          <p className="bili-emote-status" role="status">{problem || '正在读取表情…'}</p>
        )}
      </Popover>
    </>
  )
}
