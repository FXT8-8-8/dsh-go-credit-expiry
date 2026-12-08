/**
 * 报文读取与 cookie 归一化（MonkeyCode / 百智云 共用）。
 *
 * bundle 里这些函数带 `_2` / `_3` 后缀（bun 打包重名所致，无语义），这里按
 * 调用方归位，**函数体逐字保留**：
 *   cookieOf / cookieOf2             -> 两家各自的会话 cookie 读取
 *   readNumber2 / readNumber3        -> 数字读取 / 从对象取数字字段
 *   unwrapEnvelope / unwrapEnvelope2 -> 两家不同的响应信封
 *
 * @module local-credit-expiry/mkbz/protocol
 */


var MONKEYCODE_SESSION_COOKIE_NAME = "monkeycode_ai_session";

// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/session-cookie.js

function looksLikeCookieHeader(value, knownNames) {
  const parts = value.split(";").map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0)
    return false;
  if (parts.length > 1)
    return true;
  const first = parts[0];
  const eq = first.indexOf("=");
  if (eq <= 0)
    return false;
  const name = first.slice(0, eq);
  if (!/^[A-Za-z0-9_.-]+$/.test(name))
    return false;
  if (knownNames.includes(name))
    return true;
  const rest = first.slice(eq + 1);
  return rest.length > 0 && !rest.startsWith("=");
}

function normalizeSessionCookie(raw, knownNames, fallbackName) {
  if (typeof raw !== "string")
    return;
  let value = raw.trim();
  if (value.length === 0)
    return;
  if (/^cookie\s*:/i.test(value))
    value = value.replace(/^cookie\s*:/i, "").trim();
  if (value.length === 0)
    return;
  return looksLikeCookieHeader(value, knownNames) ? value : `${fallbackName}=${value}`;
}

// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/monkeycode-credits.js

function normalizeCookie(raw) {
  return normalizeSessionCookie(raw, [MONKEYCODE_SESSION_COOKIE_NAME], MONKEYCODE_SESSION_COOKIE_NAME);
}

function cookieOf(credential) {
  if (credential === undefined || credential === null)
    return;
  const raw = credential.session_cookie;
  if (typeof raw !== "string")
    return;
  return normalizeCookie(raw);
}

var BAIZHI_SESSION_COOKIE_NAME = "baizhi_session";

var BAIZHI_SL_SESSION_COOKIE_NAME = "sl-session";

function normalizeBaizhiCookie(raw) {
  return normalizeSessionCookie(raw, [BAIZHI_SESSION_COOKIE_NAME, BAIZHI_SL_SESSION_COOKIE_NAME], BAIZHI_SESSION_COOKIE_NAME);
}

function cookieOf2(credential) {
  if (credential === undefined || credential === null)
    return;
  return normalizeBaizhiCookie(credential.session_cookie);
}

function readNumber2(value) {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return;
}

function unwrapEnvelope(data) {
  if (data === null || typeof data !== "object") {
    return { ok: false, error: "平台接口返回的报文不是对象（上游形态可能已变）" };
  }
  const envelope = data;
  if (typeof envelope.code === "number" && envelope.code !== 0) {
    const message = typeof envelope.message === "string" && envelope.message.trim().length > 0 ? envelope.message.trim() : `业务码 ${envelope.code}`;
    return { ok: false, error: `平台接口拒绝：${message}` };
  }
  const value = envelope.data !== undefined ? envelope.data : data;
  if (value === null || typeof value !== "object") {
    return { ok: false, error: "平台接口返回的 data 不是对象（上游形态可能已变）" };
  }
  return { ok: true, value };
}

