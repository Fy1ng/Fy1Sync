/**
 * Full-text / keyword search index across all Fy1Sync built-in settings and
 * dynamically mounted plugin settings & player dock toggles.
 */

import type { PluginSummary } from '../../packages/plugin-sdk'
import type { RegisteredPlayerDockAction, RegisteredSettingsSection } from '../plugins/pluginHost'
import type { SettingsTarget } from './SettingsSheet'

export interface SettingsSearchEntry {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly target: SettingsTarget
}

export interface SettingsSearchMatch {
  readonly entry: SettingsSearchEntry
  readonly score: number
}

const STATIC_ENTRIES: readonly SettingsSearchEntry[] = [
  // 通用 -> 播放与对齐
  {
    id: 'general:playback:quality-highest',
    title: '自动使用最高画质',
    path: '通用 › 播放与对齐 › 画质',
    description: '载入直播时优先选择最高可用画质，关闭后优先 1080p 或常规原画',
    keywords: ['画质', '清晰度', '原画', '1080p', '最高画质', 'quality'],
    target: { section: 'general', general: 'playback', focusGroup: '画质' },
  },
  {
    id: 'general:playback:performance-mode',
    title: '极端流畅模式（低配 / 多路分屏）',
    path: '通用 › 播放与对齐 › 画质',
    description: '新增分屏优先轻量画质，并简化弹幕与模糊效果',
    keywords: ['流畅', '性能', '低配', '分屏', '卡顿', 'performance'],
    target: { section: 'general', general: 'playback', focusGroup: '画质' },
  },
  {
    id: 'general:playback:dock-layout',
    title: '底部控制栏按钮自定义',
    path: '通用 › 播放与对齐 › 底部控制栏',
    description: '自定义播放器底栏内置按钮与插件按钮的显示、隐藏与排列顺序',
    keywords: ['底栏', '控制栏', '工具栏', '按钮', '排序', '顺序', '隐藏', '显示', '自定义', 'dock', 'toolbar'],
    target: { section: 'general', general: 'playback', focusGroup: '底部控制栏' },
  },
  {
    id: 'general:playback:live-notify',
    title: '开播提醒与系统通知',
    path: '通用 › 播放与对齐 › 开播提醒',
    description: '管理跨平台收藏直播间的开播提醒开关与桌面系统通知',
    keywords: ['开播提醒', '开播', '提醒', '通知', '系统通知', '收藏夹', '关注', 'live', 'notify', 'notification'],
    target: { section: 'general', general: 'playback', focusGroup: '开播提醒' },
  },
  {
    id: 'general:playback:buffer-retention',
    title: '本地回看缓存时长',
    path: '通用 › 播放与对齐 › 本地回看缓存',
    description: '调整本地 DVR 缓存与最大手动对齐/回退时间范围',
    keywords: ['缓存', '回看', '回退', '对齐', 'dvr', 'buffer', '秒数'],
    target: { section: 'general', general: 'playback', focusGroup: '本地回看缓存' },
  },
  {
    id: 'general:playback:decoding',
    title: '解码与显示（软件解码 / 防全屏闪烁 / 硬件加速）',
    path: '通用 › 播放与对齐 › 解码与显示',
    description: '切换硬件或软件视频解码、Windows 防全屏闪烁兼容模式与硬件加速恢复',
    keywords: ['解码', '软解', '硬解', '花屏', '绿屏', '黑屏', '闪烁', '全屏', 'gpu', 'hardware', 'decoder'],
    target: { section: 'general', general: 'playback', focusGroup: '解码与显示' },
  },

  // 通用 -> 录制与截图
  {
    id: 'general:capture:enable',
    title: '启用录制与截图',
    path: '通用 › 录制与截图',
    description: '控制底栏截图、最近回看片段与录屏功能开关',
    keywords: ['录制', '录屏', '截图', '回放', 'capture', 'record', 'screenshot'],
    target: { section: 'general', general: 'capture', focusGroup: '录制与截图' },
  },
  {
    id: 'general:capture:content',
    title: '默认录制内容（画面 / 声音 / 摄像头）',
    path: '通用 › 录制与截图 › 默认录制内容',
    description: '配置默认录制的视频流、音轨来源与是否包含主播摄像头小窗',
    keywords: ['录制画面', '录制声音', '摄像头', '音轨', '解说', '主画面'],
    target: { section: 'general', general: 'capture', focusGroup: '默认录制内容' },
  },
  {
    id: 'general:capture:export',
    title: '默认导出规格（分辨率 / 帧率 / 画质 / 回看时长）',
    path: '通用 › 录制与截图 › 默认导出规格',
    description: '设置录屏合成分辨率、帧率、画质档位与最近回看默认秒数',
    keywords: ['导出', '分辨率', '帧率', 'fps', '码率', '回看时长', 'mp4', 'gif'],
    target: { section: 'general', general: 'capture', focusGroup: '默认导出规格' },
  },
  {
    id: 'general:capture:path',
    title: '录屏与截图保存位置',
    path: '通用 › 录制与截图 › 保存位置',
    description: '选择录像和截图输出目录',
    keywords: ['保存位置', '目录', '文件夹', '路径', 'output'],
    target: { section: 'general', general: 'capture', focusGroup: '保存位置' },
  },

  // 通用 -> 网络
  {
    id: 'general:network:routing',
    title: '网络与代理设置（国内直连 / 取流代理）',
    path: '通用 › 网络',
    description: '配置国内平台直连、系统代理或自定义 HTTP/SOCKS5 取流代理地址',
    keywords: ['网络', '代理', 'proxy', 'socks5', 'http', '直连', 'vpn', '翻墙'],
    target: { section: 'general', general: 'network', focusGroup: '网络' },
  },
  {
    id: 'general:network:platform-options',
    title: 'YouTube / Twitch 专用代理、省流编码与 IPv4',
    path: '通用 › 网络',
    description: '配置 YouTube/Twitch 独立代理、Twitch 分片直连、AV1/VP9 编码优先与强制 IPv4',
    keywords: ['youtube', 'twitch', 'av1', 'vp9', 'ipv4', '分片', '专用代理', '省流'],
    target: { section: 'general', general: 'network', focusGroup: '网络' },
  },

  // 通用 -> 快捷键
  {
    id: 'general:shortcuts',
    title: '快捷键设置',
    path: '通用 › 快捷键',
    description: '启用或自定义播放、对齐微调、音量、弹幕、全屏、画中画与录制快捷键',
    keywords: ['快捷键', '热键', '按键', '键盘', 'shortcut', 'hotkey', 'keybind'],
    target: { section: 'general', general: 'shortcuts', focusGroup: '快捷键' },
  },

  // 通用 -> 关于与维护
  {
    id: 'general:about:update',
    title: '应用版本、检查更新与新手引导',
    path: '通用 › 关于与维护 › 关于',
    description: '查看 Fy1Sync 版本号、检查在线更新或重新播放新手引导',
    keywords: ['关于', '版本', '更新', '升级', '新手引导', '教程', 'about', 'update'],
    target: { section: 'general', general: 'about', focusGroup: '关于' },
  },
  {
    id: 'general:about:tools',
    title: '取流工具与卡顿诊断（yt-dlp / FFmpeg / PO Token）',
    path: '通用 › 关于与维护 › 取流工具',
    description: '查看并更新内置 yt-dlp、FFmpeg、PO Token 工具及播放卡顿诊断摘要',
    keywords: ['工具', 'yt-dlp', 'ffmpeg', 'pot', '诊断', '卡顿', '取流工具'],
    target: { section: 'general', general: 'about', focusGroup: '取流工具' },
  },
  {
    id: 'general:about:feedback',
    title: '反馈问题与脱敏诊断日志',
    path: '通用 › 关于与维护 › 反馈问题',
    description: '复制脱敏环境日志或前往 GitHub 提交问题反馈',
    keywords: ['反馈', '日志', '报错', 'bug', 'issue', 'github', 'feedback'],
    target: { section: 'general', general: 'about', focusGroup: '反馈问题' },
  },

  // 账号
  {
    id: 'accounts:douyu:accounts',
    title: '斗鱼账号管理与消费统计',
    path: '账号 › 斗鱼',
    description: '管理多斗鱼账号登录态、浏览器导入 Cookie 与月度消费统计',
    keywords: ['斗鱼', 'douyu', '账号', '登录', 'cookie', '消费', '月消费'],
    target: { section: 'accounts', account: 'douyu' },
  },
  {
    id: 'accounts:bilibili',
    title: '哔哩哔哩账号登录',
    path: '账号 › 哔哩哔哩',
    description: '登录或从浏览器导入 B站 Cookie 以获取高画质与发送弹幕',
    keywords: ['哔哩哔哩', 'b站', 'bilibili', '登录', 'cookie', '账号'],
    target: { section: 'accounts', account: 'bilibili' },
  },
  {
    id: 'accounts:huya',
    title: '虎牙账号登录',
    path: '账号 › 虎牙',
    description: '登录或导入虎牙账号以解锁弹幕互动',
    keywords: ['虎牙', 'huya', '登录', 'cookie', '账号'],
    target: { section: 'accounts', account: 'huya' },
  },
  {
    id: 'accounts:douyin',
    title: '抖音账号登录',
    path: '账号 › 抖音',
    description: '登录抖音账号与弹幕发送授权',
    keywords: ['抖音', 'douyin', '登录', 'cookie', '账号'],
    target: { section: 'accounts', account: 'douyin' },
  },
  {
    id: 'accounts:youtube',
    title: 'YouTube 账号登录',
    path: '账号 › YouTube',
    description: '通过独立窗口登录或导入 Cookie 以观看会员直播与应对验证',
    keywords: ['youtube', 'ytb', '油管', '会员', '登录', 'cookie', '账号'],
    target: { section: 'accounts', account: 'youtube' },
  },
  {
    id: 'accounts:twitch',
    title: 'Twitch 账号登录',
    path: '账号 › Twitch',
    description: '登录或导入 Twitch 账号以获取 1440P 及以上画质',
    keywords: ['twitch', '老鼠台', '登录', 'cookie', '账号', '1440p'],
    target: { section: 'accounts', account: 'twitch' },
  },

  // 插件
  {
    id: 'plugins:manage',
    title: '插件管理（导入插件包 / 开发目录 / 安全模式 / 日志）',
    path: '插件 › 插件管理',
    description: '导入 .fy 插件包、加载本地开发目录、启用停用、热重载与查看宿主日志',
    keywords: ['插件', '插件管理', '导入', '安装', '开发目录', '热重载', '安全模式', '日志', 'fy', '.fy', 'plugin'],
    target: { section: 'plugins', pluginId: '__manage__' },
  },

  // 其他顶栏分区
  {
    id: 'records:main',
    title: '弹幕记录与用户发言查询',
    path: '弹幕记录',
    description: '浏览当前房间历史弹幕与特定观众的发言记录',
    keywords: ['弹幕记录', '历史弹幕', '发言', '查成分', 'records', 'danmaku'],
    target: { section: 'records' },
  },
  {
    id: 'insights:main',
    title: '房间数据与弹幕速率',
    path: '房间数据',
    description: '查看直播间热度走势、弹幕频率与互动统计',
    keywords: ['房间数据', '统计', '速率', '热度', 'insights'],
    target: { section: 'insights' },
  },
  {
    id: 'frame-matching:main',
    title: '画面匹配区域与蒙版设置',
    path: '画面匹配',
    description: '调整自动画面对齐的匹配区域、忽略遮挡蒙版与时钟识别区域',
    keywords: ['画面匹配', '自动对齐', '对齐', 'roi', '蒙版', '忽略区域', '时钟', 'frame'],
    target: { section: 'frame-matching' },
  },
]

