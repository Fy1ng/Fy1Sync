import react from '@vitejs/plugin-react'
import { build } from 'vite'
import ts from 'typescript'
import { existsSync, realpathSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { builtinModules, isBuiltin } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  buildBundledManifest,
  loadBundledPluginConfig,
  stageBundledPlugins,
} from './bundled-plugins.mjs'

const defaultRepoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export const ALLOWED_BACKEND_PACKAGES = Object.freeze(['parse5', 'entities', 'ws'])

const NODE_BUILTIN_SPECS = new Set(
  builtinModules.map(name => (name.startsWith('node:') ? name : `node:${name}`)),
)

const SHARED_RUNTIME_IDS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]
const SHARED_RUNTIME_ID_SET = new Set(SHARED_RUNTIME_IDS)
const SHARED_FRONTEND_PKGS = new Set(['react', 'react-dom'])

const BACKEND_ENTRY_CANDIDATES = [
  'src/backend/index.ts',
  'src/backend/index.mts',
  'src/backend/index.mjs',
  'src/backend/index.js',
]

const FRONTEND_ENTRY_CANDIDATES = [
  'src/frontend/index.tsx',
  'src/frontend/index.ts',
  'src/frontend/index.jsx',
  'src/frontend/index.js',
]

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.mjs', '.js', '.cjs', '.json']
const GLOBAL_REQUIRE_RECEIVERS = new Set(['globalThis', 'global', 'window', 'self', 'module'])

function isAllowedNodeBuiltinSpec(spec) {
  return typeof spec === 'string' && spec.startsWith('node:') && isBuiltin(spec) && NODE_BUILTIN_SPECS.has(spec)
}

function normalizeComparePath(filePath) {
  const normalized = path.resolve(filePath).replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function tryRealComparePath(filePath) {
  try {
    return normalizeComparePath(realpathSync(filePath))
  } catch {
    return normalizeComparePath(filePath)
  }
}

/**
 * Resolve the canonical realpath of `filePath`, handling both extensionless TS imports and
 * symlinks/junctions anywhere along the ancestor chain.
 */
function resolveCanonicalComparePath(filePath) {
  const abs = path.resolve(filePath)
  if (existsSync(abs)) {
    return tryRealComparePath(abs)
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (existsSync(abs + ext)) {
      return tryRealComparePath(abs + ext)
    }
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const idxCandidate = path.join(abs, `index${ext}`)
    if (existsSync(idxCandidate)) {
      return tryRealComparePath(idxCandidate)
    }
  }
  let current = abs
  const tail = []
  while (!existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) return normalizeComparePath(abs)
    tail.unshift(path.basename(current))
    current = parent
  }
  const realBase = tryRealComparePath(current)
  return tail.length === 0 ? realBase : normalizeComparePath(path.join(realBase, ...tail))
}

function isWithinDir(targetCmp, dirCmp) {
  return targetCmp === dirCmp || targetCmp.startsWith(`${dirCmp}/`)
}

function stripSpecifierQuery(spec) {
  return spec.split(/[?#]/, 1)[0]
}

function packageNameFromBareSpecifier(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec
  }
  return spec.split('/', 1)[0]
}

function packageNameFromNodeModulesPath(cmpPath) {
  const marker = '/node_modules/'
  const idx = cmpPath.lastIndexOf(marker)
  if (idx === -1) return null
  const rest = cmpPath.slice(idx + marker.length)
  if (!rest) return null
  return packageNameFromBareSpecifier(rest)
}

function normalizeManifestRelativePath(raw, fieldName) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid plugin.json field "${fieldName}": expected string`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`Invalid plugin.json field "${fieldName}": "${raw}"`)
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.includes('\\') || trimmed.includes(':')) {
    throw new Error(`Invalid plugin.json field "${fieldName}": must be a relative POSIX path`)
  }
  const segments = trimmed.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Invalid plugin.json field "${fieldName}": path traversal is not allowed`)
  }
  return segments.join('/')
}

