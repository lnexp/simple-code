#!/usr/bin/env node
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
/**
 * "$SIMPLE_CODE_TASK" "<任务书>"  或  "$SIMPLE_CODE_TASK" <<'MD' … MD（stdin）
 * "$SIMPLE_CODE_TASK" --model <名> <<'MD' … MD   指定模型（规则 14，只认 taskModels 里的）
 * "$SIMPLE_CODE_TASK" --lean <<'MD' … MD        精简上下文（只保常驻+floor+live，压缩=硬切）
 * "$SIMPLE_CODE_TASK" --models                    列出可选模型与用途
 *
 * 派一个并行任务（task-trunk 规则 11）：把任务书 POST 给 VS Code 宿主的本机桥
 * （vscode task-bridge.ts），由宿主的 tasks 中心建任务、进任务条、在宿主里跑
 * ——和用户点「+ 任务」是同一个函数。这里不建任务，立即返回任务名，不等跑完；
 * 派出那一轮结束时结果以〔任务结果〕消息回到派它的会话（规则 12）。
 *
 * 退出码：0 已派出；1 宿主拒绝（如该目录没有面板）；2 无桥（不在 VS Code
 * 宿主里 / 宿主已关闭）；3 参数错（任务书为空、--model 后没写名字）。
 */
import {
  type CliXReply,
  normalizeXtaskFolder,
  PARENT_GOAL_BRIEFING,
  TASK_PORT_ENV,
  TASK_TOKEN_ENV,
  TASK_TOKEN_HEADER,
  type TaskDispatchResponse,
  type TaskModelsResponse,
} from '@simple-code/core/src/session/task-endpoint.ts'

/** 派它的会话所在目录：bash 注入的 SIMPLE_CODE_ROOTS 首项（会话 root）；
 *  缺了退回 cwd（bash 的 cwd 固定是 root，除非命令里 cd 过） */
export function rootOf(env: NodeJS.ProcessEnv, cwd: string): string {
  try {
    const roots = JSON.parse(env.SIMPLE_CODE_ROOTS ?? '') as unknown
    if (Array.isArray(roots) && typeof roots[0] === 'string') return roots[0]
  } catch {
    // 缺或坏：退回 cwd
  }
  return cwd
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const USAGE =
  `用法："$SIMPLE_CODE_TASK" [--model <名>] [--lean] "<任务书>"，或 "$SIMPLE_CODE_TASK" [--model <名>] <<'MD' … MD。` +
  `任务书首行当任务名；--goal 读目标模式派单纪律（再 --goal --go 正式派）；"$SIMPLE_CODE_TASK" --models 列出可选模型；` +
  `跨项目派发 "$SIMPLE_CODE_TASK" --folder <绝对路径> [--write]（--write = 用户授意执行，默认只读）\n`

/** 跨项目派发走网关 sock（M2，personal-assistant-m2.md §3.1）。env 覆盖
 *  供测试；生产固定 ~/.simple-code/run/gateway.sock（网关 gateway-main.ts） */
const GATEWAY_SOCK_ENV = 'SC_GATEWAY_SOCK'
const defaultGatewaySock = (): string => join(homedir(), '.simple-code/run/gateway.sock')

/** 连网关：一行请求换一行回复。字符串 = 不可达/超时的错误文案 */
function askGateway(
  env: NodeJS.ProcessEnv,
  req: Record<string, unknown>,
): Promise<CliXReply | string> {
  const sockPath = env[GATEWAY_SOCK_ENV] ?? defaultGatewaySock()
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
    sock.on('error', (e) =>
      done(`网关不可达：${e.message}（手机遥控同一进程，没开就没法跨项目）\n`),
    )
    setTimeout(() => done('网关不可达：等响应超时（35 秒）\n'), 35_000).unref?.()
  })
}

/** 拆出 --model <名> / --models / --lean / --write / --help，剩下的是任务书参数。
 *  null = --model 后没跟名字。--help 之外以 -- 开头的裸参（没有值语义的）
 *  一并按用法输出——2026-11-05 实案：模型把 --help 当任务书派了个空任务 */
export function parseArgs(argv: string[]): {
  model?: string
  folder?: string
  list: boolean
  rest: string[]
  lean?: true
  goal?: true
  go?: true
  write?: true
  help?: true
} | null {
  const rest: string[] = []
  let model: string | undefined
  let folder: string | undefined
  let lean = false
  let goal = false
  let go = false
  let write = false
  let list = false
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--models') list = true
    else if (a === '--model') {
      model = argv[++i]
      if (model === undefined || model === '') return null
    } else if (a === '--folder') {
      folder = argv[++i]
      if (folder === undefined || folder === '') return null
    } else if (a === '--lean') lean = true
    else if (a === '--goal') goal = true
    else if (a === '--go') go = true
    else if (a === '--write') write = true
    else if (a === '--help' || a === '-h') help = true
    // 认识的 flag 之外的裸 --：按用法输出（防把 --help 这类当任务书派空任务）
    else if (a.startsWith('--') && a !== '--') help = true
    else rest.push(a)
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(folder !== undefined ? { folder } : {}),
    ...(lean ? { lean: true } : {}),
    ...(goal ? { goal: true } : {}),
    ...(go ? { go: true } : {}),
    ...(write ? { write: true } : {}),
    ...(help ? { help: true } : {}),
    list,
    rest,
  }
}

