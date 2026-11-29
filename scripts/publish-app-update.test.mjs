import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { generateOnlineUpdateKeys, isMacSystemRootLink, loadOnlineUpdateValidators, prepareOnlineUpdateRelease } from './online-update-release.mjs'
import { prepareAppUpdateBranch, probeDownloadMirror, sanitizeReleaseNotes } from './publish-app-update.mjs'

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

test('prepareAppUpdateBranch publishes dual manifest.txt/manifest.json, skips missing gitcode cleanly, stays idempotent, and bumps history on upgrade', async () => {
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
  const branchDir = path.join(work, 'branch')

  let gitcodeAvailable = false
  const fetchImpl = async url => {
    if (url === 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/Fy1Sync-0.6.0-win-x64-nsis.exe') {
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/a.exe' } })
    }
    if (url === 'https://release-assets.githubusercontent.com/a.exe') {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': 'bytes 0-0/70000' } })
    }
    if (url === 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.6.0/Fy1Sync-0.6.0-win-x64-nsis.exe') {
      return gitcodeAvailable
        ? new Response(null, { status: 302, headers: { location: 'https://file-cdn.gitcode.com/a.exe' } })
        : new Response('Unauthorized', { status: 401 })
    }
    if (url === 'https://file-cdn.gitcode.com/a.exe') {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': 'bytes 0-0/70000' } })
    }
    if (url === 'https://github.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe') {
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/b.exe' } })
    }
    if (url === 'https://release-assets.githubusercontent.com/b.exe') {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': 'bytes 0-0/72000' } })
    }
    if (url === 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe') {
      return new Response(null, { status: 302, headers: { location: 'https://file-cdn.gitcode.com/b.exe' } })
    }
    if (url === 'https://file-cdn.gitcode.com/b.exe') {
      return new Response(new Uint8Array([0x4d]), { status: 206, headers: { 'content-range': 'bytes 0-0/72000' } })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  // 1. Missing GitCode fails when requireGitcode is true
  await assert.rejects(() => prepareAppUpdateBranch({
    version: '0.6.0',
    installerPath: installer060.filePath,
    notesPath: notes060,
    sourcePath,
    privateKeyPem,
    branchDir,
    requireGitcode: true,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  }), /GitCode 安装包直链校验失败/)

  // 2. Initial publish succeeds with GitHub only when GitCode is unavailable and writes both manifest.txt & manifest.json
  const first = await prepareAppUpdateBranch({
    version: '0.6.0',
    installerPath: installer060.filePath,
    notesPath: notes060,
    sourcePath,
    privateKeyPem,
    branchDir,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(first.changed, true)
  assert.equal(first.catalogRevision, 1)
  assert.deepEqual(first.includedMirrors, ['github'])
  assert.deepEqual((await readdir(branchDir)).sort(), ['README.md', 'history', 'manifest.json', 'manifest.txt'])
  const manifestJsonRaw = await readFile(path.join(branchDir, 'manifest.json'), 'utf8')
  const manifestTxtRaw = await readFile(path.join(branchDir, 'manifest.txt'), 'utf8')
  assert.equal(manifestTxtRaw, manifestJsonRaw)
  const verified1 = validators.verifyOnlineUpdateCatalog(JSON.parse(manifestTxtRaw), source)
  assert.equal(verified1.application?.sha256, installer060.sha256)
  assert.equal(verified1.application?.downloads.gitcode, undefined)

  // 3. Re-run with identical state is idempotent and backfills either missing manifest without bumping revision.
  const rerun = await prepareAppUpdateBranch({
    version: '0.6.0',
    installerPath: installer060.filePath,
    notesPath: notes060,
    sourcePath,
    privateKeyPem,
    branchDir,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(rerun.changed, false)
  assert.equal(rerun.catalogRevision, 1)

  for (const name of ['manifest.txt', 'manifest.json']) {
    const missing = path.join(branchDir, name)
    await rm(missing)
    const backfilled = await prepareAppUpdateBranch({
      version: '0.6.0',
      installerPath: installer060.filePath,
      notesPath: notes060,
      sourcePath,
      privateKeyPem,
      branchDir,
      fetchImpl,
      retries: 1,
      retryDelayMs: 0,
      validators,
    })
    assert.equal(backfilled.changed, true)
    assert.equal(backfilled.catalogRevision, 1)
    assert.equal(await readFile(missing, 'utf8'), manifestJsonRaw)
  }

  // 4. Subsequent version bumps revision, includes both mirrors, and preserves history
  gitcodeAvailable = true
  const notes070 = path.join(work, '0.7.0.md')
  await writeFile(notes070, '# Fy1Sync 0.7.0\n\n## 更新内容\n\n- 双镜像完整发布')
  const installer070 = await createFakeInstaller(work, 'Fy1Sync-0.7.0-win-x64-nsis.exe', 72_000)
  const second = await prepareAppUpdateBranch({
    version: '0.7.0',
    installerPath: installer070.filePath,
    notesPath: notes070,
    sourcePath,
    privateKeyPem,
    branchDir,
    fetchImpl,
    retries: 1,
    retryDelayMs: 0,
    validators,
  })
  assert.equal(second.changed, true)
  assert.equal(second.catalogRevision, 2)
  assert.deepEqual(second.includedMirrors, ['github', 'gitcode'])
  assert.equal((await readdir(path.join(branchDir, 'history'))).length, 2)
  const verified2 = validators.verifyOnlineUpdateCatalog(JSON.parse(await readFile(path.join(branchDir, 'manifest.txt'), 'utf8')), source)
  assert.deepEqual(verified2.application?.downloads.gitcode, {
    url: 'https://gitcode.com/Fy1ng/Fy1Sync/releases/download/v0.7.0/Fy1Sync-0.7.0-win-x64-nsis.exe',
    redirectOrigins: ['https://file-cdn.gitcode.com'],
  })

  // 5. Incompatible or superseded frontend channel (maxAppVersion, bridgeVersion, or revision) is dropped
  const clientDir = path.join(work, 'client')
  await mkdir(path.join(clientDir, 'assets'), { recursive: true })
  await writeFile(path.join(clientDir, 'index.html'), '<!doctype html><html><head><script type="module" src="/assets/index.js"></script></head><body><div id="root"></div></body></html>')
  await writeFile(path.join(clientDir, 'assets/index.js'), 'console.log("ok")')

  for (const scenario of [
    { name: 'version-range', revision: 99, maxAppVersion: '0.6.0', frontendBuild: { revision: 1, bridgeVersion: 1 } },
    { name: 'superseded-revision', revision: 5, maxAppVersion: '0.7.0', frontendBuild: { revision: 5, bridgeVersion: 1 } },
    { name: 'bridge-mismatch', revision: 99, maxAppVersion: '0.7.0', frontendBuild: { revision: 1, bridgeVersion: 2 } },
  ]) {
    const frontendBranch = path.join(work, `frontend-branch-${scenario.name}`)
    await prepareOnlineUpdateRelease({
      destination: frontendBranch,
      privateKeyPath: keys.privatePath,
      sourcePath,
      clientDirectory: clientDir,
      revision: scenario.revision,
      catalogRevision: 1,
      minAppVersion: '0.6.0',
      maxAppVersion: scenario.maxAppVersion,
      validators,
    })
    const upgraded = await prepareAppUpdateBranch({
      version: '0.7.0',
      installerPath: installer070.filePath,
      notesPath: notes070,
      sourcePath,
      frontendBuild: scenario.frontendBuild,
      privateKeyPem,
      branchDir: frontendBranch,
      fetchImpl,
      retries: 1,
      retryDelayMs: 0,
      validators,
    })
    assert.equal(upgraded.catalogRevision, 2, scenario.name)
    assert.equal(upgraded.catalog.frontend, null, scenario.name)
    assert.equal(upgraded.catalog.application?.version, '0.7.0', scenario.name)
  }
})
