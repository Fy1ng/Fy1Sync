import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { npmCliPath, packagingTarget, prepareBuilderCache } from './packaging-platform.mjs'
import { prepareElectron } from './prepare-electron.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
if (packagingTarget().platform !== 'win32') throw new Error('Windows 安装包必须在 Windows x64 本机执行')
await prepareElectron()
const env = { ...process.env,
  ELECTRON_BUILDER_CACHE: path.join(root, '.packaging', 'builder-cache'),
  ELECTRON_CACHE: path.join(root, '.packaging', 'electron-cache'),
  electron_config_cache: path.join(root, '.packaging', 'electron-cache'),
  npm_config_cache: path.join(root, '.packaging', 'npm-cache'),
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
}
await mkdir(path.join(root, '.packaging'), { recursive: true })
await prepareBuilderCache(env.ELECTRON_BUILDER_CACHE)
function run(file, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { cwd: root, env, shell: false, windowsHide: true, stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`Local packaging step failed, exit ${code}`)))
  })
}
await run(path.join(root, 'scripts', 'prepare-tools.mjs'))
await run(path.join(root, 'scripts', 'prepare-team-logos.mjs'))
const npmCli = npmCliPath()
await run(npmCli, ['run', process.env.STREAM_SYNC_SKIP_TYPECHECK === '1' ? 'build:artifacts' : 'build'])
await run(path.join(root, 'scripts', 'prepare-package.mjs'))
await run(path.join(root, 'scripts', 'package-builder.cjs'), ['--config', 'electron-builder.win.config.cjs', '--win', '--x64', '--publish', 'never'])
await run(path.join(root, 'scripts', 'build-core-update.mjs'))
