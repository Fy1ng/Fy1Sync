import { describe, expect, it, vi } from 'vitest'
import { ApplicationLifecycle, ProcessExitCoordinator, createRestartApplicationHandler, createStartupFailureReporter, formatStartupFailureDialog } from './applicationLifecycle'
import { FeatureApiError } from '../server/featureApiError'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const native = { isDestroyed: () => false, isMinimized: vi.fn(() => false), restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
  let window: typeof native | null = null
  const start = vi.fn(async () => { window = native })
  const dispose = vi.fn(async () => {})
  const lifecycle = new ApplicationLifecycle({ window: () => window, start, dispose })
  return { native, start, dispose, lifecycle, close: () => { window = null; return lifecycle.closed() } }
}

describe('application window lifecycle', () => {
  it('runs a hidden test window without presenting it or changing desktop focus', async () => {
    const native = { isDestroyed: () => false, isMinimized: vi.fn(() => true), restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
    let window: typeof native | null = null
    const start = vi.fn(async () => { window = native })
    const lifecycle = new ApplicationLifecycle({ window: () => window, start, dispose: async () => {}, present: false })
    await lifecycle.activate()
    await lifecycle.activate()
    expect(start).toHaveBeenCalledTimes(1)
    expect(native.restore).not.toHaveBeenCalled()
    expect(native.show).not.toHaveBeenCalled()
    expect(native.focus).not.toHaveBeenCalled()
  })

  it('opens once for simultaneous activation and restores an existing minimized window', async () => {
    const f = fixture()
    await Promise.all([f.lifecycle.activate(), f.lifecycle.activate()])
    expect(f.start).toHaveBeenCalledTimes(1)
    f.native.isMinimized.mockReturnValue(true)
    await f.lifecycle.activate()
    expect(f.native.restore).toHaveBeenCalledTimes(1)
    expect(f.native.focus).toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('waits for old IPC and protocol resources before reopening after close', async () => {
    const f = fixture(), cleaning = deferred()
    f.dispose.mockReturnValueOnce(cleaning.promise)
    await f.lifecycle.activate()
    const closed = f.close()
    const reopened = f.lifecycle.activate()
    await Promise.resolve()
    expect(f.start).toHaveBeenCalledTimes(1)
    cleaning.resolve()
    await Promise.all([closed, reopened])
    expect(f.dispose).toHaveBeenCalledTimes(1)
    expect(f.start).toHaveBeenCalledTimes(2)
  })

  it('cancels a queued Dock reopen when quitting during cleanup', async () => {
    const f = fixture(), cleaning = deferred()
    f.dispose.mockReturnValueOnce(cleaning.promise)
    await f.lifecycle.activate()
    const closed = f.close(), reopened = f.lifecycle.activate(), quit = f.lifecycle.quit()
    cleaning.resolve()
    await Promise.all([closed, reopened, quit])
    await f.lifecycle.activate()
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('finishes an in-flight startup before final cleanup and shares repeated quit requests', async () => {
    const f = fixture(), starting = deferred(), entered = deferred()
    f.start.mockImplementationOnce(async () => { entered.resolve(); await starting.promise })
    const opened = f.lifecycle.activate()
    await entered.promise
    const first = f.lifecycle.quit(), second = f.lifecycle.quit()
    expect(first).toBe(second)
    expect(f.dispose).not.toHaveBeenCalled()
    starting.resolve()
    await Promise.all([opened, first, second])
    expect(f.dispose).toHaveBeenCalledTimes(1)
    expect(f.native.show).not.toHaveBeenCalled()
  })

  it('keeps a failed cleanup from racing a new startup', async () => {
    const f = fixture(), cleaning = deferred()
    await f.lifecycle.activate()
    f.dispose.mockImplementationOnce(async () => { await cleaning.promise; throw new Error('cleanup failed') })
    const closed = f.close(), reopened = f.lifecycle.activate()
    const rejected = Promise.all([expect(closed).rejects.toThrow('cleanup failed'), expect(reopened).rejects.toThrow('cleanup failed')])
    cleaning.resolve()
    await rejected
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('shows a sanitized native startup error dialog outside E2E and exits once', () => {
    const log = vi.fn()
    const showErrorBox = vi.fn()
    const exit = vi.fn()
    const report = createStartupFailureReporter({ log, showErrorBox, exit })

    report(Object.assign(
      new Error('EACCES: permission denied, mkdir C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync Cookie: SESSDATA=secret123'),
      { code: 'EACCES' },
    ))
    report(new Error('second failure ignored'))

    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('应用启动失败, 请检查构建产物和数据目录')
    expect(showErrorBox).toHaveBeenCalledTimes(1)
    const [title, content] = showErrorBox.mock.calls[0]!
    expect(title).toBe('Fy1Sync 启动失败')
    expect(content).toContain('应用无法完成初始化')
    expect(content).toContain('[user]\\AppData\\Roaming\\Fy1Sync')
    expect(content).not.toContain('Alice')
    expect(content).not.toContain('secret123')
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('suppresses blocking modal dialogs in E2E mode and tolerates dialog or stderr failures', () => {
    const e2eShow = vi.fn()
    const e2eExit = vi.fn()
    createStartupFailureReporter({ e2e: true, log: () => {}, showErrorBox: e2eShow, exit: e2eExit })(new Error('账号数据路径无效'))
    expect(e2eShow).not.toHaveBeenCalled()
    expect(e2eExit).toHaveBeenCalledWith(1)

    const fallbackExit = vi.fn()
    createStartupFailureReporter({
      log: () => { throw new Error('broken pipe') },
      showErrorBox: () => { throw new Error('headless') },
      exit: fallbackExit,
    })(null)
    expect(fallbackExit).toHaveBeenCalledWith(1)
    expect(formatStartupFailureDialog(undefined).content).not.toContain('原因：')
  })

  it('bounds hung shutdown cleanup via shutdownTimeoutMs without blocking process exit', async () => {
    const hung = new Promise<void>(() => {})
    const onShutdownTimeout = vi.fn()
    const lifecycle = new ApplicationLifecycle({
      window: () => null,
      start: async () => {},
      dispose: () => hung,
      shutdownTimeoutMs: 25,
      onShutdownTimeout,
    })
    const first = lifecycle.quit()
    const second = lifecycle.quit()
    expect(first).toBe(second)
    await first
    expect(onShutdownTimeout).toHaveBeenCalledTimes(1)
  })

  it('includes sanitized log path and handles interactive safe-restart and fallback recovery dialogs', () => {
    const formatted = formatStartupFailureDialog(new Error('渲染进程异常退出'), {
      logFilePath: 'C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync\\logs\\startup.log',
    })
    expect(formatted.content).toContain('诊断日志：[user]\\AppData\\Roaming\\Fy1Sync\\logs\\startup.log')
    expect(formatted.content).not.toContain('Alice')

    const onSafeRestart = vi.fn()
    const safeExit = vi.fn()
    createStartupFailureReporter({
      log: () => {},
      logFilePath: 'C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync\\logs\\startup.log',
      showRecoveryDialog: dialog => {
        expect(dialog.content).toContain('诊断日志：')
        return 'safe-restart'
      },
      onSafeRestart,
      exit: safeExit,
    })(new Error('load failed'))
    expect(onSafeRestart).toHaveBeenCalledTimes(1)
    expect(safeExit).toHaveBeenCalledWith(0)

    const onOpenLogs = vi.fn()
    const logsExit = vi.fn()
    createStartupFailureReporter({
      log: () => {},
      showRecoveryDialog: () => 'open-logs',
      onOpenLogs,
      exit: logsExit,
    })(new Error('load failed'))
    expect(onOpenLogs).toHaveBeenCalledTimes(1)
    expect(logsExit).toHaveBeenCalledWith(1)

    const fallbackBox = vi.fn()
    const preReadyExit = vi.fn()
    createStartupFailureReporter({
      log: () => {},
      showRecoveryDialog: () => { throw new Error('app-not-ready') },
      showErrorBox: fallbackBox,
      exit: preReadyExit,
    })(new Error('pre-ready failure'))
    expect(fallbackBox).toHaveBeenCalledTimes(1)
    expect(preReadyExit).toHaveBeenCalledWith(1)
  })

  it('includes install directory permission and security software troubleshooting when startup fails with Windows 0x80000003 sandbox crash', () => {
    const byErrorCode = formatStartupFailureDialog(
      new Error('渲染进程异常退出 (crashed, exitCode -2147483645)'),
      { logFilePath: 'C:\\Users\\Alice\\AppData\\Roaming\\Fy1Sync\\logs\\startup.log' },
    )
    expect(byErrorCode.content).toContain('0x80000003')
    expect(byErrorCode.content).toContain('安装目录缺少沙箱读取权限')
    expect(byErrorCode.content).toContain('新版安装包覆盖安装')
    expect(byErrorCode.content).toContain('Kaspersky')
    expect(byErrorCode.content).toContain('拦截记录')
    expect(byErrorCode.content).not.toContain('--no-sandbox')
    expect(byErrorCode.content).not.toContain('Alice')

    const byFlag = formatStartupFailureDialog(new Error('ERR_FAILED (-2) loading app://app/'), {
      sandboxCrashDetected: true,
    })
    expect(byFlag.content).toContain('安装目录缺少沙箱读取权限')
    expect(byFlag.content).toContain('拦截记录')

    const ordinary = formatStartupFailureDialog(new Error('EACCES: permission denied'))
    expect(ordinary.content).not.toContain('安装目录缺少沙箱读取权限')
    expect(ordinary.content).not.toContain('拦截记录')

    const seenDialogs: string[] = []
    const exit = vi.fn()
    createStartupFailureReporter({
      log: () => {},
      sandboxCrashDetected: () => true,
      showRecoveryDialog: dialog => {
        seenDialogs.push(dialog.content)
        return 'exit'
      },
      exit,
    })(new Error('loadURL failed'))
    expect(seenDialogs).toHaveLength(1)
    expect(seenDialogs[0]).toContain('安装目录缺少沙箱读取权限')
    expect(seenDialogs[0]).toContain('拦截记录')
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('arbitrates exclusive process exit intents across updates and hardware acceleration restarts', () => {
    vi.useFakeTimers()
    try {
      const coordinator = new ProcessExitCoordinator()
      const quit = vi.fn()
      expect(coordinator.canBegin()).toBe(true)

      // Reserving blocks concurrent intents until released.
      expect(coordinator.reserve()).toBe(true)
      expect(coordinator.canBegin()).toBe(false)
      expect(coordinator.reserve()).toBe(false)
      coordinator.release()
      expect(coordinator.canBegin()).toBe(true)

      // Committing an intent schedules quit once and blocks any second commit.
      expect(coordinator.commit({ kind: 'relaunch', reason: 'hardware-acceleration-recovery' }, quit, 100)).toBe(true)
      expect(coordinator.canBegin()).toBe(false)
      expect(coordinator.commit({ kind: 'installer', userDataDir: 'C:/data', file: 'setup.exe' }, quit, 100)).toBe(false)

      vi.advanceTimersByTime(100)
      expect(quit).toHaveBeenCalledTimes(1)

      // beginQuit consumes the committed intent once and prevents subsequent commits.
      expect(coordinator.beginQuit()).toEqual({ kind: 'relaunch', reason: 'hardware-acceleration-recovery' })
      expect(coordinator.beginQuit()).toBeNull()
      expect(coordinator.commit({ kind: 'relaunch', reason: 'hardware-acceleration-recovery' }, quit, 100)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces primary sender, argument validation, and exclusive exit reservation in restartApplication handler', () => {
    vi.useFakeTimers()
    try {
      const coordinator = new ProcessExitCoordinator()
      const quit = vi.fn()
      const onRequested = vi.fn()
      let quitting = false
      let activeCapture = false
      const handler = createRestartApplicationHandler({
        isPrimary: id => id === 1,
        isQuitting: () => quitting,
        hasActiveCapture: () => activeCapture,
        exitCoordinator: coordinator,
        quit,
        onRequested,
      })

      expect(() => handler({}, { senderId: 1 })).toThrow(FeatureApiError)
      expect(() => handler(null, { senderId: 1 })).toThrow(FeatureApiError)
      try {
        handler({}, { senderId: 1 })
      } catch (err) {
        expect((err as FeatureApiError).code).toBe('invalid-arguments')
      }

      try {
        handler(undefined, { senderId: 2 })
        expect.unreachable('non-primary must be rejected')
      } catch (err) {
        expect(err).toBeInstanceOf(FeatureApiError)
        expect((err as FeatureApiError).code).toBe('forbidden')
      }

      // Active recording/saving work must block restartApplication without consuming exitCoordinator.
      activeCapture = true
      try {
        handler(undefined, { senderId: 1 })
        expect.unreachable('active capture must return capture-active')
      } catch (err) {
        expect(err).toBeInstanceOf(FeatureApiError)
        expect((err as FeatureApiError).code).toBe('capture-active')
      }
      expect(coordinator.canBegin()).toBe(true)
      expect(quit).not.toHaveBeenCalled()
      activeCapture = false

      // Reserved update apply must block restartApplication without clearing the reservation.
      expect(coordinator.reserve()).toBe(true)
      try {
        handler(undefined, { senderId: 1 })
        expect.unreachable('reserved exit coordinator must return busy')
      } catch (err) {
        expect(err).toBeInstanceOf(FeatureApiError)
        expect((err as FeatureApiError).code).toBe('busy')
      }
      expect(coordinator.canBegin()).toBe(false)
      coordinator.release()

      quitting = true
      try {
        handler(undefined, { senderId: 1 })
        expect.unreachable('quitting state must return busy')
      } catch (err) {
        expect(err).toBeInstanceOf(FeatureApiError)
        expect((err as FeatureApiError).code).toBe('busy')
      }
      quitting = false

      expect(handler(undefined, { senderId: 1 })).toEqual({ restarting: true })
      expect(onRequested).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(100)
      expect(quit).toHaveBeenCalledTimes(1)
      expect(coordinator.beginQuit()).toEqual({ kind: 'relaunch', reason: 'decoder-preferences' })
    } finally {
      vi.useRealTimers()
    }
  })
})
