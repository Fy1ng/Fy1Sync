import { hasExplicitDirectHeaders, validateDirectOptions, type DirectStreamOptions } from '../src/core/directStream'
import { displayMediaInput, MAX_MEDIA_INPUT_LENGTH } from '../src/core/mediaInput'
import { isRtmpScheme } from '../src/core/rtmpUrl'
import type { RoomPlatform } from '../src/core/sourceDanmaku'
import { sanitizeDisplayRoom, sanitizeStreamerName } from '../src/core/streamerName'
import type { MediaDescriptor, PlatformId, SourceRole } from '../src/core/types'
import { isValidPlatformKind } from '../server/platforms/types'
import type { LoginPlatform } from './cookies'

const LOGIN_PLATFORMS = new Set<string>(['douyu', 'youtube', 'twitch', 'bilibili', 'huya', 'douyin'])
function isValidLoginPlatform(value: unknown): value is LoginPlatform {
  return typeof value === 'string' && LOGIN_PLATFORMS.has(value)
}

export type WindowMode = 'split' | 'single'

export interface WorkspaceRoleProblem {
  message: string
  hint?: string
  code?: string
  reason?: string
  stage?: string
  platform?: PlatformId
  tool?: string
  ok?: false
  detail?: unknown
}

export interface WorkspaceSlotSnapshot {
  status: 'empty' | 'loading' | 'ready' | 'error'
  busy: boolean
  loggingIn: boolean
  updatingTool: boolean
  firstFrame: boolean
  sourceRevision?: number
  descriptor: MediaDescriptor | null
  problem: WorkspaceRoleProblem | null
  notes: string[]
  login: LoginPlatform | null
  signedIn: boolean
  mediaError: { message: string; detail?: unknown } | null
}

export interface WorkspaceSnapshot {
  mode: WindowMode
  startOpen: boolean
  playerOpen: boolean
  playerPresented: boolean
  restoring: boolean
  restoreProblem: string | null
  slots: Record<SourceRole, WorkspaceSlotSnapshot>
}

export type WorkspacePlayerAction =
  | { kind: 'open-player' }
  | { kind: 'load-input'; role: SourceRole; input: string; platform?: RoomPlatform; direct?: DirectStreamOptions }
  | { kind: 'restore-previous' }
  | { kind: 'retry'; role: SourceRole }
  | {
    kind: 'reload-after-import'
    role: SourceRole
    platform: LoginPlatform
    expectedSourceRevision: number
    expectedUrl?: string | null
    expectedQuality?: string | null
  }
  | { kind: 'clear-problem'; role: SourceRole }
  | { kind: 'cancel-load'; role: SourceRole }
  | { kind: 'update-tool-and-retry'; role: SourceRole }
  | { kind: 'fill-chat'; text: string }

export interface WorkspacePlayerCommand {
  id: string
  action: WorkspacePlayerAction
}

export interface WorkspacePlayerReport {
  restoring: boolean
  restoreProblem: string | null
  slots: Record<SourceRole, WorkspaceSlotSnapshot>
}

export interface WorkspaceActionResult {
  ok: boolean
  cancelled?: boolean
}

export interface WorkspaceMethods {
  getWorkspaceState: { args: undefined; result: WorkspaceSnapshot }
  openStartMenu: { args: undefined; result: WorkspaceSnapshot }
  openPlayerWindow: { args: undefined; result: WorkspaceSnapshot }
  presentPlayerWindow: { args: { focus?: boolean } | undefined; result: WorkspaceSnapshot }
  dispatchPlayerAction: { args: WorkspacePlayerAction; result: WorkspaceActionResult }
  reportPlayerWorkspace: { args: WorkspacePlayerReport; result: WorkspaceSnapshot }
  completePlayerCommand: { args: { id: string; ok: boolean }; result: { accepted: boolean } }
  reportPlayerReady: { args: undefined; result: WorkspacePlayerCommand[] }
}

export const WORKSPACE_METHODS = [
  'getWorkspaceState',
  'openStartMenu',
  'openPlayerWindow',
  'presentPlayerWindow',
  'dispatchPlayerAction',
  'reportPlayerWorkspace',
  'completePlayerCommand',
  'reportPlayerReady',
] as const satisfies readonly (keyof WorkspaceMethods)[]

export function createEmptyWorkspaceSlot(): WorkspaceSlotSnapshot {
  return {
    status: 'empty',
    busy: false,
    loggingIn: false,
    updatingTool: false,
    firstFrame: false,
    descriptor: null,
    problem: null,
    notes: [],
    login: null,
    signedIn: false,
    mediaError: null,
  }
}

