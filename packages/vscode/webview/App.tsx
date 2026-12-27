import type { BgProcessInfo, Effort, MemoryStats, ModelRef, SettingsView } from '@simple-code/core'
import {
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type {
  ActiveEditor,
  ApprovalRequest,
  Attendance,
  FolderState,
  GatewayChats,
  GatewayCheck,
  RegionsInfo,
  TaskDraftDefaults,
  TaskState,
  ToWebview,
  TurnQueueView,
} from '../src/protocol.ts'
import { CacheCountdown } from './cache-countdown.tsx'
import { EffortPicker, FolderTabs, ModelPicker, PresetPicker } from './controls.tsx'
import { ContextPanel, compactText } from './ctx-panel.tsx'
import { attachLabel, CurrentFileButton } from './currentFile.tsx'
import {
  composeWithAttachments,
  hasOsFileDrag,
  isExplorerDrag,
  osFileDragPaths,
  parseExplorerPaths,
  toDisplayPath,
} from './dropPaths.ts'
import {
  type Block,
  type ChatItem,
  type ChatView,
  emptyView,
  finishTurn,
  fmtMs,
  fmtTok,
  groupItems,
  type ImageRef,
  patchFooter,
  reduce,
  type SingleItem,
  splitTurns,
} from './events.ts'
import { nextPinned } from './follow.ts'
import { MessageFooter } from './footer.tsx'
import { renderMarkdown, splitOpenFence } from './markdown.ts'
import { MemoryPanel } from './memory-panel.tsx'
import { Menu } from './menu.tsx'
import { findPathTokens } from './pathlink.ts'
import { composeWithReviews, type ReviewEntry } from './review.ts'
import { ReviewChips } from './review-chips.tsx'
import { ReviewLayer, type ReviewTool } from './review-ui.tsx'
import { SettingsPage } from './settings.tsx'
import type { RobotState } from './settings-shared.tsx'
import { groupTurns } from './steps.ts'
import { draftChoice, draftControls, NEW_DRAFT, pickModel, type TaskDraft } from './task-draft.ts'
import { useThrottledText } from './throttle.ts'
import { MTurnView } from './timeline.tsx'
import { TurnQueueBar } from './turn-queue-bar.tsx'
import { post } from './vscode.ts'

/**
 * 底栏控件的全部状态。**收成一个对象，不是五个 useState**——它们总是同一条
 * `state` 消息一起到，拆开就多了五个「漏更新一个」的机会，而漏了的现象是
 * 界面某一处停在旧值，不报错
 */
type Controls = Pick<
  Extract<ToWebview, { type: 'state' }>,
  | 'current'
  | 'models'
  | 'effort'
  | 'effortOverridden'
  | 'preset'
  | 'presets'
  | 'imagesEnabled'
  | 'attendance'
  | 'summaryInContext'
  | 'contextWindow'
  | 'cacheTtlMs'
>

const noControls: Controls = {
  current: null,
  models: [],
  effort: null,
  effortOverridden: false,
  presets: [],
  imagesEnabled: false,
  attendance: 'attended' as const,
  summaryInContext: true,
  contextWindow: 0,
  cacheTtlMs: 0,
}

type PageState = {
  cursor: number | null
  more: boolean
  loading: boolean
  epoch?: number
}

const freshPage = (epoch?: number): PageState => ({
  cursor: null,
  more: true,
  loading: false,
  ...(epoch === undefined ? {} : { epoch }),
})

/** 分页回包与当前等待态是否对齐：丢弃重推基线前的旧页与并发双链的后到副本
 *  （2026-11-12 真项目：task_open 重推 task_hydrate 把 loading 清回 false，
 *  与此前刚发出的 task_fetchHistory 形成双链乒乓，每页 prepend 两遍） */
const acceptsPage = (cur: PageState, msg: { epoch?: number; from?: number | null }): boolean => {
  if (msg.epoch !== undefined && msg.epoch !== cur.epoch) return false
  if (msg.from !== undefined && (!cur.loading || !cur.more || msg.from !== cur.cursor)) return false
  return true
}

export function App() {
  const [view, setView] = useState<ChatView>(emptyView)
  const [running, setRunning] = useState(false)
  /**
   * 点开的原图（data URL）。null = 没开。缩略图（user 行 / tool 行 /
   * composer 附件）都是 <img data-zoom>，点击走根级委托把 src 提上来
   */
  const [zoom, setZoom] = useState<string | null>(null)
  const [controls, setControls] = useState<Controls>(noControls)
  const [fatal, setFatal] = useState<string | null>(null)
  /** 底栏「当前文件」按钮的数据：宿主推的活动编辑器（全窗口一份，不跟分支/文件夹） */
  const [activeEditor, setActiveEditor] = useState<ActiveEditor | null>(null)
  /** 上下文分析面板（点底栏「上下文 X」）。数据按需拉取，不进 ChatView */
  const [ctxOpen, setCtxOpen] = useState(false)
  const [memOpen, setMemOpen] = useState(false)
  const [memStats, setMemStats] = useState<MemoryStats | null>(null)
  const [memError, setMemError] = useState<string | null>(null)
  const [ctxPending, setCtxPending] = useState(false)
  const [regions, setRegions] = useState<RegionsInfo | null>(null)
  /** 手动压缩（面板按钮）。带 task：结果只在它自己那个分支的面板上显示 */
  const [compact, setCompact] = useState<{
    task: string | null
    busy: boolean
    text: string | null
  }>({
    task: null,
    busy: false,
    text: null,
  })
  /** 挂起中的审批（approval_request 到、approval_closed 消）多问并发时
   * 会有多条——每条一个 id，答复按钮各自对应 */
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([])
  /** 回复批阅（docs/proposals/review-selection.md）：Log 里选区表态进来，
   *  Composer 显示/发送/清空。与附件同生命周期：不持久化、切任务不清 */
  const [reviews, setReviews] = useState<ReviewEntry[]>([])
  /** 批阅工具条/回复框。null = 关——关闭走条件渲染，不用 hidden 属性
   *  （2026-12-04 原型 [hidden] 被 display:flex 压住关不掉的事故） */
  const [reviewTool, setReviewTool] = useState<ReviewTool | null>(null)
  /** 设置页（2026-11-17）：齿轮开/关。缺配置时的首开表单不算「开」——
   *  它是面板的主内容，不是从齿轮进来的页面 */
  const [settingsPage, setSettingsPage] = useState(false)
  /** 设置页数据（settings_view 推来）。null = 还没到（齿轮点了在拉） */
  const [settings, setSettings] = useState<SettingsView | null>(null)
  /** 飞书推送开关（gateway_push 推来，随 settings_view 到）。null = 网关没启用 */
  const [gatewayPush, setGatewayPush] = useState<boolean | null>(null)
  /** lark-cli 检测（飞书推送分区）：路径随 gateway_push 到，结果等检测按钮 */
  const [larkCli, setLarkCli] = useState<string | null>(null)
  const [larkCheck, setLarkCheck] = useState<GatewayCheck | null>(null)
  const [larkBusy, setLarkBusy] = useState(false)
  /** 个人助手分区「加载我的群」：结果等按钮；busy 由发消息置位、回执复位 */
  const [chats, setChats] = useState<GatewayChats | null>(null)
  const [chatsBusy, setChatsBusy] = useState(false)
  /** 桌面机器人开关（robot_state 推来）。null = 非 mac，分区不显示 */
  const [robot, setRobot] = useState<RobotState>(null)
  // 消息 handler 是空依赖（folderRef 同款理由）：在里面读 settings 拿到的
  // 是首渲染的 null，用 ref 镜像「上一份视图是不是缺配置」
  const settingsMissingRef = useRef(false)
  /** settings_write 的回执：nonce 每次写回 +1，0 = 还没写过 */
  const [settingsResult, setSettingsResult] = useState({
    nonce: 0,
    ok: false,
    error: null as string | null,
  })
  /** 一次写回在途：表单按钮期间禁用，防双击双写 */
  const [settingsBusy, setSettingsBusy] = useState(false)

  // settings 消息的两个分支（handler 是空依赖闭包，这些函数只用稳定的
  // setState 与 ref，首渲染的版本被闭包拿到也安全）
  const applySettingsView = (view: SettingsView): void => {
    // 缺配置的推送/齿轮的应答都走这条。missing 翻真时清 fatal——
    // 首开表单上还挂着红框的话，新手会以为保存也会失败
    setSettings(view)
    settingsMissingRef.current = view.missing
    if (view.missing) setFatal(null)
  }
  const applySettingsResult = (msg: Extract<ToWebview, { type: 'settings_result' }>): void => {
    setSettingsBusy(false)
    setSettingsResult((r) => ({
      nonce: r.nonce + 1,
      ok: msg.ok,
      error: msg.ok ? null : (msg.error ?? '写回失败'),
    }))
    if (!msg.ok || msg.view === undefined) return
    const view = msg.view
    const wasMissing = settingsMissingRef.current
    setSettings(view)
    settingsMissingRef.current = view.missing
    // 首开保存成功：进对话，留一条 notice 说明下一步（proto 行为）
    if (wasMissing && !view.missing)
      setView((v) => ({
        ...v,
        items: [
          ...v.items,
          {
            kind: 'notice',
            text: `已写入 ${view.path}（权限 600），模型配好了，直接说需求即可。`,
          },
        ],
      }))
  }

  /** 审批答复。useCallback 固定引用——ToolRow 的 memo 靠它跳过重渲 */
  const onApprovalReply = useCallback(
    (id: number, choice: 'allow' | 'always' | 'deny', folder?: string, feedback?: string) =>
      post({
        type: 'approval_reply',
        id,
        choice,
        ...(folder ? { folder } : {}),
        ...(feedback ? { feedback } : {}),
      }),
    [],
  )
  /** 工作区根（state 消息每次都带）。拖拽路径相对化用它，见 Composer 的 onDrop */
  const [folder, setFolder] = useState('')
  /** 多根工作区的文件夹清单（design.md §7）。length > 1 才渲染顶部下拉 */
  const [folderList, setFolderList] = useState<FolderState[]>([])
  /** folders 消息到过没有：区分「还没 attach」与「空窗口」（见主 return） */
  const foldersSeen = useRef(false)
  /** 后台进程条按目录隔离（用户拍板）。切回时 attach 补推清单，切走即清 */
  const [bgItems, setBgItems] = useState<BgProcessInfo[]>([])
  /** 任务（task-v3）：卡片快照 + 各任务投影，跟 bg 同款目录隔离 */
  const [tasks, setTasks] = useState<TaskState[]>([])
  /** 各任务的投影（webview 端增量 reduce；选中时宿主 task_open 补基线） */
  const [taskViews, setTaskViews] = useState<Record<string, ChatView>>({})
  /** 排队发送（Ctrl+Enter）的快照：宿主全量推，主任务一份 + 各任务按名字。
   *  只来自当前目录的 bridge（router 不放行后台目录的），切目录时 attach 补推 */
  const [turnQueue, setTurnQueue] = useState<{
    main: TurnQueueView
    tasks: Record<string, TurnQueueView>
  }>({ main: { paused: false, items: [] }, tasks: {} })
  /** 选中的任务名。null = 对话视图。切换任务 = 切目录同款体感（2026-09-22
   *  拍板）：整个面板跟着换——对话流、控件区、上下文环、输入目标 */
  const [branch, setBranch] = useState<string | null>(null)
  /** 正在改名编辑的任务（双击任务名进入，Enter 提交 / Esc 或失焦取消） */
  const [renaming, setRenaming] = useState<string | null>(null)
  /** 改名在途：等「旧名消失、新名出现」的快照迁移选中态与任务视图键。
   *  宿主拒绝（撞名走 fatal 提示）时旧名一直在，挂着无害 */
  const renameRef = useRef<{ from: string; to: string } | null>(null)
  /** 输入框的「新任务」状态：+ 按钮进入，这条消息发出即开任务（规则 13，
   *  2026-11-14 改：首行作名称，不再先输名称开空任务）、Esc 取消 */
  const [branchDraft, setBranchDraft] = useState(false)
  /** 新任务状态里先选的模型/档位/审批（任务还没建，先记在这里，随第一条带走） */
  const [draft, setDraft] = useState<TaskDraft>(NEW_DRAFT)
  /** 新任务状态的控件初值（宿主 state.taskDraft：配置默认模型、各模型档位等） */
  const [taskDraft, setTaskDraft] = useState<TaskDraftDefaults | undefined>(undefined)
  /** 各目录最后选中的任务（切走存、切回恢复）。与 view/bg/approvals 的
   *  「不做多目录缓存」不同类：选中是 UI 指针不是内容镜像，没有对账
   *  问题，清它只丢用户意图——派任务自动选中（盯它干活）、切个目录
   *  回来就盯丢了，不对称。只存 webview 生命周期，不落盘（2026-09-24
   *  拍板 B 方案） */
  const lastBranch = useRef<Map<string, string>>(new Map())
  /** 切回后待补基线的任务名：tasks 快照到了、任务还在 → post task_open
   *  （webview 的任务投影不跨目录存活，选中恢复后视图是空的，基线得找
   *  宿主要——和点 chip 同款路径）。任务不在快照里 = 离开期间被关了，
   *  已选的 branch 由 253 行守卫落回主任务 */
  const restoreBranch = useRef<string | null>(null)
  /** 刚派出去的任务名（brief 首行 20 字，与宿主同算法）：tasks 快照里
   *  它出现时自动选中切过去——开任务的下一步就是看它干活 */
  const pendingBranch = useRef<{ name: string; text: string } | null>(null)
  /**
   * 往上拉加载的分页状态。cursor = 下一页游标（null = 还没拉过）；
   * more = 还有更早的（false 就不再触发）；loading 防抖——scroll 事件
   * 一帧能来几十次，没它会对着宿主连发几十条 fetchHistory
   */
  const [history, setHistory] = useState<PageState>(freshPage)
  /** 消息处理在事件回调里（非渲染期），读 state 要走 ref 镜像——
   *  否则拿到的是挂载那次渲染的旧值（finishTurn 漂移翻过这个车） */
  const viewRef = useRef(view)
  viewRef.current = view
  const branchRef = useRef(branch)
  branchRef.current = branch
  /** 任务视图的分页状态（per 任务）：主视图的 history 是全局单份，任务
   *  各翻各的页，切任务互不串。ref 是同步权威（同 folderRef）：onScroll 与
   *  useEffect 或同批 IPC 在重渲染前背靠背触发时，不等下一次渲染即见新值 */
  const [taskHistory, setTaskHistory] = useState<Record<string, PageState>>({})
  const taskHistoryRef = useRef<Record<string, PageState>>({})
  // 桌面机器人判「这条你在面板里看得到、不用提醒」要知道正显示哪个任务
  // （desktop-robot.md §5.1）。切目录时 swapFolder 换 branch，这里跟着报
  useEffect(() => {
    post({ type: 'view_task', task: branch })
  }, [branch])
  const historyRef = useRef<PageState>(freshPage())
  const putHistory = (next: PageState): void => {
    historyRef.current = next
    setHistory(next)
  }
  const putTaskHistory = (name: string, next: PageState): void => {
    taskHistoryRef.current = { ...taskHistoryRef.current, [name]: next }
    setTaskHistory((t) => ({ ...t, [name]: next }))
  }
  /** 当前目录的同步权威。只在 swapFolder 里赋值（消息处理时）——不在
   *  渲染期赋值：attach 的 folders/state/tasks 是同一批连续消息，React
   *  的 flush 排在整批之后，渲染期赋值会让 tasks 的 folder 守卫读到旧
   *  目录、快照被丢——任务条切进来偶发只剩「对话」，再切出去回来才
   *  显示（2026-09-23 真机）。setFolder 只在 swapFolder 旁边调，别绕过 */
  const folderRef = useRef('')
  /**
   * 切换 = 清空重取（用户拍板）：宿主是唯一
   * 真相——bridge.attach 会推 hydrate（镜像基线+带真钟的重放）+ bg 清单
   * + 待处理审批卡。webview 不做多目录缓存：之前的三套桶（view/bg/
   * approvals）和宿主镜像各记各的账，不对账就串台（「N 个操作」双份、
   * 秒表被重放假钟顶掉、进程条凭空消失）。代价是切回瞬间有一屏空白
   * （hydrate 异步到），换来永远单一真相
   */
  const swapFolder = (next: string): void => {
    const prev = folderRef.current
    // 同步先于清空动作：同批后续消息的守卫（tasks/bg/approvals）必须已能
    // 看到新目录，否则 rehydrate 推来的快照会被旧值拦掉
    folderRef.current = next
    if (next === prev) return
    // 切走存档；切回恢复（任务可能在离开期间被关掉——tasks 快照里
    // 不存在就落主任务，253 行 tasks 分支有同款守卫兜着）
    // branch 走 ref：swapFolder 只活在 onMessage 的挂载期闭包里（119 行
    // 注释的坑），直接读 state 拿到的永远是挂载那次渲染的 null
    const cur = branchRef.current
    if (cur !== null) lastBranch.current.set(prev, cur)
    else lastBranch.current.delete(prev)
    const saved = lastBranch.current.get(next) ?? null
    restoreBranch.current = saved
    setView(emptyView())
    putHistory(freshPage())
    setBgItems([])
    setApprovals([])
    setTasks([])
    setTaskViews({})
    taskHistoryRef.current = {}
    setTaskHistory({})
    setBranch(saved)
    setRenaming(null)
    renameRef.current = null
    setBranchDraft(false)
    // 切目录后旧目录的 pendingBranch 不清的话，新目录恰有同名任务会被
    // 误认成「刚派的」自动选中切过去
    pendingBranch.current = null
  }

  /**
   * 上一次收到的 running。**一轮结束的唯一可靠信号是它由 true 回落 false**
   * ——AgentEvent 里那个 `finish` core 从来不产生（events.ts 里有说明）。
   * 用 ref 不用 state：它只用来比较，变化本身不需要触发重渲染
   */
  const wasRunning = useRef(false)
  /**
   * 用户这一轮点过停止没有。**中断原来什么条目都不产生**——core 收到 abort
   * 就返回，bridge 的 finally 只把 running 置 false，界面上一个字都没有。
   * 第三层折叠一收，那一轮看起来就是「问了一句、什么都没发生」。
   *
   * 记在 webview 侧而不是让扩展报：停止请求本来就是从这里发出去的
   * （onStop），来回一趟反而多一处能漂移的状态
   */
  const stopRequested = useRef(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: 空依赖是既定模式——监听只注册一次（lesson webview-empty-deps-closure-stale），需要的最新值走 ref 镜像
  useEffect(() => {
    const onMessage = (e: MessageEvent<ToWebview>) => {
      const msg = e.data
      if (msg.type === 'agent') setView((v) => reduce(v, msg.event, msg.at))
      else if (msg.type === 'hydrate') {
        // 基线整体替换：面板重开、首轮 ready、多根切回（attach 必推）。
        // 之后的增量走带 at 的 agent 事件，重放的 startedAt 是真实起点
        // （事件到达宿主时打的钟），秒表不用继承
        setView({
          ...emptyView(),
          items: msg.items,
          // 当前 step 的起点由宿主镜像给（跑着时重开面板，基线可能停在一步中间）
          stepStart: msg.stepStart ?? msg.items.length,
          // 水位/上一轮用量随镜像一起回（ChatView 的字段不在 items 里）
          contextTokens: msg.contextTokens ?? 0,
          lastTiming: msg.lastTiming ?? null,
          queued: msg.queued ?? [],
          cacheAnchorAt: msg.cacheAnchorAt ?? null,
        })
        putHistory(freshPage(msg.epoch))
      } else if (msg.type === 'historyPage') {
        const cur = historyRef.current
        if (!acceptsPage(cur, msg)) return
        // 更早的一页，prepend。滚回原来的位置由 Log 的 sticky 逻辑处理
        putHistory({
          cursor: msg.next,
          more: msg.next !== null,
          loading: false,
          ...(cur.epoch === undefined ? {} : { epoch: cur.epoch }),
        })
        // prepend 让 items 下标后移，stepStart 跟着加，不然「本步」错位切进历史
        setView((v) => ({
          ...v,
          items: [...msg.items, ...v.items],
          stepStart: v.stepStart + msg.items.length,
        }))
      } else if (msg.type === 'task_historyPage') {
        const cur = taskHistoryRef.current[msg.name] ?? freshPage()
        if (!acceptsPage(cur, msg)) return
        putTaskHistory(msg.name, {
          cursor: msg.next,
          more: msg.next !== null,
          loading: false,
          ...(cur.epoch === undefined ? {} : { epoch: cur.epoch }),
        })
        setTaskViews((v) => ({
          ...v,
          [msg.name]: {
            ...(v[msg.name] ?? emptyView()),
            items: [...msg.items, ...(v[msg.name]?.items ?? [])],
            stepStart: (v[msg.name]?.stepStart ?? 0) + msg.items.length,
          },
        }))
      } else if (msg.type === 'memory_data') {
        setMemStats(msg.stats)
      } else if (msg.type === 'reflect_result') {
        // 受理成功 → 关面板回主视图看任务条；失败 → 理由留在面板里
        if (msg.ok) {
          setMemOpen(false)
          setMemError(null)
        } else setMemError(msg.reason ?? '开反思任务失败')
      } else if (msg.type === 'state') {
        setRunning(msg.running)
        swapFolder(msg.folder)
        setFolder(msg.folder)
        setControls({
          current: msg.current,
          models: msg.models,
          effort: msg.effort,
          effortOverridden: msg.effortOverridden,
          // 条件展开：preset 是可选字段（exactOptionalPropertyTypes）
          ...(msg.preset === undefined ? {} : { preset: msg.preset }),
          presets: msg.presets,
          imagesEnabled: msg.imagesEnabled,
          attendance: msg.attendance,
          summaryInContext: msg.summaryInContext,
          contextWindow: msg.contextWindow,
          cacheTtlMs: msg.cacheTtlMs ?? 0,
        })
        // 倒计时起点的主干通道：getter 值与 webview 从 step_finish 记的
        // 同源（markResponded 先于事件发出），覆盖总是同值或更新，不会回拨
        setView((v) => ({ ...v, cacheAnchorAt: msg.lastResponseAt ?? null }))
        setTaskDraft(msg.taskDraft)
        // 跑完了（正常结束、中断、报错都走这条）——给页脚记时间
        if (wasRunning.current && !msg.running) {
          const stopped = stopRequested.current
          // 模型取**这条消息自带**的 current：handler 的 useEffect 是空依赖，
          // 闭包里的 controls 定格在首渲染（永远 null → 页脚永远吃全局值，
          // 正是这次要修的漂移）。jsdom 接线测试抓到过这个
          setView((v) => finishTurn(v, stopped, msg.current?.model ?? null))
          // 宿主权威页脚：同一条 state 里 footer 晚于 finishTurn 覆盖——
          // turnStartedAt 因面板重开丢失时，finishTurn 出不了耗时，靠它补
          const f = msg.footer
          if (f) setView((v) => patchFooter(v, f))
        }
        // 新一轮开始时清零：这一轮的停止请求不能算到下一轮头上
        if (!wasRunning.current && msg.running) stopRequested.current = false
        wasRunning.current = msg.running
      } else if (msg.type === 'folders') {
        foldersSeen.current = true
        // 切换意图已表达：active 顶栏要跟随。之前只更新列表、不更新
        // folder state，切过去顶栏还挂着旧的文件夹名，[1] 以为没切换
        setFolderList(msg.folders)
        swapFolder(msg.active)
        setFolder(msg.active)
      } else if (msg.type === 'active_editor') setActiveEditor(msg.editor)
      else if (msg.type === 'approval_request') {
        // 只显示当前目录的卡（用户拍板：彻底隔离）。后台目录的卡等用户
        // 切过去时 attach 重推——它 5 分钟超时 deny 是隔离语义的一部分
        if (msg.folder === folderRef.current) setApprovals((a) => [...a, msg])
      } else if (msg.type === 'approval_closed')
        // 关卡按 (folder, id)：后台文件夹的卡带 folder，active 的不带。
        // 两个 bridge 的 id 序列各自从 1 起，只看 id 会关错
        setApprovals((a) => a.filter((x) => x.id !== msg.id || x.folder !== msg.folder))
      else if (msg.type === 'turnQueue') setTurnQueue({ main: msg.main, tasks: msg.tasks })
      else if (msg.type === 'bg_processes') {
        // 只认当前目录的快照（router 对 active 也注入 folder）；后台目录
        // 的变化切回时 attach 会补推
        if (msg.folder === folderRef.current) setBgItems(msg.items)
      } else if (msg.type === 'tasks') {
        // 同 bg_processes：folder 由路由注入，非当前目录的任务不看
        if (msg.folder === folderRef.current) {
          setTasks(msg.tasks)
          // 选中任务的摘要开关以这批快照为准（乐观更新被宿主真值校正——
          // 任务不存在/写失败时回弹）
          const cur = branchRef.current
          const t = cur === null ? undefined : msg.tasks.find((x) => x.name === cur)
          if (t)
            setControls((c) =>
              c.summaryInContext === t.summaryInContext
                ? c
                : { ...c, summaryInContext: t.summaryInContext },
            )
          // 切回恢复的选中在等这批快照：任务还活着就补基线（task_open
          // 幂等，见 bridge 779），不在就作废（branch 交回上面的守卫）
          const restore = restoreBranch.current
          if (restore !== null) {
            restoreBranch.current = null
            if (msg.tasks.some((t) => t.name === restore))
              post({ type: 'task_open', task: restore })
          }
          // 改名迁移（在途的 ref 只在旧名从快照消失时结算）：选中态跟到
          // 新键（view_task 的 useEffect 跟 branch 走，自动重报）、任务
          // 视图缓存迁 key。撞名失败旧名不消失，ref 留着等下一次
          const rn = renameRef.current
          if (
            rn !== null &&
            msg.tasks.every((t) => t.name !== rn.from) &&
            msg.tasks.some((t) => t.name === rn.to)
          ) {
            renameRef.current = null
            setBranch((b) => (b === rn.from ? rn.to : b))
            setTaskViews((v) => {
              if (!(rn.from in v)) return v
              const { [rn.from]: old, ...rest } = v
              return old === undefined ? rest : { ...rest, [rn.to]: old }
            })
            if (rn.from in taskHistoryRef.current) {
              const { [rn.from]: oldHist, ...restHist } = taskHistoryRef.current
              taskHistoryRef.current =
                oldHist === undefined ? restHist : { ...restHist, [rn.to]: oldHist }
              setTaskHistory((th) => {
                if (!(rn.from in th)) return th
                const { [rn.from]: old, ...rest } = th
                return old === undefined ? rest : { ...rest, [rn.to]: old }
              })
            }
          }
          // 选中的任务被关闭了——切回对话（关闭后经历已在对话历史里）
          setBranch((b) => (b !== null && msg.tasks.every((t) => t.name !== b) ? null : b))
          // 刚派的任务出现了——自动选中切过去（开任务的下一步就是看它干活）
          const pending = pendingBranch.current
          if (pending !== null && msg.tasks.some((t) => t.name === pending.name)) {
            pendingBranch.current = null
            setBranch(pending.name)
            // brief 即刻可见：宿主镜像里的 pendingTexts 气泡要等下一次
            // task_hydrate 才到，这里先落乐观版（内容一致，替换无感）。
            setTaskViews((v) => ({
              ...v,
              [pending.name]: {
                ...(v[pending.name] ?? emptyView()),
                items: [...(v[pending.name]?.items ?? []), { kind: 'user', text: pending.text }],
              },
            }))
            post({ type: 'task_open', task: pending.name })
          }
        }
      } else if (msg.type === 'select_task') {
        // 桌面机器人上点了某条（宿主已切好目录，本消息排在切目录那批之后）。
        // 同点任务条：选中 + 要基线。清掉两个「待自动选中」——它们是切目录/
        // 派任务前的意图，晚到的快照不该把用户刚点的再改回去
        restoreBranch.current = null
        pendingBranch.current = null
        setBranch(msg.task)
        if (msg.task !== null) post({ type: 'task_open', task: msg.task })
      } else if (msg.type === 'task_hydrate') {
        if (msg.folder === folderRef.current) {
          setTaskViews((v) => ({
            ...v,
            [msg.name]: {
              ...emptyView(),
              items: msg.items,
              stepStart: msg.stepStart ?? msg.items.length,
              contextTokens: msg.contextTokens ?? 0,
              lastTiming: msg.lastTiming ?? null,
              queued: msg.queued ?? [],
              cacheAnchorAt: msg.cacheAnchorAt ?? null,
            },
          }))
          putTaskHistory(msg.name, freshPage(msg.epoch))
        }
      } else if (msg.type === 'task_agent')
        // 高频流（跟 agent 同级）：路由只放 active，不用再判 folder
        setTaskViews((v) => ({
          ...v,
          [msg.name]: reduce(v[msg.name] ?? emptyView(), msg.event, msg.at),
        }))
      else if (msg.type === 'fatal') setFatal(msg.message)
      else if (msg.type === 'settings_view') applySettingsView(msg.view)
      else if (msg.type === 'settings_result') applySettingsResult(msg)
      else if (msg.type === 'gateway_push') {
        setGatewayPush(msg.on)
        setLarkCli(msg.larkCli ?? null)
      } else if (msg.type === 'robot_state') {
        setRobot(msg.mac ? { installed: msg.installed, on: msg.on } : null)
      } else if (msg.type === 'gateway_check_result') {
        setLarkCheck(msg.result)
        setLarkBusy(false)
      } else if (msg.type === 'gateway_chats_result') {
        setChats({ chats: msg.chats, error: msg.error })
        setChatsBusy(false)
      } else if (msg.type === 'regions') {
        setRegions(msg.info)
        setCtxPending(false)
      } else if (msg.type === 'compact_result')
        setCompact({ task: msg.task ?? null, busy: false, text: compactText(msg.result) })
    }
    window.addEventListener('message', onMessage)
    // **挂载完成才报 ready。** 扩展在收到它之前不推任何东西——VS Code 会
    // 静默丢弃 acquireVsCodeApi 就绪前的 postMessage（vscode-impl.md §5.3）
    post({ type: 'ready' })
    return () => window.removeEventListener('message', onMessage)
  }, [])

  /** 派分支（`/task` 前缀）：brief 是第一条消息，开了就跑。
   *  名字算法与宿主一致（首行 20 字）——tasks 快照里认出它才自动选中 */
  const dispatchBranch = (brief: string): void => {
    // 名字算法与宿主一致（首行 20 字）——tasks 快照里认出它才自动选中。
    // text 存原文：选中那一刻把 brief 落成用户气泡（/task 首条没有乐观
    // 路径，不落的话首轮回答与主干末条回答视觉粘连，2026-09-23 真机）
    pendingBranch.current = {
      name: brief.split('\n', 1)[0]?.slice(0, 20).trim() || '任务',
      text: brief,
    }
    post({ type: 'task_dispatch', brief, ...(branch !== null ? { from: branch } : {}) })
  }

  /** 「+ 任务」发第一条消息（规则 13）：带上新任务状态里选的，宿主建好即发、
   *  回 select_task 切过去（名字宿主定，可能带序号，这里不猜）。用户气泡由
   *  切过去时的基线带来（宿主镜像 pendingTexts） */
  const createBranch = (name: string, text: string, images: ImageRef[]): void => {
    const choice = draftChoice(taskDraft, draft)
    post({
      type: 'task_create',
      name,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(branch !== null ? { from: branch } : {}),
      ...(choice !== undefined ? { choice } : {}),
      attendance: draft.attendance,
    })
  }

  const send = (text: string, images: ImageRef[] = []) => {
    // `/task <描述>`：开任务并立刻跑的键盘入口（+ 按钮是先选模型再写第一条）。不落对话气泡——
    // 不 post send。闸门在宿主（对话在跑会 fatal 拒掉）
    if (text.startsWith('/task ') && text.trim() !== '/task') {
      const brief = text.slice('/task '.length).trim()
      if (brief !== '') {
        dispatchBranch(brief)
        return
      }
    }
    // 选中分支时输入打到分支：跑着 = 插话入队，空闲 = 起新一轮（宿主路由）。
    // user 气泡落进分支投影——自己说的话出现在自己看着的流里
    if (branch !== null) {
      const name = branch
      // 跑着时发 = 插话：进 queued 等 input_delivered（见 ChatView.queued）；
      // 带标记，投递后 splitTurns 跑着时不把插话前的过程折走
      const interject = tasks.find((x) => x.name === name)?.status === 'running'
      const item: ChatItem = { kind: 'user', text, ...(images.length > 0 ? { images } : {}) }
      setTaskViews((v) => {
        const prev = v[name] ?? emptyView()
        return {
          ...v,
          [name]: interject
            ? {
                ...prev,
                queued: [...prev.queued, { ...item, interject: true }],
                turnStartedAt: Date.now(),
              }
            : { ...prev, items: [...prev.items, item], turnStartedAt: Date.now() },
        }
      })
      post({ type: 'task_send', task: name, text, ...(images.length > 0 ? { images } : {}) })
      return
    }
    // turnStartedAt 在这里记：reduce 看不到用户消息（它是直接 append 的），
    // 而「一轮的起点」对用户来说就是点发送的那一刻，不是第一个事件到达时
    // exactOptionalPropertyTypes：空数组不落 key，序列化别带 images: []
    const item: ChatItem = { kind: 'user', text, ...(images.length > 0 ? { images } : {}) }
    // 跑着时发 = 插话：进 queued、带标记，见上面分支那处
    setView((v) =>
      running
        ? { ...v, queued: [...v.queued, { ...item, interject: true }], turnStartedAt: Date.now() }
        : { ...v, items: [...v.items, item], turnStartedAt: Date.now() },
    )
    post({ type: 'send', text, ...(images.length > 0 ? { images } : {}) })
  }

  // 空窗口（没有打开的文件夹）：~ 不能当工作区（v2 §2.2），没 folder
  // 就没有会话——提示打开项目，不渲染对话主体（发消息会静默无响应）。
  // folders 消息没到过（attach 前）不算空态，避免闪这条提示
  if (foldersSeen.current && folderList.length === 0)
    return (
      <div className="app">
        <div className="empty-folder">
          <div className="empty-folder-title">此窗口没有打开的文件夹</div>
          <div>
            SC 以项目为单位工作（用户主目录 ~ 不能当工作区）。用 Open
            Folder（⌘O）打开一个项目文件夹后，再回到这里对话。
          </div>
        </div>
      </div>
    )

  // 目录栏（2026-11-17 起单根也渲染——齿轮是设置页的入口）。两个 return
  // 共用，提成值不提成组件：里面要读一堆本函数的 state
  const folderHead = folderList.length > 0 && (
    <div className="folder-head">
      <FolderTabs folders={folderList} active={folder} />
      {/* 齿轮在「»」溢出之后、永远最右：folder-tabs flex:1 吃掉剩余宽，
          齿轮是 flex none 的兄弟节点，溢出测量互不干扰。缺配置时也常亮
          ——首开表单就是从它进来的那条路 */}
      <button
        type="button"
        className={'folder-tab folder-gear' + (settingsPage ? ' active' : '')}
        title={settingsPage ? '返回对话' : '设置'}
        aria-label="设置"
        onClick={() => {
          if (settingsPage) setSettingsPage(false)
          else {
            post({ type: 'settings_get' })
            setSettingsPage(true)
          }
        }}
      >
        <span className="codicon codicon-settings-gear" />
      </button>
    </div>
  )

  // 设置页 / 首开表单占满主区（proto ①③）。首开判定看 settings.missing
  // ——没到过（null）时先让对话骨架渲染，settings_view 到了再切，避免闪
  // 一下空表单
  const showSettings = settingsPage || settings?.missing === true

  return (
    <div
      className="app"
      // 缩略图放大的委托放最外层：三个来源（user 行、tool 行、composer
      // 附件）分属 Log/Composer 两棵子树，挂根上一处管全部。链接和代码
      // 复制的委托在 Log 里（onLogClick），那些只存在于 .log 内
      onClick={(e) => {
        const img = (e.target as HTMLElement).closest('img[data-zoom]')
        if (img) setZoom(img.getAttribute('src'))
      }}
    >
      {fatal !== null && <div className="fatal">{fatal}</div>}
      {/* 对话头（design.md §7）：多根平铺 tab；单根也渲染——最右的齿轮
          是设置页入口。切换不打断后台轮——选中的文件夹决定记忆存哪，
          跑着的标 ● 提示还有活在后面 */}
      {folderHead}
      {/* 设置页 / 首开表单（占主区，flex:1——所以必须排在目录栏后面，
          排前面会把目录栏压到面板底部，2026-11-17 主任务实测退回） */}
      {showSettings &&
        (settings === null ? (
          <div className="page">
            <div className="hint">读取配置…</div>
          </div>
        ) : (
          <SettingsPage
            view={settings}
            result={settingsResult}
            busy={settingsBusy}
            onWrite={(edit) => {
              setSettingsBusy(true)
              post({ type: 'settings_write', edit })
            }}
            onOpenFile={() => post({ type: 'settings_openFile' })}
            push={gatewayPush}
            onPush={(on) => post({ type: 'gateway_push_set', on })}
            larkCli={larkCli}
            check={larkCheck}
            checking={larkBusy}
            onCheck={() => {
              setLarkBusy(true)
              post({ type: 'gateway_check' })
            }}
            chats={chats}
            chatsBusy={chatsBusy}
            onChats={() => {
              setChatsBusy(true)
              post({ type: 'gateway_chats' })
            }}
            robot={robot}
            onRobot={(on) => post({ type: 'robot_toggle', on })}
            onRobotInstall={() => post({ type: 'robot_install' })}
            onBack={() => setSettingsPage(false)}
          />
        ))}
      {/* 对话区（Log、任务条、Composer）在设置页开着时不卸载只隐藏：
          Composer 的草稿（text/images/attached）是组件内 state，卸了
          回来就没了（2026-11-17 用户实测丢草稿）。display:contents =
          布局上等同不存在，子节点照旧参与 .app 的 flex 列；设置页期间
          display:none 整块隐藏 */}
      <div className="conversation" style={{ display: showSettings ? 'none' : 'contents' }}>
        {(() => {
          // 选中任务的投影/状态（null = 对话）。审批卡全量传，但只画在
          // toolCallId 对得上的命令行下——看着别的任务时这里没有它，任务条
          // 上的角标是那时唯一的信号（10-31 前注释写「切走照样弹」，实际从
          // 6986675 起就不弹）。历史分页只在对话有：fetchHistory 回来
          // 的是对话的历史，喂给任务视图就串台了
          const t = branch !== null ? tasks.find((x) => x.name === branch) : undefined
          return (
            <Log
              viewKey={branch ?? ''}
              view={branch === null ? view : (taskViews[branch] ?? emptyView())}
              running={branch === null ? running : t?.status === 'running'}
              model={(branch === null ? controls.current : t?.current)?.model ?? null}
              history={
                branch === null
                  ? history
                  : (taskHistory[branch] ?? { cursor: null, more: true, loading: false })
              }
              approvals={approvals}
              onApprovalReply={onApprovalReply}
              onFetchTop={() => {
                if (branchRef.current === null) {
                  const h = historyRef.current
                  if (!h.more || h.loading) return
                  putHistory({ ...h, loading: true })
                  post({ type: 'fetchHistory', cursor: h.cursor })
                } else {
                  const b = branchRef.current
                  const th = taskHistoryRef.current[b] ?? freshPage()
                  if (!th.more || th.loading) return
                  putTaskHistory(b, { ...th, loading: true })
                  post({ type: 'task_fetchHistory', task: b, cursor: th.cursor })
                }
              }}
              // 「继续」按钮 = 替用户说一句「继续」：走同一个 send（对话/任务
              // 分流、气泡上屏都在里面），core 续进上一轮（turn-resume.md）
              onContinue={() => send('继续')}
            />
          )
        })()}
        {bgItems.length > 0 && (
          // 任务条上方的后台进程条：agent 启动的、还没退出的孤儿。全量快照
          // 驱动——进程死了下次快照自动消失，这里不做定时轮询。放任务条
          // 上面（用户拍板 2026-09-25）：进程是环境状态，瞄一眼就行；
          // 任务 tab 是输入目标，离输入框近些
          // 一条命令一行（2026-10-28 拍板 A2）：desc 标签 + 进程数与启动时刻
          // （时刻而非时长：时长要定时器刷新）。原命令不在行内显示，悬停看
          // title（2026-10-29 拍板：行内只有一行，长命令必截断，看不出东西）
          <div className="bg-strip">
            {bgItems.map((p) => (
              <div
                key={p.pgid}
                className="bg-item"
                title={`${p.command}\n\npid ${p.pids.join(' ')}`}
              >
                <span className="bg-dot" />
                <span className="bg-label">{p.label}</span>
                <span className="bg-meta">
                  {p.pids.length} 个进程 · {new Date(p.startedAt).toTimeString().slice(0, 5)} 起
                </span>
                <button
                  type="button"
                  className="bg-kill"
                  aria-label="结束这组后台进程"
                  onClick={() => post({ type: 'bg_kill', pgid: p.pgid, folder: folderRef.current })}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {/* 任务条（bg-strip 之下、紧贴控件区）：切任务 = 切目录同款体感——
          点谁 = 看谁 + 输入给谁。常驻渲染：+ 是开第一个任务的唯一入口。
          running/closing 不出关闭键（停止是通用控件）；idle/error 可关闭 */}
        <div className="branch-strip">
          {/* 主任务的 running 点：与任务 tab 同款绿点（task-dot[running]）。
            看着任务时主任务跑没跑，从这里一眼可见——和文件夹 tab 的
            running 点同一个语义 */}
          <button
            type="button"
            className="branch-tab"
            data-active={branch === null}
            onClick={() => setBranch(null)}
          >
            {running && <span className="task-dot" data-status="running" />}
            主任务
            <PendingBadge approvals={approvals} />
          </button>
          {tasks.map((t) => (
            <span
              key={t.name}
              className="branch-tab"
              data-active={branch === t.name}
              data-status={t.status}
            >
              <span className="task-dot" data-status={t.status} />
              {renaming === t.name ? (
                <input
                  className="branch-rename"
                  defaultValue={t.name}
                  autoFocus
                  // 失焦即弃：双击是轻交互，误触后点到别处不该提交
                  onBlur={() => setRenaming(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setRenaming(null)
                    if (e.key === 'Enter') {
                      // 与宿主 nameOf 同规格：trim + 截 20；空或没变不打扰宿主
                      const clean = e.currentTarget.value.trim().slice(0, 20)
                      setRenaming(null)
                      if (clean === '' || clean === t.name) return
                      renameRef.current = { from: t.name, to: clean }
                      post({ type: 'task_rename', task: t.name, name: clean })
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="branch-open"
                  title={[t.error ?? t.lastText, '双击改名'].filter(Boolean).join('\n')}
                  onClick={() => {
                    setBranch(t.name)
                    // 基线走宿主（单一真相）：webview 的增量投影不跨 attach 存活
                    post({ type: 'task_open', task: t.name })
                  }}
                  onDoubleClick={() => setRenaming(t.name)}
                >
                  {t.name}
                </button>
              )}
              <PendingBadge approvals={approvals} task={t.name} />
              {/* 停止键不在这：切到该任务后输入框旁的 ■ 就是它的停止键
                （用户拍板：和对话同一套）。跑着只有绿点；closing 灰点；
                idle/error 出关闭 */}
              {t.status !== 'running' && t.status !== 'closing' && (
                <button
                  type="button"
                  className="task-btn task-close"
                  aria-label="关闭任务"
                  title="关闭任务（在跑会先停；经历收尾后并入主任务历史）"
                  onClick={() => post({ type: 'task_close', name: t.name })}
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {/* 不限数、不等主任务静止（task-trunk）：入口常驻，任务多了任务条换行 */}
          <button
            type="button"
            className="branch-add"
            title={
              branchDraft
                ? '正在开任务（点此取消）'
                : '开一个新任务（带已合回的历史摘要，不带当前对话）'
            }
            onClick={() => {
              // 每次进新任务状态都从默认起（上次没发出去的选择不带过来）
              if (!branchDraft) setDraft(NEW_DRAFT)
              setBranchDraft(!branchDraft)
            }}
          >
            {branchDraft ? '取消 ⑂' : '+ 任务'}
          </button>
        </div>
        {branchDraft && (
          // 开分支模式的醒目提示：placeholder 变化太弱（灰字、易错过），
          // 用户点了 + 分支以为没反应，随手打的字被当任务书派出（2026-09-22）
          <div className="branch-draft-bar">
            <span>
              ⑂ 新任务：下一条消息发出即开任务，第一行作任务名称（可先切模型、深度、审批）
            </span>
            <button type="button" onClick={() => setBranchDraft(false)}>
              取消（Esc）
            </button>
          </div>
        )}
        <TurnQueueBar
          view={branch === null ? turnQueue.main : turnQueue.tasks[branch]}
          onCancel={(id) => post({ type: 'turnQueueCancel', id })}
        />
        <Composer
          running={
            // 新任务还没建、没在跑：控件可选、出发送键（当前流在跑也一样）
            branchDraft
              ? false
              : branch === null
                ? running
                : tasks.find((x) => x.name === branch)?.status === 'running'
          }
          view={branch === null ? view : (taskViews[branch] ?? emptyView())}
          onOpenMemory={() => {
            // 记忆面板：开面板 + 拉计数（state 在 App，数据不进 ChatView——同 onOpenRegions）
            setMemOpen(true)
            setMemStats(null)
            setMemError(null)
            post({ type: 'reflect_panel' })
          }}
          controls={(() => {
            // 新任务状态：控件显示的是待开任务的选择（task-draft.ts）
            if (branchDraft) {
              const { preset: _mainPreset, ...shared } = controls
              return { ...shared, ...draftControls(controls.models, taskDraft, draft) }
            }
            // 控件区跟分支走（2026-09-22 拍板）：模型/深度/预设/窗口是分支
            // session 自己的账（TaskState 带来），预设列表、贴图通道也是（模型级）；
            // models 借主干——配置全 folder 一份
            const t = branch === null ? undefined : tasks.find((x) => x.name === branch)
            if (t === undefined) return controls
            const { preset: _mainPreset, ...shared } = controls
            return {
              ...shared,
              current: t.current,
              effort: t.effort,
              effortOverridden: t.effortOverridden,
              // 分支没选预设 = 默认，不回退成主干的
              ...(t.preset !== undefined ? { preset: t.preset } : {}),
              presets: t.presets,
              imagesEnabled: t.imagesEnabled,
              contextWindow: t.contextWindow,
              // 倒计时的 TTL 也跟分支走：没建 session 的分支不带 = 不渲染
              cacheTtlMs: t.cacheTtlMs ?? 0,
              // 审批开关跟分支走（2026-09-22 拍板，推翻早前 folder 级口径）
              attendance: t.attendance,
              // 历史摘要开关是 folder 级，但分支面板要用它渲染开关态——
              // 借分支镜像带过来，切分支不掉状态
              summaryInContext: t.summaryInContext,
            }
          })()}
          // Picker 的选择打到分支 session（setModel/setEffort 带 task）
          task={branch ?? undefined}
          folder={folder}
          activeEditor={activeEditor}
          branchDraft={branchDraft}
          draftPick={
            branchDraft
              ? {
                  model: (c: ModelRef) => setDraft((d) => pickModel(d, taskDraft?.model, c)),
                  effort: (e: Effort | null) => setDraft((d) => ({ ...d, effort: e })),
                  attendance: (m: Attendance) => setDraft((d) => ({ ...d, attendance: m })),
                }
              : undefined
          }
          onNewBranch={(name, text, images) => {
            setBranchDraft(false)
            createBranch(name, text, images)
          }}
          onCancelBranchDraft={() => setBranchDraft(false)}
          onSend={send}
          reviews={reviews}
          onReviewRemove={(i) => setReviews((rs) => rs.filter((_, j) => j !== i))}
          onReviewOpen={(i, chip) => {
            const r = reviews[i]
            if (r === undefined) return
            setReviewTool({
              kind: r.verdict === 'say' ? 'reply' : 'bar',
              quote: r.quote,
              ...(r.range !== undefined ? { range: r.range } : {}),
              editIndex: i,
              draft: r.reply ?? '',
              anchor: chip,
            })
          }}
          onReviewsClear={() => setReviews([])}
          onQueue={(text, images) =>
            // 不落本地气泡：宿主发出时补推基线，它才上屏（turn-queue-bar.tsx）
            post({
              type: 'turnQueueAdd',
              text,
              ...(images.length > 0 ? { images } : {}),
              ...(branch !== null ? { task: branch } : {}),
            })
          }
          onStop={() => {
            // 停止打到当前看着的流：任务的轮走 task_stop，对话的走 interrupt
            if (branch !== null) {
              post({ type: 'task_stop', name: branch })
              return
            }
            stopRequested.current = true
            post({ type: 'interrupt' })
          }}
          onOpenRegions={() => {
            setCtxOpen(true)
            setCtxPending(true)
            setCompact({ task: branch, busy: false, text: null })
            // 上下文环跟分支走：查分支的库，不拿主干的数字骗人
            post({ type: 'get_regions', ...(branch !== null ? { task: branch } : {}) })
          }}
          onNotice={(text) => {
            // notice 落进当前看着的流——在分支里贴图失败，提示出现在分支里
            if (branch !== null) {
              const name = branch
              setTaskViews((v) => ({
                ...v,
                [name]: {
                  ...(v[name] ?? emptyView()),
                  items: [...(v[name]?.items ?? []), { kind: 'notice', text }],
                },
              }))
              return
            }
            setView((v) => ({ ...v, items: [...v.items, { kind: 'notice', text }] }))
          }}
        />
      </div>
      {!showSettings && ctxOpen && (
        <ContextPanel
          info={regions}
          pending={ctxPending}
          running={
            branch === null ? running : tasks.find((x) => x.name === branch)?.status === 'running'
          }
          compact={compact.task === branch ? compact : { busy: false, text: null }}
          // 档位跟着当前分支：主任务读 controls（state 写入），任务读它
          // 自己的 TaskState——controls 是主任务的账本，别拿它渲染任务面板
          summaryInContext={
            branch === null
              ? controls.summaryInContext
              : (tasks.find((x) => x.name === branch)?.summaryInContext ?? true)
          }
          onToggleSummary={(value) => {
            // 乐观更新各写各的账本（宿主快照同值，替换无感）+ 目标带
            // task——分支独立（2026-11-03）：任务的开关只动自己
            if (branch === null) setControls((c) => ({ ...c, summaryInContext: value }))
            else
              setTasks((ts) =>
                ts.map((t) => (t.name === branch ? { ...t, summaryInContext: value } : t)),
              )
            post({
              type: 'set_summary_in_context',
              value,
              ...(branch !== null ? { task: branch } : {}),
            })
          }}
          // 拉段开关只在任务视图显示（主任务恒开）；乐观更新 + 宿主快照同值
          pullSegments={
            branch === null ? null : (tasks.find((x) => x.name === branch)?.pullSegments ?? false)
          }
          onTogglePull={(value) => {
            if (branch === null) return
            setTasks((ts) => ts.map((t) => (t.name === branch ? { ...t, pullSegments: value } : t)))
            post({ type: 'task_pull_set', task: branch, on: value })
          }}
          onCompact={() => {
            setCompact({ task: branch, busy: true, text: null })
            post({ type: 'compact', ...(branch !== null ? { task: branch } : {}) })
          }}
          onClose={() => setCtxOpen(false)}
        />
      )}
      {!showSettings && memOpen && (
        <MemoryPanel
          stats={memStats}
          reflectTask={tasks.find((x) => x.name === '反思') ?? null}
          error={memError}
          onStart={() =>
            post({ type: 'reflect_start', ...(branch !== null ? { from: branch } : {}) })
          }
          onReopen={() =>
            post({ type: 'reflect_reopen', ...(branch !== null ? { from: branch } : {}) })
          }
          onView={() => {
            setMemOpen(false)
            post({ type: 'task_open', task: '反思' })
          }}
          onClose={() => setMemOpen(false)}
        />
      )}
      {!showSettings && (
        <ReviewLayer
          tool={reviewTool}
          reviews={reviews}
          onTool={setReviewTool}
          onCommit={(verdict, reply) => {
            const t = reviewTool
            if (t === null) return
            const entry: ReviewEntry = {
              quote: t.quote,
              verdict,
              ...(reply !== '' ? { reply } : {}),
              ...(t.range !== undefined ? { range: t.range } : {}),
            }
            setReviews((rs) =>
              t.editIndex === undefined
                ? [...rs, entry]
                : rs.map((r, j) => (j === t.editIndex ? entry : r)),
            )
            setReviewTool(null)
            // 表态完成 → 焦点回主输入框：点完批阅直接打字、回车发送（12-07 用户）
            document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
          }}
          onRemove={(i) => {
            setReviews((rs) => rs.filter((_, j) => j !== i))
            setReviewTool(null)
            document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
          }}
        />
      )}
      {!showSettings && zoom !== null && (
        // 点浮层任意处关闭。img 上 stopPropagation：点图本身不冒泡到
        // 浮层（否则点图也关，没机会看细节）。键盘 Esc 同关——不写的话
        // 键盘用户被困在浮层里（它盖住整个面板）
        <div
          className="lightbox"
          role="button"
          tabIndex={0}
          aria-label="关闭图片"
          onClick={() => setZoom(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setZoom(null)
          }}
        >
          <img src={zoom} alt="图片原尺寸" onClick={(e) => e.stopPropagation()} />
        </div>
      )}
    </div>
  )
}

function Log({
  viewKey,
  view,
  running,
  model,
  history,
  approvals,
  onApprovalReply,
  onFetchTop,
  onContinue,
}: {
  /** 看的是谁（主任务 ''，任务 = 任务名）。变了 = 切任务，按它存取滚动位置 */
  viewKey: string
  view: ChatView
  running: boolean
  model: string | null
  history: { cursor: number | null; more: boolean; loading: boolean }
  approvals: ApprovalRequest[]
  onApprovalReply: (
    id: number,
    choice: 'allow' | 'always' | 'deny',
    folder?: string,
    feedback?: string,
  ) => void
  onFetchTop: () => void
  onContinue: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  /** 上次记下的 scrollTop（scroll 事件里、以及每次程序滚动后更新）：比它低 = 往上翻了 */
  const lastTop = useRef(0)
  /**
   * prepend 更早的历史后把视口钉回原来的内容——不补的话浏览器默认保持
   * scrollTop，顶部新塞进的页把用户正看的内容顶出屏外，观感是「一拉就跳」。
   * 记 prepend 前后的 scrollHeight 差值，垫回 scrollTop
   */
  const restoring = useRef<{ prevHeight: number; prevTop: number } | null>(null)
  /**
   * 各任务的滚动位置（切走时记、切回时还原）。切任务只换 view、.log 是同
   * 一个元素：不记的话 scrollTop 沿用上一个任务的值，再被下面的 prepend
   * 锚点挪一次，切回来落在随机位置（2026-10-30 用户：「切换到另一个任务，
   * 再切换回来，内容就不是之前的位置了」；夹具实测主任务 1500 → 3589）。
   * 只活在 webview 生命周期，不落盘
   */
  const scrollOf = useRef(new Map<string, { top: number; pinned: boolean }>())
  const prevKey = useRef(viewKey)
  const switched = useRef(false)

  /**
   * 滚动跟随，但**用户往上翻的时候不抢**——不判断的话，用户想看前面的内容
   * 会被每个 text_delta 拽回底部，等于没法翻。
   * 滚之前先按当前位置结算一次 pinned：用户刚往上翻、scroll 事件还没派发
   * （下一帧才到）时，这里先发现位置比 lastTop 低，就不往回拽。只靠
   * onScroll 的话，那一帧里来的 DOM 变更会把用户拉回底部（夹具实测：
   * 往上翻 400px，下一批输出一到就回底）
   */
  const follow = (el: HTMLDivElement) => {
    pinned.current = nextPinned(pinned.current, {
      top: el.scrollTop,
      lastTop: lastTop.current,
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
    })
    if (pinned.current) el.scrollTop = el.scrollHeight
    lastTop.current = el.scrollTop
  }

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (switched.current) {
      // 切任务：没来过、或走时在底部 → 跟到底；否则回到走时的位置
      switched.current = false
      const s = scrollOf.current.get(viewKey)
      pinned.current = s === undefined || s.pinned
      el.scrollTop = s === undefined || s.pinned ? el.scrollHeight : s.top
      lastTop.current = el.scrollTop
      return
    }
    const mark = restoring.current
    if (mark) {
      // 历史页刚 prepend：钉住原位置。**必须先于底部的跟随判定**——
      // prepend 时用户必然不在底部（正往上翻），pinned 本来就是 false
      el.scrollTop = el.scrollHeight - mark.prevHeight + mark.prevTop
      lastTop.current = el.scrollTop
      restoring.current = null
      return
    }
    follow(el)
  })

  /**
   * 不经 Log 渲染的长高也要跟：流式文本走子组件自己的节流定时器提交
   * （throttle.ts），晚于上面的 layout effect——不补的话最新一块总在
   * 视口下面，流式结束后最后几行一直露不出来（夹具实测停在离底 42px）。
   * MutationObserver 在 DOM 变更后、绘制前回调，读 scrollHeight 会强制
   * 一次布局，绘制前本来也要排
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow 只读写 ref，挂一次即可
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const mo = new MutationObserver(() => follow(el))
    mo.observe(el, { childList: true, subtree: true, characterData: true })
    return () => mo.disconnect()
  }, [])

  // 只在 items 头部变化时记锚点（往尾部 append 不该进 sticky 路径）：
  // 对比「items 数组第一个元素」不够（可以是同一条），用长度突变 + 头条
  // 变化双条件太绕——直接由 historyPage 的 state 变化驱动更可靠
  const firstItem = view.items[0]
  const prevFirst = useRef<ChatItem | undefined>(undefined)
  const prevLen = useRef(0)
  if (
    firstItem !== undefined &&
    prevFirst.current !== undefined &&
    view.items.length > prevLen.current &&
    firstItem !== prevFirst.current
  ) {
    const el = ref.current
    if (el) restoring.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop }
  }
  prevFirst.current = firstItem
  prevLen.current = view.items.length
  // 切任务：DOM 还是上一个任务的（渲染期、提交前），这时读的位置才是它的。
  // 首条换了、条数变多也会撞上面的 prepend 判定——那是历史翻页，这里作废
  if (viewKey !== prevKey.current) {
    const el = ref.current
    if (el) scrollOf.current.set(prevKey.current, { top: el.scrollTop, pinned: pinned.current })
    prevKey.current = viewKey
    switched.current = true
    restoring.current = null
  }

  const onScroll = () => {
    const el = ref.current
    if (!el) return
    // 只有往上翻才取消跟随（follow.ts 头注释：按距离重算会被流式长高误判）
    pinned.current = nextPinned(pinned.current, {
      top: el.scrollTop,
      lastTop: lastTop.current,
      distance: el.scrollHeight - el.scrollTop - el.clientHeight,
    })
    lastTop.current = el.scrollTop
    // 触顶拉历史：40px 内就发——等到 scrollTop === 0 才发的话最后一屏
    // 恰好填满时用户拉不动，卡在没有加载更多的死区里
    fetchIfAtTop(el)
  }

  // 空列表不算触顶：切目录先清空视图，scrollTop 被夹到 0 也会来一次
  // scroll，基线还没到就抢先拉一页（某真库这页带图 623ms，
  // 跟基线争宿主，「正在加载更早的消息」就是它）
  const fetchIfAtTop = (el: HTMLDivElement) => {
    if (el.scrollTop < 40 && view.items.length > 0 && history.more && !history.loading) onFetchTop()
  }

  /**
   * 渲染后也判一次触顶：滚不动就没有 scroll 事件，只靠 onScroll 会卡死——
   * 底稿不满一屏（2026-11-11 真项目：最近 100 步全在一轮里，折叠
   * 后一屏装得下，夹具实测 scrollHeight === clientHeight），或翻回来的页并进
   * 同一个折叠过程没长高、视口还停在 0。layout effect 先排好跟随/还原位置，
   * 这里读到的就是最终位置；满屏跟随在底部时 scrollTop 远大于 40，不触发
   */
  useEffect(() => {
    const el = ref.current
    if (el) fetchIfAtTop(el)
  })

  /**
   * .log 里渲染出来的内联交互统一走这一个委托（dangerouslySetInnerHTML
   * 的内容挂不了 React 处理器）：链接外开、代码块复制。不逐节点挂
   */
  const onLogClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement

    const copy = target.closest('.code-copy')
    if (copy) {
      e.preventDefault()
      void copyCode(copy.closest('pre'))
      return
    }

    // 路径链接（pathlink）：无 href，和 markdown 链接分流。宿主侧拼
    // 工作区根，webview 不掺和（folder 的源头本来就在宿主）
    const path = target.closest('a[data-open-path]')
    if (path) {
      e.preventDefault()
      const line = path.getAttribute('data-open-line')
      post({
        type: 'openFile',
        path: path.getAttribute('data-open-path') ?? '',
        ...(line ? { line: Number(line) } : {}),
      })
      return
    }
    const anchor = target.closest('a')
    if (!anchor) return
    e.preventDefault()
    const href = anchor.getAttribute('href') ?? ''
    if (href !== '') post({ type: 'openLink', url: href })
  }

  const blocks = groupItems(view.items)
  // 跑着的那一轮不折：过程就是用户此刻要看的东西
  const sections = splitTurns(blocks, !running)
  const turns = groupTurns(sections)
  /**
   * 活动块只会出现在时间线里（timeline.tsx 自己画），这里只接单块。
   * **必须是稳定引用**：MTurnView 按引用比它，一变所有轮都重渲。依赖只有
   * 「跑没跑、最后一块是哪块、模型」——流式 delta 不改这三个；onContinue
   * 是 App 每次渲染新建的闭包，走 ref 取最新的，不进依赖
   */
  const continueRef = useRef(onContinue)
  continueRef.current = onContinue
  const continueLatest = useCallback(() => continueRef.current(), [])
  const lastAt = blocks.length - 1
  const renderBlock = useCallback(
    (block: Block, at: number) =>
      block.kind === 'activity' ? null : (
        <MItem
          key={`b${at}`}
          item={block.item}
          streaming={running && at === lastAt}
          model={model}
          // 只给停稳后的最后一条：之后又说过话，这个「继续」就过期了
          {...(!running && at === lastAt ? { onContinue: continueLatest } : {})}
        />
      ),
    [running, lastAt, model, continueLatest],
  )

  return (
    <div className="log" ref={ref} onScroll={onScroll} onClick={onLogClick}>
      {history.loading && (
        <div className="history-loading">
          <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden />{' '}
          正在加载更早的消息…
        </div>
      )}
      {!history.loading && !history.more && view.items.length > 0 && (
        <div className="history-end">— 没有更早的了 —</div>
      )}
      {turns.map((turn, i) => (
        <MTurnView
          key={`t${turn.head?.at ?? 'x'}`}
          turn={turn}
          live={running && i === turns.length - 1}
          streamingAt={running ? lastAt : null}
          approvals={approvals}
          onApprovalReply={onApprovalReply}
          renderBlock={renderBlock}
        />
      ))}
      {/* 排队中的插话：core 投进历史前一直在最下面（ChatView.queued） */}
      {view.queued.map((item, i) => (
        <MItem key={`q${i}`} item={item} streaming={false} model={model} />
      ))}
    </div>
  )
}

/** 任务 tab 上的待审批数，目录 tab 同款角标（2026-10-31）。卡只画在发起它的
 * 视图里，看着别的任务时这是唯一的信号。task 缺省 = 主任务（卡不带 task）；
 * card.task 与 tab 的 t.name 同源（tasks.ts r.name） */
function PendingBadge({ approvals, task }: { approvals: ApprovalRequest[]; task?: string }) {
  const n = approvals.filter((a) => a.task === task).length
  return n > 0 ? (
    <span className="tab-badge" title={`${n} 个待审批`}>
      {n}
    </span>
  ) : null
}

/** user 行的路径链接化（受控渲染，不走 innerHTML；识别逻辑同 markdown
 * 管线，都在 pathlink.ts）。React key 用 start——token 不重叠 */
function PathText({ text }: { text: string }) {
  const tokens = findPathTokens(text)
  if (tokens.length === 0) return text
  const out: ReactNode[] = []
  let pos = 0
  for (const tk of tokens) {
    if (tk.start > pos) out.push(text.slice(pos, tk.start))
    const seg = text.slice(tk.start, tk.end)
    const path = text.slice(tk.start, tk.pathEnd)
    out.push(
      <a
        key={`p${tk.start}`}
        data-open-path={path}
        {...(tk.line !== undefined ? { 'data-open-line': tk.line } : {})}
      >
        {seg}
      </a>,
    )
    pos = tk.end
  }
  if (pos < text.length) out.push(text.slice(pos))
  return out
}

/** 用户长消息折叠（方案 A，用户拍板）：超 3 行截断（2026-10-28 吸顶后由
 * 15 行改 3 行）+「展开 N 行 / 收起」。是否截断由渲染后 scrollHeight 溢出判断
 * ——阈值只在 CSS（.user-clamp 的 line-clamp），这里不重复写；
 * 行数按 \n 数（自动换行不计），作按钮文案够用 */
export function UserBubble({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  const [clamped, setClamped] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // 只在收起态测：展开态 max-height 已摘除，scrollHeight==clientHeight
    // 恒 false，会把按钮连「收起」入口一起抹掉——展开就再也收不回去了。
    // c || 锁定：曾溢出保持 true（user 消息不可变，无 text 变短的 edge）
    if (open) return
    const el = ref.current
    if (el) setClamped((c) => c || el.scrollHeight - el.clientHeight > 4)
  }, [open])
  return (
    <div className="user-col">
      <div ref={ref} className={'user' + (open ? '' : ' user-clamp')}>
        <PathText text={text} />
      </div>
      {clamped && (
        <button className="user-toggle" onClick={() => setOpen(!open)}>
          {open ? '收起' : `展开 ${text.split('\n').length} 行`}
        </button>
      )}
    </div>
  )
}

/** 独立成块的条目（user/assistant/notice）。tool/reasoning 永远走 ActivityGroup */
function Item({
  item,
  streaming,
  model,
  onContinue,
}: {
  item: SingleItem
  streaming: boolean
  model: string | null
  /** 有值 = 这条是停稳后的最后一条，可以给「继续」按钮 */
  onContinue?: () => void
}) {
  switch (item.kind) {
    case 'user':
      return (
        <div className="item user-row">
          {item.images !== undefined && item.images.length > 0 && (
            <div className="user-images">
              {item.images.map((img, i) => (
                <img
                  key={`u${i}`}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  alt="已发送图片"
                  data-zoom
                />
              ))}
            </div>
          )}
          <UserBubble text={item.text} />
        </div>
      )
    case 'assistant':
      // 流式期间节流渲 markdown（C3，D1a+D2b）；结束后最终渲一次
      return (
        <div className="item">
          {streaming ? (
            <StreamMarkdown text={item.text} />
          ) : (
            <div
              className="assistant markdown"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(item.text) }}
            />
          )}
          {/* finishedAt 只有本轮末条 assistant 有（events.ts finishTurn） */}
          {item.finishedAt !== undefined && (
            <MessageFooter
              model={item.model ?? model}
              elapsedMs={item.elapsedMs}
              finishedAt={item.finishedAt}
              usage={item.usage}
              text={item.text}
            />
          )}
        </div>
      )
    case 'notice':
      return (
        <div
          className={`item notice${item.errorKind ? ' notice-error' : ''}${item.resumable && onContinue ? ' notice-action' : ''}`}
        >
          {item.errorKind && <span className="notice-kind">{item.errorKind}</span>}
          {item.text}
          {item.resumable && onContinue && (
            <button type="button" className="notice-continue" onClick={onContinue}>
              继续
            </button>
          )}
        </div>
      )
    case 'divider':
      // 两侧横线是 ::before/::after 的 flex:1，随面板宽度伸缩（style.ts .divider）
      return (
        <div className="item divider" role="separator">
          <span>{item.text}</span>
        </div>
      )
    case 'task_result':
      // 一行「〔任务结果〕任务名 · 状态」，点开看回复原文（原文不截断，常很长）
      return (
        <details className="item task-result">
          <summary>〔任务结果〕{item.head}</summary>
          <div className="task-result-body">{item.body}</div>
        </details>
      )
  }
}

/**
 * memo 化（2026-10-06 内存事件）：流式期间 Log 每 100ms 重渲一次，已完成
 * 的行 props 引用稳定（events.ts 折叠只替换末条）→ 整行跳过。此前每秒
 * 10 次对全部历史行重跑 renderMarkdown（marked+DOMPurify+hljs），垃圾以
 * 内容千倍的量级产出，V8 提交的堆只涨不还——面板进程 24h 涨到 2.9GB
 */
const MItem = memo(Item)

/**
 * 流式中的 markdown：节流（100ms）+ 围栏隔离。未闭合 ``` 的尾部按纯文本
 * 渲（splitOpenFence），其余全量 parse——几 KB 文本的 marked parse 是 ~1ms
 * 级，10 次/秒无感（D2b 的取舍：lexer 分块缓存是给
 * Shiki/KaTeX 这类重渲染器配的，这里不需要）
 */
function StreamMarkdown({ text }: { text: string }) {
  const throttled = useThrottledText(text, true)
  const open = splitOpenFence(throttled)
  if (open === null) {
    return (
      <div
        className="assistant markdown streaming"
        dangerouslySetInnerHTML={{ __html: renderMarkdown(throttled) }}
      />
    )
  }
  return (
    <div className="assistant markdown streaming">
      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(open.settled) }} />
      <pre className="stream-raw">{open.raw}</pre>
    </div>
  )
}

function Composer({
  running,
  view,
  controls,
  task,
  folder,
  activeEditor,
  branchDraft,
  draftPick,
  onNewBranch,
  onCancelBranchDraft,
  onSend,
  reviews,
  onReviewRemove,
  onReviewOpen,
  onReviewsClear,
  onQueue,
  onStop,
  onNotice,
  onOpenRegions,
  onOpenMemory,
}: {
  running: boolean
  view: ChatView
  controls: Controls
  /** 控件选择打到哪个 session：undefined = 主干，分支名 = 分支 */
  task: string | undefined
  /** 工作区根：拖入路径在项目内时显示相对路径（dropPaths.toDisplayPath） */
  folder: string
  activeEditor: ActiveEditor | null
  /** 输入框的「新任务」状态：这条消息发出即开任务（规则 13） */
  branchDraft: boolean
  /** 新任务状态下控件的选择不发宿主、交给它（任务还没建；webview/task-draft.ts）。
   *  undefined = 普通状态，选择照常打到当前 session */
  draftPick:
    | {
        model: (choice: ModelRef) => void
        effort: (effort: Effort | null) => void
        attendance: (mode: Attendance) => void
      }
    | undefined
  /** 新任务状态发出：name = 用户打的字（宿主取首行作名称），text = 含附件的
   *  第一条消息 */
  onNewBranch: (name: string, text: string, images: ImageRef[]) => void
  onCancelBranchDraft: () => void
  onSend: (text: string, images: ImageRef[]) => void
  /** 回复批阅（review-selection.md）：显示/发送/清空在 Composer，状态在 App */
  reviews: readonly ReviewEntry[]
  onReviewRemove: (index: number) => void
  onReviewOpen: (index: number, chip: HTMLElement) => void
  onReviewsClear: () => void
  /** Ctrl+Enter：排队，目标这一轮正常结束后再发（docs/proposals/queued-sends.md） */
  onQueue: (text: string, images: ImageRef[]) => void
  onStop: () => void
  onNotice: (text: string) => void
  /** 点「上下文 X」：开面板 + 按需拉取分区快照（state 在 App，数据不进 ChatView） */
  onOpenRegions: () => void
  /** 点「记忆」：开记忆面板 + 拉计数（同 onOpenRegions 的分工） */
  onOpenMemory: () => void
}) {
  const [text, setText] = useState('')
  const [images, setImages] = useState<ImageRef[]>([])
  /** 拖入的文件路径（Explorer 拖放，2026-09-12 拍板方案 A：气泡区而非插文本） */
  const [attached, setAttached] = useState<string[]>([])
  const [dragOver, setDragOver] = useState(false)

  /** Explorer 拖文件 → 路径文本（dropPaths.ts 文件头有完整拍板）。
   *
   * 为什么是 document 原生监听而不是 React props：Cursor 实测（2026-09-09
   * 三轮）React 合成 dragenter 触发、drop 却不触发，同一环境 document 层
   * 三个事件全通——不赌委托，直接走已实证的通道：
   * dragover 里 preventDefault + dropEffect='copy'（不设宿主可能按拒绝
   * 处理），drop 先 preventDefault 再解析（textarea 原生会把 payload 插进
   * 输入框，默认动作在派发完才执行，document 冒泡层取消也来得及）。
   *
   * dragover 判据从宽：types 命中任一宿主私有标志即接受——Cursor 的
   * dragover 阶段 types 是残缺的（payload 保护，drop 才给全），窄判据会
   * 漏 preventDefault → drop 永不触发。浏览器拖 URL（无私有类型）不拦，
   * 走 textarea 原生插入，合理。 */
  useEffect(() => {
    let depth = 0
    const carriesHostData = (dt: DataTransfer | null): boolean =>
      Array.from(dt?.types ?? []).some(
        (ty) =>
          ty.startsWith('application/vnd.code.') ||
          ty === 'codefiles' ||
          ty === 'CodeFiles' ||
          ty === 'resourceurls' ||
          ty === 'codeeditors',
      )
    const onEnter = (e: DragEvent): void => {
      // 每次拖动会话首报（诊断 A/B 分叉）：dragenter 进来了但 drop 没来 =
      // dragover 判据漏 preventDefault（B，我们可修）；dragenter 都没进 =
      // VS Code 挂起指针事件，事件根本不路由进 webview（A，平台层）
      if (depth === 0)
        post({
          type: 'drop_debug',
          phase: 'enter',
          kinds: Array.from(e.dataTransfer?.types ?? []),
          fileCount: e.dataTransfer?.files.length ?? 0,
          fileMeta: [],
          explorerLike: false,
        })
      if (!carriesHostData(e.dataTransfer) && !hasOsFileDrag(e.dataTransfer)) return
      e.preventDefault()
      depth++
      setDragOver(true)
    }
    const onOver = (e: DragEvent): void => {
      if (!carriesHostData(e.dataTransfer) && !hasOsFileDrag(e.dataTransfer)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onLeave = (): void => {
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragOver(false)
    }
    const onDrop = (e: DragEvent): void => {
      const host = carriesHostData(e.dataTransfer)
      if (!host && !(e.dataTransfer && e.dataTransfer.files.length > 0)) return
      e.preventDefault() // textarea 原生插入 payload 的防御，见上
      // drop 形态诊断（常驻观测）：9 月判据只在 Cursor 实测过，VS Code
      // 正式版的 Explorer 拖到底给 files 还是只给私有类型，出了问题要能查
      const d = e.dataTransfer
      post({
        type: 'drop_debug',
        kinds: Array.from(d?.types ?? []),
        fileCount: d?.files.length ?? 0,
        fileMeta: Array.from(d?.files ?? []).map((f) => ({
          name: f.name,
          size: f.size,
          ...(typeof (f as File & { path?: string }).path === 'string'
            ? { path: (f as File & { path?: string }).path }
            : {}),
        })),
        explorerLike: d !== null && isExplorerDrag(d),
      })
      depth = 0
      setDragOver(false)
      const dt = e.dataTransfer
      if (dt && isExplorerDrag(dt)) {
        const lines = parseExplorerPaths(dt).map((p) => toDisplayPath(p, folder))
        if (lines.length === 0) {
          onNotice('拖入的内容里没解析出文件路径')
          return
        }
        setAttached((cur) => [...cur, ...lines.filter((p) => !cur.includes(p))])
      } else if (hasOsFileDrag(dt)) {
        // Finder 拖（2026-11-09 翻案）：OS 级拖动不触发 VS Code 的挂起/浮层
        // 机制（那只管 VS Code 内部 DOM 拖动源），drop 稳定进 webview——CC/
        // OC 的稳定拖放就是这条路。webview 跑在 Electron 里，File 对象带
        // 非标准扩展属性 path = 真实磁盘路径（2026-09-08 拍板「Finder 拖
        // 没有路径」时不知道这一点）。产物仍是路径（不读内容、图片不
        // 内联），对齐路径哲学；path 缺失才兜底提示
        // DOM 类型的 File 没有 path（Electron 扩展属性），类型上补一下
        const paths = osFileDragPaths((dt?.files ?? []) as ArrayLike<File & { path?: string }>)
        if (paths.length === 0) {
          onNotice('这个拖入来源拿不到文件路径：请从访达（Finder）拖文件，或粘贴路径文本')
          return
        }
        const lines = paths.map((p) => toDisplayPath(p, folder))
        setAttached((cur) => [...cur, ...lines.filter((p) => !cur.includes(p))])
      }
    }
    document.addEventListener('dragenter', onEnter)
    document.addEventListener('dragover', onOver)
    document.addEventListener('dragleave', onLeave)
    document.addEventListener('drop', onDrop)
    return () => {
      document.removeEventListener('dragenter', onEnter)
      document.removeEventListener('dragover', onOver)
      document.removeEventListener('dragleave', onLeave)
      document.removeEventListener('drop', onDrop)
    }
  }, [folder, onNotice])

  /** 单图上限。没有的话一张 40MB 截图既撑请求体也撑 store，三端都遭殃 */
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024

  /** 有东西可发：正文/图片/附件/批阅任一非空。submit 拦截与发送按钮
   *  disabled 共用同一判断——两处分叉时出现过「回车能发、按钮灰的」
   *  （12-04 17:55 真机） */
  const submittable =
    text.trim() !== '' || images.length > 0 || attached.length > 0 || reviews.length > 0

  const submit = (queue = false) => {
    const trimmed = text.trim()
    // running 不拦：插话进 core 的任务队列，当前命令跑完、下一次请求
    // 模型前插进去（send running 时 tasks.push 入队）。用户气泡本地
    // append，Enter 立刻可见，不用等回显
    // 正文可空：只有批阅也能发（方案 §1.7）
    if (!submittable) return
    setText('')
    setImages([])
    // 附件最前 → 批阅块 → 正文（§2：批阅块作为 composeWithAttachments 的 text）
    const payload = composeWithAttachments(composeWithReviews(trimmed, reviews), attached)
    setAttached([])
    onReviewsClear()
    // 新任务状态：这条就是新任务的第一条消息，不进当前流。名字取用户打的字
    // （附件拼在 payload 前面，不能拿它取首行）。Ctrl+Enter 同 Enter——新任务
    // 空闲，排队也是立刻发
    if (branchDraft) onNewBranch(trimmed, payload, images)
    else if (queue) onQueue(payload, images)
    else onSend(payload, images)
  }

  /** 粘贴板里的图 → base64。不拦 e.preventDefault：文本粘贴走默认路径，
   * 只有真的拿到图才动手；截图工具普遍把图同时以 PNG 文件+位图两种形态放
   * 剪贴板，items 会重复命中，用 Set 按文件去重 */
  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>): Promise<void> => {
    if (!controls.imagesEnabled) {
      // 不静默：贴了没反应像坏了。但也别 alert——打断输入流，notice 是聊天语境的反馈
      const items = Array.from(e.clipboardData.items).filter((i) => i.type.startsWith('image/'))
      if (items.length > 0) {
        e.preventDefault()
        onNotice('当前模型不支持图片（换模型或在配置里开启 capabilities.images）')
      }
      return
    }
    const files = new Set<File>()
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile()
        if (file !== null) files.add(file)
      }
    }
    if (files.size === 0) return
    e.preventDefault()
    for (const file of files) {
      if (file.size > MAX_IMAGE_BYTES) {
        onNotice(`图片 ${(file.size / 1048576).toFixed(1)}MB 超过 8MB 上限`)
        continue
      }
      const dataUrl = await readAsDataURL(file)
      // data:image/png;base64,xxxx → { mimeType, data }
      const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
      const mimeType = match?.[1]
      const data = match?.[2]
      if (mimeType === undefined || data === undefined) continue
      setImages((cur) => [...cur, { mimeType, data }])
    }
  }

  return (
    <div className={dragOver ? 'composer dragover' : 'composer'}>
      {images.length > 0 && (
        <div className="attach">
          {images.map((img, i) => (
            <div key={`a${i}`} className="attach-thumb">
              <img src={`data:${img.mimeType};base64,${img.data}`} alt="待发送图片" data-zoom />
              <button
                type="button"
                aria-label="移除图片"
                onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {attached.length > 0 && (
        <div className="attach-files">
          {attached.map((p, i) => (
            <div key={`f${i}`} className="file-chip" title={attachLabel(p)}>
              <span className="file-chip-name">{attachLabel(p)}</span>
              <button
                type="button"
                aria-label="移除附件"
                onClick={() => setAttached((cur) => cur.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {reviews.length > 0 && (
        <ReviewChips reviews={reviews} onOpen={onReviewOpen} onRemove={onReviewRemove} />
      )}
      <textarea
        value={text}
        placeholder={
          branchDraft
            ? '新任务的第一条消息，第一行作名称（Enter 开任务，Esc 取消）'
            : running
              ? '正在跑……（Enter 插话，当前命令跑完后处理；Ctrl+Enter 排队，这一轮跑完再发）'
              : task === undefined
                ? '说点什么（Enter 发送，Shift+Enter 换行）'
                : `对任务「${task}」说点什么（Enter 发送，Shift+Enter 换行）`
        }
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => void onPaste(e)}
        onKeyDown={(e) => {
          // 开分支模式的 Esc = 取消（回到普通输入）
          if (e.key === 'Escape' && branchDraft) {
            e.preventDefault()
            onCancelBranchDraft()
            return
          }
          // 输入法组合期间的 Enter 是「确认候选词」，不是发送。不判断的话
          // 中文输入到一半按 Enter 就把半截话发出去了
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            // Ctrl 与 Cmd 都排队（2026-11-14 用户改定：mac 上按 Cmd 顺手）。
            // metaKey 在 Windows 上是 Win 键，Win+Enter 也排队，无害
            submit(e.ctrlKey || e.metaKey)
          }
        }}
      />
      {/* **左边状态、右边控件+发送**（`justify-between`，右侧 `justify-end`）。
          右侧顺序：推理深度 → 模型 → 发送。原来发送按钮在最左，控件离手最远，
          而它们是每轮都要瞄一眼的东西 */}
      <div className="bar">
        {/* 耗时统计与上下文按钮是**两个并列的 flex 子项**，不是一个 span 里的
            两段文字。挤在一起的话窄侧栏下按钮会被推到第二行（460px 实测）：
            现在耗时那段可收缩加省略号，按钮 flex:none 永远单行完整 */}
        {view.lastTiming && (
          <span className="usage">
            首字 {fmtMs(view.lastTiming.ttftMs)} · 总 {fmtMs(view.lastTiming.totalMs)} · ↑
            {fmtTok(view.lastTiming.inputTokens)} ↓{fmtTok(view.lastTiming.outputTokens)}
          </span>
        )}
        {/* 上下文面板入口：**无条件渲染**（2026-11-03，原来 contextTokens > 0
            才渲染——冷启动进不去面板，历史摘要开关也不可达）。数据后到：
            环和数字等有了再显示，按钮本身先在 */}
        <button type="button" className="usage-ctx" title="上下文分区分析" onClick={onOpenRegions}>
          {/* 环无条件（2026-11-03 用户要求：冷启动也占位）；窗口没定下来
              （contextWindow=0）时除零，那条才保留条件 */}
          {controls.contextWindow > 0 && (
            <ContextRing ratio={view.contextTokens / controls.contextWindow} />
          )}
          {/* 字和数字包在同一个 span 里：分成两个 flex 子项会多出 gap */}
          <span>
            <span className="bar-word">上下文 </span>
            {view.contextTokens > 0 && fmtTok(view.contextTokens)}
          </span>
        </button>
        {/* 缓存倒计时（12-11 冻结例外，当晚改紧凑式挪到上下文按钮之后）：
            显示距下次全价重写还有多久。「挂起的工具」从 items 派生——有
            已发出未返回的 tool_call 时是工具执行/等审批态，照常倒数而不是满值 */}
        <CacheCountdown
          anchor={view.cacheAnchorAt}
          ttlMs={controls.cacheTtlMs ?? 0}
          running={running}
          pendingTools={view.items.some((it) => it.kind === 'tool' && it.endedAt === undefined)}
        />
        {/* 记忆面板入口：无条件渲染。历史上它是唯一冷启动可达的入口
            （reflect-trigger.md §3.1）；2026-11-03 起上下文按钮同样无条件，
            但记忆先例的形状保留 */}
        <button type="button" className="usage-ctx" title="记忆面板" onClick={onOpenMemory}>
          <i className="codicon codicon-database" aria-hidden="true" />
          <span className="bar-word">记忆</span>
        </button>
        <CurrentFileButton
          editor={activeEditor}
          root={folder}
          attached={attached}
          onAdd={(a) =>
            setAttached((cur) =>
              cur.some((x) => attachLabel(x) === attachLabel(a)) ? cur : [...cur, a],
            )
          }
        />
        <div className="bar-right">
          {/* 审批三态（2026-11-04 拍板）：每次询问=弹卡等人（默认）；
              一律拒绝=ask 立即按超时拒（模型读到「无人处理，非用户拒绝」，
              卡不生成）；一律放行=触发即放行。跟分支走（各分支独立） */}
          <Menu<Attendance>
            icon={
              controls.attendance === 'attended'
                ? 'person'
                : controls.attendance === 'unattended'
                  ? 'circle-slash'
                  : 'unlock'
            }
            cls="approval-toggle"
            ariaLabel="审批"
            label={
              controls.attendance === 'attended'
                ? '询问'
                : controls.attendance === 'unattended'
                  ? '拒绝'
                  : '放行'
            }
            title={
              task === undefined
                ? '审批：每次询问=弹卡等你；一律拒绝=不弹卡全拒；一律放行=不弹卡全放'
                : `分支「${task}」的审批（各分支独立）`
            }
            options={[
              {
                key: 'attended',
                label: '询问',
                selected: controls.attendance === 'attended',
                payload: 'attended',
              },
              {
                key: 'unattended',
                label: '拒绝',
                selected: controls.attendance === 'unattended',
                payload: 'unattended',
              },
              {
                key: 'off',
                label: '放行',
                selected: controls.attendance === 'off',
                payload: 'off',
              },
            ]}
            onPick={(mode) =>
              draftPick !== undefined
                ? draftPick.attendance(mode)
                : post({
                    type: 'setAttendance',
                    mode,
                    ...(task !== undefined ? { task } : {}),
                  })
            }
          />
          {/* 模型/深度/预设跟分支走：选择带 task 打到分支 session */}
          <EffortPicker
            effort={controls.effort}
            overridden={controls.effortOverridden}
            running={running}
            task={task}
            {...(draftPick !== undefined ? { onPick: draftPick.effort } : {})}
          />
          <ModelPicker
            current={controls.current}
            models={controls.models}
            running={running}
            task={task}
            {...(draftPick !== undefined ? { onPick: draftPick.model } : {})}
          />
          {/* 预设紧挨模型右侧：它从属于模型，隔开会看不出这层关系。
              没配 presets 的模型整个不渲染，那时这一排跟以前一模一样 */}
          <PresetPicker
            preset={controls.preset}
            presets={controls.presets}
            current={controls.current}
            running={running}
            task={task}
            {...(draftPick !== undefined ? { onPick: draftPick.model } : {})}
          />
          {running ? (
            <button
              type="button"
              className="send-btn is-stop"
              onClick={onStop}
              title="停止（Esc）"
              aria-label="停止"
            >
              <i className="codicon codicon-primitive-square" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              className="send-btn"
              onClick={() => submit()}
              disabled={!submittable}
              title={branchDraft ? '开任务（Enter）' : '发送（Enter）'}
              aria-label={branchDraft ? '开任务' : '发送'}
            >
              <PlaneIcon />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 发送键的纸飞机。**自绘而不是用 codicon-send**：那个字形在字面框里偏右下
 * （放大 4 倍加十字准星看，尾尖几乎压在圆心、机头冲出右边界），而 flex 居中
 * 对齐的是字面框不是视觉重心，怎么调 CSS 都正不过来。自绘的 path 坐标直接
 * 把重心压在 viewBox 正中，顺带能把机身拉长——26px 圆钮里细长的比 codicon
 * 那个偏胖的造型清楚。以后想调角度/长度改 d 即可，不用迁就字体设计。
 */
const PlaneIcon = () => (
  <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14" aria-hidden>
    <path d="M22.2 2.4 2.9 11.4c-.6.28-.55 1.15.08 1.36l6.5 2.2 2.2 6.5c.21.63 1.08.68 1.36.08L22.2 2.4z" />
  </svg>
)

/**
 * 底栏「上下文 X」的环形水位。**用窗口占比，不是预算占比**——页脚那个
 * 数字本来就是按窗口报的，两处口径必须一样，不然同一行里自己打架。
 *
 * 三档变色：<70% 正常、70–90% 橙、>90% 红。贴顶的目录（真实案例：
 * 245.9k / 246k）底栏自己就是红的，不用人去算还剩多少。
 */
const ContextRing = ({ ratio }: { ratio: number }) => {
  const r = 7
  const c = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(ratio, 1))
  const color =
    clamped > 0.9
      ? 'var(--vscode-charts-red, #f85149)'
      : clamped > 0.7
        ? 'var(--vscode-charts-orange, #d18616)'
        : 'var(--vscode-charts-green, #89d185)'
  return (
    <svg className="usage-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden>
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        opacity="0.25"
      />
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - clamped)}
        transform="rotate(-90 9 9)"
      />
    </svg>
  )
}

/** FileReader 的 promise 包装。webview 环境没有 arrayBuffer→base64 的快捷道，
 * dataURL 是最省事且不引依赖的路径 */
const readAsDataURL = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })

/**
 * 复制代码块。成功/失败都在按钮上反馈 1.5s——这段 DOM 是
 * dangerouslySetInnerHTML 渲的，不属于 React 树，就地改文本是最直接的
 * 反馈通道（改完超时还原，不积累状态）
 */
async function copyCode(pre: Element | null): Promise<void> {
  if (!pre) return
  const btn = pre.querySelector('.code-copy')
  const code = pre.querySelector('code')?.textContent ?? ''
  try {
    // clipboard API 在 webview 里来自用户手势时可用；execCommand 兜底
    // 老宿主（Cursor 的 Electron 版本参差）
    if (navigator.clipboard) await navigator.clipboard.writeText(code)
    else throw new Error('no clipboard api')
    if (btn) {
      btn.textContent = '已复制'
      setTimeout(() => (btn.textContent = '复制'), 1500)
    }
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = code
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      if (btn) {
        btn.textContent = '已复制'
        setTimeout(() => (btn.textContent = '复制'), 1500)
      }
    } catch {
      if (btn) {
        btn.textContent = '失败'
        setTimeout(() => (btn.textContent = '复制'), 1500)
      }
    }
  }
}
