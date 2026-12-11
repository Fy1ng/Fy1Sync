# 应用在线更新发布

应用在线更新用于分发已签名的完整应用安装包（Windows x64 NSIS），与赛程和队标等数据更新分开：

- 客户端通过内置 Ed25519 公钥校验 `manifest.txt`（与 `manifest.json` 字节一致）的签名和版本号，在应用内下载并校验完整安装包，用户明确确认后退出并打开安装向导。不静默执行安装包，不提权安装，不为便携版或开发实例冒充已安装版升级。
- 已移除独立前端热更新通道。为保持与旧版客户端（`<= v0.7.3`）的协议兼容，新签发的 `schemaVersion: 1` 清单仍保留 5 个顶层字段并固定写入 `"frontend": null`；新版客户端启动时会在后台按白名单安全清理历史残留的 `<userData>/online-updates/frontend/` 目录。

## 信任与兼容边界

应用代码更新使用独立 Ed25519 公钥，不复用其他数据发布密钥。签名覆盖 payload 原始 UTF8 字节，哈希和精确字节数覆盖整个安装包。客户端只选择内置 GitHub / GitCode 来源 ID，不能由前端更改公钥或任意指定下载地址。两源共用同一份清单和签名，镜像滞后不能导致降级，下载失败也不静默切源。

每跳下载都要求 HTTPS、严格 TLS 证书与域名校验以及精确来源白名单。直连会固定本次解析到的有效单播 IP（兼容用户自定义网段的 TUN / Fake-IP / NAT64），仅拒绝未指定地址与组播地址；用户显式配置的系统 HTTP / SOCKS5 代理由代理端负责远端 DNS 解析并保留端到端 TLS 校验。不会因更新偷偷关闭用户代理或放宽到任意重定向来源。

## 首次密钥与分发源准备

本工具不联网，不创建远端分支，不上传文件，不执行 Git 命令或安装包。代码实现完成不代表公共更新源已有发布内容。

如果主代理已为本次实现配置专用应用发布密钥，后续直接复用，不重复生成。尚未配置时，在仓库和公开目录之外显式创建：

```powershell
node scripts/online-update-release.mjs keygen --out C:/private/fy1sync-application-signing
```

生成 `private-key.pem` 和 `public-key.spki.txt`，不覆盖已有密钥，不把私钥输出到终端。Windows 下需使用仅发布人员和 SYSTEM 可访问的目录 ACL；POSIX 的文件 mode 不能替代 Windows ACL。私钥不能提交、上传、放进更新目录或打包进应用，也不能粘贴到工单和日志。

来源配置仅包含公开镜像地址和该专用公钥：

```json
{
  "mirrors": [
    { "id": "gitcode", "manifestUrl": "https://raw.gitcode.com/Fy1ng/Fy1Sync/raw/app-updates/manifest.txt" },
    { "id": "github", "manifestUrl": "https://raw.githubusercontent.com/Fy1ng/Fy1Sync/refs/heads/app-updates/manifest.txt" }
  ],
  "publicKey": "public-key.spki.txt 中的单行 Base64 公钥"
}
```

将配置保存为客户端实际使用的公开来源配置，制作时通过 `--source` 传入。发布工具核对公私钥匹配，并按指纹拒绝使用已有数据发布公钥。

## 完整应用更新

使用项目现有 Windows NSIS 构建和安装验证流程生成正式 `.exe`，并准备不含哈希的描述文件：

```json
{
  "version": "0.8.0",
  "platform": "win32",
  "arch": "x64",
  "notes": "完整应用更新的说明。",
  "downloads": {
    "github": {
      "url": "https://github.com/Fy1ng/Fy1Sync/releases/download/v0.8.0/Fy1Sync-0.8.0-win-x64-nsis.exe",
      "redirectOrigins": ["https://release-assets.githubusercontent.com"]
    },
    "gitcode": {
      "url": "https://downloads.example.com/replace-with-verified-gitcode-asset-url.exe",
      "redirectOrigins": []
    }
  }
}
```

GitCode 的示例地址不能用于实际发布。上传附件后填入实际可匿名下载的 HTTPS 地址，只列实测必要的精确重定向 origin，不使用通配符或带账号、token 的 URL。每个来源只使用自己的条目，不把 GitCode 来源隐式转到 GitHub。所有镜像必须返回同一个安装包字节序列。

```powershell
node scripts/online-update-release.mjs prepare `
  --application C:/release-input/application.json `
  --installer .release/Fy1Sync-0.8.0-win-x64-nsis.exe `
  --catalog-revision 2 `
  --source packaging/online-update-source.json `
  --key C:/private/fy1sync-application-signing/private-key.pem `
  --out .runtime-cache/application-release
```

