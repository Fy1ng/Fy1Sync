import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GITHUB_REPO, README_DIRECT_DOWNLOAD_SUFFIXES, validateReleaseVersion } from './render-release-notes.mjs'

const defaultRoot = fileURLToPath(new URL('../', import.meta.url))
export const EXPECTED_CNAME = 'sync.fy1ng.com'

const STATIC_TEMPLATE_FILES = [
  'index.html',
  'en/index.html',
  'llms.txt',
]

const STATIC_VERBATIM_FILES = [
  'styles.css',
  'robots.txt',
  'sitemap.xml',
  'CNAME',
]

const SHARED_ASSETS = [
  { from: 'packaging/icon.png', to: 'assets/icon.png' },
  { from: 'assets/readme/before-after.webp', to: 'assets/before-after.webp' },
  { from: 'assets/readme/player.webp', to: 'assets/player.webp' },
  { from: 'assets/readme/intake.webp', to: 'assets/intake.webp' },
  { from: 'assets/readme/schedule.webp', to: 'assets/schedule.webp' },
  { from: 'assets/readme/align.svg', to: 'assets/align.svg' },
]

function extractLocalRefs(html) {
  const refs = []
  const pattern = /\b(?:src|href)="([^"]+)"/g
  let match
  while ((match = pattern.exec(html)) !== null) {
    const raw = match[1]
    if (!raw || raw.startsWith('#') || /^(?:https?:|mailto:|data:|javascript:)/i.test(raw)) continue
    refs.push(raw)
  }
  return refs
}

function parseJsonLdBlocks(html, relPath) {
  const blocks = []
  const pattern = /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi
  let match
  while ((match = pattern.exec(html)) !== null) {
    try {
      blocks.push(JSON.parse(match[1]))
    } catch (error) {
      throw new Error(`Invalid JSON-LD block in ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (blocks.length === 0) {
    throw new Error(`Missing JSON-LD structured data in ${relPath}`)
  }
  return blocks
}

async function verifyLocalRefExists(outDir, pageRelPath, ref) {
  const cleanRef = ref.split('#')[0].split('?')[0]
  if (!cleanRef) return
  const pageDir = path.dirname(path.join(outDir, pageRelPath))
  let target = path.resolve(pageDir, cleanRef)
  if (cleanRef.endsWith('/')) {
    target = path.join(target, 'index.html')
  }
  const resolvedOut = path.resolve(outDir)
  if (target !== resolvedOut && !target.startsWith(`${resolvedOut}${path.sep}`)) {
    throw new Error(`Local reference escapes site root in ${pageRelPath}: ${ref}`)
  }
  try {
    const info = await stat(target)
    if (info.isDirectory()) {
      await stat(path.join(target, 'index.html'))
    }
  } catch {
    throw new Error(`Broken local reference in ${pageRelPath}: ${ref} -> ${target}`)
  }
}

export async function verifyBuiltSite(outDir, version) {
  validateReleaseVersion(version)
  const cname = (await readFile(path.join(outDir, 'CNAME'), 'utf8')).trim()
  if (cname !== EXPECTED_CNAME) {
    throw new Error(`CNAME mismatch: expected "${EXPECTED_CNAME}", got "${cname}"`)
  }

  const robots = await readFile(path.join(outDir, 'robots.txt'), 'utf8')
  if (!robots.includes(`Sitemap: https://${EXPECTED_CNAME}/sitemap.xml`)) {
    throw new Error('robots.txt is missing canonical sitemap directive')
  }

  const sitemap = await readFile(path.join(outDir, 'sitemap.xml'), 'utf8')
  for (const requiredUrl of [
    `https://${EXPECTED_CNAME}/`,
    `https://${EXPECTED_CNAME}/en/`,
    `https://${EXPECTED_CNAME}/llms.txt`,
  ]) {
    if (!sitemap.includes(`<loc>${requiredUrl}</loc>`)) {
      throw new Error(`sitemap.xml is missing ${requiredUrl}`)
    }
  }

  const llms = await readFile(path.join(outDir, 'llms.txt'), 'utf8')
  if (/\{\{[A-Z0-9_]+\}\}/.test(llms)) {
    throw new Error('llms.txt still contains unresolved template placeholders')
  }
  if (!llms.includes(`v${version}`) || !llms.includes(`https://${EXPECTED_CNAME}/`)) {
    throw new Error('llms.txt is missing current version or canonical homepage URL')
  }

  for (const pageRel of ['index.html', 'en/index.html']) {
    const html = await readFile(path.join(outDir, pageRel), 'utf8')
    if (/\{\{[A-Z0-9_]+\}\}/.test(html)) {
      throw new Error(`${pageRel} still contains unresolved template placeholders`)
    }
    if (/releases\/download\/[^\s"']*linux-/i.test(html)) {
      throw new Error(`${pageRel} must not include Linux direct download links`)
    }
    const jsonLdBlocks = parseJsonLdBlocks(html, pageRel)
    const graphNodes = jsonLdBlocks.flatMap((block) => Array.isArray(block['@graph']) ? block['@graph'] : [block])
    const appNode = graphNodes.find((node) => node && node['@type'] === 'SoftwareApplication')
    if (!appNode || appNode.softwareVersion !== version) {
      throw new Error(`${pageRel} JSON-LD SoftwareApplication softwareVersion mismatch`)
    }
    for (const ref of extractLocalRefs(html)) {
      await verifyLocalRefExists(outDir, pageRel, ref)
    }
  }

  const zhHtml = await readFile(path.join(outDir, 'index.html'), 'utf8')
  for (const suffix of README_DIRECT_DOWNLOAD_SUFFIXES) {
    const url = `${GITHUB_REPO}/releases/download/v${version}/Fy1Sync-${version}-${suffix}`
    if (!zhHtml.includes(url)) {
      throw new Error(`index.html is missing current v${version} direct download link: ${url}`)
    }
  }
}

export async function buildSite({
  rootDir = defaultRoot,
  outDir = path.join(defaultRoot, '.runtime-cache', 'site-dist'),
  version,
} = {}) {
  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const resolvedVersion = validateReleaseVersion(version ?? pkg.version)
  const siteSrcDir = path.join(rootDir, 'site')

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  for (const rel of STATIC_TEMPLATE_FILES) {
    const raw = await readFile(path.join(siteSrcDir, rel), 'utf8')
    const rendered = raw.replaceAll('{{VERSION}}', resolvedVersion)
    const dest = path.join(outDir, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, rendered, 'utf8')
  }

  for (const rel of STATIC_VERBATIM_FILES) {
    const dest = path.join(outDir, rel)
    await mkdir(path.dirname(dest), { recursive: true })
    await copyFile(path.join(siteSrcDir, rel), dest)
  }

  for (const asset of SHARED_ASSETS) {
    const dest = path.join(outDir, asset.to)
    await mkdir(path.dirname(dest), { recursive: true })
    await copyFile(path.join(rootDir, asset.from), dest)
  }

  await verifyBuiltSite(outDir, resolvedVersion)
  return { outDir, version: resolvedVersion }
}

function parseCliArgs(argv) {
  const options = { outDir: undefined, version: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --out')
      options.outDir = path.resolve(defaultRoot, value)
    } else if (arg === '--version') {
      const value = argv[++i]
      if (!value) throw new Error('Missing value for --version')
      options.version = value
    } else {
      throw new Error(`Unsupported argument: ${arg}`)
    }
  }
  return options
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2))
  const result = await buildSite(args)
  console.log(`静态站点构建并通过校验 (v${result.version}): ${result.outDir}`)
}
