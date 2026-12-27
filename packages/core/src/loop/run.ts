import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentEvent } from '../events.ts'
import { LLMStreamError } from '../llm/protocol.ts'
import { resizeImageParts, stripImagesWhenUnsupported, thumbnailDataUrl } from '../llm/resizer.ts'
import type {
  Capabilities,
  FinishReason,
  ImageInput,
  Message,
  Part,
  Request,
  ToolCallPart,
  ToolResultPart,
  Usage,
} from '../llm/types.ts'
import { logRun } from '../runlog.ts'
import { MEMORY_RELATIVE } from '../session/store.ts'
import type { RawSink, Tool, ToolContext, ToolOutput } from '../tools/types.ts'
import {
  type Accumulator,
  accumulate,
  emptyAccumulator,
  finishAccumulator,
  pendingToolCalls,
} from './accumulate.ts'
import {
  type AsyncCue,
  assembleContext,
  emittedSummaries,
  type LiveMessage,
  type Summary,
  type SummaryLite,
  type UnloadedRef,
} from './assemble.ts'
import {
  generateHandoff,
  HANDOFF_MIN_BUDGET_TOKENS,
  HANDOFF_PROMPT,
  type Handoff,
} from './handoff.ts'
import { selectHotWithBodies } from './index-zones.ts'
import { hasPendingToolCalls, hasUnansweredUserInput, normalizeWithOrigin } from './normalize.ts'
import { PrefixBrokenError, type PrefixGuard } from './prefix-guard.ts'
import { isStubMessage, type RegionSizes, regionSizes, regionsEstimate } from './regions.ts'
import { relayHit, relaySave } from './relay-cache.ts'
import {
  findRepeatedSuffix,
  REPETITION_RECOVERY_PROMPT,
  REPETITION_SCAN_CHARS,
  RepetitionDetectedError,
} from './repetition.ts'
import type { StreamEvent } from './retry.ts'
import { activateBeyondFloor } from './summarize.ts'
import {
  inputBudget as budgetOf,
  contextUsage,
  estimateMessageTokens,
  totalInputTokens,
} from './tokens.ts'
import { RESUME_STARVED_PROMPT, replaceLegacyResumePrompts } from './truncation-recovery.ts'
import { unloadMessage } from './unload.ts'

/**
 * 排队的任务，**FIFO**（core-modules.md §7）。
 *
 * 只有 newInput 一个成员。文档原本计划让卸载也走这里，实施时发现不必——
 * 卸载在 `runStep` 里就地做完，卸完接着发请求，不需要退回外层再来一轮。
 */
/**
 * 用户一轮输入的 parts 组装。text 在前图在后——图是「附言」，放前面的话
 * 文本在多模态对齐里的锚点位置会更靠后（按顺序渲染）
 */
export const userParts = (text: string, images?: ImageInput[]): Part[] => [
  { type: 'text', text },
  ...(images ?? []).map((img): Part => ({ type: 'image', ...img })),
]

export type Task = { type: 'newInput'; text: string; images?: ImageInput[] }

export type LoopDeps = {
  /**
   * 发一次请求并把整个流交出来。**已经包过 requestWithRetry**——loop 不认识
   * 协议、不认识 HTTP，测试直接喂一个假的（core-modules.md §10）
   */
  stream(request: Request, signal: AbortSignal): AsyncIterable<StreamEvent>
  tools: Map<string, Tool>
  root: string
  /** 记忆库根（分身任务 = 任务目录；缺省 = root）。bash 注入
   *  SIMPLE_CODE_MEMORY_DIR 给 $SIMPLE_CODE_MEMORY 分流用（memory.ts） */
  memoryRoot?: string
  /** 本会话的 owner（主任务 ''，任务 'task-xxx'）。bash 注入 SIMPLE_CODE_OWNER：
   *  memory search 按它过滤可见段，$SIMPLE_CODE_TASK 派任务时登记父任务 */
  owner?: string
  /** 取走投给本会话的任务回调（task-trunk 规则 12，store.takeTaskResults）。
   *  loop 在每次发请求前取，作为 user 消息追加到末尾 */
  takeTaskResults?: () => string[]
  /**
   * 前缀不变式守卫（prefix-guard.ts）：发请求前核对「这次以上次为前缀」，
   * 压缩点放行一次。不传 = 不守（单测、ephemeral）
   */
  prefixGuard?: PrefixGuard
  /**
   * 发请求前落盘当前历史。step_finish 才落盘的话，工具结果/插话在「已经
   * 发出去、回答还没回来」这段窗口里只在内存——此时 reload/崩溃，重启后
   * 这几条丢了（工具调用被补成「中断」占位），下一次请求与上一次发出的
   * 前缀对不上（2026-09-23 某项目真机，前缀守卫抓到）。
   * 规则：**发出去的必须先在库里**。不传 = 不落（单测、ephemeral）
   */
  checkpoint?: (messages: Message[]) => void
  /**
   * 把上一次响应的真实 usage 与它覆盖的末尾消息锚点落盘（session 的
   * usage_baseline）。loop 不落盘——那是 store 的事；不传 = 不存
   * （单测、ephemeral）。跨 turn 恢复见 LoopContext.usageAnchor 的注释
   */
  saveUsageBaseline?: (usage: Usage, anchor: string) => void
  caps: Capabilities
  /** buildRequest 需要、但 loop 不解释的部分 */
  request: Omit<Request, 'messages'>
  /**
   * 重读 AGENTS.md / notes 索引并更新 deps.request.system。**只允许在
   * 卸载触发点调用**（budget / stale / force——见 unloadIfNeeded）：那时
   * 摘要顶替已把前缀缓存整个作废，换 system 是零边际成本；任何其他时机
   * 调用都会废掉全史 KV 缓存。one session 长会话靠它拿到用户中途改的
   * 约定，不必等 reload（AGENTS.md 本体仍是建会话读一次）。
   * 返回 agentsOverLimit（超限文件与额度）时由本层发提示——deps 自己没有事件通道
   */
  reloadSystem?: () => Promise<
    | undefined
    | {
        agentsOverLimit?: { files: string[]; maxTokens: number }
        noteError?: string
      }
  >
  /**
   * 主动催一次摘要生成（非阻塞）。存根段超线又没有 ready 摘要可顶替时由
   * activateByStubLevel 调——连续使用中 idle 摘要跟不上，存根堆着没人
   * 回收。session 的实现复用 summarizeIdle（自带并发闸）；不给就跳过
   */
  kickSummary?: () => void
  /**
   * 手动压缩（manual）收尾钩子（2026-12-18）：拉段/卸载/摘要进场完成后同步
   * 跑一轮合并，随后本层无条件走一次 applyPendingMerges（内置 O(1) 无活预检）
   * 立刻生效——避免点完手动压缩反而因刚拉进大量 L0 涨到 20k+、要等下次压缩点才降。
   * 仅 manual 路径调；常规运行路径不阻塞主请求。
   */
  mergeAfterCompact?: () => Promise<void>
  /** 时钟，计 request_timing 用。生产是 Date.now，注入是为了测试能钉死数值 */
  now: () => number
  maxIterations: number
  /**
   * 工具原始输出的落盘句柄工厂（design.md §9.3 第 ① 层）。
   * 不传就是不落盘——ephemeral session 和大多数单测走这条路。
   */
  rawSink?: (toolCallId: string) => RawSink
  /** 权限审批（approval.md §4.1）。不传 = 无审批（工具放行），测试/ephemeral 走这条 */
  requestApproval?: ToolContext['requestApproval']
  /** 视觉转述副模型。不传 = view_image 走老路（图直给，出口换占位） */
  visionRelay?: ToolContext['visionRelay']
  /** 后台进程登记簿（bg.ts）。不传 = 不记账，同 requestApproval 的注入模式 */
  bg?: ToolContext['bg']
  /**
   * 上下文卸载（design.md §9.4）。不传就不卸载——ephemeral session 天然
   * 如此（没有 store 就没地方存原文），跟 rawSink 一个模式。
   */
  memory?: MemoryDeps
}

export type MemoryDeps = {
  contextWindow: number
  /**
   * 保底区的比例上限：保底 = min(floorTokens, 预算 × 这个比例)（2026-09-28
   * 由 max 改 min）。键名沿用旧值（schema 的 unloadTargetRatio）——四趟车
   * 触发即保底区外全卸，没有「压回某个比例」的目标了
   */
  targetRatio: number
  /**
   * 距上次响应超过它就视缓存已死，预算没超也压到 target（提案 §12）。
   * per-model 配置（`modelSpec.cacheTtlMs`），缺省 3 小时——那里的注释写了
   * 为什么往大了给
   */
  cacheTtlMs: number
  /** 时钟。生产是 Date.now，注入是为了测试能钉死「距上次响应多久」 */
  now: () => number
  /**
   * 上次模型响应结束的时刻。null = 本进程还没有过响应（刚启动），此时不判
   * stale——宁可漏判不误判，见 isCacheStale 的注释
   */
  lastResponseAt: () => number | null
  /** 流结束时记录响应时刻。和 lastResponseAt 配对，cacheTtlMs 的那一端 */
  markResponded: () => void
  /**
   * 保底区的大小，**按 token 算，不按 turn 算**（提案 §11.5）。最近这么多
   * token 的原文一个字不动。
   *
   * 原来是「整个当前 turn」，那等于没有上限——turn 多大它多大，实测最大的
   * turn 有 152,125 token（§8.1）。「一个 turn 有 100 个 step 就卸不动」正是
   * 这么来的。理由和 §8.3 拒绝「保 N 个 turn」是同一个：**turn 不是尺寸稳定
   * 的单位**（p90/p50 = 11 倍）。
   */
  floorTokens: number
  /**
   * 估算 → 真实的换算系数（regions.ts usageRatio，本会话最近一次拿到 usage
   * 的请求算出来的）。floorTokens 是真实 token，量它的是估算，比较前额度
   * 除以它。只在压缩点被读（卸载/进场画线），系数每请求变也不
   * 碰前缀不变式。缺省 = 1（不校准；测试夹具与没有 usage 的场合）
   */
  tokenRatio?: () => number
  /**
   * 预算之外再留的余量，见 inputBudget。
   *
   * 做成注入而不是 loop 里的常量：system prompt 和工具定义每轮都发，但它们
   * 不在 `ctx.messages` 里，`contextUsage` 看不见——余量主要就是为它们留的，
   * 而它们多大只有上层知道。顺带让测试能把它设成 0，用几百 token 的小窗口
   * 就能验证预算逻辑
   */
  safetyMargin: number
  /** normalizeHistory 增删消息后同步归属数组（提案 §1.5 补记） */
  remap: (origin: (number | null)[]) => void
  /** 命令首行的截断上限（输出整块清空，不用它） */
  keepHeadChars: number
  /** 工具输入输出超过这么多字符才裁。低于它原样保留（提案 §4.2） */
  clipThresholdChars: number
  /**
   * 把这些下标的消息标记为已卸载（原文留库），返回各自的归档路径和 turn 归属。
   * 下标对齐 `ctx.messages`。
   *
   * **turn 归属是要的**：摘要按 turn 生效（§9.5 的原子边界），而 `ctx.messages`
   * 是纯数组，光看它分不出哪几条属于同一个 turn
   */
  unload: (indices: number[]) => UnloadedRef[]
  /**
   * 把这些 step 标为冷。**和 unload 分开调**：出局是位置决定的（§11.5），
   * 但 step 里裁剪后一个字不变的短消息不进 unload 的 indices——给它们也存
   * 一份原文就是往库里写一模一样的两行。
   *
   * 纯文本 step 一条都不进 indices，全靠这个入口标冷；它们出局的收益也不在
   * 裁剪，在于**摘要能顶替它们**
   */
  markCold: (stepIds: number[]) => void
  /** 卸载生成的存根登记给 store，不进归档（原文已在）。见 Store.markStubs */
  markStubs: (stubs: Message[]) => void
  /**
   * 启用这个 turn 的 L0 摘要，返回是否真的启用了（摘要 ready 才启用）。
   * false 就走 3a 的截断存根——§9.7 的降级路径。
   */
  /** 启用该 step 的 L0 摘要。head 和归档路径由 store 自己从库里取（见 headOfStep） */
  activateSummary: (stepId: number) => boolean
  /** 可见的全部摘要行（含离场的、已被替代的）。进场判定要用离场的 ready 行 */
  summaries: () => Summary[]
  /** 进场判定只需要轻量列（不读 text/head/archive_path）。没传 = 回落 summaries() */
  summariesLite?: () => SummaryLite[]
  /** 只取在场行，拼装用（大库每步省掉几次全表读）。没传 = 回落 summaries()
   *  （测试替身）——拼装自己按 inContext 过滤，两者渲染结果一样 */
  inContextSummaries?: () => Summary[]
  /** recall 线索行（cue.ts）：turn → 成品行。装配渲染的唯一数据源，
   *  落库在 send 入口、算一次冻结——在这里现算会破前缀（重装配字节要一致） */
  cues: () => ReadonlyMap<number, readonly string[]>
  /** 轮内注入：stepId → 锚点（async_cues）。同 cues，落库冻结、装配渲染 */
  asyncCues?: () => ReadonlyMap<number, AsyncCue>
  /**
   * 发请求前问一次：touch 结果到了就锚在这里落库（每步至多一次，没到就
   * 等下一个 step）。只在末条是工具结果时问——模型已经开始动手，危险动作
   * 都在这之后（recall-llm-selector.md §4）
   */
  offerAsyncCue?: (anchor: { turnId: number; stepId: number; after: number }) => void
  /** 这几条摘要的叶子正文，按 summary id。查不到的不在返回值里（走温区渲染） */
  leafBodies: (summaries: Summary[]) => Map<number, string>
  /** 热区固定留几条展开正文（schema.ts 的 hotLeaves，默认 4） */
  hotLeaves: number
  /** 热区正文 token 上限（schema.ts 的 hotTokens，默认 1800）；超出从最老收缩 */
  hotTokens: number
  /** false = 摘要不进装配（summary-on-demand.md，压缩换召回）。生成/合并/
   *  落盘照旧，只是发请求的上下文里没有索引区成员。**函数不是值**（2026-11-03）：
   *  上下文面板的开关切换后下一轮就要生效，deps 是构造时快照，值传过去就死了 */
  summaryInContext?: () => boolean | undefined
  /** 已卸载 step id 集合（官方口径，store.ts unloadedSteps 同款）。lean 装配按它滤
   *  「已卸载 step 的全部消息」——对话文字没有存根标记，只有身份能判。
   *  没传 = 回落 isStubMessage 文本判据（fixture/ephemeral） */
  unloadedSteps?: () => Set<number>
  /** 取走「合并待压缩」标记（一次性）。true = 这次请求按压缩点处理（见
   *  unloadIfNeeded 的触发条件）——任务合并还俗改写了前缀，改写合法性由
   *  这一趟压缩的车票背书 */
  consumeMergePending?: () => boolean
  /** 有没有别的会话合回的段等着拉（task-trunk 规则 5）。只在压缩点拉；自己不触发
   *  压缩，唯一例外是会话第一个请求（见 unloadIfNeeded） */
  pullPending?: () => boolean
  /** 压缩点内调：把可拉的段的摘要复制成自己的（前缀已放行），返回行数 */
  pullSegments?: () => number
  /**
   * 给内存历史配上 turn 归属。
   *
   * 由 store 提供而不是 loop 自己数：归属规则（老消息保留原归属、新增的算当前
   * turn）在 store.save 里已经有一份，两处各写一遍迟早对不上，而对不上的现象是
   * 摘要盖错 turn——context 里某一轮凭空消失或重复，不报错
   */
  withTurns: (messages: Message[]) => LiveMessage[]
  /**
   * 记一行「这次请求四个区各占多少」。**纯诊断，不参与任何判断**——参与了
   * 就得管它写失败怎么办，而它是给人调比例看的，掉几行无所谓。
   *
   * 做成注入而不是 loop 自己写文件：loop 层不碰 fs（`rawSink` 同一个模式）
   * `real` 见 Store.recordRegions：响应回来后才知道，所以在尝试结束时写
   */
  recordRegions: (sizes: RegionSizes, budget: number, real: number | null) => void
  /** applyPendingMerges 剪掉存根后同步缩 store 的归属数组（见 Store.pruneMessages） */
  pruneMessages: (indices: number[]) => void
  /**
   * 生效待应用的合并（§9.1「生效」），返回被换出 context 的 turn 集合。
   * 空集 = 没有待生效的
   */
  applyMerges: () => Set<number>
  /** applyMerges 之后修剪内存存根，turn 归属缓存跟着缩 */
  /** 超预算预压缩交接：读取当前 owner 的交接快照（null = 无）。可选，单测不传即不启用 */
  handoff?: () => Handoff | null
  /** 写入/覆盖当前 owner 的交接快照。提供它即开启 over 压缩前的预压缩交接 */
  saveHandoff?: (handoff: Handoff) => void
  /** 清空当前 owner 的交接快照（stale 压缩点、任务关闭、或新 over 交接失败时） */
  clearHandoff?: () => void
}

