import type { Message, Part } from '../llm/types.ts'

/** 裁剪的三个旋钮。两个 number 挨着放太容易传反，收成对象 */
export type ClipOptions = {
  /** 超过这么多字符才动手。低于它原样保留，**一个通知都不加** */
  threshold: number
  /** 命令首行的截断上限。输出整块清空（见 clipOutput），用不到它 */
  keepHeadChars: number
  /**
   * 卸载同时把 reasoning part 整块丢弃（compaction-v2 §0.3，2026-09-24
   * 重开 t444 的否决项）。老轮的推理对当前决策没有价值，却是存根区的
   * 头号质量（实测每轮 4.36k → 1.05k，-76%）。原文在 turns 归档里，
   * cat 得回来。
   *
   * **当前工具轮（pending tool loop）必须传 false**：anthropic 续发
   * tool result 时要求带 thinking 的 assistant 消息原样在场（配对底线，
   * 官方 `clear_thinking` 策略同样只保最后一轮）。调用方（run.ts）按「最后一条
   * user 消息之后」划界
   */
  dropReasoning?: boolean
}

/** 工具输出整块清空后的占位（2026-12-12 拍板）。命令侧的尾巴共用这一字面量 */
const CLEARED_OUTPUT = '# [已卸载]'

/**
 * 卸载：把**超过阈值**的工具输入输出换成极简存根——命令留首行，输出
 * 整块清空（2026-12-12 拍板）。
 *
 * **只裁工具的 input 和 output，别的一个字不动**——提案 §0 / §4.2 的原话，
 * §11.4 把它落地。这个函数一度还做两件多余的事，都撤了：
 *
 * - **对话文本不再裁。** 原来裁，理由是「文本不裁 → `pickOldest` 算出
 *   `saved <= 0` → 这条永远选不中 → 它所在的 step 永远不标 unloaded →
 *   摘要永远不生效」。§11.5 把出局判据从「省不省得到」换成「在不在保底区外」
 *   之后，那条因果链断了：短消息裁不动照样出局。
 * - **reasoning 整块丢弃**（2026-09-24 重开，compaction-v2 §0.3）：一度
 *   反过来（「reasoning 不再整块删」），但那是摘要进场还靠水位闸的年代——
 *   位置制下存根区常驻几十轮，reasoning 全量回传成了存根区的头号质量
 *   （每轮 4.36k，占 76%）。design.md §9.9 原文就是「卸载时整块丢弃」，
 *   代码漂移过一次，这次收敛回文档。anthropic 侧丢弃是官方支持的操作
 *   （`clear_thinking_20251015` 同思路）；openai 侧 `reasoning_content`
 *   本来就是输出侧扩展字段，不要求回传历史。
 *
 * 阈值（clipThresholdChars）默认 0：位置制下存根只在 L0 进场前极短过渡，
 * 短 I/O 留着的代价大于收益（原默认 1000 的实测背景见 schema.ts 该键注释）。
 *
 * **只截断字符串字段的值，绝不改对象结构。** 这是整个卸载能成立的前提：
 * 把 `tool_call.input` 整个换成一个摘要字符串的话，类型从 object 变 string，
 * 破坏工具 schema——模型下一轮就看不懂那条历史了。
 *
 * 原文在这之前就已经写进归档（`turns/<桶>/turn-NNNNNN.jsonl`，`store.save`
 * 对每条没写过的消息都追加，与卸载无关），裁掉不丢内容。存根上**不再写
 * 归档路径**（2026-12-12 拍板）：模型抄错存根会把路径拼进新命令污染执行，
 * 指路的活交给摘要行的「详情：」（renderSummary 折叠后的路径清单）——
 * 取消缓冲带后存根只是进场前的极短过渡形态。
 *
 * 纯函数，不碰数据库、不碰文件。调用方负责先把原文标记落库。
 */
export function unloadMessage(msg: Message, opts: ClipOptions): Message {
  const drop = opts.dropReasoning === true
  return {
    ...msg,
    parts: msg.parts

      .filter((part) => !(drop && part.type === 'reasoning'))
      .map((part) => unloadPart(part, opts)),
  }
}

function unloadPart(part: Part, opts: ClipOptions): Part {
  if (part.type === 'tool_result') return { ...part, output: clipOutput(part.output, opts) }
  if (part.type === 'tool_call') return { ...part, input: clipCommand(part.input, opts) }
  // text / reasoning / image 一律原样穿过，见上面的注释
  return part
}

/**
 * `cat > src/auth.ts <<EOF ... 500行 ... EOF` 这种命令能有几万字符，比大多数
 * tool_result 都大（§9.4），所以 command 也要裁。
 *
 * 但**只动 command 这一个字段的值**：`cwd`/`timeout` 是几十字节，不值得动；
 * `id`/`name` 在 part 上不在 input 里，配对和分发要用，更不能动。
 */
