/**
 * 清晰度, in the dock's right corner where players keep it: one button per side, each showing
 * that side's current level, so either can be changed without swapping pictures.
 *
 * Two kinds of choice end up here. A resolver quality (`sourceQualities`) restarts the
 * acquisition, so it is busy until the new stream plays; an HLS level only tells hls.js
 * which rendition to fetch next.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { BufferState } from '../../electron/bufferManager'
import type { LoginPlatform, LoginStatus } from '../../electron/login'
import type { QualityOption as SourceQualityOption } from '../../server/platforms/types'
import { apiClient } from '../app/apiClient'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { subscribeLoginStateChanged } from '../core/loginEvents'
import { SOURCE_ROLES, type MediaDescriptor, type SourceRole } from '../core/types'
import { activeQualityLabel, isDouyuQualitySteppedDown, showQualityVipBadge, sourceQualityUnavailable } from '../media/quality'
import { Popover, usePopover } from './kit'
import { BrowserImportButton } from './login/BrowserLoginImport'
import { isLoginPlatformKey, useLoginStatus } from './login/status'
import { LOGIN_LABEL, ROLE_LABEL, spaced, useOptionalSourceLoader } from './sources'

interface Choice {
  key: string
  label: string
  on: boolean
  disabled?: boolean
  vip?: boolean
  badge?: string
  codecTags?: string[]
  /** Explicit accessible name when duplicate labels or codecs need disambiguation. */
  ariaLabel?: string
  /** True when multiple options share the same label so tags must remain accessible to distinguish them. */
  disambiguateLabel?: boolean
  pick: () => void
}

interface SwitchMismatch {
  requestedId: string
  requestedLabel: string
  actualQuality: string
  sourceUrl: string
}

export interface QualityDowngradeNotice {
  message: string
  platform: LoginPlatform | null
  signedIn: boolean
  offerAccountCheck: boolean
}

interface Side {
  role: SourceRole
  busy: boolean
  choices: Choice[]
  current: string
  activeCodecTags: string[]
  hint?: string
  downgrade: QualityDowngradeNotice | null
  onRetryAuth?: () => void
}

/** Huya streams are fetched anonymously; never suggest Huya login for quality step-downs. */
const STREAM_AUTH_PLATFORMS: ReadonlySet<LoginPlatform> = new Set(['douyu', 'youtube', 'twitch', 'bilibili', 'douyin'])
const STEPDOWN_PLATFORMS: ReadonlySet<LoginPlatform> = new Set(['douyu', 'bilibili'])
const UNSAFE_NOTE_RE = /[/\\]|token=|sig=|cookie|authorization|\.(?:m3u8|flv|mp4|ts|json|log)\b/i
const PRESUMPTIVE_LOGIN_EXPIRED_RE = /登录(?:状态)?(?:一定|已)失效/

function normalizeAccessibleName(name: string): string {
  return name.trim().replace(/\s+/g, ' ')
}

function safeInlineLabel(label: string | undefined, fallback: string): string {
  const trimmed = label?.trim() ?? ''
  if (!trimmed || trimmed.length > 32 || /[/\\]/.test(trimmed) || UNSAFE_NOTE_RE.test(trimmed)) return fallback
  return trimmed
}

function sanitizeResolverNote(note: string | undefined, actualLabel: string): string | null {
  if (!note) return null
  const trimmed = note.trim()
  if (!trimmed) return null
  const safeActual = safeInlineLabel(actualLabel, '当前清晰度')
  if (UNSAFE_NOTE_RE.test(trimmed)) {
    return `所选画质不可用，当前实际为「${safeActual}」`
  }
  if (PRESUMPTIVE_LOGIN_EXPIRED_RE.test(trimmed)) {
    return `所选画质不可用，已切换为${safeActual}（可能受平台画质限制、线路策略或账号状态影响）`
  }
  return trimmed
}

