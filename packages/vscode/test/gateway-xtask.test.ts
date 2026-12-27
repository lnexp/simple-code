import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REPLY_TAG_RULE } from '../src/gateway-assistant.ts'
import { parseCliRequest, parseFromGateway } from '../src/gateway-protocol.ts'
import { createGatewayServer, type GatewayServer } from '../src/gateway-serve.ts'
import { createXtask } from '../src/gateway-xtask.ts'

/**
 * 跨项目派发的网关枢纽（personal-assistant-m2.md §3.2）：CLI 直连 sock
 * （首行非 hello）的 list/dispatch、来源校验、目标在线判定、任务书固定头；
 * 窗口上行的 result 落盘待投 + 投递助手主任务 + 连回补投。真 unix sock，
 * 假窗口/假 CLI 都是 net.connect——时序用轮询等（CLAUDE.md §6.3）。
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('等不到条件成立')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const ASSISTANT = '/w/assistant'
const TARGET = '/w/proj-a'

/** 每窗口递增 pid：网关按 pid 认连接、同 pid 后连顶前连（serve 的
 *  hello 处理 destroy 旧连接），写死同一个 pid 会让两个假窗口互相顶掉 */
let pidSeq = 100

/** 目标窗口上行一条任务回执（窗口→网关，走 target 自己的连接） */
const writeResult = (w: FakeWindow): void => {
  w.socks[0]!.write(
    JSON.stringify({
      type: 'xtask-result',
      ref: 1,
      folder: TARGET,
      task: '调查某问题',
      status: '完成',
      reply: '查完了：结论在此',
      origin: { folder: ASSISTANT, owner: '' },
    }) + '\n',
  )
}

/** folder 对应的窗口已连上且 status 已被网关处理（后续 writeResult 的投递
 *  会立即上路，不被 status 到达时的 waiter 重试和 onWindow 双路干扰） */
const isOnline = (r: Rig, folder: string): boolean =>
  r.server.windows().some((w) => w.status.tasks.some((t) => t.folder === folder))

/** 假窗口：hello + status（tasks 报这些 folder），收下发消息回可编程 ack */
type FakeWindow = {
  got: Array<Record<string, unknown>>
  socks: net.Socket[]
  /** 对 dispatch 的 ack 回法（默认 ok:true + name） */
  ackDispatch: (msg: Record<string, unknown>) => Record<string, unknown>
  /** 对 send 的 ack 回法；返回 null = 挂住不回（模拟投递在途等 ack），releaseSends 放行 */
  ackSend: (msg: Record<string, unknown>) => Record<string, unknown> | null
  /** 对 xsend/xclose 的 ack 回法（12-12 续派/关闭） */
  ackX: (msg: Record<string, unknown>) => Record<string, unknown>
  /** 放行挂住的 send，全部按 ok:true 回 */
  releaseSends: () => void
}

const statusOf = (folders: string[]): string =>
  JSON.stringify({
    type: 'status',
    items: [],
    tasks: folders.map((f) => ({ folder: f, task: null, owner: '', state: 'idle', since: null })),
    showing: { folder: folders[0] ?? '', task: null },
    focused: false,
  })

