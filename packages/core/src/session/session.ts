import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  GLOBAL_CONFIG_PATH,
  type LoadedConfig,
  type LoadOptions,
  loadConfig,
  type ModelRef,
  selectModel,
} from '../config/load.ts'
import type { ModelSpec } from '../config/schema.ts'
import type { AgentEvent } from '../events.ts'
import { sendRequest } from '../llm/client.ts'
import type { LLMEvent } from '../llm/events.ts'
import type { ProviderContext } from '../llm/protocol.ts'
import { thumbnailDataUrl } from '../llm/resizer.ts'
import type { Effort, ImageInput, Message, Part, Request, TurnUsage, Usage } from '../llm/types.ts'
import { indexTokens, type Summary, type SummaryLite } from '../loop/assemble.ts'
import { fitIndexLine, oversizedNodes } from '../loop/index-cap.ts'
import { indexQuota, selectHotWithBodies, selectWarmProtected } from '../loop/index-zones.ts'
import { createPrefixGuard, type PrefixFingerprint } from '../loop/prefix-guard.ts'
import { regionsEstimate, usageRatio } from '../loop/regions.ts'
import { requestWithRetry, type StreamEvent } from '../loop/retry.ts'
import {
  canAppendUser,
  compactIdle,
  headOf,
  type LoopContext,
  type LoopDeps,
  run,
  type Task,
  userParts,
} from '../loop/run.ts'
import {
  buildMergeRequest,
  buildSummaryRequest,
  cleanSummaryText,
  fingerprintOfSummaries,
  indexMembers,
  type MergeGroup,
  parseSummaryOutput,
  pickFragmentGroup,
  pickLayerFragmentGroup,
  pickMergeGroup,
  pickParkCandidate,
  pickStrandedL0Group,
  renderMergeInput,
  renderTurn,
  type SummaryOutput,
} from '../loop/summarize.ts'
import { PROJECT_AGENTS_SECTION_LEAD, USER_AGENTS_SECTION_LEAD } from '../loop/system-sections.ts'
import {
  addTurnUsage,
  estimateMessageTokens,
  estimateTextTokens,
  inputBudget,
} from '../loop/tokens.ts'
import { logRun } from '../runlog.ts'
import { probeSync } from '../sync-probe.ts'
import { createBashTool } from '../tools/bash.ts'
import { type BgProcessInfo, BgRegistry } from '../tools/bg.ts'
import { DYN_INDEX_SECTION_HEADER, renderDynIndexSection } from '../tools/dyn-index.ts'
import type { Tool, ToolContext } from '../tools/types.ts'
import { createViewImageTool } from '../tools/viewimage.ts'
import { SC_VERSION } from '../version.ts'
import { assistantRoleFor } from './assistant.ts'
import { recentVisibleWindow } from './history-originals.ts'
import { acquireLock } from './lock.ts'
import { modelFetch } from './model-fetch.ts'
import { TRUNK } from './segments.ts'
import {
  type HistoryRow,
  lastRegionLine,
  MEMORY_RELATIVE,
  openStore,
  type Segment,
  type Store,
} from './store.ts'
import {
  loadTouchContext,
  matchTouch,
  readInContext,
  renderTouch,
  stepCommands,
} from './touch-cue.ts'

/**
 * hydrate 出口的行（historyPage 的返回）。tool_result.images 从原图
 * ImagePart[] 换成 256px 缩略图 data URL——与 live 路径 run.ts 发给
 * webview 的 ChatItem.images 同口径。原图只留库里（库里的是资产），
 * 不过 hydrate 载荷：白拖几 MB base64 还用不上。union 逐成员分布，
 * 其余 part 原样
 */
export type HydratePart = Part extends infer P
  ? P extends { type: 'tool_result' }
    ? Omit<P, 'images'> & { images?: string[] }
    : P
  : never
export type HydrateRow = Omit<HistoryRow, 'parts'> & { parts: HydratePart[] }

/**
 * 行的 parts 过一遍缩略图转换（hydrate 出口专用）。泛型保住行上的其余
 * 字段（historyPage 的 HistoryRow、historyRows 的裸 Message 行都能喂）。
 * 无图的 tool_result 也走解构剔除：完整 ToolResultPart 的
 * images?: ImagePart[] 与目标的 images?: string[] 不相容
 * （exactOptionalPropertyTypes），运行时是 undefined 也不行
 */
export async function toHydrateRows<T extends { parts: readonly Part[] }>(
  rows: readonly T[],
): Promise<(Omit<T, 'parts'> & { parts: HydratePart[] })[]> {
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      parts: await Promise.all(
        row.parts.map(async (part): Promise<HydratePart> => {
          if (part.type !== 'tool_result') return part
          const { images: _originals, ...rest } = part
          if (!part.images || part.images.length === 0) return rest
          const thumbs = (
            await Promise.all(part.images.map((img) => thumbnailDataUrl(img).then((u) => u ?? '')))
          ).filter((u) => u !== '')
          // 缩略图全失败 → 不带 images 字段（live 路径同样 filter 掉空）
          return thumbs.length > 0 ? { ...rest, images: thumbs } : rest
        }),
      ),
    })),
  )
}

import { warmupShellParser } from '../tools/shell-ast.ts'

export type Session = {
  readonly root: string
  /** 本会话的身份（主任务 null / 任务 owner，如 'task-demo1'）。
   *  regions.jsonl 主任务和任务交错写、行按它归属——面板读尾行要按
   *  会话过滤（bridge get_regions）。**不是** manifest.name（人起的
   * 任务名）：两者不是同一个字符串，拿 name 过滤 owner 永远匹配不上 */
  readonly owner: string | null
  /** 记忆库的实际位置（分身任务 = 任务目录；缺省与 root 相同）。
   *  lastRegionLine 这类绕过 Store 的纯读函数靠它分流（get_regions） */
  readonly memoryRoot: string
  readonly config: LoadedConfig
  /** 建会话时配置文件里的 provider/model。setModel 换的是 config，这个不跟着变——
   *  新任务不继承切换、从它起跑，bin --models 报「配置默认」读这里（规则 14） */
  readonly defaultModel: ModelRef
  /** 当前历史的只读快照。第 2 步换成 SQLite 时这个签名不变 */
  messages(): readonly Message[]
  /**
   * webview 基线：live 存根换回已保存原文，每行带 turnId/meta/elapsedMs。
   * 页脚（当时模型·耗时）的真相在 turns 表，messages() 不 JOIN 看不到；
   * live 轮又不走 historyPage（那是 unloaded 翻页）。归属用 withTurns
   * 的内存版（跟 save 共用规则），meta/耗时批查 turnsInfo。只读，不改模型上下文。
   */
  historyRows(): readonly (Message & {
    turnId: number
    meta: { model: string; effort: string | null } | null
    elapsedMs: number | null
    finishedAt: number | null
  })[]
  /**
   * 窗口版基线（2026-11-06 拍板）：rows 只含最近 N 个不同 step 的行（原文
   * 已换回）。窗口外的一切——live 完整行、存根的原文、整轮卸载的 turn——
   * 从 floor 往下翻页取（historyPage 带 live），按 (turn, step, id) 排序。
   * floor = null：没有 live 行。
   * 2026-11-10 改：原先窗口外 live 行留在 rows 里标 stubbed、webview 聚成
   * 占位，用户消息跟着被吞且分页也翻不出（真项目「中间消息丢失」）
   */
  historyRowsWindowed(recentSteps: number): {
    rows: readonly (Message & {
      turnId: number
      meta: { model: string; effort: string | null } | null
      elapsedMs: number | null
      finishedAt: number | null
    })[]
    floor: number | null
  }
  /**
   * 历史分页（UI 往上拉加载用）。store 分页是纯读，但 Session 层不再直通：
   * tool_result 的原图要换成缩略图（HydrateRow），这个变换是异步的
   * （wasm resizer），所以 async
   */
  /** 最后一轮的错误摘要（store.lastTurnError 的透传）。reload 后 UI 提示用 */
  lastTurnError(): { message: string; endState: string } | null
  /** 上次模型响应结束的时刻（markResponded 写的那个闭包变量），只读。
   *  宿主底栏「缓存 N 分」倒计时用——null = 本会话从没响应过 */
  lastResponseAt(): number | null
  historyPage(
    cursor: number | null,
    limit: number,
    /** live: 窗口版基线的分页（游标从 historyRowsWindowed 的 floor 起，
     *  live 行也翻）。不传 = 全量基线的分页，只翻 unloaded */
    options?: { live?: boolean },
  ): Promise<{ rows: HydrateRow[]; next: number | null }>
  /**
   * 发一条消息并消费事件流。
   *
   * **agent 正在跑的时候调用不会拒绝，也不会并发跑两个 loop**——那条消息进
   * 任务队列，当前 loop 下一轮就会处理它，返回的流立刻结束（事件从正在跑的
   * 那次 send 出）。丢消息和跑两个 loop 都是不报错的错。
   *
   * 手动压缩（compactNow）进行中调用也不拒绝：先等压缩结束再按上面这套走
   * ——没人跑就开一轮（事件从这次调用的流出），有人抢先起了轮就进队列。
   */
  send(text: string, images?: ImageInput[]): AsyncIterable<AgentEvent>
  /**
   * 中断正在跑的 loop。没在跑就是空操作（压缩中则取消等压缩结束再发的那几条 send）。
   * source 只进运行日志（ev=interrupt），区分是谁按的停：llm 行的 aborted
   * 一律写 'user interrupt'，9-17~9-30 有 123 次分不清来源（2026-09-30 补）
   */
  interrupt(source?: string): void
  /**
   * 用户在 UI 关掉一组后台残留进程（bg.ts）：整组 SIGTERM 并返回更新后的快照。
   * 不走事件流——宿主调完拿返回值直接推给 webview，少一次状态同步
   */
  terminateBg(pgid: number): BgProcessInfo[]
  /** 当前后台进程快照。多根切回时宿主补推清单用（bg 显示按目录隔离） */
  bgSnapshot(): BgProcessInfo[]
  isRunning(): boolean
  /**
   * 空闲时取走投给本会话的任务回调（task-trunk 规则 12），追加到历史末尾并
   * 落盘，返回插了几条。在跑时返回 0——loop 在下一个请求前自己取。不开新轮：
   * 登记者下次被说话时已在上下文里。宿主在轮结束后、投递后各调一次
   */
  takeTaskResults(): number
  /**
   * 换模型。**跨 provider 也行**——protocol / baseUrl / apiKey 跟着换。
   *
   * **正在跑的那一轮不受影响，下一次 send 才生效**。所以调用方
   * 不需要「等跑完再切」——但 UI 上仍然该说清楚，见 vscode 那边的注释。
   *
   * 模型不存在时**抛异常**，会话保持原样可用。这里不能沿用「找不到就用默认」
   * ——那正是 CLAUDE.md §1.2 要挡的。
   *
   * 不改历史：跨模型剥签名推迟到 send（见 dropForeignSignatures）。
   *
   * 会**清掉 effort 覆盖**（见 setEffort）。
   */
  setModel(choice: ModelRef): void
  /**
   * 盖住配置里的推理深度。`null` = 不盖，用配置算出来的那个值。
   *
   * **换模型会清掉这个覆盖**：没显式给 effort 就
   * 退回新模型自己的默认。理由是档位的含义按模型而定——在 A 上选的 `max` 换到 B 上可能根本
   * 不是同一件事，甚至不被接受。
   *
   * 同 setModel：正在跑的那一轮不受影响，下一次 send 才生效。
   */
  setEffort(effort: Effort | null): void
  /**
   * 分支级「精简上下文」开关（memory.summaryInContext）：改内存 config 并
   * 重建装配依赖，让 system prompt 是否拼动态记忆索引、摘要/存根过滤在
   * 下一轮立即生效。持久化由调用方负责（主任务写项目 settings，任务写
   * summaryStore）。
   */
  setSummaryInContext(value: boolean): void
  /**
   * 当前**生效**的推理深度，以及它是不是被 setEffort 盖过的。
   *
   * 有这个 getter 是因为「生效值」只有 core 知道：它是配置值和覆盖的合并
   * 结果，而**换模型时覆盖会被自己清掉**。调用方各记一份的话，那次自动清理
   * 它看不见，UI 上会一直显示用户早先选的档位，实际发出去的是另一个——
   * 不报错，只是显示和事实分叉
   */
  effortState(): { effort: Effort; overridden: boolean }
  /** 当前预设与当前模型可选的预设名。available 为空 = 这个模型没配 presets */
  presetState(): { current: string | undefined; available: string[] }
  /**
   * 空闲时生成一个 turn 的 L0 摘要（design.md §9.7）。上层在「用户超过 N 秒
   * 没敲东西」时调它。
   *
   * **调用方不用判断能不能跑**——里面自己有闸：已经有一个在跑就直接返回，
   * loop 正在跑也直接返回。返回的 promise 在这次摘要结束时 resolve；
   * 没东西可做时立刻 resolve。
   *
   * 不返回事件流：摘要是后台行为，不该混进对话的事件序列里。要给 UI 提示的话
   * 将来单独加事件。
   */
  summarizeIdle(): Promise<void>
  /** 摘要器还有可摘的段吗。任务关闭流程的债判定（2026-09-23 起与摘要器
   *  同一判据）：原 task.ts 的 taskSummaryDebt 是同构的第二份 SQL，段选择
   *  判据演进它会悄悄漂移；合一后债 = nextSegmentToSummarize 挑不出段 */
  summaryDebt(): boolean
  /** 不会再续接了（任务关闭排空前调）：以 aborted/error 结束的末轮也摘，
   *  不再留给续接（store.seal，note task-close-aborted-tail-unsummarized） */
  seal(): void
  /**
   * 任务关闭收口（2026-12-18）：L0 债排空后、finalizeTask 合回段前，把本任务
   * 各段内 ≥2 条未合并根行收成冷区 L1/L2，避免合回时往主任务/主干灌入几十条
   * 裸 L0 撑爆温区。副模型失败时提前返回、不阻断关闭。返回执行的合并次数。
   */
  consolidateForClose?(): Promise<number>
  /**
   * 手动压缩（上下文分析面板的按钮，2026-10-17 翻案）：空闲时跑一次压缩点
   * （run.ts compactIdle）。**只在停止时能压**——loop 在跑就拒绝，不排队；
   * 压缩期间来的 send 也拒绝（两个写者改同一份历史）。主任务和任务各压
   * 各的：作用域就是这个 session 的 owner，碰不到别人的上下文
   */
  compactNow(): Promise<CompactResult>
  /** source：谁关的（bridge 传 detach / reload / dispose），只进 session_close 日志 */
  close(source?: string): Promise<void>
}

/**
 * compactNow 的结果。estimated = 卸完之后发出去那份的估算（null = 保底区外
 * 没有可卸的，只做了合并生效/摘要进场）；errors = 压缩途中的提示（AGENTS 超限）
 */
export type CompactResult =
  | { ok: true; unloaded: number; estimated: number | null; errors: string[] }
  | { ok: false; message: string }

export type SessionOptions = LoadOptions & {
  /** 宿主标识远程运行，避免可选本地 SDK 在远端启动。 */
  remote?: boolean
  /** 覆盖工具集，测试用。默认只有 bash（第 1 步的边界） */
  tools?: Tool[]
  /** 覆盖发流的方式，测试用。绕开协议层和 HTTP */
  stream?: LoopDeps['stream']
  /** 换掉 fetch，测试用。**保留协议层和重试**，只把网络那一跳换成 fixture 回放 */
  fetchImpl?: typeof fetch
  /** 跳过文件锁，测试用。生产路径必须拿锁 */
  skipLock?: boolean
  /**
   * 不落盘，全程只用内存。**测试用**——绝大多数测试不关心持久化，
   * 让它们各自建临时目录再清理，成本和噪音都不值得
   */
  ephemeral?: boolean
  /**
   * 记忆落盘的根（`<memoryRoot>/.simple-code/memory/`）。缺省 = folderPath。
   * 测试/调试用；生产路径只有任务 session 用过它（v2 拷库时代），task-v3
   * 起任务与对话共用同一个库，不再传
   */
  memoryRoot?: string
  /**
   * 任务会话域（task-v3，docs/proposals/task-v3.md）：同一个库、同一个
   * root（审批/工作区/events 全共享），但 store 以 owner 身份读写——
   * 看得见继承上界以下的对话历史 + 自己的轮，新行分配在预留号段内。
   * 不传 = 对话 session（owner IS NULL，行为与之前零变化）
   */
  task?: import('./store.ts').TaskScope
  /**
   * 权限审批（approval.md §4.1）。宿主注入；不传 = 无审批（工具直接
   * 放行），ephemeral / 单测走这条路
   */
  requestApproval?: LoopDeps['requestApproval']
  /**
   * 每开始一轮（新轮或续接轮）调一次，宿主注入。用途：跨任务的周期检查
   * （自动反思，vscode reflect-auto.ts）。turnsSince(at) = 本库 at（ms）之后
   * 开始的轮数，不分 owner——主任务与其他任务平权。不传 = 不查（CLI、测试）
   */
  onTurnStart?: (turnsSince: (at: number) => number) => void
  /**
   * 索引段刚渲染完成（.simple-code/index.md 此刻已落盘）后调一次，宿主
   * 用来补一次反思门槛检查——bootstrap 与开轮同秒时，onTurnStart 读到的
   * 是「文件还不存在」（dynIndexTokens 返回 0），新建/重建索引的那一轮
   * 必然漏派。不传 = 不调（CLI、测试）
   */
  onIndexRendered?: () => void
}

