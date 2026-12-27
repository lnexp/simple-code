#!/usr/bin/env node
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
/**
 * "$SIMPLE_CODE_TASK_SEND"                    列任务（名字、状态、最近一句）
 * "$SIMPLE_CODE_TASK_SEND" <任务名> <文本>    给任务发消息
 * "$SIMPLE_CODE_TASK_SEND" --close <任务名>   关掉自己派出的任务
 * "$SIMPLE_CODE_TASK_SEND" --folder <路径> <任务名> <文本>   跨项目续派（助手自己派的）
 * "$SIMPLE_CODE_TASK_SEND" --folder <路径> --close <任务名>  跨项目关闭（同上）
 *
 * 任务互发（docs/loop-interrupt.md §4，实现项 2）：按名寻址、单向、非实时——
 * 对方跑着 = 插话（排队进上下文），停着 = 唤醒（点火新 turn）。不检查父子
 * 关系，任意两任务可互发；不带参数 = 列任务（agent 的任务视野：拿不准先列
 * 再发）。与用户在任务条输入是同一个函数，审批类别天然 allow。
 *
 * 退出码：0 成功；1 宿主拒绝（任务不存在 / 该宿主不支持）；2 无桥（不在
 * VS Code 宿主里 / 宿主已关闭）；3 参数错（没写文本）。
 */
import {
  type CliXReply,
  normalizeXtaskFolder,
  TASK_PORT_ENV,
  TASK_TOKEN_ENV,
  TASK_TOKEN_HEADER,
  type TaskCloseResponse,
  type TaskSendListResponse,
  type TaskSendResponse,
} from '@simple-code/core/src/session/task-endpoint.ts'

const USAGE =
  `用法："$SIMPLE_CODE_TASK_SEND" 列出任务；"$SIMPLE_CODE_TASK_SEND" <任务名> <文本> 发消息。\n` +
  `消息身份是〔task-send〕（非人类输入）。跑着=插话，停着=唤醒\n` +
  `"$SIMPLE_CODE_TASK_SEND" --all 经网关列所有项目的任务（目录 · 任务名 · 状态 · 起始时间 · 最近一句）\n` +
  `"$SIMPLE_CODE_TASK_SEND" --close <任务名> 关掉自己派出、确认整件事做完不再续派的任务（只能关自己派的）\n` +
  `跨项目（个人助手目录）："$SIMPLE_CODE_TASK_SEND" --folder <绝对路径> <任务名> <文本> 续派、` +
  `"$SIMPLE_CODE_TASK_SEND" --folder <绝对路径> --close <任务名> 关闭（只能续派/关自己派出的）\n`

/** 拆出 --folder <路径> 与 --close（可前可后：--folder <路径> --close <任务名>
 *  与 --close --folder <路径> <任务名> 都认），剩下按位置给 <任务名> <文本>。
 *  null = --folder 后没跟路径。--all 与 --folder 不组合（在 taskSendMain 拒） */
export function parseSendArgs(argv: string[]): {
  folder?: string
  close: boolean
  rest: string[]
} | null {
  const rest: string[] = []
  let folder: string | undefined
  let close = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--folder') {
      folder = argv[++i]
      if (folder === undefined || folder === '') return null
    } else if (a === '--close') close = true
    else rest.push(a)
  }
  return { ...(folder !== undefined ? { folder } : {}), close, rest }
}

// env 显式传（task-bin.ts 同款）：call 只认入参不认 process.env——测试注入的
// 假桥端口才生效，也不怕从宿主 shell 继承真桥端口把测试请求发去真桥
async function call<T>(
  path: string,
  body: unknown,
  env: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): Promise<T | string> {
  const port = env[TASK_PORT_ENV]
  const token = env[TASK_TOKEN_ENV]
  if (port === undefined || token === undefined)
    return `无任务桥：不在 VS Code 宿主里（或宿主已关闭）\n`
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TASK_TOKEN_HEADER]: token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return (await res.json()) as T
  } catch (error) {
    return `任务桥不可达：${error instanceof Error ? error.message : String(error)}（宿主关闭或端口失效）\n`
  }
}

const GATEWAY_SOCK_ENV = 'SC_GATEWAY_SOCK'

/** 连网关一问一答（--all 用，M2）。字符串 = 不可达文案 */
function askGateway(
  env: NodeJS.ProcessEnv,
  req: Record<string, unknown>,
  timeoutMs = 35_000,
): Promise<CliXReply | string> {
  const sockPath = env[GATEWAY_SOCK_ENV] ?? join(homedir(), '.simple-code/run/gateway.sock')
  return new Promise((resolve) => {
    const sock = net.connect(sockPath)
    let got = ''
    const done = (r: CliXReply | string): void => {
      sock.destroy()
      resolve(r)
    }
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'))
    sock.on('data', (d: string) => {
      got += d
      const i = got.indexOf('\n')
      if (i < 0) return
      try {
        done(JSON.parse(got.slice(0, i)) as CliXReply)
      } catch {
        done({ ok: false, error: '网关回了不认识的响应' })
      }
    })
    sock.on('error', (e) => done(`网关不可达：${e.message}\n`))
    setTimeout(
      () => done(`网关不可达：等响应超时（${Math.round(timeoutMs / 1000)} 秒）\n`),
      timeoutMs,
    ).unref?.()
  })
}

