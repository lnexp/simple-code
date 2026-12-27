import { join } from 'node:path'
import {
  ensureDocCopy,
  ensureShims,
  logRun,
  type ShimEntry,
  startCredentialProxy,
} from '@simple-code/core'
import * as vscode from 'vscode'
import { startGateway } from './gateway.ts'
import { watchLoopLag } from './loop-lag.ts'
import { startLspBridge } from './lsp-bridge.ts'
import { ChatPanel } from './panel.ts'
import { installRobot, startRobot } from './robot.ts'
import { startTaskBridge } from './task-bridge.ts'

/**
 * 全部 bin 名（→ dist 里同名 .js）。DOC 例外：只读的文档，不是可执行。
 * LSP（lsp-bridge.ts）：bin POST 到本机桥，桥调宿主现成的
 * execute*Provider——审批侧 "$SIMPLE_CODE_*" 自家 bin 规则 0 天然放行
 * （LSP 只读、固定语义，非 APPLY_PATCH 那种内容决定路径的例外）
 */
const BINS = [
  'WEBFETCH',
  'WEBSEARCH',
  'MCP',
  'APPLY_PATCH',
  'MEMORY',
  'NOTE',
  'SKILL',
  'LSP',
  'IMAGEGEN',
  'TASK',
  'TASK_SEND',
  'WAKE',
] as const

/**
 * 工具变量接线（web-tools §10 的同路注入）：bash 工具经白名单透传给
 * 子进程，模型用法 `"$SIMPLE_CODE_WEBFETCH" <url>`。放 process.env 而
 * 不是塞进 bash 配置——core 不认识扩展路径，环境变量是宿主注入的干净通道。
 *
 * 默认直指 dist 里的 bin（shebang 找系统 node）；shim 写得进
 * （~/.simple-code/bin/，宿主内置 Node 跑，见 core shims.ts 头注释）
 * 就改指 shim——没装 node 的机器工具照用。探测约 150ms，一次性启动成本。
 */
