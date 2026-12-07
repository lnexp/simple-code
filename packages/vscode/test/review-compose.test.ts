// 批阅拼接的逐字格式（docs/proposals/review-selection.md §2）。
// 纯函数层，同 drop-paths.test.ts——渲染接线另在 review-render.test.ts
import { describe, expect, it } from 'vitest'
import { composeWithAttachments } from '../webview/dropPaths.ts'
import { composeWithReviews, normQuote, type ReviewEntry } from '../webview/review.ts'

const ok = (quote: string): ReviewEntry => ({ quote, verdict: 'ok' })
const bad = (quote: string): ReviewEntry => ({ quote, verdict: 'bad' })
const say = (quote: string, reply: string): ReviewEntry => ({ quote, verdict: 'say', reply })

describe('批阅拼接（§2 逐字）', () => {
  it('三种结论的行格式', () => {
    expect(composeWithReviews('', [ok('白天变长')])).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「白天变长」',
    )
    expect(composeWithReviews('', [bad('用 duckdb')])).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✗ 不同意：「用 duckdb」',
    )
    expect(composeWithReviews('', [say('补统计', '好的')])).toBe(
      '〔批阅〕对回复的逐条意见：\n1. 💬 针对：「补统计」\n   我的回复：好的',
    )
  })

  it('多行回复续行缩进 3 空格', () => {
    expect(composeWithReviews('', [say('补统计', '第一行\n第二行')])).toBe(
      '〔批阅〕对回复的逐条意见：\n1. 💬 针对：「补统计」\n   我的回复：第一行\n   第二行',
    )
  })

  it('多条批阅按序号列行', () => {
    expect(composeWithReviews('', [ok('甲'), bad('乙'), say('丙', '丁')])).toBe(
      [
        '〔批阅〕对回复的逐条意见：',
        '1. ✓ 同意：「甲」',
        '2. ✗ 不同意：「乙」',
        '3. 💬 针对：「丙」',
        '   我的回复：丁',
      ].join('\n'),
    )
  })

  it('只有批阅无正文：无尾随空行', () => {
    expect(composeWithReviews('', [ok('甲')])).not.toMatch(/\n$/)
    expect(composeWithReviews('', [say('甲', '乙')])).not.toMatch(/\n$/)
  })

  it('批阅与正文之间一个空行', () => {
    expect(composeWithReviews('正文', [ok('甲')])).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「甲」\n\n正文',
    )
  })

  it('带附件：附件 → 空行 → 批阅 → 空行 → 正文', () => {
    expect(composeWithAttachments(composeWithReviews('正文', [ok('甲')]), ['a.ts'])).toBe(
      'a.ts\n\n〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「甲」\n\n正文',
    )
  })

  it('无批阅时正文原样（对照：不改变既有发送路径）', () => {
    expect(composeWithReviews('正文', [])).toBe('正文')
    expect(composeWithReviews('', [])).toBe('')
    // 附件单独发（无批阅无正文）仍是纯路径行——composeWithAttachments 原行为
    expect(composeWithAttachments(composeWithReviews('', []), ['a.ts'])).toBe('a.ts')
  })

  it('选区原文折叠空白', () => {
    expect(normQuote('  甲\n\n  乙   丙\n')).toBe('甲 乙 丙')
    expect(normQuote('a\tb')).toBe('a b')
  })
})
