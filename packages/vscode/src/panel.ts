import { existsSync, statSync as fsStatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  TaskCloseRequest,
  TaskCloseResponse,
  TaskDispatchRequest,
  TaskDispatchResponse,
  TaskModelsRequest,
  TaskModelsResponse,
  TaskSendListRequest,
  TaskSendListResponse,
  TaskSendRequest,
  TaskSendResponse,
  WakeRequest,
  WakeResponse,
} from '@simple-code/core'
import {
  forwardBlock,
  forwardLine,
  getSession,
  logRun,
  readAssistantFolder,
  resolveNodeBin,
  scopeOf,
} from '@simple-code/core'
import * as vscode from 'vscode'
import { createBridge } from './bridge.ts'
import { editorRef, fileNameFromLabel, globEscape, tabRef } from './editor-ref.ts'
import { checkLarkCli, gatewayPaths, listLarkGroups, readGatewayConfig } from './gateway-control.ts'
import { readPushOn, writePushOn } from './gateway-core.ts'
import { renderHtml } from './html.ts'
import { bestCandidate } from './openfile-resolve.ts'
import type { ActiveEditor, Attendance, ToHost, ToWebview } from './protocol.ts'
import { type RemoteSyncResult, syncRemoteSettings } from './remote.ts'
import { installRobot, readRobotEnabled, robotInstalled, toggleRobot } from './robot.ts'
import type { RobotFolderView } from './robot-feed.ts'
import { createRouter, type Router } from './router.ts'
import { asSavedChoice } from './saved-choice.ts'

/**
 * 侧边栏面板。**这个文件只做接线**——把 vscode 的对象接到 bridge.ts 上。
 * 逻辑全在 bridge.ts 里，那个不 import vscode，能直接测。
 *
 * 所以这里没什么可测的，也就不测（vscode-impl.md §7）。判断标准：这个文件里
 * 每多一个 if，就该问它能不能挪进 bridge.ts。
 */
export class ChatPanel implements vscode.WebviewViewProvider {
  /**
   * 两个 viewType 同一个 provider：VS Code 走 simpleCode.chat（副栏），
   * Cursor 走 simpleCode.chat.cursor（活动栏）——Cursor 拒第三方副栏容器，
   * 双注册互斥靠 package.json 里 view 的 when（见 $comment）。
   * when 互斥保证 resolveWebviewView 只发生在一侧，同一实例安全
   */
  static readonly viewTypes = ['simpleCode.chat', 'simpleCode.chat.cursor'] as const

  private view: vscode.WebviewView | undefined
  /**
   * **路由器挂在 provider 上，不在 view 上。** 面板关了（onDidDispose）只
   * detachAll——各文件夹 bridge 的事件循环、模型选择状态、历史镜像都活着
   * （后台跑着的轮照常落盘），重开面板从镜像续上。真销毁只有扩展停用
   * （extension.ts 的 subscriptions）。
   *
   * 惰性建：resolveWebviewView 第一次被调时才 create——bridge 本身惰性拿
   * session，提前建没有意义还占状态
   */
  private router: Router | undefined
  /** seed 只该发生一次（第一次 resolveWebviewView）。之后的选择 router 自己存 */
  private folderSeeded = false

  /**
   * Remote-SSH（settings.remote.json 方案）：远端会话读独立配置文件。同步
   * **每个面板实例只跑一次**（session 工厂可能每个文件夹各调一遍，隧道
   * 通不通不会变）；失败也不重试——用户重连/开新窗口自然再试
   */
  private remoteSync: Promise<RemoteSyncResult> | undefined
  private remoteCardShown = false

