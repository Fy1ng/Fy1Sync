import { StrictMode, Suspense, lazy, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { Session } from './app/session'
import { SessionProvider } from './app/SessionContext'
import { SECONDARY_POPOUT_PATH, SECONDARY_POPOUT_READY_EVENT, SECONDARY_POPOUT_ROOT_ID } from './studio/SecondaryPopout'
import { Studio } from './studio/Studio'
import { StartWindow } from './studio/StartWindow'
import { TitleBar } from './studio/TitleBar'
import { TooltipLayer } from './studio/TooltipLayer'
import './studio/titlebar.css'

const PipPage = lazy(() => import('./studio/pip/PipPage'))

function SecondaryPopoutBootstrap(): React.ReactNode {
  useEffect(() => {
    let openerAlive = false
    try {
      if (window.opener && !window.opener.closed) {
        openerAlive = true
        window.opener.dispatchEvent(new Event(SECONDARY_POPOUT_READY_EVENT))
      }
    } catch {
      openerAlive = false
    }
    if (!openerAlive) {
      try { window.close() } catch { /* Ignore close errors on orphaned windows. */ }
      return
    }
    const timer = window.setTimeout(() => {
      if (!document.getElementById(SECONDARY_POPOUT_ROOT_ID)) {
        try { window.close() } catch { /* Ignore close errors on unclaimed popouts. */ }
      }
    }, 3_000)
    return () => window.clearTimeout(timer)
  }, [])
  return null
}

/** The session outlives every render, so it is created once, and only for pages that use it. */
let session: Session | null = null
function sharedSession(): Session {
  session ??= new Session()
  return session
}

function App(): React.ReactNode {
  const pathname = window.location.pathname.replace(/\/+$/, '')
  if (pathname === '/pip') {
    return (
      <>
        <Suspense fallback={null}>
          <PipPage />
        </Suspense>
        <TooltipLayer />
      </>
    )
  }
  if (pathname === SECONDARY_POPOUT_PATH) {
    // The parent Studio/Player window renders directly into this window via a same-origin portal.
    return <SecondaryPopoutBootstrap />
  }
  if (pathname === '/start') {
    return (
      <SessionProvider session={sharedSession()}>
        <TitleBar detail="开始菜单" />
        <StartWindow />
        <TooltipLayer />
      </SessionProvider>
    )
  }
  if (pathname === '/player') {
    return (
      <SessionProvider session={sharedSession()}>
        <TitleBar detail="播放画面" />
        <Studio windowMode="split" />
        <TooltipLayer />
      </SessionProvider>
    )
  }
  return (
    <SessionProvider session={sharedSession()}>
      <TitleBar />
      <Studio />
      <TooltipLayer />
    </SessionProvider>
  )
}

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
