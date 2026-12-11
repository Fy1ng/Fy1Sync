import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'
import { StreamFailureError } from '../server/networkFailure'
import { NetworkPolicy } from '../server/networkPolicy'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '../server/networkTls.testFixture'
import { createOfficialToolTransport, describeToolUpdateEgress, ManagedYtdlp, officialDownload, parseManagedManifest, releaseChecksum } from './toolUpdater'
import { ytdlpReleaseAsset } from './toolPlatform'

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    access: vi.fn(original.access),
    chmod: vi.fn(original.chmod),
    lstat: vi.fn(original.lstat),
    realpath: vi.fn(original.realpath),
    rename: vi.fn(original.rename),
    writeFile: vi.fn(original.writeFile),
  }
})

const roots: string[] = []
afterEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(access).mockReset().mockImplementation(actual.access)
  vi.mocked(lstat).mockReset().mockImplementation(actual.lstat)
  vi.mocked(realpath).mockReset().mockImplementation(actual.realpath)
  vi.mocked(rename).mockReset().mockImplementation(actual.rename)
  vi.mocked(writeFile).mockReset().mockImplementation(actual.writeFile)
  vi.mocked(chmod).mockClear()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function fixture(platform: NodeJS.Platform = 'win32', arch = 'x64') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-update-')); roots.push(root)
  const network = { version: '2026.10.21', bytes: Buffer.from('verified executable fixture'), wrongHash: false, fail: false }
  const asset = ytdlpReleaseAsset(platform, arch)!
  const options = { platform, arch }
  const transport = vi.fn(async (url: string) => {
    if (network.fail) throw new Error('Download failed https://upstream.example/release?token=PRIVATE_TOKEN Cookie=PRIVATE_COOKIE')
    const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${network.version}/`
    if (url.endsWith('/releases/latest')) return new Response(JSON.stringify({ tag_name: network.version, draft: false, prerelease: false,
      assets: [{ name: asset, browser_download_url: base + asset, size: network.bytes.length }, { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 }] }))
    if (url === base + 'SHA2-256SUMS') return new Response(`${network.wrongHash ? 'a'.repeat(64) : createHash('sha256').update(network.bytes).digest('hex')}  ${asset}\n`)
    if (url === base + asset) return new Response(network.bytes)
    throw new Error('unexpected test URL')
  })
  const verify = vi.fn(async (_file: string) => network.version)
  const updater = new ManagedYtdlp(root, { transport, verify, ...options })
  return { root, network, transport, verify, updater, options, asset }
}
describe('managed yt-dlp updater', () => {
  it('accepts a canonical macOS system parent alias for updates, startup and rollback', async () => {
    const f = await fixture('darwin', 'arm64')
    const userData = path.join(f.root, 'var', 'folders', 'user-data')
    await mkdir(userData, { recursive: true })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const canonicalUserData = path.join(f.root, 'private', 'var', 'folders', 'user-data')
    vi.mocked(realpath).mockImplementation((async file => {
      const resolved = await actual.realpath(file)
      const relative = path.relative(userData, resolved)
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
        ? path.join(canonicalUserData, relative) : resolved
    }) as typeof realpath)
    const updater = new ManagedYtdlp(userData, { ...f.options, transport: f.transport, verify: f.verify })
    expect(await updater.activePath()).toBeUndefined()
    expect(f.transport).not.toHaveBeenCalled()
    expect((await updater.update()).phase).toBe('ready')
    const selected = await updater.activePath()
    expect(await readFile(selected!)).toEqual(f.network.bytes)
    expect(await new ManagedYtdlp(userData, f.options).activePath()).toBe(selected)
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('next native executable')
    expect((await updater.update()).phase).toBe('ready')
    expect((await updater.restore('previous')).phase).toBe('restored')
    expect(await updater.activePath()).toBe(selected)
    expect((await updater.restore('bundled')).activeVersion).toBeUndefined()
    expect(await new ManagedYtdlp(userData, f.options).activePath()).toBeUndefined()
  })
  it.each(['managed-root', 'executable'] as const)('rejects canonical %s escape instead of treating it as a system parent alias', async target => {
    const f = await fixture('darwin', 'arm64')
    expect((await f.updater.update()).phase).toBe('ready')
    const selected = await f.updater.activePath()
    const root = path.join(f.root, 'managed-tools', 'yt-dlp')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const canonicalRoot = await actual.realpath(f.root)
    const targetPath = target === 'managed-root' ? root : selected!
    const canonicalTarget = await actual.realpath(targetPath)
    vi.mocked(realpath).mockClear().mockImplementation((async file => {
      const resolved = await actual.realpath(file)
      return resolved === canonicalTarget ? path.join(canonicalRoot, 'escaped', path.basename(resolved)) : resolved
    }) as typeof realpath)
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBeUndefined()
    expect(realpath).toHaveBeenCalledWith(targetPath)
    expect(f.transport).toHaveBeenCalledTimes(3)
  })
  it('rejects a userData root symlink even when its parent may have a canonical alias', async () => {
    const f = await fixture('darwin', 'arm64')
    const outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-outside-')); roots.push(outside)
    const linkedRoot = path.join(f.root, 'linked-data')
    await symlink(outside, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir')
    const updater = new ManagedYtdlp(linkedRoot, { ...f.options, transport: f.transport, verify: f.verify })
    expect(await updater.activePath()).toBeUndefined()
    expect((await updater.update()).phase).toBe('error')
    expect(await readdir(outside)).toEqual([])
    expect(f.verify).not.toHaveBeenCalled()
  })
  it('rejects a managed yt-dlp root symlink without writing through it', async () => {
    const f = await fixture('darwin', 'arm64')
    const outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-outside-')); roots.push(outside)
    await mkdir(path.join(f.root, 'managed-tools'))
    await symlink(outside, path.join(f.root, 'managed-tools', 'yt-dlp'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await f.updater.activePath()).toBeUndefined()
    expect((await f.updater.update()).phase).toBe('error')
    expect(await readdir(outside)).toEqual([])
    expect(f.verify).not.toHaveBeenCalled()
  })
  it('rejects a version-directory symlink even when its target stays inside userData', async () => {
    const f = await fixture('darwin', 'arm64')
    await f.updater.update()
    const selected = await f.updater.activePath()
    const directory = path.dirname(selected!), moved = path.join(f.root, 'linked-version')
    await rename(directory, moved)
    await symlink(moved, directory, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBeUndefined()
    expect(await readFile(path.join(moved, 'yt-dlp'))).toEqual(f.network.bytes)
  })
  it.each([
    ['darwin', 'x64', 'yt-dlp'], ['darwin', 'arm64', 'yt-dlp'],
    ['linux', 'x64', 'yt-dlp_linux'], ['linux', 'arm64', 'yt-dlp_linux_aarch64'],
    ['win32', 'arm64', 'yt-dlp_arm64.exe'], ['win32', 'ia32', 'yt-dlp_x86.exe'],
  ] as const)('downloads and restores the matching official asset for %s/%s', async (platform, arch, filename) => {
    const f = await fixture(platform, arch)
    f.verify.mockImplementation(async (file: string) => {
      expect(path.basename(file)).toBe(filename)
      if (platform !== 'win32') {
        expect(chmod).toHaveBeenCalledWith(file, 0o700)
        if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o700)
      }
      return f.network.version
    })
    expect((await f.updater.update()).phase).toBe('ready')
    const selected = await f.updater.activePath()
    expect(path.basename(selected!)).toBe(filename)
    expect(f.transport.mock.calls.map(([url]) => url)).toContain(`https://github.com/yt-dlp/yt-dlp/releases/download/${f.network.version}/${f.asset}`)
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBe(selected)
    const firstVersion = f.network.version
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('next native executable')
    expect((await f.updater.update()).phase).toBe('ready')
    expect((await f.updater.restore('previous')).activeVersion).toBe(firstVersion)
    expect(await f.updater.activePath()).toBe(selected)
  })
  it.each([['linux', 'ia32'], ['darwin', 'ia32'], ['win32', 'riscv64']] as const)('refuses unsupported %s/%s before any network request', async (platform, arch) => {
    const f = await fixture()
    const updater = new ManagedYtdlp(f.root, { platform, arch, transport: f.transport, verify: f.verify })
    expect((await updater.update()).phase).toBe('error')
    expect(await updater.activePath()).toBeUndefined()
    expect(f.transport).not.toHaveBeenCalled()
    expect(f.verify).not.toHaveBeenCalled()
  })
  it.each([
    ['win32', 'x64', 'darwin', 'arm64'], ['darwin', 'arm64', 'win32', 'x64'], ['win32', 'x64', 'win32', 'arm64'],
  ] as const)('does not execute a managed manifest from %s/%s on %s/%s', async (platform, arch, nextPlatform, nextArch) => {
    const f = await fixture(platform, arch)
    await f.updater.update()
    expect(await new ManagedYtdlp(f.root, { platform: nextPlatform, arch: nextArch }).activePath()).toBeUndefined()
    expect(f.transport).toHaveBeenCalledTimes(3)
  })
  it('never uses a Windows checksum to verify the macOS asset', async () => {
    const f = await fixture('darwin', 'arm64')
    const transport = vi.fn(async (url: string) => url.endsWith('/SHA2-256SUMS')
      ? new Response(`${createHash('sha256').update(f.network.bytes).digest('hex')}  yt-dlp.exe\n`)
      : f.transport(url))
    expect((await new ManagedYtdlp(f.root, { ...f.options, transport, verify: f.verify }).update()).phase).toBe('error')
    expect(f.verify).not.toHaveBeenCalled()
    expect(await f.updater.activePath()).toBeUndefined()
  })
  it('requires Unix execute permission when validating and restoring a macOS managed file', async () => {
    const f = await fixture('darwin', 'arm64')
    await f.updater.update()
    const previous = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('next native executable')
    await f.updater.update()
    const active = await f.updater.activePath()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(access).mockImplementation(async (file, mode) => {
      if (file === active && mode === constants.X_OK) throw new Error('permission denied')
      return actual.access(file, mode)
    })
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBe(previous)
    expect(access).toHaveBeenCalledWith(active, constants.X_OK)
    expect((await f.updater.restore('previous')).phase).toBe('restored')
    expect(await f.updater.activePath()).toBe(previous)
  })
  it('keeps the current macOS version when setting execute permission fails', async () => {
    const f = await fixture('darwin', 'x64')
    await f.updater.update()
    const selected = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('next native executable')
    vi.mocked(chmod).mockRejectedValueOnce(new Error('permission denied'))
    expect((await f.updater.update()).phase).toBe('error')
    expect(await f.updater.activePath()).toBe(selected)
    expect(f.verify).toHaveBeenCalledOnce()
    expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).filter(name => name.endsWith('.tmp'))).toEqual([])
  })
  it('rechecks the macOS executable hash after its version process has run', async () => {
    const f = await fixture('darwin', 'x64')
    f.verify.mockImplementation(async file => { await writeFile(file, 'tampered after download'); return f.network.version })
    expect((await f.updater.update()).phase).toBe('error')
    expect(await f.updater.activePath()).toBeUndefined()
    expect(await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).toEqual([])
  })
  it('refuses to activate a macOS file whose execute permission is lost during version verification', async () => {
    const f = await fixture('darwin', 'x64')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    f.verify.mockImplementation(async executable => {
      vi.mocked(access).mockImplementation(async (file, mode) => {
        if (file === executable && mode === constants.X_OK) throw new Error('permission denied')
        return actual.access(file, mode)
      })
      return f.network.version
    })
    expect((await f.updater.update()).phase).toBe('error')
    expect(await f.updater.activePath()).toBeUndefined()
    expect(await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).toEqual([])
  })
  it('does no startup network request and atomically activates a verified version', async () => {
    const f = await fixture()
    expect(await f.updater.activePath()).toBeUndefined()
    expect(f.transport).not.toHaveBeenCalled()
    expect((await f.updater.update()).phase).toBe('ready')
    const selected = await f.updater.activePath()
    expect(await readFile(selected!)).toEqual(f.network.bytes)
    expect(f.verify).toHaveBeenCalledOnce()
    const restarted = new ManagedYtdlp(f.root, f.options)
    expect(await restarted.activePath()).toBe(selected)
    expect(f.transport).toHaveBeenCalledTimes(3)
  })
  it('refuses a managed-tools junction before creating files outside userData', async () => {
    const f = await fixture(), outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-outside-')); roots.push(outside)
    await symlink(outside, path.join(f.root, 'managed-tools'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(await f.updater.activePath()).toBeUndefined()
    expect((await f.updater.update()).phase).toBe('error')
    expect(await readdir(outside)).toEqual([])
  })
  it('uses one in-flight operation for concurrent clicks', async () => {
    const f = await fixture()
    const a = f.updater.update(), b = f.updater.update()
    expect(a).toBe(b)
    expect((await a).phase).toBe('ready')
    expect(f.transport).toHaveBeenCalledTimes(3)
  })
  it.skipIf(process.platform !== 'win32')('keeps the old manifest and selection when atomic replacement is denied', async () => {
    const f = await fixture(); await f.updater.update()
    const selected = await f.updater.activePath(), manifest = path.join(f.root, 'managed-tools', 'yt-dlp', 'active.json')
    const before = await readFile(manifest, 'utf8')
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('second executable')
    await chmod(manifest, 0o444)
    try {
      expect((await f.updater.update()).phase).toBe('error')
      expect(await f.updater.activePath()).toBe(selected)
      expect(await readFile(manifest, 'utf8')).toBe(before)
    } finally { await chmod(manifest, 0o600) }
  })
  it('keeps the previous executable available for active processes and explicit rollback', async () => {
    const f = await fixture()
    await f.updater.update()
    const previous = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('second executable')
    const result = await f.updater.update()
    expect(result.previousVersion).toBe('2026.10.21')
    const active = await f.updater.activePath()
    expect(active).not.toBe(previous)
    expect(await readFile(previous!, 'utf8')).toBe('verified executable fixture')
    expect((await f.updater.restore('previous')).activeVersion).toBe('2026.10.21')
    expect(await f.updater.activePath()).toBe(previous)
    expect((await f.updater.restore('bundled')).activeVersion).toBeUndefined()
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBeUndefined()
  })
  it.each(['checksum', 'network', 'version'] as const)('retains the selected version after %s failure', async failure => {
    const f = await fixture(); await f.updater.update()
    const selected = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('second executable')
    if (failure === 'checksum') f.network.wrongHash = true
    if (failure === 'network') f.network.fail = true
    if (failure === 'version') f.verify.mockResolvedValue('2026.01.01')
    const result = await f.updater.update()
    expect(result.phase).toBe('error')
    expect(await f.updater.activePath()).toBe(selected)
    expect(result.message).not.toMatch(/private|https|token|syncer-update/)
    expect(result.errorDetail).toMatchObject({ code: failure === 'version' ? 'verification' : failure })
    if (failure === 'network') expect(result.errorDetail).toMatchObject({ cause: { message: expect.stringContaining('Download failed') } })
    expect(JSON.stringify(result.errorDetail)).not.toMatch(/PRIVATE_TOKEN|PRIVATE_COOKIE/)
    expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).filter(name => name.endsWith('.tmp'))).toEqual([])
  })
  it('safely rejects oversized or corrupt startup manifests without a network request', async () => {
    const f = await fixture(); await f.updater.update()
    const manifest = path.join(f.root, 'managed-tools', 'yt-dlp', 'active.json')
    for (const text of ['not json', '{"schema":2}', 'a'.repeat(4097), '{"schema":1,"active":{"id":"../../evil.exe"}}']) {
      await writeFile(manifest, text)
      expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBeUndefined()
    }
    expect(f.transport).toHaveBeenCalledTimes(3)
  })
  it('falls back to a hash-verified previous version after an active file is corrupted', async () => {
    const f = await fixture(); await f.updater.update()
    const old = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('second executable'); await f.updater.update()
    await writeFile((await f.updater.activePath())!, 'damaged')
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBe(old)
    await writeFile(old!, 'also damaged')
    expect(await new ManagedYtdlp(f.root, f.options).activePath()).toBeUndefined()
  })
  it('never downgrades a newer managed version or downloads an already bundled stable version', async () => {
    const f = await fixture()
    const updater = new ManagedYtdlp(f.root, { transport: f.transport, verify: f.verify, baselineVersion: '2026.10.21', ...f.options })
    expect((await updater.update()).phase).toBe('current')
    expect(f.transport).toHaveBeenCalledTimes(1)
    expect(f.verify).not.toHaveBeenCalled()
  })
  it('switches back to a newer bundled baselineVersion after upgrade and prunes unreferenced managed directories', async () => {
    const f = await fixture()
    await f.updater.update() // v1: 2026.10.21
    const v1Dir = path.dirname((await f.updater.activePath())!)
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('v2 executable')
    await f.updater.update()
    const v2Dir = path.dirname((await f.updater.activePath())!)
    f.network.version = '2026.10.23'; f.network.bytes = Buffer.from('v3 executable')
    await f.updater.update()
    const v3Dir = path.dirname((await f.updater.activePath())!)
    const afterThree = await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))
    expect(afterThree).not.toContain(path.basename(v1Dir))
    expect(afterThree).toContain(path.basename(v2Dir))
    expect(afterThree).toContain(path.basename(v3Dir))

    // App upgrade bundles a newer yt-dlp (2026.11.01) -> managed v3 is superseded and cleaned up.
    const upgraded = new ManagedYtdlp(f.root, { ...f.options, baselineVersion: '2026.11.01' })
    expect(await upgraded.activePath()).toBeUndefined()
    const afterUpgrade = await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))
    expect(afterUpgrade).not.toContain(path.basename(v3Dir))
    expect(afterUpgrade).not.toContain(path.basename(v2Dir))
  })
  it.each([true, false])('rejects a duplicate asset or non-official asset URL (%s)', async duplicate => {
    const f = await fixture()
    const transport = vi.fn(async () => new Response(JSON.stringify({ tag_name: '2026.10.22', draft: false, prerelease: false, assets: [
      { name: 'yt-dlp.exe', browser_download_url: duplicate ? 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.22/yt-dlp.exe' : 'https://evil.invalid/yt-dlp.exe', size: 4 },
      ...(duplicate ? [{ name: 'yt-dlp.exe', size: 4 }] : []),
    ] })))
    expect((await new ManagedYtdlp(f.root, { transport, verify: f.verify, ...f.options }).update()).phase).toBe('error')
    expect(f.verify).not.toHaveBeenCalled()
    expect(transport).toHaveBeenCalledOnce()
  })
})
describe('official bounded downloads', () => {
  it.each(['http://github.com/a', 'https://github.com.evil.invalid/a', 'https://evil@github.com/a', 'https://github.com:444/a'])('rejects untrusted destination %s before transport', async url => {
    const transport = vi.fn()
    await expect(officialDownload(url, 10, async () => {}, transport)).rejects.toMatchObject({ code: 'network' })
    expect(transport).not.toHaveBeenCalled()
  })
  it('rejects an off-allowlist redirect and excessive redirects', async () => {
    const external = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://untrusted.invalid/file' } }))
    await expect(officialDownload('https://github.com/file', 10, async () => {}, external)).rejects.toMatchObject({ code: 'network' })
    expect(external).toHaveBeenCalledOnce()
    const loop = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://github.com/file' } }))
    await expect(officialDownload('https://github.com/file', 10, async () => {}, loop)).rejects.toMatchObject({ code: 'network' })
    expect(loop).toHaveBeenCalledTimes(5)
  })
  it.each([true, false])('bounds declared and streamed bytes (%s)', async declared => {
    await expect(officialDownload('https://github.com/file', 4, async () => {}, async () => new Response('too long', { headers: declared ? { 'content-length': '8' } : {} }))).rejects.toMatchObject({ code: 'limit' })
  })
  it('rejects unexpected compression instead of trusting compressed lengths', async () => {
    await expect(officialDownload('https://github.com/file', 20, async () => {}, async () => new Response('decoded', { headers: { 'content-encoding': 'gzip', 'content-length': '5' } }))).rejects.toMatchObject({ code: 'network' })
  })
  it('cancels a stalled body at the operation deadline', async () => {
    vi.useFakeTimers()
    try {
      const pending = officialDownload('https://github.com/file', 4, async () => {}, async (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')))))
      const assertion = expect(pending).rejects.toMatchObject({ code: 'network' })
      await vi.advanceTimersByTimeAsync(60_001)
      await assertion
    } finally { vi.useRealTimers() }
  })
  it('keeps an actively streaming download alive past 60s when chunks arrive within the idle window', async () => {
    vi.useFakeTimers()
    try {
      const received: Buffer[] = []
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new Uint8Array([1, 2]))
          await new Promise(resolve => setTimeout(resolve, 45_000))
          controller.enqueue(new Uint8Array([3, 4]))
          await new Promise(resolve => setTimeout(resolve, 45_000))
          controller.enqueue(new Uint8Array([5, 6]))
          controller.close()
        },
      })
      const pending = officialDownload('https://github.com/file', 10, async chunk => { received.push(chunk) }, async () => new Response(stream, { status: 200, headers: { 'content-length': '6' } }))
      await vi.advanceTimersByTimeAsync(95_000)
      await pending
      expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]))
    } finally { vi.useRealTimers() }
  })
  it('routes official GitHub downloads and redirects through the configured system proxy', async () => {
    const routes: string[] = []
    const dispatchers: unknown[] = []
    const transport = createOfficialToolTransport({
      network: () => ({
        route: async target => {
          routes.push(target)
          return { kind: 'http', proxyUrl: 'http://127.0.0.1:7890' }
        },
      }),
      fetchImpl: async (input, init) => {
        dispatchers.push((init as { dispatcher?: unknown } | undefined)?.dispatcher)
        const target = String(input)
        if (target === 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp.exe') {
          return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/yt-dlp.exe' } })
        }
        return new Response('ok', { status: 200, headers: { 'content-length': '2' } })
      },
    })
    const received: Buffer[] = []
    await officialDownload('https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp.exe', 10, async chunk => { received.push(chunk) }, transport)
    expect(Buffer.concat(received).toString()).toBe('ok')
    expect(routes).toEqual([
      'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp.exe',
      'https://release-assets.githubusercontent.com/yt-dlp.exe',
    ])
    expect(dispatchers).toHaveLength(2)
    expect(dispatchers.every(Boolean)).toBe(true)
  })
  it('cancels an active download, cleans temporary files and preserves the previous version', async () => {
    const f = await fixture()
    const previous = await f.updater.update()
    expect(previous.phase).toBe('ready')
    const activeBefore = await f.updater.activePath()
    let releaseSecond!: () => void
    const started = new Promise<void>(resolve => { releaseSecond = resolve })
    const nextVersion = '2026.11.23'
    const payload = Buffer.alloc(1024 * 64, 7)
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/releases/latest')) {
        return Response.json({ tag_name: nextVersion, draft: false, prerelease: false, assets: [
          { name: 'yt-dlp.exe', size: payload.length, browser_download_url: `https://github.com/yt-dlp/yt-dlp/releases/download/${nextVersion}/yt-dlp.exe` },
          { name: 'SHA2-256SUMS', size: 128, browser_download_url: `https://github.com/yt-dlp/yt-dlp/releases/download/${nextVersion}/SHA2-256SUMS` },
        ] })
      }
      if (url.endsWith('/SHA2-256SUMS')) return new Response(`${createHash('sha256').update(payload).digest('hex')}  yt-dlp.exe\n`)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 4096))
          releaseSecond()
          init.signal?.addEventListener('abort', () => { try { controller.error(new Error('aborted')) } catch {} }, { once: true })
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-length': String(payload.length) } })
    })
    const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: async () => nextVersion })
    const running = updater.update()
    await started
    const cancelled = await updater.cancel()
    const finished = await running
    expect(cancelled.phase).toBe('cancelled')
    expect(finished.phase).toBe('cancelled')
    expect(cancelled.message).toContain('取消')
    expect(cancelled.errorDetail).toBeUndefined()
    expect(await updater.activePath()).toBe(activeBefore)
  })
  it.each(['yt-dlp.exe', 'yt-dlp_macos', 'yt-dlp_x86.exe', 'yt-dlp_arm64.exe'] as const)('requires exactly one strictly named checksum for %s', asset => {
    const hash = 'a'.repeat(64)
    expect(releaseChecksum(`${hash}  ${asset}\n${hash}  yt-dlp_linux\n`, asset)).toBe(hash)
    for (const text of [`${hash}  ${asset}\n${hash} *${asset}`, `${hash}  ../${asset}`, `bad  ${asset}`, `${hash}  ${asset}.old`, `${hash}  ${asset} `])
      expect(() => releaseChecksum(text, asset)).toThrow()
  })
  it('rejects malformed manifest entries instead of accepting arbitrary paths', () => {
    for (const text of ['null', '[]', '{"schema":1,"url":"https://evil.invalid"}', '{"schema":1,"active":{"id":"C:/evil.exe","version":"2026.10.21","sha256":"' + 'a'.repeat(64) + '"}}']) expect(() => parseManagedManifest(text)).toThrow()
  })
})

