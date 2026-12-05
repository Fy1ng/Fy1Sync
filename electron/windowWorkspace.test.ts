import { describe, expect, it, vi } from 'vitest'
import type { FeatureEvent } from './featureContracts'
import { createEmptyWorkspaceSlots, readWorkspacePlayerAction, readWorkspacePlayerReport, type WorkspacePlayerCommand } from './workspaceContracts'
import { createWorkspaceHandlers, stopPlayerConnections, WindowWorkspace, type ManagedWindowPort } from './windowWorkspace'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function mockWindow(id: number, options: { load?: () => Promise<void> } = {}) {
  let destroyed = false
  let minimized = false
  let focused = false
  let visible = false
  const closedListeners = new Set<() => void>()
  const focusListeners = new Set<() => void>()
  const navListeners = new Set<() => void>()

  const port: ManagedWindowPort = {
    id,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isFocused: () => focused,
    isVisible: () => visible,
    restore: vi.fn(() => { minimized = false }),
    show: vi.fn(() => { visible = true }),
    focus: vi.fn(() => {
      focused = true
      for (const listener of focusListeners) listener()
    }),
    close: vi.fn(() => {
      if (destroyed) return
      destroyed = true
      visible = false
      focused = false
      for (const listener of [...closedListeners]) listener()
    }),
    load: vi.fn(options.load ?? (async () => {})),
    onClosed: listener => {
      closedListeners.add(listener)
      return () => closedListeners.delete(listener)
    },
    onFocus: listener => {
      focusListeners.add(listener)
      return () => focusListeners.delete(listener)
    },
    onNavigated: listener => {
      navListeners.add(listener)
      return () => navListeners.delete(listener)
    },
  }

  return {
    port,
    setMinimized: (value: boolean) => { minimized = value },
    setFocused: (value: boolean) => {
      focused = value
      if (value) for (const listener of focusListeners) listener()
    },
    triggerNavigation: () => { for (const listener of navListeners) listener() },
  }
}

function createFixture(options: {
  mode?: 'split' | 'single'
  present?: boolean
  cleanup?: () => Promise<void>
} = {}) {
  let nextId = 1
  const starts: ReturnType<typeof mockWindow>[] = []
  const players: ReturnType<typeof mockWindow>[] = []
  const events: FeatureEvent[] = []
  const cleanupPlayback = vi.fn(options.cleanup ?? (async () => {}))
  const onAllPrimaryClosed = vi.fn()
  const workspace = new WindowWorkspace({
    mode: options.mode ?? 'split',
    present: options.present ?? true,
    createStartWindow: () => {
      const created = mockWindow(nextId++)
      starts.push(created)
      return created.port
    },
    createPlayerWindow: () => {
      const created = mockWindow(nextId++)
      players.push(created)
      return created.port
    },
    cleanupPlayback,
    publish: event => events.push(event),
    onAllPrimaryClosed,
  })
  return { workspace, starts, players, events, cleanupPlayback, onAllPrimaryClosed }
}

