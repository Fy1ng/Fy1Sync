import { build } from 'vite'
import { buildElectron } from './build-electron.mjs'

const mode = process.argv.includes('--debug') ? 'debug' : 'production'
await build({ mode })
await buildElectron(true, mode)
