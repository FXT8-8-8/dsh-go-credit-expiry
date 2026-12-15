/**
 * 灵犀本地转发端点。
 *
 * ## 两条上游通道（2026-12-06 重写）
 *
 * 旧实现只走桌面客户端私有协议（三步握手：建会话 → 领 run → agent-runtime SSE）。
 * 实测本机**这条链路全线不通**：
 * - `POST /api/public/v1/credits/runs` 走 `model_provider=lingxi` → 403
 *   `CreditInsufficient`（智点不足）；走 `lingxi_plan` → 领得到 run；
 * - 拿到 run 后 `POST /api/public/v1/agent-runtime/chat/completions` → 500
 *   `GatewayError`。三个域名、UA、KSO 指纹、X-Client-Type、请求体变体全试过。
 * 但余额接口一直报 262 智点 —— 说明不是没额度，是**网页端不走那套计费口**。
 *
 * 现在改成：先走**网页端 aigc 通道**（实测 200，正文与思考都能正常流出），
 * 失败再回退到旧的 agent-runtime 通道（它支持 tools，aigc 不支持）。
 *
 * 已知限制：
 * - aigc 通道**不支持 tools**（带 `tools` 也不产生 tool_call 帧），
 *   所以带工具的请求优先走 agent-runtime；
 * - aigc 通道**模型选不动**（`expect_model` / `model` 都被忽略，一律 `model-s`），
 *   也就是只有「自动派单」一个模型；
 * - aigc 通道**不跨轮记忆**，历史由 `flattenMessages` 拼进问题文本。
 *
 * 只监听 127.0.0.1 随机端口；Bearer token 防止本机其他进程误用。
 *
 * @module dsh-connect-model-gateway/core/lingxi-shim
 */

import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
import { truncationMessage } from './openai-protocol.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { AdapterError } from './adapter.js'
import { createAigcSession, flattenMessages, openAigcChat, parseToolCall, renderToolsPrompt, translateAigcSse } from './lingxi-aigc.js'

const BASE = 'https://lingxi.wps.cn'
const KDOCS_BASE = 'https://lingxi.kdocs.cn'
const DEVICE_ID = createHash('sha256').update('dsh-connect-model-gateway-lingxi-device').digest('hex')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
const KSO = `x-kso-app-name=win-lingxi-desktop; x-kso-app-version=1.3.31; x-kso-device-id=${DEVICE_ID}`
const MAX_PROMPT_TOKENS = 1_048_576

function json(response, status, payload, extra = {}) {
  const text = JSON.stringify(payload)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...extra })
  response.end(text)
}

function openAiError(response, status, code, message) {
  json(response, status, { error: { message, type: status >= 500 ? 'api_error' : 'invalid_request_error', code } })
}

function secretsEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function baseHeaders(credential, extra = {}) {
  const cookie = `${credential.cookie ?? ''}; ${KSO}`
  const headers = { Cookie: cookie, 'User-Agent': UA, Referer: `${BASE}/`, Accept: 'application/json', ...extra }
  const branch = /copilot_server_branch=([^;]+)/.exec(credential.cookie ?? '')
  if (branch !== null) headers['X-Cc-Region'] = branch[1].trim()
  return headers
}

