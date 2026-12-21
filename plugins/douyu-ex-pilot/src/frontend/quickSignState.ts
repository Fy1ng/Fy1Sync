import { useCallback, useEffect, useState } from 'react'
import {
  QUICK_SIGN_KINDS,
  type QuickSignKind,
  type QuickSignSnapshot,
} from '../shared/quickSignTypes'
import { hostUi, pluginInvoke, pluginSubscribe } from './hostBridge'

const EMPTY_QUICK_SIGN: QuickSignSnapshot = {
  runId: null,
  accountId: null,
  room: null,
  liveOnly: true,
  running: false,
  startedAt: null,
  finishedAt: null,
  items: [],
}

export const DEFAULT_QUICK_SIGN_KINDS: QuickSignKind[] = [...QUICK_SIGN_KINDS]

export function useQuickSign() {
  const { useRemembered, useErrorState, displayError } = hostUi()
  const [snapshot, setSnapshot] = useState<QuickSignSnapshot>(EMPTY_QUICK_SIGN)
  const [liveOnly, setLiveOnly] = useRemembered<boolean>('douyuex:quicksign:liveOnly', true)
  const [rawSelectedKinds, setSelectedKinds] = useRemembered<QuickSignKind[]>('douyuex:quicksign:kinds', DEFAULT_QUICK_SIGN_KINDS)
  const selectedKinds = QUICK_SIGN_KINDS.filter(k => Array.isArray(rawSelectedKinds) && rawSelectedKinds.includes(k))
  const [busy, setBusy] = useState(false)
  const [error, setError, errorDetail] = useErrorState('')

  useEffect(() => {
    let active = true
    const off = pluginSubscribe('quick-sign', (data) => {
      if (active && data && typeof data === 'object' && Array.isArray((data as QuickSignSnapshot).items)) {
        setSnapshot(data as QuickSignSnapshot)
      }
    })
    void pluginInvoke<QuickSignSnapshot>('getQuickSignState').then((res) => {
      if (active && res.ok && res.value && Array.isArray(res.value.items)) {
        setSnapshot(res.value)
      }
    }).catch(() => {})
    return () => { active = false; off() }
  }, [])

  const toggleKind = useCallback((kind: QuickSignKind, checked: boolean) => {
    const set = new Set(selectedKinds)
    if (checked) set.add(kind)
    else set.delete(kind)
    setSelectedKinds(QUICK_SIGN_KINDS.filter(k => set.has(k)))
  }, [selectedKinds, setSelectedKinds])

  const start = useCallback(async (accountId: string, room: string | null) => {
    if (busy || snapshot.running) return
    setBusy(true)
    setError('')
    try {
      const res = await pluginInvoke<QuickSignSnapshot>('startQuickSign', {
        accountId,
        liveOnly,
        room,
        kinds: selectedKinds,
      })
      if (!res.ok) {
        setError(res)
        return
      }
      if (res.value) setSnapshot(res.value)
    } catch (caught) {
      setError(displayError(caught, '一键签到启动失败，请重试'))
    } finally {
      setBusy(false)
    }
  }, [busy, snapshot.running, liveOnly, selectedKinds, setError, displayError])

  const cancel = useCallback(async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await pluginInvoke<QuickSignSnapshot>('cancelQuickSign')
      if (!res.ok) {
        setError(res)
        return
      }
      if (res.value) setSnapshot(res.value)
    } catch (caught) {
      setError(displayError(caught, '停止一键签到失败，请重试'))
    } finally {
      setBusy(false)
    }
  }, [busy, setError, displayError])

  return {
    snapshot,
    liveOnly,
    setLiveOnly,
    selectedKinds,
    toggleKind,
    busy,
    error,
    errorDetail,
    start,
    cancel,
  }
}
