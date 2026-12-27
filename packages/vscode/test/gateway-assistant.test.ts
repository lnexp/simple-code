import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type AssistantConfig,
  inHours,
  kickoffTurn,
  pollTurn,
  readAssistantConfig,
} from '../src/gateway-assistant.ts'
import { createLedger, type LedgerEntry } from '../src/gateway-assistant-ledger.ts'
import { createAssistantPipeline } from '../src/gateway-assistant-pipeline.ts'
import type { FeishuMsg } from '../src/gateway-core.ts'
import type { GatewayServer } from '../src/gateway-serve.ts'

/**
 * 个人助手 M1（docs/proposals/personal-assistant.md §6.1/§8）：轮询（chat-list
 * 排序 + messages-list --start 水位线）、台账、白名单、开关三态、开工消化。
 * lark-cli 与窗口送达全部注入假的——真链路 e2e 见 gateway-e2e.test.ts。
 * 假 run 忠实模拟 --start 的服务端过滤（create_time < start 的不返回），
 * 否则水位线语义测不出来。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// 2026-12-03/04 实测的真实字段形态（chat-list / chat-messages-list user 身份）：
// --order 默认 desc（新的在前）、分页游标 data.page_token、--page-size 是字符串
const chatListJson = (chats: Array<Record<string, unknown>>) =>
  JSON.stringify({ ok: true, identity: 'user', data: { chats, has_more: false } })

const msg = (over: Record<string, unknown>): Record<string, unknown> => ({
  chat_id: 'oc_p2p_he',
  content: '什么时候上线',
  create_time: '2026-12-04 10:00',
  deleted: false,
  message_id: 'om_a',
  msg_type: 'text',
  sender: { id: 'ou_he', id_type: 'open_id', name: '张三', sender_type: 'user' },
  updated: false,
  ...over,
})

const minute = (s: string): number => Number(s.slice(0, 2)) * 60 + Number(s.slice(3))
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

const cfg = (over: Partial<AssistantConfig> = {}): AssistantConfig => ({
  folder: 'PLACEHOLDER',
  hours: { start: minute('09:00'), end: minute('19:00') },
  workdays: [1, 2, 3, 4, 5],
  groupWhitelist: ['oc_group_proj'],
  groupMaxMembers: 30,
  pollMinutes: 5,
  ...over,
})

describe('readAssistantConfig（用户级 ~/.simple-code/assistant/config.json）', () => {
  const file = (j: unknown): string => {
    const d = mkdtempSync(join(tmpdir(), 'sc-acfg-'))
    dirs.push(d)
    const f = join(d, 'config.json')
    writeFileSync(f, JSON.stringify(j), 'utf8')
    return f
  }
  it('enabled + 齐字段 → 解析；workdays/groupWhitelist/pollMinutes 缺省', () => {
    const c = readAssistantConfig(
      file({ enabled: true, folder: '/x/assistant', hours: { start: '09:00', end: '19:00' } }),
    )
    expect(c).not.toBeNull()
    expect(c?.folder).toBe('/x/assistant')
    expect(c?.hours).toEqual({ start: 540, end: 1140 })
    expect(c?.workdays).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(c?.groupWhitelist).toEqual([])
    expect(c?.pollMinutes).toBe(5)
    expect(c?.groupMaxMembers).toBe(30)
  })
  it('groupMaxMembers 自定义生效；非法值回落 30', () => {
    expect(
      readAssistantConfig(
        file({
          enabled: true,
          folder: '/x/assistant',
          hours: { start: '09:00', end: '19:00' },
          groupMaxMembers: 50,
        }),
      )?.groupMaxMembers,
    ).toBe(50)
    expect(
      readAssistantConfig(
        file({
          enabled: true,
          folder: '/x/assistant',
          hours: { start: '09:00', end: '19:00' },
          groupMaxMembers: 'x',
        }),
      )?.groupMaxMembers,
    ).toBe(30)
  })
  it('enabled 非 true / 缺 folder / 缺 hours / start>=end / workdays 全非法 → null', () => {
    expect(
      readAssistantConfig(
        file({ enabled: false, folder: '/x', hours: { start: '09:00', end: '19:00' } }),
      ),
    ).toBeNull()
    expect(
      readAssistantConfig(file({ enabled: true, hours: { start: '09:00', end: '19:00' } })),
    ).toBeNull()
    expect(readAssistantConfig(file({ enabled: true, folder: '/x' }))).toBeNull()
    expect(
      readAssistantConfig(
        file({ enabled: true, folder: '/x', hours: { start: '19:00', end: '09:00' } }),
      ),
    ).toBeNull()
    expect(
      readAssistantConfig(
        file({
          enabled: true,
          folder: '/x',
          hours: { start: '09:00', end: '19:00' },
          workdays: [0, 8],
        }),
      ),
    ).toBeNull()
  })
})

describe('inHours（三态判定的时段部分）', () => {
  const at = (s: string) => new Date(Date.parse(s))
  it('工作日内、时段内 → true；边界：start 含、end 不含', () => {
    expect(inHours(cfg(), at('2026-12-04T10:30:00'))).toBe(true)
    expect(inHours(cfg(), at('2026-12-04T09:00:00'))).toBe(true)
    expect(inHours(cfg(), at('2026-12-04T19:00:00'))).toBe(false)
    expect(inHours(cfg(), at('2026-12-04T20:30:00'))).toBe(false)
  })
  it('workdays 过滤：周六不服务', () => {
    expect(inHours(cfg(), at('2026-12-05T10:30:00'))).toBe(false)
    expect(inHours(cfg({ workdays: [6] }), at('2026-12-05T10:30:00'))).toBe(true)
  })
})

describe('台账（inbox.jsonl）', () => {
  it('append 落盘、has 去重、markDispatched 改状态、重启从盘加载', () => {
    const d = mkdtempSync(join(tmpdir(), 'sc-ledger-'))
    dirs.push(d)
    const file = join(d, 'inbox.jsonl')
    const l = createLedger(file)
    l.append(
      {
        message_id: 'om_a',
        chat_id: 'oc_x',
        chat_type: 'p2p',
        chat_name: '张三',
        sender_id: 'ou_he',
        sender: '张三',
        msg_type: 'text',
        content: '什么时候上线',
        create_time: Date.parse('2026-12-04T10:29:00'),
      },
      'pending',
      Date.parse('2026-12-04T10:30:00'),
    )
    expect(l.has('om_a')).toBe(true)
    expect(l.has('om_b')).toBe(false)
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines.length).toBe(1)
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(parsed.status).toBe('pending')
    expect(parsed.arrival_time).toBe(Date.parse('2026-12-04T10:30:00'))
    expect(l.markDispatched(['om_a'])).toBe(1)
    const after = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown>
    expect(after.status).toBe('dispatched')
    expect(createLedger(file).has('om_a')).toBe(true)
  })

  it('append/markDispatched 走原子写：目录无 .tmp- 残留、内容正确', () => {
    const d = mkdtempSync(join(tmpdir(), 'sc-ledger-'))
    dirs.push(d)
    const file = join(d, 'inbox.jsonl')
    const l = createLedger(file)
    l.append(
      {
        message_id: 'om_a',
        chat_id: 'oc_x',
        chat_type: 'p2p',
        chat_name: '张三',
        sender_id: 'ou_he',
        sender: '张三',
        msg_type: 'text',
        content: '什么时候上线',
        create_time: Date.parse('2026-12-05T09:00:00'),
      },
      'pending',
      Date.parse('2026-12-05T09:01:00'),
    )
    l.append(
      {
        message_id: 'om_b',
        chat_id: 'oc_x',
        chat_type: 'p2p',
        chat_name: '张三',
        sender_id: 'ou_he',
        sender: '张三',
        msg_type: 'text',
        content: '好的',
        create_time: Date.parse('2026-12-05T09:02:00'),
      },
      'noted',
      Date.parse('2026-12-05T09:03:00'),
    )
    expect(l.markDispatched(['om_a'])).toBe(1)
    // tmp 已被 rename 走，目录里只剩台账本身
    expect(readdirSync(d).filter((f) => f.includes('.tmp-'))).toEqual([])
    expect(readdirSync(d)).toEqual(['inbox.jsonl'])
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines.length).toBe(2)
    const a = JSON.parse(lines[0]!) as Record<string, unknown>
    const b = JSON.parse(lines[1]!) as Record<string, unknown>
    expect(a.message_id).toBe('om_a')
    expect(a.status).toBe('dispatched')
    expect(b.message_id).toBe('om_b')
    expect(b.status).toBe('noted')
  })
})

/** 组装 pipeline 的测试底座：假 lark run（含 --start 过滤）+ 假窗口送达 + 可拨时钟 */
const harness = (o: {
  chats?: Array<Record<string, unknown>>
  messages?: Record<string, Array<Record<string, unknown>>>
  deliverOk?: boolean | null
  config?: Partial<AssistantConfig>
  /** +messages-search 假结果（12-04 实测形态，不按时间排序） */
  atMe?: Array<Record<string, unknown>>
  /** +messages-search --sender（本人群消息）假结果；mineFail=true 时该通道失败 */
  mine?: Array<Record<string, unknown>>
  mineFail?: boolean
  /** api GET /open-apis/im/v1/chats/<id> 的 user_count；'fail' = 调用失败 */
  chatInfo?: Record<string, number | 'fail'>
  /** 预置当天群人数缓存（assistantGroupSizes，day=今天 → 不触发逐群查询） */
  groupSizes?: Record<string, number>
}) => {
  const d = mkdtempSync(join(tmpdir(), 'sc-assist-'))
  dirs.push(d)
  const folder = join(d, 'assistant')
  const messages = { ...(o.messages ?? {}) }
  const runs: string[][] = []
  const delivers: Array<{ folder: string; text: string }> = []
  const events: Array<Record<string, unknown>> = []
  const stateFile = join(d, 'assistant-state.json')
  if (o.groupSizes !== undefined)
    writeFileSync(
      stateFile,
      JSON.stringify({ assistantGroupSizes: o.groupSizes, assistantGroupSizesDay: '2026-12-04' }),
      'utf8',
    )
  let clock = Date.parse('2026-12-04T10:30:00') // 周五，工作时段内
  // null = ack null（无响应），?? true 会把它吞成 true，得显式三元
  let deliverOk: boolean | null = o.deliverOk === null ? null : (o.deliverOk ?? true)
  // 防重入测试的门闩：关上后每次 run 都挂起，release 放行
  let gateOpen = true
  const pipeline = createAssistantPipeline({
    config: cfg({ folder, ...o.config }),
    stateFile,
    openId: 'ou_me',
    server: {
      deliver: async (target: string, make: (ref: number) => object) => {
        const m = make(1) as { folder: string; text: string }
        delivers.push({ folder: target, text: m.text })
        return deliverOk === null ? null : { type: 'ack' as const, ref: 1, ok: deliverOk }
      },
    } as unknown as GatewayServer,
    log: (ev: Record<string, unknown>) => {
      events.push(ev)
    },
    run: async (args) => {
      while (!gateOpen) await new Promise((r) => setTimeout(r, 5))
      runs.push(args)
      const j = args.join(' ')
      if (j.startsWith('api GET /open-apis/im/v1/chats/')) {
        const id = args[2]!.slice('/open-apis/im/v1/chats/'.length)
        const v = o.chatInfo?.[id]
        if (typeof v !== 'number') return null
        return JSON.stringify({ ok: true, data: { user_count: String(v) } })
      }
      if (j.includes('+messages-search')) {
        const si = args.indexOf('--start')
        const from = si >= 0 ? Date.parse(args[si + 1]!) : 0
        const mine = args.includes('--sender')
        if (mine && o.mineFail) return null
        const rows = (mine ? (o.mine ?? []) : (o.atMe ?? [])).filter(
          (m) => toEpoch(String(m.create_time)) >= from,
        )
        const ti = args.indexOf('--page-token')
        const offset = ti >= 0 ? Number(args[ti + 1]!) : 0
        const page = rows.slice(offset, offset + 50)
        const hasMore = offset + 50 < rows.length
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            has_more: hasMore,
            messages: page,
            page_token: hasMore ? String(offset + 50) : null,
            total: rows.length,
          },
        })
      }
      if (j.includes('+chat-list')) return chatListJson(o.chats ?? [])
      if (j.includes('+chat-messages-list')) {
        const id = args[args.indexOf('--chat-id') + 1] ?? ''
        const si = args.indexOf('--start')
        const from = si >= 0 ? Date.parse(args[si + 1]!) : 0
        // 忠实模拟 lark-cli：--order 缺省 desc（新的在前）；分页受 --page-size
        // 限制，page_token 是过滤后集合的偏移（fetchNew 只透传，语义等价）
        const asc = args[args.indexOf('--order') + 1] === 'asc'
        const size = Number(args[args.indexOf('--page-size') + 1] ?? 50)
        const ti = args.indexOf('--page-token')
        const offset = ti >= 0 ? Number(args[ti + 1]!) : 0
        const at = (m: Record<string, unknown>) => toEpoch(String(m.create_time))
        const rows = (messages[id] ?? [])
          .filter((m) => at(m) >= from)
          .sort((a, b) => (asc ? at(a) - at(b) : at(b) - at(a)))
        const page = rows.slice(offset, offset + size)
        const hasMore = offset + size < rows.length
        return JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            has_more: hasMore,
            page_token: hasMore ? String(offset + size) : null,
            messages: page,
          },
        })
      }
      return null
    },
    now: () => clock,
  })
  return {
    d,
    folder,
    stateFile,
    pipeline,
    runs,
    delivers,
    events,
    setMessages: (next: Record<string, Array<Record<string, unknown>>>) => {
      for (const k of Object.keys(messages)) delete messages[k]
      Object.assign(messages, next)
    },
    setClock: (t: number) => (clock = t),
    setDeliverOk: (v: boolean | null) => (deliverOk = v),
    block: () => (gateOpen = false),
    release: () => (gateOpen = true),
  }
}

