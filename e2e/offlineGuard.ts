/** Strict offline launch guard preventing live env vars, custom binaries/app dirs, or real profile directory overlap. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface StrictOfflineLaunchInput {
  projectRoot: string
  dataRoot: string
  dataDir: string
  env: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  liveNetwork?: boolean
  platform?: NodeJS.Platform
  homedir?: string
  requireDistExists?: boolean
}

export interface StrictOfflineLaunchResult {
  mainEntry: string
  canonicalDataRoot: string
  canonicalDataDir: string
  sanitizedEnv: Record<string, string>
}

const FORBIDDEN_CHILD_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'STREAM_SYNC_E2E_EXECUTABLE',
  'STREAM_SYNC_E2E_APP_DIR',
  'STREAM_SYNC_LIVE_TESTS',
  'STREAM_SYNC_YOUTUBE_ADAPTIVE',
  'STREAM_SYNC_USER_DATA_DIR',
  'STREAM_SYNC_DATA_DIR',
  'NODE_OPTIONS',
  'NODE_PATH',
])

const FORBIDDEN_EXTRA_ENV_KEYS = new Set([
  ...FORBIDDEN_CHILD_ENV_KEYS,
  'STREAM_SYNC_OFFLINE_E2E',
  'STREAM_SYNC_E2E',
  'STREAM_SYNC_E2E_DATA_ROOT',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
])

function envKeyLookup(key: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? key.toUpperCase() : key
}

function getEnvValue(env: NodeJS.ProcessEnv, targetKey: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[targetKey]
  const upper = targetKey.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) return value
  }
  return undefined
}

/** Resolve the deepest existing ancestor via realpathSync and re-attach uncreated segments. */
export function canonicalizePath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(targetPath)
  const pending: string[] = []
  let current = resolved
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    pending.unshift(path.basename(current))
    current = parent
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current
  const combined = pending.length ? path.join(realBase, ...pending) : realBase
  return platform === 'win32' ? path.normalize(combined).toLowerCase() : path.normalize(combined)
}

function isSameOrInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const a = platform === 'win32' ? path.normalize(child).toLowerCase() : path.normalize(child)
  const b = platform === 'win32' ? path.normalize(parent).toLowerCase() : path.normalize(parent)
  if (a === b) return true
  const rel = path.relative(b, a)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function pathsOverlap(a: string, b: string, platform: NodeJS.Platform): boolean {
  return isSameOrInside(a, b, platform) || isSameOrInside(b, a, platform)
}

function forbiddenProfileRoots(env: NodeJS.ProcessEnv, homedir: string, platform: NodeJS.Platform): string[] {
  const candidates: string[] = []
  for (const raw of [env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME]) {
    if (typeof raw === 'string' && raw.trim()) {
      candidates.push(raw.trim())
      candidates.push(path.join(raw.trim(), 'Fy1Sync'))
      candidates.push(path.join(raw.trim(), 'Stream Syncer'))
    }
  }
  if (homedir.trim()) {
    candidates.push(path.join(homedir, '.config', 'Fy1Sync'))
    candidates.push(path.join(homedir, '.config', 'Stream Syncer'))
    candidates.push(path.join(homedir, 'Library', 'Application Support', 'Fy1Sync'))
    candidates.push(path.join(homedir, 'Library', 'Application Support', 'Stream Syncer'))
  }
  return [...new Set(candidates.map(item => canonicalizePath(item, platform)))]
}

export function assertStrictOfflineLaunch(input: StrictOfflineLaunchInput): StrictOfflineLaunchResult {
  const platform = input.platform ?? process.platform
  const homedir = input.homedir ?? os.homedir()
  const { env } = input

  if (input.liveNetwork) {
    throw new Error('Strict offline E2E refuses liveNetwork=true')
  }
  if (
    getEnvValue(env, 'STREAM_SYNC_LIVE_TESTS', platform) === '1'
    || getEnvValue(env, 'STREAM_SYNC_YOUTUBE_ADAPTIVE', platform) === '1'
  ) {
    throw new Error('Strict offline E2E refuses live test environment variables')
  }
  const executableOverride = getEnvValue(env, 'STREAM_SYNC_E2E_EXECUTABLE', platform)
  if (typeof executableOverride === 'string' && executableOverride.trim()) {
    throw new Error('Strict offline E2E refuses STREAM_SYNC_E2E_EXECUTABLE overrides')
  }
  const appDirOverride = getEnvValue(env, 'STREAM_SYNC_E2E_APP_DIR', platform)
  if (typeof appDirOverride === 'string' && appDirOverride.trim()) {
    throw new Error('Strict offline E2E refuses STREAM_SYNC_E2E_APP_DIR overrides')
  }

  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (value === undefined) continue
      const normalized = envKeyLookup(key, platform)
      if (FORBIDDEN_EXTRA_ENV_KEYS.has(normalized)) {
        throw new Error(`Strict offline E2E refuses forbidden extraEnv key: ${key}`)
      }
    }
  }

  const distDir = path.join(input.projectRoot, 'dist')
  const mainEntry = path.join(distDir, 'electron', 'main.cjs')
  if (input.requireDistExists !== false) {
    if (!fs.existsSync(mainEntry)) {
      throw new Error(`Strict offline E2E requires current build at ${mainEntry}`)
    }
    const realDist = canonicalizePath(distDir, platform)
    const realMain = canonicalizePath(mainEntry, platform)
    if (!isSameOrInside(realMain, realDist, platform)) {
      throw new Error('Strict offline E2E entry escapes current workspace dist directory')
    }
  }

  const canonicalDataRoot = canonicalizePath(input.dataRoot, platform)
  const canonicalDataDir = canonicalizePath(input.dataDir, platform)
  if (path.dirname(canonicalDataDir) !== canonicalDataRoot) {
    throw new Error('Strict offline E2E data directory must be a direct disposable child of dataRoot')
  }

  const forbidden = forbiddenProfileRoots(env, homedir, platform)
  const protectedTargets = [
    canonicalDataRoot,
    canonicalDataDir,
    canonicalizePath(path.join(input.dataDir, 'userData'), platform),
    canonicalizePath(path.join(input.dataDir, 'data'), platform),
  ]
  for (const target of protectedTargets) {
    for (const root of forbidden) {
      if (pathsOverlap(target, root, platform)) {
        throw new Error('Strict offline E2E refuses data directories overlapping real user profile paths')
      }
    }
  }

  const sanitizedEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !FORBIDDEN_CHILD_ENV_KEYS.has(envKeyLookup(key, platform))) {
      sanitizedEnv[key] = value
    }
  }
  if (input.extraEnv) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (value !== undefined) sanitizedEnv[key] = value
    }
  }
  sanitizedEnv.STREAM_SYNC_OFFLINE_E2E = '1'

  return { mainEntry, canonicalDataRoot, canonicalDataDir, sanitizedEnv }
}