  /** 机器人/网关的刷新钩子（robot.ts、gateway.ts 订阅）：路由层状态变了、
   *  面板显隐变了。多个订阅者（im-gateway.md §5.4：各窗口单开一份 feed），
   *  返回取消函数 */
  private robotChangeSubs = new Set<() => void>()
  /** 跨项目回执的上行口（gateway.ts setXtaskPost 注入）：null = 网关没连上 */
  private xtaskPost:
    | ((x: {
        folder: string
        origin: { folder: string; owner: string }
        task: string
        status: string
        reply: string
      }) => Promise<boolean>)
    | null = null
  /** 本窗口面板最后一次手打发话的时刻。0 = 没发过（im-gateway.md §5.6） */
  onRobotChange(cb: () => void): () => void {
    this.robotChangeSubs.add(cb)
    return () => this.robotChangeSubs.delete(cb)
  }
  private fireRobotChange(): void {
    for (const cb of this.robotChangeSubs) cb()
  }

  /**
   * `state` 是**工作区级**的 Memento（`context.workspaceState`）。选全局还是
   * 工作区的取舍见 bridge.ts 的 `savedModel` 注释——换成 `globalState` 就是
   * 改这一个实参。
   */
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly state: vscode.Memento,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view
    const folder = pickFolder(folderList(), this.state.get(FOLDER_KEY))

    view.webview.options = {
      enableScripts: true,
      // 只允许加载 dist 下的东西。不限制的话整个扩展目录都能被 webview 读到
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    }
    // ****** webview 对同 URI 的资源有缓存**：装机覆盖了 dist/webview.js，
    // URI 不变的话 reload 后读的还是旧 JS——表现为「改了但什么都没变」。
    // 挂上 mtime，内容一变 URI 跟着变，缓存自然失效
    const distUri = (file: string): string => {
      const uri = vscode.Uri.joinPath(this.extensionUri, 'dist', file)
      let v = ''
      try {
        v = `?v=${fsStatSync(uri.fsPath).mtimeMs.toString(36)}`
      } catch {
        /* 文件不存在（打包漏了）时裸 URI，让加载报错可见 */
      }
      return view.webview.asWebviewUri(uri).toString() + v
    }
    // 带内容 hash 的 webview 文件名（build.mjs 写进 webview.current）。文件名变
    // → Cursor 的外链缓存必失效；`?v=` query 它压根忽略，光靠那个不够
    const webviewFile = (() => {
      try {
        return readFileSync(
          vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.current').fsPath,
          'utf8',
        ).trim()
      } catch {
        return 'webview.js'
      }
    })()

    view.webview.html = renderHtml({
      scriptUri: distUri(webviewFile),
      codiconUri: distUri('codicon.css'),
      cspSource: view.webview.cspSource,
    })

