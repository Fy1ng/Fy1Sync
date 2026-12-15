<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="Fy1Sync: 看官方画面, 听主播解说, 把两路直播对到同一秒. 支持 Windows, macOS 和 Linux, 开源 GPL-3.0-or-later.">
</p>

<p align="center">
  给电竞观众用的桌面播放器: 一边放官方比赛画面, 一边放你喜欢的主播解说,<br>
  自动算出两路直播差了几秒, 把快的那一路延后, 让画面, 解说和弹幕落在同一时刻.
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.2/Fy1Sync-0.9.2-win-x64-nsis.exe"><img src="https://img.shields.io/badge/Windows%20%E5%AE%89%E8%A3%85%E7%89%88-.exe%20%E7%9B%B4%E9%93%BE%E4%B8%8B%E8%BD%BD-6fd3a8?style=for-the-badge&labelColor=18181b" alt="下载 Windows 安装包 (.exe)"></a>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.2/Fy1Sync-0.9.2-win-x64-portable.zip"><img src="https://img.shields.io/badge/Windows%20%E5%85%8D%E5%AE%89%E8%A3%85-.zip%20%E4%BE%BF%E6%90%BA%E7%89%88-f3f0ea?style=for-the-badge&labelColor=18181b" alt="下载 Windows 便携包 (.zip)"></a><br>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.2/Fy1Sync-0.9.2-mac-arm64.dmg"><img src="https://img.shields.io/badge/macOS%20Apple%20%E8%8A%AF%E7%89%87-.dmg-f3f0ea?style=for-the-badge&labelColor=18181b" alt="下载 macOS Apple 芯片安装包 (.dmg)"></a>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/download/v0.9.2/Fy1Sync-0.9.2-mac-x64.dmg"><img src="https://img.shields.io/badge/macOS%20Intel-.dmg-f3f0ea?style=for-the-badge&labelColor=18181b" alt="下载 macOS Intel 安装包 (.dmg)"></a>
</p>

<p align="center">
  <a href="https://github.com/Fy1ng/Fy1Sync/releases/latest"><img src="https://img.shields.io/github/v/release/Fy1ng/Fy1Sync?style=flat-square&label=%E6%9C%80%E6%96%B0%E7%89%88&labelColor=18181b&color=f3f0ea" alt="最新版本"></a>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases"><img src="https://img.shields.io/github/downloads/Fy1ng/Fy1Sync/total?style=flat-square&label=%E4%B8%8B%E8%BD%BD&labelColor=18181b&color=f3f0ea" alt="累计下载量"></a>
  <a href="https://github.com/Fy1ng/Fy1Sync/releases"><img src="https://img.shields.io/github/release-date/Fy1ng/Fy1Sync?style=flat-square&label=%E6%9C%80%E8%BF%91%E5%8F%91%E5%B8%83&labelColor=18181b&color=6fd3a8" alt="最近一次发布的日期"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-GPL--3.0--or--later-f3f0ea?style=flat-square&labelColor=18181b" alt="许可: GPL-3.0-or-later"></a>
</p>

<p align="center">
  Windows · macOS · Linux　|　斗鱼 · 哔哩哔哩 · 虎牙 · 抖音 · YouTube · Twitch<br>
  积极开发中, 目前是 0.x 版本　|　画面匹配支持同视角直播 (不限游戏), 支持纯流直链与多平台弹幕
</p>

<p align="center">
  <a href="#三步开始">三步开始</a> ·
  <a href="#能做什么">能做什么</a> ·
  <a href="#支持的平台">支持的平台</a> ·
  <a href="#不适合的情况">不适合的情况</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#给开发者">给开发者</a>
</p>

<p align="center">
  <img src="assets/readme/before-after.webp" width="100%" alt="同一个播放器的两张截图. 对齐前: 画面的回合倒计时是 1:19, 解说是 1:27, 解说比画面慢 7.7 秒. 对齐后: 两路都是 1:11.">
</p>

## 这是什么

