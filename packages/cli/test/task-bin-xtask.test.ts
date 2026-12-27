import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { taskMain } from '../src/task-bin.ts'
import { taskSendMain } from '../src/task-send.ts'

/**
 * 跨项目派发的 bin 侧（personal-assistant-m2.md §3.1）：--folder 走网关
 * sock（不经本窗口任务桥），--all 列全项目任务。假网关 = 临时 sock 上
 * 收一行回一行；网关真实逻辑在 vscode 侧 gateway-xtask.test.ts。
 */

const dirs: string[] = []
const servers: net.Server[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  for (const s of servers.splice(0)) s.close()
  vi.restoreAllMocks()
})

const quiet = (): string[] => {
  const out: string[] = []
  const sink = (s: unknown): boolean => {
    out.push(String(s))
    return true
  }
  vi.spyOn(process.stdout, 'write').mockImplementation(sink)
  vi.spyOn(process.stderr, 'write').mockImplementation(sink)
  return out
}

/** 假网关：sock 上每条连接收一行、回 reply（可按请求内容编程） */
function fakeGateway(reply: (req: Record<string, unknown>) => Record<string, unknown>): {
  sockPath: string
  got: Array<Record<string, unknown>>
} {
  const dir = mkdtempSync(join(tmpdir(), 'sc-binxt-'))
  dirs.push(dir)
  const sockPath = join(dir, 'gw.sock')
  const got: Array<Record<string, unknown>> = []
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      const req = JSON.parse(buf.slice(0, i)) as Record<string, unknown>
      got.push(req)
      sock.write(JSON.stringify(reply(req)) + '\n')
      sock.end()
    })
  })
  servers.push(server)
  void server.listen(sockPath)
  return { sockPath, got }
}

const envOf = (sockPath: string): NodeJS.ProcessEnv => ({
  SC_GATEWAY_SOCK: sockPath,
  SIMPLE_CODE_ROOTS: JSON.stringify(['/w/assistant']),
  SIMPLE_CODE_OWNER: '',
})

describe('task-bin --folder（跨项目派发）', () => {
  it('派到目标目录：走网关 sock，请求带 root/folder/brief；打印目录与任务名', async () => {
    const gw = fakeGateway(() => ({ ok: true, name: '调查某问题' }))
    const out = quiet()
    const code = await taskMain(
      ['--folder', '/w/proj-a', '调查 job 为什么失败'],
      envOf(gw.sockPath),
      async () => '',
    )
    expect(code).toBe(0)
    expect(gw.got).toEqual([
      {
        type: 'cli-dispatch',
        root: '/w/assistant',
        folder: '/w/proj-a',
        brief: '调查 job 为什么失败',
      },
    ])
    expect(out.join('')).toContain('已派出 /w/proj-a · 调查某问题')
    expect(out.join('')).toContain('结论经网关回到这里')
  })

  it('--model 随请求带；与 --goal/--lean 组合 → 3', async () => {
    const gw = fakeGateway(() => ({ ok: true, name: 'x' }))
    quiet()
    expect(
      await taskMain(
        ['--folder', '/w/proj-a', '--model', 'glm-5.3', '查'],
        envOf(gw.sockPath),
        async () => '',
      ),
    ).toBe(0)
    expect(gw.got[0]?.model).toBe('glm-5.3')
    const r1 = await taskMain(
      ['--folder', '/w/a', '--goal', '查'],
      envOf(gw.sockPath),
      async () => '',
    )
    const r2 = await taskMain(
      ['--folder', '/w/a', '--lean', '查'],
      envOf(gw.sockPath),
      async () => '',
    )
    expect(r1).toBe(3)
    expect(r2).toBe(3)
  })

  it('网关不可达（sock 不存在）→ 2，提示网关不可达', async () => {
    const out = quiet()
    const code = await taskMain(
      ['--folder', '/w/proj-a', '查'],
      envOf('/nonexistent/sc/gateway.sock'),
      async () => '',
    )
    expect(code).toBe(2)
    expect(out.join('')).toContain('网关不可达')
  })

  it('网关回错误（目标窗口不在线）→ 1，原样透传 error', async () => {
    const gw = fakeGateway(() => ({
      ok: false,
      error: '目标目录没有打开的 VS Code 窗口：/w/proj-a',
    }))
    const out = quiet()
    const code = await taskMain(['--folder', '/w/proj-a', '查'], envOf(gw.sockPath), async () => '')
    expect(code).toBe(1)
    expect(out.join('')).toContain('目标目录没有打开的 VS Code 窗口：/w/proj-a')
  })

  it('--folder 先规范化再发：~ 展开、去末尾斜杠、相对路径按 cwd；已规范的原样', async () => {
    const gw = fakeGateway(() => ({ ok: true, name: '查' }))
    quiet()
    const cases: Array<[given: string, want: string]> = [
      ['~/Code/x', join(homedir(), 'Code/x')],
      ['~', homedir()],
      ['/a/b/', '/a/b'],
      ['x', resolve('x')],
      ['/a/b', '/a/b'],
    ]
    for (const [given, want] of cases) {
      expect(await taskMain(['--folder', given, '查'], envOf(gw.sockPath), async () => '')).toBe(0)
      expect(gw.got.at(-1)).toMatchObject({ type: 'cli-dispatch', folder: want })
    }
  })
})

