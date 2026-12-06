import { useEffect, useRef } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { BilibiliEmotePicker, type EmotePopoverControl } from './BilibiliEmotePicker'
import { BrowserImportButton } from './login/BrowserLoginImport'
import { usePlatformComposer } from './platformComposerContext'

/** Independent Bilibili composer wired to Studio's PlatformComposerProvider. */
export function PlatformComposer({ onLogin }: { onLogin: () => void }): React.ReactNode {
  const composer = usePlatformComposer()
  const box = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)
  const emoteControl = useRef<EmotePopoverControl | null>(null)

  useEffect(() => {
    if (!composer || composer.focusRequest === 0) return
    const node = box.current
    if (!node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [composer?.focusRequest])

  if (!composer || !composer.room) return null
  const { account, accountFailure, connected, canEdit, maxLength, draft, draftLength, draftProblem, canSendDraft, notice, remaining, replyTarget, pending } = composer
  const missingCsrf = account?.loggedIn === true && account.canSend === false
    && (account.missingCredentialFields?.includes('bili_jct')
      || account.detail?.code === 'bilibili-csrf-missing'
      || account.detail?.code === 'bilibili-credential-mismatch')
  const needsLoginButton = Boolean(account && !missingCsrf && !account.loggedIn
    && account.loginState !== 'unavailable' && account.loginState !== 'authenticating')
  const canSendEmote = canEdit && !pending && remaining === 0

  const insertEmoteText = (emoteText: string): void => {
    const node = box.current
    const start = node?.selectionStart ?? draft.length
    const end = node?.selectionEnd ?? draft.length
    const next = `${draft.slice(0, start)}${emoteText}${draft.slice(end)}`
    composer.setDraft(next)
    const caret = start + emoteText.length
    requestAnimationFrame(() => {
      const target = box.current
      if (!target) return
      target.focus()
      target.setSelectionRange(caret, caret)
    })
  }

  return (
    <form
      className="say has-emote"
      aria-label="哔哩哔哩弹幕发送"
      onSubmit={event => {
        event.preventDefault()
        if (!composing.current) void composer.sendDraft()
      }}
    >
      {replyTarget && (
        <div className="say-reply" role="status">
          <span className="say-reply-label">回复 @{replyTarget.username}</span>
          <button type="button" className="link-btn" aria-label="取消回复" onClick={composer.clearReply}>取消</button>
        </div>
      )}
      <textarea
        ref={box}
        rows={1}
        aria-label="哔哩哔哩弹幕内容"
        value={draft}
        disabled={!canEdit}
        spellCheck={false}
        placeholder={replyTarget ? `回复 @${replyTarget.username}` : '弹幕内容'}
        onFocus={() => { void composer.refresh() }}
        onChange={event => composer.setDraft(event.target.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            if (emoteControl.current?.isOpen()) {
              event.preventDefault()
              event.stopPropagation()
              emoteControl.current.close()
              return
            }
            if (replyTarget) {
              event.preventDefault()
              composer.clearReply()
              return
            }
          }
          if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (!event.repeat) void composer.sendDraft()
        }}
      />
      <BilibiliEmotePicker
        room={composer.room}
        canEdit={canEdit}
        canSendEmote={canSendEmote}
        controlRef={emoteControl}
        onInsertText={insertEmoteText}
        onSendEmote={(unique, emote) => { void composer.sendEmote(unique, emote) }}
      />
      <button
        type="submit"
        className="say-send"
        disabled={!canSendDraft}
        onKeyDown={event => {
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
        }}
      >发送</button>
      <p className="say-meta">
        {account?.loggedIn && (
          <span>
            {account.canSend
              ? `以 ${account.nickname || '当前哔哩哔哩账号'} 发送`
              : `当前哔哩哔哩账号：${account.nickname || '已登录'}`}
          </span>
        )}
        {missingCsrf && <>
          <button type="button" className="link-btn" onClick={onLogin}>重新登录哔哩哔哩</button>
          <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
        </>}
        {needsLoginButton && <>
          <button type="button" className="link-btn" onClick={onLogin}>
            {account?.loginState === 'expired' ? '重新登录哔哩哔哩' : '登录哔哩哔哩'}
          </button>
          <BrowserImportButton platform="bilibili" className="link-btn" hideWhenUnavailable />
        </>}
        <button type="button" className="link-btn" onClick={() => { void composer.refresh(true) }}>刷新账号</button>
        {maxLength !== undefined
          ? <span className="num">{draftLength}/{maxLength}</span>
          : draftLength > 0 && <span className="num">{draftLength} 字</span>}
        {remaining > 0 && <span className="num">{remaining}s</span>}
      </p>
      {draftProblem && <p className="say-note is-warn">{draftProblem}</p>}
      {!canEdit && (
        <p className="say-note">
          {!connected
            ? '弹幕未连接'
            : account && account.loginState !== 'authenticating'
              ? <ErrorText error={accountFailure ?? account.message} message={account.message} />
              : '正在检查账号'}
        </p>
      )}
      {notice && (
        <p className="say-note" data-state={notice.status} role="status">
          {notice.status === 'accepted'
            ? notice.message
            : <ErrorText error={notice.detail ?? notice.diagnostic ?? notice.message} message={notice.message} />}
        </p>
      )}
    </form>
  )
}
