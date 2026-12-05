import { access, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { _electron } from '@playwright/test'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const evidence = path.join(root, '.runtime-cache/codex-s2b-20261101/validation')
const width = Number(process.argv[2] ?? 313)
if (![313, 576].includes(width)) throw new Error('Expected output width 313 or 576')
const height = Math.round(width * 128 / 226)
const mode = process.argv[3] ?? 'sequence'
if (!['sequence', 'profile', 'diagnostic'].includes(mode)) {
  throw new Error(`Unsupported sequence mode "${mode}": expected sequence, profile, or diagnostic`)
}
const profiling = mode === 'profile'
const diagnosticBudgetBypassed = mode === 'diagnostic'
const splitArg = process.argv[4]
if (splitArg !== undefined && splitArg !== 'split') {
  throw new Error(`Unsupported fourth argument "${splitArg}": expected "split" or omit`)
}
const splitSubmission = splitArg === 'split'
const frameCount = profiling ? 40 : 120

for (let index = 1; index <= frameCount; index++) {
  const framePath = path.join(evidence, 'input', `frame-${String(index).padStart(3, '0')}.png`)
  try {
    await access(framePath)
  } catch {
    throw new Error(`Missing required S2B sequence input frame: ${framePath}`)
  }
}

const output = path.join(evidence, `${profiling ? 'profile' : diagnosticBudgetBypassed ? 'diagnostic' : 'sequence'}-${width}${splitSubmission ? '-split' : ''}`)
const profile = path.join(evidence, `sequence-${width}-profile`)
await mkdir(output, { recursive: true })
await mkdir(profile, { recursive: true })

function mustReplace(source, pattern, replacement, label) {
  const next = source.replace(pattern, replacement)
  if (next === source) throw new Error(`S2B sequence profiler transform failed to match anchor: ${label}`)
  return next
}

function mustReplaceAll(source, pattern, replacement, label) {
  const next = source.replaceAll(pattern, replacement)
  if (next === source) throw new Error(`S2B sequence profiler transform failed to match anchor: ${label}`)
  return next
}

const profiler = {
  name: 's2b-isolated-profiler',
  enforce: 'pre',
  transform(code, id) {
    if ((!profiling && !diagnosticBudgetBypassed && !splitSubmission) || !id.replaceAll('\\', '/').endsWith('/src/media/upscale/renderer.ts')) return
    let transformed = code
    if (profiling) {
      transformed = mustReplace(transformed, 'type: \'timestamp\', count: 2', 'type: \'timestamp\', count: 4', 'timestamp query count')
      transformed = mustReplaceAll(transformed, 'size: 16, usage: bufferUsage.', 'size: 32, usage: bufferUsage.', 'timestamp buffer size')
      transformed = mustReplace(
        transformed,
        'this.span!.encode(encoder, source)',
        'this.span!.encode(encoder, source, timer ? { querySet: timer.query, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } : undefined)',
        'SPAN timestamp writes',
      )
      transformed = mustReplace(transformed, 'encoder.resolveQuerySet(timer.query, 0, 2, timer.resolve, 0)', 'encoder.resolveQuerySet(timer.query, 0, 4, timer.resolve, 0)', 'resolveQuerySet count')
      transformed = mustReplace(transformed, 'encoder.copyBufferToBuffer(timer.resolve, 0, timer.read, 0, 16)', 'encoder.copyBufferToBuffer(timer.resolve, 0, timer.read, 0, 32)', 'copyBufferToBuffer size')
      transformed = mustReplace(
        transformed,
        'const duration = Number(times[1]! - times[0]!) / 1e6',
        'const duration = Number(times[1]! - times[0]!) / 1e6; (globalThis.__s2Profile ??= []).push({ total: duration, span: infer ? Number(times[3]! - times[2]!) / 1e6 : 0, inferred: infer })',
        'profile sample push',
      )
    }
    if (diagnosticBudgetBypassed) {
      transformed = mustReplace(
        transformed,
        /const downgrade = this\.timing === 'queue-latency'[\s\S]*?: this\.controller\.observe\(milliseconds, this\.frameInterval\)/,
        'const downgrade = null',
        'diagnostic budget bypass (both timestamp and queue-latency)',
      )
    }
    if (splitSubmission) {
      transformed = mustReplace(transformed, 'const encoder = this.device.createCommandEncoder()', 'let encoder = this.device.createCommandEncoder()', 'split encoder declaration')
      transformed = mustReplace(
        transformed,
        /(this\.draw\(encoder, crop, null, timer[^\n]+\n)/,
        '$1      this.device.queue.submit([encoder.finish()]); encoder = this.device.createCommandEncoder();\n',
        'split crop submission',
      )
    }
    return transformed
  },
}

const server = await createServer({ configFile: false, root, publicDir: false, plugins: [profiler], cacheDir: path.join(evidence, 'vite-cache'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } })
await server.listen()
const url = `http://127.0.0.1:${server.httpServer.address().port}/.runtime-cache/codex-s2b-20261101/validation/sequence.html`
const windowTitle = `测试 · S2B 序列校验 (${mode}-${width}${splitSubmission ? '-split' : ''})`
await writeFile(path.join(evidence, 'sequence.html'), `<!doctype html><html><head><title>${windowTitle}</title></head><body></body></html>`)
const main = path.join(evidence, `sequence-${width}-main.cjs`)
await writeFile(main, `const {app,BrowserWindow}=require('electron');app.setPath('userData',${JSON.stringify(profile)});app.setPath('sessionData',${JSON.stringify(profile)});app.commandLine.appendSwitch('disable-accelerated-video-decode');app.whenReady().then(()=>{const w=new BrowserWindow({width:1400,height:900,show:false,title:${JSON.stringify(windowTitle)},webPreferences:{backgroundThrottling:false}});w.loadURL(${JSON.stringify(url)});w.showInactive();});`)
const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => key !== 'ELECTRON_RUN_AS_NODE' && value !== undefined))
env.TEMP = env.TMP = profile
env.STREAM_SYNC_USER_DATA_DIR = profile
env.STREAM_SYNC_WINDOW_TAG = windowTitle
let application
let ownedMainPid = 0
const watchdog = setTimeout(() => {
  console.error('Owned sequence test exceeded 29s deadline')
  const pid = ownedMainPid || application?.process().pid
  if (pid) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 1000, stdio: 'ignore' })
  process.exit(1)
}, 28_000)
const started = performance.now()
try {
  application = await _electron.launch({ args: [main, '--disable-accelerated-video-decode', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'], cwd: root, env, timeout: 10_000 })
  ownedMainPid = await application.evaluate(() => process.pid)
  await writeFile(path.join(output, 'adapter.json'), JSON.stringify(await application.evaluate(async ({ app }) => app.getGPUInfo('complete')), null, 2) + '\n')
  const page = await application.firstWindow({ timeout: 10_000 })
  page.on('pageerror', error => console.error(error.message))
  page.on('console', message => console.log(message.text()))
  await page.waitForURL(url)
  await page.exposeFunction('saveSequenceFrame', async (index, data) => {
    await writeFile(path.join(output, `frame-${String(index).padStart(3, '0')}.png`), Buffer.from(data, 'base64'))
  })
  await page.exposeFunction('saveStill', async (name, data) => {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid still name')
    await writeFile(path.join(output, `${name}.png`), Buffer.from(data, 'base64'))
  })
  const report = await page.evaluate(async ({ width, height, frameCount, profiling, diagnosticBudgetBypassed }) => {
    const { CameraUpscaler } = await import('/src/media/upscale/renderer.ts')
    console.log('Sequence modules loaded')
    const images = await Promise.all(Array.from({ length: frameCount }, async (_, index) => {
      const response = await fetch(`./input/frame-${String(index + 1).padStart(3, '0')}.png`)
      if (!response.ok) throw new Error(`Failed to fetch input frame ${index + 1}: ${response.status}`)
      return createImageBitmap(await response.blob())
    }))
    const source = document.createElement('canvas')
    source.width = 226; source.height = 128
    const drawing = source.getContext('2d')
    drawing.drawImage(images[0], 0, 0)
    const stream = source.captureStream(0)
    const track = stream.getVideoTracks()[0]
    const video = document.createElement('video')
    video.muted = true; video.srcObject = stream; document.body.append(video)
    track.requestFrame()
    await video.play()
    console.log('Sequence video ready')
    const nativeCallback = video.requestVideoFrameCallback.bind(video)
    const callbacks = new Map()
    let sequence = 0
    video.requestVideoFrameCallback = callback => { callbacks.set(++sequence, callback); return sequence }
    video.cancelVideoFrameCallback = id => { callbacks.delete(id) }
    const driveCallbacks = (now, mediaTime, presentedFrames) => {
      const pending = [...callbacks.values()]
      callbacks.clear()
      for (const callback of pending) callback(now, { mediaTime, presentedFrames })
    }
    const failures = []
    const frames = []
    const savedPerformance = []
    const comparison = document.createElement('canvas')
    const header = diagnosticBudgetBypassed ? 46 : 26
    comparison.width = width * 3; comparison.height = height + header
    const ctx = comparison.getContext('2d')
    const still = document.createElement('canvas'); still.width = width; still.height = height
    const stillContext = still.getContext('2d')
    const pixels = result => new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height)
    const save = async (name, result) => {
      stillContext.putImageData(pixels(result), 0, 0)
      await window.saveStill(name, still.toDataURL('image/png').split(',')[1])
    }
    const withDeadline = (start, deadline, label) => {
      const remaining = deadline - performance.now()
      if (remaining <= 0) return Promise.reject(new Error(`${label} exceeded frame deadline`))
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} exceeded frame deadline`)), remaining)
        Promise.resolve().then(start).then(
          value => { clearTimeout(timer); resolve(value) },
          error => { clearTimeout(timer); reject(error) },
        )
      })
    }
    for (const tier of ['performance', 'quality']) {
      const canvas = document.createElement('canvas'); document.body.append(canvas)
      const renderer = await CameraUpscaler.create({
        canvas,
        video,
        options: { crop: { x: 0, y: 0, width: 226, height: 128 }, cssWidth: width, cssHeight: height, dpr: 1, tier },
        onFailure: reason => failures.push({ tier, reason }),
        onDowngrade: next => failures.push({ tier, downgrade: next }),
      })
      // Bounded warmup for BOTH tiers until prepared & first frame confirmed (plus SPAN ready on quality).
      const warmupDeadline = performance.now() + 10_000
      let warmupTick = 0
      while (true) {
        const diag = renderer.diagnostics()
        const ready = diag.presented && (tier !== 'quality' || (diag.effectiveTier === 'quality' && diag.inferenceFrames > 0))
        if (ready) break
        if (failures.length) throw new Error(JSON.stringify(failures))
        if (performance.now() > warmupDeadline) throw new Error(`Warmup deadline exceeded for tier ${tier}: ${JSON.stringify(diag)}`)
        warmupTick++
        driveCallbacks(-1000 + warmupTick, -1 / 60 - warmupTick * 1e-4, warmupTick)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      video.dispatchEvent(new Event('seeking'))
      console.log(`Sequence ${tier} ready`)
      let qualityInputIndex = 0
      let previousInferenceFrames = renderer.diagnostics().inferenceFrames
      let nextExpectedInference = -Infinity
      for (let index = 0; index < images.length; index++) {
        const frameDeadline = performance.now() + 5_000
        const expectedNow = index * 1000 / 60
        const expectedMediaTime = (index + 1) / 60
        const expectInference = tier === 'quality' && (index === 0 || expectedNow >= nextExpectedInference - 0.5)
        const decoded = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Decode timeout at ${tier} frame ${index}`)), Math.max(100, frameDeadline - performance.now()))
          nativeCallback(() => { clearTimeout(timer); resolve() })
        })
        drawing.drawImage(images[index], 0, 0); track.requestFrame()
        await decoded
        if (index % 30 === 0) console.log(`Sequence ${tier} frame ${index}`)
        // Drive exact synthetic (now, mediaTime), replaying the same pair if an async prepare deferred it.
        while (true) {
          driveCallbacks(expectedNow, expectedMediaTime, index + 1)
          const diag = renderer.diagnostics()
          if (diag.presented && diag.lastMediaTime === expectedMediaTime) break
          if (failures.some(failure => failure.reason)) throw new Error(JSON.stringify({ failures, diagnostics: diag }))
          if (performance.now() > frameDeadline) throw new Error(`Frame ${index} (${tier}) commit deadline exceeded: ${JSON.stringify(diag)}`)
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        const result = await withDeadline(() => renderer.readback(), frameDeadline, `Frame ${index} (${tier}) processed readback`)
        const original = await withDeadline(() => renderer.readback(true), frameDeadline, `Frame ${index} (${tier}) original readback`)
        const { histogram, samples, ...diagnostics } = renderer.diagnostics()
        if (tier === 'performance') {
          savedPerformance.push({ original: pixels(original), processed: pixels(result), diagnostics })
          if ([0, 30, 60, 90].includes(index)) { await save(`off-${String(index).padStart(3, '0')}`, original); await save(`performance-${String(index).padStart(3, '0')}`, result) }
        } else {
          const inferenceDelta = diagnostics.inferenceFrames - previousInferenceFrames
          if (diagnostics.effectiveTier === 'quality') {
            const expectedDelta = expectInference ? 1 : 0
            if (inferenceDelta !== expectedDelta) {
              throw new Error(`Unexpected SPAN inference delta at frame ${index}: expected ${expectedDelta}, got ${inferenceDelta} (total ${diagnostics.inferenceFrames})`)
            }
            if (expectInference) nextExpectedInference = expectedNow + 1000 / 30
          } else {
            if (inferenceDelta !== 0) {
              throw new Error(`Unexpected SPAN inference while downgraded to ${diagnostics.effectiveTier} at frame ${index}: delta=${inferenceDelta}`)
            }
            if (diagnosticBudgetBypassed) {
              throw new Error(`Quality tier unexpectedly downgraded to ${diagnostics.effectiveTier} under diagnostic budget bypass at frame ${index}`)
            }
          }
          if (inferenceDelta === 1) qualityInputIndex = index
          previousInferenceFrames = diagnostics.inferenceFrames
          ctx.fillStyle = '#171717'; ctx.fillRect(0, 0, comparison.width, comparison.height)
          ctx.fillStyle = '#eeeeee'; ctx.font = '12px sans-serif'
          ctx.putImageData(savedPerformance[index].original, 0, header)
          ctx.putImageData(savedPerformance[index].processed, width, header)
          ctx.putImageData(pixels(result), width * 2, header)
          const labels = [`OFF / f${index}`, `FSR 1 + temporal / f${index}`, diagnostics.effectiveTier === 'quality' ? `SPAN + temporal / f${qualityInputIndex}` : `AUTO FALLBACK FSR / f${index}`]
          labels.forEach((label, panel) => ctx.fillText(label, panel * width + 5, 17))
          if (diagnosticBudgetBypassed) { ctx.fillStyle = '#ffb66d'; ctx.fillText('DIAGNOSTIC ONLY: budget bypassed. Normal app may downgrade to FSR.', 5, 36) }
          await window.saveSequenceFrame(index, comparison.toDataURL('image/png').split(',')[1])
          if ([0, 30, 60, 90].includes(index)) { await save(`quality-${String(index).padStart(3, '0')}`, result); await save(`quality-matched-original-${String(index).padStart(3, '0')}`, original) }
          frames.push({ index, inputMediaTime: expectedMediaTime, qualityInputIndex, performance: savedPerformance[index].diagnostics, quality: diagnostics })
        }
        if (failures.some(failure => failure.reason)) throw new Error(JSON.stringify({ failures, diagnostics }))
      }
      renderer.dispose(); canvas.remove()
    }
    track.stop(); video.remove(); images.forEach(image => image.close())
    const profileSamples = globalThis.__s2Profile ?? []
    if (profiling && !profileSamples.some(sample => sample.inferred === true && Number.isFinite(sample.span) && sample.span > 0)) {
      throw new Error(`Profiling mode collected no valid SPAN inference samples: ${JSON.stringify(profileSamples.slice(0, 5))}`)
    }
    return { width, height, count: frames.length, diagnosticBudgetBypassed, sourceCrop: { x: 0, y: 465, width: 226, height: 128 }, sourceStartSeconds: 30, sourceFps: 60, failures, frames, profile: profileSamples }
  }, { width, height, frameCount, profiling, diagnosticBudgetBypassed })
  report.elapsedMilliseconds = performance.now() - started
  report.method = 'Exact consecutive ffmpeg-decoded frames at t30, crop exact=1, PNG -> canvas.captureStream -> real HTMLVideoElement external texture. Both tiers warm up to presented state before measuring; controlled requestVideoFrameCallback drives deterministic (now, mediaTime) pairs with bounded per-frame deadlines and exact driven-frame verification.'
  await writeFile(path.join(output, 'sequence.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ width, count: report.count, elapsedMilliseconds: report.elapsedMilliseconds, failures: report.failures }))
} finally {
  await application?.close().catch(() => {})
  await server.close()
  clearTimeout(watchdog)
}
