/**
 * 冷却表 —— **唯一来源**，合并原先分散的 4 套。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，同一个「这个号/这个域名/这个渠道现在还能不能打」的问题，
 * 散落在 **4 套独立的状态表** 里：
 *
 * | 表 | 文件 | 键 | 值 | 谁写 | 谁读 |
 * |---|---|---|---|---|---|
 * | mkbz-cooldown | channel-hub/mkbz-cooldown.json | `provider` | `{until,at,source}` | 签到 429 | 签到前检查、面板提示 |
 * | host-cooldown | channel-hub/host-cooldown.json | `host` | `until` ms | 403/429 | throttleHost |
 * | mkbz-ratelimits | channel-hub/mkbz-ratelimits.json | `account\|model` | `until` ms | adapter | 槽位排序 |
 * | modelRateLimits | channel-pack/state.json 内 | `modelId` | `resetAt` | 池换号 | getAvailableAccount |
 *
 * 四套的**键结构不同、值结构不同、读写方式不同**（有每次读盘的、有内存 Map 的、
 * 有去抖落盘的），导致「冷却」这个语义在每一处各自实现。要调冷却时长、要清某个号的
 * 冷却、要查某个域名在不在冷却，得翻四个文件。
 *
 * ## 统一设计
 *
 * 一个内存 Map + 一个磁盘文件，键用**命名空间前缀**区分范围：
 *
 * ```
 * host:<hostname>              域名级（403/429 风控）
 * provider:<provider>          渠道级（签到 429）
 * account:<accountId>|<model> 账号×模型级（推理 quota / 限流）
 * ```
 *
 * 值统一为 `{ until, at, why }`。
 *
 * ## 迁移（向后兼容）
 *
 * 启动时读**三份旧文件**（mkbz-cooldown / host-cooldown / mkbz-ratelimits），
 * 按上面的命名空间换算成新键，合并进内存表，**之后再统一写新文件**。
 * 旧文件保留不删（回滚用），新写入一律进 `cooling.json`。
 *
 * ⚠️ 第四套（channel-pack 的 modelRateLimits）住在 state.json 里，
 * **不迁移**：那是渠道池的权威状态，本插件只读不写它。
 * 但 `getAvailableAccount` 的判据通过 `coolingUntil` 统一读取，
 * 由 index.js 在采集时把 state.json 里的值同步进本表（见 `syncPackRateLimits`）。
 *
 * @module local-credit-expiry/core/cooling
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

import { HOST_COOLDOWN_FILE, MKBZ_COOLDOWN_FILE, HOME } from './paths.mjs'
import { HOST_COOLDOWN_MS } from './constants.mjs'

/** 统一落盘文件。 */
export const COOLING_FILE = join(HOME, 'channel-hub', 'cooling.json')
const COOLING_SCHEMA = 'dsh-channel-hub/cooling/v1'

/** 内存表：`key → { until, at, why }`。 */
const table = new Map()

// ── 磁盘读写 ─────────────────────────────────────────────

function loadFromDisk() {
  try {
    const doc = JSON.parse(readFileSync(COOLING_FILE, 'utf8'))
    const now = Date.now()
    for (const [key, rec] of Object.entries(doc?.entries ?? {})) {
      const until = Number(rec?.until)
      if (Number.isFinite(until) && until > now) {
        table.set(key, { until, at: Number(rec?.at) || 0, why: String(rec?.why ?? '') })
      }
    }
  } catch { /* 首次没有文件或损坏：当空表 */ }
}