function connectWindow(
  sockPath: string,
  folders: string[],
  over?: Partial<Pick<FakeWindow, 'ackDispatch' | 'ackSend' | 'ackX'>>,
): FakeWindow {
  const w: FakeWindow = {
    got: [],
    socks: [],
    ackDispatch:
      over?.ackDispatch ?? ((msg) => ({ type: 'ack', ref: msg.ref, ok: true, name: '调查某问题' })),
    ackSend: over?.ackSend ?? ((msg) => ({ type: 'ack', ref: msg.ref, ok: true })),
    ackX: over?.ackX ?? ((msg) => ({ type: 'ack', ref: msg.ref, ok: true })),
    releaseSends: () => {},
  }
  const held: Array<Record<string, unknown>> = []
  const sock = net.connect(sockPath)
  w.socks.push(sock)
  sock.setEncoding('utf8')
  sock.write(JSON.stringify({ type: 'hello', protocol: 1, pid: pidSeq++, version: 't' }) + '\n')
  sock.write(statusOf(folders) + '\n')
  let buf = ''
  sock.on('data', (d: string) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line.trim() === '') continue
      const msg = JSON.parse(line) as Record<string, unknown>
      w.got.push(msg)
      if (msg.type === 'dispatch') sock.write(JSON.stringify(w.ackDispatch(msg)) + '\n')
      else if (msg.type === 'xsend' || msg.type === 'xclose')
        sock.write(JSON.stringify(w.ackX(msg)) + '\n')
      else if (msg.type === 'send') {
        const ack = w.ackSend(msg)
        if (ack !== null) sock.write(JSON.stringify(ack) + '\n')
        else held.push(msg)
      } else if (msg.type === 'stop')
        sock.write(JSON.stringify({ type: 'ack', ref: msg.ref, ok: true }) + '\n')
    }
  })
  w.releaseSends = () => {
    for (const m of held.splice(0))
      sock.write(JSON.stringify({ type: 'ack', ref: m.ref, ok: true }) + '\n')
  }
  return w
}

/** 假 CLI：一行请求换一行回复 */
const cliAsk = (sockPath: string, req: Record<string, unknown>): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const sock = net.connect(sockPath)
    sock.setEncoding('utf8')
    let got = ''
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'))
    sock.on('data', (d: string) => {
      got += d
      const i = got.indexOf('\n')
      if (i < 0) return
      try {
        resolve(JSON.parse(got.slice(0, i)) as Record<string, unknown>)
      } catch (e) {
        reject(e)
      }
      sock.destroy()
    })
    sock.on('error', reject)
    setTimeout(() => reject(new Error('CLI 请求超时')), 5000)
  })

type Rig = {
  sockPath: string
  pendingFile: string
  server: GatewayServer
  logs: Array<Record<string, unknown>>
}

function rig(assistantFolder: string | null): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'sc-gwxt-'))
  dirs.push(dir)
  const sockPath = join(dir, 'gw.sock')
  const pendingFile = join(dir, 'xtask-pending.jsonl')
  const logs: Array<Record<string, unknown>> = []
  const server = createGatewayServer({
    sockPath,
    log: () => {},
    waitMs: 500,
    tickMs: 20,
  })
  const xtask = createXtask({
    server,
    assistantFolder,
    pendingFile,
    log: (ev) => logs.push(ev),
  })
  server.onHub({
    onHello: () => xtask.onWindow(),
    onStatus: () => xtask.onWindow(),
    onAck: () => {},
    onGone: () => {},
    onCli: (req) => xtask.onCli(req),
    onXResult: (msg, reply) => xtask.onXResult(msg, reply),
  })
  return { sockPath, pendingFile, server, logs }
}

