import {
  appendFileSync,
  createWriteStream,
  mkdirSync,
  readFileSync,
  rmSync,
  type WriteStream,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Message, Part, TurnUsage, Usage } from '../llm/types.ts'
import {
  type AsyncCue,
  indexTokens,
  type LiveMessage,
  type Summary,
  type SummaryLite,
  type SummaryStatus,
  type UnloadedRef,
} from '../loop/assemble.ts'
import { formatHandoffFile, type Handoff, parseHandoffFile } from '../loop/handoff.ts'
import { isStubMessage, type RegionSizes } from '../loop/regions.ts'
import { fingerprintOfSummaries } from '../loop/summarize.ts'
import { estimateMessageTokens } from '../loop/tokens.ts'
import { type SizedStep, takeOpenTurnSegment, takeSegment, uncoveredRuns } from '../loop/turns.ts'
import { logRun } from '../runlog.ts'
import type { RawSink } from '../tools/types.ts'
import { bucketedRel, ensureBucketFile, migrateToBuckets } from './buckets.ts'
import { cleanupLegacyRows } from './cleanup.ts'
import { type Db, openDb, type SqlValue } from './db.ts'
import { ensureGitIgnored } from './gitignore.ts'
import { restoreHistoryOriginals } from './history-originals.ts'
import { type Leaf, leafName, readLeavesByCovers, writeLeaf as writeLeafFile } from './leaf.ts'
import { applyMigrations, SCHEMA } from './schema.sql.ts'
import { syncSearchIndex } from './search-index.ts'
import {
  closedDebtOwners,
  copySegmentRoots,
  currentSegment,
  manifestPullSegments,
  mergeReadySegments,
  openSegment,
  pullableSegments,
  registerLegacySegments,
  releasePulls,
  type SegmentRow,
  segmentForTurn,
  TRUNK,
} from './segments.ts'

export const MEMORY_RELATIVE = join('.simple-code', 'memory')

/**
 * 「这行不是任务的复制行」（messages 表无别名时可用）。复制行 = fork 时从
 * 主任务上下文复制给任务的 live 行：行归任务、轮归主任务，两者 owner 不等。
 * 按 step 读原文的地方（摘要输入、head、检索索引）要排除它——同一段历史
 * 在库里有两份，不排除就读成双份
 */
export const NOT_COPY = `messages.owner IS (SELECT t.owner FROM turns t WHERE t.id = messages.turn_id)`

/**
 * 历史分页的一行。id 是 messages 表的主键——AUTOINCREMENT 只增不重用，
 * 天然稳定游标。parts 是 canonical 原文（未经卸载截断——截断只发生在
 * live 行上，unloaded 行存的是全量原文，这正是「往上拉能看到完整历史」
 * 的前提）
 */
export type HistoryRow = {
  id: number
  /** 行属于哪轮。同轮最后一条 assistant 挂该轮页脚（model/耗时） */
  turnId: number
  role: 'user' | 'assistant' | 'tool'
  parts: Part[]
  /** 这一轮当时的模型/档位快照。加列之前的老轮次是 null */
  meta: TurnMeta | null
  /** 轮耗时（ms）。轮没跑完或加列之前的老轮次是 null */
  elapsedMs: number | null
  /** 轮完成时刻（epoch ms）：ended_at；老轮没有该列时 = started_at + elapsed_ms。没有 elapsed 时是 null。
   * 页脚渲染以 finishedAt 为开关（App.tsx），缺了它历史轮整个页脚不显示 */
  finishedAt: number | null
  /** 该轮累计 token 用量（多次请求之和）。老轮或未完成轮是 null */
  usage: TurnUsage | null
}

/** turn 创建时以 JSON 落进 turns.meta。model 用 `provider/name` 全身份——
 * 同名模型可以配在两个 provider 下（load.ts 的注释），只给名字就有歧义 */
export type TurnMeta = { model: string; effort: string | null }

/** 轮怎么结束的（turn-resume.md）。aborted/error 的轮下一次 send 可以续进去 */
type TurnEndState = 'done' | 'aborted' | 'error'

/**
 * 一个摘要单位：闭区间的 step id。`summaries.covers_from/to` 就是这两个数，
 * 所以从「一个 step」换成「一个 turn 的一段」不动表结构——assemble、L1 合并、
 * activateSummary 看到的仍然是连续 step 区间。
 */
export type Segment = {
  from: number
  to: number
  /**
   * 这一段的起始 turn——小 turn 攒批时一段可跨多个连续 turn（见 nextSegment），
   * 叶子文件名用这一轮的编号。turn 范围由 covers_from/to 反查 turns 表得到
   */
  turn: number
}

/**
 * 磁盘上的会话状态。
 *
 * 第 2 步做「一切都记下来，重启能恢复」，第 3a 步加了卸载（`unload`）。
 * **摘要和分层合并还没有**——它们要等交互式 CLI（§9.7 的空闲触发在一次性
 * 执行的 CLI 下永远等不到），所以 `summaries` 表建了但一行都不写。
 *
 * 分步的理由是文档原话：「持久化能独立验证而卸载不能——卸载的正确性依赖
 * 『原文确实在磁盘上』这个前提」。
 */
export type Store = {
  /** 工作区根。运行日志（runlog）在摘要等模块级函数里从这里取目录标识 */
  readonly root: string
  /** 重启后读回的 live 上下文。顺序即写入顺序 */
  load(): Message[]
  /**
   * 把当前历史落盘。**全量替换，不是追加**——理由见实现处的注释。
   *
   * 调用点是「消息定稿」的时刻（session.ts）。同步执行：这个函数返回时
   * 数据已经在 SQLite 里，`kill -9` 也丢不掉。
   */
  save(messages: Message[]): void
  /** 一个 user 消息 + 后续往返算一个 turn（design.md §9.5）。返回 turn id */
  beginTurn(meta: TurnMeta): number
  /**
   * 轮定稿时写耗时与结束状态。update 而非改 meta JSON：elapsed 是独立事实列。
   * elapsed **累加**：续接轮每次 send 各记一段干活时长，不含中间停顿。
   * opts.errorMessage：错误轮的最后一句话（前缀守卫/流错误）。reload 后 UI 的
   * 「上一轮因错误中断」提示从这来——error notice 只在 webview 内存里。
   * opts.usage：该轮累计 token 用量（session 把每次 step_finish 的 usage 相加，
   * 续接轮连上一段的合计一起给）；缺省/ null 时保留库里已有值
   */
  finishTurn(
    id: number,
    elapsedMs: number,
    endState: TurnEndState,
    opts?: { errorMessage?: string; usage?: TurnUsage | null },
  ): void
  /**
   * 本视角最后一轮的错误摘要。null = 最后一轮不是错误收尾（或没轮）。
   * turn 续写后 end_state 更新为 done，返回自然变 null——提示自动消失
   */
  lastTurnError(): { message: string; endState: string } | null
  /**
   * 下一次 send 能续进去的轮（docs/proposals/turn-resume.md）。null = 开新轮。
   *
   * 全部满足才续：本视角最后一轮以 aborted/error 结束；轮的模型与 `model`
   * 相同（dropForeignSignatures 按轮 meta 判签名归属，一轮两个模型会把新
   * 模型的签名当别家剥掉、改写前缀）；之后 turns 表没有新行（分出过任务就
   * 不续，用户拍板）；最后一条 live 消息属于这一轮，且它的 step 没卸载、没被
   * 摘要覆盖（续进来的用户消息会挂在这个 step 上，挂到已顶替的 step 等于
   * 模型看不见）
   */
  resumableTurn(model: string): number | null
  /** 续接：之后 save 的新消息归这一轮。不写库 */
  resumeTurn(id: number): void
  /**
   * `normalizeHistory` 增删过消息之后，按它报告的来源下标重排归属数组。
   *
   * **不调这个的话不报错，只是某轮历史归错 turn**——`attributeTurns` 纯按
   * 下标对齐，一次中断补 tool_result，插入点之后的全部历史整体错一位，
   * 要到摘要按 turn 分组时才炸（提案 §1.5 补记）。`applyPendingMerges` 那条
   * 路径早就有「必须通知 store」的注释，但只堵了一条路。
   */
  remapMessages(origin: (number | null)[]): void
  /**
   * applyPendingMerges 从 ctx.messages 中段剪掉已收编的存根块后调用：
   * 归属数组必须同步缩掉同样的下标。**不缩的话下一次 save 按下标对齐会全体
   * 错位**——凭空造出没有消息的幽灵 step，covers 连续性从此断裂，
   * 上层 L1 永远接不上（step-summary-rework §4.4 的坑）
   */
  pruneMessages(indices: number[]): void
  /** run loop 每条 assistant 响应开新 step（step-summary-rework §4.2） */
  beginStep(): number
  /** 当前段还有号开新 step 吗（没有 = 这一轮把段写满了，下一轮开头换段） */
  hasStepRoom(): boolean
  /** 一段（闭区间 step id）的全部消息，按落库顺序 */
  segmentMessages(segment: Segment): Message[]
  /**
   * 下一个待摘的**段**：一段连续、无摘要覆盖的 step（提案 §4.3）；通常同属
   * 一个 turn，`turnBatchTokens` > 0 时，已结束、完全未摘的小 turn 会向后
   * 攒相邻同类小 turn（整轮纳入，最多 8 轮或 token 上限），合成一条 L0。
   * 候选不依赖 live 状态；太短的也在内——走模型还是落本地 L0 由调用方按
   * summaryMinTokens 决定（见 session.summarizeOnce）。没有候选返回 null。
   *
   * 单位是 turn 而不是 step：一个 turn 里九次工具往返讲的是同一件事，
   * 按 step 摘等于把它摘九遍（§1.1）。`budgetTokens` 是单段上限，
   * 超了就切（§4.3）。
   *
   * `activeTurn` 是**正在跑的那个 turn**：只摘它中间攒满的段，开头那段（含
   * 提问）和末尾还在长的那截等它结束（turns.ts takeOpenTurnSegment）；idle
   * 时传 null。为什么不能只排除最后一个 step，见 nextSegment 的注释。
   * `turnBatchTokens` 是小 turn 攒批上限；0 = 关闭攒批（每段仍只属一个 turn）。
   */
  nextSegmentToSummarize(
    budgetTokens: number,
    activeTurn: number | null,
    turnBatchTokens: number,
  ): Segment | null
  /**
   * 这个会话域不会再续接（任务关闭、已关任务补摘）：以 aborted/error 结束的末轮
   * 也按结束切。不 seal 的话关闭排空摘不到它——边跑边关必中（interrupt 让末轮成
   * aborted），任务带着欠账合回（note task-close-aborted-tail-unsummarized）
   */
  seal(): void
  /**
   * 删掉一行摘要。只用来收拾**没能生成完**的行（pending / generating）。
   *
   * 不删的话那一段 step 就永远补不上：`nextSegment` 算「已覆盖」时不看 status，
   * 一行卡住的 pending 会永久占着它盖的 step，谁也不会再去摘。而 covers 上的
   * 洞会让 `pickMergeGroup` 的连续性判断断掉——合并从此起不来。归档掉的那个
   * 真库里 213 条 pending 加上 L0 合并停滞，就是这么攒出来的。
   *
   * 带 `in_context = 0` 的守卫：生效中的行删掉会让那截历史凭空消失。正常流程
   * 到不了（`activateSummary` 只认 ready），这条是防御。
   */
  dropSummary(id: number): void
  /**
   * 段头那一步是否已卸载（「碰头即上岗」的判定，提案 §11.6 坑三的修法）。
   * 补摘直通生效和 run.ts 卸载路径共用这一条规则，两条路必须同源
   */
  segmentHeadUnloaded(segment: Segment): boolean
  /** 工具原始输出的落盘句柄（§9.3 的第 ① 层）。调用方负责 close */
  rawSink(toolCallId: string): RawSink
  /**
   * 把这些下标的 live 行标记为已卸载，返回各自的归档路径（工作区相对）和
   * turn 归属。下标对齐 `load()` 的顺序。
   *
   * **只改 state，不动 content_json**——原文就是靠这个留在库里的。调用方拿
   * 返回的路径去构造截断版消息，下一次 `save` 会把截断版作为新的 live 行插入。
   */
  unload(indices: number[]): UnloadedRef[]
  /**
   * 把这些 step 标为冷（原文已不在 context，摘要可以顶替）。
   *
   * **和 `unload` 分开**：卸载单位是 turn（§4.5 ④），但一个 turn 里裁剪后
   * 一个字不变的短消息不会进 `unload` 的 indices——给它们也存一份「原文」
   * 就是往库里写内容完全相同的两行。于是「这个 step 还有没有 live 行」
   * 不再等价于「它冷了没有」，判冷得由决定冷热的那一方直接说。
   */
  markCold(stepIds: number[]): void
  /**
   * 登记卸载刚生成的存根：原文早已归档，存根不再追加进 turns/*.jsonl。
   * 归档按内容指纹去重，存根内容≠原文，不登记就会被下一次 save 当新消息
   * 追加一遍——2026-09-30 真库 016 桶 11235 行里 4043 行是这种副本，其中
   * 1469 行只丢了 reasoning、没有「已卸载」标记，按文本认不全。
   * 换模型剥签名后的消息同理（session.ts dropForeignSignatures，2026-10-07
   * 某项目实锤）：指纹变了但原文已在，登记后不再追加
   */
  markStubs(stubs: Message[]): void
  /**
   * 追加一行「这次请求四个区各占多少」到 `memory/regions.jsonl`。
   *
   * **不入库。** 它是给人事后调比例看的（提案 §13.4 那几组数就是这么来的，
   * 只不过当时是手工抓包反推），不参与任何运行时判断，也不需要被 `load()`
   * 读回来。放进 SQLite 就得管迁移、管 `DELETE` 的时机；删一个 jsonl 文件
   * 不影响会话的任何一点状态。
   *
   * 行里带本会话的 owner（主任务 null / 任务名）：主任务和任务共用同一个
   * memoryRoot，谁装配请求谁追加一行——没有归属标记的话面板读尾行就是
   * 「最后写入者赢」，任务视图看到主任务的数字（get_regions 的坑，2026-09-24
   * 任务实测：任务面板显示主任务的 137k live、主任务面板显示任务的几十 k）
   *
   * `real` = 同一次请求 API 报回的输入 token（缓存读写都算，totalInputTokens
   * 口径）。null = 没拿到（请求失败/被守卫拦下/渠道没报/服务端多轮
   * serverRounds——各轮累加的计费量不是上下文大小）。各区仍存字符密度
   * 估算原值，面板按 real/估算和 同比例缩放显示——模型切分各不相同，估算器
   * 校不准，只有 usage 是这个模型的真账（2026-09-29 拍板）
   */
  recordRegions(sizes: RegionSizes, budget: number, real: number | null): void
  /**
   * 把一段的摘要落成叶子文件（`summaries/turn-000087-s000123.md`，提案 §4.3）。
   *
   * 正文只在文件里，不进 `summaries.text`——库里那一列存的是**描述**，
   * 也就是进 context 的那一行。这正是 §4.4 的分辨率梯度：正文（叶子文件）
   * → 键（name+描述）→ 内部节点一行，每一级都是换个已有的表示，没有二次生成。
   */
  writeLeaf(segment: Segment, leaf: Omit<Leaf, 'turn' | 'coversFrom' | 'coversTo'>): void
  /**
   * 这几条摘要的叶子正文，按 summary id。**只给热区那几条用**（§4.4）。
   *
   * 查不到就不在返回值里——摘要生成了但模型没按格式输出（C 步的降级路径）、
   * 或者文件被删了，都是这种。调用方按「没有正文」走温区渲染，不是报错
   */
  leafBodies(summaries: Summary[]): Map<number, string>
  /** live 消息连同它们的 turn 归属。拼装（`assembleContext`）要按 turn 对齐 */
  liveWithTurns(): LiveMessage[]
  /**
   * 历史分页（往上拉加载）：读 `unloaded` 原文行，按 (turn, step, id) 从新到
   * 旧翻页，返回时翻回正序（老→新），供 UI 直接 prepend。
   *
   * - cursor=null：第一页，从最新的 unloaded 行起（即紧贴 live 区下方）
   * - cursor / next 是 **step id**（不是 messages.id，理由见 beforeStep），
   *   一页按整 step 截：凑够 limit 行后补齐最老那个 step
   * - 返回的 next：下一页的 cursor；null = 到底。**hasMore 的判定在
   *   SQL 里数一次**，不靠「返回条数 < limit」——那要假设没有并发写入，
   *   而后台摘要线程恰好会并发地翻行状态
   * - live：live 行也进分页（窗口版底稿，游标从窗口第一个 step 起），见 historyStates
   */
  historyPage(
    cursor: number | null,
    limit: number,
    restoredIds?: readonly number[],
    live?: boolean,
  ): { rows: HistoryRow[]; next: number | null }
  /** 回放基线用原文替换 live 存根；返回已展示行 id，分页不重复取。 */
  historyOriginals(
    live: LiveMessage[],
    recentSteps?: number,
  ): { rows: LiveMessage[]; restoredIds: number[] }
  /**
   * 批查若干轮的 meta/耗时。给 webview 基线用：live 轮不走 historyPage
   * （那是 unloaded 翻页的查询），但页脚要的「当时模型·耗时」一样得从
   * turns 行读——重启后 lastFooter 这种内存态清零，只剩落盘值可用
   */
  turnsInfo(turnIds: readonly number[]): Map<
    number,
    {
      meta: TurnMeta | null
      elapsedMs: number | null
      finishedAt: number | null
      usage: TurnUsage | null
    }
  >
  /**
   * 最近响应的恢复时刻（epoch ms）。null = 库里没有 assistant 回复。
   *
   * 只给缓存过期判断做**重启兜底**（提案 §12）：正常计时走 session 闭包里的
   * lastResponseAt（响应结束时刻）。assistant 在流结束后的 save 中建 step，
   * steps.started_at 是回复落盘时刻，不是请求开始。兼容已有的轮完成时间，
   * 两者取较新者：续接轮可能还留着上次中断的 ended_at，不能盖过新回复。
   * 2026-10-26 某真实项目：未完成轮退回 turn.started_at，把 17.5 秒误算成 22 分钟。
   * 最近 assistant 的口径参考 CC services/compact/microCompact.ts:434；step/轮取较新者为本项目兼容。
   */
  lastRespondedAt(): number | null
  /** 当前 owner 的超预算工作交接（.simple-code/memory/handoff/<owner>.md），内存缓存 */
  handoff(): Handoff | null
  /** 覆盖写入当前 owner 的工作交接 */
  saveHandoff(handoff: Handoff): void
  /** 清空当前 owner 的工作交接（stale 压缩点、交接失败或任务关闭） */
  clearHandoff(): void
  /**
   * 每条 live 消息所在轮的产出模型（turns.meta.model，`provider/name`；
   * 老库无 meta 的轮为 null）。下标对齐 `load()`。给 send 判「历史里哪些
   * reasoning 签名不是当前模型签的」用（session.ts dropForeignSignatures）
   */
  liveTurnModels(): (string | null)[]
  /**
   * system prompt 三个磁盘源段的快照（agents 是 clamp 后的；null = 该段
   * 不进 prompt，与 readNotesIndex 等的 null 语义一致）。建会话时缓存还
   * 热就沿用，见 schema.sql.ts prompt_snapshot 的表注释
   */
  readPromptSnapshot(): {
    agents: string | null
    userAgents: string | null
    notes: string | null
    lessons: string | null
  } | null
  writePromptSnapshot(snap: {
    agents: string | null
    userAgents: string | null
    notes: string | null
    lessons: string | null
  }): void
  /** 前缀不变式基线（prefix-guard.ts）：本会话域上一次请求的指纹 JSON */
  readPrefixBaseline(): string | null
  writePrefixBaseline(fingerprint: string): void
  /**
   * 预算基线的真实用量（见 schema.sql.ts 的 usage_baseline 注释）。null =
   * 没有记录（新库 / 从没跑过）或记录是别的模型数的，调用方按「没有基线」处理。
   * model 用 `provider/name` 全身份，与 TurnMeta.model 同口径
   */
  readUsageBaseline(model: string): { usage: Usage; anchor: string } | null
  writeUsageBaseline(usage: Usage, anchor: string, model: string): void
  /**
   * 前缀改写放行票（prefix-guard.ts 的 ticket）：set 落票、take 读并删。
   * 按 owner 分票——主任务和任务各压各的，谁的票只放行谁的下一次请求
   */
  setRewriteTicket(): void
  takeRewriteTicket(): boolean
  /**
   * 本会话域最后一轮的产出模型（turns.meta.model，`provider/name`）。模型
   * 切换告知的判据（session.ts send）：拿它跟当前模型比，不比 setModel
   * 的调用——reload 后宿主恢复上次选择也调 setModel，按调用判会插假告知
   * （2026-10-17 真机抓到）。没有轮或老库无 meta → null（不告知）
   */
  lastTurnModel(): string | null
  /** 库内最后一轮的本地日期（M-D，与时间戳同格式）——send 入口比对今天，
   *  跨天则注入日期变更告知（2026-11-02 拍板，同 model_switch 模式） */
  lastTurnDay(): string | null
  /** at（ms）之后开始的轮数，**不分 owner**：主任务与其他任务平权（note
   *  task-parity）。自动反思的门槛计数（vscode reflect-auto.ts）。fork 插的
   *  reserved 锚不是真的一轮，不算 */
  turnsSince(at: number): number
  /**
   * 取走「合并待压缩」标记（读并删，一次性）。finalizeTask（任务合并还俗）
   * 落的——合并改写了主任务的前缀（经历摘要进场），这个改写必须搭压缩的
   * 车才合法（前缀不变式），而合并那一刻会话多半不在手上，只能标记等
   * 下一次请求把它当压缩触发处理（run.ts unloadIfNeeded）
   */
  consumeMergePending(): boolean
  /**
   * 给**内存里的**历史配上 turn 归属，供发请求前拼装用。
   *
   * 跟 `liveWithTurns` 的区别是数据从哪来：那个读库，这个用调用方传进来的数组。
   * loop 每轮都在改内存历史（卸载就地改写、normalize 重建数组），改完还没
   * `save` 就要发请求，这时库里是上一轮的状态。
   *
   * 归属规则跟 `save` 共用一份（老消息保留原归属，新增的算当前 turn）——
   * 两处各写一遍的话，摘要会盖错 turn，现象是 context 里某轮凭空消失或重复。
   */
  withTurns(messages: Message[]): LiveMessage[]
  /** summaries 表全部行。调用方自己按 `inContext` 过滤 */
  summaries(): Summary[]
  /**
   * 可见行的轻量列（不含 text/head/archive_path/name/source，也不回查 turn）：
   * 选组/尺寸/指纹用。大库可见行上万时整表读全文 50–440ms/kick，这里只取
   * 判定需要的列
   */
  summariesLite(): SummaryLite[]
  /** 按 id 取可见行全文（只给真正选中要渲染/合并的少量成员）。不存在的 id 忽略 */
  summariesByIds(ids: number[]): Summary[]
  /**
   * 可见行的值指纹（`sqlFingerprint` 的 SQL 现算）：行集或聚合列的值变了
   * 它就变，别的连接写库也立刻反映。无活预检（session.ts 的 mergeIdle、
   * `applyMerges` 的 applyIdle）拿它对比「上次完整计算没活」时的记录，
   * 一致才跳过整表读
   */
  summaryFingerprint(): string
  /**
   * 只取在场行（`in_context = 1`），顺序同 `summaries()`。每步拼装只用得到
   * 这些——全量读要把已被替代的几千行也转成对象，大库每次 40–140ms，一步
   * 读好几遍（2026-11-25 某项目 压测：可见 8888 行、在场 77 行，50ms → 3ms）
   */
  inContextSummaries(): Summary[]
  /** 可见行里最大的 id，没有行时为 0。kickSummary 靠它判断「摘要有没有进展」 */
  newestSummaryId(): number
  /** 全部 cue 行（turn → 成品行）。渲染是纯函数读，任务视角也读对话行——
   *  继承轮带着它的 cue 一起被继承，语义一致。2026-10-14 起不再写入
   *  （cue.ts 换芯为关键词异步注入，走 async_cues），历史行继续渲染 */
  cues(): Map<number, string[]>
  /** async_cues 表（选择器时代的轮内注入）：锚在「step 的第 after 条消息
   *  之后」。写入方 2026-12-08 退役（recall 瘦身），历史行继续渲染（cues()
   *  同款先例）；touch 的现行注入走 saveTouchCue/touch_cues */

  /** 动作联想（touch-cue.ts）：一步至多一条，同样 DO NOTHING、注入后不变 */
  saveTouchCue(cue: { stepId: number; after: number; lines: string[]; names: string[] }): void
  /** 轮内注入（stepId → 锚点与成品行），async_cues 历史行与动作联想合并。读自己的 + 主任务的：
   *  老任务（v3 fork）继承了主任务原文行，行上的注入照旧渲染；新任务视图里没有
   *  主任务的 step（号段互不重叠），主任务的锚点落不进来 */
  asyncCues(): Map<number, AsyncCue>
  /** 在场原文最早的 step（可见 live 消息的 MIN(step_id)），无则 null——recall 去重：
   *  覆盖/锚在它之后的东西，原文还在上下文里。存根也算（step 已 unloaded、
   *  工具输出换成了存根，对话文字仍在场）；卸载从最老的来，在场段是连续尾巴 */
  liveStepFloor(): number | null
  /** 锚点 step ≥ fromStep 的轮内注入用过的名字（kind:name），两种注入都算。只算
   *  自己的：主任务在任务开出之后注入的不在任务上下文里，算进来会把任务该提的滤掉 */
  asyncCuedNamesSince(fromStep: number): Set<string>
  /** 缝 (from, to) 开区间里有没有内容痕迹（可见消息/外主 steps）——跨缝合的第②③道保险 */
  gapHasContent(from: number, to: number): boolean
  /** 建一条摘要行，返回 id。text 先存占位，ready 时再换 */
  addSummary(row: Omit<Summary, 'id' | 'owner' | 'turnFrom' | 'turnTo'>): number
  /**
   * 卸载这个 step 时启用它的 L0 摘要：翻 `in_context`，补上原话开头和归档路径。
   *
   * **head 和 archivePath 由这里自己从库里算**（`headOfStep`），不从调用方
   * 收。原来是 run.ts 从「刚被卸载的那几条」里取，但第 0 层改成只裁工具
   * I/O 之后（提案 §4.2），文本消息永远不进那个集合，头部就退化成
   * `(tool_call)` ——§1.2 那 15% 垃圾的来源之一。
   *
   * **返回是否真的启用了。** 只有 `status = 'ready'` 的行才启用——摘要还在
   * 生成（或压根没生成）时返回 false，调用方走 3a 的截断存根（§9.7 的降级路径）。
   * 判断放在 SQL 里而不是让调用方先查再改：查和改之间摘要可能刚好写完，
   * 两条路径都走一遍的话 context 里会既有摘要又有存根。
   */
  activateSummary(stepId: number): boolean
  /** 已卸载（推进线过）的 step id 集合。存根段水位的口径要用：已卸未
   * 顶替的内容——存根和裁不动的原文——都算「等摘要收的滞留」 */
  unloadedSteps(): Set<number>
  /** 摘要生成完了。**只动这两个字段**，别顺手改 in_context——生效是 3b-2 的事 */
  finishSummary(id: number, text: string, name: string): void
  /** 标记开始生成。分出来是为了让「同时只有一个在跑」这件事在库里也看得见。
   *  同时登记为本进程在途：兄弟会话开库的清理跳过它（dropUnfinishedSummaries） */
  startSummary(id: number): void
  /**
   * 合并落库（§9.1 的「合并」，**只写这里，context 不动**）：插入上层行，
   * 把成员的 `superseded_by` 指过去。一个事务——插了父行但成员没标的话，
   * 下次合并会把这些成员再吃一遍，一份历史进两个 L1
   */
  recordMerge(
    row: Omit<Summary, 'id' | 'owner' | 'turnFrom' | 'turnTo'>,
    memberIds: number[],
  ): number
  /**
   * 申请停车（碎片兜底第二层，2026-12-15）：只置 parked=1，不动
   * in_context/status/covers；真正的上下文改写由下一个压缩点的 applyMerges
   * 完成（前缀不变式）。返回是否命中——只能停自己视角下 ready、未被替代、
   * 尚未停车的行。
   */
  parkSummary(id: number): boolean
  /**
   * 生效（§9.1 的「生效」）。把所有「待生效」的塌缩换进来：子孙 → 0，
   * 链根 → 1，**一个事务、一次调用全部应用**（不是逐个合并地应用）。
   *
   * 返回被换出 context 的 turn id 集合——调用方要拿它修剪内存里的截断存根，
   * 不修剪的话 token 估算看不见这次释放，卸载会多卸一批（「生效先于卸载」
   * 就白设计了）
   */
  applyMerges(): Set<number>
  /**
   * 内存里的截断存根删掉之后，turn 归属缓存跟着缩。跟 `unload` 缩 turnOf
   * 是同一个道理：`turnOf` 和内存 messages 按同一谓词（turn id 在集合里）
   * 各自过滤，两边条数才仍然对得上
   */
  close(): void
  /**
   * 主干视角（task-trunk 规则 10）：同一连接上 owner='trunk' 的 store，只用来
   * 维护那套压好的摘要（summaries/gapHasContent/recordMerge/applyMerges）
   */
  trunk(): Store
  /** 已关任务的视角（补摘用，session.ts backfillClosedTasks）：同一连接、owner=任务、
   *  已 seal。forkTurn 取 0——只摘它自己的轮，老 v3 任务继承的主任务轮不归它摘 */
  closedTask(owner: string): Store
  /** 已关任务里还有 step 没摘的那些（segments.ts closedDebtOwners） */
  closedDebtOwners(): string[]
  /** step 所在段补了摘要：清掉拉过这段的记录，让它们重拉（segments.ts releasePulls） */
  releasePulls(step: number): void
  /** 有没有可拉的段（已合回、别人的、号比自己当前段低、没拉过）——压缩点的触发条件之一 */
  pullPending(): boolean
  /** 压缩点调：把可拉的段的摘要复制成自己的（规则 5），返回复制的行数 */
  pullSegments(): number
  /** 本会话尚未合回的段区间（任务关闭收口按段归并用，防跨段合出被 finalizeTask 删掉的行） */
  ownSegmentBounds(): Array<{ floor: number; ceil: number }>
  /** 算某 step 在本会话视角下的首话与叶子归档路径（关闭收口补全未进场 L0 的 head/archivePath） */
  headOf(stepId: number): { text: string; archivePath: string }
  /**
   * 段合回检查（规则 4）：full 且段内 step 全被摘要覆盖的段标 merged，主干接着
   * 把所有没拷过的已合回段拷进来（规则 10）。返回主干这次新拷的行数。幂等
   */
  mergeSegments(): number
  /** 取走投给本会话的任务回调（task-trunk 规则 12），按投递顺序。取即标记，
   *  调用方负责把它们插进历史 */
  takeTaskResults(): string[]
}

