import { z } from 'zod'
import { PROTOCOL_NAMES } from '../llm/registry.ts'

/**
 * 所有对象都 .strict()：未知字段直接报错，不忽略。
 *
 * 理由是配置项拼错（maxToken vs maxTokens）时，忽略等于静默用默认值——用户
 * 以为配了其实没配，而且没有任何迹象。
 * 我们至少要有「未知字段报错」。
 */
const strictObject = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape)

/**
 * 模型能力。默认 false 是保守选择，理由见 design.md §8。
 *
 * **只有 images**，判据见 llm/types.ts 的 Capabilities 注释：本地能力校验
 * 只留给「配错了会污染历史」的那一类，其余交给 API 说话（design.md §724）
 */
const capabilities = strictObject({
  images: z.boolean().default(false),
})

/**
 * 请求偏好。每一项都 optional——模型级要能只覆盖其中一项，
 * 写成有默认值的话就分不清「用户没配」和「用户配成了默认值」
 */
const requestPreferences = strictObject({
  maxTokens: z.number().int().positive().optional(),
  thinking: z.enum(['adaptive', 'disabled']).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  reasoningDisplay: z.enum(['omitted', 'summarized']).optional(),
  /**
   * Anthropic prompt cache 的 TTL 档位（cache_control.ttl）。不配 = 不带 ttl，
   * 走上游默认 5m。最终为 '1h' 时 cacheTtlMs 自动取至少 3600000（load.ts，
   * 否则 5 分钟后照样判过期去压缩，1h 白买）。其他协议忽略此项。
   * 2026-10-12 探针：providerId 140 认 1h（7 分钟后仍命中）；已有 5m 条目的
   * 会话切过去是否会多次 miss，探针受网关路由噪声干扰没定论——切换时看
   * llm_usage，详见 note anthropic-1h-cache-ttl-probe
   */
  cacheTtl: z.enum(['5m', '1h']).optional(),
})

/**
 * 网关要求的额外请求头 / 请求体字段，**按模型配**。
 *
 * 真实需求：有些网关按模型分流，不同模型要带不同的路由参数，
 * `providerId` 是一例。这类字段是网关私有的，没有通用性，
 * 协议层不该认识它，所以做成透传而不是给 `Request` 加字段。
 *
 * 放在模型级不放 provider 级：网关的路由参数天然是按模型分的，配在 provider
 * 上的话同一个 provider 下每个模型都得复制一份，改一个漏一个。
 *
 * 值允许 string / number / boolean，以及一层嵌套对象（Gemini 的 labels 需要）。
 * 嵌套对象仍只能放标量；请求头只允许标量（会转字符串）。
 */
const scalar = z.union([z.string(), z.number(), z.boolean()])
const passthrough = z.record(z.string(), scalar)
const bodyFields = z.record(z.string(), z.union([scalar, z.record(z.string(), scalar)]))

/**
 * 同一个模型的可切换参数预设（t885）。典型用途：网关的同一模型挂多条线路，
 * 某条慢了或不通就在界面上换一条——**换的是线路不是模型**，所以切预设
 * 不清 effort、不剥 reasoning 签名（两者都是 setModel 的行为，见 session.ts）。
 *
 * **只允许覆盖请求参数、头、body 和可选 SDK 调用方式**，`contextWindow` 和 `capabilities` 不在内：窗口
 * 一变，预算与压缩水位全要重算，那是模型的物理属性不是线路属性；能力（是否
 * 支持图片）同理，预设切换不该让历史里的图突然非法。
 *
 * 覆盖是**深合并**：预设只写要改的字段，其余承袭模型本体（`长输出` 只写
 * maxTokens，temperature 之类仍用模型的）。与配置加载「全局→工作区深合并」
 * 同一个精神。
 *
 * 不做全局模板复用（t885 拍板先手写）：等真写烦了再加，那层加上去不破坏
 * 已有配置。
 */
const modelPreset = strictObject({
  claudeAgentSdk: z.boolean().optional(),
  request: requestPreferences.prefault({}),
  headers: passthrough.prefault({}),
  extraBody: bodyFields.prefault({}),
})

