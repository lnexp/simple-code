/**
 * 任务的 bridge 接线（task-v3）。
 *
 * 引擎本身（owner 分治、号段、关闭流程）在 core 的 task.test.ts；
 * 这里只测宿主侧：派活闸门、task_agent 镜像、停止/关闭的 session
 * 生命周期、失败路径任务保留可重试、reload 恢复。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HistoryRow, Session, SetTimer } from '@simple-code/core'
import { listTaskManifests, MEMORY_RELATIVE, manifestPath, openStore } from '@simple-code/core'
import { describe, expect, it, vi } from 'vitest'
import type { BridgeDeps } from '../src/bridge.ts'
import { createBridge } from '../src/bridge.ts'
import type { Attendance, ToWebview } from '../src/protocol.ts'
import { frameBrief } from '../src/tasks.ts'
import type { ChatItem } from '../webview/events.ts'

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

/** 分身的假 session：send 产事件，interrupt/close 记调用 */
function fakeTaskSession(
  events: { type: string; text?: string; message?: string }[],
  hang?: () => Promise<void>,
) {
  const calls: string[] = []
  const sessions: Session[] = []
  /** 任务视图翻页（task_fetchHistory）的桩数据：用例自己配 */
  const taskPages: { cursor: number | null; rows: HistoryRow[]; next: number | null }[] = []
  /** 各任务 session 被调 historyPage 的实参记录（按 session 顺序分桶或平铺） */
  const pageCalls: { owner: string; cursor: number | null; live: boolean }[] = []
  // 每次新建 session 对象（真实行为：每个任务一个 getSession，config
  // 不共享——分支级开关各自独立的前提），calls 共享供断言。第一个对象
  // 预建：既有用例「先改 session 再 dispatch」改的就是它（make 首次返回它）
  const buildSession = () => {
    let floor: number | null = null
    // config 是固定对象（真实 loadConfig 的行为）：分支级开关切换往上面
    // 写，TaskState 与装配点读的是同一个
    const config = {
      config: {
        provider: 'p',
        model: 'm',
        providers: { p: { models: { m: {} } } },
        memory: { idleSummarizeDelayMs: 0 },
      },
      model: { effort: 'high', capabilities: { images: false }, contextWindow: 200_000 },
      request: { effort: 'high' },
    }
    const session = {
      root: '/tmp/x',
      // 会话身份（regions 行归属）。探针行带同一个 owner——get_regions
      // 按 session.owner 过滤，不按人起的任务名
      owner: 'task-分区探针',
      // v3 里任务与对话同一个 root/memoryRoot。get_regions 探针用
      // setMemoryRoot 把它指到探针目录（路由断言用）
      memoryRoot: '/tmp/x' + '-task',
      setMemoryRoot: (dir: string) => {
        ;(session as Record<string, unknown>).memoryRoot = dir
      },
      setFloor: (f: number | null) => {
        floor = f
      },
      messages: () => [],
      historyRows: () => [],
      // 任务视图翻页（task_fetchHistory）的桩：pages 用例自己配
      historyPage: (cursor: number | null, _limit: number, options?: { live?: boolean }) => {
        pageCalls.push({
          owner: String((session as { owner: string }).owner),
          cursor,
          live: options?.live ?? false,
        })
        const hit = taskPages.find((p) => p.cursor === cursor)
        return hit ? { rows: hit.rows, next: hit.next } : { rows: [], next: null }
      },
      historyRowsWindowed: () => ({ rows: [], floor }),
      lastTurnError: () => null,
      lastResponseAt: () => null,
      isRunning: () => false,
      takeTaskResults: () => 0,
      interrupt: () => {
        calls.push('interrupt')
      },
      bgSnapshot: () => [],
      terminateBg: () => [],
      setModel: (c: unknown) => {
        calls.push(`setModel:${JSON.stringify(c)}`)
      },
      setEffort: (e: unknown) => {
        calls.push(`setEffort:${e}`)
      },
      setSummaryInContext: (value: boolean) => {
        ;(config.config.memory as { summaryInContext?: boolean }).summaryInContext = value
      },
      effortState: () => ({ effort: 'high', overridden: false }),
      presetState: () => ({ current: undefined, available: [] }),
      summarizeIdle: async () => {
        calls.push('summarizeIdle')
        return false
      },
      summaryDebt: () => false,
      seal: () => {
        calls.push('seal')
      },
      consolidateForClose: async () => {
        calls.push('consolidateForClose')
        return 0
      },
      close: async () => {
        calls.push('close')
      },
      send: (text: string, images?: { data: string; mimeType: string }[]) => {
        calls.push(`send:${text}${images !== undefined ? `+${images.length}图` : ''}`)
        return (async function* () {
          for (const ev of events) yield ev as never
          if (hang) await hang()
        })()
      },
      config,
    } as unknown as Session
    sessions.push(session)
    return session
  }
  // 第一个对象立即建好：既有用例「先改 session 再 dispatch」改的就是
  // sessions[0]，make 首次返回它（不被新对象顶掉）
  const first = buildSession()
  let used = false
  const make = () => {
    if (used) return buildSession()
    used = true
    return first
  }
  return { make, calls, sessions, taskPages, pageCalls }
}

const neverTimer: SetTimer = () => () => {}

function taskHarness(options: {
  /** 复用前一个 harness 的值守态 store（跨 bridge 恢复测试） */
  attendanceStore?: {
    stored: Map<string, Attendance>
    get: (owner: string) => Attendance | null
    set: (owner: string, mode: Attendance) => void
  }
  mainEvents?: { type: string; text?: string }[]
  mainHang?: () => Promise<void>
  taskEvents?: { type: string; text?: string; message?: string }[]
  /** 任务的 send 产完事件后挂住，直到它 resolve（测停止） */
  taskHang?: () => Promise<void>
  /** 复用这个目录建 bridge（恢复测试：第一次留下的 task- 目录要被第二次
   *  扫到）。不传 = 独立临时目录 */
  folder?: string
  /** 造最小真主库（fork/merge 走真路径——纯 fake 环境里 merge 第一击
   *  就 fatal「主干还没有记忆」，测不了成功路径） */
  realStore?: boolean
  /** taskSession 工厂按次抛这些错（shift 取用），耗尽后返回正常 session。
   *  测 ensureSession 的 BUSY 重试与终态可见（2026-09-23 卡死回归） */
  taskSessionErrors?: Error[]
  /** 主任务配置里的 taskModels（agent 派任务 --model，规则 14） */
  taskModels?: { provider: string; model: string; effort?: string; use: string }[]
  /** 主任务建会话时的配置默认；不给 = 与 config 的 p/m 相同（没切过模型） */
  mainDefault?: { provider: string; model: string }
}) {
  const posted: ToWebview[] = []
  const mainCalls: string[] = []
  /** 主任务 session.send 的点火观测点（〔task〕唤醒 = send 被非人类输入调用） */
  const mainSends: string[] = []
  /** 主任务 takeTaskResults 被调次数（回调戳主任务的观测点） */
  let mainTakes = 0
  const mainTaken = (): number => {
    mainTakes++
    return 0
  }
  const taskFake = fakeTaskSession(
    options.taskEvents ?? [{ type: 'text_delta', text: '分身在干活' }],
    options.taskHang,
  )
  const built: string[] = []
  /** 两个 session 工厂各自收到的开轮回调（自动反思挂点，reflect-auto.ts） */
  const turnHooks: { main?: (turnsSince: (at: number) => number) => void; task?: unknown } = {}
  /** 两个 session 工厂各自收到的索引渲染完回调。bridge 里 onTurnStart 是
   *  TDZ 包装、onIndexRendered 传 autoReflect 本体，两者比不了 toBe——
   *  单记一份，断言两个工厂拿到的是同一个本体 */
  const indexHooks: { main?: () => void; task?: unknown } = {}
  const choiceStore = {
    stored: new Map<string, unknown>(),
    get: (dir: string) => (choiceStore.stored.get(dir) as never) ?? null,
    set: (dir: string, choice: unknown) => choiceStore.stored.set(dir, choice),
  }
  // 分支级历史摘要开关的持久化（Map 假实现，同 choiceStore 模式）
  const summaryStore = {
    stored: new Map<string, boolean>(),
    get: (owner: string) => summaryStore.stored.get(owner) ?? null,
    set: (owner: string, value: boolean) => summaryStore.stored.set(owner, value),
  }
  // 值守态的持久化（Map 假实现，owner 键；主干键带 folder: 前缀）。
  // options.attendanceStore 复用前一个 harness 的（跨 bridge 恢复测试）
  const attendanceStore =
    options.attendanceStore ??
    (() => {
      const s = {
        stored: new Map<string, Attendance>(),
        get: (owner: string) => s.stored.get(owner) ?? null,
        set: (owner: string, mode: Attendance) => s.stored.set(owner, mode),
      }
      return s
    })()
  const deps = {
    post: (m: ToWebview) => {
      posted.push(m)
    },
    session: async (_requestApproval, onTurnStart, onIndexRendered) => {
      turnHooks.main = onTurnStart
      indexHooks.main = onIndexRendered
      built.push('main')
      const session = {
        root: '/tmp/x',
        messages: () => [],
        historyRows: () => [],
        historyRowsWindowed: () => ({ rows: [], floor: null }),
        lastTurnError: () => null,
        lastResponseAt: () => null,
        isRunning: () => false,
        takeTaskResults: () => mainTaken(),
        interrupt: () => {},
        bgSnapshot: () => [],
        terminateBg: () => [],
        setModel: () => {},
        setEffort: () => {},
        setSummaryInContext: () => {},
        effortState: () => ({ effort: 'high', overridden: false }),
        presetState: () => ({ current: undefined, available: [] }),
        summarizeIdle: async () => {
          mainCalls.push('summarizeIdle')
          return false
        },
        close: async () => {},
        send: (t: string) => {
          mainSends.push(t)
          return (async function* () {
            for (const ev of options.mainEvents ?? []) yield ev as never
            if (options.mainHang) await options.mainHang()
          })()
        },
        get config() {
          return {
            config: {
              provider: 'p',
              model: 'm',
              providers: { p: { models: { m: {} } } },
              memory: { idleSummarizeDelayMs: 0 },
              taskModels: options.taskModels ?? [],
            },
            model: { effort: 'high', capabilities: { images: false }, contextWindow: 200_000 },
            request: { effort: 'high' },
          }
        },
        defaultModel: options.mainDefault ?? { provider: 'p', model: 'm' },
      } as unknown as Session
      return session
    },
    taskSession: async (_manifest, _requestApproval, onTurnStart, onIndexRendered) => {
      turnHooks.task = onTurnStart
      indexHooks.task = onIndexRendered
      built.push('task')
      const err = options.taskSessionErrors?.shift()
      if (err !== undefined) throw err
      return taskFake.make()
    },
    choiceStore,
    summaryStore,
    attendanceStore,
    folder: options.folder ?? mkdtempSync(join(tmpdir(), 'sc-taskwiring-')),
    openExternal: async () => true,
    openFile: async () => {},
    savedChoice: () => null,
    saveChoice: () => {},
    clearChoice: () => {},
    setTimer: neverTimer,
  } satisfies BridgeDeps
  if (options.realStore) {
    const store = openStore(deps.folder)
    const live: never[] = []
    const t = store.beginTurn({ model: 'p/m', effort: null })
    ;(live as unknown[]).push(
      { role: 'user', parts: [{ type: 'text', text: '主干问题' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '主干回答' }] },
    )
    store.save(live as never)
    store.finishTurn(t, 1, 'done')
    store.close()
  }
  const bridge = createBridge(deps)
  return {
    bridge,
    posted,
    taskFake,
    built,
    turnHooks,
    indexHooks,
    choiceStore,
    summaryStore,
    attendanceStore,
    depsFolder: deps.folder as string,
    mainCalls,
    mainTakes: () => mainTakes,
    mainSends: () => mainSends,
  }
}
const choiceStoreOf = (h: ReturnType<typeof taskHarness>): Map<string, unknown> =>
  h.choiceStore.stored

