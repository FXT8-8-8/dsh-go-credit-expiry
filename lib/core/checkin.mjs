/**
 * 统一签到驱动 —— **一份骨架，三种上游**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，「给一个渠道签到」这件事有 5 条各写一套的路径：
 *
 * | 路径 | 位置 | 覆盖渠道 |
 * |---|---|---|
 * | `runLocalMkbzCheckin` | index.js | MonkeyCode / 百智云（本地直连） |
 * | `runGwCheckin` | index.js | meoo / 灵犀（魔桥直连） |
 * | `credits.claimAll` 解析 | index.js | buddy / loomy / qodercn / …（后端 RPC） |
 * | `usage.autoCheckin` | 后端 | 自动签到（白名单） |
 * | 看门狗重试 | index.js | 跨天补跑 |
 *
 * 前三条在 index.js 里各自实现了**同一件事**：逐账号串行 → 归类
 * 领到 / 已领 / 失败 → 累计分数 → 写 `checkinByAccount` → 拼
 * 「领 N，已领 N，败 N，+N 分」这句文案。三处文案模板逐字相同，
 * 三处归类逻辑各写各的，所以出现过「后端那条把 inactive 记成失败，
 * 本地那条没这个概念」这类不一致，改一处忘两处。
 *
 * ## 本模块的契约
 *
 * 骨架 {@link runCheckinBatch} 负责：**计数、记账、限流中止、汇总文案**。
 * 渠道差异全部走钩子：
 *
 * | 钩子 | 作用 |
 * |---|---|
 * | `enumerate()` | 本轮要签的账号（各自凭据来源不同，不统一） |
 * | `precheck(entry)` | 打上游之前的跳过判据（如 mkbz 缺会话 cookie） |
 * | `claim(entry)` | 真正去打上游，返回**归一后**的 {@link ClaimResult} |
 * | `onClaimed(entry, credit)` | 领到分后的副作用（mkbz 要清限流水位线） |
 * | `onRateLimit(entry, r)` | 触发上游限流时的处理，返回 true = 中止本轮 |
 * | `record(entry, label, ctx)` | 写进 checkinByAccount（各家用不同 at/day 算法，保留原样） |
 * | `failDiag(entry, r)` | 失败日志（mkbz 有、魔桥无） |
 * | `rateLimitText()` | 限流中止后的「等到几点」文案 |
 * | `failOnlyText` | 关掉「全失败」这条早退文案（魔桥没有） |
 *
 * 归一形状见 {@link Claim}；把上游五花八门的返回收敛成它是靠
 * {@link normalizeMkbzOutcome} / {@link normalizeGwOutcome} /
 * {@link normalizePackOutcome} 三个纯函数，可单测。
 *
 * @module local-credit-expiry/core/checkin
 */

/**
 * ⚠️ core 内部**互相引用走相对路径**，不走 `credit-core.mjs`：
 * `credit-core` 是本模块的上层出口，反向 import 会形成循环依赖。
 * 「所有调用方只读 credit-core」约束的是 index.js / channel-pack 这些**消费者**，
 * 不是 core 里的实现层。
 */
import { classify, ErrorKind } from './errors.mjs'

/** 签到结果的类别。**沿用后端 outcome.kind 的字面量**，少一层映射就少一处错。 */
export const Claim = Object.freeze({
  CLAIMED: 'claimed',
  ALREADY: 'already-claimed',
  INACTIVE: 'inactive',
  UNAVAILABLE: 'unavailable',
  FAILED: 'failed',
})

/**
 * 归一后的签到结果。
 *
 * @typedef {object} ClaimResult
 * @property {string} kind Claim 之一
 * @property {number} [credit] 领到的分数（claimed 时）
 * @property {string|null} [label] 写进 checkinByAccount 的标签；null = 不记
 * @property {string} [note] 汇总文案括号里带的第一手原因
 * @property {boolean} [rateLimited] 上游限流（要中止本轮并设冷却）
 * @property {string} [message] 原始错误文本，供日志与限流判据
 * @property {number} [status] HTTP 状态码
 * @property {number} [retryAfterMs] 上游给的等待时长
 * @property {string} [extraNote] 成功路径也要附带的提示（魔桥的 detail）
 */

/** 领到分的标签。 */
const creditLabel = (credit) => `+${Number(credit ?? 0)}`

/**
 * MonkeyCode / 百智云（本地直连）的 outcome → 归一结果。
 *
 * @param {any} outcome MKBZ.claim 的返回（或其异常包装）
 * @returns {ClaimResult}
 */
