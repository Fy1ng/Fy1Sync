import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertLinuxAsarEntries, assertLinuxDebMimeIcon, compareLinuxPayloadFiles } from './check-package-linux.mjs'

const payload = () => new Map([
  ['fy1sync', { size: 4, sha256: 'a'.repeat(64) }],
  ['resources/app.asar', { size: 8, sha256: 'b'.repeat(64) }],
  ['resources/apparmor-profile', { size: 12, sha256: 'c'.repeat(64) }],
])

test('DEB requires the exact AppArmor profile and complete application payload', () => {
  compareLinuxPayloadFiles(payload(), payload(), 'deb')
  const missing = payload()
  missing.delete('resources/apparmor-profile')
  assert.throws(() => compareLinuxPayloadFiles(payload(), missing, 'deb'))
})

test('standalone archives accept only the missing DEB-specific profile', () => {
  for (const format of ['AppImage', 'tar.gz']) {
    const actual = payload()
    actual.delete('resources/apparmor-profile')
    compareLinuxPayloadFiles(payload(), actual, format)
    actual.delete('resources/app.asar')
    assert.throws(() => compareLinuxPayloadFiles(payload(), actual, format))
  }
})

test('every present profile and shared application resource remains hash checked', () => {
  for (const format of ['deb', 'AppImage', 'tar.gz']) {
    for (const name of payload().keys()) {
      const actual = payload()
      actual.set(name, { size: 12, sha256: 'd'.repeat(64) })
      assert.throws(() => compareLinuxPayloadFiles(payload(), actual, format))
    }
  }
})

test('DEB and TAR reject undeclared payload files', () => {
  for (const format of ['deb', 'tar.gz']) {
    const actual = payload()
    actual.set('unexpected-file', { size: 1, sha256: 'e'.repeat(64) })
    assert.throws(() => compareLinuxPayloadFiles(payload(), actual, format))
  }
})

test('Linux ASAR checks require exactly one hashed SPAN weights .bin and reject unlisted .bin assets', () => {
  const valid = [
    'package.json', 'electron', 'electron/main.cjs', 'electron/preload.cjs', 'electron/login-card-preload.cjs',
    'electron/network-runtime.cjs', 'electron/icon.png', 'client', 'client/index.html', 'client/assets',
    'client/assets/index-abc123.js', 'client/assets/live-action-span-B1x2c3.bin',
  ]
  const verified = []
  assertLinuxAsarEntries(valid, entry => verified.push(entry))
  assert.deepEqual(verified, ['client/assets/live-action-span-B1x2c3.bin'])
  assert.throws(() => assertLinuxAsarEntries(valid.filter(entry => !entry.endsWith('.bin'))), /Expected exactly 1 packaged SPAN weights/)
  assert.throws(() => assertLinuxAsarEntries([...valid, 'client/assets/live-action-span-Dup999.bin']), /Expected exactly 1 packaged SPAN weights/)
  assert.throws(() => assertLinuxAsarEntries([...valid, 'client/assets/evil.bin']), /Unexpected Linux ASAR entry/)
  assert.throws(() => assertLinuxAsarEntries(valid, () => { throw new Error('checksum mismatch') }), /checksum mismatch/)
})

test('Linux DEB MIME icon check verifies exact 512px icon and MIME override XML and rejects missing or tampered files', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url))
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1-linux-mime-'))
  try {
    const iconDst = path.join(dir, 'usr', 'share', 'icons', 'hicolor', '512x512', 'mimetypes', 'application-x-fy1sync-plugin.png')
    const xmlDst = path.join(dir, 'usr', 'share', 'mime', 'packages', 'z-fy1sync-plugin.xml')
    await mkdir(path.dirname(iconDst), { recursive: true })
    await mkdir(path.dirname(xmlDst), { recursive: true })

    // Missing files must fail.
    await assert.rejects(() => assertLinuxDebMimeIcon(dir, repoRoot))

    await copyFile(path.join(repoRoot, 'packaging', 'fy-plugin-512.png'), iconDst)
    await copyFile(path.join(repoRoot, 'packaging', 'fy-mime.xml'), xmlDst)
    await assertLinuxDebMimeIcon(dir, repoRoot)

    // Tampered XML must fail.
    await writeFile(xmlDst, '<mime-info><mime-type type="application/x-fy1sync-plugin"><icon name="x-office-document"/></mime-type></mime-info>')
    await assert.rejects(() => assertLinuxDebMimeIcon(dir, repoRoot), /MIME override XML differs/)

    // Restore XML and tamper PNG -> must fail.
    await copyFile(path.join(repoRoot, 'packaging', 'fy-mime.xml'), xmlDst)
    await writeFile(iconDst, Buffer.from('not-a-png'))
    await assert.rejects(() => assertLinuxDebMimeIcon(dir, repoRoot), /MIME icon differs/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
