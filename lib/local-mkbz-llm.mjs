/**
 * MonkeyCode / 百智云的**模型侧**本地接线。
 *
 * ## 为什么要有这个文件
 *
 * 面板的余额、签到、模型开关已由 lib/local-mkbz.mjs 直连上游，但「这两家的模型
 * 能不能在「选择模型」里被选中、点了能不能真跑」取决于有没有人往 `ctx.llm` 注册
 * `monkeycode` / `baizhi` 两个 provider 的适配器。原先只有
 * dsh-providers-hub（Jet Hub）注册，于是模型侧仍绑死在那个插件上。
 *
 * ## 让位规则（关键取舍）
 *
 * ⚠️ **Jet Hub 在位时本模块不注册**，判据是 `ctx.get('accountPool')` 在不在：
 *
 * | 情况 | 谁注册模型 | 为什么 |
 * |---|---|---|
 * | Jet Hub 在跑 | **Jet Hub** | 它的适配器接的是完整账号池（限流恢复、会话均衡、成长任务…），本地池只是够用的子集。让位 = 功能不降级 |
 * | Jet Hub 停用/卸载 | **本模块** | 没别人注册时这两家的模型会直接从「选择模型」消失，本地顶上 |
 *
 * 两边都注册也不行：`registerAdapterIdempotent` 撞重复 provider 时**跳过后来者**、
 * 保留先注册的 ⇒ 用哪套取决于插件 apply 顺序，等于把行为交给加载时序。所以显式
 * 让位，不靠顺序赌。
 *
 * ## 余额/签到不受影响
 *
 * 无论谁注册模型，面板的余额与签到都走本地直连（index.js 的 collectMkbz /
 * runLocalMkbzCheckin），不调 `/api/jet-hub` RPC。
 */



import { MONKEYCODE } from './mkbz/monkeycode.mjs'
import { AUTOCLAW } from './mkbz/autoclaw.mjs'
import { registerAutoclawLlm } from './mkbz/autoclaw-adapter.mjs'
import { BAIZHI } from './mkbz/baizhi.mjs'
import { createMkbzPool, mkbzRateLimitUntilAny as rateLimitUntilAny } from './local-mkbz-pool.mjs'
import { accountsFromCredentials, createOrderStore, writeCredentialField } from './local-mkbz.mjs'

/**
 * @param {object} ctx 已 inject 到 llm / logger 的 cordis context
 * @param {object} deps
 * @param {function} deps.readCredentials () => { [credentialRef]: 解析后的凭据对象 }
 * @param {string} deps.stateFile 账号登记表（~/.dsh/jet-hub/state.json）
 * @param {function} deps.log 诊断日志
 * @returns {() => void} 反注册（卸载时调用）
 */
