// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToHost, ToWebview } from '../src/protocol.ts'
import { App } from '../webview/App.tsx'

/**
 * 上下文分析面板的**接线**（同 footer-wiring 的纪律：从最外层驱动，
 * 单测全绿而接线是断的这种失败模式在这里被抓）。
 *
 * 链路：step_finish 带出 contextTokens → 底栏出现「上下文 X」可点 →
 * 点击发 get_regions → 宿主回 regions → 面板渲染分区表 → Esc 关。
 */

const sent: ToHost[] = []
let cleanup: (() => void) | null = null

afterEach(() => {
  cleanup?.()
  cleanup = null
  sent.length = 0
})

function mount() {
  Object.defineProperty(window, 'acquireVsCodeApi', {
    value: () => ({ postMessage: (msg: unknown) => sent.push(msg as ToHost) }),
    configurable: true,
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => root.render(createElement(App)))
  cleanup = () => {
    act(() => root.unmount())
    host.remove()
  }
  return {
    send: (msg: ToWebview) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: msg }))
      }),
    clickCtx: () =>
      act(() => {
        // 记忆按钮也用 .usage-ctx（常驻）——按 title 锚定上下文按钮自己
        const btn = host.querySelector<HTMLButtonElement>('[title="上下文分区分析"]')
        if (!btn) throw new Error('「上下文 X」按钮没渲染出来')
        btn.click()
      }),
    clickTab: (name: string) =>
      act(() => {
        // 用自己的 host 圈定（document 全局查会撞上别的 mount 残留的树）
        const btn = Array.from(
          host.querySelectorAll<HTMLButtonElement>('.branch-strip button'),
        ).find((x) => (x.textContent ?? '').trim() === name)
        if (!btn) throw new Error(`没有「${name}」tab`)
        btn.click()
      }),
    esc: () =>
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      }),
    html: () => host.innerHTML,
  }
}

const state: ToWebview = {
  type: 'state',
  running: false,
  folder: '/tmp/x',
  current: { provider: 'p', model: 'm' },
  models: [{ provider: 'p', model: 'm' }],
  effort: 'high',
  effortOverridden: false,
  presets: [],
  summaryInContext: true,
  attendance: 'attended',
  imagesEnabled: false,
  contextWindow: 0,
}

const finish: ToWebview = {
  type: 'agent',
  at: 1,
  event: {
    type: 'step_finish',
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      reasoningTokens: 0,
    },
    contextTokens: 67_300,
  },
}

const info: Extract<ToWebview, { type: 'regions' }>['info'] = {
  at: '2026-09-11T20:00:00.000Z',
  contextWindow: 256_000,
  maxTokens: 16_000,
  budget: 238_000,
  overhead: 3_283,
  cold: 6_974,
  warm: 0,
  hot: 2_273,
  stub: 0,
  floor: 2_625,
  live: 44_007,
  real: null,
}

describe('上下文分析面板接线', () => {
  it('step_finish 出数 → 按钮出现；点击发 get_regions；regions 回来渲染；Esc 关', () => {
    const app = mount()
    app.send(state)
    // 无条件渲染（2026-11-03：冷启动也要能进面板切「精简上下文」）——
    // 但没数据时只有按钮壳，数字还没来（记忆按钮共用 .usage-ctx 类，
    // 锚 title 才是「上下文按钮」自己的标识）
    expect(app.html()).toContain('title="上下文分区分析"')
    expect(app.html()).not.toContain('67.3k')

    app.send(finish)
    app.clickCtx()
    expect(sent.some((m) => m.type === 'get_regions')).toBe(true)
    // 取数中的空态（还没有 regions 消息回来）
    expect(app.html()).toContain('取数中')

    app.send({ type: 'regions', info })
    const html = app.html()
    expect(html).toContain('上下文分析')
    expect(html).toContain('冷区')
    expect(html).toContain('不可卸')
    expect(html).toContain('空闲')
    expect(html).toContain('67.3k') // contextTokens 的徽标（fmtTok）

    app.esc()
    expect(app.html()).not.toContain('上下文分析')
  })

  it('宿主回 null（从未跑过）：显示空态而不是崩', () => {
    const app = mount()
    app.send(state)
    app.send(finish)
    app.clickCtx()
    app.send({ type: 'regions', info: null })
    expect(app.html()).toContain('还没有记录')
  })

  it('范围列已删（2026-09-30）：行里只剩标签、token、占比', () => {
    const app = mount()
    app.send(state)
    app.send(finish)
    app.clickCtx()
    app.send({ type: 'regions', info })
    expect(app.html()).not.toContain('ctx-range')
    expect(app.html()).toContain('上下文分析')
  })
})

