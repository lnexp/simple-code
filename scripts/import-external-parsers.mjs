// 四家外部工具的历史解析器，每家一个 scan 函数，产出统一的 Session：
//   { key, srcStats, id, source, title, startedAt, endedAt messages }
// key/srcStats 给 manifest 去重，messages 只含 user/assistant 文本。
//
// 格式来源：CC/CX 的 jsonl、OC 的 storage 文件——全是**无承诺的内部格式**
// （CC 文档明说版本间会变）。跑真数据报错时对着报错修这里，不要凭想象加
// 防御。2026-11-26：尚未对真数据验证。Cursor 的解析在 import-external-cursor.mjs。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** jsonl → 记录数组；坏行跳过并计数（格式漂移时别让整次导入崩掉） */
function readJsonl(file) {
  const records = []
  let bad = 0
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {
      bad++
    }
  }
  return { records, bad }
}

export const dirs = (d) =>
  existsSync(d)
    ? readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    : []
function walkJsonl(d, acc = []) {
  if (!existsSync(d)) return acc
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walkJsonl(join(d, e.name), acc)
    else if (e.name.endsWith('.jsonl')) acc.push(join(d, e.name))
  }
  return acc
}

/** 统一成 {tool, key, id, source, title, startedAt, endedAt, messages, srcStats,
 * dirs}；dirs=会话归属的工作目录（工作区过滤用；空数组=没有目录记录，
 * Cursor 多根工作区会有多个） */
export function mkSession(tool, key, id, source, messages, srcStats) {
  const firstUser = messages.find((m) => m.role === 'user')
  return {
    tool,
    key,
    id,
    source,
    title: (firstUser?.text ?? '').replace(/\s+/g, ' ').slice(0, 60) || '(无标题)',
    startedAt: messages[0]?.at ?? null,
    endedAt: messages[messages.length - 1]?.at ?? null,
    messages,
    srcStats,
  }
}

// ---------- CC（Claude Code）----------
// ~/.claude/projects/<项目slug>/<sessionId>.jsonl。每行 {type, message:{role,
// content}, timestamp, isSidechain, isMeta}。只取 user/assistant 的 text 块，
// 工具调用/结果、子代理链、命令注入块跳过。

function ccText(r) {
  if (r?.type !== 'user' && r?.type !== 'assistant') return ''
  if (r.isSidechain || r.isMeta) return ''
  const c = r.message?.content
  const text =
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c
            .filter((p) => p?.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text)
            .join('\n\n')
        : ''
  const t = text.trim()
  if (/^<(command-|local-command|system-reminder)/.test(t)) return '' // CC 注入的命令/系统块
  return t
}

export function scanCC(projectsDir) {
  const sessions = []
  let bad = 0
  for (const proj of dirs(projectsDir)) {
    for (const name of jsonlNames(join(projectsDir, proj))) {
      const file = join(projectsDir, proj, name)
      const { records, bad: b } = readJsonl(file)
      bad += b
      const messages = []
      let cwd = null
      for (const r of records) {
        if (!cwd && typeof r?.cwd === 'string') cwd = r.cwd // 每行记录都带 cwd，取第一个
        const text = ccText(r)
        if (text) messages.push({ role: r.type, text, at: r.timestamp ?? null })
      }
      if (messages.length === 0) continue
      const st = statSync(file)
      const s = mkSession(
        'cc',
        join(proj, name),
        name.replace(/\.jsonl$/, ''),
        join(proj, name),
        messages,
        {
          mtimeMs: st.mtimeMs,
          size: st.size,
        },
      )
      s.dirs = cwd ? [cwd] : []
      if (cwd) s.extra = [`目录：${cwd}`]
      sessions.push(s)
    }
  }
  return { sessions, bad }
}

const jsonlNames = (d) =>
  existsSync(d)
    ? readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
        .map((e) => e.name)
    : []

// ---------- CX（Codex）----------
// ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl，归档在 ~/.codex/archived_sessions。
// 首行 session_meta，其余 response_item（message/function_call/reasoning/…）、
// event_msg、turn_context。只取 response_item 的 message——event_msg 与正文重复。

// 注入块前缀（2026-11-26 扫 77 个真实 rollout 归纳）：AGENTS 指令、环境
// 上下文、IDE 上下文、用户中断标记、子代理通知、文件引用。人写的 # 开头
// 消息（贴 markdown）不能误伤，所以用精确前缀不是模糊匹配
const CX_SKIP = [
  '# AGENTS',
  '<environment_context>',
  '<user_instructions>',
  '<turn_aborted>',
  '<subagent_notification>',
  '# Files mentioned by the user:',
  '# Context from my IDE setup',
]

