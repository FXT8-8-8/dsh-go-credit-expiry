/**
 * 统一采集驱动 —— **一份骨架，N 个渠道**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，`collectChannelPack` 和 `collectMkbz` 里各自写了一遍
 * 完全相同的流程：
 *
 * ```
 * 枚举 `${PROVIDER}_ACCOUNT_*` 凭据 → refMap 找 accountId
 *   → allowUpstream 限额
 *   → fetch 余额（异常按 errors.mjs 分类，登记续签 / 域名冷却跳过）
 *   → value.amount === null / undefined 的分类处理
 *   → markAuth ok
 *   → packs 拆笔记账 + 单笔记账
 *   → 逐笔取最早到期 earliest
 *   → balances.push（供 autoSwitchLowBalance）
 *   → 组内串行、组间并发的 worker 池
 *   → autoRefreshAccounts(needsRefresh) + autoSwitchLowBalance(balances)
 * ```
 *
 * 两套流程逐行相同，**只在 4 个点分叉**：fetch 实现、401/403 的自愈动作、
 * 「取不到」的分类文案、balance 是否带 daily/permanent。
 *
 * 后果就是典型的碎片化：给 pack 侧修了一个「amount 负数」或「needsRefresh 漏登记」
 * 的 bug，mkbz 侧不会跟着好；两边要各改一遍、各测一遍，漏一边就是不一致。
 *
 * ## 本模块的契约
 *
 * {@link runCollectJobs} 拥有**骨架**（枚举、限额、并发、记账、balance 组装）。
 * 渠道差异通过 cfg 注入：
 *
 * | 钩子 | 必填 | 作用 |
 * |---|---|---|
 * | `providers` | ✅ | 本轮要采的 provider 列表 |
 * | `creds` | ✅ | 凭据对象 `{ KEY: credential }` |
 * | `refMap` | ✅ | 凭据键 → accountId |
 * | `fetch(provider, credential)` | ✅ | 打上游，返回原始 value / 抛错 |
 * | `preEligible(provider, credential)` | | 限额**之前**的预检；返回原因字符串即跳过（mkbz 的 hasSession） |
 * | `onAuthStatus(value, provider, credential, ctx)` | | 401/403 自愈钩子；返回替换后的 value，或 `SKIP` 哨兵表示本轮放弃 |
 * | `onNoAmount(value, provider, accountId)` | | amount 缺失时分类（返回 true = 已记日志、跳过记账） |
 * | `balanceExtra(value)` | | 往 balance 行补字段（mkbz 的 daily/permanent） |
 * | `allowUpstream` / `markAuth` / `diag` / `dayKey` / `maxParallel` | ✅ | 基础设施 |
 * | `force` | | 用户动作强制放行限额 |
 *
 * `SKIP` 是唯一哨兵：钩子用它表达「这条别再记账」，骨架据此 return。
 *
 * @module local-credit-expiry/core/collector
 */

/** 哨兵：告诉骨架「本轮这个账号到此为止，不要记账」。 */
export const SKIP = Symbol('collector-skip')

/**
 * 跑一组账号的采集。
 *
 * @param {object} cfg 见模块头契约表
 * @returns {{grants: Array, balances: Array, needsRefresh: Array}}
 */
