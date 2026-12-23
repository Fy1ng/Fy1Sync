/**
 * Fy1Sync Independent Generic Website Fallback Plugin (`fy1.platform-ytdlp-generic`).
 * Strictly anonymous yt-dlp fallback for arbitrary public HTTP(S) websites unclaimed
 * by dedicated platform plugins. Zero credentials, zero core imports.
 */

import type { PluginBackendContext, PluginPlatformProvider } from '../../../../packages/plugin-sdk'
import {
  GENERIC_YTDLP_PLATFORM_ID,
  GENERIC_YTDLP_PLATFORM_LABEL,
  resolveGenericYtDlpStream,
} from './streamResolver'

let disposers: Array<() => void> = []

export function createGenericYtDlpProvider(ctx: PluginBackendContext): PluginPlatformProvider {
  return {
    id: GENERIC_YTDLP_PLATFORM_ID,
    label: GENERIC_YTDLP_PLATFORM_LABEL,
    capabilities: ['stream'],
    isFallback: true,
    async resolveStream(req, signal) {
      return resolveGenericYtDlpStream(req, ctx.tools, signal)
    },
  }
}

export function activate(ctx: PluginBackendContext): void {
  deactivate()
  if (!ctx.platform) {
    throw new Error('当前宿主版本不支持 platform.v1 平台插件注册能力')
  }
  const provider = createGenericYtDlpProvider(ctx)
  disposers.push(ctx.platform.register(provider))
}

export function deactivate(): void {
  for (const dispose of disposers.splice(0)) {
    try { dispose() } catch { /* Best-effort teardown. */ }
  }
}
