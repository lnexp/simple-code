import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { TASK_RESULT_HEAD } from '@simple-code/core/src/session/task.ts'
import type {
  CliXReply,
  CliXRequest,
  CliXRow,
} from '@simple-code/core/src/session/task-endpoint.ts'
import { REPLY_TAG_RULE } from './gateway-assistant.ts'
import type { Ack, XtaskResult } from './gateway-protocol.ts'
import type { GatewayServer } from './gateway-serve.ts'
import type { RobotTask } from './robot-feed.ts'

/**
 * 跨项目派发的网关枢纽（docs/proposals/personal-assistant-m2.md §3.2）：
 * CLI 直连 sock 的 list/dispatch、窗口上行的 result。只有网关同时连着
 * 所有窗口，派发与回执都以它为枢纽（§2）。
 *
 * 回执落盘借鉴 CC swarm 的 mailbox（teammateMailbox.ts:134 writeToMailbox：
 * 独立进程的消息写文件信箱）——我们落盘点放网关（单写者，省跨进程锁），
 * 文件是 jsonl、人可读（AGENTS.md「落盘的东西默认要人能直接读」）。
 * 派发取 CX multi_agent 的 spawn + list 语义（multi_agent_tool.rs）；
 * send_input 不做（定案 16）、wait 不做（结果异步回 turn）。
 */

/** 任务书固定说明（§4，默认只读）：来源目录取配置 folder，不写死路径。放第二段
 *  而不是最前——首行是任务名（nameOf 取前 20 字），放最前所有任务都会叫
 *  「〔个人助手派发〕来自 …」（12-04 17:36 真机）；结尾 \n\n 兼作分隔 */
const fixedNote = (assistantFolder: string): string =>
  `〔个人助手派发〕来自 ${assistantFolder} 主任务。本任务只调查：读代码、查日志、` +
  '跑只读命令，给出结论和出处（文件:行、命令输出）；不改文件、不提交、不 push。' +
  '结论首句写答案——回执会原样转给个人助手。\n\n'

/** 执行版固定说明（--write，12-12 拍板）：用户授意才放宽只读——改文件、
 *  写文档、跑脚本、本地 commit 可以；push/发布/破坏性外部操作仍禁止 */
const fixedNoteWrite = (assistantFolder: string): string =>
  `〔个人助手派发〕来自 ${assistantFolder} 主任务（用户授意执行）。` +
  '允许按任务书改文件、写文档、跑脚本或本地 commit，禁止 push、发布或破坏性外部操作。' +
  '结论首句写答案——回执会原样转给个人助手。\n\n'

/** 任务书拼装：首行（任务名）+ 空行 + 固定说明 + 正文。首行与正文之间原有的
 *  分隔空行让给固定说明结尾的 \n\n，即「标题\n\n正文」拼成
 *  「标题\n\n固定说明\n\n正文」；任务书只有一行时正文为空 */
const briefOf = (brief: string, assistantFolder: string, write: boolean): string => {
  const nl = brief.indexOf('\n')
  const head = nl === -1 ? brief : brief.slice(0, nl)
  const tail = nl === -1 ? '' : brief.slice(nl + 1).replace(/^\n/, '')
  const note = write ? fixedNoteWrite(assistantFolder) : fixedNote(assistantFolder)
  return head + '\n\n' + note + tail
}

/** --all 的中文状态（/列表 卡片的 stateText 带时长，这里给 bin 一行一个用） */
const STATE_TEXT: Record<RobotTask['state'], string> = {
  running: '运行中',
  waiting: '等待审批',
  idle: '空闲',
  done: '完成',
  error: '出错',
}

/** 待投条目（jsonl 一行一条，人可读） */
type Pending = {
  id: string
  folder: string
  task: string
  status: string
  reply: string
  origin: { folder: string; owner: string }
}