describe('分身任务接线', () => {
  it('派活 → tasks 快照 + task_agent 镜像 + 跑完置 idle', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身说' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    // find 会拿到 dispatch 时的第一份（running）——终态看最后一份
    const snapshot = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snapshot).toBeDefined()
    expect(snapshot?.tasks).toHaveLength(1)
    // idle = 可继续输入的空闲（2026-09-22 拍板：分支可交互，done 改 idle）
    expect(snapshot?.tasks[0]?.status).toBe('idle')
    // 分身的流事件以 task_agent 转发，不混进主对话的 agent
    expect(h.posted.some((m) => m.type === 'task_agent')).toBe(true)
    expect(h.posted.some((m) => m.type === 'agent')).toBe(false)
    // 任务目录在主干文件夹下 fork 出来（manifest 写进去才算派成）
  })

  it('任务轮末收尾分段计时：记一行 turn_end_host（带 owner）', async () => {
    const calls: Record<string, unknown>[] = []
    const mod = await import('../../core/src/runlog.ts')
    const spy = vi.spyOn(mod, 'logRun').mockImplementation((ev) => void calls.push(ev))
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身说' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    spy.mockRestore()
    const rows = calls.filter((c) => c.ev === 'turn_end_host')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      owner: expect.stringMatching(/^task-/),
      foldMs: expect.any(Number),
      items: expect.any(Number),
      postMs: expect.any(Number),
      tailMs: expect.any(Number),
    })
  })

  it('dispatch 撞 database is locked → 退避重试后自愈（不卡 running）', async () => {
    // 2026-09-23 实测回归：派任务撞上对话空闲摘要器写库，任务 session 建立
    // 炸 database is locked，被吞错后任务无声卡死在 running（零 turn 零报错）
    const h = taskHarness({
      taskEvents: [{ type: 'text_delta', text: '第二轮建立成功' }],
      taskSessionErrors: [new Error('database is locked'), new Error('database is locked')],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '撞锁任务' })
    // 重试退避 150/450ms——等过第三次尝试（真 setTimeout）
    await new Promise((r) => setTimeout(r, 700))
    for (let i = 0; i < 6; i++) await settle()
    const tasks = h.posted.filter((m) => m.type === 'tasks').at(-1) as
      | { tasks: { name: string; status: string; error?: string }[] }
      | undefined
    const t = tasks?.tasks.find((x) => x.name === '撞锁任务')
    expect(t?.status).toBe('idle') // 重试后跑完一轮，不是 running 也不是 error
    expect(h.posted.some((m) => m.type === 'task_agent')).toBe(true)
  })

  it('session 建立连续失败 → 任务进 error 态可见（不再无声 running）', async () => {
    const calls: Record<string, unknown>[] = []
    const mod = await import('../../core/src/runlog.ts')
    const spy = vi.spyOn(mod, 'logRun').mockImplementation((ev) => void calls.push(ev))
    const h = taskHarness({
      taskSessionErrors: Array.from({ length: 6 }, () => new Error('database is locked')),
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '永远撞锁' })
    await new Promise((r) => setTimeout(r, 900))
    for (let i = 0; i < 6; i++) await settle()
    spy.mockRestore()
    // runlog 也有一行（任务条的错误 reload 后就没了）
    expect(calls.filter((c) => c.ev === 'task_session_fail')).toMatchObject([
      { task: '永远撞锁', error: expect.stringContaining('database is locked') },
    ])
    const tasks = h.posted.filter((m) => m.type === 'tasks').at(-1) as
      | { tasks: { name: string; status: string; error?: string }[] }
      | undefined
    const t = tasks?.tasks.find((x) => x.name === '永远撞锁')
    expect(t?.status).toBe('error')
    expect(t?.error).toContain('会话建立失败')
    expect(t?.error).toContain('database is locked')
    // 错误进任务视图（原来只在 tab 的 hover 里，切进去一片空白）
    const hydrate = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate')
      .at(-1)
    const notice = hydrate?.items.find((i) => i.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', errorKind: '任务出错' })
    expect((notice as { text: string }).text).toContain('database is locked')
  })

  it('轮内 error 事件（如 PrefixBrokenError）→ 轮末 hydrate 后仍在任务视图', async () => {
    // 2026-09-23 真机：core 把轮内错误作为 error 事件产出、不抛；轮末 fold
    // 清空 replay，错误跟着消失，视图上就是「发了没反应」
    const h = taskHarness({
      taskEvents: [{ type: 'error', message: 'PrefixBrokenError: 前缀被改写' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '会出错' })
    await settle()
    await settle()
    const lastHydrate = () =>
      h.posted
        .filter((m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate')
        .at(-1)
    const notice = lastHydrate()?.items.find((i) => i.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', errorKind: '任务出错' })
    expect((notice as { text: string }).text).toContain('PrefixBrokenError')
    // 重开视图（task_open 补基线）照样在
    h.bridge.handle({ type: 'task_open', task: '会出错' })
    await settle()
    expect(lastHydrate()?.items.some((i) => i.kind === 'notice')).toBe(true)
  })

  it('第一轮跑着时：任务视图里有用户发的那条（ensureSession 的 fold 不许清掉待定气泡）', async () => {
    // 2026-09-23 真机：+任务 发 brief 后切进任务，看得到继承历史和任务的
    // 工具调用，唯独没有自己发的那条。ensureSession 建好会话就 fold 一次
    // 刷继承基线，fold 顺手清了 pendingTexts——而此刻 send 还没开始，用户
    // 消息既不在 historyRows 也不在 replay，第一轮全程消失
    const h = taskHarness({})
    let release: () => void = () => {}
    ;(h.taskFake.sessions[0] as unknown as { send: unknown }).send = () =>
      (async function* () {
        yield { type: 'text_delta', text: '干活中' } as never
        await new Promise<void>((r) => (release = r))
      })()
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '看看这个库' })
    await settle()
    await settle()
    h.bridge.handle({ type: 'task_open', task: '看看这个库' })
    await settle()
    const hydrates = h.posted.filter(
      (m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate',
    )
    expect(hydrates.length).toBeGreaterThan(0)
    // 每一份基线（含建会话后 fold 推的那份）都得有这条用户消息
    for (const hy of hydrates)
      expect(
        hy.items.some((i) => i.kind === 'user' && (i as { text: string }).text === '看看这个库'),
      ).toBe(true)
    release()
    await settle()
  })

  it('派活时主干在跑 → 照样开成（task-trunk 去掉主任务静止闸；对照：v3 这里 fatal 拒）', async () => {
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({
      mainEvents: [{ type: 'text_delta', text: '主干在跑' }],
      mainHang: () => blocked,
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'send', text: '问题' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '新任务' })
    await settle()
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
    expect(h.posted.some((m) => m.type === 'tasks')).toBe(true)
    release()
    await settle()
  })

  // task-trunk（2026-10-29 用户拍板）：开/关任务只写自己的行和段表，不再等主任务静止
  const taskNames = (h: ReturnType<typeof taskHarness>) =>
    h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
      ?.tasks.map((t) => t.name) ?? []
  const manifests = (h: ReturnType<typeof taskHarness>) =>
    readdirSync(join(h.depsFolder, '.simple-code', 'tasks')).filter((f) => f.endsWith('.json'))

  it('主任务在跑时点关闭：照样关掉（对照：v3 这里拒绝）', async () => {
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({
      mainEvents: [{ type: 'text_delta', text: '主干在跑' }],
      mainHang: () => blocked,
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '跑着也能关' })
    await settle()
    const name = taskNames(h)[0] as string
    h.bridge.handle({ type: 'send', text: '主任务开跑' })
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_close', name })
    for (let i = 0; i < 4; i++) await settle()
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
    expect(manifests(h)).toHaveLength(0)
    expect(h.taskFake.calls).toContain('close')
    release()
    await settle()
  })

  it('fork 撞锁（主任务摘要器在写库）→ 退避重试后开成', async () => {
    const h = taskHarness({ realStore: true })
    h.bridge.handle({ type: 'ready' })
    await settle()
    // 另一连接持写锁 = 对话空闲摘要器的写事务
    const holder = new DatabaseSync(join(h.depsFolder, MEMORY_RELATIVE, 'state.db'))
    holder.exec('BEGIN IMMEDIATE')
    h.bridge.handle({ type: 'task_dispatch', brief: '撞锁开任务' })
    await new Promise((r) => setTimeout(r, 200))
    holder.exec('COMMIT')
    holder.close()
    await new Promise((r) => setTimeout(r, 500))
    for (let i = 0; i < 6; i++) await settle()
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
    const last = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(last?.tasks.map((t) => t.name)).toContain('撞锁开任务')
  })

  it('fork 一直撞锁 → fatal「开任务失败」，不留半个任务', async () => {
    const h = taskHarness({ realStore: true })
    h.bridge.handle({ type: 'ready' })
    await settle()
    const holder = new DatabaseSync(join(h.depsFolder, MEMORY_RELATIVE, 'state.db'))
    holder.exec('BEGIN IMMEDIATE')
    h.bridge.handle({ type: 'task_dispatch', brief: '永远锁着' })
    await new Promise((r) => setTimeout(r, 1100))
    holder.exec('ROLLBACK')
    holder.close()
    for (let i = 0; i < 4; i++) await settle()
    const fatal = h.posted.find(
      (m): m is Extract<ToWebview, { type: 'fatal' }> => m.type === 'fatal',
    )
    expect(fatal?.message).toContain('开任务失败')
    expect(fatal?.message).toContain('database is locked')
    expect(h.posted.some((m) => m.type === 'tasks' && m.tasks.length > 0)).toBe(false)
    // 重试期间占的名字已释放：锁放开后同名能再开
    h.bridge.handle({ type: 'task_dispatch', brief: '永远锁着' })
    for (let i = 0; i < 6; i++) await settle()
    const last = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(last?.tasks.map((t) => t.name)).toContain('永远锁着')
  })

  it('插话失败 → 撤掉气泡、任务视图出常驻提示，下次发话清掉', async () => {
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({ taskEvents: [] })
    let n = 0
    ;(
      h.taskFake.sessions[0] as unknown as { send: (t: string) => AsyncGenerator<{ type: string }> }
    ).send = (_t: string) => {
      n++
      if (n === 1)
        return (async function* () {
          await blocked
        })()
      return (async function* () {
        throw new Error('loop 已坏')
      })()
    }
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '插话目标' })
    for (let i = 0; i < 4; i++) await settle()
    h.bridge.handle({ type: 'task_send', task: '插话目标', text: '顺便看下这个' })
    for (let i = 0; i < 4; i++) await settle()
    const hydrate = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate')
      .at(-1)
    const items = hydrate?.items ?? []
    expect(items.some((i) => i.kind === 'user' && i.text === '顺便看下这个')).toBe(false)
    expect(hydrate?.queued ?? [], '排队气泡也撤掉').toEqual([])
    const notice = items.find((i) => i.kind === 'notice')
    expect(notice).toMatchObject({ kind: 'notice', errorKind: '插话失败' })
    expect((notice as { text: string }).text).toContain('顺便看下这个')
    expect((notice as { text: string }).text).toContain('loop 已坏')
    release()
    for (let i = 0; i < 6; i++) await settle()
    // 轮末 fold 不清它（常驻）；用户再发话才清
    h.posted.length = 0
    h.bridge.handle({ type: 'task_open', task: '插话目标' })
    for (let i = 0; i < 4; i++) await settle()
    const reopened = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate')
      .at(-1)
    expect(reopened?.items.some((i) => i.kind === 'notice')).toBe(true)
  })

  it('停止 → 分身 session interrupt', async () => {
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({ taskEvents: [] })
    // 分身挂住不结束：send 之后不放
    ;(
      h.taskFake.sessions[0] as unknown as { send: (t: string) => AsyncGenerator<{ type: string }> }
    ).send = (_t: string) =>
      (async function* () {
        await blocked
      })()
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '长任务' })
    await settle()
    const name = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)?.tasks[0]?.name
    expect(name).toBeDefined()
    h.bridge.handle({ type: 'task_stop', name: name as string })
    await settle()
    expect(h.taskFake.calls).toContain('interrupt')
    release()
    await settle()
  })

  it('关闭中发消息被拒：不另起一轮、状态不被改回 running', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '关闭中别再跑' })
    for (let i = 0; i < 4; i++) await settle()
    // 关闭的摘要排空要调 LLM，窗口很长：让它挂住
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ;(h.taskFake.sessions[0] as unknown as { summarizeIdle: () => Promise<void> }).summarizeIdle =
      async () => {
        h.taskFake.calls.push('summarizeIdle')
        await gate
      }
    h.bridge.handle({ type: 'task_close', name: '关闭中别再跑' })
    for (let i = 0; i < 4; i++) await settle()
    const sendsBefore = h.taskFake.calls.filter((c) => c.startsWith('send:')).length
    h.bridge.handle({ type: 'task_send', task: '关闭中别再跑', text: '再干点活' })
    for (let i = 0; i < 4; i++) await settle()
    // 关闭中发消息被拒（宿主闸），不另起一轮、状态不被改回 running
    expect(h.taskFake.calls.filter((c) => c.startsWith('send:')).length).toBe(sendsBefore)
    const last = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(last?.tasks.find((t) => t.name === '关闭中别再跑')?.status).toBe('closing')
    expect(h.posted.some((m) => m.type === 'fatal' && m.message.includes('正在关闭'))).toBe(true)
    release()
    for (let i = 0; i < 6; i++) await settle()
  })

  it('runlog 对账（2026-09-30 补观测）：fork 记身份与父任务、摘要失败逐条记原因、close 记轮数/耗时/改动行数', async () => {
    const calls: Record<string, unknown>[] = []
    const mod = await import('../../core/src/runlog.ts')
    const spy = vi.spyOn(mod, 'logRun').mockImplementation((ev) => void calls.push(ev))
    try {
      const h = taskHarness({})
      h.bridge.handle({ type: 'ready' })
      await settle()
      h.bridge.handle({ type: 'task_dispatch', brief: '摘要会挂' })
      await settle()
      const fork = calls.find((c) => c.ev === 'task_fork')
      expect(fork).toMatchObject({ parent: '', via: 'user' }) // 在主任务 tab 里开的
      expect(typeof fork?.ms).toBe('number')
      // 开任务不开段：段等第一轮开始（store beginTurn）才开（规则 13，core task.test 有真库用例）
      expect(calls.some((c) => c.ev === 'segment_open' && c.owner === fork?.owner)).toBe(false)
      await h.bridge.dispatchFromAgent({ brief: 'agent 派的', owner: '' })
      expect(calls.filter((c) => c.ev === 'task_fork').at(-1)).toMatchObject({
        via: 'agent',
        parent: '',
      })
      const s = h.taskFake.sessions[0] as unknown as {
        summarizeIdle: () => Promise<boolean>
        summaryDebt: () => boolean
      }
      s.summarizeIdle = async () => {
        throw new Error('摘要模型 503')
      }
      s.summaryDebt = () => true
      const name = h.posted
        .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
        .at(-1)
        ?.tasks.find((t) => t.name === '摘要会挂')?.name
      h.bridge.handle({ type: 'task_close', name: name as string })
      for (let i = 0; i < 6; i++) await settle()
      const fails = calls.filter((c) => c.ev === 'task_close_summary_fail')
      expect(fails).toHaveLength(3)
      expect(String(fails[0]?.error)).toContain('摘要模型 503')
      const close = calls.find((c) => c.ev === 'task_close')
      expect(close).toMatchObject({ rounds: 3, failures: 3, debtLeft: true })
      // 仍有未清 L0 欠账时不收口（避免跨未摘要区合并）
      expect(h.taskFake.calls).not.toContain('consolidateForClose')
      for (const k of ['ms', 'flipped', 'sumDeleted', 'msgDeleted', 'segments']) {
        expect(typeof close?.[k]).toBe('number')
      }
    } finally {
      spy.mockRestore()
    }
  })

  it('关闭 → 摘要排空被调、manifest 删除、快照清空', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '查完就关' })
    await settle()
    const name = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)?.tasks[0]?.name
    h.bridge.handle({ type: 'task_close', name: name as string })
    for (let i = 0; i < 4; i++) await settle()
    // 收尾调了摘要器（债清是关闭的一部分）+ session 关了
    expect(h.taskFake.calls).toContain('summarizeIdle')
    expect(h.taskFake.calls).toContain('close')
    // 排空前先 seal：末轮 aborted 也得摘（note task-close-aborted-tail-unsummarized）
    expect(h.taskFake.calls.indexOf('seal')).toBeGreaterThan(-1)
    expect(h.taskFake.calls.indexOf('seal')).toBeLessThan(h.taskFake.calls.indexOf('summarizeIdle'))
    // L0 债排空后再收口、收口在 close 之前
    expect(h.taskFake.calls.indexOf('consolidateForClose')).toBeGreaterThan(
      h.taskFake.calls.indexOf('summarizeIdle'),
    )
    expect(h.taskFake.calls.indexOf('consolidateForClose')).toBeLessThan(
      h.taskFake.calls.indexOf('close'),
    )
    // manifest 删了（任务不复存在）
    expect(
      readdirSync(join(h.depsFolder, '.simple-code', 'tasks')).filter((f) => f.endsWith('.json')),
    ).toHaveLength(0)
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks).toHaveLength(0)
  })

  it('分支可交互：idle 后 task_send 起新一轮（send 再次调用、再镜像）', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '第一轮' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研分支' })
    await settle()
    await settle()
    h.posted.length = 0
    // 跑完 idle 后继续打字 = 分支的第二轮
    h.bridge.handle({ type: 'task_send', task: '调研分支', text: '接着说' })
    await settle()
    await settle()
    // 假 session 的 send 被再次调用（第一轮带框架句，第二轮原样）
    const sends = h.taskFake.calls.filter((c) => c.startsWith('send:'))
    expect(sends.at(-1)).toBe('send:接着说')
    // 第二轮的流也以 task_agent 镜像出来
    expect(h.posted.some((m) => m.type === 'task_agent')).toBe(true)
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks[0]?.status).toBe('idle')
  })

  it('关闭时 manifest 已不在（外部 finalize 过）→ 清条不报错，不再卡死', async () => {
    const h = taskHarness({ realStore: true })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '外部已收尾的任务' })
    for (let i = 0; i < 3; i++) await settle()
    const snap0 = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    const name = snap0?.tasks[0]?.name
    // 模拟外部 finalize：段已合回、manifest 已删（测试脚本/异常路径）
    const m = listTaskManifests(h.depsFolder).find((x) => x.name === name)
    expect(m).toBeDefined()
    rmSync(manifestPath(h.depsFolder, m!.owner))
    h.posted.length = 0
    h.bridge.handle({ type: 'task_close', name: name as string })
    for (let i = 0; i < 5; i++) await settle()
    // 不 fatal（此前 flipTaskLive 读 manifest 直接 ENOENT，任务永远关不掉）
    expect(h.posted.some((x) => x.type === 'fatal')).toBe(false)
    const snap = h.posted
      .filter((x): x is Extract<ToWebview, { type: 'tasks' }> => x.type === 'tasks')
      .at(-1)
    expect(snap?.tasks.some((t) => t.name === name)).toBe(false)
  })

  it('分支跑着时 task_send → 插话（session.send 直接入队，状态不降）', async () => {
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({ taskEvents: [] })
    ;(
      h.taskFake.sessions[0] as unknown as { send: (t: string) => AsyncGenerator<{ type: string }> }
    ).send = (t: string) => {
      h.taskFake.calls.push(`send:${t}`)
      return (async function* () {
        await blocked
      })()
    }
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '长活' })
    await settle()
    h.bridge.handle({ type: 'task_send', task: '长活', text: '插一句' })
    await settle()
    await settle()
    // 插话路径：send 第二次被调（真实 session 里这条是空流、入队即返回）
    expect(h.taskFake.calls.filter((c) => c.startsWith('send:')).at(-1)).toBe('send:插一句')
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks[0]?.status).toBe('running')
    release()
    await settle()
  })

  it('task_send 带图片：images 透传到任务 session（贴图在任务视图不再被丢）', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '第一轮' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '看图分支' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({
      type: 'task_send',
      task: '看图分支',
      text: '看这张图',
      images: [{ data: 'aGk=', mimeType: 'image/png' }],
    })
    await settle()
    await settle()
    const sends = h.taskFake.calls.filter((c) => c.startsWith('send:'))
    // 第二轮原样文本 + 图片一起进 session.send（第一轮是框架句，无图）
    expect(sends.at(-1)).toBe('send:看这张图+1图')
  })

  it('**分支插话等 input_delivered 才摆进镜像**：投递前在 queued，投递后排在 core 投递的位置', async () => {
    // 同 bridge 那条（2026-10-31 真机：实时与 reload 后插话位置相反）
    let open!: () => void
    const gate = new Promise<void>((r) => {
      open = r
    })
    let release!: () => void
    const blocked = new Promise<void>((r) => {
      release = r
    })
    const h = taskHarness({ taskEvents: [] })
    let calls = 0
    ;(
      h.taskFake.sessions[0] as unknown as { send: (t: string) => AsyncGenerator<{ type: string }> }
    ).send = (t: string) => {
      h.taskFake.calls.push(`send:${t}`)
      const first = calls++ === 0
      return (async function* () {
        if (!first) return // 插话：真实 session 入队即返回空流
        yield { type: 'tool_input_start', id: 't1', name: 'bash' }
        await gate // 工具跑着时插话
        yield { type: 'input_delivered' } // loop 顶出队
        yield { type: 'text_start' }
        await blocked
      })()
    }
    const reopen = async () => {
      h.posted.length = 0
      h.bridge.handle({ type: 'task_open', task: '长活' })
      await settle()
      return h.posted.find(
        (m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate',
      )
    }
    const shape = (items: ChatItem[] = []): string[] => {
      const from = items.findIndex((i) => i.kind === 'user' && i.text === '长活')
      return items.slice(from).map((i) => (i.kind === 'user' ? `user:${i.text}` : i.kind))
    }
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '长活' })
    await settle()
    await settle()
    h.bridge.handle({ type: 'task_send', task: '长活', text: '插一句' })
    await settle()
    await settle()

    const queued = await reopen()
    expect(shape(queued?.items)).toEqual(['user:长活', 'tool'])
    expect(queued?.queued).toEqual([{ kind: 'user', text: '插一句', interject: true }])

    open()
    await settle()
    const delivered = await reopen()
    expect(shape(delivered?.items)).toEqual(['user:长活', 'tool', 'user:插一句', 'assistant'])
    expect(delivered?.queued ?? []).toEqual([])
    const items = delivered?.items ?? []
    expect(items.find((i) => i.kind === 'user' && i.text === '长活')).not.toHaveProperty(
      'interject',
    )
    expect(items.find((i) => i.kind === 'user' && i.text === '插一句')).toMatchObject({
      interject: true,
    })
    release()
    await settle()
    // 轮结束 fold：插话已落库（基线重读），queued 清空，不再重复画
    expect((await reopen())?.queued ?? []).toEqual([])
  })

  it('task_open → 补一份 task_hydrate 基线（选中分支时宿主是唯一真相）', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分支经历' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '要看的分支' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_open', task: '要看的分支' })
    await settle()
    const hydrate = h.posted.find(
      (m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate',
    )
    expect(hydrate).toBeDefined()
    expect(hydrate?.name).toBe('要看的分支')
    // 内容来自 mirror（baseItems=historyRows + replay）。假 session 的
    // historyRows 是空数组、fold 已清 replay，所以基线为空——真库才有
    // 内容；这里只验「选中就有基线可拿」，内容正确性归 events.test
  })

  it('task_fetchHistory → 走任务自己的 session 翻页回 task_historyPage；任务已关闭回空页', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分支经历' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '要翻页的分支' })
    await settle()
    await settle()
    h.posted.length = 0

    // 任务 session 的翻页桩：cursor null → 一页旧事，还有下一页
    h.taskFake.taskPages.push({
      cursor: null,
      rows: [
        {
          id: 1,
          turnId: 5,
          role: 'user',
          parts: [{ type: 'text', text: '任务的旧消息' }],
          meta: null,
          elapsedMs: null,
          finishedAt: null,
          usage: null,
        },
      ],
      next: 42,
    })
    h.bridge.handle({ type: 'task_fetchHistory', task: '要翻页的分支', cursor: null })
    await settle()
    let page = h.posted.find(
      (m): m is Extract<ToWebview, { type: 'task_historyPage' }> => m.type === 'task_historyPage',
    )
    expect(page?.name).toBe('要翻页的分支')
    expect(page?.next).toBe(42)
    expect(page?.items).toEqual([{ kind: 'user', text: '任务的旧消息' }])

    // 不存在的任务（已关闭）：空页 + next=null，把 webview 的 loading 收掉
    h.bridge.handle({ type: 'task_fetchHistory', task: '已被关闭的分支', cursor: null })
    await settle()
    const pages = h.posted.filter(
      (m): m is Extract<ToWebview, { type: 'task_historyPage' }> => m.type === 'task_historyPage',
    )
    page = pages.at(-1)
    expect(page).toMatchObject({ name: '已被关闭的分支', items: [], next: null })
  })

  it('任务视图窗口化翻页：第一页从各任务自己的 floor 往下翻（带 live）；未推 hydrate 时起点不动，推了才动', async () => {
    let releaseSecond!: () => void
    let sendCount = 0
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '答' }] })
    const s0 = h.taskFake.sessions[0] as unknown as {
      owner: string
      setFloor: (f: number | null) => void
      send: (t: string) => AsyncGenerator<{ type: string; text?: string }>
    }
    s0.owner = 'task-a'
    s0.setFloor(40)
    s0.send = () => {
      sendCount++
      const wait = sendCount === 2
      return (async function* () {
        yield { type: 'text_delta', text: '答' }
        if (wait) await new Promise<void>((r) => (releaseSecond = r))
      })()
    }

    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '任务甲' })
    for (let i = 0; i < 4; i++) await settle()

    // 再开第二个任务，设不同的 floor，验证多任务各自的 floor 互不串
    h.bridge.handle({ type: 'task_dispatch', brief: '任务乙' })
    await settle()
    const s1 = h.taskFake.sessions[1] as unknown as {
      owner: string
      setFloor: (f: number | null) => void
    }
    s1.owner = 'task-b'
    s1.setFloor(80)
    // 刷一次任务乙的第二轮让 floor=80 落进任务乙运行态
    h.bridge.handle({ type: 'task_send', task: '任务乙', text: '续' })
    for (let i = 0; i < 4; i++) await settle()

    h.taskFake.pageCalls.length = 0
    h.bridge.handle({ type: 'task_fetchHistory', task: '任务甲', cursor: null })
    await settle()
    h.bridge.handle({ type: 'task_fetchHistory', task: '任务甲', cursor: 7 })
    await settle()
    h.bridge.handle({ type: 'task_fetchHistory', task: '任务乙', cursor: null })
    await settle()
    expect(h.taskFake.pageCalls).toEqual([
      { owner: 'task-a', cursor: 40, live: true },
      { owner: 'task-a', cursor: 7, live: true },
      { owner: 'task-b', cursor: 80, live: true },
    ])

    // 面板 detach 期间任务甲在后台跑完第二轮：fold 把 baseFloor 推到 90，
    // 但 task_hydrate 未投达 webview，postedFloor 保持 40 不动
    s0.setFloor(90)
    h.bridge.handle({ type: 'task_send', task: '任务甲', text: '后台一轮' })
    await settle()
    h.bridge.detach()
    releaseSecond()
    for (let i = 0; i < 4; i++) await settle()

    h.taskFake.pageCalls.length = 0
    h.bridge.handle({ type: 'task_fetchHistory', task: '任务甲', cursor: null })
    await settle()
    expect(h.taskFake.pageCalls).toEqual([{ owner: 'task-a', cursor: 40, live: true }])

    // 重连 attach（rehydrate 推了新 task_hydrate）后，起点同步到 90
    h.bridge.handle({ type: 'ready' })
    for (let i = 0; i < 4; i++) await settle()
    h.taskFake.pageCalls.length = 0
    h.bridge.handle({ type: 'task_fetchHistory', task: '任务甲', cursor: null })
    await settle()
    expect(h.taskFake.pageCalls).toEqual([{ owner: 'task-a', cursor: 90, live: true }])
  })

  it('一轮跑完后切走再切回（task_open 重推基线）：底栏的用量与首字/总耗时还在', async () => {
    // 2026-09-23 真机：任务输入框下的「首字 · 总 · ↑↓」切换任务再切回就没了。
    // 轮末 fold 清空 replay，task_hydrate 原来只带 items，webview 整体替换
    // 后 lastTiming 归 null；跑到一半切回则只剩 step_finish，显示 0ms
    const h = taskHarness({
      taskEvents: [
        { type: 'text_delta', text: '答' },
        { type: 'request_timing', ttftMs: 321, totalMs: 4567 } as never,
        {
          type: 'step_finish',
          usage: {
            inputTokens: 12,
            outputTokens: 1100,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            reasoningTokens: 0,
          },
          contextTokens: 50_000,
        } as never,
      ],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '量一下' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_open', task: '量一下' })
    await settle()
    const hy = h.posted.find(
      (m): m is Extract<ToWebview, { type: 'task_hydrate' }> => m.type === 'task_hydrate',
    )
    expect(hy?.lastTiming).toEqual({
      ttftMs: 321,
      totalMs: 4567,
      inputTokens: 12,
      outputTokens: 1100,
    })
    expect(hy?.contextTokens).toBe(50_000)
  })

  it('setModel 带 task → 打到分支 session，不动主干', async () => {
    const h = taskHarness({ taskEvents: [] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '换模型的分支' })
    await settle()
    h.bridge.handle({
      type: 'setModel',
      choice: { provider: 'p', model: 'other' },
      task: '换模型的分支',
    })
    await settle()
    expect(h.taskFake.calls.some((c) => c.startsWith('setModel:'))).toBe(true)
  })

  it('不限数（task-trunk）：连开 6 个都受理，tasks 快照不再带 limit', async () => {
    const h = taskHarness({ taskEvents: [] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    for (const brief of ['一', '二', '三', '四', '五', '六']) {
      h.bridge.handle({ type: 'task_dispatch', brief })
      await settle()
    }
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks).toHaveLength(6)
    expect(snap && 'limit' in snap).toBe(false)
    h.bridge.handle({ type: 'task_close', name: '二' })
    for (let i = 0; i < 4; i++) await settle()
    const after = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(after?.tasks).toHaveLength(5)
  })

  it('带 task 的 get_regions 走任务 session 的 memoryRoot', async () => {
    // 路由回归：bridge 曾用 session.root（永远=工作区）读。v3 任务与对话
    // 同 root，但「带 task 必须走 sessionOf」这条路由仍要锁住——fake 的
    // memoryRoot 被指到探针目录，断言读到的是探针那份
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '分区探针' })
    await settle()
    const folder = h.depsFolder
    const probe = join(folder, 'probe-root')
    ;(h.taskFake.sessions[0] as unknown as { setMemoryRoot: (d: string) => void }).setMemoryRoot(
      probe,
    )
    // 任务行带自己的 owner（recordRegions 的写侧口径，≠ 人起的任务名）；
    // 主 root 那行不带（老行=主任务）——顺带锁住「不串台」：任务视图
    // 不该读到主 root 的 111
    const line = (hot: number, owner?: string) =>
      JSON.stringify({
        at: '2026-09-22T00:00:00.000Z',
        hot,
        warm: 0,
        cold: 0,
        floor: 0,
        ...(owner ? { owner } : {}),
      })
    mkdirSync(join(folder, '.simple-code', 'memory'), { recursive: true })
    writeFileSync(join(folder, '.simple-code', 'memory', 'regions.jsonl'), line(111) + '\n')
    mkdirSync(join(probe, '.simple-code', 'memory'), { recursive: true })
    writeFileSync(
      join(probe, '.simple-code', 'memory', 'regions.jsonl'),
      line(222, 'task-分区探针') + '\n',
    )
    h.bridge.handle({ type: 'get_regions', task: '分区探针' })
    for (let i = 0; i < 3; i++) await settle()
    const got = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'regions' }> => m.type === 'regions')
      .at(-1)
    // info 只依赖 tail（与 historyRows 无关）：读对文件必有 hot=222
    expect(
      got?.info && 'hot' in (got.info as object) ? (got.info as { hot: number }).hot : null,
    ).toBe(222)
  })

  it('恢复：manifest 在，重建 bridge 后任务回条上（idle、惰性不建 session）', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskrestore-'))
    {
      const h = taskHarness({ folder })
      h.bridge.handle({ type: 'ready' })
      await settle()
      h.bridge.handle({ type: 'task_dispatch', brief: '重启前开的分支' })
      await settle()
      // bridge 关掉（dispose 不删目录）——目录和 manifest 留在 deps.folder
    }
    const h2 = taskHarness({ folder })
    h2.bridge.handle({ type: 'ready' })
    await settle()
    await settle()
    await settle()
    const snap = h2.posted.find(
      (m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks',
    )
    expect(snap?.tasks).toHaveLength(1)
    expect(snap?.tasks[0]?.name).toBe('重启前开的分支')
    expect(snap?.tasks[0]?.status).toBe('idle')
    // 恢复的分支惰性：没人用时 task session 不建
    expect(h2.built).not.toContain('task')
    // 切进去（task_open）即建：否则 reload 后视图空白，继承历史 fold 不进来
    // （2026-09-23 实测回归）。建好后再推一次基线
    const hydratesBefore = h2.posted.filter((m) => m.type === 'task_hydrate').length
    h2.bridge.handle({ type: 'task_open', task: '重启前开的分支' })
    for (let i = 0; i < 4; i++) await settle()
    expect(h2.built).toContain('task')
    expect(h2.posted.filter((m) => m.type === 'task_hydrate').length).toBeGreaterThanOrEqual(
      hydratesBefore + 2,
    )
  })

  it('审批分支级：关分支的开关 → TaskState.approvalOn=false，主干开关不动', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '要关审批的分支' })
    await settle()
    h.bridge.handle({ type: 'setAttendance', mode: 'unattended', task: '要关审批的分支' })
    await settle()
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks[0]?.attendance).toBe('unattended')
    // 主干的 state 里 attendance 仍是 attended（分流没串）
    const st = h.posted.find((m): m is Extract<ToWebview, { type: 'state' }> => m.type === 'state')
    expect(st?.attendance).toBe('attended')
  })

  it('用户派的任务默认询问审批（2026-12-01 改拍板：按谁开的分，改 11-05 的一刀切）', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '默认拒任务' })
    await settle()
    // 2026-11-24 起 ready 先推一条空 tasks（残条防御），要找含该任务的那条
    const snap = h.posted.find(
      (m): m is Extract<ToWebview, { type: 'tasks' }> =>
        m.type === 'tasks' && m.tasks.some((t) => t.name === '默认拒任务'),
    )
    expect(snap?.tasks.find((t) => t.name === '默认拒任务')?.attendance).toBe('attended')
  })

  it('值守态持久化与恢复：unattended 落 owner 键，重开任务读回；主干键独立', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '值守态任务' })
    await settle()
    // 主干切 unattended：落 folder: 前缀键
    h.bridge.handle({ type: 'setAttendance', mode: 'unattended' })
    await settle()
    // 任务切 off：落 owner 键，与主干互不串
    h.bridge.handle({ type: 'setAttendance', mode: 'off', task: '值守态任务' })
    await settle()
    const owner = [...h.attendanceStore.stored.keys()].find((k) => !k.startsWith('folder:'))
    expect(owner).toBeDefined()
    expect(h.attendanceStore.stored.get(owner!)).toBe('off')
    const folderKey = [...h.attendanceStore.stored.keys()].find((k) => k.startsWith('folder:'))
    expect(h.attendanceStore.stored.get(folderKey!)).toBe('unattended')
    // 主干 state 反映 unattended（取最后一条——切完会重推 state）
    const st = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'state' }> => m.type === 'state')
      .at(-1)
    expect(st?.attendance).toBe('unattended')
    // 恢复：同 folder 重建 bridge（第二次扫到 task- 目录），任务的值守态读回
    const h2 = taskHarness({
      folder: (h.depsFolder as string).replace(/\/$/, ''),
      attendanceStore: h.attendanceStore,
    })
    h2.bridge.handle({ type: 'ready' })
    await settle()
    await settle()
    const snap2 = h2.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(
      snap2?.tasks.map((t) => t.attendance),
      '重开任务读回 off（owner 键持久化）',
    ).toContain('off')
    // 新 bridge 的主干值守态从持久化读回（folder: 键）
    const st2 = h2.posted
      .filter((m): m is Extract<ToWebview, { type: 'state' }> => m.type === 'state')
      .at(-1)
    expect(st2?.attendance).toBe('unattended')
  })

  it('TaskState.presets 取任务 session 自己的模型（不借主干——presets 按模型配）', async () => {
    const h = taskHarness({})
    ;(h.taskFake.sessions[0] as unknown as Record<string, unknown>).presetState = () => ({
      current: undefined,
      available: ['line-a'],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '换了模型的分支' })
    await settle()
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks[0]?.presets).toEqual(['line-a'])
  })

  it('TaskState.imagesEnabled 取任务 session 自己的模型（直收图或配了 visionModel，同主干判据）', async () => {
    const snapWith = async (images: boolean, vision: unknown): Promise<boolean | undefined> => {
      const h = taskHarness({})
      const target = h.taskFake.sessions[0]
      const base = target?.config
      if (target === undefined || base === undefined) return undefined
      Object.defineProperty(target, 'config', {
        get: () => ({ ...base, vision, model: { ...base.model, capabilities: { images } } }),
      })
      h.bridge.handle({ type: 'ready' })
      await settle()
      h.bridge.handle({ type: 'task_dispatch', brief: '看图的分支' })
      await settle()
      return h.posted
        .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
        .at(-1)?.tasks[0]?.imagesEnabled
    }
    expect(await snapWith(true, null)).toBe(true)
    expect(await snapWith(false, null)).toBe(false)
    expect(await snapWith(false, { model: 'v' })).toBe(true)
  })

  it('分支模型持久化：setModel 带 task → choiceStore 落键（任务目录）', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '选模型的分支' })
    await settle()
    h.bridge.handle({
      type: 'setModel',
      choice: { provider: 'p', model: 'm2' },
      task: '选模型的分支',
    })
    await settle()
    const dirs = [...choiceStoreOf(h).keys()]
    expect(dirs).toHaveLength(1)
    expect(dirs[0]).toMatch(/task-/)
  })

  it('关闭失败（session.close 抛）→ fatal 提示、任务保留在条上（可重试）', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '不会成功' })
    await settle()
    const name = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)?.tasks[0]?.name
    ;(h.taskFake.sessions[0] as unknown as { close: () => Promise<void> }).close = async () => {
      throw new Error('boom')
    }
    h.posted.length = 0
    h.bridge.handle({ type: 'task_close', name: name as string })
    for (let i = 0; i < 5; i++) await settle()
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(true)
    // 任务还在（idle）——关闭失败不是任务消失
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks[0]?.status).toBe('idle')
  })

  it('关闭成功 → 双击防重入不报错，owner 还俗（对话视角可见任务段）', async () => {
    const h = taskHarness({ realStore: true })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '会成功' })
    for (let i = 0; i < 3; i++) await settle()
    const name = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)?.tasks[0]?.name
    h.posted.length = 0
    h.bridge.handle({ type: 'task_close', name: name as string })
    // 第二击紧跟着来（真机双击场景——closing 状态吞掉第二击）
    h.bridge.handle({ type: 'task_close', name: name as string })
    for (let i = 0; i < 6; i++) await settle()
    // 双击不产生 fatal（closing 防重入吞掉第二击）
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks).toHaveLength(0)
    // owner 还俗：库里再无一行的 owner 非空
    const db = new DatabaseSync(join(h.depsFolder, '.simple-code', 'memory', 'state.db'))
    const owners = db.prepare('SELECT COUNT(*) AS c FROM turns WHERE owner IS NOT NULL').get() as {
      c: number
    }
    db.close()
    expect(owners.c).toBe(0)
  })

  it('attach 时补任务快照和面板基线（rehydrate）', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '基线' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '补基线任务' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.attach()
    await settle()
    expect(h.posted.some((m) => m.type === 'tasks')).toBe(true)
    expect(h.posted.some((m) => m.type === 'task_hydrate')).toBe(true)
  })
})

