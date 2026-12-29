/**
 * MonkeyCode 国内站的余额与签到。
 *
 * 协议逻辑（接口路径、字段名、challenge -> PoW -> checkin 三步）**逐字保留**；
 * 唯一改动是传输层：bundle 原先走它自带的代理栈（getChannelFetcher），现在
 * 改成 deps.fetchImpl ?? globalThis.fetch。插件注入自己的 request 之后，
 * 这两家才真正受统一防风控管辖：同域名串行 + 2.5 秒间隔 + 抖动、
 * 403/429 冷却落盘、账号级限额（5 分钟 30 次 / 日 600）。
 *
 * 注意：签到只认**网页登录态 cookie**（monkeycode_ai_session）；API Key 能推理
 * 但签不了到，没有 cookie 时直接返回「未配置会话」，不去打上游。
 *
 * @module local-credit-expiry/mkbz/monkeycode
 */

import {
  cookieOf,
  readNumber2,
  retryAfterMsOf2,
  retryFields,
  unwrapEnvelope,
} from './protocol.mjs'
import { readCapChallenge, readCapToken, solveChallengeYielding } from './pow.mjs'

var MONKEYCODE = {
  id: "monkeycode",
  displayName: "MonkeyCode",
  gatewayBaseUrl: "https://proxy.monkeycode-ai.com/v1",
  gatewayMessagesPath: "/messages",
  platformBaseUrl: "https://monkeycode-ai.com",
  walletPath: "/api/v1/users/wallet",
  subscriptionPath: "/api/v1/users/subscription",
  profilePath: "/api/v1/users/status",
  checkinPath: "/api/v1/users/wallet/checkin",
  transactionPath: "/api/v1/users/wallet/transaction",
  captchaChallengePath: "/api/v1/public/captcha/challenge",
  captchaRedeemPath: "/api/v1/public/captcha/redeem",
  apiKeysPath: "/api/v1/users/ohmyagent/api-keys",
  anthropicVersion: "2023-06-01",
  defaultCredentialRef: "MONKEYCODE_ACCESS_TOKEN",
  catalogTimeoutMs: 1e4
};

/**
 * **MonkeyCode 国际站**（monkeycodeintl）—— 与国内站逐字符同构的独立部署
 *（同一个程序的两套数据面，目录端点 405 行为一致），只差 host 与凭据 ref。
 * 直连可达（proxy.monkeycode-ai.net 不需要代理 —— 它是海外托管的 API 域名，
 * 不是墙外服务；上游 PROXY_SUPPORTED_CHANNELS 收录它但那是给可选出口用的）。
 */
var MONKEYCODE_INTL = {
  id: "monkeycodeintl",
  displayName: "MonkeyCode·国际",
  gatewayBaseUrl: "https://proxy.monkeycode-ai.net/v1",
  gatewayMessagesPath: "/messages",
  platformBaseUrl: "https://monkeycode-ai.net",
  walletPath: "/api/v1/users/wallet",
  subscriptionPath: "/api/v1/users/subscription",
  profilePath: "/api/v1/users/status",
  checkinPath: "/api/v1/users/wallet/checkin",
  transactionPath: "/api/v1/users/wallet/transaction",
  captchaChallengePath: "/api/v1/public/captcha/challenge",
  captchaRedeemPath: "/api/v1/public/captcha/redeem",
  apiKeysPath: "/api/v1/users/ohmyagent/api-keys",
  anthropicVersion: "2023-06-01",
  defaultCredentialRef: "MONKEYCODEINTL_ACCESS_TOKEN",
  catalogTimeoutMs: 1e4
};

var MONKEYCODE_MAX_CONTEXT = 1048576;

var MONKEYCODE_MAX_OUTPUT_TOKENS = 128000;

