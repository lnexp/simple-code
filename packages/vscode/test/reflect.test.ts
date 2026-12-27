// 反思任务书的三条硬约束（docs/proposals/reflect-trigger.md §4）：
// 首行=任务名（同名闸的锚）、收尾约定（reflect.json，2026-12-08 event
// 下线后产品侧记 lastFinish/lastTheme）、无 skill front matter（内置指令
// 不是 skill 格式）
import { describe, expect, it } from 'vitest'
import { ASSISTANT_REFLECT_TASK_BOOK, REFLECT_TASK_BOOK, reflectTaskBook } from '../src/reflect'

describe('REFLECT_TASK_BOOK', () => {
  it('首行恒为「反思」——任务名与同名闸的锚，改它=破坏防重入', () => {
    expect(REFLECT_TASK_BOOK.split('\n')[0]).toBe('反思')
  })

  it('收尾约定（2026-12-08 event 下线）：报告首行写主题，reflect.json 由产品侧记，任务不写', () => {
    expect(REFLECT_TASK_BOOK).toContain('主题：<本次主要词条或压缩主题的机制名>')
    expect(REFLECT_TASK_BOOK).toContain('任务书自己不写该文件')
    // 旧的 event 归档口径不残留：bin 串不再出现，收尾不再直写 events
    expect(REFLECT_TASK_BOOK).not.toContain('$SIMPLE_CODE_EVENT')
    expect(REFLECT_TASK_BOOK).not.toContain('归档本次反思为 event')
  })

  it('非 skill 格式：无 front matter', () => {
    expect(REFLECT_TASK_BOOK.startsWith('---')).toBe(false)
  })

  // 只锁定任务书约定，执行质量需实跑验收。
  it('写入前核对记录与来源，写入后复读订正，报告未核实项', () => {
    const before = REFLECT_TASK_BOOK.indexOf('写入前由你自己对照本次工具调用与返回结果自查')
    const write = REFLECT_TASK_BOOK.indexOf('第一、二步攒下的全部写动作在这里统一执行')
    const after = REFLECT_TASK_BOOK.indexOf('## 第四步：自查与订正（必做）')
    const report = REFLECT_TASK_BOOK.indexOf('## 收尾（必做）')
    expect(before).toBeGreaterThan(-1)
    expect(write).toBeGreaterThan(before)
    expect(after).toBeGreaterThan(write)
    expect(report).toBeGreaterThan(after)
    expect(REFLECT_TASK_BOOK).toContain('拿准备写入的结论逐项对照来源原文')
    expect(REFLECT_TASK_BOOK).toContain('重新读实际修改或')
    expect(REFLECT_TASK_BOOK).toContain('发现错误当场订正，再复读改动处')
    expect(REFLECT_TASK_BOOK).toContain('不另起核验任务')
    expect(REFLECT_TASK_BOOK).toContain('简述自查发现并订正了什么、还有什么未核实')
  })

  // 两次实跑（两个不同项目）都跳过主题 search 且写后
  // 自查没发现：阅读核对放在第二步末尾、进入写入之前；时间取 date 输出
  it('阅读核对是进入第三步的前提，收尾时间取 date 输出', () => {
    const gate = REFLECT_TASK_BOOK.indexOf('第二步收口（进入第三步前必做）')
    const write = REFLECT_TASK_BOOK.indexOf('## 第三步：写入')
    expect(gate).toBeGreaterThan(-1)
    expect(write).toBeGreaterThan(gate)
    expect(REFLECT_TASK_BOOK).toContain('list --all 只给索引行，不能代替主题 search --all')
    expect(REFLECT_TASK_BOOK).toContain('超限触发的第二行写「索引：<压缩前 X.Xk> →')
  })

  // 2026-12-08（动态记忆索引）：自我诊断退役（账本 18 期 66% 重复错误是
  // 「在场没照做」，动态记忆索引方案 §6）；到期检测退役（read 时检测）。
  it('自我诊断与到期检测退役：无第五步、无 git log verified 扫描、无诊断账本', () => {
    expect(REFLECT_TASK_BOOK).not.toContain('第五步')
    expect(REFLECT_TASK_BOOK).not.toContain('自我诊断')
    expect(REFLECT_TASK_BOOK).not.toContain('.simple-code/diagnosis/')
    expect(REFLECT_TASK_BOOK).not.toContain('git log --oneline <verified>..HEAD -- <files>')
  })

  // 2026-12-08：触发原因分流（超限 → 压缩为主；手动 → 全套）+ 压缩硬纪律
  it('触发原因分流：超限以压缩为主（快照/apply_patch/名字写全/≤9.6k/前后数字）', () => {
    expect(REFLECT_TASK_BOOK).toContain('触发原因')
    expect(REFLECT_TASK_BOOK).toContain('压到 ≤9.6k')
    expect(REFLECT_TASK_BOOK).toContain('只用 apply_patch，不整文件覆盖写')
    expect(REFLECT_TASK_BOOK).toContain('cp 快照到 .simple-code/tmp/')
    expect(REFLECT_TASK_BOOK).toContain('名字写全，不缩写、不用通配')
    expect(REFLECT_TASK_BOOK).toContain('skill 节同样可压')
    expect(REFLECT_TASK_BOOK).toContain('删掉源 SKILL.md 里的英文触发词堆砌')
    expect(REFLECT_TASK_BOOK).toContain('自带当前估算——看到数字还超就继续压')
    expect(REFLECT_TASK_BOOK).toContain('索引：<压缩前 X.Xk> →')
  })

  // 2026-12-11 用户拍板：组行下沉改按近 30 天读取轮数挑，不凭印象
  // （某真库的一条教训 30 天被读 104 轮仍被下沉成只剩名字）
  it('组行下沉按读取次数挑：统计命令整行在、教训原则不参与排序', () => {
    expect(REFLECT_TASK_BOOK).toContain(
      "find .simple-code/memory/turns -name 'turn-*.jsonl' -mtime -30 -exec grep -oHE 'NOTE.{0,2} read [A-Za-z0-9._-]+' {} + | awk -F: '{n=$2; sub(/.* read /,\"\",n); print $1, n}' | sort -u | awk '{print $2}' | sort | uniq -c | sort -rn",
    )
    expect(REFLECT_TASK_BOOK).toContain('下沉谁看读取次数，不凭印象')
    expect(REFLECT_TASK_BOOK).toContain('教训、原则不参与排序')
  })

  // 2026-12-17 用户拍板：既有组行里读得多的也要提回（12-15 某真库反思
  // 只下沉独立行，一条 91 轮的教训仍留在组行）
  it('既有组行高读条目要提回独立行，报告写出提回条目', () => {
    expect(REFLECT_TASK_BOOK).toContain('独立行和')
    expect(REFLECT_TASK_BOOK).toContain('既有组行都要过一遍')
    expect(REFLECT_TASK_BOOK).toContain('提回独立行写描述')
    expect(REFLECT_TASK_BOOK).toContain('提回 0 条')
  })

  // 2026-11-12 用户定：反思的产物就是 wiki 词条（note reflection-design-memory-5w1h）。
  // 一个机制一条、原地改写；头部三字段供到期判定（git log verified..HEAD -- files）；
  // description 带文件名才接得上触及提醒
  // 2026-11-13 用户定：词条是 wiki 类型 + 目录页，不是 general 加 wiki- 前缀
  it('产物是词条：wiki 类型、目录页、头部三字段、四节、到期判定、改写先备份、自查跑 lint', () => {
    expect(REFLECT_TASK_BOOK).toContain('write --type wiki')
    expect(REFLECT_TASK_BOOK).toContain('动态记忆索引的「## wiki 目录」节')
    expect(REFLECT_TASK_BOOK).toContain('改这一节（apply_patch 改 .simple-code/index.md）')
    expect(REFLECT_TASK_BOOK).not.toContain('wiki-<机制名>')
    expect(REFLECT_TASK_BOOK).not.toContain('wiki-*.md')
    for (const key of ['aliases:', 'files:', 'verified:']) expect(REFLECT_TASK_BOOK).toContain(key)
    for (const s of ['## 现在怎么工作', '## 为什么这样', '## 坑', '## 没解决的'])
      expect(REFLECT_TASK_BOOK).toContain(s)
    expect(REFLECT_TASK_BOOK).toContain('.simple-code/tmp/wiki-backup-')
    // 头部三字段仍要写（verified 是 read 时过时检测的基准），但反思不再主动扫到期
    expect(REFLECT_TASK_BOOK).toContain('read 词条时系统自带检测')
    expect(REFLECT_TASK_BOOK).toContain('带上 files 里的文件名')
    expect(REFLECT_TASK_BOOK).toContain('"$SIMPLE_CODE_NOTE" lint 清零')
    // 2026-11-12 首跑后用户定：被词条完整覆盖的综述 superseded 到词条，
    // 否则过时的综述 description 和词条一起被提醒（review-approval 实例）
    expect(REFLECT_TASK_BOOK).toContain('把综述头部 status 改为 superseded、加 by: <词条名>')
    expect(REFLECT_TASK_BOOK).not.toContain('不改它')
    // 旧综述规格的「撞名拒绝防重写」与词条的原地改写相反，不能残留
    expect(REFLECT_TASK_BOOK).not.toContain('撞名拒绝')
    expect(REFLECT_TASK_BOOK).not.toContain('综述（主题加工的产物）规格')
  })
})

