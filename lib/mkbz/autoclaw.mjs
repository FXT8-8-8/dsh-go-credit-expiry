/**
 * AutoClaw（智谱清言桌面端）国内站的余额与每日签到。
 *
 * 协议取自 dsh-providers-hub@2.67.261228 的 autoclaw-product / autoclaw-credits
 * （真机取证），传输层改为注入 deps.fetchImpl，与 monkeycode / magicrew 同纪律。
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
 * 报文（实测）：`{ total_balance, wallets: { reward, daily, subscription, fuel_pack, other } }`。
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
  const walletNames = { reward: "奖励积分", daily: "每日积分", subscription: "订阅积分", fuel_pack: "加油包积分", other: "其他积分" }
  const packages = []
  for (const [key, label] of Object.entries(walletNames)) {
    const bucket = raw?.wallets?.[key]
    if (bucket === null || typeof bucket !== "object") continue
    if (bucket.display === false) continue
    const remaining = readNumber2(bucket.remaining)
    if (remaining === undefined || remaining <= 0) continue
    packages.push({
      name: label,
      unit: "credit",
      remaining,
      total: readNumber2(bucket.total) ?? remaining,
      totalKnown: readNumber2(bucket.total) !== undefined,
      used: Math.max(0, (readNumber2(bucket.total) ?? remaining) - remaining),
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
 *    `user-info` 触发每日额度发放。反过来（先 user-info 再 refresh）只会
 *    白发一次签到请求，额度落空 ⇒ 顺序不可颠倒。
 *
 * ⚠️ 只认 X-Authorization（钱包接口只认 Authorization，两个端点各读一个）。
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

/** 每日签到：POST /userapi/v1/user-info { source_id, device_id }（幂等）。 */
async function claimAutoclawDailyCheckin(credential, product = AUTOCLAW, deps = {}) {
  let token = autoclawTokenOf(credential)
  if (token === "") {
    return { kind: "failed", code: -1, message: "凭据里没有 access_token —— 请先登录" }
  }
  /**
   * ⚠️ **先刷新（= 一次登录）再签到** —— 每日额度发放依赖这个顺序
   *    （上游真机取证：服务端在签发 token 时记下登录，紧随其后的 user-info 才触发发放）。
   *    刷新失败不阻断（用旧 token 试一次）。
   */
  const refreshed = await refreshAutoclawToken(credential, product, deps)
  if (refreshed?.access_token) token = refreshed.access_token
  const claimCredential = refreshed?.access_token
    ? { ...credential, access_token: refreshed.access_token }
    : credential
  const result = await autoclawRequest(
    claimCredential, product, product.claimPath,
    { method: "POST", body: { source_id: AUTOCLAW_SOURCE_ID, device_id: autoclawDeviceIdOf(credential) } },
    deps,
  )
  if (!result.ok) {
    return { kind: "failed", code: result.status, message: result.error }
  }
  const envelope = unwrapEnvelope(result.data)
  const completed = envelope.ok ? readBool(envelope.value?.daily_check_in_completed_on_request) : true
  if (completed === false) {
    return { kind: "already-claimed", message: "今日已完成签到" }
  }
  const amount = envelope.ok ? readNumber2(envelope.value?.credit ?? envelope.value?.daily_credit) : undefined
  return {
    kind: "claimed",
    credit: amount ?? 0,
    streakDays: 0,
    isStreakDay: false,
    ...amount === undefined ? { delayedMessage: "签到成功（上游未返回积分数量，请查看刷新后的余额）" } : {},
  }
}

/** 签到状态判据：钱包的 daily 池 + user-info 的 completed_on_request。 */
async function fetchAutoclawCheckinStatus(credential, product = AUTOCLAW, deps = {}) {
  const token = autoclawTokenOf(credential)
  if (token === "") return null
  // ⚠️ /userapi/v1/user-info 是 **POST** 端点（签到就是 POST 它）⇒ 状态查询
  //    也必须 POST；用 GET 会 405/404 ⇒ 判据永远拿不到（症状：签到状态恒 null）。
  const result = await autoclawRequest(
    credential, product, product.claimPath,
    { method: "POST", body: { source_id: AUTOCLAW_SOURCE_ID, device_id: autoclawDeviceIdOf(credential) } },
    deps,
  )
  if (!result.ok) return null
  const envelope = unwrapEnvelope(result.data)
  if (!unwrappedSafe(envelope)) return null
  return {
    active: true,
    todayCheckedIn: readBool(envelope.value?.daily_check_in_completed_on_request) === true,
  }
}

export {
  AUTOCLAW,
  AUTOCLAW_MODELS,
  autoclawNicknameOf,
  refreshAutoclawToken,
  autoclawTokenOf,
  calculateAutoclawSign,
  fetchAutoclawWallets,
  claimAutoclawDailyCheckin,
  fetchAutoclawCheckinStatus,
}
