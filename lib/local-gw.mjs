/**
 * meoo / lingxi / scnet 三家的本地直连封装。
 *
 * ## 为什么要有这个模块
 *
 * 这三家的余额与签到原先只走 model-pool 网关的 RPC（`/model-pool/status` 读缓存、
 * `/model-pool/checkin` 触发签到、`/model-pool/account/reauth` 续签）。
 * 网关一停用，它们的余额、签到、自动续签、切号全部失效 —— 与当年
 * monkeycode/baizhi 依赖 Jet Hub 是同一个问题。
 *
 * 这里把 `vendor/gateway/lib/adapters/` 里的三个适配器**直接调用**，
 * 让插件自己跟上游说话，不再经过任何后端 RPC。
 *
 * ## 与网关路径的区别
 *
 * | | 网关路径（旧） | 本地直连（本模块） |
 * |---|---|---|
 * | 数据新鲜度 | 网关后台缓存（5 分钟 / 当前号 30 秒） | 每次采集实时拉 |
 * | 到期日 | meoo 适配器不输出 expiringSoon | 适配器原样返回，可算到期日 |
 * | 依赖 | model-pool / Jet Hub 必须在位 | 无 |
 * | 节流 | 网关自己控制 | 复用插件 throttleHost（同域名串行 + 2.5s） |
 *
 * ## 适配器契约（只依赖这些方法）
 *
 * - `quota(credential)` → `{ remaining, expiringSoon?, nearestExpiryMs?, fetchedAtMs }`
 * - `checkIn(credential)` → `{ credit, alreadyCheckedIn?, streakDays?, detail?, unavailable? }`
 * - `refresh(credential)` → 新的 credential（就地更新 token / serviceAk）
 * - `probe(credential)` → `{ state, account? }`
 *
 * 三者都是无状态函数，凭证由调用方传入并按需回写 —— 所以本模块不需要知道
 * 凭证存在哪个文件里，由 `lib/index.js` 负责读写。
 *
 * @module local-credit-expiry/local-gw
 */

import { createMeooAdapter } from '../vendor/gateway/lib/adapters/meoo.js'
import { createLingxiAdapter } from '../vendor/gateway/lib/adapters/lingxi.js'
import { createScnetAdapter } from '../vendor/gateway/lib/adapters/scnet.js'

/** provider → 适配器实例（适配器无状态，进程内单例即可）。 */
const adapters = new Map()

export function adapterFor(provider) {
  const key = String(provider ?? '')
  if (adapters.has(key)) return adapters.get(key)
  let made
  try {
    if (key === 'meoo') made = createMeooAdapter()
    else if (key === 'lingxi') made = createLingxiAdapter()
    else if (key === 'scnet') made = createScnetAdapter()
  } catch {
    made = undefined
  }
  if (made !== undefined) adapters.set(key, made)
  return made
}

/** 本模块负责的渠道。 */
export const GW_PROVIDERS = ['meoo', 'lingxi', 'scnet']

export function isGwProvider(provider) {
  return GW_PROVIDERS.includes(String(provider ?? ''))
}

/**
 * 读一次余额。
 *
 * @returns {Promise<{ ok: boolean, remaining: number|null, expiringSoon: number, nearestExpiryMs: number, unlimited?: boolean, dead?: boolean, error?: string }>}
 *   - `ok=false` 表示本次读数失败（网络、鉴权、上游异常），调用方不该当作「0 分」
 *   - `dead=true` 表示适配器明确判定登录失效（应当标 expired，不是限流）
 *   - `unlimited=true` 表示该渠道本就没有余额概念（scnet）
 */
