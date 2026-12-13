/**
 * 错误分类 —— **唯一判据来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前的实况：同一个「这次失败属于哪一类」的问题，在四个地方各写一份，
 * 而且互相不一致——
 *
 * | 位置 | 旧写法 | 问题 |
 * |---|---|---|
 * | `index.js` 采集侧 | `status === 401 \|\| status === 403` 出现 8 次 | 只认状态码，不认文案 |
 * | `index.js` 签到侧 | `/429\|过于频繁\|too many/i` | 只认文案，不认状态码 |
 * | `mkbz/baizhi.mjs` | `describeFailure2` | 只产出给用户看的句子，不产出类别 |
 * | `mkbz/llm-bundle.mjs` | `classifyBaizhiError` + `classifyBaizhiWording` + `classifyMonkeycodeFailure` | 三份并存的分类器 |
 *
 * 后果是具体的：
 * - 「余额不足」在百智云是 **HTTP 400 + 中文文案**，采集侧按状态码判 ⇒ 认不出来；
 * - 同一个 429，采集侧按状态码认得、签到侧按文案认得，两边冷却策略不同；
 * - CodeArts 用 **400** 表达 token 过期，`401||403` 的判据漏掉它，
 *   于是续签链路永远不触发（README 里记着这个坑）。
 *
 * ## 判据顺序（**不可调换**）
 *
 * 状态码优先，文案兜底；但「上下文超长」必须在「额度/限流文案」**之前**判 ——
 * 上下文超长是真·请求问题，换号也没用，而它的报错文案里常带「额度」「limit」
 * 之类的词，顺序错了会白白轮换掉整个号池。
 *
 * @module local-credit-expiry/core/errors
 */

/**
 * 错误类别。
 *
 * - `auth`            凭据失效（要重新登录 / 续签）
 * - `quota`           额度耗尽（换号 or 冷却到重置时刻）
 * - `rate_limit`      限流（按 retry-after 冷却）
 * - `transport`       网络层失败（超时 / 断连，可立即重试）
 * - `server`          上游 5xx（短暂重试）
 * - `context_overflow` 上下文超长（请求问题，不换号）
 * - `invalid_request` 其它请求问题（不换号）
 * - `unknown`         判不出来（保守：不换号、不冷却，只上报）
 */
export const ErrorKind = Object.freeze({
  AUTH: 'auth',
  /**
   * 403：**可能是风控，不一定是登录失效**。
   *
   * 本机踩过两次：商汤的积分接口 403 是独立风控（模型正在用这个号跑，
   * 界面却显示登录失效）；灵犀的 403 也可能是风控。
   * 所以 403 触发「试一次续签/换号」，但**绝不直接标记登录失效** ——
   * 标记失效会让这个号被踢出轮换，而它其实还能用。
   */
  FORBIDDEN: 'forbidden',
  QUOTA: 'quota',
  RATE_LIMIT: 'rate_limit',
  TRANSPORT: 'transport',
  SERVER: 'server',
  CONTEXT_OVERFLOW: 'context_overflow',
  INVALID_REQUEST: 'invalid_request',
  UNKNOWN: 'unknown',
})

/** 限流文案（中英）。 */
const RATE_LIMIT_WORDING = ['rate limit', 'too many requests', 'ratelimit', 'throttl', '限流', '请求过于频繁', '频繁']
/**
 * 额度耗尽文案。
 *
 * ⚠️ 含中文「余额」「额度」「积分」「欠费」——百智云 / MonkeyCode 都用中文报文
 * 表达额度耗尽（HTTP 400），只认英文 `quota` 会漏掉它们。
 * ⚠️ **不含**「limit」单词：`rate limit` 已经先判过了，这里再含会导致限流被归成额度。
 */