/** Codec/HDR indicator tags for a quality option, omitting tags already printed in its label. */
export function qualityCodecTags(
  option: SourceQualityOption,
  activeDescriptor?: Pick<MediaDescriptor, 'videoCodec' | 'audioCodec'>,
  options: { disambiguate?: boolean } = {},
): string[] {
  const tags: string[] = []
  const codec = option.videoCodec ?? activeDescriptor?.videoCodec
  const hevc = codec === 'hevc'
  const av1 = codec === 'av1'
  const vp9 = codec === 'vp9'
  const hdr = Boolean(option.hdr)
  const eac3 = option.audioCodec === 'eac3' || activeDescriptor?.audioCodec === 'eac3'
  if (hevc && !/hevc|h\.?265/i.test(option.label)) tags.push('HEVC')
  else if (av1 && !/\bav1\b/i.test(option.label)) tags.push('AV1')
  else if (vp9 && !/\bvp9\b/i.test(option.label)) tags.push('VP9')
  else if (options.disambiguate && !hevc && !av1 && !vp9 && !/avc|h\.?264/i.test(option.label)) tags.push('AVC')
  if (hdr && !/hdr/i.test(option.label)) tags.push('HDR')
  if (eac3 && !/杜比|e-?ac-?3/i.test(option.label)) tags.push('杜比')
  if (options.disambiguate && option.fps && !new RegExp(`${option.fps}\\s*(?:fps|帧)|p${option.fps}`, 'i').test(option.label)) {
    tags.push(`${option.fps}fps`)
  }
  return tags
}

/** Full technical codec/HDR tags for the currently active rendition summary line. */
export function activeCodecTagsFor(
  option: SourceQualityOption | undefined,
  descriptor: MediaDescriptor | null,
): string[] {
  const tags: string[] = []
  const label = option?.label ?? ''
  const codec = descriptor?.videoCodec ?? option?.videoCodec
  const hevc = codec === 'hevc'
  const av1 = codec === 'av1'
  const vp9 = codec === 'vp9'
  const hdr = Boolean(option?.hdr || (label && /\bHDR\b/i.test(label)))
  const eac3 = descriptor?.audioCodec === 'eac3' || option?.audioCodec === 'eac3'
  if (hevc && !/hevc|h\.?265/i.test(label)) tags.push('HEVC')
  else if (av1 && !/\bav1\b/i.test(label)) tags.push('AV1')
  else if (vp9 && !/\bvp9\b/i.test(label)) tags.push('VP9')
  if (hdr && !/\bhdr\b/i.test(label)) tags.push('HDR')
  if (eac3 && !/杜比|e-?ac-?3/i.test(label)) tags.push('杜比 E-AC-3')
  return tags
}

/**
 * Derive a transparent, non-presumptive downgrade explanation and optional account check /
 * sign-in guidance strictly from real downgrade evidence (explicit fallback events,
 * requested-vs-actual switch mismatch, resolver notes, initial auto-resolve step-down,
 * or anonymous login-gated tiers). Voluntarily selecting a lower tier never triggers a false alarm.
 */