/**
 * 任务的会话域：同一个库里「我是谁、看得见哪些轮」。主对话（无 scope）看得见
 * owner IS NULL 的一切；任务只看自己 owner 的轮。step 号在各自的段里取
 * （segments.ts，主任务也一样）；turns/messages/summaries 全局自增。
 *
 * forkTurn / inheritCeil 只有 task-v3 fork 出来、升级时还开着的老任务才非 0：
 * 它们 fork 时复制了主任务那时的上下文（行归任务、轮与 step 是主任务的），
 * 这批「继承的」行仍按 v3 的规则留在原地、由任务的私有摘要顶替。新任务（task-trunk）
 * 两个都是 0，所有继承判据自然落空
 */
export type TaskScope = {
  owner: string
  /** 老任务的继承上界（含）：owner IS NULL 且 id ≤ 此值的轮对它可见。新任务 0 */
  forkTurn: number
  /** 老任务继承段的 step 上界（v3 manifest 的 stepFloor）。新任务 0 */
  inheritCeil: number
}

/** 一轮写出了段（段宽 10000，正常走不到）。上抛为轮错误 */
export class SegmentFullError extends Error {
  constructor(axis: string) {
    super(`steps 号段用尽（${axis}）——这一轮写了太多步`)
  }
}

/** migrations 表里「这个老任务的继承上下文已复制」的标记名（task-v3 遗产，关闭时清） */
export const copyMarker = (owner: string): string => `task-context-copy:${owner}`

/** 当前 owner 的预压缩工作交接文件路径（明文可读，按 owner 隔离） */
export const handoffPath = (root: string, owner?: string | null): string =>
  join(root, MEMORY_RELATIVE, 'handoff', `${owner ?? 'main'}.md`)

/** owner 是我们生成的 'task-<base36>'，进 SQL 片段前校验形状（防注入兜底） */
const safeOwner = (owner: string): string => {
  if (!/^task-[a-z0-9]+$/.test(owner) && owner !== TRUNK) throw new Error(`非法 owner: ${owner}`)
  return owner
}

export function openStore(folderPath: string, opts: { task?: TaskScope } = {}): Store {
  // 排除出 git 要赶在用户第一次 add 之前——openStore 是三端必经点
  ensureGitIgnored(folderPath)
  const dir = join(folderPath, MEMORY_RELATIVE)
  const rawDir = join(dir, 'raw')
  const turnsDir = join(dir, 'turns')
  mkdirSync(rawDir, { recursive: true })
  mkdirSync(turnsDir, { recursive: true })

  const dbPath = resolve(dir, 'state.db')
  const db = openDb(dbPath)
  db.exec(SCHEMA)
  migrate(db)
  backfillMessageOwner(db)
  // 平铺老归档挪进桶（幂等，见 buckets.ts）。挪了文件才要重写 db 里
  // summaries.archive_path 的老平铺指路牌——那是模型点名读的路径，
  // 留着死链等于迁移自己制造「No such file」
  if (migrateToBuckets(dir) > 0) rewriteLegacyArchivePaths(db)
  dropUnfinishedSummaries(db, inflightOf(dbPath))
  repairAppliedChains(db)

  /**
   * **惰性创建**：open 的时候不建 turn，第一次 save 才建。
   *
   * 开 store 就无条件建一个的话，每次启动都在库里留一个没有任何消息的孤儿
   * turn——`SELECT * FROM turns` 看着像跑过一轮，其实是空的。第 3 步按 turn
   * 做合并边界（§9.5），空 turn 会让「10 个 turn 合并成 1 条」的计数虚高。
   * 实测踩到过：开一次 store 就多一行。
   */
  // 旧 turn 语义的 summaries 一次性清空：covers 引用 turn_id，与新的 step_id
  // 语义无法区分。用 PRAGMA user_version=2 标记「step 语义已就位」——老库
  // 首次升级时版本还是 0/1，清空后置 2；之后任何 reopen 都不再触发
  if ((db.all<{ user_version: number }>(`PRAGMA user_version`)[0]?.user_version ?? 0) < 2) {
    db.run(`DELETE FROM summaries`)
    db.exec(`PRAGMA user_version = 2`)
  }

  // turns.meta：每轮的模型/档位快照（页脚按轮显示用）。CREATE TABLE IF NOT
  // EXISTS 对已存在的表不加列，ALTER 又没有 IF NOT EXISTS——catch duplicate
  // column 保持幂等。**不动 user_version**：那是 compact 迁移的版本号槽
  // （`>=3` 判定），混用会让它被跳过
  try {
    db.exec(`ALTER TABLE turns ADD COLUMN meta TEXT`)
  } catch (error) {
    if (!String(error).includes('duplicate column')) throw error
  }

  backfillSteps(db)
  reconcileStepUnloaded(db)
  compactLegacyBacklog(db)
  // 必须在 compactLegacyBacklog 之后：后者按 step 取「最长那条消息」当锚点
  // （`headOfStep`），而清洗会折叠叠加的卸载标记、改变「最长」是哪条。
  // 反过来先清洗的话，压实迁移在老库上选出的锚点跟这次不一样——两个一次性
  // 迁移之间有顺序依赖，不写下来下次就会有人按字母序重排
  cleanupLegacyRows(db)
  // 老库登记段（task-trunk）：要在 backfillSteps 之后——段按已有 step 切
  registerLegacySegments(db, folderPath)
  // 开库补一次 FTS 同步：老库首跑全量灌入（一次性），之后这里通常是
  // 空操作——增量真正的落点是 save 尾部。游标在段上，所以排在登记之后
  syncSearchIndex(db)
  return buildStore(db, folderPath, dir, turnsDir, opts.task ?? null, () => db.close())
}

/** 主干的会话域（segments.ts TRUNK）：没有轮，只有一套摘要 */
const TRUNK_SCOPE: TaskScope = { owner: TRUNK, forkTurn: 0, inheritCeil: 0 }

/**
 * 待生效合并的滞留止损阈值（2026-12-19 校准，12-22 去掉 30 行硬门槛）：
 * 一次大的 budget 压缩激活十来条 L0 后，后台几秒合完几批 L1 只省 ~2k tokens，
 * 为这点空间打断刚建好的热缓存（重算 30k–60k）反而亏。12-22 真机 30 行硬门槛
 * 在 20 秒内连撞两次（短文本 30 行只省 ~1–2k），反复卸载打断缓存，证明条数
 * 不是体积：只有按真实渲染口径算净省 ≥ 8k tokens 才提前发车，其余一律等下次
 * 自然压缩点搭车。
 */
const STALE_MERGED_CHECK_ROWS = 15
const STALE_MERGED_SAVED_TOKENS = 8_000

/**
 * 一个会话域视角下的 store。openStore 建主连接后调它；主干视角（`trunk()`）
 * 共用同一连接再调一次——同进程第二个连接会撞锁（lesson
 * sqlite-same-process-busy-timeout-useless），且主干只在这个进程里维护
 */
