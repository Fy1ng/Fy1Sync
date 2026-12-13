import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '../../app/apiClient'
import { forgetAll } from '../../app/remembered'
import type { LoginPlatform, LoginStatus } from '../../../electron/cookies'
import { IMPORT_PLATFORM_NAMES } from '../../../electron/browserImportContracts'
import { BrowserImportButton, BrowserLoginImportProvider, ManualCookieImportButton } from './BrowserLoginImport'

vi.mock('../../app/apiClient', () => ({
  apiClient: {
    listBrowserImportProfiles: vi.fn(),
    listDouyuAccounts: vi.fn(),
    previewBrowserLogins: vi.fn(),
    previewManualCookies: vi.fn(),
    closeImportBrowser: vi.fn(),
    importBrowserLogins: vi.fn(),
    cancelBrowserImport: vi.fn(),
    loginStatus: vi.fn(),
  },
}))

const signedOut = { loggedIn: false, cookieCount: 0, authKeysPresent: [], expiresAt: null, hasSessionCookies: false }
const makeStatus = (overrides: Partial<LoginStatus> = {}): LoginStatus => ({
  youtube: signedOut,
  twitch: signedOut,
  douyu: signedOut,
  bilibili: signedOut,
  huya: signedOut,
  douyin: signedOut,
  ...overrides,
})

beforeEach(() => {
  vi.mocked(apiClient.listBrowserImportProfiles).mockResolvedValue({ ok: true, value: { supported: false, profiles: [] } })
  vi.mocked(apiClient.listDouyuAccounts).mockResolvedValue({
    ok: true,
    value: {
      revision: 1,
      activeAccountId: 'default',
      accounts: [{ id: 'default', label: '默认账号', active: true, busy: false, login: { ...signedOut, nickname: '老斗鱼号' } }],
    },
  })
  vi.mocked(apiClient.cancelBrowserImport).mockResolvedValue({ ok: true, value: { cancelled: true } })
  vi.mocked(apiClient.loginStatus).mockResolvedValue({ ok: true, value: makeStatus() })
})

afterEach(() => {
  cleanup()
  forgetAll()
  vi.clearAllMocks()
})

