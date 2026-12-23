import { FeatureApiError, type FeatureHandlers } from '../../server/featureApi'
import { ERROR_TEXT, type FeatureErrorCode } from '../../server/featureApiError'
import type { PluginManager } from './pluginManager'
import { PluginManagerError } from './pluginManager'
import { PluginManifestError } from './manifest'
import { ZipExtractError } from './zipExtract'

import type { PluginInputClassification, PluginPackagePreview, PluginPlatformCatalogEntry } from '../../packages/plugin-sdk'
import type { PluginInstallActionResult, PluginPromptOpenResult } from '../pluginContracts'

export interface PluginHandlersDeps {
  manager: PluginManager
  choosePackageFile: (senderId?: number) => Promise<string | null>
  chooseDevDirectory: (senderId?: number) => Promise<string | null>
  exitSafeModeAndRestart: () => Promise<{ restarting: boolean }>
  openPluginPackagePrompt?: (filePath: string, senderId?: number) => PluginPromptOpenResult
  getPendingPluginInstall?: (senderId?: number) => PluginPackagePreview | null
  confirmPendingPluginInstall?: (requestId: string, senderId?: number) => Promise<PluginInstallActionResult>
  dismissPendingPluginInstall?: (requestId: string, senderId?: number) => { cleared: boolean }
  getPlatformCatalog?: () => readonly PluginPlatformCatalogEntry[] | Promise<readonly PluginPlatformCatalogEntry[]>
  classifyMediaInput?: (input: string) => Promise<PluginInputClassification> | PluginInputClassification
}

function makePluginApiError(code: string, message?: string, detail?: unknown): Error {
  const knownCode: FeatureErrorCode = Object.hasOwn(ERROR_TEXT, code) ? code as FeatureErrorCode : 'plugin-error'
  const err = new Error(message || ERROR_TEXT[knownCode]) as Error & { code: FeatureErrorCode; detail?: unknown }
  err.code = knownCode
  if (detail !== undefined) err.detail = detail
  return err
}

function mapPluginError(error: unknown): never {
  if (error instanceof FeatureApiError) throw error
  if (error instanceof PluginManagerError || error instanceof PluginManifestError || error instanceof ZipExtractError) {
    throw makePluginApiError(error.code, error.message)
  }
  throw makePluginApiError('plugin-error', error instanceof Error ? error.message : '插件操作失败')
}

function readOptionalObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FeatureApiError('invalid-arguments')
  return raw as Record<string, unknown>
}

