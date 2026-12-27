import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message, Part, Usage } from '../src/llm/types.ts'
import { estimateMessageTokens } from '../src/loop/tokens.ts'
import { listBucketFiles, resolveBucketFile } from '../src/session/buckets.ts'
import { lastRegionLine, MEMORY_RELATIVE, openStore, type Store } from '../src/session/store.ts'
import { createTask, scopeOf } from '../src/session/task.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sc-store-'))
  dirs.push(dir)
  return dir
}

const userSays = (text: string): Message => ({ role: 'user', parts: [{ type: 'text', text }] })
const assistantSays = (text: string): Message => ({
  role: 'assistant',
  parts: [{ type: 'text', text }],
})
const callsTool = (id: string, command: string): Message => ({
  role: 'assistant',
  parts: [{ type: 'tool_call', id, name: 'bash', input: { command } }],
})
const toolReturns = (id: string, output: string): Message => ({
  role: 'tool',
  parts: [{ type: 'tool_result', toolCallId: id, output, isError: false }],
})

/** 关掉再开，模拟进程重启。**不复用对象**——复用的话读的是内存不是磁盘 */
function reopen(dir: string, store: Store): Store {
  store.close()
  return openStore(dir)
}

/**
 * 直接查 turn_id。Store 接口不暴露它——它是第 3 步的东西，第 2 步只要保证
 * 存对了。开一个只读连接查，不走 Store
 */
/**
 * turns 表的行数。
 *
 * 跟 `readTurnIds` 查的**不是一张表**：那个查 messages，看不见没有任何消息的
 * 空 turn——而「凭空建了空 turn」正是要防的那个 bug（惰性创建那条注释）。
 */
function countTurnRows(dir: string): number {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare('SELECT id FROM turns').all()
  db.close()
  return rows.length
}

function readTurnIds(dir: string): number[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare('SELECT turn_id FROM messages ORDER BY id').all() as {
    turn_id: number
  }[]
  db.close()
  return rows.map((r) => r.turn_id)
}

