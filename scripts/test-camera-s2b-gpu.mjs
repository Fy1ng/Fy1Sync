import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { _electron } from '@playwright/test'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const evidence = path.join(root, '.runtime-cache/codex-s2b-20261101/validation')
const precision = process.argv[2] ?? 'f16'
const textureFormat = 'rgba16float'
const visible = process.argv[4] === 'visible'
const temporalPrefix = process.argv[5] === 'temporal'
if (!['f16', 'f32'].includes(precision)) throw new Error('Expected f16 or f32')

const spanManifest = JSON.parse(await readFile(path.join(root, 'src/media/upscale/models/live-action-span.json'), 'utf8'))
const referenceManifestPath = path.join(evidence, 'reference/reference.json')
try {
  await access(referenceManifestPath)
} catch {
  throw new Error(`Missing required S2B reference manifest: ${referenceManifestPath}. Generate reference tensors with scripts/test-camera-s2b-reference.py first.`)
}
const references = JSON.parse(await readFile(referenceManifestPath, 'utf8'))
if (references.modelSha256 !== spanManifest.sourceSha256) {
  throw new Error(`Reference modelSha256 mismatch: expected ${spanManifest.sourceSha256}, got ${references.modelSha256}`)
}
if (!Array.isArray(references.cases) || references.cases.length === 0) {
  throw new Error(`Invalid S2B reference manifest (no cases): ${referenceManifestPath}`)
}
for (const testCase of references.cases) {
  for (const suffix of ['input.f32', 'reference.f32']) {
    const tensorPath = path.join(evidence, 'reference', `${testCase.name}-${suffix}`)
    try {
      await access(tensorPath)
    } catch {
      throw new Error(`Missing required S2B reference tensor: ${tensorPath}`)
    }
  }
}

