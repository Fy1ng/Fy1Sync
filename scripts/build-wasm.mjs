import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const version = '0.2.105'
const lockPath = path.join(root, 'packaging', 'wasm-bindgen-lock.json')
const gluePath = fileURLToPath(new URL('../src/wasm/pkg/stream_syncer_wasm.js', import.meta.url))
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
])

function systemTarPath(platform = process.platform, env = process.env) {
  return platform === 'win32'
    ? path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar'
}

function run(command, args, capture = false, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', shell: false, windowsHide: true })
    let output = ''
    if (capture) child.stdout.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve(output.trim()) : reject(new Error(command + ' failed: ' + (signal ?? code))))
  })
}

async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

export async function verifyRegularFileIdentity(filePath, expectedSize, expectedSha256) {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size !== expectedSize) return false
    return (await sha256File(filePath)) === expectedSha256
  } catch {
    return false
  }
}

export function assertSafeDownloadUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid wasm-bindgen download URL')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`Untrusted wasm-bindgen download destination: ${parsed.hostname || rawUrl}`)
  }
  return parsed.href
}

export function validateWasmBindgenLock(lock, expectedVersion = version) {
  if (!lock || typeof lock !== 'object' || lock.schema !== 1 || lock.version !== expectedVersion || !lock.targets || typeof lock.targets !== 'object') {
    throw new Error('Invalid wasm-bindgen lockfile')
  }
  for (const [targetKey, entry] of Object.entries(lock.targets)) {
    if (
      !entry || typeof entry !== 'object'
      || typeof entry.url !== 'string'
      || !Number.isSafeInteger(entry.archiveSize) || entry.archiveSize <= 0 || entry.archiveSize > 64 * 1048576
      || typeof entry.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.archiveSha256)
      || typeof entry.archiveDir !== 'string' || !/^[A-Za-z0-9._-]+$/.test(entry.archiveDir)
      || typeof entry.binaryName !== 'string' || !/^wasm-bindgen(?:\.exe)?$/.test(entry.binaryName)
      || !Number.isSafeInteger(entry.binarySize) || entry.binarySize <= 0 || entry.binarySize > 64 * 1048576
      || typeof entry.binarySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.binarySha256)
    ) {
      throw new Error(`Invalid wasm-bindgen lock entry for ${targetKey}`)
    }
    assertSafeDownloadUrl(entry.url)
  }
  return lock
}

export async function downloadLockedArchive(asset, destinationPath, fetchImpl = globalThis.fetch) {
  let current = assertSafeDownloadUrl(asset.url)
  const signal = AbortSignal.timeout(120_000)
  for (let redirects = 0; redirects <= 4; redirects++) {
    assertSafeDownloadUrl(current)
    const response = await fetchImpl(current, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'Fy1Sync-Reproducible-Build', 'Accept-Encoding': 'identity' },
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel?.()
      const location = response.headers?.get?.('location')
      if (!location || redirects === 4) {
        throw new Error('Too many redirects while downloading locked wasm-bindgen archive')
      }
      current = assertSafeDownloadUrl(new URL(location, current).href)
      continue
    }
    if (response.status !== 200 || !response.body) {
      throw new Error(`Locked wasm-bindgen archive download failed with HTTP ${response.status}`)
    }
    const handle = await open(destinationPath, 'w')
    let size = 0
    try {
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > asset.archiveSize) {
          throw new Error('Locked wasm-bindgen archive exceeded expected size')
        }
        await handle.writeFile(chunk)
      }
    } finally {
      await handle.close()
    }
    if (!await verifyRegularFileIdentity(destinationPath, asset.archiveSize, asset.archiveSha256)) {
      throw new Error('Locked wasm-bindgen archive SHA256/size mismatch')
    }
    return
  }
  throw new Error('Locked wasm-bindgen archive download failed')
}