function cxText(p) {
  if (p?.type !== 'message' || (p.role !== 'user' && p.role !== 'assistant')) return ''
  const text = (Array.isArray(p.content) ? p.content : [])
    .filter((c) => typeof c?.text === 'string')
    .map((c) => c.text)
    .join('\n\n')
    .trim()
  if (CX_SKIP.some((prefix) => text.startsWith(prefix))) return '' // 环境注入，不是人话
  return text
}

export function scanCX(codexDir) {
  const sessions = []
  let bad = 0
  for (const sub of ['sessions', 'archived_sessions']) {
    for (const file of walkJsonl(join(codexDir, sub))) {
      const { records, bad: b } = readJsonl(file)
      bad += b
      const messages = []
      let meta = null
      for (const r of records) {
        if (r?.type === 'session_meta') meta = r.payload
        const text = r?.type === 'response_item' ? cxText(r.payload) : ''
        if (text) messages.push({ role: r.payload.role, text, at: r.timestamp ?? null })
      }
      if (messages.length === 0) continue
      const st = statSync(file)
      const rel = file.slice(codexDir.length + 1)
      const s = mkSession(
        'cx',
        rel,
        (file.split('/').pop() ?? rel).replace(/\.jsonl$/, ''),
        rel,
        messages,
        {
          mtimeMs: st.mtimeMs,
          size: st.size,
        },
      )
      // fork 链：Codex 重试/续聊会 fork 出新 rollout，内容整段复制父会话。
      // 全部保留，fork 关系与目录写进文件头供读者甄别
      s.dirs = typeof meta?.cwd === 'string' ? [meta.cwd] : []
      s.extra = [
        meta?.cwd ? `目录：${meta.cwd}` : '',
        meta?.forked_from_id ? `fork 自：${meta.forked_from_id}` : '',
      ].filter(Boolean)
      sessions.push(s)
    }
  }
  return { sessions, bad }
}

// ---------- OC（OpenCode）----------
// 新版（1.14+，2026-11-26 实测）是单库 opencode.db：session/message/part
// 三张表，data 列装 JSON（{role}/{type,text}），时间是 ms 纪元。老版本的
// storage/*.json 布局已不存在，不兼容。

function ocMessages(db, sid, badRef) {
  const messages = []
  const getParts = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created')
  for (const m of db
    .prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created')
    .all(sid)) {
    let md
    try {
      md = JSON.parse(String(m.data))
    } catch {
      badRef.n++
      continue
    }
    if (!md || (md.role !== 'user' && md.role !== 'assistant')) continue
    const text = getParts
      .all(m.id)
      .map((p) => {
        try {
          return JSON.parse(String(p.data))
        } catch {
          badRef.n++
          return null
        }
      })
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n\n')
      .trim()
    if (text)
      messages.push({
        role: md.role,
        text,
        at: md.time?.created ? new Date(md.time.created).toISOString() : null,
      })
  }
  return messages
}

export function scanOC(ocDir) {
  const dbFile = join(ocDir, 'opencode.db')
  if (!existsSync(dbFile)) return { sessions: [], bad: 0 }
  const db = new DatabaseSync(dbFile, { readOnly: true })
  const sessions = []
  const badRef = { n: 0 }
  try {
    for (const row of db
      .prepare('SELECT id, title, directory, time_created, time_updated FROM session')
      .all()) {
      const messages = ocMessages(db, row.id, badRef)
      if (messages.length === 0) continue
      const s = mkSession('oc', row.id, row.id, `opencode.db session:${row.id}`, messages, {
        mtimeMs: row.time_updated ?? 0,
        size: messages.length,
      })
      if (row.title) s.title = String(row.title).slice(0, 60)
      s.startedAt = row.time_created ? new Date(row.time_created).toISOString() : s.startedAt
      s.endedAt = row.time_updated ? new Date(row.time_updated).toISOString() : s.endedAt
      s.dirs = typeof row.directory === 'string' ? [row.directory] : []
      s.extra = row.directory ? [`目录：${row.directory}`] : []
      sessions.push(s)
    }
  } finally {
    db.close()
  }
  return { sessions, bad: badRef.n }
}
