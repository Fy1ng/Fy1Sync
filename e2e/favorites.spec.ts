import { mkdir, writeFile } from 'node:fs/promises'
import { launchApplication, expect, test } from './electron'
import { invoke, openPlayer } from './helpers'
import type { FollowingListResult, FollowingPlatform, FollowingSourceSummary, SavedRoomMetadata } from '../electron/featureContracts'

const metadata = (patch: Partial<SavedRoomMetadata> = {}): SavedRoomMetadata => ({
  roomId: '100', url: 'https://www.douyu.com/100', nickname: '测试主播', title: '缓存中的直播标题',
  avatarUrl: null, coverUrl: null, status: 'offline', lastStartedAt: Date.now() - 3_600_000, startTimeSource: 'platform', collectedAt: Date.now(), ...patch,
})

test('收藏 YouTube 视频 ID 后显示采集信息并与完整链接去重', async () => {
  const running = await launchApplication('favorite-youtube-id')
  try {
    await running.application.evaluate((_electron, snapshot) => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest: { setSavedRoomFixture(input: string, value: SavedRoomMetadata): void } }
      main.__streamSyncerTest.setSavedRoomFixture('We5j4c4AcDg', snapshot)
    }, metadata({ roomId: 'UC1234567890123456789012', url: 'https://www.youtube.com/channel/UC1234567890123456789012/live',
      nickname: 'YouTube 测试主播', title: 'YouTube 当前直播标题', status: 'live' }))
    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    const panel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await panel.getByLabel('收藏平台', { exact: true }).selectOption('youtube')
    const input = panel.getByLabel('收藏直播间链接或房间号')
    await input.fill('We5j4c4AcDg')
    await panel.getByRole('button', { name: '收藏房间', exact: true }).click()
    await expect(panel.getByText('YouTube 测试主播')).toBeVisible()
    await expect(panel.getByText('YouTube 当前直播标题', { exact: true })).toBeVisible()
    await expect(panel.getByText('直播中', { exact: true })).toBeVisible()
    await input.fill('https://www.youtube.com/watch?v=We5j4c4AcDg')
    await panel.getByRole('button', { name: '收藏房间', exact: true }).click()
    await expect(input).toHaveValue('')
    await expect(panel.locator('.favorite-card')).toHaveCount(1)
    await expect(panel.getByText('扩展接口参数无效.', { exact: true })).toHaveCount(0)
  } finally { await running.close() }
})