export function buildSettingsSearchCatalog(options: {
  plugins: readonly PluginSummary[]
  settingsSections: readonly RegisteredSettingsSection[]
  playerDockActions: readonly RegisteredPlayerDockAction[]
  hasGiftProviders?: boolean
}): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [...STATIC_ENTRIES]
  if (options.hasGiftProviders) {
    entries.push({
      id: 'builtin:dock:gift',
      title: '底栏按钮：礼物（原生礼物面板）',
      path: '通用 › 播放与对齐 › 底部控制栏',
      description: '控制播放器底栏是否显示原生礼物按钮，并支持拖拽排序',
      keywords: ['礼物', '送礼', '背包', '原生礼物面板', '底栏', '按钮'],
      target: { section: 'general', general: 'playback', focusGroup: '底部控制栏' },
    })
  }
  const pluginById = new Map(options.plugins.map(item => [item.id, item]))

  for (const section of options.settingsSections) {
    const summary = pluginById.get(section.pluginId)
    const label = section.contribution.label || summary?.name || section.pluginId
    entries.push({
      id: `plugin:section:${section.key}`,
      title: label,
      path: `插件 › ${label}`,
      description: section.contribution.description ?? summary?.description ?? `打开插件「${label}」设置`,
      keywords: [
        '插件',
        label,
        section.pluginId,
        ...(summary?.name && summary.name !== label ? [summary.name] : []),
        ...(section.contribution.keywords ?? []),
      ],
      target: { section: 'plugins', pluginId: section.pluginId },
    })

    for (const subPage of section.contribution.subPages ?? []) {
      entries.push({
        id: `plugin:subpage:${section.key}:${subPage.id}`,
        title: subPage.label,
        path: `插件 › ${label} › ${subPage.label}`,
        description: subPage.description ?? `前往「${label}」的 ${subPage.label} 页面`,
        keywords: [
          '插件',
          label,
          subPage.label,
          section.pluginId,
          ...(subPage.keywords ?? []),
        ],
        target: { section: 'plugins', pluginId: section.pluginId, pluginSubTab: subPage.id },
      })
    }
  }

  for (const action of options.playerDockActions) {
    const summary = pluginById.get(action.pluginId)
    const pluginLabel = summary?.name ?? action.pluginId
    entries.push({
      id: `plugin:dock:${action.key}`,
      title: `底栏按钮：${action.contribution.label}`,
      path: `插件 › ${pluginLabel} › 播放器底栏按钮`,
      description: action.contribution.description ?? `控制是否在播放器底栏显示「${action.contribution.label}」按钮`,
      keywords: [
        '底栏',
        '按钮',
        '插件',
        pluginLabel,
        action.contribution.label,
        action.pluginId,
      ],
      target: { section: 'plugins', pluginId: action.pluginId, focusGroup: '播放器底栏按钮' },
    })
  }

  return entries
}

