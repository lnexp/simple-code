// Cursor 的会话解析（四家解析器里唯一的 SQLite 消费方，从
// import-external-parsers.mjs 拆出）。同样是无承诺的内部格式：
// 跑真数据报错时对着报错修这里，不要凭想象加防御。
//
// 收 Cursor 的 User 目录。2026-11-26 实测（当前版本）：聊天在
// globalStorage/state.vscdb（18.5GB，composerData 2342 个）；
// workspaceStorage/*/state.vscdb 的 cursorDiskKV 只剩工作区状态，composer
// 0 个——两个位置都扫。
//
// 会话属于哪个工作区（同日实测，详见 note cursor-composer-workspace-mapping）：
//   全局库 composerHeaders.workspaceId（缺 header 的旧会话：工作区库 ItemTable
//   'composer.composerData'.allComposers）→ workspaceStorage/<id>/workspace.json
//   → {folder} 单文件夹 / {workspace} 指向 .code-workspace（多根，每个文件夹都算）
//   workspaceStorage 下没有该 id 的（如 13 位时间戳 id 的窗口）没有目录记录。

import { copyFileSync, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dirs, mkSession } from './import-external-parsers.mjs'

// .code-workspace 是 JSONC（注释、尾逗号、字符串里的 URL 也带 //），借 core 已有的依赖解析
const { parse: parseJsonc } = createRequire(
  new URL('../packages/core/package.json', import.meta.url),
)('jsonc-parser')

const ms = (x) => (typeof x === 'number' ? x : typeof x === 'string' ? Date.parse(x) : 0) || 0
const str = (v) => (typeof v === 'string' ? v : Buffer.from(v).toString('utf8'))

function openCursorDb(file) {
  try {
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    // 库被占用时只读打开失败——拷 db/-wal/-shm 到临时目录再开。
    // 超大库（globalStorage 实测 18.5GB）不拷，直接报跳过
    const total = ['', '-wal', '-shm'].reduce(
      (n, s) => n + (existsSync(file + s) ? statSync(file + s).size : 0),
      0,
    )
    if (total > 2 * 1024 * 1024 * 1024)
      throw new Error(`库被占用且共 ${total} 字节，不拷贝——关掉 Cursor 再跑`)
    const tmp = mkdtempSync(join(tmpdir(), 'sc-cursor-'))
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(file + suffix)) copyFileSync(file + suffix, join(tmp, `db${suffix}`))
    }
    return new DatabaseSync(join(tmp, 'db'))
  }
}

