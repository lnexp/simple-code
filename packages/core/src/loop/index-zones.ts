import { hotSummaryIds, renderSummary, type Summary } from './assemble.ts'
import { estimateTokens } from './tokens.ts'

/**
 * 索引区总预算（2026-12-15 起）：输入预算的 `indexRatio`，但不低于
 * `indexMinTokens`。`ratio` 是估算→真实的校准系数（与 mergeWhileDue 同口径）。
 */
export function indexQuota(
  inputBudget: number,
  opts: { indexRatio: number; indexMinTokens: number },
  ratio = 1,
): number {
  return Math.max(inputBudget * opts.indexRatio, opts.indexMinTokens) / ratio
}

/**
 * 选热区 L0 并载入它们的叶子正文。热区固定最新 `hotLeaves` 条，再按
 * `hotTokens` 从最老的开始收缩；返回的 bodies 只含真正留在热区的行，避免
 * 把未选中行的正文误挂到温区。
 */
export function selectHotWithBodies(
  summaries: Summary[],
  opts: { hotLeaves: number; hotTokens?: number },
  loadBodies: (rows: Summary[]) => Map<number, string>,
): { hot: Set<number>; bodies: Map<number, string> } {
  const active = summaries
    .filter((s) => s.inContext && s.level === 0)
    .sort((a, b) => a.coversFrom - b.coversFrom)
  const candidates = active.slice(Math.max(0, active.length - Math.max(0, opts.hotLeaves)))
  if (candidates.length === 0) return { hot: new Set(), bodies: new Map() }
  const loaded = loadBodies(candidates)
  const hot = hotSummaryIds(candidates, {
    hotLeaves: candidates.length,
    hotTokens: opts.hotTokens,
    tokenOf: (s) => estimateTokens({ type: 'text', text: renderSummary(s, loaded.get(s.id)) }),
  })
  const bodies = new Map<number, string>()
  for (const s of candidates) {
    const body = loaded.get(s.id)
    if (hot.has(s.id) && body !== undefined) bodies.set(s.id, body)
  }
  return { hot, bodies }
}

/**
 * 温区保底：不在热区里的最新 L0，最多 `warmLeaves` 条、且键级 token 不超过
 * `warmTokens`（先到上限者为准）。这些行在预算压力下不参与 L0 合并，更老的
 * 溢出 L0 才是合并原料。温区里只渲染键，故这里按键级 renderSummary 计 token。
 */
export function selectWarmProtected(
  summaries: Summary[],
  hot: ReadonlySet<number>,
  opts: { warmLeaves: number; warmTokens?: number },
): Set<number> {
  const active = summaries
    .filter((s) => s.inContext && s.level === 0 && !hot.has(s.id))
    .sort((a, b) => a.coversFrom - b.coversFrom)
  const out = new Set<number>()
  let used = 0
  for (let i = active.length - 1; i >= 0; i--) {
    if (out.size >= opts.warmLeaves) break
    const summary = active[i]!
    if (opts.warmTokens !== undefined) {
      const tokens = estimateTokens({ type: 'text', text: renderSummary(summary) })
      if (used + tokens > opts.warmTokens) break
      used += tokens
    }
    out.add(summary.id)
  }
  return out
}
