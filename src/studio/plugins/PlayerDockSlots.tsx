import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DEFAULT_DOCK_SLOT_STATE,
  usePluginHost,
  type RegisteredPlayerDockAction,
} from '../../plugins/pluginHost'
import { PluginErrorBoundary } from '../../plugins/PluginErrorBoundary'
import type { PluginDockSlotState, PluginPlayerContext } from '../../../packages/plugin-sdk'

interface DockEntryRuntime {
  open: boolean
  state: PluginDockSlotState
}

function safeInitialState(item: RegisteredPlayerDockAction, player: PluginPlayerContext): PluginDockSlotState {
  try {
    return item.contribution.getInitialState?.(player) ?? DEFAULT_DOCK_SLOT_STATE
  } catch {
    return DEFAULT_DOCK_SLOT_STATE
  }
}

function safeResolveState(
  item: RegisteredPlayerDockAction,
  player: PluginPlayerContext,
  current: PluginDockSlotState,
): PluginDockSlotState {
  try {
    return item.contribution.resolveState ? item.contribution.resolveState(player, current) : current
  } catch {
    return current
  }
}

export interface PlayerDockSlotsResult {
  readonly buttons: ReactNode
  readonly panels: ReactNode
  /** Synchronous read for keyboard shortcuts, Escape handling, and competing popovers. */
  readonly isAnyBusy: () => boolean
  readonly isAnyOpen: () => boolean
  /** Closes every open panel whose `canClose && !busy` is true. Returns false if any busy panel stayed open. */
  readonly closeOpenPanels: () => boolean
}

export function usePlayerDockSlots(options: {
  player: PluginPlayerContext
  onBeforeOpenPanel?: () => void
  openSettings: (section?: string, target?: { account?: string; subTab?: string }) => void
  notify: (kind: 'info' | 'error', text: string) => void
}): PlayerDockSlotsResult {
  const { player, onBeforeOpenPanel, openSettings, notify } = options
  const playerRef = useRef(player)
  playerRef.current = player
  const { playerDockActions } = usePluginHost()
  const [entries, setEntries] = useState<Record<string, DockEntryRuntime>>({})
  const entriesRef = useRef(entries)
  entriesRef.current = entries

  const effectiveEntries = useMemo(() => {
    const next: Record<string, DockEntryRuntime> = {}
    for (const item of playerDockActions) {
      const existing = entries[item.key]
      const baseState = existing?.state ?? safeInitialState(item, player)
      const resolved = safeResolveState(item, player, baseState)
      const keepOpen = Boolean(existing?.open && (resolved.visible || resolved.retain || resolved.busy))
      next[item.key] = { open: keepOpen, state: resolved }
    }
    return next
  }, [playerDockActions, entries, player])

  const effectiveRef = useRef(effectiveEntries)
  effectiveRef.current = effectiveEntries

  // Prune stale keys & sync auto-close when room/context changes and no retain/busy holds it.
  useEffect(() => {
    const activeKeys = new Set(playerDockActions.map(item => item.key))
    setEntries((prev) => {
      let changed = false
      const next: Record<string, DockEntryRuntime> = {}
      for (const [key, value] of Object.entries(prev)) {
        if (!activeKeys.has(key)) {
          changed = true
          continue
        }
        const resolved = effectiveRef.current[key]
        if (resolved && value.open && !resolved.open) {
          changed = true
          next[key] = { open: false, state: value.state }
        } else {
          next[key] = value
        }
      }
      return changed ? next : prev
    })
  }, [playerDockActions, player])

  const setSlotOpen = useCallback((item: RegisteredPlayerDockAction, nextOpen: boolean) => {
    const current = effectiveRef.current[item.key]
    if (!nextOpen && current && (current.state.busy || !current.state.canClose)) {
      return
    }
    if (nextOpen) onBeforeOpenPanel?.()
    setEntries((prev) => {
      const next: Record<string, DockEntryRuntime> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (nextOpen && k !== item.key && v.open && !v.state.busy && v.state.canClose) {
          next[k] = { ...v, open: false }
        } else {
          next[k] = v
        }
      }
      const existing = next[item.key] ?? {
        open: false,
        state: safeInitialState(item, playerRef.current),
      }
      next[item.key] = { ...existing, open: nextOpen }
      return next
    })
  }, [onBeforeOpenPanel])

  const updateSlotState = useCallback((item: RegisteredPlayerDockAction, patch: Partial<PluginDockSlotState>) => {
    setEntries((prev) => {
      const existing = prev[item.key] ?? {
        open: false,
        state: safeInitialState(item, playerRef.current),
      }
      const nextState: PluginDockSlotState = {
        visible: patch.visible ?? existing.state.visible,
        retain: patch.retain ?? existing.state.retain,
        busy: patch.busy ?? existing.state.busy,
        canClose: patch.canClose ?? existing.state.canClose,
      }
      if (
        nextState.visible === existing.state.visible
        && nextState.retain === existing.state.retain
        && nextState.busy === existing.state.busy
        && nextState.canClose === existing.state.canClose
      ) {
        return prev
      }
      return {
        ...prev,
        [item.key]: { ...existing, state: nextState },
      }
    })
  }, [])

  const isAnyBusy = useCallback((): boolean => {
    return Object.values(effectiveRef.current).some(item => item.open && item.state.busy)
  }, [])

  const isAnyOpen = useCallback((): boolean => {
    return Object.values(effectiveRef.current).some(item => item.open)
  }, [])

  const closeOpenPanels = useCallback((): boolean => {
    const current = effectiveRef.current
    if (Object.values(current).some(item => item.open && (item.state.busy || !item.state.canClose))) {
      return false
    }
    setEntries((prev) => {
      let changed = false
      const next: Record<string, DockEntryRuntime> = {}
      for (const [key, value] of Object.entries(prev)) {
        if (value.open) {
          changed = true
          next[key] = { ...value, open: false }
        } else {
          next[key] = value
        }
      }
      return changed ? next : prev
    })
    return true
  }, [])

  const buttons = (
    <>
      {playerDockActions.map((item) => {
        const runtime = effectiveEntries[item.key]
        if (!runtime || (!runtime.state.visible && !runtime.open)) return null
        return (
          <PluginErrorBoundary
            key={item.key}
            pluginId={item.pluginId}
            generation={item.generation}
            label={item.contribution.label}
          >
            {item.contribution.renderButton({
              player,
              open: runtime.open,
              setOpen: next => setSlotOpen(item, next),
              openSettings,
              updateSlotState: patch => updateSlotState(item, patch),
              notify,
            }) as ReactNode}
          </PluginErrorBoundary>
        )
      })}
    </>
  )

  const panels = (
    <>
      {playerDockActions.map((item) => {
        const runtime = effectiveEntries[item.key]
        if (!runtime || !runtime.open) return null
        return (
          <PluginErrorBoundary
            key={`panel:${item.key}`}
            pluginId={item.pluginId}
            generation={item.generation}
            label={item.contribution.label}
          >
            {item.contribution.renderPanel({
              player,
              open: runtime.open,
              setOpen: next => setSlotOpen(item, next),
              openSettings,
              updateSlotState: patch => updateSlotState(item, patch),
              notify,
            }) as ReactNode}
          </PluginErrorBoundary>
        )
      })}
    </>
  )

  return { buttons, panels, isAnyBusy, isAnyOpen, closeOpenPanels }
}
