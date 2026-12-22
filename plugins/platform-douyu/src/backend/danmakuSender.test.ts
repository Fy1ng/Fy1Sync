import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  DouyuWriteLeaseAcquireResult,
  PluginBackendContext,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
import type { NetworkWebSocketLike } from '../../../../server/danmaku/types'
import { DouyuTaskManager } from '../../../../electron/douyuTasks'
import { PluginSocketBridge } from '../../../../electron/plugins/socketBridge'
import { DouyuWriteLeaseBroker } from '../../../../electron/plugins/writeLeaseBroker'
import { decodeFrames, encodeFrame, parseStt, serializeStt, SERVER_MESSAGE_TYPE } from './danmakuProtocol'
import { DouyuPluginDanmakuSender } from './danmakuSender'
import {
  gatewayAddress,
  messageColorPaletteDetails,
  messageCredentials,
  messageCredentialStatus,
  messageSigningKeys,
  normalizeMessageText,
  receiptMatch,
  signMessageGateway,
} from './messageProtocol'

const VALID_COOKIE =
  'acf_uid=10086; dy_did=abcdef0123456789abcdef0123456789; acf_username=auto_user1; acf_auth_wl=validtoken123'

const ENCRYPTION_PAYLOAD = {
  error: 0,
  data: {
    rand_str: 'nonce123',
    enc_time: 2,
    cpp: {
      danmu: { key: 'danmukey', key_ver: '1.0' },
      heartbeat: { key: 'hbkey', key_ver: '1.0' },
    },
  },
}

const GATEWAY_PAYLOAD = {
  error: 0,
  data: {
    wss: [{ domain: 'wsproxy.douyu.com', port: 6671 }],
  },
}

function createGatewayMock(options: {
  fdmList?: string
  chatRes?: Record<string, string | number>
  holdFdm?: boolean
  closeAfterDispatch?: boolean
  maxLen?: number
  cooldownMs?: number
} = {}) {
  const sentFrames: Array<Record<string, string>> = []
  const openedUrls: string[] = []

  const openSocket = vi.fn(async (req: PluginNetSocketRequest): Promise<PluginNetSocketHandle> => {
    openedUrls.push(req.url)
    let closed = false
    const openListeners = new Set<() => void>()
    const msgListeners = new Set<(data: string | Uint8Array) => void>()
    const closeListeners = new Set<(ev: { code: number; reason: string; wasClean: boolean }) => void>()
    const errListeners = new Set<(msg: string) => void>()

    const push = (fields: Record<string, string | number>) => {
      const frame = encodeFrame(serializeStt(fields), SERVER_MESSAGE_TYPE)
      queueMicrotask(() => {
        if (closed) return
        for (const fn of [...msgListeners]) fn(new Uint8Array(frame))
      })
    }

    const handle: PluginNetSocketHandle = {
      socketId: 'gw-1',
      send(data) {
        const payloads = decodeFrames(Buffer.from(data as Uint8Array)).payloads
        for (const raw of payloads) {
          const parsed = parseStt(raw)
          sentFrames.push(parsed)
          if (parsed.type === 'loginreq') {
            push({ type: 'loginres', userid: '10086', username: 'auto_user1', npv: '0' })
          } else if (parsed.type === 'livreq') {
            push({ type: 'livres', nonce: 'chal99', its: '1' })
          } else if (parsed.type === 'keeplive') {
            push({ type: 'keeplive', tick: parsed.tick ?? '0' })
            push({
              type: 'initcl',
              uid: '10086',
              maxl: String(options.maxLen ?? 40),
              cd: String(options.cooldownMs ?? 3000),
            })
            if (!options.holdFdm) {
              push({
                type: 'fdm',
                uid: '10086',
                rid: '6979222',
                list: options.fdmList ?? 'col@A=1@Sul@A=1@S/col@A=2@Sul@A=0@Subl@A=10@S/',
              })
            }
          } else if (parsed.type === 'chatmessage') {
            if (options.closeAfterDispatch) {
              queueMicrotask(() => {
                closed = true
                for (const fn of [...closeListeners]) fn({ code: 1006, reason: 'eof', wasClean: false })
              })
            } else {
              push(options.chatRes ?? {
                type: 'chatres',
                uid: '10086',
                rid: '6979222',
                txt: parsed.content ?? '',
                cst: parsed.cst ?? '',
                res: '288',
                col: parsed.col ?? '0',
                cd: '3',
              })
            }
          }
        }
      },
      async sendWithLease(data) {
        if (closed) {
          return { ok: false, code: 'socket-closed', message: 'closed', dispatched: false }
        }
        handle.send(data)
        return { ok: true, dispatched: true }
      },
      close() { closed = true },
      onOpen(fn) {
        openListeners.add(fn)
        queueMicrotask(() => { if (!closed) fn() })
        return () => { openListeners.delete(fn) }
      },
      onMessage(fn) { msgListeners.add(fn); return () => { msgListeners.delete(fn) } },
      onClose(fn) { closeListeners.add(fn); return () => { closeListeners.delete(fn) } },
      onError(fn) { errListeners.add(fn); return () => { errListeners.delete(fn) } },
    }
    return handle
  })

  return { openSocket, sentFrames, openedUrls }
}

