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

/**
 * 把一个内容块里能作为文本发送的内容取出来。
 * 图片（image）/工具调用（tool-call）/思考（reasoning）走各自的通道，不在这里出文本。
 */
function autoclawBlockText(block) {
  if (typeof block === 'string') return block
  if (block === null || typeof block !== 'object') return ''
  if (block.type === 'text') return String(block.text ?? '')
  if (block.type === 'reasoning') return '' // 思考不回传（上一轮的思考不是上下文）
  if (block.type === 'file') {
    // 引擎的 file 块（附件引用）：上游没有对应的 OpenAI 字段，给一个可读占位，不丢存在性
    const ref = block.attachment ?? {}
    const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : '未命名文件'
    const id = typeof ref.attachmentId === 'string' ? ref.attachmentId : ''
    return `[file ${name}${id === '' ? '' : ` (${id})`} 已上传，正文未内联]`
  }
  return ''
}

/**
 * 收集消息里的图片引用（`{ type:'image', attachment:{ attachmentId, ... } }`）。
 * 递归进 tool-result 块的 content（旧 Anthropic 形状）。
 */
function collectAutoclawImages(messages) {
  const refs = new Map()
  const visit = (blocks) => {
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'image'
        && block.attachment !== null && typeof block.attachment === 'object'
        && typeof block.attachment.attachmentId === 'string' && block.attachment.attachmentId !== '') {
        refs.set(block.attachment.attachmentId, block.attachment)
      }
      if (block.type === 'tool-result' && Array.isArray(block.content)) visit(block.content)
    }
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message !== null && typeof message === 'object' && Array.isArray(message.content)) visit(message.content)
  }
  return refs
}

/**
 * 宿主消息（引擎的 `RequestMessage`：`content` 是 ContentBlock[]）→ OpenAI chat 形状。
 *
 * ⚠️ 引擎的块类型：text / reasoning / image / file / tool-call；
 *    工具结果用 **`role: 'tool'`** 消息 + `toolCallId`（不是 Anthropic 的 tool_result 块）。
 *    旧实现只认 `{type:'text'}` 和 `{type:'image_url'}`，**把 tool-call / tool 消息整块丢掉**
 *    且图片也发不出去 —— 多轮工具调用与图片输入都会坏。
 *
 * 规则：
 *   · user → content 字符串；有图片时用数组 [{type:'text'}, {type:'image_url', url:data URL}]
 *   · assistant → content 文本 + tool_calls（[{id,type:'function',function:{name,arguments}}]）
 *   · tool → { role:'tool', tool_call_id, content }；结果里有图片时额外补一条 user 图片消息
 *   · system / developer → system 消息
 *   · image 块 → `images` 里由附件服务内联好的 base64；**找不到就抛错（不静默丢图）**
 *   · tool-result 块（旧 Anthropic 形状）→ 拆成独立 tool 消息
 */
