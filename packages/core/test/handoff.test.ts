import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../src/events.ts'
import type { Message, Request, Usage } from '../src/llm/types.ts'
import { assembleContext, type LiveMessage, type Summary } from '../src/loop/assemble.ts'
import {
  formatHandoffFile,
  generateHandoff,
  HANDOFF_CLOSE,
  HANDOFF_MAX_CHARS,
  HANDOFF_PROMPT,
  HANDOFF_TAG,
  normalizeHandoffText,
  parseHandoffFile,
  renderHandoff,
} from '../src/loop/handoff.ts'
import type { StreamEvent } from '../src/loop/retry.ts'
import type { LoopDeps } from '../src/loop/run.ts'
import { getSession } from '../src/session/session.ts'
import { handoffPath, openStore } from '../src/session/store.ts'
import { createTask, finalizeTask } from '../src/session/task.ts'
import type { Tool, ToolOutput } from '../src/tools/types.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const KEY = 'sk-SENTINEL-handoff'

const makeUsage = (inputTokens: number, cacheRead = 0): Usage => ({
  inputTokens,
  outputTokens: 120,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: cacheRead,
  reasoningTokens: 0,
})

const says = (text: string, inputTokens = 1_000, cacheRead = 0): StreamEvent[] => [
  { type: 'text_start' },
  { type: 'text_delta', text },
  { type: 'text_end' },
  { type: 'finish', reason: 'stop', usage: makeUsage(inputTokens, cacheRead) },
]

const calls = (id: string, input: unknown, inputTokens = 1_000): StreamEvent[] => [
  { type: 'tool_input_start', id, name: 'bash' },
  { type: 'tool_input_delta', id, partial: JSON.stringify(input) },
  { type: 'tool_input_end', id, name: 'bash', input },
  { type: 'finish', reason: 'tool-calls', usage: makeUsage(inputTokens) },
]

const textOf = (msg: Message): string =>
  msg.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('')

const isHandoffReq = (req: Request): boolean => {
  const last = req.messages.at(-1)
  return last?.role === 'user' && textOf(last) === HANDOFF_PROMPT
}

const makeConfig = (cacheTtlMs = 3_600_000) => ({
  provider: 'p',
  model: 'm',
  providers: {
    p: {
      protocol: 'anthropic-messages',
      baseUrl: 'https://example.invalid',
      apiKey: '${TEST_KEY}',
      models: { m: { contextWindow: 20_000, cacheTtlMs } },
    },
  },
  request: { maxTokens: 2_000 },
  memory: {
    unloadTargetRatio: 0.05,
    floorTokens: 400,
    reservedTokens: 2_000,
    idleSummarizeDelayMs: 0,
    clipThresholdChars: 0,
    keepHeadChars: 40,
    clipCommandChars: 40,
  },
})

const makeTool = (output: string): Tool => ({
  name: 'bash',
  definition: {
    name: 'bash',
    description: 'fake bash',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
  },
  execute: async (): Promise<ToolOutput> => ({ output, exitCode: 0, isError: false }),
})

