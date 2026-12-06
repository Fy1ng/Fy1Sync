/**
 * One send box for the whole studio. The chat drawer types into it, and the menus on a
 * danmaku (over the picture or in the list) use it too: "+1" sends through it and "回复"
 * writes into it, so a reply started over the picture is waiting in the drawer, not in a
 * second box. Nothing here sends on its own: a reply or a filled favorite is a draft.
 */

import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { buildReplyDraft, MessageCompositionError } from '../core/messageComposition'
import { useDanmakuLaunch } from './danmakuLaunch'
import { useStudioComposer, type StudioComposer } from './useStudioComposer'

type Composer = StudioComposer & {
  /** Quote a message as `@user：text` in the send box for the viewer to edit and send. */
  reply: (user: string, text?: string) => void
  /** Put text in the box to be checked and sent by hand, e.g. a saved favorite. */
  fill: (text: string) => void
  /** Ask the currently mounted Douyu textbox to take keyboard focus. */
  requestFocus: () => void
  /** Bumped by `reply`, `fill` and `requestFocus`; the drawer moves focus to the box when it changes. */
  focusRequest: number
}

const ComposerContext = createContext<Composer | null>(null)

export function ComposerProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const session = useSession()
  const { danmaku } = useSessionSnapshot()
  const launch = useDanmakuLaunch()
  const composer = useStudioComposer({ connected: danmaku.connected, room: danmaku.room, launch })
  const [focusRequest, setFocusRequest] = useState(0)
  const { setDraft } = composer
  const douyuRoom = danmaku.room && /^[1-9]\d{0,11}$/.test(danmaku.room) ? danmaku.room : null
  const douyuUid = composer.account?.loggedIn ? composer.account.uid : null
  const douyuAccountId = composer.account?.loggedIn ? composer.account.id : null
  const roomGeneration = danmaku.roomGeneration
  useEffect(() => {
    session.setDouyuSelfAccount(douyuRoom, douyuUid, douyuAccountId)
    return () => { session.setDouyuSelfAccount(null, null, null) }
  }, [session, douyuRoom, douyuUid, douyuAccountId, roomGeneration])
  const reply = useCallback((user: string, quotedText = '') => {
    let nextDraft: string
    try { nextDraft = buildReplyDraft(user, quotedText) } catch (caught) {
      session.notice('warn', caught instanceof MessageCompositionError ? caught.message : '回复对象无效，请检查用户名', caught)
      return
    }
    setDraft(nextDraft)
    setFocusRequest((count) => count + 1)
  }, [setDraft, session])
  const fill = useCallback((text: string) => {
    setDraft(text)
    setFocusRequest((count) => count + 1)
  }, [setDraft])
  const requestFocus = useCallback(() => {
    setFocusRequest((count) => count + 1)
  }, [])
  return <ComposerContext.Provider value={{ ...composer, reply, fill, requestFocus, focusRequest }}>{children}</ComposerContext.Provider>
}

export function useComposer(): Composer {
  const composer = useContext(ComposerContext)
  if (!composer) throw new Error('useComposer outside ComposerProvider')
  return composer
}
