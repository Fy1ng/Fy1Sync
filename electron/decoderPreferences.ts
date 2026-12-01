import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDirectCompositionMode, type DirectCompositionMode } from './windowsPresentation'

export { isDirectCompositionMode, type DirectCompositionMode }

export type DecoderMode = 'auto' | 'software'

export interface DecoderPreferenceState {
  mode: DecoderMode
  effectiveMode: DecoderMode
  restartRequired: boolean
  forcedByCommandLine: boolean
  directComposition?: DirectCompositionMode
  effectiveDirectComposition?: DirectCompositionMode
  directCompositionRestartRequired?: boolean
  directCompositionForcedByCommandLine?: boolean
}

export interface DecoderPreferenceUpdate {
  mode?: DecoderMode
  directComposition?: DirectCompositionMode
}

export type PersistedPreferenceRecord =
  | { version: 1; mode: DecoderMode }
  | { version: 1; directComposition: DirectCompositionMode }

export type DecoderPreferencesWriter = (
  directory: string,
  file: string,
  payload: PersistedPreferenceRecord,
) => Promise<void>

export const DECODER_PREFERENCES_FILE = 'decoder-preferences.json'
/** Kept separate from `decoder-preferences.json` so older releases retain their 2-key schema on downgrade. */
export const PRESENTATION_PREFERENCES_FILE = 'presentation-preferences.json'
const MAX_BYTES = 4096

export function isDecoderMode(value: unknown): value is DecoderMode {
  return value === 'auto' || value === 'software'
}

/** Synchronous and bounded because Chromium switches must be set before app ready. */
function readBoundedJsonObject(file: string): Record<string, unknown> | null {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_BYTES) return null
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let length = 0
    for (;;) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      length += count
      if (!count || length > MAX_BYTES) break
    }
    if (length > MAX_BYTES) return null
    const data: unknown = JSON.parse(buffer.subarray(0, length).toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    return data as Record<string, unknown>
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

function readMode(file: string): DecoderMode {
  const entry = readBoundedJsonObject(file)
  if (!entry) return 'auto'
  return Object.keys(entry).length === 2 && entry.version === 1 && isDecoderMode(entry.mode) ? entry.mode : 'auto'
}

function readDirectComposition(file: string): DirectCompositionMode {
  const entry = readBoundedJsonObject(file)
  if (!entry) return 'auto'
  return Object.keys(entry).length === 2 && entry.version === 1 && isDirectCompositionMode(entry.directComposition)
    ? entry.directComposition
    : 'auto'
}

/** Same-directory rename publishes only complete settings; failures leave the old file intact. */
async function writePreferenceFile(
  directory: string,
  file: string,
  payload: PersistedPreferenceRecord,
): Promise<void> {
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.decoder-preferences-${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(payload) + '\n', 'utf8')
      await handle.sync()
    } finally { await handle.close() }
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}

export interface DecoderPreferencesService {
  get(): DecoderPreferenceState
  set(update: DecoderMode | DecoderPreferenceUpdate): Promise<DecoderPreferenceState>
}

export class DecoderPreferences implements DecoderPreferencesService {
  private mode: DecoderMode
  private readonly effectiveMode: DecoderMode
  private directComposition: DirectCompositionMode
  private readonly effectiveDirectComposition: DirectCompositionMode
  private writes: Promise<unknown> = Promise.resolve()
  private readonly file: string
  private readonly presentationFile: string

  constructor(
    private readonly directory: string,
    private readonly forcedByCommandLine = false,
    private readonly persist: DecoderPreferencesWriter = writePreferenceFile,
    private readonly directCompositionForcedByCommandLine = false,
  ) {
    this.file = join(directory, DECODER_PREFERENCES_FILE)
    this.presentationFile = join(directory, PRESENTATION_PREFERENCES_FILE)
    this.mode = readMode(this.file)
    this.effectiveMode = forcedByCommandLine ? 'software' : this.mode
    this.directComposition = readDirectComposition(this.presentationFile)
    this.effectiveDirectComposition = directCompositionForcedByCommandLine ? 'disabled' : this.directComposition
  }

  get(): DecoderPreferenceState {
    return {
      mode: this.mode,
      effectiveMode: this.effectiveMode,
      restartRequired: this.mode !== this.effectiveMode,
      forcedByCommandLine: this.forcedByCommandLine,
      directComposition: this.directComposition,
      effectiveDirectComposition: this.effectiveDirectComposition,
      directCompositionRestartRequired: this.directComposition !== this.effectiveDirectComposition,
      directCompositionForcedByCommandLine: this.directCompositionForcedByCommandLine,
    }
  }

  set(input: DecoderMode | DecoderPreferenceUpdate): Promise<DecoderPreferenceState> {
    const update: DecoderPreferenceUpdate = typeof input === 'string' ? { mode: input } : input
    if (!update || typeof update !== 'object' || Array.isArray(update)) {
      return Promise.reject(new Error('Invalid decoder preferences update'))
    }
    if (update.mode === undefined && update.directComposition === undefined) {
      return Promise.reject(new Error('Empty decoder preferences update'))
    }
    if (update.mode !== undefined && !isDecoderMode(update.mode)) {
      return Promise.reject(new Error('Invalid decoder mode'))
    }
    if (update.directComposition !== undefined && !isDirectCompositionMode(update.directComposition)) {
      return Promise.reject(new Error('Invalid direct composition mode'))
    }
    const operation = this.writes.then(async () => {
      if (update.mode !== undefined) {
        await this.persist(this.directory, this.file, { version: 1, mode: update.mode })
        // Publish in memory only after the atomic disk write succeeds.
        this.mode = update.mode
      }
      if (update.directComposition !== undefined) {
        await this.persist(this.directory, this.presentationFile, { version: 1, directComposition: update.directComposition })
        this.directComposition = update.directComposition
      }
      return this.get()
    })
    this.writes = operation.catch(() => {})
    return operation
  }
}
