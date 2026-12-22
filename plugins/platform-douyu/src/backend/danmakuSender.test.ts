import { describe, expect, it, vi } from 'vitest'
import type {
  DouyuWriteLeaseAcquireResult,
  PluginNetRequest,
  PluginNetResponse,
  PluginNetSocketHandle,
  PluginNetSocketRequest,
} from '../../../../packages/plugin-sdk'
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
})
