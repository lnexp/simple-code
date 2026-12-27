import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { applyEdits, modify, type ParseError, parse } from 'jsonc-parser'

/**
 * 个人助手配置（~/.simple-code/assistant/config.json）的表单化读写
 * （12-07 用户批准设置页加「个人助手」分区）。读侧是投影（字段级回落，
 * 语义对齐网关侧 readAssistantConfig——那边非法整个不跑，这边逐字段回
 * 默认给表单显示）；写侧是宿主守卫（校验不过整条拒绝，settings-write 同款）。
 *
 * 本文件**自包含**（jsonc 细节本地定义）：settings-edit.ts 要 import 这里的
 * readAssistantForm 填 SettingsView.assistant，再反向 import 它的 parseRoot
 * 会成环——解析与格式化各留一份小的。
 */

/** 用户级助手配置的默认位置（与网关读的同一份） */
export const ASSISTANT_CONFIG_PATH = join(homedir(), '.simple-code', 'assistant', 'config.json')

/** 设置页「个人助手」分区的数据形态：字段全带、已回落——表单直接用 */
export type AssistantFormView = {
  path: string
  enabled: boolean
  folder: string
  /** HH:MM（24 小时制） */
  hours: { start: string; end: string }
  /** ISO 星期（1=周一…7=周日） */
  workdays: number[]
  groupWhitelist: string[]
  groupMaxMembers: number
  pollMinutes: number
}

/** 设置页的一个写操作：部分字段更新——带哪个改哪个，其余键不动 */
export type EditAssistantOp = {
  op: 'editAssistant'
  enabled?: boolean
  folder?: string
  hours?: { start: string; end: string }
  workdays?: number[]
  groupWhitelist?: string[]
  groupMaxMembers?: number
  pollMinutes?: number
}

/** 与 gateway-assistant.ts 的 parseHm 同一条正则 */
const HH_MM = /^([01]?\d|2[0-3]):([0-5]\d)$/
const hmMin = (v: string): number | null => {
  const m = HH_MM.exec(v)
  return m === null ? null : Number(m[1]) * 60 + Number(m[2])
}

/** jsonc modify 的格式化选项：与 settings-jsonc FMT 同款（2 空格缩进） */
const FMT = { formattingOptions: { insertSpaces: true, tabSize: 2 } }

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const DEFAULT_HOURS = { start: '09:00', end: '22:00' }

/** 读出分区视图。不抛——文件不存在/坏 JSON 都回全默认形态（页面从零创建） */
export async function readAssistantForm(path: string): Promise<AssistantFormView> {
  let j: unknown
  try {
    j = parse(await readFile(path, 'utf8'), undefined, { allowTrailingComma: true })
  } catch {
    return { path, ...defaults() }
  }
  if (!isObj(j)) return { path, ...defaults() }
  const h = isObj(j.hours) ? j.hours : {}
  const raw = (v: unknown): string | null => (typeof v === 'string' ? v : null)
  const start = raw(h.start)
  const end = raw(h.end)
  const workdays = Array.isArray(j.workdays)
    ? [...new Set(j.workdays.filter((x): x is number => typeof x === 'number' && x >= 1 && x <= 7))]
    : undefined
  return {
    path,
    enabled: j.enabled === true,
    folder: typeof j.folder === 'string' ? j.folder : '',
    hours: start === null || end === null ? { ...DEFAULT_HOURS } : { start, end },
    workdays: workdays ?? [1, 2, 3, 4, 5, 6, 7],
    groupWhitelist: Array.isArray(j.groupWhitelist)
      ? j.groupWhitelist.filter((x): x is string => typeof x === 'string' && x !== '')
      : [],
    groupMaxMembers:
      typeof j.groupMaxMembers === 'number' && j.groupMaxMembers >= 1 ? j.groupMaxMembers : 30,
    pollMinutes: typeof j.pollMinutes === 'number' && j.pollMinutes >= 1 ? j.pollMinutes : 5,
  }
}

function defaults(): Omit<AssistantFormView, 'path'> {
  return {
    enabled: false,
    folder: '',
    hours: { ...DEFAULT_HOURS },
    workdays: [1, 2, 3, 4, 5, 6, 7],
    groupWhitelist: [],
    groupMaxMembers: 30,
    pollMinutes: 5,
  }
}