var MONKEYCODE_GATEWAY_MODELS = [
  { id: "monkeycode-basic/deepseek-flash", name: "DeepSeek Flash（basic 额度）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "monkeycode-basic/deepseek-v4-flash", name: "DeepSeek V4 Flash（basic 额度）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "monkeycode-pro/deepseek-flash", name: "DeepSeek Flash（pro 额度）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "monkeycode-pro/deepseek-v4-pro", name: "DeepSeek V4 Pro（pro 额度）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "monkeycode-ultra/deepseek-v4-pro", name: "DeepSeek V4 Pro（ultra 额度）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "deepseek-flash", name: "DeepSeek Flash（按积分计费）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash（按积分计费）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro（按积分计费）", contextWindow: MONKEYCODE_MAX_CONTEXT, maxTokens: MONKEYCODE_MAX_OUTPUT_TOKENS },
  { id: "glm-5", name: "GLM-5（按积分计费）" }
];

function monkeycodeFallbackModels() {
  return MONKEYCODE_GATEWAY_MODELS;
}

var MONKEYCODE_PLAN_DAILY_LIMIT = {
  basic: 1e7,
  pro: 1e8,
  ultra: 300000000
};

// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/chromium-session.js

var PLAN_LABELS = Object.freeze({
  basic: "Basic",
  pro: "Pro",
  ultra: "Ultra"
});

function platformHeaders(cookie, product) {
  return {
    cookie,
    accept: "application/json",
    referer: `${product.platformBaseUrl}/`,
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  };
}

function describeFailure(status, text) {
  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 200);
  const suffix = excerpt.length === 0 ? "" : `：${excerpt}`;
  if (status === 401 || status === 403) {
    return `网页登录态未生效（HTTP ${status}）—— 平台接口只认已登录的会话，` + "请确认浏览器窗口里已经完成登录";
  }
  return `平台接口返回 HTTP ${status}${suffix}`;
}

async function platformRequest(cookie, url, init, product, deps) {
  const fetcher = deps.fetchImpl ?? globalThis.fetch;
  const headers = platformHeaders(cookie, product);
  if (init.body !== undefined)
    headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetcher(url, {
      method: init.method,
      headers,
      ...init.body === undefined ? {} : { body: JSON.stringify(init.body) },
      signal: AbortSignal.timeout(product.catalogTimeoutMs)
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 0, error: `平台接口请求失败：${reason}` };
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const retryAfterMs = retryAfterMsOf2(response);
    return {
      ok: false,
      status: response.status,
      error: describeFailure(response.status, text),
      ...retryAfterMs === void 0 ? {} : { retryAfterMs }
    };
  }
  if (text.trim().length === 0) {
    return { ok: true, data: undefined };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      status: response.status,
      error: `平台接口返回了非 JSON 响应（HTTP 200，可能是会话失效被重定向到登录页）：` + `${text.replace(/\s+/g, " ").trim().slice(0, 120)}`
    };
  }
}

async function fetchMonkeycodeWallet(credential, product = MONKEYCODE, deps = {}) {
  const cookie = cookieOf(credential);
  if (cookie === undefined) {
    return {
      ok: false,
      error: "未配置会话（session_cookie）—— 余额 / 额度 / 签到接口只认网页登录态，" + "请用「浏览器登录」添加账号；已建的账号可点卡片上的「改 Key」补填 session cookie" + "（只填 API Key 的账号能发消息但查不到余额）"
    };
  }
  const result = await platformRequest(cookie, `${product.platformBaseUrl}${product.walletPath}`, { method: "GET" }, product, deps);
  if (!result.ok)
    return { ok: false, error: result.error };
  const unwrapped = unwrapEnvelope(result.data);
  if (!unwrapped.ok)
    return { ok: false, error: unwrapped.error };
  const raw = unwrapped.value;
  const milli = readNumber2(raw.balance);
  if (milli === undefined) {
    return { ok: false, error: "钱包报文里没有 balance 字段（上游形态可能已变）" };
  }
  const dailyTokenBalance = readNumber2(raw.daily_token_balance);
  const dailyTokenLimit = readNumber2(raw.daily_token_limit);
  return {
    ok: true,
    wallet: {
      balance: Math.round(milli) / 1000,
      ...dailyTokenBalance === undefined ? {} : { dailyTokenBalance },
      ...dailyTokenLimit === undefined ? {} : { dailyTokenLimit }
    }
  };
}

