import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AssistantConfig } from '../src/gateway-assistant.ts'
import { createAssistantPipeline } from '../src/gateway-assistant-pipeline.ts'
import type { GatewayServer } from '../src/gateway-serve.ts'

/**
 * 快查（定案 #20，docs/proposals/personal-assistant.md §6.1）：工作时段内
 * 每 30 秒一次无关键词时间窗搜索（+messages-search 一次覆盖全部会话），
 * 收录口径与 5 分钟全量轮询逐条一致；投递串行、开工门、时段外不跑。
 * lark-cli 与窗口送达全部注入假的——与 gateway-assistant.test.ts 同款，
 * 仅留快查所需。真链路 e2e 见 gateway-e2e.test.ts。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const chatListJson = (chats: Array<Record<string, unknown>>) =>
  JSON.stringify({ ok: true, identity: 'user', data: { chats, has_more: false } })

/** 搜索结果行（12-04 实测：自带 chat_type；p2p 行没有 chat_name） */
const smsg = (over: Record<string, unknown>): Record<string, unknown> => ({
  chat_id: 'oc_small',
  chat_type: 'group',
  chat_name: '小群',
  content: '在吗',
  create_time: '2026-12-04 10:26',
  deleted: false,
  message_id: 'om_q',
  msg_type: 'text',
  sender: { id: 'ou_he', id_type: 'open_id', name: '张三', sender_type: 'user' },
  ...over,
})

/** chat-messages-list 行（与 gateway-assistant.test.ts 的 msg 同款） */
const lmsg = (over: Record<string, unknown>): Record<string, unknown> => ({
  chat_id: 'oc_p2p_he',
  content: '什么时候上线',
  create_time: '2026-12-04 10:27',
  deleted: false,
  message_id: 'om_d',
  msg_type: 'text',
  sender: { id: 'ou_he', id_type: 'open_id', name: '张三', sender_type: 'user' },
  ...over,
})

const toEpoch = (create_time: string): number => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(create_time)
  return new Date(
    Number(m![1]),
    Number(m![2]) - 1,
    Number(m![3]),
    Number(m![4]),
    Number(m![5]),
  ).getTime()
}

const minute = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))

const cfg = (over: Partial<AssistantConfig> = {}): AssistantConfig => ({
  folder: 'PLACEHOLDER',
  hours: { start: minute('09:00'), end: minute('19:00') },
  workdays: [1, 2, 3, 4, 5],
  groupWhitelist: [],
  groupMaxMembers: 30,
  pollMinutes: 5,
  ...over,
})

/** 组装 pipeline 的测试底座（快查所需子集）：预置当天已完成开工（kickoffDay
 *  = 今天，除非传 kickoffDay 覆盖）→ tick 的投递门默认开 */
