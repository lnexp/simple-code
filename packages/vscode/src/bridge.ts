import { execFile as execFileCb } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import {
  type AgentEvent,
  type ApprovalAsk,
  ASSISTANT_CONFIG_PATH,
  addTurnUsage,
  applySettingsEdit,
  type CompactResult,
  computeMemoryStats,
  dynIndexTokens,
  type Effort,
  GLOBAL_CONFIG_PATH,
  type ImageInput,
  lastRegionLine,
  listModels,
  logRun,
  MissingConfigError,
  type ModelRef,
  readSettingsView,
  regionsEstimate,
  type Session,
  type SessionOptions,
  type SetTimer,
  type SettingsEdit,
  type TaskDispatchResponse,
  type TaskManifest,
  type TaskModelsResponse,
  type TaskSendListEntry,
  type TurnUsage,
  toHydrateRows,
  watchIdle,
  writeWorkspaceSummaryInContext,
} from '@simple-code/core'
import type { XtaskResultUp } from '@simple-code/core/src/session/task-endpoint.ts'
import {
  type ChatItem,
  type ChatView,
  emptyView,
  hydrateItems,
  replayWithUsers,
} from '../webview/events.ts'
import type {
  ApprovalRequest,
  Attendance,
  GatewayChats,
  GatewayCheck,
  TaskDraftDefaults,
  ToHost,
  ToWebview,
} from './protocol.ts'
import { reflectTaskBook } from './reflect.ts'
import {
  countInboxLines,
  createAutoReflect,
  REFLECT_NAME,
  readReflectMarks,
  recordReflectFinish,
  recordReflectStart,
} from './reflect-auto.ts'
import { type RobotTaskView, type TurnEnd, turnTracker } from './robot-feed.ts'
import { pickTaskModel } from './task-bridge.ts'
import { draftDefaults } from './task-draft.ts'
import {
  createTaskCenter,
  FOLD_RECENT_STEPS,
  readModel,
  type TaskApprovalQ,
  type TaskChoiceStore,
  type TaskSummaryStore,
} from './tasks.ts'
import { createTurnQueue } from './turn-queue.ts'

const _execFile = promisify(execFileCb)

/**
 * 面板的全部逻辑：ready 握手、发消息、中断、事件转发。
 *
 * **不 import 'vscode'**——它只需要一个「能 postMessage 的东西」和一个
 * 「能拿到 session 的东西」，两个都作为参数注入。panel.ts 那层因此只剩
 * 「把 vscode 的对象接上来」，薄到不用测（vscode-impl.md §7）。
 */

export type BridgeDeps = {
  post: (msg: ToWebview) => void
  /**
   * 惰性拿 session。**第一次调用时才建**——`getSession` 要拿文件锁、开 SQLite，
   * 激活阶段做这些会拖慢编辑器启动，而用户可能根本不打开面板
   *
   * 带 requestApproval 参数（approval.md §4.1）：session 创建时把审批回调
   * 注进去，闭包引用 bridge 内的中枢——开关、pending、超时全在 bridge 管，
   * session/core 对 UI 形态无感
   */
  session: (
    requestApproval: NonNullable<SessionOptions['requestApproval']>,
    onTurnStart: NonNullable<SessionOptions['onTurnStart']>,
    onIndexRendered: NonNullable<SessionOptions['onIndexRendered']>,
  ) => Promise<Session>
  /**
   * 任务 session 工厂（task-v3）：同一个库，`task=owner 域` + `skipLock`
   * （同进程对话已持锁）。bridge 不自己建——session 的构造全在 panel 层
   * （vscode-impl.md §7 的接线纪律），这里只拿工厂。onTurnStart 与主任务
   * 的是同一个（自动反思，reflect-auto.ts）；onIndexRendered 是它的补充
   *  挂点——索引 bootstrap 与开轮同秒时的补查（session.ts 的注释）
   */
  taskSession: (
    task: TaskManifest,
    requestApproval: (
      q: TaskApprovalQ,
    ) => Promise<'allow' | 'always' | 'deny' | 'timeout' | { deny: string }>,
    onTurnStart: NonNullable<SessionOptions['onTurnStart']>,
    onIndexRendered: NonNullable<SessionOptions['onIndexRendered']>,
  ) => Promise<Session>
  /** 任务模型选择的持久化（透传 TaskCenter）。不传 = 任务配置内存态 */
  choiceStore?: TaskChoiceStore
  /** 值守态持久化（owner 键）：主干用 `folder:${folder}`，分支用任务 owner。
   *  不传 = 不持久化（内存态，测试用）。get 返回 null = 没存过 */
  attendanceStore?: {
    get: (owner: string) => Attendance | null
    set: (owner: string, mode: Attendance) => void
  }
  /** 任务级历史摘要开关的持久化（透传 TaskCenter）。不传 = 全部跟主任务 */
  summaryStore?: TaskSummaryStore
  folder: string
  /** 助手目录（M3，panel 按 readAssistantFolder 口径算好传入）：反思走
   *  助手版任务书 + 台账增量触发。缺省 false——单测不依赖本机真实
   *  ~/.simple-code/assistant/config.json */
  isAssistant?: boolean
  /** 跨项目回执上行（M2，panel 注入网关连接）：发 {folder, origin, task,
   *  status, reply} 给网关、回是否送达（ack）。false = 网关不在，
   *  tasks 侧保持 pending 等重试 */
  xtaskPost?: (x: XtaskResultUp) => Promise<boolean>
  /**
   * 后台可见状态变了，路由层该重推 folders 了。两类触发点：一轮结束
   * （running 翻回 false）、审批卡增删（角标数变化）——bridge 内部的
   * running 与 pendingApprovals 外面都看不到，只能由内往外通知。
   * 名字沿用 onTurnEnd 是历史原因，实际语义是「状态变了，去刷新」
   */
  onTurnEnd?: () => void
  /** 换掉定时器，测试用。不传就是真定时器 */
  setTimer?: SetTimer
  /**
   * 用系统浏览器打开链接。注入而不是直接 import vscode——bridge 不认
   * vscode（文件头注释），面板那层接真实现，测试接假的
   */
  openExternal: (url: string) => Thenable<boolean>
  /**
   * 在编辑器里打开文件（消息气泡路径链接的点击）。注入理由同 openExternal。
   * 相对路径的拼接在 bridge 做（deps.folder 是唯一的工作区根来源）
   */
  openFile: (path: string, line?: number) => Thenable<unknown>
  /**
   * 设置页实际读写的文件（2026-11-17）：本地是全局 settings.json，Remote-SSH
   * 是 settings.remote.json（session 工厂同一个来源）。不传 = 全局默认位，
   * 测试注临时目录
   */
  settingsPath?: () => Promise<string>
  /**
   * 设置页「飞书推送」开关（im-gateway.md §5.6）。read 返回 null = 网关没
   * 启用；不传 = 同 null（测试、没接网关的宿主）
   */
  gatewayPush?: { read: () => boolean | null; write: (on: boolean) => void }
  /**
   * 设置页「飞书推送」分区的 lark-cli 检测（2026-11-18）：path 随
   * gateway_push 带给界面；check 是 gateway_check 的响应
   */
  gatewayLark?: { path: () => string | null; check: () => Promise<GatewayCheck> }
  /** 个人助手配置的读写路径（设置页「个人助手」分区，12-07）。不传 = core
   *  默认位（与网关读的同一份）；测试注临时目录，别落真实用户目录 */
  assistantPath?: () => string
  /** 「个人助手」分区「加载我的群」：lark-cli chat-list。不传 = 宿主没接（测试） */
  assistantChats?: () => Promise<GatewayChats>
  /**
   * 设置页「桌面机器人」开关（2026-11-18 用户拍板）。mac=false → 界面不
   * 显示分区；installed=false → 显示安装按钮。不传 = 同 mac:false（测试）
   */
  robot?: {
    mac: boolean
    installed: () => boolean
    read: () => boolean
    toggle: (on: boolean) => Promise<void>
    install: () => Promise<void>
  }
  /**
   * 上次选的模型，没选过返回 null。
   *
   * **按工作区存，不是全局。** 不回写用户级配置文件：那份文件
   * 是用户手写的、带 `$comment` 的，程序改它会毁掉格式，而且「程序偷偷改你
   * 的配置」和 §1.2「配置缺失就报错，不猜」是一个精神的两面。
   *
   * 选工作区级是**本项目自行推断**：一个 VS Code 窗口就是一个项目，而「大
   * 重构用贵模型、小改动用便宜的」是按项目分的。想改成全局就把 panel.ts 的
   * workspaceState 换成 globalState，一行
   */
  savedChoice: () => SavedChoice | null
  saveChoice: (choice: SavedChoice) => void
  /** 恢复失败时清掉持久化的失效选择（配置改名/删模型后自愈，提示不复发） */
  clearChoice?: () => void
}

/**
 * 存盘的选择。**模型和推理深度存在一起**，一次写两个 key。
 *
 * 存一起是因为 core 里换模型会清掉 effort 覆盖：分两个键存的话，模型换了而
 * effort 那条记录还在，下次启动会把不属于这个模型的档位套上去
 */
export type SavedChoice = ModelRef & { effort?: Effort }

