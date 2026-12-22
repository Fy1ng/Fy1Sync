import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPlugin, createZipBuffer } from './build-plugins.mjs'

const rootDir = fileURLToPath(new URL('../', import.meta.url))

export { createZipBuffer }

export async function buildPilotPlugin(options = {}) {
  const pluginSrcDir = options.pluginSrcDir ?? path.join(rootDir, 'plugins', 'douyu-ex-pilot')
  const outDir = options.outDir ?? path.join(rootDir, 'dist', 'plugins', 'douyu-ex-pilot')
  const archivePath = options.archivePath ?? path.join(rootDir, 'dist', 'plugins', 'douyu-ex-pilot.fy')
  return buildPlugin({
    ...options,
    pluginSrcDir,
    dirName: options.dirName ?? 'douyu-ex-pilot',
    outDir,
    archivePath,
  })
}

const isDirectCli = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()

if (isDirectCli) {
  const result = await buildPilotPlugin()
  console.log(`Built pilot plugin: ${result.outDir}`)
  console.log(`Packed archive:     ${result.archivePath} (${result.bytes} bytes, ${result.files.length} files)`)
}