test('收藏未开播房间, 后台采集, 失败保留缓存并在重启后恢复', async () => {
  test.setTimeout(120_000)
  const running = await launchApplication('favorite-room-cache')
  try {
    await openPlayer(running.page)
    const setFixture = async (value: SavedRoomMetadata | null) => running.application.evaluate((_electron, snapshot) => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest: { setSavedRoomFixture(input: string, value: SavedRoomMetadata | null): void } }
      main.__streamSyncerTest.setSavedRoomFixture('100', snapshot)
    }, value)
    await setFixture(metadata())
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    let panel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await panel.getByLabel('收藏直播间链接或房间号').fill('100')
    await panel.getByRole('button', { name: '收藏房间', exact: true }).click()
    await expect(panel.getByText('测试主播')).toBeVisible()
    await expect(panel.getByText('未开播', { exact: true })).toBeVisible()
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    const saved = await invoke(running.page, 'listSavedRooms', undefined)
    expect(saved.ok && saved.value[0]?.metadata?.title).toBe('缓存中的直播标题')
    await setFixture(null)
    await running.page.waitForTimeout(15_100)
    const failedAttempt = await invoke(running.page, 'refreshSavedRooms', undefined)
    expect(failedAttempt.ok).toBe(true)
    if (failedAttempt.ok) expect(failedAttempt.value[0]?.refreshError).toContain('更新失败')
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    await expect(panel.getByText('缓存中的直播标题', { exact: true })).toBeVisible()
    await expect(panel.getByText('上次更新时未开播', { exact: true })).toBeVisible()
    await expect(panel.getByText('更新失败，显示上次信息', { exact: true })).toBeVisible()
    await running.restart()
    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    panel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await expect(panel.getByText('缓存中的直播标题', { exact: true })).toBeVisible()
    await expect(panel.getByText('上次更新时未开播', { exact: true })).toBeVisible()
    await setFixture(metadata({ nickname: '更新后的主播', title: '下一次成功采集的新标题', status: 'live' }))
    await running.page.waitForTimeout(15_100)
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(panel.getByText('更新后的主播')).toBeVisible()
    await expect(panel.getByText('下一次成功采集的新标题', { exact: true })).toBeVisible()
    await expect(panel.getByText('直播中', { exact: true })).toBeVisible()
    await expect(panel.getByText('上次更新时未开播', { exact: true })).toHaveCount(0)
    await mkdir('.runtime-cache', { recursive: true })
    await writeFile('.runtime-cache/favorites-desktop.png', await running.page.screenshot())
    await running.application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setMinimumSize(400, 400)
      window.setSize(520, 740)
    })
    await expect(panel.getByRole('button', { name: '取消收藏', exact: true })).toBeVisible()
    await writeFile('.runtime-cache/favorites-narrow.png', await running.page.screenshot())
    const overflow = await panel.evaluate(node => node.scrollWidth > node.clientWidth + 1)
    expect(overflow).toBe(false)
    await panel.getByLabel('搜索收藏直播间').fill('没有匹配的名字')
    await expect(panel.getByText('没有匹配的收藏直播间', { exact: true })).toBeVisible()
    await panel.getByLabel('搜索收藏直播间').fill('')
    await panel.getByRole('button', { name: '取消收藏', exact: true }).click()
    await expect(panel.getByText('还没有收藏，未开播的房间也能添加', { exact: true })).toBeVisible()
  } finally { await running.close() }
})

