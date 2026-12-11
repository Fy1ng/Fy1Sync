import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates } from 'node:tls'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TEST_TLS_CERT, TEST_TLS_KEY } from '../server/networkTls.testFixture'
import { youtubePlaybackTrust } from './youtubePlaybackTrust'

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