export type LoopContext = {
  messages: Message[]
  tasks: Task[]
  deps: LoopDeps
  signal: AbortSignal
  /** 本轮以错误收尾时的最后一句话（顶层 catch 写，finishTurn 落库）。正常结束为 undefined */
  lastErrorMessage?: string
  /**
   * 插话软中断的持有者（可变）。session 在排队路径 fire 当前这把并换新，
   * 每次工具执行取 `.current.signal`——fire 只命中当时正在跑的那一个工具，
   * 批次里后续工具拿到的是换新后的。bash 用它把执行中的命令转后台
   * （不杀），详见 ToolContext.interjectSignal
   */
  interject?: { current: AbortController }
  /**
   * 模型上一轮为什么停。四条件退出要看它，第一轮是 undefined。
   *
   * 显式写 `| undefined` 而不是只靠 `?`：截断续写要把它清掉表示"已消费"，
   * 而 exactOptionalPropertyTypes 下可选属性不能赋 undefined
   */
  lastFinish?: FinishReason | undefined
  /** 已经**连续**因为输出被截断而续写了几次（有一步不需续写即清零）。见 resumeAfterTruncation */
  resumeCount?: number
  /** 当前 turn 因正文重复自动重发了几次；轮结束后由 session 新建 ctx 归零 */
  repetitionRetries?: number
  /**
   * 这一轮是不是报错结束的（抛异常、跑满 maxIterations、截断续写用尽）。
   * session 据此给轮记 end_state='error'，下一次 send 续进这一轮
   * （turn-resume.md）。只作陈述的 error 事件（安全拒答说明、AGENTS 超限
   * 提示）不算——轮是正常结束的。任务跑超也不算：续进去还是同一个错
   */
  failed?: boolean
  /**
   * 上一轮 API 返回的真实 usage，预算判断的基线（tokens.ts 的 contextUsage）。
   * 第一轮是 undefined，那时全靠估算——历史短，估错也撞不到窗口。
   */
  lastUsage?: Usage | undefined
  /**
   * `lastUsage` 覆盖到**拼装后那份**的哪个下标为止。它之后的算「新增」，要估算。
   *
   * **坐标系是 `assembleForRequest(ctx)` 的结果，不是 `ctx.messages`**——和
   * `currentUsage` 遍历的那个数组必须是同一个，两者错开就是在拿 A 的下标切
   * B 的数组。usage 描述的本来就是「发出去的那份」，按它的长度记最直接。
   *
   * 一度记成 `ctx.messages.length`，配上照着内存历史遍历的 `currentUsage`
   * ——两处都是内存坐标系，自洽，但量的是根本没发出去的东西：被摘要顶替的
   * live 消息（§4.1）留在内存里却不进请求，全被当成用量。实测 542,938 字符
   * 的 live 消息全落在生效摘要的覆盖范围内，把 126k 的真实上下文顶过 238,000
   * 的预算，隔一阵就误归档一次。
   *
   * 更早还错过一次方向相反的（5b63f04）：下标记的是拼装后长度、遍历走内存
   * 历史。**两个坐标系并存就会反复出这种错，所以现在统一到拼装后那份**
   */
  usageCoversUpTo?: number
  /**
   * 上一次真实 usage 中包含、但逻辑历史没有的请求级提示的估算量。只从预算基线
   * 扣除，不改 step_finish 携带的真实 usage；下一次没有临时提示的成功请求会清零。
   */
  lastUsageExcludedInputTokens?: number
  /**
   * `lastUsage` 覆盖到的**末尾消息指纹**（usage_baseline 表）。跨 turn 从
   * 库里恢复：ctx 每轮重建，只有 `lastUsage` 的内存态活不过 turn 边界，
   * 新轮首请求会退化成全量估算——6.2-sol 实测真实 276,598 被估成 455,243
   * （1.65 倍），轮末第一句话就误触发 budget 压缩（2026-11-20 真机）。
   *
   * 存指纹而不是下标：装配数组随摘要顶替/卸载变化，下标跨轮不可靠；
   * 找不到指纹就退回全量估算（和没有基线时一样，安全方向）
   */
  usageAnchor?: string | undefined
  /**
   * 本次请求发出那份的末尾消息锚点（streamWithOverflowRecovery 在发请求时
   * 记下，runStep 收到响应后用来落基线）。和 usageAnchor 的区别：这个是
   * 「刚发出去的」，那个是「上次响应的基线」，两者在收到响应后对齐
   */
  lastRequestAnchor?: string | undefined
  /**
   * 最近一次真正发出去的那份请求的**估算**总量（与面板/regions.jsonl 同一把
   * 尺子：regionSizes 各区之和）。只给 llm_usage 日志用——和响应里的真实
   * usage 记在同一行，估算误差才对得上（2026-09-28：面板与底栏数字对不上，
   * 真实 usage 既不落库也不进日志，无从对拍）
   */
  lastEstimate?: number
  /**
   * 本 turn 触发过死循环熔断。熔断的 result 会落进历史（模型下一轮看得到
   * 原因和出路），但 turn 本身到此为止——不终止的话，模型无视熔断文案
   * 继续原样重试就是永动烧 token（merge-e2e 的无限 mock 转满 500 轮
   * maxIterations 实测过这个坑）
   */
  doomed?: boolean
  /**
   * visionRelay 的转述缓存（图 data → `[视觉转述] …` 成品文本，'' = 失败）。
   * 可变状态和 lastUsage 一个模式：loop 内逐轮累积。缓存住的意义
   * 是发送出口（assembleForRequest → stripImagesWhenUnsupported）是同步的，
   * 转述这种异步活只能提前一步在这里做完；'' 也算命中——失败不重试，
   * 出口兜底占位符。
   * 这层随 session 重建清零；跨重建的持久命中走盘上层（relay-cache.ts，
   * relayPendingImages 里查）——旧图不再每次重建后重述一遍
   */
  relayCache?: Map<string, string>
}

/**
 * 输出被截断后最多续写几次。
 */
const MAX_RESUME = 3

/** 正文循环最多自动重发两次；第三次仍循环就交给用户。 */
const MAX_REPETITION_RETRIES = 2

/**
 * 顶层入口。**任何未分类的错误都不能让进程崩**（design.md §5.2 第四条地基）：
 * 发一个 error 事件然后正常结束，turn 完了但进程还活着。
 *
 * 清理收口在 finally。成功、中断、报错三条路径都要补未配对的 tool_result，散在三个 return
 * 前面早晚漏一个。
 */
export async function* run(ctx: LoopContext): AsyncIterable<AgentEvent> {
  try {
    yield* runLoop(ctx)
  } catch (error) {
    // 用户停止：在途 await 抛的 AbortError 是停止的回声，不是错误
    // （2026-10-29：面板在「已中断」上面多一条「AbortError: …」，runlog
    // 的 error 计数混进停止）。停止本身由 session 记 ev=interrupt
    if (ctx.signal.aborted) return
    ctx.failed = true
    // LLMStreamError 带 ProtocolError detail（kind/retryable/retryAfterMs，
    // message 是协议层写给用户看的人话）。String(error) 会把它抹成
    // 'Error: xxx' 且丢掉分类——UI 就没法区分「换 key」和「等等再试」
    // PrefixBrokenError（2026-11-06 三缺口补全之一）：带 kind 走 UI 的红色
    // notice 样式——裸 message 是灰条，用户看不出 loop 为什么停（fork 覆盖
    // 事故真机：turn 中途守卫炸，用户只看到面板静下来）
    if (error instanceof PrefixBrokenError) {
      ctx.lastErrorMessage = error.message
      logRun({
        ev: 'error',
        folder: ctx.deps.root,
        message: error.message,
        kind: 'prefix_broken',
        retryable: false,
      })
      yield { type: 'error', message: error.message, retryable: false, kind: 'prefix_broken' }
      return
    }
    if (error instanceof LLMStreamError) {
      logRun({
        ev: 'error',
        folder: ctx.deps.root,
        message: error.detail.message,
        kind: error.detail.kind,
        retryable: error.detail.retryable,
      })
      yield {
        type: 'error',
        message: error.detail.message,
        retryable: error.detail.retryable,
        kind: error.detail.kind,
      }
      return
    }
    logRun({
      ev: 'error',
      folder: ctx.deps.root,
      message: String(error),
      retryable: false,
      // 观测（2026-11-28，Windows 真机 RangeError）：原记 String(error) 把栈丢了，
      // 「Maximum call stack size exceeded」只有一行没法定位。截前 12 帧，够看调用链
      ...(error instanceof Error && error.stack
        ? { stack: error.stack.split('\n').slice(0, 12).join('\n') }
        : {}),
    })
    // fd 压力观测（2026-11-04 真机日志）：EBADF/EMFILE/流错误同窗连环，
    // 指向进程 fd 峰值。出错瞬间数一次 /dev/fd——下次日志看曲线是持续
    // 爬升（泄漏）还是锯齿摸顶（峰值）。fd 耗尽时 readdir 自身也会失败，
    // 失败记 -1，不拦本来的错误上报
    if (/EBADF|EMFILE|reading 'on'/.test(String(error))) {
      let fdCount = -1
      try {
        fdCount = readdirSync('/dev/fd').length
      } catch {
        // 保持 -1：这条观测不许产生新错误
      }
      logRun({ ev: 'fd_pressure', folder: ctx.deps.root, fd: fdCount })
    }
    yield { type: 'error', message: String(error), retryable: false }
  } finally {
    // 中断落在流里时，已经攒下的 tool_call 可能一个结果都没有。不补占位的话
    // 下一轮请求缺配对直接 400，而且这条历史一直在，之后每轮都 400
    normalize(ctx)
  }
}

