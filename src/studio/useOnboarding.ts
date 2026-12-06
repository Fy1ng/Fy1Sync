import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../app/apiClient'
import type { SourceRole } from '../core/types'
import {
  claimOnboardingHandoff,
  clearOnboardingHandoff,
  hasPriorRendererUsage,
  isOnboardingBootstrap,
  ONBOARDING_HANDOFF_KEY,
  ONBOARDING_STORAGE_KEY,
  readOnboardingRecord,
  saveOnboardingRecord,
  writeOnboardingHandoff,
  type OnboardingHandoff,
} from '../app/onboarding'
import {
  allContinuousSteps,
  stepsForTour,
  type InteractiveTrigger,
  type OnboardingStep,
} from './onboardingSteps'

export type OnboardingSurface = 'single' | 'split-start' | 'split-player'
type RunMode = 'auto-stage1' | 'auto-stage2' | 'manual'

interface ActiveRun {
  mode: RunMode
  steps: readonly OnboardingStep[]
  index: number
  token: number
  keepIntakeOnExit: boolean
  restoreStartOnExit: boolean
}

export interface UseOnboardingOptions {
  surface: OnboardingSurface
  intakeVisible: boolean
  hasPlayableStream: boolean
  playerEmpty: boolean
  officialPopulated: boolean
  cameraAvailable?: boolean
  cameraConfigured?: boolean
  openIntakeForTour?: () => void
  setIntakeTemporarilyHidden?: (hidden: boolean) => void
  restoreIntakeAfterTour?: (keepOpen: boolean) => void
  closeScheduleForTour?: () => void
  closeCameraFramingForTour?: () => void
  openPlayerWindow?: () => Promise<boolean>
  openStartWindow?: () => Promise<boolean>
}

export interface OnboardingController {
  active: boolean
  step: OnboardingStep | null
  stepIndex: number
  totalSteps: number
  stepToken: number
  canGoBack: boolean
  /** True while Stage 1's teaser step temporarily locks the Intake input field before introducing CS2 赛程. */
  lockIntakeInput: boolean
  /** True while tour is active OR while an Escape key that skipped the tour is still held down. */
  suppressIntakeEscape: boolean
  /** True while tour is highlighting player-stage controls and needs topbar/dock visible. */
  forceChromeVisible: boolean
  startManualTour: () => void
  prev: () => void
  next: () => void
  skip: (info?: { fromEscape?: boolean }) => void
  handleInteractiveAction: (trigger: InteractiveTrigger, token: number) => void
  notifyIntakeRoleSelected: () => void
  notifyLockedInputClicked: () => void
  notifyScheduleOpened: () => void
  notifyScheduleClosed: () => void
  notifyIntakeSourceSubmitted: (ok: boolean, role: SourceRole) => void
  notifyScheduleWatched: () => void
  notifyCameraFramingOpened: () => void
  notifyCameraFramed: () => void
  notifyCameraFramingClosed: () => void
}

function stepsForSurface(surface: OnboardingSurface, mode: RunMode): readonly OnboardingStep[] {
  if (mode === 'auto-stage1') return stepsForTour('intake', 'auto-stage1')
  if (mode === 'auto-stage2') return stepsForTour('player', 'auto-stage2')
  if (surface === 'single') return allContinuousSteps()
  return stepsForTour(surface === 'split-start' ? 'intake' : 'player', 'continuous')
}

