import type { CompactResult } from '@simple-code/core'
import { useEffect } from 'react'
import type { RegionsInfo } from '../src/protocol.ts'
import { fmtTok } from './events.ts'

/**
 * 上下文分析面板（方案 A，2026-09-11 拍板）：点底栏「上下文 X」弹出，
 * 显示一次请求的分区快照。数据来自 regions.jsonl 尾行（按需拉取，不常驻）。
 *
 * 不用 Menu 组件：那是单选菜单（menuitemradio 语义），这里是纯展示面板。
 * 交互就四条：Esc 关、点遮罩关、点条目无操作、「立即压缩」按钮（2026-10-17
 * 翻案加的，只在停止时可按；放这里而不常驻，是要「看了水位再决定」两步才触达）。
 */
export function ContextPanel({
  info: raw,
  pending,
  running,
  compact,
  summaryInContext,
  onToggleSummary,
  pullSegments,
  onTogglePull,
  onCompact,
  onClose,
}: {
  info: RegionsInfo | null
  /** 点击后、regions 消息回来前——有上一份也先标「取数中」 */
  pending: boolean
  /** 当前看着的这条（主任务或分支）在跑——跑着不能压 */
  running: boolean
  /** 手动压缩：busy = 已发出等结果；text = 结果文案（null = 还没按过） */
  compact: { busy: boolean; text: string | null }
  /** 精简上下文开关当前值（memory.summaryInContext 的反：true = 摘要在场
   *  的标准装配。协议字段沿旧名，UI 语义按「精简」正着显示） */
  summaryInContext: boolean
  onToggleSummary: (value: boolean) => void
  /** 拉段开关（任务视图才有；null = 主任务，恒开不显示，2026-11-21 用户定：
   *  开 = 压缩点拉别的会话的段（带出处标签），关 = 完全独立） */
  pullSegments: boolean | null
  onTogglePull: (value: boolean) => void
  onCompact: () => void
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const info = raw && calibrate(raw)
  const body =
    info === null ? (
      <div className="ctx-empty">{pending ? '取数中…' : '还没有记录——跑一轮对话后可看'}</div>
    ) : (
      <>
        <div className="ctx-sub">
          {fmtTok(info.contextWindow)} 窗口 · 用 <b>{pct(usedOf(info), info.contextWindow)}</b>
          {raw && !isCalibrated(raw) && '（估算）'}
          <span className="ctx-at">{fmtAt(info.at)}</span>
        </div>
        {(running || compact.text) && (
          <div className="ctx-hint">{running ? '运行中，停止后才能压缩' : compact.text}</div>
        )}
        {/* 总览堆叠条：各区按**真实比例**依次排开，剩下露出的底色就是空闲。
            旧版每行一根 `min(pct,8)*4` 的短条是错的——70% 的空闲和 8.5%
            的一段对话画出来一样长，看图得到的结论是反的。空闲不进堆叠
            （它就是轨道本身），所以这里过滤掉 */}
        <div className="ctx-stack">
          {rowsOf(info)
            .filter((r) => r.label !== '空闲')
            .map((r) => (
              <span
                key={r.label}
                style={{ width: `${r.pct}%`, background: r.color }}
                title={`${r.label}：${fmtTok(r.tokens)}${r.title ? `（${r.title}）` : ''}`}
              />
            ))}
        </div>
        <div className="ctx-list">
          {rowsOf(info).map((r) => (
            <div
              className="ctx-row"
              key={r.label}
              {...(r.title !== undefined ? { 'data-tip': r.title } : {})}
            >
              <i className="ctx-dot" style={{ background: r.color }} />
              <span className="ctx-label">{r.label}</span>
              <span className="ctx-num">{fmtTok(r.tokens)}</span>
              <span className="ctx-pct">{r.pctText}</span>
            </div>
          ))}
        </div>
      </>
    )
  return (
    <div className="ctx-mask" onClick={onClose} role="presentation">
      <div
        className="ctx-panel"
        role="dialog"
        aria-label="上下文分析"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题行常驻（2026-11-03）：冷启动、token 为 0 时两个按钮也要能点
            ——开关是 folder 级配置，跟有没有数据无关。此前整个 ctx-head
            藏在数据非空分支里，空态只剩一句提示（记忆面板 V2 同款的结构
            退化，这次一起修掉） */}
        <div className="ctx-head">
          {/* 标题行只留动作按钮（立即压缩）；状态开关是「一行一个」的
              toggle 行（设置页同款），不再挤在标题旁——窄面板里三个
              文字按钮一行放不下（2026-11-23 用户反馈丑） */}
          <div className="ctx-title-row">
            <div className="ctx-title">上下文分析</div>
            <button
              type="button"
              className="ctx-compact"
              disabled={running || compact.busy}
              onClick={onCompact}
              title={
                running
                  ? '运行中，停止后才能压缩'
                  : '归档保底区外的原文、换入摘要；下次请求全价重写缓存'
              }
            >
              {compact.busy ? '压缩中…' : '立即压缩'}
            </button>
          </div>
          <div className="ctx-switches">
            <button
              type="button"
              className="ctx-compact"
              aria-pressed={!summaryInContext}
              onClick={() => onToggleSummary(!summaryInContext)}
              title={
                summaryInContext
                  ? '标准装配（摘要与动态索引在场）。开启精简后只保常驻区（内建段 + AGENTS.md）+ 保底区 + 当前轮：动态索引、摘要、存根都不进上下文，压缩=硬切（库与 recall 不变）；下一轮生效'
                  : '精简中：只保常驻区（内建段 + AGENTS.md）+ 保底区 + 当前轮，动态索引、摘要、存根不进上下文。关闭回到标准装配（摘要与动态索引进场）；下一轮生效'
              }
            >
              精简上下文：{summaryInContext ? '关' : '开'}
            </button>
            {pullSegments !== null && (
              <button
                type="button"
                className="ctx-compact"
                aria-pressed={pullSegments}
                onClick={() => onTogglePull(!pullSegments)}
                title={
                  pullSegments
                    ? '开着：压缩点拉别的会话已合回的段，带「来源」标签。关掉即完全独立——不看任何别的会话的经历'
                    : '独立中：不拉任何别的会话的段。开启后在压缩点拉别的会话已合回的段（带出处标签），下一轮生效'
                }
              >
                合并任务摘要：{pullSegments ? '开' : '关'}
              </button>
            )}
          </div>
        </div>
        {body}
      </div>
    </div>
  )
}

