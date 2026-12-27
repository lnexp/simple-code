import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../src/events.ts'
import type { Usage } from '../src/llm/types.ts'
import { hotSummaryIds, indexTokens } from '../src/loop/assemble.ts'
import { regionsEstimate } from '../src/loop/regions.ts'
import type { StreamEvent } from '../src/loop/retry.ts'
import { fingerprintOfSummaries, indexMembers } from '../src/loop/summarize.ts'
import { getSession } from '../src/session/session.ts'
import { MEMORY_RELATIVE, openStore } from '../src/session/store.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const KEY = 'sk-SENTINEL-precheck'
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

/** 指纹与 quota 复刻要用的配置值（与 settings.json 里的保持一致） */
const MEM = {
  summaryMinTokens: 0,
  idleSummarizeDelayMs: 0,
  // 本文件测合并预检；关掉小 turn 攒批，避免 11 轮短对话先攒成少数几条
  turnBatchTokens: 0,
  indexRatio: 0.05,
  indexMinTokens: 0,
  hotLeaves: 0,
  warmLeaves: 0,
}
const QUOTA_BASE = Math.max(100_000 * 0.1, 100_000 - (4_000 + 2_000)) * MEM.indexRatio

async function workspace(over: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sc-precheck-'))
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
          models: { m: { contextWindow: 100_000 } },
        },
      },
      request: { maxTokens: 4_000 },
      ...over,
      memory: { ...MEM, ...(over.memory as Record<string, unknown> | undefined) },
    }),
    'utf-8',
  )
  return { dir, globalPath }
}

const SUMMARY_SSE = (text: string) =>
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

/** 摘要/合并 fetch：记调用序；第 i 次回 texts[i-1]（缺省短文），可中途改为回空文本（模型不通） */
function summaryFetch(texts: string[] = []) {
  let n = 0
  let failFrom = Number.POSITIVE_INFINITY
  const impl = (async () => {
    const i = ++n
    // 空文本：requestMerge/requestSummary 拿到空串 → llm_failed / rewrite 提前退出
    const text = i >= failFrom ? '' : (texts[i - 1] ?? '摘要内容')
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(SUMMARY_SSE(text)))
          c.close()
        },
      }),
      { status: 200 },
    )
  }) as typeof fetch
  return { impl, calls: () => n, failFrom: (k: number) => (failFrom = k) }
}

const drain = async (source: AsyncIterable<AgentEvent>) => {
  for await (const _ of source) {
    /* 只为跑完 */
  }
}

function scripted(rounds: string[]) {
  let calls = 0
  const stream = () => {
    const round = says(rounds[calls] ?? '答完')
    calls += 1
    return (async function* () {
      for (const ev of round) yield ev as never
    })()
  }
  return stream as never
}

async function sessionWithHistory(
  fetchImpl: typeof fetch,
  over: Record<string, unknown> = {},
  rounds = 2,
) {
  const { dir, globalPath } = await workspace(over)
  const session = await getSession(dir, {
    globalPath,
    env: { TEST_KEY: KEY },
    tools: [],
    stream: scripted(Array.from({ length: rounds }, (_, i) => `答${i}`)),
    fetchImpl,
    skipLock: true,
  })
  for (let i = 0; i < rounds; i++) await drain(session.send(`第${i}个问题`))
  return { dir, session }
}

/**
 * wrap node:sqlite，按 where 分开数三种摘要读：
 * - main/trunk：轻量行或全文读的总次数（预检跳过的调用应为 0）
 * - fullMain/fullTrunk：不带 id 的整表全文读（优化后合并循环不应再出现）
 */
function countLoads() {
  const orig = DatabaseSync.prototype.prepare
  const n = { main: 0, trunk: 0, fullMain: 0, fullTrunk: 0 }
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    const st = orig.call(this, sql)
    const isLite =
      sql.includes('FROM summaries') &&
      sql.includes('covers_to, status, in_context, superseded_by, owner, parked')
    const isFull = sql.includes('AS turn_from') && sql.includes('FROM summaries')
    if (isLite || isFull) {
      const where = sql.includes("owner = 'trunk'")
        ? 'trunk'
        : sql.includes('owner IS NULL')
          ? 'main'
          : null
      if (where) {
        const isFullTable = isFull && !sql.includes('AND id IN (')
        for (const m of ['all', 'get', 'iterate'] as const) {
          const f = (
            (st as unknown as Record<string, unknown>)[m] as
              | ((...a: unknown[]) => unknown)
              | undefined
          )?.bind(st)
          if (!f) continue
          ;(st as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
            n[where as 'main' | 'trunk']++
            if (isFullTable && where === 'main') n.fullMain++
            if (isFullTable && where === 'trunk') n.fullTrunk++
            return f(...a)
          }
        }
      }
    }
    return st
  } as typeof DatabaseSync.prototype.prepare
  return {
    main: () => n.main,
    trunk: () => n.trunk,
    fullMain: () => n.fullMain,
    fullTrunk: () => n.fullTrunk,
    done: () => {
      DatabaseSync.prototype.prepare = orig
    },
  }
}

