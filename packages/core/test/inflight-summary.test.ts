import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../src/events.ts'
import type { Usage } from '../src/llm/types.ts'
import type { StreamEvent } from '../src/loop/retry.ts'
import type { LoopDeps } from '../src/loop/run.ts'
import { watchIdle } from '../src/session/idle.ts'
import { getSession } from '../src/session/session.ts'
import { MEMORY_RELATIVE, openStore } from '../src/session/store.ts'
import type { Tool } from '../src/tools/types.ts'

/**
 * 同进程兄弟会话开库，不能删别人**正在生成**的摘要行（store.ts
 * dropUnfinishedSummaries 的 inflight）。2026-11-26 某项目：切走目录后主任务
 * 会话被回调重建，开库正赶上任务的摘要在生成，那行被删 → 续链判「没进展」
 * 停掉 → 债留到关闭，关闭当场补摘 25–42s（note sibling-open-drops-inflight-summary）
 */

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const KEY = 'sk-SENTINEL-inflight'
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
const toolRound = (id: string): StreamEvent[] => [
  { type: 'tool_input_start', id, name: 'bash' },
  { type: 'tool_input_end', id, name: 'bash', input: { command: `ls ${id}` } },
  { type: 'finish', reason: 'tool-calls', usage: usage() },
]
const fakeTool = (): Tool => ({
  name: 'bash',
  definition: { name: 'bash', description: 'd', parameters: { type: 'object' } },
  execute: async () => ({ output: 'ok '.repeat(50), exitCode: 0, isError: false }),
})

function scripted(rounds: StreamEvent[][]): LoopDeps['stream'] {
  let calls = 0
  return () => {
    const round = rounds[calls] ?? []
    calls += 1
    return (async function* () {
      for (const ev of round) yield ev
    })()
  }
}

const SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"摘要内容"}}',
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

/** 摘要/归档请求一律慢 delayMs 才回——留出「生成中」的窗口给兄弟会话开库 */
function slowFetch(delayMs: number) {
  let calls = 0
  const impl = (async () => {
    calls += 1
    await new Promise((r) => setTimeout(r, delayMs))
    return new Response(new TextEncoder().encode(SSE), { status: 200 })
  }) as unknown as typeof fetch
  return { impl, calls: () => calls }
}

async function workspace(memory: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'sc-inflight-'))
  dirs.push(dir)
  const globalPath = join(dir, 'settings.json')
  const provider = {
    protocol: 'anthropic-messages',
    baseUrl: 'https://example.invalid',
    apiKey: '${TEST_KEY}',
    models: { m: { contextWindow: 100_000 } },
  }
  const config = { provider: 'p', model: 'm', providers: { p: provider }, memory }
  await writeFile(globalPath, JSON.stringify(config), 'utf8')
  return { dir, globalPath }
}

/** 绕开 openStore 读状态——它开库就清，会掩盖中间态 */
function rawStatuses(dir: string): string[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
  const rows = db.prepare('SELECT status FROM summaries ORDER BY id').all() as { status: string }[]
  db.close()
  return rows.map((row) => row.status)
}

const drain = async (source: AsyncIterable<AgentEvent>) => {
  for await (const _ of source) {
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('兄弟会话开库与在途摘要', () => {
  it('摘要生成中同目录另开会话：那行不删，续链摘完，债清零', async () => {
    const f = slowFetch(300)
    // segmentTokens 1：每步自成一段。最后一步落盘那脚（轮还没清 activeTurn）
    // 摘中间段，轮结束时它还在生成——与线上同一时序
    const { dir, globalPath } = await workspace({
      summaryMinTokens: 0,
      idleSummarizeDelayMs: 50,
      segmentTokens: 1,
    })
    const opts = { globalPath, env: { TEST_KEY: KEY }, fetchImpl: f.impl, skipLock: true }
    const session = await getSession(dir, {
      ...opts,
      tools: [fakeTool()],
      stream: scripted([toolRound('a'), toolRound('b'), toolRound('c'), says('收尾')]),
    })
    const idle = watchIdle(session)
    await drain(session.send('一个长任务'))
    idle.arm()
    expect(rawStatuses(dir)).toEqual(['generating']) // 前提：确实有行在生成

    const sibling = await getSession(dir, { ...opts, tools: [], stream: scripted([]) })
    expect(rawStatuses(dir)).toEqual(['generating']) // 修前这里是 []
    await sibling.close()

    await sleep(3000)
    expect(session.summaryDebt()).toBe(false)
    idle.disarm()
    await session.close()
  }, 10_000)

  it('对照：本进程没在生成的残行（上次进程留下的）开库照删', async () => {
    const { dir } = await workspace({ idleSummarizeDelayMs: 0 })
    openStore(dir).close()
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    db.prepare(
      `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context)
       VALUES (0, 1, 1, '占位', 'generating', 0)`,
    ).run()
    db.close()
    expect(rawStatuses(dir)).toEqual(['generating'])
    openStore(dir).close()
    expect(rawStatuses(dir)).toEqual([])
  })

  it('会话关了请求才回来：那行不在本进程永久占着，下次开库照清', async () => {
    const f = slowFetch(200)
    const { dir, globalPath } = await workspace({ summaryMinTokens: 0, idleSummarizeDelayMs: 0 })
    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      fetchImpl: f.impl,
      skipLock: true,
      tools: [],
      stream: scripted([says('答一'), says('答二')]),
    })
    await drain(session.send('第一个问题'))
    await drain(session.send('第二个问题'))
    void session.summarizeIdle()
    await sleep(50)
    expect(rawStatuses(dir)).toEqual(['generating'])
    await session.close() // close 不等摘要；请求回来时库已关，finishSummary 抛
    await sleep(400)
    expect(f.calls()).toBeGreaterThan(0)
    openStore(dir).close()
    expect(rawStatuses(dir)).toEqual([])
  })
})
