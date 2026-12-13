/**
 * 全部时间常量 —— **唯一来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，超时与间隔散在 `index.js` 各处：`20_000` 出现 12 次、
 * `15_000` 9 次、`60_000` 9 次、`10 * 60` 9 次、`5 * 60` 8 次、`30_000` 6 次、
 * `2.5` 5 次。想调「面板多久刷一次」得先猜它是不是同一个数。
 *
 * ## 命名约定
 *
 * - `*_MS`       毫秒数值，直接给 `setTimeout` / `setInterval`
 * - `RPC_*`      调 channel-pack / 网关 RPC 的超时
 * - `*_TTL_*`    缓存有效期
 * - `*_COOLDOWN` 冷却时长
 *
 * @module local-credit-expiry/core/constants
 */

// ── 面板刷新节奏 ─────────────────────────────────────────
/** 面板打开时余额刷新的轮询间隔。 */
export const PANEL_REFRESH_MS = 20_000
/** 状态条（后台常驻）的刷新间隔。 */
export const TICK_MS = 30_000
/** 状态条复用快照的时长：这段时间内只推缓存、不碰上游。 */
export const STRIP_TTL_MS = 10 * 60_000
/** 面板打开状态的有效期（超过就按「已关闭」处理）。 */
export const PANEL_OPEN_TTL_MS = 3 * 60_000
/** 全量轮转采集间隔。 */
export const FULL_ROTATE_MS = 30 * 60_000
/** 顶部提示显示时长。 */
export const PANEL_NOTICE_MS = 15_000

// ── RPC 超时 ─────────────────────────────────────────────
/** 普通 RPC（credits.status / 采集等）。 */
export const RPC_TIMEOUT_MS = 20_000
/** 长 RPC（批量签到、登录轮询等）。 */
export const RPC_LONG_TIMEOUT_MS = 50_000
/** 后端自动签到（一次跑完所有渠道）。 */
export const RPC_CHECKIN_TIMEOUT_MS = 120_000

// ── 模型目录缓存 ─────────────────────────────────────────
/** 模型清单缓存有效期。 */
export const MODEL_CACHE_TTL_MS = 10 * 60_000
/** 模型清单拉取失败后的重试间隔。 */
export const MODEL_RETRY_TTL_MS = 5 * 60_000

// ── 冷却 ─────────────────────────────────────────────────
/** 403/429 命中后的域名冷却。 */
export const HOST_COOLDOWN_MS = 10 * 60_000
/** 同域名串行请求的最小间隔。 */
export const HOST_MIN_GAP_MS = 2_500
/** 同域名请求的随机抖动上限。 */
export const HOST_JITTER_MS = 500
/** mkbz 签到限流冷却（上游没给 retry-after 时）。 */
export const MKBZ_COOLDOWN_FALLBACK_MS = 10 * 60_000
/** 按上游 retry-after 冷却时额外留的余量。 */
export const MKBZ_COOLDOWN_SLACK_MS = 60_000
/** 换号节流：同一渠道两次自动切号的最小间隔。 */
export const SWITCH_THROTTLE_MS = 5 * 60_000
/** 自动续签节流：同一账号两次续签尝试的最小间隔。 */
export const REFRESH_THROTTLE_MS = 10 * 60_000

// ── 签到 ─────────────────────────────────────────────────
/** 自动签到看门狗轮询间隔。 */
export const CHECKIN_WATCHDOG_MS = 10 * 60_000
/** 跨天后补签的延迟（避免 0 点整点撞上游维护）。 */
export const CHECKIN_AFTER_MIDNIGHT_MS = 2 * 60_000
/** 自动签到全失败时的重试轮数上限。 */
export const CHECKIN_MAX_RETRY_PER_DAY = 3

// ── 登录 ─────────────────────────────────────────────────
/** 登录轮询的间隔。 */
export const LOGIN_POLL_MS = 3_000
/** 登录轮询的总窗口。 */
export const LOGIN_WINDOW_MS = 10 * 60_000
/** 远程 OAuth 页面的有效期。 */
export const OAUTH_PAGE_TTL_MS = 10 * 60_000

// ── 账号限额（采集侧保险丝） ─────────────────────────────
export const ACCOUNT_LIMIT = Object.freeze({
  windowMs: 5 * 60_000,
  windowMax: 30,
  dayMax: 600,
  /** 账号首次出现 24 小时内日限额减半（慢启动）。 */
  dayMaxNew: 300,
  newMs: 24 * 3600_000,
})

// ── 其它 ─────────────────────────────────────────────────
/** 快照落盘的最大存活时间（超过就不复用）。 */
export const SNAPSHOT_CACHE_MAX_AGE_MS = 24 * 60 * 60_000
/** 「永久有效」的判据阈值：50 年。 */
export const PERMANENT_EXP_MS = 50 * 365 * 86400000
/** meoo token 的续期冷却。 */
export const MEOO_TOKEN_COOLDOWN_MS = 12 * 60 * 60_000
/** meoo 余额缓存有效期。 */
export const MEOO_CACHE_TTL_MS = 24 * 3600_000
/** 签到结果在面板上算「今天」的最大偏差。 */
export const CHECKIN_FRESH_MS = 30 * 60 * 1000