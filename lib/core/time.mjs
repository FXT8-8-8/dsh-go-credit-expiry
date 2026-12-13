/**
 * 时间与日期 —— **唯一来源**（所有时区计算都在这里）。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，`index.js` 里 UTC+8 相关计算散在 8 处，每处都要写注释
 * 「必须和别处一致」。所有渠道的「每日积分何时作废」「签到算哪天」都依赖它，
 * 一旦某一处算错 8 小时，就是「签到显示今天已签、实际昨天」这类难查的故障。
 *
 * ## 口径
 *
 * 全插件统一用 **UTC+8**（上游的每日额度按北京时间 0 点重置）。
 * 不依赖系统时区：引擎可能跑在 `TZ=UTC` 的容器里，`new Date().getDate()`
 * 会拿到错的「今天」，所以一律显式 +8 小时算。
 *
 * @module local-credit-expiry/core/time
 */

/** UTC+8 偏移（毫秒）。 */
export const TZ8_OFFSET_MS = 8 * 60 * 60 * 1000
export const DAY_MS = 86_400_000

/**
 * 把一个时刻换算成「UTC+8 的墙上时间」，返回一个被当作 UTC 用的 Date。
 *
 * 用法：`utc8(new Date())` 之后再用 `getFullYear/getMonth/getDate` 就是北京时间。
 * @param {number|Date} ms
 * @returns {Date}
 */
function utc8(ms) {
  return new Date((typeof ms === 'number' ? ms : ms.getTime()) + TZ8_OFFSET_MS)
}

/** `2026-12-13`（UTC+8 日期）。 */
export const fullDayKey = (ms = Date.now()) => {
  const d = utc8(ms)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** `12-13`（UTC+8 月日，面板上的紧凑写法）。 */
export const dayKey = (ms) => {
  const d = utc8(ms)
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 距某时刻还有几天（向上取整；已过期返回 <= 0）。 */
export const daysLeft = (ms, now = Date.now()) => Math.ceil((ms - now) / DAY_MS)

/**
 * 下一个 UTC+8 零点（= 今天结束的时刻）。
 *
 * 用于「每日积分当天 24:00 作废」这类口径：百智云、Loomy、千问国际版
 * 的每日额度都落在这一刻。
 * @param {number} [now]
 * @returns {number}
 */
export function nextUtc8Midnight(now = Date.now()) {
  const d = utc8(now)
  // 已过当天的 0 点 ⇒ 取次日 0 点。getUTCHours 等读的是「加过 8 小时」的值。
  d.setUTCHours(24, 0, 0, 0)
  return d.getTime() - TZ8_OFFSET_MS
}

/**
 * 明天的 UTC+8 零点（等价于「今天结束」）。
 * @param {number} [now]
 */
export const nextUtc8DayStart = (now = Date.now()) => nextUtc8Midnight(now)

/** `14:35`（UTC+8 的时分，用于「冷却到几点」这类提示）。 */
export const clockUtc8 = (ms) => {
  const d = utc8(ms)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/** 本地时分 `14:35:02`（写日志用，日志不强调时区）。 */
export const logClock = (ms = Date.now()) => new Date(ms).toTimeString().slice(0, 8)

/**
 * 是否属于「永久有效」的占位符。
 *
 * 上游用 `0` / `null` / `9999-12-31` 三种写法表示永久，统一归到 `0`。
 * @param {number} expiresAtMs
 * @param {number} [now]
 */
export function isPermanentExpiry(expiresAtMs, now = Date.now()) {
  const ms = Number(expiresAtMs) || 0
  if (ms === 0) return true
  // 9999-12-31T00:00:00Z 是 Qoder 系的占位符；超过 50 年一律视作永久
  return ms > now + 50 * 365 * DAY_MS
}

/** 到期日展示：一年以上用完整日期，否则 `MM-DD`。 */
export const expiryLabel = (ms, now = Date.now()) => (daysLeft(ms, now) > 365 ? fullDayKey(ms) : dayKey(ms))