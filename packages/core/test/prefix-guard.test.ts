/**
 * 前缀不变式（2026-09-23 用户定死的规则）：除了触发上下文压缩，请求前缀
 * 绝对不能变。守卫在 loop/prefix-guard.ts，接线在 run.ts（发请求前 check、
 * 压缩点 allowRewrite）与 session.ts（基线落库、现场落盘）。
 *
 * 三层：纯函数判定 / 守卫状态机 / 真 session 端到端——最后一层是规则本身：
 * 多轮对话 + 空闲摘要 + 卸载 + 合并全程，守卫一次都不许响；后台偷改前缀
 * 必须当场响。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../src/events.ts'
import type { Request, Usage } from '../src/llm/types.ts'
import {
  createPrefixGuard,
  findBreak,
  fingerprint,
  PrefixBrokenError,
  type PrefixFingerprint,
} from '../src/loop/prefix-guard.ts'
import type { StreamEvent } from '../src/loop/retry.ts'
import type { LoopDeps } from '../src/loop/run.ts'
import { estimateMessageTokens } from '../src/loop/tokens.ts'
import { getSession } from '../src/session/session.ts'
import { MEMORY_RELATIVE } from '../src/session/store.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const req = (messages: string[], over: Partial<Request> = {}): Request => ({
  model: 'm',
  maxTokens: 100,
  thinking: 'disabled',
  effort: 'high',
  reasoningDisplay: 'omitted',
  system: 'S',
  tools: [],
  messages: messages.map((text, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    parts: [{ type: 'text', text }],
  })),
  ...over,
})

describe('findBreak', () => {
  it('末尾追加 = 完好', () => {
    expect(
      findBreak(fingerprint(req(['a', 'b'])), fingerprint(req(['a', 'b', 'c', 'd']))),
    ).toBeNull()
  })
  it('中段改一条 → 报出第一处下标', () => {
    const b = findBreak(fingerprint(req(['a', 'b', 'c'])), fingerprint(req(['a', 'X', 'c', 'd'])))
    expect(b).toMatchObject({ part: 'messages', index: 1, prevLength: 3, nextLength: 4 })
  })
  it('变短也是改写（末尾被删）', () => {
    const b = findBreak(fingerprint(req(['a', 'b', 'c'])), fingerprint(req(['a', 'b'])))
    expect(b).toMatchObject({ part: 'messages', index: 2 })
  })
  it('system / tools 变了', () => {
    expect(
      findBreak(fingerprint(req(['a'])), fingerprint(req(['a'], { system: 'S2' })))?.part,
    ).toBe('system')
    expect(
      findBreak(
        fingerprint(req(['a'])),
        fingerprint(
          req(['a'], { tools: [{ name: 't', description: '', inputSchema: {} }] as never }),
        ),
      )?.part,
    ).toBe('tools')
  })
})

describe('重载后第一次的 tools/system 差异（2026-11-06：dev 装机版本不变但代码在变）', () => {
  const harness = () => {
    let saved: PrefixFingerprint | null = null
    const dumps: unknown[] = []
    const guard = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: (info) => {
        dumps.push(info)
        return '/tmp/x.json'
      },
    })
    return { guard, dumps, baseline: () => saved }
  }

  it('重载后第一次 tools 变了 = 静默重置（装机场景），不抛不落现场', () => {
    // 模拟：旧进程写了基线（tools 空），重载后新守卫第一次遇到的 tools 变了
    let saved: PrefixFingerprint | null = null
    const guardA = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: () => '/tmp/x.json',
    })
    guardA.check(req(['a', 'b'])) // 旧进程最后请求：tools = []
    const guardB = createPrefixGuard({
      // 新守卫实例 = 重载后；baseline 从库里读回（saved）
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: () => {
        throw new Error('不该落现场')
      },
    })
    expect(() =>
      guardB.check(
        req(['a', 'b', 'c'], { tools: [{ name: 't', description: '', inputSchema: {} }] as never }),
      ),
    ).not.toThrow()
  })

  it('同进程第二次 tools 变了照抛——特判只给重载后的第一请求', () => {
    const { guard } = harness()
    guard.check(req(['a', 'b']))
    expect(() => guard.check(req(['a', 'b'], { system: '运行中被偷改' }))).toThrow(
      PrefixBrokenError,
    )
  })

  it('重载后第一次 messages 变了照抛——叶子覆盖那种真改写不因重载豁免', () => {
    let saved: PrefixFingerprint | null = null
    const guardA = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: () => '/tmp/x.json',
    })
    guardA.check(req(['a', 'b', 'c']))
    const guardB = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: () => '/tmp/x.json',
    })
    expect(() => guardB.check(req(['a', 'X', 'c']))).toThrow(PrefixBrokenError)
  })
})

describe('守卫状态机', () => {
  const harness = () => {
    let saved: PrefixFingerprint | null = null
    const dumps: unknown[] = []
    const guard = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: (info) => {
        dumps.push(info)
        return '/tmp/x.json'
      },
    })
    return { guard, dumps }
  }

  it('违规抛 PrefixBrokenError、落现场；之后以违规那次为新基线（再发能继续）', () => {
    const { guard, dumps } = harness()
    guard.check(req(['a', 'b']))
    expect(() => guard.check(req(['a', 'X', 'c']))).toThrow(PrefixBrokenError)
    expect(dumps).toHaveLength(1)
    expect(() => guard.check(req(['a', 'X', 'c', 'd']))).not.toThrow()
  })

  it('压缩点放行且只放行一次', () => {
    const { guard } = harness()
    guard.check(req(['a', 'b']))
    guard.allowRewrite()
    expect(() => guard.check(req(['摘要', 'b']))).not.toThrow()
    expect(() => guard.check(req(['又改', 'b']))).toThrow(PrefixBrokenError)
  })

  it('配置键变了（只改 settings 的窗口，system 随之变）= 用户的选择，不报', () => {
    const { guard } = harness()
    guard.check(req(['a', 'b']), 'win=3000')
    expect(() =>
      guard.check(req(['a', 'b'], { system: '窗口 200000' }), 'win=200000'),
    ).not.toThrow()
    // 配置键不变时同样的 system 变化照报
    expect(() => guard.check(req(['a', 'b'], { system: '偷改' }), 'win=200000')).toThrow(
      PrefixBrokenError,
    )
  })

  it('版本号变了（用户升级扩展，工具描述随之变）= 静默换基线；同进程后续偷改照报', () => {
    let saved: PrefixFingerprint | null = null
    const mk = (version: string) =>
      createPrefixGuard({
        baseline: { read: () => saved, write: (fp) => (saved = fp) },
        dump: () => null,
        version,
      })
    mk('0.1.3').check(req(['a', 'b']))
    const tools = [{ name: 't', description: '新描述', inputSchema: {} }] as never
    const g = mk('0.1.4')
    expect(() => g.check(req(['a', 'b'], { tools }))).not.toThrow()
    // 同一进程的后续请求：基线已是 tools 版，原样再发不炸
    expect(() => g.check(req(['a', 'b'], { tools }))).not.toThrow()
    // 偷改 system：重载特判只给第一次，这里要报
    expect(() => g.check(req(['a', 'b'], { tools, system: '偷改' }))).toThrow(PrefixBrokenError)
  })

  it('旧版落的基线没有版本字段（0.1.3 升上来）= 视为版本变了，不报', () => {
    const { system, tools, messages, params } = fingerprint(req(['a', 'b']))
    let saved: PrefixFingerprint | null = { params, system, tools, messages }
    const guard = createPrefixGuard({
      baseline: { read: () => saved, write: (fp) => (saved = fp) },
      dump: () => null,
      version: '0.1.4',
    })
    expect(() => guard.check(req(['a', 'b'], { system: '新版内建段' }))).not.toThrow()
    expect(saved?.version).toBe('0.1.4')
  })

  it('会话重建后（新守卫实例）违规：现场里 prev 仍有上一条请求原文', async () => {
    // 2026-09-23 真机教训：守卫实例随会话重建而弃，内存 prev 没了，现场文件
    // 里 prev 只剩 null，两条请求没法 diff。原文必须平时就落盘（last-requests/）
    const dir = await mkdtemp(join(tmpdir(), 'sc-pg-prev-'))
    dirs.push(dir)
    const file = join(dir, 'prev.json')
    const prevStore = {
      read: () => {
        try {
          return JSON.parse(readFileSync(file, 'utf8')) as Request
        } catch {
          return null
        }
      },
      write: (r: Request) => writeFileSync(file, JSON.stringify(r)),
    }
    let saved: PrefixFingerprint | null = null
    const dumps: { prev: Request | null; next: Request }[] = []
    const mk = () =>
      createPrefixGuard({
        baseline: { read: () => saved, write: (fp) => (saved = fp) },
        prev: prevStore,
        dump: (info) => {
          dumps.push(info)
          return '/tmp/x.json'
        },
      })
    mk().check(req(['a', 'b']))
    // 会话重建：新实例，内存里的 prev 没了——现场只能靠落盘原文
    expect(() => mk().check(req(['a', 'X', 'c']))).toThrow(PrefixBrokenError)
    expect(dumps[0]?.prev?.messages.map((m) => (m.parts[0] as { text: string }).text)).toEqual([
      'a',
      'b',
    ])
  })

  it('请求参数变了（换模型/档位）= 用户的选择，基线静默重置', () => {
    const { guard } = harness()
    guard.check(req(['a', 'b']))
    expect(() => guard.check(req(['完全不同'], { model: 'm2' }))).not.toThrow()
  })

  it('放行票落库：压缩点之后重建守卫（reload），下一次改写照样放行、只放行一次', () => {
    let saved: PrefixFingerprint | null = null
    let ticket = false
    const mk = () =>
      createPrefixGuard({
        baseline: { read: () => saved, write: (fp) => (saved = fp) },
        ticket: {
          set: () => (ticket = true),
          take: () => {
            const hit = ticket
            ticket = false
            return hit
          },
        },
        dump: () => null,
      })
    const g1 = mk()
    g1.check(req(['a', 'b']))
    g1.allowRewrite()
    const g2 = mk()
    expect(() => g2.check(req(['摘要', 'b']))).not.toThrow()
    expect(() => g2.check(req(['又改', 'b']))).toThrow(PrefixBrokenError)
    // 同进程放行时票也撕掉：不然重建后的守卫会凭这张旧票再放行一回
    g2.allowRewrite()
    g2.check(req(['再压', 'b']))
    expect(() => mk().check(req(['偷改', 'b']))).toThrow(PrefixBrokenError)
  })
})

// ── 端到端 ─────────────────────────────────────────────────────

const KEY = 'sk-SENTINEL-prefix'
const usage = (): Usage => ({
  inputTokens: 1,
  outputTokens: 1,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  reasoningTokens: 0,
})
const says = (text: string): StreamEvent[] => [
  { type: 'text_start' },
  { type: 'text_delta', text },
  { type: 'text_end' },
  { type: 'finish', reason: 'stop', usage: usage() },
]
const SSE = (text: string) =>
  [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${text}"}}`,
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    '',
  ].join('\n')
/** 摘要/合并模型：L0 与合并的 system 不同（合并的含「索引」），各回各的 */
const summaryFetch = (async (_url: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as { system?: unknown }
  const system = JSON.stringify(body.system ?? '')
  const text = system.includes('索引') ? 'L1：合并了' : 'L0：读了文件'
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(SSE(text)))
        c.close()
      },
    }),
    { status: 200 },
  )
}) as unknown as typeof fetch

