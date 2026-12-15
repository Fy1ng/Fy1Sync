import assert from 'node:assert/strict'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { crc32 } from 'node:zlib'
import { packCoreUpdateBuffer } from './build-core-update.mjs'
import { generateOnlineUpdateKeys, isMacSystemRootLink, loadOnlineUpdateValidators } from './online-update-release.mjs'
import { prepareAppUpdateBranch, probeDownloadMirror, sanitizeReleaseNotes } from './publish-app-update.mjs'

const require = createRequire(import.meta.url)
const { createPackage } = require('@electron/asar')

let tempRoot
let validators

before(async () => {
  tempRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), 'fy1sync-publish-app-update-'))
  validators = await loadOnlineUpdateValidators(path.join(tempRoot, 'validators'))
})

after(async () => {
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

async function createFakeInstaller(dir, name = 'Fy1Sync-0.6.0-win-x64-nsis.exe', size = 1024 * 64) {
  const filePath = path.join(dir, name)
  const bytes = Buffer.alloc(size, 0x55)
  bytes.write('MZ', 0)
  bytes.writeUInt32LE(128, 60)
  bytes.write('PE\0\0', 128)
  await writeFile(filePath, bytes)
  return { filePath, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function signWireCatalog(wireCatalog, privateKeyPem) {
  const payload = Buffer.from(JSON.stringify(wireCatalog))
  const envelope = {
    payload: payload.toString('base64'),
    signature: sign(null, payload, createPrivateKey(privateKeyPem)).toString('base64'),
  }
  const historyName = `${wireCatalog.revision}-${createHash('sha256').update(payload).digest('hex')}.json`
  return { envelope, historyName }
}

test('recognizes only macOS system root links to ordinary private directories', async () => {
  const directory = { isDirectory: () => true, isSymbolicLink: () => false }
  const file = { isDirectory: () => false, isSymbolicLink: () => false }
  const symlink = { isDirectory: () => false, isSymbolicLink: () => true }
  const stubFs = (link, targetInfo = directory, parentInfo = directory) => ({
    readlink: async () => link,
    lstat: async candidate => candidate === '/private' ? parentInfo : targetInfo,
  })

  for (const name of ['var', 'tmp', 'etc']) {
    for (const link of [`private/${name}`, `/private/${name}`]) {
      assert.equal(await isMacSystemRootLink(`/${name}`, 0, 'darwin', stubFs(link)), true)
    }
  }
  for (const [cursor, index, platform, link] of [
    ['/var', 0, 'linux', 'private/var'],
    ['/tmp', 1, 'darwin', 'private/tmp'],
    ['/somewhere/var', 0, 'darwin', 'private/var'],
    ['/home', 0, 'darwin', 'private/home'],
    ['/var', 0, 'darwin', '/elsewhere/var'],
    ['/var', 0, 'darwin', '/private/tmp'],
    ['/var', 0, 'darwin', '../private/var'],
  ]) {
    assert.equal(await isMacSystemRootLink(cursor, index, platform, stubFs(link)), false)
  }
  assert.equal(await isMacSystemRootLink('/var', 0, 'darwin', stubFs('private/var', file)), false)
  assert.equal(await isMacSystemRootLink('/var', 0, 'darwin', stubFs('private/var', symlink)), false)
  assert.equal(await isMacSystemRootLink('/var', 0, 'darwin', stubFs('private/var', directory, symlink)), false)
})

test('sanitizeReleaseNotes strips download table, control chars, and bounds length', () => {
  const raw = [
    '# Fy1Sync 0.6.0',
    '',
    '## 更新内容',
    '',
    `- 优化更新\u0007\u202e体验\n- ${'a'.repeat(9000)}`,
    '',
    '## 下载选择',
    '',
    '| 系统 | 安装包 |',
    '| --- | --- |',
    '| Windows | win-x64-nsis.exe |',
    '',
    '升级前请退出旧进程。',
  ].join('\n')

  const sanitized = sanitizeReleaseNotes(raw)
  assert.ok(!sanitized.includes('win-x64-nsis.exe'))
  assert.ok(!sanitized.includes('\u0007'))
  assert.ok(!sanitized.includes('\u202e'))
  assert.ok(sanitized.includes('## 更新内容'))
  assert.ok(sanitized.length <= 8192)
  assert.ok(sanitized.endsWith('...'))
})

test('probeDownloadMirror follows allowed redirects, records origins, and rejects mismatches', async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'manual')
    assert.equal(init.headers.Range, 'bytes=0-0')
    if (url === 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://release-assets.githubusercontent.com/assets/setup.exe' },
      })
    }
    if (url === 'https://release-assets.githubusercontent.com/assets/setup.exe') {
      return new Response(new Uint8Array([0x4d]), {
        status: 206,
        headers: { 'content-range': 'bytes 0-0/65536', 'content-length': '1' },
      })
    }
    if (url === 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.net/setup.exe' },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const ok = await probeDownloadMirror({
    url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe',
    expectedBytes: 65536,
    allowedHostSuffixes: ['github.com', 'githubusercontent.com'],
    fetchImpl,
    retries: 1,
  })
  assert.deepEqual(ok, {
    ok: true,
    url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe',
    redirectOrigins: ['https://release-assets.githubusercontent.com'],
    bytes: 65536,
  })

  const wrongSize = await probeDownloadMirror({
    url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe',
    expectedBytes: 12345,
    allowedHostSuffixes: ['github.com', 'githubusercontent.com'],
    fetchImpl,
    retries: 1,
  })
  assert.equal(wrongSize.ok, false)
  assert.match(wrongSize.reason, /Size mismatch/)

  const badRedirect = await probeDownloadMirror({
    url: 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe',
    expectedBytes: 65536,
    allowedHostSuffixes: ['gitcode.com'],
    fetchImpl,
    retries: 1,
  })
  assert.equal(badRedirect.ok, false)
  assert.match(badRedirect.reason, /Disallowed host/)

  const timedOut = await probeDownloadMirror({
    url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/setup.exe',
    expectedBytes: 65536,
    allowedHostSuffixes: ['github.com', 'githubusercontent.com'],
    requestTimeoutMs: 25,
    retries: 1,
    retryDelayMs: 0,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      const socketHold = setTimeout(() => reject(new Error('socket hold expired')), 2000)
      init.signal.addEventListener('abort', () => {
        clearTimeout(socketHold)
        reject(init.signal.reason)
      }, { once: true })
    }),
  })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.reason, /aborted|timeout/i)
})

