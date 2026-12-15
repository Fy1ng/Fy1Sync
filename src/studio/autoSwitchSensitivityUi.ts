import {
  resolveAutoSwitchSensitivity,
  type AutoSwitchSensitivityPreset,
  type AutoSwitchSensitivitySettings,
} from '../sync/autoSwitchCommentary'

export const AUTO_SWITCH_SENSITIVITY_OPTIONS: { value: AutoSwitchSensitivityPreset; label: string }[] = [
  { value: 'conservative', label: '保守' },
  { value: 'balanced', label: '标准' },
  { value: 'sensitive', label: '灵敏' },
  { value: 'custom', label: '自定义' },
]

export function formatSensitivitySeconds(seconds: number): string {
  const rounded = Math.round(seconds * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function describeVisualSensitivity(visual: number): string {
  if (visual <= 15) return '最保守'
  if (visual <= 35) return '偏保守'
  if (visual < 65) return '标准'
  if (visual < 85) return '偏灵敏'
  return '最灵敏'
}

export function describeSensitivityPreset(settings: AutoSwitchSensitivitySettings): string {
  const resolved = resolveAutoSwitchSensitivity(settings)
  const diverge = formatSensitivitySeconds(resolved.divergeSeconds)
  const recover = formatSensitivitySeconds(resolved.recoverSeconds)
  switch (resolved.preset) {
    case 'conservative':
      return `更稳妥，容忍更大画面差异；持续不一致 ${diverge} 秒切解说，恢复一致 ${recover} 秒切回`
    case 'balanced':
      return `默认均衡，避开短暂回放与切屏；持续不一致 ${diverge} 秒切解说，恢复一致 ${recover} 秒切回`
    case 'sensitive':
      return `响应更快，更容易识别遮挡与切屏；持续不一致 ${diverge} 秒切解说，恢复一致 ${recover} 秒切回`
    case 'custom':
      return '按下方自定义参数判定画面差异与切换等待时长'
  }
}

export function formatCompactSensitivitySummary(
  settings: AutoSwitchSensitivitySettings,
  backToOfficial = true,
): string {
  const resolved = resolveAutoSwitchSensitivity(settings)
  const diverge = formatSensitivitySeconds(resolved.divergeSeconds)
  const recover = formatSensitivitySeconds(resolved.recoverSeconds)
  const recoverPart = backToOfficial ? `切回 ${recover} 秒` : '不自动切回'
  if (resolved.preset === 'custom') {
    return `差异 ${resolved.visual}% · 切出 ${diverge} 秒 · ${recoverPart}`
  }
  return `切出 ${diverge} 秒 · ${recoverPart}`
}
