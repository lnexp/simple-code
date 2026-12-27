import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { Summary } from '../src/loop/assemble.ts'
import {
  buildMergeRequest,
  buildSummaryRequest,
  indexMembers,
  pickFragmentGroup,
  pickLayerFragmentGroup,
  pickMergeGroup,
  pickParkCandidate,
  pickStrandedL0Group,
  renderMergeInput,
} from '../src/loop/summarize.ts'
import { MEMORY_RELATIVE, openStore, type Store } from '../src/session/store.ts'
import { createTask, scopeOf } from '../src/session/task.ts'

/**
 * 3b-2 的两段式验收之一：**纯逻辑**（挑合并组、渲染、请求）和 **store 层**
 * （合并落库、生效、崩溃修复）。端到端在 merge-e2e.test.ts。
 *
 * 每条都对应提案 §5.4 的验收项，对照着看。
 */

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const workspace = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sc-merge-'))
  dirs.push(dir)
  return dir
}

describe('挑合并组', () => {
  const s = (over: Partial<Summary> = {}): Summary => ({
    owner: over.owner ?? null,
    id: over.id ?? 1,
    level: over.level ?? 0,
    name: over.name ?? '',
    coversFrom: over.coversFrom ?? 1,
    coversTo: over.coversTo ?? 1,
    text: over.text ?? '某轮做了什么',
    status: over.status ?? 'ready',
    inContext: over.inContext ?? true,
    supersededBy: over.supersededBy ?? null,
    head: over.head ?? null,
    archivePath: over.archivePath ?? null,
    ...(over.parked === true ? { parked: true } : {}),
  })

  it('同层攒够 mergeFactor 条、连续、都生效 → 返回这组', () => {
    const group = pickMergeGroup(
      [
        s({ id: 1, coversFrom: 1, coversTo: 1 }),
        s({ id: 2, coversFrom: 2, coversTo: 2 }),
        s({ id: 3, coversFrom: 3, coversTo: 3 }),
      ],
      3,
    )
    expect(group?.members.map((m) => m.id)).toEqual([1, 2, 3])
    expect(group?.level).toBe(0)
  })

  it('**差一条都不合**——攒够才合是缓存语义，不是空间语义', () => {
    expect(pickMergeGroup([s({ id: 1 }), s({ id: 2 })], 3)).toBeNull()
  })

  it('**连续 5 条、扇出 2 → 只吃最老的 2 条**，不是把整段吞掉', () => {
    // 原来是 `run.slice()`，整段全吃：真库里 25 条连续 L0 被一次合成一行
    // 关键词，25 份写好的叶子描述一次性从 context 里消失。**积压越多吞得
    // 越狠**，方向正好反了——后台摘要攒了多少，跟扇出该是多少没有关系。
    //
    // 现在合并由「索引区超配额」触发（`mergeWhileDue`），一次合不完就再合
    // 一轮，所以扇出可以是个常数
    const five = [1, 2, 3, 4, 5].map((i) => s({ id: i, coversFrom: i, coversTo: i }))
    expect(pickMergeGroup(five, 2)?.members.map((m) => m.id)).toEqual([1, 2])
    // 前提：这 5 条确实是连续可合的一段，不然上面测的是「只有 2 条能合」
    expect(pickMergeGroup(five, 5)?.members.map((m) => m.id)).toEqual([1, 2, 3, 4, 5])
  })

  it('**covers 有洞不合**——洞里的 turn 会被 L1 吞掉，历史凭空消失', () => {
    // 1、2、4：中间缺 3。这种状态正常流程到不了（卸载从最老开始、生效的
    // L0 是前缀），但实现不能默默依赖它——校验断了就不合这批
    const group = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 4, coversFrom: 4, coversTo: 4 }),
    ]
    expect(pickMergeGroup(group, 3)).toBeNull()
  })

  it('洞后面那段要是自己攒够了，合后面那段', () => {
    const group = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, coversFrom: 4, coversTo: 4 }),
      s({ id: 5, coversFrom: 5, coversTo: 5 }),
    ]
    // 1 和 3 之间有洞（缺 2），但 3-4-5 连续且够 3 条
    expect(pickMergeGroup(group, 3)?.members.map((m) => m.id)).toEqual([3, 4, 5])
  })

  it('**纯死缝可跨**：fork 预留尾巴零内容零摘要 → 跨缝成组', () => {
    // task-v3：对话 fork 时跳过整段预留号段，任务关闭后没用完的尾巴
    // 谁也不会再写——不跨的话每 fork 一次索引地板永久抬一行
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 1, coversFrom: 100, coversTo: 200 }),
        s({ id: 2, level: 1, coversFrom: 50100, coversTo: 50200 }),
      ],
      2,
      // 缝 (200, 50100) 里零消息零外主 steps
      () => false,
    )
    expect(group?.members.map((m) => m.id)).toEqual([1, 2])
  })

  it('**缝里有摘要不跨**：缝内被别的行罩着的历史会被新节点吞掉', () => {
    // 场景：缝里躺着别的层/别的链的摘要（它罩的消息行可能已被
    // applyPendingMerges 整删，只查消息会误判成空缝）——跨过去后新节点
    // 的 covers 罩住它，coversActive 把它收掉，它的内容没进新节点的 text
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 0, coversFrom: 100, coversTo: 200 }),
        s({ id: 9, level: 1, coversFrom: 300, coversTo: 400 }),
        s({ id: 2, level: 0, coversFrom: 500, coversTo: 600 }),
        s({ id: 3, level: 0, coversFrom: 700, coversTo: 800 }),
      ],
      2,
      () => false,
    )
    // L0 层 1 和 2 之间的缝 (200, 500) 里有 id 9 的 covers [300,400] →
    // 不可跨。1 凑不够两条，从 2 重新数：2、3 相邻成组
    expect(group?.members.map((m) => m.id)).toEqual([2, 3])
  })

  it('**罩着缝两侧的上层节点放行**：它跟缝相交但不会被新节点罩住（2026-09-25 索引区悬空根因）', () => {
    // 真库现场：L2 大节点（covers 1–663613）罩住老区所有 fork 空缝——
    // 按旧判据「缝里有任何行」全判不可跨，金字塔永久碎着。它一端伸出
    // 合并组跨度外（coversFrom=50 < 首成员 100），新节点罩不住它 → 放行
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 1, coversFrom: 100, coversTo: 200 }),
        s({ id: 9, level: 2, coversFrom: 50, coversTo: 60000 }),
        s({ id: 2, level: 1, coversFrom: 50100, coversTo: 50200 }),
      ],
      2,
      () => false,
    )
    expect(group?.members.map((m) => m.id)).toEqual([1, 2])
  })

  it('**跨缝的行完整落在合并组跨度内 → 仍拒**：新节点会整个罩住它', () => {
    // 行 [150, 50150] 跟缝 (200, 50100) 相交、跨过缝两侧，但首尾都落在
    // 合并组跨度 [100, 50200] 里——新节点会罩住它，收掉它的历史。放行
    // 上层节点的口径收窄到这里为止，不是放开「跨过缝就算罩不住」
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 1, coversFrom: 100, coversTo: 200 }),
        s({ id: 9, level: 2, coversFrom: 150, coversTo: 50150 }),
        s({ id: 2, level: 1, coversFrom: 50100, coversTo: 50200 }),
      ],
      2,
      () => false,
    )
    expect(group).toBeNull()
  })

  it('**缝里有消息或活任务 steps 不跨**（谓词为真 = 有内容痕迹）', () => {
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 1, coversFrom: 100, coversTo: 200 }),
        s({ id: 2, level: 1, coversFrom: 50100, coversTo: 50200 }),
      ],
      2,
      () => true,
    )
    expect(group).toBeNull()
  })

  it('store.gapHasContent：可见消息、活任务 steps、纯死缝三种口径', async () => {
    const dir = await workspace()
    const main = openStore(dir)
    main.save([{ role: 'user', parts: [{ type: 'text', text: '主干' }] }])
    const step = main.withTurns(main.load())[0]?.stepId ?? 0
    // 可见消息：盖着消息的 step 两侧 → true
    expect(main.gapHasContent(step - 1, step + 1)).toBe(true)
    // 纯死缝：远离一切内容的号段 → false
    expect(main.gapHasContent(500000, 600000)).toBe(false)

    // 活任务：fork 出的任务在预留段里写 step（对话视角看不见消息，
    // 但 steps 行在库里）→ 对话的 gapHasContent 必须报 true
    const m = createTask(dir, '跨缝保险')
    const task = openStore(dir, { task: scopeOf(m) })
    task.save([{ role: 'user', parts: [{ type: 'text', text: '任务里干活' }] }])
    const taskStep = task.withTurns(task.load())[0]?.stepId ?? 0
    expect(taskStep).toBeGreaterThan(0)
    expect(main.gapHasContent(taskStep - 1, taskStep + 1)).toBe(true)
    main.close()
    task.close()
  })

  it('没生效的、没 ready 的、已被合并过的不算数', () => {
    expect(
      pickMergeGroup(
        [
          s({ id: 1, coversFrom: 1, inContext: false }),
          s({ id: 2, coversFrom: 2, status: 'pending' }),
          s({ id: 3, coversFrom: 3, supersededBy: 99 }),
        ],
        3,
      ),
    ).toBeNull()
  })

  it('**没生效的上层行，子树里有生效的就算在场**（级联）；子树全没生效不算', () => {
    // L2(30) ← L1(20) ← L0(1) 在场：30 未生效也代表 context。
    // L2(32) ← L0(3) 都不在场：32 不算，凑 3 条时不能把它当成员
    const rows = [
      s({ id: 1, coversFrom: 1, coversTo: 1, supersededBy: 20 }),
      s({ id: 3, coversFrom: 3, coversTo: 3, supersededBy: 32, inContext: false }),
      s({ id: 20, level: 1, coversFrom: 1, coversTo: 1, supersededBy: 30, inContext: false }),
      s({ id: 30, level: 2, coversFrom: 1, coversTo: 1, inContext: false }),
      s({ id: 31, level: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 32, level: 2, coversFrom: 3, coversTo: 3, inContext: false }),
    ]
    expect(pickMergeGroup(rows, 2)?.members.map((m) => m.id)).toEqual([30, 31])
    expect(pickMergeGroup(rows, 3)).toBeNull()
  })

  it('两万条历史摘要也不卡（2026-10-31：4554 行真库每步 35–105ms，逐行线性查找）', () => {
    // 每个 step 存盘后都要跑一遍（kickSummary → mergeWhileDue → indexMembers），
    // 占的是扩展宿主主线程。合成金字塔：L0×20000 → L1×2000 → L2×200 全已合走，
    // 最后 10 条 L0 在场。改前同机 0.7–0.8s，改后约 7ms
    const gone = (id: number, level: number, from: number, width: number, up: number | null) =>
      s({
        id,
        level,
        coversFrom: from,
        coversTo: from + width - 1,
        inContext: false,
        supersededBy: up,
      })
    const rows: Summary[] = []
    for (let i = 0; i < 200; i++) rows.push(gone(100_000 + i, 2, i * 100 + 1, 100, null))
    for (let i = 0; i < 2000; i++)
      rows.push(gone(50_000 + i, 1, i * 10 + 1, 10, 100_000 + Math.floor(i / 10)))
    for (let i = 0; i < 20_000; i++)
      rows.push(gone(i + 1, 0, i + 1, 1, 50_000 + Math.floor(i / 10)))
    const live = Array.from({ length: 10 }, (_, i) => 200_000 + i)
    for (const [i, id] of live.entries())
      rows.push(s({ id, coversFrom: 20_001 + i, coversTo: 20_001 + i }))
    const t = performance.now()
    const group = pickMergeGroup(rows, 10)
    expect(performance.now() - t).toBeLessThan(150)
    expect(group?.members.map((m) => m.id)).toEqual(live)
  })

  it('多层都够时从最老的层开始——低层是更新的历史，先合远的', () => {
    const group = pickMergeGroup(
      [
        s({ id: 1, level: 0, coversFrom: 1, coversTo: 1 }),
        s({ id: 2, level: 0, coversFrom: 2, coversTo: 2 }),
        s({ id: 3, level: 1, coversFrom: 10, coversTo: 19 }),
        s({ id: 4, level: 1, coversFrom: 20, coversTo: 29 }),
      ],
      2,
    )
    expect(group?.level).toBe(0)
  })
  // ---- 方案 D：同层凑不满、有节点被夹住时跨层合（2026-09-28）----
  // 时间轴一条接一条（covers 连续），层号按数组给
  const chain = (levels: number[]) =>
    levels.map((level, i) => s({ id: i + 1, level, coversFrom: i * 10 + 1, coversTo: i * 10 + 10 }))

  it('**跨层兜底**：同层都凑不满、老的被高层夹住 → 合时间轴最老的一组，层 = 成员最高层', () => {
    // 真库形状：L0 被夹在 L1、L3 之间，同层没有哪层连续满 3 条
    const group = pickMergeGroup(chain([2, 1, 0, 3, 1, 0]), 3)
    expect(group?.members.map((m) => m.id)).toEqual([1, 2, 3])
    expect(group?.level).toBe(2) // 新节点 = 3
  })

  it('**正常金字塔在攒（层级从老到新只降不升）不跨层**：刚合出的 L1 不许和下一条 L0 合', () => {
    // 不收窄的话每次都吞最老的，退化成滚雪球（方案 C）
    expect(pickMergeGroup(chain([3, 2, 2, 1, 0, 0]), 3)).toBeNull()
    expect(pickMergeGroup(chain([1, 0]), 2)).toBeNull()
  })

  it('同层能合时先同层（跨层只是兜底）', () => {
    // 有被夹住的 L0（id 1），但 L0 id 3..5 连续满 3 条——先合它们
    const group = pickMergeGroup(chain([0, 1, 0, 0, 0]), 3)
    expect(group?.members.map((m) => m.id)).toEqual([3, 4, 5])
    expect(group?.level).toBe(0)
  })

  it('跨层窗口必须含被夹住的节点：最老窗口里没有被夹者就往后挪', () => {
    // [L3 L2 L1 | L0 L1]：只有 id 4（L0，后面有 L1）被夹住。最老窗口
    // [1,2,3] 是正常金字塔头、不含被夹者——不动它；挪到 [2,3,4]
    const group = pickMergeGroup(chain([3, 2, 1, 0, 1]), 3)
    expect(group?.members.map((m) => m.id)).toEqual([2, 3, 4])
  })

  it('跨层照样不跨真断点：缝里有内容就断开', () => {
    const levels = [2, 1, 0, 3, 1, 0]
    const items = levels.map((level, i) =>
      s({ id: i + 1, level, coversFrom: i * 100 + 1, coversTo: i * 100 + 10 }),
    )
    // 所有缝都有内容 → 每条自成一段，凑不出 3 条
    expect(pickMergeGroup(items, 3, () => true)).toBeNull()
    // 缝都是死缝 → 能链
    expect(pickMergeGroup(items, 3, () => false)?.members.map((m) => m.id)).toEqual([1, 2, 3])
  })

  it('跨层不混 owner（任务私有行与对话行不同组）', () => {
    const items = chain([2, 1, 0, 3]).map((x, i) => ({ ...x, owner: i === 1 ? 'task-x' : null }))
    expect(pickMergeGroup(items, 3)).toBeNull()
  })
})

