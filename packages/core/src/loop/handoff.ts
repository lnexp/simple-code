import type { Request, Usage } from '../llm/types.ts'
import { logRun } from '../runlog.ts'
import type { StreamEvent } from './retry.ts'

/**
 * 超预算（over）自动压缩前，由当前主模型借热缓存写的临时工作交接。
 *
 * 定位与副模型 L0/L1+ 摘要互补：
 * - L0/L1+ 负责长期历史索引与原文可捞回，但按 16k 机械切段且看不到主模型 reasoning；
 * - Handoff 负责把当前长任务的工作态（目标、已确认事实、已排除死路、剩余步骤、
 *   待沉淀笔记）无缝交接给压缩后的下一棒；按 owner 覆盖落盘，下次 over 覆盖、
 *   stale（隔夜/超 TTL）或任务关闭时自动清空。
 */
export type Handoff = {
  /** 锚点：本次卸载掉的最后一个 stepId。装配时紧贴在所有 <= afterStepId 的块之后 */
  afterStepId: number
  /** 清洗并限长后的交接正文（不含外层 <工作交接> 标签） */
  text: string
}

export const HANDOFF_TAG = '<工作交接>'
export const HANDOFF_CLOSE = '</工作交接>'

/** 交接单字符硬上限（约 1000-1300 tokens），避免交接本身反占保底区预算 */
export const HANDOFF_MAX_CHARS = 4000

/** 过短文本多为拒答/空寒暄，宁缺毋滥 */
const HANDOFF_MIN_CHARS = 10

/** 预压缩交接超时上限：超时静默降级回原卸载逻辑，绝不卡死主循环 */
export const HANDOFF_TIMEOUT_MS = 30_000

/**
 * 启用预压缩交接的最小输入预算。
 *
 * 交接正文上限约 1000-1300 tokens；若窗口极小（预算 < 8k），注入交接本身
 * 会把预算重新顶爆，陷入每步超预算的循环。真机模型窗口（>=32k）均远超此线。
 */
export const HANDOFF_MIN_BUDGET_TOKENS = 8_000

/**
 * 复刻原请求 system + tools + messages 前缀，末尾追加本条指令（参考 DSH
 * `packages/compaction` 的 KV 复用思路，吃热缓存 `cache_read`）。
 *
 * 保留原请求全部参数（包括 tools 与 maxTokens）：换掉 tools 或调小 maxTokens
 * 既可能破坏前缀缓存，也可能在开了 thinking budget 的渠道触发 400。
 */
export const HANDOFF_PROMPT =
  '上下文已达预算上限，即将压缩卸载保底区之外的旧步骤。' +
  '请立刻为压缩后的自己写一份精炼的「工作交接」，不要调用任何工具，直接纯文本输出，' +
  '严格按下面五节组织（总长不超过 1200 字，具体到文件路径、符号名、命令和数字）：\n' +
  '\n' +
  '## 当前目标\n' +
  '（一两句话说明正在完成的总任务与验收标准）\n' +
  '\n' +
  '## 已确认事实与关键路径\n' +
  '（已核实的文件路径、行号、数据、结论）\n' +
  '\n' +
  '## 已排除的死路\n' +
  '（已验证不成立的猜想、否决的方案与原因，避免压缩后重踩；无则写无）\n' +
  '\n' +
  '## 当前进度与下一步\n' +
  '（已完成哪几步、未完成哪几步、接下来最直接的下一步动作）\n' +
  '\n' +
  '## 待沉淀笔记\n' +
  '（仅列值得跨会话长期保留的根因/教训/拍板结论，提醒压缩后或收尾时用 $SIMPLE_CODE_NOTE 写入；' +
  '纯过程细节不写，没有就写无）'

export function renderHandoff(text: string): string {
  return `${HANDOFF_TAG}\n${text.trim()}\n${HANDOFF_CLOSE}`
}

/** 清洗模型输出：剥掉外层代码块围栏或重复标签，过短丢弃，过长按行安全截断 */
export function normalizeHandoffText(raw: string): string | null {
  let text = raw.trim()
  text = stripOuterFence(text)
  text = stripOuterTag(text)
  if (text.length < HANDOFF_MIN_CHARS) return null
  if (text.length <= HANDOFF_MAX_CHARS) return text
  return clampChars(text, HANDOFF_MAX_CHARS)
}

function stripOuterFence(text: string): string {
  const m = text.match(/^```[^\n]*\n([\s\S]*?)\n```\s*$/)
  return m ? m[1]!.trim() : text
}

function stripOuterTag(text: string): string {
  if (text.startsWith(HANDOFF_TAG) && text.endsWith(HANDOFF_CLOSE)) {
    return text.slice(HANDOFF_TAG.length, text.length - HANDOFF_CLOSE.length).trim()
  }
  return text
}