async function fetchMonkeycodePlan(credential, product = MONKEYCODE, deps = {}) {
  const cookie = cookieOf(credential);
  if (cookie === undefined)
    return;
  const result = await platformRequest(cookie, `${product.platformBaseUrl}${product.subscriptionPath}`, { method: "GET" }, product, deps);
  if (!result.ok) {
    deps.warn?.(`[monkeycode] 订阅档位读取失败：${result.error}`);
    return;
  }
  const unwrapped = unwrapEnvelope(result.data);
  if (!unwrapped.ok) {
    deps.warn?.(`[monkeycode] 订阅档位读取失败：${unwrapped.error}`);
    return;
  }
  const raw = unwrapped.value;
  const plan = typeof raw.plan === "string" ? raw.plan.trim().toLowerCase() : "";
  if (plan === "basic" || plan === "pro" || plan === "ultra")
    return plan;
  deps.warn?.(`[monkeycode] 订阅档位是未知值 "${String(raw.plan)}"（只认 basic/pro/ultra）`);
  return;
}

function buildMonkeycodeBalance(wallet, plan) {
  const packages = [
    {
      name: "积分余额",
      unit: "credit",
      remaining: wallet.balance,
      total: wallet.balance,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "长期有效（平台未提供到期日）"
    }
  ];
  const limit = wallet.dailyTokenLimit;
  const remaining = wallet.dailyTokenBalance;
  if (limit !== undefined && remaining !== undefined) {
    packages.push({
      name: "每日额度",
      unit: "token",
      remaining,
      total: limit,
      used: Math.max(0, limit - remaining),
      active: true,
      cycleStartTime: "",
      cycleEndTime: "",
      expiredTime: "",
      expiryNote: "每日刷新（平台未提供具体时刻）"
    });
  }
  return {
    total: wallet.balance,
    packages,
    expiredTotal: 0
  };
}

function planTierExtra(plan, wallet) {
  if (plan === undefined)
    return;
  const limit = wallet.dailyTokenLimit ?? MONKEYCODE_PLAN_DAILY_LIMIT[plan];
  return {
    accountTier: {
      label: PLAN_LABELS[plan],
      title: `MonkeyCode ${PLAN_LABELS[plan]}（每日额度上限 ${limit.toLocaleString("en-US")} 计费 token）`
    }
  };
}

async function fetchMonkeycodeBalanceDetailed(credential, product = MONKEYCODE, deps = {}) {
  const wallet = await fetchMonkeycodeWallet(credential, product, deps);
  if (!wallet.ok)
    return { balance: null, error: wallet.error };
  const plan = await fetchMonkeycodePlan(credential, product, deps);
  const extra = planTierExtra(plan, wallet.wallet);
  return {
    balance: buildMonkeycodeBalance(wallet.wallet, plan),
    ...extra === undefined ? {} : { extra }
  };
}

async function fetchMonkeycodeCheckinStatus(credential, product = MONKEYCODE, deps = {}) {
  const cookie = cookieOf(credential);
  if (cookie === undefined)
    return null;
  const result = await platformRequest(cookie, `${product.platformBaseUrl}${product.checkinPath}`, { method: "GET" }, product, deps);
  if (!result.ok) {
    deps.warn?.(`[monkeycode] 签到状态读取失败：${result.error}`);
    return null;
  }
  const unwrapped = unwrapEnvelope(result.data);
  if (!unwrapped.ok) {
    deps.warn?.(`[monkeycode] 签到状态读取失败：${unwrapped.error}`);
    return null;
  }
  const checkedIn = unwrapped.value.checked_in === true;
  return {
    active: true,
    todayCheckedIn: checkedIn,
    streakDays: 0,
    dailyCredit: 0,
    todayCredit: 0,
    isStreakDay: false,
    totalCredits: 0,
    checkinDates: [],
    activityName: "MonkeyCode 每日签到",
    themeName: "MonkeyCode",
    endTime: ""
  };
}

function readRewardedCredit(data) {
  if (data === null || typeof data !== "object")
    return;
  const record = data;
  for (const key of ["credit", "credits", "reward", "reward_credit", "amount", "points"]) {
    const value = readNumber2(record[key]);
    if (value !== undefined && value > 0)
      return value;
  }
  return;
}

