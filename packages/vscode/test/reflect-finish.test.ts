import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session } from '@simple-code/core'
import { openStore } from '@simple-code/core'
import { afterEach, describe, expect, it } from 'vitest'
import { type BridgeDeps, createBridge } from '../src/bridge.ts'
import type { ToWebview } from '../src/protocol.ts'
import { createTaskCenter } from '../src/tasks.ts'

/**
 * 反思收尾的产品侧接线（2026-12-08 event 下线）：任务轮正常结束 →
 * tasks 的 taskRoundDone 钩子（带任务名与最后回答文本）→ bridge 只认
 * 「反思」任务 → recordReflectFinish 写 reflect.json（lastFinish/lastTheme）。
 * 旧口径是反思任务自己写收尾 event 的 created；现在任务书不写文件，全靠
 * 这条链。纯函数（读改写、主题提取）在 reflect-auto.test.ts。
 */
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const settleN = async (n = 12): Promise<void> => {
  for (let i = 0; i < n; i++) await settle()
}

type Round = { ok: true; text: string } | { ok: false }

/** 一轮一个剧本：正常结束产 text，出错轮产 error 事件（无文本） */
function scriptSession(script: Round[], sent?: string[]): Session {
  let i = 0
  return {
    root: '/tmp/x',
    owner: 'task',
    memoryRoot: '/tmp/x',
    setMemoryRoot: () => {},
    setFloor: () => {},
    messages: () => [],
    historyRows: () => [],
    historyPage: () => ({ rows: [], next: null }),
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
    // sent：测试要断言派出的任务书全文（M3 助手版路由）时记录入参
    send: (...args: unknown[]) =>
      (async function* () {
        if (sent !== undefined && typeof args[0] === 'string') sent.push(args[0])
        const round = script[Math.min(i++, script.length - 1)] ?? { ok: true, text: '' }
        if (!round.ok) yield { type: 'error', message: '炸了' }
        else yield { type: 'text_delta', text: round.text }
      })(),
    config: {
      config: {
        provider: 'p',
        model: 'm',
        providers: { p: { models: { m: {} } } },
        memory: { idleSummarizeDelayMs: 0 },
        taskModels: [],
      },
      model: { effort: 'high', capabilities: { images: true }, contextWindow: 200_000 },
      request: { effort: 'high' },
    },
    defaultModel: { provider: 'p', model: 'm' },
  } as unknown as Session
}

describe('taskRoundDone 钩子（tasks 层）', () => {
  it('任务轮正常结束：任务名 + 最后回答文本；出错的轮不调', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sc-rounddone-'))
    dirs.push(folder)
    openStore(folder).close()
    const done: Array<[string, string]> = []
    const center = createTaskCenter({
      folder,
      post: () => true,
      defaultSummaryInContext: () => false,
      session: async () =>
        scriptSession([{ ok: true, text: '主题：historypage\n\n报告正文。' }, { ok: false }]),
      requestApproval: async () => 'deny',
      taskRoundDone: (task, lastText) => {
        done.push([task, lastText])
      },
    })
    expect(await center.dispatch('反思\n任务书正文')).toBeNull()
    await settleN()
    expect(done).toEqual([['反思', '主题：historypage\n\n报告正文。']])
    // 第二轮（追问）出错结束：不再记
    expect(await center.send('反思', '再核对一遍')).toBeNull()
    await settleN()
    expect(done).toHaveLength(1)
  })
})

