import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expectedReleasePackages, validateReleaseVersion } from './render-release-notes.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const API_ORIGIN = 'https://api.gitcode.com'
const DEFAULT_OWNER = 'Fy1ng'
const DEFAULT_REPO = 'Fy1Sync'
const CHECKSUMS_FILE = 'SHA256SUMS.txt'
const DEFAULT_UPLOAD_CONCURRENCY = 3
const MAX_UPLOAD_CONCURRENCY = 6

function normalizeUploadConcurrency(value) {
  if (value === undefined) return DEFAULT_UPLOAD_CONCURRENCY
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_UPLOAD_CONCURRENCY) {
    throw new Error(`Invalid GitCode upload concurrency: expected integer between 1 and ${MAX_UPLOAD_CONCURRENCY}`)
  }
  return value
}

function assertSafeHttpsUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid URL returned by GitCode API')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new Error('GitCode upload URL must use standard HTTPS without embedded credentials')
  }
  if (parsed.hostname === 'localhost' || net.isIP(parsed.hostname) !== 0) {
    throw new Error('GitCode upload URL must use a public domain hostname')
  }
  return parsed.href
}

export function parseSha256Sums(text) {
  const map = new Map()
  if (typeof text !== 'string') return map
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-f0-9]{64})\s{1,2}\*?([^\s/\\]+)$/i.exec(line)
    if (match) {
      map.set(match[2], match[1].toLowerCase())
    }
  }
  return map
}

