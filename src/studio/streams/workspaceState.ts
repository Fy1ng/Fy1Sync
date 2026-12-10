/**
 * Split-screen workspace state machine: maps stable entity slots (`primary`, optional `secondary`,
 * extra live `streamId`s, and interactive `empty` placeholders) onto the BSP `SplitNode` tree.
 *
 * Key invariants:
 * - Exactly ONE leaf in `tree` holds `{ kind: 'primary' }`, following it wherever it is swapped.
 * - At most ONE leaf holds `{ kind: 'secondary' }` (off by default; opted-in explicitly).
 * - Each live extra stream id appears in at most ONE leaf (never duplicated).
 * - `focusedSlotId` is ephemeral UI state and never persisted.
 */

import { readLayoutPreference, type StreamLayoutPreference } from './layout'
import {
  createPresetTree,
  isSplitPresetId,
  listLeaves,
  MAX_SPLIT_SLOTS,
  normalizeTree,
  removeLeaf,
  resetDivider,
  resizeDivider,
  resizeIntersection,
  splitLeaf,
  type SplitDirectionAction,
  type SplitIntersection,
  type SplitNode,
  type SplitPresetId,
} from './splitTree'
import type { Bounds } from './layout'

export type SplitViewMode = 'wall' | 'floating'

export type SlotContent =
  | { readonly kind: 'primary' }
  | { readonly kind: 'secondary' }
  | { readonly kind: 'extra'; readonly streamId: string }
  | { readonly kind: 'empty' }

export interface SplitWorkspaceState {
  readonly viewMode: SplitViewMode
  readonly presetId: SplitPresetId | null
  readonly tree: SplitNode
  readonly slots: Readonly<Record<string, SlotContent>>
  readonly borderless: boolean
  readonly secondaryInSplit: boolean
  /** True when the current 2-pane split was auto-promoted from 1x1 rather than explicitly chosen. */
  readonly autoPromotedFromSingle: boolean
  /** Preferred 2-pane preset when auto-promoting from 1x1 on first extra stream open. */
  readonly defaultTwoPanePreset: '1x2' | '2x1'
}

export const WORKSPACE_STORAGE_KEY = 'studio.splitWorkspace.v2'
const EXTRA_ID_PATTERN = /^stream-[a-f0-9]{32}$/

interface PersistedWorkspaceV2 {
  version: 2
  viewMode: SplitViewMode
  presetId: SplitPresetId | null
  tree: SplitNode
  primarySlotId: string
  borderless: boolean
  defaultTwoPanePreset: '1x2' | '2x1'
}

function defaultStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

export function createInitialWorkspace(defaultTwoPanePreset: '1x2' | '2x1' = '1x2'): SplitWorkspaceState {
  const tree = createPresetTree('1x1')
  return {
    viewMode: 'wall',
    presetId: '1x1',
    tree,
    slots: { 'slot-0': { kind: 'primary' } },
    borderless: false,
    secondaryInSplit: false,
    autoPromotedFromSingle: false,
    defaultTwoPanePreset,
  }
}

export function primarySlotIdOf(state: SplitWorkspaceState): string {
  for (const leaf of listLeaves(state.tree)) {
    if (state.slots[leaf.id]?.kind === 'primary') return leaf.id
  }
  return listLeaves(state.tree)[0]!.id
}

export function secondarySlotIdOf(state: SplitWorkspaceState): string | null {
  for (const leaf of listLeaves(state.tree)) {
    if (state.slots[leaf.id]?.kind === 'secondary') return leaf.id
  }
  return null
}

export function slotIdForExtra(state: SplitWorkspaceState, streamId: string): string | null {
  for (const leaf of listLeaves(state.tree)) {
    const content = state.slots[leaf.id]
    if (content?.kind === 'extra' && content.streamId === streamId) return leaf.id
  }
  return null
}

export function isWallSplitActive(state: SplitWorkspaceState): boolean {
  return state.viewMode === 'wall' && listLeaves(state.tree).length > 1
}