const long = (label: string) => `${label}${'。这是为了把上下文撑大而重复的内容'.repeat(20)}`

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'sc-prefix-'))
  dirs.push(dir)
  const globalPath = join(dir, 'settings.json')
  await writeFile(
    globalPath,
    JSON.stringify({
      provider: 'p',
      model: 'm',
      providers: {
        p: {
          protocol: 'anthropic-messages',
          baseUrl: 'https://example.invalid',
          apiKey: '${TEST_KEY}',
          models: { m: { contextWindow: 3_000 } },
        },
      },
      request: { maxTokens: 500 },
      memory: {
        unloadTargetRatio: 0.001,
        keepHeadChars: 40,
        clipThresholdChars: 0,
        mergeFactor: 2,
        indexRatio: 0.001, // 配额极小：一有 2 条在场的 L0 就合——逼出合并路径
        indexMinTokens: 0,
        hotLeaves: 0,
        warmLeaves: 0,
        idleSummarizeDelayMs: 0,
      },
    }),
    'utf8',
  )
  return { dir, globalPath }
}

const open = (dir: string, globalPath: string) =>
  getSession(dir, {
    globalPath,
    env: { TEST_KEY: KEY },
    tools: [],
    stream: ((request: Request) => {
      // 真实 usage 跟着请求走（同 summary-e2e 的说明）：固定报 1 的话，
      // 跨 turn 的预算基线恢复后 currentUsage 永远从 1 起算，卸载不触发
      const inputTokens = request.messages.reduce((n, m) => n + estimateMessageTokens(m.parts), 0)
      const events = says('答。这段回答也要够长才卸得动'.repeat(8)).map((ev) =>
        ev.type === 'finish' ? { ...ev, usage: { ...ev.usage, inputTokens } } : ev,
      )
      return (async function* () {
        for (const ev of events) yield ev
      })()
    }) as LoopDeps['stream'],
    fetchImpl: summaryFetch,
    skipLock: true,
  })

