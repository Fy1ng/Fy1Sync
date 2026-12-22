<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="Fy1Sync: Open-source cross-platform desktop live stream player for 4K/2K/HDR direct playback and synchronized official video, commentary, and danmaku across Douyu, Bilibili, Huya, Douyin, YouTube, and Twitch.">
</p>

<p align="center">
  <strong>Fy1Sync</strong> is an open-source desktop live stream player for Windows, macOS, and Linux:<br>
  direct high-bitrate playback (Original / 2K / 4K / HDR) across <strong>Douyu, Bilibili, Huya, Douyin, YouTube, and Twitch</strong>,<br>
  plus automatic frame & audio synchronization to pair clean official esports feeds with local commentary and danmaku.
</p>

<p align="center">
  <a href="README.md">简体中文 (完整文档)</a> · <strong>English (Overview)</strong><br>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/latest">Download Latest Release</a> ·
  <a href="https://gitcode.com/Fy1ng/Fy1Sync/releases">GitCode Mirror (China)</a> ·
  <a href="LICENSE">GPL-3.0-or-later</a>
</p>

## What Is Fy1Sync

Watching esports costreams or daily live broadcasts on Chinese streaming platforms often suffers from two issues:

1. **Heavy re-encoding & low bitrate**: Costreamers capture and re-encode an already compressed broadcast, leaving 1080p streams blurry even on "Original" quality; web players also default to lower tiers while adding heavy ad and gift overlay overhead.
2. **Multi-second sync drift**: Opening a clean high-bitrate official feed (e.g., YouTube `1440p60`/`4K` or Twitch) alongside a domestic commentary room leaves audio, video, and danmaku off by several seconds.

Fy1Sync combines **direct high-bitrate stream playback** and **automatic dual-stream alignment** in one native desktop player. It can run as a clean single-stream live client or synchronize two streams from different platforms down to sub-second precision.

## How Fy1Sync Improves Live Stream Clarity

| Scenario | Root Cause of Blur | How Fy1Sync Solves It | Scope & Boundaries |
| --- | --- | --- | --- |
| **Esports + local costream commentary** | Multi-hop capture and low-bitrate platform re-encoding destroy detail at the source | Plays the high-bitrate official stream (YouTube `1440p60`/`4K`, Twitch, or official domestic feed) as **Video** while pulling **Audio + synced Danmaku** from the commentary room | Replaces compressed source pixels rather than sharpening artifacts |
| **Floating streamer webcam crop** | Cropping and zooming a small webcam out of a low-bitrate costream looks soft | Built-in WebGPU **Camera Upscaling** (Performance / Quality tiers with automatic overload fallback) | Enhances cropped webcam overlays without slowing main video decode |
| **Single-stream viewing (Douyu / Huya / Bilibili / Douyin)** | Bloated web players, default lower tiers, frequent quality downgrades | Direct FFmpeg-backed playback with **Auto Highest Quality** enabled by default (`Original` / `2K` / `4K` / `HEVC HDR` / `True Color`) | Clean playback with no web ad/gift overlay overhead; login-gated tiers require your own platform account |
| **Single streamer with a low-bitrate source (no HD alternate)** | The broadcaster's own upstream bitrate is low | Direct-plays the room's highest available original tier; no global main-stage AI super-resolution filter yet | Bounded by upstream bitrate; for global shader/anime upscaling, use local `mpv` (e.g., Anime4K) |

## Supported Platforms

| Platform | Video / Commentary | Max Direct Quality | Danmaku / Chat | Account Login |
| --- | --- | --- | --- | --- |
| **Douyu (斗鱼)** | Yes | Original (`1080p60`) / `2K` (login required for higher tiers) | View & send danmaku, native gift panel (optional plugin for tasks) | Optional |
| **Bilibili (哔哩哔哩)** | Yes | Original / `2K` / `4K` / True Color / Dolby (login required for higher tiers) | View & send text/emote danmaku | Optional |
| **Huya (虎牙)** | Yes | Original / `8M+` / `2K` / `HEVC HDR` (public tiers without login; VIP `4K` follows site entitlement) | View & send text danmaku | Optional |
| **Douyin (抖音)** | Yes | Original / Blu-ray direct stream | View & send text danmaku | Optional |
| **YouTube** | Yes (live only) | `1080p60` / `1440p60` / `4K` adaptive live streams | Not yet supported | Optional |
| **Twitch** | Yes | `1080p60` / `1440p60` source (`1440p+` requires login) | Not yet supported | Optional |

Also supports direct live stream URLs (`m3u8`, `flv`, `ts`) with custom headers (`Referer`, `User-Agent`).

## Key Features

- **Automatic Frame & Audio Alignment**: Visual matching works across any game/broadcast sharing a camera angle (with interactive ROI crop and ignore masks); audio matching uses spectral + GCC-PHAT correlation when camera angles differ. Manual offset nudging supports up to 600s via configurable local DVR buffer retention.
- **Synchronized Danmaku & Streamer Cam**: Overlay or sidebar danmaku follows the aligned commentary timeline; crop out the streamer's webcam into a draggable, resizable floating window with optional WebGPU upscaling.
- **Built-in Live Search & CS2 Schedule**: Real-time cross-platform room search (Douyu, Huya, Bilibili, Twitch, YouTube) plus live CS2 match schedules (via Liquipedia) for one-click official stream loading.
- **Multi-Stream, PiP, Casting & Capture**: Split-screen and floating multi-view, enhanced PiP with danmaku, LAN browser casting / AirPlay / DLNA, cache-backed video/GIF recording and screenshots, friend sync via 6-digit room codes, and an open `.fy` plugin host.
- **Smart Network Routing**: Domestic Chinese platforms connect directly by default even when a system proxy is enabled for YouTube/Twitch; supports optional low-bitrate codecs (AV1/VP9) and direct IPv4 fallback for YouTube.

## Download & Installation

Pre-built installers and portable packages (with bundled FFmpeg and yt-dlp) for **Windows (x64)**, **macOS (Apple Silicon & Intel)**, and **Linux (x64 & arm64)** are available on [GitHub Releases](https://github.com/Fy1ng/Fy1Sync/releases/latest) (or [GitCode Mirror](https://gitcode.com/Fy1ng/Fy1Sync/releases) in mainland China).

For detailed first-launch instructions (Windows SmartScreen / macOS quarantine command `xattr -cr /Applications/Fy1Sync.app`), keyboard shortcuts, privacy notes, and developer build instructions, see the full documentation in [README.md](README.md).

## What Fy1Sync Is Not

- **Live-only viewer**: Not a VOD/replay player, local media file player, or broadcasting/streaming tool.
- **Compliance-respecting**: High-bitrate tiers that platforms restrict to logged-in users or VIPs follow your own account entitlements; Fy1Sync does not bypass paid VIP paywalls.
- **Latency trade-off**: Synchronization delays the faster stream by a few seconds so both streams land on the exact same moment.

## License

Licensed under [GPL-3.0-or-later](LICENSE). Third-party notices are listed in [packaging/THIRD-PARTY-NOTICES.md](packaging/THIRD-PARTY-NOTICES.md).
