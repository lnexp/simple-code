/**
 * 窗口 ↔ 网关协议（docs/proposals/im-gateway.md §5.4）：robot 协议 v1 加
 * deny/send/stop 三条下发。两端共用这份类型与解析——窗口侧（gateway.ts）
 * 生成 status、消费 FromGateway；网关进程（gateway-main.ts 起）反向。
 *
 * 连接：unix socket，一行一条 JSON，上限 64KB（同 robot §4.1）。
 * 只认字段齐全的消息，类型不对的整行丢弃——对端是本机进程，但别让一条
 * 坏消息抛进任何一侧的事件循环。
 */

import type { CliXRequest } from '@simple-code/core/src/session/task-endpoint.ts'
import type { RobotItem, RobotTask } from './robot-feed.ts'

/** 窗口 → 网关的整份状态（同 robot 的 status；网关多要的字段见 im-gateway.md §5.4） */
export type GatewayStatus = {
  type: 'status'
  items: RobotItem[]
  tasks: RobotTask[]
  /** 本窗口面板当前显示的目录与任务。默认目标 = 最后有焦点窗口的它（§5.5） */
  showing: { folder: string; task: string | null }
  /** 本窗口此刻有没有焦点。焦点变化时窗口会重推 status */
  focused: boolean
}

/** 跨项目回执的目标（personal-assistant-m2.md）：助手目录 + 主任务（owner=''） */
export type XtaskOrigin = { folder: string; owner: string }

/** 窗口 → 网关的任务回执上行（M2 §3.3）：manifest 有 origin 的任务结束
 *  发它，网关回 xtask-ack（落盘即回——窗口侧 done 的依据是「网关收到了」） */
export type XtaskResult = {
  type: 'xtask-result'
  ref: number
  folder: string
  task: string
  status: string
  reply: string
  origin: XtaskOrigin
}

/** 网关 → 窗口的下发（前两种同 robot；dispatch/xtask-ack 为 M2 新增；
 *  xsend/xclose 为 12-12 续派/关闭新增——origin = 助手目录，窗口侧按它校验） */
export type FromGateway =
  | { type: 'allow'; ref: number; key: string }
  | { type: 'deny'; ref: number; key: string; reason?: string }
  | { type: 'send'; ref: number; folder: string; owner: string; text: string }
  | { type: 'stop'; ref: number; folder: string; owner: string }
  | {
      type: 'dispatch'
      ref: number
      folder: string
      owner: string
      brief: string
      model?: string
      origin: XtaskOrigin
    }
  | {
      type: 'xsend'
      ref: number
      folder: string
      task: string
      text: string
      origin: XtaskOrigin
    }
  | { type: 'xclose'; ref: number; folder: string; task: string; origin: XtaskOrigin }
  | { type: 'xtask-ack'; ref: number; ok: boolean }

/** 窗口处理完任何一条网关消息后沿同连接回的话（name = dispatch 派成的任务名） */
export type Ack = { type: 'ack'; ref: number; ok: boolean; reason?: string; name?: string }

/** 网关进程发来的 hello（窗口侧用不到，网关侧解析见 gateway-serve.ts） */
export type WindowHello = {
  type: 'hello'
  protocol: number
  pid: number
  version: string
}

const isStr = (v: unknown): v is string => typeof v === 'string'

export function parseFromGateway(line: string): FromGateway | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (m.type === 'allow' && typeof m.ref === 'number' && isStr(m.key))
    return { type: 'allow', ref: m.ref, key: m.key }
  if (
    m.type === 'deny' &&
    typeof m.ref === 'number' &&
    isStr(m.key) &&
    (m.reason === undefined || isStr(m.reason))
  ) {
    const reason = m.reason
    return { type: 'deny', ref: m.ref, key: m.key, ...(reason !== undefined ? { reason } : {}) }
  }
  if (
    m.type === 'send' &&
    typeof m.ref === 'number' &&
    isStr(m.folder) &&
    isStr(m.owner) &&
    isStr(m.text)
  )
    return { type: 'send', ref: m.ref, folder: m.folder, owner: m.owner, text: m.text }
  if (m.type === 'stop' && typeof m.ref === 'number' && isStr(m.folder) && isStr(m.owner))
    return { type: 'stop', ref: m.ref, folder: m.folder, owner: m.owner }
  if (m.type === 'xtask-ack' && typeof m.ref === 'number' && typeof m.ok === 'boolean')
    return { type: 'xtask-ack', ref: m.ref, ok: m.ok }
  if (
    m.type === 'dispatch' &&
    typeof m.ref === 'number' &&
    isStr(m.folder) &&
    isStr(m.owner) &&
    isStr(m.brief) &&
    typeof m.origin === 'object' &&
    m.origin !== null &&
    isStr((m.origin as Record<string, unknown>).folder) &&
    isStr((m.origin as Record<string, unknown>).owner)
  )
    return {
      type: 'dispatch',
      ref: m.ref,
      folder: m.folder,
      owner: m.owner,
      brief: m.brief,
      ...(typeof m.model === 'string' ? { model: m.model } : {}),
      origin: {
        folder: (m.origin as { folder: string }).folder,
        owner: (m.origin as { owner: string }).owner,
      },
    }
  if (
    m.type === 'xsend' &&
    typeof m.ref === 'number' &&
    isStr(m.folder) &&
    isStr(m.task) &&
    isStr(m.text) &&
    typeof m.origin === 'object' &&
    m.origin !== null &&
    isStr((m.origin as Record<string, unknown>).folder) &&
    isStr((m.origin as Record<string, unknown>).owner)
  )
    return {
      type: 'xsend',
      ref: m.ref,
      folder: m.folder,
      task: m.task,
      text: m.text,
      origin: {
        folder: (m.origin as { folder: string }).folder,
        owner: (m.origin as { owner: string }).owner,
      },
    }
  if (
    m.type === 'xclose' &&
    typeof m.ref === 'number' &&
    isStr(m.folder) &&
    isStr(m.task) &&
    typeof m.origin === 'object' &&
    m.origin !== null &&
    isStr((m.origin as Record<string, unknown>).folder) &&
    isStr((m.origin as Record<string, unknown>).owner)
  )
    return {
      type: 'xclose',
      ref: m.ref,
      folder: m.folder,
      task: m.task,
      origin: {
        folder: (m.origin as { folder: string }).folder,
        owner: (m.origin as { owner: string }).owner,
      },
    }
  return null
}