async function closedLocalPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as net.AddressInfo
  const port = address.port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

describe('tool updater proxy routing, strict TLS and error diagnostics', () => {
  it.each([
    ['custom-http', 'http://alice:PRIVATE_HTTP_PASS@127.0.0.1:7890', 'http', '自定义 HTTP 代理'],
    ['custom-socks5', 'socks5://bob:PRIVATE_SOCKS_PASS@127.0.0.1:1080', 'socks5', '自定义 SOCKS5 代理'],
  ] as const)('routes official GitHub downloads through %s overseas proxy even when system proxy is DIRECT, without forwarding media headers', async (_label, proxyUrl, protocol, expectedLabel) => {
    const f = await fixture()
    const policy = new NetworkPolicy(
      async () => 'DIRECT',
      () => 'direct',
      Date.now,
      15_000,
      undefined,
      () => ({
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl,
        verifyTls: false,
        verifyProxyTls: false,
        sourceRules: [
          { origin: 'https://api.github.com', headers: { Authorization: 'Bearer SHOULD_NOT_LEAK', 'X-Custom-Media': '1' }, verifyTls: false, verifyProxyTls: false },
        ],
      }),
    )
    const observedHeaders: Record<string, string>[] = []
    const observedDispatchers: unknown[] = []
    const observedTargets: string[] = []
    const transport = createOfficialToolTransport({
      network: () => policy.mediaContext('youtube'),
      fetchImpl: async (input, init) => {
        const target = String(input)
        observedTargets.push(target)
        observedDispatchers.push((init as { dispatcher?: unknown } | undefined)?.dispatcher)
        observedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
        const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${f.network.version}/`
        if (target === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
          return Response.json({
            tag_name: f.network.version,
            draft: false,
            prerelease: false,
            assets: [
              { name: f.asset, browser_download_url: base + f.asset, size: f.network.bytes.length },
              { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
            ],
          })
        }
        if (target === base + 'SHA2-256SUMS') {
          return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/SHA2-256SUMS' } })
        }
        if (target === 'https://release-assets.githubusercontent.com/SHA2-256SUMS') {
          return new Response(`${createHash('sha256').update(f.network.bytes).digest('hex')}  ${f.asset}\n`)
        }
        if (target === base + f.asset) {
          return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/yt-dlp.exe' } })
        }
        if (target === 'https://objects.githubusercontent.com/yt-dlp.exe') {
          return new Response(f.network.bytes, { status: 200, headers: { 'content-length': String(f.network.bytes.length) } })
        }
        throw new Error(`unexpected target ${target}`)
      },
    })
    const updater = new ManagedYtdlp(f.root, { ...f.options, network: () => policy.mediaContext('youtube'), transport, verify: f.verify })
    const egress = await updater.egress()
    expect(egress).toMatchObject({ mode: 'custom', protocol, label: expectedLabel })
    expect(JSON.stringify(egress)).not.toMatch(/alice|bob|PRIVATE_HTTP_PASS|PRIVATE_SOCKS_PASS|127\.0\.0\.1|7890|1080/)

    const result = await updater.update()
    expect(result.phase).toBe('ready')
    expect(observedTargets).toEqual([
      'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest',
      `https://github.com/yt-dlp/yt-dlp/releases/download/${f.network.version}/SHA2-256SUMS`,
      'https://release-assets.githubusercontent.com/SHA2-256SUMS',
      `https://github.com/yt-dlp/yt-dlp/releases/download/${f.network.version}/${f.asset}`,
      'https://objects.githubusercontent.com/yt-dlp.exe',
    ])
    expect(observedDispatchers.every(Boolean)).toBe(true)
    expect(observedHeaders.every(headers => !headers.authorization && !headers['x-custom-media'])).toBe(true)
  })

  it('always enforces TLS verification even when media network preferences disable TLS checks', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const httpsProxy = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise<void>(resolve => httpsProxy.listen(0, '127.0.0.1', () => resolve()))
    const port = (httpsProxy.address() as net.AddressInfo).port
    try {
      const policy = new NetworkPolicy(
        async () => 'DIRECT',
        () => 'direct',
        Date.now,
        15_000,
        undefined,
        () => ({
          ...DEFAULT_MEDIA_NETWORK,
          routing: 'custom',
          proxyUrl: `https://alice:PRIVATE_TLS_PASS@127.0.0.1:${port}`,
          verifyTls: false,
          verifyProxyTls: false,
          fallbackDirect: false,
        }),
      )
      const updater = new ManagedYtdlp(f.root, {
        ...f.options,
        network: () => policy.mediaContext('youtube'),
        verify: f.verify,
      })
      const result = await updater.update()
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('tls-certificate')
      expect(result.message).toContain('TLS 证书校验失败')
      expect(result.message).toContain('已保留原版本')
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE_TLS_PASS/)
      expect(await f.updater.activePath()).toBe(selected)
    } finally {
      await new Promise<void>(resolve => httpsProxy.close(() => resolve()))
    }
  })

  it('reports unreachable custom proxy clearly without leaking proxy credentials and preserves previous version', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const port = await closedLocalPort()
    const policy = new NetworkPolicy(
      async () => 'DIRECT',
      () => 'direct',
      Date.now,
      15_000,
      undefined,
      () => ({
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl: `http://alice:PRIVATE_PROXY_PASS@127.0.0.1:${port}`,
        fallbackDirect: false,
      }),
    )
    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      network: () => policy.mediaContext('youtube'),
      verify: f.verify,
    })
    const result = await updater.update()
    expect(result.phase).toBe('error')
    expect(result.errorReason).toBe('proxy-unreachable')
    expect(result.message).toContain('无法连接代理服务器')
    expect(result.message).toContain('已保留原版本')
    expect(result.errorHint).toContain('设置 > 通用 > 网络')
    expect(JSON.stringify(result)).not.toMatch(new RegExp(`alice|PRIVATE_PROXY_PASS|127\\.0\\.0\\.1|${port}`))
    expect(await updater.activePath()).toBe(selected)
  })

  it('always enforces target TLS verification through an HTTP CONNECT proxy even when media verifyTls is false', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const tlsTarget = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise<void>(resolve => tlsTarget.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (tlsTarget.address() as net.AddressInfo).port

    const connectSockets = new Set<net.Socket>()
    const connectProxy = net.createServer(client => {
      connectSockets.add(client)
      client.on('close', () => connectSockets.delete(client))
      let headerBuf = ''
      const onData = (chunk: Buffer) => {
        headerBuf += chunk.toString('utf8')
        if (!headerBuf.includes('\r\n\r\n')) return
        client.off('data', onData)
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          client.pipe(upstream)
          upstream.pipe(client)
        })
        connectSockets.add(upstream)
        upstream.on('close', () => connectSockets.delete(upstream))
        upstream.on('error', () => client.destroy())
        client.on('error', () => upstream.destroy())
      }
      client.on('data', onData)
    })
    await new Promise<void>(resolve => connectProxy.listen(0, '127.0.0.1', () => resolve()))
    const proxyPort = (connectProxy.address() as net.AddressInfo).port
    try {
      const policy = new NetworkPolicy(
        async () => 'DIRECT',
        () => 'direct',
        Date.now,
        15_000,
        undefined,
        () => ({
          ...DEFAULT_MEDIA_NETWORK,
          routing: 'custom',
          proxyUrl: `http://127.0.0.1:${proxyPort}`,
          verifyTls: false,
          verifyProxyTls: false,
          fallbackDirect: false,
        }),
      )
      const updater = new ManagedYtdlp(f.root, { ...f.options, network: () => policy.mediaContext('youtube'), verify: f.verify })
      const result = await updater.update()
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('tls-certificate')
      expect(result.message).toContain('TLS 证书校验失败')
      expect(JSON.stringify(result)).not.toMatch(new RegExp(`127\\.0\\.0\\.1|${proxyPort}|${targetPort}`))
      expect(await updater.activePath()).toBe(selected)
    } finally {
      for (const socket of connectSockets) socket.destroy()
      await Promise.all([
        new Promise<void>(resolve => connectProxy.close(() => resolve())),
        new Promise<void>(resolve => tlsTarget.close(() => resolve())),
      ])
    }
  })

  it('classifies real HTTP CONNECT 407 proxy responses with HTTP 407 without leaking proxy endpoint', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const proxy407 = net.createServer(client => {
      client.once('data', () => {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n')
      })
    })
    await new Promise<void>(resolve => proxy407.listen(0, '127.0.0.1', () => resolve()))
    const proxyPort = (proxy407.address() as net.AddressInfo).port
    try {
      const policy = new NetworkPolicy(
        async () => 'DIRECT',
        () => 'direct',
        Date.now,
        15_000,
        undefined,
        () => ({
          ...DEFAULT_MEDIA_NETWORK,
          routing: 'custom',
          proxyUrl: `http://user:PRIVATE_407_PASS@127.0.0.1:${proxyPort}`,
          fallbackDirect: false,
        }),
      )
      const updater = new ManagedYtdlp(f.root, { ...f.options, network: () => policy.mediaContext('youtube'), verify: f.verify })
      const result = await updater.update()
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('proxy-rejected')
      expect(result.message).toContain('HTTP 407')
      expect(result.message).toContain('已保留原版本')
      expect(JSON.stringify(result)).not.toMatch(new RegExp(`PRIVATE_407_PASS|127\\.0\\.0\\.1|${proxyPort}`))
      expect(await updater.activePath()).toBe(selected)
    } finally {
      await new Promise<void>(resolve => proxy407.close(() => resolve()))
    }
  })

  it('rejects malformed percent-encoded proxy credentials consistently in egress preview and update execution', async () => {
    const f = await fixture()
    const policy = new NetworkPolicy(
      async () => 'DIRECT',
      () => 'direct',
      Date.now,
      15_000,
      undefined,
      () => ({
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'custom',
        proxyUrl: 'http://user%ZZ:pass@127.0.0.1:7890',
        fallbackDirect: false,
      }),
    )
    const egress = await describeToolUpdateEgress(policy.mediaContext('youtube'))
    expect(egress).toMatchObject({ mode: 'custom', protocol: 'unsupported', problem: 'proxy-type-unsupported', label: '自定义代理配置无效' })
    expect(JSON.stringify(egress)).not.toMatch(/user%ZZ|pass|127\.0\.0\.1|7890/)

    const updater = new ManagedYtdlp(f.root, { ...f.options, network: () => policy.mediaContext('youtube'), verify: f.verify })
    const result = await updater.update()
    expect(result.phase).toBe('error')
    expect(result.errorReason).toBe('proxy-unsupported')
    expect(JSON.stringify(result)).not.toMatch(/user%ZZ|pass|127\.0\.0\.1|7890/)
  })

  it('summarizes system proxy, ordered PAC candidates, direct and unsupported SOCKS4 egress modes safely', async () => {
    const systemHttp = new NetworkPolicy(async () => 'PROXY secret:pass@127.0.0.1:7890', () => 'direct')
    const httpEgress = await describeToolUpdateEgress(systemHttp.mediaContext('youtube'))
    expect(httpEgress).toMatchObject({ mode: 'platform', protocol: 'http', fallbackDirect: false, label: '系统 HTTP 代理' })
    expect(JSON.stringify(httpEgress)).not.toMatch(/secret|pass|127\.0\.0\.1|7890/)

    const pacDirectFirst = new NetworkPolicy(async () => 'SOCKS4 127.0.0.1:1080; DIRECT; PROXY 127.0.0.1:7890', () => 'direct')
    expect(await describeToolUpdateEgress(pacDirectFirst.mediaContext('youtube'))).toMatchObject({
      mode: 'platform',
      protocol: 'direct',
      problem: 'socks4-unsupported',
    })

    const pacDirectFallback = new NetworkPolicy(async () => 'PROXY 127.0.0.1:7890; DIRECT', () => 'direct')
    const pacFallbackEgress = await describeToolUpdateEgress(pacDirectFallback.mediaContext('youtube'))
    expect(pacFallbackEgress).toMatchObject({ mode: 'platform', protocol: 'http', fallbackDirect: true })
    expect(pacFallbackEgress.label).toContain('直连回退')

    const socks4 = new NetworkPolicy(async () => 'SOCKS4 127.0.0.1:1080', () => 'direct')
    const socks4Egress = await describeToolUpdateEgress(socks4.mediaContext('youtube'))
    expect(socks4Egress).toMatchObject({ mode: 'platform', protocol: 'unsupported', problem: 'socks4-unsupported' })
    expect(socks4Egress.label).toContain('SOCKS4')

    const directOnly = new NetworkPolicy(async () => 'PROXY 127.0.0.1:7890', () => 'direct', Date.now, 15_000, undefined, () => ({
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'direct',
    }))
    expect(await describeToolUpdateEgress(directOnly.mediaContext('youtube'))).toMatchObject({ mode: 'direct', protocol: 'direct', label: '直接连接' })
  })

  it('classifies network-storage-untrusted as its own proxy problem while keeping genuine unsupported proxies distinct', async () => {
    const f = await fixture()
    const refusal = new StreamFailureError({ stage: 'proxy', code: 'network-storage-untrusted', message: '网络配置文件权限或所有者校验失败，已阻止使用不安全配置' })
    const storageTransport = vi.fn(async () => { throw refusal })
    const storageResult = await new ManagedYtdlp(f.root, { ...f.options, transport: storageTransport, verify: f.verify }).update()
    expect(storageResult.phase).toBe('error')
    expect(storageResult.errorReason).toBe('proxy-unsupported')
    expect(storageResult.errorDetail).toMatchObject({ proxyProblem: 'network-storage-untrusted' })
    expect(storageResult.message).toContain('权限或所有者校验失败')
    expect(storageResult.message).toContain('已保留原版本')

    const unsupportedTransport = vi.fn(async () => {
      throw new StreamFailureError({ stage: 'proxy', code: 'proxy-type-unsupported', message: '系统代理类型不受支持' })
    })
    const unsupportedResult = await new ManagedYtdlp(f.root, { ...f.options, transport: unsupportedTransport, verify: f.verify }).update()
    expect(unsupportedResult.errorReason).toBe('proxy-unsupported')
    expect(unsupportedResult.errorDetail).toMatchObject({ proxyProblem: 'proxy-type-unsupported' })
    expect(unsupportedResult.message).toContain('无法读取或不支持当前代理设置')
  })

  it('describes YouTube dedicated proxy egress without leaking credentials and fails closed on invalid youtubeProxyUrl even with fallbackDirect', async () => {
    const f = await fixture()
    for (const [youtubeProxyUrl, protocol, label] of [
      ['http://alice:secret@127.0.0.1:7890', 'http', 'YouTube 专用 HTTP 代理'],
      ['https://alice:secret@127.0.0.1:8443', 'https', 'YouTube 专用 HTTPS 代理'],
      ['socks5://alice:secret@127.0.0.1:1080', 'socks5', 'YouTube 专用 SOCKS5 代理'],
    ] as const) {
      const policy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => ({
        ...DEFAULT_MEDIA_NETWORK,
        routing: 'platform',
        youtubeProxyUrl,
        fallbackDirect: true,
      }))
      const egress = await describeToolUpdateEgress(policy.mediaContext('youtube'))
      expect(egress).toMatchObject({ mode: 'platform', protocol, fallbackDirect: true, label: `${label}（代理不可达时可直连）` })
      expect(JSON.stringify(egress)).not.toMatch(/alice|secret|127\.0\.0\.1|7890|8443|1080/)
    }

    // Invalid youtubeProxyUrl must never bypass to direct even when fallbackDirect is enabled.
    const invalidPolicy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => ({
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'platform',
      youtubeProxyUrl: 'http://user%ZZ:pass@127.0.0.1:7890',
      fallbackDirect: true,
    }))
    const invalidEgress = await describeToolUpdateEgress(invalidPolicy.mediaContext('youtube'))
    expect(invalidEgress).toMatchObject({
      mode: 'platform',
      protocol: 'unsupported',
      problem: 'proxy-type-unsupported',
      label: 'YouTube 专用代理配置无效',
    })
    expect(JSON.stringify(invalidEgress)).not.toMatch(/user%ZZ|pass|127\.0\.0\.1|7890/)

    const updater = new ManagedYtdlp(f.root, { ...f.options, network: () => invalidPolicy.mediaContext('youtube'), verify: f.verify })
    const result = await updater.update()
    expect(result.phase).toBe('error')
    expect(result.errorReason).toBe('proxy-unsupported')
    expect(JSON.stringify(result)).not.toMatch(/user%ZZ|pass|127\.0\.0\.1|7890/)
  })

  it('distinguishes plain HTTP 403 forbidden from rate-limited HTTP 403 and excludes arbitrary HTTP body text from errorDetail', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const transport = vi.fn(async () => new Response(JSON.stringify({ message: 'Forbidden for PRIVATE_EXIT_IP_203.0.113.5' }), {
      status: 403,
      statusText: 'Forbidden',
      headers: { 'content-type': 'application/json' },
    }))
    const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: f.verify })
    const result = await updater.update()
    expect(result.phase).toBe('error')
    expect(result.errorReason).toBe('http-status')
    expect(result.message).toContain('拒绝访问')
    expect(result.message).toContain('HTTP 403')
    expect(result.message).not.toContain('限流')
    expect(JSON.stringify(result)).not.toContain('PRIVATE_EXIT_IP_203.0.113.5')
    expect(await updater.activePath()).toBe(selected)
  })

  it('keeps previous rollback version intact across repeated restore(bundled) calls', async () => {
    const f = await fixture()
    await f.updater.update()
    const firstFile = await f.updater.activePath()
    expect((await f.updater.restore('bundled')).previousVersion).toBe('2026.10.21')
    const secondRestore = await f.updater.restore('bundled')
    expect(secondRestore.phase).toBe('restored')
    expect(secondRestore.activeVersion).toBeUndefined()
    expect(secondRestore.previousVersion).toBe('2026.10.21')
    expect(await readFile(firstFile!)).toEqual(f.network.bytes)
    expect((await f.updater.restore('previous')).activeVersion).toBe('2026.10.21')
    expect(await f.updater.activePath()).toBe(firstFile)
  })

  it('does not erase or prune a temporarily locked active version on transient EBUSY errors', async () => {
    const f = await fixture()
    await f.updater.update()
    const active = await f.updater.activePath()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let locked = true
    vi.mocked(access).mockImplementation(async (file, mode) => {
      if (locked && file === active) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY', syscall: 'access' })
      return actual.access(file, mode)
    })
    const restarted = new ManagedYtdlp(f.root, f.options)
    expect(await restarted.activePath()).toBeUndefined()
    expect(restarted.state().activeVersion).toBe('2026.10.21')
    expect(await readFile(active!)).toEqual(f.network.bytes)
    locked = false
    expect(await restarted.activePath()).toBe(active)
  })

  it.each(['EPERM', 'EACCES'] as const)('preserves active version on win32 when access(R_OK) transiently fails with %s', async errno => {
    const f = await fixture('win32', 'x64')
    await f.updater.update()
    const active = await f.updater.activePath()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let locked = true
    vi.mocked(access).mockImplementation(async (file, mode) => {
      if (locked && file === active) throw Object.assign(new Error(`${errno}: locked`), { code: errno, syscall: 'access' })
      return actual.access(file, mode)
    })
    const restarted = new ManagedYtdlp(f.root, f.options)
    expect(await restarted.activePath()).toBeUndefined()
    expect(restarted.state().activeVersion).toBe('2026.10.21')
    expect(await readFile(active!)).toEqual(f.network.bytes)
    locked = false
    expect(await restarted.activePath()).toBe(active)
  })

  it('retries init after a transient lock on active.json instead of caching an empty manifest', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update()
    const active = await f.updater.activePath()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let rootLocked = true
    vi.mocked(realpath).mockImplementation((async target => {
      if (rootLocked && String(target).endsWith(path.join('managed-tools', 'yt-dlp'))) {
        throw Object.assign(new Error('EBUSY: manifest dir busy'), { code: 'EBUSY', syscall: 'realpath' })
      }
      return actual.realpath(target)
    }) as typeof realpath)

    const restarted = new ManagedYtdlp(f.root, { ...f.options, transport: f.transport, verify: f.verify })
    expect(await restarted.activePath()).toBeUndefined()
    const lockedUpdate = await restarted.update()
    expect(lockedUpdate.phase).toBe('error')
    expect(lockedUpdate.errorReason).toBe('file-locked')

    rootLocked = false
    expect(await restarted.activePath()).toBe(active)
    expect(restarted.state().activeVersion).toBe('2026.10.21')
  })

  it('does not discard a working managed version or report current when the bundled baseline binary is missing', async () => {
    const f = await fixture()
    await f.updater.update()
    const active = await f.updater.activePath()

    const missingBundled = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.10.21',
      hasBaseline: () => false,
      transport: f.transport,
      verify: f.verify,
    })
    expect(await missingBundled.activePath()).toBe(active)
    expect(missingBundled.state().activeVersion).toBe('2026.10.21')

    // On a fresh root with no active managed version and a missing bundled binary, update still downloads instead of reporting current.
    const emptyRoot = await mkdtemp(path.join(os.tmpdir(), 'syncer-missing-baseline-')); roots.push(emptyRoot)
    const healUpdater = new ManagedYtdlp(emptyRoot, {
      ...f.options,
      baselineVersion: '2026.10.21',
      hasBaseline: () => false,
      transport: f.transport,
      verify: f.verify,
    })
    expect((await healUpdater.update()).phase).toBe('ready')
    expect(await healUpdater.activePath()).toBeTruthy()
  })

  it('redacts bare credentials, host:port, single-label proxy:port, UNC paths, IPv6 zone IDs, bracketed/single-segment Unix paths and arbitrary HTTP statusText/Retry-After from errorDetail', async () => {
    const f = await fixture()
    const leakyTransport = vi.fn(async () => {
      throw new Error('Download failed via bob:S3CR3T@proxy.internal:8080 alice:PW@[fe80::1%eth0]:18888 [fe80::1%25en0]:19999 fe80::1%eth1:17777 corp-proxy:18080 localhost:7890 ::ffff:127.0.0.1:9000 2001:db8::42 [\\\\fileserver\\private\\tool.exe] [/etc/hosts] [/secret] /topsecret /srv/private/data.bin')
    })
    const leakyUpdater = new ManagedYtdlp(f.root, { ...f.options, transport: leakyTransport, verify: f.verify })
    const leakyResult = await leakyUpdater.update()
    expect(leakyResult.phase).toBe('error')
    expect(leakyResult.errorDetail).toMatchObject({ code: 'network', cause: { message: 'Download failed' } })
    expect(JSON.stringify(leakyResult.errorDetail)).not.toMatch(/bob|S3CR3T|alice|PW|eth0|en0|eth1|18888|19999|17777|proxy\.internal|corp-proxy|18080|8080|localhost:7890|9000|2001:db8::42|fileserver|\/etc\/hosts|\/secret|\/topsecret|\/srv\/private/)

    const arbitraryPathTransport = vi.fn(async () => { throw new Error('offline;/srv/private/file') })
    const arbitraryResult = await new ManagedYtdlp(f.root, { ...f.options, transport: arbitraryPathTransport, verify: f.verify }).update()
    expect(arbitraryResult.phase).toBe('error')
    expect(JSON.stringify(arbitraryResult.errorDetail)).not.toContain('/srv/private/file')

    const offlineFixtureTransport = vi.fn(async () => { throw new Error('Offline fixture network failure') })
    const offlineFixtureResult = await new ManagedYtdlp(f.root, { ...f.options, transport: offlineFixtureTransport, verify: f.verify }).update()
    expect(offlineFixtureResult.errorDetail).toMatchObject({ code: 'network', cause: { message: 'Offline fixture network failure' } })

    const httpTransport = vi.fn(async () => new Response(JSON.stringify({ message: 'not rate limited' }), {
      status: 403,
      statusText: 'CUSTOM_SECRET_STATUS',
      headers: { 'content-type': 'application/json', 'retry-after': 'CUSTOM_NON_DATE_SECRET' },
    }))
    const httpUpdater = new ManagedYtdlp(f.root, { ...f.options, transport: httpTransport, verify: f.verify })
    const httpResult = await httpUpdater.update()
    expect(httpResult.errorReason).toBe('http-status')
    expect(JSON.stringify(httpResult.errorDetail)).not.toMatch(/CUSTOM_SECRET_STATUS|CUSTOM_NON_DATE_SECRET|not rate limited/)
  })

  it('rejects a zero-byte baselinePath and preserves a previous version newer than baseline during init', async () => {
    const f = await fixture()
    await f.updater.update() // v1: 2026.10.21
    f.network.version = '2026.12.05'; f.network.bytes = Buffer.from('newer-v2')
    await f.updater.update() // active: 2026.12.05, previous: 2026.10.21
    await f.updater.restore('previous') // active: 2026.10.21, previous: 2026.12.05

    const zeroBaseline = path.join(f.root, 'zero-yt-dlp.exe')
    await writeFile(zeroBaseline, '')
    const withZeroBaseline = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => zeroBaseline,
      transport: f.transport,
      verify: f.verify,
    })
    // Zero-byte baseline is invalid, so active 2026.10.21 is NOT superseded.
    expect(await withZeroBaseline.activePath()).toBeTruthy()
    expect(withZeroBaseline.state().activeVersion).toBe('2026.10.21')

    // With a valid baseline (2026.11.23) between active (2026.10.21) and previous (2026.12.05), previous 2026.12.05 MUST be preserved.
    const validBaseline = path.join(f.root, 'valid-yt-dlp.exe')
    await writeFile(validBaseline, 'valid-bundled-binary', { mode: 0o700 })
    const withMidBaseline = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => '2026.11.23',
    })
    expect(await withMidBaseline.activePath()).toBeUndefined()
    expect(withMidBaseline.state().previousVersion).toBe('2026.12.05')
    expect((await withMidBaseline.restore('previous')).activeVersion).toBe('2026.12.05')
  })

  it('re-validates previous candidate right before atomic manifest rename if active becomes corrupt during save', async () => {
    const f = await fixture()
    await f.updater.update() // B: 2026.10.21
    const fileB = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('version-A')
    await f.updater.update() // active: A (2026.10.22), previous: B (2026.10.21)
    const fileA = await f.updater.activePath()

    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let manifestWrites = 0
    vi.mocked(writeFile).mockImplementation(async (target, data, options) => {
      await actual.writeFile(target, data, options)
      if (typeof target === 'string' && path.basename(target).startsWith('manifest-') && target.endsWith('.tmp')) {
        manifestWrites += 1
        if (manifestWrites === 1) {
          // Corrupt A AFTER initial selectRetainedPrevious chose A and wrote manifest.tmp,
          // so refineBeforeRename must detect A's corruption and rewrite manifest.tmp with B.
          await actual.writeFile(fileA!, 'corrupted-A')
        }
      }
    })
    f.network.version = '2026.10.23'; f.network.bytes = Buffer.from('version-C')
    const result = await f.updater.update()
    expect(manifestWrites).toBe(2)
    expect(result.phase).toBe('ready')
    expect(result.activeVersion).toBe('2026.10.23')
    expect(result.previousVersion).toBe('2026.10.21')
    expect((await f.updater.restore('previous')).activeVersion).toBe('2026.10.21')
    expect(await f.updater.activePath()).toBe(fileB)
  })

  it('preserves transient Windows EACCES locks on lstat containment checks during init and entry validation', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update()
    const activeFile = (await f.updater.activePath())!
    const managedDir = path.join(f.root, 'managed-tools')
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

    // Case 1: directory-level EACCES during init() must NOT cache an empty manifest.
    let lockDir = true
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      if (lockDir && String(target) === managedDir) {
        throw Object.assign(new Error('EACCES: directory locked'), { code: 'EACCES', syscall: 'lstat' })
      }
      return actual.lstat(target, options as never)
    })
    const restarted = new ManagedYtdlp(f.root, { ...f.options, transport: f.transport, verify: f.verify })
    expect(await restarted.activePath()).toBeUndefined()
    lockDir = false
    expect(await restarted.activePath()).toBe(activeFile)
    expect(restarted.state().activeVersion).toBe('2026.10.21')

    // Case 2: file-level EACCES during entry validation must treat entry as transient and preserve it.
    let lockFile = true
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      if (lockFile && String(target) === activeFile) {
        throw Object.assign(new Error('EACCES: file locked by AV'), { code: 'EACCES', syscall: 'lstat' })
      }
      return actual.lstat(target, options as never)
    })
    const secondRestart = new ManagedYtdlp(f.root, { ...f.options, transport: f.transport, verify: f.verify })
    expect(await secondRestart.activePath()).toBeUndefined()
    expect(secondRestart.state().activeVersion).toBe('2026.10.21')
    lockFile = false
    expect(await secondRestart.activePath()).toBe(activeFile)
  })

  it('never evicts or prunes a transiently locked older active version when a newer baseline is present', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // 2026.10.21
    const activeFile = (await f.updater.activePath())!
    const activeDir = path.dirname(activeFile)
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

    let locked = true
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (locked && String(target) === activeFile) {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY', syscall: 'access' })
      }
      return actual.access(target, mode)
    })
    const validBaseline = path.join(f.root, 'newer-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'newer-bundled-binary', { mode: 0o700 })
    const upgraded = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => '2026.11.23',
    })
    // activePath() still safely falls back to newer baseline, without deleting or evicting the locked entry.
    expect(await upgraded.activePath()).toBeUndefined()
    expect(upgraded.state().activeVersion).toBe('2026.10.21')
    const rawManifest = JSON.parse(await readFile(path.join(f.root, 'managed-tools', 'yt-dlp', 'active.json'), 'utf8'))
    expect(rawManifest.active?.version).toBe('2026.10.21')
    expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp')))).toContain(path.basename(activeDir))
    locked = false
    expect(await stat(activeFile)).toBeTruthy()
  })

  it('preserves a transiently locked older previous version in activePath when a newer active version becomes corrupted', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // previous: 2026.10.21
    const prevFile = (await f.updater.activePath())!
    const prevDir = path.dirname(prevFile)
    f.network.version = '2026.12.05'; f.network.bytes = Buffer.from('newer-active')
    await f.updater.update() // active: 2026.12.05, previous: 2026.10.21
    const activeFile = (await f.updater.activePath())!

    const validBaseline = path.join(f.root, 'mid-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'mid-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

    let lockPrev = true
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (lockPrev && String(target) === prevFile) {
        throw Object.assign(new Error('EACCES: previous locked'), { code: 'EACCES', syscall: 'access' })
      }
      return actual.access(target, mode)
    })

    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      transport: f.transport,
      verify: async file => (path.resolve(file) === path.resolve(validBaseline) ? '2026.11.23' : f.network.version),
    })
    // init() keeps active (2026.12.05) and transiently locked previous (2026.10.21).
    expect(await updater.activePath()).toBe(activeFile)
    expect(updater.state().previousVersion).toBe('2026.10.21')

    // Now corrupt active while previous is still transiently locked.
    await writeFile(activeFile, 'corrupted-active')
    expect(await updater.activePath()).toBeUndefined()
    expect(updater.state().activeVersion).toBeUndefined()
    expect(updater.state().previousVersion).toBe('2026.10.21')

    // Once previous unlocks, a subsequent update preserves previous (2026.10.21) instead of pruning it.
    lockPrev = false
    f.network.version = '2026.12.09'; f.network.bytes = Buffer.from('next-active')
    const updated = await updater.update()
    expect(updated.phase).toBe('ready')
    expect(updated.activeVersion).toBe('2026.12.09')
    expect(updated.previousVersion).toBe('2026.10.21')
    expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp')))).toContain(path.basename(prevDir))
    expect(await stat(prevFile)).toBeTruthy()
  })

  it('never caches a stale baseline success when the bundled binary later fails execution with identical metadata', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // 2026.10.21
    const managedFile = (await f.updater.activePath())!
    const bundledFile = path.join(f.root, 'flaky-bundled-yt-dlp.exe')
    await writeFile(bundledFile, 'bundled-binary-fixed-size', { mode: 0o700 })

    let baselineRunnable = false
    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => bundledFile,
      verify: async () => {
        if (!baselineRunnable) throw new Error('spawn EACCES')
        return '2026.11.23'
      },
    })
    // Initially bundled cannot run -> working older managed binary is selected.
    expect(await updater.activePath()).toBe(managedFile)

    // Bundled briefly passes -> activePath yields to bundled.
    baselineRunnable = true
    expect(await updater.activePath()).toBeUndefined()

    // Bundled execution is denied again with identical file size & mtime -> activePath immediately resumes using managed binary.
    baselineRunnable = false
    expect(await updater.activePath()).toBe(managedFile)

    // When bundled recovers to 2026.11.23 and GitHub latest is also 2026.11.23, update() reports current without fetching checksums.
    baselineRunnable = true
    const sumsCalls: string[] = []
    const currentTransport = vi.fn(async (url: string) => {
      sumsCalls.push(url)
      if (url.endsWith('/releases/latest')) {
        const base = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/'
        return Response.json({
          tag_name: '2026.11.23',
          draft: false,
          prerelease: false,
          assets: [
            { name: f.asset, browser_download_url: base + f.asset, size: 64 },
            { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
          ],
        })
      }
      throw new Error('must not download checksums when bundled baseline is already current')
    })
    const recoveredUpdater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => bundledFile,
      transport: currentTransport,
      verify: async () => {
        if (!baselineRunnable) throw new Error('spawn EACCES')
        return '2026.11.23'
      },
    })
    // First start with baseline failing so older managed 2026.10.21 stays active, then recover baseline before update().
    baselineRunnable = false
    expect(await recoveredUpdater.activePath()).toBe(managedFile)
    baselineRunnable = true
    const updateRes = await recoveredUpdater.update()
    expect(updateRes.phase).toBe('current')
    expect(sumsCalls).toHaveLength(1)
  })

  it('retains a managed entry that becomes transiently locked during init baseline verification', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // 2026.10.21
    const activeFile = (await f.updater.activePath())!
    const activeDir = path.dirname(activeFile)
    const validBaseline = path.join(f.root, 'mid-lock-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'valid-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

    let locked = false
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (locked && String(target) === activeFile) {
        throw Object.assign(new Error('EBUSY: locked during baseline check'), { code: 'EBUSY', syscall: 'access' })
      }
      return actual.access(target, mode)
    })

    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => {
        // Entry becomes locked WHILE baseline verification is running.
        locked = true
        return '2026.11.23'
      },
    })
    expect(await updater.activePath()).toBeUndefined()
    expect(updater.state().activeVersion).toBe('2026.10.21')
    const rawManifest = JSON.parse(await readFile(path.join(f.root, 'managed-tools', 'yt-dlp', 'active.json'), 'utf8'))
    expect(rawManifest.active?.version).toBe('2026.10.21')
    expect(await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).toContain(path.basename(activeDir))
  })

  it('retains previous when previous < baseline < active and previous locks during init baseline verification', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // previous: 2026.10.21
    const prevFile = (await f.updater.activePath())!
    const prevDir = path.dirname(prevFile)
    f.network.version = '2026.12.05'; f.network.bytes = Buffer.from('newer-active')
    await f.updater.update() // active: 2026.12.05, previous: 2026.10.21
    const activeFile = (await f.updater.activePath())!

    const validBaseline = path.join(f.root, 'mid-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'valid-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let lockPrev = false
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (lockPrev && String(target) === prevFile) {
        throw Object.assign(new Error('EBUSY: previous locked during baseline check'), { code: 'EBUSY', syscall: 'access' })
      }
      return actual.access(target, mode)
    })

    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => {
        lockPrev = true
        return '2026.11.23'
      },
    })
    expect(await updater.activePath()).toBe(activeFile)
    expect(updater.state().previousVersion).toBe('2026.10.21')
    expect(await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).toContain(path.basename(prevDir))
  })

  it('converges refineBeforeRename when both superseded active and previous lock across sequential manifest writes', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // previous: 2026.10.21
    const prevFile = (await f.updater.activePath())!
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('active-v2')
    await f.updater.update() // active: 2026.10.22, previous: 2026.10.21
    const activeFile = (await f.updater.activePath())!

    const validBaseline = path.join(f.root, 'high-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'valid-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let lockActive = false
    let lockPrev = false
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (lockActive && String(target) === activeFile) {
        throw Object.assign(new Error('EBUSY: active locked'), { code: 'EBUSY', syscall: 'access' })
      }
      if (lockPrev && String(target) === prevFile) {
        throw Object.assign(new Error('EBUSY: prev locked'), { code: 'EBUSY', syscall: 'access' })
      }
      return actual.access(target, mode)
    })
    let manifestWrites = 0
    vi.mocked(writeFile).mockImplementation(async (target, data, options) => {
      await actual.writeFile(target, data, options)
      if (typeof target === 'string' && path.basename(target).startsWith('manifest-') && target.endsWith('.tmp')) {
        manifestWrites += 1
        if (manifestWrites === 2) lockPrev = true
      }
    })

    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => {
        lockActive = true
        return '2026.11.23'
      },
    })
    expect(await updater.activePath()).toBeUndefined()
    expect(manifestWrites).toBe(3)
    const rawManifest = JSON.parse(await readFile(path.join(f.root, 'managed-tools', 'yt-dlp', 'active.json'), 'utf8'))
    expect(rawManifest.active?.version).toBe('2026.10.22')
    expect(rawManifest.previous?.version).toBe('2026.10.21')
  })

  it('does not cache an uncommitted init manifest when manifest rename fails with transient EBUSY', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // 2026.10.21
    const activeFile = (await f.updater.activePath())!
    const validBaseline = path.join(f.root, 'busy-rename-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'valid-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

    let failRenameOnce = true
    vi.mocked(rename).mockImplementation(async (oldPath, newPath) => {
      if (failRenameOnce && String(newPath).endsWith('active.json')) {
        failRenameOnce = false
        throw Object.assign(new Error('EBUSY: manifest busy'), { code: 'EBUSY', syscall: 'rename' })
      }
      return actual.rename(oldPath, newPath)
    })

    let baselineRunnable = true
    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => {
        if (!baselineRunnable) throw new Error('spawn EACCES')
        return '2026.11.23'
      },
    })
    // First activePath() hits transient EBUSY during init() save; must NOT cache uncommitted empty manifest.
    expect(await updater.activePath()).toBeUndefined()

    // Once manifest unlocks and baseline subsequently fails verification, the same instance retries init() and recovers managed binary.
    baselineRunnable = false
    expect(await updater.activePath()).toBe(activeFile)
    expect(updater.state().activeVersion).toBe('2026.10.21')
  })

  it('switches cleanly to newer bundled baseline instead of activating a superseded previous entry on restore(previous)', async () => {
    const f = await fixture('win32', 'x64')
    await f.updater.update() // previous: 2026.10.21
    const prevFile = (await f.updater.activePath())!
    f.network.version = '2026.12.05'; f.network.bytes = Buffer.from('newer-active')
    await f.updater.update() // active: 2026.12.05, previous: 2026.10.21

    const validBaseline = path.join(f.root, 'newer-bundled-yt-dlp.exe')
    await writeFile(validBaseline, 'newer-bundled-binary', { mode: 0o700 })
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let lockPrev = true
    vi.mocked(access).mockImplementation(async (target, mode) => {
      if (lockPrev && String(target) === prevFile) {
        throw Object.assign(new Error('EACCES: locked'), { code: 'EACCES', syscall: 'access' })
      }
      return actual.access(target, mode)
    })

    const updater = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.11.23',
      baselinePath: async () => validBaseline,
      verify: async () => '2026.11.23',
    })
    expect(await updater.activePath()).toBeTruthy()
    expect(updater.state().previousVersion).toBe('2026.10.21')

    // Unlock older previous (2026.10.21) and invoke restore('previous') while valid baseline (2026.11.23) is newer.
    lockPrev = false
    const restored = await updater.restore('previous')
    expect(restored.phase).toBe('restored')
    expect(restored.activeVersion).toBeUndefined()
    expect(restored.previousVersion).toBe('2026.12.05')
    expect(restored.message).toContain('内置工具已是更新版本')
    expect(await updater.activePath()).toBeUndefined()
  })

  it('preserves an intact previous version during restore(bundled) if active becomes corrupted before or during save', async () => {
    const f = await fixture()
    await f.updater.update() // B: 2026.10.21
    const fileB = await f.updater.activePath()
    f.network.version = '2026.10.22'; f.network.bytes = Buffer.from('version-A')
    await f.updater.update() // active: A (2026.10.22), previous: B (2026.10.21)
    const fileA = (await f.updater.activePath())!

    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let manifestWrites = 0
    vi.mocked(writeFile).mockImplementation(async (target, data, options) => {
      await actual.writeFile(target, data, options)
      if (typeof target === 'string' && path.basename(target).startsWith('manifest-') && target.endsWith('.tmp')) {
        manifestWrites += 1
        if (manifestWrites === 1) await actual.writeFile(fileA, 'corrupted-A-during-restore')
      }
    })
    const restored = await f.updater.restore('bundled')
    expect(manifestWrites).toBe(2)
    expect(restored.phase).toBe('restored')
    expect(restored.activeVersion).toBeUndefined()
    expect(restored.previousVersion).toBe('2026.10.21')
    const backToB = await f.updater.restore('previous')
    expect(backToB.phase).toBe('restored')
    expect(backToB.activeVersion).toBe('2026.10.21')
    expect(await f.updater.activePath()).toBe(fileB)
  })

  it('preserves timeout during HTTP error body stall and respects cancellation during baseline self-check', async () => {
    const f = await fixture()
    // Case 1: Idle timeout fires while reading a stalled HTTP 500 error body (headers arrive at 59s, body stalls past 60s), followed by cancel().
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let headersReady!: () => void
      const headersGate = new Promise<void>(resolve => { headersReady = resolve })
      let requestStarted!: () => void
      const started = new Promise<void>(resolve => { requestStarted = resolve })
      let bodyStarted!: () => void
      const readingErrorBody = new Promise<void>(resolve => { bodyStarted = resolve })
      const stalledErrorTransport = vi.fn(async () => {
        requestStarted()
        await headersGate
        const stalledBody = new ReadableStream<Uint8Array>({
          pull() {
            bodyStarted()
            return new Promise<void>(() => {})
          },
        })
        return new Response(stalledBody, { status: 500, statusText: 'Internal Server Error' })
      })
      const updater = new ManagedYtdlp(f.root, { ...f.options, transport: stalledErrorTransport, verify: f.verify })
      const pending = updater.update()
      await started
      await vi.advanceTimersByTimeAsync(59_000)
      headersReady()
      await readingErrorBody
      await vi.advanceTimersByTimeAsync(1_005)
      const cancelled = await updater.cancel()
      const result = await pending
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('timeout')
      expect(cancelled.errorReason).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }

    // Case 2: Cancel while baselinePath version verification is running must return cancelled, not current.
    const validBaseline = path.join(f.root, 'slow-baseline-yt-dlp.exe')
    await writeFile(validBaseline, 'slow-baseline', { mode: 0o700 })
    let verifyStarted!: () => void
    const baselineVerifyStarted = new Promise<void>(resolve => { verifyStarted = resolve })
    let finishBaselineVerify!: () => void
    const baselineVerifyGate = new Promise<void>(resolve => { finishBaselineVerify = resolve })
    const cancelDuringBaseline = new ManagedYtdlp(f.root, {
      ...f.options,
      baselineVersion: '2026.10.21',
      baselinePath: async () => validBaseline,
      transport: f.transport,
      verify: async () => {
        verifyStarted()
        await baselineVerifyGate
        return '2026.10.21'
      },
    })
    const pendingCurrent = cancelDuringBaseline.update()
    await baselineVerifyStarted
    const cancelPromise = cancelDuringBaseline.cancel()
    finishBaselineVerify()
    const [updateResult, cancelResult] = await Promise.all([pendingCurrent, cancelPromise])
    expect(updateResult.phase).toBe('cancelled')
    expect(cancelResult.phase).toBe('cancelled')
  })

  it('handles SOCKS5 target refusal, invalid hostnames, custom invalid proxy with fallbackDirect, and PAC DIRECT-first routes accurately', async () => {
    const f = await fixture()
    const socksRefused = vi.fn(async () => {
      throw new StreamFailureError({
        stage: 'proxy',
        code: 'proxy-failed',
        message: '代理不可达或拒绝连接',
        detail: { code: 'UND_ERR_SOCKS5_REPLY_5' },
      })
    })
    const socksResult = await new ManagedYtdlp(f.root, { ...f.options, transport: socksRefused, verify: f.verify }).update()
    expect(socksResult.errorReason).toBe('network-interrupted')
    expect(socksResult.message).toContain('被拒绝')

    const badHostPolicy = new NetworkPolicy(async () => 'DIRECT', () => 'direct', Date.now, 15_000, undefined, () => ({
      ...DEFAULT_MEDIA_NETWORK,
      routing: 'custom',
      proxyUrl: 'socks5://bad%ZZhost:1080',
      fallbackDirect: true,
    }))
    expect(await describeToolUpdateEgress(badHostPolicy.mediaContext('youtube'))).toMatchObject({
      mode: 'custom',
      protocol: 'unsupported',
      problem: 'proxy-type-unsupported',
    })
    const badHostResult = await new ManagedYtdlp(f.root, { ...f.options, network: () => badHostPolicy.mediaContext('youtube'), verify: f.verify }).update()
    expect(badHostResult.errorReason).toBe('proxy-unsupported')

    const pacDirectFirst = new NetworkPolicy(async () => 'DIRECT; PROXY 127.0.0.1:7890', () => 'direct')
    expect(await describeToolUpdateEgress(pacDirectFirst.mediaContext('youtube'))).toMatchObject({
      mode: 'platform',
      protocol: 'direct',
      label: '直接连接（PAC 规则优先直连）',
    })
  })

  it('preserves an already-triggered idle timeout even if user clicks cancel during stream cleanup', async () => {
    const f = await fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const nextVersion = '2026.12.11'
      const payload = Buffer.alloc(1024, 5)
      let markStalled!: () => void
      const stalledReady = new Promise<void>(resolve => { markStalled = resolve })
      let markCancelCleanup!: () => void
      const cleanupStarted = new Promise<void>(resolve => { markCancelCleanup = resolve })
      let releaseCleanup!: () => void
      const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve })
      const transport = vi.fn(async (url: string) => {
        const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${nextVersion}/`
        if (url.endsWith('/releases/latest')) {
          return Response.json({
            tag_name: nextVersion,
            draft: false,
            prerelease: false,
            assets: [
              { name: f.asset, browser_download_url: base + f.asset, size: payload.length },
              { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
            ],
          })
        }
        if (url === base + 'SHA2-256SUMS') return new Response(`${createHash('sha256').update(payload).digest('hex')}  ${f.asset}\n`)
        let sent = false
        const stalled = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) { sent = true; controller.enqueue(payload.subarray(0, 128)); return }
            markStalled()
          },
          cancel() {
            markCancelCleanup()
            return cleanupGate
          },
        })
        return new Response(stalled, { status: 200, headers: { 'content-length': String(payload.length) } })
      })
      const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: async () => nextVersion })
      const running = updater.update()
      await stalledReady
      await vi.advanceTimersByTimeAsync(60_005)
      await cleanupStarted
      const cancelPromise = updater.cancel()
      releaseCleanup()
      const [result, cancelledState] = await Promise.all([running, cancelPromise])
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('timeout')
      expect(cancelledState.phase).toBe('error')
      expect(cancelledState.errorReason).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents a stale activePath validation from clobbering a newly committed update', async () => {
    const f = await fixture('darwin', 'arm64')
    await f.updater.update()
    const firstFile = await f.updater.activePath()
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let releaseSlowAccess!: () => void
    let slowAccessStarted!: () => void
    const started = new Promise<void>(resolve => { slowAccessStarted = resolve })
    const gate = new Promise<void>(resolve => { releaseSlowAccess = resolve })
    let blockedOnce = false
    vi.mocked(access).mockImplementation(async (file, mode) => {
      if (!blockedOnce && file === firstFile && mode === constants.X_OK) {
        blockedOnce = true
        slowAccessStarted()
        await gate
        throw new Error('old executable unavailable')
      }
      return actual.access(file, mode)
    })

    const staleRead = f.updater.activePath()
    await started
    f.network.version = '2026.12.09'
    f.network.bytes = Buffer.from('fresh-v2-executable')
    expect((await f.updater.update()).phase).toBe('ready')
    releaseSlowAccess()
    await staleRead
    expect(f.updater.state().activeVersion).toBe('2026.12.09')
    expect(await f.updater.activePath()).toBeTruthy()
  })

  it('completes cancellation promptly even when an underlying reader.cancel hangs', async () => {
    const f = await fixture()
    const nextVersion = '2026.12.10'
    const payload = Buffer.alloc(1024 * 16, 3)
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const transport = vi.fn(async (url: string) => {
      const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${nextVersion}/`
      if (url.endsWith('/releases/latest')) {
        return Response.json({
          tag_name: nextVersion,
          draft: false,
          prerelease: false,
          assets: [
            { name: f.asset, browser_download_url: base + f.asset, size: payload.length },
            { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
          ],
        })
      }
      if (url === base + 'SHA2-256SUMS') return new Response(`${createHash('sha256').update(payload).digest('hex')}  ${f.asset}\n`)
      const hangingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 1024))
          markStarted()
        },
        cancel() { return new Promise<void>(() => {}) },
      })
      return new Response(hangingStream, { status: 200, headers: { 'content-length': String(payload.length) } })
    })
    const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: async () => nextVersion })
    const running = updater.update()
    await started
    const cancelled = await updater.cancel()
    const finished = await running
    expect(cancelled.phase).toBe('cancelled')
    expect(finished.phase).toBe('cancelled')
  })

  it.each([
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 180) }, 'HTTP 403', '分钟'],
    [429, { 'retry-after': '120' }, 'HTTP 429', '2 分钟'],
  ] as const)('differentiates GitHub HTTP %s rate limiting with retry guidance while preserving the previous version', async (status, headers, statusLabel, waitHint) => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const transport = vi.fn(async () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
      status,
      statusText: status === 429 ? 'Too Many Requests' : 'Forbidden',
      headers: { 'content-type': 'application/json', ...headers },
    }))
    const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: f.verify })
    const result = await updater.update()
    expect(result.phase).toBe('error')
    expect(result.errorReason).toBe('rate-limited')
    expect(result.message).toContain('GitHub 接口触发限流')
    expect(result.message).toContain(statusLabel)
    expect(result.message).toContain(waitHint)
    expect(result.message).toContain('已保留原版本')
    expect(result.errorHint).toContain('切换代理节点')
    expect(result.errorDetail).toMatchObject({ code: 'network', reason: 'rate-limited', status })
    expect(await updater.activePath()).toBe(selected)
  })

  it('differentiates proxy authentication/rejection and unsupported SOCKS4 errors cleanly', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    const authTransport = vi.fn(async () => new Response('Proxy Auth Required', { status: 407, statusText: 'Proxy Authentication Required' }))
    const authUpdater = new ManagedYtdlp(f.root, { ...f.options, transport: authTransport, verify: f.verify })
    const authResult = await authUpdater.update()
    expect(authResult.phase).toBe('error')
    expect(authResult.errorReason).toBe('proxy-rejected')
    expect(authResult.message).toContain('HTTP 407')
    expect(authResult.message).toContain('已保留原版本')
    expect(await authUpdater.activePath()).toBe(selected)

    const socks4Transport = vi.fn(async () => {
      throw new StreamFailureError({ stage: 'proxy', code: 'socks4-unsupported', message: 'SOCKS4 unsupported' })
    })
    const socks4Updater = new ManagedYtdlp(f.root, { ...f.options, transport: socks4Transport, verify: f.verify })
    const socks4Result = await socks4Updater.update()
    expect(socks4Result.phase).toBe('error')
    expect(socks4Result.errorReason).toBe('proxy-unsupported')
    expect(socks4Result.message).toContain('SOCKS4')
    expect(socks4Result.message).toContain('已保留原版本')
    expect(await socks4Updater.activePath()).toBe(selected)
  })

  it('produces a distinct idle-timeout failure when a streaming download stalls mid-body and preserves the previous version', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const nextVersion = '2026.12.02'
      const payload = Buffer.alloc(1024, 9)
      let markStalled!: () => void
      const stalledReady = new Promise<void>(resolve => { markStalled = resolve })
      const transport = vi.fn(async (url: string) => {
        const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${nextVersion}/`
        if (url.endsWith('/releases/latest')) {
          return Response.json({
            tag_name: nextVersion,
            draft: false,
            prerelease: false,
            assets: [
              { name: f.asset, browser_download_url: base + f.asset, size: payload.length },
              { name: 'SHA2-256SUMS', browser_download_url: base + 'SHA2-256SUMS', size: 128 },
            ],
          })
        }
        if (url === base + 'SHA2-256SUMS') {
          return new Response(`${createHash('sha256').update(payload).digest('hex')}  ${f.asset}\n`)
        }
        // Stream delivers one initial chunk and then stalls forever without honoring init.signal.
        let sent = false
        const stalled = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(payload.subarray(0, 128))
              return
            }
            markStalled()
          },
        })
        return new Response(stalled, { status: 200, headers: { 'content-length': String(payload.length) } })
      })
      const updater = new ManagedYtdlp(f.root, { ...f.options, transport, verify: async () => nextVersion })
      const pending = updater.update()
      await stalledReady
      await vi.advanceTimersByTimeAsync(60_005)
      const result = await pending
      expect(result.phase).toBe('error')
      expect(result.errorReason).toBe('timeout')
      expect(result.message).toContain('下载超时')
      expect(result.message).toContain('已保留原版本')
      expect(result.errorDetail).toMatchObject({ code: 'network', reason: 'timeout' })
      expect(await updater.activePath()).toBe(selected)
      expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).filter(name => name.endsWith('.tmp'))).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports file lock / antivirus occupancy distinctly without leaking local paths and retains the previous version', async () => {
    const f = await fixture()
    await f.updater.update()
    const selected = await f.updater.activePath()

    f.network.version = '2026.12.03'
    f.network.bytes = Buffer.from('locked-next-executable')
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(
      new Error(`EBUSY: resource busy or locked, rename '${path.join(f.root, 'managed-tools', 'yt-dlp', 'download.tmp')}' -> '${path.join(f.root, 'managed-tools', 'yt-dlp', 'yt-dlp.exe')}'`),
      { code: 'EBUSY', syscall: 'rename', path: path.join(f.root, 'managed-tools', 'yt-dlp', 'download.tmp'), dest: path.join(f.root, 'managed-tools', 'yt-dlp', 'yt-dlp.exe') },
    ))
    const lockedWrite = await f.updater.update()
    expect(lockedWrite.phase).toBe('error')
    expect(lockedWrite.errorReason).toBe('file-locked')
    expect(lockedWrite.message).toMatch(/占用|杀毒软件/)
    expect(lockedWrite.message).toContain('已保留原版本')
    expect(lockedWrite.errorHint).toContain('杀毒软件')
    expect(JSON.stringify(lockedWrite)).not.toContain(path.basename(f.root))
    expect(await f.updater.activePath()).toBe(selected)
    expect((await readdir(path.join(f.root, 'managed-tools', 'yt-dlp'))).filter(name => name.endsWith('.tmp'))).toEqual([])

    // Antivirus blocking verification execution of the freshly downloaded binary.
    f.verify.mockRejectedValueOnce(Object.assign(
      new Error(`EACCES: permission denied, spawn '${path.join(f.root, 'managed-tools', 'yt-dlp', 'yt-dlp.exe')}'`),
      { code: 'EACCES', syscall: 'spawn', path: path.join(f.root, 'managed-tools', 'yt-dlp', 'yt-dlp.exe') },
    ))
    const blockedVerify = await f.updater.update()
    expect(blockedVerify.phase).toBe('error')
    expect(blockedVerify.errorReason).toBe('file-locked')
    expect(blockedVerify.message).toContain('安全软件拦截')
    expect(blockedVerify.message).toContain('已保留原版本')
    expect(JSON.stringify(blockedVerify)).not.toContain(path.basename(f.root))
    expect(await f.updater.activePath()).toBe(selected)
  })

  it('strips direct-fallback route attributes and ignores media twitchDirectSegments/verifyTls relaxations in createStrictToolNetwork', async () => {
    const onFallback = vi.fn()
    const baseProxy = { kind: 'http' as const, proxyUrl: 'http://127.0.0.1:7890/' }
    const dirtyRoute = {
      kind: 'direct' as const,
      allowFallbackOnFailure: true,
      dnsProxyRoute: baseProxy,
      connectTimeoutMs: 4_000,
      onFallback,
      alternatives: [baseProxy],
    }
    const { createStrictToolNetwork } = await import('./toolUpdater')
    const strict = createStrictToolNetwork({
      media: { ...DEFAULT_MEDIA_NETWORK, twitchDirectSegments: true, youtubePreferLowBitrate: true, verifyTls: false, verifyProxyTls: false, allowPrivate: true },
      route: async () => dirtyRoute,
    })
    expect(strict.media).toBeUndefined()
    const resolved = await strict.route('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest')
    expect(resolved).toEqual({ kind: 'direct', alternatives: [{ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }] })
    expect('allowFallbackOnFailure' in resolved).toBe(false)
    expect('dnsProxyRoute' in resolved).toBe(false)
    expect('onFallback' in resolved).toBe(false)
  })
})
