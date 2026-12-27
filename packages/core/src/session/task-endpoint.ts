import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * 派任务桥的本机端点约定（task-trunk 规则 11）——宿主侧（vscode task-bridge.ts）
 * 与 bin 侧（cli task-bin.ts）共用，零依赖（bin 深 import，不拖 barrel）。
 *
 * 端口、token 由宿主写进 process.env，经 schema.ts envPassthrough 进 bash
 * （两处成对，lesson env-passthrough-pair-with-inject）。token 挡的是网页对
 * 127.0.0.1 的跨站 POST 与本机其他进程——派任务会让 agent 干活，不能谁都能叫
 */
export const TASK_PORT_ENV = 'SIMPLE_CODE_TASK_PORT'
export const TASK_TOKEN_ENV = 'SIMPLE_CODE_TASK_TOKEN'
export const TASK_TOKEN_HEADER = 'x-sc-token'

/** bin → 桥。root = 派它的会话所在目录（多根工作区按它找 bridge）；
 *  owner = 派它的会话（主任务 ''），登记为回调对象（规则 12）；model = --model
 *  的原文（规则 14，model 或 provider/model，省略 = 配置默认） */
export type TaskDispatchRequest = {
  brief: string
  root: string
  owner: string
  /** 跨项目派发（M2）：来源目录（个人助手）。带它的任务不回调本目录、
   *  改经网关回执——只有网关 dispatch 这一个入口会传，本地派发不带 */
  origin?: string
  model?: string
  /** --lean（2026-11-03）：精简上下文——只保常驻+floor+live，压缩=硬切 */
  lean?: boolean
  /** --goal --go（goal-mode.md）：目标模式任务——跑到达成或判定不可能。
   *  只有 --go 过闸后的正式派单才带；仅 --goal 不带（首调只回纪律不派） */
  goal?: true
}
export type TaskDispatchResponse = { ok: true; name: string } | { ok: false; error: string }

/** 跨项目派发（personal-assistant-m2.md §3.1）：CLI 直连网关 sock 的请求。
 *  与 dispatch 走的不是一条路（不经本窗口任务桥），但类型放这里——
 *  bin（cli 包）与网关（vscode 包）两端共用一份，防漂移。root = 派它的
 *  会话所在目录（网关按它校验来源 = 助手目录）。--write（12-12 拍板）=
 *  用户授意执行档：任务书换成执行版固定说明（默认只读） */
export type CliXRequest =
  | {
      type: 'cli-dispatch'
      root: string
      folder: string
      brief: string
      model?: string
      write?: true
    }
  | { type: 'cli-send'; root: string; folder: string; task: string; text: string }
  | { type: 'cli-close'; root: string; folder: string; task: string }
  | { type: 'cli-list'; root: string }

/** --folder 的路径规范化（task-bin / task-send 共用，94f7693）：~ / ~/ 展开为
 *  homedir、去末尾斜杠、相对路径按 cwd resolve——网关按字符串精确比窗口
 *  目录，原样透传会被误判「窗口没开」 */
export function normalizeXtaskFolder(folder: string): string {
  const expanded =
    folder === '~' || folder.startsWith('~/') ? join(homedir(), folder.slice(1)) : folder
  return resolve(expanded)
}

/** --all 的一行：目录 · 任务名 · 状态 · 起始时间 · 最近一句（网关汇总各窗口） */
export type CliXRow = {
  folder: string
  task: string
  owner: string
  /** 中文状态（运行中/等待审批/空闲/完成/出错） */
  state: string
  /** ISO；null = 从没跑过 */
  since: string | null
  lastLine: string
}
export type CliXReply = { ok: true; name?: string; rows?: CliXRow[] } | { ok: false; error: string }

/** 跨项目回执的上行载荷（M2，tasks → bridge → panel → gateway.ts → 网关；
 *  线上形态见 vscode 侧 gateway-protocol 的 XtaskResult，多 type/ref 两字段） */
export type XtaskResultUp = {
  /** 目标目录（任务所在） */
  folder: string
  /** 助手目录与回执去向（owner='' = 助手主任务） */
  origin: { folder: string; owner: string }
  task: string
  status: string
  reply: string
}