async function drain(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

describe('handoff 纯函数与文件格式', () => {
  it('清洗外层代码块围栏与重复标签，过短丢弃，超长按行截断', () => {
    expect(normalizeHandoffText('   ')).toBeNull()
    expect(normalizeHandoffText('太短了')).toBeNull()
    expect(normalizeHandoffText('```markdown\n## 当前目标\n修复锁表问题\n```')).toBe(
      '## 当前目标\n修复锁表问题',
    )
    expect(normalizeHandoffText(`${HANDOFF_TAG}\n## 当前目标\n已确认根因\n${HANDOFF_CLOSE}`)).toBe(
      '## 当前目标\n已确认根因',
    )

    const huge = Array.from(
      { length: 300 },
      (_, i) => `第 ${i} 行：记录文件路径 src/a-${i}.ts`,
    ).join('\n')
    const clamped = normalizeHandoffText(huge)
    expect(clamped).not.toBeNull()
    expect(clamped!.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS)
    expect(clamped).toContain('交接过长已截断')
  })

  it('明文文件格式化与解析往返一致，非法内容返回 null', () => {
    const raw = formatHandoffFile(
      { afterStepId: 42, text: '## 当前目标\n完成支付重构并验证回归' },
      '2026-12-19T12:00:00.000Z',
    )
    expect(raw).toContain('afterStepId: 42')
    expect(parseHandoffFile(raw)).toEqual({
      afterStepId: 42,
      text: '## 当前目标\n完成支付重构并验证回归',
    })
    expect(parseHandoffFile('没有 frontmatter')).toBeNull()
    expect(parseHandoffFile('---\nafterStepId: -1\n---\n\n有效正文内容超过十个字')).toBeNull()
  })

  it('generateHandoff：预取消与运行中超时/错误均安全降级返回 null', async () => {
    const preAborted = new AbortController()
    preAborted.abort(new Error('stop'))
    let called = false
    const dummyRequest: Request = {
      model: 'm',
      system: '',
      tools: [],
      maxTokens: 100,
      thinking: 'disabled',
      effort: 'low',
      reasoningDisplay: 'omitted',
      messages: [],
    }
    const r1 = await generateHandoff({
      stream: () =>
        (async function* () {
          called = true
          yield* says('## 当前目标\n不应该跑到')
        })(),
      request: dummyRequest,
      signal: preAborted.signal,
      now: () => 1000,
      folder: '/tmp/x',
    })
    expect(r1).toBeNull()
    expect(called).toBe(false)

    // 超时场景
    const live = new AbortController()
    const r2 = await generateHandoff({
      stream: (_req, sig) =>
        (async function* () {
          await new Promise<void>((_res, rej) => {
            sig.addEventListener('abort', () => rej(sig.reason), { once: true })
          })
          yield* says('never')
        })(),
      request: dummyRequest,
      signal: live.signal,
      now: () => 1000,
      folder: '/tmp/x',
      timeoutMs: 25,
    })
    expect(r2).toBeNull()
    expect(live.signal.aborted).toBe(false)
  })
})

describe('assembleContext 交接注入位置', () => {
  const user = (t: string): Message => ({ role: 'user', parts: [{ type: 'text', text: t }] })
  const asst = (t: string): Message => ({ role: 'assistant', parts: [{ type: 'text', text: t }] })

  it('精确注入在「历史摘要 + 未摘存根」之后、「保底区原文」之前', () => {
    const sum: Summary = {
      id: 1,
      level: 0,
      coversFrom: 1,
      coversTo: 2,
      turnFrom: 1,
      turnTo: 1,
      name: '前期调研',
      text: '读了 A 文件',
      status: 'ready',
      inContext: true,
      supersededBy: null,
      head: '排查问题',
      archivePath: '.simple-code/memory/turns/000/turn-000001.jsonl',
      owner: null,
    }
    const live: LiveMessage[] = [
      // step 3：刚卸载尚未摘完的存根
      { message: user('step3-stub'), turnId: 2, stepId: 3 },
      // step 4、5：保底区原文
      { message: user('step4-floor'), turnId: 2, stepId: 4 },
      { message: asst('step4-reply'), turnId: 2, stepId: 4 },
      { message: user('step5-next'), turnId: 3, stepId: 5 },
    ]
    const assembled = assembleContext(live, [sum], new Map(), new Map(), new Map(), {
      afterStepId: 3,
      text: '## 当前目标\n只剩 sync.ts 未改',
    })
    const texts = assembled.map(textOf)
    expect(texts[0]).toContain('<历史摘要')
    expect(texts[1]).toBe('step3-stub')
    expect(texts[2]).toBe(renderHandoff('## 当前目标\n只剩 sync.ts 未改'))
    expect(texts[3]).toBe('step4-floor')
    expect(texts[4]).toBe('step4-reply')
    expect(texts[5]).toBe('step5-next')

    // 后续追加新 step6，交接之前的整段前缀逐字节不变
    const next = assembleContext(
      [...live, { message: asst('step5-reply'), turnId: 3, stepId: 6 }],
      [sum],
      new Map(),
      new Map(),
      new Map(),
      { afterStepId: 3, text: '## 当前目标\n只剩 sync.ts 未改' },
    )
    expect(next.slice(0, assembled.length)).toEqual(assembled)
  })

  it('无 handoff 对照：不插入任何交接消息', () => {
    const live: LiveMessage[] = [
      { message: user('u1'), turnId: 1, stepId: 1 },
      { message: user('u2'), turnId: 2, stepId: 2 },
    ]
    const assembled = assembleContext(live, [])
    expect(assembled).toHaveLength(2)
    expect(assembled.some((m) => textOf(m).includes(HANDOFF_TAG))).toBe(false)
  })
})

describe('store 与任务生命周期：落盘、重启恢复、按 owner 隔离与关闭清理', () => {
  it('主任务与子任务交接文件互相隔离，重启可恢复，任务关闭自动清理', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-store-'))
    dirs.push(dir)

    const mainStore = openStore(dir)
    expect(mainStore.handoff()).toBeNull()
    mainStore.saveHandoff({ afterStepId: 10, text: '## 当前目标\n主任务交接内容' })
    expect(existsSync(handoffPath(dir, null))).toBe(true)
    expect(readFileSync(handoffPath(dir, null), 'utf8')).toContain('主任务交接内容')
    mainStore.close()

    // 重启恢复
    const mainReopened = openStore(dir)
    expect(mainReopened.handoff()).toEqual({
      afterStepId: 10,
      text: '## 当前目标\n主任务交接内容',
    })
    mainReopened.close()

    // 子任务隔离与关闭清理
    const task = createTask(dir, '独立排查')
    const taskStore = openStore(dir, {
      task: { owner: task.owner, forkTurn: 0, inheritCeil: 0 },
    })
    expect(taskStore.handoff()).toBeNull()
    taskStore.saveHandoff({ afterStepId: 20001, text: '## 当前目标\n子任务交接内容' })
    expect(existsSync(handoffPath(dir, task.owner))).toBe(true)
    taskStore.close()

    finalizeTask(dir, task.owner)
    expect(existsSync(handoffPath(dir, task.owner))).toBe(false)
    // 主任务的交接纹丝不动
    expect(existsSync(handoffPath(dir, null))).toBe(true)
  })
})