/** --all 的一行：目录 · 任务名（主任务显示「主任务」）· 状态 · 起始时间（本地月日时分）· 最近一句 */
function rowLine(r: {
  folder: string
  task: string
  owner: string
  state: string
  since: string | null
  lastLine: string
}): string {
  // 主任务判定用 owner（'' = 主任务，bridge robotView / store「主任务 null /
  // 任务名」），不用「名字为空」——那是主任务 task 本就为 null 的结果，不是判据
  const name = r.owner === '' ? '主任务' : r.task
  const hhmm =
    r.since === null
      ? ''
      : (() => {
          const d = new Date(r.since)
          const p = (n: number): string => String(n).padStart(2, '0')
          return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
        })()
  return `${r.folder} · ${name} · ${r.state}${hhmm === '' ? '' : ` · ${hhmm}`}${r.lastLine === '' ? '' : ` · ${r.lastLine}`}`
}

export async function taskSendMain(
  args = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(USAGE)
    return 0
  }
  let roots: unknown = []
  try {
    roots = JSON.parse(env.SIMPLE_CODE_ROOTS ?? '[]')
  } catch {
    // 缺或坏：用 cwd（bash 的 cwd 固定是 root）
  }
  const root = Array.isArray(roots) && typeof roots[0] === 'string' ? roots[0] : process.cwd()
  // 跨项目续派/关闭（12-12 拍板）：--folder 经网关发助手自己派出去的任务。
  // 解析出的 close 只在有 --folder 时生效，无 --folder 的本地路径照旧按
  // args[0] 位置语义走（--close 只认首位，不悄悄改变本地行为）
  const p = parseSendArgs(args)
  if (p === null) {
    process.stdout.write(USAGE)
    return 3
  }
  if (p.folder !== undefined) {
    if (args.includes('--all')) {
      process.stdout.write('--folder 不与 --all 组合。\n' + USAGE)
      return 3
    }
    const folder = normalizeXtaskFolder(p.folder)
    if (p.close) {
      const task = p.rest[0] ?? ''
      if (task === '') {
        process.stdout.write(USAGE)
        return 3
      }
      // close 在窗口侧要排空摘要、欠账时可能几十秒——网关 deliver 与本端
      // socket 等待都放宽（任务书 125 秒 > 网关 120 秒，给网关留回复余量）
      const r = await askGateway(env, { type: 'cli-close', root, folder, task }, 125_000)
      if (typeof r === 'string') {
        process.stdout.write(r)
        return 2
      }
      if (!r.ok) {
        process.stdout.write(`${r.error}\n`)
        return 1
      }
      process.stdout.write(`已关掉 ${folder} · 「${task}」（末段合回历史，之后不能再续派）\n`)
      return 0
    }
    const task = p.rest[0] ?? ''
    const text = p.rest.slice(1).join(' ')
    if (task === '' || text.trim() === '') {
      process.stdout.write(USAGE)
      return 3
    }
    const r = await askGateway(env, {
      type: 'cli-send',
      root,
      folder,
      task,
      text: `〔task-send〕${text}`,
    })
    if (typeof r === 'string') {
      process.stdout.write(r)
      return 2
    }
    if (!r.ok) {
      process.stdout.write(`${r.error}\n`)
      return 1
    }
    process.stdout.write(`已发给 ${folder} · 「${task}」（跑着=插话排队，停着=唤醒开新轮）\n`)
    return 0
  }
  // --all：经网关列所有窗口所有目录的任务（M2，只读）——不依赖本窗口任务桥
  if (args[0] === '--all') {
    const r = await askGateway(env, { type: 'cli-list', root })
    if (typeof r === 'string') {
      process.stdout.write(r)
      return 2
    }
    if (!r.ok) {
      process.stdout.write(`${r.error}\n`)
      return 1
    }
    const rows = r.rows ?? []
    if (rows.length === 0) process.stdout.write('当前没有任务\n')
    for (const row of rows) process.stdout.write(`${rowLine(row)}\n`)
    return 0
  }
  if (args.length === 0) {
    const res = await call<TaskSendListResponse>('/send-list', { root }, env)
    if (typeof res === 'string') {
      process.stdout.write(res)
      return 2
    }
    if (!res.ok) {
      process.stdout.write(`${res.error}\n`)
      return 1
    }
    if (res.tasks.length === 0) process.stdout.write('当前没有任务\n')
    for (const t of res.tasks) {
      const line = t.lastLine === '' ? '' : `｜${t.lastLine}`
      process.stdout.write(`${t.status.padEnd(9)} ${t.name}${line}\n`)
    }
    return 0
  }
  if (args[0] === '--close') {
    const task = args[1] ?? ''
    if (task === '') {
      process.stdout.write(USAGE)
      return 3
    }
    const owner = env.SIMPLE_CODE_OWNER
    if (owner === undefined) {
      process.stdout.write('缺调用方身份（SIMPLE_CODE_OWNER 未注入）\n')
      return 3
    }
    // close 是异步的：排空摘要，通常几百 ms、欠账时可能几十秒——比发消息宽
    const res = await call<TaskCloseResponse>('/close', { root, task, owner }, env, 120_000)
    if (typeof res === 'string') {
      process.stdout.write(res)
      return 2
    }
    if (!res.ok) {
      process.stdout.write(`${res.error}\n`)
      return 1
    }
    process.stdout.write(`已关掉「${task}」（末段合回历史，之后不能再续派）\n`)
    return 0
  }
  const task = args[0] ?? ''
  const text = args.slice(1).join(' ')
  if (text.trim() === '') {
    process.stdout.write(USAGE)
    return 3
  }
  const res = await call<TaskSendResponse>(
    '/send',
    { root, task, text: `〔task-send〕${text}` },
    env,
  )
  if (typeof res === 'string') {
    process.stdout.write(res)
    return 2
  }
  if (!res.ok) {
    process.stdout.write(`${res.error}\n`)
    return 1
  }
  process.stdout.write(`已发给「${task}」（跑着=插话排队，停着=唤醒开新轮）\n`)
  return 0
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  taskSendMain().then((code) => process.exit(code))
}