    // **post 走 this.view 而不是闭包里的 view**：bridge 活得比单个 view 长，
    // 面板关了再开，post 必须指向新的 view——闭包捕获旧 view 的话新面板
    // 一片死寂，不报错
    // 多根路由（design.md §7）：每文件夹一个 bridge，本类只提供工厂。
    // 初始 folder 上面的 pickFolder 已经算好（含 saved 回落）
    this.router ??= createRouter({
      post: (msg) => void this.view?.webview.postMessage(msg),
      createBridge: (f, post, onTurnEnd) => {
        // 助手目录判定（M3 §5.3，与 assistantRoleFor / robot.ts 同口径）：
        // resolve 归一化防 ~ 展开与尾斜杠差异；每 folder 建一次 bridge 读
        // 一次配置，改助手配置重开面板生效
        const af = readAssistantFolder(join(homedir(), '.simple-code'))
        return createBridge({
          // post 由路由层注入（后台过滤）；这里只接最终出口——view 可能换
          post: (msg) => void post(msg),
          session: async (requestApproval, onTurnStart, onIndexRendered) =>
            getSession(f, {
              requestApproval,
              onTurnStart,
              onIndexRendered,
              ...(await this.remoteGlobalPath()),
            }),
          // 任务 session（task-v3）：同一个库同一个 root，owner 域 +
          // skipLock（同进程对话已持锁，第二个 acquireLock 会撞自己）
          taskSession: async (manifest, requestApproval, onTurnStart, onIndexRendered) =>
            getSession(f, {
              task: scopeOf(manifest),
              skipLock: true,
              requestApproval,
              onTurnStart,
              onIndexRendered,
              ...(await this.remoteGlobalPath()),
            }),
          // 分支模型选择的持久化（2026-09-22 拍板）：键 = 任务目录本身，
          // 目录删除（合并/丢弃）后键成残留垃圾——Memento 小对象，不追着清
          choiceStore: {
            get: (dir) => asSavedChoice(this.state.get(modelKey(dir)) ?? null),
            set: (dir, choice) => void this.state.update(modelKey(dir), choice),
          },
          // 任务级历史摘要开关（2026-11-03，各自独立不联动）：键 = owner，
          // 任务关闭后成残留垃圾——与 choiceStore 同一取舍，Memento 小对象
          summaryStore: {
            get: (owner) => this.state.get<boolean>(`summary.${owner}`) ?? null,
            set: (owner, value) => void this.state.update(`summary.${owner}`, value),
          },
          // 任务级审批值守态（2026-11-04）：同 summaryStore 的 owner 键取舍
          attendanceStore: {
            get: (owner) => this.state.get<Attendance>(`attendance.${owner}`) ?? null,
            set: (owner, mode) => void this.state.update(`attendance.${owner}`, mode),
          },
          // 设置页「飞书推送」（im-gateway.md §5.6）：与网关进程读写同一个
          // state.json 的 push 键；网关没启用（config.json 没有/enabled 不是
          // true）→ null，设置页不显示该项
          gatewayPush: {
            read: () =>
              readGatewayConfig(gatewayPaths().config) === null
                ? null
                : readPushOn(gatewayPaths().state),
            write: (on) => writePushOn(gatewayPaths().state, on),
          },
          // 设置页「飞书推送」分区的 lark-cli 检测（2026-11-18）：路径随
          // gateway_push 带给界面；check 跑 --version + auth status
          gatewayLark: {
            path: () => readGatewayConfig(gatewayPaths().config)?.larkCli ?? null,
            check: async () => {
              const larkCli = readGatewayConfig(gatewayPaths().config)?.larkCli
              if (larkCli === undefined) {
                return { larkCli: '', installed: false, error: '网关配置缺 larkCli' }
              }
              return checkLarkCli(await resolveNodeBin(), larkCli)
            },
          },
          // 设置页「个人助手」分区「加载我的群」（12-07）：user 身份跑
          // chat-list，命令口径与网关侧同一套（listLarkGroups 里对齐）
          assistantChats: async () => {
            const larkCli = readGatewayConfig(gatewayPaths().config)?.larkCli
            if (larkCli === undefined) {
              return {
                chats: [],
                error:
                  '网关配置缺 larkCli——装好 lark-cli 后把绝对路径写进 ~/.simple-code/gateway/config.json',
              }
            }
            return listLarkGroups(await resolveNodeBin(), larkCli)
          },
          // 设置页「桌面机器人」开关（2026-11-18 用户拍板）：转发机器人
          // 插件的 enable/disable 命令，进程操作不进 SC；安装复用 installRobot
          robot: {
            mac: process.platform === 'darwin' && vscode.env.remoteName === undefined,
            installed: () => robotInstalled(),
            read: () => readRobotEnabled(),
            toggle: (on) => toggleRobot(on),
            install: () => installRobot(),
          },
          openExternal: (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
          // 跨项目回执上行（M2）：动态取——gateway.ts 比 bridge 建得晚，
          // 而且面板没连网关时（没启用）永远 null。网关没连上 = false，
          // tasks 侧保持 pending 等重试
          xtaskPost: (x) => (this.xtaskPost !== null ? this.xtaskPost(x) : Promise.resolve(false)),
          // vscode.open 而不是 showTextDocument：后者只收文本文件，vscode.open
          // 对图片/二进制交给对应的编辑器（PNG 会开内置预览，和 view_image 体验闭环）
          // 拼好的 abs 不存在时兜底：模型给的相对路径常是包片段
          // （domain/entity/X.java 真身 src/main/java/.../domain/entity/），
          // basename 收集候选、尾部段连续对齐评分（openfile-resolve.ts）。
          // 相对路径是按「当前激活 folder」拼的（bridge.ts），多根工作区里
          // 文件可能在其他根——同 folder 没中就全工作区再找一次
          // 两类失败都给 information 轻提示而不是静默（2026-11-05 拍板）：
          // 模型给错路径时点击无声无息，用户分不清是功能坏了还是路径错了
          openFile: (abs, line) => {
            // path:line 形态的定位（grep -n / 报错栈）：打开后滚到行。
            // vscode.open 的第三参是 TextDocumentShowOptions，selection
            // 让编辑器滚过去；行号 1-based → Position 0-based
            const open = (p: string) =>
              vscode.commands
                .executeCommand('vscode.open', vscode.Uri.file(p), {
                  ...(line !== undefined
                    ? {
                        selection: new vscode.Range(
                          new vscode.Position(Math.max(0, line - 1), 0),
                          new vscode.Position(Math.max(0, line - 1), 0),
                        ),
                      }
                    : {}),
                })
                // 文件存在但 vscode.open 拒开（权限/特殊文件）：还是得有个响，
                // 只是和「路径不存在」分开说
                .then(undefined, () => vscode.window.showInformationMessage(`打不开：${p}`))
            // 目录（pathlink 2026-12-02 起认尾斜杠目录）：vscode.open 对目录会
            // 弹新窗口，改交系统文件管理器（mac = Finder）——openExternal 的
            // file: Uri 走 OS 默认打开。返回 false = 系统没接住，同「打不开」口径
            if (fsStatSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
              return vscode.env
                .openExternal(vscode.Uri.file(abs))
                .then((ok) =>
                  ok ? undefined : vscode.window.showInformationMessage(`打不开：${abs}`),
                )
            }
            if (existsSync(abs)) {
              return open(abs)
            }
            const folder = dirname(abs)
            const rel = abs.slice(folder.length + 1)
            return vscode.workspace
              .findFiles(
                `**/${basename(rel)}`,
                '**/{node_modules,.git,dist,out,build,target,.simple-code}/**',
                50,
              )
              .then((uris) => {
                const segs = rel.split('/')
                const paths = uris.map((u) => u.fsPath)
                const hit =
                  bestCandidate(
                    segs,
                    paths.filter((p) => p.startsWith(`${folder}/`)),
                  ) ?? bestCandidate(segs, paths)
                return hit ? open(hit) : vscode.window.showInformationMessage(`路径不存在：${abs}`)
              })
          },
          folder: f,
          isAssistant: af !== null && resolve(af) === resolve(f),
          onTurnEnd,
          savedChoice: () =>
            asSavedChoice(this.state.get(modelKey(f)) ?? this.state.get(MODEL_KEY)),
          saveChoice: (choice) => void this.state.update(modelKey(f), choice),
          clearChoice: () => void this.state.update(modelKey(f), undefined),
        })
      },
      folders: () => folderList(),
      saveFolder: (f) => void this.state.update(FOLDER_KEY, f),
      onChange: () => this.fireRobotChange(),
    })

    // 上次选的文件夹可能不是 router 的 pick() 默认值（folders[0]）——
    // 首条 ready 之前把 saved 告诉 router：它 spawn 的第一个 bridge 就
    // 用 saved，不会出现「先连 [0] 再跳 saved」的闪换
    if (folder && !this.folderSeeded) {
      this.folderSeeded = true
      this.router.seed(folder)
    }

    // 热重载监听：router 建好后立刻装一次。原来只在 setFolders（文件夹
    // 增删）里装——正常启动从不增删文件夹，dc07929（9-14）起一个 watcher
    // 都没建过，全局与项目级 settings.json 改动全不生效（2026-10-13 装了
    // settings_change 观测才看出来：touch/写回都零触发）。面板重开会再走
    // 这里，已装过就不重建
    if (this.settingsWatchers.length === 0) this.watchSettings()

    view.webview.onDidReceiveMessage((msg: ToHost) => {
      // 当前文件按钮的初值：webview 的监听在 ready 之前就挂好了，这时推不丢
      if (msg.type === 'ready') this.postActiveEditor()
      // 面板手打发话：通知网关重读（它要即时看到任务变化）
      if (msg.type === 'send' || msg.type === 'task_send') {
        this.fireRobotChange()
      }
      this.router?.handle(msg)
    })
    view.onDidChangeVisibility(() => this.fireRobotChange())

    view.onDidDispose(() => {
      // **只在还是自己的时候才清。** 旧 view 的 dispose 可能在新 view 建好
      // 之后才到，不判断的话会把新的一起关掉
      if (this.view !== view) return
      this.router?.detachAll() // 不 dispose：bridge 与 session 的生命周期见字段注释
      this.view = undefined
      this.fireRobotChange()
    })
  }