export async function validateAndExtractArchiveBinary(archivePath, asset, extractRoot, runImpl = run, platform = process.platform) {
  const tar = systemTarPath(platform)
  const rawNames = await runImpl(tar, ['-tf', archivePath], true)
  const entries = rawNames.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const expectedMember = `${asset.archiveDir}/${asset.binaryName}`
  if (entries.length === 0 || entries.length > 64) {
    throw new Error('Unexpected wasm-bindgen archive entry count')
  }
  for (const rawEntry of entries) {
    const normalized = rawEntry.replace(/\/$/, '')
    if (
      normalized.startsWith('/')
      || normalized.includes('\\')
      || /^[A-Za-z]:/.test(normalized)
      || normalized.split('/').some(part => !part || part === '.' || part === '..')
      || (normalized !== asset.archiveDir && !normalized.startsWith(`${asset.archiveDir}/`))
    ) {
      throw new Error(`Unsafe wasm-bindgen archive member path: ${rawEntry}`)
    }
  }
  if (!entries.includes(expectedMember)) {
    throw new Error(`Locked wasm-bindgen archive missing expected binary: ${expectedMember}`)
  }
  const verboseListing = await runImpl(tar, ['-tvf', archivePath], true)
  if (/^[lh]/m.test(verboseListing)) {
    throw new Error('Links are forbidden in locked wasm-bindgen archives')
  }
  await runImpl(tar, ['-xf', archivePath, '-C', extractRoot, expectedMember])
  const extractedPath = path.join(extractRoot, asset.archiveDir, asset.binaryName)
  if (!await verifyRegularFileIdentity(extractedPath, asset.binarySize, asset.binarySha256)) {
    throw new Error('Extracted wasm-bindgen binary SHA256/size mismatch')
  }
  if (platform !== 'win32') {
    await chmod(extractedPath, 0o755)
  }
  return extractedPath
}