/** 外层：一直跑到真的没事做了 */
async function* runLoop(ctx: LoopContext): AsyncIterable<AgentEvent> {
  for (let iteration = 0; iteration < ctx.deps.maxIterations; iteration++) {
    // 排队的任务优先于生成新回复。不需要单独的调度器——每轮结束检查一遍即可。
    //
    // **shift 不是 pop。** core-modules.md §7 写的是「栈」，但用户在 agent
    // 跑的时候连发两条消息时，栈会先处理第二条——模型看到的因果顺序是反的，
    // 且不报错。第 3 步的 unload 要插队就插到队首，不是把结构改成栈
    const task = ctx.tasks.shift()
    if (task) {
      ctx.messages.push({ role: 'user', parts: userParts(task.text, task.images) })
      yield { type: 'input_delivered' }
      continue
    }

    if (ctx.signal.aborted) return

    // 截断续写要排在 shouldExit 前面：'length' 不等于 'tool-calls'，
    // 不拦住的话下一行就直接 return，话说到一半的回答被当成正常结束
    if (needsResume(ctx)) {
      const done = yield* resumeAfterTruncation(ctx)
      if (done) return
      continue
    }

    if (shouldExit(ctx)) return

    // 任务回调（task-trunk 规则 12）：登记者在跑 = 下一个请求就看到。只在
    // 确定要发请求的这里插——轮要结束了（上面 shouldExit）就留给宿主在轮后
    // 插，插在这之前会让模型多答一次，等于被唤醒。追加在末尾，前缀不变
    if (canAppendUser(ctx.messages)) {
      for (const text of ctx.deps.takeTaskResults?.() ?? []) {
        ctx.messages.push({ role: 'user', parts: [{ type: 'text', text }] })
        yield { type: 'task_result', text }
      }
    }

    // 非视觉模型 + 配了 visionModel：发请求前把历史里没转述过的图（用户
    // 贴图 / reload 进来的）转述进缓存——发送出口按缓存把图换成转述文本。
    // 放这里（而不是 send 入口）覆盖全部入图路径：send 直落库、排队 task、
    // 重启恢复的历史；缓存保证一张图只转述一次，切模型也不重述。
    // view_image 不用管——它执行时 output 已经带转述了
    await relayPendingImages(ctx)

    yield* runStep(ctx)
    // 熔断后 turn 收口：result 已落历史（模型下轮可见原因），但不再继续
    if (ctx.doomed) return
  }
  ctx.failed = true
  yield { type: 'error', message: `超过 ${ctx.deps.maxIterations} 轮仍未结束`, retryable: false }
}

/**
 * visionRelay 转述缓存填充（见 LoopContext.relayCache）。失败的图存 ''
 * 一次性了结——每轮重试一个必然再失败的请求，loop 会像 400 卡死一样难看；
 * '' 在出口兜底成占位符，模型至少知道这里原本有图
 */
async function relayPendingImages(ctx: LoopContext): Promise<void> {
  if (ctx.deps.caps.images || !ctx.deps.visionRelay) return
  // 盘上缓存层（relay-cache.ts）：内存 Map 随 session 重建清零，盘上的不清
  // ——live 窗口里的旧图命中即免述（2026-09-24 实测：每张 24s，gemini 不稳
  // 时挂满 120s idle 超时，压缩/切目录后每回重述就是每回白等）
  const cacheRoot = ctx.deps.memoryRoot ?? ctx.deps.root
  ctx.relayCache ??= new Map()
  const pending: { data: string; mimeType: string }[] = []
  for (const msg of ctx.messages) {
    for (const part of msg.parts) {
      if (part.type !== 'image' || ctx.relayCache.has(part.data)) continue
      const hit = relayHit(cacheRoot, part.data)
      if (hit !== undefined) {
        ctx.relayCache.set(part.data, hit)
        continue
      }
      if (pending.every((img) => img.data !== part.data)) pending.push(part)
    }
  }
  if (pending.length === 0) return
  const relay = ctx.deps.visionRelay
  const texts = await Promise.all(
    pending.map(async (img) => {
      try {
        // ctx.signal 传下去：用户点停止要能打断挂住的转述（曾经的孤儿
        // signal 打不断，见 makeVisionRelay 注释）；catch 存 '' 一次了结
        return `[视觉转述] ${await relay(img, '', ctx.signal)}`.trim()
      } catch {
        return ''
      }
    }),
  )
  pending.forEach((img, i) => {
    ctx.relayCache!.set(img.data, texts[i] ?? '')
    // '' 内部跳过：失败只留内存层，下个 session 还能重试（见 relay-cache.ts）
    relaySave(cacheRoot, img.data, texts[i] ?? '')
  })
}
/** bash 工具结果尾部的时间戳：〔14:03〕（本地时区，24 小时制）。
 *  只留时间不留星期（t210017 拍板）：连续工作只需要时间。跨天事件由
 *  session.send 的日期变更告知显式给（daySwitchNotice，t210020 拍板：
 *  冷启动也不带，同日重启的历史锚点由上下文自带） */
