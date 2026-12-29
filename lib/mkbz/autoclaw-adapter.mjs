/**
 * AutoClaw 的模型侧接线：注册 `autoclaw` provider 的适配器。
 *
 * 与 monkeycode / baizhi 同构：凭据从本地账号池取（AUTOCLAW_ACCOUNT_*），
 * 模型目录实时从上游 `autoclaw-model-config` 取（实测 6 个模型）。
 *
 * @module local-credit-expiry/mkbz/autoclaw-adapter
 */

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import {
  refreshAutoclawToken,
} from './autoclaw.mjs'
import {
  AUTOCLAW_CHAT_PATH,
  AUTOCLAW_DECLARED_EFFORTS,
  AUTOCLAW_MODEL_CONFIG_PATH,
  autoclawErrorCode,
  autoclawEffortForRequest,
  buildAutoclawHeaders,
  cleanBearerToken,
  clampAutoclawMaxTokens,
  collectAutoclawImages,
  consumeOpenAiSse,
  fetchAutoclawRemoteModels,
  normalizeAutoclawModel,
  prepareAutoclawMessages,
  serializeMessages,
} from './autoclaw-llm.mjs'

/** 模型目录缓存时长（毫秒）—— 见 loadModels 的注释。 */
var AUTOCLAW_CATALOG_TTL_MS = 300000

/**
 * 思考档位（上游 AUTOCLAW_DECLARED_EFFORTS / AUTOCLAW_DEFAULT_EFFORT 同款）。
 *
 * ⚠️ 数组顺序 = **强度序（弱→强）**，宿主当展示顺序用。
 * ⚠️ 默认档是 `high` 而不是 `max`：`max` 实测单次可达 170~192 秒，日常代价过高。
 */
var AUTOCLAW_EFFORTS = [
  { id: 'low', name: '快速思考 (Low)' },
  { id: 'high', name: '深度思考 (High)' },
  { id: 'max', name: '极限推理 (Max)' },
]
var AUTOCLAW_DEFAULT_EFFORT = 'high'