/**
 * V2 版式（2026-09-20 拍板）的**结构**断言，不是内容。
 *
 * 旧版每行一根 `min(pct,8)*4` 的短条：70% 的空闲和 8.5% 的未卸载画出来
 * 一样长，看图得到的结论是反的。改成顶部一条按真实比例的堆叠总览条，
 * 空闲不进堆叠（露出的轨道底色就是它）。这条测试盯住那个「真实比例」——
 * 退回截断实现的话 width 就不再等于占比，断言会挂
 */
describe('上下文面板 V2 版式', () => {
  it('堆叠条按真实比例、空闲不进段；每行有色点', () => {
    const app = mount()
    app.send(state)
    app.send(finish)
    app.clickCtx()
    app.send({ type: 'regions', info })
    const html = app.html()

    // 堆叠条存在，且段数 = 行数 − 1（空闲那行不进堆叠）
    expect(html).toContain('ctx-stack')
    const segs = html.split('ctx-stack')[1]?.split('</div>')[0] ?? ''
    expect(segs.match(/<span/g)?.length).toBe(8)

    // 真实比例：live 44,007 / 256,000 = 17.19%，不被截断到 8%
    expect(segs).toContain('width: 17.19')
    // 旧版的表格结构已经不在
    expect(html).not.toContain('ctx-table')
    // 每行一个色点
    expect(html.match(/ctx-dot/g)?.length).toBe(9)
  })

  it('有真实 usage：各区按 real/估算和 同比例缩放，输出预留不缩；没有就标估算值', () => {
    // 估算和 3283+6974+2273+2625+44007 = 59,162；real 取两倍 → 系数正好 2。
    // live 44,007×2 = 88,014 / 256,000 = 34.38%；输出预留 16k 仍是 6.25%
    const app = mount()
    app.send(state)
    app.send(finish)
    app.clickCtx()
    app.send({ type: 'regions', info: { ...info, real: 118_324 } })
    const html = app.html()
    const segs = html.split('ctx-stack')[1]?.split('</div>')[0] ?? ''
    expect(segs).toContain('width: 34.38')
    expect(segs).toContain('width: 6.25')
    expect(html).not.toContain('（估算）') // 校准过是常态：不加任何标注

    const raw = mount()
    raw.send(state)
    raw.send(finish)
    raw.clickCtx()
    raw.send({ type: 'regions', info })
    expect(raw.html()).toContain('width: 17.19') // 没 real：原样估算
    expect(raw.html()).toContain('（估算）')
  })

  it('精简上下文开关分支独立（显示层）：任务切回主任务，开关恢复主任务的档位', () => {
    const app = mount()
    // 主任务 state：开（mainSummaryRef 记下）
    app.send(state)
    // 任务条上出现任务 → 点它的 tab（该任务在快照里是关）
    app.send({
      type: 'tasks',
      folder: '/tmp/x',
      tasks: [
        {
          name: '调研',
          status: 'idle',
          lastText: '',
          current: null,
          effort: null,
          effortOverridden: false,
          presets: [],
          imagesEnabled: false,
          contextWindow: 0,
          pullSegments: false,
          attendance: 'attended',
          summaryInContext: false,
        },
      ],
    })
    app.clickTab('调研')
    app.send({ type: 'task_hydrate', folder: '/tmp/x', name: '调研', items: [] })
    // 任务面板：精简开着（任务精简中）——2026-11-23 起开关是 toggle 行，
    // 状态看 aria-pressed / ctx-toggle.on，不再是文字「：开/关」
    app.clickCtx()
    const html = app.html()
    // 后台主任务推 state（主任务自己的标准装配）：任务面板不被冲掉
    app.send(state)
    expect(app.html()).toContain('aria-pressed="true"')
    // 切回主任务：恢复主任务的档位（标准装配 → toggle 熄灭）
    app.clickTab('主任务')
    expect(app.html()).toContain('aria-pressed="false"')
  })
})
