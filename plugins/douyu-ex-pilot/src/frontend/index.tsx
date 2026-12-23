/**
 * DouyuEx Open Plugin — Frontend Entrypoint.
 * - Registers one unified workbench inside `设置 -> 插件 -> DouyuEx` (no tabs injected into core 账号 -> 斗鱼).
 * - Registers the classic DouyuEx Pokeball button on the player dock opening a DanmakuPanel-style floating popover
 *   (一键签到 / 一键续牌 / 扩展功能: 自动钓鱼、抢红包、开宝箱、定时弹幕).
 * - Registers optional Gift Extension slots augmenting Fy1Sync's Native Gift Panel
 *   (powered by `fy1.platform-douyu`).
 */

import type { PluginFrontendContext, PluginDockSlotState } from '../../../../packages/plugin-sdk'
import { setActivePluginContext } from './hostBridge'
import { PokeballIcon } from './PokeballIcon'
import { DouyuExPanel } from './DouyuExPanel'
import { DouyuExSettingsPage } from './DouyuExSettingsPage'
import { createDouyuGiftExtension } from './douyuGiftExtension'
import './automations.css'
import './backpack.css'
import './douyuEx.css'

let disposers: Array<() => void> = []

export function activate(ctx: PluginFrontendContext): void {
  setActivePluginContext(ctx)
  disposers = []

  // Unified plugin settings workbench under 设置 -> 插件 -> DouyuEx.
  disposers.push(ctx.slots.registerSettingsSection({
    id: 'douyu-ex',
    label: 'DouyuEx',
    description: '斗鱼一键签到、一键续牌、房间扩展（自动钓鱼/抢红包/开宝箱/定时弹幕）、批量任务与背包',
    keywords: ['斗鱼', 'douyu', 'douyuex', '精灵球', '签到', '续牌', '钓鱼', '红包', '宝箱', '定时弹幕', '背包', '粉丝牌'],
    icon: () => <PokeballIcon size={16} />,
    order: 10,
    subPages: [
      {
        id: 'tasks',
        label: '房间与扩展',
        description: '自动钓鱼、自动抢礼物红包、半自动开宝箱、定时弹幕与直播间签到',
        keywords: ['房间任务', '自动钓鱼', '钓鱼', '抢红包', '红包', '开宝箱', '宝箱', '定时弹幕', '活动设置'],
      },
      {
        id: 'automations',
        label: '一键签到与批量任务',
        description: '一键签到、批量鱼吧签到、客户端签到、等级任务奖励、观看积分与关注任务',
        keywords: ['一键签到', '批量任务', '鱼吧', '登录鱼吧', '客户端签到', '粉丝家园', '钻粉联赛', '积分签到', '等级任务奖励', '观看积分', '星推'],
      },
      {
        id: 'renewal',
        label: '一键续牌与粉丝牌',
        description: '查看粉丝牌、批量赠送荧光棒续牌与查询粉丝牌持有天数',
        keywords: ['一键续牌', '续牌', '粉丝牌', '荧光棒', '牌龄'],
      },
      {
        id: 'backpack',
        label: '背包与送礼',
        description: '查看背包总价值、道具明细及送礼预览确认',
        keywords: ['背包', '送礼', '礼物', '道具', '荧光棒'],
      },
      {
        id: 'credits',
        label: '关于与致谢',
        description: '原版 DouyuEx (MIT 协议) 作者致谢与 GitHub 仓库跳转',
        keywords: ['致谢', '开源', 'mit', '小淳', '仓库', 'github', '关于'],
      },
    ],
    render: ({ room, requestedSubTab, requestedSubTabToken }) => (
      <DouyuExSettingsPage
        room={room}
        requestedSubTab={requestedSubTab}
        requestedSubTabToken={requestedSubTabToken}
      />
    ),
  }))

  // 1. Primary DouyuEx Pokeball dock button + DanmakuPanel-style floating panel.
  let exBusy = false
  const computeExDockState = (): PluginDockSlotState => ({
    visible: true,
    retain: exBusy,
    busy: exBusy,
    canClose: !exBusy,
  })

  disposers.push(ctx.slots.registerPlayerDockAction({
    id: 'douyu-ex',
    label: 'DouyuEx',
    description: '精灵球快捷面板：一键签到、一键续牌与自动钓鱼/抢红包/开宝箱/定时弹幕开关',
    order: 10,
    renderIcon: () => <PokeballIcon size={20} />,
    getInitialState: computeExDockState,
    resolveState: computeExDockState,
    renderButton: ({ open, setOpen }) => (
      <button
        type="button"
        className={`icon-btn douyuex-dock-btn${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-label="DouyuEx"
        title={open ? (exBusy ? 'DouyuEx 正在执行操作' : '关闭 DouyuEx 面板') : 'DouyuEx（一键签到 · 一键续牌 · 扩展功能）'}
        onClick={() => {
          if (open) {
            if (!exBusy) setOpen(false)
            return
          }
          setOpen(true)
        }}
      >
        <PokeballIcon size={20} />
      </button>
    ),
    renderPanel: ({ player, setOpen, openSettings, updateSlotState }) => (
      <DouyuExPanel
        room={player.douyuRoom}
        onClose={() => { if (!exBusy) setOpen(false) }}
        onOpenSettings={(subTab) => openSettings('plugins', { pluginId: ctx.pluginId, pluginSubTab: subTab })}
        onBusyChange={(busy) => {
          exBusy = busy
          updateSlotState({
            visible: true,
            retain: busy,
            busy,
            canClose: !busy,
          })
        }}
      />
    ),
  }))

  // 2. Register optional DouyuEx Gift Extension slots onto Fy1Sync's Native Gift Panel
  //    (the core Douyu Gift Provider now lives inside official `fy1.platform-douyu`).
  disposers.push(ctx.slots.registerGiftExtension(createDouyuGiftExtension(ctx)))
}

export function deactivate(): void {
  for (const dispose of disposers.splice(0)) {
    try { dispose() } catch { /* ignore */ }
  }
  setActivePluginContext(null)
}