describe('碎片兜底：段内合并与孤条停车', () => {
  const s = (over: Partial<Summary> = {}): Summary => ({
    owner: over.owner ?? null,
    id: over.id ?? 1,
    level: over.level ?? 0,
    name: over.name ?? '',
    coversFrom: over.coversFrom ?? 1,
    coversTo: over.coversTo ?? 1,
    text: over.text ?? '某轮做了什么',
    status: over.status ?? 'ready',
    inContext: over.inContext ?? true,
    supersededBy: over.supersededBy ?? null,
    head: over.head ?? null,
    archivePath: over.archivePath ?? null,
    ...(over.parked === true ? { parked: true } : {}),
  })
  /** covers 差 >1 就当成有内容的缝（同一次组内相差 1 是连续） */
  const contentGap = (from: number, to: number): boolean => to - from > 1

  it('碎片段整段合：被缝切开的两段 3 条 → 合最老那段，段长 2..factor-1 全吃', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, coversFrom: 5, coversTo: 5 }),
      s({ id: 5, coversFrom: 6, coversTo: 6 }),
      s({ id: 6, coversFrom: 7, coversTo: 7 }),
    ]
    const group = pickFragmentGroup(items, 10, contentGap)
    expect(group?.members.map((m) => m.id)).toEqual([1, 2, 3])
    expect(group?.level).toBe(0)
    expect(pickParkCandidate(items, contentGap)).toBeNull()
  })

  it('按层碎片：同层被层间交错切成 2..factor-1 段 → 整段合最老那段', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, level: 2, coversFrom: 4, coversTo: 4 }),
      s({ id: 5, coversFrom: 5, coversTo: 5 }),
      s({ id: 6, coversFrom: 6, coversTo: 6 }),
    ]
    // 混层是一整条 6 连段（≥ factor=5）：混层碎片组不认它是碎片
    expect(pickFragmentGroup(items, 5, () => false)).toBeNull()
    const group = pickLayerFragmentGroup(items, 5, () => false)
    expect(group?.level).toBe(0)
    expect(group?.members.map((m) => m.id)).toEqual([1, 2, 3])
  })

  it('按层碎片：不吃保护区里的段、层内段长 ≥ factor 跳过', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, level: 2, coversFrom: 4, coversTo: 4 }),
      s({ id: 5, coversFrom: 5, coversTo: 5 }),
      s({ id: 6, coversFrom: 6, coversTo: 6 }),
    ]
    expect(
      pickLayerFragmentGroup(items, 5, () => false, {
        protectIds: new Set([1, 2, 3]),
      })?.members.map((m) => m.id),
    ).toEqual([5, 6])
    // factor=3：5..6 这条 2 段是碎片，但 1..3 满 3 条是正常组（轮不到这里）
    expect(pickLayerFragmentGroup(items.slice(0, 3), 3, () => false)).toBeNull()
  })

  it('**一个连续段不是碎片**：正常攒组不提前合、也不停车', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
    ]
    expect(pickFragmentGroup(items, 10, () => false)).toBeNull()
    expect(pickParkCandidate(items, () => false)).toBeNull()
    expect(pickMergeGroup(items, 10, () => false)).toBeNull()
    expect(pickStrandedL0Group(items, 5, () => false)).toBeNull()
  })

  it('预算内夹心老 L0：先同层收连续 ≥2 条夹心段，绝不动尾部正常攒批的 L0', () => {
    // 复刻某真库 trunk：L36 | L0×3 | L5 | L0×2 | L8 | L0×4(尾部正常攒批)
    const items = [
      s({ id: 1, level: 36, coversFrom: 1, coversTo: 10 }),
      s({ id: 2, level: 0, coversFrom: 11, coversTo: 11 }),
      s({ id: 3, level: 0, coversFrom: 12, coversTo: 12 }),
      s({ id: 4, level: 0, coversFrom: 13, coversTo: 13 }),
      s({ id: 5, level: 5, coversFrom: 14, coversTo: 20 }),
      s({ id: 6, level: 0, coversFrom: 21, coversTo: 21 }),
      s({ id: 7, level: 0, coversFrom: 22, coversTo: 22 }),
      s({ id: 8, level: 8, coversFrom: 23, coversTo: 30 }),
      s({ id: 9, level: 0, coversFrom: 31, coversTo: 31 }),
      s({ id: 10, level: 0, coversFrom: 32, coversTo: 32 }),
      s({ id: 11, level: 0, coversFrom: 33, coversTo: 33 }),
      s({ id: 12, level: 0, coversFrom: 34, coversTo: 34 }),
    ]
    // 第一段 2..4（夹在 L36 与 L5 间）被挑出，不吃尾部 9..12
    const g1 = pickStrandedL0Group(items, 5, () => false)
    expect(g1?.level).toBe(0)
    expect(g1?.members.map((m) => m.id)).toEqual([2, 3, 4])
    // 把 2..4 和 6..7 保护住时，尾部 9..12 后面没有冷节点 → 返回 null
    expect(
      pickStrandedL0Group(items, 5, () => false, { protectIds: new Set([2, 3, 4, 6, 7]) }),
    ).toBeNull()
  })

  it('预算内单条孤立夹心 L0：并入相邻冷节点；前邻有内容缝退后邻，两头有缝返回 null', () => {
    // 复刻某真库 main：L39 | L0(id=2) | L8
    const items = [
      s({ id: 1, level: 39, coversFrom: 1, coversTo: 10 }),
      s({ id: 2, level: 0, coversFrom: 20, coversTo: 22 }),
      s({ id: 3, level: 8, coversFrom: 30, coversTo: 40 }),
    ]
    // 两侧都无内容缝 → 优先并入更早的冷节点 L39
    const gPrev = pickStrandedL0Group(items, 5, () => false)
    expect(gPrev?.level).toBe(39)
    expect(gPrev?.members.map((m) => m.id)).toEqual([1, 2])
    // 前侧 (10,20) 有内容缝 → 改并入后侧 L8
    const gNext = pickStrandedL0Group(items, 5, (from, to) => from === 10 && to === 20)
    expect(gNext?.level).toBe(8)
    expect(gNext?.members.map((m) => m.id)).toEqual([2, 3])
    // 两侧都有内容缝 → 严守不跨缝，返回 null
    expect(pickStrandedL0Group(items, 5, () => true)).toBeNull()
    // 保护区内的不碰
    expect(pickStrandedL0Group(items, 5, () => false, { protectIds: new Set([2]) })).toBeNull()
  })

  it('纯死缝可跨 → 仍是一段，不触发碎片兜底', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 5, coversTo: 5 }),
    ]
    expect(pickFragmentGroup(items, 10, () => false)).toBeNull()
  })

  it('混层短段没有被夹住节点不合并：阻止旧链 + 新 L1 滚雪球', () => {
    // 12-22 某真库实测：budget 压缩后 [L5, L1]→L6→[L6, L1]→L7…
    // 从老到新只降不升是正常金字塔在攒，不能当碎片一路吞下去
    const items = [
      s({ id: 1, level: 6, coversFrom: 1, coversTo: 20 }),
      s({ id: 2, level: 1, coversFrom: 21, coversTo: 30 }),
      s({ id: 3, level: 1, coversFrom: 40, coversTo: 40 }),
    ]
    expect(pickFragmentGroup(items, 10, contentGap)).toBeNull()
    // 段内含被夹住节点（L1 后面还有更高层 L2）仍是真碎片，照常合并
    const stuck = [
      s({ id: 1, level: 102, coversFrom: 1, coversTo: 10 }),
      s({ id: 2, level: 1, coversFrom: 11, coversTo: 11 }),
      s({ id: 3, level: 2, coversFrom: 12, coversTo: 12 }),
      s({ id: 4, level: 1, coversFrom: 20, coversTo: 20 }),
    ]
    const group = pickFragmentGroup(stuck, 10, contentGap)
    expect(group?.members.map((m) => m.id)).toEqual([1, 2, 3])
  })

  it('孤条停车选最老的；段长 ≥ factor 的段不参与段内合并', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, coversFrom: 5, coversTo: 5 }),
      s({ id: 5, coversFrom: 10, coversTo: 10 }),
    ]
    // factor=3：1-3 是满 3 条的段（归正常合并/等待），4、5 是孤条碎片
    expect(pickFragmentGroup(items, 3, contentGap)).toBeNull()
    expect(pickParkCandidate(items, contentGap)?.id).toBe(4)
    // 两段都是段长 2、factor=2：正常选组会合，不归碎片兜底
    expect(pickFragmentGroup(items.slice(0, 2), 2, contentGap)).toBeNull()
  })

  it('停车行不算成员（indexMembers 排除），也不参与选组/孤条', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2, parked: true }),
      s({ id: 3, coversFrom: 5, coversTo: 5 }),
      s({ id: 4, coversFrom: 6, coversTo: 6 }),
    ]
    expect(indexMembers(items).map((x) => x.id)).toEqual([1, 3, 4])
    expect(pickFragmentGroup(items, 10, contentGap)?.members.map((m) => m.id)).toEqual([3, 4])
  })

  it('不跨 owner：同号连续但分属不同 owner 被切开，不硬合', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2, owner: 'task-x' }),
    ]
    expect(pickFragmentGroup(items, 10, () => false)).toBeNull()
    expect(pickParkCandidate(items, () => false)?.id).toBe(1)
  })

  it('停车候选按完整时间轴切段：夹在保护区旁的冷节点不算孤条', () => {
    const items = [
      s({ id: 1, coversFrom: 1, coversTo: 1 }),
      s({ id: 2, coversFrom: 2, coversTo: 2 }),
      s({ id: 3, coversFrom: 3, coversTo: 3 }),
      s({ id: 4, coversFrom: 4, coversTo: 4 }),
      s({ id: 5, coversFrom: 5, coversTo: 5 }),
    ]
    // 3、5 是保护区；4 夹在两者之间、2 与 4 之间隔保护行 3。
    // 只按 eligible=[1,2,4] 切会得到孤条 4；按完整时间轴 1..5 是一段，不该停车
    expect(pickParkCandidate(items, contentGap, { protectIds: new Set([3, 5]) })).toBeNull()
  })
})

