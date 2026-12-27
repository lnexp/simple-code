import { describe, expect, it } from 'vitest'
import { stripImagesWhenUnsupported } from '../src/llm/resizer.ts'
import type { Message, Request } from '../src/llm/types.ts'
import { regionSizes, regionsEstimate, usageRatio } from '../src/loop/regions.ts'
import {
  PROJECT_AGENTS_SECTION_LEAD,
  USER_AGENTS_SECTION_LEAD,
} from '../src/loop/system-sections.ts'
import { estimateTokens } from '../src/loop/tokens.ts'
import { DYN_INDEX_SECTION_HEADER } from '../src/tools/dyn-index.ts'

/**
 * 四个区的记账（提案 §13）。**这是纯诊断口径**，不参与任何运行时判断——
 * 所以这里测的只有一件事：**每条消息进的是不是它该进的那个区**。
 *
 * 每条都有对照组：分类是按文本形状认的（`<历史摘要` / 卸载标记），
 * 一个「都算进 ④」的实现照样能让「总数对得上」那种断言全绿。
 */

const request = (messages: Message[], over: Partial<Request> = {}): Request => ({
  model: 'm',
  maxTokens: 100,
  thinking: 'disabled',
  effort: 'high',
  reasoningDisplay: 'omitted',
  system: '',
  tools: [],
  messages,
  ...over,
})

const text = (t: string): Message => ({ role: 'user', parts: [{ type: 'text', text: t }] })

const stub = (archive: string): Message => ({
  role: 'tool',
  parts: [
    {
      type: 'tool_result',
      toolCallId: 'c1',
      output: `ls 的前几行\n# [已卸载，完整内容见 ${archive}]`,
      isError: false,
    },
  ],
})

