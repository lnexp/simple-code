/**
 * 已关任务的摘要欠账（note task-close-aborted-tail-unsummarized，2026-11-27 某项目）：
 *
 * - 关闭排空：任务末轮以 aborted/error 结束时，nextSegmentToSummarize 按「可能续接」
 *   不摘它；关闭的任务不会再续接，seal 之后照常切
 * - 补摘：修复前关掉的任务留着没摘的 step，任何会话空闲维护主干时补上；拉过那段的
 *   会话（主干、主任务）重拉，只复制新补的那条
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { Message } from '../src/llm/types.ts'
import { MEMORY_RELATIVE, openStore, type Store } from '../src/session/store.ts'
import { createTask, finalizeTask, flipTaskLive, scopeOf } from '../src/session/task.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sc-backfill-'))
  dirs.push(dir)
  return dir
}

const userSays = (text: string): Message => ({ role: 'user', parts: [{ type: 'text', text }] })
const assistantSays = (text: string): Message => ({
  role: 'assistant',
  parts: [{ type: 'text', text }],
})

/** 一轮两个 step（user、assistant 各一个），以 endState 结束 */
function runTurn(store: Store, live: Message[], user: string, reply: string, endState: string) {
  const t = store.beginTurn({ model: 'p/m', effort: null })
  live.push(userSays(user), assistantSays(reply))
  store.save(live)
  store.finishTurn(t, 111, endState as never)
}

function query<T>(dir: string, sql: string, ...params: (string | number | null)[]): T[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare(sql).all(...params) as T[]
  db.close()
  return rows
}

const stepsOf = (dir: string, owner: string): number[] =>
  query<{ id: number }>(
    dir,
    `SELECT DISTINCT step_id AS id FROM messages WHERE owner = ? ORDER BY step_id`,
    owner,
  ).map((r) => r.id)

function summarize(store: Store, steps: number[]): void {
  for (const s of steps)
    store.addSummary({
      level: 0,
      coversFrom: s,
      coversTo: s,
      name: `A${s}`,
      text: `A摘要${s}`,
      status: 'ready',
      inContext: true,
      supersededBy: null,
      head: `A开头${s}`,
      archivePath: `summaries/${s}.md`,
    })
}

/** 任务 A：一轮 done（已摘），末轮 aborted（没摘）。返回 owner 与末轮两个 step */
async function taskWithAbortedTail(dir: string): Promise<{ owner: string; tail: number[] }> {
  const m = createTask(dir, 'A')
  const a = openStore(dir, { task: scopeOf(m) })
  const live: Message[] = []
  runTurn(a, live, 'A 问一', 'A 答一', 'done')
  const head = stepsOf(dir, m.owner)
  runTurn(a, live, 'A 问二', 'A 答到一半', 'aborted')
  summarize(a, head)
  a.close()
  return { owner: m.owner, tail: stepsOf(dir, m.owner).filter((s) => !head.includes(s)) }
}

describe('关闭排空：末轮 aborted/error', () => {
  it('没 seal 时末轮按可能续接不摘（对照）；seal 后照常切出来', async () => {
    const dir = await workspace()
    const { owner, tail } = await taskWithAbortedTail(dir)
    const m = { owner, forkTurn: 0, inheritCeil: 0 }
    const a = openStore(dir, { task: m })
    expect(a.nextSegmentToSummarize(16_000, null, 0)).toBeNull()
    a.seal()
    expect(a.nextSegmentToSummarize(16_000, null, 0)).toMatchObject({ from: tail[0], to: tail[1] })
    a.close()
  })
})

describe('补摘修复前关掉的任务', () => {
  const settings = async (dir: string): Promise<string> => {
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
            apiKey: 'k',
            models: { m: { contextWindow: 100_000 } },
          },
        },
        memory: { idleSummarizeDelayMs: 0 },
      }),
      'utf8',
    )
    return globalPath
  }

  it('空闲维护主干时补上没摘的 step；主干当场重拉、主任务下次拉段，都只复制新补的那条', async () => {
    const { getSession } = await import('../src/session/session.ts')
    const dir = await workspace()
    const { owner, tail } = await taskWithAbortedTail(dir)
    // 修复前的关闭：不 seal 就排空（末轮没摘）→ 合回、关闭
    flipTaskLive(dir, owner)
    finalizeTask(dir, owner)
    // 主干收段、主任务拉段：各拿到一条（只有第一轮的摘要）
    const before = openStore(dir)
    before.mergeSegments()
    expect(before.pullSegments()).toBe(2)
    before.close()
    const covers = (who: string | null) =>
      query<{ f: number; t: number }>(
        dir,
        `SELECT covers_from AS f, covers_to AS t FROM summaries WHERE owner IS ? ORDER BY covers_from`,
        who,
      )
    expect(covers('trunk')).toHaveLength(2)

    const main = await getSession(dir, {
      skipLock: true,
      globalPath: await settings(dir),
      env: {},
      fetchImpl: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    } as never)
    await main.summarizeIdle() // 主任务没有 L0 债 → 维护主干（不 await，等它落地）
    for (let i = 0; i < 50 && covers('trunk').length < 3; i++)
      await new Promise((r) => setTimeout(r, 10))
    await main.close()

    // 任务自己补了一条罩住末轮
    expect(covers(owner).filter((c) => c.f === tail[0])).toEqual([{ f: tail[0], t: tail[1] }])
    // 主干重拉：多了这一条，老的两条没重复
    expect(covers('trunk')).toHaveLength(3)
    // 主任务的拉段记录清了：下次拉段只复制新的这一条，再拉没有
    const after = openStore(dir)
    expect(after.pullPending()).toBe(true)
    expect(after.pullSegments()).toBe(1)
    expect(after.pullPending()).toBe(false)
    after.close()
    expect(covers(null).map((c) => c.f)).toEqual([...covers(null).map((c) => c.f)].sort())
    expect(covers(null)).toHaveLength(3)
  })
})
