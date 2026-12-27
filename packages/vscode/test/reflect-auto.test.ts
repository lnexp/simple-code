import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ASSISTANT_REFLECT_TASK_BOOK, REFLECT_TASK_BOOK } from '../src/reflect.ts'
import {
  ASSISTANT_INBOX_STEP,
  ASSISTANT_REFLECT_COOLDOWN_MS,
  countInboxLines,
  createAutoReflect,
  lastReflectStart,
  readReflectMarks,
  recordReflectFinish,
} from '../src/reflect-auto.ts'
import type { TaskCenter } from '../src/tasks.ts'

/**
 * 自动反思（reflect-auto.ts，2026-12-08 重定位）：任何任务开轮时查动态
 * 记忆索引总量，>12k 且 > 防循环基准才派（12-11 订正：上次正常收尾
 * （lastFinish 不早于 lastStart）基准 finishSize，否则 startSize——没压
 * 下来、出错、被停、还没跑完的都要等索引变大才再派）。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

/** 造一个带指定大小动态记忆索引的 folder。tokens 是估算口径（汉字 1:1） */
const folderWith = (opts: {
  indexTokens?: number
  inboxLines?: number
  reflect?: {
    startSize?: number
    finishSize?: number
    lastStart?: string
    lastFinish?: string
    startInboxLines?: number
    finishInboxLines?: number
  }
}): string => {
  const folder = mkdtempSync(join(tmpdir(), 'sc-autoreflect-'))
  dirs.push(folder)
  if (opts.indexTokens !== undefined) {
    mkdirSync(join(folder, '.simple-code'), { recursive: true })
    const body = `${'长'.repeat(Math.max(0, opts.indexTokens - 200))}`
    writeFileSync(
      join(folder, '.simple-code', 'index.md'),
      `# 索引\n\n## note 索引\n\n- pad — ${body}\n`,
    )
  }
  if (opts.reflect) {
    mkdirSync(join(folder, '.simple-code'), { recursive: true })
    writeFileSync(
      join(folder, '.simple-code', 'reflect.json'),
      `${JSON.stringify({ ...opts.reflect }, null, 2)}\n`,
    )
  }
  if (opts.inboxLines !== undefined) {
    writeFileSync(join(folder, 'inbox.jsonl'), `${'{"msg":"x"}\n'.repeat(opts.inboxLines)}`)
  }
  return folder
}