function clipCommand(input: unknown, opts: ClipOptions): unknown {
  if (typeof input !== 'object' || input === null) return input
  const command = (input as { command?: unknown }).command
  if (typeof command !== 'string') return input
  return { ...input, command: clipShell(command, opts) }
}

/**
 * 裁命令（tool_call.command）：**只留首行**（截到 keepHeadChars 上限）+
 * 极简占位（2026-12-12 拍板）。
 *
 * 首行承载 `cd <根> && <cmd>` 的动词与目标，desc 说了「干什么」，模型凭
 * 这两样足以判断要不要去归档捞全文；第二行起（heredoc 正文、管道续行）
 * 整段丢弃——留着半截多行比只有一行更诱导模型照着形状续写。
 *
 * notice 带 `#` 前缀且独占一行，来自 2026-08-27 的真实事故
 * （`stub-leak.test.ts` 有完整记录）：模型照着历史里没写完的 heredoc
 * 形状续写，把 notice 当内容带出来——带 `#` 被抄走也是 no-op。只留首行后
 * 断口天然落在行边界上，不再需要单独对齐。
 */
function clipShell(text: string, opts: ClipOptions): string {
  if (text.length <= opts.threshold) return text
  if (isStubbed(text)) return text
  const firstNl = text.indexOf('\n')
  const firstLine = firstNl >= 0 ? text.slice(0, firstNl) : text
  const head =
    firstLine.length > opts.keepHeadChars ? firstLine.slice(0, opts.keepHeadChars) : firstLine
  const clipped = `${head}\n${CLEARED_OUTPUT}`
  return clipped.length < text.length ? clipped : text
}

/**
 * 裁工具输出：**整块清成极简占位**（2026-12-12 拍板，推翻 9-28 方案 C 的
 * 「头 100 + 尾 100」——真机发现留两头会诱导模型把半截输出当完整结论用：
 * 尾部留着 `1 failed | 424 passed` 它就不重跑测试直接下判断，grep 列表
 * 留着头几条它就当全部命中）。要么全文（在归档里，摘要行的「详情：」指路），
 * 要么没有。
 *
 * 占位必须整串恰好是 `# [已卸载]`（无前导内容、无换行）——isStubbed 的
 * 第 ① 形态按它锚定，幂等（已是占位的再裁一遍原样返回）靠它成立
 */
function clipOutput(text: string, opts: ClipOptions): string {
  if (text.length <= opts.threshold) return text
  if (isStubbed(text)) return text
  return CLEARED_OUTPUT.length < text.length ? CLEARED_OUTPUT : text
}

/**
 * 尾部是不是已经挂着卸载提示。**裁剪必须幂等**：存根作为 live 消息留在
 * context 里（下次 save 重插），下一轮预算又超时 pickOldest 会再次挑中它
 * ——不判这一下的话 notice 逐轮叠加（`\n[已卸载A]\n[已卸载A]…`），头部
 * 提取按「\n[已卸载」切、webview 的存根判定按行尾锚定，都只认一段。
 *
 * 真实库里叠到过 10 层，33,937 行受害，`cleanup.ts` 是去收拾那批的。
 *
 * 四种形态都认（正则两个分支）：
 * ① 整块清空的输出：整串恰好 `# [已卸载]`（2026-12-12 起，clipOutput 产物）；
 * ② `…\n# [已卸载]`——命令新形态（首行 + 占位），以及 12-12 当天
 *   be0e2f0 过渡期落库的「头 + 省略行 + 尾 + 占位」同以它结尾；
 * ③ 旧 shell 版 `\n# [已卸载，完整内容见 …]`；
 * ④ 旧文本版 `\n[已卸载，完整内容见 …]`——库里存着大量老存根，判错就会被
 *   重新裁一遍、再叠一个通知上去。
 *
 * 边界：占位必须**独占一行**（`^` 或前面是 `\n`）且收尾——`说明 # [已卸载]`
 * （字样在单行正文末尾、前面是空格不是换行）**不是**存根。接受的误伤：
 * 多行正文恰好以整行 `# [已卸载]` 结尾的会被当存根跳过——后果保守
 * （少裁一条，预算估算如实反映），且这个模式在 headOfStep 和 webview
 * 那头同样只能按文本判，没有更准的信号可统一
 */
export const isStubbed = (text: string): boolean =>
  /^(?:# \[已卸载\]|[\s\S]*\n#? ?\[已卸载(?:，完整内容见 [^\]]*)?\])$/.test(text)
