import type { Message } from '../llm/types.ts'
import type { LiveMessage, Summary } from '../loop/assemble.ts'
import type { Db } from './db.ts'

/**
 * 面板底稿的窗口：从最新往前取最多 n 个 step，碰到被在场摘要遮住的 step 就停。
 * 起点（floor）= 返回的第一个 step，更早的（含被遮住的 live 行）交给 historyPage 往上翻。
 *
 * 被遮住的 live 行模型看不到（assemble.ts planContext 用摘要顶替），要等所属
 * 摘要合并后才被修剪，合并不来就一直挂在消息数组最前面。把它们数进窗口，
 * floor 就落到它们那里，floor 与最近行之间整轮卸载的历史既不在底稿、也不在
 * 从 floor 往上的翻页里（2026-11-27 某项目：11/10 的 19 个 step 夹在 11/26 的
 * 行前面，面板上翻直接从 11/26 跳到 11/10，中间 1001 轮不见）。
 * 遇到就停而不是跳过：跳过的话夹在窗口中段的遮住行既不在底稿也翻不到
 */
export function recentVisibleWindow(
  live: LiveMessage[],
  inContext: readonly Summary[],
  n: number,
): LiveMessage[] {
  const covered = (stepId: number) =>
    inContext.some((s) => s.coversFrom <= stepId && stepId <= s.coversTo)
  let start = live.length
  let steps = 0
  for (let i = live.length - 1; i >= 0; i--) {
    const stepId = live[i]?.stepId ?? 0
    if (stepId !== live[i + 1]?.stepId) {
      if (steps === n || covered(stepId)) break
      steps++
    }
    start = i
  }
  return live.slice(start)
}

/** UI 使用原文，模型继续使用 live 存根；不改消息、不改库。
 * CX tui/chatwidget/replay.rs 同样从历史 item 回放 UI，而非压缩后请求。
 * step/role 配对沿用本项目 pruneMessages 的规则，owner 必须一致。 */
export function restoreHistoryOriginals(
  db: Db,
  live: LiveMessage[],
  owner: string | null,
  /** 只恢复最近 N 个不同 step 的原文（其余行原样返回存根）。省略 = 全量。
   * fold 每轮 turn 结束都跑：996 行 live 对应的原文散布在 379MB 库的随机
   * 页，冷页缓存实测 650ms——而 webview 只显示最近几屏，全量恢复九成是
   * 白干的（2026-11-06 拍板：窗口化 + 窗口外聚合占位）。冷启动基线
   * （session_open）不传参保持全量——用户重开面板仍能看全部原文 */
  recentSteps?: number,
): {
  rows: LiveMessage[]
  restoredIds: number[]
} {
  if (!live.length) return { rows: [], restoredIds: [] }
  const all = [...new Set(live.map((l) => l.stepId))]
  const steps = recentSteps === undefined ? all : all.slice(-recentSteps)
  // 两个分支都用 IN(step 列表) + 强制 messages_restore(owner,state,step_id)：
  // 范围版（step_id >= 窗口下界）会把压缩清掉存根的旧轮原文一起捞出来
  // ——真库 209 行 live 要捞 14290 行（127 倍），冷跑 1.1s 卡事件
  // 循环（2026-11-18 任务切换卡顿排查）。不加 INDEXED BY 时优化器给
  // IN 选 messages_owner（owner 子树全扫 + bloom 过滤），冷跑 3.4s，
  // 比 2026-11-06 测的 865ms 还糟——那次的结论（范围优于 IN）在
  // messages_restore 索引落下后反了：强制走它，实测同库 2ms/112 行
  const originals = db.all<{ id: number; step_id: number; role: string; content_json: string }>(
    `SELECT id, step_id, role, content_json FROM messages
     INDEXED BY messages_restore
     WHERE state = 'unloaded' AND owner IS ?
       AND step_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    owner,
    JSON.stringify(steps),
  )
  const byRole = new Map<string, typeof originals>()
  for (const row of originals) {
    const key = `${row.step_id}:${row.role}`
    const group = byRole.get(key) ?? []
    group.push(row)
    byRole.set(key, group)
  }
  const restoredIds: number[] = []
  const rows = live.map((l) => {
    const original = byRole.get(`${l.stepId}:${l.message.role}`)?.shift()
    if (!original) return l
    restoredIds.push(original.id)
    return { ...l, message: JSON.parse(original.content_json) as Message }
  })
  return { rows, restoredIds }
}
