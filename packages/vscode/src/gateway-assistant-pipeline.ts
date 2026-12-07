import {
  type AssistantConfig,
  type ChatRow,
  inHours,
  kickoffTurn,
  parseChats,
  pollTurn,
  scaffold,
} from './gateway-assistant.ts'
import { createDeliverSide } from './gateway-assistant-deliver.ts'
import { createGroupSide } from './gateway-assistant-groups.ts'
import { createHarvest } from './gateway-assistant-harvest.ts'
import { createQuick } from './gateway-assistant-quick.ts'
import { createReactionSide } from './gateway-assistant-reactions.ts'
import { createAssistantState } from './gateway-assistant-state.ts'
import type { FeishuMsg } from './gateway-core.ts'
import type { GatewayServer } from './gateway-serve.ts'

/** 每轮私聊拉最活跃的前 N 个会话（active_time 排序，新消息必然冒到头部；
 *  漏的只可能是单轮内 >N 个会话同时来消息，下一轮/开工兜底） */
const TOP_P2P = 20

/**
 * 个人助手管道（gateway-assistant.ts 的编排层）：轮询周期、实时群消息、
 * 开工消化、投递。纯逻辑（配置/文案/解析/scaffold）在 gateway-assistant.ts，
 * state 读写 / 消息收割 / 群分级各自拆在 gateway-assistant-{state,harvest,groups}.ts。
 *
 * 投递环节的「本人条目」规则（12-04 15:44 改）：本人消息也单独成批投递
 * ——助手得知道用户回复了什么，才能把一件事的来龙去脉拼完整。
 */

export type AssistantPipeline = ReturnType<typeof createAssistantPipeline>

