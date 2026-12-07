import { toEpoch } from './gateway-assistant.ts'

/**
 * 个人助手的群消息搜索链路（docs/proposals/personal-assistant.md §6.1 群轮询器）：
 * +messages-search 的响应解析（12-04 atme.json 实测字段）与翻页骨架。
 * 两个消费方共用——@我 搜索（--is-at-me）与本人群消息搜索（--sender，
 * 12-04 15:44 拍板：本人回复也要触发助手），从 groups.ts 拆出来防文件超 300 行。
 */

/** 搜索的重叠窗：搜索索引延迟，重查的同窗条目靠台账去重 */
export const OVERLAP_MIN = 10
/** 每轮最多翻的页数（3×50，防失控） */
export const MAX_PAGES = 3

export type AtMeMsg = {
  message_id: string
  at: number
  chat_id: string
  /** 搜索结果自带 chat_type（group|p2p，12-04 实测）；p2p 行没有 chat_name */
  chat_type: string
  chat_name: string
  from: string
  senderName: string
  isApp: boolean
  msg_type: string
  content: string
  deleted: boolean
  /** mentions 里的 open_id；@所有人 = 空数组 */
  mentionIds: string[]
}

export const parseAtMe = (
  out: string,
): { msgs: AtMeMsg[]; hasMore: boolean; pageToken: string | null } => {
  let j: { ok?: unknown; data?: { messages?: unknown; has_more?: unknown; page_token?: unknown } }
  try {
    j = JSON.parse(out) as typeof j
  } catch {
    return { msgs: [], hasMore: false, pageToken: null }
  }
  if (j.ok !== true || !Array.isArray(j.data?.messages))
    return { msgs: [], hasMore: false, pageToken: null }
  const msgs: AtMeMsg[] = []
  for (const m of j.data.messages as Array<Record<string, unknown>>) {
    // create_time 分钟精度本地时间（"2026-12-01 15:24"），与 messages-list 同款
    if (typeof m.message_id !== 'string' || typeof m.create_time !== 'string') continue
    const at = toEpoch(m.create_time)
    if (at === null) continue
    const s =
      typeof m.sender === 'object' && m.sender !== null ? (m.sender as Record<string, unknown>) : {}
    msgs.push({
      message_id: m.message_id,
      at,
      chat_id: typeof m.chat_id === 'string' ? m.chat_id : '',
      chat_type: typeof m.chat_type === 'string' ? m.chat_type : '',
      chat_name: typeof m.chat_name === 'string' ? m.chat_name : '',
      from: typeof s.id === 'string' ? s.id : '',
      senderName: typeof s.name === 'string' ? s.name : '',
      isApp: s.id_type === 'app_id' || s.sender_type === 'app',
      msg_type: typeof m.msg_type === 'string' ? m.msg_type : 'text',
      content: typeof m.content === 'string' ? m.content : '',
      deleted: m.deleted === true,
      mentionIds: Array.isArray(m.mentions)
        ? m.mentions
            .map((x) =>
              typeof x === 'object' && x !== null ? (x as Record<string, unknown>).id : null,
            )
            .filter((x): x is string => typeof x === 'string')
        : [],
    })
  }
  return {
    msgs,
    hasMore: j.data.has_more === true,
    pageToken: typeof j.data.page_token === 'string' ? j.data.page_token : null,
  }
}

/** --start 带本地时区偏移的 ISO（实测形态 2026-12-04T10:00:00+08:00） */
export const isoLocal = (t: number): string => {
  const d = new Date(t)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0')
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  )
}

/** 跑一次群消息搜索、翻完页：maxAt 是全批最大时刻（含被调用方跳过的条目——
 *  水位线按「搜索返回了什么」推进，与收录判定无关，防重查）。ok=false =
 *  一页都没拿到（run 失败，快查要它区分失败与空窗）；调用方按 0 条处理，
 *  不影响其他通道 */
export async function searchGroupMessages(
  run: (args: string[]) => Promise<string | null>,
  start: string,
  extra: string[],
): Promise<{ msgs: AtMeMsg[]; maxAt: number; ok: boolean }> {
  let token: string | null = null
  let maxAt = -1
  let ok = false
  const msgs: AtMeMsg[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = [
      'im',
      '+messages-search',
      '--as',
      'user',
      ...extra,
      '--no-reactions',
      '--page-size',
      '50',
      '--start',
      start,
    ]
    if (token !== null) args.push('--page-token', token)
    const out = await run(args)
    if (out === null) break
    ok = true
    const p = parseAtMe(out)
    // 搜索结果不按时间排序（12-04 实测）：水位线取全批最大
    for (const m of p.msgs) if (m.at > maxAt) maxAt = m.at
    msgs.push(...p.msgs)
    if (!p.hasMore || p.pageToken === null) break
    token = p.pageToken
  }
  return { msgs, maxAt, ok }
}
