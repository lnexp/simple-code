import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LedgerEntry } from './gateway-assistant-ledger.ts'

/**
 * 个人助手 M1 管道（docs/proposals/personal-assistant.md §5–§8）：
 * 私聊/群轮询（user 身份）→ 台账 → 投递助手 folder 主任务；开工消化。
 * 复用 im-gateway 的全部机制——去重（台账 message_id）、投递
 * （server.deliver，同遥控）、robot 提醒（助手轮末的推送，零新东西）。
 *
 * 轮询面（12-03 实测）：私聊实时订阅是死路（bot-only）→ user 轮询；
 * bot 在群里只收 @ → 背景消息靠 user 群轮询；chat-list 支持
 * --sort active_time，私聊每轮只拉最活跃头部（TOP_P2P）+ 白名单群；
 * 开工前全量补拉（方案 §9「晨报前全量补拉」）。
 */

/** 消化 turn 里最多内嵌的条数（socket 单行 64KB 上限） */
const KICKOFF_MAX = 150
const POLL_TURN_MAX = 50
const CONTENT_MAX = 1500

export type AssistantConfig = {
  folder: string
  /** 当日分钟数（09:00 = 540）。start 含 end 不含 */
  hours: { start: number; end: number }
  /** ISO 星期（1=周一…7=周日），默认每天 */
  workdays: number[]
  /** 群 chat_id 白名单：无论人数都全量看（bot 通道只收 @，背景消息走群轮询） */
  groupWhitelist: string[]
  /** 群人数分级上限：超过只收 @我（12-04 拍板）。缺省 30，非法回落缺省 */
  groupMaxMembers: number
  pollMinutes: number
}

const HH_MM = /^([01]?\d|2[0-3]):([0-5]\d)$/

const parseHm = (v: unknown): number | null => {
  if (typeof v !== 'string') return null
  const m = HH_MM.exec(v)
  return m === null ? null : Number(m[1]) * 60 + Number(m[2])
}

/** 用户级配置（~/.simple-code/assistant/config.json）。enabled 非 true 或字段
 *  非法 → null：不猜（CLAUDE.md §1.2 同精神），网关侧记日志后不跑。
 *  读取一次、运行期不热更——改配置重启网关生效 */
