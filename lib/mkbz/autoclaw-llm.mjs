/**
 * AutoClaw（智谱清言）国内站的推理适配器。
 *
 * 协议取自 dsh-providers-hub@2.67.261228 的 autoclaw-adapter / autoclaw
 * （真机取证），改成插件自己的直连形态：
 *   · 传输层用注入的 fetchImpl（受统一防风控管辖）；
 *   · 凭据从本地账号池取（AUTOCLAW_ACCOUNT_*），不走任何 RPC；
 *   · 模型目录从上游 `autoclaw-model-config` 实时取（实测 6 个模型）。
 *
 * ## 关键协议点（都是踩过的坑）
 *
 * 1. **`X-Version` 是硬校验头** —— 缺它 → HTTP 500 且**响应体为空**
 *    （不像 401/400/406 那样给原因，症状极具误导性）。加上即 200。
 * 2. **鉴权走 `X-Authorization`**（不是 `Authorization`）。
 * 3. **签名三头**：X-Auth-Appid / X-Auth-TimeStamp / X-Auth-Sign
 *    （md5(`${appId}&${ts}&${appKey}`)）。
 * 4. **首条 system 必须是白名单前缀** —— 网关做精确匹配，不匹配回 406。
 *    用户自己的 system 提示词拆成第二条保留（人设/工具不丢）。
 * 5. **思考档位本地校验** —— 上游对非法档位**回 200 并按最贵那档跑**
 *    （静默透传＝用户为 max 付钱却看到「未思考」）⇒ 丢弃时必须留痕。
 *
 * @module local-credit-expiry/mkbz/autoclaw-llm
 */

import { createHash } from 'node:crypto'

var AUTOCLAW_CLIENT_VERSION = '2.1.1'
var AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX = 'You are AutoClaw. Answer the user directly and concisely'
var AUTOCLAW_DECLARED_EFFORTS = ['low', 'high', 'max']
var AUTOCLAW_CHAT_PATH = '/autoclaw-proxy/proxy/autoclaw/chat/completions'
var AUTOCLAW_MODEL_CONFIG_PATH = '/autoclaw-proxy/proxy/autoclaw-model-config'

function calculateAutoclawSign(appId, timestamp, appKey) {
  return createHash('md5').update(`${appId}&${timestamp}&${appKey}`).digest('hex')
}

function cleanBearerToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string') return ''
  return rawToken.trim().replace(/^Bearer\s+/i, '').trim()
}

/** 模型 id 归一：面板上的短名 → 上游的 wire id。 */
function normalizeAutoclawModel(modelId) {
  const trimmed = String(modelId ?? '').trim()
  if (trimmed === '') return 'zai_glm-5.3-flash'
  if (trimmed.startsWith('zai_') || trimmed.startsWith('zaicoding_')) return trimmed
  if (trimmed === 'glm-5.3-flash') return 'zai_glm-5.3-flash'
  if (trimmed === 'glm-5.3' || trimmed === 'glm-5.3-coding') return 'zaicoding_glm-5.3'
  if (trimmed === 'auto') return 'zai_auto'
  return 'zai_glm-5.3-flash'
}

/**
 * 思考档位本地校验。
 *
 * ⚠️ 上游对非法档位**回 200 并按最贵那档跑** ⇒ 静默透传会让用户白花钱。
 *    返回 `{ effort }` 或 `{ dropped, reason }`（丢弃时上游代码要留痕）。
 */
function autoclawEffortForRequest(requested, declared) {
  if (requested === undefined) return {}
  const effort = String(requested).trim()
  if (effort.length === 0) return {}
  const set = declared ?? []
  if (set.includes(effort)) return { effort }
  return {
    dropped: effort,
    reason: set.length === 0 ? '本模型未声明任何思考档位' : `本模型只声明 ${set.join('/')}`,
  }
}

/**
 * 注入白名单前缀，拆开用户自己的 system 提示词。
 *
 * ⚠️ 网关对首条 system 做**精确匹配**（不匹配回 406），而用户的 system
 *    提示词不能丢 ⇒ 拆成两条：第 0 条纯白名单、第 1 条原生 system。
 */
