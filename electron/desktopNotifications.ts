export interface NotificationLike {
  show(): void
  close?(): void
  on(event: 'click' | 'close' | 'failed', listener: () => void): this
}

export interface DesktopNotifierOptions {
  isSupported: () => boolean
  create: (options: { title: string; body: string }) => NotificationLike
  onActivate: () => void
  ttlMs?: number
}

const DEFAULT_TTL_MS = 60_000
const MAX_ACTIVE_NOTIFICATIONS = 32

/**
 * Retains active Electron Notification instances so V8 GC cannot drop native toasts
 * or their click handlers before the user interacts with them, and restores/focuses
 * the main window when clicked.
 */
export class DesktopNotifier {
  private readonly active = new Map<NotificationLike, ReturnType<typeof setTimeout>>()
  private disposed = false

  constructor(private readonly options: DesktopNotifierOptions) {}

  get activeCount(): number {
    return this.active.size
  }

  show(payload: { title: string; body: string }): boolean {
    if (this.disposed || !this.options.isSupported()) return false
    if (this.active.size >= MAX_ACTIVE_NOTIFICATIONS) {
      const oldest = this.active.keys().next().value
      if (oldest) this.release(oldest)
    }
    const notification = this.options.create(payload)
    const timer = setTimeout(() => this.release(notification), this.options.ttlMs ?? DEFAULT_TTL_MS)
    timer.unref?.()
    this.active.set(notification, timer)
    notification.on('click', () => {
      this.release(notification)
      if (!this.disposed) this.options.onActivate()
    })
    notification.on('close', () => this.release(notification))
    notification.on('failed', () => this.release(notification))
    notification.show()
    return true
  }

  dispose(): void {
    this.disposed = true
    for (const [notification, timer] of this.active) {
      clearTimeout(timer)
      try { notification.close?.() } catch { /* Best-effort native toast cleanup. */ }
    }
    this.active.clear()
  }

  private release(notification: NotificationLike): void {
    const timer = this.active.get(notification)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.active.delete(notification)
    }
  }
}