export function createEmptyWorkspaceSlots(): Record<SourceRole, WorkspaceSlotSnapshot> {
  return {
    official: createEmptyWorkspaceSlot(),
    commentary: createEmptyWorkspaceSlot(),
  }
}

const ROOM_PLATFORMS = new Set<string>(['douyu', 'bilibili', 'huya', 'douyin'])
const PLATFORMS = new Set<string>(['youtube', 'twitch', 'douyu', 'bilibili', 'huya', 'douyin', 'direct', 'file', 'test'])
const SLOT_STATUSES = new Set<string>(['empty', 'loading', 'ready', 'error'])
const MEDIA_KINDS = new Set<string>(['hls', 'progressive', 'file', 'test'])

function isAllowedRoomPlatform(value: unknown): value is RoomPlatform {
  return typeof value === 'string' && (ROOM_PLATFORMS.has(value) || (isValidPlatformKind(value) && value !== 'direct'))
}

function isAllowedWorkspacePlatform(value: unknown): value is PlatformId {
  return typeof value === 'string' && (PLATFORMS.has(value) || isValidPlatformKind(value))
}

function plainObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const proto = Object.getPrototypeOf(raw)
  return proto === Object.prototype || proto === null
}

function allowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Reflect.ownKeys(obj)
  return keys.every(key => typeof key === 'string' && allowed.includes(key))
}

function own(obj: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(obj, key)
  return descriptor && 'value' in descriptor ? descriptor.value : undefined
}

function isRole(value: unknown): value is SourceRole {
  return value === 'official' || value === 'commentary'
}

function boundedString(value: unknown, maxLength: number, allowEmpty = false): string | null {
  if (typeof value !== 'string') return null
  if (!allowEmpty && !value) return null
  if (value.length > maxLength) return null
  return value
}

export function readPresentPlayerOptions(raw: unknown): { focus?: boolean } | null {
  if (raw === undefined) return {}
  if (!plainObject(raw) || !allowedKeys(raw, ['focus'])) return null
  const focus = own(raw, 'focus')
  if (focus !== undefined && typeof focus !== 'boolean') return null
  return focus === undefined ? {} : { focus }
}

export function readCompletePlayerCommand(raw: unknown): { id: string; ok: boolean } | null {
  if (!plainObject(raw) || !allowedKeys(raw, ['id', 'ok'])) return null
  const id = own(raw, 'id')
  const ok = own(raw, 'ok')
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof ok !== 'boolean') return null
  return { id, ok }
}

export function readWorkspacePlayerAction(raw: unknown): WorkspacePlayerAction | null {
  if (!plainObject(raw)) return null
  const kind = own(raw, 'kind')
  if (kind === 'open-player' || kind === 'restore-previous') {
    return allowedKeys(raw, ['kind']) ? { kind } : null
  }
  if (kind === 'retry' || kind === 'clear-problem' || kind === 'cancel-load' || kind === 'update-tool-and-retry') {
    if (!allowedKeys(raw, ['kind', 'role'])) return null
    const role = own(raw, 'role')
    return isRole(role) ? { kind, role } : null
  }
  if (kind === 'reload-after-import') {
    if (!allowedKeys(raw, ['kind', 'role', 'platform', 'expectedSourceRevision', 'expectedUrl', 'expectedQuality'])) return null
    const role = own(raw, 'role')
    const platform = own(raw, 'platform')
    const expectedSourceRevision = own(raw, 'expectedSourceRevision')
    const expectedUrl = own(raw, 'expectedUrl')
    const expectedQuality = own(raw, 'expectedQuality')
    if (!isRole(role) || !isValidLoginPlatform(platform)) return null
    if (typeof expectedSourceRevision !== 'number' || !Number.isSafeInteger(expectedSourceRevision) || expectedSourceRevision < 0) return null
    if (expectedUrl !== undefined && expectedUrl !== null && boundedString(expectedUrl, MAX_MEDIA_INPUT_LENGTH, false) === null) return null
    if (expectedQuality !== undefined && expectedQuality !== null && boundedString(expectedQuality, 64, true) === null) return null
    return {
      kind,
      role,
      platform,
      expectedSourceRevision,
      ...(expectedUrl !== undefined ? { expectedUrl: expectedUrl === null ? null : (isRtmpScheme(expectedUrl as string) ? displayMediaInput(expectedUrl as string) : expectedUrl as string) } : {}),
      ...(expectedQuality !== undefined ? { expectedQuality: expectedQuality as string | null } : {}),
    }
  }
  if (kind === 'fill-chat') {
    if (!allowedKeys(raw, ['kind', 'text'])) return null
    const text = boundedString(own(raw, 'text'), 2_000, false)
    return text !== null ? { kind, text } : null
  }
  if (kind === 'load-input') {
    if (!allowedKeys(raw, ['kind', 'role', 'input', 'platform', 'direct'])) return null
    const role = own(raw, 'role')
    const input = boundedString(own(raw, 'input'), MAX_MEDIA_INPUT_LENGTH, false)
    const platform = own(raw, 'platform')
    const rawDirect = own(raw, 'direct')
    if (!isRole(role) || input === null || !input.trim()) return null
    const trimmed = input.trim()
    if (isRtmpScheme(trimmed) && (/[\x00-\x1f\x7f]/.test(input) || hasExplicitDirectHeaders(rawDirect))) return null
    if (platform !== undefined && !isAllowedRoomPlatform(platform)) return null
    const direct = validateDirectOptions(rawDirect)
    if (direct === null) return null
    return {
      kind,
      role,
      input: trimmed,
      ...(platform ? { platform: platform as RoomPlatform } : {}),
      ...(direct ? { direct } : {}),
    }
  }
  return null
}

