import { describe, expect, it, vi } from 'vitest'
import { BrowserLoginImport } from './browserLoginImport'
import { BrowserImportFixtures } from './browserImportFixtures'
import { BrowserImportError } from './browserImportError'

const id = '1'.repeat(32)
function fixture() {
  const data = new BrowserImportFixtures(); data.enable('accounts')
  const write = vi.fn(async () => ({}))
  const service = new BrowserLoginImport({ supported: true, discover: data.discover, closeBrowser: data.closeBrowser, read: data.read, verify: data.verify, write })
  return { data, service, write, scan: () => service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu', 'bilibili', 'huya', 'douyin', 'youtube'] }) }
}
describe('browser login import transactions', () => {
  it('returns one cancelled outcome per selection when cancelled before the first write', async () => {
    const context = fixture()
    const preview = await context.scan()
    const pending = context.service.apply({ previewId: id, accountIds: preview.accounts.map(account => account.id) })
    context.service.cancel(id)
    const result = await pending
    expect(result.outcomes).toHaveLength(5)
    expect(result.outcomes.every(outcome => !outcome.imported && outcome.message === '已取消，未导入')).toBe(true)
    expect(context.write).not.toHaveBeenCalled()
    context.service.dispose()
  })

  it('retains a completed write and stops every remaining item on cancellation', async () => {
    const context = fixture()
    const preview = await context.scan()
    context.write.mockImplementationOnce(async () => { context.service.cancel(id); return { accountId: 'default' } })
    const result = await context.service.apply({ previewId: id, accountIds: preview.accounts.map(account => account.id) })
    expect(result.outcomes[0]).toMatchObject({ platform: 'douyu', imported: true, accountId: 'default' })
    expect(result.outcomes.slice(1)).toHaveLength(4)
    expect(result.outcomes.slice(1).every(outcome => !outcome.imported && outcome.message === '已取消，未导入')).toBe(true)
    expect(context.write).toHaveBeenCalledOnce()
    context.service.dispose()
  })

  it('keeps in-flight cookie values until a write settles and reports its committed result', async () => {
    const context = fixture()
    let finish!: () => void
    let captured: import('./cookies').BrowserCookie[] = []
    const write: import('./browserLoginImport').BrowserLoginImportOptions['write'] = vi.fn(async (_platform, cookies) => {
      captured = cookies
      await new Promise<void>(resolve => { finish = resolve })
      return { accountId: 'default' }
    })
    const service = new BrowserLoginImport({ supported: true, discover: context.data.discover, read: context.data.read, verify: context.data.verify, write })
    const preview = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu', 'youtube'] })
    const pending = service.apply({ previewId: id, accountIds: preview.accounts.map(account => account.id) })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    service.cancel(id)
    expect(captured.every(cookie => cookie.value.length > 0)).toBe(true)
    finish()
    const result = await pending
    expect(result.outcomes).toMatchObject([{ platform: 'douyu', imported: true }, { platform: 'youtube', imported: false, message: '已取消，未导入' }])
    expect(captured.every(cookie => cookie.value === '')).toBe(true)
    expect(write).toHaveBeenCalledOnce()
    service.dispose(); context.service.dispose()
  })

  it('returns only account previews and writes only selected, reverified accounts once', async () => {
    const f = fixture()
    const preview = await f.scan()
    expect(preview.accounts).toHaveLength(5)
    expect(JSON.stringify(preview)).not.toContain('synthetic-session')
    expect(JSON.stringify(preview)).not.toContain('synthetic-edge')
    const selected = preview.accounts.filter(account => ['douyu', 'youtube'].includes(account.platform)).map(account => account.id)
    const result = await f.service.apply({ previewId: preview.id, accountIds: selected })
    expect(result.outcomes).toMatchObject([{ platform: 'douyu', imported: true }, { platform: 'youtube', imported: true }])
    expect(f.write).toHaveBeenCalledTimes(2)
    expect(f.data.verifyCount).toBe(7)
    await expect(f.service.apply({ previewId: preview.id, accountIds: selected })).rejects.toMatchObject({ code: 'browser-import-preview-expired' })
    f.service.dispose()
  })
  it('retains successful platforms when another platform is unavailable or fails saving', async () => {
    const f = fixture(); f.data.enable('mixed')
    f.write.mockImplementationOnce(async () => { throw new BrowserImportError('browser-import-storage-failed') })
    const preview = await f.scan()
    expect(preview.accounts.find(account => account.platform === 'huya')?.state).toBe('signed-out')
    expect(preview.accounts.find(account => account.platform === 'douyin')?.state).toBe('unavailable')
    const result = await f.service.apply({ previewId: id, accountIds: preview.accounts.filter(account => account.state === 'ready').map(account => account.id) })
    expect(result.outcomes.map(item => item.imported)).toEqual([false, true, true])
    f.service.dispose()
  })
  it('erases preview cookies on cancellation and rejects forged targets, paths, accounts and expired previews', async () => {
    const f = fixture()
    const preview = await f.scan()
    await expect(f.service.apply({ previewId: id, accountIds: [preview.accounts[0]!.id], douyuTarget: { kind: 'existing', accountId: '../other' } }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    await expect(f.service.apply({ previewId: id, accountIds: ['f'.repeat(32)] })).rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    expect(f.service.cancel(id)).toEqual({ cancelled: true })
    await expect(f.service.apply({ previewId: id, accountIds: [preview.accounts[0]!.id] })).rejects.toMatchObject({ code: 'browser-import-preview-expired' })
    expect(f.write).not.toHaveBeenCalled()
    await expect(f.service.scan({ requestId: id, profileId: '../Default', platforms: ['douyu'] })).rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    f.service.dispose()
  })
  it('does not save a session if its verified identity changes after preview', async () => {
    const f = fixture()
    const preview = await f.scan()
    f.data.verify = vi.fn(async () => ({ uid: '84', username: 'another-account' }))
    // The supplied verifier delegates to the fixture method so identity can change at runtime.
    const verify = vi.fn().mockResolvedValueOnce({ uid: '42', username: 'original' }).mockResolvedValueOnce({ uid: '84', username: 'other' })
    const service = new BrowserLoginImport({ supported: true, discover: f.data.discover, read: f.data.read, verify, write: f.write })
    const fresh = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu'] })
    const result = await service.apply({ previewId: id, accountIds: [fresh.accounts[0]!.id] })
    expect(result.outcomes[0]?.imported).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
    expect(preview.accounts[0]?.state).toBe('ready')
    service.dispose(); f.service.dispose()
  })
  it('cancels a pending read and prevents any subsequent write', async () => {
    const f = fixture()
    let finish!: (result: { cookies: []; skipped: number }) => void
    const service = new BrowserLoginImport({ supported: true, discover: f.data.discover,
      read: () => new Promise(resolve => { finish = resolve }), verify: f.data.verify, write: f.write })
    const promise = service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu'] })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    service.cancel(id); finish({ cookies: [], skipped: 0 })
    await expect(promise).rejects.toMatchObject({ code: 'browser-import-cancelled' })
    expect(f.write).not.toHaveBeenCalled()
    service.dispose(); f.service.dispose()
  })
  it('distinguishes failed authentication-cookie decryption from a signed-out Profile', async () => {
    const f = fixture()
    const service = new BrowserLoginImport({ supported: true, discover: f.data.discover,
      read: async () => ({ cookies: [], skipped: 2, decryptionFailedPlatforms: ['douyu'] }), verify: f.data.verify, write: f.write })
    const preview = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu', 'huya'] })
    expect(preview.accounts[0]).toMatchObject({ platform: 'douyu', state: 'unavailable' })
    expect(preview.accounts[1]).toMatchObject({ platform: 'huya', state: 'signed-out' })
    expect(f.write).not.toHaveBeenCalled()
    service.dispose(); f.service.dispose()
  })
  it('expires unconsumed previews after five minutes without touching saved accounts', async () => {
    const f = fixture()
    let now = 1000
    const service = new BrowserLoginImport({ supported: true, discover: f.data.discover, read: f.data.read,
      verify: f.data.verify, write: f.write, now: () => now })
    const preview = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu'] })
    now = preview.expiresAt + 1
    await expect(service.apply({ previewId: id, accountIds: [preview.accounts[0]!.id] }))
      .rejects.toMatchObject({ code: 'browser-import-preview-expired' })
    expect(f.write).not.toHaveBeenCalled()
    service.dispose(); f.service.dispose()
  })
  it('closes the resolved browser profile, guards concurrent operations, and rejects forged requests', async () => {
    const f = fixture()
    f.data.enable('locked')
    await expect(f.service.closeBrowser({ requestId: id, profileId: '../Edge' }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    await expect(f.service.closeBrowser({ requestId: id, profileId: 'a'.repeat(32) }))
      .rejects.toMatchObject({ code: 'browser-import-profile-missing' })
    expect(await f.service.closeBrowser({ requestId: id, profileId: 'e'.repeat(32) }))
      .toEqual({ status: 'closed', browserName: 'Microsoft Edge' })
    expect(f.data.closedBrowsers).toEqual(['Microsoft Edge'])
    const preview = await f.scan()
    expect(preview.accounts).toHaveLength(5)
    f.service.dispose()
  })
  it('cancels an in-flight browser close operation', async () => {
    const f = fixture()
    let finish!: (value: { status: 'closed'; browserName: string }) => void
    const service = new BrowserLoginImport({
      supported: true,
      discover: f.data.discover,
      closeBrowser: (_profile, signal) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new BrowserImportError('browser-import-cancelled')), { once: true })
        finish = resolve
      }),
      read: f.data.read,
      verify: f.data.verify,
      write: f.write,
    })
    const pending = service.closeBrowser({ requestId: id, profileId: 'e'.repeat(32) })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    await expect(service.closeBrowser({ requestId: '2'.repeat(32), profileId: 'e'.repeat(32) }))
      .rejects.toMatchObject({ code: 'browser-import-busy' })
    expect(service.cancel(id)).toEqual({ cancelled: true })
    await expect(pending).rejects.toMatchObject({ code: 'browser-import-cancelled' })
    service.dispose(); f.service.dispose()
  })

  it('forwards matched Douyin signing material on import and erases it after apply or cancel', async () => {
    const f = fixture()
    let receivedCrypt = ''
    let snapshotRef: import('../server/douyin/signingMaterial').DouyinSigningSnapshot | null | undefined
    const write: import('./browserLoginImport').BrowserLoginImportOptions['write'] = vi.fn(async (_platform, _cookies, _identity, _target, _signal, options) => {
      snapshotRef = options?.douyinSigning
      receivedCrypt = options?.douyinSigning?.cryptData ?? ''
      return { signingReady: Boolean(options?.douyinSigning) }
    })
    const service = new BrowserLoginImport({
      supported: true, discover: f.data.discover, read: f.data.read, verify: f.data.verify, write,
    })
    const preview = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyin'] })
    expect(JSON.stringify(preview)).not.toMatch(/PRIVATE KEY|synthetic-ticket/)
    const result = await service.apply({ previewId: id, accountIds: [preview.accounts[0]!.id] })
    expect(receivedCrypt).toContain('PRIVATE KEY')
    expect(result.outcomes).toEqual([
      { platform: 'douyin', imported: true, username: '测试抖音账号', signingReady: true, message: '已导入账号' },
    ])
    expect(snapshotRef?.cryptData).toBe('')
    expect(snapshotRef?.serverData).toBe('')
    service.dispose(); f.service.dispose()
  })

  it('scans and imports all six platforms including Twitch in a single batch', async () => {
    const f = fixture()
    const preview = await f.service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['douyu', 'bilibili', 'huya', 'douyin', 'youtube', 'twitch'] })
    expect(preview.accounts).toHaveLength(6)
    expect(preview.accounts.find(account => account.platform === 'twitch')).toMatchObject({ state: 'ready', username: '测试 Twitch 账号' })
    const result = await f.service.apply({ previewId: id, accountIds: preview.accounts.map(account => account.id) })
    expect(result.outcomes).toHaveLength(6)
    expect(result.outcomes.find(item => item.platform === 'twitch')).toMatchObject({ imported: true, username: '测试 Twitch 账号' })
    f.service.dispose()
  })

  it('supports manual cookie import on non-Windows while keeping automatic browser import Windows-only', async () => {
    const data = new BrowserImportFixtures()
    data.enable('accounts')
    const write = vi.fn(async () => ({}))
    const service = new BrowserLoginImport({
      supported: false,
      discover: data.discover,
      closeBrowser: data.closeBrowser,
      read: data.read,
      verify: data.verify,
      write,
    })

    expect(await service.sources()).toEqual({ supported: false, profiles: [] })
    await expect(service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['bilibili'] }))
      .rejects.toMatchObject({ code: 'browser-import-unsupported' })
    await expect(service.closeBrowser({ requestId: id, profileId: 'e'.repeat(32) }))
      .rejects.toMatchObject({ code: 'browser-import-unsupported' })

    const secret = 'MANUAL-NON-WIN-SECRET'
    const preview = await service.previewManual({
      requestId: id,
      platform: 'bilibili',
      rawText: `Cookie: DedeUserID=42; SESSDATA=${secret}`,
    })
    expect(preview).toMatchObject({
      id,
      platform: 'bilibili',
      format: 'header',
      skippedCount: 0,
      account: { platform: 'bilibili', state: 'ready', username: '测试哔哩哔哩账号', cookieCount: 2 },
    })
    expect(JSON.stringify(preview)).not.toContain(secret)

    const result = await service.apply({ previewId: id, accountIds: [preview.account.id] })
    expect(result.outcomes).toEqual([
      { platform: 'bilibili', imported: true, username: '测试哔哩哔哩账号', message: '已导入账号' },
    ])
    expect(write).toHaveBeenCalledOnce()
    service.dispose()
  })

  it('erases manual preview cookies on cancel, online expiration, or apply and surfaces Douyin signing guidance', async () => {
    let capturedCookies: import('./cookies').BrowserCookie[] = []
    const verify = vi.fn(async (platform: import('./cookies').LoginPlatform, cookies: import('./cookies').BrowserCookie[]): Promise<{ uid: string; username: string } | null> => {
      capturedCookies = cookies
      return { uid: '42', username: `测试-${platform}` }
    })
    const write = vi.fn(async (platform: import('./cookies').LoginPlatform) => (
      platform === 'douyin' ? { signingReady: false } : {}
    ))
    const service = new BrowserLoginImport({
      supported: false,
      read: async () => ({ cookies: [], skipped: 0 }),
      verify,
      write,
    })

    // Cancel erases in-memory cookie values immediately.
    const first = await service.previewManual({
      requestId: id,
      platform: 'douyu',
      rawText: 'acf_uid=42; acf_auth=SECRET-CANCEL-VALUE',
    })
    expect(capturedCookies.some(cookie => cookie.value === 'SECRET-CANCEL-VALUE')).toBe(true)
    expect(service.cancel(id)).toEqual({ cancelled: true })
    expect(capturedCookies.every(cookie => cookie.value === '')).toBe(true)
    await expect(service.apply({ previewId: id, accountIds: [first.account.id] }))
      .rejects.toMatchObject({ code: 'browser-import-preview-expired' })

    // Online invalidation during preview throws manual-cookie-expired and erases values.
    verify.mockResolvedValueOnce(null)
    await expect(service.previewManual({
      requestId: '2'.repeat(32),
      platform: 'huya',
      rawText: 'udb_uid=42; udb_biztoken=SECRET-EXPIRED-VALUE',
    })).rejects.toMatchObject({ code: 'manual-cookie-expired' })
    expect(capturedCookies.every(cookie => cookie.value === '')).toBe(true)

    // Douyin manual import reports the device-signing explanation and erases cookies after write.
    const douyinPreview = await service.previewManual({
      requestId: '3'.repeat(32),
      platform: 'douyin',
      rawText: 'sessionid=SECRET-DOUYIN-VALUE',
    })
    const douyinResult = await service.apply({ previewId: '3'.repeat(32), accountIds: [douyinPreview.account.id] })
    expect(douyinResult.outcomes).toEqual([
      {
        platform: 'douyin',
        imported: true,
        username: '测试-douyin',
        signingReady: false,
        message: '已导入账号。仅导入 Cookie 无法补全弹幕发送所需的设备签名授权，需通过应用内登录补全',
      },
    ])
    expect(capturedCookies.every(cookie => cookie.value === '')).toBe(true)

    // Online invalidation between preview and apply fails with manual-cookie-expired without writing.
    const req4 = '4'.repeat(32)
    verify.mockResolvedValueOnce({ uid: '42', username: '测试-twitch' }).mockResolvedValueOnce(null)
    const twitchPreview = await service.previewManual({
      requestId: req4,
      platform: 'twitch',
      rawText: 'auth-token=0123456789abcdefghijklmnopqrst',
    })
    write.mockClear()
    const expiredApply = await service.apply({ previewId: req4, accountIds: [twitchPreview.account.id] })
    expect(expiredApply.outcomes[0]).toMatchObject({
      platform: 'twitch',
      imported: false,
      message: 'Cookie 中的登录态已失效或过期，请在浏览器重新登录后再次导出',
    })
    expect(write).not.toHaveBeenCalled()
    expect(capturedCookies.every(cookie => cookie.value === '')).toBe(true)

    service.dispose()
  })

  it('reports detected defaultBrowser from sources() and tolerates detector errors', async () => {
    const data = new BrowserImportFixtures()
    data.enable('accounts')
    const write = vi.fn(async () => ({}))
    const withDefault = new BrowserLoginImport({
      supported: true,
      discover: data.discover,
      detectDefaultBrowser: async () => 'chrome',
      read: data.read,
      verify: data.verify,
      write,
    })
    expect(await withDefault.sources()).toMatchObject({ supported: true, defaultBrowser: 'chrome' })
    withDefault.dispose()

    const failingDetector = new BrowserLoginImport({
      supported: true,
      discover: data.discover,
      detectDefaultBrowser: async () => { throw new Error('registry unavailable') },
      read: data.read,
      verify: data.verify,
      write,
    })
    const fallbackSources = await failingDetector.sources()
    expect(fallbackSources.supported).toBe(true)
    expect(fallbackSources.defaultBrowser).toBeUndefined()
    failingDetector.dispose()
  })

  it('flags DBSC youtubeBoundSession in browser & manual previews and restricts youtubeKeepalive strictly to manual non-bound YouTube imports', async () => {
    const fixedNowMs = 2_000_000_000 * 1000
    const nowSec = fixedNowMs / 1000
    const data = new BrowserImportFixtures()
    data.enable('accounts')
    const write = vi.fn(async () => ({}))
    const verify = vi.fn(async (platform: import('./cookies').LoginPlatform) => ({ uid: 'u-yt', username: `账号-${platform}` }))

    const service = new BrowserLoginImport({
      supported: true,
      discover: data.discover,
      now: () => fixedNowMs,
      read: async () => ({
        skipped: 0,
        cookies: [
          { domain: '.youtube.com', path: '/', name: 'LOGIN_INFO', value: 'login-info-secret', secure: true, httpOnly: true, expirationDate: nowSec + 86400 },
          { domain: '.youtube.com', path: '/', name: 'SAPISID', value: 'sapisid-secret', secure: true, expirationDate: nowSec + 86400 },
          { domain: '.youtube.com', path: '/', name: '__Secure-1PSIDRTS', value: 'dbsc-token', secure: true, httpOnly: true, expirationDate: nowSec + 600 },
        ],
      }),
      verify,
      write,
    })

    // 1. Browser DB scan flags DBSC bound session and strictly rejects youtubeKeepalive: true.
    const browserPreview = await service.scan({ requestId: id, profileId: 'e'.repeat(32), platforms: ['youtube'] })
    expect(browserPreview.accounts[0]).toMatchObject({ platform: 'youtube', state: 'ready', youtubeBoundSession: true })
    await expect(service.apply({ previewId: id, accountIds: [browserPreview.accounts[0]!.id], youtubeKeepalive: true }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    await expect(service.apply({ previewId: id, accountIds: [browserPreview.accounts[0]!.id], youtubeKeepalive: 'yes' as unknown as boolean }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    expect(write).not.toHaveBeenCalled()
    service.cancel(id)

    // 2. Manual preview with DBSC short-TTL cookies flags youtubeBoundSession and rejects youtubeKeepalive: true.
    const reqBound = '2'.repeat(32)
    const boundNetscape = [
      '# Netscape HTTP Cookie File',
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 86400}\tLOGIN_INFO\tlogin-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 86400}\tSAPISID\tsapisid-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 600}\t__Secure-1PSIDTS\tshort-ts`,
    ].join('\n')
    const boundPreview = await service.previewManual({ requestId: reqBound, platform: 'youtube', rawText: boundNetscape })
    expect(boundPreview.account.youtubeBoundSession).toBe(true)
    await expect(service.apply({ previewId: reqBound, accountIds: [boundPreview.account.id], youtubeKeepalive: true }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    expect(write).not.toHaveBeenCalled()
    service.cancel(reqBound)

    // 3. Manual non-YouTube preview rejects youtubeKeepalive: true.
    const reqBili = '3'.repeat(32)
    const biliPreview = await service.previewManual({
      requestId: reqBili,
      platform: 'bilibili',
      rawText: 'Cookie: DedeUserID=42; SESSDATA=bili-secret',
    })
    await expect(service.apply({ previewId: reqBili, accountIds: [biliPreview.account.id], youtubeKeepalive: true }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    expect(write).not.toHaveBeenCalled()
    service.cancel(reqBili)

    // 4. Manual non-bound YouTube preview accepts youtubeKeepalive: true and forwards it to write().
    const reqManualYt = '4'.repeat(32)
    const standardNetscape = [
      '# Netscape HTTP Cookie File',
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 180 * 86400}\tLOGIN_INFO\tlogin-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 180 * 86400}\tSAPISID\tsapisid-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec + 180 * 86400}\t__Secure-1PSIDTS\tlong-ts`,
    ].join('\n')
    const ytPreview = await service.previewManual({ requestId: reqManualYt, platform: 'youtube', rawText: standardNetscape })
    expect(ytPreview.account.youtubeBoundSession).toBeUndefined()
    const outcome = await service.apply({ previewId: reqManualYt, accountIds: [ytPreview.account.id], youtubeKeepalive: true })
    expect(outcome.outcomes).toEqual([
      {
        platform: 'youtube',
        imported: true,
        username: '账号-youtube',
        message: '已导入账号（已开启后台自动续期，请勿在原无痕或独立窗口外继续使用该会话）',
      },
    ])
    expect(write).toHaveBeenCalledWith(
      'youtube',
      expect.any(Array),
      { uid: 'u-yt', username: '账号-youtube' },
      undefined,
      expect.any(AbortSignal),
      expect.objectContaining({ youtubeKeepalive: true }),
    )
    service.dispose()
  })

  it('re-evaluates DBSC TTL thresholds at apply() time (both before and after async verify) so borderline cookies cannot bypass keepalive rejection', async () => {
    let currentNowMs = 2_000_000_000 * 1000
    const initialNowSec = currentNowMs / 1000
    const write = vi.fn(async () => ({}))
    const verify = vi.fn(async () => ({ uid: 'u-yt', username: '临界号' }))
    const service = new BrowserLoginImport({
      supported: false,
      now: () => currentNowMs,
      read: async () => ({ cookies: [], skipped: 0 }),
      verify,
      write,
    })

    // 1. At preview time, __Secure-1PSIDTS has TTL = 1850s (> 1800s -> not flagged yet).
    const req1 = '5'.repeat(32)
    const borderlineNetscape = [
      '# Netscape HTTP Cookie File',
      `.youtube.com\tTRUE\t/\tTRUE\t${initialNowSec + 86400}\tLOGIN_INFO\tlogin-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${initialNowSec + 86400}\tSAPISID\tsapisid-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${initialNowSec + 1850}\t__Secure-1PSIDTS\tborderline-ts`,
    ].join('\n')
    const preview1 = await service.previewManual({ requestId: req1, platform: 'youtube', rawText: borderlineNetscape })
    expect(preview1.account.youtubeBoundSession).toBeUndefined()

    // 60 seconds pass before apply -> remaining TTL is now 1790s (<= 1800s -> DBSC bound).
    currentNowMs += 60 * 1000
    await expect(service.apply({ previewId: req1, accountIds: [preview1.account.id], youtubeKeepalive: true }))
      .rejects.toMatchObject({ code: 'browser-import-invalid-request' })
    expect(write).not.toHaveBeenCalled()
    service.cancel(req1)

    // 2. TTL crosses threshold DURING async verify -> apply() refuses to write keepalive.
    const req2 = '6'.repeat(32)
    const nowSec2 = currentNowMs / 1000
    const borderline2 = [
      '# Netscape HTTP Cookie File',
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec2 + 86400}\tLOGIN_INFO\tlogin-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec2 + 86400}\tSAPISID\tsapisid-secret`,
      `.youtube.com\tTRUE\t/\tTRUE\t${nowSec2 + 1805}\t__Secure-1PSIDTS\tborderline-ts-2`,
    ].join('\n')
    const preview2 = await service.previewManual({ requestId: req2, platform: 'youtube', rawText: borderline2 })
    expect(preview2.account.youtubeBoundSession).toBeUndefined()
    verify.mockImplementationOnce(async () => {
      currentNowMs += 10 * 1000 // crosses 1800s while verify() is in flight
      return { uid: 'u-yt', username: '临界号' }
    })
    const outcome2 = await service.apply({ previewId: req2, accountIds: [preview2.account.id], youtubeKeepalive: true })
    expect(outcome2.outcomes[0]?.imported).toBe(false)
    expect(write).not.toHaveBeenCalled()
    service.dispose()
  })
})