const collect = async (source: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> => {
  const out: AgentEvent[] = []
  for await (const ev of source) out.push(ev)
  return out
}
const prefixErrors = (evs: AgentEvent[]) =>
  evs.filter((e) => e.type === 'error' && e.message.includes('前缀'))

describe('前缀不变式（真 session 端到端）', () => {
  it('多轮 + 空闲摘要 + 卸载 + 合并全程：守卫一次都不响，且摘要与合并确实发生过', async () => {
    const { dir, globalPath } = await workspace()
    const s = await open(dir, globalPath)
    const all: AgentEvent[] = []
    for (let i = 1; i <= 10; i++) {
      all.push(...(await collect(s.send(long(`第${i}个问题`)))))
      // 每轮之间让摘要器跑（旧代码里这里生成的摘要会当场进场、改前缀）
      for (let k = 0; k < 3; k++) await s.summarizeIdle()
    }
    await s.close()
    expect(prefixErrors(all)).toEqual([])
    // 前提：被测路径真的走过——卸载发生了、摘要进过场、合并出过 L1
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
    const sums = db.prepare('SELECT level, in_context FROM summaries').all() as {
      level: number
      in_context: number
    }[]
    db.close()
    expect(all.some((e) => e.type === 'unloaded')).toBe(true)
    expect(
      sums.some((r) => r.level === 0 && r.in_context === 1) || sums.some((r) => r.level >= 1),
    ).toBe(true)
    expect(sums.some((r) => r.level >= 1)).toBe(true)
    // 上一请求原文落盘（违规现场里 prev 的来源，2026-09-23 起每请求覆盖写）
    expect(existsSync(join(dir, MEMORY_RELATIVE, 'last-requests', 'main.json'))).toBe(true)
  })

  it('重启（reload）后缓存还热：第一次请求照样接得上上一次的前缀', async () => {
    const { dir, globalPath } = await workspace()
    const s1 = await open(dir, globalPath)
    await collect(s1.send('短问一'))
    await collect(s1.send('短问二'))
    await s1.close()
    const s2 = await open(dir, globalPath)
    const evs = await collect(s2.send('重启后短问'))
    await s2.close()
    expect(prefixErrors(evs)).toEqual([])
  })

  it('升级扩展后首请求（基线是旧版落的、工具描述变了）不报错；同版本改工具照报', async () => {
    // 2026-10-24：0.1.3→0.1.4 工具描述变了，旧基线让老用户每个项目首条
    // 消息都报「tools 变了…是 bug」。旧版基线没有 version 字段
    const { dir, globalPath } = await workspace()
    const s1 = await open(dir, globalPath)
    await collect(s1.send('短问一'))
    await s1.close()
    const withTool = () =>
      getSession(dir, {
        globalPath,
        env: { TEST_KEY: KEY },
        tools: [
          {
            name: 'echo',
            definition: { name: 'echo', description: '新版描述', parameters: { type: 'object' } },
            execute: async () => ({ output: '', exitCode: 0, isError: false }),
          } as never,
        ],
        stream: (() =>
          (async function* () {
            for (const ev of says('短答')) yield ev
          })()) as LoopDeps['stream'],
        fetchImpl: summaryFetch,
        skipLock: true,
      })
    // 对照：同版本（开发装机）改了工具描述——2026-11-06 推翻原判（原断言照报）：
    // 真机 13 次「tools 变了」全是装机+reload 后第一请求，每装一次用户会话断
    // 一次——重载后第一次放行（prefix-guard 的 firstOfProcess 特判），不打扰
    const same = await withTool()
    expect(prefixErrors(await collect(same.send('同版本')))).toHaveLength(0)
    await same.close()

    const s3 = await open(dir, globalPath)
    await collect(s3.send('回到无工具'))
    await s3.close()
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    const row = db.prepare('SELECT owner, fingerprint FROM prefix_baseline').get() as {
      fingerprint: string
    }
    const { version: _drop, ...legacy } = JSON.parse(row.fingerprint) as PrefixFingerprint
    db.prepare('UPDATE prefix_baseline SET fingerprint = ?').run(JSON.stringify(legacy))
    db.close()

    const upgraded = await withTool()
    const evs = await collect(upgraded.send('升级后首问'))
    await upgraded.close()
    expect(prefixErrors(evs)).toEqual([])
  })

  it('大窗口下（请求都不是压缩点）空闲摘要照写，但不进场、前缀不动——旧 bug 的正面回归', async () => {
    // 2026-09-23 request1/request2：摘要在非压缩点进场/合并生效，113 条消息
    // 只命中前 18 条。这里造「有 ready 摘要、却没到压缩点」的现场
    const { dir, globalPath } = await workspace()
    const s1 = await open(dir, globalPath)
    for (let i = 1; i <= 4; i++) await collect(s1.send(long(`第${i}个问题`)))
    await s1.close()
    const cfg = JSON.parse(readFileSync(globalPath, 'utf8'))
    cfg.providers.p.models.m.contextWindow = 200_000
    await writeFile(globalPath, JSON.stringify(cfg), 'utf8')

    const s = await open(dir, globalPath)
    const inCtx = () => {
      const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
      const r = db.prepare('SELECT COUNT(*) AS n FROM summaries WHERE in_context = 1').get() as {
        n: number
      }
      const all = db.prepare('SELECT COUNT(*) AS n FROM summaries').get() as { n: number }
      db.close()
      return { inCtx: r.n, all: all.n }
    }
    const evs: AgentEvent[] = []
    evs.push(...(await collect(s.send('短问一'))))
    const before = inCtx()
    for (let k = 0; k < 6; k++) await s.summarizeIdle()
    const mid = inCtx()
    expect(mid.all).toBeGreaterThan(before.all) // 前提：空闲期确实写出了新摘要
    for (let i = 0; i < 3; i++) evs.push(...(await collect(s.send(`短问${i + 2}`))))
    await s.close()
    expect(prefixErrors(evs)).toEqual([])
    expect(inCtx().inCtx).toBe(before.inCtx) // 新摘要只落 ready，没进场
  })

  it('后台偷改前缀（在场摘要被翻掉）→ 下一次请求当场报错、不发出去、现场落盘', async () => {
    const { dir, globalPath } = await workspace()
    // 小窗口下每问都超预算 = 每问都是压缩点，改写被放行。所以先用小窗口
    // 攒出在场摘要，再换大窗口重开——之后的请求都不是压缩点
    const s1 = await open(dir, globalPath)
    for (let i = 1; i <= 6; i++) {
      await collect(s1.send(long(`第${i}个问题`)))
      await s1.summarizeIdle()
    }
    await s1.close()
    const cfg = JSON.parse(readFileSync(globalPath, 'utf8'))
    cfg.providers.p.models.m.contextWindow = 200_000
    await writeFile(globalPath, JSON.stringify(cfg), 'utf8')

    const sent: number[] = []
    const s = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [],
      stream: (() => {
        sent.push(1)
        return (async function* () {
          for (const ev of says('短答')) yield ev
        })()
      }) as LoopDeps['stream'],
      fetchImpl: summaryFetch,
      skipLock: true,
    })
    expect(prefixErrors(await collect(s.send('短问一')))).toEqual([]) // 对照：不篡改就不响

    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    const inCtx = db.prepare('SELECT id FROM summaries WHERE in_context = 1 LIMIT 1').get() as
      | { id: number }
      | undefined
    expect(inCtx).toBeDefined() // 前提
    // 模拟一个违规的改写者：不经过压缩点，直接把在场摘要撤下
    db.prepare('UPDATE summaries SET in_context = 0 WHERE id = ?').run(inCtx!.id)
    db.close()

    const before = sent.length
    const evs = await collect(s.send('短问二'))
    await s.close()
    const errs = prefixErrors(evs)
    expect(errs).toHaveLength(1)
    expect(sent.length).toBe(before) // 没发出去——发了就是一次全价请求
    const path = /现场：([^）]+)）/.exec((errs[0] as { message: string }).message)?.[1]
    expect(path).toBeDefined()
    expect(existsSync(path!)).toBe(true)
    const dump = JSON.parse(readFileSync(path!, 'utf8')) as { break: { part: string } }
    expect(dump.break.part).toBe('messages')
  })
})

