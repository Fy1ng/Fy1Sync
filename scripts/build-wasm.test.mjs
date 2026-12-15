import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertSafeDownloadUrl,
  ensureWasmBindgen,
  validateAndExtractArchiveBinary,
  validateWasmBindgenLock,
} from './build-wasm.mjs'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function runTar(args, cwd) {
  const tar = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar'
  return new Promise((resolve, reject) => {
    const child = spawn(tar, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve(out) : reject(new Error(`tar exited ${code}: ${err}`)))
  })
}

async function createMockArchive(dir, archiveDir, binaryName, binaryBytes) {
  const srcRoot = path.join(dir, 'src')
  const pkgDir = path.join(srcRoot, archiveDir)
  await mkdir(pkgDir, { recursive: true })
  await writeFile(path.join(pkgDir, binaryName), binaryBytes)
  const archivePath = path.join(dir, `${archiveDir}.tar.gz`)
  await runTar(['-czf', archivePath, archiveDir], srcRoot)
  const archiveBytes = await readFile(archivePath)
  return {
    archivePath,
    archiveBytes,
    asset: {
      url: `https://github.com/wasm-bindgen/wasm-bindgen/releases/download/0.2.105/${archiveDir}.tar.gz`,
      archiveSize: archiveBytes.length,
      archiveSha256: sha256(archiveBytes),
      archiveDir,
      binaryName,
      binarySize: binaryBytes.length,
      binarySha256: sha256(binaryBytes),
    },
  }
}

test('checked-in wasm-bindgen lockfile covers all 5 native CI targets with valid hashes', async () => {
  const lock = JSON.parse(await readFile(path.join(repoRoot, 'packaging', 'wasm-bindgen-lock.json'), 'utf8'))
  validateWasmBindgenLock(lock, '0.2.105')
  assert.deepEqual(
    Object.keys(lock.targets).sort(),
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'],
  )
})

test('assertSafeDownloadUrl rejects non-HTTPS, credentials, ports, and unapproved hosts', () => {
  assert.throws(() => assertSafeDownloadUrl('http://github.com/a.tar.gz'), /Untrusted/)
  assert.throws(() => assertSafeDownloadUrl('https://user:pass@github.com/a.tar.gz'), /Untrusted/)
  assert.throws(() => assertSafeDownloadUrl('https://github.com:8443/a.tar.gz'), /Untrusted/)
  assert.throws(() => assertSafeDownloadUrl('https://evil.example.com/a.tar.gz'), /Untrusted/)
  assert.equal(
    assertSafeDownloadUrl('https://objects.githubusercontent.com/wasm-bindgen.tar.gz'),
    'https://objects.githubusercontent.com/wasm-bindgen.tar.gz',
  )
})

