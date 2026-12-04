import { randomUUID } from 'node:crypto'
import { FeatureApiError, type FeatureHandlers } from '../server/featureApi'
import type { FeatureCallContext, FeatureEvent } from './featureContracts'
import {
  createEmptyWorkspaceSlots,
  readCompletePlayerCommand,
  readPresentPlayerOptions,
  readWorkspacePlayerAction,
  readWorkspacePlayerReport,
  type WindowMode,
  type WorkspaceActionResult,
  type WorkspacePlayerAction,
  type WorkspacePlayerCommand,
  type WorkspacePlayerReport,
  type WorkspaceSnapshot,
} from './workspaceContracts'

export interface ManagedWindowPort {
  readonly id: number
  isDestroyed(): boolean
  isMinimized(): boolean
  isFocused(): boolean
  isVisible(): boolean
  restore(): void
  show(): void
  focus(): void
  close(): void
  load(): Promise<void>
  onClosed(listener: () => void): () => void
  onFocus?(listener: () => void): () => void
  onNavigated?(listener: () => void): () => void
}

export interface WindowWorkspaceOptions {
  mode: WindowMode
  present?: boolean
  readyTimeoutMs?: number
  commandTimeoutMs?: number
  createStartWindow: () => ManagedWindowPort
  createPlayerWindow: () => ManagedWindowPort
  cleanupPlayback: () => Promise<void>
  publish: (event: FeatureEvent) => void
  onAllPrimaryClosed: () => void
}

export async function stopPlayerConnections(
  backend: { stopCasting(): Promise<void> } | undefined,
  peerSync: { disconnect(): unknown },
): Promise<void> {
  await Promise.allSettled([
    Promise.resolve().then(() => backend?.stopCasting()),
    Promise.resolve().then(() => peerSync.disconnect()),
  ])
}

interface PendingCommand {
  command: WorkspacePlayerCommand
  generation: number | null
  timer: ReturnType<typeof setTimeout> | null
  resolve: (result: WorkspaceActionResult) => void
}

const MAX_PENDING_COMMANDS = 32
const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Coordinates the decoupled Start Menu and Player windows without leaking streams or ghost shells. */
export class WindowWorkspace {
  private startWindow: ManagedWindowPort | null = null
  private playerWindow: ManagedWindowPort | null = null
  private detachStart: Array<() => void> = []
  private detachPlayer: Array<() => void> = []
  private startOpening: Promise<ManagedWindowPort | null> | null = null
  private playerOpening: { promise: Promise<ManagedWindowPort | null>; skippedEmpty: boolean } | null = null
  private playerCleanup: Promise<void> | null = null
  private playerReady = false
  private playerPresented = false
  private playerPendingPresent = false
  private playerGeneration = 0
  private lastFocused: 'start' | 'player' = 'start'
  private restoring = false
  private restoreProblem: string | null = null
  private slots = createEmptyWorkspaceSlots()
  private readonly pending = new Map<string, PendingCommand>()
  private quitting = false
  private disposed = false
  private allClosedReported = false

  constructor(private readonly options: WindowWorkspaceOptions) {
    if (options.mode === 'single') this.lastFocused = 'player'
  }

  get mode(): WindowMode {
    return this.options.mode
  }

  startWindowId(): number | null {
    return this.live(this.startWindow) ? this.startWindow.id : null
  }

  playerWindowId(): number | null {
    return this.live(this.playerWindow) ? this.playerWindow.id : null
  }

  isPrimarySender(senderId: number | undefined): boolean {
    if (senderId === undefined) return false
    return senderId === this.startWindowId() || senderId === this.playerWindowId()
  }

  isStartSender(senderId: number | undefined): boolean {
    return senderId !== undefined && senderId === this.startWindowId()
  }

  isPlayerSender(senderId: number | undefined): boolean {
    return senderId !== undefined && senderId === this.playerWindowId()
  }

  isPlayerPresented(): boolean {
    return this.live(this.playerWindow) && this.playerPresented
  }

  /** Returns the primary window that should respond to activate/second-instance, or null if none is alive. */
  activePrimaryWindow(): ManagedWindowPort | null {
    const start = this.live(this.startWindow) ? this.startWindow : null
    const player = this.live(this.playerWindow) && (this.options.mode === 'single' || this.playerPresented)
      ? this.playerWindow : null
    if (this.lastFocused === 'player' && player) return player
    if (this.lastFocused === 'start' && start) return start
    return player ?? start ?? (this.live(this.playerWindow) ? this.playerWindow : null)
  }

