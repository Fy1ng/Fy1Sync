import { describe, expect, it } from 'vitest'
import { buildSettingsSearchCatalog, searchSettingsCatalog } from './settingsSearch'
import type { PluginSummary } from '../../packages/plugin-sdk'
import type { RegisteredPlayerDockAction, RegisteredSettingsSection } from '../plugins/pluginHost'

const DEMO_PLUGINS: PluginSummary[] = [
  {
    id: 'fy1.douyu-ex-pilot',
    name: 'DouyuEx',
    version: '0.2.0',
    description: '斗鱼增强插件',
    source: 'installed',
    sourcePath: '/plugins/douyu-ex',
    enabled: true,
    status: 'enabled',
    generation: 1,
    hasBackend: true,
    hasFrontend: true,
    styles: [],
    installedAt: 1,
    updatedAt: 1,
  },
]

const DEMO_SECTIONS: RegisteredSettingsSection[] = [
  {
    pluginId: 'fy1.douyu-ex-pilot',
    generation: 1,
    key: 'fy1.douyu-ex-pilot:douyu-ex',
    contribution: {
      id: 'douyu-ex',
      label: 'DouyuEx',
      keywords: ['斗鱼', '精灵球'],
      subPages: [
        { id: 'tasks', label: '房间与扩展', keywords: ['自动钓鱼', '抢红包', '开宝箱', '定时弹幕'] },
        { id: 'automations', label: '一键签到与批量任务', keywords: ['一键签到', '等级任务奖励'] },
        { id: 'credits', label: '关于与致谢', keywords: ['mit', '小淳'] },
      ],
      render: () => null,
    },
  },
]

const DEMO_DOCK: RegisteredPlayerDockAction[] = [
  {
    pluginId: 'fy1.douyu-ex-pilot',
    generation: 1,
    key: 'fy1.douyu-ex-pilot:douyu-ex',
    contribution: {
      id: 'douyu-ex',
      label: 'DouyuEx',
      description: '精灵球快捷面板',
      renderButton: () => null,
      renderPanel: () => null,
    },
  },
]

describe('settingsSearch', () => {
  const catalog = buildSettingsSearchCatalog({
    plugins: DEMO_PLUGINS,
    settingsSections: DEMO_SECTIONS,
    playerDockActions: DEMO_DOCK,
  })

  it('finds built-in settings by title, keyword, and English alias', () => {
    const proxyHits = searchSettingsCatalog(catalog, 'socks5')
    expect(proxyHits[0]?.entry.target).toEqual({ section: 'general', general: 'network', focusGroup: '网络' })

    const dockHits = searchSettingsCatalog(catalog, '底栏 排序')
    expect(dockHits[0]?.entry.target).toEqual({ section: 'general', general: 'playback', focusGroup: '底部控制栏' })

    const liveHits = searchSettingsCatalog(catalog, '开播提醒')
    expect(liveHits[0]?.entry.target).toEqual({ section: 'general', general: 'playback', focusGroup: '开播提醒' })

    const legacyFollowHits = searchSettingsCatalog(catalog, '斗鱼关注列表')
    expect(legacyFollowHits.some(m => m.entry.id === 'accounts:douyu:following')).toBe(false)
  })

  it('indexes installed plugin sub-pages and dock button toggles dynamically', () => {
    const fishHits = searchSettingsCatalog(catalog, '自动钓鱼')
    expect(fishHits[0]?.entry.target).toEqual({
      section: 'plugins',
      pluginId: 'fy1.douyu-ex-pilot',
      pluginSubTab: 'tasks',
    })

    const creditsHits = searchSettingsCatalog(catalog, '小淳')
    expect(creditsHits[0]?.entry.target).toEqual({
      section: 'plugins',
      pluginId: 'fy1.douyu-ex-pilot',
      pluginSubTab: 'credits',
    })

    const dockBtnHits = searchSettingsCatalog(catalog, '底栏 精灵球')
    expect(dockBtnHits.some(m => m.entry.target.focusGroup === '播放器底栏按钮')).toBe(true)
  })

  it('returns empty array on blank or unmatched queries', () => {
    expect(searchSettingsCatalog(catalog, '   ')).toEqual([])
    expect(searchSettingsCatalog(catalog, '完全不存在的设置项xyz')).toEqual([])
  })
})