describe('ASSISTANT_REFLECT_TASK_BOOK（M3 助手版 §5.2）', () => {
  it('首行恒为「反思」——与代码仓版共用任务名：同名闸与 taskRoundDone 全靠它', () => {
    expect(ASSISTANT_REFLECT_TASK_BOOK.split('\n')[0]).toBe('反思')
    expect(REFLECT_TASK_BOOK.split('\n')[0]).toBe('反思')
  })

  it('reflectTaskBook 路由：false=代码仓版、true=助手版', () => {
    expect(reflectTaskBook(false)).toBe(REFLECT_TASK_BOOK)
    expect(reflectTaskBook(true)).toBe(ASSISTANT_REFLECT_TASK_BOOK)
  })

  it('不含代码仓条款（助手目录没有代码也没有 git）', () => {
    for (const banned of [
      'git log',
      'git cat-file',
      'git rev-parse',
      'verified:',
      'files:',
      '词条',
      'wiki',
    ])
      expect(ASSISTANT_REFLECT_TASK_BOOK).not.toContain(banned)
  })

  it('含助手目录的素材、产物与硬纪律', () => {
    for (const key of [
      'projects.md',
      'inbox.jsonl',
      '$SIMPLE_CODE_TASK_SEND',
      'person-<名>',
      '<名>-profile',
      '不直接翻其他项目的代码仓库',
      '只用 apply_patch，不整文件覆盖写',
    ])
      expect(ASSISTANT_REFLECT_TASK_BOOK).toContain(key)
    // 证据门槛（§2 核心原则 4）：样本不足不建档
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('3 个独立事由或 5 条实质往来')
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('不建性格/沟通档案')
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('最多新建 2~3 篇，宁缺毋滥')
    // 增量起点纪律：禁止用 startInboxLines 当起点（它会被本轮派出瞬间覆盖成当前末尾）
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('不要用 startInboxLines 当起点')
    // 报告约定（reflect.json 收尾靠它）
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('主题：<本次整理主题>')
    expect(ASSISTANT_REFLECT_TASK_BOOK).toContain('任务书自己不写该文件')
  })
})
