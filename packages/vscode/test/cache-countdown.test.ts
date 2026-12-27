// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { ToWebview } from '../src/protocol.ts'
import { STYLE } from '../src/style.ts'
import { App } from '../webview/App.tsx'
import { cacheCountdown } from '../webview/cache-countdown.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * 底栏「缓存 N 分」倒计时（12-11 冻结例外）。
 * 显示规则是用户逐条批阅拍板的：在途满值、工具/等审批/空闲倒数、
 * 不足 1 分 <1 分、过期灰显、从没响应过不显示。当晚改紧凑式（方案 B）：
 * 无「缓存」bar-word、值不带空格、过期只剩灰图标。这里守纯函数的分钟
 * 边界和挂载后的 DOM 结构（位置、无 bar-word、灰显、title 状态句、分支跟流）。
 */

const TTL = 300_000 // 5 分
const MIN = 60_000

describe('显示计算（纯函数）', () => {
  const opts = (over: Partial<Parameters<typeof cacheCountdown>[0]>) => ({
    anchor: 0,
    ttlMs: TTL,
    now: 100 * MIN,
    running: false,
    pendingTools: false,
    ...over,
  })

  it('从没响应过（anchor null）或没有 TTL 数据 → 不显示', () => {
    expect(cacheCountdown(opts({ anchor: null }))).toBeNull()
    expect(cacheCountdown(opts({ ttlMs: 0 }))).toBeNull()
  })

  it('请求在途（running 且无挂起工具）→ 满值不动，不看剩余', () => {
    // anchor 已经是 4 分前：在途仍显示满值（起点是 markResponded，请求
    // 结束就刷新——note 拍板「运行中应该一直不变才对」）
    const st = cacheCountdown(opts({ running: true, anchor: 100 * MIN - 4 * MIN }))
    expect(st).toEqual({ value: '5分', expired: false })
  })

  it('在途但有挂起工具（工具执行/等审批）→ 照常倒数，不是满值', () => {
    // 对照上一条：防「满值分支不看 pendingTools」的假实现
    const st = cacheCountdown(
      opts({ running: true, anchor: 100 * MIN - 4 * MIN, pendingTools: true }),
    )
    expect(st).toEqual({ value: '1分', expired: false })
  })

  it('分钟边界：剩余 4:59 → 4分（向下取整）', () => {
    const st = cacheCountdown(opts({ anchor: 100 * MIN - (TTL - 4 * MIN - 59_000) }))
    expect(st).toEqual({ value: '4分', expired: false })
  })

  it('分钟边界：剩余 0:59 → <1分', () => {
    const st = cacheCountdown(opts({ anchor: 100 * MIN - (TTL - 59_000) }))
    expect(st).toEqual({ value: '<1分', expired: false })
  })

  it('剩余 0 或负 → 已过期：值空串（只剩灰图标），带灰显标记', () => {
    expect(cacheCountdown(opts({ anchor: 100 * MIN - TTL }))).toEqual({
      value: '',
      expired: true,
    })
    expect(cacheCountdown(opts({ anchor: 100 * MIN - TTL - 1 }))).toEqual({
      value: '',
      expired: true,
    })
  })

  it('满值 60分：ttl = 3600000（1h preset）不截成 59', () => {
    const st = cacheCountdown(opts({ ttlMs: 3_600_000, running: true }))
    expect(st).toEqual({ value: '60分', expired: false })
  })
})

let cleanup: (() => void) | null = null
afterEach(() => {
  cleanup?.()
  cleanup = null
})

