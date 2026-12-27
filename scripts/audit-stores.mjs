// 真库开库巡检（2026-12-21）：把本机所有 state.db 拷到临时目录跑一遍
// openStore（SCHEMA + MIGRATIONS + 开库读），再和当前代码建出的参照库对列，
// 验证改动没有在老库上炸「no such column」这类开库/查询错误。
//
// 为什么用副本：openStore 会跑 MIGRATIONS 与启动自愈写操作，不能碰真库；
// 副本放 os.tmpdir()，不写工作区（工作区里出现 .simple-code/memory 路径会
// 被 SC 的 bash 审批拦下）。发现失败时保留该库副本目录方便复查。
//
// 用法：node scripts/audit-stores.mjs [--roots <目录1,目录2>] [--max-mb 200]
// 默认扫描当前目录下深度 ≤6 的 .simple-code/memory/state.db；要扫多个
// 根用 --roots 传（逗号分隔，~/ 开头会展开到主目录）；
// 超过 --max-mb 的库跳过（GB 级大库请另做只读列比对）；任一库失败退出码 1。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const { openStore } = await import(
  new URL('../packages/core/src/session/store.ts', import.meta.url).href
)

const MAX_DEPTH = 6
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', '.vscode', 'target'])

function argValue(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}

const roots = argValue('--roots', process.cwd())
  .split(',')
  .map((p) => {
    const t = p.trim()
    return t.startsWith('~/') ? join(homedir(), t.slice(2)) : resolve(t)
  })
  .filter((p) => p !== '' && existsSync(p))
const maxBytes = Number(argValue('--max-mb', '200')) * 1024 * 1024

/** 收集 root 下所有 <project>/.simple-code/memory/state.db */
function findDbs(root) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.name === '.simple-code') {
        const db = join(full, 'memory', 'state.db')
        if (existsSync(db)) out.push(db)
        continue
      }
      if (SKIP_DIRS.has(entry.name)) continue
      walk(full, depth + 1)
    }
  }
  walk(root, 0)
  return out
}

/** 每张表的列名集合（readOnly 打开，不触发任何迁移） */
function tableColumns(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
    const out = new Map()
    for (const { name } of tables) {
      const cols = db.prepare(`PRAGMA table_info("${name.replaceAll('"', '""')}")`).all()
      out.set(name, new Set(cols.map((c) => c.name)))
    }
    return out
  } finally {
    db.close()
  }
}

const pretty = (p) => p.replace(homedir(), '~')
const dbs = roots.flatMap(findDbs).sort()
console.log(`扫描根：${roots.map(pretty).join(', ')}，找到 ${dbs.length} 个 state.db`)

// 当前代码建出的「满列」参照库：比对副本迁移后是否还缺列（缺列迟早炸查询）
const refBase = mkdtempSync(join(tmpdir(), 'sc-store-ref-'))
const refStore = openStore(refBase)
refStore.close()
const reference = tableColumns(join(refBase, '.simple-code', 'memory', 'state.db'))
rmSync(refBase, { recursive: true, force: true })

let ok = 0
let skipped = 0
let failed = 0
for (const dbPath of dbs) {
  const size = statSync(dbPath).size
  if (size > maxBytes) {
    skipped++
    console.log(
      `SKIP ${pretty(dbPath)} (${(size / 1024 / 1024).toFixed(1)}MB > ${maxBytes / 1024 / 1024}MB)`,
    )
    continue
  }
  const base = mkdtempSync(join(tmpdir(), 'sc-store-audit-'))
  const memDir = join(base, '.simple-code', 'memory')
  mkdirSync(memDir, { recursive: true })
  const copy = join(memDir, 'state.db')
  try {
    copyFileSync(dbPath, copy)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, copy + suffix)
    }
    const store = openStore(base)
    store.close()
    const got = tableColumns(copy)
    const missing = []
    for (const [table, cols] of reference) {
      const have = got.get(table) ?? new Set()
      for (const col of cols) if (!have.has(col)) missing.push(`${table}.${col}`)
    }
    if (missing.length > 0) throw new Error(`迁移后仍缺列：${missing.join(', ')}`)
    rmSync(base, { recursive: true, force: true })
    ok++
    console.log(`ok   ${pretty(dbPath)} (${(size / 1024 / 1024).toFixed(1)}MB)`)
  } catch (error) {
    failed++
    console.log(`FAIL ${pretty(dbPath)}: ${error instanceof Error ? error.message : String(error)}`)
    console.log(`     副本保留在 ${base}`)
  }
}
console.log(`\n合计：${ok} 通过，${failed} 失败，${skipped} 跳过`)
process.exit(failed > 0 ? 1 : 0)
