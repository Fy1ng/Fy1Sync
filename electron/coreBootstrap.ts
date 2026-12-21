import { app, dialog, protocol } from 'electron'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveIsolatedUserDataDir } from './isolatedUserData'
import { stripPluginPackageArgs } from './plugins/fileAssociation'
import {
  commitVerifiedCoreSlotSync,
  fallbackFromCorruptCommittedSlotSync,
  markCoreCleanCloseSync,
  markCoreSafeRestartHandoffSync,
  prepareCoreBootSync,
  rollbackVerifiedCoreSlotSync,
  syncNsisUninstallRegistrySync,
  type CoreSlotId,
} from './coreSlots'

export interface CoreBootRuntimeBridge {
  installDir: string
  activeSlot: CoreSlotId
  slotDir: string
  networkRuntimePath: string
  version: string
  phase: 'committed' | 'verifying'
  txId: string | null
  bootId: string
  isVerificationOwner: boolean
  rolledBackOnBoot: boolean
  disposableOfflineUserDataDir: string | null
  commitHealthy(): { committed: boolean; registrySynced: boolean; registryError?: string }
  markCleanClose(): boolean
  markSafeRestartHandoff(userDataDir: string): boolean
  rollbackAndRelaunch(reason: string): boolean
}

const g = globalThis as typeof globalThis & {
  __FY1SYNC_SCHEMES_REGISTERED__?: boolean
  __FY1SYNC_SINGLE_INSTANCE_LOCKED__?: boolean
  __FY1SYNC_DISPOSABLE_USER_DATA__?: string | null
  __FY1SYNC_CORE_BOOT__?: CoreBootRuntimeBridge
}

// Register `app://` once before `ready` so candidate core code never double-registers.
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}])
g.__FY1SYNC_SCHEMES_REGISTERED__ = true

app.setName('Fy1Sync')

let disposableOfflineUserDataDir: string | null = null
try {
  const isolated = resolveIsolatedUserDataDir(
    process.env,
    app.getPath('userData'),
    {
      disposableRoot: tmpdir(),
      createDisposableDir: root => mkdtempSync(path.join(root, 'fy1sync-offline-')),
    },
  )
  if (isolated.path) {
    mkdirSync(isolated.path, { recursive: true })
    app.setPath('userData', isolated.path)
    app.setPath('sessionData', isolated.path)
    if (isolated.disposable) disposableOfflineUserDataDir = isolated.path
  }
} catch {
  app.exit(1)
  process.exit(1)
}
g.__FY1SYNC_DISPOSABLE_USER_DATA__ = disposableOfflineUserDataDir

