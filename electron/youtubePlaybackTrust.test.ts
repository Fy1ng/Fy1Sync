import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates } from 'node:tls'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '../server/networkTls.testFixture'
import { configuredYouTubeCertificate, importYouTubeCertificate, removeYouTubeCertificate, youtubePlaybackTrust } from './youtubePlaybackTrust'

let dir: string
let config: string
beforeEach(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), 'fy1sync-youtube-trust-'))
  config = join(dir, 'ytdlp-config')
  await mkdir(config, { mode: 0o700 })
})
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

it('leaves default trust untouched without an explicit certificate', async () => {
  expect(await youtubePlaybackTrust(dir, null)()).toBeUndefined()
})

it.each([['PEM', TEST_TLS_CERT], ['DER', new X509Certificate(TEST_TLS_CERT).raw]] as const)(
  'adds a %s root to the default roots and shares the resulting bundle', async (_name, input) => {
    await writeFile(join(dir, 'youtube-ca.crt'), input, { mode: 0o600 })
    const load = youtubePlaybackTrust(dir, config)
    const [first, second] = await Promise.all([load(), load()])
    expect(first).toBe(second)
    expect(first!.ca).toContain(getCACertificates('default')[0]!.trim())
    expect(first!.ca).toContain(TEST_TLS_CERT.trim())
    expect(await readFile(first!.file, 'utf8')).toBe(first!.ca)
  })

it.each(['invalid', TEST_TLS_CERT + '\n' + TEST_TLS_KEY])('rejects invalid trust material', async input => {
  await writeFile(join(dir, 'youtube-ca.crt'), input, { mode: 0o600 })
  await expect(youtubePlaybackTrust(dir, config)()).rejects.toMatchObject({ failure: { code: 'tls-certificate' } })
})

it('imports a DER CA, keeps it after an invalid replacement, and removes it for the next run', async () => {
  const external = join(config, 'exported.cer')
  const cert = new X509Certificate(TEST_TLS_CERT)
  await writeFile(external, cert.raw)
  await importYouTubeCertificate(dir, external)
  expect((await configuredYouTubeCertificate(dir))?.fingerprint256).toBe(cert.fingerprint256)
  const currentRun = youtubePlaybackTrust(dir, config)
  expect((await currentRun())?.ca).toContain(TEST_TLS_CERT.trim())

  for (const invalid of [TEST_TLS_KEY, TEST_TLS_CERT + TEST_TLS_CERT, Buffer.alloc(65537)]) {
    await writeFile(external, invalid)
    await expect(importYouTubeCertificate(dir, external)).rejects.toThrow()
    expect((await configuredYouTubeCertificate(dir))?.fingerprint256).toBe(cert.fingerprint256)
  }

  await removeYouTubeCertificate(dir)
  expect(await configuredYouTubeCertificate(dir)).toBeUndefined()
  expect(await youtubePlaybackTrust(dir, config)()).toBeUndefined()
  expect((await currentRun())?.ca).toContain(TEST_TLS_CERT.trim())
  expect(await readFile(external)).toHaveLength(65537)
})