test('ensureWasmBindgen rejects unverified cached binary before executing it and installs verified locked binary', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-wasm-lock-'))
  try {
    const binaryName = process.platform === 'win32' ? 'wasm-bindgen.exe' : 'wasm-bindgen'
    const validBytes = Buffer.from('verified-wasm-bindgen-0.2.105-binary')
    const { archiveBytes, asset } = await createMockArchive(workspace, 'wasm-bindgen-0.2.105-test', binaryName, validBytes)
    const lock = { schema: 1, version: '0.2.105', targets: { [`${process.platform}-${process.arch}`]: asset } }

    // Plant an unverified stale/cargo-built file in .tools/wasm-bindgen/bin.
    const cachedTool = path.join(workspace, '.tools', 'wasm-bindgen', 'bin', binaryName)
    await mkdir(path.dirname(cachedTool), { recursive: true })
    await writeFile(cachedTool, Buffer.from('stale-unverified-binary'))

    let downloads = 0
    const executed = []
    const fetchImpl = async url => {
      downloads += 1
      if (url === asset.url) {
        return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/dl/archive.tar.gz' } })
      }
      if (url === 'https://objects.githubusercontent.com/dl/archive.tar.gz') {
        return new Response(archiveBytes, { status: 200 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    }
    const runImpl = async (command, args, capture) => {
      if (command.endsWith('tar') || command.endsWith('tar.exe')) {
        return await runTar(args, workspace)
      }
      executed.push({ command, args, content: (await readFile(command)).toString('utf8') })
      assert.equal(capture, true)
      return 'wasm-bindgen 0.2.105'
    }

    const installedPath = await ensureWasmBindgen({ workspaceRoot: workspace, lock, fetchImpl, runImpl })
    assert.equal(installedPath, cachedTool)
    assert.equal(downloads, 2)
    assert.equal(executed.length, 1)
    assert.equal(executed[0].content, validBytes.toString('utf8'))

    // Second invocation reuses verified cached binary without downloading again.
    downloads = 0
    await ensureWasmBindgen({ workspaceRoot: workspace, lock, fetchImpl, runImpl })
    assert.equal(downloads, 0)
    assert.equal(executed.length, 2)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('ensureWasmBindgen fails closed on archive digest mismatch without falling back to cargo or executing', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-wasm-mismatch-'))
  try {
    const binaryName = process.platform === 'win32' ? 'wasm-bindgen.exe' : 'wasm-bindgen'
    const validBytes = Buffer.from('expected-binary-bytes')
    const { archiveBytes, asset } = await createMockArchive(workspace, 'wasm-bindgen-0.2.105-test', binaryName, validBytes)
    const tampered = Buffer.from(archiveBytes)
    tampered[tampered.length - 1] ^= 0xff
    const lock = { schema: 1, version: '0.2.105', targets: { [`${process.platform}-${process.arch}`]: asset } }

    const invoked = []
    await assert.rejects(
      () => ensureWasmBindgen({
        workspaceRoot: workspace,
        lock,
        fetchImpl: async () => new Response(tampered, { status: 200 }),
        runImpl: async (cmd, args) => { invoked.push({ cmd, args }); return '' },
      }),
      /SHA256\/size mismatch/,
    )
    assert.equal(invoked.length, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('validateAndExtractArchiveBinary rejects path traversal and symlink members', async () => {
  const asset = {
    archiveDir: 'wasm-bindgen-0.2.105-test',
    binaryName: 'wasm-bindgen',
    binarySize: 10,
    binarySha256: 'a'.repeat(64),
  }
  await assert.rejects(
    () => validateAndExtractArchiveBinary('/tmp/fake.tar.gz', asset, '/tmp/out', async (_cmd, args) => {
      if (args[0] === '-tf') return '../evil\nwasm-bindgen-0.2.105-test/wasm-bindgen\n'
      return ''
    }, 'linux'),
    /Unsafe wasm-bindgen archive member path/,
  )
  await assert.rejects(
    () => validateAndExtractArchiveBinary('/tmp/fake.tar.gz', asset, '/tmp/out', async (_cmd, args) => {
      if (args[0] === '-tf') return 'wasm-bindgen-0.2.105-test/wasm-bindgen\n'
      if (args[0] === '-tvf') return 'lrwxrwxrwx 0 root root 0 Jan 1 00:00 wasm-bindgen-0.2.105-test/wasm-bindgen -> /bin/sh\n'
      return ''
    }, 'linux'),
    /Links are forbidden/,
  )
})

test('ensureWasmBindgen self-heals Unix execute permissions on verified cache hit without re-downloading', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-wasm-chmod-'))
  try {
    const validBytes = Buffer.from('verified-posix-wasm-bindgen-0.2.105')
    const { asset } = await createMockArchive(workspace, 'wasm-bindgen-0.2.105-posix', 'wasm-bindgen', validBytes)
    const lock = { schema: 1, version: '0.2.105', targets: { 'linux-x64': asset } }

    const cachedTool = path.join(workspace, '.tools', 'wasm-bindgen', 'bin', 'wasm-bindgen')
    await mkdir(path.dirname(cachedTool), { recursive: true })
    await writeFile(cachedTool, validBytes, { mode: 0o644 })

    let downloads = 0
    const installedPath = await ensureWasmBindgen({
      workspaceRoot: workspace,
      platform: 'linux',
      arch: 'x64',
      lock,
      fetchImpl: async () => { downloads += 1; throw new Error('must not download on verified cache hit') },
      runImpl: async () => 'wasm-bindgen 0.2.105',
    })
    assert.equal(installedPath, cachedTool)
    assert.equal(downloads, 0)
    if (process.platform !== 'win32') {
      const { stat } = await import('node:fs/promises')
      assert.equal((await stat(cachedTool)).mode & 0o111, 0o111)
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('source-build mode installs into isolated .tools/wasm-bindgen-source root', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-wasm-src-'))
  try {
    const lock = JSON.parse(await readFile(path.join(repoRoot, 'packaging', 'wasm-bindgen-lock.json'), 'utf8'))
    const commands = []
    const toolPath = await ensureWasmBindgen({
      workspaceRoot: workspace,
      platform: 'linux',
      arch: 'x64',
      fromSource: true,
      lock,
      runImpl: async (cmd, args) => {
        commands.push({ cmd, args })
        if (cmd === 'cargo') return ''
        return 'wasm-bindgen 0.2.105'
      },
    })
    assert.equal(toolPath, path.join(workspace, '.tools', 'wasm-bindgen-source', 'bin', 'wasm-bindgen'))
    assert.equal(commands[0].cmd, 'cargo')
    assert.equal(commands[0].args[2], path.join(workspace, '.tools', 'wasm-bindgen-source'))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