describe('迁移（2026-11-06 messages_restore 索引）', () => {
  it('新库打开后 messages_restore 索引在——fold 的原文恢复不走 owner 全扫', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-idx-'))
    try {
      const store = openStore(dir)
      const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
      const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='messages'")
        .all() as { name: string }[]
      db.close()
      store.close()
      expect(idx.map((r) => r.name)).toContain('messages_restore')
      // 查询计划不退化成 messages 表全扫（owner 单列索引在 379MB 真库上
      // 命中 4 万行回表过滤，fold 每轮 1.4s）
      const db2 = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
      const plan = db2
        .prepare(
          "EXPLAIN QUERY PLAN SELECT id FROM messages WHERE state='unloaded' AND owner IS NULL AND step_id IN (SELECT value FROM json_each('[1]'))",
        )
        .all() as { detail: string }[]
      db2.close()
      const text = plan.map((r) => String(r.detail)).join('\n')
      expect(text).not.toMatch(/SCAN messages/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('迁移（2026-11-28 慢查询索引）', () => {
  it('新库打开后三索引在——开库清理与面板翻页不走全表扫', async () => {
    // 某项目 8.9 万步库实测：dropUnfinishedSummaries 空扫 321ms、
    // reconcileStepUnloaded 全表 100ms、historyPageOnce live=false 首翻
    // 8.3 万行临时排序 2.6s。三条索引后 0ms / 0.2ms / 0.3ms
    const dir = await mkdtemp(join(tmpdir(), 'sc-idx-'))
    try {
      const store = openStore(dir)
      const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
      const idx = (t: string) =>
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=?").all(t) as {
            name: string
          }[]
        ).map((r) => r.name)
      expect(idx('messages')).toContain('messages_timeline')
      expect(idx('steps')).toContain('steps_unloaded')
      expect(idx('summaries')).toContain('summaries_status')
      const plan = (sql: string) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) =>
          String(r.detail),
        )
      // 翻页查询：排序键 turn_id DESC, COALESCE(step_id,0) DESC, id DESC 与
      // timeline 列序一致，表达式匹配上 COALESCE——不再 TEMP B-TREE
      const hist = plan(
        `SELECT m.id FROM messages m JOIN turns t ON t.id = m.turn_id
         WHERE m.state = 'unloaded' AND m.owner IS NULL
           AND (t.owner IS NULL AND t.state != 'reserved')
           AND m.id NOT IN (SELECT value FROM json_each('[]'))
         ORDER BY m.turn_id DESC, COALESCE(m.step_id, 0) DESC, m.id DESC LIMIT 100`,
      ).join('\n')
      expect(hist).toMatch(/SEARCH m USING (COVERING )?INDEX messages_timeline/)
      expect(hist).not.toMatch(/TEMP B-TREE/)
      // 开库清理：DELETE 走部分索引定位 pending/generating（常态 0 行）
      const drop = plan(
        `DELETE FROM summaries WHERE status IN ('pending', 'generating')
           AND in_context = 0 AND id NOT IN ()`,
      ).join('\n')
      expect(drop).toMatch(/SEARCH summaries USING INDEX summaries_status/)
      // UPDATE 只扫活跃 step（部分索引收敛 unloaded=0 的行）
      const recon = plan(
        `UPDATE steps SET unloaded = 1
         WHERE unloaded = 0
           AND EXISTS (SELECT 1 FROM messages m WHERE m.step_id = steps.id)`,
      ).join('\n')
      expect(recon).toMatch(/SCAN steps USING COVERING INDEX steps_unloaded/)
      db.close()
      store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('落盘与读回', () => {
  it('重启后历史一字不差', async () => {
    const dir = await workspace()
    const before: Message[] = [
      userSays('统计一下行数'),
      callsTool('t1', 'wc -l **/*.ts'),
      toolReturns('t1', '  1234 total'),
      assistantSays('一共 1234 行。'),
    ]

    let store = openStore(dir)
    store.save(before)
    store = reopen(dir, store)

    expect(store.load()).toEqual(before)
    store.close()
  })

  it('对照组：没存过就是空的', async () => {
    // 没有这条的话，load() 永远返回 [] 的实现也能让上面那条通过——
    // 不，上面那条会红。但反过来「load 返回硬编码内容」这种错要靠它挡
    const dir = await workspace()
    const store = openStore(dir)

    expect(store.load()).toEqual([])
    store.close()
  })

  it('重启兜底：lastRespondedAt 读最后一轮的完成时刻（ended_at）', async () => {
    // 提案 §12。正常计时走 session 闭包的 lastResponseAt（响应结束时刻），
    // 只有重启后那份丢了才读这里。已完成轮保留 ended_at 口径；未完成轮
    // 取 assistant 落盘时刻（cache-restart.test.ts 覆盖长轮）。空库返回
    // null，不能用 0（epoch 零点）冒充响应时刻。
    const dir = await workspace()
    const empty = openStore(dir)
    expect(empty.lastRespondedAt()).toBeNull()
    empty.close()

    const store = openStore(dir)
    const turn = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    const at = store.lastRespondedAt()
    // 没落耗时（elapsed null）取回复落盘时刻，只比现在早、且早不了太多
    // （测试里就几毫秒）。
    // null 先用 typeof 挡掉：null 参与大小比较会被强转成 0，比较断言挡不住它
    expect(typeof at).toBe('number')
    const when = at as number
    expect(when).toBeLessThanOrEqual(Date.now())
    expect(when).toBeGreaterThan(Date.now() - 60_000)
    // 定稿后读 ended_at（真实结束时刻），不是开始 + 耗时：续接轮的耗时是累加
    // 的干活时长、不含中间停顿，相加会算早（turn-resume.md）
    const before = Date.now()
    store.finishTurn(turn, 5 * 60_000, 'done')
    const ended = store.lastRespondedAt() as number
    expect(ended).toBeGreaterThanOrEqual(before)
    expect(ended).toBeLessThanOrEqual(Date.now())
    expect(ended).not.toBe(when + 5 * 60_000)
    store.close()
  })

  it('lastRespondedAt 从最新 step 倒着扫、碰到即停，不按 steps_turn 取全轮再排序', async () => {
    // 2026-11-28：fae1f7b 加 steps_turn 后，规划器改成 turns_owner → steps_turn
    // 取出主任务全部 step 再 TEMP B-TREE 排序，某项目 副本冷 1.5–1.8s（原 0.3ms）；
    // getSession 每次都跑，面板切目录一次卡一下。量时间不稳，锁查询计划
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
    let sql: string | undefined
    try {
      expect(store.lastRespondedAt()).not.toBeNull()
      sql = prepare.mock.calls.map(([text]) => text).find((text) => text.includes('responded_at'))
    } finally {
      prepare.mockRestore()
    }
    store.close()
    expect(sql).toBeDefined()
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(
      (row) => String(row.detail),
    )
    db.close()
    expect(plan[0]).toMatch(/^SCAN s\b/)
    expect(plan.join('\n')).not.toMatch(/TEMP B-TREE/)
  })

  it('多次 save 是替换不是追加', async () => {
    // normalizeHistory 每轮重建整个数组，**条数会变少也会变多**。
    // 按「新增了几条」做增量追加必然错位，现象是某条消息永远没落盘且不报错
    const dir = await workspace()
    let store = openStore(dir)

    store.save([userSays('一'), assistantSays('二')])
    store.save([userSays('一'), assistantSays('二'), userSays('三')])
    store = reopen(dir, store)

    expect(store.load()).toHaveLength(3)
    store.close()
  })

  it('normalize 把消息删掉之后，磁盘上也得少一条', async () => {
    // 这是上一条的反向：条数变**少**。孤儿 tool_result 被 removeOrphanOutputs
    // 删掉就是这种情况。只会追加的实现在这里会留下已删除的消息
    const dir = await workspace()
    let store = openStore(dir)

    store.save([userSays('一'), assistantSays('二'), toolReturns('orphan', 'x')])
    store.save([userSays('一'), assistantSays('二')]) // 孤儿被 normalize 删了
    store = reopen(dir, store)

    const loaded = store.load()
    expect(loaded).toHaveLength(2)
    expect(JSON.stringify(loaded)).not.toContain('orphan')
    store.close()
  })

  it('存的是 canonical 格式，不是某一家的 wire 格式', async () => {
    // 存 wire 的话换 provider 之后旧历史读不回来，而"能换 provider"
    // 正是这个项目的前提（CLAUDE.md §3.2）。
    //
    // 断言归档文件而不是 state.db：WAL 模式下刚写的数据还在 -wal 里，
    // 主库文件是空的——读它会得到一串二进制，测了个寂寞
    const dir = await workspace()
    const store = openStore(dir)
    store.save([callsTool('t1', 'ls')])

    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
    const text = await readFile(files[0] as string, 'utf8')
    expect(text).toContain('"parts"') // canonical 的字段名
    expect(text).toContain('"tool_call"')
    expect(text).not.toContain('"tool_use"') // Anthropic 的 wire 叫法
    expect(text).not.toContain('"content"') // wire 的字段名
    store.close()
  })
})

describe('turns/ 归档', () => {
  it('消息同时写进 jsonl，模型能 cat', async () => {
    // §9.8：「模型要用 cat 读它们——放进 SQLite 就 cat 不出来了」
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('查一下'), assistantSays('好的')])

    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
    expect(files).toHaveLength(1)
    expect(basename(files[0] as string)).toMatch(/^turn-\d{6}\.jsonl$/)

    const lines = (await readFile(files[0] as string, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0] as string)).toEqual(userSays('查一下'))
    store.close()
  })

  it('归档只追加，同一条不重复写', async () => {
    // save 是全量替换（SQLite 那边），但归档是 append-only。
    // 每次 save 都整个重写的话，一轮十次 save 就是十份重复
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })

    store.save([userSays('一')])
    store.save([userSays('一'), assistantSays('二')])
    store.save([userSays('一'), assistantSays('二'), assistantSays('三')])

    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
    const lines = (await readFile(files[0] as string, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(3) // 不是 1+2+3=6
    store.close()
  })

  it('开 store 不建空 turn —— 没存消息就没有归档文件', async () => {
    // 踩过：open 的时候无条件 createTurn，每启动一次就在库里留一个孤儿 turn。
    // 第 3 步按 turn 做合并边界（§9.5），空 turn 会让「10 个 turn 合并成
    // 1 条」的计数虚高。现象只在查库时才看得出来，跑起来一切正常
    const dir = await workspace()
    let store = openStore(dir)
    store = reopen(dir, store)
    store = reopen(dir, store) // 开了三次，一条消息都没存

    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
    expect(files).toEqual([])
    store.close()
  })

  it('上一轮的消息不会被改嫁到新 turn', async () => {
    // 真实跑出来的 bug：replaceLive 全量 DELETE 再重插，重插时一律用**当前**
    // turn，于是每开一轮，之前所有消息的 turn_id 都被改写成最新的那个。
    // 归档文件是对的（append-only 写完就不动），只有 SQLite 错——
    // 跑起来一切正常，第 3 步按 turn 合并（§9.5）时才会炸
    const dir = await workspace()
    const store = openStore(dir)

    const first = [userSays('第一轮'), assistantSays('答一')]
    store.save(first)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([...first, userSays('第二轮'), assistantSays('答二')])
    store.close()

    const rows = readTurnIds(dir)
    expect(rows).toHaveLength(4)
    // 前两条属于第一个 turn，后两条属于第二个
    expect(rows[0]).toBe(rows[1])
    expect(rows[2]).toBe(rows[3])
    expect(rows[0]).not.toBe(rows[2])
  })

  it('重启之后也不改嫁 —— turn 归属跟着历史一起读回来', async () => {
    // 上一条测的是同一个 store 实例内的记忆。重启后 turnOf 是从磁盘重建的，
    // 不读回来的话，新进程第一次 save 就把全部历史改嫁到新 turn——
    // 而这正是真实跑 CLI 时发生的情况（两条命令 = 两个进程）
    const dir = await workspace()
    let store = openStore(dir)
    store.save([userSays('第一轮'), assistantSays('答一')])
    store = reopen(dir, store)

    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮'), assistantSays('答一'), userSays('第二轮')])
    store.close()

    const rows = readTurnIds(dir)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toBe(rows[1]) // 老的两条还在一起
    expect(rows[2]).not.toBe(rows[0]) // 新的那条属于新 turn
  })

  it('每个 turn 一个文件', async () => {
    const dir = await workspace()
    const store = openStore(dir)

    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮'), userSays('第二轮')])

    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
    expect(files).toHaveLength(2)
    store.close()
  })
})

/** 归档文件里所有消息的文本，按写入顺序 */
async function archiveTexts(dir: string): Promise<string[]> {
  return (await archiveLines(dir)).map((m) => m.parts[0]?.text ?? '')
}

/** 归档文件里所有消息（整条），按写入顺序 */
async function archiveLines(dir: string): Promise<{ parts: { type?: string; text?: string }[] }[]> {
  const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'turns', '.jsonl')
  const out: { parts: { type?: string; text?: string }[] }[] = []
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    for (const line of text.trim().split('\n').filter(Boolean)) {
      out.push(JSON.parse(line) as { parts: { type?: string; text?: string }[] })
    }
  }
  return out
}

/** 直接查每行的 state 和内容长度，Store 接口不暴露它们 */
function readRows(dir: string): { state: string; json: string }[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare('SELECT state, content_json FROM messages ORDER BY id').all() as {
    state: string
    content_json: string
  }[]
  db.close()
  return rows.map((r) => ({ state: r.state, json: r.content_json }))
}

describe('历史分页（historyPage）', () => {
  it('historyPage 带出每轮的 meta（模型/档位快照，按轮不漂移）', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/old', effort: 'high' })
    store.save([userSays('一'), assistantSays('二')])
    store.unload([0, 1])
    store.close()

    const reopened = openStore(dir)
    const page = reopened.historyPage(null, 10)
    expect(page.rows.map((r) => r.meta)).toEqual([
      { model: 'p/old', effort: 'high' },
      { model: 'p/old', effort: 'high' },
    ])
    reopened.close()
  })

  it('finishTurn 落盘耗时，historyPage 带出 turnId/elapsedMs（页脚恢复的数据源）', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const turn = store.beginTurn({ model: 'p/m1', effort: null })
    store.save([userSays('问'), assistantSays('答')])
    store.finishTurn(turn, 4321, 'done')
    store.unload([0, 1])
    store.close()

    const reopened = openStore(dir)
    const page = reopened.historyPage(null, 10)
    expect(page.rows.map((r) => [r.turnId, r.elapsedMs])).toEqual([
      [turn, 4321],
      [turn, 4321],
    ])
    reopened.close()
  })

  it('turnsInfo 批查多轮 meta/耗时——重启后基线补页脚的数据源', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const t1 = store.beginTurn({ model: 'p/m1', effort: 'high' })
    const t2 = store.beginTurn({ model: 'p/m2', effort: null })
    store.finishTurn(t1, 1111, 'done')
    store.close()

    const reopened = openStore(dir)
    const info = reopened.turnsInfo([t1, t2, 99999])
    const done = info.get(t1)
    // finishedAt = started_at + elapsed（页脚渲染开关，App.tsx 以它判有无）
    expect(done?.elapsedMs).toBe(1111)
    expect(done?.finishedAt).toBeGreaterThan(Date.now() - 60_000)
    // t2 没定稿：elapsed/finishedAt 都是 null；99999 不存在：Map 里没有
    expect(info.get(t2)?.elapsedMs).toBeNull()
    expect(info.get(t2)?.finishedAt).toBeNull()
    expect(info.has(99999)).toBe(false)
    reopened.close()
  })

  it('finishTurn 落盘 usage：turnsInfo/historyPage 带出，缺省保留已有值', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const t1 = store.beginTurn({ model: 'p/m1', effort: null })
    store.save([userSays('问'), assistantSays('答')])
    const usage = {
      inputTokens: 100,
      outputTokens: 20,
      cacheCreationInputTokens: 30,
      cacheReadInputTokens: 700,
    }
    store.finishTurn(t1, 1000, 'done', { usage })
    const t2 = store.beginTurn({ model: 'p/m1', effort: null })
    store.finishTurn(t2, 10, 'done') // 没给 usage：没跑成请求的轮
    expect(store.turnsInfo([t1, t2]).get(t1)?.usage).toEqual(usage)
    expect(store.turnsInfo([t2]).get(t2)?.usage).toBeNull()
    // 续写（或调用方没传）不清掉库里已有的合计
    store.finishTurn(t1, 500, 'done')
    expect(store.turnsInfo([t1]).get(t1)?.usage).toEqual(usage)
    store.unload([0, 1])
    store.close()

    const reopened = openStore(dir)
    const page = reopened.historyPage(null, 10)
    expect(page.rows.map((r) => r.usage)).toEqual([usage, usage])
    reopened.close()
  })

  it('第一页从最新 unloaded 起往上翻，返回正序，next 指向下一页', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.save([
      userSays('老1'),
      assistantSays('老2'),
      userSays('老3'),
      assistantSays('老4'),
      userSays('新1'), // 不卸载：留在 live
    ])
    store.unload([0, 1, 2, 3])
    store.close()

    const reopened = openStore(dir)
    const page1 = reopened.historyPage(null, 2)
    // 最新 unloaded 是「老4」，limit 2 取到「老3」；老3 和老2 同一个 step（assistant
    // 起头切 step：[老1] [老2 老3] [老4 新1]），整 step 截页把老2 补进来，翻回正序
    expect(page1.rows.map((r) => r.parts[0])).toEqual([
      { type: 'text', text: '老2' },
      { type: 'text', text: '老3' },
      { type: 'text', text: '老4' },
    ])
    expect(page1.next).not.toBeNull() // [老2 老3] 那个 step 的 id，下一页从它之前起

    const page2 = reopened.historyPage(page1.next, 2)
    expect(page2.rows.map((r) => (r.parts[0] as { text: string }).text)).toEqual(['老1'])
    expect(page2.next).toBeNull() // 到底了
    reopened.close()
  })

  it('live 行不进历史页——它由基线（hydrate）负责，两路不重叠', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('卸掉的'), userSays('还活着的')])
    store.unload([0])
    store.close()

    const reopened = openStore(dir)
    const page = reopened.historyPage(null, 50)
    expect(page.rows.map((r) => (r.parts[0] as { text: string }).text)).toEqual(['卸掉的'])
    reopened.close()
  })

  it('一页没有更早的了就返回 next=null，哪怕整页都是（hasMore 在 SQL 里数，不看返回条数）', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('唯一')])
    store.unload([0])
    store.close()

    const reopened = openStore(dir)
    const page = reopened.historyPage(null, 10)
    expect(page.rows).toHaveLength(1)
    expect(page.next).toBeNull()
    reopened.close()
  })

  it('没有 unloaded 行时返回空页', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('都活着')])
    store.close()

    const reopened = openStore(dir)
    expect(reopened.historyPage(null, 10)).toEqual({ rows: [], next: null })
    reopened.close()
  })

  // 2026-09-30 真库：turn 16400–16637 里 235 个 turn 的用户消息、106 条末尾
  // 回复在库里一行都不剩——短消息从不被卸载挑中，一直是 live，被合并顶替时
  // pruneMessages 直接 DELETE，面板往上翻就缺了（jsonl 里原文还在）
  it('**被顶替时没卸载过的原文留作 unloaded，存根副本照删；按 turn/step 排序而非 id**', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问1'), assistantSays('答1原文')])
    store.unload([1]) // 答1 被卸载：原文进 unloaded
    store.save([userSays('问1'), assistantSays('答1存根')]) // 存根回到 live
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([
      userSays('问1'),
      assistantSays('答1存根'),
      userSays('问2'),
      assistantSays('答2原文'),
    ])
    store.unload([3]) // 答2 先卸载——它的 id 比下面才翻的问1 小
    store.pruneMessages([0, 1]) // 第一轮被合并顶替：问1 从没卸载过、答1 是存根副本
    store.close()

    const reopened = openStore(dir)
    const text = (r: { parts: Part[] }) => (r.parts[0] as { text: string }).text
    expect(reopened.historyPage(null, 10).rows.map(text)).toEqual(['问1', '答1原文', '答2原文'])
    // 分页游标是 step id，「更早」按同一个 turn/step 排序键算
    const page1 = reopened.historyPage(null, 2)
    expect(page1.rows.map(text)).toEqual(['答1原文', '答2原文'])
    const page2 = reopened.historyPage(page1.next, 2)
    expect(page2.rows.map(text)).toEqual(['问1'])
    expect(page2.next).toBeNull()
    reopened.close()
  })

  it('同 step 里后面的早卸、前面的这会儿才留下：prune 后 step 内仍是真实顺序', async () => {
    // 最常见的形态：命令短没被卸、输出长早卸了（真库 tool 存根 199 / assistant
    // 原文未卸 97）。原地翻 unloaded 的话按 id 输出排到命令前面。再叠一个续接：
    // resumeTurn 不开新 step，「继续」落进同一个 step 的末尾——按角色排序会把它提到最前
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([
      userSays('问'),
      callsTool('c1', 'ls'),
      toolReturns('c1', '输出原文'),
      userSays('继续'),
    ])
    store.unload([2]) // 输出早卸：id 小于 问/命令/继续
    store.save([
      userSays('问'),
      callsTool('c1', 'ls'),
      toolReturns('c1', '输出存根'),
      userSays('继续'),
    ])
    store.pruneMessages([0, 1, 2, 3])
    store.close()

    const reopened = openStore(dir)
    const show = (r: { parts: Part[] }) => {
      const p = r.parts[0]
      return p?.type === 'text'
        ? p.text
        : p?.type === 'tool_call'
          ? 'call'
          : p?.type === 'tool_result'
            ? p.output
            : '?'
    }
    expect(reopened.historyPage(null, 10).rows.map(show)).toEqual([
      '问',
      'call',
      '输出原文',
      '继续',
    ])
    reopened.close()
  })
})

