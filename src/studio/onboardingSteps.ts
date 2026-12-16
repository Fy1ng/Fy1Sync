export type TourStage = 'intake' | 'player'

export type InteractiveTrigger =
  | 'intake-slot'
  | 'intake-locked-input'
  | 'intake-schedule'
  | 'schedule-watch'
  | 'intake-submit-commentary'
  | 'player-align'
  | 'player-volume'
  | 'player-camera'
  | 'camera-framing'
  | 'player-view'
  | 'player-settings'

export interface OnboardingStep {
  id: string
  stage: TourStage
  /** Ordered selector list; the first visible/interactable element is spotlighted. */
  targets: readonly string[]
  /** Optional alternate selectors used when no role has been selected yet. */
  fallbackTargetsWhenNoRole?: readonly string[]
  title: string
  body: string
  /** Short interactive action prompt shown under body copy. */
  actionHint?: string
  /** Primary button label override on this step. */
  nextLabel?: string
  /** Spotlight hole opens pointer & keyboard pass-through to the real control. */
  interactive?: boolean
  /** Single non-stealing semantic trigger that advances this step automatically. */
  trigger?: InteractiveTrigger
  /** When set, the tour renders inside the matching open `<dialog aria-label="...">` top layer. */
  dialogLabel?: string
  /** Non-blocking corner card + passive guide ring so every control inside the modal stays clickable. */
  floatingInDialog?: boolean
  /** Placement inside the modal when `floatingInDialog` is true (`corner` floats bottom-right; `dialog-banner` docks cleanly at the top of the sheet). */
  floatingPlacement?: 'corner' | 'dialog-banner'
}

const STAGE1_STEPS: readonly OnboardingStep[] = [
  {
    id: 'pick-official',
    stage: 'intake',
    targets: ['[data-tour="intake-slot-official"]', '[data-tour="intake-slots"]'],
    title: '第 1 步：点一下「画面」槽位',
    body: '「画面」用来放官方高清比赛流，「解说」用来放喜欢的解说间。先选中「画面」展开输入框。',
    actionHint: '直接点击高亮的「画面」即可进入下一步',
    interactive: true,
    trigger: 'intake-slot',
  },
  {
    id: 'add-official-teaser',
    stage: 'intake',
    targets: ['[data-tour="intake-field"]', '[data-tour="intake-input-group"]'],
    fallbackTargetsWhenNoRole: ['[data-tour="intake-field"]', '[data-tour="intake-compose"]'],
    title: '第 2 步：准备粘贴比赛链接？',
    body: '平时可以在这里粘贴任意平台直播间链接、直链或房间号来载入「画面」——不过看 CS2 赛事前，先看一个更省事的办法。',
    actionHint: '点一下输入框，或点「下一步」继续',
    interactive: true,
    trigger: 'intake-locked-input',
  },
  {
    id: 'open-schedule',
    stage: 'intake',
    targets: ['[data-tour="intake-schedule"]', '[data-tour="intake-compose"]'],
    title: '或许……还可以更简单：',
    body: '不用到处翻找官方台链接，点击「CS2 赛程」就能按正在进行的比赛一键选择直播间。',
    actionHint: '点击高亮的「CS2 赛程」打开赛程表，或点「下一步」手动输入',
    interactive: true,
    trigger: 'intake-schedule',
  },
  {
    id: 'pick-schedule-stream',
    stage: 'intake',
    targets: ['[data-tour="schedule-watch"]', '[data-tour="schedule-pane"]'],
    title: '挑选一路想看的比赛直播',
    body: '左侧可切换赛事，右侧直接点「Twitch / YouTube / 虎牙」等按钮就能一键载入「画面」。如果现在没有想看的比赛，随时点下方按钮回到输入框手动粘贴。',
    actionHint: '有想看的比赛直接点右侧观赛按钮，没有则点下方按钮手动输入',
    nextLabel: '没有想看的，手动填',
    interactive: true,
    trigger: 'schedule-watch',
    dialogLabel: '赛程',
    floatingInDialog: true,
  },
  {
    id: 'add-commentary',
    stage: 'intake',
    targets: ['[data-tour="intake-compose"]', '[data-tour="intake-slot-commentary"]'],
    title: '再加一路「解说」间',
    body: '选中「解说」并填入解说直播间链接或房间号。画面与解说都载入完毕后会自动进入播放画面；只想看单路时，点右下角「开始观看 / 跳过」按钮即可直接进入。',
    actionHint: '直接添加解说间，或点按钮留在本页自由操作',
    interactive: true,
    trigger: 'intake-submit-commentary',
  },
]