function readDescriptor(raw: unknown): MediaDescriptor | null | undefined {
  if (raw === null) return null
  if (!plainObject(raw)) return undefined
  const kind = own(raw, 'kind')
  const url = boundedString(own(raw, 'url'), MAX_MEDIA_INPUT_LENGTH, false)
  const input = boundedString(own(raw, 'input'), MAX_MEDIA_INPUT_LENGTH, true)
  const label = boundedString(own(raw, 'label'), 240, true)
  const loop = own(raw, 'loop')
  const viaProxy = own(raw, 'viaProxy')
  const platform = own(raw, 'platform')
  const sourceRoom = own(raw, 'sourceRoom')
  const sourceChannel = own(raw, 'sourceChannel')
  const sourceQuality = own(raw, 'sourceQuality')
  const danmakuRoom = own(raw, 'danmakuRoom')
  const customLabel = own(raw, 'customLabel')
  const rawStreamerName = own(raw, 'streamerName')
  const rawDisplayRoom = own(raw, 'displayRoom')
  if (typeof kind !== 'string' || !MEDIA_KINDS.has(kind) || url === null || input === null || label === null) return undefined
  if (typeof loop !== 'boolean' || typeof viaProxy !== 'boolean') return undefined
  if (platform !== undefined && !isAllowedWorkspacePlatform(platform)) return undefined
  if (sourceRoom !== undefined && boundedString(sourceRoom, 160, true) === null) return undefined
  if (sourceChannel !== undefined && boundedString(sourceChannel, 160, true) === null) return undefined
  if (sourceQuality !== undefined && boundedString(sourceQuality, 64, true) === null) return undefined
  if (danmakuRoom !== undefined && boundedString(danmakuRoom, 160, true) === null) return undefined
  if (customLabel !== undefined && typeof customLabel !== 'boolean') return undefined
  if (rawStreamerName !== undefined && boundedString(rawStreamerName, 160, true) === null) return undefined
  if (rawDisplayRoom !== undefined && boundedString(rawDisplayRoom, 160, true) === null) return undefined
  const streamerName = sanitizeStreamerName(rawStreamerName)
  const displayRoom = sanitizeDisplayRoom(rawDisplayRoom)
  return {
    kind: kind as MediaDescriptor['kind'],
    url: isRtmpScheme(url) ? displayMediaInput(url) : url,
    input: isRtmpScheme(input) ? displayMediaInput(input) : input,
    label,
    loop,
    viaProxy,
    ...(platform ? { platform: platform as PlatformId } : {}),
    ...(typeof sourceRoom === 'string' ? { sourceRoom } : {}),
    ...(typeof sourceChannel === 'string' ? { sourceChannel } : {}),
    ...(typeof sourceQuality === 'string' ? { sourceQuality } : {}),
    ...(typeof danmakuRoom === 'string' ? { danmakuRoom } : {}),
    ...(customLabel ? { customLabel: true } : {}),
    ...(streamerName ? { streamerName } : {}),
    ...(displayRoom ? { displayRoom } : {}),
  }
}

