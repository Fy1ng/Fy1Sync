/**
 * DouyuEx Native Gift Panel Extension Adapter.
 *
 * Attaches optional DouyuEx bulk/shortcut actions (one-click clear expiring free
 * props + link to DouyuEx's full backpack valuation workbench) onto Fy1Sync's
 * Native Gift Panel powered by `fy1.platform-douyu`.
 */

import type {
  PluginFrontendContext,
  PluginGiftExtensionAction,
  PluginGiftExtensionBanner,
  PluginGiftExtensionContribution,
  PluginGiftSnapshot,
} from '../../../../packages/plugin-sdk'

export function createDouyuGiftExtension(ctx: PluginFrontendContext): PluginGiftExtensionContribution {
  const collectExpiringFree = (snapshot: PluginGiftSnapshot | null) => {
    if (!snapshot || snapshot.backpack.status !== 'ready') return []
    return snapshot.backpack.items.filter(
      item => item.canGift && item.stock > 0 && item.valueClass === 'verified-free' && item.expireSoon,
    )
  }

  return {
    id: 'douyu-ex-gift-ext',
    platform: 'douyu',
    label: 'DouyuEx 扩展',
    description: '一键清空今日到期免费道具、查看完整背包估值与定时送礼计划',
    order: 10,

    getBanner({ target, snapshot, busy }): PluginGiftExtensionBanner | null {
      if (!target.canGift || busy) return null
      const expiring = collectExpiringFree(snapshot)
      if (expiring.length === 0) return null
      const total = expiring.reduce((sum, item) => sum + item.stock, 0)
      return {
        text: `有 ${total} 个免费道具今天到期`,
        buttonLabel: '一键清到期',
        request: {
          kind: 'inventory',
          target,
          selection: expiring.map(item => ({ itemId: item.id, quantity: item.stock })),
          intervalMs: 1_000,
        },
      }
    },

    getActions({ target, snapshot, busy }): readonly PluginGiftExtensionAction[] {
      const expiring = collectExpiringFree(snapshot)
      const total = expiring.reduce((sum, item) => sum + item.stock, 0)
      return [
        {
          id: 'clear-expiring-free',
          kind: 'preview-request',
          title: '一键清空到期免费道具',
          description: expiring.length > 0
            ? `已筛选 ${expiring.length} 种（共 ${total} 个）今天到期的免费道具，汇总确认后逐项送出。`
            : '当前背包没有今天到期的免费道具。',
          buttonLabel: expiring.length > 0 ? `预览到期免费清单 (${total})` : '暂无今日到期免费道具',
          disabled: busy || !target.canGift || expiring.length === 0,
          request: {
            kind: 'inventory',
            target,
            selection: expiring.map(item => ({ itemId: item.id, quantity: item.stock })),
            intervalMs: 1_000,
          },
        },
        {
          id: 'open-backpack-workbench',
          kind: 'open-settings',
          title: '完整背包估值与高级送礼',
          description: '跳转到「设置 > 插件 > DouyuEx」查看全部道具明细、亲密度估算与批量续牌工具。',
          buttonLabel: '前往插件高级面板',
          section: 'plugins',
          target: { pluginId: ctx.pluginId, pluginSubTab: 'backpack' },
        },
      ]
    },
  }
}
