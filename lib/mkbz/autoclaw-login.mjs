/**
 * AutoClaw 短信登录的协议实现（发码 + 登录）。
 *
 * 供面板的「发送验证码 / 登录并添加账号」两个动作使用，
 * 与 `login-autoclaw.mjs`（命令行版）**同款协议、同款判据**。
 *
 * ## 协议（纯 HTTP，不经浏览器）
 *
 * ① POST /userapi/v1/agent-send-code  { phone, device_id, source_id }
 * ② POST /userapi/v1/agent-login      { phone, code, device_id, source_id }
 *
 * 两步都要签名三头（md5(`${appId}&${ts}&${appKey}`) + X-Auth-Appid /
 * X-Auth-TimeStamp / X-Auth-Sign）。
 *
 * ⚠️ **上游 login 响应的 token 带 `Bearer ` 前缀**（实测 `Bearer eyJhbGciOi...`）——
 *    不剥掉的话下游再拼一次就成了 `Bearer Bearer eyJ...` ⇒ 上游回 410000。
 *
 * @module local-credit-expiry/mkbz/autoclaw-login
 */

import { createHash, randomUUID } from 'node:crypto'

var AUTOCLAW_APP_ID = '100003'
var AUTOCLAW_APP_KEY = '38d2391985e2369a5fb8227d8e6cd5e5'
var AUTOCLAW_SOURCE_ID = 'autoclaw'
var AUTOCLAW_SEND_CODE_PATH = '/userapi/v1/agent-send-code'
var AUTOCLAW_LOGIN_PATH = '/userapi/v1/agent-login'
var AUTOCLAW_PHONE_RE = /^1[3-9]\d{9}$/

function sign(ts) {
  return createHash('md5').update(`${AUTOCLAW_APP_ID}&${ts}&${AUTOCLAW_APP_KEY}`).digest('hex')
}

function headers() {
  const ts = Math.floor(Date.now() / 1000).toString()
  return {
    'Content-Type': 'application/json',
    'X-Auth-Appid': AUTOCLAW_APP_ID,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': sign(ts),
    'X-Lang': 'zh-CN',
    'X-Channel': 'official',
    'User-Agent': 'AutoClaw/2.1.0 (win)',
  }
}

/**
 * 向手机号发验证码。
 *
 * @param {string} phone 11 位手机号
 * @param {string} deviceId 设备号（同一次登录流程内保持一致）
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function sendAutoclawCode(phone, deviceId, deps = {}) {
  const trimmed = String(phone ?? '').trim()
  if (!AUTOCLAW_PHONE_RE.test(trimmed)) {
    return { ok: false, error: '手机号格式不正确（需 11 位中国大陆手机号）' }
  }
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const base = deps.apiBase ?? 'https://autoglm-acceleration-api.zhipuai.cn'
  try {
    const response = await fetcher(`${base}${AUTOCLAW_SEND_CODE_PATH}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        phone: trimmed,
        device_id: deviceId,
        source_id: AUTOCLAW_SOURCE_ID,
      }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 20000),
    })
    const text = await response.text().catch(() => '')
    if (!response.ok) {
      return { ok: false, error: `发码请求失败（HTTP ${response.status}）：${text.slice(0, 120)}` }
    }
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    if (body?.code !== 0) {
      const msg = typeof body?.msg === 'string' ? body.msg : text.slice(0, 120)
      return { ok: false, error: `发码失败：${msg}` }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `发码请求异常：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 用验证码登录，返回凭据字段（access_token / refresh_token / expires_at …）。
 *
 * @returns {Promise<{ok: boolean, error?: string, credential?: object}>}
 */
async function loginAutoclawWithCode(phone, code, deviceId, deps = {}) {
  const trimmedPhone = String(phone ?? '').trim()
  const trimmedCode = String(code ?? '').trim()
  if (!AUTOCLAW_PHONE_RE.test(trimmedPhone)) {
    return { ok: false, error: '手机号格式不正确（需 11 位中国大陆手机号）' }
  }
  if (!/^\d{4,8}$/.test(trimmedCode)) {
    return { ok: false, error: '验证码格式不正确（纯数字 4~8 位）' }
  }
  const fetcher = deps.fetchImpl ?? globalThis.fetch
  const base = deps.apiBase ?? 'https://autoglm-acceleration-api.zhipuai.cn'
  try {
    const response = await fetcher(`${base}${AUTOCLAW_LOGIN_PATH}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        phone: trimmedPhone,
        code: Number(trimmedCode),
        device_id: deviceId,
        source_id: AUTOCLAW_SOURCE_ID,
      }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 20000),
    })
    const text = await response.text().catch(() => '')
    if (!response.ok) {
      return { ok: false, error: `登录请求失败（HTTP ${response.status}）：${text.slice(0, 120)}` }
    }
    let body = null
    try { body = JSON.parse(text) } catch { /* 非 JSON */ }
    const data = body?.data
    if (body?.code !== 0 || data === null || typeof data !== 'object') {
      return { ok: false, error: `登录失败：${typeof body?.msg === 'string' ? body.msg : text.slice(0, 120)}` }
    }
    const accessToken = String(data.access_token ?? '').replace(/^Bearer\s+/i, '').trim()
    if (accessToken === '') {
      return { ok: false, error: '登录响应里没有 access_token' }
    }
    const refreshToken = typeof data.refresh_token === 'string'
      ? data.refresh_token.replace(/^Bearer\s+/i, '').trim()
      : ''
    const expiresAt = typeof data.expires_at === 'number'
      ? (data.expires_at < 1e12 ? data.expires_at * 1000 : data.expires_at)
      : Date.now() + (typeof data.expires_in === 'number' ? data.expires_in * 1000 : 3600 * 1000)
    const userId = readUserIdOf(accessToken)
    return {
      ok: true,
      credential: {
        access_token: accessToken,
        ...(refreshToken === '' ? {} : { refresh_token: refreshToken }),
        expires_at: expiresAt,
        device_id: deviceId,
        nickname: maskPhone(trimmedPhone),
        ...(userId === '' ? {} : { user_id: userId }),
      },
    }
  } catch (error) {
    return { ok: false, error: `登录请求异常：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 从 access_token 的 JWT 里取 user_id（上游 login 响应里没有这个字段）。 */
function readUserIdOf(accessToken) {
  try {
    const part = String(accessToken).split('.')[1]
    const payload = JSON.parse(Buffer.from(part, 'base64').toString('utf8'))
    return String(payload.user_id ?? payload.sub ?? '')
  } catch {
    return ''
  }
}

/** 脱敏手机号：11 位显示成 `前3位****后4位`（上游 autoclawDisplayNickname 同款）。 */
function maskPhone(phone) {
  const p = String(phone ?? '').trim()
  return AUTOCLAW_PHONE_RE.test(p) ? `${p.slice(0, 3)}****${p.slice(7)}` : p
}

/** 凭据键的尾段：由 user_id 派生 8 位大写（面板 identityOfRef 认这个形状）。 */
function credentialKeyPart(userId, accessToken) {
  const seed = userId !== '' ? userId : String(accessToken ?? '')
  return seed.replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'NEWACC'
}

export {
  AUTOCLAW_PHONE_RE,
  credentialKeyPart,
  loginAutoclawWithCode,
  maskPhone,
  readUserIdOf,
  sendAutoclawCode,
}