看比赛时, 很多人习惯开着官方直播的画面, 再听自己喜欢的主播解说. 麻烦在于两路直播的延迟不一样: 解说已经在喊, 你这边的画面还没开枪; 或者画面先出了结果, 解说晚几秒才到.

Fy1Sync 把这两路直播放进同一个播放器:

- **画面** 一路, **解说** 一路, 可以来自不同平台, 音量各自调, 有多个画质档位时清晰度也各自选.
- 点一下 **自动对齐**, 应用会算出两路差了几秒, 把快的那一路延后. 识别结果不可靠时它不会乱调, 你也可以随时手动微调.
- 默认显示解说所在直播间的弹幕, 飘在画面上或放在侧栏, 并且跟着解说的播放时间走.

自动对齐直接比对两路相同视角的比赛画面 (不限游戏), 支持双路可视化框选有效范围与标注忽略遮挡区域; 机位不同时可用两路共有的节目原声进行音频匹配，也可以手动微调, 并支持一键 **同步时间** 平滑追近实时直播边缘. 它只负责"看", 不是推流或开播工具.

## 和手动对时间相比

不装任何东西也能做到类似的事: 开两个浏览器标签页, 把其中一个暂停几秒. 两种做法的差别:

| | 两个标签页手动暂停 | Fy1Sync |
| --- | --- | --- |
| 时间差怎么得到 | 凭感觉试 | 比对两路相同视角的画面特征, 自动算出秒数 |
| 调整精度 | 取决于手速 | 默认步长 5 秒或 0.5 秒, 也可直接输入秒数或快捷步进 (到 0.01 秒) |
| 直播卡顿或重连之后 | 重新试 | 一键 **同步时间** 按 `1.25×` 平滑追帧, 检测到错开可重新对齐或定时复查 |
| 弹幕 | 跟着各自的网页, 和延后的解说对不上 | 跟着解说的播放时间显示, 支持按高度限制最大行数 |
| 安装成本 | 无 | 要装一个应用 (Windows 安装包约 190 MB) |
| 适用内容 | 网页能播的都行, 包括点播 | 六个直播平台正在进行的直播, 以及 `m3u8` / `flv` 等纯流直链 |

如果你只是偶尔看一场, 或者要看的是点播回放, 手动暂停就够了.

## 三步开始

<p align="center">
  <img src="assets/readme/steps.svg" width="100%" alt="三步开始: 下载安装, 贴上画面和解说两条链接, 点自动对齐.">
</p>

### 1. 下载安装

