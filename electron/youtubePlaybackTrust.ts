import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { lstat, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { getCACertificates } from 'node:tls'
import { StreamFailureError } from '../server/networkFailure'
import type { YouTubePlaybackTrust } from '../server/networkPolicy'
import { verifyAndHardenExistingPrivateFile, verifyPrivateTargetForReplace, writePrivateFileAtomic } from './privateStorage'

/** One immutable snapshot per application run, shared by extraction and segment playback. */
export function youtubePlaybackTrust(userData: string, configDir: string | null): () => Promise<YouTubePlaybackTrust | undefined> {
  let snapshot: Promise<YouTubePlaybackTrust | undefined> | undefined
  return () => snapshot ??= loadTrust(userData, configDir)
}

async function loadTrust(userData: string, configDir: string | null): Promise<YouTubePlaybackTrust | undefined> {
  const source = join(userData, 'youtube-ca.crt')
  try {
    const stat = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!stat) return undefined
    if (!configDir || !stat.isFile() || stat.size > 64 * 1024 || !(await verifyAndHardenExistingPrivateFile(source))) throw new Error()
    const data = await readFile(source)
    const pem = data.toString('ascii').trim()
    const cert = new X509Certificate(data)
    if (!cert.ca || (!data.equals(cert.raw) && !/^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----$/.test(pem))) throw new Error()
    const ca = [...getCACertificates('default'), cert.toString()].join('\n')
    const id = createHash('sha256').update(ca).digest('hex')
    const file = join(configDir, 'youtube-roots.pem')
    const temporary = join(configDir, `youtube-roots-${randomUUID()}.tmp`)
    await verifyPrivateTargetForReplace(file)
    await writePrivateFileAtomic(temporary, ca)
    try { await rename(temporary, file) }
    finally { await rm(temporary, { force: true }) }
    return { ca, id, file }
  } catch {
    throw new StreamFailureError({ stage: 'connect', code: 'tls-certificate', message: '无法加载 youtube-ca.crt，请检查证书格式和文件权限后重启应用' })
  }
}