test('收藏开播提醒只提示一次且重启后保留开关', async () => {
  test.setTimeout(120_000)
  const running = await launchApplication('favorite-room-live-notice')
  try {
    const setFixture = (value: SavedRoomMetadata) => running.application.evaluate((_electron, snapshot) => {
      const main = globalThis as typeof globalThis & { __streamSyncerTest: { setSavedRoomFixture(input: string, value: SavedRoomMetadata): void } }
      main.__streamSyncerTest.setSavedRoomFixture('100', snapshot)
    }, value)
    await setFixture(metadata())
    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    const panel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await panel.getByLabel('收藏直播间链接或房间号').fill('100')
    await panel.getByRole('button', { name: '收藏房间', exact: true }).click()
    await expect(panel.getByText('未开播', { exact: true })).toBeVisible()
    const toggle = panel.getByRole('switch', { name: '开播提醒 测试主播', exact: true })
    await expect(toggle).not.toBeChecked()
    await running.application.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setMinimumSize(400, 400)
      window.setSize(520, 740)
    })
    await expect.poll(() => running.page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(520)
    await expect.poll(() => panel.locator('.favorite-card').evaluate(card => {
      const bounds = card.getBoundingClientRect()
      const buttons = [...card.querySelectorAll('.favorite-buttons button')]
      return buttons.length === 4 && buttons.every(button => {
        const rect = button.getBoundingClientRect()
        return rect.left >= bounds.left && rect.right <= bounds.right && rect.width > 0
      })
    })).toBe(true)
    await panel.getByText('开播提醒', { exact: true }).click()
    await expect(toggle).toBeChecked()
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(panel).not.toBeVisible()
    await running.page.evaluate(() => {
      const state = Object.assign(window, { savedRoomLiveCount: 0 })
      window.streamSyncer!.subscribeFeatures!(event => { if (event.topic === 'saved-room-live') state.savedRoomLiveCount++ })
    })
    await setFixture(metadata({ status: 'live' }))
    const notice = running.page.locator('.live-notices').getByRole('status', { name: '测试主播（斗鱼）已开播', exact: true })
    await expect(notice).toBeVisible({ timeout: 75_000 })
    await expect(notice).toHaveCount(1)
    await notice.evaluate(card => Promise.all(
      card.getAnimations()
        .filter(anim => !(anim instanceof CSSAnimation) || anim.animationName === 'notice-in')
        .map(anim => anim.finished.catch(() => {})),
    ))
    // In the window's top right corner below the titlebar/topbar so it never blocks top-bar buttons, above the drawer and in the top layer.
    const placed = await notice.evaluate(card => {
      const box = card.getBoundingClientRect()
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      const settingsBtn = document.querySelector<HTMLElement>('.topbar-tools button[aria-label="设置"]')?.getBoundingClientRect()
      const titlebarBottom = document.querySelector<HTMLElement>('.titlebar')?.getBoundingClientRect().bottom ?? 0
      const minClearTop = Math.round(Math.max(titlebarBottom + 12, settingsBtn?.bottom ?? 0))
      return {
        right: Math.round(innerWidth - box.right),
        top: Math.round(box.top),
        minClearTop,
        onTop: !!hit && card.contains(hit),
        topLayer: card.parentElement!.matches(':popover-open'),
      }
    })
    expect(placed.right).toBe(12)
    expect(placed.top).toBeGreaterThanOrEqual(placed.minClearTop)
    expect(placed.top).toBeLessThanOrEqual(placed.minClearTop + 32)
    expect(placed).toMatchObject({ onTop: true, topLayer: true })
    // The pointer on the card holds it past its eight seconds; taking it away lets it go.
    await notice.hover()
    await expect(notice).toHaveAttribute('data-held', 'true')
    await running.page.waitForTimeout(9000)
    await expect(notice).toBeVisible()
    // Opening a sheet moves the card into it, still on top and still usable.
    await running.page.mouse.move(400, 500)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    const sheet = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await expect(sheet).toBeVisible()
    const inSheet = sheet.getByRole('status', { name: '测试主播（斗鱼）已开播', exact: true })
    await expect(inSheet).toBeVisible()
    await inSheet.getByRole('button', { name: '关闭 测试主播 的开播提醒', exact: true }).click()
    await expect(running.page.locator('.live-notice')).toHaveCount(0)
    await sheet.getByRole('button', { name: '关闭', exact: true }).click()
    expect(await running.page.evaluate(() => Reflect.get(window, 'savedRoomLiveCount'))).toBe(1)
    await running.restart()
    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    await expect(running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
      .getByRole('switch', { name: '开播提醒 测试主播', exact: true })).toBeChecked()
  } finally { await running.close() }
})