/**
 * 历史落在 SQLite 里，进程重启能读回来（design.md §13 第 2 步）。
 *
 * 第 1 步这里是内存空壳，换成 SQLite 时**签名一个字没改**——
 * core-modules.md §9 说的「接口按最终形态定」兑现了。
 */
export async function getSession(
  folderPath: string,
  options: SessionOptions = {},
): Promise<Session> {
  // 审批 AST 解析器预热（fire-and-forget）：classify 是同步接口，wasm
  // 只能提前加载；期间审批走正则回退，语义一致只是精度低
  void warmupShellParser()
  let config = await loadConfig(folderPath, options)
  const defaultModel: ModelRef = { provider: config.config.provider, model: config.config.model }
  const fetchScope = {
    folder: folderPath,
    remote: options.remote ?? false,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  }
  modelFetch(config, fetchScope)
  const lock = options.skipLock ? null : await acquireLock(folderPath)
  const store =
    options.ephemeral || options.task === undefined
      ? options.ephemeral
        ? null
        : openStore(options.memoryRoot ?? folderPath)
      : openStore(folderPath, { task: options.task })
  // 估算 → 真实的换算系数（regions.ts usageRatio）：压缩三道额度按它校。
  // 建会话时从 regions.jsonl 本 owner 的最后一行恢复——reload 后第一次
  // 压缩（stale 那趟车，最常见的一次）还没有任何响应，不恢复就退回 1。
  // 之后每次拿到 usage 的请求更新（recordRegions 那一处）。只读一次文件：
  // 它有好几 MB，不能每请求读
  const owner = options.task?.owner ?? null
  let tokenRatio = 1
  if (store) {
    const tail = lastRegionLine(store.root, owner)
    tokenRatio = (tail && usageRatio(regionsEstimate(tail), tail.real)) ?? 1
  }
  // 三个磁盘源段（AGENTS.md 本体 / notes / lessons 索引）只读一次，
  // 之后 buildDeps 复用，reloadSystem 才重读。理由与「故意不热重载」都在
  // systemPrompt 上；建会话超限 → 截断 + 内嵌警告行（agent 可见，会转告
  // 用户）；reloadSystem 的「保旧版」语义见下方——那里的超限是新版本变大，
  // 不是用户初次配置
  //
  // **快照是唯一真相（2026-09-23 拍板，升级 2026-09-21 的选项 A）**：只要
  // 落过快照就沿用，冷重建也不重读。重读会把磁盘上的变化带进 system
  // prompt，而它在请求最前——索引行一变，冷重建一重读就改写前缀，
  // 还轮不到压缩点（2026-09-23 20:40/20:55 两次「system 变了」就是
  // 事件索引行变动引发的，27 字符实测废掉 77k token 的前缀缓存，
  // note system-prompt-refresh-paths；事件索引 2026-12-04 已停更）。
  // 刷新只剩一条路：
  // reloadSystem（卸载触发点，缓存横竖要破的时刻，见 run.ts）。代价：
  // AGENTS.md / notes / lessons 的磁盘改动要等到下一个压缩点才
  // 被模型看到——AGENTS.md 热重载本来就是被否掉过的提案，这里不是在
  // 偷偷把它做回来
  const snap = store?.readPromptSnapshot() ?? null
  // 用户级约定文件与全局 settings.json 同目录（~/.simple-code/）：测试传
  // 临时 globalPath 时自然隔离，不会读到真机的
  // 临时 globalPath 时自然隔离，不会读到真机的。两条路径撞上（把
  // ~/.simple-code 当项目打开）只算项目级，不叠两遍
  const projectAgentsPath = join(folderPath, 'AGENTS.md')
  const userAgentsPath = join(dirname(options.globalPath ?? GLOBAL_CONFIG_PATH), 'AGENTS.md')
  const readUserAgents = () =>
    userAgentsPath === projectAgentsPath ? Promise.resolve(null) : readAgentsFile(userAgentsPath)
  let agents: string | null
  let userAgents: string | null
  let notes: string | null
  let lessons: string | null
  if (snap) {
    agents = snap.agents
    userAgents = snap.userAgents
    notes = snap.notes
    lessons = snap.lessons
  } else {
    const [agentsText, userText] = await Promise.all([
      readAgentsFile(projectAgentsPath),
      readUserAgents(),
    ])
    agents =
      agentsText === null
        ? null
        : clampAgents(agentsText, 'AGENTS.md', config.config.memory.agentsMaxTokens)
    userAgents =
      userText === null
        ? null
        : clampAgents(userText, '~/.simple-code/AGENTS.md', config.config.memory.agentsMaxTokens)
    notes = readNotesIndex(folderPath)
    lessons = null // 新快照的四类型均在 notes；旧 lessons 字段仅供热恢复旧快照。
    store?.writePromptSnapshot({ agents, userAgents, notes, lessons })
    // 冷建即首次渲染（readNotesIndex → ensureDynIndex 刚落盘 index.md），
    // 此刻文件已在场——正是 onTurnStart 在同秒读不到的那个时刻
    options.onIndexRendered?.()
  }

  // 精简上下文（summaryInContext=false）：动态记忆索引属于常驻区，但精简
  // 模式不把它拼进 system prompt——只保留内建段与 AGENTS.md。快照照旧保存
  // notes/lessons，关掉精简后下一轮立即恢复（setSummaryInContext 重建 deps）。
  const leanMode = (): boolean => config.config.memory.summaryInContext === false

  // 重启后接着上次的历史往下走。这是第 2 步的全部目的
  const messages: Message[] = store?.load() ?? []
  // 最近一次 UI 基线已展示的原文：历史分页跳过它们，避免同一工具出现在两处。
  let historyRestoredIds: number[] = []
  /** 上一次 send 用的模型（`provider/name`）。只给无库会话判签名归属用 */
  let lastSendModel: string | null = null
  const tasks: Task[] = []
  // 插话软中断的当前持有者：轮内才有值。**先换新再 fire**——fire 只该命中
  // 当时正在执行的那个工具，批次里后续的、以及 fire 之后才开始的工具都要
  // 拿到没打过的新信号（AbortSignal 一旦 aborted，新挂的监听立即触发）
  let interject: { current: AbortController } | null = null
  const bg = new BgRegistry()
  const tools = options.tools ?? [
    createBashTool(config.config.bash, options.env ?? process.env),
    createViewImageTool(),
  ]

  /** null = 没盖，用 config.request 里算好的那个（见 setEffort） */
  let effortOverride: Effort | null = null
  /** 当前选中的参数预设名（undefined = 模型本体，界面上叫「默认」）。
   * 与 effortOverride 并列存在会话里：配置本身不记「现在选的是哪个」，
   * 那是运行时状态不是文件形状 */
  let currentPreset: string | undefined
  /** AGENTS.md 本体建会话读一次（可能已截断），之后只有 reloadSystem 重读；
   * 用户级同款 */
  let agentsMutable: string | null = agents
  let userAgentsMutable: string | null = userAgents
  /** 个人助手角色段：不进快照的确定性计算（assistant.ts 文件头），同款只在
   * 建会话与 reloadSystem 算——用户改了 assistant 配置要等下一个压缩点生效 */
  let assistantRoleMutable = assistantRoleFor(
    folderPath,
    dirname(options.globalPath ?? GLOBAL_CONFIG_PATH),
  )
  /**
   * visionRelay 转述缓存（图 data → 成品文本）。session 级：ctx 每次 send
   * 新建，挂 ctx 上每条消息都要把历史图重述一遍。run.ts 的
   * relayPendingImages 只填不建——见 LoopContext.relayCache 的注释；
   * 这层随本对象重建清零，跨重建的持久命中在盘上层（loop/relay-cache.ts）。
   * 换 visionModel 配置不失效（键只有 data）——重配副模型是编辑 settings
   * 的罕见操作，沿用旧转述的偏差小到不值得为此多一层键
   */
  const relayCache = new Map<string, string>()

  // 前缀不变式守卫（loop/prefix-guard.ts）：session 级一份，跨 send 与
  // setModel 存活（buildDeps 每轮重建，守卫不能跟着重建——那样基线每轮归零）。
  // 基线落库跨 reload；违规现场落 memory/prefix-breaks/，人能直接打开看
  const prefixGuard =
    store === null
      ? null
      : createPrefixGuard({
          baseline: {
            read: () => {
              const raw = store.readPrefixBaseline()
              return raw === null ? null : (JSON.parse(raw) as PrefixFingerprint)
            },
            write: (fp) => store.writePrefixBaseline(JSON.stringify(fp)),
          },
          // 放行票落库：手动压缩在空闲时放行，下一次请求可能在 reload 之后
          ticket: { set: () => store.setRewriteTicket(), take: () => store.takeRewriteTicket() },
          // 上一次请求原文：每 owner 一个文件静默覆盖。违规落现场时它就是
          // prev 的来源——没有它，会话重建后的现场只剩 prev: null
          prev: {
            read: () => {
              try {
                return JSON.parse(
                  readFileSync(
                    join(
                      store.root,
                      MEMORY_RELATIVE,
                      'last-requests',
                      `${options.task?.owner ?? 'main'}.json`,
                    ),
                    'utf8',
                  ),
                ) as Request
              } catch {
                return null
              }
            },
            write: (request) => {
              try {
                const dir = join(store.root, MEMORY_RELATIVE, 'last-requests')
                mkdirSync(dir, { recursive: true })
                writeFileSync(
                  join(dir, `${options.task?.owner ?? 'main'}.json`),
                  JSON.stringify(request),
                )
              } catch {
                // 落不了就不落：指纹基线还在，现场里 prev 退回 null
              }
            },
          },
          // 升级后内建段/工具描述变了是正常的，不报（2026-10-24）
          version: SC_VERSION,
          dump: ({ break: found, prev, next }) => {
            // dump 先写、日志后发：logRun 带上 dumpPath，排查时从日志直通现场
            // 文件，不用再翻代码找目录（2026-10-15 巡检踩过）。写失败照样记日志
            let dumpPath: string | null = null
            try {
              const dir = join(store.root, MEMORY_RELATIVE, 'prefix-breaks')
              mkdirSync(dir, { recursive: true })
              const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
              const around = (req: Request | null) =>
                req === null
                  ? null
                  : req.messages.slice(Math.max(0, found.index - 1), found.index + 2)
              writeFileSync(
                file,
                JSON.stringify(
                  {
                    说明: '前缀在非压缩点被改写。看 break 定位第一处不同，prevAround/nextAround 是那一处前后各一条；prev/next 是完整请求（prev 取自 last-requests/ 的落盘原文，为 null = 那份没落成）',
                    break: found,
                    owner: options.task?.owner ?? null,
                    prevAround: around(prev),
                    nextAround: around(next),
                    prev,
                    next,
                  },
                  null,
                  2,
                ),
              )
              dumpPath = file
            } catch {
              // 落不了就不落：日志照样发，dumpPath 记 null
            }
            logRun({
              ev: 'prefix_break',
              folder: folderPath,
              owner: options.task?.owner ?? null,
              ...found,
              dumpPath,
            })
            return dumpPath
          },
        })

  const buildDeps = (): LoopDeps => {
    // 视觉转述按**当前** config 现算，不能提到外面算一次死：setModel 换到
    // 视觉模型后 relay 得撤销（否则有眼睛的模型还在收转述文本），换回无
    // 视觉模型又要出现。门控在 makeVisionRelay 里（caps.images=true 或
    // 没配 visionModel → undefined）
    const visionRelay = makeVisionRelay(config, folderPath)
    // 预算基线记的是**这份 deps 发请求用的模型**：setModel 会重建 deps，跑到
    // 一半的 loop 手里还是旧 deps——在这里定死，不在回调里现读 config
    const baselineModel = modelId(config)
    const deps: LoopDeps = {
      stream: options.stream ?? httpStream(config, modelFetch(config, fetchScope), folderPath),
      tools: new Map(tools.map((t) => [t.name, t])),
      root: folderPath,
      memoryRoot: options.memoryRoot ?? folderPath,
      owner: options.task?.owner ?? '',
      ...(store ? { takeTaskResults: () => store.takeTaskResults() } : {}),
      // 配置键 = 当前模型配置（system prompt 里写着模型名与窗口，settings 改了
      // 它就变——那是用户的选择，不是违规）。每次 check 现读，跟得上 setModel。
      // 精简开关同性质（2026-11-03）：切换那轮装配从「存根在场」变「过滤
      // +提示行」，前缀必变——拼进 configKey 走 params 通道跳过比对，
      // reload 后 baseline 持久化也带 params，同样认
      ...(prefixGuard
        ? {
            prefixGuard: {
              allowRewrite: () => prefixGuard.allowRewrite(),
              check: (r: Request) =>
                prefixGuard.check(
                  r,
                  JSON.stringify(config.model) +
                    (config.config.memory?.summaryInContext === false ? '|lean' : ''),
                ),
            },
          }
        : {}),
      caps: config.model.capabilities,
      now: () => Date.now(),
      // 发请求前落盘（LoopDeps.checkpoint）。与内存历史末尾同一条 = 上次存
      // 后没新消息（首个请求：send 刚存过用户消息），跳过——save 是全量替换
      ...(store
        ? {
            checkpoint: (current: Message[]) => {
              if (current.length === messages.length && current.at(-1) === messages.at(-1)) return
              messages.splice(0, messages.length, ...current)
              store.save(messages)
            },
            // 跨 turn 的预算基线：ctx 每轮重建，lastUsage 不落库就丢，
            // 新轮首请求退化成全量估算误触发 budget（2026-11-20 实测）
            saveUsageBaseline: (usage: Usage, anchor: string) =>
              store.writeUsageBaseline(usage, anchor, baselineModel),
          }
        : {}),
      requestApproval: options.requestApproval,
      request: {
        ...config.request,
        // 覆盖压在 config 算出来的值上面。展开在后面，顺序不能反
        ...(effortOverride === null ? {} : { effort: effortOverride }),
        model: config.config.model,
        // 稳定客户端标识：同项目跨重启不变（路径哈希）。必须是官方客户端的
        // 三件套形状 {device_id, account_uuid, session_id}——2026-09-28
        // 探针实锤（cache-probe9/10，Q/R/T 臂）：网关只对带 device_id 的
        // user_id 走按内容匹配的前缀缓存（挪标记位置、3 秒间隔、流式
        // 全命中）；单键 session_id 落进只认断点精确位置的模式（0/8），
        // 标记每轮前移就永远 miss。folderPath 为空的临时会话不发
        ...(folderPath
          ? {
              userId: JSON.stringify({
                device_id: createHash('sha256').update(folderPath).digest('hex'),
                account_uuid: '',
                session_id: uuidFromHash(folderPath),
              }),
              // OpenAI Responses 用；和 session_id 同值，同项目跨重启不变
              cacheKey: uuidFromHash(folderPath),
            }
          : {}),
        // 状态行跟着 deps 每轮现算：setModel 之后下一轮 system 自动带上新
        // 模型的能力（方案 A——模型切换是静默操作，agent 得能低头看到现状）
        system: systemPrompt(
          folderPath,
          agentsMutable,
          userAgentsMutable,
          leanMode() ? null : notes,
          leanMode() ? null : lessons,
          assistantRoleMutable,
          options.env ?? process.env,
          {
            provider: config.config.provider,
            name: config.config.model,
            contextWindow: config.model.contextWindow,
            images: config.model.capabilities.images,
          },
          visionRelay !== undefined,
          new Date().toLocaleDateString('sv-SE'),
          leanMode(),
        ),
        tools: tools.map((t) => t.definition),
      },
      maxIterations: config.config.loop.maxIterations,
      bg,
      ...(visionRelay ? { visionRelay } : {}),
      ...(store
        ? {
            rawSink: (id: string) => store.rawSink(id),
            // 没有 store 就没有 memory：卸载的前提是原文能留在磁盘上，
            // 否则「卸载」就成了单纯的丢数据（design.md §9.3）
            memory: {
              contextWindow: config.model.contextWindow,
              targetRatio: config.config.memory.unloadTargetRatio,
              cacheTtlMs: config.model.cacheTtlMs,
              now: () => Date.now(),
              lastResponseAt: () => lastResponseAt,
              markResponded: () => {
                lastResponseAt = Date.now()
              },
              floorTokens: config.config.memory.floorTokens,
              tokenRatio: () => tokenRatio,
              safetyMargin: config.config.memory.reservedTokens,
              // 命令首行上限用 clipCommandChars，不用 keepHeadChars——后者只管
              // 本地 L0 的描述截断（headOf）。输出整块清空（2026-12-12 拍板），
              // 没有留多少的旋钮
              keepHeadChars: config.config.memory.clipCommandChars,
              clipThresholdChars: config.config.memory.clipThresholdChars,
              remap: (origin) => store.remapMessages(origin),
              unload: (indices: number[]) => store.unload(indices),
              markCold: (stepIds: number[]) => store.markCold(stepIds),
              markStubs: (stubs: Message[]) => store.markStubs(stubs),
              activateSummary: (stepId) => store.activateSummary(stepId),
              summaries: () => store.summaries(),
              summariesLite: () => store.summariesLite(),
              inContextSummaries: () => store.inContextSummaries(),
              leafBodies: (rows) => store.leafBodies(rows),
              hotLeaves: config.config.memory.hotLeaves,
              hotTokens: config.config.memory.hotTokens,
              summaryInContext: () => config.config.memory.summaryInContext,
              unloadedSteps: () => store.unloadedSteps(),
              consumeMergePending: () => store.consumeMergePending(),
              pullPending: () => store.pullPending(),
              pullSegments: () => store.pullSegments(),
              withTurns: (msgs: Message[]) => store.withTurns(msgs),
              // mode!==on 一律不渲染：shadow 的「算+落库不渲染」是选择器时代
              // 语义，54d4bb5 后 touch 只认 on，shadow 行为同 off；cues/async_cues
              // 只剩历史行，现行写入是 touch_cues
              cues: () => (config.config.recall.mode === 'on' ? store.cues() : new Map()),
              asyncCues: () => (config.config.recall.mode === 'on' ? store.asyncCues() : new Map()),
              offerAsyncCue: (anchor) => {
                // 已在场的不再注入：锚点还在场的上次注入、在场 bash 已 read 过的
                // ——正文/提醒行就在上下文里，再来一次是重复（selector 只看得到
                // 最新交互，不知道上下文里有什么）。skipped 留给一周评估算重复率
                const floor = store.liveStepFloor()
                const seen = new Set([
                  ...(floor === null ? [] : store.asyncCuedNamesSince(floor)),
                  ...readInContext(messages, folderPath),
                ])
                offerTouch(store, anchor, seen)
              },
              recordRegions: (sizes, budget, real) => {
                store.recordRegions(sizes, budget, real)
                tokenRatio = usageRatio(regionsEstimate(sizes), real) ?? tokenRatio
              },
              pruneMessages: (indices) => store.pruneMessages(indices),
              applyMerges: () => store.applyMerges(),
              handoff: () => store.handoff(),
              saveHandoff: (h) => store.saveHandoff(h),
              clearHandoff: () => store.clearHandoff(),
            },
            mergeAfterCompact: async () => {
              if (summarizing) await summarizing
              try {
                await mergeWhileDue(store, config, options.fetchImpl, {
                  folder: folderPath,
                  owner,
                  ratio: tokenRatio,
                })
              } catch {
                // 合并失败（如模型不通）不影响手动压缩本身完成，下次空闲重试
              }
            },
          }
        : {}),
    }
    // **只会在卸载触发点被调用**（run.ts unloadIfNeeded 的注释写了契约）。
    // 这里改动的是 deps.request.system——deps 整体仍是「setModel 才重建」，
    // 只有 system 这一个字段在压缩点上被原地换新。重读后顺手更新闭包变量，
    // setModel 重建 deps 时拼出来的就是已刷新的版本，不会闪回旧文
    deps.reloadSystem = async () => {
      let noteError: string | undefined
      let freshNotes = notes
      try {
        freshNotes = readNotesIndex(folderPath)
      } catch (error) {
        noteError = `${error instanceof Error ? error.message : error} 本次 note 刷新保留旧快照。`
      }
      // 降级保留旧快照（上面的 catch）也算渲染过一次，照样补查
      options.onIndexRendered?.()
      const [freshAgents, freshUser] = await Promise.all([
        readAgentsFile(projectAgentsPath),
        readUserAgents(),
      ])
      // AGENTS.md 新版超限 → 保旧版不换 + 报给 run 侧发提示。缩小/删除/
      // 改名都照常生效——「停止」只拦「变大到超限」，死保旧版仅此一种触发。
      // 用户级与项目级各算各的额度、各自保旧。
      const maxTokens = config.config.memory.agentsMaxTokens
      const over = (text: string | null) => text !== null && estimateTextTokens(text) > maxTokens
      const overLimit = [
        ...(over(freshUser) ? [userAgentsPath] : []),
        ...(over(freshAgents) ? ['AGENTS.md'] : []),
      ]
      if (!over(freshAgents))
        agentsMutable =
          freshAgents === null ? null : clampAgents(freshAgents, 'AGENTS.md', maxTokens)
      if (!over(freshUser))
        userAgentsMutable =
          freshUser === null ? null : clampAgents(freshUser, '~/.simple-code/AGENTS.md', maxTokens)
      notes = freshNotes
      assistantRoleMutable = assistantRoleFor(
        folderPath,
        dirname(options.globalPath ?? GLOBAL_CONFIG_PATH),
      )
      if (!noteError) lessons = null
      // 快照回写：让「缓存还热的重建」沿用到的正是此刻生效的这几段。
      // agentsMutable 而非 freshAgents——超限保旧版时生效的是旧版
      store?.writePromptSnapshot({
        agents: agentsMutable,
        userAgents: userAgentsMutable,
        notes,
        lessons,
      })
      deps.request.system = systemPrompt(
        folderPath,
        agentsMutable,
        userAgentsMutable,
        leanMode() ? null : notes,
        leanMode() ? null : lessons,
        assistantRoleMutable,
        options.env ?? process.env,
        {
          provider: config.config.provider,
          name: config.config.model,
          contextWindow: config.model.contextWindow,
          images: config.model.capabilities.images,
        },
        visionRelay !== undefined,
        new Date().toLocaleDateString('sv-SE'),
        leanMode(),
      )
      return {
        ...(overLimit.length ? { agentsOverLimit: { files: overLimit, maxTokens } } : {}),
        ...(noteError ? { noteError } : {}),
      }
    }
    // 存根段水位检查的「催摘要」：summarizeIdle 自带并发闸（同时最多一个、
    // 正在跑的不打断），这里只管点火不管等——水位检查是同步路径，不能挂
    deps.kickSummary = () => void kickSummary()
    return deps
  }

  /**
   * **每轮 send 现取，不是建会话时定死。** `setModel` 换掉它之后，正在跑的
   * 那一轮仍然用旧的（它在 send 时就把引用抓走了），下一轮才换。
   * 这里是白捡的：ctx 抓引用本来就是这个行为，不用额外写「切换要排队」
   */
  let deps = buildDeps()

  let running: AbortController | null = null
  /** 手动压缩进行中（compactNow）。与 running 分开：它不是一轮，UI 不该显示「运行中」 */
  let compacting = false
  /** 压缩结束信号：压缩中来的 send 等它再走正常入口（发了就排队，压完开跑） */
  let compactDone: Promise<void> | null = null
  let releaseCompact: (() => void) | null = null
  /** 等压缩的 send 的世代号：interrupt 取消时 ++，醒来看见变了就不发 */
  let waitEpoch = 0
  /**
   * 正在跑的后台摘要。**非 null 就是闸落下**——同一时刻最多一个（§9.7）。
   *
   * 不是 AbortController 而是 promise：摘要**不因用户输入而中断**，只是不开
   * 新的。用户连续问短问题时若每条都半路被杀，会永远生成不出一条摘要——
   * 而那恰好是上下文涨得最快、最需要摘要的时候。
   */
  let summarizing: Promise<void> | null = null
  /**
   * 正在跑的那个 turn 的 id。它只摘中间攒满的段，开头那段（含提问）和末尾
   * 还在长的那截等它结束（turns.ts takeOpenTurnSegment）。
   *
   * 只排除最后一个 step 是不够的：摘要每个 step 跑完都被踢一脚，那时「除最后
   * 一个之外」只剩刚跑完的那一个，于是一个 turn 出一条摘要变成出九条
   * （真机验证 2026-09-03，covers 1-1 / 2-2 / 3-3）。
   *
   * loop 结束时清回 null，空闲摘要才够得着最新那一轮——那正是最该摘的一轮。
   */
  let activeTurn: number | null = null

  /**
   * 上次模型响应结束的时刻（提案 §12 缓存过期判断的计时起点）。
   *
   * **必须是跨 send 存活的闭包变量**，不能放 LoopContext——那个每次 send
   * 都新建，「用户隔夜回来发第一条消息」恰恰发生在两次 send 之间，放 ctx
   * 里的话主场景永远读到 null。
   *
   * 重启由 store.lastRespondedAt 恢复最近 assistant 的落盘/轮完成时刻，
   * 不能拿未完成轮的开始时间当最近响应。后续 markResponded 接管计时。
   */
  let lastResponseAt: number | null = store?.lastRespondedAt() ?? null

  /**
   * 后台摘要的唯一入口，两个触发点共用：空闲定时器（`watchIdle`）和每个
   * step 跑完（`persist`）。
   *
   * **闸只剩两条**：① 已经有一个在跑 ② 没有 store（ephemeral 没地方写）。
   * 原来还有第三条「loop 正在跑就不开」，**在此处被推翻**——见 design.md
   * §9.7 修正二。规则 1（同时最多一个）保留，成本仍然封顶。
   */
  const kickSummary = (): Promise<void> => {
    if (!store) return Promise.resolve()
    // 闸内返回**在途那一次**，不是立即 resolve 的空 promise：await 的调用方
    // （summarizeIdle 的「摘一次」、任务关闭的排空循环）
    // 要的是「等这一轮摘完」。原来直接放行，关闭循环撞上在途摘要时 500 次
    // 迭代在微任务里转完、带着欠账去 finalizeTask；测试里的 tick 同理空转
    // （2026-09-29 L0 路径多一次 await 就把 merge-e2e 的节奏打乱，才暴露）
    if (summarizing) return summarizing

    // 进展快照：本次真产出了摘要（L0 或合并）才接着踢下一次，把积压的债
    // 连续还完；没进展（无候选 / LLM 失败）就停，等下一个触发点。
    //
    // 原来这里的 finally 跑 drainStubWater——① 在后台让摘要进场，改写前缀
    // 中段（违反前缀不变式，进场只许在压缩点）；② 它的「水位仍超线就催
    // 一把」不看进展，任务视角「滞留超线但无可摘、无可顶」时 kick → 秒返回
    // → drain → kick 全在微任务里空转，事件循环饿死（2026-09-23 真机：扩展
    // 宿主 CPU 100%、所有面板无响应）。两件事一起删：进场挪到压缩点，
    // 这里只留有进展才续的链
    const newestSummary = (): number => store.newestSummaryId()
    const before = newestSummary()
    // folderPath=项目根（2026-09-23 拍板，原为事件归档根，归档 2026-12-04
    // 停用后仍要传）：分身 session 的 store 指向任务目录（memoryRoot），
    // 但主干维护按项目记——mergeWhileDue 的 runlog 归属与 maintainTrunk
    // 的并发闸都该同项目只一份
    const task = summarizeOnce(store, config, options.fetchImpl, activeTurn, folderPath, {
      owner,
      ratio: tokenRatio,
    }).finally(() => {
      summarizing = null
      // try/catch 挡 close 竞态：close 不等摘要跑完，迟到的 finally 撞上
      // closed db（node:sqlite ERR_INVALID_STATE）。丢掉即可，下次触发再续
      let progressed = false
      try {
        progressed = newestSummary() > before
      } catch {
        /* store 已关 */
      }
      // setTimeout 而不是直接调：即便判据哪天失灵，续链也走宏任务，饿不死
      // 事件循环
      // 事件循环（store 在这一拍之间被关掉的话，kick 的第一次读库会抛——
      // 续链是顺手的，吞掉）
      // 续链是**自动**行为，受自动摘要总开关管（与 persist 的触发点同口径）；
      // 关掉时 summarizeIdle() 就是字面意思的「摘一次」
      if (progressed && config.config.memory.idleSummarizeDelayMs > 0)
        setTimeout(() => {
          try {
            void kickSummary()
          } catch {
            /* store 已关 */
          }
        }, 0)
    })
    summarizing = task
    return task
  }

  type CueAnchor = { turnId: number; stepId: number; after: number }

  /**
   * 动作联想（touch-cue.ts，recall 瘦身后唯一的被动注入通道）：刚执行完的
   * 命令碰到 description 点名的文件/程序，每个工具步都可以提。任务也提、
   * 只 recall.mode=on；仓库文件表与条目每轮建一次
   */
  let touchContext: { turn: number; ctx: ReturnType<typeof loadTouchContext> } | null = null
  function offerTouch(store: Store, anchor: CueAnchor, seen: ReadonlySet<string>): void {
    if (config.config.recall.mode !== 'on') return
    const commands = stepCommands(messages)
    if (commands.length === 0) return
    if (touchContext?.turn !== anchor.turnId)
      touchContext = { turn: anchor.turnId, ctx: loadTouchContext(folderPath) }
    const hits = matchTouch(commands, touchContext.ctx.entries, touchContext.ctx.repo, seen)
    if (hits.length === 0) return
    const names = hits.map((h) => `${h.c.kind}:${h.c.name}`)
    store.saveTouchCue({
      stepId: anchor.stepId,
      after: anchor.after,
      lines: renderTouch(hits),
      names,
    })
    logRun({
      ev: 'recall_touch',
      folder: folderPath,
      turn: anchor.turnId,
      step: anchor.stepId,
      names,
      via: hits.map((h) => h.via),
    })
  }

  // 主任务面板（fold 与冷启动）走窗口版省冷读，任务视图走全量。两版共用
  // 一个实现。窗口按 stepId 集合截（不能按「是否被恢复」判：窗口内最新
  // 消息本来就没有 unloaded 原文，不恢复也是全文）；碰到被在场摘要遮住的
  // step 就停（recentVisibleWindow）
  const historyRowsImpl = (recentSteps: number | undefined) => {
    if (!store)
      return {
        rows: messages.map((m) => ({
          ...m,
          turnId: 0,
          meta: null,
          elapsedMs: null,
          finishedAt: null,
          usage: null,
        })),
        floor: null,
      }
    const all = store.withTurns(messages)
    const live =
      recentSteps === undefined
        ? all
        : recentVisibleWindow(all, store.inContextSummaries(), recentSteps)
    const restored = store.historyOriginals(live, recentSteps)
    historyRestoredIds = restored.restoredIds
    const kept = restored.rows
    const infos = store.turnsInfo(kept.map((l) => l.turnId))
    const rows = kept.map(({ message, turnId }) => {
      const info = infos.get(turnId)
      return {
        ...message,
        turnId,
        meta: info?.meta ?? null,
        elapsedMs: info?.elapsedMs ?? null,
        finishedAt: info?.finishedAt ?? null,
        usage: info?.usage ?? null,
      }
    })
    const first = recentSteps === undefined ? undefined : kept[0]
    // 起点是 step id（historyPage 的游标语义），不是行 id：live 行每次落盘都换 id
    return { rows, floor: first === undefined ? null : first.stepId }
  }

  const sessionApi: Session = {
    root: folderPath,
    owner: options.task?.owner ?? null,
    memoryRoot: options.memoryRoot ?? folderPath,
    // getter 而不是固定值：setModel 之后 config 整个换了一份，
    // 拿旧引用的调用方会读到换之前的 baseUrl / contextWindow
    get config() {
      return config
    },
    defaultModel,
    messages: () => messages,
    lastTurnError: () => store?.lastTurnError() ?? null,
    lastResponseAt: () => lastResponseAt,

    historyRows: () => historyRowsImpl(undefined).rows,
    historyRowsWindowed: (recentSteps: number) => historyRowsImpl(recentSteps),
    historyPage: async (cursor, limit, options) => {
      if (!store) return { rows: [], next: null } // ephemeral 会话没有历史
      const page = store.historyPage(cursor, limit, historyRestoredIds, options?.live ?? false)
      return { ...page, rows: await toHydrateRows(page.rows) }
    },
    isRunning: () => running !== null,
    takeTaskResults: () => {
      // 压缩中也算忙：compact 收尾会整份写回 messages，插进来的会被覆盖
      if (!store || running !== null || compacting || !canAppendUser(messages)) return 0
      // 上一轮把段写满（SegmentFullError）后到下一轮开头换段之前，开不了新
      // step：先取后开会把回调标成已取、却写不进上下文（2026-10-31）。留在
      // 信箱里，下一次 send 开新轮换段后由 send 入口取
      if (!store.hasStepRoom()) return 0
      const texts = store.takeTaskResults()
      if (texts.length === 0) return 0
      // 单独成一个 step（挂在上一轮下）：不并进上一轮最后那个已可能摘过的 step
      store.beginStep()
      for (const text of texts) messages.push({ role: 'user', parts: [{ type: 'text', text }] })
      store.save(messages)
      return texts.length
    },
    interrupt: (source) => {
      // 压缩中（没有 running 可中断）：取消那几条等压缩结束才开跑的 send
      if (compacting) waitEpoch++
      // 已 abort 的不再记：abort 同步、running 置空要等 loop 收尾，
      // dispose 紧跟 close 会记两行
      if (!running || running.signal.aborted) return
      logRun({
        ev: 'interrupt',
        folder: folderPath,
        owner: options.task?.owner ?? null,
        source: source ?? 'unknown',
      })
      running.abort()
    },
    terminateBg: (pgid) => bg.terminate(pgid),
    bgSnapshot: () => bg.snapshot(),

    setModel: (choice) => {
      // 同模型只换预设（t885）：**不清 effort、不剥签名**——档位含义由模型
      // 决定，模型没变含义就没变；reasoning 签名同理，换的是线路不是模型。
      // 这正是「预设」相对于「同模型配两条 model 条目」的价值所在：后者走
      // 的是换模型语义，白清一次档位、白改一次历史
      const sameModel =
        choice.provider === config.config.provider && choice.model === config.config.model
      if (sameModel && choice.preset === currentPreset) return
      // 先解析再改状态：模型名/预设名写错时抛异常，会话保持原样可用
      const next = selectModel(config, choice, options.env ?? process.env)
      modelFetch(next, fetchScope)
      // 切换告知不在这里落（send 比对 lastTurnModel，见那里）。日志照记：
      // 排查「哪轮起换的模型」按分钟对齐 runlog 用。reload 后宿主的恢复
      // 选择也走这里，日志会多一条——那条不代表真切换
      logRun({
        ev: 'model_switch',
        folder: folderPath,
        owner,
        from: sameModel ? null : modelId(config),
        to: modelId(next),
      })
      config = next
      currentPreset = choice.preset
      if (!sameModel) effortOverride = null
      deps = buildDeps()
      // 签名不在这里剥——挪到 send（见 dropForeignSignatures）。在这里剥
      // 的话，重建会话时的「恢复上次选择」（配置默认 → 上次模型）也算换模型，
      // 每次 reload/切目录都把历史签名剥一遍：前缀在非压缩点被改写，
      // 2026-09-23 前缀守卫当场抓到（messages 第 91 条起不同）
      return
    },
    setEffort: (effort) => {
      effortOverride = effort
      deps = buildDeps()
    },
    setSummaryInContext: (value) => {
      config.config.memory.summaryInContext = value
      deps = buildDeps()
    },

    effortState: () => ({
      effort: effortOverride ?? config.request.effort,
      overridden: effortOverride !== null,
    }),

    // 可选列表跟着**当前模型**走：换模型后旧模型的预设名不再有效（t885
    // 拍板 A：清空回默认），UI 拿这个列表重画即可，不用自己翻配置
    presetState: () => ({
      current: currentPreset,
      available: Object.keys(config.model.presets),
    }),

    summarizeIdle: () => kickSummary(),

    // 债与摘要器同一判据（见 Session 接口注释）。activeTurn 用闭包里的
    // 那个：关停竞态下摘要器跳过在跑的轮，债也跳过——两处永远同一个口径
    summaryDebt: () =>
      store !== null &&
      store.nextSegmentToSummarize(
        config.config.memory.segmentTokens,
        activeTurn,
        config.config.memory.turnBatchTokens,
      ) !== null,

    seal: () => store?.seal(),

    consolidateForClose: async () => {
      if (!store || !owner) return 0
      if (summarizing) await summarizing
      return consolidateSegmentsForClose(store, config, options.fetchImpl, folderPath, owner)
    },

    compactNow: async () => {
      if (running) return { ok: false, message: '正在运行，停止后才能压缩' }
      if (compacting) return { ok: false, message: '已经在压缩了' }
      if (!store) return { ok: false, message: '这个会话不落盘，没有可压缩的内容' }
      compacting = true
      compactDone = new Promise<void>((resolve) => {
        releaseCompact = () => resolve()
      })
      const usageBaseline = store.readUsageBaseline(modelId(config))
      const ctx: LoopContext = {
        messages,
        tasks,
        deps,
        signal: new AbortController().signal,
        relayCache,
        ...(usageBaseline
          ? { lastUsage: usageBaseline.usage, usageAnchor: usageBaseline.anchor }
          : {}),
      }
      let unloaded = 0
      let estimated: number | null = null
      const errors: string[] = []
      try {
        for await (const ev of compactIdle(ctx)) {
          if (ev.type === 'unloaded') {
            unloaded += ev.count
            estimated = ev.estimated
          } else if (ev.type === 'error') errors.push(ev.message)
        }
        logRun({ ev: 'compact_manual', folder: folderPath, owner, unloaded, estimated })
        return { ok: true, unloaded, estimated, errors }
      } catch (error) {
        logRun({ ev: 'compact_manual', folder: folderPath, owner, error: String(error) })
        return { ok: false, message: `压缩失败：${String(error)}` }
      } finally {
        // 同 send 的 persist：卸载已在库里标了 unloaded，内存历史不写回的话
        // 两边对不上。失败中途也要写——改了一半的状态照实落盘
        messages.splice(0, messages.length, ...ctx.messages)
        try {
          store.save(messages)
        } catch {
          /* store 已关（压缩途中 close） */
        }
        compacting = false
        releaseCompact?.()
        releaseCompact = null
        compactDone = null
      }
    },

    close: async (source?: string) => {
      // 谁、何时关的库（2026-09-30 补观测）：exthost 里 `database is not open`
      // 查到最后卡在 runlog 没有关闭记录；summarizing = 关的那刻摘要还在跑
      logRun({
        ev: 'session_close',
        folder: folderPath,
        owner: options.task?.owner ?? null,
        summarizing: summarizing !== null,
        source,
      })
      // 压缩中还有 send 在等 compactDone：关库后不能再让它醒来开轮
      if (compacting) waitEpoch++
      if (running && !running.signal.aborted) {
        logRun({
          ev: 'interrupt',
          folder: folderPath,
          owner: options.task?.owner ?? null,
          source: 'close',
        })
        running.abort()
      }
      // **不等摘要跑完。** 等的话用户按了 /exit 还得干等几秒。中途丢下的
      // generating 行由下次启动的 resetStaleGenerating 兜住（§9.7）
      store?.close()
      await lock?.release()
    },

    send: (text, images) => {
      // 门控在入口，不在 loop：排队的图也要拦（§726——images 配错发出去是
      // 400 + 消息留在 context 里污染后续每轮，必须本地判断；effort 类不配错的
      // 才轮到 API 说话）。UI 侧有同款前置拦截，这里是第二道防线，CLI/测试
      // 直连 core 时靠它
      // 有 visionRelay 兜底时放行（非视觉模型下贴图走转述，与 view_image 同
      // 口径）。visionRelay 的存在性门控就是「config.vision 非空且当前模型
      // 无视觉」（makeVisionRelay），这里同款条件；只有既不支持图又没配
      // visionModel 才硬拒——那时图发出去就是 400 且消息留在 context 里
      // 污染后续每轮，没有第二条路
      if (
        images !== undefined &&
        images.length > 0 &&
        !config.model.capabilities.images &&
        config.vision === null
      ) {
        throw new Error('当前模型未开启图片支持（settings.json 里该模型的 capabilities.images）')
      }
      if (running) {
        // 已经在跑了。入队而不是新起一个 loop——两个 loop 同时改一份历史，
        // 谁也不会报错，只是历史乱掉
        tasks.push({ type: 'newInput', text, ...(images ? { images } : {}) })
        // 排队插话的痛点：消息要等 runLoop 下一个迭代顶才投递，而迭代顶
        // 在**整个工具批次**跑完之后——一条 11 分钟的 bash 会把问题扣住
        // 11 分钟。fire 软中断让执行中的 bash 立刻转后台（不杀），控制权
        // 还给循环，问题先进上下文（2026-09-21；详见 ToolContext.interjectSignal）
        if (interject) {
          const fired = interject.current
          interject.current = new AbortController()
          fired.abort()
        }
        return empty()
      }
      // 轮身份快照：页脚按轮显示「这句是谁说的」，不随后续切换漂移
      // elapsed 的起点也在这里记——页脚耗时落盘（用户拍板：历史事实不可变）
      const turnStartedAt = Date.now()
      // 真发给另一个模型之前才剥别家的签名。此刻内存历史 = 上轮末 save 的
      // 库内 live，下标与 liveTurnModels 对齐
      // 无库（ephemeral）时没有轮归属可查：整段历史都算上一次 send 的模型
      const current = modelId(config)
      const models = store ? store.liveTurnModels() : messages.map(() => lastSendModel)
      const stripped = dropForeignSignatures(messages, models, current)
      if (stripped.length > 0) {
        // 剥完的消息指纹已变——不登记的话 save 会把无签名版当新消息再归档
        // 一遍（2026-10-07 某项目 turn 54/60 实锤：同轮两份，带签名在前、
        // 剥完在后）。markStubs 的语义本来就是「已归档原文的等价内容，不追加」
        store?.markStubs(stripped)
        store?.save(messages)
      }
      lastSendModel = current
      // 模型切换告知（2026-10-17 甲案，同日改判据）：SC 是 agent、模型是
      // 部件，切换对 agent 是环境变更——历史里的回复是谁写的、从哪条起
      // 换了模型，agent 自己推不出来（状态行是常量，答「现在是什么」不
      // 答「何时变的」）。判据是「上一轮谁答的 ≠ 这轮谁答」，**必须在
      // beginTurn 之前读**（之后最后一轮就是这轮自己）。不按 setModel 调用
      // 落票：reload 恢复选择也调 setModel，按调用判插了假告知；A→B→A
      // 不发消息按轮判也天然不告知。续接轮模型必然相同（resumableTurn 的
      // 条件），不用特判
      const prevModel = store?.lastTurnModel() ?? null
      const switchFrom = prevModel !== null && prevModel !== current ? prevModel : null
      // 日期变更告知（2026-11-02 拍板，同 model_switch 模式）：上一轮落库
      // 那天 ≠ 今天 → 在用户消息前插一条〔系统〕日期变更。与时间戳互补：
      // 时间戳给连续工作的时间感，这里给跨天事件的显式信号。判据同样
      // 必须在 beginTurn 之前读
      const prevDay = store?.lastTurnDay() ?? null
      const today = dayNow()
      const dayFrom = prevDay !== null && prevDay !== today ? prevDay : null
      // turn 续接（docs/proposals/turn-resume.md，2026-09-29 拍板）：上一轮被
      // 中断或报错结束的，这条消息续进那一轮，不开新轮——与排队插话同形。
      // SC 的摘要/归档/检索/cue 都按 turn，「继续」另起一轮会把一件事拆成
      // 两半。条件见 resumableTurn
      const resumed = store ? store.resumableTurn(current) : null
      if (store && resumed !== null) {
        store.resumeTurn(resumed)
        activeTurn = resumed
      } else {
        activeTurn =
          store?.beginTurn({
            model: current,
            effort: effortOverride ?? config.request.effort ?? null,
          }) ?? null
      }
      // 本轮累计 token 用量（页脚显示）。每次 step_finish 的 usage 相加；
      // 续接轮沿用该 turn 行上次落盘的合计，只算新请求会把上一段冲掉
      let turnUsage: TurnUsage | null =
        resumed === null ? null : (store?.turnsInfo([resumed]).get(resumed)?.usage ?? null)
      options.onTurnStart?.((at) => store?.turnsSince(at) ?? 0)
      const userMessage: Message = { role: 'user', parts: userParts(text, images) }
      // 防重复：上一轮停在一条没被回复的用户消息上（如 PrefixBroken 拦在
      // 请求前），用户原话重发——不再追加第二遍，直接跑（官方客户端同款：
      // 「so the model sees it exactly once」）
      const repeat = resumed !== null && sameAsLastUser(messages, userMessage)
      // 信箱里积压的任务回调（规则 12；宿主没赶上空闲时取，如手动压缩中投来）
      // 排在用户这句之前。留给 loop 第 0 次迭代取的话会排在用户的话之后，
      // 模型最后读到的是回调而不是问题。不发事件：轮末 fold 重推基线时显示
      if (store && !repeat && canAppendUser(messages))
        for (const result of store.takeTaskResults())
          messages.push({ role: 'user', parts: [{ type: 'text', text: result }] })
      // 告知插在这轮用户消息前，正好落在切换点上。webview 回放按「〔系统〕
      // 模型已从」前缀渲染成分割线（events.ts hydrateItems），实时由下面
      // 流首的 model_switch 事件画——两处文案格式成对
      if (switchFrom !== null)
        messages.push({
          role: 'user',
          parts: userParts(modelSwitchNotice(switchFrom, current)),
        })
      if (dayFrom !== null)
        messages.push({ role: 'user', parts: userParts(daySwitchNotice(dayFrom, today)) })
      if (!repeat) messages.push(userMessage)
      // 先落盘再发请求。反过来的话，请求发出去了但用户这条消息没记下来，
      // 崩溃重启后模型的回答在历史里成了没有来由的一段话
      store?.save(messages)
      const controller = new AbortController()
      running = controller
      interject = { current: new AbortController() }
      // 上一轮的真实 usage 与它覆盖的末尾锚点（跨 turn 恢复）：没有它，
      // 新轮首请求的 currentUsage 是全量估算，比真实值高 1.6 倍以上
      const usageBaseline = store?.readUsageBaseline(modelId(config)) ?? null
      const ctx: LoopContext = {
        messages,
        tasks,
        deps,
        signal: controller.signal,
        interject,
        relayCache,
        ...(usageBaseline
          ? { lastUsage: usageBaseline.usage, usageAnchor: usageBaseline.anchor }
          : {}),
      }
      const persist = () => {
        // 历史是 loop 内部重新赋值的（normalize 返回新数组），要同步回来
        messages.splice(0, messages.length, ...ctx.messages)
        store?.save(messages)
        // 一个 step 跑完就顺手踢一脚摘要（§9.7 修正二）。**必须在 save 之后**：
        // 候选是查库挑的，没落盘的话刚结束的这个 step 还不在库里。
        //
        // 触发点放这里而不是前端：idle.ts 记着的教训就是 watchIdle 起初只在
        // CLI 接了线，扩展上线后没人记得，摘要在扩展里一次都没跑过。
        //
        // 总开关判在**调用点**不判在 kickSummary 里：关掉的是「自动摘要」这个
        // 行为（两个触发点共用一个开关），而 `summarizeIdle()` 是调用方明确
        // 要求摘一次，闸在里面的话连显式调用都会被静默吞掉
        return probeSync(() => {
          if (config.config.memory.idleSummarizeDelayMs > 0) void kickSummary()
        })
      }

      // 切换事件排在流首：面板拿它在这轮用户气泡后画分割线（气泡是 App
      // 本地 append 的，事件到时已在上屏——reduce 把线插到末条 user 前面）
      const rawStream =
        switchFrom === null
          ? run(ctx)
          : prepend({ type: 'model_switch', from: switchFrom, to: current }, run(ctx))
      const stream = tallyTurnUsage(rawStream, (usage) => {
        turnUsage = addTurnUsage(turnUsage, usage)
      })
      // step_persist：store_save（store.ts）之外的两段——下游消费 step_finish
      // 与 kickSummary 的同步前缀（store.summaries() 等查库）。观测版，同
      // store_save 的注释。kickCpuMs/kickGcMs/kickGcN 把 kickMs 再拆开（sync-probe.ts）
      const onStepFinish = (consumerMs: number) => {
        const kick = persist()
        logRun({
          ev: 'step_persist',
          folder: folderPath,
          ...(owner ? { owner } : {}),
          consumerMs,
          kickMs: kick.ms,
          ...(kick.cpuMs === undefined ? {} : { kickCpuMs: kick.cpuMs }),
          kickGcMs: kick.gcMs,
          kickGcN: kick.gcN,
        })
      }
      return finallyDo(tap(stream, onStepFinish), () => {
        persist()
        // 定稿写耗时。update 的是当时的 turn 行，meta（model）也是当时的
        // 快照——之后换模型不会改写这一轮的任何记录
        // 结束状态决定下一次 send 续不续（turn-resume.md）
        const endState = controller.signal.aborted ? 'aborted' : ctx.failed ? 'error' : 'done'
        if (activeTurn !== null)
          store?.finishTurn(activeTurn, Date.now() - turnStartedAt, endState, {
            ...(ctx.lastErrorMessage === undefined ? {} : { errorMessage: ctx.lastErrorMessage }),
            ...(turnUsage === null ? {} : { usage: turnUsage }),
          })
        running = null
        // **清在 persist 之后**：那一脚 kickSummary 还属于「turn 正在跑」，
        // 早清的话它会摘到刚结束但还没落定的这一轮。清完之后空闲摘要才够得着
        activeTurn = null
        interject = null
      })
    },
  }
  // 压缩中发来的消息不拒绝：等压缩结束再走刚才那个 send（原体改名 sendNow）
  // ——没人跑就开一轮，事件从这次调用的流出；两个都等着的，后醒的落进
  // sendNow 的 running 分支入队（与运行中插话同一条路）。等待期间被
  // interrupt 取消了（waitEpoch 变了）就静默结束，什么都不发。调用方
  // （bridge/CLI/任务）不用各自写排队。
  const sendNow = sessionApi.send
  sessionApi.send = (text, images) => {
    if (!compacting) return sendNow(text, images)
    const epoch = waitEpoch
    return (async function* () {
      while (compacting) {
        const done = compactDone
        if (done === null) break
        await done
      }
      if (waitEpoch !== epoch) return
      yield* sendNow(text, images)
    })()
  }
  return sessionApi
}