const modelSpec = strictObject({
  /** 可选外置调用适配，仅主对话；不改变 anthropic-messages 协议。 */
  claudeAgentSdk: z.boolean().optional(),
  // 必填、不猜。没有默认模型就没有默认窗口；填错的后果是某轮突然 400
  contextWindow: z.number().int().positive(),
  capabilities: capabilities.prefault({}),
  request: requestPreferences.prefault({}),
  /** 额外请求头。键名大小写不敏感，同名会覆盖协议自己的头 */
  headers: passthrough.prefault({}),
  /** 额外请求体字段。**覆盖不了协议自己的字段**，见 protocol.ts 的 mergeBody */
  extraBody: bodyFields.prefault({}),
  /**
   * 可切换的参数预设，键名即界面上显示的名字。空 = 这个模型没有预设，
   * UI 不显示预设下拉（没有的东西不占地方，同 modelRules 的条件拼）。
   * 未选预设时用的是模型本体的参数，界面上叫「默认」——这个词是产品给的，
   * 不占用户的键名（用户仍可自己定义一个叫「默认」的预设，只是没意义）
   */
  presets: z.record(z.string(), modelPreset).prefault({}),
  /**
   * 距上次模型响应超过这个毫秒数，下一次发请求前先把上下文压到 target——
   * 不是因为超预算，是因为 prompt cache 过期了（提案 §12）。
   *
   * **缺省 3 小时，是刻意往大了给的。** 误判两个方向的代价不对称：
   * - 缓存还热却压了：白破一个热缓存 + 全价重付小基数，比不动差 4 倍
   * - 缓存死了没压：全价重付大基数，比不动省得少但方向不错
   * 已知最长的真实 TTL 档位是 Anthropic 的 1h（本项目不用，§12），3h 是它的
   * 3 倍，误判率趋近零；同时仍覆盖 one session 的主要闲置模式——隔夜回来。
   * 想激进一点（比如午休回来也压）就显式配小。
   *
   * per-model 而不是全局：TTL 是厂商/模型属性（Anthropic 默认 5m、OpenAI
   * 自动缓存驱逐时间不定、网关任意），且误配的代价直接是钱
   */
  cacheTtlMs: z.number().int().positive().default(10_800_000),
})

const providerSpec = strictObject({
  protocol: z.enum(PROTOCOL_NAMES as [string, ...string[]]),
  baseUrl: z.url(),
  apiKey: z.string().min(1),
  models: z.record(z.string(), modelSpec),
})

export const bashConfig = strictObject({
  defaultTimeoutMs: z.number().int().positive().default(120_000),
  /** 上限 300s：超过 5 分钟的任务本来就该转后台跑（超时自动转、输出不丢），
   * 前台干等到 10 分钟只是白占一轮工具调用 */
  maxTimeoutMs: z.number().int().positive().default(300_000),
  maxOutputChars: z.number().int().positive().default(16_000),
  killGraceMs: z.number().int().nonnegative().default(3_000),
  // 第一版只实现 none，但枚举现在就留——加沙箱时改的是实现不是配置形状
  sandbox: z.enum(['none']).default('none'),
  envPassthrough: z
    .array(z.string())
    // SIMPLE_CODE_WEBFETCH/SEARCH/APPLY_PATCH/MEMORY 是宿主注入的 bin 路径（web-tools
    // §10）——路径不敏感，模型靠它在 bash 里调网络工具
    .default([
      'PATH',
      'HOME',
      'LANG',
      'LC_ALL',
      'TERM',
      'TMPDIR',
      'SHELL',
      'USER',
      'SIMPLE_CODE_WEBFETCH',
      'SIMPLE_CODE_WEBSEARCH',
      'SIMPLE_CODE_MCP',
      'SIMPLE_CODE_APPLY_PATCH',
      'SIMPLE_CODE_MEMORY',
      'SIMPLE_CODE_NOTE',
      'SIMPLE_CODE_SKILL',
      // LSP 桥（lsp-bridge.ts）：bin 路径 + 桥端口，缺端口则 bin 报
      // 「无 LSP 桥」回落 grep——两个必须成对，只传路径不传端口是半残
      'SIMPLE_CODE_LSP',
      'SIMPLE_CODE_LSP_PORT',
      // 凭据代理（proxy/credential-proxy.ts）：url 型 MCP server 经它访问，
      // 缺这两个 bin 报「无代理」。token 模型可见无妨——挡的是本机其他进程
      'SIMPLE_CODE_PROXY_PORT',
      'SIMPLE_CODE_PROXY_TOKEN',
      // 生图 bin（经上面的凭据代理；VS Code 与终端 sc 都会起代理并注入）
      'SIMPLE_CODE_IMAGEGEN',
      'SIMPLE_CODE_DOC',
      // 派任务（task-trunk 规则 11，vscode task-bridge.ts）：bin 路径 + 桥端口 +
      // token 三个成对，缺任一 bin 报「无任务桥」。只有 VS Code 宿主注入
      'SIMPLE_CODE_TASK',
      'SIMPLE_CODE_TASK_PORT',
      'SIMPLE_CODE_TASK_TOKEN',
      // task_send 互发（loop-interrupt.md 实现项 2）：与上面三个同一个桥
      'SIMPLE_CODE_TASK_SEND',
      // 闹钟（loop-interrupt.md 实现项 3）：与上面同一个桥（路径 env 独立）
      'SIMPLE_CODE_WAKE',
      // 一次性子 agent CLI（extension.ts / cli run.ts）：无任务桥时的并行回落
      'SIMPLE_CODE_SC',
    ]),
})