function mount() {
  Object.defineProperty(window, 'acquireVsCodeApi', {
    value: () => ({ postMessage: () => {} }),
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
    host,
  }
}

const F = '/w/a'
const state = (over: Partial<Extract<ToWebview, { type: 'state' }>>): ToWebview => ({
  type: 'state',
  running: false,
  folder: F,
  current: { provider: 'p', model: 'm1' },
  models: [{ provider: 'p', model: 'm1' }],
  effort: 'high',
  effortOverridden: false,
  presets: [],
  attendance: 'attended',
  imagesEnabled: false,
  contextWindow: 0,
  summaryInContext: true,
  ...over,
})

describe('挂载渲染', () => {
  it('state 带 TTL 与起点 → 小时钟 + 数字、无「缓存」bar-word，位置在上下文按钮之后、记忆按钮之前', () => {
    const app = mount()
    // 剩余恰在「<1 分」档（59 秒），不受 interval 15s 重画影响
    app.send(state({ cacheTtlMs: TTL, lastResponseAt: Date.now() - (TTL - 59_000) }))
    const cache = app.host.querySelector('.usage-cache')
    expect(cache).not.toBeNull()
    expect(cache?.querySelector('.codicon-clock')).not.toBeNull()
    // 紧凑式：不再有 bar-word，数字直接跟在图标后
    expect(cache?.querySelector('.bar-word')).toBeNull()
    expect(cache?.textContent).toContain('<1分')
    expect(cache?.textContent).not.toContain('<1 分')
    expect(cache?.textContent).not.toContain('缓存')
    // 位置：前一个兄弟是「上下文分区分析」按钮，后一个是「记忆面板」按钮
    expect(cache?.previousElementSibling?.getAttribute('title')).toBe('上下文分区分析')
    expect(cache?.nextElementSibling?.getAttribute('title')).toBe('记忆面板')
    // title 先说状态（在途/倒数都写当前值）再接估算口径
    expect(cache?.getAttribute('title')).toContain('缓存约剩 <1分。')
    expect(cache?.getAttribute('title')).toContain('服务端实际缓存可能更久')
    // 过期灰显的样式规则在场（主题变量，不写死色）
    expect(STYLE).toMatch(/\.bar \.usage-cache\.expired \{[^}]*--vscode-disabledForeground/)
  })

  it('超过 TTL → 只剩灰图标（文字为空）并带 expired class；title 说「已过期」+ 估算口径', () => {
    const app = mount()
    app.send(state({ cacheTtlMs: TTL, lastResponseAt: Date.now() - TTL - 60_000 }))
    const cache = app.host.querySelector('.usage-cache')
    expect(cache?.textContent?.trim()).toBe('')
    expect(cache?.classList.contains('expired')).toBe(true)
    expect(cache?.getAttribute('title')).toMatch(/^缓存已过期。SC 按 cacheTtlMs（5 分钟）估算：/)
    expect(cache?.getAttribute('title')).toContain('cacheTtlMs（5 分钟）估算')
    expect(cache?.getAttribute('title')).toContain('服务端实际缓存可能更久')
  })

  it('在途满值：title 的状态句写满值，不是剩余', () => {
    const app = mount()
    app.send(state({ cacheTtlMs: TTL, lastResponseAt: Date.now() - 4 * MIN, running: true }))
    const cache = app.host.querySelector('.usage-cache')
    expect(cache?.textContent).toContain('5分')
    expect(cache?.getAttribute('title')).toContain('缓存约剩 5分。')
  })

  it('state 不带新字段（老宿主/没建 session）→ 不渲染', () => {
    const app = mount()
    app.send(state({}))
    expect(app.host.querySelector('.usage-cache')).toBeNull()
  })

  it('step_finish 事件把起点刷到事件时刻：过期 → 回到有剩', () => {
    const app = mount()
    // 先过期
    app.send(state({ cacheTtlMs: TTL, lastResponseAt: Date.now() - TTL - 60_000 }))
    expect(app.host.querySelector('.usage-cache')?.classList.contains('expired')).toBe(true)
    // 90 秒前的一次 step_finish：剩余 5 分 - 1.5 分（边界各留半分，组件
    // 记的 now 可能比 anchor 旧一点点），向下取整 3 分
    app.send({
      type: 'agent',
      event: {
        type: 'step_finish',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          reasoningTokens: 0,
        },
        contextTokens: 1234,
      },
      at: Date.now() - 90_000,
    })
    expect(app.host.querySelector('.usage-cache')?.textContent).toContain('3分')
  })

  it('分支视图用分支自己的 TTL 与起点，不拿主干的显示', () => {
    const app = mount()
    app.send(state({ cacheTtlMs: TTL, lastResponseAt: Date.now() - (TTL - 59_000) }))
    // 分支：TTL 1 分、起点 30 秒前 → 剩 <1 分（主干是 <1 分但 TTL 不同，
    // 对照值刻意拉开：主干若被误用会显示过期——TTL 5 分、起点 30 秒前不是过期）
    app.send({
      type: 'tasks',
      folder: F,
      tasks: [
        {
          name: '调研',
          status: 'idle',
          lastText: '',
          current: null,
          effort: null,
          effortOverridden: false,
          contextWindow: 0,
          cacheTtlMs: MIN,
          summaryInContext: true,
          pullSegments: false,
          attendance: 'attended',
          presets: [],
          imagesEnabled: false,
        },
      ],
    })
    app.send({
      type: 'task_hydrate',
      name: '调研',
      folder: F,
      items: [],
      cacheAnchorAt: Date.now() - 30_000,
    })
    app.send({ type: 'select_task', task: '调研' })
    const cache = app.host.querySelector('.usage-cache')
    // 分支自己的账：1 分 TTL、30 秒前响应 → <1 分
    expect(cache?.textContent).toContain('<1分')
    // 主干那份是「5 分 TTL、59 秒剩」——如果错拿主干（主干起点配分支
    // TTL）会过期：紧凑式下过期是空串，所以断言文字非空就是对照
    expect(cache?.textContent).not.toBe('')
  })
})