  snapshot(): WorkspaceSnapshot {
    return structuredClone({
      mode: this.options.mode,
      startOpen: this.live(this.startWindow),
      playerOpen: this.live(this.playerWindow),
      playerPresented: this.live(this.playerWindow) && this.playerPresented,
      restoring: this.restoring,
      restoreProblem: this.restoreProblem,
      slots: this.slots,
    })
  }

  async openInitial(): Promise<void> {
    if (this.disposed || this.quitting) return
    if (this.options.mode === 'single') {
      await this.ensurePlayerWindow(true)
      return
    }
    await this.openStartMenu()
  }

  async openStartMenu(): Promise<WorkspaceSnapshot> {
    if (this.disposed || this.quitting) return this.snapshot()
    if (this.options.mode === 'single') {
      await this.ensurePlayerWindow(true)
      return this.snapshot()
    }
    const existing = this.live(this.startWindow) ? this.startWindow : null
    if (existing) {
      this.reveal(existing, true)
      this.lastFocused = 'start'
      this.publishState()
      return this.snapshot()
    }
    await this.ensureStartWindow()
    return this.snapshot()
  }

  async openPlayerWindow(): Promise<WorkspaceSnapshot> {
    if (this.disposed || this.quitting) return this.snapshot()
    const win = await this.ensurePlayerWindow(true)
    if (win) {
      this.playerPresented = true
      this.reveal(win, true)
      this.lastFocused = 'player'
      this.publishState()
    }
    return this.snapshot()
  }

  presentPlayerWindow(options: { focus?: boolean } = {}): WorkspaceSnapshot {
    const win = this.live(this.playerWindow) ? this.playerWindow : null
    if (!win || this.disposed || this.quitting) return this.snapshot()
    const firstReveal = !this.playerPresented
    const minimized = win.isMinimized()
    const startFocused = this.live(this.startWindow) && this.startWindow.isFocused()
    this.playerPresented = true
    const shouldFocus = options.focus ?? (firstReveal || minimized || !startFocused)
    if (this.options.present !== false) {
      if (minimized) win.restore()
      if (shouldFocus) {
        win.show()
        win.focus()
        this.lastFocused = 'player'
      } else if (!win.isVisible()) {
        win.show()
      }
    }
    this.publishState()
    return this.snapshot()
  }

  reportPlayerReady(): WorkspacePlayerCommand[] {
    if (this.disposed || !this.live(this.playerWindow)) return []
    this.playerReady = true
    const queued: WorkspacePlayerCommand[] = []
    for (const entry of this.pending.values()) {
      const firstDelivery = entry.generation !== this.playerGeneration
      entry.generation = this.playerGeneration
      if (firstDelivery) this.armCommandTimeout(entry, this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS)
      queued.push(structuredClone(entry.command))
    }
    return queued
  }

  completePlayerCommand(id: string, ok: boolean): boolean {
    const entry = this.pending.get(id)
    if (!entry || !this.playerReady || entry.generation !== this.playerGeneration) return false
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(id)
    entry.resolve({ ok })
    return true
  }

  reportPlayerWorkspace(report: WorkspacePlayerReport): WorkspaceSnapshot {
    if (this.disposed || !this.live(this.playerWindow)) return this.snapshot()
    this.restoring = report.restoring
    this.restoreProblem = report.restoreProblem
    this.slots = structuredClone(report.slots)
    this.publishState()
    return this.snapshot()
  }

  /** Resets player readiness and slots, cancels pending commands, and runs playback cleanup. */
  resetPlayerPlayback(): Promise<void> {
    this.playerReady = false
    this.playerGeneration++
    this.restoring = false
    this.restoreProblem = null
    this.slots = createEmptyWorkspaceSlots()
    this.cancelPendingCommands()
    const cleanup = this.runPlaybackCleanup()
    this.publishState()
    return cleanup
  }