export async function registerMkbzLlm(ctx, { readCredentials, stateFile, log, orderFile, fetchImpl }) {
  const bundle = await import('./mkbz/llm-bundle.mjs')
  const { registerMonkeycodeLlm, registerBaizhiLlm } = bundle

  /**
 * 广播「适配器/目录已更新」，让 App 立刻刷新模型选择列表。
 *
 * ⚠️⚠️ **必须广播** —— 引擎的 `llm.registerAdapter()` **只在 dispose 时广播**
 *    `llm/adapters-updated`（见 dsh-llm 的 registerAdapter：`yield` 之后才 emit），
 *    **注册时不广播** ⇒ App 不知道多了新 provider ⇒ 模型选择界面里看不到，
 *    要手动刷新两次才出来（现场：monkeycode / baizhi / autoclaw 都要刷两次）。
 *
 *    bundle 里的适配器靠 `onCatalogLoaded: () => broadcastCatalogChanged(ctx)`
 *    在**目录加载完**时广播一次 —— 本地三家（monkeycode/baizhi/autoclaw）走自己的
 *    接线，没有那个回调，所以在**注册成功后**主动广播一次。
 */
function broadcastAdaptersUpdated(ctx) {
  // ⚠️ 延到微任务里发：注册调用栈还没退，直接 emit 可能让 App 在
  //    注册表尚未完全落定时就来拉目录（bundle 的 broadcastCatalogChanged
  //    同样用 queueMicrotask/setTimeout 延迟）。
  queueMicrotask(() => {
    try {
      // ⚠️ 必须用 ctx.emit（cordis 的事件总线）—— App 的 ModelDirectoryResolver
      //    监听的是引擎总线上的 'llm/adapters-updated'。
      if (typeof ctx.emit !== 'function') {
        ctx.logger?.warn?.('[mkbz-llm] ctx.emit 不可用，无法广播 llm/adapters-updated')
        return
      }
      ctx.emit('llm/adapters-updated')
      ctx.logger?.info?.('[mkbz-llm] 已广播 llm/adapters-updated')
    } catch (error) {
      ctx.logger?.warn?.(`[mkbz-llm] 广播 llm/adapters-updated 失败：${String(error)}`)
    }
  })
}

/** 从登记表取该渠道启用的账号，解析凭据 → 适配器槽位。 */
  /**
   * 槽位来源 = **凭据**，不是账号池文件。
   *
   * ⚠️ 与 index.js 的 readMkbzPoolAccounts 同一判据：Jet Hub 在跑时它的池子
   * 是内存态，巡逻续期会把整份 state.json 写回磁盘、冲掉手工加的号（实测：
   * 15:10 写入 15:21 就没了）。凭据文件才是唯一权威 —— 只要有 `*_ACCOUNT_*`
   * 键且带 access_token，这个号就该参与轮换，不管池文件里有没有它。
   */
  /** 消耗顺序（渠道聚合的低分切换写这份文件；没记录时保持凭据键序）。 */
  const order = createOrderStore(orderFile)
  /**
   * 账号池。必须建在 `slotsFor` **之前** —— 槽位排序要读它的限流水位线
   * （`mkbzRateLimitUntil`），放在后面就是先用后建。
   */
  const pool = createMkbzPool({ readCredentials, stateFile, log })
  const slotsFor = (provider, shape) => async (modelId) => {
    const out = []
    // 账号来源 = 凭据（见 lib/local-mkbz.mjs 的 accountsFromCredentials 注释：
    // Jet Hub 的池文件会被巡逻续期覆盖，不能当权威）。
    // ⚠️ 必须再过一道 order.sort：切换写的是私有顺序文件，不是凭据键序，
    // 不排的话面板切了号、模型仍从旧首位开始烧。
    for (const a of order.sort(provider, accountsFromCredentials(readCredentials(), provider))) {
      if (a.enabled !== true) continue
      const credential = readCredentials()[a.credentialRef]
      if (credential === null || typeof credential !== 'object') continue
      // ⚠️ 坏凭据不该让整个 provider 不可用：跳过这一槽，其余账号照常轮换
      if (typeof credential.access_token !== 'string' || credential.access_token === '') continue
      out.push(shape === 'baizhi'
        ? { id: a.id, apiKey: credential.access_token }
        // ⚠️ 带上 credentialRef：适配器要靠它把续签后的 token 写回凭据
        //    （autoclaw 的 access_token 只有 2 小时寿命，推理前可能已过期）。
        : { accountId: a.id, credential, credentialRef: a.credentialRef })
    }
    /**
     * 冷却中的号**沉到最后**（不是剔除）。
     *
     * 原先水位线写了没人读（旧 `mkbzRateLimited` 全仓零调用方），表现是：
     * 每天第一个请求都要重新撞一遍那个 0.85 分的 baizhi-d93e3ed6，白烧一次
     * 往返才换号。现在按 `slotCooldownUntil` 稳定排序，有分的号先上。
     *
     * ⚠️ 只下沉、不剔除：全部号都在冷却时（比如整渠道额度今天用尽）仍要
     * 把槽位交出去，否则适配器直接报「没有可用账号」，而实际上再试一次
     * 可能已经恢复；剔除会把「暂时压制」升级成「整渠道不可用」。
     *
     * ⚠️ **不按模型过滤时（`modelId` 为空）也要下沉冷却中的号**（2026-12-13 补）：
     * 原先这个分支直接 `return out`，等于「不知道模型就完全不看冷却」。而
     * provider 的 `resolveCredential()` 恰恰有不传 modelId 的调用路径，于是
     * 冷却中的残渣号照旧排在首位。现在冷却判据一律生效（按该号**任一模型**
     * 的水位线），只有「按模型过滤」时才用精确的 `accountId|modelId`。
     */
    const now = Date.now()
    return out
      .map((slot, i) => {
        const id = slot.id ?? slot.accountId
        const until = (modelId !== undefined && modelId !== '')
          ? pool.mkbzRateLimitUntil(id, modelId)
          : rateLimitUntilAny(id)
        return { slot, i, cooled: until > now }
      })
      .sort((a, b) => (a.cooled ? 1 : 0) - (b.cooled ? 1 : 0) || a.i - b.i)
      .map((x) => x.slot)
  }

  /**
   * 图片内联。附件服务拿不到时抛明确错误，让适配器按「不支持图片」处理 ——
   * ⚠️ 绝不静默丢图：丢图会让用户以为模型看了图，实际根本没发。
   */
  const readImage = async (attachment) => {
    // ⚠️ 只能用 ctx.get：未在 inject 里声明时读 ctx.attachments 会直接抛
    // `cannot get property "attachments" without inject`（cordis ReflectService 的 get trap），
    // 属性访问不是「返回 undefined」而是抛错，所以这里必须 try 包住。
    let attachments
    try {
      attachments = typeof ctx?.get === 'function' ? ctx.get('attachments', false) : undefined
    } catch { attachments = undefined }
    if (attachments?.readImage === undefined) {
      throw new Error('渠道聚合：附件服务不可用，无法把图片内联进请求')
    }
    const stored = await attachments.readImage(attachment)
    return { data: stored.data, mediaType: stored.ref.mediaType }
  }

  const adapters = [
    ['monkeycode', registerMonkeycodeLlm(ctx, {
      credentialRef: MONKEYCODE.defaultCredentialRef,
      slots: slotsFor('monkeycode', 'mc'),
      accountPool: pool,
      product: MONKEYCODE,
      readImage,
      warn: log,
    })],
    ['baizhi', registerBaizhiLlm(ctx, {
      credentialRef: BAIZHI.defaultCredentialRef,
      slots: slotsFor('baizhi', 'baizhi'),
      accountPool: pool,
      product: BAIZHI,
      readImage,
      warn: log,
    })],
    // ⚠️ autoclaw 的适配器是自己写的（上游那个依赖 openai-compat 等一堆模块，
    //    bundle 里没有固化）—— 见 lib/mkbz/autoclaw-adapter.mjs。
    ['autoclaw', registerAutoclawLlm(ctx, {
      credentialRef: AUTOCLAW.defaultCredentialRef,
      slots: slotsFor('autoclaw', 'autoclaw'),
      accountPool: pool,
      product: AUTOCLAW,
      readImage,
      // 续签后把新 token 写回凭据（access_token 只有 2 小时寿命）
      writeCredentialField,
      fetchImpl,
      warn: log,
    })],
  ]

  // 返回 undefined 表示撞 DUPLICATE 被 registerAdapterIdempotent 跳过（已有别人注册），
  // 那是预期行为，不是失败。
  log(`模型侧本地注册：${adapters.map(([n, a]) => `${n}=${a ? 'ok' : '已在位'}`).join(' ')}`)
  /**
   * ⚠️ 注册成功后**必须广播** —— 引擎的 registerAdapter 只在 dispose 时广播，
   *    注册时不广播 ⇒ App 不知道多了 provider ⇒ 模型选择界面要手动刷两次才出现。
   *    （bundle 里的适配器靠 onCatalogLoaded 在目录加载完广播；本地三家没那个回调。）
   */
  broadcastAdaptersUpdated(ctx)

  return () => {
    for (const [, a] of adapters) {
      try { a?.stop?.() } catch { /* 停机失败不影响卸载 */ }
    }
  }
}

