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
| FFmpeg and ffprobe | Fy1Sync minimal shared build 9.1-74e4393595-fy1sync.2, version n9.1-fy1sync.2 | GPL-2.0-or-later, built by Fy1Sync from FFmpeg commit 74e4393595cf2b5857f0da925c4e0dd74ea306e5 (tag n9.1) with static x264 (GPL-2.0-or-later) and dav1d 1.5.5 (BSD-2-Clause), without version3 or nonfree components. Matching source, patches metadata, build scripts, configuration and hashes are included in the source archive and build-manifest.json. |
| FFmpeg native dependencies | Static zlib 1.3.2, static x264 (`b35605ace3ddf7c1a5d67a2eb553f034aef41d55`, GPL-2.0-or-later), static dav1d 1.5.5 (BSD-2-Clause); on Windows x64, GCC 14.2.0 runtime, MinGW-w64 12.0.0 runtime and winpthreads from the locked WinLibs toolchain | Original zlib, x264, dav1d, MinGW-w64 and winpthreads notices and GCC COPYING3/COPYING.RUNTIME are retained under licenses/ffmpeg. FFmpeg itself uses Windows Schannel (Windows), Secure Transport (macOS), or the host system's `libgnutls.so.30` (Linux) for HTTPS with server certificate verification enabled by default, so `tools/ffmpeg/` does not ship OpenSSL or GnuTLS. Note that the separate standalone `yt-dlp` bundles (including Linux `yt-dlp_linux` / `yt-dlp_linux_aarch64`) embed OpenSSL 3.5.4 under Apache-2.0 (`licenses/Apache-2.0.txt`); see `yt-dlp` and Linux sections below. |
| yt-dlp | Official standalone executables (`yt-dlp.exe` on Windows, `yt-dlp_macos` on macOS, `yt-dlp_linux` / `yt-dlp_linux_aarch64` on Linux) 2026.12.12 | Official bundled executable is GPLv3+ because it incorporates third-party code (and embeds Python runtime libraries including OpenSSL 3.5.4 under Apache-2.0, retained in `licenses/Apache-2.0.txt`). The Python project source alone being Unlicense does not make this executable Unlicense. Preserve source archive, `licenses/yt-dlp-LICENSE.txt` and third-party license information. https://github.com/yt-dlp/yt-dlp/tree/2026.12.12 |
| bgutil-ytdlp-pot-provider | 2.0.2, Python plugin and one-shot JavaScript provider | GPL-3.0-only. Full matching provider source is included. Only script-mode Python files are exposed to yt-dlp at runtime; no HTTP provider server is started. https://github.com/Brainicism/bgutil-ytdlp-pot-provider/tree/2.0.2 |
| Inter | Variable wght, @fontsource-variable/inter 5.2.5 (latin and latin-ext), renamed `Studio Latin` in CSS | SIL OFL 1.1, Copyright (c) 2016 The Inter Project Authors. Full OFL 1.1 text shipped at `licenses/fonts/inter/OFL.txt` (source: `src/studio/fonts/inter/OFL.txt`). Upstream: https://github.com/rsms/inter |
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

macOS 使用与上表 Windows FFmpeg 相同的固定 commit (`n9.1`), zlib 1.3.2, x264 (`b35605ac`) 与 dav1d 1.5.5, 在 arm64/x64 本机使用 Apple clang/SDK 编译 GPL-2.0-or-later 共享库. 最低系统版本与 Electron 44 统一为 macOS 13.0, zlib/x264/dav1d/FFmpeg 通过固定部署环境和 clang flags 指定该基线, 并核验每个运行文件的 Mach-O load commands. macOS 运行包不包含 GCC, MinGW-w64 或 winpthreads; 系统 Secure Transport, Security 和 CoreFoundation 提供 HTTPS 与默认开启的系统证书校验. 不随包分发 Apple SDK 或系统 framework. 媒体能力与原锁一致, Secure Transport 不支持的 DTLS/UDP 不启用. Matching source tar.gz 保留全部原始源码包, 原始许可证, 构建脚本, 补丁配置, source/mac 锁和验证证据. 运行库保留可替换的共享 ABI 文件, 不宣称系统工具链构建跨主机字节可复现.