  dispose(): void {
    this.router?.dispose()
    for (const w of this.settingsWatchers) w.dispose()
    this.settingsWatchers = []
  }

  /** 底栏「当前文件」按钮（editor-ref.ts）。全窗口一份，不跟文件夹走，所以不过
   *  router。只认 file：diff 左侧（git:）、未保存的 untitled 都没路径可给。
   *  文本编辑器带选区；不是（图片/PDF 预览、notebook，activeTextEditor 为空）
   *  就看活动标签，只带路径。内置图片预览 tab 的 input 是 undefined
   *  （editor-ref.ts 注释的真机事实），只剩 label——像文件名就 findFiles
   *  兜底，唯一命中才给（多根工作区同名不给）。seq 守卫：同步路径先到，
   *  在途的 findFiles 结果作废（它慢一拍） */
  private activeEditorSeq = 0

  postActiveEditor(): void {
    const seq = ++this.activeEditorSeq
    const ed = vscode.window.activeTextEditor
    const doc = ed?.document
    if (ed !== undefined && doc !== undefined && doc.uri.scheme === 'file') {
      this.pushActiveEditor(
        seq,
        editorRef(doc.uri.fsPath, ed.selection, (i) => doc.lineAt(i).text),
      )
      return
    }
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab
    const direct = tabRef(tab?.input)
    if (direct !== null || tab === undefined) {
      this.pushActiveEditor(seq, direct)
      return
    }
    const name = fileNameFromLabel(tab.label)
    if (name === null) {
      this.pushActiveEditor(seq, null)
      return
    }
    // maxResults 2：只需要分辨「0 / 1 / 多个」，多一个都是不给
    void vscode.workspace
      .findFiles(`**/${globEscape(name)}`, undefined, 2)
      .then((uris) =>
        this.pushActiveEditor(
          seq,
          uris.length === 1 && uris[0] !== undefined ? { path: uris[0].fsPath } : null,
        ),
      )
  }