/**
 * llm 里这两个 provider 是否已被某个适配器注册。
 *
 * ## ⚠️ 不能只看 `listProviders()`（2026-12-09 修）
 *
 * 本机引擎（0.2.2-rc.1）的 `llm.listProviders()` 与 `listConfigurableProviders()`
 * **恒返回空数组**，实测见 local-channel-failover 的启动诊断：
 *
 *     [iface-diag] listProviders=0 个, listConfigurableProviders=0 个, listModels=function
 *
 * 于是「已注册」判定恒为 false ⇒ 每次 llm 服务被重新注入都会走一遍
 * 「首次探测 → 6s 复测 → 仍缺 → 注册」，实测同一进程 p14974 在
 * 09:15:42 与 09:18:40 各注册了一次。注册本身走 `registerAdapterIdempotent`
 * 是幂等的、不会出故障，但有两个真实代价：
 *   ① 每次白花 21 秒（15s 首探 + 6s 复测）才动手注册；
 *   ② 这段延迟本是「让别的插件先注册，避免抢注 Jet Hub」的保护，
 *      判定失效后保护形同虚设 —— 探测永远说「没有」，延迟就只是干等。
 *
 * 因此加一条务实回退：`listProviders()` 结果为空时，用 `listModels(provider)`
 * 探——能拿到模型就说明该 provider 已被注册。这与 failover 的
 * `fetchAccountStatus` 用 listModels 兜底是同一思路（那边同样遇到
 * listProviders 为空）。
 *
 * 判定失败（抛错）一律按「已注册」处理，保持原有的「不抢注」保守语义。
 */
