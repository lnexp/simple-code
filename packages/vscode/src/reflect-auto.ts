/**
 * 自动反思（动态记忆索引方案 §6 + 助手版方案
 * §5.3 双触发）：任何任务开始一轮时查触发条件，满足就派反思任务——与
 * 记忆面板的反思按钮同一个入口（tasks.dispatch：via 'user'，不回调、有
 * 完成提醒）。
 * - 索引超限（所有目录）：索引 >12k 且比防循环基准大。
 * - 台账增量（仅助手目录，isAssistant）：inbox.jsonl 自基准新增 ≥100 条
 *   且距上次反思 ≥24h——助手目录平时不写大量 note，只靠索引超限可能连续
 *   数周不触发（M3 §1 现状实查），用台账增量补驱动。
 *
 * 不用定时器也不用轮数：素材只在人用 SC 时增长，门槛只看**索引状态**
 * （2026-12-08 起，24h+30 轮时间门槛退役——防遗漏职能由压缩点检查接管，
 * 连续防遗漏优于定期离散扫）。挂开轮不挂轮末：轮末人可能马上关窗口，
 * 反思跑一半就断。
 *
 * 防循环（§6「派发点与防循环」，12-11 订正）：派发条件 = 索引 > 12k **且**
 * > 基准——上次正常收尾（lastFinish 不早于 lastStart）取 finishSize；没压
 * 下来、出错、被停、还没跑完的取 startSize，都要等有新收录（索引变大）
 * 才再派，不形成每轮重派。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  dynIndexTokens,
  INDEX_LIMIT_TOKENS,
  INDEX_TARGET_TOKENS,
  localStamp,
  logRun,
  parseStamp,
} from '@simple-code/core'
import { reflectTaskBook } from './reflect.ts'
import type { TaskCenter } from './tasks.ts'

/** = REFLECT_TASK_BOOK 首行（reflect.test.ts 锁定）：tasks 拿它当任务名 */
export const REFLECT_NAME = '反思'

/** 台账增量触发（M3 §5.3，仅助手目录）：真机 9 天 1459 条、工作日日均
 *  150~340 条 → 满 100 条约 1~2 个工作日触发一次，周末低流量不空转 */
export const ASSISTANT_INBOX_STEP = 100
/** 冷却期：距上次反思（start/finish 取晚者）至少 24h，高频群聊一天不连派两次 */
export const ASSISTANT_REFLECT_COOLDOWN_MS = 24 * 60 * 60 * 1000

/** inbox.jsonl 非空行计数（台账增量触发的输入）。ENOENT/读错 = 0（容错
 *  同 dynIndexTokens：没台账的助手目录当增量 0，不挡也不触发） */