describe('WindowWorkspace dual-window lifecycle', () => {
  it('stops casting and disconnects peer sync when Player closes while Start Menu stays usable', async () => {
    const castingStopped = deferred()
    const backend = { stopCasting: vi.fn(() => castingStopped.promise) }
    const peerSync = { disconnect: vi.fn(() => ({ disconnected: true })) }
    const f = createFixture({ cleanup: () => stopPlayerConnections(backend, peerSync) })
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()
    f.players[0]!.port.close()

    await Promise.resolve()
    expect(backend.stopCasting).toHaveBeenCalledOnce()
    expect(peerSync.disconnect).toHaveBeenCalledOnce()
    await f.workspace.openStartMenu()
    expect(f.starts).toHaveLength(1)
    expect(f.workspace.activePrimaryWindow()).toBe(f.starts[0]!.port)
    expect(f.onAllPrimaryClosed).not.toHaveBeenCalled()

    castingStopped.resolve()
    await f.workspace.openPlayerWindow()
    expect(f.players).toHaveLength(2)
    expect(f.workspace.snapshot()).toMatchObject({ startOpen: true, playerOpen: true })
  })

  it('boots into Start Menu only in split mode and into Player only in single mode', async () => {
    const split = createFixture({ mode: 'split' })
    await split.workspace.openInitial()
    expect(split.starts).toHaveLength(1)
    expect(split.players).toHaveLength(0)
    expect(split.workspace.snapshot()).toMatchObject({
      mode: 'split',
      startOpen: true,
      playerOpen: false,
      playerPresented: false,
    })

    const single = createFixture({ mode: 'single' })
    await single.workspace.openInitial()
    expect(single.starts).toHaveLength(0)
    expect(single.players).toHaveLength(1)
    expect(single.workspace.snapshot()).toMatchObject({
      mode: 'single',
      startOpen: false,
      playerOpen: true,
      playerPresented: true,
    })
  })

  it('queues commands while player boots, delivers atomically on ready, and wakes Start Menu without quitting on player close', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    const start = f.starts[0]!

    // Dispatching a stream creates a hidden player window until the stream attaches.
    const pending = f.workspace.dispatchPlayerAction({
      kind: 'load-input',
      role: 'official',
      input: 'https://www.douyu.com/6979222',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(f.players).toHaveLength(1)
    const player = f.players[0]!
    // Initial loadURL fires did-start-navigation before reportPlayerReady; queued startup commands must survive it.
    player.triggerNavigation()
    expect(player.port.show).not.toHaveBeenCalled()
    expect(f.workspace.snapshot()).toMatchObject({ playerOpen: true, playerPresented: false })

    // Player mounts and drains queued commands; repeated reportPlayerReady before completion (React StrictMode) still sees pending commands.
    const queued = f.workspace.reportPlayerReady()
    expect(queued).toHaveLength(1)
    expect(queued[0]!.action).toEqual({
      kind: 'load-input',
      role: 'official',
      input: 'https://www.douyu.com/6979222',
    })
    expect(f.workspace.reportPlayerReady()).toEqual(queued)

    // Stream attaches -> player window becomes visible and focused.
    f.workspace.presentPlayerWindow()
    expect(player.port.show).toHaveBeenCalledTimes(1)
    expect(player.port.focus).toHaveBeenCalledTimes(1)
    expect(f.workspace.snapshot().playerPresented).toBe(true)

    const slots = createEmptyWorkspaceSlots()
    slots.official = {
      ...slots.official,
      status: 'ready',
      firstFrame: true,
      descriptor: { kind: 'hls', url: 'app://app/buffer/official/index.m3u8', input: 'https://www.douyu.com/6979222', label: '斗鱼 6979222', loop: false, viaProxy: false, platform: 'douyu' },
    }
    f.workspace.reportPlayerWorkspace({ restoring: false, restoreProblem: null, slots })
    expect(f.workspace.completePlayerCommand(queued[0]!.id, true)).toBe(true)
    expect(f.workspace.reportPlayerReady()).toEqual([])
    await expect(pending).resolves.toEqual({ ok: true })
    expect(f.workspace.snapshot().slots.official.status).toBe('ready')

    // Minimize Start Menu, then close Player Window -> stops playback, resets slots, restores Start Menu, does NOT quit.
    start.setMinimized(true)
    start.setFocused(false)
    vi.mocked(start.port.show).mockClear()
    vi.mocked(start.port.focus).mockClear()

    player.port.close()
    expect(f.cleanupPlayback).toHaveBeenCalledTimes(1)
    expect(f.onAllPrimaryClosed).not.toHaveBeenCalled()
    expect(start.port.restore).toHaveBeenCalledTimes(1)
    expect(start.port.show).toHaveBeenCalledTimes(1)
    expect(start.port.focus).toHaveBeenCalledTimes(1)
    expect(f.workspace.snapshot()).toMatchObject({
      startOpen: true,
      playerOpen: false,
      playerPresented: false,
    })
    expect(f.workspace.snapshot().slots.official.status).toBe('empty')

    // Closing Start Menu now leaves zero primary windows -> exits cleanly.
    start.port.close()
    expect(f.onAllPrimaryClosed).toHaveBeenCalledTimes(1)
  })

  it('waits for previous playback cleanup before creating a reopened player window', async () => {
    const cleanupGate = deferred()
    let calls = 0
    const f = createFixture({
      cleanup: async () => {
        calls++
        if (calls === 1) await cleanupGate.promise
      },
    })
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()
    f.players[0]!.port.close()

    const reopening = f.workspace.openPlayerWindow()
    await Promise.resolve()
    expect(f.players).toHaveLength(1)

    cleanupGate.resolve()
    await reopening
    expect(f.players).toHaveLength(2)
    expect(f.workspace.snapshot().playerPresented).toBe(true)
  })

  it('closes an unpresented background player when Start Menu closes so no invisible ghost remains', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    const action = f.workspace.dispatchPlayerAction({ kind: 'load-input', role: 'official', input: 'https://live.bilibili.com/1' })
    await Promise.resolve()
    await Promise.resolve()
    expect(f.players).toHaveLength(1)
    expect(f.workspace.snapshot().playerPresented).toBe(false)

    f.starts[0]!.port.close()
    await expect(action).resolves.toEqual({ ok: false, cancelled: true })
    expect(f.players[0]!.port.close).toHaveBeenCalledTimes(1)
    expect(f.cleanupPlayback).toHaveBeenCalledTimes(1)
    expect(f.onAllPrimaryClosed).toHaveBeenCalledTimes(1)
  })

  it('keeps an already-presented player alive if Start Menu closes, allows reopening Start Menu, and exits once all windows close', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()

    // User closes Start Menu while watching -> player continues undisturbed.
    f.starts[0]!.port.close()
    expect(f.players[0]!.port.close).not.toHaveBeenCalled()
    expect(f.onAllPrimaryClosed).not.toHaveBeenCalled()
    expect(f.workspace.snapshot()).toMatchObject({ startOpen: false, playerOpen: true, playerPresented: true })

    // User reopens Start Menu from player topbar, then closes Start Menu again, then closes Player -> exits.
    await f.workspace.openStartMenu()
    expect(f.starts).toHaveLength(2)
    f.starts[1]!.port.close()
    expect(f.onAllPrimaryClosed).not.toHaveBeenCalled()

    f.players[0]!.port.close()
    expect(f.cleanupPlayback).toHaveBeenCalledTimes(1)
    expect(f.onAllPrimaryClosed).toHaveBeenCalledTimes(1)
  })

  it('does not steal focus from Start Menu when loading a second stream into an already-visible player', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()
    const start = f.starts[0]!
    const player = f.players[0]!
    start.setFocused(true)
    player.setFocused(false)
    vi.mocked(player.port.focus).mockClear()

    f.workspace.presentPlayerWindow()
    expect(player.port.focus).not.toHaveBeenCalled()

    // Explicit openPlayerWindow always brings Player to front.
    await f.workspace.openPlayerWindow()
    expect(player.port.focus).toHaveBeenCalledTimes(1)
  })

  it('cancels pending commands on player navigation and suppresses Start Menu wake-up during quit', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()
    f.workspace.reportPlayerReady()

    const pending = f.workspace.dispatchPlayerAction({ kind: 'restore-previous' })
    const pushed = f.events.filter(e => e.topic === 'workspace-command').map(e => e.data as WorkspacePlayerCommand)
    expect(pushed).toHaveLength(1)

    f.players[0]!.triggerNavigation()
    await expect(pending).resolves.toEqual({ ok: false, cancelled: true })

    // During quit, closing player must not wake Start Menu.
    vi.mocked(f.starts[0]!.port.show).mockClear()
    vi.mocked(f.starts[0]!.port.focus).mockClear()
    f.workspace.beginQuit()
    f.players[0]!.port.close()
    expect(f.starts[0]!.port.show).not.toHaveBeenCalled()
    expect(f.starts[0]!.port.focus).not.toHaveBeenCalled()
  })

  it('enforces sender roles and strict argument validation in workspace feature handlers', async () => {
    const f = createFixture()
    await f.workspace.openInitial()
    await f.workspace.openPlayerWindow()
    const startId = f.starts[0]!.port.id
    const playerId = f.players[0]!.port.id
    const pipId = 999
    const handlers = createWorkspaceHandlers(f.workspace)

    // PiP / unknown sender is denied on every method.
    expect(() => handlers.getWorkspaceState!(undefined, { senderId: pipId })).toThrow(/forbidden|无权/)
    expect(() => handlers.openStartMenu!(undefined, { senderId: pipId })).toThrow()
    expect(() => handlers.dispatchPlayerAction!({ kind: 'open-player' }, { senderId: pipId })).toThrow()

    // Start Menu cannot forge player-only reports or readiness calls.
    expect(() => handlers.reportPlayerReady!(undefined, { senderId: startId })).toThrow()
    expect(() => handlers.presentPlayerWindow!(undefined, { senderId: startId })).toThrow()
    expect(() => handlers.completePlayerCommand!({ id: 'abc', ok: true }, { senderId: startId })).toThrow()
    expect(() => handlers.reportPlayerWorkspace!({ restoring: false, restoreProblem: null, slots: createEmptyWorkspaceSlots() }, { senderId: startId })).toThrow()

    // Player cannot dispatch load-input through Start Menu's channel, and bad shapes are rejected.
    expect(() => handlers.dispatchPlayerAction!({ kind: 'load-input', role: 'official', input: 'https://douyu.com/1' }, { senderId: playerId })).toThrow()
    expect(() => handlers.dispatchPlayerAction!({ kind: 'load-input', role: 'evil', input: 'x' } as never, { senderId: startId })).toThrow()
    expect(() => handlers.dispatchPlayerAction!({ kind: 'load-input', role: 'official', input: 'x', extra: 1 } as never, { senderId: startId })).toThrow()
    expect(() => handlers.completePlayerCommand!({ id: 'bad id!', ok: true }, { senderId: playerId })).toThrow()
    expect(() => handlers.presentPlayerWindow!({ focus: 'yes' } as never, { senderId: playerId })).toThrow()

    // Authorized calls succeed.
    expect(handlers.getWorkspaceState!(undefined, { senderId: startId })).toMatchObject({ mode: 'split', startOpen: true, playerOpen: true })
    expect(handlers.reportPlayerReady!(undefined, { senderId: playerId })).toEqual([])
  })

  it('expires commands when player never becomes ready, rejects stale-generation completions, and destroys failed player loads', async () => {
    vi.useFakeTimers()
    try {
      const loadGate = deferred()
      let nextId = 1
      const starts: ReturnType<typeof mockWindow>[] = []
      const players: ReturnType<typeof mockWindow>[] = []
      const cleanupPlayback = vi.fn(async () => {})
      const onAllPrimaryClosed = vi.fn()
      const workspace = new WindowWorkspace({
        mode: 'split',
        present: true,
        readyTimeoutMs: 500,
        commandTimeoutMs: 1_000,
        createStartWindow: () => {
          const created = mockWindow(nextId++)
          starts.push(created)
          return created.port
        },
        createPlayerWindow: () => {
          const created = mockWindow(nextId++, players.length === 1 ? { load: async () => { await loadGate.promise; throw new Error('load-failed') } } : {})
          players.push(created)
          return created.port
        },
        cleanupPlayback,
        publish: () => {},
        onAllPrimaryClosed,
      })

      await workspace.openInitial()
      const timedOut = workspace.dispatchPlayerAction({ kind: 'load-input', role: 'official', input: 'https://live.bilibili.com/1' })
      await vi.advanceTimersByTimeAsync(500)
      await expect(timedOut).resolves.toEqual({ ok: false, cancelled: true })

      // Stale generation completion is rejected after resetPlayerPlayback.
      workspace.reportPlayerReady()
      const hung = workspace.dispatchPlayerAction({ kind: 'restore-previous' })
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(hung).resolves.toEqual({ ok: false, cancelled: true })

      const inflight = workspace.dispatchPlayerAction({ kind: 'restore-previous' })
      const queued = workspace.reportPlayerReady()
      expect(queued).toHaveLength(1)
      await workspace.resetPlayerPlayback()
      await expect(inflight).resolves.toEqual({ ok: false, cancelled: true })
      expect(workspace.completePlayerCommand(queued[0]!.id, true)).toBe(false)
      expect(cleanupPlayback).toHaveBeenCalledTimes(1)

      // Close first player, then open a second player whose load() fails while Start Menu closes mid-load.
      players[0]!.port.close()
      const opening = workspace.openPlayerWindow()
      for (let i = 0; i < 6 && players.length < 2; i++) await Promise.resolve()
      expect(players).toHaveLength(2)
      // Not presented yet until load succeeds, so closing Start Menu mid-load destroys the unpresented player.
      expect(workspace.snapshot().playerPresented).toBe(false)
      starts[0]!.port.close()
      expect(players[1]!.port.isDestroyed()).toBe(true)
      loadGate.resolve()
      await expect(opening).rejects.toThrow('load-failed')
      expect(onAllPrimaryClosed).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('destroys a failed secondary player window when load fails with Start Menu still open', async () => {
    let nextId = 1
    const starts: ReturnType<typeof mockWindow>[] = []
    const players: ReturnType<typeof mockWindow>[] = []
    const onAllPrimaryClosed = vi.fn()
    const workspace = new WindowWorkspace({
      mode: 'split',
      present: true,
      createStartWindow: () => {
        const created = mockWindow(nextId++)
        starts.push(created)
        return created.port
      },
      createPlayerWindow: () => {
        const created = mockWindow(nextId++, { load: async () => { throw new Error('broken-player-load') } })
        players.push(created)
        return created.port
      },
      cleanupPlayback: async () => {},
      publish: () => {},
      onAllPrimaryClosed,
    })

    await workspace.openInitial()
    const state = await workspace.openPlayerWindow()
    expect(players).toHaveLength(1)
    expect(players[0]!.port.isDestroyed()).toBe(true)
    expect(state).toMatchObject({ startOpen: true, playerOpen: false, playerPresented: false })
    expect(onAllPrimaryClosed).not.toHaveBeenCalled()
  })

  it('cancels queued load-input during playerCleanup without spawning a new player window', async () => {
    const cleanupGate = deferred()
    let nextId = 1
    const starts: ReturnType<typeof mockWindow>[] = []
    const players: ReturnType<typeof mockWindow>[] = []
    const workspace = new WindowWorkspace({
      mode: 'split',
      present: true,
      createStartWindow: () => {
        const created = mockWindow(nextId++)
        starts.push(created)
        return created.port
      },
      createPlayerWindow: () => {
        const created = mockWindow(nextId++)
        players.push(created)
        return created.port
      },
      cleanupPlayback: async () => { await cleanupGate.promise },
      publish: () => {},
      onAllPrimaryClosed: () => {},
    })

    await workspace.openInitial()
    await workspace.openPlayerWindow()
    expect(players).toHaveLength(1)

    // Close the first player so playerCleanup stays pending while Start Menu dispatches a load.
    players[0]!.port.close()
    const queuedLoad = workspace.dispatchPlayerAction({ kind: 'load-input', role: 'official', input: 'https://live.bilibili.com/1' })
    const cancelled = await workspace.dispatchPlayerAction({ kind: 'cancel-load', role: 'official' })
    expect(cancelled).toEqual({ ok: true })
    await expect(queuedLoad).resolves.toEqual({ ok: false, cancelled: true })

    // Releasing playerCleanup must NOT spawn a second player window since no pending command remains.
    cleanupGate.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(players).toHaveLength(1)
    expect(workspace.snapshot()).toMatchObject({ playerOpen: false, playerPresented: false })

    // Cancelling when no player is open and nothing is queued is a clean no-op without spawning a window.
    await expect(workspace.dispatchPlayerAction({ kind: 'cancel-load', role: 'official' })).resolves.toEqual({ ok: false })
    expect(players).toHaveLength(1)

    // Regression: a new load arriving on the microtask right as cleanup finishes after an emptied queue
    // must NOT inherit the old null playerOpening promise and get falsely cancelled.
    const cleanupGate2 = deferred()
    let nextId2 = 10
    const players2: ReturnType<typeof mockWindow>[] = []
    const ws2 = new WindowWorkspace({
      mode: 'split',
      present: true,
      createStartWindow: () => mockWindow(nextId2++).port,
      createPlayerWindow: () => {
        const created = mockWindow(nextId2++)
        players2.push(created)
        return created.port
      },
      cleanupPlayback: async () => { await cleanupGate2.promise },
      publish: () => {},
      onAllPrimaryClosed: () => {},
    })
    await ws2.openInitial()
    await ws2.openPlayerWindow()
    players2[0]!.port.close()
    const first = ws2.dispatchPlayerAction({ kind: 'load-input', role: 'official', input: 'https://live.bilibili.com/1' })
    await ws2.dispatchPlayerAction({ kind: 'cancel-load', role: 'official' })
    await expect(first).resolves.toEqual({ ok: false, cancelled: true })
    cleanupGate2.resolve()
    // Dispatch immediately on the same tick / microtask boundary as cleanup completion.
    const second = ws2.dispatchPlayerAction({ kind: 'load-input', role: 'official', input: 'https://live.bilibili.com/2' })
    await vi.waitFor(() => expect(players2).toHaveLength(2))
    const queued = ws2.reportPlayerReady()
    expect(queued).toHaveLength(1)
    ws2.completePlayerCommand(queued[0]!.id, true)
    await expect(second).resolves.toEqual({ ok: true })
  })

  it('rejects RTMP control chars and explicit headers in workspace actions and redacts RTMP descriptors in workspace reports', () => {
    expect(readWorkspacePlayerAction({
      kind: 'load-input',
      role: 'official',
      input: 'rtmps://edge.example.com/live/SECRET_KEY',
      direct: { label: 'RTMP 主舞台' },
    })).toEqual({
      kind: 'load-input',
      role: 'official',
      input: 'rtmps://edge.example.com/live/SECRET_KEY',
      direct: { label: 'RTMP 主舞台' },
    })
    expect(readWorkspacePlayerAction({
      kind: 'load-input',
      role: 'official',
      input: 'rtmp://edge.example.com/live/key\n',
    })).toBeNull()
    expect(readWorkspacePlayerAction({
      kind: 'load-input',
      role: 'official',
      input: 'rtmp://edge.example.com/live/key',
      direct: { headers: {} },
    })).toBeNull()
    expect(readWorkspacePlayerAction({
      kind: 'load-input',
      role: 'official',
      input: 'rtmp://edge.example.com/live/key',
      direct: { headers: { Referer: 'https://example.com/' } },
    })).toBeNull()

    const slots = createEmptyWorkspaceSlots()
    slots.official = {
      ...slots.official,
      status: 'ready',
      firstFrame: true,
      descriptor: {
        kind: 'hls',
        url: 'rtmps://alice:pass@edge.example.com:8443/live/SECRET_URL_KEY',
        input: 'rtmp://bob:pw@edge.example.com:80/live/SECRET_INPUT_KEY?token=1',
        label: 'RTMP 主舞台',
        loop: false,
        viaProxy: false,
        platform: 'direct',
      },
    }
    const report = readWorkspacePlayerReport({ restoring: false, restoreProblem: null, slots })
    expect(report?.slots.official.descriptor).toMatchObject({
      url: 'rtmps://edge.example.com:8443/',
      input: 'rtmp://edge.example.com:80/',
    })
    expect(JSON.stringify(report)).not.toMatch(/SECRET_URL_KEY|SECRET_INPUT_KEY|alice|bob|token=1/)
  })
})
