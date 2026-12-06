import { useEffect, useRef } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { BrowserImportButton } from './login/BrowserLoginImport'
import {
  DOUYIN_MESSAGE_LIMIT,
  useDouyinComposer,
  useDouyinComposerController,
  type DouyinComposerState,
} from './douyinComposerContext'

/** Independent of Douyu accounts, affixes, automation and write preferences. */
export function DouyinComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const shared = useDouyinComposer()
  if (shared && shared.room === room) {
    return <DouyinComposerView composer={shared} onLogin={onLogin} />
  }
  return <StandaloneDouyinComposer room={room} connected={connected} onLogin={onLogin} />
}

function StandaloneDouyinComposer({ room, connected, onLogin }: { room: string; connected: boolean; onLogin: () => void }): React.ReactNode {
  const composer = useDouyinComposerController({ room, connected })
  return <DouyinComposerView composer={composer} onLogin={onLogin} />
}

function DouyinComposerView({ composer, onLogin }: { composer: DouyinComposerState; onLogin: () => void }): React.ReactNode {
  const box = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)
  const {
    account, accountFailure, connected, draft, setDraft, remaining,
    editable, invalid, blocked, signingUnavailable, needsSigningLogin, refresh, sendDraft, focusRequest,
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
      aria-label="抖音弹幕发送"
      onKeyDown={event => {
        if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
          event.preventDefault()
        }
      }}
      onSubmit={event => { event.preventDefault(); if (!composing.current) void sendDraft() }}
    >
      <textarea
        ref={box}
        rows={1}
        aria-label="抖音弹幕内容"
        value={draft}
        disabled={!editable}
        spellCheck={false}
        placeholder="弹幕内容"
        onFocus={() => { void refresh() }}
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
      <button
        type="submit"
        className="say-send"
        disabled={blocked}
        title={remaining > 0 ? `发言冷却中，请在 ${remaining} 秒后发送` : undefined}
      >
        {remaining > 0 ? `${remaining}s` : '发送'}
      </button>
      <p className="say-meta">
        {account?.loggedIn && <span>{account.canSend ? `以 ${account.nickname || '当前抖音账号'} 发送` : `当前抖音账号：${account.nickname || '已验证'}`}</span>}
        {signingUnavailable && <button type="button" className="link-btn" onClick={onLogin}>抖音账号设置</button>}
        {needsSigningLogin && <button type="button" className="link-btn" onClick={onLogin}>重新登录抖音</button>}
        {account && !signingUnavailable && !needsSigningLogin && !account.loggedIn && account.loginState !== 'unavailable' && account.loginState !== 'authenticating' && <>
          <button type="button" className="link-btn" onClick={onLogin}>{account?.loggedIn || account?.loginState === 'expired' ? '重新登录抖音' : '登录抖音'}</button>
          <BrowserImportButton platform="douyin" className="link-btn" hideWhenUnavailable />
        </>}
        <button type="button" className="link-btn" onClick={() => { void refresh(true) }}>刷新账号</button>
        <span className="num">{draft.length}/{DOUYIN_MESSAGE_LIMIT}</span>
      </p>
      {invalid && <p className="say-note is-warn">请输入不超过 {DOUYIN_MESSAGE_LIMIT} 字的单行弹幕</p>}
      {!editable && <p className="say-note">{!connected ? '弹幕未连接' : account && account.loginState !== 'authenticating'
        ? <ErrorText error={accountFailure ?? account.message} message={account.message} /> : '正在检查账号'}</p>}
    </form>
  )
}