const harness = (o: {
  chats?: Array<Record<string, unknown>>
  messages?: Record<string, Array<Record<string, unknown>>>
  /** +messages-search 无关键词（快查）的假结果 */
  search?: Array<Record<string, unknown>>
  searchFail?: boolean
  /** 预置群人数缓存（assistantGroupSizes + day=今天，不触发逐群查询） */
  groupSizes?: Record<string, number>
  kickoffDay?: string
  groupWhitelist?: string[]
  /** 第一次 deliver 挂起，releaseDeliver 手动放行（并发用例） */
  deliverHold?: boolean
  /** 第二次起的 +chat-list 挂起（第一次留给启动块喂 rememberP2p），
   *  releaseList 放行（kickoff 进行中用例） */
  listHold?: boolean
}) => {
  const d = mkdtempSync(join(tmpdir(), 'sc-quick-'))
  dirs.push(d)
  const folder = join(d, 'assistant')
  const messages = { ...(o.messages ?? {}) }
  const runs: string[][] = []
  const delivers: Array<{ folder: string; text: string }> = []
  const events: Array<Record<string, unknown>> = []
  const stateFile = join(d, 'assistant-state.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      assistantKickoffDay: o.kickoffDay ?? '2026-12-04',
      ...(o.groupSizes !== undefined
        ? { assistantGroupSizes: o.groupSizes, assistantGroupSizesDay: '2026-12-04' }
        : {}),
    }),
    'utf8',
  )
  let clock = Date.parse('2026-12-04T10:30:00') // 周五 10:30，工作时段内
  let releaseDeliver: (() => void) | null = null
  let releaseList: (() => void) | null = null
  let listCalls = 0
  const pipeline = createAssistantPipeline({
    config: cfg({ folder, groupWhitelist: o.groupWhitelist ?? [] }),
    stateFile,
    openId: 'ou_me',
    server: {
      deliver: async (target: string, make: (ref: number) => object) => {
        const m = make(1) as { folder: string; text: string }
        delivers.push({ folder: target, text: m.text })
        if (o.deliverHold === true && releaseDeliver === null)
          await new Promise<void>((r) => {
            releaseDeliver = r
          })
        return { type: 'ack' as const, ref: 1, ok: true }
      },
    } as unknown as GatewayServer,
    log: (ev: Record<string, unknown>) => {
      events.push(ev)
    },
    run: async (args) => {
      listCalls += args.includes('+chat-list') ? 1 : 0
      if (o.listHold === true && args.includes('+chat-list') && listCalls >= 2)
        await new Promise<void>((r) => {
          releaseList = r
        })
      runs.push(args)
      const j = args.join(' ')
      if (j.includes('+messages-search')) {
        // 快查 = 无关键词搜索（不带 --is-at-me/--sender）；@我/本人搜索返回空
        if (!args.includes('--is-at-me') && !args.includes('--sender')) {
          if (o.searchFail === true) return null
          const si = args.indexOf('--start')
          const from = si >= 0 ? Date.parse(args[si + 1]!) : 0
          const rows = (o.search ?? []).filter((m) => toEpoch(String(m.create_time)) >= from)
          return JSON.stringify({
            ok: true,
            identity: 'user',
            data: { has_more: false, messages: rows, page_token: null, total: rows.length },
          })
        }
        return JSON.stringify({ ok: true, identity: 'user', data: { messages: [] } })
      }
      if (j.includes('+chat-list')) return chatListJson(o.chats ?? [])
      if (j.includes('+chat-messages-list')) {
        const id = args[args.indexOf('--chat-id') + 1] ?? ''
        const si = args.indexOf('--start')
        const from = si >= 0 ? Date.parse(args[si + 1]!) : 0
        const asc = args[args.indexOf('--order') + 1] === 'asc'
        const size = Number(args[args.indexOf('--page-size') + 1] ?? 50)
        const ti = args.indexOf('--page-token')
        const offset = ti >= 0 ? Number(args[ti + 1]!) : 0
        const at = (m: Record<string, unknown>) => toEpoch(String(m.create_time))
        const rows = (messages[id] ?? [])
          .filter((m) => at(m) >= from)
          .sort((a, b) => (asc ? at(a) - at(b) : at(b) - at(a)))
        const page = rows.slice(offset, offset + size)
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            has_more: offset + size < rows.length,
            page_token: offset + size < rows.length ? String(offset + size) : null,
            messages: page,
          },
        })
      }
      return null
    },
    now: () => clock,
  })
  const readState = (): Record<string, unknown> =>
    existsSync(stateFile)
      ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>)
      : {}
  return {
    d,
    folder,
    stateFile,
    pipeline,
    runs,
    delivers,
    events,
    readState,
    inbox: () =>
      existsSync(join(folder, 'inbox.jsonl'))
        ? (readFileSync(join(folder, 'inbox.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean) as string[])
        : [],
    setClock: (t: number) => (clock = t),
    setMessages: (next: Record<string, Array<Record<string, unknown>>>) => {
      for (const k of Object.keys(messages)) delete messages[k]
      Object.assign(messages, next)
    },
    releaseDeliver: () => releaseDeliver?.(),
    releaseList: () => releaseList?.(),
  }
}

/** 等启动块的异步 chat-list 跑完（rememberP2p 在那里喂快查） */
const settle = () => new Promise((r) => setTimeout(r, 10))

const waitFor = async (cond: () => boolean, ms = 2000): Promise<void> => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('快查收录口径（与全量轮询逐条一致）', () => {
  it('已知 user-p2p 私聊收且立即投；机器人私聊不收', async () => {
    const h = harness({
      chats: [
        { chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' },
        { chat_id: 'oc_bot', name: '小飞', chat_mode: 'p2p', p2p_target_type: 'bot' },
      ],
      search: [
        smsg({
          message_id: 'om_q1',
          chat_id: 'oc_p2p_he',
          chat_type: 'p2p',
          chat_name: '', // p2p 行实测无 chat_name → 落回 names 缓存
          content: '什么时候上线',
        }),
        smsg({ message_id: 'om_q2', chat_id: 'oc_bot', chat_type: 'p2p', content: '/推送 关' }),
      ],
    })
    await settle()
    await h.pipeline.tick()
    expect(h.inbox().length).toBe(1)
    expect(JSON.parse(h.inbox()[0]!).message_id).toBe('om_q1')
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]!.text).toContain('私聊「张三」')
    expect(JSON.parse(h.inbox()[0]!).status).toBe('dispatched')
  })

  it('小群全收；白名单大群也全收', async () => {
    const h = harness({
      groupSizes: { oc_small: 5, oc_wl: 200 },
      groupWhitelist: ['oc_wl'],
      search: [
        smsg({ message_id: 'om_s', chat_id: 'oc_small', chat_name: '小群' }),
        smsg({ message_id: 'om_w', chat_id: 'oc_wl', chat_name: '白名单群' }),
      ],
    })
    await settle()
    await h.pipeline.tick()
    expect(
      h
        .inbox()
        .map((l) => JSON.parse(l).message_id)
        .sort(),
    ).toEqual(['om_s', 'om_w'])
    expect(h.delivers.length).toBe(1)
  })

  it('大群：非 @我非本人不收；@我收、本人发言收', async () => {
    const h = harness({
      groupSizes: { oc_big: 100 },
      search: [
        smsg({ message_id: 'om_b1', chat_id: 'oc_big', chat_name: '大群', content: '与我无关' }),
        smsg({
          message_id: 'om_b2',
          chat_id: 'oc_big',
          chat_name: '大群',
          content: '@我 看下这个',
          mentions: [{ id: 'ou_me', key: '@_user_1', name: '李四' }],
        }),
        smsg({
          message_id: 'om_b3',
          chat_id: 'oc_big',
          chat_name: '大群',
          content: '我说的话',
          sender: { id: 'ou_me', id_type: 'open_id', name: '李四', sender_type: 'user' },
        }),
      ],
    })
    await settle()
    await h.pipeline.tick()
    expect(
      h
        .inbox()
        .map((l) => JSON.parse(l).message_id)
        .sort(),
    ).toEqual(['om_b2', 'om_b3'])
  })

  it('全量轮询已记过的同一条不重复入账（台账 message_id 去重）', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [lmsg({ message_id: 'om_dup', content: '同一条' })] },
      search: [
        smsg({ message_id: 'om_dup', chat_id: 'oc_p2p_he', chat_type: 'p2p', content: '同一条' }),
      ],
    })
    await settle()
    await h.pipeline.poll()
    expect(h.inbox().length).toBe(1)
    await h.pipeline.tick()
    expect(h.inbox().length).toBe(1) // 不重复入账
    expect(h.delivers.length).toBe(1) // poll 投过，快查没再投
  })
})