export function searchSettingsCatalog(
  catalog: readonly SettingsSearchEntry[],
  rawQuery: string,
  limit = 12,
): SettingsSearchMatch[] {
  const normalized = rawQuery.trim().toLowerCase()
  if (!normalized) return []
  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const matches: SettingsSearchMatch[] = []
  for (const entry of catalog) {
    const titleLower = entry.title.toLowerCase()
    const pathLower = entry.path.toLowerCase()
    const descLower = entry.description.toLowerCase()
    const keywordsLower = entry.keywords.map(k => k.toLowerCase())

    let totalScore = 0
    let allMatched = true

    for (const token of tokens) {
      let tokenScore = 0
      if (titleLower === token) tokenScore = 100
      else if (titleLower.startsWith(token)) tokenScore = 80
      else if (titleLower.includes(token)) tokenScore = 60
      else if (keywordsLower.some(k => k === token)) tokenScore = 52
      else if (keywordsLower.some(k => k.startsWith(token))) tokenScore = 42
      else if (keywordsLower.some(k => k.includes(token))) tokenScore = 34
      else if (pathLower.includes(token)) tokenScore = 24
      else if (descLower.includes(token)) tokenScore = 14

      if (tokenScore === 0) {
        allMatched = false
        break
      }
      totalScore += tokenScore
    }

    if (allMatched) {
      matches.push({ entry, score: totalScore })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title, 'zh-CN'))
  return matches.slice(0, limit)
}