const uriPath = (u) => decodeURIComponent(u.replace(/^file:\/\//, ''))

/** workspaceStorage/<id>/workspace.json → {dirs, extra}；没有该文件返回 null。
 * 多根工作区 Cursor 只记会话属于哪个工作区、不记属于里面哪个文件夹，
 * 所以每个文件夹都算。folders 也可写 uri（远程），本机数据只有 path */
function readWorkspace(wsDir) {
  const f = join(wsDir, 'workspace.json')
  if (!existsSync(f)) return null
  const j = JSON.parse(readFileSync(f, 'utf8'))
  if (typeof j.folder === 'string') {
    const p = uriPath(j.folder)
    return { dirs: [p], extra: [`目录：${p}`] }
  }
  if (typeof j.workspace !== 'string') return null
  const file = uriPath(j.workspace)
  if (!existsSync(file)) return { dirs: [], extra: [`多根工作区：${file}（文件已不存在）`] }
  const folders = (parseJsonc(readFileSync(file, 'utf8'))?.folders ?? [])
    .filter((x) => typeof x?.path === 'string')
    .map((x) => resolve(dirname(file), x.path))
  return { dirs: folders, extra: [`多根工作区：${file}`, `文件夹：${folders.join('、')}`] }
}

/** composerId → {ws, sub}。新版会话在全局库 composerHeaders；缺 header 的旧会话
 * 登记在工作区库 ItemTable 'composer.composerData' 的 allComposers */
function readOwners(globalFile, wsRoot) {
  const owners = new Map()
  if (globalFile) {
    const db = openCursorDb(globalFile)
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'composerHeaders'").get())
        for (const r of db
          .prepare('SELECT composerId, workspaceId, isSubagent FROM composerHeaders')
          .all())
          owners.set(r.composerId, { ws: r.workspaceId, sub: r.isSubagent === 1 })
    } finally {
      db.close()
    }
  }
  for (const id of dirs(wsRoot)) {
    const f = join(wsRoot, id, 'state.vscdb')
    if (!existsSync(f)) continue
    const db = openCursorDb(f)
    try {
      const v = db
        .prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'")
        .get()?.value
      for (const c of v ? (JSON.parse(str(v)).allComposers ?? []) : [])
        if (c?.composerId && !owners.has(c.composerId))
          owners.set(c.composerId, { ws: id, sub: false })
    } finally {
      db.close()
    }
  }
  return owners
}

/** 消息顺序以 composer 的 fullConversationHeadersOnly 为准（bubbleId 是 uuid，
 * 键序不是时间序）；headers 缺失时按 bubble 的 createdAt 排 */
function cursorMessages(db, composer, badRef) {
  const cid = composer.composerId
  const byId = new Map()
  for (const row of db
    .prepare('SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?')
    .all(`bubbleId:${cid}:`, `bubbleId:${cid};`)) {
    try {
      const bub = JSON.parse(str(row.value))
      if (bub?.bubbleId) byId.set(bub.bubbleId, bub)
    } catch {
      badRef.n++
    }
  }
  const headerIds = (composer.fullConversationHeadersOnly ?? [])
    .map((h) => h?.bubbleId)
    .filter(Boolean)
  const ordered =
    headerIds.length > 0
      ? headerIds.map((id) => byId.get(id)).filter(Boolean)
      : [...byId.values()].sort((a, b) => ms(a.createdAt) - ms(b.createdAt))
  const messages = []
  for (const bub of ordered) {
    const role = bub.type === 1 ? 'user' : bub.type === 2 ? 'assistant' : null
    const text = typeof bub.text === 'string' ? bub.text.trim() : ''
    if (!role || !text) continue
    messages.push({
      role,
      text,
      at: ms(bub.createdAt) ? new Date(ms(bub.createdAt)).toISOString() : null,
    })
  }
  return messages
}

/** 一个 state.vscdb 里的全部 composer → sessions（追加进 sessions）；
 * locate(composerId) 给出归属 {dirs, extra, sub} */
function importCursorDb(dbFile, label, sessions, locate) {
  const db = openCursorDb(dbFile)
  const badRef = { n: 0 }
  try {
    const composers = db
      .prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'",
      )
      .all()
    for (const row of composers) {
      let composer
      try {
        composer = JSON.parse(str(row.value))
      } catch {
        badRef.n++
        continue
      }
      if (!composer?.composerId) continue
      const where = locate(composer.composerId)
      if (where.sub) continue // 子代理会话跳过，与 CC 跳过 isSidechain 一致
      const messages = cursorMessages(db, composer, badRef)
      if (messages.length === 0) continue
      const s = mkSession(
        'cursor',
        `${label}/${composer.composerId}`,
        composer.composerId,
        `${label} state.vscdb composerData:${composer.composerId}`,
        messages,
        { mtimeMs: ms(composer.lastUpdatedAt) || ms(composer.createdAt), size: messages.length },
      )
      if (composer.name) s.title = String(composer.name).slice(0, 60)
      s.dirs = where.dirs
      s.extra = where.extra
      sessions.push(s)
    }
  } catch (e) {
    console.warn(`[import] cursor ${dbFile}: ${String(e).slice(0, 100)}`)
  } finally {
    db.close()
  }
  return badRef.n
}

export function scanCursor(userDir) {
  const wsRoot = join(userDir, 'workspaceStorage')
  const globalFile = join(userDir, 'globalStorage', 'state.vscdb')
  const hasGlobal = existsSync(globalFile)
  const owners = readOwners(hasGlobal ? globalFile : null, wsRoot)
  const wsInfo = new Map()
  /** fallbackWs：工作区库自己的 cursorDiskKV 里的 composer 默认属于该库 */
  const locate = (composerId, fallbackWs) => {
    const o = owners.get(composerId)
    const ws = o?.ws ?? fallbackWs
    if (!ws) return { dirs: [], extra: [], sub: false }
    if (!wsInfo.has(ws))
      wsInfo.set(
        ws,
        readWorkspace(join(wsRoot, ws)) ?? { dirs: [], extra: [`工作区：${ws}（无文件夹记录）`] },
      )
    return { ...wsInfo.get(ws), sub: o?.sub === true }
  }
  const sessions = []
  let bad = 0
  for (const ws of dirs(wsRoot)) {
    const f = join(wsRoot, ws, 'state.vscdb')
    if (existsSync(f)) bad += importCursorDb(f, ws, sessions, (id) => locate(id, ws))
  }
  if (hasGlobal)
    bad += importCursorDb(globalFile, 'globalStorage', sessions, (id) => locate(id, null))
  return { sessions, bad }
}
