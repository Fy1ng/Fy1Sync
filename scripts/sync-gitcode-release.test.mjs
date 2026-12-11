import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { expectedReleasePackages } from './render-release-notes.mjs'
import { syncGitcodeRelease } from './sync-gitcode-release.mjs'

async function createArtifactDirectory(version, withRealSums = false) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fy1sync-gitcode-test-'))
  const packages = [...expectedReleasePackages(version)].sort()
  const lines = []
  for (const name of packages) {
    const payload = `payload:${name}`
    await writeFile(path.join(dir, name), payload)
    const sha = createHash('sha256').update(payload).digest('hex')
    lines.push(`${sha}  ${name}`)
  }
  const sumsText = withRealSums ? `${lines.join('\n')}\n` : 'payload:SHA256SUMS.txt'
  await writeFile(path.join(dir, 'SHA256SUMS.txt'), sumsText)
  const names = [...packages, 'SHA256SUMS.txt']
  return { dir, names, packages, sumsText }
}

test('syncGitcodeRelease skips cleanly when --if-configured is set without token', async () => {
  const result = await syncGitcodeRelease({
    version: '0.5.1',
    directory: os.tmpdir(),
    notes: '# Fy1Sync 0.5.1',
    token: '',
    ifConfigured: true,
    fetchImpl: async () => { throw new Error('must not call network') },
  })
  assert.deepEqual(result, { skipped: true, uploaded: [], reused: [] })
})

