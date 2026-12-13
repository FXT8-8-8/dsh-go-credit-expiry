/**
 * MonkeyCode / 百智云的本地账号池桩 —— 只为「模型侧」服务。
 *
 * ## 为什么需要它
 *
 * 这两家的推理适配器（`registerMonkeycodeLlm` / `registerBaizhiLlm`）不直接读
 * 凭据，而是要求接线层传一个 `accountPool`。原先那个池住在 dsh-providers-hub
 * （Jet Hub）里，于是「模型能不能被选中」也绑死在那个插件上。本文件实现适配器
 * **实际用到**的那几个方法，让渠道聚合自己就能注册这两家的模型。
 *
 * ## 真实需求清单（逐行核过 bundle，不是猜的）
 *
 * | 方法 | 谁调 | 语义 |
 * |---|---|---|
 * | `listAccountsByProvider(p)` | MonkeycodeAuth / BaizhiAuth 的 `status()` | 同步返回该渠道账号条目 |
 * | `updateModelRateLimit(id, model, resetAtMs)` | 两个 adapter 的 429 冷却 | 写模型级限流水位线 |
 * | `disabledModelsFor(p)` | `createModelCatalogInner.listModels` | 返回 `Set<modelId>`（黑名单） |
 * | `listDisabledModels(p)` | 同上（设置页形状） | 返回原始 dict |
 * | `providerClosedFor(p)` | 同上 | 整渠道关闭意图 |
 * | `hasEnabledLoggedInAccount(p)` | `providerCatalogVisible` | 有启用的号才显示模型 |
 *
 * ⚠️ bundle 里 AggregateAdapter 也调 `getAvailableAccount` / `setModelsDisabled`，
 * 但那是**聚合渠道**的代码，本文件不注册它 ⇒ 不需要实现；写了也是死代码。
 *
 * ## 数据落点
 *
 * 账号条目与 `disabledModels` 读 `~/.dsh/jet-hub/state.json` 这份**静态文件**
 * （这两家的账号历史上由 Jet Hub 建在那里）。适配器与本地面板读写同一份，
 * 所以「选择模型」里关掉一个模型，面板的模型开关立刻一致，反之亦然。
 *
 * ⚠️ 只读文件、不调它的 RPC —— 那个插件停用后模型与签到照常。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { accountsFromCredentials } from './local-mkbz.mjs'
import * as CORE from './credit-core.mjs'
const { COOL } = CORE

/**
 * 清掉某个号的全部冷却。**模块级导出**：`rateLimits` 是模块级单例，
 * 同进程内 index.js 与接线层看到同一份，所以清理必须走这里而不是再建一份表。
 *
 * 调用方：登录回填 / 重新签到成功之后 —— 水位线的语义是「这个号现在烧不动」，
 * 而用户刚给它补了分，继续压制就是误伤。
 *
 * @returns {boolean} 是否清掉了至少一条
 */
export function clearMkbzRateLimit(accountId) {
  // 【统一冷却】直接清 COOL 里的 `account:<id>|*`，不维护第二份内存 Map
  const hit = COOL.clearAccountCooling(String(accountId ?? ''))
  // 同步清掉内存 Map，避免 `mkbzRateLimitUntil` 读到旧值
  for (const k of [...rateLimits.keys()]) {
    if (String(k).split('|')[0] === String(accountId)) rateLimits.delete(k)
  }
  return hit
}

/**
 * 该账号**任意模型**上最长的冷却截止时刻；没有冷却返回 0。
 *
 * 用途：切号 / 槽位排序要判「这个号现在烧不烧得动」。冷却 key 是
 * `accountId|modelId`，而切号是 provider 级、手上没有 modelId，所以取该号
 * 全部模型的最大值 —— 只要有一个模型还压着，这个号就不该排在前面。
 *
 * 与 {@link clearMkbzRateLimit} 对称：签到补分后清掉，切号判据读它。
 */
export function mkbzRateLimitUntilAny(accountId) {
  // 【统一冷却】从 COOL 快照里筛该账号的全部模型，取最长冷却
  const now = Date.now()
  const prefix = `account:${String(accountId ?? '')}|`
  let max = 0
  for (const [key, rec] of Object.entries(COOL.snapshot())) {
    if (!key.startsWith(prefix)) continue
    const until = Number(rec.until)
    if (Number.isFinite(until) && until > now && until > max) max = until
  }
  return max
}

