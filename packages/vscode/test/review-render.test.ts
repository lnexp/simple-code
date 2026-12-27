// @vitest-environment jsdom
// 回复批阅的渲染接线（docs/proposals/review-selection.md §1）：从最外层
// 驱动——真 postMessage 注入消息、真 DOM 造选区、真事件点按钮。
// 关闭路径一律断言工具条**不在 DOM**（querySelector 为 null）——原型自测
// 曾栽在 [hidden] 被 display:flex 压住：jsdom 不算布局，断言属性照样绿
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ToHost, ToWebview } from '../src/protocol.ts'
import { App } from '../webview/App.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// vscode.ts 的 post 惰性取 acquireVsCodeApi 且模块级缓存——全局设一次，
// posted 全文件共享，用例里按 type 过滤
const posted: ToHost[] = []
;(globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({
  postMessage: (m: ToHost) => {
    posted.push(m)
  },
})

let cleanup: (() => void) | null = null
afterEach(() => {
  cleanup?.()
  cleanup = null
  document.getSelection()?.removeAllRanges()
})
beforeEach(() => {
  posted.length = 0
})

function mount() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(createElement(App)))
  cleanup = () => {
    act(() => root.unmount())
    host.remove()
  }
  return {
    host,
    send: (msg: ToWebview) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: msg }))
      }),
  }
}

const state = (running: boolean): ToWebview => ({
  type: 'state',
  running,
  folder: '/tmp/x',
  current: { provider: 'p', model: 'm' },
  models: [{ provider: 'p', model: 'm' }],
  effort: 'high',
  effortOverridden: false,
  presets: [],
  attendance: 'attended',
  imagesEnabled: false,
  contextWindow: 0,
  summaryInContext: true,
})

function say(app: { send: (msg: ToWebview) => void }, text: string): void {
  app.send({ type: 'agent', event: { type: 'text_start' }, at: 1 })
  app.send({ type: 'agent', event: { type: 'text_delta', text }, at: 1 })
  app.send({ type: 'agent', event: { type: 'text_end' }, at: 1 })
}

/** 在元素内容上造选区并触发 mouseup——选区监听在 mouseup 后等一拍再读 */
async function selectAndMouseUp(
  app: { host: HTMLElement },
  el: Element,
  from?: Node,
): Promise<void> {
  const range = document.createRange()
  if (from === undefined) range.selectNodeContents(el)
  else {
    range.setStart(from, 0)
    range.setEnd(el.lastChild ?? from, (el.lastChild?.textContent ?? '').length)
  }
  const sel = document.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
  await act(async () => {
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 10))
  })
}

const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set

