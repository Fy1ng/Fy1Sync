import { describe, expect, it } from 'vitest'
import { writeLayoutPreference } from './layout'
import { listLeaves } from './splitTree'
import {
  WORKSPACE_STORAGE_KEY,
  assignExtraStreamToSlot,
  createInitialWorkspace,
  isWallSplitActive,
  joinSecondaryToWorkspace,
  leaveSecondaryFromWorkspace,
  planPresetApply,
  primarySlotIdOf,
  readWorkspaceState,
  reconcileWorkspace,
  removeWorkspaceSlot,
  secondarySlotIdOf,
  slotIdForExtra,
  splitWorkspaceSlot,
  swapWorkspaceSlots,
  writeWorkspaceState,
} from './workspaceState'

const S1 = `stream-${'1'.repeat(32)}`
const S2 = `stream-${'2'.repeat(32)}`
const S3 = `stream-${'3'.repeat(32)}`

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => { map.delete(k) },
    setItem: (k, v) => { map.set(k, v) },
  }
}

describe('workspaceState slot state machine', () => {
  it('starts in 1x1 with secondary off by default, auto-promotes on first extra stream, and collapses back when empty', () => {
    const initial = createInitialWorkspace('1x2')
    expect(isWallSplitActive(initial)).toBe(false)
    expect(initial.secondaryInSplit).toBe(false)
    expect(primarySlotIdOf(initial)).toBe('slot-0')

    const promoted = reconcileWorkspace(initial, [S1], false)
    expect(isWallSplitActive(promoted)).toBe(true)
    expect(promoted.presetId).toBe('1x2')
    expect(promoted.autoPromotedFromSingle).toBe(true)
    expect(slotIdForExtra(promoted, S1)).toBe('slot-1')

    const collapsed = reconcileWorkspace(promoted, [], false)
    expect(isWallSplitActive(collapsed)).toBe(false)
    expect(collapsed.presetId).toBe('1x1')
    expect(collapsed.autoPromotedFromSingle).toBe(false)
  })

  it('preserves explicit multi-slot presets as interactive empty placeholders even when 0 extra streams are open', () => {
    const initial = createInitialWorkspace('1x2')
    const plan = planPresetApply(initial, '2x2', [], false)
    expect(plan.overflowStreamIds).toEqual([])
    expect(isWallSplitActive(plan.nextState)).toBe(true)
    expect(listLeaves(plan.nextState.tree)).toHaveLength(4)

    const reconciled = reconcileWorkspace(plan.nextState, [], false)
    expect(listLeaves(reconciled.tree)).toHaveLength(4)
    expect(reconciled.slots['slot-0']).toEqual({ kind: 'primary' })
    expect(reconciled.slots['slot-1']).toEqual({ kind: 'empty' })

    // Preferred target slot receives a newly opened stream directly.
    const withTargeted = reconcileWorkspace(reconciled, [S1], false, new Map([[S1, 'slot-3']]))
    expect(slotIdForExtra(withTargeted, S1)).toBe('slot-3')
  })

  it('prevents early opening snapshot pushes from stealing an earlier empty slot during combo restore', () => {
    const threeSlots = planPresetApply(createInitialWorkspace(), '1x3', [], false).nextState

    // Case A: deferAutoPlacement holds off placing unmapped opening stream until assignExtraStreamToSlot runs.
    const duringRestore = reconcileWorkspace(threeSlots, [S1], false, new Map(), { deferAutoPlacement: true })
    expect(duringRestore.slots['slot-1']).toEqual({ kind: 'empty' })
    expect(duringRestore.slots['slot-2']).toEqual({ kind: 'empty' })

    const assigned = assignExtraStreamToSlot(duringRestore, 'slot-2', S1)
    const afterRestore = reconcileWorkspace(assigned, [S1], false, new Map([[S1, 'slot-2']]))
    expect(afterRestore.slots['slot-1']).toEqual({ kind: 'empty' })
    expect(afterRestore.slots['slot-2']).toEqual({ kind: 'extra', streamId: S1 })

    // Case B: even if S1 was previously placed in slot-1, assignExtraStreamToSlot atomically deduplicates & moves it.
    const mistakenlyInSlot1 = reconcileWorkspace(threeSlots, [S1], false)
    expect(mistakenlyInSlot1.slots['slot-1']).toEqual({ kind: 'extra', streamId: S1 })
    const moved = assignExtraStreamToSlot(mistakenlyInSlot1, 'slot-2', S1)
    expect(moved.slots['slot-1']).toEqual({ kind: 'empty' })
    expect(moved.slots['slot-2']).toEqual({ kind: 'extra', streamId: S1 })
    const reconciled = reconcileWorkspace(moved, [S1], false, new Map([[S1, 'slot-2']]))
    expect(reconciled.slots['slot-1']).toEqual({ kind: 'empty' })
    expect(reconciled.slots['slot-2']).toEqual({ kind: 'extra', streamId: S1 })
  })

  it('detects overflow streams and docks secondary out when shrinking presets', () => {
    let state = planPresetApply(createInitialWorkspace(), '2x2', [S1, S2], true).nextState
    state = joinSecondaryToWorkspace(state, 'slot-3')
    expect(secondarySlotIdOf(state)).toBe('slot-3')

    // Shrinking 2x2 (primary + S1 + S2 + secondary) -> 1x2 keeps primary + secondary, overflows S1 & S2.
    const toTwo = planPresetApply(state, '1x2', [S1, S2], true)
    expect(toTwo.secondaryDockedOut).toBe(false)
    expect(toTwo.overflowStreamIds).toEqual([S1, S2])

    // Shrinking to 1x1 docks secondary out AND overflows extras.
    const toOne = planPresetApply(state, '1x1', [S1, S2], true)
    expect(toOne.secondaryDockedOut).toBe(true)
    expect(toOne.nextState.secondaryInSplit).toBe(false)
    expect(toOne.overflowStreamIds).toEqual([S1, S2])
  })

  it('swaps any two slots while protecting primary from removal and handling dynamic split/merge', () => {
    let state = planPresetApply(createInitialWorkspace(), '1x2', [S1], false).nextState
    state = swapWorkspaceSlots(state, 'slot-0', 'slot-1')
    expect(primarySlotIdOf(state)).toBe('slot-1')
    expect(slotIdForExtra(state, S1)).toBe('slot-0')

    // Primary slot can never be removed.
    expect(removeWorkspaceSlot(state, 'slot-1')).toBeNull()

    // Dynamic split creates a new empty leaf; removing it merges space back.
    const split = splitWorkspaceSlot(state, 'slot-0', 'down')
    expect(split).not.toBeNull()
    expect(split!.state.slots[split!.newLeafId]).toEqual({ kind: 'empty' })
    const removed = removeWorkspaceSlot(split!.state, split!.newLeafId)
    expect(removed).not.toBeNull()
    expect(removed!.removed).toEqual({ kind: 'empty' })
    expect(listLeaves(removed!.state.tree)).toHaveLength(2)
    expect(primarySlotIdOf(removed!.state)).toBe('slot-1')
  })

  it('handles secondary opt-in, leave, and auto-vacate when secondary becomes unavailable', () => {
    const joined = joinSecondaryToWorkspace(createInitialWorkspace('1x2'))
    expect(joined.secondaryInSplit).toBe(true)
    expect(joined.autoPromotedFromSingle).toBe(true)
    expect(secondarySlotIdOf(joined)).toBe('slot-1')

    const left = leaveSecondaryFromWorkspace(joined, true)
    expect(left.secondaryInSplit).toBe(false)
    expect(isWallSplitActive(left)).toBe(false)

    // When secondary becomes unavailable mid-split, reconcile vacates it cleanly.
    const explicit = joinSecondaryToWorkspace(planPresetApply(createInitialWorkspace(), '2x2', [S1], true).nextState, 'slot-2')
    const vacated = reconcileWorkspace(explicit, [S1], false)
    expect(vacated.secondaryInSplit).toBe(false)
    expect(secondarySlotIdOf(vacated)).toBeNull()
    expect(vacated.slots['slot-2']).toEqual({ kind: 'empty' })
    expect(slotIdForExtra(vacated, S1)).toBe('slot-1')
  })

  it('round-trips v2 workspace persistence without persisting secondaryInSplit, and migrates legacy v1 preferences', () => {
    const storage = memoryStorage()
    const base = planPresetApply(createInitialWorkspace(), 'main2', [S1, S2], true).nextState
    const swapped = swapWorkspaceSlots(joinSecondaryToWorkspace(base), 'slot-0', 'slot-1')
    const state = { ...swapped, borderless: true }
    writeWorkspaceState(state, storage)

    const raw = JSON.parse(storage.getItem(WORKSPACE_STORAGE_KEY)!)
    expect(raw.version).toBe(2)
    expect(raw.secondaryInSplit).toBeUndefined()

    const loaded = readWorkspaceState(storage)
    expect(loaded.borderless).toBe(true)
    expect(loaded.secondaryInSplit).toBe(false)
    expect(primarySlotIdOf(loaded)).toBe('slot-1')
    // Joining secondary into a full 3-slot `main2` split slot-0 -> 4 persisted leaves.
    expect(listLeaves(loaded.tree)).toHaveLength(4)

    // Legacy v1 migration (`stacked` -> `2x1`, `floating` -> `floating`, `custom` -> tree with saved ratio).
    const legacyStorage = memoryStorage()
    writeLayoutPreference({ mode: 'custom', direction: 'side-by-side', ratio: 0.65 }, legacyStorage)
    const migratedCustom = readWorkspaceState(legacyStorage)
    expect(migratedCustom.viewMode).toBe('wall')
    expect(migratedCustom.tree.kind).toBe('branch')
    if (migratedCustom.tree.kind === 'branch') {
      expect(migratedCustom.tree.weights[0]).toBeCloseTo(0.65, 2)
    }

    const legacyFloat = memoryStorage()
    writeLayoutPreference({ mode: 'floating', direction: 'stacked', ratio: 0.5 }, legacyFloat)
    const migratedFloat = readWorkspaceState(legacyFloat)
    expect(migratedFloat.viewMode).toBe('floating')
    expect(migratedFloat.defaultTwoPanePreset).toBe('2x1')

    // Extra sanity check: never duplicates extra stream ids when reconciling.
    const dup = reconcileWorkspace(
      planPresetApply(createInitialWorkspace(), '2x2', [], false).nextState,
      [S1, S1, S2, S3],
      false,
    )
    const assigned = Object.values(dup.slots).filter((s) => s.kind === 'extra').map((s) => s.streamId)
    expect(assigned).toEqual([S1, S2, S3])
  })
})