  private pushActiveEditor(seq: number, editor: ActiveEditor | null): void {
    if (seq !== this.activeEditorSeq) return
    const msg: ToWebview = { type: 'active_editor', editor }
    void this.view?.webview.postMessage(msg)
  }

  /** 文件夹增删（onDidChangeWorkspaceFolders）。转发给路由层：
  // 移出的 bridge dispose，active 失效回落 [0] */
  setFolders(): void {
    this.router?.setFolders()
    this.watchSettings()
  }

  /** agent 派任务（task-bridge.ts 转来，task-trunk 规则 11）。面板没开过 =
   *  没有路由也没有会话，派它的 bash 不可能在跑——兜底拒绝 */
  dispatchFromAgent(req: TaskDispatchRequest): Promise<TaskDispatchResponse> {
    return (
      this.router?.dispatchFromAgent(req) ?? Promise.resolve({ ok: false, error: '面板还没打开' })
    )
  }

  /** 跨项目回执上行（M2，gateway.ts 注入）：网关侧没连上时为 null，
   *  bridge 那头收 Promise(false)——manifest.callback 保持 pending 等重试 */
  setXtaskPost(
    post:
      | ((x: {
          folder: string
          origin: { folder: string; owner: string }
          task: string
          status: string
          reply: string
        }) => Promise<boolean>)
      | null,
  ): void {
    this.xtaskPost = post
  }