describe('渲染与请求', () => {
  it('输入带 step 范围和归档路径——上层节点要记住原文去哪找', () => {
    const text = renderMergeInput([
      {
        id: 1,
        owner: null,
        level: 0,
        coversFrom: 3,
        coversTo: 3,
        name: '',
        text: '改了 a.ts',
        status: 'ready',
        inContext: true,
        supersededBy: null,
        head: null,
        archivePath: '.simple-code/turns/turn-000003.jsonl',
      },
      {
        id: 2,
        owner: null,
        level: 0,
        coversFrom: 4,
        coversTo: 4,
        name: '',
        text: '跑了测试',
        status: 'ready',
        inContext: true,
        supersededBy: null,
        head: null,
        archivePath: '.simple-code/turns/turn-000004.jsonl',
      },
    ])
    // **step 不是 turn**：covers 从「摘要单位改成段」那次起就是 step id 了。
    // 标成 turn 的话模型会把 step 号当 turn 号写进路由行，照着去
    // `turns/turn-00xxxx.jsonl` 找会扑空——不报错，只是找不到
    expect(text).toContain('[step 3-3]')
    expect(text).not.toContain('[turn ')
    expect(text).toContain('turn-000003.jsonl')
    expect(text).toContain('改了 a.ts')
  })

  it('**多行 archivePath 折成首尾——不给合并模型喂全量路径清单**', () => {
    // 12-12 实测：renderMergeInput 忘了折叠，高层节点（recordMerge 拼接的
    // 全量成员路径）直接喂给合并模型，单次 merge 输入飙到 301k token、
    // 占 5 天里 94% 的未命中输入。合并只提炼主题关键词，中间那 98 行
    // 路径一个都用不上
    const hundred = Array.from(
      { length: 100 },
      (_, i) => `.simple-code/memory/turns/000/turn-${String(i + 1).padStart(6, '0')}.jsonl`,
    )
    const text = renderMergeInput([
      {
        id: 1,
        owner: null,
        level: 10,
        coversFrom: 1,
        coversTo: 200,
        name: '',
        text: '索引行',
        status: 'ready',
        inContext: true,
        supersededBy: null,
        head: null,
        archivePath: hundred.join('\n'),
      },
    ])
    expect(text).toContain(
      '详情：.simple-code/memory/turns/000/turn-000001.jsonl … .simple-code/memory/turns/000/turn-000100.jsonl（共 100 个）',
    )
    // 中间 98 条一条都不进输入——一条就是几十字符，100 条就是几千 token
    expect(text).not.toContain('turn-000002.jsonl')
    expect(text).not.toContain('turn-000050.jsonl')
    expect(text).toContain('索引行')
  })

  it('**合并要的是路由行，不是又一层摘要**', () => {
    const base = {
      model: 'm',
      maxTokens: 100,
      thinking: 'disabled',
      effort: 'high',
      reasoningDisplay: 'omitted',
    } as const
    const request = buildMergeRequest('输入文本', base)

    expect(request.tools).toEqual([])
    // 路由行的契约：给关键词、明确排斥完整句子。少了后半句模型会写出
    // 「这段历史进行了多项重构」——读着顺，但定位不到任何一段（§1.3 的退化）
    expect(request.system).toContain('关键词')
    expect(request.system).toContain('不要完整句子')
    // **对照组**：跟 L0 是两份指令。共用一份的话上层会去写四段正文，
    // 也就是「摘要的摘要」，正是 §3.2 要避免的那件事
    expect(request.system).not.toBe(buildSummaryRequest('输入文本', base).system)
  })
})