macOS yt-dlp 使用官方 `yt-dlp_macos` 2026.12.12 universal 可执行文件, 在包内命名为 `tools/yt-dlp`; 来源, size 和 SHA256 固定在 `packaging/tools-mac-lock.json`. bundled executable 仍按 GPLv3+ 对待, 原始 Python source 的 Unlicense 不改变官方打包执行文件及其内嵌依赖（含 Apache-2.0 许可的 OpenSSL 3.5.4）许可. 与 Windows 一样保留相同版本的 source tar.gz, LICENSE, `licenses/Apache-2.0.txt` 和第三方许可信息. macOS provider 使用相同的 2.0.2 source/plugin 和 patched lock, 不运行 dependency install scripts.

The provider source archive remains the unmodified upstream 2.0.2 source. This local build applies five production transitive dependency patches through `provider-dependency-patches.json` and a separately checked-in `provider-package-lock.json`: follow-redirects 1.16.0 -> 1.16.2, ip-address 10.7.3 -> 10.7.4, body-parser 2.3.0 -> 2.4.0, Undici 7.30.0 -> 7.30.1 and basic-ftp 6.2.1 -> 6.2.6. These address GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c, GHSA-rxp7-6hxx-x8q5, GHSA-27r3-jxmh-p828, GHSA-xjj6-f33q-929c, GHSA-mrwp-f3q8-3g9p, GHSA-5pm8-86m8-9m6r and GHSA-r4jh-29pc-gfqr without modifying provider implementation. The packaged server contains the effective package.json/lock; the patch manifest and full original source are retained together. The final dependency index describes the patched build, not an unmodified upstream dependency installation. The separate Electron update addresses GHSA-jr5w-w6x2-84p9 and is recorded in the runtime table above.

## Source and availability boundaries

The matching FFmpeg runtime, source-and-build archive and build manifest are fixed assets of the Fy1Sync Release `ffmpeg-9.1-fy1sync.2`. Preserve the verified local `.packaging/downloads/` cache. Preparation can first copy identical assets from `.packaging/ffmpeg-build/out/9.1-74e4393595-fy1sync.2/`; otherwise it uses only the locked Release URLs. Anonymous downloads will fail while the repository is private, so a local build or verified cache is required in that case. An unavailable locked asset makes preparation fail; it must never silently select another build.

The build manifest records the source, toolchain, dependency and patch identities, full configuration and runtime file hashes. The source archive contains the corresponding FFmpeg modifications and rebuild materials, including the original native dependency notices. Users may replace compatible shared FFmpeg libraries to debug their modifications, subject to the included licenses; preparation and packaging integrity checks do not impose an application runtime restriction on such replacement. The build identity and validation evidence do not claim byte-for-byte reproducibility across different build paths or machines.

## Manual yt-dlp updates

An explicitly requested update uses only the official stable GitHub release, the host platform's official `yt-dlp.exe`, `yt-dlp_macos`, `yt-dlp_linux` or `yt-dlp_linux_aarch64` and `SHA2-256SUMS` assets, HTTPS and a bounded GitHub/CDN host allowlist. SHA256 checks detect corruption and mismatch; hashes fetched from the same official origin are not an independent publisher signature. New executable versions live in userData and do not overwrite the bundled executable. Keep the corresponding source and license information from the selected official release when redistributing an updated executable. Provider updates require an application package update.

FFmpeg reference: https://ffmpeg.org/legal.html

Build references: packaging/ffmpeg/README.md, scripts/build-ffmpeg.mjs and https://www.electron.build/nsis.html


## 摄像头 WebGPU 超分

以下代码和权重按固定提交或 SHA256 手工移植为 WGSL, 仅用于摄像头小窗. SPAN 特征缓冲使用 f16 或 f32, 摄像头中间纹理为 rgba16float.

### AMD FSR 1 EASU / RCAS

