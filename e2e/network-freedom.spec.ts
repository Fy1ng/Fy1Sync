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

    // 已移除系统代理状态行、高级选项折叠区、多余的自动保存提示和独立平台专用代理开关；默认开启两项省流选项
    await expect(settings.getByText('系统代理', { exact: true })).toHaveCount(0)
    await expect(settings.getByRole('button', { name: '重新检测' })).toHaveCount(0)
    await expect(settings.getByText('高级选项', { exact: true })).toHaveCount(0)
    await expect(settings.getByText('已自动保存', { exact: true })).toHaveCount(0)
    await expect(settings.getByText(/修改自动保存/)).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: /^代理连接失败后允许直连/ })).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: /^允许媒体访问本机和局域网/ })).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: /^为 YouTube \/ Twitch 单独指定代理/ })).toHaveCount(0)
    await expect(settings.getByRole('textbox', { name: 'YouTube 专用代理地址' })).toHaveCount(0)
    await expect(settings.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).toBeChecked()
    await expect(settings.getByRole('switch', { name: /^YouTube 省流编码优先/ })).toBeChecked()

    // 在「取流连接方式」中选择为 YouTube / Twitch 单独指定代理、填写地址后切回自动分流，验证地址保留在磁盘且重启后可恢复
    await settings.getByRole('combobox', { name: '取流连接方式' }).selectOption('platform-proxy')
    const ytProxy = settings.getByRole('textbox', { name: 'YouTube 专用代理地址' })
    await expect(ytProxy).toBeVisible()
    await ytProxy.fill('http://127.0.0.1:17891')
    await ytProxy.press('Enter')
    await expect.poll(async () => running.page.evaluate(async () => {
      const state = await window.streamSyncer!.invoke('getNetworkPreferences', undefined)
      return state.ok ? state.value.media?.youtubeProxyUrl : null
    })).toBe('http://127.0.0.1:17891')
    await settings.getByRole('combobox', { name: '取流连接方式' }).selectOption('platform')
    await expect(settings.getByRole('textbox', { name: 'YouTube 专用代理地址' })).toHaveCount(0)

    // 切换开关立即自动保存
    await settings.getByRole('switch', { name: /^国内平台直接连接/ }).locator('..').click()
    await expect.poll(async () => running.page.evaluate(async () => {
      const state = await window.streamSyncer!.invoke('getNetworkPreferences', undefined)
      return state.ok ? state.value.domesticRouting : null
    })).toBe('system')

    await settings.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ }).locator('..').click()

    // 切换自定义代理并填写地址后按回车自动保存
    await settings.getByRole('combobox', { name: '取流连接方式' }).selectOption('custom')
    const proxyInput = settings.getByRole('textbox', { name: '取流代理地址' })
    await proxyInput.fill('http://127.0.0.1:17890')
    await proxyInput.press('Enter')
    await expect.poll(async () => running.page.evaluate(async () => {
      const state = await window.streamSyncer!.invoke('getNetworkPreferences', undefined)
      return state.ok ? state.value.media : null
    })).toMatchObject({
      routing: 'custom',
      proxyUrl: 'http://127.0.0.1:17890',
      platformProxyEnabled: false,
      youtubeProxyUrl: 'http://127.0.0.1:17891',
      twitchDirectSegments: false,
      youtubePreferLowBitrate: true,
    })

    // 重启应用后核对全部已自动保存的配置，并验证平台专用代理重选后自动恢复
    await running.restart()
    const restored = await openSettings(running.page, '网络')
    await expect(restored.getByRole('combobox', { name: '取流连接方式' })).toHaveValue('custom')
    await expect(restored.getByRole('switch', { name: /^国内平台直接连接/ })).not.toBeChecked()
    await expect(restored.getByRole('textbox', { name: '取流代理地址' })).toHaveValue('http://127.0.0.1:17890')
    await expect(restored.getByRole('switch', { name: /^Twitch 视频分片尝试直连/ })).not.toBeChecked()
    await expect(restored.getByRole('switch', { name: /^YouTube 省流编码优先/ })).toBeChecked()
    await restored.getByRole('combobox', { name: '取流连接方式' }).selectOption('platform-proxy')
    await expect(restored.getByRole('textbox', { name: 'YouTube 专用代理地址' })).toHaveValue('http://127.0.0.1:17891')
    await running.page.screenshot({ path: '.runtime-cache/media-network-settings.png' })
  } finally { await running.close() }
})

test('网络设置校验非法代理地址不落盘，且切页与关闭不再弹窗拦截', async () => {
  const running = await launchApplication('network-auto-save-validation')
  try {
    await dismissOnboarding(running.page)
    const settings = await openSettings(running.page, '网络')
    await settings.getByRole('combobox', { name: '取流连接方式' }).selectOption('platform-proxy')
    const ytProxy = settings.getByRole('textbox', { name: 'YouTube 专用代理地址' })
    await ytProxy.fill('socks4://127.0.0.1:1080')
    await ytProxy.press('Enter')
    await expect(settings.getByRole('alert')).toContainText('请检查 YouTube 专用代理地址')
    await expect(ytProxy).toHaveValue('socks4://127.0.0.1:1080')
    const savedBefore = await running.page.evaluate(async () => window.streamSyncer!.invoke('getNetworkPreferences', undefined))
    expect(savedBefore.ok && savedBefore.value.media?.youtubeProxyUrl).toBeUndefined()

    // 切换分页与关闭设置窗口无任何未保存弹窗拦截
    await settings.getByRole('tablist', { name: '通用', exact: true }).getByRole('tab', { name: '播放与对齐', exact: true }).click()
    await expect(settings.getByRole('alertdialog')).toHaveCount(0)
    await expect(settings.getByRole('tabpanel', { name: '播放与对齐', exact: true })).toBeVisible()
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
