import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import type { ChildProcess, SpawnOptions, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetworkContext, NetworkRoute } from '../server/networkPolicy'
import { locateYouTubePotProvider, type ToolContext } from './toolLocator'
import { prepareScriptOnlyPotPlugin, readScriptOnlyPluginZip } from './potPlugin'
import { verifyPrivateFilePermissions } from './privateStorage'
import { cleanupStaleYtDlpConfigs, YtDlpRunner } from './ytdlp'
import youtubeFixture from '../server/platforms/fixtures/youtube-live.json'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'

vi.mock('./toolLocator', async actual => ({ ...await actual<object>(), locateTool: vi.fn(async () => '/fixture/yt-dlp.exe'),
  locateYouTubePotProvider: vi.fn(async () => undefined) }))
vi.mock('./potPlugin', async actual => ({ ...await actual<object>(), prepareScriptOnlyPotPlugin: vi.fn() }))

const runners: YtDlpRunner[] = []
const tempDirs: string[] = []
beforeEach(() => {
  vi.mocked(locateYouTubePotProvider).mockReset().mockResolvedValue(undefined)
  vi.mocked(prepareScriptOnlyPotPlugin).mockReset().mockResolvedValue({ pluginDir: '/fixture/script-only', dispose: async () => {} })
})
afterEach(async () => {
  await Promise.all(runners.splice(0).map(runner => runner.dispose()))
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const inherited: NodeJS.ProcessEnv = {
  PATH: 'fixture-path', NODE_OPTIONS: '--trace-warnings',
  FORCE_COLOR: '1', NO_COLOR: '1',
  http_proxy: 'http://inherited.invalid:1001', HTTP_PROXY: 'http://inherited.invalid:1002',
  https_proxy: 'http://inherited.invalid:1003', HTTPS_PROXY: 'http://inherited.invalid:1004',
  all_proxy: 'socks5://inherited.invalid:1005', ALL_PROXY: 'socks5://inherited.invalid:1006',
  no_proxy: '*', NO_PROXY: '*', Http_Proxy: 'http://inherited.invalid:1007',
}
function harness(cookiePath?: string, overrides: { toolContext?: ToolContext; privateStorage?: ConstructorParameters<typeof YtDlpRunner>[0]['privateStorage'] } = {}) {
  const launches: { file: string; args: string[]; options: SpawnOptions; child: ChildProcess }[] = []
  const launch = ((file: string, args: string[], options: SpawnOptions) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
    launches.push({ file, args, options, child })
    return child
  }) as unknown as typeof spawn
  const env = { ...inherited }
  const runner = new YtDlpRunner({ electronPath: '/fixture/electron.exe', networkRuntimePath: path.resolve('.runtime-cache/codex-network-impl-20261030-implementation/network-runtime.cjs'),
    env, spawn: launch, killTree: async child => { child.emit('close', 1) },
    cookies: { withTemporaryCookies: async (_platform, callback) => callback(cookiePath) }, timeoutMs: 2000, ...overrides })
  runners.push(runner)
  const finish = () => {
    for (const { child } of launches) {
      child.stdout!.emit('data', Buffer.from(JSON.stringify({ metadata: { id: 'abcdefghijk', is_live: true }, formats: youtubeFixture.formats })))
      child.emit('close', 0)
    }
  }
  return { runner, launches, finish, env }
}

describe('explicit yt-dlp and provider route ownership', () => {
  it('uses the YouTube CA bundle in the extractor and its JS runtime with certificate checks enabled', async () => {
    const h = harness()
    const file = path.join(os.tmpdir(), 'youtube-roots.pem')
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK,
      youtubeTrust: async () => ({ file, ca: 'fixture', id: 'fixture' }),
    })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    const { args, options } = h.launches[0]!
    expect(args[args.indexOf('--compat-options') + 1]).toBe('no-certifi')
    expect(args).not.toContain('--no-check-certificates')
    expect(options.env).toMatchObject({ SSL_CERT_FILE: file, NODE_EXTRA_CA_CERTS: file })
    h.finish(); await pending
  })

  it('honors explicit source trust for a logged-in extraction', async () => {
    const h = harness('/fixture/private-cookies.txt')
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'direct' }), media: { ...DEFAULT_MEDIA_NETWORK, sourceRules: [
        { origin: 'https://www.youtube.com', headers: {}, verifyTls: false, verifyProxyTls: false },
      ] },
    })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    expect(h.launches[0]!.args).toContain('--no-check-certificates')
    h.finish(); await pending
  })
  it.each([undefined, '/fixture/private-cookies.txt'])('applies playback freedom to extraction while keeping credentialed TLS verified: %s', async cookiePath => {
    const h = harness(cookiePath)
    const owner = new AbortController()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK, signal: owner.signal,
    }).catch(error => error)
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    const args = h.launches[0]!.args
    expect(args.includes('--no-check-certificates')).toBe(!cookiePath)
    expect(args[args.indexOf('--socket-timeout') + 1]).toBe('20')
    expect(args[args.indexOf('--retries') + 1]).toBe('2')
    expect(args[args.indexOf('--extractor-retries') + 1]).toBe('2')
    expect((h.launches[0]!.options.env ?? {}).NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined()
    owner.abort()
    expect(await pending).toBeInstanceOf(Error)
    expect(h.launches[0]!.child.listenerCount('close')).toBe(0)
  })
  it('keeps explicit startupTimeoutMs: 0 unlimited instead of capping extraction at 120 seconds', async () => {
    vi.useFakeTimers()
    try {
      const launches: { child: ChildProcess }[] = []
      const launch = (() => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        launches.push({ child })
        return child
      }) as unknown as typeof spawn
      const killTree = vi.fn(async (child: ChildProcess) => { child.emit('close', 1) })
      const runner = new YtDlpRunner({
        electronPath: '/fixture/electron.exe',
        networkRuntimePath: path.resolve('.runtime-cache/codex-network-impl-20261030-implementation/network-runtime.cjs'),
        env: { ...inherited },
        spawn: launch,
        killTree,
        cookies: { withTemporaryCookies: async (_platform, callback) => callback(undefined) },
      })
      runners.push(runner)
      const pending = runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
        route: async () => ({ kind: 'direct' }),
        media: { ...DEFAULT_MEDIA_NETWORK, startupTimeoutMs: 0 },
      })
      await vi.waitFor(() => expect(launches).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(180_000)
      expect(killTree).not.toHaveBeenCalled()
      launches[0]!.child.stdout!.emit('data', Buffer.from(JSON.stringify({ metadata: { id: 'abcdefghijk', is_live: true }, formats: youtubeFixture.formats })))
      launches[0]!.child.emit('close', 0)
      await expect(pending).resolves.toMatchObject({ id: 'abcdefghijk' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels immediately when signal aborts while network.route() is still pending', async () => {
    const h = harness()
    const abort = new AbortController()
    let releaseRoute!: () => void
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: () => new Promise<NetworkRoute>(resolve => { releaseRoute = () => resolve({ kind: 'direct' }) }),
      signal: abort.signal,
    })
    await Promise.resolve()
    abort.abort()
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
    expect(h.launches).toHaveLength(0)
    releaseRoute()
  })
  it.each([
    ['DIRECT', { kind: 'direct' }, '', false],
    ['HTTP-plain', { kind: 'http', proxyUrl: 'http://127.0.0.1:3128' }, 'http://127.0.0.1:3128', false],
    ['SOCKS5-plain', { kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080' }, 'socks5h://127.0.0.1:1080', false],
    ['HTTP-credentialed', { kind: 'http', proxyUrl: 'http://fixture-user:fixture-password@127.0.0.1:3128' }, 'http://fixture-user:fixture-password@127.0.0.1:3128', true],
    ['SOCKS5-credentialed', { kind: 'socks5', proxyUrl: 'socks5://fixture-user:fixture-password@127.0.0.1:1080' }, 'socks5h://fixture-user:fixture-password@127.0.0.1:1080', true],
  ] as const)('passes %s explicitly (keeping credentials off argv) and removes inherited proxy variables', async (_label, selected, expected, credentialed) => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), 'ytdlp-conf-'))
    tempDirs.push(configDir)
    const h = harness(undefined, { toolContext: { ytdlpConfigDir: configDir } })
    const route = vi.fn(async (): Promise<NetworkRoute> => selected)
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, { route })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1), { timeout: 10_000 })
    const { args, options } = h.launches[0]!
    let configFile: string | undefined
    if (credentialed) {
      expect(args[0]).toBe('--config-locations')
      configFile = args[1]!
      expect(path.dirname(configFile)).toBe(configDir)
      expect(args.join(' ')).not.toMatch(/fixture-user|fixture-password|--proxy/)
      expect(await readFile(configFile, 'utf8')).toBe(`--proxy '${expected}'\n`)
      await expect(verifyPrivateFilePermissions(configFile)).resolves.toBeUndefined()
    } else {
      expect(args.slice(0, 2)).toEqual(['--proxy', expected])
      expect(args.filter(value => value === '--proxy')).toHaveLength(1)
    }
    expect(route).toHaveBeenCalledExactlyOnceWith('https://www.youtube.com/watch?v=abcdefghijk')
    const env = options.env!
    expect(env.PATH).toBe('fixture-path')
    expect(env.FORCE_COLOR).toBeUndefined()
    expect(env.NO_COLOR).toBe('1')
    expect(env.NODE_OPTIONS).toMatch(/^--require="/)
    expect(env.NODE_OPTIONS).not.toContain('--trace-warnings')
    expect(options).toMatchObject({ shell: false, windowsHide: true })
    const proxyKeys = Object.keys(env).filter(name => /^(http|https|all|no)_proxy$/i.test(name))
    expect(proxyKeys.sort()).toEqual(expected ? ['ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY'] : [])
    if (expected) for (const name of proxyKeys) expect(env[name]).toBe(expected)
    expect(JSON.stringify(env)).not.toContain('inherited.invalid')
    expect(h.env).toEqual(inherited)
    h.finish(); await pending
    if (configFile) expect(existsSync(configFile)).toBe(false)
  }, 20_000)

  it('fails closed when ytdlpConfigDir is null or private storage refuses, normalizes C1 proxy chars, and cleans up fallback dirs', async () => {
    // Explicit null configDir must fail closed without spawning or falling back to os.tmpdir().
    const nullHarness = harness(undefined, { toolContext: { ytdlpConfigDir: null } })
    await expect(nullHarness.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'http://alice:secret@127.0.0.1:7890' }),
    })).rejects.toMatchObject({ code: 'spawn-failed' })
    expect(nullHarness.launches).toHaveLength(0)

    // ACL/storage failure must also fail closed without spawning.
    const aclFail = harness(undefined, {
      toolContext: { ytdlpConfigDir: path.join(os.tmpdir(), 'unused-dir') },
      privateStorage: { ensureDirectory: async () => { throw new Error('acl denied') } },
    })
    await expect(aclFail.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'http://alice:secret@127.0.0.1:7890' }),
    })).rejects.toMatchObject({ code: 'spawn-failed' })
    expect(aclFail.launches).toHaveLength(0)

    // Omitted ytdlpConfigDir creates a private fallback temp dir, normalizes \u0085 to %C2%85, keeps TLS strict on credentialed HTTPS proxy, and removes the dir on dispose().
    const fallbackHarness = harness(undefined)
    const pending = fallbackHarness.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'https://alice:p\u0085s@127.0.0.1:8443' }),
      media: {
        ...DEFAULT_MEDIA_NETWORK,
        verifyTls: false,
        verifyProxyTls: false,
        sourceRules: [{ origin: 'https://www.youtube.com', headers: {}, verifyTls: false, verifyProxyTls: false }],
      },
    })
    await vi.waitFor(() => expect(fallbackHarness.launches).toHaveLength(1), { timeout: 10_000 })
    const launchArgs = fallbackHarness.launches[0]!.args
    expect(launchArgs).not.toContain('--no-check-certificates')
    expect(launchArgs[0]).toBe('--config-locations')
    const tempConf = launchArgs[1]!
    const tempDir = path.dirname(tempConf)
    expect(await readFile(tempConf, 'utf8')).toBe("--proxy 'https://alice:p%C2%85s@127.0.0.1:8443/'\n")
    fallbackHarness.finish()
    await pending
    expect(existsSync(tempConf)).toBe(false)
    await fallbackHarness.runner.dispose()
    expect(existsSync(tempDir)).toBe(false)

    // cleanupStaleYtDlpConfigs deletes only fy1sync-ytdlp-*.conf regular files.
    const staleDir = await mkdtemp(path.join(os.tmpdir(), 'ytdlp-stale-'))
    tempDirs.push(staleDir)
    await writeFile(path.join(staleDir, 'fy1sync-ytdlp-old.conf'), '--proxy http://127.0.0.1:7890\n')
    await writeFile(path.join(staleDir, 'keep.txt'), 'keep')
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'ytdlp-outside-'))
    tempDirs.push(outsideDir)
    await symlink(outsideDir, path.join(staleDir, 'fy1sync-ytdlp-link.conf'), process.platform === 'win32' ? 'junction' : 'dir')
    await cleanupStaleYtDlpConfigs(staleDir)
    expect((await readdir(staleDir)).sort()).toEqual(['fy1sync-ytdlp-link.conf', 'keep.txt'])
  }, 20_000)

  it.each([
    { kind: 'direct' as const },
    { kind: 'http' as const, proxyUrl: 'http://127.0.0.1:3128' },
  ])('freezes one %j decision for combined extraction and its compatibility retry', async selected => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue({ pluginDir: '/fixture/plugin', serverHome: '/fixture/provider' })
    const h = harness()
    const route = vi.fn(async (): Promise<NetworkRoute> => selected)
    const network: NetworkContext = { route }
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', true, network)
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    h.finish()
    await vi.waitFor(() => expect(h.launches).toHaveLength(2))
    const expected = selected.kind === 'http' ? selected.proxyUrl : ''
    expect(h.launches.some(item => item.args.includes('--plugin-dirs'))).toBe(true)
    expect(h.launches.every(item => item.args.includes('--plugin-dirs'))).toBe(true)
    for (const item of h.launches) {
      expect(item.args.slice(0, 2)).toEqual(['--proxy', expected])
      expect(item.options.env!.HTTP_PROXY ?? '').toBe(expected)
      expect(item.options.env!.HTTPS_PROXY ?? '').toBe(expected)
      expect(item.options.env!.ALL_PROXY ?? '').toBe(expected)
      expect(item.options.env!.NO_PROXY).toBeUndefined()
      expect(item.options.env!.no_proxy).toBeUndefined()
      expect(item.options.env!.ELECTRON_RUN_AS_NODE).toBe('1')
    }
    expect(h.launches[0]!.options.env).toEqual(h.launches[1]!.options.env)
    expect(route).toHaveBeenCalledTimes(1)
    h.finish(); await pending
  })

  it('keeps anonymous Huya extractor retries on the supplied acquisition route too', async () => {
    const h = harness()
    const selected = 'http://127.0.0.1:3128'
    const pending = h.runner.resolve('https://www.huya.com/123456', false, { route: async () => ({ kind: 'http', proxyUrl: selected }) })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    expect(h.launches[0]!.args.slice(0, 2)).toEqual(['--proxy', selected])
    expect(h.launches[0]!.options.env!.HTTP_PROXY).toBe(selected)
    expect(locateYouTubePotProvider).not.toHaveBeenCalled()
    h.finish(); await pending
  })

  it('does not turn an unsupported system proxy into an implicit DIRECT route', async () => {
    const h = harness()
    await expect(h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'unsupported', reason: 'socks4-unsupported' }),
    })).rejects.toMatchObject({ failure: { stage: 'proxy', code: 'proxy-type-unsupported' } })
    expect(h.launches).toEqual([])
  })
  it('skips an unsupported PAC item only when the system explicitly supplied a later route', async () => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'unsupported', reason: 'socks4-unsupported', alternatives: [{ kind: 'direct' }] }),
    })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    expect(h.launches[0]!.args.slice(0, 2)).toEqual(['--proxy', ''])
    h.finish(); await pending
  })

  it('tries only the next declared PAC route after a confirmed proxy connection failure', async () => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, { route: async () => ({
      kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080', alternatives: [{ kind: 'http', proxyUrl: 'http://127.0.0.1:3128' }, { kind: 'direct' }],
    }) })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    h.launches[0]!.child.stderr!.emit('data', Buffer.from('Unable to connect to proxy: Connection refused PRIVATE'))
    h.launches[0]!.child.emit('close', 1)
    await vi.waitFor(() => expect(h.launches).toHaveLength(2))
    expect(h.launches.map(item => item.args.slice(0, 2))).toEqual([
      ['--proxy', 'socks5h://127.0.0.1:1080'], ['--proxy', 'http://127.0.0.1:3128'],
    ])
    h.finish(); await pending
    expect(h.launches).toHaveLength(2)
  })

  it('does not repeat a broken proxy during provider recovery before trying the next PAC route', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue({ pluginDir: '/fixture/plugin', serverHome: '/fixture/provider' })
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', true, { route: async () => ({
      kind: 'http', proxyUrl: 'http://127.0.0.1:3128', alternatives: [{ kind: 'direct' }],
    }) })
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    h.launches[0]!.child.stderr!.emit('data', Buffer.from('Unable to connect to proxy: Connection refused'))
    h.launches[0]!.child.emit('close', 1)
    await vi.waitFor(() => expect(h.launches).toHaveLength(2))
    expect(h.launches.map(item => item.args.slice(0, 2))).toEqual([
      ['--proxy', 'http://127.0.0.1:3128'], ['--proxy', ''],
    ])
    h.finish()
    await vi.waitFor(() => expect(h.launches).toHaveLength(3))
    h.finish()
    await pending
    expect(h.launches.filter(item => item.args[1] !== '')).toHaveLength(1)
  })

  it.each(['HTTP Error 403: Forbidden', 'Sign in to confirm you are not a bot', 'certificate verify failed', 'Proxy authentication failed: 407'])(
    'keeps the selected route for an upstream or authentication failure: %s', async text => {
      const h = harness()
      const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, { route: async () => ({
        kind: 'socks5', proxyUrl: 'socks5://127.0.0.1:1080', alternatives: [{ kind: 'direct' }],
      }) }).catch(error => error)
      await vi.waitFor(() => expect(h.launches).toHaveLength(1))
      h.launches[0]!.child.stderr!.emit('data', Buffer.from(text))
      h.launches[0]!.child.emit('close', 1)
      const error = await pending
      expect(error).toBeInstanceOf(Error)
      expect(h.launches).toHaveLength(1)
    })

  it('attributes an explicitly proxied extraction connection refusal to the proxy', async () => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:3128' }),
    }).catch(error => error)
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    h.launches[0]!.child.stderr!.emit('data', Buffer.from('Unable to download webpage: Connection refused https://fixture.invalid/?token=PRIVATE Cookie=PRIVATE'))
    h.launches[0]!.child.emit('close', 1)
    const error = await pending
    expect(error).toMatchObject({ failure: { stage: 'proxy', code: 'proxy-unreachable' } })
    expect(JSON.stringify(error)).not.toContain('PRIVATE')
    expect(error).toMatchObject({ failure: { detail: { message: expect.any(String) } } })
  })

  it.each([
    ['HTTP Error 403: Forbidden', 'http', 'http-403'],
    ['HTTP Error 407: Proxy Authentication Required', 'proxy', 'proxy-rejected'],
    ['WARNING: [youtube] abcdefghijk: PO Token required\nERROR: Unable to download webpage: HTTP Error 429: Too Many Requests', 'http', 'http-429'],
    ['certificate verify failed', 'connect', 'tls-certificate'],
  ])('preserves target HTTP or certificate failure through the selected proxy: %s', async (text, stage, code) => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:3128' }),
    }).catch(error => error)
    await vi.waitFor(() => expect(h.launches).toHaveLength(1))
    h.launches[0]!.child.stderr!.emit('data', Buffer.from(`${text} https://fixture.invalid/?token=PRIVATE Cookie=PRIVATE`))
    h.launches[0]!.child.emit('close', 1)
    const error = await pending
    expect(error).toMatchObject({ failure: { stage, code } })
    expect(JSON.stringify(error)).not.toContain('PRIVATE')
    expect(error).toMatchObject({ failure: { detail: { message: expect.any(String) } } })
  })
})