/** compact_result → 面板上的一句话。面板数字来自请求时写的 regions.jsonl，压完不会变 */
export function compactText(r: CompactResult): string {
  if (!r.ok) return r.message
  const head =
    r.unloaded > 0
      ? `已压缩：归档 ${r.unloaded} 条${r.estimated !== null ? `，下次请求约 ${fmtTok(r.estimated)}` : ''}`
      : '已压缩：没有可归档的原文（只做了合并生效、摘要换入）'
  return [`${head}；面板数字在下次请求后刷新`, ...r.errors].join('\n')
}

type Row = {
  label: string
  tokens: number
  pct: number
  pctText: string
  /** 悬浮明细（合并行的拆分，如冷/温/热）。undefined 时 React 不渲染该属性 */
  title?: string | undefined
  /** 色点/堆叠段的颜色。**全部走 VS Code 图表色变量**，换主题自动跟随
   *  （style.ts 顶部的硬规则）；回落色只在变量缺失时生效 */
  color: string
}

/** 7 行大白话（2026-12-12 拍板）：摘要三层并成「历史摘要」、原文并成
 *  「可压缩对话」，拆分走悬浮明细（data-tip，2026-12-15 起不再用原生 title）。底层 8 个区（RegionSizes /
 *  regions.jsonl / CLI /context）一个不动，校准与守恒照旧在 8 区上做 */