describe('轮询周期（poll）', () => {
  it('白名单群 + p2p 人聊都被拉取；bot/已删/系统消息跳过；本人消息入账（12-04 起收录本人）', async () => {
    const h = harness({
      chats: [
        { chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' },
        { chat_id: 'oc_bot', name: '小飞', chat_mode: 'p2p', p2p_target_type: 'bot' },
      ],
      messages: {
        // 时钟 10:30、首启回看 5 分钟：10:25 起的在窗内
        oc_p2p_he: [
          msg({ message_id: 'om_new', create_time: '2026-12-04 10:25', content: '什么时候上线' }),
          msg({
            message_id: 'om_me',
            create_time: '2026-12-04 10:26',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
          msg({
            message_id: 'om_bot',
            create_time: '2026-12-04 10:27',
            sender: { id: 'cli_x', id_type: 'app_id', name: '小帮', sender_type: 'app' },
          }),
          msg({ message_id: 'om_del', create_time: '2026-12-04 10:28', deleted: true }),
          msg({ message_id: 'om_sys', create_time: '2026-12-04 10:29', msg_type: 'system' }),
        ],
        oc_group_proj: [
          msg({
            message_id: 'om_g1',
            chat_id: 'oc_group_proj',
            create_time: '2026-12-04 10:25',
            content: '接口又 500 了',
            sender: { id: 'ou_qi', name: '孙七', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    const ids = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids).toContain('om_new')
    expect(ids).toContain('om_g1')
    expect(ids).toContain('om_me') // 本人消息入账（sender 显示「我」）
    for (const bad of ['om_bot', 'om_del', 'om_sys']) expect(ids).not.toContain(bad)
    const me = JSON.parse(
      readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .find((x) => (JSON.parse(x) as { message_id: string }).message_id === 'om_me')!,
    ) as { sender: string }
    expect(me.sender).toBe('我')
  })

  it('首启不补历史：回看窗之外的消息不进台账', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [msg({ message_id: 'om_hist', create_time: '2026-12-03 18:00' })] },
    })
    await h.pipeline.poll()
    expect(() => readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')).toThrow()
  })

  it('时段内：新消息批次投给助手主任务并标 dispatched；图片带 file_key 与 message_id', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: {
        oc_p2p_he: [
          msg({ message_id: 'om_a', create_time: '2026-12-04 10:25' }),
          msg({
            message_id: 'om_img',
            create_time: '2026-12-04 10:26',
            msg_type: 'image',
            content: '[Image: img_v3_abc123]',
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]?.folder).toBe(h.folder)
    expect(h.delivers[0]?.text).toContain('〔assistant〕')
    expect(h.delivers[0]?.text).toContain('张三')
    expect(h.delivers[0]?.text).toContain('什么时候上线')
    expect(h.delivers[0]?.text).toContain('img_v3_abc123')
    expect(h.delivers[0]?.text).toContain('om_img')
    const statuses = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { status: string }).status)
    expect(statuses.every((s) => s === 'dispatched')).toBe(true)
  })

  it('文件消息（msg_type: file）带 message_id 附注：要读文件按角色段说明下载', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: {
        oc_p2p_he: [
          msg({
            message_id: 'om_file',
            create_time: '2026-12-04 10:26',
            msg_type: 'file',
            content: '<file key="file_v3_q4x">产品需求.docx</file>',
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]?.text).toContain('file_v3_q4x')
    expect(h.delivers[0]?.text).toContain('om_file')
    expect(h.delivers[0]?.text).toContain('（message_id om_file，要读文件按角色段说明下载）')
  })

  it('时段外：只落台账（noted），不投递', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [msg({ message_id: 'om_n', create_time: '2026-12-04 20:26' })] },
    })
    h.setClock(Date.parse('2026-12-04T20:30:00'))
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(0)
    const entry = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as {
      status: string
    }
    expect(entry.status).toBe('noted')
  })

  it('去重：同 message_id 第二轮不重投；水位线前移带动 --start 跟上', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [msg({ message_id: 'om_a', create_time: '2026-12-04 10:25' })] },
    })
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(1)
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(1)
    const msgRuns = h.runs.filter((a) => a.includes('+chat-messages-list'))
    const startOf = (a: string[]): number => Date.parse(a[a.indexOf('--start') + 1]!)
    expect(msgRuns[0]).toBeDefined()
    expect(msgRuns[1]).toBeDefined()
    expect(startOf(msgRuns[1]!)).toBe(Date.parse('2026-12-04T10:25:00')) // om_a 的分钟
  })

  it('送达失败（ack null）：留 pending，下一轮重投', async () => {
    const h = harness({
      deliverOk: null,
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: [msg({ message_id: 'om_a', create_time: '2026-12-04 10:25' })] },
    })
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(1) // 尝试过、失败
    let entry = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as {
      status: string
    }
    expect(entry.status).toBe('pending')
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(2) // 重投
    entry = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as { status: string }
    expect(entry.status).toBe('pending') // 仍失败（deliverOk 没变）
  })

  it('单会话水位线后 160 条：一轮 3 页拉 150 条，下一轮从水位线补齐 10 条，无丢失', async () => {
    // 160 条落在 10:26–10:29（首启回看窗 10:25 之后）；--order asc 正序拉取，
    // 水位线停在拉到的地方——desc 时代水位线会被最新一条直接推到顶，
    // 一轮拉不完时更旧的页永久挡在 --start 外面
    const many = Array.from({ length: 160 }, (_, i) =>
      msg({
        message_id: `om_${String(i).padStart(3, '0')}`,
        create_time: `2026-12-04 10:${String(26 + Math.floor(i / 40)).padStart(2, '0')}`,
        content: `第 ${i + 1} 条`,
      }),
    )
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: { oc_p2p_he: many },
    })
    const ids = (): string[] =>
      readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    await h.pipeline.poll()
    expect(ids()).toHaveLength(150) // MAX_PAGES=3 × page-size 50
    await h.pipeline.poll()
    expect(ids()).toHaveLength(160)
    expect(new Set(ids()).size).toBe(160) // 无重复也无丢失
  })
})