/** 上游 API 请求；两个域都试，401/403 且明确鉴权文案才算登录失效。 */
async function api(base, path, credential, options = {}) {
  const headers = baseHeaders(credential, options.headers ?? {})
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 30_000),
  })
  const text = await response.text().catch(() => '')
  let payload
  try { payload = text ? JSON.parse(text) : {} } catch { payload = {} }
  if (response.status === 401 || response.status === 403) {
    // 上游字段名不统一：403 智点用 msg/hint，其它用 message/errmsg，detail 还常是对象。
    const diagnostics = [payload?.code, payload?.message, payload?.msg, payload?.hint, payload?.errmsg,
      payload?.error, payload?.detail, payload?.reason]
      .map((x) => (typeof x === 'string' ? x : (x && typeof x === 'object' ? JSON.stringify(x) : '')))
      .filter((x) => x !== '').join(' ')
    if (/unauthor|登录|凭据|credential|cookie|sid/i.test(diagnostics)) {
      throw new AdapterError('灵犀登录态已失效，请重新登录', { status: 401, permanent: true })
    }
    /**
     * **智点耗尽单独识别**（2026-12-06 实测）。
     *
     * `credits/runs` 回 403 + `智点不足（40337）`/`CreditInsufficient` 时，当天不会自愈。
     * 旧代码把它笼统映射成 404，于是每个请求都要重新「建会话 → 领 run → 403 → 换域名
     * 再 403 → 降级」，白烧 10~20 秒，界面表现就是"很慢、又没工具"。
     * 现在写进耗尽缓存：窗口内直接跳过 agent-runtime，也不再跨域名重试。
     */
    if (/智点|credit|额度/i.test(diagnostics) || payload?.result === 'CreditInsufficient') {
      creditExhaustedUntil = Date.now() + CREDIT_COOLDOWN_MS
      throw new AdapterError(`灵犀智点额度已用完（${diagnostics.slice(0, 60)}），原生工具通道不可用，不降级网页端`, { status: 404, exhausted: true })
    }
    /**
     * ⚠️ 2026-12-15 修正：不再把 403 一律改写成「模型或参数不可用」。
     *
     * 上游真实的 403 语义（**账号未实名认证 / 40331**）被抹掉后，下游只能靠猜，
     * 被判成「模型不存在」→ 整池 248 个模型被逐个撞（实测 2026-12-15 12:29）。
     * 现在保留真实状态码与上游原文，让下游按「账号未实名」处置（摘整条渠道 + 通知）。
     *
     * 只有**确实像参数/模型问题**的 403（原文点名了模型/参数，且不是实名问题）
     * 才继续沿用旧的 404 映射。
     */
    if (/模型|model|参数|parameter/i.test(diagnostics) && !/未实名|实名|real[\s_-]?name/i.test(diagnostics)) {
      throw new AdapterError(`灵犀模型或参数不可用（http ${response.status}）：${diagnostics.slice(0, 120)}`, { status: 404 })
    }
    throw new AdapterError(`灵犀接口拒绝（http ${response.status}）：${diagnostics.slice(0, 120)}`, { status: response.status })
  }
  if (response.status >= 400 && response.status < 500) {
    throw new AdapterError(`灵犀参数错误（http ${response.status}）：${String(payload?.message ?? text).slice(0, 120)}`, { status: 404 })
  }
  if (!response.ok) {
    throw new AdapterError(`灵犀服务错误（http ${response.status}）：${String(payload?.message ?? text).slice(0, 120)}`, { status: response.status })
  }
  return payload
}

async function apiBoth(path, credential, options) {
  try {
    return await api(BASE, path, credential, options)
  } catch (error) {
    if (error instanceof AdapterError && (error.status === 401 || error.exhausted === true)) throw error
    return api(KDOCS_BASE, path, credential, options)
  }
}

/**
 * 归一请求体 —— 照抄旧插件 `src/protocol/normalize.ts`：
 * 1. `content` 只能是字符串（分段数组一律 400 InvalidArgument），
 *    非数组非字符串（null/对象）也要变成空串；
 * 2. `role: 'developer'` 要换成 `system`；
 * 3. `tool_choice` 只能是字符串（对象一律 400），指定函数时降级成 `required`。
 */
