/**
 * AutoClaw（智谱清言桌面端）国内站的余额与每日签到。
 *
 * 协议取自 dsh-providers-hub@2.67.261228 的 autoclaw-product / autoclaw-credits
 * （真机取证），传输层改为注入 deps.fetchImpl，与 monkeycode 同纪律。
 *
 * ⚠️ 签名 = md5(`${appId}&${timestamp}&${appKey}`)，X-Auth-* 三头必须齐。
 * ⚠️ device_id 绝不能回落写死常量（上游真机取证：共用假设备号会被风控
 *    识别成同一台设备刷接口）—— 凭据没有就随机造一个。
 *
 * @module local-credit-expiry/mkbz/autoclaw
 */

import { createHash } from 'node:crypto'
import { readNumber2, readBool, unwrapEnvelope, retryAfterMsOf2 } from './protocol.mjs'

var AUTOCLAW_APP_ID = "100003"
var AUTOCLAW_APP_KEY = "38d2391985e2369a5fb8227d8e6cd5e5"
var AUTOCLAW_SOURCE_ID = "autoclaw"

var AUTOCLAW_REFRESH_PATH = "/userapi/v1/refresh";
var AUTOCLAW_REFRESH_FALLBACK_PATH = "/userapi/v1/agent-refresh";

var AUTOCLAW = {
  id: "autoclaw",
  displayName: "AutoClaw",
  apiBase: "https://autoglm-acceleration-api.zhipuai.cn",
  defaultCredentialRef: "AUTOCLAW_ACCOUNT_DEFAULT",
  requestTimeoutMs: 30000,
  walletsPath: "/agent-assetmgr/api/v2/wallets",
  claimPath: "/userapi/v1/user-info",
  // 推理请求头（buildAutoclawHeaders）的签名 / 产品字段。
  // ⚠️ 原先对象里没有这三项 ⇒ X-Auth-Appid / X-Product 实际发的是 undefined、
  //    X-Auth-Sign 是对 "undefined&ts&undefined" 算的（实测 chat 端点不校验，
  //    照样 200，但属于隐患）。补上真实值，与余额接口的签名口径一致。
  appId: AUTOCLAW_APP_ID,
  appKey: AUTOCLAW_APP_KEY,
  product: AUTOCLAW_SOURCE_ID,
}

/** 兜底模型表。 */
var AUTOCLAW_MODELS = [
  { id: "zai_glm-5.3-flash", name: "GLM-5.3 Flash (AutoClaw)" },
  { id: "glm-5.2", name: "GLM-5.2" },
  { id: "glm-5.1", name: "GLM-5.1" },
]

function autoclawTokenOf(credential) {
  const raw = typeof credential?.access_token === "string" ? credential.access_token : ""
  return raw.trim().replace(/^Bearer\s+/i, "").trim()
}

function calculateAutoclawSign(appId, timestamp, appKey) {
  return createHash("md5").update(`${appId}&${timestamp}&${appKey}`).digest("hex")
}

function autoclawHeaders(credential, product, { jsonBody = true } = {}) {
  const ts = Math.floor(Date.now() / 1000).toString()
  const headers = {
    "content-type": jsonBody ? "application/json" : undefined,
    "X-Auth-Appid": product.appId ?? AUTOCLAW_APP_ID,
    "X-Auth-TimeStamp": ts,
    "X-Auth-Sign": calculateAutoclawSign(product.appId ?? AUTOCLAW_APP_ID, ts, product.appKey ?? AUTOCLAW_APP_KEY),
    "X-Lang": "zh-CN",
    "X-Channel": "official",
    "User-Agent": "AutoClaw/2.1.0 (win)",
  }
  const token = autoclawTokenOf(credential)
  if (token !== "") {
    headers["Authorization"] = `Bearer ${token}`
    // ⚠️ **签到接口（/userapi/v1/user-info）只认 X-Authorization** ——
    //    只带 Authorization 会回 410000「用户未登录」。上游 buildAutoclawCreditsHeaders
    //    两个头都带；钱包接口只读 Authorization，签到接口只读 X-Authorization。
    headers["X-Authorization"] = `Bearer ${token}`
  }
  return Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined))
}

