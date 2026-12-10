import { useEffect, useRef } from 'react'
import { ErrorText } from '../ui/ErrorDetails'
import { BilibiliEmotePicker, type EmotePopoverControl } from './BilibiliEmotePicker'
import { DanmakuColorPicker, danmakuInputTextStyle, type ColorPopoverControl } from './DanmakuColorPicker'
import { BrowserImportButton } from './login/BrowserLoginImport'
import { usePlatformComposer } from './platformComposerContext'

/** Independent Bilibili composer wired to Studio's PlatformComposerProvider. */
export function PlatformComposer({ onLogin }: { onLogin: () => void }): React.ReactNode {
  const composer = usePlatformComposer()
  const box = useRef<HTMLTextAreaElement | null>(null)
  const composing = useRef(false)
  const emoteControl = useRef<EmotePopoverControl | null>(null)
  const colorControl = useRef<ColorPopoverControl | null>(null)

  useEffect(() => {
    if (!composer || composer.focusRequest === 0) return
    const node = box.current
    if (!node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [composer?.focusRequest])

  if (!composer || !composer.room) return null
  const { account, accountFailure, connected, canEdit, maxLength, draft, draftLength, draftProblem, canSendDraft, remaining, replyTarget, pending } = composer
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
      className="say has-emote has-color"
      aria-label="哔哩哔哩弹幕发送"
      onKeyDown={event => {
        if (event.repeat && (event.key === 'Enter' || (event.key === ' ' && (event.target as HTMLElement | null)?.tagName === 'BUTTON'))) {
          event.preventDefault()
        }
      }}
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
        style={danmakuInputTextStyle('bilibili', composer.selectedColor, composer.selectedColorHex)}
        placeholder={replyTarget ? `回复 @${replyTarget.username}` : '弹幕内容'}
        onFocus={() => { void composer.refresh() }}
        onChange={event => composer.setDraft(event.target.value)}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            if (colorControl.current?.isOpen()) {
              event.preventDefault()
              event.stopPropagation()
              colorControl.current.close()
              return
            }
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
      <DanmakuColorPicker
        platform="bilibili"
        room={composer.room}
        canLoad={connected && account?.loggedIn === true}
        canSelect={canEdit}
        selectedColor={composer.selectedColor}
        selectedColorHex={composer.selectedColorHex}
        palette={composer.colorPalette}
        loading={composer.colorLoading}
        saving={composer.colorSaving}
        error={composer.colorError}
        controlRef={colorControl}
        onLoadPalette={composer.loadColorPalette}
        onSelectColor={composer.selectColor}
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
        title={remaining > 0 ? `发言冷却中，请在 ${remaining} 秒后发送` : undefined}
        onKeyDown={event => {
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
        }}
      >
        {remaining > 0 ? `${remaining}s` : '发送'}
      </button>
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
    </form>
  )
}