export function deriveQualityDowngradeNotice(input: {
  descriptor: MediaDescriptor | null
  notes?: readonly string[]
  bufferNotice?: BufferState['notice']
  signedIn: boolean
  /** False when auth status could not be confirmed (`loginStatus()` failed); suppresses speculative login CTAs. */
  authKnown?: boolean
  loginOffer?: LoginPlatform | null
  /** True only when the initial auto-resolve stepped down below top room quality for this exact stream. */
  resolvedStepDown?: boolean
  /** Populated when an explicit quality switch request did not land on the requested tier. */
  requestedQuality?: { id: string; label: string } | null
}): QualityDowngradeNotice | null {
  const {
    descriptor,
    notes = [],
    bufferNotice,
    signedIn,
    authKnown = true,
    loginOffer = null,
    resolvedStepDown = false,
    requestedQuality = null,
  } = input
  if (!descriptor) return null
  const platform = isLoginPlatformKey(descriptor.platform) && STREAM_AUTH_PLATFORMS.has(descriptor.platform)
    ? descriptor.platform
    : null
  const actionablePlatform = authKnown ? platform : null
  const sourced = descriptor.sourceQualities ?? []
  const selected = descriptor.sourceQuality ?? ''
  const selectedIndex = sourced.findIndex(option => option.id === selected)
  const selectedOption = selectedIndex >= 0 ? sourced[selectedIndex] : undefined
  const actualLabel = selectedOption?.label ?? (selected === '0' ? '原画' : selected || '当前清晰度')

  if (bufferNotice?.code === 'youtube-adaptive-fallback') {
    const sameHeight = bufferNotice.fromHeight === bufferNotice.toHeight
    const message = sameHeight
      ? (bufferNotice.toCodec === 'h264'
        ? '省流编码取流失败，已自动回退为兼容 H.264 直播流'
        : bufferNotice.toCodec === 'vp9'
          ? '省流编码取流失败，已自动回退为兼容 VP9 直播流'
          : `已自动回退为 ${bufferNotice.toHeight}p 兼容直播流`)
      : `已自动回退为 ${bufferNotice.toHeight}p 以保证流畅播放`
    return {
      message,
      platform: null,
      signedIn,
      offerAccountCheck: false,
    }
  }

  if (requestedQuality && requestedQuality.id !== selected) {
    const context = authKnown && signedIn && platform && STEPDOWN_PLATFORMS.has(platform)
      ? '（可能受直播间画质限制、线路策略或账号状态影响）'
      : ''
    const safeRequested = safeInlineLabel(requestedQuality.label, '所选画质')
    const safeActual = safeInlineLabel(actualLabel, '当前清晰度')
    return {
      message: `所选画质「${safeRequested}」未生效，当前实际为「${safeActual}」${context}`,
      platform: actionablePlatform,
      signedIn: authKnown && signedIn,
      offerAccountCheck: Boolean(actionablePlatform && signedIn),
    }
  }

  const latestNote = sanitizeResolverNote(notes.at(-1), actualLabel)
  if (latestNote) {
    const needsNeutralContext = authKnown
      && signedIn
      && platform !== null
      && STEPDOWN_PLATFORMS.has(platform)
      && !/账号|登录|策略|限制/.test(latestNote)
    return {
      message: needsNeutralContext
        ? `${latestNote}（可能受平台画质策略、线路或账号状态影响）`
        : latestNote,
      platform: actionablePlatform,
      signedIn: authKnown && signedIn,
      offerAccountCheck: Boolean(actionablePlatform && signedIn),
    }
  }

  if (selectedIndex > 0) {
    const topHigher = sourced.slice(0, selectedIndex).find(
      option => !option.vip && !sourceQualityUnavailable(option, true, selected),
    )
    const platformSteppedDown = platform !== null && STEPDOWN_PLATFORMS.has(platform) && (
      (platform === 'douyu' && isDouyuQualitySteppedDown(sourced, selected))
      || (platform === 'bilibili' && Number(selected) > 0 && Number(selected) < 10000)
    )
    if (topHigher && platformSteppedDown) {
      const safeActual = safeInlineLabel(actualLabel, '当前清晰度')
      const safeTop = safeInlineLabel(topHigher.label, '最高画质')
      if (!authKnown) {
        if (!resolvedStepDown) return null
        return {
          message: `当前实际为「${safeActual}」，低于该直播间最高档位（${safeTop}）`,
          platform: null,
          signedIn: false,
          offerAccountCheck: false,
        }
      }
      if (signedIn && resolvedStepDown) {
        return {
          message: `当前实际为「${safeActual}」，低于该直播间最高档位（${safeTop}）；可能受直播间画质限制、线路策略或账号状态影响`,
          platform,
          signedIn: true,
          offerAccountCheck: true,
        }
      }
      // Require explicit auto-resolve step-down or active login offer so voluntary lower-tier picks never false-alarm.
      if (!signedIn && (loginOffer === platform || resolvedStepDown)) {
        return {
          message: `当前实际为「${safeActual}」，登录后可尝试更高画质（如 ${safeTop}）`,
          platform,
          signedIn: false,
          offerAccountCheck: false,
        }
      }
    }
  }

  return null
}