async function wireBins(): Promise<void> {
  const kebab = (name: string) => name.toLowerCase().replaceAll('_', '-')
  const entries: ShimEntry[] = [
    ...BINS.map((name) => ({
      name,
      bin: `sc-${kebab(name)}`,
      script: join(__dirname, `${kebab(name)}.js`),
    })),
    // sc：终端入口（~/.simple-code/bin/sc）+ 父 agent 派子 agent 的一次性
    // CLI（"$SIMPLE_CODE_SC" --root <项目根> -q "任务"，headless 审批恒拒绝）
    { name: 'SC', bin: 'sc', script: join(__dirname, 'sc.js') },
  ]
  let resolved: Record<string, string>
  try {
    resolved = await ensureShims(entries)
  } catch {
    // bin 目录写不进（只读 HOME 之类）——回落直指脚本
    resolved = Object.fromEntries(entries.map(({ name, script }) => [name, script]))
  }
  for (const { name } of entries) {
    process.env[`SIMPLE_CODE_${name}`] = resolved[name]
  }
  // 教程（self.md）：同 CLI 侧 run.ts injectLocalTools，指向 ~/.simple-code/bin
  // 下的拷贝（core ensureDocCopy）；拷不进回落 dist 原件
  const selfDoc = join(__dirname, 'self.md')
  try {
    process.env.SIMPLE_CODE_DOC = ensureDocCopy(selfDoc)
  } catch {
    process.env.SIMPLE_CODE_DOC = selfDoc
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // 激活即记一行带版本的日志：装机/reload 后的仲裁锚点（scripts/verify-install.mjs）。
  // 此前日志里没有任何带版本的事件，reload 是否装上新版只能靠猜
  logRun({ ev: 'ext_activate', version: context.extension.packageJSON.version })
  await wireBins()
  const lspServer = await startLspBridge()
  // 凭据代理（docs/proposals/credential-proxy.md）：url 型 MCP server 的密钥
  // 只在本进程展开，bin 经 127.0.0.1 访问。起不来不挡激活——只影响 url 型
  // server（bin 报无代理），记一行留证
  const proxy = await startCredentialProxy((ev) => logRun(ev)).catch((e: unknown) => {
    logRun({ ev: 'proxy_start_failed', error: e instanceof Error ? e.message : String(e) })
    return undefined
  })

  // 双注册互斥的开关，两个条件取或，任一命中走活动栏兜底：
  // ① 引擎 < 1.106（secondarySidebar 正式可用的下限，主流客户端同款判定）
  // ② Cursor——它拒绝第三方副栏容器的静态注册（reserved for agent UI），
  //   副栏 view 无家可归。只抄 ① 会把副栏视图藏过头：Cursor 报 3.x 恒
  //   判「支持」，但容器照样被拒，两个入口同时消失（4cc6a13 的实测教训）
  // onStartupFinished 保证这条在用户点图标前跑完——不然 when 卡在
  // 错误值上，入口要等第二次刷新
  const [major = 0, minor = 0] = vscode.version.split('.').map(Number)
  const engineTooOld = !(major > 1 || (major === 1 && minor >= 106))
  const noSecondarySidebar = engineTooOld || vscode.env.uriScheme === 'cursor'
  void vscode.commands.executeCommand(
    'setContext',
    'simpleCode.noSecondarySidebar',
    noSecondarySidebar,
  )

  const panel = new ChatPanel(context.extensionUri, context.workspaceState)
  // 派任务桥（task-trunk 规则 11）：bin 经 127.0.0.1 + token 把任务书交给面板
  const taskServer = await startTaskBridge({
    dispatch: (req) => panel.dispatchFromAgent(req),
    models: (req) => panel.taskModels(req),
    send: (req) => Promise.resolve(panel.taskSend(req)),
    sendList: (req) => Promise.resolve(panel.taskSendList(req)),
    close: (req) => panel.taskClose(req),
    wake: (req) => panel.wake(req),
  })
  // 通讯网关（im-gateway.md §5.3）：手机飞书遥控。enabled 默认关——启用 =
  // 用户手改 ~/.simple-code/gateway/config.json。先 await 再进 subscriptions
  // （replace 旧版时最多等 1 秒，避免参数列表里的 await 挡住后面的注册）
  const gateway = await startGateway(panel, {
    version: context.extension.packageJSON.version,
    extensionPath: context.extensionPath,
  })
  context.subscriptions.push(
    // 桥跟着扩展走：停用即关，端口随 env 消失，bin 侧明确报不可达
    { dispose: () => lspServer.close() },
    { dispose: () => taskServer.close() },
    { dispose: () => proxy?.close() },
    watchLoopLag((ev) => logRun(ev)),
    ...ChatPanel.viewTypes.map((viewType) =>
      vscode.window.registerWebviewViewProvider(viewType, panel, {
        // 面板切走再切回来时不重建 webview。没有它，用户点一下别的活动栏图标
        // 再回来就是空白 + 重新初始化，正在跑的对话看起来「消失」了
        webviewOptions: { retainContextWhenHidden: true },
      }),
    ),
    panel,
    // 桌面机器人（desktop-robot.md）：只在本机 macOS 连；面板在哪一侧决定展开命令
    startRobot(panel, {
      version: context.extension.packageJSON.version,
      focusCommand: `${noSecondarySidebar ? 'simpleCode.chat.cursor' : 'simpleCode.chat'}.focus`,
    }),
    vscode.commands.registerCommand('simpleCode.installRobot', installRobot),
    gateway,
    // 多根工作区：文件夹增删时路由层要清失效 bridge / 回落 active（design.md §7）
    vscode.workspace.onDidChangeWorkspaceFolders(() => panel.setFolders()),
    // 底栏「当前文件」按钮：切编辑器、拖选时推给面板。拖选一路连发，防抖 200ms
    // （OpenChamber 同值）
    ...watchActiveEditor(() => panel.postActiveEditor()),
  )
}

function watchActiveEditor(push: () => void): vscode.Disposable[] {
  let timer: ReturnType<typeof setTimeout> | undefined
  const later = (): void => {
    clearTimeout(timer)
    timer = setTimeout(push, 200)
  }
  return [
    vscode.window.onDidChangeActiveTextEditor(later),
    vscode.window.onDidChangeTextEditorSelection(later),
    // 切到图片/PDF/notebook 标签不一定有上面两个事件（activeTextEditor 已经
    // 是空的时候不会再变）；换组时活动标签也跟着变。已知边界：图片 tab 切
    // 图片 tab 不触发这三个事件（切换活动标签不改集合，onDidChangeActiveTab
    // 在 @types/vscode ~1.106 还没有，升类型版本再补）
    vscode.window.tabGroups.onDidChangeTabs(later),
    vscode.window.tabGroups.onDidChangeTabGroups(later),
    { dispose: () => clearTimeout(timer) },
  ]
}

/**
 * **不在 activate 里建 session。** `getSession` 要拿文件锁、开 SQLite，
 * 激活阶段做这些会拖慢编辑器启动，而用户可能根本不打开面板。**打开面板**
 * 时才建（bridge.ts 的 ready → warmUp）——模型选择器要在第一条消息之前就
 * 能用，所以边界从「第一次发消息」挪到了「打开面板」，惰性的理由不受影响。
 *
 * deactivate 这里不做事，清理靠 `context.subscriptions` 里的 `panel`——
 * VS Code 停用扩展时会 dispose 掉 subscriptions 里的每一项。
 *
 * 本来想写「webview 的 onDidDispose 会先触发所以这里不用管」，**但那是推断，
 * 查文档没查到保证**。所以清理挂在 subscriptions 上（这个是文档写明的），
 * 并且让 `bridge.dispose()` 幂等——两条路都触发时 close 两次也不出事。
 */
export function deactivate(): void {}
