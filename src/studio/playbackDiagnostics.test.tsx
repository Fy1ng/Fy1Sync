import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Session, type SessionSnapshot } from '../app/session'
import type { AutoSyncRunResult } from '../sync/autoSync'
import { PlaybackRecoveryPrompt, startAutoAlign } from './sync'

let session: Session
let snapshot: SessionSnapshot
vi.mock('../app/SessionContext', () => ({ useSession: () => session, useSessionSnapshot: () => snapshot }))

beforeEach(() => {
  vi.useFakeTimers()
  session = new Session({ createSampler: () => null })
  const initial = session.flush()
  snapshot = { ...initial, autoSync: { ...initial.autoSync, ready: true }, media: {
    official: { ...initial.media.official, status: 'ready' },
    commentary: { ...initial.media.commentary, status: 'ready' },
  } }
  vi.spyOn(session, 'snapshot', 'get').mockImplementation(() => snapshot)
})
afterEach(() => { session.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('playback recovery controls', () => {
  it.each(['stall', 'reconnect'] as const)('shows %s evidence and uses explicit immediate sync', kind => {
    snapshot.playbackRecovery = { kind, driftSeconds: kind === 'stall' ? 2 : null }
    const sync = vi.spyOn(session, 'syncNow').mockResolvedValue({} as AutoSyncRunResult)
    render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent(kind === 'stall'
      ? '画面刚卡顿，两路可能错开了约 2.0 秒' : '重新连接后，两路可能错开了')
    fireEvent.click(screen.getByRole('button', { name: '重新对齐' }))
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('does not render without a recovery prompt', () => {
    const view = render(<PlaybackRecoveryPrompt />)
    expect(view.container).toBeEmptyDOMElement()
  })

  it('waits for synchronization readiness before offering recovery', () => {
    snapshot.playbackRecovery = { kind: 'stall', driftSeconds: 2 }
    snapshot.autoSync.ready = false
    render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('button', { name: '重新对齐' })).toBeDisabled()
  })

  it('disables recovery while alignment is running', () => {
    snapshot.playbackRecovery = { kind: 'stall', driftSeconds: 2 }
    vi.spyOn(session.autoSync, 'isRunning', 'get').mockReturnValue(true)
    render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('button', { name: '重新对齐' })).toBeDisabled()
  })

  it.each([
    {
      reason: 'offset-out-of-range' as const,
      gapSeconds: 75,
      behindSeconds: 48,
      expectedText: '两路相差约 75 秒，直播进度落后约 48 秒，建议先同步时间再对齐',
    },
    {
      reason: 'buffer-limit' as const,
      gapSeconds: 45,
      behindSeconds: 32,
      expectedText: '缓冲不足且直播进度落后约 32 秒，建议先同步时间再对齐',
    },
    {
      reason: 'no-match' as const,
      gapSeconds: null,
      behindSeconds: 80,
      expectedText: '暂未找到共同画面，直播进度落后约 80 秒，建议先同步时间再对齐',
    },
  ])('renders align-live-lag prompt for $reason and triggers syncLiveAndAlign / dismiss', ({ reason, gapSeconds, behindSeconds, expectedText }) => {
    snapshot.playbackRecovery = { kind: 'align-live-lag', reason, gapSeconds, behindSeconds }
    const retry = vi.spyOn(session, 'syncLiveAndAlign').mockResolvedValue({} as AutoSyncRunResult)
    const dismiss = vi.spyOn(session, 'dismissPlaybackRecovery')
    render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent(expectedText)
    fireEvent.click(screen.getByRole('button', { name: '同步时间并重新对齐' }))
    expect(retry).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '暂不处理' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it('disables align-live-lag recovery when not ready or while live syncing for align', () => {
    snapshot.playbackRecovery = { kind: 'align-live-lag', reason: 'buffer-limit', gapSeconds: 30, behindSeconds: 20 }
    snapshot.liveSyncingForAlign = true
    const { rerender } = render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('button', { name: '同步时间并重新对齐' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '暂不处理' })).toBeDisabled()

    snapshot = { ...snapshot, liveSyncingForAlign: false, autoSync: { ...snapshot.autoSync, ready: false } }
    rerender(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('button', { name: '同步时间并重新对齐' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '暂不处理' })).toBeEnabled()
  })

  it('prevents startAutoAlign shortcut from launching a competing run while liveSyncingForAlign is active', () => {
    snapshot.liveSyncingForAlign = true
    const sync = vi.spyOn(session, 'syncNow').mockResolvedValue({} as AutoSyncRunResult)
    startAutoAlign(session)
    expect(sync).not.toHaveBeenCalled()
  })

  it('shows accurate caught-up retry copy for each post-sync failure reason when behindSeconds === 0', () => {
    snapshot.playbackRecovery = { kind: 'align-live-lag', reason: 'no-match', gapSeconds: null, behindSeconds: 0 }
    const retry = vi.spyOn(session, 'syncLiveAndAlign').mockResolvedValue({} as AutoSyncRunResult)
    const { rerender } = render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('已同步到最新直播进度，但画面暂未匹配成功，请稍后重新对齐')
    fireEvent.click(screen.getByRole('button', { name: '重新对齐' }))
    expect(retry).toHaveBeenCalledTimes(1)

    snapshot = { ...snapshot, playbackRecovery: { kind: 'align-live-lag', reason: 'buffer-limit', gapSeconds: 45, behindSeconds: 0 } }
    rerender(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('已同步到最新直播进度，但本地缓冲仍不足以完成对齐，请稍后重新对齐')

    snapshot = { ...snapshot, playbackRecovery: { kind: 'align-live-lag', reason: 'align-failed', gapSeconds: null, behindSeconds: 0 } }
    rerender(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('已同步到最新直播进度，但本次自动对齐未完成，请稍后重新对齐')
  })

  it('shows live-lag copy and sync-live-and-align secondary action on reconnect/stall prompts when behindSeconds >= 1.5', () => {
    const syncNow = vi.spyOn(session, 'syncNow').mockResolvedValue({} as AutoSyncRunResult)
    const syncLive = vi.spyOn(session, 'syncLiveAndAlign').mockResolvedValue({} as AutoSyncRunResult)

    snapshot = { ...snapshot, playbackRecovery: { kind: 'reconnect', driftSeconds: null, behindSeconds: 8.2 } }
    const { rerender } = render(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('重新连接后直播进度落后约 8 秒，两路可能错开了')
    fireEvent.click(screen.getByRole('button', { name: '重新对齐' }))
    expect(syncNow).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '同步时间并重新对齐' }))
    expect(syncLive).toHaveBeenCalledTimes(1)

    snapshot = { ...snapshot, playbackRecovery: { kind: 'stall', driftSeconds: 4.5, behindSeconds: 6.4 } }
    rerender(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('画面刚卡顿，直播进度落后约 6 秒，两路可能错开了约 4.5 秒')
    expect(screen.getByRole('button', { name: '同步时间并重新对齐' })).toBeEnabled()

    // Below 1.5 s threshold keeps single-button copy without live-lag noise.
    snapshot = { ...snapshot, playbackRecovery: { kind: 'reconnect', driftSeconds: null, behindSeconds: 1.0 } }
    rerender(<PlaybackRecoveryPrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('重新连接后，两路可能错开了')
    expect(screen.queryByRole('button', { name: '同步时间并重新对齐' })).toBeNull()
  })
})