/** 到稳态：idle 到模型调用不再涨（之后那轮停在哪，mergeIdle/applyIdle 就记在哪） */
async function toIdle(session: { summarizeIdle(): Promise<void> }, calls: () => number) {
  for (let i = 0; i < 40; i++) {
    const before = calls()
    await session.summarizeIdle()
    await new Promise((r) => setTimeout(r, 30))
    if (calls() === before) return
  }
  throw new Error('40 轮没到稳态')
}

const rawDb = (dir: string) => new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
const firstStepId = (dir: string) =>
  (rawDb(dir).prepare('SELECT MIN(id) AS id FROM steps').get() as { id: number }).id

const PENDING = (stepId: number) => ({
  level: 0,
  coversFrom: stepId,
  coversTo: stepId,
  name: '',
  text: '占位',
  status: 'pending' as const,
  inContext: false,
  supersededBy: null,
  head: null,
  archivePath: null,
})

describe('mergeWhileDue 无活预检', () => {
  it('JS 与 SQL 指纹同值；别的连接写库后两边同步变', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const store = openStore(dir)
    const before = fingerprintOfSummaries(store.summaries())
    expect(before).toBe(store.summaryFingerprint())
    const other = openStore(dir) // 同库第二个连接
    other.addSummary(PENDING(firstStepId(dir)))
    other.close()
    const after = fingerprintOfSummaries(store.summaries())
    expect(after).not.toBe(before)
    expect(after).toBe(store.summaryFingerprint())
    store.close()
    await session.close()
  })

  it('稳态没变时跳过整表读（主任务与主干都不读），复刻原路判定确是 under_quota', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    expect(f.calls()).toBeGreaterThan(0) // 前提：确实经过完整计算
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBe(0)
      expect(c.trunk()).toBe(0)
    } finally {
      c.done()
    }
    // 跳过时原路算出的结论确实也是没活：复刻 under_quota 判定（ratio=1，无 regions 行）
    const store = openStore(dir)
    const index = indexMembers(store.summaries())
    const hot = hotSummaryIds(index, { hotLeaves: 0 })
    const size = indexTokens(index, store.leafBodies(index.filter((s) => hot.has(s.id))))
    store.close()
    expect(size).toBeLessThanOrEqual(QUOTA_BASE)
    await session.close()
  })

  it('新增 pending 行（别的连接写库）→ 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const other = openStore(dir)
    other.addSummary(PENDING(firstStepId(dir)))
    other.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('finishSummary 的 status/text 更新（pending→ready）→ 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const other = openStore(dir)
    const id = other.addSummary(PENDING(firstStepId(dir)))
    other.startSummary(id)
    other.finishSummary(id, '真正内容', '标题')
    other.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('superseded_by 更新 → 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const db = rawDb(dir)
    const { a, b } = db
      .prepare(
        'SELECT id AS a, (SELECT MIN(id) FROM summaries WHERE id != t.id) AS b FROM summaries t LIMIT 1',
      )
      .get() as { a: number; b: number }
    db.prepare('UPDATE summaries SET superseded_by = ? WHERE id = ?').run(b, a)
    db.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('合并循环只读轻量列 + 按 id 取稳态成员全文，不整表读全文', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(
      f.impl,
      { memory: { mergeFactor: 2, indexRatio: 0.0001, hotLeaves: 0, warmLeaves: 0 } },
      4,
    )
    await toIdle(session, f.calls)
    const db = rawDb(dir)
    db.prepare(
      `UPDATE summaries SET in_context = 1 WHERE level = 0 AND id IN
       (SELECT id FROM summaries WHERE level = 0 ORDER BY covers_from LIMIT 4)`,
    ).run()
    // 与索引无关的可见旧行：它们在 summaries 表里，但选组/尺寸不需要它们的
    // 全文；旧实现每次 kick 会把所有可见行的 text 一起读出来
    const insert = db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, ?, 'ready', 0, NULL)`,
    )
    for (let i = 0; i < 300; i++) insert.run(900000 + i, 900000 + i, `旧行 ${i} `.repeat(20))
    db.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0) // 预检 miss → 走了完整计算
      expect(c.fullMain()).toBe(0) // 但没有整表读全文
    } finally {
      c.done()
    }
    const after = rawDb(dir)
    const merged = after.prepare('SELECT COUNT(*) AS n FROM summaries WHERE level > 0').get() as {
      n: number
    }
    after.close()
    expect(merged.n).toBeGreaterThan(0) // 前提：确实发生了合并，不是空走
    await session.close()
  })

  it('in_context 一开一关（SUM 不变）→ 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    // 先插一条 in_context=1 的行 X（SUM 基数抬起来），再「开 Y、关 X」：
    // 之后 SUM 与 afterSum 采样点相同，变的是**哪些行**在场——id 加权和的战场
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, '占位X', 'ready', 1, NULL)`,
    ).run(stepId, stepId)
    db.close()
    // 吸收插行本身带来的指纹变化（INSERT 改行数/id 和），让下一次完整计算
    // 把「含 X 在场」的状态记下来——之后唯一的扰动才是「开 Y 关 X」
    await toIdle(session, f.calls)
    const db2 = rawDb(dir)
    const beforeSum = (
      db2.prepare('SELECT SUM(in_context) AS s FROM summaries').get() as { s: number }
    ).s
    const onRow = (
      db2.prepare('SELECT MIN(id) AS id FROM summaries WHERE in_context = 0').get() as
        | { id: number }
        | undefined
    )?.id
    expect(onRow).toBeDefined() // 前提：有不在场的行可「开」（进场只在压缩点）
    const offRow = (db2.prepare('SELECT MAX(id) AS id FROM summaries').get() as { id: number }).id
    db2.prepare('UPDATE summaries SET in_context = 1 WHERE id = ?').run(onRow!)
    db2.prepare('UPDATE summaries SET in_context = 0 WHERE id = ?').run(offRow)
    const afterSum = (
      db2.prepare('SELECT SUM(in_context) AS s FROM summaries').get() as { s: number }
    ).s
    db2.close()
    expect(afterSum).toBe(beforeSum) // 一开一关：SUM(in_context) 不变，指纹必须仍能察觉
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('dropSummary 删行 → 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const other = openStore(dir)
    // 插一条多余的 pending 行（covers 已覆盖的段，不产生新的 L0 债），
    // 再让一次 idle 完整计算（指纹含它）；然后删掉它
    const victim = other.addSummary(PENDING(firstStepId(dir)))
    other.close()
    await toIdle(session, f.calls)
    const again = openStore(dir)
    again.dropSummary(victim)
    again.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('主干行变化（mergeSegments 合回的形态：trunk owner 新行）→ trunk 走原路、主任务不被别的 owner 误伤', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, '主干占位', 'ready', 0, 'trunk')`,
    ).run(stepId, stepId)
    db.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBe(0) // 主任务可见行没变（owner 过滤正确）
      expect(c.trunk()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('ratio 变化让 quota 缩小（上次 size 装不下）→ 走原路', async () => {
    // indexRatio 0.01：quota(ratio=0.5)=940、ratio=2 时减半到 470。手工插
    // 一条在场的 3000 字 L0（size≈750）落在 (470, 940)：稳态 under_quota
    // 记得住，ratio 换 2 后装不下、必须重算
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl, { memory: { indexRatio: 0.01 } }, 1)
    await toIdle(session, f.calls) // 还那一条 L0 债
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, ?, 'ready', 1, NULL)`,
    ).run(stepId, stepId, '块'.repeat(1500))
    db.close()
    await session.summarizeIdle() // 新行 → 走原路 → under_quota 记录（size≈750 < 940）
    const c0 = countLoads()
    await session.summarizeIdle()
    expect(c0.main()).toBe(0) // 前提：条目已记录且当前 quota 下确实跳过
    c0.done()
    await session.close()
    // 改 regions.jsonl 最后一行：real 提到 2×estimate → ratio=2 → quota 减半
    const path = join(dir, MEMORY_RELATIVE, 'regions.jsonl')
    const lines = (await readFile(path, 'utf8')).split('\n').filter((l) => l.trim() !== '')
    const last = lines.findLast((l) => JSON.parse(l).owner === null)
    expect(last).toBeDefined() // 前提：send 落过 regions 行
    const obj = JSON.parse(last!) as Record<string, unknown>
    obj.real = regionsEstimate(obj) * 2
    lines[lines.lastIndexOf(last!)] = JSON.stringify(obj)
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
    const second = await getSession(dir, {
      globalPath: join(dir, 'settings.json'),
      env: { TEST_KEY: KEY },
      tools: [],
      stream: scripted(['答']),
      fetchImpl: f.impl,
      skipLock: true,
    })
    const c = countLoads()
    try {
      await second.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await second.close()
  })

  it('配置变化（contextWindow 不同）→ 走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    await session.close()
    const globalPath = join(dir, 'settings.json')
    const cfg = JSON.parse(await readFile(globalPath, 'utf8')) as {
      providers: { p: { models: { m: { contextWindow: number } } } }
    }
    cfg.providers.p.models.m.contextWindow = 50_000
    await writeFile(globalPath, JSON.stringify(cfg), 'utf8')
    const second = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [],
      stream: scripted(['答']),
      fetchImpl: f.impl,
      skipLock: true,
    })
    const c = countLoads()
    try {
      await second.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await second.close()
  })

  it('llm_failed 不缓存：下次 idle 再试（fetch 再被调）', async () => {
    // 11 轮对话 11 条 L0 债：前 11 次 fetch 成功还完，第 12 次（合并）回空文本
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl, { memory: { indexRatio: 0.001 } }, 11)
    const store = openStore(dir)
    expect(store.summaries().length).toBe(0) // 前提：delayMs=0，send 不触发摘要，债在库里
    store.close()
    for (let i = 0; i < 11; i++) await session.summarizeIdle() // 每次 idle 还一段
    expect(f.calls()).toBe(11)
    // L0 全不在场（进场只在压缩点）时 indexMembers 是空的、size=0 恒
    // under_quota——手工翻 10 条在场，让「超配额 + 有组」成立
    const db = rawDb(dir)
    db.prepare(
      `UPDATE summaries SET in_context = 1 WHERE level = 0 AND id IN
       (SELECT id FROM summaries WHERE level = 0 ORDER BY covers_from LIMIT 10)`,
    ).run()
    db.close()
    f.failFrom(12)
    await session.summarizeIdle() // 超配额 → 有组 → requestMerge 拿到空 → llm_failed
    expect(f.calls()).toBe(12)
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(f.calls()).toBeGreaterThan(12) // 没缓存：又试了模型
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('rewriteOversized 摘要模型不通不缓存：下次 idle 再试', async () => {
    // 超长节点是装机前的存量形态（新生成的行出厂即被 clampIndexLine 压到
    // ≤400），所以用插入新行模拟存量：新行 id 会让指纹变化 → 预检必然 miss
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl, { memory: { indexRatio: 0.001 } }, 2)
    await toIdle(session, f.calls)
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (1, ?, ?, ?, 'ready', 1, NULL)`,
    ).run(stepId, stepId + 1, '长'.repeat(500))
    db.close()
    const store = openStore(dir)
    expect(store.summaries().some((s) => s.level >= 1 && s.text.length > 400)).toBe(true) // 前提：超长节点在场
    store.close()
    f.failFrom(f.calls() + 1) // 之后的模型调用全部「不通」
    const calls1 = f.calls()
    await session.summarizeIdle() // 走原路：rewrite 尝试 → 空文本 → 提前退出，不记「没活」
    expect(f.calls()).toBeGreaterThan(calls1) // 前提：确实试了
    const calls2 = f.calls()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(f.calls()).toBeGreaterThan(calls2) // 没缓存：又走原路又试了 rewrite
      expect(c.main()).toBeGreaterThan(0)
    } finally {
      c.done()
    }
    await session.close()
  })

  it('rewrite 不通时 under_quota 也不记没活：下次 idle 重试（锁 oversizeClean 守卫）', async () => {
    // 与上一条互补：上一条 indexRatio 0.001 把配额压到超配额，停在
    // no_group——if (oversizeClean) 在 under_quota 分支里，走不到，门禁
    // 变异（改 if (true)）下它不红。本条默认 indexRatio 0.05（quota 4700），
    // 500 字的超长行也在配额内，第一次 idle 停在 under_quota：守卫在才能
    // 不记「没活」，下次 idle 才会再试重写（970cf85 门禁变异发现）
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl, {}, 2)
    await toIdle(session, f.calls)
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (1, ?, ?, ?, 'ready', 1, NULL)`,
    ).run(stepId, stepId + 1, '长'.repeat(500))
    db.close()
    const store = openStore(dir)
    expect(store.summaries().some((s) => s.level >= 1 && s.text.length > 400)).toBe(true) // 前提：超长节点在场
    store.close()
    f.failFrom(f.calls() + 1) // 之后的模型调用全部「不通」
    const calls1 = f.calls()
    await session.summarizeIdle() // 走原路：rewrite 尝试 → 空文本 → under_quota 不记「没活」
    expect(f.calls()).toBeGreaterThan(calls1) // 前提：确实试了
    const calls2 = f.calls()
    await session.summarizeIdle()
    await new Promise((r) => setTimeout(r, 50))
    expect(f.calls()).toBeGreaterThan(calls2) // 没记「没活」：下次 idle 又试了 rewrite
    await session.close()
  })

  it('no_group 不缓存：每次都走原路', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl, { memory: { indexRatio: 0.001 } }, 11)
    for (let i = 0; i < 10; i++) await session.summarizeIdle()
    await toIdle(session, f.calls) // 合并出 1 条 L1，停在 under_quota
    // 插一条 in_context=1 的 L0（covers 另一 step）：size 超配额、但 L0 只有
    // 1 条凑不满 mergeFactor，也无被夹节点 → 停在 no_group（不缓存）
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, '占位', 'ready', 1, NULL)`,
    ).run(stepId, stepId)
    db.close()
    const c = countLoads()
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 50))
      expect(c.main()).toBeGreaterThan(0) // 每次 idle 都走原路
    } finally {
      c.done()
    }
    await session.close()
  })
})

describe('碎片兜底：mergeWhileDue 段内合并与孤条停车', () => {
  it('带内容缝的碎段：正常无组 → 段内合并 → 仍超配额 → 孤条停车 → 压缩点生效', async () => {
    const f = summaryFetch()
    const { dir, globalPath } = await workspace({
      memory: {
        summaryMinTokens: 0,
        idleSummarizeDelayMs: 0,
        indexRatio: 0.0001,
        indexMinTokens: 0,
        hotLeaves: 0,
        warmLeaves: 0,
        mergeFactor: 10,
        overflowMergeFactor: 10,
      },
    })
    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [],
      stream: scripted(['答0', '答1', '答2', '答3', '答4', '答5', '答6']),
      fetchImpl: f.impl,
      skipLock: true,
    })
    for (let i = 0; i < 7; i++) await drain(session.send(`问题${i}`))
    const db = rawDb(dir)
    const steps = (db.prepare('SELECT id FROM steps ORDER BY id').all() as { id: number }[]).map(
      (r) => r.id,
    )
    db.close()
    expect(steps.length).toBeGreaterThanOrEqual(5)
    const blocker = steps[Math.floor(steps.length / 2)] ?? 0
    const seed = openStore(dir)
    for (const id of steps) {
      seed.addSummary(
        id === blocker
          ? {
              level: 0,
              coversFrom: id,
              coversTo: id,
              name: '',
              text: '占位',
              status: 'pending',
              inContext: false,
              supersededBy: null,
              head: null,
              archivePath: null,
            }
          : {
              level: 0,
              coversFrom: id,
              coversTo: id,
              name: '',
              text: `摘要内容${id}`,
              status: 'ready',
              inContext: true,
              supersededBy: null,
              head: null,
              archivePath: null,
            },
      )
    }
    seed.close()

    const calls: Record<string, unknown>[] = []
    const mod = await import('../src/runlog.ts')
    const spy = vi.spyOn(mod, 'logRun').mockImplementation((ev) => void calls.push(ev))
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 30))
    } finally {
      spy.mockRestore()
    }

    const records = calls.filter(
      (c) => c.ev === 'merge' && c.action === 'record' && c.fallback === true,
    )
    expect(records).toHaveLength(2)
    expect(records.map((r) => r.level)).toEqual([1, 1])
    // 两段都在内容缝（blocker step）两侧：合并 covers 不跨缝
    expect(records[0]?.to).toBeLessThan(blocker)
    expect(records[1]?.from).toBeGreaterThan(blocker)
    expect(calls.some((c) => c.ev === 'merge' && c.action === 'park')).toBe(true)

    const store = openStore(dir)
    const rows = store.summaries()
    const parents = rows.filter((r) => r.level === 1)
    expect(parents).toHaveLength(2)
    const parked = rows.filter((r) => r.parked === true)
    expect(parked).toHaveLength(1)
    const other = parents.find((p) => p.id !== parked[0]?.id)
    expect(other).toBeDefined()

    // 压缩点：停车父行及其子树收掉（返回覆盖 step 供剪存根），另一条父行正常生效
    const dropped = store.applyMerges()
    expect(dropped.size).toBeGreaterThan(0)
    const after = store.summaries()
    expect(after.find((s) => s.id === parked[0]?.id)?.inContext).toBe(false)
    expect(after.find((s) => s.id === other?.id)?.inContext).toBe(true)
    expect(after.every((s) => s.level === 1 || s.inContext === false)).toBe(true)
    store.close()
    await session.close()
  })
})

describe('applyMerges 无活预检', () => {
  it('无活跳过整表读；待生效合并走原路并生效；行变化后不跳过', async () => {
    const f = summaryFetch()
    const { dir, session } = await sessionWithHistory(f.impl)
    await toIdle(session, f.calls)
    await session.close()
    const t = openStore(dir).trunk()
    const c = countLoads()
    expect(t.applyMerges().size).toBe(0) // 第一次（无活）：跑完记录
    const reads1 = c.trunk() // trunk 视图的整表读记在 trunk 口径
    expect(c.fullTrunk()).toBe(0) // 判定只读轻量列，不整表读全文
    t.applyMerges() // 第二次：指纹没变 → 跳过整表读
    expect(c.trunk()).toBe(reads1)
    c.done()
    // 插一条待生效的合并根（trunk owner）：L0 在场、L1 待生效罩住它
    const stepId = firstStepId(dir)
    const db = rawDb(dir)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, 'l0', 'ready', 1, 'trunk')`,
    ).run(stepId, stepId)
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (1, ?, ?, 'l1', 'ready', 0, 'trunk')`,
    ).run(stepId, stepId)
    db.close()
    t.applyMerges() // 有活：L1 生效、L0 退场
    const l1 = t.summaries().find((s) => s.level === 1 && s.text === 'l1')
    const l0 = t.summaries().find((s) => s.text === 'l0')
    expect(l1?.inContext).toBe(true)
    expect(l0?.inContext).toBe(false)
    const c2 = countLoads() // 行变了：不跳过（整表读发生），跑完无值变化后重新记录
    t.applyMerges()
    expect(c2.trunk()).toBeGreaterThan(0)
    expect(c2.fullTrunk()).toBe(0)
    c2.done()
    t.close()
  })
})

describe('热温保护区与冷区优先（2026-12-15 预算模型）', () => {
  type Seeded = { level: number; from: number; to: number; text: string }
  const L0 = (id: number): Seeded => ({ level: 0, from: id, to: id, text: `L0 ${id}` })

  async function runMerge(
    memory: Record<string, unknown>,
    build: (steps: number[]) => Seeded[],
    rounds: number,
  ) {
    const f = summaryFetch()
    const { dir, globalPath } = await workspace({
      memory: { summaryMinTokens: 0, idleSummarizeDelayMs: 0, ...memory },
    })
    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [],
      stream: scripted(Array.from({ length: rounds }, (_, i) => `答${i}`)),
      fetchImpl: f.impl,
      skipLock: true,
    })
    for (let i = 0; i < rounds; i++) await drain(session.send(`问题${i}`))
    const db = rawDb(dir)
    const steps = (db.prepare('SELECT id FROM steps ORDER BY id').all() as { id: number }[]).map(
      (r) => r.id,
    )
    const ins = db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (?, ?, ?, ?, 'ready', 1, NULL)`,
    )
    for (const r of build(steps)) ins.run(r.level, r.from, r.to, r.text)
    db.close()
    const calls: Record<string, unknown>[] = []
    const mod = await import('../src/runlog.ts')
    const spy = vi.spyOn(mod, 'logRun').mockImplementation((ev) => void calls.push(ev))
    try {
      await session.summarizeIdle()
      await new Promise((r) => setTimeout(r, 30))
    } finally {
      spy.mockRestore()
    }
    const store = openStore(dir)
    const summaries = store.summaries()
    store.close()
    await session.close()
    return { steps, calls, summaries }
  }

  it('预算内：L0 溢出温区保底攒够一组才合，热/温保护行不动', async () => {
    const { steps, calls, summaries } = await runMerge(
      {
        indexMinTokens: 1_000_000,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 2,
        warmTokens: 1_000_000,
        mergeFactor: 2,
      },
      (ids) => ids.map(L0),
      3,
    )
    expect(steps.length).toBeGreaterThanOrEqual(5)
    const records = calls.filter((c) => c.ev === 'merge' && c.action === 'record')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 1, levels: '0,0' })
    const l1 = summaries.find((s) => s.level === 1)
    expect(l1?.coversFrom).toBe(steps[0])
    expect(l1?.coversTo).toBe(steps[1])
    // 最新的 1 热 + 2 温仍在场、未被收编
    const kept = summaries.filter((s) => s.level === 0 && s.supersededBy === null)
    expect(kept.length).toBeGreaterThanOrEqual(3)
    for (const id of steps.slice(-3)) {
      const row = kept.find((s) => s.coversFrom === id)
      expect(row).toMatchObject({ inContext: true, supersededBy: null })
    }
  })

  it('超预算：冷区（L1+）优先于溢出的 L0 合并', async () => {
    const { steps, calls } = await runMerge(
      {
        indexRatio: 0.00001,
        indexMinTokens: 0,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 1,
        warmTokens: 1_000_000,
        mergeFactor: 2,
      },
      (ids) => {
        const rows: Seeded[] = [
          { level: 1, from: ids[0]!, to: ids[1]!, text: 'cold-a' },
          { level: 1, from: ids[2]!, to: ids[3]!, text: 'cold-b' },
          ...ids.slice(4).map(L0),
        ]
        return rows
      },
      5,
    )
    expect(steps.length).toBeGreaterThanOrEqual(8)
    const records = calls.filter((c) => c.ev === 'merge' && c.action === 'record')
    expect(records[0]).toMatchObject({ level: 2, levels: '1,1' })
  })

  it('超预算但 L0 全在热/温保护区内：不合保护行，停在 no_group', async () => {
    const { steps, calls, summaries } = await runMerge(
      {
        indexRatio: 0.00001,
        indexMinTokens: 0,
        hotLeaves: 2,
        hotTokens: 1_000_000,
        warmLeaves: 2,
        warmTokens: 1_000_000,
        mergeFactor: 2,
      },
      (ids) => ids.map(L0),
      2,
    )
    expect(steps.length).toBeGreaterThanOrEqual(4)
    expect(calls.some((c) => c.ev === 'merge' && c.action === 'record')).toBe(false)
    expect(
      calls.some((c) => c.ev === 'merge' && c.action === 'stop' && c.reason === 'no_group'),
    ).toBe(true)
    expect(summaries.every((s) => s.level === 0 && s.inContext && s.supersededBy === null)).toBe(
      true,
    )
  })

  it('超预算：层间交错切碎同层 → 按层碎片段整段合（12-16 死角）', async () => {
    const { steps, calls } = await runMerge(
      {
        indexRatio: 0.00001,
        indexMinTokens: 0,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 1,
        warmTokens: 1_000_000,
        mergeFactor: 4,
      },
      (ids) =>
        // 每 4 条：L0×3 + L2 孤条，覆盖全部 steps（不留 L0 债，才会走到合并）。
        // 混层是一整条 ≥factor 的长段（混层碎片组不接），同层 L0 被切成
        // [3,3,3,3,3,1]——改前五路选组全空停 no_group
        ids.map((id, i) =>
          i % 4 === 3 ? ({ level: 2, from: id, to: id, text: `L2 ${i}` } satisfies Seeded) : L0(id),
        ),
      12,
    )
    expect(steps.length).toBeGreaterThanOrEqual(19)
    const records = calls.filter((c) => c.ev === 'merge' && c.action === 'record')
    expect(records[0]).toMatchObject({ level: 1, levels: '0,0,0', fallback: true })
  })

  it('预算内：夹在冷节点之间的老 L0 碎片（多条段 + 单条孤立）全部回收，尾部保护行不动', async () => {
    const { steps, calls, summaries } = await runMerge(
      {
        indexRatio: 0.9,
        indexMinTokens: 100_000,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 1,
        warmTokens: 1_000_000,
        mergeFactor: 10,
        overflowMergeFactor: 5,
      },
      (ids) => [
        // L2 | L0×3(夹心段) | L2 | L0×1(单条夹心) | L2 | L0×2(尾部热+温保护)
        { level: 2, from: ids[0]!, to: ids[0]!, text: 'old-a' },
        L0(ids[1]!),
        L0(ids[2]!),
        L0(ids[3]!),
        { level: 2, from: ids[4]!, to: ids[4]!, text: 'old-b' },
        L0(ids[5]!),
        { level: 2, from: ids[6]!, to: ids[6]!, text: 'old-c' },
        ...ids.slice(7).map((id) => L0(id)),
      ],
      5,
    )
    expect(steps.length).toBeGreaterThanOrEqual(9)
    const records = calls.filter((c) => c.ev === 'merge' && c.action === 'record')
    // 第一笔：夹心 L0×3 合成 L1；第二笔：单条夹心 L0 并入相邻冷节点 L2 成 L3
    expect(records.some((r) => r.level === 1 && r.levels === '0,0,0')).toBe(true)
    expect(records.some((r) => r.level === 3 && r.levels === '2,0')).toBe(true)
    // 尾部最新 2 条（热 1 + 温 1）仍为 L0 未被合并
    const tailIds = steps.slice(-2)
    for (const id of tailIds) {
      const row = summaries.find((s) => s.level === 0 && s.coversFrom === id)
      expect(row?.supersededBy).toBeNull()
    }
  })

  it('预算内溢出 L0 按 overflowMergeFactor=5 合并（低于 mergeFactor=10）', async () => {
    const { steps, calls } = await runMerge(
      {
        indexRatio: 0.9,
        indexMinTokens: 100_000,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 1,
        warmTokens: 1_000_000,
        mergeFactor: 10,
        overflowMergeFactor: 5,
      },
      (ids) => ids.map((id) => L0(id)),
      4, // 8 步：热 1 + 温 1 + 溢出 6 条（<10 但 ≥5）
    )
    expect(steps.length).toBe(8)
    const records = calls.filter((c) => c.ev === 'merge' && c.action === 'record')
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 1, levels: '0,0,0,0,0' })
  })

  it('待生效合并大滞留止损（consumeMergePending）：短文本 15–50 条不打断热缓存，肥文本 15 条净省 ≥ 8k 触发，apply 后归零', async () => {
    const { dir } = await workspace({})
    const store = openStore(dir)
    const db = rawDb(dir)
    // 1. 短文本：插 1 条 ready 父行 + 15 条小摘要（模拟大压缩后刚合完 3 批 L1，仅省 ~2k）→ 不触发
    const p = db
      .prepare(
        `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
         VALUES (1, 1, 40, 'parent', 'ready', 0, NULL)`,
      )
      .run()
    const parentId = Number(p.lastInsertRowid)
    const insChild = db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, superseded_by, owner)
       VALUES (0, ?, ?, 'child', 'ready', 1, ?, NULL)`,
    )
    for (let i = 1; i <= 15; i++) insChild.run(i, i, parentId)
    expect(store.consumeMergePending()).toBe(false)
    // 攒到 50 条短摘要也不触发：条数不是体积，净省远不到 8k 就不打断热缓存
    for (let i = 16; i <= 50; i++) insChild.run(i, i, parentId)
    expect(store.consumeMergePending()).toBe(false)

    // 2. 净省体积止损（任务视角平权）：15 条肥摘要净省 ≥ 8k tokens → 提前触发；14 条即便很肥也不查体积
    const taskStore = openStore(dir, {
      task: { owner: 'task-parity', forkTurn: 0, inheritCeil: 0 },
    })
    const tp = db
      .prepare(
        `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
         VALUES (1, 100, 120, 'tparent', 'ready', 0, 'task-parity')`,
      )
      .run()
    const tParentId = Number(tp.lastInsertRowid)
    // 每条 3200 ASCII 字符 ≈ 800 tokens，15 条净省 ≈ 12k tokens（> 8k）
    const fatText = 'a'.repeat(3200)
    const insTaskChild = db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, superseded_by, owner)
       VALUES (0, ?, ?, ?, 'ready', 1, ?, 'task-parity')`,
    )
    for (let i = 100; i < 114; i++) insTaskChild.run(i, i, fatText, tParentId)
    expect(taskStore.consumeMergePending()).toBe(false)
    insTaskChild.run(114, 114, fatText, tParentId)
    expect(taskStore.consumeMergePending()).toBe(true)
    taskStore.applyMerges()
    expect(taskStore.consumeMergePending()).toBe(false)
    db.close()
    taskStore.close()
    store.close()
  })

  it('手动压缩闭环（compactNow）：压缩点拉进/激活多条溢出 L0 后当场合并并立刻生效', async () => {
    const f = summaryFetch()
    const { dir, globalPath } = await workspace({
      memory: {
        summaryMinTokens: 1_000_000, // 关掉 send 期间的后台自动摘要，确保合并完全由 compactNow 触发
        idleSummarizeDelayMs: 60_000, // 关掉自动空闲摘要，确保合并由 compactNow 触发
        indexRatio: 0.9,
        indexMinTokens: 100_000,
        hotLeaves: 1,
        hotTokens: 1_000_000,
        warmLeaves: 1,
        warmTokens: 1_000_000,
        mergeFactor: 10,
        overflowMergeFactor: 5,
      },
    })
    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [],
      stream: scripted(['答0', '答1', '答2', '答3']),
      fetchImpl: f.impl,
      skipLock: true,
    })
    for (let i = 0; i < 4; i++) await drain(session.send(`问题${i}`))
    // 清掉 send 期间的本地 L0，再干净塞入 7 条在场 L0（热 1 + 温 1 + 溢出 5 条）
    const db = rawDb(dir)
    db.prepare('DELETE FROM summaries').run()
    const steps = (db.prepare('SELECT id FROM steps ORDER BY id').all() as { id: number }[]).map(
      (r) => r.id,
    )
    const ins = db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context, owner)
       VALUES (0, ?, ?, ?, 'ready', 1, NULL)`,
    )
    for (const id of steps.slice(0, 7)) ins.run(id, id, `摘要${id}`)
    db.close()

    const res = await session.compactNow()
    expect(res.ok).toBe(true)
    const store = openStore(dir)
    const inCtx = store.inContextSummaries()
    // 5 条溢出 L0 已当场合并成 1 条在场 L1 并换入，只剩 1 条 L1 + 2 条保护 L0
    expect(inCtx.filter((s) => s.level === 1)).toHaveLength(1)
    expect(inCtx.filter((s) => s.level === 0)).toHaveLength(2)
    store.close()
    await session.close()
  })
})
