import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MediaEngine } from '../media/mediaEngine'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import type { SettingsStorage } from '../app/settings'
import { PeerSyncController, type PeerSyncApiTransport } from '../sync/peerSyncController'
import { PeerSyncControl } from './peerSync'

function memoryStorage(): SettingsStorage {
  const map = new Map<string, string>()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) }
}

const noopTransport: PeerSyncApiTransport = {
  connect: async () => ({
    ok: true,
    value: { state: 'connected', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null },
  }),
  send: async () => ({ ok: true, value: { sent: true } }),
  disconnect: async () => ({ ok: true, value: { disconnected: true } }),
  subscribe: () => () => {},
}

afterEach(() => {
  cleanup()
})

describe('PeerSyncControl UI', () => {
  it('renders dock trigger and lobby popover without custom relay input or auto-follow toggle in MVP', () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    const controller = new PeerSyncController(session, { transport: noopTransport })

    render(
      <SessionProvider session={session}>
        <PeerSyncControl controller={controller} />
      </SessionProvider>,
    )

    const trigger = screen.getByRole('button', { name: '好友对时' })
    fireEvent.click(trigger)

    expect(screen.getByRole('button', { name: '创建对时房间' })).toBeInTheDocument()
    expect(screen.getByLabelText('房间码')).toBeInTheDocument()
    // MVP explicitly excludes custom relay address UI and continuous auto-follow toggle.
    expect(screen.queryByText(/自定义中转/)).toBeNull()
    expect(screen.queryByText(/自动跟随/)).toBeNull()

    controller.dispose()
    session.dispose()
  })
})
