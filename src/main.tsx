import { StrictMode, Suspense, lazy, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { Session } from './app/session'
import { SessionProvider } from './app/SessionContext'
import { SECONDARY_POPOUT_PATH, SECONDARY_POPOUT_READY_EVENT, SECONDARY_POPOUT_ROOT_ID } from './studio/SecondaryPopout'
import { CHAT_POPOUT_PATH, CHAT_POPOUT_READY_EVENT, CHAT_POPOUT_ROOT_ID } from './studio/ChatPopout'
import { Studio } from './studio/Studio'
import { StartWindow } from './studio/StartWindow'
import { TitleBar } from './studio/TitleBar'
import { TooltipLayer } from './studio/TooltipLayer'
import { installKeyboardNavModality } from './ui/keyboardNav'
import { MONITOR_CHANNEL } from './sync/audioMonitor'
import { DEBUG_BUILD } from './core/buildMode'
import { pluginHost } from './plugins/pluginHost'
import './studio/titlebar.css'

const PipPage = lazy(() => import('./studio/pip/PipPage'))
// Vite must see the mode at the import site to omit the page and its CSS assets.
const AudioMonitorPage = import.meta.env.MODE === 'debug' ? lazy(() => import('./studio/AudioMonitorPage')) : null

function PopoutBootstrap({ readyEvent, rootId }: { readyEvent: string; rootId: string }): React.ReactNode {
  useEffect(() => {
    let openerAlive = false
    try {
      if (window.opener && !window.opener.closed) {
        openerAlive = true
        window.opener.dispatchEvent(new Event(readyEvent))
      }
    } catch {
      openerAlive = false
    }
    if (!openerAlive) {
      try { window.close() } catch { /* Ignore close errors on orphaned windows. */ }
      return
    }
    const timer = window.setTimeout(() => {
      if (!document.getElementById(rootId)) {
        try { window.close() } catch { /* Ignore close errors on unclaimed popouts. */ }
      }
    }, 3_000)
    return () => window.clearTimeout(timer)
  }, [readyEvent, rootId])
  return null
}

/** The session outlives every render, so it is created once, and only for pages that use it. */
let session: Session | null = null
function sharedSession(role: 'start' | 'player' = 'player'): Session {
  if (!session) {
    const player = session = new Session()
    if (DEBUG_BUILD && role === 'player') {
      const monitor = new BroadcastChannel(MONITOR_CHANNEL)
      monitor.onmessage = ({ data }) => {
        if (data === 'snapshot') monitor.postMessage(player.audioMonitorSnapshot())
      }
      window.addEventListener('pagehide', () => monitor.close(), { once: true })
    }
  }
  return session
}

function App(): React.ReactNode {
  const pathname = window.location.pathname.replace(/\/+$/, '')
  if (AudioMonitorPage && pathname === '/audio-monitor') {
    return <Suspense fallback={null}><AudioMonitorPage /></Suspense>
  }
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
    return <PopoutBootstrap readyEvent={SECONDARY_POPOUT_READY_EVENT} rootId={SECONDARY_POPOUT_ROOT_ID} />
  }
  if (pathname === CHAT_POPOUT_PATH) {
    return <PopoutBootstrap readyEvent={CHAT_POPOUT_READY_EVENT} rootId={CHAT_POPOUT_ROOT_ID} />
  }
  if (pathname === '/start') {
    pluginHost.start()
    return (
      <SessionProvider session={sharedSession('start')}>
        <TitleBar detail="开始菜单" />
        <StartWindow />
        <TooltipLayer />
      </SessionProvider>
    )
  }
  if (pathname === '/player') {
    pluginHost.start()
    return (
      <SessionProvider session={sharedSession()}>
        <TitleBar detail="播放画面" />
        <Studio windowMode="split" />
        <TooltipLayer />
      </SessionProvider>
    )
  }
  pluginHost.start()
  return (
    <SessionProvider session={sharedSession()}>
      <TitleBar />
      <Studio />
      <TooltipLayer />
    </SessionProvider>
  )
}

installKeyboardNavModality()

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