describe('发出去的必须先在库里（checkpoint）', () => {
  it('工具结果在下一次请求发出前已落库——此时 reload，重启后前缀接得上', async () => {
    // 2026-09-23 某项目真机：工具结果只在下一个 step_finish 落盘，
    // 请求在途时 reload，重启后工具调用被补成「中断」占位，前缀对不上
    const { dir, globalPath } = await workspace()
    let call = 0
    let toolRowsAtSecondRequest = -1
    const stream = (() => {
      call++
      if (call === 2) {
        const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
        toolRowsAtSecondRequest = (
          db
            .prepare(`SELECT COUNT(*) AS n FROM messages WHERE role = 'tool' AND state = 'live'`)
            .get() as { n: number }
        ).n
        db.close()
      }
      const events: StreamEvent[] =
        call === 1
          ? [
              { type: 'tool_input_start', id: 'c1', name: 'echo' },
              { type: 'tool_input_delta', id: 'c1', partial: '{}' },
              { type: 'tool_input_end', id: 'c1', name: 'echo', input: {} },
              { type: 'finish', reason: 'tool-calls', usage: usage() },
            ]
          : says('好了')
      return (async function* () {
        for (const ev of events) yield ev
      })()
    }) as LoopDeps['stream']
    const s = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [
        {
          name: 'echo',
          definition: { name: 'echo', description: 'd', parameters: { type: 'object' } },
          execute: async () => ({ output: '工具的真实输出', exitCode: 0, isError: false }),
        } as never,
      ],
      stream,
      fetchImpl: summaryFetch,
      skipLock: true,
    })
    const evs = await collect(s.send('调个工具'))
    await s.close()
    expect(call).toBe(2) // 前提：确实走了「工具 → 第二次请求」
    expect(evs.filter((e) => e.type === 'error')).toEqual([])
    expect(toolRowsAtSecondRequest).toBe(1)
  })
})

