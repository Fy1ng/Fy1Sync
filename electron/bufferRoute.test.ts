import { lstat, mkdtemp, mkdir, open, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BufferRoute } from './bufferRoute'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'syncer-route-'))
  roots.push(root)
  const sessionRoot = path.join(root, 'session-1'), directory = path.join(sessionRoot, 'official')
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, 'index.m3u8'), '#EXTM3U\n')
  await writeFile(path.join(directory, 'segment_0_000000000.ts'), '0123456789')
  const route = new BufferRoute('session-1', sessionRoot)
  const url = route.activate('official', 'generation-1', directory)
  return { root, sessionRoot, directory, route, url, segment: url.replace('index.m3u8', 'segment_0_000000000.ts') }
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('syncer-route-')) throw new Error('Invalid fixture cleanup path')
  return rm(root, { recursive: true, force: true })
})) })

describe('active buffer capability route', () => {
  it('serves a registered independent stream without granting access to sibling streams', async () => {
    const f = await fixture()
    const id = `stream-${'a'.repeat(32)}` as const
    const directory = path.join(f.sessionRoot, id)
    await mkdir(directory)
    await writeFile(path.join(directory, 'index.m3u8'), '#EXTM3U\n')
    const url = f.route.activate(id, 'extra-generation', directory)
    expect((await f.route.handle(new Request(url))).status).toBe(200)
    const sibling = url.replace(id, `stream-${'b'.repeat(32)}`)
    expect((await f.route.handle(new Request(sibling))).status).toBe(404)
    f.route.deactivate(id)
    expect((await f.route.handle(new Request(url))).status).toBe(404)
    expect((await f.route.handle(new Request(f.url))).status).toBe(200)
  })
  it('serves only published HLS files with no caching', async () => {
    const f = await fixture(), response = await f.route.handle(new Request(f.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('mpegurl')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('#EXTM3U\n')
    f.route.setPlaylist('official', 'generation-1', '#EXTM3U\n#EXTINF:2,\nsegment_0_000000000.ts\n')
    const cached = await f.route.handle(new Request(f.url))
    expect(cached.status).toBe(200)
    expect(await cached.text()).toBe('#EXTM3U\n#EXTINF:2,\nsegment_0_000000000.ts\n')
    f.route.setSegment('official', 'generation-1', 'segment_0_000000000.ts', new TextEncoder().encode('CACHED_BYTES'))
    const hot = await f.route.handle(new Request(f.segment, { headers: { range: 'bytes=0-5' } }))
    expect(hot.status).toBe(206)
    expect(await hot.text()).toBe('CACHED')
    f.route.evictSegment('official', 'generation-1', 'segment_0_000000000.ts')
    const disk = await f.route.handle(new Request(f.segment))
    expect(await disk.text()).toBe('0123456789')
  })
  it.each(['bytes=2-5', 'bytes=2-', 'bytes=-3', 'bytes=0-999'])('serves single byte ranges: %s', async range => {
    const f = await fixture(), response = await f.route.handle(new Request(f.segment, { headers: { range } }))
    expect(response.status).toBe(206)
    const expected = { 'bytes=2-5': '2345', 'bytes=2-': '23456789', 'bytes=-3': '789', 'bytes=0-999': '0123456789' }[range]
    expect(await response.text()).toBe(expected)
    expect(Number(response.headers.get('content-length'))).toBe(expected!.length)
  })
  it.each(['bytes=10-', 'bytes=5-2', 'bytes=-0', 'bytes=1-2,4-5', 'garbage', 'bytes=-', 'bytes=999999999999999999999-'])('rejects invalid ranges: %s', async range => {
    const f = await fixture(), response = await f.route.handle(new Request(f.segment, { headers: { range } }))
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */10')
  })
  it('serves HEAD without opening a response stream', async () => {
    const f = await fixture(), response = await f.route.handle(new Request(f.segment, { method: 'HEAD', headers: { range: 'bytes=0-2' } }))
    expect(response.status).toBe(206)
    expect(response.headers.get('content-length')).toBe('3')
    expect(await response.text()).toBe('')
  })
  it('rejects other sessions, roles and generations and invalidates old URLs', async () => {
    const f = await fixture()
    for (const raw of [f.url.replace('session-1', 'session-2'), f.url.replace('/official/', '/commentary/'), f.url.replace('generation-1', 'generation-2')]) expect((await f.route.handle(new Request(raw))).status).toBe(404)
    f.route.activate('official', 'generation-2', f.directory)
    expect((await f.route.handle(new Request(f.url))).status).toBe(404)
    f.route.deactivate('official')
    expect((await f.route.handle(new Request(f.url.replace('generation-1', 'generation-2')))).status).toBe(404)
  })
  it('rejects traversal, encoded separators, absolute paths and private raw manifests', async () => {
    const f = await fixture(), base = f.url.slice(0, -'index.m3u8'.length)
    await writeFile(path.join(f.directory, 'raw_0.m3u8'), 'private')
    for (const filename of ['../index.m3u8', '%2e%2e%2findex.m3u8', '..%5cindex.m3u8', '%252e%252e%252findex.m3u8', '/etc/passwd', 'C:%5cprivate', 'raw_0.m3u8', 'index.m3u8/other', 'segment_0_000000000.ts%00']) {
      expect((await f.route.handle(new Request(base + filename))).status, filename).not.toBe(200)
    }
  })
  it('rejects other origins, query strings and writes', async () => {
    const f = await fixture()
    for (const raw of [f.url.replace('app://app/', 'https://app/'), f.url.replace('app://app/', 'app://evil/'), `${f.url}?path=secret`]) expect((await f.route.handle(new Request(raw))).status).toBe(403)
    expect((await f.route.handle(new Request(f.url, { method: 'POST' }))).status).toBe(405)
  })
  it('refuses a role directory outside the session at registration', async () => {
    const f = await fixture()
    expect(() => f.route.activate('official', 'other', f.root)).toThrow('invalid buffer directory')
  })
  it('serves a regular session directory under an aliased parent', async () => {
    const f = await fixture()
    const parent = path.join(f.root, 'physical-parent')
    const alias = path.join(f.root, 'aliased-parent')
    const sessionName = path.basename(f.sessionRoot)
    await mkdir(parent)
    await rename(f.sessionRoot, path.join(parent, sessionName))
    await symlink(parent, alias, process.platform === 'win32' ? 'junction' : 'dir')

    const sessionRoot = path.join(alias, sessionName)
    const route = new BufferRoute('session-1', sessionRoot)
    const url = route.activate('official', 'generation-1', path.join(sessionRoot, 'official'))
    const response = await route.handle(new Request(url))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('#EXTM3U\n')
  })
  it('rejects a symlink or junction at the session root', async () => {
    const f = await fixture()
    const alias = path.join(f.root, 'linked-session')
    await symlink(f.sessionRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const route = new BufferRoute('session-1', alias)
    const url = route.activate('official', 'generation-1', path.join(alias, 'official'))
    expect((await route.handle(new Request(url))).status).toBe(403)
  })
  it('rejects symlinked files and role directories', async () => {
    const f = await fixture(), outside = path.join(f.root, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'index.m3u8'), 'secret')
    const commentary = path.join(f.sessionRoot, 'commentary')
    await symlink(outside, commentary, process.platform === 'win32' ? 'junction' : 'dir')
    const url = f.route.activate('commentary', 'generation-c', commentary)
    expect((await f.route.handle(new Request(url))).status).toBe(403)
    expect(await readFile(path.join(outside, 'index.m3u8'), 'utf8')).toBe('secret')
  })
  it('serves per-generation nested subdirectories and rejects symlinked generation directories', async () => {
    const f = await fixture()
    const nestedDir = path.join(f.sessionRoot, 'official', 'gen-dir-1')
    await mkdir(nestedDir, { recursive: true })
    await writeFile(path.join(nestedDir, 'index.m3u8'), '#EXTM3U\n#NESTED\n')
    const nestedUrl = f.route.activate('official', 'gen-token-2', nestedDir)
    const res = await f.route.handle(new Request(nestedUrl))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('#EXTM3U\n#NESTED\n')

    const outside = path.join(f.root, 'outside-gen')
    await mkdir(outside)
    await writeFile(path.join(outside, 'index.m3u8'), 'secret-nested')
    const symlinkGen = path.join(f.sessionRoot, 'official', 'linked-gen')
    await symlink(outside, symlinkGen, process.platform === 'win32' ? 'junction' : 'dir')
    const blockedUrl = f.route.activate('official', 'gen-token-3', symlinkGen)
    expect((await f.route.handle(new Request(blockedUrl))).status).toBe(403)

    // Replacing a previously verified generation directory with a junction/symlink must be rejected immediately.
    await rm(nestedDir, { recursive: true, force: true })
    await symlink(outside, nestedDir, process.platform === 'win32' ? 'junction' : 'dir')
    const rechecked = f.route.activate('official', 'gen-token-2', nestedDir)
    expect((await f.route.handle(new Request(rechecked))).status).toBe(403)
  })

  it('allows normal atomic rename() of index.m3u8 while rejecting unmatched inode swaps and segment drift', async () => {
    const f = await fixture()
    // 1a. Real atomic rename() of index.m3u8 between pre-open lstat and open() (works on Windows NTFS & POSIX) -> 200!
    const tmpPlaylist = path.join(f.directory, 'index.m3u8.tmp')
    await writeFile(tmpPlaylist, '#EXTM3U\n#REPLACED\n')
    let renamedBeforeOpen = false
    const preOpenRenameFs = {
      lstat,
      realpath,
      open: (async (...args: Parameters<typeof open>) => {
        if (!renamedBeforeOpen && String(args[0]).endsWith('index.m3u8')) {
          renamedBeforeOpen = true
          await rename(tmpPlaylist, path.join(f.directory, 'index.m3u8'))
        }
        return open(...args)
      }) as typeof open,
    }
    const atomicRoute = new BufferRoute('session-1', f.sessionRoot, preOpenRenameFs)
    const atomicUrl = atomicRoute.activate('official', 'generation-atomic-pre', f.directory)
    const atomicRes = await atomicRoute.handle(new Request(atomicUrl))
    expect(atomicRes.status).toBe(200)
    expect(await atomicRes.text()).toBe('#EXTM3U\n#REPLACED\n')

    // 1b. Atomic rename() of index.m3u8 between open() and post-open lstat (handle matches preInfo, postInfo has new inode) -> 200!
    let postRenameLstatCount = 0
    const postOpenRenameFs = {
      lstat: (async (...args: Parameters<typeof lstat>) => {
        const result = await lstat(...args)
        const target = String(args[0])
        if (target.endsWith('index.m3u8') && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
          postRenameLstatCount += 1
          if (postRenameLstatCount >= 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
              ino: BigInt(result.ino) + 555n,
            })
          }
        }
        return result
      }) as typeof lstat,
      open,
      realpath,
    }
    const postAtomicRoute = new BufferRoute('session-1', f.sessionRoot, postOpenRenameFs)
    const postAtomicUrl = postAtomicRoute.activate('official', 'generation-atomic-post', f.directory)
    const postAtomicRes = await postAtomicRoute.handle(new Request(postAtomicUrl))
    expect(postAtomicRes.status).toBe(200)
    expect(await postAtomicRes.text()).toBe('#EXTM3U\n#REPLACED\n')

    // 1c. Back-to-back double atomic rename (A -> B -> C) spanning a single index.m3u8 request:
    // attempt 0 sees preInfo=A, handle=B, postInfo=C -> closes B and retries once -> attempt 1 matches C -> 200!
    let doubleRenameLstatCalls = 0
    let doubleRenameOpenCalls = 0
    let doubleRenameCloses = 0
    const doubleRenameFs = {
      lstat: (async (...args: Parameters<typeof lstat>) => {
        const result = await lstat(...args)
        const target = String(args[0])
        if (target.endsWith('index.m3u8') && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
          doubleRenameLstatCalls += 1
          // Attempt 0: preInfo = A (+100), postInfo = C (+300); Attempt 1: preInfo = C (+300), postInfo = C (+300).
          const offset = doubleRenameLstatCalls === 1 ? 100n : 300n
          return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
            ino: BigInt(result.ino) + offset,
          })
        }
        return result
      }) as typeof lstat,
      open: (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args)
        const origStat = handle.stat.bind(handle)
        const origClose = handle.close.bind(handle)
        doubleRenameOpenCalls += 1
        const openAttempt = doubleRenameOpenCalls
        vi.spyOn(handle, 'stat').mockImplementation((async (opts?: { bigint?: boolean }) => {
          const stat = await origStat(opts as never)
          if (opts?.bigint) {
            // Attempt 0 opened B (+200); Attempt 1 opened C (+300).
            const offset = openAttempt === 1 ? 200n : 300n
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              ino: BigInt(stat.ino) + offset,
            })
          }
          return stat
        }) as typeof handle.stat)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          doubleRenameCloses += 1
          return origClose()
        })
        return handle
      }) as typeof open,
      realpath,
    }
    const doubleRenameRoute = new BufferRoute('session-1', f.sessionRoot, doubleRenameFs)
    const doubleRenameUrl = doubleRenameRoute.activate('official', 'generation-double-rename', f.directory)
    const doubleRenameRes = await doubleRenameRoute.handle(new Request(doubleRenameUrl))
    expect(doubleRenameRes.status).toBe(200)
    expect(await doubleRenameRes.text()).toBe('#EXTM3U\n#REPLACED\n')
    expect(doubleRenameOpenCalls).toBe(2)
    expect(doubleRenameCloses).toBeGreaterThanOrEqual(1)

    // 2. Opened index.m3u8 whose handle inode matches NEITHER preInfo NOR postInfo -> 403 + closed handle.
    let indexCloseCalls = 0
    const badIndexFs = {
      lstat,
      realpath,
      open: (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args)
        const origClose = handle.close.bind(handle)
        const origStat = handle.stat.bind(handle)
        vi.spyOn(handle, 'stat').mockImplementation((async (opts?: { bigint?: boolean }) => {
          const stat = await origStat(opts as never)
          if (opts?.bigint) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              ino: BigInt(stat.ino) + 999n,
            })
          }
          return stat
        }) as typeof handle.stat)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          indexCloseCalls += 1
          return origClose()
        })
        return handle
      }) as typeof open,
    }
    const badIndexRoute = new BufferRoute('session-1', f.sessionRoot, badIndexFs)
    const badIndexUrl = badIndexRoute.activate('official', 'generation-bad-index', f.directory)
    expect((await badIndexRoute.handle(new Request(badIndexUrl))).status).toBe(403)
    expect(indexCloseCalls).toBeGreaterThanOrEqual(1)

    // 3. Immutable media segment whose post-open inode drifts from opened handle -> 403 + closed handle.
    let segCloseCalls = 0
    let segLstatCount = 0
    const badSegFs = {
      lstat: (async (...args: Parameters<typeof lstat>) => {
        const result = await lstat(...args)
        const target = String(args[0])
        if (target.endsWith('segment_0_000000000.ts') && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
          segLstatCount += 1
          // preInfo (#1) matches handle, postInfo (#2) drifts!
          if (segLstatCount >= 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
              ino: BigInt(result.ino) + 777n,
            })
          }
        }
        return result
      }) as typeof lstat,
      open: (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args)
        const origClose = handle.close.bind(handle)
        const origStat = handle.stat.bind(handle)
        vi.spyOn(handle, 'stat').mockImplementation((async (opts?: { bigint?: boolean }) => {
          const stat = await origStat(opts as never)
          if (opts?.bigint && BigInt(stat.ino) === 0n) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 1n })
          }
          return stat
        }) as typeof handle.stat)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          segCloseCalls += 1
          return origClose()
        })
        return handle
      }) as typeof open,
      realpath,
    }
    const segRoute = new BufferRoute('session-1', f.sessionRoot, badSegFs)
    const segUrl = segRoute.activate('official', 'generation-seg', f.directory).replace('index.m3u8', 'segment_0_000000000.ts')
    expect((await segRoute.handle(new Request(segUrl))).status).toBe(403)
    expect(segCloseCalls).toBeGreaterThanOrEqual(1)
  })

  it('serves in-memory playlist snapshots and closes disk playlist handles before returning responses', async () => {
    const f = await fixture()
    const { rename } = await import('node:fs/promises')
    // Disk fallback path: response does not hold the file handle open while unread.
    const diskResponse = await f.route.handle(new Request(f.url))
    expect(diskResponse.status).toBe(200)
    const replacement = path.join(f.directory, 'index.m3u8.tmp')
    await writeFile(replacement, '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n')
    await rename(replacement, path.join(f.directory, 'index.m3u8'))
    expect(await diskResponse.text()).toBe('#EXTM3U\n')

    // In-memory snapshot path: serves updated content and ranges without reopening index.m3u8.
    f.route.setPlaylist('official', 'generation-1', '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:9\n')
    await rm(path.join(f.directory, 'index.m3u8'))
    const memory = await f.route.handle(new Request(f.url))
    expect(memory.status).toBe(200)
    expect(await memory.text()).toBe('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:9\n')
    const ranged = await f.route.handle(new Request(f.url, { headers: { range: 'bytes=0-6' } }))
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe('#EXTM3U')
    expect((await f.route.handle(new Request(f.url, { headers: { range: 'bytes=999-' } }))).status).toBe(416)
  })

  it('re-verifies the directory chain after open() in readVerifiedFile and rejects swapped directories', async () => {
    const f = await fixture()
    const resolvedDir = path.resolve(f.directory)
    const canonicalDir = await realpath(f.directory)
    let dirLstatCalls = 0
    const swappedFs = {
      lstat: (async (...args: Parameters<typeof lstat>) => {
        const result = await lstat(...args)
        const target = path.resolve(String(args[0]))
        if (target === resolvedDir || target === canonicalDir) {
          dirLstatCalls += 1
          // First verifyDirectory (pre-open) succeeds; second verifyDirectory (post-open) sees a symlink swap!
          if (dirLstatCalls >= 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
              isSymbolicLink: () => true,
            })
          }
        }
        return result
      }) as typeof lstat,
      open,
      realpath,
    }
    const swappedRoute = new BufferRoute('session-1', f.sessionRoot, swappedFs)
    const bytes = await swappedRoute.readVerifiedFile(f.directory, 'segment_0_000000000.ts', 16 * 1_048_576)
    expect(bytes).toBeNull()
    expect(dirLstatCalls).toBe(2)

    // Normal verified read succeeds and returns exact bytes.
    const valid = await f.route.readVerifiedFile(f.directory, 'segment_0_000000000.ts', 16 * 1_048_576)
    expect(valid && new TextDecoder().decode(valid)).toBe('0123456789')

    // When trustedRoot is configured, redirecting the parent `buffer` directory via a symlink/junction is rejected.
    const userData = await mkdtemp(path.join(os.tmpdir(), 'syncer-trusted-root-'))
    const outside = await mkdtemp(path.join(os.tmpdir(), 'syncer-buffer-escape-'))
    try {
      const escapedSession = path.join(outside, 'session-1')
      const escapedOfficial = path.join(escapedSession, 'official')
      await mkdir(escapedOfficial, { recursive: true })
      await writeFile(path.join(escapedOfficial, 'segment_0_000000000.ts'), 'escaped')
      await symlink(outside, path.join(userData, 'buffer'), process.platform === 'win32' ? 'junction' : 'dir')
      const guardedSession = path.join(userData, 'buffer', 'session-1')
      const guardedOfficial = path.join(guardedSession, 'official')
      const guarded = new BufferRoute('session-1', guardedSession, undefined, userData)
      expect(await guarded.readVerifiedFile(guardedOfficial, 'segment_0_000000000.ts', 16 * 1_048_576)).toBeNull()
    } finally {
      await rm(userData, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})