/**
 * 限流水位线：`accountId|modelId` → 冷却截止时刻（毫秒）。
 *
 * ⚠️ **必须落盘**（2026-12-13 修）。原先是纯内存 Map，注释写着「重启后上游
 * 限流窗口多半也过了」—— 这个前提对 `quota` 不成立：`baizhiRetryAfterMs`
 * 给 quota 算的是**到明天 UTC+8 零点**，同一天内重启（本机一天十次是常态）
 * 窗口远没过。后果是每天第一次请求都要重新撞一遍那个 0.85 分的号，
 * 白烧一次往返；MonkeyCode 同理。
 *
 * 落点 `~/.dsh/channel-hub/mkbz-ratelimits.json`（与 host-cooldown.json 同目录、
 * 同原子写口径）。读盘时丢弃已过期条目，所以文件不会因为反复重启而膨胀。
 */
const RATE_LIMIT_FILE = join(
  process.env.DSH_HOME || join(homedir(), '.dsh'),
  'channel-hub', 'mkbz-ratelimits.json',
)
function loadRateLimits() {
  const out = new Map()
  try {
    const doc = JSON.parse(readFileSync(RATE_LIMIT_FILE, 'utf8'))
    const now = Date.now()
    for (const [k, v] of Object.entries(doc?.entries ?? {})) {
      const until = Number(v)
      if (typeof k === 'string' && k.includes('|') && Number.isFinite(until) && until > now) out.set(k, until)
    }
  } catch { /* 首次没有文件或损坏：当空表，不影响功能 */ }
  return out
}
COOL.initCooling()
const rateLimits = loadRateLimits()
/**
 * 【统一冷却】落盘已交给 `core/cooling.mjs`：
 *   · 键 = `account:<accountId>|<modelId>`
 *   · 读写走 COOL 的内存表 + 去抖落盘（`markCoolingUntil` 自带去抖）
 *   · 启动时 COOL 会迁移旧的 mkbz-ratelimits.json
 *
 * 这里保留 `rateLimits` 这个 Map 是为了兼容旧的 `mkbzRateLimitUntil` 签名
 * （返回「该账号该模型的冷却截止时刻」），但**不再自己写盘** ——
 * 真正的持久化在 COOL，避免出现「内存有、磁盘无」的分裂。
 */
function persistRateLimits() {
  // 把内存 Map 里的值同步进 COOL（只有比现有更长才写，与 COOL 的约定一致）
  const now = Date.now()
  for (const [k, v] of rateLimits) {
    if (v <= now) continue
    const cur = COOL.coolingUntil(`account:${k}`)
    if (cur < v) COOL.markCoolingUntil(`account:${k}`, v, 'mkbz-ratelimit')
  }
}

/**
 * @param {object} deps
 * @param {function} deps.readCredentials 返回 { [credentialRef]: 解析后的凭据对象 }
 * @param {string} deps.stateFile 账号登记表路径（~/.dsh/jet-hub/state.json）
 * @param {function} [deps.log] 诊断日志
 */
