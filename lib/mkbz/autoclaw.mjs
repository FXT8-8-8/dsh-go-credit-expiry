/**
 * AutoClaw（智谱清言桌面端）国内站与国际站的余额与每日签到。
 *
 * 协议取自 dsh-providers-hub@2.67.261228 的 autoclaw-product / autoclaw-credits
 * （真机取证），传输层改为注入 deps.fetchImpl，与 monkeycode / magicrew 同纪律。
 *
 * 两站逐字节同构（appId/appKey/模型表共用），只差 apiBase / 凭据 ref ——
 * 实测国际站接受同一对签名凭据（oauth-captcha-config 同码）。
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

var AUTOCLAW = {
  id: "autoclaw",
  displayName: "AutoClaw",
  apiBase: "https://autoglm-acceleration-api.zhipuai.cn",
  defaultCredentialRef: "AUTOCLAW_ACCOUNT_DEFAULT",
  requestTimeoutMs: 30000,
  walletsPath: "/agent-assetmgr/api/v2/wallets",
  claimPath: "/userapi/v1/user-info",
}

var AUTOCLAW_INTL = {
  id: "autoclawintl",
  displayName: "AutoClaw·国际",
  apiBase: "https://autoglm-api.autoglm.ai",
  defaultCredentialRef: "AUTOCLAWINTL_ACCOUNT_DEFAULT",
  requestTimeoutMs: 30000,
  walletsPath: "/agent-assetmgr/api/v2/wallets",
  claimPath: "/userapi/v1/user-info",
}

/** 兜底模型表（两站共用）。 */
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
  if (token !== "") headers["Authorization"] = `Bearer ${token}`
  return Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined))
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
  if (!enwrappedSafe(envelope)) return { ok: false, error: envelope?.error ?? "钱包报文解析失败" }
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

/** 每日签到：POST /userapi/v1/user-info { source_id, device_id }（幂等）。 */
async function claimAutoclawDailyCheckin(credential, product = AUTOCLAW, deps = {}) {
  const token = autoclawTokenOf(credential)
  if (token === "") {
    return { kind: "failed", code: -1, message: "凭据里没有 access_token —— 请先登录" }
  }
  const result = await autoclawRequest(
    credential, product, product.claimPath,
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
  const result = await autoclawRequest(
    credential, product, product.claimPath, { method: "GET", jsonBody: false }, deps,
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
  AUTOCLAW_INTL,
  AUTOCLAW_MODELS,
  autoclawTokenOf,
  calculateAutoclawSign,
  fetchAutoclawWallets,
  claimAutoclawDailyCheckin,
  fetchAutoclawCheckinStatus,
}
