import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Session, SetTimer } from '@simple-code/core'
import { MEMORY_RELATIVE } from '@simple-code/core'
import { afterEach, describe, expect, it } from 'vitest'
import type { BridgeDeps } from '../src/bridge.ts'
import { createBridge } from '../src/bridge.ts'
import type { ToWebview } from '../src/protocol.ts'

/**
 * 跨项目任务的回执分流（personal-assistant-m2.md §3.3）：manifest 有 origin
 * 的任务，完成回调不写本目录信箱、改走网关上行（deps.xtaskPost）；ack 之前
 * callback 保持 pending、网关连回时重试；无 origin 的本地回调行为不变（回归）。
 * 网关侧的落盘待投在 gateway-xtask.test.ts；这里只测窗口侧任务中心的分流。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const settleN = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await settle()
}
const neverTimer: SetTimer = () => () => {}

const ORIGIN = { folder: '/w/assistant', owner: '' }

/** 任务的假 session：send 产完事件即止 */
const fakeTaskSession = (events: { type: string; text?: string }[]): Session =>
  ({
    root: '/tmp/x',
    messages: () => [],
    historyRows: () => [],
    historyRowsWindowed: () => ({ rows: [], floor: null }),
    lastTurnError: () => null,
    lastResponseAt: () => null,
    isRunning: () => false,
    takeTaskResults: () => 0,
    interrupt: () => {},
    bgSnapshot: () => [],
    terminateBg: () => [],
    setModel: () => {},
    setEffort: () => {},
    effortState: () => ({ effort: 'high', overridden: false }),
    presetState: () => ({ current: undefined, available: [] }),
    summarizeIdle: async () => false,
    summaryDebt: () => false,
    seal: () => {},
    close: async () => {},
    send: () =>
      (async function* () {
        for (const ev of events) yield ev as never
      })(),
    config: {
      config: {
        provider: 'p',
        model: 'm',
        providers: { p: { models: { m: {} } } },
        memory: { idleSummarizeDelayMs: 0 },
      },
      model: { effort: 'high', capabilities: { images: false }, contextWindow: 200_000 },
      request: { effort: 'high' },
    },
  }) as unknown as Session

/** 主任务的假 session（回调点火路径要它不炸） */
const fakeMainSession = (): Session =>
  ({
    ...({} as Record<string, unknown>),
    root: '/tmp/x',
    messages: () => [],
    historyRows: () => [],
    historyRowsWindowed: () => ({ rows: [], floor: null }),
    lastTurnError: () => null,
    lastResponseAt: () => null,
    isRunning: () => false,
    takeTaskResults: () => 0,
    interrupt: () => {},
    bgSnapshot: () => [],
    terminateBg: () => [],
    setModel: () => {},
    setEffort: () => {},
    effortState: () => ({ effort: 'high', overridden: false }),
    presetState: () => ({ current: undefined, available: [] }),
    summarizeIdle: async () => false,
    summaryDebt: () => false,
    close: async () => {},
    send: () => (async function* () {})(),
    config: {
      config: {
        provider: 'p',
        model: 'm',
        providers: { p: { models: { m: {} } } },
        memory: { idleSummarizeDelayMs: 0 },
      },
      model: { effort: 'high', capabilities: { images: false }, contextWindow: 200_000 },
      request: { effort: 'high' },
    },
    defaultModel: { provider: 'p', model: 'm' },
  }) as unknown as Session

type XPosted = {
  folder: string
  origin: typeof ORIGIN
  task: string
  status: string
  reply: string
}

function originHarness(opts: {
  taskEvents?: { type: string; text?: string }[]
  mainEvents?: { type: string; text?: string }[]
  /** 复用这个目录建 bridge（恢复测试：第一段留下的 manifest 要被第二段扫到） */
  folder?: string
}) {
  const posted: ToWebview[] = []
  const xPosted: XPosted[] = []
  let postOk = true
  const events = opts.taskEvents ?? [{ type: 'text_delta', text: '查完了：结论在此' }]
  const folder = opts.folder ?? mkdtempSync(join(tmpdir(), 'sc-tasksxt-'))
  if (opts.folder === undefined) dirs.push(folder)
  const deps = {
    post: (m: ToWebview) => {
      posted.push(m)
    },
    session: async () => fakeMainSession(),
    taskSession: async () => fakeTaskSession(events),
    xtaskPost: async (x: XPosted): Promise<boolean> => {
      xPosted.push(x)
      return postOk
    },
    folder,
    openExternal: async () => true,
    openFile: async () => {},
    savedChoice: () => null,
    saveChoice: () => {},
    clearChoice: () => {},
    setTimer: neverTimer,
  } satisfies BridgeDeps
  const bridge = createBridge(deps)
  return {
    bridge,
    folder,
    posted,
    xPosted: () => xPosted,
    setPostOk: (v: boolean) => (postOk = v),
  }
}

const mailbox = (folder: string): { owner: string; text: string }[] => {
  const db = new DatabaseSync(join(folder, MEMORY_RELATIVE, 'state.db'))
  const rows = db.prepare(`SELECT owner, text FROM task_results ORDER BY id`).all() as {
    owner: string
    text: string
  }[]
  db.close()
  return rows
}

const manifestOf = (folder: string): Record<string, unknown> => {
  const dir = join(folder, '.simple-code', 'tasks')
  const file = readdirSync(dir).find((f) => f.endsWith('.json')) ?? ''
  return JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>
}