describe('回复批阅渲染', () => {
  it('选区出工具条；点同意 → 气泡 +1、工具条不在 DOM', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    const buttons = app.host.querySelectorAll('.review-tool button')
    expect(buttons.length).toBe(3)
    const okBtn = Array.from(buttons).find((b) => (b.textContent ?? '').includes('同意'))
    expect(okBtn).toBeTruthy()
    await act(async () => {
      okBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(1)
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('表态完成（同意/回复确认）后焦点回到主输入框（12-07 用户：点完直接打字回车发送）', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    const okBtn = Array.from(app.host.querySelectorAll('.review-tool button')).find((b) =>
      (b.textContent ?? '').includes('同意'),
    )
    await act(async () => {
      okBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const composer = document.querySelector('.composer textarea')
    expect(composer).toBeTruthy()
    expect(document.activeElement).toBe(composer)
  })

  it('不同意一键记下，工具条关闭', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    const badBtn = Array.from(app.host.querySelectorAll('.review-tool button')).find((b) =>
      (b.textContent ?? '').includes('不同意'),
    )
    await act(async () => {
      badBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip.bad')).toHaveLength(1)
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('回复：空内容 ↵ 不记（标红）；isComposing 的 ↵ 不记；填内容 ↵ 记下', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    const replyBtn = Array.from(app.host.querySelectorAll('.review-tool button')).find((b) =>
      (b.textContent ?? '').includes('回复'),
    )
    await act(async () => {
      replyBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const ta = app.host.querySelector('.review-tool textarea') as HTMLTextAreaElement
    expect(ta).toBeTruthy()
    // 空内容 ↵：不记，边框标红
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
    expect(ta.className).toContain('need')
    // isComposing 的 ↵：输入法组字，不是确认
    await act(async () => {
      setValue?.call(ta, '写好了')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      ta.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
      )
    })
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
    // 填了内容 ↵：记下、工具条关
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip.say')).toHaveLength(1)
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('Esc 关工具条（不在 DOM）', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    expect(app.host.querySelector('.review-tool')).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('点工具条外关闭', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      app.host.querySelector('.log')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('气泡 × 删条目', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      app.host
        .querySelector('.review-chip button')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
  })

  it('chip 改判：点 say 气泡开回复框，可改字、可「删除这条」', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    // 先记一条回复
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('回复'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const ta = app.host.querySelector('.review-tool textarea') as HTMLTextAreaElement
    await act(async () => {
      setValue?.call(ta, '原回复')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    // 点 chip 重开回复框：带原回复、有「删除这条」
    await act(async () => {
      app.host
        .querySelector('.review-chip')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const ta2 = app.host.querySelector('.review-tool textarea') as HTMLTextAreaElement
    expect((ta2 as HTMLTextAreaElement).value).toBe('原回复')
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('删除这条'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('chip 改判：点 ok 气泡开工具条，点不同意改判', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      app.host
        .querySelector('.review-chip')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // 当前结论高亮
    expect(app.host.querySelector('.review-tool button.on')?.textContent ?? '').toContain('同意')
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('不同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(app.host.querySelectorAll('.review-chip.bad')).toHaveLength(1)
    expect(app.host.querySelectorAll('.review-chip.ok')).toHaveLength(0)
  })

  it('发送：批阅块逐字拼进 payload、发出后清空', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const ta = app.host.querySelector('.composer textarea') as HTMLTextAreaElement
    await act(async () => {
      setValue?.call(ta, '正文内容')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    const sent = posted.filter((m) => m.type === 'send').at(-1)
    expect(sent && sent.type === 'send' ? sent.text : null).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「这是已完成的回答」\n\n正文内容',
    )
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
  })

  it('只有批阅、正文空：也能发', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const ta = app.host.querySelector('.composer textarea') as HTMLTextAreaElement
    await act(async () => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    const sent = posted.filter((m) => m.type === 'send').at(-1)
    expect(sent && sent.type === 'send' ? sent.text : null).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「这是已完成的回答」',
    )
  })

  it('发送按钮：只有批阅、正文空 → 未 disabled，点按钮发出批阅块并清空', async () => {
    const app = mount()
    app.send(state(false))
    say(app, '这是已完成的回答')
    await selectAndMouseUp(app, app.host.querySelector('.assistant.markdown') as Element)
    await act(async () => {
      Array.from(app.host.querySelectorAll('.review-tool button'))
        .find((b) => (b.textContent ?? '').includes('同意'))
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const btn = app.host.querySelector('button.send-btn') as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const sent = posted.filter((m) => m.type === 'send').at(-1)
    expect(sent && sent.type === 'send' ? sent.text : null).toBe(
      '〔批阅〕对回复的逐条意见：\n1. ✓ 同意：「这是已完成的回答」',
    )
    expect(app.host.querySelectorAll('.review-chip')).toHaveLength(0)
  })

  it('发送按钮：正文空、无批阅/附件/图片 → disabled', async () => {
    const app = mount()
    app.send(state(false))
    const btn = app.host.querySelector('button.send-btn') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.disabled).toBe(true)
  })

  it('发送按钮：只有附件、正文空 → 未 disabled', async () => {
    const app = mount()
    app.send(state(false))
    // jsdom 没有 DataTransfer：原生 Event + defineProperty 伪造（dropPaths.ts
    // 的 DropData 只要求 files/types/getData 的最小形状）。走 OS 文件拖分支
    // （hasOsFileDrag：files.length > 0），File 的 Electron path 扩展直接给对象
    const dt = { files: [{ path: '/tmp/x/notes.md' }], types: ['Files'], getData: () => '' }
    const ev = new Event('drop', { bubbles: true })
    Object.defineProperty(ev, 'dataTransfer', { value: dt })
    await act(async () => {
      document.dispatchEvent(ev)
    })
    // 附件确实挂上（.file-chip 是 Composer 的附件气泡）
    expect(app.host.querySelectorAll('.file-chip')).toHaveLength(1)
    const btn = app.host.querySelector('button.send-btn') as HTMLButtonElement
    expect(btn.disabled).toBe(false)
  })

  it('streaming 回复里选区：不出工具条', async () => {
    const app = mount()
    app.send(state(false))
    app.send(state(true))
    say(app, '流式中的回答')
    const streaming = app.host.querySelector('.assistant.markdown.streaming') as Element
    expect(streaming).toBeTruthy()
    await selectAndMouseUp(app, streaming)
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })

  it('选区跨两条回复：不出工具条', async () => {
    const app = mount()
    app.send(state(false))
    // 两轮（user 开头各算一轮）：折叠后各留最终回答，两条 assistant 都渲染
    app.send({
      type: 'hydrate',
      items: [
        { kind: 'user', text: '第一问' },
        { kind: 'assistant', text: '回复甲' },
        { kind: 'user', text: '第二问' },
        { kind: 'assistant', text: '回复乙' },
      ],
      epoch: 1,
    })
    const marks = Array.from(app.host.querySelectorAll('.assistant.markdown'))
    expect(marks.length).toBeGreaterThanOrEqual(2)
    const a = marks[0]
    const b = marks[1]
    if (a === undefined || b === undefined) throw new Error('需要两条 assistant')
    const range = document.createRange()
    range.setStart(a.querySelector('p')?.firstChild ?? a, 0)
    range.setEnd(b.querySelector('p')?.firstChild ?? b, 2)
    const sel = document.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
    await act(async () => {
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(app.host.querySelector('.review-tool')).toBeNull()
  })
})
