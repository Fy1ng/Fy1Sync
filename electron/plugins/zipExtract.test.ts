import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { extractPluginZipToDirectory, inspectPluginZipManifest, ZipExtractError } from './zipExtract'
import { parsePluginManifest, PluginManifestError, resolveInsidePluginRoot } from './manifest'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-zip-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function buildZip(entries: Array<{
  name: string
  data: Buffer
  method?: 0 | 8
  unixMode?: number
  corruptCrc?: boolean
}>): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const method = e.method ?? 8
    const payload = method === 8 ? deflateRawSync(e.data) : e.data
    const crc = ((crc32(e.data) >>> 0) ^ (e.corruptCrc ? 1 : 0)) >>> 0

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0800, 6)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(payload.length, 18)
    lh.writeUInt32LE(e.data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    local.push(lh, nameBuf, payload)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE((3 << 8) | 20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(payload.length, 20)
    ch.writeUInt32LE(e.data.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    const mode = e.unixMode ?? 0o100644
    ch.writeUInt32LE(((mode << 16) >>> 0), 38)
    ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)

    offset += lh.length + nameBuf.length + payload.length
  }

  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, cd, eocd])
}

describe('extractPluginZipToDirectory', () => {
  it('unpacks valid stored and deflated plugin archives with nested files', () => {
    const dir = makeTempDir()
    const archive = buildZip([
      { name: 'plugin.json', data: Buffer.from('{"schemaVersion":1,"id":"demo.ok","name":"Demo","version":"1.0.0","frontend":"frontend.mjs"}'), method: 8 },
      { name: 'assets/note.txt', data: Buffer.from('hello 中文'), method: 0 },
    ])
    const files = extractPluginZipToDirectory(archive, dir)
    expect(files).toEqual(['plugin.json', 'assets/note.txt'])
    expect(fs.readFileSync(path.join(dir, 'assets', 'note.txt'), 'utf8')).toBe('hello 中文')
  })

  it.each([
    ['zip-slip traversal', [{ name: '../escape.mjs', data: Buffer.from('x') }]],
    ['absolute path', [{ name: '/etc/passwd', data: Buffer.from('x') }]],
    ['Windows reserved name', [{ name: 'CON.txt', data: Buffer.from('x') }]],
    ['UNIX symlink entry', [{ name: 'link.mjs', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 }]],
    ['case-collision files', [{ name: 'Index.mjs', data: Buffer.from('a') }, { name: 'index.mjs', data: Buffer.from('b') }]],
    ['file/dir collision', [{ name: 'sub', data: Buffer.from('a') }, { name: 'sub/file.mjs', data: Buffer.from('b') }]],
    ['corrupted CRC32', [{ name: 'plugin.json', data: Buffer.from('{}'), corruptCrc: true }]],
  ])('rejects %s', (_label, entries) => {
    const dir = makeTempDir()
    const archive = buildZip(entries)
    expect(() => extractPluginZipToDirectory(archive, dir)).toThrow(ZipExtractError)
  })
})

describe('inspectPluginZipManifest', () => {
  it('inspects valid .fy plugin manifests purely in memory without writing to disk', () => {
    const archive = buildZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, apiVersion: 1, id: 'fy1.demo', name: '示例插件', version: '1.2.0', backend: 'backend.mjs', frontend: 'frontend.mjs', styles: ['styles.css'] })) },
      { name: 'backend.mjs', data: Buffer.from('export function activate() {}') },
      { name: 'frontend.mjs', data: Buffer.from('export function activate() {}') },
      { name: 'styles.css', data: Buffer.from('body {}') },
    ])
    const manifest = inspectPluginZipManifest(archive)
    expect(manifest).toMatchObject({ id: 'fy1.demo', name: '示例插件', version: '1.2.0', backend: 'backend.mjs', frontend: 'frontend.mjs' })
  })

  it('rejects archives missing plugin.json, missing/wrong-case entry files, file-before-dir collisions, or corrupted non-manifest CRC', () => {
    const noManifest = buildZip([{ name: 'frontend.mjs', data: Buffer.from('export {}') }])
    expect(() => inspectPluginZipManifest(noManifest)).toThrow(ZipExtractError)

    const missingEntry = buildZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'fy1.demo', name: '缺文件', version: '1.0.0', frontend: 'frontend.mjs' })) },
    ])
    expect(() => inspectPluginZipManifest(missingEntry)).toThrow(ZipExtractError)

    const wrongCaseEntry = buildZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'fy1.demo', name: '大小写不匹配', version: '1.0.0', frontend: 'Main.mjs' })) },
      { name: 'main.mjs', data: Buffer.from('export {}') },
    ])
    expect(() => inspectPluginZipManifest(wrongCaseEntry)).toThrow(ZipExtractError)

    const fileBeforeDir = buildZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'fy1.demo', name: '冲突', version: '1.0.0', frontend: 'frontend.mjs' })) },
      { name: 'frontend.mjs', data: Buffer.from('export {}') },
      { name: 'assets', data: Buffer.from('file') },
      { name: 'assets/', data: Buffer.alloc(0), method: 0 },
    ])
    expect(() => inspectPluginZipManifest(fileBeforeDir)).toThrow(ZipExtractError)
    expect(() => extractPluginZipToDirectory(fileBeforeDir, makeTempDir())).toThrow(ZipExtractError)

    const corruptNonManifest = buildZip([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'fy1.demo', name: '损坏', version: '1.0.0', frontend: 'frontend.mjs' })) },
      { name: 'frontend.mjs', data: Buffer.from('export {}'), corruptCrc: true },
    ])
    expect(() => inspectPluginZipManifest(corruptNonManifest)).toThrow(ZipExtractError)
  })
})

describe('manifest validation and path containment', () => {
  it('accepts a valid v1 manifest and rejects incompatible schema/api versions or traversal paths', () => {
    const parsed = parsePluginManifest({
      schemaVersion: 1,
      apiVersion: 1,
      id: 'fy1.demo-plugin',
      name: '示例插件',
      version: '1.2.3',
      backend: 'dist/backend.mjs',
      frontend: 'dist/frontend.mjs',
      styles: ['dist/styles.css'],
    })
    expect(parsed).toMatchObject({ id: 'fy1.demo-plugin', version: '1.2.3', backend: 'dist/backend.mjs' })

    for (const bad of [
      { schemaVersion: 2, id: 'a.b', name: 'x', version: '1.0.0', frontend: 'a.mjs' },
      { schemaVersion: 1, apiVersion: 9, id: 'a.b', name: 'x', version: '1.0.0', frontend: 'a.mjs' },
      { schemaVersion: 1, id: 'BAD_ID', name: 'x', version: '1.0.0', frontend: 'a.mjs' },
      { schemaVersion: 1, id: 'a.b', name: 'x', version: '1.0.0', frontend: '../escape.mjs' },
      { schemaVersion: 1, id: 'a.b', name: 'x', version: '1.0.0' },
    ]) {
      expect(() => parsePluginManifest(bad)).toThrow(PluginManifestError)
    }
  })

  it('keeps resolved asset paths strictly inside plugin root', () => {
    const root = makeTempDir()
    expect(resolveInsidePluginRoot(root, 'frontend.mjs')).toBe(path.join(root, 'frontend.mjs'))
    expect(resolveInsidePluginRoot(root, '../secret.txt')).toBeNull()
    expect(resolveInsidePluginRoot(root, 'a\\b.mjs')).toBeNull()
  })
})
