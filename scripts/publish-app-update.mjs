import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadOnlineUpdateValidators, loadVerifiedBranchHistory, MANIFEST_FILENAMES, MAX_HISTORY_BYTES, MAX_HISTORY_ENTRIES, MAX_METADATA_BYTES, prepareOnlineUpdateRelease } from './online-update-release.mjs'
import { extractChangelogSections, validateReleaseVersion } from './render-release-notes.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const MAX_NOTES_LENGTH = 8192
const FORBIDDEN_NOTES_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const object = value => !!value && typeof value === 'object' && !Array.isArray(value)

function tightenWindowsPrivateAcl(targetPath, isDirectory) {
  if (process.platform !== 'win32') return
  const systemRoot = process.env.SystemRoot
  const system32 = path.join(systemRoot && /^[a-z]:[\\/]/i.test(systemRoot) ? systemRoot : 'C:\\Windows', 'System32')
  const whoami = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  }).trim()
  const sidMatch = /"(S-1-[0-9-]+)"/.exec(whoami)
  if (!sidMatch) {
    throw new Error('无法识别当前 Windows 用户 SID，拒绝写入未受 ACL 保护的临时私钥')
  }
  const grantSuffix = isDirectory ? ':(OI)(CI)F' : ':F'
  execFileSync(
    path.join(system32, 'icacls.exe'),
    [targetPath, '/inheritance:r', '/grant:r', `*${sidMatch[1]}${grantSuffix}`, `*S-1-5-18${grantSuffix}`],
    { windowsHide: true, stdio: 'ignore', timeout: 10_000 },
  )
}

async function wipeAndRemoveFile(filePath) {
  if (!filePath) return
  try {
    const info = await lstat(filePath)
    if (info.isFile() && !info.isSymbolicLink() && info.size > 0) {
      const handle = await open(filePath, 'r+')
      try {
        const zeros = Buffer.alloc(Math.min(info.size, 65_536), 0)
        let offset = 0
        while (offset < info.size) {
          const chunk = Math.min(zeros.length, info.size - offset)
          await handle.write(zeros, 0, chunk, offset)
          offset += chunk
        }
        await handle.sync()
      } finally {
        await handle.close()
      }
    }
  } catch {
    // Best-effort zeroization before deletion.
  }
  try {
    await unlink(filePath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  return value
}

const sameJson = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))

function delay(ms) {
  return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve()
}

async function fileSha256(filePath) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

export function sanitizeReleaseNotes(rawNotes) {
  const cleaned = extractChangelogSections(rawNotes)
    .replace(/\r\n/g, '\n')
    .replace(FORBIDDEN_NOTES_CHARS, '')
    .trim()
  if (!cleaned) {
    throw new Error('Release notes body must not be empty after sanitization')
  }
  if (cleaned.length <= MAX_NOTES_LENGTH) {
    return cleaned
  }
  return `${cleaned.slice(0, MAX_NOTES_LENGTH - 4).trimEnd()}\n...`
}