/** 派 goal 任务的父任务纪律（goal-mode.md）：CLI --goal 首调返回全文（先读
 *  后派——任务书质量在派单那一刻就定了）。放这里的理由同文件头：bin 深
 *  import 此文件，零依赖不拖 barrel */
export const PARENT_GOAL_BRIEFING = `〔goal 模式〕目标模式任务：跑到达成或判定不可能，不是跑完一轮就交差。派单纪律（先读后派）：
① 任务书目标写成「最终状态」，验收标准必须可观察（测试过 / 命令输出 / 文件存在），不写「感觉对了」。
② 派单后立即设 awake 兜底："$SIMPLE_CODE_WAKE" --after 45m --note 'goal 任务到点未返则 task_send 列状态'（时长按任务规模定）——〔任务结果〕是被动通道，子任务挂死不终止它永远不来；awake 是主动兜底。
③ awake 醒来：在跑就再设一个继续等；停了没下文就 task_send 问进展。
④ 收到终止结果：审产物不听自述（跑测试 / 看 diff / 对验收标准）；未达成 → task_send 续命并说清差什么；连续 2~3 次无进展 → 判无法达成，向用户说明原因。
⑤ 子任务被审批卡住 ≠ 失败——指引它跳过被拒部分继续，别当终局。

了解纪律后，用 "$SIMPLE_CODE_TASK" --goal --go <<'MD' 任务书 MD 正式派单（任务书 = 目标 + 验收标准 + 预期时长）。`

/** bin --models → 桥（POST /models）：root 所在目录的 taskModels 与配置默认模型 */
export type TaskModelsRequest = { root: string }
export type TaskModelEntry = {
  provider: string
  model: string
  effort?: string | undefined
  use: string
}
export type TaskModelsResponse =
  | { ok: true; models: TaskModelEntry[]; defaultModel: string }
  | { ok: false; error: string }

/** task_send（loop-interrupt.md §4）：任务互发/列任务，POST /send 与 /send-list */
export type TaskSendRequest = { root: string; task: string; text: string }
export type TaskSendResponse = { ok: true } | { ok: false; error: string }
/** 列任务：名字、状态、最近一句（agent 的任务视野——拿不准先列再发） */
export type TaskSendListRequest = { root: string }
export type TaskSendListEntry = { name: string; status: string; lastLine: string }
export type TaskSendListResponse =
  | { ok: true; tasks: TaskSendListEntry[] }
  | { ok: false; error: string }

/** task_send --close（2026-12-11 拍板）：派单方关
 *  自己派出的任务，POST /close。owner = 调用方会话（主任务 ''，空串有效——
 *  与 dispatch 同一口径）。校验同步拒绝；通过后等 close 排完摘要才回 ok */
export type TaskCloseRequest = { root: string; task: string; owner: string }
export type TaskCloseResponse = { ok: true } | { ok: false; error: string }

/** $SIMPLE_CODE_WAKE（loop-interrupt.md §5）：闹钟。三种形态：
 *  --after 30m（相对）｜--at 08:00（绝对，已过则明天）｜--until-ok "命令"
 *  （宿主层每 --every 间隔跑命令，退出 0 那次唤醒；--every 默认 30m）。
 *  --note 是自己留给自己的备忘（非 --say——唤醒是闹钟事件不是用户说话）。
 *  投递 = 给设闹钟的会话（root+owner）发〔wake〕消息，复用 task_send 的路。
 *  持久化在 <root>/.simple-code/wake.json（wake-store.ts，2026-11-09 拍板）：
 *  重载恢复、过点补投；任务只能 awake 自己（list/cancel 只见自己的）。
 *  App Nap 会把长定时器节流到 ~15 分钟一拍，精度按分钟级设计 */
export type WakeRequest = {
  root: string
  owner: string
  afterMs?: number
  at?: string
  untilOk?: string
  everyMs?: number
  note?: string
}
export type WakeResponse = { ok: true; id: string } | { ok: false; error: string }
