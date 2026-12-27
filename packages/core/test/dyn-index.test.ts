import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appendIndexEntry,
  bootstrapDynIndex,
  DYN_INDEX_SECTIONS,
  dynIndexTokens,
  ensureDynIndex,
  INDEX_LIMIT_TOKENS,
  INDEX_TARGET_TOKENS,
  namesInIndex,
  readDynIndex,
  renderDynIndexSection,
} from '../src/tools/dyn-index.ts'
import { scanNoteFiles } from '../src/tools/note-files.ts'
import { writeTypedNote } from '../src/tools/note-library.ts'
import { listSkills } from '../src/tools/skill.ts'
import { lintWiki, wikiReadWarnings } from '../src/tools/wiki.ts'

/**
 * 动态记忆索引（方案 §3–§6）：.simple-code/index.md
 * 只是索引（名字 — 一句话），收录是代码原子第二步、整理归 agent、程序只做
 * 两个防呆检查（可达性整词匹配 + 总量阈值）。
 */

// skill 清单读用户级 ~/.simple-code/skills——钉住 homedir，夹具不受真机影响。
// vi.hoisted：runlog 在模块初始化时就调 homedir（logs 目录），工厂闭包必须
// 在 import 前就有值可读
const { home } = vi.hoisted(() => ({ home: { dir: '' } }))
vi.mock('node:os', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:os')>()
  return { ...orig, homedir: () => home.dir || orig.homedir() }
})

const dirs: string[] = []
let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sc-dynindex-'))
  home.dir = mkdtempSync(join(tmpdir(), 'sc-dynindex-home-'))
  dirs.push(root, home.dir)
})
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const put = (path: string, text: string): void => {
  const p = join(root, path)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, text)
}
const note = (name: string, meta = '', body = '# x\n'): void =>
  put(
    `.simple-code/notes/${name}.md`,
    `---\nname: ${name}\ndescription: ${name} 的一句话\n${meta}---\n\n${body}`,
  )

/** 取一节正文（含节头，到下一节头前）。断言用字面节名，不引实现常量 */
const sectionText = (text: string, section: string): string => {
  const at = text.indexOf(`## ${section}`)
  return at < 0 ? '' : text.slice(at).split('\n## ')[0]!
}

describe('初版收录（迁移：index.md 缺失时代码机械收录）', () => {
  it('六节齐、非 superseded 名字全在；superseded 不进', () => {
    note('live')
    note('gone', 'status: superseded\nby: live\n')
    put('.simple-code/notes/goal/g1.md', '---\nstatus: active\n---\n## 这件事是什么\nx')
    put('.simple-code/skills/alpha/SKILL.md', '---\ndescription: alpha 用途\n---\n# A\n')
    const content = bootstrapDynIndex(root)
    for (const s of DYN_INDEX_SECTIONS) expect(content).toContain(`## ${s}`)
    expect(content).toContain('- live — live 的一句话')
    expect(content).toContain('- g1')
    expect(content).toContain('- alpha — alpha 用途')
    expect(content).not.toContain('gone')
  })

  it('空库不建文件；ensureDynIndex 返回 null、渲染无段', () => {
    expect(ensureDynIndex(root)).toBeNull()
    expect(renderDynIndexSection(root)).toBeNull()
    expect(readDynIndex(root)).toBeNull()
  })

  it('纯 skills 不触发初版（空 note 库不凭空落盘）', () => {
    put('.simple-code/skills/alpha/SKILL.md', '# A\n')
    expect(ensureDynIndex(root)).toBeNull()
  })

  it('已有条目时 ensureDynIndex 建初版；已存在则原样返回不重写', () => {
    note('a')
    const first = ensureDynIndex(root)
    expect(first).toContain('- a — a 的一句话')
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      '# 索引\n\n## note 索引\n\n- a — 手改过\n',
    )
    expect(ensureDynIndex(root)).toContain('手改过')
  })
})