describe('task-send --all（全项目任务列表）', () => {
  it('一行一个：目录 · 任务名 · 状态 · 起始时间 · 最近一句', async () => {
    const gw = fakeGateway(() => ({
      ok: true,
      rows: [
        {
          folder: '/w/proj-a',
          task: '调查某问题',
          owner: 'task-lqf3',
          state: '运行中',
          since: '2026-12-04T07:30:00.000Z',
          lastLine: '已经找到线索了',
        },
        {
          folder: '/w/proj-b',
          task: '写周报',
          owner: 'task-8xz',
          state: '空闲',
          since: null,
          lastLine: '',
        },
      ],
    }))
    const out = quiet()
    const code = await taskSendMain(['--all'], envOf(gw.sockPath))
    expect(code).toBe(0)
    expect(gw.got).toEqual([{ type: 'cli-list', root: '/w/assistant' }])
    const text = out.join('')
    const hhmm = new Date('2026-12-04T07:30:00.000Z') // 显示用本地时区
    const since = `${String(hhmm.getMonth() + 1).padStart(2, '0')}-${String(hhmm.getDate()).padStart(2, '0')} ${String(hhmm.getHours()).padStart(2, '0')}:${String(hhmm.getMinutes()).padStart(2, '0')}`
    expect(text).toContain(`/w/proj-a · 调查某问题 · 运行中 · ${since} · 已经找到线索了`)
    expect(text).toContain('/w/proj-b · 写周报 · 空闲')
  })

  it('主任务（owner=""）名字栏显示「主任务」，有名任务原样', async () => {
    const gw = fakeGateway(() => ({
      ok: true,
      rows: [
        {
          folder: '/w/proj-a',
          task: '',
          owner: '',
          state: '完成',
          since: '2026-12-04T10:46:00.000Z',
          lastLine: '已汇总发结论',
        },
        {
          folder: '/w/proj-b',
          task: '写周报',
          owner: 'task-k2c',
          state: '空闲',
          since: null,
          lastLine: '',
        },
      ],
    }))
    const out = quiet()
    expect(await taskSendMain(['--all'], envOf(gw.sockPath))).toBe(0)
    const text = out.join('')
    const hhmm = new Date('2026-12-04T10:46:00.000Z')
    const since = `${String(hhmm.getMonth() + 1).padStart(2, '0')}-${String(hhmm.getDate()).padStart(2, '0')} ${String(hhmm.getHours()).padStart(2, '0')}:${String(hhmm.getMinutes()).padStart(2, '0')}`
    expect(text).toContain(`/w/proj-a · 主任务 · 完成 · ${since} · 已汇总发结论`)
    expect(text).toContain('/w/proj-b · 写周报 · 空闲')
    expect(text).not.toContain(' ·  · ')
  })

  it('空列表 → 当前没有任务；网关不可达 → 2', async () => {
    const gw = fakeGateway(() => ({ ok: true, rows: [] }))
    const out = quiet()
    expect(await taskSendMain(['--all'], envOf(gw.sockPath))).toBe(0)
    expect(out.join('')).toContain('当前没有任务')
    out.length = 0
    expect(await taskSendMain(['--all'], envOf('/nonexistent/sc/gateway.sock'))).toBe(2)
    expect(out.join('')).toContain('网关不可达')
  })

  it('非助手目录被网关拒 → 1 透传错误', async () => {
    const gw = fakeGateway(() => ({ ok: false, error: '跨项目派发只在个人助手目录可用' }))
    const out = quiet()
    expect(await taskSendMain(['--all'], envOf(gw.sockPath))).toBe(1)
    expect(out.join('')).toContain('跨项目派发只在个人助手目录可用')
  })
})

