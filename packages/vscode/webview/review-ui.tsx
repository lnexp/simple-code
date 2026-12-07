/**
 * 回复批阅的界面层（docs/proposals/review-selection.md §1/§3）：选区监听、
 * 工具条/回复框（fixed 定位）、气泡、CSS Custom Highlight 染色。
 * 关闭 = 条件渲染移出 DOM（2026-12-04 原型 [hidden] 被 display:flex 压住
 * 关不掉的事故定调，别走 hidden 属性）
 */
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { normQuote, REVIEW_LABEL, type ReviewEntry, type ReviewVerdict } from './review.ts'

/** 工具条/回复框打开态（null = 关） */
export type ReviewTool = {
  kind: 'bar' | 'reply'
  quote: string
  /** 原始选区：染 rv-cur、提交时存进条目；chip 改判时是原条目的 range */
  range?: Range
  /** 有值 = 编辑第 index 条（bar 高亮当前结论、reply 给「删除这条」） */
  editIndex?: number
  /** reply 态输入框初值（chip 重开 say 时带原回复） */
  draft?: string
  /** 定位锚点（默认 range）。chip 打开时传 chip 元素 */
  anchor?: Range | HTMLElement
}

const VERDICTS: readonly ReviewVerdict[] = ['ok', 'bad', 'say']
const ICON: Record<ReviewVerdict, string> = {
  ok: 'codicon-check',
  bad: 'codicon-close',
  say: 'codicon-comment',
}

function clearSelection(): void {
  document.getSelection()?.removeAllRanges()
}

/** Range 端点可能是 text node——closest 只在 Element 上 */
function closestAssistant(node: Node): HTMLElement | null {
  const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)
  return el?.closest('.assistant.markdown') ?? null
}

/** CSS Custom Highlight 染色。jsdom 等环境没有 CSS.highlights 时跳过（方案 §4） */
function paintReviews(reviews: readonly ReviewEntry[], current?: Range): void {
  if (typeof CSS === 'undefined' || CSS.highlights === undefined) return
  const rs: Record<ReviewVerdict, Range[]> = { ok: [], bad: [], say: [] }
  for (const r of reviews) if (r.range !== undefined) rs[r.verdict].push(r.range)
  for (const v of VERDICTS) CSS.highlights.set(`rv-${v}`, new Highlight(...rs[v]))
  CSS.highlights.set('rv-cur', new Highlight(...(current !== undefined ? [current] : [])))
}

/** 锚点矩形。jsdom 的 Range 没有几何接口（只有浏览器有），拿不到就算了——
 * 行为测试不依赖位置，真机才有几何 */
function rectOf(a: Range | HTMLElement): DOMRect | null {
  return typeof a.getBoundingClientRect === 'function' ? a.getBoundingClientRect() : null
}

/** 工具条贴锚点上方居中，视口内 clamp（原型 place 的 fixed 版） */
function place(el: HTMLDivElement, r: DOMRect | null): void {
  if (r === null) return
  const w = el.offsetWidth
  const h = el.offsetHeight
  let x = r.left + r.width / 2 - w / 2
  x = Math.max(8, Math.min(x, window.innerWidth - w - 8))
  let y = r.top - h - 6
  if (y < 8) y = r.bottom + 6
  el.style.left = `${x}px`
  el.style.top = `${y}px`
}

