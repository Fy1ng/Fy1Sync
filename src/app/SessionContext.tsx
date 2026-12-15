/**
 * React's view of the session.
 *
 * `useSyncExternalStore` is the right primitive here rather than state-in-a-provider:
 * the session already is an external store with a `subscribe`/`getSnapshot` pair, and
 * it emits changes from media events that React did not initiate. Using the official
 * hook means a change arriving mid-render is torn-read safe, which a `useEffect` +
 * `setState` bridge would not be.
 */

import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { Session, type SessionSnapshot } from './session'

const SessionContext = createContext<Session | null>(null)

export function SessionProvider({
  session,
  children,
}: {
  session: Session
  children: ReactNode
}): ReactNode {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
}

export function useOptionalSession(): Session | null {
  return useContext(SessionContext)
}

export function useSession(): Session {
  const session = useContext(SessionContext)
  if (!session) throw new Error('useSession 必须在 SessionProvider 内使用')
  return session
}

export function useSessionSnapshot(): SessionSnapshot {
  const session = useSession()
  return useSyncExternalStore(
    (onChange) => session.subscribe(() => onChange()),
    () => session.snapshot,
    () => session.snapshot,
  )
}

/**
 * Subscribe to a derived slice of the session snapshot. Re-renders only when `equals`
 * reports that the selected slice actually changed, isolating hot components (such as
 * the danmaku stage) from high-frequency playback progress and buffer ticks.
 */
export function useSessionSelector<T>(
  selector: (snapshot: SessionSnapshot) => T,
  equals: (a: T, b: T) => boolean = Object.is,
): T {
  const session = useSession()
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalsRef = useRef(equals)
  equalsRef.current = equals
  const cacheRef = useRef<{
    session: Session
    snapshot: SessionSnapshot
    selector: (snapshot: SessionSnapshot) => T
    value: T
  } | null>(null)

  const subscribe = useCallback((onChange: () => void) => session.subscribe(() => onChange()), [session])
  const getSnapshot = useCallback((): T => {
    const nextSnapshot = session.snapshot
    const currentSelector = selectorRef.current
    const cached = cacheRef.current
    if (
      cached
      && cached.session === session
      && cached.selector === currentSelector
      && Object.is(cached.snapshot, nextSnapshot)
    ) {
      return cached.value
    }
    const nextValue = currentSelector(nextSnapshot)
    if (cached && cached.session === session && equalsRef.current(cached.value, nextValue)) {
      cacheRef.current = { session, snapshot: nextSnapshot, selector: currentSelector, value: cached.value }
      return cached.value
    }
    cacheRef.current = { session, snapshot: nextSnapshot, selector: currentSelector, value: nextValue }
    return nextValue
  }, [session])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