describe('store：合并落库（只写库）', () => {
  const draft = (
    over: Partial<Parameters<Store['addSummary']>[0]> = {},
  ): Parameters<Store['addSummary']>[0] => ({
    level: 0,
    coversFrom: 1,
    coversTo: 1,
    name: '',
    text: '摘要文本',
    status: 'ready',
    inContext: true,
    supersededBy: null,
    head: '开头',
    archivePath: '.simple-code/turns/turn-000001.jsonl',
    ...over,
  })

  it('父行写入 + 成员 superseded_by 指过去，成员 in_context 原样不动', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const ids = [1, 2, 3].map((t) => store.addSummary(draft({ coversFrom: t, coversTo: t })))

    const parentId = store.recordMerge(
      draft({ level: 1, coversFrom: 1, coversTo: 3, text: 'L1 文本', inContext: false }),
      ids,
    )

    const all = store.summaries()
    // 成员：被指了父，但开关没动——§9.1「合并只写库，context 一个字节不动」
    for (const id of ids) {
      expect(all.find((s) => s.id === id)?.supersededBy).toBe(parentId)
      expect(all.find((s) => s.id === id)?.inContext).toBe(true)
    }
    const parent = all.find((s) => s.id === parentId)
    expect(parent?.level).toBe(1)
    expect(parent?.inContext).toBe(false)
    store.close()
  })

  it('**等宽互罩双 L1 不死锁**：同范围两条都在场 → 留 id 小的，重复那条当场收掉', async () => {
    // 2026-09-24 真机：66889/66891 同范围（612876-612983）双 L1 都在场——
    // 互为 root，off 把双双翻 0 后 roots 循环又把双双翻回 1，谁也收不掉谁
    // （12:28:49 前缀断裂里那对重复摘要一直僵在场内的根因）。修复：roots
    // 取极大根，等宽时留 id 小的
    const dir = await workspace()
    const store = openStore(dir)
    // 摘要盖的是真实 step（applyMerges 只收库里有的号——号稀疏，不逐号展开）
    for (let i = 0; i < 2; i++) store.beginStep()
    const row = (level: number, coversFrom: number, coversTo: number, inContext: boolean) => ({
      level,
      coversFrom,
      coversTo,
      name: '',
      text: '摘要',
      status: 'ready' as const,
      inContext,
      supersededBy: null,
      head: null,
      archivePath: null,
    })
    store.addSummary(row(0, 1, 1, true))
    store.addSummary(row(0, 2, 2, true))
    const a = store.addSummary(row(1, 1, 2, true))
    const b = store.addSummary(row(1, 1, 2, true))
    expect(a).toBeLessThan(b)

    const dropped = store.applyMerges()
    const after = store.summaries()
    const at = (id: number) => after.find((s) => s.id === id)?.inContext
    expect(at(a)).toBe(true) // 留下的那条
    expect(at(b)).toBe(false) // 重复的那条——修复前它被 roots 循环翻回 1
    expect(dropped.size).toBeGreaterThan(0)
    store.close()
  })

  it('**嵌套的候选根出局**：L2 已进场且罩着在场的 L1 → L1 不再当根保自己，整棵收进 L2', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const row = (level: number, coversFrom: number, coversTo: number, inContext: boolean) => ({
      level,
      coversFrom,
      coversTo,
      name: '',
      text: '摘要',
      status: 'ready' as const,
      inContext,
      supersededBy: null,
      head: null,
      archivePath: null,
    })
    store.addSummary(row(0, 1, 1, true)) // L1 的成员（也是 L1 当候选根的依据）
    const l1 = store.addSummary(row(1, 1, 2, true))
    const l2 = store.addSummary(row(2, 1, 3, true))

    store.applyMerges()
    const after = store.summaries()
    const at = (id: number) => after.find((s) => s.id === id)?.inContext
    expect(at(l1)).toBe(false) // 被罩住的候选根不再保自己
    expect(at(l2)).toBe(true)
    store.close()
  })
})