function useSides(): Side[] {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const loader = useOptionalSourceLoader()
  const [switchMismatches, setSwitchMismatches] = useState<Record<SourceRole, SwitchMismatch | null>>({
    official: null,
    commentary: null,
  })
  // Per-platform auth overrides verified after login/logout/account events with epoch guards,
  // preventing stale pre-event shared reads while accurately reflecting multi-account changes.
  const [verifiedAuth, setVerifiedAuth] = useState<Partial<Record<LoginPlatform, 'pending' | 'signed-in' | 'signed-out'>>>({})
  const authEpochs = useRef<Partial<Record<LoginPlatform, number>>>({})
  const inFlightEpochs = useRef<Partial<Record<LoginPlatform, number>>>({})
  const unconfirmedAuthRef = useRef<Set<LoginPlatform>>(new Set())
  const retryAfterFailureRef = useRef<Set<LoginPlatform>>(new Set())
  const revalidateRef = useRef<((targets: readonly LoginPlatform[], invalidateFirst: boolean) => void) | null>(null)
  const switchOpSeq = useRef<Record<SourceRole, number>>({ official: 0, commentary: 0 })
  const loaderRef = useRef(loader)
  loaderRef.current = loader

  useEffect(() => {
    let active = true
    const ALL_PLATFORMS: readonly LoginPlatform[] = ['douyu', 'youtube', 'twitch', 'bilibili', 'huya', 'douyin']
    const revalidate = (targets: readonly LoginPlatform[], invalidateFirst: boolean): void => {
      if (!active || targets.length === 0) return
      const snapshotEpochs = new Map<LoginPlatform, number>()
      for (const platform of targets) {
        const nextEpoch = (authEpochs.current[platform] ?? 0) + 1
        authEpochs.current[platform] = nextEpoch
        inFlightEpochs.current[platform] = nextEpoch
        unconfirmedAuthRef.current.add(platform)
        snapshotEpochs.set(platform, nextEpoch)
      }
      // On logout or account switch, immediately invalidate any stale pre-event signed-in state until verified.
      if (invalidateFirst) {
        setVerifiedAuth((previous) => {
          let changed = false
          const next = { ...previous }
          for (const platform of targets) {
            if (next[platform] !== 'pending') {
              next[platform] = 'pending'
              changed = true
            }
          }
          return changed ? next : previous
        })
      }
      void apiClient.loginStatus().then((result) => {
        const value = result.ok ? (result.value as Partial<LoginStatus> | undefined) : undefined
        const resolved = new Map<LoginPlatform, 'signed-in' | 'signed-out'>()
        const toRetry: LoginPlatform[] = []
        for (const [platform, epoch] of snapshotEpochs) {
          if (inFlightEpochs.current[platform] === epoch) delete inFlightEpochs.current[platform]
          if (authEpochs.current[platform] !== epoch) continue
          if (value && Object.hasOwn(value, platform)) {
            unconfirmedAuthRef.current.delete(platform)
            retryAfterFailureRef.current.delete(platform)
            resolved.set(platform, value[platform]?.loggedIn ? 'signed-in' : 'signed-out')
          } else if (unconfirmedAuthRef.current.has(platform) && retryAfterFailureRef.current.has(platform)) {
            retryAfterFailureRef.current.delete(platform)
            toRetry.push(platform)
          }
        }
        if (!active) return
        if (resolved.size > 0) {
          setVerifiedAuth((previous) => {
            let changed = false
            const next = { ...previous }
            for (const [platform, nextState] of resolved) {
              if (next[platform] !== nextState) {
                next[platform] = nextState
                changed = true
              }
            }
            return changed ? next : previous
          })
        }
        if (toRetry.length > 0) revalidate(toRetry, false)
      }).catch(() => {
        const toRetry: LoginPlatform[] = []
        for (const [platform, epoch] of snapshotEpochs) {
          if (inFlightEpochs.current[platform] === epoch) delete inFlightEpochs.current[platform]
          if (authEpochs.current[platform] !== epoch) continue
          if (unconfirmedAuthRef.current.has(platform) && retryAfterFailureRef.current.has(platform)) {
            retryAfterFailureRef.current.delete(platform)
            toRetry.push(platform)
          }
        }
        if (active && toRetry.length > 0) revalidate(toRetry, false)
      })
    }
    revalidateRef.current = revalidate
    const releaseLogin = subscribeLoginStateChanged(({ platforms, action }) => {
      const targets = platforms ? platforms.filter(isLoginPlatformKey) : ALL_PLATFORMS
      revalidate(targets, action === 'logout' || action === 'account')
    })
    let activeEmbedded = false
    let embeddedPlatform: LoginPlatform | null = null
    const releaseEmbedded = apiClient.subscribeEmbeddedLogin((embedded) => {
      const isLoginSession = Boolean(embedded && embedded.purpose === 'login')
      if (isLoginSession && embedded && isLoginPlatformKey(embedded.platform)) {
        embeddedPlatform = embedded.platform
      }
      if (activeEmbedded && !isLoginSession) {
        const targets = embeddedPlatform ? [embeddedPlatform] : ALL_PLATFORMS
        embeddedPlatform = null
        revalidate(targets, false)
      }
      activeEmbedded = isLoginSession
    })
    const releaseDouyu = apiClient.subscribeDouyuAccounts((douyuSnapshot) => {
      const activeAccount = douyuSnapshot.activeAccountId
        ? douyuSnapshot.accounts.find((account) => account.id === douyuSnapshot.activeAccountId)
        : douyuSnapshot.accounts.find((account) => account.active)
      revalidate(['douyu'], !activeAccount?.login?.loggedIn)
    })
    return () => {
      active = false
      revalidateRef.current = null
      releaseLogin()
      releaseEmbedded()
      releaseDouyu()
    }
  }, [])

  useEffect(() => {
    for (const role of SOURCE_ROLES) {
      if (loader?.state[role].busy || snapshot.media[role].status === 'empty') {
        switchOpSeq.current[role] += 1
      }
    }
    setSwitchMismatches((previous) => {
      let changed = false
      const next = { ...previous }
      for (const role of SOURCE_ROLES) {
        const entry = previous[role]
        if (!entry) continue
        const media = snapshot.media[role]
        if (
          loader?.state[role].busy
          || media.status === 'empty'
          || !media.descriptor
          || media.descriptor.url !== entry.sourceUrl
          || media.descriptor.sourceQuality !== entry.actualQuality
        ) {
          next[role] = null
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [
    loader?.state.official.busy,
    loader?.state.commentary.busy,
    snapshot.media.official.status,
    snapshot.media.official.descriptor?.url,
    snapshot.media.official.descriptor?.sourceQuality,
    snapshot.media.commentary.status,
    snapshot.media.commentary.descriptor?.url,
    snapshot.media.commentary.descriptor?.sourceQuality,
  ])

  const requestSourceQuality = useCallback((role: SourceRole, option: SourceQualityOption) => {
    const startDescriptor = session.snapshot.media[role].descriptor
    if (!startDescriptor) return
    const startRevision = session.sourceRevision(role)
    const startUrl = startDescriptor.url
    const startInput = startDescriptor.input
    const startPlatform = startDescriptor.platform
    const startSourceRoom = startDescriptor.sourceRoom
    const opSeq = ++switchOpSeq.current[role]
    const busyKeys = new Set<string>([`${startRevision}:${startUrl}`])
    const unsubscribe = session.subscribe((next) => {
      if (next.qualityBusy[role] && next.media[role].descriptor?.url) {
        busyKeys.add(`${session.sourceRevision(role)}:${next.media[role].descriptor.url}`)
      }
    })
    setSwitchMismatches((previous) => (previous[role] ? { ...previous, [role]: null } : previous))
    void session.changeSourceQuality(role, option.id).finally(() => {
      unsubscribe()
    }).then(() => {
      if (opSeq !== switchOpSeq.current[role] || loaderRef.current?.state[role].busy) return
      const latest = typeof session.flush === 'function' ? session.flush() : session.snapshot
      const current = latest.media[role]
      const currentDescriptor = current.descriptor
      if (!currentDescriptor || current.status === 'empty') return
      const currentKey = `${session.sourceRevision(role)}:${currentDescriptor.url}`
      // Ignore stale switch completions if replaced or remounted (even with the same URL) outside qualityBusy.
      if (
        currentDescriptor.input !== startInput
        || currentDescriptor.platform !== startPlatform
        || currentDescriptor.sourceRoom !== startSourceRoom
        || !busyKeys.has(currentKey)
      ) {
        return
      }
      const actualQuality = currentDescriptor.sourceQuality ?? ''
      if (actualQuality && actualQuality !== option.id) {
        setSwitchMismatches((previous) => ({
          ...previous,
          [role]: {
            requestedId: option.id,
            requestedLabel: option.label,
            actualQuality,
            sourceUrl: currentDescriptor.url,
          },
        }))
      } else if (session.sourceRevision(role) !== startRevision) {
        setSwitchMismatches((previous) => (previous[role] ? { ...previous, [role]: null } : previous))
      }
    })
  }, [session])

  const needsLoginStatus = SOURCE_ROLES.some((role) => {
    const descriptor = snapshot.media[role].descriptor
    return Boolean(
      descriptor?.sourceQualities?.length
      && (
        (isLoginPlatformKey(descriptor.platform) && STREAM_AUTH_PLATFORMS.has(descriptor.platform))
        || descriptor.sourceQualities.some((option) => option.requiresLogin)
      ),
    )
  })
  const loginStatus = useLoginStatus(needsLoginStatus)
  const lastLoginStatusRef = useRef<LoginStatus | null>(loginStatus)
  useEffect(() => {
    if (loginStatus === lastLoginStatusRef.current) return
    lastLoginStatusRef.current = loginStatus
    if (!loginStatus || unconfirmedAuthRef.current.size === 0) return
    const readyToRetry: LoginPlatform[] = []
    for (const platform of unconfirmedAuthRef.current) {
      if (!Object.hasOwn(loginStatus, platform)) continue
      const currentEpoch = authEpochs.current[platform] ?? 0
      if (inFlightEpochs.current[platform] === currentEpoch) {
        retryAfterFailureRef.current.add(platform)
      } else {
        readyToRetry.push(platform)
      }
    }
    if (readyToRetry.length > 0) revalidateRef.current?.(readyToRetry, false)
  }, [loginStatus])

  const retryPendingAuth = useCallback((platform: LoginPlatform) => {
    if (!unconfirmedAuthRef.current.has(platform)) return
    const currentEpoch = authEpochs.current[platform] ?? 0
    if (inFlightEpochs.current[platform] === currentEpoch) return
    revalidateRef.current?.([platform], false)
  }, [])
  const order: SourceRole[] = [snapshot.mainRole, ...SOURCE_ROLES.filter((role) => role !== snapshot.mainRole)]
  return order.flatMap((role): Side[] => {
    const state = snapshot.media[role]
    if (state.status === 'empty') return []
    const descriptor = state.descriptor
    const load = loader?.state[role]
    const sourced = descriptor?.sourceQualities ?? []
    if (sourced.length > 0) {
      const selected = descriptor?.sourceQuality ?? ''
      const platform = descriptor?.platform
      const matchingDowngrade = load?.qualityDowngrade
        && descriptor
        && load.qualityDowngrade.sourceUrl === descriptor.url
        && load.qualityDowngrade.sourceQuality === descriptor.sourceQuality
        ? load.qualityDowngrade
        : null
      const hasPlatformStatus = Boolean(
        platform && isLoginPlatformKey(platform) && loginStatus && Object.hasOwn(loginStatus, platform),
      )
      const verified = platform && isLoginPlatformKey(platform) ? verifiedAuth[platform] : undefined
      const downgradeAuth = matchingDowngrade?.authState
      // Epoch-verified auth after login/logout/account events supersedes shared cache so stale pre-logout reads never leak through.
      const authKnown = verified === 'pending'
        ? false
        : verified === 'signed-in' || verified === 'signed-out'
          ? true
          : hasPlatformStatus || downgradeAuth === 'signed-in' || downgradeAuth === 'signed-out'
      const signedIn = verified === 'pending'
        ? false
        : verified === 'signed-in'
          ? true
          : verified === 'signed-out'
            ? false
            : hasPlatformStatus && isLoginPlatformKey(platform)
              ? Boolean(loginStatus?.[platform]?.loggedIn)
              : downgradeAuth === 'signed-in'
      const selectedOption = sourced.find((option) => option.id === selected)
      const activeCodecTags = activeCodecTagsFor(selectedOption, descriptor)
      const mismatch = switchMismatches[role]
      const activeMismatch = mismatch
        && descriptor
        && mismatch.sourceUrl === descriptor.url
        && mismatch.actualQuality === selected
        ? { id: mismatch.requestedId, label: mismatch.requestedLabel }
        : null
      const downgrade = deriveQualityDowngradeNotice({
        descriptor,
        notes: descriptor?.sourceNotes !== undefined
          ? descriptor.sourceNotes
          : (matchingDowngrade || (load?.notes.length && !load.busy) ? load?.notes : []),
        bufferNotice: snapshot.buffers[role]?.notice,
        signedIn,
        authKnown,
        loginOffer: load?.login ?? null,
        resolvedStepDown: Boolean(matchingDowngrade?.steppedDown),
        requestedQuality: activeMismatch,
      })

      const labelCounts = new Map<string, number>()
      for (const option of sourced) {
        const normalized = normalizeAccessibleName(option.label)
        labelCounts.set(normalized, (labelCounts.get(normalized) ?? 0) + 1)
      }

      const onRetryAuth = platform && isLoginPlatformKey(platform)
        ? () => retryPendingAuth(platform)
        : undefined

      if (sourced.length === 1) {
        const only = sourced[0]!
        const vip = showQualityVipBadge(only)
        const codecTags = qualityCodecTags(only, descriptor ?? undefined)
        return [{
          role,
          busy: snapshot.qualityBusy[role],
          current: only.label,
          activeCodecTags,
          hint: '当前直播间仅提供此画质',
          downgrade,
          onRetryAuth,
          choices: [{ key: only.id, label: only.label, on: true, disabled: true, ...(vip ? { vip: true } : {}), codecTags, pick: () => {} }],
        }]
      }
      const rawChoices = sourced.map((option) => {
        const isCurrent = option.id === selected
        const disambiguate = (labelCounts.get(normalizeAccessibleName(option.label)) ?? 0) > 1
        const vip = showQualityVipBadge(option)
        const badge = sourceQualityUnavailable(option, signedIn, selected)
        const codecTags = qualityCodecTags(
          option,
          isCurrent && descriptor ? descriptor : undefined,
          { disambiguate },
        )
        const baseAriaLabel = disambiguate
          ? [option.label, ...(vip ? ['VIP'] : []), ...codecTags].join(' ')
          : undefined
        return {
          key: option.id,
          label: option.label,
          on: isCurrent,
          ...(vip ? { vip: true } : {}),
          ...(badge ? { disabled: true, badge } : {}),
          ...(codecTags.length > 0 ? { codecTags } : {}),
          ...(disambiguate ? { disambiguateLabel: true } : {}),
          ...(baseAriaLabel ? { ariaLabel: baseAriaLabel } : {}),
          pick: () => { if (!badge) requestSourceQuality(role, option) },
        }
      })

      // Guarantee globally unique accessible names using W3C whitespace normalization across all items.
      const usedNames = new Set<string>()
      for (const choice of rawChoices) {
        if (!choice.ariaLabel) {
          const effective = [choice.label, ...(choice.vip ? ['VIP'] : []), ...(choice.badge ? [choice.badge] : [])].join(' ')
          usedNames.add(normalizeAccessibleName(effective))
        }
      }
      const ariaNameTotals = new Map<string, number>()
      for (const choice of rawChoices) {
        if (choice.ariaLabel) {
          const key = normalizeAccessibleName(choice.ariaLabel)
          ariaNameTotals.set(key, (ariaNameTotals.get(key) ?? 0) + 1)
        }
      }
      const choices: Choice[] = rawChoices.map((choice) => {
        if (!choice.ariaLabel) return choice
        const base = normalizeAccessibleName(choice.ariaLabel)
        if ((ariaNameTotals.get(base) ?? 0) === 1 && !usedNames.has(base)) {
          usedNames.add(base)
          return { ...choice, ariaLabel: base }
        }
        let suffix = 1
        while (usedNames.has(normalizeAccessibleName(`${base} #${suffix}`))) suffix += 1
        const unique = `${base} #${suffix}`
        usedNames.add(normalizeAccessibleName(unique))
        return { ...choice, ariaLabel: unique }
      })

      return [{
        role,
        busy: snapshot.qualityBusy[role],
        current: selectedOption?.label ?? '清晰度',
        activeCodecTags,
        downgrade,
        onRetryAuth,
        choices,
      }]
    }
    if (state.quality.length > 2) {
      return [{
        role,
        busy: false,
        current: activeQualityLabel(state.quality, state.level, state.autoLevel),
        activeCodecTags: activeCodecTagsFor(undefined, descriptor),
        downgrade: null,
        choices: state.quality.map((option) => ({
          key: String(option.level), label: option.label, on: option.level === state.level,
          pick: () => session.engine.setLevel(role, option.level),
        })),
      }]
    }
    return []
  })
}

/** One button per loaded side, main picture first, each opening only its own levels. */
export function QualityMenu(): React.ReactNode {
  const { mainRole } = useSessionSnapshot()
  const sides = useSides()
  if (sides.length === 0) return null
  return (
    <div className="quality-pair">
      {sides.map((side) => <SideQuality key={side.role} side={side} main={side.role === mainRole} />)}
    </div>
  )
}

function SideQuality({ side, main }: { side: Side; main: boolean }): React.ReactNode {
  const menu = usePopover()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const prevOpenRef = useRef(false)
  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = menu.popover.open
    if (!wasOpen && menu.popover.open) side.onRetryAuth?.()
  }, [menu.popover.open, side])
  const loader = useOptionalSourceLoader()
  const load = loader?.state[side.role]
  const canActOnAccount = Boolean(loader && !side.busy && !load?.problem && !load?.busy && !load?.loggingIn)
  const loginPlatform = canActOnAccount ? (load?.login ?? null) : null
  const label = `${ROLE_LABEL[side.role]}清晰度`
  const buttonTitle = [
    `${label}${main ? '（主画面）' : ''}`,
    side.activeCodecTags.length > 0 ? side.activeCodecTags.join(' / ') : null,
    side.downgrade ? side.downgrade.message : null,
  ].filter(Boolean).join(' · ')

  const downgradePlatform = side.downgrade?.platform ?? null
  const prepareQualityImport = (platform: LoginPlatform) => {
    const reload = loader?.captureImportReload?.(side.role, platform)
    menu.close()
    return {
      onImported: reload,
      onClose: () => {
        queueMicrotask(() => {
          if (triggerRef.current?.isConnected) triggerRef.current.focus()
        })
      },
    }
  }

  return (
    <div className="quality-control" data-role={side.role}>
      <button
        ref={triggerRef}
        type="button"
        className="quality-btn"
        data-main={main || undefined}
        data-downgraded={side.downgrade ? 'true' : undefined}
        {...menu.trigger}
        aria-label={label}
        title={buttonTitle}
      >
        <span className="quality-side-name">{ROLE_LABEL[side.role]}</span>
        <span className="num">{side.busy ? '切换中' : side.current}</span>
      </button>
      <Popover {...menu.popover} className="quality-menu" label={label}>
        <p className="menu-heading">{label}</p>
        <p className="quality-hint">
          当前实际：{side.current}
          {side.activeCodecTags.length > 0 ? ` · ${side.activeCodecTags.join(' / ')}` : ''}
        </p>
        {side.choices.map((choice) => {
          const titleDetails = [
            ...(choice.vip ? ['VIP'] : []),
            ...(choice.codecTags ?? []),
          ]
          const itemTitle = titleDetails.length ? `${choice.label}（${titleDetails.join(' / ')}）` : undefined
          return (
            <button
              type="button"
              key={choice.key}
              role="menuitemradio"
              aria-checked={choice.on}
              aria-label={choice.ariaLabel}
              title={itemTitle}
              className={`menu-item quality-item${choice.on ? ' is-on' : ''}`}
              disabled={side.busy || choice.disabled}
              onClick={() => { if (side.busy || choice.disabled) return; choice.pick(); menu.close() }}
            >
              <span className="quality-label">
                <span>{choice.label}</span>
                {choice.vip && <span className="quality-vip">VIP</span>}
              </span>
              {choice.badge ? (
                <span className="quality-tag">{choice.badge}</span>
              ) : choice.codecTags && choice.codecTags.length > 0 ? (
                <span className="quality-tag" aria-hidden={choice.disambiguateLabel ? undefined : true}>
                  {choice.codecTags.join(' · ')}
                </span>
              ) : null}
            </button>
          )
        })}
        {side.hint && <p className="quality-hint">{side.hint}</p>}
        {side.downgrade ? (
          <>
            <div className="menu-rule" />
            <p className="quality-hint note-warn" role="status">{side.downgrade.message}</p>
            {canActOnAccount && loader && downgradePlatform && (
              side.downgrade.offerAccountCheck ? (
                <div className="row-end quality-login-actions" style={{ padding: '2px 6px 4px' }}>
                  {loader.openSettings && (
                    <button
                      type="button"
                      className="btn-quiet small"
                      onClick={() => { menu.close(); loader.openSettings?.({ section: 'accounts', account: downgradePlatform }) }}
                    >
                      检查账号
                    </button>
                  )}
                  <BrowserImportButton
                    platform={downgradePlatform}
                    prepareImport={() => prepareQualityImport(downgradePlatform)}
                    hideWhenUnavailable
                  />
                  <button
                    type="button"
                    className="btn-solid small"
                    onClick={() => { menu.close(); void loader.login(side.role, downgradePlatform) }}
                  >
                    重新登录{spaced(LOGIN_LABEL[downgradePlatform])}
                  </button>
                </div>
              ) : (
                <div className="row-end quality-login-actions" style={{ padding: '2px 6px 4px' }}>
                  <BrowserImportButton
                    platform={downgradePlatform}
                    prepareImport={() => prepareQualityImport(downgradePlatform)}
                    hideWhenUnavailable
                  />
                  <button
                    type="button"
                    className="btn-solid small"
                    onClick={() => { menu.close(); void loader.login(side.role, downgradePlatform) }}
                  >
                    登录{spaced(LOGIN_LABEL[downgradePlatform])}
                  </button>
                </div>
              )
            )}
          </>
        ) : loginPlatform && loader && (
          <>
            <div className="menu-rule" />
            <div className="quality-login-row">
              <span className="menu-meta">{loginPlatform === 'twitch' ? '登录后可获取最高清画质' : '登录后可尝试原画'}</span>
              <span className="row-end quality-login-actions">
                <BrowserImportButton
                  platform={loginPlatform}
                  prepareImport={() => prepareQualityImport(loginPlatform)}
                  hideWhenUnavailable
                />
                <button type="button" className="btn-solid small" onClick={() => { menu.close(); void loader.login(side.role, loginPlatform) }}>
                  {loginPlatform === 'twitch' ? '登录 Twitch' : `登录${spaced(LOGIN_LABEL[loginPlatform])}`}
                </button>
              </span>
            </div>
          </>
        )}
      </Popover>
    </div>
  )
}
