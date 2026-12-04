/**
 * Render the master Fy1Sync application icon (`icon-source.png`, 1024x1024 RGBA)
 * using Playwright's headless Chromium and normalize it to minimal PNG chunks
 * (IHDR, single IDAT, IEND) with zero private metadata.
 *
 *   node scripts/make-icon-source.mjs [--out <directory>]
 */

import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = fileURLToPath(new URL('../', import.meta.url))
const canvasSize = 1024
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeChunk(type, data) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length, 0)
  header.write(type, 4, 4, 'ascii')
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])) >>> 0, 0)
  return Buffer.concat([header, data, checksum])
}

/**
 * Strip all non-essential PNG chunks and re-pack scanlines into a single
 * deterministic, level-9 deflated IDAT chunk with no metadata or color profiles.
 */
function normalizeRgbaPng(bytes, expectedSize) {
  if (!bytes.subarray(0, 8).equals(pngSignature)) throw new Error('Expected PNG image buffer')
  let cursor = 8
  let ihdr = null
  const idatParts = []
  let ended = false
  while (cursor + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(cursor)
    const end = cursor + length + 12
    if (end > bytes.length) throw new Error('Truncated PNG chunk')
    const type = bytes.toString('ascii', cursor + 4, cursor + 8)
    const data = bytes.subarray(cursor + 8, end - 4)
    if (type === 'IHDR') ihdr = data
    else if (type === 'IDAT') idatParts.push(data)
    else if (type === 'IEND') {
      ended = true
      cursor = end
      break
    }
    cursor = end
  }
  if (!ended || !ihdr || !idatParts.length || cursor !== bytes.length) {
    throw new Error('Malformed PNG output')
  }
  const width = ihdr.readUInt32BE(0)
  const height = ihdr.readUInt32BE(4)
  const bitDepth = ihdr[8]
  const colorType = ihdr[9]
  if (width !== expectedSize || height !== expectedSize || bitDepth !== 8 || colorType !== 6) {
    throw new Error(`Unexpected PNG format: ${width}x${height} bitDepth=${bitDepth} colorType=${colorType}`)
  }
  const scanlines = inflateSync(Buffer.concat(idatParts))
  const expectedBytes = expectedSize * (expectedSize * 4 + 1)
  if (scanlines.length !== expectedBytes) {
    throw new Error(`Unexpected decoded RGBA length: ${scanlines.length}`)
  }
  const compressed = deflateSync(scanlines, { level: 9 })
  return Buffer.concat([
    pngSignature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Sample a continuous superellipse (squircle) centered at (cx, cy). */
function squirclePath(cx, cy, half, exponent = 4.8, steps = 256) {
  const points = []
  for (let i = 0; i < steps; i++) {
    const theta = (i / steps) * Math.PI * 2
    const cos = Math.cos(theta)
    const sin = Math.sin(theta)
    const x = cx + Math.sign(cos) * Math.pow(Math.abs(cos), 2 / exponent) * half
    const y = cy + Math.sign(sin) * Math.pow(Math.abs(sin), 2 / exponent) * half
    points.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`)
  }
  return `${points.join(' ')} Z`
}

function buildSvg() {
  // 64px safe margin (1/16 of 1024) maps to exact integer pixels at 16, 32, 48, 64, 128, 256px
  // while leaving clean rounded breathing room for macOS Dock/DMG and Windows/Linux shells.
  const outer = squirclePath(512, 512, 448, 4.8)
  const rim = squirclePath(512, 512, 438, 4.8)
  const innerGroove = squirclePath(512, 512, 420, 4.8)

  // Brand palette from src/studio/studio.css:
  // obsidian ink (#0d0d0f / #18181b), chalk white (#f3f0ea), sync-lock green (#6fd3a8).
  // The -10deg forward slant echoes Studio Display's esports match-graphic lean while
  // locking two parallel stream tracks cleanly onto the vertical sync-lock master axis.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1c1c22"/>
      <stop offset="44%" stop-color="#121216"/>
      <stop offset="100%" stop-color="#0b0b0e"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#52525e"/>
      <stop offset="38%" stop-color="#33333d"/>
      <stop offset="100%" stop-color="#282831"/>
    </linearGradient>
    <radialGradient id="topSheen" cx="48%" cy="4%" r="72%">
      <stop offset="0%" stop-color="#f3f0ea" stop-opacity="0.085"/>
      <stop offset="100%" stop-color="#f3f0ea" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="lockGlow" cx="30%" cy="52%" r="54%">
      <stop offset="0%" stop-color="#6fd3a8" stop-opacity="0.15"/>
      <stop offset="100%" stop-color="#6fd3a8" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="chalkGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fbf9f5"/>
      <stop offset="100%" stop-color="#e8e3d9"/>
    </linearGradient>
    <linearGradient id="lockGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#86e7be"/>
      <stop offset="100%" stop-color="#58c295"/>
    </linearGradient>
    <filter id="markShadow" x="-15%" y="-15%" width="130%" height="130%">
      <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#000000" flood-opacity="0.48"/>
    </filter>
    <clipPath id="tileClip"><path d="${outer}"/></clipPath>
  </defs>
  <g clip-path="url(#tileClip)">
    <path d="${outer}" fill="url(#bg)"/>
    <path d="${outer}" fill="url(#topSheen)"/>
    <path d="${outer}" fill="url(#lockGlow)"/>
    <path d="${innerGroove}" fill="none" stroke="#ffffff" stroke-opacity="0.035" stroke-width="4"/>
  </g>
  <path d="${rim}" fill="none" stroke="url(#rim)" stroke-width="20"/>
  <g transform="translate(509,518) skewX(-10) translate(-512,-512)" filter="url(#markShadow)">
    <!-- Vertical sync-lock master axis (#6fd3a8) -->
    <rect x="228" y="244" width="136" height="536" rx="24" fill="url(#lockGrad)"/>
    <!-- Primary stream track (画面, warm chalk white) -->
    <rect x="432" y="244" width="360" height="160" rx="24" fill="url(#chalkGrad)"/>
    <!-- Commentary stream track (解说, locked flush to the sync axis) -->
    <rect x="432" y="472" width="262" height="160" rx="24" fill="url(#chalkGrad)"/>
  </g>
</svg>`
}

const args = process.argv.slice(2)
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--out')) {
  throw new Error('Usage: node scripts/make-icon-source.mjs [--out <directory>]')
}
const destination = args.length ? path.resolve(args[1]) : path.join(root, 'packaging')
const markup = `<!doctype html><html><body style="margin:0;background:transparent">${buildSvg()}</body></html>`

const browser = await chromium.launch({ headless: true })
try {
  const context = await browser.newContext({
    viewport: { width: canvasSize, height: canvasSize },
    deviceScaleFactor: 1,
  })
  try {
    const page = await context.newPage()
    await page.setContent(markup, { waitUntil: 'load' })
    const raw = await page.screenshot({ type: 'png', omitBackground: true })
    const normalized = normalizeRgbaPng(raw, canvasSize)
    await mkdir(destination, { recursive: true })
    await writeFile(path.join(destination, 'icon-source.png'), normalized)
    console.log(`Generated master icon: ${canvasSize}x${canvasSize} RGBA PNG (${normalized.length} bytes).`)
  } finally {
    await context.close()
  }
} finally {
  await browser.close()
}