test('prepareAppUpdateBranch publishes dual manifests, enforces full history on fast & slow paths, withdraws legacy frontend, and preserves existing history bytes', async () => {
  const work = await mkdtemp(path.join(tempRoot, 'case-'))
  const keyDir = path.join(work, 'keys')
  const keys = await generateOnlineUpdateKeys(keyDir)
  const privateKeyPem = await readFile(keys.privatePath, 'utf8')
  const sourceDir = path.join(work, 'config')
  await mkdir(sourceDir)
  const sourcePath = path.join(sourceDir, 'source.json')
  const source = {
    mirrors: [
      { id: 'github', manifestUrl: 'https://raw.githubusercontent.com/Fy1ng/Fy1Sync/refs/heads/app-updates/manifest.txt' },
      { id: 'gitcode', manifestUrl: 'https://raw.gitcode.com/Fy1ng/Fy1Sync/raw/app-updates/manifest.txt' },
    ],
    publicKey: keys.publicKey,
  }
  await writeFile(sourcePath, JSON.stringify(source))

  const notes060 = path.join(work, '0.6.0.md')
  await writeFile(notes060, '# Fy1Sync 0.6.0\n\n## 更新内容\n\n- 首个签名应用清单')
  const installer060 = await createFakeInstaller(work, 'Fy1Sync-0.6.0-win-x64-nsis.exe', 70_000)
  const notes070 = path.join(work, '0.7.0.md')
  await writeFile(notes070, '# Fy1Sync 0.7.0\n\n## 更新内容\n\n- 双镜像完整发布')
  const installer070 = await createFakeInstaller(work, 'Fy1Sync-0.7.0-win-x64-nsis.exe', 72_000)
  const notes080 = path.join(work, '0.8.0.md')
  await writeFile(notes080, '# Fy1Sync 0.8.0\n\n## 更新内容\n\n- 升版发布')
  const installer080 = await createFakeInstaller(work, 'Fy1Sync-0.8.0-win-x64-nsis.exe', 74_000)
  const branchDir = path.join(work, 'branch')

  let gitcodeAvailable = false
  const fetchImpl = async url => {
    const map = {
      'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/Fy1Sync-0.6.0-win-x64-nsis.exe': ['https://release-assets.githubusercontent.com/a.exe', 70_000],
      'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/Fy1Sync-0.6.0-win-x64-nsis.exe': gitcodeAvailable ? ['https://file-cdn.gitcode.com/a.exe', 70_000] : null,
      'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe': ['https://release-assets.githubusercontent.com/b.exe', 72_000],
      'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe': ['https://file-cdn.gitcode.com/b.exe', 72_000],
      'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.8.0/Fy1Sync-0.8.0-win-x64-nsis.exe': ['https://release-assets.githubusercontent.com/c.exe', 74_000],
      'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.8.0/Fy1Sync-0.8.0-win-x64-nsis.exe': ['https://file-cdn.gitcode.com/c.exe', 74_000],
    }
    if (url in map) {
      const target = map[url]
      return target ? new Response(null, { status: 302, headers: { location: target[0] } }) : new Response('Unauthorized', { status: 401 })
    }
    const sizes = {
      'https://release-assets.githubusercontent.com/a.exe': 70_000,
      'https://file-cdn.gitcode.com/a.exe': 70_000,
      'https://release-assets.githubusercontent.com/b.exe': 72_000,
      'https://file-cdn.gitcode.com/b.exe': 72_000,
      'https://release-assets.githubusercontent.com/c.exe': 74_000,
      'https://file-cdn.gitcode.com/c.exe': 74_000,
    }
    if (url in sizes) {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': `bytes 0-0/${sizes[url]}` } })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  // 1. Missing GitCode fails when requireGitcode is true
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir, requireGitcode: true, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  }), /GitCode 安装包直链校验失败/)

  // 2. Initial publish succeeds with GitHub only and writes byte-identical manifest.txt & manifest.json with frontend: null
  const first = await prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(first.changed, true)
  assert.equal(first.catalogRevision, 1)
  assert.deepEqual(first.includedMirrors, ['github'])
  assert.deepEqual((await readdir(branchDir)).sort(), ['README.md', 'history', 'manifest.json', 'manifest.txt'])
  const manifestJsonRaw = await readFile(path.join(branchDir, 'manifest.json'), 'utf8')
  const manifestTxtRaw = await readFile(path.join(branchDir, 'manifest.txt'), 'utf8')
  assert.equal(manifestTxtRaw, manifestJsonRaw)
  const wire1 = JSON.parse(Buffer.from(JSON.parse(manifestTxtRaw).payload, 'base64').toString('utf8'))
  assert.equal(wire1.frontend, null)

  // 3. Re-run is idempotent and backfills missing alias without bumping revision
  const rerun = await prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(rerun.changed, false)
  assert.equal(rerun.catalogRevision, 1)

  for (const name of ['manifest.txt', 'manifest.json']) {
    const missing = path.join(branchDir, name)
    await rm(missing)
    const backfilled = await prepareAppUpdateBranch({
      version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
      branchDir, fetchImpl, retries: 1, retryDelayMs: 0, validators,
    })
    assert.equal(backfilled.changed, true)
    assert.equal(backfilled.catalogRevision, 1)
    assert.equal(await readFile(missing, 'utf8'), manifestJsonRaw)
  }

  // 4. Existing CRLF / compact JSON history file bytes are preserved intact across subsequent publish
  const historyDir = path.join(branchDir, 'history')
  const [firstHistoryName] = await readdir(historyDir)
  const firstHistoryPath = path.join(historyDir, firstHistoryName)
  const firstHistoryCompactCrlf = `${JSON.stringify(JSON.parse(await readFile(firstHistoryPath, 'utf8')))}\r\n`
  await writeFile(firstHistoryPath, firstHistoryCompactCrlf, 'utf8')

  gitcodeAvailable = true
  const second = await prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(second.changed, true)
  assert.equal(second.catalogRevision, 2)
  assert.equal(await readFile(firstHistoryPath, 'utf8'), firstHistoryCompactCrlf)

  // 5. Fast path MUST reject alias backfill if history/ has a same-revision payload conflict
  const conflict = signWireCatalog({
    kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 2, frontend: null, application: null,
  }, privateKeyPem)
  const conflictPath = path.join(historyDir, conflict.historyName)
  await writeFile(conflictPath, JSON.stringify(conflict.envelope), 'utf8')
  await rm(path.join(branchDir, 'manifest.json'))
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  }), /同版本不同签名/)
  assert.equal((await readdir(branchDir)).includes('manifest.json'), false)
  await rm(conflictPath)

  // 6. History-only branch (both manifest.json and manifest.txt missing) still rejects downgrades and withdrawn reuse
  const historyOnlyBranch = path.join(work, 'history-only-branch')
  await mkdir(path.join(historyOnlyBranch, 'history'), { recursive: true })
  const withdrawnRev3 = signWireCatalog({
    kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 3, frontend: null, application: null,
  }, privateKeyPem)
  for (const name of await readdir(historyDir)) {
    await writeFile(path.join(historyOnlyBranch, 'history', name), await readFile(path.join(historyDir, name)))
  }
  await writeFile(path.join(historyOnlyBranch, 'history', withdrawnRev3.historyName), JSON.stringify(withdrawnRev3.envelope))
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir: historyOnlyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  }), /提高应用版本/)
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: historyOnlyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  }), /提高应用版本/)

  // 7. Same-version legacy frontend withdrawal:
  //    a) Canonical mirror key order (`gitcode`, `github`) bypasses fast path, signs rev+1 with `frontend: null`, and second run is idempotent.
  const canonicalLegacyBranch = path.join(work, 'legacy-canonical')
  await mkdir(path.join(canonicalLegacyBranch, 'history'), { recursive: true })
  const canonicalLegacy = signWireCatalog({
    application: {
      arch: 'x64',
      bytes: installer070.bytes.length,
      downloads: {
        gitcode: { redirectOrigins: ['https://file-cdn.gitcode.com'], url: 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe' },
        github: { redirectOrigins: ['https://release-assets.githubusercontent.com'], url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe' },
      },
      notes: sanitizeReleaseNotes(await readFile(notes070, 'utf8')),
      platform: 'win32',
      sha256: installer070.sha256,
      version: '0.7.0',
    },
    frontend: { revision: 5, version: '0.7.0+ui.5' },
    kind: 'fy1sync-update-catalog',
    revision: 1,
    schemaVersion: 1,
  }, privateKeyPem)
  await writeFile(path.join(canonicalLegacyBranch, 'manifest.txt'), JSON.stringify(canonicalLegacy.envelope))
  await writeFile(path.join(canonicalLegacyBranch, 'history', canonicalLegacy.historyName), JSON.stringify(canonicalLegacy.envelope))

  const withdrawnFrontend = await prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: canonicalLegacyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(withdrawnFrontend.changed, true)
  assert.equal(withdrawnFrontend.catalogRevision, 2)
  assert.equal(withdrawnFrontend.catalog.hasLegacyFrontend, false)
  assert.equal(await readFile(path.join(canonicalLegacyBranch, 'manifest.json'), 'utf8'), await readFile(path.join(canonicalLegacyBranch, 'manifest.txt'), 'utf8'))
  const rerunAfterWithdraw = await prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: canonicalLegacyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(rerunAfterWithdraw.changed, false)
  assert.equal(rerunAfterWithdraw.catalogRevision, 2)

  //    b) Non-canonical mirror key order (`github`, `gitcode`) rejects same-version re-sign and recovers cleanly on version bump.
  const nonCanonicalLegacyBranch = path.join(work, 'legacy-non-canonical')
  await mkdir(path.join(nonCanonicalLegacyBranch, 'history'), { recursive: true })
  const nonCanonicalLegacy = signWireCatalog({
    kind: 'fy1sync-update-catalog',
    schemaVersion: 1,
    revision: 1,
    frontend: { revision: 5, version: '0.7.0+ui.5' },
    application: {
      version: '0.7.0',
      platform: 'win32',
      arch: 'x64',
      sha256: installer070.sha256,
      bytes: installer070.bytes.length,
      notes: sanitizeReleaseNotes(await readFile(notes070, 'utf8')),
      downloads: {
        github: { url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe', redirectOrigins: ['https://release-assets.githubusercontent.com'] },
        gitcode: { url: 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe', redirectOrigins: ['https://file-cdn.gitcode.com'] },
      },
    },
  }, privateKeyPem)
  await writeFile(path.join(nonCanonicalLegacyBranch, 'manifest.json'), JSON.stringify(nonCanonicalLegacy.envelope))
  await writeFile(path.join(nonCanonicalLegacyBranch, 'manifest.txt'), JSON.stringify(nonCanonicalLegacy.envelope))
  await writeFile(path.join(nonCanonicalLegacyBranch, 'history', nonCanonicalLegacy.historyName), JSON.stringify(nonCanonicalLegacy.envelope))

  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: nonCanonicalLegacyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  }), /提高应用版本/)

  const bumpedAfterNonCanonical = await prepareAppUpdateBranch({
    version: '0.8.0', installerPath: installer080.filePath, notesPath: notes080, sourcePath, privateKeyPem,
    branchDir: nonCanonicalLegacyBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(bumpedAfterNonCanonical.changed, true)
  assert.equal(bumpedAfterNonCanonical.catalogRevision, 2)
  assert.equal(bumpedAfterNonCanonical.catalog.hasLegacyFrontend, false)
  assert.equal(bumpedAfterNonCanonical.catalog.application?.version, '0.8.0')

  // 8. History byte-cap boundary accounts for actual preserved on-disk bytes (e.g. extra whitespace)
  const capBranch = path.join(work, 'history-cap-branch')
  await prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir: capBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  const capHistoryDir = path.join(capBranch, 'history')
  const [capFirstName] = await readdir(capHistoryDir)
  const capFirstPath = path.join(capHistoryDir, capFirstName)
  const capFirstRaw = JSON.parse(await readFile(capFirstPath, 'utf8'))
  // Pad existing history file with legitimate JSON whitespace so preserved on-disk size exceeds formatted size.
  const paddedFirst = `${JSON.stringify(capFirstRaw, null, 2)}${' '.repeat(4096)}\r\n`
  await writeFile(capFirstPath, paddedFirst, 'utf8')
  const paddedLen = Buffer.byteLength(paddedFirst)
  // Pick a cap that fits the reformatted size of both entries, but NOT paddedFirst + new entry.
  const formattedLen = Buffer.byteLength(`${JSON.stringify(capFirstRaw, null, 2)}\n`)
  const tightCap = Math.max(paddedLen + 100, formattedLen * 2 + 256)
  assert.ok(tightCap < paddedLen + formattedLen, 'test cap must fall between reformatted sum and actual preserved+new sum')
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: capBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators, maxHistoryBytes: tightCap,
  }), /上限/)
  assert.deepEqual(await readdir(capHistoryDir), [capFirstName])
  assert.equal(await readFile(capFirstPath, 'utf8'), paddedFirst)

  // 9. Interrupted history temp write leaves branch history clean, verifiable, and retryable
  const retryBranch = path.join(work, 'history-retry-branch')
  await prepareAppUpdateBranch({
    version: '0.6.0', installerPath: installer060.filePath, notesPath: notes060, sourcePath, privateKeyPem,
    branchDir: retryBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  const retryHistoryDir = path.join(retryBranch, 'history')
  const historyBeforeFail = await readdir(retryHistoryDir)
  const manifestBeforeFail = await readFile(path.join(retryBranch, 'manifest.txt'), 'utf8')
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: retryBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
    writeHistoryTempFile: async (tempPath, bytes) => {
      // Simulate partial/truncated write failure outside history/.
      await writeFile(tempPath, bytes.subarray(0, 16))
      throw new Error('simulated ENOSPC during history write')
    },
  }), /simulated ENOSPC/)
  // No partial/tmp file left in history/ or branch root, and old manifest remains untouched.
  assert.deepEqual(await readdir(retryHistoryDir), historyBeforeFail)
  assert.equal((await readdir(retryBranch)).some(name => name.endsWith('.tmp')), false)
  assert.equal(await readFile(path.join(retryBranch, 'manifest.txt'), 'utf8'), manifestBeforeFail)
  // Retrying succeeds cleanly on the next run.
  const retried = await prepareAppUpdateBranch({
    version: '0.7.0', installerPath: installer070.filePath, notesPath: notes070, sourcePath, privateKeyPem,
    branchDir: retryBranch, fetchImpl, retries: 1, retryDelayMs: 0, validators,
  })
  assert.equal(retried.changed, true)
  assert.equal(retried.catalogRevision, 2)
  assert.equal((await readdir(retryHistoryDir)).length, 2)
})

