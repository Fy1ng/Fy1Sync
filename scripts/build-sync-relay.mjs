import { isBuiltin } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = new URL('../', import.meta.url)
const OPTIONAL_WS_NATIVE_ADDONS = new Set(['bufferutil', 'utf-8-validate'])

export async function buildSyncRelay(write = true) {
  return build({
    configFile: false,
    root: fileURLToPath(root),
    publicDir: false,
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    },
    ssr: {
      noExternal: ['ws'],
    },
    build: {
      ssr: fileURLToPath(new URL('sync-relay/main.ts', root)),
      outDir: 'dist/sync-relay',
      emptyOutDir: true,
      minify: false,
      sourcemap: false,
      target: 'node24',
      write,
      rollupOptions: {
        external: id => isBuiltin(id),
        output: { format: 'cjs', entryFileNames: 'sync-relay.cjs', codeSplitting: false },
        plugins: [
          {
            name: 'stub-ws-optional-native-addons',
            resolveId(id) {
              if (OPTIONAL_WS_NATIVE_ADDONS.has(id)) return `\0stub:${id}`
              return null
            },
            load(id) {
              if (id.startsWith('\0stub:')) {
                // Throwing inside ws's try/catch guarantees pure-JS / Node builtin fallback with zero runtime require().
                return 'throw new Error("optional native addon disabled in single-file bundle");'
              }
              return null
            },
          },
          {
            name: 'sync-relay-builtins-only',
            generateBundle(_options, bundle) {
              for (const output of Object.values(bundle)) {
                if (output.type !== 'chunk') continue
                const unexpected = [...output.imports, ...output.dynamicImports].filter(id => !isBuiltin(id))
                if (unexpected.length) {
                  this.error('Sync relay has unexpected runtime imports: ' + unexpected.join(', '))
                }
              }
            },
          },
        ],
      },
    },
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildSyncRelay()