describe('卸载', () => {
  it('标记为 unloaded 之后 load 就读不到了', async () => {
    const dir = await workspace()
    let store = openStore(dir)
    store.save([userSays('第一条'), assistantSays('第二条'), userSays('第三条')])

    store.unload([0, 1])
    store = reopen(dir, store)

    // 重启后读回的只有没卸的那条——卸载要能扛住重启，否则重开就"复活"了
    expect(store.load()).toEqual([userSays('第三条')])
    store.close()
  })

  it('**原文留在库里**，不是被改写掉', async () => {
    // 这是选「原行标记 + 另存截断版」而不是「就地改写」的全部理由：
    // §9.10 承认归档文件挡不住模型 rm -f，不能让原文只剩那一个副本
    const dir = await workspace()
    const store = openStore(dir)
    const longText = 'x'.repeat(5000)
    store.save([{ role: 'user', parts: [{ type: 'text', text: longText }] }])

    store.unload([0])
    store.close()

    const rows = readRows(dir)
    const unloaded = rows.find((r) => r.state === 'unloaded')
    expect(unloaded).toBeDefined() // 前提：确实标记成功了
    expect(unloaded?.json).toContain(longText) // 原文一字不少
  })

  it('返回的归档路径指向真实存在的文件', async () => {
    // 路径拼错不会报错，只是模型 cat 不到——而那时已经离卸载很远了
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])

    const [ref] = store.unload([0])
    store.close()

    expect(ref).toBeDefined()
    const text = await readFile(join(dir, ref?.archivePath ?? ''), 'utf8')
    expect(text).toContain('一') // cat 得到原文
  })

  it('卸载后再 save，截断版作为新的 live 行进库', async () => {
    // 卸载 → 内存里换成截断版 → 下一次 save 落盘，全流程
    const dir = await workspace()
    let store = openStore(dir)
    store.save([{ role: 'user', parts: [{ type: 'text', text: 'x'.repeat(5000) }] }])

    const [path] = store.unload([0])
    store.save([{ role: 'user', parts: [{ type: 'text', text: `xxx[已卸载，见 ${path}]` }] }])
    store = reopen(dir, store)

    const live = store.load()
    expect(live).toHaveLength(1)
    expect(JSON.stringify(live[0])).toContain('已卸载')
    // 而原文那行还在，没被 save 的 DELETE 清掉
    expect(readRows(dir).filter((r) => r.state === 'unloaded')).toHaveLength(1)
    store.close()
  })

  it('卸载之后 turn 归属不错位', async () => {
    // turnOf 按下标对齐 live 集合，卸载会让集合变短。不同步缩的话，
    // 下一次 save 的归属整体错一格——跟第 2 步修过的那个 bug 同类
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('一'), assistantSays('二')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二'), userSays('三')])

    store.unload([0]) // 卸掉第一条
    store.save([assistantSays('二'), userSays('三'), assistantSays('四')])
    store.close()

    // 剩下的 live 行里，第二个 turn 的消息不能被算到第一个 turn 名下
    const ids = readTurnIds(dir)
    expect(new Set(ids).size).toBeGreaterThan(1) // 前提：确实跨了两个 turn
  })

  it('卸载之后继续对话，归档里不出现重复', async () => {
    // **真实跑出来的 bug。** 原来用「已写条数」这个下标游标去重，卸载让
    // live 集合变短之后游标偏小，已经写过的又被追加一遍。
    //
    // 症状只在归档文件里——SQLite 和 context 全都正常，只有 cat 归档的
    // 模型会看到同一段对话出现两次
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), userSays('二'), userSays('三'), userSays('四')])

    store.unload([0, 1])
    store.save([
      userSays('一截断'),
      userSays('二截断'),
      userSays('三'),
      userSays('四'),
      userSays('五'),
    ])
    store.close()

    const texts = await archiveTexts(dir)
    expect(new Set(texts).size).toBe(texts.length) // 无重复
    expect(texts).toContain('三') // 老的还在
    expect(texts).toContain('五') // 新的也写进去了
  })

  it('markStubs 登记过的存根不进归档——原文已在，无标记的去推理副本同样跳过（2026-09-30）', async () => {
    // 真库实测：016 桶 11235 行里 4043 行是存根副本，其中 1469 行没有「已卸载」
    // 标记（只丢了 reasoning、正文不动）——按文本正则认不全，只能由生成存根的
    // 一方（run.ts unloadOldest）直接告诉 store
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    const original = {
      role: 'assistant' as const,
      parts: [
        { type: 'reasoning' as const, text: '想了很久' },
        { type: 'text' as const, text: '回答正文' },
      ],
    }
    store.save([userSays('问'), original])
    store.unload([1])
    const stub = {
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: '回答正文' }],
    }
    store.markStubs([stub])
    store.save([userSays('问'), stub, userSays('新')])
    store.close()

    const lines = await archiveLines(dir)
    expect(lines.filter((m) => m.parts.some((p) => p.text === '回答正文'))).toHaveLength(1)
    // 留下的是原文（带 reasoning），不是存根
    expect(lines.some((m) => m.parts.some((p) => p.type === 'reasoning'))).toBe(true)
    expect(lines.some((m) => m.parts.some((p) => p.text === '新'))).toBe(true)
  })

  it('卸载让 live 缩得比归档还短时，新消息不能被跳过', async () => {
    // 同一个游标 bug 的另一面：游标偏大 → 新消息被当成"已归档"**静默跳过**，
    // 归档里缺一段。跳过是不报错的，比重复更难发现
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), userSays('二'), userSays('三'), userSays('四')])

    store.unload([0, 1, 2]) // live 只剩 1 条，比已归档的 4 条短
    store.save([userSays('四'), userSays('五')])
    store.close()

    expect(await archiveTexts(dir)).toContain('五')
  })

  it('下标越界不抛异常', async () => {
    // 调用方算错范围时，卸载少几条是可接受的降级；抛异常会打断整个 loop
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('只有一条')])

    expect(() => store.unload([0, 5, 99])).not.toThrow()
    store.close()
  })
})

