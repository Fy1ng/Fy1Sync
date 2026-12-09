import { expect, launchApplication, test } from './electron'
import { openSettings } from './helpers'
import type { Page } from '@playwright/test'

async function dismissOnboarding(page: Page): Promise<void> {
  const skip = page.getByRole('button', { name: '跳过引导', exact: true })
  if (await skip.isVisible({ timeout: 1_500 }).catch(() => false)) {
    await skip.click()
    await expect(skip).toBeHidden()
  }
}

test('网络设置精简自动保存，并在重启后保留', async () => {
  const running = await launchApplication('network-freedom')
  try {
    await dismissOnboarding(running.page)
    const settings = await openSettings(running.page, '网络')
    await expect(settings.getByRole('combobox', { name: '取流连接方式' })).toBeEnabled()
    await expect(settings.getByRole('button', { name: '保存取流网络设置' })).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: /^低延迟本地缓冲/ })).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: '校验取流服务器证书' })).toHaveCount(0)
    await expect(settings.getByRole('spinbutton', { name: '请求超时秒数' })).toHaveCount(0)

    // 展开高级选项核对默认开关
    await settings.getByText('高级选项', { exact: true }).click()
    await expect(settings.getByRole('switch', { name: /^代理连接失败后允许直连/ })).not.toBeChecked()
    await expect(settings.getByRole('switch', { name: /^允许媒体访问本机和局域网/ })).toBeChecked()

    // 切换开关立即自动保存
    await settings.getByRole('switch', { name: /^国内平台直接连接/ }).locator('..').click()
    await expect.poll(async () => running.page.evaluate(async () => {
      const state = await window.streamSyncer!.invoke('getNetworkPreferences', undefined)
      return state.ok ? state.value.domesticRouting : null
    })).toBe('system')

    await settings.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }).locator('..').click()
    await settings.getByRole('switch', { name: /^代理连接失败后允许直连/ }).locator('..').click()

    // 切换自定义代理并填写地址后失焦自动保存
    await settings.getByRole('combobox', { name: '取流连接方式' }).selectOption('custom')
    const proxyInput = settings.getByRole('textbox', { name: '取流代理地址' })
    await proxyInput.fill('http://127.0.0.1:17890')
    await proxyInput.press('Enter')
    await expect(settings.getByText('已自动保存', { exact: true })).toBeVisible()
    await expect.poll(async () => running.page.evaluate(async () => {
      const state = await window.streamSyncer!.invoke('getNetworkPreferences', undefined)
      return state.ok ? state.value.media : null
    })).toMatchObject({
      routing: 'custom',
      proxyUrl: 'http://127.0.0.1:17890',
      twitchDirectSegments: true,
      fallbackDirect: true,
      allowPrivate: true,
    })

    // 重启应用后核对全部已自动保存的配置
    await running.restart()
    const restored = await openSettings(running.page, '网络')
    await expect(restored.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('custom')
    await expect(restored.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    await expect(restored.getByRole('textbox', { name: '取流代理地址' })).toHaveValue('http://127.0.0.1:17890')
    await expect(restored.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).toBeChecked()
    await restored.getByText('高级选项', { exact: true }).click()
    await expect(restored.getByRole('switch', { name: /^代理连接失败后允许直连/ })).toBeChecked()
    await expect(restored.getByRole('switch', { name: /^允许媒体访问本机和局域网/ })).toBeChecked()
    await running.page.screenshot({ path: '.runtime-cache/media-network-settings.png' })
  } finally { await running.close() }
})

test('网络设置校验非法代理地址不落盘，且切页与关闭不再弹窗拦截', async () => {
  const running = await launchApplication('network-auto-save-validation')
  try {
    await dismissOnboarding(running.page)
    const settings = await openSettings(running.page, '网络')
    const ytProxy = settings.getByRole('textbox', { name: 'YouTube 专用代理地址' })
    await ytProxy.fill('socks4://127.0.0.1:1080')
    await ytProxy.press('Enter')
    await expect(settings.getByRole('alert')).toContainText('请检查 YouTube 专用代理地址')
    await expect(ytProxy).toHaveValue('socks4://127.0.0.1:1080')
    const savedBefore = await running.page.evaluate(async () => window.streamSyncer!.invoke('getNetworkPreferences', undefined))
    expect(savedBefore.ok && savedBefore.value.media?.youtubeProxyUrl).toBeUndefined()

    // 切换分页与关闭设置窗口无任何未保存弹窗拦截
    await settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '解码', exact: true }).click()
    await expect(settings.getByRole('alertdialog')).toHaveCount(0)
    await expect(settings.getByRole('tabpanel', { name: '解码', exact: true })).toBeVisible()
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settings).not.toBeVisible()
  } finally { await running.close() }
})

test('普通外链和新窗口交给浏览器, 应用页面保留原有权限边界', async () => {
  const running = await launchApplication('external-navigation')
  try {
    await running.application.evaluate(({ shell }) => {
      const state = globalThis as typeof globalThis & { __externalNavigationCalls?: string[] }
      state.__externalNavigationCalls = []
      shell.openExternal = async url => { state.__externalNavigationCalls!.push(url) }
    })
    await running.page.evaluate(() => {
      const link = document.createElement('a')
      link.href = 'https://external.invalid:8443/user-selected'
      link.textContent = 'external test link'
      document.body.append(link)
      link.click()
      link.remove()
      window.open('http://127.0.0.1:9210/user-selected', '_blank')
    })
    await expect.poll(() => running.application.evaluate(() =>
      (globalThis as typeof globalThis & { __externalNavigationCalls?: string[] }).__externalNavigationCalls?.toSorted(),
    )).toEqual(['https://external.invalid:8443/user-selected', 'http://127.0.0.1:9210/user-selected'].sort())
    expect(running.page.url()).toMatch(/^app:\/\/app\//)
    expect(running.application.windows()).toHaveLength(1)
  } finally { await running.close() }
})