describe('task-bin --folder --write（执行版派发，12-12）', () => {
  it('--write 随请求带 write:true；不带 --write 的请求没有这个字段', async () => {
    const gw = fakeGateway(() => ({ ok: true, name: '查' }))
    quiet()
    expect(
      await taskMain(
        ['--folder', '/w/proj-a', '--write', '查'],
        envOf(gw.sockPath),
        async () => '',
      ),
    ).toBe(0)
    expect(gw.got[0]).toMatchObject({ type: 'cli-dispatch', write: true })
    expect(
      await taskMain(['--folder', '/w/proj-a', '查'], envOf(gw.sockPath), async () => ''),
    ).toBe(0)
    expect('write' in (gw.got[1] ?? {})).toBe(false)
  })

  it('--write 不带 --folder → 3，提示只配合 --folder', async () => {
    const out = quiet()
    expect(
      await taskMain(['--write', '查'], envOf('/nonexistent/sc/gateway.sock'), async () => ''),
    ).toBe(3)
    expect(out.join('')).toContain('--write 只配合 --folder 用')
  })
})

describe('task-send --folder（跨项目续派/关闭，12-12）', () => {
  it('续派：cli-send 带〔task-send〕前缀；~ 路径展开规范化', async () => {
    const gw = fakeGateway(() => ({ ok: true }))
    const out = quiet()
    const code = await taskSendMain(
      ['--folder', '~/w/proj-a', '调查某问题', '再查一下 X'],
      envOf(gw.sockPath),
    )
    expect(code).toBe(0)
    expect(gw.got).toEqual([
      {
        type: 'cli-send',
        root: '/w/assistant',
        folder: join(homedir(), 'w/proj-a'),
        task: '调查某问题',
        text: '〔task-send〕再查一下 X',
      },
    ])
    expect(out.join('')).toContain(`已发给 ${join(homedir(), 'w/proj-a')} · 「调查某问题」`)
    expect(out.join('')).toContain('跑着=插话排队，停着=唤醒开新轮')
  })

  it('关闭：--folder <路径> --close <任务名>，也认 --close 在前', async () => {
    const gw = fakeGateway(() => ({ ok: true }))
    const out = quiet()
    expect(
      await taskSendMain(['--folder', '/w/proj-a', '--close', '调查某问题'], envOf(gw.sockPath)),
    ).toBe(0)
    expect(gw.got[0]).toEqual({
      type: 'cli-close',
      root: '/w/assistant',
      folder: '/w/proj-a',
      task: '调查某问题',
    })
    expect(out.join('')).toContain('已关掉 /w/proj-a · 「调查某问题」')
    expect(out.join('')).toContain('末段合回历史，之后不能再续派')
    expect(
      await taskSendMain(['--close', '--folder', '/w/proj-a', '调查某问题'], envOf(gw.sockPath)),
    ).toBe(0)
    expect(gw.got[1]).toEqual({
      type: 'cli-close',
      root: '/w/assistant',
      folder: '/w/proj-a',
      task: '调查某问题',
    })
  })

  it('参数错都退 3 且不发请求：--folder 撞 --all / 缺文本 / 缺任务名 / --folder 后没路径', async () => {
    const gw = fakeGateway(() => ({ ok: true }))
    quiet()
    expect(await taskSendMain(['--folder', '/w/a', '--all'], envOf(gw.sockPath))).toBe(3)
    expect(await taskSendMain(['--folder', '/w/a', '任务x'], envOf(gw.sockPath))).toBe(3)
    expect(await taskSendMain(['--folder'], envOf(gw.sockPath))).toBe(3)
    expect(await taskSendMain(['--folder', '/w/a', '--close'], envOf(gw.sockPath))).toBe(3)
    expect(gw.got).toEqual([])
  })

  it('网关拒绝（不是自己派出的）→ 1 透传错误；网关不可达 → 2', async () => {
    const gw = fakeGateway(() => ({ ok: false, error: '不是你派出的跨项目任务' }))
    const out = quiet()
    expect(await taskSendMain(['--folder', '/w/a', '任务x', '继续'], envOf(gw.sockPath))).toBe(1)
    expect(out.join('')).toContain('不是你派出的跨项目任务')
    out.length = 0
    expect(
      await taskSendMain(
        ['--folder', '/w/a', '任务x', '继续'],
        envOf('/nonexistent/sc/gateway.sock'),
      ),
    ).toBe(2)
    expect(out.join('')).toContain('网关不可达')
  })
})