describe('store：轻量摘要读', () => {
  it('summariesLite 只带选组列，summariesByIds 只取指定可见行的全文', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const a = store.addSummary({
      level: 0,
      coversFrom: 1,
      coversTo: 1,
      name: '标题A',
      text: '正文A',
      status: 'ready',
      inContext: true,
      supersededBy: null,
      head: null,
      archivePath: null,
    })
    const b = store.addSummary({
      level: 1,
      coversFrom: 1,
      coversTo: 2,
      name: '标题B',
      text: '正文B',
      status: 'ready',
      inContext: false,
      supersededBy: null,
      head: null,
      archivePath: null,
    })

    const lite = store.summariesLite()
    expect(lite).toHaveLength(2)
    expect(lite.find((s) => s.id === a)).toEqual({
      id: a,
      level: 0,
      coversFrom: 1,
      coversTo: 1,
      status: 'ready',
      owner: null,
      inContext: true,
      supersededBy: null,
    })
    expect(lite.find((s) => s.id === b)?.level).toBe(1)
    expect('text' in lite[0]!).toBe(false)

    expect(store.summariesByIds([b, 999_999])).toEqual([
      expect.objectContaining({ id: b, text: '正文B', name: '标题B' }),
    ])
    expect(store.summariesByIds([])).toEqual([])
    store.close()
  })
})

