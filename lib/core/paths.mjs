/**
 * 全部落盘路径 —— **唯一来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，`index.js` 里散着 29 处 `join(HOME, 'channel-hub', 'xxx.json')`，
 * 分属 6 个目录（`channel-hub` / `model-pool` / `channel-pack` / `jet-hub` /
 * `dsh-go` / `.credentials.yaml`）。改路径要搜 29 处，漏一处就是「文件写到别处、
 * 读永远读不到」的静默故障。
 *
 * ## 目录语义
 *
 * - `channel-hub/`     本插件自有的状态（快照、签到、冷却、限额）
 * - `model-pool/`      魔桥（meoo / lingxi / scnet）的账号与凭据
 * - `channel-pack/`    渠道池（10 家 + 外部渠道）的状态
 * - `jet-hub/`          旧版账号登记表（**只读**，Jet Hub 停用后仍被用作 id↔凭据映射）
 *
 * @module local-credit-expiry/core/paths
 */

import { join } from 'node:path'
import { homedir } from 'node:os'

/** DSH_HOME，缺省 ~/.dsh。 */
export const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')

/** 本插件目录（写 run.log 用）。 */
export const PLUGIN_DIR = join(HOME, 'dsh-go', 'plugins', 'local-credit-expiry')

// ── 用户凭据 ──────────────────────────────────────────────
/** 引擎唯一凭据文件（**只读**：写入归凭据插件，这里绝不写）。 */
export const CREDENTIALS_FILE = join(HOME, '.credentials.yaml')

// ── channel-hub：本插件自有状态 ──────────────────────────
const HUB = join(HOME, 'channel-hub')
export const HUB_DIR = HUB
/** 积分快照（面板重启后立即显示，不等首轮采集）。 */
export const SNAPSHOT_FILE = join(HUB, 'credit-snapshot.json')
/** 账号级采集限额计数。 */
export const ACCOUNT_LIMITS_FILE = join(HUB, 'account-limits.json')
/** 本地渠道（mkbz）的消耗顺序。 */
export const ACCOUNT_ORDER_FILE = join(HUB, 'account-order.json')
/** 后端自动签到的重试计数（按天）。 */
export const BACKEND_RETRY_FILE = join(HUB, 'backend-retry.json')
/**
 * 本插件自己的签到结果（与 `checkin-history.json` 分工不同：
 * 那份是面板展示的历史，这份是「今天这三个本地渠道签没签」的判据）。
 */
export const HUB_LOCAL_CHECKIN_FILE = join(HUB, 'local-checkin.json')
/** 签到领取历史（面板「签到详情」读它）。 */
export const CHECKIN_HISTORY_FILE = join(HUB, 'checkin-history.json')
/** 后端签到同步去重键。 */
export const CHECKIN_SYNC_FILE = join(HUB, 'checkin-sync.json')
/** 域名级冷却（403/429）。 */
export const HOST_COOLDOWN_FILE = join(HUB, 'host-cooldown.json')
/** 本地渠道（mkbz）的签到限流冷却。 */
export const MKBZ_COOLDOWN_FILE = join(HUB, 'mkbz-cooldown.json')
/** 本地渠道的账号登记表（**只读**，Jet Hub 建的）。 */
export const MKBZ_STATE_FILE = join(HUB, 'mkbz-state.json')
/** 本机容器里见过的会话（去重用）。 */
export const SHELL_SEEN_FILE = join(HUB, 'shell-seen.json')
/** meoo 已用过的 token（防重复续期）。 */
export const MEOO_GRANTS_FILE = join(HUB, 'meoo-grants.json')

// ── model-pool：魔桥三家的账号 ───────────────────────────
const POOL = join(HOME, 'model-pool')
export const MODEL_POOL_DIR = POOL
export const MEOO_ACCOUNTS_FILE = join(POOL, 'meoo.json')
export const LINGXI_ACCOUNTS_FILE = join(POOL, 'lingxi.json')
export const MEOO_USED_FILE = join(POOL, '.meoo-used.json')
/** scnet 等按 provider 分文件。 */
export const poolFile = (provider) => join(POOL, `${provider}.json`)

// ── channel-pack：渠道池状态 ─────────────────────────────
const PACK = join(HOME, 'channel-pack')
export const CHANNEL_PACK_DIR = PACK
/** 渠道池账号表（含 enabled / modelRateLimits / expiresAt）。 */
export const PACK_STATE_FILE = join(PACK, 'state.json')
/** 自动签到开关与最近结果。 */
export const PACK_AUTO_CHECKIN_FILE = join(PACK, 'auto-checkin.json')
/** 「锁定永久积分」开关表。 */
export const PACK_PERMANENT_LOCKS_FILE = join(PACK, 'permanent-locks.json')

// ── qwenwork：千问办公的账号文件 ────────────────────────
/** 千问办公国内版。 */
export const QWENWORK_CN_FILE = join(HOME, 'qwenwork-desktop.json')
/** 千问办公国际版。 */
export const QWENWORK_INTL_FILE = join(HOME, 'qwenwork-global.json')

// ── jet-hub：旧版登记表（只读） ──────────────────────────
/** 旧账号登记表：仅用来拿 accountId ↔ credentialRef 的对应关系。 */
export const JET_HUB_STATE_FILE = join(HOME, 'jet-hub', 'state.json')

// ── 日志 ─────────────────────────────────────────────────
/** 插件诊断日志（超 64 KB 自动截半）。 */
export const RUN_LOG_FILE = join(PLUGIN_DIR, 'run.log')