describe('完成回调（task-trunk 规则 12）', () => {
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
  const settleN = async (n = 6): Promise<void> => {
    for (let i = 0; i < n; i++) await settle()
  }

  it('主任务派的任务：派出那一轮结束投一次给主任务（状态 + 最后回复原文），戳主任务取走；第二轮不再投', async () => {
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'text_delta', text: '查完了：结论在此' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'send', text: '先说一句' }) // 建主任务 session
    await settleN()
    const takesBefore = h.mainTakes()
    await h.bridge.dispatchFromAgent({ brief: '调研某库', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([
      { owner: '', text: '〔任务结果〕调研某库 · 完成\n查完了：结论在此' },
    ])
    expect(manifestOf(h.depsFolder).callback).toBe('done')
    expect(h.mainTakes()).toBeGreaterThan(takesBefore) // 戳了主任务
    // 第二轮（用户切进任务接着说）：不再回调
    h.bridge.handle({ type: 'task_send', task: '调研某库', text: '再查一点' })
    await settleN()
    expect(mailbox(h.depsFolder)).toHaveLength(1)
  })

  it('agent 续派（task-send bin）触发的轮：结束投「回复」回调；用户手打的轮不投', async () => {
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'text_delta', text: '第一轮答' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'send', text: '先说一句' })
    await settleN()
    await h.bridge.dispatchFromAgent({ brief: '续派回声任务', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([
      { owner: '', text: '〔任务结果〕续派回声任务 · 完成\n第一轮答' },
    ])
    // 用户手打第二轮：不投（维持一次性）
    h.bridge.handle({ type: 'task_send', task: '续派回声任务', text: '手动问一句' })
    await settleN()
    expect(mailbox(h.depsFolder)).toHaveLength(1)
    // agent 续派第三轮（bin → 桥 → taskSendFromAgent）：投「回复」
    h.bridge.taskSendFromAgent('续派回声任务', 'agent 追加指令')
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([
      { owner: '', text: '〔任务结果〕续派回声任务 · 完成\n第一轮答' },
      // fake 每轮回放同一份 events，追加轮的 assistant 文本同为第一轮文案
      { owner: '', text: '〔任务结果〕续派回声任务 · 回复\n第一轮答' },
    ])
  })

  it('主任务停着时回调到达 → 点火新 turn（〔task〕唤醒，loop-interrupt 实现项 1）', async () => {
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'text_delta', text: '结果在此' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'send', text: '先说一句' }) // 建主任务 session，跑完停着
    await settleN()
    await h.bridge.dispatchFromAgent({ brief: '调研某库', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toHaveLength(1)
    // 点火链比旧 pokeMain 长（bridge.send → getSession → onSessionReady →
    // session.send），settleN 后可能差最后一两跳——轮询等到点火文本出现
    for (let i = 0; i < 50 && !h.mainSends().includes('〔task〕子任务回调到达'); i++) await settle()
    // 修前：pokeMain 只吸收（absorbMain），信箱消息躺到用户下一句；
    // 现在：主任务停着 → send('〔task〕…') 点火一个新 turn。〔task〕前缀
    // 表明非人类输入身份；回调本体由 core send 入口吸收，排在它之前
    expect(h.mainSends().filter((t) => t === '〔task〕子任务回调到达')).toHaveLength(1)
    // 点火的一轮跑完，轮末 absorbMain 取走信箱（信箱清空体现在 fake 上
    // 是 takeTaskResults 被调）
    expect(h.mainTakes()).toBeGreaterThan(0)
  })

  it('主任务 session 还没建（面板未 attach：reload 恢复时补的回调、后台目录的任务）：回调到时建出来取走，不等用户下一句', async () => {
    // 不发 ready：attach 会顺手建主任务 session，那就测不到 pending===null 这条路
    const h = taskHarness({ realStore: true, taskEvents: [{ type: 'text_delta', text: '结论' }] })
    expect(h.mainTakes()).toBe(0)
    await h.bridge.dispatchFromAgent({ brief: '没说话就开', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toHaveLength(1)
    expect(h.mainTakes()).toBeGreaterThan(0) // 修前：pending===null 直接 return，信箱干等
  })

  it('轮内出错 → 状态写「出错」', async () => {
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'error', message: '上游 500' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '会出错的', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)[0]?.text).toMatch(/^〔任务结果〕会出错的 · 出错：上游 500\n/)
  })

  it('任务里派的任务回调给派它的任务（owner 键），不给主任务', async () => {
    const h = taskHarness({ realStore: true })
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '父', owner: '' })
    await settleN()
    const parentOwner = String(manifestOf(h.depsFolder).owner)
    await h.bridge.dispatchFromAgent({ brief: '子', owner: parentOwner })
    await settleN()
    const rows = mailbox(h.depsFolder)
    expect(rows.map((r) => r.owner)).toEqual(['', parentOwner]) // 父回主任务、子回父
    expect(rows[1]?.text.startsWith('〔任务结果〕子 · 完成')).toBe(true)
  })

  it('派出那一轮被停止键打断 → 状态写「被停止」，带停之前的回复', async () => {
    let release = (): void => {}
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'text_delta', text: '做到一半' }],
      taskHang: () => new Promise<void>((r) => (release = r)),
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    await h.bridge.dispatchFromAgent({ brief: '长活', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([]) // 还在跑：不投
    h.bridge.handle({ type: 'task_stop', name: '长活' })
    await settle()
    release() // 假 session 没有真中断：放行即「中断后流结束」
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([
      { owner: '', text: '〔任务结果〕长活 · 被停止\n做到一半' },
    ])
  })

  it('登记者已关闭（manifest 里的 parent 已不在）：不投，标已回调', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskcb-'))
    const { createTask } = await import('@simple-code/core')
    createTask(folder, '孤儿', { parent: 'task-gone' })
    const h = taskHarness({ folder })
    h.bridge.handle({ type: 'ready' })
    await settleN()
    expect(mailbox(folder)).toEqual([])
    expect(manifestOf(folder).callback).toBe('done')
  })

  it('agent 派任务（$SIMPLE_CODE_TASK）：进任务条、同名自动编号不拒、回调给派它的会话', async () => {
    const h = taskHarness({ realStore: true, taskEvents: [{ type: 'text_delta', text: '子结论' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    const a = await h.bridge.dispatchFromAgent({ brief: '查 A 库\n细节', owner: '' })
    const b = await h.bridge.dispatchFromAgent({ brief: '查 A 库\n另一个角度', owner: '' })
    expect(a).toEqual({ ok: true, name: '查 A 库' })
    expect(b).toEqual({ ok: true, name: '查 A 库 2' })
    await settleN()
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks.map((t) => t.name).sort()).toEqual(['查 A 库', '查 A 库 2'])
    expect(mailbox(h.depsFolder).map((r) => r.text.split('\n')[0])).toEqual([
      '〔任务结果〕查 A 库 · 完成',
      '〔任务结果〕查 A 库 2 · 完成',
    ])
    // 用户 /task 同名仍拒（行为不变，对照）
    h.bridge.handle({ type: 'task_dispatch', brief: '查 A 库' })
    await settle()
    expect(h.posted.some((m) => m.type === 'fatal' && m.message.includes('已有同名任务'))).toBe(
      true,
    )
  })

  it('用户开的任务（/task、反思按钮）不登记、不回调；agent 派的照常回调（对照）', async () => {
    // 10-30 用户订正规则 12：只有 SC 派出的任务回调。修前三个用户入口都传 parent
    // 就登记，真机用户开的任务回调进主任务三次
    const h = taskHarness({ realStore: true, taskEvents: [{ type: 'text_delta', text: '结论' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '用户开的' })
    await settleN()
    expect(manifestOf(h.depsFolder)).not.toHaveProperty('parent')
    expect(manifestOf(h.depsFolder)).not.toHaveProperty('callback')
    h.bridge.handle({ type: 'reflect_start' })
    await settleN()
    expect(h.posted.some((m) => m.type === 'reflect_result' && m.ok)).toBe(true)
    expect(mailbox(h.depsFolder)).toEqual([])
    await h.bridge.dispatchFromAgent({ brief: 'agent 派的', owner: '' })
    await settleN()
    expect(mailbox(h.depsFolder)).toEqual([
      { owner: '', text: '〔任务结果〕agent 派的 · 完成\n结论' },
    ])
  })

  it('agent 派任务带 --model（规则 14）：建会话时先套模型与档位再跑、存进 choiceStore；列表外拒绝不建；不写不套（对照）', async () => {
    const h = taskHarness({
      taskModels: [{ provider: 'p', model: 'm2', effort: 'low', use: '查' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    expect(await h.bridge.dispatchFromAgent({ brief: '指定模型', owner: '', model: 'm2' })).toEqual(
      {
        ok: true,
        name: '指定模型',
      },
    )
    await settleN()
    const calls = h.taskFake.calls
    const setAt = calls.indexOf('setModel:{"provider":"p","model":"m2","effort":"low"}')
    expect(setAt).toBeGreaterThanOrEqual(0)
    expect(calls).toContain('setEffort:low')
    expect(setAt).toBeLessThan(calls.findIndex((c) => c.startsWith('send:'))) // 第一轮之前就套上
    expect([...choiceStoreOf(h).keys()]).toHaveLength(1)
    const miss = await h.bridge.dispatchFromAgent({ brief: '列表外', owner: '', model: 'gpt-9' })
    expect(miss).toMatchObject({ ok: false, error: expect.stringContaining('不在 taskModels 里') })
    expect(await h.bridge.dispatchFromAgent({ brief: '不指定', owner: '' })).toEqual({
      ok: true,
      name: '不指定',
    })
    await settleN()
    expect(calls.filter((c) => c.startsWith('setModel:'))).toHaveLength(1)
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks.map((t) => t.name).sort()).toEqual(['不指定', '指定模型'])
  })

  it('bin --models 报的默认 = 建会话时的配置默认，不是主任务切换后的模型（10-30 真机误报）', async () => {
    const models = [{ provider: 'p', model: 'm2', use: '查' }]
    // 主任务当前 config 是 p/m（模拟切换后），配置默认是 p/m0
    const h = taskHarness({ taskModels: models, mainDefault: { provider: 'p', model: 'm0' } })
    expect(await h.bridge.taskModels()).toEqual({ ok: true, models, defaultModel: 'p/m0' })
    const same = taskHarness({ taskModels: models }) // 对照：没切过，两者相同
    expect(await same.bridge.taskModels()).toEqual({ ok: true, models, defaultModel: 'p/m' })
  })

  it('派出那一轮被 reload 打断（manifest 仍 pending）：恢复时补一次「被停止」回调', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskcb-'))
    {
      const h = taskHarness({ folder, realStore: true })
      h.bridge.handle({ type: 'ready' })
      await settle()
    }
    const { createTask } = await import('@simple-code/core')
    createTask(folder, '被打断的', { parent: '' })
    const h2 = taskHarness({ folder })
    h2.bridge.handle({ type: 'ready' })
    await settleN()
    expect(mailbox(folder)).toEqual([
      { owner: '', text: '〔任务结果〕被打断的 · 被停止（窗口重载打断）\n（没有回复文本）' },
    ])
    expect(manifestOf(folder).callback).toBe('done')
  })

  it('恢复时读最后回复抛错（坏行）：回调照补、正文留空，任务中心照常起来', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskcb-'))
    {
      const h = taskHarness({ folder, realStore: true })
      h.bridge.handle({ type: 'ready' })
      await settle()
    }
    const { createTask, scopeOf } = await import('@simple-code/core')
    const m = createTask(folder, '坏行的', { parent: '' })
    const s = openStore(folder, { task: scopeOf(m) })
    const turn = s.beginTurn({ model: 'p/m', effort: null })
    s.save([
      { role: 'user', parts: [{ type: 'text', text: '问' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '答' }] },
    ])
    s.finishTurn(turn, 1, 'done')
    s.close()
    const db = new DatabaseSync(join(folder, MEMORY_RELATIVE, 'state.db'))
    db.prepare(
      `UPDATE messages SET content_json = '{坏' WHERE owner = ? AND role = 'assistant'`,
    ).run(m.owner)
    db.close()
    const h2 = taskHarness({ folder })
    h2.bridge.handle({ type: 'ready' })
    await settleN()
    expect(mailbox(folder)).toEqual([
      { owner: '', text: '〔任务结果〕坏行的 · 被停止（窗口重载打断）\n（没有回复文本）' },
    ])
    expect(manifestOf(folder).callback).toBe('done')
  })

  /** 发给任务 session 的原文（fake 记成 send:<text>） */
  const sentOf = (h: ReturnType<typeof taskHarness>): string[] =>
    h.taskFake.calls.filter((c) => c.startsWith('send:')).map((c) => c.slice('send:'.length))

  it('「+ 任务」第一条消息即开（规则 13，11-14 改）：名字取打的字首行；先选的模型/档位/审批生效；拼框架句只拼一次；回 select_task；用户开的不回调', async () => {
    const h = taskHarness({
      realStore: true,
      taskEvents: [{ type: 'text_delta', text: '空任务答' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    // text 里附件拼在前面：名字只认 name（用户打的字），不拿 text 首行
    h.bridge.handle({
      type: 'task_create',
      name: '空任务\n细节',
      text: '📎 a.ts\n\n空任务\n细节',
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
      choice: { provider: 'p', model: 'm2', effort: 'max' },
      attendance: 'off',
    })
    await settleN()
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks.map((t) => t.name)).toEqual(['空任务'])
    expect(snap?.tasks[0]?.attendance).toBe('off')
    expect(h.posted).toContainEqual({ type: 'select_task', task: '空任务' })
    expect(h.taskFake.calls).toContain('setModel:{"provider":"p","model":"m2","effort":"max"}')
    expect(h.taskFake.calls).toContain('setEffort:max')
    // 选择在发第一条之前生效（第一轮就跑在选的模型上）
    const calls = h.taskFake.calls
    expect(calls.indexOf('setEffort:max')).toBeLessThan(
      calls.findIndex((c) => c.startsWith('send:')),
    )
    const [first] = sentOf(h)
    expect(first?.startsWith('（task-空任务：你是一个独立任务')).toBe(true)
    expect(first?.endsWith('\n\n📎 a.ts\n\n空任务\n细节+1图')).toBe(true)
    expect(manifestOf(h.depsFolder).awaitingFirstMessage).toBeUndefined()
    expect(manifestOf(h.depsFolder)).not.toHaveProperty('callback')
    expect(mailbox(h.depsFolder)).toEqual([]) // 第一轮结束也不回调
    h.bridge.handle({ type: 'task_send', task: '空任务', text: '第二句' })
    await settleN()
    expect(sentOf(h).at(-1)).toBe('第二句') // 不再拼
    expect(mailbox(h.depsFolder)).toEqual([])
    // 同名不拒、加序号（同 agent 派任务）：名字由宿主定，webview 靠 select_task 知道
    h.bridge.handle({ type: 'task_create', name: '空任务', text: '再来' })
    await settleN()
    expect(h.posted).toContainEqual({ type: 'select_task', task: '空任务 2' })
  })

  it('老的空任务（10-30 前用户开的，manifest 仍 pending + awaitingFirstMessage）被 reload：恢复 idle、不补回调；第一条照样拼框架句', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-taskcb-'))
    {
      const h = taskHarness({ folder, realStore: true })
      h.bridge.handle({ type: 'ready' })
      await settle()
    }
    const { createTask } = await import('@simple-code/core')
    createTask(folder, '没说话的', { parent: '', awaitingFirstMessage: true })
    const h2 = taskHarness({ folder })
    h2.bridge.handle({ type: 'ready' })
    await settleN()
    expect(mailbox(folder)).toEqual([]) // 对照：上一条用例里非空任务被打断会补「被停止」
    expect(manifestOf(folder)).toMatchObject({ awaitingFirstMessage: true, callback: 'pending' })
    h2.bridge.handle({ type: 'task_send', task: '没说话的', text: '开工' })
    await settleN()
    expect(sentOf(h2)[0]?.startsWith('（task-没说话的：')).toBe(true)
  })
})

describe('桌面机器人：任务的结局（desktop-robot.md §5.3）', () => {
  const taskOf = (h: ReturnType<typeof taskHarness>, name: string) =>
    h.bridge.robotView().tasks.find((t) => t.task === name)

  it('跑完：done + 最后一段回答；轮内 error 事件结束：error', async () => {
    const h = taskHarness({
      taskEvents: [{ type: 'text_start' }, { type: 'text_delta', text: '调研完了。' }],
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库' })
    await settle()
    await settle()
    expect(taskOf(h, '调研某库')).toMatchObject({
      running: false,
      lastTurn: { end: 'done', text: '调研完了。' },
    })
    expect(taskOf(h, '调研某库')?.startedAt).toBeTypeOf('number')

    const e = taskHarness({
      taskEvents: [{ type: 'error', message: 'PrefixBrokenError: 前缀被改写' }],
    })
    e.bridge.handle({ type: 'ready' })
    await settle()
    e.bridge.handle({ type: 'task_dispatch', brief: '会出错' })
    await settle()
    await settle()
    expect(taskOf(e, '会出错')?.lastTurn).toMatchObject({
      end: 'error',
      text: 'PrefixBrokenError: 前缀被改写',
    })
  })

  it('会话建不起来（ensureSession 回 null，不走 catch）：也记 error，不误报 done', async () => {
    const h = taskHarness({
      taskSessionErrors: Array.from({ length: 6 }, () => new Error('database is locked')),
    })
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '永远撞锁' })
    await new Promise((r) => setTimeout(r, 900))
    for (let i = 0; i < 6; i++) await settle()
    expect(taskOf(h, '永远撞锁')?.lastTurn).toMatchObject({ end: 'error' })
    expect(taskOf(h, '永远撞锁')?.lastTurn?.text).toContain('会话建立失败')
  })

  it('历史摘要开关分支独立（2026-11-03）：任务切不动主任务，主任务切不动任务，新任务跟主任务默认', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身说' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    const tasksOf = (): Extract<ToWebview, { type: 'tasks' }> | undefined =>
      h.posted.filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks').at(-1)
    const stateOf = (): Extract<ToWebview, { type: 'state' }> | undefined =>
      h.posted.filter((m): m is Extract<ToWebview, { type: 'state' }> => m.type === 'state').at(-1)

    // 建一个任务（快照里拿名字）
    h.bridge.handle({ type: 'task_dispatch', brief: '第一个任务' })
    await settle()
    await settle()
    const first = tasksOf()?.tasks[0]
    expect(first?.name).toBeDefined()

    // 主任务切关：state 里是 false——这只动主任务与 settings.json（新任务默认）
    h.posted.length = 0
    h.bridge.handle({ type: 'set_summary_in_context', value: false })
    // 主任务路径是全异步（getSession + 写 settings.json 再 pushState），并发
    // 跑全量时 settle 几轮不够——轮询到 state 出现（上限 50 轮防挂死）
    for (let i = 0; i < 50 && h.posted.every((m) => m.type !== 'state'); i++) await settle()
    expect(stateOf()?.summaryInContext).toBe(false)

    // 任务切开（覆盖）：它的快照变 true；主任务不跟动——没有新的 state
    // 消息（任务开关只推 tasks 快照，不碰主任务的 state——「不联动」的证据）
    h.posted.length = 0
    h.bridge.handle({
      type: 'set_summary_in_context',
      value: true,
      ...(first !== undefined ? { task: first.name } : {}),
    })
    await settle()
    expect(tasksOf()?.tasks[0]?.summaryInContext).toBe(true)
    expect(h.posted.some((m) => m.type === 'state')).toBe(false)

    // 活着的任务 session 的 config 真被改（装配点读的就是它）
    expect(
      (h.taskFake.sessions[0]?.config.config.memory as { summaryInContext?: boolean })
        .summaryInContext,
    ).toBe(true)
    // 持久化也写了（键 = owner，TaskState 不带它，数写入值）：没建
    // session 的读取路径靠它
    expect([...h.summaryStore.stored.values()].filter((v) => v === true)).toHaveLength(1)

    // 新任务不继承任务的覆盖，跟主任务默认（false）
    h.bridge.handle({ type: 'task_dispatch', brief: '第二个任务' })
    await settle()
    await settle()
    const names = tasksOf()?.tasks.map((t) => [t.name, t.summaryInContext])
    expect(names?.filter(([, v]) => v === false)).toHaveLength(1) // 只有第二个任务 false
    expect(names?.[0]?.[1]).toBe(true) // 第一个任务保持自己的 true
  })

  it('agent 派任务带 --lean（2026-11-03）：store 落键，session 建立时读回——第一轮起就是精简上下文', async () => {
    const h = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身说' }] })
    h.bridge.handle({ type: 'ready' })
    await settle()
    const r = await h.bridge.dispatchFromAgent({ brief: 'lean 验证任务书', owner: '', lean: true })
    expect('name' in r && r.ok).toBe(true)
    await settle()
    await settle()
    // store 落了 false（键 = owner）
    expect([...h.summaryStore.stored.values()]).toEqual([false])
    // 第一轮跑完 session 已建，读回生效（装配点读的就是这个 config）
    expect(
      (h.taskFake.sessions[0]?.config.config.memory as { summaryInContext?: boolean })
        .summaryInContext,
    ).toBe(false)
    // 对照：不带参数的任务不落键（保持默认）
    const h2 = taskHarness({ taskEvents: [{ type: 'text_delta', text: '分身说' }] })
    h2.bridge.handle({ type: 'ready' })
    await settle()
    await h2.bridge.dispatchFromAgent({ brief: '普通任务书', owner: '' })
    await settle()
    await settle()
    expect(h2.summaryStore.stored.size).toBe(0)
  })
})

describe('forkTurn（v3 遗产）框架句的角色边界（2026-11-06 真项目教训）', () => {
  it('fork 版说清身份与起点：被排出来执行的任务、工作从任务书开始', () => {
    const text = frameBrief('调研某库', '去查 x 库的用法', true)
    expect(text).toContain('被排出来独立执行的任务')
    expect(text).toContain('工作从下面的任务书开始')
    expect(text).toContain('背景')
    expect(text).not.toContain('照着现场干活')
  })

  it('默认版保持原样：只有摘要、按任务书干活', () => {
    const text = frameBrief('调研某库', '去查 x 库的用法')
    expect(text).toContain('只有已合回的历史摘要')
    expect(text).toContain('按任务书干活')
  })
})

describe('任务改名（2026-11-09：显示名，owner 不动）', () => {
  it('改名：trim 后迁键 + manifest 落盘，reload 恢复用新名', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_rename', task: '调研某库', name: '  新调研  ' })
    await settle()
    const snap = h.posted
      .filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks')
      .at(-1)
    expect(snap?.tasks.map((t) => t.name)).toEqual(['新调研'])
    // manifest 是 reload 的真相：名字落了盘
    expect(listTaskManifests(h.depsFolder).map((m) => m.name)).toEqual(['新调研'])
    // reload 恢复：重建 bridge 扫同一目录，新名回条上
    const h2 = taskHarness({ folder: h.depsFolder })
    h2.bridge.handle({ type: 'ready' })
    for (let i = 0; i < 3; i++) await settle()
    const snap2 = h2.posted.find(
      (m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks',
    )
    expect(snap2?.tasks[0]?.name).toBe('新调研')
  })

  it('撞名：回 fatal 提示，两个任务原名原样', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    // 注意：webview 的 dispatch 撞名是直接拒的（自动编号只有 agent 派的
    // dispatchUnique 有），所以用不同首行建第二个任务
    h.bridge.handle({ type: 'task_dispatch', brief: '另一个任务\n细节' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_rename', task: '调研某库', name: '另一个任务' })
    await settle()
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(true)
    // 拒了不发快照（只有成功才推）；原名未动以磁盘 manifest 为准（目录枚举按随机 owner 排，先 sort）
    expect(
      listTaskManifests(h.depsFolder)
        .map((m) => m.name)
        .sort(),
    ).toEqual(['另一个任务', '调研某库'])
  })

  it('空名/没变化：静默不动（不 fatal、不推快照）', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    h.posted.length = 0
    h.bridge.handle({ type: 'task_rename', task: '调研某库', name: '   ' })
    h.bridge.handle({ type: 'task_rename', task: '调研某库', name: '调研某库' })
    await settle()
    expect(h.posted.filter((m) => m.type === 'tasks')).toEqual([])
    expect(h.posted.some((m) => m.type === 'fatal')).toBe(false)
  })
})

/** 自动反思（reflect-auto.ts，2026-11-12）：两个 session 工厂拿同一个开轮回调，
 *  到门槛就派「反思」；按钮派出也记派出时间 */
describe('自动反思接线', () => {
  const tasksSnapshot = (h: ReturnType<typeof taskHarness>) =>
    h.posted.filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks').at(-1)
  const startFile = (h: ReturnType<typeof taskHarness>) =>
    join(h.depsFolder, '.simple-code', 'reflect.json')

  it('主任务开轮到门槛（索引超限）→ 派「反思」；任务 session 拿到的是同一个回调', async () => {
    const h = taskHarness({})
    // 门槛 = 动态记忆索引 >12k（2026-12-08 起，24h+30 轮退役）
    mkdirSync(join(h.depsFolder, '.simple-code'), { recursive: true })
    writeFileSync(
      join(h.depsFolder, '.simple-code', 'index.md'),
      `# 索引\n\n## note 索引\n\n- pad — ${'长'.repeat(12_400)}\n`,
    )
    h.bridge.handle({ type: 'ready' })
    h.bridge.handle({ type: 'send', text: '你好' })
    await settle()
    const hook = h.turnHooks.main
    expect(hook).toBeTypeOf('function')
    // 前提：门槛前没有任何任务，派出来的「反思」不是别处来的
    expect(tasksSnapshot(h)?.tasks ?? []).toHaveLength(0)
    hook?.(() => 100)
    await settle()
    await settle()
    expect(tasksSnapshot(h)?.tasks.map((t) => t.name)).toEqual(['反思'])
    expect(h.built).toContain('task')
    expect(h.turnHooks.task).toBe(hook)
    expect(readFileSync(startFile(h), 'utf8')).toMatch(/"lastStart": "\d{4}-\d{2}-\d{2} /)
  })

  it('索引渲染完挂点：调它也派「反思」，任务 session 拿到同一个 onIndexRendered', async () => {
    const h = taskHarness({})
    mkdirSync(join(h.depsFolder, '.simple-code'), { recursive: true })
    writeFileSync(
      join(h.depsFolder, '.simple-code', 'index.md'),
      `# 索引\n\n## note 索引\n\n- pad — ${'长'.repeat(12_400)}\n`,
    )
    h.bridge.handle({ type: 'ready' })
    h.bridge.handle({ type: 'send', text: '你好' })
    await settle()
    // 前提同上：门槛前没有任何任务，派出来的「反思」不是别处来的
    expect(h.indexHooks.main).toBeTypeOf('function')
    expect(tasksSnapshot(h)?.tasks ?? []).toHaveLength(0)
    h.indexHooks.main?.()
    await settle()
    await settle()
    expect(tasksSnapshot(h)?.tasks.map((t) => t.name)).toEqual(['反思'])
    // onIndexRendered 位必须传 bridge 里唯一的 autoReflect 本体（传成别的
    // 函数或两处不一致都在这红）；onTurnStart 因 TDZ 是包装，与它比不了
    expect(h.indexHooks.task).toBe(h.indexHooks.main)
  })

  it('反思按钮派出成功也记派出时间', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    expect(() => readFileSync(startFile(h), 'utf8')).toThrow()
    h.bridge.handle({ type: 'reflect_start' })
    await settle()
    await settle()
    expect(h.posted.some((m) => m.type === 'reflect_result' && m.ok)).toBe(true)
    expect(readFileSync(startFile(h), 'utf8')).toContain('lastStart')
  })
})

describe('任务拉段开关（2026-11-21 用户定：任务默认独立）', () => {
  it('task_pull_set 写 manifest、快照反映；默认关', async () => {
    const h = taskHarness({})
    h.bridge.handle({ type: 'ready' })
    await settle()
    h.bridge.handle({ type: 'task_dispatch', brief: '调研某库\n细节' })
    await settle()
    await settle()
    // 默认：快照 false，manifest 不带字段（老 manifest 语义）
    const snap = (h: ReturnType<typeof taskHarness>) =>
      h.posted.filter((m): m is Extract<ToWebview, { type: 'tasks' }> => m.type === 'tasks').at(-1)
    expect(snap(h)?.tasks[0]?.pullSegments).toBe(false)
    expect(listTaskManifests(h.depsFolder)[0]?.pullSegments).toBeUndefined()
    // 开：manifest 写 true（store 现读，跑着的任务下一轮生效），快照 true
    h.bridge.handle({ type: 'task_pull_set', task: '调研某库', on: true })
    await settle()
    expect(snap(h)?.tasks[0]?.pullSegments).toBe(true)
    expect(listTaskManifests(h.depsFolder)[0]?.pullSegments).toBe(true)
    // 关回去：落盘 false
    h.bridge.handle({ type: 'task_pull_set', task: '调研某库', on: false })
    await settle()
    expect(snap(h)?.tasks[0]?.pullSegments).toBe(false)
    expect(listTaskManifests(h.depsFolder)[0]?.pullSegments).toBe(false)
  })
})
