# Fy1Sync Windows x64, macOS/Linux arm64/x64 桌面构建第三方声明

CS2 schedule metadata is by [Liquipedia contributors](https://liquipedia.net/counterstrike/Liquipedia:Matches), under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). Fy1Sync extracts match, team, tournament and stream fields from the MediaWiki API and supplies attribution with every schedule response. Cached metadata retains the same license. The offline fixture is a trimmed API response; its source and modifications are recorded in `server/esports/fixtures/README.md`.

预置战队队标来自 [Liquipedia Commons](https://liquipedia.net/commons/Main_Page), 商标、著作权及其他相关权利归各战队或相应权利人所有. 图片不因赛程数据采用 CC BY-SA 而自动取得该许可. Fy1Sync 根据用户自担风险预置的决定随包分发队标, 收到权利人要求即移除. 选队依据为 [Liquipedia Global VRS](https://liquipedia.net/counterstrike/Valve_Regional_Standings) 在 2026-10-26 的前 64 队, 固定清单见 `packaging/team-logos.json`; 安装包 `resources/team-logos/manifest.json` 记录逐图来源 URL、SHA256、大小和下载时间.

赛程中的赛事图标同样来自 Liquipedia Commons, 商标、著作权及其他相关权利归各主办方或相应权利人所有; Liquipedia 将其标注为合理使用 (`fairuselogo`), 不是自由许可. Fy1Sync 不随包分发赛事图标, 只在赛程显示时按需下载并缓存在用户数据目录, 按用户自担风险的决定使用, 收到权利人要求即停止显示.

Fy1Sync itself is Copyright (C) 2026 Fy1ng and is licensed under the GNU General Public License, version 3 or (at your option) any later version (`GPL-3.0-or-later`). The full text is `LICENSE` in the source repository and `licenses/Fy1Sync-LICENSE.txt` in the package. Third-party programs remain separate executables or provider resources, outside app.asar, with their own terms listed below.

Windows 浏览器登录态导入助手为 Fy1Sync 自有 Rust 源码, 位于 `crates/browser-credentials`, 采用与应用一致的 GPL-3.0-or-later. 其独立 Cargo.lock 固定依赖版本, Windows 包在 `resources/native/licenses` 保存每个实际构建依赖的原始许可及 `index.json`. ABE 公开参数和版本 4 兼容性参考 [Bitwarden Chromium Importer PR #24784](https://github.com/bitwarden/clients/pull/24784), 未集成 rookie-cookies 的浏览器进程注入代码. YouTube 只读账号列表响应结构参考 [YouTube.js](https://github.com/LuanRT/YouTube.js), 未引入该库作为运行依赖.

Huya's minimal TarsV3 protocol implementation and golden request/response fixtures reference [biliup/biliup commit 48a0d234794bb918e211076b357823438e8c109d](https://github.com/biliup/biliup/tree/48a0d234794bb918e211076b357823438e8c109d), MIT, Copyright (c) 2019 ForgQi. The full notice is retained in `server/platforms/fixtures/huya-biliup-LICENSE.txt` and shipped at `licenses/ported/huya-biliup-LICENSE.txt`; preserve it with redistributed implementations or fixture copies. No Simple Live code is included.

抖音弹幕的本地握手签名移植自 [jwwsjlm/douyinLive](https://github.com/jwwsjlm/douyinLive/blob/af34f7c2ea2c4df90c6f4659e967fb31815d9255/internal/webcastsign/native.go), commit `af34f7c2ea2c4df90c6f4659e967fb31815d9255`. 确定性签名测试向量来自同提交的 `internal/webcastsign/native_test.go`. 接收协议字段参考 [jwwsjlm/douyinlive-proto](https://github.com/jwwsjlm/douyinlive-proto/blob/main/protobuf/new_douyin.proto), 仅实现文字聊天, 控制和必要确认字段, 不包含生成的运行时; 协议字段核对与边界说明保存在 `server/danmaku/douyinProtocol-NOTICE.txt`（随包分发至 `licenses/ported/douyinProtocol-NOTICE.txt`）. 普通福袋只读字段说明保存在 `server/douyin/fixtures/douyinLottery-NOTICE.txt`（随包分发至 `licenses/ported/douyinLottery-NOTICE.txt`）. TypeScript 实现不执行下载的脚本或使用在线签名服务. 两个来源采用的 MIT 许可及各自版权行如下, 同时完整保存在 `server/danmaku/fixtures/douyin-LICENSE.txt`（随包分发至 `licenses/ported/douyin-LICENSE.txt`）.

```text
MIT License

Copyright (c) 2025 今晚打打
Copyright (c) 2026 jwwsjlm

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

抖音普通文字弹幕的本地 HTTP A-Bogus 签名算法移植自 [Johnserf-Seed/F2](https://github.com/Johnserf-Seed/f2/blob/f6be8c0ffba9a127075bbeafe4838716650b6325/f2/utils/crypto/bytedance/abogus.py), 作者 JohnserfSeed, Apache License 2.0. TypeScript 移植包含独立 SM3, 每次签名单独初始化状态, 仅对已经编码的查询串签名. 匿名令牌初始化载荷取自同提交的 `f2/conf/conf.yaml`, 不携带账号 Cookie 或弹幕内容. 原始许可证和修改说明保存在 `server/douyin/fixtures/f2-LICENSE.txt` 和 `f2-NOTICE.txt`, 随包分发到 `licenses/douyin-http/`.

抖音纯 HTTP 登录的现代 A-Bogus, passport 编码, dtrait 和匿名设备报告算法参考 [cv-cat/catbus](https://github.com/cv-cat/catbus/tree/48a27b9b62c41580cc61edfba767b1ff0a2cb8c3), 固定提交 `48a27b9b62c41580cc61edfba767b1ff0a2cb8c3`, MIT License, Copyright (c) 2026 cv-cat. 本项目仅移植独立 TypeScript 算法与公开设备档案, 不包含其页面 SDK 运行器或自动短信流程. 修改说明和完整许可保存在 `server/douyin/fixtures/catbus-NOTICE.txt` 与 `catbus-LICENSE.txt`, 随包分发到 `licenses/douyin-http/`. 档案中的渲染特征来自上游历史公开采样, 不代表本机测量.

抖音登录签名的环境标记及独立测试参考 [Evil0ctal/Douyin_TikTok_Download_API](https://github.com/evil0ctal/douyin_tiktok_download_api/tree/3c045e11aecd58ab076562f1246931b9dd5d909b), 固定提交 `3c045e11aecd58ab076562f1246931b9dd5d909b`, Apache License 2.0. 原始许可与修改说明为 `server/douyin/fixtures/dtk-LICENSE.txt` 和 `dtk-NOTICE.txt`, 随包分发到 `licenses/douyin-http/`. 公开浏览器样本和离线合成向量仅用于测试, 不包含账号凭据.

## Fixed runtime inputs

| Component | Fixed input | License and source |
| --- | --- | --- |
| Electron | 44.9.3 | MIT plus Chromium and other licenses. Keep `LICENSE.electron.txt` and `LICENSES.chromium.html` shipped by Electron (at the application root on Windows/Linux and under `Fy1Sync.app/Contents/Resources/` on macOS). Source: https://github.com/electron/electron/tree/v44.9.3 |
| React, react-dom, scheduler, hls.js, parse5, entities, Undici, @tanstack/react-virtual and @tanstack/virtual-core | Exact installed production versions matching package-lock.json | Original LICENSE/COPYING/NOTICE files are copied under licenses/application-npm, with exact versions and source/integrity metadata in application-npm-dependencies.json. React packages, parse5, Undici and the TanStack Virtual packages use MIT, hls.js uses Apache-2.0, and entities uses BSD-2-Clause; retain their original copyright notices. The bundled network-runtime.cjs installs the locked Undici implementation in the app and Node helper processes. |
| Rust/WASM dependencies | Exact registry crate versions in Cargo.lock | Original license files are extracted from official crates.io source archives after checking their SHA256 against Cargo.lock. application-rust-dependencies.json records versions and source links. This includes locked build-time crates conservatively; it does not ship Rust tooling. |
| FFmpeg and ffprobe | Fy1Sync minimal shared build 9.1-74e4393595-fy1sync.1, version n9.1-fy1sync.1 | LGPL-2.1-or-later, built by Fy1Sync from FFmpeg commit 74e4393595cf2b5857f0da925c4e0dd74ea306e5 (tag n9.1) without GPL, version3 or nonfree components. Matching source, patches metadata, build scripts, configuration and hashes are included in the source archive and build-manifest.json. |
| FFmpeg native dependencies | Static zlib 1.3.2; on Windows x64, GCC 14.2.0 runtime, MinGW-w64 12.0.0 runtime and winpthreads from the locked WinLibs toolchain | Original zlib, MinGW-w64 and winpthreads notices and GCC COPYING3/COPYING.RUNTIME are retained under licenses/ffmpeg. FFmpeg itself uses Windows Schannel (Windows), Secure Transport (macOS), or the host system's `libgnutls.so.30` (Linux) for HTTPS with server certificate verification enabled by default, so `tools/ffmpeg/` does not ship OpenSSL or GnuTLS. Note that the separate standalone `yt-dlp` bundles (including Linux `yt-dlp_linux` / `yt-dlp_linux_aarch64`) embed OpenSSL 3.5.4 under Apache-2.0 (`licenses/Apache-2.0.txt`); see `yt-dlp` and Linux sections below. |
| yt-dlp | Official standalone executables (`yt-dlp.exe` on Windows, `yt-dlp_macos` on macOS, `yt-dlp_linux` / `yt-dlp_linux_aarch64` on Linux) 2026.11.23 | Official bundled executable is GPLv3+ because it incorporates third-party code (and embeds Python runtime libraries including OpenSSL 3.5.4 under Apache-2.0, retained in `licenses/Apache-2.0.txt`). The Python project source alone being Unlicense does not make this executable Unlicense. Preserve source archive, `licenses/yt-dlp-LICENSE.txt` and third-party license information. https://github.com/yt-dlp/yt-dlp/tree/2026.11.23 |
| bgutil-ytdlp-pot-provider | 2.0.2, Python plugin and one-shot JavaScript provider | GPL-3.0-only. Full matching provider source is included. Only script-mode Python files are exposed to yt-dlp at runtime; no HTTP provider server is started. https://github.com/Brainicism/bgutil-ytdlp-pot-provider/tree/2.0.2 |
| Noto Sans SC | Variable wght, @fontsource-variable/noto-sans-sc 5.3.1 split files, renamed `Studio Sans` in CSS | SIL OFL 1.1, Copyright 2014-2021 Adobe, Reserved Font Name 'Source'. Full OFL 1.1 text shipped at `licenses/fonts/noto-sans-sc/OFL.txt` (source: `src/studio/fonts/noto-sans-sc/OFL.txt`). Upstream: https://github.com/notofonts/noto-cjk |
| Barlow Semi Condensed | @fontsource/barlow-semi-condensed 5.3.0, weights 300-700, latin and latin-ext, renamed `Studio Figures` in CSS | SIL OFL 1.1, Copyright 2017 The Barlow Project Authors. Full OFL 1.1 text shipped at `licenses/fonts/barlow-semi-condensed/OFL.txt` (source: `src/studio/fonts/barlow-semi-condensed/OFL.txt`). Upstream: https://github.com/jpt/barlow |
| 得意黑 Smiley Sans | v2.0.1, SmileySans-Oblique.ttf.woff2 unmodified, renamed `Studio Display` in CSS | SIL OFL 1.1, Copyright 2022-2024 atelierAnchor, Reserved Font Names Smiley and 得意黑. Full OFL 1.1 text shipped at `licenses/fonts/smiley-sans/OFL.txt` (source: `src/studio/fonts/smiley-sans/OFL.txt`). Upstream: https://github.com/atelier-anchor/smiley-sans |
| DINish (basic glyph priors) | 32x48 bitmap priors in `src/recognition/basicGlyphPriors.json` rasterized from DINish Bold / Condensed Bold commit `a5f3b2a3b932336225815bf9005e3b72cc3de71c` | SIL OFL 1.1. Full OFL 1.1 text shipped at `licenses/fonts/dinish/OFL.txt` (source: `src/recognition/basic-glyphs/DINish-OFL.txt`). Upstream: https://github.com/playbeing/dinish |
| Lucide `corner-down-left` icon | lucide-static 1.63.0, one SVG path in `src/studio/kit.tsx` (`enter`) | ISC, Copyright (c) 2026 Lucide Icons and Contributors (full ISC notice reproduced below). Source: https://github.com/lucide-icons/lucide |

```text
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2023 as part of Feather (MIT).
All other copyright (c) for Lucide are held by Lucide Contributors 2026.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

`tools-lock.json` records each download URL, exact length and SHA256. The preparation script copies the original license texts, font SIL OFL 1.1 texts (`licenses/fonts/`), ported protocol notices (`licenses/ported/` and `licenses/douyin-http/`), FFmpeg build/version output and build manifest into `resources/tools/licenses/`, together with provider source, yt-dlp source and the unmodified FFmpeg source-and-build archive. The latter contains the original FFmpeg, zlib and MinGW-w64 source packages, preserving their per-file copyright notices, as well as the ordered patches, locked build inputs, scripts, configuration and validation evidence. The license texts and FFmpeg patches are also extracted under `licenses/ffmpeg/`. `provider-dependencies.json` records the exact npm package versions, SPDX declarations, registry source URLs and integrity values from the effective patched lock described below. Package license files in the provider's production dependencies are retained. No dependency install scripts run during preparation.

The provider's `canvas` dependency is removed before installation, so neither canvas nor its native libraries are shipped. Without canvas, jsdom's `getContext()` returns null; PO token generation was verified to be unaffected.

macOS 使用与上表 Windows FFmpeg 相同的固定 commit (`n9.1`) 和 zlib 1.3.2, 在 arm64/x64 本机使用 Apple clang/SDK 编译 LGPL-2.1-or-later 共享库. 最低系统版本与 Electron 44 统一为 macOS 13.0, zlib/FFmpeg 通过固定部署环境和 clang flags 指定该基线, 并核验每个运行文件的 Mach-O load commands. macOS 运行包不包含 GCC, MinGW-w64 或 winpthreads; 系统 Secure Transport, Security 和 CoreFoundation 提供 HTTPS 与默认开启的系统证书校验. 不随包分发 Apple SDK 或系统 framework. 媒体能力与原锁一致, Secure Transport 不支持的 DTLS/UDP 不启用. Matching source tar.gz 保留两个原始源码包, 原始许可证, 构建脚本, 补丁配置, source/mac 锁和验证证据. 运行库保留可替换的共享 ABI 文件, 不宣称系统工具链构建跨主机字节可复现.

macOS yt-dlp 使用官方 `yt-dlp_macos` 2026.11.23 universal 可执行文件, 在包内命名为 `tools/yt-dlp`; 来源, size 和 SHA256 固定在 `packaging/tools-mac-lock.json`. bundled executable 仍按 GPLv3+ 对待, 原始 Python source 的 Unlicense 不改变官方打包执行文件及其内嵌依赖（含 Apache-2.0 许可的 OpenSSL 3.5.4）许可. 与 Windows 一样保留相同版本的 source tar.gz, LICENSE, `licenses/Apache-2.0.txt` 和第三方许可信息. macOS provider 使用相同的 2.0.2 source/plugin 和 patched lock, 不运行 dependency install scripts.

The provider source archive remains the unmodified upstream 2.0.2 source. This local build applies five production transitive dependency patches through `provider-dependency-patches.json` and a separately checked-in `provider-package-lock.json`: follow-redirects 1.16.0 -> 1.16.2, ip-address 10.7.3 -> 10.7.4, body-parser 2.3.0 -> 2.4.0, Undici 7.30.0 -> 7.30.1 and basic-ftp 6.2.1 -> 6.2.6. These address GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c, GHSA-rxp7-6hxx-x8q5, GHSA-27r3-jxmh-p828, GHSA-xjj6-f33q-929c, GHSA-mrwp-f3q8-3g9p, GHSA-5pm8-86m8-9m6r and GHSA-r4jh-29pc-gfqr without modifying provider implementation. The packaged server contains the effective package.json/lock; the patch manifest and full original source are retained together. The final dependency index describes the patched build, not an unmodified upstream dependency installation. The separate Electron update addresses GHSA-jr5w-w6x2-84p9 and is recorded in the runtime table above.

## Source and availability boundaries

The matching FFmpeg runtime, source-and-build archive and build manifest are fixed assets of the Fy1Sync Release `ffmpeg-9.1-fy1sync.1`. Preserve the verified local `.packaging/downloads/` cache. Preparation can first copy identical assets from `.packaging/ffmpeg-build/out/9.1-74e4393595-fy1sync.1/`; otherwise it uses only the locked Release URLs. Anonymous downloads will fail while the repository is private, so a local build or verified cache is required in that case. An unavailable locked asset makes preparation fail; it must never silently select another build.

The build manifest records the source, toolchain, dependency and patch identities, full configuration and runtime file hashes. The source archive contains the corresponding FFmpeg modifications and rebuild materials, including the original native dependency notices. Users may replace compatible shared FFmpeg libraries to debug their modifications, subject to the included licenses; preparation and packaging integrity checks do not impose an application runtime restriction on such replacement. The build identity and validation evidence do not claim byte-for-byte reproducibility across different build paths or machines.

## Manual yt-dlp updates

An explicitly requested update uses only the official stable GitHub release, the host platform's official `yt-dlp.exe`, `yt-dlp_macos`, `yt-dlp_linux` or `yt-dlp_linux_aarch64` and `SHA2-256SUMS` assets, HTTPS and a bounded GitHub/CDN host allowlist. SHA256 checks detect corruption and mismatch; hashes fetched from the same official origin are not an independent publisher signature. New executable versions live in userData and do not overwrite the bundled executable. Keep the corresponding source and license information from the selected official release when redistributing an updated executable. Provider updates require an application package update.

FFmpeg reference: https://ffmpeg.org/legal.html

Build references: packaging/ffmpeg/README.md, scripts/build-ffmpeg.mjs and https://www.electron.build/nsis.html


## 摄像头 WebGPU 超分

以下代码和权重均按固定提交手工移植为 WGSL, 仅用于摄像头小窗. 中间纹理为 rgba16float.

### AMD FSR 1 EASU / RCAS

来源: [agyild FSR.glsl mpv hook](https://gist.github.com/agyild/82219c545228d70c5604f865ce0b0ce5/f1794d720013ccd9c5c86a0f20fddd71e0375f94), revision `f1794d720013ccd9c5c86a0f20fddd71e0375f94`; RGB 算法参考 [AMD ffx-fsr/ffx_fsr1.h](https://github.com/GPUOpen-Effects/FidelityFX-FSR/blob/a21ffb8f6c13233ba336352bdff293894c706575/ffx-fsr/ffx_fsr1.h), commit `a21ffb8f6c13233ba336352bdff293894c706575`. 对应 `src/media/upscale/fsr.ts`, RCAS 固定为 0.2 stops.

```text
Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.  IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### WebSR 真人/3D 重训权重

来源: [sb2702/websr](https://github.com/sb2702/websr/tree/a756eb82ec7d95553bded6bbd669d85bf2b288ff), commit `a756eb82ec7d95553bded6bbd669d85bf2b288ff`, `weights/anime4k/cnn-2x-s-rl.json` 和 `cnn-2x-m-rl.json`. [权重说明](https://github.com/sb2702/websr/blob/a756eb82ec7d95553bded6bbd669d85bf2b288ff/weights/anime4k/README.md) 标明 real-life retraining. 对应 `src/media/upscale/anime4k.ts` 的 typed Float32Array 数值, 默认使用 M. 仓库 MIT 许可原文如下.

```text
MIT License

Copyright (c) 2023 Sam Bhattacharyya

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Anime4K CNN-2x mpv 图结构

来源: [bloc97/Anime4K](https://github.com/bloc97/Anime4K/tree/7684e9586f8dcc738af08a1cdceb024cc184f426), commit `7684e9586f8dcc738af08a1cdceb024cc184f426`, `glsl/Upscale/Anime4K_Upscale_CNN_x2_S.glsl` 和 `Anime4K_Upscale_CNN_x2_M.glsl`. 对应 `src/media/upscale/anime4k.ts` 的卷积, CReLU 与 depth-to-space 图. 仓库许可及 shader 的版权行一并保留.

```text
MIT License

Copyright (c) 2019 bloc97
Copyright (c) 2019-2021 bloc97
All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Linux 发布包

Linux x64/arm64 使用相同固定版本的 FFmpeg (`n9.1`) 和 zlib 源码, 在目标 CPU 架构的 Ubuntu 22.04 runner 上构建. FFmpeg 保持 LGPL-2.1-or-later 共享库模式, 动态链接宿主系统的 `libgnutls.so.30` 进行默认开启的 TLS 证书验证, 系统 GnuTLS 库不随应用重新分发. 应用包内保留 FFmpeg/zlib 原始源码, 补丁配置, 构建配置, 工具链版本, 校验清单和许可文件.

Linux 工具包随附官方对应架构的 `yt-dlp` 独立可执行文件（`yt-dlp_linux` / `yt-dlp_linux_aarch64` `2026.11.23`, 固定在 `packaging/tools-linux-lock.json`, 整体按 GPLv3+ 分发）, 该独立打包二进制内嵌了 Python 运行时与 **OpenSSL 3.5.4（`libssl.so.3` / `libcrypto.so.3`, 采用 Apache License 2.0）**; Apache License 2.0 原文随包保存在 `resources/tools/licenses/Apache-2.0.txt`, `yt-dlp` 源码归档与许可证保存在 `resources/tools/licenses/sources/yt-dlp-source.tar.gz` 及 `resources/tools/licenses/yt-dlp-LICENSE.txt`. DEB, AppImage 与 tar.gz 均保留根目录 `LICENSE.electron.txt` 与 `LICENSES.chromium.html`.
