import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CookieStore } from './cookies'
import {
  containedPath,
  ensurePrivateDirectory,
  LEGACY_COOKIES_DIR,
  LOGIN_COOKIES_DIR,
  migrateLegacyCookieDirectory,
  parseWindowsSddl,
  privateDirectory,
  validateWindowsAncestorReport,
  validateWindowsExistingUnmodifiedTarget,
  validateWindowsPrivateReport,
  isVerifiedWindowsVolumeRoot,
  verifyAndHardenExistingPrivateFile,
  verifyAndHardenExistingPrivateFileSync,
  verifyPrivateFilePermissions,
  WINDOWS_ADMINISTRATORS_SID,
  WINDOWS_SYSTEM_SID,
  WINDOWS_TRUSTED_INSTALLER_SID,
  writePrivateFileAtomic,
  type WindowsAclReport,
} from './privateStorage'

let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-storage-test-')) })
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

it('writes and reloads cookie data without a permission object', async () => {
  const store = new CookieStore(root)
  store.write('douyu', [
    { domain: '.douyu.com', name: 'acf_auth', value: 'synthetic', session: true },
    { domain: '.douyu.com', name: 'acf_uid', value: '1001', session: true },
  ])
  expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(true)
  expect(fs.existsSync(path.join(root, LEGACY_COOKIES_DIR))).toBe(false)
  const reloaded = new CookieStore(root)
  expect(await reloaded.cookieHeader('douyu')).toBe('acf_auth=synthetic; acf_uid=1001')
  expect((await reloaded.status()).douyu.loggedIn).toBe(true)
})

it('creates nested app directories and reuses existing directories', () => {
  const target = path.join(root, 'accounts', 'local', 'profile')
  expect(privateDirectory(root, target)).toBe(target)
  expect(fs.statSync(target).isDirectory()).toBe(true)
  expect(privateDirectory(root, target)).toBe(target)
})

it.each(['..', '../outside', '.'])('rejects a path outside or equal to the app root: %s', relative => {
  expect(() => containedPath(root, path.resolve(root, relative))).toThrow('账号数据路径无效')
})

it('rejects a directory symlink even when its destination remains inside the app root', () => {
  const target = path.join(root, 'original')
  fs.mkdirSync(target)
  const link = path.join(root, 'linked')
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => containedPath(root, path.join(link, 'cookies.txt'))).toThrow('账号数据路径无效')
  expect(() => privateDirectory(root, link)).toThrow('账号数据路径无效')
})

it('rejects a regular file as a directory component', () => {
  const file = path.join(root, 'file')
  fs.writeFileSync(file, '')
  expect(() => privateDirectory(root, file)).toThrow('账号数据路径无效')
})