function serializeMessages(messages, images = new Map()) {
  const out = []
  const imageUrlOf = (block) => {
    const ref = block?.attachment
    const id = typeof ref?.attachmentId === 'string' ? ref.attachmentId : ''
    const inline = id === '' ? undefined : images.get(id)
    if (inline === undefined) {
      throw new Error('autoclaw: 图片未能内联（附件服务不可用或读取失败），拒绝发出缺少图片的请求')
    }
    return { type: 'image_url', image_url: { url: `data:${inline.mediaType};base64,${inline.data}` } }
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    const blocks = Array.isArray(message.content)
      ? message.content
      : (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [])

    // 工具结果（引擎：role='tool' + toolCallId）
    if (role === 'tool') {
      const text = blocks.map(autoclawBlockText).filter((t) => t !== '').join('\n')
      const callId = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : (typeof message.source?.callId === 'string' ? message.source.callId : '')
      out.push({ role: 'tool', tool_call_id: callId, content: text })
      const extraImages = blocks
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'image')
        .map(imageUrlOf)
      if (extraImages.length > 0) {
        out.push({ role: 'user', content: [{ type: 'text', text: '（以下是工具返回的图片）' }, ...extraImages] })
      }
      continue
    }

    // system / developer → system
    if (role === 'system' || role === 'developer') {
      const text = blocks.map(autoclawBlockText).filter((t) => t !== '').join('\n')
      if (text !== '') out.push({ role: 'system', content: text })
      continue
    }

    // assistant：文本 + tool_calls
    if (role === 'assistant') {
      const textParts = []
      const toolCalls = []
      for (const block of blocks) {
        if (block !== null && typeof block === 'object' && block.type === 'tool-call') {
          toolCalls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          })
          continue
        }
        const t = autoclawBlockText(block)
        if (t !== '') textParts.push(t)
      }
      if (textParts.length === 0 && toolCalls.length === 0) continue
      out.push({
        role: 'assistant',
        content: textParts.length === 0 ? null : textParts.join(''),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      })
      continue
    }

    // user（及未知角色）
    const textParts = []
    const imageParts = []
    for (const block of blocks) {
      if (typeof block === 'string') { textParts.push(block); continue }
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'tool-result') {
        const resultBlocks = Array.isArray(block.content)
          ? block.content
          : (typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : [])
        out.push({
          role: 'tool',
          tool_call_id: String(block.toolCallId ?? block.id ?? ''),
          content: resultBlocks.map(autoclawBlockText).filter((t) => t !== '').join('\n'),
        })
        const resultImages = resultBlocks
          .filter((b) => b !== null && typeof b === 'object' && b.type === 'image')
          .map(imageUrlOf)
        if (resultImages.length > 0) {
          out.push({ role: 'user', content: [{ type: 'text', text: '（以上工具返回的图片）' }, ...resultImages] })
        }
        continue
      }
      if (block.type === 'image') { imageParts.push(imageUrlOf(block)); continue }
      if (block.type === 'image_url') {
        imageParts.push({ type: 'image_url', image_url: { url: block.image_url?.url ?? block.url ?? '' } })
        continue
      }
      const t = autoclawBlockText(block)
      if (t !== '') textParts.push(t)
    }
    if (textParts.length === 0 && imageParts.length === 0) continue
    out.push({
      role,
      content: imageParts.length === 0
        ? textParts.join('\n')
        : [...(textParts.length === 0 ? [] : [{ type: 'text', text: textParts.join('\n') }]), ...imageParts],
    })
  }
  return out
}

/**
 * max_tokens 夹取。
 *
 * ⚠️ 上游对 max_tokens 有硬下限 **10000**（更小回 406）、上限 **131072**
 *    （更大回 400「限制[1,131072]」）。宿主给的 maxTokens 可能很小或很大 ⇒
 *    夹到 [10000, min(modelMaxTokens, 131072)]；宿主没给（undefined）就不发这个字段。
 */
function clampAutoclawMaxTokens(requested, modelMaxTokens) {
  if (requested === undefined || requested === null) return undefined
  const n = Math.floor(Number(requested))
  if (!Number.isFinite(n) || n <= 0) return undefined
  const declared = Math.floor(Number(modelMaxTokens))
  const upper = Math.min(131072, Number.isFinite(declared) && declared > 0 ? declared : 131072)
  const lower = Math.min(10000, upper)
  return Math.min(Math.max(n, lower), upper)
}

/**
 * 上游非 2xx 响应 → 引擎标准错误码（dsh-llm 的 LLM_FAILURE_CODES）。
 * ⚠️ 顺序：先判额度（报文可能带 insufficient/quota 且状态码也可能 402/403），再判认证
 *    （上游注释明确顺序不可颠倒）。之后才是状态码的通用映射。
 */
function autoclawErrorCode(status, text) {
  const s = Number(status) || 0
  const body = String(text ?? '').toLowerCase()
  if (/insufficient|quota|balance|积分不足|余额不足|额度不足|积分余额|inadequate|out of credit/.test(body)) return 'QUOTA'
  if (s === 401 || s === 403
    || /unauthori[sz]ed|token.*(expired|invalid)|未登录|登录已过期|用户不存在/.test(body)) return 'AUTH'
  if (s === 429) return 'RATE_LIMIT'
  if (s === 400 || s === 406 || s === 422) return 'INVALID_REQUEST'
  if (s >= 500) return 'SERVER'
  return 'UNKNOWN'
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
  autoclawErrorCode,
  autoclawEffortForRequest,
  buildAutoclawHeaders,
  calculateAutoclawSign,
  cleanBearerToken,
  clampAutoclawMaxTokens,
  collectAutoclawImages,
  consumeOpenAiSse,
  fetchAutoclawRemoteModels,
  normalizeAutoclawModel,
  parseSseLine,
  prepareAutoclawMessages,
  serializeMessages,
}