describe('摘要（3b-1）', () => {
  const draft = (over: Partial<Parameters<Store['addSummary']>[0]> = {}) => ({
    level: 0,
    coversFrom: 1,
    coversTo: 1,
    name: '',
    text: '占位：前 300 字 + 归档路径',
    status: 'pending' as const,
    inContext: true,
    supersededBy: null,
    head: null,
    owner: null,
    archivePath: null,
    ...over,
  })

  it('写进去读得回来，字段一个不错', async () => {
    const dir = await workspace()
    let store = openStore(dir)
    const id = store.addSummary(draft({ level: 2, coversFrom: 3, coversTo: 12 }))
    store = reopen(dir, store)

    const [row] = store.summaries()
    expect(row).toEqual({
      id,
      level: 2,
      coversFrom: 3,
      coversTo: 12,
      name: '',
      text: '占位：前 300 字 + 归档路径',
      // reopen 时 pending 不受重置影响
      status: 'pending',
      inContext: true,
      supersededBy: null,
      // 这两列卸载时才填
      head: null,
      archivePath: null,
      owner: null,
    })
    store.close()
  })

  it('读回时从 steps 表带出 turn 范围（渲染首行 turn= 与 cue 名用）', async () => {
    const dir = await workspace()
    let store = openStore(dir)
    const t1 = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮')])
    const t2 = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮'), userSays('第二轮')])
    const [a, b] = store.withTurns([userSays('第一轮'), userSays('第二轮')])
    store.addSummary(draft({ coversFrom: a!.stepId, coversTo: b!.stepId }))
    store = reopen(dir, store)
    expect(store.summaries()[0]).toMatchObject({ turnFrom: t1, turnTo: t2 })
    expect(t2).not.toBe(t1)
    store.close()
  })

  it('inContext 存 0/1 但读出来是布尔', async () => {
    // SQLite 没有布尔类型。漏了这层转换的话 `if (summary.inContext)` 对 0 也
    // 成立不了、对 1 永远成立——拼装会整个错，而且不报错
    const dir = await workspace()
    const store = openStore(dir)
    store.addSummary(draft({ inContext: false }))
    store.addSummary(draft({ coversFrom: 2, coversTo: 2, inContext: true }))

    const flags = store.summaries().map((s) => s.inContext)
    expect(flags).toEqual([false, true])
    store.close()
  })

  it('inContextSummaries = summaries() 滤在场行（同顺序）；newestSummaryId 只看本视角', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    expect(store.newestSummaryId()).toBe(0)
    // 乱序插入：顺序得靠 ORDER BY covers_from, level，不能是插入顺序。全用
    // ready——pending 且离场的行会被开库清理（dropUnfinishedSummaries）删掉
    const ready = (over: Partial<Parameters<Store['addSummary']>[0]>) =>
      store.addSummary(draft({ status: 'ready', ...over }))
    const l1 = ready({ level: 1, coversFrom: 1, coversTo: 4 })
    ready({ coversFrom: 3, coversTo: 4, inContext: false, supersededBy: l1 })
    ready({ coversFrom: 1, coversTo: 2, inContext: false, supersededBy: l1 })
    ready({ coversFrom: 5, coversTo: 5 })
    const last = ready({ coversFrom: 6, coversTo: 6, inContext: false })

    const all = store.summaries()
    // 前提：确实混着离场行（被替代的、还没进场的），否则两边相等是空的
    expect(all.filter((s) => !s.inContext)).toHaveLength(3)
    expect(store.inContextSummaries()).toEqual(all.filter((s) => s.inContext))
    expect(store.inContextSummaries().map((s) => s.coversFrom)).toEqual([1, 5])
    expect(store.newestSummaryId()).toBe(last)

    // 任务视角：任务的行 id 比 last 大——主任务的最大 id 不能被任务的行带跑
    const task = openStore(dir, { task: scopeOf(createTask(dir, '视角')) })
    const taskId = task.addSummary(draft({ coversFrom: 9, coversTo: 9 }))
    expect(taskId).toBeGreaterThan(last)
    expect(store.newestSummaryId()).toBe(last)
    expect(task.newestSummaryId()).toBe(taskId)
    expect(task.inContextSummaries()).toEqual(task.summaries().filter((s) => s.inContext))
    task.close()
    store.close()
  })

  it('生成完成后 status 变 ready、text 被替换', async () => {
    const dir = await workspace()
    let store = openStore(dir)
    const id = store.addSummary(draft())

    store.startSummary(id)
    store.finishSummary(id, '真正的摘要', '真标题')
    store = reopen(dir, store)

    const [row] = store.summaries()
    expect(row?.status).toBe('ready')
    expect(row?.text).toBe('真正的摘要')
    // **标题跟描述一起落库。** 两样是模型一次生成的，分两条 UPDATE 写的话
    // 中间崩溃会留下「描述换成真的了、标题还是占位」的行——不报错，
    // 只是温区那一行前半截是上一次的
    expect(row?.name).toBe('真标题')
    store.close()
  })

  it('**老库补 name 列**：迁移之前存的行读出来是空标题，不是 undefined', async () => {
    // `CREATE TABLE IF NOT EXISTS` 对已存在的表一个字段都不加，而且不报错
    // ——老库会一直缺列到某个 SELECT 炸掉。这条钉的是 MIGRATIONS 那一行
    // 真的跑了，而且老行读出来是可用的空串
    const dir = await workspace()
    const store = openStore(dir)
    const id = store.addSummary(draft())
    store.close()

    // 直接把列删掉，模拟迁移之前的库
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    db.exec('ALTER TABLE summaries DROP COLUMN name')
    db.close()

    const reopened = openStore(dir)
    const row = reopened.summaries().find((s) => s.id === id)
    expect(row).toBeDefined() // 前提：列删了之后还读得出来，即迁移确实补回了
    expect(row?.name).toBe('')
    reopened.close()
  })

  it('**启动时把没生成完的行删掉，不是退回 pending**', async () => {
    // 摘要跑到一半进程没了（/exit、崩溃、runOnce 跑完就退）会留下这种行。
    //
    // **原来是退回 pending，那是错的**（2026-09-03 真机验证照出来的）：退回
    // 之后没有任何代码会再挑到它——`nextSegment` 算「已覆盖」时不看 status，
    // 那一行永久占着它盖的 step。归档掉的真库里 213 条 pending 就是这么攒的，
    // 它们在 covers 上打的洞让 pickMergeGroup 的连续性判断一直断着。
    //
    // 当时不删的理由是「占位文本正在 context 里用着」，**那个前提不成立**：
    // activateSummary 的 SQL 写死 status='ready'，没生成完的行进不了 context
    const dir = await workspace()
    let store = openStore(dir)
    // inContext: false 才是真实状态——没生成完的行进不了 context（上面那条
    // 理由）。draft() 默认的 true 是这个文件早年的夹具，跟生产状态对不上
    // 直接写 generating、不走 startSummary：后者会登记为本进程在途，同进程
    // 重开不删（下一条）。进程没了登记表也没了，等价于这里的直接写
    store.addSummary(draft({ inContext: false, status: 'generating' }))
    expect(store.summaries()[0]?.status).toBe('generating') // 前提：确实卡住了

    store = reopen(dir, store)

    expect(store.summaries()).toEqual([])
    store.close()
  })

  it('对照：本进程正在生成的行（startSummary 过、还没 finish）重开不删', async () => {
    // 同进程主任务与任务会话共用一个库，任何一次 getSession 都会开库清理。
    // 删了兄弟会话在途的行，那边 finish 更新 0 行、续链判没进展停掉，债留到
    // 任务关闭当场补（2026-11-26 某项目 关闭 25–42s）
    const dir = await workspace()
    let store = openStore(dir)
    const id = store.addSummary(draft({ inContext: false }))
    store.startSummary(id)

    store = reopen(dir, store)

    expect(store.summaries().map((row) => row.status)).toEqual(['generating'])
    store.finishSummary(id, '描述', '标题')
    expect(store.summaries().map((row) => row.status)).toEqual(['ready'])
    store.close()
  })

  it('对照：生效中的行即使没 ready 也不删', async () => {
    // 正常流程到不了这个状态（activateSummary 只认 ready），这条守卫是防御。
    // 没有它的话，将来哪个 bug 让一行「in_context 但没 ready」，这行历史会在
    // 下次启动时**凭空消失**——不报错，只是那一段没了
    const dir = await workspace()
    let store = openStore(dir)
    // 不走 startSummary：登记为在途的话是在途豁免保住了它，测不到这条守卫
    store.addSummary(draft({ inContext: true, status: 'generating' }))

    store = reopen(dir, store)

    expect(store.summaries()).toHaveLength(1)
    store.close()
  })

  it('**删完那一段要重新成为候选**——这才是删它的目的', async () => {
    // 上一条只证明行没了。行没了但候选不回来的话，那段历史照样没人摘，
    // 只是从「卡着一行 pending」变成「一行都没有」，一样是洞
    const dir = await workspace()
    let store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一'), userSays('问二')])

    const first = store.nextSegmentToSummarize(1_000_000, null, 0)
    expect(first).not.toBeNull() // 前提：本来就有候选
    store.addSummary(
      draft({
        coversFrom: first?.from ?? 0,
        coversTo: first?.to ?? 0,
        inContext: false,
        status: 'generating',
      }),
    )
    // 卡住期间这一段被那行盖着，挑不到（挑得到就是在重复摘同一段）
    expect(store.nextSegmentToSummarize(1_000_000, null, 0)?.from).not.toBe(first?.from)

    store = reopen(dir, store)

    expect(store.nextSegmentToSummarize(1_000_000, null, 0)?.from).toBe(first?.from)
    store.close()
  })

  it('covers 跨百亿号也按区间判，不逐号展开：照样挑出没盖住的那一轮', async () => {
    // task-trunk 每段跳 50000，高层行的 covers 跨度随段数涨（10-30 真库
    // 4536 行跨度总和 670 万）。原实现逐号展开成 Set：真库每步 0.4–1s
    // 主线程同步（step_persist kickMs），再涨下去过 V8 上限抛 RangeError，
    // 被 summarizeOnce 吞掉，摘要从此静默停摆
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一'), userSays('问二'), assistantSays('答二')])

    const first = store.nextSegmentToSummarize(1_000_000, null, 0)
    expect(first).not.toBeNull() // 前提：本来就有候选
    store.addSummary(
      draft({ coversFrom: first?.from ?? 0, coversTo: first?.to ?? 0, inContext: false }),
    )
    store.addSummary(
      draft({ coversFrom: 10_000_000_000, coversTo: 20_000_000_000, inContext: false }),
    )

    const second = store.nextSegmentToSummarize(1_000_000, null, 0)
    expect(second).not.toBeNull()
    expect(second?.turn).not.toBe(first?.turn)
    // 对照组：两轮都盖住 → 没有候选
    store.addSummary(
      draft({ coversFrom: second?.from ?? 0, coversTo: second?.to ?? 0, inContext: false }),
    )
    expect(store.nextSegmentToSummarize(1_000_000, null, 0)).toBeNull()
    store.close()
  })

  it('高层行套着低层行（同起点、低层在后）照样算盖住', async () => {
    // 真库常态：L1 [a, z] 与成员 L0 [a, b] 同起点。合并区间时短的排在后面
    // 不能把已合的右端缩回去
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一'), userSays('问二'), assistantSays('答二')])

    const first = store.nextSegmentToSummarize(1_000_000, null, 0)
    store.addSummary(
      draft({ level: 1, coversFrom: first?.from ?? 0, coversTo: 20_000_000_000, inContext: false }),
    )
    store.addSummary(
      draft({ coversFrom: first?.from ?? 0, coversTo: first?.to ?? 0, inContext: false }),
    )
    expect(store.nextSegmentToSummarize(1_000_000, null, 0)).toBeNull()
    store.close()
  })

  it('对照组：ready 的行不会被删', async () => {
    // 没有这条的话，「启动时把 summaries 清空」也能让上面两条通过——
    // 那会把已经生成好的摘要全部作废，每次启动重算一遍
    const dir = await workspace()
    let store = openStore(dir)
    const id = store.addSummary(draft())
    store.finishSummary(id, '已经好了', '')

    store = reopen(dir, store)

    const [row] = store.summaries()
    expect(row?.status).toBe('ready')
    expect(row?.text).toBe('已经好了')
    store.close()
  })

  it('**load() 不拼摘要，只还 live 原样**', async () => {
    // 提案 §4.1 原本要求在这里拼，实测是错的：session 拿 load() 的结果当内存
    // 历史，之后每轮 save() 原样写回库。在这里拼的话摘要文本会作为**真的 live
    // 消息**入库，下次 load() 又给它拼一次——重启一次多一份，全程不报错。
    // 下面那条往返测试就是这个 bug 的复现
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('第一轮')])
    const turns = readTurnIds(dir)
    store.addSummary(
      draft({ coversFrom: turns[0] as number, coversTo: turns[0] as number, text: '摘要顶替' }),
    )

    expect(store.load()).toEqual([userSays('第一轮')])
    store.close()
  })

  it('**load → save 往返之后摘要不会增殖**', async () => {
    // 上一条的行为保证。session 每轮都在做这个往返，摘要一旦回流进 live，
    // 每重启一次 context 里就多一份，而且不报错——发现时已经烧了很多 token
    const dir = await workspace()
    let store = openStore(dir)
    store.save([userSays('第一轮')])
    const turns = readTurnIds(dir)
    store.addSummary(
      draft({ coversFrom: turns[0] as number, coversTo: turns[0] as number, text: '摘要顶替' }),
    )

    for (let i = 0; i < 3; i++) {
      store.save(store.load()) // session 每轮干的事
      store = reopen(dir, store)
    }

    expect(store.load()).toEqual([userSays('第一轮')])
    expect(store.summaries()).toHaveLength(1)
    store.close()
  })

  it('withTurns 给内存历史配 turn 归属', async () => {
    // 拼装点要的输入。归属跟 save 共用一份算法，否则摘要会盖错 turn
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('第一轮')])
    const first = readTurnIds(dir)[0] as number
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮'), userSays('第二轮')])

    const withTurns = store.withTurns([userSays('第一轮'), userSays('第二轮')])
    expect(withTurns[0]?.turnId).toBe(first) // 老消息留在原 turn
    expect(withTurns[1]?.turnId).not.toBe(first) // 新消息算当前 turn
    store.close()
  })

  it('withTurns 是只读的，不会凭空建 turn', async () => {
    // save 里那句 `currentTurn ??= createTurn` 照抄过来的话，每次拼装都多一个
    // 空 turn 行——跟惰性创建那个坑同一个形状，查库才看得出来。
    //
    // **必须在 save 之前调**：save 过之后 currentTurn 已经非 null，`??=` 本来
    // 就不会建，照抄与否都测不出差别（第一版这么写，变异检验存活才发现）
    const dir = await workspace()
    const store = openStore(dir)
    // **查 turns 表，不是 messages 表**：空 turn 没有任何消息，readTurnIds
    // （它 SELECT messages）永远看不见它，用那个的话建了空 turn 也测不出来
    expect(countTurnRows(dir)).toBe(0) // 前提：一个 turn 都还没有

    store.withTurns([userSays('还没落盘的消息')])
    store.withTurns([userSays('还没落盘的消息')])

    expect(countTurnRows(dir)).toBe(0)
    store.close()
  })

  it('**卸载一个有 ready 摘要的 turn → 摘要生效，带上头部和路径**', async () => {
    // 3b-1 的主线：摘要生成 → 卸载 → 生效。前面那些测试各测一段，
    // 中间的接缝（谁调 activateSummary、参数从哪来）一条都没覆盖——
    // 变异检验里「没 ready 也启用」「头部取自改写后的消息」都存活了
    const dir = await workspace()
    const store = openStore(dir)
    // **中间那条 tool_call 必须比用户那句长。** headOfStep 原来是「取最长
    // 那条」，而第 0 层只裁工具 I/O 之后，step 里最长的几乎必然是几万字符的
    // bash 命令，头部于是全退化成 `(tool_call)`（§1.2 那 15% 垃圾）。
    // 夹具里两条一样长的话，「取最长」和「优先取带文本的」给同一个答案，
    // 这条测试就分不出实现对不对——变异检验实测确认过它会存活
    // **长的那条必须和用户那句在同一个 step 里。** save 按 assistant 边界切
    // step，放成 assistant 消息的话它自己单独一个 step，headOfStep 看的还是
    // 只有用户那句的那个 step——「取最长」和「优先取带文本的」给同一答案，
    // 测试分不出对错（变异检验实测存活）。用 role:'tool' 就落在同一段里
    store.save([
      userSays('把 auth 中间件补上 JWT 校验'),
      {
        role: 'tool',
        parts: [
          { type: 'tool_result', toolCallId: 'c1', output: 'x'.repeat(5_000), isError: false },
        ],
      },
      assistantSays('好的'),
    ])
    const turn = readTurnIds(dir)[0] as number

    const id = store.addSummary(draft({ coversFrom: turn, coversTo: turn, inContext: false }))
    store.finishSummary(id, '写入 src/auth.ts 约 500 行', '')
    const [ref] = store.unload([0, 1, 2])

    expect(store.activateSummary(turn)).toBe(true)
    const [row] = store.summaries()
    expect(row?.inContext).toBe(true)
    // **head 由 store 自己从这个 step 的消息里取，不从调用方收。**
    // 第 0 层改成只裁工具 I/O 之后（提案 §4.2），run.ts 那边能拿到的只有
    // 被卸载的工具消息，取出来是 `(tool_call)` ——§1.2 那 15% 垃圾的来源
    expect(row?.head).toContain('把 auth 中间件补上 JWT')
    expect(row?.head).not.toContain('(tool_call)') // 不是「取最长那条」的结果
    expect(row?.head).not.toContain('已卸载') // 取的是原文，不是刚写好的存根
    expect(row?.archivePath).toContain('turn-')
    expect(ref?.archivePath).toContain('turn-') // 前提：确实卸载过
    store.close()
  })

  it('**对照：摘要还没 ready 时不生效**（§9.7 的降级路径）', async () => {
    // 没有这条的话，「一律生效」也能让上面那条通过——而一律生效的后果是
    // context 里出现一条写着「（摘要生成中）」的占位，原文却已经被顶掉了
    const dir = await workspace()
    const store = openStore(dir)
    store.save([userSays('第一轮')])
    const turn = readTurnIds(dir)[0] as number
    store.addSummary(draft({ coversFrom: turn, coversTo: turn, inContext: false }))
    // 故意不 finishSummary，停在 pending

    expect(store.activateSummary(turn)).toBe(false)
    expect(store.summaries()[0]?.inContext).toBe(false)
    store.close()
  })
})

