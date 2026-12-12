import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertCachedElectronArchive,
  findCachedElectronArchives,
  parsePrepareElectronArgs,
  prepareElectron,
  resolveElectronCacheEnvironment,
} from './prepare-electron.mjs'
import { macPackagingEnvironment } from './packaging-platform.mjs'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))

test('resolveElectronCacheEnvironment populates both electron_config_cache and ELECTRON_CACHE cleanly', () => {
  const defaultResolved = resolveElectronCacheEnvironment({ PATH: '/usr/bin' }, '/repo')
  const expectedDefault = path.join('/repo', '.packaging', 'electron-cache')
  assert.equal(defaultResolved.electronCache, expectedDefault)
  assert.equal(defaultResolved.env.ELECTRON_CACHE, expectedDefault)
  assert.equal(defaultResolved.env.electron_config_cache, expectedDefault)

  const fromElectronCache = resolveElectronCacheEnvironment({
    ELECTRON_CACHE: 'custom-cache',
    electron_config_cache: '/ignored',
    ELECTRON_CONFIG_CACHE: '/also-ignored',
    electron_cache: '/legacy-case',
  }, '/repo')
  const expectedCustom = path.resolve('/repo', 'custom-cache')
  assert.equal(fromElectronCache.electronCache, expectedCustom)
  assert.equal(fromElectronCache.env.ELECTRON_CACHE, expectedCustom)
  assert.equal(fromElectronCache.env.electron_config_cache, expectedCustom)
  assert.equal('ELECTRON_CONFIG_CACHE' in fromElectronCache.env, false)
  assert.equal('electron_cache' in fromElectronCache.env, false)

  const fromConfigCache = resolveElectronCacheEnvironment({
    ELECTRON_CACHE: '   ',
    electron_config_cache: '/explicit/config-cache',
  }, '/repo')
  const expectedConfig = path.resolve('/repo', '/explicit/config-cache')
  assert.equal(fromConfigCache.electronCache, expectedConfig)
  assert.equal(fromConfigCache.env.ELECTRON_CACHE, expectedConfig)
  assert.equal(fromConfigCache.env.electron_config_cache, expectedConfig)
})

test('parsePrepareElectronArgs accepts only known CLI flags', () => {
  assert.deepEqual(parsePrepareElectronArgs([]), { requireCache: false })
  assert.deepEqual(parsePrepareElectronArgs(['--require-cache']), { requireCache: true })
  assert.throws(() => parsePrepareElectronArgs(['--unknown']), /未知参数/)
})

test('prepareElectron passes electron_config_cache to install.js and enforces --require-cache against versioned archives', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-prepare-electron-'))
  try {
    const electronPkgDir = path.join(tempRoot, 'node_modules', 'electron')
    await mkdir(electronPkgDir, { recursive: true })
    await writeFile(path.join(electronPkgDir, 'package.json'), JSON.stringify({ name: 'electron', version: '44.9.3' }) + '\n')

    const observedEnvPath = path.join(tempRoot, 'observed-env.json')
    const emptyStub = path.join(electronPkgDir, 'install-empty.js')
    await writeFile(emptyStub, [
      "const fs = require('node:fs')",
      `fs.writeFileSync(${JSON.stringify(observedEnvPath)}, JSON.stringify({`,
      '  electron_config_cache: process.env.electron_config_cache ?? null,',
      '  ELECTRON_CACHE: process.env.ELECTRON_CACHE ?? null,',
      '}))',
      '',
    ].join('\n'))

    await prepareElectron({ projectRoot: tempRoot, baseEnv: {}, installScript: emptyStub, requireCache: false })
    const expectedCache = path.join(tempRoot, '.packaging', 'electron-cache')
    const observed = JSON.parse(await readFile(observedEnvPath, 'utf8'))
    assert.deepEqual(observed, {
      electron_config_cache: expectedCache,
      ELECTRON_CACHE: expectedCache,
    })

    // Empty cache directory must fail when requireCache is enabled.
    await assert.rejects(
      prepareElectron({ projectRoot: tempRoot, baseEnv: {}, installScript: emptyStub, requireCache: true }),
      /Electron v44\.9\.3/,
    )

    // Stale version or zero-byte archives must not satisfy requireCache.
    const staleDir = path.join(expectedCache, 'a'.repeat(64))
    await mkdir(staleDir, { recursive: true })
    await writeFile(path.join(staleDir, 'electron-v44.9.2-win32-x64.zip'), 'old-archive')
    await writeFile(path.join(staleDir, 'electron-v44.9.3-win32-x64.zip'), '')
    await assert.rejects(
      assertCachedElectronArchive(expectedCache, { projectRoot: tempRoot }),
      /Electron v44\.9\.3/,
    )

    // Writing a non-empty archive under the @electron/get hash directory satisfies requireCache.
    const populateStub = path.join(electronPkgDir, 'install-populate.js')
    await writeFile(populateStub, [
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      'const cacheRoot = process.env.electron_config_cache',
      "if (!cacheRoot) throw new Error('missing electron_config_cache')",
      "const hashDir = path.join(cacheRoot, 'b'.repeat(64))",
      'fs.mkdirSync(hashDir, { recursive: true })',
      "fs.writeFileSync(path.join(hashDir, 'electron-v44.9.3-win32-x64.zip'), 'PK\\x03\\x04verified')",
      '',
    ].join('\n'))

    await prepareElectron({ projectRoot: tempRoot, baseEnv: {}, installScript: populateStub, requireCache: true })
    const found = await findCachedElectronArchives(expectedCache, { version: '44.9.3' })
    assert.deepEqual(found, [path.join(expectedCache, 'b'.repeat(64), 'electron-v44.9.3-win32-x64.zip')])
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('installed electron/install.js and CI cache workflows agree on electron_config_cache and .packaging/electron-cache', async () => {
  const installJs = await readFile(path.join(repoRoot, 'node_modules', 'electron', 'install.js'), 'utf8')
  assert.match(installJs, /cacheRoot:\s*process\.env\.electron_config_cache\b/)

  const warmupWorkflow = await readFile(path.join(repoRoot, '.github', 'workflows', 'cache-warmup.yml'), 'utf8')
  const releaseWorkflow = await readFile(path.join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(warmupWorkflow, /run:\s*node scripts\/prepare-electron\.mjs --require-cache/)
  assert.match(warmupWorkflow, /path:\s*\.packaging\/electron-cache/)
  assert.match(releaseWorkflow, /path:\s*\.packaging\/electron-cache/)

  const macEnv = macPackagingEnvironment({}, '/repo')
  assert.equal(macEnv.ELECTRON_CACHE, path.join('/repo', '.packaging', 'electron-cache'))
  assert.equal(macEnv.electron_config_cache, path.join('/repo', '.packaging', 'electron-cache'))
})