/** 窗口上行 xtask-result（网关侧解析）。字段不齐的整行丢——同文件头原则 */
export function parseXtaskResult(line: string): XtaskResult | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const o = m.origin
  if (
    m.type === 'xtask-result' &&
    typeof m.ref === 'number' &&
    isStr(m.folder) &&
    isStr(m.task) &&
    isStr(m.status) &&
    isStr(m.reply) &&
    typeof o === 'object' &&
    o !== null &&
    isStr((o as Record<string, unknown>).folder) &&
    isStr((o as Record<string, unknown>).owner)
  )
    return {
      type: 'xtask-result',
      ref: m.ref,
      folder: m.folder,
      task: m.task,
      status: m.status,
      reply: m.reply,
      origin: {
        folder: (o as { folder: string }).folder,
        owner: (o as { owner: string }).owner,
      },
    }
  return null
}

/** CLI 直连请求（task-bin --folder / task-send --all，M2 §3.2） */
export function parseCliRequest(line: string): CliXRequest | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (m.type === 'cli-list' && isStr(m.root)) return { type: 'cli-list', root: m.root }
  if (
    m.type === 'cli-dispatch' &&
    isStr(m.root) &&
    isStr(m.folder) &&
    isStr(m.brief) &&
    (m.model === undefined || isStr(m.model)) &&
    (m.write === undefined || m.write === true)
  )
    return {
      type: 'cli-dispatch',
      root: m.root,
      folder: m.folder,
      brief: m.brief,
      ...(typeof m.model === 'string' ? { model: m.model } : {}),
      ...(m.write === true ? { write: true } : {}),
    }
  if (m.type === 'cli-send' && isStr(m.root) && isStr(m.folder) && isStr(m.task) && isStr(m.text))
    return { type: 'cli-send', root: m.root, folder: m.folder, task: m.task, text: m.text }
  if (m.type === 'cli-close' && isStr(m.root) && isStr(m.folder) && isStr(m.task))
    return { type: 'cli-close', root: m.root, folder: m.folder, task: m.task }
  return null
}

export function parseAck(line: string): Ack | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (
    m.type === 'ack' &&
    typeof m.ref === 'number' &&
    typeof m.ok === 'boolean' &&
    (m.reason === undefined || isStr(m.reason))
  )
    return {
      type: 'ack',
      ref: m.ref,
      ok: m.ok,
      ...(m.reason !== undefined ? { reason: m.reason as string } : {}),
      ...(isStr(m.name) ? { name: m.name } : {}),
    }
  return null
}

/** items/tasks 的宽松解析：网关侧不 import 生成端类型也能安全消费 status */
export function parseGatewayStatus(line: string): GatewayStatus | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (m.type !== 'status' || !Array.isArray(m.items) || !Array.isArray(m.tasks)) return null
  const showing = m.showing as { folder?: unknown; task?: unknown } | undefined
  if (showing === undefined || !isStr(showing.folder)) return null
  if (typeof m.focused !== 'boolean' || (showing.task !== null && !isStr(showing.task))) return null
  return {
    type: 'status',
    items: m.items as RobotItem[],
    tasks: m.tasks as RobotTask[],
    showing: { folder: showing.folder, task: (showing.task as string | null) ?? null },
    focused: m.focused,
  }
}

export function parseWindowHello(line: string): WindowHello | null {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (m.type === 'hello' && m.protocol === 1 && typeof m.pid === 'number' && isStr(m.version))
    return { type: 'hello', protocol: 1, pid: m.pid, version: m.version }
  return null
}
