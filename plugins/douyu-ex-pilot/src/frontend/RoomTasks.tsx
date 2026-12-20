/**
 * Room tasks & extensions workbench for DouyuEx:
 * 直播间签到, 本房间鱼吧签到, 定时弹幕, 自动钓鱼, 抢红包, 开宝箱.
 */

import { useState } from 'react'
import {
  hostUi,
  type DouyuData,
  type DouyuMessageSchedule,
  type DouyuTaskKind,
  type DouyuTaskView,
  type LocalMessageTemplate,
  type MessageSelection,
} from './hostBridge'
import type { DouyuTaskPolicy } from '../backend/coreShim'
import { ActivityOptions } from './ActivityOptions'

const KIND: Record<DouyuTaskKind, string> = {
  'room-sign': '直播间签到',
  'yuba-sign': '本房间鱼吧签到',
  'message-loop': '定时弹幕',
  'auto-fish': '钓鱼',
  'gift-packet': '抢红包',
  'treasure-box': '开宝箱',
}
const KIND_NOTE: Partial<Record<DouyuTaskKind, string>> = {
  'yuba-sign': '请先登录鱼吧，仅签到已加入的鱼吧',
  'auto-fish': '只用已有免费鱼饵，不购买。遇到验证时暂停。',
  'gift-packet': '不会自动关注或送礼获取资格。红包礼物到期时会自动赠给该主播。',
  'treasure-box': '仅领取普通宝箱。遇到验证时暂停，请到斗鱼处理后重新启动。',
}
const POLICY: Record<DouyuTaskPolicy, string> = {
  foreground: '仅窗口在前台时',
  'background-unlocked': '未锁屏时',
  'background-locked': '锁屏时也运行',
}
const STATUS: Record<DouyuTaskView['status'], string> = {
  paused: '暂停',
  queued: '排队',
  running: '进行中',
  'waiting-user': '待处理',
  succeeded: '完成',
  failed: '失败',
  stopped: '已停止',
}
const COLORS = ['白', '红', '蓝', '绿', '橙', '紫', '粉']
const SELECTION_LABEL: Record<MessageSelection['mode'], string> = { sequential: '顺序', random: '随机', automatic: '预设文案' }
const TEMPLATE_LABEL: Record<LocalMessageTemplate, string> = { cheer: '加油', thanks: '感谢', 'good-game': '精彩对局' }

interface LoopDraft {
  lines: string
  mode: MessageSelection['mode']
  template: LocalMessageTemplate
  colors: number[]
  interval: string
  delay: string
  runs: string
  unlimited: boolean
  limitDuration: boolean
  duration: string
}

const EMPTY_LOOP: LoopDraft = {
  lines: '',
  mode: 'sequential',
  template: 'cheer',
  colors: [0],
  interval: '60',
  delay: '0',
  runs: '',
  unlimited: false,
  limitDuration: false,
  duration: '',
}