describe('跨项目任务回执（origin 分流）', () => {
  it('origin 任务首轮完成 → 发网关（xtaskPost），不写本目录信箱；manifest 记 origin 并标 done', async () => {
    const h = originHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({
      brief: '跨查某库',
      owner: '',
      origin: ORIGIN.folder,
    })
    await settleN()
    expect(h.xPosted()).toEqual([
      {
        folder: h.folder,
        origin: ORIGIN,
        task: '跨查某库',
        status: '完成',
        reply: '查完了：结论在此',
      },
    ])
    expect(mailbox(h.folder)).toEqual([]) // 不写本目录信箱
    expect(manifestOf(h.folder).origin).toEqual(ORIGIN)
    expect(manifestOf(h.folder).callback).toBe('done')
  })

  it('xtaskPost 失败（网关不在）→ callback 保持 pending 不落信箱；网关连回重试成功才 done', async () => {
    const h = originHarness({})
    h.setPostOk(false)
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '跨查某库', owner: '', origin: ORIGIN.folder })
    await settleN()
    expect(h.xPosted()).toHaveLength(1) // 试过一次（失败）
    expect(manifestOf(h.folder).callback).toBe('pending') // ack 没到不算完
    expect(mailbox(h.folder)).toEqual([])
    // 网关连回（gateway.ts onConnect 触发的重试入口）
    h.setPostOk(true)
    h.bridge.resendXResults()
    await settleN()
    expect(h.xPosted()).toHaveLength(2)
    expect(manifestOf(h.folder).callback).toBe('done')
  })

  it('无 origin 的本地任务回调行为不变（回归）：写信箱、不动 xtaskPost', async () => {
    const h = originHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '本地调研', owner: '' })
    await settleN()
    expect(mailbox(h.folder)).toEqual([
      { owner: '', text: '〔任务结果〕本地调研 · 完成\n查完了：结论在此' },
    ])
    expect(h.xPosted()).toEqual([])
  })

  it('出错的任务：status 带出错原文发网关', async () => {
    const h = originHarness({
      taskEvents: [{ type: 'error' }, { type: 'text_delta', text: '半截回答' }],
    })
    // error 事件的 message 字段（fakeTaskSession 只透传 type/text）
    // 直接用真事件形态：error 事件带 message
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '会出错的', owner: '', origin: ORIGIN.folder })
    await settleN()
    const x = h.xPosted()[0]
    expect(x?.task).toBe('会出错的')
    expect(x?.status).toContain('出错')
  })

  it('reload 打断（恢复路径补「被停止」回调）→ 有 origin 的走网关分流', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskxrestore-'))
    dirs.push(folder)
    // 第一段：派 origin 任务，postOk=false 让首轮回调交付不出去，随后
    // dispose（模拟窗口重载），manifest 留 pending
    const h = originHarness({ folder })
    h.setPostOk(false)
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '跨查被打断', owner: '', origin: ORIGIN.folder })
    await settleN()
    expect(manifestOf(h.folder).callback).toBe('pending')
    h.bridge.dispose()
    // 第二段：同目录重开 bridge（reload 恢复）——pending 的 origin 任务
    // 补「被停止（窗口重载打断）」，走网关分流
    const h2 = originHarness({ folder })
    h2.bridge.handle({ type: 'ready' })
    await settleN()
    expect(h2.xPosted()).toHaveLength(1)
    expect(h2.xPosted()[0]?.status).toBe('被停止（窗口重载打断）')
    expect(h2.xPosted()[0]?.origin).toEqual(ORIGIN)
    expect(manifestOf(folder).callback).toBe('done')
  })
})

describe('跨项目续派（sendByOrigin，12-12）', () => {
  it('origin 匹配 → 发消息、该轮跑完自动经 sendXResult 以状态「回复」回传', async () => {
    const h = originHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '跨查某库', owner: '', origin: ORIGIN.folder })
    await settleN()
    expect(h.xPosted()).toHaveLength(1)
    expect(h.xPosted()[0]?.status).toBe('完成')
    // 续派（助手目录经网关 xsend 转来）：跑着/停着都发得进
    const err = h.bridge.taskSendByOrigin('跨查某库', '〔task-send〕再查一下 X', ORIGIN.folder)
    expect(err).toBe(null)
    await settleN(12)
    expect(h.xPosted()).toHaveLength(2)
    expect(h.xPosted()[1]?.task).toBe('跨查某库')
    expect(h.xPosted()[1]?.status).toBe('回复')
    expect(h.xPosted()[1]?.reply).toBe('查完了：结论在此')
  })

  it('origin 带尾斜杠也认（比对按 resolve）', async () => {
    const h = originHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '跨查某库', owner: '', origin: ORIGIN.folder })
    await settleN()
    const err = h.bridge.taskSendByOrigin('跨查某库', '续', `${ORIGIN.folder}/`)
    expect(err).toBe(null)
    await settleN(12)
    expect(h.xPosted()).toHaveLength(2)
  })

  it('非自己派出的（本地任务无 origin）→ 拒；任务不存在 → 拒；都不发轮', async () => {
    const h = originHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '本地调研', owner: '' })
    await settleN()
    expect(h.bridge.taskSendByOrigin('本地调研', '续', ORIGIN.folder)).toBe(
      '不是你派出的跨项目任务',
    )
    expect(h.bridge.taskSendByOrigin('没有的任务', '续', ORIGIN.folder)).toContain(
      '没有任务「没有的任务」',
    )
    expect(h.bridge.taskSendByOrigin('本地调研', '续', '/w/别的助手目录')).toBe(
      '不是你派出的跨项目任务',
    )
    await settleN(4)
    expect(h.xPosted()).toEqual([]) // 本地任务的回调照旧走信箱（已有一条），不走网关
    expect(mailbox(h.folder)).toHaveLength(1)
  })
})