  async dispatchPlayerAction(action: WorkspacePlayerAction): Promise<WorkspaceActionResult> {
    if (this.disposed || this.quitting) return { ok: false, cancelled: true }
    if (action.kind === 'open-player') {
      await this.openPlayerWindow()
      return { ok: this.live(this.playerWindow) }
    }
    if (action.kind === 'clear-problem' && !this.live(this.playerWindow)) {
      this.slots[action.role].problem = null
      this.publishState()
      return { ok: true }
    }
    if (action.kind === 'fill-chat' && (!this.live(this.playerWindow) || !this.playerPresented)) {
      return { ok: false }
    }
    if (action.kind === 'cancel-load') {
      let cancelledQueued = false
      for (const [id, entry] of this.pending) {
        const pendingAction = entry.command.action
        if (
          entry.generation === null
          && 'role' in pendingAction
          && pendingAction.role === action.role
          && (pendingAction.kind === 'load-input' || pendingAction.kind === 'retry' || pendingAction.kind === 'update-tool-and-retry')
        ) {
          if (entry.timer) clearTimeout(entry.timer)
          this.pending.delete(id)
          entry.resolve({ ok: false, cancelled: true })
          cancelledQueued = true
        }
      }
      if (!this.live(this.playerWindow)) {
        return { ok: cancelledQueued }
      }
    }
    if ((action.kind === 'retry' || action.kind === 'update-tool-and-retry') && !this.live(this.playerWindow)) {
      return { ok: false }
    }
    if (this.pending.size >= MAX_PENDING_COMMANDS) {
      throw new FeatureApiError('busy')
    }
    const command: WorkspacePlayerCommand = { id: randomUUID(), action: structuredClone(action) }
    return new Promise<WorkspaceActionResult>(resolve => {
      if (this.live(this.playerWindow) && this.playerReady) {
        const entry: PendingCommand = { command, generation: this.playerGeneration, timer: null, resolve }
        this.pending.set(command.id, entry)
        this.armCommandTimeout(entry, this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS)
        if (action.kind === 'fill-chat') this.presentPlayerWindow({ focus: true })
        this.options.publish({ topic: 'workspace-command', data: structuredClone(command) })
        return
      }
      const entry: PendingCommand = { command, generation: null, timer: null, resolve }
      this.pending.set(command.id, entry)
      this.armCommandTimeout(entry, this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
      void this.ensurePlayerWindow(false).then(win => {
        const current = this.pending.get(command.id)
        if (!current) return
        if (!win || this.disposed || this.quitting) {
          if (current.timer) clearTimeout(current.timer)
          this.pending.delete(command.id)
          resolve({ ok: false, cancelled: true })
          return
        }
        if (action.kind === 'fill-chat') this.presentPlayerWindow({ focus: true })
        if (this.playerReady && current.generation === null) {
          current.generation = this.playerGeneration
          this.armCommandTimeout(current, this.options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS)
          this.options.publish({ topic: 'workspace-command', data: structuredClone(command) })
        }
      }).catch(() => {
        const current = this.pending.get(command.id)
        if (!current) return
        if (current.timer) clearTimeout(current.timer)
        this.pending.delete(command.id)
        resolve({ ok: false, cancelled: true })
      })
    })
  }

  beginQuit(): void {
    this.quitting = true
    this.cancelPendingCommands()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.quitting = true
    this.cancelPendingCommands()
    const start = this.startWindow
    const player = this.playerWindow
    this.clearStartListeners()
    this.clearPlayerListeners()
    this.startWindow = null
    this.playerWindow = null
    this.playerGeneration++
    this.playerReady = false
    this.playerPresented = false
    this.playerPendingPresent = false
    try { if (player && !player.isDestroyed()) player.close() } catch { /* Already closed. */ }
    try { if (start && !start.isDestroyed()) start.close() } catch { /* Already closed. */ }
    await this.runPlaybackCleanup()
  }

  private async ensureStartWindow(): Promise<ManagedWindowPort | null> {
    if (this.disposed || this.quitting) return null
    if (this.live(this.startWindow)) return this.startWindow
    if (this.startOpening) return this.startOpening
    const opening = (async () => {
      const created = this.options.createStartWindow()
      this.allClosedReported = false
      this.startWindow = created
      this.clearStartListeners()
      this.detachStart.push(created.onClosed(() => {
        if (this.startWindow === created) this.handleStartClosed(created)
      }))
      if (created.onFocus) {
        this.detachStart.push(created.onFocus(() => {
          if (this.startWindow === created) this.lastFocused = 'start'
        }))
      }
      this.publishState()
      await created.load()
      if (this.disposed || this.quitting || this.startWindow !== created || created.isDestroyed()) return null
      this.reveal(created, true)
      this.lastFocused = 'start'
      this.publishState()
      return created
    })().finally(() => {
      if (this.startOpening === opening) this.startOpening = null
    })
    this.startOpening = opening
    return opening
  }

  private async ensurePlayerWindow(presentNow: boolean): Promise<ManagedWindowPort | null> {
    if (this.disposed || this.quitting) return null
    if (this.playerOpening) {
      if (presentNow) this.playerPendingPresent = true
      const existing = this.playerOpening
      const win = await existing.promise
      if (win) {
        if (presentNow && !this.disposed && !this.quitting && !win.isDestroyed()) {
          this.playerPresented = true
          this.reveal(win, true)
          this.lastFocused = 'player'
          this.publishState()
        }
        return win
      }
      if (!this.disposed && !this.quitting && existing.skippedEmpty && this.playerOpening !== existing
        && (presentNow || (this.live(this.startWindow) && this.pending.size > 0))) {
        return this.ensurePlayerWindow(presentNow)
      }
      return null
    }
    if (this.live(this.playerWindow)) return this.playerWindow
    this.playerPendingPresent = presentNow || this.options.mode === 'single'
    const state: { promise: Promise<ManagedWindowPort | null>; skippedEmpty: boolean } = {
      promise: Promise.resolve(null),
      skippedEmpty: false,
    }
    const opening = (async () => {
      await this.playerCleanup
      if (this.disposed || this.quitting) return null
      if (this.options.mode === 'split' && !this.playerPendingPresent && (!this.live(this.startWindow) || this.pending.size === 0)) {
        state.skippedEmpty = true
        if (this.playerOpening === state) {
          this.playerOpening = null
          this.playerPendingPresent = false
        }
        return null
      }
      const created = this.options.createPlayerWindow()
      this.allClosedReported = false
      this.playerWindow = created
      this.playerGeneration++
      this.playerReady = false
      this.playerPresented = this.options.mode === 'single'
      this.clearPlayerListeners()
      this.detachPlayer.push(created.onClosed(() => {
        if (this.playerWindow === created) this.handlePlayerClosed(created)
      }))
      if (created.onFocus) {
        this.detachPlayer.push(created.onFocus(() => {
          if (this.playerWindow === created) this.lastFocused = 'player'
        }))
      }
      if (created.onNavigated) {
        this.detachPlayer.push(created.onNavigated(() => {
          if (this.playerWindow !== created || !this.playerReady) return
          this.playerReady = false
          this.playerGeneration++
          this.cancelPendingCommands()
        }))
      }
      this.publishState()
      try {
        await created.load()
      } catch (error) {
        if (this.options.mode === 'split') {
          const hadStart = this.live(this.startWindow)
          try { if (!created.isDestroyed()) created.close() } catch { /* Already closed. */ }
          if (hadStart) return null
        }
        throw error
      }
      if (this.disposed || this.quitting || this.playerWindow !== created || created.isDestroyed()) return null
      if (this.options.mode === 'split' && !this.playerPresented && !this.playerPendingPresent && !this.live(this.startWindow)) {
        try { created.close() } catch { /* Already closed. */ }
        return null
      }
      if (this.playerPendingPresent || this.playerPresented) {
        this.playerPresented = true
        this.reveal(created, true)
        this.lastFocused = 'player'
      }
      this.publishState()
      return created
    })().finally(() => {
      if (this.playerOpening === state) {
        this.playerOpening = null
        this.playerPendingPresent = false
      }
    })
    state.promise = opening
    this.playerOpening = state
    return opening
  }

  private handleStartClosed(closed: ManagedWindowPort): void {
    this.clearStartListeners()
    if (this.startWindow === closed) this.startWindow = null
    // Never leave an unpresented background player keeping the process alive after Start Menu closes.
    if (this.live(this.playerWindow) && !this.playerPresented) {
      const hidden = this.playerWindow
      try { hidden.close() } catch { /* Already closed. */ }
    }
    this.publishState()
    this.notifyAllPrimaryClosed()
  }

  private handlePlayerClosed(closed: ManagedWindowPort): void {
    this.clearPlayerListeners()
    if (this.playerWindow === closed) this.playerWindow = null
    this.playerGeneration++
    this.playerReady = false
    this.playerPresented = false
    this.playerPendingPresent = false
    this.restoring = false
    this.restoreProblem = null
    this.slots = createEmptyWorkspaceSlots()
    this.cancelPendingCommands()
    void this.runPlaybackCleanup()
    this.publishState()

    if (this.disposed || this.quitting) {
      this.notifyAllPrimaryClosed()
      return
    }
    if (this.options.mode === 'split' && this.live(this.startWindow)) {
      this.reveal(this.startWindow, true)
      this.lastFocused = 'start'
      return
    }
    this.notifyAllPrimaryClosed()
  }

  private notifyAllPrimaryClosed(): void {
    if (this.disposed || this.allClosedReported || this.live(this.startWindow) || this.live(this.playerWindow)) return
    this.allClosedReported = true
    this.options.onAllPrimaryClosed()
  }

  private runPlaybackCleanup(): Promise<void> {
    const previous = this.playerCleanup
    const work = (async () => {
      if (previous) await previous.catch(() => {})
      try {
        await this.options.cleanupPlayback()
      } catch {
        /* Cleanup failures are logged by the host and must not lock future launches. */
      }
    })().finally(() => {
      if (this.playerCleanup === work) this.playerCleanup = null
    })
    this.playerCleanup = work
    return work
  }

  private armCommandTimeout(entry: PendingCommand, timeoutMs: number): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (timeoutMs <= 0) return
    const timer = setTimeout(() => {
      if (this.pending.get(entry.command.id) !== entry) return
      this.pending.delete(entry.command.id)
      entry.timer = null
      entry.resolve({ ok: false, cancelled: true })
    }, timeoutMs)
    timer.unref?.()
    entry.timer = timer
  }

