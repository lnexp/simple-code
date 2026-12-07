import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AssistantConfig } from '../src/gateway-assistant.ts'
import { createAssistantPipeline } from '../src/gateway-assistant-pipeline.ts'
import type { GatewayServer } from '../src/gateway-serve.ts'

/**
 * 表情收割（docs/proposals/personal-assistant.md §6.1 定案 #19，12-04）：
 * 每轮对近 24h 台账消息 im reactions batch_query，只记 A（别人点我的，
 * 不单独叫醒）与 B（我点别人的，叫醒）。lark-cli 与窗口送达注入假的。
 * batch_query 形状是 2026-12-04 实测：data.success_msg_reaction_details、
 * action_time 是秒字符串、单次 queries 上限 20 条。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const minute = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))

const cfg = (folder: string): AssistantConfig => ({
  folder,
  hours: { start: minute('09:00'), end: minute('19:00') },
  workdays: [1, 2, 3, 4, 5],
  groupWhitelist: [],
  groupMaxMembers: 30,
  pollMinutes: 5,
})

/** 台账条目（12-04 实测字段形态） */
const entry = (over: Record<string, unknown>): Record<string, unknown> => ({
  message_id: 'om_x',
  chat_id: 'oc_p2p_he',
  chat_type: 'p2p',
  chat_name: '张三',
  sender_id: 'ou_he',
  sender: '张三',
  msg_type: 'text',
  content: '什么时候上线',
  create_time: Date.parse('2026-12-04T09:00:00'),
  arrival_time: Date.parse('2026-12-04T09:00:30'),
  status: 'dispatched',
  ...over,
})

/** batch_query 返回 message_reaction_items 里的一个表情（action_time 秒字符串） */
const rx = (operator: string, emoji: string, at: string): Record<string, unknown> => ({
  action_time: at,
  emoji_type: emoji,
  operator: { operator_id: operator, operator_type: 'user' },
})