describe('手动压缩（compactNow，2026-10-17）', () => {
  // 大窗口：请求都不是压缩点，只有按钮能触发——这样「前缀变了」只可能来自手动压缩
  const bigWindow = async () => {
    const { dir, globalPath } = await workspace()
    const cfg = JSON.parse(readFileSync(globalPath, 'utf8'))
    cfg.providers.p.models.m.contextWindow = 200_000
    await writeFile(globalPath, JSON.stringify(cfg), 'utf8')
    return { dir, globalPath }
  }
  // 纯文本 step 卸载是恒等的（unloadOldest：只判冷不存根），要有大段工具
  // 输出才卸得动、前缀才真的变——每次 send = 调一次工具 + 答一句
  const openTool = (dir: string, globalPath: string) => {
    let call = 0
    return getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [
        {
          name: 'echo',
          definition: { name: 'echo', description: 'd', parameters: { type: 'object' } },
          execute: async () => ({
            output: '工具的大段输出。'.repeat(200),
            exitCode: 0,
            isError: false,
          }),
        } as never,
      ],
      stream: (() => {
        call++
        const id = `c${call}`
        const events: StreamEvent[] =
          call % 2 === 1
            ? [
                { type: 'tool_input_start', id, name: 'echo' },
                { type: 'tool_input_delta', id, partial: '{}' },
                { type: 'tool_input_end', id, name: 'echo', input: {} },
                { type: 'finish', reason: 'tool-calls', usage: usage() },
              ]
            : says('好了')
        return (async function* () {
          for (const ev of events) yield ev
        })()
      }) as LoopDeps['stream'],
      fetchImpl: summaryFetch,
      skipLock: true,
    })
  }
  const unloadedRows = (dir: string): number => {
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
    const r = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE state = 'unloaded'").get() as {
      n: number
    }
    db.close()
    return r.n
  }

  it('空闲时压缩：保底区外卸掉，下一次请求的前缀改写被放行（守卫不响）', async () => {
    const { dir, globalPath } = await bigWindow()
    const s = await openTool(dir, globalPath)
    const evs: AgentEvent[] = []
    for (let i = 1; i <= 4; i++) evs.push(...(await collect(s.send(long(`第${i}个问题`)))))
    expect(evs.some((e) => e.type === 'unloaded')).toBe(false) // 前提：自动车一趟没开
    expect(unloadedRows(dir)).toBe(0)

    const r = await s.compactNow()
    expect(r.ok && r.unloaded).toBeGreaterThan(0)
    expect(unloadedRows(dir)).toBeGreaterThan(0)

    const after = await collect(s.send('压完再问'))
    await s.close()
    expect(prefixErrors(after)).toEqual([])
  })

  it('压完没发消息就 reload：放行票在库里，重建后的第一次请求照样放行', async () => {
    const { dir, globalPath } = await bigWindow()
    const s1 = await openTool(dir, globalPath)
    for (let i = 1; i <= 4; i++) await collect(s1.send(long(`第${i}个问题`)))
    const r = await s1.compactNow()
    expect(r.ok && r.unloaded).toBeGreaterThan(0) // 前提：前缀确实被改写了
    await s1.close()

    const s2 = await openTool(dir, globalPath)
    const evs = await collect(s2.send('reload 后再问'))
    const again = await collect(s2.send('再问一句'))
    await s2.close()
    expect(prefixErrors(evs)).toEqual([])
    expect(prefixErrors(again)).toEqual([])
  })

  it('运行中拒绝压缩；压缩进行中来的 send 排队，压完开跑并进历史', async () => {
    const { dir, globalPath } = await bigWindow()
    const s = await openTool(dir, globalPath)
    for (let i = 1; i <= 3; i++) await collect(s.send(long(`第${i}个问题`)))

    const busy = s.send('正在跑的这一轮')
    expect(await s.compactNow()).toEqual({ ok: false, message: '正在运行，停止后才能压缩' })
    await collect(busy)

    const pending = s.compactNow()
    const sending = collect(s.send('压缩途中插进来的'))
    expect((await pending).ok).toBe(true)
    const evs = await sending
    await s.close()
    expect(evs.filter((e) => e.type === 'error')).toEqual([])
    expect(evs.some((e) => e.type === 'text_delta')).toBe(true)
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
    const hits = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE content_json LIKE '%压缩途中插进来的%'")
      .get() as {
      n: number
    }
    db.close()
    expect(hits.n).toBe(1)
  })

  it('压缩中排队的 send 被 stop 取消：压完也不发、不进历史', async () => {
    const { dir, globalPath } = await bigWindow()
    const s = await openTool(dir, globalPath)
    for (let i = 1; i <= 3; i++) await collect(s.send(long(`第${i}个问题`)))

    const pending = s.compactNow()
    const sending = collect(s.send('会被停止取消的消息'))
    s.interrupt('stop')
    expect((await pending).ok).toBe(true)
    const evs = await sending
    await s.close()
    expect(evs).toEqual([])
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
    const hits = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE content_json LIKE '%会被停止取消的消息%'")
      .get() as {
      n: number
    }
    db.close()
    expect(hits.n).toBe(0)
  })

  it('压缩中排队的 send 在会话 close 后被取消：不在已关的库上醒来开轮', async () => {
    const { dir, globalPath } = await bigWindow()
    const s = await openTool(dir, globalPath)
    for (let i = 1; i <= 3; i++) await collect(s.send(long(`第${i}个问题`)))

    const pending = s.compactNow()
    const sending = collect(s.send('关闭时还在等压缩的消息'))
    await s.close()
    await pending
    expect(await sending).toEqual([])
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
    const hits = db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE content_json LIKE '%关闭时还在等压缩的消息%'",
      )
      .get() as { n: number }
    db.close()
    expect(hits.n).toBe(0)
  })
})
