/**
 * 灵犀「网页端」通道（aigc）。
 *
 * 为什么要有这条通道（2026-12-06 实测）：
 * 桌面客户端私有通道（`agent-runtime` + `credits/runs`）在本机实测**全线不通**：
 * - 领 run 走 `model_provider=lingxi` → 403 `CreditInsufficient`（智点不足）；
 * - 走 `model_provider=lingxi_plan` → 领得到 run，但 `agent-runtime/chat/completions`
 *   一律 500 `GatewayError`（三个域名 lingxi.wps.cn / lingxi.kdocs.cn / 365.kdocs.cn
 *   全试过，UA、KSO 指纹、X-Client-Type、请求体各种变体都试过）。
 * 但**余额接口一直显示 262 智点**，说明不是真的没额度，而是网页端根本不经过那套
 * credits 计费口。
 *
 * 网页端走的是完全不同的两条 HTTP 调用：
 *   1. `POST /api/aigc/v3/assistant/sessions` → 拿 `session_id`；
 *   2. `POST /api/aigc/v3/assistant/sessions/{id}/completions` → SSE 流。
 *
 * 帧格式和 OpenAI 差很远（不是 `choices[].delta.content`）：
 * - 事件名 `event:execution` / `event:aigc` / `event:finish`；
 * - 正文在 `data:{type:"text", data:"正文"}`，思考在 `type:"reasoning"`（`data.text`）；
 * - 没有 `[DONE]`，靠 `type:"end"` 收尾；
 * - 正文与思考都有 `fallback:{type, content}` 冗余一份，取 `data` 优先。
 *
 * 已知限制（实测结论，写在这里免得后人再踩）：
 * - **不支持 tools**：请求体带 `tools` 也不会产生 tool_call 帧，上游直接忽略。
 *   所以这条通道只做纯文本/图片问答；需要工具调用时必须走 agent-runtime。
 * - **模型选不动**：`expect_model` / `model` / query 参数都传了，上游一律回
 *   `model-s`（WPS 自研的「自动派单」模型）。也就是这条通道只有一个模型。
 * - **无跨轮记忆**：同一个 session 的第二轮不带 `reference_group_id` 时不记得上文。
 *   要连续对话就得把历史拼进 `question`（见 `flattenMessages`）。
 *
 * @module dsh-connect-model-gateway/core/lingxi-aigc
 */

import { AdapterError } from './adapter.js'

const BASE = 'https://lingxi.wps.cn'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
const CLIENT_TYPE = 'pc_web'
const ENTRANCE = 'web'

/** 建会话 + 对话的路径。 */
export const SESSIONS_PATH = '/api/aigc/v3/assistant/sessions'

/**
 * 网页端要求的头。
 *
 * `X-Cc-Version: 1` / `X-Client-Type: pc_web` / `X-Cc-Entrance: web` 三件套是
 * 官方前端 `index-DpOyWn7b.js` 里 `Smt()` 函数的原样（`mC()` 在 pc_web 下返回
 * `pc_web`，`Toe()` 返回 `web`）。少任何一个都可能被上游按不同客户端口径处理。
 */
function headers(credential, extra = {}) {
  const cookie = String(credential?.cookie ?? '').trim()
  const result = {
    Cookie: cookie,
    'User-Agent': UA,
    Referer: `${BASE}/`,
    Accept: 'application/json',
    ...extra,
  }
  // 部分账号的会话只在这一侧有效，灰度分支要带区域头。
  const branch = /copilot_server_branch=([^;]+)/.exec(cookie)
  if (branch !== null) result['X-Cc-Region'] = branch[1].trim()
  return result
}

async function post(path, credential, body, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(credential, { 'content-type': 'application/json', ...(options.headers ?? {}) }),
    body: JSON.stringify(body),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000),
  })
  const text = await response.text().catch(() => '')
  let payload
  try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = {} }
  if (!response.ok) {
    const diagnostic = [payload?.code, payload?.result, payload?.message, payload?.msg, payload?.hint]
      .filter((item) => typeof item === 'string').join(' ')
    if (response.status === 401) {
      throw new AdapterError('灵犀登录态已失效，请重新登录', { status: 401, permanent: true })
    }
    throw new AdapterError(`灵犀网页端失败（http ${response.status}）：${diagnostic.slice(0, 160)}`, { status: response.status })
  }
  return { payload, text }
}

/** 建会话，拿到 session_id。 */
export async function createAigcSession(credential, options = {}) {
  const { payload } = await post(SESSIONS_PATH, credential, { title: '新会话' }, options)
  const sessionId = payload?.data?.session_id
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new AdapterError('灵犀网页端没有返回 session_id', { status: 502 })
  }
  return sessionId
}

/**
 * 把 DSH 的 messages 压成「一段文本」。
 *
 * 上游 `question` 只吃字符串，且不认多轮（除非带 `reference_group_id`）。
 * 这里把历史按「用户: / 助手: 」拼在当前问题前面，实测这样模型能记住上文
 * （「我叫张三」→「你叫张三」），比每轮新建会话丢掉上下文好得多。
 */