test('syncGitcodeRelease creates missing release and uploads all 14 artifacts with SHA256SUMS.txt last', async () => {
  const { dir, names } = await createArtifactDirectory('0.5.1')
  try {
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', headers: init.headers })
      if (url.endsWith('/releases/tags/v0.5.1')) {
        return new Response('Not found', { status: 404 })
      }
      if (url.endsWith('/releases') && init.method === 'POST') {
        const body = JSON.parse(init.body)
        assert.equal(body.tag_name, 'v0.5.1')
        assert.equal(body.name, 'Fy1Sync 0.5.1')
        return Response.json({ id: 99, tag_name: 'v0.5.1', assets: [] })
      }
      if (url.includes('/upload_url?file_name=')) {
        const file = new URL(url).searchParams.get('file_name')
        return Response.json({
          url: `https://obs.gitcode.example.com/upload/${encodeURIComponent(file)}`,
          headers: { 'x-obs-acl': 'private' },
        })
      }
      if (url.startsWith('https://obs.gitcode.example.com/upload/') && init.method === 'PUT') {
        assert.equal(init.headers['x-obs-acl'], 'private')
        return new Response('', { status: 200 })
      }
      throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${url}`)
    }

    const outcome = await syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Fy1Sync 0.5.1\n\nRelease body',
      token: 'test-token',
      fetchImpl,
    })
    assert.equal(outcome.skipped, false)
    assert.equal(outcome.uploaded.length, 14)
    assert.equal(outcome.reused.length, 0)
    assert.equal(outcome.uploaded.at(-1), 'SHA256SUMS.txt')
    assert.deepEqual([...outcome.uploaded].sort(), [...names].sort())
    assert.ok(calls.some(call => call.method === 'POST' && call.url.endsWith('/releases')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const [description, readRemoteSums, missingAllHashes] of [
  ['returns HTTP 403', () => new Response(null, { status: 403 }), true],
  ['fails to download', () => { throw new Error('Download failed') }, true],
  ['omits a package', sums => new Response(sums.split('\n').slice(1).join('\n')), false],
]) {
  test(`syncGitcodeRelease replaces same-size packages when SHA256SUMS.txt ${description}`, async () => {
    const { dir, packages, sumsText } = await createArtifactDirectory('0.5.1', true)
    try {
      const changedPkg = packages[0]
      const oldPayload = `REBUILT:${changedPkg}`
      assert.equal(Buffer.byteLength(oldPayload), Buffer.byteLength(`payload:${changedPkg}`))
      const existing = packages.map((name, idx) => ({ id: idx + 1, name, size: Buffer.byteLength(`payload:${name}`) }))
      const checksumsUrl = 'https://gitcode.example.com/download/SHA256SUMS.txt'
      existing.push({ id: 13, name: 'SHA256SUMS.txt', size: Buffer.byteLength(sumsText), browser_download_url: checksumsUrl })
      const deletedIds = [], uploadedFiles = []
      const outcome = await syncGitcodeRelease({
        version: '0.5.1',
        directory: dir,
        notes: '# Updated',
        token: 'test-token',
        fetchImpl: async (url, init = {}) => {
          if (url.endsWith('/releases/tags/v0.5.1') || (url.endsWith('/releases/42') && init.method === 'PATCH')) {
            return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
          }
          if (url === checksumsUrl) return readRemoteSums(sumsText)
          if (url.includes('/attach_files/') && init.method === 'DELETE') {
            deletedIds.push(Number(url.split('/').pop()))
            return new Response(null, { status: 204 })
          }
          if (url.includes('/upload_url?file_name=')) {
            const name = new URL(url).searchParams.get('file_name')
            return Response.json({ url: `https://obs.gitcode.example.com/put/${name}` })
          }
          if (url.startsWith('https://obs.gitcode.example.com/put/') && init.method === 'PUT') {
            const name = url.split('/').pop()
            uploadedFiles.push(name)
            assert.equal(init.body.toString(), name === 'SHA256SUMS.txt' ? sumsText : `payload:${name}`)
            return new Response(null, { status: 200 })
          }
          throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${url}`)
        },
      })
      const expectedUploads = [...(missingAllHashes ? packages : [changedPkg]), 'SHA256SUMS.txt']
      assert.deepEqual(outcome.reused, missingAllHashes ? [] : packages.slice(1))
      assert.deepEqual(outcome.uploaded, expectedUploads)
      assert.equal(uploadedFiles.at(-1), 'SHA256SUMS.txt')
      assert.deepEqual([...uploadedFiles].sort(), [...expectedUploads].sort())
      assert.equal(deletedIds[0], 13)
      assert.deepEqual(
        [...deletedIds].sort((a, b) => a - b),
        existing.filter(asset => expectedUploads.includes(asset.name)).map(asset => asset.id).sort((a, b) => a - b),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('syncGitcodeRelease re-uploads same-size rebuilt package and SHA256SUMS.txt when remote checksums differ', async () => {
  const { dir, packages, sumsText: oldRemoteSums } = await createArtifactDirectory('0.5.1', true)
  try {
    // Rebuild packages[0] with identical byte length ("payload:..." -> "REBUILT:...") and update local SHA256SUMS.txt.
    const changedPkg = packages[0]
    const newPayload = `REBUILT:${changedPkg}`
    assert.equal(Buffer.byteLength(newPayload), Buffer.byteLength(`payload:${changedPkg}`))
    await writeFile(path.join(dir, changedPkg), newPayload)
    const newSha = createHash('sha256').update(newPayload).digest('hex')
    const updatedSums = oldRemoteSums.replace(/^[a-f0-9]{64}(?=\s{2})/m, newSha)
    assert.equal(Buffer.byteLength(updatedSums), Buffer.byteLength(oldRemoteSums))
    await writeFile(path.join(dir, 'SHA256SUMS.txt'), updatedSums)

    const existing = [
      ...packages.map((name, idx) => ({
        id: 100 + idx,
        name,
        size: Buffer.byteLength(`payload:${name}`),
      })),
      {
        id: 200,
        name: 'SHA256SUMS.txt',
        size: Buffer.byteLength(oldRemoteSums),
        browser_download_url: 'https://gitcode.example.com/releases/download/v0.5.1/SHA256SUMS.txt',
      },
    ]

    const deletedIds = []
    const outcome = await syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Rebuilt artifact',
      token: 'test-token',
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/releases/tags/v0.5.1')) {
          return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
        }
        if (url.endsWith('/releases/42') && init.method === 'PATCH') {
          return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
        }
        if (url === 'https://gitcode.example.com/releases/download/v0.5.1/SHA256SUMS.txt') {
          return new Response(oldRemoteSums, { status: 200 })
        }
        if (url.includes('/attach_files/') && init.method === 'DELETE') {
          deletedIds.push(Number(url.split('/').pop()))
          return new Response(null, { status: 204 })
        }
        if (url.includes('/upload_url?file_name=')) {
          const file = new URL(url).searchParams.get('file_name')
          return Response.json({ url: `https://obs.gitcode.example.com/put/${encodeURIComponent(file)}`, headers: {} })
        }
        if (url.startsWith('https://obs.gitcode.example.com/put/') && init.method === 'PUT') {
          return new Response('', { status: 200 })
        }
        throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${url}`)
      },
    })

    assert.equal(outcome.reused.length, 12)
    assert.deepEqual(outcome.uploaded, [changedPkg, 'SHA256SUMS.txt'])
    // Stale remote SHA256SUMS.txt (id 200) is invalidated before mutating binary asset (id 100).
    assert.deepEqual(deletedIds, [200, 100])

    // When remote SHA256SUMS.txt matches local byte-for-byte and all 13 hashes/sizes match, reuse all 14.
    const currentLocalSums = await readFile(path.join(dir, 'SHA256SUMS.txt'), 'utf8')
    const secondOutcome = await syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Idempotent rerun',
      token: 'test-token',
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/releases/tags/v0.5.1')) {
          return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
        }
        if (url.endsWith('/releases/42') && init.method === 'PATCH') {
          return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
        }
        if (url === 'https://gitcode.example.com/releases/download/v0.5.1/SHA256SUMS.txt') {
          return new Response(currentLocalSums, { status: 200 })
        }
        throw new Error(`Unexpected upload request on idempotent rerun: ${init.method ?? 'GET'} ${url}`)
      },
    })
    assert.deepEqual(secondOutcome.uploaded, [])
    assert.equal(secondOutcome.reused.length, 14)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGitcodeRelease rejects insecure upload URLs and incomplete directories', async () => {
  const { dir, names } = await createArtifactDirectory('0.5.1')
  try {
    await assert.rejects(() => syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Notes',
      token: 'test-token',
      fetchImpl: async url => {
        if (url.endsWith('/releases/tags/v0.5.1')) return Response.json({ id: 1, assets: [] })
        if (url.endsWith('/releases/1')) return Response.json({ id: 1, assets: [] })
        return Response.json({ url: 'http://obs.gitcode.example.com/insecure', headers: {} })
      },
    }), /HTTPS/)

    await rm(path.join(dir, names[0]))
    await assert.rejects(() => syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Notes',
      token: 'test-token',
      fetchImpl: async () => Response.json({}),
    }), /14 release files/)

    await symlink(path.join(dir, names[1]), path.join(dir, names[0])).catch(() => {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGitcodeRelease uploads binary packages with bounded concurrency out of order and uploads SHA256SUMS.txt strictly last', async () => {
  const { dir, packages } = await createArtifactDirectory('0.5.1', true)
  try {
    let inFlight = 0
    let maxInFlight = 0
    let completedPackages = 0
    let checksumTicketRequested = false
    const putFinishedOrder = []

    const outcome = await syncGitcodeRelease({
      version: '0.5.1',
      directory: dir,
      notes: '# Concurrent upload',
      token: 'test-token',
      uploadConcurrency: 3,
      fetchImpl: async (url, init = {}) => {
        if (url.endsWith('/releases/tags/v0.5.1')) return new Response('Not found', { status: 404 })
        if (url.endsWith('/releases') && init.method === 'POST') return Response.json({ id: 77, tag_name: 'v0.5.1', assets: [] })
        if (url.includes('/upload_url?file_name=')) {
          const file = new URL(url).searchParams.get('file_name')
          if (file === 'SHA256SUMS.txt') {
            checksumTicketRequested = true
            assert.equal(completedPackages, packages.length, 'SHA256SUMS.txt must not start until all packages complete')
          }
          return Response.json({ url: `https://obs.gitcode.example.com/put/${encodeURIComponent(file)}`, headers: {} })
        }
        if (url.startsWith('https://obs.gitcode.example.com/put/') && init.method === 'PUT') {
          const file = decodeURIComponent(url.split('/').pop())
          if (file !== 'SHA256SUMS.txt') {
            inFlight += 1
            maxInFlight = Math.max(maxInFlight, inFlight)
            const idx = packages.indexOf(file)
            // Force out-of-order completion while overlapping 3 workers.
            await new Promise(resolve => setTimeout(resolve, (3 - (idx % 3)) * 12))
            inFlight -= 1
            completedPackages += 1
          }
          putFinishedOrder.push(file)
          return new Response('', { status: 200 })
        }
        throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${url}`)
      },
    })

    assert.equal(checksumTicketRequested, true)
    assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `expected concurrency in [2, 3], got ${maxInFlight}`)
    assert.equal(putFinishedOrder.at(-1), 'SHA256SUMS.txt')
    assert.deepEqual(outcome.uploaded, [...packages, 'SHA256SUMS.txt'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGitcodeRelease invalidates stale SHA256SUMS.txt before partial failure, stops dispatching remaining files, and skips uploading new checksums', async () => {
  const { dir, packages, sumsText } = await createArtifactDirectory('0.5.1', true)
  try {
    const existing = [
      ...packages.map((name, idx) => ({ id: 100 + idx, name, size: 999999 })),
      {
        id: 999,
        name: 'SHA256SUMS.txt',
        size: Buffer.byteLength(sumsText),
        browser_download_url: 'https://gitcode.example.com/download/SHA256SUMS.txt',
      },
    ]
    const events = []
    let startedPackages = 0
    await assert.rejects(
      () => syncGitcodeRelease({
        version: '0.5.1',
        directory: dir,
        notes: '# Partial fail',
        token: 'test-token',
        uploadConcurrency: 2,
        fetchImpl: async (url, init = {}) => {
          if (url.endsWith('/releases/tags/v0.5.1') || (url.endsWith('/releases/42') && init.method === 'PATCH')) {
            return Response.json({ id: 42, tag_name: 'v0.5.1', assets: existing })
          }
          if (url === 'https://gitcode.example.com/download/SHA256SUMS.txt') {
            return new Response(sumsText, { status: 200 })
          }
          if (url.includes('/attach_files/') && init.method === 'DELETE') {
            events.push(`delete:${url.split('/').pop()}`)
            return new Response(null, { status: 204 })
          }
          if (url.includes('/upload_url?file_name=')) {
            const file = new URL(url).searchParams.get('file_name')
            events.push(`ticket:${file}`)
            if (file !== 'SHA256SUMS.txt') startedPackages += 1
            return Response.json({ url: `https://obs.gitcode.example.com/put/${encodeURIComponent(file)}`, headers: {} })
          }
          if (url.startsWith('https://obs.gitcode.example.com/put/') && init.method === 'PUT') {
            const file = decodeURIComponent(url.split('/').pop())
            await new Promise(resolve => setTimeout(resolve, 10))
            if (file === packages[0]) {
              return new Response('storage error', { status: 500 })
            }
            return new Response('', { status: 200 })
          }
          throw new Error(`Unexpected request: ${init.method ?? 'GET'} ${url}`)
        },
      }),
      /HTTP 500/,
    )

    assert.equal(events[0], 'delete:999', 'stale SHA256SUMS.txt must be deleted before mutating packages')
    assert.ok(!events.includes('ticket:SHA256SUMS.txt'), 'must not upload SHA256SUMS.txt after package failure')
    assert.ok(startedPackages <= 3, `workers must stop dispatching after failure; started ${startedPackages}/${packages.length}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncGitcodeRelease validates uploadConcurrency bounds', async () => {
  await assert.rejects(
    () => syncGitcodeRelease({ version: '0.5.1', directory: os.tmpdir(), notes: '# x', token: 't', uploadConcurrency: 0 }),
    /upload concurrency/,
  )
  await assert.rejects(
    () => syncGitcodeRelease({ version: '0.5.1', directory: os.tmpdir(), notes: '# x', token: 't', uploadConcurrency: 7 }),
    /upload concurrency/,
  )
})