/**
 * AutoClaw 的**积分流水**端点（每笔带 `wallet_expires_at` = 批次到期时刻）。
 *
 * ⚠️ 这是「逐批次到期分档」的唯一数据源：钱包接口只给聚合余额
 *    （`total_balance` + 四个桶），**不告诉哪批快过期**。
 */
var AUTOCLAW_LEDGERS_PATH = "/agent-assetmgr/api/v1/ledgers_std";

/**
 * 拉积分流水（**有界翻页**：最多 5 页，共用一份 15s 预算）。
 *
 * ⚠️ `flow_direction=all` —— 必须把 debit（消耗）与 expire（过期）一起取回，
 *    否则算不出各批次的**净额**（只算发放 ⇒ 批次和恒等于历史发放额）。
 */
async function fetchAutoclawLedgerEntries(credential, product = AUTOCLAW, deps = {}) {
  const token = autoclawTokenOf(credential)
  if (token === "") return []
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const all = []
  let cursor = ""
  const deadline = Date.now() + 15000
  for (let page = 0; page < 5; page++) {
    if (Date.now() > deadline) break
    const query = new URLSearchParams({
      asset_type: "point",
      wallet_type: "all",
      page_size: "100",
      flow_direction: "all",
    })
    if (cursor !== "") query.set("page_token", cursor)
    let body
    try {
      const response = await fetcher(`${product.apiBase}${AUTOCLAW_LEDGERS_PATH}?${query.toString()}`, {
        method: "GET",
        headers: autoclawHeaders(credential, product),
        signal: AbortSignal.timeout(Math.max(2000, deadline - Date.now())),
      })
      if (!response.ok) break
      body = await response.json().catch(() => null)
    } catch {
      break
    }
    const entries = body?.data?.entries
    if (!Array.isArray(entries) || entries.length === 0) break
    all.push(...entries)
    cursor = typeof body?.data?.next_page_token === "string" ? body.data.next_page_token : ""
    if (cursor === "") break
  }
  return all
}

/**
 * 把积分流水解析成**逐批次到期**的积分包。
 *
 * ## 净额口径（上游真机取证修正，2026-10-20）
 *
 * ⚠️ **三种类型都参与**：credit（发放，正）、debit（消耗，负）、expire（过期，负）。
 *    只累加发放是**错的** —— 用户消耗过积分后「批次和」≠ 钱包总额，
 *    守恒校验恒不成立 ⇒ 永远回退钱包包 ⇒ **逐批次分档永不出现**。
 *    实测：debit / expire 条目**同样携带 `wallet_expires_at`**（与 credit 同字段），
 *    ⇒ 消耗可以精确归入批次。
 *
 * ⚠️ **负数的 credit 丢弃**（冲正/退款 ⇒ 那是「这笔发放被撤销」，
 *    并进批次会把 remaining 压低，客户端 splitCreditsByExpiry 会静默 skip
 *    remaining<=0 ⇒ 合计与总额脱钩）。
 *
 * ⚠️ **净额 ≤ 0 的批次丢弃**（已用完），同理。
 *
 * ⚠️ **已过期的批次丢弃**（余额里已经没有这批了）。
 *
 * @param {object[]} entries 流水条目
 * @param {number} nowMs 当前时刻
 * @returns {{amount:number, deductionEndTime?:number, name:string}[]}
 */