const harness = (o: {
  /** 预置台账行（inbox.jsonl） */
  inbox?: Array<Record<string, unknown>>
  /** message_id → 表情列表（fake 服务端数据） */
  reactions?: Record<string, Array<Record<string, unknown>>>
  /** batch_query 全部失败 */
  reactionsFail?: boolean
  deliverOk?: boolean | null
}) => {
  const d = mkdtempSync(join(tmpdir(), 'sc-rx-'))
  dirs.push(d)
  const folder = join(d, 'assistant')
  if (o.inbox !== undefined) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, 'inbox.jsonl'),
      o.inbox.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    )
  }
  let clock = Date.parse('2026-12-04T10:30:00') // 周五，工作时段内
  const deliverOk: boolean | null = o.deliverOk === null ? null : (o.deliverOk ?? true)
  const runs: string[][] = []
  const delivers: string[] = []
  const events: Array<Record<string, unknown>> = []
  const pipeline = createAssistantPipeline({
    config: cfg(folder),
    stateFile: join(d, 'assistant-state.json'),
    openId: 'ou_me',
    server: {
      deliver: async (_target: string, make: (ref: number) => object) => {
        const m = make(1) as { text: string }
        delivers.push(m.text)
        return deliverOk === null ? null : { type: 'ack' as const, ref: 1, ok: deliverOk }
      },
    } as unknown as GatewayServer,
    log: (ev) => events.push(ev),
    run: async (args) => {
      runs.push(args)
      const j = args.join(' ')
      if (j.startsWith('im reactions batch_query')) {
        if (o.reactionsFail) return null
        const data = JSON.parse(args[args.indexOf('--data') + 1]!) as {
          queries: Array<{ message_id: string }>
        }
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            fail_msg_reaction_details: [],
            success_msg_reaction_counts: [],
            success_msg_reaction_details: data.queries.map((q) => ({
              has_more: false,
              message_id: q.message_id,
              message_reaction_items: o.reactions?.[q.message_id] ?? [],
            })),
          },
        })
      }
      if (j.includes('+chat-list'))
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: { chats: [], has_more: false },
        })
      if (j.includes('+messages-search'))
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: { has_more: false, messages: [], page_token: null, total: 0 },
        })
      return null
    },
    now: () => clock,
  })
  const readRows = (): Array<Record<string, unknown>> =>
    readFileSync(join(folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  return {
    d,
    folder,
    pipeline,
    runs,
    delivers,
    events,
    setClock: (t: number) => (clock = t),
    inbox: () => readRows(),
    reactionEntries: () => readRows().filter((e) => e.msg_type === 'reaction'),
  }
}

describe('表情收割（定案 #19）', () => {
  it('四种组合只记两种：别人点我的（A）与我点别人的（B）；我点自己、别人互点不记', async () => {
    const h = harness({
      inbox: [
        entry({ message_id: 'om_mine', sender_id: 'ou_me', sender: '我', content: '看下这个方案' }),
        entry({ message_id: 'om_he', content: '什么时候上线' }),
      ],
      reactions: {
        // om_mine：别人点（A）+ 我点自己（不记）
        om_mine: [rx('ou_he', 'OK', '1796378491'), rx('ou_me', 'THUMBSUP', '1796378492')],
        // om_he：我点（B）+ 别人互点（不记）
        om_he: [rx('ou_me', 'Get', '1796378493'), rx('ou_zh', 'Get', '1796378494')],
      },
    })
    await h.pipeline.poll()
    const rows = h.reactionEntries()
    expect(rows).toHaveLength(2)
    expect(rows.find((e) => e.message_id === 'om_mine#ou_he#OK')).toMatchObject({
      chat_id: 'oc_p2p_he',
      chat_name: '张三',
      sender_id: 'ou_he',
      sender: '张三', // 点的人发过消息 → 从台账取名，不打 API
      content: '对你的「看下这个方案」点了 OK',
      create_time: 1796378491 * 1000, // action_time 秒 → 台账 ms
      // B 类（om_he 上我点的）叫醒了本轮投递，A 类一并投出（定案 #19）
      status: 'dispatched',
    })
    expect(rows.find((e) => e.message_id === 'om_he#ou_me#Get')).toMatchObject({
      sender_id: 'ou_me',
      sender: '我',
      content: '对张三的「什么时候上线」点了 Get',
      status: 'dispatched', // B 叫醒、本轮投出
    })
    const ev = h.events.find((e) => e.ev === 'assistant_reactions')
    expect(ev).toMatchObject({ queried: 2, batches: 1, newA: 1, newB: 1, failed: 0 })
  })

  it('去重：同一表情第二轮不重记', async () => {
    const h = harness({
      inbox: [entry({ message_id: 'om_mine', sender_id: 'ou_me', sender: '我' })],
      reactions: { om_mine: [rx('ou_he', 'OK', '1796378491')] },
    })
    await h.pipeline.poll()
    await h.pipeline.poll()
    expect(h.reactionEntries()).toHaveLength(1)
    const ev = h.events.filter((e) => e.ev === 'assistant_reactions')
    expect(ev[ev.length - 1]).toMatchObject({ newA: 0, newB: 0 })
  })

  it('24h 窗口外不查：cutoff 之前的消息不进 batch_query，reaction 条目（复合 id）也不进', async () => {
    const h = harness({
      inbox: [
        entry({ message_id: 'om_old', create_time: Date.parse('2026-12-03T09:00:00') }),
        entry({ message_id: 'om_new', create_time: Date.parse('2026-12-03T10:31:00') }),
        entry({ message_id: 'om_mine#ou_he#OK', msg_type: 'reaction', sender_id: 'ou_he' }),
      ],
      reactions: {},
    })
    await h.pipeline.poll()
    const queried = h.runs
      .filter((a) => a.join(' ').startsWith('im reactions batch_query'))
      .flatMap(
        (a) =>
          (JSON.parse(a[a.indexOf('--data') + 1]!) as { queries: Array<{ message_id: string }> })
            .queries,
      )
      .map((q) => q.message_id)
    expect(queried).toEqual(['om_new']) // clock 10-04T10:30，cutoff 10-03T10:30
    expect(queried).not.toContain('om_old')
    expect(queried).not.toContain('om_mine#ou_he#OK')
  })

  it('批次切分：45 条窗口内消息 → 3 批（20+20+5）', async () => {
    const h = harness({
      inbox: Array.from({ length: 45 }, (_, i) =>
        entry({ message_id: `om_${i}`, create_time: Date.parse('2026-12-04T09:00:00') + i * 1000 }),
      ),
      reactions: {},
    })
    await h.pipeline.poll()
    const sizes = h.runs
      .filter((a) => a.join(' ').startsWith('im reactions batch_query'))
      .map(
        (a) => (JSON.parse(a[a.indexOf('--data') + 1]!) as { queries: unknown[] }).queries.length,
      )
    expect(sizes).toEqual([20, 20, 5])
  })

  it('batch_query 失败：该轮不炸、日志记 failed，台账与投递照常', async () => {
    const h = harness({
      inbox: [
        entry({ message_id: 'om_mine', sender_id: 'ou_me', sender: '我' }),
        entry({ ...entry({ message_id: 'om_new' }), status: 'pending' }),
      ],
      reactionsFail: true,
    })
    const ok = await h.pipeline.poll()
    expect(ok).toBe(true)
    expect(h.events.find((e) => e.ev === 'assistant_reactions')).toMatchObject({
      queried: 2,
      failed: 1,
    })
    expect(h.reactionEntries()).toHaveLength(0)
    expect(h.delivers).toHaveLength(1) // 普通消息照常投
  })
})

describe('表情投递（A 不单独叫醒，B 叫醒）', () => {
  it('只有 A 类 pending：不投，留着等下一批', async () => {
    const h = harness({
      inbox: [entry({ message_id: 'om_mine', sender_id: 'ou_me', sender: '我' })],
      reactions: { om_mine: [rx('ou_he', 'OK', '1796378491')] },
    })
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(0)
    expect(h.reactionEntries()[0]).toMatchObject({ status: 'pending' })
  })

  it('A + 普通消息一起：投一条 turn，两者都 markDispatched', async () => {
    const h = harness({
      inbox: [
        entry({ message_id: 'om_mine', sender_id: 'ou_me', sender: '我' }),
        entry({ message_id: 'om_new', status: 'pending', content: '服务器又挂了' }),
      ],
      reactions: { om_mine: [rx('ou_he', 'OK', '1796378491')] },
    })
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(1)
    expect(h.delivers[0]).toContain('服务器又挂了')
    expect(h.delivers[0]).toContain('点了 OK')
    const after = h.inbox()
    expect(after.find((e) => e.message_id === 'om_new')).toMatchObject({ status: 'dispatched' })
    expect(after.find((e) => e.message_id === 'om_mine#ou_he#OK')).toMatchObject({
      status: 'dispatched',
    })
  })

  it('只有 B 类 pending：投出', async () => {
    const h = harness({
      inbox: [entry({ message_id: 'om_he', content: '什么时候上线' })],
      reactions: { om_he: [rx('ou_me', 'Get', '1796378493')] },
    })
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(1)
    expect(h.delivers[0]).toContain('对张三的「什么时候上线」点了 Get')
    expect(h.reactionEntries()[0]).toMatchObject({ status: 'dispatched' })
  })
})