function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .filter((item) => item !== '')
    .join('\n')
}

/** 单条 system 消息最多保留的字符数；DSH 的系统提示可达数万字，全塞会把协议淹没。 */
const SYSTEM_PROMPT_MAX = 8000
/** 历史最多保留的最近条数（不含当前用户消息）。 */
const HISTORY_MAX_MESSAGES = 3
/** 单条消息最多保留的字符数：读文件/跑命令的返回动辄几万字，全塞上游必爆。 */
const MESSAGE_MAX = 2500
/** 整个 question 的硬上限；超了从最早的条目开始丢。 */
const QUESTION_MAX = 14000

/** 截断单条消息文本。 */
function clipText(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text
  return `${text.slice(0, max)}\n…（已截断 ${text.length - max} 字）`
}

export function flattenMessages(messages) {
  const parts = []
  const all = Array.isArray(messages) ? messages : []
  // 只保留最近几轮：更早的对话对当前动作没帮助，却会把 question 顶到几万字符。
  const kept = new Set()
  let userSeen = 0
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i]?.role === 'user') userSeen += 1
    if (userSeen > HISTORY_MAX_MESSAGES) break
    kept.add(i)
  }
  for (const [index, message] of all.entries()) {
    if (!kept.has(index)) continue
    const role = message?.role
    const text = flattenContent(message?.content)
    // 工具调用 / 工具结果也要拼进历史，否则模型不知道自己刚调过什么、
    // 上一轮工具返回了什么，会反复调同一个工具。
    if (role === 'assistant' && Array.isArray(message?.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = call?.function?.name ?? ''
        const args = call?.function?.arguments ?? ''
        if (name !== '') parts.push(`助手调用工具: ${name}(${args})`)
      }
      if (text.trim() !== '') parts.push(`助手: ${text}`)
      continue
    }
    if (role === 'tool') {
      const name = message?.name ?? message?.tool_call_id ?? '工具'
      if (text.trim() !== '') parts.push(`工具结果(${name}): ${clipText(text, MESSAGE_MAX)}`)
      continue
    }
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue
    if (text.trim() === '') continue
    if (role === 'user') parts.push(`用户: ${clipText(text, MESSAGE_MAX)}`)
    else if (role === 'assistant') parts.push(`助手: ${clipText(text, MESSAGE_MAX)}`)
    else parts.push(`系统要求: ${text.length > SYSTEM_PROMPT_MAX ? `${text.slice(0, SYSTEM_PROMPT_MAX)}\n…（系统提示过长已截断）` : text}`)
  }
  // 总长兜底：从最早的条目开始丢，保证最近的用户问题一定留下。
  let joined = parts.join('\n')
  while (joined.length > QUESTION_MAX && parts.length > 1) {
    parts.shift()
    joined = parts.join('\n')
  }
  return joined
}

/**
 * 把 OpenAI `tools` 渲染成提示词。
 *
 * 为什么走提示词：网页端 aigc 通道**不吃 `tools` 字段**（2026-12-06 实测：
 * 请求体带 tools 不报错，但响应里永远没有 tool_call 帧，上游直接忽略）。
 * 而桌面端的 agent-runtime 通道虽然支持 tools，却整条链路 500。所以工具调用
 * 只能由我们自己用文本协议模拟：把工具清单写进提示词，让模型输出固定格式的
 * 调用块，再由 shim 解析成标准 `tool_calls` 交还给引擎。
 *
 * 协议故意选冷门标记（`<tool_call>`），避免和模型自己的代码块、引用冲突。
 */
export function renderToolsPrompt(tools) {
  const list = (Array.isArray(tools) ? tools : [])
    .map((tool) => {
      const fn = tool?.function ?? tool
      const name = typeof fn?.name === 'string' ? fn.name : ''
      if (name === '') return null
      // 描述只留前 60 字：完整 description 经常是几段话，55 个工具堆起来能到几万字符，
      // 实测会把工具协议彻底淹没（模型直接忽略、只写正文）。
      const desc = typeof fn?.description === 'string' ? fn.description.replace(/\s+/g, ' ').slice(0, 60) : ''
      // 只列参数名，不铺完整 JSON Schema —— 参数细节模型能按名字推断。
      const props = fn?.parameters?.properties
      const required = Array.isArray(fn?.parameters?.required) ? fn.parameters.required : []
      const paramNames = props !== null && typeof props === 'object' ? Object.keys(props) : []
      const params = paramNames.length === 0
        ? '无'
        : paramNames.map((key) => (required.includes(key) ? `${key}*` : key)).join(', ')
      return `- ${name}${desc === '' ? '' : `: ${desc}`} | 参数: ${params}`
    })
    .filter(Boolean)
  if (list.length === 0) return ''
  const first = (Array.isArray(tools) ? tools : []).map((t) => t?.function?.name ?? t?.name).filter((n) => typeof n === 'string' && n !== '')[0] ?? 'bash'
  return [
    '【宿主工具 · 必须遵守】',
    '下列工具由宿主真实执行。要做事就输出调用块，**不要回答"我没有权限"**。',
    '格式（只输出这一行，不要代码块、不要解释）：',
    '<tool_call>{"name":"工具名","arguments":{"参数":值}}</tool_call>',
    `例：<tool_call>{"name":"${first}","arguments":{}}</tool_call>`,
    '一次一个工具；拿到结果再继续。（参数后带 * 为必填）',
    '工具清单：',
    ...list,
  ].join('\n')
}