function parseAutoclawLedgerBatches(entries, nowMs = Date.now()) {
  const nowSec = nowMs / 1000
  const byExpiry = new Map()
  const permanentByLabel = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry === null || typeof entry !== "object") continue
    const type = String(entry.mutation_type ?? "")
    // 只认这三种（不猜上游没承诺的语义）
    if (type !== "credit" && type !== "debit" && type !== "expire") continue
    const amount = typeof entry.amount === "number" && Number.isFinite(entry.amount) ? entry.amount : 0
    if (amount === 0) continue
    if (type === "credit" && amount < 0) continue
    /**
     * ⚠️ **批次名只取 credit（发放）的描述**。
     *
     * debit / expire 的描述是「AutoClaw Auto模型消耗积分」这类**用途**，
     * 拿它当批次名会让面板显示「Auto模型消耗积分 9904 分」——自相矛盾。
     * ⇒ 批次名由该到期时刻的**发放**条目决定；消耗/过期只参与金额。
     */
    const metaDesc = entry.metadata !== null && typeof entry.metadata === "object"
      ? entry.metadata.description
      : undefined
    const label = [metaDesc, entry.description, entry.source]
      .find((v) => typeof v === "string" && v.trim().length > 0)
    // 描述尾部常带「 +10000 / -1」的金额后缀（上游原文），只做展示名时裁掉，
    // 避免「名字写 10000、余额却是净额 9904」的困惑。
    const name = typeof label === "string"
      ? label.trim().replace(/\s*[+-]\d+(?:\.\d+)?\s*$/, "").trim() || "积分发放"
      : "积分发放"
    const exp = typeof entry.wallet_expires_at === "number" && Number.isFinite(entry.wallet_expires_at)
      ? entry.wallet_expires_at
      : undefined
    if (exp === undefined || exp <= 0) {
      permanentByLabel.set(name, (permanentByLabel.get(name) ?? 0) + amount)
      continue
    }
    if (exp <= nowSec) continue
    const bucket = byExpiry.get(exp) ?? { amount: 0, label: name }
    bucket.amount += amount
    // ⚠️ 批次名取**发放**条目的描述（消耗/过期只算金额）
    if (type === 'credit' && bucket.labelFromDebit === true) {
      bucket.label = name
      bucket.labelFromDebit = false
    }
    if (type === 'debit' || type === 'expire') bucket.labelFromDebit = true
    byExpiry.set(exp, bucket)
  }
  const packages = [...byExpiry.entries()]
    .filter(([, batch]) => batch.amount > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([expSec, batch]) => ({
      name: batch.label,
      amount: Math.round(batch.amount * 100) / 100,
      unit: "credit",
      remaining: Math.round(batch.amount * 100) / 100,
      total: Math.round(batch.amount * 100) / 100,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      deductionEndTime: expSec * 1000,
      expiryNote: `批次到期 ${new Date(expSec * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
    }))
  // 永久桶：按描述分列（上游同款，不再用一个累加器 + 「取第一条名」的哨兵）
  for (const [name, amount] of permanentByLabel) {
    if (amount <= 0) continue
    packages.push({
      name,
      amount: Math.round(amount * 100) / 100,
      unit: "credit",
      remaining: Math.round(amount * 100) / 100,
      total: Math.round(amount * 100) / 100,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "长期有效（无到期日）",
    })
  }
  return packages
}

/**
 * 账号展示名。
 *
 * ⚠️ autoclaw 没有独立的资料端点（实测 `/userapi/v1/user-profile` 等一律 404），
 *    真名只在**登录响应**里（`user_phone` / `user_name`）⇒ 本函数按上游
 *    autoclawDisplayNickname 的口径回落：
 *    ① 凭据里的 user_phone（脱敏显示）② user_name ③ 手机号（脱敏）④ 空。
 *
 * 脱敏规则：11 位手机号显示成 `前3位****后4位`（上游同款）。
 */
function autoclawNicknameOf(credential) {
  const phone = String(credential?.user_phone ?? credential?.phone ?? "").trim()
  if (phone !== "") {
    if (/^1[3-9]\d{9}$/.test(phone)) return `${phone.slice(0, 3)}****${phone.slice(7)}`
    return phone
  }
  const name = String(credential?.user_name ?? "").trim()
  if (name !== "") return name
  // ⚠️ JWT payload 的 jti 就是手机号（实测 `jti: "13730452907"`）——
  //    登录响应没存 user_phone 时从这儿回落（仍脱敏）。
  const token = autoclawTokenOf(credential)
  if (token !== "") {
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString("utf8"))
      const jti = String(payload?.jti ?? "").trim()
      if (/^1[3-9]\d{9}$/.test(jti)) return `${jti.slice(0, 3)}****${jti.slice(7)}`
      if (jti !== "") return `用户${payload?.user_id ?? jti}`
    } catch { /* JWT 解不出就回落空 */ }
  }
  return ""
}

function autoclawDeviceIdOf(credential) {
  const device = typeof credential?.device_id === "string" ? credential.device_id.trim() : ""
  if (device !== "") return device
  // ⚠️ 随机而非固定常量（上游真机取证：共用假设备号 = 风控识别成同一台设备）
  const bytes = new Uint8Array(16)
  globalThis.crypto?.randomFillSync?.(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

async function autoclawRequest(credential, product, path, init, deps = {}) {
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const headers = autoclawHeaders(credential, product)
  const method = init?.method ?? "GET"
  const body = init?.body === undefined ? undefined : (typeof init.body === "string" ? init.body : JSON.stringify(init.body))
  let response
  try {
    response = await fetcher(`${product.apiBase}${path}`, {
      method,
      headers,
      ...body === undefined ? {} : { body },
      signal: AbortSignal.timeout(product.requestTimeoutMs),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, status: 0, error: `平台接口请求失败：${reason}` }
  }
  const text = await response.text().catch(() => "")
  if (!response.ok) {
    const retryAfterMs = retryAfterMsOf2(response)
    const suffix = text.replace(/\s+/g, " ").trim().slice(0, 160)
    const error = response.status === 401
      ? `登录已失效（HTTP 401）—— 请重新登录 ${product.displayName}`
      : `平台接口返回 HTTP ${response.status}${suffix === "" ? "" : `：${suffix}`}`
    return { ok: false, status: response.status, error, ...retryAfterMs === void 0 ? {} : { retryAfterMs } }
  }
  if (text.trim().length === 0) return { ok: true, data: undefined }
  try {
    return { ok: true, data: JSON.parse(text) }
  } catch {
    return { ok: false, status: response.status, error: "平台接口返回了非 JSON 响应（HTTP 200）" }
  }
}

/**
 * 钱包：GET /agent-assetmgr/api/v2/wallets?biz_app_id=autoclaw。
 *
 * 报文（实测）：`{ total_balance, wallets: [{ public_wallet_type, display_name, balance, display }, …] }`（数组）。
 * display===false 的零余额池必须丢弃（上游真机取证：否则面板渲染红色「每日 0」）。
 */
async function fetchAutoclawWallets(credential, product = AUTOCLAW, deps = {}) {
  const token = autoclawTokenOf(credential)
  if (token === "") {
    return { ok: false, error: "凭据里没有 access_token —— 请重新登录" }
  }
  const result = await autoclawRequest(
    credential, product,
    `${product.walletsPath}?biz_app_id=${AUTOCLAW_SOURCE_ID}`,
    { method: "GET", jsonBody: false },
    deps,
  )
  if (!result.ok) return { ok: false, error: result.error }
  const envelope = unwrapEnvelope(result.data)
  if (!unwrappedSafe(envelope)) return { ok: false, error: envelope?.error ?? "钱包报文解析失败" }
  const raw = envelope.value
  const total = readNumber2(raw?.total_balance)
  if (total === undefined) {
    return { ok: false, error: "钱包报文里没有 total_balance 字段（上游形态可能已变）" }
  }
  /**
   * ⚠️ 钱包桶是**数组**（上游实测形状），不是对象：
   *   `wallets: [{ public_wallet_type: 'reward', display_name: '奖励积分',
   *                balance: 10000, display: true, priority: 10 }, …]`
   * ⇒ 按 `public_wallet_type` 匹配；**不能**按 `raw.wallets[key]` 取（那是对象写法）。
   */
  const walletNames = { reward: "奖励积分", daily: "每日积分", subscription: "订阅积分", fuel_pack: "加油包积分", other: "其他积分" }
  const walletList = Array.isArray(raw?.wallets) ? raw.wallets : []
  const packages = []
  for (const bucket of walletList) {
    if (bucket === null || typeof bucket !== "object") continue
    if (bucket.display === false) continue
    const key = String(bucket.public_wallet_type ?? "")
    const label = String(bucket.display_name ?? walletNames[key] ?? key)
    const remaining = readNumber2(bucket.balance ?? bucket.remaining)
    if (remaining === undefined || remaining <= 0) continue
    packages.push({
      name: label,
      unit: "credit",
      remaining,
      total: readNumber2(bucket.total) ?? remaining,
      totalKnown: readNumber2(bucket.total) !== undefined,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "按批次到期（流水 mutation_type=credit 带 wallet_expires_at）",
    })
  }
  return { ok: true, wallets: { total, packages } }
}

function unwrappedSafe(envelope) {
  return envelope !== null && typeof envelope === "object" && envelope.ok === true
}

/**
 * 用 refresh_token 换新 access_token（**签到前必须先做这一步**）。
 *
 * ⚠️ 上游真机取证：服务端在「签发 token」时记下登录，由**紧随其后**的
 *
 * ⚠️ access_token 只有 2 小时寿命 ⇒ 采集/推理前发现过期就要换新的，
 *    否则账号「一直显示正常却取不到分」。
 * ⚠️ 两个端点依次试（主 / 兜底），上游路径变过。
 */
async function refreshAutoclawToken(credential, product = AUTOCLAW, deps = {}) {
  const refreshToken = String(credential?.refresh_token ?? "").trim().replace(/^Bearer\s+/i, "").trim()
  if (refreshToken === "") return undefined
  const deviceId = autoclawDeviceIdOf(credential)
  for (const path of [AUTOCLAW_REFRESH_PATH, AUTOCLAW_REFRESH_FALLBACK_PATH]) {
    const result = await autoclawRequest(
      credential, product, path,
      { method: "POST", body: { refresh_token: refreshToken, source_id: AUTOCLAW_SOURCE_ID, device_id: deviceId } },
      deps,
    )
    if (!result.ok) continue
    const envelope = unwrapEnvelope(result.data)
    if (!envelope.ok) continue
    const raw = envelope.value
    const rawAccess = typeof raw?.access_token === "string" ? raw.access_token : ""
    if (rawAccess === "") continue
    // ⚠️ 上游 refresh 响应里的 access_token **带 `Bearer ` 前缀**
    //    （实测 `Bearer eyJhbGciOi...`）⇒ 不剥掉的话下游再拼一次就成了
    //    `Bearer Bearer eyJ...` ⇒ 上游回 410000「用户未登录」。
    const access = rawAccess.replace(/^Bearer\s+/i, "").trim()
    if (access === "") continue
    return {
      access_token: access,
      ...(raw?.refresh_token ? { refresh_token: String(raw.refresh_token).replace(/^Bearer\s+/i, "").trim() } : {}),
    }
  }
  return undefined
}

export {
  AUTOCLAW,
  AUTOCLAW_MODELS,
  autoclawNicknameOf,
  refreshAutoclawToken,
  autoclawTokenOf,
  calculateAutoclawSign,
  fetchAutoclawLedgerEntries,
  fetchAutoclawWallets,
  parseAutoclawLedgerBatches,
}