describe('投递约束（定案 #20 §6.1 ①②）', () => {
  it('快查与 poll 并发投递：deliverTurn 对同一条只调一次', async () => {
    const h = harness({
      deliverHold: true,
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [lmsg({ message_id: 'om_d', content: '什么时候上线' })] },
      search: [
        smsg({ message_id: 'om_c', chat_id: 'oc_p2p_he', chat_type: 'p2p', content: '快查先到' }),
      ],
    })
    await settle()
    const t1 = h.pipeline.tick() // 快查记 om_c → 投递挂起（ack 未回）
    await waitFor(() => h.delivers.length === 1)
    const t2 = h.pipeline.poll() // poll 记 om_d → 投递排队等锁
    await waitFor(() => h.inbox().some((l) => l.includes('om_d')))
    h.releaseDeliver() // 快查的事务完成（om_c dispatched）；poll 醒来重读台账
    await Promise.all([t1, t2])
    expect(h.delivers.length).toBe(2)
    expect(h.delivers[0]!.text).toContain('快查先到')
    expect(h.delivers[1]!.text).toContain('什么时候上线')
    expect(h.delivers[1]!.text).not.toContain('快查先到') // om_c 没被投第二次
  })

  it('当天开工未完成：快查只记台账不投，开工后正常投', async () => {
    const h = harness({
      kickoffDay: '2026-12-03', // 昨天没开过工
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      search: [
        smsg({ message_id: 'om_k', chat_id: 'oc_p2p_he', chat_type: 'p2p', content: '开工前' }),
      ],
    })
    await settle()
    await h.pipeline.tick()
    expect(h.delivers.length).toBe(0)
    expect(JSON.parse(h.inbox()[0]!).status).toBe('pending')
    await h.pipeline.tickSchedule() // 开工消化（kickoff turn 带上 om_k）
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]!.text).toContain('开工')
    expect(h.delivers[0]!.text).toContain('开工前')
  })

  it('kickoff 进行中：快查只记不投，等开工 turn 一起消化', async () => {
    const h = harness({
      listHold: true, // 挡住 kickoff 的 poll（挂在 chat-list）
      kickoffDay: '2026-12-03', // 未开工 → tickSchedule 才会进 kickoff 流程
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      search: [
        smsg({ message_id: 'om_kb', chat_id: 'oc_p2p_he', chat_type: 'p2p', content: '进行中' }),
      ],
    })
    await settle()
    const tk = h.pipeline.tickSchedule() // kickoffInFlight=true 后挂在 chat-list
    await h.pipeline.tick() // 快查照常记，但不开口
    expect(h.delivers.length).toBe(0)
    expect(JSON.parse(h.inbox()[0]!).message_id).toBe('om_kb')
    h.releaseList()
    await tk
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]!.text).toContain('进行中') // 开工 turn 带上了快查记的条目
  })
})

