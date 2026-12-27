import type { AgentEvent, ApprovalCategory } from '@simple-code/core'
import type { ApprovalRequest } from './protocol.ts'

/**
 * 桌面机器人的状态生成（docs/proposals/desktop-robot.md §4.3、§5）。
 *
 * 纯逻辑，不认 vscode 也不认 socket：路由层给出各目录各任务的现状，
 * 宿主给出「用户此刻在 VS Code 里看得到什么」，这里算出发给机器人的
 * 整份 status。机器人只显示 seen=false 的条目。
 */

/** 一轮怎么结束的。stopped = 用户自己停的，不提醒（§5.3） */
export type TurnEnd = { at: number; end: 'done' | 'error' | 'stopped'; text: string }

/**
 * 跟着一轮的事件流记结局：最后一段回答文字 + 致命错误。
 *
 * **error 事件不都致命**：reload_system 的 AGENTS.md 超限、note 读失败也发
 * error，之后照常发请求（core loop/run.ts）。错误之后模型还在出文字或调
 * 工具 = 这一轮没死在它手上，清掉。真正结束一轮的（协议错误、截断续写
 * 到上限、安全拒答）后面不会再有这两种事件
 */
export function turnTracker() {
  let text = ''
  let error: string | null = null
  return {
    see(ev: AgentEvent): void {
      if (ev.type === 'text_start') {
        text = ''
        error = null
      } else if (ev.type === 'text_delta') text += ev.text
      else if (ev.type === 'tool_call') error = null
      else if (ev.type === 'error') error = ev.message
    },
    /** send 抛出（没跑起来、拿不到锁……）：本身就是结局 */
    fail(message: string): void {
      error = message
    },
    end(stopped: boolean): TurnEnd {
      const end = stopped ? 'stopped' : error !== null ? 'error' : 'done'
      return { at: Date.now(), end, text: error ?? text }
    },
  }
}

/** 一个任务的现状。task=null 是主任务 */
export type RobotTaskView = {
  task: string | null
  /** 任务的 owner（'' = 主任务）。网关按它定向（lesson
   *  cross-boundary-identity-not-name：任务名可复用，owner 不可） */
  owner: string
  running: boolean
  /** 本轮开始的墙钟（running 时有意义），总览显示「在跑 N 分钟」 */
  startedAt: number | null
  lastTurn: TurnEnd | null
  /** 最近一句（M2 --all）：taskSendList 同款截法，随 status 推送刷新 */
  lastLine: string
  /** 用户参与过（手打消息或用户开的）：只有这种任务弹完成/出错提醒——
   *  agent 派、无人参与的完成只回调主任务（2026-11-06 用户定） */
  userTouched?: boolean
}

export type RobotFolderView = {
  folder: string
  tasks: RobotTaskView[]
  /** 挂起中的审批卡（含分身任务的，card.task 标来源） */
  approvals: ApprovalRequest[]
}

/** 用户此刻看得到哪个目录的哪个任务（§5.1：窗口有焦点 + SC 面板可见 + 面板正显示它） */
export type Sight = { focused: boolean; panelVisible: boolean; folder: string; task: string | null }

export type RobotItem =
  | {
      kind: 'approval'
      /** = toolCallId。机器人点「允许」回传它，SC 只认此刻确实在等的 */
      key: string
      folder: string
      task: string | null
      command: string
      reason: string
      expiresAt: string
      canAllow: boolean
      seen: boolean
    }
  | {
      kind: 'done' | 'error'
      key: string
      folder: string
      task: string | null
      /** '' = 主任务；task-xxx = 任务的 owner。网关记「这张卡属于哪个任务」，
       *  长按回复送回原任务用（2026-11-18）；robot 不用 */
      owner?: string
      headline: string
      /** 悬停显示的前 200 字 */
      detail: string
      /** 最后一段回答原文（前 N 字，N 由消费方定——robot 不传不收，
       *  网关要前 4000 字，im-gateway.md §5.4） */
      text?: string
      seen: boolean
    }

export type RobotTask = {
  folder: string
  task: string | null
  /** '' = 主任务；task-xxx = 任务的 owner（im-gateway.md §5.4） */
  owner?: string
  state: 'running' | 'waiting' | 'idle' | 'done' | 'error'
  since: string | null
  /** 最近一句（可选：网关的 --all 用；robot 不收）。空串不带字段 */
  lastLine?: string
}

export type RobotStatus = { type: 'status'; items: RobotItem[]; tasks: RobotTask[] }

/** D1（用户定 2026-10-31）：命中自定义规则（git push、gh、你配的 askCommands）
 *  或出网命令的卡只能回窗口处理。multi 卡看合并前的各段——两周 10 张含 git push
 *  的卡里 2 张是 multi */
const WINDOW_ONLY: ApprovalCategory[] = ['ask_rule']

export const canAllowOnRobot = (card: Pick<ApprovalRequest, 'category' | 'parts'>): boolean =>
  !WINDOW_ONLY.includes(card.category) && !(card.parts ?? []).some((p) => WINDOW_ONLY.includes(p))