describe('bundled provider proxy compatibility', () => {
  const plugin = path.resolve('.packaging/tools/provider/plugin/bgutil-ytdlp-pot-provider.zip')
  const server = path.resolve('.packaging/tools/provider/server/build')
  it.skipIf(!existsSync(plugin) || !existsSync(path.join(server, 'session_manager.js')))(
    'forwards request_proxy to the one-shot script and keeps DIRECT free of environment fallback', async () => {
      const archive = readScriptOnlyPluginZip(await readFile(plugin))
      const script = archive.get('yt_dlp_plugins/extractor/getpot_bgutil_script.py')!.toString('utf8')
      expect(script).toMatch(/if proxy := request\.request_proxy:\s+command_args\.extend\(\['-p', proxy\]\)/)
      expect(script).toMatch(/def _jsrt_envs\(self\) -> dict:\s+return os\.environ\.copy\(\)/)
      expect(script).toMatch(/command_args, env=self\._jsrt_envs\(\)/)
      const once = await readFile(path.join(server, 'generate_once.js'), 'utf8')
      expect(once).toContain('.option("-p, --proxy <proxy-all>")')
      expect(once).toContain('const proxy = options.proxy || "";')
      expect(once).toContain('generatePoToken(contentBinding, proxy,')
      const manager = await readFile(path.join(server, 'session_manager.js'), 'utf8')
      expect(manager).toMatch(/if \(proxy\)\s*\{\s*pxySpec\.proxy = proxy;/)
      expect(manager).toMatch(/process\.env\.HTTPS_PROXY\s*\|\|\s*process\.env\.HTTP_PROXY\s*\|\|\s*process\.env\.ALL_PROXY/)
      expect(manager).toContain('getProxyForUrl: () => pxyStr')
      expect(manager).toContain('proxy: false')
      expect(manager).toContain('rejectUnauthorized: !disableTlsVerification')
    })
})