/**
 * 剥掉历史里**不是当前模型签的** reasoning 签名。**就地改 messages**，
 * 返回改写后的消息——调用方要拿去 markStubs 登记（指纹已变，不登记的话
 * 归档会把剥完的版本当新消息再追加一遍，2026-10-07 某项目实锤）。
 *
 * 判据是每条消息所在轮的产出模型（`models[i]`，turns.meta 记的），不是
 * 「刚才 setModel 换过没有」：后者把重建会话时的恢复选择也当成换模型，
 * 每次 reload 剥一遍、改写前缀（2026-09-23 前缀守卫抓到）。按轮判还顺带
 * 修掉「A→B→A 不发消息也剥光 A 的签名」。null（老库无 meta 的轮）不动——
 * 那些轮早被历次重建剥干净了，动它只会白改一次前缀
 *
 * reasoning 的 `encrypted` 是**签发方绑定**的不透明串（Anthropic 的
 * signature、OpenAI 的 encrypted_content）。拿 A 模型签的块去请求 B 模型，
 * 服务端校验不过直接 400——而且是整个请求失败，不是降级，用户看到的是
 * 「换完模型就再也发不出消息了」。
 *
 * 我们的方案：换模型时把历史里的 reasoning 签名直接丢掉。
 * 在每条消息上记产出模型的替代方案（记下来、切回 A 时 A 的旧签名还能用），
 * canonical Message 没有这个字段，加它要动 store 的 JSON 和迁移。代价收益不成比例——签名没了
 * 只是那块思考不发（协议层本来就丢无签名的 reasoning，见
 * anthropic-messages.ts:130 和 openai-responses.ts:104），而留着错签名是硬
 * 失败。**降级和硬失败不对称，往降级那边倒。**
 *
 * 也**不把 reasoning 文本降级成 assistant 正文**：那会让模型看见自己
 * 「说」过一段本来是内心独白的话，而且用户在界面上会突然多出一段没来由的
 * 回答。整块丢掉是协议层已有的、写过理由的行为，跟着它走。
 */