function readNumber3(source, key) {
  if (source === undefined)
    return;
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBool(source, key) {
  if (source === undefined)
    return;
  const value = source[key];
  return typeof value === "boolean" ? value : undefined;
}

function readArray(source, key) {
  if (source === undefined)
    return [];
  const value = source[key];
  if (!Array.isArray(value))
    return [];
  return value.filter((item) => item !== null && typeof item === "object");
}

function unwrapEnvelope2(raw) {
  if (raw === null || typeof raw !== "object")
    return raw;
  const record = raw;
  return "data" in record ? record.data : raw;
}

function retryAfterMsOf2(response) {
  try {
    const raw = response?.headers?.get?.("retry-after");
    if (typeof raw !== "string" || raw.trim().length === 0) return void 0;
    const text = raw.trim();
    if (/^\d+$/.test(text)) {
      const seconds = Number(text);
      return seconds > 0 ? seconds * 1e3 : void 0;
    }
    const at = Date.parse(text);
    if (Number.isFinite(at)) {
      const delta = at - Date.now();
      return delta > 0 ? delta : void 0;
    }
    return void 0;
  } catch {
    return void 0;
  }
}
/** 把请求结果里的限流窗口透给上层（只有真的拿到 retry-after 才带）。 */

function retryFields(result) {
  const waitMs = result?.retryAfterMs;
  return typeof waitMs === "number" && waitMs > 0 ? { retryAfterMs: waitMs, rateLimited: true } : {};
}
/** 把毫秒等成长度说法：「2 小时 52 分」「37 分钟」「12 秒」。 */

function formatWaitClause(ms) {
  const totalSeconds = Math.max(1, Math.ceil(Number(ms) / 1e3));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分`;
}

function redactBaizhiText(text) {
  return text.replace(/\b(Bearer|Basic|Digest)[:\s=]+[A-Za-z0-9._~+/=-]+/gi, "$1 ***").replace(/(?:baizhi_session|sl-session)\s*[=:：＝]\s*[^;,\s]+/gi, "cookie=***").replace(/((?:x-)?api[-_]?key|secret[-_]?key|client[-_]?secret|session(?:[-_]?(?:id|cookie|key|token))?|access[-_]?token|refresh[-_]?token|authorization|password|passwd|cookie|token|secret|sid)["']?\s*[=:：＝]\s*["']?[^"'}\s]+/gi, "$1=***").replace(/\bsk-[A-Za-z0-9._-]{8,}/g, "sk-***");
}

var MAX_PUBLIC_REASON_CHARS = 200;

function publicClaimReason(raw) {
  if (raw === null || typeof raw !== "object")
    return;
  const record = raw;
  const inner = record.data !== null && typeof record.data === "object" && !Array.isArray(record.data) ? record.data : record;
  const outerCode = record.code;
  const envelopeOk = outerCode === 0 || outerCode === "0";
  const parts = [];
  for (const key of ["code", "error_code", "reason", "message", "msg", "detail"]) {
    const value = inner[key] ?? (envelopeOk ? undefined : record[key]);
    if (typeof value !== "string" && typeof value !== "number")
      continue;
    if (value === 0 || value === "0")
      continue;
    const text = String(value).trim();
    if (text.length === 0)
      continue;
    parts.push(`${key}=${text}`);
  }
  if (parts.length === 0)
    return;
  return redactBaizhiText(parts.join("；")).slice(0, MAX_PUBLIC_REASON_CHARS);
}

function claimConsoleHint(product) {
  return `请到官网 ${product.platformBaseUrl}/console/ 完成验证（如需图形验证）后刷新钱包`;
}

export {
  MONKEYCODE_SESSION_COOKIE_NAME,
  looksLikeCookieHeader,
  normalizeSessionCookie,
  normalizeCookie,
  cookieOf,
  BAIZHI_SESSION_COOKIE_NAME,
  BAIZHI_SL_SESSION_COOKIE_NAME,
  normalizeBaizhiCookie,
  cookieOf2,
  readNumber2,
  unwrapEnvelope,
  readNumber3,
  readBool,
  readArray,
  unwrapEnvelope2,
  retryAfterMsOf2,
  retryFields,
  formatWaitClause,
  redactBaizhiText,
  MAX_PUBLIC_REASON_CHARS,
  publicClaimReason,
  claimConsoleHint,
}
