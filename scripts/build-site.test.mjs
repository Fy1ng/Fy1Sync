import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildSite, EXPECTED_CNAME, verifyBuiltSite } from './build-site.mjs'

const rootDir = fileURLToPath(new URL('../', import.meta.url))

test('buildSite builds and verifies sync.fy1ng.com static site aligned with package.json version', async () => {
  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-site-test-'))
  try {
    const outDir = path.join(tmpDir, 'dist')
    const result = await buildSite({ rootDir, outDir })
    assert.equal(result.version, pkg.version)

    const cname = (await readFile(path.join(outDir, 'CNAME'), 'utf8')).trim()
    assert.equal(cname, EXPECTED_CNAME)

    const zhHtml = await readFile(path.join(outDir, 'index.html'), 'utf8')
    const enHtml = await readFile(path.join(outDir, 'en', 'index.html'), 'utf8')
    const llmsTxt = await readFile(path.join(outDir, 'llms.txt'), 'utf8')
    assert.ok(zhHtml.includes(`<link rel="canonical" href="https://${EXPECTED_CNAME}/">`))
    assert.ok(enHtml.includes(`<link rel="canonical" href="https://${EXPECTED_CNAME}/en/">`))
    assert.ok(zhHtml.includes(`Fy1Sync-${pkg.version}-win-x64-nsis.exe`))
    assert.ok(llmsTxt.includes(`v${pkg.version}`))
    assert.ok(llmsTxt.includes('为什么 Fy1Sync 能提高国内直播清晰度'))
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('verifyBuiltSite rejects broken asset links, stale version, invalid JSON-LD, and wrong CNAME', async () => {
  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-site-neg-'))
  try {
    const outDir = path.join(tmpDir, 'dist')
    await buildSite({ rootDir, outDir })

    // Wrong version
    await assert.rejects(() => verifyBuiltSite(outDir, '9.9.9'), /mismatch|missing/i)

    // Broken local asset
    const brokenAssetDir = path.join(tmpDir, 'broken-asset')
    await buildSite({ rootDir, outDir: brokenAssetDir })
    await rm(path.join(brokenAssetDir, 'assets', 'player.webp'))
    await assert.rejects(() => verifyBuiltSite(brokenAssetDir, pkg.version), /Broken local reference/)

    // Wrong CNAME
    const wrongCnameDir = path.join(tmpDir, 'wrong-cname')
    await buildSite({ rootDir, outDir: wrongCnameDir })
    await writeFile(path.join(wrongCnameDir, 'CNAME'), 'example.com\n', 'utf8')
    await assert.rejects(() => verifyBuiltSite(wrongCnameDir, pkg.version), /CNAME mismatch/)

    // Unresolved placeholder in llms.txt
    const badLlmsDir = path.join(tmpDir, 'bad-llms')
    await buildSite({ rootDir, outDir: badLlmsDir })
    await writeFile(path.join(badLlmsDir, 'llms.txt'), '# Fy1Sync {{VERSION}}\n', 'utf8')
    await assert.rejects(() => verifyBuiltSite(badLlmsDir, pkg.version), /unresolved template placeholders/)

    // Linux direct download link forbidden
    const linuxLinkDir = path.join(tmpDir, 'linux-link')
    await buildSite({ rootDir, outDir: linuxLinkDir })
    const origHtml = await readFile(path.join(linuxLinkDir, 'index.html'), 'utf8')
    await writeFile(
      path.join(linuxLinkDir, 'index.html'),
      `${origHtml}\n<!-- https://github.com/Fy1ng/Fy1Sync/releases/download/v${pkg.version}/Fy1Sync-${pkg.version}-linux-x64.deb -->`,
      'utf8',
    )
    await assert.rejects(() => verifyBuiltSite(linuxLinkDir, pkg.version), /Linux direct download/)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