const scheduled = (task: DouyuTaskView): boolean => task.status === 'queued' || task.status === 'running' || task.nextRunAt !== null
const when = (time: number): string => {
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
}
const durationText = (seconds: number): string => {
  if (seconds >= 3_600 && seconds % 3_600 === 0) return `${seconds / 3_600} 小时`
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${seconds} 秒`
}
const messageLines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
const integer = (text: string, min: number, max: number): number | null => {
  const value = Number(text)
  return text.trim() !== '' && Number.isInteger(value) && value >= min && value <= max ? value : null
}

function buildSchedule(draft: LoopDraft): { schedule: DouyuMessageSchedule } | { error: string; cause?: unknown } {
  const { composeMessage, LOCAL_MESSAGE_TEMPLATES, readMessageSchedule, isMessageTooLongError } = hostUi()
  const automatic = draft.mode === 'automatic'
  const texts = automatic ? [] : messageLines(draft.lines)
  if (!automatic) {
    if (texts.length === 0) return { error: '请填写发送内容，每行一条' }
    if (texts.length > 100) return { error: '发送内容最多 100 条' }
    for (const [index, line] of texts.entries()) {
      try { composeMessage(line) } catch (error) {
        return { error: `第 ${index + 1} 条${isMessageTooLongError(error) ? '超过 500 字' : '包含不支持的字符'}`, cause: error }
      }
    }
  }
  if (draft.colors.length === 0) return { error: '请至少选择一种颜色' }
  const intervalSeconds = integer(draft.interval, 1, 86_400)
  if (intervalSeconds === null) return { error: '发送间隔须为 1 至 86400 秒的整数' }
  const initialDelaySeconds = integer(draft.delay, 0, 86_400)
  if (initialDelaySeconds === null) return { error: '启动延迟须为 0 至 86400 秒的整数' }
  const maxRuns = draft.unlimited ? null : integer(draft.runs, 1, 1_000)
  if (!draft.unlimited && maxRuns === null) return { error: '请填写发送次数（1 至 1000），或选择持续发送' }
  const maxDurationSeconds = draft.limitDuration ? integer(draft.duration, 1, 86_400) : null
  if (draft.limitDuration && maxDurationSeconds === null) return { error: '总时长须为 1 至 86400 秒的整数' }

  const templateFirst = (LOCAL_MESSAGE_TEMPLATES[draft.template]?.[0] ?? '').replaceAll('{streamer}', '主播')
  const raw: DouyuMessageSchedule = {
    text: automatic ? templateFirst : texts[0]!,
    colors: [...draft.colors],
    intervalSeconds,
    initialDelaySeconds,
    maxRuns,
    ...(draft.limitDuration ? { maxDurationSeconds } : {}),
    selection: { mode: draft.mode, texts, template: draft.template },
  }
  const schedule = readMessageSchedule(raw)
  return schedule ? { schedule } : { error: '发送配置无效，请检查各项设置' }
}

export function RoomTasks({ data, defaultRoom }: { data: DouyuData; defaultRoom: string | null }): React.ReactNode {
  const { ReadError, Switch, LaneLine, douyuTasksApi } = hostUi()
  const { tasks, all, accounts, loading, tasksLoading, accountsReadError, tasksReadError, reloadAccounts, reloadTasks } = data
  const taskActions = data.taskActions!
  const [creating, setCreating] = useState(false)
  const rooms = [...new Set([
    ...(tasks?.currentRoom ? [tasks.currentRoom] : []),
    ...(tasks?.retainedRooms ?? []),
    ...taskActions.rows.map(({ task }) => task.room),
  ])].filter((room) => taskActions.rows.some(({ task }) => task.room === room) || tasks?.retainedRooms.includes(room))
  const hasFishing = !!tasks?.tasks.some((task) => task.kind === 'auto-fish')
  const hasTreasure = !!tasks?.tasks.some((task) => task.kind === 'treasure-box')

  return (
    <div className="desk-pane">
      {creating
        ? <NewTask data={data} defaultRoom={defaultRoom ?? tasks?.currentRoom ?? ''} onDone={() => setCreating(false)} />
        : <button type="button" className="btn-solid new-task" disabled={all.length === 0} onClick={() => setCreating(true)}>新任务</button>}
      {accountsReadError && <ReadError error={accountsReadError} detail={data.accountsReadDetail} onRetry={() => void reloadAccounts()} />}
      {all.length === 0 && !loading && !accountsReadError && <p className="muted">请先在「设置 › 账号 › 斗鱼」中添加斗鱼账号</p>}
      {tasksLoading && <p className="muted" role="status">正在读取房间任务</p>}
      {tasksReadError && <ReadError error={tasksReadError} detail={data.tasksReadDetail} onRetry={() => void reloadTasks?.()} />}

      {!tasksLoading && !tasksReadError && tasks && rooms.length === 0 && !creating && (
        <p className="desk-empty">暂无房间任务或扩展开关。点击上方「新任务」可配置自动钓鱼、抢红包、开宝箱或定时弹幕。</p>
      )}

      {rooms.map((room) => (
        <section key={room} className="room" aria-label={`任务房间 ${room}`}>
          <header className="room-head">
            <h3>房间 {room}</h3>
            {room === tasks?.currentRoom && <span className="tag">正在观看</span>}
            <span className="room-keep">
              <Switch
                label="离开该房间后继续"
                checked={tasks?.retainedRooms.includes(room) ?? false}
                disabled={taskActions.busy}
                onChange={(retain) => void taskActions.act('正在保存', () => douyuTasksApi.retainRoom(room, retain),
                  retain ? `离开房间 ${room} 后任务继续` : `离开房间 ${room} 后任务停止`)}
              />
            </span>
          </header>
          <ul className="task-list">
            {taskActions.rows.filter(({ task }) => task.room === room).map(({ task, removed }) => (
              <TaskRow key={task.id} task={task} removed={removed} data={data} activeId={accounts?.activeAccountId ?? null} />
            ))}
          </ul>
        </section>
      ))}

      {!creating && (hasFishing || hasTreasure) && <ActivityOptions fishing={hasFishing} treasure={hasTreasure} />}

      {tasks && (
        <p className="muted desk-runtime">
          退出应用后任务停止，下次需手动启动。应用当前{tasks.runtime.suspended ? '休眠中' : tasks.runtime.locked ? '处于锁屏' : tasks.runtime.foreground ? '在前台运行' : '在后台运行'}。
        </p>
      )}
      <LaneLine lane={taskActions.lane} />
    </div>
  )
}

function messageSummary(message: DouyuMessageSchedule): string {
  const parts = [message.maxRuns === 1 ? '发送 1 次' : `每 ${message.intervalSeconds} 秒，${message.maxRuns === null ? '不限次' : `共 ${message.maxRuns} 次`}`]
  if (message.initialDelaySeconds > 0) parts.push(`延迟 ${durationText(message.initialDelaySeconds)}开始`)
  if (message.maxDurationSeconds) parts.push(`限时 ${durationText(message.maxDurationSeconds)}`)
  return parts.join('，')
}

function MessageText({ message }: { message: DouyuMessageSchedule }): React.ReactNode {
  const selection = message.selection
  if (selection?.mode === 'automatic') return <>{`预设文案（${TEMPLATE_LABEL[selection.template]}）`}</>
  if (selection && selection.texts.length > 1) {
    return <>{selection.texts[0]}<span className="muted">{` 等 ${selection.texts.length} 条，${SELECTION_LABEL[selection.mode]}`}</span></>
  }
  return <>{message.text}</>
}

function TaskRow({ task, removed, data, activeId }: { task: DouyuTaskView; removed: boolean; data: DouyuData; activeId: string | null }): React.ReactNode {
  const { ErrorDetailsButton, ErrorText, InlineConfirm, LaneLine, colorForIndex, isDouyuActivityKind, roomTaskStartBlock, douyuTasksApi } = hostUi()
  const { all, accountsBusy } = data
  const taskActions = data.taskActions!
  const account = all.find((item) => item.id === task.accountId)
  const blocked = roomTaskStartBlock(account, activeId)
  const locked = taskActions.busy
  const running = scheduled(task)
  const activity = isDouyuActivityKind(task.kind)
  const kind = activity ? `${KIND[task.kind]}任务` : task.kind === 'message-loop' ? '发送任务'
    : task.kind === 'yuba-sign' ? `${KIND[task.kind]}任务` : '签到任务'
  const message = task.message
  const waiting = task.status === 'waiting-user'
  const officialRoom = task.officialRoom ?? task.room
  const label = `${kind} ${task.room} （${account?.label ?? '账号不可用'}）`
  const feedback = <LaneLine lane={taskActions.rowLane(task.id)} onDismiss={() => taskActions.dismiss(task.id)} />

  if (removed) {
    return (
      <li className="task" role="group" aria-label={label}>
        <div className="task-main"><span className="task-kind">{KIND[task.kind]}</span><span className="muted">{account?.label ?? '账号不可用'}</span></div>
        {feedback}
      </li>
    )
  }

  return (
    <li className="task" data-status={task.status} role="group" aria-label={label}>
      <div className="task-main">
        <span className="task-kind">{KIND[task.kind]}</span>
        <span className="task-status" data-status={task.status}>{STATUS[task.status]}</span>
        {(task.status === 'failed' || task.status === 'waiting-user') && !task.reason && !task.lastResult && <ErrorDetailsButton error={task.errorDetail} />}
        <span className="muted">
          {account?.label ?? '账号不可用'} · {message ? messageSummary(message)
            : activity ? '按活动时间' : task.repeatMinutes === 1440 ? '每天' : '一次'}
        </span>
      </div>
      {message && (
        <p className="task-text">
          <span className="swatches" aria-hidden="true">{message.colors.map((color) => <i key={color} style={{ background: colorForIndex(color) }} />)}</span>
          <span className="task-text-body"><MessageText message={message} /></span>
        </p>
      )}
      {message && (task.completedRuns !== undefined || task.deadlineAt !== undefined) && (
        <p className="muted num task-counts">
          {task.completedRuns !== undefined && `已发送 ${task.completedRuns}${message.maxRuns !== null ? ` / ${message.maxRuns}` : ''}`}
          {task.completedRuns !== undefined && task.deadlineAt !== undefined && '　'}
          {task.deadlineAt !== undefined && `截止 ${when(task.deadlineAt)}`}
        </p>
      )}
      {task.reason && task.reason !== '尚未启动' && <p className="task-result">{task.status === 'failed' || task.status === 'waiting-user' ? <ErrorText error={task.errorDetail} message={task.reason} /> : task.reason}</p>}
      {task.lastResult && task.lastResult !== task.reason && <p className="task-result">{task.status === 'failed' || task.status === 'waiting-user' ? <ErrorText error={task.errorDetail} message={task.lastResult} /> : task.lastResult}</p>}
      {activity && (waiting || (task.officialRoom !== undefined && task.officialRoom !== task.room)) && (
        <p className="task-official">
          {waiting ? `需在官方页面处理：房间 ${officialRoom}` : `实际目标房间 ${officialRoom}`}
        </p>
      )}
      {(task.lastRunAt !== null || task.nextRunAt !== null) && (
        <p className="muted num">
          {task.lastRunAt !== null && `上次 ${when(task.lastRunAt)}`}
          {task.lastRunAt !== null && task.nextRunAt !== null && '　'}
          {task.nextRunAt !== null && `下次 ${when(task.nextRunAt)}`}
        </p>
      )}
      <div className="task-actions">
        {running || waiting
          ? <button type="button" className="btn-quiet small" disabled={locked}
              onClick={() => void taskActions.act('正在暂停', () => douyuTasksApi.pause(task.id), '已暂停', task.id)}>暂停</button>
          : <button type="button" className="btn-solid small" disabled={locked || accountsBusy || !!blocked} title={blocked || undefined}
              onClick={() => void taskActions.act('正在启动', () => data.startRoomTask!(task), '已启动', task.id)}>启动</button>}
        {activity && (
          <button type="button" className="btn-quiet small" disabled={locked || accountsBusy || task.accountId !== activeId}
            onClick={() => void data.openTaskRoom?.(task.id)}>
            {waiting ? '打开官方页面' : task.kind === 'auto-fish' ? '打开官方钓鱼' : '打开官方房间'}
          </button>
        )}
        <select className="task-policy" value={task.policy} disabled={locked}
          aria-label={`房间 ${task.room} 的 ${account?.label ?? '未知账号'} ${KIND[task.kind]}运行条件`}
          onChange={(event) => void taskActions.act('正在保存', () => douyuTasksApi.setPolicy(task.id, event.target.value as DouyuTaskPolicy), '已保存', task.id)}>
          {Object.entries(POLICY).map(([value, labelText]) => <option key={value} value={value}>{labelText}</option>)}
        </select>
        <InlineConfirm label="删除" confirmLabel="确认删除" disabled={locked}
          onConfirm={() => taskActions.remove(task, () => douyuTasksApi.remove(task.id))} />
      </div>
      {feedback}
      {blocked && !running && <p className="muted">{blocked}</p>}
    </li>
  )
}

function NewTask({ data, defaultRoom, onDone }: { data: DouyuData; defaultRoom: string; onDone: () => void }): React.ReactNode {
  const { Segmented, Switch, TaskFormButtons, startsOnSubmit, isDouyuActivityKind, douyuTasksApi } = hostUi()
  const { all, active } = data
  const taskActions = data.taskActions!
  const [kind, setKind] = useState<DouyuTaskKind>('auto-fish')
  const [room, setRoom] = useState(defaultRoom)
  const [accountId, setAccountId] = useState(active?.id ?? all[0]?.id ?? '')
  const [policy, setPolicy] = useState<DouyuTaskPolicy>('foreground')
  const [daily, setDaily] = useState(false)
  const [loop, setLoop] = useState<LoopDraft>(EMPTY_LOOP)
  const [tried, setTried] = useState(false)
  const isMessage = kind === 'message-loop'
  const isActivity = isDouyuActivityKind(kind)
  const built = isMessage ? buildSchedule(loop) : null
  const messageError = built && 'error' in built ? built.error : null
  const ready = !!accountId && room.trim() !== '' && !taskActions.busy
  const edit = <K extends keyof LoopDraft>(key: K, value: LoopDraft[K]): void => setLoop((current) => ({ ...current, [key]: value }))

  return (
    <form className="new-form" onSubmit={(event) => {
      const start = startsOnSubmit(event)
      setTried(true)
      if (!ready || messageError) return
      const message = built && 'schedule' in built ? built.schedule : undefined
      void taskActions.add(() => douyuTasksApi.create({
        accountId, roomInput: room.trim(), kind, policy,
        repeatMinutes: !isMessage && !isActivity && daily ? 1440 : null,
        ...(message ? { message } : {}),
      }), start ? data.startRoomTask : undefined).then((ok) => { if (ok) onDone() })
    }}>
      <div className="field-stack">
        <span className="field-label">任务类型</span>
        <Segmented label="任务类型" value={kind} onChange={setKind}
          options={(Object.keys(KIND) as DouyuTaskKind[]).map((value) => ({ value, label: KIND[value] }))} />
        {KIND_NOTE[kind] && <p className="muted">{KIND_NOTE[kind]}</p>}
      </div>

      <div className="new-grid">
        <label className="field-stack">
          <span className="field-label">房间</span>
          <input className="text-input" value={room} placeholder="房间号或链接" aria-label="任务房间号或地址" onChange={(event) => setRoom(event.target.value)} />
        </label>
        <label className="field-stack">
          <span className="field-label">账号</span>
          <select value={accountId} aria-label="任务账号" onChange={(event) => setAccountId(event.target.value)}>
            {all.map((account) => <option key={account.id} value={account.id}>{account.label}{account.id === active?.id ? '（当前）' : ''}</option>)}
          </select>
        </label>
      </div>

      <div className="field-stack">
        <span className="field-label">运行条件</span>
        <Segmented label="执行条件" value={policy} onChange={setPolicy}
          options={(Object.keys(POLICY) as DouyuTaskPolicy[]).map((value) => ({ value, label: POLICY[value] }))} />
      </div>

      {!isMessage && !isActivity && (
        <Switch label="每天签到一次" checked={daily} onChange={setDaily} />
      )}

      {(kind === 'auto-fish' || kind === 'treasure-box') && (
        <ActivityOptions fishing={kind === 'auto-fish'} treasure={kind === 'treasure-box'} />
      )}

      {isMessage && <LoopEditor loop={loop} edit={edit} />}
      {isMessage && tried && messageError && <p className="form-error" role="alert">{messageError}</p>}

      <TaskFormButtons disabled={!ready} onCancel={onDone} />
    </form>
  )
}

function LoopEditor({ loop, edit }: { loop: LoopDraft; edit: <K extends keyof LoopDraft>(key: K, value: LoopDraft[K]) => void }): React.ReactNode {
  const { Segmented, Switch, colorForIndex, LOCAL_MESSAGE_TEMPLATES } = hostUi()
  const automatic = loop.mode === 'automatic'
  const count = messageLines(loop.lines).length
  const previews = (LOCAL_MESSAGE_TEMPLATES[loop.template] ?? []).map((line) => line.replaceAll('{streamer}', '主播'))

  return (
    <>
      <div className="field-stack">
        <span className="field-label">文案</span>
        <Segmented label="文案选择" value={loop.mode} onChange={(mode: MessageSelection['mode']) => edit('mode', mode)}
          options={(['sequential', 'random', 'automatic'] as const).map((value) => ({ value, label: SELECTION_LABEL[value] }))} />
      </div>

      {automatic
        ? (
          <div className="field-stack">
            <span className="field-label">预设模板</span>
            <Segmented label="预设文案模板" value={loop.template} onChange={(template: LocalMessageTemplate) => edit('template', template)}
              options={(Object.keys(TEMPLATE_LABEL) as LocalMessageTemplate[]).map((value) => ({ value, label: TEMPLATE_LABEL[value] }))} />
            <ol className="task-template-preview" aria-label="模板预览">
              {previews.map((line) => <li key={line}>{line}</li>)}
            </ol>
            <p className="muted">按顺序轮换</p>
          </div>
        )
        : (
          <label className="field-stack">
            <span className="field-label">发送内容（每行一条，最多 100 条）{count > 0 ? `　已填 ${count} 条` : ''}</span>
            <textarea className="text-input" rows={4} value={loop.lines} aria-label="发送内容"
              onChange={(event) => edit('lines', event.target.value)} />
            {count > 1 && loop.mode !== 'random' && <span className="muted">发送成功后切换到下一条</span>}
          </label>
        )}

      <div className="new-grid is-three">
        <label className="field-stack">
          <span className="field-label">发送间隔（秒）</span>
          <input className="text-input num" type="number" min={1} max={86400} value={loop.interval} aria-label="发送间隔（秒）"
            onChange={(event) => edit('interval', event.target.value)} />
        </label>
        <label className="field-stack">
          <span className="field-label">启动延迟（秒）</span>
          <input className="text-input num" type="number" min={0} max={86400} value={loop.delay} aria-label="启动延迟（秒）"
            onChange={(event) => edit('delay', event.target.value)} />
        </label>
        <label className="field-stack">
          <span className="field-label">发送次数（1 至 1000）</span>
          <input className="text-input num" type="number" min={1} max={1000} disabled={loop.unlimited} aria-label="发送次数"
            value={loop.runs} placeholder="必填" onChange={(event) => edit('runs', event.target.value)} />
        </label>
      </div>
      <Switch label="持续发送，直至暂停" checked={loop.unlimited} onChange={(unlimited) => edit('unlimited', unlimited)} />

      <div className="task-duration">
        <Switch label="限制总时长" detail="含启动延迟" checked={loop.limitDuration}
          onChange={(limitDuration) => edit('limitDuration', limitDuration)} />
        {loop.limitDuration && (
          <label className="field-stack">
            <span className="field-label">总时长（秒，1 至 86400）</span>
            <input className="text-input num" type="number" min={1} max={86400} value={loop.duration} aria-label="总时长（秒）"
              onChange={(event) => edit('duration', event.target.value)} />
          </label>
        )}
      </div>
      {loop.unlimited && !loop.limitDuration && (
        <p className="note-warn">任务将持续发送，请及时暂停</p>
      )}

      <div className="field-stack">
        <span className="field-label">颜色{loop.colors.length > 1 ? '（按顺序轮换）' : ''}</span>
        <div className="color-picks" role="group" aria-label="发送颜色">
          {COLORS.map((name, color) => {
            const at = loop.colors.indexOf(color)
            return (
              <label key={color} className={at >= 0 ? 'is-on' : undefined}>
                <input type="checkbox" checked={at >= 0} aria-label={`发送颜色 ${name}`}
                  onChange={(event) => edit('colors', event.target.checked ? [...loop.colors, color] : loop.colors.filter((item) => item !== color))} />
                <i style={{ background: colorForIndex(color) }} />
                {at >= 0 && loop.colors.length > 1 && <b className="num">{at + 1}</b>}
              </label>
            )
          })}
        </div>
        <p className="muted">彩色弹幕需已解锁对应颜色。仅成功发送计次，结果未确认时暂停，不自动重发。</p>
      </div>
    </>
  )
}
