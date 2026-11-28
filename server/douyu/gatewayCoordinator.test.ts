import { describe, expect, it, vi } from 'vitest'
import { DouyuGatewayCoordinator } from './gatewayCoordinator'

describe('account gateway ownership', () => {
  it('waits for the watch transport to terminate before a short operation starts', async () => {
    const coordinator = new DouyuGatewayCoordinator()
    let release!: () => void
    let watchSignal!: AbortSignal
    const watch = coordinator.runWatch('default', new AbortController().signal, signal => {
      watchSignal = signal
      return new Promise<void>(resolve => { release = resolve })
    })
    await Promise.resolve()
    const run = vi.fn(async () => 'sent')
    const short = coordinator.runShort('default', new AbortController().signal, run)
    expect(watchSignal.aborted).toBe(true)
    expect(coordinator.isBusy('default')).toBe(true)
    expect(run).not.toHaveBeenCalled()
    release()
    await watch
    expect(await short).toBe('sent')
    expect(coordinator.isBusy('default')).toBe(false)
    coordinator.dispose()
  })

  it('does not reacquire viewing while a short operation owns the account', async () => {
    const coordinator = new DouyuGatewayCoordinator()
    let release!: () => void
    const short = coordinator.runShort('default', new AbortController().signal, () => new Promise<void>(resolve => { release = resolve }))
    const run = vi.fn(async () => {})
    await expect(coordinator.runWatch('default', new AbortController().signal, run)).rejects.toMatchObject({ name: 'AbortError' })
    expect(run).not.toHaveBeenCalled()
    release(); await short
    coordinator.dispose()
  })

  it('keeps accounts independent and releases a cancelled short waiter', async () => {
    const coordinator = new DouyuGatewayCoordinator()
    let release!: () => void
    const watch = coordinator.runWatch('first', new AbortController().signal, () => new Promise<void>(resolve => { release = resolve }))
    await Promise.resolve()
    const controller = new AbortController()
    const run = vi.fn(async () => {})
    const short = coordinator.runShort('first', controller.signal, run)
    const rejection = expect(short).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort(); await rejection
    expect(run).not.toHaveBeenCalled()
    expect(await coordinator.runShort('second', new AbortController().signal, async () => 42)).toBe(42)
    release(); await watch
    expect(coordinator.isBusy('first')).toBe(false)
    coordinator.dispose()
  })

  it('keeps a running operation ahead of new work after the queue tail cancels', async () => {
    const coordinator = new DouyuGatewayCoordinator()
    const signal = new AbortController().signal
    let release!: () => void
    const active = coordinator.runShort('default', signal, () => new Promise<void>(resolve => { release = resolve }))
    const controller = new AbortController()
    const cancelledRun = vi.fn(async () => {})
    const tail = coordinator.runShort('default', controller.signal, cancelledRun)
    const rejected = expect(tail).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await rejected

    const nextRun = vi.fn(async () => 'balance-read')
    const next = coordinator.runShort('default', signal, nextRun)
    try {
      await Promise.resolve()
      expect(cancelledRun).not.toHaveBeenCalled()
      expect(nextRun).not.toHaveBeenCalled()
    } finally {
      release()
      await active
    }
    expect(await next).toBe('balance-read')
    expect(coordinator.isBusy('default')).toBe(false)
    coordinator.dispose()
  })

  it('serializes concurrent short operations on the same account and preserves ordering when a middle waiter cancels', async () => {
    const coordinator = new DouyuGatewayCoordinator()
    const order: string[] = []
    let releaseFirst!: () => void
    const first = coordinator.runShort('default', new AbortController().signal, async () => {
      order.push('first:start')
      await new Promise<void>(resolve => { releaseFirst = resolve })
      order.push('first:end')
      return 'chat-sent'
    })
    const cancelMiddle = new AbortController()
    const middle = coordinator.runShort('default', cancelMiddle.signal, async () => {
      order.push('middle')
      return 'never'
    })
    const third = coordinator.runShort('default', new AbortController().signal, async () => {
      order.push('third')
      return 'balance-read'
    })
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    const middleRejected = expect(middle).rejects.toMatchObject({ name: 'AbortError' })
    cancelMiddle.abort()
    await middleRejected
    // Third must still wait for first to finish so it never kicks the active chat send.
    await Promise.resolve()
    expect(order).toEqual(['first:start'])
    releaseFirst()
    expect(await first).toBe('chat-sent')
    expect(await third).toBe('balance-read')
    expect(order).toEqual(['first:start', 'first:end', 'third'])
    expect(coordinator.isBusy('default')).toBe(false)
    coordinator.dispose()
  })
})