describe('Douyu messageProtocol helpers', () => {
  it('validates credentials, gateway URL allowlist, color palette details, signing, and receipt matching', () => {
    expect(normalizeMessageText('  hello\\world  ')).toBe('hello＼world')
    expect(normalizeMessageText('   ')).toBeNull()

    expect(messageCredentials(VALID_COOKIE)?.uid).toBe('10086')
    expect(messageCredentialStatus('acf_uid=10086')).toEqual({
      canSend: false,
      missingCredentialFields: expect.arrayContaining(['acf_did', 'acf_username']),
    })

    const keys = messageSigningKeys(ENCRYPTION_PAYLOAD)
    expect(signMessageGateway('login', keys, '6979222', 'abcdef0123456789abcdef0123456789', 1700000000).sig).toMatch(/^[a-f0-9]{32}$/)

    expect(gatewayAddress(GATEWAY_PAYLOAD)).toBe('wss://wsproxy.douyu.com:6671/')
    expect(() => gatewayAddress({ error: 0, data: { wss: [{ domain: 'evil.example', port: 6671 }] } })).toThrow()
    expect(() => gatewayAddress({ error: 0, data: { wss: [{ domain: 'wsproxy.douyu.com', port: 9999 }] } })).toThrow()

    const details = messageColorPaletteDetails('col@A=1@Sul@A=1@S/col@A=3@Sul@A=0@Subl@A=8@S/')
    expect(details.get(1)).toEqual({ color: 1, unlocked: true })
    expect(details.get(3)).toEqual({ color: 3, unlocked: false, unlockLevel: 8 })

    expect(receiptMatch({ type: 'chatres', uid: '1', rid: '2', txt: 'hi', cst: '99' }, { uid: '1', room: '2', text: 'hi', cst: '99' })).toBe('match')
    expect(receiptMatch({ type: 'chatres', uid: '1', rid: '2', txt: 'hi', cst: '88' }, { uid: '1', room: '2', text: 'hi', cst: '99' })).toBe('mismatch')
  })
})

