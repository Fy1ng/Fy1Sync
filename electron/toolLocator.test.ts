import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { locateTool, locateYouTubePotProvider, ToolError } from './toolLocator'

const roots: string[] = []
async function fixture(name = 'ffmpeg', platform: NodeJS.Platform = process.platform): Promise<{ root: string; file: string }> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'syncer-tool-')))
  roots.push(root)
  const file = path.join(root, platform === 'win32' ? `${name}.exe` : name)
  await writeFile(file, 'fixture only, never execute')
  await chmod(file, 0o700)
  return { root, file }
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

describe('tool locator', () => {
  it.each(['win32', 'darwin'] as const)('resolves all native bundled filenames on %s', async platform => {
    const f = await fixture('yt-dlp', platform)
    await mkdir(path.join(f.root, 'ffmpeg'))
    for (const tool of ['ffmpeg', 'ffprobe'] as const) {
      const file = path.join(f.root, 'ffmpeg', platform === 'win32' ? `${tool}.exe` : tool)
      await writeFile(file, 'fixture only, never execute')
      await chmod(file, 0o700)
      expect(await locateTool(tool, {}, {}, { bundledDir: f.root, platform })).toBe(file)
    }
    expect(await locateTool('yt-dlp', {}, {}, { bundledDir: f.root, platform })).toBe(f.file)
  })
  it.each(['win32', 'darwin'] as const)('rejects the other platform bundle instead of using PATH on %s', async platform => {
    const other = await fixture('yt-dlp', platform === 'win32' ? 'darwin' : 'win32')
    const fallback = await fixture('yt-dlp', platform)
    await expect(locateTool('yt-dlp', {}, { PATH: fallback.root }, { bundledDir: other.root, platform }))
      .rejects.toMatchObject({ code: 'tool-not-executable' })
  })
  it.skipIf(process.platform === 'win32')('rejects a macOS tool without execute permission', async () => {
    const f = await fixture('yt-dlp', 'darwin')
    await chmod(f.file, 0o600)
    await expect(locateTool('yt-dlp', {}, {}, { bundledDir: f.root, platform: 'darwin' }))
      .rejects.toMatchObject({ code: 'tool-not-executable' })
  })
  it('prefers explicit settings over environment and PATH', async () => {
    const a = await fixture(), b = await fixture()
    expect(await locateTool('ffmpeg', { ffmpegPath: a.file }, { STREAM_SYNC_FFMPEG: b.file, PATH: b.root })).toBe(a.file)
  })
  it('prefers settings and environment before managed and bundled tools', async () => {
    const external = await fixture('yt-dlp'), managed = await fixture('yt-dlp'), bundled = await fixture('yt-dlp')
    const context = { bundledDir: bundled.root, managedYtdlp: async () => managed.file }
    expect(await locateTool('yt-dlp', { ytdlpPath: external.file }, {}, context)).toBe(external.file)
    expect(await locateTool('yt-dlp', {}, { STREAM_SYNC_YTDLP: external.file }, context)).toBe(external.file)
    expect(await locateTool('yt-dlp', {}, {}, context)).toBe(managed.file)
    expect(await locateTool('yt-dlp', {}, {}, { ...context, managedYtdlp: async () => undefined })).toBe(bundled.file)
  })
  it('does not use PATH when the packaged bundle is damaged', async () => {
    const fallback = await fixture('yt-dlp')
    await expect(locateTool('yt-dlp', {}, { PATH: fallback.root }, { bundledDir: path.join(fallback.root, 'missing') })).rejects.toMatchObject({ code: 'tool-not-executable' })
    expect(await locateTool('yt-dlp', {}, { PATH: fallback.root })).toBe(fallback.file)
  })
  it.each(['ffmpeg', 'ffprobe', 'yt-dlp'] as const)('uses the dedicated environment variable for %s', async tool => {
    const f = await fixture(tool)
    const key = tool === 'yt-dlp' ? 'STREAM_SYNC_YTDLP' : `STREAM_SYNC_${tool.toUpperCase()}`
    expect(await locateTool(tool, {}, { [key]: f.file })).toBe(f.file)
  })
  it('searches absolute PATH directories and handles Windows Path casing', async () => {
    const f = await fixture('ffprobe')
    expect(await locateTool('ffprobe', {}, { Path: [path.join(f.root, 'missing'), '.', '', f.root].join(path.delimiter) })).toBe(f.file)
  })
  it('reports a configured missing file instead of falling back silently', async () => {
    const f = await fixture()
    await expect(locateTool('ffmpeg', { ffmpegPath: path.join(f.root, 'missing.exe') }, { PATH: f.root })).rejects.toMatchObject({ code: 'tool-not-executable', tool: 'ffmpeg' })
  })
  it.each(['relative/tool.exe', 'bad\0name'])('rejects a non-absolute or malformed configured path', async candidate => {
    await expect(locateTool('ffmpeg', { ffmpegPath: candidate }, {})).rejects.toMatchObject({ code: 'tool-invalid-path' })
  })
  it('rejects directories', async () => {
    const f = await fixture()
    const directory = path.join(f.root, 'directory.exe')
    await mkdir(directory)
    await expect(locateTool('ffmpeg', { ffmpegPath: directory }, {})).rejects.toMatchObject({ code: 'tool-not-executable' })
  })
  it('returns a serializable structured missing-tool error without environment values', async () => {
    try { await locateTool('yt-dlp', {}, { PATH: 'private-relative-path' }, { platform: 'linux' }) } catch (error) {
      expect(error).toBeInstanceOf(ToolError)
      expect(JSON.parse(JSON.stringify(error))).toMatchObject({ code: 'tool-missing', tool: 'yt-dlp' })
      expect(String(error)).not.toContain('private-relative-path')
      return
    }
    throw new Error('expected missing tool')
  })
  it.skipIf(process.platform !== 'win32')('rejects batch scripts that would require a shell', async () => {
    const f = await fixture()
    const batch = path.join(f.root, 'ffmpeg.cmd')
    await writeFile(batch, 'exit /b 0')
    await expect(locateTool('ffmpeg', { ffmpegPath: batch }, {})).rejects.toMatchObject({ code: 'tool-not-executable' })
  })
})

