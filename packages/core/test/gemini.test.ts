import { describe, expect, it } from 'vitest'
import type { LLMEvent } from '../src/llm/events.ts'
import type { ProviderContext } from '../src/llm/protocol.ts'
import { gemini } from '../src/llm/protocols/gemini.ts'
import { parseSSE } from '../src/llm/protocols/utils/sse.ts'
import type { Message, Request } from '../src/llm/types.ts'
import { accumulate, emptyAccumulator, finishAccumulator } from '../src/loop/accumulate.ts'
import { eventsFromFixture, readFixture, shape } from './helpers.ts'

const FIXTURE = 'gemini.tool-call.sse'

const baseRequest = (over: Partial<Request> = {}): Request => ({
  model: 'gemini-4-neon',
  maxTokens: 1024,
  thinking: 'adaptive',
  effort: 'high',
  reasoningDisplay: 'summarized',
  system: 'S',
  tools: [],
  messages: [],
  ...over,
})

const build = (over: Partial<Request> = {}, ctx: Partial<ProviderContext> = {}) =>
  gemini.buildRequest(baseRequest(over), { baseUrl: 'https://gw.test', apiKey: 'k', ...ctx })

const body = (over: Partial<Request> = {}, ctx: Partial<ProviderContext> = {}) =>
  build(over, ctx).body as Record<string, unknown>

async function feed(chunks: unknown[]): Promise<LLMEvent[]> {
  const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')
  async function* once() {
    yield new TextEncoder().encode(sse)
  }
  const out: LLMEvent[] = []
  for await (const llmEv of gemini.parseStream(parseSSE(once()))) out.push(llmEv)
  return out
}