describe('四个区的记账', () => {
  it('摘要进 ②、存根进 ③、其余进 ④', () => {
    const sizes = regionSizes(
      request([
        text('<历史摘要 turn=1-10>\n摘要：改了鉴权\n</历史摘要>'),
        stub('.simple-code/memory/turns/turn-000001.jsonl'),
        text('你来继续实现'),
      ]),
    )
    expect(sizes.warm).toBeGreaterThan(0)
    expect(sizes.stub).toBeGreaterThan(0)
    expect(sizes.live).toBeGreaterThan(0)
  })

  it('**对照组：三条内容一样、只有形状不同 → 分到三个区**', () => {
    // 上一条只断言了「三个都非零」，一个「按顺序轮流塞」的实现也能过。
    // 这条钉死的是「决定进哪个区的是形状本身」：把摘要标签去掉、把卸载标记
    // 去掉，同一段文字就整体挪到 ④
    const body = '改了鉴权'
    const asSummary = regionSizes(request([text(`<历史摘要 turn=1-10>\n${body}\n</历史摘要>`)]))
    expect(asSummary.warm).toBeGreaterThan(0)
    expect(asSummary.live).toBe(0)

    const asPlain = regionSizes(request([text(`<历史索引 step=1-10>\n${body}\n</历史索引>`)]))
    expect(asPlain.warm).toBe(0)
    expect(asPlain.live).toBeGreaterThan(0)
  })

  it('**存根标记一去掉就回 ④**——认的是标记，不是「这条是 tool_result」', () => {
    const stubbed = regionSizes(request([stub('turns/turn-000001.jsonl')]))
    expect(stubbed.stub).toBeGreaterThan(0)
    expect(stubbed.live).toBe(0)

    const intact: Message = {
      role: 'tool',
      parts: [{ type: 'tool_result', toolCallId: 'c1', output: 'ls 的前几行', isError: false }],
    }
    const whole = regionSizes(request([intact]))
    expect(whole.stub).toBe(0)
    expect(whole.live).toBeGreaterThan(0)
  })

  it('新极简存根（2026-12-12 起 `# [已卸载]`，不挂路径）也进 ③', () => {
    const minimal: Message = {
      role: 'tool',
      parts: [
        {
          type: 'tool_result',
          toolCallId: 'c1',
          output: 'ls 的前几行\n# [已卸载]',
          isError: false,
        },
      ],
    }
    expect(regionSizes(request([minimal])).stub).toBeGreaterThan(0)
    expect(regionSizes(request([minimal])).live).toBe(0)
  })

  it('整块清空的输出（2026-12-12 拍板：整串就是 `# [已卸载]`，无正文）也进 ③', () => {
    const cleared: Message = {
      role: 'tool',
      parts: [{ type: 'tool_result', toolCallId: 'c1', output: '# [已卸载]', isError: false }],
    }
    expect(regionSizes(request([cleared])).stub).toBeGreaterThan(0)
    expect(regionSizes(request([cleared])).live).toBe(0)
  })

  it('被裁的是 tool_call.command 时也算 ③', () => {
    // 长 heredoc（`cat > x <<EOF`）会被裁在 command 上，而不是输出上（§9.4）。
    // 只认 tool_result 的话，这类整条掉进 ④，看起来像是「卸载没省到东西」
    const call: Message = {
      role: 'assistant',
      parts: [
        {
          type: 'tool_call',
          id: 'c1',
          name: 'bash',
          input: { command: "cat > a.ts <<'EOF'\n# [已卸载，完整内容见 turns/t.jsonl]" },
        },
      ],
    }
    expect(regionSizes(request([call])).stub).toBeGreaterThan(0)
    expect(regionSizes(request([call])).live).toBe(0)
  })

  it('存根消息**整条**进 ③，配对用的那些 part 不摊回 ④', () => {
    const message: Message = {
      role: 'tool',
      parts: [
        stub('turns/t.jsonl').parts[0] as Message['parts'][number],
        { type: 'text', text: '这段没被裁' },
      ],
    }
    expect(regionSizes(request([message])).live).toBe(0)
  })

  it('① 只数 system 和工具定义，跟 messages 无关', () => {
    const tools = [{ name: 'bash', description: '跑命令', parameters: { type: 'object' } }]
    // 空 tools 序列化出来是 `[]`，1 token，不是 0——测的是「有消息也不涨」
    const empty = regionSizes(request([]))
    const withMessages = regionSizes(request([text('一段很长很长的用户消息'.repeat(20))]))
    expect(withMessages.overhead).toBe(empty.overhead)

    const withSystem = regionSizes(request([], { system: '你是一个编码助手' }))
    expect(withSystem.overhead).toBeGreaterThan(empty.overhead)
    expect(regionSizes(request([], { tools })).overhead).toBeGreaterThan(0)
  })

  it('② 拆冷温热：折叠签名=冷、四段正文=热、纯键=温（判据对齐 renderSummary）', () => {
    const cold = regionSizes(
      request([
        text(
          '<历史摘要 turn=1-100>\n摘要：早期改造\n详情：turns-000/a.md … turns-000/z.md（共 10 个）\n</历史摘要>',
        ),
      ]),
    )
    expect(cold.cold).toBeGreaterThan(0)
    expect(cold.warm).toBe(0)

    const hot = regionSizes(
      request([
        text(
          '<历史摘要 turn=1-10>\n摘要：改了鉴权\n## 用户要求\n做 X\n## 实际完成\n完成了\n</历史摘要>',
        ),
      ]),
    )
    expect(hot.hot).toBeGreaterThan(0)
    expect(hot.warm).toBe(0)

    const warm = regionSizes(request([text('<历史摘要 turn=1-10>\n摘要：改了鉴权\n</历史摘要>')]))
    expect(warm.warm).toBeGreaterThan(0)
    expect(warm.hot).toBe(0)
    expect(warm.cold).toBe(0)
  })

  it('⑤ 保底区：floor 集合内的消息单列，集合外进 ④', () => {
    const inside = text('保底区内的最近消息')
    const outside = text('保底区外的老消息')
    const sizes = regionSizes(request([outside, inside]), new Set([inside]))
    expect(sizes.floor).toBeGreaterThan(0)
    expect(sizes.live).toBeGreaterThan(0)
    expect(sizes.floor + sizes.live).toBe(
      regionSizes(request([outside, inside])).floor + regionSizes(request([outside, inside])).live,
    )
  })

  it('⑤ 保底区在 strip 之后仍按引用命中（无图消息不得新建对象）', () => {
    // 回归 2026-09-12：caps.images=false 时 stripImagesWhenUnsupported 全量
    // `{...msg}`，出口引用全换、floor 集合整区 miss——面板 floor 恒 0、
    // 11.6k 全堆进「未卸载」。没图的消息必须原引用穿过出口
    const inside = text('保底区内的最近消息')
    const outside = text('保底区外的老消息')
    const stripped = stripImagesWhenUnsupported([outside, inside], { images: false })
    const sizes = regionSizes(request(stripped), new Set([inside]))
    expect(sizes.floor).toBeGreaterThan(0)
    expect(sizes.floor + sizes.live).toBe(
      regionSizes(request([outside, inside]), new Set([inside])).floor +
        regionSizes(request([outside, inside]), new Set([inside])).live,
    )
  })

  it('**工具定义按密集 JSON 估，不按 4 字符/token**', () => {
    // 一样的 JSON 文本，放 tools 里估出来该比放 system 里贵一倍左右——
    // tools 序列化出去就是 `{"name":"…","parameters":{…}}` 这种一堆单字符
    // token 的东西（tokens.ts 的 JSON_CHARS_PER_TOKEN）。按 4 估会低估一半，
    // 而 reservedTokens 的默认值本来就是拍的，用偏低的数去验等于白验
    const tools = [
      { name: 'bash', description: 'run a shell command', parameters: { type: 'object' } },
    ]
    const asTools = regionSizes(request([], { tools })).overhead
    const asSystem = regionSizes(request([], { system: JSON.stringify(tools) })).overhead
    expect(asTools).toBeGreaterThan(asSystem * 1.5)
  })
})

