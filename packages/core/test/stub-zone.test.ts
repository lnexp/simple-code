import { describe, expect, it } from 'vitest'
import type { LiveMessage, Summary } from '../src/loop/assemble.ts'
import { activateBeyondFloor } from '../src/loop/summarize.ts'

/**
 * 摘要进场判据（2026-12-12 起为二级递进）：保底区（floorStart 起）之外的
 * 段，ready 摘要**立即进场**。原来的存根缓冲带（保底上方 stubSteps 个 step
 * 与 stubTokens 先到先停）已取消——12-12 实测模型回读被卸原文的频率近 0，
 * 缓冲带多留的存根纯属白占窗口。只有摘要还没就绪的段才暂留存根，等
 * uncovered 催 kick 出自己的 L0。
 */
const msg = (turnId: number, stepId: number): LiveMessage => ({
  message: { role: 'assistant', parts: [{ type: 'text', text: `s${stepId}` }] },
  turnId,
  stepId,
})
const summary = (id: number, coversFrom: number, coversTo: number): Summary => ({
  id,
  level: 0,
  coversFrom,
  coversTo,
  name: '',
  text: 'x',
  status: 'ready',
  inContext: false,
  supersededBy: null,
  head: null,
  archivePath: null,
  owner: null,
})

describe('保底区外立即进场（无缓冲带）', () => {
  // 夹具：一个大 turn（turn 1，step 1..6，像一次连跑六条命令）+ 当前 turn 的
  // 最后一条在保底区。保底只圈 step 7 → step 1..6 全在保底区外
  const live = [1, 2, 3, 4, 5, 6].map((s) => msg(1, s)).concat([msg(2, 7)])
  const floorStart = live.length - 1

  const run = () => {
    const activated: number[] = []
    activateBeyondFloor({
      live,
      floorStart,
      summaries: () => [summary(1, 1, 3), summary(2, 4, 6)],
      activateSummary: (stepId) => {
        activated.push(stepId)
        return true
      },
    })
    return activated
  }

  it('保底区外的段全部进场——ready 了就不等（缓冲带取消后的新行为）', () => {
    // 旧机制（stubSteps=3）下只有摘要 1 进场、摘要 2 被缓冲带挡住；现在
    // 两段都出保底线，全部立即进场
    expect(run()).toEqual([1, 4])
  })

  it('对照组：live 全在保底区（floorStart=0）时一条都不进', () => {
    const activated: number[] = []
    activateBeyondFloor({
      live,
      floorStart: 0,
      summaries: () => [summary(1, 1, 3)],
      activateSummary: (stepId) => {
        activated.push(stepId)
        return true
      },
    })
    expect(activated).toEqual([])
  })

  it('跨保底线的段不进——半原文半摘要没有意义，等整段老化出界', () => {
    // 段内 step 10 在保底区外、step 11 在保底区内 → 整段不动
    const crossing = [msg(5, 10), msg(6, 11)]
    const activated: number[] = []
    activateBeyondFloor({
      live: crossing,
      floorStart: 1,
      summaries: () => [summary(1, 10, 11)],
      activateSummary: (stepId) => {
        activated.push(stepId)
        return true
      },
    })
    expect(activated).toEqual([])
  })

  it('与在场摘要重叠的段即使区外有 live 也不进（压缩点中途新合并的父行）', () => {
    // 2026-12-23 真机：applyPendingMerges 跑完后后台合并才写入 L2 64849
    // （盖住刚进场的 L1 64845 和后面还有 live 的段），同一个压缩点的
    // activateByZone 把它翻进场 → 父子同时在 context；下次 reload 的
    // repairAppliedChains 把子行翻出 → 非压缩点前缀断裂。
    const withTail = [1, 2, 3, 4, 5].map((s) => msg(1, s))
    const childActive = { ...summary(1, 1, 3), level: 1, inContext: true }
    const parentReady = { ...summary(2, 1, 4), level: 2 }
    const activated: number[] = []
    activateBeyondFloor({
      live: withTail,
      floorStart: 4, // step 5 在保底区，1..4 在区外
      summaries: () => [childActive, parentReady],
      activateSummary: (stepId) => {
        activated.push(stepId)
        return true
      },
    })
    expect(activated).toEqual([])
  })

  it('只读一次 summaries——链根筛选复用开头那份结果', () => {
    let reads = 0
    activateBeyondFloor({
      live,
      floorStart,
      summaries: () => {
        reads++
        return [summary(1, 1, 3), summary(2, 4, 6)]
      },
      activateSummary: () => true,
    })
    expect(reads).toBe(1)
  })
})

describe('孤儿段进场：段内无 live、摘要不在场（2026-09-28 真库 409 步空洞）', () => {
  // 真库形状：step 1..3 的原文早已卸载（live 里没有），摘要 ready 却 in_context=0
  // ——被旧机制撤了场。live 只剩 step 10、11
  const live = [msg(5, 10), msg(6, 11)]
  const run = (summaries: Summary[], floorStart = live.length - 1) => {
    const activated: number[] = []
    activateBeyondFloor({
      live,
      floorStart,
      summaries: () => summaries,
      activateSummary: (stepId) => {
        activated.push(stepId)
        return true
      },
    })
    return activated
  }

  it('孤儿段的摘要进场——哪怕保底区外一条 live 都没有', () => {
    expect(run([summary(1, 1, 3)])).toEqual([1])
  })

  it('与在场摘要重叠的不进（不重复顶替同一段）', () => {
    const inCtx = { ...summary(9, 2, 5), inContext: true }
    expect(run([summary(1, 1, 3), inCtx])).toEqual([])
  })

  it('停车行不进场：孤儿段与保底区外都不激活（碎片兜底第二层）', () => {
    const parked = { ...summary(1, 1, 3), parked: true }
    expect(run([parked])).toEqual([])
    const parkedLive = { ...summary(2, 10, 11), parked: true }
    expect(run([parkedLive], 2)).toEqual([])
    expect(run([summary(2, 10, 11)], 2)).toEqual([10])
  })

  it('同段 L1 与未合并 L0 并存：先进 L1，L0 随之判重叠', () => {
    const l1 = { ...summary(2, 1, 6), level: 1 }
    expect(run([summary(1, 1, 3), l1])).toEqual([1]) // 只进了一条（L1，coversFrom 1）
  })

  it('段内还有 live 的不走孤儿通道（仍按保底线位置判）', () => {
    // step 10、11 都在保底区内（floorStart=0）→ 不进
    expect(run([summary(1, 10, 10)], 0)).toEqual([])
  })
})

describe('稀疏 step 号：链根区间按区间判，不逐号展开（task-trunk 每段跳 50000）', () => {
  // 两条链根各跨十亿号：逐号展开要建十亿条的 Set（必然超时/爆内存）；按区间
  // 判只比几次。live 有一条落在缝里没被盖住 → kick；都盖住 → 不 kick（对照组）
  const run = (gapStep: number) => {
    let kicked = 0
    activateBeyondFloor({
      live: [msg(1, 5), msg(2, gapStep), msg(3, 3_000_000_000)],
      floorStart: 2,
      summaries: () => [
        { ...summary(1, 1, 1_000_000_000), inContext: true },
        { ...summary(2, 2_000_000_000, 2_999_999_999), inContext: true },
      ],
      activateSummary: () => false,
      kick: () => kicked++,
    })
    return kicked
  }

  it('缝里的 step 没被盖住 → kick 一次', () => {
    expect(run(1_500_000_000)).toBe(1)
  })

  it('都在区间内 → 不 kick（对照组）', () => {
    expect(run(2_500_000_000)).toBe(0)
  })
})