export function normalizeAgentBody(raw) {
  const body = { ...raw }
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((message) => {
      if (message === null || typeof message !== 'object') return message
      const role = message.role === 'developer' ? 'system' : message.role
      const content = message.content
      if (typeof content === 'string') {
        return role === message.role ? message : { ...message, role }
      }
      if (!Array.isArray(content)) {
        // null / undefined / 对象都不被上游接受，缺内容就发空串
        return { ...message, role, content: '' }
      }
      const parts = content
        .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : null))
        .filter((text) => text !== null)
      return { ...message, role, content: parts.join('\n') }
    })
  }
  if (body.tool_choice !== null && typeof body.tool_choice === 'object') {
    body.tool_choice = body.tool_choice?.type === 'function' ? 'required' : 'auto'
  }
  if (typeof body.max_tokens === 'number') {
    body.base_llm_arguments = { ...(body.base_llm_arguments ?? {}), max_tokens: body.max_tokens }
    delete body.max_tokens
  }
  if (typeof body.reasoning_effort === 'string') {
    body.llm_arguments = { ...(body.llm_arguments ?? {}), reasoning_effort: body.reasoning_effort }
  }
  return body
}

/** 三步握手：建会话 + 领 run，返回后续 chat 需要的头。 */
/**
 * 计划模式（`plan_pro` / `plan_max`）**不能走 agent-runtime**：实测领 run 成功后
 * 对话端点一律 500 GatewayError。它们只在网页端 aigc 可用。
 * 所以发给 agent-runtime 的模型 id 要换成真实模型；选计划模式的用户拿到的仍是
 * 能干活的原生工具调用，而不是残废的纯聊天。
 */
const PLAN_MODES = new Set(['plan_pro', 'plan_max'])
const DEFAULT_AGENT_MODEL = 'deepseek-v4.1-flash'

function agentModelId(model) {
  const id = typeof model === 'string' ? model.trim() : ''
  if (id === '' || PLAN_MODES.has(id)) return DEFAULT_AGENT_MODEL
  return id
}

/**
 * 智点耗尽缓存。
 *
 * `credits/runs` 回 403 CreditInsufficient 后，当天不会自己恢复；旧代码每个请求都
 * 重新走「建会话 → 领 run → 403 → 降级」，白烧 10~20 秒。这里记住耗尽时刻，
 * 窗口内直接走 aigc，不再碰 agent-runtime。
 */
let creditExhaustedUntil = 0
const CREDIT_COOLDOWN_MS = 15 * 60 * 1000

function creditExhausted() {
  return Date.now() < creditExhaustedUntil
}

async function handshake(credential, model, lastUserText) {
  const session = await apiBoth('/api/aioffice/v1/cowork/sessions', credential, {
    method: 'POST',
    body: {
      session_type: 'cowork_client',
      agent_version: 2,
      env: { device_id: DEVICE_ID, device_name: 'dsh-connect-model-gateway', work_space_dir: '/tmp' },
    },
  })
  const sessionId = session?.data?.session_id
  if (typeof sessionId !== 'string') throw new AdapterError('灵犀没有返回 session_id', { status: 502 })
  const run = await apiBoth('/api/public/v1/credits/runs', credential, {
    method: 'POST',
    body: {
      // client_request_id 必须唯一：复用会让上游回 409 ResourceConflict
      client_request_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      session_id: sessionId,
      model_provider: 'lingxi',
      model_id: model,
      agent_input: {
        text: lastUserText, files: [], file_ids: [], expect_model: model, refs: [],
        permission_mode: 'default', current_mode: 'agent', browser_plugin_enabled: false,
      },
    },
  })
  const runId = run?.data?.run_id
  if (typeof runId !== 'string') throw new AdapterError('灵犀没有返回 run_id', { status: 502 })
  return {
    sessionId,
    groupId: run?.data?.group_id ?? runId,
    headers: {
      'X-Client-Type': 'lingxi_claw',
      'X-Client-Lang': 'zh-CN',
      'X-Cc-Agent-Type': 'lingxi_claw',
      'X-Request-Id': randomUUID(),
      'X-Cc-Session-ID': sessionId,
      'X-Cc-Run-ID': runId,
    },
  }
}

