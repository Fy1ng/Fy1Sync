import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  packCoreUpdateBuffer,
  readAsarEmbeddedFileFromBuffer,
  unpackCoreUpdateBuffer,
} from './build-core-update.mjs'
import { buildAllPlugins, createZipBuffer } from './build-plugins.mjs'
import {
  BUNDLED_MANIFEST_SCHEMA_VERSION,
  FORBIDDEN_BUNDLED_IDS,
  FORBIDDEN_BUNDLED_SLUGS,
  expectedAsarBundledPluginPaths,
  inspectFyArchiveBuffer,
  loadBundledPluginConfig,
  stageBundledPlugins,
  verifyAsarBundledPlugins,
  verifyBundledPluginsDir,
} from './bundled-plugins.mjs'
import { assertLinuxAsarEntries, LINUX_ASAR_ENTRY } from './check-package-linux.mjs'
import { assertMacAsarEntries, MAC_ASAR_ENTRY } from './check-package-mac.mjs'

const require = createRequire(import.meta.url)
const { createPackage, createPackageFromStreams, extractFile, listPackage } = require('@electron/asar')
const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))

const EXPECTED_SEVEN_SLUGS = [
  'platform-bilibili',
  'platform-twitch',
  'platform-huya',
  'platform-douyin',
  'platform-youtube',
  'platform-douyu',
  'platform-ytdlp-generic',
]

