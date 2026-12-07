import { type AssistantConfig, type ChatRow, parseChats, type RawMsg } from './gateway-assistant.ts'
import type { LedgerEntry } from './gateway-assistant-ledger.ts'
import { isoLocal, OVERLAP_MIN, searchGroupMessages } from './gateway-assistant-search.ts'
import { readGatewayState, writeGatewayState } from './gateway-core.ts'

/**
 * 个人助手的群分级（12-04 拍板：所有群都看）：小群（人数 ≤ groupMaxMembers
 * 与白名单）全量 harvest；大群（超上限 / user_count=-1 / 未知）不拉历史，
 * 只走 @我 搜索（12-04 15:44 起再加本人群消息搜索 --sender：本人回复也要
 * 触发助手，大群里 @我 搜索看不到自己说的话）。群名单与人数每天刷一次存
 * 网关 state（12-04 实测 178 群逐查 71 秒，不能每轮跑）；@我 搜索每轮一次
 * 跨所有群，mentions 含本人 openId 才收——@所有人（mentions 为 null）自然
 * 排除；小群/白名单条目跳过防双记（已全量收，台账 message_id 再兜一层）。
 */

export type GroupSide = ReturnType<typeof createGroupSide>

export function createGroupSide(deps: {
  config: AssistantConfig
  stateFile: string
  openId: string
  run: (args: string[]) => Promise<string | null>
  log: (ev: Record<string, unknown>) => void
  now: () => number
  /** 拉到新消息 → 台账（harvest 的 record；chatName 用搜索自带会话名） */
  record: (
    m: RawMsg,
    chatId: string,
    chatType: 'p2p' | 'group',
    chatName?: string,
  ) => LedgerEntry | null
}) {
  const cfg = deps.config

  const readSizes = (): Record<string, number> => {
    const v = readGatewayState(deps.stateFile).assistantGroupSizes
    return typeof v === 'object' && v !== null
      ? Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number'))
      : {}
  }
  const dayKey = (t: number): string => new Date(t).toLocaleDateString('sv-SE')

  /** 白名单无论人数都全量看（语义 12-04 改：原「唯一轮询面」→「强制小群」） */
  const isSmallWith = (sizes: Record<string, number>, chatId: string): boolean =>
    cfg.groupWhitelist.includes(chatId) ||
    (sizes[chatId] !== undefined && sizes[chatId] >= 0 && sizes[chatId] <= cfg.groupMaxMembers)

  /** 单查一个群的人数（GET /open-apis/im/v1/chats/<id>）。user_count="-1"
   *  （超大群）/api 挂/解析失败 → -1 = 按大群处理 */
  const fetchGroupSize = async (chatId: string): Promise<number> => {
    const out = await deps.run(['api', 'GET', `/open-apis/im/v1/chats/${chatId}`, '--as', 'user'])
    let n = -1
    if (out !== null) {
      try {
        const j = JSON.parse(out) as { data?: { user_count?: unknown } }
        // 实测 user_count 是字符串（"130" / "-1"）
        if (typeof j.data?.user_count === 'string' && j.data.user_count !== '') {
          const v = Number(j.data.user_count)
          if (Number.isFinite(v)) n = v
        }
      } catch {
        // 单群失败不拖整轮：-1 按大群
      }
    }
    return n
  }

  /** 搜索结果遇到人数未知的群（不在 sizes 缓存，当天新建群典型）→ 当轮单查
   *  一次补进缓存，使该群立刻按真实人数分级（12-07 方案：当天新群的背景
   *  消息当天有通道收，不用等第二天的名单刷新）。写入本地 sizes 与 state
   *  的 assistantGroupSizes（同轮同群只查一次：写入后不再 undefined），不
   *  动 assistantGroupSizesDay——天级全量刷新照旧。失败记 -1 按大群，不
   *  重试不打断当轮。
   *
   *  顺序保证（先补查、再判定，不丢不双记）：本轮补查过的群（late 集合，
   *  poll 创建、@我/本人两通道轮级共享）在搜索通道不跳过、仍入账——poll
   *  的 split 快照先于搜索通道执行，该群本轮进不了小群全量名单，跳过会让
   *  本该收到的 @我/本人消息丢一轮；台账 message_id 去重保证下一轮全量通道
   *  拉到同条不双记，下一轮起 split 读到新 sizes、搜索通道恢复常规跳过。
   *  白名单不补查（isSmallWith 不看人数）。 */
  const ensureGroupSize = async (
    sizes: Record<string, number>,
    late: Set<string>,
    chatId: string,
  ): Promise<void> => {
    late.add(chatId)
    sizes[chatId] = await fetchGroupSize(chatId)
    writeGatewayState(deps.stateFile, { assistantGroupSizes: { ...sizes } })
    deps.log({ ev: 'assistant_group_late_size', chat_id: chatId, count: sizes[chatId] })
  }

  /** 刷一遍群名单与人数（每天一次，ensureGroupSizes 控制）。rows = 已拉到的
   *  群行（省一次 chat-list） */
  const refreshGroupSizes = async (rows?: ChatRow[]): Promise<void> => {
    let groupRows = rows?.filter((r) => r.isGroup)
    if (groupRows === undefined) {
      const out = await deps.run([
        'im',
        '+chat-list',
        '--as',
        'user',
        '--types',
        'group',
        '--page-size',
        '100',
        '--page-all',
      ])
      groupRows = out === null ? [] : parseChats(out).filter((r) => r.isGroup)
    }
    const sizes: Record<string, number> = {}
    for (const r of groupRows) {
      sizes[r.chat_id] = await fetchGroupSize(r.chat_id)
    }
    writeGatewayState(deps.stateFile, {
      assistantGroupSizes: sizes,
      assistantGroupSizesDay: dayKey(deps.now()),
    })
    deps.log({ ev: 'assistant_group_sizes', groups: groupRows.length })
  }

  // 并发合并：启动块（异步）与开工 kickoff 可能同时要刷（178 群逐查 71 秒），
  // 后来者等同一轮完成，不重复逐查；完成后清门闩（下一天能再刷）
  let refreshing: Promise<void> | null = null
  const ensureGroupSizes = async (rows?: ChatRow[]): Promise<void> => {
    if (readGatewayState(deps.stateFile).assistantGroupSizesDay === dayKey(deps.now())) return
    if (refreshing === null) {
      refreshing = refreshGroupSizes(rows).finally(() => {
        refreshing = null
      })
    }
    await refreshing
  }

  /** 小群（全量 harvest）与大群（只看 @我）的分账名单 */
  const split = (): { small: string[]; big: string[] } => {
    const sizes = readSizes()
    const small: string[] = []
    const big: string[] = []
    for (const id of new Set([...Object.keys(sizes), ...cfg.groupWhitelist])) {
      if (isSmallWith(sizes, id)) small.push(id)
      else big.push(id)
    }
    return { small, big }
  }

  /** 一轮 @我 收录：跨所有群一次搜索 → mentions 含本人且属于大群才入账。
   *  全局水位线 + 10 分钟重叠窗（搜索索引延迟），重查靠台账去重 */
  const harvestAtMe = async (late: Set<string>): Promise<number> => {
    const sizes = readSizes()
    const atMeWm = readGatewayState(deps.stateFile).assistantAtMe
    const prev = typeof atMeWm === 'number' ? atMeWm : deps.now() - cfg.pollMinutes * 60_000
    const { msgs, maxAt } = await searchGroupMessages(
      deps.run,
      isoLocal(prev - OVERLAP_MIN * 60_000),
      ['--is-at-me', '--chat-type', 'group'],
    )
    let n = 0
    for (const m of msgs) {
      if (!m.mentionIds.includes(deps.openId)) continue // 仅 @所有人
      if (sizes[m.chat_id] === undefined && !cfg.groupWhitelist.includes(m.chat_id))
        await ensureGroupSize(sizes, late, m.chat_id)
      if (isSmallWith(sizes, m.chat_id) && !late.has(m.chat_id)) continue // 小群/白名单已全量收，防双记（本轮补查的群放行，见 ensureGroupSize）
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
        'group',
        m.chat_name === '' ? undefined : m.chat_name,
      )
      if (entry !== null) n++
    }
    if (maxAt > 0) writeGatewayState(deps.stateFile, { assistantAtMe: maxAt })
    return n
  }

  /** 一轮本人群消息收录（12-04 15:44 拍板：本人回复要触发助手——大群里
   *  @我 搜索看不到自己说的话）：--sender 单独搜一次，只收大群/未知群
   *  （小群已全量拉，跳过防双记，与 @我 搜索同口径）；水位线独立
   *  （assistantMine）。搜索失败返回 0，不影响其他通道 */
  const harvestMyGroups = async (late: Set<string>): Promise<number> => {
    const sizes = readSizes()
    const mineWm = readGatewayState(deps.stateFile).assistantMine
    const prev = typeof mineWm === 'number' ? mineWm : deps.now() - cfg.pollMinutes * 60_000
    const { msgs, maxAt } = await searchGroupMessages(
      deps.run,
      isoLocal(prev - OVERLAP_MIN * 60_000),
      ['--sender', deps.openId, '--chat-type', 'group'],
    )
    let n = 0
    for (const m of msgs) {
      if (sizes[m.chat_id] === undefined && !cfg.groupWhitelist.includes(m.chat_id))
        await ensureGroupSize(sizes, late, m.chat_id)
      if (isSmallWith(sizes, m.chat_id) && !late.has(m.chat_id)) continue // 小群/白名单已全量收，防双记（本轮补查的群放行，见 ensureGroupSize）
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
        'group',
        m.chat_name === '' ? undefined : m.chat_name,
      )
      if (entry !== null) n++
    }
    if (maxAt > 0) writeGatewayState(deps.stateFile, { assistantMine: maxAt })
    return n
  }

  return { ensureGroupSizes, split, harvestAtMe, harvestMyGroups }
}