export async function ensureWasmBindgen({
  workspaceRoot = root,
  platform = process.platform,
  arch = process.arch,
  fromSource = process.env.STREAM_SYNC_WASM_BINDGEN_FROM_SOURCE === '1',
  lock = undefined,
  fetchImpl = globalThis.fetch,
  runImpl = run,
} = {}) {
  const validatedLock = validateWasmBindgenLock(
    lock ?? JSON.parse(await readFile(lockPath, 'utf8')),
    version,
  )
  const targetKey = `${platform}-${arch}`
  const lockedAsset = !fromSource ? validatedLock.targets[targetKey] : undefined

  if (!lockedAsset) {
    const sourceRoot = path.join(workspaceRoot, '.tools', 'wasm-bindgen-source')
    const sourceTool = path.join(sourceRoot, 'bin', 'wasm-bindgen' + (platform === 'win32' ? '.exe' : ''))
    const existingInfo = await lstat(sourceTool).catch(() => null)
    if (!existingInfo || !existingInfo.isFile() || existingInfo.isSymbolicLink()) {
      await runImpl('cargo', ['install', '--root', sourceRoot, 'wasm-bindgen-cli', '--version', '=' + version, '--locked'])
    }
    const actualVersion = await runImpl(sourceTool, ['--version'], true)
    if (actualVersion !== 'wasm-bindgen ' + version) {
      throw new Error('Expected wasm-bindgen ' + version + ', got ' + actualVersion)
    }
    return sourceTool
  }

  const toolBase = path.join(workspaceRoot, '.tools', 'wasm-bindgen')
  const binDir = path.join(toolBase, 'bin')
  const toolPath = path.join(binDir, lockedAsset.binaryName)

  // Always verify exact locked binary size and SHA256 before executing a cached binary.
  if (!await verifyRegularFileIdentity(toolPath, lockedAsset.binarySize, lockedAsset.binarySha256)) {
    await mkdir(binDir, { recursive: true })
    const tempDir = await mkdtemp(path.join(toolBase, '.stage-'))
    try {
      const archivePath = path.join(tempDir, 'archive.tar.gz')
      const extractDir = path.join(tempDir, 'extract')
      await mkdir(extractDir, { recursive: true })
      await downloadLockedArchive(lockedAsset, archivePath, fetchImpl)
      const extractedBinary = await validateAndExtractArchiveBinary(archivePath, lockedAsset, extractDir, runImpl, platform)
      const existing = await lstat(toolPath).catch(() => null)
      if (existing && existing.isSymbolicLink()) {
        await rm(toolPath, { force: true })
      }
      try {
        await rename(extractedBinary, toolPath)
      } catch (error) {
        if (!await verifyRegularFileIdentity(toolPath, lockedAsset.binarySize, lockedAsset.binarySha256)) {
          throw error
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
    if (!await verifyRegularFileIdentity(toolPath, lockedAsset.binarySize, lockedAsset.binarySha256)) {
      throw new Error('Installed wasm-bindgen binary failed post-install verification')
    }
  }

  if (platform !== 'win32') {
    await chmod(toolPath, 0o755)
  }

  const actualVersion = await runImpl(toolPath, ['--version'], true)
  if (actualVersion !== 'wasm-bindgen ' + version) {
    throw new Error('Expected wasm-bindgen ' + version + ', got ' + actualVersion)
  }
  return toolPath
}

const INTRINSICS_PREAMBLE = `const __wbg_fnCall = Function.prototype.call;
const __wbg_fnBind = Function.prototype.bind;
const __wbg_uncurry = (fn) => __wbg_fnBind.call(__wbg_fnCall, fn);
const __wbg_getOwnDesc = Object.getOwnPropertyDescriptor;
const __wbg_OrigUint8Array = Uint8Array;
const __wbg_OrigDataView = DataView;
const __wbg_OrigError = Error;
const __wbg_taProto = Object.getPrototypeOf(__wbg_OrigUint8Array.prototype);
const __wbg_taByteLength = __wbg_uncurry(__wbg_getOwnDesc(__wbg_taProto, 'byteLength').get);
const __wbg_memBuffer = __wbg_uncurry(__wbg_getOwnDesc(WebAssembly.Memory.prototype, 'buffer').get);
const __wbg_dvBuffer = __wbg_uncurry(__wbg_getOwnDesc(__wbg_OrigDataView.prototype, 'buffer').get);
const __wbg_dvGetInt32 = __wbg_uncurry(__wbg_getOwnDesc(__wbg_OrigDataView.prototype, 'getInt32').value);
const __wbg_abDetachedDesc = __wbg_getOwnDesc(ArrayBuffer.prototype, 'detached');
const __wbg_abDetached = __wbg_abDetachedDesc && __wbg_abDetachedDesc.get ? __wbg_uncurry(__wbg_abDetachedDesc.get) : null;
const __wbg_decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
const __wbg_decodeUtf8 = __wbg_fnBind.call(TextDecoder.prototype.decode, __wbg_decoder);
const __wbg_frRegister = typeof FinalizationRegistry === 'undefined' ? () => {} : __wbg_uncurry(FinalizationRegistry.prototype.register);
const __wbg_frUnregister = typeof FinalizationRegistry === 'undefined' ? () => {} : __wbg_uncurry(FinalizationRegistry.prototype.unregister);
`

function replaceExact(source, pattern, replacement, label) {
  const next = source.replace(pattern, replacement)
  if (next === source) {
    throw new Error(`Failed to harden generated WASM glue (${label})`)
  }
  return next
}

async function hardenGeneratedGlue() {
  const raw = await readFile(gluePath, 'utf8')
  const normalized = raw.replace(/\r\n/gu, '\n')
  let code = normalized

  code = replaceExact(
    code,
    /^(import \{[^\n]+\n)/u,
    `$1\n${INTRINSICS_PREAMBLE}`,
    'intrinsics preamble',
  )

  code = replaceExact(
    code,
    `let heap = new Array(128).fill(undefined);

heap.push(undefined, null, true, false);

let heap_next = heap.length;

function addHeapObject(obj) {
    if (heap_next === heap.length) heap.push(heap.length + 1);
    const idx = heap_next;
    heap_next = heap[idx];

    heap[idx] = obj;
    return idx;
}`,
    `let heap = Object.create(null);
for (let __i = 0; __i < 128; __i++) heap[__i] = undefined;
heap[128] = undefined;
heap[129] = null;
heap[130] = true;
heap[131] = false;

let heap_len = 132;
let heap_next = 132;

function addHeapObject(obj) {
    if (heap_next === heap_len) {
        heap[heap_len] = heap_len + 1;
        heap_len += 1;
    }
    const idx = heap_next;
    heap_next = heap[idx];

    heap[idx] = obj;
    return idx;
}`,
    'null-prototype heap table',
  )

  code = replaceExact(
    code,
    "if (stack_pointer == 1) throw new Error('out of js stack');",
    "if (stack_pointer == 1) throw new __wbg_OrigError('out of js stack');",
    'addBorrowedObject Error',
  )

  code = replaceExact(
    code,
    /function getUint8ArrayMemory0\(\) \{\n[\s\S]*?\n\}/u,
    `function getUint8ArrayMemory0() {
    const currentBuffer = __wbg_memBuffer(wasm.memory);
    if (cachedUint8ArrayMemory0 === null || __wbg_taByteLength(cachedUint8ArrayMemory0) === 0) {
        cachedUint8ArrayMemory0 = new __wbg_OrigUint8Array(currentBuffer);
    }
    return cachedUint8ArrayMemory0;
}`,
    'getUint8ArrayMemory0',
  )

  code = replaceExact(
    code,
    /function decodeText\(ptr, len\) \{\n[\s\S]*?\n\}/u,
    `function decodeText(ptr, len) {
    const ulen = len >>> 0;
    if (ulen === 0) return '';
    return __wbg_decodeUtf8(new __wbg_OrigUint8Array(__wbg_memBuffer(wasm.memory), ptr >>> 0, ulen));
}`,
    'decodeText',
  )

  code = replaceExact(
    code,
    /function getDataViewMemory0\(\) \{\n[\s\S]*?\n\}/u,
    `function getDataViewMemory0() {
    const currentBuffer = __wbg_memBuffer(wasm.memory);
    if (cachedDataViewMemory0 === null) {
        cachedDataViewMemory0 = new __wbg_OrigDataView(currentBuffer);
    } else {
        const cachedBuf = __wbg_dvBuffer(cachedDataViewMemory0);
        if ((__wbg_abDetached !== null && __wbg_abDetached(cachedBuf) === true) || cachedBuf !== currentBuffer) {
            cachedDataViewMemory0 = new __wbg_OrigDataView(currentBuffer);
        }
    }
    return cachedDataViewMemory0;
}`,
    'getDataViewMemory0',
  )

  code = replaceExact(
    code,
    /getDataViewMemory0\(\)\.getInt32\(/gu,
    '__wbg_dvGetInt32(getDataViewMemory0(), ',
    'DataView.getInt32 calls',
  )

  code = replaceExact(
    code,
    /([A-Za-z0-9_]+Finalization)\.register\(/gu,
    '__wbg_frRegister($1, ',
    'FinalizationRegistry.register calls',
  )

  code = replaceExact(
    code,
    /([A-Za-z0-9_]+Finalization)\.unregister\(/gu,
    '__wbg_frUnregister($1, ',
    'FinalizationRegistry.unregister calls',
  )

  code = replaceExact(
    code,
    'throw new Error(getStringFromWasm0(arg0, arg1));',
    'throw new __wbg_OrigError(getStringFromWasm0(arg0, arg1));',
    '__wbindgen_throw Error',
  )

  if (
    code.includes('.subarray(') ||
    code.includes('wasm.memory.buffer') ||
    code.includes('.getInt32(') ||
    code.includes('heap.push(') ||
    code.includes('new Array(128)') ||
    code.includes('Finalization.register(') ||
    code.includes('Finalization.unregister(')
  ) {
    throw new Error('Unhardened WASM glue reference remained after post-processing')
  }

  await writeFile(gluePath, code, 'utf8')
}

let pending
export function buildWasm() {
  return pending ??= (async () => {
    const tool = await ensureWasmBindgen()
    await run('cargo', ['build', '-p', 'stream-syncer-wasm', '--target', 'wasm32-unknown-unknown', '--release', '--locked'])
    await run(tool, ['--target', 'web', '--out-dir', 'src/wasm/pkg', '--out-name', 'stream_syncer_wasm', 'target/wasm32-unknown-unknown/release/stream_syncer_wasm.wasm'])
    await hardenGeneratedGlue()
  })()
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildWasm()
