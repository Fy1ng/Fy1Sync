import { readFile } from 'node:fs/promises'
import { crc32, inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

function png(bytes: Buffer) {
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  let cursor = 8
  const chunks: Array<{ type: string; bytes: Buffer }> = []
  while (cursor < bytes.length) {
    const length = bytes.readUInt32BE(cursor), end = cursor + length + 12
    expect(end).toBeLessThanOrEqual(bytes.length)
    const type = bytes.toString('ascii', cursor + 4, cursor + 8)
    expect(bytes.readUInt32BE(end - 4)).toBe(crc32(bytes.subarray(cursor + 4, end - 4)))
    chunks.push({ type, bytes: bytes.subarray(cursor + 8, end - 4) })
    cursor = end
  }
  expect(chunks[0]?.type).toBe('IHDR')
  expect(chunks.at(-1)?.type).toBe('IEND')
  expect(chunks.filter(chunk => ['caBX', 'eXIf', 'tEXt', 'iTXt', 'zTXt'].includes(chunk.type))).toEqual([])
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), color: bytes[25], chunks }
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

function decodeRgba(width: number, height: number, scanlines: Buffer) {
  const bpp = 4, stride = width * bpp
  expect(scanlines.length).toBe(height * (stride + 1))
  const rgba = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = scanlines[y * (stride + 1)]!
    const src = y * (stride + 1) + 1
    const dst = y * stride
    for (let i = 0; i < stride; i++) {
      const raw = scanlines[src + i]!
      const left = i >= bpp ? rgba[dst + i - bpp]! : 0
      const up = y > 0 ? rgba[dst - stride + i]! : 0
      const upLeft = y > 0 && i >= bpp ? rgba[dst - stride + i - bpp]! : 0
      let value = raw
      if (filter === 1) value = (raw + left) & 0xff
      else if (filter === 2) value = (raw + up) & 0xff
      else if (filter === 3) value = (raw + ((left + up) >> 1)) & 0xff
      else if (filter === 4) value = (raw + paeth(left, up, upLeft)) & 0xff
      else expect(filter).toBe(0)
      rgba[dst + i] = value
    }
  }
  return rgba
}

function pixelAt(rgba: Buffer, width: number, x: number, y: number) {
  const at = (y * width + x) * 4
  return [rgba[at]!, rgba[at + 1]!, rgba[at + 2]!, rgba[at + 3]!] as const
}

describe('release artwork', () => {
  it('ships the 1024x1024 RGBA studio artwork without private PNG metadata', async () => {
    const source = png(await readFile('packaging/icon-source.png'))
    expect(source.width).toBe(1024)
    expect(source.height).toBe(1024)
    expect(source.color).toBe(6)
    expect(source.chunks.map(chunk => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
    const scanlines = inflateSync(Buffer.concat(source.chunks.filter(chunk => chunk.type === 'IDAT').map(chunk => chunk.bytes)))
    const rgba = decodeRgba(1024, 1024, scanlines)

    // Corners remain transparent outside the rounded squircle safe margin.
    for (const [x, y] of [[0, 0], [1023, 0], [0, 1023], [1023, 1023]] as const) {
      expect(pixelAt(rgba, 1024, x, y)[3]).toBe(0)
    }

    // Dark obsidian studio background, sync-lock green axis, and warm chalk stream tracks.
    const [bgR, bgG, bgB, bgA] = pixelAt(rgba, 1024, 760, 760)
    expect(bgA).toBe(255)
    expect(Math.max(bgR, bgG, bgB)).toBeLessThan(35)

    const [lockR, lockG, lockB, lockA] = pixelAt(rgba, 1024, 300, 512)
    expect(lockA).toBe(255)
    expect(lockG).toBeGreaterThan(180)
    expect(lockG).toBeGreaterThan(lockR + 40)
    expect(lockG).toBeGreaterThan(lockB + 20)

    const [chalkR, chalkG, chalkB, chalkA] = pixelAt(rgba, 1024, 600, 320)
    expect(chalkA).toBe(255)
    expect(chalkR).toBeGreaterThan(225)
    expect(chalkG).toBeGreaterThan(220)
    expect(chalkB).toBeGreaterThan(210)
  })

  it('provides all Windows shell resolutions and uses the same largest PNG at runtime', async () => {
    const ico = await readFile('packaging/icon.ico'), runtime = await readFile('packaging/icon.png')
    const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
    expect(ico.readUInt16LE(0)).toBe(0)
    expect(ico.readUInt16LE(2)).toBe(1)
    expect(ico.readUInt16LE(4)).toBe(sizes.length)
    let nextOffset = 6 + sizes.length * 16
    for (const [index, size] of sizes.entries()) {
      const entry = 6 + index * 16
      expect(ico[entry] || 256).toBe(size)
      expect(ico[entry + 1] || 256).toBe(size)
      expect(ico.readUInt16LE(entry + 4)).toBe(1)
      expect(ico.readUInt16LE(entry + 6)).toBe(32)
      expect(ico.readUInt32LE(entry + 12)).toBe(nextOffset)
      const length = ico.readUInt32LE(entry + 8), image = ico.subarray(nextOffset, nextOffset + length)
      const decoded = png(image)
      expect([decoded.width, decoded.height]).toEqual([size, size])
      expect(decoded.color).toBe(6)
      if (size === 256) expect(image).toEqual(runtime)
      nextOffset += length
    }
    expect(nextOffset).toBe(ico.length)
  })

  it('does not couple OS artwork to the in-app title-bar mark', async () => {
    const titlebar = await readFile('src/studio/TitleBar.tsx', 'utf8')
    const logoMark = await readFile('src/studio/AppLogoMark.tsx', 'utf8')
    expect(titlebar).toContain('titlebar-mark')
    expect(titlebar).toContain('AppLogoMark')
    expect(titlebar).not.toMatch(/icon(?:-source)?\.(?:png|ico)/)
    expect(logoMark).toContain('<svg')
    expect(logoMark).toContain('linearGradient')
    expect(logoMark).not.toMatch(/icon(?:-source)?\.(?:png|ico)/)
  })
})