function buildStore(
  db: Db,
  folderPath: string,
  dir: string,
  turnsDir: string,
  scope: TaskScope | null,
  closeDb: () => void,
): Store {
  // ── 会话域派生物 ──
  let trunkView: Store | null = null
  /** seal() 之后：异常结束的末轮不再按「可能续接」留着不摘 */
  let sealed = false
  const handoffFile = handoffPath(folderPath, scope?.owner)
  let handoffLoaded = false
  let handoffCache: Handoff | null = null
  /** 本进程在途摘要登记（与 openStore 同一个键，见 dropUnfinishedSummaries） */
  const inflight = inflightOf(resolve(dir, 'state.db'))
  /** 段的 owner 键（segments.ts）：主任务 ''，主干 'trunk' */
  const segKey = scope?.owner ?? ''
  /** 只拉号比自己当前段低的（规则 5）。主干没有请求前缀，全拉；还没开过段的
   *  会话下一段必在一切之上，也全拉 */
  const pullBelow = (): number =>
    segKey === TRUNK
      ? Number.POSITIVE_INFINITY
      : (currentSegment(db, segKey)?.floor ?? Number.POSITIVE_INFINITY)
  /** 拉段开关（2026-11-21 用户定）：主任务（''，无 manifest）恒开＝merged 即拉
   *  （2026-11-19 之前的完整行为）；任务看 manifest，缺省＝完全独立一段不拉；
   *  主干视图（'trunk'）不走 pullSegments（mergeSegments 直连），保险起见恒开。
   *  每次现读（UI 开关改 manifest 后跑着的任务下一轮就生效）——任务 manifest
   *  几 KB，轮级频率无感 */
  const pullEnabled = (): boolean =>
    segKey === '' || segKey === TRUNK || manifestPullSegments(folderPath, segKey)
  // turns 表的可见条件（带别名 turns.，查询里 turns 无别名时替换掉前缀）
  // 对话侧要排除 reserved 锚（fork 占段头的行，owner=NULL 但没有内容）——
  // 不排的话 lastTurnId 会把它当「当前轮」
  const turnCond = scope
    ? `(turns.owner = '${safeOwner(scope.owner)}' OR (turns.owner IS NULL AND turns.id <= ${scope.forkTurn}))`
    : `(turns.owner IS NULL AND turns.state != 'reserved')`
  // steps 查询的可见过滤（按轮）
  const turnVis = `turn_id IN (SELECT id FROM turns WHERE ${turnCond})`
  // 消息行归属（messages.owner）。上下文隔离（note task-context-isolation）：
  // 任务不再读主任务的 live 行，fork 时主任务上下文里的行被**复制**一份归
  // 任务所有（copyInheritedContext），之后两边各压各的。所以消息可见性按
  // 行的 owner 判，不按轮判——复制行的 turn_id 仍是主任务的轮
  const ownerEq = scope ? `owner = '${safeOwner(scope.owner)}'` : 'owner IS NULL'
  const msgVis = scope ? ownerEq : `${ownerEq} AND ${turnVis}`
  // 前缀改写放行票的键（setRewriteTicket）：与 merge-rewrite-pending 同表，按 owner 分
  const rewriteTicket = scope ? `prefix-rewrite-allowed:${scope.owner}` : 'prefix-rewrite-allowed'
  // historyPage 的 JOIN 里 turns 别名是 t
  const turnCondT = scope
    ? `(t.owner = '${safeOwner(scope.owner)}' OR (t.owner IS NULL AND t.id <= ${scope.forkTurn}))`
    : `(t.owner IS NULL AND t.state != 'reserved')`
  // 摘要可见（task-v3 起按 owner 列判）：对话只看自己的（owner IS NULL）；
  // 任务看自己的私有 + 对话的（继承摘要）。老库的行 owner 全 NULL，语义
  // 不变。比 v3 初版「covers→step→turn→owner」的迂回判据直，且天然支持
  // 任务的私有继承段摘要（那种行 covers 的是对话 step，旧判据挡不住它
  // 漏进对话视角）
  //
  // 继承只到 fork 点：covers_to ≤ stepFloor（fork 时 steps 的 max）。fork
  // 后对话自己的摘要（covers 跳段后的 step）不是任务的历史——2026-09-23
  // 真机漏过：任务视角把对话 fork 后 60 轮的 L1 排在自己的轮后面发给模型，
  // 对话一进场任务前缀就变（前缀守卫抓到，messages 第 37 条起不同）
  //
  // 上下文隔离之后（fork 时主任务的摘要复制一份归任务），任务只看自己的行
  // ——主任务之后的进场/合并/生效只改它自己的行，任务那份纹丝不动
  const sumVis = ownerEq
  // steps 可见（steps 别名 s）。任务侧含继承段：继承的 step 由任务摘成
  // **私有摘要**（owner=me，对话不可见）——这是任务压缩继承段的正路；
  // 对话 fork 后新轮（owner NULL 且 > forkTurn）不含在内，那是对话的活
  // 历史。已被可见摘要覆盖的 step 由候选查询自己排除（对话已摘过的继承
  // 段不会重复摘）
  const stepVis = `s.turn_id IN (SELECT id FROM turns WHERE ${turnCond})`
  // 写域：live 行的删/卸/换只许碰自己的轮。读域（msgVis）带继承是 fork
  // 语义——任务窗口看得见 fork 前的对话 live；但 replaceLive 是全量
  // DELETE+INSERT，拿读域删会把对话的 live 行删掉、再以任务段的 id 重插
  // 一遍（对话丢 live、两边乱序）。对话侧写域=读域
  // 复制行（继承段）同样不在写域里：任务只删/重插自己轮的行，复制行作为
  // 「继承的」留在原地（replaceLive 按 forkTurn 跳过），由私有摘要顶替
  const ownVis = scope ? `${ownerEq} AND turn_id > ${scope.forkTurn}` : msgVis
  // 这行是不是自己的（任务模式）。自己的轮 ∈ (forkTurn, turnCeil)，
  // 继承的 ≤ forkTurn。对行和归属数组都适用
  const forkTurnOf = scope?.forkTurn ?? null
  const isOwnTurn = (turnId: number): boolean => (forkTurnOf === null ? true : turnId > forkTurnOf)
  // step 号在自己的段里取（segments.ts；主任务与任务一样）。段在轮开始时定
  // （beginTurn → segmentForTurn），续接轮沿用当前段；还没有段（新库第一轮
  // 之前就要建 step 的路径）就现开一个。种子 = 段内现 max，会话内单调
  let stepSeg = currentSegment(db, segKey)
  let stepSeed: number | null = null
  const segTop = (seg: SegmentRow): number =>
    db.all<{ n: number | null }>(
      `SELECT MAX(id) AS n FROM steps WHERE id > ? AND id <= ?`,
      seg.floor,
      seg.ceil,
    )[0]?.n ?? seg.floor
  const nextStepId = (): number => {
    stepSeg ??= openSegment(db, segKey, folderPath)
    const seg = stepSeg
    stepSeed ??= segTop(seg)
    stepSeed += 1
    if (stepSeed > seg.ceil) throw new SegmentFullError(`段 ${seg.id}`)
    return stepSeed
  }

  let currentTurn: number | null = lastTurnId(db, turnCond)
  /** 当前 turn 的身份快照。beginTurn 写、save 的惰性建 turn 也读它 */
  let currentMeta: string | null = null
  /**
   * 每条 live 消息属于哪个 turn，下标对齐 `save` 收到的数组。
   *
   * **必须记着**：`replaceLive` 会 DELETE 再重插，重插时如果一律用当前
   * turn，上一轮的消息就被改嫁到新 turn 了。真实跑出来的 bug——归档文件
   * 是对的（append-only 写完不动），只有 SQLite 错，跑起来完全正常，
   * 要到第 3 步按 turn 合并（§9.5）才会炸。
   */
  let turnOf: number[] = loadTurnIds(db, msgVis)
  /** 每条 live 消息属于哪个 step。约束与 turnOf 相同（replaceLive 重插问题） */
  let stepOf: number[] = loadStepIds(db, msgVis)
  let currentStep: number | null = lastStepId(db, turnVis)
  /**
   * 已经写进 `turns/*.jsonl` 的消息指纹。
   *
   * **不能用「已写条数」这个下标游标**，虽然那样更省内存。卸载会让 live
   * 集合变短，下标随之整体平移，于是同一个游标一会儿指向 A 一会儿指向 B：
   *
   * - 游标偏大 → 新消息被当成"已归档"**静默跳过**，归档里缺一段
   * - 游标偏小 → 已写过的又追加一遍，归档里同一段对话出现两次
   *
   * 两种都真实发生过，而且**症状只在归档文件里**——SQLite 和 context 全都
   * 正常，只有 cat 归档的模型会看到错乱的历史。
   *
   * 用内容指纹就跟下标彻底脱钩了。代价是每条消息多存一个字符串，
   * 而 live 集合被窗口限着（几十到几百条），量级可以忽略。
   */
  const archived = new Set<string>(loadLive(db, msgVis).map(fingerprint))

  return {
    root: folderPath,
    /**
     * **只还 live 消息，不拼摘要。**
     *
     * 提案 §4.1 说要在这里拼，那是错的——错得很隐蔽，实测出来的：
     * session 拿 `load()` 的结果当内存历史，之后每轮 `save()` 原样写回库。
     * 在这里拼的话，摘要文本会作为一条**真的 live 消息**入库，下次 `load()`
     * 又给它拼一次——重启一次多一份，跑十次十份，全程不报错。
     *
     * 所以拼装只有一个点：`run.ts` 发请求前（`assembleForRequest`）。库和内存
     * 里存的始终是 live 原样，摘要只在「要发出去的那份」里出现，不回流。
     */
    load: () => loadLive(db, msgVis),

    save: (messages) => {
      // 分段计时（2026-10-30 观测版）：真机每个工具步「llm 结束 → tool_run」
      // 主线程被占 0.5–1.1s，loop_lag 1–2s 档每天上百条，save 是头号嫌疑但
      // 没量过。先拿分段数字再决定改哪段（note loop-lag-is-macos-sleep）
      const t0 = Date.now()
      currentTurn ??= createTurn(db, currentMeta, scope?.owner ?? null)
      turnOf = attributeTurns(messages, turnOf, currentTurn)
      stepOf = attributeSteps(messages, turnOf, stepOf, currentStep ?? 0, () => {
        // currentStep 为 null 时 currentTurn 一定已就位（上面 ??= 保证）
        currentStep = createStep(db, currentTurn ?? 0, nextStepId())
        return currentStep
      })
      const t1 = Date.now()
      replaceLive(db, turnOf, messages, stepOf, ownVis, forkTurnOf, scope?.owner ?? null)
      const t2 = Date.now()
      // 归档只追加没写过的。它是给模型 cat 的诊断材料（§9.3 第 ② 层），
      // 不是恢复来源——恢复读的是 SQLite。少写比重写整个文件好：
      // append-only 的文件崩溃时不会写坏
      let chars = 0
      for (const [index, message] of messages.entries()) {
        const id = fingerprint(message)
        chars += id.length
        if (archived.has(id)) continue
        archived.add(id)
        appendToArchive(turnsDir, turnOf[index] ?? currentTurn, message)
      }
      const t3 = Date.now()
      // search 的 FTS 增量同步（search-index.ts）：新 step 聚合入倒排表。
      // 放 save 尾部——写路径只有宿主，CLI 查询只读，无并发写
      syncSearchIndex(db)
      const t4 = Date.now()
      logRun({
        ev: 'store_save',
        folder: folderPath,
        ...(scope?.owner ? { owner: scope.owner } : {}),
        msgs: messages.length,
        chars,
        ms: t4 - t0,
        attr: t1 - t0,
        live: t2 - t1,
        archive: t3 - t2,
        index: t4 - t3,
      })
    },

    beginTurn: (meta) => {
      currentMeta = JSON.stringify(meta)
      // 只在轮与轮之间切段（task-trunk 规则 3）：这一轮的 step 全落在这段里
      const next = segmentForTurn(db, segKey, folderPath)
      if (next.id !== stepSeg?.id) stepSeed = null
      stepSeg = next
      currentTurn = createTurn(db, currentMeta, scope?.owner ?? null)
      return currentTurn
    },

    finishTurn: (id, elapsedMs, endState, opts) => {
      db.run(
        `UPDATE turns SET elapsed_ms = COALESCE(elapsed_ms, 0) + ?, end_state = ?, ended_at = ?,
           error_message = ?, usage = COALESCE(?, usage) WHERE id = ?`,
        elapsedMs,
        endState,
        new Date().toISOString(),
        opts?.errorMessage ?? null,
        opts?.usage == null ? null : JSON.stringify(opts.usage),
        id,
      )
    },

    lastTurnError: () => {
      const row = db.all<{ end_state: string | null; error_message: string | null }>(
        `SELECT end_state, error_message FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`,
      )[0]
      if (row?.end_state !== 'error') return null
      return { message: row.error_message ?? '', endState: row.end_state }
    },

    resumableTurn: (model) => {
      const row = db.all<{
        id: number
        meta: string | null
        end_state: string | null
        started_at: string
      }>(
        `SELECT id, meta, end_state, started_at FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`,
      )[0]
      if (!row || (row.end_state !== 'aborted' && row.end_state !== 'error')) return null
      if (row.meta === null || (JSON.parse(row.meta) as TurnMeta).model !== model) return null
      // fork 会插 reserved 行、任务写自己的轮：都是更晚的 started_at
      if (
        db.all(
          `SELECT 1 AS x FROM turns WHERE id <> ? AND started_at > ? LIMIT 1`,
          row.id,
          row.started_at,
        ).length
      )
        return null
      const last = db.all<{ turn_id: number; step_id: number | null }>(
        `SELECT turn_id, step_id FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY id DESC LIMIT 1`,
      )[0]
      if (!last || last.turn_id !== row.id || last.step_id === null) return null
      const unloaded = db.all<{ u: number }>(
        `SELECT unloaded AS u FROM steps WHERE id = ?`,
        last.step_id,
      )[0]?.u
      if (unloaded !== 0) return null
      const covered = db.all(
        `SELECT 1 AS x FROM summaries WHERE ${sumVis} AND covers_from <= ? AND covers_to >= ? LIMIT 1`,
        last.step_id,
        last.step_id,
      )
      return covered.length ? null : row.id
    },

    resumeTurn: (id) => {
      currentTurn = id
      currentMeta =
        db.all<{ meta: string | null }>(`SELECT meta FROM turns WHERE id = ?`, id)[0]?.meta ?? null
    },

    /** run loop 每收到一条 assistant 响应开新 step。与 beginTurn 并列 */
    remapMessages: (origin) => {
      // **null 继承前一条。** 补出来的 tool_result 天然属于它要回答的那个
      // tool_call 那一轮——用「当前 turn」的话，一次中断就能把上一轮的
      // 收尾算进新一轮，摘要按 turn 分组时那条 result 会跟错组。
      // 数组第一条就是 null（理论上不会：pass 1 只在某条 tool_call 之后插）
      // 时退回当前值。
      const pick = (prev: number[], fallback: number, at: number, out: number[]): number => {
        const from = origin[at]
        if (from !== null && from !== undefined) return prev[from] ?? fallback
        return out[at - 1] ?? fallback
      }
      const nextTurn: number[] = []
      const nextStep: number[] = []
      for (let i = 0; i < origin.length; i++) {
        nextTurn.push(pick(turnOf, currentTurn ?? 0, i, nextTurn))
        nextStep.push(pick(stepOf, currentStep ?? 0, i, nextStep))
      }
      turnOf = nextTurn
      stepOf = nextStep
    },

    pruneMessages: (indices) => {
      const removed = new Set(indices)
      turnOf = turnOf.filter((_, index) => !removed.has(index))
      stepOf = stepOf.filter((_, index) => !removed.has(index))
      // **库里的 live 行也要一起删。** 只缩归属数组的话，`ctx.messages` 短了
      // 而 DB 的 live 行还是老长度，紧接着在同一个 `unloadIfNeeded` 里执行的
      // `store.unload(indices)` 按下标去 `liveRowIds()` 定位就会**标错行**
      // ——`unload` 的契约写的是「下标对齐 `load()` 的顺序」，prune 之后
      // ctx.messages 就不等于 load() 了。
      //
      // 实测现场：pickOldest 在 4 条的数组上挑出 [0,1]，unload 拿去 7 行里
      // 定位，标中的是上两轮已经卸过的 step 1、2；真正该卸的 step 4、5 一次
      // 都没被碰到。现象是「卸载看起来在跑，但该卸的没卸」，且不报错。
      //
      // **存根副本删，没卸载过的原文留作 `unloaded`。** 同 step 同 role 已有
      // unloaded 行 = 原文卸载时留下过（这条是存根/去推理副本）；没有 = 这条
      // 就是唯一原文（短消息从不被卸载挑中），删了面板历史就缺——2026-09-30
      // 真库 turn 16400–16637 里 235 个 turn 的用户消息一行不剩。判据靠「live
      // 的 assistant/tool 每 step 至多一行」（真库核过）。
      //
      // **按 live 顺序整 step 重插。** 早卸的原文 id 小、这会儿才留下的 id 大，
      // 原地翻的话 step 内顺序就乱（续接的「继续」和被中断的回复同 step）；
      // 重插让 step 内 id 序 = 真实顺序，跨 step 由 historyKeys 按 step 排
      const rows = liveRowIds(db, msgVis)
      type Row = {
        id: number
        turn_id: number
        step_id: number | null
        role: string
        content_json: string
        owner: string | null
      }
      const pick = (where: string, ...params: SqlValue[]): Row[] =>
        db.all<Row>(
          `SELECT id, turn_id, step_id, role, content_json, owner FROM messages WHERE ${where} ORDER BY id`,
          ...params,
        )
      db.transaction(() => {
        const bySteps = new Map<number, number[]>()
        for (const index of indices) {
          const row = rows[index]
          // 继承的复制行（任务模式）照剪：隔离（35732d3）后它们归任务所有
          // （msgVis=owner），剪的是任务那份，对话的 live 不受影响，关闭时
          // finalizeTask 整删。原先「继承的不删」是隔离前的语义——内存剪了、
          // 库里还 live，load() 比内存长，按下标查库的 liveTurnModels/
          // liveRowIds 全体错位（2026-10-08 某项目真库：opus 刚签的
          // reasoning 被认成更早 glm 轮的、当别家签名剥掉，PrefixBroken）
          if (!row) continue
          if (row.step_id === null)
            db.run(`UPDATE messages SET state = 'unloaded' WHERE id = ?`, row.id)
          else bySteps.set(row.step_id, [...(bySteps.get(row.step_id) ?? []), row.id])
        }
        for (const [step, ids] of bySteps) {
          const live = pick(`id IN (${ids.map(() => '?').join(', ')})`, ...ids)
          const unloaded = pick(
            `state = 'unloaded' AND step_id = ? AND owner IS ?`,
            step,
            live[0]?.owner ?? null,
          )
          const used = new Set<number>()
          const ordered = live.flatMap((r) => {
            const originals = unloaded.filter((u) => u.role === r.role && !used.has(u.id))
            for (const u of originals) used.add(u.id)
            return originals.length > 0 ? originals : [r]
          })
          for (const r of [...live, ...ordered]) db.run(`DELETE FROM messages WHERE id = ?`, r.id)
          for (const r of ordered) {
            db.run(
              `INSERT INTO messages(id, turn_id, role, content_json, state, step_id, owner) VALUES(?, ?, ?, ?, 'unloaded', ?, ?)`,
              null,
              r.turn_id,
              r.role,
              r.content_json,
              r.step_id,
              r.owner,
            )
          }
        }
      })
    },

    beginStep: () => {
      currentStep = createStep(
        db,
        currentTurn ?? createTurn(db, currentMeta, scope?.owner ?? null),
        nextStepId(),
      )
      return currentStep
    },

    hasStepRoom: () => stepSeg === null || segTop(stepSeg) < stepSeg.ceil,

    /** 段的消息集合（live 与 unloaded 都算），给摘要候选用 */
    segmentMessages: (segment) => segmentMessagesOf(db, segment),

    /** 无摘要覆盖的最老已完结 step（候选）。完了返回 null */
    // MIN 就是区间上的逻辑与：有一个 step 还没卸空，整段就不算卸空。
    // 段里没有 step 时 MIN 是 NULL，退回 false——「不存在」不该被当成「已卸空」
    // 而去翻 in_context
    // 判**段头那一条**（段的第一个 step），不判整段（MIN）也不判任一（MAX）。
    // 挑选严格从最老开始（§11.5），卸载集合是 step id 的前缀——段头卸了，
    // 推进线就确实到过这段，段内其余 step 被摘要整段顶替是设计内的（碰头
    // 即上岗：floor 管「裁多少」，段边界管「顶替多少」，两把尺子各自独立）。
    // 反过来段头没卸就说明推进线还没到，此时翻 in_context 会顶掉模型还
    // 看得见的原文。判头还有一层：真出了非前缀的挑选 bug（段尾卸了段头
    // 没卸），这里退回「不上岗、存根顶着」而不是吞史
    segmentHeadUnloaded: (segment) =>
      // 任务视角的继承段一律算「已离场」，与 unloadedSteps 同口径——那段的
      // steps.unloaded 是主任务的账，主任务卸没卸跟任务无关
      (scope !== null && segment.from <= scope.inheritCeil) ||
      (db.all<{ u: number | null }>(`SELECT unloaded AS u FROM steps WHERE id = ?`, segment.from)[0]
        ?.u ?? 0) === 1,

    nextSegmentToSummarize: (budgetTokens, activeTurn, turnBatchTokens) =>
      // 没在跑时，以 aborted/error 结束的最后一轮也按「没结束」切（turn-resume.md）：
      // 下一次 send 可能续进去，现在把末尾那截摘了，续进来的内容会成为同一轮的
      // 另一段，摘要照样割裂。等 send 定了续还是开新轮，它才算结束
      nextSegment(db, {
        budgetTokens,
        turnBatchTokens,
        openTurn: activeTurn ?? (sealed ? null : openAbnormalTurn(db, turnCond)),
        stepVis,
        sumVis,
        ownerEq,
      }),

    seal: () => {
      sealed = true
    },

    dropSummary: (id) => {
      // 先注销再删：会话关了请求才回来时库已关，写会抛——注销跟着丢的话这行
      // 在本进程里永远不被清，一直占着它盖的 step（finishSummary 抛了也走这里）
      inflight.delete(id)
      db.run(`DELETE FROM summaries WHERE id = ? AND in_context = 0`, id)
    },

    rawSink: (toolCallId) => {
      const name = `${sanitize(toolCallId)}.log`
      // 相对路径给模型（bash 的 cwd 就是工作区根），绝对路径给 fs；
      // 两者都带桶（buckets.ts 是路径唯一权威）
      return createRawSink(
        ensureBucketFile(dir, 'raw', name),
        join(MEMORY_RELATIVE, bucketedRel('raw', name)),
      )
    },

    markStubs: (stubs) => {
      for (const stub of stubs) archived.add(fingerprint(stub))
    },

    markCold: (stepIds) => {
      db.transaction(() => {
        // unloaded 是共享列（对话的账本）。任务只标自己段的 step——卸载
        // 循环按「最老优先」会挑中继承段，不挡的话任务把对话的 step 翻
        // unloaded，对话被强制压缩
        for (const id of stepIds) {
          if (forkTurnOf === null) {
            db.run(`UPDATE steps SET unloaded = 1 WHERE id = ?`, id)
            continue
          }
          db.run(`UPDATE steps SET unloaded = 1 WHERE id = ? AND turn_id > ?`, id, forkTurnOf)
        }
      })
    },

    recordRegions: (sizes, budget, real) => {
      // 时间戳是唯一能把它跟 turns/*.jsonl 对上的东西——这个文件里没有
      // turn/step 号（组装点拿不到，那是 store 侧的归属）
      const line = JSON.stringify({
        at: new Date().toISOString(),
        budget,
        owner: scope ? scope.owner : null,
        ...sizes,
        real,
      })
      appendFileSync(join(dir, 'regions.jsonl'), `${line}\n`, 'utf8')
    },

    leafBodies: (rows) => {
      const leaves = readLeavesByCovers(
        dir,
        rows.map((row) => row.coversFrom),
        scope?.owner ?? '',
      )
      const out = new Map<number, string>()
      for (const row of rows) {
        const body = leaves.get(row.coversFrom)?.body
        if (body) out.set(row.id, body)
      }
      return out
    },

    writeLeaf: (segment, leaf) =>
      writeLeafFile(
        dir,
        {
          ...leaf,
          turn: segment.turn,
          coversFrom: segment.from,
          coversTo: segment.to,
        },
        scope?.owner ?? '',
      ),

    unload: (indices) => {
      const rows = liveRowIds(db, msgVis)
      const picked = indices.flatMap((index) => {
        const row = rows[index]
        // 下标越界跳过；继承的行也跳过——unload 是写操作（state 翻
        // unloaded），动了会把对话窗口里的同一行卸掉。任务模式继承尾
        // 常驻热区，代价有界（见 task-v3.md「关闭」节）
        return row && isOwnTurn(row.turn_id) ? [row] : []
      })

      // 一个事务：标一半就崩的话，剩下的原文行会被下一次 save 的 DELETE 清掉
      db.transaction(() => {
        for (const row of picked) {
          db.run(`UPDATE messages SET state = 'unloaded' WHERE id = ?`, row.id)
        }
        // 此刻该 step 若再无其他 live 行，它的原文就整体离开了 context。
        // **必须现在判定**：卸载后消息会以存根形态回到 live 集合（下一次
        // save 重插），那时再数 live 行就永远是「还在」——stepUnloaded 的
        // 旧实现正是这么失效的。
        //
        // 这一条不够用了（turn 里的短消息不进 indices，那个 step 永远留着
        // live 行），补一条显式的 `markCold`——两条是「或」的关系，谁先满足
        // 都算冷
        for (const sid of new Set(picked.map((r) => r.step_id).filter((v) => v !== null))) {
          const left =
            db.all<{ n: number }>(
              // 只数自己的行：任务的复制行也挂在这个 step 上，数进来的话
              // 主任务的 step 永远卸不空
              `SELECT COUNT(*) AS n FROM messages WHERE step_id = ? AND state = 'live' AND ${ownerEq}`,
              sid,
            )[0]?.n ?? 0
          if (left === 0) db.run(`UPDATE steps SET unloaded = 1 WHERE id = ?`, sid)
        }
      })

      // **归属数组不缩。** ctx.messages 的卸载是原地换成存根——位置一个没动
      // （run.ts 的 unloadMessage 只改内容），归属数组必须继续逐位对齐。
      // 缩了反而全体错位：这是 turn 时代遗留的错误「修正」，靠错得稳定
      // 侥幸活着；step 语义的 covers 连续性把它放大成了致命伤。
      // 真正从数组删元素的只有 apply 剪枝，那边走 pruneMessages

      // **archived 不用动。** 它记的是「哪些内容已经写进归档文件」，而归档
      // 是 append-only——卸载不会把已写的行从文件里删掉，那些指纹依然有效。
      //
      // 卸载后消息会以截断版的形态回到 live 集合，指纹跟着变（内容变了），
      // 于是截断版会作为新行追加进归档。这是对的：归档如实记录了
      // 「原文」和「后来它被截断成什么样」两个状态。

      return picked.map((row) => ({
        archivePath: archivePath(row.turn_id),
        turnId: row.turn_id,
        stepId: row.step_id ?? 0,
      }))
    },

    liveWithTurns: () => loadLiveWithTurns(db, msgVis),

    cues: () => {
      const out = new Map<number, string[]>()
      for (const r of db.all<{ turn_id: number; lines: string }>(
        `SELECT turn_id, lines FROM cues WHERE owner = ''`,
      ))
        out.set(r.turn_id, JSON.parse(r.lines) as string[])
      return out
    },

    saveTouchCue: (cue) => {
      db.run(
        `INSERT INTO touch_cues(owner, step_id, after, lines, names, created_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, step_id) DO NOTHING`,
        scope?.owner ?? '',
        cue.stepId,
        cue.after,
        JSON.stringify(cue.lines),
        JSON.stringify(cue.names),
        new Date().toISOString(),
      )
    },

    asyncCues: () => {
      const out = new Map<number, AsyncCue>()
      for (const r of db.all<{ step_id: number; after: number; lines: string }>(
        `SELECT step_id, after, lines FROM async_cues WHERE owner IN ('', ?)`,
        scope?.owner ?? '',
      ))
        out.set(r.step_id, { after: r.after, lines: JSON.parse(r.lines) as string[] })
      // 同一步两边都有：锚点同源（offerAsyncCue 一次算出），行拼在 async 历史行之后
      for (const r of db.all<{ step_id: number; after: number; lines: string }>(
        `SELECT step_id, after, lines FROM touch_cues WHERE owner IN ('', ?)`,
        scope?.owner ?? '',
      )) {
        const lines = JSON.parse(r.lines) as string[]
        const prev = out.get(r.step_id)
        out.set(
          r.step_id,
          prev
            ? { after: prev.after, lines: [...prev.lines, ...lines] }
            : { after: r.after, lines },
        )
      }
      return out
    },

    liveStepFloor: () =>
      db.all<{ s: number | null }>(
        `SELECT MIN(step_id) AS s FROM messages WHERE state = 'live' AND ${msgVis} AND step_id IS NOT NULL`,
      )[0]?.s ?? null,

    asyncCuedNamesSince: (fromStep) => {
      const names = new Set<string>()
      for (const table of ['async_cues', 'touch_cues'])
        for (const r of db.all<{ names: string }>(
          `SELECT names FROM ${table} WHERE owner = ? AND step_id >= ?`,
          scope?.owner ?? '',
          fromStep,
        ))
          for (const n of JSON.parse(r.names) as string[]) names.add(n)
      return names
    },

    lastRespondedAt: () => {
      const row = db.all<{
        started_at: string
        elapsed_ms: number | null
        ended_at: string | null
        responded_at: string
      }>(
        // CROSS JOIN 固定 steps 作外层：按 id 倒序扫，碰到第一条可见且有回复
        // 的 step 即停。普通 JOIN 时规划器会走 turns_owner → steps_turn 把主任务
        // 全部 step 取出再 TEMP B-TREE 排序——2026-11-28 某项目 副本冷 1.5–1.8s
        // （CROSS JOIN 0.3ms），getSession 每次都跑，面板切目录一次卡一下
        `SELECT turns.started_at, elapsed_ms, ended_at, s.started_at AS responded_at
         FROM steps s CROSS JOIN turns ON turns.id = s.turn_id
         WHERE ${turnCond} AND EXISTS (
           SELECT 1 FROM messages WHERE step_id = s.id AND role = 'assistant'
         ) ORDER BY s.id DESC LIMIT 1`,
      )[0]
      if (!row) return null
      const respondedAt = Date.parse(row.responded_at)
      return Math.max(respondedAt, finishedAtOf(row) ?? respondedAt)
    },

    handoff: () => {
      if (!handoffLoaded) {
        handoffLoaded = true
        try {
          handoffCache = parseHandoffFile(readFileSync(handoffFile, 'utf8'))
        } catch {
          handoffCache = null
        }
      }
      return handoffCache
    },

    saveHandoff: (h) => {
      mkdirSync(dirname(handoffFile), { recursive: true })
      writeFileSync(handoffFile, formatHandoffFile(h, new Date().toISOString()))
      handoffCache = h
      handoffLoaded = true
    },

    clearHandoff: () => {
      rmSync(handoffFile, { force: true })
      handoffCache = null
      handoffLoaded = true
    },

    liveTurnModels: () =>
      db
        .all<{ meta: string | null }>(
          `SELECT (SELECT meta FROM turns WHERE turns.id = messages.turn_id) AS meta
             FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
        )
        .map((r) => (r.meta === null ? null : ((JSON.parse(r.meta) as TurnMeta).model ?? null))),

    readPromptSnapshot: () => {
      const row = db.all<{
        agents: string | null
        userAgents: string | null
        notes: string | null
        lessons: string | null
      }>(
        `SELECT agents, user_agents AS userAgents, notes, lessons FROM prompt_snapshot WHERE owner = ?`,
        scope?.owner ?? '',
      )[0]
      return row ?? null
    },

    writePromptSnapshot: (snap) => {
      // events 列已停用（2026-12-04 停归档）：不再写入，upsert 时清掉
      // 停更前落下的旧值
      db.run(
        `INSERT INTO prompt_snapshot (owner, agents, user_agents, notes, lessons, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET
           agents = excluded.agents, user_agents = excluded.user_agents, notes = excluded.notes,
           lessons = excluded.lessons, events = NULL,
           updated_at = excluded.updated_at`,
        scope?.owner ?? '',
        snap.agents,
        snap.userAgents,
        snap.notes,
        snap.lessons,
        new Date().toISOString(),
      )
    },

    readPrefixBaseline: () =>
      db.all<{ fingerprint: string }>(
        `SELECT fingerprint FROM prefix_baseline WHERE owner = ?`,
        scope?.owner ?? '',
      )[0]?.fingerprint ?? null,

    writePrefixBaseline: (fingerprint) => {
      db.run(
        `INSERT INTO prefix_baseline (owner, fingerprint, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET
           fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
        scope?.owner ?? '',
        fingerprint,
        new Date().toISOString(),
      )
    },

    readUsageBaseline: (model) => {
      const row = db.all<{
        input_tokens: number
        output_tokens: number
        cache_creation_tokens: number
        cache_read_tokens: number
        reasoning_tokens: number
        anchor: string
      }>(
        `SELECT input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
                reasoning_tokens, anchor
           FROM usage_baseline WHERE owner = ? AND model = ?`,
        scope?.owner ?? '',
        model,
      )[0]
      if (!row) return null
      return {
        usage: {
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheCreationInputTokens: row.cache_creation_tokens,
          cacheReadInputTokens: row.cache_read_tokens,
          reasoningTokens: row.reasoning_tokens,
        },
        anchor: row.anchor,
      }
    },

    writeUsageBaseline: (usage, anchor, model) => {
      db.run(
        `INSERT INTO usage_baseline (owner, input_tokens, output_tokens,
                                     cache_creation_tokens, cache_read_tokens,
                                     reasoning_tokens, anchor, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner) DO UPDATE SET
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           cache_creation_tokens = excluded.cache_creation_tokens,
           cache_read_tokens = excluded.cache_read_tokens,
           reasoning_tokens = excluded.reasoning_tokens,
           anchor = excluded.anchor,
           model = excluded.model,
           updated_at = excluded.updated_at`,
        scope?.owner ?? '',
        usage.inputTokens,
        usage.outputTokens,
        usage.cacheCreationInputTokens,
        usage.cacheReadInputTokens,
        usage.reasoningTokens,
        anchor,
        model,
        new Date().toISOString(),
      )
    },

    setRewriteTicket: () => {
      db.run(
        `INSERT INTO migrations (name, ran_at) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET ran_at = excluded.ran_at`,
        rewriteTicket,
        new Date().toISOString(),
      )
    },

    takeRewriteTicket: () => {
      const hit = db.all(`SELECT 1 FROM migrations WHERE name = ?`, rewriteTicket).length > 0
      if (hit) db.run(`DELETE FROM migrations WHERE name = ?`, rewriteTicket)
      return hit
    },

    lastTurnModel: () => {
      // 跟 resumableTurn 同一个范围（turnCond：主任务跳过 reserved 行，任务
      // 看自己的轮 + 继承上界内的主任务轮）——任务刚 fork 时最后一轮就是
      // 主任务的，用别的模型开任务也算切换，照样告知
      const meta = db.all<{ meta: string | null }>(
        `SELECT meta FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`,
      )[0]?.meta
      return meta ? ((JSON.parse(meta) as TurnMeta).model ?? null) : null
    },

    lastTurnDay: () => {
      // 与 lastTurnModel 同一范围（turnCond）：跨天回来接续会话时，比对
      // 的是「上一轮落库那天」，与谁答的无关
      const row = db.all<{ started_at: string | null }>(
        `SELECT started_at FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`,
      )[0]
      if (!row?.started_at) return null
      const d = new Date(row.started_at) // ISO 字符串（finishedAtOf 同口径）
      // 与 session.dayNow 同格式（含年与周几，t210019 拍板）——比对两边一致
      return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} 周${'日一二三四五六'[d.getDay()]}`
    },

    turnsSince: (at) =>
      // started_at 是 toISOString（createTurn），同格式字符串比较即时间序
      db.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM turns WHERE started_at > ? AND state != 'reserved'`,
        new Date(at).toISOString(),
      )[0]?.n ?? 0,

    consumeMergePending: () => {
      // 主任务的遗留迁移标记：任务会话不吃它（吃了就把主任务的压缩车票撕了）
      if (!scope) {
        const hit =
          db.all(`SELECT 1 FROM migrations WHERE name = 'merge-rewrite-pending'`).length > 0
        if (hit) {
          db.run(`DELETE FROM migrations WHERE name = 'merge-rewrite-pending'`)
          return true
        }
      }
      // 待生效合并大滞留止损（主任务与任务平权）：只数父行在本视角 ready 的在场
      // 已替代行，与 applyMerges 可收集合一致，生效后归零、不死循环
      const staleRows = db.all<{ id: number; parent: number }>(
        `SELECT s.id AS id, s.superseded_by AS parent FROM summaries s
         WHERE s.${sumVis} AND s.in_context = 1 AND s.superseded_by IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM summaries p
             WHERE p.id = s.superseded_by AND p.${sumVis} AND p.status = 'ready'
           )`,
      )
      if (staleRows.length < STALE_MERGED_CHECK_ROWS) return false
      const staleIds = staleRows.map((r) => r.id)
      const parentIds = [...new Set(staleRows.map((r) => r.parent))]
      const oldTokens = indexTokens(loadSummariesByIds(db, sumVis, staleIds))
      const newTokens = indexTokens(loadSummariesByIds(db, sumVis, parentIds))
      return oldTokens - newTokens >= STALE_MERGED_SAVED_TOKENS
    },

    historyOriginals: (live, recentSteps) =>
      restoreHistoryOriginals(db, live, scope?.owner ?? null, recentSteps),

    historyPage: (cursor, limit, restoredIds = [], live = false) => {
      // JOIN turns 带出每轮的 meta。state/id 两张表都有，条件必须加 m. 前缀
      const q = { limit, restoredIds, live, own: `m.${ownerEq}`, turnCondT, msgVis }
      // live 存根滤掉后整页可能为空：接着往下翻，免得 webview 收到空页、
      // 滚动位置不变、不再触发下一次拉取
      let page = historyPageOnce(db, cursor, q)
      while (page.rows.length === 0 && page.next !== null) page = historyPageOnce(db, page.next, q)
      return page
    },

    turnsInfo: (turnIds) => {
      if (turnIds.length === 0) return new Map()
      const ids = [...new Set(turnIds)]
      const rows = db.all<{
        id: number
        meta: string | null
        elapsed_ms: number | null
        started_at: string
        ended_at: string | null
        usage: string | null
      }>(
        `SELECT id, meta, elapsed_ms, started_at, ended_at, usage FROM turns WHERE id IN (${ids.map(() => '?').join(',')})`,
        ...ids,
      )
      return new Map(
        rows.map((r) => [
          r.id,
          {
            meta: r.meta === null ? null : (JSON.parse(r.meta) as TurnMeta),
            elapsedMs: r.elapsed_ms,
            finishedAt: finishedAtOf(r),
            usage: parseTurnUsage(r.usage),
          },
        ]),
      )
    },

    withTurns: (messages) => {
      // **不建 turn，只读**。`save` 那边 `currentTurn ??= createTurn` 是因为它
      // 真要写行；拼装是只读路径，在这里建 turn 会凭空多出空 turn 行
      // （惰性创建那条注释里踩过的坑）
      const turnAttr = attributeTurns(messages, turnOf, currentTurn ?? 0)
      // 只读：不建 step 行。用 currentStep 占位（库为空时是 null → 0）
      const stepAttr = attributeSteps(
        messages,
        turnAttr,
        stepOf,
        currentStep ?? 0,
        () => currentStep ?? 0,
      )
      return messages.map((message, index) => ({
        message,
        turnId: turnAttr[index] ?? 0,
        stepId: stepAttr[index] ?? 0,
      }))
    },
    summaries: () => loadSummaries(db, sumVis),
    summariesLite: () => loadSummariesLite(db, sumVis),
    summariesByIds: (ids) => loadSummariesByIds(db, sumVis, ids),
    summaryFingerprint: () => sqlFingerprint(db, sumVis),
    inContextSummaries: () => loadSummaries(db, `(${sumVis}) AND in_context = 1`),
    newestSummaryId: () => {
      const sql = `SELECT MAX(id) AS id FROM summaries WHERE ${sumVis}`
      return db.all<{ id: number | null }>(sql)[0]?.id ?? 0
    },

    /** 缝 (from, to) 开区间里有没有内容痕迹：可见消息行，或外主（不是自己的
     * 轮）的有消息的 steps。pickMergeGroup 跨缝前的第②③道保险（第①道它自己
     * 拿 summaries 纯查）——别的会话的段还没合回、还没拉进来时，它的 step
     * 在缝里，跨过去的话等它拉进来，经历摘要落在新节点 covers 里被
     * coversActive 收掉。拉进来后缝被副本盖住，自然能合（task-trunk 规则 6）。
     * 段尾没用完的号是死号（没有 step），返回 false */
    gapHasContent: (from: number, to: number) =>
      db.all<{ hit: number }>(
        `SELECT (EXISTS(SELECT 1 FROM messages WHERE step_id > ? AND step_id < ? AND ${msgVis})
                OR EXISTS(SELECT 1 FROM steps s JOIN turns t ON s.turn_id = t.id
                           WHERE s.id > ? AND s.id < ? AND t.owner IS NOT ?
                             AND EXISTS(SELECT 1 FROM messages m WHERE m.step_id = s.id))) AS hit`,
        from,
        to,
        from,
        to,
        scope?.owner ?? null,
      )[0]?.hit === 1,

    addSummary: (row) => {
      // owner 由 store 按自己的会话域填，不收调用方的——任务摘要器不知道
      // （也不该知道）自己跑在哪个视角里
      db.run(
        `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context,
                               superseded_by, head, archive_path, name, owner)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.level,
        row.coversFrom,
        row.coversTo,
        row.text,
        row.status,
        row.inContext ? 1 : 0,
        row.supersededBy,
        row.head,
        row.archivePath,
        row.name,
        scope?.owner ?? null,
      )
      return lastRowId(db)
    },

    unloadedSteps: () =>
      new Set(
        db
          .all<{ id: number }>(
            // 任务视角把**继承段的 step 也算滞留**：它们的原文在任务的装配里
            // 出现（未顶替时），正是任务要收编的对象——不计的话 water 永远
            // 不含继承段，私有 L0 生成好了也进不了场（进场闸是 water）。
            // 对话视角不受影响（继承段就是它自己的段，unloaded 按账本来）
            scope
              ? `SELECT id FROM steps WHERE unloaded = 1 OR turn_id IN
                   (SELECT id FROM turns WHERE owner IS NULL AND id <= ${scope.forkTurn} AND state != 'reserved')`
              : `SELECT id FROM steps WHERE unloaded = 1`,
          )
          .map((r) => r.id),
      ),

    activateSummary: (stepId) => {
      // **head 和归档路径在这里算，不从调用方收。**
      //
      // 原来是 run.ts 的 collectHeads 从「被卸载的那几条」里取，但第 0 层
      // 改成只裁工具 I/O 之后，文本消息永远不进 indices，头部就再也取不到
      // 用户原话了。库这边能看到整个 step 的消息，是唯一取得准的地方
      // **先定位段，再按段的第一个 step 取 head。**
      //
      // 原来直接 `headOfStep(db, stepId)`——用调用方传进来的那个 step。调用方
      // 是拿 cold 数组逐个调的，于是变成「最后一次调用赢」：段里第二个 step 的
      // assistant 回复会盖掉用户原话，context 里出现「开头：答一」而不是
      // 「开头：第一个问题」。按 covers_from 取（a84633a 的口径）。
      //
      // 这个 bug 一直潜伏着：turn 粒度挑选时 cold 通常只有一个 step，
      // 「最后一次」恰好就是「第一个」。§11.5 改成 step 粒度后 cold 变长，
      // 它才现形（`summary-e2e` 当场红）。
      //
      // **段头被推进线碰过就生效**（子查询只查 covers_from 那一条，判定与
      // segmentHeadUnloaded 同源）。原来要求整段卸空（`NOT EXISTS unloaded=0`）：
      // 卸载按 token 刹车、段按卸载前的 16k 切，两把尺子不同，刹车点常常
      // 落在段中间——段头卸了、段尾还 live，`NOT EXISTS` 永远不满足，截断
      // 存根就永远顶班（真库 turn-28 就是这么滞留的）。现在拆成两层：
      // floorTokens 管「裁多少」（卸载后的 16k），段边界管「顶替多少」（整段
      // 换一行摘要）。段头卸了说明推进线到过这段，段尾的 live 原文跟着被
      // 顶掉是预期的——原文都在库里，路径就写在摘要行里
      //
      // task-v3 两条补充：① owner 限定——进场翻的是 `in_context`（共享
      // 列），翻别人视角的行会把对方的窗口也顶了。对话只翻自己的，任务只
      // 翻私有的。② 继承段豁免——私有摘要 covers 继承段时段头（对话的
      // step）在库里还是 live，那正是任务要顶替的东西，判据放宽为
      // 「段头已卸 OR 整段在继承界内」
      const row = db.all<{ id: number; covers_from: number }>(
        `SELECT id, covers_from FROM summaries
         WHERE covers_from <= ? AND covers_to >= ? AND status = 'ready'
           AND superseded_by IS NULL AND COALESCE(parked, 0) = 0
           AND ${scope ? `owner = '${safeOwner(scope.owner)}'` : 'owner IS NULL'}
           AND ${
             scope
               ? `((SELECT st.unloaded FROM steps st WHERE st.id = covers_from) = 1
                  OR covers_to <= ${scope.inheritCeil})`
               : `(SELECT st.unloaded FROM steps st WHERE st.id = covers_from) = 1`
}`,
        stepId,
        stepId,
      )[0]
      if (row) {
        const { text: head, archivePath } = headOfStep(db, row.covers_from, scope?.owner ?? '')
        // 三个字段一条 UPDATE 写完（SQLite 单语句本身就是原子的，不用额外包
        // 事务）。分两条写的话中间崩溃会留下「开关翻了但没有归档路径」的行
        // ——模型知道该展开却不知道去哪 cat，比不卸载还糟
        db.run(
          `UPDATE summaries SET in_context = 1, head = ?, archive_path = ? WHERE id = ?`,
          head,
          archivePath,
          row.id,
        )
      }
      // 回读而不是信 UPDATE 的影响行数：`status = 'ready'` 这个条件意味着
      // 「没匹配到」是正常情况（摘要还在生成），调用方要靠返回值决定走不走
      // 降级路径。返回值错了的现象是 context 里既有摘要又有截断存根，或者
      // 两者都没有——都不报错
      return activeSummaryCount(db, stepId, sumVis) > 0
    },

    startSummary: (id) => {
      db.run(`UPDATE summaries SET status = 'generating' WHERE id = ?`, id)
      inflight.add(id)
    },

    finishSummary: (id, text, name) => {
      inflight.delete(id)
      // name 跟 text 一起写：两样是模型**一次**生成的，分两条 UPDATE 的话
      // 中间崩溃会留下「描述换成真的了、标题还是占位」的行
      db.run(
        `UPDATE summaries SET status = 'ready', text = ?, name = ? WHERE id = ?`,
        text,
        name,
        id,
      )
    },

    recordMerge: (row, memberIds) => {
      db.transaction(() => {
        // 新行归属 = **第一个成员的归属**（同组同 owner 由 pickMergeGroup
        // 保证）。注意不能填自己会话域的 owner：任务视角的可见集里也有
        // 对话的行，任务可能替对话合出一组（输入输出都在对话的域内，合
        // 并本身合法）——父行若被填成私有，对话成员就指向一个它看不见
        // 的父行（幽灵顶替，对话凭空丢摘要）
        const firstMemberOwner =
          memberIds.length > 0
            ? (db.all<{ owner: string | null }>(
                `SELECT owner FROM summaries WHERE id = ?`,
                memberIds[0] ?? -1,
              )[0]?.owner ?? null)
            : null
        // 出处：成员全来自同一处才继承（整组是别人的经历）。混了来源的不继承
        // ——父行盖着本会话自己的经历，标成别人的反而错；出处靠合并文字里的
        // 〔来源名〕（renderMergeInput / MERGE_SYSTEM）
        const sources =
          memberIds.length > 0
            ? db.all<{ source: string | null }>(
                `SELECT DISTINCT source FROM summaries WHERE id IN (${memberIds.map(() => '?').join(',')})`,
                ...memberIds,
              )
            : []
        const inherited = sources.length === 1 ? (sources[0]?.source ?? null) : null
        db.run(
          `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context,
                                 superseded_by, head, archive_path, owner, source)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row.level,
          row.coversFrom,
          row.coversTo,
          row.text,
          row.status,
          row.inContext ? 1 : 0,
          row.supersededBy,
          row.head,
          row.archivePath,
          firstMemberOwner,
          inherited,
        )
        const parentId = lastRowId(db)
        for (const id of memberIds) {
          db.run(`UPDATE summaries SET superseded_by = ? WHERE id = ?`, parentId, id)
        }
      })
      return lastRowId(db)
    },

    parkSummary: (id) => {
      const hit = db.all<{ id: number }>(
        `SELECT id FROM summaries WHERE id = ? AND ${sumVis} AND status = 'ready'
           AND superseded_by IS NULL AND COALESCE(parked, 0) = 0`,
        id,
      )[0]
      if (!hit) return false
      db.run(`UPDATE summaries SET parked = 1 WHERE id = ?`, id)
      return true
    },

    applyMerges: () => {
      // 无活预检（12-11 profile：无 L0 债的 kick 里 applyMerges 与
      // mergeWhileDue 各自整表读，6 分钟 901 次 loadSummaries 是 loop_lag
      // 主因）：上次跑完库值没变 + 行值指纹没变（别的连接写库会被
      // sqlFingerprint 现查察觉）→ 没有待生效的合并，跳过整表读
      const idleKey = `${dir}\u0000${segKey}`
      const fp = sqlFingerprint(db, sumVis)
      if (applyIdle.get(idleKey) === fp) return new Set<number>()
      // 只有状态/覆盖区间参与判定，不读 text/head/archive_path/turn 子查询；
      // 生效/退场时只 UPDATE in_context，返回的 step 集合单独查
      const all = loadSummariesLite(db, sumVis)
      const active = all.filter((s) => s.inContext)
      // 停车行（碎片兜底第二层）：它罩住的内容要从当前视图收掉，别的链根
      // 也不能跨着它合并/进场。状态判据只看 inContext——apply 过一次后
      // 这些行都是 0，重算不会再进 off，applyIdle 预检才记得住
      const parked = all.filter((s) => s.parked === true && s.supersededBy === null)
      const underParked = (s: SummaryLite): boolean =>
        parked.some((p) => s.coversFrom >= p.coversFrom && s.coversTo <= p.coversTo)
      const overlapsParked = (s: SummaryLite): boolean =>
        parked.some((p) => s.coversFrom <= p.coversTo && s.coversTo >= p.coversFrom)
      // 链根：自己没被谁合并（superseded_by NULL）、ready、下面还压着**别的**
      // 在场行。两种形态都收：还没生效的（!inContext，正常待生效），和已被
      // activateBacklog 先翻进场、成员还压着的（inContext）——压缩点上
      // activateBacklog 排在 applyPendingMerges 之前，activateSummary 又只翻
      // 自己，重叠态在这里诞生也必须在这里收掉；漏收的话它会留到下一次
      // openStore 被 repairAppliedChains 收——reload 在非压缩点改写前缀
      // （2026-09-24 两个目录 reload 后首请求双双 PrefixBrokenError）
      const candidates = all.filter(
        (s) =>
          s.parked !== true &&
          s.supersededBy === null &&
          s.status === 'ready' &&
          coversActive(active, s) &&
          !overlapsParked(s),
      )

      // 极大根：候选里被**别的候选**罩住的出局。不滤的话等宽互罩会死锁——
      // 两条同范围 L1 互为 root，off 把双双翻 0、roots 循环又把双双翻回 1，
      // 谁也收不掉谁（2026-09-24 真机 66889/66891 同范围双 L1 在场就是这么
      // 僵住的）；嵌套链同理——L2 罩着 L1 时 L1 不该再当 root 把自己保回来。
      // 等宽时留 id 小的：胜负无关紧要，要的是确定性
      const roots = candidates.filter(
        (r) =>
          !candidates.some(
            (o) =>
              o.id !== r.id &&
              o.coversFrom <= r.coversFrom &&
              o.coversTo >= r.coversTo &&
              (o.coversFrom < r.coversFrom || o.coversTo > r.coversTo || o.id < r.id),
          ),
      )

      // 先在内存里算出最终状态再写库，事务里只留 UPDATE——边查边改的话
      // 前面翻掉的行会影响后面的判断，顺序耦合脆
      const off = new Set<number>()
      for (const root of roots) {
        for (const s of all) {
          if (
            s.id !== root.id &&
            s.inContext &&
            s.coversFrom >= root.coversFrom &&
            s.coversTo <= root.coversTo
          ) {
            off.add(s.id)
          }
        }
      }
      // 停车行及其子树：把仍在场的行翻 0（前缀不变式：这是压缩点）
      for (const s of all) {
        if (s.inContext && underParked(s)) off.add(s.id)
      }
      if (candidates.length === 0 && off.size === 0) {
        applyIdle.set(idleKey, fingerprintOfSummaries(all))
        return new Set<number>()
      }

      db.transaction(() => {
        for (const id of off) {
          db.run(`UPDATE summaries SET in_context = 0 WHERE id = ?`, id)
        }
        for (const root of roots) {
          db.run(`UPDATE summaries SET in_context = 1 WHERE id = ?`, root.id)
        }
      })
      // 库值没变（off 空且 roots 本就全在场，UPDATE 全是同值）才记「没活」
      // 指纹；fp 是进函数时查的，值没动就仍然有效。有变化则清掉旧记录
      if (off.size === 0 && roots.every((r) => r.inContext)) applyIdle.set(idleKey, fp)
      else applyIdle.delete(idleKey)

      // 被关掉的行覆盖的 step —— 调用方拿去修剪内存里的截断存根。covers 在
      // step 语义下是 step 区间（L0 单点、L1/L2 是收编后的宽区间），照区间
      // 展开即可。**不能按 turn 归并**：一个 turn 的消息分属多个 step，
      // 合并收编的单位是 step，按 turn 剪会把同 turn 里还在 context 的
      // step 连带剪掉（就是级联 e2e 抓出来的那个洞）
      // 只收库里真有的 step 号：号是稀疏的（每段跳 SEGMENT_WIDTH），逐号展开
      // 高层行的区间会到千万级
      const steps = new Set<number>()
      for (const s of all) {
        if (!off.has(s.id)) continue
        const real = db.all<{ id: number }>(
          `SELECT id FROM steps WHERE id BETWEEN ? AND ?`,
          s.coversFrom,
          s.coversTo,
        )
        for (const { id } of real) steps.add(id)
      }
      return steps
    },

    trunk: () => (trunkView ??= buildStore(db, folderPath, dir, turnsDir, TRUNK_SCOPE, () => {})),

    closedTask: (owner) => {
      const view = buildStore(
        db,
        folderPath,
        dir,
        turnsDir,
        { owner, forkTurn: 0, inheritCeil: 0 },
        () => {},
      )
      view.seal()
      return view
    },

    closedDebtOwners: () => closedDebtOwners(db),

    releasePulls: (step) => releasePulls(db, step),

    pullPending: () => pullEnabled() && pullableSegments(db, segKey, pullBelow(), true).length > 0,

    pullSegments: () => {
      let rows = 0
      if (!pullEnabled()) return rows
      db.transaction(() => {
        for (const seg of pullableSegments(db, segKey, pullBelow(), true))
          rows += copySegmentRoots(db, seg, segKey, (id) => headOfStep(db, id, seg.owner), folderPath)
      })
      return rows
    },

    ownSegmentBounds: () =>
      db.all<{ floor: number; ceil: number }>(
        `SELECT step_floor AS floor, step_ceil AS ceil FROM segments
         WHERE owner = ? AND state <> 'merged' ORDER BY step_floor`,
        segKey,
      ),

    headOf: (stepId) => headOfStep(db, stepId, segKey),

    mergeSegments: () => {
      let rows = 0
      db.transaction(() => {
        mergeReadySegments(db, folderPath)
        for (const seg of pullableSegments(db, TRUNK, Number.POSITIVE_INFINITY))
          rows += copySegmentRoots(db, seg, TRUNK, (id) => headOfStep(db, id, seg.owner), folderPath)
      })
      return rows
    },

    takeTaskResults: () => {
      const rows = db.all<{ id: number; text: string }>(
        `SELECT id, text FROM task_results WHERE owner = ? AND taken_at IS NULL ORDER BY id`,
        segKey,
      )
      if (rows.length === 0) return []
      db.run(
        `UPDATE task_results SET taken_at = ? WHERE id IN (${rows.map(() => '?').join(',')})`,
        new Date().toISOString(),
        ...rows.map((r) => r.id),
      )
      // 与 task_callback（投递）配对：投了没取 = 登记者一直没空闲/没跑
      logRun({
        ev: 'task_result_take',
        folder: folderPath,
        owner: segKey,
        ids: rows.map((r) => r.id),
      })
      return rows.map((r) => r.text)
    },

    close: closeDb,
  }
}

