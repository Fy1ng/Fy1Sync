/**
 * Buying a current gift and sending it repeatedly (handoff item 56). Reading the catalog
 * never sends anything; quantity, count and interval are always typed by the viewer and
 * shown again on the confirmation page. The catalog's countLimit of 0 means "no declared
 * limit", not "out of stock" — whether a gift can be sent is `available` plus the preview.
 */

import { useEffect, useRef, useState } from 'react'
import type { DouyuGiftCatalog, DouyuGiftPlan } from '../backend/inventoryTypes'
import { hostUi, pluginInvoke } from './hostBridge'
import { planShapeOk, type GiftPlanHandle } from './giftPlan'
import { allowedPurchaseQuantities, dateTime, money, parsePurchaseQuantity, roomOk, sortCatalogItems, wholeIn } from './giftFormat'
import { formatMsAsSeconds, parseSecondsToMs, SECONDS_INPUT_ERROR } from './durationSeconds'
import './backpack.css'

const MAX_REPEAT = 10_000
const MAX_SPAN_MS = 86_400_000

export function GiftPurchase({ accountId, room, gift, locked, ready, canGiftRoom }: {
  accountId: string
  room: string
  gift: GiftPlanHandle
  locked: boolean
  ready: boolean
  canGiftRoom: boolean
}): React.ReactNode {
  const { ErrorText, useErrorState, displayError } = hostUi()
  const [catalog, setCatalog] = useState<DouyuGiftCatalog | null>(null)
  const [reading, setReading] = useState(false)
  const [readError, setReadError, readErrorDetail] = useErrorState('')
  const [giftId, setGiftId] = useState('')
  const [quantity, setQuantity] = useState('')
  const [repeat, setRepeat] = useState('')
  const [gap, setGap] = useState(() => formatMsAsSeconds(1_000))
  const mounted = useRef(false)
  const generation = useRef(0)
  const giftIdRef = useRef(giftId)
  giftIdRef.current = giftId
  const quantityRef = useRef(quantity)
  quantityRef.current = quantity

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current++ }
  }, [])

  const load = async (): Promise<void> => {
    if (!roomOk(room) || reading || locked) return
    const mine = ++generation.current
    const asked = room
    setReading(true); setReadError('')
    try {
      const response = await pluginInvoke<DouyuGiftCatalog>(
        'getGiftCatalog',
        catalog ? { room: asked, refresh: true } : { room: asked },
      )
      if (!mounted.current || mine !== generation.current) return
      if (!response.ok) { setReadError(response); return }
      const value = response.value
      if (!value || value.room !== asked || !Array.isArray(value.items)) throw new Error('bad catalog', { cause: response })
      setCatalog(value)
      const currentGiftId = giftIdRef.current
      if (currentGiftId) {
        const refreshed = value.items.find((item) => item.giftId === currentGiftId && item.available)
        if (!refreshed) {
          gift.discardPending()
          setGiftId('')
        } else {
          const tiers = allowedPurchaseQuantities(refreshed)
          if (tiers) {
            const currentQty = wholeIn(quantityRef.current, 1, Number.MAX_SAFE_INTEGER)
            if ((tiers.length === 1 && tiers[0] === 1) || (quantityRef.current !== '' && (currentQty === null || !tiers.includes(currentQty)))) {
              setQuantity(String(tiers[0]))
            }
          }
        }
      }
    } catch (caught) {
      if (mounted.current && mine === generation.current) setReadError(displayError(caught, '礼物目录读取失败，请重试'))
    } finally {
      if (mounted.current && mine === generation.current) setReading(false)
    }
  }

  const sortedItems = catalog ? (() => {
    const grouped = sortCatalogItems(catalog.items)
    return [...grouped.available, ...grouped.unavailable]
  })() : []
  const chosen = catalog?.items.find((item) => item.giftId === giftId) ?? null
  const limit = chosen && chosen.countLimit !== null && chosen.countLimit > 0 ? chosen.countLimit : null
  const allowedTiers = allowedPurchaseQuantities(chosen)
  const singleUnitOnly = allowedTiers !== null && allowedTiers.length === 1 && allowedTiers[0] === 1
  const perSend = parsePurchaseQuantity(quantity, chosen)
  const times = wholeIn(repeat, 1, MAX_REPEAT)
  const intervalMs = parseSecondsToMs(gap)
  const tooLong = times !== null && intervalMs !== null && intervalMs * (times - 1) > MAX_SPAN_MS
  const tooMany = perSend !== null && times !== null && !Number.isSafeInteger(perSend * times)
  const formOk = canGiftRoom && roomOk(room) && !!chosen?.available && perSend !== null && times !== null && intervalMs !== null && !tooLong && !tooMany

  const edit = (apply: () => void): void => { if (locked) return; gift.discard(); apply() }

  const preview = (): void => {
    if (!formOk || !canGiftRoom || !chosen || perSend === null || times === null || intervalMs === null || locked) return
    const input = { room, giftId: chosen.giftId, quantity: perSend, repeat: times, intervalMs }
    const accepts = (value: unknown): value is DouyuGiftPlan => {
      if (!planShapeOk(value, accountId, room, 'purchase')) return false
      const row = value.rows[0]!
      // Every number the viewer typed must come back unchanged; the confirmation shows the plan.
      return value.rows.length === 1 && row.giftId === input.giftId && row.quantity === input.quantity && row.repeat === input.repeat
        && value.repeat === input.repeat && value.intervalMs === input.intervalMs && value.totalOperations === input.repeat
    }
    void gift.preview(() => pluginInvoke<DouyuGiftPlan>('previewPurchaseGift', { accountId, input }), accepts)
  }

  return (
    <div className="gift-form">
      <div className="gift-line">
        <button type="button" className={catalog ? 'btn-quiet small' : 'btn-solid small'}
          disabled={!ready || !roomOk(room) || reading || locked} onClick={() => void load()}>
          {reading ? '读取中…' : catalog ? '重新读取礼物目录' : '读取礼物目录'}
        </button>
        {catalog && <span className="muted num">房间 {catalog.room} · 读取于 {dateTime(catalog.checkedAt)}{catalog.onceLimit !== null ? ` · 单次上限 ${catalog.onceLimit}` : ''}</span>}
      </div>
      {readError && <p className="form-error" role="alert"><ErrorText error={readErrorDetail ?? readError} message={readError} /></p>}
      <p className="muted">使用账号余额购买并赠送，不使用背包道具。价格单位为鱼翅或鱼丸。</p>

      {catalog && (catalog.items.length === 0 ? <p className="muted">目录中没有礼物</p> : (
        <ul className="gift-catalog" role="radiogroup" aria-label="礼物目录">
          {sortedItems.map((item) => {
            const itemTiers = allowedPurchaseQuantities(item)
            return (
              <li key={item.giftId} data-on={item.giftId === giftId} data-off={!item.available}>
                <label>
                  <input type="radio" name="gift-catalog" checked={item.giftId === giftId} disabled={locked || !item.available}
                    aria-label={item.name}
                    onChange={() => edit(() => {
                      setGiftId(item.giftId)
                      if (itemTiers && itemTiers.length === 1 && itemTiers[0] === 1) {
                        setQuantity('1')
                      } else if (itemTiers && quantity !== '') {
                        const currentQty = wholeIn(quantity, 1, Number.MAX_SAFE_INTEGER)
                        if (currentQty === null || !itemTiers.includes(currentQty)) setQuantity(String(itemTiers[0]))
                      }
                    })} />
                  <span className="gift-pick-name">{item.name}</span>
                  <span className="num">{money(item.unitPrice)}</span>
                  <span className="muted">
                    {item.available
                      ? itemTiers
                        ? (itemTiers.length === 1 && itemTiers[0] === 1 ? '单次限 1 个' : `档位 ${itemTiers.join('/')}`)
                        : '可赠'
                      : item.unavailableReason || '当前不可赠'}
                    {item.countLimit !== null && item.countLimit > 0 ? ` · 每次最多 ${item.countLimit}` : ''}
                  </span>
                </label>
              </li>
            )
          })}
        </ul>
      ))}

      {catalog && (
        <div className="gift-line gift-numbers">
          <label className="gift-field">
            <span>每次数量</span>
            <input className="text-input num" inputMode="numeric" value={quantity} disabled={locked || singleUnitOnly} aria-label="每次数量"
              aria-invalid={quantity !== '' && perSend === null} onChange={(event) => { const next = event.target.value; edit(() => setQuantity(next)) }} />
          </label>
          <label className="gift-field">
            <span>次数</span>
            <input className="text-input num" inputMode="numeric" value={repeat} disabled={locked} aria-label="赠送次数"
              aria-invalid={repeat !== '' && times === null} onChange={(event) => { const next = event.target.value; edit(() => setRepeat(next)) }} />
          </label>
          <label className="gift-field">
            <span>间隔</span>
            <input className="text-input num" inputMode="decimal" value={gap} disabled={locked} aria-label="购买赠送间隔（秒）"
              aria-invalid={intervalMs === null} onChange={(event) => { const next = event.target.value; edit(() => setGap(next)) }} />
            <span>秒</span>
          </label>
        </div>
      )}
      {catalog && allowedTiers && !singleUnitOnly && (
        <div className="gift-tier-row" role="group" aria-label="可选单次数量档位">
          <span className="muted">可选档位</span>
          {allowedTiers.map((tier) => (
            <button
              key={tier}
              type="button"
              className="gift-chip"
              data-on={quantity === String(tier) || undefined}
              disabled={locked}
              onClick={() => edit(() => setQuantity(String(tier)))}
            >
              {tier}
            </button>
          ))}
        </div>
      )}
      {catalog && quantity !== '' && perSend === null && (
        <p className="form-error">
          <ErrorText
            error={allowedTiers
              ? `该礼物每次仅支持送 ${allowedTiers.join('、')} 个`
              : `每次数量须为${limit ? ` 1 到 ${limit} ` : '正'}整数`}
          />
        </p>
      )}
      {catalog && repeat !== '' && times === null && <p className="form-error"><ErrorText error={`次数须为 1 到 ${MAX_REPEAT} 的整数`} /></p>}
      {catalog && intervalMs === null && <p className="form-error"><ErrorText error={SECONDS_INPUT_ERROR} message={SECONDS_INPUT_ERROR} /></p>}
      {(tooLong || tooMany) && <p className="form-error"><ErrorText error="计划总时长不得超过 24 小时，总量须在可计算范围内" message="计划总时长不得超过 24 小时，总量须在可计算范围内" /></p>}
      {!roomOk(room) && <p className="form-error"><ErrorText error="请填写有效的目标房间号" message="请填写有效的目标房间号" /></p>}

      {catalog && (
        <div className="gift-actions">
          <button type="button" className={gift.plan ? 'btn-quiet small' : 'btn-solid small'}
            disabled={!ready || !formOk || locked || !!gift.busy} onClick={preview}>
            {gift.busy === 'plan' ? '生成中…' : gift.plan ? '重新生成确认单' : '生成确认单'}
          </button>
        </div>
      )}
    </div>
  )
}