describe('gemini / buildRequest', () => {
  it('原生路径、模型名编码与 x-goog-api-key 鉴权头', () => {
    const built = build(
      { model: 'gemini-4-neon' },
      { baseUrl: 'https://gw.test///', apiKey: 'key-9' },
    )
    expect(built.url).toBe(
      'https://gw.test/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
    )
    expect(built.headers).toMatchObject({
      'content-type': 'application/json',
      'x-goog-api-key': 'key-9',
    })
    expect(built.headers.authorization).toBeUndefined()
  })

  it('system 为空不传 systemInstruction；有工具时放 functionDeclarations', () => {
    const empty = body({ system: '' })
    expect(empty).not.toHaveProperty('systemInstruction')

    const withSystem = body({
      tools: [{ name: 'bash', description: 'run', parameters: { type: 'object' } }],
    })
    expect(withSystem.systemInstruction).toEqual({ parts: [{ text: 'S' }] })
    expect(withSystem.tools).toEqual([
      {
        functionDeclarations: [
          { name: 'bash', description: 'run', parametersJsonSchema: { type: 'object' } },
        ],
      },
    ])
    const decl = (withSystem.tools as { functionDeclarations: Record<string, unknown>[] }[])[0]
      ?.functionDeclarations[0]
    expect(decl).not.toHaveProperty('parameters')
  })

  it('thinkingConfig 按 canonical 偏好映射，none/disabled 用 budget 0', () => {
    const generation = (over: Partial<Request>) =>
      (body(over).generationConfig as Record<string, unknown>).thinkingConfig

    expect(generation({})).toEqual({ includeThoughts: true, thinkingLevel: 'high' })
    expect(generation({ reasoningDisplay: 'omitted' })).toEqual({
      includeThoughts: false,
      thinkingLevel: 'high',
    })
    expect(generation({ effort: 'none' })).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    })
    expect(generation({ thinking: 'disabled' })).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    })
  })

  it('extraBody 支持一层对象（labels），且覆盖不了协议骨架', () => {
    const b = body(
      {},
      {
        extraBody: {
          providerId: 212,
          labels: { client: 'antigravity-hub', 'goog-originating-service-id': 'a153' },
          contents: 'hijacked',
          generationConfig: { maxOutputTokens: 1 },
        },
      },
    )
    expect(b.providerId).toBe(212)
    expect(b.labels).toEqual({ client: 'antigravity-hub', 'goog-originating-service-id': 'a153' })
    expect(Array.isArray(b.contents)).toBe(true)
    expect(b.generationConfig).toMatchObject({
      maxOutputTokens: 1024,
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' },
    })
  })

  it('canonical 消息降到 contents：签名挂到后续 functionCall、工具名回收与连续工具结果合并', () => {
    const image = { type: 'image' as const, data: 'b64', mimeType: 'image/png' }
    const messages: Message[] = [
      {
        role: 'user',
        parts: [{ type: 'text', text: 'hi' }, image],
      },
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想一想' },
          { type: 'text', text: '要查目录' },
          { type: 'reasoning', text: '', encrypted: 'sig-1' },
          { type: 'tool_call', id: 'c1', name: 'bash', input: { command: 'ls' } },
          { type: 'tool_call', id: 'c2', name: 'read', input: 'not-object' },
        ],
      },
      {
        role: 'tool',
        parts: [
          {
            type: 'tool_result',
            toolCallId: 'c1',
            output: 'ok',
            isError: false,
            images: [image],
          },
          { type: 'tool_result', toolCallId: 'c2', output: 'bad', isError: true },
        ],
      },
      {
        role: 'tool',
        parts: [{ type: 'tool_result', toolCallId: 'c2', output: 'again', isError: false }],
      },
    ]
    const contents = body({ messages, system: '' }).contents as Record<string, unknown>[]
    expect(contents).toHaveLength(3)
    expect(contents[0]).toEqual({
      role: 'user',
      parts: [{ text: 'hi' }, { inlineData: { mimeType: 'image/png', data: 'b64' } }],
    })
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [
        { text: '想一想', thought: true },
        { text: '要查目录' },
        {
          functionCall: { id: 'c1', name: 'bash', args: { command: 'ls' } },
          thoughtSignature: 'sig-1',
        },
        { functionCall: { id: 'c2', name: 'read', args: { _raw: 'not-object' } } },
      ],
    })
    const toolContents = contents[2] as { role: string; parts: Record<string, unknown>[] }
    expect(toolContents.role).toBe('user')
    expect(toolContents.parts).toHaveLength(3)
    expect(toolContents.parts[0]).toEqual({
      functionResponse: {
        name: 'bash',
        id: 'c1',
        response: { output: 'ok' },
        parts: [{ inlineData: { mimeType: 'image/png', data: 'b64' } }],
      },
    })
    expect(toolContents.parts[1]).toEqual({
      functionResponse: { name: 'read', id: 'c2', response: { output: 'bad', isError: true } },
    })
    expect(toolContents.parts[2]).toEqual({
      functionResponse: { name: 'read', id: 'c2', response: { output: 'again' } },
    })
  })

  it('空推理片（只带签名）不产出空 thought 片，签名挂到后面的 functionCall', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: '先查一下' },
          { type: 'reasoning', text: '', encrypted: 'sig-2' },
          { type: 'tool_call', id: 'c1', name: 'bash', input: { command: 'ls' } },
        ],
      },
    ]
    const contents = body({ messages, system: '' }).contents as Record<string, unknown>[]
    expect(contents[0]).toEqual({
      role: 'model',
      parts: [
        { text: '先查一下' },
        {
          functionCall: { id: 'c1', name: 'bash', args: { command: 'ls' } },
          thoughtSignature: 'sig-2',
        },
      ],
    })
  })

  it('无签名的 assistant 历史：不发 thought 片，本条首个 functionCall 补 sentinel，同条后续不补', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '别的模型的推理' },
          { type: 'tool_call', id: 'c1', name: 'bash', input: { command: 'ls' } },
          { type: 'tool_call', id: 'c2', name: 'read', input: { path: 'a' } },
        ],
      },
    ]
    const contents = body({ messages, system: '' }).contents as {
      parts: Record<string, unknown>[]
    }[]
    expect(contents[0]?.parts).toEqual([
      {
        functionCall: { id: 'c1', name: 'bash', args: { command: 'ls' } },
        thoughtSignature: 'skip_thought_signature_validator',
      },
      { functionCall: { id: 'c2', name: 'read', args: { path: 'a' } } },
    ])
  })

  it('有签名的消息：thought 文字照发', () => {
    const messages: Message[] = [
      {
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想一下', encrypted: 'sig-a' },
          { type: 'tool_call', id: 'c1', name: 'bash', input: { command: 'ls' } },
        ],
      },
    ]
    const contents = body({ messages, system: '' }).contents as {
      parts: Record<string, unknown>[]
    }[]
    expect(contents[0]?.parts).toEqual([
      { text: '想一下', thought: true },
      {
        functionCall: { id: 'c1', name: 'bash', args: { command: 'ls' } },
        thoughtSignature: 'sig-a',
      },
    ])
  })
})