/** 校验并归一 edit 里带的字段。非法抛 Error（文案给用户看），整条拒绝 */
function validFields(edit: EditAssistantOp): Partial<Omit<EditAssistantOp, 'op'>> {
  const out: Partial<Omit<EditAssistantOp, 'op'>> = {}
  if (edit.enabled !== undefined) {
    if (typeof edit.enabled !== 'boolean') throw new Error('enabled 要是布尔')
    out.enabled = edit.enabled
  }
  if (edit.folder !== undefined) {
    if (typeof edit.folder !== 'string' || edit.folder.trim() === '')
      throw new Error('工作目录必填（助手的绝对路径，如 ~/Code/assistant）')
    // ~ 开头展开成绝对路径：folder 在网关侧与窗口 root 原样精确比较
    // （角色段注入、推送过滤、xtask 来源校验同口径），照 placeholder 填
    // ~/Code/assistant 不展开会静默失效（task-bin 94f7693 同款）
    out.folder = edit.folder.trim().replace(/^~(?=\/|$)/, homedir())
  }
  if (edit.hours !== undefined) {
    const h = edit.hours
    if (!isObj(h) || typeof h.start !== 'string' || typeof h.end !== 'string')
      throw new Error('工作时段要 HH:MM（24 小时制），如 09:00')
    const start = h.start.trim()
    const end = h.end.trim()
    if (HH_MM.test(start) === false || HH_MM.test(end) === false)
      throw new Error('工作时段要 HH:MM（24 小时制），如 09:00')
    const s = hmMin(start)
    const e = hmMin(end)
    // start >= end 写进去 readAssistantConfig 读不出（网关静默不跑），写侧拦
    if (s === null || e === null || s >= e) throw new Error('结束时间要晚于开始时间')
    out.hours = { start, end }
  }
  if (edit.workdays !== undefined) {
    if (!Array.isArray(edit.workdays)) throw new Error('工作日要是数字数组（1=周一…7=周日）')
    const days = [...new Set(edit.workdays)]
    for (const d of days)
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 7)
        throw new Error('工作日只能选 1-7（1=周一…7=周日）')
    if (days.length === 0) throw new Error('至少选一个工作日')
    out.workdays = days
  }
  if (edit.groupWhitelist !== undefined) {
    if (!Array.isArray(edit.groupWhitelist)) throw new Error('群白名单要是字符串数组')
    for (const x of edit.groupWhitelist)
      if (typeof x !== 'string' || x.trim() === '') throw new Error('群白名单里不能有空项')
    out.groupWhitelist = edit.groupWhitelist.map((x) => (x as string).trim())
  }
  if (edit.groupMaxMembers !== undefined) {
    if (
      typeof edit.groupMaxMembers !== 'number' ||
      !Number.isInteger(edit.groupMaxMembers) ||
      edit.groupMaxMembers < 1
    )
      throw new Error('大群人数上限要正整数（超过它的群只收 @我）')
    out.groupMaxMembers = edit.groupMaxMembers
  }
  if (edit.pollMinutes !== undefined) {
    if (
      typeof edit.pollMinutes !== 'number' ||
      !Number.isInteger(edit.pollMinutes) ||
      edit.pollMinutes < 1
    )
      throw new Error('轮询间隔要正整数（分钟）')
    out.pollMinutes = edit.pollMinutes
  }
  return out
}

/** JSONC 文本 → 根对象。坏文本回给用户看的错误文案（与 settings-edit 的
 *  parseRoot 同语义，本地留一份避免 import 成环） */
function parseAssistantRoot(text: string, path: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const parsed = parse(text, errors, { allowTrailingComma: true })
  if (
    parsed === undefined ||
    errors.length > 0 ||
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed)
  )
    throw new Error(`${path} 不是合法的 JSON，设置页改不了——先在编辑器里修好它`)
  return parsed as Record<string, unknown>
}

/** 纯文本版写操作（不经 fs），测试直接喂字符串 */
export function applyAssistantEdit(
  text: string | null,
  path: string,
  edit: EditAssistantOp,
): string {
  const fields = validFields(edit)
  const provided = Object.keys(fields)
  if (provided.length === 0) throw new Error('没有要改的字段')
  if (text === null) return `${JSON.stringify(fields, null, 2)}\n`
  parseAssistantRoot(text, path) // 坏文件先拦，不做半截写
  let out = text
  const set = (at: (string | number)[], v: unknown): void => {
    out = applyEdits(out, modify(out, at, v, FMT))
  }
  if (fields.enabled !== undefined) set(['enabled'], fields.enabled)
  if (fields.folder !== undefined) set(['folder'], fields.folder)
  if (fields.hours !== undefined) {
    set(['hours', 'start'], fields.hours.start)
    set(['hours', 'end'], fields.hours.end)
  }
  if (fields.workdays !== undefined) set(['workdays'], fields.workdays)
  if (fields.groupWhitelist !== undefined) set(['groupWhitelist'], fields.groupWhitelist)
  if (fields.groupMaxMembers !== undefined) set(['groupMaxMembers'], fields.groupMaxMembers)
  if (fields.pollMinutes !== undefined) set(['pollMinutes'], fields.pollMinutes)
  return out
}

/** 落盘一个写操作（settings-write 的 applySettingsEdit 分流到这里）。不存在
 *  新建（mode 600，与明文密钥先例同款）；已存在保持用户自己的权限 */
export async function writeAssistantEdit(path: string, edit: EditAssistantOp): Promise<void> {
  let text: string | null
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    text = null
  }
  const next = applyAssistantEdit(text, path, edit)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, next, text === null ? { mode: 0o600 } : {})
}
