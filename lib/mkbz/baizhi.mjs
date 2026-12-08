/**
 * 百智云的余额与签到。
 *
 * 协议逻辑逐字保留；传输层与 monkeycode 一样改为注入 deps.fetchImpl，
 * 接入插件的统一节流与限额。
 *
 * 两个已知的上游限制（不是本模块的问题）：
 *   1. 领每日积分时上游可能追加**图形滑块验证**，插件无法自动通过 ->
 *      返回 actionRequired: true 并提示去官网手动完成。
 *   2. 429 会带 retry-after（实测 10317 秒 = 2 小时 52 分）。必须按它冷却：
 *      固定 10 分钟的话，冷却一过立刻重打又被顶回，每次都可能重置窗口。
 *
 * @module local-credit-expiry/mkbz/baizhi
 */

import {
  claimConsoleHint,
  cookieOf2,
  formatWaitClause,
  publicClaimReason,
  readArray,
  readBool,
  readNumber3,
  redactBaizhiText,
  retryAfterMsOf2,
  retryFields,
  unwrapEnvelope2,
} from './protocol.mjs'
import { readCapChallenge, readCapToken, solveChallengeYielding } from './pow.mjs'

var BAIZHI = {
  id: "baizhi",
  displayName: "百智云",
  baseUrl: "https://ai-models.app.baizhi.cloud/api/anthropic",
  messagesPath: "/v1/messages",
  modelsPath: "/v1/models",
  anthropicVersion: "2023-06-01",
  catalogTimeoutMs: 1e4,
  defaultCredentialRef: "BAIZHI_ACCESS_TOKEN",
  platformBaseUrl: "https://baizhi.cloud",
  walletBalancePath: "/api/v1/user/wallet/balance",
  walletUsagePath: "/api/v1/user/wallet/app-credit-usage",
  profilePath: "/api/v1/user/profile",
  dailyTemporaryCreditPath: "/api/v1/user/wallet/daily-temporary-credit",
  captchaChallengePath: "/api/v1/public/captcha/challenge",
  captchaRedeemPath: "/api/v1/public/captcha/redeem",
  consoleBaseUrl: "https://ai-models.app.baizhi.cloud",
  consoleApiKeysPath: "/api/console/api-keys"
};

var BAIZHI_MAX_CONTEXT = 1048576;

var BAIZHI_MAX_OUTPUT_TOKENS = 1e5;

var BAIZHI_QWEN_MAX_OUTPUT_TOKENS = 65536;

var BAIZHI_QWEN_FLASH_MAX_OUTPUT_TOKENS = 32768;