export function createAssistantPipeline(deps: {
  config: AssistantConfig
  /** 网关自己的 state 目录下另开一份（不与 hub 的 keys 混一个大对象） */
  stateFile: string
  openId: string
  server: GatewayServer
  log: (ev: Record<string, unknown>) => void
  /** 跑一条 lark-cli 命令收 stdout 全量（真机是 runOnce；测试注入） */
  run: (args: string[]) => Promise<string | null>
  now?: () => number
}) {
  const cfg = deps.config
  const now = deps.now ?? Date.now
  const timers: NodeJS.Timeout[] = []

  scaffold(cfg.folder, deps.log)

  const state = createAssistantState({ stateFile: deps.stateFile })
  const hv = createHarvest({
    config: cfg,
    state,
    openId: deps.openId,
    run: deps.run,
    now,
  })
  const ledger = hv.ledger
  const groups = createGroupSide({
    config: cfg,
    stateFile: deps.stateFile,
    openId: deps.openId,
    run: deps.run,
    log: deps.log,
    now,
    record: hv.record,
  })
  const reactions = createReactionSide({
    config: cfg,
    openId: deps.openId,
    ledger,
    run: deps.run,
    log: deps.log,
    now,
  })

  // ── 投递（同遥控通道：server.deliver 到助手 folder 主任务） ────
  // 快查与全量轮询/实时通道会并发触发投递 → 拆出的 deliver side 带事务
  // 互斥，同一条只投一次（定案 #20 约束 ①）
  const dayKey = (t: number): string => new Date(t).toLocaleDateString('sv-SE')
  let kickoffInFlight = false
  const { serialized, deliverTurn, deliverPending } = createDeliverSide({
    config: cfg,
    openId: deps.openId,
    server: deps.server,
    ledger,
    state,
    log: deps.log,
    now,
  })

  // 快查（定案 #20）：30 秒无关键词搜索加速收消息，收录口径与全量轮询
  // 一致（gateway-assistant-quick.ts 头注释）；开工门/时段外的判定在 tick 里
  const quick = createQuick({
    config: cfg,
    stateFile: deps.stateFile,
    openId: deps.openId,
    run: deps.run,
    log: deps.log,
    now,
    record: hv.record,
    smallGroups: () => new Set(groups.split().small),
    kickoffBlocked: () => state.readState().kickoffDay !== dayKey(now()) || kickoffInFlight,
    deliverPending,
  })

  let pollInFlight = false
  /** 一个轮询周期：头部私聊 + 小群全量 + 大群 @我 + 大群本人消息。full = 开工前全量补拉（§9）。
   *  返回 false = 上一轮没跑完被防重入挡下（12-04 起每轮 ~170 次 lark-cli、
   *  顺序约 70 秒，与 5 分钟周期之间的余量靠它保住）。 */
  const poll = async (full: boolean, deferDelivery = false): Promise<boolean> => {
    if (pollInFlight) return false
    pollInFlight = true
    try {
      const listArgs = full
        ? [
            'im',
            '+chat-list',
            '--as',
            'user',
            '--types',
            'p2p,group',
            '--page-size',
            '100',
            '--page-all',
          ]
        : [
            'im',
            '+chat-list',
            '--as',
            'user',
            '--types',
            'p2p',
            '--sort',
            'active_time',
            '--page-size',
            String(TOP_P2P),
          ]
      const out = await deps.run(listArgs)
      if (out === null) return true
      const rows = parseChats(out)
      state.rememberNames(rows)
      quick.rememberP2p(rows) // 快查的已知 user-p2p 集合（top-20/全量名单）
      const p2p = rows.filter((r) => r.isUserP2P).map((r) => r.chat_id)
      // 群分级（12-04）：小群（白名单 + 人数 ≤ 上限）全量 harvest，大群只收 @我
      if (full) await groups.ensureGroupSizes(rows)
      const { small, big } = groups.split()
      let recorded = 0
      for (const id of p2p) recorded += await hv.harvest(id, 'p2p')
      for (const id of small) recorded += await hv.harvest(id, 'group')
      // 本轮补查过人数的群（轮级共享）：@我 通道补查写入 sizes 后，本人通道
      // readSizes() 重读能拿到新值，但判定放行靠这同一份 late——各持局部集合
      // 会让本人条目被当小群跳过、下一轮 initWatermark 早于消息时刻 → 永久丢
      const late = new Set<string>()
      const atMe = await groups.harvestAtMe(late)
      const mine = await groups.harvestMyGroups(late)
      await reactions.harvest()
      deps.log({
        ev: 'assistant_poll',
        full,
        chats: p2p.length + small.length + big.length,
        recorded,
        smallGroups: small.length,
        bigGroups: big.length,
        atMe,
        mine,
      })
      if (!deferDelivery) await deliverPending()
      return true
    } finally {
      pollInFlight = false
    }
  }

  /** 开工处理积压（§6.1 定案 #11：时段开始触发）——消化 = 一次模型调用，
   *  结果以助手轮末的 robot 推送发出（§6.5，零新机制） */
  const kickoff = async (): Promise<boolean> => {
    // 推迟批次投递：全部进开工 turn 一起消化（两条 turn 拆散晨报）
    if (!(await poll(true, true))) return false // 被并发轮询挡下 → 记欠账走常规轮询还
    // 投递段进互斥（约束 ①）：backlog 在临界区里重读——快查在 poll 期间
    // 记下的新条目一并进开工 turn，不会漏也不会拆成两条
    return serialized(async () => {
      const backlog = ledger.entries().filter((e) => e.status !== 'dispatched')
      if (backlog.length === 0) {
        deps.log({ ev: 'assistant_kickoff_empty' })
        return true
      }
      const ok = await deliverTurn(kickoffTurn(backlog))
      if (ok) {
        ledger.markDispatched(backlog.map((e) => e.message_id))
        state.saveKickoffDebt(false) // 隔天开工消化掉欠账剩余条目
      }
      deps.log({ ev: 'assistant_kickoff', backlog: backlog.length, delivered: ok })
      return ok
    })
  }

  const tickSchedule = async (): Promise<void> => {
    const t = now()
    if (!inHours(cfg, new Date(t))) return
    if (kickoffInFlight) return
    if (state.readState().kickoffDay === dayKey(t)) return
    kickoffInFlight = true
    state.saveKickoffDay(dayKey(t)) // 先记再干：崩溃也不重复消化同一天
    try {
      // 投递失败（folder 无窗口等）记开工欠账：常规轮询的投递环节还账。
      // 不回滚 kickoffDay——回滚会让下一轮 tick 重跑 kickoff 的全量拉取
      if (!(await kickoff())) state.saveKickoffDebt(true)
    } finally {
      kickoffInFlight = false
    }
  }

  /** bot 实时通道转来的非本人单聊消息（白名单群 @ 助手，§6.1）。本人在群
   *  里说的话由群轮询收录，这里保持丢弃（不双记） */
  const onRealtime = async (m: FeishuMsg): Promise<void> => {
    if (!cfg.groupWhitelist.includes(m.chat)) return
    if (m.from === deps.openId) return
    const entry = hv.record(
      {
        message_id: m.id,
        at: m.at,
        from: m.from,
        senderName: '',
        isApp: false,
        msg_type: 'text',
        content: m.text,
        deleted: false,
      },
      m.chat,
      'group',
    )
    if (entry === null) return
    deps.log({ ev: 'assistant_realtime', chat: m.chat })
    if (entry.status === 'pending') {
      // 投递段进互斥（约束 ①）：重读台账——等锁期间别的路径可能已投走
      await serialized(async () => {
        const pending = ledger.entries().filter((e) => e.status === 'pending')
        if (pending.length === 0) return
        if (await deliverTurn(pollTurn(pending)))
          ledger.markDispatched(pending.map((e) => e.message_id))
      })
    }
  }

  // 启动只拉全量名单（群名进缓存，实时消息可显示名字）+ 刷群人数分级——
  // 不收割：停机期间的消息由第一个周期（≤pollMinutes）捞 top-K、开工全量兜底
  void (async () => {
    const out = await deps.run([
      'im',
      '+chat-list',
      '--as',
      'user',
      '--types',
      'p2p,group',
      '--page-size',
      '100',
      '--page-all',
    ])
    if (out === null) return
    const rows: ChatRow[] = parseChats(out)
    state.rememberNames(rows)
    quick.rememberP2p(rows) // 启动全量名单喂快查的 user-p2p 集合
    await groups.ensureGroupSizes(rows)
  })()
  const t0 = setInterval(() => void poll(false), cfg.pollMinutes * 60_000)
  t0.unref?.()
  timers.push(t0)
  const s0 = setInterval(() => void tickSchedule(), 60_000)
  s0.unref?.()
  timers.push(s0)
  deps.log({
    ev: 'assistant_started',
    folder: cfg.folder,
    pollMinutes: cfg.pollMinutes,
    groups: cfg.groupWhitelist.length,
  })

  return {
    poll: () => poll(false),
    pollFull: () => poll(true),
    tickSchedule,
    onRealtime,
    tick: quick.tick,
    stop: () => {
      for (const t of timers) clearInterval(t)
      quick.stop()
    },
  }
}