  private cancelPendingCommands(): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.resolve({ ok: false, cancelled: true })
    }
  }

  private clearStartListeners(): void {
    for (const off of this.detachStart.splice(0)) {
      try { off() } catch { /* Ignore cleanup errors. */ }
    }
  }

  private clearPlayerListeners(): void {
    for (const off of this.detachPlayer.splice(0)) {
      try { off() } catch { /* Ignore cleanup errors. */ }
    }
  }

  private reveal(win: ManagedWindowPort, focus: boolean): void {
    if (this.options.present === false || this.disposed || this.quitting || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    if (focus) win.focus()
  }

  private live(win: ManagedWindowPort | null): win is ManagedWindowPort {
    return win !== null && !win.isDestroyed()
  }

  private publishState(): void {
    if (this.disposed) return
    try { this.options.publish({ topic: 'workspace', data: this.snapshot() }) } catch { /* Isolate observers. */ }
  }
}

function noArgs(args: unknown): void {
  if (args !== undefined) throw new FeatureApiError('invalid-arguments')
}

export function createWorkspaceHandlers(workspace: WindowWorkspace): FeatureHandlers {
  const requirePrimary = (context: FeatureCallContext) => {
    if (!workspace.isPrimarySender(context.senderId)) throw new FeatureApiError('forbidden')
  }
  const requirePlayer = (context: FeatureCallContext) => {
    if (!workspace.isPlayerSender(context.senderId)) throw new FeatureApiError('forbidden')
  }
  return {
    getWorkspaceState: (args, context) => {
      requirePrimary(context)
      noArgs(args)
      return workspace.snapshot()
    },
    openStartMenu: (args, context) => {
      requirePrimary(context)
      noArgs(args)
      return workspace.openStartMenu()
    },
    openPlayerWindow: (args, context) => {
      requirePrimary(context)
      noArgs(args)
      return workspace.openPlayerWindow()
    },
    presentPlayerWindow: (args, context) => {
      requirePlayer(context)
      const options = readPresentPlayerOptions(args)
      if (!options) throw new FeatureApiError('invalid-arguments')
      return workspace.presentPlayerWindow(options)
    },
    dispatchPlayerAction: (args, context) => {
      const action = readWorkspacePlayerAction(args)
      if (!action) throw new FeatureApiError('invalid-arguments')
      if (action.kind === 'open-player') requirePrimary(context)
      else if (!workspace.isStartSender(context.senderId)) throw new FeatureApiError('forbidden')
      return workspace.dispatchPlayerAction(action)
    },
    reportPlayerWorkspace: (args, context) => {
      requirePlayer(context)
      const report = readWorkspacePlayerReport(args)
      if (!report) throw new FeatureApiError('invalid-arguments')
      return workspace.reportPlayerWorkspace(report)
    },
    completePlayerCommand: (args, context) => {
      requirePlayer(context)
      const parsed = readCompletePlayerCommand(args)
      if (!parsed) throw new FeatureApiError('invalid-arguments')
      return { accepted: workspace.completePlayerCommand(parsed.id, parsed.ok) }
    },
    reportPlayerReady: (args, context) => {
      requirePlayer(context)
      noArgs(args)
      return workspace.reportPlayerReady()
    },
  }
}
