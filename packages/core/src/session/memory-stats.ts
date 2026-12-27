import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { GLOBAL_CONFIG_PATH } from '../config/load.ts'
import { parseStamp } from '../tools/decay.ts'
import { dynIndexTokens, INDEX_LIMIT_TOKENS, namesInIndex } from '../tools/dyn-index.ts'
import { type NoteType, scanNoteFiles } from '../tools/note-files.ts'

/** 记忆面板的计数（docs/proposals/reflect-trigger.md §3.2）：真实可见性
 *  四元组，不是静态上限。可见 = 名字在动态记忆索引（.simple-code/index.md）
 *  整词在场——与 system prompt 常驻区、可达性检查同一套判定（tools/dyn-index.ts），
 *  不另写第二套。agent 当前眼中的索引要等到下个压缩点 reloadSystem 才换——
 *  差值即「已写未进索引」的真实状态 */
export type LibraryStat = { total: number; visible: number; hidden: number; superseded: number }
export type LastReflect = { date: string; theme: string }
export type MemoryStats = {
  /** 仅 general；五种 note 类型分别计数，不相互包含。 */
  notes: LibraryStat
  lessons: LibraryStat
  principles: LibraryStat
  goals: LibraryStat
  /** visible = 名字在动态记忆索引整词在场（wiki 目录节或其他节）的现行词条 */
  wikis: LibraryStat
  skills: number
  summaries: number
  /** 动态记忆索引的本地估算 token（dynIndexTokens，index.md 缺失 = 0）。
   *  注意是未乘模型校准系数的原值——上下文面板展示的是校准后的数，
   *  触发门槛（reflect-auto 的 size > INDEX_LIMIT_TOKENS）比的是这个原值 */
  indexTokens: number
  /** 自动反思触发上限（dyn-index.ts INDEX_LIMIT_TOKENS = 12_000） */
  indexLimit: number
  lastReflect: LastReflect | null
}

export function computeMemoryStats(
  root: string,
  globalDir: string = dirname(GLOBAL_CONFIG_PATH),
): MemoryStats {
  // 新旧目录的同类型同名副本按一个逻辑条目计数。
  const files = scanNoteFiles(root)
  const inIndex = namesInIndex(root)
  const stat = (type: NoteType): LibraryStat => {
    const group = files.filter((f) => f.type === type)
    const superseded = group.filter((f) => f.meta.status === 'superseded').length
    const visible = group.filter((f) => f.meta.status !== 'superseded' && inIndex(f.name)).length
    return { total: group.length, visible, hidden: group.length - visible - superseded, superseded }
  }
  return {
    notes: stat('general'),
    lessons: stat('lesson'),
    principles: stat('principle'),
    goals: stat('goal'),
    wikis: stat('wiki'),
    skills:
      countSkills(join(root, '.simple-code', 'skills')) + countSkills(join(globalDir, 'skills')),
    summaries: countSummaries(join(root, '.simple-code', 'memory', 'summaries')),
    indexTokens: dynIndexTokens(root),
    indexLimit: INDEX_LIMIT_TOKENS,
    lastReflect: lastReflectOf(root),
  }
}

const countSkills = (dir: string): number => {
  if (!existsSync(dir)) return 0
  return readdirSync(dir, { withFileTypes: true }).filter(
    (d) => (d.isDirectory() || d.isSymbolicLink()) && existsSync(join(dir, d.name, 'SKILL.md')),
  ).length
}

const countSummaries = (dir: string): number => {
  if (!existsSync(dir)) return 0
  return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.md')).length
}

/** 上次反思：优先 reflect.json 的 lastFinish（2026-12-08 event 下线后的唯一
 *  记法，vscode reflect-auto 的 recordReflectFinish 在反思轮正常结束时写——
 *  失败/被停的轮不写，口径天然 = 上次**成功**的反思）。没有 lastFinish 再
 *  回退扫旧 events 档：旧库的最后一搏，只读不写，旧档读尽即不再命中，
 *  此分支 2027 后可删 */
const latestReflect = (root: string): { at: number; theme: string } | null => {
  try {
    const saved = JSON.parse(readFileSync(join(root, '.simple-code', 'reflect.json'), 'utf8')) as {
      lastFinish?: unknown
      lastTheme?: unknown
    }
    if (typeof saved.lastFinish === 'string') {
      const at = parseStamp(saved.lastFinish)
      if (at !== null)
        return { at, theme: typeof saved.lastTheme === 'string' ? saved.lastTheme : '' }
    }
  } catch {
    // 无 reflect.json 或写坏：走旧档回退
  }
  const dir = join(root, '.simple-code', 'events')
  if (!existsSync(dir)) return null
  let best: { at: number; theme: string } | null = null
  for (const f of readdirSync(dir)) {
    if (!f.startsWith('memory-reflect-') || !f.endsWith('.md')) continue
    const path = join(dir, f)
    const m = /^created:\s*(.+)$/m.exec(readFileSync(path, 'utf8'))
    const at = (m !== null && Date.parse(m[1]!.trim())) || statSync(path).mtimeMs
    if (at > (best?.at ?? 0)) best = { at, theme: f.slice('memory-reflect-'.length, -'.md'.length) }
  }
  return best
}

/** 上次反思的时刻（ms）：自动反思门槛的起点之一（vscode reflect-auto.ts） */
export const lastReflectAt = (root: string): number | null => latestReflect(root)?.at ?? null

const lastReflectOf = (root: string): LastReflect | null => {
  const best = latestReflect(root)
  if (best === null) return null
  const d = new Date(best.at)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return { date: `${d.getFullYear()}-${mm}-${dd}`, theme: best.theme }
}