describe('跨项目派发网关（xtask）', () => {
  it('来源不是助手目录 → 拒「只在个人助手目录可用」', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const res = await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: '/w/other',
      folder: TARGET,
      brief: '查一下',
    })
    expect(res).toEqual({ ok: false, error: '跨项目派发只在个人助手目录可用' })
    r.server.close()
  })

  it('目标目录没有在线窗口 → 立即拒（不挂起等）', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    await until(() => w.got.length > 0 || true)
    const t0 = Date.now()
    const res = await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: ASSISTANT,
      folder: '/w/nowhere',
      brief: '查一下',
    })
    expect(res).toEqual({ ok: false, error: '目标目录没有打开的 VS Code 窗口：/w/nowhere' })
    expect(Date.now() - t0).toBeLessThan(2000) // 立即回，不是等满 deliver 的 500ms
    r.server.close()
  })

  it('助手目录派到在线目标：窗口收到首行为标题、固定说明在第二段的任务书与 origin；ack 后 CLI 拿到任务名', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    const res = await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: ASSISTANT,
      folder: TARGET,
      brief: '调查 job 为什么失败\n\n背景：job 是昨晚上线的，今天早上开始报错。',
      model: 'glm-5.3',
    })
    expect(res).toEqual({ ok: true, name: '调查某问题' })
    const dispatch = w.got.find((m) => m.type === 'dispatch') as Record<string, unknown>
    expect(dispatch).toBeDefined()
    const brief = String(dispatch.brief)
    // 首行保持助手写的标题——任务名取第一行前 20 字（tasks.ts nameOf）
    expect(brief.split('\n')[0]).toBe('调查 job 为什么失败')
    // 固定说明在第二段：第一行 + 空行之后紧跟〔个人助手派发〕
    expect(
      brief.startsWith('调查 job 为什么失败\n\n〔个人助手派发〕来自 /w/assistant 主任务'),
    ).toBe(true)
    // 原任务书正文仍在、在固定说明之后（固定说明结尾 \n\n 之后直到结尾）
    const mark = '回执会原样转给个人助手。\n\n'
    expect(brief.slice(brief.indexOf(mark) + mark.length)).toBe(
      '背景：job 是昨晚上线的，今天早上开始报错。',
    )
    expect(dispatch.origin).toEqual({ folder: ASSISTANT, owner: '' })
    expect(dispatch.model).toBe('glm-5.3')
    expect(dispatch.folder).toBe(TARGET)
    expect(dispatch.owner).toBe('')
    r.server.close()
  })

  it('单行任务书（无换行）：第一行 + 空行 + 固定说明', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: ASSISTANT,
      folder: TARGET,
      brief: '查一下',
    })
    const dispatch = w.got.find((m) => m.type === 'dispatch') as Record<string, unknown>
    expect(dispatch).toBeDefined()
    const brief = String(dispatch.brief)
    expect(brief.split('\n')[0]).toBe('查一下')
    expect(brief.startsWith('查一下\n\n〔个人助手派发〕来自 /w/assistant 主任务')).toBe(true)
    // 无正文：固定说明结尾的 \n\n 就是任务书结尾
    expect(brief.endsWith('回执会原样转给个人助手。\n\n')).toBe(true)
    r.server.close()
  })

  it('list：汇总所有窗口的任务（目录 · 状态 · 起始时间 · 最近一句）；来源也要校验', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    // 窗口重推带 lastLine 的 status
    w.socks[0]!.write(
      JSON.stringify({
        type: 'status',
        items: [],
        tasks: [
          {
            folder: TARGET,
            task: '调查某问题',
            owner: '',
            state: 'running',
            since: '2026-12-04T07:30:00.000Z',
            lastLine: '已经找到线索了',
          },
        ],
        showing: { folder: TARGET, task: null },
        focused: false,
      }) + '\n',
    )
    const denied = await cliAsk(r.sockPath, { type: 'cli-list', root: '/w/other' })
    expect(denied).toEqual({ ok: false, error: '跨项目派发只在个人助手目录可用' })
    const res = await cliAsk(r.sockPath, { type: 'cli-list', root: ASSISTANT })
    expect(res.ok).toBe(true)
    expect((res as { rows: unknown[] }).rows).toEqual([
      {
        folder: TARGET,
        task: '调查某问题',
        owner: '',
        state: '运行中',
        since: '2026-12-04T07:30:00.000Z',
        lastLine: '已经找到线索了',
      },
    ])
    r.server.close()
  })

  it('窗口上行 result：落盘待投 → send 助手主任务（〔任务结果〕头）→ 成功后待投删', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    // 目标窗口 + 助手窗口都在线
    const target = connectWindow(r.sockPath, [TARGET])
    const assistant = connectWindow(r.sockPath, [ASSISTANT])
    // result 由 target 的连接发（窗口→网关上行）
    target.socks[0]!.write(
      JSON.stringify({
        type: 'xtask-result',
        ref: 1,
        folder: TARGET,
        task: '调查某问题',
        status: '完成',
        reply: '查完了：结论在此',
        origin: { folder: ASSISTANT, owner: '' },
      }) + '\n',
    )
    await until(() => assistant.got.some((m) => m.type === 'send'))
    const send = assistant.got.find((m) => m.type === 'send') as Record<string, unknown>
    expect(send.folder).toBe(ASSISTANT)
    expect(send.owner).toBe('')
    expect(String(send.text).startsWith('〔任务结果〕/w/proj-a · 调查某问题 · 完成\n')).toBe(true)
    expect(String(send.text)).toContain('查完了：结论在此')
    // 12-11 拍板：回执轮也带〔待回复〕判定（此前只拼在 pollTurn/kickoffTurn）
    expect(String(send.text)).toContain(REPLY_TAG_RULE)
    // 投递成功（助手窗口 ack 了）→ 待投删掉
    await until(() => !existsSync(r.pendingFile))
    void target
    r.server.close()
  })

  it('助手窗口不在线：result 待投保留；助手连回（hello/status）→ 补投并删', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const target = connectWindow(r.sockPath, [TARGET])
    target.socks[0]!.write(
      JSON.stringify({
        type: 'xtask-result',
        ref: 1,
        folder: TARGET,
        task: '调查某问题',
        status: '完成',
        reply: '查完了',
        origin: { folder: ASSISTANT, owner: '' },
      }) + '\n',
    )
    await until(() => existsSync(r.pendingFile))
    // 30 秒投递窗口内助手不在线（本用例 waitMs=500，deliver 超时后待投保留）
    await new Promise((res) => setTimeout(res, 700))
    expect(existsSync(r.pendingFile)).toBe(true)
    // 助手窗口连回 → 触发补投
    const assistant = connectWindow(r.sockPath, [ASSISTANT])
    await until(() => assistant.got.some((m) => m.type === 'send'))
    await until(() => !existsSync(r.pendingFile))
    r.server.close()
  })

  it('onXResult 投递在途时 onWindow 补投同一条 → 只投一次（12-04 真机：62ms 后重复投递）', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const target = connectWindow(r.sockPath, [TARGET])
    // 助手窗口挂住 send 的 ack：第一轮投递已到窗口、还在等 ack
    const assistant = connectWindow(r.sockPath, [ASSISTANT], { ackSend: () => null })
    await until(() => isOnline(r, ASSISTANT))
    writeResult(target)
    await until(() => assistant.got.some((m) => m.type === 'send'))
    // 任何窗口 status 到达都触发 onWindow（gateway-main 每次 onStatus 都调）
    target.socks[0]!.write(statusOf([TARGET]) + '\n')
    await new Promise((res) => setTimeout(res, 300))
    expect(assistant.got.filter((m) => m.type === 'send').length).toBe(1) // 修复前是 2
    assistant.releaseSends() // 放行 ack → 第一轮投递完成、待投删
    await until(() => !existsSync(r.pendingFile))
    r.server.close()
  })

  it('第一次投递 ack 失败 → onWindow 仍能补投成功（inflight 不堵补投）', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const target = connectWindow(r.sockPath, [TARGET])
    let n = 0
    const assistant = connectWindow(r.sockPath, [ASSISTANT], {
      ackSend: (msg) => ({ type: 'ack', ref: msg.ref, ok: ++n > 1 }), // 第一次 ok:false
    })
    await until(() => isOnline(r, ASSISTANT))
    writeResult(target)
    await until(() => assistant.got.some((m) => m.type === 'send'))
    await new Promise((res) => setTimeout(res, 300)) // 等失败 ack 往返、第一次 deliverOne 收尾
    expect(existsSync(r.pendingFile)).toBe(true) // 前提：失败的投递没删待投
    target.socks[0]!.write(statusOf([TARGET]) + '\n') // 触发 onWindow 补投
    await until(() => assistant.got.filter((m) => m.type === 'send').length === 2)
    await until(() => !existsSync(r.pendingFile))
    r.server.close()
  })

  it('待投文件一行坏：好行保留（成功投递不再整文件删）、坏行跳过记日志、重写原子无 .tmp- 残留', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const target = connectWindow(r.sockPath, [TARGET])
    // B 的 ack 挂住：B 投不出去，必须留在待投文件里等放行——否则
    // 「文件仍含 B」的断言分不清「保留」和「投完了正常清空」
    const assistant = connectWindow(r.sockPath, [ASSISTANT], {
      ackSend: (msg) =>
        String(msg.text).includes('任务B') ? null : { type: 'ack', ref: msg.ref, ok: true },
    })
    // 上一轮网关留下的待投：一行写坏的（崩溃截断）+ 一条没投出去的 B
    writeFileSync(
      r.pendingFile,
      `{"id":"bad-line-❌","folder":"${TARGET},"task":"写坏的半行` +
        '\n' +
        JSON.stringify({
          id: 'b1',
          folder: TARGET,
          task: '任务B',
          status: '完成',
          reply: 'B 的结论',
          origin: { folder: ASSISTANT, owner: '' },
        }) +
        '\n',
    )
    // 新回执 A 到来并投递成功 → savePending 重写待投文件
    target.socks[0]!.write(
      JSON.stringify({
        type: 'xtask-result',
        ref: 1,
        folder: TARGET,
        task: '任务A',
        status: '完成',
        reply: 'A 的结论',
        origin: { folder: ASSISTANT, owner: '' },
      }) + '\n',
    )
    await until(() =>
      assistant.got.some((m) => m.type === 'send' && String(m.text).includes('任务A')),
    )
    // 等 savePending 落定：A 的行从文件里消失（现状 bug：整个文件被删）
    await until(
      () => !existsSync(r.pendingFile) || !readFileSync(r.pendingFile, 'utf8').includes('任务A'),
    )
    expect(existsSync(r.pendingFile)).toBe(true) // 修复前：坏行让 readPending 返回 []，成功投递把整个文件删掉
    const content = existsSync(r.pendingFile) ? readFileSync(r.pendingFile, 'utf8') : ''
    expect(content).toContain('任务B') // 没投出去的 B 保留
    expect(content).not.toContain('bad-line') // 坏行被重写丢弃（自愈）
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_pending_bad_line')).toBe(true)
    expect(readdirSync(dirname(r.pendingFile)).filter((f) => f.includes('.tmp-'))).toEqual([])
    // 补投 B：任意窗口 status 触发 onWindow → 投出 → 放行 ack → 待投清空
    target.socks[0]!.write(statusOf([TARGET]) + '\n')
    await until(() =>
      assistant.got.some((m) => m.type === 'send' && String(m.text).includes('任务B')),
    )
    assistant.releaseSends()
    await until(() => !existsSync(r.pendingFile))
    r.server.close()
  })
})

