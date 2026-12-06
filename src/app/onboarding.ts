import type { OnboardingBootstrap } from '../../electron/onboardingBootstrap'
import { CAMERA_STORAGE_KEY } from './camera'
import { LAST_SOURCES_STORAGE_KEY } from './lastSources'
import { SETTINGS_KEY } from './settings'

export type { OnboardingBootstrap }

export const ONBOARDING_STORAGE_KEY = 'stream-sync.onboarding.v1'
export const ONBOARDING_HANDOFF_KEY = 'stream-sync.onboarding-handoff.v1'
export const ONBOARDING_HANDOFF_TTL_MS = 60_000
const PREVIEW_WINDOW_STORAGE_KEY = 'studio.previewWindow.v1'

export type OnboardingStatus = 'pending-player' | 'completed' | 'skipped' | 'existing-user'

export interface OnboardingRecord {
  version: 1
  status: OnboardingStatus
  completedAt?: number
}

export interface OnboardingHandoff {
  version: 1
  id: string
  targetWindow: 'start' | 'player'
  mode: 'manual'
  step: 'first' | 'last'
  restoreStartOnExit: boolean
  issuedAt: number
}

export type OnboardingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const VALID_STATUSES: ReadonlySet<string> = new Set([
  'pending-player',
  'completed',
  'skipped',
  'existing-user',
])

function defaultStorage(): OnboardingStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function isOnboardingBootstrap(value: unknown): value is OnboardingBootstrap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.firstLaunchEligible === 'boolean'
}

/**
 * Checks whether the browser profile already contains prior Fy1Sync usage keys.
 * Must be snapshotted at mount before any effect persists settings.
 */
export function hasPriorRendererUsage(storage: Pick<Storage, 'getItem'> | null = defaultStorage()): boolean {
  if (!storage) return false
  for (const key of [SETTINGS_KEY, LAST_SOURCES_STORAGE_KEY, CAMERA_STORAGE_KEY, PREVIEW_WINDOW_STORAGE_KEY]) {
    try {
      const value = storage.getItem(key)
      if (value !== null && value.trim() !== '') return true
    } catch {
      return false
    }
  }
  return false
}

export function readOnboardingRecord(storage: Pick<Storage, 'getItem'> | null = defaultStorage()): OnboardingRecord | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(ONBOARDING_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<OnboardingRecord> | null
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null
    if (typeof parsed.status !== 'string' || !VALID_STATUSES.has(parsed.status)) return null
    return {
      version: 1,
      status: parsed.status as OnboardingStatus,
      ...(typeof parsed.completedAt === 'number' && Number.isFinite(parsed.completedAt)
        ? { completedAt: parsed.completedAt } : {}),
    }
  } catch {
    return null
  }
}

export function saveOnboardingRecord(
  record: Omit<OnboardingRecord, 'version'>,
  storage: Pick<Storage, 'setItem'> | null = defaultStorage(),
): OnboardingRecord {
  const full: OnboardingRecord = {
    version: 1,
    status: record.status,
    ...(typeof record.completedAt === 'number' ? { completedAt: record.completedAt } : {}),
  }
  try {
    storage?.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(full))
  } catch {
    // Blocked storage must not interrupt playback or UI.
  }
  return full
}

let handoffSeq = 0

function parseHandoff(raw: string | null, now: number): OnboardingHandoff | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<OnboardingHandoff> | null
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null
    if (typeof parsed.id !== 'string' || !parsed.id) return null
    if (parsed.targetWindow !== 'start' && parsed.targetWindow !== 'player') return null
    if (parsed.mode !== 'manual') return null
    if (parsed.step !== 'first' && parsed.step !== 'last') return null
    if (typeof parsed.restoreStartOnExit !== 'boolean') return null
    if (typeof parsed.issuedAt !== 'number' || !Number.isFinite(parsed.issuedAt)) return null
    if (now - parsed.issuedAt > ONBOARDING_HANDOFF_TTL_MS || parsed.issuedAt - now > 5_000) return null
    return parsed as OnboardingHandoff
  } catch {
    return null
  }
}

export function writeOnboardingHandoff(
  input: Omit<OnboardingHandoff, 'version' | 'id' | 'issuedAt'>,
  storage: OnboardingStorage | null = defaultStorage(),
  now = Date.now(),
): OnboardingHandoff {
  const handoff: OnboardingHandoff = {
    version: 1,
    id: `${now}-${++handoffSeq}`,
    ...input,
    issuedAt: now,
  }
  try {
    storage?.setItem(ONBOARDING_HANDOFF_KEY, JSON.stringify(handoff))
  } catch {
    // Blocked storage must not throw.
  }
  return handoff
}

export function claimOnboardingHandoff(
  targetWindow: 'start' | 'player',
  storage: OnboardingStorage | null = defaultStorage(),
  now = Date.now(),
): OnboardingHandoff | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(ONBOARDING_HANDOFF_KEY)
    const parsed = parseHandoff(raw, now)
    if (!parsed) {
      if (raw !== null) storage.removeItem(ONBOARDING_HANDOFF_KEY)
      return null
    }
    if (parsed.targetWindow !== targetWindow) return null
    storage.removeItem(ONBOARDING_HANDOFF_KEY)
    return parsed
  } catch {
    return null
  }
}

export function clearOnboardingHandoff(
  expectedId?: string,
  storage: OnboardingStorage | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    if (!expectedId) {
      storage.removeItem(ONBOARDING_HANDOFF_KEY)
      return
    }
    const raw = storage.getItem(ONBOARDING_HANDOFF_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as { id?: unknown } | null
    if (parsed?.id === expectedId) storage.removeItem(ONBOARDING_HANDOFF_KEY)
  } catch {
    // Ignore storage errors.
  }
}