describe('端到端预压缩交接（真 session + PrefixGuard）', () => {
  it('over 且缓存热：复刻前缀发交接 → 卸载后注入交接 → 后续轮前缀不变 + 重启一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-e2e-'))
    dirs.push(dir)
    const globalPath = join(dir, 'settings.json')
    await writeFile(globalPath, JSON.stringify(makeConfig()), 'utf8')

    const sent: Request[] = []
    const handoffBody =
      '## 当前目标\n排查锁表并修复 sync.ts\n\n## 已排除的死路\n索引缺失已验证不成立\n\n## 待沉淀笔记\n异步回调套同步写导致锁表'
    let mainCalls = 0
    const stream: LoopDeps['stream'] = (req) =>
      (async function* () {
        sent.push(req)
        if (isHandoffReq(req)) {
          yield* says(handoffBody, 16_500, 16_000)
          return
        }
        mainCalls++
        if (mainCalls === 1) {
          // 第 1 发：未超预算（budget=16000），正常进入工具调用与第 2 发
          yield* calls('c1', { command: 'echo check' }, 10_000)
        } else if (mainCalls === 2) {
          // 第 2 发：回复结束第 1 轮，usage 超过预算，使第 2 轮开始时触发 over 压缩
          yield* says('已排除索引问题，下一步看 sync.ts', 16_500)
        } else {
          // 第 3、4 发：压缩后的正常对话，usage 回落
          yield* says(`收到继续执行-${mainCalls}`, 2_500)
        }
      })()

    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('工具输出-'.repeat(120))],
      stream,
      skipLock: true,
    })

    const ev1 = await drain(session.send('第一轮：排查锁表问题'))
    expect(ev1.some((e) => e.type === 'error')).toBe(false)
    // 第 1 轮两发（tool + 回答）后，第 2 轮触发 over 压缩并先发交接
    const ev2 = await drain(session.send('第二轮：继续改 sync.ts'))
    expect(ev2.some((e) => e.type === 'error')).toBe(false)
    expect(ev2.some((e) => e.type === 'unloaded' && e.reason === 'budget')).toBe(true)

    // 找到交接请求与紧随其后的主请求
    const hIdx = sent.findIndex(isHandoffReq)
    expect(hIdx).toBeGreaterThan(0)
    const prevMain = sent[hIdx - 1]!
    const handoffReq = sent[hIdx]!
    const afterCompact = sent[hIdx + 1]!

    // 断言 KV 复用：交接请求与上一发主请求共享完全相同的 system、tools、maxTokens 及历史前缀
    expect(handoffReq.system).toBe(prevMain.system)
    expect(handoffReq.tools).toEqual(prevMain.tools)
    expect(handoffReq.maxTokens).toBe(prevMain.maxTokens)
    expect(handoffReq.messages.slice(0, prevMain.messages.length)).toEqual(prevMain.messages)

    // 断言注入位置：压缩后的主请求包含 <工作交接>，且排在最后一条用户新输入之前、已卸载存根之后
    const afterTexts = afterCompact.messages.map(textOf)
    const handoffPos = afterTexts.findIndex((t) => t.includes(HANDOFF_TAG))
    const user2Pos = afterTexts.findIndex((t) => t.includes('第二轮：继续改 sync.ts'))
    expect(handoffPos).toBeGreaterThan(0)
    expect(handoffPos).toBeLessThan(user2Pos)
    expect(afterTexts[handoffPos]).toContain('索引缺失已验证不成立')
    expect(afterTexts[handoffPos]).toContain('异步回调套同步写导致锁表')

    // 第 3 轮（不触发压缩）：PrefixGuard 放行且交接位置纹丝不动
    const ev3 = await drain(session.send('第三轮：补单测'))
    expect(ev3.some((e) => e.type === 'error')).toBe(false)
    const req3 = sent.at(-1)!
    expect(req3.messages.slice(0, afterCompact.messages.length)).toEqual(afterCompact.messages)
    await session.close()

    // 重启会话：从 handoff/main.md 恢复，前缀仍与重启前完全一致（不触 PrefixBrokenError）
    expect(existsSync(handoffPath(dir, null))).toBe(true)
    const sent2: Request[] = []
    const session2 = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('ok')],
      stream: (req) =>
        (async function* () {
          sent2.push(req)
          yield* says('重启后续接成功', 3_000)
        })(),
      skipLock: true,
    })
    const ev4 = await drain(session2.send('第四轮：重启后继续'))
    expect(ev4.some((e) => e.type === 'error')).toBe(false)
    expect(sent2).toHaveLength(1)
    expect(sent2[0]!.messages.some((m) => textOf(m).includes('索引缺失已验证不成立'))).toBe(true)
    await session2.close()
  })

  it('交接请求失败时静默降级、照常卸载并清空过时旧交接', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-fail-'))
    dirs.push(dir)
    const globalPath = join(dir, 'settings.json')
    await writeFile(globalPath, JSON.stringify(makeConfig()), 'utf8')

    // 预埋一份旧交接，验证新 over 交接失败后会清掉它
    const seed = openStore(dir)
    seed.saveHandoff({ afterStepId: 0, text: '## 当前目标\n三天前的过期任务' })
    seed.close()

    const sent: Request[] = []
    let handoffAttempts = 0
    let mainCalls = 0
    const stream: LoopDeps['stream'] = (req) =>
      (async function* () {
        sent.push(req)
        if (isHandoffReq(req)) {
          handoffAttempts++
          throw new Error('simulated 500 during handoff')
        }
        mainCalls++
        if (mainCalls === 1) yield* calls('c1', { command: 'echo hi' }, 10_000)
        else if (mainCalls === 2) yield* says('第一轮答复', 16_500)
        else yield* says('降级后正常继续', 2_000)
      })()

    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('数据'.repeat(150))],
      stream,
      skipLock: true,
    })
    await drain(session.send('第一轮'))
    const ev2 = await drain(session.send('第二轮'))
    await session.close()

    expect(handoffAttempts).toBe(1)
    expect(ev2.some((e) => e.type === 'error')).toBe(false)
    expect(ev2.some((e) => e.type === 'unloaded' && e.reason === 'budget')).toBe(true)
    expect(existsSync(handoffPath(dir, null))).toBe(false)
    expect(sent.at(-1)!.messages.some((m) => textOf(m).includes('三天前的过期任务'))).toBe(false)
  })

  it('stale 压缩点：不发交接请求，且清空旧交接', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-stale-'))
    dirs.push(dir)
    const globalPath = join(dir, 'settings.json')
    // 极短 cacheTtlMs=5ms，第二轮必定触发 stale
    await writeFile(globalPath, JSON.stringify(makeConfig(5)), 'utf8')

    const sent: Request[] = []
    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('历史工具输出-'.repeat(160))],
      stream: (req) =>
        (async function* () {
          sent.push(req)
          if (sent.length === 1) yield* calls('c1', { command: 'echo seed' }, 2_000)
          else yield* says('正常回答', 3_000)
        })(),
      skipLock: true,
    })
    await drain(session.send('第一轮'))
    // 模拟之前已有交接落盘
    const s = openStore(dir)
    s.saveHandoff({ afterStepId: 1, text: '## 当前目标\n昨天的旧任务交接' })
    s.close()
    await session.close()

    // 重新打开会话并等过 cacheTtlMs，触发 stale 压缩
    await new Promise((r) => setTimeout(r, 20))
    const sent2: Request[] = []
    const session2 = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('ok')],
      stream: (req) =>
        (async function* () {
          sent2.push(req)
          yield* says('隔夜新话题', 1_000)
        })(),
      skipLock: true,
    })
    const ev2 = await drain(session2.send('第二天新话题'))
    await session2.close()

    expect(ev2.some((e) => e.type === 'unloaded' && e.reason === 'stale')).toBe(true)
    expect(sent2.some(isHandoffReq)).toBe(false)
    expect(existsSync(handoffPath(dir, null))).toBe(false)
    expect(sent2.at(-1)!.messages.some((m) => textOf(m).includes('昨天的旧任务交接'))).toBe(false)
  })

  it('单轮多步 tool loop 中途超预算：在 tool_result 后吃热缓存写交接并无缝续接同轮下一步', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-midturn-'))
    dirs.push(dir)
    const globalPath = join(dir, 'settings.json')
    await writeFile(globalPath, JSON.stringify(makeConfig()), 'utf8')

    const sent: Request[] = []
    let mainCalls = 0
    const stream: LoopDeps['stream'] = (req) =>
      (async function* () {
        sent.push(req)
        if (isHandoffReq(req)) {
          yield* says(
            '## 当前目标\n长轮第 2 步后继续改 B 文件\n\n## 已排除的死路\n不是超时问题',
            16_400,
            15_800,
          )
          return
        }
        mainCalls++
        if (mainCalls === 1) {
          yield* calls('c1', { command: 'echo step1' }, 10_000)
        } else if (mainCalls === 2) {
          // 第 2 步后报 15950 + 工具返回估算，把同轮第 3 发顶过 budget=16000
          yield* calls('c2', { command: 'echo step2' }, 15_950)
        } else {
          yield* says('同轮第 3 发收到交接并完成 B 文件修改', 2_200)
        }
      })()

    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('长输出内容-'.repeat(160))],
      stream,
      skipLock: true,
    })

    const evs = await drain(session.send('长轮开始：连跑多步排查并修复'))
    await session.close()

    expect(evs.some((e) => e.type === 'error')).toBe(false)
    expect(evs.some((e) => e.type === 'unloaded' && e.reason === 'budget')).toBe(true)
    const hIdx = sent.findIndex(isHandoffReq)
    expect(hIdx).toBeGreaterThan(0)
    // 交接请求前最后一条消息就是刚回来的 tool_result，证明发生在单轮 tool loop 中途
    expect(sent[hIdx]!.messages.at(-2)?.role).toBe('tool')
    const nextMain = sent[hIdx + 1]!
    expect(nextMain.messages.some((m) => textOf(m).includes('长轮第 2 步后继续改 B 文件'))).toBe(
      true,
    )
    expect(nextMain.messages.some((m) => textOf(m).includes('不是超时问题'))).toBe(true)
  })

  it('交接进行中用户取消：立即中止，不执行卸载也不发主请求', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-handoff-abort-'))
    dirs.push(dir)
    const globalPath = join(dir, 'settings.json')
    await writeFile(globalPath, JSON.stringify(makeConfig()), 'utf8')

    let mainCalls = 0
    let handoffStarted: (() => void) | undefined
    const waitHandoff = new Promise<void>((r) => {
      handoffStarted = r
    })
    const stream: LoopDeps['stream'] = (req, signal) =>
      (async function* () {
        if (isHandoffReq(req)) {
          handoffStarted?.()
          await new Promise<void>((_res, rej) => {
            signal.addEventListener('abort', () => rej(signal.reason), { once: true })
          })
          yield* says('不会到达')
          return
        }
        mainCalls++
        if (mainCalls === 1) yield* calls('c1', { command: 'echo 1' }, 10_000)
        else if (mainCalls === 2) yield* says('第一轮结束', 16_500)
        else yield* says('不应该发起第 3 发', 1_000)
      })()

    const session = await getSession(dir, {
      globalPath,
      env: { TEST_KEY: KEY },
      tools: [makeTool('输出-'.repeat(160))],
      stream,
      skipLock: true,
    })
    await drain(session.send('第一轮'))

    const ev2: AgentEvent[] = []
    const p2 = (async () => {
      for await (const ev of session.send('第二轮触发交接后马上停止')) ev2.push(ev)
    })()
    await waitHandoff
    session.interrupt('test')
    await p2
    await session.close()

    expect(mainCalls).toBe(2)
    expect(ev2.some((e) => e.type === 'unloaded')).toBe(false)
    expect(existsSync(handoffPath(dir, null))).toBe(false)
  })
})
