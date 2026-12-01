/**
 * 清晰度, in the dock's right corner where players keep it: one button per side, each showing
 * that side's current level, so either can be changed without swapping pictures.
 *
 * Two kinds of choice end up here. A resolver quality (`sourceQualities`) restarts the
 * acquisition, so it is busy until the new stream plays; an HLS level only tells hls.js
 * which rendition to fetch next.
 */

import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { SOURCE_ROLES, type SourceRole } from '../core/types'
import { sourceQualityUnavailable } from '../media/quality'
import { Popover, usePopover } from './kit'
import { isLoginPlatformKey, useLoginStatus } from './login/status'
import { LOGIN_LABEL, ROLE_LABEL, spaced, useOptionalSourceLoader } from './sources'

interface Choice { key: string; label: string; on: boolean; disabled?: boolean; badge?: string; pick: () => void }
interface Side { role: SourceRole; busy: boolean; choices: Choice[]; current: string; hint?: string }

function useSides(): Side[] {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const needsLoginStatus = SOURCE_ROLES.some((role) =>
    snapshot.media[role].descriptor?.sourceQualities?.some((option) => option.requiresLogin))
  const loginStatus = useLoginStatus(needsLoginStatus)
  const order: SourceRole[] = [snapshot.mainRole, ...SOURCE_ROLES.filter((role) => role !== snapshot.mainRole)]
  return order.flatMap((role): Side[] => {
    const state = snapshot.media[role]
    if (state.status === 'empty') return []
    const sourced = state.descriptor?.sourceQualities ?? []
    if (sourced.length > 0) {
      const selected = state.descriptor?.sourceQuality ?? ''
      if (sourced.length === 1) {
        const only = sourced[0]!
        return [{
          role,
          busy: snapshot.qualityBusy[role],
          current: only.label,
          hint: '当前直播间仅提供此画质',
          choices: [{ key: only.id, label: only.label, on: true, disabled: true, pick: () => {} }],
        }]
      }
      const platform = state.descriptor?.platform
      const signedIn = isLoginPlatformKey(platform) && Boolean(loginStatus?.[platform]?.loggedIn)
      return [{
        role,
        busy: snapshot.qualityBusy[role],
        current: sourced.find((option) => option.id === selected)?.label ?? '清晰度',
        choices: sourced.map((option) => {
          const badge = sourceQualityUnavailable(option, signedIn, selected)
          return {
            key: option.id,
            label: option.label,
            on: option.id === selected,
            ...(badge ? { disabled: true, badge } : {}),
            pick: () => { if (!badge) void session.changeSourceQuality(role, option.id) },
          }
        }),
      }]
    }
    if (state.quality.length > 2) {
      return [{
        role,
        busy: false,
        current: state.quality.find((option) => option.level === state.level)?.label ?? '自动',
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
  const loader = useOptionalSourceLoader()
  const load = loader?.state[side.role]
  const loginPlatform = load && !load.problem && !load.busy && !load.loggingIn ? load.login : null
  const label = `${ROLE_LABEL[side.role]}清晰度`
  return (
    <div className="quality-control" data-role={side.role}>
      <button type="button" className="quality-btn" data-main={main || undefined} {...menu.trigger}
        aria-label={label} title={`${label}${main ? '（主画面）' : ''}`}>
        <span className="quality-side-name">{ROLE_LABEL[side.role]}</span>
        <span className="num">{side.busy ? '切换中' : side.current}</span>
      </button>
      <Popover {...menu.popover} className="quality-menu" label={label}>
        <p className="menu-heading">{label}</p>
        {side.choices.map((choice) => (
          <button type="button" key={choice.key} role="menuitemradio" aria-checked={choice.on}
            className={`menu-item quality-item${choice.on ? ' is-on' : ''}`} disabled={side.busy || choice.disabled}
            onClick={() => { if (side.busy || choice.disabled) return; choice.pick(); menu.close() }}>
            <span>{choice.label}</span>
            {choice.badge && <span className="quality-tag">{choice.badge}</span>}
          </button>
        ))}
        {side.hint && <p className="quality-hint">{side.hint}</p>}
        {loginPlatform && loader && (
          <>
            <div className="menu-rule" />
            <div className="quality-login-row">
              <span className="menu-meta">{loginPlatform === 'twitch' ? '登录后可获取最高清画质' : '登录后可尝试原画'}</span>
              <button type="button" className="btn-solid small" onClick={() => { menu.close(); void loader.login(side.role) }}>
                {loginPlatform === 'twitch' ? '登录 Twitch' : `登录${spaced(LOGIN_LABEL[loginPlatform])}`}
              </button>
            </div>
          </>
        )}
      </Popover>
    </div>
  )
}