export function assertAllowedHttpsUrl(rawUrl, allowedHostSuffixes = []) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid URL: ${String(rawUrl)}`)
  }
  const host = parsed.hostname.toLowerCase()
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || parsed.port
    || parsed.hash
    || !host.includes('.')
    || host.endsWith('.')
    || net.isIP(host.replace(/^\[|\]$/g, '')) !== 0
    || /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid)$/.test(host)
  ) {
    throw new Error(`Disallowed update URL: ${parsed.href}`)
  }
  if (
    allowedHostSuffixes.length > 0
    && !allowedHostSuffixes.some(suffix => {
      const normalized = suffix.toLowerCase()
      return host === normalized || host.endsWith(`.${normalized}`)
    })
  ) {
    throw new Error(`Disallowed host in update URL: ${host}`)
  }
  return parsed
}

export async function probeDownloadMirror({
  url,
  expectedBytes,
  allowedHostSuffixes = [],
  fetchImpl = globalThis.fetch,
  retries = 6,
  retryDelayMs = 5000,
  requestTimeoutMs = 20_000,
}) {
  const initialUrl = assertAllowedHttpsUrl(url, allowedHostSuffixes)
  const attempts = Math.max(1, retries)
  let lastReason = 'unknown error'

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      let currentUrl = initialUrl
      const redirectOrigins = []
      const seenOrigins = new Set([initialUrl.origin])
      let finalResponse = null

      for (let hop = 0; hop <= 4; hop++) {
        const signal = requestTimeoutMs > 0 ? AbortSignal.timeout(requestTimeoutMs) : undefined
        const response = await fetchImpl(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          ...(signal ? { signal } : {}),
          headers: {
            Accept: 'application/octet-stream',
            'User-Agent': 'Fy1Sync-Signed-Updater',
            'Cache-Control': 'no-cache',
            'Accept-Encoding': 'identity',
            Range: 'bytes=0-0',
          },
        })

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get('location')
          await response.body?.cancel().catch(() => {})
          if (!location) {
            throw new Error(`Redirect without Location header (HTTP ${response.status})`)
          }
          if (hop === 4) {
            throw new Error('Too many redirects while probing download URL')
          }
          const nextUrl = assertAllowedHttpsUrl(new URL(location, currentUrl).href, allowedHostSuffixes)
          if (!seenOrigins.has(nextUrl.origin)) {
            if (redirectOrigins.length >= 4) {
              throw new Error('Too many distinct redirect origins')
            }
            seenOrigins.add(nextUrl.origin)
            redirectOrigins.push(nextUrl.origin)
          }
          currentUrl = nextUrl
          continue
        }

        finalResponse = response
        break
      }

      if (!finalResponse) {
        throw new Error('Missing final HTTP response')
      }

      const contentEncoding = finalResponse.headers.get('content-encoding')
      const contentRange = finalResponse.headers.get('content-range')
      const contentLength = finalResponse.headers.get('content-length')
      const status = finalResponse.status
      await finalResponse.body?.cancel().catch(() => {})

      if (contentEncoding !== null && contentEncoding.toLowerCase() !== 'identity') {
        throw new Error(`Unexpected Content-Encoding: ${contentEncoding}`)
      }

      let totalBytes
      if (status === 206) {
        const match = /^bytes \d+-\d+\/(\d+)$/i.exec(contentRange ?? '')
        if (!match) {
          throw new Error(`Invalid Content-Range header: ${String(contentRange)}`)
        }
        totalBytes = Number(match[1])
      } else if (status === 200) {
        if (!/^\d+$/.test(contentLength ?? '')) {
          throw new Error(`Invalid Content-Length header: ${String(contentLength)}`)
        }
        totalBytes = Number(contentLength)
      } else {
        throw new Error(`HTTP ${status}`)
      }

      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
        throw new Error(`Invalid remote file size: ${String(totalBytes)}`)
      }
      if (expectedBytes !== undefined && totalBytes !== expectedBytes) {
        throw new Error(`Size mismatch: expected ${expectedBytes}, got ${totalBytes}`)
      }

      return { ok: true, url: initialUrl.href, redirectOrigins, bytes: totalBytes }
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error)
      if (attempt < attempts) {
        await delay(retryDelayMs)
      }
    }
  }

  return { ok: false, reason: lastReason }
}

export async function readExistingBranchState(branchDir, validators, source, maxHistoryBytes = MAX_HISTORY_BYTES) {
  return loadVerifiedBranchHistory(branchDir, validators, source, maxHistoryBytes)
}

async function writeFullTempFile(tempPath, bytes) {
  const handle = await open(tempPath, 'wx', 0o644)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Sync newly created history entries into the branch without overwriting existing files
 * (preserving original CRLF/compact JSON bytes). Writes and fsyncs outside `history/` on
 * the same filesystem before committing with atomic non-overwriting `link()`, so interrupted
 * writes never leave empty/truncated files inside `history/`.
 */
export async function syncImmutableHistoryFiles(
  stageHistoryDir,
  branchDir,
  validators,
  source,
  { maxHistoryBytes = MAX_HISTORY_BYTES, writeTempFile = writeFullTempFile } = {},
) {
  const branchHistoryDir = path.join(branchDir, 'history')
  const stagedNames = (await readdir(stageHistoryDir)).sort()
  const stagedMap = new Map()
  for (const name of stagedNames) {
    const stagedBytes = await readFile(path.join(stageHistoryDir, name))
    if (stagedBytes.length < 1 || stagedBytes.length > MAX_METADATA_BYTES) {
      throw new Error('待同步历史签名清单超过 256 KiB 单文件上限，拒绝写入')
    }
    const stagedEnvelope = JSON.parse(stagedBytes.toString('utf8'))
    stagedMap.set(name, { stagedBytes, stagedEnvelope })
  }

  let existingNames = []
  try {
    existingNames = (await readdir(branchHistoryDir)).sort()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  // Validate post-sync capacity using actual preserved on-disk bytes plus newly added staged bytes.
  const existingSet = new Set(existingNames)
  let totalEntries = existingNames.length
  let totalBytes = 0
  for (const name of existingNames) {
    const existingBytes = await readFile(path.join(branchHistoryDir, name))
    if (existingBytes.length < 1 || existingBytes.length > MAX_METADATA_BYTES) {
      throw new Error('分支内既有历史签名清单超过 256 KiB 单文件上限')
    }
    totalBytes += existingBytes.length
    const staged = stagedMap.get(name)
    if (staged) {
      const existingEnvelope = JSON.parse(existingBytes.toString('utf8'))
      const verified = validators.verifyOnlineUpdateCatalog(existingEnvelope, source)
      const expectedName = `${verified.revision}-${createHash('sha256').update(Buffer.from(existingEnvelope.payload, 'base64')).digest('hex')}.json`
      if (expectedName !== name
        || existingEnvelope.payload !== staged.stagedEnvelope.payload
        || existingEnvelope.signature !== staged.stagedEnvelope.signature) {
        throw new Error(`分支内既有历史签名清单 ${name} 与待同步内容不一致，拒绝覆盖`)
      }
    }
  }
  const toAdd = []
  for (const [name, staged] of stagedMap.entries()) {
    if (existingSet.has(name)) continue
    totalEntries += 1
    totalBytes += staged.stagedBytes.length
    toAdd.push({ name, ...staged })
  }
  if (totalEntries > MAX_HISTORY_ENTRIES || totalBytes > maxHistoryBytes) {
    throw new Error('签名发布历史超过数量或大小上限, 不会丢弃历史或继续签名.')
  }

  await mkdir(branchHistoryDir, { recursive: true })
  for (const item of toAdd) {
    const targetPath = path.join(branchHistoryDir, item.name)
    const tempPath = path.join(branchDir, `.history-sync-${randomUUID()}.tmp`)
    try {
      await writeTempFile(tempPath, item.stagedBytes)
      try {
        await link(tempPath, targetPath)
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        const existingBytes = await readFile(targetPath)
        const existingEnvelope = JSON.parse(existingBytes.toString('utf8'))
        const verified = validators.verifyOnlineUpdateCatalog(existingEnvelope, source)
        const expectedName = `${verified.revision}-${createHash('sha256').update(Buffer.from(existingEnvelope.payload, 'base64')).digest('hex')}.json`
        if (expectedName !== item.name
          || existingEnvelope.payload !== item.stagedEnvelope.payload
          || existingEnvelope.signature !== item.stagedEnvelope.signature) {
          throw new Error(`分支内既有历史签名清单 ${item.name} 与待同步内容不一致，拒绝覆盖`)
        }
      }
    } finally {
      await unlink(tempPath).catch(() => {})
    }
  }
}

export function renderAppUpdatesReadme({ version, catalogRevision, includedMirrors }) {
  const mirrorText = includedMirrors.map(id => `\`${id}\``).join(' / ')
  return `# Fy1Sync 应用在线更新清单

\`app-updates\` 是独立的公共签名更新分发分支，不包含应用源码历史、安装包二进制或发布私钥。

## 当前状态

- 清单 revision：\`${catalogRevision}\`
- 最新 Windows x64 安装版：\`${version}\`
- 已收录下载镜像：${mirrorText}

客户端通过内置公钥校验 \`manifest.txt\`（与 \`manifest.json\` 字节一致）的 Ed25519 签名与版本号，再按各镜像的精确来源白名单与 SHA-256 流式下载验证完整应用安装包，不依赖代码托管平台登录态。

## 分发文件

\`\`\`text
manifest.txt          # 主签名清单（兼容 raw.gitcode.com 与 raw.githubusercontent.com 直读）
manifest.json         # 同内容签名清单（兼容旧客户端）
history/
  <revision>-<payload-sha256>.json
\`\`\`

- \`manifest.txt\` 与 \`manifest.json\` 为同一份最新签名目录，GitHub 与 GitCode 镜像保持字节一致。
- \`history/\` 保存不可变签名历史记录，防止版本号或内容回退。
- Windows 安装包（\`.exe\`）作为 Release 附件分发，不提交到本 Git 分支。

## 镜像

- [GitHub](https://github.com/Fy1ng/Fy1Sync/tree/app-updates)
- [GitCode](https://gitcode.com/Fy1ng/Fy1Sync/tree/app-updates)
`
}