来源: [agyild FSR.glsl mpv hook](https://gist.github.com/agyild/82219c545228d70c5604f865ce0b0ce5/f1794d720013ccd9c5c86a0f20fddd71e0375f94), revision `f1794d720013ccd9c5c86a0f20fddd71e0375f94`; RGB 算法参考 [AMD ffx-fsr/ffx_fsr1.h](https://github.com/GPUOpen-Effects/FidelityFX-FSR/blob/a21ffb8f6c13233ba336352bdff293894c706575/ffx-fsr/ffx_fsr1.h), commit `a21ffb8f6c13233ba336352bdff293894c706575`. 对应 `src/media/upscale/fsr.ts`, RCAS 为 1.0 stops, 位于时域清理之后.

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

### 2xLiveActionV1_SPAN

来源: [jcj83429/upscaling, 2xLiveActionV1_SPAN](https://github.com/jcj83429/upscaling/tree/main/2xLiveActionV1_SPAN), 原始文件 [2xLiveActionV1_SPAN_490000.onnx](https://raw.githubusercontent.com/jcj83429/upscaling/main/2xLiveActionV1_SPAN/2xLiveActionV1_SPAN_490000.onnx), SHA256 `bfa72f3c6347076aed140d0836cee30c27ea434c047beeaf9466469483836ecc`. 许可为 Apache-2.0, Copyright 2025 jcj83429.

Fy1Sync 修改: `scripts/convert-span.py` 将 ONNX 常量无损转换为 HWIO 顺序的 little-endian float32 紧凑权重, 文件位于 `src/media/upscale/models/live-action-span.bin`; 同目录 JSON 记录来源和转换产物 SHA256. `src/media/upscale/span.ts` 手写 WGSL 实现完整的 22 层卷积, 6 个空间注意力残差块, SiLU, concat, 2x CRD PixelShuffle 和最终 Clip, 仅融合逐元素运算和 concat 读取, 不删层或替换结构. GPU 按设备支持使用 f16 或 f32 权重/特征缓冲, FMA 累加和激活保持 f32 以限制长卷积的累计误差. 没有分发 ONNX Runtime 或原始 ONNX 容器.

以下保留上游 NOTICE 和完整 Apache-2.0 许可. 本文通过既有 `scripts/prepare-tools.mjs` 复制到安装包 `resources/tools/licenses/THIRD-PARTY-NOTICES.md`, 随包携带.

#### 原始 NOTICE

```text
Copyright 2025 jcj83429

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

#### Apache License 2.0

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## Linux 发布包

Linux x64/arm64 使用相同固定版本的 FFmpeg (`n9.1`), zlib 1.3.2, x264 (`b35605ac`) 和 dav1d 1.5.5 源码, 在目标 CPU 架构的 Ubuntu 22.04 runner 上构建. FFmpeg 采用 GPL-2.0-or-later 共享库模式（含静态链接的 GPL-2.0-or-later `libx264` 与 BSD-2-Clause `libdav1d`, 不启用 `version3` 或 `nonfree` 组件）, 动态链接宿主系统的 `libgnutls.so.30` 进行默认开启的 TLS 证书验证, 系统 GnuTLS 库不随应用重新分发. 应用包内保留 FFmpeg/zlib/x264/dav1d 原始源码, 补丁配置, 构建配置, 工具链版本, 校验清单和许可文件.

Linux 工具包随附官方对应架构的 `yt-dlp` 独立可执行文件（`yt-dlp_linux` / `yt-dlp_linux_aarch64` `2026.12.12`, 固定在 `packaging/tools-linux-lock.json`, 整体按 GPLv3+ 分发）, 该独立打包二进制内嵌了 Python 运行时与 **OpenSSL 3.5.4（`libssl.so.3` / `libcrypto.so.3`, 采用 Apache License 2.0）**; Apache License 2.0 原文随包保存在 `resources/tools/licenses/Apache-2.0.txt`, `yt-dlp` 源码归档与许可证保存在 `resources/tools/licenses/sources/yt-dlp-source.tar.gz` 及 `resources/tools/licenses/yt-dlp-LICENSE.txt`. DEB, AppImage 与 tar.gz 均保留根目录 `LICENSE.electron.txt` 与 `LICENSES.chromium.html`.