export type Bridge = {
  handle: (msg: ToHost) => void
  /**
   * webview 挂载完成（ready 握手）或**多根切回这个文件夹**。ready 消息
   * webview 只发一次，切换是路由层主动调——语义相同：接上 UI、推状态、
   * 惰性建 session。从后台切回时轮可能还在跑：fold 还没发生，
   * mirrorItems 里带着 replay 的中间态，hydrate 全量替换后增量继续推
   */
  attach: () => void
  /** 轮在不在跑。路由层用来渲染其他文件夹的 ● 后台标记 */
  isRunning: () => boolean
  /** 任一分身在跑（router 并进 folder tab 绿点） */
  anyRunning: () => boolean
  /** 桌面机器人（desktop-robot.md §4.3）：主任务 + 各分身的现状，挂起的审批卡 */
  robotView: () => { tasks: RobotTaskView[]; approvals: ApprovalRequest[] }
  /** 机器人上点「允许」：按 toolCallId 找此刻确实在等的卡，走面板点允许的同一条路。
   *  卡已处理/已超时 = false（乱发的 toolCallId 批不了任何东西，§5.2） */
  allowToolCall: (toolCallId: string) => boolean
  /** 手机上回「拒 / 拒 理由」（im-gateway.md §6）：同 allowToolCall 的找卡路，
   *  结局走面板拒绝；带理由时模型读到理由。没这张卡 = false */
  denyToolCall: (toolCallId: string, reason?: string) => boolean
  /** 网关送话进来（§5.4 send）：主任务 resume+send、任务 resume+tasks.send。
   *  返回 null = 已入队/开轮；字符串 = 拒绝原因（给手机回话用） */
  gatewaySend: (owner: string, text: string) => string | null
  /** 网关急停（§5.4 stop）：owner='' 停主任务（同面板停止按钮），否则停该任务 */
  stopOwner: (owner: string) => boolean
  /**
   * 挂起中的审批数。路由层用它给后台文件夹的标签点角标——卡片本身不跨
   * 标签显示（怕人在没有对话上下文时误批），但「那边有事等着」要能看见
   */
  pendingApprovals: () => number
  /**
   * **面板**关了（onDidDispose）。跟 dispose（扩展停用）语义不同：
   * - 跑着的轮**不打断**——用户意图是「不看了」，不是「别写了」。模型正
   *   在改文件时拦腰斩断比让它写完糟。跑完自动落盘、释放锁
   * - 空闲就立刻释放（文件锁），CLI 随时能启动
   */
  detach: () => void
  /** settings.json 变更：重建 session 重读配置。跑着/挂着审批时约到轮结束 */
  requestReload: () => void
  /** 分身任务面板要基线（attach 已含；此口留给路由层切回时直调） */
  rehydrateTasks: () => void
  /** agent 派任务（$SIMPLE_CODE_TASK → task-bridge.ts，task-trunk 规则 11）。
   *  owner = 派它的会话，登记为回调对象；model = --model 原文（规则 14，只认
   *  taskModels 里的，省略 = 配置默认） */
  dispatchFromAgent: (req: {
    brief: string
    owner: string
    model?: string
    lean?: boolean
    goal?: true
    origin?: string
  }) => Promise<TaskDispatchResponse>
  /** 网关（重）连上：补发跨项目任务未送达的回执（M2） */
  resendXResults: () => void
  /** bin --models：本目录配置里的 taskModels 与配置默认模型（规则 14） */
  taskModels: () => Promise<TaskModelsResponse>
  /** task_send（loop-interrupt.md 实现项 2）：发消息（跑着=插话，停着=点火唤醒）。
   *  返回 null = 成功；字符串 = 给 agent 的拒绝原因（如任务不存在） */
  taskSendFromAgent: (task: string, text: string) => string | null
  /** task_send 不带参数：列任务（agent 的任务视野） */
  taskSendList: () => TaskSendListEntry[]
  /** task_send --close（2026-12-11 拍板）：派单方关
   *  自己派出的任务。判据同步拒绝；通过后等 close 排完摘要才返回。返回
   *  null = 关上了；字符串 = 拒绝原因 */
  taskCloseFromAgent: (task: string, owner: string) => Promise<string | null>
  /** 跨项目续派（12-12 拍板）：网关 xsend 转来——助手目录给自己的任务发消息。
   *  manifest.origin 校验在任务中心（tasks.sendByOrigin）。返回同 taskSendFromAgent */
  taskSendByOrigin: (task: string, text: string, originFolder: string) => string | null
  /** 跨项目关闭（12-12 拍板）：网关 xclose 转来——关助手自己派出的跨项目任务。
   *  返回同 taskCloseFromAgent：null = 关上了；close 异步等完成再回 */
  taskCloseByOrigin: (task: string, originFolder: string) => Promise<string | null>
  /** 闹钟唤醒的定向投递（wake-center → 同一条 send 路）：owner='' 主任务
   *  点火；task-xx 找 manifest.owner 匹配的任务投递。任务已关 = 静默作废
   *  （闹钟的持久层只管定时器，不救已关闭的任务） */
  wakeFire: (owner: string, text: string) => void
  /**
   * 扩展停用。中断正在跑的 loop 并关 session——进程都要没了，没有
   * 「跑完再说」的余地
   */
  dispose: () => void
}

/** 历史分页一页多少条。50 条 ≈ 两三屏，够了；太大则一次 DOM 里塞太多块 */
const HISTORY_PAGE = 50

