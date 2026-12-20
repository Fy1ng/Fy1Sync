import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const SHARED_RUNTIME_IDS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]

async function buildSharedModuleShimMap() {
  const map = new Map()
  for (const id of SHARED_RUNTIME_IDS) {
    const sourceId = id === 'react/jsx-dev-runtime' ? 'react/jsx-runtime' : id
    const mod = await import(sourceId)
    const keys = new Set()
    for (const key of Object.keys(mod)) {
      if (key !== 'default' && key !== '__esModule' && VALID_IDENT.test(key)) keys.add(key)
    }
    if (mod.default && typeof mod.default === 'object') {
      for (const key of Object.keys(mod.default)) {
        if (key !== 'default' && key !== '__esModule' && VALID_IDENT.test(key)) keys.add(key)
      }
    }
    if (id === 'react/jsx-dev-runtime') keys.add('jsxDEV')
    const lines = [
      `const __reg = globalThis.__FY1_SHARED_MODULES__;`,
      `const __mod = __reg && __reg[${JSON.stringify(id)}];`,
      `if (!__mod) throw new Error('Fy1Sync shared module unavailable: ' + ${JSON.stringify(id)});`,
      `const __def = __mod.default ?? __mod;`,
      `export default __def;`,
    ]
    for (const key of [...keys].sort()) {
      if (id === 'react/jsx-dev-runtime' && key === 'jsxDEV') {
        lines.push(`export const jsxDEV = __mod.jsxDEV ?? __mod.jsx ?? __def.jsx;`)
      } else {
        lines.push(`export const ${key} = __mod.${key} !== undefined ? __mod.${key} : __def.${key};`)
      }
    }
    map.set(id, lines.join('\n') + '\n')
  }
  return map
}

function fy1SharedModulesPlugin(shimMap) {
  const PREFIX = '\0fy1-shared:'
  return {
    name: 'fy1-shared-modules',
    enforce: 'pre',
    resolveId(source) {
      if (shimMap.has(source)) return PREFIX + source
      return null
    },
    load(id) {
      if (!id.startsWith(PREFIX)) return null
      return shimMap.get(id.slice(PREFIX.length)) ?? null
    },
  }
}

async function listFilesRecursively(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const files = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursively(abs, rel))
    } else if (entry.isFile()) {
      files.push({ rel, abs })
    }
  }
  return files
}

/** Deterministic zero-dependency ZIP writer compatible with `electron/plugins/zipExtract.ts`. */
export function createZipBuffer(entries) {
  const localChunks = []
  const centralChunks = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const data = entry.data
    const crc = crc32(data) >>> 0
    const deflated = deflateRawSync(data)
    const useDeflate = deflated.length < data.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : data

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10) // mod time
    localHeader.writeUInt16LE(0x5421, 12) // deterministic DOS date (2022-01-01)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localChunks.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE((3 << 8) | 20, 4) // UNIX + 2.0
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0x5421, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralChunks.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + payload.length
  }

  const centralDir = Buffer.concat(centralChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, centralDir, eocd])
}

async function verifyBundleIsolation(outDir) {
  const backendCode = await readFile(path.join(outDir, 'backend.mjs'), 'utf8')
  const backendImports = [...backendCode.matchAll(/\b(?:import|from)\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  const illegalBackend = backendImports.filter(spec => !spec.startsWith('node:'))
  if (illegalBackend.length > 0) {
    throw new Error(`Plugin backend.mjs must only import node:* builtins, found: ${illegalBackend.join(', ')}`)
  }

  const frontendCode = await readFile(path.join(outDir, 'frontend.mjs'), 'utf8')
  const frontendImports = [...frontendCode.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map(m => m[1])
  if (frontendImports.length > 0) {
    throw new Error(`Plugin frontend.mjs must have zero external ESM imports, found: ${frontendImports.join(', ')}`)
  }
  if (/\bAsyncLocalStorage\b|__vite-browser-external|__commonJSMin/.test(frontendCode)) {
    throw new Error('Plugin frontend.mjs leaked a Node builtin or backend-only module stub')
  }
}

export async function buildPilotPlugin(options = {}) {
  const pluginSrcDir = options.pluginSrcDir ?? path.join(rootDir, 'plugins', 'douyu-ex-pilot')
  const outDir = options.outDir ?? path.join(rootDir, 'dist', 'plugins', 'douyu-ex-pilot')
  const archivePath = options.archivePath ?? path.join(rootDir, 'dist', 'plugins', 'douyu-ex-pilot.fy1plugin')

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  // 1. Build backend ESM bundle (self-contained except node:* builtins).
  await build({
    configFile: false,
    root: rootDir,
    publicDir: false,
    logLevel: 'warn',
    ssr: { noExternal: ['parse5', 'entities'] },
    build: {
      ssr: path.join(pluginSrcDir, 'src', 'backend', 'index.ts'),
      outDir,
      emptyOutDir: false,
      minify: false,
      sourcemap: false,
      target: 'node24',
      rollupOptions: {
        external: [/^node:/],
        output: {
          format: 'es',
          entryFileNames: 'backend.mjs',
          codeSplitting: false,
        },
      },
    },
  })

  // 2. Build frontend ESM + CSS bundle sharing the host's single React 19 instance.
  const shimMap = await buildSharedModuleShimMap()
  await build({
    configFile: false,
    root: rootDir,
    publicDir: false,
    logLevel: 'warn',
    plugins: [fy1SharedModulesPlugin(shimMap), react()],
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      sourcemap: false,
      cssCodeSplit: false,
      target: 'es2022',
      lib: {
        entry: path.join(pluginSrcDir, 'src', 'frontend', 'index.tsx'),
        formats: ['es'],
        fileName: () => 'frontend.mjs',
      },
      rollupOptions: {
        output: {
          entryFileNames: 'frontend.mjs',
          assetFileNames: (assetInfo) => {
            const names = assetInfo.names ?? (assetInfo.name ? [assetInfo.name] : [])
            if (names.some(n => n.endsWith('.css'))) return 'styles.css'
            return 'assets/[name][extname]'
          },
        },
      },
    },
  })

  // 3. Copy plugin.json manifest.
  await cp(path.join(pluginSrcDir, 'plugin.json'), path.join(outDir, 'plugin.json'))

  // 4. Verify zero host/core runtime coupling or leaked bare specifiers.
  await verifyBundleIsolation(outDir)

  // 5. Pack `.fy1plugin` archive alongside the unpacked directory.
  const files = await listFilesRecursively(outDir)
  const zipEntries = await Promise.all(
    files.map(async file => ({ name: file.rel, data: await readFile(file.abs) })),
  )
  const archive = createZipBuffer(zipEntries)
  await mkdir(path.dirname(archivePath), { recursive: true })
  await writeFile(archivePath, archive)

  return { outDir, archivePath, files: files.map(f => f.rel), bytes: archive.length }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await buildPilotPlugin()
  console.log(`Built pilot plugin: ${result.outDir}`)
  console.log(`Packed archive:     ${result.archivePath} (${result.bytes} bytes, ${result.files.length} files)`)
}