export function ReviewLayer({
  tool,
  reviews,
  onTool,
  onCommit,
  onRemove,
}: {
  tool: ReviewTool | null
  reviews: readonly ReviewEntry[]
  onTool: (t: ReviewTool | null) => void
  onCommit: (verdict: ReviewVerdict, reply: string) => void
  onRemove: (index: number) => void
}) {
  const toolRef = useRef<HTMLDivElement>(null)

  // 选区监听挂 document 而不是 Log 的 props：assistant 回复是 innerHTML
  // 渲染挂不了 React 事件，委托到 document 一处管全部（Log 不用掺和）。
  // mouseup 后选区才定型，等一拍再读（原型同款）
  useEffect(() => {
    const onMouseUp = (): void => {
      setTimeout(() => {
        const sel = document.getSelection()
        if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return
        const quote = normQuote(sel.toString())
        if (quote === '') return
        const range = sel.getRangeAt(0)
        const start = closestAssistant(range.startContainer)
        const end = closestAssistant(range.endContainer)
        // 跨出单条回复（跨两条 / 跨到用户气泡）或流式中的回复：不出（§1.1）
        if (start === null || start !== end || start.classList.contains('streaming')) return
        onTool({ kind: 'bar', quote, range: range.cloneRange() })
      }, 0)
    }
    document.addEventListener('mouseup', onMouseUp)
    return () => document.removeEventListener('mouseup', onMouseUp)
  }, [onTool])

  // 点工具条外关闭。chip 点击不算外——它自己会开新的（改判）
  useEffect(() => {
    if (tool === null) return
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement
      if (toolRef.current?.contains(t)) return
      if (t.closest('.review-chip') !== null) return
      onTool(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [tool, onTool])

  // Esc 关闭。capture 抢在 React 合成事件前——工具条开着时它优先于
  // composer 的 Esc（branchDraft 取消），用户意图是收工具条
  useEffect(() => {
    if (tool === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onTool(null)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [tool, onTool])

  // 滚动时重新定位；选区滚出 .log 可视区则关（§1.6）。chip 锚点在
  // composer 区不随滚，永远跟得住。capture：.log 的 overflow 滚动不冒泡
  useEffect(() => {
    if (tool === null) return
    const onScroll = (): void => {
      const el = toolRef.current
      if (el === null) return
      const anchor = tool.anchor ?? tool.range
      if (anchor === undefined) return
      const r = rectOf(anchor)
      if (r === null) return
      if (tool.anchor === undefined) {
        const log = document.querySelector('.log')?.getBoundingClientRect()
        if (log !== undefined && (r.bottom < log.top || r.top > log.bottom)) {
          onTool(null)
          return
        }
      }
      place(el, r)
    }
    document.addEventListener('scroll', onScroll, true)
    return () => document.removeEventListener('scroll', onScroll, true)
  }, [tool, onTool])

  // 染色：reviews 或工具条变化时全量重画（Highlight 是全局注册表）
  useEffect(() => {
    paintReviews(reviews, tool?.range)
  }, [reviews, tool])

  // 初次打开/工具条内容变化时定位
  useLayoutEffect(() => {
    if (tool === null) return
    const el = toolRef.current
    if (el === null) return
    const anchor = tool.anchor ?? tool.range
    if (anchor !== undefined) place(el, rectOf(anchor))
  })

  if (tool === null) return null
  const editing = tool.editIndex !== undefined ? reviews[tool.editIndex] : undefined
  return (
    <div
      ref={toolRef}
      className={tool.kind === 'reply' ? 'review-tool expand' : 'review-tool'}
      // bar 态：按住时阻止浏览器清选区/抢焦点——点击才记下；reply 态不能
      // 拦：textarea 要正常聚焦打字
      onMouseDown={tool.kind === 'bar' ? (e: ReactMouseEvent) => e.preventDefault() : undefined}
    >
      {tool.kind === 'bar' ? (
        <>
          {VERDICTS.map((v) => (
            <button
              key={v}
              type="button"
              className={`${v}${editing?.verdict === v ? ' on' : ''}`}
              onClick={() => {
                clearSelection()
                if (v === 'say') onTool({ ...tool, kind: 'reply', draft: '' })
                else onCommit(v, '')
              }}
            >
              <span className={`codicon ${ICON[v]}`} aria-hidden />
              {REVIEW_LABEL[v]}
            </button>
          ))}
          <span className="review-sep" />
          <span className="review-kbd">Esc</span>
        </>
      ) : (
        <ReplyBox tool={tool} onCommit={onCommit} onRemove={onRemove} />
      )}
    </div>
  )
}

function ReplyBox({
  tool,
  onCommit,
  onRemove,
}: {
  tool: ReviewTool
  onCommit: (verdict: ReviewVerdict, reply: string) => void
  onRemove: (index: number) => void
}) {
  const [text, setText] = useState(tool.draft ?? '')
  const [need, setNeed] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    const value = text.trim()
    if (value === '') {
      setNeed(true) // 空内容不记，边框标红（§1.3）
      return
    }
    clearSelection()
    onCommit('say', value)
  }
  const { editIndex } = tool
  return (
    <>
      <div className="review-quote">「{tool.quote}」</div>
      <textarea
        ref={ref}
        value={text}
        className={need ? 'need' : undefined}
        placeholder="写下你的回复"
        onChange={(e) => {
          setText(e.target.value)
          if (need) setNeed(false)
        }}
        onKeyDown={onKeyDown}
      />
      <div className="review-foot">
        <span>↵ 确认 · ⇧↵ 换行 · Esc 取消</span>
        {editIndex !== undefined && (
          <button type="button" className="review-del" onClick={() => onRemove(editIndex)}>
            删除这条
          </button>
        )}
      </div>
    </>
  )
}