/** POST 给桥。失败（连不上/超时/坏 JSON）返回错误文案 */
async function call<T>(
  port: string,
  token: string,
  path: string,
  body: unknown,
): Promise<T | string> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TASK_TOKEN_HEADER]: token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    return (await res.json()) as T
  } catch (error) {
    return `任务桥不可达：${error instanceof Error ? error.message : String(error)}（宿主关闭或端口失效）\n`
  }
}

/** --models 的输出：一行一个，名字照 --model 能认的写 */
function formatModels(r: Extract<TaskModelsResponse, { ok: true }>): string {
  const head = `不写 --model = 配置默认 ${r.defaultModel}。`
  if (r.models.length === 0) return `${head}没配 taskModels，派任务只能用默认。\n`
  const lines = r.models.map(
    (t) => `- ${t.provider}/${t.model}${t.effort ? `（effort ${t.effort}）` : ''}：${t.use}`,
  )
  return `${head}可选（--model 写 model 或 provider/model）：\n${lines.join('\n')}\n`
}

/** --models：问桥要 root 所在目录的 taskModels。退出码同派任务 */
async function listModels(port: string, token: string, root: string): Promise<number> {
  const r = await call<TaskModelsResponse>(port, token, '/models', { root })
  if (typeof r === 'string') {
    process.stderr.write(r)
    return 2
  }
  if (!r.ok) {
    process.stderr.write(`取模型列表失败：${r.error}\n`)
    return 1
  }
  process.stdout.write(formatModels(r))
  return 0
}

export async function taskMain(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  stdin: () => Promise<string> = readStdin,
): Promise<number> {
  const args = parseArgs(argv)
  if (args === null) {
    process.stderr.write(`--model 后要写模型名。${USAGE}`)
    return 3
  }
  if (args.help) {
    process.stdout.write(USAGE)
    return 0
  }
  // 跨项目派发（M2，§3.1）：--folder 与 --goal/--lean 不组合——goal 纪律与
  // lean 都是本窗口任务桥的语义，跨项目派发走网关另一条路
  if (args.folder !== undefined && (args.goal === true || args.lean === true)) {
    process.stderr.write('--folder 不与 --goal/--lean 组合。' + USAGE)
    return 3
  }
  // --write（12-12 拍板）只给跨项目派发分只读/执行两档；本地派任务本来
  // 就能改文件，写它 = 参数错——防 agent 把它当通用「允许写」标志误用
  if (args.write === true && args.folder === undefined) {
    process.stderr.write('--write 只配合 --folder 用（本地派任务本来就能改文件）。' + USAGE)
    return 3
  }
  // goal 两段式准入（goal-mode.md）：--goal 首调（不带 --go）不派单，返回
  // 父任务纪律——任务书质量（目标写法/验收标准/awake 时长）在派单那一刻就
  // 定了，纪律必须前置读到
  if (args.goal && !args.go) {
    process.stdout.write(PARENT_GOAL_BRIEFING + '\n')
    return 0
  }
  if (args.go && !args.goal) {
    process.stderr.write('--go 只配合 --goal 用（先 --goal 读纪律）。' + USAGE)
    return 3
  }
  const brief = args.list ? '' : (args.rest.length > 0 ? args.rest.join(' ') : await stdin()).trim()
  if (!args.list && brief === '') {
    process.stderr.write(USAGE)
    return 3
  }
  const root = rootOf(env, process.cwd())
  // --folder：直连网关派到目标目录（不经本窗口任务桥）
  if (args.folder !== undefined) {
    const folder = normalizeXtaskFolder(args.folder)
    const r = await askGateway(env, {
      type: 'cli-dispatch',
      root,
      folder,
      brief,
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.write === true ? { write: true } : {}),
    })
    if (typeof r === 'string') {
      process.stderr.write(r)
      return 2
    }
    if (!r.ok) {
      process.stderr.write(`派任务失败：${r.error}\n`)
      return 1
    }
    process.stdout.write(
      `已派出 ${folder} · ${r.name ?? '任务'}。它在目标窗口的任务条里独立跑，结束时结论经网关回到这里。\n`,
    )
    return 0
  }
  const port = env[TASK_PORT_ENV]
  const token = env[TASK_TOKEN_ENV]
  if (!port || !token) {
    process.stderr.write(
      '无任务桥：不在 VS Code 宿主里（终端 sc 没有任务条）。要并行就自己跑完，或用 "$SIMPLE_CODE_SC"。\n',
    )
    return 2
  }
  if (args.list) return listModels(port, token, root)
  const body = await call<TaskDispatchResponse>(port, token, '/dispatch', {
    brief,
    root,
    owner: env.SIMPLE_CODE_OWNER ?? '',
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.lean ? { lean: true } : {}),
    ...(args.goal ? { goal: true } : {}),
  })
  if (typeof body === 'string') {
    process.stderr.write(body)
    return 2
  }
  if (!body.ok) {
    process.stderr.write(`派任务失败：${body.error}\n`)
    return 1
  }
  process.stdout.write(
    `已派出任务「${body.name}」。它在任务条里独立跑，派出那一轮结束时结果以〔任务结果〕消息回到这里。` +
      '\n',
  )
  return 0
}

// 直接执行时（bin 形态）跑 main；被 import（测试）时不跑
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  taskMain(process.argv.slice(2)).then((code) => process.exit(code))
}
