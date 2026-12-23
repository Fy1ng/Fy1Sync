import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyYtDlpGenericTarget, GENERIC_METADATA_TEMPLATE, getYouTubeExtractionBinding, YOUTUBE_METADATA_TEMPLATE, youtubeSingleRouteDigest, YtDlpRunner, type YtDlpDiagnostic } from './ytdlp'
import { createDirectIpv4Controller } from '../server/directIpv4Probe'
import { createSystemCaController } from '../server/systemCa'
import { CookieStore } from './cookies'
import { locateYouTubePotProvider } from './toolLocator'
import adaptiveFixture from '../server/platforms/fixtures/youtube-adaptive-live.json'
import { prepareScriptOnlyPotPlugin } from './potPlugin'
import { youtubeAdaptiveFormats, youtubeFormats, youtubeSeparatedHlsFormats } from '../server/platforms/youtubeHelpers'
import { DEFAULT_MEDIA_NETWORK } from '../server/mediaNetworkOptions'

vi.mock('./toolLocator', async (actual) => ({ ...await actual<object>(), locateTool: vi.fn(async () => '/tools/yt-dlp.exe'), locateYouTubePotProvider: vi.fn(async () => undefined) }))
vi.mock('./potPlugin', () => ({ prepareScriptOnlyPotPlugin: vi.fn() }))
const pluginCleanup = vi.fn(async () => {})
beforeEach(() => {
  vi.mocked(locateYouTubePotProvider).mockReset().mockResolvedValue(undefined)
  vi.mocked(prepareScriptOnlyPotPlugin).mockReset().mockResolvedValue({ pluginDir: '/private/script-only', dispose: pluginCleanup })
  pluginCleanup.mockClear()
})
afterEach(() => vi.useRealTimers())

function harness(diagnostic?: (event: YtDlpDiagnostic) => void) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
  const launch = vi.fn(() => child) as unknown as typeof spawn
  const cleanup = vi.fn()
  const cookies = { withTemporaryCookies: vi.fn(async (_platform, callback) => {
    try { return await callback('/private/copy.txt') } finally { cleanup() }
  }) }
  const killTree = vi.fn(async () => { child.emit('close', 1) })
  const runner = new YtDlpRunner({ electronPath: '/electron.exe', networkRuntimePath: '/application/runtime/network-runtime.cjs', cookies, spawn: launch,
    toolContext: { providerCacheHome: '/private/provider-cache' },
    env: { PATH: 'kept', EXAMPLE: 'unchanged' }, timeoutMs: 100, killTree, diagnostic })
  return { child, launch, cleanup, cookies, runner, killTree }
}

function metadataOutput(info: Record<string, unknown>): Buffer {
  const { formats = [], ...metadata } = info
  return Buffer.from(JSON.stringify({ metadata, formats }))
}