  /** 窗口与网关（重）连上（gateway.ts onConnect）：各目录 bridge 补发
   *  跨项目任务未送达的回执 */
  resendXResults(): void {
    this.router?.resendXResults()
  }

  /** bin --models（规则 14）：root 所在目录的 taskModels。兜底同 dispatchFromAgent */
  taskModels(req: TaskModelsRequest): Promise<TaskModelsResponse> {
    return this.router?.taskModels(req) ?? Promise.resolve({ ok: false, error: '面板还没打开' })
  }

  /** task_send（loop-interrupt.md 实现项 2）：agent 发消息 / 列任务。兜底同上 */
  taskSend(req: TaskSendRequest): TaskSendResponse {
    return this.router?.taskSend(req) ?? { ok: false, error: '面板还没打开' }
  }
  taskSendList(req: TaskSendListRequest): TaskSendListResponse {
    return this.router?.taskSendList(req) ?? { ok: false, error: '面板还没打开' }
  }

  /** task_send --close（2026-12-11 拍板）：派单方关
   *  自己派出的任务。close 异步（排空摘要，欠账时可能几十秒），CLI 侧超时
   *  已放宽——这里如实透传，等完成再回 */
  taskClose(req: TaskCloseRequest): Promise<TaskCloseResponse> {
    return this.router?.taskClose(req) ?? Promise.resolve({ ok: false, error: '面板还没打开' })
  }

  /** 跨项目续派（12-12 拍板）：网关 xsend 转来。folder 定 bridge，判据在
   *  任务中心（manifest.origin）。返回 null = 已入队/开轮 */
  taskSendByOrigin(
    folder: string,
    task: string,
    text: string,
    originFolder: string,
  ): string | null {
    // 不能写 `?? '面板还没打开'`：成功时返回 null 会被 ?? 换成错误文案
    // （gatewaySend 同坑，真机验收 15:00 抓到过）
    if (this.router === undefined) return '面板还没打开'
    return this.router.taskSendByOrigin(folder, task, text, originFolder)
  }

  /** 跨项目关闭（12-12 拍板）：close 异步要排空摘要——如实等完成再回 */
  taskCloseByOrigin(folder: string, task: string, originFolder: string): Promise<string | null> {
    return (
      this.router?.taskCloseByOrigin(folder, task, originFolder) ?? Promise.resolve('面板还没打开')
    )
  }

  /** $SIMPLE_CODE_WAKE 闹钟：注册到 router 的闹钟中心。兜底同上 */
  wake(req: WakeRequest): WakeResponse {
    return this.router?.wake(req) ?? { ok: false, error: '面板还没打开' }
  }

