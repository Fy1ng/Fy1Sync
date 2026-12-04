import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { generateOnlineUpdateKeys, loadOnlineUpdateValidators, prepareOnlineUpdateRelease, runOnlineUpdateRelease, type OnlineUpdateReleaseOptions, type OnlineUpdateReleaseValidators } from '../scripts/online-update-release.mjs'
import { compareAppVersions } from '../electron/appUpdateService'
import { parseOnlineUpdateSource, verifyOnlineUpdateCatalog } from '../electron/onlineUpdateManifest'
import type { ApplicationUpdateEntry } from '../electron/onlineUpdateContracts'

const validators: OnlineUpdateReleaseValidators = { parseOnlineUpdateSource, verifyOnlineUpdateCatalog, compareAppVersions }
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

describe('offline signed application update publisher', () => {
  let directory: string
  let options: OnlineUpdateReleaseOptions
  let keys: Awaited<ReturnType<typeof generateOnlineUpdateKeys>>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(await realpath(tmpdir()), 'fy1sync-update-publisher-'))
    keys = await generateOnlineUpdateKeys(path.join(directory, 'private'))
    await mkdir(path.join(directory, 'config'))
    const sourcePath = path.join(directory, 'config/source.json')
    await writeFile(sourcePath, JSON.stringify({ publicKey: keys.publicKey, mirrors: [
      { id: 'github', manifestUrl: 'https://raw.githubusercontent.com/example/fy1sync/app-updates/manifest.json' },
      { id: 'gitcode', manifestUrl: 'https://raw.gitcode.com/example/fy1sync/raw/app-updates/manifest.json' },
    ] }))
    options = { destination: path.join(directory, 'public'), privateKeyPath: keys.privatePath, sourcePath, catalogRevision: 1, validators }
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (path.dirname(directory) !== await realpath(tmpdir()) || !path.basename(directory).startsWith('fy1sync-update-publisher-')) throw new Error('Invalid test cleanup path')
    await rm(directory, { recursive: true, force: true })
  })

  const applicationOptions = async (version = '0.3.0', fillByte = 0x42): Promise<Partial<OnlineUpdateReleaseOptions>> => {
    const installerPath = path.join(directory, `setup-${version}.exe`)
    const bytes = Buffer.alloc(2_100_001, fillByte)
    bytes.write('MZ', 0)
    bytes.writeUInt32LE(128, 60)
    bytes.write('PE\0\0', 128)
    await writeFile(installerPath, bytes)
    const applicationDescriptorPath = path.join(directory, `application-${version}.json`)
    const descriptor: Omit<ApplicationUpdateEntry, 'sha256' | 'bytes'> = { version, platform: 'win32', arch: 'x64', notes: '合成离线安装包, 不执行.', downloads: {
      github: { url: `https://github.com/example/fy1sync/releases/download/v${version}/setup.exe`, redirectOrigins: ['https://release-assets.githubusercontent.com'] },
      gitcode: { url: `https://downloads.example.com/fy1sync/${version}/setup.exe`, redirectOrigins: [] },
    } }
    await writeFile(applicationDescriptorPath, JSON.stringify(descriptor))
    return { applicationDescriptorPath, installerPath }
  }

  const signRawWire = async (wireCatalog: Record<string, unknown>) => {
    const privateKey = createPrivateKey(await readFile(keys.privatePath))
    const payload = Buffer.from(JSON.stringify(wireCatalog))
    const envelope = { payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }
    return { envelope, name: `${wireCatalog.revision}-${sha(payload)}.json`, bytes: Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`) }
  }

  it('loads and executes the real bundled loadOnlineUpdateValidators() path and emits 5-key wire catalogs with frontend: null', async () => {
    const realValidators = await loadOnlineUpdateValidators(path.join(directory, 'validators-work'))
    const app = await applicationOptions('0.3.0')
    const result = await prepareOnlineUpdateRelease({ ...options, ...app, validators: realValidators })
    const manifestBytes = await readFile(result.manifestPath)
    const aliasBytes = await readFile(path.join(result.destination, 'manifest.txt'))
    expect(aliasBytes).toEqual(manifestBytes)
    const envelope = JSON.parse(manifestBytes.toString('utf8'))
    const wire = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')) as Record<string, unknown>
    expect(Object.keys(wire).sort()).toEqual(['application', 'frontend', 'kind', 'revision', 'schemaVersion'])
    expect(wire.frontend).toBeNull()
    expect(realValidators.verifyOnlineUpdateCatalog(envelope, result.source)).toEqual(result.catalog)
    expect(result.catalog.hasLegacyFrontend).toBe(false)
    const entry = result.catalog.application!
    const installer = await readFile(app.installerPath!)
    expect(entry).toMatchObject({ version: '0.3.0', bytes: installer.length, sha256: sha(installer) })
    expect(await readFile(path.join(options.destination, 'installers', `${entry.sha256}.exe`))).toEqual(installer)
    expect(await readdir(options.destination)).toEqual(['history', 'installers', 'manifest.json', 'manifest.txt'])
    expect(JSON.stringify(envelope)).not.toContain((await readFile(keys.privatePath, 'utf8')).trim())
  }, 30_000)

  it('updates a stale text alias to the latest revision through the prepare CLI command', async () => {
    const app1 = await applicationOptions('0.3.0')
    const first = await prepareOnlineUpdateRelease({ ...options, ...app1, catalogRevision: 1 })
    const alias = path.join(first.destination, 'manifest.txt')
    const original = await readFile(alias)
    const app2 = await applicationOptions('0.4.0')
    const second = await prepareOnlineUpdateRelease({ ...options, ...app2, catalogRevision: 2 })
    await writeFile(alias, original)

    const imported = await prepareOnlineUpdateRelease({
      ...options, destination: path.join(directory, 'new-public'), previousManifest: alias, catalogRevision: 3,
    })
    expect(imported.catalog.application).toEqual(second.catalog.application)

    await runOnlineUpdateRelease(['prepare', '--out', first.destination, '--key', keys.privatePath,
      '--source', options.sourcePath, '--catalog-revision', '3'])
    const updated = await readFile(alias)
    expect(updated).toEqual(await readFile(first.manifestPath))
    expect(verifyOnlineUpdateCatalog(JSON.parse(updated.toString('utf8')), first.source)).toEqual({ ...second.catalog, revision: 3 })
  }, 30_000)

  it('generates deterministic application catalogs and signatures for the same inputs', async () => {
    const app = await applicationOptions('0.3.0')
    const first = await prepareOnlineUpdateRelease({ ...options, ...app })
    const second = await prepareOnlineUpdateRelease({ ...options, ...app, destination: path.join(directory, 'second-public') })
    expect(second.catalog).toEqual(first.catalog)
    expect(await readFile(second.manifestPath)).toEqual(await readFile(first.manifestPath))
  })

  it('does not replace existing keys or print their material', async () => {
    const original = await readFile(keys.privatePath)
    await expect(generateOnlineUpdateKeys(path.dirname(keys.privatePath))).rejects.toThrow('不会覆盖')
    expect(await readFile(keys.privatePath)).toEqual(original)
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    await runOnlineUpdateRelease(['keygen', '--out', path.join(directory, 'new-private')])
    const printed = stdout.mock.calls.flat().join(' ')
    expect(printed).not.toMatch(/PRIVATE KEY|MC4CAQ/)
    expect(printed).toContain('不会输出')
  })

  it('refuses mismatched private keys and the data signing key', async () => {
    const app = await applicationOptions('0.3.0')
    const another = await generateOnlineUpdateKeys(path.join(directory, 'another-private'))
    await expect(prepareOnlineUpdateRelease({ ...options, ...app, privateKeyPath: another.privatePath })).rejects.toThrow('公钥不匹配')
    await expect(readdir(options.destination)).rejects.toMatchObject({ code: 'ENOENT' })
    const source = JSON.parse(await readFile(options.sourcePath, 'utf8'))
    source.publicKey = 'MCowBQYDK2VwAyEAvDWfMqCa/ydLbw5OBfJMkq3hbZeUd4N2OyPs4cSYlSg='
    await writeFile(options.sourcePath, JSON.stringify(source))
    await expect(prepareOnlineUpdateRelease({ ...options, ...app })).rejects.toThrow('不能使用数据发布密钥')
    await expect(readdir(options.destination)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects unsafe directory relationships, junctions, and preserves unrelated output', async () => {
    const app = await applicationOptions('0.3.0')
    for (const destination of [directory, path.join(directory, 'private/release'), path.join(directory, 'config/release')]) {
      await expect(prepareOnlineUpdateRelease({ ...options, ...app, destination })).rejects.toThrow('隔离')
    }
    await mkdir(options.destination)
    await writeFile(path.join(options.destination, 'private-note.txt'), 'UNRELATED_LOCAL_DATA')
    await expect(prepareOnlineUpdateRelease({ ...options, ...app })).rejects.toThrow('非更新发布文件')
    expect(await readFile(path.join(options.destination, 'private-note.txt'), 'utf8')).toBe('UNRELATED_LOCAL_DATA')
    await rm(options.destination, { recursive: true, force: true })

    const outside = path.join(directory, 'outside')
    await mkdir(outside)
    const type = process.platform === 'win32' ? 'junction' : 'dir'
    await symlink(outside, options.destination, type)
    await expect(prepareOnlineUpdateRelease({ ...options, ...app })).rejects.toThrow('符号链接')
    expect(await readdir(outside)).toEqual([])
    const keyLink = path.join(directory, 'linked-key-dir')
    await symlink(path.dirname(keys.privatePath), keyLink, type)
    await expect(generateOnlineUpdateKeys(keyLink)).rejects.toThrow('符号链接')
  })

  it('retains read-only validation of legacy frontends/ when reusing an existing output directory', async () => {
    const legacyBytes = Buffer.from('{"kind":"fy1sync-frontend-bundle"}')
    const legacyHash = sha(legacyBytes)
    await mkdir(path.join(options.destination, 'frontends'), { recursive: true })
    await writeFile(path.join(options.destination, 'frontends', `${legacyHash}.json`), legacyBytes)
    const app = await applicationOptions('0.3.0')
    const result = await prepareOnlineUpdateRelease({ ...options, ...app })
    expect(result.catalog.application?.version).toBe('0.3.0')
    expect(await readFile(path.join(options.destination, 'frontends', `${legacyHash}.json`))).toEqual(legacyBytes)

    // Corrupted legacy frontend file inside --out must still be rejected.
    await writeFile(path.join(options.destination, 'frontends', `${legacyHash}.json`), 'corrupted')
    await expect(prepareOnlineUpdateRelease({ ...options, ...await applicationOptions('0.4.0'), catalogRevision: 2 })).rejects.toThrow('已损坏')
  })

  it('rejects same-version re-sign when existing signed downloads key order is non-canonical, while still allowing a version bump', async () => {
    const app030 = await applicationOptions('0.3.0')
    const installerBytes = await readFile(app030.installerPath!)
    const legacyWire = {
      kind: 'fy1sync-update-catalog',
      schemaVersion: 1,
      revision: 1,
      frontend: { revision: 2, version: '0.2.0+ui.2' },
      application: {
        version: '0.3.0',
        platform: 'win32',
        arch: 'x64',
        sha256: sha(installerBytes),
        bytes: installerBytes.length,
        notes: '合成离线安装包, 不执行.',
        // Non-canonical order (`github` before `gitcode`), which canonical signing cannot preserve.
        downloads: {
          github: { url: 'https://github.com/example/fy1sync/releases/download/v0.3.0/setup.exe', redirectOrigins: ['https://release-assets.githubusercontent.com'] },
          gitcode: { url: 'https://downloads.example.com/fy1sync/0.3.0/setup.exe', redirectOrigins: [] },
        },
      },
    }
    const legacy = await signRawWire(legacyWire)
    await mkdir(path.join(options.destination, 'history'), { recursive: true })
    await writeFile(path.join(options.destination, 'manifest.json'), legacy.bytes)
    await writeFile(path.join(options.destination, 'manifest.txt'), legacy.bytes)
    await writeFile(path.join(options.destination, 'history', legacy.name), legacy.bytes)

    // Same-version re-sign must be rejected so older clients never see a key-order mismatch at v0.3.0.
    await expect(prepareOnlineUpdateRelease({ ...options, ...app030, catalogRevision: 2 })).rejects.toThrow('提高应用版本')

    // Bumping the version recovers cleanly because historical records retain semantic validation.
    const app040 = await applicationOptions('0.4.0')
    const upgraded = await prepareOnlineUpdateRelease({ ...options, ...app040, catalogRevision: 2 })
    expect(upgraded.catalog.hasLegacyFrontend).toBe(false)
    expect(upgraded.catalog.application?.version).toBe('0.4.0')
  })

  it('rejects installer downgrades, metadata changes, non-PE installers, and malformed descriptors', async () => {
    const app = await applicationOptions('0.3.0')
    const first = await prepareOnlineUpdateRelease({ ...options, ...app })
    const original = await readFile(first.manifestPath)
    const descriptor = JSON.parse(await readFile(app.applicationDescriptorPath!, 'utf8'))
    for (const edit of [{ notes: 'changed' }, { version: '0.2.9' }]) {
      await writeFile(app.applicationDescriptorPath!, JSON.stringify({ ...descriptor, ...edit }))
      await expect(prepareOnlineUpdateRelease({ ...options, ...app, catalogRevision: 2 })).rejects.toThrow('提高应用版本')
      expect(await readFile(first.manifestPath)).toEqual(original)
    }

    const freshDest = path.join(directory, 'fresh-public')
    const originalInstaller = await readFile(app.installerPath!)
    await writeFile(app.installerPath!, 'not an installer')
    await expect(prepareOnlineUpdateRelease({ ...options, destination: freshDest, ...app })).rejects.toThrow('安装包')
    await writeFile(app.installerPath!, originalInstaller)
    await writeFile(app.applicationDescriptorPath!, JSON.stringify({ ...descriptor, sha256: '0'.repeat(64) }))
    await expect(prepareOnlineUpdateRelease({ ...options, destination: freshDest, ...app })).rejects.toThrow('哈希和大小')
    await writeFile(app.applicationDescriptorPath!, JSON.stringify({ ...descriptor, downloads: { github: { url: 'file:///private/setup.exe', redirectOrigins: [] } } }))
    await expect(prepareOnlineUpdateRelease({ ...options, destination: freshDest, ...app })).rejects.toThrow()
    await expect(readdir(freshDest)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retains application high-water mark across withdrawal, history-only imports, and failed reservations', async () => {
    await expect(prepareOnlineUpdateRelease(options)).rejects.toThrow('显式撤回')
    const app030 = await applicationOptions('0.3.0')
    const first = await prepareOnlineUpdateRelease({ ...options, ...app030, catalogRevision: 1 })
    const withdrawn = await prepareOnlineUpdateRelease({ ...options, catalogRevision: 2, dropApplication: true })
    expect(withdrawn.catalog.application).toBeNull()
    for (const version of ['0.3.0', '0.2.9']) {
      await expect(prepareOnlineUpdateRelease({ ...options, ...await applicationOptions(version), catalogRevision: 3 })).rejects.toThrow('提高应用版本')
    }
    const keptNull = await prepareOnlineUpdateRelease({ ...options, catalogRevision: 3 })
    expect(keptNull.catalog.application).toBeNull()

    // Inherit authenticated history into a new directory even when both visible manifests are missing.
    const historyOnly = path.join(directory, 'history-only')
    await mkdir(path.join(historyOnly, 'history'), { recursive: true })
    for (const name of await readdir(path.join(first.destination, 'history'))) {
      await writeFile(path.join(historyOnly, 'history', name), await readFile(path.join(first.destination, 'history', name)))
    }
    const nextDest = path.join(directory, 'next-public')
    await expect(prepareOnlineUpdateRelease({
      ...options, destination: nextDest, previousHistoryDir: historyOnly, ...app030, catalogRevision: 4,
    })).rejects.toThrow('提高应用版本')
    const bumped = await prepareOnlineUpdateRelease({
      ...options, destination: nextDest, previousHistoryDir: historyOnly, ...await applicationOptions('0.4.0'), catalogRevision: 4,
    })
    expect(bumped.catalog.application?.version).toBe('0.4.0')
    expect(await readdir(path.join(nextDest, 'history'))).toHaveLength(4)

    // Reservation on failure must not resurrect unpublished channel.
    const app050 = await applicationOptions('0.5.0', 0x43)
    let changed = false
    const interrupted: OnlineUpdateReleaseValidators = { ...validators, verifyOnlineUpdateCatalog(raw, source) {
      const catalog = verifyOnlineUpdateCatalog(raw, source)
      if (!changed && catalog.revision === 5) { changed = true; appendFileSync(app050.installerPath!, 'changed-after-signing') }
      return catalog
    } }
    await expect(prepareOnlineUpdateRelease({ ...options, destination: nextDest, ...app050, catalogRevision: 5, validators: interrupted })).rejects.toThrow('签名准备期间发生变化')
    await expect(prepareOnlineUpdateRelease({ ...options, destination: nextDest, catalogRevision: 5 })).rejects.toThrow('必须大于')
    const recovered = await prepareOnlineUpdateRelease({ ...options, destination: nextDest, ...await applicationOptions('0.6.0'), catalogRevision: 6 })
    expect(recovered.catalog.application?.version).toBe('0.6.0')
  }, 30_000)

  it('imports a baseline latest manifest without history/ (preserving compact bytes up to 256 KiB) and rejects tampered history records or overflow', async () => {
    const first = await prepareOnlineUpdateRelease({ ...options, ...await applicationOptions('0.3.0') })
    const history = path.join(first.destination, 'history')
    for (const name of await readdir(history)) await rm(path.join(history, name))
    await rmdir(history)
    // Rewrite baseline manifest.json/txt right at the 256 KiB single-file limit (where pretty-printing would bloat it past 256 KiB if reformatted).
    const baseEnvelope = JSON.parse(await readFile(first.manifestPath, 'utf8'))
    const compactBase = JSON.stringify(baseEnvelope)
    const maxPadded = `${compactBase}${' '.repeat(256 * 1024 - Buffer.byteLength(compactBase))}`
    expect(Buffer.byteLength(maxPadded)).toBe(256 * 1024)
    await writeFile(first.manifestPath, maxPadded)
    await writeFile(path.join(first.destination, 'manifest.txt'), maxPadded)

    const second = await prepareOnlineUpdateRelease({ ...options, ...await applicationOptions('0.4.0'), catalogRevision: 2 })
    const archivedNames = (await readdir(path.join(second.destination, 'history'))).sort()
    expect(archivedNames).toHaveLength(2)
    expect(await readFile(path.join(second.destination, 'history', archivedNames[0]!), 'utf8')).toBe(maxPadded)

    const latest = await readFile(second.manifestPath)
    const name = archivedNames[0]!
    const original = await readFile(path.join(history, name))
    const envelope = JSON.parse(original.toString('utf8'))
    await writeFile(path.join(history, name), JSON.stringify({ ...envelope, signature: Buffer.alloc(64).toString('base64') }))
    await expect(prepareOnlineUpdateRelease({ ...options, ...await applicationOptions('0.5.0'), catalogRevision: 3 })).rejects.toThrow()
    await writeFile(path.join(history, name), original)
    const badName = `1-${'0'.repeat(64)}.json`
    await rename(path.join(history, name), path.join(history, badName))
    await expect(prepareOnlineUpdateRelease({ ...options, ...await applicationOptions('0.5.0'), catalogRevision: 3 })).rejects.toThrow('文件名与签名')
    await rename(path.join(history, badName), path.join(history, name))
    expect(await readFile(second.manifestPath)).toEqual(latest)

    const overflowDest = path.join(directory, 'overflow-public')
    await mkdir(path.join(overflowDest, 'history'), { recursive: true })
    await Promise.all(Array.from({ length: 1025 }, (_, index) => writeFile(path.join(overflowDest, 'history', `${index + 1}-${'0'.repeat(64)}.json`), '{}')))
    await expect(prepareOnlineUpdateRelease({ ...options, destination: overflowDest, ...await applicationOptions('0.5.0') })).rejects.toThrow('1024')
  })

  it('rejects unknown, removed frontend, or repeated CLI flags without making output', async () => {
    for (const args of [
      ['prepare', '--out', directory, '--out', directory],
      ['prepare', '--unknown', 'value'],
      ['prepare', '--client', directory, '--revision', '2', '--catalog-revision', '1', '--out', options.destination, '--key', keys.privatePath, '--source', options.sourcePath],
      ['prepare', '--drop-frontend', '--catalog-revision', '1', '--out', options.destination, '--key', keys.privatePath, '--source', options.sourcePath],
      ['keygen', '--out', directory, '--force', 'true'],
    ]) {
      await expect(runOnlineUpdateRelease(args)).rejects.toThrow()
    }
    await expect(readdir(options.destination)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
