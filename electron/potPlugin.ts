import { createHash } from 'node:crypto'
import fs, { mkdir, mkdtemp, open, realpath, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'

export const BGUTIL_PLUGIN_SHA256 = 'a26b980bf6d8e8400d8f21445daa4d8381bf6183d20f0be309391f86b31e27ef'
const ARCHIVE_NAME = 'bgutil-ytdlp-pot-provider.zip'
const MAX_ARCHIVE_BYTES = 16 * 1_048_576
const MAX_SOURCE_BYTES = 1_048_576
const SOURCE_NAMES = ['getpot_bgutil.py', 'getpot_bgutil_script.py'] as const
const ENTRY_NAMES = SOURCE_NAMES.map(name => `yt_dlp_plugins/extractor/${name}`)
const GUARD_NAME = 'pot-exit-guard.cjs'
const CLEANUP_RETRY_MS = [25, 50, 100, 200, 400] as const
const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

/** Preload guard for Electron-as-Node PO token script runs so open handles or dead parents cannot hang yt-dlp. */
export const POT_EXIT_GUARD_SOURCE = `'use strict';
const path = require('node:path');
const entry = process.argv[1] ? path.basename(process.argv[1]).toLowerCase() : '';
if (process.env.ELECTRON_RUN_AS_NODE === '1' && entry === 'generate_once.js') {
  try { process.stdin.unref(); process.stdin.destroy(); } catch {}
  const parentPid = process.ppid;
  if (parentPid > 1) {
    const watch = setInterval(() => {
      try { process.kill(parentPid, 0); }
      catch (error) { if (error && error.code === 'ESRCH') process.exit(1); }
    }, 500);
    watch.unref();
  }
  let output = '';
  let exitTimer;
  const origWrite = process.stdout.write.bind(process.stdout);
  const isCompleteOutput = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (/^\\d+\\.\\d+\\.\\d+(?:[-+.\\w]+)?$/.test(trimmed)) return true;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
      } catch { return false; }
    }
    return false;
  };
  const exitAfterFlush = () => {
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0;
    const hard = setTimeout(() => process.exit(code), 50);
    hard.unref();
    try { origWrite('', () => process.exit(code)); } catch { process.exit(code); }
  };
  process.stdout.write = function patchedWrite(...args) {
    const chunk = args[0];
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      output = (output + text).slice(-65536);
      if (output.includes('\\n') && isCompleteOutput(output)) {
        clearTimeout(exitTimer);
        exitTimer = setTimeout(exitAfterFlush, 20);
        exitTimer.unref();
      }
    }
    return origWrite(...args);
  };
  process.once('beforeExit', (code) => { process.exit(code); });
}
`

export function protectProxyArguments(bytes: Buffer): Buffer {
  const source = bytes.toString('utf8').replaceAll('\r\n', '\n')
  const forwarding = ["        if proxy := request.request_proxy:", "            command_args.extend(['-p', proxy])"].join('\n')
  const spawn = 'command_args, env=self._jsrt_envs(), timeout=self._GETPOT_TIMEOUT,'
  if (source.split(forwarding).length !== 2 || source.split(spawn).length !== 2) invalid()
  const patched = source.replace(forwarding, [
    '        process_env = self._jsrt_envs()',
    '        if proxy := request.request_proxy:',
    "            authority = proxy.split('://', 1)[-1].split('/', 1)[0].split('?', 1)[0].split('#', 1)[0]",
    "            if '@' in authority:",
    "                for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'):",
    '                    process_env[key] = proxy',
    '            else:',
    "                command_args.extend(['-p', proxy])",
  ].join('\n')).replace(spawn, 'command_args, env=process_env, timeout=self._GETPOT_TIMEOUT,')
  return Buffer.from(patched, 'utf8')
}

interface ParsedSafePythonCall {
  openParen: number
  closeParen: number
  envArgEnd: number
  kwargs: Map<string, string>
}

function parseSafePythonSpawnCall(source: string, openParen: number): ParsedSafePythonCall {
  if (source[openParen] !== '(') invalid()
  const rawArgs: Array<{ text: string; end: number }> = []
  const expectedClosers: string[] = []
  let start = openParen + 1
  let closeParen = -1
  for (let index = openParen + 1; index < source.length; index += 1) {
    const ch = source[index]!
    // Reject string literals, escapes, comments, and statement separators inside the spawn call so
    // delimiter balancing and keyword-value checks can never be spoofed.
    if (ch === "'" || ch === '"' || ch === '\\' || ch === '#' || ch === ';') invalid()
    if (ch === '(') { expectedClosers.push(')'); continue }
    if (ch === '[') { expectedClosers.push(']'); continue }
    if (ch === '{') { expectedClosers.push('}'); continue }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (expectedClosers.length === 0) {
        if (ch !== ')') invalid()
        rawArgs.push({ text: source.slice(start, index), end: index })
        closeParen = index
        break
      }
      if (expectedClosers.pop() !== ch) invalid()
      continue
    }
    if (ch === ',' && expectedClosers.length === 0) {
      rawArgs.push({ text: source.slice(start, index), end: index })
      start = index + 1
    }
  }
  if (closeParen < 0 || expectedClosers.length !== 0 || rawArgs.length < 2) invalid()

  const first = rawArgs[0]!.text.trim()
  if (first !== 'command_args') invalid()

  const kwargs = new Map<string, string>()
  let envArgEnd = -1
  for (let index = 1; index < rawArgs.length; index += 1) {
    const entry = rawArgs[index]!
    const trimmed = entry.text.trim()
    if (!trimmed) {
      // Allow a single trailing comma before ')'.
      if (index === rawArgs.length - 1) continue
      invalid()
    }
    // Reject *args / **kwargs unpacking and positional arguments after command_args.
    if (trimmed.startsWith('*')) invalid()
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(trimmed)
    if (!kv) invalid()
    const key = kv[1]!
    const value = kv[2]!.trim()
    if (!value || kwargs.has(key)) invalid()
    kwargs.set(key, value)
    if (index === 1) {
      if (key !== 'env' || (value !== 'self._jsrt_envs()' && value !== 'process_env')) invalid()
      envArgEnd = entry.end
    }
  }
  if (envArgEnd < 0) invalid()
  return { openParen, closeParen, envArgEnd, kwargs }
}

