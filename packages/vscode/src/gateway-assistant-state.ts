import type { ChatRow } from './gateway-assistant.ts'
import { readGatewayState, writeGatewayState } from './gateway-core.ts'

/**
 * 个人助手管道的 state.json 读写（从 pipeline 拆出，职责单一）：水位线、
 * 开工标记、会话名缓存。网关 state 合并写（writeGatewayState），键带
 * assistant 前缀，不与 hub 的 keys 混一个大对象。
 */

export type AssistantState = ReturnType<typeof createAssistantState>

export function createAssistantState(deps: { stateFile: string }) {
  type AState = {
    watermarks: Record<string, number>
    kickoffDay: string
    kickoffDebt: boolean
    names: Record<string, string>
  }
  const readState = (): AState => {
    const j = readGatewayState(deps.stateFile)
    const w = j.assistantWatermarks
    const n = j.assistantNames
    const k = j.assistantKickoffDay
    return {
      watermarks:
        typeof w === 'object' && w !== null
          ? Object.fromEntries(Object.entries(w).filter(([, v]) => typeof v === 'number'))
          : {},
      kickoffDay: typeof k === 'string' ? k : '',
      kickoffDebt: j.assistantKickoffDebt === true,
      names:
        typeof n === 'object' && n !== null
          ? Object.fromEntries(Object.entries(n).filter(([, v]) => typeof v === 'string'))
          : {},
    }
  }
  const saveWatermarks = (w: Record<string, number>): void =>
    writeGatewayState(deps.stateFile, { assistantWatermarks: w })
  const saveKickoffDay = (day: string): void =>
    writeGatewayState(deps.stateFile, { assistantKickoffDay: day })
  const saveKickoffDebt = (on: boolean): void =>
    writeGatewayState(deps.stateFile, { assistantKickoffDebt: on })
  const saveNames = (n: Record<string, string>): void =>
    writeGatewayState(deps.stateFile, { assistantNames: n })

  const nameOf = (chatId: string): string => readState().names[chatId] ?? chatId
  const rememberNames = (rows: ChatRow[]): void => {
    const s = readState()
    const fresh = { ...s.names }
    let changed = false
    for (const r of rows) {
      if (fresh[r.chat_id] !== r.name) {
        fresh[r.chat_id] = r.name
        changed = true
      }
    }
    if (changed) saveNames(fresh)
  }

  /** 不取 max：高水位会压住同分钟更晚到的消息（同 catchUp 注释） */
  const advanceWatermark = (chatId: string, at: number): void => {
    const s = readState()
    if ((s.watermarks[chatId] ?? -1) >= at) return
    saveWatermarks({ ...s.watermarks, [chatId]: at })
  }

  /** 首启 = 现在往回一个轮询周期：不补更早的历史（同 catchUp §5.3 的语义），
   *  但盖住「网关刚起、上一轮还没跑」的缝——重启不触发它（水位线持久化） */
  const initWatermark = (chatId: string, pollMinutes: number, now: number): void => {
    const s = readState()
    if (s.watermarks[chatId] !== undefined) return
    saveWatermarks({ ...s.watermarks, [chatId]: now - pollMinutes * 60_000 })
  }

  return {
    readState,
    saveKickoffDay,
    saveKickoffDebt,
    nameOf,
    rememberNames,
    advanceWatermark,
    initWatermark,
  }
}
