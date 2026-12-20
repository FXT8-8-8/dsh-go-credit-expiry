/**
 * 渠道余额抓取注册表 —— **唯一来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，各渠道「怎么取余额」全部塞在 index.js 的
 * `fetchChannelCreditInner` 一个函数里，写成 **8 个 `if (provider === ...)`**。
 * 加一个渠道要往这条 if 链里插一段，且这段和别的渠道共享同一个作用域，
 * 改错一个变量就可能波及全部渠道；「渠道名单」和「余额实现」分在两个文件里，
 * 加渠道时很容易只改了 channels.mjs 忘了这里（表现：面板有渠道、余额恒空）。
 *
 * 本文件把它收成一张表：**一个渠道一个 fetcher**，签名统一
 * `(ctx, credential, token) => Promise<{amount, expiresAt, status?, packs?} | null>`。
 *
 * - `amount === null` / 返回 `null` —— 「取不到」的语义，由调用方区分处理；
 * - `status` —— 401/403 一类的鉴权/风控码，调用方据此决定是否登记续签；
 * - `packs` —— 需要逐笔到期日的渠道（loomy）拆出来的多笔。
 *
 * 依赖全部通过 `ctx` 注入（request / diag / isAuthStatus / huaweiSignedGet /
 * nextUtc8Midnight），本模块不反向 import index.js，可单独加载与测试。
 *
 * @module local-credit-expiry/core/balance
 */

/** 从凭证解出 access token（多数 Bearer 渠道共用；codearts/buddy 例外，各自取字段）。 */
function tokenOf(credential) {
  return String(credential?.access_token ?? credential?.security_oauth_token ?? '')
}

/**
 * 各渠道余额抓取器。**新增渠道只在这里加一个键。**
 *
 * @type {Record<string, (ctx: object, credential: any, token: string) => Promise<any>>}
 */