/**
 * 补上建库之后才加的列。已经有的列会抛「duplicate column name」，吞掉。
 *
 * **只吞这一种错**，不是 `catch {}` 了事：磁盘满、库损坏也会从这里抛出来，
 * 一并吞掉的话现象是「库悄悄缺列」，等到某次 SELECT 才炸，而那时早已看不出
 * 是开库时出的问题。
 */
function migrate(db: Db): void {
  applyMigrations(db)
  // prompt_snapshot 单行表（id=1）→ 按 owner 分行（schema.sql.ts 的表注释
  // 写了翻车现场）。老表没有 owner 列且主键卡着 CHECK(id=1)，加列进不去，
  // 只能重建。PRAGMA 查形状做判据：每天开库都跑，新库/迁完的库一次
  // table_info 就跳过——不用 marker。旧行拷给主任务（owner=''），快照内容
  // 对上主任务的 prefix_baseline，跨升级的第一个请求不会白断一次
  const cols = db.all<{ name: string }>(`PRAGMA table_info(prompt_snapshot)`).map((r) => r.name)
  if (!cols.includes('owner')) {
    db.run(`CREATE TABLE prompt_snapshot_new (
      owner      TEXT PRIMARY KEY,
      agents     TEXT,
      user_agents TEXT,
      notes      TEXT,
      events     TEXT,
      lessons    TEXT,
      updated_at TEXT NOT NULL
    )`)
    db.run(`INSERT INTO prompt_snapshot_new (owner, agents, notes, events, lessons, updated_at)
            SELECT '', agents, notes, events, lessons, updated_at FROM prompt_snapshot`)
    db.run(`DROP TABLE prompt_snapshot`)
    db.run(`ALTER TABLE prompt_snapshot_new RENAME TO prompt_snapshot`)
  }
}

