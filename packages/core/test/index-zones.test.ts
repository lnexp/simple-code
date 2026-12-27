import { describe, expect, it } from 'vitest'
import type { Summary } from '../src/loop/assemble.ts'
import { indexQuota, selectHotWithBodies, selectWarmProtected } from '../src/loop/index-zones.ts'

const summary = (
  over: Partial<Summary> & Pick<Summary, 'id' | 'coversFrom' | 'coversTo'>,
): Summary => ({
  owner: null,
  level: 0,
  name: '',
  text: `摘要 ${over.id}`,
  status: 'ready',
  inContext: true,
  supersededBy: null,
  head: null,
  archivePath: null,
  ...over,
})

/** n 条已生效 L0，covers 依次 1..n */
const many = (n: number): Summary[] =>
  Array.from({ length: n }, (_, i) => summary({ id: i + 1, coversFrom: i + 1, coversTo: i + 1 }))

describe('索引区预算与热温保护区', () => {
  it('indexQuota：比例与绝对下限取大，再除以估算系数', () => {
    expect(indexQuota(238_000, { indexRatio: 0.05, indexMinTokens: 6_000 })).toBeCloseTo(11900)
    expect(indexQuota(100_000, { indexRatio: 0.05, indexMinTokens: 6_000 })).toBe(6_000)
    expect(indexQuota(238_000, { indexRatio: 0.05, indexMinTokens: 6_000 }, 2)).toBeCloseTo(5950)
  })

  it('热区固定最新 hotLeaves 条，只载入热区叶子正文', () => {
    const rows = many(6)
    const loaded: number[][] = []
    const bodies = new Map(rows.map((s) => [s.id, `## 正文 ${s.id}`]))
    const out = selectHotWithBodies(rows, { hotLeaves: 2, hotTokens: 1_000_000 }, (candidates) => {
      loaded.push(candidates.map((s) => s.id))
      return new Map(
        candidates.flatMap((s) => (bodies.has(s.id) ? [[s.id, bodies.get(s.id)!]] : [])),
      )
    })
    expect([...out.hot].sort((a, b) => a - b)).toEqual([5, 6])
    expect([...out.bodies.keys()].sort((a, b) => a - b)).toEqual([5, 6])
    // 只读热区候选的文件，不碰温区
    expect(loaded).toEqual([[5, 6]])
  })

  it('热区 token 阈值收缩后，被挤出的正文不进 bodies（不会误挂温区）', () => {
    const rows = many(4)
    const bodies = new Map(rows.map((s) => [s.id, `## 正文 ${s.id}`]))
    const out = selectHotWithBodies(
      rows,
      { hotLeaves: 4, hotTokens: 1 },
      (candidates) => new Map(candidates.map((s) => [s.id, bodies.get(s.id)!])),
    )
    expect(out.hot.size).toBe(0)
    expect(out.bodies.size).toBe(0)
  })

  it('温区保护最新 warmLeaves 条（排除热区），token 阈值可提前截断', () => {
    const rows = many(7)
    const hot = new Set([7])
    expect([...selectWarmProtected(rows, hot, { warmLeaves: 2 })].sort((a, b) => a - b)).toEqual([
      5, 6,
    ])
    expect(selectWarmProtected(rows, hot, { warmLeaves: 0 }).size).toBe(0)
    expect(selectWarmProtected(rows, hot, { warmLeaves: 3, warmTokens: 1 }).size).toBe(0)
    // 热区里的行不会被重复选进温区
    expect(selectWarmProtected(rows, hot, { warmLeaves: 10 }).has(7)).toBe(false)
  })
})