describe('store：生效', () => {
  const draft = (
    over: Partial<Parameters<Store['addSummary']>[0]> = {},
  ): Parameters<Store['addSummary']>[0] => ({
    level: 0,
    coversFrom: 1,
    coversTo: 1,
    name: '',
    text: '摘要文本',
    status: 'ready',
    inContext: true,
    supersededBy: null,
    head: '开头',
    archivePath: '.simple-code/turns/turn-000001.jsonl',
    ...over,
  })

  it('子孙 → 0、链根 → 1，返回被换出的 turn 集合', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    // 摘要盖的是真实 step（applyMerges 只收库里有的号——号稀疏，不逐号展开）
    for (let i = 0; i < 3; i++) store.beginStep()
    const ids = [1, 2, 3].map((t) => store.addSummary(draft({ coversFrom: t, coversTo: t })))
    const parentId = store.recordMerge(
      draft({ level: 1, coversFrom: 1, coversTo: 3, inContext: false }),
      ids,
    )

    const dropped = store.applyMerges()

    expect(dropped).toEqual(new Set([1, 2, 3]))
    const all = store.summaries()
    for (const id of ids) expect(all.find((s) => s.id === id)?.inContext).toBe(false)
    expect(all.find((s) => s.id === parentId)?.inContext).toBe(true)
    store.close()
  })

  it('没有待生效的合并 → 空集，什么也不动', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const id = store.addSummary(draft())
    expect(store.applyMerges()).toEqual(new Set())
    expect(store.summaries().find((s) => s.id === id)?.inContext).toBe(true)
    store.close()
  })

  it('稀疏号：关掉的行区间跨二十亿号，只返回库里真有的 step（不逐号展开）', async () => {
    // task-trunk 每段跳 50000，高层行的 covers 跨度随段数涨；逐号展开过 V8 Set
    // 上限（约 1677 万）直接抛 RangeError
    const dir = await workspace()
    const store = openStore(dir)
    for (let i = 0; i < 2; i++) store.beginStep()
    const ids = [store.addSummary(draft({ coversFrom: 1, coversTo: 2_000_000_000 }))]
    store.recordMerge(
      draft({ level: 1, coversFrom: 1, coversTo: 2_000_000_000, inContext: false }),
      ids,
    )

    expect(store.applyMerges()).toEqual(new Set([1, 2]))
    store.close()
  })

  it('**级联的根直接吃掉整棵子树**：L2 生效时 L1/L0 一起关', async () => {
    // L0×2 → L1a；再 L0×2 → L1b；L1a+L1b → L2。全并好之后一次 apply：
    // 最终 context 里只剩 L2 一条
    const dir = await workspace()
    const store = openStore(dir)
    // 摘要盖的是真实 step（applyMerges 只收库里有的号——号稀疏，不逐号展开）
    for (let i = 0; i < 4; i++) store.beginStep()
    const l0a = [1, 2].map((t) => store.addSummary(draft({ coversFrom: t, coversTo: t })))
    const l1a = store.recordMerge(
      draft({ level: 1, coversFrom: 1, coversTo: 2, inContext: false }),
      l0a,
    )
    const l0b = [3, 4].map((t) => store.addSummary(draft({ coversFrom: t, coversTo: t })))
    const l1b = store.recordMerge(
      draft({ level: 1, coversFrom: 3, coversTo: 4, inContext: false }),
      l0b,
    )
    const l2 = store.recordMerge(
      draft({ level: 2, coversFrom: 1, coversTo: 4, inContext: false }),
      [l1a, l1b],
    )

    const dropped = store.applyMerges()

    expect(dropped).toEqual(new Set([1, 2, 3, 4]))
    const inCtx = store.summaries().filter((s) => s.inContext)
    expect(inCtx.map((s) => s.id)).toEqual([l2])
    store.close()
  })

  it('**L0 债压着时不误伤**：apply 只换有链根的范围，别的不动', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    const ids = [1, 2].map((t) => store.addSummary(draft({ coversFrom: t, coversTo: t })))
    store.recordMerge(draft({ level: 1, coversFrom: 1, coversTo: 2, inContext: false }), ids)
    const orphan = store.addSummary(draft({ coversFrom: 5, coversTo: 5 })) // 不在合并范围里

    store.applyMerges()

    expect(store.summaries().find((s) => s.id === orphan)?.inContext).toBe(true)
    store.close()
  })

  it('**已进场的链根也收**：activateBacklog 先翻 L1 进场、成员还压着 → apply 当场收掉，重开库不再动', async () => {
    // 2026-09-24 真机事故链：压缩点上 activateBacklog（activateSummary 只翻
    // 自己）把 L1 翻进场，紧跟的 applyMerges 只认「还没进场」的 root——L1
    // 已进场就跳过，成员留在场内与 L1 重叠。这个脏态留到 reload 被
    // repairAppliedChains 收掉，首请求前缀在中段被改写，两个目录双双
    // PrefixBrokenError。修复：root 判据不要求 !inContext，重叠在同一个
    // 压缩点内收掉——重开库（repairAppliedChains）从此无事可做
    const dir = await workspace()
    let store = openStore(dir)
    // 三个真 step（activateSummary 认 steps.unloaded，假号过不了它的门）
    store.save([
      { role: 'user', parts: [{ type: 'text', text: '第一轮' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '答一' }] },
      { role: 'user', parts: [{ type: 'text', text: '第二轮' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '答二' }] },
      { role: 'user', parts: [{ type: 'text', text: '第三轮' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '答三' }] },
    ])
    store.unload([0, 1, 2, 3, 4, 5])
    const steps = [...store.unloadedSteps()].sort((a, b) => a - b)
    expect(steps.length).toBeGreaterThanOrEqual(3) // save 的切步不保证 3 段，取前 3 个真 step 即可
    // 三段 L0 在场（真实路径：卸载时 activateSummary 翻进来的，这里直接造终态）
    const ids = steps.slice(0, 3).map((t) =>
      store.addSummary({
        level: 0,
        coversFrom: t,
        coversTo: t,
        name: '',
        text: '摘要',
        status: 'ready',
        inContext: true,
        supersededBy: null,
        head: '开头',
        archivePath: '.simple-code/turns/turn-000001.jsonl',
      }),
    )
    const parentId = store.recordMerge(
      {
        level: 1,
        coversFrom: steps[0]!,
        coversTo: steps[2]!,
        name: '',
        text: 'L1',
        status: 'ready',
        inContext: false,
        supersededBy: null,
        head: null,
        archivePath: null,
      },
      ids,
    )

    // 压缩点的第一步：activateBacklog 把 L1 翻进场（成员 superseded，查不到
    // 自己，只会命中 L1）
    expect(store.activateSummary(steps[0]!)).toBe(true)
    const overlapped = store.summaries()
    // 事故现场：L1 与成员同时在场
    expect(overlapped.find((s) => s.id === parentId)?.inContext).toBe(true)
    expect(overlapped.find((s) => s.id === ids[0])?.inContext).toBe(true)

    // 压缩点的第二步：apply 必须当场收掉成员（修复前成员留 1）
    const dropped = store.applyMerges()
    expect(dropped).toEqual(new Set(steps.slice(0, 3)))
    const after = store.summaries()
    for (const id of ids) expect(after.find((s) => s.id === id)?.inContext).toBe(false)
    expect(after.find((s) => s.id === parentId)?.inContext).toBe(true)
    store.close()

    // reload 等价物：重开库（repairAppliedChains 在 openStore 里跑）——
    // 修复后无事可做，在场集合一个字节不动
    store = openStore(dir)
    const reopened = store.summaries()
    for (const s of after) {
      expect(reopened.find((x) => x.id === s.id)?.inContext).toBe(s.inContext)
    }
    store.close()
  })
})