/** 本地时区的「N 小时前」时间戳字符串（localStamp 同形态） */
const hoursAgo = (h: number): string => {
  const d = new Date(Date.now() - h * 3_600_000)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

type Overview = ReturnType<TaskCenter['listOverview']>[number]
const fakeTasks = (list: Overview[] = []) => {
  const calls: string[] = []
  return {
    calls,
    listOverview: () => list,
    close: vi.fn(async (name: string): Promise<{ ok: boolean; error?: string }> => {
      calls.push(`close:${name}`)
      return { ok: true }
    }),
    dispatch: vi.fn(async (brief: string): Promise<string | null> => {
      calls.push(`dispatch:${brief.split('\n', 1)[0]}`)
      return null
    }),
  }
}

describe('自动反思门槛（动态记忆索引阈值，2026-12-08）', () => {
  it('索引 ≤12k 不派，也没派过也照样不建 reflect.json', async () => {
    const tasks = fakeTasks()
    createAutoReflect({ folder: folderWith({ indexTokens: 11_500 }), tasks })()
    await settle()
    expect(tasks.calls).toEqual([])
  })

  it('索引 >12k → 派出（任务书带触发原因行），记 startSize；首行仍是「反思」', async () => {
    const folder = folderWith({ indexTokens: 12_500 })
    const tasks = fakeTasks()
    createAutoReflect({ folder, tasks })()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
    const brief = tasks.dispatch.mock.calls[0]![0] as string
    expect(brief.split('\n')[0]).toBe('反思')
    expect(brief).toContain(REFLECT_TASK_BOOK)
    expect(brief).toMatch(/触发原因[：:]动态记忆索引超限/)
    expect(readReflectMarks(folder).startSize).toBeGreaterThan(12_000)
    expect(lastReflectStart(folder)).not.toBeNull()
  })

  it('正常收尾（lastFinish 晚于 lastStart）→ 基准 finishSize：12k~startSize 区间照派', async () => {
    // startSize 12.5k 收尾 11.3k：索引 12.2k 超 12k 也超 finishSize → 派
    // （12-11 订正：原 max 基准把这一档锁成不派，压缩成功后门槛停在压缩前）
    const tasks = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_200,
        reflect: {
          startSize: 12_500,
          finishSize: 11_300,
          lastStart: '2026-12-09 10:00:00',
          lastFinish: '2026-12-09 10:40:00',
        },
      }),
      tasks,
    })()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
  })

  it('没收尾（只有 lastStart，或 lastFinish 早于 lastStart）→ 基准 startSize', async () => {
    // 同样数字：索引 12.2k 超 12k 但没超过 startSize 12.5k → 不派
    const noFinish = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_200,
        reflect: { startSize: 12_500, finishSize: 11_300, lastStart: '2026-12-09 10:00:00' },
      }),
      tasks: noFinish,
    })()
    await settle()
    expect(noFinish.calls).toEqual([])
    // lastFinish 早于 lastStart：收尾没发生在这次派出之后，不算正常收尾
    const staleFinish = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_200,
        reflect: {
          startSize: 12_500,
          finishSize: 11_300,
          lastStart: '2026-12-09 10:00:00',
          lastFinish: '2026-12-08 09:00:00',
        },
      }),
      tasks: staleFinish,
    })()
    await settle()
    expect(staleFinish.calls).toEqual([])
    // 索引 12.7k 超过 startSize → 再派
    const grew = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_700,
        reflect: { startSize: 12_500, finishSize: 11_300 },
      }),
      tasks: grew,
    })()
    await settle()
    expect(grew.dispatch).toHaveBeenCalledTimes(1)
  })

  it('没压下来（finishSize > startSize）也要等索引变大：正常收尾基准 finishSize', async () => {
    // 反思收尾时反而更大（整理加了行）：finishSize 13k 是基准 → 索引 12.8k 不派
    const tasks = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_800,
        reflect: {
          startSize: 12_500,
          finishSize: 13_000,
          lastStart: '2026-12-09 10:00:00',
          lastFinish: '2026-12-09 10:40:00',
        },
      }),
      tasks,
    })()
    await settle()
    expect(tasks.calls).toEqual([])
  })

  it('压缩后回升形态回归：上次从 39.5k 压到 9.6k，索引一过 12k 就再派（12-11 拍板）', async () => {
    // 12-09 首次反思从迁移大索引起压：startSize 39489 / finishSize 9614，
    // 原 max 基准下要涨回 39.5k 才再派，锯齿波只在第一次成立（P5）
    const tasks = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 12_300, // 夹具减 200 再加表头，实际估算 ≈12.1k
        reflect: {
          startSize: 39_489,
          finishSize: 9_614,
          lastStart: '2026-12-09 03:00:00',
          lastFinish: '2026-12-09 05:30:00',
        },
      }),
      tasks,
    })()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
  })

  it('派出后同尺寸再来一轮（并发/后续轮）→ 只派一个', async () => {
    const folder = folderWith({ indexTokens: 12_500 })
    const tasks = fakeTasks()
    let release = (): void => {}
    tasks.dispatch.mockImplementationOnce(
      () =>
        new Promise<string | null>((r) => {
          release = () => r(null)
        }),
    )
    const auto = createAutoReflect({ folder, tasks })
    auto()
    auto()
    release()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
    // 记了 startSize 之后，下一轮同尺寸不再派（同步段先记再派）
    auto()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
  })

  it('反思任务在跑 → 跳过，不记 startSize', async () => {
    const folder = folderWith({ indexTokens: 12_500 })
    const tasks = fakeTasks([{ name: '反思', status: 'running', lastLine: '' }])
    createAutoReflect({ folder, tasks })()
    await settle()
    expect(tasks.calls).toEqual([])
    expect(readReflectMarks(folder).startSize).toBeNull()
  })

  it('旧反思任务停着 → 先关再派；关失败不派', async () => {
    const ok = fakeTasks([{ name: '反思', status: 'idle', lastLine: '' }])
    createAutoReflect({ folder: folderWith({ indexTokens: 12_500 }), tasks: ok })()
    await settle()
    expect(ok.calls).toEqual(['close:反思', 'dispatch:反思'])
    // 同一个 folder：第一次关失败记下 startSize，第二次同尺寸不重试
    const folder = folderWith({ indexTokens: 12_500 })
    const fail = fakeTasks([{ name: '反思', status: 'idle', lastLine: '' }])
    fail.close.mockResolvedValueOnce({ ok: false, error: '摘要失败' })
    const auto = createAutoReflect({ folder, tasks: fail })
    auto()
    await settle()
    // mockResolvedValueOnce 会盖掉 fakeTasks 里的实现（calls 不再 push），断 mock 本身
    expect(fail.close).toHaveBeenCalledTimes(1)
    expect(fail.dispatch).not.toHaveBeenCalled()
    auto()
    await settle()
    expect(fail.close).toHaveBeenCalledTimes(1)
    expect(fail.dispatch).not.toHaveBeenCalled()
  })
})