function dropForeignSignatures(
  messages: Message[],
  models: readonly (string | null)[],
  current: string,
): Message[] {
  const stripped: Message[] = []
  for (const [i, message] of messages.entries()) {
    const by = models[i] ?? null
    if (by === null || by === current) continue
    if (!message.parts.some((p) => p.type === 'reasoning' && p.encrypted !== undefined)) continue
    const next: Message = {
      ...message,
      parts: message.parts.map((part) => {
        if (part.type !== 'reasoning' || part.encrypted === undefined) return part
        const { encrypted: _dropped, ...rest } = part
        return rest
      }),
    }
    messages[i] = next
    stripped.push(next)
  }
  return stripped
}

const modelId = (config: LoadedConfig): string => `${config.config.provider}/${config.config.model}`

/**
 * 生成一个 turn 的 L0 摘要，从头到尾（design.md §9.6/§9.7）。
 *
 * 流程：挑 turn → 建 pending 行（占位文本立刻可用）→ 标 generating →
 * 发请求 → 写回 ready。
 *
 * **先建行再发请求**，顺序不能反：请求要几秒，这期间如果触发卸载，那个 turn
 * 得有个占位文本可用，否则 context 里就是个空洞。
 *
 * **永不抛异常。** 摘要是纯粹的锦上添花——失败了 context 继续用占位文本，
 * 功能一点不受影响（§9.7 的降级路径）。抛出去反而会让上层的空闲驱动崩掉，
 * 拿一个可选功能的失败去换掉整个 REPL，不值。
 */
