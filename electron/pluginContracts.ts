import type {
  PluginInputClassification,
  PluginLogEntry,
  PluginPackagePreview,
  PluginPlatformCatalogEntry,
  PluginRestoreBundledResult,
  PluginRuntimeSnapshot,
  PluginSummary,
} from '../packages/plugin-sdk'

export interface PluginInstallActionResult {
  readonly status: 'installed' | 'cancelled'
  readonly plugin?: PluginSummary
}

export interface PluginPromptOpenResult {
  readonly status: 'opened' | 'queued' | 'duplicate'
}

export interface PluginMethods {
  getPluginsState: { args: undefined; result: PluginRuntimeSnapshot }
  installPluginPackage: { args: { filePath?: string } | undefined; result: PluginInstallActionResult }
  openPluginPackagePrompt: { args: { filePath: string }; result: PluginPromptOpenResult }
  getPendingPluginInstall: { args: undefined; result: PluginPackagePreview | null }
  confirmPendingPluginInstall: { args: { requestId: string }; result: PluginInstallActionResult }
  dismissPendingPluginInstall: { args: { requestId: string }; result: { cleared: boolean } }
  loadDevPluginDirectory: { args: { dirPath?: string } | undefined; result: PluginInstallActionResult }
  setPluginEnabled: { args: { id: string; enabled: boolean }; result: PluginSummary }
  reloadPlugin: { args: { id: string }; result: PluginSummary }
  uninstallPlugin: { args: { id: string; removeData?: boolean }; result: PluginRuntimeSnapshot }
  restoreBundledPlugins: { args: { id?: string } | undefined; result: PluginRestoreBundledResult }
  restartPluginHost: { args: undefined; result: PluginRuntimeSnapshot }
  exitPluginSafeMode: { args: undefined; result: { restarting: boolean } }
  getPluginLogs: { args: { id?: string } | undefined; result: PluginLogEntry[] }
  pluginInvoke: { args: { pluginId: string; method: string; args?: unknown }; result: unknown }
  getPlatformCatalog: { args: undefined; result: readonly PluginPlatformCatalogEntry[] }
  classifyMediaInput: { args: { input: string }; result: PluginInputClassification }
}

export const PLUGIN_METHODS = [
  'getPluginsState',
  'installPluginPackage',
  'openPluginPackagePrompt',
  'getPendingPluginInstall',
  'confirmPendingPluginInstall',
  'dismissPendingPluginInstall',
  'loadDevPluginDirectory',
  'setPluginEnabled',
  'reloadPlugin',
  'uninstallPlugin',
  'restoreBundledPlugins',
  'restartPluginHost',
  'exitPluginSafeMode',
  'getPluginLogs',
  'pluginInvoke',
  'getPlatformCatalog',
  'classifyMediaInput',
] as const satisfies readonly (keyof PluginMethods)[]