/**
 * 从模型输出里提取工具调用。
 *
 * 容错四种常见写法：`<tool_call>` 标记、```tool_call 代码块、裸 JSON 对象
 * （模型经常省略标记），只取第一个调用。
 */
export function parseToolCall(text) {
  const raw = String(text ?? '')
  const candidates = []
  const tagged = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i.exec(raw)
  if (tagged !== null) candidates.push(tagged[1])
  const fenced = /```(?:tool_call|json)?\s*(\{[\s\S]*?\})\s*```/i.exec(raw)
  if (fenced !== null) candidates.push(fenced[1])
  // 裸 JSON：只认同时带 name 和 arguments 的对象，避免把普通答复里的 JSON 当工具调用
  const bare = /\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"arguments"\s*:\s*(\{[\s\S]*?\})\s*\}/.exec(raw)
  if (bare !== null) candidates.push(bare[0])

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      const name = typeof parsed?.name === 'string' ? parsed.name : ''
      if (name === '') continue
      const args = parsed?.arguments
      const argumentsText = typeof args === 'string' ? args : JSON.stringify(args ?? {})
      return {
        call: { name, arguments: argumentsText },
        // 调用块前面的说明文字保留成正文，调用块本身与代码块标记都剔掉
        textBefore: raw
          .split(candidate)[0]
          .replace(/<tool_call>[\s\S]*$/i, '')
          .replace(/```(?:tool_call|json)?\s*$/i, '')
          .trim(),
      }
    } catch { /* 解析失败就试下一个候选 */ }
  }
  return null
}

/**
 * 发起一次对话，返回可读流的 Response（上游原始 SSE 字节流）。
 *
 * 思考档位：网页端 `thinking` 取 `enabled` / `disabled` / `auto`，
 * DSH 的 `reasoningEffort` 是 `low`/`high`/`max`，映射成 enabled/disabled。
 */
export async function openAigcChat(credential, body, options = {}) {
  const sessionId = options.sessionId ?? await createAigcSession(credential, options)
  const question = String(body.question ?? '')
  const requestBody = {
    question,
    group_id: '',
    thinking: body.thinking === 'enabled' ? 'enabled' : body.thinking === 'disabled' ? 'disabled' : 'auto',
  }
  if (body.referenceGroupId !== undefined && body.referenceGroupId !== '') {
    requestBody.reference_group_id = body.referenceGroupId
  }
  const { text } = await post(`${SESSIONS_PATH}/${sessionId}/completions`, credential, requestBody, {
    ...options,
    headers: { 'X-Cc-Version': '1', 'X-Client-Type': CLIENT_TYPE, 'X-Cc-Entrance': ENTRANCE, accept: 'text/event-stream' },
  })
  return { sessionId, text }
}

/**
 * 把上游 SSE 文本翻译成「纯正文 + 思考」两段。
 *
 * 帧形状：`event:execution` + `data:{"type":"text","data":"..."}`。
 * `type` 取值里我们关心三个：`text`（正文）、`reasoning`（思考）、`error`（上游报错）。
 */
export function translateAigcSse(text) {
  let content = ''
  let reasoning = ''
  let groupId = ''
  let errorMessage = ''
  for (const block of String(text).split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue
      const raw = line.slice(5).trim()
      if (raw === '' || raw === '[DONE]') continue
      let payload
      try { payload = JSON.parse(raw) } catch { continue }
      const type = payload?.type
      if (typeof payload?.group_id === 'string') groupId = payload.group_id
      if (type === 'text') {
        const value = typeof payload.data === 'string' ? payload.data
          : typeof payload.fallback?.content === 'string' ? payload.fallback.content : ''
        content += value
      } else if (type === 'reasoning') {
        const value = typeof payload.data === 'string' ? payload.data
          : typeof payload.data?.text === 'string' ? payload.data.text
            : typeof payload.fallback?.content === 'string' ? payload.fallback.content : ''
        reasoning += value
      } else if (type === 'error' || payload?.result === 'InvalidArgument') {
        errorMessage = String(payload?.msg ?? payload?.message ?? payload?.result ?? '灵犀返回错误')
      }
    }
  }
  return { content, reasoning, groupId, errorMessage }
}