function buildStoredZip(files) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const sum = crc32(payload)
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(sum >>> 0, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(payload.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, payload)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(sum >>> 0, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(payload.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centralParts.push(central)
    offset += local.length + payload.length
  }
  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(centralParts.length, 8)
  eocd.writeUInt16LE(centralParts.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralDir, eocd])
}

test('prepareAppUpdateBranch publishes dual v1 + v2 manifests with verified core.bin, idempotency, and core withdrawal rules', async () => {
  const work = await mkdtemp(path.join(tempRoot, 'v2-case-'))
  const keys = await generateOnlineUpdateKeys(path.join(work, 'keys'))
  const privateKeyPem = await readFile(keys.privatePath, 'utf8')
  const sourcePath = path.join(work, 'config', 'source.json')
  await mkdir(path.dirname(sourcePath), { recursive: true })
  await writeFile(sourcePath, JSON.stringify({
    mirrors: [
      { id: 'github', manifestUrl: 'https://raw.githubusercontent.com/Fy1ng/Fy1Sync/refs/heads/app-updates/manifest.txt' },
      { id: 'gitcode', manifestUrl: 'https://raw.gitcode.com/Fy1ng/Fy1Sync/raw/app-updates/manifest.txt' },
    ],
    publicKey: keys.publicKey,
  }))

  // Stage outer bootstrapper ASAR & core slot A ASAR
  const bootStage = path.join(work, 'boot-stage')
  await mkdir(bootStage)
  await writeFile(path.join(bootStage, 'package.json'), JSON.stringify({ name: 'fy1sync', version: '0.9.1', main: 'bootstrap.cjs' }))
  await writeFile(path.join(bootStage, 'bootstrap.cjs'), '// v1 bootstrapper code\n')
  const bootAsarPath = path.join(work, 'outer.asar')
  await createPackage(bootStage, bootAsarPath)

  const coreStage = path.join(work, 'core-stage')
  await mkdir(path.join(coreStage, 'electron'), { recursive: true })
  await writeFile(path.join(coreStage, 'package.json'), JSON.stringify({ name: 'fy1sync', version: '0.9.1', main: 'electron/main.cjs' }))
  await writeFile(path.join(coreStage, 'electron', 'main.cjs'), 'module.exports = {}\n')
  const coreAsarPath = path.join(work, 'core-a.asar')
  await createPackage(coreStage, coreAsarPath)

  const coreAsarBytes = await readFile(coreAsarPath)
  const coreRuntimeBytes = Buffer.from('// core network runtime\n')
  const packed = packCoreUpdateBuffer(coreAsarBytes, coreRuntimeBytes)
  const coreBinPath = path.join(work, 'Fy1Sync-0.9.1-win-x64-core.bin')
  await writeFile(coreBinPath, packed.container)

  const nativeExe = Buffer.from('native-helper-bytes')
  const nativeJson = Buffer.from(JSON.stringify({
    file: 'browser-credentials.exe',
    protocolVersion: 1,
    size: nativeExe.length,
    sha256: createHash('sha256').update(nativeExe).digest('hex'),
  }))
  const toolsInv = Buffer.from(JSON.stringify([{ file: 'yt-dlp.exe', size: 12, sha256: '1'.repeat(64) }]))
  const portableZipPath = path.join(work, 'Fy1Sync-0.9.1-win-x64-portable.zip')
  await writeFile(portableZipPath, buildStoredZip({
    'resources/app.asar': await readFile(bootAsarPath),
    'resources/core/a/app.asar': coreAsarBytes,
    'resources/core/a/network-runtime.cjs': coreRuntimeBytes,
    'resources/native/browser-credentials.exe': nativeExe,
    'resources/native/browser-credentials.json': nativeJson,
    'resources/tools/inventory.json': toolsInv,
  }))

  const installer = await createFakeInstaller(work, 'Fy1Sync-0.9.1-win-x64-nsis.exe', 80_000)
  const notes = path.join(work, '0.9.1.md')
  await writeFile(notes, '# Fy1Sync 0.9.1\n\n## 更新内容\n\n- 支持应用内增量更新')
  const branchDir = path.join(work, 'branch')

  const fetchImpl = async url => {
    if (url.endsWith('-win-x64-nsis.exe')) {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': `bytes 0-0/${installer.bytes.length}` } })
    }
    if (url.endsWith('-win-x64-core.bin')) {
      return new Response(new Uint8Array([0x46]), { status: 206, headers: { 'content-range': `bytes 0-0/${packed.bytes}` } })
    }
    return new Response('Not Found', { status: 404 })
  }

  // 1. Publish v1 + v2 together
  const published = await prepareAppUpdateBranch({
    version: '0.9.1',
    installerPath: installer.filePath,
    coreArchivePath: coreBinPath,
    portableZipPath,
    electronVersion: '44.9.3',
    notesPath: notes,
    sourcePath,
    privateKeyPem,
    branchDir,
    requireGitcode: true,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(published.changed, true)
  assert.equal(published.catalogRevision, 1)
  assert.deepEqual([...published.coreMirrors].sort(), ['gitcode', 'github'])
  assert.deepEqual((await readdir(branchDir)).sort(), ['README.md', 'history', 'history-v2', 'manifest-v2.txt', 'manifest.json', 'manifest.txt'])

  // Verify v1 stays strictly 5 keys (<= v0.9.0 compatible) and v2 carries core
  const v1Env = JSON.parse(await readFile(path.join(branchDir, 'manifest.txt'), 'utf8'))
  const v2Env = JSON.parse(await readFile(path.join(branchDir, 'manifest-v2.txt'), 'utf8'))
  const v1Wire = JSON.parse(Buffer.from(v1Env.payload, 'base64').toString('utf8'))
  const v2Wire = JSON.parse(Buffer.from(v2Env.payload, 'base64').toString('utf8'))
  assert.deepEqual(Object.keys(v1Wire).sort(), ['application', 'frontend', 'kind', 'revision', 'schemaVersion'])
  assert.equal(v1Wire.schemaVersion, 1)
  assert.equal(v2Wire.schemaVersion, 2)
  assert.equal(v2Wire.core.sha256, packed.sha256)
  assert.equal(v2Wire.core.bytes, packed.bytes)

  // 2. Idempotent rerun produces changed: false across both v1 & v2
  const rerun = await prepareAppUpdateBranch({
    version: '0.9.1',
    installerPath: installer.filePath,
    coreArchivePath: coreBinPath,
    portableZipPath,
    electronVersion: '44.9.3',
    notesPath: notes,
    sourcePath,
    privateKeyPem,
    branchDir,
    requireGitcode: true,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(rerun.changed, false)
  assert.equal(rerun.catalogRevision, 1)

  // 3. Emergency same-version core withdrawal (--drop-core) keeps application intact at revision 2
  const withdrawn = await prepareAppUpdateBranch({
    version: '0.9.1',
    installerPath: installer.filePath,
    dropCore: true,
    notesPath: notes,
    sourcePath,
    privateKeyPem,
    branchDir,
    requireGitcode: true,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(withdrawn.changed, true)
  assert.equal(withdrawn.catalogRevision, 2)
  assert.equal(withdrawn.catalogV2.core, null)
  assert.equal(withdrawn.catalogV2.application.version, '0.9.1')

  // 4. Re-enabling core on the same withdrawn version MUST be rejected
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.9.1',
    installerPath: installer.filePath,
    coreArchivePath: coreBinPath,
    portableZipPath,
    electronVersion: '44.9.3',
    notesPath: notes,
    sourcePath,
    privateKeyPem,
    branchDir,
    requireGitcode: true,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  }), /不允许同版本重新启用/)

  // 5. prepareOnlineUpdateRelease rejects when expectedCoreDigest mismatches core.bin on disk
  const { prepareOnlineUpdateRelease } = await import('./online-update-release.mjs')
  const appDesc = path.join(work, 'app-desc.json')
  const coreDesc = path.join(work, 'core-desc.json')
  await writeFile(appDesc, JSON.stringify({
    version: '0.9.1',
    platform: 'win32',
    arch: 'x64',
    notes: 'test',
    downloads: { github: { url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.1/Fy1Sync-0.9.1-win-x64-nsis.exe', redirectOrigins: ['https://release-assets.githubusercontent.com'] } },
  }), 'utf8')
  await writeFile(coreDesc, JSON.stringify({
    version: '0.9.1',
    platform: 'win32',
    arch: 'x64',
    runtimeFingerprint: 'a'.repeat(64),
    downloads: { github: { url: 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.1/Fy1Sync-0.9.1-win-x64-core.bin', redirectOrigins: ['https://release-assets.githubusercontent.com'] } },
  }), 'utf8')
  await assert.rejects(() => prepareOnlineUpdateRelease({
    destination: path.join(work, 'mismatch-stage'),
    privateKeyPath: keys.privatePath,
    sourcePath,
    catalogRevision: 1,
    applicationDescriptorPath: appDesc,
    installerPath: installer.filePath,
    coreDescriptorPath: coreDesc,
    coreArchivePath: coreBinPath,
    expectedCoreDigest: {
      sha256: '0'.repeat(64),
      bytes: 123,
      asar: { sha256: '0'.repeat(64), bytes: 10 },
      networkRuntime: { sha256: '0'.repeat(64), bytes: 10 },
    },
    emitV2: true,
    validators,
  }), /交叉校验后发生变化/)
})