describe('store：碎片停车（兜底第二层）', () => {
  const draft = (
    over: Partial<Parameters<Store['addSummary']>[0]> = {},
  ): Parameters<Store['addSummary']>[0] => ({
    level: 0,
    coversFrom: 1,
    coversTo: 1,
    name: '',
    text: '摘要文本',
    status: 'ready',
    inContext: true,
    supersededBy: null,
    head: '开头',
    archivePath: '.simple-code/turns/turn-000001.jsonl',
    ...over,
  })

  it('parkSummary 只置 parked、不动 in_context；applyMerges 才退场并返回覆盖的 step', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    for (let i = 0; i < 3; i++) store.beginStep()
    const id = store.addSummary(draft({ coversFrom: 1, coversTo: 1, inContext: true }))
    const keep = store.addSummary(draft({ coversFrom: 2, coversTo: 2, inContext: true }))
    const raw = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    raw.exec(`UPDATE steps SET unloaded = 1 WHERE id = 1`) // 满足 activateSummary 的段头已卸条件
    raw.close()
    const before = store.summaryFingerprint()

    expect(store.parkSummary(id)).toBe(true)
    expect(store.summaryFingerprint()).not.toBe(before)
    expect(store.parkSummary(id)).toBe(false) // 不能重复停
    const parkedRow = store.summaries().find((s) => s.id === id)
    expect(parkedRow?.parked).toBe(true)
    expect(parkedRow?.inContext).toBe(true) // 只在压缩点退场，空闲阶段不改前缀
    expect(indexMembers(store.summaries()).map((s) => s.id)).toEqual([keep])
    expect(store.activateSummary(1)).toBe(true) // 压缩前该行仍在场（in_context=1）；只是不再被新激活

    const dropped = store.applyMerges()
    expect(dropped).toEqual(new Set([1]))
    const after = store.summaries().find((s) => s.id === id)
    expect(after?.parked).toBe(true)
    expect(after?.inContext).toBe(false)
    expect(store.summaries().find((s) => s.id === keep)?.inContext).toBe(true)
    expect(store.activateSummary(1)).toBe(false)
    expect(store.applyMerges()).toEqual(new Set()) // 退场一次即干净，不会反复返回
    store.close()
  })

  it('停掉待生效的父行（成员还挂着 in_context=1）→ apply 收掉整棵子树并返回子 step', async () => {
    const dir = await workspace()
    const store = openStore(dir)
    for (let i = 0; i < 2; i++) store.beginStep()
    const ids = [1, 2].map((step) =>
      store.addSummary(draft({ coversFrom: step, coversTo: step, inContext: true })),
    )
    const parentId = store.recordMerge(
      draft({ level: 1, coversFrom: 1, coversTo: 2, inContext: false, text: '待生效父行' }),
      ids,
    )
    expect(indexMembers(store.summaries()).map((s) => s.id)).toEqual([parentId])
    expect(store.parkSummary(parentId)).toBe(true)
    expect(indexMembers(store.summaries())).toEqual([])

    expect(store.applyMerges()).toEqual(new Set([1, 2]))
    const after = store.summaries()
    const parent = after.find((s) => s.id === parentId)
    expect(parent?.parked).toBe(true)
    expect(parent?.inContext).toBe(false)
    for (const id of ids) expect(after.find((s) => s.id === id)?.inContext).toBe(false)
    store.close()
  })
})

