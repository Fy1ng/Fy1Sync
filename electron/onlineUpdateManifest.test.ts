import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseOnlineUpdateSource, secureUpdateUrl, updateBase64, verifyOnlineUpdateCatalog, verifyOnlineUpdateCatalogV1, verifyOnlineUpdateCatalogV2 } from './onlineUpdateManifest'
import { UPDATE_LIMITS, type CoreUpdateEntry, type OnlineUpdateCatalog, type OnlineUpdateSource } from './onlineUpdateContracts'

const keys = generateKeyPairSync('ed25519')
const source: OnlineUpdateSource = { publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), mirrors: [
  { id: 'github', manifestUrl: 'https://updates.example.org/manifest.json' }, { id: 'gitcode', manifestUrl: 'https://mirror.example.org/manifest.json' },
] }
const wireCatalog = {
  kind: 'fy1sync-update-catalog' as const,
  schemaVersion: 1 as const,
  revision: 1,
  frontend: null as Record<string, unknown> | null,
  application: {
    platform: 'win32' as const, arch: 'x64' as const, version: '0.3.0', sha256: 'a'.repeat(64), bytes: 100, notes: '完整更新',
    downloads: { github: { url: 'https://github.com/example/project/releases/download/v0.3.0/setup.exe', redirectOrigins: ['https://release-assets.githubusercontent.com'] } },
  },
}
const expectedCatalog: OnlineUpdateCatalog = {
  kind: 'fy1sync-update-catalog',
  schemaVersion: 1,
  revision: 1,
  hasLegacyFrontend: false,
  application: wireCatalog.application,
  core: null,
}
const signed = (value: unknown) => {
  const payload = Buffer.from(JSON.stringify(value))
  return { payload: payload.toString('base64'), signature: sign(null, payload, keys.privateKey).toString('base64') }
}