async function summarizeOnce(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  /** 正在跑的 turn，只摘它中间攒满的段。idle 时是 null——那会儿没有「正在跑的」 */
  activeTurn: number | null,
  /** 项目根，不是 store.root（分身的 store 在任务目录），理由见调用点 */
  folder: string,
  /**
   * owner = 日志归属（null = 主任务）：runlog 主任务与任务共写一个文件；
   * ratio = 估算→真实系数，索引配额按它校（mergeWhileDue）
   */
  scope: { owner: string | null; ratio: number } = { owner: null, ratio: 1 },
): Promise<void> {
  try {
    // 候选是一段连续 step（live 与 unloaded 都在 messages 表里）——通常同属
    // 一个 turn，小 turn 会跨相邻几轮攒成一批；摘要资格不绑定 live 状态，
    // 卸载掏空的 turn 也能补摘（step-summary-rework §4.3，推翻 §9.7「倾向不补」）
    const segment = store.nextSegmentToSummarize(
      config.config.memory.segmentTokens,
      activeTurn,
      config.config.memory.turnBatchTokens,
    )
    // L0 的账先还（§9.7「摘要要赶在卸载前面」）。还完了才轮到合并——
    // 合并的成员必须在 context 里用了一阵才有「合并的资格」，账没还完就
    // 合并等于给刚出炉的 L0 立刻打包，缓存意义上的等待全白费
    if (segment !== null) {
      await summarizeL0(store, config, fetchImpl, segment)
      return
    }

    // 没有 L0 债：看该层攒够没有。级联在一次空闲 tick 里做完——L1 合并
    // 不依赖 context（纯库操作 + 一次模型调用），不级联的话 L2 要等
    // 「L1 攒够 10 条」之后的**下一次**空闲，而那可能是很久以后
    await mergeWhileDue(store, config, fetchImpl, { folder, ...scope })
    // 主干的合并循环不 await：段合回后主干可能连合十几次，挂在本会话的
    // summarizing 上会拖住任务关闭的排空循环、手动压缩。迟到时撞上已关的库
    // 就丢掉（recordMerge 是事务，没有半截），下次空闲再续
    store.mergeSegments()
    void maintainTrunk(store, config, fetchImpl, folder, scope.ratio).catch(() => {})
  } catch {
    // 吞掉。没生成完的行由 summarizeSegment 自己收掉（它的 finally），
    // 进程直接没了那种由下次启动的 dropUnfinishedSummaries 兜底
  }
}

/** 正在维护主干的项目（同进程多个会话共用一份主干，一次只许一个合并循环） */
const trunkBusy = new Set<string>()

/** 摘一段 L0：太短的本地截头，否则调模型（summarizeOnce 与补摘共用） */
async function summarizeL0(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  segment: Segment,
): Promise<void> {
  const messages = store.segmentMessages(segment)
  // 空段不该成为候选（nextSegmentToSummarize 的 JOIN 已经滤掉），真出现
  // 了也不能往下走——抛出去会被 summarizeOnce 的 catch 吞掉，然后每次空闲 tick
  // 重撞同一个候选，症状是「摘要不动了」且一行日志都没有
  if (messages.length === 0) return
  const estimated = messages.reduce((sum, m) => sum + estimateMessageTokens(m.parts), 0)
  if (estimated < config.config.memory.summaryMinTokens) {
    writeLocalL0(store, config, segment, messages)
    return
  }
  await summarizeSegment(store, config, fetchImpl, segment)
}

/** 已关任务补摘做完的项目（进程内一次）。检测要扫三张表（某项目 2026-11-27 冷读
 *  366ms），不能每次空闲都跑；修复后新的欠账只来自关闭排空连续失败，下次启动再补 */
const backfillDone = new Set<string>()

/**
 * 补摘已关任务没摘完的 step（note task-close-aborted-tail-unsummarized）。修复前的
 * 关闭在末轮 aborted/error 时不摘它，任务带着欠账合回：这些 step 没有任何摘要，
 * 夹在拉过这段的会话的摘要之间成了实缝（chainable ③），合并链断开、碎片永久挂着。
 * 摘出来的 L0 归任务；拉过那段的清掉记录重拉（copySegmentRoots 只复制新的）。
 * 模型调用没进展就停（本进程不再试）；抛了（会话关了、库关了）不记完成，
 * 下一个会话的空闲维护接着补。返回补了几条
 */
async function backfillClosedTasks(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  folder: string,
): Promise<number> {
  if (backfillDone.has(folder)) return 0
  const budget = config.config.memory.segmentTokens
  const turnBatchTokens = config.config.memory.turnBatchTokens
  let filled = 0
  for (const owner of store.closedDebtOwners()) {
    const view = store.closedTask(owner)
    let seg = view.nextSegmentToSummarize(budget, null, turnBatchTokens)
    while (seg !== null) {
      const before = view.newestSummaryId()
      await summarizeL0(view, config, fetchImpl, seg)
      if (view.newestSummaryId() === before) {
        backfillDone.add(folder)
        return filled
      }
      store.releasePulls(seg.from)
      logRun({ ev: 'summary_backfill', folder, owner, from: seg.from, to: seg.to })
      filled++
      seg = view.nextSegmentToSummarize(budget, null, turnBatchTokens)
    }
  }
  backfillDone.add(folder)
  return filled
}

/**
 * 主干维护（task-trunk 规则 10）。任何会话的空闲摘要还清 L0 债、段合回检查
 * （`store.mergeSegments`，同步、幂等）之后顺手做：主干超配额就跑合并循环，
 * 合完立刻生效——主干不发请求，没有前缀要保护。
 * 主干那套给新任务开场复制用（task.ts createTask），配额与任务相同所以正好放得下。
 * 先补已关任务的欠账：补了就当场让主干重拉（主任务与任务在各自的压缩点拉）
 */
async function maintainTrunk(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  folder: string,
  ratio: number,
): Promise<void> {
  if (trunkBusy.has(folder)) return
  trunkBusy.add(folder)
  try {
    if ((await backfillClosedTasks(store, config, fetchImpl, folder)) > 0) store.mergeSegments()
    const trunk = store.trunk()
    await mergeWhileDue(trunk, config, fetchImpl, { folder, owner: TRUNK, ratio })
    trunk.applyMerges()
  } finally {
    trunkBusy.delete(folder)
  }
}

/**
 * 太短的 step 走本地 L0：不调模型，取最长那条消息的头部直接落一条 ready 行。
 *
 * 压缩比接近 1:1 的 step 花一次模型调用不值；但**必须落行**——covers 连着
 * 才能进 L1 合并，跳过的话短 step 夹在长 step 之间会把合并的连续段打碎，
 * 金字塔停摆（第一版直接跳过，merge-e2e 当场抓出来。见提案 §6.6）
 */
function writeLocalL0(
  store: Store,
  config: LoadedConfig,
  segment: Segment,
  messages: Message[],
): void {
  const main = messages.reduce((a, b) => (sizeOf(a) >= sizeOf(b) ? a : b))
  const description = headOf(main, config.config.memory.keepHeadChars)
  const id = store.addSummary({
    level: 0,
    coversFrom: segment.from,
    coversTo: segment.to,
    // 本地路径不调模型，没有标题可写。空串是如实的，不拿描述的前几个字凑
    name: '',
    text: description,
    status: 'ready',
    inContext: false,
    supersededBy: null,
    head: null,
    archivePath: null,
  })
  // **这条路径也要落叶子文件**，哪怕内容和库里那行一模一样：摘要里给模型的
  // 路径指的是叶子（`archivePath`），少一个文件就是一次「No such file」。
  // 没有 name 和正文是如实的——这一段本来就短到不值得调模型
  store.writeLeaf(segment, { name: '', description, body: '' })
  // 不在这里翻 in_context：进场只在压缩点（前缀不变式，见模型路径同款注释）。
  // id 只用于上面的落库
  void id
}

/** 消息的总字符量，给「哪条消息是主角」用（精确估算已在候选侧做过） */
const sizeOf = (m: Message): number => m.parts.reduce((sum, p) => sum + partChars(p), 0)
const partChars = (p: Part): number => {
  if (p.type === 'text') return p.text.length
  if (p.type === 'reasoning') return (p.text ?? p.encrypted ?? '').length
  return JSON.stringify(p).length
}

/** L0：摘一段（提案 §4.3） */
async function summarizeSegment(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  segment: Segment,
): Promise<void> {
  const messages = store.segmentMessages(segment)
  if (messages.length === 0) return
  const id = store.addSummary({
    level: 0,
    coversFrom: segment.from,
    coversTo: segment.to,
    name: '',
    // 占位：请求还没回来时若发生卸载，context 里用的是这个
    text: `第 ${segment.from} 步（摘要生成中）`,
    status: 'pending',
    inContext: false,
    supersededBy: null,
    head: null,
    archivePath: null,
  })
  store.startSummary(id)

  // **没走到 finish 就得把这行删掉**，所有失败路径收口在一处（CLAUDE.md §4.5）。
  // 留着的话它会永久占住这一段 step：`nextSegment` 算「已覆盖」时不看 status，
  // 没人会再来补摘；而 covers 上的洞让 pickMergeGroup 的连续性判断断掉，合并
  // 从此起不来。真库 213 条 pending 加 L0 合并停滞就是这么攒的
  let finished = false
  try {
    const out = await requestSummary(messages, config, fetchImpl, store.root)
    if (!out.description) return
    // **库里存描述，正文落文件**（§4.4 的分辨率梯度）。进 context 的是描述
    // 那一行；正文只在叶子里，等模型真要展开这一轮时去 cat。
    //
    // **正文为空也写文件。** 原来跳过，理由是「只有 frontmatter 的空叶子比
    // 没有叶子更糟——索引树会把它当成『这轮什么都没干』」。那条理由在当时
    // 成立：内部节点是读 frontmatter 拼出来的，空的会污染路由行。现在内部
    // 节点改成调模型生成（§10 ②），frontmatter 只被 `leafBodies` 用来取正文，
    // 空正文渲染出来就是温区那一档，不会假装成别的。
    //
    // 而不写的代价现在变实了：**摘要里那行路径要指向叶子**，缺文件就是
    // 「No such file」。真库 34 条叶子里 18 条没文件，一条都不能少
    store.finishSummary(id, out.description, out.name)
    finished = true
    store.writeLeaf(segment, { name: out.name, description: out.description, body: out.body })
    // **不在这里翻 in_context**（2026-09-23 前缀不变式）。原来「碰头即上岗」：
    // 段头已卸就当场生效——摘要器在后台跑，翻一条 = 下一个请求的前缀在
    // 中段变一次、缓存从那里起全废。现在只落 ready，进场统一在压缩点
    // （run.ts unloadIfNeeded → activateByStubLevel，按存根水位顶替）
  } finally {
    if (!finished) store.dropSummary(id)
  }
}

/** 每个 folder+owner 上一次记下的合并停止状态（`原因|成员数`），mergeWhileDue 去重用 */
const lastMergeStop = new Map<string, string>()

/** 每个 db（store.root）+owner 上一次 mergeWhileDue「没活」时的输入指纹与
 *  索引区大小（under_quota 且 rewriteOversized 干净收尾时记录），预检用 */
const mergeIdle = new Map<string, { conf: string; fp: string; size: number; ratio: number }>()

/**
 * **索引区超了配额、或温区保底外的 L0 攒够一组就合并**，一直合到回预算内
 * （且没有待归并的溢出组）或没有可合的为止。
 *
 * 一次合并 = 一次模型调用（把 mergeFactor 条压成 1 条）+ 一次 `recordMerge`
 * （事务）。合出来的 L1 可能让 L1 层也攒够——循环。
 *
 * 2026-12-15 分层预算：热区固定最新 hotLeaves 条（hotTokens 封顶）、温区
 * 保底最新 warmLeaves 条（warmTokens 封顶），两区在预算压力下受保护；
 * 预算内只归并温区外的溢出 L0（定期收成冷节点，保持温区有界），超预算时
 * 冷区（L1+）优先层层合并，冷区无组才动溢出 L0，最后才停车孤条。
 *
 * 退出条件有两个，缺一个就退不出去：预算内且无溢出组（正常）、没有可合的
 * 组（配额超了但连续段不够 mergeFactor 条，等后台补摘）。
 */
