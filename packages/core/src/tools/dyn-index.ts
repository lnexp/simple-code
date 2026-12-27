/**
 * 动态记忆索引（方案 §3–§6）：.simple-code/index.md
 * 是 note/goal/principle/lesson/skill/wiki 的**单一常驻源**，agent 维护。
 *
 * 它只是索引——每条一行「名字 — 一句话」（一句话 = note 头 description），
 * 作用是让 SC 知道有这回事，正文自己 read。权责划分：收录是代码的原子
 * 第二步（NOTE write 后机械 append 节尾，永不拒绝），整理归 agent
 * （apply_patch），压缩归反思任务（超 12k 自动派，压到 80%）。程序只做
 * 两个防呆检查（§5）：可达性（整词匹配）与总量，警告行进常驻区尾部。
 *
 * 换入时机是压缩点（session.ts readNotesIndex）——磁盘源段只在压缩点重读，
 * 保 prompt cache 前缀不变式；write 回执在当轮对话流里，补盲窗。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { estimateTextTokens } from '../loop/tokens.ts'
import { logRun } from '../runlog.ts'
import { type NoteType, nameBoundary, scanNoteFiles } from './note-files.ts'
import { listSkills } from './skill.ts'

/** 总量阈值（§2 账）：>100% 自动派反思压缩 */
export const INDEX_LIMIT_TOKENS = 12_000
/** 压缩目标：80%（锯齿波的下沿） */
export const INDEX_TARGET_TOKENS = 9_600

/** §3 六节，节名固定：程序（收录按节尾）与反思任务（解析与整理）都靠它 */
export const DYN_INDEX_SECTIONS = [
  'goal 目录',
  '原则目录',
  '教训',
  'note 索引',
  'skill 清单',
  'wiki 目录',
] as const

/** append 落节映射（2026-12-09 用户拍板：按类型落对应节，不再一律 note 索引——
 * 与读者对齐：growthRules 说「见教训节」、wiki 目录检查看「wiki 目录」节） */
export const SECTION_BY_TYPE: Record<NoteType, (typeof DYN_INDEX_SECTIONS)[number]> = {
  goal: 'goal 目录',
  principle: '原则目录',
  lesson: '教训',
  general: 'note 索引',
  wiki: 'wiki 目录',
}

/** system prompt 里动态记忆索引段的固定节标题（含前后空行）。session.ts 拼接
 *  与 regions.ts 切分共用这一个锚点——两处各写一份迟早漂移，拆区就拆歪了 */
export const DYN_INDEX_SECTION_HEADER =
  '\n\n## 动态记忆索引（.simple-code/index.md，agent 维护——只是索引：知道有这回事即可；正文按需 "$SIMPLE_CODE_NOTE" read <name> / "$SIMPLE_CODE_SKILL" read <name>；write 自动收录节尾，整理与压缩归反思任务）：\n\n'

export const dynIndexPath = (root: string): string => join(root, '.simple-code', 'index.md')

export function readDynIndex(root: string): string | null {
  try {
    return readFileSync(dynIndexPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** 估算 token。文件缺失 = 0（空库不触发任何阈值） */
export function dynIndexTokens(root: string): number {
  const content = readDynIndex(root)
  return content === null ? 0 : estimateTextTokens(content)
}

const entryLine = (name: string, description: string): string =>
  description === '' ? `- ${name}` : `- ${name} — ${description}`

/** listSkills 的行（name  [项目|用户]  描述）；空态提示与尾行挂钩不是技能 */
const SKILL_LINE = /^(\S+) {2}\[(?:项目|用户)\] {2}(.*)$/
function skillEntries(root: string): { name: string; description: string }[] {
  const out: { name: string; description: string }[] = []
  for (const line of listSkills(root)) {
    const m = SKILL_LINE.exec(line)
    if (m) out.push({ name: m[1]!, description: m[2]!.trim() })
  }
  return out
}

const liveNotes = (root: string) =>
  scanNoteFiles(root).filter((f) => f.meta.status !== 'superseded')

/** 初版机械收录（§3 迁移）：非 superseded 全列、名字 — description 直列，六节齐。
 * 落盘失败（只读工作区、磁盘满）不向调用方抛——session 建会话分支没有
 * try/catch，这里吞掉、logRun 后在内存里返回初版，渲染继续；index.md 仍缺，
 * 下个压缩点会再试落盘 */
export function bootstrapDynIndex(root: string): string {
  const files = liveNotes(root)
  const byType = (type: NoteType): string[] =>
    files.filter((f) => f.type === type).map((f) => entryLine(f.name, f.meta.description ?? ''))
  const section = (title: string, entries: string[]): string =>
    entries.length === 0 ? `## ${title}` : `## ${title}\n${entries.join('\n')}`
  const content = [
    '# 索引',
    section('goal 目录', byType('goal')),
    section('原则目录', byType('principle')),
    section('教训', byType('lesson')),
    section('note 索引', byType('general')),
    section(
      'skill 清单',
      skillEntries(root).map((s) => entryLine(s.name, s.description)),
    ),
    section('wiki 目录', byType('wiki')),
  ].join('\n\n')
  try {
    mkdirSync(dirname(dynIndexPath(root)), { recursive: true })
    writeFileSync(dynIndexPath(root), `${content}\n`, 'utf8')
  } catch (error) {
    logRun({ ev: 'index_bootstrap_fail', folder: root, error: String(error) })
  }
  return `${content}\n`
}

/**
 * 惰性迁移：缺文件时建初版。返回 null = 没有可进段的（不建文件）——纯
 * skills 不建：skills 今天本就不常驻，空 note 库凭空落盘没有读者；第一条
 * note write / 压缩点渲染时 bootstrap 自然带上它们。
 */
export function ensureDynIndex(root: string): string | null {
  const existing = readDynIndex(root)
  if (existing !== null) return existing
  return liveNotes(root).length === 0 ? null : bootstrapDynIndex(root)
}

/** 在指定节尾插一行（节尾 = 该节最后一个非空行后）。节头缺失时补节在文件末尾 */
function appendToSection(content: string, section: string, line: string): string {
  const lines = content.split('\n')
  const header = lines.indexOf(`## ${section}`)
  if (header < 0) return `${content.trimEnd()}\n\n## ${section}\n\n${line}\n`
  let end = lines.length
  for (let i = header + 1; i < lines.length; i++)
    if (/^## /.test(lines[i]!)) {
      end = i
      break
    }
  while (end > header + 1 && lines[end - 1]!.trim() === '') end--
  lines.splice(end, 0, ...(end === header + 1 ? ['', line] : [line]))
  return lines.join('\n')
}

/** 列表行的行首项名：剥 `- `/`* ` 与 `[[ ]]`，截到第一个 `—` 或全角 `：` */
function listItemName(line: string): string | null {
  const rest = /^[-*] (.+)$/.exec(line)?.[1]
  if (rest === undefined) return null
  let item = rest.trim()
  if (item.startsWith('[[')) item = item.slice(2)
  const cut = [item.indexOf('—'), item.indexOf('：')].filter((at) => at >= 0)
  if (cut.length > 0) item = item.slice(0, Math.min(...cut))
  return item.replaceAll(']]', '').trim()
}

/** append 的去重判据：目标节内是否已有一行以该名字开头的列表项 */
function entryListed(content: string, section: string, name: string): boolean {
  const lines = content.split('\n')
  const header = lines.indexOf(`## ${section}`)
  if (header < 0) return false
  for (let i = header + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i]!)) break
    if (listItemName(lines[i]!) === name) return true
  }
  return false
}