describe('DouyuPluginDanmakuSender write-lane coordination & gateway flow', () => {
  function makeNet() {
    const requests: PluginNetRequest[] = []
    return {
      requests,
      request: vi.fn(async (input: PluginNetRequest): Promise<PluginNetResponse> => {
        requests.push(input)
        if (input.url.includes('getEncryption')) {
          return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify(ENCRYPTION_PAYLOAD), dispatched: true }
        }
        return { status: 200, ok: true, url: input.url, headers: {}, bodyText: JSON.stringify(GATEWAY_PAYLOAD), dispatched: true }
      }),
    }
  }

  it('acquires write lease, sends colored danmaku over wsproxy.douyu.com, and always releases lease in finally', async () => {
    const net = makeNet()
    const gw = createGatewayMock()
    const acquired: string[] = []
    const released: string[] = []
    let clock = 1_700_000_000_000

    const sender = new DouyuPluginDanmakuSender({
      net: { request: net.request, openSocket: gw.openSocket },
      getAccountsSnapshot: async () => ({
        accountEpoch: 1,
        snapshot: {
          activeAccountId: 'default',
          accounts: [{ id: 'default', label: '主号', uid: '10086', login: { loggedIn: true, nickname: '斗鱼用户' } }],
        },
      }),
      getCookieHeader: async () => VALID_COOKIE,
      acquireWriteLease: vi.fn(async (): Promise<DouyuWriteLeaseAcquireResult> => {
        acquired.push('lease-1')
        return { status: 'granted', operationId: 'op-1', leaseId: 'lease-1', workerGeneration: 1 }
      }),
      cancelWriteLease: vi.fn(async () => ({ cancelled: true, submitted: false })),
      releaseWriteLease: vi.fn(async (leaseId: string) => {
        released.push(leaseId)
        return { released: true, settled: true }
      }),
      now: () => clock,
    })

    const stateBefore = await sender.getState({ room: '6979222' }, new AbortController().signal)
    expect(stateBefore).toMatchObject({ platform: 'douyu', loggedIn: true, canSend: true, uid: '10086', activeColor: 0 })

    // Inspect colors -> caches verified palette.
    const palette = await sender.getColors({ room: '6979222' }, new AbortController().signal)
    expect(palette.verified).toBe(true)
    expect(palette.options.find(o => o.value === 1)?.unlocked).toBe(true)
    expect(palette.options.find(o => o.value === 2)?.unlocked).toBe(false)

    // Locked color rejected; unlocked color 1 persisted.
    const lockedSet = await sender.setColor({ room: '6979222', color: 2 }, new AbortController().signal)
    expect(lockedSet.ok).toBe(false)
    const okSet = await sender.setColor({ room: '6979222', color: 1 }, new AbortController().signal)
    expect(okSet).toMatchObject({ ok: true, activeColor: 1 })

    // Send uses remembered color 1 (ifs=1, col=1) under write lease.
    const outcome = await sender.sendFromPlatformCall({ room: '6979222', text: '冲冲冲' }, new AbortController().signal)
    expect(outcome.status).toBe('succeeded')
    expect(outcome.nextAllowedAt).toBe(clock + 3000)
    expect(acquired).toEqual(['lease-1'])
    expect(released).toEqual(['lease-1'])
    expect(gw.openedUrls).toContain('wss://wsproxy.douyu.com:6671/')
    const chatFrame = gw.sentFrames.find(f => f.type === 'chatmessage')
    expect(chatFrame).toMatchObject({ content: '冲冲冲', col: '1', ifs: '1', sender: '10086' })

    // Immediate second send within cooldown defers cleanly WITHOUT acquiring a write lease!
    const coolingOutcome = await sender.sendFromPlatformCall({ room: '6979222', text: '第二条' }, new AbortController().signal)
    expect(coolingOutcome.status).toBe('waiting-user')
    expect(coolingOutcome.deferredUntil).toBe(clock + 3000)
    expect(acquired).toHaveLength(1)

    sender.dispose()
  })

  it('respects write-lane busy/unavailable, accountEpoch change, and post-dispatch uncertain close', async () => {
    const net = makeNet()
    const gwClose = createGatewayMock({ closeAfterDispatch: true })
    let accountEpoch = 1
    let leaseStatus: 'granted' | 'busy' | 'unavailable' = 'busy'
    const released: string[] = []

    const sender = new DouyuPluginDanmakuSender({
      net: { request: net.request, openSocket: gwClose.openSocket },
      getAccountsSnapshot: async () => ({
        accountEpoch,
        snapshot: {
          activeAccountId: 'default',
          accounts: [{ id: 'default', label: '主号', uid: '10086', login: { loggedIn: true } }],
        },
      }),
      getCookieHeader: async () => VALID_COOKIE,
      acquireWriteLease: vi.fn(async (): Promise<DouyuWriteLeaseAcquireResult> => {
        if (leaseStatus === 'busy') return { status: 'busy', operationId: 'op-busy' }
        if (leaseStatus === 'unavailable') return { status: 'unavailable', operationId: 'op-unavail' }
        return { status: 'granted', operationId: 'op-ok', leaseId: 'lease-ok', workerGeneration: 1 }
      }),
      cancelWriteLease: vi.fn(async () => ({ cancelled: true, submitted: false })),
      releaseWriteLease: vi.fn(async (id) => { released.push(id); return { released: true, settled: true } }),
      getEpochs: () => ({ accountEpoch, writeEpoch: 1 }),
    })

    const busyRes = await sender.send({ accountId: 'default', room: '6979222', text: 'hi', color: 0 }, new AbortController().signal)
    expect(busyRes.status).toBe('waiting-user')
    expect(busyRes.detail?.reason).toBe('busy')
    expect(gwClose.openSocket).not.toHaveBeenCalled()

    leaseStatus = 'unavailable'
    const unavailRes = await sender.send({ accountId: 'default', room: '6979222', text: 'hi', color: 0 }, new AbortController().signal)
    expect(unavailRes.status).toBe('failed')
    expect(unavailRes.detail?.reason).toBe('unavailable')

    // Post-dispatch socket close MUST return waiting-user (uncertain) AND still release lease!
    leaseStatus = 'granted'
    const uncertainRes = await sender.send({ accountId: 'default', room: '6979222', text: 'hi', color: 0 }, new AbortController().signal)
    expect(uncertainRes.status).toBe('waiting-user')
    expect(uncertainRes.detail?.reason).toBe('gateway-closed-after-dispatch')
    expect(released).toEqual(['lease-ok'])

    sender.dispose()
  })

  it('re-checks accountEpoch after async credential read and sends zero frames when epoch drifts', async () => {
    const net = makeNet()
    const gw = createGatewayMock()
    let accountEpoch = 1
    let cookieReads = 0

    const sender = new DouyuPluginDanmakuSender({
      net: { request: net.request, openSocket: gw.openSocket },
      getAccountsSnapshot: async () => ({
        accountEpoch,
        snapshot: {
          activeAccountId: 'default',
          accounts: [{ id: 'default', label: '主号', uid: '10086', login: { loggedIn: true } }],
        },
      }),
      getCookieHeader: async () => {
        cookieReads += 1
        // 1st read: performGateway; 2nd read: loginreq confirmAccount; 3rd read: pre-dispatch confirmAccount!
        if (cookieReads === 3) {
          accountEpoch = 2
        }
        return VALID_COOKIE
      },
      acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-ep', leaseId: 'lease-ep', workerGeneration: 1 }),
      cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
      releaseWriteLease: async () => ({ released: true, settled: true }),
      getEpochs: () => ({ accountEpoch, writeEpoch: 1 }),
    })

    const res = await sender.send({ accountId: 'default', room: '6979222', text: 'epoch-drift', color: 0 }, new AbortController().signal)
    expect(res.status).toBe('waiting-user')
    expect(res.detail?.reason).toBe('login-required')
    expect(gw.sentFrames.filter(f => f.type === 'chatmessage')).toHaveLength(0)

    sender.dispose()
  })
})

function createTestFileStorage(dir: string): Pick<PluginBackendContext['storage'], 'readJson' | 'writeJson'> {
  return {
    async readJson<T = unknown>(relativeFile: string): Promise<T | undefined> {
      const target = path.join(dir, relativeFile)
      if (!fs.existsSync(target)) return undefined
      return JSON.parse(await fs.promises.readFile(target, 'utf8')) as T
    },
    async writeJson(relativeFile: string, value: unknown): Promise<void> {
      const target = path.join(dir, relativeFile)
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      await fs.promises.writeFile(target, JSON.stringify(value), 'utf8')
    },
  }
}

class BridgeFakeWebSocket implements NetworkWebSocketLike {
  binaryType = 'arraybuffer'
  readyState = 0
  closed = false
  readonly sentFrames: Array<Record<string, string>> = []
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>()

