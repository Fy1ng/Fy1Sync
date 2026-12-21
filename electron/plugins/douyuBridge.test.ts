import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../../server/config'
import { DouyuPluginBridge } from './douyuBridge'
import { createPluginNetFetch } from '../../plugins/douyu-ex-pilot/src/backend/coreShim'
import type { DouyuAccountManager } from '../douyuAccounts'
import type { PluginBackendContext, PluginNetRequest } from '../../packages/plugin-sdk'

function createBridge(cookieHeader: string, fetchImpl: typeof fetch) {
  const accounts = {
    activeAccountId: 'acc-1',
    isBusy: () => false,
    cookieHeader: vi.fn(async () => cookieHeader),
    subscribeSnapshots: () => () => {},
    subscribe: () => () => {},
  } as unknown as DouyuAccountManager

  return new DouyuPluginBridge({
    userDataDir: 'C:\\temp',
    proxy: resolveConfig({}).proxy,
    accounts,
    resolveRoom: vi.fn() as never,
    fetchImpl,
    emitHostEvent: () => {},
  })
}

describe('DouyuPluginBridge CSRF cookie & Set-Cookie handling', () => {
  it('merges only allowlisted missing CSRF cookies on www.douyu.com, strips internal header, and preserves multiple Set-Cookie headers', async () => {
    let seenHeaders: Headers | null = null
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      seenHeaders = new Headers(init?.headers)
      const headers = new Headers()
      headers.append('set-cookie', 'cvl_csrf_token=tok123; Max-Age=300; Path=/')
      headers.append('set-cookie', 'other_cookie=abc; Path=/')
      return new Response('{"error":0,"data":{}}', { status: 200, headers })
    })
    const bridge = createBridge('acf_uid=42; acf_auth=real-auth', fetchImpl)

    const res = await bridge.netRequest(1, {
      url: 'https://www.douyu.com/japi/carnivalApi/sign/doSign',
      method: 'POST',
      douyuAccountId: 'acc-1',
      headers: {
        cookie: 'acf_uid=999; acf_auth=spoofed',
        'x-fy1-csrf-cookie': 'cvl_csrf_token=tok123; acf_ccn=1; acf_uid=999; acf_auth=spoofed',
      },
      body: 'csrfToken=tok123&signAlias=20250521OPFOY_qd2',
    })

    expect(seenHeaders!.get('x-fy1-csrf-cookie')).toBeNull()
    expect(seenHeaders!.get('cookie')).toBe('acf_uid=42; acf_auth=real-auth; cvl_csrf_token=tok123; acf_ccn=1')
    expect(res.headers['set-cookie']).toContain('cvl_csrf_token=tok123')
    expect(res.headers['set-cookie']).toContain('\nother_cookie=abc')
    bridge.dispose()
  })

  it('never overrides existing jar CSRF cookies and ignores supplemental CSRF on other hosts', async () => {
    const cookiesSent: string[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      cookiesSent.push(new Headers(init?.headers).get('cookie') ?? '')
      return Response.json({ error: 0, data: {} })
    })
    const bridge = createBridge('acf_uid=42; acf_ccn=jar-ccn', fetchImpl)

    await bridge.netRequest(1, {
      url: 'https://www.douyu.com/japi/interactnc/web/fanshome/sign',
      method: 'POST',
      douyuAccountId: 'acc-1',
      headers: { 'x-fy1-csrf-cookie': 'acf_ccn=override-attempt' },
    })
    await bridge.netRequest(1, {
      url: 'https://yuba.douyu.com/ybapi/topic/sign',
      method: 'POST',
      douyuAccountId: 'acc-1',
      headers: { 'x-fy1-csrf-cookie': 'cvl_csrf_token=wrong-host' },
    })

    expect(cookiesSent).toEqual([
      'acf_uid=42; acf_ccn=jar-ccn',
      'acf_uid=42; acf_ccn=jar-ccn',
    ])
    bridge.dispose()
  })
})

describe('createPluginNetFetch multipart & Set-Cookie fidelity', () => {
  it('serializes FormData as RFC 7578 multipart and reconstructs multiple Set-Cookie headers', async () => {
    const netRequest = vi.fn(async (_req: PluginNetRequest) => ({
      status: 200,
      ok: true,
      url: 'https://yuba.douyu.com/ybapi/topic/sign',
      headers: { 'content-type': 'application/json', 'set-cookie': 'a=1; Path=/\ncvl_csrf_token=tok999; Path=/' },
      bodyText: '{"status_code":200,"data":{}}',
      dispatched: true,
    }))
    const fakeCtx = { net: { request: netRequest } } as unknown as PluginBackendContext
    const pluginFetch = createPluginNetFetch(fakeCtx, () => 'acc-1')

    const form = new FormData()
    form.set('group_id', '99')
    form.set('cur_exp', '100')
    const response = await pluginFetch('https://yuba.douyu.com/ybapi/topic/sign', {
      method: 'POST',
      headers: { Cookie: 'acf_uid=42' },
      body: form,
    })

    const sent = netRequest.mock.calls[0]![0]
    expect(sent.douyuAccountId).toBe('acc-1')
    expect(sent.headers?.['content-type']).toMatch(/^multipart\/form-data; boundary=----Fy1SyncFormBoundary/)
    expect(sent.body).toContain('name="group_id"\r\n\r\n99')
    expect(sent.body).not.toContain('[object FormData]')
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'cvl_csrf_token=tok999; Path=/'])
  })
})
