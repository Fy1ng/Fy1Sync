/**
 * Official Douyu Platform Plugin — Frontend Entrypoint.
 *
 * Registers the Douyu Native Gift Provider slot powering Fy1Sync's built-in
 * platform-agnostic Gift Panel. Performs zero backend RPCs at mount time so
 * `fy1.platform-douyu`'s worker remains dormant until actually used.
 */

import type { PluginFrontendContext } from '../../../../packages/plugin-sdk'
import { createDouyuGiftProvider } from './douyuGiftProvider'

let disposers: Array<() => void> = []

export function activate(ctx: PluginFrontendContext): void {
  deactivate()
  disposers.push(ctx.slots.registerGiftProvider(createDouyuGiftProvider(ctx)))
}

export function deactivate(): void {
  for (const dispose of disposers.splice(0)) {
    try { dispose() } catch { /* Teardown is idempotent. */ }
  }
}