describe('legacy cookies directory migration', () => {
  const netscapeCookie = (domain: string, name: string, value: string) =>
    `# Netscape HTTP Cookie File\n.${domain}\tTRUE\t/\tTRUE\t0\t${name}\t${value}\n`

  it('losslessly migrates legacy platform cookie files and douyin signing material and removes empty legacy dir', async () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.writeFileSync(path.join(legacyDir, 'douyu.txt'),
      '# Netscape HTTP Cookie File\n.douyu.com\tTRUE\t/\tTRUE\t0\tacf_uid\t1001\n.douyu.com\tTRUE\t/\tTRUE\t0\tacf_auth\tlegacy-token\n')
    fs.writeFileSync(path.join(legacyDir, 'douyin-signing.json'), '{"schemaVersion":1,"ciphertext":"AQ=="}')

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated.sort()).toEqual(['douyin-signing.json', 'douyu.txt'])
    expect(result.skipped).toEqual([])
    expect(result.removedLegacyDir).toBe(true)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(true)
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'douyin-signing.json'), 'utf8'))
      .toBe('{"schemaVersion":1,"ciphertext":"AQ=="}')

    const store = new CookieStore(root)
    expect(await store.cookieHeader('douyu')).toBe('acf_uid=1001; acf_auth=legacy-token')
    expect((await store.status()).douyu.loggedIn).toBe(true)
  })

  it.each([512 * 1024 + 1, 4 * 1024 * 1024])('migrates a %s-byte legacy cookie file intact', async size => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir)
    const header = '# Netscape HTTP Cookie File\n'
      + '.douyu.com\tTRUE\t/\tTRUE\t0\tacf_uid\t42\n'
      + '.douyu.com\tTRUE\t/\tTRUE\t0\tacf_auth\tlegacy-token\n'
    const row = '.douyu.com\tTRUE\t/\tTRUE\t0\tVISITOR\t'
    const original = Buffer.from(header + row + 'x'.repeat(size - header.length - row.length - 1) + '\n')
    fs.writeFileSync(path.join(legacyDir, 'douyu.txt'), original)

    expect(migrateLegacyCookieDirectory(root)).toEqual({ migrated: ['douyu.txt'], skipped: [], removedLegacyDir: true })
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.readFileSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt')).equals(original)).toBe(true)
    expect((await new CookieStore(root).status()).douyu).toMatchObject({ loggedIn: true, cookieCount: 3 })
  })

  it('auto-migrates legacy cookies directory on CookieStore construction', async () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.writeFileSync(path.join(legacyDir, 'bilibili.txt'),
      '# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tTRUE\t0\tDedeUserID\t42\n.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tlegacy-bili\n')

    const store = new CookieStore(root)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'bilibili.txt'))).toBe(true)
    expect((await store.status()).bilibili.loggedIn).toBe(true)
    expect(await store.cookieHeader('bilibili')).toBe('DedeUserID=42; SESSDATA=legacy-bili')
  })

  it('merges into an existing login-cookies directory keeping the newer file and removing stale legacy duplicate', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    const targetDir = path.join(root, LOGIN_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.mkdirSync(targetDir, { mode: 0o700 })

    const legacyNewer = path.join(legacyDir, 'youtube.txt')
    const targetOlder = path.join(targetDir, 'youtube.txt')
    fs.writeFileSync(targetOlder, netscapeCookie('youtube.com', 'SAPISID', 'older-target'))
    fs.writeFileSync(legacyNewer, netscapeCookie('youtube.com', 'SAPISID', 'newer-legacy'))
    fs.utimesSync(targetOlder, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    fs.utimesSync(legacyNewer, new Date(1_800_000_000_000), new Date(1_800_000_000_000))

    const legacyOlder = path.join(legacyDir, 'douyu.txt')
    const targetNewer = path.join(targetDir, 'douyu.txt')
    fs.writeFileSync(legacyOlder, netscapeCookie('douyu.com', 'acf_auth', 'older-legacy'))
    fs.writeFileSync(targetNewer, netscapeCookie('douyu.com', 'acf_auth', 'newer-target'))
    fs.utimesSync(legacyOlder, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    fs.utimesSync(targetNewer, new Date(1_800_000_000_000), new Date(1_800_000_000_000))

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated).toEqual(['youtube.txt'])
    expect(result.skipped).toEqual(['douyu.txt'])
    expect(result.removedLegacyDir).toBe(true)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.readFileSync(targetOlder, 'utf8')).toContain('newer-legacy')
    expect(fs.readFileSync(targetNewer, 'utf8')).toContain('newer-target')
  })

  it('never touches a regular file at `<root>/Cookies` (Chromium SQLite database)', () => {
    const chromiumDb = path.join(root, 'Cookies')
    const sentinel = 'SQLite format 3\0chromium-cookies-sentinel'
    fs.writeFileSync(chromiumDb, sentinel, 'utf8')

    const result = migrateLegacyCookieDirectory(root)
    expect(result).toEqual({ migrated: [], skipped: [], removedLegacyDir: false })
    expect(fs.readFileSync(chromiumDb, 'utf8')).toBe(sentinel)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR))).toBe(false)

    // CookieStore operations also succeed alongside Chromium's `Cookies` file.
    const store = new CookieStore(root)
    store.write('douyu', [{ domain: '.douyu.com', name: 'acf_auth', value: 'synthetic', session: true }])
    expect(fs.readFileSync(chromiumDb, 'utf8')).toBe(sentinel)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(true)
  })

  it('never follows or removes a symlink/junction at `<root>/cookies` or `<root>/login-cookies`', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'app-storage-outside-'))
    try {
      const outsideCookie = path.join(outside, 'douyu.txt')
      fs.writeFileSync(outsideCookie, netscapeCookie('douyu.com', 'acf_auth', 'external'))
      fs.symlinkSync(outside, path.join(root, LEGACY_COOKIES_DIR), process.platform === 'win32' ? 'junction' : 'dir')

      const result = migrateLegacyCookieDirectory(root)
      expect(result).toEqual({ migrated: [], skipped: [], removedLegacyDir: false })
      expect(fs.existsSync(outsideCookie)).toBe(true)
      expect(fs.lstatSync(path.join(root, LEGACY_COOKIES_DIR)).isSymbolicLink()).toBe(true)
      expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR))).toBe(false)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('refuses migration when destination `<root>/login-cookies` is a symlink/junction', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'app-storage-outside-dst-'))
    try {
      const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
      fs.mkdirSync(legacyDir, { mode: 0o700 })
      fs.writeFileSync(path.join(legacyDir, 'douyu.txt'), netscapeCookie('douyu.com', 'acf_auth', 'keep-safe'))
      fs.symlinkSync(outside, path.join(root, LOGIN_COOKIES_DIR), process.platform === 'win32' ? 'junction' : 'dir')

      const result = migrateLegacyCookieDirectory(root)
      expect(result.migrated).toEqual([])
      expect(result.skipped).toEqual(['douyu.txt'])
      expect(result.removedLegacyDir).toBe(false)
      expect(fs.readdirSync(outside)).toEqual([])
      expect(fs.existsSync(path.join(legacyDir, 'douyu.txt'))).toBe(true)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('preserves unknown files inside legacy `<root>/cookies` without deleting them', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.writeFileSync(path.join(legacyDir, 'douyu.txt'), netscapeCookie('douyu.com', 'acf_auth', 'moved'))
    fs.writeFileSync(path.join(legacyDir, 'user-note.txt'), 'keep-me')

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated).toEqual(['douyu.txt'])
    expect(result.skipped).toEqual(['user-note.txt'])
    expect(result.removedLegacyDir).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(true)
    expect(fs.readFileSync(path.join(legacyDir, 'user-note.txt'), 'utf8')).toBe('keep-me')
  })

  it('cleans up leftover yt-dlp temp directory inside legacy `<root>/cookies` so legacy dir can be removed', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    const leftover = path.join(legacyDir, 'yt-dlp-abc123')
    fs.mkdirSync(leftover, { recursive: true })
    fs.writeFileSync(path.join(leftover, 'cookies.txt'), netscapeCookie('youtube.com', 'SAPISID', 'temp'))
    fs.writeFileSync(path.join(legacyDir, 'youtube.txt'), netscapeCookie('youtube.com', 'SAPISID', 'saved'))

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated).toEqual(['youtube.txt'])
    expect(result.skipped).toEqual([])
    expect(result.removedLegacyDir).toBe(true)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR, 'youtube.txt'))).toBe(true)
  })

  it('does not touch a legacy `<root>/cookies` directory that contains only unrelated files', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.writeFileSync(path.join(legacyDir, 'unrelated.dat'), 'foreign')

    const result = migrateLegacyCookieDirectory(root)
    expect(result).toEqual({ migrated: [], skipped: ['unrelated.dat'], removedLegacyDir: false })
    expect(fs.readFileSync(path.join(legacyDir, 'unrelated.dat'), 'utf8')).toBe('foreign')
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR))).toBe(false)
  })

  it('removes an empty legacy `<root>/cookies` directory without creating `<root>/login-cookies`', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })

    const result = migrateLegacyCookieDirectory(root)
    expect(result).toEqual({ migrated: [], skipped: [], removedLegacyDir: true })
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.existsSync(path.join(root, LOGIN_COOKIES_DIR))).toBe(false)
  })

  it('cleans up stale atomic-write temp files and skips hard-linked entries safely', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    const staleTemp = '.youtube-12345678-1234-1234-1234-123456789abc.tmp'
    fs.writeFileSync(path.join(legacyDir, staleTemp), 'interrupted-write')

    const aliased = path.join(legacyDir, 'huya.txt')
    const outsideAlias = path.join(root, 'hardlink-alias.txt')
    fs.writeFileSync(aliased, netscapeCookie('huya.com', 'udb_uid', '1'))
    fs.linkSync(aliased, outsideAlias)

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated).toEqual([])
    expect(result.skipped).toEqual(['huya.txt'])
    expect(result.removedLegacyDir).toBe(false)
    expect(fs.existsSync(path.join(legacyDir, staleTemp))).toBe(false)
    expect(fs.existsSync(outsideAlias)).toBe(true)
  })

  it('never overwrites a non-empty target file with a newer 0-byte legacy duplicate', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    const targetDir = path.join(root, LOGIN_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.mkdirSync(targetDir, { mode: 0o700 })

    const legacyEmpty = path.join(legacyDir, 'douyu.txt')
    const targetValid = path.join(targetDir, 'douyu.txt')
    fs.writeFileSync(targetValid, netscapeCookie('douyu.com', 'acf_auth', 'valid-token'))
    fs.writeFileSync(legacyEmpty, '')
    fs.utimesSync(targetValid, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    fs.utimesSync(legacyEmpty, new Date(1_900_000_000_000), new Date(1_900_000_000_000))

    const result = migrateLegacyCookieDirectory(root)
    expect(result.migrated).toEqual([])
    expect(result.skipped).toEqual(['douyu.txt'])
    expect(result.removedLegacyDir).toBe(true)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.readFileSync(targetValid, 'utf8')).toContain('valid-token')
  })

  it('auto-migrates legacy cookies inside Douyu multi-account subdirectories via CookieStore', async () => {
    const accountRoot = path.join(root, 'douyu', 'account-data', '11111111-1111-4111-8111-111111111111')
    const legacyDir = path.join(accountRoot, LEGACY_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      path.join(legacyDir, 'douyu.txt'),
      '# Netscape HTTP Cookie File\n.douyu.com\tTRUE\t/\tTRUE\t0\tacf_uid\t2002\n.douyu.com\tTRUE\t/\tTRUE\t0\tacf_auth\tsub-account-token\n',
    )

    const store = new CookieStore(accountRoot)
    expect(fs.existsSync(legacyDir)).toBe(false)
    expect(fs.existsSync(path.join(accountRoot, LOGIN_COOKIES_DIR, 'douyu.txt'))).toBe(true)
    expect(await store.cookieHeader('douyu')).toBe('acf_uid=2002; acf_auth=sub-account-token')
    expect((await store.status()).douyu.loggedIn).toBe(true)
  })

  it('never overwrites a valid target with a newer header-only or corrupt legacy file, and retries transient EBUSY', () => {
    const legacyDir = path.join(root, LEGACY_COOKIES_DIR)
    const targetDir = path.join(root, LOGIN_COOKIES_DIR)
    fs.mkdirSync(legacyDir, { mode: 0o700 })
    fs.mkdirSync(targetDir, { mode: 0o700 })

    const targetDouyu = path.join(targetDir, 'douyu.txt')
    const legacyHeaderOnly = path.join(legacyDir, 'douyu.txt')
    fs.writeFileSync(targetDouyu, netscapeCookie('douyu.com', 'acf_auth', 'valid-token'))
    fs.writeFileSync(legacyHeaderOnly, '# Netscape HTTP Cookie File\n# Managed by Fy1Sync. Do not edit manually.\n')
    fs.utimesSync(targetDouyu, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    fs.utimesSync(legacyHeaderOnly, new Date(1_900_000_000_000), new Date(1_900_000_000_000))

    const targetBili = path.join(targetDir, 'bilibili.txt')
    const legacyCorrupt = path.join(legacyDir, 'bilibili.txt')
    fs.writeFileSync(targetBili, netscapeCookie('bilibili.com', 'SESSDATA', 'valid-bili'))
    fs.writeFileSync(legacyCorrupt, 'corrupt-binary-garbage\tnot-seven-columns\n')
    fs.utimesSync(targetBili, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    fs.utimesSync(legacyCorrupt, new Date(1_900_000_000_000), new Date(1_900_000_000_000))

    const legacyYoutube = path.join(legacyDir, 'youtube.txt')
    fs.writeFileSync(legacyYoutube, netscapeCookie('youtube.com', 'SAPISID', 'migrated-after-retry'))

    const realRename = fs.renameSync
    let busyOnce = true
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (busyOnce) {
        busyOnce = false
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return realRename(src, dst)
    })

    try {
      const result = migrateLegacyCookieDirectory(root)
      expect(result.migrated).toEqual(['youtube.txt'])
      expect(result.skipped.sort()).toEqual(['bilibili.txt', 'douyu.txt'])
      expect(result.removedLegacyDir).toBe(true)
      expect(renameSpy).toHaveBeenCalledTimes(2)
      expect(fs.readFileSync(targetDouyu, 'utf8')).toContain('valid-token')
      expect(fs.readFileSync(targetBili, 'utf8')).toContain('valid-bili')
      expect(fs.readFileSync(path.join(targetDir, 'youtube.txt'), 'utf8')).toContain('migrated-after-retry')
    } finally {
      renameSpy.mockRestore()
    }
  })
})