function nowStamp(): string {
  const d = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * 剥机制附加物再比较：bash 尾部时间戳（nowStamp，t20908）与第 2 次提醒段
 * ——它们不是模型可见的真实结果差异（跨分钟的时间戳、每次都有的提醒），
 * 不剥的话「结果一致」会被它们断链，熔断数不满 3。
 */
function stripMechTail(s: string): string {
  return (s.split('\n\n[SC 提示]')[0] ?? s).replace(/\n〔\d{2}:\d{2}〕$/, '')
}

/**
 * 这一轮模型调工具了吗——**看消息里有没有 tool_call，不看 finish reason**。
 *
 * finish reason 不可信（见 runLoop 内的注释），踩过坑的判据只看消息内容。
 */
function lastTurnCalledTools(messages: Message[]): boolean {
  const lastAssistant = messages.findLast((msg) => msg.role === 'assistant')
  return lastAssistant?.parts.some((part) => part.type === 'tool_call') ?? false
}

/**
 * 输出被 max_tokens 砍断了，而且这一轮**没有调工具**。
 *
 * 调了工具就不续写：工具结果回填之后模型本来就会接着说，再塞一条续写指令
 * 是多余的，还会让模型以为自己被打断了两次。
 */
const needsResume = (ctx: LoopContext): boolean =>
  ctx.lastFinish === 'length' && !lastTurnCalledTools(ctx.messages)

/**
 * 输出被截断时**续写而不是直接结束**：
 * 追加一条要求模型接着说的消息，被截断的那条 assistant 消息**保留在历史里**，
 * 模型从断点处继续。
 *
 * 注意**不能参数一字未改地重发整个请求**：参数没变，几乎必然再次截断，
 * 白烧重试的钱最后还是报错。我们没做「先提 max_tokens 静默重试一次」这层——
 * 配置里的 maxTokens 经过 zod 的 default 之后就分不清是用户写的还是默认值了，
 * 没有那个信息就没法照做。要补的话得先让 config 层保留原始值。
 *
 * 返回 true 表示已经没救了，调用方该结束。
 */
async function* resumeAfterTruncation(ctx: LoopContext): AsyncGenerator<AgentEvent, boolean> {
  const attempt = (ctx.resumeCount ?? 0) + 1
  if (attempt > MAX_RESUME) {
    ctx.failed = true
    yield {
      type: 'error',
      message: `输出连续 ${MAX_RESUME} 次被 max_tokens 截断，已停止续写。把任务拆小一点，或者调大配置里的 request.maxTokens`,
      retryable: false,
    }
    return true
  }

  ctx.resumeCount = attempt
  // 把 lastFinish 清掉：这个"上一轮为什么停"的信息已经被消费了。不清的话
  // needsResume 下一轮还是 true，会一路续写到上限却一个请求都不发
  ctx.lastFinish = undefined
  // 两种截断形态指令不同：「正文中途断」从断点接着写；「零正文被截断」
  // 无正文可接，提示分步推进。原消息仍保留，不另存推理或引导读取（见下）。
  const lastAssistant = ctx.messages.findLast((msg) => msg.role === 'assistant')
  const wroteText =
    lastAssistant?.parts.some((part) => part.type === 'text' && part.text !== '') ?? false
  ctx.messages.push({
    role: 'user',
    parts: [{ type: 'text', text: wroteText ? RESUME_PROMPT : RESUME_STARVED_PROMPT }],
  })
  yield { type: 'truncated', attempt, limit: MAX_RESUME }
  return false
}

/**
 * 措辞语义：
 *
 * > Output token limit hit. Resume directly — no apology, no recap of what you
 * > were doing. Pick up mid-thought if that is where the cut happened.
 * > Break remaining work into smaller pieces.
 *
 * 三句都有用：不许道歉和复述是因为那会再烧掉一截输出；「从断点接着说」是
 * 因为模型的默认反应是重新开一段；「把剩下的拆小」是防止下一轮又被截断。
 */
const RESUME_PROMPT =
  '输出被长度上限截断了。直接接着写，不要道歉、不要复述已经说过的内容。' +
  '如果是在句子中间断的，就从断的地方继续。把剩下的工作拆成小块，避免再次被截断。'

/**
 * 退出条件是四个条件的合取，**不是 `toolCalls.length === 0`**。
 *
 * ## 为什么不能只看 finish reason
 *
 * `lastFinish !== 'tool-calls'` 看起来已经表达了「模型不打算调工具了」，
 * 于是后面两项像是重复判断。**不是。finish reason 本身就不可信**：
 *
 * provider 说 `stop` 却带着 tool_call 是**实际会发生**的，而且有两段后果，
 * 我们原来只挡住了前一段：
 *
 * 1. 工具没执行 → 下一轮请求缺配对直接 400，而且这条历史一直在，每轮都 400
 * 2. **工具执行了、结果也回填了，但 loop 认为没事做直接退出——
 *    tool_result 永远没发给模型**。agent 干完活不汇报，全程不报错
 *
 * 第 2 段是 `lastTurnCalledTools` 挡的：这一轮只要调过工具，就必须再发一轮
 * 把结果给模型看。
 *
 * `hasPendingToolCalls` 挡的是孤儿**藏在更早消息里**的情况——
 * `lastTurnCalledTools` 只看最后一条 assistant 消息，看不见它。第 1 步的历史
 * 由 loop 自己产生，出不了那种形状；第 2 步从 SQLite 载入之后形状就不受我们
 * 控制了。变异检验确认过：没有那条测试的话，删掉这一项全绿。
 *
 * ## 最后一项也容易漏
 *
 * 用户在 agent 跑的时候插一句话，没有 `hasUnansweredUserInput` 的话 loop
 * 会认定「没有 tool call 了，结束」，**那条消息直接被丢掉，不报错**。
 */
function shouldExit(ctx: LoopContext): boolean {
  return (
    ctx.lastFinish !== undefined &&
    ctx.lastFinish !== 'tool-calls' &&
    !lastTurnCalledTools(ctx.messages) &&
    !hasPendingToolCalls(ctx.messages) &&
    !hasUnansweredUserInput(ctx.messages)
  )
}

/** 末尾能不能接一条 user 消息：不能插在 tool_call 与它的结果之间（结果还没
 *  回来的 assistant 末条）。空历史、user/tool 末条、纯文本回答之后都行 */
export function canAppendUser(messages: readonly Message[]): boolean {
  const last = messages.at(-1)
  return (
    last === undefined ||
    last.role !== 'assistant' ||
    !last.parts.some((p) => p.type === 'tool_call')
  )
}

/**
 * 内层：消费一个流到底，再串行跑完它要的工具。
 *
 * 没有返回值。文档里画的是三态 `continue | stop | unload`，但三个都不需要
 * 返回值表达：stop 是冗余的（`runLoop` 每轮开头已经查过 `signal.aborted`，
 * 变异检验确认过改成恒返回 continue 全绿），而 unload **不需要退回外层**
 * ——它在这一步里就地做完，卸完接着发请求，外层不必知道发生过卸载。
 */
async function* runStep(ctx: LoopContext): AsyncIterable<AgentEvent> {
  // 无条件过一遍。防的三件事都是「不报错但这条历史一直在，之后每轮都 400」
  normalize(ctx)

  // 卸载排在 normalize 之后、发请求之前：估算要基于干净的历史（孤儿
  // tool_call 会让它偏），而卸载完还要重新组装 request
  //
  // 前缀的一切改写（合并生效、卸载、摘要进场、system 重读）都只在这里面的
  // 压缩点发生——前缀不变式（prefix-guard.ts）。原来摘要进场
  // （activateByStubLevel）在这里无条件跑、合并在触发判断之前无条件应用，
  // 摘要器每产出一条，下一个请求的前缀就在中段变一次（2026-09-23
  // request1/request2 实测：113 条只命中前 18 条）
  yield* unloadIfNeeded(ctx)
  if (ctx.signal.aborted) return

  offerAsyncCue(ctx)
  const acc = yield* streamWithOverflowRecovery(ctx)

  // 预算基线的下标在 streamWithOverflowRecovery 里记（发请求那一刻，按拼装
  // 后那份的长度）。这里只推回复——**它是下一轮的「新增」**，所以必须在
  // 记完基线之后进数组
  //
  // 工具名归一（2026-10-22 拍板）：渠道改写形（mcp__client__bash、Bash）
  // 解析成功就改写成注册表规范名，回给模型的历史、UI 工具行、落盘全是干净
  // 名字，模型不会从历史里学到改写形。tool 消息三个协议都只配 id 不带名，
  // 归一 assistant 这一头即两头干净。**必须在 push 之前**：session 的
  // persist 挂在下面的 step_finish 上（早于工具执行），晚了库和归档会先存
  // 一份前缀版，归档按指纹去重又追加一份规范版（turn-018255 实锤）。
  // 真有三段式同名工具时 resolveTool 精确命中，不重写
  for (const call of pendingToolCalls(acc)) {
    const tool = resolveTool(ctx.deps.tools, call.name)
    if (tool && tool.name !== call.name) call.name = tool.name
  }
  ctx.messages.push(finishAccumulator(acc))
  ctx.lastFinish = acc.finish
  // 这一步不需要续写（正常结束或调了工具）= 有进展，续写计数清零：
  // MAX_RESUME 管的是「连续」截断。不清的话整轮累计，长任务里
  // 截断→干活→截断→干活→截断就被停掉（2026-10-24 Terminal-Bench 实测；
  // CC query.ts:1720 每进下一步清零 maxOutputTokensRecoveryCount）
  if (!needsResume(ctx)) ctx.resumeCount = 0
  // 服务端多轮的 usage 是各轮累加的计费量（Usage.serverRounds）：当基线会把
  // 50k 的上下文算成 307k，误触发 budget 卸载改写历史，网关续传校验对不上
  // 就 409（2026-11-14 网关多轮事故）。不当基线＝下一轮全量
  // 估算，和第一轮一样
  ctx.lastUsage = acc.usage.serverRounds ? undefined : acc.usage
  // 锚点跟着**这次真正发出去的那份**末尾走，并落库给下一个 turn 用。
  // 服务端多轮 / 空请求：锚点一并清掉，别让旧锚点配上新 usage
  const requestAnchor = acc.usage.serverRounds ? undefined : ctx.lastRequestAnchor
  ctx.usageAnchor = requestAnchor
  if (!acc.usage.serverRounds && requestAnchor !== undefined) {
    ctx.deps.saveUsageBaseline?.(acc.usage, requestAnchor)
  }
  // 同一次请求：真实 usage（API 计数，底栏打底用的就是它）× 估算（面板用的
  // 字符密度估法）。usage 全 0 = 渠道没报（网关常见），照记——那本身就是信息
  logRun({
    ev: 'llm_usage',
    // 跑着不许换模型（bridge switchModel 早退），deps.request.model 就是
    // 这次请求的模型——原来只能靠同 pid+folder 前一条 llm 行配对
    model: ctx.deps.request.model,
    folder: ctx.deps.root,
    // 本会话的 owner（主任务 ''，任务 task-xxx）——按任务统计 token 的口径
    //（personal-assistant-m2.md §8）。session 侧总传；测试不传则字段缺省
    ...(ctx.deps.owner !== undefined ? { owner: ctx.deps.owner } : {}),
    input: acc.usage.inputTokens,
    cacheRead: acc.usage.cacheReadInputTokens,
    cacheWrite: acc.usage.cacheCreationInputTokens,
    output: acc.usage.outputTokens,
    estimated: Math.round(ctx.lastEstimate ?? 0),
    ...(acc.usage.serverRounds ? { rounds: acc.usage.serverRounds } : {}),
  })
  // 拒答是 HTTP 200、内容为空：不透传的话用户只看到模型「什么都没说」，
  // 为什么被拒全在被丢掉的 explanation 里（Accumulator.refusal 的注释）。
  // 不算错误流：这轮正常结束（无 tool call），只是补一条说明
  if (acc.finish === 'content-filter' && acc.refusal) {
    const { category, explanation } = acc.refusal
    const detail = [category, explanation].filter(Boolean).join('：')
    yield {
      type: 'error',
      message: `模型侧安全拒答——${detail}。本轮已停止，未自动重试或清理历史。切换模型后出现时，可先切回原模型继续。`,
      retryable: false,
    }
  }
  // 缓存寿命的计时起点（提案 §12）。记在流结束而不是发请求前：stale 判断
  // 要量的是「服务端最后一次见到我们是什么时候」，请求发出去服务端还没回话
  // 时缓存状态未定，以响应到达为准
  ctx.deps.memory?.markResponded()
  // 在 push 回复之后算：报的是「下一轮要发多少」，那条回复也要算进去
  yield { type: 'step_finish', usage: acc.usage, contextTokens: currentUsage(ctx) }

  const calls = pendingToolCalls(acc)
  if (calls.length > 0) yield* executeTools(ctx, calls)
}

/**
 * 发一次请求；撞上下文超限就**强制卸载后重发**，而不是直接失败。
 *
 * 这是估算失效时的兜底。主动卸载（`unloadIfNeeded`）靠的是预算判断，而预算里
 * 有估算成分，估算永远可能偏低；偏低的后果就是这里的 400。**两者不能互相替代**：
 * 前者是预防，后者是预防失败后的自救。
 *
 * 都不裸重试原请求，是「先压缩/卸载，再发新请求」：
 * 每次重试之前一定要真的卸掉东西，参数没变就重发必然再次失败。
 *
 * 次数上限 3（有线上案例：1,279 个 session 出现 50+ 次连续失败，
 * 最高 3,272 次，每天浪费约 250K 次调用）。卸到只剩当前 turn 仍然超时会退出——那时已经
 * 没东西可卸了，再试是纯浪费。
 *
 * 救不回来时**抛出去**，由 `run` 的顶层 catch 变成一个 error 事件并结束这一轮。
 */
async function* streamWithOverflowRecovery(
  ctx: LoopContext,
): AsyncGenerator<AgentEvent, Accumulator> {
  let repetitionPrompt: string | undefined
  for (let attempt = 0; ; attempt++) {
    const { request, guardRequest, sizes, budget } = await prepareRequest(ctx, repetitionPrompt)
    // usage 基线使用不含临时恢复提示的逻辑历史坐标；提示已经包含在上一次
    // 请求的真实 usage 中，但不在 ctx.messages 里，不能占掉后续 assistant 的新增位置。
    ctx.usageCoversUpTo = guardRequest.messages.length
    // 锚点同样取逻辑历史（guardRequest）末尾，不取 request 末尾：重复恢复提示
    // 只属于本次发送，下一次请求不会再有，拿它当锚点会永远匹配不上。
    // 落库时机在收到响应后（runStep），这里只记「这次发出去的那份」
    ctx.lastRequestAnchor =
      guardRequest.messages.length === 0
        ? undefined
        : anchorOf(guardRequest.messages[guardRequest.messages.length - 1]!)
    // 先落盘再发（见 LoopDeps.checkpoint）。在守卫之前：守卫拦下也无妨，
    // 落的是合法的 live 历史
    ctx.deps.checkpoint?.(ctx.messages)
    let acc: Accumulator
    let startedAt: number
    let firstAt: number | null
    // 分区在尝试结束时写（finally）：成功带上真实 usage，失败/被拦 real=null。
    // 仍是每次尝试一行，overflow 自救那几次也在
    let real: number | null = null
    try {
      // 前缀不变式：违规抛 PrefixBrokenError，由 run 的顶层 catch 变成
      // error 事件结束本轮（不发出去——发了就是一次全价请求）
      ;({ acc, startedAt, firstAt } = yield* consumeRequest(ctx, request, guardRequest))
      ctx.lastUsageExcludedInputTokens = repetitionPrompt
        ? estimateMessageTokens(userParts(repetitionPrompt))
        : 0
      repetitionPrompt = undefined
      yield {
        type: 'request_timing',
        ttftMs: (firstAt ?? startedAt) - startedAt,
        totalMs: ctx.deps.now() - startedAt,
      }
      // 0 = 渠道没报 usage（网关常见），当没拿到——按 0 缩放会把面板清空。
      // 服务端多轮（serverRounds）的 usage 是各轮累加的计费量，不是这次请求的
      // 上下文大小：写进 regions 会让面板按 real/est 整体放大、tokenRatio 被
      // 夹到 2 把保底区减半（2026-12-15 实测 4 轮报 535k、估算 125k）。
      // 与 lastUsage / usage_baseline 同口径：当没拿到，real=null
      real = acc.usage.serverRounds ? null : totalInputTokens(acc.usage) || null
      return acc
    } catch (error) {
      if (error instanceof RepetitionDetectedError) {
        yield { type: 'restart' }
        repetitionPrompt = nextRepetitionPrompt(ctx, error)
        continue
      }
      if (!isContextOverflow(error)) throw error
      yield* recoverContextOverflow(ctx, attempt)
    } finally {
      ctx.deps.memory?.recordRegions(sizes, budget, real)
    }
  }
}

type PreparedRequest = {
  request: Request
  guardRequest: Request
  sizes: RegionSizes
  budget: number
}

async function prepareRequest(
  ctx: LoopContext,
  repetitionPrompt: string | undefined,
): Promise<PreparedRequest> {
  // 图片缩放只在发出的一份上做（web-tools §2）：库和内存里始终原图，
  // 每轮从库重新组装、重新压，天然幂等——变换发生在出口，源头不动。
  const baseMessages = await resizeImageParts(
    assembleForRequest(ctx),
    join(ctx.deps.memoryRoot ?? ctx.deps.root, MEMORY_RELATIVE, 'image-cache'),
  )
  const messages = repetitionPrompt
    ? [...baseMessages, { role: 'user' as const, parts: userParts(repetitionPrompt) }]
    : baseMessages
  const request: Request = { ...ctx.deps.request, messages }
  // 恢复提示只属于这次发送副本。守卫按逻辑历史检查，提示消费后不会让
  // 下一次请求看起来像删掉了历史消息。
  const guardRequest = repetitionPrompt ? { ...request, messages: baseMessages } : request
  const live = ctx.deps.memory?.withTurns(ctx.messages) ?? []
  const budget = inputBudget(ctx)
  const floorStart = ctx.deps.memory
    ? floorStartIndex(live, floorLimit(ctx.deps.memory, budget))
    : live.length
  const floorSet = new Set(live.slice(floorStart).map((entry) => entry.message))
  const sizes = regionSizes(request, floorSet)
  ctx.lastEstimate = regionsEstimate(sizes)
  return { request, guardRequest, sizes, budget }
}

function nextRepetitionPrompt(ctx: LoopContext, error: RepetitionDetectedError): string {
  if (error.afterTool) {
    throw new LLMStreamError({
      kind: 'doom_loop',
      message: '检测到重复输出，且本轮已经出现工具调用，已停止自动重试以避免重复执行工具。',
      retryable: false,
    })
  }
  if ((ctx.repetitionRetries ?? 0) >= MAX_REPETITION_RETRIES) {
    throw new LLMStreamError({
      kind: 'doom_loop',
      message: `检测到重复输出，自动重试 ${MAX_REPETITION_RETRIES} 次后仍未恢复，已停止本轮。`,
      retryable: false,
    })
  }
  if (!canAppendUser(ctx.messages)) {
    throw new LLMStreamError({
      kind: 'doom_loop',
      message: '检测到重复输出，但当前历史不能安全追加恢复提示，已停止本轮。',
      retryable: false,
    })
  }
  ctx.repetitionRetries = (ctx.repetitionRetries ?? 0) + 1
  return REPETITION_RECOVERY_PROMPT
}

async function* recoverContextOverflow(
  ctx: LoopContext,
  attempt: number,
): AsyncGenerator<AgentEvent, void> {
  // **已经吐出去的事件不撤回。** 超限一般在流开头就报，但即使中途报了，
  // 重发会从头再来一遍——UI 上表现为重复文本，比静默丢失好排查。
  if (attempt + 1 < MAX_OVERFLOW_RECOVERY && (yield* forceUnload(ctx))) return
  // **抛而不是发 error 事件后返回。** 否则外层循环会再次发同样超限的请求。
  throw new LLMStreamError({
    kind: 'context_overflow',
    message:
      '上下文超过模型窗口上限，卸载历史后仍然放不下。' +
      '先再发一条消息（超大的一步会自动出窗）；若反复出现，' +
      '检查该模型 contextWindow 是否大于服务端实际值，或换窗口更大的模型。',
    retryable: false,
  })
}

type RepetitionState = { text: string; sawToolEvent: boolean }

type ConsumedRequest = { acc: Accumulator; startedAt: number; firstAt: number | null }

async function* consumeRequest(
  ctx: LoopContext,
  request: Request,
  guardRequest: Request,
): AsyncGenerator<AgentEvent, ConsumedRequest> {
  const startedAt = ctx.deps.now()
  let firstAt: number | null = null
  let acc = emptyAccumulator()
  const repetition: RepetitionState = { text: '', sawToolEvent: false }
  const requestController = linkAbortSignal(ctx.signal)
  try {
    ctx.deps.prefixGuard?.check(guardRequest)
    for await (const streamEv of ctx.deps.stream(request, requestController.signal)) {
      if (firstAt === null) firstAt = ctx.deps.now()
      const repetitionError = observeRepetition(streamEv, repetition)
      if (repetitionError) {
        requestController.abort(repetitionError)
        throw repetitionError
      }
      const [next, agentEvs] = accumulate(acc, streamEv)
      acc = next
      for (const agentEv of agentEvs) yield agentEv
    }
    return { acc, startedAt, firstAt }
  } finally {
    requestController.dispose()
  }
}

function observeRepetition(
  streamEv: StreamEvent,
  state: RepetitionState,
): RepetitionDetectedError | null {
  if (streamEv.type === 'restart') {
    state.text = ''
    state.sawToolEvent = false
  }
  if (isToolInputEvent(streamEv)) state.sawToolEvent = true
  if (streamEv.type === 'text_start') state.text = ''
  if (streamEv.type !== 'text_delta') return null
  state.text = `${state.text}${streamEv.text}`.slice(-REPETITION_SCAN_CHARS)
  const match = findRepeatedSuffix(state.text)
  return match ? new RepetitionDetectedError(match, state.sawToolEvent) : null
}

function isToolInputEvent(streamEv: StreamEvent): boolean {
  return (
    streamEv.type === 'tool_input_start' ||
    streamEv.type === 'tool_input_delta' ||
    streamEv.type === 'tool_input_end'
  )
}

function linkAbortSignal(parent: AbortSignal): {
  signal: AbortSignal
  abort: (reason?: unknown) => void
  dispose: () => void
} {
  const controller = new AbortController()
  const forward = () => controller.abort(parent.reason)
  if (parent.aborted) forward()
  else parent.addEventListener('abort', forward, { once: true })
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    dispose: () => parent.removeEventListener('abort', forward),
  }
}

/**
 * 卸一轮，返回是否真的卸掉了东西。没卸掉就没必要重发——参数没变，必然再错。
 *
 * 判据是 `unloaded` 事件里的条数，**不能比较 messages 的引用**：
 * `unloadIfNeeded` 末尾的 `normalizeHistory` 无条件返回新数组，比引用的话
 * 一条没卸也会看成"变了"，于是照样重发，熔断变成纯计数（实测：期望 1 次
 * 请求，实际 3 次）
 */
async function* forceUnload(ctx: LoopContext): AsyncGenerator<AgentEvent, boolean> {
  let unloaded = 0
  for await (const agentEv of unloadIfNeeded(ctx, true)) {
    if (agentEv.type === 'unloaded') unloaded += agentEv.count
    yield agentEv
  }
  return unloaded > 0
}