export function hardenPotScriptSource(source: Buffer, guardPath: string): Buffer {
  const text = source.toString('utf8').replaceAll('\r\n', '\n')
  const normalizedGuard = guardPath.replace(/\\/g, '/')
  if (!normalizedGuard || /["\r\n\0]/.test(normalizedGuard) || text.includes(GUARD_NAME)) invalid()

  const envAnchor = /^(([ \t]*)def _jsrt_envs\(self\)[ \t]*(?:->[ \t]*dict)?[ \t]*:[ \t]*(?:#[^\n]*)?\n)([ \t]+)return os\.environ\.copy\(\)[ \t]*(?:#[^\n]*)?(?=\n|$)/gm
  const envMatches = [...text.matchAll(envAnchor)]
  if (envMatches.length !== 1) invalid()
  const envMatch = envMatches[0]!
  const defIndent = envMatch[2]!
  const bodyIndent = envMatch[3]!
  if (bodyIndent.length <= defIndent.length || !bodyIndent.startsWith(defIndent)) invalid()

  const pythonGuardArg = JSON.stringify(`--require="${normalizedGuard}"`)
  const guardedEnvBlock = `${envMatch[1]!}${bodyIndent}env = os.environ.copy()\n${bodyIndent}env['NODE_OPTIONS'] = (env.get('NODE_OPTIONS', '') + ' ' + ${pythonGuardArg}).strip()\n${bodyIndent}return env`
  let patched = text.slice(0, envMatch.index!) + guardedEnvBlock + text.slice(envMatch.index! + envMatch[0].length)

  if (!/\bsubprocess\b/.test(patched)) invalid()
  if ([...patched.matchAll(/\bcommand_args\s*,\s*env\s*=/g)].length !== 1) invalid()
  const callHeadRegex = /\b(?:subprocess\.Popen|Popen\.run)\(\s*command_args\s*,\s*env\s*=\s*(?:self\._jsrt_envs\(\)|process_env)(?=[,\s)])/g
  const callHeads = [...patched.matchAll(callHeadRegex)]
  if (callHeads.length !== 1) invalid()
  const callHead = callHeads[0]!
  const openParen = callHead.index! + callHead[0].indexOf('(')
  const parsedCall = parseSafePythonSpawnCall(patched, openParen)

  const existingStdin = parsedCall.kwargs.get('stdin')
  if (existingStdin !== undefined && existingStdin !== 'subprocess.DEVNULL') invalid()
  const existingCloseFds = parsedCall.kwargs.get('close_fds')
  if (existingCloseFds !== undefined && existingCloseFds !== 'True') invalid()

  const additions: string[] = []
  if (existingStdin === undefined) additions.push('stdin=subprocess.DEVNULL')
  if (existingCloseFds === undefined) additions.push('close_fds=True')
  if (additions.length) {
    patched = `${patched.slice(0, parsedCall.envArgEnd)}, ${additions.join(', ')}${patched.slice(parsedCall.envArgEnd)}`
  }

  // Re-parse the patched spawn call directly rather than relying on global substring presence.
  const verifiedCall = parseSafePythonSpawnCall(patched, openParen)
  if (verifiedCall.kwargs.get('stdin') !== 'subprocess.DEVNULL' || verifiedCall.kwargs.get('close_fds') !== 'True') {
    invalid()
  }
  return Buffer.from(patched, 'utf8')
}

export interface PrivatePotPlugin { pluginDir: string; dispose: () => Promise<void> }

function invalid(): never { throw new Error('Invalid PO token script plugin') }

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte
  for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  return crc >>> 0
})
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!
  return (crc ^ 0xffffffff) >>> 0
}

/** Read only the two exact source entries; never derive output paths from ZIP names. */
export function readScriptOnlyPluginZip(archive: Buffer): ReadonlyMap<string, Buffer> {
  if (archive.length < 22 || archive.length > MAX_ARCHIVE_BYTES) invalid()
  let end = -1
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 22 - 65_535); offset -= 1) {
    if (archive.readUInt32LE(offset) === 0x06054b50 && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) {
      end = offset; break
    }
  }
  if (end < 0 || archive.readUInt16LE(end + 4) !== 0 || archive.readUInt16LE(end + 6) !== 0) invalid()
  const entries = archive.readUInt16LE(end + 10)
  const centralSize = archive.readUInt32LE(end + 12)
  const centralStart = archive.readUInt32LE(end + 16)
  if (!entries || entries > 1024 || entries !== archive.readUInt16LE(end + 8) || centralStart + centralSize !== end) invalid()
  const names = new Set<string>()
  const files = new Map<string, Buffer>()
  let cursor = centralStart
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > end || archive.readUInt32LE(cursor) !== 0x02014b50) invalid()
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const expectedCrc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > end || !nameLength || archive.readUInt16LE(cursor + 34) !== 0 || (flags & 1)) invalid()
    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameLength)
    const name = rawName.toString('utf8')
    if (!Buffer.from(name).equals(rawName) || name.includes('\\') || name.includes('\0') || name.startsWith('/')
      || /^[a-z]:/i.test(name) || name.split('/').some(part => part === '..' || part === '.') || names.has(name)) invalid()
    names.add(name)
    if (ENTRY_NAMES.includes(name)) {
      if (!uncompressedSize || uncompressedSize > MAX_SOURCE_BYTES || compressedSize > MAX_ARCHIVE_BYTES
        || ((archive.readUInt32LE(cursor + 38) >>> 16) & 0xf000) === 0xa000 || ![0, 8].includes(method)) invalid()
      if (localOffset + 30 > centralStart || archive.readUInt32LE(localOffset) !== 0x04034b50
        || archive.readUInt16LE(localOffset + 6) !== flags || archive.readUInt16LE(localOffset + 8) !== method) invalid()
      const localNameLength = archive.readUInt16LE(localOffset + 26)
      const bodyStart = localOffset + 30 + localNameLength + archive.readUInt16LE(localOffset + 28)
      if (bodyStart + compressedSize > centralStart
        || !archive.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(rawName)) invalid()
      const compressed = archive.subarray(bodyStart, bodyStart + compressedSize)
      const content = method === 8 ? inflateRawSync(compressed, { maxOutputLength: MAX_SOURCE_BYTES }) : Buffer.from(compressed)
      if (content.length !== uncompressedSize || crc32(content) !== expectedCrc) invalid()
      files.set(name, content)
    }
    cursor = next
  }
  if (cursor !== end || files.size !== ENTRY_NAMES.length) invalid()
  return files
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Resolve before opening so expanded installations cannot read through escaping symlinks. */
async function boundedFile(root: string, relative: string, limit: number): Promise<Buffer> {
  const resolved = await realpath(path.join(root, relative))
  if (!within(root, resolved)) invalid()
  const file = await open(resolved, 'r')
  try {
    const metadata = await file.stat()
    if (!metadata.isFile() || metadata.size > limit) invalid()
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    if (!length || length > limit) invalid()
    return bytes.subarray(0, length)
  } finally { await file.close() }
}

