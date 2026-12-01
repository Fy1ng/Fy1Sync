import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { Session } from './app/session'
import { SessionProvider } from './app/SessionContext'
import { Studio } from './studio/Studio'
import { StartWindow } from './studio/StartWindow'
import { TitleBar } from './studio/TitleBar'
import { FrontendReady } from './app/FrontendReady'
import { MONITOR_CHANNEL } from './sync/audioMonitor'
import { DEBUG_BUILD } from './core/buildMode'
import './studio/titlebar.css'

const PipPage = lazy(() => import('./studio/pip/PipPage'))
// Vite must see the mode at the import site to omit the page and its CSS assets.
const AudioMonitorPage = import.meta.env.MODE === 'debug' ? lazy(() => import('./studio/AudioMonitorPage')) : null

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
      <Suspense fallback={null}>
        <PipPage />
      </Suspense>
    )
  }
  if (pathname === '/start') {
    return (
      <SessionProvider session={sharedSession('start')}>
        <TitleBar detail="开始菜单" />
        <StartWindow />
        <FrontendReady />
      </SessionProvider>
    )
  }
  if (pathname === '/player') {
    return (
      <SessionProvider session={sharedSession()}>
        <TitleBar detail="播放画面" />
        <Studio windowMode="split" />
        <FrontendReady />
      </SessionProvider>
    )
  }
  return (
    <SessionProvider session={sharedSession()}>
      <TitleBar />
      <Studio />
      <FrontendReady />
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