function readManifestEntries(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('plugin.json must be a JSON object')
  }
  const backend = manifest.backend !== undefined
    ? normalizeManifestRelativePath(manifest.backend, 'backend')
    : undefined
  const frontend = manifest.frontend !== undefined
    ? normalizeManifestRelativePath(manifest.frontend, 'frontend')
    : undefined
  let styles = []
  if (manifest.styles !== undefined) {
    if (!Array.isArray(manifest.styles)) {
      throw new Error('Invalid plugin.json field "styles": expected string array')
    }
    styles = manifest.styles.map(item => normalizeManifestRelativePath(item, 'styles'))
  }
  if (!backend && !frontend && styles.length === 0) {
    throw new Error('plugin.json must declare at least one of backend, frontend, or styles')
  }
  return { backend, frontend, styles }
}

function resolveFirstExisting(baseDir, relativeCandidates) {
  for (const rel of relativeCandidates) {
    const abs = path.join(baseDir, ...rel.split('/'))
    if (existsSync(abs)) return abs
  }
  return null
}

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

/**
 * Build-time dependency boundary guard:
 * Rejects any import targeting core runtime directories (`electron/**`, `server/**`, `src/**`),
 * any unapproved `node_modules` package (including plugin-local `node_modules`), any symlink/path
 * escaping the plugin's canonical real root (except `packages/plugin-sdk` and allowed workspace
 * packages), and any disallowed bare specifier.
 */