/**
 * Reconcile workspace slots against the authoritative live extra stream ids and secondary availability.
 *
 * - Removes dead stream ids from slots (leaving them `'empty'`).
 * - Places newly opened stream ids into `preferredSlotByStreamId` (if empty), first empty slot,
 *   auto-promoted 2-pane preset (when on `1x1`), or dynamically split leaf (up to `MAX_SPLIT_SLOTS`).
 * - If `secondaryInSplit` is true while `secondaryAvailable` is false, vacates the secondary slot
 *   and clears `secondaryInSplit`.
 */
export function reconcileWorkspace(
  state: SplitWorkspaceState,
  liveStreamIds: readonly string[],
  secondaryAvailable: boolean,
  preferredSlotByStreamId?: ReadonlyMap<string, string>,
  options?: { deferAutoPlacement?: boolean },
): SplitWorkspaceState {
  let tree = state.tree
  let presetId = state.presetId
  let secondaryInSplit = state.secondaryInSplit && secondaryAvailable && state.viewMode === 'wall'
  let autoPromotedFromSingle = state.autoPromotedFromSingle
  const liveSet = new Set(liveStreamIds.filter((id) => EXTRA_ID_PATTERN.test(id)))

  const leaves = listLeaves(tree)
  const slots: Record<string, SlotContent> = {}
  const assignedExtras = new Set<string>()
  let hasPrimary = false
  let hasSecondary = false

  for (const leaf of leaves) {
    const current = state.slots[leaf.id]
    if (current?.kind === 'primary' && !hasPrimary) {
      slots[leaf.id] = { kind: 'primary' }
      hasPrimary = true
    } else if (current?.kind === 'secondary' && secondaryInSplit && !hasSecondary) {
      slots[leaf.id] = { kind: 'secondary' }
      hasSecondary = true
    } else if (current?.kind === 'extra' && liveSet.has(current.streamId) && !assignedExtras.has(current.streamId)) {
      slots[leaf.id] = current
      assignedExtras.add(current.streamId)
    } else {
      slots[leaf.id] = { kind: 'empty' }
    }
  }

  if (!hasPrimary) {
    const firstLeaf = leaves[0]!.id
    const displaced = slots[firstLeaf]
    slots[firstLeaf] = { kind: 'primary' }
    hasPrimary = true
    if (displaced?.kind === 'extra') assignedExtras.delete(displaced.streamId)
    if (displaced?.kind === 'secondary') hasSecondary = false
  }

  const placeInSlot = (content: SlotContent, preferredSlotId?: string): boolean => {
    if (preferredSlotId && slots[preferredSlotId]?.kind === 'empty') {
      slots[preferredSlotId] = content
      return true
    }
    for (const leaf of listLeaves(tree)) {
      if (slots[leaf.id]?.kind === 'empty') {
        slots[leaf.id] = content
        return true
      }
    }
    const currentLeaves = listLeaves(tree)
    if (currentLeaves.length === 1) {
      const promoted = createPresetTree(state.defaultTwoPanePreset)
      const promotedLeaves = listLeaves(promoted)
      const oldPrimary = currentLeaves[0]!.id
      const oldContent = slots[oldPrimary]!
      delete slots[oldPrimary]
      tree = promoted
      presetId = state.defaultTwoPanePreset
      autoPromotedFromSingle = true
      slots[promotedLeaves[0]!.id] = oldContent
      slots[promotedLeaves[1]!.id] = content
      return true
    }
    if (currentLeaves.length < MAX_SPLIT_SLOTS) {
      const target = currentLeaves[currentLeaves.length - 1]!.id
      const direction: SplitDirectionAction = state.defaultTwoPanePreset === '2x1' ? 'right' : 'down'
      const split = splitLeaf(tree, target, direction)
      if (split) {
        tree = split.tree
        presetId = null
        slots[split.newLeafId] = content
        return true
      }
    }
    return false
  }

  if (secondaryInSplit && !hasSecondary) {
    const placed = placeInSlot({ kind: 'secondary' })
    if (!placed) secondaryInSplit = false
  }

  if (state.viewMode === 'wall') {
    // First apply any explicit preferred-slot placements, moving streams out of any temporary slot.
    if (preferredSlotByStreamId && preferredSlotByStreamId.size > 0) {
      for (const [streamId, preferredSlotId] of preferredSlotByStreamId.entries()) {
        if (!liveSet.has(streamId)) continue
        const target = slots[preferredSlotId]
        if (!target || target.kind === 'primary') continue
        if (target.kind === 'extra' && target.streamId === streamId) continue
        if (target.kind !== 'empty') continue
        // Remove any existing slot holding this streamId before placing into its explicit target.
        for (const leaf of listLeaves(tree)) {
          const c = slots[leaf.id]
          if (c?.kind === 'extra' && c.streamId === streamId) {
            slots[leaf.id] = { kind: 'empty' }
            assignedExtras.delete(streamId)
          }
        }
        slots[preferredSlotId] = { kind: 'extra', streamId }
        assignedExtras.add(streamId)
      }
    }
    if (!options?.deferAutoPlacement) {
      for (const streamId of liveStreamIds) {
        if (!liveSet.has(streamId) || assignedExtras.has(streamId)) continue
        const preferred = preferredSlotByStreamId?.get(streamId)
        if (placeInSlot({ kind: 'extra', streamId }, preferred)) {
          assignedExtras.add(streamId)
        }
      }
    }
  }

  // If we were auto-promoted from 1x1 and every non-primary slot is now empty, collapse cleanly back to 1x1.
  if (autoPromotedFromSingle && !secondaryInSplit && assignedExtras.size === 0 && listLeaves(tree).length > 1) {
    tree = createPresetTree('1x1')
    presetId = '1x1'
    autoPromotedFromSingle = false
    for (const key of Object.keys(slots)) delete slots[key]
    slots['slot-0'] = { kind: 'primary' }
  }

  // Return the same reference when nothing changed to avoid redundant renders.
  const sameMeta = tree === state.tree
    && presetId === state.presetId
    && secondaryInSplit === state.secondaryInSplit
    && autoPromotedFromSingle === state.autoPromotedFromSingle
  if (sameMeta) {
    const oldKeys = Object.keys(state.slots)
    const newKeys = Object.keys(slots)
    if (oldKeys.length === newKeys.length && newKeys.every((k) => {
      const a = state.slots[k]
      const b = slots[k]
      if (!a || !b || a.kind !== b.kind) return false
      return a.kind !== 'extra' || (b.kind === 'extra' && a.streamId === b.streamId)
    })) {
      return state
    }
  }

  return {
    ...state,
    presetId,
    tree,
    slots,
    secondaryInSplit,
    autoPromotedFromSingle,
  }
}