export function normalizeMkbzOutcome(outcome) {
  const kind = String(outcome?.kind ?? Claim.FAILED)
  const message = String(outcome?.message ?? '')
  if (kind === Claim.CLAIMED) {
    return { kind: Claim.CLAIMED, credit: Number(outcome?.credit ?? 0), label: creditLabel(outcome?.credit) }
  }
  if (kind === Claim.ALREADY) return { kind: Claim.ALREADY, label: '已领' }
  // 需人工滑块验证的号标「需验证」，和普通失败区分开，
  // 用户一眼看出要去官网操作，而不是以为插件坏了。
  const needVerify = outcome?.actionRequired === true
  // 上游限流：认状态码也认文案（上游有时只回 429 不带任何文案，有时只带文案）
  const rateLimited = outcome?.rateLimited === true
    || classify({ status: outcome?.status, text: message }).kind === ErrorKind.RATE_LIMIT
  return {
    kind: Claim.FAILED,
    label: needVerify ? '需验证' : '失败',
    note: message.slice(0, 24),
    message,
    status: outcome?.status,
    retryAfterMs: Number(outcome?.retryAfterMs ?? 0),
    rateLimited,
  }
}

/**
 * meoo / 灵犀（魔桥适配器）的 runCheckIn 返回 → 归一结果。
 *
 * ⚠️ meoo 没有签到接口：适配器只**查**今天的登录赠送到账没有，回
 * `unavailable: true` + 提示。这必须算「已领」而不是「失败」——
 * 那是秒悟的设计，不是出错。
 *
 * @param {any} r GW.runCheckIn 的返回
 * @param {boolean} hasId 账号有没有可用的 id（无 id 就不写标签）
 * @returns {ClaimResult}
 */
export function normalizeGwOutcome(r, hasId) {
  const label = (text) => (hasId ? text : null)
  if (r?.ok !== true) {
    // ⚠️ r.error 缺失时不能拼成 "undefined" 字符串塞进 notes（原实现是
    // `if (r.error !== undefined)` 才 push），否则汇总文案会带一句假原因。
    return { kind: Claim.FAILED, label: label('失败'), note: r?.error === undefined ? undefined : String(r.error).slice(0, 40) }
  }
  const credit = Number(r?.credit ?? 0)
  if (credit > 0) return { kind: Claim.CLAIMED, credit, label: label(creditLabel(credit)), extraNote: note(r?.detail) }
  if (r?.already === true) return { kind: Claim.ALREADY, label: label('已领'), extraNote: note(r?.detail) }
  if (r?.unavailable === true) return { kind: Claim.UNAVAILABLE, label: label('待登录'), extraNote: note(r?.detail) }
  // 后端说成功但没有任何分类：按已领计数，但不写标签（原实现如此）
  return { kind: Claim.ALREADY, label: null, extraNote: note(r?.detail) }
}
const note = (x) => (x !== undefined && x !== '' ? String(x).slice(0, 60) : undefined)

/**
 * 后端 `credits.claimAll` 的单条 result → 归一结果。
 *
 * @param {{accountId?:string, outcome?:any}} item
 * @returns {ClaimResult|null} 没有 accountId 时回 null（原实现直接跳过）
 */
export function normalizePackOutcome(item) {
  const id = String(item?.accountId ?? '')
  if (id === '') return null
  const o = item?.outcome ?? {}
  const kind = String(o.kind ?? Claim.FAILED)
  if (kind === Claim.CLAIMED) return { kind: Claim.CLAIMED, credit: Number(o.credit ?? 0), label: creditLabel(o.credit), accountId: id }
  if (kind === Claim.ALREADY) return { kind: Claim.ALREADY, label: '已领', accountId: id }
  if (kind === Claim.INACTIVE) return { kind: Claim.INACTIVE, label: '未开启', accountId: id }
  return { kind: Claim.FAILED, label: '失败', accountId: id }
}

/**
 * 汇总文案 —— 三处共用一份，别再各写一遍。
 *
 * @param {{who:string, claimed:number, already:number, failed:number, credit:number, tail?:string, roundCredit?:boolean}} s
 * @returns {string}
 */
export function checkinSummary(s) {
  const credit = Number(s.credit ?? 0)
  // creditText：上游已经给好的分数文本（后端 claimAll 的 totalCredit 原样显示，
  // 不在这里二次四舍五入，否则 12.50 会变成 12.5）。
  const shown = s.creditText !== undefined ? String(s.creditText)
    : s.roundCredit === false ? credit : Math.round(credit * 100) / 100
  return `${s.who} 签到：领 ${s.claimed}，已领 ${s.already}，败 ${s.failed}`
    + `${credit > 0 ? `，+${shown} 分` : ''}${s.tail ?? ''}`
}