工具检查 PE 文件头，流式计算 SHA256 和大小，将安装包写到 `installers/<sha256>.exe`，不把整个大安装包载入内存。描述中的版本、下载地址、说明、镜像键顺序或安装包字节有变化时都应提高应用版本，不改写已签名的同版本发布。

使用已有输出目录会自动验证其中的签名清单、不可变签名历史和内容寻址文件。`history/` 内每个文件都必须由同一应用公钥验签通过，文件名同时绑定清单 revision 和原始 payload 的 SHA256。撤回通道不会忘记此前的最高版本，撤回后重新发布必须使用更高的应用版本，即使字节完全相同也不能复用旧版本。新输出目录通过 `--previous <旧目录/manifest.json>` 关联前次发布并自动继承 `history/`。`history/` 最多 1024 条，单条最多 256 KiB，总大小最多 64 MiB。

安装包最高 1 GiB，签名清单最高 256 KiB。安装包通常不适合放进 Git 分支，应作为 Release 附件或受控静态下载服务上的文件。`installers/` 是本地交付输出，不代表应把它提交到源码或静态清单分支。

## 发布、撤回与验收

1. 完整安装包需完成安装、升级和卸载验收，单元测试不能代替安装测试。
2. 获得发布授权后，先上传两站安装附件，逐源下载核对 SHA256 和字节数。
3. 确认两源都能读取安装包后，最后更新字节一致的 `manifest.txt` 和 `manifest.json`（兼容 `<= v0.6.1` 的 `.json` 与 `v0.7.x+` 的 `.txt` 客户端）。
4. 在应用中分别选择 GitHub / GitCode 并手动检查，验证新旧版本、兼容性、下载和安装提示。下载过程不应中断播放，更换来源不应自动开始下载。

撤回通道时省略 `--application` / `--installer` 并添加 `--drop-application`，同时提高清单 revision。撤回清单阻止新下载，不远程删除用户已装版本。

`node scripts/online-update-release.mjs --help` 可查看参数。此工具始终只准备本地分发文件，不自行推送源码或发布更新。

## 桌面安装包发布说明与 GitCode 镜像同步

GitHub Release 发布流程 (`.github/workflows/release.yml`) 在上传 12 个安装包与 `SHA256SUMS.txt` 前，会运行 `node scripts/render-release-notes.mjs --out .runtime-cache/RELEASE-NOTES.md`，基于 `packaging/releases/<版本>.md` 自动置顶各平台安装包下载按钮（含 GitHub 与 GitCode 国内直链）和三步上手说明。更新 `package.json` 版本号时，需同步更新 `README.md` 首屏下载按钮中的版本号（`npm run test:packaging` 会自动校验两者一致）。

主线（`main` / GitHub）中的 `README.md` 仅保留 GitHub 下载直链，推送到 GitCode 时使用 `npm run push:gitcode`（或同时推双端 `npm run push:all`），脚本会自动在独立临时索引中生成并快进同步仅含 GitCode 下载直链的 `README.md` 到 `gitcode/main`，不会污染本地工作区和 GitHub `main`。若仓库配置了 `GITCODE_TOKEN` Secret，发布工作流会在 GitHub Release 发布后自动调用 `scripts/sync-gitcode-readme.mjs` 同步分支与标签，再调用 `node scripts/sync-gitcode-release.mjs` 将全部 14 个产物同步到 GitCode Releases；本地补传可执行 `GITCODE_TOKEN=<令牌> npm run release:gitcode -- --dir .release --notes-file .runtime-cache/RELEASE-NOTES.md`。

## 自动发布 app-updates 清单

`scripts/publish-app-update.mjs` 封装了 `scripts/online-update-release.mjs` 的离线签发流程：探测 GitHub / GitCode 上 `Fy1Sync-<版本>-win-x64-nsis.exe` 的精确重定向来源与字节数、将 `packaging/releases/<版本>.md` 清洗为纯变更说明、递增清单 revision，并仅向 `app-updates` 分支同步公开分发文件（双写同内容 `manifest.txt` 与 `manifest.json`、`history/`、`README.md`，不包含 `.exe` 安装包与私钥；`packaging/online-update-source.json` 默认指向 `.txt` 以避免 `raw.gitcode.com` 拦截 `.json` 预览）。

若在 GitHub Actions Secrets 中配置了 `ONLINE_UPDATE_PRIVATE_KEY`（对应 `packaging/online-update-source.json` 公钥的 Ed25519 私钥 PEM），`.github/workflows/release.yml` 会在发布 Release 后自动签发并推送 `app-updates` 分支到 GitHub（若同时配置了 `GITCODE_TOKEN` 也会同步推送到 GitCode）。本机配置或更新该 Secret 时可直接从私钥文件流式写入，不在终端回显密钥内容：

```powershell
Get-Content -Raw "$env:USERPROFILE\.fy1sync-publisher\application\private-key.pem" | gh secret set ONLINE_UPDATE_PRIVATE_KEY
```