describe('private ACL parsing and kernel-atomic storage verification', () => {
  const userSid = 'S-1-5-21-1000-2000-3000-1001'
  const otherUserSid = 'S-1-5-21-1000-2000-3000-1002'
  const fullRights = 0x1f01ff

  const report = (overrides: Partial<WindowsAclReport>): WindowsAclReport => ({
    reparse: false,
    ownerSid: userSid,
    protected: true,
    rules: [
      { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 0, propagation: 0, inherited: false },
      { sid: WINDOWS_SYSTEM_SID, type: 'Allow', rights: fullRights, inheritance: 0, propagation: 0, inherited: false },
    ],
    sddl: `O:${userSid}D:P(A;;FA;;;${userSid})(A;;FA;;;SY)`,
    ...overrides,
  })

  it('parses valid protected SDDL and fails closed on unknown ACE types, flags or trustees', () => {
    const parsed = parseWindowsSddl(`O:${userSid}G:SYD:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;SY)`)
    expect(parsed.ownerSid).toBe(userSid)
    expect(parsed.protected).toBe(true)
    expect(parsed.aces).toHaveLength(2)
    expect(parsed.aces[1]?.trusteeSid).toBe(WINDOWS_SYSTEM_SID)

    for (const invalid of [
      '',
      'D:P(A;;FA;;;SY)',
      `O:ZZD:P(A;;FA;;;${userSid})`,
      `O:${userSid}D:P(XA;;FA;;;${userSid};(Member_of {SID(WD)}))`,
      `O:${userSid}D:P(A;ZZ;FA;;;${userSid})`,
      `O:${userSid}D:P(A;;ZZ;;;${userSid})`,
      `O:${userSid}D:P(A;;FA;;;ZZ)`,
    ]) {
      expect(() => parseWindowsSddl(invalid)).toThrow('私有存储权限校验失败')
    }
  })

  it('validates protected file and directory reports while rejecting inheritance, foreign owners or broad trustees', () => {
    expect(() => validateWindowsPrivateReport(report({}), 'file', userSid, userSid)).not.toThrow()
    expect(() => validateWindowsPrivateReport(report({
      rules: [
        { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: WINDOWS_SYSTEM_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
      ],
      sddl: `O:${userSid}D:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;SY)`,
    }), 'directory', userSid, userSid)).not.toThrow()

    // Missing OI/CI on directory is rejected.
    expect(() => validateWindowsPrivateReport(report({}), 'directory', userSid, userSid)).toThrow('私有存储权限校验失败')
    // Unprotected DACL or inherited ACE is rejected.
    expect(() => validateWindowsPrivateReport(report({ protected: false, sddl: `O:${userSid}D:(A;;FA;;;${userSid})` }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsPrivateReport(report({ sddl: `O:${userSid}D:P(A;ID;FA;;;${userSid})(A;;FA;;;SY)` }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
    // Broad trustee (Everyone / Authenticated Users / another user) is rejected.
    expect(() => validateWindowsPrivateReport(report({
      sddl: `O:${userSid}D:P(A;;FA;;;${userSid})(A;;FR;;;WD)`,
    }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsPrivateReport(report({
      sddl: `O:${userSid}D:P(A;;FA;;;${userSid})(A;;FR;;;${otherUserSid})`,
    }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
    // Foreign owner is rejected.
    expect(() => validateWindowsPrivateReport(report({
      ownerSid: otherUserSid,
      sddl: `O:${otherUserSid}D:P(A;;FA;;;${userSid})(A;;FA;;;SY)`,
    }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
    // Reparse point is rejected.
    expect(() => validateWindowsPrivateReport(report({ reparse: true }), 'file', userSid, userSid)).toThrow('私有存储权限校验失败')
  })

  it('validates ancestor chains including stock C:\\ and rejects shared writable parents', () => {
    // Stock Windows C:\ owned by TrustedInstaller with Authenticated Users AppendData (LC = 0x4) only.
    const volumeRoot: WindowsAclReport = {
      isRoot: true,
      reparse: false,
      ownerSid: WINDOWS_TRUSTED_INSTALLER_SID,
      protected: false,
      rules: [
        { sid: WINDOWS_SYSTEM_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: WINDOWS_ADMINISTRATORS_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: 'S-1-5-11', type: 'Allow', rights: 0x4, inheritance: 0, propagation: 0, inherited: false },
      ],
      sddl: `O:${WINDOWS_TRUSTED_INSTALLER_SID}D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;LC;;;AU)`,
    }
    expect(() => validateWindowsAncestorReport(volumeRoot, 'root', userSid, userSid)).not.toThrow()
    // The same LC (AppendData) on a non-root directory (e.g. C:\Shared) must be rejected.
    expect(() => validateWindowsAncestorReport({ ...volumeRoot, isRoot: false }, 'operationDir', userSid, userSid)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsAncestorReport({ ...volumeRoot, isRoot: false }, 'ancestor', userSid, userSid)).toThrow('私有存储权限校验失败')

    const modifyRoot: WindowsAclReport = {
      ...volumeRoot,
      rules: [
        ...volumeRoot.rules.slice(0, 2),
        { sid: 'S-1-5-11', type: 'Allow', rights: 0x1301bf, inheritance: 0, propagation: 0, inherited: false },
      ],
      sddl: `O:${WINDOWS_TRUSTED_INSTALLER_SID}D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1301bf;;;AU)`,
    }
    expect(() => validateWindowsAncestorReport(modifyRoot, 'root', userSid, userSid)).not.toThrow()
    expect(() => validateWindowsAncestorReport({ ...modifyRoot, isRoot: false }, 'ancestor', userSid, userSid)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsAncestorReport({ ...modifyRoot, isRoot: false }, 'operationDir', userSid, userSid)).toThrow('私有存储权限校验失败')
    for (const [rights, sddlRights] of [[0x40, 'DT'], [0x40000, 'WD'], [0x80000, 'WO'], [0x10000000, 'GA'], [0x40000000, 'GW']] as const) {
      expect(() => validateWindowsAncestorReport({
        ...volumeRoot,
        rules: [
          ...volumeRoot.rules.slice(0, 2),
          { sid: 'S-1-5-11', type: 'Allow', rights, inheritance: 0, propagation: 0, inherited: false },
        ],
        sddl: `O:${WINDOWS_TRUSTED_INSTALLER_SID}D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;${sddlRights};;;AU)`,
      }, 'root', userSid, userSid)).toThrow('私有存储权限校验失败')
    }
    expect(isVerifiedWindowsVolumeRoot({ ...modifyRoot, path: undefined })).toBe(false)
    expect(isVerifiedWindowsVolumeRoot({ ...modifyRoot, path: '\\\\server\\share\\' })).toBe(false)
    expect(isVerifiedWindowsVolumeRoot({ ...modifyRoot, path: 'C:\\Users' })).toBe(false)
    expect(isVerifiedWindowsVolumeRoot({ ...modifyRoot, isRoot: false, path: 'C:\\' })).toBe(false)
    expect(isVerifiedWindowsVolumeRoot({ ...modifyRoot, path: path.parse(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : process.cwd()).root })).toBe(process.platform === 'win32')

    // Read-only peer accounts on parent/profile directories (RX / LO) are permitted.
    const userTempParent: WindowsAclReport = {
      reparse: false,
      ownerSid: userSid,
      protected: false,
      rules: [
        { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: otherUserSid, type: 'Allow', rights: 0x1200a9, inheritance: 3, propagation: 0, inherited: false },
      ],
      sddl: `O:${userSid}D:(A;OICI;FA;;;${userSid})(A;OICI;0x1200a9;;;${otherUserSid})`,
    }
    expect(() => validateWindowsAncestorReport(userTempParent, 'operationDir', userSid, userSid)).not.toThrow()

    // Non-trusted principal with DeleteSubdirectoriesAndFiles (DC) or WriteData on ancestor is rejected.
    const sharedParent: WindowsAclReport = {
      reparse: false,
      ownerSid: WINDOWS_ADMINISTRATORS_SID,
      protected: false,
      rules: [
        { sid: 'S-1-5-32-545', type: 'Allow', rights: 0x40, inheritance: 0, propagation: 0, inherited: false },
      ],
      sddl: `O:BAD:(A;;DC;;;BU)`,
    }
    expect(() => validateWindowsAncestorReport(sharedParent, 'ancestor', userSid, userSid)).toThrow('私有存储权限校验失败')
    // Untrusted owner on ancestor is rejected.
    expect(() => validateWindowsAncestorReport({
      ...userTempParent,
      ownerSid: otherUserSid,
      sddl: `O:${otherUserSid}D:(A;OICI;FA;;;${userSid})`,
    }, 'ancestor', userSid, userSid)).toThrow('私有存储权限校验失败')
  })

  it('validates existing unmodified targets before trusting or hardening them', () => {
    const inheritedReadable: WindowsAclReport = {
      reparse: false,
      ownerSid: userSid,
      protected: false,
      rules: [
        { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 0, propagation: 0, inherited: true },
        { sid: otherUserSid, type: 'Allow', rights: 0x1200a9, inheritance: 0, propagation: 0, inherited: true },
      ],
      sddl: `O:${userSid}D:(A;ID;FA;;;${userSid})(A;ID;0x1200a9;;;${otherUserSid})`,
    }
    expect(() => validateWindowsExistingUnmodifiedTarget(inheritedReadable, userSid, userSid)).not.toThrow()

    const peerWritable: WindowsAclReport = {
      ...inheritedReadable,
      rules: [
        { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 0, propagation: 0, inherited: true },
        { sid: otherUserSid, type: 'Allow', rights: 0x1201bf, inheritance: 0, propagation: 0, inherited: true },
      ],
      sddl: `O:${userSid}D:(A;ID;FA;;;${userSid})(A;ID;0x1201bf;;;${otherUserSid})`,
    }
    expect(() => validateWindowsExistingUnmodifiedTarget(peerWritable, userSid, userSid)).toThrow('私有存储权限校验失败')
  })

  it('resolves Windows built-in Administrator (LA / RID -500) SDDL aliases while rejecting spoofed RIDs or foreign LA', () => {
    const builtInAdminSid = 'S-1-5-21-1000-2000-3000-500'
    const laAliases = { LA: builtInAdminSid, LG: 'S-1-5-21-1000-2000-3000-501' }
    const laAncestor: WindowsAclReport = {
      reparse: false,
      ownerSid: builtInAdminSid,
      protected: true,
      rules: [
        { sid: builtInAdminSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: WINDOWS_SYSTEM_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: WINDOWS_ADMINISTRATORS_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
      ],
      sddl: 'O:LAD:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)',
    }
    expect(() => validateWindowsAncestorReport(laAncestor, 'operationDir', builtInAdminSid, WINDOWS_ADMINISTRATORS_SID, laAliases)).not.toThrow()
    // Also resolves LA when inferred directly from a -500 userSid without an explicit alias map.
    expect(() => validateWindowsAncestorReport(laAncestor, 'operationDir', builtInAdminSid, WINDOWS_ADMINISTRATORS_SID)).not.toThrow()

    const laPrivateDir: WindowsAclReport = {
      reparse: false,
      ownerSid: WINDOWS_ADMINISTRATORS_SID,
      protected: true,
      rules: [
        { sid: builtInAdminSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: WINDOWS_SYSTEM_SID, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
      ],
      sddl: 'O:BAD:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)',
    }
    expect(() => validateWindowsPrivateReport(laPrivateDir, 'directory', builtInAdminSid, WINDOWS_ADMINISTRATORS_SID, laAliases)).not.toThrow()

    // A non-500 standard user must still reject an ancestor/target owned or writable by foreign LA (-500),
    // including when the owner itself is trusted and only an ACE grants write access to foreign LA.
    expect(() => validateWindowsAncestorReport(laAncestor, 'operationDir', userSid, userSid, laAliases)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsAncestorReport({
      reparse: false,
      ownerSid: userSid,
      protected: true,
      rules: [
        { sid: userSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
        { sid: builtInAdminSid, type: 'Allow', rights: fullRights, inheritance: 3, propagation: 0, inherited: false },
      ],
      sddl: `O:${userSid}D:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;LA)`,
    }, 'operationDir', userSid, userSid, laAliases)).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsPrivateReport(laPrivateDir, 'directory', userSid, userSid, laAliases)).toThrow('私有存储权限校验失败')

    // Reject explicit empty alias map (no fallback inference when an explicit map omits LA) and spoofed non-500 RID.
    expect(() => validateWindowsPrivateReport(laPrivateDir, 'directory', builtInAdminSid, WINDOWS_ADMINISTRATORS_SID, {})).toThrow('私有存储权限校验失败')
    expect(() => validateWindowsPrivateReport(laPrivateDir, 'directory', builtInAdminSid, WINDOWS_ADMINISTRATORS_SID, { LA: userSid })).toThrow('私有存储权限校验失败')
  })

  it('creates private directories and kernel-atomic files whose permissions survive atomic rename', async () => {
    const privateDir = path.join(root, 'private-dir')
    await ensurePrivateDirectory(privateDir)
    await ensurePrivateDirectory(privateDir)

    const tempFile = path.join(privateDir, 'payload.tmp')
    const finalFile = path.join(privateDir, 'payload.json')
    await writePrivateFileAtomic(tempFile, '{"secret":"ok"}')
    expect(fs.readFileSync(tempFile, 'utf8')).toBe('{"secret":"ok"}')
    // Exclusive CreateNew must refuse overwriting an existing file without deleting it.
    await expect(writePrivateFileAtomic(tempFile, '{"overwrite":true}')).rejects.toThrow()
    expect(fs.readFileSync(tempFile, 'utf8')).toBe('{"secret":"ok"}')

    fs.renameSync(tempFile, finalFile)
    await expect(verifyPrivateFilePermissions(finalFile)).resolves.toBeUndefined()
    await expect(verifyAndHardenExistingPrivateFile(finalFile)).resolves.toBe(true)
    expect(verifyAndHardenExistingPrivateFileSync(finalFile)).toBe(true)
    expect(verifyAndHardenExistingPrivateFileSync(path.join(privateDir, 'missing.json'))).toBe(false)

    // Rejects directory junction / symlink targets.
    const linkDir = path.join(root, 'linked-private')
    fs.symlinkSync(privateDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(ensurePrivateDirectory(linkDir)).rejects.toThrow('私有存储权限校验失败')
    // Even when the target config file does not exist (ENOENT), junction ancestors must still fail closed.
    const missingUnderLink = path.join(linkDir, 'network-preferences.json')
    await expect(verifyAndHardenExistingPrivateFile(missingUnderLink)).rejects.toThrow('私有存储权限校验失败')
    expect(() => verifyAndHardenExistingPrivateFileSync(missingUnderLink)).toThrow('私有存储权限校验失败')
  }, 20_000)

  it.runIf(process.platform === 'win32')('rejects a SUBST directory alias as a volume root in sync and async probes', async () => {
    const drive = 'ZYXWVUTSRQPON'.split('').map(letter => `${letter}:`).find(candidate => !fs.existsSync(`${candidate}\\`))
    if (!drive) throw new Error('No unused drive letter for isolated SUBST test')
    const subst = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'subst.exe')
    execFileSync(subst, [drive, root], { windowsHide: true, timeout: 5_000 })
    try {
      expect(isVerifiedWindowsVolumeRoot({ ...report({}), path: `${drive}\\`, isRoot: true })).toBe(false)
      const missing = `${drive}\\network-preferences.json`
      expect(() => verifyAndHardenExistingPrivateFileSync(missing)).toThrow('私有存储权限校验失败')
      await expect(verifyAndHardenExistingPrivateFile(missing)).rejects.toThrow('私有存储权限校验失败')
      expect(fs.existsSync(path.join(root, 'network-preferences.json'))).toBe(false)
    } finally {
      execFileSync(subst, [drive, '/D'], { windowsHide: true, timeout: 5_000 })
    }
  }, 20_000)
})