describe('实时群消息（bot 通道 @ 助手）', () => {
  const feishuMsg = (chat: string, from: string): FeishuMsg => ({
    chat,
    from,
    id: 'om_rt',
    text: '@SC proj 报了个 500',
    at: Date.parse('2026-12-04T10:31:00'),
  })
  it('白名单群 + 他人消息 → 记台账并投递；非白名单/自己 → 丢弃', async () => {
    const h = harness({})
    await h.pipeline.onRealtime(feishuMsg('oc_group_proj', 'ou_zhang'))
    expect(h.delivers.length).toBe(1)
    expect(h.delivers[0]?.text).toContain('报了个 500')
    const l1 = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as {
      chat_id: string
      status: string
    }
    expect(l1.chat_id).toBe('oc_group_proj')
    expect(l1.status).toBe('dispatched')
    await h.pipeline.onRealtime(feishuMsg('oc_other_group', 'ou_zhang'))
    await h.pipeline.onRealtime(feishuMsg('oc_group_proj', 'ou_me'))
    const lines = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8').trim().split('\n')
    expect(lines.length).toBe(1)
  })
  it('时段外 → 只记台账', async () => {
    const h = harness({})
    h.setClock(Date.parse('2026-12-04T20:31:00'))
    await h.pipeline.onRealtime(feishuMsg('oc_group_proj', 'ou_zhang'))
    expect(h.delivers.length).toBe(0)
    const l = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as { status: string }
    expect(l.status).toBe('noted')
  })
  it('实时消息触发投递时，pending 里的本人条目也一起带上（12-04 15:44 同拍板）', async () => {
    const h = harness({
      deliverOk: null, // 首轮投递失败：条目已入账、仍 pending
      chats: [{ chat_id: 'oc_p2p_yy', name: '赵六', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: {
        oc_p2p_yy: [
          msg({
            message_id: 'om_me',
            chat_id: 'oc_p2p_yy',
            create_time: '2026-12-04 10:26',
            content: '我弄完了',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll() // 仅本人：入账
    expect(h.delivers).toHaveLength(1) // 试投一次（失败）
    h.setDeliverOk(true)
    await h.pipeline.onRealtime(feishuMsg('oc_group_proj', 'ou_zhang'))
    expect(h.delivers).toHaveLength(2)
    expect(h.delivers[1]?.text).toContain('报了个 500')
    expect(h.delivers[1]?.text).toContain('| 我 | 12-04 10:26 | 我弄完了') // 本人条目随实时批带上
  })
})

describe('开工处理积压（tickSchedule → 消化 turn）', () => {
  it('进入时段且当天没开工过 → 全量补拉 + 消化 turn（含过夜消息）+ 标 dispatched + 当天不重开', async () => {
    const h = harness({
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
    })
    // 周四晚 20:00（时段外）先轮一次：水位线落在那，晚间消息记为 noted
    h.setClock(Date.parse('2026-12-03T20:00:00'))
    h.setMessages({
      oc_p2p_he: [
        msg({ message_id: 'om_eve', create_time: '2026-12-03 19:56', content: '晚间留言' }),
      ],
      oc_group_proj: [
        msg({
          message_id: 'om_eve_g',
          chat_id: 'oc_group_proj',
          create_time: '2026-12-03 19:57',
          content: '夜里群消息',
          sender: { id: 'ou_qi', name: '孙七', sender_type: 'user' },
        }),
      ],
    })
    await h.pipeline.poll()
    expect(h.delivers.length).toBe(0) // 时段外不投递
    // 周五 09:00 进时段：开工（全量补拉带出清晨消息，与昨晚的一起消化）
    h.setClock(Date.parse('2026-12-04T09:00:30'))
    h.setMessages({
      oc_p2p_he: [
        msg({ message_id: 'om_m', create_time: '2026-12-04 08:00', content: '过夜消息' }),
      ],
      oc_group_proj: [
        msg({
          message_id: 'om_g',
          chat_id: 'oc_group_proj',
          create_time: '2026-12-04 07:00',
          content: '夜里报错',
          sender: { id: 'ou_qi', name: '孙七', sender_type: 'user' },
        }),
      ],
    })
    await h.pipeline.tickSchedule()
    const kickoff = h.delivers.find((x) => x.text.includes('开工'))
    expect(kickoff).toBeDefined()
    expect(kickoff?.text).toContain('过夜消息')
    expect(kickoff?.text).toContain('夜里报错')
    expect(kickoff?.text).toContain('晚间留言')
    expect(h.delivers.filter((x) => !x.text.includes('开工'))).toHaveLength(0) // 不另发批次 turn
    const statuses = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { status: string }).status)
    expect(statuses.every((s) => s === 'dispatched')).toBe(true)
    const before = h.delivers.length
    await h.pipeline.tickSchedule()
    expect(h.delivers.length).toBe(before)
  })

  it('没有积压 → 不发空 turn', async () => {
    const h = harness({})
    h.setClock(Date.parse('2026-12-04T09:00:30'))
    await h.pipeline.tickSchedule()
    expect(h.delivers.filter((x) => x.text.includes('开工'))).toHaveLength(0)
  })

  it('kickoff 投递失败（folder 无窗口）→ 记开工欠账：tick 不重跑全量，常规轮询还账', async () => {
    const h = harness({
      deliverOk: false,
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
    })
    h.setMessages({
      oc_p2p_he: [
        msg({ message_id: 'om_eve', create_time: '2026-12-03 19:56', content: '过夜留言' }),
      ],
    })
    h.setClock(Date.parse('2026-12-03T20:00:00')) // 周四晚，时段外：先轮一轮落 noted
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(0)
    h.setClock(Date.parse('2026-12-04T09:00:30'))
    await h.pipeline.tickSchedule()
    expect(h.delivers.filter((x) => x.text.includes('开工'))).toHaveLength(1) // 试投一次，失败
    // 消息没丢：仍是未投递状态
    const statuses = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { status: string }).status)
    expect(statuses.every((s) => s !== 'dispatched')).toBe(true)
    // 开工标记不回滚：之后 10 分钟每 60s 一轮 tick，都不再重跑 kickoff
    // 的全量拉取（3cf3192 回滚导致的回归：每轮 ~97 次 lark-cli 调用）
    const fullBefore = h.runs.filter((a) => a.includes('--page-all')).length
    for (let i = 1; i <= 10; i++) {
      h.setClock(Date.parse('2026-12-04T09:00:30') + i * 60_000)
      await h.pipeline.tickSchedule()
    }
    expect(h.runs.filter((a) => a.includes('--page-all'))).toHaveLength(fullBefore)
    expect(h.delivers.filter((x) => x.text.includes('开工'))).toHaveLength(1)
    // 窗口恢复：下一轮常规 poll 还账——1 条开工格式 turn、含夜间积压、
    // 全 dispatched、欠账清掉
    h.setDeliverOk(true)
    h.setClock(Date.parse('2026-12-04T09:11:00'))
    await h.pipeline.poll()
    expect(h.delivers.filter((x) => x.text.includes('开工'))).toHaveLength(2)
    expect(h.delivers.at(-1)?.text).toContain('过夜留言')
    expect(h.delivers.at(-1)?.text).toContain('〔assistant〕开工。')
    const after = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { status: string }).status)
    expect(after.every((s) => s === 'dispatched')).toBe(true)
    // 欠账已清：新消息回到普通 pollTurn 批次（不再借用开工格式）
    h.setMessages({
      oc_p2p_he: [
        msg({ message_id: 'om_new', create_time: '2026-12-04 09:12', content: '上线了吗' }),
      ],
    })
    h.setClock(Date.parse('2026-12-04T09:15:00'))
    await h.pipeline.poll()
    expect(h.delivers.filter((x) => x.text.includes('开工'))).toHaveLength(2)
    expect(h.delivers.at(-1)?.text).toContain('飞书新消息')
  })

  it('欠账在时段外不投递：条目留在台账等下一个时段', async () => {
    const h = harness({
      deliverOk: false,
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
    })
    h.setMessages({
      oc_p2p_he: [
        msg({ message_id: 'om_eve', create_time: '2026-12-03 19:56', content: '过夜留言' }),
      ],
    })
    h.setClock(Date.parse('2026-12-03T20:00:00'))
    await h.pipeline.poll() // 时段外：落 noted
    h.setClock(Date.parse('2026-12-04T09:00:30'))
    await h.pipeline.tickSchedule() // kickoff 投递失败 → 欠账
    expect(h.delivers).toHaveLength(1)
    // 时段外（周五 19:30）常规 poll：欠账不还
    h.setClock(Date.parse('2026-12-04T19:30:00'))
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(1)
    const statuses = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { status: string }).status)
    expect(statuses.every((s) => s !== 'dispatched')).toBe(true)
  })
})

