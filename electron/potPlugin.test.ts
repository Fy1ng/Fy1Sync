import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs, { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BGUTIL_PLUGIN_SHA256, hardenPotScriptSource, POT_EXIT_GUARD_SOURCE, prepareScriptOnlyPotPlugin, protectProxyArguments, readScriptOnlyPluginZip } from './potPlugin'

vi.mock('node:crypto', async original => {
  const crypto = await original<typeof import('node:crypto')>()
  return { ...crypto, createHash: vi.fn(crypto.createHash) }
})
const actualCrypto = await vi.importActual<typeof import('node:crypto')>('node:crypto')
const roots: string[] = []
beforeEach(() => { vi.mocked(createHash).mockReset().mockImplementation(actualCrypto.createHash) })
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

const BASE = 'yt_dlp_plugins/extractor/getpot_bgutil.py'
const SCRIPT = 'yt_dlp_plugins/extractor/getpot_bgutil_script.py'
const HTTP = 'yt_dlp_plugins/extractor/getpot_bgutil_http.py'
const proxyScript = [
  'import os, subprocess',
  'class Provider:',
  '    _GETPOT_TIMEOUT = 20',
  '    def _jsrt_envs(self) -> dict:',
  '        return os.environ.copy()',
  '    def _run(self, request, command_args):',
  '        if proxy := request.request_proxy:',
  "            command_args.extend(['-p', proxy])",
  '        return subprocess.Popen(command_args, env=self._jsrt_envs(), timeout=self._GETPOT_TIMEOUT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)',
  '',
].join('\n')
const contents = [{ name: BASE, data: Buffer.from('# base source\n') }, { name: SCRIPT, data: Buffer.from(proxyScript) }]

function checksum(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function zip(entries: { name: string; data: Buffer; method?: number; size?: number; mode?: number }[] = contents): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const method = entry.method ?? 8
    const body = method === 0 ? entry.data : deflateRawSync(entry.data)
    const crc = checksum(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(entry.size ?? entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(entry.size ?? entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const table = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(table.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, table, end])
}

async function expanded(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-pot-test-'))
  roots.push(root)
  await mkdir(path.join(root, 'yt_dlp_plugins', 'extractor'), { recursive: true })
  for (const entry of [...contents, { name: HTTP, data: Buffer.from('# HTTP must never be copied\n') }]) await writeFile(path.join(root, entry.name), entry.data)
  return root
}

describe('bounded script-only ZIP extraction', () => {
  it('reads stored and deflated sources but never extracts the HTTP provider or other entries', () => {
    const files = readScriptOnlyPluginZip(zip([{ ...contents[0]!, method: 0 }, contents[1]!, { name: HTTP, data: Buffer.from('HTTP') }]))
    expect([...files.keys()]).toEqual([BASE, SCRIPT])
    for (const entry of contents) expect(files.get(entry.name)).toEqual(entry.data)
  })

  it.each(['../escape.py', '/absolute.py', 'C:/absolute.py', 'a\\escape.py', 'a/../escape.py'])('rejects path traversal entry %s', name => {
    expect(() => readScriptOnlyPluginZip(zip([...contents, { name, data: Buffer.from('bad') }]))).toThrow()
  })

  it('rejects missing, duplicate, symlink, encrypted and unsupported source entries', () => {
    expect(() => readScriptOnlyPluginZip(zip(contents.slice(0, 1)))).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([...contents, contents[0]!]))).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([{ ...contents[0]!, mode: 0o120777 }, contents[1]!]))).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([{ ...contents[0]!, method: 99 }, contents[1]!]))).toThrow()
    const encrypted = zip()
    const central = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    encrypted.writeUInt16LE(1, central + 8)
    expect(() => readScriptOnlyPluginZip(encrypted)).toThrow()
  })

  it('rejects oversized archives, declared source sizes and decompression bombs', () => {
    expect(() => readScriptOnlyPluginZip(Buffer.alloc(16 * 1_048_576 + 1))).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([{ ...contents[0]!, size: 1_048_577 }, contents[1]!]))).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([{ name: BASE, data: Buffer.alloc(1_048_577), size: 1 }, contents[1]!]))).toThrow()
  })

  it('validates central bounds, local names, payload size and CRC before accepting bytes', () => {
    const centralBounds = zip()
    centralBounds.writeUInt32LE(0xffffffff, centralBounds.length - 6)
    expect(() => readScriptOnlyPluginZip(centralBounds)).toThrow()
    const localName = zip()
    localName[30] = 0x61
    expect(() => readScriptOnlyPluginZip(localName)).toThrow()
    expect(() => readScriptOnlyPluginZip(zip([{ ...contents[0]!, size: 1 }, contents[1]!]))).toThrow()
    const crc = zip()
    const central = crc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    crc.writeUInt32LE(0, central + 16)
    expect(() => readScriptOnlyPluginZip(crc)).toThrow()
    expect(() => readScriptOnlyPluginZip(Buffer.from('not a ZIP'))).toThrow()
  })
})