export function createPluginHandlers(deps: PluginHandlersDeps): FeatureHandlers {
  return {
    getPluginsState: async (args) => {
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      const prep = await deps.manager.whenStaticCatalogPrepared()
      if (prep && !prep.ok) {
        throw makePluginApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable', prep.message)
      }
      return deps.manager.snapshot()
    },
    installPluginPackage: async (args, context) => {
      const obj = readOptionalObject(args)
      let filePath = typeof obj.filePath === 'string' && obj.filePath.trim() ? obj.filePath.trim() : null
      if (!filePath) {
        filePath = await deps.choosePackageFile(context?.senderId)
      }
      if (!filePath) return { status: 'cancelled' as const }
      try {
        const plugin = await deps.manager.installPackageFromFile(filePath)
        return { status: 'installed' as const, plugin }
      } catch (error) {
        mapPluginError(error)
      }
    },
    openPluginPackagePrompt: (args, context) => {
      const obj = readOptionalObject(args)
      if (typeof obj.filePath !== 'string' || !obj.filePath.trim()) {
        throw new FeatureApiError('invalid-arguments')
      }
      if (!deps.openPluginPackagePrompt) {
        throw new FeatureApiError('not-available')
      }
      try {
        return deps.openPluginPackagePrompt(obj.filePath, context?.senderId)
      } catch (error) {
        mapPluginError(error)
      }
    },
    getPendingPluginInstall: (args, context) => {
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      return deps.getPendingPluginInstall?.(context?.senderId) ?? null
    },
    confirmPendingPluginInstall: async (args, context) => {
      const obj = readOptionalObject(args)
      if (typeof obj.requestId !== 'string' || !obj.requestId) {
        throw new FeatureApiError('invalid-arguments')
      }
      if (!deps.confirmPendingPluginInstall) {
        throw new FeatureApiError('not-available')
      }
      try {
        return await deps.confirmPendingPluginInstall(obj.requestId, context?.senderId)
      } catch (error) {
        mapPluginError(error)
      }
    },
    dismissPendingPluginInstall: (args, context) => {
      const obj = readOptionalObject(args)
      if (typeof obj.requestId !== 'string' || !obj.requestId) {
        throw new FeatureApiError('invalid-arguments')
      }
      return deps.dismissPendingPluginInstall?.(obj.requestId, context?.senderId) ?? { cleared: false }
    },
    loadDevPluginDirectory: async (args, context) => {
      const obj = readOptionalObject(args)
      let dirPath = typeof obj.dirPath === 'string' && obj.dirPath.trim() ? obj.dirPath.trim() : null
      if (!dirPath) {
        dirPath = await deps.chooseDevDirectory(context?.senderId)
      }
      if (!dirPath) return { status: 'cancelled' as const }
      try {
        const plugin = await deps.manager.loadDevDirectory(dirPath)
        return { status: 'installed' as const, plugin }
      } catch (error) {
        mapPluginError(error)
      }
    },
    setPluginEnabled: async (args) => {
      const obj = readOptionalObject(args)
      if (typeof obj.id !== 'string' || !obj.id || typeof obj.enabled !== 'boolean') {
        throw new FeatureApiError('invalid-arguments')
      }
      try {
        return await deps.manager.setEnabled(obj.id, obj.enabled)
      } catch (error) {
        mapPluginError(error)
      }
    },
    reloadPlugin: async (args) => {
      const obj = readOptionalObject(args)
      if (typeof obj.id !== 'string' || !obj.id) {
        throw new FeatureApiError('invalid-arguments')
      }
      try {
        return await deps.manager.reloadPlugin(obj.id)
      } catch (error) {
        mapPluginError(error)
      }
    },
    uninstallPlugin: async (args) => {
      const obj = readOptionalObject(args)
      if (typeof obj.id !== 'string' || !obj.id || (obj.removeData !== undefined && typeof obj.removeData !== 'boolean')) {
        throw new FeatureApiError('invalid-arguments')
      }
      try {
        return await deps.manager.uninstallPlugin(obj.id, obj.removeData === true)
      } catch (error) {
        mapPluginError(error)
      }
    },
    restoreBundledPlugins: async (args) => {
      const obj = readOptionalObject(args)
      if (obj.id !== undefined && (typeof obj.id !== 'string' || !obj.id)) {
        throw new FeatureApiError('invalid-arguments')
      }
      try {
        return await deps.manager.restoreBundledPlugins(obj.id)
      } catch (error) {
        mapPluginError(error)
      }
    },
    restartPluginHost: async (args) => {
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      try {
        return await deps.manager.restartHost()
      } catch (error) {
        mapPluginError(error)
      }
    },
    exitPluginSafeMode: async (args) => {
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      return deps.exitSafeModeAndRestart()
    },
    getPluginLogs: (args) => {
      const obj = readOptionalObject(args)
      if (obj.id !== undefined && typeof obj.id !== 'string') {
        throw new FeatureApiError('invalid-arguments')
      }
      return deps.manager.getLogs(obj.id)
    },
    pluginInvoke: async (args) => {
      const obj = readOptionalObject(args)
      if (typeof obj.pluginId !== 'string' || !obj.pluginId || typeof obj.method !== 'string' || !obj.method) {
        throw new FeatureApiError('invalid-arguments')
      }
      const res = await deps.manager.invokePlugin(obj.pluginId, obj.method, obj.args)
      if (!res.ok) {
        throw makePluginApiError(res.code, res.message, res.detail)
      }
      return res.value
    },
    getPlatformCatalog: async (args) => {
      if (args !== undefined) throw new FeatureApiError('invalid-arguments')
      const prep = await deps.manager.whenStaticCatalogPrepared()
      if (prep && !prep.ok) {
        throw makePluginApiError(prep.reason === 'aborted' ? 'cancelled' : 'plugin-host-unavailable', prep.message)
      }
      return deps.getPlatformCatalog ? await deps.getPlatformCatalog() : (deps.manager.snapshot().platforms ?? [])
    },
    classifyMediaInput: async (args) => {
      const obj = readOptionalObject(args)
      if (typeof obj.input !== 'string' || obj.input.length > 8192) {
        throw new FeatureApiError('invalid-arguments')
      }
      if (!deps.classifyMediaInput) {
        return { matched: false }
      }
      try {
        return await deps.classifyMediaInput(obj.input)
      } catch (error) {
        mapPluginError(error)
      }
    },
  }
}
