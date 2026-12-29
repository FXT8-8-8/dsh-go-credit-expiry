/**
 * Magicrew（超级麦吉）国内站的余额与每日签到。
 *
 * 协议取自 dsh-providers-hub@2.67.261228 的 magicrew-product / magicrew-credits /
 * magicrew-checkin（真机取证），传输层改为注入 deps.fetchImpl，与 monkeycode /
 * baizhi 同纪律 —— 受统一防风控管辖（同域名串行 + 403 冷却）。
 *
 * ⚠️ UA 取上游真机四轮取证的值：`Chrome/141.0.7390.55`（全零 build 的
 *    `Chrome/141.0.0.0` 在上游的 WAF 黑名单上，会被 405 拦掉）。
 *
 * @module local-credit-expiry/mkbz/magicrew
 */

import { readNumber2, readBool, retryAfterMsOf2 } from './protocol.mjs'

/** 全站唯一 UA（多个入口共用；WAF 精确匹配整串）。 */
var MAGICREW_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " + "(KHTML, like Gecko) Chrome/141.0.7390.55 Safari/537.36"

var MAGICREW = {
  id: "magicrew",
  displayName: "超级麦吉",
  host: "https://i-magic-service.letsmagic.cn",
  webOrigin: "https://www.letsmagic.cn",
  defaultCredentialRef: "MAGICREW_ACCESS_TOKEN",
  requestTimeoutMs: 30000,
  loginGiftPath: "/api/v1/login-gift",
  pointsPath: "/api/v1/quota/points/total",
}

/** 兜底模型表。 */
var MAGICREW_MODELS = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
  { id: "qwen3.8-max", name: "Qwen3.8 Max" },
  { id: "qwen-3.8-flash", name: "Qwen3.8 Flash" },
  { id: "qwen3.5-flash", name: "Qwen3.5 Flash" },
  { id: "qwen3.5-plus", name: "Qwen3.5 Plus" },
  { id: "qwen3.6-plus", name: "Qwen3.6 Plus" },
  { id: "qwen3.7-plus", name: "Qwen3.7 Plus" },
  { id: "minimax-m3", name: "MiniMax M3" },
]

function magicrewJwtOf(credential) {
  const jwt = typeof credential?.jwt === "string" ? credential.jwt : ""
  if (jwt.trim() !== "") return jwt.trim()
  // 兼容 access_token 形态（重登录后凭据可能只带这一个）
  const access = typeof credential?.access_token === "string" ? credential.access_token : ""
  return access.trim().replace(/^Bearer\s+/i, "").trim()
}

function magicrewOrgOf(credential) {
  const org = typeof credential?.organization_code === "string" ? credential.organization_code.trim() : ""
  return org === "" ? (typeof credential?.organizationCode === "string" ? credential.organizationCode.trim() : "") : org
}

function magicrewHeaders(credential, product) {
  const headers = {
    accept: "application/json",
    "user-agent": MAGICREW_USER_AGENT,
    origin: product.webOrigin,
    referer: `${product.webOrigin}/`,
  }
  const jwt = magicrewJwtOf(credential)
  if (jwt !== "") headers["authorization"] = `Bearer ${jwt}`
  const org = magicrewOrgOf(credential)
  if (org !== "") headers["organization-code"] = org
  return headers
}

/**
 * magicrew 专用信封解析。
 *
 * ⚠️ **不能复用 protocol.mjs 的 unwrapEnvelope** —— 那个判据是「code !== 0 即失败」，
 *    而 magicrew 的成功码是 **1000**（实测 `{"code":1000,"message":"ok","data":{...}}`），
 *    套过去会把成功当失败（症状：余额恒 null，报「平台接口拒绝：ok」）。
 */
function unwrapMagicrewEnvelope(data) {
  if (data === null || typeof data !== "object") {
    return { ok: false, error: "平台接口返回的报文不是对象（上游形态可能已变）" }
  }
  const code = data.code
  // magicrew 的成功码：实测 1000（另有 code 2155 用户不存在 / 2182 用户所在组织不存在）
  if (typeof code === "number" && code !== 1000 && code !== 0) {
    const message = typeof data.message === "string" && data.message.trim().length > 0
      ? data.message.trim()
      : `业务码 ${code}`
    return { ok: false, error: `平台接口拒绝：${message}` }
  }
  const value = data.data !== undefined ? data.data : data
  if (value === null || typeof value !== "object") {
    return { ok: false, error: "平台接口返回的 data 不是对象（上游形态可能已变）" }
  }
  return { ok: true, value }
}

/**
 * 账号资料端点（实测 200）：返回 nickname / phone / avatar_url 等。
 *
 * ⚠️ 必须带 organization-code（实测缺了回 2182）。
 */
var MAGICREW_PROFILE_PATH = "/api/v1/contact/accounts/me/users";

/**
 * 取账号真名（面板展示用）。
 *
 * ⚠️ **不能自己拼**（上游 magicrewDisplayNickname 的口径）：真名在资料端点的
 *    `nickname` 字段里；拿不到就回落组织码/账号 id，不要编。
 *
 * 优先级：nickname → real_name → phone（脱敏）→ 空。
 */
async function fetchMagicrewNickname(credential, product = MAGICREW, deps = {}) {
  const result = await magicrewRequest(credential, product, MAGICREW_PROFILE_PATH, { method: "GET" }, deps)
  if (!result.ok) return ""
  const envelope = unwrapMagicrewEnvelope(result.data)
  if (!envelope.ok) return ""
  const raw = envelope.value
  const items = Array.isArray(raw?.items) ? raw.items : []
  for (const item of items) {
    const nickname = typeof item?.nickname === "string" ? item.nickname.trim() : ""
    if (nickname !== "") return nickname
    const realName = typeof item?.real_name === "string" ? item.real_name.trim() : ""
    if (realName !== "") return realName
  }
  return ""
}

