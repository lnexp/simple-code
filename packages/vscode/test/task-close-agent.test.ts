/**
 * task_send --close（2026-12-11 拍板）：派单方关
 * 自己派出的任务。判据在 tasks 层（closeByAgent）——这里直测任务中心：
 * 五种拒绝 + 任务不存在 + 成功关闭（source=agent 进 runlog）+ 拒绝 runlog
 * 对账（task_close_reject：folder/task/caller/reason）。CLI 参数路径在
 * cli/test/task-bin.test.ts。
 */
import { readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session } from '@simple-code/core'
import { type TaskManifest, writeTaskManifest } from '@simple-code/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTaskCenter } from '../src/tasks.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

/** 预写一个 manifest 再建中心（恢复路径——不跑第一轮，判据不依赖 session） */
const centerWith = async (manifest?: TaskManifest) => {
  const folder = await mkdtemp(join(tmpdir(), 'sc-taskclose-'))
  dirs.push(folder)
  if (manifest) writeTaskManifest(folder, manifest)
  const center = createTaskCenter({
    folder,
    post: () => true,
    defaultSummaryInContext: () => false,
    // 成功关闭走 sessionP=null 路径（manifest 恢复的任务没建过 session）——
    // 这里 throw 就是断言：判据与关闭都不该建 session
    session: async () => {
      throw new Error('close 判据不该建 session')
    },
    requestApproval: async () => 'deny',
  })
  return { center, folder }
}

const agentManifest = (over: Partial<TaskManifest>): TaskManifest => ({
  owner: 'task-a1',
  name: '调研分支',
  createdAt: '2026-12-11T00:00:00Z',
  via: 'agent',
  parent: '',
  ...over,
})

