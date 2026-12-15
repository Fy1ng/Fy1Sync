import { spawn } from 'node:child_process'
import { mkdir, cp, readFile, writeFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

async function detectRustcHost() {
  return await new Promise((resolve, reject) => {
    const child = spawn('rustc', ['-vV'], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    child.stdout.on('data', bytes => chunks.push(bytes))
    child.stderr.resume()
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error('无法查询 rustc 工具链信息.'))
        return
      }
      const match = /^host:\s*(\S+)/m.exec(Buffer.concat(chunks).toString('utf8'))
      resolve(match ? match[1] : '')
    })
  })
}

export function deterministicRustFlags({ repoRoot, hostTriple, env = process.env, homedir = os.homedir() }) {
  const existing = env.CARGO_ENCODED_RUSTFLAGS
    ? env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean)
    : env.RUSTFLAGS
      ? env.RUSTFLAGS.trim().split(/\s+/).filter(Boolean)
      : []
  const cargoHome = path.resolve(env.CARGO_HOME || path.join(homedir, '.cargo'))
  const rustupHome = path.resolve(env.RUSTUP_HOME || path.join(homedir, '.rustup'))
  const normalizedRoot = path.resolve(repoRoot)
  const flags = [
    ...existing,
    `--remap-path-prefix=${normalizedRoot}=/fy1sync`,
    `--remap-path-prefix=${cargoHome}=/cargo`,
    `--remap-path-prefix=${rustupHome}=/rustup`,
  ]
  if (hostTriple.includes('msvc')) {
    flags.push(
      '-C', 'link-arg=/BREPRO',
      '-C', 'link-arg=/INCREMENTAL:NO',
      '-C', 'link-arg=/PDBALTPATH:%_PDB%',
    )
  } else if (hostTriple.includes('gnu')) {
    flags.push('-C', 'link-arg=-Wl,--no-insert-timestamp')
  }
  return flags
}

export async function buildBrowserCredentials(options = {}) {
  if (process.platform !== 'win32') return
  const manifest = path.join(root, 'crates', 'browser-credentials', 'Cargo.toml')
  const target = options.targetDir ?? path.join(root, '.runtime-cache', 'browser-credentials-build')
  const hostTriple = await detectRustcHost()
  const encodedRustFlags = deterministicRustFlags({ repoRoot: root, hostTriple }).join('\x1f')
  const buildEnv = { ...process.env, CARGO_ENCODED_RUSTFLAGS: encodedRustFlags }
  delete buildEnv.RUSTFLAGS
  await new Promise((resolve, reject) => {
    const child = spawn('cargo', ['build', '--manifest-path', manifest, '--locked', '--release', '--target-dir', target],
      { cwd: root, env: buildEnv, windowsHide: true, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('浏览器凭据助手构建失败.')))
  })
  const destination = path.join(root, 'dist', 'native')
  await mkdir(destination, { recursive: true })
  const file = path.join(destination, 'browser-credentials.exe')
  await cp(path.join(target, 'release', 'fy1sync-browser-credentials.exe'), file)
  const bytes = await readFile(file)
  const lock = await readFile(path.join(root, 'crates', 'browser-credentials', 'Cargo.lock'))
  await writeFile(path.join(destination, 'browser-credentials.json'), JSON.stringify({ protocolVersion: 1, version: '0.1.0',
    file: 'browser-credentials.exe', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    sourceLockSha256: createHash('sha256').update(lock).digest('hex') }, null, 2) + '\n')
  const metadata = await new Promise((resolve, reject) => {
    const child = spawn('cargo', ['metadata', '--manifest-path', manifest, '--locked', '--format-version', '1'],
      { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []; child.stdout.on('data', bytes => chunks.push(bytes)); child.stderr.resume()
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) : reject(new Error('Native dependency metadata failed')))
  })
  const licenses = []
  for (const dependency of metadata.packages.filter(pkg => pkg.source)) {
    const directory = path.dirname(dependency.manifest_path)
    const names = (await readdir(directory)).filter(name => /^(LICENSE|COPYING)(?:[.-].*)?$/i.test(name))
    if (!names.length) throw new Error(`Native dependency license missing: ${dependency.name}`)
    const prefix = path.join('licenses', `${dependency.name}-${dependency.version}`)
    await mkdir(path.join(destination, prefix), { recursive: true })
    for (const name of names) await cp(path.join(directory, name), path.join(destination, prefix, `${name}.txt`))
    licenses.push({ name: dependency.name, version: dependency.version, license: dependency.license,
      files: names.map(name => `${prefix.split(path.sep).join('/')}/${name}.txt`) })
  }
  await writeFile(path.join(destination, 'licenses', 'index.json'), JSON.stringify(licenses, null, 2) + '\n')
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildBrowserCredentials()
