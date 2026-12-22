import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { crc32, inflateRawSync } from 'node:zlib'
import { buildPilotPlugin } from './build-pilot-plugin.mjs'
import {
  buildAllPlugins,
  buildPlugin,
  discoverPlugins,
  verifyBundleIsolation,
} from './build-plugins.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))

/** Minimal ZIP reader mirroring `electron/plugins/zipExtract.ts` checks (EOCD, CD, local headers, CRC32). */
function readVerifiedZipEntries(archive) {
  assert.ok(Buffer.isBuffer(archive) && archive.length >= 22, 'archive must be a valid ZIP buffer')
  let eocdOffset = -1
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 22 - 65535); i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50 && i + 22 + archive.readUInt16LE(i + 20) === archive.length) {
      eocdOffset = i
      break
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD header not found')
  const count = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)
  assert.ok(cdOffset + cdSize <= eocdOffset, 'ZIP central directory out of bounds')

  const entries = new Map()
  let cursor = cdOffset
  for (let i = 0; i < count; i += 1) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50, 'invalid CD signature')
    const method = archive.readUInt16LE(cursor + 10)
    const expectedCrc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    assert.equal(archive.readUInt32LE(localOffset), 0x04034b50, `invalid local header for ${name}`)
    const localNameLen = archive.readUInt16LE(localOffset + 26)
    const localExtraLen = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const slice = archive.subarray(dataStart, dataStart + compressedSize)
    const content = method === 0 ? slice : inflateRawSync(slice)
    assert.equal(content.length, uncompressedSize, `size mismatch for ${name}`)
    assert.equal((crc32(content) >>> 0), expectedCrc, `CRC32 mismatch for ${name}`)
    entries.set(name, content)
  }
  return entries
}

