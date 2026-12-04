// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import * as bitmap from '../core/bitmapCodec'
import * as image from '../core/imageOps'
import * as segmentation from '../core/segmentation'
import glyphPriors from '../recognition/basicGlyphPriors.json'
import * as wasm from './pkg/stream_syncer_wasm.js'
import { checkParity, wasmCall } from './test-helpers'

const wasmExports = wasm.initSync({
  module: readFileSync(join(process.cwd(), 'src/wasm/pkg/stream_syncer_wasm_bg.wasm')),
})

describe('compiled WASM zero-copy boundary and cross-language edge parity', () => {
  it('rejects unknown ops, oversized JSON, oversized source, and oversized camera/tick buffers without growing WASM memory', () => {
    const rec = new wasm.BasicClockRecognizer(JSON.stringify(glyphPriors))
    const tick = new wasm.TickMomentDetector()
    try {
      const beforeBytes = wasmExports.memory.buffer.byteLength

      expect(() => wasm.dispatch('unknownOp', 'x'.repeat(40_000_000))).toThrow(/unknown operation/u)
      expect(() => wasm.dispatch('parseCountdown', ' '.repeat(2_000_000))).toThrow(/上限|exceeds/u)
      expect(() => wasm.dispatch('toGrayscale', '[[0,0,0,0], 1.5, 1]')).toThrow()
      expect(() => new wasm.ClockJumpDetector('a'.repeat(65), '{}')).toThrow(/上限/u)
      expect(() => new wasm.ClockJumpDetector('official', ' '.repeat(70_000))).toThrow(/上限/u)

      const hugeBytes = new Uint8Array(50_000_000)
      expect(() => wasm.tighten_camera(hugeBytes, 10, 10, '{}')).toThrow()
      expect(() => wasm.tighten_camera(new Uint8Array(4 * 4 * 4 * 3), 4.5, 4, '{}')).toThrow()
      expect(() => wasm.tighten_camera(new Uint8Array(4 * 4 * 4 * 3), 4, 4, ' '.repeat(70_000))).toThrow()

      expect(() => tick.push(hugeBytes, 10, 10, 1)).toThrow()
      expect(() => tick.push(new Uint8Array(16), 4.5, 4, 1)).toThrow()

      expect(() => new wasm.BasicClockRecognizer(' '.repeat(1_000_001))).toThrow(/上限/u)
      expect(() => rec.set_roi(' '.repeat(1025))).toThrow(/上限/u)
      expect(() => rec.push(hugeBytes, 10, 10.5, 0, 1000, 0, false)).toThrow()
      expect(() => rec.push(new Uint8Array(16), 4, 4, 0, 1000, 0, false)).toThrow()

      // Oversized raw invalid dimension error is bounded (<= 256 bytes) and does not echo raw payload.
      let dimErr = ''
      try {
        wasm.dispatch('toGrayscale', `[[0,0,0,0], "${'z'.repeat(10_000)}", 1]`)
      } catch (err) {
        dimErr = String(err)
      }
      expect(dimErr.length).toBeGreaterThan(0)
      expect(dimErr.length).toBeLessThanOrEqual(256)
      expect(dimErr).not.toContain('zzzz')

      // Non-object clockJump operations return normal errors instead of WASM traps.
      for (const badOp of ['123', '"bad"', 'true', '[]', 'null']) {
        expect(() => wasm.dispatch('clockJump', `[{"source":"official","operations":[${badOp}]}]`)).toThrow(/object/u)
        expect(() => wasm.dispatch('clockJumpSequence', `[{"source":"official","operations":[${badOp}]}]`)).toThrow(/object/u)
      }

      const afterBytes = wasmExports.memory.buffer.byteLength
      expect(afterBytes).toBe(beforeBytes)

      // Escaped wrong-type string elements (~960 KiB) in RGBA, image, and template mask byte arrays
      // reject immediately with a fixed short error and ZERO secondary WASM heap growth while
      // `input_json` is live (no Serde unescape buffer or multi-hundred-KiB diagnostic allocation).
      const escapedBadElem = `"${'\\u0041'.repeat(160_000)}"`
      const validMaskJson = JSON.stringify(new Array(1536).fill(0))
      expect(() => wasm.dispatch('toGrayscale', `[[${escapedBadElem}], 1, 1]`)).toThrow(
        /^expected integer byte in 0\.\.=255$/u,
      )
      const afterSingleInputBuffer = wasmExports.memory.buffer.byteLength
      expect(() => wasm.dispatch('toGrayscale', `[[${escapedBadElem}], 1, 1]`)).toThrow(
        /^expected integer byte in 0\.\.=255$/u,
      )
      expect(() =>
        wasm.dispatch(
          'binarize',
          `[{"data":[${escapedBadElem}],"width":1,"height":1},{"scale":1,"threshold":128,"invert":false}]`,
        ),
      ).toThrow(/^expected integer byte in 0\.\.=255$/u)
      expect(() =>
        wasm.dispatch(
          'matchGlyph',
          `[${validMaskJson},{"chars":["0"],"masks":[["0",[[${escapedBadElem}]]]]}]`,
        ),
      ).toThrow(/^expected integer byte in 0\.\.=255$/u)
      expect(wasmExports.memory.buffer.byteLength).toBe(afterSingleInputBuffer)
    } finally {
      tick.free()
      rec.free()
    }
  })

  it('uses captured intrinsics on unwarmed glue, memory growth, and freed-object throws even when prototypes are tampered', async () => {
    const buf = new Uint8Array(16)
    let getterTouched = false
    Object.defineProperty(buf, 'byteLength', {
      configurable: true,
      get() {
        getterTouched = true
        return 16
      },
    })
    Object.defineProperty(buf, 'subarray', {
      configurable: true,
      get() {
        getterTouched = true
        throw new Error('subarray getter should not be accessed')
      },
    })
    Object.defineProperty(buf, 'constructor', {
      configurable: true,
      get() {
        getterTouched = true
        return { [Symbol.species]: Uint8Array }
      },
    })

    const tick = new wasm.TickMomentDetector()
    try {
      expect(JSON.parse(tick.push(buf, 4, 4, 0))).toBeNull()
      expect(getterTouched).toBe(false)

      // Proxy around Uint8Array fails internal brand check before reading any element.
      let proxyRead = false
      const proxied = new Proxy(new Uint8Array(16), {
        get(target, prop, receiver) {
          proxyRead = true
          return Reflect.get(target, prop, receiver)
        },
      })
      expect(() => tick.push(proxied, 4, 4, 1)).toThrow()
      expect(proxyRead).toBe(false)
    } finally {
      tick.free()
    }

    // Load a fresh UN-WARMED WASM module instance (cachedDataViewMemory0 === null) and tamper ALL
    // built-in prototypes BEFORE the very first call, then exercise:
    //   1. Un-warmed first dispatch + controlled error
    //   2. Real WASM linear memory growth WHILE tampered (invalidates & rebuilds DataView cache)
    //   3. Throwing via __wbindgen_throw -> decodeText on an already-freed BasicClockRecognizer
    //   4. TickMomentDetector, BasicClockRecognizer, and tighten_camera normal & error paths
    vi.resetModules()
    const freshWasm = await import('./pkg/stream_syncer_wasm.js')
    const freshExports = freshWasm.initSync({
      module: readFileSync(join(process.cwd(), 'src/wasm/pkg/stream_syncer_wasm_bg.wasm')),
    })
    const origMemBufDesc = Object.getOwnPropertyDescriptor(WebAssembly.Memory.prototype, 'buffer')!
    const getFreshMemBuffer = origMemBufDesc.get!.bind(freshExports.memory)
    const readMemByteLength = () => getFreshMemBuffer().byteLength
    const memBefore = readMemByteLength()

    const origSubarray = Uint8Array.prototype.subarray
    const origSet = Uint8Array.prototype.set
    const origSpeciesDesc = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.species)
    const origCharCodeAt = String.prototype.charCodeAt
    const origEncodeInto = TextEncoder.prototype.encodeInto
    const origDecode = TextDecoder.prototype.decode
    const origFnCall = Function.prototype.call
    const origDvGetInt32 = DataView.prototype.getInt32
    const origDvBufDesc = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')
    const origAbDetachedDesc = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')
    const origArrayPush = Array.prototype.push
    const origFrRegister =
      typeof FinalizationRegistry === 'undefined' ? undefined : FinalizationRegistry.prototype.register
    const origFrUnregister =
      typeof FinalizationRegistry === 'undefined' ? undefined : FinalizationRegistry.prototype.unregister
    const origError = globalThis.Error

    const priorsJson = JSON.stringify(glyphPriors)
    const validGray = new Uint8Array(16)
    const bigGray = new Uint8Array(1024 * 1024).fill(128)
    const validRgba = new Uint8Array(4 * 4 * 4)
    const validCam = new Uint8Array(4 * 4 * 4 * 3)
    const roughJson = JSON.stringify({ x: 0, y: 0, w: 1, h: 1 })

    let tamperHit: string | null = null
    const trap = (name: string) => () => {
      tamperHit = name
      throw new origError(`tampered ${name} should not be called`)
    }

    let dispatchOut = ''
    let dispatchErr: unknown = null
    let freedErr: unknown = null
    let tickOut = ''
    let recOut = ''
    let camOut = ''
    let memAfterGrowth = memBefore
    const held: InstanceType<typeof freshWasm.BasicClockRecognizer>[] = []
    let freshTick: InstanceType<typeof freshWasm.TickMomentDetector> | null = null
    let freshRec: InstanceType<typeof freshWasm.BasicClockRecognizer> | null = null

    try {
      Uint8Array.prototype.subarray = trap('Uint8Array.prototype.subarray') as never
      Uint8Array.prototype.set = trap('Uint8Array.prototype.set') as never
      Object.defineProperty(Uint8Array, Symbol.species, {
        configurable: true,
        get: trap('Uint8Array[Symbol.species]'),
      })
      String.prototype.charCodeAt = trap('String.prototype.charCodeAt') as never
      TextEncoder.prototype.encodeInto = trap('TextEncoder.prototype.encodeInto') as never
      TextDecoder.prototype.decode = trap('TextDecoder.prototype.decode') as never
      Function.prototype.call = trap('Function.prototype.call') as never
      DataView.prototype.getInt32 = trap('DataView.prototype.getInt32') as never
      Object.defineProperty(DataView.prototype, 'buffer', {
        configurable: true,
        get: trap('DataView.prototype.buffer'),
      })
      if (origAbDetachedDesc?.configurable) {
        Object.defineProperty(ArrayBuffer.prototype, 'detached', {
          configurable: true,
          get: trap('ArrayBuffer.prototype.detached'),
        })
      }
      Object.defineProperty(WebAssembly.Memory.prototype, 'buffer', {
        configurable: true,
        get: trap('WebAssembly.Memory.prototype.buffer'),
      })
      Array.prototype.push = trap('Array.prototype.push') as never
      Object.defineProperty(Array.prototype, 132, {
        configurable: true,
        get: trap('Array.prototype[132] get'),
        set: trap('Array.prototype[132] set'),
      })
      Object.defineProperty(Object.prototype, 132, {
        configurable: true,
        get: trap('Object.prototype[132] get'),
        set: trap('Object.prototype[132] set'),
      })
      Object.defineProperty(Object.prototype, 127, {
        configurable: true,
        get: trap('Object.prototype[127] get'),
        set: trap('Object.prototype[127] set'),
      })
      if (origFrRegister) {
        FinalizationRegistry.prototype.register = trap('FinalizationRegistry.prototype.register') as never
      }
      if (origFrUnregister) {
        FinalizationRegistry.prototype.unregister = trap('FinalizationRegistry.prototype.unregister') as never
      }
      ;(globalThis as unknown as { Error: unknown }).Error = trap('globalThis.Error')

      // 1. Un-warmed first calls (cachedDataViewMemory0 is null and heap table grows via addHeapObject!).
      dispatchOut = freshWasm.dispatch('parseCountdown', '["1:05"]')
      try {
        freshWasm.dispatch('unknownOp', '[]')
      } catch (err) {
        dispatchErr = err
      }

      // 2. Real memory growth WHILE all prototypes are tampered.
      freshTick = new freshWasm.TickMomentDetector()
      freshTick.push(bigGray, 1024, 1024, 0)
      while (readMemByteLength() <= memBefore && held.length < 32) {
        held[held.length] = new freshWasm.BasicClockRecognizer(priorsJson)
      }
      memAfterGrowth = readMemByteLength()

      // 3. Subsequent calls after memory grew WHILE still tampered.
      freshTick.reset()
      tickOut = freshTick.push(validGray, 4, 4, 1)
      freshRec = new freshWasm.BasicClockRecognizer(priorsJson)
      recOut = freshRec.push(validRgba, 4, 4, 0, 1000, 0, false)
      camOut = freshWasm.tighten_camera(validCam, 4, 4, roughJson)

      // 4. Exercise __wbindgen_throw -> decodeText on an already-freed recognizer WHILE tampered.
      const doomed = new freshWasm.BasicClockRecognizer(priorsJson)
      doomed.free()
      try {
        doomed.reset()
      } catch (err) {
        freedErr = err
      }
    } finally {
      for (const h of held) h.free()
      freshTick?.free()
      freshRec?.free()
      Uint8Array.prototype.subarray = origSubarray
      Uint8Array.prototype.set = origSet
      if (origSpeciesDesc) {
        Object.defineProperty(Uint8Array, Symbol.species, origSpeciesDesc)
      } else {
        delete (Uint8Array as unknown as Record<symbol, unknown>)[Symbol.species]
      }
      String.prototype.charCodeAt = origCharCodeAt
      TextEncoder.prototype.encodeInto = origEncodeInto
      TextDecoder.prototype.decode = origDecode
      Function.prototype.call = origFnCall
      DataView.prototype.getInt32 = origDvGetInt32
      if (origDvBufDesc) {
        Object.defineProperty(DataView.prototype, 'buffer', origDvBufDesc)
      }
      if (origAbDetachedDesc?.configurable) {
        Object.defineProperty(ArrayBuffer.prototype, 'detached', origAbDetachedDesc)
      }
      Object.defineProperty(WebAssembly.Memory.prototype, 'buffer', origMemBufDesc)
      Array.prototype.push = origArrayPush
      delete (Array.prototype as unknown as Record<number, unknown>)[132]
      delete (Object.prototype as unknown as Record<number, unknown>)[132]
      delete (Object.prototype as unknown as Record<number, unknown>)[127]
      if (origFrRegister) {
        FinalizationRegistry.prototype.register = origFrRegister
      }
      if (origFrUnregister) {
        FinalizationRegistry.prototype.unregister = origFrUnregister
      }
      globalThis.Error = origError
    }

    expect(tamperHit).toBeNull()
    expect(memAfterGrowth).toBeGreaterThan(memBefore)
    expect(dispatchOut).toBe('65.0')
    expect(String(dispatchErr)).toMatch(/unknown operation/u)
    expect(freedErr).toBeInstanceOf(origError)
    expect(String((freedErr as Error).message)).toMatch(/null pointer/u)
    expect(JSON.parse(tickOut)).toBeNull()
    expect(JSON.parse(recOut)).toHaveProperty('outcome')
    expect(JSON.parse(camOut)).toHaveProperty('roi')
  })

  it('rejects WASM-memory-aliased buffers before string allocation, survives actual memory growth, and bounds extreme tall frames', () => {
    const aliasedTick = new Uint8Array(wasmExports.memory.buffer, 0, 16)
    const tick = new wasm.TickMomentDetector()
    try {
      expect(() => tick.push(aliasedTick, 4, 4, 0)).toThrow(/线性内存/u)
    } finally {
      tick.free()
    }

    // tighten_camera must reject aliased frames BEFORE allocating/copying rough_json (zero memory growth).
    const beforeAliasBytes = wasmExports.memory.buffer.byteLength
    const aliasedCam = new Uint8Array(wasmExports.memory.buffer, 0, 4 * 4 * 4 * 3)
    const paddedRough = `${' '.repeat(60_000)}{"x":0,"y":0,"w":1,"h":1}`
    expect(() => wasm.tighten_camera(aliasedCam, 4, 4, paddedRough)).toThrow(/线性内存/u)
    expect(wasmExports.memory.buffer.byteLength).toBe(beforeAliasBytes)

    const rec = new wasm.BasicClockRecognizer(JSON.stringify(glyphPriors))
    try {
      const aliasedRgba = new Uint8Array(wasmExports.memory.buffer, 0, 4 * 4 * 4)
      expect(() => rec.push(aliasedRgba, 4, 4, 0, 1000, 0, false)).toThrow(/线性内存/u)
    } finally {
      rec.free()
    }

    // Trigger REAL WASM linear memory growth (assert byteLength strictly increases), then verify subsequent copies succeed.
    const memBeforeGrowth = wasmExports.memory.buffer.byteLength
    const bigWidth = 1024
    const bigHeight = 1024
    const bigValid = new Uint8Array(bigWidth * bigHeight).fill(128)
    const tickGrowth = new wasm.TickMomentDetector()
    try {
      let t = 0
      const held: wasm.BasicClockRecognizer[] = []
      try {
        expect(JSON.parse(tickGrowth.push(bigValid, bigWidth, bigHeight, t++))).toBeNull()
        // If allocator reused free pages, also allocate fresh instances until linear memory strictly grows.
        while (wasmExports.memory.buffer.byteLength <= memBeforeGrowth && held.length < 32) {
          held.push(new wasm.BasicClockRecognizer(JSON.stringify(glyphPriors)))
        }
        expect(wasmExports.memory.buffer.byteLength).toBeGreaterThan(memBeforeGrowth)
      } finally {
        for (const h of held) h.free()
      }
      const smallAfter = new Uint8Array(16).fill(255)
      tickGrowth.reset()
      expect(JSON.parse(tickGrowth.push(smallAfter, 4, 4, t + 1))).toBeNull()
      expect(wasm.dispatch('parseCountdown', '["1:45"]')).toBe('105.0')
    } finally {
      tickGrowth.free()
    }

    // Exercise 32-bit wasm32 source_topology on a 3x100_000 enclosed hole (y_sum > u32::MAX) and want_debug caps.
    const tallRec = new wasm.BasicClockRecognizer(JSON.stringify(glyphPriors))
    try {
      tallRec.set_roi(JSON.stringify({ x: 0, y: 0, w: 1, h: 1 }))
      const w = 3
      const h = 100_000
      const tallRgba = new Uint8Array(w * h * 4).fill(255)
      for (let y = 1; y < h - 1; y += 1) {
        const idx = (y * w + 1) * 4
        tallRgba[idx] = 0
        tallRgba[idx + 1] = 0
        tallRgba[idx + 2] = 0
      }
      const parsed = JSON.parse(tallRec.push(tallRgba, w, h, 0, 1000, 0, true)) as {
        outcome: { status: string; reason?: string }
        debug: unknown
        basic: { preview?: { width: number; height: number; data: number[] } }
      }
      expect(parsed.outcome.status).toBe('failed')
      expect(parsed.debug).toBeNull()
      expect(parsed.basic.preview).toBeDefined()
      expect(parsed.basic.preview!.width).toBeLessThanOrEqual(320)
      expect(parsed.basic.preview!.height).toBeLessThanOrEqual(320)
      expect(parsed.basic.preview!.data.length).toBe(
        parsed.basic.preview!.width * parsed.basic.preview!.height,
      )
    } finally {
      tallRec.free()
    }
  })

  it('maintains exact TS/WASM parity on cropBinary, safe-integer glyph indices, segmentGlyphs runs/options, and bitmap limits', () => {
    const twoRow: image.BinaryImage = {
      data: new Uint8Array([0, 0, 0, 255, 255, 255]),
      width: 3,
      height: 2,
    }
    checkParity('cropBinary', image.cropBinary, [twoRow, { x: 3, y: 0, width: 2, height: 1 }])
    checkParity('cropBinary', image.cropBinary, [twoRow, { x: 0, y: 2, width: 2, height: 1 }])
    checkParity('cropBinary', image.cropBinary, [twoRow, { x: Number.NaN, y: 0, width: 2, height: 1 }])
    expect(() => wasmCall('cropBinary', [{ data: [0, 0, 0], width: 2, height: 2 }, { x: 0, y: 0, width: 1, height: 1 }])).toThrow()

    const boxes: segmentation.GlyphBox[] = [
      { x: 0, y: 0, width: 10, height: 20, ink: 40 },
      { x: 12, y: 0, width: 4, height: 20, ink: 8 },
    ]
    checkParity('mergeGlyphBoxes', segmentation.mergeGlyphBoxes, [boxes, -5_000_000_000, 5_000_000_000])
    checkParity('mergeGlyphBoxes', segmentation.mergeGlyphBoxes, [boxes, 0.5, 1])
    checkParity('mergeGlyphBoxes', segmentation.mergeGlyphBoxes, [boxes, -0, 1])
    checkParity('splitGlyphBox', segmentation.splitGlyphBox, [boxes, 0.5, 4])
    checkParity('splitGlyphBox', segmentation.splitGlyphBox, [boxes, 4_294_967_296, 4])
    checkParity('excludeGlyphBox', segmentation.excludeGlyphBox, [boxes, Number.NaN])
    checkParity('excludeGlyphBox', segmentation.excludeGlyphBox, [boxes, -0])
    checkParity('adjustGlyphBox', segmentation.adjustGlyphBox, [boxes, 0.5, 'left', 2, { width: 20, height: 20 }])

    // segmentGlyphs > MAX_SEGMENT_RUNS throws the exact same error in both TS and WASM.
    const runsW = (segmentation.MAX_SEGMENT_RUNS + 2) * 2
    const alt = new Uint8Array(runsW)
    for (let x = 0; x < runsW; x += 2) alt[x] = 255
    expect(() =>
      checkParity('segmentGlyphs', segmentation.segmentGlyphs, [{ data: alt, width: runsW, height: 1 }, { minGlyphWidth: 1 }]),
    ).toThrow(/segmented runs exceed limit \(4096\)/u)

    // segmentGlyphs streams options without DOM-expanding large unknown shallow arrays or escaped keys,
    // handles long finite numeric literals (>64 bytes), and matches TS Math.max(1, NaN / Infinity).
    const junkArr = new Array(100_000).fill(0).join(',')
    const escapedKey = '\\u0061'.repeat(10_000)
    const longMinInk = `0.08${'0'.repeat(80)}`
    const twoGlyphImg: image.BinaryImage = {
      data: new Uint8Array([255, 0, 255]),
      width: 3,
      height: 1,
    }
    const expectedSeg = segmentation.segmentGlyphs(twoGlyphImg, { minGlyphWidth: 1, minInkRatio: 0.08 })
    const segRes = JSON.parse(
      wasm.dispatch(
        'segmentGlyphs',
        `[{"data":[255,0,255],"width":3,"height":1},{"${escapedKey}":[${junkArr}],"minGlyphWidth":1,"minInkRatio":${longMinInk}}]`,
      ),
    )
    expect(segRes).toStrictEqual(expectedSeg)
    checkParity('segmentGlyphs', segmentation.segmentGlyphs, [twoGlyphImg, { minColumnInk: Number.NaN, minGlyphWidth: 1 }])
    checkParity('segmentGlyphs', segmentation.segmentGlyphs, [twoGlyphImg, { minColumnInk: Number.POSITIVE_INFINITY, minGlyphWidth: 1 }])
    expect(() =>
      wasm.dispatch('segmentGlyphs', `[{"data":[255,0,255],"width":3,"height":1},"${'x'.repeat(200_000)}"]`),
    ).toThrow(/^segment options must be an object or null$/u)

    // Bitmap pixelCount & UTF-16 encoded-length parity (including borderline non-ASCII).
    checkParity('unpackBitmap', bitmap.unpackBitmap, ['', -0])
    for (const badCount of [1e21, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, bitmap.MAX_BITMAP_PIXELS + 1]) {
      expect(() => checkParity('unpackBitmap', bitmap.unpackBitmap, ['', badCount])).toThrow(/invalid pixel count:/u)
    }
    const maxEncodedChars = Math.ceil(Math.ceil(bitmap.MAX_BITMAP_PIXELS / 8) / 3) * 4
    // 500_000 'é' is <= maxEncodedChars UTF-16 code units (even though UTF-8 bytes = 1_000_000 > maxEncodedChars):
    // both TS and WASM must report 'invalid base64 character at 0' rather than length overflow.
    expect(() => checkParity('unpackBitmap', bitmap.unpackBitmap, ['é'.repeat(500_000), 8])).toThrow(
      /^invalid base64 character at 0$/u,
    )
    expect(() => checkParity('unpackBitmap', bitmap.unpackBitmap, ['A'.repeat(maxEncodedChars + 1), 8])).toThrow(
      /^bitmap encoding exceeds limit$/u,
    )
  })
})
