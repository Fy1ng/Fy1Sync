import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../../../../server/config'
import { DouyuCheckInActions } from './checkInActions'
import type { DouyuAutomationDependencies, DouyuAutomationRequest } from './automationTypes'

// All sessions and responses below are local synthetic fixtures.
const NOW = Date.UTC(2026, 9, 25, 4)
const COOKIE = 'acf_uid=42; acf_auth=fixture-auth; acf_biz=1; acf_stk=fixture-stk; acf_ct=1; acf_ltkid=fixture-ltk; acf_ccn=fixture-csrf; acf_yb_t=fixture-yuba'
const signal = () => new AbortController().signal
const ok = (data: unknown) => ({ error: 0, data })
const task = (patch: Partial<DouyuAutomationRequest> = {}): DouyuAutomationRequest => ({ taskId: 'check-1', accountId: 'account-1',
  kind: 'client-sign', target: { type: 'account' }, options: {}, ...patch })
const yuba = (patch: Partial<DouyuAutomationRequest> = {}): DouyuAutomationRequest => task({ kind: 'yuba-sign-all', target: { type: 'group', groupId: '99' }, ...patch })
const head = (id: string, signed = 0) => ok({ group_id: id, is_signed: signed, group_exp: 100, is_follow: 1 })
const directory = (groups: string[], pages = 1) => ok({ count_page: pages, list: groups.map(group_id => ({ group_id })) })
const arenaConfig = (alias = 'actqzs202610', id = '2439') => new Response(`DYConfigCallback(${JSON.stringify({ data: {
  activity_setting: { activity_alias_name: alias, activity_id: id, activity_start_time: NOW / 1000 - 3600, activity_end_time: NOW / 1000 + 3600 },
} })})`)

function setup(responses: unknown[], overrides: Partial<DouyuAutomationDependencies> = {}) {
  const queue = [...responses]
  const request = vi.fn<typeof fetch>(async () => {
    if (!queue.length) throw new Error('Unexpected fixture request')
    const value = queue.shift()
    if (value instanceof Error) throw value
    return value instanceof Response ? value : Response.json(value)
  })
  const cookieHeader = vi.fn(async (_id: string, _url: string) => COOKIE)
  const deps: DouyuAutomationDependencies = { proxy: resolveConfig({}).proxy, cookieHeader, request, resolve: async () => ['8.8.8.8'], now: () => NOW, ...overrides }
  return { actions: new DouyuCheckInActions(deps), request, cookieHeader, queue }
}
const posts = (request: ReturnType<typeof setup>['request']) => request.mock.calls.filter(([, init]) => init?.method === 'POST')
afterEach(() => vi.useRealTimers())

