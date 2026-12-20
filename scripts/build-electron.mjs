import { build } from 'vite'
import { fileURLToPath } from 'node:url'
import { cp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { buildBrowserCredentials } from './build-browser-credentials.mjs'

const root = new URL('../', import.meta.url)
const noExternal = ['parse5', 'entities', 'undici']

/** A physical, self-contained Node preload, also used inside WebSocket workers. */
export async function buildNetworkRuntime(write = true, outDir = 'dist/electron') {
  return build({
    configFile: false, root: fileURLToPath(root), ssr: { noExternal },
    build: {
      ssr: fileURLToPath(new URL('electron/networkRuntime.ts', root)), outDir,
      emptyOutDir: false, minify: false, sourcemap: true, target: 'node24', write,
      rollupOptions: {
        external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'network-runtime.cjs', codeSplitting: false },
      },
    },
  })
}

/** Minimal immutable outer ASAR bootstrapper for Windows A/B core slots (zero third-party deps). */
export async function buildCoreBootstrap(write = true, outDir = 'dist/bootstrap') {
  const built = await build({
    configFile: false, root: fileURLToPath(root),
    build: {
      ssr: fileURLToPath(new URL('electron/coreBootstrap.ts', root)), outDir,
      emptyOutDir: true, minify: false, sourcemap: false, target: 'node24', write,
      rollupOptions: {
        external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'bootstrap.cjs', codeSplitting: false },
      },
    },
  })
  if (write) {
    const code = await readFile(new URL(`${outDir}/bootstrap.cjs`, root), 'utf8')
    const staticRequires = [...code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1])
    const forbidden = staticRequires.filter(spec => spec !== 'electron' && !spec.startsWith('node:'))
    if (forbidden.length > 0) {
      throw new Error(`bootstrap.cjs must have zero third-party requires, found: ${forbidden.join(', ')}`)
    }
  }
  return built
}

export async function buildElectron(write = true, mode = 'production') {
  if (write) await buildBrowserCredentials()
  const helper = process.platform === 'win32'
    ? JSON.parse(await readFile(new URL('dist/native/browser-credentials.json', root), 'utf8')) : null
  const obsolete = fileURLToPath(new URL('dist/server', root))
  if (dirname(obsolete) !== resolve(fileURLToPath(root), 'dist')) throw new Error('Invalid obsolete artifact path')
  if (write) await rm(obsolete, { recursive: true, force: true })
  const result = await build({
    configFile: false, root: fileURLToPath(root), mode,
    define: { __BROWSER_CREDENTIALS_SHA256__: JSON.stringify(helper?.sha256 ?? '') },
    ssr: { noExternal },
    build: {
      ssr: true, outDir: 'dist/electron', emptyOutDir: true, minify: false, sourcemap: true,
      target: 'node24', write,
      rollupOptions: {
        input: { main: fileURLToPath(new URL('electron/main.ts', root)) },
        external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  })
  // Sandboxed preload can require Electron, but cannot load a shared relative chunk.
  // A separate single-entry build keeps its whitelist self-contained.
  const preload = await build({
    configFile: false, root: fileURLToPath(root), mode, ssr: { noExternal },
    build: {
      ssr: fileURLToPath(new URL('electron/preload.ts', root)), outDir: 'dist/electron', emptyOutDir: false,
      minify: false, sourcemap: true, target: 'node24', write,
      rollupOptions: { external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'preload.cjs', codeSplitting: false } },
    },
  })
  const runtime = await buildNetworkRuntime(write)
  const bootstrap = await buildCoreBootstrap(write)
  const loginCard = await build({
    configFile: false, root: fileURLToPath(root),
    build: {
      ssr: fileURLToPath(new URL('electron/loginCardPreload.ts', root)), outDir: 'dist/electron', emptyOutDir: false,
      minify: false, sourcemap: true, target: 'node24', write,
      rollupOptions: { external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'login-card-preload.cjs', codeSplitting: false } },
    },
  })
  const pluginWorker = await build({
    configFile: false, root: fileURLToPath(root), mode, ssr: { noExternal },
    build: {
      ssr: fileURLToPath(new URL('electron/plugins/pluginWorker.ts', root)), outDir: 'dist/electron', emptyOutDir: false,
      minify: false, sourcemap: true, target: 'node24', write,
      rollupOptions: { external: ['electron', /^node:/],
        output: { format: 'cjs', entryFileNames: 'plugin-worker.cjs', codeSplitting: false } },
    },
  })
  if (write) {
    await cp(new URL('packaging/icon.png', root), new URL('dist/electron/icon.png', root))
    await mkdir(new URL('dist', root), { recursive: true })
    const { name, version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
    await writeFile(new URL('dist/package.json', root), JSON.stringify({ name, version, main: 'electron/main.cjs',
      ...(mode === 'debug' ? { debug: true } : {}) }, null, 2) + '\n')
  }
  return [...(Array.isArray(result) ? result : [result]), ...(Array.isArray(preload) ? preload : [preload]),
    ...(Array.isArray(runtime) ? runtime : [runtime]), ...(Array.isArray(bootstrap) ? bootstrap : [bootstrap]),
    ...(Array.isArray(loginCard) ? loginCard : [loginCard]), ...(Array.isArray(pluginWorker) ? pluginWorker : [pluginWorker])]
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildElectron()