describe('store：崩溃恢复（提案 §5.3）', () => {
  it('脏库「父生效了、子孙也还生效」→ 重开库自动修复', async () => {
    // 正常流程到不了这个状态（apply 是一个事务），这条测的是防御：
    // 手工造出脏库，验证 openStore 的 repairAppliedChains 以链为准压回子孙
    const dir = await workspace()
    let store = openStore(dir)
    const ids = [1, 2].map((t) =>
      store.addSummary({
        level: 0,
        coversFrom: t,
        coversTo: t,
        name: '',
        text: '摘要',
        status: 'ready',
        inContext: true,
        supersededBy: null,
        head: null,
        archivePath: null,
      }),
    )
    const parentId = store.recordMerge(
      {
        level: 1,
        coversFrom: 1,
        coversTo: 2,
        name: '',
        text: 'L1',
        status: 'ready',
        inContext: false,
        supersededBy: null,
        head: null,
        archivePath: null,
      },
      ids,
    )
    // 手工把父行掰成已生效，模拟「事务写了一半崩了」。store 是闭包拿不到
    // 内部 db，直接开库文件改——测试本来就站在「库被外部弄脏」的视角
    store.close()
    const db = new DatabaseSync(join(dir, MEMORY_RELATIVE, 'state.db'))
    db.exec(`UPDATE summaries SET in_context = 1 WHERE id = ${parentId}`)
    db.close()

    store = openStore(dir) // 重启触发修复
    const all = store.summaries()
    for (const id of ids) {
      // 子孙被压回 0——同一段历史不能在 context 里出现两次
      expect(all.find((s) => s.id === id)?.inContext).toBe(false)
    }
    expect(all.find((s) => s.id === parentId)?.inContext).toBe(true)
    store.close()
  })
})