describe('跨项目续派/关闭（cli-send / cli-close，12-12）', () => {
  it('来源校验与在线判定：非助手目录拒、目标不在线拒（不挂起）', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const denied = await cliAsk(r.sockPath, {
      type: 'cli-send',
      root: '/w/other',
      folder: TARGET,
      task: '调查某问题',
      text: '〔task-send〕继续',
    })
    expect(denied).toEqual({ ok: false, error: '跨项目派发只在个人助手目录可用' })
    const deniedClose = await cliAsk(r.sockPath, {
      type: 'cli-close',
      root: '/w/other',
      folder: TARGET,
      task: '调查某问题',
    })
    expect(deniedClose).toEqual({ ok: false, error: '跨项目派发只在个人助手目录可用' })
    const offline = await cliAsk(r.sockPath, {
      type: 'cli-close',
      root: ASSISTANT,
      folder: '/w/nowhere',
      task: '调查某问题',
    })
    expect(offline).toEqual({ ok: false, error: '目标目录没有打开的 VS Code 窗口：/w/nowhere' })
    r.server.close()
  })

  it('cli-send：在线 → 窗口收 xsend（folder/task/text/origin）；ack ok → CLI ok；记 gateway_xtask_send', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    const res = await cliAsk(r.sockPath, {
      type: 'cli-send',
      root: ASSISTANT,
      folder: TARGET,
      task: '调查某问题',
      text: '〔task-send〕再查一下 X',
    })
    expect(res).toEqual({ ok: true })
    const xsend = w.got.find((m) => m.type === 'xsend') as Record<string, unknown>
    expect(xsend).toMatchObject({
      folder: TARGET,
      task: '调查某问题',
      text: '〔task-send〕再查一下 X',
      origin: { folder: ASSISTANT, owner: '' },
    })
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_send' && e.ok === true)).toBe(true)
    r.server.close()
  })

  it('cli-close：在线 → 窗口收 xclose（task/origin）；窗口拒绝（不是自己派出的）→ CLI 收 error', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    const res = await cliAsk(r.sockPath, {
      type: 'cli-close',
      root: ASSISTANT,
      folder: TARGET,
      task: '调查某问题',
    })
    expect(res).toEqual({ ok: true })
    const xclose = w.got.find((m) => m.type === 'xclose') as Record<string, unknown>
    expect(xclose).toMatchObject({
      folder: TARGET,
      task: '调查某问题',
      origin: { folder: ASSISTANT, owner: '' },
    })
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_close' && e.ok === true)).toBe(true)
    r.server.close()
  })

  it('窗口拒绝（ack ok:false 带 reason）→ CLI 透传 reason；记 gateway_xtask_send ok:false', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    connectWindow(r.sockPath, [TARGET], {
      ackX: (msg) => ({ type: 'ack', ref: msg.ref, ok: false, reason: '不是你派出的跨项目任务' }),
    })
    const res = await cliAsk(r.sockPath, {
      type: 'cli-send',
      root: ASSISTANT,
      folder: TARGET,
      task: '别的任务',
      text: '〔task-send〕继续',
    })
    expect(res).toEqual({ ok: false, error: '不是你派出的跨项目任务' })
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_send' && e.ok === false)).toBe(true)
    r.server.close()
  })

  it('deliver 的可选 waitMs 覆盖默认等待（cli-close 排空摘要欠账时要 120 秒）', async () => {
    const r = rig(ASSISTANT) // rig 的默认 waitMs=500
    await r.server.listen()
    let resolved: unknown
    const t0 = Date.now()
    void r.server
      .deliver(
        '/w/nowhere',
        (ref) => ({ type: 'send', ref, folder: '/w/nowhere', owner: '', text: 'x' }),
        1500,
      )
      .then((a) => {
        resolved = a
      })
    await new Promise((res) => setTimeout(res, 700))
    expect(resolved).toBeUndefined() // 默认 500 早超时——覆盖 1500 仍在等
    await until(() => resolved !== undefined)
    expect(resolved).toBeNull()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400)
    r.server.close()
  })
})

