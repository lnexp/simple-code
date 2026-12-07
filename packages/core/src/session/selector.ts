/**
 * recall 选择器（docs/proposals/recall-llm-selector.md）：把 lesson/note/
 * 技能与笔记的索引行和本轮交互交给副模型，让它挑「动手前该先读」的几条。
 * 纯函数 + 读文件；发请求、落库、注入时机在 session.ts / run.ts。
 *
 * ## 为什么不是 n-gram
 *
 * 索引行的词面是机制词（envPassthrough/白名单/成对改），用户问的是口语
 * （「exaApiKey 能用环境变量吗」）——零碰撞（t16757）。这是词面漂移，
 * idf/BM25 调不掉；读得懂语义的选择器才接得住。n-gram 继续管 summary 头
 * （cue.ts），两通道分家不抢名额。
 *
 * ## 选择器可以答「无」
 *
 * 这比「选得准」更重要：大多数轮本就不该浮出任何经验，n-gram 被迫填满
 * K 个名额的噪声（狼来了）从根上没了。
 */
import type { Message, Request } from '../llm/types.ts'
import { decayCutoff } from '../tools/decay.ts'
import { type NoteFile, scanNoteFiles } from '../tools/note-files.ts'
import { noteFileSignal } from '../tools/note-library.ts'
import { listSkills } from '../tools/skill.ts'
import { noteEligible } from './note-budget.ts'

export type SelectorCandidate = {
  kind: 'lesson' | 'note' | 'principle' | 'goal' | 'wiki' | 'skill'
  name: string
  text: string
}

/** 每轮最多浮出几条。可以是 0 */
export const SELECTOR_TOP_K = 3
/** 上一条 assistant 回复取末尾多少字（拍板①：动手轮的用户消息常是「可以，开始吧」） */
export const SELECTOR_CONTEXT_CHARS = 1500

const textOf = (m: Message): string =>
  m.parts
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('\n')
    .trim()

/**
 * 上一轮的收尾回复 = **最后一条有文字的** assistant（拍板①：方案名词在它
 * 里面）。不能只取最后一条 assistant：被打断的轮以纯 tool_call 收尾，取到
 * 空串——10-12 历史评测 t16629「这次我执行了」、t16646「你来帮我配置」
 * 因此只剩一句话可看，两轮都漏选
 */
export function previousReply(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'assistant' && textOf(m) !== '') return textOf(m)
  }
  return ''
}

const READ_CMD = /\$\{?SIMPLE_CODE_(LESSON|NOTE|SKILL|EVENT)\}?"?\s+([^;|&\n]+)/g

/** 不带 --type 的 NOTE read 按名字跨类型解析（note-files.ts resolveNoteFile）：恰好
 *  一个类型有这个名字、且同类内容不冲突才读得到，否则 read 报错、什么也没读到。命令
 *  文本看不出结果，按当前文件照同一规则解析——读不到的不算在场，免得两类同名时
 *  两条都被当成读过、整轮不再推 */
function untypedNoteKeys(files: NoteFile[], name: string): string[] {
  const matches = files.filter((f) => f.name === name)
  if (matches.length !== 1 || matches[0]!.conflict) return []
  const type = matches[0]!.type
  return [`${type === 'general' ? 'note' : type}:${name}`]
}

