import type { LLMEvent, SSEMessage } from '../events.ts'
import {
  LLMStreamError,
  mergeBody,
  mergeHeaders,
  type Protocol,
  type ProtocolError,
  type ProviderContext,
} from '../protocol.ts'
import type {
  FinishReason,
  ImagePart,
  Message,
  Part,
  Request,
  ToolCallPart,
  ToolResultPart,
  Usage,
} from '../types.ts'
import { asArray, asNumber, asObject, asString, asToolInput, readRetryAfter } from './utils/wire.ts'

type GeminiPart = Record<string, unknown>
type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] }

/** 过滤类 finishReason。其余未列出的值按 stop 处理，避免一次未知原因卡死会话 */
const FILTER_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'MODEL_ARMOR',
])

/** 这些结束原因意味着模型输出不可用，按可重试的流错误处理 */
const MALFORMED_REASONS = new Set([
  'MALFORMED_FUNCTION_CALL',
  'MALFORMED_RESPONSE',
  'MISSING_THOUGHT_SIGNATURE',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
  'NO_IMAGE',
])

/**
 * 缺签名时的占位值（官方 thought-signatures 文档给的逃生值，会降推理质量，
 * 只给拿不到真签名的 functionCall 用）
 */
const SKIP_SIGNATURE = 'skip_thought_signature_validator'