/** 兜底模型表（上游目录取不到时用）。 */
var AUTOCLAW_FALLBACK_MODELS = [
  { id: 'zai_auto', name: 'Auto', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text'] },
  { id: 'zai_auto-fast', name: 'Auto-Fast', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text', 'image'] },
  { id: 'zai_glm-5.4', name: 'GLM-5.4', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['image', 'text'] },
  { id: 'zaicoding_glm-5.3', name: 'GLM-5.3', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text'] },
  { id: 'zai_glm-5.3-flashx', name: 'GLM-5.3-FlashX', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text', 'image'] },
  { id: 'zai_glm-5.3-flashx-legal', name: 'GLM-5.3-FlashX-Legal', contextWindow: 1048576, maxTokens: 131072, inputModalities: ['text', 'image'] },
]

/**
 * 把宿主的工具定义归一成上游要的 OpenAI function 形状。
 *
 * ⚠️⚠️ **必须兼容两种输入形态** —— 宿主的 `options.tools` 有两种可能：
 *   ① 扁平：  `{ name, description, parameters }`（上游 adapter 的原始输入）
 *   ② OpenAI：`{ type: 'function', function: { name, description, parameters } }`
 *              （引擎/DSH 侧的常见形态）
 *
 * 我原先只按 ① 转 ⇒ 拿到 ② 时产出 `{"type":"function","function":{}}`
 * （function 全空）⇒ 上游回 **HTTP 400「API 调用参数有误」**（现场症状）。
 *
 * 判据：顶层有 `name` ⇒ 扁平；否则从 `tool.function` 里取。
 */
function normalizeTool(tool) {
  const src = tool !== null && typeof tool === 'object'
    ? (typeof tool.name === 'string' && tool.name !== ''
      ? tool
      : (tool.function !== null && typeof tool.function === 'object' ? tool.function : {}))
    : {}
  const name = typeof src.name === 'string' ? src.name : ''
  const description = typeof src.description === 'string' ? src.description : ''
  const parameters = src.parameters !== undefined ? src.parameters : undefined
  // 名字都没有 ⇒ 这个工具没法用，丢掉（发空 function 会被上游 400）
  if (name === '') return null
  return {
    type: 'function',
    function: {
      name,
      ...(description === '' ? {} : { description }),
      ...(parameters === undefined ? {} : { parameters }),
    },
  }
}

class AutoclawAdapter extends LlmAdapter {
  options
  product
  /** 模型目录缓存（5 分钟）+ 并发首次拉取的 single-flight promise。 */
  catalogCache = null
  catalogCacheAt = 0
  catalogPending = null
  constructor(options) {
    super()
    this.options = options
    this.product = options.product
  }

  providerInfo(provider) {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /** 账号池里挑一个可用凭据（本地池，按启用顺序取第一个）。 */
  /**
   * 取一个可用凭据（**顺带续签**）。
   *
   * ⚠️ autoclaw 的 access_token 只有 **2 小时**寿命 ⇒ 推理时很可能已过期。
   *    原来续签搭在签到链路上，摘掉签到后必须在这里补上 ——
   *    否则账号两小时后推理直接 410000「用户未登录」，而 refresh_token 明明存着。
   */
  async resolveCredential() {
    const slots = await this.options.slots('')
    for (const slot of slots) {
      const credential = slot?.credential ?? slot
      if (!credential || cleanBearerToken(credential.access_token) === '') continue
      const fresh = await this.refreshIfExpired(credential, slot?.credentialRef)
      return { credential: fresh ?? credential, accountId: slot?.id }
    }
    return undefined
  }

  /** token 过期就换新的，并写回凭据（有 ref 才写）。 */
  async refreshIfExpired(credential, credentialRef) {
    const token = cleanBearerToken(credential.access_token)
    if (token === '') return undefined
    let expMs = 0
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'))
      if (typeof payload.exp === 'number') expMs = payload.exp * 1000
    } catch { /* 解不出就交给上游自己判 */ }
    const now = Date.now()
    const expiresAt = Number(credential.expires_at ?? 0)
    const expired = (expMs > 0 && expMs <= now + 60000) || (expiresAt > 0 && expiresAt <= now + 60000)
    if (!expired) return undefined
    const fresh = await refreshAutoclawToken(credential, this.product, { fetchImpl: this.options.fetchImpl })
    if (fresh === undefined) return undefined
    if (typeof credentialRef === 'string' && credentialRef !== '') {
      this.options.writeCredentialField?.(credentialRef, 'access_token', fresh.access_token)
      if (fresh.refresh_token !== undefined) {
        this.options.writeCredentialField?.(credentialRef, 'refresh_token', fresh.refresh_token)
      }
      this.options.writeCredentialField?.(credentialRef, 'expires_at', now + 3600 * 1000)
      this.options.warn?.('[autoclaw] access_token 已过期，已续签并写回凭据')
    }
    return { ...credential, ...fresh, expires_at: now + 3600 * 1000 }
  }

  /**
   * 取模型目录（**带缓存**）。
   *
   * ⚠️⚠️ **必须缓存** —— 引擎的 buildModelCatalog 流程是：
   *   `listModels(provider)` 一次 + `resolveModelInfo(provider, id)` **每个模型一次**
   *   （后者是 Promise.all 并发）。而 `resolveModel` 里若每次都拉目录 ⇒
   *   7 个模型 = 8 次上游请求（还都是并发打同一个上游）⇒
   *   上游限流/排队时 App 的模型面板**一直转圈**（不报错，就是不返回）。
   *
   * ⇒ 目录缓存 5 分钟：一次拉取，多次复用。并发首次拉取用同一个 promise
   *   （single-flight），不重复打上游。
   */
  async loadModels() {
    const now = Date.now()
    if (this.catalogCache !== null && now - this.catalogCacheAt < AUTOCLAW_CATALOG_TTL_MS) {
      return this.catalogCache
    }
    if (this.catalogPending !== null) return this.catalogPending
    this.catalogPending = (async () => {
      try {
        const picked = await this.resolveCredential()
        if (picked === undefined) return AUTOCLAW_FALLBACK_MODELS
        const remote = await fetchAutoclawRemoteModels(picked.credential, this.product, {
          fetchImpl: this.options.fetchImpl,
        })
        const models = remote.length > 0 ? remote : AUTOCLAW_FALLBACK_MODELS
        this.catalogCache = models
        this.catalogCacheAt = Date.now()
        return models
      } finally {
        this.catalogPending = null
      }
    })()
    return this.catalogPending
  }

  /**
   * 补上引擎要求的元数据字段。
   *
   * ⚠️⚠️ **必须带 `provider`** —— 引擎的 `llm.listModels` 会逐条校验：
   *   `if (model.provider !== provider) throw new LlmError(..., 'INVALID_CATALOG')`
   *   缺这个字段 ⇒ **整个 provider 的模型列表作废**（表现：适配器注册成功、
   *   面板余额正常，但 App 的模型选择里就是没有这个渠道）。
   *
   * 另需 `id` / `name` 非空字符串、`id` 不重复。
   */
  decorate(model, provider) {
    return {
      provider,
      id: String(model.id),
      name: String(model.name ?? model.id),
      ...model.description === undefined ? {} : { description: String(model.description) },
      ...model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities },
    }
  }

  /**
   * 被禁用的模型 id 集合（面板的模型开关写同一份登记表）。
   *
   * ⚠️⚠️ **必须过滤** —— 适配器不读黑名单 ⇒ 面板里关掉一个模型，
   *    「模型选择」界面里它照样在（开关**看起来不管用**）。
   *    其它适配器都走 `accountPool.disabledModelsFor(provider)`（bundle 的
   *    createModelCatalogInner.listModels 同款），本适配器要跟齐。
   */
  disabledIds() {
    const disabled = this.options.accountPool?.disabledModelsFor?.(this.product.id)
    return disabled instanceof Set ? disabled : new Set()
  }

  async listAllModels() {
    const models = await this.loadModels()
    const disabled = this.disabledIds()
    return models.filter((m) => !disabled.has(m.id)).map((m) => this.decorate(m, this.product.id))
  }

  async listModels(provider) {
    const models = await this.loadModels()
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    const disabled = this.disabledIds()
    return models.filter((m) => !disabled.has(m.id)).map((m) => this.decorate(m, id))
  }

  /**
   * 解析单个模型的精确元数据。
   *
   * ⚠️⚠️ 引擎的 `normalizeModelInfo` 逐条校验（缺一即抛 INVALID_MODEL_INFO）：
   *   · `resolved.provider === provider`  ← **必须带 provider**
   *   · `resolved.id === model`            ← 必须与请求 id **逐字相等**
   *   · `resolved.name` 非空字符串
   *   · `resolved.context.contextWindow`  ← 上下文长度在 **context 里**，
   *                                         顶层放 contextWindow 不算数
   *   · `resolved.defaultMaxTokens` 正安全整数
   */
  async resolveModel(provider, model, signal) {
    const providerId = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    const models = await this.loadModels()
    const id = String(model ?? '')
    const hit = models.find((m) => m.id === id)
      ?? models.find((m) => m.id === normalizeAutoclawModel(id))
    if (hit === undefined) {
      throw new LlmError(`autoclaw: 未知模型 ${id}`, 'UNKNOWN_MODEL')
    }
    // ⚠️ 被禁用的模型直接拒（面板关掉 ⇒ 选择界面里选不到，也发不出请求）。
    //    bundle 侧只在 listModels 过滤，但 autoclaw 这边多了个归一化兜底匹配，
    //    不拦的话用户仍能选到并真的发出去。
    if (this.disabledIds().has(hit.id)) {
      throw new LlmError(`autoclaw: 模型 ${hit.id} 已被禁用（面板的模型开关）`, 'MODEL_DISABLED')
    }
    return {
      provider: providerId,
      id: id,
      name: String(hit.name ?? hit.id),
      context: {
        contextWindow: Number(hit.contextWindow) > 0 ? Math.floor(Number(hit.contextWindow)) : 1048576,
      },
      defaultMaxTokens: Number(hit.maxTokens) > 0 ? Math.floor(Number(hit.maxTokens)) : 131072,
      ...hit.inputModalities === undefined ? {} : { inputModalities: hit.inputModalities },
      /**
       * ⚠️ **思考档位元数据** —— 不给的话 App 的模型选择界面**不显示档位轴**，
       *    用户就没法选 low/high/max（引擎会因 `reasoning.efforts` 为空抛
       *    INVALID_MODEL_REASONING）。
       *
       * · 数组顺序 = **强度序（弱→强）**，不是「默认档排第一」——
       *   宿主把它当展示顺序，官方客户端直接 map 不排序。
       * · 默认档用**具名常量**（high），不得用 efforts[0] 反推（顺序一改就静默翻成最弱档）。
       */
      reasoning: {
        efforts: AUTOCLAW_EFFORTS.map((e) => ({ id: e.id, name: e.name })),
        defaultEffort: AUTOCLAW_DEFAULT_EFFORT,
      },
    }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options) {
    const picked = await this.resolveCredential()
    if (picked === undefined) {
      throw new LlmError(
        'autoclaw: 没有可用凭据 —— 请先用「手机号验证码登录」添加账号（node login-autoclaw.mjs <手机号> <验证码>）',
        'MISSING_CREDENTIAL',
      )
    }
    const credential = picked.credential
    const fetcher = this.options.fetchImpl ?? globalThis.fetch
    const wireModel = normalizeAutoclawModel(options.model)
    const models = await this.loadModels()
    const entry = models.find((m) => m.id === wireModel)

    // ⚠️ 思考档位本地校验：上游对非法档位回 200 并按最贵那档跑（静默吞钱）
    const effortDecision = autoclawEffortForRequest(
      options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
      AUTOCLAW_DECLARED_EFFORTS,
    )
    if (effortDecision.dropped !== undefined) {
      this.options.warn?.(`[autoclaw] 丢弃思考档位 ${effortDecision.dropped}：${effortDecision.reason ?? ''}`)
    }

    /**
     * 图片内联（附件服务 → base64 data URL）。
     * ⚠️ 与 monkeycode/baizhi 同款：模型没声明支持图片 → UNSUPPORTED_CONTENT；
     *    附件服务没接上/读不到 → 明确报错，**不静默丢图**（丢图=模型没看到却说看了）。
     */
    const imageRefs = collectAutoclawImages(options.messages)
    const inlineImages = new Map()
    if (imageRefs.size > 0) {
      const supportsImage = entry?.supportsImage === true
        || (Array.isArray(entry?.inputModalities) && entry.inputModalities.includes('image'))
      if (!supportsImage) {
        throw new LlmError(`autoclaw: 模型 ${wireModel} 不支持图片输入`, 'UNSUPPORTED_CONTENT')
      }
      if (typeof this.options.readImage !== 'function') {
        throw new LlmError('autoclaw: 图片输入需要附件服务（readImage 未提供）', 'UNSUPPORTED_CONTENT')
      }
      for (const [id, ref] of imageRefs) {
        let inline
        try {
          inline = await this.options.readImage(ref)
        } catch (error) {
          // 附件服务读不到（权限/路径/服务不可用）→ 统一按 UNSUPPORTED_CONTENT 报
          throw new LlmError(
            `autoclaw: 图片读取失败（${String(error?.message ?? error).slice(0, 120)}）`,
            'UNSUPPORTED_CONTENT',
          )
        }
        if (inline === undefined || inline === null) {
          throw new LlmError('autoclaw: 图片读取失败（附件服务没有返回数据）', 'UNSUPPORTED_CONTENT')
        }
        inlineImages.set(id, {
          mediaType: inline.mediaType,
          data: Buffer.from(inline.data).toString('base64'),
        })
      }
    }

    const messages = serializeMessages(options.messages, inlineImages)
    if (options.system !== undefined && String(options.system).trim() !== '') {
      messages.unshift({ role: 'system', content: String(options.system).trim() })
    }
    const wireMessages = prepareAutoclawMessages(messages)
    // ⚠️ max_tokens 硬下限 10000、上限 131072（上游拒 406/400）→ 夹住再发
    const maxTokens = clampAutoclawMaxTokens(options.maxTokens, entry?.maxTokens)

    const body = {
      model: wireModel,
      messages: wireMessages,
      stream: true,
      ...options.tools === undefined || options.tools.length === 0 ? {} : {
        tools: options.tools.map((tool) => normalizeTool(tool)).filter((t) => t !== null),
      },
      ...options.temperature === undefined ? {} : { temperature: options.temperature },
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
      /**
       * ⚠️⚠️ **档位字段是顶层 `reasoning_effort`**（上游实测：桌面端托管网关的
       *    请求体里只有 `reasoning_effort`）。
       *
       *    不发 `thinking_level` —— 那 27 处命中全属 SQLite 的 `work_runs.thinking_level`
       *    列与埋点字段，是**本地会话状态**而非协议字段；双发的风险是给上游不认识的
       *    字段赋值（最坏被 schema 校验拒整个请求）。
       *    也不发 `thinking: {…}` 对象（我原先写错的那个形态）。
       */
      ...(effortDecision.effort === undefined ? {} : { reasoning_effort: effortDecision.effort }),
    }

    const headers = buildAutoclawHeaders({
      product: this.product,
      accessToken: credential.access_token,
      modelId: wireModel,
      stream: true,
    })
    let response
    try {
      response = await fetcher(`${this.product.apiBase}${AUTOCLAW_CHAT_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      const message = String(error?.message ?? error)
      const code = options.signal?.aborted === true || error?.name === 'AbortError'
        ? 'ABORTED'
        : (/timeout|timed out/i.test(message) ? 'TIMEOUT' : 'TRANSPORT')
      throw new LlmError(`autoclaw: 请求失败：${message.slice(0, 160)}`, code)
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const emptyHint = text === ''
        ? (response.status >= 500 ? '（空响应体 —— 检查 X-Version 头是否带上）' : '（空响应体）')
        : `：${text.slice(0, 200)}`
      throw new LlmError(
        `autoclaw: 上游返回 HTTP ${response.status}${emptyHint}`,
        autoclawErrorCode(response.status, text),
        { status: response.status },
      )
    }
    yield* consumeOpenAiSse(response, { signal: options.signal })
  }
}

/**
 * 注册 autoclaw 适配器。
 *
 * @param {object} ctx cordis ctx
 * @param {object} options { product, slots, fetchImpl, warn }
 */
export function registerAutoclawLlm(ctx, options) {
  const product = options.product
  const adapter = new AutoclawAdapter({
    ...options,
    warn: options.warn ?? ((message) => { ctx.logger?.warn?.(message) }),
  })
  try {
    ctx.llm.registerAdapter([product.id], adapter)
  } catch (error) {
    // 撞重复注册（别人先注册了）⇒ 保留先注册的那套，这是引擎既有语义
    const msg = String(error?.message ?? error)
    if (!/DUPLICATE|duplicate/i.test(msg)) throw error
    ctx.logger?.warn?.(`[autoclaw] 适配器已注册过，跳过本地注册：${msg.slice(0, 120)}`)
    return undefined
  }
  return adapter
}

export { AUTOCLAW_FALLBACK_MODELS, AUTOCLAW_MODEL_CONFIG_PATH }