const MD_LEAD = /^[\s#*`>-]+/

/**
 * 结论的第一句（§5.3）：首个非空行去掉开头的 Markdown 记号，截到第一个
 * 「。！？」，最多 60 字。用户约定「首句写结论或状态」，所以第一句就够用
 */
export function headline(text: string): string {
  const line = text.split('\n').find((l) => l.replace(MD_LEAD, '').trim() !== '') ?? ''
  const clean = line.replace(MD_LEAD, '').replaceAll('**', '').replaceAll('`', '').trim()
  const first = clean.match(/^.*?[。！？]/)?.[0] ?? clean
  const chars = [...first]
  return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : first
}

const iso = (ms: number): string => new Date(ms).toISOString()

const taskState = (t: RobotTaskView, waiting: boolean): RobotTask['state'] => {
  if (waiting) return 'waiting'
  if (t.running) return 'running'
  if (t.lastTurn === null || t.lastTurn.end === 'stopped') return 'idle'
  return t.lastTurn.end
}

export function createRobotFeed(opts?: {
  doneTextChars?: number
  /** 结束时正看着的完成/出错也报这一次（seen: true），之后照样算处理过。
   *  网关那份开（im-gateway.md §5.6，2026-11-17 推送开关「不看窗口在不在前台」）：
   *  不报的话网关根本收不到这条，开关开着也推不出去。代价：只报一次，那一刻
   *  网关没连着（重启中）就丢了。robot 不开——它只显示此刻看不到的 */
  reportSeenOnce?: boolean
  /** 助手目录（readAssistantFolder 同口径：精确比较、不 resolve）。12-11
   *  用户定：桌面机器人与手机推送同一规则（gateway-hub.ts pushItems 12-07
   *  拍板那段）——助手主任务的 done 只提醒末尾带〔待回复〕的；error 与
   *  助手目录里的分身任务照旧 */
  assistantFolder?: string | null
}) {
  /** 看过（seen 过一次）或在机器人上关掉的完成/出错。key 带结束时刻，
   *  同一任务下一轮结束是新 key */
  const consumed = new Set<string>()

  const approvalItem = (f: string, card: ApprovalRequest, seen: boolean): RobotItem => ({
    kind: 'approval',
    key: card.toolCallId,
    folder: f,
    task: card.task ?? null,
    // 截法同 approval_ask 日志（bridge.ts）
    command: card.command.slice(0, 300),
    reason: card.reason.slice(0, 200),
    expiresAt: iso(card.expiresAt),
    canAllow: canAllowOnRobot(card),
    seen,
  })

  /** 完成/出错提醒。在跑（开了新一轮）、被停止、看过、关掉过的、以及
   *  无人参与的（agent 派——结果走〔任务结果〕回主任务，robot 不打扰
   *  用户）不提醒；用户手打过一次就恢复 */
  const noticeItem = (f: string, t: RobotTaskView, seen: boolean): RobotItem | null => {
    const last = t.lastTurn
    if (t.running || last === null || last.end === 'stopped') return null
    if (t.userTouched !== true) return null
    // 12-11 与手机推送同规则（gateway-hub.ts pushItems）：助手主任务的 done
    // 只在末尾带〔待回复〕时提醒（gateway-assistant 的 turn 文案约定，末行
    // 精确四字加括号）——不带的是空轮（「表情互动，跳过」这类），一天几百条
    if (
      opts?.assistantFolder != null &&
      f === opts.assistantFolder &&
      t.task === null &&
      last.end === 'done' &&
      !last.text.trimEnd().endsWith('〔待回复〕')
    )
      return null
    const key = `${f}#${t.task ?? ''}#${last.at}`
    if (consumed.has(key)) return null
    // 用户正看着这个任务时结束的、或之后回来看到了：算处理过，以后也不再提醒
    if (seen) {
      consumed.add(key)
      if (opts?.reportSeenOnce !== true) return null
    }
    return {
      kind: last.end,
      key,
      folder: f,
      task: t.task,
      owner: t.owner,
      headline: headline(last.text),
      detail: last.text.slice(0, 200),
      // 网关要推全文（前 4000 字）到手机；robot 用不到，不传就不带
      ...(opts?.doneTextChars !== undefined
        ? { text: last.text.slice(0, opts.doneTextChars) }
        : {}),
      seen,
    }
  }

  const build = (folders: RobotFolderView[], sight: Sight): RobotStatus => {
    const sees = (f: string, task: string | null): boolean =>
      sight.focused && sight.panelVisible && sight.folder === f && sight.task === task
    const items: RobotItem[] = []
    const tasks: RobotTask[] = []
    for (const { folder: f, tasks: views, approvals } of folders) {
      for (const card of approvals) items.push(approvalItem(f, card, sees(f, card.task ?? null)))
      for (const t of views) {
        const notice = noticeItem(f, t, sees(f, t.task))
        if (notice !== null) items.push(notice)
        const waiting = approvals.some((c) => (c.task ?? null) === t.task)
        const state = taskState(t, waiting)
        const since =
          state === 'running' ? t.startedAt : state === 'idle' ? null : (t.lastTurn?.at ?? null)
        tasks.push({
          folder: f,
          task: t.task,
          owner: t.owner,
          state,
          since: since === null ? null : iso(since),
          ...(t.lastLine !== '' ? { lastLine: t.lastLine } : {}),
        })
      }
    }
    return { type: 'status', items, tasks }
  }

  return { build, dismiss: (key: string): void => void consumed.add(key) }
}

export type RobotFeed = ReturnType<typeof createRobotFeed>