// 模型名在 URL 路径里，extraBody 碰不到。
function buildRequest(req: Request, ctx: ProviderContext) {
  const body: Record<string, unknown> = {
    contents: toWireContents(req.messages),
    generationConfig: {
      maxOutputTokens: req.maxTokens,
      thinkingConfig: toThinkingConfig(req),
    },
  }
  if (req.system !== '') body.systemInstruction = { parts: [{ text: req.system }] }
  if (req.tools.length > 0) body.tools = [{ functionDeclarations: req.tools.map(toDeclaration) }]

  return {
    url: `${ctx.baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
    headers: mergeHeaders(
      { 'content-type': 'application/json', 'x-goog-api-key': ctx.apiKey },
      ctx.headers,
    ),
    body: mergeBody(body, ctx.extraBody),
  }
}

function toThinkingConfig(req: Request): Record<string, unknown> {
  if (req.thinking === 'disabled' || req.effort === 'none') {
    return { includeThoughts: false, thinkingBudget: 0 }
  }
  return {
    includeThoughts: req.reasoningDisplay === 'summarized',
    thinkingLevel: req.effort,
  }
}

function toDeclaration(tool: Request['tools'][number]): Record<string, unknown> {
  // parametersJsonSchema 收标准 JSON Schema（OC 同做法）；parameters 是
  // OpenAPI 子集，SC 现有工具 schema 两边都过，换它是为将来的工具不踩子集
  return { name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters }
}

function toWireContents(messages: Message[]): GeminiContent[] {
  const out: GeminiContent[] = []
  const toolNames = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role === 'tool') {
      appendToolResults(out, msg, toolNames)
      continue
    }
    const parts =
      msg.role === 'assistant' ? assistantParts(msg.parts, toolNames) : msg.parts.flatMap(userPart)
    if (parts.length > 0) out.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts })
  }
  return out
}

/**
 * thoughtSignature 是 functionCall / 作答文本片的属性（2026-12-16 录制流与
 * 真实会话快照：Neon 从不把签名放在 thought 文本片上）。解析时它存进紧挨着
 * 的推理片 encrypted（sign），这里挂回原处：推理片后面紧跟 functionCall 就
 * 挂那个调用，否则挂它前面的文本片。推理片自己只回传思考文本。
 *
 * 一条消息里一个签名都没有 = 别的模型产出（换模型时 session.dropForeignSignatures
 * 已剥光）或修复前的旧历史：思考文字不发，不把别人的独白当成 Gemini 自己
 * 想过的，与 anthropic/responses「无签名整块丢」一致。
 *
 * Gemini 3 起，当前 turn 每步首个 functionCall 缺签名会 400（官方文档）；拿
 * 不到真签名的首个调用补 SKIP_SIGNATURE。并行调用只有第一个带签名，其余不补
 */
function assistantParts(parts: Part[], toolNames: Map<string, string>): GeminiPart[] {
  const out: GeminiPart[] = []
  const signed = parts.some((p) => p.type === 'reasoning' && p.encrypted)
  let signature: string | undefined
  let firstCall = true
  for (const part of parts) {
    if (part.type === 'tool_call') {
      const sig = signature ?? (firstCall ? SKIP_SIGNATURE : undefined)
      out.push({ ...toolCallPart(part, toolNames), ...(sig ? { thoughtSignature: sig } : {}) })
      signature = undefined
      firstCall = false
      continue
    }
    if (signature) signLastText(out, signature)
    signature = undefined
    if (part.type === 'text') {
      if (part.text !== '') out.push({ text: part.text })
    } else if (part.type === 'reasoning') {
      if (signed && part.text !== '') out.push({ text: part.text, thought: true })
      if (part.encrypted) signature = part.encrypted
    } else if (part.type === 'image') {
      out.push({ inlineData: inlineData(part) })
    }
  }
  if (signature) signLastText(out, signature)
  return out
}

/**
 * 签名后面不是 functionCall：它属于前面的作答文本片。前面不是文本就不发
 * （这种签名可选，缺了不报错）
 */
function signLastText(out: GeminiPart[], signature: string): void {
  const last = out.at(-1)
  if (last && typeof last.text === 'string' && last.thought !== true) {
    out[out.length - 1] = { ...last, thoughtSignature: signature }
  }
}

function userPart(part: Part): GeminiPart[] {
  if (part.type === 'text') return part.text === '' ? [] : [{ text: part.text }]
  if (part.type === 'image') return [{ inlineData: inlineData(part) }]
  return []
}

function toolCallPart(part: ToolCallPart, toolNames: Map<string, string>): GeminiPart {
  toolNames.set(part.id, part.name)
  return {
    functionCall: {
      ...(part.id !== '' ? { id: part.id } : {}),
      name: part.name,
      args: asToolInput(part.input),
    },
  }
}

function inlineData(image: ImagePart): Record<string, string> {
  return { mimeType: image.mimeType, data: image.data }
}

function appendToolResults(
  out: GeminiContent[],
  msg: Message,
  toolNames: Map<string, string>,
): void {
  // 同轮多个 functionResponse 要合进同一条 user content（Gemini 不允许
  // 把工具结果拆成多条同 role 内容）；canonical 里连续的 role:'tool' 也合并
  const parts = msg.parts
    .filter((part): part is ToolResultPart => part.type === 'tool_result')
    .map((part) => toolResultPart(part, toolNames))
  if (parts.length === 0) return
  const last = out.at(-1)
  if (last?.role === 'user' && last.parts.some((part) => 'functionResponse' in part)) {
    last.parts.push(...parts)
  } else {
    out.push({ role: 'user', parts })
  }
}

function toolResultPart(part: ToolResultPart, toolNames: Map<string, string>): GeminiPart {
  // functionResponse 必须带工具名，canonical 的 tool_result 只有 toolCallId——
  // toWireContents 按消息顺序用前面的 tool_call 建好了 id→name 表
  const response = {
    output: part.output,
    ...(part.isError ? { isError: true } : {}),
  }
  const images = (part.images ?? []).map((image) => ({ inlineData: inlineData(image) }))
  return {
    functionResponse: {
      name: toolNames.get(part.toolCallId) ?? '',
      ...(part.toolCallId !== '' ? { id: part.toolCallId } : {}),
      response,
      ...(images.length > 0 ? { parts: images } : {}),
    },
  }
}

type GeminiState = {
  usage: Usage
  finishReason: FinishReason
  finished: boolean
  hasToolCalls: boolean
  textOpen: boolean
  reasoningOpen: boolean
  reasoningSignature?: string | undefined
  seenToolIds: Set<string>
  refusal?: { category?: string; explanation?: string }
}

const initialState = (): GeminiState => ({
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    reasoningTokens: 0,
  },
  finishReason: 'stop',
  finished: false,
  hasToolCalls: false,
  textOpen: false,
  reasoningOpen: false,
  seenToolIds: new Set(),
})

function closeReasoning(state: GeminiState, events: LLMEvent[]): GeminiState {
  if (!state.reasoningOpen) return state
  events.push({
    type: 'reasoning_end',
    ...(state.reasoningSignature ? { encrypted: state.reasoningSignature } : {}),
  })
  return { ...state, reasoningOpen: false, reasoningSignature: undefined }
}

function closeText(state: GeminiState, events: LLMEvent[]): GeminiState {
  if (!state.textOpen) return state
  events.push({ type: 'text_end' })
  return { ...state, textOpen: false }
}

/**
 * 签名进历史的唯一形状：推理片的 encrypted。推理块开着就挂到这块上，没开就补
 * 一个只带签名的空推理片；assistantParts 回传时再挂回签名原本所在的片
 */
function sign(state: GeminiState, events: LLMEvent[], signature: string): GeminiState {
  let next = state
  if (!next.reasoningOpen) {
    events.push({ type: 'reasoning_start' })
    next = { ...next, reasoningOpen: true }
  }
  return closeReasoning({ ...next, reasoningSignature: signature }, events)
}

function onPart(state: GeminiState, part: GeminiPart): [GeminiState, LLMEvent[]] {
  const events: LLMEvent[] = []
  let next = state
  if (typeof part.text === 'string') {
    if (part.thought === true) {
      if (part.text === '') return [next, []]
      if (next.textOpen) next = closeText(next, events)
      if (!next.reasoningOpen) {
        events.push({ type: 'reasoning_start' })
        next = { ...next, reasoningOpen: true }
      }
      events.push({ type: 'reasoning_delta', text: part.text })
      return [next, events]
    }
    const signature = asString(part.thoughtSignature)
    if (part.text === '' && signature === '') return [next, []]
    if (next.reasoningOpen) next = closeReasoning(next, events)
    if (part.text !== '') {
      if (!next.textOpen) {
        events.push({ type: 'text_start' })
        next = { ...next, textOpen: true }
      }
      events.push({ type: 'text_delta', text: part.text })
    }
    // 不调工具的作答步，签名在最后一个文本片上（流式时可能是单独的空文本片，
    // 官方 thought-signatures 文档）：存成文本之后的空推理片
    if (signature !== '') next = sign(closeText(next, events), events, signature)
    return [next, events]
  }
  if (part.functionCall !== undefined) {
    return onFunctionCall(next, asObject(part.functionCall), asString(part.thoughtSignature))
  }
  return [next, events]
}

function onFunctionCall(
  state: GeminiState,
  call: Record<string, unknown>,
  signature: string,
): [GeminiState, LLMEvent[]] {
  const events: LLMEvent[] = []
  let next = closeText(state, events)
  // 签名存进紧挨着的推理片（并行调用只有第一个带）
  next = signature === '' ? closeReasoning(next, events) : sign(next, events, signature)
  const name = asString(call.name)
  if (name === '') {
    throw new LLMStreamError({
      kind: 'server',
      message: 'Gemini 返回的 functionCall 缺少工具名',
      retryable: true,
    })
  }
  const supplied = asString(call.id)
  // Gemini 4 会带 call_ 前缀 id；更老的端点/网关可能缺 id 或重复，缺了或撞了
  // 就按序号补一个，否则两个 tool_call 共用 id 会让回填的 tool_result 配错名。
  // 不用随机数：reducer 保持纯函数，同一输入必须得到同一事件序列
  let seq = next.seenToolIds.size
  let id = supplied !== '' && !next.seenToolIds.has(supplied) ? supplied : `gemini_${seq}`
  while (next.seenToolIds.has(id)) id = `gemini_${++seq}`
  const seenToolIds = new Set(next.seenToolIds)
  seenToolIds.add(id)
  const input = asToolInput(call.args === undefined ? {} : call.args)
  events.push({ type: 'tool_input_start', id, name })
  events.push({ type: 'tool_input_delta', id, partial: JSON.stringify(input) })
  events.push({ type: 'tool_input_end', id, name, input })
  return [{ ...next, hasToolCalls: true, seenToolIds }, events]
}

function toUsage(raw: unknown): Usage {
  const u = asObject(raw)
  // canonical 的 inputTokens 不含缓存命中（命中量单列），所以从 promptTokenCount
  // 扣掉 cachedContentTokenCount；outputTokens 含思考 token，与另两家同口径
  const prompt = asNumber(u.promptTokenCount, 0) + asNumber(u.toolUsePromptTokenCount, 0)
  const cached = asNumber(u.cachedContentTokenCount, 0)
  const thoughts = asNumber(u.thoughtsTokenCount, 0)
  const candidates = asNumber(u.candidatesTokenCount, 0)
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: candidates + thoughts,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: cached,
    reasoningTokens: thoughts,
  }
}

function toFinishReason(raw: string, hasToolCalls: boolean): FinishReason {
  if (raw === 'MAX_TOKENS') return 'length'
  if (FILTER_REASONS.has(raw)) return 'content-filter'
  if (raw === 'STOP') return hasToolCalls ? 'tool-calls' : 'stop'
  return hasToolCalls ? 'tool-calls' : 'stop'
}

function reduceEvent(state: GeminiState, event: unknown): [GeminiState, LLMEvent[]] {
  const ev = asObject(event)
  if (ev.error !== undefined) throw new LLMStreamError(toStreamError(asObject(ev.error)))
  let next = state
  if (ev.usageMetadata !== undefined) next = { ...next, usage: toUsage(ev.usageMetadata) }

  const events: LLMEvent[] = []
  const feedback = asObject(ev.promptFeedback)
  const blockReason = asString(feedback.blockReason)
  if (blockReason !== '') {
    const explanation = asString(feedback.blockReasonMessage)
    next = {
      ...next,
      finished: true,
      finishReason: 'content-filter',
      refusal: { category: blockReason, ...(explanation ? { explanation } : {}) },
    }
  }

  const candidate = asObject(asArray(ev.candidates)[0])
  const parts = asArray(asObject(candidate.content).parts)
  for (const rawPart of parts) {
    const [partState, partEvents] = onPart(next, asObject(rawPart))
    next = partState
    events.push(...partEvents)
  }
  const rawFinish = asString(candidate.finishReason)
  if (rawFinish !== '' && rawFinish !== 'FINISH_REASON_UNSPECIFIED') {
    if (MALFORMED_REASONS.has(rawFinish)) {
      throw new LLMStreamError({
        kind: 'server',
        message: `Gemini 结束原因 ${rawFinish}，本次回答不完整`,
        retryable: true,
      })
    }
    next = { ...next, finished: true, finishReason: toFinishReason(rawFinish, next.hasToolCalls) }
  }
  return [next, events]
}

async function* parseStream(raw: AsyncIterable<SSEMessage>): AsyncIterable<LLMEvent> {
  let state = initialState()
  for await (const message of raw) {
    if (message.done !== undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(message.data)
    } catch {
      throw new LLMStreamError({
        kind: 'server',
        message: 'Gemini 响应流包含非法 JSON',
        retryable: true,
      })
    }
    const [next, events] = reduceEvent(state, parsed)
    state = next
    yield* events
  }
  // Gemini 不发 [DONE]，finishReason 才是结束标记；没有它就 EOF 等于链路
  // 掐流（网关超时断连的常见形态），不能当成说完
  if (!state.finished) {
    throw new LLMStreamError({
      kind: 'server',
      message: '响应流被提前断开（未收到结束标记），本次回答不完整',
      retryable: true,
    })
  }
  const events: LLMEvent[] = []
  let finalState = closeReasoning(state, events)
  finalState = closeText(finalState, events)
  events.push({
    type: 'finish',
    reason: finalState.finishReason,
    usage: finalState.usage,
    ...(finalState.refusal ? { refusal: finalState.refusal } : {}),
  })
  yield* events
}

function errorKind(code: string, message: string, status: number): ProtocolError['kind'] {
  const lower = message.toLowerCase()
  if (
    status === 401 ||
    status === 403 ||
    /invalid_api_key|unauthenticated|permission_denied|api key.*not valid/i.test(code) ||
    /invalid api key|permission_denied|unauthenticated/i.test(lower)
  ) {
    return 'auth'
  }
  if (status === 429 || /resource_exhausted|rate.?limit/i.test(code)) return 'rate_limit'
  if (
    /context length|too many tokens|input token count|maximum.*token|token.*exceed|prompt is too long/i.test(
      message,
    )
  ) {
    return 'context_overflow'
  }
  if (status === 400 || status === 404 || status === 422 || /invalid_argument/i.test(code)) {
    return 'invalid_request'
  }
  if (status >= 500 || /internal|unavailable|deadline_exceeded/i.test(code)) return 'server'
  if (status >= 400) return 'invalid_request'
  return 'unknown'
}

function embeddedStatus(message: string): number {
  const match = /上游服务错误\[(\d{3})\]/.exec(message)
  const n = match ? Number(match[1]) : 0
  return n >= 400 && n < 600 ? n : 0
}

function toStreamError(err: Record<string, unknown>): ProtocolError {
  const message = asString(err.message) || 'Gemini 流内错误'
  const code = asNumber(err.code, 0)
  // 网关把上游真实状态码嵌在 message（「上游服务错误[403]: …」）里，code 是
  // 102503 这类私有码；不剥出来会把 403 归成 unknown 并反复重试
  const status = embeddedStatus(message) || (code >= 400 && code < 600 ? code : 0)
  const kind = errorKind(asString(err.status) || asString(err.type), message, status)
  return {
    kind,
    message,
    retryable: kind === 'rate_limit' || kind === 'server' || kind === 'unknown',
  }
}

function parseError(status: number, body: unknown, headers?: Headers): ProtocolError {
  const root = asObject(body)
  const err = asObject(root.error)
  const message = asString(err.message) || `Gemini 请求失败（HTTP ${status}）`
  const code = asString(err.status) || asString(err.type)
  const kind = errorKind(code, message, status)
  const retryAfterMs = readRetryAfter(headers)
  return {
    kind,
    message,
    retryable: kind === 'rate_limit' || kind === 'server' || kind === 'unknown',
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
  }
}

export const gemini: Protocol = {
  name: 'gemini',
  buildRequest,
  parseStream,
  parseError,
}
