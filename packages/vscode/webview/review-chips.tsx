/**
 * 批阅气泡（docs/proposals/review-selection.md §1.4）：渲染在 Composer 的
 * 附件气泡区。点击打开改判（工具条/回复框在 review-ui.tsx——它俩是两个
 * 使用点、两套职责，拆开各不超长）
 */
import type { MouseEvent as ReactMouseEvent } from 'react'
import { REVIEW_LABEL, type ReviewEntry } from './review.ts'

export function ReviewChips({
  reviews,
  onOpen,
  onRemove,
}: {
  reviews: readonly ReviewEntry[]
  onOpen: (index: number, chip: HTMLElement) => void
  onRemove: (index: number) => void
}) {
  return (
    <div className="review-chips">
      {reviews.map((r, i) => (
        <div
          key={`r${i}`}
          className={`review-chip ${r.verdict}`}
          title={`${i + 1}. ${REVIEW_LABEL[r.verdict]}「${r.quote}」${
            r.reply !== undefined && r.reply !== '' ? `\n我的回复：${r.reply}` : ''
          }`}
          onClick={(e: ReactMouseEvent<HTMLDivElement>) => onOpen(i, e.currentTarget)}
        >
          <span className="review-chip-n">{i + 1}</span>
          <span className="review-chip-t">{r.quote}</span>
          {r.verdict === 'say' && <span className="codicon codicon-comment" aria-hidden />}
          <button
            type="button"
            aria-label="移除批阅"
            onClick={(e) => {
              e.stopPropagation()
              onRemove(i)
            }}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}