describe('原始输出落盘', () => {
  it('未截断的完整输出进 raw/<id>.log', async () => {
    // §9.3 第 ① 层：进 context 的 tool_result 是截断过的，
    // 完整版留在这里给模型 cat
    const dir = await workspace()
    const store = openStore(dir)
    const sink = store.rawSink('toolu_abc123')
    sink.write('第一块\n')
    sink.write('第二块\n')
    sink.close()

    await new Promise((r) => setTimeout(r, 20)) // 流是异步的
    const text = await readFile(
      resolveBucketFile(join(dir, MEMORY_RELATIVE), 'raw', 'toolu_abc123.log'),
      'utf8',
    )
    expect(text).toBe('第一块\n第二块\n')
    store.close()
  })

  it('toolCallId 里的路径穿越被挡掉', async () => {
    // id 来自模型，直接当文件名能写到 memory/ 外面去
    const dir = await workspace()
    const store = openStore(dir)
    const sink = store.rawSink('../../../etc/evil')
    sink.write('x')
    sink.close()

    await new Promise((r) => setTimeout(r, 20))
    const files = listBucketFiles(join(dir, MEMORY_RELATIVE), 'raw', '.log')
    expect(files).toHaveLength(1)
    // listBucketFiles 给绝对路径，穿越检查看文件名本身
    expect(basename(files[0] as string)).not.toContain('/')
    expect(basename(files[0] as string)).not.toContain('..')
    store.close()
  })
})

/** steps 表的 unloaded 标志。Store 接口只暴露单个查询，测试要看全貌 */
function readStepFlags(dir: string): { id: number; unloaded: number }[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare('SELECT id, unloaded FROM steps ORDER BY id').all() as {
    id: number
    unloaded: number
  }[]
  db.close()
  return rows
}

/** 还留着 live 行的 step（存根也算——它正是摘要要顶掉的东西） */
function stepsWithLiveRows(dir: string): number[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db
    .prepare("SELECT DISTINCT step_id FROM messages WHERE state = 'live' AND step_id IS NOT NULL")
    .all() as { step_id: number }[]
  db.close()
  return rows.map((r) => r.step_id)
}

/**
 * 抹掉 step 语义，模拟「steps 表出现之前就已经跑了很久」的老库。
 *
 * 真实库就是这么来的：卸载发生在 steps 表存在之前，`unload()` 里翻标志那句
 * 一次都没跑过，重启后 backfillSteps 给这些历史新建 step 行——全是默认值 0。
 */
function stripSteps(dir: string): void {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  db.exec('UPDATE messages SET step_id = NULL; DELETE FROM steps;')
  db.close()
}

describe('回填出来的 step 认领 unloaded 标志', () => {
  it('原文早已卸空的 step，重启后 stepUnloaded 为 true', async () => {
    // **真实库里的病灶：6260 个 step（92%）中招。** 标志留在 0 的后果不报错
    // ——stepUnloaded 恒 false，补摘完永远不翻 in_context，摘要生成了也顶不掉
    // 存根，context 里滞留 1151 条存根 ≈ 250k token
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二'), userSays('三')])
    store.unload([0, 1]) // 前两条原文离开 context
    store.save([userSays('一截断'), assistantSays('二截断'), userSays('三')])
    stripSteps(dir)
    store.close()

    const reopened = openStore(dir)
    const flags = readStepFlags(dir)
    // 前提断言：确实回填出了 step，否则下面全是空转
    expect(flags.length).toBeGreaterThan(0)

    const cleared = flags.filter((f) => f.unloaded === 1)
    expect(cleared.length).toBeGreaterThan(0) // 修复前这里是 0
    for (const f of cleared)
      expect(reopened.segmentHeadUnloaded({ from: f.id, to: f.id, turn: 1 })).toBe(true)
    reopened.close()
  })

  it('对照：还有 live 原文的 step 不能被误标', async () => {
    // 没有这个对照，上一个用例把 unloaded 无脑全置 1 也会绿——那样一来
    // 摘要会给还在 context 里的原文直接翻 in_context，历史凭空消失
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    stripSteps(dir)
    store.close()

    const reopened = openStore(dir)
    const flags = readStepFlags(dir)
    expect(flags.length).toBeGreaterThan(0) // 前提：有 step 可判
    for (const f of flags)
      expect(reopened.segmentHeadUnloaded({ from: f.id, to: f.id, turn: 1 })).toBe(false)
    reopened.close()
  })
})