export async function readQuota(provider, credential, timeoutMs = 30_000) {
  const adapter = adapterFor(provider)
  if (adapter === undefined || typeof adapter.quota !== 'function') {
    return { ok: false, remaining: null, expiringSoon: 0, nearestExpiryMs: 0, error: `没有 ${provider} 的适配器` }
  }
  try {
    const result = await withTimeout(adapter.quota(credential), timeoutMs, `${provider} 余额查询超时`)
    if (result === null || typeof result !== 'object') {
      return { ok: false, remaining: null, expiringSoon: 0, nearestExpiryMs: 0, error: '适配器无返回' }
    }
    const remaining = Number(result.remaining)
    const expiringSoon = Number(result.expiringSoon) || 0
    const nearest = Number(result.nearestExpiryMs)
    // scnet：适配器返回 unlimited，本来就没有余额端点
    if (result.unlimited === true) {
      return { ok: true, remaining: null, expiringSoon: 0, nearestExpiryMs: 0, unlimited: true }
    }
    // remaining=null 表示「读不到」（如 meoo 用项目服务 AK 建号）。
    // 这不是失败，是「该凭证本来就查不了积分」—— 调用方按「未知」处理，别标 failed。
    if (result.remaining === null) {
      return { ok: true, remaining: null, expiringSoon: 0, nearestExpiryMs: 0 }
    }
    if (!Number.isFinite(remaining)) {
      return { ok: false, remaining: null, expiringSoon: 0, nearestExpiryMs: 0, error: '适配器返回值非数字' }
    }
    return {
      ok: true,
      remaining,
      expiringSoon,
      nearestExpiryMs: Number.isFinite(nearest) && nearest > 0 ? nearest : 0,
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    return {
      ok: false,
      remaining: null,
      expiringSoon: 0,
      nearestExpiryMs: 0,
      // permanent 是适配器约定的「重试也没用」标记（登录失效、格式错）
      dead: error?.permanent === true && error?.kind !== 'upstream',
      error: message.slice(0, 160),
    }
  }
}

/**
 * 执行一次签到。
 *
 * ⚠️ meoo 的 checkIn **只读不领**：秒悟没有签到接口，2000 分是「每天第一次用
 * 登录态打开网页」时服务端自动发放的。适配器只查今天到账没有，没到账返回
 * `unavailable: true` + prompt（提示用户去网页登录一次）。
 *
 * @returns {Promise<{ ok: boolean, credit: number, already: boolean, unavailable?: boolean, streakDays?: number, detail?: string, error?: string }>}
 */
export async function runCheckIn(provider, credential, timeoutMs = 60_000) {
  const adapter = adapterFor(provider)
  if (adapter === undefined || typeof adapter.checkIn !== 'function') {
    return { ok: false, credit: 0, already: false, error: `没有 ${provider} 的签到实现` }
  }
  try {
    const result = await withTimeout(adapter.checkIn(credential), timeoutMs, `${provider} 签到超时`)
    if (result === null || typeof result !== 'object') {
      return { ok: false, credit: 0, already: false, error: '适配器无返回' }
    }
    return {
      ok: true,
      credit: Number(result.credit) || 0,
      already: result.alreadyCheckedIn === true,
      unavailable: result.unavailable === true,
      streakDays: Number.isFinite(Number(result.streakDays)) ? Number(result.streakDays) : undefined,
      detail: typeof result.detail === 'string' ? result.detail.slice(0, 160) : undefined,
    }
  } catch (error) {
    return { ok: false, credit: 0, already: false, error: String(error?.message ?? error).slice(0, 160) }
  }
}

/**
 * 续签 / 刷新凭证，返回更新后的 credential（适配器是就地更新 + 返回同一个对象）。
 *
 * @returns {Promise<{ ok: boolean, credential?: object, error?: string }>}
 */
export async function refreshCredential(provider, credential, timeoutMs = 45_000) {
  const adapter = adapterFor(provider)
  if (adapter === undefined || typeof adapter.refresh !== 'function') {
    return { ok: false, error: `没有 ${provider} 的续签实现` }
  }
  try {
    const next = await withTimeout(adapter.refresh(credential), timeoutMs, `${provider} 续签超时`)
    return { ok: true, credential: next ?? credential }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 160) }
  }
}

/** 查登录态（只读，不打上游或只打一次轻量接口）。 */
export async function probeCredential(provider, credential, timeoutMs = 20_000) {
  const adapter = adapterFor(provider)
  if (adapter === undefined || typeof adapter.probe !== 'function') return { state: 'unknown' }
  try {
    const result = await withTimeout(adapter.probe(credential), timeoutMs, `${provider} 探活超时`)
    return result !== null && typeof result === 'object' ? result : { state: 'unknown' }
  } catch {
    return { state: 'unknown' }
  }
}

/**
 * Promise.race 超时包装。
 *
 * 适配器内部有自己的 AbortSignal.timeout，但那是针对单次 fetch 的；
 * 一个 quota 调用里可能串行打好几个 base + 续签，总耗时仍可能很长。
 * 这里再加一道总超时，避免某个渠道卡住整轮采集。
 *
 * ⚠️ 超时后原 promise 仍在跑（无法取消），但它的结果被丢弃；适配器内部
 * 有 AbortSignal，通常会在自身超时后结束，不会无限堆积。
 */
function withTimeout(promise, ms, message) {
  if (!(ms > 0)) return promise
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
