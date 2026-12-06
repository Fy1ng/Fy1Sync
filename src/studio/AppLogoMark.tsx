/**
 * Inline vector version of the master Fy1Sync application logo (matching
 * `scripts/make-icon-source.mjs` / `packaging/icon.png`) for crisp rendering
 * inside custom desktop title bars at any display scale factor.
 */

import { useId } from 'react'

const OUTER_SQUIRCLE =
  'M512,64 C948.71,64 960,75.29 960,512 C960,948.71 948.71,960 512,960 C75.29,960 64,948.71 64,512 C64,75.29 75.29,64 512,64 Z'

const RIM_SQUIRCLE =
  'M512,80 C933.11,80 944,90.89 944,512 C944,933.11 933.11,944 512,944 C90.89,944 80,933.11 80,512 C80,90.89 90.89,80 512,80 Z'

export function AppLogoMark({ className }: { className?: string }): React.ReactNode {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const bgId = `fy1-logo-bg-${uid}`
  const rimId = `fy1-logo-rim-${uid}`
  const sheenId = `fy1-logo-sheen-${uid}`
  const glowId = `fy1-logo-glow-${uid}`
  const chalkId = `fy1-logo-chalk-${uid}`
  const lockId = `fy1-logo-lock-${uid}`

  return (
    <svg
      className={className}
      viewBox="56 56 912 912"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1c1c22" />
          <stop offset="44%" stopColor="#121216" />
          <stop offset="100%" stopColor="#0b0b0e" />
        </linearGradient>
        <linearGradient id={rimId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#52525e" />
          <stop offset="38%" stopColor="#33333d" />
          <stop offset="100%" stopColor="#282831" />
        </linearGradient>
        <radialGradient id={sheenId} cx="48%" cy="4%" r="72%">
          <stop offset="0%" stopColor="#f3f0ea" stopOpacity="0.085" />
          <stop offset="100%" stopColor="#f3f0ea" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={glowId} cx="30%" cy="52%" r="54%">
          <stop offset="0%" stopColor="#6fd3a8" stopOpacity="0.15" />
          <stop offset="100%" stopColor="#6fd3a8" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={chalkId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#fbf9f5" />
          <stop offset="100%" stopColor="#e8e3d9" />
        </linearGradient>
        <linearGradient id={lockId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#86e7be" />
          <stop offset="100%" stopColor="#58c295" />
        </linearGradient>
      </defs>
      <path d={OUTER_SQUIRCLE} fill={`url(#${bgId})`} />
      <path d={OUTER_SQUIRCLE} fill={`url(#${sheenId})`} />
      <path d={OUTER_SQUIRCLE} fill={`url(#${glowId})`} />
      <path d={RIM_SQUIRCLE} fill="none" stroke={`url(#${rimId})`} strokeWidth="32" />
      <g transform="translate(509,518) skewX(-10) translate(-512,-512)">
        <rect x="228" y="244" width="136" height="536" rx="24" fill={`url(#${lockId})`} />
        <rect x="432" y="244" width="360" height="160" rx="24" fill={`url(#${chalkId})`} />
        <rect x="432" y="472" width="262" height="160" rx="24" fill={`url(#${chalkId})`} />
      </g>
    </svg>
  )
}