/** 老库一次性：消息行 owner 回填（原在 MIGRATIONS 每开必跑，见
 *  schema.sql.ts 那段的说明——大库上它是切目录卡顿的主源头）。
 *  标记通道同 cleanup.ts 的范式：跑一次，之后开库只查一行标记 */
function backfillMessageOwner(db: Db): void {
  const MARK = 'messages-owner-backfill'
  if (db.all(`SELECT 1 AS x FROM migrations WHERE name = ?`, MARK).length > 0) return
  db.transaction(() => {
    db.run(`UPDATE messages SET owner = (SELECT t.owner FROM turns t WHERE t.id = messages.turn_id)
            WHERE owner IS NULL AND turn_id IN (SELECT id FROM turns WHERE owner IS NOT NULL)`)
    db.run(`INSERT INTO migrations(name, ran_at) VALUES(?, datetime('now'))`, MARK)
  })
}

/**
 * 启动时**删掉**没生成完的摘要行（`pending` / `generating`）。
 *
 * 摘要跑到一半进程没了（`/exit`、崩溃、`runOnce` 跑完就退）就会留下这种行。
 *
 * ## 原来是「退回 pending」，那是错的
 *
 * 旧注释说退回而不删，理由是「行里的占位文本正在 context 里用着，删了那段
 * 历史就凭空消失」。**这个前提不成立**：生效要么走 `activateSummary`（SQL 里
 * 写死 `status = 'ready'`；flipSummary 路径 2026-11-05 检视删除——它早已
 * 无生产调用，生效只此一条路），没生成完的行**永远不可能 in_context=1**。
 *
 * 而退回 pending 之后没有任何代码会再挑到它：`nextSegment` 算「已覆盖」时
 * 不看 status，那一行会永久占着它盖的 step。真库里 213 条 pending 就是这么
 * 攒的，它们在 covers 上打的洞让 `pickMergeGroup` 的连续性判断一直断着，
 * L0 合并从此起不来（2026-09-03 真机验证确认）。
 *
 * 删掉之后那一段自然重新成为候选，下一次空闲补摘。摘要是纯派生数据。
 *
 * ## 本进程正在生成的行不删（`inflight`）
 *
 * 同一个库，同进程里有主任务和若干任务会话，任何一次 getSession 都会走到
 * 这里。原来不分会话一律删，把兄弟会话**正在生成**的行也删了：那边请求回来
 * finishSummary 更新 0 行，`newestSummaryId` 不涨，kickSummary 判「没进展」
 * 停掉续链。ea9267a 去掉空闲重排之前，3 秒后再踢一次就补回来了；之后债一直
 * 留到任务关闭当场补，关闭 25–42s（2026-11-26 某项目：切走目录 → 任务轮
 * 结束回调主任务 → 主任务会话重建开库，正赶上任务的摘要在生成，note
 * sibling-open-drops-inflight-summary）。
 */