var BAIZHI_KNOWN_CAPABILITIES = [
  { id: "deepseek-v4-pro", contextWindow: BAIZHI_MAX_CONTEXT, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "deepseek-v4-flash", contextWindow: BAIZHI_MAX_CONTEXT, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  {
    id: "deepseek-v4-flash-vision-exp",
    contextWindow: BAIZHI_MAX_CONTEXT,
    supportsImage: true,
    maxTokens: BAIZHI_MAX_OUTPUT_TOKENS
  },
  { id: "deepseek-flash", contextWindow: BAIZHI_MAX_CONTEXT, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "minimax-m2.7", supportsImage: true, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "minimax-m2.5", maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "minimax-m3.1-flash", maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "glm-5.1", supportsImage: true, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "glm-5", maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "glm-4.7", maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "kimi-k2.6", supportsImage: true, maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "kimi-k2.5", maxTokens: BAIZHI_MAX_OUTPUT_TOKENS },
  { id: "qwen3.6-plus", maxTokens: BAIZHI_QWEN_MAX_OUTPUT_TOKENS },
  { id: "qwen3.5-plus", supportsImage: true, maxTokens: BAIZHI_QWEN_MAX_OUTPUT_TOKENS },
  { id: "qwen3.5-flash", maxTokens: BAIZHI_QWEN_MAX_OUTPUT_TOKENS },
  { id: "qwen-flash", maxTokens: BAIZHI_QWEN_FLASH_MAX_OUTPUT_TOKENS }
];

var BAIZHI_FALLBACK_MODELS = BAIZHI_KNOWN_CAPABILITIES.map((capability) => ({
  id: capability.id,
  name: capability.id,
  ...capability.contextWindow === undefined ? {} : { contextWindow: capability.contextWindow },
  ...capability.supportsImage === undefined ? {} : { supportsImage: capability.supportsImage },
  ...capability.maxTokens === undefined ? {} : { maxTokens: capability.maxTokens }
}));

var BAIZHI_DAILY_CREDIT_TOTAL = 100;

function platformHeaders2(cookie, product) {
  return {
    cookie,
    accept: "application/json",
    referer: `${product.platformBaseUrl}/console/`,
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  };
}
/**
 * 读 `retry-after` 响应头（秒数或 HTTP 日期两种形态），返回还需等待的毫秒数。
 *
 * 实测（2026-12-06）百智云领积分 429 时会带 `retry-after: 10317`，
 * 而插件原先只按固定 10 分钟冷却 —— 冷却结束后立刻重打，又被顶回 429，
 * 每次都可能把上游的窗口重置。按上游给的秒数冷却才是正确节奏。
 */

function describeFailure2(status, body) {
  if (status === 401 || status === 403) {
    return `网页登录态未生效（HTTP ${status}）—— 控制台接口只认已登录的会话，` + "请重新用「浏览器登录」进入百智云并完成登录";
  }
  if (status === 429)
    return "请求过于频繁（HTTP 429），请稍后再试";
  const text = redactBaizhiText(body).trim().slice(0, 160);
  return text.length > 0 ? `HTTP ${status}：${text}` : `HTTP ${status}`;
}

async function platformRequest2(path, cookie, product, deps, init = {}) {
  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = init.timeoutMs ?? 1e4;
  try {
    const response = await doFetch(`${init.baseUrl ?? product.platformBaseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...platformHeaders2(cookie, product),
        ...init.body === undefined ? {} : { "content-type": "application/json" }
      },
      ...init.body === undefined ? {} : { body: init.body },
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await response.text();
    if (!response.ok) {
      const retryAfterMs = retryAfterMsOf2(response);
      return {
        ok: false,
        status: response.status,
        error: describeFailure2(response.status, text),
        ...retryAfterMs === void 0 ? {} : { retryAfterMs }
      };
    }
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return { ok: false, status: response.status, error: "上游返回的不是合法 JSON" };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 0, error: `请求失败：${message}` };
  }
}

async function fetchBaizhiWallet(credential, product = BAIZHI, deps = {}) {
  const cookie = cookieOf2(credential);
  if (cookie === undefined) {
    return {
      ok: false,
      error: "未配置会话（session_cookie）—— 请用「浏览器登录」添加账号，" + "只填 API Key 的账号能发消息但查不到积分"
    };
  }
  const result = await platformRequest2(product.walletBalancePath, cookie, product, deps);
  if (!result.ok)
    return { ok: false, error: result.error };
  const data = unwrapEnvelope2(result.data);
  const record = data !== null && typeof data === "object" ? data : undefined;
  const availableCents = readNumber3(record, "available_credit_cents");
  if (availableCents === undefined) {
    return { ok: false, error: "上游未下发积分余额（响应里没有 available_credit_cents）" };
  }
  const toCredit = (cents) => cents === undefined ? 0 : cents / 100;
  const billingMode = typeof record?.billing_mode === "string" ? record.billing_mode : undefined;
  const creditLimit = readNumber3(record, "credit_limit_cents");
  return {
    ok: true,
    wallet: {
      ...readNumber3(record, "user_id") === undefined ? {} : { userId: readNumber3(record, "user_id") },
      available: toCredit(availableCents),
      temporary: toCredit(readNumber3(record, "temporary_credit_cents")),
      permanent: toCredit(readNumber3(record, "permanent_credit_cents")),
      frozen: toCredit(readNumber3(record, "frozen_credit_cents")),
      dailyClaimed: readBool(record, "daily_temporary_credit_claimed") === true,
      ...billingMode === undefined ? {} : { billingMode },
      ...creditLimit === undefined ? {} : { creditLimit: toCredit(creditLimit) }
    }
  };
}

async function fetchBaizhiUsage(credential, period = "month", product = BAIZHI, deps = {}) {
  const cookie = cookieOf2(credential);
  if (cookie === undefined)
    return { ok: false, error: "未配置会话（session_cookie）" };
  const result = await platformRequest2(`${product.walletUsagePath}?period=${period}`, cookie, product, deps);
  if (!result.ok)
    return { ok: false, error: result.error };
  const data = unwrapEnvelope2(result.data);
  const record = data !== null && typeof data === "object" ? data : undefined;
  const items = readArray(record, "items").map((item) => ({
    period: typeof item.period === "string" ? item.period : "",
    appId: readNumber3(item, "app_id") ?? 0,
    callCount: readNumber3(item, "call_count") ?? 0,
    credit: readNumber3(item, "credit") ?? 0,
    creditRatio: readNumber3(item, "credit_ratio") ?? 0
  }));
  const now = new Date;
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const todayItems = items.filter((item) => item.period === today);
  const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
  return {
    ok: true,
    usage: {
      items,
      todayCredit: sum(todayItems, "credit"),
      todayCalls: sum(todayItems, "callCount"),
      monthCredit: sum(items, "credit"),
      monthCalls: sum(items, "callCount")
    }
  };
}

function buildBaizhiBalance(wallet, usage) {
  const dailyTotal = Math.max(BAIZHI_DAILY_CREDIT_TOTAL, wallet.temporary);
  const dailyUsed = Math.round((dailyTotal - wallet.temporary) * 100) / 100;
  const dailyPending = wallet.dailyClaimed === false && wallet.temporary === 0;
  const dailyUnknown = wallet.dailyClaimed === undefined && wallet.temporary === 0;
  const dailyExcess = wallet.temporary > BAIZHI_DAILY_CREDIT_TOTAL;
  const creditLimit = wallet.creditLimit ?? 0;
  const postpaid = wallet.billingMode === "postpaid";
  const hasCreditLimit = creditLimit > 0;
  const overLimit = postpaid && hasCreditLimit && wallet.available > creditLimit;
  const packages = [];
  if (postpaid) {
    packages.push({
      name: "授信额度",
      unit: "credit",
      remaining: wallet.available,
      total: hasCreditLimit ? Math.max(creditLimit, wallet.available) : wallet.available,
      totalKnown: hasCreditLimit && !overLimit && wallet.available >= 0,
      used: hasCreditLimit ? Math.min(creditLimit, Math.max(0, Math.round((creditLimit - wallet.available) * 100) / 100)) : 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "授信额度（平台未提供到期日）"
    });
  } else {
    packages.push({
      name: "每日积分",
      unit: "credit",
      remaining: wallet.temporary,
      total: dailyTotal,
      totalKnown: !dailyPending && !dailyExcess && !dailyUnknown,
      used: dailyPending || dailyExcess || dailyUnknown ? 0 : dailyUsed,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: dailyPending ? "今日尚未领取（每日 +100）" : dailyExcess ? "今日发放额超过固定值（上游补发/累计，总额不可知）" : dailyUnknown ? "今日领取状态未知（平台未下发标记）" : "每日 00:00（UTC+8）过期"
    });
    packages.push({
      name: "充值积分",
      unit: "credit",
      remaining: wallet.permanent,
      total: wallet.permanent,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "长期有效（平台未提供到期日）"
    });
  }
  if (wallet.frozen > 0) {
    packages.push({
      name: "冻结积分",
      unit: "credit",
      remaining: 0,
      total: wallet.frozen,
      used: wallet.frozen,
      active: false,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: ""
    });
  }
  return {
    total: wallet.available,
    packages,
    expiredTotal: 0,
    ...usage !== undefined && usage.monthCredit > 0 ? { usage: { label: "本月消耗", amount: usage.monthCredit, unit: "credit" } } : {}
  };
}

async function fetchBaizhiBalanceDetailed(credential, product = BAIZHI, deps = {}) {
  const wallet = await fetchBaizhiWallet(credential, product, deps);
  if (!wallet.ok)
    return { balance: null, error: wallet.error };
  const usage = await fetchBaizhiUsage(credential, "month", product, deps);
  if (!usage.ok)
    deps.warn?.(`百智云用量读取失败：${usage.error}`);
  return { balance: buildBaizhiBalance(wallet.wallet, usage.ok ? usage.usage : undefined) };
}

function readClaimedCredit(data) {
  if (data === null || typeof data !== "object")
    return;
  const record = data;
  const cents = readNumber3(record, "amount_credit_cents");
  if (cents === undefined || cents <= 0)
    return;
  return cents / 100;
}

async function claimBaizhiDailyCheckin(credential, product = BAIZHI, deps = {}) {
  const cookie = cookieOf2(credential);
  if (cookie === undefined) {
    return {
      kind: "failed",
      code: -1,
      message: "未配置会话（session_cookie）—— 签到接口只认网页登录态，" + "请用「浏览器登录」添加账号；已建的账号可点卡片上的「登录」补填 session cookie"
    };
  }
  try {
    const before = await fetchBaizhiWallet(credential, product, deps);
    if (before.ok && before.wallet.dailyClaimed) {
      return { kind: "already-claimed", message: "今天已经领取过每日积分" };
    }
    if (!before.ok)
      deps.warn?.(`百智云签到预检失败（继续尝试领取）：${before.error}`);
    const challengeResult = await platformRequest2(product.captchaChallengePath, cookie, product, deps, { method: "POST", body: "{}" });
    if (!challengeResult.ok) {
      return { kind: "failed", code: challengeResult.status, message: `获取签到验证题失败：${challengeResult.error}`, ...retryFields(challengeResult) };
    }
    const challenge = readCapChallenge(unwrapEnvelope2(challengeResult.data));
    if ("error" in challenge) {
      return { kind: "failed", code: -1, message: challenge.error };
    }
    const solutions = await solveChallengeYielding(challenge.token, challenge.challenge);
    const redeemResult = await platformRequest2(product.captchaRedeemPath, cookie, product, deps, { method: "POST", body: JSON.stringify({ token: challenge.token, solutions }) });
    if (!redeemResult.ok) {
      return { kind: "failed", code: redeemResult.status, message: `提交签到验证答案失败：${redeemResult.error}`, ...retryFields(redeemResult) };
    }
    const captchaToken = readCapToken(unwrapEnvelope2(redeemResult.data));
    if (captchaToken === undefined) {
      return {
        kind: "failed",
        code: -1,
        message: "签到验证没有通过（redeem 响应里没有 token）—— 可能是验证题已过期，请重试一次"
      };
    }
    const claimResult = await platformRequest2(product.dailyTemporaryCreditPath, cookie, product, deps, { method: "POST", body: JSON.stringify({ captcha_token: captchaToken }) });
    if (!claimResult.ok) {
      const waitMs = claimResult.retryAfterMs;
      const waitHint = waitMs === void 0 ? "" : `（上游要求约 ${formatWaitClause(waitMs)}后重试）`;
      return {
        kind: "failed",
        code: claimResult.status,
        message: `领取每日积分失败：${claimResult.error}${waitHint}`,
        ...retryFields(claimResult)
      };
    }
    const claimData = unwrapEnvelope2(claimResult.data);
    const record = claimData !== null && typeof claimData === "object" ? claimData : undefined;
    const claimed = readBool(record, "claimed");
    if (claimed === false) {
      // 实测（2026-12-06）：PoW 验证题插件能自动解，但上游在领积分那一步
      // 又要求一道滑块拼图验证码（captcha_required=true + master/thumb_image），
      // 插件无法自动过 —— 这才是 claimed=false 的真正原因。先判这个，
      // 避免每次都白等 1.5 秒再去复核钱包。
      const needCaptcha = readBool(record, "captcha_required") === true
        || (record?.captcha !== undefined && record?.captcha !== null);
      if (needCaptcha) {
        return {
          kind: "failed",
          code: -1,
          actionRequired: true,
          message: `每日积分需要图形滑块验证（自动签到无法完成）—— 请在官网 ${product.platformBaseUrl}/console/ 登录该账号，手动完成每日领取的滑块验证`
        };
      }
      // 没有滑块验证时，钱包可能有一过性延迟：等 1.5 秒再复核，
      // 避免把已到账的积分误判成失败。
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const after = await fetchBaizhiWallet(credential, product, deps);
      if (after.ok && after.wallet.dailyClaimed) {
        return { kind: "already-claimed", message: "今天已经领取过每日积分" };
      }
      const reason = publicClaimReason(claimResult.data);
      const reasonText = reason === undefined ? "原因未知" : reason;
      const hint = claimConsoleHint(product);
      if (!after.ok) {
        return {
          kind: "failed",
          code: -1,
          message: `领取结果无法确认（复核钱包失败：${after.error}）—— 上游回执：${reasonText}；${hint}`
        };
      }
      return {
        kind: "failed",
        code: -1,
        message: `领取接口返回 claimed=false，但钱包仍显示未领取 —— 上游未发放（${reasonText}）；${hint}`
      };
    }
    if (claimed === undefined) {
      return { kind: "failed", code: -1, message: "每日积分领取响应里没有 claimed 字段（上游形态可能已变）" };
    }
    const credit = readClaimedCredit(claimData);
    if (credit !== undefined) {
      return { kind: "claimed", credit, unit: "credit", streakDays: 0, isStreakDay: false };
    }
    return {
      kind: "claimed",
      credit: 0,
      streakDays: 0,
      isStreakDay: false,
      delayedMessage: "领取成功（上游不返回积分数量，请查看刷新后的余额）"
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: "failed", code: -1, message: `签到失败：${reason}` };
  }
}

export {
  BAIZHI,
  BAIZHI_MAX_CONTEXT,
  BAIZHI_MAX_OUTPUT_TOKENS,
  BAIZHI_QWEN_MAX_OUTPUT_TOKENS,
  BAIZHI_QWEN_FLASH_MAX_OUTPUT_TOKENS,
  BAIZHI_KNOWN_CAPABILITIES,
  BAIZHI_FALLBACK_MODELS,
  BAIZHI_DAILY_CREDIT_TOTAL,
  platformHeaders2,
  describeFailure2,
  platformRequest2,
  fetchBaizhiWallet,
  fetchBaizhiUsage,
  buildBaizhiBalance,
  fetchBaizhiBalanceDetailed,
  readClaimedCredit,
  claimBaizhiDailyCheckin,
}