到 [Releases 页面](https://github.com/Fy1ng/Fy1Sync/releases/latest) 按系统选一个文件 (文件名前面都带 `Fy1Sync-版本号-`):

| 系统 | 推荐下载 | 免安装的选择 |
| --- | --- | --- |
| Windows (x64) | `win-x64-nsis.exe` | `win-x64-portable.zip` |
| macOS 13 及以上, Apple 芯片 | `mac-arm64.dmg` | `mac-arm64.zip` |
| macOS 13 及以上, Intel | `mac-x64.dmg` | `mac-x64.zip` |
| Linux x64 | `linux-x64.deb` | `linux-x64.AppImage`, `linux-x64.tar.gz` |
| Linux arm64 | `linux-arm64.deb` | `linux-arm64.AppImage`, `linux-arm64.tar.gz` |

播放要用到的 FFmpeg 和 yt-dlp 已经打在安装包里, 不用自己装. GitHub 发布页底部文件超过 10 个会默认折叠 Windows 安装包, 直接点页面顶部的下载按钮即可; 国内访问 GitHub 较慢时可前往 [GitCode 镜像](https://gitcode.com/Fy1ng/Fy1Sync/releases).

**第一次打开时系统可能会拦一下.** 安装包目前未配置付费证书签名与公证, 这是正常现象:

- **Windows**: 出现 SmartScreen 提示时, 点 **更多信息**, 再点 **仍要运行**.
- **macOS**: 先将 `Fy1Sync.app` 拖入 **应用程序 (`Applications`)** 文件夹 (不要在 `.dmg` 挂载窗口内直接打开; 下载 `.zip` 也请先解压并拖入 `Applications`). 首次打开若提示 **“Fy1Sync”已损坏, 无法打开** (未购买苹果付费证书导致的系统默认拦截, `.dmg` 和 `.zip` 均只需首次处理一次), 打开 **终端 (`Terminal`)** 执行 `xattr -cr /Applications/Fy1Sync.app` 后再打开即可 (若放在其他位置, 输入 `xattr -cr ` 加空格后将应用拖入终端回车; `v0.5.0` 及更早旧版需额外执行 `codesign --force --deep --sign - /Applications/Fy1Sync.app`); 若提示无法验证开发者, 到 **系统设置 → 隐私与安全性** 点击 **仍要打开**.
- **Linux**: 构建基线是 Ubuntu 22.04 (glibc 2.35), 需要桌面图形环境. AppImage 可能需要 FUSE 2, 也可以加 `--appimage-extract-and-run` 运行, 或改用 `tar.gz`.

每个版本都附带 `SHA256SUMS.txt`, 可以用它核对下载的文件.

### 2. 添加画面和解说

打开应用后, 在当前窗口的 **添加直播间** 中选择画面或解说.

1. 选 **画面**, 粘贴比赛官方直播的链接, 按回车.
2. 选 **解说**, 粘贴主播直播间的链接, 按回车. 只知道数字房间号也行: 输入数字, 先点一下它属于哪个平台, 再按回车.

载入后直接在当前窗口播放. 点击播放器顶部的 **画面** 或 **解说** 可以添加或更换对应的直播间. 除了六个直播平台, 也可以直接粘贴 HTTP/HTTPS 的 `m3u8`, `flv`, `ts` 等纯直播流直链, 并按需填写自定义名称, `Referer`, `User-Agent` 和额外请求头.

不想找链接的话, 点 **CS2 赛程**, 从正在进行的比赛里一键选择官方直播载入为画面 (赛程直播来自 YouTube / Twitch, 国内网络需开启系统代理; 不开代理或 YouTube 持续卡顿时可直接切换或粘贴虎牙, 哔哩哔哩, 斗鱼, 抖音的赛事官方直播间).

<p align="center">
  <img src="assets/readme/intake.webp" width="49%" alt="添加直播间界面: 已选中解说, 输入房间号 6657 后, 下方出现斗鱼, 哔哩哔哩, 虎牙, 抖音四个平台供选择.">
  <img src="assets/readme/schedule.webp" width="49%" alt="CS2 赛程界面: 左侧是赛事列表, 右侧列出进行中的比赛与直播载入入口.">
</p>

### 3. 对齐

两路都播起来之后, 用底栏中间的 **自动对齐** (按钮显示 **准备中** 说明还在缓冲, 稍等一下):

- 等两边都在播同一视角的比赛画面, 点 **自动对齐** (默认快捷键 `A`, 全程在后台静默比对). 若解说画面有主播摄像头或贴图遮挡, 可点对齐菜单中的 **调整匹配区域**, 在双路预览上直接框选有效区域或标注忽略遮罩.
- 中间的读数旁显示 **已对齐** 就完成了; 长时间观看与直播实时边缘拉开距离时, 点传输栏的 **同步时间** 可在 `4` 秒内按 `1.25×` 平滑追近缓存末端.
- 没对上或机位不同? 用 **回退画面** 和 **回退解说** 手动调, 默认每点一次 5 秒, 按住 `Shift` 再点是 0.5 秒. 哪边快了就延后哪边, 也可以点中间的秒数直接输入或快捷步进.

## 能做什么

<p align="center">
  <img src="assets/readme/player.webp" width="100%" alt="Fy1Sync 主界面: 中间是比赛画面, 右下角是解说的小画面, 底栏有回退画面, 偏移读数, 回退解说和自动对齐, 右侧是弹幕栏.">
</p>

**看**

- 默认在同一窗口选台和播放.
- 画面和解说各一路, 副画面小窗可以拖放并避让播放栏, 支持四边四角八向等比缩放, 也可以随时切换成主画面或隐藏.
- **同屏观看** 更多直播间: 应用内的悬浮窗, 以及左右分屏, 上下分屏和自定义比例.
- **画中画**: 系统画中画不带弹幕; 增强画中画是应用自己的小窗, 可以带弹幕.
- **局域网投屏**支持同一局域网内的 Android 或 iOS 手机和平板扫码在浏览器低延迟播放. iOS Safari 支持 AirPlay, 也可以从 Fy1Sync 搜索 DLNA 电视并推送播放.
- **框选主播摄像头**: 从解说画面里裁出主播的摄像头单独显示, 支持任意拖放, 八向等比缩放及按直播间记忆位置.
- 自动识别 Twitch 官方流内嵌的 `Commercial Break` 广告时段并提示等待恢复; YouTube 持续卡顿时可自动匹配当前对阵的虎牙官方流提示一键切换.
- 截图和 GIF 录制 (默认关闭, 在 **设置 → 通用 → 截图与 GIF** 里打开).

**对齐**

- **画面匹配**: 直接比对两路相同视角的画面算出时间差 (不限游戏), 支持双路可视化裁剪范围与同步标注忽略区域, 见 [对齐是怎么做到的](#对齐是怎么做到的).
- **同步时间**: 贴近已加载缓存末端, `4` 秒内按 `1.25×` 平滑加速追帧, 绝不倒退画面.
- **仅测量**: 只告诉你差了几秒, 不动播放.
- **比赛中保持对齐**：画面指纹按所选间隔（15 秒、30 秒、1 分钟或 2 分钟）重新匹配。音频匹配通过复核后，面板显示「已锁定」，播放器会微调比赛画面的播放速度来纠正漂移。偏差过大或长时间无法确认共同声音时，会重新匹配。
- **好友同步**无需登录, 用 6 位数字房间码与好友同步观看进度. 可用画面指纹或音频指纹自动同步, 也可以手动打标或一键跳转对齐.
- 手动 **回退画面** / **回退解说**, 或直接输入秒数与快捷步进.

**弹幕**

- 斗鱼, 虎牙, 抖音和哔哩哔哩的弹幕可以飘在画面上 (默认浮于主播摄像头小窗上方), 也可以放在侧栏.
- 支持按画面高度自定义最大显示行数 (`1 行` 至 `不限`), 调节字号样式, 关键词过滤与屏蔽用户.
- 可在弹幕设置中开关 **鼠标悬停暂停弹幕**.
- 抽奖, 福袋这类房间活动会显示成卡片, 可以开启提醒.

**找比赛, 记直播间**

- **CS2 赛程**: 按赛事看进行中 (`Live` 优先置顶), 即将开始和已结束的比赛 (数据来自 Liquipedia).
- 在 **收藏夹** 保存常看的直播间或纯流直链, 一键载入为画面或解说. 可以逐个直播间开启开播提醒, 拖拽或用上移和下移按钮排序. 同一个 YouTube 频道的多个舞台可以分别收藏.
- **恢复上次**: 一键读回上次看的画面和解说.

**顺手的小事**

- 快捷键都可以在 **设置 → 通用 → 快捷键** 里改, 也可关闭 **启用快捷键** 总开关以停用全部播放器快捷键.
- 账号支持应用内登录和独立浏览器窗口登录. Windows 可从 Chrome / Edge / Firefox / Brave / Chromium / Vivaldi / Opera (含 Opera GX) 导入已登录的账号. 各平台也支持手动导入 Cookie 请求头, JSON 或 Netscape `cookies.txt`.
- Windows 全屏播放闪烁时, 可在 **设置 → 通用 → 解码** 开启 **防全屏闪烁兼容模式**, 重启后生效.
- 启动后自动检查新版本并提示. 下载和安装由你决定, 也可手动 **检查更新**, 更新源默认 GitCode, 也可切换至 GitHub.

<p align="center">
  <img src="assets/readme/align-options.webp" width="49%" alt="对齐选项面板: 比赛中保持对齐开关, 基础模式和画面匹配两种识别模式, 以及仅测量按钮.">
  <img src="assets/readme/shortcuts.webp" width="49%" alt="设置里的快捷键页面: 播放暂停, 主画面后退和前进, 回退画面, 快进画面等动作及其按键.">
</p>

## 支持的平台

| 平台 | 当画面或解说 | 弹幕 | 登录 |
| --- | --- | --- | --- |
| 斗鱼 | 可以 | 可以看; 登录后可以发送弹幕, 送礼及使用账号任务等功能 | 可选 |
| 哔哩哔哩 | 可以 | 可以看; 登录后可以发送文字弹幕与表情 | 可选 |
| 虎牙 | 可以 | 可以看; 登录后可以发送普通文字弹幕 | 可选 |
| 抖音 | 可以 | 可以看; 登录后可以发送文字弹幕 | 可选 |
| YouTube | 可以 (仅直播) | 暂不支持 | 可选 |
| Twitch | 可以 | 暂不支持 | 可选 |

- 两路可以来自不同平台, 比如 YouTube 的官方画面配斗鱼的解说.
- 大多数公开直播不登录就能看. 登录主要用于更高画质, 会员直播, 以及各平台的账号功能.
- 除了直播间, 也可以直接粘贴 HTTP/HTTPS 的 `m3u8`, `flv`, `ts` 等纯直播流直链并配置自定义请求头 (`Referer`, `User-Agent` 等).
- 平台接口随时可能变化, 某个房间, 地区或画质暂时打不开是可能的. 遇到了欢迎提 [Issue](https://github.com/Fy1ng/Fy1Sync/issues).

## 对齐是怎么做到的

<p align="center">
  <img src="assets/readme/align.svg" width="100%" alt="对齐流程: 画面和解说两路直播经过画面匹配比对相同视角的画面特征 (不限游戏), 算出时间差, 把较快的一路延后, 复核通过后显示已对齐.">
</p>

只要两路直播里有相同视角的比赛画面 (比如解说转播的就是官方画面, 不限游戏), **画面匹配** 就会在后台连续提取两路画面的空间与运动特征并比对时间轴, 直接算出两边差了多少秒:

- 如果解说画面被主播摄像头, 贴图或弹幕挂件挡住了一部分, 可以在对齐菜单点击 **调整匹配区域** (或前往 **设置 → 画面匹配**), 在画面与解说双路实时预览上直接拖拽裁剪比对范围, 并同步框选需要忽略的遮挡区域.
- 算出时间差后, 应用把较快的一路延后, 再用新的画面复核一遍, 通过才显示 **已对齐**. 画面静止, 特征不足或找到多个相似片段时, 它不会盲目调整, 而是直接告诉你原因.

在 **对齐选项 → 音频匹配** 或 **设置 → 通用 → 对齐 → 匹配方式** 可切换到纯音频对轴，选择会自动保存。两路需要有共同的游戏音效、现场声或节目原声。应用在频域搜索时差，再用 GCC-PHAT 精定位，跳转后用新采集的音频复核。共同声音过弱或片段重复时会提示重试。

另外两点: 一路直播也能单独看, 但对齐需要两路; 手动调整之后, 定时自动复查会暂停, 再点一次 **自动对齐** 即可恢复. 其他限制见 [不适合的情况](#不适合的情况).

默认快捷键 (可以在 **设置 → 通用 → 快捷键** 里修改或关闭总开关):

| 动作 | 按键 |
| --- | --- |
| 自动对齐 | `A` |
| 回退画面 / 回退解说 | `,` 或 `[` / `.` 或 `]` (按住 `Shift` 为 0.5 秒) |
| 播放／暂停 | `空格` |
| 主画面后退 / 前进 | `←` / `→` (5 秒, 按住 `Shift` 为 30 秒) |
| 开关画面声音 / 开关解说声音 | `1` / `2` |
| 切换画面／解说声音 | `S` |
| 开关弹幕 | `D` |
| 展开／收起弹幕栏 | `C` |
| 全屏 | `F` |

## 不适合的情况

- **点播, 回放和本地视频文件**: 直播平台只支持正在进行的直播, 不支持 YouTube 点播和直播回放, 也不提供打开本地视频文件的入口.
- **两路既没有共同画面也没有共同声音**：自动匹配缺少依据，此时可以手动对齐。
- **两路差得太多**: 偏移最多 60 秒, 实际还取决于已经缓冲了多久.
- **想看到最快的直播**: 对齐靠的是把较快的一路延后, 对齐后你看到的内容会比它晚几秒.
- **想看 YouTube 或 Twitch 的聊天**: 暂时不显示.
- **静默升级**: 启动后会自动检查新版本并提示, 下载和安装仍由你决定. Windows 安装版可在应用里升级, 便携版, macOS 和 Linux 请到发布页下载新版本.
- **插件体系与堆叠配置项**: 为保持轻量克制与可维护性, 暂不考虑插件系统, 也不会为每个低频边缘偏好都增加设置开关, 新能力优先靠合理默认值和自动处理解决.

## 常见问题

<details>
<summary>需要开启代理吗? 官方高清比赛流去哪找?</summary>

<br>

- **国内平台免代理**: 虎牙, 哔哩哔哩, 斗鱼, 抖音的赛事官方直播间与主播直播间均直接连接, 不需要代理.
- **海外官方流需代理**: **CS2 赛程** 一键载入的直播以及手动粘贴的 YouTube, Twitch 链接, 在国内网络下需要开启系统代理 (**设置 → 通用 → 网络** 默认按平台分流, 开启代理时国内平台仍保持直连).

</details>

<details>
<summary>一定要登录吗?</summary>

<br>

不用. 大多数公开直播可以直接看, 也可以直接对齐. 不登录时, 斗鱼, 哔哩哔哩, 虎牙, Twitch 等平台可能拿不到原画或 `1440P+` 最高画质 (受限档位会在清晰度菜单中置灰并标注 **需登录**). 遇到画质受限或验证提示时, 直接点提示旁的 **登录** 按钮, 也可前往 **设置 → 账号** 登录, 从浏览器导入或手动导入 Cookie.

</details>

<details>
<summary>自动对齐一直失败怎么办?</summary>

<br>

先看提示说的是什么:

- 提示尚未找到共同画面或画面变化不足: 画面匹配需要先播放一小段动态比赛画面来积累特征, 暂停画面或纯静态休息页较难比对, 等进入对局画面几秒后再点.
- 解说画面有大块主播摄像头或贴图遮挡: 打开底栏对齐菜单点击 **调整匹配区域**, 在双路预览上把有效范围框在公共比赛画面内, 或把摄像头/贴图框为忽略区域后再试.
- 提示两路直播不像是同一局比赛, 或延迟较大/缓冲不足: 确认两边播的是同一场对局, 稍等缓冲积累几十秒后再点 **自动对齐**.

都不行的话直接手动调: 盯住一个明显的瞬间 (比如回合结束或击杀瞬间), 用 **回退画面** 和 **回退解说** 调到一致.

</details>

<details>
<summary>画面花屏, 绿屏, 黑屏或全屏闪烁?</summary>

<br>

遇到花屏, 绿屏或黑屏, 可以在 **设置 → 通用 → 解码** 打开 **软件解码**. 如果是在 Windows 上切换全屏或全屏播放时闪烁, 可以在同一页打开 **防全屏闪烁兼容模式**. 两项设置均在重启应用后生效.

</details>

<details>
<summary>某个直播间打不开?</summary>

<br>

先确认它正在直播, 并且在浏览器里能正常观看. 会员专享的直播需要先登录对应平台; 有地区限制的直播取决于你的网络. 仍然不行的话, 到 **设置 → 通用 → 关于 → 反馈问题** 预览脱敏诊断信息, 直接点击 **在 GitHub 上反馈** (会自动预填版本, 系统与最近诊断日志), 或复制/保存为文本文件附在 [Issue](https://github.com/Fy1ng/Fy1Sync/issues) 里. 应用不会自动上传任何日志.

</details>

<details>
<summary>怎么更新?</summary>

<br>

应用启动后会自动检查新版本并提示, 也可打开 **设置 → 通用 → 关于 → 检查更新** 手动检查. 由你决定是否下载和安装. Windows 安装版可以在应用里升级, 其他情况请到发布页下载新版本.

另外, **设置 → 通用 → 取流工具** 里可以单独更新 yt-dlp. YouTube 突然打不开时可以先试这个.

</details>

## 隐私与数据

- 应用没有接入自己的统计或崩溃上报. 诊断与反馈内容只在你打开 **设置 → 通用 → 关于 → 反馈问题** 时本地生成, 自动隐藏登录凭据, 代理地址, 直播间链接与本机路径, 仅在你主动复制, 保存或点击跳转后才由你提交.
- 登录信息只保存在你的电脑上, 应用只把它发给对应的平台. 支持系统安全存储时, 登录 Cookie 优先由 `safeStorage` 加密保存在应用数据目录的 `login-cookies/` 下. 系统没有可用的安全存储时可能使用明文, 请勿分享该目录.
- 应用会直接连接你观看的直播平台. 登录斗鱼并观看斗鱼直播间时, 应用会按平台的规则向斗鱼上报观看时长, 用于平台自己的观时统计.
- Windows 安装版正常卸载时, 会保留你的设置和登录信息.
- CS2 赛程和队标经由项目维护者运行的中转服务器 `schedule.fy1ng.cn` 获取, 该服务器不记录访问日志.
- 好友同步经由 `friend.fy1ng.cn` 的纯内存信令服务中转. 中转不记录访问日志, 房间码或昵称.

---

## 给开发者

Fy1Sync 是一个 Electron 应用: 界面用 React 和 TypeScript, 识别与本地凭据核心用 Rust 写成 (编译为 WebAssembly 在 Worker 里运行, Windows 另带原生浏览器凭据导入助手). 采用 [GPL-3.0-or-later](LICENSE) 许可.

| | |
| --- | --- |
| 桌面外壳 | Electron 44 |
| 界面 | React 19, TypeScript 6, Vite 8 |
| 播放 | hls.js, 由主进程用 FFmpeg 把直播流封装成本地 HLS 缓冲 |
| 识别核心 | Rust → WebAssembly (wasm-bindgen 0.2.105) |
| 取流工具 | 内置 FFmpeg / ffprobe 和 yt-dlp |
| 测试 | Vitest, Playwright (驱动真实 Electron 窗口), cargo test |

### 结构

<p align="center">
  <img src="assets/readme/architecture.svg" width="100%" alt="运行时结构: 渲染进程里是 React 界面, hls.js 播放和运行 Rust 核心 (WASM) 的识别 Worker; 界面通过 preload 白名单和 IPC 调用主进程. 主进程负责平台解析, 账号, 弹幕, 用 FFmpeg 把直播流封装成本地 HLS 缓冲, 再经 app 协议交回播放器, 并管理内置工具和更新.">
</p>

- **渲染进程** 开启沙箱和上下文隔离, 没有 Node 权限, 只能通过 preload 暴露的白名单接口发起 IPC 调用.
- **主进程** 负责解析直播间, 管理账号和弹幕连接. 直播流经 FFmpeg 封装成本地 HLS 分片, 再通过应用自己的 `app://` 协议交给 hls.js 播放.
- **对齐与识别** 在渲染进程抓帧, 交给独立的画面匹配 Worker 与 WASM 模块在后台比对计算, 不阻塞主界面播放.

| 目录 | 内容 |
| --- | --- |
| `src/` | React 界面, 会话状态, 播放, 对齐, 弹幕, Worker 与 WASM 加载 |
| `electron/` | 主进程: 窗口, preload 和 IPC, 安全边界, 账号, 缓冲, 更新 |
| `server/` | 主进程调用的平台解析, 网络, 弹幕和赛程模块 (不是独立服务) |
| `relay/` | CS2 赛程与队标缓存中转服务 |
| `sync-relay/` | 好友同步纯内存 WebSocket 信令中转服务 |
| `crates/` | Rust 识别核心, WASM 接口, 离线 CLI, Windows 浏览器凭据助手 |
| `e2e/` | Playwright 驱动 Electron 的端到端场景 |
| `scripts/` | 构建, 打包, 测试素材和发布检查脚本 |
| `packaging/` | 安装器资源, 工具版本锁, 第三方声明, 版本说明 |

### 从源码运行

需要:

- Node.js 22.12 或更高 (CI 使用 24.15.0)
- Rust 工具链, 并添加 WebAssembly 目标

```bash
rustup target add wasm32-unknown-unknown
git clone https://github.com/Fy1ng/Fy1Sync.git
cd Fy1Sync
npm ci
npm run dev
```

`npm run dev` 会先构建 WASM 和主进程, 再启动 Electron. 本地还没有指定版本的 `wasm-bindgen-cli` 时, 会先用 cargo 安装一次, 要多等一会儿.

开发模式不带内置工具. 要播放真实直播, 需要自己准备 FFmpeg 和 ffprobe (YouTube 还需要 yt-dlp), 放进 `PATH`, 或者用环境变量 `STREAM_SYNC_FFMPEG`, `STREAM_SYNC_FFPROBE`, `STREAM_SYNC_YTDLP` 指定绝对路径.

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发模式, 监听前端改动 |
| `npm run build` | 完整构建: WASM, 类型检查, 前端, 主进程 |
| `npm run build -- --debug`（或 `npm run build:debug`） | 调试构建，在「对齐选项 → 音频匹配」中提供频谱和时差监视器。`npm run dev` 也会启用监视器。 |
| `npm start` | 启动已经构建好的应用 |
| `npm test` | 单元测试 (Vitest) |
| `npm run test:e2e` | 端到端测试 (Playwright + Electron), 需要先 `npm run build` |
| `npm run typecheck` | 前端, 主进程, E2E 三套类型检查 |
| `npm run fixtures` | 生成合成测试片源, 需要完整版 FFmpeg |
| `npm run package:win` / `package:mac` / `package:linux` | 在对应系统上打安装包 |

### 测试

- 400+ 个单元测试文件 (`src/`, `server/`, `electron/`, `relay/`, `sync-relay/`), 用 Vitest 运行.
- 65+ 个端到端场景文件, 由 Playwright 驱动真实的 Electron 窗口. 默认完全离线, 每次运行使用独立的临时数据目录, 不会碰你的真实账号和设置.
- Rust 核心用 `cargo test --workspace --locked`.
- 识别相关的测试素材由脚本合成, 不随仓库提交. 跑完整的端到端测试前先执行 `npm run fixtures`, 否则一部分场景会跳过, 一部分会失败.

### 发布

推送 `v<版本号>` 标签会触发 [发布流程](.github/workflows/release.yml): 在 Windows, macOS (Intel 和 Apple 芯片) 和 Linux (x64 和 arm64) 的原生环境里各自构建, 启动检查通过后, 把 12 个安装包和免安装包, 连同 `SHA256SUMS.txt`, 发布到 GitHub Releases. 每个版本的说明在 [`packaging/releases/`](packaging/releases).

### 参与

发现问题或有想法, 欢迎直接提 [Issue](https://github.com/Fy1ng/Fy1Sync/issues) (反馈 Bug 可在 **设置 → 通用 → 关于 → 反馈问题** 一键带出脱敏诊断信息). 被采纳的建议与问题定位会在更新日志中公开致谢.

**所有 Pull Request 必须先提交 Issue 与我讨论并达成一致后再提交代码**, 详见 [CONTRIBUTING.md](CONTRIBUTING.md). 常规功能和小范围修复通常由我直接按主线架构实现, 避免浪费你的时间和 AI 额度; 非常欢迎像音频对齐这类高技术壁垒的独立深度贡献. 提交代码前请先跑一遍 `npm run typecheck` 和 `npm test`.

## 许可

Fy1Sync 以 [GPL-3.0-or-later](LICENSE) 发布. 随包分发的 FFmpeg, yt-dlp 等第三方组件各有自己的许可, 见 [第三方声明](packaging/THIRD-PARTY-NOTICES.md).

CS2 赛程信息来自 [Liquipedia](https://liquipedia.net/counterstrike/Liquipedia:Matches), 按 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) 使用. 战队名称与队标的权利属于各自权利人.