const STAGE2_STEPS: readonly OnboardingStep[] = [
  {
    id: 'player-align',
    stage: 'player',
    targets: ['[data-tour="dock-align"]'],
    title: '一键「自动对齐」与精细微调',
    body: '两路在播时点击「自动对齐」会自动识别共同画面并同步；右侧箭头可开启「画面不一致时自动切解说」与「显示手动调整按钮」，也可随时用快捷键精细微调。',
    actionHint: '可直接点击高亮区按钮体验，或点「下一步」',
    interactive: true,
    trigger: 'player-align',
  },
  {
    id: 'player-volumes',
    stage: 'player',
    targets: ['[data-tour="dock-volumes"]'],
    title: '两路声音分开控制',
    body: '常见看赛组合是静音官方「画面」、只留「解说」声音，也可以拖动滑条自由调整两路音量比例。',
    actionHint: '点击静音图标或拖完音量松手即推进，也可点「下一步」',
    interactive: true,
    trigger: 'player-volume',
  },
  {
    id: 'player-camera',
    stage: 'player',
    targets: ['[data-tour="dock-camera"]'],
    title: '抠出主播摄像头浮窗',
    body: '有解说流时，可从解说画面里抠出主播摄像头浮窗叠在官方比赛画面上；保存后再点这里，还能开关「小窗画质增强」与「弹幕浮于小窗上方」。',
    actionHint: '点击高亮的「框选主播摄像头」人像图标进入框选，或点「下一步」跳过',
    interactive: true,
    trigger: 'player-camera',
  },
  {
    id: 'camera-framing',
    stage: 'player',
    targets: ['[data-tour="camera-framing-actions"]', '[data-tour="camera-framing-stage"]'],
    title: '框选主播摄像头并一键「贴边」',
    body: '先拖动预览画面里的选框大概包住主播摄像头（留一点边），点右下角「贴边」自动收紧边缘，最后点「保存」即可生成浮窗。',
    actionHint: '框好后点「贴边」→「保存」即可继续；暂不框选点右侧按钮',
    nextLabel: '暂不框选，继续',
    interactive: true,
    trigger: 'camera-framing',
    dialogLabel: '摄像头小窗',
    floatingInDialog: true,
    floatingPlacement: 'dialog-banner',
  },
  {
    id: 'player-view',
    stage: 'player',
    targets: ['[data-tour="preview-pip"]', '[data-tour="dock-right"]'],
    title: '副画面小窗、画质与弹幕控制',
    body: '点击副画面小窗可互换主副画面或弹出独立窗口；右下角工具栏还提供清晰度切换、录制与截图、画中画、投屏与弹幕外观设置。',
    actionHint: '点击高亮控件试试，或点「下一步」',
    interactive: true,
    trigger: 'player-view',
  },
  {
    id: 'player-settings',
    stage: 'player',
    targets: ['[data-tour="topbar-settings"]', '[data-tour="source-chips"]'],
    title: '换源、账号与「设置」中心',
    body: '点顶栏「画面 / 解说」标签可快速换源或收藏，点右侧弹幕栏顶部房间名可切换或断开弹幕；需要登录各平台账号、导入浏览器 Cookie、调整画质/缓存/录制与网络代理、改快捷键或重看本引导，都在「设置」中。',
    actionHint: '直接点「设置」打开，或点「完成引导」结束教学',
    interactive: true,
    trigger: 'player-settings',
  },
]

export function stepsForTour(
  stage: TourStage,
  mode: 'auto-stage1' | 'auto-stage2' | 'continuous',
): readonly OnboardingStep[] {
  if (mode === 'auto-stage1') {
    return STAGE1_STEPS.map((step, index) => (
      index === STAGE1_STEPS.length - 1
        ? { ...step, nextLabel: '我自己继续添加' }
        : step
    ))
  }

  if (mode === 'auto-stage2') {
    return STAGE2_STEPS.map((step, index) => (
      index === STAGE2_STEPS.length - 1 ? { ...step, nextLabel: '完成引导' } : step
    ))
  }

  if (stage === 'intake') {
    return STAGE1_STEPS.map((step, index) => (
      index === STAGE1_STEPS.length - 1 ? { ...step, nextLabel: '看播放控制栏' } : step
    ))
  }
  return STAGE2_STEPS.map((step, index) => (
    index === STAGE2_STEPS.length - 1 ? { ...step, nextLabel: '完成引导' } : step
  ))
}

export function allContinuousSteps(): readonly OnboardingStep[] {
  return [...stepsForTour('intake', 'continuous'), ...stepsForTour('player', 'continuous')]
}