describe('recordReflectFinish（收尾记法）', () => {
  it('保留 lastStart/startSize，追加 lastFinish/lastTheme/finishSize/metTarget', () => {
    const folder = folderWith({ indexTokens: 9_000 })
    mkdirSync(join(folder, '.simple-code'), { recursive: true })
    writeFileSync(
      join(folder, '.simple-code', 'reflect.json'),
      `${JSON.stringify({ lastStart: '2026-12-08 10:00:00', startSize: 12_500 }, null, 2)}\n`,
    )
    recordReflectFinish(folder, '主题：historypage\n\n压缩完成。')
    const saved = JSON.parse(
      readFileSync(join(folder, '.simple-code', 'reflect.json'), 'utf8'),
    ) as {
      lastStart: string
      startSize: number
      lastFinish: string
      lastTheme: string
      finishSize: number
      metTarget: boolean
    }
    expect(saved.lastStart).toBe('2026-12-08 10:00:00')
    expect(saved.startSize).toBe(12_500)
    expect(saved.lastFinish).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(saved.lastTheme).toBe('historypage')
    expect(saved.finishSize).toBeGreaterThan(8_000) // 与索引同源，不是拍脑袋
    expect(saved.metTarget).toBe(true) // 9k ≤ 9.6k
  })

  it('超 9.6k 收尾 metTarget=false；报告没写主题行 → lastTheme 落空串', () => {
    const folder = folderWith({ indexTokens: 11_300 })
    recordReflectFinish(folder, '做了三条词条，闭环两条。')
    const saved = JSON.parse(
      readFileSync(join(folder, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { finishSize: number; metTarget: boolean; lastTheme: string }
    expect(saved.finishSize).toBeGreaterThan(11_000)
    expect(saved.metTarget).toBe(false)
    expect(saved.lastTheme).toBe('')
  })

  it('finishInboxLines 只在传入时写：助手目录由 bridge 传，编码项目不无谓多出字段', () => {
    const withInbox = folderWith({ indexTokens: 9_000, inboxLines: 130 })
    recordReflectFinish(withInbox, '主题：项目与人物档案\n\n报告。', 130)
    const saved = JSON.parse(
      readFileSync(join(withInbox, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { finishInboxLines?: number }
    expect(saved.finishInboxLines).toBe(130)
    const coding = folderWith({ indexTokens: 9_000 })
    recordReflectFinish(coding, '主题：词条')
    const saved2 = JSON.parse(
      readFileSync(join(coding, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { finishInboxLines?: number }
    expect('finishInboxLines' in saved2).toBe(false)
  })
})

describe('countInboxLines（台账计数，M3 §5.3）', () => {
  it('文件缺失/空文件 = 0；空行与纯空白行跳过；正常行数精确', () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-inbox-'))
    dirs.push(folder)
    expect(countInboxLines(folder)).toBe(0)
    writeFileSync(join(folder, 'inbox.jsonl'), '')
    expect(countInboxLines(folder)).toBe(0)
    writeFileSync(join(folder, 'inbox.jsonl'), '{"a":1}\n\n{"b":2}\n   \n{"c":3}\n')
    expect(countInboxLines(folder)).toBe(3)
  })
})

describe('台账增量触发（仅助手目录，M3 §5.3 双触发）', () => {
  it('索引未超限 + inbox ≥100 条 + 从未反思 → 派助手版任务书（inbox 尾行），记 startInboxLines', async () => {
    const folder = folderWith({ indexTokens: 3_000, inboxLines: 120 })
    const tasks = fakeTasks()
    createAutoReflect({ folder, tasks, isAssistant: true })()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
    const brief = tasks.dispatch.mock.calls[0]![0] as string
    expect(brief).toContain(ASSISTANT_REFLECT_TASK_BOOK)
    expect(brief).not.toContain(REFLECT_TASK_BOOK)
    expect(brief).toMatch(
      /触发原因[：:]个人助手台账增量（inbox\.jsonl 第 1 行起，新增 120 条，共 120 条）/,
    )
    const marks = readReflectMarks(folder)
    expect(marks.startInboxLines).toBe(120)
    expect(marks.inboxBaseline).toBe(120) // 未收尾：基准 = startInboxLines
  })

  it('增量起点来自 finishInboxLines（不被本次写入的 startInboxLines 污染）：上次未收尾仍从上次 finish+1 起，有 finish 从 finish+1 起', async () => {
    // 场景 A：上次 120 条时中断（无 finishInboxLines），如今涨到 220 条再派 → 起点仍为第 1 行（全量补扫）
    const retry = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 3_000,
        inboxLines: 220,
        reflect: { startSize: 3_000, startInboxLines: 120, lastStart: hoursAgo(48) },
      }),
      tasks: retry,
      isAssistant: true,
    })()
    await settle()
    expect(retry.dispatch).toHaveBeenCalledTimes(1)
    expect(retry.dispatch.mock.calls[0]![0] as string).toContain(
      'inbox.jsonl 第 1 行起，新增 100 条，共 220 条',
    )

    // 场景 B：上次正常收尾在 160 行，如今涨到 270 条 → 起点第 161 行起
    const next = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 3_000,
        inboxLines: 270,
        reflect: {
          startSize: 3_000,
          finishSize: 3_000,
          startInboxLines: 150,
          finishInboxLines: 160,
          lastStart: hoursAgo(48),
          lastFinish: hoursAgo(47),
        },
      }),
      tasks: next,
      isAssistant: true,
    })()
    await settle()
    expect(next.dispatch).toHaveBeenCalledTimes(1)
    expect(next.dispatch.mock.calls[0]![0] as string).toContain(
      'inbox.jsonl 第 161 行起，新增 110 条，共 270 条',
    )
  })

  it('冷却期拦截：新增满 100 条但距上次反思 <24h → 不派', async () => {
    const tasks = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 3_000,
        inboxLines: 120,
        reflect: { startSize: 3_000, startInboxLines: 0, lastStart: hoursAgo(1) },
      }),
      tasks,
      isAssistant: true,
    })()
    await settle()
    expect(tasks.calls).toEqual([])
  })

  it('增量不足拦截：从未反思（≥24h）但新增 99 条 → 不派', async () => {
    const tasks = fakeTasks()
    createAutoReflect({
      folder: folderWith({ indexTokens: 3_000, inboxLines: 99 }),
      tasks,
      isAssistant: true,
    })()
    await settle()
    expect(tasks.calls).toEqual([])
  })

  it('防循环（上次未收尾）：过了 24h 台账仍停在 startInboxLines → 不重派；再涨 100 条才派', async () => {
    const stuck = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 3_000,
        inboxLines: 120,
        reflect: { startSize: 3_000, startInboxLines: 120, lastStart: hoursAgo(48) },
      }),
      tasks: stuck,
      isAssistant: true,
    })()
    await settle()
    expect(stuck.calls).toEqual([])
    const grew = fakeTasks()
    createAutoReflect({
      folder: folderWith({
        indexTokens: 3_000,
        inboxLines: 220,
        reflect: { startSize: 3_000, startInboxLines: 120, lastStart: hoursAgo(48) },
      }),
      tasks: grew,
      isAssistant: true,
    })()
    await settle()
    expect(grew.dispatch).toHaveBeenCalledTimes(1)
  })

  it('防循环（正常收尾）：inboxBaseline 走 finishInboxLines', () => {
    const marks = readReflectMarks(
      folderWith({
        indexTokens: 3_000,
        inboxLines: 200,
        reflect: {
          startSize: 3_000,
          finishSize: 3_000,
          startInboxLines: 100,
          finishInboxLines: 160,
          lastStart: hoursAgo(48),
          lastFinish: hoursAgo(47),
        },
      }),
    )
    expect(marks.inboxBaseline).toBe(160)
    // lastReflectAt 取 start/finish 晚者（47h 前），在 [48h, 46h] 区间内
    expect(marks.lastReflectAt).toBeGreaterThan(Date.now() - 48 * 3_600_000)
    expect(marks.lastReflectAt).toBeLessThan(Date.now() - 46 * 3_600_000)
  })

  it('索引优先与双记账：同时超限 → 走 index 分支，同样记 startInboxLines（压完不立刻再派）', async () => {
    const folder = folderWith({ indexTokens: 12_500, inboxLines: 120 })
    const tasks = fakeTasks()
    createAutoReflect({ folder, tasks, isAssistant: true })()
    await settle()
    expect(tasks.dispatch).toHaveBeenCalledTimes(1)
    const brief = tasks.dispatch.mock.calls[0]![0] as string
    expect(brief).toMatch(/触发原因[：:]动态记忆索引超限/)
    expect(brief).toContain('盘点事与人可跳过') // 助手目录的 index 尾行措辞
    expect(readReflectMarks(folder).startInboxLines).toBe(120)
  })

  it('编码目录隔离：isAssistant 缺省（false）即使 200 行 inbox 也不触发台账；索引超限时派代码仓版且不记 inbox 字段', async () => {
    const small = fakeTasks()
    createAutoReflect({
      folder: folderWith({ indexTokens: 3_000, inboxLines: 200 }),
      tasks: small,
    })()
    await settle()
    expect(small.calls).toEqual([]) // 不读 inbox.jsonl：台账零触发
    const big = folderWith({ indexTokens: 12_500, inboxLines: 200 })
    const bigTasks = fakeTasks()
    createAutoReflect({ folder: big, tasks: bigTasks })()
    await settle()
    expect(bigTasks.dispatch).toHaveBeenCalledTimes(1)
    const brief = bigTasks.dispatch.mock.calls[0]![0] as string
    expect(brief).toContain(REFLECT_TASK_BOOK)
    expect(readReflectMarks(big).startInboxLines).toBeNull()
    const saved = JSON.parse(readFileSync(join(big, '.simple-code', 'reflect.json'), 'utf8')) as {
      startInboxLines?: number
    }
    expect('startInboxLines' in saved).toBe(false)
  })

  it('阈值常量：100 条 / 24h（M3 §5.3 定案）', () => {
    expect(ASSISTANT_INBOX_STEP).toBe(100)
    expect(ASSISTANT_REFLECT_COOLDOWN_MS).toBe(24 * 60 * 60 * 1000)
  })
})
