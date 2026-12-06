import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const rootPath = fileURLToPath(root)

/**
 * Derive a per-worktree userData directory under the OS temp root rather than the workspace.
 * On Windows, workspace ancestors (e.g. Documents with sandbox Modify ACLs) fail privateStorage's
 * fail-closed ancestor write-permission check, blocking network preferences and yt-dlp config dirs.
 */
export function resolveDevUserDataDir({
  projectRoot = rootPath,
  tempDir = os.tmpdir(),
  suffix = 'dev-user-data',
  platform = process.platform,
} = {}) {
  const normalizedRoot = path.resolve(projectRoot)
  const hashInput = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot
  const hash = createHash('sha256').update(hashInput).digest('hex').slice(0, 10)
  const cleanSuffix = String(suffix || 'dev-user-data').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'dev-user-data'
  const baseTemp = path.resolve(typeof tempDir === 'string' && tempDir.trim() ? tempDir.trim() : os.tmpdir())
  return path.join(baseTemp, `fy1sync-${cleanSuffix}-${hash}`)
}

export const defaultDevUserDataDir = resolveDevUserDataDir()
// Keep lazy Electron downloads inside the project, including restrictive environments.
const cache = fileURLToPath(new URL('.runtime-cache/electron', root))
mkdirSync(cache, { recursive: true })
process.env.electron_config_cache ??= cache
const require = createRequire(import.meta.url)

export function resolveElectronLaunchEnv(extraEnv = {}, baseEnv = process.env) {
  const env = { ...baseEnv, ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  if (typeof env.STREAM_SYNC_USER_DATA_DIR !== 'string' || !env.STREAM_SYNC_USER_DATA_DIR.trim()) {
    env.STREAM_SYNC_USER_DATA_DIR = defaultDevUserDataDir
  }
  return env
}

export function launchElectron(extraEnv = {}) {
  const electron = require('electron')
  const env = resolveElectronLaunchEnv(extraEnv)
  mkdirSync(env.STREAM_SYNC_USER_DATA_DIR, { recursive: true, mode: 0o700 })
  const hiddenTestWindow = env.STREAM_SYNC_E2E === '1' && env.STREAM_SYNC_E2E_VISIBLE !== '1'
  return spawn(electron, [fileURLToPath(new URL('dist/electron/main.cjs', root))], {
    cwd: fileURLToPath(root),
    env,
    stdio: 'inherit',
    windowsHide: hiddenTestWindow,
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const child = launchElectron()
  child.once('error', () => { console.error('无法启动 Electron'); process.exitCode = 1 })
  child.once('exit', code => { process.exitCode = code ?? 1 })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill())
}