describe('摘要候选优先给还占着 context 的 turn', () => {
  it('一条 live 行都不剩的老 turn 排在占着 context 的后面', async () => {
    // 光按 id 升序的话，队首是 6187 个「摘了也顶不掉任何东西」的老 step，
    // 一次空闲一段要几千次 tick 才轮到真正占地方的那个
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('老一'), assistantSays('老二')])
    store.unload([0, 1])
    // 存根被合并剪掉：老 turn 的行全是 `unloaded`，一条 live 都不剩。这是
    // 「摘了也顶不掉任何东西」的那种 turn，也是造出它的唯一途径——存根还在
    // 的话老 turn 照样占着 context。**归属数组要跟着缩**，所以走 pruneMessages
    // 而不是直接 save 一个短数组（后者会让新消息认领老 step，一条 stale 都不剩）
    store.pruneMessages([0, 1])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('新一'), assistantSays('新二')])
    store.close()

    const reopened = openStore(dir)
    const segment = reopened.nextSegmentToSummarize(1_000_000, null, 0)
    expect(segment).not.toBeNull()

    // **判据是「有没有 live 行」，不是 unloaded 标志。** 两者不等价：真实库里
    // 541 个 step 既是 unloaded=1（原文已走）又还留着 live 存根——而存根正是
    // 摘要要顶掉的东西，所以它们算「占着 context」。拿 flag 当判据的话，这个
    // 断言在合成数据上照样绿，却测的是另一回事
    const inContext = new Set(stepsWithLiveRows(dir))
    expect(inContext.size).toBeGreaterThan(0) // 前提：确实有占着 context 的
    const stale = readStepFlags(dir)
      .map((f) => f.id)
      .filter((id) => !inContext.has(id))
    expect(stale.length).toBeGreaterThan(0) // 前提：确实有卸空的老 step

    // 挑中的段落属于还占着 context 的那个 turn
    expect(inContext).toContain(segment?.from)

    // 对照：卸空的老 step 仍然是候选，只是排在后面——排除它们会让 covers
    // 出洞，L1 合并再也接不上（提案 §4.3 的候选枯竭、§6.6 同一个坑）
    for (const id of stale) expect(id).toBeLessThan(segment?.from ?? 0)
    reopened.close()
  })

  it('判「占着 context」只走 live 行的索引，不逐个 step 回表读消息行', async () => {
    // 2026-10-31 真机：原写法 EXISTS(… m2.step_id = s.id AND m2.state = 'live' …) 走
    // messages_step 找到行后回表取 state/owner，这两列排在 content_json 之后，主任务
    // 3 万多行约 109MB 溢出页每个 step 跑完全读一遍；内存紧时这些页被系统回收，
    // 主线程每步卡在 pread 约 400ms（note kick-summary-sync-cost-480ms）。
    // 测试里造不出那个数据量、量时间也不稳，锁查询计划
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
    let sql: string | undefined
    try {
      store.nextSegmentToSummarize(1_000_000, null, 0)
      // 先取再还原：mockRestore 会连记下的调用一起清掉
      sql = prepare.mock.calls.map(([text]) => text).find((text) => text.includes('holds_context'))
    } finally {
      prepare.mockRestore()
    }
    store.close()
    expect(sql).toBeDefined()
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => String(row.detail))
      .join('\n')
    db.close()
    // 2026-11-06 messages_restore(owner,state,step_id) 索引加入后 m2 改走它
    // （COVERING，索引内定位 owner+state，一样不回表）——本意是「不逐 step
    // 回表读消息行」，两种走法都满足
    expect(plan).toMatch(/SEARCH m2 USING (COVERING )?INDEX messages_(live|restore)/)
    // 2026-12-16 空 step 排除从 JOIN + GROUP BY 改成 EXISTS：相关子查询只走
    // messages_step 覆盖索引（命中第一条即停），同样不回表
    expect(plan).toMatch(/SEARCH m USING COVERING INDEX messages_step/)
  })
})

describe('摘要碰头即上岗', () => {
  /** 一个 turn 两个 step，外加一条覆盖 1-2 的 ready 摘要 */
  const twoStepTurn = (dir: string) => {
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    store.addSummary({
      level: 0,
      coversFrom: 1,
      coversTo: 2,
      name: '',
      text: '这一轮的摘要',
      status: 'ready',
      inContext: false,
      supersededBy: null,
      head: null,
      archivePath: null,
    })
    return store
  }

  it('**段头卸了、段尾还 live 就生效**——卸载按 token 刹车常停在段中间', async () => {
    // turn-28 的真库病案：推进线停在段中间（段头两个 step 卸了、段尾还 live），
    // 旧的「整段卸空才生效」条件永远凑不齐，300 字符存根一直顶班。现在两层
    // 各管各的：floorTokens 管「裁多少」（卸载后的 16k），段边界管「顶替多少」
    // （按卸载前的 16k 切的段，整段换一行摘要）。段尾被顶掉是设计内的——原文
    // 都在库里，路径写在摘要行里
    const dir = await workspace()
    const store = twoStepTurn(dir)

    store.markCold([1]) // 只有段头冷
    // 前提：段尾确实还 live——否则测的还是「整段都冷」的老路径
    expect(readStepFlags(dir).find((f) => f.id === 2)?.unloaded).toBe(0)
    expect(store.segmentHeadUnloaded({ from: 1, to: 2, turn: 1 })).toBe(true)

    expect(store.activateSummary(1)).toBe(true)
    store.close()
    expect(readSummaryRows(dir)[0]?.in_context).toBe(1)
  })

  it('**对照：段头还 live 就不生效**——判头不判任一，非前缀 bug 退回存根顶着而不是吞史', async () => {
    // 正常流程到不了「段尾冷、段头 live」（挑选严格从最老开始，§11.5）。这条
    // 守卫防的是将来哪个 bug 让挑选跳着来：没有它，「判任一卸载」也能让上一条
    // 通过，而那种实现会把推进线还没扫到的历史直接顶掉——不报错，那截历史
    // 就静默消失了
    const dir = await workspace()
    const store = twoStepTurn(dir)

    expect(store.segmentHeadUnloaded({ from: 1, to: 2, turn: 1 })).toBe(false) // 全 live
    store.markCold([2]) // 段尾冷、段头 live——非前缀
    expect(store.segmentHeadUnloaded({ from: 1, to: 2, turn: 1 })).toBe(false)

    expect(store.activateSummary(2)).toBe(false)
    store.close()
    expect(readSummaryRows(dir)[0]?.in_context).toBe(0)
  })
})

/** summaries 表原样读出来，测试要看 covers / level / in_context */
function readSummaryRows(dir: string): {
  level: number
  covers_from: number
  covers_to: number
  text: string
  in_context: number
  archive_path: string | null
}[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const rows = db
    .prepare(
      'SELECT level, covers_from, covers_to, text, in_context, archive_path FROM summaries ORDER BY covers_from',
    )
    .all() as never
  db.close()
  return rows
}

/** step id 连它属于哪个 turn。Store 接口不暴露 step 表，开只读连接查 */
function stepIdsOf(dir: string): { id: number; turn_id: number }[] {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'), { readOnly: true })
  const rows = db.prepare('SELECT id, turn_id FROM steps ORDER BY id').all() as never
  db.close()
  return rows
}

function userVersion(dir: string): number {
  const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const v = (db.prepare('PRAGMA user_version').all() as { user_version: number }[])[0]?.user_version
  db.close()
  return v ?? 0
}

/**
 * 造一个「积压了很多无摘要老 step」的库：n 轮对话，全部卸载过。
 *
 * 逐轮 save 才会真的长出 n 个 step——一次性 save 一大把消息只会按 assistant
 * 边界切，且都算在当前 turn 名下。
 *
 * **不额外调 beginStep**：save 自己会按 assistant 边界建 step，再手工开一个
 * 就多出一个没有任何消息的空 step，covers 里凭空多出洞——真实库里空 step
 * 是 0 个，那种洞是夹具造的假象，不是被测行为
 */
function buildBacklog(dir: string, rounds: number): Store {
  const store = openStore(dir)
  const history: Message[] = []
  for (let i = 1; i <= rounds; i++) {
    store.beginTurn({ model: 'p/m', effort: null })
    history.push(
      userSays(`问题${i}`.padEnd(60, '内容')),
      assistantSays(`回答${i}`.padEnd(60, '内容')),
    )
    store.save(history)
  }
  // 把除最后两条外的全部卸掉，模拟「原文早已离开 context」
  const indices = history.slice(0, -2).map((_, i) => i)
  if (indices.length > 0) store.unload(indices)
  store.close()
  // 重开一次才跑得到迁移（compactLegacyBacklog 在开库路径上）
  return openStore(dir)
}