const webfetchConfig = strictObject({
  defaultTimeoutMs: z.number().int().positive().default(30_000),
  maxTimeoutMs: z.number().int().positive().default(120_000),
  maxOutputChars: z.number().int().positive().default(100_000),
})

/**
 * 视觉转述副模型（vision relay）。主模型无视觉（capabilities.images
 * = false）时，view_image 把图发给它换一段文字描述——主模型不切换、
 * 上下文里只有文字。null = 不转述，view_image 维持占位文本现状。
 * 形态与 memory.summaryModel 相同：string = 当前 provider 下的模型名，
 * { provider, model } = 跨 provider
 *
 * 两处共用这一个形态。对象形态可带 effort 覆盖副模型的推理档位，比主模型
 * 多一档 'none'：openai-chat 不认 thinking，关推理只能发 reasoning_effort
 * =none，而它只对部分端点安全（2026-09-30 实测某端点会 400、另一端点
 * 推理漏进正文），所以不做成默认映射，由用户按端点显式配
 */
export const SIDE_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type SideEffort = (typeof SIDE_EFFORTS)[number]

const sideModelRef = z.union([
  z.string(),
  strictObject({
    provider: z.string(),
    model: z.string(),
    effort: z.enum(SIDE_EFFORTS).optional(),
  }),
])

const retryConfig = strictObject({
  maxAttempts: z.number().int().positive().default(5),
  initialDelayMs: z.number().int().positive().default(2_000),
  backoffFactor: z.number().positive().default(2),
  maxDelayMs: z.number().int().positive().default(60_000),
})

const loopConfig = strictObject({
  // 纯粹防失控的最终保险丝。主会话不设上限，靠上下文窗口和用户打断兜底。
  // 我们保留一个大值：doomLoopGuard 拦精确循环、上下文预算拦膨胀，这里只兜
  // 「渐变式磨洋工」的挂机场景。500→2000（10-31，500 几小时就撞上）→5000
  // （11-01，用户拍板，与段宽 SEGMENT_WIDTH=10000 对齐为单轮 step 上限）。
  maxIterations: z.number().int().positive().default(5000),
  retry: retryConfig.prefault({}),
  /**
   * 流式响应两个数据块之间的最大间隔。超过就中止本次尝试，交给 retry 重发。
   *
   * **口径是「空闲间隔」不是「请求总时长」**。总时长上限
   * 会误杀慢慢吐十分钟的长回答，而空闲超时只在真的不动了的时候触发。
   *
   * 数值取 120 秒，偏小，因为我们**已经真的
   * 挂过一次**（bash 跑完后请求再没回来，进程要手动 kill）。
   *
   * 没有遥测，挂了就是用户干等，所以默认开。
   */
  streamIdleTimeoutMs: z.number().int().positive().default(120_000),
})