test('收藏夹导入关注：多平台切换、筛选批量导入、窄屏无溢出、Escape 分层、登录跳转及重启持久化', async () => {
  test.setTimeout(120_000)
  const running = await launchApplication('favorite-import-following')
  try {
    const now = Date.now()
    const sources: FollowingSourceSummary[] = [
      {
        platform: 'douyu',
        loggedIn: true,
        busy: false,
        feedScope: 'all',
        supportsLiveStatus: true,
        accountLabel: '斗鱼主号',
        accounts: [
          { id: 'default', label: '斗鱼主号', loggedIn: true, active: true },
          { id: '00000000-0000-4000-8000-000000000009', label: '斗鱼备用号', loggedIn: true, active: false },
        ],
      },
      { platform: 'bilibili', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true, accountLabel: 'B站主号' },
      { platform: 'huya', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: true, scopeUntrusted: true, accountLabel: '虎牙旧导入' },
      { platform: 'twitch', loggedIn: false, busy: false, feedScope: 'all', supportsLiveStatus: true },
      { platform: 'douyin', loggedIn: true, busy: false, feedScope: 'live-only', supportsLiveStatus: true, accountLabel: '抖音主号' },
      { platform: 'youtube', loggedIn: true, busy: false, feedScope: 'all', supportsLiveStatus: false, accountLabel: 'YT主频道' },
    ]
    const lists: Partial<Record<FollowingPlatform, FollowingListResult>> = {
      douyu: {
        platform: 'douyu',
        accountId: 'default',
        checkedAt: now,
        coverage: 'all-pages',
        feedScope: 'all',
        supportsLiveStatus: true,
        notice: null,
        channels: [
          { id: '6657', platform: 'douyu', input: 'https://www.douyu.com/6657', roomId: '6657', nickname: '斗鱼赛事官方台', title: 'CS2 淘汰赛主舞台', avatarUrl: null, status: 'live', startedAt: now - 1_800_000, popularity: 120000, area: 'CS2', url: 'https://www.douyu.com/6657' },
          { id: '74751', platform: 'douyu', input: 'https://www.douyu.com/74751', roomId: '74751', nickname: '解说老白', title: '同步二路解说', avatarUrl: null, status: 'live', startedAt: now - 900_000, popularity: 45000, area: 'CS2', url: 'https://www.douyu.com/74751' },
          { id: '88888', platform: 'douyu', input: 'https://www.douyu.com/88888', roomId: '88888', nickname: '休播主播丙', title: '明晚八点见', avatarUrl: null, status: 'offline', startedAt: null, popularity: null, area: '主机游戏', url: 'https://www.douyu.com/88888' },
        ],
      },
      bilibili: {
        platform: 'bilibili',
        checkedAt: now,
        coverage: 'all-pages',
        feedScope: 'all',
        supportsLiveStatus: true,
        notice: null,
        channels: [
          { id: '21452505', platform: 'bilibili', input: 'https://live.bilibili.com/21452505', roomId: '21452505', nickname: 'B站赛事二路', title: '高清蓝光解说', avatarUrl: null, status: 'live', startedAt: now - 600_000, popularity: null, area: '电竞', url: 'https://live.bilibili.com/21452505' },
        ],
      },
      douyin: {
        platform: 'douyin',
        checkedAt: now,
        coverage: 'all-pages',
        feedScope: 'live-only',
        supportsLiveStatus: true,
        notice: '抖音网页接口仅返回当前正在直播的关注主播',
        channels: [
          { id: '90012345', platform: 'douyin', input: 'https://live.douyin.com/90012345', roomId: '90012345', nickname: '抖音现场解说', title: '比赛实况拆解', avatarUrl: null, status: 'live', startedAt: null, popularity: 8800, url: 'https://live.douyin.com/90012345' },
        ],
      },
      youtube: {
        platform: 'youtube',
        checkedAt: now,
        coverage: 'all-pages',
        feedScope: 'all',
        supportsLiveStatus: false,
        notice: 'YouTube 订阅列表导入频道地址，收藏后将自动检测开播状态',
        channels: [
          { id: 'UC1234567890123456789012', platform: 'youtube', input: 'https://www.youtube.com/channel/UC1234567890123456789012/live', roomId: '@PGL', nickname: 'PGL', title: 'Official Esports Broadcast', avatarUrl: null, status: 'unknown', startedAt: null, popularity: null, url: 'https://www.youtube.com/channel/UC1234567890123456789012/live' },
        ],
      },
    }

    await running.application.evaluate((_electron, payload) => {
      const main = globalThis as typeof globalThis & {
        __streamSyncerTest: {
          setFollowingFixtures(s: FollowingSourceSummary[], l: Partial<Record<FollowingPlatform, FollowingListResult>>): void
        }
      }
      main.__streamSyncerTest.setFollowingFixtures(payload.sources, payload.lists)
    }, { sources, lists })

    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    const panel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await panel.getByRole('button', { name: '导入关注', exact: true }).click()
    const importPanel = running.page.getByRole('dialog', { name: '导入关注直播间', exact: true })

    // Desktop layout screenshot on Douyu following list.
    await expect(importPanel.getByText('斗鱼赛事官方台')).toBeVisible()
    await expect(importPanel.getByText('当前账号：斗鱼主号')).toBeVisible()
    await mkdir('.runtime-cache', { recursive: true })
    await writeFile('.runtime-cache/favorites-import-desktop.png', await running.page.screenshot())

    // Filter live-only -> select visible (2 live rooms) -> batch import as official (notify default off).
    await importPanel.getByLabel('仅看直播中').check()
    await expect(importPanel.getByText('休播主播丙')).toHaveCount(0)
    await importPanel.getByRole('button', { name: '全选当前', exact: true }).click()
    await expect(importPanel.getByRole('button', { name: '导入已选 (2)', exact: true })).toBeEnabled()
    await importPanel.getByRole('button', { name: '导入已选 (2)', exact: true }).click()
    await expect(importPanel.getByText('已导入 2 个直播间')).toBeVisible()
    await expect(importPanel.getByRole('checkbox', { name: '选择 斗鱼赛事官方台' })).toBeDisabled()

    // Douyin live-only tab -> import as commentary.
    await importPanel.getByRole('tab', { name: '抖音' }).click()
    await expect(importPanel.getByText('抖音网页接口仅返回当前正在直播的关注主播')).toBeVisible()
    await importPanel.getByLabel('导入默认载入位置').selectOption('commentary')
    await importPanel.getByRole('checkbox', { name: '选择 抖音现场解说' }).check()
    await importPanel.getByRole('button', { name: '导入已选 (1)', exact: true }).click()
    await expect(importPanel.getByText('已导入 1 个直播间')).toBeVisible()

    // YouTube disables live-only filter; Huya shows scope-untrusted guidance.
    await importPanel.getByRole('tab', { name: 'YouTube' }).click()
    await expect(importPanel.getByText('PGL')).toBeVisible()
    await expect(importPanel.getByLabel('仅看直播中')).toBeDisabled()

    await importPanel.getByRole('tab', { name: '虎牙' }).click()
    await expect(importPanel.getByText('需要重新验证虎牙登录作用域')).toBeVisible()

    // Narrow 520x740 screenshot & zero horizontal overflow check.
    await importPanel.getByRole('tab', { name: '斗鱼' }).click()
    await expect(importPanel.getByText('斗鱼赛事官方台')).toBeVisible()
    await running.application.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!
      win.setMinimumSize(400, 400)
      win.setSize(520, 740)
    })
    await expect.poll(() => running.page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(520)
    await writeFile('.runtime-cache/favorites-import-narrow.png', await running.page.screenshot())
    const overflow = await importPanel.evaluate(node => node.scrollWidth > node.clientWidth + 1)
    expect(overflow).toBe(false)

    // Escape returns from import view to Favorites list without closing the Favorites dialog.
    await running.page.keyboard.press('Escape')
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('list', { name: '收藏直播间列表' })).toBeVisible()
    await expect(panel.locator('.favorite-card')).toHaveCount(3)
    await expect(panel.locator('.favorite-name', { hasText: '抖音现场解说' })).toBeVisible()

    // Logged-out Twitch -> 前往登录 closes Favorites and jumps to Settings -> 账号.
    await panel.getByRole('button', { name: '导入关注', exact: true }).click()
    await importPanel.getByRole('tab', { name: 'Twitch' }).click()
    await importPanel.getByRole('button', { name: '前往登录', exact: true }).click()
    await expect(importPanel).not.toBeVisible()
    await expect(running.page.getByRole('dialog', { name: '设置', exact: true })).toBeVisible()

    // Restart persists all 3 imported favorites cleanly.
    await running.restart()
    await openPlayer(running.page)
    await running.page.getByRole('button', { name: '收藏直播间', exact: true }).click()
    const reloadedPanel = running.page.getByRole('dialog', { name: '收藏直播间', exact: true })
    await expect(reloadedPanel.locator('.favorite-card')).toHaveCount(3)
    await expect(reloadedPanel.locator('.favorite-name', { hasText: '斗鱼赛事官方台' })).toBeVisible()
    await expect(reloadedPanel.locator('.favorite-name', { hasText: '解说老白' })).toBeVisible()
    await expect(reloadedPanel.locator('.favorite-name', { hasText: '抖音现场解说' })).toBeVisible()
  } finally { await running.close() }
})
