import { type AssistantConfig, inHours } from './gateway-assistant.ts'
import type { createLedger, LedgerEntry } from './gateway-assistant-ledger.ts'

/**
 * 个人助手的表情收割（docs/proposals/personal-assistant.md §6.1 定案 #19）：
 * 拉消息的水位线只拉新消息，发出后才点的表情拉不到，所以每轮对台账近 24h
 * 的消息另查一次 im reactions batch_query（只读）。只记两种：A 被点的消息
 * 是我发的、点的人不是我；B 被点的不是我的、点的人是我。别人互点、我点
 * 自己不记；取消的表情服务端不再返回，重记由去重键挡住。
 */

/** batch_query 单次 queries 条数上限：schema 没写，2026-12-04 实测 21 条即
 *  99992402 field validation failed、20 条过——批次按 20 切 */
const BATCH = 20
/** 查询窗口：近 24 小时内的台账消息（方案 §6.1，更早的看不见） */
const WINDOW_MS = 24 * 60 * 60_000

export type ReactionRow = {
  message_id: string
  items: Array<{ at: number; emoji: string; operator: string }>
}

/** batch_query 响应 → 每消息表情行。2026-12-04 实测形状：表情在
 *  data.success_msg_reaction_details[].message_reaction_items，action_time
 *  是秒字符串（台账 create_time 是 ms）。单消息超 10 种表情（has_more）
 *  不翻页：page_size_per_message 上限就是 10，一条消息 10 种以上表情
 *  极端罕见，翻页要按每消息 page_token，代价不成比例 */
export const parseReactions = (out: string): ReactionRow[] => {
  let j: { ok?: unknown; data?: { success_msg_reaction_details?: unknown } }
  try {
    j = JSON.parse(out) as typeof j
  } catch {
    return []
  }
  if (j.ok !== true || !Array.isArray(j.data?.success_msg_reaction_details)) return []
  const rows: ReactionRow[] = []
  for (const r of j.data.success_msg_reaction_details as Array<Record<string, unknown>>) {
    if (typeof r.message_id !== 'string' || !Array.isArray(r.message_reaction_items)) continue
    const items: ReactionRow['items'] = []
    for (const it of r.message_reaction_items as Array<Record<string, unknown>>) {
      const at = Number(it.action_time)
      const op = it.operator
      const oid =
        typeof op === 'object' && op !== null
          ? (op as Record<string, unknown>).operator_id
          : undefined
      if (
        typeof it.emoji_type !== 'string' ||
        typeof oid !== 'string' ||
        !Number.isFinite(at) ||
        at <= 0
      )
        continue
      items.push({ at: at * 1000, emoji: it.emoji_type, operator: oid })
    }
    rows.push({ message_id: r.message_id, items })
  }
  return rows
}

/** A 类表情（别人点我的消息）：pending 也不单独叫醒，跟下一批一起投
 *  （定案 #19）。B 类（我点的）sender_id 是本人，普通叫醒 */
export const isSilentReaction = (e: LedgerEntry, openId: string): boolean =>
  e.msg_type === 'reaction' && e.sender_id !== openId

export function createReactionSide(deps: {
  config: AssistantConfig
  openId: string
  ledger: ReturnType<typeof createLedger>
  /** 跑一条 lark-cli 命令收 stdout 全量（真机是 runOnce；测试注入） */
  run: (args: string[]) => Promise<string | null>
  log: (ev: Record<string, unknown>) => void
  now: () => number
}) {
  const { config, openId } = deps

  /** 一批查询结果 → 判定并记台账。返回新记的 A/B 数 */
  const recordRows = (
    rows: ReactionRow[],
    targets: Map<string, LedgerEntry>,
    names: Map<string, string>,
  ): { a: number; b: number } => {
    let a = 0
    let b = 0
    for (const row of rows) {
      const t = targets.get(row.message_id)
      if (t === undefined) continue
      for (const it of row.items) {
        const id = `${row.message_id}#${it.operator}#${it.emoji}`
        if (deps.ledger.has(id)) continue
        const mineMsg = t.sender_id === openId
        const byMe = it.operator === openId
        if (mineMsg === byMe) continue // 我点自己 / 别人互点
        const isA = mineMsg
        deps.ledger.append(
          {
            message_id: id,
            chat_id: t.chat_id,
            chat_type: t.chat_type,
            chat_name: t.chat_name,
            sender_id: it.operator,
            // 点的人的名字从台账历史取（发过消息就有），不为取名多打 API
            sender: isA ? (names.get(it.operator) ?? it.operator) : '我',
            msg_type: 'reaction',
            content: isA
              ? `对你的「${t.content.slice(0, 40)}」点了 ${it.emoji}`
              : `对${t.sender}的「${t.content.slice(0, 40)}」点了 ${it.emoji}`,
            create_time: it.at,
          },
          inHours(config, new Date(deps.now())) ? 'pending' : 'noted',
          deps.now(),
        )
        if (isA) a++
        else b++
      }
    }
    return { a, b }
  }

  /** 一轮表情收割：查近 24h 台账消息（reaction 条目是复合 id，查不了也不查） */
  const harvest = async (): Promise<void> => {
    const all = deps.ledger.entries()
    const targets = all.filter(
      (e) => e.msg_type !== 'reaction' && e.create_time >= deps.now() - WINDOW_MS,
    )
    let batches = 0
    let failed = 0
    let newA = 0
    let newB = 0
    if (targets.length > 0) {
      const byId = new Map(targets.map((e) => [e.message_id, e]))
      const names = new Map<string, string>()
      for (const e of all) {
        if (e.sender_id !== '' && e.sender !== '' && !names.has(e.sender_id)) {
          names.set(e.sender_id, e.sender)
        }
      }
      for (let i = 0; i < targets.length; i += BATCH) {
        const chunk = targets.slice(i, i + BATCH)
        batches++
        const r = await deps.run([
          'im',
          'reactions',
          'batch_query',
          '--as',
          'user',
          '--params',
          '{"user_id_type":"open_id"}',
          '--data',
          JSON.stringify({
            queries: chunk.map((e) => ({ message_id: e.message_id })),
            page_size_per_message: 10,
          }),
        ])
        if (r === null) {
          failed++
          break // 同 fetchNew 口径：拉不到就停，窗口还在，下一轮再查
        }
        const { a, b } = recordRows(parseReactions(r), byId, names)
        newA += a
        newB += b
      }
    }
    deps.log({
      ev: 'assistant_reactions',
      queried: targets.length,
      batches,
      newA,
      newB,
      failed,
    })
  }

  return { harvest }
}
