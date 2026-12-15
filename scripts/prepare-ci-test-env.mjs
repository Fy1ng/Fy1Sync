import { realpathSync } from 'node:fs'
import { appendFile, mkdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliArgs = process.argv.slice(2)
const tempOnly = cliArgs.includes('--temp-only')
if (cliArgs.some(arg => arg !== '--temp-only')) {
  throw new Error(`Unsupported argument: ${cliArgs.find(arg => arg !== '--temp-only')}`)
}

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)))
// Hosted Windows workspaces live on D:\a where D:\ grants broad write ACLs that fail strict
// ancestor-chain private-storage checks, while default TEMP uses an 8.3 RUNNER~1 alias.
// Resolving os.tmpdir() via native realpath yields the canonical long path under C:\Users\<user>\AppData\Local\Temp.
const baseTemp = process.platform === 'win32'
  ? realpathSync.native(os.tmpdir())
  : path.join(root, 'e2e', '.data')
const temporary = path.join(baseTemp, 'fy1sync-ci-temp')
await mkdir(temporary, { recursive: true })
const canonical = process.platform === 'win32' ? realpathSync.native(temporary) : await realpath(temporary)
if (!process.env.GITHUB_ENV) throw new Error('该脚本只准备 GitHub CI 测试环境')
if (tempOnly) {
  await appendFile(process.env.GITHUB_ENV, `TEMP=${canonical}\nTMP=${canonical}\nTMPDIR=${canonical}\n`)
  console.log('已配置项目内的规范临时目录')
  process.exit(0)
}
const ffmpeg = path.join(root, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const ffprobe = path.join(root, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')
if (!(await stat(ffmpeg)).isFile()) throw new Error('CI 媒体工具尚未准备')
if (!(await stat(ffprobe)).isFile()) throw new Error('CI 媒体探测工具尚未准备')
if (!process.env.STREAM_SYNC_FIXTURE_FFMPEG || !(await stat(process.env.STREAM_SYNC_FIXTURE_FFMPEG)).isFile()) throw new Error('CI 完整合成媒体编码器尚未准备')
for (const name of ['official.mp4', 'commentary.mp4']) if (!(await stat(path.join(root, 'public', 'test-sources', name))).isFile()) throw new Error('CI 合成媒体尚未准备')
await appendFile(process.env.GITHUB_ENV, `TEMP=${canonical}\nTMP=${canonical}\nTMPDIR=${canonical}\nSTREAM_SYNC_FFMPEG=${ffmpeg}\nSTREAM_SYNC_FFPROBE=${ffprobe}\n`)
console.log('已配置项目内的规范临时目录和独立测试媒体解码工具')