function rowsOf(info: RegionsInfo): Row[] {
  const w = info.contextWindow
  const row = (label: string, tokens: number, color: string, title?: string): Row => ({
    label,
    tokens,
    pct: (tokens / w) * 100,
    pctText: `${((tokens / w) * 100).toFixed(1)}%`,
    color,
    title,
  })
  const used = usedOf(info)
  const idle = Math.max(w - used, 0)
  return [
    row(
      '系统与工具',
      info.overhead,
      'var(--vscode-descriptionForeground, #8a8a8a)',
      overheadTip(info),
    ),
    // 动态记忆索引：常驻区唯一自动增长的大块，与灰色的「系统与工具」
    // 明显区分（靛蓝），不撞其余行色
    row('动态索引', info.dynIndex, 'var(--ctx-indigo)'),
    // 冷/温/热三层摘要并成一行（2026-12-12 精简），拆分走悬浮明细
    row(
      '历史摘要',
      info.cold + info.warm + info.hot,
      'var(--vscode-charts-blue, #3794ff)',
      `冷 ${fmtTok(info.cold)} · 温 ${fmtTok(info.warm)} · 热 ${fmtTok(info.hot)}`,
    ),
    // 原文与存根并成一行，拆分走悬浮明细（存根 = 卸载后的一行占位）
    row(
      '可压缩对话',
      info.live + info.stub,
      'var(--vscode-charts-green, #89d185)',
      `原文 ${fmtTok(info.live)} · 存根 ${fmtTok(info.stub)}`,
    ),
    // 保底原文与可压缩对话同属「原文」，配同族色：绿混蓝得青，既区分
    // 又不割裂。直接用 charts-foreground 会撞「系统与工具」的灰（实测近白）
    row('保底原文', info.floor, 'var(--ctx-teal)', '最近几轮原文，压缩时保留'),
    // 输出预留用粉而不是正红：红在这套 UI 里是「停止/报警」，预留是常态
    row('输出预留', info.maxTokens, 'var(--ctx-pink)'),
    row('空闲', idle, 'var(--ctx-idle)'),
  ]
}

/** 「系统与工具」的悬浮明细：overhead 拆成 内建 / 工具 / 两份 AGENTS.md。
 *  overhead 含三者之和；老 regions.jsonl 行（2026-12-15 前）没有明细字段，
 *  桥接给 0 —— 此时不渲染悬浮，别把「没记」显示成 0 */
function overheadTip(info: RegionsInfo): string | undefined {
  const agents = info.userAgents + info.projectAgents
  if (info.tools === 0 && agents === 0) return undefined
  const base = Math.max(info.overhead - info.tools - agents, 0)
  return `内建 ${fmtTok(base)} · 工具 ${fmtTok(info.tools)} · AGENTS.md ${fmtTok(agents)}（用户 ${fmtTok(info.userAgents)} · 项目 ${fmtTok(info.projectAgents)}）`
}

const usedOf = (info: RegionsInfo): number =>
  info.overhead +
  info.dynIndex +
  info.cold +
  info.warm +
  info.hot +
  info.stub +
  info.floor +
  info.live +
  info.maxTokens

const REGION_KEYS = [
  'overhead',
  'dynIndex',
  'cold',
  'warm',
  'hot',
  'stub',
  'floor',
  'live',
] as const
/** overhead 的拆分子项（RegionsInfo 字段，不是独立区）：calibrate 跟着
 *  overhead 一起缩，不进 estimateOf 求和（它们已经含在 overhead 里） */
const DETAIL_KEYS = ['userAgents', 'projectAgents', 'tools'] as const
const estimateOf = (info: RegionsInfo): number =>
  REGION_KEYS.reduce((sum, key) => sum + info[key], 0)

/**
 * 各区按真实 usage 同比例缩放（2026-09-29 拍板）。估算器是字符密度法，
 * 各家模型切分不同，怎么调都校不准；usage 是这个模型对这一份请求的真账，
 * 只是不分区——所以总量取 usage、比例取估算。输出预留是配置值，不缩
 */
export function calibrate(info: RegionsInfo): RegionsInfo {
  const est = estimateOf(info)
  if (info.real === null || est <= 0) return info
  const k = info.real / est
  const out = { ...info }
  for (const key of REGION_KEYS) out[key] = info[key] * k
  for (const key of DETAIL_KEYS) out[key] = info[key] * k
  return out
}

/**
 * 只在**没校准**时标「（估算）」（2026-09-29 拍板方案 2）：平时校准过是常态，
 * 不占位置；失败的尝试、渠道不报 usage、老记录才退回估算，数字偏小，提示一下
 */
const isCalibrated = (raw: RegionsInfo): boolean => raw.real !== null && estimateOf(raw) > 0

const pct = (used: number, window_: number): string => `${((used / window_) * 100).toFixed(1)}%`

const fmtAt = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime())
    ? ''
    : `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