describe('一次性压实积压（compactLegacyBacklog）', () => {
  it('cutoff 之前的无摘要 step 被卸原文 + 成段落一条 L2，一次模型都不调', async () => {
    // 真实库的病灶：6524 个「原文早已离开 context、却没有任何摘要覆盖」的
    // step 会正常进候选队列——重启后空闲摘要连调 6524 次模型（≈1160 万
    // input token），而它们摘出来顶不掉任何东西
    const dir = await workspace()
    const store = buildBacklog(dir, 130) // > COMPACT_KEEP_STEPS(100)
    const total = readStepFlags(dir).length
    expect(total).toBeGreaterThan(100) // 前提：真的攒够了才谈得上压实

    const rows = readSummaryRows(dir)
    expect(rows.length).toBeGreaterThan(0) // 修复前这里是 0
    const cutoff = total - 100
    for (const r of rows) {
      expect(r.covers_to).toBeLessThanOrEqual(cutoff) // 只碰 cutoff 之前的
      expect(r.in_context).toBe(1) // 直接生效——原文已不在 context，不用等下次卸载
      expect(r.level).toBe(2) // 成段的行不能写成 L0，否则后续合并按单点凑连续段
    }
    // **成段而不是一 step 一条。** 一条 L0 只有几十 token，但 6524 条就是
    // 50 万——比它要替换掉的 1151 条存根还糟（实测：一 step 一条 → 528k，
    // 分成 642 条 L1 → 120k，成 L2 段 → 3k）
    expect(rows.length).toBeLessThan(cutoff / 10)
    store.close()
  })

  it('摘要行带得走归档路径 —— 没有它模型知道该展开却不知道去哪 cat', async () => {
    const dir = await workspace()
    const store = buildBacklog(dir, 130)
    const rows = readSummaryRows(dir)
    expect(rows.length).toBeGreaterThan(0)
    // 存根正文里带着「[已卸载，完整内容见 …]」，混进摘要正文会很难读
    for (const r of rows) expect(r.text).not.toContain('已卸载')
    // 指的是**叶子**不是 raw 归档（原来这里断言 `turns/`）：raw 是几百 KB
    // 的逐字对话，模型顺着它 cat 等于把刚卸载掉的全读回来。叶子是同一段的
    // 结构化摘要，正是下一档分辨率；raw 从叶子 frontmatter 的 turn 再走一跳
    expect(rows.every((r) => r.archive_path?.includes('summaries/'))).toBe(true)
    expect(rows.every((r) => r.archive_path?.endsWith('.md'))).toBe(true)
    store.close()
  })

  it('**一个 turn 出一个候选，不是每个 step 一个**', async () => {
    // 2026-09-03 真机验证抓到的：跑一轮真实对话，turn 1 的 3 个 step 出了
    // **3 条摘要**（covers 1-1 / 2-2 / 3-3）。原因是候选只排除「最后一个
    // step」，而摘要是每个 step 跑完踢一脚的——那时除最后一个之外只剩刚跑完
    // 的那一个。切段预算一次都没机会起作用，退回了 §1.1 的「一个 turn 摘九遍」。
    //
    // 不报错，只是索引树的粒度整个错了：叶子数量 = step 数而不是 turn 数
    const dir = await workspace()
    const store = openStore(dir)
    const t1 = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一')])
    store.save([userSays('问一'), assistantSays('答一'), assistantSays('再答')])
    const t2 = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一'), assistantSays('再答'), userSays('问二')])

    const steps = stepIdsOf(dir)
    expect(new Set(steps.filter((s) => s.turn_id === t1).map((s) => s.id)).size).toBeGreaterThan(1)

    // turn 2 在跑：候选是**整个 turn 1**，一段盖住它全部的 step
    const segment = store.nextSegmentToSummarize(1_000_000, t2, 0)
    const inT1 = steps.filter((s) => s.turn_id === t1).map((s) => s.id)
    expect(segment?.turn).toBe(t1)
    expect(segment?.from).toBe(Math.min(...inT1))
    expect(segment?.to).toBe(Math.max(...inT1))

    store.close()
  })

  it('**对照：idle 时（activeTurn=null）最后那个 turn 也摘得到**', async () => {
    // 排除整个 turn 不能顺手把「最后一个 turn」也排掉——空闲摘要正是为了摘
    // 刚结束的那一轮，够不着它的话这个功能就废了一半。所以排除谁由调用方说，
    // 不是 store 自己猜
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一')])
    const last = store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('问一'), assistantSays('答一'), userSays('问二'), assistantSays('答二')])

    // 跑着的时候够不着；空闲下来就够得着
    const whileRunning: number[] = []
    for (
      let seg = store.nextSegmentToSummarize(1_000_000, last, 0), guard = 0;
      seg && guard < 5;
      guard++
    ) {
      whileRunning.push(seg.turn)
      store.addSummary({
        level: 0,
        coversFrom: seg.from,
        coversTo: seg.to,
        name: '',
        text: 'x',
        status: 'ready',
        inContext: false,
        supersededBy: null,
        head: null,
        archivePath: null,
      })
      seg = store.nextSegmentToSummarize(1_000_000, last, 0)
    }
    expect(whileRunning).not.toContain(last) // 前提：跑着的时候确实排除了它
    expect(store.nextSegmentToSummarize(1_000_000, null, 0)?.turn).toBe(last)

    store.close()
  })

  it('**在跑的长轮：中间攒满的段先摘，开头那段（含提问）和末尾那截等轮末**', async () => {
    // 2026-11-13 真项目长任务：一轮跑 79 分钟 428 步，整轮不当候选，
    // 中途压缩卸下的 362 条存根一条 L0 都没有，挂到下一次压缩（51k，设计
    // 16k；note long-turn-l0-lag-stub-pileup）
    const dir = await workspace()
    const store = openStore(dir)
    const turn = store.beginTurn({ model: 'p/m', effort: null })
    const answers = Array.from({ length: 7 }, (_, i) => assistantSays(`答${i}${'字'.repeat(300)}`))
    store.save([userSays('问一'), ...answers])
    const ids = [...new Set(stepIdsOf(dir).map((s) => s.id))]
    expect(ids).toHaveLength(8) // 前提：提问一个 step，七个回答各一个
    // 一段装得下「提问 + 两个回答」：开头那段 = ids[0..2]，之后两两一段，末尾剩 ids[7]
    const t = (m: Message) => estimateMessageTokens(m.parts)
    const budget = t(userSays('问一')) + t(answers[0] as Message) * 2

    const cover = (seg: { from: number; to: number }) =>
      store.addSummary({
        level: 0,
        coversFrom: seg.from,
        coversTo: seg.to,
        name: '',
        text: 'x',
        status: 'ready',
        inContext: false,
        supersededBy: null,
        head: null,
        archivePath: null,
      })
    const drain = (active: number | null) => {
      const out: [number, number][] = []
      for (let seg = store.nextSegmentToSummarize(budget, active, 0); seg && out.length < 9; ) {
        out.push([seg.from, seg.to])
        cover(seg)
        seg = store.nextSegmentToSummarize(budget, active, 0)
      }
      return out
    }

    expect(drain(turn)).toEqual([
      [ids[3], ids[4]],
      [ids[5], ids[6]],
    ])
    store.finishTurn(turn, 1, 'done')
    expect(drain(null)).toEqual([
      [ids[0], ids[2]],
      [ids[7], ids[7]],
    ])
    store.close()
  })

  it('covers 连续无洞 —— 有洞的话 L1 合并永远接不上', async () => {
    const dir = await workspace()
    const store = buildBacklog(dir, 130)
    const rows = readSummaryRows(dir)
    // 段与段首尾相接：上一段的 covers_to + 1 == 下一段的 covers_from
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]?.covers_from).toBe((rows[i - 1]?.covers_to ?? 0) + 1)
    }
    store.close()
  })

  it('压实之后候选队列大幅缩短 —— 这才是省下那几千次调用的地方', async () => {
    const dir = await workspace()
    const store = buildBacklog(dir, 130)
    // 剩下的候选只能是 cutoff 之后那批（近期上下文），不是全部 130 个
    const remaining: number[] = []
    const seen = new Set<number>()
    for (;;) {
      const segment = store.nextSegmentToSummarize(1_000_000, null, 0)
      if (segment === null || seen.has(segment.from)) break
      seen.add(segment.from)
      remaining.push(segment.from)
      // 落一条假摘要让候选前进
      const sid = store.addSummary({
        level: 0,
        coversFrom: segment.from,
        coversTo: segment.to,
        name: '',
        text: 'x',
        status: 'ready',
        inContext: false,
        supersededBy: null,
        head: null,
        archivePath: null,
      })
      void sid
    }
    const total = readStepFlags(dir).length
    expect(remaining.length).toBeLessThan(total / 2) // 修复前是全部
    store.close()
  })

  it('**对照：短会话一条都不动**——没有积压就没有要压实的', async () => {
    // 没有这个对照，「无条件卸掉 cutoff 之前的」在小库上会把刚说的话也卸了
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('一'), assistantSays('二')])
    store.close()

    const reopened = openStore(dir)
    expect(readSummaryRows(dir)).toHaveLength(0) // 一条都没造
    expect(reopened.load()).toHaveLength(2) // 原文原样都在
    reopened.close()
  })

  it('**对照：已有摘要覆盖的 step 不重复落行**', async () => {
    const dir = await workspace()
    const store = buildBacklog(dir, 130)
    const first = readSummaryRows(dir).length
    store.close()

    // 再开一次：user_version 已是 3，不该再进来
    const again = openStore(dir)
    expect(readSummaryRows(dir)).toHaveLength(first)
    expect(userVersion(dir)).toBe(3)
    again.close()
  })

  it('**对照：cutoff 之后的近期 step 原文保持 live**', async () => {
    // 压实错杀近期上下文的话，模型会突然看不到刚才在干什么
    const dir = await workspace()
    const store = buildBacklog(dir, 130)
    const inContext = stepsWithLiveRows(dir)
    const total = readStepFlags(dir).length
    expect(inContext.length).toBeGreaterThan(0)
    for (const id of inContext) expect(id).toBeGreaterThan(total - 100 - 1)
    store.close()
  })
})

// --------------------------------------------- 归属重排（提案 §1.5 补记）

describe('remapMessages：normalizeHistory 增删之后归属跟着走', () => {
  it('**中间插一条之后，插入点之后的归属不漂移**', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    // 两轮，各自的 turn 不同——只有一个 turn 的话「错一位」看不出来
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮问'), assistantSays('第一轮答')])
    store.beginTurn({ model: 'p/m', effort: null })
    const history = [userSays('第一轮问'), assistantSays('第一轮答'), userSays('第二轮问')]
    store.save(history)
    const before = readTurnIds(dir)
    expect(new Set(before).size).toBe(2) // 前提：真的跨了两个 turn

    // 模拟 normalizeHistory 在下标 1 之后插了一条占位
    store.remapMessages([0, 1, null, 2])
    store.save([...history.slice(0, 2), userSays('补的占位'), history[2] as Message])

    const after = readTurnIds(dir)
    expect(after).toHaveLength(4)
    // 插入点之后那条仍然属于第二轮，不是被挤成第三个值
    expect(after[3]).toBe(before[2])
    // 补出来的占位继承前一条（它回答的是第一轮那个调用），不是当前 turn
    expect(after[2]).toBe(before[1])
  })

  it('**对照：不 remap 的话就整体错一位**——证明上面那条测的是真行为', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮问'), assistantSays('第一轮答')])
    store.beginTurn({ model: 'p/m', effort: null })
    const history = [userSays('第一轮问'), assistantSays('第一轮答'), userSays('第二轮问')]
    store.save(history)
    const before = readTurnIds(dir)

    // 故意不调 remapMessages，直接存增补后的数组
    store.save([...history.slice(0, 2), userSays('补的占位'), history[2] as Message])

    const after = readTurnIds(dir)
    // **看下标 2，不是下标 3。** 漂移发生在插入点那一条：不 remap 时它拿到
    // previous[2]（第二轮），而它其实是第一轮那个调用的收尾。
    //
    // 下标 3 两种实现碰巧都得 2（一个来自 previous[2]，一个来自"当前
    // turn"），断在那里的话对照组永远是假绿——第一版就断错了位置
    expect(after[2]).not.toBe(before[1])
    expect(after[2]).toBe(before[2]) // 具体错成了「第二轮」
  })

  it('**对照：卸载改写内容之后归属不变**——挡「按内容指纹匹配」那个方案', async () => {
    // 评审时考虑过用 fingerprint 把新旧消息对应起来，一举摆脱下标。它在卸载
    // 面前就垮了：消息被裁之后内容变、指纹变，每条被裁的消息都会被当成
    // 「新插入」去继承前一条归属。而卸载每轮都在发生
    const dir = await workspace()
    const store = openStore(dir)
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮问'), assistantSays('第一轮答')])
    store.beginTurn({ model: 'p/m', effort: null })
    store.save([userSays('第一轮问'), assistantSays('第一轮答'), userSays('第二轮问')])
    const before = readTurnIds(dir)

    // 卸载不改条数，origin 是恒等映射；但内容会被改写成存根
    store.remapMessages([0, 1, 2])
    store.save([
      userSays('第一轮问[已卸载]'),
      assistantSays('第一轮答[已卸载]'),
      userSays('第二轮问'),
    ])

    expect(readTurnIds(dir)).toEqual(before)
  })
})