const memoryConfig = strictObject({
  /** 用户级与项目级 AGENTS.md 各自的估算 token 上限，不合并计额。 */
  agentsMaxTokens: z.number().int().positive().default(2048),
  /** 以下两键 2026-12-08 起**已废弃**（动态记忆索引取代 note 常驻预算，
   *  方案 §8）：接受不再使用——删掉会让存量配置 strict 校验失败 */
  noteBudgetTokens: z.number().int().positive().default(2100),
  noteRatios: strictObject({
    general: z.number().min(0).max(1).default(0.35),
    lesson: z.number().min(0).max(1).default(0.1),
    principle: z.number().min(0).max(1).default(0.2),
    goal: z.number().min(0).max(1).default(0.35),
  })
    .default({ general: 0.35, lesson: 0.1, principle: 0.2, goal: 0.35 })
    .refine(
      (r) => Math.abs(r.general + r.lesson + r.principle + r.goal - 1) < 1e-8,
      'noteRatios 四类比例之和必须为 1；零比例仅取消该类通常份额，当前 goal 仍完整保留',
    ),
  // 没有 unloadThresholdRatio：触发不再是比例，而是
  // `contextWindow - maxTokens - 安全余量`（run.ts 的 inputBudget）。
  // 比例形式的问题是它把「给输出留多少」藏在一个数字里——0.7 碰巧盖住了
  // 默认 maxTokens，配成 0.95 就直接撞窗口，而那时配置看起来完全合理
  /**
   * 保底区的**比例上限**：保底区 = min(`floorTokens`, 预算 × 这个比例)
   * （2026-09-28 用户拍板由 max 改 min，推翻 compaction-v2 §0.2）。预算
   * 290,000 时 min(16k, 29k) = 16k；小窗口按比例缩（预算 39k → 3.9k）。
   * max 时预算越大保底越大，压缩谷底跟着抬（opus 300k 窗口实测保底 29k）。
   *
   * **键名沿用、语义换了**：原来（proposal §8.3）是「卸载目标压回预算的
   * 这个比例」，默认 0.35——v2 推翻：四趟车（stale/预算/force/任务关闭）
   * 触发即「保底区外全卸」，没有「压回某个比例」的目标，比例改作保底区
   * 的上限，默认 0.10。
   *
   * 基数是预算（`contextWindow - maxTokens - reservedTokens`）不是窗口，
   * 见提案 §10.5。
   */
  unloadTargetRatio: z.number().gt(0).lte(1).default(0.1),
  /**
   * 保底区：最近这么多 token 的原文一个字不动（提案 §11.5 的 ⑤ 区）。
   *
   * **按 token，不按 turn。** 原来是「整个当前 turn」，那不是上限——turn
   * 多大它多大，实测最大的 turn 有 152,125 token（§8.1）。后果是「一个 turn
   * 有 100 个 step 就一条都卸不掉」：`pickOldest` 第一组就撞上保底区直接
   * break。理由和上面拒绝「保 N 个 turn」完全一样，只是当时没推到保底区。
   *
   * 默认 16,000 有依据但**不是实测**：§8.1 的 turn 中位数是 4,563，16,000
   * 装得下 3.5 个中位 turn；按每 step 1,300–3,700 token 算是 4–12 个 step，
   * 够模型知道「我在干什么、刚才那条命令返回了什么」。
   *
   * 按 token 保最近一段的整段原文——按条数收同样是数一个
   * 尺寸不稳定的单位。
   *
   * 调小 = 更省窗口但模型更容易忘记本轮上下文；调大 = 反之。配成比预算还大
   * 就退回改动前的行为（一条都卸不动）。
   */
  floorTokens: z.number().int().positive().default(16_000),
  /**
   * @deprecated 2026-12-12 取消存根缓冲带后已弃用，仅为兼容既有配置文件
   * 保留（写了不报「未知的配置项」），运行时不再读取。
   */
  stubTokens: z.number().int().positive().optional(),
  /**
   * 摘要是否进上下文（2026-11-02 拍板，docs/proposals/summary-on-demand.md）。
   * false = 压缩换召回：上下文只剩「未卸载原文 + 常驻结论段」，索引区
   * 稳态成员不进发请求的装配。摘要照常生成/合并/落盘（cue 的候选面
   * 不变，recall 照常撞）；webview 回放不受影响（独立链路）。实验期
   * 观察（方案 §5 五项）跑一周后定默认值。
   */
  summaryInContext: z.boolean().default(true),
  /**
   * @deprecated 2026-12-12 取消存根缓冲带后已弃用，仅为兼容既有配置文件
   * 保留（写了不报「未知的配置项」），运行时不再读取。
   */
  stubSteps: z.number().int().positive().optional(),
  /**
   * 预算之外再留的 token 数：`预算 = contextWindow - maxTokens - 这个值`。
   *
   * 主要给 **system prompt 和工具定义**留——它们每轮都发，但不在 messages 里，
   * §9.4.1 的用量口径数不到它们。剩下的是估算误差的缓冲。
   *
   * 按「默认值有依据、但允许覆盖」处理。
   *
   * 默认 2000 是自行推断，**没有实测依据**（按 1M 窗口配 13k
   * 的常见比例缩到 128k 窗口取整）。真跑下来发现频繁早卸或仍然撞窗口，调这个值。
   */
  reservedTokens: z.number().int().nonnegative().default(2_000),
  /** 本地 L0 摘要的描述截断长度（session.ts headOf）。卸载的裁剪长度见下面 clip* 键 */
  keepHeadChars: z.number().int().positive().default(300),
  /**
   * 卸载时命令（tool_call.command）**首行**的截断上限（2026-12-12 拍板：
   * 命令只留首行 + 极简占位，输出整块清空——见下面两个弃用键的来历）。
   * 首行留 `cd <项目根> && <cmd>` 的动词与目标就够模型判断要不要捞全文；
   * 120 在 36 字的 `cd` 前缀之后还有 ~80 字正文
   */
  clipCommandChars: z.number().int().positive().default(120),
  /**
   * @deprecated 2026-12-12 输出改为整块清空后已弃用，仅为兼容既有配置文件
   * 保留（写了不报「未知的配置项」），运行时不再读取。此前是 9-28 方案 C
   * 的「输出留头 100 + 尾 100」——真机发现留两头会诱导模型把半截输出当
   * 完整结论用（尾部留着 `1 failed | 424 passed` 就不重跑测试直接下判断），
   * 比全清更危险
   */
  clipOutputHeadChars: z.number().int().positive().optional(),
  /**
   * @deprecated 同上，2026-12-12 输出整块清空后已弃用，仅为兼容旧
   * settings.json 保留
   */
  clipOutputTailChars: z.number().int().positive().optional(),
  /**
   * 工具输入/输出超过这么多字符才裁，**低于就原样留着、一个通知都不加**
   * （提案 §4.2）。默认 0（2026-09-28 由 1000 改）：只要裁完比原文短
   * 就裁——存根的量在几百字的短 I/O 上（实测 8 轮 59 条 bash 的输出中位数
   * 316 字），1000 的门槛让它们一条都不裁。
   *
   * 原默认 1000 的依据（提案 §8.2）：阈值 1000 命中 474/8038 段（5.9%）、
   * 全语料省 18%。那时存根区不常驻（摘要靠水位闸早进场），短 I/O 留着代价
   * 小；位置制下存根区常驻十几轮，账变了。
   *
   * **和 clipCommandChars 是两件事**：这个决定「什么时候动手」，那个决定
   * 「动手后留多少」。两个都得配，因为「多长算长」和「留多少够索引」没有
   * 必然关系。
   */
  clipThresholdChars: z.number().int().nonnegative().default(0),
  /**
   * 索引区（②，全部生效中的摘要）总预算的比例。总预算 =
   * `max(输入预算 × indexRatio, indexMinTokens)`。
   *
   * 2026-12-15 拍板 5% → 3%；2026-12-18 实测 3% 压缩过狠、摘要细节损失明显，
   * 改回 5% 并保留分区预算：238k 预算下配额约 7,140 → 11,900 token，热/温区
   * 也随预算重配（热 8 条/4200、温 12 条/3000）。
   */
  indexRatio: z.number().positive().max(1).default(0.05),
  /**
   * 索引区总预算的绝对下限。小窗口模型按比例可能只剩几百 token，连一次
   * mergeFactor 合并都装不下；6000 给索引区托底（低于 120k 预算时生效，
   * 热/温的 token 上限会先截短保护区，不挤占整个索引区）。
   */
  indexMinTokens: z.number().int().nonnegative().default(6_000),
  /**
   * 一次合并吃几条。**是扇出，不是唯一触发条件**——配额压力由 `indexRatio`
   * 触发，温区保底之外的 L0 溢出也按它成组归并。
   */
  mergeFactor: z.number().int().min(2).default(10),
  /**
   * 温区保底之外的溢出 L0 合并批大小（冷区 L1+ 仍走 `mergeFactor`）。
   * 实际生效取 `min(mergeFactor, overflowMergeFactor)`：默认 5 把温保底外
   * 最多挂起的溢出 L0 从 9 条压到 4 条，缩小温区稳态波动（2026-12-18）。
   */
  overflowMergeFactor: z.number().int().min(2).default(5),
  summaryModel: sideModelRef.nullable().default(null),
  idleSummarizeDelayMs: z.number().int().nonnegative().default(3_000),
  /**
   * 估算低于这个 token 数的 step 不做 L0 摘要，直接留截断存根。
   *
   * 账是这样的：存根 ≈ keepHeadChars 或原文（取小者）+ 归档提示，一两句话的
   * 摘要 ≈ 50-80 token——太短的 step 压缩比接近 1:1，白花一次摘要模型的
   * 调用。0 = 关掉这个过滤，什么 step 都摘。
   */
  summaryMinTokens: z.number().int().nonnegative().default(100),
  /**
   * 单个摘要单位的 token 上限。一个 turn 超过这个量就切成几段
   * （提案 §4.3），每段一次摘要调用。
   *
   * 16,000 的来历是 §1.1 那次**真实**摘要调用：15,031 prompt token 出来的
   * 摘要是好的。24k 超出这个已验证点 60%，摘要质量还成不成立没有实测依据，
   * 不外推。依据的分布是 §8.1：turn 大小 p50=4,563 / p90=51,527 token，
   * **p90 是 p50 的 11 倍**——不切的话大 turn 会整个喂进去，出来就是 §1.3
   * 那种「无内容可提炼」。
   */
  segmentTokens: z.number().int().positive().default(16_000),
  /**
   * 小 turn 攒批的 token 上限。已结束且完全未摘的 turn 不超过这个量时，
   * 向后攒相邻的同类小 turn，累计到上限或最多 8 轮合成一条 L0——避免
   * 每轮只有几百 token 的对话也一条一摘、索引被外壳开销吃满。
   * 超过上限的大 turn 仍按 segmentTokens 单独切段。0 = 关闭攒批。
   */
  turnBatchTokens: z.number().int().nonnegative().default(2_000),
  /**
   * 热区固定保留最近几条 L0 展开叶子正文，其余只给键。
   *
   * 2026-12-15 拍板改成固定条数、去掉成批降级（避免 8～17 摆动）；12-18 改回
   * 5% 预算后恢复 8 条：实测真实叶子全文约 350–650 token/条，原 1800 上限
   * 只装得下 2–3 条，故 hotTokens 提到 4200 让热区 8 条基本装得下。
   */
  hotLeaves: z.number().int().nonnegative().default(8),
  /** 热区 token 阈值：最新 L0 从新到旧取，条数与 token 先到上限者为准 */
  hotTokens: z.number().int().positive().default(4_200),
  /**
   * 温区保底条数：最新 L0（扣掉热区）里受保护、预算压力下不参与合并的条数。
   * 溢出的老 L0 才是 L0 合并的原料。
   */
  warmLeaves: z.number().int().nonnegative().default(12),
  /**
   * 温区保底 token 阈值：与 warmLeaves 先到上限者为准。12-18 2400 → 3000：
   * 实测真实键大小差异大，2400 在有的项目只保护得到 6–10 条。
   */
  warmTokens: z.number().int().positive().default(3_000),
  /**
   * @deprecated 2026-12-15 热区改固定条数后成批降级不再读取，仅为兼容既有配置
   * 保留（写了不报「未知的配置项」）。
   */
  demoteBatch: z.number().int().positive().optional(),
})

