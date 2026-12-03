import { locateTool, locateYouTubePotProvider, toolOverride, type ToolContext, type ToolName, type ToolSettings } from './toolLocator'
import { toolVersion } from './toolVersions'
import type { ToolUpdateEgress, ToolUpdaterService, ToolUpdateState } from './toolUpdater'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import toolsLock from '../packaging/tools-lock.json'

function updaterStateKey(state: ToolUpdateState): string {
  return JSON.stringify([state.phase, state.activeVersion ?? '', state.previousVersion ?? '', state.downloadedVersion ?? '', state.message])
}

const FAILED_VERSION_TTL_MS = 5_000
type CachedVersion = { promise: Promise<string>; expiresAt?: number }

export interface ToolInfo { name: ToolName; source: 'external' | 'managed' | 'bundled' | 'PATH'; version: string; available: boolean }
export interface ToolsStatus {
  tools: ToolInfo[]
  provider: { available: boolean; source: 'external' | 'bundled' | 'none'; version: string }
  update: ToolUpdateState
  updateEgress?: ToolUpdateEgress
  bundledYtdlpVersion?: string
  canRestoreBundled?: boolean
  externalYtdlp: boolean
  fixturesAvailable: boolean
  bundledAvailable: boolean
}
export interface ToolsService {
  status(): Promise<ToolsStatus>
  update(): Promise<ToolsStatus>
  cancelUpdate(): Promise<ToolsStatus>
  restore(target: 'previous' | 'bundled'): Promise<ToolsStatus>
}
export class DesktopTools implements ToolsService {
  private versions = new Map<string, CachedVersion>()
  private actionEpoch = 0
  private restoreErrorSeq = 0
  private pendingRestoreError?: { seq: number; stateKey: string; errorReason: 'storage'; message: string; errorHint: string }
  constructor(private readonly settings: ToolSettings, private readonly context: ToolContext, private readonly updater: ToolUpdaterService,
    private readonly env = process.env, private readonly fixturesAvailable = false) {}
  private async readCachedVersion(file: string, ytdlp: boolean, key: string, fresh = false): Promise<string> {
    if (fresh) {
      this.versions.delete(key)
      const resolved = await toolVersion(file, ytdlp).catch(() => '版本读取失败')
      if (!this.versions.has(key)) {
        if (this.versions.size > 32) this.versions.clear()
        this.versions.set(key, {
          promise: Promise.resolve(resolved),
          ...(resolved === '版本读取失败' ? { expiresAt: Date.now() + FAILED_VERSION_TTL_MS } : {}),
        })
      }
      return resolved
    }
    let entry = this.versions.get(key)
    if (entry?.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.versions.delete(key)
      entry = undefined
    }
    if (!entry) {
      if (this.versions.size > 32) this.versions.clear()
      const next: CachedVersion = { promise: Promise.resolve('') }
      next.promise = toolVersion(file, ytdlp).catch(() => {
        next.expiresAt = Date.now() + FAILED_VERSION_TTL_MS
        return '版本读取失败'
      })
      this.versions.set(key, next)
      entry = next
    }
    return entry.promise
  }
  private async verifyYtdlpExecutable(file: string, fresh = false): Promise<string | undefined> {
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size <= 0) return undefined
      const platform = this.context.platform ?? process.platform
      await access(file, platform === 'win32' ? constants.R_OK : constants.X_OK)
      const key = `${file}:${info.size}:${info.mtimeMs}`
      const resolved = await this.readCachedVersion(file, true, key, fresh)
      return resolved && resolved !== '版本读取失败' ? resolved : undefined
    } catch { return undefined }
  }
  private async bundledYtdlpVersion(fresh = false): Promise<string | undefined> {
    if (!this.context.bundledDir) return undefined
    try {
      const file = await locateTool('yt-dlp', {}, {}, { bundledDir: this.context.bundledDir, platform: this.context.platform })
      return await this.verifyYtdlpExecutable(file, fresh)
    } catch { return undefined }
  }
  private async hasRestoreBundledFallback(fresh = false): Promise<boolean> {
    if (this.context.bundledDir) return Boolean(await this.bundledYtdlpVersion(fresh))
    try {
      const file = await locateTool('yt-dlp', this.settings, this.env, { platform: this.context.platform })
      return Boolean(await this.verifyYtdlpExecutable(file, fresh))
    } catch { return false }
  }
  async status(): Promise<ToolsStatus> {
    const statusStartSeq = this.restoreErrorSeq
    const managed = await this.context.managedYtdlp?.()
    const [tools, provider, verifiedBundledVersion, canRestoreBundled] = await Promise.all([
      Promise.all((['ffmpeg', 'ffprobe', 'yt-dlp'] as const).map(async name => {
        const source = toolOverride(name, this.settings, this.env) ? 'external' : name === 'yt-dlp' && managed ? 'managed' : this.context.bundledDir ? 'bundled' : 'PATH'
        try {
          const file = await locateTool(name, this.settings, this.env, this.context)
          const metadata = await stat(file), key = `${file}:${metadata.size}:${metadata.mtimeMs}`
          const version = await this.readCachedVersion(file, name === 'yt-dlp', key)
          return { name, source, version, available: true } as ToolInfo
        } catch { return { name, source, version: '不可用', available: false } as ToolInfo }
      })),
      locateYouTubePotProvider(this.env, this.context),
      this.bundledYtdlpVersion(),
      this.hasRestoreBundledFallback(),
    ])
    const bundledYtdlpReady = Boolean(verifiedBundledVersion)
    const externalProvider = !!(this.env.STREAM_SYNC_POT_PLUGIN_DIR || this.env.STREAM_SYNC_POT_SERVER_HOME)
    const externalYtdlp = toolOverride('yt-dlp', this.settings, this.env)
    let updateEgress: ToolUpdateEgress | undefined
    if (this.updater.egress) {
      try { updateEgress = await this.updater.egress() }
      catch {
        updateEgress = {
          mode: 'system',
          protocol: 'unavailable',
          fallbackDirect: false,
          problem: 'proxy-resolution-failed',
          label: '无法读取系统代理',
          detail: '请检查系统代理设置，或在「设置 > 通用 > 网络」改用自定义代理。',
        }
      }
    }
    // Snapshot updater state after async egress/tool lookups so responses never lag behind completed actions.
    let update = this.updater.state()
    if (this.pendingRestoreError) {
      const newerThanThisStatus = this.pendingRestoreError.seq > statusStartSeq
      if ((!newerThanThisStatus && canRestoreBundled) || updaterStateKey(update) !== this.pendingRestoreError.stateKey) {
        this.pendingRestoreError = undefined
      } else {
        update = {
          ...update,
          phase: 'error',
          errorReason: this.pendingRestoreError.errorReason,
          message: this.pendingRestoreError.message,
          errorHint: this.pendingRestoreError.errorHint,
        }
      }
    }
    if (externalYtdlp && update.phase === 'ready') update.message = '更新已下载，当前仍使用自定义 yt-dlp'
    return {
      tools,
      provider: { available: !!provider, source: provider ? externalProvider ? 'external' : 'bundled' : 'none', version: provider ? externalProvider ? '外部配置' : toolsLock.providerVersion : '不可用' },
      update,
      ...(updateEgress ? { updateEgress } : {}),
      ...(verifiedBundledVersion ? { bundledYtdlpVersion: verifiedBundledVersion } : {}),
      canRestoreBundled,
      externalYtdlp,
      fixturesAvailable: this.fixturesAvailable,
      bundledAvailable: bundledYtdlpReady,
    }
  }
  async update(): Promise<ToolsStatus> {
    this.actionEpoch++
    this.pendingRestoreError = undefined
    await this.updater.update()
    return this.status()
  }
  async cancelUpdate(): Promise<ToolsStatus> {
    this.actionEpoch++
    this.pendingRestoreError = undefined
    await this.updater.cancel()
    return this.status()
  }
  async restore(target: 'previous' | 'bundled'): Promise<ToolsStatus> {
    if (target === 'bundled') {
      const beforeEpoch = this.actionEpoch
      const beforeState = this.updater.state()
      const beforeKey = updaterStateKey(beforeState)
      if (['checking', 'downloading', 'verifying'].includes(beforeState.phase)) {
        await this.updater.restore(target)
        return this.status()
      }
      if (!await this.hasRestoreBundledFallback(true)) {
        const afterState = this.updater.state()
        if (this.actionEpoch === beforeEpoch && updaterStateKey(afterState) === beforeKey) {
          this.pendingRestoreError = {
            seq: ++this.restoreErrorSeq,
            stateKey: beforeKey,
            errorReason: 'storage',
            message: '当前运行环境没有可用的内置 yt-dlp，已保留当前版本。',
            errorHint: '开发模式或安装包缺少内置工具时无法切换回内置版本，请保留当前版本或重新安装应用。',
          }
        }
        return this.status()
      }
      if (this.actionEpoch !== beforeEpoch || updaterStateKey(this.updater.state()) !== beforeKey) {
        return this.status()
      }
    }
    this.actionEpoch++
    this.pendingRestoreError = undefined
    await this.updater.restore(target)
    return this.status()
  }
}