/**
 * 手动压缩（上下文分析面板的按钮，2026-10-17 翻案）：轮外跑一次压缩点。
 * **只在空闲时调**——session.compactNow 把关，跑着的轮自己有压缩点，轮外
 * 再改一份历史就是两个写者。与 stale 车同一套：应用待生效的合并 → 保底区
 * 外全卸 → 摘要进场 → 刷新 system；保底区不动（不走 force）。前缀改写的
 * 放行靠守卫落库的票带到下一次请求，中间隔一次 reload 也认
 */
export async function* compactIdle(ctx: LoopContext): AsyncIterable<AgentEvent> {
  // 同 runStep：估算要基于干净的历史
  normalize(ctx)
  yield* unloadIfNeeded(ctx, false, true)
}

/**
 * 连续几次「卸载后重发」还不行就放弃。
 *
 * 不设上限的话，卸到只剩保底区（`floorStartIndex`）
 * 之后每轮都卸不动，而每轮都要真发一次请求——每天 250K 次浪费调用那种场景。
 */
const MAX_OVERFLOW_RECOVERY = 3

/** 协议层已经把这类错误分好类了（三个协议的 errorKind），这里只认标签 */
const isContextOverflow = (error: unknown): boolean =>
  error instanceof LLMStreamError && error.detail.kind === 'context_overflow'

/**
 * 把内存历史 + 已生效的摘要拼成要发出去的那份（提案 §4.1）。
 *
 * **这是唯一的拼装点。** 原提案说要在 `store.load()` 也拼一次、两处共用纯函数
 * 保持一致，实测下来那是错的：`load()` 的结果是 session 的内存历史，之后每轮
 * `save()` 原样写回库，摘要文本会当成真的 live 消息入库，重启一次多一份
 * （store.ts:load 的注释记了症状）。所以库和内存里始终是 live 原样，摘要只在
 * 「要发出去的那份」里出现，不回流。
 *
 * 没有 memory（ephemeral session、大多数单测）就是原样发，跟卸载一个模式。
 */
function assembleForRequest(ctx: LoopContext): Message[] {
  return replaceLegacyResumePrompts(assembleHistory(ctx))
}

function assembleHistory(ctx: LoopContext): Message[] {
  const memory = ctx.deps.memory
  // 图片降级在出口做（resizer.ts 的 stripImagesWhenUnsupported）：这是
  // 「发出去的那份」的最后一站，之后的消费方（发请求 / 估算 / usage 基线）
  // 看到的都是同一份降级后的。库里和 ctx.messages 永远保留原图
  if (!memory) return stripImagesWhenUnsupported(ctx.messages, ctx.deps.caps, ctx.relayCache)

  // false = 精简上下文（2026-11-03 拍板，summary-on-demand.md 的升级）：
  // 摘要、存根都不进装配，只保常驻区（system 里的动态索引段同时省略，
  // 见 session.ts leanMode）+ floor + live——卸载照旧写库
  // （存根、摘要器、recall 候选面、回放一根毫毛不动），压缩=硬切。
  // 走 summaries.length === 0 的既有分支——它同样过 assembleContext（cue
  // 贴装在那里），planContext 恒等映射后上下文就是纯 live 消息
  const lean = memory.summaryInContext?.() === false
  // 只取在场行：下面各处（planContext / hotSummaryIds）本来就只看 inContext。
  // 有摘要但一条都不在场时会走下面的空分支，渲染与带离场行走下半段一致
  // （planContext 的 active 同样为空）
  const summaries = lean ? [] : (memory.inContextSummaries?.() ?? memory.summaries())
  // 空 summaries 也走 assembleContext（传空摘要）：planContext 在无摘要时
  // 是恒等映射，但 cue 贴装只有它做——提前 return 原样消息的话，新会话
  // （还没有任何摘要、cue 最该工作的时刻）永远看不到线索行
  if (summaries.length === 0) {
    // 精简模式（2026-11-03 拍板；163d010 复盘修正）：装配 = live 去掉
    // 存根行。被切的老消息在库里本来就是存根行（isStubbed）——**过滤它们**，
    // 不要每轮现算 floor：floorStartIndex 从尾按 token 圈，live 一长起点
    // 就滑，装配每轮头部全变（761→765），缓存从第 0 条全灭、prefix-guard
    // 在非压缩点拦截停轮（2026-11-03T06-23-43 现场实证）。过滤是稳定
    // 变换：库不动装配就不动；存根行数只在压缩点（新卸载落存根）变——
    // 那正是前缀的合法改写时机，守卫在那儿放行
    const all = memory.withTurns(ctx.messages)
    // 身份判据优先（2026-11-03 第三次修正）：卸载只裁 tool I/O，对话文字
    // 原样穿过——「已卸载 step 的对话」没有存根标记，靠文本形态永远认不出。
    // unloadedSteps（官方口径，store.ts unloadedSteps 同款）按 stepId 判；isStubMessage
    // 兜底（存根行、跨缝继承段）
    const unloaded = memory.unloadedSteps?.() ?? new Set<number>()
    // 存根判定用 isStubMessage（与 regions 记账同一口径）：通知在
    // tool_result.output / tool_call.command 尾部，光看 text part 会漏掉
    // 绝大多数存根行——第一次实现就漏的（真机：已卸载的照发，
    // 面板 stub 21k 却在场）
    const live = lean
      ? all.filter(({ message, stepId }) => !unloaded.has(stepId) && !isStubMessage(message))
      : all
    const assembled = assembleContext(
      live,
      [],
      new Map(),
      memory.cues(),
      memory.asyncCues?.(),
      memory.handoff?.() ?? null,
    )
    // 硬切提示（2026-11-03 拍板）：切过就在窗口顶部垫一行，让模型知道自己
    // 的历史被切过、够不着的部分怎么捞。装配级消息不进库；N = 被滤掉的
    // 存根行数，库里不动它就不动——不是滑动值
    const cut = all.length - live.length
    if (cut > 0) assembled.unshift({ role: 'user', parts: userParts(leanNotice(cut)) })
    return stripImagesWhenUnsupported(assembled, ctx.deps.caps, ctx.relayCache)
  }
  // 热区窗口只数**真正渲染出来**的 L0（emittedSummaries，见其注释）——
  // 全部在场行都数的话，被遮住的行的进出会推动看得见的降级点
  const emitted = emittedSummaries(memory.withTurns(ctx.messages), summaries)
  // 热区只展开最新几条叶子正文，其余只给键（§4.4 的分辨率梯度）。只读候选
  // 的文件：先取最新 hotLeaves 条，再按 hotTokens 收缩，返回的 bodies 只含
  // 真正留在热区的行。
  // 这里刻意不除每请求的 tokenRatio：assembleHistory 每发都跑，hotTokens 随
  // ratio 抖动会在非压缩点改变热区条数、触发 PrefixBrokenError（前缀不变式）；
  // ratio 校准只在后台 mergeWhileDue 选保护区时做。
  const { bodies } = selectHotWithBodies(
    emitted,
    { hotLeaves: memory.hotLeaves, hotTokens: memory.hotTokens },
    memory.leafBodies,
  )
  return stripImagesWhenUnsupported(
    assembleContext(
      memory.withTurns(ctx.messages),
      summaries,
      bodies,
      memory.cues(),
      memory.asyncCues?.(),
      memory.handoff?.() ?? null,
    ),
    ctx.deps.caps,
    ctx.relayCache,
  )
}

/**
 * 轮内注入（touch）的锚点：末条（工具结果）所在 step 的第几条之后。条数按 live
 * 里同 stepId 的消息数——与 planContext 的 step 块同口径，渲染时 block.slice
 * 切的就是这个位置
 */
function offerAsyncCue(ctx: LoopContext): void {
  const memory = ctx.deps.memory
  if (!memory?.offerAsyncCue) return
  const live = memory.withTurns(ctx.messages)
  const last = live.at(-1)
  if (last?.message.role !== 'tool') return
  const after = live.filter((entry) => entry.stepId === last.stepId).length
  memory.offerAsyncCue({ turnId: last.turnId, stepId: last.stepId, after })
}

/**
 * 到阈值就卸载最老的消息，直到降回 target（design.md §9.4）。
 *
 * 完整流程文档写的三步（第 3b-2 步起三步齐了）：
 *
 * ```
 * 1. applyPendingMerges()          ← §9.1 生效，见下面那个函数
 * 2. while (tokens > target) unloadOldest()
 * 3. normalizeHistory()            ← §5.2 兜底，保证 tool 配对
 * ```
 *
 * 第 3 步的兜底不是可有可无的：卸载按 turn 边界切（§9.5），但边界算错时
 * tool_call 和它的 result 可能被拆散，那是下一轮 400 且此后每轮都 400。
 *
 * force 路径（context_overflow 自救）也走这里，apply 同样先于强卸——塌缩
 * 释放的空间可能直接把预算救回线内，那就一条都不用强卸。
 */
async function* unloadIfNeeded(
  ctx: LoopContext,
  force = false,
  manual = false,
): AsyncIterable<AgentEvent> {
  const memory = ctx.deps.memory
  if (!memory) return

  // **压缩点 = 前缀唯一合法的改写时机**（前缀不变式，prefix-guard.ts）。
  // 触发判断必须排在一切改写之前：原来合并生效（applyPendingMerges）排在
  // 判断之前、每个 step 都跑，摘要器每合出一条 L1，下一个请求的前缀就在
  // 中段变一次——design.md §9.1 写的是「等下一次卸载才换进来」，实现从
  // 4575614 起就没守住（2026-09-23 request1/request2：113 条只命中前 18 条）
  //
  // 四趟车（stale/预算/force/任务关闭）**都卸都换**（compaction-v2 §0.1，
  // 2026-09-24 拍板）：原来「任务关闭只放行改写、卸多少由 stale/over 决定」
  // 被推翻——四趟车都断缓存，捎带卸载边际成本为零；反过来「stale/任务关闭
  // 不卸」会让低用量会话的保底外原文/存根永远堆着，没人收
  const mergePending = memory.consumeMergePending?.() ?? false
  // 别人合回的段（task-trunk 规则 5）只在压缩点拉：拉进来是在历史中段插入，
  // 与合并生效同一类前缀改写。**搭车不发车**（2026-10-30 用户订正，原话
  // t20698「其他任务只有上下文压缩时候才会有这段的摘要」）：原来有可拉的就把
  // 这次请求当压缩点，关一个任务所有开着的任务各断一次缓存——真机主任务空闲
  // 4 分钟（TTL 内）被拉段触发，cacheRead 0 / cacheWrite 50337。
  // 例外：会话第一个请求（还没响应过）没有缓存可断，有就拉——新任务开在主干
  // 拷入刚关的段之前（主干维护是空闲异步做的），靠这一下补上
  const pullPending = memory.pullPending?.() ?? false
  const firstPull = pullPending && memory.lastResponseAt() === null
  const stale = isCacheStale(memory)
  const over = currentUsage(ctx) > inputBudget(ctx)
  if (!force && !manual && !mergePending && !firstPull && !stale && !over) return
  // 超预算自动压缩且缓存仍热时，先于任何前缀改写（applyPendingMerges/卸载）借热缓存
  // 让主模型写一份工作交接（参考 DSH KV 复用思路）。stale 缓存已死不花全价；
  // force 超限自救来不及；manual 不拖慢用户手动操作
  let handoffAttempted = false
  let handoffText: string | null = null
  if (over && !stale && !force && !manual && memory.saveHandoff) {
    const result = await tryPreCompactHandoff(ctx)
    if (ctx.signal.aborted) return
    handoffAttempted = result.attempted
    handoffText = result.text
  }
  ctx.deps.prefixGuard?.allowRewrite()
  // 隔夜/超 TTL 视为上一工作段结束，清掉旧交接防误导新话题
  if (stale) memory.clearHandoff?.()
  if (pullPending) memory.pullSegments?.()

  // 触发了：**先应用待生效的合并，再看还要卸多少**（§9.1「生效必须先于
  // 卸载」）。塌缩本身就能释放一大块（10 条 L0 变 1 条 L1），很多时候应用完
  // 已经在预算内，一条都不用卸——顺序反了会按「还没释放」的状态多卸一批
  yield* applyPendingMerges(ctx)
  try {
    yield* unloadOldest(ctx, {
      force,
      manual,
      stale,
      over,
      mergePending: mergePending || pullPending,
      handoffAttempted,
      handoffText,
    })
  } finally {
    // 摘要进场（compaction-v2 §0.4 位置制：存根区天花板之外的段）。
    // 放 finally：卸载提前返回（挑不出可卸的）时这趟车照样要搭——原来
    // activateBacklog 管的「上次压缩前已就绪的积压」也被位置制判定收编
    // （段在哪比段头什么时候卸的重要），单独入口删掉
    activateByZone(ctx)
  }
  // 手动压缩闭环：用户在空闲时显式点压缩，若刚才拉段或激活带来了可合并组，
  // 当场跑完合并并立刻生效，再重算一次 estimated 给面板展示最终瘦身结果。
  // 无条件走一次 applyPendingMerges（内部有 O(1) 指纹无活预检），避免
  // reloadSystem 让出事件循环期间后台合并落库被漏掉
  if (manual && ctx.deps.mergeAfterCompact) {
    await ctx.deps.mergeAfterCompact()
    if (yield* applyPendingMerges(ctx)) {
      const lastAt = memory.lastResponseAt()
      yield {
        type: 'unloaded',
        count: 0,
        estimated: estimateAll(assembleForRequest(ctx)),
        reason: 'manual',
        sinceMs: lastAt === null ? null : memory.now() - lastAt,
      }
    }
  }
}

/**
 * 超预算动刀卸载前，借当前热缓存让主模型写一份工作交接。
 *
 * 先预判保底区外是否有可卸 step 且末尾可安全追加 user 指令：没有可卸内容时不白发请求。
 * 请求前缀复刻 `assembleForRequest` + `resizeImageParts`，与上一发主请求逐字节一致，
 * 不经过 prefixGuard，也不污染 ctx.messages / usage 基线。
 */