function fy1PluginBoundaryGuardPlugin({ target, pluginSrcDir, repoRoot, allowedPackages }) {
  const allowedPkgSet = new Set(allowedPackages)
  const pluginRealRoot = tryRealComparePath(pluginSrcDir)
  const sdkRealRoot = tryRealComparePath(path.join(repoRoot, 'packages', 'plugin-sdk'))
  const repoNodeModulesRealRoot = tryRealComparePath(path.join(repoRoot, 'node_modules'))
  const pluginNodeModulesRealRoot = `${pluginRealRoot}/node_modules`
  const coreRoots = ['electron', 'server', 'src'].flatMap((dir) => {
    const abs = path.join(repoRoot, dir)
    return [
      { label: dir, cmp: normalizeComparePath(abs) },
      { label: dir, cmp: tryRealComparePath(abs) },
    ]
  })

  const assertAllowedResolvedPath = (resolvedPath, rawSource, importer) => {
    const logicalCmp = normalizeComparePath(resolvedPath)
    const canonicalCmp = resolveCanonicalComparePath(resolvedPath)

    // 1. Block core runtime directories on both logical and canonical paths.
    for (const cmp of [logicalCmp, canonicalCmp]) {
      for (const core of coreRoots) {
        if (isWithinDir(cmp, core.cmp)) {
          throw new Error(
            `Plugin dependency boundary violation (${target}): "${rawSource}" (from ${importer ?? 'entry'}) resolves into forbidden core directory "${core.label}/" (${resolvedPath}).`,
          )
        }
      }
    }

    // 2. Check ANY `node_modules` segment BEFORE allowing plugin root, so plugin-local
    //    `node_modules/<unapproved-pkg>` cannot bypass the package allowlist.
    const logicalPkg = packageNameFromNodeModulesPath(logicalCmp)
    const canonicalPkg = packageNameFromNodeModulesPath(canonicalCmp)
    if (logicalPkg !== null || canonicalPkg !== null) {
      const pkgName = canonicalPkg ?? logicalPkg
      if (!pkgName || pkgName === 'electron') {
        throw new Error(
          `Plugin dependency boundary violation (${target}): forbidden package "${pkgName ?? rawSource}" (${resolvedPath}).`,
        )
      }
      if (target === 'backend' && !allowedPkgSet.has(pkgName)) {
        throw new Error(
          `Plugin dependency boundary violation (backend): disallowed npm package "${pkgName}" from "${rawSource}". Allowed packages: ${[...allowedPkgSet].join(', ')}.`,
        )
      }
      if (target === 'frontend' && !SHARED_FRONTEND_PKGS.has(pkgName)) {
        throw new Error(
          `Plugin dependency boundary violation (frontend): disallowed npm package "${pkgName}" from "${rawSource}".`,
        )
      }
      // Enforce canonical realpath sits inside workspace `node_modules` (supporting Windows Junctions)
      // or the plugin's own `node_modules` for allowlisted packages only.
      if (isWithinDir(canonicalCmp, repoNodeModulesRealRoot) || isWithinDir(canonicalCmp, pluginNodeModulesRealRoot)) {
        return
      }
      throw new Error(
        `Plugin dependency boundary violation (${target}): package "${pkgName}" resolves outside allowed node_modules root (${canonicalCmp}).`,
      )
    }

    // 3. Enforce plugin root & SDK authorization strictly on canonical realpath so symlinks
    //    inside the plugin directory cannot escape to arbitrary host paths.
    if (isWithinDir(canonicalCmp, pluginRealRoot)) return
    if (isWithinDir(canonicalCmp, sdkRealRoot)) return

    throw new Error(
      `Plugin dependency boundary violation (${target}): "${rawSource}" (from ${importer ?? 'entry'}) escapes plugin directory "${pluginSrcDir}" to "${canonicalCmp}".`,
    )
  }

  return {
    name: `fy1-plugin-boundary-guard-${target}`,
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source || source.startsWith('\0')) return null
      const cleanSource = stripSpecifierQuery(source)
      const cleanImporter = importer.startsWith('\0') ? null : stripSpecifierQuery(importer)

      if (cleanSource.startsWith('node:')) {
        if (target === 'frontend') {
          throw new Error(
            `Plugin dependency boundary violation (frontend): Node builtin "${cleanSource}" is forbidden in frontend bundles.`,
          )
        }
        if (!isAllowedNodeBuiltinSpec(cleanSource)) {
          throw new Error(
            `Plugin dependency boundary violation (backend): unknown Node builtin "${cleanSource}".`,
          )
        }
        return null
      }

      if (cleanSource.startsWith('file://')) {
        const resolved = fileURLToPath(cleanSource)
        assertAllowedResolvedPath(resolved, cleanSource, cleanImporter)
        return null
      }

      const isRelative = cleanSource.startsWith('./') || cleanSource.startsWith('../') || cleanSource === '.' || cleanSource === '..'
      const isAbsolute = path.isAbsolute(cleanSource) || /^[A-Za-z]:[\\/]/.test(cleanSource)
      if (isRelative || isAbsolute) {
        const resolved = isAbsolute
          ? path.resolve(cleanSource)
          : (cleanImporter ? path.resolve(path.dirname(cleanImporter), cleanSource) : null)
        if (resolved) {
          assertAllowedResolvedPath(resolved, cleanSource, cleanImporter)
        }
        return null
      }

      if (target === 'frontend') {
        if (SHARED_RUNTIME_ID_SET.has(cleanSource)) return null
        throw new Error(
          `Plugin dependency boundary violation (frontend): forbidden external import "${cleanSource}" (from ${cleanImporter ?? 'entry'}).`,
        )
      }

      const pkgName = packageNameFromBareSpecifier(cleanSource)
      if (pkgName === 'electron') {
        throw new Error(
          `Plugin dependency boundary violation (backend): importing "${cleanSource}" is forbidden.`,
        )
      }
      if (allowedPkgSet.has(pkgName)) return null

      if (isBuiltin(cleanSource)) {
        const importerCanonical = cleanImporter ? resolveCanonicalComparePath(cleanImporter) : null
        const importerInAllowedNodeModules = importerCanonical
          ? isWithinDir(importerCanonical, repoNodeModulesRealRoot)
          : false
        if (importerInAllowedNodeModules) {
          const prefixed = `node:${cleanSource}`
          if (!isAllowedNodeBuiltinSpec(prefixed)) {
            throw new Error(`Plugin dependency boundary violation (backend): unknown Node builtin "${prefixed}".`)
          }
          return { id: prefixed, external: true }
        }
        throw new Error(
          `Plugin dependency boundary violation (backend): use explicit "node:${cleanSource}" prefix instead of bare "${cleanSource}".`,
        )
      }

      throw new Error(
        `Plugin dependency boundary violation (backend): forbidden bare import "${cleanSource}" (from ${cleanImporter ?? 'entry'}). Allowed packages: ${[...allowedPkgSet].join(', ')} and node:* builtins.`,
      )
    },
    load(id) {
      if (!id || id.startsWith('\0')) return null
      const cleanId = stripSpecifierQuery(id)
      if (path.isAbsolute(cleanId) || /^[A-Za-z]:[\\/]/.test(cleanId)) {
        assertAllowedResolvedPath(cleanId, cleanId, 'load')
      }
      return null
    },
  }
}