export interface PresetApplyPlan {
  readonly nextState: SplitWorkspaceState
  readonly overflowStreamIds: readonly string[]
  readonly secondaryDockedOut: boolean
}

/**
 * Apply a built-in preset while preserving active streams in visual slot order.
 * - Primary is always kept in slot 0.
 * - If secondary is in split and capacity >= 2, secondary keeps slot 1 (else docks back cleanly).
 * - Active extra streams fill remaining slots in visual order; any excess are returned in
 *   `overflowStreamIds` so the caller can confirm or close them cleanly.
 */
export function planPresetApply(
  state: SplitWorkspaceState,
  presetId: SplitPresetId,
  liveStreamIds: readonly string[],
  secondaryAvailable: boolean,
): PresetApplyPlan {
  const tree = createPresetTree(presetId)
  const leaves = listLeaves(tree)
  const slots: Record<string, SlotContent> = {}
  for (const leaf of leaves) slots[leaf.id] = { kind: 'empty' }

  // Preserve visual order of currently placed extra streams, then append any unplaced live streams.
  const liveSet = new Set(liveStreamIds.filter((id) => EXTRA_ID_PATTERN.test(id)))
  const orderedExtras: string[] = []
  const seen = new Set<string>()
  for (const leaf of listLeaves(state.tree)) {
    const content = state.slots[leaf.id]
    if (content?.kind === 'extra' && liveSet.has(content.streamId) && !seen.has(content.streamId)) {
      orderedExtras.push(content.streamId)
      seen.add(content.streamId)
    }
  }
  for (const id of liveStreamIds) {
    if (liveSet.has(id) && !seen.has(id)) {
      orderedExtras.push(id)
      seen.add(id)
    }
  }

  slots[leaves[0]!.id] = { kind: 'primary' }
  let cursor = 1

  let secondaryInSplit = state.secondaryInSplit && secondaryAvailable
  let secondaryDockedOut = false
  if (secondaryInSplit) {
    if (cursor < leaves.length) {
      slots[leaves[cursor]!.id] = { kind: 'secondary' }
      cursor += 1
    } else {
      secondaryInSplit = false
      secondaryDockedOut = true
    }
  }

  const overflowStreamIds: string[] = []
  for (const streamId of orderedExtras) {
    if (cursor < leaves.length) {
      slots[leaves[cursor]!.id] = { kind: 'extra', streamId }
      cursor += 1
    } else {
      overflowStreamIds.push(streamId)
    }
  }

  const defaultTwoPanePreset: '1x2' | '2x1' = presetId === '2x1'
    ? '2x1'
    : presetId === '1x2'
      ? '1x2'
      : state.defaultTwoPanePreset

  return {
    nextState: {
      ...state,
      viewMode: 'wall',
      presetId,
      tree,
      slots,
      secondaryInSplit,
      autoPromotedFromSingle: false,
      defaultTwoPanePreset,
    },
    overflowStreamIds,
    secondaryDockedOut,
  }
}