function bootCore(): void {
  const installDir = path.dirname(process.execPath)
  const userDataDir = app.getPath('userData')
  let resolution: ReturnType<typeof prepareCoreBootSync>
  try {
    resolution = prepareCoreBootSync({ installDir, userDataDir })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (process.env.STREAM_SYNC_E2E !== '1') {
      try { dialog.showErrorBox('Fy1Sync 启动失败', `应用核心文件无法校验，请使用完整安装包修复安装。\n\n${detail}`) } catch { /* Ignore. */ }
    }
    app.exit(1)
    return
  }

  let finalized = false
  const bridge: CoreBootRuntimeBridge = {
    installDir: resolution.installDir,
    activeSlot: resolution.activeSlot,
    slotDir: resolution.slotDir,
    networkRuntimePath: resolution.networkRuntimePath,
    version: resolution.version,
    phase: resolution.phase,
    txId: resolution.txId,
    bootId: resolution.bootId,
    isVerificationOwner: resolution.isVerificationOwner,
    rolledBackOnBoot: resolution.rolledBackOnBoot,
    disposableOfflineUserDataDir,
    commitHealthy() {
      if (finalized || !resolution.isVerificationOwner || !resolution.txId) {
        return { committed: false, registrySynced: false }
      }
      const result = commitVerifiedCoreSlotSync({
        installDir: resolution.installDir,
        txId: resolution.txId,
        bootId: resolution.bootId,
      })
      if (!result.committed) return { committed: false, registrySynced: false }
      finalized = true
      bridge.phase = 'committed'
      resolution.releaseAttemptLease()
      const registry = result.version
        ? syncNsisUninstallRegistrySync(resolution.installDir, result.version)
        : { ok: false, error: 'missing-version' }
      return { committed: true, registrySynced: registry.ok, ...(registry.error ? { registryError: registry.error } : {}) }
    },
    markCleanClose() {
      if (finalized || !resolution.isVerificationOwner || !resolution.txId) return false
      const marked = markCoreCleanCloseSync({
        installDir: resolution.installDir,
        txId: resolution.txId,
        bootId: resolution.bootId,
      })
      if (marked) finalized = true
      return marked
    },
    markSafeRestartHandoff(targetUserDataDir: string) {
      if (finalized || !resolution.isVerificationOwner || !resolution.txId) return false
      const marked = markCoreSafeRestartHandoffSync({
        installDir: resolution.installDir,
        txId: resolution.txId,
        bootId: resolution.bootId,
        userDataDir: targetUserDataDir,
      })
      if (marked) finalized = true
      return marked
    },
    rollbackAndRelaunch(reason: string) {
      if (finalized || !resolution.isVerificationOwner || !resolution.txId) return false
      const rolledBack = rollbackVerifiedCoreSlotSync({
        installDir: resolution.installDir,
        txId: resolution.txId,
        bootId: resolution.bootId,
        reason,
      })
      if (!rolledBack) return false
      finalized = true
      resolution.releaseAttemptLease()
      resolution.releaseSlotLease()
      app.releaseSingleInstanceLock()
      app.relaunch({ args: stripPluginPackageArgs(process.argv.slice(1)) })
      return true
    },
  }

  g.__FY1SYNC_CORE_BOOT__ = bridge

  try {
    // Load the selected A/B core entrypoint inside its slot ASAR.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(resolution.mainEntryPath)
  } catch (error) {
    if (resolution.isVerificationOwner && resolution.txId) {
      // Never load the previous slot into a process whose top-level Electron state may be polluted;
      // roll back state.json under mutex and relaunch a clean process on the previous slot.
      const reason = error instanceof Error ? `bootstrap-require-failed: ${error.message}` : 'bootstrap-require-failed'
      const rolledBack = bridge.rollbackAndRelaunch(reason.slice(0, 240))
      if (rolledBack) {
        app.exit(0)
        return
      }
    } else if (resolution.phase === 'committed' && process.env.FY1SYNC_CORE_FALLBACK_ATTEMPTED !== '1') {
      // Self-heal from on-disk corruption in a previously committed slot by switching to the verified backup slot once.
      const fallback = fallbackFromCorruptCommittedSlotSync({
        installDir: resolution.installDir,
        failedSlot: resolution.activeSlot,
      })
      if (fallback.recovered) {
        finalized = true
        resolution.releaseSlotLease()
        app.releaseSingleInstanceLock()
        process.env.FY1SYNC_CORE_FALLBACK_ATTEMPTED = '1'
        app.relaunch({ args: stripPluginPackageArgs(process.argv.slice(1)) })
        app.exit(0)
        return
      }
    }
    const detail = error instanceof Error ? error.message : String(error)
    if (process.env.STREAM_SYNC_E2E !== '1') {
      try { dialog.showErrorBox('Fy1Sync 启动失败', `无法加载应用核心模块，请使用完整安装包修复。\n\n${detail}`) } catch { /* Ignore. */ }
    }
    app.exit(1)
  }
}

// Determine primary instance eligibility BEFORE claiming any core verification ownership,
// so forwarded second-instance launches never count as failed candidate boots.
const primaryInstance = app.requestSingleInstanceLock()
g.__FY1SYNC_SINGLE_INSTANCE_LOCKED__ = primaryInstance
if (!primaryInstance) {
  app.quit()
} else {
  bootCore()
}