async function mergeWhileDue(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  /**
   * 每次合并/停止都记一行 `ev: 'merge'`（2026-09-28 补）：原来只有 llm
   * tag=merge 的耗时行，合了谁、跨没跨层、合前多大、为什么停全靠翻库
   * 倒推——那天方案 D 真机合了 12 次、比预测多 3 次跨层，就是翻库 + 回放
   * 才看清停止判据量的数。ratio = 估算→真实系数（regions.ts usageRatio）：
   * 配额是真实 token，indexTokens 量的是估算，配额除以它（2026-09-29）；
   * 跟着 stop 行一起落日志
   */
  log: { folder: string; owner: string | null; ratio?: number } = { folder: '', owner: null },
): Promise<boolean> {
  const {
    mergeFactor: factor,
    overflowMergeFactor,
    indexRatio,
    indexMinTokens,
    hotLeaves,
    hotTokens,
    warmLeaves,
    warmTokens,
  } = config.config.memory
  const ratio = log.ratio ?? 1
  const overflowFactor = Math.min(factor, overflowMergeFactor)
  // hotTokens/warmTokens 与 quota 统一口径：按估算→真实校准系数折算到估算尺子，
  // 避免 Claude 等 ratio>1 模型上温区保底隐性放大 ~30%（2026-12-18）
  const hotTokensScaled = Math.max(1, Math.round(hotTokens / ratio))
  const warmTokensScaled = Math.max(1, Math.round(warmTokens / ratio))
  const quota = indexQuota(
    inputBudget({
      contextWindow: config.model.contextWindow,
      maxTokens: config.request.maxTokens,
      safetyMargin: config.config.memory.reservedTokens,
    }),
    { indexRatio, indexMinTokens },
    ratio,
  )

  // 无活预检（12-11 profile：无 L0 债时每次 kick 仍整表读 summaries，
  // 6 分钟 901 次 loadSummaries、p99 756ms，是 loop_lag 主因）。上次完整
  // 计算停在 under_quota，且那之后能影响结论的输入都没变才跳过：
  // - 指纹（summaries 可见行的值聚合，见 fingerprintOfSummaries）：任何行
  //   的增删改、别的连接/进程写库，都能被察觉；bodies（叶子文件）只在
  //   L0 摘要时随新行一起写，跟着指纹走
  // - conf：改得动 size 或 quota 的全部配置（mergeFactor 虽不影响
  //   under_quota 的判定，一并纳入：宁可多 miss 一次重算。ratio 特意
  //   不进 conf——它每次请求都变，进 conf 会让下面的 quota 比对永远
  //   轮不上，等于废掉那道检查）
  // - prev.size ≤ quota：quota 随 ratio 每次请求变，上次装得下不代表这次
  //   还装得下。no_group / llm_failed 不在此列——no_group 依赖
  //   gapHasContent（缝里的消息/活任务 steps 不在 summaries 表里，
  //   指纹不覆盖），llm_failed 下次要重试，都不缓存，每次走原路
  const key = `${store.root}\u0000${log.owner ?? ''}`
  const conf = [
    factor,
    overflowMergeFactor,
    indexRatio,
    indexMinTokens,
    hotLeaves,
    hotTokens,
    warmLeaves,
    warmTokens,
    config.model.contextWindow,
    config.request.maxTokens,
    config.config.memory.reservedTokens,
  ].join('|')
  const prev = mergeIdle.get(key)
  // ratio 显著变大时热温保护区收缩、原本受保护的 L0 可能成为溢出原料，重算一次
  if (
    prev &&
    prev.conf === conf &&
    prev.size <= quota &&
    ratio <= prev.ratio * 1.05 &&
    store.summaryFingerprint() === prev.fp
  )
    return false
  let lite = store.summariesLite()
  let fullCache = new Map<number, Summary>()
  // rewriteOversized 摘要模型不通时提前退出（false）——超长节点还原样，
  // 这种「没活」不能记，下次必须再试
  const oversize = await rewriteOversized(store, config, fetchImpl, {
    log,
    index: hydrateIndex(store, lite, fullCache),
  })
  const oversizeClean = oversize.clean
  let changed = oversize.changed
  if (oversize.changed) {
    lite = store.summariesLite()
    fullCache = new Map<number, Summary>()
  }
  for (;;) {
    const summaries = lite
    // 稳态成员而不是 inContext：刚 recordMerge 完的那一刻新节点还没生效、
    // 成员还在用着，按 inContext 量的话大小一点没降，循环会把每段都合掉
    // 全文只给稳态成员（数量少）；可见行里被替代的几千行只留轻量列
    const index = hydrateIndex(store, summaries, fullCache)
    // 热区固定最新 hotLeaves 条（hotTokens 超了再收缩）；温区保护其余的
    // 最新 warmLeaves 条（warmTokens 同上）。两区是预算压力下的保护区，
    // 只有更老的溢出 L0 才是 L0 合并原料
    const { hot, bodies } = selectHotWithBodies(
      index,
      { hotLeaves, hotTokens: hotTokensScaled },
      (rows) => store.leafBodies(rows),
    )
    const warm = selectWarmProtected(index, hot, { warmLeaves, warmTokens: warmTokensScaled })
    const protectedIds = new Set<number>([...hot, ...warm])
    const size = indexTokens(index, bodies)
    const stop = (reason: string): void => {
      // 空闲 tick 约 3 秒一次，没事可做时每次都停在同一处——9-29 真机 16 分钟
      // 87 行一模一样的 under_quota。停止原因或成员数变了才记
      const key = `${log.folder}\0${log.owner ?? ''}`
      const state = `${reason}|${index.length}`
      if (lastMergeStop.get(key) === state) return
      lastMergeStop.set(key, state)
      logRun({
        ev: 'merge',
        ...log,
        action: 'stop',
        reason,
        index: Math.round(size),
        members: index.length,
        quota: Math.round(quota),
      })
    }
    const gap = (from: number, to: number): boolean => store.gapHasContent(from, to)
    let fallback = false
    let group: MergeGroup<SummaryLite> | null = null
    if (size <= quota) {
      // 预算内定期收两类溢出 L0：① 攒够 overflowFactor 条的连续溢出 L0；
      // ② 被高层冷节点夹在前面的古老 L0 碎片（单条或不足批大小的短段），
      // 避免它们永久留在温区并被新任务继承。保护区内（热+温）永不参与。
      group = pickMergeGroup(summaries, overflowFactor, gap, {
        maxLevel: 0,
        protectIds: protectedIds,
      })
      if (!group) {
        group = pickStrandedL0Group(summaries, overflowFactor, gap, {
          protectIds: protectedIds,
        })
        fallback = group !== null
      }
      if (!group) {
        // 指纹从刚读的快照算：size 与指纹严格同一状态（await 间隙里别的会话
        // 写库的话快照已过时，但记录的指纹也会随之失配、下次预检自然 miss）
        if (oversizeClean)
          mergeIdle.set(key, { conf, fp: fingerprintOfSummaries(summaries), size, ratio })
        stop('under_quota')
        return changed
      }
    } else {
      // 超预算：冷区（L1+）优先层层合并，腾出的空间给热区/温区保底；冷区
      // 凑不出组时才合并溢出的 L0，最后才停车最老的孤条
      group = pickMergeGroup(summaries, factor, gap, { minLevel: 1 })
      if (!group) {
        group = pickFragmentGroup(summaries, factor, gap, { minLevel: 1 })
        fallback = group !== null
      }
      if (!group) {
        group = pickMergeGroup(summaries, overflowFactor, gap, {
          maxLevel: 0,
          protectIds: protectedIds,
        })
        fallback = false
      }
      if (!group) {
        // 段内兜底要跟冷节点同轴看：只剩一侧 L0 时单独看只有一段，
        // 放进完整时间轴才能认出它是被内容缝切出来的碎片
        group = pickFragmentGroup(summaries, factor, gap, { protectIds: protectedIds })
        fallback = group !== null
      }
      if (!group) {
        // 按层碎片兜底（2026-12-16）：混层是一整条长段不算碎片，但同一层
        // 被层间交错切出的 2..mergeFactor-1 段仍该合——否则同层凑不满、
        // 混层不算碎片，五路选组全空停在 no_group（某真库 trunk 实测）
        group = pickLayerFragmentGroup(summaries, factor, gap, { protectIds: protectedIds })
        fallback = group !== null
      }
      if (!group) {
        // 兜底第二层：段内合并也压不回配额 → 最老的孤条申请停车（压缩点生效）
        const victim = pickParkCandidate(summaries, gap, { protectIds: protectedIds })
        if (!victim || !store.parkSummary(victim.id)) {
          stop('no_group')
          return changed
        }
        victim.parked = true
        changed = true
        logRun({
          ev: 'merge',
          ...log,
          action: 'park',
          id: victim.id,
          level: victim.level,
          from: victim.coversFrom,
          to: victim.coversTo,
          index: Math.round(size),
          quota: Math.round(quota),
        })
        continue
      }
    }

    const members = group.members
    const fullMembers = members.map((m) => fullCache.get(m.id)!)
    const text = await requestMerge(fullMembers, config, fetchImpl, store.root)
    if (!text) {
      stop('llm_failed')
      return changed
    } // 合并失败：下次空闲再试（成员原样，没有半截状态）

    const id = store.recordMerge(
      {
        level: group.level + 1,
        coversFrom: members[0]?.coversFrom ?? 0,
        coversTo: members[members.length - 1]?.coversTo ?? 0,
        // 内部节点没有单独的标题：它产出的就是路由行
        // 「<主题>：<关键词> · <关键词>」（可多行、总长 ≤400 字），主题就在
        // text 里，再切一个标题出来等于把同一句话拆两半
        name: '',
        text,
        status: 'ready',
        // 待生效：context 里成员们还在用着，等下一次卸载才换（§9.1）
        inContext: false,
        supersededBy: null,
        // 锚点用第一个成员的开头（最老的原话）；路径全带上——L1 的职责
        // 就是记住「原文去哪找」（§9.6），十个不同 turn 十个不同归档文件
        head: fullMembers[0]?.head ?? null,
        archivePath: [
          ...new Set(fullMembers.map((m) => m.archivePath).filter((p) => p !== null)),
        ].join('\n'),
      },
      members.map((m) => m.id),
    )
    // 合并后复用内存态：成员标上 supersededBy，父行按库回读补进来。
    // 之前每轮都整表重读 summaries，大库上就是 50–440ms/kick 的同步读
    for (const m of members) m.supersededBy = id
    const parent = store.summariesByIds([id])[0]!
    fullCache.set(id, parent)
    lite.push(parent)
    changed = true
    const levels = members.map((s) => s.level)
    logRun({
      ev: 'merge',
      ...log,
      action: 'record',
      id,
      level: group.level + 1,
      from: members[0]?.coversFrom ?? 0,
      to: members[members.length - 1]?.coversTo ?? 0,
      // 成员层级原样记：跨层（方案 D 兜底）一眼看出来，滚雪球也一眼看出来
      levels: levels.join(','),
      crossLayer: new Set(levels).size > 1,
      ...(fallback ? { fallback: true } : {}),
      chars: text.length,
      index: Math.round(size),
      quota: Math.round(quota),
    })
  }
}

/**
 * 任务关闭前按自有段收口（2026-12-18）：每段内若存在 ≥2 条连续无内容缝的
 * ready 根行，按 mergeFactor 归并到只剩 1 条冷节点（或遇到不可跨内容缝停手）。
 *
 * 必须严格限定在每个 segment 区间 `(floor, ceil]` 内：跨段合出的父行会被
 * finalizeTask 当作段外行删掉并解绑。合并前给未进场 L0 补齐 head 与叶子
 * archivePath，确保合回后保留全部叶子路径且 foldPaths 渲染为冷区。
 */
async function consolidateSegmentsForClose(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  folder: string,
  owner: string,
): Promise<number> {
  const factor = config.config.memory.mergeFactor
  let merged = 0
  for (const { floor, ceil } of store.ownSegmentBounds()) {
    for (;;) {
      const roots = store
        .summaries()
        .filter(
          (s) =>
            s.status === 'ready' &&
            s.supersededBy === null &&
            s.coversFrom > floor &&
            s.coversTo <= ceil,
        )
        .sort((a, b) => a.coversFrom - b.coversFrom)
      const batch = firstContiguousBatch(roots, factor, (a, b) => store.gapHasContent(a, b))
      if (!batch) break
      const enriched = batch.map((m) => {
        if (m.head !== null && m.archivePath !== null) return m
        const meta = store.headOf(m.coversFrom)
        return { ...m, head: m.head ?? meta.text, archivePath: m.archivePath ?? meta.archivePath }
      })
      let text: string
      try {
        text = await requestMerge(enriched, config, fetchImpl, store.root)
      } catch (error) {
        // 副模型挂了（重试用尽仍 429/断网）不能让任务关不掉：和空返回同路，
        // 提前收手让调用方照常 finalizeTask（consolidateForClose 的契约）
        logRun({
          ev: 'merge',
          folder,
          owner,
          action: 'stop',
          reason: 'close_llm_failed',
          error: String(error).slice(0, 200),
        })
        return merged
      }
      if (!text) {
        logRun({ ev: 'merge', folder, owner, action: 'stop', reason: 'close_llm_failed' })
        return merged
      }
      const paths = [
        ...new Set(enriched.flatMap((m) => (m.archivePath ? m.archivePath.split('\n') : []))),
      ]
      const level = Math.max(...enriched.map((m) => m.level)) + 1
      const id = store.recordMerge(
        {
          level,
          coversFrom: enriched[0]!.coversFrom,
          coversTo: enriched[enriched.length - 1]!.coversTo,
          name: '',
          text,
          status: 'ready',
          inContext: false,
          supersededBy: null,
          head: enriched[0]!.head,
          archivePath: paths.length > 0 ? paths.join('\n') : null,
        },
        enriched.map((m) => m.id),
      )
      merged++
      logRun({
        ev: 'merge',
        folder,
        owner,
        action: 'close_consolidate',
        id,
        level,
        from: enriched[0]!.coversFrom,
        to: enriched[enriched.length - 1]!.coversTo,
        count: enriched.length,
        chars: text.length,
      })
    }
  }
  return merged
}

/** 挑出段内第一批 ≥2 条无内容缝的连续根行，最多取 factor 条 */
function firstContiguousBatch(
  roots: Summary[],
  factor: number,
  gapHasContent: (from: number, to: number) => boolean,
): Summary[] | null {
  let run: Summary[] = []
  for (const s of roots) {
    const last = run[run.length - 1]
    const linked =
      last !== undefined &&
      s.coversFrom > last.coversTo &&
      (s.coversFrom === last.coversTo + 1 || !gapHasContent(last.coversTo, s.coversFrom))
    if (linked) run.push(s)
    else {
      if (run.length >= 2) return run.slice(0, factor)
      run = [s]
    }
  }
  return run.length >= 2 ? run.slice(0, factor) : null
}

/** 选组/尺寸要全文的只有稳态索引成员：按 id 补水，其余可见行留在轻量数组里 */
function hydrateIndex(store: Store, rows: SummaryLite[], cache: Map<number, Summary>): Summary[] {
  const members = indexMembers(rows)
  const missing = members.map((s) => s.id).filter((id) => !cache.has(id))
  for (const s of store.summariesByIds(missing)) cache.set(s.id, s)
  return members.map((s) => cache.get(s.id)).filter((s): s is Summary => s !== undefined)
}

/**
 * 稳态索引里超过 400 字的内部节点，单条重写一次（index-cap.ts）。
 *
 * 上限落地前合出来的节点不会自己变短：同层合并轮不到它（它常是最老最高
 * 的那一条），跨层兜底把它当成员再合，输入里就带着它的 7k 字。所以单拎
 * 出来重写——新节点罩同一段、**同层**（内容没有往上归并，只是变短），走
 * 普通合并的路：只写库，下一个压缩点 applyMerges 换入（前缀不变式）。
 * 与配额无关：上限是每一条的规矩，不是索引总量的事
 */
async function rewriteOversized(
  store: Store,
  config: LoadedConfig,
  fetchImpl: typeof fetch | undefined,
  opts: {
    log: { folder: string; owner: string | null; ratio?: number }
    index: Summary[]
  },
): Promise<{ clean: boolean; changed: boolean }> {
  let changed = false
  for (const node of oversizedNodes(opts.index)) {
    const text = await requestMerge([node], config, fetchImpl, store.root)
    if (!text) return { clean: false, changed } // 摘要模型不通：下次空闲再来，节点原样
    const id = store.recordMerge(
      { ...node, name: '', text, status: 'ready', inContext: false, supersededBy: null },
      [node.id],
    )
    logRun({
      ev: 'merge',
      ...opts.log,
      action: 'rewrite',
      id,
      of: node.id,
      level: node.level,
      before: node.text.length,
      chars: text.length,
    })
    changed = true
  }
  // 全部重写完（或本来就没有超长节点）：mergeWhileDue 停在 under_quota 时
  // 这个返回值决定「没活」能不能记进 mergeIdle
  return { clean: true, changed }
}

/**
 * 发一次非流式意义上的请求——协议层恒流式（§5），这里只是把文本收全。
 * 摘要与合并共用：两者都走摘要模型自己的连接（跨 provider 时与主模型无关，
 * resolveSummary 里解析）。和主循环一样过 requestWithRetry：429/网络错误
 * 先退避重试，不能因为一次限流就把合并循环打断在半路。
 */
async function collectText(
  request: Request,
  opts: {
    config: LoadedConfig
    fetchImpl: typeof fetch | undefined
    folder: string | undefined
    tag: string
  },
): Promise<string> {
  const { config, fetchImpl, folder, tag } = opts
  let text = ''
  let reasoningChars = 0
  let finish: Extract<LLMEvent, { type: 'finish' }> | undefined
  const signal = new AbortController().signal
  const stream = requestWithRetry(
    (attemptSignal) =>
      sendRequest(request, {
        protocol: config.summary.protocol,
        provider: {
          baseUrl: config.summary.baseUrl,
          apiKey: config.summary.apiKey,
          headers: config.summary.model.headers,
          extraBody: config.summary.model.extraBody,
        },
        signal: attemptSignal,
        idleTimeoutMs: config.config.loop.streamIdleTimeoutMs,
        ...(fetchImpl ? { fetchImpl } : {}),
        tag,
        ...(folder ? { folder } : {}),
      }),
    config.config.loop.retry,
    signal,
    { model: request.model, ...(folder ? { folder } : {}) },
  )
  for await (const llmEv of stream) {
    // 重试会整条重发：重试前已经吐出的半截文本必须丢掉，否则会和新一次拼接重复
    if (llmEv.type === 'restart') {
      text = ''
      reasoningChars = 0
      finish = undefined
    } else if (llmEv.type === 'text_delta') text += llmEv.text
    else if (llmEv.type === 'reasoning_delta') reasoningChars += llmEv.text.length
    else if (llmEv.type === 'finish') finish = llmEv
  }
  // 副模型请求（recall/summary/merge）的 usage 观测（2026-10-14）：此前只
  // 记主循环的 llm_usage，副模型（摘要/合并）的缓存命中与否只能去网关控制台人工
  // 对。folder 是多项目共logfile 的唯一区分键，主循环行没有 tag、这里有
  // tag，同文件里天然可分。带 finish（12-12 摘要截断观测）：非空但被
  // length 截断的摘要会当正常摘要落库，先攒观测再决定修不修
  if (finish)
    logRun({
      ev: 'llm_usage',
      model: request.model,
      tag,
      ...(folder ? { folder } : {}),
      finish: finish.reason,
      input: finish.usage.inputTokens,
      cacheRead: finish.usage.cacheReadInputTokens,
      cacheWrite: finish.usage.cacheCreationInputTokens,
      output: finish.usage.outputTokens,
      // 网关服务端多轮（aigw.rounds>1）时上面几项是各轮累加的计费量，不是
      // 单次 prompt 大小；主循环 llm_usage 同样记 rounds，副模型也要能分辨
      ...(finish.usage.serverRounds ? { rounds: finish.usage.serverRounds } : {}),
    })
  // 空文本是摘要/合并失败的唯一信号（调用方 !text → llm_failed），但流是
  // 正常走完的，llm 行没有 error——9-29 某项目 4 次约 28s 的空返回看不出
  // 为什么。只记观测，不改判定：拿到真实原因再决定怎么修
  if (text.trim() === '') {
    logRun({
      ev: 'llm_empty',
      model: request.model,
      tag,
      ...(folder ? { folder } : {}),
      finish: finish?.reason ?? null,
      reasoningChars,
      outputTokens: finish?.usage.outputTokens ?? null,
      reasoningTokens: finish?.usage.reasoningTokens ?? null,
    })
  }
  return text
}