describe('范围列已删（2026-09-30 拍板）', () => {
  it('regionSizes 只给各区大小，不再给 ranges', () => {
    const r = regionSizes(
      request([text('<历史摘要 turn=1-2>\n开头：x\n</历史摘要>'), text('普通消息')]),
    )
    expect(r).not.toHaveProperty('ranges')
    expect(r.warm).toBeGreaterThan(0)
  })
})

describe('常驻区拆两行（2026-12-12：动态索引单列）', () => {
  // 真实形状：内建段 → AGENTS → 末尾动态记忆索引段（session.ts 的拼接顺序）
  const system =
    '你是 SC。\n\n以下是本项目的约定，来自 AGENTS.md：\n\n- 规则一' +
    DYN_INDEX_SECTION_HEADER +
    '## 索引\n- desktop-robot — 做悬浮机器人时读'

  it('带索引段：dynIndex 单列，overhead+dynIndex 严格等于未拆分的整段估算', () => {
    const tools = [{ name: 'bash', description: '跑命令', parameters: { type: 'object' } }]
    const sizes = regionSizes(request([], { system, tools }))
    expect(sizes.dynIndex).toBeGreaterThan(0)
    // 守恒钉在估算器上：estimateText 逐字符线性求和（无 ceil），两段之和
    // === 整段。将来估算器一旦引入取整，这里红——拆区就开始悄悄漏算了
    const whole =
      estimateTokens({ type: 'text', text: system }) +
      estimateTokens({ type: 'tool_call', id: '', name: '', input: tools })
    expect(sizes.overhead + sizes.dynIndex).toBe(whole)
  })

  it('无索引段（单测/新项目）：全部进 overhead，dynIndex = 0', () => {
    const plain = '你是 SC。\n\n以下是本项目的约定，来自 AGENTS.md：\n\n- 规则一'
    const sizes = regionSizes(request([], { system: plain }))
    expect(sizes.dynIndex).toBe(0)
    // +1：空 tools 序列化成 `[]` 按 1 token 估（见上面「① 只数 system」用例）
    expect(sizes.overhead).toBe(estimateTokens({ type: 'text', text: plain }) + 1)
  })

  it('AGENTS 里偶然引用同串标题：以最后一次出现为准', () => {
    // AGENTS 正文引了节标题原文 → 前面那次连同 AGENTS 正文都算 overhead；
    // 真索引段永远在 system 最末尾，lastIndexOf 保证只切最后一段
    const quoted =
      `AGENTS 原文引用：${DYN_INDEX_SECTION_HEADER}这只是文档引用` +
      DYN_INDEX_SECTION_HEADER +
      '## 索引\n- x — 一句话'
    const sizes = regionSizes(request([], { system: quoted }))
    const idx = quoted.lastIndexOf(DYN_INDEX_SECTION_HEADER)
    expect(sizes.dynIndex).toBe(estimateTokens({ type: 'text', text: quoted.slice(idx) }))
    expect(sizes.overhead).toBe(estimateTokens({ type: 'text', text: quoted.slice(0, idx) }) + 1)
  })
})