export async function mkbzProvidersRegistered(llm) {
  const want = ['monkeycode', 'baizhi', 'autoclaw']
  const have = { monkeycode: false, baizhi: false, autoclaw: false }
  let listed = 0
  try {
    const ids = new Set((llm?.listProviders?.() ?? []).map((p) => String(p?.id ?? '')))
    listed = ids.size
    for (const id of want) if (ids.has(id)) have[id] = true
  } catch {
    return { monkeycode: true, baizhi: true, autoclaw: true } // 探测失败按「已注册」处理，不抢注
  }
  // listProviders 能正常返回时以它为准；返回空（本机常态）才逐个用 listModels 探。
  if (listed > 0) return have
  for (const id of want) {
    if (have[id]) continue
    try {
      // listModels 可能是同步数组或 Promise：统一 await 兼容两种形态
      const models = await llm?.listModels?.(id)
      if (Array.isArray(models) && models.length > 0) have[id] = true
    } catch { have[id] = true } // 该 provider 查询抛错，多半是存在但读取异常，不抢注
  }
  return have
}

/**
 * 启动本地模型接线：只在「没人注册这两家」时才注册。
 *
 * ## 为什么要两阶段延迟
 *
 * 插件 apply 顺序不固定：本插件先跑完时，Jet Hub 的适配器还没注册到 llm，
 * 直接判「缺席」会**抢注** —— 之后 Jet Hub 撞 DUPLICATE 会跳过自己，
 * 这两家的模型就永久走本地池（少了限流恢复、会话均衡那些完整实现）。
 *
 * 所以先等一段（让别的插件有机会注册），检测；判缺失再等一段复测，
 * 两次都缺才动手。与 lib/self-contained.mjs 的探测同构。
 *
 * @returns {() => void} 取消（卸载时调用）
 */