describe('--write 派发（执行版任务书，12-12）', () => {
  it('write:true → 任务书换执行版固定说明；runlog 记 write:true；默认派发 runlog 记 write:false', async () => {
    const r = rig(ASSISTANT)
    await r.server.listen()
    const w = connectWindow(r.sockPath, [TARGET])
    const res = await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: ASSISTANT,
      folder: TARGET,
      brief: '查一下并修好',
      write: true,
    })
    expect(res).toEqual({ ok: true, name: '调查某问题' })
    const brief = String(
      (w.got.find((m) => m.type === 'dispatch') as Record<string, unknown>).brief,
    )
    expect(brief.split('\n')[0]).toBe('查一下并修好')
    expect(
      brief.startsWith('查一下并修好\n\n〔个人助手派发〕来自 /w/assistant 主任务（用户授意执行）'),
    ).toBe(true)
    expect(brief).toContain(
      '允许按任务书改文件、写文档、跑脚本或本地 commit，禁止 push、发布或破坏性外部操作',
    )
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_dispatch' && e.write === true)).toBe(true)
    // 默认（无 write）：仍是只读头、runlog write:false
    await cliAsk(r.sockPath, {
      type: 'cli-dispatch',
      root: ASSISTANT,
      folder: TARGET,
      brief: '查一下',
    })
    const brief2 = String(
      (w.got.filter((m) => m.type === 'dispatch').at(-1) as Record<string, unknown>).brief,
    )
    expect(
      brief2.startsWith('查一下\n\n〔个人助手派发〕来自 /w/assistant 主任务。本任务只调查'),
    ).toBe(true)
    expect(r.logs.some((e) => e.ev === 'gateway_xtask_dispatch' && e.write === false)).toBe(true)
    r.server.close()
  })
})

