import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Usage } from '../src/llm/types.ts'
import type { StreamEvent } from '../src/loop/retry.ts'
import type { LoopDeps } from '../src/loop/run.ts'
import { getSession } from '../src/session/session.ts'
import type { Tool } from '../src/tools/types.ts'

/**
 * 个人助手角色段条件拼（方案 personal-assistant.md §6.2 定案 #12）：只在
 * 用户级 assistant 配置指向的 folder 生效——其他项目不受影响。写成动作
 * 不写成态度（note system-prompt-vs-agents-md）。
 */

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const usage = (): Usage => ({
  inputTokens: 1,
  outputTokens: 1,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  reasoningTokens: 0,
})

const says = (text: string): StreamEvent[] => [
  { type: 'text_start' },
  { type: 'text_delta', text },
  { type: 'text_end' },
  { type: 'finish', reason: 'stop', usage: usage() },
]

const config = () => ({
  provider: 'p',
  model: 'm',
  providers: {
    p: {
      protocol: 'anthropic-messages',
      baseUrl: 'https://example.invalid',
      apiKey: 'sk-test',
      models: { m: { contextWindow: 100_000 } },
    },
  },
})

const scripted = (rounds: StreamEvent[][]) => {
  const seen: Parameters<LoopDeps['stream']>[0][] = []
  const stream: LoopDeps['stream'] = (request) => {
    const round = rounds[seen.length] ?? []
    seen.push(structuredClone(request))
    return (async function* () {
      for (const ev of round) yield ev
    })()
  }
  return { stream, seen }
}

const fakeTool = (): Tool => ({
  name: 'bash',
  definition: { name: 'bash', description: 'd', parameters: { type: 'object' } },
  execute: async () => ({ output: 'ok', exitCode: 0, isError: false }),
})

const collect = async (stream: AsyncIterable<unknown>): Promise<void> => {
  for await (const _ev of stream) void _ev
}

/**
 * 建临时项目目录；用户级目录（globalPath 的 dirname，真机是 ~/.simple-code）
 * 里写 assistant/config.json。setAssistant 传 null = 不写。
 */
async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'sc-assistant-'))
  dirs.push(dir)
  const userDir = join(dir, 'user-simple-code')
  const setAssistant = async (cfg: Record<string, unknown> | null) => {
    if (cfg === null) {
      await rm(join(userDir, 'assistant/config.json'), { force: true })
      return
    }
    await mkdir(join(userDir, 'assistant'), { recursive: true })
    await writeFile(
      join(userDir, 'assistant/config.json'),
      JSON.stringify({ hours: { start: '09:00', end: '19:00' }, ...cfg }),
      'utf8',
    )
  }
  const open = async () => {
    const s = scripted([says('好')])
    const session = await getSession(dir, {
      globalPath: join(userDir, 'settings.json'),
      tools: [fakeTool()],
      stream: s.stream,
      skipLock: true,
    })
    return { session, seen: s.seen }
  }
  await mkdir(userDir, { recursive: true })
  await writeFile(join(userDir, 'settings.json'), JSON.stringify(config()), 'utf8')
  return { dir, setAssistant, open }
}

describe('个人助手角色段条件拼', () => {
  it('配置 enabled 且 folder 指向本项目 → 注入角色段', async () => {
    const w = await workspace()
    await w.setAssistant({ enabled: true, folder: w.dir })
    const s = await w.open()
    await collect(s.session.send('你好'))
    expect(s.seen[0]?.system).toContain('个人助手')
    expect(s.seen[0]?.system).toContain('〔assistant〕')
    expect(s.seen[0]?.system).toContain('inbox.jsonl')
    // 「我」行说明（12-04：本人消息入账后要能判断事情已了结）
    expect(s.seen[0]?.system).toContain('「我」')
    // 12-04 15:44：批次里只有「我」的消息时也要投递并说明来龙去脉
    expect(s.seen[0]?.system).toContain('只有「我」的消息')
    // 表情条目含义（定案 #19）：我点的=已处理，别人点我的=对方确认收到
    expect(s.seen[0]?.system).toContain('msg_type: reaction')
    expect(s.seen[0]?.system).toContain('点了表情')
    // M2 跨项目查看与派发（personal-assistant-m2.md §3.4）
    expect(s.seen[0]?.system).toContain('--all')
    expect(s.seen[0]?.system).toContain('--folder')
    await s.session.close()
  })

  it('folder 指向别的目录 → 不注入', async () => {
    const w = await workspace()
    await w.setAssistant({ enabled: true, folder: '/somewhere/else' })
    const s = await w.open()
    await collect(s.session.send('你好'))
    expect(s.seen[0]?.system).not.toContain('个人助手')
    await s.session.close()
  })

  it('enabled: false 或配置缺失 → 不注入', async () => {
    const w = await workspace()
    await w.setAssistant({ enabled: false, folder: w.dir })
    const s1 = await w.open()
    await collect(s1.session.send('你好'))
    expect(s1.seen[0]?.system).not.toContain('个人助手')
    await s1.session.close()

    await w.setAssistant(null)
    const s2 = await w.open()
    await collect(s2.session.send('你好'))
    expect(s2.seen[0]?.system).not.toContain('个人助手')
    await s2.session.close()
  })

  it('folder 配置非法（非字符串/空）→ 不注入、不报错', async () => {
    const w = await workspace()
    await w.setAssistant({ enabled: true })
    const s = await w.open()
    await collect(s.session.send('你好'))
    expect(s.seen[0]?.system).not.toContain('个人助手')
    await s.session.close()
  })
})