test('builds a backend-only platform plugin without frontend/styles and produces a valid runnable .fy archive', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-plugin-backend-only-'))
  try {
    const pluginSrcDir = path.join(tmpDir, 'mocktv-platform')
    await mkdir(path.join(pluginSrcDir, 'src', 'backend'), { recursive: true })

    const manifest = {
      schemaVersion: 1,
      apiVersion: 1,
      id: 'fy1.mocktv-platform',
      name: 'MockTV 平台插件',
      version: '1.0.0',
      description: '纯后端平台测试插件',
      backend: 'backend.mjs',
      platforms: [
        {
          id: 'mocktv',
          label: 'MockTV',
          domains: ['live.mocktv.example', '*.mocktv.example'],
          mediaHosts: ['*.cdn.mocktv.example'],
          capabilities: ['stream', 'danmaku'],
          supportsRoomId: false,
        },
      ],
    }
    await writeFile(path.join(pluginSrcDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')

    const sdkRel = path.relative(path.join(pluginSrcDir, 'src', 'backend'), path.join(repoRoot, 'packages', 'plugin-sdk')).replace(/\\/g, '/')
    await writeFile(
      path.join(pluginSrcDir, 'src', 'backend', 'index.ts'),
      [
        `import { createHash } from 'node:crypto'`,
        `import type { PluginBackendContext } from '${sdkRel}'`,
        `export function activate(ctx: PluginBackendContext): void {`,
        `  ctx.platform?.register({`,
        `    id: 'mocktv',`,
        `    label: 'MockTV',`,
        `    domains: ['live.mocktv.example', '*.mocktv.example'],`,
        `    capabilities: ['stream', 'danmaku'],`,
        `    async resolveStream(req) {`,
        `      const digest = createHash('sha256').update(req.input).digest('hex').slice(0, 8)`,
        `      return { ok: true, stream: { platform: 'mocktv', url: 'https://cdn.mocktv.example/' + digest + '.m3u8', kind: 'hls', label: 'MockTV ' + digest, channel: digest, requiresProxy: true } }`,
        `    },`,
        `  })`,
        `}`,
      ].join('\n') + '\n',
      'utf8',
    )

    const outDir = path.join(tmpDir, 'out', 'mocktv-platform')
    const archivePath = path.join(tmpDir, 'out', 'mocktv-platform.fy')
    const result = await buildPlugin({ pluginSrcDir, outDir, archivePath, repoRoot })

    assert.equal(result.id, 'fy1.mocktv-platform')
    assert.deepEqual(result.files, ['backend.mjs', 'plugin.json'])
    await verifyBundleIsolation(outDir, manifest)

    const zipEntries = readVerifiedZipEntries(await readFile(archivePath))
    assert.deepEqual([...zipEntries.keys()].sort(), ['backend.mjs', 'plugin.json'])
    const packedManifest = JSON.parse(zipEntries.get('plugin.json').toString('utf8'))
    assert.equal(packedManifest.id, 'fy1.mocktv-platform')
    assert.equal(packedManifest.backend, 'backend.mjs')
    assert.equal(packedManifest.frontend, undefined)
    assert.equal(packedManifest.platforms[0].id, 'mocktv')

    // Dynamically import the bundled backend.mjs in Node to confirm it runs cleanly.
    const mod = await import(pathToFileURL(path.join(outDir, 'backend.mjs')).href)
    assert.equal(typeof mod.activate, 'function')
    const registered = []
    mod.activate({
      platform: {
        register(provider) {
          registered.push(provider)
          return () => {}
        },
      },
    })
    assert.equal(registered.length, 1)
    assert.equal(registered[0].id, 'mocktv')
    const streamRes = await registered[0].resolveStream({ input: 'https://live.mocktv.example/room99', platform: 'mocktv' })
    assert.equal(streamRes.ok, true)
    assert.equal(streamRes.stream.platform, 'mocktv')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('copies declared static styles when a plugin has no frontend bundle', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-plugin-static-css-'))
  try {
    const pluginSrcDir = path.join(tmpDir, 'theme-only')
    await mkdir(pluginSrcDir, { recursive: true })
    await writeFile(
      path.join(pluginSrcDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'fy1.theme-only',
        name: 'Theme Only',
        version: '1.0.0',
        styles: ['theme.css'],
      }),
      'utf8',
    )
    await writeFile(path.join(pluginSrcDir, 'theme.css'), '.test-theme { color: red; }\n', 'utf8')

    const outDir = path.join(tmpDir, 'out', 'theme-only')
    const archivePath = path.join(tmpDir, 'out', 'theme-only.fy')
    const result = await buildPlugin({ pluginSrcDir, outDir, archivePath, repoRoot })
    assert.deepEqual(result.files, ['plugin.json', 'theme.css'])
    const zipEntries = readVerifiedZipEntries(await readFile(archivePath))
    assert.equal(zipEntries.get('theme.css').toString('utf8'), '.test-theme { color: red; }\n')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('build-time boundary guard rejects plugins importing core server/electron/src modules', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-plugin-boundary-'))
  try {
    // 1. Simulated core tree where `../../server/platforms/bilibili` exists on disk (proves guard fails, not ENOENT).
    await mkdir(path.join(tmpDir, 'server', 'platforms'), { recursive: true })
    await writeFile(path.join(tmpDir, 'server', 'platforms', 'bilibili.ts'), 'export const leaked = 42\n', 'utf8')

    const badRelativeDir = path.join(tmpDir, 'plugins', 'bad-relative')
    await mkdir(path.join(badRelativeDir, 'src', 'backend'), { recursive: true })
    await writeFile(
      path.join(badRelativeDir, 'plugin.json'),
      JSON.stringify({ schemaVersion: 1, id: 'fy1.bad-relative', name: 'Bad Relative', version: '1.0.0', backend: 'backend.mjs' }),
      'utf8',
    )
    // Put an intermediate helper at plugin root so `../../server/platforms/bilibili` resolves to `<tmpDir>/server/platforms/bilibili.ts`.
    await writeFile(
      path.join(badRelativeDir, 'helper.ts'),
      `import { leaked } from '../../server/platforms/bilibili'\nexport const value = leaked\n`,
      'utf8',
    )
    await writeFile(
      path.join(badRelativeDir, 'src', 'backend', 'index.ts'),
      `import { value } from '../../helper'\nexport function activate() { return value }\n`,
      'utf8',
    )

    await assert.rejects(
      () => buildPlugin({
        pluginSrcDir: badRelativeDir,
        outDir: path.join(tmpDir, 'out', 'bad-relative'),
        archivePath: path.join(tmpDir, 'out', 'bad-relative.fy'),
        repoRoot: tmpDir,
      }),
      /boundary violation/i,
    )

    // 2. Importing real repo `server/platforms/types` from a plugin must also fail.
    const badRepoCoreDir = path.join(tmpDir, 'bad-repo-core')
    await mkdir(path.join(badRepoCoreDir, 'src', 'backend'), { recursive: true })
    await writeFile(
      path.join(badRepoCoreDir, 'plugin.json'),
      JSON.stringify({ schemaVersion: 1, id: 'fy1.bad-repo-core', name: 'Bad Repo Core', version: '1.0.0', backend: 'backend.mjs' }),
      'utf8',
    )
    const coreRel = path.relative(
      path.join(badRepoCoreDir, 'src', 'backend'),
      path.join(repoRoot, 'server', 'platforms', 'types.ts'),
    ).replace(/\\/g, '/')
    await writeFile(
      path.join(badRepoCoreDir, 'src', 'backend', 'index.ts'),
      `import { BUILTIN_PLATFORM_KINDS } from '${coreRel}'\nexport function activate() { return BUILTIN_PLATFORM_KINDS.size }\n`,
      'utf8',
    )
    await assert.rejects(
      () => buildPlugin({
        pluginSrcDir: badRepoCoreDir,
        outDir: path.join(tmpDir, 'out', 'bad-repo-core'),
        archivePath: path.join(tmpDir, 'out', 'bad-repo-core.fy'),
        repoRoot,
      }),
      /boundary violation.*server\//i,
    )

    // 3. Importing `electron` bare package must fail.
    const badElectronDir = path.join(tmpDir, 'bad-electron')
    await mkdir(path.join(badElectronDir, 'src', 'backend'), { recursive: true })
    await writeFile(
      path.join(badElectronDir, 'plugin.json'),
      JSON.stringify({ schemaVersion: 1, id: 'fy1.bad-electron', name: 'Bad Electron', version: '1.0.0', backend: 'backend.mjs' }),
      'utf8',
    )
    await writeFile(
      path.join(badElectronDir, 'src', 'backend', 'index.ts'),
      `import { app } from 'electron'\nexport function activate() { return app }\n`,
      'utf8',
    )
    await assert.rejects(
      () => buildPlugin({
        pluginSrcDir: badElectronDir,
        outDir: path.join(tmpDir, 'out', 'bad-electron'),
        archivePath: path.join(tmpDir, 'out', 'bad-electron.fy'),
        repoRoot,
      }),
      /boundary violation/i,
    )

    // 4. Frontend plugin importing Node builtin (`node:fs`) must fail.
    const badFrontendDir = path.join(tmpDir, 'bad-frontend')
    await mkdir(path.join(badFrontendDir, 'src', 'frontend'), { recursive: true })
    await writeFile(
      path.join(badFrontendDir, 'plugin.json'),
      JSON.stringify({ schemaVersion: 1, id: 'fy1.bad-frontend', name: 'Bad Frontend', version: '1.0.0', frontend: 'frontend.mjs' }),
      'utf8',
    )
    await writeFile(
      path.join(badFrontendDir, 'src', 'frontend', 'index.ts'),
      `import { readFileSync } from 'node:fs'\nexport function activate() { return readFileSync }\n`,
      'utf8',
    )
    await assert.rejects(
      () => buildPlugin({
        pluginSrcDir: badFrontendDir,
        outDir: path.join(tmpDir, 'out', 'bad-frontend'),
        archivePath: path.join(tmpDir, 'out', 'bad-frontend.fy'),
        repoRoot,
      }),
      /boundary violation/i,
    )
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('verifyBundleIsolation rejects leaked bare backend imports and external frontend imports', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-plugin-isolation-'))
  try {
    const backendBadDir = path.join(tmpDir, 'backend-bad')
    await mkdir(backendBadDir, { recursive: true })
    const backendManifest = { schemaVersion: 1, id: 'fy1.b', name: 'B', version: '1.0.0', backend: 'backend.mjs' }
    await writeFile(path.join(backendBadDir, 'plugin.json'), JSON.stringify(backendManifest), 'utf8')
    await writeFile(path.join(backendBadDir, 'backend.mjs'), `import { something } from 'some-pkg'\nexport function activate() { return something }\n`, 'utf8')
    await assert.rejects(() => verifyBundleIsolation(backendBadDir, backendManifest), /must only import node:\* builtins/)

    const frontendBadDir = path.join(tmpDir, 'frontend-bad')
    await mkdir(frontendBadDir, { recursive: true })
    const frontendManifest = { schemaVersion: 1, id: 'fy1.f', name: 'F', version: '1.0.0', frontend: 'frontend.mjs' }
    await writeFile(path.join(frontendBadDir, 'plugin.json'), JSON.stringify(frontendManifest), 'utf8')
    await writeFile(path.join(frontendBadDir, 'frontend.mjs'), `import React from 'react'\nexport function activate() { return React }\n`, 'utf8')
    await assert.rejects(() => verifyBundleIsolation(frontendBadDir, frontendManifest), /zero external ESM imports/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('discovers and builds douyu-ex-pilot with exact expected archive entries and backwards-compatible wrapper', async () => {
  const discovered = await discoverPlugins(path.join(repoRoot, 'plugins'))
  assert.ok(discovered.some(item => item.dirName === 'douyu-ex-pilot' && item.manifest.id === 'fy1.douyu-ex-pilot'))

  const results = await buildAllPlugins({ repoRoot, pluginFilter: 'douyu-ex-pilot' })
  assert.equal(results.length, 1)
  const pilot = results[0]
  assert.equal(pilot.dirName, 'douyu-ex-pilot')
  assert.equal(pilot.archivePath, path.join(repoRoot, 'dist', 'plugins', 'douyu-ex-pilot.fy'))
  assert.deepEqual(pilot.files, ['backend.mjs', 'frontend.mjs', 'plugin.json', 'styles.css'])

  const zipEntries = readVerifiedZipEntries(await readFile(pilot.archivePath))
  assert.deepEqual([...zipEntries.keys()].sort(), ['backend.mjs', 'frontend.mjs', 'plugin.json', 'styles.css'])

  // Backwards-compatible buildPilotPlugin wrapper into a temp output directory also works.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-pilot-compat-'))
  try {
    const compat = await buildPilotPlugin({
      outDir: path.join(tmpDir, 'douyu-ex-pilot'),
      archivePath: path.join(tmpDir, 'douyu-ex-pilot.fy'),
    })
    assert.deepEqual(compat.files, ['backend.mjs', 'frontend.mjs', 'plugin.json', 'styles.css'])
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