export const BALANCE_FETCHERS = {
  async raccoon(ctx, credential, token) {
    const { ok, json, status } = await ctx.request('https://xiaohuanxiong.com/api/web/points/v1/balance', {
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-org-code': '', 'x-raccoon-language': 'zh', 'x-client-platform': 'web' },
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const n = Number(json?.data?.available_points ?? json?.data?.total)
    return Number.isFinite(n) && n >= 0 ? { amount: n, expiresAt: 0 } : null
  },

  async loomy(ctx, credential, token) {
    const { ok, json, status } = await ctx.request('https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all', {
      headers: { accept: 'application/json', token },
    }).catch(() => ({ ok: false }))
    // ⚠️ 401/403 要带 status 返回，否则采集层只记「取不到」、不登记续签
    // （与 minimax 那次同型缺陷：`return null` 让 needsRefresh 永远收不到条目）。
    if (!ok) {
      if (ctx.isAuthStatus(status)) return { amount: null, expiresAt: 0, status }
      return null
    }
    // 业务码非 0 也把原始码记下来，别只留一句「字段缺失」
    if (json?.code !== '000000') {
      ctx.diag(`Loomy 余额接口业务拒绝 code=${String(json?.code ?? '')} msg=${String(json?.message ?? '').slice(0, 60)}`)
      return null
    }
    const d = json?.data ?? {}
    /**
     * Loomy 的额度分两层（2026-12-11 实测 `/points/records` 的 data）：
     *   balance          = 5000   ← 累计/长期余额，滚动不过期
     *   dailyBalance     = 5000   ← 每日额度，**当天 24:00(UTC+8) 作废**，次日重置回 5000
     *   availableBalance = 10000  = balance + dailyBalance
     * 以前整笔按 availableBalance 记 expiresAt=0，30 天表里看不到这每天会浪费的
     * 5000 —— 拆两笔后：渠道页合计仍是 10000（同 source 相加不变），30 天表会
     * 列出「今日额度 5000，1 天内作废」，正好当提醒。
     */
    const balance = Number(d.balance) || 0
    const daily = Number(d.dailyBalance) || 0
    const avail = Number(d.availableBalance)
    const total = Number.isFinite(avail) ? avail : balance + daily
    if (!(total >= 0)) return null
    const packs = []
    if (daily > 0) packs.push({ amount: daily, expiresAt: ctx.nextUtc8Midnight() })
    if (balance > 0) packs.push({ amount: balance, expiresAt: 0 })
    if (packs.length === 0) return { amount: total, expiresAt: 0 }
    return { amount: total, expiresAt: ctx.nextUtc8Midnight(), packs }
  },

  async trae(ctx, credential, token) {
    const { ok, json, status } = await ctx.request('https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Cloud-IDE-JWT ${token}` },
      body: '{}',
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const n = Number(json?.total_balance ?? json?.balance_summary?.[0]?.total_balance)
    if (!Number.isFinite(n) || n < 0) return null
    /**
     * 逐包拆到期日（2026-12-19 补）：上游 `user_entitlement_pack_list` 每包带
     * `entitlement_base_info.quota.credits_limit`、`usage.credits_amount` 和
     * `expire_time`（秒）。此前只取 `total_balance` 并记 expiresAt=0，导致
     * 积分页看不到「12-30 到期 1500」。合计仍用 total_balance（与旧口径一致）。
     * 到期日之前先看 `credit_category_summaries[].earliest_expire_time_ms`，没有才逐包取最小。
     */
    const packs = []
    let packSum = 0
    let soonest = 0
    for (const p of Array.isArray(json?.user_entitlement_pack_list) ? json.user_entitlement_pack_list : []) {
      const base = p?.entitlement_base_info ?? {}
      const limit = Number(base?.quota?.credits_limit) || 0
      if (limit <= 0) continue
      const used = Number(p?.usage?.credits_amount) || 0
      const remaining = Math.max(0, Math.round((limit - used) * 100) / 100)
      if (remaining <= 0) continue
      const expSec = Number(p?.expire_time ?? p?.entitlement_base_info?.end_time) || 0
      const expiresAt = expSec > 0 ? expSec * 1000 : 0
      packs.push({ amount: remaining, expiresAt })
      packSum += remaining
      if (expiresAt > 0 && (soonest === 0 || expiresAt < soonest)) soonest = expiresAt
    }
    const catSoon = Array.isArray(json?.credit_category_summaries)
      ? json.credit_category_summaries
        .map((c) => Number(c?.earliest_expire_time_ms) || 0)
        .filter((x) => x > 0)
        .sort((a, b) => a - b)[0] ?? 0
      : 0
    if (catSoon > 0 && (soonest === 0 || catSoon < soonest)) soonest = catSoon
    // 逐包合计和 total_balance 一致时才用拆笔（不一致说明上游改版，退回整笔更稳）
    if (packs.length > 0 && Math.abs(packSum - n) < 0.01) {
      return { amount: n, expiresAt: soonest, packs }
    }
    return { amount: n, expiresAt: soonest }
  },

  async codearts(ctx, credential) {
    const r = await ctx.huaweiSignedGet('https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin', credential).catch(() => ({ ok: false }))
    if (!r.ok) {
      /**
       * ⚠️ 华为云用 **HTTP 400** 表达「security token 过期」，不是 401/403。
       * 采集侧的续签判据是 `isAuthStatus(status)`，400 落在判据外 ⇒ 永远不触发续签，
       * 三个 CodeArts 号卡在过期态反复报「接口无余额字段」。
       * 这里把「过期」归一成 401，让既有的续签链路照常接手。
       */
      const expired = /token.*expired|expired.*token|security token has expired|invalid[_ ]?token|token is expired/i
        .test(String(r.json?.error_msg ?? r.text ?? ''))
      if (expired) {
        ctx.diag(`CodeArts security_token 已过期（HTTP ${r.status}），归一为 401 以触发续签`)
        return { amount: null, expiresAt: 0, status: 401 }
      }
      return { amount: null, expiresAt: 0, status: r.status ?? 0 }
    }
    const metrics = Array.isArray(r.json?.metrics) ? r.json.metrics : []
    // 优先按名字取；取不到就退而求其次找第一个带 package_credit_remain 的项
    // （上游改字段名时不至于整块余额直接消失）
    const totalMetric = metrics.find((x) => x?.name === 'usageTotalPackageCredit')
    let n = Number(totalMetric?.package_credit_remain)
    if (!Number.isFinite(n)) {
      const anyHit = metrics.find((x) => x?.package_credit_remain !== undefined)
      n = Number(anyHit?.package_credit_remain)
    }
    if (!Number.isFinite(n)) {
      ctx.diag(`CodeArts 余额字段缺失，metrics=${JSON.stringify(metrics.map((x) => x?.name)).slice(0, 120)}`)
      return { amount: null, expiresAt: 0, status: 200 }
    }
    // CodeArts 接口没有到期日字段（只有 expiring_amount，且实测积分会累积、
    // 并不是「当日清零」），既拿不到准确到期日、它也不属于每日作废的渠道 ——
    // 按「无固定到期日」处理（expiresAt=0），不进 30 天积分表
    // （用户 2026-12-12 明确要求把 CodeArts 从积分表里去掉）。
    return { amount: n, expiresAt: 0 }
  },

  async minimax(ctx, credential, token) {
    // page_size=1000 服务端返回 400 internal error，实测 ≤100 正常
    const { ok, json, status } = await ctx.request('https://agent.minimax.cn/minimax-cloud/api/v1/credit/details?page_size=100', {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    }).catch(() => ({ ok: false }))
    // ⚠️ **401/403 必须原样带回 status**，不能直接 `return null`。
    // 采集层只对「返回对象且 status 是 401/403」的结果 push needsRefresh；
    // `return null` 只记「取不到」，**永远不触发 autoRefreshAccounts**
    // （实测 2026-12-09 08:01 两个号 token 到期后每轮 401 却无一条续签日志）。
    if (!ok) {
      if (ctx.isAuthStatus(status)) return { amount: null, expiresAt: 0, status }
      return null
    }
    if (json?.base_resp?.status_code !== undefined && json.base_resp.status_code !== 0) {
      // 业务侧拒绝（非 HTTP 层）也把真实错误码写出来，否则只能看到「字段缺失」猜不出根因
      ctx.diag(`MiniMax 余额接口业务拒绝 status_code=${json.base_resp.status_code} status_msg=${String(json.base_resp.status_msg ?? '').slice(0, 80)}`)
      return null
    }
    // 实测响应是 {details,total_count,base_resp}，details 在**顶层**；
    // 早先只读 json.data.details，取不到就累加成 0，面板一直显示「剩 0 分」。
    // 两种形状都兼容（channel-pack 侧是 unwrap 过的信封）。
    const list = Array.isArray(json?.details) ? json.details
      : Array.isArray(json?.data?.details) ? json.data.details
        : []
    let total = 0
    for (const item of list) {
      total += Number(item?.remaining_amount) || 0
    }
    // 0 也返回（不是 null），让面板显示「剩 0 分」
    // 到期日取**还有余额的那一笔**里最早的一个（真实值，不做兜底）。
    // ⚠️ 不能在全部笔上取最小：已烧完（remaining=0）的旧笔到期更早，
    // 混进来会让这个号的「到期日」看起来比实际更早，跨号排序就排错了。
    let soonest = 0
    for (const item of list) {
      const remaining = Number(item?.remaining_amount) || 0
      if (remaining <= 0) continue
      const exp = Number(item?.expire_at_ms) || 0
      if (exp > 0 && (soonest === 0 || exp < soonest)) soonest = exp
    }
    return { amount: Math.round(total * 100) / 100, expiresAt: soonest }
  },

  async buddy(ctx, credential, token) {
    /**
     * ⚠️ 头必须**全部**带上，缺一个就 403 `code:10085 请求不合法`。
     * 2026-12-07 实测：只带 x-domain/x-product/x-product-code/x-user-id 时
     * 三个 buddy 号**全部 403**，于是它们从来没进过采集、也就永远不参与切号。
     * 补上 X-Enterprise-Id / X-Tenant-Id / User-Agent 后返回 code:0 与 12 条 Accounts。
     */
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'x-product': 'SaaS',
      // buddy 用 codebuddy，workbuddy 用自己的 productCode（pack 里两个 product 不同）
      'x-product-code': ctx.provider === 'workbuddy' ? 'workbuddy' : 'codebuddy',
      'user-agent': 'CodeBuddyIDE/1.106.1',
    }
    if (credential?.domain) headers['x-domain'] = credential.domain
    if (credential?.user_id) headers['x-user-id'] = credential.user_id
    if (credential?.enterprise_id) {
      headers['x-enterprise-id'] = credential.enterprise_id
      headers['x-tenant-id'] = credential.enterprise_id
    }
    const { ok, json, status } = await ctx.request('https://copilot.tencent.com/v2/billing/meter/get-user-resource', {
      method: 'POST', headers, body: '{}',
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const accounts = json?.data?.Response?.Data?.Accounts ?? json?.data?.accounts
    if (!Array.isArray(accounts)) return null
    /**
     * 与 gateway 的 workbuddy 适配器 `quota()` 同口径（2026-12-20 修）：
     *   1. 有本周期剩余 `CycleCapacityRemain` 就优先用它，没有才退回
     *      `CapacityRemain`；两者都优先读 `*Precise` 字符串（带小数）。
     *   2. `CapacityType === 4` 是月度包：不看过期、不看是否 0 一律计入 ——
     *      但计的是「本周期剩余」（实测当月 12-01~12-31 已用满时
     *      `CycleCapacityRemain=0`、`CapacityRemain=500`）。旧实现先读
     *      `CapacityRemain`，把 500 当可用余额显示，实际请求必撞「余额不足」。
     *   3. 非月度包：本周期剩余 <= 0 或已过期就跳过。
     */
    const precise = (a, key) => {
      const raw = a?.[`${key}Precise`]
      if (typeof raw === 'string' && raw !== '') {
        const n = Number.parseFloat(raw)
        if (Number.isFinite(n)) return n
      }
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      return Number(a?.[key]) || 0
    }
    const parseDate = (raw) => {
      if (typeof raw === 'number' && raw > 1e12) return raw
      if (typeof raw === 'string' && raw !== '') {
        const ms = Date.parse(raw.replace(' ', 'T'))
        if (Number.isFinite(ms)) return ms
      }
      return undefined
    }
    let total = 0
    /** 还有余额的那些包的最早到期时刻（ExpiredTime 为空 = 永久/未给，跳过） */
    let soonest = 0
    const now = Date.now()
    for (const a of Array.isArray(accounts) ? accounts : []) {
      if (a === null || typeof a !== 'object') continue
      const monthly = a.CapacityType === 4
      const hasCycle = a.CycleCapacityRemain !== undefined || a.CycleCapacityRemainPrecise !== undefined
      const remaining = hasCycle ? precise(a, 'CycleCapacityRemain') : precise(a, 'CapacityRemain')
      const remain = Math.max(0, remaining)
      if (remain <= 0) continue
      /** 只认上游明确给出的到期日 ExpiredTime；月度包无 ExpiredTime 按长期处理。 */
      const expiresAt = monthly ? undefined : parseDate(a.ExpiredTime)
      if (expiresAt !== undefined && expiresAt <= now) continue
      total += remain
      if (expiresAt !== undefined && (soonest === 0 || expiresAt < soonest)) soonest = expiresAt
    }
    /**
     * 剩余 0 也如实返回 `amount: 0`（不返回 null）：null 是「取不到/字段缺失」，
     * 会让面板留空、快照漏掉这个账号、选号把无分号当「余额未知」放行。
     */
    return { amount: Math.round(total * 100) / 100, expiresAt: soonest }
  },
}

// workbuddy 与 buddy 共用同一个 fetcher（原实现就是 `provider === 'buddy' || 'workbuddy'`）。
// 用别名指向同一函数，但 dispatch 会把实际 provider 放进 ctx.provider，
// 让 buddy fetcher 里的 `x-product-code` 判据保持正确。
BALANCE_FETCHERS.workbuddy = BALANCE_FETCHERS.buddy

/**
 * 单个凭证 → 余额数值。返回 null 表示该渠道没有 fetcher 或取不到。
 *
 * @param {string} provider
 * @param {any} credential
 * @param {object} ctx 依赖注入：request / diag / isAuthStatus / huaweiSignedGet / nextUtc8Midnight / provider
 * @returns {Promise<{amount:number, expiresAt:number, status?:number, packs?:Array}|{amount:null,expiresAt:number,status:number}|null>}
 */
export async function dispatchChannelCredit(provider, credential, ctx) {
  const fetcher = BALANCE_FETCHERS[provider]
  if (typeof fetcher !== 'function') return null
  const inner = { ...ctx, provider }
  return fetcher(inner, credential, tokenOf(credential))
}

/**
 * 各渠道余额抓取的**统一兜底出口**。
 *
 * 各 fetcher 算 amount 的写法不统一：有的渠道用 `Math.max(0, ...)` 挡住了负数，
 * 其它只写 `Number(x) || 0` —— `||` 只能挡 0/NaN/null，**负数会原样漏过去**
 * （实测 `Number('-100') || 0 === -100`）。一旦上游因为退款/冲正/字段异常返回负数，
 * 总额就会变小甚至变负：面板显示「剩 -100 分」，而切号拿 amount 判「能不能用」时
 * 负值被当成「有余额但很少」，判断失真。这里统一归一：负数归 0，小数保留两位。
 * `amount === null` 是「取不到」的语义，必须原样保留，不能变成 0。
 */
export function normalizeCreditResult(result) {
  if (result === null || result === undefined) return result
  if (typeof result !== 'object') return result
  if (result.amount === null || result.amount === undefined) return result
  const n = Number(result.amount)
  if (!Number.isFinite(n)) return { ...result, amount: 0 }
  const clamped = Math.max(0, Math.round(n * 100) / 100)
  return clamped === result.amount ? result : { ...result, amount: clamped }
}