const QUOTA_WORDING = ['quota', 'insufficient', '余额不足', '余额已', '额度不足', '额度已', '积分不足', '积分已耗尽', '欠费', 'arrears', 'no credit', 'credit exhausted']
/** 鉴权文案。 */
const AUTH_WORDING = [
  'invalid api key', 'invalid x-api-key', 'unauthorized', 'authentication', '鉴权', '未授权',
  // token 过期：上游写法不统一，见过这几种（CodeArts 用 "security token has expired"）
  'token expired', 'token is expired', 'token has expired', 'token已过期', 'token 已过期', '令牌已过期', '凭证已过期', '登录已过期',
  'security token has expired',
]
/** 上下文超长文案。 */
const CONTEXT_WORDING = ['context length', 'context window', 'maximum context', 'too many tokens', 'prompt is too long', '上下文长度', '超出上下文', 'context_length_exceeded']

const lower = (s) => String(s ?? '').toLowerCase()
const hasAny = (text, words) => words.some((w) => text.includes(w))

/**
 * 状态码 → 类别（只处理**确定**的映射，其余交给文案）。
 *
 * ⚠️ 400 与 422 **不在此表**：它们既可能是额度耗尽（百智云）、也可能是上下文超长
 * （上下文错误也常回 400），必须先看文案。把它们硬编码成某一类，
 * 就是「CodeArts 用 400 表达 token 过期、却永远不触发续签」那个坑的成因。
 *
 * @param {number} status
 * @returns {string|undefined}
 */
export function kindOfStatus(status) {
  const n = Number(status)
  if (!Number.isFinite(n) || n <= 0) return undefined
  if (n === 401) return ErrorKind.AUTH
  if (n === 403) return ErrorKind.FORBIDDEN
  if (n === 429) return ErrorKind.RATE_LIMIT
  if (n === 402) return ErrorKind.QUOTA
  if (n >= 500) return ErrorKind.SERVER
  return undefined
}

/**
 * 文案/异常 → 类别。
 *
 * 顺序：上下文超长 → 限流 → 额度 → 鉴权。**顺序不可换**（见文件头）。
 *
 * @param {string} text
 * @returns {string|undefined}
 */
export function kindOfText(text) {
  const t = lower(text)
  if (t.length === 0) return undefined
  if (hasAny(t, CONTEXT_WORDING)) return ErrorKind.CONTEXT_OVERFLOW
  if (hasAny(t, RATE_LIMIT_WORDING)) return ErrorKind.RATE_LIMIT
  if (hasAny(t, QUOTA_WORDING)) return ErrorKind.QUOTA
  if (hasAny(t, AUTH_WORDING)) return ErrorKind.AUTH
  // 网络层
  if (/timeout|timed out|abort|econn|enotfound|eai_again|fetch failed|socket hang up|network/i.test(t)) {
    return ErrorKind.TRANSPORT
  }
  return undefined
}

/**
 * 综合分类：`{ status, text }` → 类别。
 *
 * 规则：
 *   1. `401/403` 直接 auth（即使文案里带「额度」也不改判 —— 上游有时在 403 里
 *      附带「额度已用尽」的说明，但真正要处理的是重新登录）；
 *   2. `429` 直接 rate_limit；
 *   3. `5xx` 直接 server；
 *   4. **其余（含 400/402/422/0）都先看文案**，判不出再按状态码兜底。
 *
 * @param {{status?: number, text?: string, error?: unknown}} input
 * @returns {{kind: string, status: number, detail: string, retryAfterMs?: number}}
 */
export function classify({ status, text, error, retryAfterMs } = {}) {
  const s = Number(status) || 0
  const detail = String(text ?? (error instanceof Error ? error.message : error ?? '')).trim()
  const out = (kind) => ({
    kind,
    status: s,
    detail,
    ...(Number.isFinite(Number(retryAfterMs)) && Number(retryAfterMs) > 0 ? { retryAfterMs: Number(retryAfterMs) } : {}),
  })

  const byStatus = kindOfStatus(s)
  if (byStatus !== undefined) return out(byStatus)

  const byText = kindOfText(detail)
  if (byText !== undefined) {
    // 上下文超长即便带着状态码 400 也归 context_overflow，调用方据此不换号
    return out(byText)
  }
  return out(ErrorKind.UNKNOWN)
}