await mkdir(evidence, { recursive: true })
const profile = path.join(evidence, `gpu-${precision}-profile`)
await mkdir(profile, { recursive: true })
const windowTitle = `测试 · S2B GPU 校验 (${precision}${temporalPrefix ? '+temporal' : ''})`
const html = path.join(evidence, 'gpu.html')
await writeFile(html, `<!doctype html><html><head><title>${windowTitle}</title></head><body><h1>S2b isolated GPU validation</h1></body></html>`)
const server = await createServer({ configFile: false, root, publicDir: false, cacheDir: path.join(evidence, 'vite-cache'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } })
await server.listen()
const address = server.httpServer.address()
const url = `http://127.0.0.1:${address.port}/.runtime-cache/codex-s2b-20261101/validation/gpu.html`
const main = path.join(evidence, `gpu-${precision}-main.cjs`)
await writeFile(main, `const {app,BrowserWindow}=require('electron');\napp.setPath('userData',${JSON.stringify(profile)});app.setPath('sessionData',${JSON.stringify(profile)});\napp.commandLine.appendSwitch('disable-accelerated-video-decode');\napp.whenReady().then(()=>{const w=new BrowserWindow({width:1000,height:700,show:false,title:${JSON.stringify(windowTitle)},webPreferences:{backgroundThrottling:false}});w.loadURL(${JSON.stringify(url)});${visible ? 'w.showInactive();' : ''}});\n`)
const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => key !== 'ELECTRON_RUN_AS_NODE' && value !== undefined))
env.TEMP = env.TMP = profile
env.STREAM_SYNC_USER_DATA_DIR = profile
env.STREAM_SYNC_WINDOW_TAG = windowTitle
let application
let ownedMainPid = 0
// A hard, owned-process deadline includes launch, model compilation and all sampling.
const watchdog = setTimeout(() => {
  console.error('Owned GPU test exceeded 29s deadline')
  const pid = ownedMainPid || application?.process().pid
  if (pid) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 1000, stdio: 'ignore' })
  process.exit(1)
}, 28_000)
const started = performance.now()
try {
  application = await _electron.launch({ args: [main, '--disable-accelerated-video-decode'], cwd: root, env, timeout: 10_000 })
  ownedMainPid = await application.evaluate(() => process.pid)
  await writeFile(path.join(evidence, `gpu-${precision}-adapter.json`), JSON.stringify(await application.evaluate(async ({ app }) => app.getGPUInfo('complete')), null, 2) + '\n')
  const page = await application.firstWindow({ timeout: 10_000 })
  page.on('pageerror', error => console.error(error.message))
  page.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
  await page.waitForURL(url)
  const result = await page.evaluate(async ({ precision, cases, textureFormat, temporalPrefix }) => {
    const { SpanModel } = await import('/src/media/upscale/span.ts')
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) throw new Error('No WebGPU adapter')
    const requiredFeatures = ['timestamp-query', ...(precision === 'f16' ? ['shader-f16'] : [])]
    const device = await adapter.requestDevice({ requiredFeatures })
    const errors = []
    device.addEventListener('uncapturederror', event => { errors.push(event.error.message); console.error(event.error.message) })
    const model = await SpanModel.create(device, precision)
    const temporal = temporalPrefix ? await (await import('/src/media/upscale/temporal.ts')).TemporalCleaner.create(device) : null
    const query = device.createQuerySet({ type: 'timestamp', count: 2 })
    const resolved = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    const timeRead = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const floats = async name => {
      const response = await fetch(`./reference/${name}`)
      if (!response.ok) throw new Error(`Failed to fetch reference tensor ${name}: ${response.status}`)
      return new Float32Array(await response.arrayBuffer())
    }
    const values = []
    const timings = []
    for (const testCase of cases) {
      const { name, width, height } = testCase
      const rgb = await floats(`${name}-input.f32`)
      const expected = await floats(`${name}-reference.f32`)
      const expectedInputLength = width * height * 3
      const expectedOutputLength = width * height * 4 * 3
      if (rgb.length !== expectedInputLength) {
        throw new Error(`Reference input tensor length mismatch for ${name}: expected ${expectedInputLength}, got ${rgb.length}`)
      }
      if (expected.length !== expectedOutputLength) {
        throw new Error(`Reference output tensor length mismatch for ${name}: expected ${expectedOutputLength}, got ${expected.length}`)
      }
      const rgba = new Float32Array(width * height * 4)
      for (let p = 0; p < width * height; p++) { rgba.set(rgb.subarray(p * 3, p * 3 + 3), p * 4); rgba[p * 4 + 3] = 1 }
      const bytes = textureFormat === 'rgba16float' ? 2 : 4
      const input = device.createTexture({ size: [width, height], format: textureFormat, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING })
      device.queue.writeTexture({ texture: input }, bytes === 2 ? new Float16Array(rgba) : rgba, { bytesPerRow: width * 4 * bytes }, [width, height])
      const output = model.prepare(width, height, textureFormat)
      temporal?.prepare({ width, height })
      const row = Math.ceil(width * 2 * 4 * bytes / 256) * 256
      const pixels = device.createBuffer({ size: row * height * 2, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const repetitions = name === 'camera' ? 36 : 1
      for (let iteration = -4; iteration < repetitions; iteration++) {
        const encoder = device.createCommandEncoder()
        const source = temporal ? temporal.encode(encoder, input) : input
        model.encode(encoder, source, { querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
        encoder.resolveQuerySet(query, 0, 2, resolved, 0)
        encoder.copyBufferToBuffer(resolved, 0, timeRead, 0, 16)
        if (iteration === repetitions - 1) encoder.copyTextureToBuffer({ texture: output }, { buffer: pixels, bytesPerRow: row, rowsPerImage: height * 2 }, [width * 2, height * 2])
        device.queue.submit([encoder.finish()])
        await timeRead.mapAsync(GPUMapMode.READ)
        const stamps = new BigUint64Array(timeRead.getMappedRange())
        if (name === 'camera' && iteration >= 0) timings.push(Number(stamps[1] - stamps[0]) / 1e6)
        timeRead.unmap()
      }
      await pixels.mapAsync(GPUMapMode.READ)
      const actual = bytes === 2 ? new Float16Array(pixels.getMappedRange()) : new Float32Array(pixels.getMappedRange())
      let maximum = 0, absolute = 0, squared = 0, nonfinite = 0, nonfiniteReference = 0, location = null
      for (let y = 0; y < height * 2; y++) for (let x = 0; x < width * 2; x++) for (let c = 0; c < 3; c++) {
        const value = actual[y * row / bytes + x * 4 + c]
        const reference = expected[(y * width * 2 + x) * 3 + c]
        if (!Number.isFinite(value)) nonfinite++
        if (!Number.isFinite(reference)) nonfiniteReference++
        const difference = Math.abs(value - reference)
        if (difference > maximum) { maximum = difference; location = { x, y, channel: c, actual: value, expected: reference } }
        absolute += difference; squared += difference * difference
      }
      values.push({ name, width, height, comparedValues: width * height * 12, maximumAbsoluteError: maximum, meanAbsoluteError: absolute / expected.length, rmse: Math.sqrt(squared / expected.length), nonfinite, nonfiniteReference, location })
      pixels.unmap(); pixels.destroy(); input.destroy()
    }
    model.dispose(); temporal?.dispose(); query.destroy(); resolved.destroy(); timeRead.destroy(); device.destroy()
    const sorted = [...timings].sort((a, b) => a - b)
    return {
      precision, textureFormat, temporalPrefix, adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description },
      features: [...adapter.features], values, errors,
      gpu: { method: 'timestamp-query', input: [226, 128], warmup: 4, count: timings.length, p50: sorted[Math.floor((sorted.length - 1) * .5)], p95: sorted[Math.floor((sorted.length - 1) * .95)], max: sorted.at(-1), samples: timings },
      boundary: 'Full production SpanModel.encode, true weights, all convolutions/activations/skip/concat/shuffle/clip. Excludes video import, temporal and display resize. rgba16float input/output matches production texture precision; f16 uses half features/weights/shared memory with float32 accumulation and activation.',
    }
  }, { precision, cases: references.cases, textureFormat, temporalPrefix })
  const thresholds = temporalPrefix
    ? { maxMae: 0.05, maxAe: 0.25 }
    : precision === 'f32'
      ? { maxMae: 0.005, maxAe: 0.02 }
      : { maxMae: 0.02, maxAe: 0.1 }
  result.thresholds = thresholds
  result.elapsedMilliseconds = performance.now() - started
  result.reference = references
  await writeFile(path.join(evidence, `gpu-${precision}${textureFormat === 'rgba16float' ? '-rgba16float' : ''}${visible ? '-visible' : ''}${temporalPrefix ? '-temporal' : ''}.json`), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
  const failingCases = result.values.filter(value =>
    value.nonfinite > 0
    || value.nonfiniteReference > 0
    || !Number.isFinite(value.meanAbsoluteError)
    || !Number.isFinite(value.maximumAbsoluteError)
    || value.meanAbsoluteError > thresholds.maxMae
    || value.maximumAbsoluteError > thresholds.maxAe,
  )
  if (result.errors.length || failingCases.length) {
    throw new Error(`GPU validation failed (errors=${result.errors.length}, failingCases=${JSON.stringify(failingCases)})`)
  }
} finally {
  await application?.close().catch(() => {})
  await server.close()
  clearTimeout(watchdog)
}