describe('isolated yt-dlp execution', () => {
  it.each([true, false])('extracts canonical Huya rooms anonymously without YouTube state, adaptive=%s', async adaptive => {
    vi.mocked(locateYouTubePotProvider).mockRejectedValue(new Error('YouTube provider must not be inspected'))
    const events: YtDlpDiagnostic[] = []
    const h = harness(event => events.push(event))
    h.cookies.withTemporaryCookies.mockRejectedValue(new Error('YouTube cookies must not be read'))
    const url = 'https://www.huya.com/123456'
    const pending = h.runner.resolve(url, adaptive)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    const [executable, args, options] = vi.mocked(h.launch).mock.calls[0]!
    expect(executable).toBe('/tools/yt-dlp.exe')
    expect(args).toEqual([
      '--proxy', '', '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress',
      '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1',
      '--no-plugin-dirs', '--no-js-runtimes', '--no-remote-components',
      '--skip-download', '--print', YOUTUBE_METADATA_TEMPLATE, '--', url,
    ])
    expect(options).toMatchObject({ shell: false, windowsHide: true })
    expect(h.cookies.withTemporaryCookies).not.toHaveBeenCalled()
    expect(locateYouTubePotProvider).not.toHaveBeenCalled()
    expect(prepareScriptOnlyPotPlugin).not.toHaveBeenCalled()
    const metadata = { id: '123456', is_live: true, live_status: 'is_live', formats: [
      { format_id: 'TX-8000', protocol: 'https', vcodec: 'h264', ext: 'flv', url: 'https://example.flv.huya.com/live.flv?wsSecret=PRIVATE&ratio=8000' },
    ] }
    h.child.stdout!.emit('data', metadataOutput(metadata))
    h.child.emit('close', 0)
    expect(await pending).toEqual(metadata)
    expect(events).toContainEqual(expect.objectContaining({ stage: 'huya', status: 'resolved', adaptiveHeights: [] }))
    expect(events.some(event => event.stage === 'provider')).toBe(false)
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|wsSecret|https:\/\/|Cookie/)
    expect(h.cleanup).not.toHaveBeenCalled()
  })

  it.each([
    ['HTTP Error 403: Forbidden', '服务器返回 HTTP 403'],
    ['Room is not currently live', '虎牙房间当前未开播'],
    ['Unable to download room', '虎牙取流失败，请检查直播状态和网络'],
  ])('returns only a static Huya error after %s', async (stderr, message) => {
    const events: YtDlpDiagnostic[] = []
    const h = harness(event => events.push(event))
    const pending = h.runner.resolve('https://www.huya.com/123456')
    const rejected = expect(pending).rejects.toThrow(message)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from(`${stderr}: https://signed.huya.com/live.flv?wsSecret=PRIVATE Cookie=SECRET`))
    h.child.emit('close', 1)
    await rejected
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|SECRET|signed\.huya|Cookie|wsSecret/)
    expect(h.cookies.withTemporaryCookies).not.toHaveBeenCalled()
    expect(locateYouTubePotProvider).not.toHaveBeenCalled()
    expect(prepareScriptOnlyPotPlugin).not.toHaveBeenCalled()
  })

  it('retains the bounded timeout and child termination for anonymous Huya extraction', async () => {
    vi.useFakeTimers()
    const h = harness()
    const pending = h.runner.resolve('https://www.huya.com/123456')
    const rejected = expect(pending).rejects.toThrow(/^yt-dlp 超时或已取消$/)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(200)
    await rejected
    expect(h.killTree).toHaveBeenCalledExactlyOnceWith(h.child)
    expect(h.cookies.withTemporaryCookies).not.toHaveBeenCalled()
  })

  it('emits only fixed classifications and numeric format data to optional diagnostics', async () => {
    const events: YtDlpDiagnostic[] = []
    const h = harness(event => events.push(event))
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from('bgutil PO token unavailable: https://signed.invalid/?token=PRIVATE Cookie=SECRET C:/private/location'))
    h.child.stdout!.emit('data', metadataOutput(adaptiveFixture))
    h.child.emit('close', 0)
    await pending
    expect(events).toContainEqual(expect.objectContaining({ stage: 'hls', warnings: ['token-provider'] }))
    expect(events).toContainEqual(expect.objectContaining({ heights: expect.arrayContaining([1440]), adaptiveHeights: expect.arrayContaining([1440]) }))
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|SECRET|https:\/\/|googlevideo|Cookie|location/)
  })
  it('uses argument arrays, a temporary cookie path and child-only Electron Node mode', async () => {
    const h = harness()
    const inherited = process.env.ELECTRON_RUN_AS_NODE
    const inheritedCache = process.env.XDG_CACHE_HOME
    const inheritedNodeOptions = process.env.NODE_OPTIONS
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    const [executable, args, options] = vi.mocked(h.launch).mock.calls[0]!
    expect(executable).toBe('/tools/yt-dlp.exe')
    expect(args).toEqual(expect.arrayContaining(['--print', YOUTUBE_METADATA_TEMPLATE, '--cookies', '/private/copy.txt', '--js-runtimes', 'node:/electron.exe', '--ignore-config', '--no-remote-components']))
    expect(options).toMatchObject({ shell: false, env: { ELECTRON_RUN_AS_NODE: '1', XDG_CACHE_HOME: '/private/provider-cache', PATH: 'kept', NODE_OPTIONS: '--require="/application/runtime/network-runtime.cjs"' } })
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe(inherited)
    expect(process.env.XDG_CACHE_HOME).toBe(inheritedCache)
    expect(process.env.NODE_OPTIONS).toBe(inheritedNodeOptions)
    h.child.stdout!.emit('data', metadataOutput({ is_live: true }))
    h.child.emit('close', 0)
    expect(await pending).toEqual({ is_live: true, formats: [] })
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it('classifies authentication without exposing stderr or cookie values', async () => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    const rejected = expect(pending).rejects.toThrow(/^YouTube sign in required$/)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from('sign in required Cookie=PRIVATE https://secret.invalid/?token=PRIVATE'))
    h.child.emit('close', 1)
    await rejected
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it.each([
    ['Sign in to confirm your age. This video may be inappropriate', 'YouTube age restricted'],
    ['This video is not available in your country', 'YouTube geo restricted'],
    ['Join this channel to get access to members-only content', 'YouTube members only'],
    ['Private video. Sign in if you have been granted access', 'YouTube private video'],
    ['WARNING: [youtube] RaTTf_zsK1s: Unable to download webpage: HTTP Error 429: Too Many Requests\nERROR: [youtube] RaTTf_zsK1s: Sign in to confirm you\u2019re not a bot.', 'YouTube bot check'],
  ])('labels %s as "%s" without the extractor text', async (stderr, label) => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    const rejected = expect(pending).rejects.toThrow(new RegExp(`^${label}$`))
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from(stderr))
    h.child.emit('close', 1)
    await rejected
  })

  it('kills the whole runtime tree and finishes cookie cleanup during disposal', async () => {
    const h = harness()
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    const rejected = expect(pending).rejects.toThrow('取消')
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    await h.runner.dispose()
    await rejected
    expect(h.killTree).toHaveBeenCalledWith(h.child)
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it('caps UTF-8 bytes and terminates once when overflow, timeout and disposal overlap', async () => {
    vi.useFakeTimers()
    const events: YtDlpDiagnostic[] = []
    const h = harness(event => events.push(event))
    let completeKill!: () => void
    h.killTree.mockImplementation(() => new Promise<void>(resolve => {
      completeKill = () => { h.child.emit('close', 1); resolve() }
    }))
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    const rejected = expect(pending).rejects.toThrow(/^yt-dlp 媒体信息超过大小限制$/)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    // This is 17 MiB of UTF-8 data but only 11 MiB of JavaScript characters.
    h.child.stdout!.emit('data', Buffer.from('汉'.repeat(3 * 1_048_576)))
    h.child.stdout!.emit('data', Buffer.alloc(8 * 1_048_576, 'a'))
    for (let i = 0; i < 20; i++) h.child.stdout!.emit('data', Buffer.from('PRIVATE'))
    await vi.advanceTimersByTimeAsync(200)
    const disposal = h.runner.dispose()
    expect(h.killTree).toHaveBeenCalledExactlyOnceWith(h.child)
    completeKill()
    await disposal
    await rejected
    expect(h.cleanup).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({ stage: 'hls', stopped: true, stopReason: 'output-limit' }))
    expect(JSON.stringify(events)).not.toContain('PRIVATE')
  })

  it('keeps a timeout distinct from oversized metadata', async () => {
    vi.useFakeTimers()
    const events: YtDlpDiagnostic[] = []
    const h = harness(event => events.push(event))
    const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
    const rejected = expect(pending).rejects.toThrow(/^yt-dlp 超时或已取消$/)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(200)
    await rejected
    expect(h.killTree).toHaveBeenCalledExactlyOnceWith(h.child)
    expect(events).toContainEqual(expect.objectContaining({ stage: 'hls', stopReason: 'timeout' }))
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it.each([{ formats: [] }, { metadata: [], formats: [] }, { metadata: { is_live: true }, formats: 'PRIVATE' }])(
    'rejects malformed projected metadata without echoing it', async output => {
      const h = harness()
      const pending = h.runner.resolve('https://www.youtube.com/watch?v=abcdefghijk')
      const rejected = expect(pending).rejects.toThrow(/^yt-dlp 返回无效的媒体信息$/)
      await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
      h.child.stdout!.emit('data', Buffer.from(JSON.stringify(output)))
      h.child.emit('close', 0)
      await rejected
      expect(h.cleanup).toHaveBeenCalledOnce()
    },
  )
})

describe('optional yt-dlp PO token script integration', () => {
  const url = 'https://www.youtube.com/watch?v=abcdefghijk'
  const provider = { pluginDir: '/private/plugins', serverHome: '/private/provider home' }

  it('keeps HLS extraction options and requests projected metadata when the provider is absent', async () => {
    const h = harness()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    expect(vi.mocked(h.launch).mock.calls[0]![1]).toEqual([
      '--proxy', '', '--ignore-config', '--no-cache-dir', '--no-playlist', '--no-progress',
      '--socket-timeout', '20', '--retries', '1', '--extractor-retries', '1',
      '--no-plugin-dirs', '--no-js-runtimes', '--js-runtimes', 'node:/electron.exe',
      '--no-remote-components', '--skip-download', '--print', YOUTUBE_METADATA_TEMPLATE, '--cookies', '/private/copy.txt', '--', url,
    ])
    h.child.stdout!.emit('data', metadataOutput({ is_live: true }))
    h.child.emit('close', 0)
    await pending
  })

  /** Identify compatibility retries separately from the combined default extraction. */
  function forked(diagnostic?: (event: YtDlpDiagnostic) => void) {
    const children: { child: ChildProcess; args: string[] }[] = []
    const launch = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
      children.push({ child, args })
      return child
    }) as unknown as typeof spawn
    const cleanup = vi.fn()
    const cookies = { withTemporaryCookies: vi.fn(async (_platform, callback) => {
      try { return await callback('/private/copy.txt') } finally { cleanup() }
    }) }
    const killTree = vi.fn(async (child: ChildProcess) => { child.emit('close', 1) })
    const runner = new YtDlpRunner({ electronPath: '/electron.exe', networkRuntimePath: '/application/runtime/network-runtime.cjs', cookies, spawn: launch,
      env: { PATH: 'kept' }, timeoutMs: 1000, killTree, diagnostic })
    const run = (kind: 'hls' | 'adaptive' | 'hls-fallback' | 'plain') => children.find(({ args }) => kind === 'hls-fallback'
      ? args.includes('youtube:player_client=web_safari')
      : kind === 'adaptive' ? args.includes('youtube:player_client=web;formats=incomplete')
        : kind === 'plain' ? !args.includes('--plugin-dirs')
          : !args.includes('youtube:player_client=web_safari') && !args.includes('youtube:player_client=web;formats=incomplete'))!
    const finish = (kind: 'hls' | 'adaptive' | 'hls-fallback' | 'plain', code: number, body?: unknown) => {
      const { child } = run(kind)
      if (body !== undefined) child.stdout!.emit('data', metadataOutput(body as Record<string, unknown>))
      child.emit('close', code)
    }
    return { launch, cleanup, cookies, runner, run, finish, children }
  }
  const hlsOnly = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter((f) => f.protocol === 'm3u8_native') }
  const webOnly = { ...adaptiveFixture, formats: adaptiveFixture.formats.filter((f) => f.protocol === 'https') }
  const videoOnly = { ...webOnly, formats: webOnly.formats.filter(format => format.vcodec !== 'none') }

  it('returns HLS and the highest adaptive quality from one provider-enabled default extraction', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const inherited = process.env.ELECTRON_RUN_AS_NODE
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    const adaptiveArgs = h.run('hls').args
    expect(adaptiveArgs).toEqual(expect.arrayContaining(['--no-plugin-dirs', '--plugin-dirs', '/private/script-only',
      '--extractor-args', `youtubepot-bgutilscript:server_home=${provider.serverHome}`,
      '--extractor-args', 'youtube:player_client=default;formats=incomplete']))
    expect(JSON.stringify(adaptiveArgs)).not.toMatch(/4416|http.js|server.js|listen|base_url/)
    expect(vi.mocked(h.launch).mock.calls.every(([, , options]) => (options as { shell: boolean; env: NodeJS.ProcessEnv }).shell === false
      && (options as { env: NodeJS.ProcessEnv }).env.ELECTRON_RUN_AS_NODE === '1')).toBe(true)
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe(inherited)
    h.finish('hls', 0, adaptiveFixture)
    const merged = await pending as typeof adaptiveFixture
    const ids = merged.formats.map((f) => f.format_id)
    expect(ids).toEqual(expect.arrayContaining(['300', '301', '308', '140']))
    expect(youtubeAdaptiveFormats(merged, 1080).map(format => format.format_id)).toEqual(['313', '308'])
    expect(h.children).toHaveLength(1)
    expect(h.cleanup).toHaveBeenCalledOnce()
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it.each(['provider-error', 'no-adaptive'])('returns the plain HLS extraction after %s', async (failure) => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, hlsOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.run('adaptive').child.stderr!.emit('data', Buffer.from('provider failure token=PRIVATE Cookie=PRIVATE'))
    if (failure === 'no-adaptive') h.finish('adaptive', 0, { is_live: true, formats: [] })
    else h.finish('adaptive', 1)
    expect(await pending).toEqual(hlsOnly)
    expect(h.cookies.withTemporaryCookies).toHaveBeenCalledOnce()
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('keeps compatible HLS from the web extraction when default clients return only adaptive formats', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, videoOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.finish('adaptive', 0, adaptiveFixture)
    const merged = await pending
    expect(youtubeFormats(merged).map(format => format.format_id)).toEqual(['301', '300'])
    expect(youtubeAdaptiveFormats(merged, 1080).map(format => format.format_id)).toContain('308')
    expect(h.cleanup).toHaveBeenCalledOnce()
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it.each([true, false])('retries missing live HLS once with Safari, provider=%s', async available => {
    if (available) vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, videoOnly)
    if (available) {
      await vi.waitFor(() => expect(h.children).toHaveLength(2))
      h.finish('adaptive', 0, videoOnly)
    }
    await vi.waitFor(() => expect(h.run('hls-fallback')).toBeDefined())
    const args = h.run('hls-fallback').args
    expect(args).toEqual(expect.arrayContaining(['--no-plugin-dirs', '--extractor-args', 'youtube:player_client=web_safari', '--cookies', '/private/copy.txt']))
    expect(args.includes('--plugin-dirs')).toBe(available)
    h.finish('hls-fallback', 0, hlsOnly)
    expect(youtubeFormats(await pending).map(format => format.format_id)).toEqual(['301', '300'])
    expect(h.children).toHaveLength(available ? 3 : 2)
    expect(pluginCleanup).toHaveBeenCalledTimes(available ? 2 : 0)
  })

  it.each(['missing', 'different-broadcast', 'failed'])('does not loop or mix sources after an unusable Safari retry: %s', async outcome => {
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, videoOnly)
    await vi.waitFor(() => expect(h.run('hls-fallback')).toBeDefined())
    h.finish('hls-fallback', outcome === 'failed' ? 1 : 0,
      outcome === 'different-broadcast' ? { ...hlsOnly, id: 'klmnopqrstu' } : videoOnly)
    const result = await pending as typeof videoOnly
    expect(result.id).toBe(videoOnly.id)
    expect([...result.formats].sort((a, b) => a.format_id.localeCompare(b.format_id)))
      .toEqual([...videoOnly.formats].sort((a, b) => a.format_id.localeCompare(b.format_id)))
    expect(h.children).toHaveLength(2)
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it('returns a complete adaptive pair immediately without waiting on another client', async () => {
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, webOnly)
    expect(youtubeAdaptiveFormats(await pending, 0)).not.toHaveLength(0)
    expect(h.children).toHaveLength(1)
  })

  it('still retries Safari for HLS-only recovery even when default metadata includes adaptive pairs', async () => {
    const h = forked()
    const pending = h.runner.resolve(url, false)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, webOnly)
    await vi.waitFor(() => expect(h.run('hls-fallback')).toBeDefined())
    h.finish('hls-fallback', 0, hlsOnly)
    expect(youtubeFormats(await pending)).toHaveLength(2)
    expect(h.children).toHaveLength(2)
  })

  it('accepts playable separated HLS from the default client without an extra Safari retry', async () => {
    const separatedOnly = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://media.example.invalid/youtube/234.m3u8' },
        { format_id: '270', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5421, url: 'https://media.example.invalid/youtube/270.m3u8' },
      ],
    }
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, separatedOnly)
    expect(youtubeSeparatedHlsFormats(await pending, 0).map(format => format.format_id)).toEqual(['270'])
    expect(h.children).toHaveLength(1)
  })

  it('merges separated HLS video and audio recovered from the Safari fallback', async () => {
    const separatedOnly = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://media.example.invalid/youtube/234.m3u8' },
        { format_id: '270', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', tbr: 5421, url: 'https://media.example.invalid/youtube/270.m3u8' },
      ],
    }
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, videoOnly)
    await vi.waitFor(() => expect(h.run('hls-fallback')).toBeDefined())
    h.finish('hls-fallback', 0, separatedOnly)
    expect(youtubeSeparatedHlsFormats(await pending, 0)).toMatchObject([{ format_id: '270', audioUrl: 'https://media.example.invalid/youtube/234.m3u8' }])
    expect(h.children).toHaveLength(2)
  })

  it.each([
    { id: 'differentId' },
    { is_live: false },
    { live_status: 'post_live' },
  ])('keeps HLS when the web extraction is a different or non-live broadcast: %j', async metadata => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, hlsOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.finish('adaptive', 0, { ...webOnly, ...metadata })
    expect(await pending).toEqual(hlsOnly)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('preserves the access failure when both combined and plain HLS extraction fail', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toThrow('YouTube bot check')
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stderr!.emit('data', Buffer.from('Sign in to confirm you are not a bot'))
    h.finish('hls', 1)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.run('plain').child.stderr!.emit('data', Buffer.from('Sign in to confirm you are not a bot'))
    h.finish('plain', 1)
    await rejected
  })

  it('cancels an outstanding web compatibility retry on disposal', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toThrow('取消')
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, hlsOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    await h.runner.dispose()
    await rejected
    expect(h.children).toHaveLength(2)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('retains plain HLS playback when the provider-enabled default client fails', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 1)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.finish('plain', 0, hlsOnly)
    expect(await pending).toEqual(hlsOnly)
    expect(h.children).toHaveLength(2)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('uses the original HLS result after private plugin preparation fails', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    vi.mocked(prepareScriptOnlyPotPlugin).mockRejectedValue(new Error('private installation path'))
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    expect(h.children[0]!.args).not.toContain('--plugin-dirs')
    h.finish('hls', 0, { is_live: true })
    expect(await pending).toEqual({ is_live: true, formats: [] })
    expect(pluginCleanup).not.toHaveBeenCalled()
  })

  it('marks rotated YouTube cookies invalidated immediately without plain or anonymous retries', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const events: YtDlpDiagnostic[] = []
    const invalidate = vi.fn()
    const sync = vi.fn(() => ({ hadAuth: true, hasAuth: false }))
    const children: ChildProcess[] = []
    const launch = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
      children.push(child)
      return child
    }) as unknown as typeof spawn
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: vi.fn(async (_platform, callback) => callback('/private/copy.txt', { invalidate, sync })) },
      spawn: launch,
      env: { PATH: 'kept' },
      timeoutMs: 1000,
      diagnostic: event => events.push(event),
    })

    const pending = runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'YouTube cookies invalidated', code: 'cookies-invalidated' })
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0]!.stderr!.emit('data', Buffer.from(
      'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.\n'
      + 'ERROR: [youtube] abcdefghijk: Sign in to confirm you\u2019re not a bot. LOGIN_INFO=SECRET',
    ))
    children[0]!.emit('close', 1)
    await rejected
    expect(invalidate).toHaveBeenCalledOnce()
    expect(children).toHaveLength(1)
    expect(events).toContainEqual(expect.objectContaining({ stage: 'hls', status: 'failed', code: 'cookies-invalidated', warnings: ['authentication'] }))
    expect(events).toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'failed', code: 'cookies-invalidated' }))
    expect(JSON.stringify(events)).not.toMatch(/SECRET|LOGIN_INFO|rotated/)
  })

  it('upgrades bot-check failure to cookies-invalidated when cookie sync detects cleared authentication', async () => {
    const h = harness()
    const invalidate = vi.fn()
    const sync = vi.fn(() => ({ hadAuth: true, hasAuth: false }))
    h.cookies.withTemporaryCookies.mockImplementationOnce(async (_platform, callback) => callback('/private/copy.txt', { invalidate, sync }))
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'YouTube cookies invalidated', code: 'cookies-invalidated' })
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Sign in to confirm you are not a bot'))
    h.child.emit('close', 1)
    await rejected
    expect(sync).toHaveBeenCalledOnce()
  })

  it('does not invalidate local YouTube cookies when supplementary web adaptive extraction fails with cookies-invalidated after HLS succeeds', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-cookies-'))
    const now = 2_000_000_000
    try {
      const store = new CookieStore(tempDir, { now: () => now })
      store.write('youtube', [
        { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'official-login', secure: true, httpOnly: true, expirationDate: now + 600 },
        { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'official-sapisid', secure: true, expirationDate: now + 600 },
        { domain: '.youtube.com', path: '/', name: '__Secure-1PSIDTS', value: 'ts-0', secure: true, httpOnly: true, expirationDate: now + 600 },
      ], undefined, 'official')
      const children: { child: ChildProcess; args: string[] }[] = []
      const launch = vi.fn((_file: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        children.push({ child, args })
        return child
      }) as unknown as typeof spawn
      const runner = new YtDlpRunner({
        electronPath: '/electron.exe',
        networkRuntimePath: '/application/runtime/network-runtime.cjs',
        cookies: store,
        spawn: launch,
        env: { PATH: 'kept' },
        timeoutMs: 1000,
        killTree: vi.fn(async (child: ChildProcess) => { child.emit('close', 1) }),
      })

      const pending = runner.resolve(url)
      await vi.waitFor(() => expect(children).toHaveLength(1))
      const firstArgs = children[0]!.args
      const cookieFile = firstArgs[firstArgs.indexOf('--cookies') + 1]!
      // Primary default extraction succeeds and rotates __Secure-1PSIDTS while preserving LOGIN_INFO.
      fs.writeFileSync(cookieFile, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\tofficial-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tofficial-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\tts-1`,
      ].join('\n') + '\n', 'utf8')
      children[0]!.child.stdout!.emit('data', metadataOutput(hlsOnly))
      children[0]!.child.emit('close', 0)

      // Supplementary web adaptive extraction fails with cookies-invalidated and even strips LOGIN_INFO from the temp file.
      await vi.waitFor(() => expect(children).toHaveLength(2))
      expect(children[1]!.args).toContain('youtube:player_client=web;formats=incomplete')
      fs.writeFileSync(cookieFile, `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tofficial-sapisid\n`, 'utf8')
      children[1]!.child.stderr!.emit('data', Buffer.from(
        'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.\n'
        + 'ERROR: [youtube] abcdefghijk: Sign in to confirm you are not a bot.',
      ))
      children[1]!.child.emit('close', 1)

      expect(await pending).toEqual(hlsOnly)
      expect((await store.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
      const persisted = fs.readFileSync(path.join(tempDir, 'login-cookies', 'youtube.txt'), 'utf8')
      expect(persisted).toContain('LOGIN_INFO\tofficial-login')
      expect(persisted).toContain('__Secure-1PSIDTS\tts-1')
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('does not invalidate cookies on Safari fallback failure, non-fatal code-0 warning, or cancelled extraction', async () => {
    const invalidate = vi.fn()
    const sync = vi.fn(() => ({ hadAuth: true, hasAuth: true }))
    const finishCheckpoint = vi.fn()
    const checkpoint = vi.fn(() => finishCheckpoint)
    const children: { child: ChildProcess; args: string[] }[] = []
    const launch = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
      children.push({ child, args })
      return child
    }) as unknown as typeof spawn
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: vi.fn(async (_platform, callback) => callback('/private/copy.txt', { invalidate, sync, checkpoint })) },
      spawn: launch,
      env: { PATH: 'kept' },
      timeoutMs: 1000,
      killTree: vi.fn(async (child: ChildProcess) => { child.emit('close', 1) }),
    })

    // Case 1: Primary succeeds with a non-fatal warning and triggers Safari fallback which fails with cookies-invalidated.
    const first = runner.resolve(url)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0]!.child.stderr!.emit('data', Buffer.from('WARNING: The provided YouTube account cookies are no longer valid.'))
    children[0]!.child.stdout!.emit('data', metadataOutput(videoOnly))
    children[0]!.child.emit('close', 0)

    await vi.waitFor(() => expect(children).toHaveLength(2))
    expect(children[1]!.args).toContain('youtube:player_client=web_safari')
    children[1]!.child.stderr!.emit('data', Buffer.from('WARNING: cookies are no longer valid\nERROR: Sign in'))
    children[1]!.child.emit('close', 1)
    await first
    expect(invalidate).not.toHaveBeenCalled()
    expect(finishCheckpoint).toHaveBeenCalledWith({ keep: false })

    // Case 2: Cancelled extraction with cookies warning never calls invalidate.
    const abortController = new AbortController()
    const second = runner.resolve(url, false, {
      route: async () => ({ kind: 'direct' as const }),
      signal: abortController.signal,
    })
    const secondRejected = expect(second).rejects.toThrow('取消')
    await vi.waitFor(() => expect(children).toHaveLength(3))
    children[2]!.child.stderr!.emit('data', Buffer.from('WARNING: cookies are no longer valid'))
    abortController.abort()
    await secondRejected
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('does not surface cookies-invalidated when cookie sync reports a stale revision from a newer login', async () => {
    const h = harness()
    const invalidate = vi.fn()
    const sync = vi.fn(() => ({ hadAuth: true, hasAuth: true, stale: true }))
    h.cookies.withTemporaryCookies.mockImplementationOnce(async (_platform, callback) => callback('/private/copy.txt', { invalidate, sync }))
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'YouTube 取流失败，请检查直播状态和网络', code: 'extractor-failed' })
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    h.child.stderr!.emit('data', Buffer.from('WARNING: cookies are no longer valid\nERROR: Sign in to confirm you are not a bot'))
    h.child.emit('close', 1)
    await rejected
    expect(sync).toHaveBeenCalledOnce()
  })

  it('serializes concurrent YouTube resolves against CookieStore so dual-stream cookie rotations chain without data loss', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-concurrent-'))
    const now = 2_000_000_000
    try {
      const store = new CookieStore(tempDir, { now: () => now })
      store.write('youtube', [
        { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'official-login', secure: true, httpOnly: true, expirationDate: now + 600 },
        { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'official-sapisid', secure: true, expirationDate: now + 600 },
        { domain: '.youtube.com', path: '/', name: '__Secure-1PSIDTS', value: 'ts-0', secure: true, httpOnly: true, expirationDate: now + 600 },
      ], undefined, 'official')
      const children: { child: ChildProcess; args: string[] }[] = []
      const launch = vi.fn((_file: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        children.push({ child, args })
        return child
      }) as unknown as typeof spawn
      const runner = new YtDlpRunner({
        electronPath: '/electron.exe',
        networkRuntimePath: '/application/runtime/network-runtime.cjs',
        cookies: store,
        spawn: launch,
        env: { PATH: 'kept' },
        timeoutMs: 1000,
        killTree: vi.fn(async (child: ChildProcess) => { child.emit('close', 1) }),
      })

      const first = runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false)
      const second = runner.resolve('https://www.youtube.com/watch?v=klmnopqrstu', false)

      await vi.waitFor(() => expect(children).toHaveLength(1))
      await new Promise(resolve => setTimeout(resolve, 15))
      // Second extraction waits for first extraction's cookie sync instead of running concurrently with stale tokens.
      expect(children).toHaveLength(1)

      const firstCookieFile = children[0]!.args[children[0]!.args.indexOf('--cookies') + 1]!
      expect(fs.readFileSync(firstCookieFile, 'utf8')).toContain('__Secure-1PSIDTS\tts-0')
      fs.writeFileSync(firstCookieFile, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\tofficial-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tofficial-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 900}\t__Secure-1PSIDTS\tts-1`,
      ].join('\n') + '\n', 'utf8')
      children[0]!.child.stdout!.emit('data', metadataOutput(hlsOnly))
      children[0]!.child.emit('close', 0)

      await vi.waitFor(() => expect(children).toHaveLength(2))
      const secondCookieFile = children[1]!.args[children[1]!.args.indexOf('--cookies') + 1]!
      const secondInput = fs.readFileSync(secondCookieFile, 'utf8')
      expect(secondInput).toContain('__Secure-1PSIDTS\tts-1')
      expect(secondInput).not.toContain('__Secure-1PSIDTS\tts-0')
      fs.writeFileSync(secondCookieFile, [
        '# Netscape HTTP Cookie File',
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tLOGIN_INFO\tofficial-login`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 600}\tSAPISID\tofficial-sapisid`,
        `.youtube.com\tTRUE\t/\tTRUE\t${now + 1200}\t__Secure-1PSIDTS\tts-2`,
      ].join('\n') + '\n', 'utf8')
      children[1]!.child.stdout!.emit('data', metadataOutput({ ...hlsOnly, id: 'klmnopqrstu' }))
      children[1]!.child.emit('close', 0)

      await Promise.all([first, second])
      expect((await store.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
      expect(fs.readFileSync(path.join(tempDir, 'login-cookies', 'youtube.txt'), 'utf8')).toContain('__Secure-1PSIDTS\tts-2')
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('skips provider discovery and preparation for an explicit HLS-only retry', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = harness()
    const pending = h.runner.resolve(url, false)
    await vi.waitFor(() => expect(h.launch).toHaveBeenCalledOnce())
    expect(locateYouTubePotProvider).not.toHaveBeenCalled()
    expect(prepareScriptOnlyPotPlugin).not.toHaveBeenCalled()
    const args = vi.mocked(h.launch).mock.calls[0]![1]!
    expect(args).not.toContain('--plugin-dirs')
    expect(args).not.toContain('--extractor-args')
    h.child.stdout!.emit('data', metadataOutput({ is_live: true }))
    h.child.emit('close', 0)
    await pending
  })

  it('delivers HLS immediately in adaptive=false fast-start mode without spawning a supplementary web run even when a PO provider exists', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-faststart-'))
    const now = 2_000_000_000
    try {
      const store = new CookieStore(tempDir, { now: () => now })
      store.write('youtube', [
        { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'official-login', secure: true, httpOnly: true, expirationDate: now + 600 },
        { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'official-sapisid', secure: true, expirationDate: now + 600 },
      ], undefined, 'official')
      const children: { child: ChildProcess; args: string[] }[] = []
      const launch = vi.fn((_file: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        children.push({ child, args })
        return child
      }) as unknown as typeof spawn
      const runner = new YtDlpRunner({
        electronPath: '/electron.exe',
        networkRuntimePath: '/application/runtime/network-runtime.cjs',
        cookies: store,
        spawn: launch,
        env: { PATH: 'kept' },
        timeoutMs: 1000,
        killTree: vi.fn(async (child: ChildProcess) => { child.emit('close', 1) }),
      })

      // Two concurrent 1080p fast-start resolves run 1 plain HLS extraction each (never spawning web adaptive).
      const first = runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false)
      const second = runner.resolve('https://www.youtube.com/watch?v=klmnopqrstu', false)
      await vi.waitFor(() => expect(children).toHaveLength(1))
      children[0]!.child.stdout!.emit('data', metadataOutput(hlsOnly))
      children[0]!.child.emit('close', 0)
      expect(await first).toEqual(hlsOnly)

      // Second stream immediately acquires the cookie lock right after the first stream's single HLS run.
      await vi.waitFor(() => expect(children).toHaveLength(2))
      children[1]!.child.stdout!.emit('data', metadataOutput({ ...hlsOnly, id: 'klmnopqrstu' }))
      children[1]!.child.emit('close', 0)
      expect(await second).toEqual({ ...hlsOnly, id: 'klmnopqrstu' })

      expect(children).toHaveLength(2)
      expect(children.every(entry => !entry.args.includes('--plugin-dirs') && !entry.args.includes('youtube:player_client=web;formats=incomplete'))).toBe(true)
      expect(locateYouTubePotProvider).not.toHaveBeenCalled()
      expect(prepareScriptOnlyPotPlugin).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('fast-fails without spawning a plain fallback when provider-enabled default extraction times out', async () => {
    vi.useFakeTimers()
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const events: YtDlpDiagnostic[] = []
    const h = forked(event => events.push(event))
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'yt-dlp 超时或已取消', code: 'timeout' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(1100)
    await rejected
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
    expect(h.cleanup).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({ stage: 'hls', status: 'failed', stopReason: 'timeout', code: 'timeout' }))
    expect(events).toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'failed', code: 'timeout' }))
  })

  it('fast-fails without spawning a plain fallback when aborted by signal in provider mode', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const events: YtDlpDiagnostic[] = []
    const h = forked(event => events.push(event))
    const controller = new AbortController()
    const pending = h.runner.resolve(url, true, { route: async () => ({ kind: 'direct' }), signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ message: 'yt-dlp 超时或已取消', code: 'cancelled' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    controller.abort()
    await rejected
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'cancelled', code: 'cancelled' }))
  })

  it('cancels an outstanding web adaptive retry when aborted by signal', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const controller = new AbortController()
    const pending = h.runner.resolve(url, true, { route: async () => ({ kind: 'direct' }), signal: controller.signal })
    const rejected = expect(pending).rejects.toMatchObject({ message: 'yt-dlp 超时或已取消', code: 'cancelled' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, hlsOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    controller.abort()
    await rejected
    expect(h.children).toHaveLength(2)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('fast-fails without spawning a plain fallback when provider-enabled extraction exceeds output-limit', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'yt-dlp 媒体信息超过大小限制', code: 'output-limit' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stdout!.emit('data', Buffer.alloc(17 * 1_048_576, 'a'))
    await rejected
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it.each([
    ['ERROR: [youtube] abcdefghijk: The channel is not currently live', 'YouTube not currently live', 'not-live'],
    ['ERROR: [youtube] abcdefghijk: The channel is not broadcasting', 'YouTube not currently live', 'not-live'],
    ['ERROR: [youtube] abcdefghijk: Join this channel to get access to members-only content', 'YouTube members only', 'members-only'],
    ['ERROR: [youtube] abcdefghijk: Sign in to confirm your age. This video may be inappropriate', 'YouTube age restricted', 'age-restricted'],
    ['ERROR: [youtube] abcdefghijk: This video is not available in your country', 'YouTube geo restricted', 'geo-restricted'],
    ['ERROR: [youtube] abcdefghijk: Private video. Sign in if you have been granted access', 'YouTube private video', 'private'],
  ])('fast-fails deterministic YouTube refusal without plain fallback: %s', async (stderr, message, code) => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const events: YtDlpDiagnostic[] = []
    const h = forked(event => events.push(event))
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message, code })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stderr!.emit('data', Buffer.from(stderr))
    h.finish('hls', 1)
    await rejected
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
    expect(h.cleanup).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'failed', code }))
  })

  it.each([
    ['ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests', 'http', 'http-429'],
    ['ERROR: Unable to download webpage: HTTP Error 407: Proxy Authentication Required', 'proxy', 'proxy-rejected'],
    ['ERROR: Unable to download webpage: certificate verify failed', 'connect', 'tls-certificate'],
    ['ERROR: Unable to download webpage: Read timed out', 'connect', 'connection-timeout'],
  ])('fast-fails StreamFailureError without spawning a plain fallback: %s', async (stderr, stage, code) => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ failure: { stage, code } })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stderr!.emit('data', Buffer.from(stderr))
    h.finish('hls', 1)
    await rejected
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
    expect(h.cleanup).toHaveBeenCalledOnce()
  })

  it('still falls back to plain HLS extraction after a sign-in failure in provider mode', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Sign in required'))
    h.finish('hls', 1)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.finish('plain', 0, hlsOnly)
    expect(await pending).toEqual(hlsOnly)
    expect(h.children).toHaveLength(2)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('skips the web adaptive retry when default extraction returns non-live metadata', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    const ended = { id: 'abcdefghijk', is_live: false, live_status: 'was_live', formats: [] }
    h.finish('hls', 0, ended)
    expect(await pending).toEqual(ended)
    expect(h.children).toHaveLength(1)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('still upgrades fast-failing members-only error to cookies-invalidated when cookie sync detects cleared auth', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const invalidate = vi.fn()
    const sync = vi.fn(() => ({ hadAuth: true, hasAuth: false }))
    h.cookies.withTemporaryCookies.mockImplementationOnce(async (_platform, callback) => callback('/private/copy.txt', { invalidate, sync }))
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'YouTube cookies invalidated', code: 'cookies-invalidated' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.run('hls').child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Join this channel to get access to members-only content'))
    h.finish('hls', 1)
    await rejected
    expect(h.children).toHaveLength(1)
    expect(sync).toHaveBeenCalledOnce()
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('classifies fatal ERROR lines without letting earlier provider WARNING lines invert plain fallback', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    // Warning timed out + generic fatal error must still fall back to plain HLS.
    const fallback = forked()
    const pendingFallback = fallback.runner.resolve(url)
    await vi.waitFor(() => expect(fallback.children).toHaveLength(1))
    fallback.run('hls').child.stderr!.emit('data', Buffer.from(
      'WARNING: [youtube] PO Token provider timed out\nERROR: [youtube] abcdefghijk: Requested format is not available',
    ))
    fallback.finish('hls', 1)
    await vi.waitFor(() => expect(fallback.children).toHaveLength(2))
    fallback.finish('plain', 0, hlsOnly)
    expect(await pendingFallback).toEqual(hlsOnly)
    expect(fallback.children).toHaveLength(2)

    // Warning sign-in + fatal HTTP 429 must fast-fail without spawning plain.
    const fastFail = forked()
    const pendingFastFail = fastFail.runner.resolve(url)
    const rejected = expect(pendingFastFail).rejects.toMatchObject({ failure: { stage: 'http', code: 'http-429' } })
    await vi.waitFor(() => expect(fastFail.children).toHaveLength(1))
    fastFail.run('hls').child.stderr!.emit('data', Buffer.from(
      'WARNING: [youtube] Sign in required for player client\nERROR: [youtube] abcdefghijk: Unable to download webpage: HTTP Error 429: Too Many Requests',
    ))
    fastFail.finish('hls', 1)
    await rejected
    expect(fastFail.children).toHaveLength(1)
  })

  it('fast-fails instead of launching Safari when default has no playable HLS and web retry hits a deterministic refusal', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const h = forked()
    const pending = h.runner.resolve(url)
    const rejected = expect(pending).rejects.toMatchObject({ message: 'YouTube private video', code: 'private' })
    await vi.waitFor(() => expect(h.children).toHaveLength(1))
    h.finish('hls', 0, videoOnly)
    await vi.waitFor(() => expect(h.children).toHaveLength(2))
    h.run('adaptive').child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Private video. Sign in if you have been granted access'))
    h.finish('adaptive', 1)
    await rejected
    expect(h.children).toHaveLength(2)
    expect(pluginCleanup).toHaveBeenCalledOnce()
  })

  it('preserves fast-fail errors when plugin disposal throws and honors abort triggered during plugin disposal', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    vi.mocked(prepareScriptOnlyPotPlugin).mockResolvedValueOnce({
      pluginDir: '/private/script-only',
      dispose: vi.fn(async () => { throw new Error('EBUSY cleanup failed') }),
    })
    const failed = forked()
    const pendingFailed = failed.runner.resolve(url)
    const rejectedFailed = expect(pendingFailed).rejects.toMatchObject({ message: 'YouTube private video', code: 'private' })
    await vi.waitFor(() => expect(failed.children).toHaveLength(1))
    failed.run('hls').child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Private video'))
    failed.finish('hls', 1)
    await rejectedFailed
    expect(failed.children).toHaveLength(1)

    let finishDispose!: () => void
    vi.mocked(prepareScriptOnlyPotPlugin).mockResolvedValueOnce({
      pluginDir: '/private/script-only',
      dispose: vi.fn(() => new Promise<void>(resolve => { finishDispose = resolve })),
    })
    const events: YtDlpDiagnostic[] = []
    const aborted = forked(event => events.push(event))
    const controller = new AbortController()
    const pendingAborted = aborted.runner.resolve(url, true, { route: async () => ({ kind: 'direct' }), signal: controller.signal })
    const rejectedAborted = expect(pendingAborted).rejects.toMatchObject({ message: 'yt-dlp 超时或已取消', code: 'cancelled' })
    await vi.waitFor(() => expect(aborted.children).toHaveLength(1))
    aborted.finish('hls', 0, adaptiveFixture)
    await vi.waitFor(() => expect(finishDispose).toBeTypeOf('function'))
    controller.abort()
    finishDispose()
    await rejectedAborted
    expect(events).toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'cancelled', code: 'cancelled' }))
    expect(events).not.toContainEqual(expect.objectContaining({ stage: 'resolve', status: 'resolved' }))
  })

  it('preserves persisted YouTube LOGIN_INFO when a primary run fails with a non-auth stream error alongside a rotation warning', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(undefined)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-ytdlp-nonauth-'))
    try {
      const store = new CookieStore(dir)
      const expires = Math.floor(Date.now() / 1000) + 3600
      store.write('youtube', [
        { name: 'LOGIN_INFO', value: 'keep-this-auth', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: expires },
        { name: 'SAPISID', value: 'keep-this-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: expires },
      ])
      const children: ChildProcess[] = []
      const runner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn((_exec, args) => {
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          children.push(child)
          const cookieIdx = args.indexOf('--cookies')
          const cookieFile = cookieIdx >= 0 ? args[cookieIdx + 1] : undefined
          queueMicrotask(() => {
            // Simulate yt-dlp rewriting the temp cookie jar without LOGIN_INFO before exiting with a non-auth stream error.
            if (cookieFile) fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n', 'utf8')
            child.stderr!.emit('data', Buffer.from(
              'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser\n'
              + 'ERROR: [youtube] abcdefghijk: This live event will begin in 12 hours.\n',
            ))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })
      await expect(runner.resolve(url, false)).rejects.toMatchObject({ message: 'YouTube not currently live', code: 'not-live' })
      expect(children).toHaveLength(1)
      expect((await store.status()).youtube).toMatchObject({ loggedIn: true })
      const persisted = await store.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))
      expect(persisted).toContain('keep-this-auth')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    'https://www.huya.com/lpl',
    'https://huya.com/123456',
    'https://evil.invalid/watch?v=abcdefghijk',
    'https://evil.invalid/?r=huya.com',
    'http://www.youtube.com/watch?v=abcdefghijk',
  ])('rejects non-allowlisted or non-canonical URLs before touching cookies or tools: %s', async badUrl => {
    const h = harness()
    await expect(h.runner.resolve(badUrl)).rejects.toMatchObject({ failure: { stage: 'resolve', code: 'host-not-allowed' } })
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.cookies.withTemporaryCookies).not.toHaveBeenCalled()
    expect(locateYouTubePotProvider).not.toHaveBeenCalled()
  })

  it('always passes --no-plugin-dirs on plain fallback, resets cookies after failure, and stops retries when aborted', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const reset = vi.fn()
    const children: { child: ChildProcess; args: string[] }[] = []
    const launch = vi.fn((_file: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
      children.push({ child, args })
      return child
    }) as unknown as typeof spawn
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: async (_platform, callback) => callback('/private/copy.txt', { invalidate: vi.fn(), sync: () => ({ hadAuth: true, hasAuth: true }), reset }) },
      spawn: launch,
      killTree: async child => { child.emit('close', 1) },
      timeoutMs: 1000,
    })

    // Provider default fails -> resets temporary cookies and retries plain HLS with --no-plugin-dirs.
    const first = runner.resolve(url)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    children[0]!.child.emit('close', 1)
    await vi.waitFor(() => expect(children).toHaveLength(2))
    expect(reset).toHaveBeenCalledTimes(1)
    expect(children[1]!.args).toContain('--no-plugin-dirs')
    expect(children[1]!.args).not.toContain('--plugin-dirs')
    children[1]!.child.stdout!.emit('data', metadataOutput(hlsOnly))
    children[1]!.child.emit('close', 0)
    await expect(first).resolves.toEqual(hlsOnly)

    // Aborting during provider run must not launch the plain HLS retry.
    const controller = new AbortController()
    const aborted = runner.resolve(url, true, { route: async () => ({ kind: 'direct' }), signal: controller.signal })
    await vi.waitFor(() => expect(children).toHaveLength(3))
    controller.abort()
    await expect(aborted).rejects.toThrow('取消')
    expect(children).toHaveLength(3)
    await runner.dispose()
  })

  it('settles runChild and dispose even when a grandchild keeps pipes open so close never fires', async () => {
    vi.useFakeTimers()
    const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: vi.fn() }) as unknown as ChildProcess
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: async (_platform, callback) => callback('/private/copy.txt') },
      spawn: vi.fn(() => child) as unknown as typeof spawn,
      // Simulate taskkill finishing without emitting 'close' due to an orphaned grandchild holding pipes.
      killTree: vi.fn(async () => {}),
      timeoutMs: 5_000,
    })

    // Case 1: normal exit with stuck stdio settles via exit grace timer.
    const resolved = runner.resolve(url)
    await vi.waitFor(() => expect(stdout.listenerCount('data')).toBe(1))
    stdout.emit('data', metadataOutput(hlsOnly))
    child.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(resolved).resolves.toEqual(hlsOnly)
    expect(stdout.destroy).toHaveBeenCalled()

    // Case 2: dispose() settles promptly even when killTree finishes without emitting 'close'.
    const stdout2 = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const stderr2 = Object.assign(new EventEmitter(), { destroy: vi.fn() })
    const child2 = Object.assign(new EventEmitter(), { stdout: stdout2, stderr: stderr2, kill: vi.fn() }) as unknown as ChildProcess
    const runner2 = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: async (_platform, callback) => callback('/private/copy.txt') },
      spawn: vi.fn(() => child2) as unknown as typeof spawn,
      killTree: vi.fn(async () => {}),
      timeoutMs: 5_000,
    })
    const pending = runner2.resolve(url)
    const rejected = expect(pending).rejects.toThrow('取消')
    await vi.waitFor(() => expect(stdout2.listenerCount('data')).toBe(1))
    await runner2.dispose()
    await rejected
    expect(stdout2.destroy).toHaveBeenCalled()
    expect(stderr2.destroy).toHaveBeenCalled()
  })

  it('preserves <=1080p adaptive and separated AV1/VP9 HLS candidates when youtubePreferLowBitrate is enabled', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const hls1080 = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '301', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 6000, vcodec: 'avc1.64002a', acodec: 'mp4a.40.2', url: 'https://media.example.invalid/youtube/301.m3u8' },
      ],
    }
    const webLowBitrate = {
      id: 'abcdefghijk',
      is_live: true,
      live_status: 'is_live',
      formats: [
        { format_id: '140', protocol: 'https', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', tbr: 128, url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
        { format_id: '399', protocol: 'https', ext: 'mp4', height: 1080, fps: 60, tbr: 2400, vcodec: 'av01.0.08M.08', acodec: 'none', url: 'https://rr1.googlevideo.com/videoplayback?itag=399' },
        { format_id: '234', protocol: 'm3u8_native', ext: 'mp4', vcodec: 'none', acodec: null, source_preference: 1, url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/234/index.m3u8' },
        { format_id: '616', protocol: 'm3u8_native', ext: 'mp4', height: 1080, fps: 60, tbr: 3600, vcodec: 'vp09.00.41.08', acodec: 'none', url: 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/616/index.m3u8' },
      ],
    }

    // Default (youtubePreferLowBitrate: false) keeps S2 behavior: omits <=1080p adaptive pairs when HLS covers 1080p.
    const hDefault = forked()
    const pDefault = hDefault.runner.resolve(url, true, {
      route: async () => ({ kind: 'direct' }),
      media: { ...DEFAULT_MEDIA_NETWORK, youtubePreferLowBitrate: false },
    })
    await vi.waitFor(() => expect(hDefault.children).toHaveLength(1))
    hDefault.finish('hls', 0, hls1080)
    await vi.waitFor(() => expect(hDefault.children).toHaveLength(2))
    hDefault.finish('adaptive', 0, webLowBitrate)
    const defaultMerged = await pDefault as { formats: Array<{ format_id: string }> }
    expect(defaultMerged.formats.map(f => f.format_id)).not.toContain('399')

    // Explicit youtubePreferLowBitrate: true preserves 1080p AV1 adaptive and separated VP9 HLS formats.
    const hLow = forked()
    const pLow = hLow.runner.resolve(url, true, {
      route: async () => ({ kind: 'direct' }),
      media: { ...DEFAULT_MEDIA_NETWORK, youtubePreferLowBitrate: true },
    })
    await vi.waitFor(() => expect(hLow.children).toHaveLength(1))
    hLow.finish('hls', 0, hls1080)
    await vi.waitFor(() => expect(hLow.children).toHaveLength(2))
    hLow.finish('adaptive', 0, webLowBitrate)
    const lowMerged = await pLow as { formats: Array<{ format_id: string }> }
    expect(lowMerged.formats.map(f => f.format_id)).toEqual(expect.arrayContaining(['301', '399', '140', '616', '234']))
  })

  it('preserves persisted YouTube LOGIN_INFO when code=0 strips temp cookies or supplementary web fails after primary succeeds', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(provider)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-ytdlp-code0-'))
    try {
      const store = new CookieStore(dir)
      const expires = Math.floor(Date.now() / 1000) + 3600
      store.write('youtube', [
        { name: 'LOGIN_INFO', value: 'keep-after-code0', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: expires },
        { name: 'SAPISID', value: 'keep-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: expires },
      ], undefined, 'official')

      let call = 0
      const runner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn((_exec, args) => {
          call++
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          const cookieIdx = args.indexOf('--cookies')
          const cookieFile = cookieIdx >= 0 ? args[cookieIdx + 1] : undefined
          queueMicrotask(() => {
            if (call === 1) {
              // Primary exits 0 with live metadata (no playable HLS yet) after yt-dlp overwrote temp file without LOGIN_INFO.
              if (cookieFile) fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tabc\n', 'utf8')
              child.stderr!.emit('data', Buffer.from('WARNING: [youtube] The provided YouTube account cookies are no longer valid.\n'))
              child.stdout!.emit('data', metadataOutput({ id: 'abcdefghijk', is_live: true, live_status: 'is_live', formats: [] }))
              child.emit('close', 0)
            } else {
              // Supplementary web run fails with members-only after primary already succeeded; persisted LOGIN_INFO must stay intact.
              if (cookieFile) fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tdef\n', 'utf8')
              child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Join this channel to get access to members-only content\n'))
              child.emit('close', 1)
            }
          })
          return child
        }) as unknown as typeof spawn,
      })

      await expect(runner.resolve(url, true)).rejects.toMatchObject({ message: 'YouTube members only', code: 'members-only' })
      expect((await store.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
      const persisted = await store.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))
      expect(persisted).toContain('keep-after-code0')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    { label: 'HTTP 429', fatal: 'ERROR: [youtube] abcdefghijk: Unable to download webpage: HTTP Error 429: Too Many Requests', expectedCode: 'http-429' },
    { label: 'HTTP 503', fatal: 'ERROR: [youtube] abcdefghijk: Unable to download API page: HTTP Error 503: Service Unavailable', expectedCode: 'http-503' },
    { label: 'connection reset', fatal: 'ERROR: [youtube] abcdefghijk: Unable to download webpage: [Errno 104] Connection reset by peer', expectedCode: 'connection-failed' },
    { label: 'private video', fatal: 'ERROR: [youtube] abcdefghijk: Private video. Sign in if you have been granted access to this video', expectedCode: 'private' },
  ])('preserves persisted YouTube LOGIN_INFO on $label even with cookie rotation warning', async ({ fatal, expectedCode }) => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(undefined)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-ytdlp-preserve-'))
    try {
      const store = new CookieStore(dir)
      const expires = Math.floor(Date.now() / 1000) + 3600
      store.write('youtube', [
        { name: 'LOGIN_INFO', value: 'preserve-me', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: expires },
        { name: 'SAPISID', value: 'preserve-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: expires },
      ], undefined, 'official')
      const runner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn((_exec, args) => {
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          const cookieIdx = args.indexOf('--cookies')
          const cookieFile = cookieIdx >= 0 ? args[cookieIdx + 1] : undefined
          queueMicrotask(() => {
            if (cookieFile) fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tx\n', 'utf8')
            child.stderr!.emit('data', Buffer.from(
              'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser\n'
              + `${fatal}\n`,
            ))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })

      let caught: unknown
      try { await runner.resolve(url, false) } catch (error) { caught = error }
      const actualCode = caught && typeof caught === 'object' && 'failure' in caught
        ? (caught as { failure: { code: string } }).failure.code
        : (caught as { code?: string })?.code
      expect(actualCode).toBe(expectedCode)
      expect((await store.status()).youtube).toMatchObject({ loggedIn: true, loginSource: 'official' })
      expect(await store.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))).toContain('preserve-me')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still invalidates cookies on WARNING + HTTP 403 while keeping standalone HTTP 403 as http-403', async () => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue(undefined)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1sync-ytdlp-403-'))
    try {
      const store = new CookieStore(dir)
      const expires = Math.floor(Date.now() / 1000) + 3600
      const seed = () => store.write('youtube', [
        { name: 'LOGIN_INFO', value: 'auth-403-check', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, expirationDate: expires },
        { name: 'SAPISID', value: 'sapisid-403-check', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, expirationDate: expires },
      ], undefined, 'official')

      // 1. Standalone HTTP 403 without cookie warning stays http-403 and preserves LOGIN_INFO.
      seed()
      const standaloneRunner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn((_exec, args) => {
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          const cookieIdx = args.indexOf('--cookies')
          const cookieFile = cookieIdx >= 0 ? args[cookieIdx + 1] : undefined
          queueMicrotask(() => {
            if (cookieFile) fs.writeFileSync(cookieFile, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tx\n', 'utf8')
            child.stderr!.emit('data', Buffer.from('ERROR: [youtube] abcdefghijk: Unable to download webpage: HTTP Error 403: Forbidden\n'))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })
      await expect(standaloneRunner.resolve(url, false)).rejects.toMatchObject({ failure: { code: 'http-403' } })
      expect((await store.status()).youtube.loggedIn).toBe(true)

      // 2. WARNING: cookies are no longer valid + ERROR: HTTP 403 invalidates persisted cookies.
      const invalidatedRunner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn(() => {
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          queueMicrotask(() => {
            child.stderr!.emit('data', Buffer.from(
              'WARNING: [youtube] The provided YouTube account cookies are no longer valid.\n'
              + 'ERROR: [youtube] abcdefghijk: Unable to download webpage: HTTP Error 403: Forbidden\n',
            ))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })
      await expect(invalidatedRunner.resolve(url, false)).rejects.toMatchObject({ code: 'cookies-invalidated' })
      expect((await store.status()).youtube.loggedIn).toBe(false)

      // 3. WARNING: cookies are no longer valid + generic non-auth ERROR (e.g. Requested format is not available)
      // with temp cookie file intact MUST NOT actively strip persisted LOGIN_INFO.
      seed()
      const formatErrorRunner = new YtDlpRunner({
        electronPath: '/fake/electron',
        networkRuntimePath: '/fake/network-runtime.cjs',
        cookies: store,
        spawn: vi.fn(() => {
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          queueMicrotask(() => {
            child.stderr!.emit('data', Buffer.from(
              'WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser\n'
              + 'ERROR: [youtube] abcdefghijk: Requested format is not available. Use --list-formats for a list of available formats\n',
            ))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })
      await expect(formatErrorRunner.resolve(url, false)).rejects.toMatchObject({ code: 'extractor-failed' })
      expect((await store.status()).youtube.loggedIn).toBe(true)
      expect(await store.withTemporaryCookies('youtube', async file => (file ? fs.readFileSync(file, 'utf8') : ''))).toContain('auth-403-check')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('passes --force-ipv4 on direct YouTube runs when manually enabled, never on proxy routes or Huya', async () => {
    const calls: Array<{ args: string[] }> = []
    const cookies = { withTemporaryCookies: vi.fn(async (_p, cb) => cb(undefined)) }
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      spawn: vi.fn((_exec, args) => {
        calls.push({ args: [...args] })
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stdout!.emit('data', metadataOutput(adaptiveFixture))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })

    const forceMedia = { ...DEFAULT_MEDIA_NETWORK, youtubeForceIpv4: true }
    // 1. Direct YouTube route receives --force-ipv4 and records strict IPv4 extraction binding.
    const directInfo = await runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'direct' }),
      media: forceMedia,
    })
    expect(calls[0]!.args).toContain('--force-ipv4')
    expect(getYouTubeExtractionBinding(directInfo)).toMatchObject({
      ipv4Preferred: true,
      ipv4Strict: true,
      extractionRouteKey: youtubeSingleRouteDigest({ kind: 'direct', ipFamily: 4, ipFamilyStrict: true }),
    })

    // 2. Proxied YouTube route NEVER receives --force-ipv4 even if youtubeForceIpv4 is enabled.
    const proxyInfo = await runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', false, {
      route: async () => ({ kind: 'http', proxyUrl: 'http://127.0.0.1:7890/' }),
      media: forceMedia,
    })
    expect(calls[1]!.args).not.toContain('--force-ipv4')
    expect(getYouTubeExtractionBinding(proxyInfo)).toMatchObject({ ipv4Preferred: false, ipv4Strict: false })

    // 3. Huya direct route NEVER receives --force-ipv4.
    await runner.resolve('https://www.huya.com/123456', false, {
      route: async () => ({ kind: 'direct' }),
      media: forceMedia,
    })
    expect(calls[2]!.args).not.toContain('--force-ipv4')
  })

  it('auto-detects broken IPv6 via fast probe and post-failure fallback, while never retrying tls-certificate or bot-check', async () => {
    const url = 'https://www.youtube.com/watch?v=abcdefghijk'
    const cookies = { withTemporaryCookies: vi.fn(async (_p, cb) => cb(undefined)) }

    // Case 1: Fast probe detects IPv6-first dual-stack where IPv6 fails and IPv4 succeeds -> first attempt uses --force-ipv4.
    const probeController = createDirectIpv4Controller({
      resolve: async () => ['2607:f8b0::200e', '142.250.72.142'],
      probeTls: async address => address === '142.250.72.142',
    })
    const probeArgs: string[][] = []
    const probeRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: probeController,
      spawn: vi.fn((_exec, args) => {
        probeArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stdout!.emit('data', metadataOutput(adaptiveFixture))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    const probedInfo = await probeRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }) })
    expect(probeArgs).toHaveLength(1)
    expect(probeArgs[0]).toContain('--force-ipv4')
    expect(probeController.isPreferred()).toBe(true)
    expect(getYouTubeExtractionBinding(probedInfo)).toMatchObject({
      ipv4Preferred: true,
      ipv4Strict: false,
      extractionRouteKey: youtubeSingleRouteDigest({ kind: 'direct', ipFamily: 4 }),
    })

    // Case 2: Probe skipped (IPv4-first), then yt-dlp fails with Winsock 10054 reset -> retries once with --force-ipv4 and caches preference.
    const fallbackController = createDirectIpv4Controller({
      resolve: async () => ['142.250.72.142', '2607:f8b0::200e'],
      probeTls: async () => false,
    })
    const fallbackArgs: string[][] = []
    const fallbackRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: fallbackController,
      spawn: vi.fn((_exec, args) => {
        fallbackArgs.push([...args])
        const attempt = fallbackArgs.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [WinError 10054] 远程主机强迫关闭了一个现有的连接\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    const recoveredInfo = await fallbackRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }) })
    expect(fallbackArgs).toHaveLength(2)
    expect(fallbackArgs[0]).not.toContain('--force-ipv4')
    expect(fallbackArgs[1]).toContain('--force-ipv4')
    expect(fallbackController.isPreferred()).toBe(true)
    expect(getYouTubeExtractionBinding(recoveredInfo)).toMatchObject({
      ipv4Preferred: true,
      ipv4Strict: false,
      extractionRouteKey: youtubeSingleRouteDigest({ kind: 'direct', ipFamily: 4 }),
    })

    // Case 3: tls-certificate and bot-check MUST NOT trigger IPv4 retry.
    for (const [stderr, expected] of [
      ['ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n', { failure: { stage: 'connect', code: 'tls-certificate' } }],
      ['ERROR: [youtube] abcdefghijk: Sign in to confirm you are not a bot\n', { code: 'bot-check' }],
    ] as const) {
      const noRetryController = createDirectIpv4Controller({
        resolve: async () => ['142.250.72.142', '2607:f8b0::200e'],
        probeTls: async () => false,
      })
      const noRetryCalls: string[][] = []
      const noRetryRunner = new YtDlpRunner({
        electronPath: '/electron.exe',
        networkRuntimePath: '/application/runtime/network-runtime.cjs',
        cookies,
        directIpv4: noRetryController,
        spawn: vi.fn((_exec, args) => {
          noRetryCalls.push([...args])
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          queueMicrotask(() => {
            child.stderr!.emit('data', Buffer.from(stderr))
            child.emit('close', 1)
          })
          return child
        }) as unknown as typeof spawn,
      })
      await expect(noRetryRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }) })).rejects.toMatchObject(expected)
      expect(noRetryCalls).toHaveLength(1)
      expect(noRetryController.isPreferred()).toBe(false)
    }
  })

  it.each([
    ["ERROR: Unable to download webpage: Failed to resolve 'www.youtube.com' ([Errno 11001] getaddrinfo failed)", 'connect', 'dns-failed'],
    ["ERROR: Unable to download webpage: HTTPSConnectionPool(host='www.youtube.com', port=443): Max retries exceeded (Caused by SSLError(SSLEOFError(8, 'UNEXPECTED_EOF_WHILE_READING')))", 'connect', 'tls-failed'],
    ["ERROR: Unable to download webpage: [WinError 10054] 远程主机强迫关闭了一个现有的连接", 'connect', 'connection-failed'],
    ["ERROR: Unable to download webpage: [WinError 10060] 连接尝试失败", 'connect', 'connection-timeout'],
  ])('classifies Windows/Python yt-dlp transport stderr as StreamFailureError without plain fallback: %s', async (stderr, stage, code) => {
    vi.mocked(locateYouTubePotProvider).mockResolvedValue({ pluginDir: '/private/provider/plugin', serverHome: '/private/provider/server' })
    const calls: string[][] = []
    const cookies = { withTemporaryCookies: vi.fn(async (_p, cb) => cb(undefined)) }
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      spawn: vi.fn((_exec, args) => {
        calls.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stderr!.emit('data', Buffer.from(`${stderr}\n`))
          child.emit('close', 1)
        })
        return child
      }) as unknown as typeof spawn,
    })
    await expect(runner.resolve('https://www.youtube.com/watch?v=abcdefghijk', true, { route: async () => ({ kind: 'direct' }) }))
      .rejects.toMatchObject({ name: 'StreamFailureError', failure: { stage, code } })
    expect(calls).toHaveLength(1)
  })

  it('drops stale auto IPv4 preference on IPv6-only networks or failed IPv4 retries, and blocks stale generation writes', async () => {
    const url = 'https://www.youtube.com/watch?v=abcdefghijk'
    const cookies = { withTemporaryCookies: vi.fn(async (_p, cb) => cb(undefined)) }

    // 1. Auto preference was cached while dual-stack, then network changes to IPv6-only:
    //    yt-dlp clears stale preference and runs directly without --force-ipv4.
    let dnsRecords = ['2607:f8b0::200e']
    const ipv6OnlyController = createDirectIpv4Controller({
      resolve: async () => dnsRecords,
      probeTls: async () => false,
    })
    ipv6OnlyController.markPreferred()
    expect(ipv6OnlyController.isPreferred()).toBe(true)
    const ipv6OnlyArgs: string[][] = []
    const ipv6OnlyRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: ipv6OnlyController,
      spawn: vi.fn((_exec, args) => {
        ipv6OnlyArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stdout!.emit('data', metadataOutput(adaptiveFixture))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    const ipv6Info = await ipv6OnlyRunner.resolve(url, false, { route: async () => ({ kind: 'direct', ipFamily: 4 }) })
    expect(ipv6OnlyArgs).toHaveLength(1)
    expect(ipv6OnlyArgs[0]).not.toContain('--force-ipv4')
    expect(ipv6OnlyController.isPreferred()).toBe(false)
    expect(getYouTubeExtractionBinding(ipv6Info)).toMatchObject({
      ipv4Preferred: false,
      ipv4Strict: false,
      extractionRouteKey: youtubeSingleRouteDigest({ kind: 'direct' }),
    })

    // 2. Cached auto IPv4 fails on direct transport reset -> clears stale preference and retries once without --force-ipv4.
    dnsRecords = ['142.250.72.142', '2607:f8b0::200e']
    const staleAutoController = createDirectIpv4Controller({
      resolve: async () => dnsRecords,
      probeTls: async () => false,
    })
    staleAutoController.markPreferred()
    const staleAutoArgs: string[][] = []
    const staleAutoRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: staleAutoController,
      spawn: vi.fn((_exec, args) => {
        staleAutoArgs.push([...args])
        const attempt = staleAutoArgs.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [WinError 10051] 向一个无法连接的网络尝试了一个套接字操作\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    const staleRecovered = await staleAutoRunner.resolve(url, false, { route: async () => ({ kind: 'direct', ipFamily: 4 }) })
    expect(staleAutoArgs).toHaveLength(2)
    expect(staleAutoArgs[0]).toContain('--force-ipv4')
    expect(staleAutoArgs[1]).not.toContain('--force-ipv4')
    expect(staleAutoController.isPreferred()).toBe(false)
    expect(getYouTubeExtractionBinding(staleRecovered)).toMatchObject({
      ipv4Preferred: false,
      ipv4Strict: false,
      extractionRouteKey: youtubeSingleRouteDigest({ kind: 'direct' }),
    })

    // 3. Concurrent invalidate() while a post-failure IPv4 retry is in flight must not let the stale retry re-populate preference.
    const raceController = createDirectIpv4Controller({
      resolve: async () => ['142.250.72.142', '2607:f8b0::200e'],
      probeTls: async () => false,
    })
    let raceAttempt = 0
    const raceRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: raceController,
      spawn: vi.fn(() => {
        raceAttempt++
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (raceAttempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [WinError 10054] 远程主机强迫关闭了一个现有的连接\n'))
            child.emit('close', 1)
          } else {
            raceController.invalidate()
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    await raceRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }) })
    expect(raceAttempt).toBe(2)
    expect(raceController.isPreferred()).toBe(false)
  })

  it('enables NODE_USE_SYSTEM_CA for child JS runtimes and auto-falls back to --compat-options no-certifi on tls-certificate', async () => {
    const url = 'https://www.youtube.com/watch?v=abcdefghijk'
    const cookies = { withTemporaryCookies: vi.fn(async (_p, cb) => cb('/private/copy.txt')) }
    const systemCa = createSystemCaController({ platform: 'win32' })
    const launches: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = []
    const runner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa,
      spawn: vi.fn((_exec, args, opts) => {
        launches.push({ args: [...args], env: opts?.env })
        const attempt = launches.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })

    // 1. First logged-in extraction fails with certifi, automatically retries with --compat-options no-certifi, and caches preference.
    const first = await runner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(first).toEqual(adaptiveFixture)
    expect(launches).toHaveLength(2)
    expect(launches[0]!.env?.NODE_USE_SYSTEM_CA).toBe('1')
    expect(launches[0]!.args).not.toContain('--compat-options')
    expect(launches[0]!.args).not.toContain('--no-check-certificates')
    expect(launches[1]!.args).toContain('--compat-options')
    expect(launches[1]!.args).toContain('no-certifi')
    expect(launches[1]!.args).not.toContain('--no-check-certificates')
    expect(systemCa.isPreferred()).toBe(true)

    // 2. Subsequent extraction reuses cached system-CA mode directly on attempt 1.
    await runner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(launches).toHaveLength(3)
    expect(launches[2]!.args).toContain('no-certifi')

    // 3. Truly untrusted cert still fails cleanly after one fallback attempt without disabling TLS verification.
    const failSystemCa = createSystemCaController({ platform: 'win32' })
    const failArgs: string[][] = []
    const failRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa: failSystemCa,
      spawn: vi.fn((_exec, args) => {
        failArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
          child.emit('close', 1)
        })
        return child
      }) as unknown as typeof spawn,
    })
    await expect(failRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }))
      .rejects.toMatchObject({ name: 'StreamFailureError', failure: { stage: 'connect', code: 'tls-certificate' } })
    expect(failArgs).toHaveLength(2)
    expect(failArgs.every(argv => !argv.includes('--no-check-certificates'))).toBe(true)
    expect(failSystemCa.isPreferred()).toBe(false)

    // 4. Cached system-CA mode hitting tls-certificate falls back once to certifi and clears stale preference.
    const flipSystemCa = createSystemCaController({ platform: 'win32' })
    flipSystemCa.markPreferred()
    const flipArgs: string[][] = []
    const flipRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa: flipSystemCa,
      spawn: vi.fn((_exec, args) => {
        flipArgs.push([...args])
        const attempt = flipArgs.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    await flipRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(flipArgs).toHaveLength(2)
    expect(flipArgs[0]).toContain('no-certifi')
    expect(flipArgs[1]).not.toContain('no-certifi')
    expect(flipSystemCa.isPreferred()).toBe(false)

    // 5. Combined direct IPv4 fallback + system-CA fallback heals in one resolve call, and macOS caBundle lease sets SSL_CERT_FILE and releases on exit.
    const comboIpv4 = createDirectIpv4Controller({ resolve: async () => ['142.250.72.142', '2607:f8b0::200e'], probeTls: async () => false })
    const leaseRelease = vi.fn()
    const comboCa = {
      ...createSystemCaController({ platform: 'win32' }),
      acquireCaBundle: vi.fn(async () => ({ path: '/tmp/fy1sync-ca/cacert.pem', release: leaseRelease })),
    }
    const comboLaunches: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = []
    const comboRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: comboIpv4,
      systemCa: comboCa,
      spawn: vi.fn((_exec, args, opts) => {
        comboLaunches.push({ args: [...args], env: opts?.env })
        const attempt = comboLaunches.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [WinError 10054] 远程主机强迫关闭了一个现有的连接\n'))
            child.emit('close', 1)
          } else if (attempt === 2) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    await comboRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(comboLaunches).toHaveLength(3)
    expect(comboLaunches[1]!.args).toContain('--force-ipv4')
    expect(comboLaunches[1]!.args).not.toContain('no-certifi')
    expect(comboLaunches[2]!.args).toContain('--force-ipv4')
    expect(comboLaunches[2]!.args).toContain('no-certifi')
    expect(comboLaunches[2]!.env?.SSL_CERT_FILE).toBe('/tmp/fy1sync-ca/cacert.pem')
    expect(leaseRelease).toHaveBeenCalledTimes(1)
    expect(comboIpv4.isPreferred()).toBe(true)
    expect(comboCa.isPreferred()).toBe(true)

    // 6. Reverse combo: tls-certificate switches to system CA -> hits WinError 10054 -> IPv4 retry RETAINS --compat-options no-certifi and persists both.
    const revIpv4 = createDirectIpv4Controller({ resolve: async () => ['142.250.72.142', '2607:f8b0::200e'], probeTls: async () => false })
    const revCa = createSystemCaController({ platform: 'win32' })
    const revArgs: string[][] = []
    const revRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: revIpv4,
      systemCa: revCa,
      spawn: vi.fn((_exec, args) => {
        revArgs.push([...args])
        const attempt = revArgs.length
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (attempt === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else if (attempt === 2) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [WinError 10054] 远程主机强迫关闭了一个现有的连接\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    await revRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(revArgs).toHaveLength(3)
    expect(revArgs[1]).toContain('no-certifi')
    expect(revArgs[1]).not.toContain('--force-ipv4')
    expect(revArgs[2]).toContain('--force-ipv4')
    expect(revArgs[2]).toContain('no-certifi')
    expect(revIpv4.isPreferred()).toBe(true)
    expect(revCa.isPreferred()).toBe(true)

    // 7. Unauthenticated run passing --no-check-certificates must NOT trigger CA fallback or cache systemCa preference.
    const noCheckCa = createSystemCaController({ platform: 'win32' })
    const noCheckArgs: string[][] = []
    const noCheckRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: vi.fn(async (_p, cb) => cb(undefined)) },
      systemCa: noCheckCa,
      spawn: vi.fn((_exec, args) => {
        noCheckArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
          child.emit('close', 1)
        })
        return child
      }) as unknown as typeof spawn,
    })
    await expect(noCheckRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK }))
      .rejects.toMatchObject({ name: 'StreamFailureError', failure: { stage: 'connect', code: 'tls-certificate' } })
    expect(noCheckArgs).toHaveLength(1)
    expect(noCheckArgs[0]).toContain('--no-check-certificates')
    expect(noCheckCa.isPreferred()).toBe(false)

    // 8. Concurrent invalidate() during async route lookup prevents stale CA retry from repopulating systemCa cache.
    const genRaceCa = createSystemCaController({ platform: 'win32' })
    let genRaceCalls = 0
    const genRaceRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa: genRaceCa,
      spawn: vi.fn(() => {
        genRaceCalls++
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (genRaceCalls === 1) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    await genRaceRunner.resolve(url, false, {
      route: async () => {
        // Invalidate after run() captured caGen at entry, before child spawns.
        genRaceCa.invalidate()
        return { kind: 'direct' }
      },
      media: DEFAULT_MEDIA_NETWORK,
    })
    expect(genRaceCalls).toBe(2)
    expect(genRaceCa.isPreferred()).toBe(false)

    // 9. Safari recoverHls hitting tls-certificate propagates so CA fallback retries with system CA.
    const safariCa = createSystemCaController({ platform: 'win32' })
    const safariArgs: string[][] = []
    const unplayableLive = { id: 'abcdefghijk', is_live: true, live_status: 'is_live', formats: [] }
    const safariRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa: safariCa,
      spawn: vi.fn((_exec, args) => {
        safariArgs.push([...args])
        const isSafari = args.includes('youtube:player_client=web_safari')
        const hasNoCertifi = args.includes('no-certifi')
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          if (!isSafari) {
            child.stdout!.emit('data', metadataOutput(unplayableLive))
            child.emit('close', 0)
          } else if (!hasNoCertifi) {
            child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
            child.emit('close', 1)
          } else {
            child.stdout!.emit('data', metadataOutput(adaptiveFixture))
            child.emit('close', 0)
          }
        })
        return child
      }) as unknown as typeof spawn,
    })
    const safariRecovered = await safariRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
    expect(youtubeFormats(safariRecovered).length).toBeGreaterThan(0)
    expect(safariCa.isPreferred()).toBe(true)
    expect(safariArgs.some(argv => argv.includes('youtube:player_client=web_safari') && argv.includes('no-certifi'))).toBe(true)

    // 10. Aborting while acquireCaBundle() is pending still releases a late-resolving lease (prevents macOS dir leak).
    let resolveLateLease!: (lease: { path: string; release: () => void }) => void
    const lateLeaseRelease = vi.fn()
    const baseAbortCa = createSystemCaController({ platform: 'win32' })
    baseAbortCa.markPreferred()
    const abortCa = {
      ...baseAbortCa,
      acquireCaBundle: vi.fn(() => new Promise<{ path: string; release: () => void }>(resolve => { resolveLateLease = resolve })),
    }
    const abortSignal = new AbortController()
    const abortRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      systemCa: abortCa,
      spawn: vi.fn() as unknown as typeof spawn,
    })
    const pendingAbortRun = abortRunner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK, signal: abortSignal.signal })
    await vi.waitFor(() => expect(abortCa.acquireCaBundle).toHaveBeenCalledTimes(1))
    abortSignal.abort()
    await expect(pendingAbortRun).rejects.toMatchObject({ code: 'cancelled' })
    resolveLateLease({ path: '/tmp/fy1sync-ca-late/cacert.pem', release: lateLeaseRelease })
    await vi.waitFor(() => expect(lateLeaseRelease).toHaveBeenCalledTimes(1))

    // 11. Concurrent directIpv4.invalidate() during async route lookup must not let the stale request probe and write to the new generation.
    const probeTls = vi.fn(async (address: string) => !address.includes(':'))
    const staleRouteIpv4 = createDirectIpv4Controller({ resolve: async () => ['142.250.72.142', '2607:f8b0::200e'], probeTls })
    const staleRouteArgs: string[][] = []
    const staleRouteRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies,
      directIpv4: staleRouteIpv4,
      spawn: vi.fn((_exec, args) => {
        staleRouteArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stdout!.emit('data', metadataOutput(adaptiveFixture))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    await staleRouteRunner.resolve(url, false, {
      route: async () => {
        staleRouteIpv4.invalidate()
        return { kind: 'direct', ipFamily: 4 as const }
      },
      media: DEFAULT_MEDIA_NETWORK,
    })
    expect(probeTls).not.toHaveBeenCalled()
    expect(staleRouteArgs).toHaveLength(1)
    expect(staleRouteArgs[0]).not.toContain('--force-ipv4')
    expect(staleRouteIpv4.isPreferred()).toBe(false)

    // 12. When cookies vanish before a CA fallback retry (switching child to --no-check-certificates), success must not mutate systemCa cache in either direction.
    for (const startPreferred of [false, true]) {
      const ca = createSystemCaController({ platform: 'win32' })
      if (startPreferred) ca.markPreferred()
      let cookieAttempt = 0
      const flakyCookies = {
        withTemporaryCookies: async <T,>(_platform: string, cb: (cookiePath: string | undefined) => Promise<T>) => {
          cookieAttempt++
          return cb(cookieAttempt === 1 ? '/tmp/cookies.txt' : undefined)
        },
      }
      const retryArgs: string[][] = []
      const runner = new YtDlpRunner({
        electronPath: '/electron.exe',
        networkRuntimePath: '/application/runtime/network-runtime.cjs',
        cookies: flakyCookies,
        systemCa: ca,
        spawn: vi.fn((_exec, args) => {
          retryArgs.push([...args])
          const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
          queueMicrotask(() => {
            if (retryArgs.length === 1) {
              child.stderr!.emit('data', Buffer.from('ERROR: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n'))
              child.emit('close', 1)
            } else {
              child.stdout!.emit('data', metadataOutput(adaptiveFixture))
              child.emit('close', 0)
            }
          })
          return child
        }) as unknown as typeof spawn,
      })
      await runner.resolve(url, false, { route: async () => ({ kind: 'direct' }), media: DEFAULT_MEDIA_NETWORK })
      expect(retryArgs).toHaveLength(2)
      expect(retryArgs[0]).not.toContain('--no-check-certificates')
      expect(retryArgs[1]).toContain('--no-check-certificates')
      expect(ca.isPreferred()).toBe(startPreferred)
    }
  })

  it('strictly isolates allowGenericAnonymous mode (zero cookies/JS/plugins, blocks private/loopback hosts and DNS rebinding, handles null formats)', async () => {
    // 1. Target classifier rejects loopback, private IPv4/IPv6, local suffixes, non-HTTP(S), and credentials.
    expect(classifyYtDlpGenericTarget('https://kick.com/xqc')).toBe('generic')
    expect(classifyYtDlpGenericTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('generic')
    expect(classifyYtDlpGenericTarget('http://live.nicovideo.jp/watch/lv123')).toBe('generic')
    expect(classifyYtDlpGenericTarget('http://localhost:8080/live')).toBeNull()
    expect(classifyYtDlpGenericTarget('http://127.0.0.1/live')).toBeNull()
    expect(classifyYtDlpGenericTarget('http://192.168.1.10/live')).toBeNull()
    expect(classifyYtDlpGenericTarget('http://169.254.169.254/latest/meta-data')).toBeNull()
    expect(classifyYtDlpGenericTarget('http://[::1]:8080/live')).toBeNull()
    expect(classifyYtDlpGenericTarget('http://printer.local/stream')).toBeNull()
    expect(classifyYtDlpGenericTarget('file:///etc/passwd')).toBeNull()
    expect(classifyYtDlpGenericTarget('https://user:pass@kick.com/xqc')).toBeNull()

    // 2. Direct DNS rebinding to a private IP is blocked BEFORE spawning yt-dlp.
    const cookiesSpy = vi.fn(async () => { throw new Error('cookies must never be touched in generic mode') })
    const rebindSpawn = vi.fn() as unknown as typeof spawn
    const rebindRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: cookiesSpy },
      spawn: rebindSpawn,
      resolveDns: async () => ['127.0.0.1'],
    })
    await expect(
      rebindRunner.resolve('https://rebind.example.com/live', true, { route: async () => ({ kind: 'direct' }) }, undefined, { allowGenericAnonymous: true }),
    ).rejects.toMatchObject({ failure: { code: 'host-not-allowed' } })
    expect(rebindSpawn).not.toHaveBeenCalled()
    expect(cookiesSpy).not.toHaveBeenCalled()

    // 3. Even a YouTube URL in allowGenericAnonymous mode runs strictly anonymous with zero cookies,
    // zero JS runtime, zero plugins, GENERIC_METADATA_TEMPLATE, and tolerates formats: null.
    const capturedArgs: string[][] = []
    const okRunner = new YtDlpRunner({
      electronPath: '/electron.exe',
      networkRuntimePath: '/application/runtime/network-runtime.cjs',
      cookies: { withTemporaryCookies: cookiesSpy },
      resolveDns: async () => ['93.184.216.34'],
      spawn: vi.fn((_exec, args) => {
        capturedArgs.push([...args])
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() }) as unknown as ChildProcess
        queueMicrotask(() => {
          child.stdout!.emit('data', Buffer.from(JSON.stringify({
            metadata: { id: 'vid1', title: 'Single Format', url: 'https://cdn.example.com/single.mp4', protocol: 'https', ext: 'mp4' },
            formats: null,
          })))
          child.emit('close', 0)
        })
        return child
      }) as unknown as typeof spawn,
    })
    const info = await okRunner.resolve(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      true,
      { route: async () => ({ kind: 'direct' }) },
      undefined,
      { allowGenericAnonymous: true },
    ) as Record<string, unknown>
    expect(cookiesSpy).not.toHaveBeenCalled()
    expect(getYouTubeExtractionBinding(info)).toBeUndefined()
    expect(info.url).toBe('https://cdn.example.com/single.mp4')
    expect(info.formats).toEqual([])
    expect(capturedArgs).toHaveLength(1)
    expect(capturedArgs[0]).toContain('--no-cookies')
    expect(capturedArgs[0]).toContain('--no-plugin-dirs')
    expect(capturedArgs[0]).toContain('--no-js-runtimes')
    expect(capturedArgs[0]).toContain('--no-remote-components')
    expect(capturedArgs[0]).toContain(GENERIC_METADATA_TEMPLATE)
    expect(capturedArgs[0]).not.toContain('--cookies')
    expect(capturedArgs[0]).not.toContain('--js-runtimes')
  })
})
