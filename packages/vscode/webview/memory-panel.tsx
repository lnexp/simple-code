import type { MemoryStats } from '@simple-code/core'
import { useEffect } from 'react'
import type { TaskState } from '../src/protocol.ts'
import { fmtTok } from './events.ts'

/** 色彩纪律同 ctx-panel（style.ts 顶部硬规则）：全部走 VS Code charts
 *  色变量，换主题自动跟随；回落色只在变量缺失时生效。
 *  条形图只讲体量，按分类总数等比分段，不堆叠可见性四元组。 */
export function MemoryPanel({
  stats,
  reflectTask,
  error,
  onStart,
  onReopen,
  onView,
  onClose,
}: {
  stats: MemoryStats | null
  reflectTask: TaskState | null
  /** dispatch 失败的理由（受理成功面板就关了，看不到） */
  error: string | null
  onStart: () => void
  onReopen: () => void
  onView: () => void
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  // closing 也算「反思中」：正在收尾，既不能看报告也不能关
  const running =
    reflectTask !== null && (reflectTask.status === 'running' || reflectTask.status === 'closing')
  const present = reflectTask !== null && !running
  // NOTE 工具入口统一，但五类分别展示；每条记录只计入一项。
  const libs =
    stats === null
      ? []
      : [
          { label: 'note', color: NOTE, n: stats.notes.total },
          { label: 'lesson', color: LESSON, n: stats.lessons.total },
          { label: 'principle', color: PRINCIPLE, n: stats.principles.total },
          { label: 'goal', color: GOAL, n: stats.goals.total },
          { label: 'wiki', color: PINK, n: stats.wikis.total },
          { label: 'skill', color: TEAL, n: stats.skills },
        ]
  const total = libs.reduce((s, l) => s + l.n, 0)
  const pct = (n: number): number => (total > 0 ? (n / total) * 100 : 0)
  // 索引水位：stats 是本地估算（未乘校准），超限判定严格大于——与
  // reflect-auto.ts 的 size > INDEX_LIMIT_TOKENS 完全同源，等于上限不算
  const indexPct =
    stats !== null && stats.indexLimit > 0
      ? Math.round((stats.indexTokens / stats.indexLimit) * 100)
      : 0
  const overLimit = stats !== null && stats.indexTokens > stats.indexLimit
  const indexLine =
    stats === null
      ? ''
      : `动态索引 ${fmtTok(stats.indexTokens)} / ${fmtTok(stats.indexLimit)}（${indexPct}%，${
          overLimit ? '已超限，下轮自动反思' : `本地估算；超 ${fmtTok(stats.indexLimit)} 自动反思`
        }）`

  const action = running ? (
    <button type="button" className="ctx-compact" disabled>
      反思中…
    </button>
  ) : present ? (
    <span className="mem-choice">
      <button type="button" className="ctx-compact" onClick={onView}>
        去查看
      </button>
      <button
        type="button"
        className="ctx-compact"
        onClick={onReopen}
        title="关掉挂着的反思任务、起新的一次（跳过上次报告的过目）"
      >
        关闭并重开
      </button>
    </span>
  ) : (
    <button
      type="button"
      className="ctx-compact"
      onClick={onStart}
      title="以任务形态跑一次记忆整理（内置指令，后台执行，报告后挂起待过目）"
    >
      反思
    </button>
  )

  return (
    <div className="ctx-mask" onClick={onClose} role="presentation">
      <div
        className="ctx-panel"
        role="dialog"
        aria-label="记忆"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ctx-head">
          <div className="ctx-title-row">
            <div className="ctx-title">记忆</div>
            {action}
          </div>
          <div className="ctx-sub">
            {stats === null
              ? '取数中…'
              : `共 ${total} 条 · 上次反思 ${
                  stats.lastReflect !== null
                    ? `${stats.lastReflect.date} · ${stats.lastReflect.theme}`
                    : '还没跑过'
                }`}
          </div>
        </div>
        {stats === null ? (
          <div className="ctx-empty">{error ?? '取数中…'}</div>
        ) : (
          <>
            <div className="ctx-stack">
              {libs.map((l) =>
                l.n > 0 ? (
                  <span key={l.label} style={{ width: `${pct(l.n)}%`, background: l.color }} />
                ) : null,
              )}
            </div>
            <div className="ctx-list">
              {libs.map((l) => (
                <div className="ctx-row" key={l.label}>
                  <i className="ctx-dot" style={{ background: l.color }} />
                  <span className="ctx-label">{l.label}</span>
                  <span className="ctx-num">{l.n}</span>
                  <span className="ctx-pct">{Math.round(pct(l.n))}%</span>
                </div>
              ))}
            </div>
            <div className={overLimit ? 'ctx-hint ctx-hint-warn' : 'ctx-hint'}>{indexLine}</div>
            <div className="ctx-hint">另有 summary {stats.summaries} 份（盘上档案，不进常驻）</div>
            {error !== null && <div className="ctx-hint">{error}</div>}
          </>
        )}
      </div>
    </div>
  )
}

/** 库身份色 */
const NOTE = 'var(--vscode-charts-blue, #3794ff)'
const LESSON = 'var(--vscode-charts-purple, #b180d7)'
const PRINCIPLE = 'var(--vscode-charts-yellow, #cca700)'
const GOAL = 'var(--vscode-charts-green, #89d185)'
const TEAL = 'var(--ctx-teal)'
const PINK = 'var(--ctx-pink)'
