import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

export const DEFAULT_SYSTEM_CA_CACHE_TTL_MS = 30 * 60_000

export interface NodeTlsCaApi {
  getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[]
  setDefaultCACertificates?: (certs: readonly string[]) => void
}

/**
 * Additively merge OS-trusted root CAs into Node's default TLS trust store while preserving
 * all bundled Mozilla root CAs. Safe and idempotent; never throws if the host store is unavailable.
 */
export function installNodeSystemCaCertificates(
  api: NodeTlsCaApi = tls as unknown as NodeTlsCaApi,
): { installed: boolean; total: number; added: number } {
  try {
    if (typeof api.getCACertificates !== 'function' || typeof api.setDefaultCACertificates !== 'function') {
      return { installed: false, total: 0, added: 0 }
    }
    const current = api.getCACertificates('default')
    const system = api.getCACertificates('system')
    const baseSet = new Set(current)
    if (!system.length) return { installed: false, total: baseSet.size, added: 0 }
    const merged = [...new Set([...current, ...system])]
    const added = merged.length - baseSet.size
    if (added <= 0) return { installed: false, total: merged.length, added: 0 }
    api.setDefaultCACertificates(merged)
    return { installed: true, total: merged.length, added }
  } catch {
    return { installed: false, total: 0, added: 0 }
  }
}

export interface CaBundleLease {
  readonly path: string
  release(): void
}

export interface SystemCaController {
  /** Monotonic invalidation generation for preventing stale writes after invalidate(). */
  currentGeneration(): number
  /** Synchronous check for an active session-level preference to use OS-trusted CAs in yt-dlp. */
  isPreferred(): boolean
  /** Record that yt-dlp should prefer OS-trusted CAs for the current session (no-op if generation is stale). */
  markPreferred(expectedGeneration?: number): void
  /** Clear cached preference (optional expectedGeneration guards against stale clears). */
  invalidate(expectedGeneration?: number): void
  /**
   * Acquire a ref-counted merged bundled+system PEM bundle on macOS (for PyInstaller OpenSSL,
   * which cannot read macOS Keychain via load_default_certs()). Returns undefined on Windows/Linux.
   */
  acquireCaBundle?(signal?: AbortSignal): Promise<CaBundleLease | undefined>
  /** Clean up any temporary CA bundle files created for external tools. */
  dispose?(): Promise<void>
}

export interface SystemCaControllerOptions {
  cacheTtlMs?: number
  now?: () => number
  platform?: NodeJS.Platform
  tlsApi?: NodeTlsCaApi
  tmpDir?: string
  writeFileImpl?: typeof writeFile
}

interface ManagedBundle {
  readonly dir: string
  readonly file: string
  refs: number
  retired: boolean
  removed: boolean
}

export function createSystemCaController(options: SystemCaControllerOptions = {}): SystemCaController {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_SYSTEM_CA_CACHE_TTL_MS
  const now = options.now ?? Date.now
  const platform = options.platform ?? process.platform
  const tlsApi = options.tlsApi ?? (tls as unknown as NodeTlsCaApi)
  const tmpDir = options.tmpDir ?? os.tmpdir()
  const writeBundleFile = options.writeFileImpl ?? writeFile

  let generation = 0
  let preferredUntil = 0
  let disposed = false
  let currentBundle: ManagedBundle | null = null
  let bundlePromise: Promise<ManagedBundle | undefined> | null = null
  const activeBundleTasks = new Set<Promise<unknown>>()
  const allBundles = new Set<ManagedBundle>()
  const pendingRemovals = new Set<Promise<unknown>>()

  const removeDir = (dir: string): Promise<void> => {
    const task = rm(dir, { recursive: true, force: true }).catch(() => {})
    pendingRemovals.add(task)
    void task.finally(() => pendingRemovals.delete(task))
    return task
  }

  const maybeReclaimBundle = (bundle: ManagedBundle): void => {
    if (!bundle.retired || bundle.refs > 0 || bundle.removed) return
    bundle.removed = true
    allBundles.delete(bundle)
    void removeDir(bundle.dir)
  }

  const retireCurrentBundle = (): void => {
    bundlePromise = null
    if (!currentBundle) return
    const retiring = currentBundle
    currentBundle = null
    retiring.retired = true
    maybeReclaimBundle(retiring)
  }

  return {
    currentGeneration(): number {
      return generation
    },

    isPreferred(): boolean {
      if (preferredUntil <= now()) {
        preferredUntil = 0
        return false
      }
      return true
    },

    markPreferred(expectedGeneration?: number): void {
      if (disposed) return
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return
      preferredUntil = now() + cacheTtlMs
    },

    invalidate(expectedGeneration?: number): void {
      if (expectedGeneration !== undefined && expectedGeneration !== generation) return
      generation++
      preferredUntil = 0
      retireCurrentBundle()
    },

    async acquireCaBundle(signal?: AbortSignal): Promise<CaBundleLease | undefined> {
      // Windows (Win32 CryptoAPI via ssl.enum_certificates) and Linux (/etc/ssl/certs) load OS CAs natively
      // in yt-dlp --compat-options no-certifi without needing a temp file or risking non-ASCII OpenSSL paths.
      if (disposed || platform !== 'darwin' || signal?.aborted) return undefined
      const requestGen = generation
      if (!bundlePromise) {
        const buildGen = generation
        let task: Promise<ManagedBundle | undefined>
        task = (async (): Promise<ManagedBundle | undefined> => {
          if (typeof tlsApi.getCACertificates !== 'function') return undefined
          const certs = [...new Set([
            ...tlsApi.getCACertificates('default'),
            ...tlsApi.getCACertificates('system'),
          ])]
          if (!certs.length) return undefined
          const dir = await mkdtemp(path.join(tmpDir, 'fy1sync-ca-'))
          const file = path.join(dir, 'cacert.pem')
          try {
            await writeBundleFile(file, `${certs.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
          } catch {
            await removeDir(dir)
            return undefined
          }
          const bundle: ManagedBundle = { dir, file, refs: 0, retired: false, removed: false }
          allBundles.add(bundle)
          if (disposed || buildGen !== generation) {
            bundle.retired = true
            maybeReclaimBundle(bundle)
            return undefined
          }
          currentBundle = bundle
          return bundle
        })().catch(() => undefined).then(bundle => {
          if (!bundle && bundlePromise === task) bundlePromise = null
          return bundle
        })
        activeBundleTasks.add(task)
        void task.finally(() => activeBundleTasks.delete(task))
        bundlePromise = task
      }
      const bundle = await bundlePromise
      if (!bundle || disposed || bundle.removed) return undefined
      if (signal?.aborted) {
        maybeReclaimBundle(bundle)
        return undefined
      }
      if (requestGen !== generation && bundle.retired) {
        maybeReclaimBundle(bundle)
        return undefined
      }
      bundle.refs++
      let released = false
      return {
        path: bundle.file,
        release() {
          if (released) return
          released = true
          bundle.refs = Math.max(0, bundle.refs - 1)
          maybeReclaimBundle(bundle)
        },
      }
    },

    async dispose(): Promise<void> {
      disposed = true
      generation++
      preferredUntil = 0
      retireCurrentBundle()
      await Promise.allSettled([...activeBundleTasks])
      for (const bundle of [...allBundles]) {
        bundle.retired = true
        bundle.refs = 0
        maybeReclaimBundle(bundle)
      }
      await Promise.allSettled([...pendingRemovals])
    },
  }
}