  // ── 桌面机器人（robot.ts）：面板没打开过 = 没有路由，也就没有任何事可提醒 ──
  robotFolders(): RobotFolderView[] {
    return this.router?.robotFolders() ?? []
  }
  robotShowing(): { folder: string; task: string | null } {
    return this.router?.showing() ?? { folder: '', task: null }
  }
  panelVisible(): boolean {
    return this.view?.visible ?? false
  }
  robotAllow(toolCallId: string): boolean {
    return this.router?.allow(toolCallId) ?? false
  }
  robotDeny(toolCallId: string, reason?: string): boolean {
    return this.router?.deny(toolCallId, reason) ?? false
  }
  /** 网关送话进来（im-gateway.md §5.4 send）：null = 已入队/开轮 */
  gatewaySend(folder: string, owner: string, text: string): string | null {
    // 不能写 `?? '面板还没打开'`：bridge 成功时返回 null，?? 会把 null 也
    // 换成错误文案——消息送达了手机却收到「没送达」（真机验收 15:00 抓到）
    if (this.router === undefined) return '面板还没打开'
    return this.router.gatewaySend(folder, owner, text)
  }
  /** 网关急停（§5.4 stop） */
  gatewayStop(folder: string, owner: string): boolean {
    return this.router?.gatewayStop(folder, owner) ?? false
  }
  robotFocus(folder: string, task: string | null): void {
    this.router?.focus(folder, task)
  }

  /** settings.json 热重载的监听端：全局一份 + 每个工作区文件夹一份。
   * 变更 → 各活 bridge requestReload（跑着就约到轮结束，空闲直接关——
   * 惰性重建时 loadConfig 重读）。生命周期跟 panel（subscriptions 里），
   * 文件夹增删时 setFolders 顺带重建这份集合 */
  private settingsWatchers: vscode.FileSystemWatcher[] = []

  /**
   * Remote-SSH 的配置前置（settings.remote.json 方案）：远端会话把
   * globalPath 指到独立的 settings.remote.json，建会话前先从本机代理同步
   * 一次。本地会话零变化（返回空对象）。同步失败不拦会话——远端已有旧
   * 文件就用旧的，没有才会在建会话时炸（那时指引卡已经弹过）。失败只弹
   * 一次卡：同一实例里每个文件夹的工厂都会走到这，隧道通不通不会变
   */
  private async remoteGlobalPath(): Promise<{ globalPath?: string; remote?: boolean }> {
    if (vscode.env.remoteName === undefined) return {}
    this.remoteSync ??= syncRemoteSettings()
    const result = await this.remoteSync
    // 失败不缓存：一次失败后被 ??= 钉死，隧道修好了（弹窗自动添加/手动
    // 补 Host 块）同一个窗口里也永远不重试，只能整窗 reload——实测用户
    // 卡在这。成功的缓存照旧（多文件夹的工厂都走这，省重复拉取）
    if (!result.ok) this.remoteSync = undefined
    if (!result.ok && !this.remoteCardShown) {
      this.remoteCardShown = true
      // 主机名从工作区 authority 拿（ssh-remote+<host>）——跟伴生扩展
      // offerForward 同一来源。刚连上远端还没开文件夹时拿不到 authority，
      // 用 SSH_CONNECTION 第三段（远端地址，sshd 注入）兜底——空窗口恰是
      // 「刚连上」最常见的时候，裸行兜底等于没兜（用户没法直接用）
      const authority = vscode.workspace.workspaceFolders?.[0]?.uri.authority ?? ''
      let host = authority.startsWith('ssh-remote+') ? authority.slice('ssh-remote+'.length) : ''
      if (!host) {
        const conn = process.env.SSH_CONNECTION?.split(/\s+/)
        if (conn && conn.length >= 3) host = conn[2] ?? ''
      }
      const block = host ? forwardBlock(host) : `${forwardLine()}\n`
      void vscode.window
        .showInformationMessage(
          'SimpleCode：连不上本机代理（127.0.0.1:15432），配置沿用远端已有的旧文件。' +
            '把复制的配置块粘到本机 ~/.ssh/config 末尾，断开远端连接重连即建隧道。',
          '复制隧道配置块',
        )
        .then((choice) => {
          if (choice === '复制隧道配置块') void vscode.env.clipboard.writeText(block)
        })
    }
    return { globalPath: result.path, remote: true }
  }
  private watchSettings(): void {
    for (const w of this.settingsWatchers) w.dispose()
    this.settingsWatchers = []
    if (!this.router) return
    // 观测：watcher 触发即记一行，与有没有活 session 无关——session_close
    // source=reload 只在活 session 上才有，切目录频繁时验证不了 watcher
    // 到底触发没有（2026-10-13 三次 touch 均被 detach 抢先）
    const reload = (uri: vscode.Uri): void => {
      logRun({ ev: 'settings_change', path: uri.fsPath })
      this.router?.requestReloadAll()
    }
    const wire = (w: vscode.FileSystemWatcher): void => {
      w.onDidChange(reload)
      w.onDidCreate(reload) // 保存常是 rename（临时文件替换），create/delete 也算
      w.onDidDelete(reload)
      this.settingsWatchers.push(w)
    }
    // Remote-SSH：全局配置实际是 settings.remote.json（本文件扩展全权
    // 拥有，同步时原子替换）——监听它；本地仍监听 settings.json
    const globalName =
      vscode.env.remoteName === undefined ? 'settings.json' : 'settings.remote.json'
    // 工作区外的文件必须用 RelativePattern(Uri, 文件名)（非递归监听）：字符串
    // glob 只匹配已打开的工作区文件夹，工作区外的事件一律不报（@types/vscode
    // createFileSystemWatcher 文档原文）。9-14 起用的是字符串，全局配置热重载
    // 从没触发过——runlog 里 session_close source=reload 为 0，直到 2026-10-12
    // 改 opus cacheTtl 后请求迟迟不带才发现
    const globalDir = vscode.Uri.file(join(homedir(), '.simple-code'))
    wire(
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(globalDir, globalName)),
    )
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      wire(
        vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(f, '.simple-code/settings.json'),
        ),
      )
    }
  }
}