describe('节拍与水位线', () => {
  it('时段外不跑（无任何搜索调用）', async () => {
    const h = harness({ search: [smsg({ message_id: 'om_n' })] })
    await settle()
    h.setClock(Date.parse('2026-12-04T20:00:00')) // 时段外
    await h.pipeline.tick()
    expect(h.runs.some((a) => a.includes('+messages-search'))).toBe(false)
    expect(h.inbox().length).toBe(0)
    expect(h.readState().assistantQuick).toBeUndefined()
  })

  it('首启 --start = now − pollMinutes − 2 分钟重叠窗；水位线按批最大推进', async () => {
    const h = harness({
      search: [
        smsg({ message_id: 'om_a1', create_time: '2026-12-04 10:26' }),
        smsg({ message_id: 'om_a2', create_time: '2026-12-04 10:28' }),
      ],
    })
    await settle()
    await h.pipeline.tick()
    const starts = h.runs
      .filter((a) => a.includes('+messages-search'))
      .map((a) => Date.parse(a[a.indexOf('--start') + 1]!))
    expect(starts[0]).toBe(toEpoch('2026-12-04 10:23')) // 10:30 − 5min − 2min
    expect(h.readState().assistantQuick).toBe(toEpoch('2026-12-04 10:28')) // 批最大
    await h.pipeline.tick() // 第二轮：--start = 水位线 − 2min
    const starts2 = h.runs
      .filter((a) => a.includes('+messages-search'))
      .map((a) => Date.parse(a[a.indexOf('--start') + 1]!))
    expect(starts2[1]).toBe(toEpoch('2026-12-04 10:26'))
  })

  it('搜索失败：返回 0 不抛、水位线不动、日志记一条；空跑成功不记日志', async () => {
    const h = harness({ searchFail: true })
    await settle()
    await expect(h.pipeline.tick()).resolves.toBeUndefined()
    expect(h.readState().assistantQuick).toBeUndefined()
    expect(h.events.some((e) => e.ev === 'assistant_quick' && e.ok === false)).toBe(true)
    const empty = harness({ search: [] })
    await settle()
    await empty.pipeline.tick()
    expect(empty.events.some((e) => e.ev === 'assistant_quick')).toBe(false) // 空跑不记
  })
})