/** Build a private namespace containing no HTTP provider, without modifying the installation. */
export async function prepareScriptOnlyPotPlugin(pluginDir: string): Promise<PrivatePotPlugin> {
  let temporary: string | undefined
  let tempBase: string | undefined
  const cleanup = async () => {
    const target = temporary
    if (!target || !tempBase || path.dirname(target) !== tempBase || !path.basename(target).startsWith('stream-syncer-pot-')) return
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rm(target, { recursive: true, force: true })
        temporary = undefined
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        const delay = CLEANUP_RETRY_MS[attempt]
        if (delay !== undefined && code !== undefined && TRANSIENT_RM_CODES.has(code)) {
          await new Promise<void>(resolve => setTimeout(resolve, delay))
          continue
        }
        if (code !== undefined && TRANSIENT_RM_CODES.has(code)) return
        throw error
      }
    }
  }
  try {
    if (!path.isAbsolute(pluginDir)) invalid()
    const sourceRoot = await realpath(pluginDir)
    if (!(await stat(sourceRoot)).isDirectory()) invalid()
    let files: ReadonlyMap<string, Buffer>
    let archivePresent = false
    try { await stat(path.join(sourceRoot, ARCHIVE_NAME)); archivePresent = true } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (archivePresent) {
      const archive = await boundedFile(sourceRoot, ARCHIVE_NAME, MAX_ARCHIVE_BYTES)
      if (createHash('sha256').update(archive).digest('hex') !== BGUTIL_PLUGIN_SHA256) invalid()
      files = readScriptOnlyPluginZip(archive)
    } else {
      const namespace = path.basename(sourceRoot) === 'yt_dlp_plugins' ? '' : 'yt_dlp_plugins'
      files = new Map(await Promise.all(ENTRY_NAMES.map(async (entry, index) => [entry,
        await boundedFile(sourceRoot, path.join(namespace, 'extractor', SOURCE_NAMES[index]!), MAX_SOURCE_BYTES),
      ] as const)))
    }
    tempBase = await realpath(os.tmpdir())
    temporary = await mkdtemp(path.join(tempBase, 'stream-syncer-pot-'))
    const destination = path.join(temporary, 'script', 'yt_dlp_plugins', 'extractor')
    await mkdir(destination, { recursive: true, mode: 0o700 })
    const guardPath = path.join(temporary, GUARD_NAME)
    await writeFile(guardPath, POT_EXIT_GUARD_SOURCE, { mode: 0o600, flag: 'wx' })
    for (const name of SOURCE_NAMES) {
      const raw = files.get(`yt_dlp_plugins/extractor/${name}`)!
      const content = name === 'getpot_bgutil_script.py' ? hardenPotScriptSource(protectProxyArguments(raw), guardPath) : raw
      await writeFile(path.join(destination, name), content, { mode: 0o600, flag: 'wx' })
    }
    return { pluginDir: temporary, dispose: cleanup }
  } catch {
    await cleanup().catch(() => {})
    throw new Error('PO token 脚本插件不可用')
  }
}
