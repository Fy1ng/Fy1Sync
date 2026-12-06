import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { launchElectron, resolveDevUserDataDir } from './start-electron.mjs'

// This development instance lives under the OS temp root so its ancestor chain passes
// private-storage ACL checks while never sharing the daily installation's user profile.
const directory = resolveDevUserDataDir({ suffix: 'frame-sync-interactive' })
const userDataDir = path.join(directory, 'userData')
const dataDir = path.join(directory, 'data')
const tempDir = path.join(directory, 'temp')
for (const target of [userDataDir, dataDir, tempDir]) await mkdir(target, { recursive: true, mode: 0o700 })
const child = launchElectron({
  STREAM_SYNC_DEV: '1', STREAM_SYNC_E2E: '0', STREAM_SYNC_OFFLINE_E2E: '0',
  STREAM_SYNC_USER_DATA_DIR: userDataDir,
  STREAM_SYNC_DATA_DIR: dataDir,
  TEMP: tempDir, TMP: tempDir,
})
child.once('error', error => { console.error(error.message); process.exitCode = 1 })
child.once('exit', code => { process.exitCode = code ?? 1 })
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill())