export function createBridge(deps: BridgeDeps): Bridge {
  /**
   * webview 报告自己挂载好了没有。
   *
   * **在此之前推的消息全部丢弃，不是缓存。** 因为在 ready 之前根本不该有
   * 消息可推——我们不在激活时推任何东西，第一条消息必然是用户点了发送之后
   * 产生的，那时 webview 早就 ready 了。留这个标志是为了兜住「用户在 webview
   * 挂载完成前就触发了什么」的意外，让它安静地不发，而不是发到黑洞里。
   */
  let ready = false
  let running = false
  /** 桌面机器人用：本轮开始时刻、上一轮的结局、本轮是否被用户停止（§5.3） */
  let currentTurnStartedAt: number | null = null
  let lastTurn: TurnEnd | null = null
  let stopRequested = false
  /** 拿 session 的那个 promise。同一个面板只建一次，重复点发送不会建两个 */
  let pending: Promise<Session> | null = null
  /**
   * 空闲摘要的驱动（design.md §9.7）。session 建起来的时候一起建——
   * 它读的是 session 的配置。
   *
   * **这里曾经是整个记忆系统在扩展里失效的一环**：摘要在 CLI 里挂在
   * REPL 的空闲定时器上，扩展没有这条线，summaries 表永远是空的，
   * 卸载全部退化成「头部+路径」。现在 arm/disarm 的含义是「一轮跑完了
   * 用户还没发下一条」：send 开头 disarm（用户动手了），收尾 arm（开始
   * 等下一条）。用户敲字期间没有到宿主的信号，定时器照跑——和 CLI 一致
   */
  let idle: ReturnType<typeof watchIdle> | null = null
  /**
   * 当前模型和可选项。**session 建起来才知道**——配置是惰性加载的
   * （getSession），面板刚打开时是 null / 空。不猜默认值（CLAUDE.md §1.2）
   */
  let current: ModelRef | null = null
  let models: ModelRef[] = []
  /**
   * 推理深度的显示状态。**从 session 读，不自己记**——换模型时 core 会清掉
   * 覆盖，自己记一份就跟它分叉了（Session.effortState 的注释）
   */
  let effort: Effort | null = null
  let effortOverridden = false
  /** 当前预设与当前模型可选的预设名（t885）。同 effort，权威在 core：
   * 换模型时 core 自己会清掉预设，UI 各记一份就会分叉 */
  let preset: string | undefined
  let presets: string[] = []
  /** 「+ 任务」新任务状态的控件初值（task-draft.ts），与 models 同时生成一次 */
  let taskDraft: TaskDraftDefaults | null = null
  let imagesEnabled = false
  /** 当前模型的上下文窗口。底栏的环形水位要拿它当分母——页脚那个
   *  「上下文 X」本来就按窗口报，两处口径必须一样 */
  let contextWindow = 0
  /** 当前模型的缓存寿命（cacheTtlMs），底栏「缓存 N 分」的满值分母 */
  let cacheTtlMs = 0
  /** markResponded 的镜像：每次 step_finish 刷新。state/hydrate 带给
   *  webview 画倒计时，null = 本会话还没响应过（不显示） */
  let lastResponseAt: number | null = null
  /**
   * 面板还开着吗。关了之后事件照收（跑着的轮不打断）、post 进黑洞，
   * 跑完再释放。**重开面板把它翻回 true**——事件循环一直在 bridge 里，
   * 这是「面板关了再开能看到全部内容」的根
   */
  let _attached = false
  /** 面板关了且轮在跑：这轮结束就关 session（释放文件锁） */
  let releaseAfterTurn = false
  /** settings.json 变更请求重载：与 releaseAfterTurn 分开记——面板切走再切回
   * 会作废 releaseAfterTurn（detach 语义是「不看了」），但 reload 不能跟着丢，
   * 否则 watcher 只触发一次，这次丢了配置永远不刷新 */
  let reloadPending = false

  // ── 审批中枢（approval.md §4.2）───────────────────────────────
  // 值守态是宿主状态：session 创建时把下面的 requestApproval 闭包注
  // 进去，之后切值守只改这个变量——core、判定器、协议都不用知道
  // 值守三态（2026-11-04 拍板）：attended 弹卡等人 / unattended ask 一律
  // 按超时拒 / off 触发即放行。初值从持久化读回（面板 Memento）
  let attendance: Attendance = deps.attendanceStore?.get(`folder:${deps.folder}`) ?? 'attended'
  // 历史摘要开关（folder 级，settings.json 持久化——与审批不同：摘要档位
  // 是观察实验的偏好，跨重启要记得；refresh 只在模型变更时跑，所以单独
  // 在 warmUp 的 session 建好后从 config 读一次初值）
  let summaryInContext = true
  let approvalSeq = 0
  const pendingApprovals = new Map<
    number,
    {
      /** 卡片留底：多根切回时 attach 重推 pending 的卡（webview 是无状态
       *  投影，切走即清，不重推的话后台目录的卡永远看不见） */
      card: ApprovalRequest
      resolve: (r: 'allow' | 'always' | 'deny' | 'timeout' | { deny: string }) => void
    }
  >()
  /** 挂机等不到人：宁可让模型把「审批超时」带回来，也不放行不确定的命令。
   *  到点 resolve 'timeout'（不是 'deny'）：bash 工具据此告诉模型「没人处理」 */
  const APPROVAL_TIMEOUT_MS = 5 * 60_000
  // fallback 要返回真 cancel——as 骗类型的话，答复路径调 cancel() 会当场
  // 拿 NodeJS.Timeout 当函数调（真事，测试抓的）
  const setTimer: SetTimer =
    deps.setTimer ??
    ((ms, fn) => {
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    })

  const finishApproval = (
    id: number,
    r: 'allow' | 'always' | 'deny' | 'timeout' | { deny: string },
  ): void => {
    const entry = pendingApprovals.get(id)
    if (!entry) return
    pendingApprovals.delete(id)
    logRun({
      ev: 'approval_result',
      folder: deps.folder,
      id,
      toolCallId: entry.card.toolCallId,
      ...(entry.card.task !== undefined ? { task: entry.card.task } : {}),
      decision: typeof r === 'string' ? r : `deny:${r.deny}`,
    })
    post({ type: 'approval_closed', id })
    entry.resolve(r)
    // 角标要跟着灭：超时 deny 也走这里，不通知的话后台标签会一直亮着
    deps.onTurnEnd?.()
  }

  // 载荷类型走 core 的 ApprovalAsk（2026-11-05 收敛：四处各写一份漏改过）
  const requestApproval = (
    q: ApprovalAsk,
  ): Promise<'allow' | 'always' | 'deny' | 'timeout' | { deny: string }> => {
    // 分支的卡按分支自己的开关判（2026-09-22 拍板）；主干/缺省走 folder 级
    const mode = q.task !== undefined ? tasks.attendanceOf(q.task) : attendance
    if (mode === 'off') return Promise.resolve('allow')
    // 无人值守（2026-11-04 拍板）：ask 一律立即按无人处理拒——复用 timeout
    // 语义，模型读到的是「当前无人处理审批，不是用户拒绝」，不会误读成
    // 用户否定
    if (mode === 'unattended') return Promise.resolve('timeout')
    const id = ++approvalSeq
    logRun({
      ev: 'approval_ask',
      folder: deps.folder,
      id,
      toolCallId: q.toolCallId,
      ...(q.task !== undefined ? { task: q.task } : {}),
      category: q.category,
      command: q.command.slice(0, 300),
      // reason 是「为什么弹」的人话（要触碰隐藏路径：X / 命令含 eval…）。
      // 2026-10-16 审批审计发现只记 category 没记 reason，误弹归因只能靠猜
      reason: q.reason.slice(0, 200),
    })
    const card: ApprovalRequest = {
      type: 'approval_request',
      expiresAt: Date.now() + APPROVAL_TIMEOUT_MS,
      id,
      command: q.command,
      toolCallId: q.toolCallId,
      category: q.category,
      detail: q.detail,
      reason: q.reason,
      ...(q.parts ? { parts: q.parts } : {}),
      ...(q.always ? { always: q.always } : {}),
      ...(q.task !== undefined ? { task: q.task } : {}),
    }
    post(card)
    return new Promise((resolve) => {
      const cancel = setTimer(APPROVAL_TIMEOUT_MS, () => finishApproval(id, 'timeout'))
      pendingApprovals.set(id, {
        card,
        resolve: (r) => {
          cancel()
          resolve(r)
        },
      })
      // 后台文件夹的卡不弹到当前界面，角标是唯一的可见信号——挂上就通知。
      // **必须在 set 之后**：router 的 onTurnEnd 即 postFolders，同步读
      // pendingApprovals()；先通知会读到旧数，角标要等下一次别的重推才亮（9-30 修）
      deps.onTurnEnd?.()
    })
  }

  // ── 历史镜像 ──────────────────────────────────────────────────
  // 面板重开时 webview 是一张白纸，要把「上次看到哪」补给它。webview 的
  // ChatView 是纯函数 reduce 出来的（events.ts 不碰 DOM），宿主跑同一个
  // reducer 就能维护镜像，不需要 webview 活着。
  //
  // 镜像 = 基线（上次 turn 定稿的条目）+ 重放（本轮的事件）。基线只在
  // session 新建时捕获一次——**mid-turn 读 session.messages() 会读到本轮
  // 已完成的 step（step_finish 即 persist），跟重放重叠**，每 attach 一次
  // 就多一份。turn 结束时折叠（fold）进基线，重放清零——只存一轮的量，
  // 面板开一天也不会攒出无界内存
  let baseItems: ChatItem[] = []
  /** baseItems 对应的分页起点（historyRowsWindowed 的 floor）：键序在它之下
   *  的归分页。随 fold 前移 */
  let baseFloor: number | null = null
  /** webview 手里那份底稿的分页起点——最近一次推 hydrate 时的 baseFloor。
   *  **不能用 baseFloor**：轮末 fold 只换宿主的 baseItems、不推 hydrate，
   *  webview 还是旧底稿 + 增量事件；按新起点翻页，旧起点到新起点之间那段
   *  会被再翻一遍，界面重复 */
  let postedFloor: number | null = null
  /** 最近一次真正投达 webview 的主基线世代号（与 postedFloor 同拍推进） */
  let hydrateEpoch = 0
  /** 事件 + 到达宿主的墙钟。重放把钟一起带走（reduce 纯化），mirrorItems
   *  幂等——切回时 hydrate 出来的秒表是真实起点，不再被重放时刻的假钟顶掉 */
  let replay: Array<{ ev: AgentEvent; at: number }> = []
  /** 最后一次 step_finish 报的水位/用量。fold 清空 replay 后仍要活着——
   *  切回时（轮已结束）镜像的这两个值从这里取，否则底栏水位清零 */
  let lastContextTokens = 0
  let lastTiming: ChatView['lastTiming'] = null
  /**
   * 上一轮的页脚（模型/结束时刻/耗时/累计用量）。页脚字段只存在于 webview
   * 的 view 里，hydrateItems 重建不出来——fold 重读 messages() 和 warmUp
   * 的基线重捕都会把它冲掉，所以 fold 时记在这里，两处补回。**只覆盖最近
   * 一轮**：更早轮次的页脚要靠 turns 落盘恢复，那是另一个缺口（现状：重启
   * 面板后历史轮本来就没有页脚，切回对齐这个语义）
   */
  let lastFooter: {
    model: string | null
    finishedAt: number
    elapsedMs: number
    usage: TurnUsage | null
  } | null = null
  const withFooter = (items: ChatItem[]): ChatItem[] => {
    if (!lastFooter) return items
    const at = items.findLastIndex((i) => i.kind === 'assistant')
    if (at === -1) return items
    const next = [...items]
    next[at] = { ...(next[at] as Extract<ChatItem, { kind: 'assistant' }>), ...lastFooter }
    return next
  }
  /**
   * 当前轮的用户气泡。**user 消息是 App 本地 append 的，不在事件流里**——
   * 镜像不补它的话，跑着的时候重开面板会看到一段没有问题的回答。
   * 插话不在这里，在 queuedUsers（曾经同放一个单数槽位，插话把第一条
   * 顶掉——轮内切走再切回，第一条 user 气泡"被改写"成插话内容，某项目
   * turn-822 实测）。fold 时随重放一起收编进基线后清空。每条记下进来时
   * 重放的长度（pos），镜像按它插回重放
   */
  let pendingUsers: Array<{ item: ChatItem; pos: number }> = []
  /**
   * 跑着时的插话，镜像里先放 ChatView.queued，重放到 core 的 `input_delivered`
   * 时 reduce 摆进 items——和实时视图同位置（2026-10-31 真机：按回车时的位置
   * 插的话，回答流式中插话会排到这一步回答前面，reload 后又在回答后面）
   */
  let queuedUsers: ChatView['queued'] = []

  const mirrorView = (): ChatView => {
    const view = {
      ...emptyView(),
      items: [...baseItems],
      // 基线里的历史不算当前 step——重放里每个 step_finish 会把起点推到那时的末尾
      stepStart: baseItems.length,
      contextTokens: lastContextTokens,
      lastTiming,
      queued: [...queuedUsers],
    }
    return replayWithUsers(view, replay, pendingUsers)
  }

  /**
   * turn 定稿：**基线直接重读 `session.messages()`**，不折叠重放。两个理由：
   * 1. user 气泡只在内存历史里（App 本地 append 的，事件流看不见），
   *    重放路线必须额外补 pendingUser，而重读天然就有
   * 2. 中断/报错路径下重放跟实际落盘的历史可能有出入（normalize 补的
   *    占位、删的孤儿），messages() 就是事实
   *
   * 时序前提：core 的 persist 挂在事件流的 finally 里，bridge 的 for-await
   * 退出时它已经跑完——这里读到的一定是定稿后的
   */
  // fold 分段观测（2026-11-09 巡检：大库中位 ~1s 未定位）：闭包层持有，
  // fold 赋值、轮末 logRun 读
  let foldDbMs = 0
  let foldHydrateMs = 0

  const fold = (session: Session): void => {
    // historyRows：行带 turnId/meta/elapsedMs，基线里每轮尾部 assistant
    // 自带页脚（当时的模型·耗时，落盘事实）。messages() 不带——live 轮的
    // 页脚只有 lastFooter 一条内存路，重启就丢
    // 窗口版（2026-11-06 拍板）：全量恢复在 379MB 库上冷读 ~650ms/轮、
    // 且九成行在可视区外。底稿只装最近 FOLD_RECENT_STEPS 个 step，窗口外
    // 的往上翻页取（2026-11-10 起含 live 行，见 historyRowsWindowed）
    // fold 分段观测（2026-11-09 巡检：大库中位 ~1s 未定位）：db=窗口恢复
    // （withTurns/historyOriginals/turnsInfo 全在里面），hydrate=装配
    {
      const t0 = performance.now()
      const { rows, floor } = session.historyRowsWindowed(FOLD_RECENT_STEPS)
      const t1 = performance.now()
      baseItems = hydrateItems(rows)
      baseFloor = floor
      const t2 = performance.now()
      foldDbMs = Math.round(t1 - t0)
      foldHydrateMs = Math.round(t2 - t1)
    }
    // 错误轮的占位（2026-11-06 三缺口之二）：error notice 只在 webview
    // 内存里，reload 即丢——用户回看时那轮像正常结束。end_state 已落库
    // （turn-resume 判据在用），这里补读 error_message 拼一条 notice。
    // 续写后 end_state 变 done，lastTurnError 返回 null，提示自动消失
    const lastError = session.lastTurnError()
    if (lastError !== null) {
      baseItems = [
        ...baseItems,
        {
          kind: 'notice',
          text:
            lastError.message === ''
              ? '上一轮因错误中断。'
              : `上一轮因错误中断：${lastError.message}`,
          resumable: true,
        },
      ]
    }
    replay = []
    pendingUsers = []
    queuedUsers = []
    // fold 本身就是一次基线同步：标记置上，warmUp 不再重读（重读也不重叠
    // ——replay 已清零——但没必要，messages() 全量读一次是有代价的）
    baselineSynced = true
  }

  const post = (msg: ToWebview): void => {
    if (!ready) return
    deps.post(msg)
  }

  // ── 任务中心（task-v3）──────────────────────────────────────
  // 审批中枢在上面刚定义好——任务中心的 labeled 审批闭包引用它
  const postMainHydrate = (): void => {
    const mirror = mirrorView()
    if (ready) {
      postedFloor = baseFloor
      hydrateEpoch++
    }
    post({
      type: 'hydrate',
      epoch: hydrateEpoch,
      items: mirror.items,
      contextTokens: mirror.contextTokens,
      ...(mirror.lastTiming ? { lastTiming: mirror.lastTiming } : {}),
      ...(mirror.queued.length > 0 ? { queued: mirror.queued } : {}),
      stepStart: mirror.stepStart,
      // 倒计时起点随基线恢复：重载/切回时 webview 的 anchor 会被整体
      // 替换掉（hydrate 重建 view），不带的话切回后倒计时消失到下一次
      // state 推送为止
      ...(lastResponseAt !== null ? { cacheAnchorAt: lastResponseAt } : {}),
    })
  }

  /**
   * 主任务取走投给它的任务回调（task-trunk 规则 12）并重推视图——回调是插进
   * 历史的一条消息，基线重读即可显示。在跑 = loop 下一个请求前自己取（带
   * task_result 事件），轮后 send 的 finally 再兜一次；没有 session = 信箱等着
   */
  const absorbMain = (session: Session): void => {
    if (running || session.takeTaskResults() === 0) return
    fold(session)
    baseItems = withFooter(baseItems)
    postMainHydrate()
  }
  // 助手目录（M3 §5.3）：反思任务书路由 + 台账增量触发。缺省 false，
  // 三处接线（自动/手动/收尾）统一走它
  const isAssistant = deps.isAssistant === true
  /** 手动反思的触发原因尾行（reflect_start 按钮 / reflect_reopen 重开）：
   *  编码项目原句零改动；助手目录对齐其任务书分流措辞 */
  const manualTail = (src: string): string => {
    if (!isAssistant) return `本轮触发原因：手动（${src}）——跑全套：轻扫、词条、索引超 80% 才压缩。`
    // 必须在 recordReflectStart 写新 startInboxLines 之前读出上次完成行号
    const from = (readReflectMarks(deps.folder).finishInboxLines ?? 0) + 1
    const total = countInboxLines(deps.folder)
    return `本轮触发原因：手动（${src}）——跑全套：整理项目全景与高频对接人协作档案（inbox.jsonl 第 ${from} 行起，共 ${total} 条）、索引超 80% 顺手压缩。`
  }
  // 自动反思（reflect-auto.ts）：主任务与其他任务开轮都查门槛，两个 session
  // 工厂传同一对回调（开轮 onTurnStart + 索引渲染完 onIndexRendered——
  // bootstrap 与开轮同秒时开轮那次读不到文件，补查见 session.ts 注释）。
  // autoReflect 要 tasks、在它后面建；回调到开轮才调用，那时早已建好
  const onTurnStart: NonNullable<SessionOptions['onTurnStart']> = () => autoReflect()
  const tasks = createTaskCenter({
    folder: deps.folder,
    post: (msg) => {
      if (!ready) return false
      deps.post(msg)
      return true
    },
    session: (manifest, approve) => deps.taskSession(manifest, approve, onTurnStart, autoReflect),
    requestApproval,
    // 任务级历史摘要开关的持久化（Memento，键 = owner）与默认值兜底
    ...(deps.summaryStore !== undefined ? { summaryStore: deps.summaryStore } : {}),
    defaultSummaryInContext: () => summaryInContext,
    pokeMain: () => {
      // 任务事件点火（docs/loop-interrupt.md 实现项 1，2026-11-02）：
      // 主任务停着时，回调到达即唤醒——开一个新 turn 处理它。走 send 同
      // 一条路（插话/页脚/事件流/收尾全复用）；回调本体由 core send 入口的
      // takeTaskResults 吸收，排在这条点火消息之前，〔task〕前缀表明身份
      // （非人类输入）。session 还没建（reload 后没说过话）send 也会惰性
      // 建出来。轮跑着时投来的回调仍走轮末 absorbMain（插话语义），不变
      if (running) return
      void send('〔task〕子任务回调到达').catch(() => {})
    },
    ...(deps.choiceStore !== undefined ? { choiceStore: deps.choiceStore } : {}),
    ...(deps.attendanceStore !== undefined ? { attendanceStore: deps.attendanceStore } : {}),
    ...(deps.xtaskPost !== undefined ? { xtaskPost: deps.xtaskPost } : {}),
    ...(deps.setTimer !== undefined ? { setTimer: deps.setTimer } : {}),
    // 排队发送（下面的 turnQueue）：任务的轮末与关闭。回调到时早已建好
    turnEnded: (owner, end) => turnQueue.turnEnded(owner, end),
    // event 下线（2026-12-08）：反思收尾改产品侧记录——轮正常结束把最后的
    // 回答文本交给 reflect-auto 写 reflect.json（lastFinish/lastTheme）。
    // 只认「反思」任务（同名闸保证唯一），别的任务一律不记
    taskRoundDone: (task, lastText) => {
      if (task !== REFLECT_NAME) return
      recordReflectFinish(
        deps.folder,
        lastText,
        isAssistant ? countInboxLines(deps.folder) : undefined,
      )
    },
    closed: (owner) => turnQueue.drop(owner),
  })
  const autoReflect = createAutoReflect({ folder: deps.folder, tasks, isAssistant })
  /**
   * 排队发送（turn-queue.ts，docs/proposals/queued-sends.md）：Ctrl+Enter 的
   * 消息，目标这一轮正常结束就发队首。发出走现有路径（主任务 send / 任务
   * tasks.send），发完补推一次基线让这条用户消息即刻上屏——它不是 webview
   * 发的，webview 没有本地乐观气泡；基线由宿主镜像出，位置就是它真正进
   * 历史的位置（空闲才发 = 末尾）
   */
  const turnQueue = createTurnQueue({
    busy: (owner) => (owner === '' ? running : tasks.busyOf(owner)),
    dispatch: (owner, item) => {
      if (owner === '') {
        void send(item.text, item.images).catch(() => {})
        postMainHydrate()
        return
      }
      const name = tasks.nameOfOwner(owner)
      if (name === null) return
      const error = tasks.send(name, item.text, item.images)
      if (error !== null) post({ type: 'fatal', message: error })
      else tasks.open(name)
    },
    changed: () => postTurnQueue(),
  })
  const postTurnQueue = (): void =>
    post({ type: 'turnQueue', ...turnQueue.view(tasks.nameOfOwner) })
  /** 派活（task-trunk 规则 7）：不等主任务静止。from = 在哪个任务里开的（webview
   *  当前 tab；省略 = 主任务），登记为父任务，派出那一轮结束回调给它（规则 12） */
  const dispatchTask = (brief: string, from?: string): void => {
    void tasks.dispatch(brief, tasks.ownerOf(from)).then((error) => {
      if (error !== null) post({ type: 'fatal', message: error })
    })
  }

  /** 关闭任务：不碰对话的 session——段合回后对话下一轮切段、在压缩点
   *  拉它的摘要。失败提示走 fatal，任务保留可重试 */
  const doCloseTask = async (name: string): Promise<void> => {
    const r = await tasks.close(name, 'ui')
    if (!r.ok) post({ type: 'fatal', message: r.error ?? '关闭失败' })
  }
  let closing: Promise<void> | null = null

  /** 停主任务（面板停止按钮 / 网关 stop 的同一条路）：审批等待一并按
   *  拒绝收场——用户点停止时不想让任何东西挂着。session 还没建是空操作 */
  const stopMain = (): void => {
    if (running) stopRequested = true
    for (const id of pendingApprovals.keys()) finishApproval(id, 'deny')
    void pending?.then((s) => s.interrupt('stop'))
  }

  const getSession = (): Promise<Session> => {
    // **失败不留在缓存里**（t886）：settings.json 写坏时 loadConfig 抛异常，
    // 而 pending ??= 缓存的是 Promise 本身——rejected 的那个会一直被返回，
    // 用户把配置改回去也救不回来，只能 Reload Window。清掉就能让下一次
    // 交互（发消息、切模型、切档位）自动重试：配置写坏是必然会发生的，
    // 改回去就该能自己爬起来，而不是加一层「不让它坏」的机制
    if (pending === null) {
      const mine: Promise<Session> = (closing ?? Promise.resolve())
        .then(() => deps.session(requestApproval, onTurnStart, autoReflect))
        .catch((error: unknown) => {
          // 只清自己那一份：失败的 catch 可能排在 closeSession + 重建之后，
          // 无条件 pending = null 会把刚建好的新 session 误清（实测会）
          if (pending === mine) pending = null
          throw error
        })
      pending = mine
    }
    return pending
  }

  /** 模型相关的显示状态一把全刷。分开刷早晚漏一个，现象是界面停在上一个模型 */
  const refresh = (session: Session): void => {
    current = readModel(session)
    const state = session.effortState()
    effort = state.effort
    effortOverridden = state.overridden
    const ps = session.presetState()
    preset = ps.current
    presets = ps.available
    // 直收图，或走 visionRelay 转述——core send 门控的同款判据（两条
    // 拦截口径不一致的话，UI 放行的图在 core 被拒、或反过来）
    imagesEnabled = session.config.model.capabilities.images || session.config.vision !== null
    contextWindow = session.config.model.contextWindow
    // 倒计时两个字段：TTL 跟模型走；起点从 session 恢复（getter 读的
    // 就是 markResponded 在维护的那个闭包变量）
    cacheTtlMs = session.config.model.cacheTtlMs
    lastResponseAt = session.lastResponseAt()
    // ?? true：真实 config 有 zod 默认值，fake session / 缺省场景回 true
    summaryInContext = session.config.config.memory?.summaryInContext ?? true
  }

  /**
   * 第一次真正拿到 session 时：挂空闲驱动、记下模型清单、**恢复上次的选择**。
   *
   * 恢复失败**不能让整个面板起不来**：用户可能在两次会话之间把那个模型从
   * settings.json 里删了，此时 setModel 抛异常（core 不回退默认，§1.2）。
   * 那是完全合理的状态，不该表现成「面板打不开」——落回配置里的模型，
   * 把原因说给用户听。**这条不报错就是静默用错模型**
   */
  const onSessionReady = (session: Session): void => {
    idle ??= watchIdle(session, deps.setTimer)
    // models / taskDraft **每次 session 建好都重算**（2026-11-17 改）：设置页
    // 写回 → watcher 关 session → 下次交互重建，配置里的模型清单已经变了，
    // 沿用旧清单的话模型下拉永远缺新加的那个。重算很便宜（一次 flatMap），
    // saved 恢复照样在其后跑（setModel 同模型早退，幂等）
    models = listModels(session.config.config)
    taskDraft = draftDefaults(session.config, session.defaultModel, models)
    const saved = deps.savedChoice()
    if (saved) {
      try {
        session.setModel(saved)
        // **必须在 setModel 之后**：setModel 会清掉 effort 覆盖，
        // 反过来的话恢复出来的档位当场被清掉，而且没有
        // 任何迹象——存了、也「恢复」了，就是没生效
        if (saved.effort !== undefined) session.setEffort(saved.effort)
      } catch (error) {
        // 清掉失效的持久化选择——不清的话每次启动都恢复失败、这条提示
        // 每次都弹（配置里改个模型名就能复现），「提醒一次」变成「永远在」
        deps.clearChoice?.()
        post({
          type: 'fatal',
          message: `上次选的模型 ${saved.provider}/${saved.model} 用不了（已清除记录，此提醒只出现一次），已回到配置里的模型：${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      }
    }
    refresh(session)
  }

  /** footerPush：这次 state 带 footer（只有 turn 收口那次用，见 protocol 注释） */
  const pushState = (footerPush = false): void =>
    post({
      type: 'state',
      running,
      ...(footerPush && lastFooter !== null ? { footer: lastFooter } : {}),
      folder: deps.folder,
      current,
      models,
      effort,
      effortOverridden,
      // 条件展开：tsconfig 开了 exactOptionalPropertyTypes，可选字段不收
      // 显式 undefined（与 footer 同款写法）
      ...(preset === undefined ? {} : { preset }),
      presets,
      attendance,
      summaryInContext,
      imagesEnabled,
      contextWindow,
      cacheTtlMs,
      lastResponseAt,
      ...(taskDraft === null ? {} : { taskDraft }),
    })

  /**
   * 建 session（或复用活着的），把基线和模型清单补给 webview。
   *
   * 基线**只在 session 新建后捕获一次**（baselineSynced=false 时）——复用
   * 活 session 的重连不捕获：那正是轮还在跑的情形，messages() 读到的
   * 本轮已完成 step 已在重放里，再捕获就重一份。跑完的 fold 会把重放
   * 折进基线，基线从此一直新鲜
   */
  let baselineSynced = false
  const warmUp = async (): Promise<void> => {
    try {
      // 基线先推、session 惰性建（2026-11-02 切目录卡顿排查后重排）：
      // 切回时 UI 亮起不等 session 重建（观测 getSession+读库 ~1.2s）。
      // **replay 非空时禁止重捕**：mid-turn 读 messages() 会读到本轮已完成
      // 的 step（step_finish 即 persist），跟重放重叠——单 webview 时代只在
      // 「关面板立刻重开」撞上；多根切换后成了常态：切走 → 空闲释放 session
      // （baselineSynced 置 false）→ 后台轮还在跑 → 切回 → 重捕+重放各一份。
      // 现象是界面上「N 个操作」折叠组双份、同 id 两条 key 冲突一条点不开
      if (!baselineSynced && replay.length === 0) {
        if (baseItems.length === 0) {
          // 首次（新 bridge）：基线必须读库。historyRows 的原图先换缩略图
          // 再进 hydrate（fold 那处是同步上下文，保持原样直传——原图行
          // hydrateItems 端会窄化掉不显示）
          const t1 = performance.now()
          const session = await getSession()
          const tGet = performance.now()
          onSessionReady(session)
          // 底栏水位的冷启动恢复（2026-11-03）：lastContextTokens 是内存
          // 变量，exthost 重启归零——但上一轮的账在 regions.jsonl 尾行
          // （core 建会话恢复 tokenRatio 用的同一行）。恢复成估算口径，
          // 与 step_finish 的 contextTokens（「下一轮要发多少」）一致
          if (lastContextTokens === 0) {
            const tail = lastRegionLine(session.memoryRoot, session.owner)
            if (tail) lastContextTokens = regionsEstimate(tail)
          }
          // 冷启动也走窗口版（2026-11-10）：全量底稿在 live 集合不连续时
          // 错位——整轮卸载的 turn 夹在 live 中间，分页却整页插到底稿顶上
          const { rows, floor } = session.historyRowsWindowed(FOLD_RECENT_STEPS)
          baseFloor = floor
          const tRows = performance.now()
          const hydrated = await toHydrateRows(rows)
          const tThumb = performance.now()
          baseItems = hydrateItems(hydrated)
          // 基线行自带历史页脚（historyRows）；本会话刚跑完的最近一轮
          // elapsed 可能还没落盘（收尾写在 turn 定稿），lastFooter 兜底补回
          baseItems = withFooter(baseItems)
          logRun({
            ev: 'session_open',
            folder: deps.folder,
            warm: 'cold',
            getSessionMs: Math.round(tGet - t1),
            historyRowsMs: Math.round(tRows - tGet),
            thumbMs: Math.round(tThumb - tRows),
            hydrateMs: Math.round(performance.now() - tThumb),
            rows: rows.length,
            items: baseItems.length,
          })
        } else {
          // 切回（空闲释放过 session）：内存基线还在——fold 每 turn 定稿
          // 都刷新，释放 session 不改历史，全量重读是纯浪费（观测：
          // 863 行读库+建 session ~1.2s，切回全部省掉）
          logRun({
            ev: 'session_open',
            folder: deps.folder,
            warm: 'memory',
            items: baseItems.length,
          })
        }
        baselineSynced = true
      } else {
        // 复用活 session 的重连（轮在跑）或基线本就同步过：不重捕
        logRun({ ev: 'session_open', folder: deps.folder, warm: 'live' })
      }
      postMainHydrate()
      // 切回补推（webview 是无状态投影，切走即清空）：后台进程清单 + 还在
      // 等答复的审批卡。不补的话前者永远空、后者只能等 5 分钟超时 deny
      for (const [, { card }] of pendingApprovals) post(card)
      pushState()
      // session 惰性建（首次路径复用同一个 pending Promise，无额外开销）：
      // 模型恢复 + 后台进程清单要 session，建好后补推——晚一秒无感
      const session = await getSession()
      onSessionReady(session)
      post({ type: 'bg_processes', items: session.bgSnapshot() })
    } catch (error) {
      // 缺的不是「坏了」是「还没有」：新用户第一次打开面板，红框报错换成
      // 首开表单（设置页 2026-11-17）。别的配置错误（写坏、schema 拒收）
      // 仍走 fatal——那个表单救不了
      if (error instanceof MissingConfigError) {
        post({
          type: 'settings_view',
          view: await readSettingsView(await settingsPath(), assistantPath()),
        })
        return
      }
      post({ type: 'fatal', message: error instanceof Error ? error.message : String(error) })
    }
  }

  /** 设置页实际读写的文件。deps 不传时用全局默认位（与 loadConfig 同回落） */
  const settingsPath = async (): Promise<string> =>
    (await deps.settingsPath?.()) ?? GLOBAL_CONFIG_PATH

  /** 个人助手配置的路径。deps 不传时用 core 默认位（网关读同一份） */
  const assistantPath = (): string => deps.assistantPath?.() ?? ASSISTANT_CONFIG_PATH

  /** 桌面机器人开关状态：mac=false 时也照发（界面据 mac 决定不显示分区） */
  const postRobotState = (): void =>
    post({
      type: 'robot_state',
      mac: deps.robot?.mac ?? false,
      installed: deps.robot?.mac === true && deps.robot.installed(),
      on: deps.robot?.read() ?? true,
    })

  const postSettingsView = (): void => {
    void (async () => {
      post({
        type: 'settings_view',
        view: await readSettingsView(await settingsPath(), assistantPath()),
      })
      postGatewayPush()
      postRobotState()
    })()
  }

  const postGatewayPush = (): void =>
    post({
      type: 'gateway_push',
      on: deps.gatewayPush?.read() ?? null,
      larkCli: deps.gatewayLark?.path() ?? null,
    })

  /** 设置页「settings.json」按钮：只打开，不选中行——设置页的定位是
   *  「看/改」，不是报错定位 */
  const openSettingsFile = async (): Promise<void> => {
    void deps.openFile(await settingsPath())
  }

  /**
   * 设置页写回（2026-11-17）。成功后三件事：
   * 1. 回 settings_result 带新视图；
   * 2. models/current 立即跟着新配置走——模型下拉不用等下一次交互才见新模型
   *    （session 本身仍由 watcher 的 requestReload 关闭、下次用时重建）；
   * 3. pushState 让 webview 收到。
   * 跑着时写回也放行：改的是配置文件，影响的是之后的轮，不打断在跑的
   */
  const writeSettings = async (edit: SettingsEdit): Promise<void> => {
    try {
      const view = await applySettingsEdit(await settingsPath(), edit, assistantPath())
      models = view.models
      // 当前模型被删/配置首建：显示跟随配置默认。仍有效的选择不动——
      // 「这轮想用哪个」是用户的选择，不因为改了配置就丢
      if (
        current === null ||
        !models.some((m) => m.provider === current?.provider && m.model === current?.model)
      ) {
        current = view.defaultRef
        const spec = view.providers
          .find((p) => p.name === view.defaultRef?.provider)
          ?.models.find((m) => m.model === view.defaultRef?.model)
        imagesEnabled = spec?.images ?? false
        contextWindow = spec?.contextWindow ?? 0
      }
      post({ type: 'settings_result', ok: true, view })
      pushState()
    } catch (error) {
      post({
        type: 'settings_result',
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** 关 session 并释放文件锁。幂等：第二次调用 pending 已是 null，什么都不做 */
  const closeSession = (source: 'detach' | 'reload' | 'dispose'): void => {
    baselineSynced = false
    releaseAfterTurn = false
    reloadPending = false
    idle?.disarm()
    idle = null
    const session = pending
    pending = null
    closing = session?.then((s) => s.close(source)) ?? null
  }

  /**
   * 换模型。**跑的时候拒绝。**
   *
   * core 那边跑着切是安全的（当前轮不受影响，下一轮才换）。
   * 我们仍然拒绝，因为**界面骗不起**：选择器一改就显示新模型，而正在流式
   * 输出的那段回答是旧模型说的。等几秒的代价，比让用户以为自己在看新模型的
   * 输出要小。UI 那边同时把选择器禁掉——**这里的判断不能省**，webview 是
   * 不可信面（同 openLink 的理由）
   */
  const switchModel = async (choice: ModelRef): Promise<void> => {
    if (running) return
    try {
      const session = await getSession()
      session.setModel(choice)
      refresh(session)
      // effort 带不带过去，跟着 core 的实际行为走：换模型时 core 清了覆盖，
      // 存过去等于下次启动又套回来；**同模型只换预设时 core 不清**（t885），
      // 这时丢掉 effort 会让「切条线路，档位没了」——refresh 后读回生效值
      // 即可，不用在这里重算一遍谁清谁不清
      const after = session.effortState()
      deps.saveChoice(after.overridden ? { ...choice, effort: after.effort } : choice)
    } catch (error) {
      post({ type: 'fatal', message: error instanceof Error ? error.message : String(error) })
    }
    pushState()
  }

  /** 换推理深度。跑的时候同样拒绝，理由同 switchModel */
  const switchEffort = async (next: Effort | null): Promise<void> => {
    if (running) return
    try {
      const session = await getSession()
      // 配置重载后可能是新 session；先恢复模型/预设，否则切档会把配置模型写回存档。
      onSessionReady(session)
      session.setEffort(next)
      refresh(session)
      if (current) deps.saveChoice(next === null ? current : { ...current, effort: next })
    } catch (error) {
      post({ type: 'fatal', message: error instanceof Error ? error.message : String(error) })
    }
    pushState()
  }

  const send = async (text: string, images?: ImageInput[]): Promise<void> => {
    idle?.disarm() // 用户动手了不算空闲——插话也算动手
    if (running) {
      // 排队插话（t656 翻案）：UI 已放行 running 时输入，这层以前
      // `if (running) return` 把它静默扔掉——用户消息石沉大海（2026-09-17
      // 实测）。core 的 send 在 running 时入队（tasks.push newInput）并
      // 返回空流，工具批次边界插入；镜像补 queuedUsers 让气泡先上屏
      queuedUsers.push({
        kind: 'user',
        text,
        ...(images && images.length > 0 ? { images } : {}),
        interject: true,
      })
      pushState()
      void getSession().then(async (s) => {
        try {
          for await (const _ev of s.send(text, images)) break // 入队即空流
        } catch {
          // 入队路径不该抛；真抛了也不打断当前轮，下轮 UI 重发可见
        }
      })
      return
    }
    // 页脚耗时的起点记在宿主：finishTurn 由 webview 的 state 消息驱动，
    // 切走再切回后 hydrate 重建的行没有它——镜像在 fold 时补（见 finally）
    const turnStartedAt = Date.now()
    // 本轮累计 token 用量：每次 step_finish 相加。收口时以 fold 后基线里
    // 落盘的 turns.usage 为准（续接轮含上一段），这是无库/读不到时的兜底
    let turnUsage: TurnUsage | null = null
    running = true
    // user 气泡进镜像（App 本地 append 的，事件流里没有）。见 pendingUsers 注释
    pendingUsers.push({
      item: { kind: 'user', text, ...(images && images.length > 0 ? { images } : {}) },
      pos: replay.length,
    })
    pushState()
    currentTurnStartedAt = turnStartedAt
    stopRequested = false
    const turn = turnTracker()
    // 状态变了：机器人总览要显示「在跑」，上一轮的完成提醒随新一轮收起
    deps.onTurnEnd?.()
    let session: Session | null = null
    try {
      session = await getSession()
      onSessionReady(session)
      for await (const agentEv of session.send(text, images)) {
        const at = Date.now()
        turn.see(agentEv)
        replay.push({ ev: agentEv, at })
        if (agentEv.type === 'step_finish') {
          lastContextTokens = agentEv.contextTokens
          // 倒计时的实时通道：事件到达时刻与 core markResponded 同毫秒级
          // （它在 yield step_finish 前一行调用）。webview 的 reduce 也用
          // 同一个 at，两边不会漂
          lastResponseAt = at
          lastTiming = {
            ...(lastTiming ?? { ttftMs: 0, totalMs: 0 }),
            inputTokens: agentEv.usage.inputTokens,
            outputTokens: agentEv.usage.outputTokens,
          }
          turnUsage = addTurnUsage(turnUsage, agentEv.usage)
        }
        // 首字/总耗时也要存：只存 step_finish 的话 fold 后切回，底栏显示
        // 「首字 0ms · 总 0ms」（reduce 用 0 垫缺的字段）
        if (agentEv.type === 'request_timing') {
          lastTiming = {
            ...(lastTiming ?? { inputTokens: 0, outputTokens: 0 }),
            ttftMs: agentEv.ttftMs,
            totalMs: agentEv.totalMs,
          }
        }
        // 后台进程快照不走 'agent' 透传：它不是聊天条目，webview 的 reduce
        // 没有它的位置。拆成独立消息，跟 approval_request 一个通道模式
        if (agentEv.type === 'bg_processes') {
          post({ type: 'bg_processes', items: agentEv.items })
          continue
        }
        post({ type: 'agent', event: agentEv, at })
      }
    } catch (error) {
      // core 抛到这里的是「这次根本没跑起来」——配置错、拿不到锁、core 自身
      // 的 bug。**必须接住**：不接的话未捕获的 rejection 会打到扩展宿主，
      // 而我们是进程内跑 core（vscode-impl.md §2.3）
      turn.fail(error instanceof Error ? error.message : String(error))
      post({ type: 'fatal', message: error instanceof Error ? error.message : String(error) })
    } finally {
      // 所有退出路径收口到一个地方（CLAUDE.md §4.5）。散在三个 return 前面
      // 的话，早晚漏一个，现象是停止按钮一直是「运行中」
      running = false
      lastTurn = turn.end(stopRequested)
      // 轮末收尾分段计时（2026-10-31 观测版）：一轮 finish:stop 后 5s 内
      // ≥1s loop_lag 占 5–16%（tool-calls 0–3%），先看卡在哪段再定修不修
      let mark = Date.now()
      const lap = (): number => {
        const now = Date.now()
        const ms = now - mark
        mark = now
        return ms
      }
      let foldMs = 0
      let absorbMs = 0
      if (session) {
        fold(session) // 定稿进基线，重放清零——下次重开从基线起
        foldMs = lap()
        const finishedAt = Date.now()
        const lastAssistant = baseItems.findLast((i) => i.kind === 'assistant')
        const storedUsage =
          lastAssistant?.kind === 'assistant' ? (lastAssistant.usage ?? null) : null
        lastFooter = {
          model: current?.model ?? null,
          finishedAt,
          elapsedMs: finishedAt - turnStartedAt,
          usage: storedUsage ?? turnUsage,
        }
        baseItems = withFooter(baseItems)
        // 轮跑着时投来、最后一个请求之后才到的任务回调：现在插到末尾
        absorbMain(session)
        absorbMs = lap()
      }
      // 收口这次 state 带 footer：宿主账本（send→finally 全程在宿主，不受
      // 面板重开影响）覆盖 webview 本地账本——turnStartedAt 丢了的 webview
      // 靠这个补回耗时，而不是永远显示「无耗时」页脚等下次重开
      pushState(true)
      deps.onTurnEnd?.()
      const notifyMs = lap()
      // 面板已经关了：这就是约定好的「跑完自动释放」。interrupt 路径也
      // 走这里（中断后 loop 收尾同样产出定稿历史）
      if (releaseAfterTurn) closeSession('detach')
      else if (reloadPending) closeSession('reload')
      else idle?.arm() // 一轮结束，从这一刻算空闲
      logRun({
        ev: 'turn_end_host',
        folder: deps.folder,
        foldMs,
        foldDbMs,
        foldHydrateMs,
        items: baseItems.length,
        absorbMs,
        notifyMs,
        tailMs: lap(),
      })
      // 排队发送放最后：发下一条会同步把 running 置回 true，释放/重载得先
      // 做完（关掉的 session 由 getSession 等 closing 收尾后重建，面板关着
      // 也照发——与闹钟、任务回调一致）
      if (lastTurn !== null) turnQueue.turnEnded('', lastTurn.end)
    }
  }

  /** ready 握手与多根切回共用：接上 UI、推状态、把 session 建起来 */
  const attach = (): void => {
    const t0 = performance.now() // 分段计时（切目录卡顿排查），定位后删
    ready = true
    _attached = true
    releaseAfterTurn = false // 接回来了：即使之前约了「跑完释放」也作废
    // 立刻回一次状态。webview 靠这条知道自己连上了
    pushState()
    // 排队快照：webview 是无状态投影（重载/切目录后是空的或别的目录的）
    postTurnQueue()
    // 顺手把 session 建起来，好让模型清单能填进选择器。
    //
    // **这是把「惰性」的边界从「第一次发消息」挪到「打开面板」**，而
    // 惰性当初的理由正是「用户可能根本不打开面板」（BridgeDeps.session
    // 的注释）——打开了面板就不在那个理由的射程内了。副作用是配置写错
    // 会在开面板时就报出来，比憋到第一次发送才报要好
    void warmUp()
    // 任务快照 + 各任务面板基线（切走期间 task_agent 被路由过滤，靠这里补）
    tasks.rehydrate()
    logRun({
      ev: 'session_attach',
      folder: deps.folder,
      attachMs: Math.round(performance.now() - t0),
    })
  }

  return {
    attach,
    isRunning: () => running,
    // 分身是否在跑——router 合并进 folder tab 绿点（2026-09-22 真机反馈：
    // 分支干活时目录名前的绿点不亮）
    anyRunning: () => tasks.anyRunning(),
    robotView: () => ({
      tasks: [
        // 主任务 = 用户直接对话，完成提醒始终面向它
        {
          task: null,
          owner: '',
          running,
          startedAt: currentTurnStartedAt,
          lastTurn,
          lastLine: '',
          userTouched: true,
        },
        ...tasks.robotViews(),
      ],
      approvals: [...pendingApprovals.values()].map((e) => e.card),
    }),
    allowToolCall: (toolCallId) => {
      for (const [id, e] of pendingApprovals) {
        if (e.card.toolCallId !== toolCallId) continue
        finishApproval(id, 'allow')
        return true
      }
      return false
    },
    denyToolCall: (toolCallId, reason) => {
      for (const [id, e] of pendingApprovals) {
        if (e.card.toolCallId !== toolCallId) continue
        finishApproval(id, reason === undefined ? 'deny' : { deny: reason })
        return true
      }
      return false
    },
    gatewaySend: (owner, text) => {
      if (owner === '') {
        // 与面板手打同一条路：算用户手动发话，解除排队暂停（§5.5）
        turnQueue.resume('')
        void send(text).catch(() => {})
        return null
      }
      const name = tasks.nameOfOwner(owner)
      if (name === null) return `电脑上没有这个任务（${owner}）`
      turnQueue.resume(owner)
      return tasks.send(name, text)
    },
    stopOwner: (owner) => {
      if (owner !== '') {
        const name = tasks.nameOfOwner(owner)
        return name !== null && tasks.stop(name)
      }
      stopMain()
      return true
    },
    pendingApprovals: () => pendingApprovals.size,
    rehydrateTasks: () => tasks.rehydrate(),
    dispatchFromAgent: async ({ brief, owner, model, lean, goal, origin }) => {
      // 列表取本目录主任务 session 的配置（热重载跟着走）；配置坏了 getSession
      // 抛，桥回 500 带原因
      const hit =
        model === undefined
          ? undefined
          : pickTaskModel((await getSession()).config.config.taskModels, model)
      if (typeof hit === 'string') return { ok: false, error: hit }
      const choice = hit && {
        provider: hit.provider,
        model: hit.model,
        ...(hit.effort ? { effort: hit.effort } : {}),
      }
      const r = await tasks.dispatchUnique(brief, {
        // origin（跨项目派发，M2）：回执走网关，不登记本地回调对象；
        // 本地派发照旧 owner 即 parent
        ...(origin === undefined ? { parent: owner } : { origin: { folder: origin, owner: '' } }),
        ...(choice ? { choice } : {}),
        ...(lean ? { lean: true } : {}),
        ...(goal ? { goal: true } : {}),
      })
      return 'name' in r ? { ok: true, name: r.name } : { ok: false, error: r.error }
    },
    resendXResults: () => tasks.retryXCallbacks(),
    taskModels: async () => {
      // 默认取建会话时的配置值，不取 config.config.model——主任务切过模型后
      // 那是切换后的，而不写 --model 的任务从配置默认起跑（10-30 真机：报成
      // 某网关模型，任务实际跑另一个模型）
      const s = await getSession()
      const d = s.defaultModel
      return {
        ok: true,
        models: s.config.config.taskModels,
        defaultModel: `${d.provider}/${d.model}`,
      }
    },
    taskSendFromAgent: (task, text) => tasks.send(task, text, undefined, 'agent'),
    taskSendList: () => tasks.listOverview(),
    taskCloseFromAgent: async (task, owner) => {
      const r = await tasks.closeByAgent(task, owner)
      return r.ok ? null : (r.error ?? '关闭失败')
    },
    taskSendByOrigin: (task, text, originFolder) => tasks.sendByOrigin(task, text, originFolder),
    taskCloseByOrigin: async (task, originFolder) => {
      const r = await tasks.closeByOrigin(task, originFolder)
      return r.ok ? null : (r.error ?? '关闭失败')
    },
    wakeFire: (owner, text) => {
      if (owner === '') {
        void send(text).catch(() => {})
        return
      }
      const name = tasks.nameOfOwner(owner)
      if (name === null) return
      tasks.send(name, text)
    },
    handle: (msg) => {
      switch (msg.type) {
        case 'ready':
          attach()
          return
        case 'settings_get':
          postSettingsView()
          return
        case 'settings_openFile':
          void openSettingsFile()
          return
        case 'settings_write':
          void writeSettings(msg.edit)
          return
        case 'gateway_push_set':
          // webview 是不可信面：只认布尔；写完回读一次，开关显示以文件为准
          if (typeof msg.on === 'boolean') deps.gatewayPush?.write(msg.on)
          postGatewayPush()
          return
        case 'robot_toggle': {
          // 转发机器人插件命令（静默）。disable 要等 app 退出（最多 3s），
          // 完成后回读一次再推——期间开关停旧值，不乐观翻转
          if (typeof msg.on === 'boolean')
            void deps.robot?.toggle(msg.on).then(postRobotState, postRobotState)
          return
        }
        case 'robot_install': {
          // 安装走 installRobot（VS Code 自己的 installExtension，错误提示
          // 它已带）。装完重读：installed 变 true，开关接替按钮
          void deps.robot?.install().then(postRobotState, postRobotState)
          return
        }
        case 'gateway_chats': {
          // 加载我的群：宿主跑 lark-cli chat-list，结果回填（失败也回——
          // 按钮不能永远停在「加载中」），check 同款 catch 一层防宿主漏
          void Promise.resolve(deps.assistantChats?.()).then(
            (r) =>
              post({
                type: 'gateway_chats_result',
                chats: r?.chats ?? [],
                error: r === undefined ? '宿主未接群列表加载' : r.error,
              }),
            (error: unknown) =>
              post({ type: 'gateway_chats_result', chats: [], error: String(error) }),
          )
          return
        }
        case 'gateway_check': {
          // 检测按钮：宿主跑 lark-cli 两条命令，结果回填界面。check 自己
          // 不抛（超时兜底在 checkLarkCli 里），但 catch 一层防宿主实现漏
          const larkCli = deps.gatewayLark?.path() ?? null
          void Promise.resolve(deps.gatewayLark?.check()).then(
            (result) =>
              post({
                type: 'gateway_check_result',
                result: result ?? {
                  larkCli: larkCli ?? '',
                  installed: false,
                  error: '宿主未接检测',
                },
              }),
            (error: unknown) =>
              post({
                type: 'gateway_check_result',
                result: { larkCli: larkCli ?? '', installed: false, error: String(error) },
              }),
          )
          return
        }
        case 'send':
          // 用户手动发话：解除排队暂停（闹钟、任务回调直调 send，不经这里，
          // 它们开的轮正常结束不解除——docs/proposals/queued-sends.md）
          turnQueue.resume('')
          void send(msg.text, msg.images)
          return
        case 'setModel':
          // task：改分支 session 的（控件区跟分支走）。models 列表全
          // folder 一份，分支的合法性由同一份配置保证
          if (msg.task !== undefined) void tasks.setModel(msg.task, msg.choice)
          else void switchModel(msg.choice)
          return
        case 'setEffort':
          if (msg.task !== undefined) void tasks.setEffort(msg.task, msg.effort)
          else void switchEffort(msg.effort)
          return
        case 'interrupt':
          // session 还没建就中断是空操作，不用判断
          stopMain()
          return
        case 'approval_reply':
          finishApproval(
            msg.id,
            msg.choice === 'deny' && msg.feedback ? { deny: msg.feedback } : msg.choice,
          )
          return
        case 'setAttendance':
          if (msg.task !== undefined) {
            tasks.setAttendance(msg.task, msg.mode)
            return
          }
          attendance = msg.mode
          deps.attendanceStore?.set(`folder:${deps.folder}`, msg.mode)
          pushState()
          return
        case 'set_summary_in_context':
          void (async () => {
            try {
              // 分支独立（2026-11-03）：任务的开关只动自己——持久化进
              // summaryStore（Memento，键 = owner），装配点读它自己的
              // session config，别的分支不受影响
              if (msg.task !== undefined) {
                tasks.setSummaryInContext(msg.task, msg.value)
                return
              }
              const session = await getSession()
              // 主任务两处：内存 config + 重建装配（精简模式下 system 不拼
              // 动态索引、摘要/存根过滤，下一轮立即生效）+ 盘上的
              // settings.json（重启后记得）。任务不跟动——各自独立，没覆盖
              // 过的任务建 session 时自然从盘上读 folder 值
              session.setSummaryInContext(msg.value)
              await writeWorkspaceSummaryInContext(deps.folder, msg.value)
              summaryInContext = msg.value
              pushState()
            } catch (err) {
              post({ type: 'fatal', message: String(err) })
            }
          })()
          return
        case 'bg_kill':
          // 有卡片才有得点，session 必然已建——但仍走惰性拿，不破坏约定
          void getSession().then((s) => {
            post({ type: 'bg_processes', items: s.terminateBg(msg.pgid) })
          })
          return
        case 'task_dispatch':
          dispatchTask(msg.brief, msg.from)
          return
        case 'drop_debug':
          // webview 拖放形态观测（App.tsx onDrop 常驻上报）：判据修错的
          // 账，事后要能对着真实数据复盘
          logRun({
            ev: 'drop_debug',
            // phase 字段缺省 = drop 时刻；dragenter 首报带 phase（onEnter
            // 里 types 是 drag 阶段残缺形态，drop 时才给全）
            folder: deps.folder,
            ...(msg.phase !== undefined ? { phase: msg.phase } : {}),
            kinds: msg.kinds,
            fileCount: msg.fileCount,
            fileMeta: msg.fileMeta,
            explorerLike: msg.explorerLike,
          })
          return
        case 'task_create':
          // 建好即发；名字宿主定（可能带序号），回 select_task 让面板切过去
          void tasks
            .create(
              { name: msg.name, text: msg.text, ...(msg.images ? { images: msg.images } : {}) },
              tasks.ownerOf(msg.from),
              {
                ...(msg.choice ? { choice: msg.choice } : {}),
                ...(msg.attendance ? { attendance: msg.attendance } : {}),
              },
            )
            .then((r) => {
              if ('error' in r) post({ type: 'fatal', message: r.error })
              else post({ type: 'select_task', task: r.name })
            })
          return
        case 'reflect_panel':
          // 计数是纯 fs 扫描，同步算即可；folder 记忆库按目录（FolderPicker 切换后重取）
          void getSession()
            .then(() => {
              post({
                type: 'memory_data',
                stats: computeMemoryStats(deps.folder),
              })
            })
            .catch((e) => post({ type: 'fatal', message: String(e) }))
          return
        case 'reflect_start': {
          // 手动按钮：附触发原因行（reflect.ts 任务书按它分流——手动跑全套）
          void tasks
            .dispatch(
              `${reflectTaskBook(isAssistant)}\n\n${manualTail('记忆面板按钮')}`,
              tasks.ownerOf(msg.from),
            )
            .then((error) => {
              // 按钮派的也记 lastStart/startSize（reflect-auto 的防循环基准）；
              // 失败了也不在下一轮就重派，等索引变大
              if (error === null)
                recordReflectStart(
                  deps.folder,
                  dynIndexTokens(deps.folder),
                  isAssistant ? countInboxLines(deps.folder) : undefined,
                )
              post({
                type: 'reflect_result',
                ok: error === null,
                ...(error !== null ? { reason: error } : {}),
              })
            })
          return
        }
        case 'reflect_reopen': {
          // 关旧 + 起新，ext 侧串行保证顺序。非原子：关成功、开失败 → 报错，
          // 旧任务已随关闭归档不丢（reflect-trigger.md §5，接受不做事务）
          void (async () => {
            const r = await tasks.close('反思', 'reopen')
            if (!r.ok) {
              post({ type: 'reflect_result', ok: false, reason: r.error ?? '关闭失败' })
              return
            }
            const error = await tasks.dispatch(
              `${reflectTaskBook(isAssistant)}\n\n${manualTail('重开')}`,
              tasks.ownerOf(msg.from),
            )
            if (error === null)
              recordReflectStart(
                deps.folder,
                dynIndexTokens(deps.folder),
                isAssistant ? countInboxLines(deps.folder) : undefined,
              )
            post({
              type: 'reflect_result',
              ok: error === null,
              ...(error !== null ? { reason: error } : {}),
            })
          })()
          return
        }
        case 'task_send': {
          // 同 send：手动发话解除该任务的排队暂停。ownerOf 对不存在的任务
          // 回 ''（= 主任务），不能拿它去解主任务的暂停
          const owner = tasks.ownerOf(msg.task)
          if (owner !== '') turnQueue.resume(owner)
          const error = tasks.send(msg.task, msg.text, msg.images)
          if (error !== null) post({ type: 'fatal', message: error })
          return
        }
        case 'turnQueueAdd': {
          // 任务名翻 owner；ownerOf 对不存在的任务回 ''，要拦住，否则排进主任务
          const owner = msg.task === undefined ? '' : tasks.ownerOf(msg.task)
          if (msg.task !== undefined && owner === '') {
            post({ type: 'fatal', message: `没有任务「${msg.task}」` })
            return
          }
          turnQueue.add(owner, msg.text, msg.images)
          return
        }
        case 'turnQueueCancel':
          turnQueue.cancel(msg.id)
          return
        case 'task_open':
          // 只补基线，不报错——切走的瞬间任务被关闭是正常竞态
          tasks.open(msg.task)
          return
        case 'task_close':
          void doCloseTask(msg.name)
          return
        case 'task_rename': {
          const error = tasks.rename(msg.task, msg.name)
          if (error !== null) post({ type: 'fatal', message: error })
          else postTurnQueue()
          return
        }
        case 'task_pull_set':
          tasks.pullSet(msg.task, msg.on)
          return
        case 'task_stop':
          tasks.stop(msg.name)
          return
        case 'get_regions': {
          void (async () => {
            try {
              // 任务视图看任务的 session；regions.jsonl 主任务和任务
              // 交错写，尾行按 owner 过滤——不过滤就是「最后写入者赢」
              // （任务面板显示主任务的数字）
              const session =
                msg.task !== undefined
                  ? ((await tasks.sessionOf(msg.task)) ?? (await getSession()))
                  : await getSession()
              // 注意用 memoryRoot 不是 root：root 永远是工作区（审批/bash/
              // notes 共享侧），记忆库在 memoryRoot
              // 用 session.owner 过滤——msg.task 是人起的任务名（runs 键），
              // 和 owner（'task-xxx'）不是同一个字符串，拿它过滤永远空
              const tail = lastRegionLine(session.memoryRoot, session.owner)
              // 老行没有冷温热/floor 字段（2026-09-11 拆分前）——缺的当 0，
              // 「历史行 + 新面板」的过渡期口径，新记录自然齐
              const info = tail
                ? {
                    at: String(tail.at ?? ''),
                    contextWindow: session.config.model.contextWindow,
                    maxTokens: session.config.request.maxTokens,
                    budget: Number(tail.budget ?? 0),
                    overhead: Number(tail.overhead ?? 0),
                    userAgents: Number(tail.userAgents ?? 0),
                    projectAgents: Number(tail.projectAgents ?? 0),
                    tools: Number(tail.tools ?? 0),
                    dynIndex: Number(tail.dynIndex ?? 0),
                    cold: Number(tail.cold ?? 0),
                    warm: Number(tail.warm ?? 0),
                    hot: Number(tail.hot ?? 0),
                    stub: Number(tail.stub ?? 0),
                    floor: Number(tail.floor ?? 0),
                    live: Number(tail.live ?? 0),
                    real: typeof tail.real === 'number' && tail.real > 0 ? tail.real : null,
                  }
                : null
              post({ type: 'regions', info })
            } catch {
              post({ type: 'regions', info: null })
            }
          })()
          return
        }
        case 'compact': {
          void (async () => {
            const task = msg.task
            let result: CompactResult
            try {
              // 不学 get_regions 找不到任务就退回主任务：那样按的是分支、压的是主任务
              const target =
                task !== undefined ? await tasks.compactTarget(task) : await getSession()
              result =
                typeof target === 'string'
                  ? { ok: false, message: target }
                  : await target.compactNow()
            } catch (error) {
              result = { ok: false, message: `压缩失败：${String(error)}` }
            }
            post({ type: 'compact_result', result, ...(task !== undefined ? { task } : {}) })
          })()
          return
        }
        case 'fetchHistory': {
          const from = msg.cursor
          void (async () => {
            try {
              const session = await getSession()
              // 第一页（cursor=null）从 webview 手里那份底稿的起点翻；没有
              // 起点 = 底稿没有 live 行，只翻 unloaded
              const floor = postedFloor
              const epoch = hydrateEpoch
              const page = await session.historyPage(from ?? floor, HISTORY_PAGE, {
                live: floor !== null,
              })
              post({
                type: 'historyPage',
                // 整行传（含 turnId/meta/elapsedMs）：hydrateItems 按轮给
                // 尾部 assistant 补页脚——历史轮「用了什么模型·多长时间」
                // 常驻（用户拍板：落盘的是当时的值，之后换模型不改写）
                items: hydrateItems(page.rows),
                next: page.next,
                epoch,
                from,
              })
            } catch (error) {
              post({
                type: 'fatal',
                message: error instanceof Error ? error.message : String(error),
              })
            }
          })()
          return
        }
        case 'task_fetchHistory': {
          // 任务视图的往上翻页：走任务自己的 session（owner 域）。
          // 任务已不在列表（关闭）= 空页收尾，webview 的 loading 得有人收
          const from = msg.cursor
          void (async () => {
            try {
              const session = await tasks.sessionOf(msg.task)
              if (!session) {
                post({ type: 'task_historyPage', name: msg.task, items: [], next: null, from })
                return
              }
              const floor = tasks.floorOf(msg.task)
              const epoch = tasks.epochOf(msg.task)
              const page = await session.historyPage(from ?? floor, HISTORY_PAGE, {
                live: floor !== null,
              })
              post({
                type: 'task_historyPage',
                name: msg.task,
                items: hydrateItems(page.rows),
                next: page.next,
                epoch,
                from,
              })
            } catch {
              post({
                type: 'task_historyPage',
                name: msg.task,
                items: [],
                next: null,
                epoch: tasks.epochOf(msg.task),
                from,
              })
            }
          })()
          return
        }
        case 'openFile': {
          // 三种口径：~/ 展开 home（pathlink 2026-12-02 起认 ~/ 起点），
          // / 原样，相对拼工作区根。deps.openFile（panel）对不存在的 abs
          // 有兜底解析——模型给的常是包片段路径。打不开时 panel 侧给
          // information 轻提示（2026-11-05 拍板，路径不存在/打不开分开
          // 口径）——这里的 catch 只兜未预期异常，不再吞用户的点击
          let abs: string
          if (msg.path.startsWith('~/')) abs = homedir() + msg.path.slice(1)
          else if (msg.path.startsWith('/')) abs = msg.path
          else abs = `${deps.folder}/${msg.path}`
          void Promise.resolve(deps.openFile(abs, msg.line)).catch(() => {})
          return
        }
        case 'openLink':
          // 白名单校验放宿主侧不放 webview：webview 是不可信面，模型输出
          // 里什么协议都可能来。openExternal 对非 http(s) 的行为没有承诺
          if (/^https?:\/\//i.test(msg.url)) void deps.openExternal(msg.url)
          return
      }
    },

    detach: () => {
      ready = false
      _attached = false
      if (running) {
        // 轮还在跑：不打断。见 detach 的注释——用户意图是「不看了」，
        // 拦腰斩断正在改文件的模型比让它写完糟
        releaseAfterTurn = true
        idle?.disarm()
        return
      }
      closeSession('detach')
    },

    /** settings.json 变更：loadConfig 只在 session 建立时读一次，重建才能
     * 重读。跑着/挂着审批不打断（审批等待期 running 仍为 true），约到这轮
     * 结束自动关；空闲直接关。下次用时惰性重建，锁正常释放再拿 */
    requestReload: () => {
      if (running || pendingApprovals.size > 0) {
        reloadPending = true
        return
      }
      closeSession('reload')
    },

    dispose: () => {
      // 幂等：面板 detach 已关过（pending 为 null）时什么都不做。
      // 扩展停用没有「跑完再说」的余地——中断 + 关；分身任务一并关
      ready = false
      _attached = false
      for (const id of pendingApprovals.keys()) finishApproval(id, 'deny')
      void pending?.then((s) => s.interrupt('dispose'))
      tasks.dispose()
      closeSession('dispose')
    },
  }
}

/** 事件转成给 webview 的消息。导出只为测试能构造 */
export const wrap = (event: AgentEvent, at: number): ToWebview => ({ type: 'agent', event, at })