export function swapWorkspaceSlots(state: SplitWorkspaceState, slotA: string, slotB: string): SplitWorkspaceState {
  if (slotA === slotB) return state
  const contentA = state.slots[slotA]
  const contentB = state.slots[slotB]
  if (!contentA || !contentB) return state
  return {
    ...state,
    slots: {
      ...state.slots,
      [slotA]: contentB,
      [slotB]: contentA,
    },
  }
}

/**
 * Atomically assign an extra stream to `slotId`, clearing any prior slot that held `streamId`
 * so a single stream can never occupy two slots simultaneously (even if an early `opening`
 * snapshot push previously placed it into an earlier empty slot).
 */
export function assignExtraStreamToSlot(
  state: SplitWorkspaceState,
  slotId: string,
  streamId: string,
): SplitWorkspaceState {
  const target = state.slots[slotId]
  if (!target || target.kind === 'primary') return state
  if (target.kind === 'extra' && target.streamId === streamId) {
    // Still verify no duplicate copy exists in another slot.
    const hasDuplicate = Object.entries(state.slots).some(
      ([id, content]) => id !== slotId && content.kind === 'extra' && content.streamId === streamId,
    )
    if (!hasDuplicate) return state
  }
  const nextSlots: Record<string, SlotContent> = {}
  for (const [id, content] of Object.entries(state.slots)) {
    if (id === slotId) {
      nextSlots[id] = { kind: 'extra', streamId }
    } else if (content.kind === 'extra' && content.streamId === streamId) {
      nextSlots[id] = { kind: 'empty' }
    } else {
      nextSlots[id] = content
    }
  }
  return {
    ...state,
    slots: nextSlots,
  }
}

export function splitWorkspaceSlot(
  state: SplitWorkspaceState,
  leafId: string,
  direction: SplitDirectionAction,
): { state: SplitWorkspaceState; newLeafId: string } | null {
  const result = splitLeaf(state.tree, leafId, direction)
  if (!result) return null
  return {
    newLeafId: result.newLeafId,
    state: {
      ...state,
      viewMode: 'wall',
      presetId: null,
      tree: result.tree,
      autoPromotedFromSingle: false,
      slots: {
        ...state.slots,
        [result.newLeafId]: { kind: 'empty' },
      },
    },
  }
}

export function removeWorkspaceSlot(
  state: SplitWorkspaceState,
  leafId: string,
): { state: SplitWorkspaceState; removed: SlotContent } | null {
  const content = state.slots[leafId]
  if (!content || content.kind === 'primary') return null
  const nextTree = removeLeaf(state.tree, leafId)
  if (!nextTree) return null
  const nextSlots: Record<string, SlotContent> = {}
  for (const leaf of listLeaves(nextTree)) {
    nextSlots[leaf.id] = state.slots[leaf.id] ?? { kind: 'empty' }
  }
  const singleLeaf = listLeaves(nextTree).length === 1
  return {
    removed: content,
    state: {
      ...state,
      presetId: singleLeaf ? '1x1' : null,
      tree: nextTree,
      slots: nextSlots,
      secondaryInSplit: content.kind === 'secondary' ? false : state.secondaryInSplit,
      autoPromotedFromSingle: singleLeaf ? false : state.autoPromotedFromSingle,
    },
  }
}

