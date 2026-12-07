import { type AssistantConfig, inHours, kickoffTurn, pollTurn } from './gateway-assistant.ts'
import type { createLedger } from './gateway-assistant-ledger.ts'
import { isSilentReaction } from './gateway-assistant-reactions.ts'
import type { AssistantState } from './gateway-assistant-state.ts'
import type { GatewayServer } from './gateway-serve.ts'

/**
 * 个人助手的投递环节（从 pipeline 拆出，职责单一）：deliverTurn 发送 +
 * deliverPending 批次投递 + 投递事务互斥。
 *
 * 串行化（定案 #20 约束 ①）：快查 30 秒、全量轮询 5 分钟、实时通道会并发
 * 触发投递，而「读台账 → 投 → markDispatched」是事务——两路同时在等 ack
 * （最长 30 秒）时都按非 dispatched 取条目，同一批会投两次。互斥排队后，
 * 后者醒来重读台账（前者已 markDispatched → 空批自然跳过），同一条只投
 * 一次。onRealtime / kickoff 的投递段也走 serialized（pipeline 侧）。
 */

export type Ledger = ReturnType<typeof createLedger>

export function createDeliverSide(deps: {
  config: AssistantConfig
  openId: string
  server: GatewayServer
  ledger: Ledger
  state: AssistantState
  log: (ev: Record<string, unknown>) => void
  now?: () => number
}) {
  const cfg = deps.config
  const now = deps.now ?? Date.now
  const ledger = deps.ledger
  const state = deps.state

  let queue: Promise<unknown> = Promise.resolve()
  /** 投递事务互斥：fn 排队执行；fn 里必须重读台账（前面的事务可能已投走） */
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn)
    queue = p.catch(() => {})
    return p
  }

  const deliverTurn = async (text: string): Promise<boolean> => {
    const ack = await deps.server.deliver(cfg.folder, (ref) => ({
      type: 'send',
      ref,
      folder: cfg.folder,
      owner: '',
      text,
    }))
    const ok = ack?.ok === true
    deps.log({ ev: 'assistant_delivered', ok, len: text.length })
    return ok
  }

  /** 投递环节。开工欠账（kickoff 投递失败留下）存在且在时段内：台账全部
   *  未投条目用开工 turn 一次还清——不重跑全量拉取（3cf3192 回滚的回归），
   *  有欠账时也不另发 pollTurn 批次（两条 turn 会拆散晨报）。时段外不还
   *  欠账：条目留台账，第二天 kickoff 一并消化 */
  const deliverPending = (): Promise<void> =>
    serialized(async () => {
      if (state.readState().kickoffDebt && inHours(cfg, new Date(now()))) {
        const backlog = ledger.entries().filter((e) => e.status !== 'dispatched')
        // 条目已被实时消息等其他路径投完 → 欠账随之了结
        if (backlog.length === 0) {
          state.saveKickoffDebt(false)
          return
        }
        const ok = await deliverTurn(kickoffTurn(backlog))
        if (ok) {
          ledger.markDispatched(backlog.map((e) => e.message_id))
          state.saveKickoffDebt(false)
          deps.log({ ev: 'assistant_kickoff_debt_cleared', backlog: backlog.length })
        }
        return
      }
      const pending = ledger.entries().filter((e) => e.status === 'pending')
      // 本人条目也投（12-04 15:44）；A 类表情不单独叫醒（定案 #19）：
      // 叫醒 = 至少一条不是 A 类，叫醒时一并投
      if (!pending.some((e) => !isSilentReaction(e, deps.openId))) return
      const ok = await deliverTurn(pollTurn(pending))
      if (ok) ledger.markDispatched(pending.map((e) => e.message_id))
    })

  return { serialized, deliverTurn, deliverPending }
}