function dropUnfinishedSummaries(db: Db, inflight: ReadonlySet<number>): void {
  const keep = [...inflight]
  db.run(
    `DELETE FROM summaries WHERE status IN ('pending', 'generating') AND in_context = 0
       AND id NOT IN (${keep.map(() => '?').join(',')})`,
    ...keep,
  )
}

/** 本进程里正在生成的摘要行 id，按库文件分（一个进程开着多个目录的库）。
 *  startSummary 登记，finishSummary / dropSummary 注销 */
const inflightSummaries = new Map<string, Set<number>>()

function inflightOf(dbPath: string): Set<number> {
  let ids = inflightSummaries.get(dbPath)
  if (!ids) {
    ids = new Set()
    inflightSummaries.set(dbPath, ids)
  }
  return ids
}

/** root 的覆盖范围内有没有**别的**还在 context 里的行——没有它就没什么可
 * 「生效」的。排除自身：不排的话每条在场行都是自己的 root，apply 永远非空 */
function coversActive(active: SummaryLite[], root: SummaryLite): boolean {
  return active.some(
    (s) => s.id !== root.id && s.coversFrom >= root.coversFrom && s.coversTo <= root.coversTo,
  )
}

/**
 * 启动一致性校验（提案 §5.3，纯防御）：apply 的事务理论上不可能留下中间态，
 * 但如果真的崩在了两条 UPDATE 之间（或库被外部动过），可能出现「父行已生效
 * 但子孙也还生效」——同一段历史在 context 里出现两次。
 *
 * 修复规则**以 superseded_by 链为准**（提案定案）：凡 superseded_by 指向某行
 * 且那行 in_context=1 的，自己强制压回 0。不做反向修复（父没生效就不动子孙）
 * ——那个状态是「待生效」的正常形态，不是损坏。
 */
function repairAppliedChains(db: Db): void {
  db.run(`
    UPDATE summaries SET in_context = 0
    WHERE in_context = 1
      AND superseded_by IS NOT NULL
      AND superseded_by IN (SELECT id FROM summaries WHERE in_context = 1)
  `)
}

type MessageRow = { content_json: string }

/**
 * 只读 `state = 'live'` 的行。第 3 步卸载会把行改成 'unloaded'，那些不进
 * context——但**行本身不删**，模型要能读回原文（§9.3）。
 */
function loadLive(db: Db, msgVis: string): Message[] {
  const rows = db.all<MessageRow>(
    `SELECT content_json FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
  )
  return rows.map((row) => JSON.parse(row.content_json) as Message)
}

/**
 * **全量替换 live 集合，一个事务。**
 *
 * 直觉上该做增量追加，但那是错的：`normalizeHistory` 每轮会重建整个数组
 * （补 interrupted 占位、删孤儿 tool_result、图片降级），消息**条数会变少**
 * 也会变多，条数游标必然错位——错位的现象是"某条消息永远没落盘"，不报错。
 *
 * 全量重写的代价可控：live 集合被上下文窗口限着（第 3 步的卸载会主动压它），
 * 量级是几十到几百条，一次事务微秒级。用正确性换掉一个不报错的错，值。
 *
 * 事务是必须的：中间崩溃会留下一个空的 messages 表，那比丢最后一条严重得多。
 */
function replaceLive(
  db: Db,
  turnOf: number[],
  messages: Message[],
  stepOf: number[],
  /** 删除过滤 = 写域（任务模式只删自己的行） */
  deleteVis: string,
  /** 任务模式的 fork 界：继承消息（turn ≤ forkTurn，即 fork 时复制来的
   * 行）不删不重插，原地保留。null = 对话模式 */
  forkTurn: number | null,
  /** 新行的归属（messages.owner）。null = 主任务 */
  owner: string | null,
): void {
  db.transaction(() => {
    db.run(`DELETE FROM messages WHERE state = 'live' AND ${deleteVis}`)
    for (const [index, message] of messages.entries()) {
      if (forkTurn !== null && !((turnOf[index] ?? 0) > forkTurn)) continue // 继承的：留在原地
      db.run(
        `INSERT INTO messages(turn_id, role, content_json, step_id, owner) VALUES(?, ?, ?, ?, ?)`,
        // 用这条消息**自己**的 turn，不是当前 turn——见 turnOf 的注释
        turnOf[index] ?? 0,
        message.role,
        // 存 canonical 格式，**不存 wire**（CLAUDE.md §3.2）。存 wire 的话
        // 换 provider 之后旧历史读不回来，而"能换 provider"正是这个项目的前提
        JSON.stringify(message),
        stepOf[index] ?? 0,
        owner,
      )
    }
  })
}

function createTurn(db: Db, meta: string | null, owner: string | null): number {
  db.run(
    `INSERT INTO turns(started_at, meta, owner) VALUES(?,?,?)`,
    new Date().toISOString(),
    meta,
    owner,
  )
  return lastRowId(db)
}

/**
 * 分页可见的行状态。全量底稿只翻 unloaded 原文。窗口版底稿只装最近 N 步、
 * 游标从窗口第一个 step 开始，起点之前的 live 行也得翻出来——用户
 * 消息、没卸载过的回复从来没有 unloaded 原文，只查 unloaded 的话它们两头都
 * 不出（2026-11-10 真项目「中间消息丢失」）。live 存根由 historyPageOnce 滤掉，
 * 原文是同 step 的 unloaded 行
 */
const historyStates = (live: boolean): string =>
  live ? `m.state IN ('unloaded', 'live')` : `m.state = 'unloaded'`

type HistoryPageQuery = {
  limit: number
  restoredIds: readonly number[]
  live: boolean
  own: string
  turnCondT: string
  msgVis: string
}

function historyPageOnce(
  db: Db,
  cursor: number | null,
  q: HistoryPageQuery,
): { rows: HistoryRow[]; next: number | null } {
  const select = (where: string, params: number[], limit: number | null) =>
    db.all<{
      id: number
      turnId: number
      stepId: number
      role: HistoryRow['role']
      state: string
      content_json: string
      meta: string | null
      elapsed_ms: number | null
      started_at: string
      ended_at: string | null
      usage: string | null
    }>(
      `SELECT m.id, m.turn_id AS turnId, m.step_id AS stepId, m.role, m.state, m.content_json,
              t.meta, t.elapsed_ms, t.started_at, t.ended_at, t.usage
       FROM messages m JOIN turns t ON t.id = m.turn_id
       WHERE ${historyStates(q.live)} AND ${q.own} AND ${q.turnCondT}
         AND m.id NOT IN (SELECT value FROM json_each(?)) ${where}
       ORDER BY ${historyKeyDesc('m')}${limit === null ? '' : ' LIMIT ?'}`,
      JSON.stringify(q.restoredIds),
      ...params,
      ...(limit === null ? [] : [limit]),
    )
  const rows =
    cursor === null ? select('', [], q.limit) : select(`AND ${beforeStep('m')}`, [cursor], q.limit)
  // 整 step 截页：LIMIT 切在 step 中间时补齐最老那个 step 的其余行——游标是
  // step（beforeStep），不补的话这几行永远翻不到
  const last = rows.at(-1)
  if (last !== undefined) {
    rows.push(
      ...select(
        'AND m.turn_id = ? AND m.step_id = ? AND m.id < ?',
        [last.turnId, last.stepId, last.id],
        null,
      ),
    )
  }
  // 翻回正序（老→新），prepend 的语义
  rows.reverse()
  // next 按滤存根之前的最老一个 step 算：滤掉的行也已翻过
  const oldest = rows[0]?.stepId
  const next =
    oldest !== undefined && hasRowBelow(db, oldest, q.msgVis, q.restoredIds, q.live) ? oldest : null
  const out: HistoryRow[] = []
  for (const r of rows) {
    const message = { role: r.role, parts: JSON.parse(r.content_json).parts as Part[] }
    if (r.state === 'live' && isStubMessage(message)) continue
    out.push({
      id: r.id,
      turnId: r.turnId,
      ...message,
      meta: r.meta === null ? null : (JSON.parse(r.meta) as TurnMeta),
      elapsedMs: r.elapsed_ms,
      finishedAt: finishedAtOf(r),
      usage: parseTurnUsage(r.usage),
    })
  }
  return { rows: out, next }
}

/** 该 step 之前还有没有可翻的行。有 = 还有上一页（hasMore） */
function hasRowBelow(
  db: Db,
  stepId: number,
  msgVis: string,
  restoredIds: readonly number[] = [],
  live = false,
): boolean {
  return (
    db.all(
      `SELECT 1 AS x FROM messages m WHERE ${historyStates(live)} AND ${msgVis}
         AND m.id NOT IN (SELECT value FROM json_each(?))
         AND ${beforeStep('m')} LIMIT 1`,
      JSON.stringify(restoredIds),
      stepId,
    ).length > 0
  )
}

/**
 * 分页游标 = step id：键序在该 step 之前的行（不含该 step）。**不能用
 * messages.id**：replaceLive 每次落盘把 live 行删了重插、prune 重插 unloaded
 * 原文，id 都会换——旧 id 查不到键，整页为空、next=null，界面提前显示「没有
 * 更早的了」（2026-11-13）。steps 行从不删，开库 backfillSteps 保证每行有 step_id
 */
const beforeStep = (a: string): string =>
  `(${a}.turn_id, COALESCE(${a}.step_id, 0)) < (SELECT s.turn_id, s.id FROM steps s WHERE s.id = ?)`

/**
 * 历史页的时间轴：turn → step → id。**不能只按 id**：prune 时才留下的原文
 * （pruneMessages 按 step 重插）id 比后面 turn 早卸的行还大。step 内的 id 序
 * 由重插保证；step_id 为 null 的老行排在同 turn 最前，内部按 id
 */
const historyKeys = (a: string): string[] => [
  `${a}.turn_id`,
  `COALESCE(${a}.step_id, 0)`,
  `${a}.id`,
]
const historyKeyDesc = (a: string): string =>
  historyKeys(a)
    .map((k) => `${k} DESC`)
    .join(', ')

function lastTurnId(db: Db, turnCond: string): number | null {
  return (
    db.all<{ id: number }>(`SELECT id FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`)[0]
      ?.id ?? null
  )
}

/** 最后一轮以 aborted/error 结束 → 它的 id（可能被续接，摘要先别碰）；否则 null */
function openAbnormalTurn(db: Db, turnCond: string): number | null {
  const row = db.all<{ id: number; end_state: string | null }>(
    `SELECT id, end_state FROM turns WHERE ${turnCond} ORDER BY id DESC LIMIT 1`,
  )[0]
  return row && (row.end_state === 'aborted' || row.end_state === 'error') ? row.id : null
}

/**
 * 轮完成时刻（epoch ms）。ended_at 优先：续接轮的 elapsed 是累加的干活时长，
 * started_at + elapsed 会比真实结束早（turn-resume.md）。加列前的老轮退回
 * 老算法；两者都没有 = 没跑完，null
 */
function finishedAtOf(r: {
  started_at: string
  elapsed_ms: number | null
  ended_at: string | null
}): number | null {
  if (r.ended_at !== null) return Date.parse(r.ended_at)
  return r.elapsed_ms === null ? null : Date.parse(r.started_at) + r.elapsed_ms
}

/** turns.usage 的 JSON 串 → TurnUsage。NULL = 老轮/没跑成请求 */
function parseTurnUsage(raw: string | null): TurnUsage | null {
  return raw === null ? null : (JSON.parse(raw) as TurnUsage)
}

/**
 * 消息的身份。直接用序列化后的内容——canonical 格式里没有时间戳之类的
 * 易变字段，同样内容必然得到同样的串。
 *
 * 不做哈希：几百条消息的 Set 用完整串完全够，而哈希要处理碰撞
 */
const fingerprint = (message: Message): string => JSON.stringify(message)

/** 重启时把 turn 归属一起读回来，否则第一次 save 就会把老消息全改嫁到新 turn */
function lastStepId(db: Db, msgVis: string): number | null {
  return (
    db.all<{ id: number }>(`SELECT id FROM steps WHERE ${msgVis} ORDER BY id DESC LIMIT 1`)[0]
      ?.id ?? null
  )
}

/** step 号由调用方从自己的段里取（store 的 nextStepId，segments.ts） */
function createStep(db: Db, turnId: number, id: number): number {
  db.run(
    `INSERT INTO steps(id, turn_id, started_at) VALUES(?,?,?)`,
    id,
    turnId,
    new Date().toISOString(),
  )
  return id
}

// 两个归属数组的下标必须对齐 `load()`，所以排序必须与 loadLive 同为
// (turn_id, id)。原来是 ORDER BY id：对话侧 id 与轮序同调，看不出差别；
// 任务侧不行——对话每次 save 重插自己的 live 行、fork 后新 id 落在任务段
// 之上，任务自己的行 id 反而更小，按 id 排就把自己的行排到继承行前面，
// 下标整体错位：存一次，继承行被当成自己的写进任务段、真消息被当继承跳过
// （2026-09-23 task-demo3 真机：任务第一轮的三条被替换成 t273 的 MCP 消息）
function loadStepIds(db: Db, msgVis: string): number[] {
  return db
    .all<{ step_id: number }>(
      `SELECT step_id FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
    )
    .map((row) => row.step_id)
}