/** 把灵犀 SSE 帧翻译成 OpenAI SSE。 */
function translateFrame(payload, state) {
  const out = []
  const choice = payload?.choices?.[0]
  const base = { id: `chatcmpl-lingxi-${Date.now()}`, object: 'chat.completion.chunk' }
  if (typeof choice?.text === 'string' && choice.text !== '') {
    out.push({ ...base, choices: [{ index: 0, delta: { content: choice.text } }] })
  }
  if (typeof choice?.reasoning_content === 'string' && choice.reasoning_content !== '') {
    out.push({ ...base, choices: [{ index: 0, delta: { reasoning_content: choice.reasoning_content } }] })
  }
  if (Array.isArray(choice?.tool_calls)) {
    const calls = choice.tool_calls.map((call, index) => {
      const key = typeof call.index === 'number' ? call.index : index
      const prev = state.tools.get(key) ?? { id: '', name: '', args: '' }
      const id = typeof call.id === 'string' && call.id !== '' ? call.id : prev.id
      const name = typeof call.function?.name === 'string' && call.function.name !== '' ? call.function.name : prev.name
      const args = prev.args + (typeof call.function?.arguments === 'string' ? call.function.arguments : '')
      state.tools.set(key, { id, name, args })
      return { index: key, id, type: 'function', function: { name, arguments: call.function?.arguments ?? '' } }
    })
    out.push({ ...base, choices: [{ index: 0, delta: { tool_calls: calls } }] })
  }
  if (choice?.finish_reason) {
    out.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] })
  }
  if (payload?.usage !== undefined) {
    const usage = payload.usage
    out.push({
      ...base,
      choices: [],
      usage: {
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        total_tokens: usage.total_tokens ?? 0,
        ...(usage.prompt_tokens_details !== undefined ? { prompt_tokens_details: usage.prompt_tokens_details } : {}),
      },
    })
  }
  return out
}

/**
 * 网页端 aigc 通道的一次对话。
 *
 * 上游一次性把整段 SSE 读回来（实测它不是真流式：响应体到齐才返回），
 * 所以这里翻译完再一次性吐给下游 —— 对下游来说仍是一个正常的 OpenAI SSE。
 */

/** 诊断日志：排查「灵犀有没有工具」时看这个文件（只在出错/带工具时写，避免刷盘）。 */
function shimDiag(object) {
  try {
    const line = `${new Date().toISOString()} ${JSON.stringify(object)}\n`
    appendFileSync('/tmp/lingxi-shim.log', line)
  } catch { /* 日志失败不能影响主流程 */ }
}

/** 整块 JSON 形状的响应（上游 `stream:false` 时偶发）。 */
function aggregateAgentJson(text) {
  let payload
  try { payload = JSON.parse(text) } catch { payload = {} }
  const choice = payload?.choices?.[0]
  const toolCalls = (Array.isArray(choice?.tool_calls) ? choice.tool_calls : []).map((call, order) => ({
    id: typeof call?.id === 'string' && call.id !== '' ? call.id : `call_lingxi_${Date.now()}_${order}`,
    type: 'function',
    function: {
      name: typeof call?.function?.name === 'string' ? call.function.name : '',
      arguments: typeof call?.function?.arguments === 'string' && call.function.arguments !== ''
        ? call.function.arguments
        : JSON.stringify(call?.function?.arguments ?? {}),
    },
    index: order,
  })).filter((call) => call.function.name !== '')
  return {
    content: typeof choice?.text === 'string' ? choice.text : (typeof choice?.message?.content === 'string' ? choice.message.content : ''),
    reasoning: typeof choice?.reasoning_content === 'string' ? choice.reasoning_content : '',
    toolCalls,
    finishReason: choice?.finish_reason ?? '',
    usage: payload?.usage,
  }
}

/**
 * 把上游 SSE 文本聚合成一条完整 assistant 消息。
 *
 * 帧形状（agent-runtime）：`data: {"code":"Success","choices":[{text,reasoning_content,tool_calls}]}`。
 * 工具调用跨帧下发：首帧带 id+name，后续帧只拼 arguments，必须按 index 累积。
 */
