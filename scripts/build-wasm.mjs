import { spawn } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const version = '0.2.105'
const tool = fileURLToPath(new URL('../.tools/wasm-bindgen/bin/wasm-bindgen' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url))
const gluePath = fileURLToPath(new URL('../src/wasm/pkg/stream_syncer_wasm.js', import.meta.url))

function run(command, args, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', shell: false, windowsHide: true })
    let output = ''
    if (capture) child.stdout.on('data', (chunk) => { output += chunk })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolve(output.trim()) : reject(new Error(command + ' failed: ' + (signal ?? code))))
  })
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
    try { await access(tool) } catch {
      await run('cargo', ['install', '--root', '.tools/wasm-bindgen', 'wasm-bindgen-cli', '--version', '=' + version, '--locked'])
    }
    const actualVersion = await run(tool, ['--version'], true)
    if (actualVersion !== 'wasm-bindgen ' + version) throw new Error('Expected wasm-bindgen ' + version + ', got ' + actualVersion)
    await run('cargo', ['build', '-p', 'stream-syncer-wasm', '--target', 'wasm32-unknown-unknown', '--release', '--locked'])
    await run(tool, ['--target', 'web', '--out-dir', 'src/wasm/pkg', '--out-name', 'stream_syncer_wasm', 'target/wasm32-unknown-unknown/release/stream_syncer_wasm.wasm'])
    await hardenGeneratedGlue()
  })()
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildWasm()