async function buildMinimalAppTreeWithPlugins(stageDir, stagedPluginsDir) {
  await mkdir(path.join(stageDir, 'electron'), { recursive: true })
  await mkdir(path.join(stageDir, 'client', 'assets'), { recursive: true })
  await writeFile(
    path.join(stageDir, 'package.json'),
    JSON.stringify({ name: 'fy1sync', version: '0.9.2', main: 'electron/main.cjs' }, null, 2) + '\n',
    'utf8',
  )
  await writeFile(path.join(stageDir, 'electron', 'main.cjs'), 'module.exports = {}\n', 'utf8')
  await writeFile(path.join(stageDir, 'electron', 'preload.cjs'), 'module.exports = {}\n', 'utf8')
  await writeFile(path.join(stageDir, 'electron', 'login-card-preload.cjs'), 'module.exports = {}\n', 'utf8')
  await writeFile(path.join(stageDir, 'electron', 'plugin-worker.cjs'), 'module.exports = {}\n', 'utf8')
  await writeFile(path.join(stageDir, 'electron', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  await writeFile(path.join(stageDir, 'client', 'index.html'), '<!doctype html><html></html>\n', 'utf8')
  await writeFile(path.join(stageDir, 'client', 'assets', 'index-abc123.js'), 'console.log(1)\n', 'utf8')
  await writeFile(path.join(stageDir, 'client', 'assets', 'live-action-span-test01.bin'), Buffer.from('span-weights-test'))
  await cp(stagedPluginsDir, path.join(stageDir, 'plugins'), { recursive: true })
}

test('loadBundledPluginConfig validates official 7 slugs and rejects forbidden, duplicate, and traversal slugs', async () => {
  const config = loadBundledPluginConfig(repoRoot)
  assert.equal(config.schemaVersion, 1)
  assert.deepEqual(config.plugins, EXPECTED_SEVEN_SLUGS)
  assert.ok(FORBIDDEN_BUNDLED_SLUGS.has('douyu-ex-pilot'))
  assert.ok(FORBIDDEN_BUNDLED_IDS.has('fy1.douyu-ex-pilot'))

  const expectedPaths = expectedAsarBundledPluginPaths(repoRoot)
  assert.equal(expectedPaths.size, 9) // plugins + plugins/manifest.json + 7 *.fy
  assert.ok(expectedPaths.has('plugins'))
  assert.ok(expectedPaths.has('plugins/manifest.json'))
  for (const slug of EXPECTED_SEVEN_SLUGS) {
    assert.ok(expectedPaths.has(`plugins/${slug}.fy`))
  }
  assert.equal(expectedPaths.has('plugins/douyu-ex-pilot.fy'), false)

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-cfg-'))
  try {
    const cases = [
      {
        name: 'forbidden douyu-ex-pilot slug',
        payload: { schemaVersion: 1, plugins: [...EXPECTED_SEVEN_SLUGS, 'douyu-ex-pilot'] },
        pattern: /Forbidden bundled plugin slug "douyu-ex-pilot"/i,
      },
      {
        name: 'uppercase forbidden slug variant',
        payload: { schemaVersion: 1, plugins: ['Douyu-Ex-Pilot'] },
        pattern: /Forbidden bundled plugin slug/i,
      },
      {
        name: 'duplicate slug',
        payload: { schemaVersion: 1, plugins: ['platform-bilibili', 'platform-bilibili'] },
        pattern: /Duplicate bundled plugin slug/i,
      },
      {
        name: 'path traversal slug',
        payload: { schemaVersion: 1, plugins: ['../platform-bilibili'] },
        pattern: /path traversal|separators/i,
      },
      {
        name: 'invalid schemaVersion',
        payload: { schemaVersion: 2, plugins: ['platform-bilibili'] },
        pattern: /schemaVersion/i,
      },
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const cfgFile = path.join(tmpDir, `cfg-${i}.json`)
      await writeFile(cfgFile, JSON.stringify(cases[i].payload, null, 2), 'utf8')
      assert.throws(() => loadBundledPluginConfig(repoRoot, cfgFile), cases[i].pattern, cases[i].name)
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('stages all 7 official bundled plugins via real buildPlugin, packs real ASAR + core.bin, and passes strict 3-OS ASAR verification', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-7-'))
  try {
    const stagedDir = path.join(tmpDir, 'staged-plugins')
    const staged = await stageBundledPlugins({
      rootDir: repoRoot,
      outputDir: stagedDir,
    })

    // 1. Exact 7 official plugins, valid schema, bounded size, zero douyu-ex-pilot.
    assert.equal(staged.manifest.schemaVersion, BUNDLED_MANIFEST_SCHEMA_VERSION)
    assert.equal(staged.manifest.plugins.length, 7)
    assert.deepEqual(staged.manifest.plugins.map(p => p.slug), EXPECTED_SEVEN_SLUGS)
    assert.ok(staged.totalBytes > 10_000 && staged.totalBytes < 5 * 1024 * 1024, `Unexpected total bundled plugin bytes: ${staged.totalBytes}`)

    const dirNames = (await readdir(stagedDir)).sort()
    assert.deepEqual(
      dirNames,
      ['manifest.json', ...EXPECTED_SEVEN_SLUGS.map(s => `${s}.fy`)].sort(),
    )
    assert.ok(dirNames.every(name => !name.includes('douyu-ex-pilot')))

    const verifiedDir = await verifyBundledPluginsDir({ dir: stagedDir, rootDir: repoRoot })
    assert.equal(verifiedDir.manifest.plugins.length, 7)
    assert.equal(verifiedDir.totalBytes, staged.totalBytes)

    // 2. Pack real ASAR containing all 7 .fy archives + manifest.json and verify with @electron/asar.
    const appStageDir = path.join(tmpDir, 'app-stage')
    await buildMinimalAppTreeWithPlugins(appStageDir, stagedDir)
    const asarPath = path.join(tmpDir, 'app.asar')
    await createPackage(appStageDir, asarPath)

    const verifiedAsar = await verifyAsarBundledPlugins({ asarPath, rootDir: repoRoot })
    assert.equal(verifiedAsar.manifest.plugins.length, 7)
    assert.equal(verifiedAsar.totalBytes, staged.totalBytes)
    assert.deepEqual(
      verifiedAsar.manifest.plugins.map(p => p.id),
      [
        'fy1.platform-bilibili',
        'fy1.platform-twitch',
        'fy1.platform-huya',
        'fy1.platform-douyin',
        'fy1.platform-youtube',
        'fy1.platform-douyu',
        'fy1.platform-ytdlp-generic',
      ],
    )

    // 3. Verify macOS and Linux ASAR allowlists accept ONLY exact configured plugin paths (never wildcards!).
    assert.equal(MAC_ASAR_ENTRY.test('plugins/platform-bilibili.fy'), false, 'MAC_ASAR_ENTRY must not relax to wildcard plugins/*.fy')
    assert.equal(LINUX_ASAR_ENTRY.test('plugins/platform-bilibili.fy'), false, 'LINUX_ASAR_ENTRY must not relax to wildcard plugins/*.fy')

    const asarEntries = listPackage(asarPath).map(name => name.replaceAll('\\', '/').replace(/^\//, ''))
    assertMacAsarEntries(asarEntries, undefined, { rootDir: repoRoot, requireBundledPlugins: true })
    assertLinuxAsarEntries(asarEntries, undefined, { rootDir: repoRoot, requireBundledPlugins: true })
    assert.throws(() => assertMacAsarEntries([...asarEntries, 'plugins/rogue.fy'], undefined, { rootDir: repoRoot }), /Unexpected macOS ASAR entry/)
    assert.throws(() => assertLinuxAsarEntries([...asarEntries, 'plugins/rogue.fy'], undefined, { rootDir: repoRoot }), /Unexpected Linux ASAR entry/)
    assert.throws(() => assertMacAsarEntries([...asarEntries, 'plugins/douyu-ex-pilot.fy'], undefined, { rootDir: repoRoot }), /Forbidden plugin entry/)
    assert.throws(() => assertLinuxAsarEntries([...asarEntries, 'plugins/douyu-ex-pilot.fy'], undefined, { rootDir: repoRoot }), /Forbidden plugin entry/)

    // 4. Verify electron-builder config packs plugins/manifest.json + plugins/*.fy for macOS/Linux
    //    while Windows outer bootstrapper keeps zero plugins.
    const baseConfig = require('../electron-builder.config.cjs')
    const winConfig = require('../electron-builder.win.config.cjs')
    assert.ok(baseConfig.files.includes('plugins/manifest.json'))
    assert.ok(baseConfig.files.includes('plugins/*.fy'))
    assert.equal(winConfig.files.some(pattern => pattern.includes('plugins')), false)

    // 5. Pack real ASAR through packCoreUpdateBuffer + unpackCoreUpdateBuffer (64 MiB limit + round-trip!).
    const asarBytes = await readFile(asarPath)
    const runtimeBytes = Buffer.from('module.exports = { ok: true }\n', 'utf8')
    const packed = packCoreUpdateBuffer(asarBytes, runtimeBytes)
    assert.ok(packed.bytes < 64 * 1024 * 1024, `Core update buffer must stay well under 64 MiB, got ${packed.bytes}`)

    const unpacked = unpackCoreUpdateBuffer(packed.container)
    assert.ok(unpacked.asarBytes.equals(asarBytes))
    assert.ok(unpacked.networkRuntimeBytes.equals(runtimeBytes))

    // Unmodified readAsarEmbeddedFileFromBuffer still reads top-level package.json cleanly.
    const embeddedPkg = JSON.parse(readAsarEmbeddedFileFromBuffer(unpacked.asarBytes, 'package.json').toString('utf8'))
    assert.equal(embeddedPkg.name, 'fy1sync')

    // Write round-tripped ASAR to a fresh path and run full nested ASAR extraction checks!
    const roundTripAsarPath = path.join(tmpDir, 'roundtrip-core.asar')
    await writeFile(roundTripAsarPath, unpacked.asarBytes)
    const roundTripVerified = await verifyAsarBundledPlugins({ asarPath: roundTripAsarPath, rootDir: repoRoot })
    assert.equal(roundTripVerified.manifest.plugins.length, 7)
    assert.equal(roundTripVerified.totalBytes, staged.totalBytes)
    assert.deepEqual(
      JSON.parse(extractFile(roundTripAsarPath, 'plugins/manifest.json').toString('utf8')),
      staged.manifest,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('removing 1 slug from config cleanly stages & validates 6 plugins and fails against the 7-plugin config', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-6-'))
  try {
    const sixSlugs = EXPECTED_SEVEN_SLUGS.filter(slug => slug !== 'platform-douyu')
    assert.equal(sixSlugs.length, 6)

    const sixConfigPath = path.join(tmpDir, 'bundled-plugins-6.json')
    await writeFile(sixConfigPath, JSON.stringify({ schemaVersion: 1, plugins: sixSlugs }, null, 2) + '\n', 'utf8')

    const stagedDir = path.join(tmpDir, 'staged-6')
    const staged = await stageBundledPlugins({
      rootDir: repoRoot,
      outputDir: stagedDir,
      configPath: sixConfigPath,
    })
    assert.equal(staged.manifest.plugins.length, 6)
    assert.deepEqual(staged.manifest.plugins.map(p => p.slug), sixSlugs)

    const appStageDir = path.join(tmpDir, 'app-stage-6')
    await buildMinimalAppTreeWithPlugins(appStageDir, stagedDir)
    const asarPath = path.join(tmpDir, 'app-6.asar')
    await createPackage(appStageDir, asarPath)

    // Passes against the 6-slug config.
    const verified6 = await verifyAsarBundledPlugins({ asarPath, rootDir: repoRoot, configPath: sixConfigPath })
    assert.equal(verified6.manifest.plugins.length, 6)

    // Fails loudly against the default 7-slug config (missing plugins/platform-douyu.fy).
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath, rootDir: repoRoot }),
      /Missing required entry "plugins\/platform-douyu\.fy"/,
    )

    // Adding douyu-ex-pilot to a temp config fails loudly in verifyAsarBundledPlugins as well!
    const forbiddenConfigPath = path.join(tmpDir, 'bundled-plugins-forbidden.json')
    await writeFile(
      forbiddenConfigPath,
      JSON.stringify({ schemaVersion: 1, plugins: [...sixSlugs, 'douyu-ex-pilot'] }, null, 2) + '\n',
      'utf8',
    )
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath, rootDir: repoRoot, configPath: forbiddenConfigPath }),
      /Forbidden bundled plugin slug "douyu-ex-pilot"/,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('verifyAsarBundledPlugins rejects byte tampering, rogue .fy injection, unpacked folders, and forbidden ID spoofing', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-tamper-'))
  try {
    // Use a fast 1-plugin config so tamper sub-cases build and pack quickly with real buildPlugin + real ASAR.
    const singleConfigPath = path.join(tmpDir, 'bundled-1.json')
    await writeFile(
      singleConfigPath,
      JSON.stringify({ schemaVersion: 1, plugins: ['platform-bilibili'] }, null, 2) + '\n',
      'utf8',
    )
    const stagedDir = path.join(tmpDir, 'staged-1')
    await stageBundledPlugins({
      rootDir: repoRoot,
      outputDir: stagedDir,
      configPath: singleConfigPath,
    })

    // Case 1: Tamper 1 byte inside platform-bilibili.fy without updating manifest.json -> SHA-256 mismatch.
    const tamperStageDir = path.join(tmpDir, 'case-tamper-byte')
    await buildMinimalAppTreeWithPlugins(tamperStageDir, stagedDir)
    const fyPath = path.join(tamperStageDir, 'plugins', 'platform-bilibili.fy')
    const rawFy = await readFile(fyPath)
    const flipped = Buffer.from(rawFy)
    flipped[flipped.length - 1] ^= 0xff
    await writeFile(fyPath, flipped)
    const tamperAsar = path.join(tmpDir, 'case-tamper-byte.asar')
    await createPackage(tamperStageDir, tamperAsar)
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: tamperAsar, rootDir: repoRoot, configPath: singleConfigPath }),
      /SHA-256 mismatch/,
    )

    // Case 2: Sneak an extra plugins/rogue.fy into ASAR -> unexpected extra entry.
    const rogueStageDir = path.join(tmpDir, 'case-rogue-fy')
    await buildMinimalAppTreeWithPlugins(rogueStageDir, stagedDir)
    await writeFile(path.join(rogueStageDir, 'plugins', 'rogue.fy'), rawFy)
    const rogueAsar = path.join(tmpDir, 'case-rogue-fy.asar')
    await createPackage(rogueStageDir, rogueAsar)
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: rogueAsar, rootDir: repoRoot, configPath: singleConfigPath }),
      /Unexpected extra entry "plugins\/rogue\.fy"/,
    )

    // Case 3: Sneak an unpacked plugin subdirectory under plugins/ -> rejected.
    const unpackedStageDir = path.join(tmpDir, 'case-unpacked-dir')
    await buildMinimalAppTreeWithPlugins(unpackedStageDir, stagedDir)
    await mkdir(path.join(unpackedStageDir, 'plugins', 'platform-bilibili'), { recursive: true })
    await writeFile(path.join(unpackedStageDir, 'plugins', 'platform-bilibili', 'plugin.json'), '{}', 'utf8')
    const unpackedAsar = path.join(tmpDir, 'case-unpacked-dir.asar')
    await createPackage(unpackedStageDir, unpackedAsar)
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: unpackedAsar, rootDir: repoRoot, configPath: singleConfigPath }),
      /Unexpected unpacked\/nested directory/,
    )

    // Case 4: Sneak douyu-ex-pilot anywhere in ASAR (even outside plugins/) -> rejected.
    const pilotLeakStageDir = path.join(tmpDir, 'case-pilot-leak')
    await buildMinimalAppTreeWithPlugins(pilotLeakStageDir, stagedDir)
    await writeFile(path.join(pilotLeakStageDir, 'client', 'assets', 'douyu-ex-pilot.js'), 'console.log(0)\n', 'utf8')
    const pilotLeakAsar = path.join(tmpDir, 'case-pilot-leak.asar')
    await createPackage(pilotLeakStageDir, pilotLeakAsar)
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: pilotLeakAsar, rootDir: repoRoot, configPath: singleConfigPath }),
      /Forbidden plugin entry/,
    )

    // Case 5: Spoof a valid .fy archive whose internal plugin.json has forbidden id `fy1.douyu-ex-pilot`
    //         AND update manifest.json sha256/bytes to match -> rejected by forbidden ID guard.
    const spoofStageDir = path.join(tmpDir, 'case-spoof-id')
    await buildMinimalAppTreeWithPlugins(spoofStageDir, stagedDir)
    const spoofZip = createZipBuffer([
      {
        name: 'plugin.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.douyu-ex-pilot',
          name: 'Spoofed Pilot',
          version: '1.0.0',
          backend: 'backend.mjs',
        }), 'utf8'),
      },
      { name: 'backend.mjs', data: Buffer.from('export function activate() {}\n', 'utf8') },
    ])
    await writeFile(path.join(spoofStageDir, 'plugins', 'platform-bilibili.fy'), spoofZip)
    await writeFile(
      path.join(spoofStageDir, 'plugins', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            slug: 'platform-bilibili',
            id: 'fy1.douyu-ex-pilot',
            name: 'Spoofed Pilot',
            version: '1.0.0',
            file: 'platform-bilibili.fy',
            sha256: createHash('sha256').update(spoofZip).digest('hex'),
            bytes: spoofZip.length,
          },
        ],
      }, null, 2) + '\n',
      'utf8',
    )
    const spoofAsar = path.join(tmpDir, 'case-spoof-id.asar')
    await createPackage(spoofStageDir, spoofAsar)
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: spoofAsar, rootDir: repoRoot, configPath: singleConfigPath }),
      /Forbidden bundled plugin id "fy1\.douyu-ex-pilot"/,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('buildAllPlugins({ bundledOnly: true }) writes ONLY official bundled .fy archives + manifest.json without douyu-ex-pilot', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-build-bundled-only-'))
  try {
    const outRoot = path.join(tmpDir, 'dist-plugins')
    // Seed a stale douyu-ex-pilot.fy to prove --bundled-only cleans stale non-bundled artifacts.
    await mkdir(outRoot, { recursive: true })
    await writeFile(path.join(outRoot, 'douyu-ex-pilot.fy'), 'stale-pilot', 'utf8')

    const results = await buildAllPlugins({
      repoRoot,
      outRoot,
      bundledOnly: true,
    })
    assert.equal(results.length, 7)
    assert.deepEqual(results.map(r => r.dirName), EXPECTED_SEVEN_SLUGS)

    const verified = await verifyBundledPluginsDir({ dir: outRoot, rootDir: repoRoot })
    assert.equal(verified.manifest.plugins.length, 7)
    assert.ok(!verified.files.includes('douyu-ex-pilot.fy'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('verifyAsarBundledPlugins rejects ASAR symlink entries even when target has valid matching .fy bytes, and ZIP inspection rejects local/central filename mismatch', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-bundled-symlink-'))
  try {
    const singleConfigPath = path.join(tmpDir, 'bundled-single.json')
    await writeFile(singleConfigPath, JSON.stringify({ schemaVersion: 1, plugins: ['platform-bilibili'] }, null, 2), 'utf8')
    const stagedDir = path.join(tmpDir, 'staged-single')
    await stageBundledPlugins({ rootDir: repoRoot, outputDir: stagedDir, configPath: singleConfigPath })

    const manifestBytes = await readFile(path.join(stagedDir, 'manifest.json'))
    const fyBytes = await readFile(path.join(stagedDir, 'platform-bilibili.fy'))
    const fakeStat = size => ({ size, mode: 0o644 })
    const dirStat = { size: 0, mode: 0o755 }

    // 1. Real ASAR where `plugins/platform-bilibili.fy` is a symlink -> `client/assets/copy.js` (valid bytes & allowed path!).
    const symlinkAsarPath = path.join(tmpDir, 'symlink-plugin.asar')
    await createPackageFromStreams(symlinkAsarPath, [
      { type: 'directory', path: 'client', unpacked: false, stat: dirStat, streamGenerator: () => Readable.from([]) },
      { type: 'directory', path: 'client/assets', unpacked: false, stat: dirStat, streamGenerator: () => Readable.from([]) },
      { type: 'file', path: 'client/assets/copy.js', unpacked: false, stat: fakeStat(fyBytes.length), streamGenerator: () => Readable.from([fyBytes]) },
      { type: 'directory', path: 'plugins', unpacked: false, stat: dirStat, streamGenerator: () => Readable.from([]) },
      { type: 'file', path: 'plugins/manifest.json', unpacked: false, stat: fakeStat(manifestBytes.length), streamGenerator: () => Readable.from([manifestBytes]) },
      { type: 'link', path: 'plugins/platform-bilibili.fy', symlink: 'client/assets/copy.js', unpacked: false, stat: fakeStat(0), streamGenerator: () => Readable.from([]) },
    ])
    await assert.rejects(
      () => verifyAsarBundledPlugins({ asarPath: symlinkAsarPath, rootDir: repoRoot, configPath: singleConfigPath }),
      /must not be a symlink/,
    )

    // 2. ZIP archive where local file header filename differs from central directory filename -> rejected.
    const validZip = createZipBuffer([
      {
        name: 'plugin.json',
        data: Buffer.from(JSON.stringify({
          schemaVersion: 1,
          apiVersion: 1,
          id: 'fy1.platform-bilibili',
          name: 'Test',
          version: '1.0.0',
          backend: 'backend.mjs',
        }), 'utf8'),
      },
      { name: 'backend.mjs', data: Buffer.from('export function activate() {}\n', 'utf8') },
    ])
    const mismatchedZip = Buffer.from(validZip)
    // First local file header starts at offset 0; filename begins at byte 30 ("plugin.json" -> "pluxin.json").
    assert.equal(mismatchedZip.subarray(30, 41).toString('utf8'), 'plugin.json')
    mismatchedZip.write('pluxin.json', 30, 'utf8')
    assert.throws(
      () => inspectFyArchiveBuffer(mismatchedZip, 'mismatch.fy'),
      /mismatches central directory/,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