describe('收录（write 的原子第二步）', () => {
  it('append 到「## note 索引」节尾，不落进别的节', () => {
    note('a')
    ensureDynIndex(root)
    appendIndexEntry(root, 'fresh', 'fresh 的一句话', 'general')
    const text = readDynIndex(root)!
    expect(text).toContain('- fresh — fresh 的一句话')
    const noteSection = text.split('## note 索引')[1]!.split('\n## ')[0]!
    expect(noteSection.trimEnd().endsWith('- fresh — fresh 的一句话')).toBe(true)
  })

  it('index.md 缺失时先建初版（新条目已在其中，不重复 append）', () => {
    note('a')
    writeTypedNote(root, { name: 'fresh', title: '新', description: 'fresh 的一句话', body: 'x' })
    const text = readDynIndex(root)!
    expect(text.match(/- fresh — fresh 的一句话/g)).toHaveLength(1)
  })

  it('「## note 索引」节被删掉时补节尾仍不拒绝', () => {
    note('a')
    ensureDynIndex(root)
    writeFileSync(join(root, '.simple-code', 'index.md'), '# 索引\n\n## 教训\n\n- a\n')
    appendIndexEntry(root, 'fresh', 'd', 'general')
    expect(readDynIndex(root)).toContain('## note 索引')
    expect(readDynIndex(root)).toContain('- fresh — d')
  })

  it('write 回执带「/ 12k」与节尾收录；超限附建议压缩', () => {
    const small = writeTypedNote(root, {
      name: 's1',
      title: '小',
      description: 'd',
      body: 'x',
    })
    expect(small).toContain('已收录动态记忆索引「note 索引」节（待整理）')
    expect(small).toMatch(/\/ 12k$/m)
    expect(small).not.toContain('建议')
    for (let i = 0; i < 90; i++)
      writeTypedNote(root, {
        name: `n${i}`,
        title: 't',
        description: `${'长描述'.repeat(48)} ${i}`,
        body: 'x',
      })
    const big = writeTypedNote(root, { name: 'big', title: 't', description: 'd', body: 'x' })
    expect(big).toContain('建议派反思压缩')
    expect(dynIndexTokens(root)).toBeGreaterThan(INDEX_LIMIT_TOKENS)
  })
})

describe('收录判据（P1：去重只认目标节内以该名字开头的列表项）', () => {
  it('别的 note 的 description 里提到该词 → 仍收录自己的一行', () => {
    put(
      '.simple-code/notes/backdrop.md',
      '---\nname: backdrop\ndescription: 讨论 recall 的记录\n---\n\n# x\n',
    )
    ensureDynIndex(root)
    appendIndexEntry(root, 'recall', 'recall 的一句话', 'general')
    expect(readDynIndex(root)).toContain('- recall — recall 的一句话')
  })

  it('跨类型同名：general 已在 note 索引，再收 lesson → 教训节一行、note 索引原行不变', () => {
    note('same-name')
    ensureDynIndex(root)
    appendIndexEntry(root, 'same-name', '教训版本', 'lesson')
    const text = readDynIndex(root)!
    expect(sectionText(text, 'note 索引')).toContain('- same-name — same-name 的一句话')
    expect(sectionText(text, 'note 索引')).not.toContain('教训版本')
    expect(sectionText(text, '教训').trimEnd().endsWith('- same-name — 教训版本')).toBe(true)
  })

  it('目标节已有该名字的行（agent 手改、[[ ]] 形式）→ 不重复 append', () => {
    note('a')
    ensureDynIndex(root)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      '# 索引\n\n## note 索引\n\n- fresh — 手改过\n- [[fresh2]] — 链接形式\n',
    )
    appendIndexEntry(root, 'fresh', 'd', 'general')
    appendIndexEntry(root, 'fresh2', 'd', 'general')
    const text = readDynIndex(root)!
    expect(text.match(/^- fresh —/gm)).toHaveLength(1)
    expect(text).not.toContain('- fresh — d')
    expect(text).not.toContain('- fresh2 — d')
  })

  it('组行（场景名：a、b）里提到该名字 → 不算在场，仍 append', () => {
    note('a')
    ensureDynIndex(root)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      '# 索引\n\n## note 索引\n\n- 场景组：fresh、别的\n',
    )
    appendIndexEntry(root, 'fresh', 'd', 'general')
    expect(readDynIndex(root)).toContain('- fresh — d')
  })

  it('按类型落节（P2）：五类型各落对应节尾', () => {
    note('a')
    ensureDynIndex(root)
    appendIndexEntry(root, 'g1', 'd', 'goal')
    appendIndexEntry(root, 'p1', 'd', 'principle')
    appendIndexEntry(root, 'l1', 'd', 'lesson')
    appendIndexEntry(root, 'n1', 'd', 'general')
    appendIndexEntry(root, 'w1', 'd', 'wiki')
    const text = readDynIndex(root)!
    expect(sectionText(text, 'goal 目录')).toContain('- g1 — d')
    expect(sectionText(text, '原则目录')).toContain('- p1 — d')
    expect(sectionText(text, '教训')).toContain('- l1 — d')
    expect(sectionText(text, 'note 索引')).toContain('- n1 — d')
    expect(sectionText(text, 'wiki 目录')).toContain('- w1 — d')
  })

  it('可达性口径未变：namesInIndex 对「描述中提到」仍算在场（锁住 §5 整词）', () => {
    put(
      '.simple-code/notes/backdrop.md',
      '---\nname: backdrop\ndescription: 讨论 recall 的记录\n---\n\n# x\n',
    )
    ensureDynIndex(root)
    expect(namesInIndex(root)('recall')).toBe(true)
    expect(namesInIndex(root)('nope')).toBe(false)
  })
})

