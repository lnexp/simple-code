/**
 * 回复批阅的数据与拼接（docs/proposals/review-selection.md §2）。
 * 纯函数、无 React——发出格式是逐字定案，测试按字符断言
 */

export type ReviewVerdict = 'ok' | 'bad' | 'say'

/**
 * 一条批阅。range 是染色用的 DOM Range——不序列化、不持久化（方案 §4：
 * 与附件同生命周期，reload 丢）；回复 DOM 重绘（翻页/切任务）后失效不补
 */
export type ReviewEntry = {
  quote: string
  verdict: ReviewVerdict
  reply?: string
  range?: Range
}

/** 发出文字里的结论标记（§2 逐字定案，别改字符） */
export const REVIEW_MARK: Record<ReviewVerdict, string> = {
  ok: '✓ 同意',
  bad: '✗ 不同意',
  say: '💬 针对',
}

/** 气泡 title / 工具条按钮的中文结论 */
export const REVIEW_LABEL: Record<ReviewVerdict, string> = {
  ok: '同意',
  bad: '不同意',
  say: '回复',
}

/** 选区原文：连续空白折叠成一个空格、trim（§2） */
export function normQuote(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 批阅块 + 正文（§2）。作为 composeWithAttachments 的 text 参数——附件仍最前 */
export function composeWithReviews(text: string, reviews: readonly ReviewEntry[]): string {
  if (reviews.length === 0) return text
  const lines: string[] = ['〔批阅〕对回复的逐条意见：']
  reviews.forEach((r, i) => {
    lines.push(`${i + 1}. ${REVIEW_MARK[r.verdict]}：「${r.quote}」`)
    if (r.verdict === 'say' && r.reply !== undefined && r.reply !== '')
      lines.push(`   我的回复：${r.reply.replace(/\n/g, '\n   ')}`)
  })
  // 块与正文一个空行隔开；只有批阅时无尾随空行（§2）
  return text === '' ? lines.join('\n') : `${lines.join('\n')}\n\n${text}`
}