async function verifyLocalArtifacts(directory, version) {
  const packages = [...expectedReleasePackages(version)].sort()
  const expected = [...packages, CHECKSUMS_FILE].sort()
  const actual = (await readdir(directory)).sort()
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Artifact directory must contain exact ${expected.length} release files for ${version}`)
  }
  // Always upload binary packages first and SHA256SUMS.txt last.
  const orderedNames = [...packages, CHECKSUMS_FILE]
  const files = []
  for (const name of orderedNames) {
    const filePath = path.join(directory, name)
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) {
      throw new Error(`Invalid release artifact file: ${name}`)
    }
    const payload = await readFile(filePath)
    if (payload.byteLength !== info.size) {
      throw new Error(`Artifact size changed during verification: ${name}`)
    }
    const sha256 = createHash('sha256').update(payload).digest('hex')
    files.push({
      name,
      filePath,
      size: info.size,
      sha256,
      text: name === CHECKSUMS_FILE ? payload.toString('utf8') : undefined,
    })
  }
  return files
}

async function apiJson(fetchImpl, endpoint, token, init = {}) {
  const url = `${API_ORIGIN}${endpoint}`
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  })
  if (response.status === 404 && init.allowNotFound) {
    return null
  }
  if (!response.ok) {
    throw new Error(`GitCode API ${init.method ?? 'GET'} ${endpoint} failed with HTTP ${response.status}`)
  }
  if (response.status === 204 || init.expectEmpty) {
    return null
  }
  const text = await response.text()
  return text ? JSON.parse(text) : null
}

async function fetchRemoteChecksumsText(fetchImpl, asset, token) {
  if (!asset || typeof asset !== 'object') return null
  const candidateUrl = asset.browser_download_url ?? asset.url
  if (typeof candidateUrl !== 'string' || !candidateUrl.trim()) return null
  try {
    const safeUrl = assertSafeHttpsUrl(candidateUrl)
    const headers = { Accept: 'text/plain' }
    if (new URL(safeUrl).origin === API_ORIGIN && token) {
      headers.Authorization = `Bearer ${token}`
    }
    const response = await fetchImpl(safeUrl, { method: 'GET', headers })
    return response.ok ? await response.text() : null
  } catch {
    return null
  }
}

async function deleteExistingAssetIfNeeded(fetchImpl, repoBase, releaseId, existingAsset, token) {
  if (!existingAsset || existingAsset.id === undefined || existingAsset.id === null) return
  if (releaseId === undefined || releaseId === null) return
  await apiJson(
    fetchImpl,
    `${repoBase}/releases/${encodeURIComponent(String(releaseId))}/attach_files/${encodeURIComponent(String(existingAsset.id))}`,
    token,
    { method: 'DELETE', allowNotFound: true, expectEmpty: true },
  )
}

async function uploadAsset(fetchImpl, repoBase, releaseId, tag, item, existingAsset, token, skipDelete = false) {
  if (existingAsset && !skipDelete) {
    await deleteExistingAssetIfNeeded(fetchImpl, repoBase, releaseId, existingAsset, token)
  }

  const ticket = await apiJson(
    fetchImpl,
    `${repoBase}/releases/${encodeURIComponent(tag)}/upload_url?file_name=${encodeURIComponent(item.name)}`,
    token,
  )
  const uploadUrl = assertSafeHttpsUrl(ticket?.url)
  const extraHeaders = ticket?.headers && typeof ticket.headers === 'object' && !Array.isArray(ticket.headers)
    ? Object.fromEntries(Object.entries(ticket.headers).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'))
    : {}
  const payload = await readFile(item.filePath)
  if (payload.byteLength !== item.size) {
    throw new Error(`Artifact size changed during upload: ${item.name}`)
  }
  const putResponse = await fetchImpl(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Length': String(payload.byteLength),
      ...extraHeaders,
    },
    body: payload,
  })
  if (!putResponse.ok) {
    throw new Error(`Uploading ${item.name} to GitCode storage failed with HTTP ${putResponse.status}`)
  }
}

export async function syncGitcodeRelease({
  version,
  directory,
  notes,
  token = process.env.GITCODE_TOKEN ?? '',
  owner = DEFAULT_OWNER,
  repo = DEFAULT_REPO,
  targetCommitish = 'main',
  ifConfigured = false,
  uploadConcurrency = DEFAULT_UPLOAD_CONCURRENCY,
  fetchImpl = globalThis.fetch,
}) {
  validateReleaseVersion(version)
  const concurrency = normalizeUploadConcurrency(uploadConcurrency)
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid GitCode repository owner or name')
  }
  const cleanToken = typeof token === 'string' ? token.trim() : ''
  if (!cleanToken) {
    if (ifConfigured) {
      return { skipped: true, uploaded: [], reused: [] }
    }
    throw new Error('GITCODE_TOKEN is required to sync release artifacts to GitCode')
  }
  if (typeof notes !== 'string' || !notes.trim()) {
    throw new Error('Release notes body must not be empty')
  }

  const files = await verifyLocalArtifacts(directory, version)
  const packageFiles = files.filter(item => item.name !== CHECKSUMS_FILE)
  const checksumItem = files.find(item => item.name === CHECKSUMS_FILE)
  if (!checksumItem) {
    throw new Error(`Missing ${CHECKSUMS_FILE} in verified release artifacts`)
  }
  const tag = `v${version}`
  const title = `Fy1Sync ${version}`
  const repoBase = `/api/v5/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

  let release = await apiJson(fetchImpl, `${repoBase}/releases/tags/${encodeURIComponent(tag)}`, cleanToken, { allowNotFound: true })
  if (!release) {
    release = await apiJson(fetchImpl, `${repoBase}/releases`, cleanToken, {
      method: 'POST',
      body: JSON.stringify({
        tag_name: tag,
        name: title,
        body: notes,
        target_commitish: targetCommitish,
        prerelease: false,
      }),
    })
  } else if (release.id !== undefined && release.id !== null) {
    release = await apiJson(fetchImpl, `${repoBase}/releases/${encodeURIComponent(String(release.id))}`, cleanToken, {
      method: 'PATCH',
      body: JSON.stringify({
        tag_name: tag,
        name: title,
        body: notes,
        prerelease: false,
      }),
    })
  }

  const existingAssets = new Map(
    (Array.isArray(release?.assets) ? release.assets : [])
      .filter(asset => asset && typeof asset.name === 'string')
      .map(asset => [asset.name, asset]),
  )

  const existingChecksums = existingAssets.get(CHECKSUMS_FILE)
  const remoteSumsText = await fetchRemoteChecksumsText(fetchImpl, existingChecksums, cleanToken)
  const remoteHashes = parseSha256Sums(remoteSumsText ?? '')

  const packagesToUpload = []
  const reused = []
  for (const item of packageFiles) {
    const existing = existingAssets.get(item.name)
    if (existing && Number(existing.size) === item.size && remoteHashes.get(item.name) === item.sha256) {
      reused.push(item.name)
    } else {
      packagesToUpload.push(item)
    }
  }

  let checksumsDeleted = false
  const mutatesExistingPackage = packagesToUpload.some(item => existingAssets.has(item.name))
  if (mutatesExistingPackage && existingChecksums) {
    // Invalidate stale SHA256SUMS.txt before mutating any existing binary asset so partial failure
    // can never leave an old manifest claiming a mixed/replaced release set is still valid.
    await deleteExistingAssetIfNeeded(fetchImpl, repoBase, release?.id, existingChecksums, cleanToken)
    checksumsDeleted = true
  }

  if (packagesToUpload.length > 0) {
    let nextIndex = 0
    let firstError = null
    const runWorker = async () => {
      while (true) {
        if (firstError) break
        const index = nextIndex++
        if (index >= packagesToUpload.length) break
        const item = packagesToUpload[index]
        try {
          await uploadAsset(fetchImpl, repoBase, release?.id, tag, item, existingAssets.get(item.name), cleanToken)
        } catch (error) {
          if (!firstError) firstError = error
          break
        }
      }
    }
    const workerCount = Math.min(concurrency, packagesToUpload.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    if (firstError) {
      throw firstError
    }
  }

  const uploaded = packagesToUpload.map(item => item.name)

  // Never skip SHA256SUMS.txt based on byte size alone (fixed-length hex lines always have identical byte size).
  if (
    existingChecksums
    && uploaded.length === 0
    && remoteSumsText !== null
    && remoteSumsText === checksumItem.text
  ) {
    reused.push(CHECKSUMS_FILE)
  } else {
    await uploadAsset(fetchImpl, repoBase, release?.id, tag, checksumItem, existingChecksums, cleanToken, checksumsDeleted)
    uploaded.push(CHECKSUMS_FILE)
  }

  return { skipped: false, tag, uploaded, reused }
}

function parseCliArgs(argv) {
  const options = {
    dir: path.join(root, '.release'),
    notesFile: undefined,
    version: undefined,
    targetCommitish: 'main',
    ifConfigured: false,
    uploadConcurrency: DEFAULT_UPLOAD_CONCURRENCY,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dir') options.dir = path.resolve(root, argv[++i])
    else if (arg === '--notes-file') options.notesFile = path.resolve(root, argv[++i])
    else if (arg === '--version') options.version = argv[++i]
    else if (arg === '--target-commitish') options.targetCommitish = argv[++i]
    else if (arg === '--if-configured') options.ifConfigured = true
    else if (arg === '--concurrency') options.uploadConcurrency = normalizeUploadConcurrency(Number(argv[++i]))
    else throw new Error(`Unsupported argument: ${arg}`)
  }
  return options
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2))
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const version = validateReleaseVersion(args.version ?? pkg.version)
  const notesPath = args.notesFile ?? path.join(root, 'packaging', 'releases', `${version}.md`)
  const notes = await readFile(notesPath, 'utf8')
  const outcome = await syncGitcodeRelease({
    version,
    directory: args.dir,
    notes,
    targetCommitish: args.targetCommitish,
    ifConfigured: args.ifConfigured,
    uploadConcurrency: args.uploadConcurrency,
  })
  if (outcome.skipped) {
    console.log('未配置 GITCODE_TOKEN，跳过 GitCode Release 自动同步')
  } else {
    console.log(`GitCode ${outcome.tag} 同步完成: 上传 ${outcome.uploaded.length} 个文件，复用 ${outcome.reused.length} 个已存在文件`)
  }
}