describe('closeByAgent（派单方关自己派出的任务）', () => {
  it("成功：via=agent、parent 匹配主任务 owner '' → 关掉、manifest 删、runlog 带 source=agent", async () => {
    const calls: Record<string, unknown>[] = []
    const spy = vi
      .spyOn(await import('../../core/src/runlog.ts'), 'logRun')
      .mockImplementation((ev) => void calls.push(ev))
    try {
      const { center, folder } = await centerWith(agentManifest({}))
      const r = await center.closeByAgent('调研分支', '')
      expect(r).toEqual({ ok: true })
      expect(
        readdirSync(join(folder, '.simple-code', 'tasks')).filter((f) => f.endsWith('.json')),
      ).toHaveLength(0)
      expect(calls.find((c) => c.ev === 'task_close')).toMatchObject({
        task: '调研分支',
        source: 'agent',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('拒绝：用户开的任务（via=user）→ not_agent，runlog 对账', async () => {
    const calls: Record<string, unknown>[] = []
    const spy = vi
      .spyOn(await import('../../core/src/runlog.ts'), 'logRun')
      .mockImplementation((ev) => void calls.push(ev))
    try {
      const { center } = await centerWith(agentManifest({ via: 'user' }))
      const r = await center.closeByAgent('调研分支', '')
      expect(r).toEqual({ ok: false, error: '不是你派出的任务（它是用户开的）' })
      const reject = calls.find((c) => c.ev === 'task_close_reject')
      expect(reject).toMatchObject({
        folder: expect.any(String),
        task: '调研分支',
        caller: '',
        reason: 'not_agent',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('拒绝：派它的是别的会话（parent 不匹配）→ not_parent', async () => {
    const { center } = await centerWith(agentManifest({ parent: 'task-zz9' }))
    expect(await center.closeByAgent('调研分支', '')).toEqual({
      ok: false,
      error: '不是你派出的任务（派它的是别的会话）',
    })
  })

  it('拒绝：跨项目派来的（有 origin）→ origin，本地谁都不能关', async () => {
    const { center } = await centerWith(
      agentManifest({ origin: { folder: '/Users/x/Code/other', owner: '' } }),
    )
    expect(await center.closeByAgent('调研分支', '')).toEqual({
      ok: false,
      error: '不是你派出的任务（跨项目派来的，派单方在别的项目）',
    })
  })

  it('拒绝：用户在里面发过话（userTouched）→ user_touched', async () => {
    const { center } = await centerWith(agentManifest({ userTouched: true }))
    expect(await center.closeByAgent('调研分支', '')).toEqual({
      ok: false,
      error: '用户在这个任务里发过话，归用户管',
    })
  })

  it('拒绝：任务正在跑 → running，提示等停了再关', async () => {
    // 真跑一轮：send 流挂住，runLoop 不结束，status 停在 running
    const folder = await mkdtemp(join(tmpdir(), 'sc-taskclose-'))
    dirs.push(folder)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fake = {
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
          await gate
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
    } as unknown as Session
    const center = createTaskCenter({
      folder,
      post: () => true,
      defaultSummaryInContext: () => false,
      session: async () => fake,
      requestApproval: async () => 'deny',
    })
    const d = await center.dispatchUnique('挂住的一轮', { parent: '' })
    expect('name' in d).toBe(true)
    for (let i = 0; i < 4; i++) await settle()
    expect(await center.closeByAgent('挂住的一轮', '')).toEqual({
      ok: false,
      error: '任务正在跑，等它停了再关',
    })
    release()
    for (let i = 0; i < 4; i++) await settle()
  })

  it('拒绝：任务不存在 → not_found', async () => {
    const { center } = await centerWith()
    expect(await center.closeByAgent('没有的任务', '')).toEqual({
      ok: false,
      error: '没有这个任务',
    })
  })
})

describe('closeByOrigin（助手目录关自己派出的跨项目任务，12-12）', () => {
  const ORIGIN = { folder: '/w/assistant', owner: '' }

  it('成功：via=agent、origin 匹配 → 关掉、manifest 删、runlog source=agent；尾斜杠也认', async () => {
    const calls: Record<string, unknown>[] = []
    const spy = vi
      .spyOn(await import('../../core/src/runlog.ts'), 'logRun')
      .mockImplementation((ev) => void calls.push(ev))
    try {
      const { center, folder } = await centerWith(agentManifest({ origin: ORIGIN }))
      const r = await center.closeByOrigin('调研分支', '/w/assistant/')
      expect(r).toEqual({ ok: true })
      expect(
        readdirSync(join(folder, '.simple-code', 'tasks')).filter((f) => f.endsWith('.json')),
      ).toHaveLength(0)
      expect(calls.find((c) => c.ev === 'task_close')).toMatchObject({
        task: '调研分支',
        source: 'agent',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('拒绝：origin 不匹配（别的助手目录/本地任务）→ not_origin，runlog caller=助手目录', async () => {
    const calls: Record<string, unknown>[] = []
    const spy = vi
      .spyOn(await import('../../core/src/runlog.ts'), 'logRun')
      .mockImplementation((ev) => void calls.push(ev))
    try {
      const other = await centerWith(agentManifest({ origin: ORIGIN }))
      expect(await other.center.closeByOrigin('调研分支', '/w/别的目录')).toEqual({
        ok: false,
        error: '不是你派出的跨项目任务',
      })
      const local = await centerWith(agentManifest({}))
      expect(await local.center.closeByOrigin('调研分支', '/w/assistant')).toEqual({
        ok: false,
        error: '不是你派出的跨项目任务',
      })
      const reject = calls.find((c) => c.ev === 'task_close_reject')
      expect(reject).toMatchObject({
        task: '调研分支',
        caller: '/w/别的目录',
        reason: 'not_origin',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('拒绝：用户开的（via=user）→ not_agent；userTouched → user_touched；任务不存在 → not_found', async () => {
    const userOpened = await centerWith(agentManifest({ via: 'user', origin: ORIGIN }))
    expect(await userOpened.center.closeByOrigin('调研分支', ORIGIN.folder)).toEqual({
      ok: false,
      error: '不是你派出的任务（它是用户开的）',
    })
    const touched = await centerWith(agentManifest({ origin: ORIGIN, userTouched: true }))
    expect(await touched.center.closeByOrigin('调研分支', ORIGIN.folder)).toEqual({
      ok: false,
      error: '用户在这个任务里发过话，归用户管',
    })
    const none = await centerWith()
    expect(await none.center.closeByOrigin('没有的任务', ORIGIN.folder)).toEqual({
      ok: false,
      error: '没有这个任务',
    })
  })

  it('拒绝：任务正在跑 → running（跨项目任务真跑一轮）', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'sc-taskclose-'))
    dirs.push(folder)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const fake = {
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
          await gate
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
    } as unknown as Session
    const center = createTaskCenter({
      folder,
      post: () => true,
      defaultSummaryInContext: () => false,
      session: async () => fake,
      requestApproval: async () => 'deny',
    })
    const d = await center.dispatchUnique('挂住的一轮', { origin: ORIGIN })
    expect('name' in d).toBe(true)
    for (let i = 0; i < 4; i++) await settle()
    expect(await center.closeByOrigin('挂住的一轮', ORIGIN.folder)).toEqual({
      ok: false,
      error: '任务正在跑，等它停了再关',
    })
    release()
    for (let i = 0; i < 4; i++) await settle()
  })
})