export function useOnboarding(options: UseOnboardingOptions): OnboardingController {
  const {
    surface,
    intakeVisible,
    hasPlayableStream,
    playerEmpty,
    officialPopulated,
    cameraAvailable = false,
    cameraConfigured = false,
    openIntakeForTour,
    setIntakeTemporarilyHidden,
    restoreIntakeAfterTour,
    closeScheduleForTour,
    closeCameraFramingForTour,
    openPlayerWindow,
    openStartWindow,
  } = options

  // Snapshot pre-existing localStorage usage synchronously before any mount effect writes settings.
  const priorUsageRef = useRef<boolean | null>(null)
  if (priorUsageRef.current === null) {
    priorUsageRef.current = hasPriorRendererUsage()
  }

  const tokenSeqRef = useRef(0)
  const [run, setRun] = useState<ActiveRun | null>(null)
  const runRef = useRef<ActiveRun | null>(null)
  runRef.current = run

  const [pendingStage2, setPendingStage2] = useState<boolean>(() => {
    return readOnboardingRecord()?.status === 'pending-player'
  })
  const [escapeHeldAfterSkip, setEscapeHeldAfterSkip] = useState(false)

  const latestRef = useRef({
    intakeVisible,
    hasPlayableStream,
    playerEmpty,
    officialPopulated,
    cameraAvailable,
    cameraConfigured,
    openIntakeForTour,
    setIntakeTemporarilyHidden,
    restoreIntakeAfterTour,
    closeScheduleForTour,
    closeCameraFramingForTour,
    openPlayerWindow,
    openStartWindow,
  })
  latestRef.current = {
    intakeVisible,
    hasPlayableStream,
    playerEmpty,
    officialPopulated,
    cameraAvailable,
    cameraConfigured,
    openIntakeForTour,
    setIntakeTemporarilyHidden,
    restoreIntakeAfterTour,
    closeScheduleForTour,
    closeCameraFramingForTour,
    openPlayerWindow,
    openStartWindow,
  }

  const nextToken = (): number => ++tokenSeqRef.current

  const applyHandoff = useCallback((handoff: OnboardingHandoff) => {
    const steps = stepsForSurface(surface, handoff.mode)
    if (steps.length === 0) return
    const index = handoff.step === 'last' ? steps.length - 1 : 0
    setRun({
      mode: handoff.mode,
      steps,
      index,
      token: nextToken(),
      keepIntakeOnExit: handoff.restoreStartOnExit,
      restoreStartOnExit: handoff.restoreStartOnExit,
    })
  }, [surface])

  // Keep Escape suppressed until keyup after Escape skips the tour, preventing held-key spill into Intake.
  useEffect(() => {
    if (!escapeHeldAfterSkip) return
    const release = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setEscapeHeldAfterSkip(false)
    }
    const clear = (): void => setEscapeHeldAfterSkip(false)
    window.addEventListener('keyup', release, true)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keyup', release, true)
      window.removeEventListener('blur', clear)
    }
  }, [escapeHeldAfterSkip])

  // Initial bootstrap: claim split-window handoff first, then check persisted state & main eligibility.
  useEffect(() => {
    let live = true

    if (surface === 'split-start' || surface === 'split-player') {
      const target = surface === 'split-start' ? 'start' : 'player'
      const handoff = claimOnboardingHandoff(target)
      if (handoff) applyHandoff(handoff)
    }

    const existingRecord = readOnboardingRecord()
    if (existingRecord?.status === 'pending-player') {
      setPendingStage2(true)
    }

    void apiClient.feature('getOnboardingBootstrap', undefined).then((result) => {
      if (!live) return
      if (!result.ok || !isOnboardingBootstrap(result.value)) return
      if (runRef.current) return

      const latestRecord = readOnboardingRecord()
      if (latestRecord) {
        if (latestRecord.status === 'pending-player') setPendingStage2(true)
        return
      }

      if (priorUsageRef.current === true || !result.value.firstLaunchEligible) {
        saveOnboardingRecord({ status: 'existing-user' })
        return
      }

      // Clean first launch admitted; /start owns Stage 1 in split mode.
      if (surface === 'split-player') return
      const steps = stepsForSurface(surface, 'auto-stage1')
      if (steps.length === 0) return
      if (surface === 'single') latestRef.current.openIntakeForTour?.()
      setRun({
        mode: 'auto-stage1',
        steps,
        index: 0,
        token: nextToken(),
        keepIntakeOnExit: true,
        restoreStartOnExit: true,
      })
    }).catch(() => { /* Unconfigured bridge or transient error: stay silent. */ })

    return () => { live = false }
  }, [surface, applyHandoff])

  // Cross-window localStorage synchronization for split-window mode.
  useEffect(() => {
    if (surface === 'single') return
    const target = surface === 'split-start' ? 'start' : 'player'
    const onStorage = (event: StorageEvent): void => {
      if (event.key === ONBOARDING_HANDOFF_KEY || event.key === null) {
        const handoff = claimOnboardingHandoff(target)
        if (handoff) {
          applyHandoff(handoff)
          return
        }
      }
      if (event.key === ONBOARDING_STORAGE_KEY || event.key === null) {
        setPendingStage2(readOnboardingRecord()?.status === 'pending-player')
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [surface, applyHandoff])

  // Stage-2 auto-resume once at least one stream is genuinely ready and the player is visible.
  useEffect(() => {
    if (surface === 'split-start') return
    if (run !== null) return
    if (!pendingStage2) return
    if (!hasPlayableStream) return
    if (surface === 'single' && intakeVisible) return

    const steps = stepsForSurface(surface, 'auto-stage2')
    if (steps.length === 0) return
    setRun({
      mode: 'auto-stage2',
      steps,
      index: 0,
      token: nextToken(),
      keepIntakeOnExit: false,
      restoreStartOnExit: false,
    })
  }, [surface, run, pendingStage2, hasPlayableStream, intakeVisible])

  // In single-window auto Stage 1, when Intake closes (both sides loaded or viewer clicked 跳过 / 开始观看),
  // seamlessly arm pending-player so Stage 2 triggers as soon as playback is ready.
  useEffect(() => {
    if (surface !== 'single') return
    if (!run || run.mode !== 'auto-stage1') return
    if (intakeVisible) return
    saveOnboardingRecord({ status: 'pending-player' })
    setPendingStage2(true)
    setRun(null)
  }, [surface, run, intakeVisible])

  const finishTour = useCallback((outcome: 'completed' | 'skipped', info?: { fromEscape?: boolean; openedSettings?: boolean }) => {
    const current = runRef.current
    if (!current) return
    if (info?.fromEscape) setEscapeHeldAfterSkip(true)

    const existing = readOnboardingRecord()
    const shouldPersist = current.mode !== 'manual'
      || !existing
      || existing.status === 'pending-player'
    if (shouldPersist) {
      saveOnboardingRecord({
        status: outcome,
        completedAt: Date.now(),
      })
    }
    setPendingStage2(false)
    setRun(null)

    if (surface === 'single') {
      const keepOpen = !info?.openedSettings && (current.keepIntakeOnExit || latestRef.current.playerEmpty)
      latestRef.current.restoreIntakeAfterTour?.(keepOpen)
    } else if (surface === 'split-player' && !info?.openedSettings && current.restoreStartOnExit && latestRef.current.playerEmpty) {
      void latestRef.current.openStartWindow?.()
    }
  }, [surface])

  const completeAutoStage1 = useCallback(() => {
    saveOnboardingRecord({ status: 'pending-player' })
    setPendingStage2(true)
    setRun(null)
  }, [])

  const handoffSplit = useCallback((
    current: ActiveRun,
    targetWindow: 'start' | 'player',
    step: 'first' | 'last',
  ) => {
    const restoreStartOnExit = targetWindow === 'player'
      ? latestRef.current.playerEmpty
      : current.restoreStartOnExit
    const handoff = writeOnboardingHandoff({
      targetWindow,
      mode: 'manual',
      step,
      restoreStartOnExit,
    })
    setRun(null)
    const openTarget = targetWindow === 'player'
      ? latestRef.current.openPlayerWindow
      : latestRef.current.openStartWindow
    if (!openTarget) {
      clearOnboardingHandoff(handoff.id)
      setRun(current)
      return
    }
    void openTarget().then((ok) => {
      if (!ok) {
        clearOnboardingHandoff(handoff.id)
        setRun(current)
      }
    }).catch(() => {
      clearOnboardingHandoff(handoff.id)
      setRun(current)
    })
  }, [])

  const advanceTo = useCallback((current: ActiveRun, targetIndex: number) => {
    if (targetIndex < current.steps.length) {
      const prevStep = current.steps[current.index]
      const nextStep = current.steps[targetIndex]
      if (surface === 'single' && prevStep?.stage === 'intake' && nextStep?.stage === 'player') {
        latestRef.current.setIntakeTemporarilyHidden?.(true)
      }
      setRun({ ...current, index: targetIndex, token: nextToken() })
      return
    }
    if (current.mode === 'auto-stage1') {
      completeAutoStage1()
      return
    }
    if (surface === 'split-start' && current.mode === 'manual') {
      handoffSplit(current, 'player', 'first')
      return
    }
    finishTour('completed')
  }, [surface, completeAutoStage1, handoffSplit, finishTour])

  const next = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const currStep = current.steps[current.index]
    // Leaving the in-schedule or camera-framing step via its fallback button closes the modal cleanly.
    if (currStep?.id === 'pick-schedule-stream') {
      latestRef.current.closeScheduleForTour?.()
    } else if (currStep?.id === 'camera-framing') {
      latestRef.current.closeCameraFramingForTour?.()
    }
    let nextIndex = current.index + 1
    while (nextIndex < current.steps.length) {
      const candidate = current.steps[nextIndex]
      // In single-window Intake, CS2 赛程 hides once official is loading/loaded; skip both schedule steps.
      if (
        surface === 'single'
        && latestRef.current.officialPopulated
        && (candidate?.id === 'open-schedule' || candidate?.id === 'pick-schedule-stream')
      ) {
        nextIndex += 1
        continue
      }
      // Pressing 下一步 without opening 赛程 or 摄像头小窗 skips the corresponding in-dialog step.
      if (candidate?.id === 'pick-schedule-stream' || candidate?.id === 'camera-framing') {
        nextIndex += 1
        continue
      }
      // Skip the camera step automatically when no commentary stream is ready.
      if (!latestRef.current.cameraAvailable && candidate?.id === 'player-camera') {
        nextIndex += 1
        continue
      }
      break
    }
    advanceTo(current, nextIndex)
  }, [surface, advanceTo])

  const prev = useCallback(() => {
    const current = runRef.current
    if (!current) return
    if (current.index > 0) {
      const currStep = current.steps[current.index]
      if (currStep?.id === 'pick-schedule-stream') {
        latestRef.current.closeScheduleForTour?.()
      } else if (currStep?.id === 'camera-framing') {
        latestRef.current.closeCameraFramingForTour?.()
      }
      let prevIndex = current.index - 1
      while (prevIndex > 0) {
        const candidate = current.steps[prevIndex]
        // Never step backwards into an in-dialog step when its modal is closed.
        if (candidate?.id === 'pick-schedule-stream' || candidate?.id === 'camera-framing') {
          prevIndex -= 1
          continue
        }
        if (!latestRef.current.cameraAvailable && candidate?.id === 'player-camera') {
          prevIndex -= 1
          continue
        }
        if (
          surface === 'single'
          && latestRef.current.officialPopulated
          && candidate?.id === 'open-schedule'
        ) {
          prevIndex -= 1
          continue
        }
        break
      }
      const prevStep = current.steps[prevIndex]
      if (surface === 'single' && currStep?.stage === 'player' && prevStep?.stage === 'intake') {
        latestRef.current.setIntakeTemporarilyHidden?.(false)
      }
      setRun({ ...current, index: prevIndex, token: nextToken() })
      return
    }
    if (surface === 'split-player' && current.mode === 'manual') {
      handoffSplit(current, 'start', 'last')
    }
  }, [surface, handoffSplit])

  const skip = useCallback((info?: { fromEscape?: boolean }) => {
    finishTour('skipped', info)
  }, [finishTour])

  const startManualTour = useCallback(() => {
    if (surface === 'split-player') {
      const restoreStartOnExit = latestRef.current.playerEmpty
      const handoff = writeOnboardingHandoff({
        targetWindow: 'start',
        mode: 'manual',
        step: 'first',
        restoreStartOnExit,
      })
      setRun(null)
      const openStart = latestRef.current.openStartWindow
      if (openStart) {
        void openStart().then((ok) => {
          if (ok) return
          clearOnboardingHandoff(handoff.id)
          const fallbackSteps = stepsForSurface('split-player', 'manual')
          setRun({
            mode: 'manual',
            steps: fallbackSteps,
            index: 0,
            token: nextToken(),
            keepIntakeOnExit: false,
            restoreStartOnExit,
          })
        }).catch(() => {
          clearOnboardingHandoff(handoff.id)
        })
        return
      }
      clearOnboardingHandoff(handoff.id)
    }

    const keepIntakeOnExit = latestRef.current.intakeVisible || latestRef.current.playerEmpty
    if (surface === 'single') {
      latestRef.current.openIntakeForTour?.()
    }
    const steps = stepsForSurface(surface, 'manual')
    if (steps.length === 0) return
    setRun({
      mode: 'manual',
      steps,
      index: 0,
      token: nextToken(),
      keepIntakeOnExit,
      restoreStartOnExit: latestRef.current.playerEmpty,
    })
  }, [surface])

  const handleInteractiveAction = useCallback((trigger: InteractiveTrigger, token: number) => {
    const current = runRef.current
    if (!current || current.token !== token) return
    const step = current.steps[current.index]
    if (!step || step.trigger !== trigger) return
    if (trigger === 'player-settings') {
      finishTour('completed', { openedSettings: true })
      return
    }
    next()
  }, [finishTour, next])

  const notifyIntakeRoleSelected = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (step?.trigger === 'intake-slot') {
      next()
    }
  }, [next])

  const notifyLockedInputClicked = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (step?.trigger === 'intake-locked-input') {
      next()
    }
  }, [next])

  const notifyScheduleOpened = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (step?.trigger === 'intake-schedule' || step?.trigger === 'intake-locked-input') {
      const scheduleStepIndex = current.steps.findIndex(item => item.id === 'pick-schedule-stream')
      if (scheduleStepIndex > current.index) {
        advanceTo(current, scheduleStepIndex)
      }
    }
  }, [advanceTo])

  const notifyScheduleClosed = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (step?.id !== 'pick-schedule-stream') return
    const commentaryIndex = current.steps.findIndex(item => item.id === 'add-commentary')
    if (commentaryIndex > current.index) {
      advanceTo(current, commentaryIndex)
    }
  }, [advanceTo])

  const notifyIntakeSourceSubmitted = useCallback((ok: boolean, role: SourceRole) => {
    if (!ok) return
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (!step) return
    if (step.trigger === 'intake-submit-commentary' && role === 'commentary') {
      next()
    }
  }, [next])

  const notifyScheduleWatched = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const step = current.steps[current.index]
    if (step?.id === 'pick-schedule-stream' || step?.trigger === 'intake-schedule' || step?.trigger === 'intake-locked-input') {
      const commentaryIndex = current.steps.findIndex(item => item.id === 'add-commentary')
      if (commentaryIndex > current.index) {
        advanceTo(current, commentaryIndex)
        return
      }
      next()
    }
  }, [advanceTo, next])

  const notifyCameraFramingOpened = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const currStep = current.steps[current.index]
    if (currStep?.trigger === 'player-camera') {
      const framingIndex = current.steps.findIndex(item => item.id === 'camera-framing')
      if (framingIndex > current.index) {
        advanceTo(current, framingIndex)
      }
    }
  }, [advanceTo])

  const notifyCameraFramed = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const currStep = current.steps[current.index]
    if (currStep?.id !== 'camera-framing') return
    const afterIndex = current.steps.findIndex(item => item.id === 'player-view')
    if (afterIndex > current.index) {
      advanceTo(current, afterIndex)
      return
    }
    next()
  }, [advanceTo, next])

  const notifyCameraFramingClosed = useCallback(() => {
    const current = runRef.current
    if (!current) return
    const currStep = current.steps[current.index]
    if (currStep?.id !== 'camera-framing') return
    const afterIndex = current.steps.findIndex(item => item.id === 'player-view')
    if (afterIndex > current.index) {
      advanceTo(current, afterIndex)
      return
    }
    next()
  }, [advanceTo, next])

  // If commentary becomes unavailable while the tour is on a camera step, move on cleanly instead of stalling.
  useEffect(() => {
    const current = runRef.current
    if (!current || cameraAvailable) return
    const currStep = current.steps[current.index]
    if (currStep?.id === 'player-camera' || currStep?.id === 'camera-framing') {
      next()
    }
  }, [cameraAvailable, next])

  const rawStep = run ? (run.steps[run.index] ?? null) : null
  const step: OnboardingStep | null = rawStep && rawStep.id === 'add-commentary' && !officialPopulated
    ? {
        ...rawStep,
        title: '自由添加「画面」与「解说」',
        body: '输入框已解锁！直接在这里粘贴「画面」和「解说」的直播间链接或房间号；两路都载入完毕会自动进入播放画面，只想看单路点右下角「开始观看 / 跳过」即可。',
        actionHint: '现在可以直接粘贴链接或房间号，也可点按钮留在本页自由操作',
      }
    : rawStep && rawStep.id === 'player-camera' && cameraConfigured
      ? {
          ...rawStep,
          actionHint: '点击高亮的「主播摄像头」图标可调节小窗，点菜单内「重新框选」可体验框选引导，或点「下一步」',
        }
      : rawStep
  const visibleSteps = run
    ? run.steps.filter(item => cameraAvailable || (item.id !== 'player-camera' && item.id !== 'camera-framing'))
    : []
  const visibleIndex = rawStep
    ? Math.max(0, visibleSteps.findIndex(item => item.id === rawStep.id))
    : 0
  const canGoBack = run !== null && (
    run.index > 0
    || (surface === 'split-player' && run.mode === 'manual')
  )

  return {
    active: step !== null,
    step,
    stepIndex: visibleIndex,
    totalSteps: visibleSteps.length,
    stepToken: run?.token ?? 0,
    canGoBack,
    lockIntakeInput: step?.id === 'add-official-teaser',
    suppressIntakeEscape: step !== null || escapeHeldAfterSkip,
    forceChromeVisible: step?.stage === 'player',
    startManualTour,
    prev,
    next,
    skip,
    handleInteractiveAction,
    notifyIntakeRoleSelected,
    notifyLockedInputClicked,
    notifyScheduleOpened,
    notifyScheduleClosed,
    notifyIntakeSourceSubmitted,
    notifyScheduleWatched,
    notifyCameraFramingOpened,
    notifyCameraFramed,
    notifyCameraFramingClosed,
  }
}