describe('regions.jsonl：四个区的诊断记录（提案 §13）', () => {
  it('一次一行，追加不覆盖', async () => {
    const dir = await workspace()
    const store = openStore(dir)

    store.recordRegions(
      {
        overhead: 900,
        userAgents: 0,
        projectAgents: 0,
        tools: 0,
        dynIndex: 0,
        cold: 40,
        warm: 100,
        hot: 160,
        stub: 1_200,
        floor: 2_000,
        live: 18_000,
      },
      238_000,
      26_000,
    )
    store.recordRegions(
      {
        overhead: 900,
        userAgents: 0,
        projectAgents: 0,
        tools: 0,
        dynIndex: 0,
        cold: 40,
        warm: 110,
        hot: 170,
        stub: 1_300,
        floor: 2_000,
        live: 19_000,
      },
      238_000,
      null,
    )

    const lines = (await readFile(join(dir, MEMORY_RELATIVE, 'regions.jsonl'), 'utf8'))
      .trim()
      .split('\n')
    expect(lines).toHaveLength(2) // 不是 1——第二次不能把第一次冲掉
    const first = JSON.parse(lines[0] as string)
    expect(first).toMatchObject({ overhead: 900, cold: 40, hot: 160, stub: 1_200, live: 18_000 })
    expect(first.budget).toBe(238_000) // 比例是拿它当基数算的，缺了这一列没法复算
    expect(typeof first.at).toBe('string') // 唯一能跟 turns/*.jsonl 对上的东西
    // 真实 usage 与估算同行：面板按 real/估算和 缩放；没拿到记 null（不是 0）
    expect(first.real).toBe(26_000)
    expect(JSON.parse(lines[1] as string).real).toBeNull()
    store.close()
  })

  it('行带 owner，lastRegionLine 按会话取尾行——任务视图不串台主任务的数字', async () => {
    const dir = await workspace()
    const main = openStore(dir)
    const m = createTask(dir, '面板串台')
    const task = openStore(dir, { task: scopeOf(m) })

    // 主任务和任务交错写（真实时序：两边并发跑，谁装配请求谁追加）
    main.recordRegions(
      {
        overhead: 900,
        userAgents: 0,
        projectAgents: 0,
        tools: 0,
        dynIndex: 0,
        cold: 40,
        warm: 100,
        hot: 160,
        stub: 1_200,
        floor: 2_000,
        live: 137_000,
      },
      238_000,
      null,
    )
    task.recordRegions(
      {
        overhead: 900,
        userAgents: 0,
        projectAgents: 0,
        tools: 0,
        dynIndex: 0,
        cold: 40,
        warm: 100,
        hot: 160,
        stub: 1_200,
        floor: 2_000,
        live: 30_000,
      },
      238_000,
      null,
    )
    main.recordRegions(
      {
        overhead: 900,
        userAgents: 0,
        projectAgents: 0,
        tools: 0,
        dynIndex: 0,
        cold: 40,
        warm: 110,
        hot: 170,
        stub: 1_300,
        floor: 2_000,
        live: 138_000,
      },
      238_000,
      null,
    )

    // 任务视图：跳过主任务的后写行，取到任务自己的
    expect(lastRegionLine(dir, m.owner)).toMatchObject({ owner: m.owner, live: 30_000 })
    // 主任务视图：跳过任务的行；无 owner 字段的老行按主任务算
    expect(lastRegionLine(dir, null)).toMatchObject({ owner: null, live: 138_000 })
    // 不带 owner 的旧签名 = 主任务（CLI /context 的用法）
    expect(lastRegionLine(dir)).toMatchObject({ live: 138_000 })
    // 不存在的会话：null（面板显示暂无，不会拿别人的行凑数）
    expect(lastRegionLine(dir, 'task-不存在')).toBeNull()
    main.close()
    task.close()
  })
})

describe('owner 回填一次性迁移（2026-11-18 切目录卡顿修复）', () => {
  const raw = (dir: string) => new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
  const MARK = 'messages-owner-backfill'

  it('标记不在：回填轮归任务的行并落标记；标记在：行再变脏也不重扫', async () => {
    const dir = await workspace()
    openStore(dir).close()
    // 模拟升级前的老库：轮已归任务、消息行 owner 还没回填
    const db = raw(dir)
    db.exec(`DELETE FROM migrations WHERE name = '${MARK}'`)
    db.exec(
      `INSERT INTO turns(id, started_at, owner) VALUES (5, '2026-01-01T00:00:00Z', 'task-old')`,
    )
    db.exec(`INSERT INTO steps(id, turn_id, started_at) VALUES (9, 5, '2026-01-01T00:00:00Z')`)
    db.exec(
      `INSERT INTO messages(turn_id, role, content_json, step_id, owner)
       VALUES (5, 'user', '{"role":"user","parts":[]}', 9, NULL)`,
    )
    db.close()
    openStore(dir).close()
    // 回填生效 + 标记已落
    const after = raw(dir)
    expect(after.prepare(`SELECT owner FROM messages WHERE turn_id = 5`).get()).toEqual({
      owner: 'task-old',
    })
    expect(after.prepare(`SELECT 1 AS x FROM migrations WHERE name = ?`).get(MARK)).toEqual({
      x: 1,
    })
    // 标记挡住第二次：把行再弄脏，重开不再回填——一次性，不每次开库全扫
    after.prepare(`UPDATE messages SET owner = NULL WHERE turn_id = 5`).run()
    after.close()
    openStore(dir).close()
    const again = raw(dir)
    expect(again.prepare(`SELECT owner FROM messages WHERE turn_id = 5`).get()).toEqual({
      owner: null,
    })
    again.close()
  })
})

describe('预算基线按模型隔离（usage_baseline.model，2026-11-30）', () => {
  const used = (input: number): Usage => ({
    inputTokens: input,
    outputTokens: 1,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    reasoningTokens: 0,
  })

  it('换模型后不恢复：基线是旧模型 tokenizer 数的，同样内容换个模型数不对', async () => {
    // runlog 按估算归一：同内容 Claude 数出来约是 GLM 的 1.47 倍——GLM 的基线给
    // Claude 用偏低（可能撞窗口），反过来偏高（误压缩）
    const dir = await mkdtemp(join(tmpdir(), 'sc-ub-'))
    try {
      const store = openStore(dir)
      store.writeUsageBaseline(used(1000), 'anchor-a', 'mb/glm')
      expect(store.readUsageBaseline('mb/claude')).toBeNull()
      expect(store.readUsageBaseline('mb/glm')).toEqual({ usage: used(1000), anchor: 'anchor-a' })
      store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('PR #4 原版表（无 model 列）：开库补列，旧行不恢复，新行照写', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-ub-'))
    try {
      openStore(dir).close()
      const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
      db.exec('DROP TABLE usage_baseline')
      db.exec(`CREATE TABLE usage_baseline (
        owner TEXT PRIMARY KEY, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        cache_creation_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL, anchor TEXT NOT NULL, updated_at TEXT NOT NULL)`)
      db.exec(
        `INSERT INTO usage_baseline VALUES ('', 9999, 1, 0, 0, 0, 'old-anchor', '2026-11-20')`,
      )
      db.close()

      const store = openStore(dir)
      expect(store.readUsageBaseline('mb/glm')).toBeNull()
      store.writeUsageBaseline(used(5), 'new-anchor', 'mb/glm')
      expect(store.readUsageBaseline('mb/glm')).toEqual({ usage: used(5), anchor: 'new-anchor' })
      store.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('小 turn 攒批（nextSegmentToSummarize）', () => {
  const pair = (label: string, fill: number) => ({
    user: userSays(`${label}${'甲'.repeat(fill)}`),
    assistant: assistantSays(`答${'乙'.repeat(fill)}`),
  })
  const pairTokens = (p: { user: Message; assistant: Message }): number =>
    estimateMessageTokens(p.user.parts) + estimateMessageTokens(p.assistant.parts)
  const saveTurn = (store: Store, history: Message[], p: { user: Message; assistant: Message }) => {
    const turn = store.beginTurn({ model: 'p/m', effort: null })
    history.push(p.user, p.assistant)
    store.save(history)
    return turn
  }
  const turnRange = (dir: string, turn: number) => {
    const ids = stepIdsOf(dir)
      .filter((s) => s.turn_id === turn)
      .map((s) => s.id)
    return { from: Math.min(...ids), to: Math.max(...ids) }
  }
  const coverAll = (store: Store, segment: { from: number; to: number }) => {
    store.addSummary({
      level: 0,
      coversFrom: segment.from,
      coversTo: segment.to,
      name: '',
      text: 'x',
      status: 'ready',
      inContext: false,
      supersededBy: null,
      head: null,
      archivePath: null,
    })
  }

  it('默认 2000：连续小 turn 按整轮向后攒，加下一轮会超上限就先收尾（不切 turn）', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const history: Message[] = []
    const pairs = Array.from({ length: 3 }, (_, i) => pair(`问题${i}`, 350))
    const turns = pairs.map((p) => saveTurn(store, history, p))
    const per = pairTokens(pairs[0]!)
    expect(per * 2).toBeLessThanOrEqual(2_000) // 前提：两轮装得下
    expect(per * 3).toBeGreaterThan(2_000) // 前提：第三轮加进去会超
    const ranges = turns.map((t) => turnRange(dir, t))

    const first = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(first).toEqual({ from: ranges[0]!.from, to: ranges[1]!.to, turn: turns[0] })
    coverAll(store, first!)
    const second = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(second).toEqual({ from: ranges[2]!.from, to: ranges[2]!.to, turn: turns[2] })
    coverAll(store, second!)
    expect(store.nextSegmentToSummarize(16_000, null, 2_000)).toBeNull()
    store.close()
  })

  it('最多 8 轮：token 远未到上限也停在 8 轮，剩下的下一次接着攒', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const history: Message[] = []
    const turns = Array.from({ length: 10 }, (_, i) => {
      return saveTurn(store, history, pair(`轮${i}`, 5))
    })
    const ranges = turns.map((t) => turnRange(dir, t))

    const first = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(first).toEqual({ from: ranges[0]!.from, to: ranges[7]!.to, turn: turns[0] })
    const coveredTurns = stepIdsOf(dir).filter((s) => s.id >= first!.from && s.id <= first!.to)
    expect(new Set(coveredTurns.map((s) => s.turn_id)).size).toBe(8)
    coverAll(store, first!)

    const second = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(second).toEqual({ from: ranges[8]!.from, to: ranges[9]!.to, turn: turns[8] })
    coverAll(store, second!)
    expect(store.nextSegmentToSummarize(16_000, null, 2_000)).toBeNull()
    store.close()
  })

  it('下一轮是大 turn 不并入小批；大 turn 自己整轮走 segmentTokens，不被攒批阈值切', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const history: Message[] = []
    const small = pair('小', 100)
    const big = pair('大', 2_500)
    const turns = [saveTurn(store, history, small), saveTurn(store, history, big)]
    const ranges = turns.map((t) => turnRange(dir, t))
    expect(pairTokens(big)).toBeGreaterThan(2_000) // 前提：确实是大 turn
    expect(pairTokens(big)).toBeLessThan(16_000) // 前提：单段预算装得下整轮

    const first = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(first).toEqual({ from: ranges[0]!.from, to: ranges[0]!.to, turn: turns[0] })
    coverAll(store, first!)
    const bigSeg = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(bigSeg).toEqual({ from: ranges[1]!.from, to: ranges[1]!.to, turn: turns[1] })
    store.close()
  })

  it('正在跑/可能续的 openTurn 不并入小批', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const history: Message[] = []
    const turns = Array.from({ length: 3 }, (_, i) => saveTurn(store, history, pair(`问${i}`, 5)))
    const ranges = turns.map((t) => turnRange(dir, t))

    const first = store.nextSegmentToSummarize(16_000, turns[2]!, 2_000)
    expect(first).toEqual({ from: ranges[0]!.from, to: ranges[1]!.to, turn: turns[0] })
    coverAll(store, first!)
    expect(store.nextSegmentToSummarize(16_000, turns[2]!, 2_000)).toBeNull()
    store.close()
  })

  it('不跨已覆盖的 turn：攒批停在覆盖段前，覆盖后的下一轮单独成段', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const history: Message[] = []
    const turns = Array.from({ length: 3 }, (_, i) => saveTurn(store, history, pair(`问${i}`, 5)))
    const ranges = turns.map((t) => turnRange(dir, t))
    coverAll(store, ranges[1]!)

    const first = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(first).toEqual({ from: ranges[0]!.from, to: ranges[0]!.to, turn: turns[0] })
    coverAll(store, first!)
    const third = store.nextSegmentToSummarize(16_000, null, 2_000)
    expect(third).toEqual({ from: ranges[2]!.from, to: ranges[2]!.to, turn: turns[2] })
    store.close()
  })
})