/** 在原请求后面接上「模型刚才那份 + 超长反馈」，让它就地重写（index-cap.ts） */
const followUp = (request: Request, previous: string, feedback: string): Request => ({
  ...request,
  messages: [
    ...request.messages,
    { role: 'assistant', parts: [{ type: 'text', text: previous }] },
    { role: 'user', parts: [{ type: 'text', text: feedback }] },
  ],
})

async function requestSummary(
  messages: Message[],
  config: LoadedConfig,
  fetchImpl?: typeof fetch,
  folder?: string,
): Promise<SummaryOutput> {
  const request = buildSummaryRequest(renderTurn(messages), {
    ...config.summary.request,
    model: config.summary.name,
  })
  const opts = { config, fetchImpl, folder, tag: 'summary' }
  const raw = await collectText(request, opts)
  const out = parseSummaryOutput(raw)
  // 描述就是索引行，同样受 400 字上限（index-cap.ts）。重写只要描述那一行，
  // 正文沿用第一次的——热区正文另有 1200 字的上限，不归这里管
  let name = out.name
  const description = await fitIndexLine(out.description, async (feedback) => {
    const again = await collectText(
      followUp(request, raw, `${feedback}（只重写「描述」这一行的内容）`),
      opts,
    )
    // **重写也按摘要格式解析，不能只剥「描述:」前缀。** 模型经常不听
    // 「只重写描述」，照样回完整的「名称: …\n描述: …」——只剥前缀的话整两行
    // 连标签一起进 description（12-16 真库 turn 13679：361 字描述以
    // 「名称: …\n描述: …」开头，名称列还空着）。按 parseSummaryOutput 拆，
    // 顺手把第一次没解析出的 name 补回来
    const parsed = parseSummaryOutput(again)
    if (name === '' && parsed.name !== '') name = parsed.name
    return parsed.description
  })
  return { ...out, name, description }
}

/** 视觉转述的 system：描述者是主模型的眼睛，不是聊天对象 */
const RELAY_SYSTEM = `你是给编码助手转述图片的描述者，对方完全看不到图片，只能读到你的文字。
规则：
1. 逐字读出图中所有文字——报错、标题、按钮、数值，一字不改；报错栈完整转写
2. UI/网页截图：说布局与几何（什么元素在哪、是否溢出视口、对齐、遮挡、截断）
3. 图表：轴名、关键数值、趋势、异常点
4. 只说看得到的，不推断看不到的；400 字内`

/**
 * 视觉转述（vision relay）。主模型无视觉且配了 visionModel 时，把
 * view_image 的图换成文字描述。门控在注入端做（caps.images=true 或
 * vision=null 都不注入），工具层只认「有没有 relay」。
 *
 * 请求形态照 requestSummary：不带工具、关 thinking、收全 text_delta。
 * 不接 turn 的 AbortSignal——最坏情况是中断后转述还挂到 idle 超时，
 * 结果丢弃，无害（不为边缘情况加机制）
 */
function makeVisionRelay(
  config: import('../config/load.ts').LoadedConfig,
  folder?: string,
): ToolContext['visionRelay'] {
  const v = config.vision
  if (!v || config.model.capabilities.images) return undefined
  return async (image, focus, signal) => {
    const request: Request = {
      ...v.request,
      model: v.name,
      system: RELAY_SYSTEM,
      tools: [],
      thinking: 'disabled',
      messages: [
        {
          role: 'user',
          parts: [
            {
              type: 'text',
              text: focus === '' ? '请描述这张图。' : `调用方给出重点关注：${focus}`,
            },
            { type: 'image', data: image.data, mimeType: image.mimeType },
          ],
        },
      ],
    }
    let text = ''
    const stream = sendRequest(request, {
      protocol: v.protocol,
      provider: {
        baseUrl: v.baseUrl,
        apiKey: v.apiKey,
        headers: v.model.headers,
        extraBody: v.model.extraBody,
      },
      // 主循环的转述传 ctx.signal：relayPendingImages 是轮内阻塞，曾经这里
      // 是没人能 abort 的孤儿 signal——转述模型挂住时（2026-09-24 实测
      // gemini 挂到 120s idle 超时）整个循环停摆且「停止」打不到它，只能
      // 干等超时。工具层（viewimage）不传，保留孤儿 signal 的原行为
      signal: signal ?? new AbortController().signal,
      idleTimeoutMs: config.config.loop.streamIdleTimeoutMs,
      tag: 'vision-relay',
      ...(folder ? { folder } : {}),
    })
    for await (const llmEv of stream) {
      if (llmEv.type === 'text_delta') text += llmEv.text
    }
    return text.trim()
  }
}

/**
 * 把一组摘要合成一条上层节点。请求形态跟 L0 一致（不带工具、关 thinking），
 * 只有指令不同（buildMergeRequest）——L0 写「这一轮做了什么」，上层写
 * **目录里的路由行**（每行一主题、总长 ≤400 字），不是把十条摘要再压一遍
 * （提案 §3.2；上限见 index-cap.ts）
 */
async function requestMerge(
  members: Summary[],
  config: LoadedConfig,
  fetchImpl?: typeof fetch,
  folder?: string,
): Promise<string> {
  const request = buildMergeRequest(renderMergeInput(members), {
    ...config.summary.request,
    model: config.summary.name,
  })
  const opts = { config, fetchImpl, folder, tag: 'merge' }
  const first = cleanSummaryText(await collectText(request, opts))
  // 400 字上限（index-cap.ts）：超了重写一次，还超就截——合并一定能完成
  return fitIndexLine(first, async (feedback) =>
    cleanSummaryText(await collectText(followUp(request, first, feedback), opts)),
  )
}

/**
 * 每个 step_finish 之后落一次盘，**不是每个事件之后**。
 *
 * step_finish 是「模型这一步说完了，消息已经进历史」的时刻（loop/run.ts:247
 * 紧接着 push）。挑这个点有两层意思：
 *
 * 1. **半截消息不会落盘。** text_delta 期间消息还在 accumulator 里没进
 *    ctx.messages，这时 kill -9，磁盘上没有那条残缺的 assistant 消息——
 *    重启后是干净的「用户问了，还没答」，而不是一段说到一半的话
 * 2. 长任务跑十几轮时，中途崩溃只丢最后一轮，不是全部
 *
 * 工具执行后不单独落盘：tool_result 进历史是在下一轮 runStep 开头，
 * 那一轮的 step_finish 会一起带上。
 */
async function* tap(
  source: AsyncIterable<AgentEvent>,
  onStepFinish: (consumerMs: number) => void,
): AsyncIterable<AgentEvent> {
  for await (const agentEv of source) {
    // yield 到下游 next() 回来的耗时 = 下游（bridge/tasks 的 for-await 体）
    // 处理这个事件用掉的时间
    const yieldedAt = Date.now()
    yield agentEv
    if (agentEv.type === 'step_finish') onStepFinish(Date.now() - yieldedAt)
  }
}

/** 把 step_finish 的 usage 累进本轮合计。在 yield 给下游**之前**记——
 *  下游提前收手（break/return）时这一步的账也不漏 */
async function* tallyTurnUsage(
  source: AsyncIterable<AgentEvent>,
  add: (usage: Usage) => void,
): AsyncIterable<AgentEvent> {
  for await (const agentEv of source) {
    if (agentEv.type === 'step_finish') add(agentEv.usage)
    yield agentEv
  }
}

/**
 * config 里跟「往哪发、怎么发」有关的部分，喂给协议层。
 *
 * `headers` / `extraBody` 是模型级的，所以**规格由调用方传**——主对话传主模型、
 * 后台摘要传摘要模型。同一个网关下不同模型要带不同的路由参数
 * （比如 `providerId`），写死成 `config.model` 的话，配了 summaryModel 之后
 * 发出去的是「model 换了、providerId 没换」，路由到错的后端且不报错。
 *
 * 默认参数而不是拆成两个函数：拆开就是在邀请两条路径各自漂移，而它们只该差
 * 一个 ModelSpec。
 */
const providerContext = (
  config: LoadedConfig,
  spec: ModelSpec = config.model,
): ProviderContext => ({
  baseUrl: config.baseUrl,
  apiKey: config.apiKey,
  headers: spec.headers,
  extraBody: spec.extraBody,
})

/** 真正发 HTTP 的那条路径。协议、重试、鉴权都收在这里，loop 不认识它们 */
function httpStream(
  config: LoadedConfig,
  fetchImpl?: typeof fetch,
  folder?: string,
): LoopDeps['stream'] {
  return (request: Request, signal: AbortSignal): AsyncIterable<StreamEvent> =>
    requestWithRetry(
      (attemptSignal) =>
        sendRequest(request, {
          protocol: config.protocol,
          provider: providerContext(config),
          signal: attemptSignal,
          idleTimeoutMs: config.config.loop.streamIdleTimeoutMs,
          ...(fetchImpl ? { fetchImpl } : {}),
          ...(folder ? { folder } : {}),
        }),
      config.config.loop.retry,
      signal,
      { model: request.model, ...(folder ? { folder } : {}) },
    )
}