  constructor(private readonly onFrame: (frame: Record<string, string>, ws: BridgeFakeWebSocket) => void) {
    setTimeout(() => {
      if (this.closed) return
      this.readyState = 1
      for (const fn of [...(this.listeners.get('open') ?? [])]) fn({})
    }, 2)
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) { set = new Set(); this.listeners.set(type, set) }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closed) return
    const bytes = typeof data === 'string'
      ? Buffer.from(data, 'utf8')
      : ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data)
    for (const raw of decodeFrames(bytes).payloads) {
      const parsed = parseStt(raw)
      this.sentFrames.push(parsed)
      this.onFrame(parsed, this)
    }
  }

  pushStt(fields: Record<string, string | number>): void {
    if (this.closed) return
    const frame = encodeFrame(serializeStt(fields), SERVER_MESSAGE_TYPE)
    queueMicrotask(() => {
      if (this.closed) return
      for (const fn of [...(this.listeners.get('message') ?? [])]) fn({ data: new Uint8Array(frame) })
    })
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    queueMicrotask(() => {
      for (const fn of [...(this.listeners.get('close') ?? [])]) fn({ code, reason, wasClean: true })
    })
  }
}

describe('DouyuPluginDanmakuSender real DouyuWriteLeaseBroker + PluginSocketBridge integration (B1, B2, B4)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  function createBrokerSocketHarness(options: {
    holdChatRes?: boolean
    timeoutMs?: number
    delaySendWithLeaseReply?: (
      executeInMain: () => { ok: true; dispatched: true } | { ok: false; code: string; message: string; dispatched: boolean },
    ) => Promise<{ ok: true; dispatched: true } | { ok: false; code: string; message: string; dispatched: boolean }>
    onChatDispatched?: (frame: Record<string, string>, ws: BridgeFakeWebSocket) => void
    onBeforeSendWithLease?: () => void
  } = {}) {
    const tasks = new DouyuTaskManager({
      load: () => undefined,
      save: () => {},
      run: async () => ({ status: 'succeeded', message: 'ok' }),
    })
    tasks.setActiveAccount('default')
    tasks.setRoom('6979222')
    tasks.setRuntime({ foreground: true, locked: false, suspended: false })

    let accountReady = true
    let lastOperationId = ''
    let senderRef: DouyuPluginDanmakuSender | null = null
    const broker = new DouyuWriteLeaseBroker({
      tasks,
      isAccountReady: id => accountReady && id === 'default',
      onLeaseAborted: ({ leaseId }) => senderRef?.notifyLeaseAborted(leaseId),
    })

    const sockets: BridgeFakeWebSocket[] = []
    const socketBridge = new PluginSocketBridge({
      dispatchLeaseWrite: (gen, leaseId, write) => broker.dispatchBoundSync(leaseId, gen, write),
      offlineSocketHandler: () => {
        const ws = new BridgeFakeWebSocket((parsed, self) => {
          if (parsed.type === 'loginreq') {
            self.pushStt({ type: 'loginres', userid: '10086', username: 'auto_user1', npv: '0' })
          } else if (parsed.type === 'livreq') {
            self.pushStt({ type: 'livres', nonce: 'chal99', its: '1' })
          } else if (parsed.type === 'keeplive') {
            self.pushStt({ type: 'keeplive', tick: parsed.tick ?? '0' })
            self.pushStt({ type: 'initcl', uid: '10086', maxl: '40', cd: '3000' })
            self.pushStt({ type: 'fdm', uid: '10086', rid: '6979222', list: 'col@A=1@Sul@A=1@S/' })
          } else if (parsed.type === 'chatmessage') {
            options.onChatDispatched?.(parsed, self)
            if (!options.holdChatRes) {
              self.pushStt({
                type: 'chatres',
                uid: '10086',
                rid: '6979222',
                txt: parsed.content ?? '',
                cst: parsed.cst ?? '',
                res: '288',
                col: parsed.col ?? '0',
                cd: '3',
              })
            }
          }
        })
        sockets.push(ws)
        return ws
      },
    })

    const ownerKey = 'fy1.platform-douyu:1'
    const openSocket = async (req: PluginNetSocketRequest): Promise<PluginNetSocketHandle> => {
      const openListeners = new Set<() => void>()
      const msgListeners = new Set<(data: string | Uint8Array) => void>()
      const closeListeners = new Set<(ev: { code: number; reason: string; wasClean: boolean }) => void>()
      const errListeners = new Set<(msg: string) => void>()
      const { socketId } = await socketBridge.openSocket(
        ownerKey,
        'fy1.platform-douyu',
        1,
        req,
        ['wsproxy.douyu.com'],
        (ev) => {
          if (ev.kind === 'open') for (const fn of [...openListeners]) fn()
          else if (ev.kind === 'message') for (const fn of [...msgListeners]) fn(ev.data)
          else if (ev.kind === 'close') for (const fn of [...closeListeners]) fn({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean })
          else if (ev.kind === 'error') for (const fn of [...errListeners]) fn(ev.message)
        },
      )
      return {
        socketId,
        send: (data) => socketBridge.send(ownerKey, socketId, data),
        sendWithLease: async (data, leaseId) => {
          options.onBeforeSendWithLease?.()
          if (options.delaySendWithLeaseReply) {
            return options.delaySendWithLeaseReply(() => socketBridge.sendWithLease(ownerKey, 1, socketId, data, leaseId))
          }
          return socketBridge.sendWithLease(ownerKey, 1, socketId, data, leaseId)
        },
        close: (code, reason) => socketBridge.close(ownerKey, socketId, code, reason),
        onOpen: (fn) => { openListeners.add(fn); return () => { openListeners.delete(fn) } },
        onMessage: (fn) => { msgListeners.add(fn); return () => { msgListeners.delete(fn) } },
        onClose: (fn) => { closeListeners.add(fn); return () => { closeListeners.delete(fn) } },
        onError: (fn) => { errListeners.add(fn); return () => { errListeners.delete(fn) } },
      }
    }

    const sender = new DouyuPluginDanmakuSender({
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      net: {
        request: async (input) => ({
          status: 200,
          ok: true,
          url: input.url,
          headers: {},
          bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
          dispatched: true,
        }),
        openSocket,
      },
      getAccountsSnapshot: async () => ({
        accountEpoch: 1,
        snapshot: {
          activeAccountId: 'default',
          accounts: [{ id: 'default', label: '主号', uid: '10086', login: { loggedIn: true } }],
        },
      }),
      getCookieHeader: async () => VALID_COOKIE,
      acquireWriteLease: async (ctx) => {
        const res = await broker.acquire(1, ctx)
        if (res.status === 'granted') lastOperationId = res.operationId
        return res
      },
      cancelWriteLease: async (opId) => broker.cancel(opId),
      releaseWriteLease: async (leaseId) => broker.release(leaseId, 1),
      getWriteLeaseStatus: async (opId) => broker.status(opId),
    })
    senderRef = sender

    return {
      tasks,
      broker,
      socketBridge,
      sockets,
      sender,
      setAccountReady(v: boolean) { accountReady = v },
      getLastOperationId: () => lastOperationId,
      dispose() {
        sender.dispose()
        socketBridge.dispose()
        broker.dispose()
        tasks.dispose()
      },
    }
  }

  it('B1: blocks chatmessage atomically in Main when account switches, room switches, or screen locks right before sendWithLease', async () => {
    for (const trigger of ['account-switch', 'room-switch', 'lock-screen'] as const) {
      let triggered = false
      const h = createBrokerSocketHarness({
        onBeforeSendWithLease: () => {
          if (triggered) return
          triggered = true
          if (trigger === 'account-switch') h.setAccountReady(false)
          else if (trigger === 'room-switch') h.tasks.setRoom('12345')
          else h.tasks.setRuntime({ foreground: true, locked: true, suspended: false })
        },
      })
      try {
        const outcome = await h.sender.send({ accountId: 'default', room: '6979222', text: `test-${trigger}`, color: 0 }, new AbortController().signal)
        expect(outcome.status).not.toBe('succeeded')
        const chatFrames = h.sockets.flatMap(s => s.sentFrames).filter(f => f.type === 'chatmessage')
        expect(chatFrames).toHaveLength(0)
        expect(h.broker.status(h.getLastOperationId())?.submitted).toBe(false)
        expect(h.broker.hasActiveWrites()).toBe(false)
        expect(h.socketBridge.activeSocketCount()).toBe(0)
      } finally {
        h.dispose()
      }
    }
  })

  it('B1: holds write lane (inFlight=1, submitted=true) while receipt is pending and marks post-dispatch cancel as uncertain', async () => {
    let onDispatched!: () => void
    const dispatchedPromise = new Promise<void>(resolve => { onDispatched = resolve })
    const h = createBrokerSocketHarness({
      holdChatRes: true,
      onChatDispatched: () => onDispatched(),
    })
    try {
      const ac = new AbortController()
      const sendPromise = h.sender.send({ accountId: 'default', room: '6979222', text: 'in-flight', color: 0 }, ac.signal)
      await dispatchedPromise

      // While awaiting receipt: broker shows submitted=true, inFlight=1, and a second write is blocked (`busy`)!
      expect(h.broker.status(h.getLastOperationId())).toMatchObject({
        state: 'submitted',
        submitted: true,
        inFlight: 1,
        settled: false,
      })
      const secondWrite = await h.broker.acquire(1, { accountId: 'default', originRoom: '6979222', rooms: ['6979222'] })
      expect(secondWrite.status).toBe('busy')

      // Cancel AFTER dispatch -> outcome MUST be uncertain (`waiting-user`), ledger preserves submitted=true, and lane frees on socket close!
      ac.abort()
      const outcome = await sendPromise
      expect(outcome.status).toBe('waiting-user')
      expect(outcome.detail?.reason).toBe('aborted-after-dispatch')
      expect(h.broker.status(h.getLastOperationId())).toMatchObject({
        submitted: true,
        inFlight: 0,
        settled: true,
      })
      expect(h.broker.hasActiveWrites()).toBe(false)
      expect(h.socketBridge.activeSocketCount()).toBe(0)

      // Next write can now enter cleanly!
      const nextWrite = await h.broker.acquire(1, { accountId: 'default', originRoom: '6979222', rooms: ['6979222'] })
      expect(nextWrite.status).toBe('granted')
    } finally {
      h.dispose()
    }
  })

  it('B2: closes late-resolving openSocket handles strictly once on user cancel, prepare timeout, and color-inspect preemption', async () => {
    const makeDelayedHandle = () => {
      const closeSpy = vi.fn()
      const sendSpy = vi.fn()
      const handle: PluginNetSocketHandle = {
        socketId: 'late-sock',
        send: sendSpy,
        sendWithLease: async () => ({ ok: true, dispatched: true }),
        close: closeSpy,
        onOpen: () => () => {},
        onMessage: () => () => {},
        onClose: () => () => {},
        onError: () => () => {},
      }
      return { handle, closeSpy, sendSpy }
    }

    // (a) User cancel while openSocket is pending.
    {
      let resolveOpen!: (h: PluginNetSocketHandle) => void
      const late = makeDelayedHandle()
      const released: string[] = []
      const sender = new DouyuPluginDanmakuSender({
        net: {
          request: async (input) => ({
            status: 200, ok: true, url: input.url, headers: {},
            bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
            dispatched: true,
          }),
          openSocket: () => new Promise(res => { resolveOpen = res }),
        },
        getAccountsSnapshot: async () => ({ accountEpoch: 1, snapshot: { activeAccountId: 'default', accounts: [{ id: 'default', label: 'A', uid: '10086', login: { loggedIn: true } }] } }),
        getCookieHeader: async () => VALID_COOKIE,
        acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-a', leaseId: 'lease-a', workerGeneration: 1 }),
        cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
        releaseWriteLease: async (id) => { released.push(id); return { released: true, settled: true } },
      })
      const ac = new AbortController()
      const p = sender.send({ accountId: 'default', room: '6979222', text: 'cancel-me', color: 0 }, ac.signal)
      await new Promise(r => setTimeout(r, 10))
      ac.abort()
      const out = await p
      expect(out.status).toBe('failed')
      expect(released).toEqual(['lease-a'])
      resolveOpen(late.handle)
      await new Promise(r => setTimeout(r, 10))
      expect(late.closeSpy).toHaveBeenCalledTimes(1)
      expect(late.sendSpy).not.toHaveBeenCalled()
      sender.dispose()
    }

    // (b) Prepare timeout while openSocket is pending.
    {
      let resolveOpen!: (h: PluginNetSocketHandle) => void
      const late = makeDelayedHandle()
      const released: string[] = []
      const sender = new DouyuPluginDanmakuSender({
        timeoutMs: 30,
        net: {
          request: async (input) => ({
            status: 200, ok: true, url: input.url, headers: {},
            bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
            dispatched: true,
          }),
          openSocket: () => new Promise(res => { resolveOpen = res }),
        },
        getAccountsSnapshot: async () => ({ accountEpoch: 1, snapshot: { activeAccountId: 'default', accounts: [{ id: 'default', label: 'A', uid: '10086', login: { loggedIn: true } }] } }),
        getCookieHeader: async () => VALID_COOKIE,
        acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-b', leaseId: 'lease-b', workerGeneration: 1 }),
        cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
        releaseWriteLease: async (id) => { released.push(id); return { released: true, settled: true } },
      })
      const out = await sender.send({ accountId: 'default', room: '6979222', text: 'timeout-me', color: 0 }, new AbortController().signal)
      expect(out.status).toBe('failed')
      expect(out.detail?.reason).toBe('prepare-timeout')
      expect(released).toEqual(['lease-b'])
      resolveOpen(late.handle)
      await new Promise(r => setTimeout(r, 10))
      expect(late.closeSpy).toHaveBeenCalledTimes(1)
      expect(late.sendSpy).not.toHaveBeenCalled()
      sender.dispose()
    }

    // (c) Color inspection preempted by send() while inspect openSocket is pending.
    {
      let openCount = 0
      let resolveInspectOpen!: (h: PluginNetSocketHandle) => void
      const lateInspect = makeDelayedHandle()
      const sendGw = createGatewayMock()
      const released: string[] = []
      const sender = new DouyuPluginDanmakuSender({
        net: {
          request: async (input) => ({
            status: 200, ok: true, url: input.url, headers: {},
            bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
            dispatched: true,
          }),
          openSocket: (req) => {
            openCount += 1
            if (openCount === 1) return new Promise(res => { resolveInspectOpen = res })
            return sendGw.openSocket(req)
          },
        },
        getAccountsSnapshot: async () => ({ accountEpoch: 1, snapshot: { activeAccountId: 'default', accounts: [{ id: 'default', label: 'A', uid: '10086', login: { loggedIn: true } }] } }),
        getCookieHeader: async () => VALID_COOKIE,
        acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-c', leaseId: 'lease-c', workerGeneration: 1 }),
        cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
        releaseWriteLease: async (id) => { released.push(id); return { released: true, settled: true } },
      })
      const inspectPromise = sender.inspectColors('default', '6979222', new AbortController().signal, true).catch(() => null)
      await new Promise(r => setTimeout(r, 10))
      const sendRes = await sender.send({ accountId: 'default', room: '6979222', text: 'preempt-send', color: 0 }, new AbortController().signal)
      await inspectPromise
      expect(sendRes.status).toBe('succeeded')
      expect(released).toEqual(['lease-c'])
      resolveInspectOpen(lateInspect.handle)
      await new Promise(r => setTimeout(r, 10))
      expect(lateInspect.closeSpy).toHaveBeenCalledTimes(1)
      expect(lateInspect.sendSpy).not.toHaveBeenCalled()
      sender.dispose()
    }
  })

  it('B4: persists non-secret color preference across reload, isolates accounts/rooms, and rejects expired color entitlement on send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-douyu-colors-'))
    tempDirs.push(dir)
    const storage = createTestFileStorage(dir)
    const netReq = async (input: PluginNetRequest): Promise<PluginNetResponse> => ({
      status: 200,
      ok: true,
      url: input.url,
      headers: {},
      bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
      dispatched: true,
    })

    const makeSender = (fdmList: string) => {
      const gw = createGatewayMock({ fdmList })
      const sender = new DouyuPluginDanmakuSender({
        net: { request: netReq, openSocket: gw.openSocket },
        storage,
        getAccountsSnapshot: async () => ({
          accountEpoch: 1,
          snapshot: {
            activeAccountId: 'default',
            accounts: [
              { id: 'default', label: '主号', uid: '10086', login: { loggedIn: true } },
              { id: '00000000-0000-4000-8000-000000000002', label: '小号', uid: '20099', login: { loggedIn: true } },
            ],
          },
        }),
        getCookieHeader: async (accountId) =>
          accountId === 'default'
            ? VALID_COOKIE
            : 'acf_uid=20099; dy_did=fedcba9876543210fedcba9876543210; acf_username=auto_user2; acf_auth_wl=tok2',
        acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-col', leaseId: 'lease-col', workerGeneration: 1 }),
        cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
        releaseWriteLease: async () => ({ released: true, settled: true }),
      })
      return { sender, gw }
    }

    // Instance 1: inspect unlocked color 1 and persist selection.
    const inst1 = makeSender('col@A=1@Sul@A=1@S/col@A=2@Sul@A=0@S/')
    await inst1.sender.getColors({ accountId: 'default', room: '6979222' }, new AbortController().signal)
    expect(await inst1.sender.setColor({ accountId: 'default', room: '6979222', color: 1 }, new AbortController().signal))
      .toMatchObject({ ok: true, activeColor: 1 })
    inst1.sender.dispose()

    // Persisted JSON MUST NOT contain credentials or entitlement flags!
    const rawFile = fs.readFileSync(path.join(dir, 'danmaku-colors.json'), 'utf8')
    expect(rawFile).not.toContain('acf_auth_wl')
    expect(rawFile).not.toContain('unlocked')

    // Instance 2 (fresh instance after reload/restart): restores color 1 for same account+room,
    // isolates other room & other account, and rejects send when live fdm reports entitlement expired!
    const inst2 = makeSender('col@A=1@Sul@A=0@Subl@A=10@S/')
    const restoredSame = await inst2.sender.getState({ accountId: 'default', room: '6979222' }, new AbortController().signal)
    expect(restoredSame.activeColor).toBe(1)

    const otherRoom = await inst2.sender.getState({ accountId: 'default', room: '99999' }, new AbortController().signal)
    expect(otherRoom.activeColor).toBe(0)

    const otherAccount = await inst2.sender.getState({ accountId: '00000000-0000-4000-8000-000000000002', room: '6979222' }, new AbortController().signal)
    expect(otherAccount.activeColor).toBe(0)

    // Attempt to send with restored color 1 when live fdm says col 1 is now locked -> MUST reject with 0 chatmessage frames!
    const expiredSend = await inst2.sender.sendFromPlatformCall({ room: '6979222', text: '过期颜色' }, new AbortController().signal)
    expect(expiredSend.status).toBe('waiting-user')
    expect(expiredSend.detail?.reason).toBe('color-unconfirmed')
    expect(inst2.gw.sentFrames.filter(f => f.type === 'chatmessage')).toHaveLength(0)

    // Stale persisted color was reset back to default 0 after live fdm rejection!
    const afterExpiry = await inst2.sender.getState({ accountId: 'default', room: '6979222' }, new AbortController().signal)
    expect(afterExpiry.activeColor).toBe(0)

    inst2.sender.dispose()
  })

  it('B1 IPC confirmation window: checks Main ledger on cancel and timeout while sendWithLease reply is delayed', async () => {
    // (a) Main executes dispatchBoundSync (`submitted = true`), IPC reply is delayed, caller cancels -> MUST return waiting-user (uncertain)!
    {
      let mainExecuted!: () => void
      const mainExecutedPromise = new Promise<void>(resolve => { mainExecuted = resolve })
      let releaseReply!: (res: { ok: true; dispatched: true }) => void
      const h = createBrokerSocketHarness({
        holdChatRes: true,
        delaySendWithLeaseReply: (executeInMain) => {
          const res = executeInMain()
          expect(res).toEqual({ ok: true, dispatched: true })
          mainExecuted()
          return new Promise(resolve => { releaseReply = resolve })
        },
      })
      try {
        const ac = new AbortController()
        const sendPromise = h.sender.send({ accountId: 'default', room: '6979222', text: 'ipc-cancel', color: 0 }, ac.signal)
        await mainExecutedPromise
        ac.abort()
        const outcome = await sendPromise
        expect(outcome.status).toBe('waiting-user')
        expect(outcome.detail?.reason).toBe('aborted-after-dispatch')
        expect(h.broker.status(h.getLastOperationId())).toMatchObject({ submitted: true, settled: true })
        expect(h.broker.hasActiveWrites()).toBe(false)
        expect(h.socketBridge.activeSocketCount()).toBe(0)
        releaseReply({ ok: true, dispatched: true })
      } finally {
        h.dispose()
      }
    }

    // (b) Main executes dispatchBoundSync (`submitted = true`), IPC reply is delayed, prepare timeout fires -> MUST return waiting-user (uncertain)!
    {
      let releaseReply!: (res: { ok: true; dispatched: true }) => void
      const h = createBrokerSocketHarness({
        holdChatRes: true,
        timeoutMs: 60,
        delaySendWithLeaseReply: (executeInMain) => {
          const res = executeInMain()
          expect(res).toEqual({ ok: true, dispatched: true })
          return new Promise(resolve => { releaseReply = resolve })
        },
      })
      try {
        const outcome = await h.sender.send({ accountId: 'default', room: '6979222', text: 'ipc-timeout', color: 0 }, new AbortController().signal)
        expect(outcome.status).toBe('waiting-user')
        expect(outcome.detail?.reason).toBe('dispatch-timeout')
        expect(h.broker.status(h.getLastOperationId())).toMatchObject({ submitted: true, settled: true })
        expect(h.broker.hasActiveWrites()).toBe(false)
        expect(h.socketBridge.activeSocketCount()).toBe(0)
        releaseReply({ ok: true, dispatched: true })
      } finally {
        h.dispose()
      }
    }

    // (c) IPC request NEVER reached Main (`submitted = false`, `settled = true` after cancel) -> returns failed ("未发送") and releases lease!
    {
      let ipcPending!: () => void
      const ipcPendingPromise = new Promise<void>(resolve => { ipcPending = resolve })
      let releaseReply!: (res: { ok: false; code: string; message: string; dispatched: boolean }) => void
      const h = createBrokerSocketHarness({
        delaySendWithLeaseReply: () => {
          ipcPending()
          return new Promise(resolve => { releaseReply = resolve })
        },
      })
      try {
        const ac = new AbortController()
        const sendPromise = h.sender.send({ accountId: 'default', room: '6979222', text: 'ipc-not-sent', color: 0 }, ac.signal)
        await ipcPendingPromise
        ac.abort()
        const outcome = await sendPromise
        expect(outcome.status).toBe('failed')
        expect(outcome.detail?.reason).toBe('aborted-before-dispatch')
        expect(h.broker.status(h.getLastOperationId())).toMatchObject({ submitted: false, settled: true })
        expect(h.broker.hasActiveWrites()).toBe(false)
        expect(h.socketBridge.activeSocketCount()).toBe(0)
        releaseReply({ ok: false, code: 'lease-aborted', message: 'cancelled', dispatched: false })
      } finally {
        h.dispose()
      }
    }
  })

  it('B4 same-slot UID change: never reuses previous UID color preference when snapshot fails or omits uid', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fy1-douyu-uid-change-'))
    tempDirs.push(dir)
    const storage = createTestFileStorage(dir)
    const COOKIE_20099 =
      'acf_uid=20099; dy_did=fedcba9876543210fedcba9876543210; acf_username=auto_user2; acf_auth_wl=tok20099'
    const COOKIE_10086 = VALID_COOKIE

    let currentUid: string | undefined = '20099'
    let currentCookie = COOKIE_20099
    let failSnapshot = false
    const gw = createGatewayMock()
    const netReq = async (input: PluginNetRequest): Promise<PluginNetResponse> => ({
      status: 200,
      ok: true,
      url: input.url,
      headers: {},
      bodyText: JSON.stringify(input.url.includes('getEncryption') ? ENCRYPTION_PAYLOAD : GATEWAY_PAYLOAD),
      dispatched: true,
    })

    const sender = new DouyuPluginDanmakuSender({
      net: { request: netReq, openSocket: gw.openSocket },
      storage,
      getAccountsSnapshot: async () => {
        if (failSnapshot) throw new Error('snapshot unavailable')
        return {
          accountEpoch: 1,
          snapshot: {
            activeAccountId: 'default',
            accounts: [{ id: 'default', label: '主号', ...(currentUid ? { uid: currentUid } : {}), login: { loggedIn: true } }],
          },
        }
      },
      getCookieHeader: async () => currentCookie,
      acquireWriteLease: async () => ({ status: 'granted', operationId: 'op-u', leaseId: 'lease-u', workerGeneration: 1 }),
      cancelWriteLease: async () => ({ cancelled: true, submitted: false }),
      releaseWriteLease: async () => ({ released: true, settled: true }),
    })

    try {
      // 1. Account 'default' logged in as UID 20099 selects color 1.
      const setRes = await sender.setColor({ accountId: 'default', room: '6979222', color: 1 }, new AbortController().signal)
      expect(setRes).toMatchObject({ ok: true, activeColor: 1 })

      // 2. Same account slot 'default' invalidates and relogs as UID 10086.
      sender.invalidateAccount('default')
      currentUid = '10086'
      currentCookie = COOKIE_10086

      // (a) Account snapshot fails during sendFromPlatformCall -> MUST NOT reuse UID 20099's color 1!
      failSnapshot = true
      const sendAfterSnapFail = await sender.sendFromPlatformCall(
        { accountId: 'default', room: '6979222', text: 'snap-fail-relog' },
        new AbortController().signal,
      )
      expect(sendAfterSnapFail.status).toBe('succeeded')
      const chat1 = gw.sentFrames.find(f => f.type === 'chatmessage' && f.content === 'snap-fail-relog')
      expect(chat1).toMatchObject({ col: '0', ifs: '0', sender: '10086' })

      // (b) Account snapshot succeeds with missing `uid` -> MUST NOT reuse UID 20099's color 1!
      failSnapshot = false
      currentUid = undefined
      currentCookie = ''
      const stateMissingUid = await sender.getState({ accountId: 'default', room: '6979222' }, new AbortController().signal)
      expect(stateMissingUid.activeColor).toBe(0)

      // And with fresh cookie for UID 10086 while snapshot omits uid -> still resolves default 0 (not 20099's color 1)!
      currentCookie = COOKIE_10086
      const stateCookie10086 = await sender.getState({ accountId: 'default', room: '6979222' }, new AbortController().signal)
      expect(stateCookie10086.activeColor).toBe(0)
    } finally {
      sender.dispose()
    }
  })
})