const MODEL_KEY = 'simpleCode.model'
/** 模型选择按目录分键（2026-09-12）。全局一份时多根互踩：A 目录选的
 * 模型存全局，B 目录 reload 后恢复成 A 的选择——「没选过它但它在回答」
 * 的根因。旧全局键只做一次性兜底读取，新选择永远写分键 */
const modelKey = (folder: string) => `simpleCode.model:${folder}`
/** 多根工作区的上次选择（design.md §7）。失效（被移出工作区）时 pickFolder 回落 [0] */
const FOLDER_KEY = 'simpleCode.folder'

/**
 * Memento 里读回来的东西形状对不上就当没有。`as` 强转会把脏数据带进 core。
 *
 * effort 单独校验成枚举而不是「是字符串就收」：档位是要往请求体里塞的，
 * 塞个乱七八糟的值进去是服务端 400，而且从错误信息里看不出是 storage 脏了
 */
/** workspaceFolders 全列表。路径去尾斜杠：`/a/b` 和 `/a/b/` 会被当成两个
 * 文件夹各建一份记忆。空工作区
 * 时给 home 兜底——core 需要一个真实目录放 .simple-code/，路由层从此
 * 不用管「没有文件夹」这个分支（单根语义） */
function folderList(): string[] {
  const list = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath.replace(/\/+$/, ''))
  if (list && list.length > 0) return list
  // 空窗口不兜 ~（2026-11-04 拍板，v2 §2.2 ~ 工作区禁令）：home 当
  // 工作区会让「项目内」豁免罩住整个用户目录。router 对空列表天然健壮
  // （不 spawn、消息静默无操作），webview 显示「打开文件夹」引导
  return []
}

/** 上次选的还在列表里就用它，否则 `[0]`（首次打开 / 上次被移出工作区）。
 * VS Code 的文件夹顺序可以拖动，`[0]` 会变——所以 saved 必须校验存在性
 * 而不是信它 */
function pickFolder(folders: string[], saved: unknown): string {
  return typeof saved === 'string' && folders.includes(saved) ? saved : (folders[0] ?? '')
}
