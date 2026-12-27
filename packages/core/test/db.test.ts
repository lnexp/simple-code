import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { openDb, WAL_SIZE_LIMIT } from '../src/session/db.ts'
import { applyMigrations, SCHEMA } from '../src/session/schema.sql.ts'

const MB = 1024 * 1024
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

type Writer = { run(sql: string, ...params: string[]): void }

/**
 * 读者占着旧快照时写到超过上限 → 读者放手 → 攒够自动回写再写两笔
 * （回写完、下一笔从头复用时才截）。返回 [长到多大, 收尾后多大]
 */
function growThenRelease(path: string, w: Writer): [number, number] {
  const walSize = () => statSync(`${path}-wal`).size
  w.run('CREATE TABLE t (v TEXT)')
  const reader = new DatabaseSync(path)
  reader.exec('BEGIN')
  reader.prepare('SELECT count(*) FROM t').all()
  const blob = 'x'.repeat(4 * MB)
  for (let i = 0; i < 18; i++) w.run('INSERT INTO t VALUES (?)', blob)
  const grown = walSize()
  reader.exec('COMMIT')
  reader.close()
  for (let i = 0; i < 2; i++) w.run('INSERT INTO t VALUES (?)', blob)
  for (let i = 0; i < 2; i++) w.run('INSERT INTO t VALUES (?)', 'small')
  return [grown, walSize()]
}

describe('openDb 的 wal 上限（2026-11-26 某项目 wal 3.0G 不缩）', () => {
  it('长读事务撑大的 wal，读者放手后截回上限；对照：不设上限的连接一直停在最大', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-wal-'))
    dirs.push(dir)

    const db = openDb(join(dir, 'limited.db'))
    const [grown, after] = growThenRelease(join(dir, 'limited.db'), db)
    db.close()

    const rawPath = join(dir, 'raw.db')
    const raw = new DatabaseSync(rawPath)
    raw.exec('PRAGMA journal_mode = WAL')
    const [rawGrown, rawAfter] = growThenRelease(rawPath, {
      run: (sql, ...params) => raw.prepare(sql).run(...params),
    })
    raw.close()

    // 前提：两边都确实长过了上限，否则「截回」是空的
    expect(grown).toBeGreaterThan(WAL_SIZE_LIMIT)
    expect(rawGrown).toBeGreaterThan(WAL_SIZE_LIMIT)
    expect(after).toBeLessThanOrEqual(WAL_SIZE_LIMIT)
    // 不缩（放手后第一笔还追加在末尾，只会更大）
    expect(rawAfter).toBeGreaterThanOrEqual(rawGrown)
  })
})

describe('steps(turn_id) 索引（2026-11-28，large-db-bench 挂账的 indexStep 全表扫）', () => {
  /** steps_turn 的列名列表；索引不存在返回空数组 */
  const indexCols = (path: string): string[] => {
    const raw = new DatabaseSync(path)
    const rows = raw.prepare(`PRAGMA index_info(steps_turn)`).all() as { name: string }[]
    raw.close()
    return rows.map((r) => r.name)
  }

  it('新库：exec(SCHEMA) 后 steps_turn 建在 turn_id 上', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-idx-'))
    dirs.push(dir)
    const path = join(dir, 'new.db')
    const db = openDb(path)
    db.exec(SCHEMA)
    db.close()
    expect(indexCols(path)).toEqual(['turn_id'])
  })

  it('存量库（加索引之前建的）：升级后第一次开库自动补建，历史行不丢', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-idx-'))
    dirs.push(dir)
    const path = join(dir, 'old.db')
    // 老库形态：steps 表已存在、没有 steps_turn
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE steps (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id    INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      unloaded   INTEGER NOT NULL DEFAULT 0
    )`)
    old
      .prepare('INSERT INTO steps (turn_id, started_at) VALUES (?, ?)')
      .run(1, '2026-11-28T00:00:00Z')
    old.close()

    // 升级后的开库路径
    const db = openDb(path)
    db.exec(SCHEMA)
    db.close()

    expect(indexCols(path)).toEqual(['turn_id'])
    const check = new DatabaseSync(path)
    const n = (check.prepare('SELECT count(*) AS n FROM steps').get() as { n: number }).n
    check.close()
    expect(n).toBe(1)
  })

  it('summaries 性能索引：覆盖区间、在场行部分索引、指纹覆盖索引（列序即查询列序）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-idx-'))
    dirs.push(dir)
    const path = join(dir, 'new.db')
    const db = openDb(path)
    db.exec(SCHEMA)
    applyMigrations(db)
    db.close()
    const raw = new DatabaseSync(path)
    const cols = (name: string) =>
      (raw.prepare(`PRAGMA index_info(${name})`).all() as { name: string }[]).map((r) => r.name)
    expect(cols('summaries_covers')).toEqual(['owner', 'covers_from', 'covers_to'])
    expect(cols('summaries_in_context')).toEqual(['owner', 'covers_from', 'level'])
    expect(cols('summaries_fingerprint')).toEqual([
      'owner',
      'id',
      'level',
      'covers_from',
      'covers_to',
      'in_context',
      'status',
      'superseded_by',
      'parked',
    ])
    raw.close()
  })

  it('存量库：表在、这些索引被删掉 → 开库按迁移补建', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-idx-'))
    dirs.push(dir)
    const path = join(dir, 'old.db')
    const first = openDb(path)
    first.exec(SCHEMA)
    applyMigrations(first)
    first.exec(
      'DROP INDEX summaries_covers; DROP INDEX summaries_in_context; DROP INDEX summaries_status; DROP INDEX summaries_fingerprint;',
    )
    first.close()

    const db = openDb(path)
    db.exec(SCHEMA)
    applyMigrations(db)
    db.close()
    const raw = new DatabaseSync(path)
    const names = (
      raw
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'summaries_%' ORDER BY name`,
        )
        .all() as { name: string }[]
    ).map((r) => r.name)
    raw.close()
    expect(names).toEqual([
      'summaries_covers',
      'summaries_fingerprint',
      'summaries_in_context',
      'summaries_status',
    ])
  })
})

describe('老库缺 MIGRATIONS 补的列（2026-12-21 真机会话建立失败：no such column: parked）', () => {
  it('summaries 只有 task-v3 之前的列 → exec(SCHEMA)+applyMigrations 不炸，补列并建索引', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-old-'))
    dirs.push(dir)
    const path = join(dir, 'old.db')
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE summaries (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      level         INTEGER NOT NULL,
      covers_from   INTEGER NOT NULL,
      covers_to     INTEGER NOT NULL,
      text          TEXT NOT NULL,
      status        TEXT NOT NULL,
      in_context    INTEGER NOT NULL DEFAULT 0,
      superseded_by INTEGER REFERENCES summaries(id),
      head          TEXT,
      archive_path  TEXT,
      name          TEXT
    )`)
    old.close()

    const db = openDb(path)
    expect(() => {
      db.exec(SCHEMA)
      applyMigrations(db)
    }).not.toThrow()
    db.close()

    const raw = new DatabaseSync(path)
    const cols = (raw.prepare('PRAGMA table_info(summaries)').all() as { name: string }[]).map(
      (r) => r.name,
    )
    expect(cols).toContain('owner')
    expect(cols).toContain('parked')
    expect(cols).toContain('source')
    const names = (
      raw
        .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'summaries_%'`)
        .all() as { name: string }[]
    ).map((r) => r.name)
    raw.close()
    expect(names).toContain('summaries_covers')
    expect(names).toContain('summaries_in_context')
    expect(names).toContain('summaries_fingerprint')
  })
})