export function startMkbzLlmBootstrap(deps) {
  /**
   * ⏱️ **首次立即检测**（firstDelayMs 默认 0）。
   *
   * ⚠️ 原先首次要等 15 秒才动手 —— 而 `ctx.inject(['llm'], ...)` 的回调触发时
   *    llm **一定已经就绪**（本文件上面的注释自己写的），那 15 秒纯属白等：
   *    用户在这 15 秒里打开模型选择界面是空的，看着像「这三个渠道加载不出来」。
   *
   *    仍保留**复测**机制（confirmDelayMs）：万一首次检测时 llm 的注册表还没
   *    填好（引擎侧其它插件还没注册完），复测一次再补注册。
   *
   * @param {number} firstDelayMs 首次检测前的延迟（默认 0 = 立即）
   */
  const { ctx, log, firstDelayMs = 0, confirmDelayMs = 6_000 } = deps
  void deps
  let stopFn = null
  let t1 = null
  let t2 = null
  let llmRetries = 0
  const MAX_LLM_RETRIES = 5

  const attempt = async (stage) => {
    /**
     * ⚠️ 已 inject 的服务要**直接读属性**，`ctx.get('llm', false)` 在这里取不到。
     *
     * 本模块由 `ctx.inject(['llm'], (ictx) => …)` 的回调启动，回调触发时 llm
     * **一定已经就绪**；但 cordis 的注入是把服务挂成 ictx 的属性（与
     * lib/self-contained.mjs 里 pack/gateway 读 `ctx.llm` 同一机制），
     * 不是让 `get()` 再查一遍。原先只走 `ctx.get('llm', false)` ⇒ 恒拿
     * undefined，日志「llm 服务未就绪，放弃」，于是 **Jet Hub 卸载后
     * MonkeyCode / 百智云 的模型没人注册**（现场：18:22:13 那条日志）。
     * 两种取法都留：属性优先，get 兜底（老引擎/不同注入形态）。
     */
    const llm = ctx?.llm ?? (typeof ctx.get === 'function' ? ctx.get('llm', false) : undefined)
    if (llm === undefined || llm === null) {
      /**
       * ⚠️ 2026-12-29 实测（p12736 那次启动）：启动瞬间 llm 还没就绪 ⇒
       *    原来直接「放弃」⇒ 这三家永远不注册，得再重启一次才行。
       *    ⇒ 改成有限重试（6s × 5），重试期间 llm 就绪了就照常注册。
       */
      if (llmRetries < MAX_LLM_RETRIES) {
        llmRetries += 1
        log(`模型侧本地接线（${stage}）：llm 服务取不到（属性与 get 都空），${confirmDelayMs}ms 后重试（${llmRetries}/${MAX_LLM_RETRIES}）`)
        t2 = setTimeout(() => { t2 = null; void attempt(`重试${llmRetries}`) }, confirmDelayMs)
        t2.unref?.()
      } else {
        log(`模型侧本地接线（${stage}）：llm 服务取不到（属性与 get 都空），重试 ${MAX_LLM_RETRIES} 次仍失败，放弃`)
      }
      return
    }
    const have = await mkbzProvidersRegistered(llm)
    const missing = Object.entries(have).filter(([, v]) => v !== true).map(([k]) => k)
    /**
     * ⚠️⚠️ **不再对 Jet Hub 让位**（2026-12-29 修，用户报障：「把 dsh-providers-hub
     *    关了，渠道就全没了」）。
     *
     * ## 原先的 bug
     *
     * 旧逻辑：`jetHubPoolPresent(ctx)` 为真（ctx.officeaceAuth 存在 ⇒ Jet Hub 在位）
     * ⇒ 本插件**直接 return 不注册**，赌 Jet Hub 会替它注册。
     *
     * ⇒ **Jet Hub 一关，两边都不注册** ⇒ monkeycode / baizhi 的推理模型全没了。
     * 而本插件自己就能注册（`registerMkbzLlm`），根本不需要别人替。
     *
     * ## 为什么不需要让位
     *
     * 上面的 `mkbzProvidersRegistered(llm)` 已经**先查了 llm 注册表**：
     * 谁注册过了就跳过（真正的让位，靠事实判断，不靠第三方服务的存在）；
     * 没注册就本插件自己上。⇒ Jet Hub 在不在，这个行为都一样。
     *
     * 顺带修掉日志文案「三家都已被注册」（实际只有两家：monkeycode / baizhi）。
     */
    if (missing.length === 0) {
      log(`模型侧本地接线（${stage}）：${Object.keys(have).join('/')} 都已被注册，本模块不介入`)
      return
    }
    /**
     * ⚠️ **直接注册，不再等复测**（2026-12-29）。
     *
     * 原先「首次只检测、6s 后复测才注册」是为了给 Jet Hub 留出让位窗口 ——
     * 而 Jet Hub 已卸载，那个前提没了。留着它 ⇒ 这三家比其它渠道晚 6 秒出现，
     * 且**要手动刷两次**才在「选择模型」里看到（实测）。
     *
     * 让位仍然由 `mkbzProvidersRegistered(llm)` 保证：上面已经查过注册表，
     * 谁注册过了就跳过（撞 DUPLICATE 时 registerAdapterIdempotent 也会让位）。
     */
    log(`模型侧本地接线（${stage}）：${missing.join('/')} 未见注册，立即注册`)
    try {
      stopFn = await registerMkbzLlm(ctx, deps)
    } catch (error) {
      log(`模型侧本地注册失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
  }

  t1 = setTimeout(() => { t1 = null; void attempt('首次') }, firstDelayMs)
  t1.unref?.()

  return () => {
    if (t1 !== null) clearTimeout(t1)
    if (t2 !== null) clearTimeout(t2)
    if (stopFn !== null) { try { stopFn() } catch { /* 卸载失败不影响 */ } }
  }
}