export async function runCollectJobs(cfg) {
  const { providers, creds, refMap, fetch, diag, allowUpstream, markAuth, dayKey } = cfg
  const grants = []
  const balances = []
  /** 采集时发现需要续签的账号，交给调用方喂 autoRefreshAccounts。 */
  const needsRefresh = []
  /** 按 provider 分组：组内串行（同渠道账号顺序请求），组间并行。 */
  const byProvider = new Map(providers.map((p) => [p, []]))

  for (const provider of providers) {
    const prefix = `${provider.toUpperCase()}_ACCOUNT_`
    const jobs = byProvider.get(provider)
    for (const [key, credential] of Object.entries(creds)) {
      if (!key.startsWith(prefix) || credential === null || typeof credential !== 'object') continue
      const accountId = refMap[key]
      if (accountId === undefined) continue // 凭证没对应到账号行就跳过，避免余额挂不上
      jobs.push(async () => {
        const tag = `${provider}/${accountId}`
        // ① 预检（限额之前）：没有会话的号不该消耗配额（mkbz 的 hasSession）
        if (cfg.preEligible) {
          const why = cfg.preEligible(provider, credential)
          if (why) { diag(`余额 ${tag}: ${why}`); return }
        }
        // ② 账号级限额：后台采集超限就跳过，不打上游；用户动作带 force 永远放行
        if (!allowUpstream(provider, accountId, cfg.force === true)) {
          diag(`余额 ${tag}: 已达采集限额，跳过本轮`)
          return
        }
        // ③ 打上游
        let value
        try {
          value = await fetch(provider, credential)
        } catch (error) {
          const msg = String(error?.message ?? error)
          // 防风控冷却中：静默跳过本轮，不打上游、不记失败、不触发续签
          if (msg.startsWith('host-cooldown')) { diag(`余额 ${tag}: 域名冷却中，跳过`); return }
          diag(`余额 ${tag} 异常: ${msg.slice(0, 80)}`)
          const kind = cfg.classifyError(error)
          if (kind) needsRefresh.push({ provider, accountId })
          return
        }
        // ④ 鉴权 / 401 自愈钩子（返回 SKIP 表示本轮放弃；可能就地登记 needsRefresh）
        if (cfg.onAuthStatus && value !== null && typeof value === 'object') {
          const rr = cfg.onAuthStatus(value, provider, accountId, credential, { needsRefresh, fetch })
          // ⚠️ **只在钩子真的返回 Promise 时才 await**：同步钩子多走一轮 microtask，
          // 会让本账号的日志挤到并发组里其它账号之后（采集顺序肉眼可见地变）。
          const r = rr !== null && typeof rr === 'object' && typeof rr.then === 'function' ? await rr : rr
          if (r === SKIP) return
          if (r !== undefined) value = r
        }
        // ⑤ 取不到的分类（amount 缺失 / null / undefined）
        if (cfg.onNoAmount) {
          const handled = cfg.onNoAmount(value, provider, accountId)
          if (handled === SKIP) return
        }
        // ⑥ 成功：标记登录正常
        markAuth(accountId, 'ok')
        // ⑦ 记账：有 packs 拆笔记（每日临时 + 长期各一笔），否则一笔
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          diag(`余额OK ${tag} = ${value.amount}（拆 ${value.packs.length} 笔：${value.packs.map((x) => `${x.amount}@${x.expiresAt > 0 ? dayKey(x.expiresAt) : '长期'}`).join(' + ')}）`)
          for (const pack of value.packs) {
            grants.push({ source: provider, amount: pack.amount, expiresAt: pack.expiresAt ?? 0, accountId })
          }
        } else {
          diag(`余额OK ${tag} = ${value.amount}`)
          grants.push({ source: provider, amount: value.amount, expiresAt: value.expiresAt ?? 0, accountId })
        }
        // ⑧ 最早到期：切号按「谁先作废先用谁」排（用户 2026-12-07 口径）
        let earliest = Number(value.expiresAt) || 0
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          for (const pack of value.packs) {
            const pe = Number(pack.expiresAt) || 0
            if (pe > 0 && (earliest === 0 || pe < earliest)) earliest = pe
          }
        }
        // ⑨ balance 行：供 autoSwitchLowBalance 用
        const row = { provider, accountId, amount: value.amount, expiresAt: earliest }
        const extra = cfg.balanceExtra ? cfg.balanceExtra(value) : undefined
        balances.push(extra ? { ...row, ...extra } : row)
      })
    }
  }
  // 分组并发：以前是全局 4 个一批，19 个账号混在一起排队，一轮要 20 多秒。
  // 现在每个 provider 一个 worker，组内串行、组间并行——同一域名的 2.5 秒最小
  // 间隔仍由 throttleHost 保证，不会打乱防风控节奏，但不同渠道之间不用互相等了。
  const groups = [...byProvider.values()].filter((tasks) => tasks.length > 0)
  let cursor = 0
  const worker = async () => {
    while (cursor < groups.length) {
      const tasks = groups[cursor++]
      for (const task of tasks) await task()
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(cfg.maxParallel ?? 4, groups.length)) }, worker))
  return { grants, balances, needsRefresh }
}