export function clearWorkspaceSlot(state: SplitWorkspaceState, leafId: string): SplitWorkspaceState {
  const content = state.slots[leafId]
  if (!content || content.kind === 'primary' || content.kind === 'empty') return state
  return {
    ...state,
    slots: {
      ...state.slots,
      [leafId]: { kind: 'empty' },
    },
    secondaryInSplit: content.kind === 'secondary' ? false : state.secondaryInSplit,
  }
}

export function joinSecondaryToWorkspace(
  state: SplitWorkspaceState,
  preferredSlotId?: string,
): SplitWorkspaceState {
  if (state.secondaryInSplit && state.viewMode === 'wall' && secondarySlotIdOf(state) !== null) {
    return state
  }
  let next: SplitWorkspaceState = { ...state, viewMode: 'wall' }
  // Remove any stale secondary marker first.
  const cleanedSlots: Record<string, SlotContent> = { ...next.slots }
  for (const key of Object.keys(cleanedSlots)) {
    if (cleanedSlots[key]?.kind === 'secondary') cleanedSlots[key] = { kind: 'empty' }
  }
  next = { ...next, slots: cleanedSlots }

  if (preferredSlotId && next.slots[preferredSlotId]?.kind === 'empty') {
    return {
      ...next,
      secondaryInSplit: true,
      slots: { ...next.slots, [preferredSlotId]: { kind: 'secondary' } },
    }
  }
  for (const leaf of listLeaves(next.tree)) {
    if (next.slots[leaf.id]?.kind === 'empty') {
      return {
        ...next,
        secondaryInSplit: true,
        slots: { ...next.slots, [leaf.id]: { kind: 'secondary' } },
      }
    }
  }
  const leaves = listLeaves(next.tree)
  if (leaves.length === 1) {
    const promoted = createPresetTree(next.defaultTwoPanePreset)
    const promotedLeaves = listLeaves(promoted)
    return {
      ...next,
      presetId: next.defaultTwoPanePreset,
      tree: promoted,
      secondaryInSplit: true,
      autoPromotedFromSingle: true,
      slots: {
        [promotedLeaves[0]!.id]: { kind: 'primary' },
        [promotedLeaves[1]!.id]: { kind: 'secondary' },
      },
    }
  }
  const primaryId = primarySlotIdOf(next)
  const split = splitWorkspaceSlot(next, primaryId, next.defaultTwoPanePreset === '2x1' ? 'down' : 'right')
  if (!split) return state
  return {
    ...split.state,
    secondaryInSplit: true,
    slots: { ...split.state.slots, [split.newLeafId]: { kind: 'secondary' } },
  }
}

export function leaveSecondaryFromWorkspace(
  state: SplitWorkspaceState,
  collapseSlot = true,
): SplitWorkspaceState {
  const secId = secondarySlotIdOf(state)
  if (!state.secondaryInSplit && !secId) return state
  if (secId && collapseSlot) {
    const removed = removeWorkspaceSlot(state, secId)
    if (removed) return removed.state
  }
  if (secId) {
    return clearWorkspaceSlot(state, secId)
  }
  return { ...state, secondaryInSplit: false }
}

export function resizeWorkspaceDivider(
  state: SplitWorkspaceState,
  baseTree: SplitNode,
  branchId: string,
  index: number,
  deltaPx: number,
  bounds: Bounds,
  gap: number,
): SplitWorkspaceState {
  const nextTree = resizeDivider(baseTree, branchId, index, deltaPx, bounds, gap)
  return nextTree === state.tree ? state : { ...state, tree: nextTree }
}