function aggregateAgentSse(text) {
  const state = { tools: new Map() }
  let content = ''
  let reasoning = ''
  let finishReason = ''
  let usage
  for (const block of String(text ?? '').split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (raw === '' || raw === '[DONE]') continue
      let payload
      try { payload = JSON.parse(raw) } catch { continue }
      const choice = payload?.choices?.[0]
      if (typeof choice?.text === 'string' && choice.text !== '') content += choice.text
      if (typeof choice?.reasoning_content === 'string' && choice.reasoning_content !== '') reasoning += choice.reasoning_content
      if (Array.isArray(choice?.tool_calls)) {
        for (const call of choice.tool_calls) {
          const key = typeof call.index === 'number' ? call.index : 0
          const prev = state.tools.get(key) ?? { id: '', name: '', args: '' }
          const id = typeof call.id === 'string' && call.id !== '' ? call.id : prev.id
          const name = typeof call.function?.name === 'string' && call.function.name !== '' ? call.function.name : prev.name
          const args = prev.args + (typeof call.function?.arguments === 'string' ? call.function.arguments : '')
          state.tools.set(key, { id, name, args })
        }
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason
      if (payload?.usage !== undefined) usage = payload.usage
    }
  }
  const toolCalls = [...state.tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call], order) => ({
      id: call.id === '' ? `call_lingxi_${Date.now()}_${order}` : call.id,
      type: 'function',
      function: { name: call.name, arguments: call.args === '' ? '{}' : call.args },
      index,
    }))
  return { content, reasoning, toolCalls, finishReason, usage }
}

