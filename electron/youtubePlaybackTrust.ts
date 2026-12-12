import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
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

const MAX_CERT_BYTES = 64 * 1024

async function readCertificate(file: string): Promise<X509Certificate> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_CERT_BYTES) throw new Error('Invalid certificate size')
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length !== stat.size) throw new Error('Certificate changed while reading')
    const data = buffer.subarray(0, length)
    const cert = new X509Certificate(data)
    if (!cert.ca || (!data.equals(cert.raw) && !/^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----$/.test(data.toString('utf8').trim()))) {
      throw new Error('Expected a single public CA certificate')
    }
    return cert
  } finally { await handle.close() }
}

async function replacePrivateFile(file: string, content: string): Promise<void> {
  await verifyPrivateTargetForReplace(file)
  const temporary = file + '.' + randomUUID() + '.tmp'
  await writePrivateFileAtomic(temporary, content)
  try { await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}

export async function configuredYouTubeCertificate(userData: string): Promise<X509Certificate | undefined> {
  const file = join(userData, 'youtube-ca.crt')
  // A profile without a CA keeps default trust even if its location cannot host private files.
  try { await lstat(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return await verifyAndHardenExistingPrivateFile(file) ? readCertificate(file) : undefined
}

export async function importYouTubeCertificate(userData: string, selectedPath: string): Promise<X509Certificate> {
  const cert = await readCertificate(selectedPath)
  await replacePrivateFile(join(userData, 'youtube-ca.crt'), cert.toString())
  return cert
}

export async function removeYouTubeCertificate(userData: string): Promise<void> {
  const file = join(userData, 'youtube-ca.crt')
  await verifyPrivateTargetForReplace(file)
  await rm(file, { force: true })
}

async function loadTrust(userData: string, configDir: string | null): Promise<YouTubePlaybackTrust | undefined> {
  try {
    const cert = await configuredYouTubeCertificate(userData)
    if (!cert) return undefined
    if (!configDir) throw new Error('Missing private configuration directory')
    const ca = [...getCACertificates('default'), cert.toString()].join('\n')
    const id = createHash('sha256').update(ca).digest('hex')
    const file = join(configDir, 'youtube-roots.pem')
    await replacePrivateFile(file, ca)
    return { ca, id, file }
  } catch {
    throw new StreamFailureError({ stage: 'connect', code: 'tls-certificate', message: '无法加载 YouTube CA 证书，请在设置中重新选择后重启应用' })
  }
}
