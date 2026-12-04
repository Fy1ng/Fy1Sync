/**
 * The current account's backpack and the two ways of gifting from this page (handoff items
 * 53-56): giving items already in the backpack, and buying a current gift to send.
 *
 * Reading never gives. Gifting always goes through one fixed confirmation page built by the
 * main process and an explicit confirm; changing the account, room, mode, items, numbers or
 * interval throws that page away. Unknown values stay unknown: no price, intimacy or expiry
 * is ever shown as 0 or 永久 because it was missing.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ErrorText, useErrorState } from '../../ui/ErrorDetails'
import { displayError } from '../../core/errorDetails'
import { apiClient } from '../../app/apiClient'
import type { DouyuInventorySnapshot } from '../../../server/douyu/inventoryTypes'
import { Segmented } from '../kit'
import { BackpackGift } from './BackpackGift'
import { GiftPlanView } from './GiftPlanView'
import { GiftPurchase } from './GiftPurchase'
import { useGiftPlan } from './giftPlan'
import { UNKNOWN, dateTime, expiry, money, roomOk } from './giftFormat'
import type { DouyuData } from './useDouyu'
import './backpack.css'
import { useRemembered } from '../../app/remembered'

type Mode = 'inventory' | 'purchase'

const snapshotOk = (value: unknown, accountId: string, room: string): value is DouyuInventorySnapshot => {
  const snapshot = value as DouyuInventorySnapshot | null
  return !!snapshot && snapshot.accountId === accountId && snapshot.room === room && Array.isArray(snapshot.items)
    && !!snapshot.totals && Array.isArray(snapshot.totals.knownValue)
}

export function Backpack({ data, room, canGive = true }: { data: DouyuData; room: string | null; canGive?: boolean }): React.ReactNode {
  const active = data.active
  const accountId = active?.id ?? null
  const loggedIn = !!active?.login.loggedIn
  const ready = loggedIn && !data.accountsBusy
  const taskRoom = data.tasks?.currentRoom && roomOk(data.tasks.currentRoom) ? data.tasks.currentRoom : null
  const danmakuRoom = room && roomOk(room) ? room : null
  const defaultInventoryRoom = taskRoom ?? danmakuRoom
  const roomConflict = Boolean(taskRoom && danmakuRoom && taskRoom !== danmakuRoom)
  const tasksAccountMatch = Boolean(data.tasks && accountId && data.tasks.activeAccountId === accountId)
  const authorizedGiftRoom = ready && tasksAccountMatch && taskRoom && !roomConflict ? taskRoom : null

  const gift = useGiftPlan(accountId)
  const [roomDraft, setRoomDraft] = useState<{ accountId: string | null; text: string } | null>(null)
  const manualDraft = roomDraft && roomDraft.accountId === accountId ? roomDraft : null
  const roomText = manualDraft ? manualDraft.text : (defaultInventoryRoom ?? '')
  const targetRoom = roomOk(roomText) ? roomText : null
  const canGiftTarget = Boolean(authorizedGiftRoom && targetRoom && targetRoom === authorizedGiftRoom)
  // Per account: reopening shows the last backpack at once; it is read again on open as before.
  const [inventory, setInventory] = useRemembered<DouyuInventorySnapshot | null>(accountId ? `douyu:inventory:${accountId}` : null, null)
  const [reading, setReading] = useState(false)
  const [readError, setReadError, readErrorDetail] = useErrorState('')
  const [mode, setMode] = useState<Mode>('inventory')
  const mounted = useRef(false)
  const generation = useRef(0)
  const owner = useRef(accountId)
  const readScope = useRef<{ accountId: string | null; targetRoom: string | null }>({ accountId, targetRoom })
  const prevAuthorizedRoom = useRef<string | null>(authorizedGiftRoom)
  const autoRead = useRef<string | null>(null)

  const giving = gift.busy === 'give'
  const locked = !ready || giving
  const { discard, discardPending, reset } = gift

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current++ }
  }, [])

  // A different account owns a different backpack: nothing read or typed for the old one stays.
  useLayoutEffect(() => {
    if (owner.current === accountId) return
    owner.current = accountId
    generation.current++
    autoRead.current = null
    setRoomDraft(null)
    setReading(false); setReadError('')
  }, [accountId])

  // Invalidate in-flight inventory reads and auto-read dedup when the active read scope changes.
  useLayoutEffect(() => {
    if (readScope.current.accountId === accountId && readScope.current.targetRoom === targetRoom) return
    readScope.current = { accountId, targetRoom }
    generation.current++
    autoRead.current = null
    setReading(false); setReadError('')
  }, [accountId, targetRoom])

  // Retire any unexecuted plan or in-flight preview immediately when gifting authorization changes.
  useLayoutEffect(() => {
    if (prevAuthorizedRoom.current === authorizedGiftRoom) return
    prevAuthorizedRoom.current = authorizedGiftRoom
    discardPending()
  }, [authorizedGiftRoom, discardPending])

  // Signing out invalidates any plan made while signed in.
  useEffect(() => { if (!loggedIn) reset() }, [loggedIn, reset])

  const load = async (roomOverride?: string, refresh = false, options?: { keepResult?: boolean }): Promise<void> => {
    const askedRoom = roomOverride ?? targetRoom
    if (!accountId || !ready || !askedRoom || gift.busy === 'give') return
    if (options?.keepResult) discardPending()
    else discard()
    const mine = ++generation.current
    const asked = accountId
    setReading(true); setReadError('')
    try {
      const response = await apiClient.feature('getDouyuInventory', refresh
        ? { accountId: asked, room: askedRoom, refresh: true }
        : { accountId: asked, room: askedRoom })
      if (!mounted.current || mine !== generation.current) return
      if (!response.ok) { setReadError(response); return }
      if (!snapshotOk(response.value, asked, askedRoom)) throw new Error('bad snapshot', { cause: response })
      setInventory(response.value)
    } catch (caught) {
      if (mounted.current && mine === generation.current) setReadError(displayError(caught, '背包读取失败，请重试'))
    } finally {
      if (mounted.current && mine === generation.current) setReading(false)
    }
  }

  const autoTarget = manualDraft === null ? defaultInventoryRoom : null
  const readKey = accountId && ready && autoTarget ? `${accountId}:${active?.login.nickname ?? ''}:${active?.login.expiresAt ?? ''}:${autoTarget}` : null
  // Reading is harmless, so the backpack is read once when a connected room is available for an account.
  useEffect(() => {
    if (!readKey || !autoTarget) { autoRead.current = null; return }
    if (giving) return
    if (autoRead.current === readKey) return
    if (!accountId || !ready) return
    autoRead.current = readKey
    void load(autoTarget, false, { keepResult: true })
  }, [readKey, autoTarget, accountId, ready, giving]) // load reads the latest room; it is not a trigger

  if (!active) return <div className="desk-pane"><p className="desk-empty">未设置当前账号。请在「账号」中设置。</p></div>
  if (!loggedIn) return <div className="desk-pane"><p className="desk-empty">当前账号未登录。请在「账号」中登录后使用背包。</p></div>

  const matchingInventory = inventory && accountId && targetRoom
    && inventory.accountId === accountId && inventory.room === targetRoom
    ? inventory : null
  const totals = matchingInventory?.totals

  return (
    <div className="desk-pane backpack">
      <div className="pack-bar">
        <label className="gift-field">
          <span>目标房间</span>
          <input className="text-input num pack-room" inputMode="numeric" value={roomText} disabled={locked}
            aria-label="目标房间号" aria-invalid={roomText !== '' && !roomOk(roomText)}
            onChange={(event) => {
              if (locked) return
              discard()
              setRoomDraft({ accountId, text: event.target.value.trim() })
            }} />
        </label>
        <button type="button" className="btn-quiet small" disabled={!ready || !targetRoom || reading || giving} onClick={() => void load(undefined, true)}>
          {reading ? '读取中…' : '刷新库存'}
        </button>
        <span className="muted">账号 <b>{active.label}</b></span>
      </div>
      {targetRoom && !canGiftTarget && (
        <p className="note-warn">
          {roomConflict
            ? '当前直播间状态同步中，请稍候再赠送'
            : !tasksAccountMatch
              ? '当前账号状态同步中，请稍候再赠送'
              : taskRoom
                ? `只能向当前直播间 ${taskRoom} 赠送，请修改目标房间`
                : '当前未连接有效直播间，暂时无法赠送（仍可刷新查看库存）'}
        </p>
      )}
      {roomText === '' && <p className="muted">请填写目标房间号，或先连接直播间</p>}

      <section aria-label="背包库存" className="pack-stock">
        {readError && <p className="form-error" role="alert"><ErrorText error={readErrorDetail ?? readError} message={readError} /></p>}
        {!matchingInventory ? (!readError && <p className="muted">{reading ? '正在读取背包…' : inventory && accountId && targetRoom && inventory.accountId === accountId && inventory.room !== targetRoom ? '目标房间已变更，请点击「刷新库存」核对该房间库存' : '尚未读取背包'}</p>) : (
          <>
            <p className="muted num">房间 {matchingInventory.room} · 读取于 {dateTime(matchingInventory.checkedAt)}</p>
            {matchingInventory.items.length === 0 ? <p className="muted">背包中没有道具</p> : (
              <div className="pack-scroll">
                <table className="pack-table">
                  <thead>
                    <tr><th>道具</th><th>数量</th><th>到期</th><th>单价</th><th>总价值</th><th>亲密度</th><th>赠送</th></tr>
                  </thead>
                  <tbody>
                    {matchingInventory.items.map((item) => (
                      <tr key={item.propId} data-off={!item.canGift}>
                        <td>{item.name}</td>
                        <td className="num">{item.quantity}</td>
                        <td className="num">{expiry(item.expiration)}</td>
                        <td className="num">{money(item.unitValue)}</td>
                        <td className="num">{money(item.totalValue)}</td>
                        <td className="num">{typeof item.intimacyTotal === 'number' ? item.intimacyTotal : UNKNOWN}</td>
                        <td>{item.canGift ? '可赠' : <span className="muted">{item.unavailableReason || '不可赠'}</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {totals && (
              <dl className="pack-totals" aria-label="背包汇总">
                <div><dt>道具总数</dt><dd className="num">{totals.quantity}</dd></div>
                <div>
                  <dt>已知价值</dt>
                  <dd className="num">{totals.knownValue.length ? totals.knownValue.map(money).join('，') : '无'}</dd>
                </div>
                <div><dt>价值未知</dt><dd className="num">{totals.unvaluedItems} 项</dd></div>
                <div><dt>已知亲密度</dt><dd className="num">{totals.knownIntimacy}</dd></div>
                <div><dt>亲密度未知</dt><dd className="num">{totals.unknownIntimacyItems} 项</dd></div>
              </dl>
            )}
            {matchingInventory.message && <p className="muted">{matchingInventory.message}</p>}
          </>
        )}
      </section>

      {canGive && <section aria-label="赠送" className="pack-give">
        <div className="step-head">
          <h3>赠送</h3>
          <Segmented<Mode> label="赠送方式" value={mode} disabled={locked}
            options={[{ value: 'inventory', label: '背包道具' }, { value: 'purchase', label: '购买礼物' }]}
            onChange={(value) => { if (locked) return; discard(); setMode(value) }} />
        </div>
        {mode === 'inventory'
          ? <BackpackGift key={accountId} accountId={active.id} room={targetRoom ?? ''} inventory={matchingInventory} gift={gift} locked={locked} canGiftRoom={canGiftTarget} />
          : <GiftPurchase key={`${accountId}:${targetRoom ?? ''}`} accountId={active.id} room={targetRoom ?? ''} gift={gift} locked={locked} ready={ready} canGiftRoom={canGiftTarget} />}
        <GiftPlanView gift={gift} accountId={active.id} accountLabel={active.label} authorizedRoom={authorizedGiftRoom} ready={ready} inventory={matchingInventory} />
      </section>}
    </div>
  )
}