async function claimMonkeycodeDailyCheckin(credential, product = MONKEYCODE, deps = {}) {
  const cookie = cookieOf(credential);
  if (cookie === undefined) {
    return {
      kind: "failed",
      code: -1,
      message: "未配置会话（session_cookie）—— 签到接口只认网页登录态，" + "请用「浏览器登录」添加账号；已建的账号可点卡片上的「改 Key」补填 session cookie"
    };
  }
  const base = product.platformBaseUrl;
  try {
    const status = await fetchMonkeycodeCheckinStatus(credential, product, deps);
    if (status !== null && status.todayCheckedIn) {
      return { kind: "already-claimed", message: "今天已经签到过了" };
    }
    const walletBefore = await fetchMonkeycodeWallet(credential, product, deps);
    const challengeResult = await platformRequest(cookie, `${base}${product.captchaChallengePath}`, { method: "POST", body: {} }, product, deps);
    if (!challengeResult.ok) {
      return { kind: "failed", code: challengeResult.status, message: `获取签到验证题失败：${challengeResult.error}` };
    }
    const challengeEnvelope = unwrapEnvelope(challengeResult.data);
    if (!challengeEnvelope.ok) {
      return { kind: "failed", code: -1, message: `获取签到验证题失败：${challengeEnvelope.error}` };
    }
    const challenge = readCapChallenge(challengeEnvelope.value);
    if ("error" in challenge) {
      return { kind: "failed", code: -1, message: challenge.error };
    }
    const solutions = await solveChallengeYielding(challenge.token, challenge.challenge);
    const redeemResult = await platformRequest(cookie, `${base}${product.captchaRedeemPath}`, { method: "POST", body: { token: challenge.token, solutions } }, product, deps);
    if (!redeemResult.ok) {
      return { kind: "failed", code: redeemResult.status, message: `提交签到验证答案失败：${redeemResult.error}` };
    }
    const redeemEnvelope = unwrapEnvelope(redeemResult.data);
    if (!redeemEnvelope.ok) {
      return { kind: "failed", code: -1, message: `提交签到验证答案失败：${redeemEnvelope.error}` };
    }
    const captchaToken = readCapToken(redeemEnvelope.value);
    if (captchaToken === undefined) {
      return {
        kind: "failed",
        code: -1,
        message: "签到验证没有通过（redeem 响应里没有 token）—— 可能是验证题已过期，请重试一次"
      };
    }
    const checkinResult = await platformRequest(cookie, `${base}${product.checkinPath}`, { method: "POST", body: { captcha_token: captchaToken } }, product, deps);
    if (!checkinResult.ok) {
      return {
        kind: "failed",
        code: checkinResult.status,
        message: `签到失败：${checkinResult.error}`,
        ...retryFields(checkinResult)
      };
    }
    const checkinEnvelope = unwrapEnvelope(checkinResult.data);
    const responseCredit = checkinEnvelope.ok ? readRewardedCredit(checkinEnvelope.value) : undefined;
    let measuredCredit;
    if (responseCredit === undefined && walletBefore.ok) {
      const walletAfter = await fetchMonkeycodeWallet(credential, product, deps);
      if (walletAfter.ok) {
        const delta = walletAfter.wallet.balance - walletBefore.wallet.balance;
        const normalized = Math.round(delta * 1000) / 1000;
        if (normalized > 0)
          measuredCredit = normalized;
      }
    }
    const credited = responseCredit ?? measuredCredit;
    if (credited !== undefined) {
      return {
        kind: "claimed",
        credit: credited,
        unit: "credit",
        streakDays: 0,
        isStreakDay: false
      };
    }
    return {
      kind: "claimed",
      credit: 0,
      streakDays: 0,
      isStreakDay: false,
      delayedMessage: "签到成功（上游不返回积分数量，请查看刷新后的余额）"
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kind: "failed", code: -1, message: `签到失败：${reason}` };
  }
}
// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/baizhi-product.js

export {
  MONKEYCODE,
  MONKEYCODE_INTL,
  MONKEYCODE_MAX_CONTEXT,
  MONKEYCODE_MAX_OUTPUT_TOKENS,
  MONKEYCODE_GATEWAY_MODELS,
  monkeycodeFallbackModels,
  MONKEYCODE_PLAN_DAILY_LIMIT,
  PLAN_LABELS,
  platformHeaders,
  describeFailure,
  platformRequest,
  fetchMonkeycodeWallet,
  fetchMonkeycodePlan,
  buildMonkeycodeBalance,
  planTierExtra,
  fetchMonkeycodeBalanceDetailed,
  fetchMonkeycodeCheckinStatus,
  readRewardedCredit,
  claimMonkeycodeDailyCheckin,
}