export function resizeWorkspaceIntersection(
  state: SplitWorkspaceState,
  baseTree: SplitNode,
  intersection: Pick<SplitIntersection, 'verticalDividers' | 'horizontalDividers'>,
  dx: number,
  dy: number,
  bounds: Bounds,
  gap: number,
): SplitWorkspaceState {
  const nextTree = resizeIntersection(baseTree, intersection, dx, dy, bounds, gap)
  return nextTree === state.tree ? state : { ...state, tree: nextTree }
}

export function resetWorkspaceDivider(
  state: SplitWorkspaceState,
  branchId: string,
  index: number,
): SplitWorkspaceState {
  const nextTree = resetDivider(state.tree, branchId, index, state.presetId)
  return nextTree === state.tree ? state : { ...state, tree: nextTree }
}

/** Migrate legacy v1 layout preference into a fresh v2 workspace state. */
export function migrateLegacyPreference(legacy: StreamLayoutPreference): SplitWorkspaceState {
  const twoPane: '1x2' | '2x1' = legacy.direction === 'stacked' ? '2x1' : '1x2'
  const base = createInitialWorkspace(twoPane)
  if (legacy.mode === 'floating') {
    return { ...base, viewMode: 'floating' }
  }
  if (legacy.mode === 'custom' && Number.isFinite(legacy.ratio) && legacy.ratio > 0.05 && legacy.ratio < 0.95) {
    const ratio = Math.min(0.9, Math.max(0.1, legacy.ratio))
    const tree = createPresetTree(twoPane)
    const customTree: SplitNode = tree.kind === 'branch'
      ? { ...tree, weights: [ratio, 1 - ratio] }
      : tree
    return {
      ...base,
      presetId: twoPane,
      tree: customTree,
      slots: { 'slot-0': { kind: 'primary' }, 'slot-1': { kind: 'empty' } },
      autoPromotedFromSingle: true,
    }
  }
  return base
}

export function readWorkspaceState(storage: Storage | null = defaultStorage()): SplitWorkspaceState {
  try {
    const raw = storage?.getItem(WORKSPACE_STORAGE_KEY)
    if (!raw) {
      return migrateLegacyPreference(readLayoutPreference(storage))
    }
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceV2> | null
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 2) {
      return migrateLegacyPreference(readLayoutPreference(storage))
    }
    const viewMode: SplitViewMode = parsed.viewMode === 'floating' ? 'floating' : 'wall'
    const defaultTwoPanePreset: '1x2' | '2x1' = parsed.defaultTwoPanePreset === '2x1' ? '2x1' : '1x2'
    const tree = normalizeTree(parsed.tree) ?? createPresetTree('1x1')
    const leaves = listLeaves(tree)
    const presetId: SplitPresetId | null = isSplitPresetId(parsed.presetId) && leaves.length === listLeaves(createPresetTree(parsed.presetId)).length
      ? parsed.presetId
      : (leaves.length === 1 ? '1x1' : null)
    const primarySlotId = typeof parsed.primarySlotId === 'string' && leaves.some((l) => l.id === parsed.primarySlotId)
      ? parsed.primarySlotId
      : leaves[0]!.id
    const slots: Record<string, SlotContent> = {}
    for (const leaf of leaves) {
      slots[leaf.id] = leaf.id === primarySlotId ? { kind: 'primary' } : { kind: 'empty' }
    }
    return {
      viewMode,
      presetId,
      tree,
      slots,
      borderless: parsed.borderless === true,
      secondaryInSplit: false,
      autoPromotedFromSingle: false,
      defaultTwoPanePreset,
    }
  } catch {
    return migrateLegacyPreference(readLayoutPreference(storage))
  }
}

export function writeWorkspaceState(state: SplitWorkspaceState, storage: Storage | null = defaultStorage()): void {
  const payload: PersistedWorkspaceV2 = {
    version: 2,
    viewMode: state.viewMode,
    presetId: state.presetId,
    tree: state.tree,
    primarySlotId: primarySlotIdOf(state),
    borderless: state.borderless,
    defaultTwoPanePreset: state.defaultTwoPanePreset,
  }
  try {
    storage?.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload))
  } catch { /* Quota or privacy mode. */ }
}