async function tryPreCompactHandoff(
  ctx: LoopContext,
): Promise<{ attempted: boolean; text: string | null }> {
  const memory = ctx.deps.memory
  if (!memory) return { attempted: false, text: null }
  // 尚无响应记录 = 没有热缓存可吃；极小预算 = 装不下交接单反易撑爆窗口
  if (memory.lastResponseAt() === null) return { attempted: false, text: null }
  const budget = inputBudget(ctx)
  if (budget < HANDOFF_MIN_BUDGET_TOKENS) return { attempted: false, text: null }
  const live = memory.withTurns(ctx.messages)
  const floorStart = floorStartIndex(live, floorLimit(memory, budget))
  if (pickOutsideFloor(live, floorStart).length === 0) return { attempted: false, text: null }
  const baseMessages = await resizeImageParts(
    assembleForRequest(ctx),
    join(ctx.deps.memoryRoot ?? ctx.deps.root, MEMORY_RELATIVE, 'image-cache'),
  )
  if (!canAppendUser(baseMessages)) return { attempted: false, text: null }
  const request: Request = {
    ...ctx.deps.request,
    messages: [...baseMessages, { role: 'user', parts: userParts(HANDOFF_PROMPT) }],
  }
  const text = await generateHandoff({
    stream: ctx.deps.stream,
    request,
    signal: ctx.signal,
    now: ctx.deps.now,
    folder: ctx.deps.root,
    owner: ctx.deps.owner,
  })
  return { attempted: true, text }
}

/** 卸载本体：压缩点已确认（unloadIfNeeded），合并已应用 */
async function* unloadOldest(
  ctx: LoopContext,
  t: {
    force: boolean
    manual: boolean
    stale: boolean
    over: boolean
    mergePending: boolean
    handoffAttempted: boolean
    handoffText: string | null
  },
): AsyncIterable<AgentEvent> {
  const memory = ctx.deps.memory
  if (!memory) return

  // 四趟车都到这（compaction-v2 §0.1）：stale / 预算 / force / 任务关闭
  // 触发即卸，卸多少由保底区决定、与哪趟车无关。stale 的理由（提案 §12）
  // 不变：隔夜回来 prompt cache 已死，这一发横竖全价，基数越小越好
  // 诊断（2026-09-18）：真机上出现过「距上次成功响应 2-6 秒、上下文才占 5%」
  // 却报 stale 归档的现象，四个数都落盘才能判是 last 没更新还是 ttl 读错。
  // 时间一律记 epoch ms + ISO(带 Z)，别只记可读串——跨时区读日志会把 UTC
  // 当本地看，这次定位就先被带偏过一轮
  const last = memory.lastResponseAt()
  logRun({
    ev: 'unload_trigger',
    folder: ctx.deps.root,
    reason: t.force
      ? 'force'
      : t.manual
        ? 'manual'
        : t.over
          ? 'budget'
          : t.stale
            ? 'stale'
            : 'merge',
    // reason 只报主因；车票同时在场会被盖掉——单列才对得上任务关闭后的那次改写
    mergePending: t.mergePending,
    nowMs: memory.now(),
    nowIso: new Date(memory.now()).toISOString(),
    lastMs: last,
    lastIso: last === null ? null : new Date(last).toISOString(),
    sinceMs: last === null ? null : memory.now() - last,
    ttlMs: memory.cacheTtlMs,
    usage: currentUsage(ctx),
    budget: inputBudget(ctx),
  })
  // 归档原因主因优先（force > 手动 > 预算 > 缓存过期 > 任务关闭）。只看「有没有触发」
  // 不区分的话，场景间共用一条「上下文接近上限」文案：缓存过期时是假的
  // （实测 raw 14% 也这么喊）、force 时是说反了（不是「接近」，是已经超了、
  // 连保底区都卸了）
  const reason: 'budget' | 'stale' | 'force' | 'merge' | 'manual' = t.force
    ? 'force'
    : t.manual
      ? 'manual'
      : t.over
        ? 'budget'
        : t.stale
          ? 'stale'
          : 'merge'
  // 压缩路径逐段检查点（2026-09-22 第三次卡死断口在这条路径里：unload_trigger
  // 之后连 llm_req 都没写出来）。写法同 tool_run：写在「即将进入的阶段」之前，
  // 冻住的进程写不了日志——runlog 最后一条 step 就是卡住的段
  logRun({ ev: 'unload_step', folder: ctx.deps.root, step: 'reload_system', reason })
  // 搭这趟本来就要破缓存的车刷新 system prompt（AGENTS.md / notes 有没有
  // 改过、改了什么，都无所谓——重读一遍几 ms，横竖前缀已作废）
  const reload = await ctx.deps.reloadSystem?.()
  if (reload?.noteError) yield { type: 'error', message: reload.noteError, retryable: false }
  if (reload?.agentsOverLimit?.files.length) {
    const files = reload.agentsOverLimit.files.join('、')
    const limit = reload.agentsOverLimit.maxTokens.toLocaleString('en-US')
    yield {
      type: 'error',
      message: `${files} 超过 ${limit} token 上限，本次刷新已跳过（system 仍用旧版）。请精简——超限部分每轮全价；拆出来的结论放 .simple-code/notes/。`,
      retryable: false,
    }
  }

  // **保底区外全卸**（compaction-v2 §0.2）：没有「压回预算某个比例」的
  // 目标了——四趟车触发即把 floorStart 之外的全部挑走，压到多低由保底区
  // 决定，与哪趟车、当前用量都无关。原来按 target 停手的话，低用量会话
  // （用量 < 35% 预算）的 stale 车一条都挑不出来，保底外原文永远全文在场
  // ——「stale 只换不卸」正是 v2 推翻的第一条
  //
  // **卸载的单位是 step**（提案 §11.5），理由不变：保底线会落在一个 turn
  // 中间，按 turn 挑就切不进去，「100 个 step 的 turn 一条都卸不掉」
  const live = memory.withTurns(ctx.messages)
  const budget = inputBudget(ctx)
  // **force 路径放弃保底区。** 一度以为不需要——「保底区有 floorTokens
  // 夹着，撑不爆窗口」。错了：夹的是**门限**，不是保底区的实际大小。
  // `floorStartIndex` 无论如何要整个圈住最后一个 step，而一个 step 能有
  // 「maxTokens 的助手输出 + N 条各 maxOutputChars 的工具结果」那么大，
  // 窗口小、一个 step 里工具调用又多的时候，它自己就超窗口——紧急时连
  // 保底区一起卸（§4.8 第 1 级降级当年的情况），代价（模型看不清自己
  // 这一轮干了什么）比熔断后让用户「开个新会话」小
  const floorStart = t.force ? live.length : floorStartIndex(live, floorLimit(memory, budget))
  logRun({
    ev: 'unload_step',
    folder: ctx.deps.root,
    step: 'pick',
    reason,
    messages: live.length,
    floorStart,
    usage: currentUsage(ctx),
  })
  const picked = pickOutsideFloor(live, floorStart)
  // 真的一条都挑不出来了（force 路径下意味着连保底区都卸过一遍）。
  // 往上报 count=0 由 forceUnload 判熔断，别在这里抛
  if (picked.length === 0) return

  // **当前工具轮（pending tool loop）的 thinking 不丢**（compaction-v2 §0.3
  // 例外）：anthropic 续发 tool result 时要求带 thinking 的 assistant 消息
  // 原样在场。界线划在最后一条 user 消息——force 路径会卸进当前轮，靠这条
  // 保住配对；正常路径当前轮全在保底区内，这条界线不生效
  const roundStart = live.findLastIndex((entry) => entry.message.role === 'user')

  // **挑中的 step 全判冷，但只有真卸得动的才往库里另存一份原文。**
  //
  // 两个集合不一样是有意的：纯文本 step、已经是存根的 step，卸载对它们是
  // 恒等的（`clipShell` 的收缩保护 + `isStubbed` 幂等），给它也存一份「原文」
  // 的话，库里就是内容完全相同的两行——写放大的另一种形态，
  // `write-amplification` 盯着这个。但它们照样该判冷：**出局是位置决定的，
  // 卸不卸得动是另一回事**（§11.5），判冷了摘要才能顶替它们
  const indices = picked.filter((index) => savingOf(live, index, memory, index < roundStart) > 0)
  const cold = [...new Set(picked.flatMap((index) => live[index]?.stepId ?? []))]

  logRun({
    ev: 'unload_step',
    folder: ctx.deps.root,
    step: 'mark_cold',
    reason,
    picked: picked.length,
    cold: cold.length,
  })
  memory.markCold(cold)
  logRun({
    ev: 'unload_step',
    folder: ctx.deps.root,
    step: 'store_unload',
    reason,
    indices: indices.length,
  })
  const refs = memory.unload(indices)
  let unloaded = 0
  const stubs: Message[] = []
  for (const [nth, index] of indices.entries()) {
    const message = ctx.messages[index]
    const ref = refs[nth]
    if (message && ref) {
      const stub = unloadMessage(message, {
        threshold: memory.clipThresholdChars,
        keepHeadChars: memory.keepHeadChars,
        dropReasoning: index < roundStart,
      })
      ctx.messages[index] = stub
      stubs.push(stub)
      unloaded++
    }
  }
  memory.markStubs(stubs)
  // 摘要不在这里激活：卸载只管把原文降级成存根，进场由位置制判定
  // （activateByZone → activateBeyondFloor，finally 里）——摘要在手
  // 也可以先不用，未就绪的段先暂留存根。markCold 照旧：判冷是摘要顶替的资格
  logRun({ ev: 'unload_step', folder: ctx.deps.root, step: 'normalize', reason, unloaded })
  normalize(ctx)
  if (t.handoffAttempted && cold.length > 0) {
    // 锚定在本次被卸载的最后一个 step 之后，紧贴保底区原文之前；失败则清掉过时旧交接
    if (t.handoffText !== null) {
      memory.saveHandoff?.({ afterStepId: Math.max(...cold), text: t.handoffText })
    } else {
      memory.clearHandoff?.()
    }
  }
  // count 是**真的改写了几条**，不是打算卸几条。store 少还一个 ref（下标越界、
  // 行已经是 unloaded）时两者会不一样，报"打算卸的"会让上层以为卸成功了——
  // 超限自救就是靠这个数判断"还有没有东西可卸"，报虚数会让它一直重发
  // estimated 报卸完之后**发出去那份**有多大，和触发判断同一个口径。报
  // `ctx.messages` 的话，被摘要顶替的那些也算进去——数字比真实大好几倍，
  // 而这个字段唯一的用途就是让人判断「卸载到底管不管用」
  const lastAt = memory.lastResponseAt()
  logRun({ ev: 'unload_step', folder: ctx.deps.root, step: 'estimate', reason })
  yield {
    type: 'unloaded',
    count: unloaded,
    estimated: estimateAll(assembleForRequest(ctx)),
    reason,
    sinceMs: lastAt === null ? null : memory.now() - lastAt,
  }
}

/** 在场行数：有 inContextSummaries 时只读在场行，测试替身回落全量 */
function inContextCount(memory: MemoryDeps): number {
  return memory.inContextSummaries
    ? memory.inContextSummaries().length
    : memory.summaries().filter((s) => s.inContext).length
}

/**
 * 把库里待生效的合并换进 context（§9.1 的第 1 步）。
 *
 * 塌缩的「换进」分两半，缺一不可：
 *
 * 1. 库里的开关（`applyMerges`）：子孙 in_context→0、链根→0→1——拼装
 *    （assembleContext）读的就是这个，从此 L1 顶替那批 L0
 * 2. **内存里的截断存根必须删掉。** 这是实现时推演出来的坑（提案没写）：
 *    token 估算量的是 `ctx.messages`，存根还躺在里面的话估算看不见这次
 *    释放——上一行的「apply 先于卸载、少卸一批」就白设计了，卸载循环
 *    会以为还超着，照样多卸
 *
 * 按 turn 整删是安全的：被合并的 L0 全都 in_context=1（pickMergeGroup 的
 * 入选条件），而 in_context=1 说明那个段的段头已被推进线扫过（碰头即上岗），
 * 拼装对被覆盖的 step 不输出原文——ctx.messages 里这些行还躺着也不进请求，
 * 整删只是让估算和实际发出去的对齐。段尾可能还有推进线没扫到的 live 原文
 * （碰头即上岗允许段半卸被顶替），那在 L0 上岗时就已经决定了，整删不新增
 * 伤害。turn 就是 §9.5 的原子边界，也不会拆散 tool 配对。
 */
function* applyPendingMerges(ctx: LoopContext): Generator<AgentEvent, boolean> {
  const memory = ctx.deps.memory
  if (!memory) return false

  // 压缩路径检查点（同上）——apply 在 unload_trigger 日志之前跑，是路径第一步
  logRun({ ev: 'unload_step', folder: ctx.deps.root, step: 'apply_merges' })
  const dropped = memory.applyMerges()
  // 生效了几条要记下来（2026-09-28 补）：原来只记「跑过」，那天 stale 压缩
  // 生效 0 条、合并在它之后才开跑——光看日志以为「压缩了却没降」
  const inContext = (): number => inContextCount(memory)
  logRun({
    ev: 'unload_step',
    folder: ctx.deps.root,
    step: 'apply_merges_done',
    droppedSteps: dropped.size,
    summariesInContext: inContext(),
  })
  if (dropped.size === 0) return false

  // 归属要在删之前取（withTurns 靠下标对齐，删了再取就错位了）。
  // 钥匙是 stepId：合并收编的单位是 step（applyMerges 返回 step 集合），
  // 按 turnId 剪会把同 turn 里还在 context 的 step 连带剪掉
  const attributed = memory.withTurns(ctx.messages)
  const pruned: number[] = []
  ctx.messages = ctx.messages.filter((_, i) => {
    const drop = dropped.has(attributed[i]?.stepId ?? -1)
    if (drop) pruned.push(i)
    return !drop
  })
  // **必须通知 store**：ctx.messages 从中段缩了，归属数组不同步缩的话
  // 下一次 save 按下标对齐全体错位（step-summary-rework §4.4）
  memory.pruneMessages(pruned)
  return true
}