export function createXtask(deps: {
  server: GatewayServer
  /** 助手目录（readAssistantFolder 同口径）；null = 没配，一切跨项目请求被拒 */
  assistantFolder: string | null
  /** 待投结果文件（globalDir 注入便于测试；生产 = ~/.simple-code/gateway/） */
  pendingFile: string
  log: (ev: Record<string, unknown>) => void
}) {
  const sameFolder = (a: string, b: string): boolean => resolve(a) === resolve(b)

  const readPending = (): Pending[] => {
    if (!existsSync(deps.pendingFile)) return []
    const out: Pending[] = []
    for (const l of readFileSync(deps.pendingFile, 'utf8').split('\n')) {
      if (l.trim() === '') continue
      try {
        out.push(JSON.parse(l) as Pending)
      } catch {
        // 一行坏只丢这一行。整个文件当空的话，下一次成功投递的
        // savePending 会把其余没投出去的待投一并删光（leftovers #10）
        deps.log({ ev: 'gateway_xtask_pending_bad_line', line: l.slice(0, 200) })
      }
    }
    return out
  }

  const savePending = (all: Pending[]): void => {
    if (all.length === 0) {
      rmSync(deps.pendingFile, { force: true })
      return
    }
    // 原子替换（wake-store.ts saveWakeAlarms 同款）：写一半被杀不会
    // 留下半个待投文件
    const tmp = `${deps.pendingFile}.tmp-${process.pid}`
    mkdirSync(dirname(deps.pendingFile), { recursive: true })
    writeFileSync(tmp, all.map((e) => JSON.stringify(e)).join('\n') + '\n')
    renameSync(tmp, deps.pendingFile)
  }

  /** 同一条待投同一时刻只允许一次在途投递（按 Pending.id）。onXResult 投出的
   *  那条还在等 ack 时，条目仍在待投文件里，任何窗口 status 都会触发
   *  onWindow 补投同一条（12-04 真机：62ms 后同条投两次，助手收两份
   *  〔任务结果〕，第二份插进第一份那轮没跑完的对话）。两路都走这里，一处挡 */
  const inflight = new Set<string>()

  /** 投一条待投（助手主任务）。成功 = send ack ok → 删；不在线/失败 = 保留 */
  const deliverOne = async (e: Pending): Promise<boolean> => {
    if (inflight.has(e.id)) return false // 另一路正在投这条，不重复
    inflight.add(e.id)
    try {
      // 回执轮与 pollTurn/kickoffTurn 同带〔待回复〕判定（12-11 拍板补的
      // 漏标缺口：规则原文自己说「回执到达的那轮带结论再写」，但此前
      // 只拼在消息批次输入里，12-09~11 回执轮 19 个只标 2 个）
      const text =
        `${TASK_RESULT_HEAD}${e.folder} · ${e.task} · ${e.status}\n` +
        `${e.reply === '' ? '（没有回复文本）' : e.reply}` +
        REPLY_TAG_RULE
      const ack = await deps.server.deliver(e.origin.folder, (ref) => ({
        type: 'send',
        ref,
        folder: e.origin.folder,
        owner: e.origin.owner,
        text,
      }))
      const ok = ack?.ok === true
      deps.log({
        ev: 'gateway_xtask_deliver',
        folder: e.folder,
        task: e.task,
        to: e.origin.folder,
        ok,
      })
      if (ok) savePending(readPending().filter((x) => x.id !== e.id))
      return ok
    } finally {
      inflight.delete(e.id) // 失败/超时也放行：onWindow 补投不能被堵死
    }
  }

  let resending = false
  /** 有窗口（重）连上：助手窗口在线才试补投——deliver 会挂起等窗口，
   *  别的窗口连上时别白等 30 秒 */
  const onWindow = (): void => {
    const online = deps.server
      .windows()
      .some((w) => w.status.tasks.some((t) => t.folder === deps.assistantFolder))
    if (!online || resending) return
    resending = true
    void (async () => {
      try {
        for (const e of readPending()) await deliverOne(e)
      } finally {
        resending = false
      }
    })()
  }

  /** 目标目录有没有打开的窗口（定案 18：不在线立即拒、不挂起） */
  const isOnline = (folder: string): boolean =>
    deps.server.windows().some((w) => w.status.tasks.some((t) => t.folder === folder))

  /** deliver 结果 → CLI 回复的收口：null = 等超时没响应；ok = 窗口拒绝带理由 */
  const tailOf = (ack: Ack | null, folder: string, waited: string, verb: string): CliXReply =>
    ack === null
      ? { ok: false, error: `目标窗口没有响应（等了 ${waited}）：${folder}` }
      : ack.ok
        ? { ok: true }
        : { ok: false, error: ack.reason ?? `目标窗口拒绝了${verb}` }

  /** CLI 直连请求（task-bin --folder / task-send --all 与 --folder 续派关闭） */
  const onCli = async (req: CliXRequest): Promise<CliXReply> => {
    const af = deps.assistantFolder
    if (af === null || !sameFolder(req.root, af))
      return { ok: false, error: '跨项目派发只在个人助手目录可用' }
    if (req.type === 'cli-list') {
      // 与 /列表 的 collectRows 同口径（gateway-hub）：windows × tasks 去重
      const seen = new Set<string>()
      const rows: CliXRow[] = []
      for (const w of deps.server.windows()) {
        for (const t of w.status.tasks) {
          const owner = t.owner ?? ''
          if (seen.has(`${t.folder}#${owner}`)) continue
          seen.add(`${t.folder}#${owner}`)
          rows.push({
            folder: t.folder,
            task: t.task ?? '',
            owner,
            state: STATE_TEXT[t.state] ?? t.state,
            since: t.since,
            lastLine: t.lastLine ?? '',
          })
        }
      }
      return { ok: true, rows }
    }
    if (!isOnline(req.folder))
      return { ok: false, error: `目标目录没有打开的 VS Code 窗口：${req.folder}` }
    // 续派（12-12）：给助手自己派出的任务发消息（跑着=插话，停着=唤醒）；
    // origin 带助手目录——窗口侧 tasks.sendByOrigin 按 manifest.origin 校验
    if (req.type === 'cli-send') {
      const ack = await deps.server.deliver(req.folder, (ref) => ({
        type: 'xsend',
        ref,
        folder: req.folder,
        task: req.task,
        text: req.text,
        origin: { folder: af, owner: '' },
      }))
      const ok = ack?.ok === true
      deps.log({ ev: 'gateway_xtask_send', from: af, folder: req.folder, task: req.task, ok })
      return tailOf(ack, req.folder, '30 秒', '续派')
    }
    // 关闭（12-12）：关助手自己派出的跨项目任务——判据在窗口侧
    // tasks.closeByOrigin。deliver 等待放宽：close 要排空摘要，欠账时超 30 秒
    if (req.type === 'cli-close') {
      const make = (ref: number) => ({
        type: 'xclose',
        ref,
        folder: req.folder,
        task: req.task,
        origin: { folder: af, owner: '' },
      })
      const ack = await deps.server.deliver(req.folder, make, 120_000)
      const ok = ack?.ok === true
      deps.log({ ev: 'gateway_xtask_close', from: af, folder: req.folder, task: req.task, ok })
      return tailOf(ack, req.folder, '120 秒', '关闭')
    }
    // dispatch（--write = 执行版任务书，默认只读）
    const brief = briefOf(req.brief, af, req.write === true)
    const ack = await deps.server.deliver(req.folder, (ref) => ({
      type: 'dispatch',
      ref,
      folder: req.folder,
      owner: '',
      brief,
      ...(req.model !== undefined ? { model: req.model } : {}),
      origin: { folder: af, owner: '' },
    }))
    const name = ack !== null && ack.ok === true ? (ack.name ?? '') : undefined
    deps.log({
      ev: 'gateway_xtask_dispatch',
      from: af,
      folder: req.folder,
      task: name ?? null,
      ok: ack !== null && ack.ok === true,
      write: req.write === true,
    })
    if (ack === null) return { ok: false, error: `目标窗口没有响应（等了 30 秒）：${req.folder}` }
    if (!ack.ok) return { ok: false, error: ack.reason ?? '目标窗口拒绝了派发' }
    return { ok: true, ...(name !== undefined ? { name } : {}) }
  }

  /** 窗口上行：目标任务回执。先落盘、立刻 ack（窗口侧 done 的依据是
   *  「网关收到了」），再投助手主任务——助手不在线时待投留着，连回补投 */
  const onXResult = (msg: XtaskResult, reply: (obj: object) => void): void => {
    deps.log({
      ev: 'gateway_xtask_result',
      folder: msg.folder,
      task: msg.task,
      status: msg.status,
      to: msg.origin.folder,
    })
    const all = readPending()
    all.push({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      folder: msg.folder,
      task: msg.task,
      status: msg.status,
      reply: msg.reply,
      origin: msg.origin,
    })
    // 网关日志同步写的传统（syncLogRunTo 的理由）：崩溃窗口里最多丢一条待投
    appendFileSync(deps.pendingFile, `${JSON.stringify(all.at(-1))}\n`)
    reply({ type: 'xtask-ack', ref: msg.ref, ok: true })
    // 投递失败/超时由 onWindow 补投，这里不重试
    void deliverOne(all.at(-1)!)
  }

  return { onCli, onXResult, onWindow }
}

export type Xtask = ReturnType<typeof createXtask>