export function countInboxLines(folder: string): number {
  try {
    return readFileSync(join(folder, 'inbox.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '').length
  } catch {
    return 0
  }
}

const kfmt = (tokens: number): string => `${(tokens / 1000).toFixed(1)}k`

/** 派出反思时记的：防循环基准（startSize）与「上次派出时刻」（lastStart） */
const stateFile = (folder: string): string => join(folder, '.simple-code', 'reflect.json')

export function lastReflectStart(folder: string): number | null {
  try {
    const saved = JSON.parse(readFileSync(stateFile(folder), 'utf8')) as { lastStart?: unknown }
    return typeof saved.lastStart === 'string' ? parseStamp(saved.lastStart) : null
  } catch {
    return null // 没有或写坏了：当没派过，代价是最多多跑一次反思
  }
}

/** 写 reflect.json 一律保留既有字段（startSize/finishSize 跨派出存活，防循环要读） */
function writeReflectState(folder: string, patch: Record<string, unknown>): void {
  const path = stateFile(folder)
  let prev: Record<string, unknown> = {}
  try {
    prev = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    // 没有（首次反思）或写坏：全量重建
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`, 'utf8')
}

/** 不抛：记不下来的代价同 lastReflectStart，不该挡住派任务。
 *  startInboxLines 只在助手目录传（编码项目不无谓多出字段） */
export function recordReflectStart(
  folder: string,
  startSize: number,
  startInboxLines?: number,
): void {
  try {
    writeReflectState(folder, {
      lastStart: localStamp(),
      startSize,
      ...(startInboxLines !== undefined ? { startInboxLines } : {}),
    })
  } catch (error) {
    logRun({ ev: 'reflect_record_fail', folder, error: String(error) })
  }
}

/** 反思一轮正常结束后记收尾（2026-12-08 event 下线后 lastFinish 的唯一来源）：
 *  保留其余字段，追加 lastFinish（此刻）、lastTheme（报告首行「主题：<机制名>」
 *  提取，没按约定写就落空串——如实反映，不猜）、finishSize（此刻的索引估算，
 *  taskRoundDone 终检的量）与 metTarget（是否压进 80%）。写坏或缺失都当从零建：
 *  同 lastReflectStart 的容错哲学，读侧自会兜住 */
export function recordReflectFinish(
  folder: string,
  report: string,
  finishInboxLines?: number,
): void {
  try {
    const finishSize = dynIndexTokens(folder)
    const theme = /^主题[:：]\s*(.+)$/m.exec(report)?.[1]?.trim() ?? ''
    writeReflectState(folder, {
      lastFinish: localStamp(),
      lastTheme: theme,
      finishSize,
      metTarget: finishSize <= INDEX_TARGET_TOKENS,
      ...(finishInboxLines !== undefined ? { finishInboxLines } : {}),
    })
  } catch (error) {
    logRun({ ev: 'reflect_record_fail', folder, error: String(error) })
  }
}

type ReflectMarks = {
  startSize: number | null
  finishSize: number | null
  /** 派发守卫直接比的防循环基准（无/坏档按 0） */
  baseline: number
  startInboxLines: number | null
  finishInboxLines: number | null
  /** 台账增量的防循环基准（同 baseline 语义：正常收尾取 finish，否则 start） */
  inboxBaseline: number
  /** 上次反思时刻（start/finish 取晚者）的毫秒时间戳；从未反思 = 0 */
  lastReflectAt: number
}

/** 防循环基准（12-11 订正，原 max 写法使成功压缩后门槛停在压缩前大小）：
 *  上次正常收尾（lastFinish 可解析且不早于 lastStart；lastStart 缺失或
 *  解析不了视为更早）→ finishSize；否则（没压下来、出错、被停、还没
 *  跑完）→ startSize。无/坏档一律按 0 */
export function readReflectMarks(folder: string): ReflectMarks {
  try {
    const saved = JSON.parse(readFileSync(stateFile(folder), 'utf8')) as {
      startSize?: unknown
      finishSize?: unknown
      lastStart?: unknown
      lastFinish?: unknown
      startInboxLines?: unknown
      finishInboxLines?: unknown
    }
    const startSize = typeof saved.startSize === 'number' ? saved.startSize : null
    const finishSize = typeof saved.finishSize === 'number' ? saved.finishSize : null
    const lastStart = typeof saved.lastStart === 'string' ? parseStamp(saved.lastStart) : null
    const lastFinish = typeof saved.lastFinish === 'string' ? parseStamp(saved.lastFinish) : null
    const startInboxLines = typeof saved.startInboxLines === 'number' ? saved.startInboxLines : null
    const finishInboxLines =
      typeof saved.finishInboxLines === 'number' ? saved.finishInboxLines : null
    const finished = lastFinish !== null && lastFinish >= (lastStart ?? 0)
    return {
      startSize,
      finishSize,
      baseline: (finished ? finishSize : startSize) ?? 0,
      startInboxLines,
      finishInboxLines,
      inboxBaseline: (finished ? (finishInboxLines ?? startInboxLines) : startInboxLines) ?? 0,
      lastReflectAt: Math.max(lastStart ?? 0, lastFinish ?? 0),
    }
  } catch {
    return {
      startSize: null,
      finishSize: null,
      baseline: 0,
      startInboxLines: null,
      finishInboxLines: null,
      inboxBaseline: 0,
      lastReflectAt: 0,
    }
  }
}

export type AutoReflectDeps = {
  folder: string
  tasks: Pick<TaskCenter, 'listOverview' | 'close' | 'dispatch'>
  /** 助手目录才启用台账增量触发与助手版任务书（M3 §5.3）。缺省 false：
   *  单测不依赖本机真实 ~/.simple-code/assistant/config.json */
  isAssistant?: boolean
  /** 可注入时钟（冷却期单测控时），缺省 Date.now */
  now?: () => number
}

/** 返回给 session 的 onTurnStart / onIndexRendered（同一个函数）。索引没
 *  超限时只读一个小文件，不调模型；关旧任务、派新任务都不等（不耽误这一轮） */
export function createAutoReflect(deps: AutoReflectDeps): () => void {
  const now = deps.now ?? Date.now
  const check = async (): Promise<void> => {
    const size = dynIndexTokens(deps.folder)
    const marks = readReflectMarks(deps.folder)
    const indexDue = size > INDEX_LIMIT_TOKENS && size > marks.baseline
    // 台账增量只在助手目录查（M3 §5.3：编码项目绝不读 inbox.jsonl）；
    // 索引超限时它让位——压缩也是反思，台账增量等下一轮
    let inboxLines: number | undefined
    let delta = 0
    let inboxDue = false
    if (deps.isAssistant === true) {
      inboxLines = countInboxLines(deps.folder)
      delta = inboxLines - marks.inboxBaseline
      inboxDue =
        !indexDue &&
        delta >= ASSISTANT_INBOX_STEP &&
        now() - marks.lastReflectAt >= ASSISTANT_REFLECT_COOLDOWN_MS
    }
    if (!indexDue && !inboxDue) return
    const old = deps.tasks.listOverview().find((t) => t.name === REFLECT_NAME)
    if (old?.status === 'running') return
    // 先记再关再派：关或派失败也要等索引变大才再试，不在之后每一轮重来。
    // 记在第一个 await 之前（同步段）：主任务和任务同时开轮时，后一个
    // 检查看得见这条记录，不会派出两个——别在这之前加 await
    // （助手目录 indexDue 也记 startInboxLines：压完索引不立刻又被台账
    // 阈值再派一次，增量从这次派出重新算）
    recordReflectStart(deps.folder, size, inboxLines)
    const log = {
      ev: 'reflect_auto',
      folder: deps.folder,
      size,
      trigger: indexDue ? ('index' as const) : ('inbox' as const),
    }
    if (old !== undefined) {
      // 停着的旧反思先关（关闭即归档，不丢）——同按钮的「关闭并重开」
      const closed = await deps.tasks.close(REFLECT_NAME, 'auto')
      if (!closed.ok) {
        logRun({ ...log, error: `关闭旧反思任务失败：${closed.error ?? ''}` })
        return
      }
    }
    // 传给任务书的台账起点必须取「本次 recordReflectStart 写入前」的上次完成
    // 位置（finishInboxLines ?? 0），否则首次/上次未收尾时 startInboxLines 已
    // 被写成本次总行数，任务书会算出 0 条增量
    const inboxFrom = (marks.finishInboxLines ?? 0) + 1
    const tail = triggerTail({
      isAssistant: deps.isAssistant === true,
      indexDue,
      size,
      delta,
      inboxLines,
      inboxFrom,
    })
    const error = await deps.tasks.dispatch(
      `${reflectTaskBook(deps.isAssistant === true)}\n\n${tail}`,
    )
    logRun({
      ...log,
      ...(indexDue ? {} : { inboxLines, delta }),
      replaced: old !== undefined,
      ...(error !== null ? { error } : {}),
    })
  }

  return () => {
    void check().catch((error: unknown) =>
      logRun({ ev: 'reflect_auto', folder: deps.folder, error: String(error) }),
    )
  }
}

/** 触发原因尾行：编码项目零改动（原句原样）；助手目录对齐其任务书的
 *  分流措辞（「盘点事与人」/「整理项目全景与人物档案」） */
function triggerTail(p: {
  isAssistant: boolean
  indexDue: boolean
  size: number
  delta: number
  inboxLines: number | undefined
  inboxFrom: number
}): string {
  if (p.indexDue) {
    const head = `本轮触发原因：动态记忆索引超限（当前 ${kfmt(p.size)} / 12k）——以压缩为主：先 cp 快照到 .simple-code/tmp/，只用 apply_patch 把索引压到 ≤9.6k（名字写全、不缩写）`
    return p.isAssistant ? `${head}，盘点事与人可跳过。` : `${head}，轻扫与词条可跳过。`
  }
  return `本轮触发原因：个人助手台账增量（inbox.jsonl 第 ${p.inboxFrom} 行起，新增 ${p.delta} 条，共 ${p.inboxLines} 条）——整理项目全景与高频对接人协作档案（若索引超 80% 顺手压到 ≤9.6k）。`
}
