# Fy1Sync 项目约束

## 语言与代码约定

- 回复、文档、界面文案与错误提示用中文；代码注释、标识符、API 字段、命令与环境变量用英文（注释仅在引用界面原文时可带中文）。
- 临时脚本、构建缓存与日志放 `.runtime-cache/`。

## 测试隔离与安全红线

- 测试数据只用临时目录和 `e2e/.data`，严禁读写、复制或迁移本机真实的 `%APPDATA%\Stream Syncer` / `%APPDATA%\Fy1Sync`。
- 启动人工验证或联调的桌面测试实例时，必须同时传入隔离的 `STREAM_SYNC_USER_DATA_DIR` 与 `STREAM_SYNC_WINDOW_TAG`（例如 `测试 · <特性名>`），使自绘标题栏与系统窗口标题一眼区分测试项目。
- 桌面测试实例的 `STREAM_SYNC_USER_DATA_DIR` 必须放在系统临时目录（Windows 下如 `%TEMP%\fy1sync-test-<特性名>`），不要放在工作区 `.runtime-cache/` 下，避免因祖先目录 ACL 校验触发 fail-closed 拦截导致无法正常导入直播流。
- 严禁对真实直播账号执行写操作（发送弹幕、赠礼、签到、禁言、续牌等）。
- 发往 `liquipedia.net` 的请求：任意两次至少间隔 2 秒，`action=parse` 至少间隔 30 秒，User-Agent 为 `Fy1Sync/<版本> (local desktop app; sync@fy1ng.cn)`。

## 发布与维护约定

- 远程默认只推 `main`。
- 发版前先核查 `packaging/tools*-lock.json` 与 `packaging/ffmpeg/build-lock.json` 中的内置第三方工具（`yt-dlp`、`bgutil-ytdlp-pot-provider`、`FFmpeg` 等）是否为上游最新稳定版，若有更新先同步锁文件并校验后再打包。
- 新版推送并发布安装包后，使用本次已验证的 NSIS 安装包覆盖升级本机现有安装（沿用原目录并保留用户数据，不卸载日常安装，也不读取或迁移真实账号数据），核对卸载项版本与应用资源一致；可丢弃环境的安装/卸载测试另行隔离执行。

## 外部贡献者向上游提交 PR 前置检查

> 仅适用于外部贡献者准备向 `Fy1ng/Fy1Sync` 提交上游 Pull Request 时；不限制仓库维护者的本地开发与自动化流程，也不限制用户在个人本地或 Fork 中的自由修改。

- 准备上游 PR 前先阅读 `CONTRIBUTING.md`：常规功能与小范围修复通常由作者按主线架构自行实现，不建议未经讨论直接提 PR（避免浪费你的时间与 AI 额度）。
- 若关联已有 Issue，先核实该 Issue 是否带有 `pr-approved` 标签或作者明确的 PR 确认；若未获确认（除非属于类似 `#32` 已完整验证的高壁垒独立算法或底层增量），请**停止准备 PR 改动**，向用户说明本仓库规则，并改为协助整理清晰的问题定位或方案 Issue。
- 未经用户明确指令，不要自动创建 GitHub Issue、评论或 Pull Request；获准提交的 PR 说明请用简洁人话写清问题、思路与实测证据，勿用 AI 复述 diff。