export async function prepareAppUpdateBranch({
  version,
  installerPath,
  notesPath,
  sourcePath,
  privateKeyPath,
  privateKeyPem,
  branchDir,
  requireGitcode = false,
  verifyDownloads = true,
  githubOwner = 'Fy1ng',
  githubRepo = 'Fy1Sync',
  gitcodeOwner = 'Fy1ng',
  gitcodeRepo = 'Fy1Sync',
  gitcodeHostSuffixes = ['gitcode.com', 'gitcode.net', 'myhuaweicloud.com'],
  fetchImpl = globalThis.fetch,
  retries = 6,
  retryDelayMs = 5000,
  requestTimeoutMs = 20_000,
  validators: providedValidators,
  workDir,
  maxHistoryBytes = MAX_HISTORY_BYTES,
  writeHistoryTempFile,
}) {
  validateReleaseVersion(version)
  if (!branchDir) throw new Error('必须指定 --branch-dir')
  if (!installerPath || !installerPath.toLowerCase().endsWith('.exe')) {
    throw new Error('必须指定有效的 Windows .exe 安装包路径')
  }
  const installerInfo = await lstat(installerPath)
  if (!installerInfo.isFile() || installerInfo.isSymbolicLink() || installerInfo.size <= 0) {
    throw new Error('安装包必须是有效的普通文件')
  }
  const installerSize = installerInfo.size

  const tempRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), 'fy1sync-app-update-'))
  let createdTempKeyPath = null
  try {
    const keyDir = path.join(tempRoot, 'key')
    const inputDir = path.join(tempRoot, 'input')
    const stageDir = path.join(tempRoot, 'stage')
    const validatorDir = workDir ?? path.join(tempRoot, 'validators')
    await mkdir(keyDir, { recursive: true, mode: 0o700 })
    await mkdir(inputDir, { recursive: true, mode: 0o700 })
    await mkdir(validatorDir, { recursive: true, mode: 0o700 })

    let resolvedKeyPath
    if (privateKeyPath) {
      resolvedKeyPath = path.resolve(privateKeyPath)
    } else if (typeof privateKeyPem === 'string' && privateKeyPem.trim()) {
      tightenWindowsPrivateAcl(keyDir, true)
      resolvedKeyPath = path.join(keyDir, 'private-key.pem')
      createdTempKeyPath = resolvedKeyPath
      await writeFile(resolvedKeyPath, `${privateKeyPem.trim()}\n`, { flag: 'wx', mode: 0o600 })
      tightenWindowsPrivateAcl(resolvedKeyPath, false)
    } else {
      throw new Error('缺少应用更新发布私钥（--key 或 ONLINE_UPDATE_PRIVATE_KEY）')
    }

    const validators = providedValidators ?? await loadOnlineUpdateValidators(validatorDir)
    const source = validators.parseOnlineUpdateSource(JSON.parse(await readFile(sourcePath, 'utf8')))
    if (!source) {
      throw new Error('无效的在线更新来源配置')
    }

    const resolvedBranchDir = path.resolve(branchDir)
    await mkdir(resolvedBranchDir, { recursive: true })
    const {
      previousManifest,
      existingCatalog,
      presentManifestNames,
      maxRevision,
    } = await readExistingBranchState(resolvedBranchDir, validators, source, maxHistoryBytes)

    const installerName = `Fy1Sync-${version}-win-x64-nsis.exe`
    const githubUrl = `https://github.com/${githubOwner}/${githubRepo}/releases/download/v${version}/${installerName}`
    const gitcodeUrl = `https://gitcode.com/${gitcodeOwner}/${gitcodeRepo}/releases/download/v${version}/${installerName}`
    const downloads = {}
    let gitcodeSkippedReason = null

    if (verifyDownloads) {
      const githubProbe = await probeDownloadMirror({
        url: githubUrl,
        expectedBytes: installerSize,
        allowedHostSuffixes: ['github.com', 'githubusercontent.com'],
        fetchImpl,
        retries,
        retryDelayMs,
        requestTimeoutMs,
      })
      if (!githubProbe.ok) {
        throw new Error(`GitHub 安装包直链校验失败: ${githubProbe.reason}`)
      }
      downloads.github = { url: githubProbe.url, redirectOrigins: githubProbe.redirectOrigins }

      const gitcodeProbe = await probeDownloadMirror({
        url: gitcodeUrl,
        expectedBytes: installerSize,
        allowedHostSuffixes: gitcodeHostSuffixes,
        fetchImpl,
        retries,
        retryDelayMs,
        requestTimeoutMs,
      })
      if (gitcodeProbe.ok) {
        downloads.gitcode = { url: gitcodeProbe.url, redirectOrigins: gitcodeProbe.redirectOrigins }
      } else if (requireGitcode) {
        throw new Error(`GitCode 安装包直链校验失败: ${gitcodeProbe.reason}`)
      } else {
        gitcodeSkippedReason = gitcodeProbe.reason
      }
    } else {
      downloads.github = { url: githubUrl, redirectOrigins: ['https://release-assets.githubusercontent.com'] }
      if (requireGitcode) {
        downloads.gitcode = { url: gitcodeUrl, redirectOrigins: ['https://file-cdn.gitcode.com'] }
      }
    }

    const notes = sanitizeReleaseNotes(await readFile(notesPath, 'utf8'))

    if (existingCatalog?.application?.version === version && !existingCatalog.hasLegacyFrontend) {
      const sha256 = await fileSha256(installerPath)
      const candidate = {
        version,
        platform: 'win32',
        arch: 'x64',
        sha256,
        bytes: installerSize,
        notes,
        downloads,
      }
      if (sameJson(existingCatalog.application, candidate)) {
        const missingManifest = MANIFEST_FILENAMES.find(name => !presentManifestNames.includes(name))
        if (missingManifest) await cp(previousManifest, path.join(resolvedBranchDir, missingManifest))
        const readmePath = path.join(resolvedBranchDir, 'README.md')
        const expectedReadme = renderAppUpdatesReadme({
          version,
          catalogRevision: existingCatalog.revision,
          includedMirrors: Object.keys(downloads),
        })
        let existingReadme = null
        try { existingReadme = await readFile(readmePath, 'utf8') } catch (error) { if (error?.code !== 'ENOENT') throw error }
        if (existingReadme === null || missingManifest) {
          await writeFile(readmePath, expectedReadme, 'utf8')
        }
        return {
          skipped: false,
          changed: Boolean(missingManifest),
          catalog: existingCatalog,
          catalogRevision: existingCatalog.revision,
          includedMirrors: Object.keys(downloads),
          gitcodeSkippedReason,
        }
      }
    }

    const applicationDescriptorPath = path.join(inputDir, 'application.json')
    await writeFile(applicationDescriptorPath, JSON.stringify({
      version,
      platform: 'win32',
      arch: 'x64',
      notes,
      downloads,
    }, null, 2), 'utf8')

    const result = await prepareOnlineUpdateRelease({
      destination: stageDir,
      privateKeyPath: resolvedKeyPath,
      sourcePath: path.resolve(sourcePath),
      catalogRevision: maxRevision + 1,
      previousManifest,
      previousHistoryDir: resolvedBranchDir,
      applicationDescriptorPath,
      installerPath: path.resolve(installerPath),
      validators,
      maxHistoryBytes,
    })

    await syncImmutableHistoryFiles(path.join(stageDir, 'history'), resolvedBranchDir, validators, source, {
      maxHistoryBytes,
      ...(writeHistoryTempFile ? { writeTempFile: writeHistoryTempFile } : {}),
    })
    for (const name of MANIFEST_FILENAMES) {
      await cp(path.join(stageDir, name), path.join(resolvedBranchDir, name))
    }
    const readme = renderAppUpdatesReadme({
      version,
      catalogRevision: result.catalog.revision,
      includedMirrors: Object.keys(downloads),
    })
    await writeFile(path.join(resolvedBranchDir, 'README.md'), readme, 'utf8')

    return {
      skipped: false,
      changed: true,
      catalog: result.catalog,
      catalogRevision: result.catalog.revision,
      includedMirrors: Object.keys(downloads),
      gitcodeSkippedReason,
    }
  } finally {
    await wipeAndRemoveFile(createdTempKeyPath).catch(() => {})
    await rm(tempRoot, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  const options = {
    branchDir: undefined,
    installerPath: undefined,
    version: undefined,
    notesPath: undefined,
    sourcePath: path.join(root, 'packaging', 'online-update-source.json'),
    privateKeyPath: undefined,
    ifConfigured: false,
    requireGitcode: false,
    verifyDownloads: true,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--branch-dir') options.branchDir = path.resolve(root, argv[++i])
    else if (arg === '--installer') options.installerPath = path.resolve(root, argv[++i])
    else if (arg === '--version') options.version = argv[++i]
    else if (arg === '--notes-file') options.notesPath = path.resolve(root, argv[++i])
    else if (arg === '--source') options.sourcePath = path.resolve(root, argv[++i])
    else if (arg === '--key') options.privateKeyPath = path.resolve(root, argv[++i])
    else if (arg === '--if-configured') options.ifConfigured = true
    else if (arg === '--require-gitcode') options.requireGitcode = true
    else if (arg === '--no-verify') options.verifyDownloads = false
    else throw new Error(`Unsupported argument: ${arg}`)
  }
  return options
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv)
  const privateKeyPem = process.env.ONLINE_UPDATE_PRIVATE_KEY ?? ''
  if (!args.privateKeyPath && !privateKeyPem.trim()) {
    if (args.ifConfigured) {
      console.log('未配置 ONLINE_UPDATE_PRIVATE_KEY，跳过签名更新清单生成')
      return { skipped: true }
    }
    throw new Error('缺少应用更新发布私钥（--key 或 ONLINE_UPDATE_PRIVATE_KEY）')
  }
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const version = validateReleaseVersion(args.version ?? pkg.version)
  const notesPath = args.notesPath ?? path.join(root, 'packaging', 'releases', `${version}.md`)
  const outcome = await prepareAppUpdateBranch({
    version,
    installerPath: args.installerPath,
    notesPath,
    sourcePath: args.sourcePath,
    privateKeyPath: args.privateKeyPath,
    privateKeyPem: args.privateKeyPath ? undefined : privateKeyPem,
    branchDir: args.branchDir,
    requireGitcode: args.requireGitcode,
    verifyDownloads: args.verifyDownloads,
  })
  if (!outcome.changed) {
    console.log(`app-updates 清单已是最新 (revision ${outcome.catalogRevision}, version ${version})`)
  } else {
    const mirrorSummary = outcome.includedMirrors.join(' + ')
    const skippedNote = outcome.gitcodeSkippedReason ? `（已跳过 GitCode: ${outcome.gitcodeSkippedReason}）` : ''
    console.log(`已生成 app-updates 清单 revision ${outcome.catalogRevision} (v${version}, 镜像: ${mirrorSummary})${skippedNote}`)
  }
  return outcome
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`app-updates 发布准备失败: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