export function readAssistantConfig(file: string): AssistantConfig | null {
  let j: unknown
  try {
    j = JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    return null
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null
  const c = j as Record<string, unknown>
  if (c.enabled !== true) return null
  if (typeof c.folder !== 'string' || c.folder === '') return null
  const h = c.hours
  if (typeof h !== 'object' || h === null) return null
  const start = parseHm((h as Record<string, unknown>).start)
  const end = parseHm((h as Record<string, unknown>).end)
  if (start === null || end === null || start >= end) return null
  const workdays = Array.isArray(c.workdays)
    ? (c.workdays.filter((x) => typeof x === 'number' && x >= 1 && x <= 7) as number[])
    : undefined
  if (workdays !== undefined && workdays.length === 0) return null
  const whitelist = Array.isArray(c.groupWhitelist)
    ? (c.groupWhitelist.filter((x): x is string => typeof x === 'string') as string[])
    : []
  return {
    folder: c.folder,
    hours: { start, end },
    workdays: workdays ?? [1, 2, 3, 4, 5, 6, 7],
    groupWhitelist: whitelist,
    groupMaxMembers:
      typeof c.groupMaxMembers === 'number' && c.groupMaxMembers >= 1 ? c.groupMaxMembers : 30,
    pollMinutes: typeof c.pollMinutes === 'number' && c.pollMinutes >= 1 ? c.pollMinutes : 5,
  }
}

const isoDay = (d: Date): number => ((d.getDay() + 6) % 7) + 1

/** 定案 #11 三态的时段判定：工作日 + [start, end) */
export function inHours(cfg: AssistantConfig, now: Date): boolean {
  if (!cfg.workdays.includes(isoDay(now))) return false
  const m = now.getHours() * 60 + now.getMinutes()
  return m >= cfg.hours.start && m < cfg.hours.end
}

// ── turn 文案（纯函数） ──────────────────────────────────────────

const hhmm = (t: number): string => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const mmddhhmm = (t: number): string => {
  const d = new Date(t)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm(t)}`
}

export const ASSISTANT_TAG = '〔assistant〕'

// 同批按 create_time 正序（本人与他人混排，判断「谁回了谁」靠时间线）
const byTime = (a: LedgerEntry, b: LedgerEntry): number => a.create_time - b.create_time

const lineOf = (e: LedgerEntry): string => {
  const where = e.chat_type === 'group' ? `群「${e.chat_name}」` : `私聊「${e.chat_name}」`
  // 私聊的 chat_name 就是对方名字，发送人是对方时不再重复写一遍
  const sender = e.chat_type !== 'group' && e.sender === e.chat_name ? '对方' : e.sender
  const img =
    e.msg_type === 'image' ? `（message_id ${e.message_id}，要看图按角色段说明下载转述）` : ''
  const file =
    e.msg_type === 'file' ? `（message_id ${e.message_id}，要读文件按角色段说明下载）` : ''
  const cut = e.content.length > CONTENT_MAX
  const body = (cut ? `${e.content.slice(0, CONTENT_MAX)}…（已截断）` : e.content)
    .split('\n')
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join('\n')
  return `- ${where} | ${sender} | ${mmddhhmm(e.create_time)} | ${body}${img}${file}`
}

/** 12-07 拍板：助手完成推送选择性——只有需要用户回复的轮才推手机，网关
 *  pushItems 按回答末尾是否精确带〔待回复〕判定，约定行随每个 turn 模板与
 *  〔任务结果〕回执（gateway-xtask.ts deliverOne）带——回执轮输入此前不带，
 *  12-09~11 回执轮 19 个只标 2 个（12-11 用户拍板补上）。
 *  12-08 收紧：需要回复也不等于立刻推——先消化（拉文档/派任务），消化完
 *  带结论和建议回复草稿的那轮才推（t22219 目标形态）。13:57 反例：模型
 *  把「派了任务+建议先回稳住话」当成结论已备违规标记，本轮派了任务
 *  改为绝对禁标（回执轮再标） */
export const REPLY_TAG_RULE =
  '\n〔待回复〕判定（从严）：只有本轮结束时，需要用户回复的消息已经可以一次答完——排查结论在手、建议回复草稿直接可发、没有任何你派出的任务还在等回执——才在回答的最后一行单独写〔待回复〕（就这四个字加括号）。凡本轮派出了任务的：绝对不写，回执到达的那轮带结论再写；也不要建议用户先回「在查了」之类的稳住话，他等结论一次回完。纯知会、背景、不需要用户回复的永远不写。'

export function pollTurn(entries: LedgerEntry[]): string {
  const shown = [...entries].sort(byTime).slice(0, POLL_TURN_MAX)
  const more = entries.length - shown.length
  return (
    `${ASSISTANT_TAG}飞书新消息 ${entries.length} 条：\n` +
    shown.map(lineOf).join('\n') +
    (more > 0 ? `\n- …另有 ${more} 条见 inbox.jsonl` : '') +
    REPLY_TAG_RULE
  )
}

export function kickoffTurn(entries: LedgerEntry[]): string {
  const shown = [...entries].sort(byTime).slice(0, KICKOFF_MAX)
  const more = entries.length - shown.length
  return (
    `${ASSISTANT_TAG}开工。自上次开工台账新增 ${entries.length} 条，消化成「你需要知道的 N 件事」` +
    `作为本轮回答发出：\n` +
    shown.map(lineOf).join('\n') +
    (more > 0 ? `\n- …另有 ${more} 条见 inbox.jsonl` : '') +
    REPLY_TAG_RULE
  )
}

// ── lark-cli 响应解析（12-03/12-04 实测字段） ────────────────────

export type ChatRow = { chat_id: string; name: string; isUserP2P: boolean; isGroup: boolean }

export const parseChats = (out: string): ChatRow[] => {
  let j: { ok?: unknown; data?: { chats?: unknown } }
  try {
    j = JSON.parse(out) as typeof j
  } catch {
    return []
  }
  if (j.ok !== true || !Array.isArray(j.data?.chats)) return []
  const rows: ChatRow[] = []
  for (const c of j.data.chats as Array<Record<string, unknown>>) {
    if (typeof c.chat_id !== 'string') continue
    rows.push({
      chat_id: c.chat_id,
      name: typeof c.name === 'string' ? c.name : c.chat_id,
      isUserP2P: c.chat_mode === 'p2p' && c.p2p_target_type === 'user',
      isGroup: c.chat_mode === 'group',
    })
  }
  return rows
}

export const toEpoch = (create_time: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(create_time)
  if (m === null) return null
  const t = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
  ).getTime()
  return Number.isFinite(t) ? t : null
}

export type RawMsg = {
  message_id: string
  at: number
  from: string
  senderName: string
  isApp: boolean
  msg_type: string
  content: string
  deleted: boolean
}

export const parseMessages = (
  out: string,
): { msgs: RawMsg[]; hasMore: boolean; pageToken: string | null } => {
  let j: { ok?: unknown; data?: { messages?: unknown; has_more?: unknown; page_token?: unknown } }
  try {
    j = JSON.parse(out) as typeof j
  } catch {
    return { msgs: [], hasMore: false, pageToken: null }
  }
  if (j.ok !== true || !Array.isArray(j.data?.messages))
    return { msgs: [], hasMore: false, pageToken: null }
  const msgs: RawMsg[] = []
  for (const m of j.data.messages as Array<Record<string, unknown>>) {
    if (typeof m.message_id !== 'string' || typeof m.create_time !== 'string') continue
    const at = toEpoch(m.create_time)
    if (at === null) continue
    const sender = m.sender
    const s =
      typeof sender === 'object' && sender !== null ? (sender as Record<string, unknown>) : {}
    msgs.push({
      message_id: m.message_id,
      at,
      from: typeof s.id === 'string' ? s.id : '',
      senderName: typeof s.name === 'string' ? s.name : '',
      // 12-04 实测：app 发送方 id_type=app_id、sender_type=app
      isApp: s.id_type === 'app_id' || s.sender_type === 'app',
      msg_type: typeof m.msg_type === 'string' ? m.msg_type : 'text',
      content: typeof m.content === 'string' ? m.content : '',
      deleted: m.deleted === true,
    })
  }
  return {
    msgs,
    hasMore: j.data.has_more === true,
    pageToken: typeof j.data.page_token === 'string' ? j.data.page_token : null,
  }
}

// ── scaffold（§6.2：用户不手写，产品生成） ────────────────────────

const PROJECTS_MD = `# 项目档案

个人助手的工作全景快照：记录你负责/参与的项目、当前进展与关键对接人。
本文件只保留**当前现状**；已结束的排查流水账与阶段总结沉进 note，不在这里堆积。

用户身份：（首次由助手从飞书消息确认，写明飞书账号名与真名/常用称呼）

## 示例（换成你的项目，没有就删）

- 做什么：一句话说明产品/业务定位
- 我的角色：负责什么 / 决策边界
- 当前进展：（标注更新日期）正在推进的目标与最近里程碑
- 阻塞与待办：未闭环事项、已对外承诺的事项与时间点
- 核心对接人：姓名（角色/协作接口，详细见对应 person-<名> / <名>-profile note）
- 群/归属线索：常讨论该项目的飞书群名或关键词（供消息分诊用）
`

const README_MD = `# 个人助手

这个目录是 SC 个人助手的 folder：网关盯着飞书群聊与私聊，消息记进台账，
开工时消化成「你需要知道的 N 件事」推到手机，回复永远由你自己发。

- \`inbox.jsonl\` —— 消息台账，网关自动写入（message_id、发送人、内容、状态）
- \`projects.md\` —— 项目全景活快照（做什么/角色/进展/阻塞/对接人/归属线索）；你初次填，助手反思时滚雪球
- \`AGENTS.md\` —— 可选：你的个性化偏好（照常生效）
- \`.simple-code/\` —— 助手自己的记忆库（会话、notes）
- \`.simple-code/notes/\` —— 人物协作档案（person-<名>），自动进动态记忆索引；记忆面板点「反思」或台账累积后自动整理项目全景与人物档案

配置在 \`~/.simple-code/assistant/config.json\`（enabled、hours、groupWhitelist），
改完重启网关生效。开关与时段：关 = 完全不跑；时段外 = 只记台账，开工一起消化。
`

export function scaffold(folder: string, log: (ev: Record<string, unknown>) => void): void {
  try {
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true })
    if (!existsSync(join(folder, 'projects.md')))
      writeFileSync(join(folder, 'projects.md'), PROJECTS_MD, 'utf8')
    if (!existsSync(join(folder, 'README.md')))
      writeFileSync(join(folder, 'README.md'), README_MD, 'utf8')
    log({ ev: 'assistant_scaffold', folder })
  } catch (e) {
    log({ ev: 'assistant_scaffold_failed', error: e instanceof Error ? e.message : String(e) })
  }
}
