import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MediaEngine } from '../media/mediaEngine'
import { Session } from '../app/session'
import { SessionProvider } from '../app/SessionContext'
import type { SettingsStorage } from '../app/settings'
import type { StreamSyncerBridge } from '../../electron/contracts'
import type { FeatureEvent } from '../../electron/featureContracts'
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

let savedBridge: StreamSyncerBridge | undefined

afterEach(() => {
  cleanup()
  if (savedBridge !== undefined) {
    window.streamSyncer = savedBridge
    savedBridge = undefined
  } else {
    delete (window as { streamSyncer?: StreamSyncerBridge }).streamSyncer
  }
})

describe('PeerSyncControl UI', () => {
  it('renders dock trigger and lobby popover without custom relay input', async () => {
    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })
    const controller = new PeerSyncController(session, { transport: noopTransport })

    render(
      <SessionProvider session={session}>
        <PeerSyncControl controller={controller} />
      </SessionProvider>,
    )

    const trigger = screen.getByRole('button', { name: '好友同步' })
    fireEvent.click(trigger)

    expect(screen.getByRole('button', { name: '创建同步房间' })).toBeInTheDocument()
    const codeInput = screen.getByLabelText('房间码')
    expect(codeInput).toBeInTheDocument()
    expect(codeInput).toHaveAttribute('inputmode', 'numeric')
    expect(codeInput).toHaveAttribute('placeholder', '输入 6 位数字房间码')
    expect(screen.getByRole('radio', { name: '画面匹配' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: '音频匹配' }))
    expect(controller.snapshot.matchMethod).toBe('audio')
    expect(screen.getByText(/交换参考流的频谱指纹/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: '画面匹配' }))
    // MVP explicitly excludes custom relay address UI.
    expect(screen.queryByText(/自定义中转/)).toBeNull()

    // Invalid mixed code or overlong code keeps join disabled and shows guidance.
    const joinBtn = screen.getByRole('button', { name: '加入' })
    expect(joinBtn).toBeDisabled()
    fireEvent.change(codeInput, { target: { value: '12A456' } })
    expect(joinBtn).toBeDisabled()
    expect(screen.getByText('请输入 6 位数字房间码')).toBeInTheDocument()

    // An invalid join draft must not mask create-room errors (e.g. empty nickname).
    const nickInput = screen.getByPlaceholderText('输入房间昵称')
    fireEvent.change(nickInput, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '创建同步房间' }))
    await waitFor(() => {
      expect(screen.getByText('请先输入有效昵称')).toBeInTheDocument()
    })
    expect(screen.getByText('请输入 6 位数字房间码')).toBeInTheDocument()

    // Leading-zero numeric code with separator and legacy v1 alphanumeric code both enable join.
    fireEvent.change(codeInput, { target: { value: '012 345' } })
    expect(joinBtn).toBeEnabled()
    expect(screen.queryByText('请输入 6 位数字房间码')).toBeNull()

    fireEvent.change(codeInput, { target: { value: 'k7m-3p9' } })
    expect(joinBtn).toBeEnabled()

    controller.dispose()
    session.dispose()
  })

  it('survives React.StrictMode without injected controller and dispatches real create/join/disconnect IPC calls', async () => {
    savedBridge = window.streamSyncer
    const featureListeners = new Set<(event: FeatureEvent) => void>()
    const invoke = vi.fn(async (method: string, args: unknown) => {
      if (method === 'peerSyncConnect') {
        const status = { state: 'connected', endpoint: 'ws://127.0.0.1:5082/v1/sync', protocolVersion: 1, error: null }
        for (const l of featureListeners) l({ topic: 'peer-sync', data: { kind: 'status', status } })
        return { ok: true, value: status }
      }
      if (method === 'peerSyncSend') {
        return { ok: true, value: { sent: true } }
      }
      if (method === 'peerSyncDisconnect') {
        return { ok: true, value: { disconnected: true } }
      }
      return { ok: true, value: args }
    })
    window.streamSyncer = {
      invoke,
      subscribeFeatures: (listener: (event: FeatureEvent) => void) => {
        featureListeners.add(listener)
        return () => featureListeners.delete(listener)
      },
    } as unknown as StreamSyncerBridge

    const engine = new MediaEngine()
    const session = new Session({ engine, storage: memoryStorage() })

    const view = render(
      <StrictMode>
        <SessionProvider session={session}>
          <PeerSyncControl />
        </SessionProvider>
      </StrictMode>,
    )

    // StrictMode's initial mount->cleanup->remount on an idle controller must not spuriously disconnect.
    expect(invoke).not.toHaveBeenCalledWith('peerSyncDisconnect', undefined)

    fireEvent.click(screen.getByRole('button', { name: '好友同步' }))

    const nickInput = screen.getByPlaceholderText('输入房间昵称')
    fireEvent.change(nickInput, { target: { value: '严格模式玩家' } })

    fireEvent.click(screen.getByRole('button', { name: '创建同步房间' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('peerSyncConnect', undefined)
      expect(invoke).toHaveBeenCalledWith('peerSyncSend', { type: 'create_room', nickname: '严格模式玩家' })
    })

    // Enter a 6-digit room code (with separator and leading zero) and click "加入" to verify normalized join_room IPC.
    const codeInput = screen.getByLabelText('房间码')
    fireEvent.change(codeInput, { target: { value: '012-345' } })
    fireEvent.click(screen.getByRole('button', { name: '加入' }))
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('peerSyncSend', {
        type: 'join_room',
        roomCode: '012345',
        nickname: '严格模式玩家',
      })
    })

    // Simulate joining a room and verify the room panel renders without any auto-follow switch.
    for (const l of featureListeners) {
      l({
        topic: 'peer-sync',
        data: {
          kind: 'message',
          message: {
            type: 'room_joined',
            roomCode: '234567',
            memberId: 'm-1',
            reconnectToken: 'tok-1',
            hostId: 'm-1',
            roomRevision: 1,
            members: [{ memberId: 'm-1', nickname: '严格模式玩家', joinedAt: 1, connected: true, anchor: null }],
          },
        },
      })
    }
    await waitFor(() => {
      expect(screen.getByText('234567')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: '立即对齐' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打标对齐' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '对齐最慢成员' })).toBeNull()
    expect(screen.queryByRole('button', { name: /画面复核|匹配画面中/ })).toBeNull()
    expect(screen.queryByText(/自动跟随/)).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()

    // Unmounting an active connected PeerSyncControl notifies main process to close the WebSocket.
    view.unmount()
    expect(invoke).toHaveBeenCalledWith('peerSyncDisconnect', undefined)
    session.dispose()
  })
})
