/**
 * Open this build with login data copied from an explicitly supplied isolated test directory.
 *
 * Per AGENTS.md, this script never falls back to or copies from real %APPDATA%\Fy1Sync or
 * %APPDATA%\Stream Syncer user directories. Pass `--from <isolated-dir>` explicitly.
 *
 *   npm run build              (or: npx vite build && node scripts/build-electron.mjs)
 *   node scripts/studio-login.mjs --from <isolated userData dir> [--refresh] [--check]
 *
 * --from     explicit isolated test userData directory (required)
 * --refresh  copy the logins again from --from into .runtime-cache/login-profile
 * --check    print what this build sees as logged in, then quit
 */

import { execFileSync, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

function normalizeComparablePath(targetPath, platform) {
  const win = platform === 'win32'
  const mod = win ? path.win32 : path.posix
  const resolved = mod.normalize(targetPath).replace(/[\\/]+$/, '')
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

export function resolveIsolatedLoginSource(rawFrom, {
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  homedir = os.homedir(),
} = {}) {
  if (typeof rawFrom !== 'string' || !rawFrom.trim()) {
    throw new Error('必须显式传入 --from <隔离测试目录>，禁止默认读取本机真实用户数据目录。')
  }
  const pathMod = platform === 'win32' ? path.win32 : path
  const resolved = pathMod.resolve(cwd, rawFrom.trim())
  const canonical = safeRealpath(resolved)

  const forbiddenRoots = new Set()
  const addAppDirs = base => {
    if (typeof base !== 'string' || !base.trim()) return
    for (const appName of ['Fy1Sync', 'Stream Syncer', 'fy1sync']) {
      const full = pathMod.resolve(base.trim(), appName)
      forbiddenRoots.add(normalizeComparablePath(full, platform))
      forbiddenRoots.add(normalizeComparablePath(safeRealpath(full), platform))
    }
  }

  addAppDirs(env.APPDATA)
  addAppDirs(env.LOCALAPPDATA)
  if (typeof homedir === 'string' && homedir.trim()) {
    if (platform === 'win32') {
      addAppDirs(pathMod.join(homedir, 'AppData', 'Roaming'))
      addAppDirs(pathMod.join(homedir, 'AppData', 'Local'))
    } else if (platform === 'darwin') {
      addAppDirs(pathMod.join(homedir, 'Library', 'Application Support'))
    } else {
      addAppDirs(env.XDG_CONFIG_HOME || pathMod.join(homedir, '.config'))
    }
  }

  const sep = platform === 'win32' ? '\\' : '/'
  for (const candidate of [normalizeComparablePath(resolved, platform), normalizeComparablePath(canonical, platform)]) {
    for (const forbidden of forbiddenRoots) {
      if (
        candidate === forbidden
        || candidate.startsWith(forbidden + sep)
        || forbidden.startsWith(candidate + sep)
      ) {
        throw new Error(`禁止从真实用户数据目录或其父目录读取登录态：${resolved}`)
      }
    }
  }
  return resolved
}

const exists = targetPath => stat(targetPath).then(() => true, () => false)

/** The bundled FFmpeg of this checkout or of any other worktree of the same repository. */
async function findBundledFfmpeg() {
  for (const candidate of await worktrees(join('.packaging', 'tools', 'ffmpeg'))) {
    if (await exists(join(candidate, 'ffprobe.exe'))) return candidate
  }
  return null
}

async function worktrees(inside) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const candidates = [join(root, inside)]
  try {
    const prefix = git('rev-parse', '--show-prefix')
    for (const line of git('worktree', 'list', '--porcelain').split('\n')) {
      if (line.startsWith('worktree ')) candidates.push(join(line.slice('worktree '.length), prefix, inside))
    }
  } catch { /* not a git checkout: only this folder */ }
  return candidates
}

/** The packaged tools of this checkout or of any other worktree of the same repository. */
async function findPackagedTools() {
  for (const candidate of await worktrees(join('.release', 'win-unpacked', 'resources', 'tools'))) {
    if (await exists(join(candidate, 'yt-dlp.exe'))) return candidate
  }
  return null
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = name => argv.includes(`--${name}`)
  const option = name => {
    const at = argv.indexOf(`--${name}`)
    return at >= 0 && at + 1 < argv.length && !argv[at + 1].startsWith('--') ? argv[at + 1] : undefined
  }

  const source = resolveIsolatedLoginSource(option('from'))
  const profile = join(root, '.runtime-cache', 'login-profile')

  const isDirectory = targetPath => stat(targetPath).then(entry => entry.isDirectory(), () => false)
  const cookieDirectory = await isDirectory(join(source, 'login-cookies')) ? 'login-cookies' : 'cookies'
  if (!await isDirectory(join(source, cookieDirectory)) && !await isDirectory(join(source, 'douyu'))) {
    console.error(`在 ${source} 里没找到隔离测试登录信息。请确认该隔离目录包含 cookies、login-cookies 或 douyu。`)
    process.exit(1)
  }

  // Chromium's lock files must not travel: they would make the copy look in use.
  const skip = itemPath => /[\\/](lockfile|Singleton\w*|LOCK)$/i.test(itemPath) || /[\\/](Cache|Code Cache|GPUCache|Crashpad)([\\/]|$)/i.test(itemPath)

  if (flag('refresh') || !await exists(profile)) {
    await rm(profile, { recursive: true, force: true })
    await mkdir(profile, { recursive: true })
    for (const entry of [cookieDirectory, 'browser-profile', 'douyu']) {
      if (await isDirectory(join(source, entry))) {
        await cp(join(source, entry), join(profile, entry), { recursive: true, filter: itemPath => !skip(itemPath) })
      }
    }
    console.log(`已从隔离目录 ${source} 复制登录信息：${(await readdir(profile)).join('、')}`)
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined
    && !/^STREAM_SYNC_/i.test(name) && !/^ELECTRON_RUN_AS_NODE$/i.test(name)))
  env.STREAM_SYNC_USER_DATA_DIR = profile

  // A dev build has no bundled tools and falls back to whatever yt-dlp is on PATH, without the
  // PO-token provider YouTube now needs. Borrow the packaged build's yt-dlp and provider: copied,
  // so a repackage elsewhere never finds its files held open by this app.
  const packagedTools = option('tools') ?? await findPackagedTools()
  if (packagedTools) {
    const tools = join(root, '.runtime-cache', 'tools')
    const lock = async dir => readFile(join(dir, 'tools-lock.json'), 'utf8').catch(() => '')
    if (await lock(packagedTools) !== await lock(tools)) {
      await rm(tools, { recursive: true, force: true })
      for (const entry of ['yt-dlp.exe', 'provider', 'tools-lock.json']) await cp(join(packagedTools, entry), join(tools, entry), { recursive: true })
      console.log(`已从 ${packagedTools} 复制 yt-dlp 和 YouTube 令牌组件。`)
    }
    env.STREAM_SYNC_YTDLP = join(tools, 'yt-dlp.exe')
    env.STREAM_SYNC_POT_PLUGIN_DIR = join(tools, 'provider', 'plugin')
    env.STREAM_SYNC_POT_SERVER_HOME = join(tools, 'provider', 'server')
    // Clip downloads merge and verify with FFmpeg; a dev build has none of its own.
    const ffmpeg = await findBundledFfmpeg()
    if (ffmpeg) {
      env.STREAM_SYNC_FFMPEG = join(ffmpeg, 'ffmpeg.exe')
      env.STREAM_SYNC_FFPROBE = join(ffmpeg, 'ffprobe.exe')
    } else console.log('没有找到内置 FFmpeg（.packaging/tools/ffmpeg），YouTube 片段下载会失败。先运行 npm run tools:prepare。')
  } else {
    console.log('没有找到打包版的工具目录（.release/win-unpacked/resources/tools），YouTube 可能无法解析。可用 --tools 指定。')
  }

  if (flag('check')) {
    const { _electron } = await import('@playwright/test')
    const app = await _electron.launch({ args: [join(root, 'dist/electron/main.cjs')], cwd: root, env })
    const page = await app.firstWindow()
    await page.waitForFunction(() => typeof window.streamSyncer?.invoke === 'function', undefined, { timeout: 30_000 })
    const seen = await page.evaluate(async () => ({
      platforms: await window.streamSyncer.invoke('loginStatus', undefined),
      douyu: await window.streamSyncer.invoke('listDouyuAccounts', undefined),
      tools: await window.streamSyncer.invoke('getToolsStatus', undefined),
    }))
    console.log(JSON.stringify(seen, null, 2))
    await app.close()
    process.exit(0)
  }

  const electron = join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  // This machine's GPU drops half the frames of 4K60 VP9 in hardware; debug runs decode in software.
  const child = spawn(electron, [join(root, 'dist/electron/main.cjs'), '--disable-accelerated-video-decode'], { cwd: root, env, stdio: 'ignore', detached: true })
  child.unref()
  console.log(`已用隔离目录的登录信息打开（${profile}）。`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