/**
 * 收录：NOTE write 的原子第二步，append「名字 — description」到按类型的
 * 节尾（SECTION_BY_TYPE）。永不拒绝（失败只 logRun，可达性检查兜底）。
 * 去重只认目标节内以该名字开头的列表项行——与可达性的整词口径（§5）
 * 故意不同：description、组行里提到都不算在场，宁可多一行也不静默漏；
 * 跨类型同名各落各节，互不挤掉。
 */
export function appendIndexEntry(
  root: string,
  name: string,
  description: string,
  type: NoteType,
): boolean {
  try {
    const existing = readDynIndex(root)
    // 缺文件：write 刚落的 note 文件已被初版 bootstrap 全量收进（含本条），
    // 不重复 append。空库走不到这（write 路径先落了 note 文件才轮到收录）
    if (existing === null) {
      ensureDynIndex(root)
      return true
    }
    const section = SECTION_BY_TYPE[type]
    if (entryListed(existing, section, name)) return true
    mkdirSync(dirname(dynIndexPath(root)), { recursive: true })
    writeFileSync(
      dynIndexPath(root),
      appendToSection(existing, section, entryLine(name, description)),
    )
    return true
  } catch (error) {
    logRun({ ev: 'index_append_fail', folder: root, error: String(error) })
    return false
  }
}

/** 名字是否整词在场（§5 可达性判定口径，memory-stats 的 visible 同源） */
export function namesInIndex(root: string): (name: string) => boolean {
  const content = readDynIndex(root)
  return (name) => content !== null && nameBoundary(name).test(content)
}

/**
 * 可达性（§5 检查一）：非 superseded 的 note 名（五类）+ skills 目录名，
 * vs 索引中出现过的名字，差集。整词匹配（nameBoundary）——note
 * `recall-cue-noise-demo` 在场不算词条 `recall` 在场。兜住 append
 * 失败、手改漏行、skill 新装未登记。
 */
export function indexMissingNames(root: string): string[] {
  const content = readDynIndex(root)
  if (content === null) return []
  const expected = new Set(liveNotes(root).map((f) => f.name))
  for (const s of skillEntries(root)) expected.add(s.name)
  return [...expected].filter((name) => !nameBoundary(name).test(content)).sort()
}

const kfmt = (tokens: number): string => `${(tokens / 1000).toFixed(1)}k`

/**
 * 压缩点渲染：index.md（标题降一级，嵌进 system 的 ## 段）+ 警告行（可达性
 * /总量超限）。null = 空库，不进段。警告 agent 可见、不阻塞、无硬拦截（§5）。
 */
export function renderDynIndexSection(root: string): string | null {
  const content = ensureDynIndex(root)
  if (content === null) return null
  const warnings: string[] = []
  const missing = indexMissingNames(root)
  if (missing.length > 0) {
    warnings.push(
      `⚠ 动态记忆索引缺录：${missing.join('、')}——收录失败或手改漏行，用 "$SIMPLE_CODE_APPLY_PATCH" 补「- 名字 — 一句话」行`,
    )
  }
  const est = estimateTextTokens(content)
  // 9.6k~12k 不警告（12-11 拍板降噪：某真库实测该区间警告连进 prompt 三天、
  // agent 从未据此动作，纯噪声）；「上次反思未达标」整条同批删除
  if (est > INDEX_LIMIT_TOKENS)
    warnings.push(`⚠ 动态记忆索引 ${kfmt(est)} / 12k，已超限——反思任务将自动派出压缩`)
  for (const message of warnings) logRun({ ev: 'index_warning', folder: root, message })
  const demoted = content.trim().replace(/^(#{1,5}) /gm, '#$1 ')
  return warnings.length === 0 ? demoted : `${demoted}\n${warnings.join('\n')}`
}
