/**
 * Stage 1 Electron 44.9.3 runtime Windows handle-lock verification.
 *
 * Run under the bundled Electron binary with ELECTRON_RUN_AS_NODE=1 so file-handle
 * deletion semantics (BufferManager old-segment eviction + quality-switch cleanup `rm -rf`
 * while Node reads segments via short-lived `readFile` and pipes to FFmpeg) are verified
 * in the exact Electron 44.9.3 Node runtime, not only system Node.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const bundledFfmpeg = process.env.STREAM_SYNC_FFMPEG?.trim()
  || path.join(repoRoot, '.packaging', 'tools', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const fixtureFfmpeg = process.env.STREAM_SYNC_FIXTURE_FFMPEG?.trim() || 'ffmpeg'

function run(tool, args, cwd) {
  execFileSync(tool, args, { cwd, windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] })
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fy1-electron-lock-'))
  try {
    const result = {
      electronVersion: process.versions.electron ?? null,
      nodeVersion: process.versions.node,
      platform: process.platform,
      openHandleDeleteFileOk: false,
      openHandleDeleteDirOk: false,
      shortLivedReadLoopReads: 0,
      evictionDeletions: 0,
      evictionEbusyErrors: 0,
      qualitySwitchCleanupCount: 0,
      qualitySwitchCleanupErrors: 0,
      ffmpegPipeMuxExitCode: null,
    }

    // 1. Direct test inside Electron 44 runtime: delete a file & its parent directory
    // while Electron's own Node process holds an open read FD.
    const directDir = path.join(root, 'direct-open-delete')
    await mkdir(directDir, { recursive: true })
    const directFile = path.join(directDir, 'seg.ts')
    await writeFile(directFile, Buffer.alloc(256 * 1024, 0x47))
    const fh = await open(directFile, 'r')
    try {
      await rm(directFile, { force: true })
      result.openHandleDeleteFileOk = true
    } finally {
      await fh.close()
    }
    const fh2 = await open(path.join(directDir, 'seg2.ts'), 'w+')
    await fh2.write(Buffer.alloc(64 * 1024, 0x47))
    await fh2.close()
    const fhRead = await open(path.join(directDir, 'seg2.ts'), 'r')
    try {
      await rm(directDir, { recursive: true, force: true })
      result.openHandleDeleteDirOk = true
    } catch (error) {
      result.openHandleDeleteDirOk = false
      result.openHandleDeleteDirError = error.code ?? error.message
    } finally {
      await fhRead.close()
      await rm(directDir, { recursive: true, force: true }).catch(() => {})
    }

    // 2. Realistic stress test: short-lived `readFile` feeding a real bundled FFmpeg
    // via `pipe:0` while a concurrent evictor deletes old segments (`rm`) and triggers
    // repeated role-directory `rm -rf` cleanups (simulating BufferManager eviction +
    // quality switch cleanup).
    const srcMp4 = path.join(root, 'sample.mp4')
    run(fixtureFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=8:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      srcMp4,
    ], root)

    const segDir = path.join(root, 'segments')
    await mkdir(segDir, { recursive: true })
    run(bundledFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', srcMp4, '-c', 'copy',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
      '-hls_segment_filename', path.join(segDir, 'seg_%03d.ts').replace(/\\/g, '/'),
      path.join(segDir, 'index.m3u8').replace(/\\/g, '/'),
    ], root)
    const templateSegs = (await readdir(segDir)).filter(f => f.endsWith('.ts')).sort()
    const templateBytes = await Promise.all(templateSegs.map(f => readFile(path.join(segDir, f))))

    const outDir = path.join(root, 'cast-out')
    await mkdir(outDir, { recursive: true })
    const ff = spawn(bundledFfmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-protocol_whitelist', 'pipe',
      '-f', 'mpegts', '-i', 'pipe:0',
      '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6',
      '-hls_segment_filename', path.join(outDir, 'out_%03d.ts').replace(/\\/g, '/'),
      path.join(outDir, 'index.m3u8').replace(/\\/g, '/'),
    ], { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    ff.stdin.on('error', () => {})

    // Run 5 cycles of simulated role buffer creation -> concurrent high-frequency readFile +
    // immediate eviction rm -> full directory rm -rf cleanup.
    for (let cycle = 0; cycle < 5; cycle++) {
      const roleDir = path.join(root, `role-cycle-${cycle}`)
      await mkdir(roleDir, { recursive: true })
      const files = []
      for (let i = 0; i < 20; i++) {
        const f = path.join(roleDir, `segment_0_${String(i).padStart(9, '0')}.ts`)
        await writeFile(f, templateBytes[i % templateBytes.length])
        files.push(f)
      }

      // Concurrent reader (short-lived readFile -> FFmpeg pipe) & evictor (rm)
      const readerTask = (async () => {
        for (const f of files) {
          try {
            const bytes = await readFile(f)
            result.shortLivedReadLoopReads++
            if (!ff.stdin.destroyed && !ff.stdin.writableEnded) {
              if (!ff.stdin.write(bytes)) {
                await new Promise(resolve => ff.stdin.once('drain', resolve))
              }
            }
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
          }
        }
      })()

      const evictorTask = (async () => {
        for (let i = 0; i < 12; i++) {
          try {
            await rm(files[i], { force: true })
            result.evictionDeletions++
          } catch (error) {
            if (error.code === 'EBUSY' || error.code === 'EPERM') result.evictionEbusyErrors++
            else throw error
          }
        }
      })()

      await Promise.all([readerTask, evictorTask])

      // Simulate quality-switch cleanup (`rm(session.directory, { recursive: true, force: true })`)
      try {
        await rm(roleDir, { recursive: true, force: true })
        result.qualitySwitchCleanupCount++
      } catch (error) {
        result.qualitySwitchCleanupErrors++
        result.lastCleanupError = error.code ?? error.message
      }
    }

    ff.stdin.end()
    result.ffmpegPipeMuxExitCode = await new Promise(resolve => ff.once('close', code => resolve(code)))

    console.log(JSON.stringify(result, null, 2))
    if (
      result.evictionEbusyErrors !== 0
      || result.qualitySwitchCleanupErrors !== 0
      || result.ffmpegPipeMuxExitCode !== 0
      || !result.openHandleDeleteFileOk
    ) {
      process.exitCode = 1
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