describe('private script-only plugin preparation', () => {
  it.each([false, true])('copies only both source files from an expanded installation (namespace=%s)', async namespace => {
    const root = await expanded()
    const prepared = await prepareScriptOnlyPotPlugin(namespace ? path.join(root, 'yt_dlp_plugins') : root)
    roots.push(prepared.pluginDir)
    expect(prepared.pluginDir).not.toBe(root)
    const files = (await readdir(prepared.pluginDir, { recursive: true })).filter(name => name.endsWith('.py')).map(name => name.replaceAll(path.sep, '/'))
    expect(files.sort()).toEqual([`script/${BASE}`, `script/${SCRIPT}`].sort())
    expect(await readFile(path.join(prepared.pluginDir, 'script', BASE))).toEqual(contents[0]!.data)
    const preparedScript = await readFile(path.join(prepared.pluginDir, 'script', SCRIPT), 'utf8')
    expect(preparedScript).toContain('process_env = self._jsrt_envs()')
    expect(preparedScript).toContain('command_args, env=process_env, stdin=subprocess.DEVNULL, close_fds=True, timeout=self._GETPOT_TIMEOUT,')
    expect(preparedScript).toContain('pot-exit-guard.cjs')
    expect(await readFile(path.join(root, HTTP), 'utf8')).toContain('HTTP')
    await prepared.dispose()
    await prepared.dispose()
    await expect(stat(prepared.pluginDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks the pinned SHA256 before parsing an installed ZIP', async () => {
    const root = await expanded()
    await writeFile(path.join(root, 'bgutil-ytdlp-pot-provider.zip'), zip())
    await expect(prepareScriptOnlyPotPlugin(root)).rejects.toThrow(/^PO token 脚本插件不可用$/)
    expect(createHash).toHaveBeenCalledExactlyOnceWith('sha256')
  })

  it('prepares only the approved sources from a checksum-verified archive', async () => {
    const root = await expanded()
    const archive = zip([...contents, { name: HTTP, data: Buffer.from('HTTP') }])
    await writeFile(path.join(root, 'bgutil-ytdlp-pot-provider.zip'), archive)
    const digest = { update: vi.fn().mockReturnThis(), digest: vi.fn(() => BGUTIL_PLUGIN_SHA256) }
    vi.mocked(createHash).mockReturnValue(digest as unknown as ReturnType<typeof createHash>)
    const prepared = await prepareScriptOnlyPotPlugin(root)
    roots.push(prepared.pluginDir)
    expect(digest.update).toHaveBeenCalledWith(archive)
    expect(digest.digest).toHaveBeenCalledWith('hex')
    const python = (await readdir(prepared.pluginDir, { recursive: true })).filter(name => name.endsWith('.py'))
    expect(python).toHaveLength(2)
    expect(python.some(name => name.includes('http'))).toBe(false)
    await prepared.dispose()
  })

  it('rejects expanded source directories that escape through a junction or symlink', async () => {
    const root = await expanded()
    const outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-pot-outside-'))
    roots.push(outside)
    for (const entry of contents) await writeFile(path.join(outside, path.basename(entry.name)), entry.data)
    const extractor = path.join(root, 'yt_dlp_plugins', 'extractor')
    await rm(extractor, { recursive: true })
    await symlink(outside, extractor, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareScriptOnlyPotPlugin(root)).rejects.toThrow(/^PO token 脚本插件不可用$/)
    expect(await readFile(path.join(outside, 'getpot_bgutil.py'))).toEqual(contents[0]!.data)
  })

  it('bounds expanded source files and never exposes installation paths in errors', async () => {
    const root = await expanded()
    await writeFile(path.join(root, SCRIPT), Buffer.alloc(1_048_577))
    await expect(prepareScriptOnlyPotPlugin(root)).rejects.toThrow(/^PO token 脚本插件不可用$/)
    await expect(prepareScriptOnlyPotPlugin('relative/private/path')).rejects.toThrow(/^PO token 脚本插件不可用$/)
  })

  it('hardens bgutil script source with DEVNULL/close_fds and forces generate_once.js to exit cleanly even with active handles', async () => {
    const samplePy = Buffer.from([
      'import os, subprocess',
      'class Provider:',
      '    def _jsrt_envs(self) -> dict:',
      '        return os.environ.copy()',
      '    def run(self, command_args):',
      '        return subprocess.Popen(command_args, env=self._jsrt_envs(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)',
    ].join('\n'))
    const patched = hardenPotScriptSource(samplePy, 'C:\\Temp\\dir\\pot-exit-guard.cjs').toString('utf8')
    expect(patched).toContain('stdin=subprocess.DEVNULL, close_fds=True')
    expect(patched).toContain('--require=\\"C:/Temp/dir/pot-exit-guard.cjs\\"')
    expect(patched).not.toContain('f"{')

    // Composed protectProxyArguments + hardenPotScriptSource applies all 3 patches including CRLF inputs.
    const crlfComposed = hardenPotScriptSource(
      protectProxyArguments(Buffer.from(proxyScript.replaceAll('\n', '\r\n'))),
      'C:\\Temp\\dir\\pot-exit-guard.cjs',
    ).toString('utf8')
    expect(crlfComposed).toContain('process_env = self._jsrt_envs()')
    expect(crlfComposed).toContain("for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'):")
    expect(crlfComposed).toContain('command_args, env=process_env, stdin=subprocess.DEVNULL, close_fds=True, timeout=self._GETPOT_TIMEOUT,')
    expect(crlfComposed).toContain('--require=\\"C:/Temp/dir/pot-exit-guard.cjs\\"')

    // Missing or duplicated proxy/spawn fragments fail closed.
    expect(() => protectProxyArguments(Buffer.from('# missing fragments\n'))).toThrow('Invalid PO token script plugin')
    expect(() => protectProxyArguments(Buffer.from(proxyScript + proxyScript))).toThrow('Invalid PO token script plugin')

    // Upstream script that already sets stdin=subprocess.DEVNULL (even after nested calls like text=bool(1)) adds close_fds=True without duplicating stdin.
    const upstreamLikeScript = [
      'import os, subprocess',
      'class Provider:',
      '    _GETPOT_TIMEOUT = 20',
      '    def _jsrt_envs(self) -> dict:',
      '        return os.environ.copy()',
      '    def _run(self, request, command_args):',
      '        if proxy := request.request_proxy:',
      "            command_args.extend(['-p', proxy])",
      '        return subprocess.Popen(',
      '            command_args, env=self._jsrt_envs(), timeout=self._GETPOT_TIMEOUT,',
      '            text=bool(1), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)',
      '',
    ].join('\n')
    const upstreamPatched = hardenPotScriptSource(
      protectProxyArguments(Buffer.from(upstreamLikeScript)),
      'C:\\Temp\\dir\\pot-exit-guard.cjs',
    ).toString('utf8')
    expect(upstreamPatched).toContain('command_args, env=process_env, close_fds=True, timeout=self._GETPOT_TIMEOUT,')
    expect(upstreamPatched.match(/stdin=subprocess\.DEVNULL/g)).toHaveLength(1)
    expect(upstreamPatched).toContain('pot-exit-guard.cjs')

    // Drifted _jsrt_envs() (equivalent rewrite or conditional return), conditional/invalid stdin or close_fds, **kwargs unpacking,
    // positional extra args, unsafe guard path, or missing spawn call must ALL fail closed.
    const driftedEnvScript = proxyScript.replace('return os.environ.copy()', 'env = os.environ.copy()\n        return env')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(driftedEnvScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const conditionalReturnScript = proxyScript.replace('return os.environ.copy()', 'return os.environ.copy() if False else {}')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(conditionalReturnScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const badStdinScript = upstreamLikeScript.replace('stdin=subprocess.DEVNULL', 'stdin=subprocess.PIPE')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(badStdinScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const conditionalStdinScript = upstreamLikeScript.replace('stdin=subprocess.DEVNULL', 'stdin=subprocess.DEVNULL if False else subprocess.PIPE')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(conditionalStdinScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const badCloseFdsScript = upstreamLikeScript.replace('stdout=subprocess.PIPE)', 'close_fds=False, stdout=subprocess.PIPE)')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(badCloseFdsScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const conditionalCloseFdsScript = upstreamLikeScript.replace('stdout=subprocess.PIPE)', 'close_fds=True if False else False, stdout=subprocess.PIPE)')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(conditionalCloseFdsScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const kwargsUnpackScript = upstreamLikeScript.replace('stdout=subprocess.PIPE)', 'stdout=subprocess.PIPE, **extra)')
    expect(() => hardenPotScriptSource(protectProxyArguments(Buffer.from(kwargsUnpackScript)), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    const missingSpawnForHarden = [
      'import os, subprocess',
      'class Provider:',
      '    def _jsrt_envs(self) -> dict:',
      '        return os.environ.copy()',
      '',
    ].join('\n')
    expect(() => hardenPotScriptSource(Buffer.from(missingSpawnForHarden), 'C:\\Temp\\dir\\pot-exit-guard.cjs'))
      .toThrow('Invalid PO token script plugin')
    expect(() => hardenPotScriptSource(Buffer.from(proxyScript), 'C:\\Temp\\bad"guard.cjs'))
      .toThrow('Invalid PO token script plugin')

    // End-to-end expanded directory with drifted _jsrt_envs() fails closed in prepareScriptOnlyPotPlugin.
    const driftedRoot = await expanded()
    await writeFile(path.join(driftedRoot, SCRIPT), driftedEnvScript)
    await expect(prepareScriptOnlyPotPlugin(driftedRoot)).rejects.toThrow(/^PO token 脚本插件不可用$/)

    // Real Python execution verification when Python 3 is available on the host.
    const pyCheck = spawnSync('python', ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 5_000 })
    if (pyCheck.status === 0 && /Python 3\./.test(pyCheck.stdout + pyCheck.stderr)) {
      const pyTest = [
        crlfComposed,
        'captured = []',
        'subprocess.Popen = lambda args, **kw: captured.append((list(args), dict(kw["env"]), kw["stdin"], kw["close_fds"]))',
        'class Req:',
        '    def __init__(self, p): self.request_proxy = p',
        'p = Provider()',
        'p._run(Req("http://alice:secret@127.0.0.1:7890"), ["node", "generate_once.js"])',
        'p._run(Req("http://127.0.0.1:7890"), ["node", "generate_once.js"])',
        'assert "-p" not in captured[0][0] and "secret" not in " ".join(captured[0][0])',
        'assert captured[0][1]["HTTPS_PROXY"] == "http://alice:secret@127.0.0.1:7890"',
        'assert "pot-exit-guard.cjs" in captured[0][1]["NODE_OPTIONS"]',
        'assert captured[0][2] == subprocess.DEVNULL and captured[0][3] is True',
        'assert captured[1][0][-2:] == ["-p", "http://127.0.0.1:7890"]',
        'assert captured[1][2] == subprocess.DEVNULL and captured[1][3] is True',
      ].join('\n')
      const pyOutcome = spawnSync('python', ['-c', pyTest], { windowsHide: true, encoding: 'utf8', timeout: 5_000 })
      expect(pyOutcome.stderr).toBe('')
      expect(pyOutcome.status).toBe(0)

      // Also verify patched upstream-like script (already carrying stdin=subprocess.DEVNULL) compiles & executes cleanly without duplicate kwargs.
      const pyUpstreamOutcome = spawnSync('python', ['-c', `compile(${JSON.stringify(upstreamPatched)}, 'getpot_bgutil_script.py', 'exec')`], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5_000,
      })
      expect(pyUpstreamOutcome.stderr).toBe('')
      expect(pyUpstreamOutcome.status).toBe(0)
    }

    // Real Node subprocess test: generate_once.js prints JSON while a keep-alive timer holds the loop open.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'syncer-pot-guard-'))
    roots.push(dir)
    const guardPath = path.join(dir, 'pot-exit-guard.cjs')
    const scriptPath = path.join(dir, 'generate_once.js')
    await writeFile(guardPath, POT_EXIT_GUARD_SOURCE)
    await writeFile(scriptPath, 'setInterval(() => {}, 60_000);\nconsole.log(JSON.stringify({ poToken: "fixture-token" }));\n')
    const outcome = spawnSync(process.execPath, [scriptPath], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: `--require="${guardPath.replace(/\\/g, '/')}"` },
    })
    expect(outcome.error).toBeUndefined()
    expect(outcome.status).toBe(0)
    expect(JSON.parse(outcome.stdout.trim())).toEqual({ poToken: 'fixture-token' })
  })

  it('retries transient EBUSY during dispose and never throws to mask a caller result', async () => {
    const root = await expanded()
    const prepared = await prepareScriptOnlyPotPlugin(root)
    roots.push(prepared.pluginDir)
    const originalRm = fs.rm
    let calls = 0
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
      calls++
      if (calls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return originalRm(...args)
    })
    try {
      await expect(prepared.dispose()).resolves.toBeUndefined()
      expect(calls).toBe(3)
      await expect(stat(prepared.pluginDir)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { spy.mockRestore() }
  })
})