function clampChars(text: string, limit: number): string {
  const suffix = '\n…（交接过长已截断）'
  const cut = Math.max(0, limit - suffix.length)
  const slice = text.slice(0, cut)
  const nl = slice.lastIndexOf('\n')
  const head = nl >= cut * 0.6 ? slice.slice(0, nl) : slice
  return `${head.trimEnd()}${suffix}`
}

/** 明文落盘格式：人可直接读（AGENTS.md：没有内部格式），frontmatter 只记锚点与更新时间 */
export function formatHandoffFile(handoff: Handoff, updatedAtIso: string): string {
  return `---\nafterStepId: ${handoff.afterStepId}\nupdatedAt: ${updatedAtIso}\n---\n\n${handoff.text.trim()}\n`
}

export function parseHandoffFile(raw: string): Handoff | null {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n+([\s\S]*)$/)
  if (!m) return null
  const stepMatch = m[1]!.match(/^afterStepId:\s*(\d+)\s*$/m)
  if (!stepMatch) return null
  const afterStepId = Number(stepMatch[1])
  if (!Number.isSafeInteger(afterStepId) || afterStepId < 0) return null
  const text = normalizeHandoffText(m[2]!)
  return text ? { afterStepId, text } : null
}

export type GenerateHandoffOptions = {
  stream: (request: Request, signal: AbortSignal) => AsyncIterable<StreamEvent>
  request: Request
  signal: AbortSignal
  now: () => number
  folder: string
  owner?: string | undefined
  timeoutMs?: number | undefined
}

/**
 * 发一次不带工具循环的纯文本交接请求。
 *
 * 失败或超时静默返回 null（记 runlog 后退回原卸载路径）；用户主动中止
 * （外层 signal.aborted）时直接返回 null，由调用方立刻感知并退出。
 */
export async function generateHandoff(opts: GenerateHandoffOptions): Promise<string | null> {
  if (opts.signal.aborted) return null
  const startedAt = opts.now()
  const timeoutMs = opts.timeoutMs ?? HANDOFF_TIMEOUT_MS
  const scoped = createScopedAbort(opts.signal, timeoutMs)
  let raw = ''
  let usage: Usage | null = null
  try {
    for await (const streamEv of opts.stream(opts.request, scoped.signal)) {
      if (streamEv.type === 'restart') {
        raw = ''
        usage = null
      } else if (streamEv.type === 'text_delta') {
        raw += streamEv.text
      } else if (streamEv.type === 'message_start' || streamEv.type === 'finish') {
        usage = streamEv.usage
      }
    }
    const text = normalizeHandoffText(raw)
    logHandoffResult(opts, {
      ok: text !== null,
      reason: text ? 'ok' : 'empty',
      chars: text?.length ?? 0,
      startedAt,
      usage,
    })
    return text
  } catch (error) {
    const reason = opts.signal.aborted ? 'aborted' : scoped.isTimedOut() ? 'timeout' : 'error'
    logHandoffResult(opts, {
      ok: false,
      reason,
      chars: 0,
      startedAt,
      usage,
      error: reason === 'error' ? String(error) : undefined,
    })
    return null
  } finally {
    scoped.dispose()
  }
}

function createScopedAbort(parent: AbortSignal, timeoutMs: number) {
  const controller = new AbortController()
  let timedOut = false
  // 入口先查预取消状态（教训：新信号漏已取消状态）
  if (parent.aborted) {
    controller.abort(parent.reason)
    return { signal: controller.signal, isTimedOut: () => false, dispose: () => {} }
  }
  const onParentAbort = () => controller.abort(parent.reason)
  parent.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`handoff timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onParentAbort)
    },
  }
}

function logHandoffResult(
  opts: GenerateHandoffOptions,
  r: {
    ok: boolean
    reason: string
    chars: number
    startedAt: number
    usage: Usage | null
    error?: string | undefined
  },
): void {
  const ownerField = opts.owner !== undefined ? { owner: opts.owner } : {}
  // 用量直接挂在 pre_compact_handoff 事件上，不另发 ev:'llm_usage'，避免
  // 混入主循环（要求必带 estimated）或副模型（限定 summary/merge/archiver）的统计口径
  logRun({
    ev: 'pre_compact_handoff',
    folder: opts.folder,
    ...ownerField,
    model: opts.request.model,
    ok: r.ok,
    reason: r.reason,
    chars: r.chars,
    ms: opts.now() - r.startedAt,
    ...(r.usage
      ? {
          input: r.usage.inputTokens,
          cacheRead: r.usage.cacheReadInputTokens,
          cacheWrite: r.usage.cacheCreationInputTokens,
          output: r.usage.outputTokens,
        }
      : {}),
    ...(r.error ? { error: r.error.slice(0, 200) } : {}),
  })
}