function persist() {
  try {
    const now = Date.now()
    const entries = {}
    for (const [key, rec] of table) if (rec.until > now) entries[key] = rec
    mkdirSync(dirname(COOLING_FILE), { recursive: true })
    const tmp = `${COOLING_FILE}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ schema: COOLING_SCHEMA, entries }, null, 2), 'utf8')
    renameSync(tmp, COOLING_FILE)
  } catch { /* 写失败退化为纯内存行为，不影响功能 */ }
}

/** 去抖落盘：连续写多个键时合并成一次写盘。 */
let persistTimer = null
function schedulePersist(delayMs = 500) {
  if (persistTimer !== null) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    persist()
  }, delayMs)
  persistTimer.unref?.()
}

// ── 旧文件迁移 ───────────────────────────────────────────

/**
 * 把三份旧冷却文件合并进内存表。
 *
 * 只在启动时调用一次。旧文件保留不删，方便回滚。
 */
export function migrateOldCoolingFiles() {
  const now = Date.now()

  // 1) mkbz-cooldown.json：{ provider: {until, at, source} }
  try {
    const doc = JSON.parse(readFileSync(MKBZ_COOLDOWN_FILE, 'utf8'))
    for (const [provider, rec] of Object.entries(doc ?? {})) {
      const until = Number(rec?.until)
      if (Number.isFinite(until) && until > now) {
        table.set(`provider:${provider}`, { until, at: Number(rec?.at) || 0, why: String(rec?.source ?? 'migrated') })
      }
    }
  } catch { /* 无文件 */ }

  // 2) host-cooldown.json：{ host: untilMs }
  try {
    const doc = JSON.parse(readFileSync(HOST_COOLDOWN_FILE, 'utf8'))
    for (const [host, until] of Object.entries(doc ?? {})) {
      const ms = Number(until)
      if (Number.isFinite(ms) && ms > now) {
        table.set(`host:${host}`, { until: ms, at: 0, why: 'migrated' })
      }
    }
  } catch { /* 无文件 */ }

  // 3) mkbz-ratelimits.json：{ entries: { account|model: untilMs } }
  try {
    const doc = JSON.parse(readFileSync(join(HOME, 'channel-hub', 'mkbz-ratelimits.json'), 'utf8'))
    for (const [key, until] of Object.entries(doc?.entries ?? {})) {
      const ms = Number(until)
      if (Number.isFinite(ms) && ms > now && String(key).includes('|')) {
        table.set(`account:${key}`, { until: ms, at: 0, why: 'migrated' })
      }
    }
  } catch { /* 无文件 */ }

  // 有迁移项才落盘
  if (table.size > 0) persist()
}

// ── 统一 API ────────────────────────────────────────────

/**
 * 冷却截止时刻。无冷却或已过期返回 0。
 *
 * @param {string} key
 * @returns {number}
 */
export function coolingUntil(key) {
  const rec = table.get(String(key ?? ''))
  if (rec === undefined) return 0
  const until = Number(rec.until)
  return Number.isFinite(until) && until > Date.now() ? until : 0
}

/**
 * 是否在冷却中。
 *
 * @param {string} key
 * @param {number} [now]
 */
export function isCooling(key, now = Date.now()) {
  const until = coolingUntil(key)
  return until > 0 && until > now
}

/**
 * 标记冷却：`until = now + waitMs`。
 *
 * @param {string} key
 * @param {number} waitMs 冷却时长（毫秒）
 * @param {string} [why] 原因，写日志和面板提示用
 */
export function markCooling(key, waitMs, why = '') {
  const k = String(key ?? '')
  if (k === '' || !Number.isFinite(Number(waitMs)) || Number(waitMs) <= 0) return
  const until = Date.now() + Number(waitMs)
  table.set(k, { until, at: Date.now(), why: String(why ?? '') })
  schedulePersist()
}

/**
 * 标记冷却到**指定时刻**（不是相对时长）。
 *
 * 用于「按上游给的 retry-after 精确冷却」或「冷却到次日零点」这类场景。
 *
 * @param {string} key
 * @param {number} untilMs
 * @param {string} [why]
 */
export function markCoolingUntil(key, untilMs, why = '') {
  const k = String(key ?? '')
  const until = Number(untilMs)
  if (k === '' || !Number.isFinite(until) || until <= Date.now()) return
  table.set(k, { until, at: Date.now(), why: String(why ?? '') })
  schedulePersist()
}

/** 清除一条冷却。 */
export function clearCooling(key) {
  const k = String(key ?? '')
  if (table.delete(k)) schedulePersist()
}

/**
 * 清除某个账号的**全部**冷却（所有模型）。
 *
 * 签到补分后调用：水位线语义是「这个号现在烧不动」，补完分就不再适用。
 *
 * @param {string} accountId
 */
export function clearAccountCooling(accountId) {
  const prefix = `account:${String(accountId ?? '')}|`
  let hit = false
  for (const k of [...table.keys()]) {
    if (k.startsWith(prefix)) { table.delete(k); hit = true }
  }
  if (hit) schedulePersist()
  return hit
}

/**
 * 清除某个渠道的冷却。
 *
 * @param {string} provider
 */
export function clearProviderCooling(provider) {
  const k = `provider:${String(provider ?? '')}`
  if (table.delete(k)) schedulePersist()
}

/**
 * 清除某个域名的冷却。
 *
 * @param {string} host
 */
export function clearHostCooling(host) {
  const k = `host:${String(host ?? '')}`
  if (table.delete(k)) schedulePersist()
}

/** 清理已过期条目（顺手落盘）。面板每 20 秒调一次，文件不会膨胀。 */
export function purgeExpired() {
  let removed = 0
  const now = Date.now()
  for (const [k, rec] of [...table.entries()]) {
    if (Number(rec.until) <= now) { table.delete(k); removed++ }
  }
  if (removed > 0) persist()
  return removed
}

/**
 * 同步渠道池（channel-pack）里 `modelRateLimits` 的值到本表。
 *
 * ⚠️ **这是第四套冷却的唯一入口**：channel-pack 的 modelRateLimits 住在
 * `state.json` 里，本插件只读不写。采集时把 state.json 里的值换算成
 * `account:<accountId>|<modelId>` 键写进本表，之后 `coolingUntil()` 就能统一查到。
 *
 * 没有这步，`getAvailableAccount` 的冷却过滤（见 index.js）就读不到池渠道的冷却，
 * 池渠道的冷却仍然只看数组顺序。
 *
 * @param {Array<{id: string, modelRateLimits?: Record<string, number>}>} accounts
 */
export function syncPackRateLimits(accounts) {
  const now = Date.now()
  let changed = 0
  for (const acc of Array.isArray(accounts) ? accounts : []) {
    const id = String(acc?.id ?? '')
    if (id === '') continue
    for (const [model, resetAt] of Object.entries(acc?.modelRateLimits ?? {})) {
      const until = Number(resetAt)
      const k = `account:${id}|${model}`
      if (Number.isFinite(until) && until > now) {
        // 只有比现有更长才更新（不覆盖已有的更长冷却，与原 updateModelRateLimit 的约定一致）
        const cur = table.get(k)
        if (cur === undefined || until > Number(cur.until)) {
          table.set(k, { until, at: now, why: 'pack-sync' })
          changed++
        }
      } else if (table.has(k)) {
        // 已过期或无效：清掉
        table.delete(k); changed++
      }
    }
  }
  if (changed > 0) schedulePersist()
  return changed
}

/** 取全部冷却条目（调试/面板用，返回快照不暴露内部 Map）。 */
export function snapshot() {
  purgeExpired()
  return Object.fromEntries([...table.entries()].map(([k, v]) => [k, { ...v }]))
}

/** 初始化：加载磁盘 + 迁移旧文件。只调一次。 */
let initialized = false
export function initCooling() {
  if (initialized) return
  initialized = true
  loadFromDisk()
  migrateOldCoolingFiles()
}