async function magicrewRequest(credential, product, path, init, deps = {}) {
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const headers = magicrewHeaders(credential, product)
  if (init?.contentType !== false) headers["content-type"] = "application/json"
  let response
  try {
    response = await fetcher(`${product.host}${path}`, {
      method: init?.method ?? "GET",
      headers,
      ...init?.body === undefined ? {} : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) },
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
      ? `登录已失效（HTTP 401）—— 请删除该账号后重新登录 ${product.displayName}`
      : `平台接口返回 HTTP ${response.status}${suffix === "" ? "" : `：${suffix}`}`
    return { ok: false, status: response.status, error, ...retryAfterMs === void 0 ? {} : { retryAfterMs } }
  }
  if (text.trim().length === 0) return { ok: true, data: undefined }
  try {
    return { ok: true, data: JSON.parse(text) }
  } catch {
    return { ok: false, status: response.status, error: "平台接口返回了非 JSON 响应（HTTP 200，可能是登录态失效被重定向）" }
  }
}

/**
 * 余额：GET /api/v1/quota/points/total。
 *
 * 报文（实测）：`{ total_points, expiring_quota_details: [{ quota_id, expires_at, remaining_points }] }`。
 * expiring 批次带到期（无时区串，按 UTC+8 解释）；残差 = total - Σ批次 = 永久积分
 *（上游不给到期时间的部分，展示层合成「永久积分」包）。
 */
async function fetchMagicrewBalance(credential, product = MAGICREW, deps = {}) {
  const jwt = magicrewJwtOf(credential)
  if (jwt === "") {
    return { ok: false, error: "凭据里没有网页 JWT（jwt / access_token）—— 请重新登录" }
  }
  const result = await magicrewRequest(credential, product, product.pointsPath, { method: "GET" }, deps)
  if (!result.ok) return { ok: false, error: result.error }
  const envelope = unwrapMagicrewEnvelope(result.data)
  if (!envelope.ok) return { ok: false, error: envelope.error }
  const raw = envelope.value
  const total = readNumber2(raw.total_points)
  if (total === undefined) {
    return { ok: false, error: "余额报文里没有 total_points 字段（上游形态可能已变）" }
  }
  const batches = Array.isArray(raw.expiring_quota_details) ? raw.expiring_quota_details : []
  const packages = []
  let batchSum = 0
  for (const batch of batches) {
    const remaining = readNumber2(batch?.remaining_points)
    if (remaining === undefined || remaining <= 0) continue
    batchSum += remaining
    const expiresAtRaw = typeof batch?.expires_at === "string" ? batch.expires_at.trim() : ""
    packages.push({
      name: "限时积分",
      unit: "credit",
      remaining,
      total: remaining,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: expiresAtRaw === "" ? "到期时间未知（上游未给日期）" : `批次到期 ${expiresAtRaw}（UTC+8）`,
    })
  }
  const permanent = Math.max(0, total - batchSum)
  if (permanent > 0) {
    packages.push({
      name: "永久积分",
      unit: "credit",
      remaining: permanent,
      total: permanent,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "长期有效（平台未提供到期日）",
    })
  }
  return { ok: true, balance: { total, packages, expiredTotal: 0 } }
}

/**
 * 每日签到：POST /api/v1/login-gift，**请求体存在且为空串**（照抄上游注释：
 * 删掉 body 就是协议回归）。幂等：当天已领回 granted:false，HTTP 仍 200。
 */
async function claimMagicrewDailyCheckin(credential, product = MAGICREW, deps = {}) {
  const jwt = magicrewJwtOf(credential)
  if (jwt === "") {
    return { kind: "failed", code: -1, message: "凭据里没有网页 JWT —— 请重新登录" }
  }
  const result = await magicrewRequest(
    credential, product, product.loginGiftPath,
    { method: "POST", body: "" },
    deps,
  )
  if (!result.ok) {
    return { kind: "failed", code: result.status, message: result.error }
  }
  const envelope = unwrapMagicrewEnvelope(result.data)
  const granted = envelope.ok ? readBool(envelope.value?.granted) : false
  if (granted === false) {
    return { kind: "already-claimed", message: "今日已领取登录积分" }
  }
  const amount = envelope.ok ? readNumber2(envelope.value?.point_amount) : undefined
  return {
    kind: "claimed",
    credit: amount ?? 0,
    streakDays: 0,
    isStreakDay: false,
    ...amount === undefined ? { delayedMessage: "签到成功（上游未返回积分数量，请查看刷新后的余额）" } : {},
  }
}

/** 签到状态端点不存在（login-gift 本身幂等）—— 回 active 让面板显示按钮。 */
async function fetchMagicrewCheckinStatus(credential, product = MAGICREW, deps = {}) {
  const jwt = magicrewJwtOf(credential)
  if (jwt === "") return null
  const result = await magicrewRequest(credential, product, product.pointsPath, { method: "GET" }, deps)
  if (!result.ok) return null
  return { active: true, todayCheckedIn: false }
}

export {
  MAGICREW,
  MAGICREW_MODELS,
  unwrapMagicrewEnvelope,
  fetchMagicrewNickname,
  magicrewJwtOf,
  magicrewHeaders,
  fetchMagicrewBalance,
  claimMagicrewDailyCheckin,
  fetchMagicrewCheckinStatus,
}
