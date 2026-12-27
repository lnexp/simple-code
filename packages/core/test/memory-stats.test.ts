import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  computeMemoryStats,
  dynIndexTokens,
  INDEX_LIMIT_TOKENS,
  lastReflectAt,
} from '../src/index.ts'

/** 记忆面板计数（reflect-trigger.md §3.2）：四元组必须与常驻索引同源——
 *  fixture 造出动态记忆索引（index.md 列了一部分）、作废（superseded）、
 *  双源 skill、旧 events 档（回退素材）与 reflect.json（2026-12-08 event
 *  下线后的收尾记法），断言每一元都算对 */
const root = mkdtempSync(join(tmpdir(), 'memstats-'))
const root2 = mkdtempSync(join(tmpdir(), 'memstats-newbook-'))
const globalDir = mkdtempSync(join(tmpdir(), 'memstats-global-'))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(root2, { recursive: true, force: true })
  rmSync(globalDir, { recursive: true, force: true })
})

const note = (name: string, extra = ''): void => {
  mkdirSync(join(root, '.simple-code', 'notes'), { recursive: true })
  writeFileSync(
    join(root, '.simple-code', 'notes', `${name}.md`),
    `---\nname: ${name}\ndescription: d\ncreated: 2026-01-01 00:00:00\n${extra}---\n\n# ${name}\n`,
  )
}

// 27 条普通 note：1 条作废、26 条 active，常驻按共享预算选择
note('gone', 'status: superseded\nby: keeper\n')
note('keeper')
for (let i = 1; i <= 25; i++) note(`n${String(i).padStart(2, '0')}`)

// lessons 3 条（无 front matter 要求，文件数即可）
mkdirSync(join(root, '.simple-code', 'lessons'), { recursive: true })
for (const n of ['l1', 'l2', 'l3'])
  writeFileSync(join(root, '.simple-code', 'lessons', `${n}.md`), '# x\n')

// 新旧位置的相同 lesson 只算一次；principle/goal 独立计数。
mkdirSync(join(root, '.simple-code', 'notes', 'lesson'), { recursive: true })
writeFileSync(join(root, '.simple-code', 'notes', 'lesson', 'l1.md'), '# x\n')
for (const type of ['principle', 'goal']) {
  const dir = join(root, '.simple-code', 'notes', type)
  mkdirSync(dir, { recursive: true })
  const sections =
    type === 'principle'
      ? ['判断', '适用边界', '依据']
      : ['这件事是什么', '目标', '当前范围与边界', '怎样算达到目标']
  writeFileSync(
    join(dir, 'active.md'),
    `---\nstatus: active\n${type === 'goal' ? 'current: true\n' : ''}---\n${sections.map((s) => `## ${s}\nx`).join('\n')}`,
  )
  writeFileSync(join(dir, 'gone.md'), '---\nstatus: superseded\n---\n')
}

// wiki：w1 在索引（可见）、w2 漏列（收起）、w3 作废
{
  const dir = join(root, '.simple-code', 'notes', 'wiki')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'w1.md'), '---\nname: w1\ntype: wiki\ndescription: 翻页\n---\n')
  writeFileSync(join(dir, 'w2.md'), '---\nname: w2\ntype: wiki\ndescription: 漏列\n---\n')
  writeFileSync(join(dir, 'w3.md'), '---\nname: w3\ntype: wiki\nstatus: superseded\n---\n')
}

// 动态记忆索引（2026-12-08 起「可见」的唯一口径）：keeper+n01..n10、三条
// lesson、各一条 goal/principle、w1 列着；n11..n25 与 w2 没列
{
  const lines = [
    '# 索引',
    '## goal 目录',
    '- active — 拍板过的事',
    '## 原则目录',
    '- active — 有依据的判断',
    '## 教训',
    '- l1 — 症状一',
    '- l2 — 症状二',
    '- l3 — 症状三',
    '## note 索引',
    '- keeper — d',
    ...Array.from({ length: 10 }, (_, i) => `- n${String(i + 1).padStart(2, '0')} — d`),
    '## skill 清单',
    '## wiki 目录',
    '- w1 — 翻页',
  ]
  writeFileSync(join(root, '.simple-code', 'index.md'), `${lines.join('\n')}\n`)
}

// events：一条普通、一条 memory-reflect 收尾——2026-12-08 event 下线后旧档
// 只读保留，这份夹具只喂「无 lastFinish 时的回退」用例
mkdirSync(join(root, '.simple-code', 'events'), { recursive: true })
writeFileSync(
  join(root, '.simple-code', 'events', 'some-battle.md'),
  '---\nname: some-battle\ndescription: x\ncreated: 2026-01-01 00:00:00\n---\n',
)
writeFileSync(
  join(root, '.simple-code', 'events', 'memory-reflect-recall-review.md'),
  '---\nname: memory-reflect-recall-review\ndescription: x\ncreated: 2026-10-22 08:00:00\n---\n',
)