function prepareAutoclawMessages(messages) {
  const rawList = Array.isArray(messages) ? [...messages] : []
  if (rawList.length === 0) {
    return [{ role: 'system', content: AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX }]
  }
  const first = rawList[0]
  if (first?.role === 'system' && first?.content === AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX) {
    return rawList
  }
  if (first?.role === 'system') {
    let rawText = ''
    if (typeof first.content === 'string') rawText = first.content.trim()
    else if (Array.isArray(first.content)) {
      rawText = first.content
        .map((p) => (typeof p === 'string' ? p : p?.text ?? ''))
        .join('\n')
        .trim()
    }
    const rest = rawList.slice(1)
    const head = [{ role: 'system', content: AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX }]
    if (rawText !== '') head.push({ role: 'system', content: rawText })
    return [...head, ...rest]
  }
  return [{ role: 'system', content: AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX }, ...rawList]
}

/** 推理请求头（X-Version 缺失 = 空 body 的 500）。 */
function buildAutoclawHeaders(options) {
  const ts = (options.timestamp ?? Math.floor(Date.now() / 1000)).toString()
  const sign = calculateAutoclawSign(options.product.appId, ts, options.product.appKey)
  const cleanToken = cleanBearerToken(options.accessToken)
  const headers = {
    'Content-Type': 'application/json',
    'X-Version': AUTOCLAW_CLIENT_VERSION,
    'X-Auth-Appid': options.product.appId,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': sign,
    'X-Authorization': `Bearer ${cleanToken}`,
    'X-Request-Model': options.modelId,
    'X-Product': options.product.product,
  }
  if (options.stream !== false) headers['Accept'] = 'text/event-stream'
  return headers
}