describe('gemini / parseStream', () => {
  it('从录制的 fixture 解出签名与工具调用：functionCall 上的签名挂到 reasoning_end', async () => {
    const raw = (await readFixture(FIXTURE)).toString('utf8')
    // 前提：fixture 确实带签名，否则「签名进 reasoning_end」这条没被测到
    expect(raw).toContain('"thoughtSignature"')
    const firstLine = raw.split('\n')[0] ?? ''
    const first = JSON.parse(firstLine.replace(/^data: /, '')) as {
      candidates?: { content?: { parts?: { thoughtSignature?: string }[] } }[]
    }
    const signature = first.candidates?.[0]?.content?.parts?.[0]?.thoughtSignature ?? ''
    expect(signature).not.toBe('')

    const events = await eventsFromFixture(gemini.parseStream, FIXTURE)
    expect(shape(events)).toEqual([
      'reasoning_start',
      'reasoning_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_input_end',
      'finish',
    ])
    expect(events[1]).toEqual({ type: 'reasoning_end', encrypted: signature })
    expect(events[2]).toMatchObject({ name: 'bash', id: 'call_17261966452840308721' })
    expect(events[4]).toMatchObject({
      type: 'tool_input_end',
      id: 'call_17261966452840308721',
      name: 'bash',
      input: { command: 'ls -la', desc: '列出当前目录文件' },
    })
    expect(events.at(-1)).toMatchObject({
      type: 'finish',
      reason: 'tool-calls',
      usage: {
        inputTokens: 2077,
        outputTokens: 65,
        cacheReadInputTokens: 590,
        cacheCreationInputTokens: 0,
        reasoningTokens: 37,
      },
    })
  })

  it('thought 片上的签名被忽略（真实流签名在 functionCall 上），文本与推理正确切换', async () => {
    const events = await feed([
      { candidates: [{ content: { parts: [{ text: '先想', thought: true }] } }] },
      {
        candidates: [
          { content: { parts: [{ text: '一下', thought: true, thoughtSignature: 'sig-1' }] } },
        ],
      },
      { candidates: [{ content: { parts: [{ text: '答案' }] } }] },
      {
        candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2 },
      },
    ])
    expect(shape(events)).toEqual([
      'reasoning_start',
      'reasoning_delta',
      'reasoning_delta',
      'reasoning_end',
      'text_start',
      'text_delta',
      'text_end',
      'finish',
    ])
    expect(events[3]).toEqual({ type: 'reasoning_end' })
    expect(events.at(-1)).toMatchObject({
      type: 'finish',
      reason: 'stop',
      usage: { inputTokens: 10, outputTokens: 6, reasoningTokens: 2 },
    })
  })

  it('文本片带签名：正文照出，签名存进文本之后的空推理片', async () => {
    const events = await feed([
      {
        candidates: [
          {
            content: { parts: [{ text: '答案', thoughtSignature: 'sig-text' }] },
            finishReason: 'STOP',
          },
        ],
      },
    ])
    expect(shape(events)).toEqual([
      'text_start',
      'text_delta',
      'text_end',
      'reasoning_start',
      'reasoning_end',
      'finish',
    ])
    expect(events[1]).toEqual({ type: 'text_delta', text: '答案' })
    expect(events[4]).toEqual({ type: 'reasoning_end', encrypted: 'sig-text' })
  })

  it('文本之后单独来一个只带签名的空文本片：同样存进空推理片', async () => {
    const events = await feed([
      { candidates: [{ content: { parts: [{ text: '答案' }] } }] },
      {
        candidates: [
          {
            content: { parts: [{ text: '', thoughtSignature: 'sig-tail' }] },
            finishReason: 'STOP',
          },
        ],
      },
    ])
    expect(shape(events)).toEqual([
      'text_start',
      'text_delta',
      'text_end',
      'reasoning_start',
      'reasoning_end',
      'finish',
    ])
    expect(events[4]).toEqual({ type: 'reasoning_end', encrypted: 'sig-tail' })
  })

  it('作答步签名往返：回到最后一个文本片，不出现在 thought 片上', async () => {
    const events = await feed([
      { candidates: [{ content: { parts: [{ text: '先想一下', thought: true }] } }] },
      {
        candidates: [
          {
            content: { parts: [{ text: '答案' }, { text: '', thoughtSignature: 'sig-answer' }] },
            finishReason: 'STOP',
          },
        ],
      },
    ])
    let acc = emptyAccumulator()
    for (const llmEv of events) acc = accumulate(acc, llmEv)[0]
    const assistant = finishAccumulator(acc)
    const contents = body({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }, assistant],
      system: '',
    }).contents as { parts: Record<string, unknown>[] }[]
    expect(contents[1]?.parts).toEqual([
      { text: '先想一下', thought: true },
      { text: '答案', thoughtSignature: 'sig-answer' },
    ])
  })

  it('推理块开着时 functionCall 的签名挂到这块的 reasoning_end 上', async () => {
    const events = await feed([
      {
        candidates: [
          {
            content: {
              parts: [
                { text: '想一下', thought: true },
                {
                  thoughtSignature: 'sig-call',
                  functionCall: { name: 'bash', args: { command: 'ls' }, id: 'c1' },
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      },
    ])
    expect(shape(events)).toEqual([
      'reasoning_start',
      'reasoning_delta',
      'reasoning_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_input_end',
      'finish',
    ])
    expect(events[2]).toEqual({ type: 'reasoning_end', encrypted: 'sig-call' })
  })

  it('解析→accumulate→再 buildRequest：签名原样回到 functionCall，不是 sentinel', async () => {
    const events = await eventsFromFixture(gemini.parseStream, FIXTURE)
    const end = events.find((e) => e.type === 'reasoning_end')
    const signature = end?.type === 'reasoning_end' ? end.encrypted : undefined
    expect(signature).toBeTruthy()

    let acc = emptyAccumulator()
    for (const llmEv of events) acc = accumulate(acc, llmEv)[0]
    const assistant = finishAccumulator(acc)
    const contents = body({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }, assistant],
      system: '',
    }).contents as { parts: Record<string, unknown>[] }[]
    const call = contents[1]?.parts.find((p) => 'functionCall' in p)
    expect(call?.thoughtSignature).toBe(signature)
    expect(call?.thoughtSignature).not.toBe('skip_thought_signature_validator')
  })

  it('同一分片多个 functionCall：缺 id 生成，重复 id 换新，且先关闭开放的文本块', async () => {
    const events = await feed([
      {
        candidates: [
          {
            content: {
              parts: [
                { text: '准备调用' },
                { functionCall: { name: 'bash', args: { command: 'ls' }, id: 'dup' } },
                { functionCall: { name: 'bash', args: { command: 'pwd' }, id: 'dup' } },
                { functionCall: { name: 'bash', args: {} } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      },
    ])
    expect(shape(events)).toEqual([
      'text_start',
      'text_delta',
      'text_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_input_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_input_end',
      'tool_input_start',
      'tool_input_delta',
      'tool_input_end',
      'finish',
    ])
    const starts = events.filter((e) => e.type === 'tool_input_start')
    const ids = starts.map((e) => (e.type === 'tool_input_start' ? e.id : ''))
    expect(new Set(ids).size).toBe(3)
    expect(ids[0]).toBe('dup')
    expect(ids[1]).toMatch(/^gemini_/)
    expect(ids[2]).toMatch(/^gemini_/)
    expect(events.at(-1)).toMatchObject({ reason: 'tool-calls' })
  })

  it('finishReason 映射：MAX_TOKENS→length、SAFETY→content-filter、promptFeedback 拒答', async () => {
    const lengthEvents = await feed([
      { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] },
    ])
    expect(lengthEvents.at(-1)).toMatchObject({ reason: 'length' })

    const safetyEvents = await feed([
      { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] },
    ])
    expect(safetyEvents.at(-1)).toMatchObject({ reason: 'content-filter' })

    const blocked = await feed([
      { promptFeedback: { blockReason: 'PROHIBITED_CONTENT', blockReasonMessage: '不允许' } },
    ])
    expect(blocked).toEqual([
      {
        type: 'finish',
        reason: 'content-filter',
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          reasoningTokens: 0,
        },
        refusal: { category: 'PROHIBITED_CONTENT', explanation: '不允许' },
      },
    ])
  })

  it('流提前结束、非法 JSON、畸形 functionCall、错误事件都抛出可分类的 LLMStreamError', async () => {
    await expect(
      feed([{ candidates: [{ content: { parts: [{ text: '半截' }] } }] }]),
    ).rejects.toMatchObject({
      detail: { kind: 'server', retryable: true },
    })
    await expect(
      feed([{ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] }]),
    ).rejects.toMatchObject({
      detail: { kind: 'server', retryable: true },
    })
    await expect(
      feed([{ candidates: [{ content: { parts: [{ functionCall: { args: {} } }] } }] }]),
    ).rejects.toMatchObject({ detail: { kind: 'server', retryable: true } })

    async function* badJson() {
      yield new TextEncoder().encode('data: {oops\n\n')
    }
    await expect(
      (async () => {
        for await (const _ev of gemini.parseStream(parseSSE(badJson()))) {
          // 只消费
        }
      })(),
    ).rejects.toMatchObject({ detail: { kind: 'server', retryable: true } })

    await expect(
      feed([
        {
          error: {
            code: 102503,
            status: 'PERMISSION_DENIED',
            message: '上游服务错误[403]: This key takes requests from the Antigravity client only.',
          },
        },
      ]),
    ).rejects.toMatchObject({ detail: { kind: 'auth', retryable: false } })
    await expect(
      feed([{ error: { type: 'RESOURCE_EXHAUSTED', message: 'slow down' } }]),
    ).rejects.toMatchObject({ detail: { kind: 'rate_limit', retryable: true } })
  })
})

describe('gemini / parseError', () => {
  it('403 网关错误判 auth 且不可重试；429 带 Retry-After', () => {
    const auth = gemini.parseError(403, {
      error: {
        status: 'PERMISSION_DENIED',
        message: '上游服务错误[403]: This key takes requests from the Antigravity client only.',
      },
    })
    expect(auth).toMatchObject({ kind: 'auth', retryable: false })

    const rate = gemini.parseError(
      429,
      { error: { message: 'slow down' } },
      new Headers({ 'retry-after': '3' }),
    )
    expect(rate).toMatchObject({ kind: 'rate_limit', retryable: true, retryAfterMs: 3000 })
  })

  it('上下文超限、参数错误、5xx 与非 JSON 错误体', () => {
    expect(
      gemini.parseError(400, {
        error: {
          status: 'INVALID_ARGUMENT',
          message: 'The input token count exceeds the maximum.',
        },
      }),
    ).toMatchObject({ kind: 'context_overflow', retryable: false })
    expect(gemini.parseError(400, { error: { message: 'bad request' } })).toMatchObject({
      kind: 'invalid_request',
      retryable: false,
    })
    expect(
      gemini.parseError(503, { error: { status: 'UNAVAILABLE', message: 'down' } }),
    ).toMatchObject({
      kind: 'server',
      retryable: true,
    })
    expect(gemini.parseError(502, '<html>bad gateway</html>')).toMatchObject({
      kind: 'server',
      retryable: true,
    })
  })
})
