import type {
  PluginLogEntry,
  PluginPackagePreview,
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
  restartPluginHost: { args: undefined; result: PluginRuntimeSnapshot }
  exitPluginSafeMode: { args: undefined; result: { restarting: boolean } }
  getPluginLogs: { args: { id?: string } | undefined; result: PluginLogEntry[] }
  pluginInvoke: { args: { pluginId: string; method: string; args?: unknown }; result: unknown }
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
  'restartPluginHost',
  'exitPluginSafeMode',
  'getPluginLogs',
  'pluginInvoke',
] as const satisfies readonly (keyof PluginMethods)[]