async function listFilesRecursively(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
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

/** Discover every plugin subdirectory under `pluginsDir` containing a `plugin.json`, sorted deterministically. */
export async function discoverPlugins(pluginsDir = path.join(defaultRepoRoot, 'plugins')) {
  if (!existsSync(pluginsDir)) return []
  const dirEntries = await readdir(pluginsDir, { withFileTypes: true })
  const discovered = []
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue
    const pluginSrcDir = path.join(pluginsDir, entry.name)
    const manifestPath = path.join(pluginSrcDir, 'plugin.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    discovered.push({
      dirName: entry.name,
      pluginSrcDir,
      manifestPath,
      manifest,
    })
  }
  discovered.sort((a, b) => (a.dirName < b.dirName ? -1 : a.dirName > b.dirName ? 1 : 0))
  return discovered
}

function readStaticStringLiteral(node) {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return null
}

function readMemberPropertyName(expr) {
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text
  }
  if (ts.isElementAccessExpression(expr)) {
    return readStaticStringLiteral(expr.argumentExpression)
  }
  return null
}

function isGlobalOrModuleRequireCall(callee) {
  if (ts.isIdentifier(callee) && callee.text === 'require') return true
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    const prop = readMemberPropertyName(callee)
    if (prop !== 'require') return false
    const recv = callee.expression
    return ts.isIdentifier(recv) && GLOBAL_REQUIRE_RECEIVERS.has(recv.text)
  }
  return false
}