describe('协议解析：xsend/xclose 与 CLI 新请求的严格校验（12-12）', () => {
  const origin = { folder: ASSISTANT, owner: '' }

  it('xsend/xclose：字段齐才认；缺 text/origin、坏 ref → 整行丢', () => {
    expect(
      parseFromGateway(
        JSON.stringify({ type: 'xsend', ref: 1, folder: TARGET, task: 't', text: 'x', origin }),
      ),
    ).toEqual({ type: 'xsend', ref: 1, folder: TARGET, task: 't', text: 'x', origin })
    expect(
      parseFromGateway(
        JSON.stringify({ type: 'xsend', ref: 1, folder: TARGET, task: 't', origin }),
      ),
    ).toBeNull()
    expect(
      parseFromGateway(
        JSON.stringify({ type: 'xsend', ref: 1, folder: TARGET, task: 't', text: 'x' }),
      ),
    ).toBeNull()
    expect(
      parseFromGateway(
        JSON.stringify({ type: 'xclose', ref: 2, folder: TARGET, task: 't', origin }),
      ),
    ).toEqual({ type: 'xclose', ref: 2, folder: TARGET, task: 't', origin })
    expect(
      parseFromGateway(JSON.stringify({ type: 'xclose', ref: 2, folder: TARGET, task: 't' })),
    ).toBeNull()
  })

  it('cli-send/cli-close：字段齐才认；cli-dispatch 的 write 只认 true', () => {
    expect(
      parseCliRequest(
        JSON.stringify({ type: 'cli-send', root: ASSISTANT, folder: TARGET, task: 't', text: 'x' }),
      ),
    ).toEqual({ type: 'cli-send', root: ASSISTANT, folder: TARGET, task: 't', text: 'x' })
    expect(
      parseCliRequest(
        JSON.stringify({ type: 'cli-send', root: ASSISTANT, folder: TARGET, task: 't' }),
      ),
    ).toBeNull()
    expect(
      parseCliRequest(
        JSON.stringify({ type: 'cli-close', root: ASSISTANT, folder: TARGET, task: 't' }),
      ),
    ).toEqual({ type: 'cli-close', root: ASSISTANT, folder: TARGET, task: 't' })
    expect(
      parseCliRequest(JSON.stringify({ type: 'cli-close', root: ASSISTANT, folder: TARGET })),
    ).toBeNull()
    expect(
      parseCliRequest(
        JSON.stringify({
          type: 'cli-dispatch',
          root: ASSISTANT,
          folder: TARGET,
          brief: 'b',
          write: true,
        }),
      ),
    ).toMatchObject({ write: true })
    expect(
      parseCliRequest(
        JSON.stringify({
          type: 'cli-dispatch',
          root: ASSISTANT,
          folder: TARGET,
          brief: 'b',
          write: 'yes',
        }),
      ),
    ).toBeNull()
  })
})