describe('bounded check-in batches', () => {
  it('checks all-page coverage before signing one followed room per turn', async () => {
    const readFollowedRooms = vi.fn(async (accountId: string) => ({ accountId, checkedAt: NOW, coverage: 'all-pages' as const,
      pageCount: 2, reason: null, rooms: ['123', '456'].map(room => ({ room, roomName: '', nickname: '', live: null, replay: null, startedAt: null, popularity: null, url: `https://www.douyu.com/${room}` })) }))
    const { actions, request } = setup([ok({ rid: '123', is_checked: 1 }), ok({ rid: '456', is_checked: 1 })], { readFollowedRooms })
    const input = task({ kind: 'followed-room-sign', target: { type: 'batch', source: 'followed-rooms' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', nextRunAt: NOW + 5000, progress: { completed: 1, total: 2 } })
    expect(posts(request)).toHaveLength(1)
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2, total: 2, evidence: 'official-state' } })
    expect(readFollowedRooms).toHaveBeenCalledTimes(1)
    expect(posts(request).map(([, init]) => new URLSearchParams(init?.body as string).get('rid'))).toEqual(['123', '456'])
    expect(new Headers(posts(request)[0]![1]?.headers).get('token')).toBe('42_1_fixture-stk_1_fixture-ltk')
  })

  it.each([
    { coverage: 'partial' }, { accountId: 'another-account' }, { checkedAt: NOW - 60001 }, { pageCount: 101 },
    { pageCount: 0, rooms: [{ room: '123' }] }, { rooms: [{ room: '123' }, { room: '123' }] },
  ])('refuses incomplete, stale or cross-account batch metadata %#', async patch => {
    const readFollowedRooms = vi.fn(async () => ({ accountId: 'account-1', checkedAt: NOW, coverage: 'all-pages', pageCount: 1, rooms: [], reason: null, ...patch }))
    const { actions, request } = setup([], { readFollowedRooms: readFollowedRooms as DouyuAutomationDependencies['readFollowedRooms'] })
    expect((await actions.run(task({ kind: 'followed-room-sign', target: { type: 'batch', source: 'followed-rooms' } }), signal())).status).not.toBe('succeeded')
    expect(request).not.toHaveBeenCalled()
  })

  it('enumerates every fish-bar page before the first ordinary sign', async () => {
    const { actions, request } = setup([directory(['99'], 2), directory(['100'], 2), head('99'), ok({ group_id: '99' }), head('99', 1), head('100', 1)])
    const input = yuba({ target: { type: 'batch', source: 'followed-yuba' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { total: 2, completed: 1 } })
    expect(request.mock.calls.slice(0, 2).map(([url]) => new URL(String(url)).searchParams.get('page'))).toEqual(['1', '2'])
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2, skipped: 1 } })
    expect(posts(request)).toHaveLength(1)
  })

  it.each([
    [directory(['99'], 101)],
    [directory(['99'], 2), directory(['100'], 3)],
    [directory(['99'], 2), directory(['99'], 2)],
    [directory(['99'], 2), directory([], 2)],
    [directory(['99'], 0)],
  ])('does not start an all-fish-bar write with unproven pagination %#', async (...responses) => {
    const { actions, request } = setup(responses)
    expect((await actions.run(yuba({ target: { type: 'batch', source: 'followed-yuba' } }), signal())).status).not.toBe('succeeded')
    expect(posts(request)).toHaveLength(0)
  })

  it('confirms fast sign and normally signs the remaining unsigned followed group', async () => {
    const { actions, request } = setup([directory(['99', '100']), { status_code: 200, data: 20 }, head('99', 1), head('100'), ok({}), head('100', 1)])
    const input = yuba({ target: { type: 'batch', source: 'followed-yuba' }, options: { yubaMode: 'fast' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 0 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 1, skipped: 1 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2 } })
    expect(posts(request).map(([url]) => new URL(String(url)).pathname)).toEqual(['/wb/v3/fastSign', '/ybapi/topic/sign'])
  })

  it('uses only the explicitly permitted number of already-owned supplement cards', async () => {
    const { actions, request } = setup([head('99'), ok({ supplementary_cards: 3 }), ok({ group_id: '99' }), ok({ supplementary_cards: 2 })])
    const input = yuba({ options: { yubaMode: 'supplement', maxSupplementCards: 1 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { evidence: 'official-state' } })
    expect(posts(request)).toHaveLength(1)
    expect(request.mock.calls.every(([url]) => !/buy|purchase|gift|exchange/.test(String(url)))).toBe(true)
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded' })
    expect(posts(request)).toHaveLength(1)
  })

  it('does not consume another card after an unknown supplement, even if the count decreased', async () => {
    const { actions, request } = setup([head('99'), ok({ supplementary_cards: 3 }), new Error('lost receipt'), head('99'), ok({ supplementary_cards: 2 })])
    const input = yuba({ options: { yubaMode: 'supplement', maxSupplementCards: 3 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user' })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user', message: expect.stringContaining('不会自动重发') })
    expect(posts(request)).toHaveLength(1)
  })

  it('keeps arena identities separate and uses the current official configuration', async () => {
    const { actions, request } = setup([arenaConfig(), ok({ rid: '123', awards: [{ name: 'Fixture reward', num: 1 }] }),
      arenaConfig('cardArena202610', '2440'), ok({ rid: '123', awards: [] })])
    expect(await actions.run(task({ kind: 'arena-sign', target: { type: 'room', room: '123' }, options: { arena: 'actqzs' } }), signal())).toMatchObject({ status: 'succeeded' })
    expect(await actions.run(task({ taskId: 'check-2', kind: 'arena-sign', target: { type: 'room', room: '123' }, options: { arena: 'cardArena' } }), signal())).toMatchObject({ status: 'succeeded' })
    expect(posts(request).map(([, init]) => new URLSearchParams(init?.body as string).get('activity_id'))).toEqual(['2439', '2440'])
    expect(request.mock.calls.filter(([url]) => String(url).includes('webconf')).every(([, init]) => !new Headers(init?.headers).has('cookie'))).toBe(true)
  })

  it.each(['fans-home-sign', 'diamond-fans-sign'] as const)('accepts official error=0 receipt on %s and rejects explicit unsigned status', async kind => {
    const okRun = setup([ok({})])
    expect(await okRun.actions.run(task({ kind, target: { type: 'room', room: '123' } }), signal())).toMatchObject({ status: 'succeeded', progress: { evidence: 'receipt-received' } })

    const rejectedRun = setup([ok({ is_signed: 0 })])
    const input = task({ kind, target: { type: 'room', room: '123' } })
    expect(await rejectedRun.actions.run(input, signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'unconfirmed' } })
    rejectedRun.actions.forget(input.taskId)
    expect(await rejectedRun.actions.run(input, signal())).toMatchObject({ status: 'waiting-user' })
    expect(posts(rejectedRun.request)).toHaveLength(1)
  })

  it('accepts official error=0 on followed-room-sign and skips ineligible or already-signed rooms in a batch', async () => {
    const readFollowedRooms = async (accountId: string) => ({
      accountId, checkedAt: NOW, coverage: 'all-pages' as const, pageCount: 1, reason: null,
      rooms: ['123', '456', '789'].map(room => ({ room, roomName: '', nickname: '', live: true, replay: null, startedAt: null, popularity: null, url: `https://www.douyu.com/${room}` })),
    })
    const { actions, request } = setup([
      { error: 635, msg: '今日已签到', data: [] },
      ok({}),
      ok({ rid: '789', is_checked: 0 }),
    ], { readFollowedRooms })
    const input = task({ kind: 'followed-room-sign', target: { type: 'batch', source: 'followed-rooms' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 1, skipped: 1, total: 3 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 2, skipped: 1, total: 3, evidence: 'receipt-received' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'unconfirmed' } })
    expect(posts(request)).toHaveLength(3)
  })

  it('signs yuba groups with dy-token without acf_yb_t, skips closed groups, and falls back from fastSign refusal', async () => {
    const noYubaCookie = 'acf_uid=42; acf_auth=fixture-auth; acf_biz=1; acf_stk=fixture-stk; acf_ct=1; acf_ltkid=fixture-ltk'
    const { actions, request } = setup([
      directory(['99', '100']),
      { status_code: 200, message: '没有7级以上的鱼吧', data: 0 },
      { status_code: 3002, message: '您访问的鱼吧被关闭', data: {} },
      head('100'),
      { status_code: 200, message: '', data: [] },
      head('100', 1),
    ], { cookieHeader: async () => noYubaCookie })
    const input = yuba({ target: { type: 'batch', source: 'followed-yuba' }, options: { yubaMode: 'fast' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 0, total: 2 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 1, skipped: 1, total: 2 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2, skipped: 1, total: 2 } })
    const signCall = posts(request).find(([url]) => String(url).includes('/ybapi/topic/sign'))!
    expect(new Headers(signCall[1]?.headers).get('dy-token')).toBe('42_1_fixture-stk_1_fixture-ltk')
    expect(new Headers(signCall[1]?.headers).get('dy-client')).toBe('pc')
    expect(signCall[1]?.body).toBe('group_id=100')
  })

  it('skips ineligible rooms in fans-home-sign batches and falls back to ctn=1 when acf_ccn is absent', async () => {
    const noCcnCookie = 'acf_uid=42; acf_auth=fixture-auth; acf_biz=1; acf_stk=fixture-stk; acf_ct=1; acf_ltkid=fixture-ltk'
    const { actions, request } = setup([
      { error: 1001, msg: '未拥有粉丝牌', data: null },
      { error: 0, msg: 'ok', data: [] },
    ], { cookieHeader: async () => noCcnCookie })
    const input = task({ kind: 'fans-home-sign', target: { type: 'batch', source: 'selected-rooms', rooms: ['123', '456'] } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 1, skipped: 1, total: 2 } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2, skipped: 1, total: 2 } })
    expect(new URLSearchParams(posts(request)[1]![1]?.body as string).get('ctn')).toBe('1')
    expect(new Headers(posts(request)[1]![1]?.headers).get('x-fy1-csrf-cookie')).toBe('acf_ccn=1')
  })

  it('allows a fresh explicit resume only after a definite write refusal', async () => {
    const { actions, request } = setup([{ error: 1020440010, data: {} }, ok({ sign_pl: [] })])
    expect(await actions.run(task(), signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'none' } })
    expect(await actions.run(task(), signal())).toMatchObject({ status: 'succeeded' })
    expect(posts(request)).toHaveLength(2)
  })

  it('does not erase a submitted sign when only its confirmation read requires verification', async () => {
    const { actions, request } = setup([head('99'), ok({}), { error: 1020440010, data: {} }, head('99')])
    expect(await actions.run(yuba(), signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'unconfirmed' } })
    expect(await actions.run(yuba(), signal())).toMatchObject({ status: 'waiting-user' })
    expect(posts(request)).toHaveLength(1)
  })

  it('never replays a submitted dy-token yuba sign via cookie fallback after a transient post-write identity failure', async () => {
    let cookieReads = 0
    const { actions, request } = setup([head('99'), ok({ group_id: '99' }), ok({ group_id: '99' }), head('99', 1)], {
      cookieHeader: async () => {
        cookieReads += 1
        // 1: run identity; 2-4: before head(); 5-6: dy-token POST pre-checks; 7: post-POST identity glitch
        if (cookieReads === 7) return ''
        return COOKIE
      },
    })
    expect(await actions.run(yuba(), signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'unconfirmed' } })
    expect(posts(request)).toHaveLength(1)
  })

  it('does not swallow post-write head eligibility errors as skipped in yuba batch mode', async () => {
    const { actions, request } = setup([
      directory(['99']),
      head('99'),
      { status_code: 200, message: '', data: [] },
      { status_code: 3002, message: '您访问的鱼吧被关闭', data: {} },
      head('99'),
    ])
    const input = yuba({ target: { type: 'batch', source: 'followed-yuba' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user', progress: { completed: 0, skipped: 0, evidence: 'unconfirmed' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user', message: expect.stringContaining('不会自动重发') })
    expect(posts(request)).toHaveLength(1)
  })

  it('does not accept a client receipt for another recipient account', async () => {
    const { actions, request } = setup([ok({ uid: '99', sign_pl: [] })])
    expect(await actions.run(task(), signal())).toMatchObject({ status: 'waiting-user', progress: { evidence: 'unconfirmed' } })
    expect(posts(request)).toHaveLength(1)
  })

  it('binds a resumed batch to the same account and token material', async () => {
    let cookie = COOKIE
    const { actions, request } = setup([directory(['99', '100']), head('99', 1)], { cookieHeader: async () => cookie })
    const input = yuba({ target: { type: 'batch', source: 'followed-yuba' } })
    expect(await actions.run(input, signal())).toMatchObject({ status: 'scheduled' })
    cookie = COOKIE.replace('acf_ct=1', 'acf_ct=2')
    expect(await actions.run(input, signal())).toMatchObject({ status: 'waiting-user', message: expect.stringContaining('登录') })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a successful client sign between different accounts', async () => {
    const { actions, request, cookieHeader } = setup([ok({ sign_pl: [] }), ok({ sign_pl: [] })])
    expect(await actions.run(task(), signal())).toMatchObject({ status: 'succeeded' })
    expect(await actions.run(task({ taskId: 'check-2', accountId: 'account-2' }), signal())).toMatchObject({ status: 'succeeded' })
    expect(posts(request)).toHaveLength(2)
    expect(cookieHeader.mock.calls.some(([id]) => id === 'account-2')).toBe(true)
  })

  it('can cancel during pagination without dispatching a late write', async () => {
    const controller = new AbortController()
    let release: (response: Response) => void = () => {}
    const request = vi.fn<typeof fetch>(() => new Promise(resolve => { release = resolve }))
    const { actions } = setup([], { request })
    const pending = actions.run(yuba({ target: { type: 'batch', source: 'followed-yuba' } }), controller.signal)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    release(Response.json(directory(['99'])))
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('holds the write slot through cancellation and never replays an unknown client sign', async () => {
    const controller = new AbortController()
    let release: (response: Response) => void = () => {}
    const request = vi.fn<typeof fetch>(() => new Promise(resolve => { release = resolve }))
    const { actions } = setup([], { request })
    const pending = actions.run(task(), controller.signal)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    controller.abort()
    expect(await actions.run(task({ taskId: 'check-2' }), signal())).toMatchObject({ status: 'waiting-user' })
    release(Response.json(ok({ sign_pl: [] })))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(await actions.run(task(), signal())).toMatchObject({ status: 'waiting-user' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('classifies HTML login failure, retired 404/error=8, fanshome 1006, and business error codes cleanly without false unknown-result', async () => {
    const logs: Array<{ level: string; message: string; detail?: unknown }> = []
    const log = (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => {
      logs.push({ level, message, detail })
    }

    // 1. client-sign returning HTML 登录信息获取失败 -> login refusal (never unknown-result), includes browser UA
    const htmlLogin = setup([
      new Response('<html><body><div class="txt">登录信息获取失败</div></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    ], { log })
    expect(await htmlLogin.actions.run(task(), signal())).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('登录'),
      progress: { evidence: 'none' },
    })
    const clientHeaders = new Headers(posts(htmlLogin.request)[0]![1]?.headers)
    expect(clientHeaders.get('user-agent')).toContain('Mozilla/5.0')
    expect(clientHeaders.has('origin')).toBe(false)

    // 2. retired HTTP 404 on diamond-fans-sign -> retired refusal (never unknown-result)
    const retired404 = setup([
      new Response(JSON.stringify({ status: 404, error: 'Not Found' }), { status: 404 }),
    ], { log })
    expect(await retired404.actions.run(task({ kind: 'diamond-fans-sign', target: { type: 'room', room: '123' } }), signal())).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('官方已下线'),
      progress: { evidence: 'none' },
    })

    // 3. retired error=8 on followed-room-sign -> retired refusal (never unknown-result)
    const readFollowedRooms = async (accountId: string) => ({
      accountId, checkedAt: NOW, coverage: 'all-pages' as const, pageCount: 1, reason: null,
      rooms: [{ room: '123', roomName: '', nickname: '', live: true, replay: null, startedAt: null, popularity: null, url: 'https://www.douyu.com/123' }],
    })
    const retiredErr8 = setup([{ error: 8, msg: '功能已下线', data: null }], { readFollowedRooms, log })
    expect(await retiredErr8.actions.run(task({ kind: 'followed-room-sign', target: { type: 'batch', source: 'followed-rooms' } }), signal())).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('官方已下线'),
      progress: { evidence: 'none' },
    })

    // 4. fanshome 1006 (非房间粉丝用户) -> skipped cleanly in batch
    const fans1006 = setup([{ error: 1006, msg: '签到失败', data: null }, ok({})], { log })
    const fansTask = task({ kind: 'fans-home-sign', target: { type: 'batch', source: 'selected-rooms', rooms: ['123', '456'] } })
    expect(await fans1006.actions.run(fansTask, signal())).toMatchObject({ status: 'scheduled', progress: { completed: 1, skipped: 1, total: 2 } })
    expect(await fans1006.actions.run(fansTask, signal())).toMatchObject({ status: 'succeeded', progress: { completed: 2, skipped: 1, total: 2 } })

    // 5. unclassified non-zero business error code (including negative) shows numeric error code
    //    WITHOUT clearing replay ledger (preserves anti-replay safety for supplement cards, etc.),
    //    and diagnostic logs never record raw upstream message text.
    const rejectedBiz = setup([{ error: -1, msg: 'SENSITIVE_TOKEN_ECHO_NEVER_LOG', data: null }], { log })
    expect(await rejectedBiz.actions.run(task(), signal())).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('错误码 -1'),
      progress: { evidence: 'unconfirmed' },
    })
    // Subsequent replay attempt must stay blocked by the replay ledger!
    expect(await rejectedBiz.actions.run(task(), signal())).toMatchObject({
      status: 'waiting-user',
      message: expect.stringContaining('不会自动重发'),
    })
    expect(posts(rejectedBiz.request)).toHaveLength(1)
    expect(logs.length).toBeGreaterThanOrEqual(4)
    expect(JSON.stringify(logs)).not.toContain('SENSITIVE_TOKEN_ECHO_NEVER_LOG')

    // 6. Truncated/non-JSON response or unenumerated error code carrying login text on yuba.douyu.com
    //    must NOT clear the replay ledger and must NOT replay via cookie fallback.
    const yubaNonJson = setup([
      head('99'),
      new Response('{"truncated":"请先登录', { status: 200, headers: { 'content-type': 'application/json' } }),
      ok({ group_id: '99' }),
    ], { log })
    expect(await yubaNonJson.actions.run(yuba(), signal())).toMatchObject({
      status: 'waiting-user',
      progress: { evidence: 'unconfirmed' },
    })
    expect(posts(yubaNonJson.request)).toHaveLength(1)

    for (const conflictPayload of [
      { error: -1, msg: '登录信息获取失败', data: null },
      { error: 9999, msg: '登录信息获取失败', data: null },
    ]) {
      const yubaConflict = setup([head('99'), conflictPayload, ok({ group_id: '99' })], { log })
      expect(await yubaConflict.actions.run(yuba(), signal())).toMatchObject({
        status: 'waiting-user',
        progress: { evidence: 'unconfirmed' },
      })
      expect(posts(yubaConflict.request)).toHaveLength(1)
    }

    // 7. client-sign error=6305 and fans-home-sign error=-1 with already-signed message are recognized
    //    as already signed (logged at info level), while public arena 404 probes stay silent.
    const benignLogs: Array<{ level: string; message: string; detail?: unknown }> = []
    const recordBenign = (level: 'info' | 'warn' | 'error', message: string, detail?: unknown) => {
      benignLogs.push({ level, message, detail })
    }
    const clientAlready = setup([{ error: 6305, msg: '', data: [] }], { log: recordBenign })
    expect(await clientAlready.actions.run(task(), signal())).toMatchObject({
      status: 'succeeded',
      message: '客户端今日已签到',
      progress: { completed: 1, total: 1, skipped: 1 },
    })

    const fansAlready = setup([{ error: -1, msg: '今日已签到', data: null }], { log: recordBenign })
    expect(await fansAlready.actions.run(
      task({ kind: 'fans-home-sign', target: { type: 'batch', source: 'selected-rooms', rooms: ['123'] } }),
      signal(),
    )).toMatchObject({
      status: 'succeeded',
      message: '共 1 项已跳过（今日已签到或暂不满足条件）',
      progress: { completed: 1, total: 1, skipped: 1 },
    })

    const arena404 = setup([
      new Response('Not Found', { status: 404 }),
      new Response('Not Found', { status: 404 }),
      new Response('Not Found', { status: 404 }),
    ], { log: recordBenign })
    expect(await arena404.actions.run(
      task({ kind: 'arena-sign', target: { type: 'room', room: '123' }, options: { arena: 'actqzs' } }),
      signal(),
    )).toMatchObject({ status: 'waiting-user' })

    expect(benignLogs).toHaveLength(2)
    expect(benignLogs.every(entry => entry.level === 'info')).toBe(true)
    expect(benignLogs.map(entry => entry.detail)).toEqual([
      { host: 'apiv2.douyucdn.cn', path: '/h5nc/sign/sendSign', status: 200, errorCode: 6305, category: 'already-signed' },
      { host: 'www.douyu.com', path: '/japi/interactnc/web/fanshome/sign', status: 200, errorCode: -1, category: 'already-signed' },
    ])
  })
})
