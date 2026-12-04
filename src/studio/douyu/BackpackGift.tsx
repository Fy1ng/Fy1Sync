/**
 * Choosing what to give from the backpack (handoff items 54 and 55): either explicit
 * items and whole quantities no larger than the stock just read, or every item the main
 * process marks giftable in its own fresh read. Any change here retires the preview.
 */

import { useEffect, useState } from 'react'
import { ErrorText } from '../../ui/ErrorDetails'
import { apiClient } from '../../app/apiClient'
import type { DouyuGiftPlan, DouyuInventorySnapshot } from '../../../server/douyu/inventoryTypes'
import { Segmented } from '../kit'
import { planShapeOk, type GiftPlanHandle } from './giftPlan'
import { expiry, roomOk, wholeIn } from './giftFormat'
import { formatMsAsSeconds, parseSecondsToMs, SECONDS_INPUT_ERROR } from './durationSeconds'
import './backpack.css'

type Source = 'pick' | 'all'
const MAX_OPERATIONS = 10_000
const MAX_SPAN_MS = 86_400_000
const EMPTY_PICKS: Record<string, string> = {}

export function BackpackGift({ accountId, room, inventory, gift, locked, canGiftRoom }: {
  accountId: string
  room: string
  inventory: DouyuInventorySnapshot | null
  gift: GiftPlanHandle
  locked: boolean
  canGiftRoom: boolean
}): React.ReactNode {
  const [source, setSource] = useState<Source>('pick')
  const [picksByRoom, setPicksByRoom] = useState<Record<string, Record<string, string>>>({})
  const [gap, setGap] = useState(() => formatMsAsSeconds(1_000))

  const picks = roomOk(room) ? (picksByRoom[room] ?? EMPTY_PICKS) : EMPTY_PICKS
  const giftable = inventory?.items.filter((item) => item.canGift && item.quantity > 0) ?? []

  // A fresh read can drop items; a pick for an item that is gone is not a selection.
  // Keep each room's draft isolated so editing target room never leaks quantities across rooms.
  useEffect(() => {
    if (!inventory) return
    const ids = new Set(inventory.items.filter((item) => item.canGift).map((item) => item.propId))
    setPicksByRoom((all) => {
      const current = all[inventory.room]
      if (!current) return all
      const kept = Object.fromEntries(Object.entries(current).filter(([propId]) => ids.has(propId)))
      if (Object.keys(kept).length === Object.keys(current).length) return all
      const next = { ...all }
      if (Object.keys(kept).length === 0) delete next[inventory.room]
      else next[inventory.room] = kept
      return next
    })
  }, [inventory])

  const intervalMs = parseSecondsToMs(gap)
  const chosen = giftable.filter((item) => (picks[item.propId] ?? '') !== '')
  const badPick = chosen.some((item) => wholeIn(picks[item.propId]!, 1, item.quantity) === null)
  const selection = chosen.map((item) => ({ propId: item.propId, quantity: wholeIn(picks[item.propId]!, 1, item.quantity) ?? 0 }))
  const operations = chosen.reduce((sum, item) => sum + (item.batchSupported ? 1 : wholeIn(picks[item.propId]!, 1, item.quantity) ?? 0), 0)
  const tooLong = source === 'pick' && intervalMs !== null && (operations > MAX_OPERATIONS || operations * intervalMs > MAX_SPAN_MS)
  const formOk = canGiftRoom && roomOk(room) && intervalMs !== null && (source === 'all' || (chosen.length > 0 && !badPick && !tooLong))

  const edit = (apply: () => void): void => { if (locked) return; gift.discard(); apply() }

  const preview = (): void => {
    if (!formOk || !canGiftRoom || intervalMs === null || locked) return
    const asked = source === 'all' ? 'all' as const : selection
    const accepts = (value: unknown): value is DouyuGiftPlan => {
      if (!planShapeOk(value, accountId, room, 'inventory') || value.intervalMs !== intervalMs) return false
      if (value.rows.some((row) => typeof row.propId !== 'string')) return false
      if (asked === 'all') return true
      // The plan must give exactly what was picked, item by item.
      return value.rows.length === asked.length && asked.every((pick) => {
        const row = value.rows.find((entry) => entry.propId === pick.propId)
        return !!row && row.quantity * row.repeat === pick.quantity
      })
    }
    void gift.preview(
      () => apiClient.feature('previewDouyuInventoryGift', { accountId, input: { room, selection: asked, intervalMs } }),
      accepts,
    )
  }

  return (
    <div className="gift-form">
      <div className="gift-line">
        <Segmented<Source> label="赠送范围" value={source} disabled={locked}
          options={[{ value: 'pick', label: '指定道具' }, { value: 'all', label: '全部可赠道具' }]}
          onChange={(value) => edit(() => setSource(value))} />
        <label className="gift-field">
          <span>间隔</span>
          <input className="text-input num" inputMode="decimal" value={gap} disabled={locked} aria-label="赠送间隔（秒）"
            aria-invalid={intervalMs === null} onChange={(event) => { const next = event.target.value; edit(() => setGap(next)) }} />
          <span>秒</span>
        </label>
      </div>
      {intervalMs === null && <p className="form-error"><ErrorText error={SECONDS_INPUT_ERROR} message={SECONDS_INPUT_ERROR} /></p>}

      {source === 'all' ? (
        <p className="muted">赠送全部可赠道具，无法赠送的道具留在背包，请核对下方确认单</p>
      ) : !inventory ? (
        <p className="muted">读取库存后可选择道具</p>
      ) : giftable.length === 0 ? (
        <p className="muted">当前库存中没有可赠道具</p>
      ) : (
        <ul className="gift-picks">
          {giftable.map((item) => {
            const text = picks[item.propId] ?? ''
            const bad = text !== '' && wholeIn(text, 1, item.quantity) === null
            return (
              <li key={item.propId} data-on={text !== ''}>
                <span className="gift-pick-name">{item.name}</span>
                <span className="muted num">库存 {item.quantity} · {expiry(item.expiration)}</span>
                <input className="text-input num gift-qty" inputMode="numeric" value={text} placeholder="0" disabled={locked}
                  aria-label={`${item.name} 赠送数量`} aria-invalid={bad}
                  onChange={(event) => {
                    if (!roomOk(room)) return
                    const next = event.target.value
                    edit(() => setPicksByRoom((all) => {
                      const copy = { ...(all[room] ?? EMPTY_PICKS) }
                      if (next === '' || next === '0') delete copy[item.propId]
                      else copy[item.propId] = next
                      const updated = { ...all }
                      if (Object.keys(copy).length === 0) delete updated[room]
                      else updated[room] = copy
                      return updated
                    }))
                  }} />
              </li>
            )
          })}
        </ul>
      )}
      {source === 'pick' && badPick && <p className="form-error"><ErrorText error="数量须为 1 到当前库存之间的整数" message="数量须为 1 到当前库存之间的整数" /></p>}
      {tooLong && <p className="form-error"><ErrorText error={`请求次数或总时长超出上限（${MAX_OPERATIONS} 次，24 小时），请减少数量或间隔`} /></p>}
      {!roomOk(room) && <p className="form-error"><ErrorText error="请填写有效的目标房间号" message="请填写有效的目标房间号" /></p>}

      <div className="gift-actions">
        <button type="button" className={gift.plan ? 'btn-quiet small' : 'btn-solid small'}
          disabled={!formOk || locked || !!gift.busy} onClick={preview}>
          {gift.busy === 'plan' ? '生成中…' : gift.plan ? '重新生成确认单' : '生成确认单'}
        </button>
      </div>
    </div>
  )
}