describe('scaffold（首启发现 folder 缺失）', () => {
  it('建管道即生成 projects.md 骨架与 README，已有的不覆盖', async () => {
    const h = harness({})
    expect(readFileSync(join(h.folder, 'projects.md'), 'utf8')).toContain('项目档案')
    expect(readFileSync(join(h.folder, 'README.md'), 'utf8')).toContain('inbox.jsonl')
    writeFileSync(join(h.folder, 'projects.md'), '# 我自己写的', 'utf8')
    const h2 = harness({ config: { folder: h.folder } })
    await h2.pipeline.poll()
    expect(readFileSync(join(h.folder, 'projects.md'), 'utf8')).toBe('# 我自己写的')
  })

  it('PROJECTS_MD 活快照六栏 + README 人物档案说明（M3 §5.4，2026-12-12）', () => {
    const h = harness({})
    const projects = readFileSync(join(h.folder, 'projects.md'), 'utf8')
    expect(projects).toContain('只保留**当前现状**')
    expect(projects).toContain('流水账')
    for (const key of ['做什么', '我的角色', '当前进展', '阻塞与待办', '核心对接人', '群/归属线索'])
      expect(projects).toContain(key)
    expect(projects).toContain('person-<名>')
    const readme = readFileSync(join(h.folder, 'README.md'), 'utf8')
    expect(readme).toContain('人物协作档案')
    expect(readme).toContain('自动整理项目全景与人物档案')
  })
})

