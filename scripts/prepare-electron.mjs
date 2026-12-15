import { spawn } from 'node:child_process'
import { lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

function readNonEmptyEnv(baseEnv, targetName) {
  const exact = baseEnv?.[targetName]
  if (typeof exact === 'string' && exact.trim()) return exact.trim()
  const lower = targetName.toLowerCase()
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return ''
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function resolveElectronCacheEnvironment(baseEnv = process.env, projectRoot = root) {
  const configured = readNonEmptyEnv(baseEnv, 'ELECTRON_CACHE') || readNonEmptyEnv(baseEnv, 'electron_config_cache')
  const electronCache = configured
    ? path.resolve(projectRoot, configured)
    : path.join(projectRoot, '.packaging', 'electron-cache')
  const env = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    const lower = key.toLowerCase()
    if (lower === 'electron_cache' || lower === 'electron_config_cache') continue
    env[key] = value
  }
  // electron/install.js passes process.env.electron_config_cache to @electron/get;
  // keep ELECTRON_CACHE mirrored for downstream packaging tools.
  env.ELECTRON_CACHE = electronCache
  env.electron_config_cache = electronCache
  return { electronCache, env }
}

async function resolveExpectedElectronVersion(projectRoot = root) {
  const metadataPath = path.join(projectRoot, 'node_modules', 'electron', 'package.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  const version = typeof metadata?.version === 'string' ? metadata.version.trim().replace(/^v/, '') : ''
  if (!version) throw new Error('无法读取已安装的 Electron 版本号')
  return version
}

export async function findCachedElectronArchives(cacheDir, { version } = {}) {
  const normalizedVersion = typeof version === 'string' ? version.trim().replace(/^v/, '') : ''
  const namePattern = normalizedVersion
    ? new RegExp(`^electron-v${escapeRegExp(normalizedVersion)}-.+\\.zip$`)
    : /^electron-v.+\.zip$/
  const matches = []
  async function walk(directory) {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile() && namePattern.test(entry.name)) {
        const info = await lstat(fullPath)
        if (info.isFile() && !info.isSymbolicLink() && info.size > 0) matches.push(fullPath)
      }
    }
  }
  await walk(cacheDir)
  return matches.sort()
}

export async function assertCachedElectronArchive(cacheDir, { projectRoot = root, version } = {}) {
  const expectedVersion = version ? String(version).trim().replace(/^v/, '') : await resolveExpectedElectronVersion(projectRoot)
  const matches = await findCachedElectronArchives(cacheDir, { version: expectedVersion })
  if (matches.length === 0) {
    throw new Error(`Electron v${expectedVersion} 二进制缓存未落盘到预期目录: ${cacheDir}`)
  }
  return matches
}

/** Electron 44 separates its verified native binary download from npm installation. */
export async function prepareElectron({
  projectRoot = root,
  baseEnv = process.env,
  installScript = path.join(projectRoot, 'node_modules', 'electron', 'install.js'),
  requireCache = false,
  expectedVersion,
} = {}) {
  const { electronCache, env } = resolveElectronCacheEnvironment(baseEnv, projectRoot)
  await mkdir(electronCache, { recursive: true })
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [installScript], {
      cwd: projectRoot, env, shell: false, windowsHide: true, stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Electron 原生二进制准备失败, exit ' + code)))
  })
  if (requireCache) {
    await assertCachedElectronArchive(electronCache, { projectRoot, version: expectedVersion })
  }
}

export function parsePrepareElectronArgs(argv = []) {
  let requireCache = false
  for (const arg of argv) {
    if (arg === '--require-cache') {
      requireCache = true
    } else {
      throw new Error(`未知参数: ${arg} (用法: node scripts/prepare-electron.mjs [--require-cache])`)
    }
  }
  return { requireCache }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parsePrepareElectronArgs(process.argv.slice(2))
  await prepareElectron(options)
}