describe('bridge 接线（reflect_start → reflect.json）', () => {
  it('反思任务轮结束写 reflect.json：保留 lastStart、写 lastFinish/lastTheme', async () => {
    const posted: ToWebview[] = []
    const folder = mkdtempSync(join(tmpdir(), 'sc-reflectbridge-'))
    dirs.push(folder)
    openStore(folder).close()
    const deps = {
      post: (m: ToWebview) => {
        posted.push(m)
      },
      session: async () => {
        throw new Error('主任务不应建立')
      },
      taskSession: async () =>
        scriptSession([{ ok: true, text: '主题：approval-judge\n\n报告。' }]),
      folder,
      openExternal: async () => true,
      openFile: async () => {},
      savedChoice: () => null,
      saveChoice: () => {},
      clearChoice: () => {},
      setTimer: () => () => {},
    } satisfies BridgeDeps
    const bridge = createBridge(deps)
    bridge.handle({ type: 'ready' })
    await settleN()
    bridge.handle({ type: 'reflect_start' })
    await settleN(24)
    const saved = JSON.parse(
      readFileSync(join(folder, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { lastStart: string; lastFinish: string; lastTheme: string }
    expect(saved.lastStart).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/) // 派出时记的
    expect(saved.lastFinish).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(saved.lastTheme).toBe('approval-judge')
  })
})

describe('bridge 助手目录接线（M3：isAssistant 路由助手版任务书 + 收尾记台账）', () => {
  it('isAssistant: true → 手动反思派助手版、记 start/finishInboxLines；缺省 → 代码仓版、不记', async () => {
    const posted: ToWebview[] = []
    const folder = mkdtempSync(join(tmpdir(), 'sc-bridgeassist-'))
    dirs.push(folder)
    openStore(folder).close()
    writeFileSync(join(folder, 'inbox.jsonl'), `${'{"a":1}\n'.repeat(7)}`)
    const sent: string[] = []
    const deps = {
      post: (m: ToWebview) => {
        posted.push(m)
      },
      session: async () => {
        throw new Error('主任务不应建立')
      },
      taskSession: async () =>
        scriptSession([{ ok: true, text: '主题：项目与人物档案\n\n报告。' }], sent),
      folder,
      isAssistant: true,
      openExternal: async () => true,
      openFile: async () => {},
      savedChoice: () => null,
      saveChoice: () => {},
      clearChoice: () => {},
      setTimer: () => () => {},
    } satisfies BridgeDeps
    const bridge = createBridge(deps)
    bridge.handle({ type: 'ready' })
    await settleN()
    bridge.handle({ type: 'reflect_start' })
    await settleN(24)
    // 任务书经 frameBrief 包装（tasks.ts）后作为第一条消息进任务 session
    const brief = sent.find((t) => t.startsWith('（task-反思：'))
    expect(brief).toBeDefined()
    expect(brief).toContain('盘点事与人')
    expect(brief).toMatch(
      /手动（记忆面板按钮）——跑全套：整理项目全景与高频对接人协作档案（inbox\.jsonl 第 1 行起，共 7 条）、索引超 80% 顺手压缩/,
    )
    expect(brief).not.toContain('git log')
    const saved = JSON.parse(
      readFileSync(join(folder, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { startInboxLines?: number; finishInboxLines?: number; lastTheme: string }
    expect(saved.startInboxLines).toBe(7)
    expect(saved.finishInboxLines).toBe(7)
    expect(saved.lastTheme).toBe('项目与人物档案')

    // 编码目录（isAssistant 缺省）：同目录有 inbox.jsonl 也不读不记
    const folder2 = mkdtempSync(join(tmpdir(), 'sc-bridgecode-'))
    dirs.push(folder2)
    openStore(folder2).close()
    writeFileSync(join(folder2, 'inbox.jsonl'), `${'{"a":1}\n'.repeat(7)}`)
    const sent2: string[] = []
    const deps2 = {
      post: (m: ToWebview) => {
        posted.push(m)
      },
      session: async () => {
        throw new Error('主任务不应建立')
      },
      taskSession: async () => scriptSession([{ ok: true, text: '主题：词条\n\n报告。' }], sent2),
      folder: folder2,
      openExternal: async () => true,
      openFile: async () => {},
      savedChoice: () => null,
      saveChoice: () => {},
      clearChoice: () => {},
      setTimer: () => () => {},
    } satisfies BridgeDeps
    const bridge2 = createBridge(deps2)
    bridge2.handle({ type: 'ready' })
    await settleN()
    bridge2.handle({ type: 'reflect_start' })
    await settleN(24)
    const brief2 = sent2.find((t) => t.startsWith('（task-反思：'))
    expect(brief2).toBeDefined()
    expect(brief2).toContain('轻扫、词条、索引超 80% 才压缩')
    expect(brief2).not.toContain('整理项目全景与高频对接人协作档案')
    const saved2 = JSON.parse(
      readFileSync(join(folder2, '.simple-code', 'reflect.json'), 'utf8'),
    ) as { startInboxLines?: number; finishInboxLines?: number }
    expect('startInboxLines' in saved2).toBe(false)
    expect('finishInboxLines' in saved2).toBe(false)
  })
})
