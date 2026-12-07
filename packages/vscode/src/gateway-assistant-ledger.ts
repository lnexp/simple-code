import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 个人助手台账（docs/proposals/personal-assistant.md §6.1）：助手 folder 内
 * inbox.jsonl，网关是唯一写方（append 记录 / markDispatched 改状态），助手
 * 会话只读。message_id 是去重键（飞书「至少发送一次」，轮询与实时重叠靠它）。
 * 状态语义：pending＝时段内待投递；noted＝时段外只记录（开工消化）；dispatched＝已投给助手主任务。
 */

export type LedgerStatus = 'pending' | 'noted' | 'dispatched'

export type LedgerEntry = {
  message_id: string
  chat_id: string
  /** p2p | group */
  chat_type: string
  /** 会话显示名（私聊=对方，群=群名）；解析不到时是 chat_id 本身 */
  chat_name: string
  sender_id: string
  /** 发送人显示名 */
  sender: string
  msg_type: string
  /** 图片是 [Image: file_key] 占位——file_key 就在正文里（12-03 实测） */
  content: string
  /** 发出时刻（epoch ms；轮询条目分钟精度） */
  create_time: number
  arrival_time: number
  status: LedgerStatus
}

const parseLine = (line: string): LedgerEntry | null => {
  try {
    const j = JSON.parse(line) as Record<string, unknown>
    if (typeof j.message_id !== 'string' || typeof j.status !== 'string') return null
    return {
      message_id: j.message_id,
      chat_id: String(j.chat_id ?? ''),
      chat_type: String(j.chat_type ?? ''),
      chat_name: String(j.chat_name ?? ''),
      sender_id: String(j.sender_id ?? ''),
      sender: String(j.sender ?? ''),
      msg_type: String(j.msg_type ?? ''),
      content: String(j.content ?? ''),
      create_time: typeof j.create_time === 'number' ? j.create_time : 0,
      arrival_time: typeof j.arrival_time === 'number' ? j.arrival_time : 0,
      status: j.status as LedgerStatus,
    }
  } catch {
    // 崩溃留下的半行：跳过（去重少一条旧 id，水位线兜底）
    return null
  }
}

const readAll = (file: string): LedgerEntry[] => {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map(parseLine)
    .filter((e): e is LedgerEntry => e !== null)
}

export function createLedger(file: string) {
  let entries = readAll(file)

  const flush = (): void => {
    mkdirSync(dirname(file), { recursive: true })
    // 原子替换（wake-store.ts saveWakeAlarms 同款）：整文件覆盖写一半被杀，
    // 留下的是写坏的台账；先写 tmp 再 rename，要么旧要么新
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(
      tmp,
      entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : ''),
    )
    renameSync(tmp, file)
  }

  return {
    has: (id: string): boolean => entries.some((e) => e.message_id === id),
    entries: (): readonly LedgerEntry[] => entries,
    append: (
      e: Omit<LedgerEntry, 'arrival_time' | 'status'>,
      status: LedgerStatus,
      arrivalTime: number,
    ): void => {
      entries.push({ ...e, arrival_time: arrivalTime, status })
      flush()
    },
    /** 投递成功后改状态（轮询批次 / 开工消化共用） */
    markDispatched: (ids: string[]): number => {
      const set = new Set(ids)
      let n = 0
      entries = entries.map((e) => {
        if (!set.has(e.message_id) || e.status === 'dispatched') return e
        n++
        return { ...e, status: 'dispatched' as const }
      })
      if (n > 0) flush()
      return n
    },
  }
}