function loadTurnIds(db: Db, msgVis: string): number[] {
  return db
    .all<{ turn_id: number }>(
      `SELECT turn_id FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
    )
    .map((row) => row.turn_id)
}

const lastRowId = (db: Db): number =>
  db.all<{ id: number }>('SELECT last_insert_rowid() AS id')[0]?.id ?? 0

/**
 * `turns/000/turn-000042.jsonl`：消息归档（§9.3 的第 ② 层，桶规则见 buckets.ts）。
 *
 * 内容和 SQLite 重复，这是**故意的**。§9.8：「模型要用 `cat` 读它们——
 * 放进 SQLite 就 `cat` 不出来了」。第 3 步卸载后，原文靠模型自己 cat 读回。
 *
 * 用 appendFileSync 而不是流：频率是"每轮几条"，而流要管生命周期
 * （什么时候 close、崩溃时缓冲区里的会不会丢）。
 */
function appendToArchive(turnsDir: string, turnId: number, message: Message): void {
  // turnsDir 是 memory 根下的 turns/；桶目录由 ensureBucketFile 顺手建
  appendFileSync(
    ensureBucketFile(dirname(turnsDir), 'turns', archiveName(turnId)),
    `${JSON.stringify(message)}\n`,
    'utf8',
  )
}

const archiveName = (turnId: number): string => `turn-${String(turnId).padStart(6, '0')}.jsonl`

/**
 * 给模型看的归档路径。**必须和 appendToArchive 写的是同一个文件**——
 * 两处各拼各的话，卸载提示里的路径 `cat` 不出东西，而且不报错
 */
const archivePath = (turnId: number): string =>
  join(MEMORY_RELATIVE, bucketedRel('turns', archiveName(turnId)))

/**
 * 迁移收尾：把 `summaries.archive_path` 里的平铺老路径重写成带桶的新路径。
 * 只在 `migrateToBuckets` 真挪了文件时跑一次；turns 侧的指路牌在摘要行
 * 文本里（拼好存库的），历史行不动——读侧双探测兜底，新写的行天然带桶。
 */
function rewriteLegacyArchivePaths(db: Db): void {
  const rows = db.all<{ id: number; archive_path: string | null }>(
    `SELECT id, archive_path FROM summaries WHERE archive_path IS NOT NULL`,
  )
  for (const row of rows) {
    if (!row.archive_path) continue
    // 字段可能是**换行分隔的多路径**（L1 合并行把一串成员叶子 join('\n')，
    // 见 session.ts 组装 archivePath 的地方）——逐行重写再拼回去，
    // 认不出的行原样保留
    const next = row.archive_path
      .split('\n')
      .map((line) => {
        const m = /^\.simple-code\/memory\/(turns|summaries)\/([^/]+)$/.exec(line)
        return m?.[1] !== undefined && m[2] !== undefined
          ? join(MEMORY_RELATIVE, bucketedRel(m[1], m[2]))
          : line
      })
      .join('\n')
    if (next !== row.archive_path)
      db.run(`UPDATE summaries SET archive_path = ? WHERE id = ?`, next, row.id)
  }
}

type LiveRow = { content_json: string; turn_id: number; step_id: number | null }

/** live 消息 + turn/step 归属，顺序与 `load()` 一致 */
function loadLiveWithTurns(db: Db, msgVis: string): LiveMessage[] {
  const rows = db.all<LiveRow>(
    `SELECT content_json, turn_id, step_id FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
  )
  return rows.map((row) => ({
    message: JSON.parse(row.content_json) as Message,
    turnId: row.turn_id,
    stepId: row.step_id ?? 0,
  }))
}

type SummaryRow = {
  id: number
  level: number
  owner?: string | null
  covers_from: number
  covers_to: number
  text: string
  status: string
  in_context: number
  superseded_by: number | null
  head: string | null
  archive_path: string | null
  name: string | null
  source: string | null
  parked: number | null
  turn_from: number | null
  turn_to: number | null
}

/**
 * 库里的 snake_case 在这里转成 canonical 的 camelCase。
 *
 * 不让 SQL 结果集的形状漏进上层——`assembleContext` 是纯函数，不该知道
 * 数据是从 SQLite 来的（CLAUDE.md §3.2 的同类理由）。
 */
function loadSummaries(db: Db, where: string, params: SqlValue[] = []): Summary[] {
  return db
    .all<SummaryRow>(
      `SELECT id, level, covers_from, covers_to, text, status, in_context, superseded_by,
              head, archive_path, name, owner, source, parked,
              (SELECT turn_id FROM steps WHERE id = covers_from) AS turn_from,
              (SELECT turn_id FROM steps WHERE id = covers_to) AS turn_to
       FROM summaries WHERE ${where} ORDER BY covers_from, level`,
      ...params,
    )
    .map((row) => ({
      id: row.id,
      level: row.level,
      coversFrom: row.covers_from,
      coversTo: row.covers_to,
      ...(row.turn_from !== null && row.turn_to !== null
        ? { turnFrom: row.turn_from, turnTo: row.turn_to }
        : {}),
      // 老库迁移出来的行 name 是 NULL，空串是「没有标题」的正常态
      name: row.name ?? '',
      text: row.text,
      status: row.status as SummaryStatus,
      owner: row.owner ?? null,
      ...(row.parked === 1 ? { parked: true } : {}),
      ...(row.source !== null ? { source: row.source } : {}),
      // SQLite 没有布尔类型，存的是 0/1
      inContext: row.in_context === 1,
      supersededBy: row.superseded_by,
      head: row.head,
      archivePath: row.archive_path,
    }))
}

type SummaryLiteRow = {
  id: number
  level: number
  covers_from: number
  covers_to: number
  status: string
  in_context: number
  superseded_by: number | null
  owner: string | null
  parked: number | null
}

function loadSummariesLite(db: Db, where: string): SummaryLite[] {
  return db
    .all<SummaryLiteRow>(
      `SELECT id, level, covers_from, covers_to, status, in_context, superseded_by, owner, parked
       FROM summaries WHERE ${where}`,
    )
    .map((row) => ({
      id: row.id,
      level: row.level,
      coversFrom: row.covers_from,
      coversTo: row.covers_to,
      status: row.status as SummaryStatus,
      owner: row.owner ?? null,
      ...(row.parked === 1 ? { parked: true } : {}),
      inContext: row.in_context === 1,
      supersededBy: row.superseded_by,
    }))
}

function loadSummariesByIds(db: Db, where: string, ids: number[]): Summary[] {
  if (ids.length === 0) return []
  const unique = [...new Set(ids)]
  const out: Summary[] = []
  // SQLite 变量上限默认 999；分块稳妥
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500)
    const marks = chunk.map(() => '?').join(', ')
    out.push(...loadSummaries(db, `(${where}) AND id IN (${marks})`, chunk))
  }
  return out
}

/**
 * 可见行的值指纹：`loop/summarize.ts` 的 `fingerprintOfSummaries` 的 SQL 版，
 * 公式逐项一致（有测试锁定）。记录时用 JS 版从刚读的快照算（size 与指纹
 * 严格同状态），预检时用这条 SQL 现算——别的连接/进程写库（终端 sc 与
 * 扩展共库）写的行值直接进聚合，天然被察觉，不需要 data_version 或进程内
 * 写时失效。不含 text 长度的理由见 JS 版注释
 */
function sqlFingerprint(db: Db, where: string): string {
  const row = db.all<Record<string, number>>(
    `SELECT COUNT(*) n, COALESCE(SUM(id), 0) sid, COALESCE(SUM(id * id), 0) sid2, COALESCE(SUM(level), 0) slvl, COALESCE(SUM(level * id), 0) slvlId, COALESCE(SUM(covers_from), 0) scf, COALESCE(SUM(covers_to), 0) sct, COALESCE(SUM(id * in_context), 0) sic, COALESCE(SUM(id * id * in_context), 0) sic2, COALESCE(SUM(id * (status = 'ready')), 0) srdy, COALESCE(SUM(id * (status = 'pending')), 0) spend, COALESCE(SUM(id * (status = 'generating')), 0) sgen, COALESCE(SUM(superseded_by), 0) ssup, COALESCE(SUM(id * (superseded_by IS NOT NULL)), 0) ssupId, COALESCE(SUM(id * (COALESCE(parked, 0) = 1)), 0) spark, COALESCE(SUM(id * id * (COALESCE(parked, 0) = 1)), 0) sparkId FROM summaries WHERE ${where}`,
  )[0]!
  return Object.values(row).join('\u0000')
}

/** 每个 db+视图上次 applyMerges「没活」（库里值没变）时的指纹，键 `${dir}\0${owner}` */
const applyIdle = new Map<string, string>()

/**
 * 每条消息属于哪个 turn：老消息保留原归属，新增的算在当前 turn 名下。
 *
 * `save` 和 `withTurns` 共用这一份。两处各写一遍的话，发请求时算出的归属和
 * 落盘时的不一样，摘要会盖错 turn——context 里某轮凭空消失或重复，不报错。
 *
 * normalize 删过消息时 `previous` 会比 `messages` 长，slice 掉多余的。
 */
const attributeTurns = (messages: Message[], previous: number[], current: number): number[] =>
  messages.map((_, index) => previous[index] ?? current).slice(0, messages.length)

/**
 * step 归属：与 turn 归属同一形状——老消息保留原 step id，新消息归 current。
 * 区别在于 step 会切：新段的第一条消息若是 assistant（stepBoundary），先造
 * step 行再归属。造行在归属函数里做（而不是只靠 run loop 的 beginStep）是
 * 因为 save 的调用点先于/晚于 beginStep 都要成立——归属不能依赖调用时序
 */
function attributeSteps(
  messages: Message[],
  turnAttr: number[],
  previous: number[],
  current: number | null,
  createOnBoundary: () => number,
): number[] {
  const out: number[] = []
  let step = current
  let stepTurn: number | null = null
  for (const [index, message] of messages.entries()) {
    // 与 backfillSteps 同一规则：assistant 开新段，换 turn 也开新段
    const boundary = stepBoundary(message.role, index) || stepTurn !== turnAttr[index]
    if (boundary && index >= previous.length) {
      // 新 step 的第一格：写路径（save）真建行；只读路径（withTurns）给
      // 占位——不改库，归属与稍后 save 的结果可能差一步，但拼装对 step_id
      // 的消费只按「同组消息同 id」分组，占位一致即可不漂移
      step = createOnBoundary()
      stepTurn = turnAttr[index] ?? 0
    } else if (index < previous.length) {
      step = previous[index] ?? step ?? 0
      stepTurn = turnAttr[index] ?? 0
    }
    out.push(step ?? 0)
  }
  return out
}

/** 一个 step 的全部消息，按落库顺序。save 和候选复核共用 */
function stepMessagesOf(db: Db, stepId: number): Message[] {
  const rows = db.all<{ content_json: string }>(
    `SELECT content_json FROM messages WHERE step_id = ? AND ${NOT_COPY} ORDER BY id`,
    stepId,
  )
  return rows.map((row) => JSON.parse(row.content_json) as Message)
}

/** 闭区间内所有 step 的消息，按落库顺序 */
function segmentMessagesOf(db: Db, segment: Segment): Message[] {
  const rows = db.all<{ content_json: string }>(
    `SELECT content_json FROM messages
     WHERE step_id BETWEEN ? AND ? AND ${NOT_COPY} ORDER BY id`,
    segment.from,
    segment.to,
  )
  return rows.map((row) => JSON.parse(row.content_json) as Message)
}

/** 小 turn 攒批最多跨几轮（与 schema.memory.turnBatchTokens 注释同步） */
const TURN_BATCH_MAX = 8

type NextSegmentOpts = {
  budgetTokens: number
  turnBatchTokens: number
  /** 没结束的 turn：正在跑的，或以 aborted/error 结束、可能被续的最后一轮 */
  openTurn: number | null
  /** 「占着 context」只数自己的 live 行（messages.owner 判据，无别名） */
  ownerEq: string
  stepVis: string
  sumVis: string
}

/**
 * 挑下一个待摘的段：先选 turn，再在 turn 内切；小 turn 可向后攒批。
 *
 * **占着 context 的 turn 排前面，然后才按 turn 序。** 光按 id 升序的话，摘要
 * 线程会从最老的 turn 开始排队，而那些 turn 的消息早被卸干净了——一条 live 行
 * 都不剩，摘出来顶不掉任何东西。真实库里排在队首的 6187 个 step 全是这种，
 * 按一次空闲一段算，要几千次 tick 才轮得到第一个真正占地方的。
 *
 * 仍然**不排除**它们（只是排后面）：排除会让 covers 出洞、L1 合并再也接不上
 * （§6.6 同一个坑）。
 *
 * **小 turn 攒批**（`turnBatchTokens` > 0）：已结束、完全未摘、整轮估算不超过
 * 上限（且不超过单段预算）的小 turn，向后攒时间轴上相邻的同类小 turn，累计到
 * token 上限或 `TURN_BATCH_MAX` 轮就停；只纳入整轮，绝不在阈值处切开一个
 * turn。下一轮若是大 turn / 已摘过 / 有号段洞（fork 预留段）就停在它前面。
 * 这样几十轮几百 token 的短对话不再一条一摘，索引不被固定外壳吃满。
 */
function nextSegment(db: Db, opts: NextSegmentOpts): Segment | null {
  const { budgetTokens, turnBatchTokens, openTurn, ownerEq, stepVis, sumVis } = opts
  // 按区间判，不把 covers 逐号展开（同 0c46ea6 的两处）：step 号稀疏（每段跳
  // SEGMENT_WIDTH），高层行跨度随段数涨——10-30 真库 4536 行跨度总和 670 万，
  // 展开要 0.4–1s，每个 step 跑完都在主线程同步来一遍（step_persist kickMs）；
  // 再涨下去过 V8 上限抛 RangeError，被 summarizeOnce 吞掉，摘要静默停摆
  const { covered, merged } = coverage(
    db.all<{ covers_from: number; covers_to: number }>(
      `SELECT covers_from, covers_to FROM summaries WHERE ${sumVis}`,
    ),
  )
  // **没结束的 turn（openTurn）不能按结束的切，也不能整个排除。**
  //
  // 原来是 `s.id < MAX(id)`。真机验证（2026-09-03）照出它的后果：摘要每个
  // step 跑完都被踢一脚，那时「除最后一个之外」的 step 只剩刚跑完的那一个,
  // 于是一个 turn 出了三条摘要（covers 1-1 / 2-2 / 3-3）——切段预算 16k
  // 一次都没机会起作用，退回了 §1.1 说的「一个 turn 摘九遍」。
  //
  // 后来改成整个排除，长轮又出了反方向的病：一轮跑一个多小时，中途压缩卸下的
  // 几百个 step 没有 L0，存根顶不掉（2026-11-13，note long-turn-l0-lag-stub-pileup）。
  // 现在没结束的 turn 只摘中间攒满的段，规则见 turns.ts takeOpenTurnSegment。
  // **idle 时传 null**：那会儿最后一个 turn 也结束了，按没结束切的话空闲摘要
  // 永远够不着最需要摘的那一轮的末尾
  // 2026-12-16 真机（主任务 step_persist 95ms/cpu 40ms）：全量 SELECT 可见
  // steps 每次要过 4 万行 + 4 千个 turn 的 JS 分组排序。覆盖区间之外的
  // step 通常只有当前未结束轮的几条——先按区间取出未覆盖 step，只对它们
  // 所属的 turn 回查完整 step 列（否则 isWholeSmall/takeOpenTurnSegment 的
  // first/last 会被截断）。
  const fullRows = () =>
    db.all<{ id: number; turn_id: number; holds_context: number }>(
      // holds_context 用非相关的 IN，先走 messages_live(state, id) 取出 live 行（几百条）
      // 的 step_id。原来是逐个 step 的 EXISTS：走 messages_step 找到行后回表取
      // state/owner，两列排在 content_json 之后，主任务 3 万多行约 109MB 溢出页每个
      // step 跑完全读一遍；内存紧时页被系统回收，主线程卡在 pread 约 400ms
      // （2026-10-31 实测，note kick-summary-sync-cost-480ms）。IN 撞上 NULL 得 NULL
      // 而不是 0，下面判 === 1，与 EXISTS 同义
      // JOIN messages + GROUP BY 会为每条消息走一遍 messages_step；改用 EXISTS
      // 命中第一条就停（2026-12-16 某真库 37ms → 20ms）
      `SELECT s.id, s.turn_id, s.id IN (
       SELECT m2.step_id FROM messages m2 WHERE m2.state = 'live' AND m2.${ownerEq}
     ) AS holds_context
     FROM steps s
     WHERE ${stepVis}
       AND EXISTS(SELECT 1 FROM messages m WHERE m.step_id = s.id) -- 空消息的 step 不当候选
     ORDER BY s.id`,
    )

  let rows: { id: number; turn_id: number; holds_context: number }[]
  if (merged.length === 0) {
    rows = fullRows()
  } else {
    const bounds = db.all<{ lo: number | null; hi: number | null }>(
      `SELECT MIN(id) AS lo, MAX(id) AS hi FROM steps`,
    )[0]
    if (
      bounds?.lo === null ||
      bounds?.lo === undefined ||
      bounds.hi === null ||
      bounds.hi === undefined
    )
      return null
    const gaps = uncoveredRanges(merged, bounds.lo, bounds.hi)
    if (gaps.length === 0) return null
    // 覆盖区间很碎时退回全量查询：每段一次查询会线性放大 turn 列表探测
    if (gaps.length > 64) {
      rows = fullRows()
    } else {
      const uncovered: { id: number; turn_id: number }[] = []
      const gapSql = `SELECT s.id, s.turn_id FROM steps s
        WHERE s.id BETWEEN ? AND ? AND ${stepVis}
          AND EXISTS(SELECT 1 FROM messages m WHERE m.step_id = s.id)`
      for (const [lo, hi] of gaps)
        uncovered.push(...db.all<{ id: number; turn_id: number }>(gapSql, lo, hi))
      if (uncovered.length === 0) return null
      const turnIds = [...new Set(uncovered.map((r) => r.turn_id))]
      if (turnIds.length > 200) {
        rows = fullRows()
      } else {
        const marks = turnIds.map(() => '?').join(', ')
        rows = db.all<{ id: number; turn_id: number; holds_context: number }>(
          `SELECT s.id, s.turn_id, s.id IN (
             SELECT m2.step_id FROM messages m2 WHERE m2.state = 'live' AND m2.${ownerEq}
           ) AS holds_context
           FROM steps s
           WHERE s.turn_id IN (${marks})
             AND EXISTS(SELECT 1 FROM messages m WHERE m.step_id = s.id)
           ORDER BY s.id`,
          ...turnIds,
        )
      }
    }
  }

  const turns = new Map<number, { id: number; holds: boolean }[]>()
  for (const row of rows) {
    const steps = turns.get(row.turn_id) ?? []
    steps.push({ id: row.id, holds: row.holds_context === 1 })
    turns.set(row.turn_id, steps)
  }
  const ordered = [...turns.entries()].sort(
    ([leftId, left], [rightId, right]) =>
      Number(right.some((s) => s.holds)) - Number(left.some((s) => s.holds)) || leftId - rightId,
  )

  const size = (id: number) =>
    stepMessagesOf(db, id).reduce((sum, m) => sum + estimateMessageTokens(m.parts), 0)
  const batchLimit = Math.min(turnBatchTokens, budgetTokens)
  const chrono = [...turns.entries()]
    .sort(([, left], [, right]) => (left[0]?.id ?? 0) - (right[0]?.id ?? 0))
    .map(([turn]) => turn)
  for (const [turn, steps] of ordered) {
    const ids = steps.map((s) => s.id)
    const runs = uncoveredRuns(ids, covered)
    if (turn === openTurn) {
      const segment = takeOpenTurnSegment({
        runs,
        first: ids[0] ?? 0,
        last: ids[ids.length - 1] ?? 0,
        size,
        budget: budgetTokens,
      })
      const first = segment[0]
      const last = segment[segment.length - 1]
      if (first && last) return { from: first.id, to: last.id, turn }
      continue
    }
    const run = runs[0] ?? []
    const sized = run.map((id) => ({ id, tokens: size(id) }))
    const isWholeSmall =
      turnBatchTokens > 0 &&
      runs.length === 1 &&
      run.length === ids.length &&
      sized.length > 0 &&
      tokensOf(sized) <= batchLimit
    const segment = isWholeSmall
      ? batchSmallTurns({ turns, chrono, covered, size, openTurn, limit: batchLimit }, turn, sized)
      : takeSegment(sized, budgetTokens)
    const first = segment[0]
    const last = segment[segment.length - 1]
    if (first && last) return { from: first.id, to: last.id, turn }
  }
  return null
}

