/**
 * DouyuEx Pilot Plugin — Frontend Entrypoint.
 * Mounts 3 Douyu account desk sub-tabs (批量任务, 背包, 粉丝牌) and the floating
 * player GiftPanel dock slot using Fy1Sync's open plugin UI slots.
 */

import type { PluginFrontendContext, PluginPlayerContext, PluginDockSlotState } from '../../../../packages/plugin-sdk'
import { hostUi, setActivePluginContext } from './hostBridge'
import { Automations } from './Automations'
import { useAutomations } from './automationState'
import { Backpack } from './Backpack'
import { Renewal } from './Renewal'
import { GiftPanel } from './GiftPanel'
import './automations.css'
import './backpack.css'

function AutomationsTabPane(): React.ReactNode {
  const { useDouyu } = hostUi()
  const data = useDouyu()
  const state = useAutomations(true)
  return <Automations data={data} state={state} />
}

function BackpackTabPane({ room }: { room: string | null }): React.ReactNode {
  const { useDouyu } = hostUi()
  const data = useDouyu()
  return <Backpack data={data} room={room} />
}

function RenewalTabPane(): React.ReactNode {
  const { useDouyu } = hostUi()
  const data = useDouyu()
  const active = data.active
  return (
    <Renewal
      accountId={active?.id ?? null}
      accountLabel={active?.label ?? ''}
      ready={Boolean(active?.login.loggedIn && !data.accountsBusy)}
    />
  )
}

let disposers: Array<() => void> = []

export function activate(ctx: PluginFrontendContext): void {
  setActivePluginContext(ctx)
  disposers = []

  disposers.push(ctx.slots.registerAccountSubTab({
    id: 'automations',
    platform: 'douyu',
    label: '批量任务',
    order: 10,
    render: () => <AutomationsTabPane />,
  }))

  disposers.push(ctx.slots.registerAccountSubTab({
    id: 'backpack',
    platform: 'douyu',
    label: '背包',
    order: 20,
    render: ({ room }) => <BackpackTabPane room={room} />,
  }))

  disposers.push(ctx.slots.registerAccountSubTab({
    id: 'renewal',
    platform: 'douyu',
    label: '粉丝牌',
    order: 30,
    render: () => <RenewalTabPane />,
  }))

  let giftBusy = false
  let giftHasReceipt = false

  const computeDockState = (player: PluginPlayerContext): PluginDockSlotState => ({
    visible: Boolean(player.douyuRoom),
    retain: giftBusy || giftHasReceipt,
    busy: giftBusy,
    canClose: !giftBusy,
  })

  disposers.push(ctx.slots.registerPlayerDockAction({
    id: 'douyu-gift',
    label: '斗鱼礼物',
    order: 10,
    getInitialState: computeDockState,
    resolveState: (player) => computeDockState(player),
    renderButton: ({ open, setOpen }) => {
      const { Icon } = hostUi()
      return (
        <button
          type="button"
          className={`icon-btn dock-gift-btn${open ? ' is-open' : ''}`}
          aria-expanded={open}
          aria-label="礼物"
          title={open ? (giftBusy ? '正在赠送礼物' : '关闭礼物面板') : '赠送斗鱼礼物'}
          onClick={() => {
            if (open) {
              if (!giftBusy) setOpen(false)
              return
            }
            setOpen(true)
          }}
        >
          <Icon name="gift" />
        </button>
      )
    },
    renderPanel: ({ player, setOpen, openSettings, updateSlotState }) => (
      <GiftPanel
        room={player.douyuRoom ?? ''}
        onClose={() => { if (!giftBusy) setOpen(false) }}
        onOpenSettings={(section, account, subTab) => openSettings(section, { account, subTab })}
        onBusyChange={(busy) => {
          giftBusy = busy
          updateSlotState({
            visible: Boolean(player.douyuRoom),
            retain: giftBusy || giftHasReceipt,
            busy: giftBusy,
            canClose: !giftBusy,
          })
        }}
        onReceiptChange={(hasReceipt) => {
          giftHasReceipt = hasReceipt
          updateSlotState({
            visible: Boolean(player.douyuRoom),
            retain: giftBusy || giftHasReceipt,
            busy: giftBusy,
            canClose: !giftBusy,
          })
        }}
      />
    ),
  }))
}

export function deactivate(): void {
  for (const off of disposers.splice(0)) {
    try { off() } catch { /* Ignore slot cleanup errors. */ }
  }
  setActivePluginContext(null)
}
