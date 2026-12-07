// 把外部工具（CC / CX / OC / Cursor）的历史对话导成 markdown，放进
// .simple-code/imports/<tool>/，给 SC 的 agent 读（grep / cat 按需取）。
// 只导 user/assistant 文本，工具调用与注入块跳过——这是迁移快照不是审计。
//
// 四家格式都是内部格式、无承诺：跑真数据报错时修解析器
// （scripts/import-external-parsers.mjs 与 import-external-cursor.mjs）。
//
// 用法（项目根或任意工作区根跑）：
//   node scripts/import-external.mjs                       # 导当前工作区的会话
//   node scripts/import-external.mjs --tool cc              # 只导一家
//   node scripts/import-external.mjs --cwd /path/to/proj     # 指定工作区（默认 cwd）
//   node scripts/import-external.mjs --cwd all               # 不过滤，导全部
//   node scripts/import-external.mjs --dry-run               # 只列会话，不写
//   node scripts/import-external.mjs --home <dir>           # 覆盖家目录（测试用）
//   node scripts/import-external.mjs --out <dir>            # 覆盖输出目录
//
// 工作区过滤：会话归属目录（CC 行内 cwd / CX session_meta.cwd / OC
// session.directory / Cursor composerHeaders.workspaceId → workspace.json）
// 等于工作区根或在其下才导。Cursor 多根工作区不记会话属于哪个文件夹，
// 里面每个文件夹都算；没有目录记录的会话只在 --cwd all 时导。
//
// 去重：.simple-code/imports/manifest.json 记每个会话的源 mtime/size，
// 未变化的跳过；输出目录在 .simple-code/ 下，天然被 git 忽略，不会泄露。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { scanCursor } from './import-external-cursor.mjs'
import { scanCC, scanCX, scanOC } from './import-external-parsers.mjs'

const TOOLS = ['cc', 'cx', 'oc', 'cursor']

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const dry = args.includes('--dry-run')
const home = flag('home') ?? homedir()
const cwdArg = flag('cwd') ?? process.cwd()
const cwdFilter = cwdArg === 'all' ? null : resolve(cwdArg)
const outDir = flag('out') ?? '.simple-code/imports'
const toolArg = flag('tool') ?? 'all'

const tools = toolArg === 'all' ? TOOLS : toolArg.split(',')
for (const t of tools) {
  if (!TOOLS.includes(t)) {
    console.error(`[import] 未知工具：${t}（可用：${TOOLS.join(' / ')}，或 all）`)
    process.exit(1)
  }
}

// 解析出的根路径先打出来再动手（对齐「连库脚本先打印实际目标」的约定）
const roots = {
  cc: join(home, '.claude', 'projects'),
  cx: join(home, '.codex'),
  oc: process.env.XDG_DATA_HOME
    ? join(process.env.XDG_DATA_HOME, 'opencode')
    : join(home, '.local', 'share', 'opencode'),
  cursor: join(home, 'Library', 'Application Support', 'Cursor', 'User'),
}
const scanners = { cc: scanCC, cx: scanCX, oc: scanOC, cursor: scanCursor }

console.log(`[import] home=${home} out=${dry ? '(dry-run)' : outDir}`)
console.log(`[import] 工作区过滤：${cwdFilter ?? '不过滤（all）'}`)
for (const t of tools)
  console.log(`[import] ${t}: ${roots[t]}${existsSync(roots[t]) ? '' : '（不存在，跳过）'}`)

const manifestPath = join(outDir, 'manifest.json')
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {}

const render = (s) => {
  const head = [
    `# ${s.tool} · ${s.title}`,
    '',
    `- 会话：${s.id}`,
    `- 源：${s.source}`,
    ...(s.extra ?? []).map((line) => `- ${line}`),
    `- 时间：${s.startedAt ?? '?'} ~ ${s.endedAt ?? '?'}`,
    `- 消息：${s.messages.length}`,
    '',
    '---',
    '',
  ]
  const body = s.messages.map((m) =>
    [`## ${m.role}${m.at ? ` · ${m.at}` : ''}`, '', m.text, ''].join('\n'),
  )
  return [...head, ...body].join('\n')
}

const sanitize = (id) => id.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40)

/** 重导（源变了）覆盖 manifest 里记的旧文件；新会话才起名 */
function writeSession(s, prevFile) {
  mkdirSync(join(outDir, s.tool), { recursive: true })
  if (prevFile && existsSync(join(outDir, prevFile))) {
    writeFileSync(join(outDir, prevFile), render(s), 'utf8')
    return prevFile
  }
  const date = (s.startedAt ?? '').slice(0, 10) || 'unknown'
  let name = `${date}-${sanitize(s.id)}.md`
  for (let n = 2; existsSync(join(outDir, s.tool, name)); n++)
    name = `${date}-${sanitize(s.id)}-${n}.md`
  const file = join(s.tool, name)
  writeFileSync(join(outDir, file), render(s), 'utf8')
  return file
}

const inScope = (s) =>
  cwdFilter === null || s.dirs.some((d) => d === cwdFilter || d.startsWith(`${cwdFilter}/`))

for (const t of tools) {
  if (!existsSync(roots[t])) continue
  const { sessions, bad } = scanners[t](roots[t])
  const kept = sessions.filter(inScope)
  kept.sort((a, b) => String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')))
  let imported = 0
  let skipped = 0
  for (const s of kept) {
    const prev = manifest[t]?.[s.key]
    if (prev && prev.mtimeMs === s.srcStats.mtimeMs && prev.size === s.srcStats.size) {
      skipped++
      continue
    }
    if (dry) {
      console.log(`  [dry] ${s.id}  ${s.title}`)
      continue
    }
    const file = writeSession(s, prev?.file)
    manifest[t] = manifest[t] ?? {}
    manifest[t][s.key] = { file, mtimeMs: s.srcStats.mtimeMs, size: s.srcStats.size }
    imported++
  }
  const filtered = sessions.length - kept.length
  console.log(
    `[import] ${t}: 保留 ${kept.length}/${sessions.length} 个会话${filtered ? `（${filtered} 个不在工作区）` : ''}，新导 ${imported}、跳过 ${skipped}${bad ? `、坏行 ${bad}` : ''}`,
  )
}

if (!dry) {
  mkdirSync(outDir, { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`[import] manifest → ${manifestPath}`)
}