describe('manual cookie import dialog', () => {
  it.each(['douyu', 'bilibili', 'huya', 'douyin', 'youtube', 'twitch'] as const)(
    'verifies, clears pasted secret text on success, and imports %s cookies',
    async (platform: LoginPlatform) => {
      const name = IMPORT_PLATFORM_NAMES[platform]
      const candidateId = 'a'.repeat(32)
      let previewId = ''
      vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => {
        previewId = args.requestId
        return {
          ok: true,
          value: {
            id: previewId,
            platform,
            format: 'header',
            expiresAt: Date.now() + 300_000,
            account: { id: candidateId, platform, state: 'ready', username: `测试${name}号`, cookieCount: 3 },
            skippedCount: 1,
          },
        }
      })
      vi.mocked(apiClient.importBrowserLogins).mockResolvedValue({
        ok: true,
        value: {
          outcomes: [{
            platform,
            imported: true,
            username: `测试${name}号`,
            message: platform === 'douyin'
              ? '已导入账号。仅导入 Cookie 无法补全弹幕发送所需的设备签名授权，需通过应用内登录补全'
              : '已导入账号',
          }],
        },
      })

      render(
        <BrowserLoginImportProvider>
          <ManualCookieImportButton platform={platform} />
        </BrowserLoginImportProvider>,
      )

      fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
      const dialog = await screen.findByRole('dialog', { name: `导入 ${name} Cookie` })

      if (platform === 'douyin') {
        expect(within(dialog).getByText('仅导入 Cookie 无法补全弹幕发送所需的设备签名授权，需通过应用内登录补全')).toBeInTheDocument()
      }

      const textarea = within(dialog).getByLabelText('Cookie 内容') as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'synthetic_cookie=secret_value' } })
      fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))

      await waitFor(() => expect(apiClient.previewManualCookies).toHaveBeenCalledWith({
        requestId: expect.any(String),
        platform,
        rawText: 'synthetic_cookie=secret_value',
      }))

      // Input textarea unmounts during preview (preventing undo-stack leaks) while offering「重新输入」recovery.
      await waitFor(() => expect(within(dialog).queryByLabelText('Cookie 内容')).toBeNull())
      expect(within(dialog).getByRole('button', { name: '重新输入' })).toBeInTheDocument()
      expect(within(dialog).getByText(`测试${name}号`)).toBeInTheDocument()
      expect(within(dialog).getByText(/已按 Cookie 请求头 解析 3 条有效 Cookie/)).toBeInTheDocument()

      if (platform === 'douyu') {
        const targetSelect = within(dialog).getByLabelText('斗鱼导入到')
        fireEvent.change(targetSelect, { target: { value: 'default' } })
      }

      fireEvent.click(within(dialog).getByRole('button', { name: '导入账号' }))
      await waitFor(() => expect(apiClient.importBrowserLogins).toHaveBeenCalledWith({
        previewId,
        accountIds: [candidateId],
        ...(platform === 'douyu' ? { douyuTarget: { kind: 'existing', accountId: 'default' } } : {}),
      }))
      expect(await within(dialog).findByText(/已导入账号/)).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: '完成' })).toBeInTheDocument()
      expect(dialog.textContent).not.toContain('secret_value')
    },
  )

  it('retains pasted text on verification failure so the user can edit and retry', async () => {
    vi.mocked(apiClient.previewManualCookies).mockResolvedValueOnce({
      ok: false,
      code: 'manual-cookie-missing-auth',
      message: '未找到所选平台的完整有效登录凭据，请确认已登录并导出全部 Cookie（含 HttpOnly 项）',
    })

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="bilibili" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 哔哩哔哩 Cookie' })
    const textarea = within(dialog).getByLabelText('Cookie 内容') as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: 'DedeUserID=42' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('未找到所选平台的完整有效登录凭据')
    expect(textarea.value).toBe('DedeUserID=42')
  })

  it('reads local Cookie files without echoing secrets into textarea and rejects oversized files before IPC', async () => {
    const candidateId = 'b'.repeat(32)
    vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => ({
      ok: true,
      value: {
        id: args.requestId,
        platform: 'huya',
        format: 'netscape',
        expiresAt: Date.now() + 300_000,
        account: { id: candidateId, platform: 'huya', state: 'ready', username: '文件导入虎牙号', cookieCount: 2 },
        skippedCount: 0,
      },
    }))

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="huya" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 虎牙 Cookie' })
    const fileInput = within(dialog).getByLabelText('选择 Cookie 文件') as HTMLInputElement

    // Oversized file (> 1 MB) must be rejected immediately before IPC.
    const oversized = new File(['x'.repeat(1024 * 1024 + 16)], 'huge.txt', { type: 'text/plain' })
    fireEvent.change(fileInput, { target: { files: [oversized] } })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('上限 1 MB')
    expect(apiClient.previewManualCookies).not.toHaveBeenCalled()

    // Valid file triggers verification without placing raw secrets into the textarea.
    const rawContent = '# Netscape HTTP Cookie File\n.huya.com\tTRUE\t/\tTRUE\t0\tudb_uid\t42\n#HttpOnly_.huya.com\tTRUE\t/\tTRUE\t0\tudb_biztoken\tfile-secret\n'
    const validFile = new File([rawContent], 'huya-cookies.txt', { type: 'text/plain' })
    Object.defineProperty(validFile, 'text', { value: async () => rawContent })
    fireEvent.change(fileInput, { target: { files: [validFile] } })

    await waitFor(() => expect(apiClient.previewManualCookies).toHaveBeenCalledWith({
      requestId: expect.any(String),
      platform: 'huya',
      rawText: rawContent,
    }))
    expect(await within(dialog).findByText('文件导入虎牙号')).toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Cookie 内容')).toBeNull()
    expect(dialog.textContent).not.toContain('file-secret')
  })

  it('requires manual-cookie-specific secondary confirmation when overwriting an official YouTube login', async () => {
    const candidateId = 'y'.repeat(32)
    vi.mocked(apiClient.loginStatus).mockResolvedValue({
      ok: true,
      value: makeStatus({
        youtube: { loggedIn: true, loginSource: 'official', cookieCount: 4, authKeysPresent: ['LOGIN_INFO', 'SAPISID'], expiresAt: null, hasSessionCookies: true },
      }),
    })
    vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => ({
      ok: true,
      value: {
        id: args.requestId,
        platform: 'youtube',
        format: 'json',
        expiresAt: Date.now() + 300_000,
        account: { id: candidateId, platform: 'youtube', state: 'ready', username: '手动 YouTube 频道', cookieCount: 5 },
        skippedCount: 0,
      },
    }))

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="youtube" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 YouTube Cookie' })
    fireEvent.change(within(dialog).getByLabelText('Cookie 内容'), { target: { value: 'LOGIN_INFO=a; SAPISID=b' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))

    const checkbox = await within(dialog).findByRole('checkbox', { name: '导入YouTube' })
    const importButton = within(dialog).getByRole('button', { name: '导入账号' })
    expect(checkbox).not.toBeChecked()
    expect(importButton).toBeDisabled()

    fireEvent.click(checkbox)
    const confirmBox = within(dialog).getByRole('alertdialog', { name: '确认勾选 YouTube 手动导入 Cookie' })
    expect(confirmBox).toHaveTextContent('手动导入 Cookie')
    expect(confirmBox.textContent).not.toContain('浏览器导入')
    expect(within(confirmBox).getByRole('button', { name: '暂不勾选' })).toHaveFocus()

    // Escape dismisses only the confirmation box.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(within(dialog).queryByRole('alertdialog')).toBeNull()
    expect(checkbox).not.toBeChecked()
    expect(checkbox).toHaveFocus()

    // Confirming enables import.
    fireEvent.click(checkbox)
    fireEvent.click(within(dialog).getByRole('button', { name: '确认勾选' }))
    expect(checkbox).toBeChecked()
    expect(importButton).toBeEnabled()
  })

  it('cancels unconsumed manual preview on close and omits manual-import switch button from browser import dialog', async () => {
    let previewId = ''
    vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => {
      previewId = args.requestId
      return {
        ok: true,
        value: {
          id: previewId,
          platform: 'bilibili',
          format: 'header',
          expiresAt: Date.now() + 300_000,
          account: { id: 'c'.repeat(32), platform: 'bilibili', state: 'ready', username: '待取消用户', cookieCount: 2 },
          skippedCount: 0,
        },
      }
    })

    render(
      <BrowserLoginImportProvider>
        <BrowserImportButton platform="bilibili" />
        <ManualCookieImportButton platform="bilibili" />
      </BrowserLoginImportProvider>,
    )

    // Non-Windows browser import dialog does not render a manual switch button.
    fireEvent.click(screen.getByRole('button', { name: '从浏览器导入' }))
    const browserDialog = await screen.findByRole('dialog', { name: '从浏览器导入 哔哩哔哩 账号' })
    await within(browserDialog).findByText('仅支持在 Windows 导入浏览器账号')
    expect(within(browserDialog).queryByRole('button', { name: '改用手动导入 Cookie' })).toBeNull()
    expect(within(browserDialog).queryByRole('button', { name: '手动导入 Cookie' })).toBeNull()
    fireEvent.click(within(browserDialog).getByRole('button', { name: '取消' }))

    // Manual cookie import opens directly and cancels unconsumed preview on close.
    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const manualDialog = await screen.findByRole('dialog', { name: '导入 哔哩哔哩 Cookie' })
    fireEvent.change(within(manualDialog).getByLabelText('Cookie 内容'), { target: { value: 'DedeUserID=42; SESSDATA=abc' } })
    fireEvent.click(within(manualDialog).getByRole('button', { name: '验证 Cookie' }))
    await within(manualDialog).findByText('待取消用户')

    fireEvent.click(within(manualDialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(apiClient.cancelBrowserImport).toHaveBeenCalledWith(previewId))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rejects empty files and surfaces file read failures without invoking IPC', async () => {
    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="twitch" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 Twitch Cookie' })
    const fileInput = within(dialog).getByLabelText('选择 Cookie 文件') as HTMLInputElement

    const emptyFile = new File(['   '], 'empty.txt', { type: 'text/plain' })
    Object.defineProperty(emptyFile, 'text', { value: async () => '   ' })
    fireEvent.change(fileInput, { target: { files: [emptyFile] } })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('所选文件内容为空')
    expect(apiClient.previewManualCookies).not.toHaveBeenCalled()

    const unreadable = new File(['abc'], 'broken.json', { type: 'application/json' })
    Object.defineProperty(unreadable, 'text', { value: async () => { throw new Error('EACCES') } })
    fireEvent.change(fileInput, { target: { files: [unreadable] } })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('读取所选 Cookie 文件失败')
    expect(apiClient.previewManualCookies).not.toHaveBeenCalled()
  })

  it('recovers cleanly to retryable states when verify or apply rejects unexpectedly', async () => {
    const candidateId = 'e'.repeat(32)
    vi.mocked(apiClient.previewManualCookies)
      .mockRejectedValueOnce(new Error('ipc disconnected'))
      .mockImplementationOnce(async (args) => ({
        ok: true,
        value: {
          id: args.requestId,
          platform: 'bilibili',
          format: 'header',
          expiresAt: Date.now() + 300_000,
          account: { id: candidateId, platform: 'bilibili', state: 'ready', username: '重试账号', cookieCount: 2 },
          skippedCount: 0,
        },
      }))
    vi.mocked(apiClient.importBrowserLogins).mockRejectedValueOnce(new Error('ipc write failed'))

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="bilibili" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 哔哩哔哩 Cookie' })
    const textarea = within(dialog).getByLabelText('Cookie 内容') as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: 'DedeUserID=42; SESSDATA=abc' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('验证 Cookie 失败，请检查网络后重试')
    expect(within(dialog).getByRole('button', { name: '验证 Cookie' })).toBeEnabled()
    expect(textarea.value).toBe('DedeUserID=42; SESSDATA=abc')

    // Retry verify succeeds, then apply rejects and returns to preview cleanly.
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('重试账号')
    const importBtn = within(dialog).getByRole('button', { name: '导入账号' })
    expect(importBtn).toBeEnabled()
    fireEvent.click(importBtn)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('导入账号失败，请重试')
    expect(within(dialog).getByRole('button', { name: '导入账号' })).toBeEnabled()
  })

  it('restores pasted text on preview expiration or failed import outcome via「重新输入」and clears only on final success', async () => {
    const candidateId = 'f'.repeat(32)
    vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => ({
      ok: true,
      value: {
        id: args.requestId,
        platform: 'bilibili',
        format: 'header',
        expiresAt: Date.now() + 300_000,
        account: { id: candidateId, platform: 'bilibili', state: 'ready', username: '过期恢复号', cookieCount: 3 },
        skippedCount: 0,
      },
    }))
    vi.mocked(apiClient.importBrowserLogins)
      .mockResolvedValueOnce({
        ok: false,
        code: 'browser-import-preview-expired',
        message: '账号预览已过期，请重新识别',
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          outcomes: [{ platform: 'bilibili', imported: false, username: '过期恢复号', message: '哔哩哔哩账号保存失败，原有账号已保留' }],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          outcomes: [{ platform: 'bilibili', imported: true, username: '过期恢复号', message: '已导入账号' }],
        },
      })

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="bilibili" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 哔哩哔哩 Cookie' })
    fireEvent.change(within(dialog).getByLabelText('Cookie 内容'), { target: { value: 'DedeUserID=42; SESSDATA=keep-for-retry' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('过期恢复号')

    // 1. Preview expired -> returns automatically to input with rawText intact.
    fireEvent.click(within(dialog).getByRole('button', { name: '导入账号' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('账号预览已过期')
    const restoredAfterExpire = within(dialog).getByLabelText('Cookie 内容') as HTMLTextAreaElement
    expect(restoredAfterExpire.value).toBe('DedeUserID=42; SESSDATA=keep-for-retry')

    // 2. Re-verify -> write fails with imported: false -> click「重新输入」-> rawText still intact!
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('过期恢复号')
    fireEvent.click(within(dialog).getByRole('button', { name: '导入账号' }))
    expect(await within(dialog).findByText(/保存失败/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '重新输入' }))
    const restoredAfterSaveFail = within(dialog).getByLabelText('Cookie 内容') as HTMLTextAreaElement
    expect(restoredAfterSaveFail.value).toBe('DedeUserID=42; SESSDATA=keep-for-retry')

    // 3. Re-verify and succeed -> completes and erases secrets.
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('过期恢复号')
    fireEvent.click(within(dialog).getByRole('button', { name: '导入账号' }))
    expect(await within(dialog).findByText(/已导入账号/)).toBeInTheDocument()
    expect(dialog.textContent).not.toContain('keep-for-retry')
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('always displays YouTube risk warning and incognito robots.txt guidance when signed out and hides it on result', async () => {
    const candidateId = 'd'.repeat(32)
    vi.mocked(apiClient.previewManualCookies).mockImplementation(async (args) => ({
      ok: true,
      value: {
        id: args.requestId,
        platform: 'youtube',
        format: 'netscape',
        expiresAt: Date.now() + 300_000,
        account: { id: candidateId, platform: 'youtube', state: 'ready', username: '无痕导出号', cookieCount: 4 },
        skippedCount: 0,
      },
    }))
    vi.mocked(apiClient.importBrowserLogins).mockResolvedValue({
      ok: true,
      value: { outcomes: [{ platform: 'youtube', imported: true, username: '无痕导出号', message: '已导入账号' }] },
    })

    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="youtube" />
      </BrowserLoginImportProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 YouTube Cookie' })
    const note = within(dialog).getByRole('note')
    expect(note).toHaveTextContent('独立窗口登录')
    expect(note).toHaveTextContent('https://www.youtube.com/robots.txt')
    const robotsLink = within(note).getByRole('link', { name: 'https://www.youtube.com/robots.txt' })
    expect(robotsLink).toHaveAttribute('href', 'https://www.youtube.com/robots.txt')
    expect(robotsLink).toHaveAttribute('target', '_blank')
    expect(robotsLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(note).toHaveTextContent('无痕/隐私窗口')
    expect(note).toHaveTextContent('代理出口')

    fireEvent.change(within(dialog).getByLabelText('Cookie 内容'), { target: { value: 'LOGIN_INFO=a; SAPISID=b' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('无痕导出号')
    // Guidance stays visible during preview.
    expect(within(dialog).getByRole('note')).toHaveTextContent('https://www.youtube.com/robots.txt')

    // Signed-out import stays checked without secondary overwrite confirmation.
    const importButton = within(dialog).getByRole('button', { name: '导入账号' })
    expect(importButton).toBeEnabled()
    fireEvent.click(importButton)
    await within(dialog).findByText(/已导入账号/)
    expect(within(dialog).queryByRole('note')).toBeNull()
  })

  it('offers unchecked-by-default keepalive opt-in for manual YouTube import and disables it for DBSC bound sessions', async () => {
    const standardId = '1'.repeat(32)
    const boundId = '2'.repeat(32)
    vi.mocked(apiClient.previewManualCookies)
      .mockImplementationOnce(async (args) => ({
        ok: true,
        value: {
          id: args.requestId,
          platform: 'youtube',
          format: 'netscape',
          expiresAt: Date.now() + 300_000,
          account: { id: standardId, platform: 'youtube', state: 'ready', username: '无痕标准号', cookieCount: 4 },
          skippedCount: 0,
        },
      }))
      .mockImplementationOnce(async (args) => ({
        ok: true,
        value: {
          id: args.requestId,
          platform: 'youtube',
          format: 'netscape',
          expiresAt: Date.now() + 300_000,
          account: { id: boundId, platform: 'youtube', state: 'ready', username: 'DBSC 绑定号', cookieCount: 4, youtubeBoundSession: true },
          skippedCount: 0,
        },
      }))
    vi.mocked(apiClient.importBrowserLogins).mockResolvedValue({
      ok: true,
      value: { outcomes: [{ platform: 'youtube', imported: true, username: '无痕标准号', message: '已导入账号（已开启后台自动续期，请勿在原无痕或独立窗口外继续使用该会话）' }] },
    })

    const { unmount } = render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="youtube" />
      </BrowserLoginImportProvider>,
    )

    // 1. Standard non-bound manual YouTube import: keepalive starts unchecked, opting in sends youtubeKeepalive: true.
    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const dialog = await screen.findByRole('dialog', { name: '导入 YouTube Cookie' })
    fireEvent.change(within(dialog).getByLabelText('Cookie 内容'), { target: { value: 'LOGIN_INFO=a; SAPISID=b' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '验证 Cookie' }))
    await within(dialog).findByText('无痕标准号')

    const keepaliveBox = within(dialog).getByRole('checkbox', { name: '开启 YouTube 后台自动续期' })
    expect(keepaliveBox).toBeEnabled()
    expect(keepaliveBox).not.toBeChecked()
    fireEvent.click(keepaliveBox)
    expect(keepaliveBox).toBeChecked()

    fireEvent.click(within(dialog).getByRole('button', { name: '导入账号' }))
    await within(dialog).findByText(/已开启后台自动续期/)
    expect(apiClient.importBrowserLogins).toHaveBeenCalledWith(expect.objectContaining({
      accountIds: [standardId],
      youtubeKeepalive: true,
    }))
    unmount()
    forgetAll()

    // 2. DBSC bound manual YouTube import: surfaces 10-minute warning and disables keepalive checkbox.
    vi.mocked(apiClient.importBrowserLogins).mockClear()
    render(
      <BrowserLoginImportProvider>
        <ManualCookieImportButton platform="youtube" />
      </BrowserLoginImportProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: '导入 Cookie' }))
    const boundDialog = await screen.findByRole('dialog', { name: '导入 YouTube Cookie' })
    fireEvent.change(within(boundDialog).getByLabelText('Cookie 内容'), { target: { value: 'LOGIN_INFO=a; SAPISID=b; __Secure-1PSIDRTS=c' } })
    fireEvent.click(within(boundDialog).getByRole('button', { name: '验证 Cookie' }))
    await within(boundDialog).findByText('DBSC 绑定号')
    expect(within(boundDialog).getByText(/硬件设备绑定（DBSC）短期票据.*约 10 分钟即失效/)).toBeInTheDocument()
    const boundKeepalive = within(boundDialog).getByRole('checkbox', { name: '开启 YouTube 后台自动续期' })
    expect(boundKeepalive).toBeDisabled()
    expect(boundKeepalive).not.toBeChecked()

    fireEvent.click(within(boundDialog).getByRole('button', { name: '导入账号' }))
    await waitFor(() => expect(apiClient.importBrowserLogins).toHaveBeenCalledWith(expect.not.objectContaining({
      youtubeKeepalive: true,
    })))
  })
})