const recallConfig = strictObject({
  /**
   * on（默认，2026-12-09 用户拍板「动作联想默认是开的」）：动作联想
   * （touch-cue.ts）跑满——2026-12-08 recall 瘦身后这是唯一被动注入通道。
   * off / shadow：都不算（零开销）——shadow 原是「算+落库不渲染」的观察
   * 档，瘦身后 touch 只认 on，行为与 off 相同，仅为存量配置 strict 校验保留
   */
  mode: z.enum(['off', 'shadow', 'on']).default('on'),
  /** 以下四键**已废弃**：halfLife/window（2026-10-14 n-gram 引擎退役）、
   *  topK（2026-12-08 选择器撤）——接受不再使用，删掉会让存量配置 strict
   *  校验失败 */
  halfLife: z.number().positive().default(10),
  window: z.number().int().positive().default(30),
  topK: z.number().int().positive().default(2),
  dedupTurns: z.number().int().positive().default(5),
})

export const configSchema = strictObject({
  // JSON 没有注释语法，但配置文件本来就该能写说明。放行这两个约定键——
  // 它们不削弱拼错检测：写错的字段名不会正好是 $comment
  $schema: z.string().optional(),
  $comment: z.union([z.string(), z.array(z.string())]).optional(),

  // 五项必填的前两项。没有默认 provider、没有默认 model（CLAUDE.md §1.2）
  provider: z.string().min(1),
  model: z.string().min(1),
  providers: z.record(z.string(), providerSpec),
  /** 外置 npm 安装根目录，仅用户级可信配置；未启用模型时不加载。 */
  claudeAgentSdkPath: z.string().min(1).optional(),
  request: requestPreferences.prefault({}),
  bash: bashConfig.prefault({}),
  webfetch: webfetchConfig.prefault({}),
  visionModel: sideModelRef.nullable().default(null),
  // 生图（$SIMPLE_CODE_IMAGEGEN，docs/proposals/imagegen.md）：写法同 visionModel
  // 的对象形式，但 model 不必登记在 provider.models 里——它不是对话模型，没有
  // 上下文窗口可填；provider 只借 baseUrl/apiKey。只由宿主凭据代理读（全局级）
  imageModel: strictObject({ provider: z.string(), model: z.string() }).nullable().default(null),
  // agent 派任务可选的模型（task-trunk 规则 14）：$SIMPLE_CODE_TASK --model 只能从
  // 这里选，--models 列出；use 是给 agent 看的一句用途。不配 = 派任务只用配置默认。
  // provider/model 必须已登记（load.ts checkTaskModels），effort 同主模型档位
  taskModels: z
    .array(
      strictObject({
        provider: z.string(),
        model: z.string(),
        effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
        use: z.string().min(1),
      }),
    )
    .default([]),
  loop: loopConfig.prefault({}),
  memory: memoryConfig.prefault({}),
  // recall 被动提示（docs/proposals/recall.md）：mode=on（默认）时动作联想
  // 跑满，off/shadow 不算——三档语义见 recallConfig。cues 表的 TF-IDF 写入方
  // 2026-10-14 已退役，历史行只在 on 时渲染
  recall: recallConfig.prefault({}),
})

export type Config = z.infer<typeof configSchema>
export type ProviderSpec = z.infer<typeof providerSpec>
export type ModelSpec = z.infer<typeof modelSpec>
export type ModelPreset = z.infer<typeof modelPreset>
export type RequestPreferences = z.infer<typeof requestPreferences>
export type BashConfigShape = z.infer<typeof bashConfig>