describe('optional YouTube PO token script locator', () => {
  it('requires both explicit provider paths without PATH discovery', async () => {
    const f = await fixture()
    expect(await locateYouTubePotProvider({ PATH: f.root })).toBeUndefined()
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: f.root })).toBeUndefined()
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_SERVER_HOME: f.root })).toBeUndefined()
  })

  it('resolves readable provider directories with the one-shot script', async () => {
    const f = await fixture()
    const plugin = path.join(f.root, 'plugins')
    const server = path.join(f.root, 'server home')
    await mkdir(plugin)
    await mkdir(path.join(server, 'build'), { recursive: true })
    await writeFile(path.join(server, 'build', 'generate_once.js'), '// fixture only')
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: plugin, STREAM_SYNC_POT_SERVER_HOME: server }))
      .toEqual({ pluginDir: plugin, serverHome: server })
  })

  it('silently leaves HLS available for missing or incomplete provider installations', async () => {
    const f = await fixture()
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: f.root, STREAM_SYNC_POT_SERVER_HOME: f.root })).toBeUndefined()
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: f.file, STREAM_SYNC_POT_SERVER_HOME: f.root })).toBeUndefined()
  })

  it('uses prepared development resources without changing packaged resource precedence', async () => {
    const f = await fixture()
    const providerDir = path.join(f.root, 'prepared-provider')
    const plugin = path.join(providerDir, 'plugin'), server = path.join(providerDir, 'server')
    await mkdir(plugin, { recursive: true })
    await mkdir(path.join(server, 'build'), { recursive: true })
    await writeFile(path.join(server, 'build', 'generate_once.js'), '// fixture only')
    expect(await locateYouTubePotProvider({}, { providerDir })).toEqual({ pluginDir: plugin, serverHome: server })
    expect(await locateYouTubePotProvider({}, { providerDir, bundledDir: path.join(f.root, 'broken-package') })).toBeUndefined()
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: plugin }, { providerDir })).toBeUndefined()
  })

  it.each(['relative', 'bad\0path', '/unsafe;path', '/unsafe,path', '/unsafe\npath'])('rejects invalid provider argument path %s', async candidate => {
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: candidate, STREAM_SYNC_POT_SERVER_HOME: candidate })).toBeUndefined()
  })

  it('rejects provider symlinks whose realpath contains comma or semicolon characters', async () => {
    const f = await fixture()
    const plugin = path.join(f.root, 'plugin')
    const realServer = path.join(f.root, 'server,unsafe')
    const linkServer = path.join(f.root, 'server-link')
    await mkdir(plugin)
    await mkdir(path.join(realServer, 'build'), { recursive: true })
    await writeFile(path.join(realServer, 'build', 'generate_once.js'), '// fixture only')
    await symlink(realServer, linkServer, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await locateYouTubePotProvider({ STREAM_SYNC_POT_PLUGIN_DIR: plugin, STREAM_SYNC_POT_SERVER_HOME: linkServer })).toBeUndefined()
  })
})