/**
 * 归一化历史，**并把增删告诉 store**。
 *
 * 两件事必须成对做，所以收成一个函数：`normalizeHistory` 会插占位 result、
 * 丢掉变空的消息，而 store 的 turnOf/stepOf 是按下标对齐的。少通知一次，
 * 插入点之后的历史就整体错一位——不报错，只是某轮归错 turn（提案 §1.5）。
 *
 * 原来三个调用点各写一行 `ctx.messages = normalizeHistory(...)`，谁也不通知
 * store。散着写就是在等第四个调用点漏掉。
 */
function normalize(ctx: LoopContext): void {
  const { messages, origin } = normalizeWithOrigin(ctx.messages)
  ctx.messages = messages
  ctx.deps.memory?.remap(origin)
}

/** 消息的前几十字，取第一个文本 part。没有文本就用 part 类型顶着 */
export function headOf(message: Message, limit: number): string {
  const part = message.parts.find((p) => p.type === 'text')
  const text = part?.type === 'text' ? part.text : `(${message.parts[0]?.type ?? '空'})`
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * 保底区外全挑（compaction-v2 §0.2）——没有「挑到某个 target 为止」了。
 *
 * **单位是 step，不是 turn**（提案 §11.5）。改单位是因为保底区改成了按 token
 * 收口——16,000 token 的边界会落在一个 turn 中间，按 turn 挑就切不进去，
 * 「一个 turn 有 100 个 step」照样一条都卸不掉。
 *
 * **严格从最老开始**（§9.4）：符合时间局部性，且保证 context 里近期部分是
 * 连续完整的，不出空洞。挑中间的会让模型看到「第 3 轮和第 5 轮完整、第 4 轮
 * 是摘要」这种跳跃；也让已卸载集合保持 step id 的连续前缀——「碰头即上岗」
 * 判的是段头那一条（store 的 segmentHeadUnloaded），前缀性保证段头卸了就是
 * 推进线真的到过这段。挑中间的会出现段尾卸了、段头没卸：判头退回不上岗
 * （存根滞留），判任一则把没退场的历史顶掉（§11.6 坑三）。
 *
 * 裁不动的短消息照样出局（出局是位置决定的，不是收益——§11.4 敢让
 * 对话文本免裁的前提）。
 * 写放大的防线**下沉到消息层**（调用方的 `indices = picked.filter(saved > 0)`）：
 * 内容相同的两行才是写放大，那条判断在那里做更准。
 */
function pickOutsideFloor(live: LiveMessage[], floorStart: number): number[] {
  const picked: number[] = []
  for (const step of groupByStep(live)) {
    // **整个 step 都得在保底区之外。** step 是按顺序排的，一旦有一个碰到保底
    // 区，后面的全在里面，所以是 break 不是 continue。
    // 不切开 step 是因为摘要的 covers 是 step 区间——切开会让一个段永远
    // 凑不齐「整段卸空」
    if (step.some((index) => index >= floorStart)) break
    picked.push(...step)
  }
  return picked
}

/** 一条消息卸载后能省下的 token（含 reasoning 丢弃）。负数表示卸完反而
 * 更大（短消息加了归档提示）。dropReasoning 与调用方（unloadOldest 的
 * 转换循环）必须同一个判定——两边不一致的话，「存不存原文」和「真卸出
 * 什么」各说各话 */
function savingOf(
  live: LiveMessage[],
  index: number,
  opts: Pick<MemoryDeps, 'keepHeadChars' | 'clipThresholdChars'>,
  dropReasoning: boolean,
): number {
  const message = live[index]?.message
  if (!message) return 0
  const after = unloadMessage(message, {
    threshold: opts.clipThresholdChars,
    keepHeadChars: opts.keepHeadChars,
    dropReasoning,
  })
  return estimateMessageTokens(message.parts) - estimateMessageTokens(after.parts)
}

/**
 * 按 step 把下标分组，保持原顺序。相邻同 step 的连成一组。
 *
 * 不用 Map 收集是因为**顺序要的是消息顺序**，而 Map 的键序是插入序——step id
 * 在归属重映射之后不保证单调（`remapMessages` 让补出来的消息继承前一条），
 * 拿键序当消息序会把某一组挪到错的位置。
 */
function groupByStep(live: LiveMessage[]): number[][] {
  const groups: { stepId: number; indices: number[] }[] = []
  for (const [index, entry] of live.entries()) {
    const last = groups[groups.length - 1]
    if (last && last.stepId === entry.stepId) last.indices.push(index)
    else groups.push({ stepId: entry.stepId, indices: [index] })
  }
  return groups.map((group) => group.indices)
}

/**
 * 保底区从哪一条开始。它和它之后的消息一律不碰，**哪怕这样降不到 target**。
 *
 * 保底区存在的理由（design.md 没写，本项目自行推断）：全卸光的话
 * 模型连当前问题都看不到，只剩一堆「[已卸载，见 xxx]」，而它此时已经无法
 * 自救（连自己在干什么都不知道，谈不上去 cat 归档）。宁可这一轮超预算撞 400，
 * 那至少是个明确的错误；卸光是静默的胡言乱语。
 *
 * **从后往前按 token 数，不是「最后一个 user 消息及其之后」**（提案 §11.5）。
 * 旧口径等于「整个当前 turn」，那不是上限——turn 多大它多大，实测最大的
 * turn 有 152,125 token。「100 个 step 的 turn 卸不动」就是这么来的：
 * `pickOldest` 第一组就撞上保底区，直接 break，一条都挑不出来。
 *
 * 边界**对齐到 step 起点**：step 是卸载的原子单位，保底线切进一个 step 中间
 * 会把同一步切成「半卸半保」，段头判定（segmentHeadUnloaded）跟着失去依据。
 * 对齐的方向是**往前扩**（多保一点），不是往后缩——保多了只是少卸一点，
 * 保少了会切开 step。
 *
 * **绝对值与比例取小**：`floorTokens` 单用的话，配一个 8k 窗口的模型时它比
 * 整个预算还大，保底区吞掉全部历史——一条都卸不动（`summary-e2e`/`merge-e2e`
 * 窗口 3,000 当场全红过）。比例同时作上限，小窗口自然按比例缩
 */
/** 摘要进场的压缩点包装：画好保底线，其余判定见 activateBeyondFloor */
function activateByZone(ctx: LoopContext): void {
  const memory = ctx.deps.memory
  if (!memory) return
  const live = memory.withTurns(ctx.messages)
  const before = inContextCount(memory)
  activateBeyondFloor({
    live,
    // 与卸载同一把尺子：进场判定的界必须和卸载保住的保底区同一条
    // floorStart——两边各算各的话，刚卸完的段可能被判进不了场
    floorStart: floorStartIndex(live, floorLimit(memory, inputBudget(ctx))),
    summaries: () => memory.summariesLite?.() ?? memory.summaries(),
    activateSummary: (stepId) => memory.activateSummary(stepId),
    kick: () => ctx.deps.kickSummary?.(),
  })
  // 进场条数（2026-09-28 补）：孤儿段一次进 48 条这种事原来日志里看不见
  const after = inContextCount(memory)
  logRun({
    ev: 'unload_step',
    folder: ctx.deps.root,
    step: 'activate',
    entered: after - before,
    summariesInContext: after,
  })
}

/**
 * 保底 = min(floorTokens, 预算 × targetRatio)（2026-09-28 用户拍板，推翻
 * compaction-v2 §0.2 的 max）：两个都是**上限**。max 时预算越大保底越大
 * （290k 预算 → 29k），压缩谷底跟着抬；min 时大预算封顶 16k，小窗口按
 * 比例缩（49k 窗口 → 约 3.9k），原来防小窗口吞预算的 FLOOR_MAX_RATIO
 * 夹子随之多余、已删。
 *
 * 两个上限都是真实 token（预算来自窗口配置），floorStartIndex 数的是估算
 * ——除以 tokenRatio 换到估算的尺子上（2026-09-29）
 */
const floorLimit = (
  memory: Pick<MemoryDeps, 'floorTokens' | 'targetRatio' | 'tokenRatio'>,
  budget: number,
): number =>
  Math.min(memory.floorTokens, budget * memory.targetRatio) / (memory.tokenRatio?.() ?? 1)

/** 精简模式的硬切提示（2026-11-03 拍板）：装配级，不进库 */
const LEAN_HEAD = '〔系统〕精简模式'
const leanNotice = (cut: number): string =>
  `${LEAN_HEAD}：已硬切 ${cut} 条消息出窗（不在场的更早历史用 "$SIMPLE_CODE_MEMORY" search / note read 捞回）。`

/** 从尾往回数估算 token 到 limit（floorLimit 的产出），落点对齐到 step 起点 */
function floorStartIndex(live: LiveMessage[], limit: number): number {
  let tokens = 0
  let index = live.length
  for (let i = live.length - 1; i >= 0; i--) {
    const entry = live[i]
    if (!entry) continue
    tokens += estimateMessageTokens(entry.message.parts)
    index = i
    if (tokens >= limit) break
  }
  // 往前扩到 step 起点。**至少保住最后一个 step**：即使它自己就超 limit，
  // 上面的循环也会在它中间停下，这里把它整个圈回来
  while (index > 0 && live[index - 1]?.stepId === live[index]?.stepId) index--
  return index
}

const estimateAll = (messages: Message[]): number =>
  messages.reduce((sum, msg) => sum + estimateMessageTokens(msg.parts), 0)

/** 消息指纹用的投影：图片内容会因发送时缩放而变化（库里存原图），
 *  不归一化的话含图会话跨 turn 永远匹配不上锚点，等于没有基线。
 *  resize 不改图片数量与消息结构，所以只抹掉内容、保留形态 */
function anchorView(part: Part): unknown {
  if (part.type === 'image') return { type: 'image' }
  if (part.type === 'tool_result' && part.images?.length) {
    return { ...part, images: part.images.map(() => ({ type: 'image' })) }
  }
  return part
}

/** 消息指纹：预算基线的锚点。内容不变就同值，跨 turn 稳定。测试也用它造锚点 */
export function anchorOf(message: Message): string {
  return createHash('sha256')
    .update(JSON.stringify({ role: message.role, parts: message.parts.map(anchorView) }))
    .digest('hex')
    .slice(0, 32)
}

/** 锚点在装配数组里的位置（其后算新增）。找不到返回 0 = 没有可用基线 */
function indexAfterAnchor(messages: Message[], anchor: string): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (anchorOf(messages[i]!) === anchor) return i + 1
  }
  return 0
}

/**
 * 这一轮大概要发出去多少输入 token。真实 usage 打底，新增部分估算。
 *
 * **量的是拼装后那份，不是 `ctx.messages`**——和 `regionSizes` 同源（那边
 * 也是量 `assembleForRequest` 的结果）。摘要顶替之后两者差得很远：被覆盖的
 * live 消息整条不进请求，却一直躺在内存历史里。照着内存历史算的话，那些
 * 根本没发出去的消息全被计进用量，虚高到误触发归档——实测 542,938 字符的
 * live 消息全部落在生效摘要的覆盖范围内，把 126k 的真实上下文顶过 238,000
 * 的预算。
 *
 * 5b63f04 修的是同一个坑的另外半边（基线下标一度记成拼装后数组的长度）。
 * 那次只把基线摆正，遍历范围仍照着内存历史走，于是虚高从「每轮都触发」
 * 缓解成「攒够摘要就触发一次」，看着像修好了。**两处必须同一个坐标系**：
 * 下面 `sinceIndex` 传的是拼装后数组的长度，见 `usageCoversUpTo` 的注释。
 */
const currentUsage = (ctx: LoopContext): number => {
  const assembled = assembleForRequest(ctx)
  // 基线覆盖到哪：优先按锚点定位（跨 turn 恢复的基线只有锚点，没有可信
  // 下标——装配数组会随摘要顶替/卸载变化）；锚点找不到用同一 turn 里记下
  // 的精确下标
  let covers = ctx.usageCoversUpTo ?? 0
  let baseline = ctx.lastUsage ?? null
  if (ctx.usageAnchor !== undefined) {
    const found = indexAfterAnchor(assembled, ctx.usageAnchor)
    if (found > 0) covers = found
    // 锚点找不到、本 turn 也没记过下标 = 跨 turn 恢复的基线对不上这段历史，
    // 不知道它覆盖到哪，**整个不用**，退回全量估算。曾按 covers=0 照用，
    // 算出的是「旧真实值 + 全量估算」叠加（2026-11-30 PR #4 评审，测试见
    // run.test.ts「锚点找不到」）
    else if (ctx.usageCoversUpTo === undefined) baseline = null
  }
  const usage = contextUsage(assembled, baseline, covers)
  if (baseline === null) return usage
  return Math.max(0, usage - (ctx.lastUsageExcludedInputTokens ?? 0))
}

/** 输入还能占多少 token。公式和取舍见 `tokens.ts` 的 `inputBudget` */
function inputBudget(ctx: LoopContext): number {
  const memory = ctx.deps.memory
  if (!memory) return Number.POSITIVE_INFINITY
  return budgetOf({
    contextWindow: memory.contextWindow,
    maxTokens: ctx.deps.request.maxTokens,
    safetyMargin: memory.safetyMargin,
  })
}

