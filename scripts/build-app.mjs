import { build } from 'vite'
import { buildElectron } from './build-electron.mjs'
import { buildAllPlugins } from './build-plugins.mjs'

const mode = process.argv.includes('--debug') ? 'debug' : 'production'
const skipBundledPlugins = process.argv.includes('--skip-bundled-plugins')
await build({ mode })
await buildElectron(true, mode)
if (!skipBundledPlugins) {
  await buildAllPlugins({ bundledOnly: true })
}
