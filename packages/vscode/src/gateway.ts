import { join } from 'node:path'
import { logRun, resolveNodeBin } from '@simple-code/core'
import * as vscode from 'vscode'
import {
  gatewayPaths,
  launchGateway,
  plan,
  readGatewayConfig,
  readGatewayRunning,
} from './gateway-control.ts'
import { type FromGateway, parseFromGateway, type XtaskOrigin } from './gateway-protocol.ts'
import type { ChatPanel } from './panel.ts'
import { startLineClient } from './robot-client.ts'
import { createRobotFeed } from './robot-feed.ts'

/**
 * 通讯网关的窗口侧接线（im-gateway.md §5）：拉起网关进程（§5.3）、连上发
 * status、处理网关下发的 send/stop/allow/deny。逻辑在 gateway-control.ts
 * （拉起判断）、gateway-protocol.ts（协议）、robot-feed.ts（状态生成——
 * 网关单独一份 feed，consumed 与 robot 各自独立，§5.4），这里只接线。
 */

export async function startGateway(
  panel: ChatPanel,
  opts: { version: string; extensionPath: string },
): Promise<vscode.Disposable> {
  // Remote-SSH：SC 跑在远端，够不到本机的飞书网关（同 robot.ts）
  if (process.platform !== 'darwin' || vscode.env.remoteName !== undefined)
    return { dispose: () => {} }
  const paths = gatewayPaths()
  const config = readGatewayConfig(paths.config)
  if (config === null) return { dispose: () => {} }

  const running = readGatewayRunning(paths.pid)
  const step = plan(config, running, opts.version)
  if (step !== 'none') {
    if (step === 'replace' && running !== null) {
      try {
        process.kill(running.pid, 'SIGTERM')
      } catch {
        // 已经死了：直接拉新的
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
    const nodeBin = await resolveNodeBin()
    launchGateway(nodeBin, join(opts.extensionPath, 'dist', 'gateway.js'), opts.version, (msg) =>
      logRun({ ev: 'gateway_launch_failed', error: msg }),
    )
  }

  const feed = createRobotFeed({ doneTextChars: 4000, reportSeenOnce: true })
  const client = startLineClient<FromGateway>({
    sockPath: paths.sock,
    hello: () => ({
      type: 'hello',
      protocol: 1,
      pid: process.pid,
      version: opts.version,
      windowName: vscode.workspace.name ?? 'VS Code',
    }),
    parse: parseFromGateway,
    evName: { connect: 'gateway_connect', disconnect: 'gateway_disconnect' },
    // 窗口与网关连上（含断线重连）：补发跨项目任务未送达的回执
    // （M2 §3.3：ack 没到的 manifest.callback 还 pending）
    onConnect: () => panel.resendXResults(),
    log: (ev) => logRun(ev),
    onMessage: (msg, reply) => {
      if (msg.type === 'allow') {
        const ok = panel.robotAllow(msg.key)
        logRun({ ev: 'gateway_allow', toolCallId: msg.key, ok })
        reply({ type: 'ack', ref: msg.ref, ok, ...(ok ? {} : { reason: '卡已处理' }) })
      } else if (msg.type === 'deny') {
        const ok = panel.robotDeny(msg.key, msg.reason)
        logRun({ ev: 'gateway_deny', toolCallId: msg.key, ok })
        reply({ type: 'ack', ref: msg.ref, ok, ...(ok ? {} : { reason: '卡已处理' }) })
      } else if (msg.type === 'send') {
        const error = panel.gatewaySend(msg.folder, msg.owner, msg.text)
        logRun({ ev: 'gateway_send', folder: msg.folder, owner: msg.owner, ok: error === null })
        reply({
          type: 'ack',
          ref: msg.ref,
          ok: error === null,
          ...(error === null ? {} : { reason: error }),
        })
      } else if (msg.type === 'dispatch') {
        // M2 跨项目派发：转成 task-bridge 同一条路（panel.dispatchFromAgent →
        // root 所在目录的 bridge），owner=''（回执走 origin 分流，不落本地信箱）
        void panel
          .dispatchFromAgent({
            root: msg.folder,
            brief: msg.brief,
            owner: '',
            ...(msg.model !== undefined ? { model: msg.model } : {}),
            origin: msg.origin.folder,
          })
          .then((r) => {
            logRun({ ev: 'gateway_dispatch', folder: msg.folder, ok: r.ok })
            reply({
              type: 'ack',
              ref: msg.ref,
              ok: r.ok,
              ...(r.ok ? { name: r.name } : { reason: r.error }),
            })
          })
      } else if (msg.type === 'xtask-ack') {
        xAcks.get(msg.ref)?.(msg.ok)
      } else if (msg.type === 'xsend') {
        // 跨项目续派（12-12）：助手经网关给自己派出的任务发消息——
        // manifest.origin 校验在任务中心（tasks.sendByOrigin）
        const error = panel.taskSendByOrigin(msg.folder, msg.task, msg.text, msg.origin.folder)
        logRun({ ev: 'gateway_xsend', folder: msg.folder, task: msg.task, ok: error === null })
        reply({
          type: 'ack',
          ref: msg.ref,
          ok: error === null,
          ...(error === null ? {} : { reason: error }),
        })
      } else if (msg.type === 'xclose') {
        // 跨项目关闭（12-12）：判据在 tasks.closeByOrigin；close 异步要排空
        // 摘要，网关侧 deliver 已放宽等待——这里如实等完成再 ack
        void panel.taskCloseByOrigin(msg.folder, msg.task, msg.origin.folder).then((error) => {
          logRun({ ev: 'gateway_xclose', folder: msg.folder, task: msg.task, ok: error === null })
          reply({
            type: 'ack',
            ref: msg.ref,
            ok: error === null,
            ...(error === null ? {} : { reason: error ?? '关闭失败' }),
          })
        })
      } else {
        const ok = panel.gatewayStop(msg.folder, msg.owner)
        logRun({ ev: 'gateway_stop', folder: msg.folder, owner: msg.owner, ok })
        reply({ type: 'ack', ref: msg.ref, ok, ...(ok ? {} : { reason: '没有在跑的轮' }) })
      }
    },
  })

  // ── 跨项目回执上行（M2 §3.3）：tasks 侧经 panel 注入的 postXResult ──
  // 串行链：startLineClient.send 只留最新一份（status 的语义），并行发两条
  // result 会互相覆盖——排队逐条等 ack（10s 超时=网关没收到，交还 tasks 重试）
  let xSeq = 0
  const xAcks = new Map<number, (ok: boolean) => void>()
  let xChain: Promise<unknown> = Promise.resolve()
  const postXResult = (x: {
    folder: string
    origin: XtaskOrigin
    task: string
    status: string
    reply: string
  }): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      const ref = ++xSeq
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          xAcks.delete(ref)
          resolve(false)
        }, 10_000)
        xAcks.set(ref, (ok) => {
          clearTimeout(timer)
          xAcks.delete(ref)
          resolve(ok)
        })
        client.send({ type: 'xtask-result', ref, ...x })
      })
    }
    const p = xChain.then(run, run)
    xChain = p.then(
      () => undefined,
      () => undefined,
    )
    return p
  }

  panel.setXtaskPost(postXResult)

  const refresh = (): void => {
    const showing = panel.robotShowing()
    client.send({
      ...feed.build(panel.robotFolders(), {
        focused: vscode.window.state.focused,
        panelVisible: panel.panelVisible(),
        folder: showing.folder,
        task: showing.task,
      }),
      showing,
      focused: vscode.window.state.focused,
    })
  }

  const unsub = panel.onRobotChange(refresh)
  const sub = vscode.window.onDidChangeWindowState(refresh)
  refresh()
  return {
    dispose: () => {
      unsub()
      sub.dispose()
      client.dispose()
    },
  }
}
