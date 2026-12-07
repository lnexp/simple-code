import { join } from 'node:path'
import { type AssistantConfig, inHours, parseMessages, type RawMsg } from './gateway-assistant.ts'
import { createLedger, type LedgerEntry, type LedgerStatus } from './gateway-assistant-ledger.ts'
import type { AssistantState } from './gateway-assistant-state.ts'

/** 每会话每轮最多翻的页数（3×50：一轮装不下时水位线停在拉到处，下一轮接着拉） */
const MAX_PAGES = 3

/**
 * 个人助手的消息收割（从 pipeline 拆出，职责单一）：拉一个会话水位线之后
 * 的新消息、原始消息 → 台账条目。本人消息也入账（12-04：看不到自己的回复
 * 会把已了结的事当待办——sender 显示「我」，投递环节再决定带不带）。
 */

export type Harvest = ReturnType<typeof createHarvest>

export function createHarvest(deps: {
  config: AssistantConfig
  state: AssistantState
  openId: string
  /** 跑一条 lark-cli 命令收 stdout 全量（真机是 runOnce；测试注入） */
  run: (args: string[]) => Promise<string | null>
  now: () => number
}) {
  const cfg = deps.config
  const ledger = createLedger(join(cfg.folder, 'inbox.jsonl'))
  const { state } = deps

  /** 拉一个会话的水位线之后的新消息（--start 是分钟精度边界，重拉的
   *  同分钟条目靠台账 message_id 去重——同 catchUp 的取舍） */
  const fetchNew = async (chatId: string): Promise<RawMsg[]> => {
    const out: RawMsg[] = []
    let token: string | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      const wm = state.readState().watermarks[chatId]
      const args = [
        'im',
        '+chat-messages-list',
        '--chat-id',
        chatId,
        '--as',
        'user',
        // 正序：--order 缺省 desc 会先拿最新页，水位线被第一条推到顶，
        // 一轮 3 页拉不完时更旧的页永久挡在 --start 外面
        '--order',
        'asc',
        '--page-size',
        '50',
      ]
      if (wm !== undefined) {
        // 分钟起点（水位线毫秒精度 vs 条目分钟精度，直接比会漏同分钟新消息）
        const minute = Math.floor(wm / 60_000) * 60_000
        args.push('--start', new Date(minute).toISOString())
      }
      if (token !== null) args.push('--page-token', token)
      const r = await deps.run(args)
      if (r === null) return out
      const p = parseMessages(r)
      if (p.msgs.length === 0 && out.length === 0) return out
      out.push(...p.msgs)
      if (!p.hasMore || p.pageToken === null) break
      token = p.pageToken
    }
    return out
  }

  /** 一条原始消息 → 台账条目（过滤 + 记录）。返回 null = 不记录。
   *  chatName 覆盖 nameOf（@我 搜索自带 chat_name，比 names 缓存新鲜） */
  const record = (
    m: RawMsg,
    chatId: string,
    chatType: 'p2p' | 'group',
    chatName?: string,
  ): LedgerEntry | null => {
    if (m.deleted || m.isApp) return null
    if (m.msg_type === 'system') return null
    if (ledger.has(m.message_id)) return null
    const isSelf = m.from === deps.openId
    const status: LedgerStatus = inHours(cfg, new Date(deps.now())) ? 'pending' : 'noted'
    const e: Omit<LedgerEntry, 'arrival_time' | 'status'> = {
      message_id: m.message_id,
      chat_id: chatId,
      chat_type: chatType,
      chat_name: chatName ?? state.nameOf(chatId),
      sender_id: m.from,
      sender: isSelf ? '我' : m.senderName === '' ? m.from : m.senderName,
      msg_type: m.msg_type,
      content: m.content,
      create_time: m.at,
    }
    ledger.append(e, status, deps.now())
    return ledger.entries().find((x) => x.message_id === m.message_id) ?? null
  }

  /** 拉取并记录一个会话的新消息，推进水位线 */
  const harvest = async (chatId: string, chatType: 'p2p' | 'group'): Promise<number> => {
    state.initWatermark(chatId, cfg.pollMinutes, deps.now())
    const msgs = await fetchNew(chatId)
    let n = 0
    for (const m of msgs) {
      if (record(m, chatId, chatType) !== null) n++
      state.advanceWatermark(chatId, m.at)
    }
    return n
  }

  return { harvest, record, ledger }
}