describe('落节与读路径（P2 回执 / P3 只读目录）', () => {
  it('writeTypedNote（lesson）回执带节名、行落教训节', () => {
    note('a')
    const body = ['症状', '当时怎么误判的', '根因', '修法', '怎么验证的']
      .map((s) => `## ${s}\n\nx`)
      .join('\n\n')
    const receipt = writeTypedNote(
      root,
      { name: 'l-new', title: '教训', description: 'd', body },
      'lesson',
    )
    expect(receipt).toContain('已收录动态记忆索引「教训」节（待整理）')
    expect(sectionText(readDynIndex(root)!, '教训')).toContain('- l-new — d')
  })

  it('新建 wiki 落「wiki 目录」节：read / lint 不再报「目录没列」', () => {
    note('a')
    const body = ['现在怎么工作', '为什么这样', '坑', '没解决的']
      .map((s) => `## ${s}\n\nx`)
      .join('\n\n')
    writeTypedNote(root, { name: 'fresh-wiki', title: '词条', description: 'd', body }, 'wiki')
    const entries = scanNoteFiles(root, 'wiki')
    const entry = entries.find((e) => e.name === 'fresh-wiki')!
    const problems = [
      ...wikiReadWarnings(root, entry, entries),
      ...lintWiki(root, entries).map((p) => p.text),
    ]
    expect(problems).not.toContain('wiki 目录没列 fresh-wiki')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '.simple-code 不可写时渲染不抛、返回内存版（P3）',
    () => {
      put('.simple-code/notes/x.md', '---\nname: x\ndescription: d\n---\n\n# x\n')
      const dir = join(root, '.simple-code')
      chmodSync(dir, 0o555)
      try {
        const section = renderDynIndexSection(root)
        expect(section).toContain('# 索引')
        expect(section).toContain('- x — d')
        expect(readDynIndex(root)).toBeNull() // 前提：盘上确实没写进去
      } finally {
        chmodSync(dir, 0o755)
      }
    },
  )
})

describe('两个检查（§5，防呆不管内容）', () => {
  it('可达性：漏名出警告行，logRun 走 index_warning', () => {
    note('kept')
    note('dropped')
    ensureDynIndex(root)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      readDynIndex(root)!.replace('- dropped — dropped 的一句话\n', ''),
    )
    note('never-listed')
    const section = renderDynIndexSection(root)!
    expect(section).toContain('kept')
    expect(section).toMatch(/缺录[：:].*never-listed/)
  })

  it('整词匹配：recall-cue-noise-demo 在场不算 recall 在场', () => {
    put('.simple-code/notes/recall-cue-noise-demo.md', '---\ndescription: d\n---\n# x\n')
    put('.simple-code/notes/recall.md', '---\ndescription: d\n---\n# x\n')
    ensureDynIndex(root)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      '# 索引\n\n## note 索引\n\n- recall-cue-noise-demo — d\n',
    )
    const section = renderDynIndexSection(root)!
    expect(section).toContain('缺录：recall——')
    expect(section).not.toContain('缺录：recall-cue-noise-demo')
  })

  it('9.6k~12k 不出总量警告、超 12k 出已超限（12-11 降噪拍板）', () => {
    note('a')
    ensureDynIndex(root)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      `# 索引\n\n## note 索引\n\n- a — d\n\n${'- 长'.repeat(7000)}\n`,
    )
    const midTokens = dynIndexTokens(root)
    expect(midTokens).toBeGreaterThan(INDEX_TARGET_TOKENS) // 前提：确在 9.6k~12k
    expect(midTokens).toBeLessThanOrEqual(INDEX_LIMIT_TOKENS)
    expect(renderDynIndexSection(root)).not.toMatch(/超 80%|已超限/)
    writeFileSync(
      join(root, '.simple-code', 'index.md'),
      `# 索引\n\n## note 索引\n\n- a — d\n\n${'- 长'.repeat(8500)}\n`,
    )
    expect(dynIndexTokens(root)).toBeGreaterThan(INDEX_LIMIT_TOKENS) // 前提：确超 12k
    expect(renderDynIndexSection(root)!).toMatch(/已超限——反思任务将自动派出压缩/)
  })

  it('上次反思未达标（reflect.json finishSize > 9.6k）不再进警告行', () => {
    note('a')
    ensureDynIndex(root)
    put('.simple-code/reflect.json', JSON.stringify({ finishSize: 11300, metTarget: false }))
    expect(renderDynIndexSection(root)).not.toMatch(/上次反思未达标/)
  })
})

describe('渲染（压缩点换入 system prompt）', () => {
  it('标题降一级、skill 清单进段、正文不入', () => {
    note('a')
    put('.simple-code/skills/alpha/SKILL.md', '---\ndescription: alpha 用途\n---\n# A\n')
    ensureDynIndex(root)
    const section = renderDynIndexSection(root)!
    expect(section).toContain('### note 索引')
    expect(section).not.toMatch(/^## note 索引/m)
    expect(section).toContain('### skill 清单')
    expect(section).toContain('- alpha — alpha 用途')
    expect(listSkills(home.dir)).toHaveLength(2) // 前提：homedir 确实钉在临时目录
  })
})