// reflect.json：root 这份只有 lastStart——派出不算完成，必须走旧档回退；
// root2 带 lastFinish/lastTheme，走新记法
mkdirSync(join(root2, '.simple-code'), { recursive: true })
writeFileSync(
  join(root, '.simple-code', 'reflect.json'),
  `${JSON.stringify({ lastStart: '2026-12-07 09:00:00' }, null, 2)}\n`,
)
writeFileSync(
  join(root2, '.simple-code', 'reflect.json'),
  `${JSON.stringify(
    {
      lastStart: '2026-12-08 10:00:00',
      lastFinish: '2026-12-08 11:30:00',
      lastTheme: 'historypage',
    },
    null,
    2,
  )}\n`,
)

// skill 双源 + summary 嵌套目录
mkdirSync(join(root, '.simple-code', 'skills', 'alpha'), { recursive: true })
writeFileSync(join(root, '.simple-code', 'skills', 'alpha', 'SKILL.md'), '# alpha\n')
mkdirSync(join(globalDir, 'skills', 'beta'), { recursive: true })
writeFileSync(join(globalDir, 'skills', 'beta', 'SKILL.md'), '# beta\n')
for (const d of ['000', '001'])
  mkdirSync(join(root, '.simple-code', 'memory', 'summaries', d), { recursive: true })
writeFileSync(join(root, '.simple-code', 'memory', 'summaries', '000', 'a.md'), 'x')
writeFileSync(join(root, '.simple-code', 'memory', 'summaries', '000', 'b.md'), 'x')
writeFileSync(join(root, '.simple-code', 'memory', 'summaries', '001', 'c.md'), 'x')

describe('computeMemoryStats', () => {
  it('note 只计普通记录，四类型互不重复、可见性 = 名字在动态记忆索引整词在场', () => {
    const s = computeMemoryStats(root, globalDir)
    expect(s.notes.total).toBe(27)
    expect(s.notes.superseded).toBe(1)
    expect(s.notes.visible).toBe(11) // keeper + n01..n10 列着；n11..n25 没列
    expect(s.notes.hidden).toBe(15)
    expect(s.lessons).toEqual({ total: 3, visible: 3, hidden: 0, superseded: 0 })
    expect(s.principles).toEqual({ total: 2, visible: 1, hidden: 0, superseded: 1 })
    expect(s.goals).toEqual({ total: 2, visible: 1, hidden: 0, superseded: 1 })
    expect(s.notes.total + s.lessons.total + s.principles.total + s.goals.total).toBe(34)
  })

  it('wiki 单独计数：可见 = 索引 wiki 目录节列着的现行词条', () => {
    const s = computeMemoryStats(root, globalDir)
    expect(s.wikis).toEqual({ total: 3, visible: 1, hidden: 1, superseded: 1 })
    expect(s.notes.total).toBe(27) // 词条不混进普通记录
  })

  it('上次反思（新记法，2026-12-08）：reflect.json 的 lastFinish/lastTheme', () => {
    const s = computeMemoryStats(root2, globalDir)
    expect(s.lastReflect).toEqual({ date: '2026-12-08', theme: 'historypage' })
    expect(lastReflectAt(root2)).toBe(new Date(2026, 11, 8, 11, 30, 0).getTime())
  })

  it('回退：reflect.json 没有 lastFinish 时扫旧 events 档；lastStart（只记派出）不顶用', () => {
    const s = computeMemoryStats(root, globalDir)
    expect(s.lastReflect).toEqual({ date: '2026-10-22', theme: 'recall-review' })
    expect(lastReflectAt(root)).toBe(new Date(2026, 9, 22, 8, 0, 0).getTime())
    expect(lastReflectAt(globalDir)).toBeNull()
  })

  it('event 统计已撤（2026-12-08 下线）：结果不再带 events 字段', () => {
    const s = computeMemoryStats(root, globalDir)
    expect(s).not.toHaveProperty('events')
  })

  it('skill 双源合计、summary 递归计数', () => {
    const s = computeMemoryStats(root, globalDir)
    expect(s.skills).toBe(2)
    expect(s.summaries).toBe(3)
  })

  it('索引水位与自动反思门槛同源：indexTokens = dynIndexTokens、上限 = INDEX_LIMIT_TOKENS', () => {
    const s = computeMemoryStats(root, globalDir)
    // 夹具 index.md 有内容：先证明不是两边都为 0 的巧合相等
    expect(dynIndexTokens(root)).toBeGreaterThan(0)
    expect(s.indexTokens).toBe(dynIndexTokens(root))
    expect(s.indexLimit).toBe(INDEX_LIMIT_TOKENS)
  })

  it('无 index.md（空库）：indexTokens 为 0，与门槛口径一致（缺失不触发）', () => {
    const s = computeMemoryStats(root2, globalDir)
    expect(s.indexTokens).toBe(0)
  })
})
