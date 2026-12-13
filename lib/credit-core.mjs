/**
 * credit-core —— **所有渠道统一读取的唯一入口**。
 *
 * ## 这一层存在的意义
 *
 * 「别碎片化、所有渠道读同一份逻辑」的本质不是文件要少，而是
 * **同一件事不能散在多处各写一套**（判据曾有 4 套、冷却 4 套、采集 6 条路径）。
 * 本文件把内部各模块汇总成单一看板：调用方（`index.js`、channel-pack）
 * 只 `import * as CORE from './credit-core.mjs'`，不再直奔 `core/xxx.mjs`。
 * 改判据 / 加渠道 / 调超时，只动 `core/` 下那一个文件，全部渠道自动生效。
 *
 * ## 两种取法
 *
 * ```js
 * const { PATHS, TIME, ERR, COOL, POLICY } = CORE   // 子命名空间，读时看得出来源
 * const { RPC_TIMEOUT_MS, CHANNELS } = CORE         // 扁平，逐个具名
 * ```
 *
 * ## 为什么不合成一个 3000 行大文件
 *
 * 内部拆开是为了**失效隔离**：改采集不波及签到，单个模块加载失败时其余照跑、
 * 面板仍可显示错误。统一性靠**单入口**保证，不靠**单物理文件**——今天改
 * index.js 时出现过 `NO_ADAPTER`（整个适配器没挂上），就是大范围单文件改动
 * 一旦手滑就全线崩的活例子。
 *
 * @module local-credit-expiry/credit-core
 */

import * as POLICY_NS from './credit-policy.mjs'
import * as PATHS_NS from './core/paths.mjs'
import * as TIME_NS from './core/time.mjs'
import * as CONST_NS from './core/constants.mjs'
import * as ERR_NS from './core/errors.mjs'
import * as CH_NS from './core/channels.mjs'
import * as COOL_NS from './core/cooling.mjs'
import * as BAL_NS from './core/balance.mjs'
import * as COL_NS from './core/collector.mjs'
import * as CHECK_NS from './core/checkin.mjs'

/** 子命名空间：调用方按域取用（`CORE.ERR.classify(...)`）。 */
export const POLICY = POLICY_NS
export const PATHS = PATHS_NS
export const TIME = TIME_NS
export const CONSTANTS = CONST_NS
export const ERR = ERR_NS
export const CH = CH_NS
export const COOL = COOL_NS
export const BAL = BAL_NS
export const COL = COL_NS
export const CHECK = CHECK_NS

/** 扁平导出：需要单个具名时直接取（`const { CHANNELS } = CORE`）。 */
export * from './credit-policy.mjs'
export * from './core/paths.mjs'
export * from './core/time.mjs'
export * from './core/constants.mjs'
export * from './core/errors.mjs'
export * from './core/channels.mjs'
export * from './core/cooling.mjs'
export * from './core/balance.mjs'
export * from './core/collector.mjs'
export * from './core/checkin.mjs'