// sha256(folderPath) 前 32 位排成 8-4-4-4-12 的 UUID 形状——官方客户端的
// session_id 就是这形状，网关的会话粘性按它解析
function uuidFromHash(source: string): string {
  const h = createHash('sha256').update(source).digest('hex').slice(0, 32)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 首次加载超限截断；压缩点刷新超限保旧，由调用处处理。 */
function clampAgents(text: string, file: string, maxTokens: number): string {
  if (estimateTextTokens(text) <= maxTokens) return text
  // 两步保守切：先按 1.5 字/token 粗切（多数文本），复查仍超再按纯中文
  // 1 字/token 切。宁可多切一点也不超——常驻区超限的代价是每轮的
  let sliced = text.slice(0, Math.floor(maxTokens * 1.5))
  if (estimateTextTokens(sliced) > maxTokens) sliced = sliced.slice(0, maxTokens)
  return `${sliced}\n\n<!-- ⚠ ${file} 超过 ${maxTokens} token 上限，此处已截断。请精简——常驻区每轮全价，砍下来的内容可拆进 .simple-code/notes/ -->`
}

/** 读不到 = null（可选文件缺失静默跳过，CLAUDE.md §1.2） */
async function readAgentsFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * 动态记忆索引（.simple-code/index.md，tools/dyn-index.ts）：note/goal/
 * principle/lesson/skill/wiki 的单一常驻源——只是索引（名字 — 一句话），
 * 正文按需 read。沿用 notes 快照字段存完整实际注入文本；两个防呆检查
 * （可达性/总量）的警告行在渲染尾部（dyn-index 里 logRun）。读不到 =
 * null（空库静默跳过）。
 */
function readNotesIndex(root: string): string | null {
  return renderDynIndexSection(root)
}

/**
 * system prompt = 内建段（一句话 + 产品工具约定，见 toolRules）+ 用户级
 * ~/.simple-code/AGENTS.md + 项目的 AGENTS.md。
 *
 * 配置里**没有** systemPrompt 字段（design.md §8）：它属于产品行为，不是
 * 用户配置项，放开了会让「模型表现不一致」变成无法排查的问题。
 * AGENTS.md 不违反这条——它是**项目**的文件，跟 package.json 同性质，
 * 不是用户的运行时配置。
 *
 * 为什么需要它：会话历史按时间衰减分辨率（见 turn-summary.md §4.6），
 * 而用户的约定是**常量不是事件**，放进衰减结构里等于判它死刑。实测本库
 * turn 96 用户不得不重说一遍「源码在 code external 目录下，之前告诉过你了」
 * ——那条信息其实一直写在 CLAUDE.md §8 里，只是从来没人打开过。
 *
 * 建会话读一次，之后只在压缩点经 reloadSystem 重读（前缀不变式：非压缩点
 * 不许改 system），改了要等下一次压缩才生效。
 *
 * 模型状态行（方案 A，2025-09）：模型切换是静默操作——UI 和 host 的状态
 * 变了，agent 侧零感知，只能从工具输出倒推（view_image 的转述前缀曾
 * 误导出「当前是另一个模型」的错误判断）。状态行让 agent 任何一轮都能看到
 * 当前环境，与工作目录同构，不需要事件机制。effort 故意不进：effort
 * 切换高频，每次变都破 system prompt 缓存，纯亏。
 */
const systemPrompt = (
  root: string,
  agents: string | null,
  /** 用户级 ~/.simple-code/AGENTS.md（全局 settings.json 同目录）。null = 不进段 */
  userAgents: string | null,
  notes: string | null,
  /** 教训 name 清单（lessonNamesIndex）。null = 空库不进段 */
  lessons: string | null,
  /** 个人助手角色段。null = 本项目不是助手 folder（条件拼，assistant.ts） */
  assistantRole: string | null,
  env: NodeJS.ProcessEnv,
  /** 模型身份与能力，只挑状态行要用的四个标量——纯函数不背整个 config */
  model: { provider: string; name: string; contextWindow: number; images: boolean },
  /** view_image 会走视觉副模型转述（caps.images=false 且配了 visionModel） */
  visionRelay: boolean,
  /** 本地日期（YYYY-MM-DD）。天粒度：跨天后第一个请求 system prompt 变一行，
   * prompt cache 全量失效一次——一天至多一次，与 notes 索引变动同级（2026-09-14
   * 拍板）。刻意不用 toISOString：那是 UTC，东八区每天 08:00 前差一天 */
  date: string,
  /** 精简上下文（summaryInContext=false）：不拼动态记忆索引段，内建说明也不
   * 再自称动态索引常驻 */
  lean = false,
): string => {
  const base =
    '你是 SimpleCode（SC）里的编码 agent——跑在 VS Code 扩展面板或终端 sc 一次性命令里，' +
    '与用户往返对话、调用工具、修改项目，loop 由 SC 驱动。' +
    // DOC 入口条件拼（理由同 toolRules）：没注入 bin 的环境指路就是误导。
    // 2026-09-17 v2 拍板：开场先立图景（在哪跑/给谁干活/全貌去哪查），
    // 原来的「你是一个在终端里工作的编码助手」直接跳进规则、低估了面板形态
    (env.SIMPLE_CODE_DOC !== undefined
      ? 'SC 自身的运作（上下文分区/记忆/审批/排障/迁移）任何目录可查：grep "<关键词>" "$SIMPLE_CODE_DOC"。'
      : '') +
    `\n当前工作目录是 ${root}。\n` +
    `今天是 ${date}（本地时区）。` +
    `当前模型：${model.provider}/${model.name}，上下文窗口 ${model.contextWindow} tokens。` +
    (model.images
      ? '支持图片输入：view_image 的图直接进上下文。\n'
      : visionRelay
        ? '不支持图片：view_image 返回视觉副模型的文字转述，原图只存档。\n'
        : '不支持图片：view_image 只返回图片的格式与字节数。\n') +
    `需要了解或修改项目时，用 bash 工具执行命令。\n\n## 过程汇报\n${PROGRESS_RULES}${contextRules(env, lean)}${growthRules(lessons, lean)}${toolRules(env)}${modelRules(env)}`
  // 用户级在前、项目级在后，冲突以项目级为准（2026-09-29 拍板，三家同款
  // 叠放）。notes 段独立于 AGENTS.md——没有约定文件的项目照样可以记笔记
  const withRole = assistantRole === null ? base : `${base}\n\n${assistantRole}`
  const withUser =
    userAgents === null ? withRole : `${withRole}\n\n${USER_AGENTS_SECTION_LEAD}\n\n${userAgents}`
  const withAgents =
    agents === null ? withUser : `${withUser}\n\n${PROJECT_AGENTS_SECTION_LEAD}\n\n${agents}`
  const withNotes = notes === null ? withAgents : `${withAgents}${DYN_INDEX_SECTION_HEADER}${notes}`
  return withNotes
}

/**
 * 产品级工具约定，**条件拼**：宿主注入了对应 bin 才写那行（CLI/测试环境
 * 没注入，写了只会误导）。为什么放 system prompt 不放 AGENTS.md：这是
 * simple-code 自带的行为，不是项目约定。为什么只写分流规则不写格式：
 * 格式与示例在 bash 工具描述里（那里才是操作手册），这里管「该用哪个」——
 * 它是常量，放进衰减的历史里等于判它死刑（理由同上）。
 */
const toolRules = (env: NodeJS.ProcessEnv): string => {
  const lines: string[] = []
  if (env.SIMPLE_CODE_APPLY_PATCH !== undefined)
    lines.push(
      '- 修改既有文件用 "$SIMPLE_CODE_APPLY_PATCH"（上下文匹配补丁，格式与完整示例在 bash 工具描述里）；' +
        'python3/sed 只在补丁表达不了时用（按行号定位、跨文件计算）。',
    )
  if (env.SIMPLE_CODE_MEMORY !== undefined)
    lines.push(
      '- 下钻历史会话用 "$SIMPLE_CODE_MEMORY" search/show（one session 全量落盘，细节随时可捞）。',
    )
  // LSP 分流行（2026-09-17 v2 拍板）：分流句+语言无关从 bash 描述挪到这里——
  // 与 APPLY_PATCH 分工对齐：工具约定管「该用哪个」，描述管「怎么写」
  if (env.SIMPLE_CODE_LSP !== undefined)
    lines.push(
      '- 重命名、改签名前查全部引用用 "$SIMPLE_CODE_LSP" refs（按符号查，grep 按字符串会混进同名、漏掉遮蔽；' +
        '语言无关，TS/Java/Python 只要宿主有语言服务就通；命令格式在 bash 工具描述里）。',
    )
  // LESSON/NOTE 行（2026-09-17 v2 拍板）：read 入口从经验沉淀节挪来——分工
  // 变为「沉淀讲什么时候记，约定讲什么时候用哪个」
  if (env.SIMPLE_CODE_NOTE !== undefined)
    lines.push(
      '- note 统一记录/教训/原则/目标/词条："$SIMPLE_CODE_NOTE" read <name> [--type general|lesson|principle|goal|wiki]；list/search 默认跨类型，--all 含历史。教训用 --type lesson。',
    )
  if (env.SIMPLE_CODE_MCP !== undefined)
    lines.push(
      '- 外部工具经 MCP："$SIMPLE_CODE_MCP" list 看已配置的 server，"$SIMPLE_CODE_MCP" tools <server> 看工具清单（含参数 schema），' +
        '调用 "$SIMPLE_CODE_MCP" <server> <tool> \'{\\"key\\":\\"value\\"}\'；不重造轮子前先看有没有现成的 MCP 工具。',
    )
  return lines.length === 0 ? '' : `\n\n## 工具约定\n${lines.join('\n')}`
}

/**
 * 上下文系统的自我说明（产品内置）。模型不知道自己的记忆会被摘要降分辨率、
 * 不知道原文全量落盘时，会凭模糊印象猜历史细节、把关键决策只说在对话里——
 * 几轮摘要后决策就蒸发了（turn-127 的教训反哺给系统本身）。
 * one session / 摘要 / 卸载 / 落盘不丢是 core 行为，任何环境都成立，无条件；
 * 检索句条件拼，理由同 toolRules：没注入 bin 的环境说了就是误导。
 */

// 过程汇报（2026-11-18 用户拍板加，措辞过目）：三家对照里 CX/CC 都有、
// SC 缺——50 次工具调用不吭声、到收尾才汇报。两家都用「关键节点」软节奏
// 而非硬次数（硬次数会被「继续处理中」占位句机械满足）；模型行为规则与
// bin 注入无关，无条件。webview 本就展示工具调用，所以点明差异化价值是
// 「线索、判断和去向」，堵住复述命令输出的凑数路径。
const PROGRESS_RULES =
  '动手前一句话说要做什么；连续埋头调用工具时按关键节点插话——发现关键事实（根因、反常数据）、调整方向、或隔了多步没说话，就用一两句讲「已确认什么、接下来干什么」，不要一路沉默到收尾。简短说人话，不凑数：工具命令和输出用户在界面看得到，要报的是线索、判断和去向；这不替代收尾的完整汇报。'

const contextRules = (env: NodeJS.ProcessEnv, lean = false): string => {
  const retrieval =
    env.SIMPLE_CODE_MEMORY !== undefined
      ? '细节模糊时先检索再下结论（宽搜直接 grep memory 的 turns 目录，定位用 "$SIMPLE_CODE_MEMORY" search/show，见工具约定），不要凭印象猜。'
      : ''
  return (
    '\n\n## 上下文与记忆\none session——没有「新会话」，历史连续、全量落盘。' +
    `老对话会被自动摘要降分辨率并卸载到磁盘，原文不丢。${retrieval}` +
    // 摘要按 step 窗口机械切分，横跨窗口边界的事会分进两份摘要——旧份停在
    // 「未完成」、做完的记录落在新份（turn-700 误报熔断未修的教训：引用旧份
    // 的快照当现状）。警示无条件在场：不依赖检索工具，git/notes 是盘上事实
    '摘要按 step 窗口压缩，横跨边界的事会分进两份——旧摘要的「未完成/待办」是窗口结束时的快照，不是现状；凡「做没做过/改没改过」的结论，以 git、notes 为准，别引用摘要下结论。' +
    // 写到哪（2026-10-30）：原句括号里只列 AGENTS.md，用户一让记住就落进去
    // （某真实项目 t78/t8382/t8395 三次被用户撤回）。判据只取产品机制推得出的：
    // AGENTS.md 每轮全价常驻、有额度，note 索引常驻、正文按需——所以默认
    // note，AGENTS.md 只收规则。不列个案类别（本机环境、人物等）：那是一位
    // 用户的取舍，进产品段就成了所有人的规则。CC memdir 同形：「记住」进
    // memory 不进 CLAUDE.md，可从代码推出的不存（memoryTypes.ts）
    '也因此，重要的决策、约定、路径应写进文件——对话会衰减，文件不会。默认写 note（用户让记住某事也一样）；AGENTS.md 只收每轮都得遵守、代码和配置里读不出来的规则（本项目的写项目根 AGENTS.md，跨项目的个人规则写 ~/.simple-code/AGENTS.md）——事实、结论、经过不是规则；代码相关的写代码注释、commit message。' +
    // 上提自 AGENTS.md（t884 拍板）：这两条是产品前提不是用户偏好——原文
    // 全量落盘、捞得回来，所以不必处处加保险，也因此核实的代价很低。合成
    // 一段是因为共享同一个前提；写成动作而非态度是因为态度版在 AGENTS.md
    // 里存在已久，t880 仍连犯两次（凭印象断言 orphan 只能重做、没跑命令
    // 就说产物里没有某句）——「先核实」四个字读了会点头，不改变行为
    '代价可恢复的问题不加机制：多绕一下、多跑一次命令就能补回来的，就让它绕。也因此下结论前先核实——「能不能」跑一次试试，「有没有」grep 一次，别拿印象当事实。' +
    // 求证降级链（2026-09-23 用户提出）：记忆→代码→问用户。前面那些句子管
    // 「查」和「核实」，但没有「问」的出口，也没有「记忆优先于代码」的顺序——
    // 想不起来的人没有模糊感，「不确定时先查」的条件句救不了「不知道自己
    // 不知道」，所以这里写成无条件序列：碰到事就按顺序走。门槛是「两步都过
    // 仍无法确定」才问：任何不确定都问会把问题全踢给用户。skill 同进第一
    // 步（2026-09-23 用户拍板补进，放宽 t264 的「仅点名」）：记忆类回答
    // 「发生过什么」，skill 回答「该怎么做」——不知道怎么做也是不确定的
    // 常见形态，查一次比瞎做便宜
    '碰到不确定的事按此顺序求证：先查记忆（memory 的 turns、note、lesson——之前怎么做的、定过什么、吃过的亏）与 skill（该怎么做），再看代码与 git log（现在是什么样、怎么变成这样的）；两步都过仍无法确定的，停下来问用户，不要用猜测填补。' +
    // 方案检索（2026-10-09 websearch ${ENV} 事故）：求证链的入口是「碰到
    // 不确定的事」，而自信的误判不产生不确定感，条件句拦不住（09-23 注释
    // 「想不起来的人没有模糊感」的另一半）。不列领域清单——事故的领域
    // 词表只是本仓的病历，产品段只写对所有项目成立的形状：动手前拿方案
    // 自己的名词检索，撞的是用户自己项目的经验库，代价一次检索
    '有方案要动手前，先拿方案里的名词（工具名、文件名、机制词）搜一遍教训与 note——这类误判恰恰发生在自信时，与确信与否无关。' +
    // 三条执行纪律（2026-11-05 拍板，对照 CC 的 read-before-modify /
    // verify-before-claim；第三条补「失败 ≥2 次记教训」的读侧对偶——
    // 只写不读，记了也白记。只写对所有项目成立的形状，不列领域词表）
    '报完成前先验证：能跑的（测试、脚本、构建）跑过了再说完成；验证不了的明说未验证与原因，不用「应该可以」包装——已完成与已验证是两件事，没跑过就只说改了什么。' +
    '改文件前先读过它的现状——grep 定位得到行号，看不到行与行的关系；动手前把要改的那段读全，再决定怎么改。' +
    '同一处第二次失败，先查教训与 note 再修——能撞第二次的坑，多半教训里已经记着；失败 ≥2 次记教训的另一半，是失败第二次先读教训。' +
    // 常驻清单（t885 用户提出）：模型只有读了本仓源码才知道「AGENTS.md 每轮
    // 全价」——换个目录就不知道自己在花钱，会往 AGENTS.md 猛写、把该记 note
    // 的塞进常驻区。只写「谁常驻/谁不常驻」的相对关系，不写 2048/30 条这类
    // 参数：数字会变，写进 prompt 就是第二处真相，细节归 DOC（§1 常驻层）
    (lean
      ? '常驻上下文（每轮全价重发）：内建段 + 两份 AGENTS.md 全文；其余正文与依据按需 read。放不进 AGENTS.md 的内容拆进 notes，别硬塞常驻区。'
      : '常驻上下文（每轮全价重发）：内建段 + 两份 AGENTS.md 全文 + 动态记忆索引（每条一行「名字 — 一句话」）；其余正文与依据按需 read。放不进 AGENTS.md 的内容拆进 notes，别硬塞常驻区。') +
    // 〔recall·async〕（touch-cue.ts 动作联想；2026-12-08 recall 瘦身后唯一
    // 被动注入通道）：轮内后到，另起一条 user 消息出现在工具结果之后——
    // 不说明的话会被当成用户插话
    '工具结果之后可能出现〔recall·async〕行：系统按刚执行的命令碰到的文件/程序（行尾标「触及」）为本轮挑出的经验条目（非用户发言），动手改动前先 read 相关的那条。'
  )
}

/**
 * 经验沉淀机制（产品内置）。教训和技能都是盘上的文件约定，**零注入**——
 * 索引职责由文件名/目录名承担，不往 system prompt 里塞 description 清单。
 * 两类机制的触发方不同：教训是模型受挫自发触发（受挫本身就是「该查了」
 * 的信号）；技能由用户点名，或求证链第一步触发（2026-09-23 从「仅点名」
 * 放宽：不确定该怎么做时查 skill 比瞎做便宜）。
 * 写入门槛「失败 ≥2 次后成功」是噪音过滤器：一次成功的常规操作和纯失败
 * 都不值得记（t250 webview 弹层之战的设计沉淀）。
 */
const growthRules = (lessons: string | null, lean = false): string =>
  '\n\n## 经验沉淀\n' +
  // 教训清单（2026-09-17 方案 A）：name 即症状句，看得见才会想起查——
  // 零注入时期实测只写不读（write 60 / read 9），清单把复用链路接回来。
  // 压缩点换新（与 notes 索引同点）：新教训在原文还热时不进清单
  '①教训（name 即症状，调试受挫先对着清单看一眼，查法见工具约定）：' +
  (lessons === null
    ? lean
      ? '用 "$SIMPLE_CODE_NOTE" search 查，未列出不等于不存在。'
      : '见动态记忆索引「教训」节；未列出不等于不存在，NOTE search 可查。'
    : `\n${lessons}\n`) +
  '一件事失败 ≥2 次后终于做成，用 NOTE write --type lesson 记一条（五段内容，front matter 和标题' +
  '自动组装——description 写清治什么症状、什么时候读）。\n' +
  '②技能：用户点名，或不确定该怎么做时查用（求证链的第一步）——项目 `.simple-code/skills/<name>/SKILL.md` 与' +
  '用户 `~/.simple-code/skills/<name>/SKILL.md`（同名时用户级覆盖项目级），' +
  '目录名即名字，按 SKILL.md 内容执行；改项目级 SKILL.md 走 "$SIMPLE_CODE_APPLY_PATCH"，用户级写走 bash 审批。\n' +
  '③note：general 记录结论，lesson 记教训，principle 记有依据的判断，goal 记当前事与目标，wiki 是反思维护的机制词条（读到与代码不符的当场订正）。' +
  '主 agent 在目标/授权内自主管理 goal：goal 记跨请求推进的一条工作线（派出的任务，任务书就是它的任务级目标）——做哪条线就 read 哪条，不做哪条不读；当前请求明确会跨多个请求继续推进一件事而没有对应 goal 时，主动用 NOTE write --type goal 建立，填写事、目标、当前范围与边界、怎样算达到目标。注意：用户说「开启一个 goal 任务」指的是派任务的 goal 模式（$SIMPLE_CODE_TASK --goal，见 bash 工具描述），不是写本类型的 note。' +
  '一次性任务或目标不清楚时不要创建；不把设想当定案、不擅改目标或降低验收。' +
  '暂停/完成改 status: paused/completed。客观验收可自主完成，主观效果须用户确认。' +
  '出现可复用的判断时，先核对原话或其他依据；有依据才主动用 NOTE write --type principle 写 candidate，并记录判断、适用边界与依据。' +
  '不能因为项目没有 principle 或运行了一段时间就创建，也不能把自己的推断写成用户认可；核对原话有认可才改 active，否决改 superseded 并保留依据。' +
  '重要的结论当场 `write` 记一条（一笔记一事，格式与读法见工具约定），' +
  '别指望对话衰减后还记得。记/订正/superseded/merge 自己判断直接做，' +
  '不请示用户——这几库归 agent 管，写错的代价是 superseded，可逆；' +
  'recall/search 撞到内容与现实矛盾的条目（如过时的 note 描述），' +
  '当场订正，不等反思周期。\n' +
  // 常驻推论（t885）：①的 name、③的 description 是索引行，每轮全价重发；
  // 正文只在 read 时才进。模型不知道这个落差时会把力气花在正文、把
  // description 写成标题的同义反复——而那行才是「将来会不会点开」的唯一依据
  (lean
    ? ''
    : '常驻的只是动态记忆索引（名字 — 一句话）：description 与教训 name 写成检索线索，正文、判断与边界一律按需 read。\n')

/**
 * 模型身份的操作事实（产品内置）。模型不知道「用户可以随时换掉自己」时，
 * 遇到能力缺口会硬撑（无视觉的模型拿占位文本糊弄看图请求）而不是说
 * 「切个模型」。切换不重开会话、历史延续——「切到 vision 模型再看这张图」
 * 才是一条真实可行的指令。
 *
 * 条件拼：vscode 宿主才注入 bin（extension.ts activate），CLI 一次性
 * 进程用户中途切不了模型，说了就是误导。
 */
const modelRules = (env: NodeJS.ProcessEnv): string =>
  Object.keys(env).some((k) => k.startsWith('SIMPLE_CODE_'))
    ? '\n\n## 模型与档位\n用户可以随时切换模型与推理档位，切换不重开会话、历史照常延续。' +
      '遇到当前模型的能力缺口（比如看图需要视觉模型），建议用户切换，不要硬撑。'
    : ''

async function* empty(): AsyncIterable<AgentEvent> {}

/** 流首补一个事件（模型切换告知），其余原样透传 */
async function* prepend(
  first: AgentEvent,
  rest: AsyncIterable<AgentEvent>,
): AsyncIterable<AgentEvent> {
  yield first
  yield* rest
}

/**
 * 模型切换告知的消息原文（进 agent 上下文）。webview 回放靠 MODEL_SWITCH_HEAD
 * 前缀识别成分割线并剥掉末句——**改格式要同步 events.ts 的 parseModelSwitch**
 */
export const MODEL_SWITCH_HEAD = '〔系统〕模型已从 '
export const modelSwitchNotice = (from: string, to: string): string =>
  `${MODEL_SWITCH_HEAD}${from} 切换到 ${to}。此前的回复由上一个模型生成。`

/** 日期变更告知（dayNow 与 store.lastTurnDay 同格式）：跨天回来接续
 *  会话时给 agent 显式的「昨天→今天」信号，时间戳只到时:分 */
export const DAY_SWITCH_HEAD = '〔系统〕日期变更'
export const daySwitchNotice = (from: string, to: string): string =>
  `${DAY_SWITCH_HEAD}：上次活动 ${from}，现在是 ${to}，已跨天。`
const weekdayOf = (d: Date): string => '日一二三四五六'[d.getDay()] ?? ''
/** 完整日期锚点：2026-11-3 周一。带年（跨年不歧义）与周几（t210019 拍板） */
export const dayNow = (): string => {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} 周${weekdayOf(d)}`
}

/** for await 提前 break 时也要跑 cleanup——用户关掉面板就是这种情况 */
async function* finallyDo<T>(source: AsyncIterable<T>, cleanup: () => void): AsyncIterable<T> {
  try {
    yield* source
  } finally {
    cleanup()
  }
}

/** 历史末条就是这条用户消息（原话、同图）——续接时原话重发不再追加 */
function sameAsLastUser(messages: readonly Message[], message: Message): boolean {
  const last = messages.at(-1)
  return last?.role === 'user' && JSON.stringify(last.parts) === JSON.stringify(message.parts)
}