function readProblem(raw: unknown): WorkspaceRoleProblem | null | undefined {
  if (raw === null) return null
  if (!plainObject(raw)) return undefined
  if (!allowedKeys(raw, ['message', 'hint', 'code', 'reason', 'stage', 'platform', 'tool', 'ok', 'detail'])) return undefined
  const message = boundedString(own(raw, 'message'), 1_000, false)
  if (message === null) return undefined
  const hint = own(raw, 'hint')
  const code = own(raw, 'code')
  const reason = own(raw, 'reason')
  const stage = own(raw, 'stage')
  const platform = own(raw, 'platform')
  const tool = own(raw, 'tool')
  const ok = own(raw, 'ok')
  const detail = own(raw, 'detail')
  if (hint !== undefined && boundedString(hint, 1_000, true) === null) return undefined
  if (code !== undefined && boundedString(code, 120, true) === null) return undefined
  if (reason !== undefined && boundedString(reason, 120, true) === null) return undefined
  if (stage !== undefined && boundedString(stage, 120, true) === null) return undefined
  if (platform !== undefined && !isAllowedWorkspacePlatform(platform)) return undefined
  if (tool !== undefined && boundedString(tool, 120, true) === null) return undefined
  if (ok !== undefined && ok !== false) return undefined
  if (detail !== undefined && !plainObject(detail)) return undefined
  return {
    message,
    ...(typeof hint === 'string' && hint ? { hint } : {}),
    ...(typeof code === 'string' && code ? { code } : {}),
    ...(typeof reason === 'string' && reason ? { reason } : {}),
    ...(typeof stage === 'string' && stage ? { stage } : {}),
    ...(platform ? { platform: platform as PlatformId } : {}),
    ...(typeof tool === 'string' && tool ? { tool } : {}),
    ...(ok === false ? { ok: false } : {}),
    ...(detail ? { detail: structuredClone(detail) } : {}),
  }
}

function readSlotSnapshot(raw: unknown): WorkspaceSlotSnapshot | null {
  if (!plainObject(raw)) return null
  if (!allowedKeys(raw, [
    'status', 'busy', 'loggingIn', 'updatingTool', 'firstFrame', 'sourceRevision',
    'descriptor', 'problem', 'notes', 'login', 'signedIn', 'mediaError',
  ])) return null
  const status = own(raw, 'status')
  const busy = own(raw, 'busy')
  const loggingIn = own(raw, 'loggingIn')
  const updatingTool = own(raw, 'updatingTool')
  const firstFrame = own(raw, 'firstFrame')
  const sourceRevision = own(raw, 'sourceRevision')
  const descriptor = readDescriptor(own(raw, 'descriptor'))
  const problem = readProblem(own(raw, 'problem'))
  const notes = own(raw, 'notes')
  const login = own(raw, 'login')
  const signedIn = own(raw, 'signedIn')
  const rawMediaError = own(raw, 'mediaError')
  if (typeof status !== 'string' || !SLOT_STATUSES.has(status)) return null
  if (typeof busy !== 'boolean' || typeof loggingIn !== 'boolean' || typeof updatingTool !== 'boolean' || typeof firstFrame !== 'boolean') return null
  if (sourceRevision !== undefined && (typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 0)) return null
  if (descriptor === undefined || problem === undefined) return null
  if (!Array.isArray(notes) || notes.length > 16 || notes.some(note => boundedString(note, 400, true) === null)) return null
  if (login !== null && !isValidLoginPlatform(login)) return null
  if (typeof signedIn !== 'boolean') return null
  let mediaError: WorkspaceSlotSnapshot['mediaError'] = null
  if (rawMediaError !== null) {
    if (!plainObject(rawMediaError) || !allowedKeys(rawMediaError, ['message', 'detail'])) return null
    const message = boundedString(own(rawMediaError, 'message'), 1_000, false)
    const detail = own(rawMediaError, 'detail')
    if (message === null || (detail !== undefined && !plainObject(detail))) return null
    mediaError = { message, ...(detail ? { detail: structuredClone(detail) } : {}) }
  }
  return {
    status: status as WorkspaceSlotSnapshot['status'],
    busy,
    loggingIn,
    updatingTool,
    firstFrame,
    ...(typeof sourceRevision === 'number' ? { sourceRevision } : {}),
    descriptor,
    problem,
    notes: [...(notes as string[])],
    login,
    signedIn,
    mediaError,
  }
}

export function readWorkspacePlayerReport(raw: unknown): WorkspacePlayerReport | null {
  if (!plainObject(raw) || !allowedKeys(raw, ['restoring', 'restoreProblem', 'slots'])) return null
  const restoring = own(raw, 'restoring')
  const restoreProblem = own(raw, 'restoreProblem')
  const slots = own(raw, 'slots')
  if (typeof restoring !== 'boolean') return null
  if (restoreProblem !== null && boundedString(restoreProblem, 2_000, true) === null) return null
  if (!plainObject(slots) || !allowedKeys(slots, ['official', 'commentary'])) return null
  const official = readSlotSnapshot(own(slots, 'official'))
  const commentary = readSlotSnapshot(own(slots, 'commentary'))
  if (!official || !commentary) return null
  return {
    restoring,
    restoreProblem: restoreProblem === null ? null : restoreProblem as string,
    slots: { official, commentary },
  }
}