/** 上游模型目录（实测 6 条）。 */
async function fetchAutoclawRemoteModels(credential, product, deps = {}) {
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const token = cleanBearerToken(credential?.access_token)
  if (token === '') return []
  const ts = Math.floor(Date.now() / 1000).toString()
  const headers = {
    'Content-Type': 'application/json',
    'X-Version': AUTOCLAW_CLIENT_VERSION,
    'X-Auth-Appid': product.appId,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': calculateAutoclawSign(product.appId, ts, product.appKey),
    'Authorization': `Bearer ${token}`,
    'X-Authorization': `Bearer ${token}`,
    'X-Lang': 'zh-CN',
    'X-Channel': 'official',
    'User-Agent': 'AutoClaw/2.1.0 (win)',
  }
  try {
    const response = await fetcher(`${product.apiBase}${AUTOCLAW_MODEL_CONFIG_PATH}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(product.requestTimeoutMs ?? 30000),
    })
    if (!response.ok) return []
    const body = await response.json().catch(() => null)
    const rows = Array.isArray(body?.models) ? body.models : []
    return rows
      .map((m) => ({
        id: String(m?.id ?? ''),
        name: String(m?.name ?? m?.id ?? ''),
        contextWindow: Number(m?.contextWindow) || 1048576,
        maxTokens: Number(m?.maxTokens) || 131072,
        inputModalities: Array.isArray(m?.input) ? m.input : ['text'],
        supportsImage: Array.isArray(m?.input) ? m.input.includes('image') : false,
      }))
      .filter((m) => m.id !== '')
  } catch {
    return []
  }
}

/** 把消息转成 OpenAI 形状（文本 + 图片 URL）。 */
function serializeMessages(messages) {
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    let content = message.content
    if (Array.isArray(content)) {
      const parts = []
      for (const part of content) {
        if (typeof part === 'string') parts.push({ type: 'text', text: part })
        else if (part?.type === 'text') parts.push({ type: 'text', text: String(part.text ?? '') })
        else if (part?.type === 'image_url') parts.push({ type: 'image_url', image_url: { url: part.image_url?.url ?? part.url ?? '' } })
      }
      content = parts
    } else {
      content = String(content ?? '')
    }
    out.push({ role, content })
  }
  return out
}

/** 解析 OpenAI SSE 流（text delta + tool_calls）。 */
async function* consumeOpenAiSse(response, options = {}) {
  const decoder = new TextDecoder()
  let buffer = ''
  const reader = response.body?.getReader?.()
  if (reader === undefined) {
    const text = await response.text()
    for (const line of text.split('\n')) {
      const chunks = parseSseLine(line)
      if (chunks !== null) for (const chunk of chunks) yield chunk
    }
    return
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        const chunks = parseSseLine(line)
        if (chunks !== null) for (const chunk of chunks) yield chunk
      }
    }
  } finally {
    if (options.signal?.aborted !== true) { try { reader.releaseLock?.() } catch { /* 忽略 */ } }
  }
}

/**
 * 解析一行 SSE → 引擎的 chunk 形状。
 *
 * ⚠️⚠️ **形状必须与引擎一致**（dsh-llm 的 AssistantStreamAccumulator.push）：
 *   · 文本：  `{ type: 'text-delta', index, text }`
 *   · 思考：  `{ type: 'reasoning-delta', index, text }`
 *   · 工具：  `{ type: 'tool-call-delta', index, id, name?, argumentsDelta }`
 *   `index` 必填（`safeIndex` 校验），`text` 必须是字符串。
 *
 *   ⚠️ **不能只发 `{ text }`** —— 引擎按 `chunk.type` 分派，缺 type 会落到
 *   `assertNever` ⇒ 报「unreachable variant in AssistantStreamAccumulator.push」
 *   （现场：整个模型不可用，报错信息里还带着内容片段，极难定位）。
 *
 * @returns {object[]|null} 0~n 个 chunk；null 表示这行不含内容
 */
function parseSseLine(line) {
  const text = String(line ?? '').trim()
  if (text === '' || !text.startsWith('data:')) return null
  const payload = text.slice(5).trim()
  if (payload === '[DONE]') return null
  let obj
  try { obj = JSON.parse(payload) } catch { return null }
  const delta = obj?.choices?.[0]?.delta
  if (delta === undefined || delta === null) return null
  const out = []
  // ⚠️ 思考内容：不同上游字段名不一样（reasoning_content / reasoning）
  const reasoning = typeof delta.reasoning_content === 'string'
    ? delta.reasoning_content
    : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
  // ⚠️⚠️ **思考与正文必须用不同的 index** —— 引擎的 assembler 用
  //    `ensure(chunk.index, blockType)` 建块：**同一个 index 只会创建一个块**，
  //    blockType 由第一个 chunk 决定。思考与正文都发 index:0 ⇒ 正文被并进
  //    思考块 ⇒ **界面上只有思考过程、没有回复**（现场症状）。
  //    上游 openai-compat 用 `nextIndex++` 给每种 block 独立编号，本实现同款。
  if (reasoning !== '') out.push({ type: 'reasoning-delta', index: 0, text: reasoning })
  if (typeof delta.content === 'string' && delta.content !== '') {
    out.push({ type: 'text-delta', index: 1, text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) {
      if (call === null || typeof call !== 'object') continue
      const id = typeof call.id === 'string' ? call.id : ''
      const name = typeof call.function?.name === 'string' ? call.function.name : ''
      const args = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
      if (id === '' && name === '' && args === '') continue
      out.push({
        type: 'tool-call-delta',
        // ⚠️ index 必须与 reasoning(0)/text(1) 错开：引擎按 index 建块，
        //    同 index 会互相覆盖（工具调用会顶掉正文或思考）。
        index: 2 + (Number.isInteger(call.index) ? call.index : 0),
        id,
        ...(name === '' ? {} : { name }),
        argumentsDelta: args,
      })
    }
  }
  return out.length === 0 ? null : out
}

export {
  AUTOCLAW_CHAT_PATH,
  AUTOCLAW_CLIENT_VERSION,
  AUTOCLAW_DECLARED_EFFORTS,
  AUTOCLAW_MODEL_CONFIG_PATH,
  AUTOCLAW_REQUIRED_SYSTEM_PROMPT_PREFIX,
  autoclawEffortForRequest,
  buildAutoclawHeaders,
  calculateAutoclawSign,
  cleanBearerToken,
  consumeOpenAiSse,
  fetchAutoclawRemoteModels,
  normalizeAutoclawModel,
  parseSseLine,
  prepareAutoclawMessages,
  serializeMessages,
}
