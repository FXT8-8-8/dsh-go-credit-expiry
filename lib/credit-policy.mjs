/**
 * 积分消耗策略 —— **全插件唯一的判据来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前的实况：同一个问题（「这个号还能不能用、该先烧谁」）在
 * 四个地方各写了一份，而且判据互相不一致：
 *
 * | 位置 | 旧判据 | 后果 |
 * |---|---|---|
 * | `channel-pack/index.js` 的 `buddyBalanceTier` | `> 0` | 0.85 分占着临期档首位 |
 * | `channel-pack/index.js` 的 `loomyBalanceTier` | `> 0` | 同上 |
 * | `channel-pack/index.js` 的 `getAvailableAccount` | **完全不看余额** | 废号按数组顺序被选中 |
 * | `index.js` 的 `autoSwitchLowBalance` | `> 0` | 废号永远占首位不切 |
 *
 * 于是「百智云 30 天积分表永远是 100 和 1」这个病，在每个渠道各犯一遍；
 * 修一处不修另一处等于没修。**从今往后所有判据只读本文件**，要调口径只改这里。
 *
 * ## 判据本身（用户口径，2026-12-13 确认）
 *
 * 1. **门槛**：余额 < `minUsableCredit()` 分 = 烧不动，视为已用尽，立刻让位。
 *    0.85 分连一次请求都不够，把它当「有分」只会让请求必撞上游「余额不足」，
 *    同时让后面真有分的号干等到作废。
 * 2. **两阶段**（有每日/临时桶的渠道）：
 *    先烧**会用完就作废的那一桶**（每日/临时），所有号的这一桶都烧完了，
 *    才进入永久桶阶段；永久阶段**烧穿一个号再切下一个**，不做均衡分摊。
 * 3. **跨号**：同一阶段内挑**余额多的**先烧，减少「零头留着用不掉」的浪费。
 * 4. **有到期日时**（渠道池）：**先作废先用**，同一天到期的先烧余额少的。
 * 5. **不可用**（登录失效 / 冷却中 / 低于门槛）的号一律**沉底不删除**——
 *    `account.reorder` 与本地顺序文件都要求全量排列，删了直接拒收。
 *
 * ## 改口径只改这里
 *
 * `DSH_MIN_USABLE_CREDIT` 环境变量可覆盖门槛（写 `0` = 回到旧的 `> 0` 行为）。
 * 解析失败一律回落默认值 —— 绝不允许「配置写错把门槛清零、废号又复活」。
 *
 * @module local-credit-expiry/credit-policy
 */

/** 默认门槛。10 分 ≈ 百智云几十次对话，也远高于任何渠道的单次成本。 */
const DEFAULT_MIN_USABLE_CREDIT = 10

/**
 * 读取门槛（每次调用现读环境变量）。
 *
 * ⚠️ **不缓存**：门槛可能在运行期被改（用户调 `DSH_MIN_USABLE_CREDIT`），
 * 而「提示文案」与「选号判据」必须取到同一个值 —— 缓存会让两者在不同时刻分裂，
 * 出现「提示说门槛 10、实际按 0 判」这种没法排查的错位。
 *
 * @returns {number} 非负有限数
 */
export function minUsableCredit() {
  const raw = typeof process === 'undefined' ? undefined : process.env?.DSH_MIN_USABLE_CREDIT
  if (typeof raw !== 'string' || raw.trim().length === 0) return DEFAULT_MIN_USABLE_CREDIT
  const n = Number(raw.trim())
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_USABLE_CREDIT
}

/**
 * 余额是否达到「还能用」的门槛。
 *
 * ⚠️ 这是**唯一**的可用性判据。不要在别处再写 `amount > 0`：
 * 那就是本文件开头那张表里四个不一致实现的由来。
 *
 * @param {unknown} amount 余额（分）
 * @returns {boolean}
 */
export function creditUsable(amount) {
  const n = Number(amount)
  return Number.isFinite(n) && n >= minUsableCredit()
}

/**
 * 把一个号的余额拆成「本阶段 / 下一阶段」两个数值，供排序使用。
 *
 * 三种渠道形态统一归一：
 *   · 有每日桶（百智云 / Loomy / buddy 系）：`now = 每日`，`later = 永久`
 *   · 无分桶（MonkeyCode / 池渠道合计）：`now = 合计`，`later = 0`
 *   · 采集失败（字段缺失）：两个都取 `amount` 兜底，不判死
 *
 * @param {{ daily?: number, permanent?: number, amount?: number }} row
 * @returns {{ now: number, later: number, hasBuckets: boolean }}
 */
export function splitCredit(row) {
  const daily = typeof row?.daily === 'number' && Number.isFinite(row.daily) ? row.daily : undefined
  const permanent = typeof row?.permanent === 'number' && Number.isFinite(row.permanent) ? row.permanent : undefined
  const amount = Math.max(0, Number(row?.amount) || 0)
  if (daily === undefined && permanent === undefined) {
    // 无分桶：合计即「现在能烧的」
    return { now: amount, later: 0, hasBuckets: false }
  }
  return {
    now: Math.max(0, daily ?? 0),
    later: Math.max(0, permanent ?? 0),
    hasBuckets: true,
  }
}

/**
 * 账号「现在还能不能被模型使用」的**唯一入口**。
 *
 * 三件事同时成立才算能用：
 *   ① 余额达到门槛（`creditUsable`）；
 *   ② 登录态没失效（401/403 过的号余额是旧值，不可信）；
 *   ③ 不在冷却中（上游已判它烧不动，排队也是白撞）。
 *
 * @param {object} params
 * @param {number} params.amount 合计余额
 * @param {boolean} [params.authExpired] 本轮采集是否判登录失效
 * @param {number} [params.coolingUntil] 冷却截止时刻（0 = 无冷却）
 * @param {number} [params.now] 当前时刻（便于测试注入）
 * @returns {{ usable: boolean, reason: string }} reason 为空串表示可用
 */
export function accountUsable({ amount, authExpired = false, coolingUntil = 0, now = Date.now() } = {}) {
  if (authExpired === true) return { usable: false, reason: '登录失效' }
  const until = Number(coolingUntil) || 0
  if (until > now) {
    const hhmm = new Date(until).toTimeString().slice(0, 5)
    return { usable: false, reason: `冷却中(至 ${hhmm})` }
  }
  if (!creditUsable(amount)) {
    const q = Number(amount)
    const shown = Number.isFinite(q) ? Math.round(q * 100) / 100 : String(amount)
    return { usable: false, reason: `余额 ${shown} < 门槛 ${minUsableCredit()}` }
  }
  return { usable: true, reason: '' }
}

/**
 * 不可用原因的优先级顺序（用于沉底排序，越小越靠前）。
 *
 * 顺序的语义是「谁更可能先恢复」：
 *   残渣（等明天发放 / 等补分）→ 其它 → 冷却中（等时间）→ 登录失效（要人工）
 */
export const SINK_RANK = Object.freeze({
  low: 0,
  rest: 1,
  cooling: 2,
  dead: 3,
})