describe('常驻区拆 AGENTS 明细（2026-12-15：悬浮看得到 AGENTS.md 占多少）', () => {
  const system =
    '你是 SC。' +
    `\n\n${USER_AGENTS_SECTION_LEAD}\n\n- 用户规则一` +
    `\n\n${PROJECT_AGENTS_SECTION_LEAD}\n\n- 项目规则一` +
    DYN_INDEX_SECTION_HEADER +
    '## 索引\n- x — 一句话'
  const tools = [{ name: 'bash', description: '跑命令', parameters: { type: 'object' } }]

  it('两份 AGENTS 与工具各报各的，overhead 仍是三者+内建的总和（守恒）', () => {
    const sizes = regionSizes(request([], { system, tools }))
    const userAt = system.indexOf(USER_AGENTS_SECTION_LEAD)
    const projectAt = system.indexOf(PROJECT_AGENTS_SECTION_LEAD)
    const dynAt = system.lastIndexOf(DYN_INDEX_SECTION_HEADER)
    const est = (text: string): number => estimateTokens({ type: 'text', text })
    // 明细按段切：用户级段 = [引导句 .. 项目引导句)，项目级段 = [项目引导句 .. 索引头)
    expect(sizes.userAgents).toBe(est(system.slice(userAt, projectAt)))
    expect(sizes.projectAgents).toBe(est(system.slice(projectAt, dynAt)))
    expect(sizes.tools).toBe(estimateTokens({ type: 'tool_call', id: '', name: '', input: tools }))
    // 守恒：overhead 含明细（内建 + 用户 + 项目 + 工具）；overhead+dynIndex = 整段
    expect(sizes.overhead).toBe(
      est(system.slice(0, userAt)) + sizes.userAgents + sizes.projectAgents + sizes.tools,
    )
    expect(sizes.overhead + sizes.dynIndex).toBe(
      est(system) + estimateTokens({ type: 'tool_call', id: '', name: '', input: tools }),
    )
  })

  it('只有项目级 AGENTS（无用户级段）：userAgents = 0，项目段照拆', () => {
    const only = `你是 SC。\n\n${PROJECT_AGENTS_SECTION_LEAD}\n\n- 项目规则一`
    const sizes = regionSizes(request([], { system: only }))
    expect(sizes.userAgents).toBe(0)
    expect(sizes.projectAgents).toBe(
      estimateTokens({ type: 'text', text: only.slice(only.indexOf(PROJECT_AGENTS_SECTION_LEAD)) }),
    )
    expect(sizes.dynIndex).toBe(0)
  })

  it('没有引导句的普通 system（单测/无 AGENTS 项目）：明细全 0，overhead 不变', () => {
    const plain = '你是 SC。\n\n- 某段普通说明'
    const sizes = regionSizes(request([], { system: plain }))
    expect(sizes.userAgents).toBe(0)
    expect(sizes.projectAgents).toBe(0)
    expect(sizes.overhead).toBe(estimateTokens({ type: 'text', text: plain }) + 1)
  })
})

describe('估算 → 真实系数（usageRatio，2026-09-29 额度按 usage 校准）', () => {
  it('两个方向都照实：opus 估小（>1）、glm 估大（<1）', () => {
    expect(usageRatio(40_000, 50_000)).toBe(1.25)
    expect(usageRatio(50_000, 41_000)).toBe(0.82)
  })
  it('坏数夹在 [0.5, 2]：一次报错的 usage 不至于把额度砍掉大半', () => {
    expect(usageRatio(100_000, 222_924 * 3)).toBe(2)
    expect(usageRatio(100_000, 1)).toBe(0.5)
  })
  it('拿不到 usage → null（调用方沿用上一个系数）', () => {
    expect(usageRatio(40_000, null)).toBeNull()
    expect(usageRatio(40_000, 0)).toBeNull()
    expect(usageRatio(0, 50_000)).toBeNull()
  })
  it('regionsEstimate = 八个区之和，不含 budget/real/ranges 这些行里的其它字段', () => {
    const line = {
      at: 'x',
      budget: 290_000,
      overhead: 1,
      // overhead 的拆分明细（2026-12-15）已含在 overhead 里，不能再算一遍
      userAgents: 100,
      projectAgents: 200,
      tools: 300,
      dynIndex: 8,
      cold: 2,
      warm: 3,
      hot: 4,
      stub: 5,
      floor: 6,
      live: 7,
      real: 99,
      ranges: null,
    }
    expect(regionsEstimate(line)).toBe(36)
  })
})