/**
 * 缓存是否已死（提案 §12）。纯时间推断——服务端的缓存状态看不见，
 * `cache_read_input_tokens` 只在响应的 usage 里出现，而判断发生在发请求前。
 *
 * **null 不算 stale**（刚启动、本进程还没响应过）：误判和漏判的代价不对称，
 * 误判（缓存还热就压）是双输——白破一个热缓存 + 全价重付小基数，比漏判
 * （全价重付大基数）多亏一截。漏判还有预算触发兜底，误判没有任何东西兜。
 *
 * 工具跑很久的场景不用单独处理：工具结束后 loop 进下一个 runStep，这里的
 * 判断天然发生在那一次发请求前，「工具执行的那段时间」已经被计入了
 */
function isCacheStale(memory: MemoryDeps): boolean {
  const last = memory.lastResponseAt()
  if (last === null) return false
  return memory.now() - last > memory.cacheTtlMs
}

/**
 * 严格串行，一条跑完再跑下一条。
 *
 * 并行跑两条 bash 有真实风险——同时写一个文件、npm install 和 npm test
 * 抢锁（design.md §5.2）。慢一点，但可预测。
 *
 * 结果合成**一条** role:'tool' 消息，不是一个结果一条：一条 assistant 可能
 * 发多个 tool_call，它们的结果属于同一轮。
 */
async function* executeTools(ctx: LoopContext, calls: ToolCallPart[]): AsyncIterable<AgentEvent> {
  const results: ToolResultPart[] = []

  for (const call of calls) {
    // 中断后剩下的不执行。**占位不在这里补**——run 的 finally 里那次
    // normalize 是补占位的唯一落点，写两处就有两处要维护，而且工具违反
    // 「永不抛」契约时这里根本跑不到（core-modules.md §7）
    if (ctx.signal.aborted) break

    // 熔断不 throw：throw 后这个 tool_call 已进历史、result 却没有，
    // normalize 补的占位写的是「这次工具调用被用户中断」——把熔断误标
    // 成用户中断，模型下一轮真的以为自己被叫停了（2026-09-16 实测，
    // 评测轮询被熔断后界面/模型两头都误读）。改成 isError 的 result：
    // 模型看得到熔断原因和出路，turn 也不整段报废
    const doom = doomLoopGuard(ctx, call, calls)
    if (doom.doom !== null) {
      ctx.doomed = true
      results.push({ type: 'tool_result', toolCallId: call.id, output: doom.doom, isError: true })
      yield { type: 'tool_error', id: call.id, message: doom.doom }
      continue
    }
    if (ctx.doomed) {
      // 批内排在熔断后面的 call（哪怕参数不同）：turn 都终止了，补 result
      // 不执行——不补就是缺配对，normalize 又会误标成「用户中断」
      const note = '本轮已因死循环熔断终止，这次调用没有执行。'
      results.push({ type: 'tool_result', toolCallId: call.id, output: note, isError: true })
      yield { type: 'tool_error', id: call.id, message: note }
      continue
    }

    yield { type: 'tool_call', id: call.id, name: call.name, input: call.input }
    const [result, agentEv] = await runOne(ctx, call)
    // 第 2 次完全相同调用：熔断前的一次提醒——模型在第 2 次后就有机会
    // 换路，而不是第 3 次撞熔断才知道（2026-11-23 某项目 实单：被拒×2 +
    // 批准后重发直接熔断，模型没有觉察机会）。只在恰好第 2 次发，第 3 次
    // 由 doomLoopGuard 拦，不重复打扰
    if (doom.repeats === 2) {
      result.output +=
        '\n\n[SC 提示] 这是第 2 次发送完全相同的命令。第 3 次相同调用将被熔断；' +
        '如果重试不能改变结果，请改用其他方法或直接汇报结论。'
    }
    results.push(result)
    yield agentEv
    // 登记簿有变化才发（drain 内部判断）；全量快照，宿主整包替换列表
    const bgEv = ctx.deps.bg?.drain()
    if (bgEv) yield bgEv
  }

  // 中断在第一个工具之前发生时 results 是空的，这里会 push 一条空 tool 消息。
  // 不特判：finally 那次 normalize 会把占位并进去（空消息也会被 dropParts
  // 清掉），特判一下就是第二个落点
  ctx.messages.push({ role: 'tool', parts: results })
}

/** 死循环熔断阈值；语义差异见 doomLoopGuard */
const DOOM_LOOP_THRESHOLD = 3

/**
 * 熔断「完全相同的工具调用连续做 N 次」。与 maxIterations 互补：那个数轮数，
 * 这个数「重复做同一件事」——轮数没超但每轮都做同一个无效调用，是真死循环。
 *
 * 判定两条（同名同参为前提）：
 *
 * 1. 历史 (call, result) 对的尾部连续段里 **result 也相同** ≥ 阈值。只看
 *    调用不看结果的话，合法轮询（sleep+grep 同参、每轮结果都在变）会被
 *    误杀——2026-09-16 实测误杀过评测轮询。真死循环的指纹恰恰是「问了
 *    三遍、答案一模一样还在问」。
 * 2. 批内 3 连发完全相同的 call：result 还没出来没法比，但同批连发同一条
 *    命令没有合法场景（轮询是隔轮的），直接拦。
 * 3. 审批被拒的调用没有真实执行结果，不计数不断链——「被拒 → 用户批准 →
 *    重发原文」是唯一正确的审批重试路径（重发一字不差才能命中同一张
 *    审批卡），不能被误判成死循环（2026-11-23 某项目 实单）。
 *
 * 我们的审批（docs/proposals/approval.md）
 * 按命令内容判定，判不了「重复」这种时序模式，所以这里仍是直接熔断本
 * turn——误杀（合法轮询，如 sleep+curl 同参重试）的代价是用户重发一轮，
 * 可恢复；不杀的代价是无上限地烧 token。错误信息里给轮询场景留了出路。
 */
function doomLoopGuard(
  ctx: LoopContext,
  call: ToolCallPart,
  batch: readonly ToolCallPart[],
): { doom: string | null; repeats: number } {
  const sameKey = (c: ToolCallPart): string => `${c.name} ${JSON.stringify(c.input)}`
  const key = sameKey(call)
  const message =
    `连续 ${DOOM_LOOP_THRESHOLD} 次完全相同的 ${call.name} 调用且结果一致，疑似死循环，已熔断。` +
    '如果这是合法的重复操作（比如轮询等待），换一下参数或改用带条件的等待后重发。'
  if (batch.filter((c) => sameKey(c) === key).length >= DOOM_LOOP_THRESHOLD)
    return { doom: message, repeats: DOOM_LOOP_THRESHOLD }

  // 历史 (call, result) 配对：toolCallId → output。从后往前数尾部连续段，
  // 中间隔了不同调用或**不同结果**就断——轮询每轮结果在变，永远数不满
  const outputs = new Map<string, string>()
  for (const m of ctx.messages) {
    if (m?.role !== 'tool') continue
    for (const p of m.parts) {
      if (p.type === 'tool_result') outputs.set(p.toolCallId, stripMechTail(p.output))
    }
  }
  let run = 0
  // 段内上一个数过的 call 的结果：比较对象是「扫描链上的前一个」，不是
  // 同一条消息里的前一个——段链要跨消息边界（每轮批尾到下一轮批头）
  let lastOut: string | undefined
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i]
    if (m?.role !== 'assistant') continue
    const parts = m.parts.filter((p): p is typeof call => p.type === 'tool_call')
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j]
      if (!p) continue
      if (sameKey(p) !== key)
        return { doom: run >= DOOM_LOOP_THRESHOLD ? message : null, repeats: run }
      // 本批还没执行的 call 没有 result：计入但免比较（原语义是第 3 次
      // 执行前拦下，不是放满 3 次后拦第 4 次）
      const out = outputs.get(p.id)
      // 审批被拒的调用没有真实执行结果，不能当「答案一样还在问」的证据
      // （2026-11-23 某项目 实单：被拒 ×2 + 用户批准后重发同命令撞熔断——
      // 重发一字不差才能命中同一张审批卡，这个路径必须放行）。跳过：不
      // 计数、不断链、不更新 lastOut
      if (out !== undefined && out.startsWith('审批被拒绝')) continue
      if (out === undefined) {
        run++
        continue
      }
      if (lastOut !== undefined && out !== lastOut)
        return { doom: run >= DOOM_LOOP_THRESHOLD ? message : null, repeats: run }
      lastOut = out
      run++
      if (run >= DOOM_LOOP_THRESHOLD) {
        return { doom: message, repeats: run }
      }
    }
  }
  return { doom: null, repeats: run }
}

/**
 * 按名字取工具，**精确匹配失败时逐级回退：大小写不敏感 → 剥 mcp__ 前缀**。
 *
 * 这不是为模型能力不足做防御，是外部输入不可靠：2026-09-20 实测某渠道
 * 在一段时间内把 `bash` 采样成了 `Bash`（同一轮里两种写法混用，日志
 * `tool_fail/unknown tool` 17 次），整轮因此瘫掉并撞上死循环熔断。
 * 工具名是模型生成的 token，渠道换节点/改写工具定义都会带偏它。
 *
 * 只在精确匹配失败后才回退，正常路径零开销、零行为变化。同名不同壳
 * （真有 `bash` 和 `Bash` 两个工具）时精确匹配已经命中，轮不到这里。
 * 前缀回退同理：2026-10-22 实测某网关渠道把工具定义全包成自家 MCP
 * 层的三段式名（mcp__client__bash，Anthropic 的 MCP 命名），响应
 * 回去不剥前缀，逐轮 tool_fail unknown tool。剥一层
 * `mcp__<server>__` 再试，server 段不含下划线，剥错了走不进这里。
 */
function resolveTool(tools: LoopContext['deps']['tools'], name: string): Tool | undefined {
  const exact = tools.get(name)
  if (exact) return exact
  const lowered = name.toLowerCase()
  for (const [key, tool] of tools) if (key.toLowerCase() === lowered) return tool
  const stripped = name.replace(/^mcp__[a-z0-9-]+__/i, '')
  if (stripped !== name) return resolveTool(tools, stripped)
  return undefined
}

/**
 * 工具执行的唯一出口。
 *
 * 未知工具名不抛异常，跟工具自身失败一样变成 isError 的结果——模型看到
 * 「没有这个工具」会自己改用别的，抛出去则整个 turn 结束（CLAUDE.md §4.1）
 */
async function runOne(ctx: LoopContext, call: ToolCallPart): Promise<[ToolResultPart, AgentEvent]> {
  const tool = resolveTool(ctx.deps.tools, call.name)
  if (!tool) {
    const available = [...ctx.deps.tools.keys()].join(' / ')
    const message = `没有名为 ${call.name} 的工具。可用的是：${available}`
    logRun({ ev: 'tool_fail', folder: ctx.deps.root, tool: call.name, message: 'unknown tool' })
    return [
      { type: 'tool_result', toolCallId: call.id, output: message, isError: true },
      { type: 'tool_error', id: call.id, message },
    ]
  }

  // 原始输出落盘（design.md §9.3 第 ① 层）。sink 的 close 必须收在 finally——
  // 工具违反「永不抛」契约时也得关，否则文件句柄泄漏，长会话下会耗尽 fd
  const sink = ctx.deps.rawSink?.(call.id)
  let out: ToolOutput
  try {
    // 卡点日志（定位宿主同步卡死，2026-09-21）：检查点写在「即将进入的
    // 阶段」之前，冻住的进程写不了日志——runlog 最后一条 ev 就是卡住的段
    logRun({ ev: 'tool_run', folder: ctx.deps.root, tool: call.name })
    out = await tool.execute(call.input, {
      root: ctx.deps.root,
      ...(ctx.deps.memoryRoot ? { memoryRoot: ctx.deps.memoryRoot } : {}),
      ...(ctx.deps.owner !== undefined ? { owner: ctx.deps.owner } : {}),
      signal: ctx.signal,
      ...(ctx.interject ? { interjectSignal: ctx.interject.current.signal } : {}),
      toolCallId: call.id,
      ...(sink ? { onRawOutput: (chunk: string) => sink.write(chunk), rawPath: sink.path } : {}),
      ...(ctx.deps.requestApproval ? { requestApproval: ctx.deps.requestApproval } : {}),
      ...(ctx.deps.visionRelay ? { visionRelay: ctx.deps.visionRelay } : {}),
      ...(ctx.deps.bg ? { bg: ctx.deps.bg } : {}),
    })
  } finally {
    sink?.close()
  }

  if (out.isError) {
    logRun({
      ev: 'tool_fail',
      folder: ctx.deps.root,
      tool: call.name,
      message: out.output.slice(0, 200),
    })
  }

  // 工具结果带时间戳（替代整点报时，t20908 拍板）：bash 输出尾部附
  // 〔14:03〕。只在 bash 加——长间隔都发生在 bash（构建/测试/sleep），
  // 其他工具瞬时完成，时间信息量为零。模型与存储两条都带，回放检索同步。
  const output = call.name === 'bash' ? `${out.output}\n〔${nowStamp()}〕` : out.output

  const images = out.images?.map((img) => ({ type: 'image' as const, ...img }))
  // webview 只拿 256px 缩略图，原图在库里（消息 JSON 整存），要看大的
  // 从历史渲染那条路走（阶段 3 的 webview 部分）
  if (out.images && out.images.length > 0) {
    logRun({ ev: 'tool_img', folder: ctx.deps.root, tool: call.name })
  }
  const thumbnails =
    out.images && out.images.length > 0
      ? (
          await Promise.all(
            out.images.map((img) =>
              thumbnailDataUrl({ type: 'image', ...img }).then((u) => u ?? ''),
            ),
          )
        ).filter((u) => u !== '')
      : undefined
  return [
    {
      type: 'tool_result',
      toolCallId: call.id,
      output,
      isError: out.isError,
      ...(images ? { images } : {}),
    },
    {
      type: 'tool_result',
      id: call.id,
      output,
      exitCode: out.exitCode,
      ...(thumbnails ? { images: thumbnails } : {}),
    },
  ]
}
