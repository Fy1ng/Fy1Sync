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

test('syncGitcodeRelease creates missing release and uploads all 13 artifacts with SHA256SUMS.txt last', async () => {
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
    assert.equal(outcome.uploaded.length, 13)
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
      assert.deepEqual(uploadedFiles, expectedUploads)
      assert.deepEqual(deletedIds, existing.filter(asset => expectedUploads.includes(asset.name)).map(asset => asset.id))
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

    assert.equal(outcome.reused.length, 11)
    assert.deepEqual(outcome.uploaded, [changedPkg, 'SHA256SUMS.txt'])
    assert.deepEqual(deletedIds, [100, 200])

    // When remote SHA256SUMS.txt matches local byte-for-byte and all 12 hashes/sizes match, reuse all 13.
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
    assert.equal(secondOutcome.reused.length, 13)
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
    }), /13 release files/)

    await symlink(path.join(dir, names[1]), path.join(dir, names[0])).catch(() => {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