function inspectBundleAst(fileName, code, mode) {
  // mode: 'backend-esm' | 'backend-cjs' | 'frontend'
  const sourceFile = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const violations = []
  const isBackend = mode === 'backend-esm' || mode === 'backend-cjs'
  const isCjsBackend = mode === 'backend-cjs'

  const checkSpecifier = (spec, kindLabel) => {
    if (!isBackend) {
      violations.push(`Plugin ${fileName} must have zero external ESM imports, found ${kindLabel} "${spec}"`)
      return
    }
    if (!isAllowedNodeBuiltinSpec(spec)) {
      violations.push(
        `Plugin ${fileName} must only import node:* builtins via ${kindLabel}, found "${spec}"`,
      )
    }
  }

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const spec = readStaticStringLiteral(node.moduleSpecifier)
      if (spec === null) {
        violations.push(`Plugin ${fileName} has non-literal import declaration`)
      } else {
        checkSpecifier(spec, 'import')
        if (spec === 'node:module' && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const el of node.importClause.namedBindings.elements) {
            const importedName = (el.propertyName ?? el.name).text
            if (importedName === 'createRequire') {
              violations.push(`Plugin ${fileName} must not import createRequire from node:module`)
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = readStaticStringLiteral(node.moduleSpecifier)
      if (spec === null) {
        violations.push(`Plugin ${fileName} has non-literal re-export declaration`)
      } else {
        checkSpecifier(spec, 'export-from')
        if (spec === 'node:module' && node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            const exportedName = (el.propertyName ?? el.name).text
            if (exportedName === 'createRequire') {
              violations.push(`Plugin ${fileName} must not re-export createRequire from node:module`)
            }
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = readStaticStringLiteral(node.moduleReference.expression)
      if (spec === null || !isCjsBackend) {
        violations.push(`Plugin ${fileName} contains disallowed import-equals reference`)
      } else {
        checkSpecifier(spec, 'import-equals')
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = readMemberPropertyName(node)
      if (prop === 'createRequire') {
        violations.push(`Plugin ${fileName} must not reference createRequire`)
      }
    } else if (ts.isObjectBindingPattern(node)) {
      for (const el of node.elements) {
        const key = el.propertyName
          ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text : readStaticStringLiteral(el.propertyName))
          : (ts.isIdentifier(el.name) ? el.name.text : null)
        if (key === 'createRequire') {
          violations.push(`Plugin ${fileName} must not destructure createRequire`)
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const spec = readStaticStringLiteral(node.arguments[0])
        if (spec === null) {
          violations.push(`Plugin ${fileName} must not use non-literal dynamic import()`)
        } else if (!isBackend) {
          violations.push(`Plugin ${fileName} must have zero external ESM imports, found dynamic import("${spec}")`)
        } else {
          checkSpecifier(spec, 'dynamic import')
        }
      } else if (ts.isIdentifier(callee) && callee.text === 'createRequire') {
        violations.push(`Plugin ${fileName} must not call createRequire()`)
      } else if (isGlobalOrModuleRequireCall(callee)) {
        const spec = readStaticStringLiteral(node.arguments[0])
        if (!isCjsBackend) {
          violations.push(`Plugin ${fileName} must not call require() in ${mode} bundle`)
        } else if (spec === null) {
          violations.push(`Plugin ${fileName} must not use non-literal require()`)
        } else {
          checkSpecifier(spec, 'require')
        }
      } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const prop = readMemberPropertyName(callee)
        if (prop === 'getBuiltinModule') {
          const spec = readStaticStringLiteral(node.arguments[0])
          if (!isBackend) {
            violations.push(`Plugin ${fileName} must not call getBuiltinModule()`)
          } else if (spec === null) {
            violations.push(`Plugin ${fileName} must not use non-literal process.getBuiltinModule()`)
          } else if (!isAllowedNodeBuiltinSpec(spec)) {
            violations.push(`Plugin ${fileName} process.getBuiltinModule() must target a valid node:* builtin, found "${spec}"`)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)

  if (!isBackend && /\bAsyncLocalStorage\b|__vite-browser-external|__commonJSMin/.test(code)) {
    violations.push(`Plugin ${fileName} leaked a Node builtin or backend-only module stub`)
  }

  if (violations.length > 0) {
    throw new Error(violations.join('; '))
  }
}

/** Verify bundle isolation conditionally based on the entries declared in `manifest` via TS AST inspection. */
export async function verifyBundleIsolation(outDir, manifest) {
  const effectiveManifest = manifest ?? JSON.parse(await readFile(path.join(outDir, 'plugin.json'), 'utf8'))
  const { backend, frontend } = readManifestEntries(effectiveManifest)

  if (backend) {
    const backendPath = path.join(outDir, ...backend.split('/'))
    const backendCode = await readFile(backendPath, 'utf8')
    const mode = backend.toLowerCase().endsWith('.cjs') ? 'backend-cjs' : 'backend-esm'
    inspectBundleAst(backend, backendCode, mode)
  }

  if (frontend) {
    const frontendPath = path.join(outDir, ...frontend.split('/'))
    const frontendCode = await readFile(frontendPath, 'utf8')
    inspectBundleAst(frontend, frontendCode, 'frontend')
  }
}

export async function buildPlugin(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot)
  const pluginSrcDir = path.resolve(options.pluginSrcDir ?? path.join(repoRoot, 'plugins', 'douyu-ex-pilot'))
  const dirName = options.dirName ?? path.basename(pluginSrcDir)
  const outDir = path.resolve(options.outDir ?? path.join(repoRoot, 'dist', 'plugins', dirName))
  const archivePath = path.resolve(options.archivePath ?? path.join(repoRoot, 'dist', 'plugins', `${dirName}.fy`))
  const allowedBackendPackages = options.allowedBackendPackages ?? ALLOWED_BACKEND_PACKAGES

  const manifestPath = path.join(pluginSrcDir, 'plugin.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const { backend, frontend, styles } = readManifestEntries(manifest)

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  // 1. Build backend bundle only when declared in plugin.json (CJS for `.cjs`, ESM for `.mjs`/`.js`).
  if (backend) {
    const backendEntry = resolveFirstExisting(pluginSrcDir, BACKEND_ENTRY_CANDIDATES)
    if (!backendEntry) {
      throw new Error(`Plugin "${manifest.id ?? dirName}" declares backend "${backend}" but no source entry was found in ${path.join(pluginSrcDir, 'src', 'backend')}`)
    }
    const backendFormat = backend.toLowerCase().endsWith('.cjs') ? 'cjs' : 'es'
    await build({
      configFile: false,
      root: repoRoot,
      publicDir: false,
      logLevel: 'warn',
      plugins: [
        fy1PluginBoundaryGuardPlugin({
          target: 'backend',
          pluginSrcDir,
          repoRoot,
          allowedPackages: allowedBackendPackages,
        }),
      ],
      ssr: { noExternal: [...allowedBackendPackages] },
      build: {
        ssr: backendEntry,
        outDir,
        emptyOutDir: false,
        minify: false,
        sourcemap: false,
        target: 'node24',
        rollupOptions: {
          external: [/^node:/],
          output: {
            format: backendFormat,
            entryFileNames: backend,
            codeSplitting: false,
          },
        },
      },
    })
  }

  // 2. Build frontend ESM + CSS bundle only when declared in plugin.json.
  if (frontend) {
    const frontendEntry = resolveFirstExisting(pluginSrcDir, FRONTEND_ENTRY_CANDIDATES)
    if (!frontendEntry) {
      throw new Error(`Plugin "${manifest.id ?? dirName}" declares frontend "${frontend}" but no source entry was found in ${path.join(pluginSrcDir, 'src', 'frontend')}`)
    }
    const primaryCssName = styles.length === 1 ? styles[0] : 'styles.css'
    const shimMap = await buildSharedModuleShimMap()
    await build({
      configFile: false,
      root: repoRoot,
      publicDir: false,
      logLevel: 'warn',
      plugins: [
        fy1PluginBoundaryGuardPlugin({
          target: 'frontend',
          pluginSrcDir,
          repoRoot,
          allowedPackages: [],
        }),
        fy1SharedModulesPlugin(shimMap),
        react(),
      ],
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
          entry: frontendEntry,
          formats: ['es'],
          fileName: () => frontend,
        },
        rollupOptions: {
          output: {
            entryFileNames: frontend,
            assetFileNames: (assetInfo) => {
              const names = assetInfo.names ?? (assetInfo.name ? [assetInfo.name] : [])
              if (names.some(n => n.endsWith('.css'))) return primaryCssName
              return 'assets/[name][extname]'
            },
          },
        },
      },
    })
  }

  // 3. Copy plugin.json manifest and any declared static style assets not emitted by Vite.
  await cp(manifestPath, path.join(outDir, 'plugin.json'))
  for (const styleRel of styles) {
    const outStylePath = path.join(outDir, ...styleRel.split('/'))
    if (existsSync(outStylePath)) continue
    const srcStylePath = path.join(pluginSrcDir, ...styleRel.split('/'))
    if (!existsSync(srcStylePath)) {
      throw new Error(`Plugin "${manifest.id ?? dirName}" declares style "${styleRel}" which was neither emitted nor found at ${srcStylePath}`)
    }
    await mkdir(path.dirname(outStylePath), { recursive: true })
    await cp(srcStylePath, outStylePath)
  }

  // 4. Verify zero host/core runtime coupling or leaked bare specifiers.
  await verifyBundleIsolation(outDir, manifest)

  // 5. Pack `.fy` archive alongside the unpacked directory.
  const files = await listFilesRecursively(outDir)
  const zipEntries = await Promise.all(
    files.map(async file => ({ name: file.rel, data: await readFile(file.abs) })),
  )
  const archive = createZipBuffer(zipEntries)
  await mkdir(path.dirname(archivePath), { recursive: true })
  await writeFile(archivePath, archive)

  return {
    id: manifest.id,
    dirName,
    outDir,
    archivePath,
    files: files.map(f => f.rel),
    bytes: archive.length,
    manifest,
  }
}

export async function buildAllPlugins(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot)
  const pluginsDir = path.resolve(options.pluginsDir ?? path.join(repoRoot, 'plugins'))
  const outRoot = path.resolve(options.outRoot ?? path.join(repoRoot, 'dist', 'plugins'))
  const pluginFilter = options.pluginFilter?.trim() || undefined
  const bundledOnly = Boolean(options.bundledOnly)

  if (bundledOnly && pluginFilter) {
    throw new Error('Cannot combine --bundled-only with --plugin filter')
  }

  if (bundledOnly) {
    const staged = await stageBundledPlugins({
      rootDir: repoRoot,
      outputDir: outRoot,
      configPath: options.configPath,
      pluginsDir,
      rebuild: true,
      buildPluginImpl: buildPlugin,
      ...(options.allowedBackendPackages ? { allowedBackendPackages: options.allowedBackendPackages } : {}),
    })
    return staged.results
  }

  const discovered = await discoverPlugins(pluginsDir)
  const targets = pluginFilter
    ? discovered.filter(item => item.dirName === pluginFilter || item.manifest.id === pluginFilter)
    : discovered

  if (pluginFilter && targets.length === 0) {
    const available = discovered.map(item => `${item.dirName} (${item.manifest.id})`).join(', ') || 'none'
    throw new Error(`Plugin "${pluginFilter}" not found under ${pluginsDir}. Available: ${available}`)
  }

  const results = []
  for (const target of targets) {
    const result = await buildPlugin({
      repoRoot,
      pluginSrcDir: target.pluginSrcDir,
      dirName: target.dirName,
      outDir: path.join(outRoot, target.dirName),
      archivePath: path.join(outRoot, `${target.dirName}.fy`),
      ...(options.allowedBackendPackages ? { allowedBackendPackages: options.allowedBackendPackages } : {}),
    })
    results.push(result)
  }

  // On default full build, also write `dist/plugins/manifest.json` for the configured
  // official bundled slugs ONLY (strictly excluding `douyu-ex-pilot` and non-bundled plugins).
  if (!pluginFilter) {
    const resolvedConfigPath = options.configPath
      ? path.resolve(options.configPath)
      : path.join(repoRoot, 'packaging', 'bundled-plugins.json')
    if (existsSync(resolvedConfigPath)) {
      const config = loadBundledPluginConfig(repoRoot, resolvedConfigPath)
      const builtBySlug = new Map(results.map(item => [item.dirName, item]))
      const missingBundled = config.plugins.filter(slug => !builtBySlug.has(slug))
      if (missingBundled.length > 0) {
        throw new Error(`Full plugin build is missing configured bundled plugin(s): ${missingBundled.join(', ')}`)
      }
      const bundledItems = await Promise.all(
        config.plugins.map(async slug => ({
          slug,
          buffer: await readFile(builtBySlug.get(slug).archivePath),
        })),
      )
      const { manifest } = buildBundledManifest(bundledItems, config.configPath)
      await writeFile(path.join(outRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    }
  }

  return results
}

function parseCliArgs(argv) {
  let pluginFilter
  let bundledOnly = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--bundled-only') {
      bundledOnly = true
    } else if (arg.startsWith('--plugin=')) {
      pluginFilter = arg.slice('--plugin='.length)
    } else if (arg === '--plugin' && i + 1 < argv.length) {
      pluginFilter = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown CLI option for build-plugins.mjs: ${arg}`)
    }
  }
  return { pluginFilter, bundledOnly }
}

const isDirectCli = process.argv[1]
  && normalizeComparePath(process.argv[1]) === normalizeComparePath(fileURLToPath(import.meta.url))

if (isDirectCli) {
  const { pluginFilter, bundledOnly } = parseCliArgs(process.argv.slice(2))
  const results = await buildAllPlugins({ pluginFilter, bundledOnly })
  for (const result of results) {
    if (result.outDir) {
      console.log(`Built plugin [${result.dirName}]: ${result.outDir}`)
    }
    console.log(`Packed archive: ${result.archivePath} (${result.bytes} bytes, ${result.files.length} files)`)
  }
  if (bundledOnly || !pluginFilter) {
    const manifestPath = path.join(defaultRepoRoot, 'dist', 'plugins', 'manifest.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const totalBytes = manifest.plugins.reduce((sum, entry) => sum + entry.bytes, 0)
      console.log(`Wrote bundled plugin manifest: ${manifestPath} (${manifest.plugins.length} plugins, ${totalBytes} bytes)`)
    }
  }
}
