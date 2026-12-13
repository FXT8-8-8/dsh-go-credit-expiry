/**
 * Cap PoW 验证题解算（MonkeyCode / 百智云 签到必需）。
 *
 * ⚠️ **算法逐字保留**：本文件的函数体由脚本从 credits-bundle 机械切出，
 * 未做任何人工改写（连括号和换行都保持原样）。上游按 sha256(salt+n) 的十六进制
 * 前缀匹配 target，salt/target 由 token+序号经 FNV-1a 派生的 PRNG 生成——
 * 任何偏差都会让签到验证不通过，而失败表现为「签到失败」而非异常，极难定位。
 *
 * solveChallengeYielding 每题之间让出一次事件循环：手机 CPU 弱，一次签到可能
 * 累计数百万次 sha256，不让出会把引擎主线程占死（整个 App 卡住几十秒）。
 *
 * @module local-credit-expiry/mkbz/pow
 */

import { createHash } from 'node:crypto'

var MAX_POW_ATTEMPTS_PER_QUESTION = 20000000;

var MAX_POW_ATTEMPTS_TOTAL = 5000000;

function fnv1a32(data) {
  let hash = 2166136261;
  for (let index = 0;index < data.length; index += 1) {
    hash ^= data.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function prng(seed, length) {
  let state = fnv1a32(seed);
  let out = "";
  while (out.length < length) {
    state = (state ^ state << 13 >>> 0) >>> 0;
    state = (state ^ state >>> 17) >>> 0;
    state = (state ^ state << 5 >>> 0) >>> 0;
    out += state.toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
}

function solveOne(salt, target, budget) {
  for (let n = 0;n < MAX_POW_ATTEMPTS_PER_QUESTION; n += 1) {
    budget.remaining -= 1;
    if (budget.remaining < 0) {
      throw new Error(`签到验证题累计求解超过 ${MAX_POW_ATTEMPTS_TOTAL} 次（target=${target}，` + "上游可能提高了难度）—— 已放弃本次签到，请稍后重试");
    }
    const digest = createHash("sha256").update(salt + String(n)).digest("hex");
    if (digest.startsWith(target))
      return n;
  }
  throw new Error(`签到验证题求解超过 ${MAX_POW_ATTEMPTS_PER_QUESTION} 次仍未命中（target=${target}，` + "上游可能提高了难度）—— 已放弃本次签到，请稍后重试");
}

function solveChallenge(token, challenge, budget = { remaining: MAX_POW_ATTEMPTS_TOTAL }) {
  const solutions = [];
  for (let index = 0;index < challenge.count; index += 1) {
    const ordinal = index + 1;
    const target = prng(`${token}${ordinal}d`, challenge.targetLength);
    const salt = prng(`${token}${ordinal}`, challenge.saltLength);
    solutions.push(solveOne(salt, target, budget));
  }
  return solutions;
}

async function solveChallengeYielding(token, challenge, budget = { remaining: MAX_POW_ATTEMPTS_TOTAL }) {
  const solutions = [];
  for (let index = 0;index < challenge.count; index += 1) {
    const ordinal = index + 1;
    const target = prng(`${token}${ordinal}d`, challenge.targetLength);
    const salt = prng(`${token}${ordinal}`, challenge.saltLength);
    solutions.push(solveOne(salt, target, budget));
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
  return solutions;
}

function readNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readCapChallenge(data) {
  if (data === null || typeof data !== "object") {
    return { error: "签到验证题报文不是对象（上游形态可能已变）" };
  }
  const raw = data;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (token.length === 0)
    return { error: "签到验证题报文里没有 token（上游形态可能已变）" };
  const challenge = raw.challenge;
  if (challenge === null || typeof challenge !== "object") {
    return { error: "签到验证题报文里没有 challenge（上游形态可能已变）" };
  }
  const { c, s, d } = challenge;
  const count = readNumber(c);
  const saltLength = readNumber(s);
  const targetLength = readNumber(d);
  if (count === undefined || saltLength === undefined || targetLength === undefined) {
    return { error: "签到验证题的 c/s/d 字段缺失或不是数字（上游形态可能已变）" };
  }
  if (count < 1 || count > 500 || saltLength < 1 || saltLength > 256 || targetLength < 1 || targetLength > 16) {
    return { error: `签到验证题参数超出合理范围（c=${count}, s=${saltLength}, d=${targetLength}）` };
  }
  return { token, challenge: { count: Math.floor(count), saltLength: Math.floor(saltLength), targetLength: Math.floor(targetLength) } };
}

function readCapToken(data) {
  if (data === null || typeof data !== "object")
    return;
  const raw = data;
  if (raw.success === false)
    return;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  return token.length === 0 ? undefined : token;
}

// ⚠️ 此处原有两条 `@deepseek-ai/dsh-credentials` 的 import（bundle 打包时把上游
// 模块的 import 语句一并带了进来），本文件从未使用 credentialRef —— 属死代码。
// 删掉它，`lib/index.js → local-mkbz.mjs → mkbz/pow.mjs` 这条**静态**链就不再
// 依赖引擎私有包：postinstall 软链没跑成（如 `npm i --ignore-scripts`、或引擎装在
// 非标准路径）时，余额采集 / 签到 / 面板仍可正常加载，只有推理侧
// （llm-bundle.mjs 动态 import）降级。实测：删前 import 直接
// `Cannot find package '@deepseek-ai/dsh-credentials'`，整个插件起不来。

// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/jet-hub-store.js
// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/network-config.js
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { join } from "node:path";

// ../root/.dsh/profiles/web/node_modules/dsh-providers-hub/lib/proxy-mask.js

export {
  MAX_POW_ATTEMPTS_PER_QUESTION,
  MAX_POW_ATTEMPTS_TOTAL,
  fnv1a32,
  prng,
  solveOne,
  solveChallenge,
  solveChallengeYielding,
  readNumber,
  readCapChallenge,
  readCapToken,
}
