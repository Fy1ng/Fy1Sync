/** Vite watch builds served only through Electron's privileged app scheme. */
import { build } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildElectron } from './build-electron.mjs'
import { buildAllPlugins } from './build-plugins.mjs'
import { verifyBundledPluginsDir } from './bundled-plugins.mjs'
import { buildWasm } from './build-wasm.mjs'
import { defaultDevUserDataDir, launchElectron, resolveElectronLaunchEnv } from './start-electron.mjs'

export function resolveDevLaunchEnv(baseEnv = process.env) {
  return resolveElectronLaunchEnv({
    STREAM_SYNC_DEV: '1',
    STREAM_SYNC_USER_DATA_DIR: baseEnv.STREAM_SYNC_USER_DATA_DIR?.trim() || defaultDevUserDataDir,
  }, baseEnv)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWasm()
  await buildElectron(true, 'debug')
  const root = new URL('../', import.meta.url)
  const rootPath = fileURLToPath(root)
  const bundledPluginsDir = path.join(rootPath, 'dist', 'plugins')
  try {
    await verifyBundledPluginsDir({ dir: bundledPluginsDir, rootDir: rootPath })
  } catch {
    await buildAllPlugins({ bundledOnly: true })
  }
  const watcher = await build({ configFile: fileURLToPath(new URL('vite.config.ts', root)), mode: 'debug', build: { watch: {} } })
  let electron
  let closing = false
  const stop = async () => {
    if (closing) return
    closing = true
    electron?.kill()
    await watcher.close()
  }
  watcher.on('event', event => {
    if (event.code === 'ERROR') console.error('前端构建失败, 等待下一次修改')
    if (event.code === 'END' && !electron && !closing) {
      electron = launchElectron(resolveDevLaunchEnv())
      electron.once('exit', code => { process.exitCode = code ?? 1; void stop() })
      electron.once('error', () => { process.exitCode = 1; void stop() })
    }
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stop() })
}