type BatchTurnCtx = {
  turns: Map<number, { id: number; holds: boolean }[]>
  /** 按第一个 step id 排的 turn 时间轴（与 ordered 的 holds 优先不同） */
  chrono: number[]
  covered: (id: number) => boolean
  size: (id: number) => number
  openTurn: number | null
  /** min(turnBatchTokens, budgetTokens) */
  limit: number
}

/**
 * 从 startTurn 的整轮 sized 开始，向后攒相邻小 turn。只纳入整轮：下一轮加进来
 * 会超过 limit（或没装下整轮）就停在它前面，留给下一次调用开头，绝不在阈值
 * 处切 turn。后续的下一轮必须完全未摘、已结束、step 首尾相接（不跨已覆盖行
 * 或号段洞）。
 */
function batchSmallTurns(ctx: BatchTurnCtx, startTurn: number, first: SizedStep[]): SizedStep[] {
  const batch = [...first]
  const start = ctx.chrono.indexOf(startTurn)
  let used = tokensOf(batch)
  let lastId = batch[batch.length - 1]?.id ?? 0
  for (let i = start + 1, count = 1; count < TURN_BATCH_MAX; i++, count++) {
    if (used >= ctx.limit) break
    const turn = ctx.chrono[i]
    if (turn === undefined || turn === ctx.openTurn) break
    const ids = (ctx.turns.get(turn) ?? []).map((s) => s.id)
    const runs = uncoveredRuns(ids, ctx.covered)
    const run = runs[0] ?? []
    if (runs.length !== 1 || run.length !== ids.length || run[0] !== lastId + 1) break
    const next = sizeFitting(run, ctx.size, ctx.limit - used)
    if (next === null) break
    batch.push(...next)
    used += tokensOf(next)
    lastId = next[next.length - 1]?.id ?? lastId
  }
  return batch
}

/** 整轮估算；超过剩余的限额立即返回 null，大 turn 不必把所有 step 都算一遍 */
function sizeFitting(
  ids: number[],
  size: (id: number) => number,
  remaining: number,
): SizedStep[] | null {
  const out: SizedStep[] = []
  let total = 0
  for (const id of ids) {
    const tokens = size(id)
    total += tokens
    if (total > remaining) return null
    out.push({ id, tokens })
  }
  return out
}

const tokensOf = (steps: SizedStep[]): number => steps.reduce((sum, step) => sum + step.tokens, 0)

/** [lo,hi] 内未被 covers 并集覆盖的 id 段（升序） */
function uncoveredRanges(merged: [number, number][], lo: number, hi: number): [number, number][] {
  const out: [number, number][] = []
  let cur = lo
  for (const [from, to] of merged) {
    if (to < cur) continue
    if (from > hi) break
    if (from > cur) out.push([cur, Math.min(hi, from - 1)])
    cur = Math.max(cur, to + 1)
    if (cur > hi) break
  }
  if (cur <= hi) out.push([cur, hi])
  return out
}

/** covers 区间并集的成员判定：排序、合并相交/相邻，二分查找 */
function coverage(rows: { covers_from: number; covers_to: number }[]): {
  covered: (id: number) => boolean
  merged: [number, number][]
} {
  const merged: [number, number][] = []
  for (const { covers_from: from, covers_to: to } of [...rows].sort(
    (a, b) => a.covers_from - b.covers_from,
  )) {
    const last = merged[merged.length - 1]
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return {
    merged,
    covered: (id) => {
      let lo = 0
      let hi = merged.length - 1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        const [from, to] = merged[mid] as [number, number]
        if (id < from) hi = mid - 1
        else if (id > to) lo = mid + 1
        else return true
      }
      return false
    },
  }
}

/**
 * step = 一次模型调用往返（step-summary-rework.md §2）：一条 assistant 消息 +
 * 紧随其后到下一条 assistant 前的全部消息（tool_result 等）。turn 开头的
 * user 提问归入该 turn 的第一个 step。全覆盖、连续、无重叠。
 *
 * 切分只认 role，纯函数——重启、崩溃恢复后重跑同一规则，边界必然一致。
 */
const stepBoundary = (role: string, index: number): boolean => index === 0 || role === 'assistant'

/**
 * 老库回填：按 assistant 边界切分现存全部消息，建 steps 行、回写 step_id。
 *
 * 开库时跑一次。幂等：已有 step_id 的行不动（is null 过滤），重复执行只处理
 * 新增的消息。切分在 SQL 侧做不了（要按「相邻行的 role 变化」分组），拉到
 * 内存里算——万级行数，一次性成本可忽略。
 */
function backfillSteps(db: Db): void {
  const rows = db.all<{ id: number; turn_id: number; role: string }>(
    `SELECT id, turn_id, role FROM messages WHERE step_id IS NULL ORDER BY id`,
  )
  if (rows.length === 0) return
  let stepId: number | null = null
  let stepTurn: number | null = null
  db.transaction(() => {
    for (const [index, row] of rows.entries()) {
      if (stepBoundary(row.role, index) || stepTurn !== row.turn_id) {
        db.run(
          `INSERT INTO steps(turn_id, started_at) VALUES(?, ?)`,
          row.turn_id,
          new Date().toISOString(),
        )
        stepId = Number(db.all<{ id: number }>(`SELECT last_insert_rowid() AS id`)[0]?.id)
        stepTurn = row.turn_id
      }
      db.run(`UPDATE messages SET step_id = ? WHERE id = ?`, stepId, row.id)
    }
  })
}

/**
 * 一条 live 行都不剩的 step 补上 `unloaded = 1`。开库时跑，幂等。
 *
 * **回填出来的 step 从来没人给它翻这个标志。** 回填的原料多半是早就被卸载过
 * 的历史消息（`state='unloaded'`），而当年卸它们的时候 steps 表还不存在，
 * `unload()` 里那句 UPDATE 一次都没跑过——新建的行只拿到默认值 0，于是
 * 「原文早就没了」的 step 全都自称还在 context 里。
 *
 * 后果不报错，是两处一起静默失效：`stepUnloaded` 恒 false，补摘完永远不翻
 * `in_context`，摘要生成了也顶不掉存根；候选那边也因此挑不出该挑的。实测
 * 真实库里 6260 个 step 中招（占 92%），context 里滞留 1151 条存根 ≈ 250k token。
 *
 * **只补不撤**（`WHERE unloaded = 0`）：卸载后存根会以 live 身份回到集合里，
 * 反向清 0 的话刚卸干净的 step 又会被判成「还在 context」——那正是 `unload()`
 * 当初把判定放进事务里的原因。
 */
function reconcileStepUnloaded(db: Db): void {
  db.run(`
    UPDATE steps SET unloaded = 1
    WHERE unloaded = 0
      AND EXISTS (SELECT 1 FROM messages m WHERE m.step_id = steps.id)
      AND NOT EXISTS (
        SELECT 1 FROM messages m WHERE m.step_id = steps.id AND m.state = 'live'
          -- 任务的复制行不算：它 live 着不代表主任务那份还在
          AND m.owner IS (SELECT t.owner FROM turns t WHERE t.id = m.turn_id)
      )`)
}

/**
 * 保留最后这么多个 step 的原文，更老的在压实迁移里一次性卸掉。
 *
 * 不做成配置项：这是**一次性修数据**的口径，不是常规行为。配置项会让人以为
 * 调它能改变日常卸载策略，而日常卸载看的是 token 预算（`inputBudget`），
 * 跟这个数字没有任何关系。
 */
const COMPACT_KEEP_STEPS = 100

/**
 * 一次性压实积压：老库里那些「原文早已离开 context、却没有任何摘要覆盖」的
 * step，直接卸原文 + 落一条本地 L0。跑一次，`user_version` 置 3。
 *
 * ## 为什么需要它
 *
 * 修完 `reconcileStepUnloaded` 和候选排序之后，摘要**能**正常工作了，但真实
 * 库里积压着 6524 个无摘要的 step。它们会正常进候选队列，于是重启后空闲摘要
 * 会连续调 6524 次模型（约 1160 万 input token、按 3s 间隔要跑几小时）——
 * 而这些 step 的原文早就不在 context 里，摘出来顶不掉任何东西，那笔钱纯属白花。
 *
 * ## 两步缺一不可
 *
 * 1. **卸原文**（`state='unloaded'`）：把滞留的截断存根清出 live 集合。
 *    单做这步不够——候选看的是「有没有摘要覆盖」，不是 live 状态，那 6524 个
 *    step 照样排在队里，照样烧那 6524 次调用
 * 2. **落本地 L0**：候选才会跳过它们。内容取原文头部（跟 `writeLocalL0` 同一
 *    口径），不调模型——原文已不在 context，摘要写得多好都影响不了模型，
 *    留个能判断「要不要 cat 归档」的锚点就够了
 *
 * 第 2 步还顺带保住了 covers 连续性：不落行的话这一整段全是洞，L1 合并要求
 * 成员严格连续，永远凑不齐（§6.6 那个坑的同一个形状）。
 *
 * **只处理 cutoff 之前的**：最后 `COMPACT_KEEP_STEPS` 个 step 原样留着，
 * 它们是近期上下文，该由正常的卸载/摘要流程处理。
 */
function compactLegacyBacklog(db: Db): void {
  if ((db.all<{ user_version: number }>(`PRAGMA user_version`)[0]?.user_version ?? 0) >= 3) return

  // cutoff 按**位置**算，不按 id 差：task-v3 的号段把 id 变稀了（fork 顶高
  // sqlite_sequence，对话后续 step 的 id 直接落在段尾之上），MAX(id)-100
  // 会把刚 fork 前后的真 step 当成远古积压压掉——实测就是这么炸的。位置制
  // （按 id 升序数到第 count-KEEP 个）在稠密老库上与 id 制完全等价，在带
  // 号段的库上自动跳过稀疏。只数**对话侧**的 step：任务段的摘要债归任务
  // 关闭流程（taskSummaryDebt），压实不许碰活着任务的 live 行
  const conv = `FROM steps s JOIN turns t ON t.id = s.turn_id WHERE t.owner IS NULL`
  const count = db.all<{ c: number }>(`SELECT COUNT(*) AS c ${conv}`)[0]?.c ?? 0
  // **不够长就直接走，别置版本号。** 新库开的时候一个 step 都没有，这时标
  // user_version=3 等于宣布「压实做过了」——等它真攒出积压时迁移已经被
  // 自己的版本号挡在门外，永远不会跑。空库上什么都不做本来就是幂等的
  if (count <= COMPACT_KEEP_STEPS) return
  const cutoffRow = db.all<{ id: number }>(
    `SELECT s.id ${conv} ORDER BY s.id LIMIT 1 OFFSET ?`,
    count - COMPACT_KEEP_STEPS - 1,
  )[0]
  if (cutoffRow === undefined) return
  const cutoff = cutoffRow.id

  // 无摘要覆盖的老 step。covers 是闭区间，用区间判断而不是等值——L1/L2 覆盖
  // 的是一段而不是一个点
  const stale = db
    .all<{ id: number }>(
      `SELECT s.id ${conv}
         AND s.id <= ?
         AND EXISTS (SELECT 1 FROM messages m WHERE m.step_id = s.id)
         AND NOT EXISTS (
           SELECT 1 FROM summaries su
           WHERE su.covers_from <= s.id AND su.covers_to >= s.id
         )
       ORDER BY s.id`,
      cutoff,
    )
    .map((r) => r.id)

  db.transaction(() => {
    // **按 COMPACT_GROUP 分组写 L2，不是一个 step 一条 L0。**
    //
    // 一条 L0 只有几十 token，但 6524 条就是 50 万 token——比它要替换掉的
    // 1151 条存根还糟。实测确证：一 step 一条的版本把 context 推到 528k，
    // 分成 642 条 L1 仍有 120k。这批历史早就不在 context 里，模型需要的是
    // 「这段时间大致在干什么 + 去哪找原文」，不是逐 step 的流水账
    for (let i = 0; i < stale.length; i += COMPACT_GROUP) {
      const group = stale.slice(i, i + COMPACT_GROUP)
      const first = group[0] as number
      const last = group[group.length - 1] as number
      const head = headOfStep(db, first)
      for (const stepId of group) {
        db.run(
          // owner IS NULL：只卸主任务的行，任务的复制行是任务的上下文
          `UPDATE messages SET state = 'unloaded' WHERE step_id = ? AND state = 'live' AND owner IS NULL`,
          stepId,
        )
        db.run(`UPDATE steps SET unloaded = 1 WHERE id = ?`, stepId)
      }
      // level 2 对应 §9.6 的「L2 = 100 个 step」，跟 COMPACT_GROUP 一致。
      // 写成 L0 的话后续合并会把它当单点行去凑连续段，粒度就乱了。
      // in_context = 1 直接生效——原文已经不在 context 里，没有「等下次
      // 卸载再换」这一说，那批存根就是这一步刚清掉的
      db.run(
        `INSERT INTO summaries(level, covers_from, covers_to, text, status, in_context,
                               superseded_by, head, archive_path)
         VALUES(2, ?, ?, ?, 'ready', 1, NULL, NULL, ?)`,
        first,
        last,
        `step ${first}-${last}：早期历史，未摘要。原文见归档`,
        head.archivePath,
      )
    }
    db.exec(`PRAGMA user_version = 3`)
  })
}

/**
 * 压实时多少个 step 合成一条。
 *
 * 取 100 = §9.6 的「L2 = 100 个 step」。不取 mergeFactor 的 10：那会产出
 * 642 条 L1、实测 120k token，对一段早已离开 context 的历史来说太奢侈了
 */
const COMPACT_GROUP = 100

/** 压实用的锚点：取该 step 最长那条消息的头部，连同它的归档路径 */
function headOfStep(db: Db, stepId: number, owner = ''): { text: string; archivePath: string } {
  const rows = db.all<{ content_json: string; turn_id: number }>(
    `SELECT content_json, turn_id FROM messages WHERE step_id = ? AND ${NOT_COPY} ORDER BY id`,
    stepId,
  )
  // **先找第一条带文本的，找不到才退回最长那条。**
  //
  // 原来只有「取最长」。第 0 层改成只裁工具 I/O（提案 §4.2）之后，一个 step
  // 里最长的几乎必然是那条几万字符的 bash 命令或输出，而它没有 text part
  // ——头部于是全部退化成 `(tool_call)`，正是 §1.2 点名的那 15% 垃圾。
  // 用户那句话通常是 step 里最短的，按长度永远选不到它
  const parsed = rows.map((row) => ({ msg: JSON.parse(row.content_json) as Message, row }))
  const withText = parsed.find((x) => x.msg.parts.some((p) => p.type === 'text'))
  const longest = parsed.reduce<(typeof parsed)[number] | null>(
    (acc, x) => (acc === null || x.row.content_json.length > acc.row.content_json.length ? x : acc),
    null,
  )
  const picked = withText ?? longest
  const message = picked?.msg ?? null
  const turnId = picked?.row.turn_id ?? 0
  const part = message?.parts.find((p) => p.type === 'text')
  const raw = part?.type === 'text' ? part.text : `(${message?.parts[0]?.type ?? '空'})`
  // 存根里可能已经带着「[已卸载…]」——那是上一次卸载写进正文的，当摘要
  // 正文会很难读。截在提示之前。带 `\n` 的三种形态（unload.ts isStubbed）：
  // `\n# [已卸载]`（2026-12-12 起）、两种旧版挂路径；整串 `# [已卸载]`
  // （输出整块清空）不会出现在这里——headOfStep 只切 text part，对话文字
  // 从不被裁
  const clean = raw.split(/\n#? ?\[已卸载/)[0] ?? raw
  const text = clean.length <= COMPACT_HEAD_CHARS ? clean : `${clean.slice(0, COMPACT_HEAD_CHARS)}…`
  // **给模型的是叶子，不是 raw 归档。**
  //
  // 原来给的是 `turns/turn-NNNNNN.jsonl`——真库里那是几百 KB 的逐字对话，
  // 模型顺着它 cat 等于把刚卸载掉的东西全读回来。叶子是同一段历史的结构化
  // 摘要（用户要求/实际完成/未完成失败/涉及文件），几 KB，正是下一档分辨率。
  //
  // raw 没丢：叶子的 frontmatter 里有 `turn:`，顺着它拼得出归档文件名。
  // 多一跳，换的是默认那一跳便宜 100 倍
  return {
    text,
    archivePath: join(MEMORY_RELATIVE, bucketedRel('summaries', leafName(turnId, stepId, owner))),
  }
}

/** 压实摘要留多少字。跟 keepHeadChars 默认值一致，够判断「要不要 cat」了 */
const COMPACT_HEAD_CHARS = 300

/** 覆盖这个 turn 且已生效的摘要条数。正常只会是 0 或 1 */
function activeSummaryCount(db: Db, turnId: number, sumVis: string): number {
  return (
    db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM summaries
       WHERE covers_from <= ? AND covers_to >= ? AND in_context = 1 AND ${sumVis}`,
      turnId,
      turnId,
    )[0]?.n ?? 0
  )
}

/** live 行的 id 和 turn_id，顺序与 load() 一致 */
function liveRowIds(
  db: Db,
  msgVis: string,
): { id: number; turn_id: number; step_id: number | null }[] {
  return db.all<{ id: number; turn_id: number; step_id: number | null }>(
    `SELECT id, turn_id, step_id FROM messages WHERE state = 'live' AND ${msgVis} ORDER BY turn_id, id`,
  )
}

/**
 * 原始输出用流，跟消息归档相反——它是逐 chunk 来的（bash.ts:111 在
 * `stdout.on('data')` 里调），一次 npm install 有几千个 chunk。
 * 每个 chunk 一次 appendFileSync 就是几千次同步系统调用。
 */
function createRawSink(absolutePath: string, relativePath: string): RawSink {
  let stream: WriteStream | null = createWriteStream(absolutePath, { flags: 'a' })
  // 落盘失败不能让工具执行中断（CLAUDE.md §4.1）。原始输出是诊断用的附加品，
  // 丢了不影响对话——模型看到的是 tool_result，不是这个文件
  stream.on('error', () => {
    stream = null
  })
  return {
    path: relativePath,
    write: (chunk) => {
      stream?.write(chunk)
    },
    close: () => {
      stream?.end()
      stream = null
    },
  }
}

/** toolCallId 来自模型，直接当文件名有路径穿越风险 */
const sanitize = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128)

/**
 * regions.jsonl 里这个 owner 的最后一条（纯读展示，不走上面的 Store 接口——
 * 那是写侧的）。owner 匹配从尾往回找（主任务和任务交错写同一个文件），
 * 没有归属字段的老行按主任务算。
 * 坏行（手编/截断）跳过往前找，一条能解析的都没有（或文件不存在）返回 null。
 * VS Code 面板（get_regions）和 CLI 的 /context 共用——口径必须一处定义。
 */
export function lastRegionLine(
  root: string,
  owner: string | null = null,
): Record<string, unknown> | null {
  let lines: string[]
  try {
    lines = readFileSync(join(root, '.simple-code', 'memory', 'regions.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
  } catch {
    return null
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i] as string) as Record<string, unknown>
      if ((parsed.owner ?? null) !== owner) continue
      return parsed
    } catch {}
  }
  return null
}