/**
 * 这个错误要不要**换号重试**。
 *
 * 换号的语义是「这个号不行，同渠道还有别的号」：
 *   · quota / rate_limit / auth → 换（号的问题）
 *   · context_overflow / invalid_request → **不换**（请求的问题，换号照样失败）
 *   · transport / server → 换（可能是该号所在链路问题，也可能是上游抖动，
 *     换号成本低于直接失败）
 *   · unknown → **不换**（判不出来就别乱切，避免把整池号都撞一遍）
 *
 * @param {string} kind
 */
export function shouldRotateAccount(kind) {
  return kind === ErrorKind.QUOTA || kind === ErrorKind.RATE_LIMIT || kind === ErrorKind.AUTH
    || kind === ErrorKind.FORBIDDEN || kind === ErrorKind.TRANSPORT || kind === ErrorKind.SERVER
}

/**
 * 这个错误要不要触发**续签/重新登录**。
 *
 * 只认 auth —— 把 429 也当失效会让限流期间反复重登，反而更容易被风控。
 * 另外把「CodeArts 的 400 表达 token 过期」这种情况也归到 auth（文案判据已覆盖）。
 *
 * @param {string} kind
 */
export function shouldRefreshCredential(kind) {
  // 403 也试一次：有时确实是被上游吊销（只是用了 403 而非 401）。
  // 但「试续签」与「标记失效」是两件事 —— 前者可以无条件尝试，后者必须确认。
  return kind === ErrorKind.AUTH || kind === ErrorKind.FORBIDDEN
}

/**
 * 这个错误要不要**写冷却水位线**。
 *
 * 只有 quota / rate_limit 写：这两类有明确的「什么时候能再用」；
 * auth 要人工处理，server/transport 是抖动，都不该占着冷却表。
 *
 * @param {string} kind
 */
export function recordsCooldown(kind) {
  return kind === ErrorKind.QUOTA || kind === ErrorKind.RATE_LIMIT
}

/**
 * 这个错误要不要**标记账号登录失效**（面板显示「登录失效」、不参与选号）。
 *
 * 只认 auth。**429/额度不足绝不能标失效** —— 这在本机已经踩过：
 * 商汤的积分接口有独立风控，403 只是风控不是掉登录，
 * 标成失效会让「模型正在用这个号跑、界面却说登录失效」。
 *
 * @param {string} kind
 */
export function marksAccountExpired(kind) {
  // ⚠️ **只认 401**。403 不标失效：商汤/灵犀的积分接口有独立风控，
  // 403 只说明「这个接口现在不给你读」，不代表 token 死了。
  // 现场：模型正在用这个号跑，界面却显示「登录失效」——用户会去重新登录一个没坏的号。
  return kind === ErrorKind.AUTH
}

/**
 * 冷却时长（毫秒）。
 *
 * - rate_limit 有 retry-after 就按它（额外留余量），否则用兜底值
 * - quota 一律到**次日 UTC+8 零点**（每日额度按自然日重置）
 * - 其它类别不冷却，返回 0
 *
 * @param {string} kind
 * @param {{retryAfterMs?: number, now?: number, dailyResetAt?: number}} [opts]
 * @returns {number}
 */
export function cooldownMsFor(kind, { retryAfterMs = 0, now = Date.now(), dailyResetAt } = {}) {
  if (kind === ErrorKind.RATE_LIMIT) {
    const raw = Number(retryAfterMs) || 0
    // 有上游给的秒数就信它，但不超过 30 分钟（防止一次异常值把号锁一整天）
    if (raw > 0) return Math.min(raw, 30 * 60_000)
    return 10 * 60_000
  }
  if (kind === ErrorKind.QUOTA) {
    const reset = Number(dailyResetAt) || 0
    if (reset > now) return reset - now
    return 12 * 60 * 60_000
  }
  return 0
}