/**
 * 逐账号签到骨架：串行、归类、计数、记账、限流中止、汇总。
 *
 * 同域名连续请求容易触发风控（百智云一次签到连打
 * challenge/redeem/checkin 三枪），所以**必须串行**，不在这里并行。
 *
 * @param {object} cfg 见模块头契约表
 * @returns {Promise<{ok:boolean, text:string, claimed:number, already:number, failed:number, credit:number}>}
 */
export async function runCheckinBatch(cfg) {
  let claimed = 0
  let already = 0
  let failed = 0
  let credit = 0
  const notes = []

  for (const entry of cfg.entries) {
    const at = Date.now()
    const day = cfg.fullDayKey(at)
    const ctx = { at, day, entry, notes }
    /** 写标签：label 为 null/undefined 表示这条不该进 checkinByAccount（各家 id 口径不同）。 */
    const rec = (label) => {
      if (label !== null && label !== undefined) cfg.record(entry, label, ctx)
    }
    // ① 预检：没会话的号不该打上游（mkbz 只有 API Key 时硬打必是 401，白烧一次还容易风控）
    if (cfg.precheck) {
      const skip = cfg.precheck(entry)
      if (skip) {
        failed += 1
        rec(skip.label)
        if (skip.note !== undefined) notes.push(skip.note)
        continue
      }
    }
    // ② 打上游。异常归一成失败、不中断整批 —— 与后端 claimAll「单个失败不拖垮一批」同语义。
    let r
    try {
      r = await cfg.claim(entry)
    } catch (error) {
      // ⚠️ catchClaim=false 时**原样上抛**：runGwCheckin 旧实现不捕获 GW.runCheckIn
      // 的异常（一处抛、整批停）。这里若不区分，就会把「网关崩了」悄悄降级成
      // 「这个号失败了」，用户看到的计数与真因都不对。
      if (cfg.catchClaim === false) throw error
      r = { kind: Claim.FAILED, label: '失败', message: String(error?.message ?? error).slice(0, 60) }
    }
    if (r === null || typeof r !== 'object') r = { kind: Claim.FAILED, label: '失败' }

    if (r.kind === Claim.CLAIMED) {
      claimed += 1
      credit += Number(r.credit ?? 0)
      rec(r.label)
      cfg.onClaimed?.(entry, Number(r.credit ?? 0))
    } else if (r.kind === Claim.ALREADY || r.kind === Claim.UNAVAILABLE || r.kind === Claim.INACTIVE) {
      // 已领 / 待登录 / 未开启 都算「今天没拿到新分但不算失败」
      already += 1
      rec(r.label)
    } else {
      failed += 1
      rec(r.label)
      cfg.failDiag?.(entry, r)
      // ⚠️ 用 !== undefined 而不是真值判断：mkbz 原实现是**无条件** push
      // `msg.slice(0, 24)`，上游回了空消息也要 push（tail 会显示成「（）」）；
      // 改成真值判断就悄悄丢掉了这个行为，汇总文案与旧版不一致。
      if (r.note !== undefined) notes.push(r.note)
      // 上游限流：继续换号重试只会把冷却越拉越长，直接中止本轮
      if (r.rateLimited === true && cfg.onRateLimit && cfg.onRateLimit(entry, r, ctx) === true) break
    }
    if (r.extraNote) notes.push(r.extraNote)
  }

  // ③ 因限流中止：给「等到几点」而不是「失败」，用户知道不是账号坏了
  if (cfg.rateLimitText && claimed === 0 && already === 0) {
    const t = cfg.rateLimitText()
    if (t !== null && t !== undefined) return { ok: false, text: t, claimed, already, failed, credit }
  }
  // ④ 全军覆没：说清第一手原因，而不是含糊的一句「签到失败」
  if (cfg.failOnlyText !== false && claimed === 0 && already === 0 && failed > 0) {
    return { ok: false, text: `${cfg.who} 签到失败：${notes[0] ?? '上游拒绝'}`, claimed, already, failed, credit }
  }
  const tail = notes.length > 0 ? `（${notes[0]}）` : ''
  return {
    ok: true,
    text: checkinSummary({ who: cfg.who, claimed, already, failed, credit, tail, roundCredit: cfg.roundCredit }),
    claimed, already, failed, credit,
  }
}