async function handleAigcChat(request, response, credential, body) {
  const model = typeof body.model === 'string' ? body.model : 'plan_pro'
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0
  const toolsPrompt = hasTools ? renderToolsPrompt(body.tools) : ''
  // 工具协议放在最前面：上游只吃一段文本，历史与问题都拼在后面。
  const history = flattenMessages(body.messages)
  const question = toolsPrompt === '' ? history : `${toolsPrompt}\n\n${history}`
  if (question.trim() === '') throw new AdapterError('灵犀网页端收到了空问题', { status: 400 })
  const thinking = body.reasoning_effort === 'none' ? 'disabled' : 'enabled'

  const startedAt = Date.now()
  const { text } = await openAigcChat(credential, { question, thinking }, { signal: request.signal })
  const translated = translateAigcSse(text)
  const { reasoning, errorMessage } = translated
  if (errorMessage !== '') throw new AdapterError(`灵犀网页端返回错误：${errorMessage.slice(0, 160)}`, { status: 502 })

  // 带工具时先看模型有没有按协议给出调用块；有就转成标准 tool_calls，
  // 没有则当普通答复透传（不能因为没调工具就判失败）。
  const toolCall = hasTools ? parseToolCall(translated.content) : null
  shimDiag({
    tools: hasTools ? body.tools.length : 0,
    toolNames: hasTools ? body.tools.map((t) => t?.function?.name ?? t?.name).slice(0, 12) : [],
    msgs: Array.isArray(body.messages) ? body.messages.length : 0,
    questionChars: question.length,
    ms: Date.now() - startedAt,
    contentChars: translated.content.length,
    reasoningChars: reasoning.length,
    toolCall: toolCall?.call.name ?? null,
  })
  let content = toolCall === null ? translated.content : toolCall.textBefore
  if (content === '' && reasoning === '' && toolCall === null) {
    throw new AdapterError('灵犀网页端没有返回任何内容', { status: 502 })
  }
  /**
   * 空正文兜底：上游经常「思考写完了、正文一句没给」就 end。
   * 这时下游（引擎/故障转移）会把整条流判成「没有产出内容」→ 摘渠道 → 每次
   * 白等十几秒再切走。思考本身也是模型产出，宁可让用户看到思考，也不能判空。
   */
  /**
   * **不再把思考当正文兜底**（2026-12-06 实测校正）。
   *
   * 上游正文为空时，旧兜底会把整段 reasoning 倒进 content。aigc 通道的 reasoning
   * 是复述式独白（「用户说"继续"，我将先阅读源码…」），最长一次 1552 字，用户看到的
   * 就是"跟 APP 里对话一样"的怪回复。宁可判失败让故障转移切走，也不发这种内容。
   */
  /**
   * 思考透传：贴合其他渠道的「思考中 / 思考块」体验。
   *
   * 注意 aigc 通道的 `reasoning` 不是原生思维链，而是 WPS 网页版的复述式
   * 独白（「用户现在说X，我将…」）。它不完美，但能让界面出现「思考中」和
   * 思考块，与其它渠道的行为一致；不传的话灵犀看起来像残废渠道。
   */
  const visibleReasoning = reasoning

  const id = `chatcmpl-lingxi-${Date.now()}`
  const callId = toolCall === null ? '' : `call_lingxi_${Date.now()}`
  if (body.stream === false) {
    json(response, 200, {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(visibleReasoning === '' ? {} : { reasoning_content: visibleReasoning }),
          ...(toolCall === null ? {} : {
            tool_calls: [{
              id: callId,
              type: 'function',
              function: { name: toolCall.call.name, arguments: toolCall.call.arguments },
            }],
          }),
        },
        finish_reason: toolCall === null ? 'stop' : 'tool_calls',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
    return
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const write = (obj) => response.write(`data: ${JSON.stringify(obj)}\n\n`)
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  if (visibleReasoning !== '') write({ ...base, choices: [{ index: 0, delta: { reasoning_content: visibleReasoning } }] })
  if (content !== '') write({ ...base, choices: [{ index: 0, delta: { content } }] })
  if (toolCall !== null) {
    write({
      ...base,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: callId,
            type: 'function',
            function: { name: toolCall.call.name, arguments: toolCall.call.arguments },
          }],
        },
      }],
    })
  }
  write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: toolCall === null ? 'stop' : 'tool_calls' }] })
  write({ ...base, choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
  response.write('data: [DONE]\n\n')
  response.end()
}

/** 旧通道（agent-runtime）：支持 tools，但本机实测 500，只作回退。 */
async function handleAgentRuntimeChat(request, response, credential, body) {
  // 智点耗尽窗口内不领 run，直接让上层降级到 aigc（省 10~20 秒）。
  if (creditExhausted()) {
    throw new AdapterError('灵犀智点额度已用完（缓存），原生工具通道不可用，不降级网页端', { status: 404, exhausted: true })
  }
  const model = agentModelId(body.model)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find((m) => m?.role === 'user')
  const lastText = typeof lastUser?.content === 'string'
    ? lastUser.content
    : Array.isArray(lastUser?.content)
      ? lastUser.content.filter((p) => p?.type === 'text').map((p) => p.text).join('')
      : ''
  const handshakeInfo = await handshake(credential, model, lastText)
  const agentBody = normalizeAgentBody({ ...body, model, stream: body.stream !== false })
  const upstream = await fetch(`${BASE}/api/public/v1/agent-runtime/chat/completions`, {
    method: 'POST',
    headers: baseHeaders(credential, {
      'content-type': 'application/json',
      accept: body.stream === false ? 'application/json' : 'text/event-stream',
      ...handshakeInfo.headers,
    }),
    body: JSON.stringify(agentBody),
    signal: request.signal ?? AbortSignal.timeout(300_000),
  })
  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '')
    openAiError(response, upstream.status === 401 ? 401 : 502, 'lingxi_upstream', text.slice(0, 300))
    return
  }

  if (body.stream === false) {
    /**
     * 上游即使 `stream:false` 也回 **SSE 文本**（`data: {...}\n\n`），不是一整块 JSON。
     * 早期这里直接 JSON.parse 整段文本，必然失败 → content 恒为空、工具调用丢失。
     * 现在按帧解析再聚合。
     */
    const text = await upstream.text()
    // 上游对 `stream:false` 有时回整块 JSON、有时回 SSE 帧，两种都要认。
    const aggregate = text.trim().startsWith('{')
      ? aggregateAgentJson(text)
      : aggregateAgentSse(text)
    const message = {
      role: 'assistant',
      content: aggregate.content,
      ...(aggregate.reasoning === '' ? {} : { reasoning_content: aggregate.reasoning }),
      ...(aggregate.toolCalls.length === 0 ? {} : { tool_calls: aggregate.toolCalls }),
    }
    json(response, 200, {
      id: `chatcmpl-lingxi-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message,
        finish_reason: aggregate.toolCalls.length > 0 ? 'tool_calls' : (aggregate.finishReason || 'stop'),
      }],
      usage: aggregate.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
    return
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const state = { tools: new Map() }
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const write = (obj) => response.write(`data: ${JSON.stringify(obj)}\n\n`)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const line = frame.split(/\r?\n/).find((part) => part.startsWith('data:'))
        if (line === undefined) continue
        const text = line.slice(5).trim()
        if (text === '[DONE]') continue
        let payload
        try { payload = JSON.parse(text) } catch { continue }
        const diagnostic = [payload?.code, payload?.message, payload?.errmsg, payload?.error, payload?.detail, payload?.reason]
          .filter((x) => typeof x === 'string').join(' ')
        if (/audit|敏感|违规|sensitive/i.test(diagnostic)) {
          write({ error: { message: `灵犀审核拦截：${diagnostic.slice(0, 160)}`, type: 'invalid_request_error', code: 'audit_blocked' } })
          continue
        }
        for (const chunk of translateFrame(payload, state)) write(chunk)
      }
    }
  } catch (error) {
    // 必须带英文 TRANSPORT 关键词：宿主只按文本归因，纯中文会被判成不可重试
    write({ error: { message: truncationMessage(`灵犀：${error instanceof Error ? error.message : String(error)}`), type: 'api_error', code: 'upstream_stream_truncated' } })
  } finally {
    write({ choices: [], usage: {} })
    response.write('data: [DONE]\n\n')
    response.end()
  }
}

/** WPS 固定使用原生工具通道；失败向宿主报错，绝不降级到网页聊天。 */
async function handleChat(request, response, credential, body) {
  try {
    await handleAgentRuntimeChat(request, response, credential, body)
  } catch (error) {
    shimDiag({
      route: 'agent-runtime-only',
      fallback: false,
      reason: String(error?.message ?? error).slice(0, 300),
    })
    throw error
  }
}

/**
 * 启动本地灵犀转发端点。
 * @returns {Promise<{url:string, token:string, close:()=>Promise<void>}>}
 */
export async function startLingxiShim(options) {
  const token = randomBytes(24).toString('base64url')
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/v1/chat/completions') {
      json(response, 404, { error: 'not found' })
      return
    }
    if (request.method !== 'POST') {
      json(response, 405, { error: 'method not allowed' })
      return
    }
    const auth = request.headers.authorization ?? ''
    if (!secretsEqual(auth.replace(/^Bearer\s+/i, ''), token)) {
      openAiError(response, 401, 'invalid_token', 'invalid shim token')
      return
    }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 8 * 1024 * 1024) throw new Error('request too large')
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      // 同另两个 shim：`x-mgw-account` 是 Auto 指定的候选账号，缺省走当前账号。
      const accountHint = String(request.headers['x-mgw-account'] ?? '').trim()
      const credential = await options.credential(accountHint === '' ? undefined : accountHint)
      if (credential === undefined) throw new AdapterError('灵犀还没有登录', { permanent: true })
      await handleChat(request, response, credential, body)
      options.onChat?.()
    } catch (error) {
      if (response.headersSent === false) {
        const status = error instanceof AdapterError ? (error.status === 401 ? 401 : 502) : 400
        openAiError(response, status, 'lingxi_error', error instanceof Error ? error.message : String(error))
      }
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  // 踩过的坑：以前把 Promise 的 resolve 直接当 listen 回调，resolve() 不带参数，
  // port 恒为 undefined，shim.url 变成 http://127.0.0.1:undefined —— 灵犀整条链路
  // 因此一直连不上。端口必须从 server.address() 取。
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
