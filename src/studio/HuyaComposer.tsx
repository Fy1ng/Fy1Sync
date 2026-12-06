import { useEffect, useRef } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { BrowserImportButton } from './login/BrowserLoginImport'
import {
  HUYA_MESSAGE_LIMIT,
  useHuyaComposer,
  useHuyaComposerController,
  type HuyaComposerState,
} from './huyaComposerContext'

/** Independent of Douyu accounts, affixes, automation and write preferences. */
export function HuyaComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const shared = useHuyaComposer()
  if (shared && shared.room === room) {
    return <HuyaComposerView composer={shared} onLogin={onLogin} />
  }
  return <StandaloneHuyaComposer room={room} connected={connected} onLogin={onLogin} />
}

function StandaloneHuyaComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const composer = useHuyaComposerController({ room, connected })
  return <HuyaComposerView composer={composer} onLogin={onLogin} />
}

function HuyaComposerView({ composer, onLogin }: { composer: HuyaComposerState; onLogin: () => void }): React.ReactNode {
  const box = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)
  const {
    account, accountFailure, connected, draft, setDraft, notice, remaining,
    editable, normalizedLength, invalid, blocked, needsReloginCookie, refresh, sendDraft, focusRequest,
  } = composer

  useEffect(() => {
    if (focusRequest === 0) return
    const node = box.current
    if (!node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [focusRequest])

  return (
    <form
      className="say"
      aria-label="虎牙弹幕发送"
      onKeyDown={event => {
        // Never allow a held Enter/Space key repeat to re-submit a preserved draft after waiting-user.
        if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
          event.preventDefault()
        }
      }}
      onSubmit={event => { event.preventDefault(); if (!composing.current) void sendDraft() }}
    >
      <textarea
        ref={box}
        rows={1}
        aria-label="虎牙弹幕内容"
        value={draft}
        disabled={!editable}
        spellCheck={false}
        placeholder="弹幕内容"
        onFocus={() => { void refresh(false) }}
        onChange={event => { setDraft(event.target.value) }}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key !== 'Enter') return
          if (event.repeat) { event.preventDefault(); return }
          if (event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          void sendDraft()
        }}
      />
      <button type="submit" className="say-send" disabled={blocked}>发送</button>
      <p className="say-meta">
        {account?.loggedIn && <span>{account.canSend ? `以 ${account.nickname || '当前虎牙账号'} 发送` : `当前虎牙账号：${account.nickname || '已验证'}`}</span>}
        {needsReloginCookie && <>
          <button type="button" className="link-btn" onClick={onLogin}>重新登录虎牙</button>
          <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
        </>}
        {account && !needsReloginCookie && !account.loggedIn && account.loginState !== 'unavailable' && account.loginState !== 'authenticating' && <>
          <button type="button" className="link-btn" onClick={onLogin}>{account.loginState === 'expired' ? '重新登录虎牙' : '登录虎牙'}</button>
          <BrowserImportButton platform="huya" className="link-btn" hideWhenUnavailable />
        </>}
        <button type="button" className="link-btn" onClick={() => { void refresh(true) }}>刷新账号</button>
        <span className="num">{normalizedLength}/{HUYA_MESSAGE_LIMIT}</span>
        {remaining > 0 && <span className="num">{remaining}s</span>}
      </p>
      {invalid && <p className="say-note is-warn">请输入不超过 {HUYA_MESSAGE_LIMIT} 字的单行弹幕</p>}
      {!editable && (
        <p className="say-note">
          {!connected ? '弹幕未连接' : account && account.loginState !== 'authenticating'
            ? <ErrorText error={accountFailure ?? account.message} message={account.message} /> : '正在检查账号'}
        </p>
      )}
      {notice && notice.message && (
        <p className="say-note" data-state={notice.status} role="status">
          {notice.status === 'accepted'
            ? notice.message
            : <ErrorText error={notice.detail ?? notice.diagnostic ?? notice.message} message={notice.message} />}
        </p>
      )}
    </form>
  )
}