function readKeys(kind: string, args: string, untyped: (name: string) => string[]): string[] {
  const words = args.replace(/["']/g, '').trim().split(/\s+/)
  const index = words.indexOf('--type')
  const type = index >= 0 ? words[index + 1] : undefined
  if (index >= 0) words.splice(index, 2)
  if (words[0] !== 'read' || !words[1]) return []
  if (kind === 'NOTE' && !type) return untyped(words[1])
  const resolved = kind === 'NOTE' && type && type !== 'general' ? type : kind.toLowerCase()
  return [`${resolved}:${words[1]}`]
}

/**
 * 在场消息里 bash 已经 read 过的条目（kind:name）——正文就在上下文里，
 * 再注入一次只是重复（2026-10-12：同 3 条 recall note 连续 4 轮注入）。
 * root 只给不带 --type 的 NOTE read 解析用，有这种 read 时才扫一次 notes
 */
export function readInContext(messages: Message[], root: string): Set<string> {
  const out = new Set<string>()
  let files: NoteFile[] | undefined
  const untyped = (name: string) => {
    files ??= scanNoteFiles(root)
    return untypedNoteKeys(files, name)
  }
  for (const m of messages)
    for (const p of m.parts) {
      if (p.type !== 'tool_call' || p.name !== 'bash') continue
      const command = (p.input as { command?: unknown } | null)?.command
      if (typeof command !== 'string') continue
      for (const [, kind, args] of command.matchAll(READ_CMD)) {
        for (const key of readKeys(kind!, args!, untyped)) out.add(key)
      }
    }
  return out
}

/**
 * 三库全量，**常驻的也算**（2026-10-12 拍板②）：t16757 的教训名字本来就
 * 在常驻清单里，没被查是因为列着没人看——动手时刻点名提醒，常驻行同样有用。
 * 作废的 note 不进：选中它等于把被推翻的结论递回来
 *
 * 每类内按**诞生时间旧→新**：新条目落在本节末尾，前面的字节不动（副模型
 * 前缀缓存）。不用 note 的 LRU——读一次就挪位置
 */
export function loadSelectorCandidates(root: string): SelectorCandidate[] {
  const out: SelectorCandidate[] = []
  const byCreated = (
    a: { name: string; created?: string | undefined },
    b: { name: string; created?: string | undefined },
  ) => (a.created ?? '').localeCompare(b.created ?? '') || a.name.localeCompare(b.name)
  for (const c of scanNoteFiles(root)
    .filter(noteEligible)
    .map((n) => ({ ...n, created: n.meta.created }))
    .sort(byCreated)) {
    const signal = noteFileSignal(c)
    if ((c.type === 'general' || c.type === 'lesson') && signal !== null && signal < decayCutoff())
      continue
    out.push({
      kind: c.type === 'general' ? 'note' : c.type,
      name: c.name,
      text: c.meta.description ?? '',
    })
  }
  for (const line of listSkills(root)) {
    // 只认「name  [项目|用户]  描述」行（与 searchSkills 同判据）：空库提示
    // 和尾行「可选组件（未随包）…」不是 skill——曾被拆成名为
    // 「可选组件（未随包）：agent-browser」的候选
    const m = line.match(/^(\S+) {2}\[(?:项目|用户)\] {2}(.*)$/)
    if (m) out.push({ kind: 'skill', name: m[1]!, text: m[2]! })
  }
  return out
}

const SELECTOR_SYSTEM = `你是经验库的检索选择器。第一条消息是经验库索引：
- 【lesson 教训】每行「名字 — 描述」：踩过的坑
- 【note 结论】每行「名字 — 描述」：拍板过的决策和事实
- 【principle 原则】判断依据与适用条件，已生效
- 【goal 目标】正在推进或仍有效的目标，查依据不等于切换当前目标
- 【skill 技能】每行只有名字：某类操作的做法手册
第二条消息是对话的最新交互（上一条助手回复的末尾 + 用户的新消息）。

任务：挑出与助手接下来要做的事可能相关的条目，最多 ${SELECTOR_TOP_K} 条。没有相关的就只输出一个字「无」。

输出格式：每行一个名字，从索引里原样照抄；若不同类别同名，加类别消歧（如 principle name）。不要编号或解释。
最后再输出一行「关键词: k1, k2, ...」：3~6 个能检索历史摘要库的关键词——具体专名、报错原文、技术名词、任务名（中英文均可），不要「类型/内容/问题」这类到处都有的泛词。用户消息是短确认语（可以/继续/提交吧）时，从上一条回复提取当前任务的主题。完全没有具体工作内容就留空：关键词: 

两个任务独立：经验库没有相关的输出「无」也要给关键词；经验库有相关的也要给关键词。`

const SECTION_HEAD = {
  principle: '【principle 原则】',
  goal: '【goal 目标】',
  wiki: '【wiki 词条】',
  lesson: '【lesson 教训】',
  note: '【note 结论】',
  skill: '【skill 技能】',
} as const

/**
 * 两条 user 消息：索引一条（跨轮稳定前缀，走副模型的 prompt cache）、交互
 * 一条（每轮只有它变）。索引分节，lesson/note 带描述，skill 只给名字
 * ——2026-10-12 同 30 轮评测：输入 38.7k→16.2k 字，skill 噪声消失
 * （notes/recall-llm-selector-pending）
 */
export function buildSelectorRequest(
  candidates: SelectorCandidate[],
  query: { user: string; previous: string },
  base: Omit<Request, 'messages' | 'system' | 'tools'>,
): Request {
  const index = (['lesson', 'note', 'principle', 'goal', 'wiki', 'skill'] as const)
    .map((kind) => {
      const lines = candidates
        .filter((c) => c.kind === kind)
        .map((c) =>
          kind !== 'skill' ? `${c.name} — ${c.text.replace(/\s+/g, ' ').trim()}` : c.name,
        )
      return lines.length === 0 ? '' : `${SECTION_HEAD[kind]}\n${lines.join('\n')}`
    })
    .filter(Boolean)
    .join('\n\n')
  const previous =
    query.previous.length > SELECTOR_CONTEXT_CHARS
      ? `…${query.previous.slice(-SELECTOR_CONTEXT_CHARS)}`
      : query.previous
  const turn = [
    previous ? `【上一条助手回复（末尾）】\n${previous}` : '',
    `【用户新消息】\n${query.user}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  return {
    ...base,
    system: SELECTOR_SYSTEM,
    tools: [],
    thinking: 'disabled',
    messages: [index, turn].map((text) => ({
      role: 'user' as const,
      parts: [{ type: 'text' as const, text }],
    })),
  }
}

/**
 * 模型返回 → 候选。只认索引里真有的名字（编造的丢掉），按出现顺序去重、
 * 截到 K 条。模型不总是听话：容忍列表符号/编号/反引号和顺手带上的类别词，
 * 不容忍改写名字——名字是 read 的入口，错一个字就读不到。
 *
 * 空白切出的词之外，再从词里抠出名字字符的连续段：模型常把名字用「、」连写
 * （a、b、c）、前置「相关条目：」、或直接粘在中文上（对比client-repo-location），
 * 只按空白切一个都认不出、整轮零推送——2026-11-20~26 recall-unparsed 106 条里
 * 18 条是这种。名字字符取 [A-Za-z0-9._-]：当时三项目 1004 个条目名全在其中；
 * 名字本身含别的字符时，整词匹配那条路照旧
 */
const NAME_RUN = /[A-Za-z0-9._-]+/g
export function parseSelection(raw: string, candidates: SelectorCandidate[]): SelectorCandidate[] {
  const out: SelectorCandidate[] = []
  for (const line of raw.split('\n')) {
    const words = line
      .replace(/[`*]/g, ' ')
      .replace(/^\s*(?:[-•]|\d+[.、)])\s*/, '')
      .trim()
      .split(/\s+/)
    const tokens = words.flatMap((w) => [
      w,
      ...(w.match(NAME_RUN) ?? []).map((r) => r.replace(/^\.+|\.+$/g, '')),
    ])
    const kindWord = tokens.find((w) => w in SECTION_HEAD)
    for (const word of tokens) {
      const hit =
        candidates.find((c) => c.name === word && c.kind === kindWord) ??
        (candidates.filter((c) => c.name === word).length === 1
          ? candidates.find((c) => c.name === word)
          : undefined)
      if (hit && !out.includes(hit)) out.push(hit)
    }
  }
  return out.slice(0, SELECTOR_TOP_K)
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n)}…`)

/** 成品行。标记与 n-gram 的〔recall〕区分：模型要知道这是轮内后到的、另一种来源 */
export function renderSelection(picked: SelectorCandidate[]): string[] {
  return picked.map(
    (c) => `〔recall·async〕${c.kind} ${c.name} — ${clip(c.text.replace(/\s+/g, ' ').trim(), 80)}`,
  )
}

/** 解析「关键词:」行。body 是剥掉该行后的剩余——关键词可能恰好等于某个
 *  索引名字（如 PrefixBrokenError），不剥掉会混进 parseSelection 被当成选择。
 *  关键词取第一行，body 剥**所有**关键词行：模型偶尔把整段答复写两遍
 *  （recall-unparsed t8549/t22074「无\n关键词:…\n无\n关键词:…」），第二行
 *  留在 body 里，parseSelection 抠名字时会把它当成选择 */
const KEYWORD_LINE = /^[ \t>*-]*(?:\*\*)?(?:关键词|keywords?)(?:\*\*)?[ \t]*[:：][ \t]*(.*)$/im
const KEYWORD_LINES = new RegExp(KEYWORD_LINE.source, 'gim')
export function parseKeywords(raw: string): { body: string; keywords: string[] } {
  const m = raw.match(KEYWORD_LINE)
  if (m === null) return { body: raw, keywords: [] }
  const keywords = m[1]!
    .split(/[,，、;；]+/)
    .map((k) => k.trim().replace(/[。."'，]+$/, ''))
    .filter((k) => k.length >= 2 && k.length <= 40)
  return { body: raw.replace(KEYWORD_LINES, ''), keywords: [...new Set(keywords)].slice(0, 8) }
}