describe('signed executable update metadata', () => {
  it('authenticates exact payload bytes and returns normalized independent values', () => {
    expect(parseOnlineUpdateSource(source)).toEqual(source)
    const envelope = signed(wireCatalog)
    expect(verifyOnlineUpdateCatalog(envelope, source)).toEqual(expectedCatalog)
    envelope.payload = Buffer.from(JSON.stringify(wireCatalog) + ' ').toString('base64')
    expect(() => verifyOnlineUpdateCatalog(envelope, source)).toThrow()
    expect(() => verifyOnlineUpdateCatalog(signed({ ...wireCatalog, kind: 'fy1sync-stylepack-catalog' }), source)).toThrow()
    expect(() => verifyOnlineUpdateCatalog({ ...signed(wireCatalog), trusted: true }, source)).toThrow()
    expect(() => verifyOnlineUpdateCatalog({ ...signed(wireCatalog), signature: Buffer.alloc(64).toString('base64') }, source)).toThrow()
  })

  it('accepts signed withdrawal and treats signed legacy frontend objects as opaque without propagating them', () => {
    expect(verifyOnlineUpdateCatalog(signed({ ...wireCatalog, frontend: null, application: null }), source)).toEqual({
      kind: 'fy1sync-update-catalog',
      schemaVersion: 1,
      revision: 1,
      hasLegacyFrontend: false,
      application: null,
      core: null,
    })
    const legacy = verifyOnlineUpdateCatalog(signed({
      ...wireCatalog,
      frontend: { revision: 2, path: '../ignored-opaque-legacy', arbitrary: true },
    }), source)
    expect(legacy).toEqual({ ...expectedCatalog, hasLegacyFrontend: true })
    expect('frontend' in legacy).toBe(false)
    for (const invalidFrontend of ['string', 123, true, []]) {
      expect(() => verifyOnlineUpdateCatalog(signed({ ...wireCatalog, frontend: invalidFrontend }), source)).toThrow()
    }
    expect(() => verifyOnlineUpdateCatalog(signed({ kind: 'fy1sync-update-catalog', schemaVersion: 1, revision: 1, application: null }), source)).toThrow()
  })

  it('validates shipped online-update-source.json .txt mirror URLs and canonical Base64', () => {
    const shippedRaw = JSON.parse(readFileSync(new URL('../packaging/online-update-source.json', import.meta.url), 'utf8'))
    const shipped = parseOnlineUpdateSource(shippedRaw)
    expect(shipped).not.toBeNull()
    expect(shipped?.mirrors.map(item => item.id)).toEqual(['gitcode', 'github'])
    for (const mirror of shipped?.mirrors ?? []) {
      expect(mirror.manifestUrl.endsWith('/manifest.txt')).toBe(true)
    }
    expect(updateBase64('YQ==', 1).toString()).toBe('a')
    for (const value of ['YR==', 'YQ', 'YQ==\n', '=YQ=', 'YQ===', '!Q==']) expect(() => updateBase64(value, 8)).toThrow()
  })

  it.each([
    'http://updates.example.org/manifest.json', 'https://user:password@updates.example.org/x', 'https://127.0.0.1/x',
    'https://2130706433/x', 'https://[::1]/x', 'https://localhost/x', 'https://a.local/x', 'https://a.internal/x',
    'https://updates.example.org:8443/x', 'https://updates.example.org/x#fragment', 'https://updates.example.org/x?token=secret',
    'https://updates.example.org./x', 'https://updates.example.org\\@evil.example.org/x',
  ])('refuses unsafe embedded source %s', url => {
    expect(() => parseOnlineUpdateSource({ ...source, mirrors: [{ id: 'github', manifestUrl: url }] })).toThrow()
  })

  it('does not accept alternate keys, duplicate sources or private-key fields', () => {
    expect(parseOnlineUpdateSource(null)).toBeNull()
    expect(() => parseOnlineUpdateSource({ ...source, privateKey: 'never accepted' })).toThrow()
    expect(() => parseOnlineUpdateSource({ ...source, mirrors: [source.mirrors[0], source.mirrors[0]] })).toThrow()
    expect(() => parseOnlineUpdateSource({ ...source, publicKey: 'not-base64' })).toThrow()
    const other = generateKeyPairSync('ed25519')
    expect(() => verifyOnlineUpdateCatalog(signed(wireCatalog), { ...source, publicKey: other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })).toThrow()
  })

  it.each([
    { platform: 'linux' }, { arch: 'arm64' }, { bytes: UPDATE_LIMITS.installerBytes + 1 }, { downloads: {} },
    { downloads: { automatic: { url: 'https://a.example.org/a', redirectOrigins: [] } } },
    { downloads: { github: { url: 'https://a.example.org/a', redirectOrigins: ['https://cdn.example.org/path'] } } },
    { downloads: { github: { url: 'https://a.example.org/a', redirectOrigins: ['https://cdn.example.org/'] } } },
    { downloads: { github: { url: 'https://a.example.org/a', redirectOrigins: ['https://cdn.example.org', 'https://cdn.example.org'] } } },
    { downloads: { github: { url: 'https://a.example.org/a', redirectOrigins: [], headers: { Cookie: 'forbidden' } } } },
  ])('refuses unsafe installer metadata %j', changes => {
    expect(() => verifyOnlineUpdateCatalog(signed({ ...wireCatalog, application: { ...wireCatalog.application, ...changes } }), source)).toThrow()
  })

  it('allows signed CDN query strings, but never URL credentials', () => {
    expect(secureUpdateUrl('https://cdn.example.org/setup.exe?signature=public', true).hostname).toBe('cdn.example.org')
    expect(() => secureUpdateUrl('https://name:password@cdn.example.org/setup.exe', true)).toThrow()
  })

  it('strictly validates v2 catalogs with core entries and separates v1/v2 verifiers', () => {
    const validCore: CoreUpdateEntry = {
      version: '0.3.0',
      platform: 'win32',
      arch: 'x64',
      runtimeFingerprint: '1'.repeat(64),
      sha256: '2'.repeat(64),
      bytes: 1024,
      asar: { sha256: '3'.repeat(64), bytes: 2048 },
      networkRuntime: { sha256: '4'.repeat(64), bytes: 512 },
      downloads: {
        github: { url: 'https://github.com/example/project/releases/download/v0.3.0/core.bin', redirectOrigins: ['https://release-assets.githubusercontent.com'] },
      },
    }
    const wireV2 = {
      kind: 'fy1sync-update-catalog' as const,
      schemaVersion: 2 as const,
      revision: 2,
      application: wireCatalog.application,
      core: validCore,
    }
    const signedV2 = signed(wireV2)
    expect(verifyOnlineUpdateCatalogV2(signedV2, source)).toEqual({
      kind: 'fy1sync-update-catalog',
      schemaVersion: 2,
      revision: 2,
      hasLegacyFrontend: false,
      application: wireCatalog.application,
      core: validCore,
    })
    expect(() => verifyOnlineUpdateCatalogV1(signedV2, source)).toThrow()
    expect(() => verifyOnlineUpdateCatalogV2(signed(wireCatalog), source)).toThrow()

    // Withdrawn application MUST have core === null
    expect(() => verifyOnlineUpdateCatalogV2(signed({ ...wireV2, application: null, core: validCore }), source)).toThrow()
    expect(verifyOnlineUpdateCatalogV2(signed({ ...wireV2, application: null, core: null }), source)).toMatchObject({
      schemaVersion: 2, application: null, core: null,
    })
    // Version mismatch between core and application rejected
    expect(() => verifyOnlineUpdateCatalogV2(signed({ ...wireV2, core: { ...validCore, version: '0.3.1' } }), source)).toThrow()
    // Core downloads must be a subset of application downloads
    expect(() => verifyOnlineUpdateCatalogV2(signed({
      ...wireV2,
      core: {
        ...validCore,
        downloads: { gitcode: { url: 'https://gitcode.com/example/core.bin', redirectOrigins: [] } },
      },
    }), source)).toThrow()
    // Oversized core archive rejected
    expect(() => verifyOnlineUpdateCatalogV2(signed({
      ...wireV2,
      core: { ...validCore, bytes: UPDATE_LIMITS.coreArchiveBytes + 1 },
    }), source)).toThrow()
    // v2 requires frontend === null (never legacy object)
    expect(() => verifyOnlineUpdateCatalogV2(signed({ ...wireV2, frontend: { legacy: true } }), source)).toThrow()
  })
})
