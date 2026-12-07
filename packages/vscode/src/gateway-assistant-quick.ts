import { type AssistantConfig, type ChatRow, inHours, type RawMsg } from './gateway-assistant.ts'
import type { LedgerEntry } from './gateway-assistant-ledger.ts'
import { type AtMeMsg, isoLocal, searchGroupMessages } from './gateway-assistant-search.ts'
import { readGatewayState, writeGatewayState } from './gateway-core.ts'

/**
 * 快查（定案 #20，docs/proposals/personal-assistant.md §6.1）：工作时段内
 * 每 30 秒一次无关键词时间窗搜索（+messages-search 不带关键词一次覆盖全部
 * 会话，12-04 实测 1 秒），新消息到助手从 2–6 分钟缩到约 1 分钟。全量
 * 轮询照旧 5 分钟一轮兜底；表情轮询与 M2 不进快查。
 *
 * 收录口径与全量轮询逐条一致，判不准的跳过留给全量轮询：私聊只收已知
 * 「对方是人」的会话（搜索结果没有 p2p_target_type，靠 user-p2p 集合排除
 * 机器人私聊，如用户发给网关机器人的 /推送 关）；小群（含白名单）全收；
 * 大群/未知群只收 @我 与本人发言（同 harvestAtMe/harvestMyGroups 口径）。
 * 入账统一走 harvest 的 record（过滤 + 去重 + pending/noted 都在那里）。
 */

/** 节拍与重叠窗是常量（定案 #20 拍板，不进配置）。实测索引延迟 ≤18 秒，
 *  2 分钟余量足够；重查的同窗条目靠台账 message_id 去重 */
const QUICK_INTERVAL_S = 30
const QUICK_OVERLAP_MIN = 2

export type QuickSide = ReturnType<typeof createQuick>

export function createQuick(deps: {
  config: AssistantConfig
  stateFile: string
  openId: string
  /** 跑一条 lark-cli 命令收 stdout 全量（真机是 runOnce；测试注入） */
  run: (args: string[]) => Promise<string | null>
  log: (ev: Record<string, unknown>) => void
  now: () => number
  /** 拉到新消息 → 台账（harvest 的 record） */
  record: (
    m: RawMsg,
    chatId: string,
    chatType: 'p2p' | 'group',
    chatName?: string,
  ) => LedgerEntry | null
  /** 小群集合（groups.split().small）：白名单 + 人数 ≤ 上限；其余按大群口径 */
  smallGroups: () => Set<string>
  /** 当天开工未完成 / 进行中 → 只记台账不投（约束 ②，防晨报被拆） */
  kickoffBlocked: () => boolean
  /** 投递环节（pipeline 的，已串行化；约束 ①） */
  deliverPending: () => Promise<void>
}) {
  const cfg = deps.config
  // 已知 user-p2p 会话集合：由网关已经在跑的 chat-list 喂（启动全量名单 +
  // 每轮 top-20 私聊名单），新消息会把私聊顶进 top-20，集合不持久化也
  // 覆盖得住；不在集合里的私聊跳过，留给全量轮询
  const userP2p = new Set<string>()

  const recordOne = (m: AtMeMsg): 0 | 1 => {
    let chatType: 'p2p' | 'group'
    if (m.chat_type === 'p2p') {
      if (!userP2p.has(m.chat_id)) return 0
      chatType = 'p2p'
    } else if (m.chat_type === 'group') {
      if (!deps.smallGroups().has(m.chat_id)) {
        // 大群/未知群只收 @我 与本人发言（@所有人 mentions=null 不含 openId）
        if (!m.mentionIds.includes(deps.openId) && m.from !== deps.openId) return 0
      }
      chatType = 'group'
    } else return 0 // 未知 chat_type，留给全量轮询
    const entry = deps.record(
      {
        message_id: m.message_id,
        at: m.at,
        from: m.from,
        senderName: m.senderName,
        isApp: m.isApp,
        msg_type: m.msg_type,
        content: m.content,
        deleted: m.deleted,
      },
      m.chat_id,
      chatType,
      // p2p 行没有 chat_name（12-04 实测）→ 落回网关 names 缓存
      m.chat_name === '' ? undefined : m.chat_name,
    )
    return entry !== null ? 1 : 0
  }

  let inFlight = false
  const tick = async (): Promise<void> => {
    if (inFlight) return
    if (!inHours(cfg, new Date(deps.now()))) return // 约束 ③：时段外不跑
    inFlight = true
    const t0 = deps.now()
    try {
      const wm = readGatewayState(deps.stateFile).assistantQuick
      const prev = typeof wm === 'number' ? wm : deps.now() - cfg.pollMinutes * 60_000
      const { msgs, maxAt, ok } = await searchGroupMessages(
        deps.run,
        isoLocal(prev - QUICK_OVERLAP_MIN * 60_000),
        [],
      )
      let recorded = 0
      if (ok) {
        for (const m of msgs) recorded += recordOne(m)
        // 水位线按「搜索返回了什么」推进（与收录判定无关，防重查）；失败不动
        if (maxAt > 0) writeGatewayState(deps.stateFile, { assistantQuick: maxAt })
      }
      // 空跑不记（每天 ~1500 次），有收录或搜索失败才留痕
      if (recorded > 0 || !ok)
        deps.log({ ev: 'assistant_quick', recorded, ms: deps.now() - t0, ok })
      if (recorded > 0 && !deps.kickoffBlocked()) await deps.deliverPending()
    } finally {
      inFlight = false
    }
  }

  const timer = setInterval(() => void tick(), QUICK_INTERVAL_S * 1000)
  timer.unref?.()

  return {
    tick,
    rememberP2p: (rows: ChatRow[]): void => {
      for (const r of rows) if (r.isUserP2P) userP2p.add(r.chat_id)
    },
    stop: (): void => clearInterval(timer),
  }
}