export function createMkbzPool({ readCredentials, stateFile, log = () => {} }) {
  /** 登记表读一次用一次，不缓存：面板的模型开关、低分重排、删除都会改这个文件。 */
  const accountsOf = (provider) => {
    try {
      const doc = JSON.parse(readFileSync(stateFile, 'utf8'))
      return (Array.isArray(doc.accounts) ? doc.accounts : [])
        .filter((a) => String(a?.provider ?? '') === String(provider))
    } catch {
      return []
    }
  }

  const disabledDictOf = (provider) => {
    try {
      const doc = JSON.parse(readFileSync(stateFile, 'utf8'))
      const m = doc?.disabledModels?.[provider]
      return m && typeof m === 'object' ? m : {}
    } catch {
      return {}
    }
  }

  return {
    /** 同步：账号条目原样返回（含 credentialRef / enabled / nickname）。 */
    listAccountsByProvider: (provider) => accountsOf(provider),

    /** 黑名单 Set，供目录过滤。空集用同一个常量，省分配。 */
    disabledModelsFor: (provider) => {
      const d = disabledDictOf(provider)
      const ids = Object.keys(d).filter((id) => d[id] === true)
      return ids.length > 0 ? new Set(ids) : new Set()
    },

    /** 原始 dict（含显式 false），设置页据此区分「没设过」与「关了又开」。 */
    listDisabledModels: (provider) => ({ ...disabledDictOf(provider) }),

    /**
     * 整渠道关闭：本面板没有「关闭整个 MonkeyCode」这个入口（只有逐模型开关），
     * 恒回 false。⚠️ 不要为了兼容去读 `providerClosed` 字段 —— 那是 Jet Hub
     * 设置页的语义，两边都写会变成两个判据。
     */
    providerClosedFor: () => false,

    /**
     * 「有已启用的号才显示模型」：`DSH_HIDE_MODELS_WITHOUT_ACCOUNT` 打开时
     * 目录层会调它。判据用凭据是否解析得到，而不是只看 enabled ——
     * 空壳号（credentialRef 指向不存在的键）不该让模型显示出来然后每请求报错。
     */
    hasEnabledLoggedInAccount: async (provider) => {
      // 判据走凭据（与槽位、账号行同源）：池文件会被 Jet Hub 巡逻覆盖，
      // 拿它判断「有没有号」会让模型在号还在时被隐藏。
      return accountsFromCredentials(readCredentials(), provider).some((a) => a.enabled === true)
    },

    /** 同 hasEnabledLoggedInAccount（老契约的宽松版）。 */
    hasLoggedInAccount: async (provider) => accountsFromCredentials(readCredentials(), provider).length > 0,

    /**
     * 写模型级限流水位线。
     *
     * ⚠️ 只存内存：它的用途是「这个模型一小时内别再试这个号」，重启后上游
     * 限流窗口多半也过了。落盘反而会把一次抖动记成永久状态。
     */
    updateModelRateLimit: async (accountId, modelId, resetAtMs) => {
      const key = `${accountId}|${modelId}`
      if (typeof resetAtMs === 'number' && resetAtMs > Date.now()) {
        // 【统一冷却】写 COOL；同步内存 Map 保持读取兼容
        rateLimits.set(key, resetAtMs)
        COOL.markCoolingUntil(`account:${key}`, resetAtMs, 'mkbz-ratelimit')
      } else {
        rateLimits.delete(key)
        COOL.clearCooling(`account:${key}`)
      }
      return true
    },

    /**
     * 冷却截止时刻；无冷却回 0。接线层的槽位排序读它（见
     * `local-mkbz-llm.mjs` 的 `slotsFor`）。
     *
     * ⚠️ 这里**只留 until 一个入口**，不另设 `mkbzRateLimited` 布尔版 ——
     * 原先那个布尔方法全仓零调用方（写了没人读，冷却形同虚设，每天必撞一次
     * 0.85 分的号），而 `until > Date.now()` 已等价表达；两个入口只会漂移。
     */
    mkbzRateLimitUntil: (accountId, modelId) => {
      // 【统一冷却】以 COOL 为准；内存 Map 作为兜底（写入路径已同步到 COOL，正常情况下一致）
      const key = `${accountId}|${modelId}`
      const until = COOL.coolingUntil(`account:${key}`)
      if (until > 0) return until
      const v = rateLimits.get(key)
      return typeof v === 'number' && v > Date.now() ? v : 0
    },


    /**
     * 写回黑名单（面板的模型开关用）。与 lib/local-mkbz.mjs 的 setModelDisabled
     * 同一字段、同样原子写盘，两边行为必须一致。
     */
    setModelsDisabled: async (provider, modelIds) => {
      try {
        const doc = JSON.parse(readFileSync(stateFile, 'utf8'))
        doc.disabledModels = doc.disabledModels && typeof doc.disabledModels === 'object' ? doc.disabledModels : {}
        doc.disabledModels[provider] = Array.isArray(modelIds)
          ? Object.fromEntries(modelIds.map((id) => [String(id), true]))
          : {}
        const tmp = `${stateFile}.tmp-pool-${process.pid}`
        writeFileSync(tmp, JSON.stringify(doc), 'utf8')
        renameSync(tmp, stateFile)
        return true
      } catch (error) {
        log(`写模型黑名单失败：${String(error?.message ?? error).slice(0, 80)}`)
        return false
      }
    },
  }
}