/** @我 消息的实测形态（12-04 atme.json）：mentions 含 open_id；@所有人 = null */
const atMsg = (over: Record<string, unknown>): Record<string, unknown> => ({
  chat_id: 'oc_big',
  chat_name: '大群',
  chat_type: 'group',
  content: '@李四 看一下这个',
  create_time: '2026-12-04 10:20',
  deleted: false,
  message_id: 'om_at1',
  msg_type: 'text',
  mentions: [{ id: 'ou_me', key: '@_user_1', name: '李四' }],
  sender: { id: 'ou_tian', id_type: 'open_id', name: '王五', sender_type: 'user' },
  ...over,
})

/** 本人群消息的实测形态（--sender 搜索） */
const mineMsg = (over: Record<string, unknown>): Record<string, unknown> => ({
  chat_id: 'oc_big',
  chat_name: '大群',
  chat_type: 'group',
  content: '我回一句：在查了',
  create_time: '2026-12-04 10:22',
  deleted: false,
  message_id: 'om_mine1',
  msg_type: 'text',
  sender: { id: 'ou_me', id_type: 'open_id', name: '李四', sender_type: 'user' },
  ...over,
})

describe('本人消息入账（12-04：看不到自己已回复，会把了结的事当待办）', () => {
  const yy = {
    chats: [{ chat_id: 'oc_p2p_yy', name: '赵六', chat_mode: 'p2p', p2p_target_type: 'user' }],
  }
  it('私聊本人消息入账：行显示对方名与「我」、同批按时间正序', async () => {
    const h = harness({
      ...yy,
      messages: {
        // 故意乱序放（fetchNew --order asc 会排）
        oc_p2p_yy: [
          msg({
            message_id: 'om_y1',
            chat_id: 'oc_p2p_yy',
            create_time: '2026-12-04 11:52',
            content: '好啦 / 辛苦辛苦',
            sender: { id: 'ou_yy', id_type: 'open_id', name: '赵六', sender_type: 'user' },
          }),
          msg({
            message_id: 'om_me',
            chat_id: 'oc_p2p_yy',
            create_time: '2026-12-04 11:47',
            content: '清单的分类规则没生效呀',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
          msg({
            message_id: 'om_y0',
            chat_id: 'oc_p2p_yy',
            create_time: '2026-12-04 11:41',
            content: '帮我把这份清单按类型整理下',
            sender: { id: 'ou_yy', id_type: 'open_id', name: '赵六', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    const text = h.delivers[0]?.text ?? ''
    expect(h.delivers).toHaveLength(1)
    expect(text).toContain('- 私聊「赵六」 | 对方 | 12-04 11:41 | 帮我把这份清单')
    expect(text).toContain('- 私聊「赵六」 | 我 | 12-04 11:47 | 清单的分类规则没生效呀')
    // 同批按 create_time 正序（赵六 → 我 → 赵六）
    expect(text.indexOf('11:41')).toBeLessThan(text.indexOf('11:47'))
    expect(text.indexOf('11:47')).toBeLessThan(text.indexOf('11:52'))
  })

  it('仅本人消息的轮次也投递（12-04 15:44 拍板）：回复了什么要让助手知道', async () => {
    const h = harness({
      ...yy,
      messages: {
        oc_p2p_yy: [
          msg({
            message_id: 'om_me',
            chat_id: 'oc_p2p_yy',
            create_time: '2026-12-04 10:26',
            content: '我弄完了',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(h.delivers).toHaveLength(1)
    expect(h.delivers[0]?.text).toContain('| 我 | 12-04 10:26 | 我弄完了') // 判断事情是否了结靠它
    const row = JSON.parse(readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')) as {
      status: string
    }
    expect(row.status).toBe('dispatched')
  })

  it('全量看的群（白名单小群）里本人消息也入账', async () => {
    const h = harness({
      messages: {
        oc_group_proj: [
          msg({
            message_id: 'om_me_g',
            chat_id: 'oc_group_proj',
            create_time: '2026-12-04 10:26',
            content: '我知道了，在查',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    const ids = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids).toContain('om_me_g')
  })
})

describe('群按人数分级（12-04：所有群都看，大群只收 @我）', () => {
  it('大群里本人的消息也收录（--sender 搜索，12-04 15:44）：入账 sender=我、独立水位线推进；小群条目跳过防双记', async () => {
    const h = harness({
      groupSizes: { oc_big: 500, oc_small: 8 },
      atMe: [],
      mine: [
        mineMsg({}), // oc_big 本人 → 入账
        mineMsg({
          message_id: 'om_mine2',
          chat_id: 'oc_small',
          chat_name: '小群',
          create_time: '2026-12-04 10:27',
        }), // 小群本人：已全量收 → 跳过
      ],
      messages: {
        // 小群的本人消息已在全量 harvest 收录
        oc_small: [
          msg({
            message_id: 'om_mine2',
            chat_id: 'oc_small',
            create_time: '2026-12-04 10:27',
            content: '我回一句：在查了',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(h.runs.some((a) => a.includes('+messages-search') && a.includes('--sender'))).toBe(true)
    const rows = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x) as { message_id: string; sender: string })
    expect(rows.filter((x) => x.message_id === 'om_mine1').map((x) => x.sender)).toEqual(['我'])
    expect(rows.filter((x) => x.message_id === 'om_mine2')).toHaveLength(1) // 小群不双记
    // 独立水位线取全批最大（10:27），推进到它
    const st = JSON.parse(readFileSync(h.stateFile, 'utf8')) as { assistantMine?: number }
    expect(st.assistantMine).toBe(toEpoch('2026-12-04 10:27'))
    const ev = h.events.find((e) => e.ev === 'assistant_poll') as Record<string, unknown>
    expect(ev.mine).toBe(1)
  })

  it('本人群消息搜索失败不影响其他通道：@我与私聊照常', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      atMe: [atMsg({})],
      mineFail: true,
      chats: [{ chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' }],
      messages: {
        oc_p2p_he: [
          msg({ message_id: 'om_p', create_time: '2026-12-04 10:26', content: '什么时候上线' }),
        ],
      },
    })
    await h.pipeline.poll()
    const ids = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids).toContain('om_at1') // @我 照常
    expect(ids).toContain('om_p') // 私聊照常
    const ev = h.events.find((e) => e.ev === 'assistant_poll') as Record<string, unknown>
    expect(ev.mine).toBe(0)
  })

  it('大群不调 chat-messages-list；@本人入账、仅@所有人不入账；小群@不双记；runlog 带字段', async () => {
    const h = harness({
      groupSizes: { oc_big: 500, oc_small: 8 }, // 白名单 oc_group_proj 未列 → 仍小群
      atMe: [
        atMsg({}), // oc_big @我 → 入账
        atMsg({
          message_id: 'om_atall',
          chat_id: 'oc_big',
          create_time: '2026-12-04 10:21',
          content: '@_all 全员通知',
          mentions: null, // @所有人：mentions 为 null
        }),
        atMsg({
          message_id: 'om_at2',
          chat_id: 'oc_small',
          chat_name: '小群',
          create_time: '2026-12-04 10:27',
          content: '@李四 小群里@你',
        }),
      ],
      messages: {
        // 小群的 @我 消息已在全量 harvest 收录；搜索结果靠分级跳过防双记
        oc_small: [
          msg({
            message_id: 'om_at2',
            chat_id: 'oc_small',
            create_time: '2026-12-04 10:27',
            content: '@李四 小群里@你',
          }),
        ],
      },
    })
    await h.pipeline.poll()
    const chatted = h.runs.filter((a) => a.includes('+chat-messages-list'))
    // 大群 oc_big 没被 chat-messages-list；小群（白名单 + oc_small）被拉
    expect(chatted.some((a) => a[a.indexOf('--chat-id') + 1] === 'oc_big')).toBe(false)
    expect(chatted.some((a) => a[a.indexOf('--chat-id') + 1] === 'oc_small')).toBe(true)
    expect(chatted.some((a) => a[a.indexOf('--chat-id') + 1] === 'oc_group_proj')).toBe(true)
    const ids = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids).toContain('om_at1') // 大群 @本人入账
    expect(ids).not.toContain('om_atall') // 仅 @所有人 不入账
    expect(ids.filter((x) => x === 'om_at2')).toHaveLength(1) // 小群 @我 不双记
    const ev = h.events.find((e) => e.ev === 'assistant_poll') as Record<string, unknown>
    expect(ev.smallGroups).toBe(2) // 白名单 oc_group_proj + oc_small
    expect(ev.bigGroups).toBe(1)
    expect(ev.atMe).toBe(1)
  })

  it('白名单里的大群（-1 超大群）仍全量拉取', async () => {
    const h = harness({
      groupSizes: { oc_group_proj: -1 }, // 运维群实测 user_count=-1
      atMe: [atMsg({ message_id: 'om_w', chat_id: 'oc_group_proj', chat_name: '运维群' })],
      messages: {
        oc_group_proj: [
          msg({
            message_id: 'om_wl',
            chat_id: 'oc_group_proj',
            create_time: '2026-12-04 10:27',
            content: '白名单大群里的背景消息',
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(
      h.runs.some(
        (a) =>
          a.includes('+chat-messages-list') && a[a.indexOf('--chat-id') + 1] === 'oc_group_proj',
      ),
    ).toBe(true)
    // 白名单条目不走搜索收录（已全量收，防双记）；背景消息正常入账
    const ids = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids).toContain('om_wl')
    expect(ids).not.toContain('om_w')
  })

  it('@我 搜索水位线推进：下一轮带重叠窗，靠台账去重不双记', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      atMe: [atMsg({})],
    })
    await h.pipeline.poll()
    expect(
      h.runs.filter((a) => a.includes('+messages-search') && !a.includes('--sender')),
    ).toHaveLength(1)
    const ids1 = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    // 第二轮：搜索结果重复返回 om_at1（重叠窗），靠 message_id 去重
    h.setClock(Date.parse('2026-12-04T10:36:00'))
    await h.pipeline.poll()
    const ids2 = readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
    expect(ids2.filter((x) => x === 'om_at1')).toHaveLength(1)
    expect(ids2).toHaveLength(ids1.length)
  })

  it('ensureGroupSizes 每天刷一次：逐群查人数、失败按 -1、当天再刷不重查', async () => {
    const h = harness({
      chats: [
        { chat_id: 'oc_g1', name: 'G1', chat_mode: 'group' },
        { chat_id: 'oc_g2', name: 'G2', chat_mode: 'group' },
        { chat_id: 'oc_p2p_he', name: '张三', chat_mode: 'p2p', p2p_target_type: 'user' },
      ],
      chatInfo: { oc_g1: 8, oc_g2: 'fail' },
    })
    await h.pipeline.tickSchedule() // 开工 → full poll → ensureGroupSizes
    const queries = h.runs.filter((a) => a.join(' ').includes('/open-apis/im/v1/chats/'))
    expect(queries).toHaveLength(2) // 两个群各查一次（p2p 不查）
    const st = JSON.parse(readFileSync(h.stateFile, 'utf8')) as {
      assistantGroupSizes: Record<string, number>
    }
    expect(st.assistantGroupSizes).toEqual({ oc_g1: 8, oc_g2: -1 }) // 失败按 -1（大群）
    // 同一天再触发（手动再跑一次 full 轮）：不重查
    h.setClock(Date.parse('2026-12-04T12:00:00'))
    await h.pipeline.pollFull()
    expect(h.runs.filter((a) => a.join(' ').includes('/open-apis/im/v1/chats/'))).toHaveLength(2)
  })
})

describe('当天新建群的补查（12-07：sizes 没有的群当轮单查人数）', () => {
  const inboxIds = (h: ReturnType<typeof harness>): string[] =>
    readFileSync(join(h.folder, 'inbox.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => (JSON.parse(x) as { message_id: string }).message_id)
  const sizeQueries = (h: ReturnType<typeof harness>, id: string): number =>
    h.runs.filter((a) => a[2] === `/open-apis/im/v1/chats/${id}`).length

  it('未知群 @我：当轮单查人数写缓存、消息入账、日志留痕；本轮不拉该群全量', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 }, // day=2026-12-04 已刷 → 不触发全量逐查
      chatInfo: { oc_new: 8 },
      atMe: [atMsg({ message_id: 'om_new_at', chat_id: 'oc_new', chat_name: '新群' })],
    })
    await h.pipeline.poll()
    expect(sizeQueries(h, 'oc_new')).toBe(1) // 当轮单查一次
    expect(inboxIds(h)).toContain('om_new_at') // 入账（跳过会丢一轮，见下一条）
    expect(
      h.runs.some(
        (a) => a.includes('+chat-messages-list') && a[a.indexOf('--chat-id') + 1] === 'oc_new',
      ),
    ).toBe(false) // 本轮全量名单在搜索前已快照，新群进不去
    const st = JSON.parse(readFileSync(h.stateFile, 'utf8')) as {
      assistantGroupSizes: Record<string, number>
      assistantGroupSizesDay: string
    }
    expect(st.assistantGroupSizes).toEqual({ oc_big: 500, oc_new: 8 }) // 写进缓存
    expect(st.assistantGroupSizesDay).toBe('2026-12-04') // 天级名单刷新照旧
    expect(h.events.find((e) => e.ev === 'assistant_group_late_size')).toMatchObject({
      chat_id: 'oc_new',
      count: 8,
    })
  })

  it('补查后是小群：本轮 @我 入账防丢 → 下一轮进小群全量、背景消息入账、同条不双记', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      chatInfo: { oc_new: 8 },
      atMe: [atMsg({ message_id: 'om_new_at', chat_id: 'oc_new', chat_name: '新群' })],
      messages: {
        // 补查轮之后新产生的背景消息（10:32）：下一轮全量通道按 initWatermark
        // 从「进入全量通道时刻 − pollMinutes」拉起，早于它的历史不在补查范围
        oc_new: [
          msg({
            message_id: 'om_new_at',
            chat_id: 'oc_new',
            create_time: '2026-12-04 10:20',
            content: '@李四 看一下这个',
          }),
          msg({
            message_id: 'om_new_bg',
            chat_id: 'oc_new',
            create_time: '2026-12-04 10:32',
            content: '新群里的背景消息',
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(inboxIds(h)).toContain('om_new_at') // 补查轮：@我 入账
    expect(inboxIds(h)).not.toContain('om_new_bg') // 本轮全量名单已定，背景消息等下一轮
    h.setClock(Date.parse('2026-12-04T10:36:00'))
    await h.pipeline.poll() // 下一轮：split 读到补查后的 sizes → oc_new 进小群全量
    expect(
      h.runs.some(
        (a) => a.includes('+chat-messages-list') && a[a.indexOf('--chat-id') + 1] === 'oc_new',
      ),
    ).toBe(true)
    expect(inboxIds(h)).toContain('om_new_bg') // 背景消息入账
    expect(inboxIds(h).filter((x) => x === 'om_new_at')).toHaveLength(1) // 同条不双记
  })

  it('补查失败按 -1 大群：消息照旧入账不崩；同轮同群只查一次、多个未知群各查一次', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      chatInfo: { oc_new: 'fail', oc_new2: 500 },
      atMe: [
        atMsg({ message_id: 'om_new_a', chat_id: 'oc_new', chat_name: '新群一' }),
        atMsg({
          message_id: 'om_new_b',
          chat_id: 'oc_new',
          chat_name: '新群一',
          create_time: '2026-12-04 10:21',
        }),
        atMsg({ message_id: 'om_new2', chat_id: 'oc_new2', chat_name: '新群二' }),
      ],
    })
    await h.pipeline.poll()
    expect(sizeQueries(h, 'oc_new')).toBe(1) // 同轮同群只查一次（第二条不重查）
    expect(sizeQueries(h, 'oc_new2')).toBe(1) // 多个未知群各查一次
    expect(inboxIds(h)).toEqual(['om_new_a', 'om_new_b', 'om_new2']) // -1/500 都按大群入账
    const st = JSON.parse(readFileSync(h.stateFile, 'utf8')) as {
      assistantGroupSizes: Record<string, number>
    }
    expect(st.assistantGroupSizes).toEqual({ oc_big: 500, oc_new: -1, oc_new2: 500 })
    expect(h.events.find((e) => e.ev === 'assistant_poll')).toBeTruthy() // 当轮没崩
    // 第二轮（重叠窗重放同批）：sizes 已有键不补查、台账去重不双记
    h.setClock(Date.parse('2026-12-04T10:36:00'))
    await h.pipeline.poll()
    expect(sizeQueries(h, 'oc_new')).toBe(1)
    expect(inboxIds(h)).toEqual(['om_new_a', 'om_new_b', 'om_new2'])
  })

  it('本人通道（--sender）同口径：补查入账，下一轮恢复小群常规跳过', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      chatInfo: { oc_new: 8 },
      mine: [
        mineMsg({
          message_id: 'om_new_mine',
          chat_id: 'oc_new',
          chat_name: '新群',
          create_time: '2026-12-04 10:22',
        }),
      ],
      messages: {
        oc_new: [
          msg({
            message_id: 'om_new_mine',
            chat_id: 'oc_new',
            create_time: '2026-12-04 10:22',
            content: '我回一句：在查了',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(sizeQueries(h, 'oc_new')).toBe(1)
    expect(inboxIds(h)).toContain('om_new_mine') // 补查轮：本人消息入账
    h.setClock(Date.parse('2026-12-04T10:36:00'))
    await h.pipeline.poll() // 下一轮：isSmallWith 已知小群 → 搜索通道跳过 + 全量去重
    expect(inboxIds(h).filter((x) => x === 'om_new_mine')).toHaveLength(1)
    expect(sizeQueries(h, 'oc_new')).toBe(1)
  })

  it('跨通道共享 late：同轮先 @我 后本人回复的新群，本人条目当轮入账不丢（b31e7b7 回归）', async () => {
    const h = harness({
      groupSizes: { oc_big: 500 },
      chatInfo: { oc_new: 8 },
      atMe: [atMsg({ message_id: 'om_new_at', chat_id: 'oc_new', chat_name: '新群' })],
      mine: [mineMsg({ message_id: 'om_new_mine', chat_id: 'oc_new', chat_name: '新群' })],
      messages: {
        // 下一轮全量通道的 initWatermark = 进入时刻 − pollMinutes（10:31），
        // 两条都早于起点 → 当轮没入账的话下一轮也捞不回（永久丢的机理）
        oc_new: [
          msg({
            message_id: 'om_new_at',
            chat_id: 'oc_new',
            create_time: '2026-12-04 10:20',
            content: '@李四 看一下这个',
          }),
          msg({
            message_id: 'om_new_mine',
            chat_id: 'oc_new',
            create_time: '2026-12-04 10:22',
            content: '我回一句：在查了',
            sender: { id: 'ou_me', name: '李四', sender_type: 'user' },
          }),
        ],
      },
    })
    await h.pipeline.poll()
    expect(inboxIds(h)).toContain('om_new_at') // @我 通道：补查 8 人、late 放行入账
    expect(inboxIds(h)).toContain('om_new_mine') // 本人通道：sizes 重读已得 8，靠共享 late 放行（回归前被当小群跳过）
    h.setClock(Date.parse('2026-12-04T10:36:00'))
    await h.pipeline.poll() // 下一轮：小群全量 + 搜索重叠窗，同条不双记
    expect(inboxIds(h).filter((x) => x === 'om_new_at')).toHaveLength(1)
    expect(inboxIds(h).filter((x) => x === 'om_new_mine')).toHaveLength(1)
  })
})

describe('轮询防重入', () => {
  it('上一轮 poll 没跑完不开下一轮（170 次/轮 × 70s 的余量保护）', async () => {
    const h = harness({})
    h.block()
    const p1 = h.pipeline.poll()
    await new Promise((r) => setTimeout(r, 20))
    const before = h.runs.length
    await h.pipeline.poll() // 应直接返回，不叠加 lark-cli 调用
    expect(h.runs.length).toBe(before)
    h.release()
    await p1
  })
})

describe('turn 文案的〔待回复〕约定（12-07 选择性推送）', () => {
  const entry: LedgerEntry = {
    message_id: 'om_tag',
    chat_id: 'oc_x',
    chat_type: 'p2p',
    chat_name: '张三',
    sender_id: 'ou_he',
    sender: '张三',
    msg_type: 'text',
    content: '什么时候上线',
    create_time: Date.parse('2026-12-04T10:29:00'),
    arrival_time: Date.parse('2026-12-04T10:30:00'),
    status: 'pending',
  }
  it('pollTurn 与 kickoffTurn 末尾都带〔待回复〕标记约定行', () => {
    expect(pollTurn([entry])).toContain('〔待回复〕')
    expect(kickoffTurn([entry])).toContain('〔待回复〕')
  })
  it('消息行照常输出（约定不挤掉原有内容）', () => {
    expect(pollTurn([entry])).toContain('- 私聊「张三」 | 对方 | 12-04 10:29 | 什么时候上线')
    expect(kickoffTurn([entry])).toContain('- 私聊「张三」 | 对方 | 12-04 10:29 | 什么时候上线')
  })
  it('消息行带分隔符与日期，私聊不重复名字、群聊显示群名', () => {
    expect(pollTurn([{ ...entry, sender: '我', sender_id: 'ou_me' }])).toContain(
      '- 私聊「张三」 | 我 | 12-04 10:29 | 什么时候上线',
    )
    expect(
      pollTurn([
        { ...entry, chat_type: 'group', chat_name: '示例项目验收群', sender: '李四' },
      ]),
    ).toContain('- 群「示例项目验收群」 | 李四 | 12-04 10:29 | 什么时候上线')
  })
  it('多行正文续行缩进，避免与消息行分隔符混淆', () => {
    const text = pollTurn([{ ...entry, content: '第一行\n第二行\n- 第三行' }])
    expect(text).toContain('- 私聊「张三」 | 对方 | 12-04 10:29 | 第一行\n  第二行\n  - 第三行')
  })
  it('超长正文截断时带省略标记', () => {
    const text = pollTurn([{ ...entry, content: '字'.repeat(1501) }])
    expect(text).toContain(`${'字'.repeat(1500)}…（已截断）`)
  })
})
