// 积分过期提醒 + 渠道池登录状态 + 一键签到。
// 到期提醒：读出各渠道积分包的到期日，在输入框上方长条里提示最近要作废的那一笔。
// 签到：面板里一键触发 channel-pack 的 credits.claimAll（复用引擎现有签到实现）。
// 只读为主：唯一的外部写入是 meoo 的 access token 续期回写与用户主动点「签到」。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import * as POLICY from './credit-policy.mjs'
import * as PATHS from './core/paths.mjs'
import * as TIME from './core/time.mjs'
import * as ERR from './core/errors.mjs'
import * as CH from './core/channels.mjs'
import * as COOL from './core/cooling.mjs'

/**
 * 【唯一名单来源】全部渠道元信息来自 `core/channels.mjs`。
 *
 * 这里只做本地别名，**不允许**再各写一份名单：此前 `COLLECT_GROUP`、
 * `GROUP_SOURCES`、`PROVIDER_LABEL`、`PROVIDER_SHORT`、`PROVIDER_ICON`、
 * `CARD_ORDER`、`CHECKIN_PROVIDERS`、`LOGIN_OPTIONS` 八份名单分散在
 * index.js 各处，加一个渠道要改 5~6 处，漏一处就是「卡片有、签到没有」
 * 这类半残状态。现在全部从一张表生成，加渠道只改 channels.mjs。
 */
const { COLLECT_GROUP, GROUP_SOURCES, PROVIDER_LABEL, PROVIDER_SHORT, PROVIDER_ICON, CARD_ORDER, CHECKIN_PROVIDERS, LOGIN_OPTIONS } = CH
import {
  PANEL_REFRESH_MS, TICK_MS, STRIP_TTL_MS, PANEL_OPEN_TTL_MS, FULL_ROTATE_MS, PANEL_NOTICE_MS,
  RPC_TIMEOUT_MS, RPC_LONG_TIMEOUT_MS, RPC_CHECKIN_TIMEOUT_MS,
  MODEL_CACHE_TTL_MS, MODEL_RETRY_TTL_MS,
  HOST_COOLDOWN_MS, HOST_MIN_GAP_MS, HOST_JITTER_MS,
  MKBZ_COOLDOWN_FALLBACK_MS, MKBZ_COOLDOWN_SLACK_MS,
  SWITCH_THROTTLE_MS, REFRESH_THROTTLE_MS,
  CHECKIN_WATCHDOG_MS, CHECKIN_AFTER_MIDNIGHT_MS, CHECKIN_MAX_RETRY_PER_DAY, CHECKIN_FRESH_MS,
  LOGIN_POLL_MS, LOGIN_WINDOW_MS, OAUTH_PAGE_TTL_MS,
  ACCOUNT_LIMIT, SNAPSHOT_CACHE_MAX_AGE_MS, PERMANENT_EXP_MS,
  MEOO_TOKEN_COOLDOWN_MS, MEOO_CACHE_TTL_MS,
} from './core/constants.mjs'
import * as MKBZ from './local-mkbz.mjs'
import * as LIVE from './live-cookies.mjs'
import { clearMkbzRateLimit as clearMkbzRateLimitFn, mkbzRateLimitUntilAny as mkbzRateLimitUntilAnyFn } from './local-mkbz-pool.mjs'
/** 命名空间包一层，方便读代码时看出这是「限流水位线」域的操作。 */
const POOL = { clearMkbzRateLimit: clearMkbzRateLimitFn, rateLimitUntilAny: mkbzRateLimitUntilAnyFn }
import * as GW from './local-gw.mjs'

export const name = 'local-credit-expiry'

const __dirname = dirname(fileURLToPath(import.meta.url))
/** DSH_HOME：唯一来源是 core/paths.mjs，这里只是本地别名。 */
const HOME = PATHS.HOME

/**
 * **原子的「覆盖整个 JSON 文件」写入**（2026-12-09 统一）。
 *
 * 直接 `writeFileSync(目标, ...)` 的风险很具体：写盘中途进程被 kill（本机重启
 * 极频繁，一天十次），目标文件就停在被截断的**半截 JSON** 上，下次读解析失败。
 * 后果按读侧有没有容错分两类：
 *   · 有容错（冷却表、签到记录）：当空表，最多丢一轮状态；
 *   · 无容错（`lingxi.json` 之类凭据相邻文件）：整条渠道读不到数据。
 *
 * `tmp` + `rename` 是 POSIX 原子操作：要么是新内容，要么还是旧内容，
 * 不存在「半个文件」。所有写 JSON 数据文件的地方都应走这里。
 *
 * ⚠️ 同目录的 tmp 才能保证 rename 不跨文件系统（跨 fs 的 rename 会抛 EXDEV）。
 * ⚠️ 不在这里做 mkdir：调用方各自的目录语义不同（有的 mode 0o600），
 *    保持既有 `mkdirSync(dirname(...))` 不动，本函数只负责最后一步。
 *
 * @param path 目标文件绝对路径
 * @param text 完整内容
 */
function writeFileAtomic(path, text) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

// 余额刷新：面板打开 20 秒一次、长条 30 秒一次。改快后签到/消费的积分能及时反映。
/**
 * 采集分层（0.6.2）。
 *
 * 0.6.1 之前两个定时器都是「每 20/30 秒全量重采」：19 个账号按同域名 2.5 秒
 * 串行要 25 秒左右，等于几乎一直在打上游——耗电、发热，还容易被风控。
 * 现在按「谁真的需要新鲜数据」分层：
 *   - 状态条：10 分钟内复用快照，只推缓存，不碰上游
 *   - 面板：打开时快照 3 分钟内不重采；展开某个渠道就只采该渠道
 *   - 没展开渠道时每 30 分钟做一次全量轮转，兜住「其它渠道变了自己不知道」
 *   - 手动「刷新」永远全量
 */
/** 采集分组：provider → 采集组（同组共用一个采集函数）。 */
/** 每个采集组覆盖的 provider 名单（部分采集时据此保留其它组的旧数据）。 */
const PACK_PROVIDERS = GROUP_SOURCES['channel-pack']
const WARN_DAYS = 7
/** 积分页只列这么久内要过期的（超出不显示）。 */
const WINDOW_DAYS = 30
const BAD_DAYS = 3
/**
 * 每组余额采集的并发上限。
 *
 * ⚠️ 必须放在**模块级**：原先它写在 `collectChannelPack` 内部，`collectMkbz`
 * 里也用了同一个名字 —— 函数作用域不通，运行时直接
 * `ReferenceError: MAX_PARALLEL_PROVIDERS is not defined`。
 * 现场表现是「MonkeyCode / 百智云 永远没有积分」，而报错被采集组吞成一行
 * 「采集组 mkbz 失败」，看不出是代码错（这条诊断是后来补的才暴露出来）。
 */
const MAX_PARALLEL_PROVIDERS = 8
/**
 * 渠道池后端自适应：本机可能跑老 channel-pack（端点 /api/channel-pack、账号池
 * ~/.dsh/channel-pack），也可能跑新一代 dsh-providers-hub（端点 /api/jet-hub、
 * 账号池 ~/.dsh/jet-hub）。面板的「显示账号」与「删除账号」必须命中同一个池，
 * 否则显示读一套、删除发另一套 → 点了删不掉（本机现场即如此）。用宿主
 * connection.fetchRoutes 探测当前在跑哪个后端，端点与账号池目录随之一起切换。
 */
let PACK_BACKEND = null
function detectPackBackend() {
  try {
    const conn = connectionService()
    const has = (p) => typeof conn?.fetchRoutes?.get?.(p)?.fetch === 'function'
    if (has('/api/channel-pack')) PACK_BACKEND = 'channel-pack'
    else if (has('/api/jet-hub')) PACK_BACKEND = 'jet-hub'
  } catch { /* connection 未就绪：沿用上一次判定，下次再探 */ }
  return PACK_BACKEND
}
/**
 * 渠道池的账号池目录。
 *
 * ⚠️ 固定为 `~/.dsh/channel-pack`（插件自己的目录），**不再跟着后端切到
 * `~/.dsh/jet-hub`**：那是在往 Jet Hub 的目录里读写别人产生的文件 ——
 * 插件不依赖那个插件，就不该依赖它的数据目录。Jet Hub 在不在装都一样。
 *
 * 路由仍自适应（PACK_BACKEND）：谁提供了 `/api/channel-pack` 就调谁，
 * 但账号池数据一律在本插件自己的目录里，保证「显示账号」与「删除账号」
 * 命中同一份池（曾经因为读一套删另一套导致「点了删不掉」）。
 */
const CHANNEL_PACK_DIR = () => PATHS.CHANNEL_PACK_DIR

/** 插件全局引擎 ctx（apply 时保存，供 RPC 调用）。 */
let PLUGIN_CTX = null

/** 快照落盘缓存：引擎重启后长条立即有内容，不用等首轮全量采集（约 20~30 秒）。 */
const SNAPSHOT_CACHE_FILE = () => PATHS.SNAPSHOT_FILE
const SNAPSHOT_CACHE_SCHEMA = 'dsh-channel-hub/credit-snapshot/v1'
/** 缓存最长可用年龄：超过就不用，避免重启后先闪一屏隔夜旧账。 */

/**
 * 读回上次落盘的快照（同步、小文件，模块加载即完成）。
 *
 * 只做「显示缓存」这一件事：采集仍按原节奏在后台跑，采完覆盖。
 * 过期积分包（expiresAt 已过去）在这里就滤掉，不让长条报一笔早就作废的账。
 */
function restoreSnapshotCache() {
  try {
    const doc = JSON.parse(readFileSync(SNAPSHOT_CACHE_FILE(), 'utf8'))
    if (doc?.schema !== SNAPSHOT_CACHE_SCHEMA) return null
    const at = Number(doc.at) || 0
    if (at <= 0 || Date.now() - at > SNAPSHOT_CACHE_MAX_AGE_MS) return null
    const now = Date.now()
    const grants = (Array.isArray(doc.grants) ? doc.grants : []).filter((g) =>
      g && typeof g.source === 'string' && Number.isFinite(Number(g.amount)) && Number(g.amount) > 0
      && (Number(g.expiresAt) === 0 || Number(g.expiresAt) > now))
    return {
      at,
      fullAt: Number(doc.fullAt) || 0,
      grants,
      failed: Array.isArray(doc.failed) ? doc.failed : [],
    }
  } catch {
    // 文件不存在 / 半截 JSON / 权限问题都按「没有缓存」处理
    return null
  }
}

/** 采集成功后把快照落盘（原子写）；失败路径不写，免得旧数据配新时间。 */
function persistSnapshotCache() {
  try {
    mkdirSync(PATHS.HUB_DIR, { recursive: true })
    writeFileAtomic(SNAPSHOT_CACHE_FILE(), JSON.stringify({
      schema: SNAPSHOT_CACHE_SCHEMA,
      at: snapshot.at,
      fullAt: snapshot.fullAt,
      grants: snapshot.grants,
      failed: snapshot.failed,
    }))
  } catch {
    // 缓存只是启动提速用，写失败不影响采集与显示
  }
}

/** 最近一次采集结果，供 strip 的定时 tick 复用。启动时先用上次落盘的缓存顶上。 */
let snapshot = restoreSnapshotCache() ?? { at: 0, fullAt: 0, grants: [], failed: [] }
let inflight = null
/** 在途采集的范围（null = 全量）；手动全量撞上部分采集时据此补一次全量。 */
let inflightScope = null
/** 在途采集是不是用户动作（force）：force 请求撞上后台采集时要补一次。 */
let inflightForce = false
/**
 * 在途期间排队的补采，合并成一次。
 * 连续点「刷新」不会排队出 N 次全量，只会补一次；期间任一请求带 force，
 * 合并后的那次补采就按 force 执行（否则用户点了刷新却拿到被限额拦过的数据）。
 */
let pendingRefresh = null
/** 面板当前标签页：'credit'（积分）或 'channel'（渠道）。 */
let activeTab = 'credit'
/** 渠道页当前展开的渠道（模型接入式的分组展开）。 */
let activeProvider = null
/** 展开块里选中的账号（删除/查看用），点账号行切换。 */
let activeAccount = null
/** 删除二次确认：10 秒内连点两次才真删。 */
let deleteArm = null
/** 面板内提示条（替代底部 toast：toast 会被面板弹框挡住）。 */
let panelNotice = { text: '', at: 0, tone: 'info' }
/** 提示条的自动清除定时器：到点清空并重绘，避免提示常驻。 */
let panelNoticeTimer = null
/** 提示条展示时长：够看清结果，又不至于一直占着页面。 */
/** 面板里直接展示的登录二维码（data URL）；空串表示不显示。 */
let panelQr = { src: '', provider: '', at: 0 }
/**
 * 短信登录流程状态（目前只有讯飞 Loomy 支持）。
 * stage: '' 未开始 · 'phone' 等手机号 · 'code' 已发码等验证码
 */
let smsFlow = { provider: '', accountId: '', phone: '', stage: '', at: 0 }
/** 当前展开模型清单的渠道（null = 都不展开）。 */
let activeModels = null
/** 「签到详情」块是否展开（收起时只显示汇总一行）。 */
let checkinDetailOpen = false
/** 模型清单缓存：provider → [{id,name,enabled}]，展开时拉一次。 */
const modelsCache = new Map()
/** 模型清单下次允许拉取的时刻：provider → ms。防止面板 20 秒轮询每轮都打一次清单。 */
const modelsCacheAt = new Map()
/** 自动签到开关的本地即时状态（null=以文件为准），点按后立刻反映到视图图标。 */
let autoCheckinOn = null
/** 每账号最近一次签到结果：accountId -> { label, at, day }。 */
const checkinByAccount = new Map()
/**
 * 本地直连渠道（MonkeyCode / 百智云）的上游限流冷却表：provider → { until, at, source }。
 *
 * ## 为什么必须按上游给的窗口冷却（2026-12-06 实测）
 *
 * 百智云领积分 429 时响应头带 `retry-after: 10317`（≈2 小时 52 分），
 * 而旧实现只固定冷却 10 分钟 —— 冷却一过立刻重打，又被顶回 429，
 * 每撞一次都可能把上游窗口重新计。所以：
 *   1. 有 retry-after 就照它冷却（再留 60 秒余量）；
 *   2. 没有才退回 10 分钟；
 *   3. 冷却**落盘**（`channel-hub/mkbz-cooldown.json`）：插件随引擎重启后仍遵守，
 *      否则重启一次就忘了限流、马上又去打一轮。
 */
const MKBZ_COOLDOWN_FILE = () => PATHS.MKBZ_COOLDOWN_FILE
/** 没拿到 retry-after 时的保守冷却时长。 */
/** 拿到 retry-after 时额外留的余量（上游窗口常有秒级抖动）。 */
/**
 * 每次都读盘，不做进程内缓存。
 *
 * 缓存过一版，代价是「插件进程里的旧快照」会把外部改动挡掉：手动写一条冷却、
 * 或另一个插件实例写了同一条，进程内缓存仍报「没限流」就又开始撞墙。
 * 文件只有几百字节、调用点在签到与面板渲染（20 秒一次），读盘成本可忽略。
 */
/**
 * 【统一冷却】mkbz 渠道级冷却的读写，全部委托给 `core/cooling.mjs`。
 *
 * 原先这里是**一套独立实现**（readMkbzCooldown / writeMkbzCooldown 各自读盘写盘），
 * 与 host-cooldown、mkbz-ratelimits 各自为政。现在：
 *   · 键 = `provider:<provider>`
 *   · 读写走 COOL 的内存表 + 去抖落盘
 *   · 启动时 COOL 会迁移旧文件（见 cooling.mjs 的 migrateOldCoolingFiles）
 *
 * ⚠️ 保留旧函数名与返回形状，调用点（`mkbzCooldown(provider)`、`setMkbzCooldown(...)`）
 * 一律不动 —— 改动只发生在「数据存哪」，不改变调用方的语义。
 */
function readMkbzCooldown() {
  const out = new Map()
  const snap = COOL.snapshot()
  for (const [key, rec] of Object.entries(snap)) {
    if (key.startsWith('provider:')) {
      const provider = key.slice('provider:'.length)
      out.set(provider, { until: Number(rec.until), at: Number(rec.at), source: rec.why })
    }
  }
  return out
}
function writeMkbzCooldown(table) {
  // 旧文件路径：把传入的 provider 表写回统一表，避免出现「新表空、旧文件有」的分裂
  for (const [provider, rec] of table) {
    COOL.markCoolingUntil(`provider:${provider}`, Number(rec.until), rec.source ?? '')
  }
}
/** 当前生效的冷却记录；已过期返回 null。 */
function mkbzCooldown(provider) {
  const until = COOL.coolingUntil(`provider:${provider}`)
  if (until === 0) return null
  return { until, at: Date.now(), source: '' }
}
function setMkbzCooldown(provider, waitMs, source) {
  COOL.markCooling(`provider:${provider}`, waitMs, source ?? '')
}
/** 限流截止时刻转成 UTC+8 的「HH:MM」，提示里给人看的时间要和上游一致。 */
function cooldownClock(ms) {
  const shifted = new Date(ms + 8 * 3600_000)
  const hh = String(shifted.getUTCHours()).padStart(2, '0')
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}
/** 毫秒 → 「2 小时 52 分」/「37 分钟」/「12 秒」。 */
function waitClause(ms) {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const totalMinutes = Math.ceil(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes} 分钟`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分`
}
/**
 * MonkeyCode / 百智云的账号登记表：`~/.dsh/jet-hub/state.json`。
 *
 * ⚠️ 这里是**只读一个静态文件**，不是调用 Jet Hub 插件的 RPC —— 这两家的账号
 * 历史上由它建号并登记在该文件的 `accounts[]` 里，而面板自己的
 * `channel-pack/state.json` 没有它们。要「不依赖那个插件」，只需继续读这张表
 * 拿到 accountId ↔ credentialRef 的对应关系，余额与签到全部本地直连。
 * 那个插件停用后文件仍在，账号照常显示与签到。
 */
/**
 * MonkeyCode / 百智云的账号登记表。
 *
 * ⚠️ 路径已从 `~/.dsh/jet-hub/state.json`（Jet Hub 的目录）迁到插件自己的
 * `~/.dsh/channel-hub/mkbz-state.json`：插件不依赖那个插件，就不该往它的目录里写。
 * 迁移由 MKBZ.resolveMkbzStateFile 负责：新路径没有就回落旧路径读一次并搬过来，
 * 老用户升级后账号与模型开关记录不丢。
 */
const MKBZ_POOL_STATE_NEW = PATHS.MKBZ_STATE_FILE
/** 旧路径（只读回落用）：Jet Hub 时代的登记表。 */
const MKBZ_POOL_STATE_LEGACY = PATHS.JET_HUB_STATE_FILE
/**
 * 实际使用的登记表路径。
 *
 * 惰性解析：第一次用到时才决定走新路径还是回落旧路径（并顺手迁移）。
 * 之所以做成函数而不是常量 —— 迁移要在「确定要用的时候」做，
 * 免得插件还没用到就先动用户的文件。
 */
let mkbzPoolStateFile = null
function mkbzPoolState() {
  if (mkbzPoolStateFile === null) {
    mkbzPoolStateFile = MKBZ.resolveMkbzStateFile(MKBZ_POOL_STATE_NEW, MKBZ_POOL_STATE_LEGACY)
    diag(`mkbz 账号登记表：${mkbzPoolStateFile}`)
  }
  return mkbzPoolStateFile
}

/**
 * 从 credentialRef 反推 (provider, accountId)。
 *
 * 命名规则与 Jet Hub 建号时逐字一致（`baizhiSlotNamesOf` / monkeycode 的
 * `slotNamesOf`）：`<PREFIX>_ACCOUNT_<KEY尾8大写>` ⇒ id = `<provider>-<尾8小写>`。
 * 对不住这块规则，账号行就会显示成「未知渠道」或者干脆消失。
 */
/** 凭据键 → (provider, accountId)：实现见 lib/local-mkbz.mjs 的 identityOfRef。 */
const mkbzIdentityOfRef = MKBZ.identityOfRef

/**
 * 读这三家的账号 —— **以凭据为准，不读 Jet Hub 的账号池文件**。
 *
 * ## 为什么改成读凭据
 *
 * 原先读 `jet-hub/state.json`，实测踩坑：Jet Hub 在跑时它的账号池是**内存态**，
 * 巡逻续期（`refresh-journal` 里每几十秒一条 `trigger: patrol`）会把整份池子
 * 写回磁盘，于是**手工加进文件的账号 5 分钟内被冲掉**（15:10 写入，15:21 就没了）。
 * 那条路走不通。
 *
 * 而凭据文件（`.credentials.yaml`）是**唯一权威**：引擎的凭据插件维护它，
 * Jet Hub 只读不整份覆盖。所以「有哪些号」由凭据里的 `*_ACCOUNT_*` 键决定，
 * 账号池文件最多只用来补 nickname / enabled 这些展示属性。
 *
 * ⇒ 这也正是「不依赖 Jet Hub」的彻底实现：加号只需写凭据一条键，
 *    Jet Hub 在不在跑、下次巡逻写什么，都不影响面板与签到。
 */
function readMkbzPoolAccounts() {
  const creds = readCredentials()
  /** 池文件只作展示属性来源（昵称、启用状态），缺了也不影响账号存在。 */
  let poolMeta = {}
  try {
    const doc = JSON.parse(readFileSync(mkbzPoolState(), 'utf8'))
    for (const a of Array.isArray(doc.accounts) ? doc.accounts : []) {
      const ref = String(a?.credentialRef ?? '')
      if (ref !== '') poolMeta[ref] = a
    }
  } catch { /* 池文件读不到就用凭据里的昵称 */ }
  return MKBZ.LOCAL_MKBZ_PROVIDERS.flatMap((p) => MKBZ.accountsFromCredentials(creds, p, poolMeta))
}

/** credentialRef → accountId 的对应表，只含这三家。 */
function mkbzRefMap() {
  const map = {}
  for (const a of readMkbzPoolAccounts()) {
    const ref = String(a?.credentialRef ?? '')
    const id = String(a?.id ?? '')
    if (ref !== '' && id !== '') map[ref] = id
  }
  return map
}

/**
 * 凭据服务（`ctx.credentials`）：写凭据要用它自己的入口，不能直接改文件。
 *
 * ⚠️ 直接改 `.credentials.yaml` 会被**下一次别的渠道续期**覆盖回去
 * （凭据插件持有内存态，回写时整份重写）。所以 set/unset 一律走这个服务。
 */
function credentialsService() {
  try {
    const ctx = PLUGIN_CTX
    return typeof ctx?.get === 'function' ? (ctx.get('credentials', false) ?? null) : null
  } catch {
    return null
  }
}

/**
 * 从 accountId 反推 credentialRef（删除账号那条路径只有 id）。
 *
 * 账号 id 形如 `monkeycode-c3bcce65` / `baizhi-91e1f031`，
 * 凭据键则是 `<PREFIX>_ACCOUNT_<KEY尾8大写>` —— 两者只能通过**凭据键列表**对上
 * （尾 8 位与键名里的那段一致），不能靠字符串拼。
 */
function credentialRefOfAccount(accountId) {
  const id = String(accountId ?? '')
  if (id === '') return ''
  /**
   * ⚠️ **正向生成比对**，不要反向猜尾段。
   *
   * 反查原先取 id 最后一段（`id.slice(lastIndexOf('-')+1)`）去匹配键名里的尾 8 位，
   * 但 Key 尾 8 位撞车时 Jet Hub 会给 id 和键**都**追加消歧段：
   *   id = `baizhi-aabbccdd-deadbeef`，键 = `BAIZHI_ACCOUNT_AABBCCDD_DEADBEEF`
   * 于是取到的尾段是 `DEADBEEF`，而键名非贪婪匹配出的尾 8 位是 `AABBCCDD` ——
   * 对不上，**这类号点「删除选中」会静默删不掉**（凭据键找不到，unset 不执行）。
   *
   * 正确做法：用与账号行**同一个** `identityOfRef` 正向算出每个键的 id，再比 id。
   * 两边同源，命名规则将来变了也只有一处要改。
   */
  for (const key of Object.keys(readCredentials())) {
    if (MKBZ.identityOfRef(key)?.id === id) return key
  }
  return ''
}

/**
 * 从 accountId 反推 provider（删除账号那条路径只有 id）。
 *
 * 账号 id 形如 `monkeycode-c3bcce65` / `baizhi-d93e3ed6`，前缀即 provider；
 * 登记表读得到时优先用表里的 provider 字段，读不到再按前缀猜。
 */
function providerOfAccount(accountId) {
  const id = String(accountId ?? '')
  const hit = readMkbzPoolAccounts().find((a) => String(a?.id ?? '') === id)
  if (hit !== undefined) return String(hit.provider ?? '')
  for (const p of MKBZ.LOCAL_MKBZ_PROVIDERS) {
    if (id.startsWith(`${p}-`)) return p
  }
  return ''
}

/**
 * 每账号真实登录态：accountId -> { state: 'ok'|'expired'|'unknown', at }。
 *
 * 由采集时接口返回的 401/403 判定（state.json 的 enabled 只反映本地开关，
 * 上游单方面吊销 token 时它还是 true——表现就是「明明显示已接入却取不到分」）。
 */
const authByAccount = new Map()
function markAuth(accountId, state) {
  if (accountId === '') return
  authByAccount.set(accountId, { state, at: Date.now() })
}
/** 已采集过账号明细的自动签到轮次（用 lastAt 标识，避免重复跑）。 */
let autoCheckinSeenAt = 0
/** 正在采集自动签到明细（防重入）。 */
let autoDetailInflight = false
/** 「全部领取」进行中（防连点重复跑）。 */
let checkinAllInflight = false
/**
 * 等待用户选择「微信 / 浏览器」的渠道。
 *
 * ⚠️ 为什么要有这个状态：handler 的**返回值只能**是 insert / toast / copy / link
 * 四种效果（契约见 dsh-go-plugin 技能），塞 `options` 进去会被静默丢弃 ——
 * 现场表现就是「点添加账号只出一条提示、选择框根本没弹」。要弹选项只能放进
 * **视图树**，所以这里存一笔状态，刷新后由 buildData 渲染成可点的行。
 */
let mkbzChoice = { provider: '', at: 0 }
/**
 * 本地三家（MonkeyCode / 百智云）最近一次自动补跑的日期。
 *
 * 进程内用 mkbzAutoDay 快速去重，重启后回落到 local-checkin.json 的 day：
 * 以前只有内存变量，引擎每重启一次就把同一天的三家再签一轮
 * （2026-12-08 实测 18:52、18:58 各跑了一轮，用户反馈「打开就自动签到」）。
 */
let mkbzAutoDay = ''
function mkbzLocalDay() {
  if (mkbzAutoDay !== '') return mkbzAutoDay
  const doc = readLocalCheckin()
  return doc === null ? '' : String(doc.day ?? '')
}
function mkbzLocalDaySet(day) { mkbzAutoDay = day }
/** 面板当前 emit（登录轮询完成后即时刷新用）。 */
let panelEmit = null
let panelLocale = 'zh'
/** 进行中的登录流程（模型接入式两段：拿链接 → login.poll 轮询回填）。 */
let loginFlow = null

/** 登录流程提示文字。带 provider 参数时只返回该渠道的提示（其它渠道的不掺进来）。 */
function loginNoticeText(provider = null) {
  if (!loginFlow) return ''
  if (provider !== null && loginFlow.provider !== provider) return ''
  // **只有用户真的在「添加账号」时才允许出现授权提示**（2026-12-07 用户要求）。
  // 旧逻辑只要 loginFlow 存在就显示，于是展开渠道后台预热、或上次登录残留，
  // 都会让面板顶栏和渠道行一直挂着「等待浏览器授权」。
  if (loginFlow.adding !== true) return ''
  const who = PROVIDER_LABEL[loginFlow.provider] ?? loginFlow.provider
  if (!loginFlow.done) return `${who}：等待浏览器授权，完成即自动回填…`
  // 已结束的登录流程不能永久挂在渠道副标题上：只保留 15 秒，过期即不再显示。
  if (Date.now() - (loginFlow.doneAt ?? loginFlow.startedAt) > 15_000) return ''
  if (loginFlow.error) return `${who}：登录失败（${loginFlow.error}）`
  return `${who}：登录成功，账号已回填`
}

/**
 * 往面板内写一条提示。
 *
 * 底部 toast 会被面板自己的弹框盖住，所以操作结果统一显示在面板里。
 * @param {string} text 提示文字，空串表示清除
 * @param {'info'|'good'|'warn'|'bad'} tone 语气
 * @param {string|null} [provider] 归属渠道。给了就只在该渠道块下面显示，
 *   别的渠道块不显示这条（展开 A 渠道时不会看到 B 渠道的提示）。
 *   不给 = 全局提示（全部领取、自动签到开关这类跨渠道操作）。
 */
function note(text, tone = 'info', provider = null) {
  const at = Date.now()
  panelNotice = { text: String(text ?? ''), at, tone, provider: provider ?? null }
  // ⚠️ 到点必须自己清掉并重绘：面板只在有动作时才 emit 数据，
  // 没有这个定时器，提示会一直挂在页面上直到用户下一次操作
  // （现场：「已删除 xxx」操作完很久还在）。
  if (panelNoticeTimer !== null) {
    clearTimeout(panelNoticeTimer)
    panelNoticeTimer = null
  }
  if (panelNotice.text === '') return
  panelNoticeTimer = setTimeout(() => {
    panelNoticeTimer = null
    if (panelNotice.at !== at) return // 已被更新的提示替换，交给新的定时器
    panelNotice = { text: '', at: 0, tone: 'info', provider: null }
    refreshPanel()
  }, PANEL_NOTICE_MS)
  panelNoticeTimer.unref?.()
}

/**
 * 操作提示行。
 * 用 list 行而不是 callout —— callout 在文本为空时也会画一个空框，
 * 用户看到的就是列表底部那个只有图标的空蓝条。
 * @param {'global'|'channel'} scope
 *   global = 只放全局提示（全部领取、自动签到开关这类跨渠道操作），永远显示在顶部；
 *   channel = 只放归属该渠道的提示，显示在该渠道块下面。
 * @param {string|null} [provider] scope='channel' 时的归属渠道。
 */
function buildNotices(scope, provider = null) {
  const rows = []
  if (panelNotice.text !== '' && Date.now() - panelNotice.at < PANEL_NOTICE_MS) {
    const owned = panelNotice.provider === null || panelNotice.provider === provider
    const want = scope === 'global' ? panelNotice.provider === null : owned
    if (want) rows.push({ title: panelNotice.text, icon: 'info', tone: panelNotice.tone })
  }
  if (scope === 'channel') {
    // 本地直连渠道（MonkeyCode / 百智云）限流中：不用等用户点签到才告诉他，
    // 展开渠道就显示「HH:MM 后再试」——否则用户会反复点、把上游窗口越拖越长。
    if (provider !== null && MKBZ.isLocalMkbzProvider(provider)) {
      const cool = mkbzCooldown(provider)
      if (cool !== null) {
        rows.push({
          title: `${PROVIDER_LABEL[provider] ?? provider} 上游限流中，${cooldownClock(cool.until)} 后再试（约 ${waitClause(cool.until - Date.now())}）`,
          icon: 'alarm',
          tone: 'warn',
        })
      }
    }
    const loginNotice = loginNoticeText(provider)
    if (loginNotice !== '') rows.push({ title: loginNotice, icon: 'info' })
  }
  return rows
}

/**
 * 某个渠道自己那条操作提示（60 秒内有效），没有就返回 null。
 * 渠道没展开时用它做卡片行的短标记，避免提示「切走就看不见」。
 */
function pendingNotice(provider) {
  if (panelNotice.text === '' || Date.now() - panelNotice.at >= PANEL_NOTICE_MS) return null
  if (panelNotice.provider !== provider) return null
  return panelNotice.text
}

function refreshPanel() {
  try { panelEmit?.(buildData(panelLocale)) } catch { /* 面板已关 */ }
}

/** 3 秒一次轮询 login.poll，10 分钟窗口（与模型接入一致）。 */
function startLoginPolling(provider, accountId) {
  const who = PROVIDER_LABEL[provider] ?? provider
  if (loginFlow?.timer) clearInterval(loginFlow.timer)
  // adding: 只有用户主动点「添加账号」才会走到这里，据此允许显示授权提示。
  loginFlow = { provider, accountId, startedAt: Date.now(), done: false, error: '', adding: true }
  const timer = setInterval(async () => {
    if (loginFlow?.accountId !== accountId) { clearInterval(timer); return }
    if (Date.now() - loginFlow.startedAt > 10 * 60_000) {
      loginFlow = { ...loginFlow, done: true, doneAt: Date.now(), error: '超时', timer: null }
      clearInterval(timer)
      // 超时后再发一次 poll：pack 侧发现占位超龄且无凭证会删掉，不留空壳
      void callChannelPack('login.poll', { accountId, provider }, 8000).catch(() => {})
      refreshPanel()
      return
    }
    const r = await callChannelPack('login.poll', { accountId, provider }, 8000)
    const v = r?.ok === true ? r.value : null
    if (v?.done === true) {
      loginFlow = {
        ...loginFlow,
        done: true,
        doneAt: Date.now(),
        error: v.success === false ? String(v.error ?? '未知原因').slice(0, 40) : '',
        timer: null,
      }
      clearInterval(timer)
      // 登录成功后：先自动续签 token，再延迟采余额
      // token 刷新需要时间，立刻采会 403 标记为 expired
      void (async () => {
        // 先尝试自动续签
        try {
          const r = await callChannelPack('account.refresh', { accountId: loginFlow.accountId }, 30_000)
          diag(`回填后自动续签 ${provider}/${loginFlow.accountId}: ${r?.ok === true ? '成功' : '失败'}`)
        } catch (error) {
          diag(`回填后自动续签 ${provider}/${loginFlow.accountId} 失败: ${String(error?.message ?? error).slice(0, 80)}`)
        }
        // 延迟 10 秒采余额（给 token 生效时间）
        setTimeout(() => {
          void (async () => {
            try {
              const r = await callChannelPack('credits.status', { provider }, 15_000)
              if (r?.ok === true) {
                diag(`回填后延迟采集 ${provider} 成功`)
              }
            } catch (error) {
              diag(`回填后延迟采集 ${provider} 失败: ${String(error?.message ?? error).slice(0, 80)}`)
            }
          })()
        }, 10000)
      })()
      await refreshAfterLogin(who)
    }
  }, 3000)
  timer.unref?.()
  loginFlow.timer = timer
}

/** 登录链接缓存（第二次点同步直跳）与在途任务标记。 */
const loginCache = {}
const loginPending = {}

/** 展开渠道时后台预取授权链接：点「登录新号」时已备好，可同步跳浏览器。 */
function warmLogin(provider) {
  if (loginPending[provider]) return loginPending[provider]
  if (loginCache[provider]) return Promise.resolve(loginCache[provider])
  const task = callChannelPack('account.create', { provider }, 15_000)
    .then(async (r) => {
      const url = r?.ok === true && typeof r.value?.loginUrl === 'string' ? r.value.loginUrl : ''
      const accountId = r?.ok === true && typeof r.value?.accountId === 'string' ? r.value.accountId : ''
      if (url !== '' && accountId !== '') {
        // 本机临时页先扒素材：二维码 data URL（面板里直接显示）+ https 跳转地址
        let jump = url
        let qr = ''
        if (isLocalLoginUrl(url)) {
          const probed = await probeLoginPage(url)
          jump = probed.jump
          qr = probed.qr
        }
        loginCache[provider] = { url, jump, qr, accountId, at: Date.now() }
        // **预热阶段不启动轮询、不设 loginFlow**（2026-12-07 修复）。
        // 过去顺手 startLoginPolling 会让 loginFlow 一直挂着，面板顶部与渠道行
        // 永久显示「等待浏览器授权」，用户没在添加账号却一直看到它。
        // 真正的轮询留给用户点「添加账号」时（handleLoginProvider）去启动。
      }
      return loginCache[provider] ?? null
    })
    .catch((e) => { diag(`${provider} 登录预热异常：${String(e?.message ?? e).slice(0, 80)}`); return null })
    .finally(() => { delete loginPending[provider] })
  loginPending[provider] = task
  return task
}

/**
 * 这个登录链接是不是「本机临时服务器」。
 *
 * Loomy / Raccoon 的微信扫码是 channel-pack 在进程内起一个随机端口的
 * HTTP 服务，返回 `http://127.0.0.1:<port>/...`；登录结束或失败后服务就关了。
 * 这种地址**不能缓存也不能预取**——展开渠道时预取的链接，等用户真去点
 * 「添加账号」时服务器早没了，打开就是一片空白。
 */
function isLocalLoginUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/i.test(String(url ?? ''))
}

function cachedLogin(provider) {
  const hit = loginCache[provider]
  if (!hit) return null
  // 本机临时服务的登录页生命周期很短（登录成功/失败就关），缓存只留 90 秒；
  // 远程 OAuth 页可以留 10 分钟。
  const ttl = isLocalLoginUrl(hit.url) ? 90_000 : 10 * 60 * 1000
  if (Date.now() - hit.at > ttl) {
    delete loginCache[provider]
    return null
  }
  delete loginCache[provider]
  return hit
}

/**
 * 点「登录新号」——处理函数必须**同步**返回效果对象（App 不 await Promise）：
 *   · 有缓存链接（上次发起过）→ 同步返回 link，直接跳浏览器；
 *   · 否则同步返回 pending（按钮立刻进等待态），result 里发起 account.create，
 *     拿到链接后放进输入框 + 启动 login.poll 轮询回填。
 */
/** 外部渠道登录：预热拿链接缓存，点按钮同步返回 link 直跳浏览器。 */
function warmExternalLogin(provider) {
  if (loginPending[provider]) return loginPending[provider]
  if (loginCache[provider]) return Promise.resolve(loginCache[provider])
  const qwen = provider === 'qwenwork' || provider === 'qwenwork-intl'
  const task = (qwen
    ? callWebRoute(`/plugins/dsh-qwenwork-connect/login/start?site=${QWENWORK_SITE[provider] ?? 'cn'}`, 'POST', {}, 30_000)
      .then((r) => (r?.ok === true ? { url: String(r.value?.url ?? ''), key: QWENWORK_SITE[provider] ?? 'cn' } : null))
    : callWebRoute('/model-pool/login/start', 'POST', { provider }, 30_000)
      .then((r) => (r?.ok === true
        ? { url: String(r.value?.verificationUri ?? ''), key: String(r.value?.loginId ?? '') }
        : null)))
    .then((got) => {
      if (got && got.url !== '') {
        loginCache[provider] = { url: got.url, accountId: got.key, at: Date.now() }
        void pollExternalLogin(provider, got.key)
      }
      return loginCache[provider] ?? null
    })
    .catch((e) => { diag(`${provider} 登录预热异常：${String(e?.message ?? e).slice(0, 80)}`); return null })
    .finally(() => { delete loginPending[provider] })
  loginPending[provider] = task
  return task
}

/** 只能在网页端完成的渠道：直接给各自的登录页。 */
const DIRECT_LOGIN_URL = {
  scnet: 'https://www.scnet.cn',
}

/** 外部渠道「添加账号」：同步返回效果。有缓存 → link 直跳；没缓存 → 预热并提示再点。 */
function handleExternalLogin(provider) {
  const who = PROVIDER_LABEL[provider] ?? provider
  const hit = cachedLogin(provider)
  if (hit !== null) {
    note('浏览器里完成授权即自动回填', 'info', provider)
    refreshPanel()
    if (typeof hit.jump === 'string' && hit.jump !== '') return { link: hit.jump }
    // 本机临时登录页：走 Android intent 让系统浏览器打开（link 只收 https）
    if (isLocalLoginUrl(hit.url)) {
      const ok = openUrlByIntent(hit.url)
      note(ok ? `${who}：已在浏览器打开登录页` : `${who}：打开浏览器失败，稍后再点一次`, ok ? 'good' : 'warn', provider)
      refreshPanel()
      return {}
    }
    return openLoginUrl(hit.url)
  }
  // SCNet 要手机号+验证码，本机拿不到可回填的会话，只能开登录页。
  // 灵犀（WPS）在本机走 CDP 伪装浏览器（/Applications/Google Chrome.app → tools/lingxi-cdp-shim.mjs），
  // 它从 Via 浏览器的 CookieStore 只读取 wps_sid，所以和秒悟一样能自动回填。
  const direct = DIRECT_LOGIN_URL[provider]
  if (direct !== undefined) {
    note(`${who}：已打开登录页；手机端登录不会自动回填，回填请在模型接入页完成`, 'warn', provider)
    refreshPanel()
    return openLoginUrl(direct)
  }
  if (loginPending[provider]) {
    note('链接马上好，过两秒再点一次', 'info', provider)
    refreshPanel()
    return {}
  }
  void warmExternalLogin(provider).catch(() => {})
  note(`${who}：正在准备登录链接，两秒后再点一次直接跳`, 'info', provider)
  refreshPanel()
  return {}
}

/** 外部渠道登录轮询：完成后重采一次并提示。 */
async function pollExternalLogin(provider, key) {
  const who = PROVIDER_LABEL[provider] ?? provider
  const started = Date.now()
  while (Date.now() - started < 10 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 3000))
    try {
      if (provider === 'meoo' || provider === 'lingxi') {
        const r = await callWebRoute('/model-pool/login/poll', 'POST', { provider, loginId: key }, 15_000)
        if (r?.ok !== true) continue
        if (r.value?.done === true) {
          if (r.value?.error) { diag(`meoo 登录失败：${String(r.value.error).slice(0, 60)}`); return }
          await refreshAfterLogin(who)
          return
        }
      } else {
        const site = QWENWORK_SITE[provider] ?? 'cn'
        const r = await callWebRoute(`/plugins/dsh-qwenwork-connect/login/status?site=${site}`, 'GET', undefined, 15_000)
        if (r?.ok !== true) continue
        const phase = String(r.value?.phase ?? '')
        if (phase === 'error') { diag(`${who} 登录失败：${String(r.value?.error ?? '').slice(0, 60)}`); return }
        if (phase === 'done' || r.value?.account) {
          await refreshAfterLogin(who)
          return
        }
      }
    } catch { /* 继续轮询 */ }
  }
}

/**
 * 把登录地址交给用户。
 *
 * 框架的 link 效果只接受 https（schema 里 url 的正则是 `^https://`），
 * 而 Loomy / Raccoon 的微信扫码页是 channel-pack 在进程内起的
 * `http://127.0.0.1:<port>` 本地服务 —— 直接 link 会被丢掉，表现就是
 * 「点添加账号什么也没发生 / 链接加载不出来」。
 * 这种情况退回 insert：把地址放进输入框，点一下就能打开。
 *
 * @param {string} url 登录地址
 */
/**
 * 用 Android 系统 intent 打开一个地址。
 *
 * 为什么不能直接用 link 效果：框架 schema 把 link.url 限死成 `^https://`，
 * 而讯飞/商汤的登录页是 channel-pack 临时起的 `http://127.0.0.1:<随机端口>`，
 * 走 link 会被直接丢掉（表现就是「点了没反应」）。
 * 这里改成经 root 桥发 `am start -a android.intent.action.VIEW`，
 * 由系统拉起浏览器，http/https 都能开。
 *
 * @param {string} url 要打开的地址
 * @returns {boolean} 是否成功派发
 */
function openUrlByIntent(url) {
  const target = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(target)) return false
  try {
    // 引号要转义，避免地址里的 " 破掉 shell
    const safe = target.replace(/"/g, '\\"')
    const script = `am start -a android.intent.action.VIEW -d "${safe}" >/dev/null 2>&1 && echo am-ok || echo am-fail`
    const r = spawnSync('bash', ['-c', `printf '%s\\n' ${JSON.stringify(script)} | bash ~/rootctl/root-run.sh`], {
      encoding: 'utf8',
      timeout: 12_000,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const ok = out.includes('am-ok')
    diag(`intent 打开 ${target.slice(0, 60)} → ${ok ? 'ok' : 'fail'} ${ok ? '' : out.trim().slice(0, 80)}`)
    return ok
  } catch (error) {
    diag(`intent 打开失败：${String(error?.message ?? error).slice(0, 100)}`)
    return false
  }
}

/**
 * 微信打开链接：走系统 SEND intent 把地址分享进微信。
 *
 * 为什么不是 VIEW：微信没有「用某个 Activity 直接打开网页」的公开 intent，
 * `VIEW + 微信包名` 会被拒。可行的是把链接当**文本分享**给微信 —— 用户选
 * 「文件传输助手」发给自己，点开即在微信内置浏览器里登录，登录态就落在
 * 微信的 WebView（`app_xweb_data`）里，之后本插件能抓到。
 *
 * ⚠️ 这正是多开场景的价值：主微信 / 微信分身 / 外部浏览器各有独立 cookie 库，
 * 三个号可以同时存在，不会互相覆盖。
 */
function openUrlInWechat(url) {
  const target = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(target)) return false
  try {
    const safe = target.replace(/"/g, '\\"')
    const script = 'am start -a android.intent.action.SEND -t text/plain '
      + `--es android.intent.extra.TEXT "${safe}" -p com.tencent.mm `
      + '>/dev/null 2>&1 && echo wx-ok || echo wx-fail'
    const r = spawnSync('bash', ['-c', `printf '%s\\n' ${JSON.stringify(script)} | bash ~/rootctl/root-run.sh`], {
      encoding: 'utf8',
      timeout: 12_000,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const ok = out.includes('wx-ok')
    diag(`微信分享 ${target.slice(0, 60)} → ${ok ? 'ok' : 'fail'} ${ok ? '' : out.trim().slice(0, 80)}`)
    return ok
  } catch (error) {
    diag(`微信分享失败：${String(error?.message ?? error).slice(0, 100)}`)
    return false
  }
}

/**
 * 这两家的登录页地址（点「添加账号」跳这里）。
 *
 * ⚠️ 只是**打开登录页**，不提交任何凭据：登录本身由用户在微信/浏览器里完成，
 * 插件只负责之后把 cookie 抓回来（见 tools/mkbz-grab-cookie.mjs）。
 */
const MKBZ_LOGIN_URL = {
  monkeycode: 'https://monkeycode-ai.com/login',
  baizhi: 'https://ai-models.app.baizhi.cloud/',
  /**
   * WPS 灵犀：走的就是网页登录，登录态是 `wps_sid` cookie。
   *
   * ⚠️ 用 `lingxi.wps.cn` 而不是 `account.wps.cn`：后者是账号中心，实测在
   * 微信内置浏览器里 502（服务端本身 200，是微信 WebView 到 WPS 网关的链路问题），
   * 而且账号中心的登录态未必落到 `.wps.cn` 域下 —— 灵犀 adapter 要的正是
   * `.wps.cn` 的 `wps_sid`。直接用灵犀自己的入口最稳。
   */
  lingxi: 'https://lingxi.wps.cn/',
}

/**
 * 只认网页会话 cookie 的渠道（登录入口同样给「微信 / 浏览器」二选一）。
 *
 * 与 `MKBZ.isLocalMkbzProvider` 的区别：那是「由本插件本地直连上游」的渠道；
 * 这里是「登录方式同构」—— 都是打开网页登录、靠 {@link syncLiveCookiesFor}
 * 从容器把会话取回来，没有 OAuth 可走。
 */
const COOKIE_LOGIN_PROVIDERS = new Set(['lingxi'])

/**
 * MonkeyCode / 百智云 的「添加账号」：让用户选在微信还是浏览器里登录。
 *
 * 两家都只认网页登录态的 cookie（API Key 打平台接口 401），所以这里不做
 * `account.create`（那套是 OAuth / 设备码流程，对这两家会回「未知渠道」）。
 */
function handleMkbzAddAccount(provider) {
  const url = MKBZ_LOGIN_URL[provider]
  if (url === undefined) {
    note('这个渠道不支持这样添加', 'warn', provider)
    refreshPanel()
    return {}
  }
  const label = PROVIDER_LABEL[provider] ?? provider
  // 记下待选渠道 → 面板重绘时渲染两行「用微信打开 / 用浏览器打开」。
  // ⚠️ 不要在这里返回 options：handler 只认 insert / toast / copy / link，
  // options 是**视图组件**，塞进返回值会被静默丢弃（实测点「添加账号」只出提示、
  // 选择框根本不弹）。所以走 mkbzChoice 状态 + 视图渲染。
  mkbzChoice = { provider, at: Date.now() }
  diag(`添加账号 ${label}：已挂出微信/浏览器两个入口`)
  note(`${label}：选在微信还是浏览器里登录`, 'info', provider)
  refreshPanel()
  /**
   * ⚠️ 必须带 `patch`：面板重绘靠 handler 返回的 patch，**不是**靠 refreshPanel()
   * （后者只 emit 数据，视图结构不变）。只返回 {} 的话那两行入口永远不出现 ——
   * 现场表现就是「点了添加账号，只出一条提示，选择框不弹」。
   * 视图里那两行挂在 `data.accountAreaItems`（与账号/提示合并成一个列表），
   * patch 才能把它换上去。
   */
  return { refresh: true, patch: buildData(panelLocale) }
}

/** 处理「微信 / 浏览器」选择结果。 */
function openMkbzLogin(provider, how) {
  const url = MKBZ_LOGIN_URL[provider]
  if (url === undefined) return {}
  const label = PROVIDER_LABEL[provider] ?? provider
  if (how === 'wechat' || how.includes('微信')) {
    const ok = openUrlInWechat(url)
    note(ok
      ? '已转发到微信：选「文件传输助手」发给自己，点链接登录'
      : '微信打开失败，改用浏览器试试', ok ? 'good' : 'warn', provider)
  } else {
    const ok = openUrlByIntent(url)
    note(ok ? `已在浏览器打开 ${label} 登录页` : '打开浏览器失败，稍后再试', ok ? 'good' : 'warn', provider)
  }
  refreshPanel()
  return {}
}

/** 把登录地址交给用户：https 用 App 的 link，其它（本机 http）走系统 intent。 */
function openLoginUrl(url) {
  const text = String(url ?? '')
  if (text === '') return {}
  if (text.startsWith('https://')) return { link: text }
  return {}
}

/**
 * 本机临时登录页里能直接用的素材。
 *
 * - Loomy 的扫码页把微信二维码内联成 `data:image/...` → 可以放进面板直接显示
 * - Raccoon 的扫码页是内联 SVG → 面板 image 组件只收 png/jpeg/webp/gif，
 *   转不了，只能拿页面里的 https 跳转地址
 *
 * @param {string} localUrl 本地登录页
 * @returns {Promise<{ qr: string, jump: string }>} qr 是 data URL，jump 是 https 地址
 */
/**
 * 从二维码 data URL 里解出它编码的文本。
 *
 * 讯飞页面把微信二维码内联成 PNG（data URL），图里编的就是
 * `https://open.weixin.qq.com/connect/qrcode/<uuid>` 这类 https 地址。
 * 解出来就能直接 link 跳转，不用让用户截图再扫。
 *
 * @param {string} dataUrl `data:image/png;base64,...`
 * @returns {Promise<string>} 解码出的文本；失败返回空串
 */
async function decodeQrDataUrl(dataUrl) {
  try {
    const m = /^data:image\/(?:png|jpeg|webp|gif);base64,(.+)$/s.exec(String(dataUrl ?? ''))
    if (m === null) return ''
    const buf = Buffer.from(m[1].replace(/\s/g, ''), 'base64')
    const { PNG } = await import('pngjs')
    const { default: jsQR } = await import('jsqr')
    const png = PNG.sync.read(buf)
    const hit = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)
    return typeof hit?.data === 'string' ? hit.data : ''
  } catch {
    return ''
  }
}

async function probeLoginPage(localUrl) {
  try {
    const res = await fetch(localUrl, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return { qr: '', jump: '' }
    const html = await res.text()
    const qrMatch = /data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+/.exec(html)
    const qr = qrMatch === null ? '' : qrMatch[0]
    // 只认「能当登录页打开」的链接：微信授权页优先。
    // 不能像以前那样抓页面里第一个 https——那多半是静态资源
    // （阿里云验证码的 o.alicdn.com/...js），跳过去是一坨源码。
    let jump = ''
    const jumpMatch = /https:\/\/open\.weixin\.qq\.com\/connect\/(?:qrconnect|qrcode|l\/)[^\s"'<>]+/.exec(html)
    if (jumpMatch !== null) {
      jump = jumpMatch[0]
    } else if (qr !== '') {
      // 页面把二维码做成图片了：解图拿里面的 https 地址
      const decoded = await decodeQrDataUrl(qr)
      if (/^https:\/\//.test(decoded)) jump = decoded
    }
    return { qr, jump }
  } catch {
    return { qr: '', jump: '' }
  }
}

/** 从本地登录页 HTML 里抠出真正的 https 地址（微信二维码图）。 */
function extractHttpsFromQrPage(html) {
  const m = /https:\/\/open\.weixin\.qq\.com\/connect\/(?:qrcode|l\/)[A-Za-z0-9_\-./?=&%]+/.exec(String(html ?? ''))
  return m === null ? '' : m[0]
}


function handleLoginProvider(event) {
  const picked = event?.value?.provider ?? event?.value?.args?.provider ?? event?.value
  const provider = String(picked ?? '')
  diag(`登录点击 provider=${provider} 缓存=${loginCache[provider] ? '有' : '无'} 在途=${loginPending[provider] ? '是' : '否'}`)
  if (!LOGIN_OPTIONS.some(([id]) => id === provider)) {
    note('未知渠道', 'bad', provider)
    refreshPanel()
    return {}
  }
  const hit = cachedLogin(provider)
  if (hit !== null) {
    if (typeof hit.accountId === 'string' && hit.accountId !== '') startLoginPolling(provider, hit.accountId)
    note('浏览器里完成授权即自动回填', 'info', provider)
    refreshPanel()
    // 预取时已经解析好的 https 二维码地址：同步 link 直接跳浏览器。
    // （异步拿到的地址没法再发 link，所以解析必须放在预取阶段完成。）
    // 解出来的 https：直接跳浏览器
    if (typeof hit.jump === 'string' && hit.jump !== '') return { link: hit.jump }
    // 本机临时登录页（讯飞 /wechat/qr、商汤 /raccoon/login）：走 Android intent 打开
    if (isLocalLoginUrl(hit.url)) {
      const ok = openUrlByIntent(hit.url)
      note(ok ? '已在浏览器打开登录页' : '打开浏览器失败，稍后再点一次', ok ? 'good' : 'warn', provider)
      refreshPanel()
      return {}
    }
    return openLoginUrl(hit.url)
  }
  if (loginPending[provider]) {
    note('链接马上好，过两秒再点一次', 'info', provider)
    refreshPanel()
    return {}
  }
  // 没有缓存就先预热，不插链接进输入框；预热完再点一次直接跳浏览器
  void warmLogin(provider).then((hit) => {
    if (hit && typeof hit.qr === 'string' && hit.qr !== '') {
      panelQr = { src: hit.qr, provider, at: Date.now() }
      note(`${PROVIDER_LABEL[provider] ?? provider}：二维码已显示，长按识别或扫码`, 'info', provider)
      refreshPanel()
    }
  }).catch(() => {})
  note('正在准备登录链接，两秒后再点一次直接跳', 'info', provider)
  refreshPanel()
  return {}
}

const toMs = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value > 1e9 ? value * 1000 : 0
  }
  if (typeof value !== 'string' || value === '') return 0
  if (/^\d+$/.test(value)) return toMs(Number(value))
  // 上游给的是东八区本地时间且不带后缀，按 +08:00 解析
  const withZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}+08:00`
  const parsed = Date.parse(withZone.replace(' ', 'T'))
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 【统一来源】全部 UTC+8 日期计算都来自 `core/time.mjs`。
 *
 * 这里只做本地别名，**不允许再实现一遍**：此前 `dayKey` / `fullDayKey` /
 * `daysLeft` / `nextUtc8Midnight` / `expiryLabel` 在本文件内各写了一份，
 * 与 time.mjs 的实现等价但各改各的。所有渠道的「每日积分何时作废」都依赖
 * 这几个函数，一处算错 8 小时就是「签到显示今天已签、实际昨天」。
 */
const { dayKey, fullDayKey, daysLeft, nextUtc8Midnight, expiryLabel } = TIME
/**
 * 【统一判据】错误分类全部来自 `core/errors.mjs`。
 *
 * 这里只做本地别名 —— **不允许**再写 `isAuthStatus(status)`：
 * 那正是「CodeArts 用 400 表达 token 过期、续签永远不触发」那个坑的成因
 * （401/403 的硬编码判据漏掉 400）。所有调用点都必须走这三个函数。
 */
const isAuthStatus = (status) => ERR.kindOfStatus(status) === ERR.ErrorKind.AUTH
const isRateLimitStatus = (status) => ERR.kindOfStatus(status) === ERR.ErrorKind.RATE_LIMIT
/** 该状态码是否要触发「域名冷却」（403/429）。 */
const isHostBlockStatus = (status) => isAuthStatus(status) || isRateLimitStatus(status)

/** 读取 .credentials.yaml 里的凭据（值为单引号包住的 JSON，可能被 YAML 折行）。 */
function readCredentials() {
  const out = {}
  let text
  try {
    text = readFileSync(PATHS.CREDENTIALS_FILE, 'utf8')
  } catch {
    return out
  }
  const re = /^ {2}([A-Z0-9_]+):\s*'((?:[^']|'')*)'\s*$/gm
  let m
  while ((m = re.exec(text)) !== null) {
    // ⚠️ 两步还原才能拿到正确 JSON（2026-12-09 补）：
    //   ① 折行：YAML 会把长值折成多行，行首行尾的空白要压成单个空格；
    //   ② 单引号转义：YAML 单引号串里 `''` 表示一个字面单引号。**这一步此前缺失**，
    //      于是值里若含单引号（如 cookie / token 里的 `it's`），解析出来会多出一个
    //      引号 ⇒ JSON.parse 得到的字符串是错的 ⇒ 该渠道凭据损坏、静默失效。
    //      当前凭据文件里恰好没有单引号所以没暴露，但上游一旦签发含 `'` 的 token
    //      就会踩到。按 YAML 规范补上。
    const raw = m[2].replace(/[ \t]*\n[ \t]*/g, ' ').replace(/''/g, "'")
    try {
      out[m[1]] = JSON.parse(raw)
    } catch {
      // 单条解析失败不影响其它渠道
    }
  }
  return out
}

const pick = (creds, prefix) =>
  Object.entries(creds)
    .filter(([key]) => key.startsWith(prefix))
    .map(([, value]) => value)
    .filter((value) => value !== null && typeof value === 'object')

/**
 * ── 账号级采集限额（③） ─────────────────────────────────────────────────
 *
 * 域名级节流只保证「不同时打同一家」，压不住单个账号的高频轮询。
 * 这里按 `provider/accountId` 记 5 分钟窗口与当日次数，**只拦后台定时采集**；
 * 用户动作（手动刷新、签到、登录回填、删号后重采）带 force，照常计数但永不拦截，
 * 所以点「刷新」永远能拿到最新数据。数值按分层修复后的正常用量留 3 倍冗余
 * （单账号每天约 50~150 次），正常情况下碰不到，只是保险丝。
 */
const ACCOUNT_LIMIT_FILE = () => PATHS.ACCOUNT_LIMITS_FILE
/** key = `${provider}/${accountId}`；null = 还没从磁盘加载。 */
let accountLimits = null
let accountLimitsDirty = false
let accountLimitsFlushTimer = null
/** 已吸收到内存的那份文件的 mtime；文件被别的进程改过就重读合并。 */
let accountLimitsMtime = 0

function limitFileMtime() {
  try { return statSync(ACCOUNT_LIMIT_FILE()).mtimeMs } catch { return 0 }
}

/**
 * 把磁盘上的计数合并进内存。
 *
 * 为什么需要：引擎重启时旧进程可能还在跑（dsh 的热重启），两个进程各记各的
 * 会把限额放成两倍。这里用 mtime 判断文件是否被外部改过，合并时取**更保守**
 * 的那一份（计数取大、窗口起点取早、首次出现时间取早），宁可少放行。
 */
function mergeLimitsFromDisk() {
  if (accountLimits === null) return
  const mtime = limitFileMtime()
  if (mtime === 0 || mtime === accountLimitsMtime) return
  let doc = null
  try { doc = JSON.parse(readFileSync(ACCOUNT_LIMIT_FILE(), 'utf8')) } catch {
    accountLimitsMtime = mtime
    return
  }
  const src = doc?.accounts ?? doc ?? {}
  const now = Date.now()
  for (const [key, rec] of Object.entries(src)) {
    if (rec === null || typeof rec !== 'object') continue
    const firstSeen = Number(rec.firstSeen)
    if (!Number.isFinite(firstSeen) || firstSeen <= 0) continue
    const disk = {
      firstSeen,
      winStart: Number(rec.winStart) || now,
      winCount: Math.max(0, Number(rec.winCount) || 0),
      day: String(rec.day ?? ''),
      dayCount: Math.max(0, Number(rec.dayCount) || 0),
    }
    const mem = accountLimits[key]
    if (mem === undefined) {
      accountLimits[key] = disk
      continue
    }
    mem.firstSeen = Math.min(mem.firstSeen, disk.firstSeen)
    mem.winStart = Math.min(mem.winStart, disk.winStart)
    mem.winCount = Math.max(mem.winCount, disk.winCount)
    if (disk.day > mem.day) {
      mem.day = disk.day
      mem.dayCount = disk.dayCount
    } else if (disk.day === mem.day) {
      mem.dayCount = Math.max(mem.dayCount, disk.dayCount)
    }
  }
  accountLimitsMtime = mtime
}

function loadAccountLimits() {
  if (accountLimits !== null) return accountLimits
  accountLimits = {}
  mergeLimitsFromDisk()
  return accountLimits
}

function flushAccountLimits() {
  accountLimitsFlushTimer = null
  if (!accountLimitsDirty || accountLimits === null) return
  accountLimitsDirty = false
  // 写之前先吸收别的进程写的增量，避免本次覆盖掉它们
  mergeLimitsFromDisk()
  try {
    mkdirSync(dirname(ACCOUNT_LIMIT_FILE()), { recursive: true })
    const tmp = `${ACCOUNT_LIMIT_FILE()}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, accounts: accountLimits }), 'utf8')
    renameSync(tmp, ACCOUNT_LIMIT_FILE()) // 原子替换，避免写一半被读到
    accountLimitsMtime = limitFileMtime()
  } catch (error) {
    // 写失败要保住 dirty，否则这次计数只留在内存，下次计数才会重试写盘
    accountLimitsDirty = true
    diag(`账号限额写入失败：${String(error?.message ?? error).slice(0, 60)}`)
  }
}

/** 5 秒合并写一次盘：采集一轮 19 个账号，不能每个都同步写。 */
function scheduleLimitFlush() {
  if (accountLimitsFlushTimer !== null) return
  accountLimitsFlushTimer = setTimeout(flushAccountLimits, 5_000)
  accountLimitsFlushTimer?.unref?.()
}

/**
 * 这次采集该不该放行。
 *
 * @param {string} provider
 * @param {string} accountId
 * @param {boolean} force 用户动作触发的采集：照常计数，但永不拦截
 * @returns {boolean} false = 已达限额，跳过本轮（不打上游）
 */
function allowUpstream(provider, accountId, force) {
  const now = Date.now()
  const table = loadAccountLimits()
  // 每次采集前对一次 mtime：多进程场景下别的进程写的计数要立刻算数
  mergeLimitsFromDisk()
  const key = `${provider}/${accountId}`
  const rec = table[key] ?? { firstSeen: now, winStart: now, winCount: 0, day: '', dayCount: 0 }
  table[key] = rec
  const day = fullDayKey(now)
  if (rec.day !== day) {
    rec.day = day
    rec.dayCount = 0
  }
  // 系统时间被往回调时 now < winStart，同样重置窗口，避免长期卡在「超额」
  if (now - rec.winStart >= ACCOUNT_LIMIT.windowMs || now < rec.winStart) {
    rec.winStart = now
    rec.winCount = 0
  }
  const isNew = now - rec.firstSeen < ACCOUNT_LIMIT.newMs
  const dayMax = isNew ? ACCOUNT_LIMIT.dayMaxNew : ACCOUNT_LIMIT.dayMax
  const over = rec.winCount >= ACCOUNT_LIMIT.windowMax || rec.dayCount >= dayMax
  if (over && force !== true) return false
  // force 只记日次数、不占 5 分钟窗口：否则用户连点几十次刷新会把后台采集
  // 的窗口额度吃掉，出现「手动能刷、后台 5 分钟不更新」的错觉。
  if (force !== true) rec.winCount += 1
  rec.dayCount += 1
  accountLimitsDirty = true
  scheduleLimitFlush()
  return true
}

/**
 * ── 防风控层 ─────────────────────────────────────────────────────────────
 * 所有对上游的直连请求都过这里：同域名串行 + 最小间隔 + 随机抖动，
 * 收到 403/429 就把该域名冷却 10 分钟（期间请求直接短路，不碰上游）。
 * 目的：面板 20 秒一刷 × 21 个账号，不能让任何一家看到「机器人节奏」。
 */
const HOST_PACE = {
  /** 同域名两次请求的最小间隔（毫秒），实际再加 0~1500ms 抖动。 */
  minGapMs: 2_500,
  /** 403/429 后的冷却时长。 */
  cooldownMs: 10 * 60_000,
}
const hostState = new Map()
const HOST_COOLDOWN_FILE = () => PATHS.HOST_COOLDOWN_FILE
/**
 * 域名冷却落盘（②）：以前只在内存里，引擎一重启（杀后台、插件更新、崩溃）
 * 就清零，重启后立刻重打全部账号，形成「重启风暴」。这里把仍在生效的冷却
 * 写盘，启动时加载回来；只写未过期的项，文件不会越攒越旧。
 */
/**
 * 【统一冷却】域名冷却落盘，委托给 `core/cooling.mjs`。
 *
 * ⚠️ `hostState` **继续保留**：它还承担「同域名请求排队串行」（`tail` 那条链），
 * 这是冷却之外的节流机制，不在冷却表职责范围内。冷却值本身（`cooldownUntil`）
 * 从 COOL 读、写到 COOL，与 hostState 里的 `nextAt`/`tail` 解耦。
 *
 * 键 = `host:<hostname>`。启动时由 COOL 迁移旧的 host-cooldown.json。
 */
function persistHostCooldowns() {
  try {
    const now = Date.now()
    for (const [host, st] of hostState) {
      if (st.cooldownUntil > now) COOL.markCoolingUntil(`host:${host}`, st.cooldownUntil, 'host-block')
    }
  } catch (error) {
    diag(`域名冷却写入失败：${String(error?.message ?? error).slice(0, 60)}`)
  }
}
function loadHostCooldowns() {
  const snap = COOL.snapshot()
  const now = Date.now()
  for (const [key, rec] of Object.entries(snap)) {
    if (!key.startsWith('host:')) continue
    const host = key.slice('host:'.length)
    const ms = Number(rec.until)
    if (!Number.isFinite(ms) || ms <= now) continue
    const st = hostState.get(host) ?? { nextAt: 0, cooldownUntil: 0, tail: Promise.resolve() }
    st.cooldownUntil = Math.max(Number(st.cooldownUntil) || 0, ms)
    hostState.set(host, st)
  }
}
// 先初始化统一冷却表（含旧文件迁移），再加载进 hostState
COOL.initCooling()
loadHostCooldowns()
function hostOf(url) {
  try { return new URL(String(url)).host } catch { return String(url).slice(0, 40) }
}
async function throttleHost(host) {
  const st = hostState.get(host) ?? { nextAt: 0, cooldownUntil: 0, tail: Promise.resolve() }
  hostState.set(host, st)
  // 同域名请求排队串行：前一个没排完就挂在它后面
  const prev = st.tail
  let release
  st.tail = new Promise((r) => { release = r })
  await prev.catch(() => {})
  try {
    const now = Date.now()
    if (st.cooldownUntil > now) throw new Error(`host-cooldown:${host}`)
    const wait = Math.max(0, st.nextAt - now) + Math.floor(Math.random() * 1_500)
    if (wait > 0) await new Promise((r) => setTimeout(r, wait).unref?.())
    st.nextAt = Date.now() + HOST_PACE.minGapMs
  } finally {
    release()
  }
}
function markHostBlocked(host, status) {
  const until = Date.now() + HOST_PACE.cooldownMs
  const st = hostState.get(host) ?? { nextAt: 0, cooldownUntil: 0, tail: Promise.resolve() }
  st.cooldownUntil = until
  hostState.set(host, st)
  // 同时写统一冷却表：跨进程持久化（重启后仍生效），与 hostState 内存态保持同源
  COOL.markCoolingUntil(`host:${host}`, until, `host-block-${status}`)
  diag(`防风控：${host} 返回 ${status}，冷却 ${HOST_PACE.cooldownMs / 60_000} 分钟`)
}

async function request(url, init) {
  const host = hostOf(url)
  let response
  try {
    await throttleHost(host)
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
  } catch (error) {
    // ⚠️ host-cooldown 必须原样抛出：调用方用 msg.startsWith('host-cooldown') 判定
    // 「本轮跳过、不记失败、不触发续签」。以前这里统一包成 `Error: ...`，
    // 前缀被吃掉，冷却期内的请求被当成普通异常记录并继续打上游（2026-12-08 修）。
    if (String(error?.message ?? '').startsWith('host-cooldown')) throw error
    // 超时 / 网络错误：把原因抛给调用方，别静默变成「取不到」
    throw new Error(`${String(error?.name ?? 'fetch')}: ${String(error?.message ?? error).slice(0, 60)}`)
  }
  const text = await response.text().catch(() => '')
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  if (!response.ok) {
    diag(`HTTP ${response.status} ${url.slice(0, 60)}`)
    // 403/429 是风控信号：该域名立刻冷却，别继续拿同一批 token 撞墙
    if (isHostBlockStatus(response.status)) markHostBlocked(host, response.status)
  }
  return { ok: response.ok, status: response.status, json }
}

/**
 * 带节流、返回**原生 Response** 的 fetch，供 mkbz 适配器注入。
 *
 * 为什么不用上面的 `request()`：mkbz 的 `platformRequest` 要用
 * `response.headers.get('retry-after')`（百智云 429 的冷却窗口靠它），
 * `request()` 把响应简化成了 `{ok,status,json}`，拿不到响应头。
 * 这里保留原生 Response，同时接上同一套防风控：
 *   · throttleHost：同域名串行 + 2.5 秒间隔 + 抖动，冷却中直接抛错
 *   · markHostBlocked：403/429 让该域名冷却并落盘
 *
 * host-cooldown 错误**原样抛出**（不包装），调用方靠 msg 前缀短路本轮。
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function throttledFetch(url, init) {
  const host = hostOf(url)
  await throttleHost(host)
  // ⚠️ 不覆盖调用方已带的 signal：monkeycode/baizhi 适配器内部各自设了
  // catalogTimeoutMs（10 秒），若这里塞 TIMEOUT_MS（20 秒）会把它们拉长。
  const signal = init?.signal ?? AbortSignal.timeout(RPC_TIMEOUT_MS)
  let response
  try {
    response = await fetch(url, { ...init, signal })
  } catch (error) {
    // host-cooldown 原样抛出，调用方靠前缀短路本轮
    throw error
  }
  if (!response.ok && (isHostBlockStatus(response.status))) {
    markHostBlocked(host, response.status)
  }
  return response
}

/** mkbz 适配器统一的 deps：注入节流 fetch + 把 warn 接到插件日志。 */
const mkbzDeps = (provider) => ({
  fetchImpl: throttledFetch,
  warn: (msg) => diag(`${provider} ${String(msg).slice(0, 100)}`),
})

// ── meoo：activeGrants[].grantDetails[].{remainingAmount, expiresDate} ─────────
const MEOO_FILE = () => PATHS.MEOO_ACCOUNTS_FILE

/**
 * meoo refresh_token 的消费记录（指纹 → 时间），与 keeper 共用同一份文件。
 *
 * ⚠️ 为什么必须有：meoo 上游把**同一份 refresh_token 的二次使用**判为「重放」，
 * 一旦触发会吊销整个 token family（只能重新授权）。keeper 有这层保护，
 * 插件的自建续签也必须参与，否则两边各自消费同一份 token 就会互撞。
 *
 * 文件：model-pool/.meoo-used.json（keeper 写、插件写，两边都是「读-判-写」，
 * 各自冷却 12 小时，覆盖 token 寿命）。
 */
const MEOO_USED_FILE = () => PATHS.MEOO_USED_FILE
/** 同一份 refresh_token 的冷却时长，覆盖 token 自身寿命。 */

/** refresh_token 指纹：sha256 前 16 位（与 keeper 同算法，才能共用同一份文件）。 */
function meooTokenFingerprint(token) {
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 16)
}

/** 这份 refresh_token 最近是否已被消费过。 */
function meooTokenUsedRecently(token) {
  try {
    const doc = JSON.parse(readFileSync(MEOO_USED_FILE(), 'utf8'))
    if (doc === null || typeof doc !== 'object') return false
    const at = doc[meooTokenFingerprint(token)]
    return typeof at === 'number' && Date.now() - at < MEOO_TOKEN_COOLDOWN_MS
  } catch {
    return false
  }
}

/** 记下「这份 refresh_token 已被消费」。记录失败不阻断续期。 */
function markMeooTokenUsed(token) {
  try {
    const doc = JSON.parse(readFileSync(MEOO_USED_FILE(), 'utf8'))
    const map = doc !== null && typeof doc === 'object' ? doc : {}
    const now = Date.now()
    for (const [key, at] of Object.entries(map)) {
      if (typeof at !== 'number' || now - at > MEOO_TOKEN_COOLDOWN_MS) delete map[key]
    }
    map[meooTokenFingerprint(token)] = now
    mkdirSync(dirname(MEOO_USED_FILE()), { recursive: true })
    const tmp = `${MEOO_USED_FILE()}.tmp`
    writeFileSync(tmp, JSON.stringify(map), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, MEOO_USED_FILE())
  } catch {
    // 记录失败不阻断续期
  }
}

async function refreshMeooToken(credential) {
  if (typeof credential.refreshToken !== 'string' || credential.refreshToken === '') return undefined
  // ⚠️ 冷却期内直接跳过：重复消费同一份 refresh_token 会被上游判「重放」，
  // 吊销整个 token family。宁可这一轮不续（token 还有效就用着），也不能重放。
  if (meooTokenUsedRecently(credential.refreshToken)) {
    diag('meoo refresh_token 冷却期内（已被消费过），本轮跳过续期，避免触发重放')
    return undefined
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: 'meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh',
    refresh_token: credential.refreshToken,
  }).toString()
  /**
   * ⚠️ **先落消费记录再发请求**（与 keeper 同一顺序）。
   *
   * 理由：请求发出后进程可能崩溃/被杀，此时上游已消费了这份 token，
   * 而指纹没记上 → 下次会用同一份 token 再发一次 → 上游判「重放」→
   * 吊销整个 token family。反过来（先发后记）在这个窗口里就是重放。
   * 请求失败也不回滚记录：失败可能正是「上游已消费但响应丢了」。
   */
  markMeooTokenUsed(credential.refreshToken)
  const { ok, json, status } = await request('https://meoo.com/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
  }).catch(() => ({ ok: false }))
  if (!ok || json === undefined || typeof json.access_token !== 'string') return undefined
  credential.accessToken = json.access_token
  if (typeof json.refresh_token === 'string') credential.refreshToken = json.refresh_token
  credential.expiresAtMs = Date.now() + (typeof json.expires_in === 'number' ? json.expires_in : 3600) * 1000
  return credential.accessToken
}

/**
 * 魔桥渠道（meoo/lingxi/scnet）的自动续签与账号切换。
 *
 * 这三家的账号和 token 存在 model-pool/<provider>.json，网关有自己的路由：
 *   POST /model-pool/account/reauth   { provider, id }   重新授权/续签
 *   POST /model-pool/account/select   { provider, id }   切到指定账号
 *
 * @param {string} provider 渠道
 * @param {Array<{id:string, amount:number, ok:boolean}>} rows 本轮采集结果
 */
const gwSelfHealAt = new Map()
/**
 * 账号自愈：续签失效账号 + 按「到期优先」切到有分账号。
 *
 * 2026-12-08 改为本地实现：不再调 `/model-pool/account/reauth` 与
 * `/model-pool/account/select`。那两条 RPC 会让网关也去打一遍上游，
 * 与插件自己的采集重复（同一批账号被两个调用方打，风控风险翻倍）。
 *
 * 现在只做两件**纯本地**的事：
 *   1. 失败的账号 → 调适配器 refresh 续期，成功就回写 model-pool/<provider>.json
 *   2. 当前账号没分/已长期、别的有分 → 改 activeAccount 字段（推理侧读它）
 *
 * 不触发任何上游请求的只有第 2 件；第 1 件的 refresh 本身会带续期请求，
 * 但那是必要的（否则死号永远不活），且有 5 分钟节流。
 */
async function selfHealGateway(provider, rows) {
  if (rows.length === 0) return
  if (!GW.isGwProvider(provider)) return
  const key = provider
  const last = gwSelfHealAt.get(key) ?? 0
  if (Date.now() - last < 5 * 60_000) return

  const path = PATHS.poolFile(provider)
  let doc
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return // 文件读不到就什么都不做，别写坏它
  }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  if (accounts.length === 0) return
  let dirty = false

  // ① 续签失败的账号
  const broken = rows.filter((r) => r.ok === false)
  for (const b of broken) {
    const account = accounts.find((a) => String(a?.id ?? '') === String(b.id))
    if (account === undefined) continue
    const credential = account?.credential
    if (credential === null || typeof credential !== 'object') continue
    /**
     * meoo 走**轻量续签**：只用 refresh_token 换 access_token。
     *
     * ⚠️ 不能用适配器的 `refresh`：它内部会 `resolveServiceAk` → `pickProject`，
     * 而 pickProject 在没有 project 时会**自动去 meoo.com 建项目**
     * （createProject）—— 自愈逻辑不该替用户创建账户资源，而且这一串
     * 最多打 4 次上游（identity / listProjects / createProject / cloud），
     * 纯浪费还容易撞风控。余额采集不依赖 serviceAk，只换 token 就够。
     */
    let renewed = false
    let reason = ''
    if (provider === 'meoo') {
      const token = await refreshMeooToken(credential).catch(() => undefined)
      renewed = token !== undefined
      if (!renewed) reason = 'refresh_token 续签失败'
    } else {
      const r = await GW.refreshCredential(provider, credential, 45_000)
      renewed = r.ok === true
      if (!renewed) reason = String(r.error ?? '').slice(0, 60)
      if (renewed) account.credential = r.credential ?? credential
    }
    if (renewed) {
      if (account.authError === true) delete account.authError
      account.reauthenticatedAt = Date.now()
      dirty = true
      diag(`自动续签 ${provider}/${b.id}: 成功`)
    } else {
      diag(`自动续签 ${provider}/${b.id}: 失败 ${reason}`)
    }
  }

  /**
   * ② 到期优先切号（2026-12-13 重写，修三处缺陷）。
   *
   * **修 1：「当前号」读错了。**
   * 原先是 `const cur = rows[0]` —— rows 是**采集数组顺序**（凭据键序），
   * 而推理真正用的是 `doc.activeAccount`（`activeOf()` 显式选中，兜底
   * `accounts[0]`）。本机现场即错位：lingxi 的 `accounts[0]` 是
   * `lx_439ae40ecfc0`，`activeAccount` 却是 `lx_9c05352c08a5` —— 拿 A 号
   * 的余额判断要不要切，判据从第一步就错。channel-pack 侧一直是按池序取
   * `first`（见 autoSwitchLowBalance 的 poolOrder 注释），两家口径不一致。
   *
   * **修 2：触发条件几乎碰不到。**
   * 原先要求 `cur.amount <= 0` 或「当前长期 ∧ 别人有到期日」。而
   * `lingxiRows.amount` 是 `total_balance`（含长期部分），只要号里还有一分钱
   * 就恒 >0；灵犀每个号都有到期日，`expired` 也恒假 ⇒ 两个条件都不成立，
   * 实测全量日志里「切换」记录 **0 条**。现在与 channel-pack 同口径：
   * **按「谁先作废谁先用」排，只要算出来的首选不是当前号就切**（当前号
   * 已是最优时不动 = 粘滞，不抖动）。
   *
   * **修 3：失败账号会挡住切换。**
   * 原先 `if (broken.length === 0 && …)` —— 只要有一个号续签失败就整体不切。
   * 现场：当前号死了、别的号好好的，却因为「有 broken」永远不切。
   * 现在只要求**当前号本身**不可用或有更该烧的号，与别的号是否失败无关。
   *
   * **修 4：切了不生效（最致命）。**
   * 原先直接改 `doc.activeAccount` 落盘，注释写着「推理侧读它」——**这个假设
   * 是错的**：网关 `manager.load()` 只在启动时读盘，之后 `activeAccount` 存在
   * 内存；它每次 `save()`（刷新余额、标记失效、续签落盘都会）用内存值**整份
   * 覆盖文件**。于是插件写的值下一轮就被冲回去，日志显示「已切换」、推理照用
   * 旧号。唯一能同时改内存 + 落盘 + rebuild 的入口是 `/model-pool/account/select`。
   * 0.6.25 撤掉它是因为「每轮都调、重复打上游」——正解不是改回写文件，而是
   * **只在真要切号时调一次**（本函数已有 5 分钟节流，一轮最多切一个渠道）。
   * 路由未就绪时退回写文件，至少不丢这次判断。
   */
  const curId = String(doc.activeAccount ?? '') || String(accounts[0]?.id ?? '')
  const cur = rows.find((r) => String(r.id ?? '') === curId)
  const good = rows.filter((r) => r.ok !== false && r.amount > 0)
  /**
   * 本轮**没采到当前号**（被账号级限额跳过、或采集异常没进 rows）时不切：
   * 手里只有旧数据，据此判「该切号」会误切。等下一轮采到再说。
   */
  if (cur === undefined || good.length === 0) {
    if (dirty) {
      try {
        const tmp = `${path}.tmp-${process.pid}`
        writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 })
        renameSync(tmp, path)
      } catch (error) {
        diag(`自愈写回 ${provider}.json 失败: ${String(error?.message ?? error).slice(0, 60)}`)
      }
    }
    gwSelfHealAt.set(key, Date.now())
    return
  }
  const expOf = (r) => (Number.isFinite(r.expiresAt) && r.expiresAt > 0 ? r.expiresAt : Infinity)
  const ranked = [...good].sort((a, b) => {
    const ea = expOf(a)
    const eb = expOf(b)
    if (ea !== eb) return ea - eb
    return a.amount - b.amount
  })
  const top = ranked[0]
  const curUsable = cur.ok !== false && cur.amount > 0
  const should = top !== undefined && String(top.id) !== String(cur.id)
    && (!curUsable || expOf(top) < expOf(cur) || (expOf(top) === expOf(cur) && cur.amount <= 0))
  let switched = false
  if (should) {
    const why = curUsable ? `${cur.amount} 分${expOf(cur) === Infinity ? '（长期）' : `· ${dayKey(expOf(cur))} 到期`}` : '不可用'
    const into = `${top.amount} 分${expOf(top) === Infinity ? '（长期）' : `· ${dayKey(expOf(top))} 到期`}`
    const r = await callWebRoute('/model-pool/account/select', 'POST', { provider, id: String(top.id) }, 25_000)
    if (r?.ok === true) {
      switched = true
      doc.activeAccount = String(top.id)
      diag(`积分不足切换 ${provider}: ${cur.id}(${why}) → ${top.id}(${into}) 已切（走 select，网关内存态同步）`)
      /**
       * select 会让网关把它自己那份 state 写回文件（`await this.save()`），
       * 而**它内存里的凭据可能比①刚续好的旧** —— 那样会把本轮续签冲掉。
       * 所以切完再落盘一次：`doc` 带最新凭据 + 新 activeAccount。
       */
      dirty = true
    } else if (r?.error?.code === 'not-ready') {
      doc.activeAccount = String(top.id)
      dirty = true
      diag(`积分不足切换 ${provider}: ${cur.id}(${why}) → ${top.id}(${into}) 网关未就绪，已写文件待生效`)
    } else {
      diag(`积分不足切换 ${provider} 失败：${String(r?.error?.message ?? '').slice(0, 60)}`)
    }
  } else if (top !== undefined && String(top.id) !== String(cur.id) && !curUsable) {
    diag(`积分不足切换 ${provider}: 当前号不可用但无可切目标（都无分）`)
  }

  // ③ 落盘（原子写，失败不影响本轮）
  if (dirty) {
    try {
      const tmp = `${path}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 })
      renameSync(tmp, path)
      if (switched) diag(`切号后已回写 ${provider}.json（保住本轮续签的凭据）`)
    } catch (error) {
      diag(`自愈写回 ${provider}.json 失败: ${String(error?.message ?? error).slice(0, 60)}`)
    }
  }
  gwSelfHealAt.set(key, Date.now())
}

/**
 * meoo 成功的到期明细缓存：accountId → { grants, at }。
 * 直连偶尔 429 冷却时，到期数据不会变得那么快——复用上轮结果，
 * 积分页就不会「一会儿有一会儿没」。
 *
 * 关键：这份缓存必须**落盘**。429 冷却是按域名计的，重启引擎不会清掉
 * 上游的限流窗口；纯内存缓存一重启就空，被限流的那个账号就再也补不回来
 * （现场表现：状态条/积分页只剩另一个账号的 7198 分）。
 */
const MEOO_CACHE_FILE = () => PATHS.MEOO_GRANTS_FILE
const MEOO_GRANT_CACHE = new Map()
function loadMeooCache() {
  try {
    const doc = JSON.parse(readFileSync(MEOO_CACHE_FILE(), 'utf8'))
    for (const [id, hit] of Object.entries(doc?.accounts ?? {})) {
      const arr = Array.isArray(hit?.grants) ? hit.grants : []
      const at = Number(hit?.at)
      // 严格校验每一条：source/amount/accountId/expiresAt 缺一不进缓存。
      // 现场教训：测试写的假数据（没有 source）被当真缓存读进来，
      // 表现就是状态条渠道名 undefined、积分页多出假账号行、总额翻倍。
      const clean = arr.filter((g) =>
        g !== null && typeof g === 'object'
        && typeof g.source === 'string' && g.source !== ''
        && typeof g.accountId === 'string' && g.accountId === id
        && Number.isFinite(g.amount) && g.amount > 0
        && Number.isFinite(g.expiresAt) && g.expiresAt > 0)
      if (clean.length > 0 && Number.isFinite(at) && Date.now() - at < MEOO_CACHE_TTL_MS) {
        MEOO_GRANT_CACHE.set(id, { grants: clean, at })
      }
    }
  } catch { /* 首次没有缓存文件 */ }
}
function saveMeooCache() {
  try {
    const accounts = {}
    for (const [id, hit] of MEOO_GRANT_CACHE) accounts[id] = hit
    mkdirSync(dirname(MEOO_CACHE_FILE()), { recursive: true })
    writeFileAtomic(MEOO_CACHE_FILE(), JSON.stringify({ schema: 'dsh-channel-hub/meoo-grants/v1', accounts }))
  } catch (error) {
    diag(`meoo 缓存落盘失败: ${String(error?.message ?? error).slice(0, 60)}`)
  }
}
loadMeooCache()

async function collectMeoo(force = false) {
  // 纯直连：不再读网关缓存（网关适配器只给一个总数、不给逐笔到期日，
  // 用它会让 meoo 在积分页 30 天窗口里消失）。请求全部经 throttleHost 节流。
  const path = MEOO_FILE()
  let doc
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // 文件还没写好：引擎刚启动时模型池可能还没落盘，交给外层重试
    return { grants: [], failed: true }
  }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  /**
   * 池里没有账号 ≠ 采集失败（2026-12-13）。
   *
   * 用户删空 meoo 账号后，这里原先回 `failed: true`，`meoo` 进 `snapshot.failed`
   * ⇒ 状态条与面板每次挂载都起 `scheduleMeooRetry`（最多 2 次补采、5 秒一轮），
   * 打的是**已经不存在的账号**，纯浪费上游与电量。空池直接回「无数据、没失败」，
   * 面板该渠道显示未接入（`readExternalChannels` 本来就不列空池渠道）。
   */
  if (accounts.length === 0) return { grants: [], failed: false }
  const grants = []
  /** 每个账号本轮采集结果，供自愈（续签/切换）使用。 */
  const meooRows = []
  let changed = false
  let attempts = 0
  let succeeded = 0
  /** 登录是否已死：401/403 或凭证被清空（续签也救不回）。区别于 429 限流。 */
  let authDead = false
  /** 本轮明确「登录失效」的账号 id（区别于限流失败），这些不能用缓存补。 */
  const deadIds = new Set()
  for (const entry of accounts) {
    const credential = entry?.credential
    if (credential === null || typeof credential !== 'object') continue
    // ⚠️ attempts 必须在限额判断**之前**加：它统计「需要打上游的账号数」，
    // 末尾用 `attempts > 0 && succeeded === 0` 判是否全军覆没。放在后面会让
    // 被限额跳过的账号不计入，最终误报 failed=false（当作「没有积分」）。
    attempts += 1
    // 账号级限额：与直连渠道同一套保险（force 时只计数不拦截）
    if (!allowUpstream('meoo', String(entry?.id ?? ''), force)) {
      diag(`余额 meoo/${String(entry?.id ?? '')}: 已达采集限额，跳过本轮`)
      continue
    }
    const headers = { accept: 'application/json', 'x-meoo-client': 'cli', 'x-meoo-cli-version': '0.5.6' }
    let accountTotal = 0
    /** 本账号最早到期时刻：切号按「谁先作废先用谁」排，必须带上 */
    let accountEarliest = 0
    let token = typeof credential.accessToken === 'string' ? credential.accessToken : ''
    if (token === '' || (credential.expiresAtMs ?? 0) - 60_000 <= Date.now()) {
      const renewed = await refreshMeooToken(credential).catch(() => undefined)
      if (renewed !== undefined) {
        token = renewed
        changed = true
      }
    }
    // 续签后仍没有 token = 上游把凭证清空了，这是登录失效，不是限流。
    if (token === '') {
      authDead = true
      deadIds.add(String(entry.id ?? ''))
      markAuth(`meoo:${String(entry.id ?? '')}`, 'expired')
      meooRows.push({ id: String(entry.id ?? ''), amount: 0, ok: false })
      continue
    }
    const { ok, json, status } = await request('https://meoo.com/open/v1/cli-compat/account/points', {
      headers: { ...headers, authorization: `Bearer ${token}` },
    }).catch(() => ({ ok: false }))
    if (!ok || json?.data === undefined) {
      /**
       * 【统一判据】只有 401 才算登录已死。
       *
       * 403 是风控（商汤/灵犀的积分接口都有独立风控），不该标失效 ——
       * 标了会把一个「模型正在用」的号踢出轮换，用户还得去重新登录一个没坏的号。
       * 这类错误走 `forbidden`：换号 + 试一次续签，但不改登录态。
       */
      const kind = ERR.classify({ status, text: json?.message ?? '' }).kind
      if (ERR.marksAccountExpired(kind)) {
        authDead = true
        deadIds.add(String(entry.id ?? ''))
        markAuth(`meoo:${String(entry.id ?? '')}`, 'expired')
      }
      meooRows.push({ id: String(entry.id ?? ''), amount: 0, ok: false })
      continue
    }
    succeeded += 1
    for (const grant of Array.isArray(json.data.activeGrants) ? json.data.activeGrants : []) {
      for (const detail of Array.isArray(grant?.grantDetails) ? grant.grantDetails : []) {
        const amount = Number(detail?.remainingAmount) || 0
        const expiresAt = toMs(detail?.expiresDate)
        // 带上 accountId：面板按账号显示积分时用（`meoo:<id>` 与 readExternalChannels 的 accountId 对齐）
        if (amount > 0 && expiresAt > 0) grants.push({ source: 'meoo', amount, expiresAt, accountId: `meoo:${String(entry.id ?? '')}` })
        accountTotal += amount
        // 记最早到期：切号按「谁先作废先用谁」排（用户 2026-12-07 口径）
        if (amount > 0 && expiresAt > 0 && (accountEarliest === 0 || expiresAt < accountEarliest)) accountEarliest = expiresAt
      }
    }
    meooRows.push({ id: String(entry.id ?? ''), amount: accountTotal, ok: true, expiresAt: accountEarliest })
  }
  if (changed) {
    try {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8')
      renameSync(tmp, path)
    } catch {
      // 回写失败不影响本次读数
    }
  }
  // 一个账号都没查到 → 采集失败（token 失效 / 接口异常），不放行当作「没有积分」
  void selfHealGateway('meoo', meooRows)
  // 本轮直连有成功：按账号更新缓存（整账号替换，避免旧笔残留导致金额虚高）
  if (grants.length > 0) {
    const byAcc = new Map()
    for (const g of grants) {
      const arr = byAcc.get(g.accountId) ?? []
      arr.push(g)
      byAcc.set(g.accountId, arr)
    }
    for (const [id, arr] of byAcc) MEOO_GRANT_CACHE.set(id, { grants: arr, at: Date.now() })
    // 本轮部分账号失败：用这些账号 24 小时内的缓存补齐，保证金额完整。
    // 但只补「限流失败」的号——401/403 的死号不能用缓存冒充，否则登录失效被遮住。
    const failedIds = meooRows
      .filter((r) => r.ok === false && !deadIds.has(String(r.id)))
      .map((r) => `meoo:${r.id}`)
    for (const id of failedIds) {
      const hit = MEOO_GRANT_CACHE.get(id)
      if (hit !== undefined && Date.now() - hit.at < MEOO_CACHE_TTL_MS) grants.push(...hit.grants)
    }
    saveMeooCache()
    return { grants, failed: false }
  }
  // 直连全军覆没：
  //  - 若是登录死了（401/403/凭证清空）→ 绝不拿缓存冒充余额，标 failed 让面板显示失效；
  //  - 若只是 429 限流 → 先用上轮带到期日的缓存，再用网关余额兜底。
  if (attempts > 0 && succeeded === 0) {
    if (authDead) {
      diag('meoo 登录已失效（401/403/凭证清空），不再用缓存冒充余额')
      return { grants: [], failed: true }
    }
    const cached = []
    for (const hit of MEOO_GRANT_CACHE.values()) {
      if (Date.now() - hit.at < MEOO_CACHE_TTL_MS) cached.push(...hit.grants)
    }
    if (cached.length > 0) return { grants: cached, failed: false }
  }
  return { grants, failed: attempts > 0 && succeeded === 0 }
}

// ── lingxi（WPS 灵犀）：bonus_credits[].{balance, expire_time} ─────────────────
const LINGXI_FILE = () => PATHS.LINGXI_ACCOUNTS_FILE
const LINGXI_BASES = ['https://lingxi.wps.cn', 'https://365.kdocs.cn/3rd/lingxi', 'https://lingxi.kdocs.cn']
const LINGXI_KSO = 'x-kso-app-name=win-lingxi-desktop; x-kso-app-version=1.3.31; x-kso-device-id=dsh-connect-model-gateway-lingxi-device'

/**
 * 单轮容器接管最多补几个账号。判重口径万一再出偏差（比如上游改了 cookie 名），
 * 有这上限也不至于每轮往池里灌号 —— 2026-12-13 meoo 池 10 分钟涨到 30 条的教训。
 */
const LIVE_TAKEOVER_MAX = 3

/**
 * 灵犀活会话来源：本机各容器（Via / 微信 / 微信分身 / QQ）的 cookie 库。
 *
 * 2026-12-13 重写：旧实现只读 Via 一家、staging 落 `/tmp`、脚本用
 * `printf '%s\n'` 拼多行 —— 三处叠加导致同步链**长期空转**（恒返回 0 条）。
 * 现在统一走 {@link LIVE.readLiveCookieStore}，那三处坑在模块里有详述。
 *
 * @returns {Map<string, string>} uid → `wps_sid=…; uid=…`
 */
function readLingxiLiveCookies() {
  const out = new Map()
  try {
    /**
     * ⚠️ 返回键必须是**纯 uid**，不能用 `pickLiveCookies` 的复合键。
     *
     * 那个键形如 `<容器路径>|<uid>`（见 live-cookies.mjs 的分组设计），而调用方
     * 拿它和「凭据 cookie 里解出的 uid」比对 ⇒ 两者永不相等，每轮采集都把同一个
     * WPS 账号判成「新账号」。实测 2026-12-13 十分钟内往 meoo.json 塞出 30 条重复号。
     * 改用 `item.keyValue`（keyCookie 的值）成键，同一 uid 跨容器只留一条。
     */
    for (const [, item] of LIVE.pickLiveCookies({ names: ['wps_sid', 'uid'], keyCookie: 'uid' })) {
      const uid = String(item?.keyValue ?? '').trim()
      if (uid === '' || out.has(uid)) continue
      out.set(uid, item.cookie)
    }
  } catch (error) {
    diag(`灵犀活会话读取失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
  return out
}

/**
 * 从本机容器把**指定渠道**的网页会话取回来，返回可用的 `session_cookie`。
 *
 * MonkeyCode / 百智云 / WPS 灵犀 三家都只认网页登录态 cookie，没有 refresh 接口。
 * 但用户在微信、分身、Via 里往往还登录着 —— 那些容器的 cookie 会被各自续期，
 * 于是「续签」最实用的做法就是从容器同步（见 lib/live-cookies.mjs）。
 *
 * @param {'monkeycode'|'baizhi'|'lingxi'} provider
 * @returns {{ cookie: string, source: string } | undefined}
 */
function syncLiveCookiesFor(provider) {
  try {
    if (provider === 'monkeycode') {
      const hit = LIVE.findLiveSession({ names: ['monkeycode_ai_session'], minValueLength: 20 })
      return hit === undefined ? undefined : { cookie: hit.cookie, source: hit.source }
    }
    if (provider === 'baizhi') {
      // 两个 cookie 分属不同 host（`.baizhi.cloud` 与 `baizhi.cloud`），
      // live-cookies 按容器分组所以能凑齐。
      const hit = LIVE.findLiveSession({ names: ['baizhi_session', 'sl-session'], minValueLength: 20 })
      return hit === undefined ? undefined : { cookie: hit.cookie, source: hit.source }
    }
    if (provider === 'lingxi') {
      const hit = LIVE.findLiveSession({ names: ['wps_sid', 'uid'], minValueLength: 8 })
      return hit === undefined ? undefined : { cookie: hit.cookie, source: hit.source }
    }
  } catch (error) {
    diag(`同步 ${provider} 容器会话失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
  return undefined
}

/** 逐个 base 试余额接口；全失败返回 undefined。 */
async function fetchLingxiBalance(headers) {
  for (const base of LINGXI_BASES) {
    const got = await request(`${base}/api/public/v1/credits/balance`, { headers }).catch(() => null)
    if (got?.ok && got.json?.data !== undefined) return got.json
  }
  return undefined
}

async function collectLingxi(force = false) {
  // 纯直连：不再读网关缓存。网关只给总数，直连能拿到 bonus_credits 逐笔到期日，
  // 积分页才能按到期日分行显示。请求全部经 throttleHost 节流。
  const path = LINGXI_FILE()
  let doc
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { grants: [], failed: true }
  }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  /**
   * 容器会话自动接管（2026-12-13 从 collectMeoo 搬回灵犀侧）。
   *
   * 原先这段写在 `collectMeoo()` 里，写回的是 `MEOO_FILE()` —— 用**灵犀**的
   * `wps_sid/uid` 往 **meoo** 池建号，且 id 也是 `lx_` 前缀。后果是 meoo.json
   * 从 2 个 OAuth 号涨到 30 条重复 cookie 号，而 meoo 自己那两条真号被挤没。
   * 这里改为写 `LINGXI_FILE()`，与 `collectLingxi` 读的池一致。
   *
   * 判重按 **cookie 里解出的 uid**：lingxi.json 的 `credential` 只有
   * `{kind, cookie, nickname}`（网关没存 uid），且既有 id 由网关生成、
   * 与 `sha1(uid)` 口径不同，只能从 cookie 反解。
   *
   * ⚠️ 只在文件已可读时补，不凭空创建 model-pool —— 那是网关的领地。
   * ⚠️ 单轮新增上限 `LIVE_TAKEOVER_MAX`：判重万一再出偏差，也不至于每轮灌号。
   */
  {
    try {
      const uidOf = (cookie) => /(?:^|;\s*)uid=(\d+)/.exec(String(cookie ?? ''))?.[1] ?? ''
      const known = new Set(
        accounts.map((a) => uidOf(a?.credential?.cookie ?? a?.cookie ?? '')).filter((x) => x !== ''),
      )
      const live = readLingxiLiveCookies()
      let added = 0
      for (const [uid, cookie] of live) {
        if (uid === '' || known.has(uid)) continue
        if (added >= LIVE_TAKEOVER_MAX) {
          diag(`灵犀自动接管：本轮已补 ${added} 个，其余留到下一轮`)
          break
        }
        const id = `lx_${createHash('sha1').update(uid).digest('hex').slice(0, 12)}`
        accounts.push({
          id,
          label: `容器接管 · ${uid.slice(-6)}`,
          addedAt: Date.now(),
          credential: { kind: 'cookie', cookie, uid, nickname: '' },
        })
        known.add(uid)
        added += 1
        diag(`灵犀自动接管新账号 uid=${uid} id=${id}（来自容器会话）`)
      }
      /**
       * 顺手收缩历史重复：同一个 uid 只保留第一条。
       * 老 bug 期间灌进去的重复号靠这个自愈，不必手工清池。
       */
      const seen = new Set()
      let dup = 0
      const deduped = accounts.filter((a) => {
        const uid = uidOf(a?.credential?.cookie ?? a?.cookie ?? '')
        if (uid === '') return true
        if (seen.has(uid)) { dup += 1; return false }
        seen.add(uid)
        return true
      })
      /**
       * 孤儿签到记录回收（与是否新增/去重无关，独立判定）。
       *
       * ⚠️ 只清**按账号 id 索引**的字段。`modelSettings` / `disabledModels`
       * 的键是**模型 id**，不是账号 id，绝不能按账号集合判孤儿 —— 清错一次
       * 就把用户的模型开关全抹了。
       */
      const ACCOUNT_KEYED = ['checkInByAccount', 'checkIn']
      const preAlive = new Set((added > 0 || dup > 0 ? deduped : accounts).map((a) => String(a?.id ?? '')))
      let orph = 0
      for (const field of ACCOUNT_KEYED) {
        const table = doc[field]
        if (table === null || typeof table !== 'object' || Array.isArray(table)) continue
        for (const k of Object.keys(table)) {
          if (!preAlive.has(String(k))) { delete table[k]; orph += 1 }
        }
      }
      if (added > 0 || dup > 0 || orph > 0) {
        doc.accounts = deduped
        writeFileAtomic(path, JSON.stringify(doc, null, 2), 'utf8')
        accounts.length = 0
        accounts.push(...deduped)
        if (dup > 0) diag(`灵犀池去重：移除 ${dup} 条重复账号`)
        if (added > 0) diag(`灵犀池已写回，新增 ${added} 个账号`)
        if (orph > 0) diag(`灵犀池已回收 ${orph} 条孤儿签到记录（账号已删除）`)
        // activeAccount 指向被删掉的号时清掉，否则网关按无效 id 取不到凭据
        const ids = new Set(deduped.map((a) => String(a?.id ?? '')))
        const prevActive = typeof doc.activeAccount === 'string' ? doc.activeAccount : ''
        if (prevActive !== '' && !ids.has(prevActive)) {
          doc.activeAccount = ''
          writeFileAtomic(path, JSON.stringify(doc, null, 2), 'utf8')
          diag(`灵犀 activeAccount 悬空，已清空（原 ${prevActive}）`)
        }
      }
    } catch (error) {
      diag(`灵犀自动接管失败：${String(error?.message ?? error).slice(0, 80)}`)
    }
  }
  // 空池同 collectMeoo：不算失败，不起重试链
  if (accounts.length === 0) return { grants: [], failed: false }
  const grants = []
  let attempts = 0
  let succeeded = 0
  /** 每账号采集结果，供自愈使用。 */
  const lingxiRows = []
  for (const entry of accounts) {
    const cookie = String(entry?.credential?.cookie ?? '')
    if (cookie === '') {
      // 账号没有凭据（reauth 失败时会被清掉）：也要记一笔失败行，
      // 否则账号行既没积分也没状态，显示成「已登录 + 空白」，看着像采集坏了。
      const id = String(entry?.id ?? '')
      if (id !== '') markAuth(`lingxi:${id}`, 'expired')
      lingxiRows.push({ id, amount: 0, ok: false })
      continue
    }
    // ⚠️ attempts 先加：末尾用 `attempts > 0 && succeeded === 0` 判全军覆没
    attempts += 1
    // 账号级限额：与直连渠道同一套保险（force 时只计数不拦截）
    if (!allowUpstream('lingxi', String(entry?.id ?? ''), force)) {
      diag(`余额 lingxi/${String(entry?.id ?? '')}: 已达采集限额，跳过本轮`)
      continue
    }
    const headers = {
      accept: 'application/json',
      cookie: `${cookie}; ${LINGXI_KSO}`,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      referer: 'https://lingxi.wps.cn/',
    }
    const branch = /copilot_server_branch=([^;]+)/.exec(cookie)
    if (branch !== null) headers['x-cc-region'] = branch[1].trim()
    // 文件里的 cookie 失效时，按 uid 用浏览器当前会话重试一次；拿到结果就顺手写回池子
    let json = await fetchLingxiBalance(headers)
    if (json?.data === undefined) {
      const uid = /(?:^|;\s*)uid=(\d+)/.exec(cookie)?.[1] ?? String(entry?.label ?? '').replace(/\D/g, '')
      const liveCookie = uid === '' ? undefined : readLingxiLiveCookies().get(uid)
      if (liveCookie !== undefined && liveCookie !== cookie) {
        const liveHeaders = { ...headers, cookie: `${liveCookie}; ${LINGXI_KSO}` }
        const liveBranch = /copilot_server_branch=([^;]+)/.exec(liveCookie)
        if (liveBranch !== null) liveHeaders['x-cc-region'] = liveBranch[1].trim()
        json = await fetchLingxiBalance(liveHeaders)
        if (json?.data !== undefined) {
          entry.credential = { ...(entry.credential ?? {}), cookie: liveCookie }
          doc.__cookieRefreshed = true
          diag(`lingxi ${uid} 用浏览器当前会话续上（文件里的 cookie 已 401）`)
        }
      }
    }
    if (json?.data === undefined) { lingxiRows.push({ id: String(entry.id ?? ''), amount: 0, ok: false }); continue }
    succeeded += 1
    const data = json.data
    const accountId = `lingxi:${String(entry.id ?? '')}`
    // 与引擎 parseBalance 同口径：totel_balance 是总额，bonus_credits 逐笔带到期时间。
    // 一笔都用到期日生成一个 grant，随渠道汇总按到期日合并；无到期日的总额兜底放 15 天后。
    const batches = Array.isArray(data.bonus_credits) ? data.bonus_credits : []
    let covered = 0
    /** 本账号最早到期时刻：切号按「谁先作废先用谁」排 */
    let accountEarliest = 0
    for (const batch of batches) {
      const amount = Number(batch?.balance) || 0
      const expiresAt = toMs(batch?.expire_time)
      if (amount > 0 && expiresAt > nowMs()) {
        grants.push({ source: 'lingxi', amount, expiresAt, accountId })
        covered += amount
        if (accountEarliest === 0 || expiresAt < accountEarliest) accountEarliest = expiresAt
      }
    }
    const total = Number(data.total_balance ?? data.balance) || 0
    lingxiRows.push({ id: String(entry.id ?? ''), amount: total, ok: true, expiresAt: accountEarliest })
    if (total > covered) {
      // 剩余部分（购买包 / 合同包 / 无到期日的赠送）没有确切到期日，兜底一年后，
      // 这样会进「积分」页但在 WARN_DAYS 内不报警，也不会被 live 过滤掉。
      // 灵犀这个接口不带到期日：expiresAt=0 表示未知（面板显示「—」）
      grants.push({ source: 'lingxi', amount: total - covered, expiresAt: 0, accountId })
    }
  }
  if (doc.__cookieRefreshed === true) {
    try {
      const { __cookieRefreshed, ...rest } = doc
      writeFileAtomic(path, JSON.stringify(rest, null, 2))
      diag('lingxi.json 已写回浏览器最新 cookie')
    } catch { /* 写不进去也不影响本轮余额 */ }
  }
  void selfHealGateway('lingxi', lingxiRows)
  return { grants, failed: attempts > 0 && succeeded === 0 }
}

const nowMs = () => Date.now()

// ── 千问办公（qwenwork / qwenwork-intl）：两条凭据来源，按 provider 去重 ──
//   1) 插件设备码登录写的 ~/.dsh/qwenwork-desktop.json / qwenwork-global.json
//      （CLI 与面板「登录新号」都走这条，字段是平铺的 token / user.name）
//   2) .credentials.yaml 里的 llm-qwenwork/<site> 段（credentials 服务的 grant 记录）
// 只认 YAML 会漏掉 CLI 登录的两个站：模型能调，面板却显示未登录、余额 0（实测）。
const QWENWORK_SITES = [
  ['qwenwork', 'qwenwork/cn', 'https://gateway.qwenwork.cn', PATHS.QWENWORK_CN_FILE],
  ['qwenwork-intl', 'qwenwork/intl', 'https://gateway.qwenwork.ai', PATHS.QWENWORK_INTL_FILE],
]
/**
 * 读千问办公凭据：provider / base / token / name / expiresAt。
 *
 * ⚠️ 账号名两条来源必须**同源共用**（这里返回的 name 同时喂 collectQwenwork 与
 * readExternalChannels 拼 accountId）；两边各取一处会让渠道卡有分、账号行空白。
 */
function readQwenworkCredentials() {
  const out = new Map()
  for (const [provider, marker, base, file] of QWENWORK_SITES) {
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const token = typeof doc?.token === 'string' ? doc.token : ''
      if (token === '') continue
      const name = String(doc?.user?.name ?? doc?.user?.username ?? '').trim()
      out.set(provider, { provider, marker, base, token, name, expiresAt: String(doc?.expiresAt ?? '') })
    } catch { /* 文件不存在或坏掉就跳过 */ }
  }
  try {
    const text = readFileSync(PATHS.CREDENTIALS_FILE, 'utf8')
    for (const [provider, marker, base] of QWENWORK_SITES) {
      if (out.has(provider)) continue
      const at = text.indexOf(`llm-${marker}:`)
      if (at < 0) continue
      const seg = text.slice(at, at + 2000)
      const token = /^\s{6}token:\s*(\S+)/m.exec(seg)?.[1] ?? ''
      if (token === '') continue
      // ⚠️ 账号名必须与 readExternalChannels 用**同一个来源**（凭证段里的 user.name）。
      // 采集时若改用它处（如接口返回的 user.name），两边拼出的 accountId 会不一致
      // ⇒ 渠道卡有分、账号行却空白（实测：接口 name=2907 而凭证 name=2907amp）。
      const name = /^\s*name:\s*(.+)$/m.exec(seg)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? ''
      out.set(provider, { provider, marker, base, token, name, expiresAt: /expiresAt:\s*(\S+)/.exec(seg)?.[1] ?? '' })
    }
  } catch { /* 没有就不显示 */ }
  return [...out.values()]
}
function readQwenworkTokens() {
  return readQwenworkCredentials().map((c) => ({ provider: c.provider, base: c.base, token: c.token, name: c.name }))
}
async function collectQwenwork() {
  const grants = []
  for (const site of readQwenworkTokens()) {
    const url = `${site.base}/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing`
    const { ok, json, status } = await request(url, {
      headers: { authorization: `Bearer ${site.token}`, accept: 'application/json' },
    }).catch(() => ({ ok: false }))
    if (!ok) continue
    const n = Number(json?.data?.quota?.remaining ?? json?.data?.quota?.remaining_credits ?? json?.data?.quota?.left)
    // 接口成功但余额为 0 的账号也记一笔（amount=0），让账号行显示「剩 0 分」而不是留空
    if (Number.isFinite(n) && n >= 0) {
      // 千问每站点单账号：账号行 id 是 `${provider}:${name}`。name 必须取
      // **凭证段里的 user.name**（与 readExternalChannels 同源）；接口返回的
      // user.name 可能与它不同（实测接口 2907 / 凭证 2907amp），用它拼 id
      // 会让账号行挂不上积分。凭证没有 name 时才退回接口值。
      const apiName = String(json?.data?.user?.name ?? '')
      const apiUser = String(json?.data?.user?.username ?? '')
      const name = site.name !== '' ? site.name : (apiName !== '' ? apiName : apiUser)
      // 千问配额接口不带到期日。但千问办公国际版每天发 200 分、当天用不完就作废
      // （用户 2026-12-12 说明），所以国际版按「今日 24:00 到期」记，进 30 天积分表；
      // 国内版仍按「无固定到期日」（expiresAt=0）处理。
      const expiresAt = site.provider === 'qwenwork-intl' ? nextUtc8Midnight() : 0
      grants.push({ source: site.provider, amount: n, expiresAt, accountId: name === '' ? undefined : `${site.provider}:${name}` })
    }
  }
  return grants
}

// ── channel-pack 渠道统一采集 ─────────────────────────────────────────────────
// 账号行 id（buddy-xxx）与凭证键（BUDDY_ACCOUNT_xxx）通过 channel-pack/state.json
// 的 credentialRef 精确对应。余额接口都是各渠道私有协议，逐渠道实现；对每个凭证
// 键入参，产出带 accountId 的 grant，账号行据此显示剩余积分。
function readCredentialRefMap() {
  const map = {}
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    for (const account of Array.isArray(doc.accounts) ? doc.accounts : []) {
      const ref = String(account?.credentialRef ?? '')
      const id = String(account?.id ?? '')
      if (ref !== '' && id !== '') map[ref] = id
    }
  } catch { /* 没有就返回空 */ }
  return map
}

/**
 * 某 provider 在账号池里的**全部**账号 id（含没有凭据的空壳）。
 *
 * ⚠️ `account.reorder` 要求 orderedIds 恰好是该 provider 全部账号的一个排列，
 * 少一个就抛「账号列表已变化」（现场：minimax 池里有个空壳号 `4f5cde38`，
 * 凭据文件里没有对应键，采集时不会进 balances —— 只把它排出去必被拒）。
 */
function readPackAccountIds(provider) {
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    return (Array.isArray(doc.accounts) ? doc.accounts : [])
      .filter((a) => a?.provider === provider && typeof a?.id === 'string' && a.id !== '')
      .map((a) => a.id)
  } catch { return [] }
}

/**
 * 账号 token 的权威有效期：channel-pack/state.json 的 expiresAt。
 *
 * 余额接口 403 **不代表登录失效**——商汤的积分接口有独立风控，
 * 现场就是「模型正在用这个账号跑，界面却显示登录失效」。
 * 登录态只认 token 有效期；过期了才算真失效。
 */
function readPackExpiryMap() {
  const map = new Map()
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    for (const account of Array.isArray(doc.accounts) ? doc.accounts : []) {
      const id = String(account?.id ?? '')
      const exp = Number(account?.expiresAt)
      /**
       * ⚠️ **只在真有有效期时才放进表里**（`exp > 0`）。
       *
       * 原先无论有没有都 `set(id, 0)`，而调用方是
       * `expiryMs !== undefined ? (expiryMs > Date.now() ? '' : 'expired') : …`
       * —— `0` 是 defined 且 `0 > now` 为假，于是**所有没写 expiresAt 的账号
       * 一律被判「登录失效」**。现场就是本项目自己那六条：MonkeyCode / 百智云
       * 的凭据是 cookie / 静态 key，本来就没有过期时刻，state.json 里
       * `expiresAt: null` ⇒ 面板显示「3/3 · 3 个登录失效」，而实际上刚签到成功。
       *
       * 正确的权威判据是采集时的 401/403（`authByAccount`）。「不知道有效期」
       * 必须表达成「不在表里」，不能表达成「0」。
       */
      if (id !== '' && Number.isFinite(exp) && exp > 0) map.set(id, exp)
    }
  } catch { /* 读不到返回空 Map */ }
  return map
}

/** 华为云 AK/SK 签名 GET（CodeArts 余额接口必须签）。直接复用引擎的签名器，避免算法漂移。 */
let _huaweiSigner = null
async function huaweiSignedGet(url, credential) {
  try {
    if (_huaweiSigner === null || typeof _huaweiSigner.signedGet !== 'function') {
      // huawei-signer 已搬进本插件 lib/gateway/，不依赖任何外部插件
      const signerPath = join(__dirname, 'gateway', 'lib', 'core', 'huawei-signer.js')
      _huaweiSigner = await import(signerPath)
    }
    const engineCred = {
      accessKeyId: credential.access_key_id,
      secretAccessKey: credential.secret_access_key,
      securityToken: credential.security_token ?? '',
    }
    await throttleHost(hostOf(url))
    const result = await _huaweiSigner.signedGet(
      url, engineCred, undefined, AbortSignal.timeout(RPC_TIMEOUT_MS),
    )
    if (isHostBlockStatus(result.status)) markHostBlocked(hostOf(url), result.status)
    let json
    try { json = JSON.parse(result.text) } catch { /* 非 JSON */ }
    diag(`CodeArts 签名请求 ok=${result.ok} status=${result.status} metrics=${json?.metrics?.length ?? 'NA'} text=${String(result.text ?? '').slice(0, 60)}`)
    return { ok: result.ok, status: result.status, json }
  } catch (error) {
    // 别再吞错误：把真实原因写进日志，否则只能看到「无余额字段」猜不出根因
    diag(`CodeArts 签名异常: ${String(error?.message ?? error).slice(0, 120)}`)
    _huaweiSigner = null
    return { ok: false, status: 0, json: undefined }
  }
}

/** 单个凭证 → 余额数值；返回 null 表示取不到。 */
/**
 * 各渠道余额抓取的**统一兜底出口**（2026-12-09 补）。
 *
 * `fetchChannelCreditInner` 的各分支各自算 amount，写法不统一：
 * qodercn 用 `Math.max(0, ...)` 挡住了负数，而 minimax / loomy / raccoon /
 * codearts 只写 `Number(x) || 0` —— `||` 只能挡 0/NaN/null，**负数会原样漏过去**
 * （实测：`Number('-100') || 0 === -100`）。
 *
 * 一旦上游因为退款/冲正/字段异常返回负数，总额就会变小甚至变负：
 * 面板显示「剩 -100 分」，而 `autoSwitchLowBalance` 拿 amount 判「能不能用」时
 * 负值会被当成「有余额但很少」，判断失真。
 *
 * 与其在 13 个分支里逐个补 `Math.max(0, ...)`（漏一个就复发），
 * 不如在这里统一归一：负数一律归 0，小数统一保留两位。
 * `amount === null` 是「取不到」的语义，必须原样保留，不能变成 0。
 */
function normalizeCreditResult(result) {
  if (result === null || result === undefined) return result
  if (typeof result !== 'object') return result
  if (result.amount === null || result.amount === undefined) return result
  const n = Number(result.amount)
  if (!Number.isFinite(n)) return { ...result, amount: 0 }
  const clamped = Math.max(0, Math.round(n * 100) / 100)
  return clamped === result.amount ? result : { ...result, amount: clamped }
}

async function fetchChannelCredit(provider, credential) {
  return normalizeCreditResult(await fetchChannelCreditInner(provider, credential))
}

async function fetchChannelCreditInner(provider, credential) {
  const token = String(credential?.access_token ?? credential?.security_oauth_token ?? '')
  if (provider === 'raccoon') {
    const { ok, json, status } = await request('https://xiaohuanxiong.com/api/web/points/v1/balance', {
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-org-code': '', 'x-raccoon-language': 'zh', 'x-client-platform': 'web' },
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const n = Number(json?.data?.available_points ?? json?.data?.total)
    return Number.isFinite(n) && n >= 0 ? { amount: n, expiresAt: 0 } : null
  }
  if (provider === 'loomy') {
    const { ok, json, status } = await request('https://loomyad.xunfei.cn/api/v1/points/records?pageNo=1&pageSize=1&recordType=all', {
      headers: { accept: 'application/json', token },
    }).catch(() => ({ ok: false }))
    // ⚠️ 401/403 要带 status 返回，否则采集层只记「取不到」、不登记续签
    // （与 minimax 那次同型缺陷：`return null` 让 needsRefresh 永远收不到条目）。
    if (!ok) {
      if (isAuthStatus(status)) return { amount: null, expiresAt: 0, status }
      return null
    }
    // 业务码非 0 也把原始码记下来，别只留一句「字段缺失」
    if (json?.code !== '000000') {
      diag(`Loomy 余额接口业务拒绝 code=${String(json?.code ?? '')} msg=${String(json?.message ?? '').slice(0, 60)}`)
      return null
    }
    const d = json?.data ?? {}
    /**
     * Loomy 的额度分两层（2026-12-11 实测 `/points/records` 的 data）：
     *   balance          = 5000   ← 累计/长期余额，滚动不过期
     *   dailyBalance     = 5000   ← 每日额度，**当天 24:00(UTC+8) 作废**，次日重置回 5000
     *   availableBalance = 10000  = balance + dailyBalance
     * 以前整笔按 availableBalance 记 expiresAt=0，30 天表里看不到这每天会浪费的
     * 5000 —— 拆两笔后：渠道页合计仍是 10000（同 source 相加不变），30 天表会
     * 列出「今日额度 5000，1 天内作废」，正好当提醒。
     */
    const balance = Number(d.balance) || 0
    const daily = Number(d.dailyBalance) || 0
    const avail = Number(d.availableBalance)
    const total = Number.isFinite(avail) ? avail : balance + daily
    if (!(total >= 0)) return null
    const packs = []
    if (daily > 0) packs.push({ amount: daily, expiresAt: nextUtc8Midnight() })
    if (balance > 0) packs.push({ amount: balance, expiresAt: 0 })
    if (packs.length === 0) return { amount: total, expiresAt: 0 }
    return { amount: total, expiresAt: nextUtc8Midnight(), packs }
  }
  if (provider === 'qodercn') {
    const { ok, json, status } = await request('https://openapi.qoder.com.cn/sash/api/v2/me/usage', {
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'cosy-clienttype': '10', 'user-agent': 'Qoder' },
    }).catch(() => ({ ok: false }))
    // ⚠️ 同上：401/403 必须带 status 返回才能触发自动续签。
    // 企业版（displayMode=enterprise）是**正常200**，无余额数字，仍然返回 null。
    if (!ok) {
      if (isAuthStatus(status)) return { amount: null, expiresAt: 0, status }
      return null
    }
    if (json?.displayMode === 'enterprise') return null // 企业版无余额数字：不标、不写
    const u = json?.qoderUsage ?? {}
    const pos = (x) => Math.max(0, Number(x?.remaining) || 0)
    const n = pos(u.userQuota) + pos(u.addOnQuota) + (Array.isArray(u.dedicatedResourcePackages) ? u.dedicatedResourcePackages.reduce((s, p) => s + pos(p), 0) : 0)
    // 0 也要返回：面板显示「剩 0 分」，而不是当成取不到
    /**
     * Qoder 的 `expiresAt` **不是**可信的到期日（2026-12-13 实测）。
     *
     * 实测报文：`addOnQuota`（充值额度）remaining=100，`expiresAt=253402214400000`
     * —— 那是 **9999-12-31T00:00:00Z**，Qoder 用它表示「永久有效」的占位符。
     *
     * 原实现直接 `expiresAt = exp`，于是这笔额度落到积分页的
     * `expiresAt === 0 || expiresAt > now + 30 天 → 排除` 分支里被**静默丢弃**：
     * 渠道页显示 qodercn 合计 212 分，积分页一行都没有。用户看到的就是
     * 「Qoder 是不是没有 30 天到期的积分」——实际上它是长期额度，本来就不该
     * 进 30 天表，但也不该是被一个假日期排除掉的。
     *
     * 判据用「已知占位符 ∪ 超过 50 年」双保险：只认 9999 一个常量的话，
     * 上游哪天换个表示（比如 9999-12-30 或 2^53）就又会漏；但阈值不能太小，
     * 否则会把真实的远期额度误判成永久。
     */
    const QODER_PERMANENT_EXP = 253402214400000   // 9999-12-31T00:00:00Z
    const rawExp = Number(u.expiresAt) || 0
    const exp = rawExp === QODER_PERMANENT_EXP || rawExp > Date.now() + 50 * 365 * 86400000 ? 0 : rawExp
    return { amount: n, expiresAt: exp }
  }
  if (provider === 'trae') {
    const { ok, json, status } = await request('https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Cloud-IDE-JWT ${token}` },
      body: '{}',
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const n = Number(json?.total_balance ?? json?.balance_summary?.[0]?.total_balance)
    return Number.isFinite(n) && n >= 0 ? { amount: n, expiresAt: 0 } : null
  }
  if (provider === 'codearts') {
    const r = await huaweiSignedGet('https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/statistics/plugin', credential).catch(() => ({ ok: false }))
    if (!r.ok) {
      /**
       * ⚠️ 华为云用 **HTTP 400** 表达「security token 过期」，不是 401/403。
       *
       * 采集侧的续签判据是 `isAuthStatus(status)`，400 落在判据外
       * ⇒ **永远不触发续签**，三个 CodeArts 号卡在过期态反复报
       * 「接口无余额字段」（实测 17:48 每轮都这样，而 14:05→15:10 之间引擎
       * 明明续成功过三个 AK，说明续签本身是通的）。
       * 这里把「过期」归一成 401，让既有的续签链路照常接手。
       */
      const expired = /token.*expired|expired.*token|security token has expired|invalid[_ ]?token|token is expired/i
        .test(String(r.json?.error_msg ?? r.text ?? ''))
      if (expired) {
        diag(`CodeArts security_token 已过期（HTTP ${r.status}），归一为 401 以触发续签`)
        return { amount: null, expiresAt: 0, status: 401 }
      }
      return { amount: null, expiresAt: 0, status: r.status ?? 0 }
    }
    const metrics = Array.isArray(r.json?.metrics) ? r.json.metrics : []
    // 优先按名字取；取不到就退而求其次找第一个带 package_credit_remain 的项
    // （上游改字段名时不至于整块余额直接消失）
    const totalMetric = metrics.find((x) => x?.name === 'usageTotalPackageCredit')
    let n = Number(totalMetric?.package_credit_remain)
    if (!Number.isFinite(n)) {
      const anyHit = metrics.find((x) => x?.package_credit_remain !== undefined)
      n = Number(anyHit?.package_credit_remain)
    }
    if (!Number.isFinite(n)) {
      diag(`CodeArts 余额字段缺失，metrics=${JSON.stringify(metrics.map((x) => x?.name)).slice(0, 120)}`)
      return { amount: null, expiresAt: 0, status: 200 }
    }
    /**
     * ★ CodeArts 的积分**当日有效**，但接口不告诉你哪天到期 —— 只给
     * `package_credit_expiring_amount`（即将作废的金额），不给日期字段。
     *
     * 2026-12-11 实测 `/snap-manager/v1/statistics/plugin` 的完整响应：
     *   package: { spec_code, status, package_name_cn/en, package_url, features,
     *              package_features, is_token_package, is_credit_package }
     *   → **没有任何 expiresAt / end_time / cycle 字段**；顶层只有
     *     `start_date`、`end_date`（那是统计区间，不是积分有效期）。
     *   积分指标里 `package_credit_expiring_amount` == `package_credit_remain`
     *   （350 总量 = 注册奖励 300 已用完 + 当天签到 50，用完即止）。
     *
     * 后果：这里一直 `return { amount, expiresAt: 0 }`，而 30 天积分表只收
     * `expiresAt > 0` 的笔（见 `soon` / `soonGrants` 的过滤条件），于是
     * **CodeArts 永远不出现在「30 天内将作废」表里**，用户看到「每天只有一天」
     * 却查不到钱在哪 —— 这正是本条的现场。
     *
     * 修法：上游既然说「这 n 分即将作废」且没有别的到期日来源，就把到期时刻
     * 落到**今天结束（UTC+8 24:00）**。这不是臆造：`expiring_amount` 就是它
     * 自己给出的「本周期将失效」的金额，本周期是自然日。
     * ⚠️ 只有 `expiring_amount > 0` 时才这么做；字段缺失或为 0 仍按「无固定到期日」
     * （`expiresAt: 0`）返回，不凭空造一个日期出来。
     */
    // CodeArts 接口没有到期日字段（只有 expiring_amount，且实测积分会累积、
    // 并不是「当日清零」），既拿不到准确到期日、它也不属于每日作废的渠道 ——
    // 按「无固定到期日」处理（expiresAt=0），不进 30 天积分表
    // （用户 2026-12-12 明确要求把 CodeArts 从积分表里去掉）。
    return { amount: n, expiresAt: 0 }
  }
  if (provider === 'minimax') {
    // page_size=1000 服务端返回 400 internal error，实测 ≤100 正常
    const { ok, json, status } = await request('https://agent.minimax.cn/minimax-cloud/api/v1/credit/details?page_size=100', {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    }).catch(() => ({ ok: false }))
    // ⚠️ **401/403 必须原样带回 status**，不能直接 `return null`。
    //
    // 采集层（collectChannelPack 的 jobs）只对「返回对象且 status 是 401/403」的
    // 结果 push needsRefresh；`return null` 只记一条「取不到（接口失败或字段缺失）」，
    // **永远不触发 autoRefreshAccounts**。实测 2026-12-09 08:01：
    // 三个 minimax 号里两个 token 在 07:47 到期，之后每轮都 401，run.log 里
    // 一条「自动续签 minimax」都没有（同期 CodeArts 8 条全在），面板上 minimax
    // 整渠道静默失联、余额从 1200.79 掉到 400 也不自愈。
    // CodeArts 分支早就为同一个坑把「过期」归一成 401（见上），这里补齐。
    if (!ok) {
      if (isAuthStatus(status)) return { amount: null, expiresAt: 0, status }
      return null
    }
    if (json?.base_resp?.status_code !== undefined && json.base_resp.status_code !== 0) {
      // 业务侧拒绝（非 HTTP 层）也把真实错误码写出来，否则只能看到「字段缺失」猜不出根因
      diag(`MiniMax 余额接口业务拒绝 status_code=${json.base_resp.status_code} status_msg=${String(json.base_resp.status_msg ?? '').slice(0, 80)}`)
      return null
    }
    // 实测响应是 {details,total_count,base_resp}，details 在**顶层**；
    // 早先只读 json.data.details，取不到就累加成 0，面板一直显示「剩 0 分」。
    // 两种形状都兼容（channel-pack 侧是 unwrap 过的信封）。
    const list = Array.isArray(json?.details) ? json.details
      : Array.isArray(json?.data?.details) ? json.data.details
        : []
    let total = 0
    for (const item of list) {
      total += Number(item?.remaining_amount) || 0
    }
    // 0 也返回（不是 null），让面板显示「剩 0 分」
    // 到期日取**还有余额的那一笔**里最早的一个（真实值，不做兜底）。
    // ⚠️ 不能在全部笔上取最小：已烧完（remaining=0）的旧笔到期更早，
    // 混进来会让这个号的「到期日」看起来比实际更早，跨号排序就排错了
    // （实测 minimax：5B4181D2 有余额那笔到 01-06，已烧完的旧笔到 01-04）。
    let soonest = 0
    for (const item of list) {
      const remaining = Number(item?.remaining_amount) || 0
      if (remaining <= 0) continue
      const exp = Number(item?.expire_at_ms) || 0
      if (exp > 0 && (soonest === 0 || exp < soonest)) soonest = exp
    }
    return { amount: Math.round(total * 100) / 100, expiresAt: soonest }
  }
  if (provider === 'lobsterai') {
    const { ok, json, status } = await request('https://lobsterai-server.youdao.com/api/user/profile-summary', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', 'User-Agent': 'LobsterAI/0.1.0' },
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    let total = 0
    for (const item of Array.isArray(json?.data?.creditItems) ? json.data.creditItems : []) {
      total += Number(item?.creditsRemaining) || 0
    }
    return Number.isFinite(total) ? { amount: total, expiresAt: 0 } : null
  }
  if (provider === 'buddy' || provider === 'workbuddy') {
    /**
     * ⚠️ 头必须**全部**带上，缺一个就 403 `code:10085 请求不合法`。
     * 2026-12-07 实测：只带 x-domain/x-product/x-product-code/x-user-id 时
     * 三个 buddy 号**全部 403**，于是它们从来没进过采集、也就永远不参与切号
     * （面板上三个号一片空白，实际一直在用池里第一个）。
     * 补上 X-Enterprise-Id / X-Tenant-Id / User-Agent 后返回 code:0 与 12 条 Accounts。
     */
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'x-product': 'SaaS',
      // buddy 用 codebuddy，workbuddy 用自己的 productCode（pack 里两个 product 不同）
      'x-product-code': provider === 'workbuddy' ? 'workbuddy' : 'codebuddy',
      'user-agent': 'CodeBuddyIDE/1.106.1',
    }
    if (credential?.domain) headers['x-domain'] = credential.domain
    if (credential?.user_id) headers['x-user-id'] = credential.user_id
    if (credential?.enterprise_id) {
      headers['x-enterprise-id'] = credential.enterprise_id
      headers['x-tenant-id'] = credential.enterprise_id
    }
    const { ok, json, status } = await request('https://copilot.tencent.com/v2/billing/meter/get-user-resource', {
      method: 'POST', headers, body: '{}',
    }).catch(() => ({ ok: false }))
    if (!ok) return { amount: null, expiresAt: 0, status: status || 0 }
    const accounts = json?.data?.Response?.Data?.Accounts ?? json?.data?.accounts ?? []
    let total = 0
    /** 还有余额的那些包的最早到期时刻（ExpiredTime 为空 = 永久/未给，跳过） */
    let soonest = 0
    for (const a of Array.isArray(accounts) ? accounts : []) {
      const n = Number(a?.CapacityRemain ?? a?.CycleCapacityRemain ?? a?.capacityRemain) || 0
      if (n <= 0) continue
      total += n
      const raw = String(a?.ExpiredTime ?? '').trim()
      if (raw === '') continue
      const ms = Date.parse(raw.replace(' ', 'T'))
      if (Number.isFinite(ms) && (soonest === 0 || ms < soonest)) soonest = ms
    }
    return total > 0 ? { amount: total, expiresAt: soonest } : null
  }
  return null
}

async function collectChannelPack(onlyProviders = null, force = false) {
  const creds = readCredentials()
  const refMap = readCredentialRefMap()
  const grants = []
  const providers = PACK_PROVIDERS.filter((p) => onlyProviders === null || onlyProviders.has(p))
  /** 按 provider 分组：组内串行（同渠道账号顺序请求），组间并行。 */
  const byProvider = new Map(providers.map((p) => [p, []]))
  /** 采集时发现 401/403/超时的账号：稍后统一自动续签。 */
  const needsRefresh = []
  /** 每个账号的余额：用于「积分不足自动切到有分的账号」。 */
  const balances = []
  for (const provider of providers) {
    const prefix = `${provider.toUpperCase()}_ACCOUNT_`
    const jobs = byProvider.get(provider)
    for (const [key, credential] of Object.entries(creds)) {
      if (!key.startsWith(prefix) || credential === null || typeof credential !== 'object') continue
      const accountId = refMap[key]
      if (accountId === undefined) continue // 凭证没对应到账号行就跳过，避免余额挂不上
      jobs.push(async () => {
        // 账号级限额（③）：后台采集超限就跳过，不打上游；用户动作带 force，永远放行
        if (!allowUpstream(provider, accountId, force)) {
          diag(`余额 ${provider}/${accountId}: 已达采集限额，跳过本轮`)
          return
        }
        let value
        try {
          value = await fetchChannelCredit(provider, credential)
        } catch (error) {
          const msg = String(error?.message ?? error)
          // 防风控冷却中：静默跳过本轮，不打上游、不记失败、不触发续签
          if (msg.startsWith('host-cooldown')) { diag(`余额 ${provider}/${accountId}: 域名冷却中，跳过`); return }
          diag(`余额 ${provider}/${accountId} 异常: ${msg.slice(0, 80)}`)
          // 【统一判据】只按 errors.mjs 分类，不再用 /401|403|timeout/ 正则：
          // 那个正则漏掉了 CodeArts 的「400 + token expired」写法（续签永远不触发），
          // 又把「timeout」也算成需要续签（网络抖动时白打一次续签接口）。
          if (ERR.shouldRefreshCredential(ERR.classify({ error }).kind) || ERR.classify({ error }).kind === ERR.ErrorKind.TRANSPORT) {
            needsRefresh.push({ provider, accountId })
          }
          return
        }
        // 接口明确拒绝也要续签（401 与 403 都试一次；403 可能是真吊销、也可能是风控）
        if (value !== null && typeof value === 'object' && ERR.shouldRefreshCredential(ERR.kindOfStatus(value.status))) {
          needsRefresh.push({ provider, accountId })
          // ⚠️ 但**不标记登录失效**：403 是余额接口自己的风控（商汤就是模型能用但积分 403）。
          // 登录态只由 token 有效期判定，见 authFromExpiry。
        }
        if (value !== null && typeof value === 'object' && value.amount === null) {
          // 401/403 时 amount 也是 null，但原因不是「字段缺失」而是登录态失效：
          // 分开记日志，否则面板排障时看到「无余额字段」会往解析逻辑上查错方向。
          if (ERR.shouldRefreshCredential(ERR.kindOfStatus(value.status))) {
            diag(`余额 ${provider}/${accountId}: 登录态被拒（HTTP ${value.status}），已登记自动续签`)
          } else {
            diag(`余额 ${provider}/${accountId}: 接口无余额字段`)
          }
          return
        }
        if (value === null) { diag(`余额 ${provider}/${accountId}: 取不到（接口失败或字段缺失）`); return }
        if (value === undefined) { diag(`余额 ${provider}/${accountId}: 返回 undefined`); return }
        // 值为 0 也记一条（amount=0），让面板显示「剩 0 分」而不是留空。
        // expiresAt 用接口给的**真实**到期时刻；拿不到就是 0（面板显示「—」），
        // 不再拿「一年后」兜底——那是假数据。
        markAuth(accountId, 'ok')
        /**
         * 支持拆笔（`packs`）：Loomy 的每日额度当天作废、长期余额滚动，
         * 必须分两笔写才能让 30 天表显示「今日额度 1 天内作废」。渠道页合计
         * 按 source 相加，拆笔不影响总数（MKBZ 已用同一套）。
         */
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          diag(`余额OK ${provider}/${accountId} = ${value.amount}（拆 ${value.packs.length} 笔：${value.packs.map((x) => `${x.amount}@${x.expiresAt > 0 ? dayKey(x.expiresAt) : '长期'}`).join(' + ')}）`)
          for (const pack of value.packs) {
            grants.push({ source: provider, amount: pack.amount, expiresAt: pack.expiresAt ?? 0, accountId })
          }
        } else {
          diag(`余额OK ${provider}/${accountId} = ${value.amount}`)
          grants.push({ source: provider, amount: value.amount, expiresAt: value.expiresAt ?? 0, accountId })
        }
        // expiresAt 一并带上：跨号切换要按「谁先过期先用谁」排（用户 2026-12-07 口径）
        let earliest = Number(value.expiresAt) || 0
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          for (const pack of value.packs) {
            const pe = Number(pack.expiresAt) || 0
            if (pe > 0 && (earliest === 0 || pe < earliest)) earliest = pe
          }
        }
        balances.push({ provider, accountId, amount: value.amount, expiresAt: earliest })
      })
    }
  }
  // 分组并发（0.6.2）：以前是全局 4 个一批，19 个账号混在一起排队，
  // 一轮要 20 多秒。现在每个 provider 一个 worker，组内串行、组间并行——
  // 同一域名的 2.5 秒最小间隔仍由 throttleHost 保证，不会打乱防风控节奏，
  // 但不同渠道之间不用互相等了。实测总时长从 ~25 秒降到 ~10 秒。
  // （并发上限 MAX_PARALLEL_PROVIDERS 在模块级定义，见那里的注释）
  const groups = [...byProvider.values()].filter((tasks) => tasks.length > 0)
  let cursor = 0
  const worker = async () => {
    while (cursor < groups.length) {
      const tasks = groups[cursor++]
      for (const task of tasks) await task()
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_PROVIDERS, groups.length) }, worker))
  // 采集完了：把三类自愈动作跑掉（不阻塞本轮结果，下一轮采集就能看到效果）
  // 防空壳要读整个账号池，只在全量采集时扫，部分采集时跳过省一次磁盘读。
  if (onlyProviders === null) void sweepOrphanAccounts()
  void autoRefreshAccounts(needsRefresh)
  void autoSwitchLowBalance(balances)
  return grants
}

/**
 * MonkeyCode（国内/国际）与百智云的本地采集：插件直连上游钱包接口，
 * 不发 `/api/jet-hub` RPC —— 这两家的余额与签到从此不依赖那个插件。
 *
 * 形状与 collectChannelPack 保持一致：每笔余额带 accountId，
 * 既汇总到渠道行，也显示到账号行；401/403 记下来交给 autoRefreshAccounts。
 *
 * ⚠️ 缺 `session_cookie` 的账号（只填了 API Key）不打上游：两家的钱包与签到
 * 接口只认网页登录态，硬打必是 401，白烧一次请求还容易被风控。
 * 这类账号记 `noSession`，面板显示「未登录」而不是「失效」。
 */
async function collectMkbz(onlyProviders = null, force = false) {
  const creds = readCredentials()
  /** accountId ↔ credentialRef 的对应关系（凭据推导，见 readMkbzPoolAccounts）。 */
  const refMap = mkbzRefMap()
  const grants = []
  const providers = GROUP_SOURCES.mkbz.filter((p) => onlyProviders === null || onlyProviders.has(p))
  // 入口诊断：余额一直不显示时，先看这一步有没有数（空的就说明账号没被认出来）
  diag(`采集 mkbz 开始：provider=${providers.join('/')} 凭据键=${Object.keys(creds).length} 已识别账号=${Object.keys(refMap).length}`)
  const byProvider = new Map(providers.map((p) => [p, []]))
  const needsRefresh = []
  const balances = []
  for (const provider of providers) {
    const prefix = `${provider.toUpperCase()}_ACCOUNT_`
    const jobs = byProvider.get(provider)
    for (const [key, credential] of Object.entries(creds)) {
      if (!key.startsWith(prefix) || credential === null || typeof credential !== 'object') continue
      const accountId = refMap[key]
      if (accountId === undefined) continue
      jobs.push(async () => {
        if (!MKBZ.hasSession(credential)) {
          diag(`余额 ${provider}/${accountId}: 无会话 cookie，跳过（签到需网页登录态）`)
          return
        }
        // 账号级限额（③）：放在会话检查之后，没会话的号不消耗配额
        if (!allowUpstream(provider, accountId, force)) {
          diag(`余额 ${provider}/${accountId}: 已达采集限额，跳过本轮`)
          return
        }
        let value
        try {
          // 注入 throttledFetch：让 MonkeyCode/百智云 的余额请求也走同域名串行
          // + 2.5 秒间隔 + 冷却，不再绕过防风控直连上游。
          value = await MKBZ.fetchCredit(provider, credential, mkbzDeps(provider))
        } catch (error) {
          const msg = String(error?.message ?? error)
          if (msg.startsWith('host-cooldown')) { diag(`余额 ${provider}/${accountId}: 域名冷却中，跳过`); return }
          diag(`余额 ${provider}/${accountId} 异常: ${msg.slice(0, 80)}`)
          // 【统一判据】同上一处：分类统一走 errors.mjs
          {
            const k = ERR.classify({ error }).kind
            if (ERR.shouldRefreshCredential(k) || k === ERR.ErrorKind.TRANSPORT) needsRefresh.push({ provider, accountId })
          }
          return
        }
        /**
         * 401/403：先试「从本机容器同步会话」，再谈重新登录。
         *
         * 这两家的 cookie 没有 refresh 接口，但用户在微信 / 分身 / Via 里往往
         * 还登录着同一站点，那些容器的 cookie 是被各自续期的。所以文件里的
         * 会话失效时，先按容器取一份新的顶上 —— 成功就**只重试一次**，
         * 并把这轮标记成「已同步」，不再推给 autoRefreshAccounts（那边对
         * cookie 型渠道本来就是空转）。
         */
        if (value !== null && typeof value === 'object' && (isAuthStatus(value.status))) {
          const live = syncLiveCookiesFor(provider)
          if (live !== undefined && live.cookie !== String(credential.session_cookie ?? '')) {
            try {
              const retry = await MKBZ.fetchCredit(provider, { ...credential, session_cookie: live.cookie }, mkbzDeps(provider))
              if (retry !== null && typeof retry === 'object' && !isAuthStatus(retry.status)) {
                value = retry
                credential.session_cookie = live.cookie
                diag(`余额 ${provider}/${accountId}: 文件里的会话已 401，用容器会话续上（${live.source.split('/').slice(-3).join('/')}）`)
              } else {
                diag(`余额 ${provider}/${accountId}: 容器会话同样被拒，需重新登录`)
              }
            } catch { /* 重试失败按原样往下走 */ }
          }
          if (value !== null && typeof value === 'object' && (isAuthStatus(value.status))) {
            needsRefresh.push({ provider, accountId })
            diag(`余额 ${provider}/${accountId}: 登录态被拒 HTTP ${value.status}`)
            return
          }
        }
        if (value === null || value.amount === null || !Number.isFinite(value.amount)) {
          // ⚠️ 三种「取不到」必须分开记，否则排查方向完全跑偏：
          //   · 网络/证书不通 —— 与会话无关，带出底层原因（超时、CERT_HAS_EXPIRED 等）
          //   · 会话失效（401/403）—— 要重新登录
          //   · 真的没有积分字段 —— 上游改版
          // ⚠️ 以前这里一律写「需 VPN 走海外出口」：2026-12-08 实测 monkeycode-ai.com
          // 证书过期（Let's Encrypt，阿里云杭州站），被这句文案误判成需要代理。
          if (value?.netFail === true) {
            const why = String(value?.netFailText ?? '').replace(/\s+/g, ' ').trim().slice(0, 140)
            diag(`余额 ${provider}/${accountId}: 平台接口连不通（网络或证书异常，不是账号失效）${why === '' ? '' : `：${why}`}`)
            return
          }
          diag(`余额 ${provider}/${accountId}: 取不到（接口无积分字段）`)
          return
        }
        markAuth(accountId, 'ok')
        /**
         * 百智云拆成两笔记账（每日临时 + 充值长期），MonkeyCode 一笔。
         *
         * ⚠️ 拆开后渠道页合计不变：`creditsByProvider` 把同一 source 的所有
         * grant **相加**（100 + 500 = 600），600 分照旧显示；而积分页按
         * `expiresAt > 0` 筛，会列出那 100 分（明天 UTC+8 零点作废）。
         * 合成一笔写 expiresAt=0 的话，这 100 分在积分页永远不出现。
         */
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          diag(`余额OK ${provider}/${accountId} = ${value.amount}（拆 ${value.packs.length} 笔：${value.packs.map((x) => `${x.amount}@${x.expiresAt > 0 ? dayKey(x.expiresAt) : '长期'}`).join(' + ')}）`)
          for (const pack of value.packs) {
            grants.push({ source: provider, amount: pack.amount, expiresAt: pack.expiresAt ?? 0, accountId })
          }
        } else {
          diag(`余额OK ${provider}/${accountId} = ${value.amount}`)
          grants.push({ source: provider, amount: value.amount, expiresAt: value.expiresAt ?? 0, accountId })
        }
        // daily/permanent 一并带上：跨号切换要按「每日是否还有」排，合计判不出来
        // expiresAt 也带上：该账号**最早**一笔的到期时刻（packs 逐笔取最小），
        // 切号按「谁先作废先用谁」排（用户 2026-12-07 口径）。
        let earliest = Number(value.expiresAt) || 0
        if (Array.isArray(value.packs) && value.packs.length > 0) {
          for (const pack of value.packs) {
            const pe = Number(pack.expiresAt) || 0
            if (pe > 0 && (earliest === 0 || pe < earliest)) earliest = pe
          }
        }
        balances.push({
          provider,
          accountId,
          amount: value.amount,
          expiresAt: earliest,
          daily: typeof value.daily === 'number' ? value.daily : undefined,
          permanent: typeof value.permanent === 'number' ? value.permanent : undefined,
        })
      })
    }
  }
  const groups = [...byProvider.values()].filter((tasks) => tasks.length > 0)
  let cursor = 0
  const worker = async () => {
    while (cursor < groups.length) {
      const tasks = groups[cursor++]
      for (const task of tasks) await task()
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_PROVIDERS, groups.length) }, worker))
  void autoRefreshAccounts(needsRefresh)
  void autoSwitchLowBalance(balances)
  // ⚠️ 带上本轮**实际采集**的 provider 列表：部分采集（如只展开 MonkeyCode）时
  // 本组只采了一个渠道，调用方若把整组都算成「已替换」，另外两个渠道的旧余额
  // 会被清掉 —— 现场表现是「展开某个渠道后，别的渠道积分整块消失」。
  return { grants, touchedProviders: providers }
}

/**
 * 自动续签：对采集时被 401/403/超时打回的账号调一次 `account.refresh`。
 *
 * 只在**同一账号 10 分钟内不重复尝试**，避免 token 真的坏了时每 20 秒打一次上游。
 *
 * ⚠️ **必须带 `force: true`**：这里的条目全部来自「上游真实接口回了 401/403」，
 * 那说明本地 `expires_at` 已经不可信（上游能提前吊销 token、多设备顶号、
 * 风控都会让「本地以为还剩 11 小时」的 token 当场失效）。不带 force 时
 * `refreshAccountWithReconcile` 会按 lead-time 判据认为「还没到期、不用续」，
 * 直接返回 false 且**不改凭据**，而 RPC 层旧口径把这算作 `ok: true` ——
 * 于是日志写「自动续签成功」、实际什么都没做，渠道一直 401
 * （实测 2026-12-09 08:15 minimax 两个号）。
 */
const refreshTriedAt = new Map()
async function autoRefreshAccounts(list) {
  const seen = new Set()
  for (const item of list) {
    const key = `${item.provider}/${item.accountId}`
    if (seen.has(key)) continue
    seen.add(key)
    const last = refreshTriedAt.get(key) ?? 0
    if (Date.now() - last < 10 * 60_000) continue
    refreshTriedAt.set(key, Date.now())
    try {
      // MonkeyCode / 百智云：凭据是长期 API Key + 网页 cookie，**没有 refresh 端点**
      // （state.json 里 refreshable=false）。对它们调 account.refresh 只会白发一次
      // RPC，Jet Hub 停用后更是直接报错 —— 401 的真实解法是重新浏览器登录。
      if (MKBZ.isLocalMkbzProvider(item.provider)) {
        diag(`自动续签 ${key}: 该渠道凭据不可续签，需重新登录补 cookie`)
        continue
      }
      const r = await callChannelPack('account.refresh', { accountId: item.accountId, force: true }, 30_000)
      if (r?.error?.code === 'not-ready') { refreshTriedAt.delete(key); continue }
      if (r?.ok !== true) {
        diag(`自动续签 ${key}: 失败 ${String(r?.error?.message ?? '').slice(0, 50)}`)
        continue
      }
      // 三种结局分开写，别再让「判据说不用续」冒充「续签成功」
      const refreshed = r?.value?.refreshed
      if (refreshed === false) diag(`自动续签 ${key}: 未执行（判据认为无需续期，凭据未改动）`)
      else if (refreshed === true) diag(`自动续签 ${key}: 成功（已换新 token 并落盘）`)
      else diag(`自动续签 ${key}: 成功`)
    } catch (error) {
      diag(`自动续签 ${key} 异常: ${String(error?.message ?? error).slice(0, 60)}`)
    }
  }
}

/**
 * 防空壳：credentialRef 指向不存在的凭证 = 登录失败/凭证被清的残留壳。
 * 表现是「已接入」却永远采不到分、还占着账号数。建号 10 分钟内的不动
 * （登录流程可能还在跑），超期就调 account.delete 回收。
 */
const shellSweepAt = new Map()
/**
 * 连续判定为空壳的次数：只看一次不动手，防瞬时读盘抖动误删。
 *
 * ⚠️ **必须落盘**（2026-12-09 修）。原先这是个纯内存 Map，而它的用途是
 * 「连续 2 轮命中才删」—— 引擎一重启计数就归零，永远凑不满。
 * 实测：minimax-b46a0f20（08:23 建）、4be0d3ee（08:24 建）、
 * lobsterai-db2985c6（08:28 建）三个空壳，在 08:32 / 08:36 / 08:42 / 08:47
 * 四次重启之间始终回收不掉；而 15 分钟宽限期（要等到 08:38 之后）与
 * 「每轮全量采集约 5 分钟」叠加，使一个进程根本没机会跑满 2 轮。
 * 只有今早 08:13 那次成功（进程恰好存活够久）能回收。
 *
 * 落盘后：计数跨重启累计，重启不丢；空壳被删时从盘上移除该条。
 * 文件损坏/读不到时当作空表（退化为原来的内存行为，不会批量误删）。
 */
const SHELL_SEEN_FILE = () => PATHS.SHELL_SEEN_FILE

/** 真实读盘（仅 sweepOrphanAccounts 内部用；失败一律当空表）。 */
function loadShellSeen() {
  try {
    const doc = JSON.parse(readFileSync(SHELL_SEEN_FILE(), 'utf8'))
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return new Map()
    const out = new Map()
    for (const [id, n] of Object.entries(doc)) {
      const count = Number(n)
      if (typeof id === 'string' && id !== '' && Number.isFinite(count) && count > 0) out.set(id, count)
    }
    return out
  } catch {
    return new Map()
  }
}

/** 写盘（失败只记日志，不影响本轮判定）。 */
function saveShellSeen(map) {
  try {
    mkdirSync(PATHS.HUB_DIR, { recursive: true })
    const obj = {}
    for (const [id, n] of map) obj[id] = n
    const tmp = `${SHELL_SEEN_FILE()}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    renameSync(tmp, SHELL_SEEN_FILE())
  } catch (error) {
    diag(`防空壳计数写盘失败（不影响本轮）：${String(error?.message ?? error).slice(0, 60)}`)
  }
}

const shellSeen = new Map()
let shellSeenLoaded = false
/** 惰性载入：第一次用到时从盘上恢复，避免模块加载期就读盘。 */
function shellSeenMap() {
  if (!shellSeenLoaded) {
    shellSeenLoaded = true
    for (const [id, n] of loadShellSeen()) shellSeen.set(id, n)
  }
  return shellSeen
}
let shellSweepInflight = false
async function sweepOrphanAccounts() {
  if (shellSweepInflight) return
  shellSweepInflight = true
  try {
    let doc
    try {
      doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    } catch { return }
    const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
    if (accounts.length === 0) return

    // 硬保护 1：凭证必须读得到。readCredentials() 在文件读失败时返回空对象，
    // 那会让**每个**账号都判成空壳——一次抖动就把账号池全删了。
    const creds = readCredentials()
    const credKeyCount = Object.keys(creds).length
    if (credKeyCount === 0) {
      diag('防空壳：凭证读不到（0 键），本轮跳过')
      return
    }
    // 硬保护 2：判空壳的比例超过一半，说明多半是凭证文件异常而不是真的一堆壳，
    // 这种时候一律不动手，只记日志。
    const now = Date.now()
    const candidates = []
    for (const account of accounts) {
      const ref = String(account?.credentialRef ?? '')
      if (ref !== '' && !(ref in creds)) candidates.push(account)
    }
    if (candidates.length === 0) {
      // 本轮没有任何空壳：清空计数（含盘上文件），下次出现重新开始累计
      const seen = shellSeenMap()
      if (seen.size > 0) {
        seen.clear()
        saveShellSeen(seen)
      }
      return
    }
    if (candidates.length * 2 > accounts.length) {
      diag(`防空壳：${candidates.length}/${accounts.length} 个判为壳，比例过高，疑似凭证文件异常，不动手`)
      return
    }

    for (const account of candidates) {
      const id = String(account?.id ?? '')
      if (id === '') continue
      // 正在走登录流程（未结束）的账号：ref 还没落盘是正常的，别删。
      if (loginFlow !== null && loginFlow !== undefined
          && loginFlow.done !== true
          && String(loginFlow.accountId ?? '') === id) continue
      // 宽限期 15 分钟：pack 自己的登录超时是 10 分钟，等它先超时回收，
      // 避免和正在进行的登录抢删同一个号。
      const createdAt = Number(account?.createdAt) || 0
      if (createdAt > 0 && now - createdAt < 15 * 60_000) continue
      const seenMap = shellSeenMap()
      const seen = (seenMap.get(id) ?? 0) + 1
      seenMap.set(id, seen)
      // 立即落盘：计数必须跨重启累计，否则「连续 2 轮」永远凑不满（见 shellSeen 注释）
      saveShellSeen(seenMap)
      // 硬保护 3：连续 2 轮都判为空壳才删（原为 3 轮）。
      // 凭据缺失是**确定性事实**，不是读盘抖动——抖动已由硬保护 1（凭证 0 键跳过）
      // 和硬保护 2（比例 >50% 跳过）挡住。全量采集 10 分钟一次，3 轮等于半小时
      // 才回收一个空壳，期间它一直占着账号数、还可能被 reorder 校验当成"必须包含"。
      if (seen < 2) continue
      const last = shellSweepAt.get(id) ?? 0
      if (now - last < 5 * 60_000) continue
      shellSweepAt.set(id, now)
      try {
        // MonkeyCode / 百智云：账号登记在 jet-hub 表里，本地删这一条即可，不发 RPC。
        if (MKBZ.isLocalMkbzProvider(String(account?.provider ?? ''))) {
          if (MKBZ.deleteAccount(id, mkbzPoolState())) {
            const m = shellSeenMap(); if (m.delete(id)) saveShellSeen(m)
            diag(`防空壳：回收 ${account?.provider ?? ''}/${id} 已删除（本地）`)
          } else {
            diag(`防空壳：${id} 删除失败（写盘）`)
          }
          continue
        }
        const r = await callChannelPack('account.delete', { accountId: id }, 20_000)
        if (r?.ok === true) {
          const m = shellSeenMap(); if (m.delete(id)) saveShellSeen(m)
          diag(`防空壳：回收 ${account?.provider ?? ''}/${id} 已删除`)
        } else {
          diag(`防空壳：${id} 删除失败 ${String(r?.error?.message ?? '').slice(0, 40)}`)
        }
      } catch (error) {
        diag(`防空壳：${id} 删除异常 ${String(error?.message ?? error).slice(0, 60)}`)
      }
    }
  } finally {
    shellSweepInflight = false
  }
  // 顺手清理限额表里「账号已不在池里」的残留条目
  pruneAccountLimits()
}

/**
 * 清理 `account-limits.json` 里属于 **channel-pack 池管辖**、但账号已经不在池里的
 * 条目（2026-12-09 补）。
 *
 * 为什么要清：`allowUpstream` 每轮采集都会给账号写计数，而删除账号
 * （防空壳回收 / 用户手动删）从不反向清理 ⇒ 条目只增不减。实测已积累
 * `minimax/minimax-c2e552e3`、`minimax/minimax-ac4fc34e` 两个已删空壳的记录。
 *
 * 危害有两层：
 *   ① 文件无限增长（虽然单条很小，但属同类隐患）；
 *   ② **更实质的**：账号 id 若被复用（重建同名账号），新号会直接继承旧号的
 *      计数，一上来就可能撞上「已达采集限额」——表现是新加的号永远采不到分。
 *
 * ⚠️ 只清 channel-pack 管的 provider（buddy/codearts/lobsterai/loomy/minimax/
 *    qodercn/raccoon/trae）：mkbz / meoo / lingxi 的账号不在 state.json 里，
 *    不能拿池子做判据，否则会把活账号的记录全删了。
 */
function pruneAccountLimits() {
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    const poolProviders = new Set((Array.isArray(doc.accounts) ? doc.accounts : [])
      .map((a) => String(a?.provider ?? '')).filter(Boolean))
    if (poolProviders.size === 0) return
    const live = new Set((Array.isArray(doc.accounts) ? doc.accounts : [])
      .map((a) => `${a?.provider}/${a?.id}`))
    const table = loadAccountLimits()
    let removed = 0
    for (const key of [...table.keys()]) {
      const provider = key.split('/')[0]
      // 只管池内 provider；外部渠道（mkbz/meoo/lingxi）的账号不在这里
      if (!poolProviders.has(provider)) continue
      if (live.has(key)) continue
      table.delete(key)
      removed += 1
    }
    if (removed > 0) {
      accountLimitsDirty = true
      scheduleLimitFlush()   // 与 allowUpstream 的正常路径同规格：置脏后必须调度落盘，否则删号后限额条目不落盘，账号 id 复用时新号继承旧计数
      diag(`限额表清理：移除 ${removed} 条已不在池里的账号记录`)
    }
  } catch { /* state.json 读不到就跳过，不影响主流程 */ }
}

/**
 * 积分不足自动切换：同一渠道里，如果排在最前的账号余额已经耗尽、
 * 而有别的账号还有分，就把有分的排到前面（`account.reorder`）。
 *
 * 只在「首位确实为 0 且存在有分账号」时才动顺序，避免打乱用户手动排的序。
 */
const switchTriedAt = new Map()
async function autoSwitchLowBalance(list) {
  const byProvider = new Map()
  for (const b of list) {
    const arr = byProvider.get(b.provider) ?? []
    arr.push(b)
    byProvider.set(b.provider, arr)
  }
  for (const [provider, rows] of byProvider) {
    if (rows.length < 2) continue
    const key = provider
    const last = switchTriedAt.get(key) ?? 0
    if (Date.now() - last < 5 * 60_000) continue

    /**
     * 两级消耗规则（用户定的）：
     *
     *   ① 号内：每日积分 → 永久积分。百智云服务端本来就这么扣（实测：
     *      别无所求 temporary 先烧到 0，之后 permanent 才从 268 一路降），
     *      客户端改不了也不需要改。
     *   ② 跨号：**只要还有任何号留着每日积分，就先烧那个号**（每日积分
     *      今晚 00:00 UTC+8 作废，永久积分不会）；所有号的每日都烧完后，
     *      才进入永久阶段 —— 烧穿一个号（永久到 0）再切下一个。
     *
     * ⚠️ 两个阶段判「首位还能不能用」的**口径不同**，这是这段的要害：
     *   · 每日阶段：只看首位的**每日**余额。原先用「合计 > 0」判，于是
     *     别无所求（每日 0 + 永久 251）永远算「有分」，永远占着首位，
     *     另两个号那 200 分每日积分整晚干等到作废 —— 现场就是
     *     「状态条 200 分不动」「百智云积分不更新」。
     *   · 永久阶段：看首位的**永久**余额，> 0 就不动（烧穿它），
     *     到 0 才切下一个。这里不能反过来按余额降序排，否则变成
     *     「谁多先用谁」= 均衡消耗，不是用户要的「用到 0 再切」。
     */
    const dailyOf = (r) => (typeof r.daily === 'number' ? r.daily : undefined)
    const permOf = (r) => (typeof r.permanent === 'number' ? r.permanent : undefined)
    const hasBuckets = rows.some((r) => dailyOf(r) !== undefined || permOf(r) !== undefined)

    /** 读桶失败（钱包接口抖动，两个桶都是 undefined）时退回合计，不能判死。 */
    const dailyOr = (r) => {
      const d = dailyOf(r)
      if (d !== undefined) return d
      return permOf(r) !== undefined ? 0 : Math.max(r.amount, 0)
    }
    const permOr = (r) => {
      const pm = permOf(r)
      if (pm !== undefined) return pm
      // 没有分桶数据（MonkeyCode 形态）：合计就是可用额度，视作永久
      return dailyOf(r) !== undefined ? 0 : Math.max(r.amount, 0)
    }

    /**
     * ⚠️ 判「首位」必须用**模型实际取槽位的顺序**，不是采集数组的顺序。
     *
     * `balances` 来自遍历凭据键（键序），而适配器 `slotsFor` 取的是
     * `mkbzOrder.sort(...)` 排过的顺序。两者不同源时，粘滞判断读到的
     * 「首位」根本不是模型正在用的那个号 —— 表现为「明明切了号，下一轮
     * 又按旧号判断，切回去或干脆不切」。这里先按同一份顺序表排一次。
     */
    /**
     * ⚠️ 池渠道的「首位」必须按**账号池真实顺序**，不是采集数组顺序。
     *
     * `rows` 来自遍历凭据键（键序），而渠道池取号走的是 state.json 里
     * accounts 数组的顺序（`getAvailableAccount` 取第一个可用）——两者不同源时
     * 判定的「首位」根本不是正在用的那个号，于是「picked === first」恒成立、
     * 规则永远不触发（实测 minimax：凭据序是 6a99e119 在前，池序是 c2e552e3 在前）。
     */
    const poolOrder = MKBZ.isLocalMkbzProvider(provider) ? [] : readPackAccountIds(provider)
    const poolRank = new Map(poolOrder.map((id, i) => [id, i]))
    const ordered = poolOrder.length > 0
      ? [...rows].sort((a, b) => (poolRank.get(a.accountId) ?? 9999) - (poolRank.get(b.accountId) ?? 9999))
      : (MKBZ.isLocalMkbzProvider(provider) ? mkbzOrder.sort(provider, rows) : rows)
    const first = ordered[0]

    /** 本轮采集里该号是否被判登录失效（401/403）。 */
    const authExpired = (r) => authByAccount.get(r.accountId)?.state === 'expired'

    /** 一个账号真正还能烧的总额：有分桶就 daily+permanent，没有就是 amount。 */
    const quotaOf = (r) => {
      const d = dailyOf(r)
      const p = permOf(r)
      if (d !== undefined || p !== undefined) return Math.max(0, d ?? 0) + Math.max(0, p ?? 0)
      return Math.max(0, Number(r.amount) || 0)
    }
    /** 到期时刻；0 / 缺失 = 长期不过期，排最后。 */
    const expOf = (r) => (Number.isFinite(r.expiresAt) && r.expiresAt > 0 ? r.expiresAt : Infinity)

    /**
     * 该号是否**正在冷却**（额度类错误被上游打回，水位线到明日 0 点）。
     *
     * ⚠️ 这是 2026-12-13 现场的第二根刺：`baizhi-d93e3ed6` 那 0.85 分除了
     * 「低于门槛」之外，还天天被上游回 400「余额不足」、冷却到次日。切号判据
     * 原先完全不读水位线 ⇒ 冷却中的号照样参与排序、照样可能被挑成首位，
     * 每天第一笔请求都白撞一次。
     *
     * 判据用 POOL.rateLimitUntilAny（不限模型）：切号是 provider 级，手上没有
     * modelId，只要任一模型还压着就不该排前面。
     * 非本地渠道（channel-pack）在池里自己维护 modelRateLimits，这里回 0 不掺和。
     */
    const coolingUntil = (r) => {
      if (!MKBZ.isLocalMkbzProvider(provider)) return 0
      try { return POOL.rateLimitUntilAny(r.accountId) } catch { return 0 }
    }
    /**
     * 一个号「现在还能不能被模型使用」——**判据全部来自 `credit-policy.mjs`**。
     *
     * ① 余额达到门槛（`POLICY.creditUsable`：< 10 分 = 烧不动）
     * ② 登录态没失效（401/403 过的号余额是旧值）
     * ③ 不在冷却中（上游已判它烧不动）
     *
     * ⚠️ 这里**不再自己写阈值判断**：2026-12-09 漏登录态、2026-12-13 漏冷却，
     * 都是同一个语义在第二个地方缺了一半。统一到策略文件后，改口径只改一处，
     * 渠道池的 buddy/loomy 分档与 getAvailableAccount 也读同一份。
     */
    const usableNow = (r) => POLICY.accountUsable({
      amount: quotaOf(r),
      authExpired: authExpired(r),
      coolingUntil: coolingUntil(r),
    }).usable
    /** 某一桶是否「够用」：门槛同样适用于每日 / 永久两个阶段。 */
    const bucketOk = (v) => POLICY.creditUsable(v)

    const anyDaily = ordered.some((r) => bucketOk(dailyOr(r)))
    /** 当前首位在**本阶段**还算不算能用（每日阶段看每日，永久阶段看永久）。 */
    const firstStageValue = first === undefined ? 0 : (anyDaily ? dailyOr(first) : permOr(first))
    const firstUsable = first !== undefined && firstStageValue >= 0
      && bucketOk(firstStageValue) && !authExpired(first) && coolingUntil(first) <= Date.now()

    /**
     * 被判定「不能用」的号一律**沉底**（不删），并分清原因写日志。
     *
     * 为什么沉底而不是丢弃：`account.reorder` 要求 orderedIds 是该 provider
     * **全部**账号的排列，少一个就直接拒收；本地 mkbz 的顺序文件同理要保全量。
     *
     * 为什么把原因写进日志：2026-12-13 排查时只能看到「切号没发生」，看不到
     * 「为什么没切」—— 门槛、登录、冷却三种原因混在结果里，得逐层翻代码。
     */
    const reasonOf = (r) => POLICY.accountUsable({
      amount: quotaOf(r),
      authExpired: authExpired(r),
      coolingUntil: coolingUntil(r),
    }).reason

    const usable = ordered.filter((r) => usableNow(r))
    const hasExpiry = usable.some((r) => expOf(r) !== Infinity)

    /**
     * 被判定「不能用」的号一律**沉底**（不删），并分清原因写日志。
     *
     * 为什么沉底而不是丢弃：`account.reorder` 要求 orderedIds 是该 provider
     * **全部**账号的排列，少一个就直接拒收；本地 mkbz 的顺序文件同理要保全量，
     * 否则下次采集不到的号会被当成新号追加到末尾，顺序乱掉。
     *
     * 为什么要把原因写进日志：2026-12-13 排查时只能看到「切号没发生」，
     * 看不到「为什么没切」——门槛、登录、冷却三种原因混在结果里，得逐层翻代码。
     */
    /**
     * **到期优先（用户 2026-12-07 口径）**：一个池里 a=300分/5天、b=600分/3天、c=100分/1天，
     * 就必须先用 c —— 谁先作废谁先用，否则快到期的整批白白过期。
     * 到期日相同的**先烧余额少的**（用户 2026-12-07 口径）：小余额先用掉，
     * 免得它零头留着用不掉、最后整笔作废；大余额扛得住，放到同一天的最后。
     * 没有到期日的（长期/未提供）排最后。
     *
     * 2026-12-13 起 `usable` 已经剔除「低于门槛 / 冷却中 / 登录失效」的号，
     * 所以这里的 `ranked` 只含**真的能烧**的号 —— 0.85 分那个再也不会挤到首位。
     */
    let picked = null
    let ranked = null
    /**
     * **一个能烧的号都没有**（全烧穿 / 全冷却 / 全失效）时的收尾。
     *
     * 以前这里是直接 `continue`，于是所有号都不可用时顺序文件永远停在旧值，
     * 面板和模型继续用最前面那个死号。这里改为「按恢复先后整理一次顺序」：
     *   残渣（< 门槛，等它自己归零/等明天发放）→ 其余 → 冷却中 → 登录失效
     * 这样冷却到期的那一轮，排在前面的就已经是有分的号了，不用再等 5 分钟节流。
     *
     * ⚠️ 只整理顺序、不丢弃任何号：`account.reorder` 与本地顺序文件都要求全量排列。
     */
    const settleAllUnusable = async () => {
      const cool = new Set(ordered.filter((r) => coolingUntil(r) > Date.now()).map((r) => r.accountId))
      const dead = new Set(ordered.filter(authExpired).map((r) => r.accountId))
      const low = new Set(ordered.filter((r) => !cool.has(r.accountId) && !dead.has(r.accountId) && !POLICY.creditUsable(quotaOf(r))).map((r) => r.accountId))
      const restIds = ordered.filter((r) => !cool.has(r.accountId) && !dead.has(r.accountId) && !low.has(r.accountId)).map((r) => r.accountId)
      const nextIds = [
        ...ordered.filter((r) => low.has(r.accountId)).map((r) => r.accountId),
        ...restIds,
        ...ordered.filter((r) => cool.has(r.accountId)).map((r) => r.accountId),
        ...ordered.filter((r) => dead.has(r.accountId)).map((r) => r.accountId),
      ]
      const cur = ordered.map((r) => r.accountId).join(',')
      if (nextIds.join(',') === cur) return
      switchTriedAt.set(key, Date.now())
      if (MKBZ.isLocalMkbzProvider(provider)) {
        const ok = mkbzOrder.save(provider, nextIds)
        diag(`消耗顺序整理 ${provider}（无可用号，仅整理）: ${nextIds.join(' → ')} ${ok ? '已写盘' : '写盘失败'}`)
        if (ok) refreshPanel()
        return
      }
      const allIds0 = readPackAccountIds(provider)
      const seen0 = new Set()
      const full0 = []
      for (const id of [...nextIds, ...allIds0]) { if (!seen0.has(id)) { seen0.add(id); full0.push(id) } }
      const r0 = await callChannelPack('account.reorder', { provider, orderedIds: full0 }, 15_000).catch(() => null)
      if (r0?.error?.code === 'not-ready') switchTriedAt.delete(key)
      else diag(`消耗顺序整理 ${provider}（无可用号，仅整理）: ${full0.join(' → ')} ${r0?.ok === true ? '已写盘' : '失败'}`)
    }
    if (usable.length === 0) {
      // 全号都烧不动：只整理顺序，不做「切换」
      await settleAllUnusable()
      continue
    }
    if (hasExpiry) {
      ranked = [...usable].sort((a, b) => {
        const ea = expOf(a)
        const eb = expOf(b)
        if (ea !== eb) return ea - eb
        return quotaOf(a) - quotaOf(b)
      })
      picked = ranked[0] ?? null
      if (picked === null) continue
      // 首位已经是最早到期的那个 → 不动（粘滞，避免每轮都写盘抖动）
      if (picked.accountId === first.accountId) continue
    } else {
      // 没有任何到期信息（trae/loomy/raccoon 这类）：回到原来的两阶段规则
      if (firstUsable) continue // 首位还能烧，不动（粘滞，避免抖动）
      /**
       * 挑下一个：每日阶段挑还有每日的，永久阶段挑还有永久的。
       *
       * ⚠️ 门槛与 `firstUsable` 用同一套（`bucketOk`），否则会出现
       * 「首位因为 0.85 分被判不可用、候选里 0.5 分的又被挑中」这种
       * 自相矛盾的来回抖动。
       */
      const pool = ordered.filter((r) => r.accountId !== first.accountId)
      const candidates = pool.filter((r) => usableNow(r) && (anyDaily ? bucketOk(dailyOr(r)) : bucketOk(permOr(r))))
      if (candidates.length === 0) {
        // 首位烧穿但别的号都只在「另一个阶段」有分（如上例：每日全空、永久有的号
        // 已被 usableNow 收进 usable）—— 走到这里说明确实没有本阶段可用的，
        // 交给 settleAllUnusable 整理顺序，下一轮门槛会自然放行。
        await settleAllUnusable()
        continue
      }
      // 同阶段内挑余额多的先烧（每日阶段优先烧多的，减少作废风险）
      candidates.sort((a, b) => (anyDaily ? dailyOr(b) - dailyOr(a) : permOr(b) - permOr(a)))
      picked = candidates[0]
      ranked = [picked, ...candidates.filter((c) => c.accountId !== picked.accountId)]
    }
    if (picked === null) continue

    /** 顺序：按优先级排好的可用号 → 已烧干的（保持相对顺序，别丢号） */
    const usedIds = new Set(ranked.map((r) => r.accountId))
    // 登录失效 / 冷却中 / 残渣的号一律沉到**最底部**：它们排在中间也不会被
    // `getAvailableAccount` 取到（取第一个），但排在前面会让面板的「下一个用谁」
    // 看起来是个死号，也让下次 reorder 的输入带着错误的相对顺序。
    // 三类里再分先后：残渣（等它自己归零）在前，冷却（等时间）在后，死号最末。
    const deadIds = new Set(ordered.filter(authExpired).map((r) => r.accountId))
    const coolIds = new Set(ordered.filter((r) => !deadIds.has(r.accountId) && coolingUntil(r) > Date.now()).map((r) => r.accountId))
    const lowIds = new Set(ordered.filter((r) => !deadIds.has(r.accountId) && !coolIds.has(r.accountId) && !POLICY.creditUsable(quotaOf(r))).map((r) => r.accountId))
    const orderedIds = [
      ...ranked.map((r) => r.accountId),
      ...ordered.filter((r) => !usedIds.has(r.accountId) && !deadIds.has(r.accountId) && !coolIds.has(r.accountId) && !lowIds.has(r.accountId)).map((r) => r.accountId),
      ...ordered.filter((r) => lowIds.has(r.accountId)).map((r) => r.accountId),
      ...ordered.filter((r) => coolIds.has(r.accountId)).map((r) => r.accountId),
      ...ordered.filter((r) => deadIds.has(r.accountId)).map((r) => r.accountId),
    ]
    // `account.reorder` 要求是该 provider **全部**账号的排列：采集不到的号
    // （没凭据的空壳、余额接口失败的）也得带上，否则服务端直接拒收。
    const allIds = readPackAccountIds(provider)
    if (allIds.length > 0) {
      const seen = new Set()
      const full = []
      for (const id of [...orderedIds, ...allIds]) {
        if (seen.has(id)) continue
        seen.add(id)
        full.push(id)
      }
      orderedIds.length = 0
      orderedIds.push(...full)
    }

    switchTriedAt.set(key, Date.now())
    /** 描述一个账号：余额 + 到期（长期写「长期」），日志/面板都用这个口径 */
    const descOf = (r) => {
      const q = hasBuckets
        ? `每日 ${dailyOr(r).toFixed(2)} / 永久 ${permOr(r).toFixed(2)}`
        : `合计 ${r.amount}`
      const e = expOf(r)
      return `${q} · ${e === Infinity ? '长期' : `${dayKey(e)} 到期`}`
    }
    /** 首位为什么被判不可用（空串＝其实可用，不该走到这里） */
    const firstWhyNot = reasonOf(first)
    const why = `${descOf(first)}${firstWhyNot === '' ? '' : `〔${firstWhyNot}〕`}`
    const into = descOf(picked)

    try {
      if (MKBZ.isLocalMkbzProvider(provider)) {
        const ok = mkbzOrder.save(provider, orderedIds)
        diag(`消耗顺序切换 ${provider}: 首位 ${first.accountId}(${why}) → ${picked.accountId}(${into}) 门槛=${POLICY.minUsableCredit()} ${ok ? '已切换' : '写盘失败'}`)
        if (ok) refreshPanel()
        continue
      }
      const r = await callChannelPack('account.reorder', { provider, orderedIds }, 15_000)
      // 渠道池还没就绪：不算失败，清掉节流时间戳，下轮立即重试
      if (r?.error?.code === 'not-ready') { switchTriedAt.delete(key); continue }
      diag(`消耗顺序切换 ${provider}: 首位 ${first.accountId}(${why}) → ${picked.accountId}(${into}) 门槛=${POLICY.minUsableCredit()} ${r?.ok === true ? '已切换' : '切换失败'}`)
    } catch (error) {
      diag(`消耗顺序切换 ${provider} 异常: ${String(error?.message ?? error).slice(0, 60)}`)
    }
  }
}


/** 采集全部渠道；任一渠道失败只记数，不影响其它渠道。返回采集结果与失败渠道名。 */
/** 引擎连接服务（用来调 channel-pack 的 RPC）。 */
function connectionService() {
  // ⚠️ 引擎的 ctx.connection 属性在未 inject 时**直接抛错**，必须先走 get；
  // 属性访问单独包 try，避免一个 throw 连坐整个表达式。
  try {
    const got = PLUGIN_CTX?.get?.('connection', false)
    if (got) {
      if (!globalThis.__connDiagDone) {
        globalThis.__connDiagDone = true
        try {
          const keys = []
          for (const k in got) keys.push(k)
          const own = Object.getOwnPropertyNames(got ?? {})
          diag(`conn keys=[${keys.join(',')}] own=[${own.join(',')}] rpc=${typeof got.rpc} call=${typeof got.call} fetch=${typeof got.fetch}`)
        } catch (e) { diag(`conn 探针失败: ${e?.message}`) }
      }
      return got
    }
  } catch { /* 继续试属性 */ }
  try {
    return PLUGIN_CTX?.connection ?? null
  } catch {
    return null
  }
}

/** 调 channel-pack 的一个 RPC 方法。 */
/** 诊断日志：写插件目录 run.log（超 64KB 自动截半），排查 RPC 链路用。 */
const RUN_LOG = PATHS.RUN_LOG_FILE
function diag(msg) {
  try {
    let old = ''
    try { old = readFileSync(RUN_LOG, 'utf8'); if (old.length > 64_000) old = old.slice(-32_000) } catch { /* 新建 */ }
    writeFileSync(RUN_LOG, `${old}${new Date().toTimeString().slice(0, 8)} [p${process.pid}] ${msg}\n`, 'utf8')
  } catch { /* 日志失败不影响功能 */ }
}

async function callChannelPack(method, payload, timeoutMs = 20_000) {
  const t0 = Date.now()
  const conn = connectionService()
  // 后端自适应：外层 method 与端点必须与探测到的后端一致，否则被 fetch handler
  // 判 bad-request（channel-pack 认 'channel-pack'，jet-hub 认 'jet-hub'）。
  if (PACK_BACKEND == null) detectPackBackend()
  const backend = PACK_BACKEND || 'channel-pack'
  const apiPath = backend === 'jet-hub' ? '/api/jet-hub' : '/api/channel-pack'
  const route = conn?.fetchRoutes?.get?.(apiPath)
  if (typeof route?.fetch !== 'function') {
    // 引擎刚启动时后端可能还没注册路由：标记未就绪，调用方跳过本轮而不是报错
    diag(`${method}: 路由未注册（等待渠道池就绪，探测=${backend}）`)
    return { ok: false, error: { code: 'not-ready', message: '渠道池尚未就绪' } }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await route.fetch(new Request(`http://in-process${apiPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `ce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        method: backend === 'jet-hub' ? 'jet-hub' : 'channel-pack',
        payload: { method, payload },
      }),
      signal: controller.signal,
    }))
    const body = await resp.json().catch(() => null)
    const result = body?.result ?? body
    diag(`${method}: ${Date.now() - t0}ms ok=${result?.ok} ${result?.ok === true ? '' : (result?.error?.code ?? '')} ${(result?.error?.message ?? '').slice(0, 120)}`)
    return result ?? { ok: false, error: { code: 'no-result', message: '无返回' } }
  } catch (error) {
    diag(`${method}: ${Date.now() - t0}ms 抛出 ${String(error?.message ?? error).slice(0, 150)}`)
    return { ok: false, error: { code: 'rpc-error', message: error?.message ?? String(error) } }
  } finally {
    clearTimeout(timer)
  }
}

/** 走 channel-pack `model.list` 的渠道（有完整 disabled 状态）。 */
const PACK_MODEL_PROVIDERS = new Set(['codearts', 'buddy', 'workbuddy', 'lobsterai', 'qodercn', 'trae', 'loomy', 'raccoon', 'minimax', 'cline', 'gemini', 'zcode'])
/** 走魔桥 model-pool 的渠道（knownModels + disabledModels）。 */
const GATEWAY_MODEL_PROVIDERS = new Set(['meoo', 'lingxi', 'scnet'])

/**
 * 取某渠道的模型清单。
 *
 * 三种来源分开处理，因为它们的开关状态存法不同：
 *   - channel-pack 渠道：`model.list` RPC 直接给 disabled 标记（适配器自己读黑名单）
 *   - 魔桥渠道：model-pool/<provider>.json 的 modelMeta.knownModels + disabledModels
 *   - 千问办公：没有独立模型开关，返回空（模型随套餐走）
 *
 * @returns {Promise<Array<{id:string,name:string,enabled:boolean}>>}
 */
async function fetchProviderModels(provider) {
  // 本地两家分开：百智云走平台目录（动态），MonkeyCode 走内置表
  // （网关 GET /v1/models 实测 405，平台不下发目录，写死是唯一来源）。
  // 开关状态都从登记表 disabledModels 读（与 Jet Hub 同一份字段，谁在跑都读到最新值）。
  if (MKBZ.isLocalMkbzProvider(provider)) {
    if (provider === 'baizhi') {
      // 百智云：平台目录动态（GET /v1/models 实测 48 个，写死表只有 15 个已过时）；
      // 读不到才回落内置表。MonkeyCode 走下面的内置路径（平台不下发目录）。
      const creds = readCredentials()
      const cred = pick(creds, 'BAIZHI_ACCOUNT_').find((c) => String(c?.access_token ?? '').startsWith('sk-'))
      const remote = cred !== undefined
        ? await MKBZ.fetchModelCatalog('baizhi', cred, mkbzDeps('baizhi')).catch(() => null)
        : null
      const base = remote ?? MKBZ.builtinModels('baizhi')
      const disabled = MKBZ.disabledMapFor('baizhi', mkbzPoolState())
      const out = base.map((m) => ({ id: m.id, name: m.name, enabled: disabled[m.id] !== true }))
      diag(`模型 baizhi: ${out.length} 个（${remote !== null ? '平台目录' : '内置目录'}）`)
      return out
    }
    const out = MKBZ.listModels(provider, mkbzPoolState())
    diag(`模型 ${provider}: ${out.length} 个（本地内置目录）`)
    return out
  }
  if (PACK_MODEL_PROVIDERS.has(provider)) {
    const r = await callChannelPack('model.list', { provider }, 20_000).catch(() => null)
    if (r?.ok !== true) return []
    const list = Array.isArray(r.value?.models) ? r.value.models : []
    const out = list.map((m) => ({
      id: String(m?.id ?? ''),
      name: String(m?.name ?? m?.id ?? ''),
      enabled: m?.disabled !== true,
    })).filter((m) => m.id !== '')
    diag(`模型 ${provider}: ${out.length} 个${out.length === 0 ? ` (model.list ok=${r?.ok} err=${String(r?.error?.message ?? '').slice(0, 60)})` : ''}`)
    return out
  }
  if (GATEWAY_MODEL_PROVIDERS.has(provider)) {
    try {
      const doc = JSON.parse(readFileSync(PATHS.poolFile(provider), 'utf8'))
      const known = Array.isArray(doc?.modelMeta?.knownModels) ? doc.modelMeta.knownModels : []
      // **黑名单两种形态都要认**（网关 core/manager.js 的 toggleModel 写的是数组，
      // 旧版/别的写入方可能是 { id: true } 对象）。之前只按对象索引 `disabled[id]`，
      // 数组形态下恒为 undefined ⇒ 面板永远显示「已开」，用户点了关也看不到效果，
      // 再点一次又把同一条重复写进去 —— 表现为「模型关不掉」。
      const raw = doc?.disabledModels
      const disabled = new Set(
        Array.isArray(raw) ? raw
          : Object.keys(raw ?? {}).filter((k) => raw[k] === true),
      )
      // modelSettings[id].enabled 是 patchModel 的另一条写入路径，同样要认
      const ms = doc?.modelSettings ?? {}
      return known.filter((id) => typeof id === 'string' && id !== '')
        .map((id) => ({ id, name: id, enabled: !disabled.has(id) && ms[id]?.enabled !== false }))
    } catch { return [] }
  }
  if (provider === 'qwenwork' || provider === 'qwenwork-intl') {
    const site = QWENWORK_SITE[provider] ?? 'cn'
    // 千问自己的 status 路由已经带完整目录 + enabled 标记（catalogForCard），
    // 比走 llm 适配器可靠：adapter 在内建 apply 下不一定注册得进引擎。
    const r = await callWebRoute(`/plugins/dsh-qwenwork-connect/status?site=${site}`, 'GET', undefined, 20_000)
    if (r?.ok !== true) return []
    const list = Array.isArray(r.value?.models) ? r.value.models : []
    return list.map((m) => ({
      id: String(m?.id ?? ''),
      name: String(m?.name ?? m?.id ?? ''),
      enabled: m?.enabled !== false,
    })).filter((m) => m.id !== '')
  }
  return []
}

/** 模型预取在途集合：避免同一渠道被并发重复拉。 */
const modelsLoading = new Set()

/**
 * 后台预取某渠道的模型清单，拿到后刷新面板。
 *
 * 这样「模型（N）」在用户还没点开模型区时就已经是真实数字，
 * 而不是一直显示 0（以前只有展开模型区才拉）。
 */
async function preloadModels(provider) {
  if (provider === '' || provider === null || provider === undefined) return
  if (modelsLoading.has(provider)) return
  // 时间缓存：展开渠道时每 20 秒一轮采集，以前每轮都会再拉一次模型清单，
  // 白白多一份上游请求。10 分钟内直接复用；失败退避 5 分钟再试。
  if (Date.now() < (modelsCacheAt.get(provider) ?? 0)) return
  modelsLoading.add(provider)
  try {
    const rows = await fetchProviderModels(provider)
    modelsCache.set(provider, rows)
    modelsCacheAt.set(provider, Date.now() + MODEL_CACHE_TTL_MS)
    refreshPanel()
  } catch {
    // 拉失败保留上一次缓存，但别每 20 秒重试一次
    modelsCacheAt.set(provider, Date.now() + MODEL_RETRY_TTL_MS)
  } finally {
    modelsLoading.delete(provider)
  }
}

/** 切换某渠道的一个模型开关。 */
async function toggleProviderModel(provider, modelId, enabled) {
  // MonkeyCode / 百智云：写登记表里的 disabledModels[provider][modelId]，
  // 与 Jet Hub 的 model.setDisabled 落同一字段，两边读写一致。
  //
  // ⚠️ 这个文件会被 Jet Hub 的巡逻续期**整份回写**（内存态），所以写完必须
  // 立刻确认 —— 写完读不回来就说明被冲掉了，要重写（否则模型开关无声失效）。
  if (MKBZ.isLocalMkbzProvider(provider)) {
    const ok = MKBZ.setModelDisabled(provider, modelId, !enabled, mkbzPoolState())
    if (!ok) {
      diag(`模型开关写盘失败：${provider}/${modelId}`)
      return false
    }
    const back = MKBZ.disabledMapFor(provider, mkbzPoolState())[modelId] === true
    if (back !== !enabled) {
      diag(`模型开关被回写覆盖（${provider}/${modelId}）：已重试一次`)
      return MKBZ.setModelDisabled(provider, modelId, !enabled, mkbzPoolState())
    }
    return true
  }
  if (PACK_MODEL_PROVIDERS.has(provider)) {
    const r = await callChannelPack('model.setDisabled', { provider, modelId, disabled: !enabled }, 15_000)
    return r?.ok === true
  }
  if (GATEWAY_MODEL_PROVIDERS.has(provider)) {
    const r = await callWebRoute('/model-pool/model/toggle', 'POST', { provider, id: modelId, enabled }, 20_000)
    return r?.ok === true
  }
  if (provider === 'qwenwork' || provider === 'qwenwork-intl') {
    const site = QWENWORK_SITE[provider] ?? 'cn'
    const r = await callWebRoute(`/plugins/dsh-qwenwork-connect/models/toggle?site=${site}`, 'POST', { model: modelId, enabled }, 20_000)
    return r?.ok === true
  }
  return false
}

/** 读渠道池 state.json：各 provider 计数 + 每账号明细（昵称/启用状态）。 */
function readPoolLoginState() {
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'state.json'), 'utf8'))
    const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
    // 空壳账号（占位创建但登录没完成、凭证不存在）不进列表：
    // 登录成功前不显示占位，避免「点一下就多出一个账号」的观感。
    // 用原始文本匹配判断存在性（解析失败的凭证也算存在，避免误过滤真实账号）。
    let credsRaw = ''
    try { credsRaw = readFileSync(PATHS.CREDENTIALS_FILE, 'utf8') } catch { /* 无文件 */ }
    const hasRef = (ref) => credsRaw.includes(`  ${ref}:`)
    const visible = accounts.filter((entry) => {
      const ref = String(entry?.credentialRef ?? '')
      return ref !== '' && hasRef(ref)
    })
    const byProvider = new Map()
    const rows = []
    for (const entry of visible) {
      const provider = entry?.provider
      if (typeof provider !== 'string' || provider === '') continue
      const bucket = byProvider.get(provider) ?? { provider, total: 0, enabled: 0 }
      bucket.total += 1
      const enabled = entry.enabled === true
      if (enabled) bucket.enabled += 1
      const nickname = typeof entry.nickname === 'string' && entry.nickname !== '' ? entry.nickname : String(entry.id ?? '')
      rows.push({ provider, nickname, enabled, accountId: String(entry.id ?? '') })
      byProvider.set(provider, bucket)
    }
    /**
     * MonkeyCode / 百智云：账号以**凭据**为准并进来。
     *
     * ⚠️ 主池（jet-hub/state.json）里也可能有同 id 的条目 —— 那边的 `nickname`
     * 是建号时的默认值（`monkeycode-c3bcce65` 这种），凭据里的才是用户认得的
     * 名字（「风与光」）。所以**不能**用「主池优先、同 id 跳过」：那会把昵称
     * 退回 id。这里改成：同 id 已存在就用凭据昵称**覆盖**它，不新增行。
     */
    {
      const rowById = new Map(rows.map((r) => [r.accountId, r]))
      for (const entry of readMkbzPoolAccounts()) {
        const id = String(entry?.id ?? '')
        if (id === '') continue
        const provider = String(entry.provider)
        const nickname = typeof entry.nickname === 'string' && entry.nickname !== '' ? entry.nickname : id
        const enabled = entry.enabled === true
        const hit = rowById.get(id)
        if (hit !== undefined) {
          // 主池已经有这条：只把昵称/启用状态换成凭据口径，数量不重复计
          hit.nickname = nickname
          hit.enabled = enabled
          continue
        }
        const bucket2 = byProvider.get(provider) ?? { provider, total: 0, enabled: 0 }
        bucket2.total += 1
        if (enabled) bucket2.enabled += 1
        const row = { provider, nickname, enabled, accountId: id }
        rows.push(row)
        rowById.set(id, row)
        byProvider.set(provider, bucket2)
      }
    }
    rows.sort((a, b) => a.provider.localeCompare(b.provider) || Number(b.enabled) - Number(a.enabled) || a.nickname.localeCompare(b.nickname))
    return { providers: [...byProvider.values()].sort((a, b) => b.enabled - a.enabled || b.total - a.total), rows }
  } catch {
    return { providers: [], rows: [] }
  }
}

/**
 * 自动签到跑完（lastAt 变化）后，用 credits.status 采集每账号今日签到状态：
 * 自动签到本身只落渠道级汇总，账号行要显示结果只能这样补。
 */
async function harvestAutoDetail() {
  const st = readAutoCheckinState()
  if (st.lastAt <= 0 || st.lastAt === autoCheckinSeenAt) return
  if (autoDetailInflight) return
  autoCheckinSeenAt = st.lastAt
  autoDetailInflight = true
  const day = st.lastDate
  const now = Date.now()
  try {
    for (const provider of ALL_PROVIDERS) {
      // 不支持 credits.status 的渠道（qodercn / raccoon）直接跳过：
      // 它们只在「签到汇总提示」里出现，账号级签到状态无从采集。
      // 放在 mkbz 分支之前——mkbz 三家本身也不走 credits.status。
      if (!MKBZ.isLocalMkbzProvider(provider) && !CREDITS_STATUS_PROVIDERS.has(provider)) continue
      // MonkeyCode / 百智云：本地读签到状态，不经 /api/jet-hub。
      // MonkeyCode 有独立状态端点；百智云用钱包的 daily_temporary_credit_claimed。
      if (MKBZ.isLocalMkbzProvider(provider)) {
        const creds = readCredentials()
        const refMap = mkbzRefMap()
        const prefix = `${provider.toUpperCase()}_ACCOUNT_`
        for (const [key, credential] of Object.entries(creds)) {
          if (!key.startsWith(prefix) || credential === null || typeof credential !== 'object') continue
          const id = refMap[key]
          if (id === undefined) continue
          if (!MKBZ.hasSession(credential)) {
            checkinByAccount.set(id, { label: '未登录', at: now, day })
            continue
          }
          const s = await MKBZ.checkinStatus(provider, credential, mkbzDeps(provider)).catch(() => null)
          if (s === null) continue
          checkinByAccount.set(id, { label: s.todayCheckedIn ? '已签' : '未签', at: now, day })
        }
        continue
      }
      let rows = []
      try {
        const r = await callChannelPack('credits.status', { provider }, 20_000)
        if (r?.ok !== true) continue
        rows = Array.isArray(r.value?.accounts) ? r.value.accounts : []
      } catch { continue }
      for (const item of rows) {
        const id = String(item?.accountId ?? '')
        if (id === '') continue
        const st2 = item?.status
        let label = ''
        if (st2 === null || st2 === undefined) continue
        if (typeof st2.todayCheckedIn === 'boolean') label = st2.todayCheckedIn ? '已签' : '未签'
        if (st2.active === false) label = '未开启'
        if (label !== '') checkinByAccount.set(id, { label, at: now, day })
      }
    }
  } finally {
    autoDetailInflight = false
    refreshPanel()
  }
}

/**
 * 读千问办公（凭证里的 llm-qwenwork/cn、llm-qwenwork/intl）与魔桥（model-pool/meoo.json）
 * 的账号，形状与 readPoolLoginState 相同，直接并进渠道列表。
 */
function readExternalChannels() {
  const providers = []
  const rows = []
  // 千问办公：两个站点各一份凭据（插件 JSON 优先，credentials.yaml 的 grant 兜底）
  for (const cred of readQwenworkCredentials()) {
    const expMs = cred.expiresAt === '' ? 0 : Date.parse(cred.expiresAt)
    const expired = Number.isFinite(expMs) && expMs > 0 && expMs < Date.now()
    const label = cred.provider === 'qwenwork-intl' ? '千问办公·国际' : '千问办公'
    const name = cred.name !== '' ? cred.name : label
    providers.push({ provider: cred.provider, total: 1, enabled: expired ? 0 : 1 })
    rows.push({ provider: cred.provider, nickname: name, enabled: !expired, accountId: `${cred.provider}:${name}` })
  }
  // 模型接入侧渠道：统一读 model-pool/<provider>.json 的 accounts
  for (const provider of ['meoo', 'lingxi', 'scnet']) {
    // scnet 没有余额接口（已按量计费）：不标「无限」，token 失效仍要提示
    // 一旦读到 authError 就要提示重新登录，不能因为「没有余额」就跳过。
    // 就顺手触发一次续签，否则会一直显示「停用」等用户手动处理
    try {
      const doc0 = JSON.parse(readFileSync(PATHS.poolFile(provider), 'utf8'))
      const broken0 = (Array.isArray(doc0.accounts) ? doc0.accounts : []).filter((a) => a?.authError === true)
      if (broken0.length > 0) void selfHealGateway(provider, broken0.map((a) => ({ id: String(a?.id ?? ''), amount: 0, ok: false })))
    } catch { /* 文件不存在就算了 */ }
    try {
      const doc = JSON.parse(readFileSync(PATHS.poolFile(provider), 'utf8'))
      const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
      if (accounts.length === 0) continue
      const checkin = doc.checkInByAccount ?? {}
      let enabled = 0
      for (const a of accounts) {
        const id = String(a?.id ?? '')
        if (id === '') continue
        const bad = a?.authError === true
        if (!bad) enabled += 1
        const c = checkin[id]
        const label = c === undefined ? '' : (c.alreadyCheckedIn ? '已领' : Number(c.credit) > 0 ? `+${Number(c.credit)}` : '')
        rows.push({
          provider,
          nickname: String(a?.label ?? a?.name ?? id),
          enabled: !bad,
          accountId: `${provider}:${id}`,
          external: { label, day: c?.date ?? '', detail: c?.detail ?? '' },
        })
      }
      providers.push({ provider, total: accounts.length, enabled })
    } catch { /* 没有就不显示 */ }
  }
  return { providers, rows }
}

/** 读渠道池 auto-checkin.json：最近一次自动/手动签到的结果。 */
function readAutoCheckinState() {
  try {
    const doc = JSON.parse(readFileSync(join(CHANNEL_PACK_DIR(), 'auto-checkin.json'), 'utf8'))
    const channels = Array.isArray(doc.channels)
      ? doc.channels.filter((c) => c !== null && typeof c === 'object' && typeof c.provider === 'string')
      : []
    return {
      enabled: doc.enabled,
      lastDate: typeof doc.lastDate === 'string' ? doc.lastDate : '',
      lastResult: typeof doc.lastResult === 'string' ? doc.lastResult : '',
      lastAt: typeof doc.lastAt === 'number' ? doc.lastAt : 0,
      channels,
    }
  } catch {
    return { enabled: false, lastDate: '', lastResult: '', lastAt: 0, channels: [] }
  }
}

/**
 * 从 `lastResult` 里数出失败账号数。
 *
 * 后端 `usage.autoCheckin` 的文案有几种形态（实测）：
 *   - 「5 个渠道：10 个账号领取成功（+1550积分），3 个失败；Qoder（10点）：2 个未开启」
 *   - 「codearts: 1 个 +50积分，2 个失败」
 * 取**所有**「N 个失败」之和（可能有多段），没有就回 0。
 *
 * ⚠️ 只认「失败」二字。「未开启」「今天已领」不是失败，不能算进来 ——
 * Qoder 两个号是用户在官网上关掉的，不是签到坏了，算成失败会让它每天白重试 3 轮。
 */
function backendFailedCount(state) {
  const text = String(state?.lastResult ?? '')
  if (text === '') return 0
  // 渠道级明细在 channels[] 里更准，优先于汇总文案
  const channels = Array.isArray(state?.channels) ? state.channels : []
  let total = 0
  for (const c of channels) {
    const t = String(c?.text ?? '')
    const m = /(\d+)\s*个\s*失败/.exec(t)
    if (m !== null) total += Number(m[1])
  }
  if (total > 0) return total
  // 退路：汇总文案里的「N 个失败」
  let sum = 0
  const re = /(\d+)\s*个\s*失败/g
  let hit
  while ((hit = re.exec(text)) !== null) sum += Number(hit[1])
  return sum
}

/**
 * 后端自动签到「当天已重试轮数」的落盘表。
 *
 * 为什么必须落盘：引擎一天重启十次是常态，纯内存计数一重启就归零，
 * 有失败账号时会被无限重试（死号一天撞上百次上游）。
 * 与 `local-checkin.json` 同目录，按 UTC+8 日期分桶，跨天自动作废。
 */
const BACKEND_RETRY_FILE = () => PATHS.BACKEND_RETRY_FILE
/** 当天最多重试几轮（在首次完成后）。3 轮 ≈ 30 分钟窗口，够覆盖上游抖动。 */
const MAX_BACKEND_RETRY = 3
function readBackendRetry() {
  try {
    const doc = JSON.parse(readFileSync(BACKEND_RETRY_FILE(), 'utf8'))
    const day = typeof doc?.day === 'string' ? doc.day : ''
    const n = Number(doc?.count)
    if (day !== fullDayKey(Date.now())) return 0   // 跨天清零
    return Number.isFinite(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}
function bumpBackendRetry() {
  const next = readBackendRetry() + 1
  try {
    mkdirSync(dirname(BACKEND_RETRY_FILE()), { recursive: true })
    writeFileAtomic(BACKEND_RETRY_FILE(), JSON.stringify({ day: fullDayKey(Date.now()), count: next }))
  } catch { /* 写失败退化为内存行为，不会卡住签到 */ }
  return next
}

/**
 * 「全部领取」历史：插件自己记，不写 channel-pack 的 auto-checkin.json
 * （那是 pack 的私有格式，混写会让它下次自己读完报错）。
 * 一份文件最多 60 条，够算连续天数与最近几天的结果。
 */
const CHECKIN_HISTORY_FILE = () => PATHS.CHECKIN_HISTORY_FILE
/**
 * 本地直连三家（MonkeyCode 国内/国际、百智云）最近一次自动签到的结果。
 *
 * ⚠️ 不写 channel-pack 的 auto-checkin.json（那是它的私有格式），
 * 否则面板「最近结果」里永远只有那 7 个渠道，本地三家签没签看不出来。
 */
const LOCAL_CHECKIN_FILE = () => PATHS.HUB_LOCAL_CHECKIN_FILE

/** 读今天的本地签到结果；不是今天的返回 null。 */
function readLocalCheckin() {
  try {
    const doc = JSON.parse(readFileSync(LOCAL_CHECKIN_FILE(), 'utf8'))
    if (doc === null || typeof doc !== 'object') return null
    return doc.day === fullDayKey(Date.now()) ? doc : null
  } catch {
    return null
  }
}

/** 写今天的本地签到结果（自动签到跨天补跑与手动「一键领取」共用）。 */
function writeLocalCheckin(day, results) {
  try {
    mkdirSync(dirname(LOCAL_CHECKIN_FILE()), { recursive: true })
    writeFileAtomic(LOCAL_CHECKIN_FILE(), JSON.stringify({ day, at: Date.now(), results }))
  } catch (error) {
    diag(`本地签到结果写入失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
}

/** 今天的本地签到结果压成一行，拼到面板「最近结果」后面。 */
function localCheckinText() {
  let results = []
  const doc = readLocalCheckin()
  if (doc !== null && Array.isArray(doc.results)) {
    results = doc.results
  } else {
    // 新文件还没生成时回退读已有的领取历史：今天那条 run 里含
    // MonkeyCode / 灵犀的 ok 标记，重启后不用等下一轮签到就能显示。
    const today = fullDayKey(Date.now())
    const run = readCheckinHistory().find((r) => r.day === today && Array.isArray(r.targets))
    if (run !== undefined) {
      results = run.targets
        .filter((t) => t !== null && typeof t === 'object' && (GROUP_SOURCES.mkbz.includes(t.provider) || t.provider === 'lingxi'))
        .map((t) => ({ provider: t.provider, ok: t.ok === true }))
    }
  }
  if (results.length === 0) return ''
  return results
    .filter((r) => r !== null && typeof r === 'object' && typeof r.provider === 'string')
    .map((r) => `${PROVIDER_LABEL[r.provider] ?? r.provider} ${r.ok === true ? '✓' : '✗'}`)
    .join(' ')
}

/** 单渠道手动签到后，只替换该渠道那一条（保留其它渠道今天的结果）。 */
function mergeLocalCheckinResult(provider, ok, text) {
  // 本地补跑的渠道集合（含 lingxi）都要记；原来只认 mkbz 两家，
  // 灵犀单独点「一键领取」的结果会写不进 local-checkin.json。
  if (!GROUP_SOURCES.mkbz.includes(provider) && provider !== 'lingxi') return
  const doc = readLocalCheckin()
  const results = Array.isArray(doc?.results)
    ? doc.results.filter((r) => r !== null && typeof r === 'object' && r.provider !== provider)
    : []
  results.push({ provider, ok: ok === true, text: String(text ?? '').slice(0, 80) })
  writeLocalCheckin(fullDayKey(Date.now()), results)
}
/**
 * MonkeyCode / 百智云 的账号消耗顺序（插件私有文件）。
 *
 * ⚠️ 不能用 `jet-hub/state.json` 的 accounts[] 顺序：上一轮把「有哪些号」的
 * 来源改成了**凭据键**（那个文件会被 Jet Hub 巡逻续期整份回写、冲掉手工改动），
 * 于是 `reorderAccounts` 改它已**不再影响模型槽位** —— 低分切换对这三家静默失效。
 * 也不能重排 `.credentials.yaml` 的键序（凭据插件自己会重写）。
 * ⇒ 顺序单独存一份，`slotsFor` 读它。
 */
const mkbzOrder = MKBZ.createOrderStore(PATHS.ACCOUNT_ORDER_FILE)
function readCheckinHistory() {
  try {
    const doc = JSON.parse(readFileSync(CHECKIN_HISTORY_FILE(), 'utf8'))
    return Array.isArray(doc) ? doc.filter((r) => r !== null && typeof r === 'object' && typeof r.day === 'string') : []
  } catch {
    return []
  }
}
/** 从签到文案里抠出本轮到手积分（"+200 分" / "+2450积分" 都认）。 */
function creditOf(text) {
  const m = /\+([\d.]+)\s*积?\s*分/.exec(String(text ?? ''))
  if (m === null) return 0
  const n = Number(m[1])
  return Number.isFinite(n) ? n : 0
}
function runTargets(run) {
  const list = Array.isArray(run?.targets) ? run.targets : []
  return list.filter((t) => t !== null && typeof t === 'object' && typeof t.provider === 'string')
}
const numOf = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0)
/**
 * 同一天的两条记录合并成一条：targets 按 provider 取并集（新结果覆盖旧的），
 * 计数按并集重算。原来的做法是每条 run 都 unshift，12-05 一天堆了三条，
 * `slice(0, 3)` 的「最近 3 天」实际只覆盖两天。
 */
function mergeRuns(a, b) {
  const merged = new Map()
  /**
   * credit **取最大值，不累加**（2026-12-11 实测修正）。
   *
   * 早先为了「今天先自动签、白天手动全领会冲成 0」而写成累加，代价是
   * **同一天被合并几次就乘几倍**：同步去重靠内存变量，引擎每重启一次就把
   * `auto-checkin.json` 整份重同步一遍，Qoder 的 10 点定时器又每跑一次把
   * `lastAt` 刷新一次 —— 现场 12-11 一共合并了 12 次，于是
   * CodeBuddy 300→3600、CodeArts 150→1800、TRAE 300→3600、LobsterAI 100→1200，
   * 面板「签到详情」合计显示 +10700，而真实只有约 +1150。
   *
   * 真实语义是「这个渠道今天一共到手多少」——同一天重复合并的是**同一笔**
   * 结果，取最大即可；分多次真领到的（例如分号轮次）由各轮自己的 credit
   * 已经体现在文本里，也不需要再叠。
   */
  for (const t of [...runTargets(a), ...runTargets(b)]) {
    const prev = merged.get(t.provider)
    merged.set(t.provider, prev === undefined
      ? { ...t, credit: numOf(t.credit) }
      : { ...t, credit: Math.max(numOf(prev.credit), numOf(t.credit)) })
  }
  const targets = [...merged.values()]
  const ok = targets.filter((t) => t.ok === true).length
  // gained：有明细就按明细求和，否则两次相加（近似，只用于面板展示）
  const detail = targets.reduce((s, t) => s + numOf(t.credit), 0)
  const gained = detail > 0 ? detail : numOf(a.gained) + numOf(b.gained)
  return {
    at: Math.max(numOf(a.at), numOf(b.at)),
    day: String(b.day ?? a.day ?? ''),
    total: targets.length,
    ok,
    bad: targets.length - ok,
    gained: Math.round(gained * 100) / 100,
    already: Math.max(numOf(a.already), numOf(b.already)),
    failed: Math.max(numOf(a.failed), numOf(b.failed)),
    targets,
  }
}
/** 整表按日期去重（历史里遗留的「一天多条」顺手清掉），最新的在前。 */
function normalizeRuns(list) {
  const byDay = new Map()
  for (const r of list) {
    if (r === null || typeof r !== 'object' || typeof r.day !== 'string') continue
    const prev = byDay.get(r.day)
    byDay.set(r.day, prev === undefined ? { ...r } : mergeRuns(prev, r))
  }
  return [...byDay.values()].sort((a, b) => (a.day === b.day ? numOf(b.at) - numOf(a.at) : a.day < b.day ? 1 : -1))
}
function recordCheckinRun(run) {
  try {
    const day = String(run?.day ?? '')
    if (day === '') return
    const list = readCheckinHistory()
    const incoming = { ...run, day, targets: runTargets(run) }
    const prev = list.find((r) => r.day === day)
    if (prev === undefined) list.unshift(incoming)
    else list[list.indexOf(prev)] = mergeRuns(prev, incoming)
    mkdirSync(dirname(CHECKIN_HISTORY_FILE()), { recursive: true })
    writeFileAtomic(CHECKIN_HISTORY_FILE(), JSON.stringify(normalizeRuns(list).slice(0, 60)))
  } catch (error) {
    diag(`领取历史写入失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
}
/** 后端签到同步去重键（落盘）。 */
const CHECKIN_SYNC_FILE = () => PATHS.CHECKIN_SYNC_FILE
/**
 * 已同步进领取历史的键：`lastAt + channels 内容哈希`。
 *
 * ⚠️ 必须**落盘**。原先只有内存变量 `backendSyncedAt`，引擎一重启就归零，
 * 于是同一份 auto-checkin.json 被重新同步一次，而合并侧又是累加 ⇒
 * 12-11 一整天共合并 12 次，面板「签到详情」翻到 +10700（真实约 +1150）。
 * 现在即使重启十次，只要 lastAt 与内容没变就不会再写一次。
 */
function readCheckinSyncKey() {
  try {
    const doc = JSON.parse(readFileSync(CHECKIN_SYNC_FILE(), 'utf8'))
    return typeof doc?.key === 'string' ? doc.key : ''
  } catch {
    return ''
  }
}
function writeCheckinSyncKey(key) {
  try {
    mkdirSync(dirname(CHECKIN_SYNC_FILE()), { recursive: true })
    writeFileAtomic(CHECKIN_SYNC_FILE(), JSON.stringify({ key, at: Date.now() }))
  } catch (error) {
    diag(`签到同步键写入失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
}
/**
 * 后端 channel-pack 自动签到 → 领取历史（自动同步）。
 *
 * ⚠️ pack 只写自己的 auto-checkin.json，「领取历史」读的是本插件的
 * checkin-history.json。过去只有手动「全部领取」和本地三家补跑会写，
 * 于是后端 6 个渠道一天签完、面板「最近结果」有数，「领取历史」却一条不动
 * （现场就是「领取历史不会更新」）。
 *
 * 现在面板每次重绘都调一次：键 = `lastAt + channels` 内容哈希，命中就跳过；
 * 同一天已有记录时由 recordCheckinRun 按 provider 合并（credit 取最大值）。
 */
function syncBackendCheckinToHistory(state) {
  try {
    if (state === null || typeof state !== 'object') return
    const lastAt = Number(state.lastAt) || 0
    if (lastAt === 0) return
    const day = fullDayKey(Date.now())
    if (state.lastDate !== day) return
    const channels = Array.isArray(state.channels) ? state.channels : []
    if (channels.length === 0) return
    const key = `${lastAt}|${channels.map((c) => `${c.provider}:${c.text}`).join('|')}`
    if (key === readCheckinSyncKey()) return
    const targets = channels.map((c) => ({
      provider: c.provider,
      ok: !/失败|异常|不可用|未配置|无签到/.test(String(c.text ?? '')),
      credit: creditOf(c.text),
      text: String(c.text ?? '').slice(0, 80),
    }))
    const ok = targets.filter((t) => t.ok === true).length
    const already = (/\d+\s*个今天已领/.exec(String(state.lastResult ?? '')) ?? [])[0]
    recordCheckinRun({
      at: lastAt,
      day,
      total: targets.length,
      ok,
      bad: targets.length - ok,
      gained: targets.reduce((s, t) => s + t.credit, 0),
      already: already === undefined ? 0 : Number.parseInt(already, 10) || 0,
      failed: targets.length - ok,
      result: String(state.lastResult ?? ''),
      targets,
    })
    writeCheckinSyncKey(key)
    diag(`后端签到已同步进领取历史：${day}（${ok}/${targets.length}）`)
  } catch (error) {
    diag(`后端签到同步领取历史失败：${String(error?.message ?? error).slice(0, 80)}`)
  }
}
/** 连续有渠道签到成功的天数：今天还没签不算断，从昨天往前数。 */
function checkinStreak(list) {
  if (list.length === 0) return 0
  const days = new Set(list.filter((r) => Number(r.ok) > 0).map((r) => r.day))
  let streak = 0
  const d = new Date()
  for (let i = 0; i < 366; i++) {
    if (!days.has(fullDayKey(d.getTime()))) {
      if (i === 0) { d.setDate(d.getDate() - 1); continue } // 今天还没签
      break
    }
    streak++
    d.setDate(d.getDate() - 1)
  }
  return streak
}

function startAutoCheckinWatchdog(log) {
  /** 兜底轮询间隔：主路径是定点定时器，这个只防定时器丢失。 */
  const CHECK_MS = 10 * 60 * 1000
  /** 过零点后等这么久再签，避开上游 0 点重置的抖动。 */
  const AFTER_MIDNIGHT_MS = 2 * 60 * 1000
  // 与落盘用的 fullDayKey 同一口径（UTC+8），避免引擎未带 TZ 时两者差 8 小时
  const todayKey = () => fullDayKey(Date.now())
  let lastTry = 0
  let armed = null
  /**
   * 本地直连渠道（当前只有 MonkeyCode）的跨天补跑。
   *
   * ⚠️ 为什么不能只靠 `usage.autoCheckin`：那是后端 RPC，Jet Hub 插件停用后
   * 这条直接没人跑，这家就再也不自动签到。这里独立补一轮，同一天只跑一次
   * （签到本身带幂等预检，后端也在跑时最多多一次 GET，不会重复领）。
   */
  /**
   * 当天全失败的重试轮数。签到全失败时不标「今天已完成」，交给 10 分钟
   * 兜底轮询重试；但要有上限，避免死号一天撞 144 次。
   */
  let retryTries = 0
  const MAX_RETRY_PER_DAY = 3
  const localCheckin = async () => {
    const day = todayKey()
    if (mkbzLocalDay() === day) return
    const results = []
    /**
     * 本地补跑清单：不经后端 `usage.autoCheckin`、由本插件直连上游签到的渠道。
     *
     * - monkeycode：走 lib/local-mkbz.mjs（PoW 三步），百智云已按要求移除
     * - lingxi：走魔桥 adapter 的 checkIn（`/tasks` + `/tasks/{key}/claim`）。
     *   实测 2026-12-11：每日签到 reward=200，`status=incomplete` 但 claim 能成功，
     *   而它既不在后端白名单 `AUTO_CHECKIN_PROVIDERS` 里、本地也不补跑，
     *   于是**从来没领过一分**（余额 0）。这里补进来。
     */
    const localProviders = [...GROUP_SOURCES.mkbz.filter((p) => p !== 'baizhi'), 'lingxi']
    for (const provider of localProviders) {
      const label = PROVIDER_LABEL[provider] ?? provider
      const r = await runProviderCheckin(provider).catch((error) => ({ ok: false, text: String(error?.message ?? error).slice(0, 60) }))
      results.push({ provider, ok: r.ok === true, text: String(r.text ?? '').slice(0, 80) })
      log(`自动签到本地 ${label}：${r.ok ? 'ok' : 'fail'} ${r.text ?? ''}`)
      // 每签完一家就推一次：账号行的「已领/失败」和底部汇总立刻变，
      // 不用等 10 分钟的兜底轮询或手动刷新。
      refreshPanel()
    }
    /**
     * 只在**至少一家成功**时标记今天已完成。
     *
     * 以前无条件先 mkbzLocalDaySet(day)：MonkeyCode 证书过期当天三次全败，
     * 却已被标记「今天签过」，之后再也不重试（2026-12-08 实测）。
     * 现在全失败就留着，让 10 分钟兜底轮询再试，但有 MAX_RETRY_PER_DAY 上限。
     */
    const anyOk = results.some((r) => r.ok === true)
    if (anyOk) {
      mkbzLocalDaySet(day)
    } else {
      retryTries += 1
      if (retryTries >= MAX_RETRY_PER_DAY) {
        mkbzLocalDaySet(day)
        log(`自动签到本地：连续 ${retryTries} 轮全失败，今天不再重试`)
      } else {
        log(`自动签到本地：本轮全失败，10 分钟后重试（第 ${retryTries}/${MAX_RETRY_PER_DAY} 轮）`)
      }
    }
    writeLocalCheckin(day, results)
    /**
     * **自动签到也要写 checkin-history.json**（2026-12-07 修复）。
     *
     * 面板的「最近结果 / 领取历史 / 连续签到」读的是 checkin-history.json，
     * 而自动签到 watchdog 过去只写 local-checkin.json，导致跨天后界面一直停在
     * 前一天（今天签了却不更新）。这里补写一条当日记录。
     *
     * 现在 recordCheckinRun 会按天合并：今天已有记录（手动全领 / 后端自动签）
     * 就把这些渠道并进去，不会覆盖别人，所以这里可以无条件写、天然幂等。
     */
    try {
      if (results.length > 0) {
        const ok = results.filter((r) => r.ok)
        const bad = results.filter((r) => !r.ok)
        recordCheckinRun({
          at: Date.now(),
          day,
          total: results.length,
          ok: ok.length,
          bad: bad.length,
          gained: results.reduce((s, r) => s + creditOf(r.text), 0),
          already: results.length,
          failed: 0,
          targets: results.map((r) => ({ provider: r.provider, ok: r.ok, credit: creditOf(r.text), text: String(r.text ?? "").slice(0, 80) })),
        })
        log(`自动签到已写入领取历史：${day}（${ok.length}/${results.length}）`)
      }
    } catch (error) {
      log(`自动签到写领取历史失败：${String(error?.message ?? error).slice(0, 80)}`)
    }
    // 余额也跟着刷新：签到到账后的积分立刻反映在渠道行，不等下一次面板轮询。
    // force：用户刚签到，不能被账号级限额拦住。
    await scheduleRefresh({ force: true }).catch(() => {})
    refreshPanel()
  }
  const check = async () => {
    try {
      const st = readAutoCheckinState()
      if (st.enabled !== true) return
      // 本地渠道**先跑**，且不看后端的 lastDate：后端今天签过了会在这里提前
      // return，本地方案就永远轮不到补跑（它们的状态本来也不在后端那份文件里）。
      // localCheckin 自带按天去重，重复调用只是多一次幂等预检。
      await localCheckin().catch((error) => {
        log(`自动签到本地补跑异常：${String(error?.message ?? error).slice(0, 100)}`)
      })
      /**
       * 今天跑完了吗？**「跑过」不等于「跑成功」**（2026-12-13 修）。
       *
       * 原判据只看 `st.lastDate === todayKey()` 就 return —— 而 `lastDate` 是后端
       * 跑完一轮就写的，不区分成功失败。现场：今天 lastResult 写着
       * 「10 个账号领取成功，3 个失败」（codearts 挂 2 个、minimax 挂 1 个），
       * 但那 3 个账号当天再也没有重试机会，每日额度白白作废。
       *
       * 现在：今天跑过 **且没有失败账号** 才算真完成；有失败就继续走重试，
       * 但当天上限 MAX_BACKEND_RETRY 轮（落盘计数），防止死号撞满一整天。
       */
      if (st.lastDate === todayKey()) {
        const failedNow = backendFailedCount(st)
        if (failedNow === 0) return
        const tried = readBackendRetry()
        if (tried >= MAX_BACKEND_RETRY) return
        log(`自动签到后端：今天已有 ${failedNow} 个账号失败，重试第 ${tried + 1}/${MAX_BACKEND_RETRY} 轮`)
        bumpBackendRetry()
      }
      // 失败也最多每 10 分钟试一次，避免上游抖动时打爆
      if (Date.now() - lastTry < CHECK_MS) return
      lastTry = Date.now()
      log(`自动签到跨天补跑（上次 ${st.lastDate || '无'}）`)
      await callChannelPack('usage.autoCheckin', { enabled: true }, 120_000).catch((error) => {
        log(`自动签到后端补跑异常（本地已跑）：${String(error?.message ?? error).slice(0, 80)}`)
      })
      const after = readAutoCheckinState()
      log(`自动签到补跑结果：${after.lastResult || '无返回'}`)
      // 后端补跑完成后立刻把今天这条同步进领取历史（面板重绘时还会再兜一次）
      syncBackendCheckinToHistory(after)
      refreshPanel()
    } catch (error) {
      log(`自动签到补跑异常：${String(error?.message ?? error).slice(0, 120)}`)
    } finally {
      arm()
    }
  }
  /** 排下一次「刚过午夜」的触发点（跑完自动重排，天天生效）。 */
  const arm = () => {
    if (armed !== null) clearTimeout(armed)
    const now = Date.now()
    const d = new Date()
    d.setHours(24, 0, 0, 0) // 下一个零点
    const wait = Math.max(60_000, d.getTime() - now + AFTER_MIDNIGHT_MS)
    armed = setTimeout(() => {
      armed = null
      void check()
    }, wait)
    armed.unref?.()
  }
  arm()
  const ticker = setInterval(() => { void check() }, CHECK_MS)
  ticker.unref?.()
  // 启动后先等 90 秒（避开启停阶段的采集高峰）再检查一次
  const boot = setTimeout(() => { void check() }, 90_000)
  boot.unref?.()
  return () => {
    if (armed !== null) clearTimeout(armed)
    clearInterval(ticker)
    clearTimeout(boot)
  }
}

/** 全覆盖渠道列表（与 auto-checkin 一致；qodercn 用于汇总提示）。 */
const ALL_PROVIDERS = ['buddy', 'codearts', 'lobsterai', 'trae', 'qodercn', 'monkeycode', 'baizhi']
/**
 * **支持 `credits.status` RPC 的渠道**（2026-12-09 补）。
 *
 * `ALL_PROVIDERS` 是「签到覆盖范围」，含 qodercn / raccoon —— 它们只用于汇总提示
 * （qodercn 签到走 `claimAll`、raccoon 只有一次性登录奖励），
 * **没有 `credits.status` 实现**。而 harvestAutoDetail 之前无条件对全部
 * 渠道调它，于是每轮固定产生 2 条 `bad-request unsupported provider`：
 *
 *   credits.status: 1ms ok=false bad-request unsupported provider: qodercn
 *   credits.status: 0ms ok=false bad-request unsupported provider: raccoon
 *
 * 这两条既浪费 RPC 往返、又把 run.log 的失败计数搅浑（真故障混在预期噪音里
 * 很难一眼看出来）。这里显式列出支持的渠道，调用前过滤。
 *
 * ⚠️ 新增渠道时：先确认它的 adapter 实现了 `credits.status`，再决定要不要进来。
 */
const CREDITS_STATUS_PROVIDERS = new Set(['buddy', 'codearts', 'lobsterai', 'trae', 'minimax'])
/**
 * 真正支持签到的渠道。判定依据（2026-12-11 逐渠道实测上游接口 + adapter 源码）：
 *   - buddy/codearts/lobsterai/trae：credits.status 返回 ok=true，有每日签到
 *   - qodercn：credits.claimAll 走 claimQoderDailyCheckin，实测今日 +100/号
 *   - minimax：channel-pack 有 signin/status + signin/claim，实测 400~1000/天
 *   - lingxi：魔桥 adapter 有 checkIn，实测每日签到 reward=200（此前从未领过）
 *   - monkeycode：插件本地直连（lib/local-mkbz.mjs），
 *     challenge → 本地解 Cap PoW → redeem → checkin，实测无需人工
 *     ⚠️ 只认网页登录态 cookie：凭据里没 session_cookie 的号签不了到
 *     （API Key 打平台接口恒 401），签到会明确回「未配置会话」而不是静默失败。
 *
 * ⚠️ **2026-12-11 用户要求：没有签到功能、或不用签到就直接到账的渠道，一律移出本集合**
 * —— 它们不再显示「一键领取」按钮，「全部领取」与「自动签到」也不包含它们。
 *   余额采集、账号行积分显示、渠道卡本身都**不受影响**。
 *
 *   - loomy：移出。`/points/first-login` 只是把每日 5000 额度**重置**，
 *     不产生新积分（实测三个号 balance 恒 5000、发放记录只有一条注册奖励）。
 *     面板上「3 个今天已领」会让人以为天天都在进账，实际一分没多。
 *   - meoo：移出。秒悟没有签到接口，2000 分是「每天第一次用登录态打开网页」
 *     时服务端**自动**发放的，插件只能事后查询到账没有，无法领取。
 *   - raccoon：本来是「每日积分服务端自动发放」+ 一次性登录奖励（onboarding），
 *     没有每日签到接口。
 *   - scnet：adapter 无签到接口。
 *   - baizhi：2026-12-09 用户要求从签到范围移除，不再显示「一键领取」按钮。
 */

/** 可登录渠道（点渠道名直接跳授权页）。minimax 走 channel-pack 的设备码 OAuth。 */


/** 把 channel-pack 的 claim summary 压成短文案。 */
function describeClaimSummary(summary) {
  if (!summary || typeof summary !== 'object') return '完成'
  const parts = []
  const claimed = Number(summary.claimed ?? 0)
  const already = Number(summary.alreadyClaimed ?? 0)
  const failed = Number(summary.failed ?? 0)
  const credit = Number(summary.totalCredit ?? 0)
  if (claimed > 0) parts.push(`+${credit} 分`)
  if (already > 0) parts.push(`${already} 已领`)
  if (failed > 0) parts.push(`${failed} 失败`)
  if (parts.length === 0) return '无领取'
  return parts.join(' · ')
}

/**
 * 积分按到期日升序：0 = 上游没给到期日，排在最后（不能丢，面板要显示金额）。
 * 全量与部分采集合并后都要过这一遍。
 */
function sortGrants(list) {
  return [...list].sort((a, b) => {
    if (a.expiresAt === 0 && b.expiresAt === 0) return 0
    if (a.expiresAt === 0) return 1
    if (b.expiresAt === 0) return -1
    return a.expiresAt - b.expiresAt
  })
}

/**
 * 采集余额。
 *
 * @param {{ providers?: Set<string> } | null} [scope] 省略 = 全量；给了 provider 集合 =
 *   只采这些渠道所在的组（channel-pack 组再按 provider 精确过滤），其余组沿用旧快照。
 */
async function collect(scope = null) {
  const only = scope?.providers instanceof Set && scope.providers.size > 0 ? scope.providers : null
  /** 用户动作触发的采集（手动刷新 / 签到 / 登录回填）：不受账号级限额拦截。 */
  const force = scope?.force === true
  const groups = only === null
    ? ['meoo', 'lingxi', 'qwenwork', 'channel-pack', 'mkbz']
    : [...new Set([...only].map((p) => COLLECT_GROUP[p]).filter(Boolean))]
  const jobs = []
  if (groups.includes('meoo')) jobs.push(['meoo', () => collectMeoo(force)])
  if (groups.includes('lingxi')) jobs.push(['lingxi', () => collectLingxi(force)])
  if (groups.includes('qwenwork')) jobs.push(['qwenwork', () => collectQwenwork()])
  // channel-pack 渠道（buddy/trae/lobsterai/raccoon/loomy/qodercn/codearts）统一采集，
  // 每笔余额带 accountId，既能汇总到渠道行，也能显示到账号行。
  if (groups.includes('channel-pack')) jobs.push(['channel-pack', () => collectChannelPack(only, force)])
  // MonkeyCode / 百智云：本地直连采集，与 channel-pack 组并行（不同域名，不抢节流）
  if (groups.includes('mkbz')) jobs.push(['mkbz', () => collectMkbz(only, force)])
  const results = await Promise.allSettled(jobs.map(([, fn]) => fn()))
  // 当前展开的渠道每轮都预取模型数：保证「模型（N）」在点开前就是真实值
  if (activeProvider !== null && (only === null || only.has(activeProvider))) void preloadModels(activeProvider)
  const grants = []
  const failed = []
  // 部分采集：只替换本轮**真正采到**的渠道，其它渠道的旧数据原样保留。
  // 注意 channel-pack 组一个函数管 8 个渠道：展开 buddy 时只会采 buddy，
  // 不能把整组 8 个 source 都当成「已替换」，否则其它 7 个渠道的积分会瞬间消失。
  const touchedSources = new Set()
  /**
   * 本轮**逐渠道**采到的 provider（部分采集时与「整组替换」不同）。
   *
   * ⚠️ channel-pack 组一直是整组口径（8 个渠道共用一个采集函数），mkbz 组则是
   * 三个渠道各自独立采集 —— 部分采集时只采其中一个，另两个的旧余额必须留着。
   * 这个集合给出逐渠道口径；有它时优先用它，别按整组算。
   */
  const touchedProviders = new Set()
  const fullyTouched = new Set()

  jobs.forEach(([name], index) => {
    const result = results[index]
    if (result.status === 'fulfilled') {
      const value = result.value
      if (Array.isArray(value)) {
        grants.push(...value)
      } else if (value !== null && typeof value === 'object' && Array.isArray(value.grants)) {
        grants.push(...value.grants)
        if (value.failed === true) failed.push(name)
        // 部分采集时逐渠道标记「已替换」，别把整组都算进去
        if (Array.isArray(value.touchedProviders) && value.touchedProviders.length > 0) {
          for (const p of value.touchedProviders) touchedProviders.add(p)
        }
      }
    } else {
      failed.push(name)
      // ⚠️ 必须记原因：以前只 push 名字，采集整体抛错时日志里只有
      // 「快照渠道里少一个渠道」，完全看不出是鉴权、网络还是代码错。
      const why = result.reason
      diag(`采集组 ${name} 失败：${String(why?.message ?? why).slice(0, 160)}`)
    }
  })
  const now = Date.now()
  // expiresAt=0 表示上游没给到期日 —— 这类余额**必须保留**（面板要显示金额），
  // 以前这里是 `expiresAt > now`，把 0 全过滤掉了，表现就是「渠道/账号后面的积分全没了」。
  const fresh = grants.filter((g) => g.expiresAt === 0 || g.expiresAt > now)
  for (const [name] of jobs) {
    if (name !== 'channel-pack') {
      // 逐渠道口径优先（mkbz 组部分采集时只替换采到的那几个渠道）
      const per = GROUP_SOURCES[name]?.filter((p) => touchedProviders.has(p)) ?? []
      if (per.length > 0) {
        for (const p of per) touchedSources.add(p)
      } else {
        for (const s of GROUP_SOURCES[name] ?? []) touchedSources.add(s)
      }
      fullyTouched.add(name)
      continue
    }
    const touched = only === null ? PACK_PROVIDERS : PACK_PROVIDERS.filter((p) => only.has(p))
    for (const p of touched) touchedSources.add(p)
    // 只有整组 8 个渠道都采过，才算「这个组的失败记录可以清」
    if (only === null || PACK_PROVIDERS.every((p) => only.has(p))) fullyTouched.add(name)
  }
  const kept = only === null ? [] : snapshot.grants.filter((g) => !touchedSources.has(g.source) && (g.expiresAt === 0 || g.expiresAt > now))
  const live = sortGrants([...kept, ...fresh])
  const keptFailed = only === null ? [] : snapshot.failed.filter((name) => !fullyTouched.has(name))
  snapshot = { at: now, fullAt: only === null ? now : (snapshot.fullAt ?? 0), grants: live, failed: [...keptFailed, ...failed] }
  // 诊断：本轮 snapshot 里每个渠道的合计（确认 CodeArts 等是否真的进了面板数据）
  const bySrc = {}
  for (const g of live) bySrc[g.source] = (bySrc[g.source] ?? 0) + g.amount
  diag(`快照渠道（${only === null ? '全量' : '部分'}）: ${JSON.stringify(bySrc)}`)
  // 落盘：下次引擎启动时长条立刻能显示这一份，不用等首轮采集跑完
  persistSnapshotCache()
  return snapshot
}

/** 这次采集是不是全量（没有指定 provider 集合，含只带 force 的 scope）。 */
function isFullScope(scope) {
  return !(scope?.providers instanceof Set && scope.providers.size > 0)
}

/**
 * 把补采请求排到在途采集之后，多次请求合并成一次。
 *
 * 合并规则：范围取更全的（部分 → 全量），force 取「或」——只要有一个等待者
 * 是用户动作，补采就按 force 跑。
 */
function queueRefreshAfterInflight(scope) {
  const force = scope?.force === true
  if (pendingRefresh === null) {
    const entry = { scope, force, promise: null }
    entry.promise = inflight.catch(() => {}).then(() => {
      pendingRefresh = null
      const base = entry.scope ?? {}
      return scheduleRefresh(entry.force ? { ...base, force: true } : entry.scope)
    })
    pendingRefresh = entry
    return entry.promise
  }
  pendingRefresh.force = pendingRefresh.force === true || force
  if (!isFullScope(pendingRefresh.scope) && isFullScope(scope)) pendingRefresh.scope = scope
  return pendingRefresh.promise
}

function scheduleRefresh(scope = null) {
  if (inflight !== null) {
    const wantFull = isFullScope(scope)
    const inFlightFull = isFullScope(inflightScope)
    const force = scope?.force === true
    // 需要补采的两种情况：① 要全量、在途只是部分；② 要 force、在途不是 force。
    if ((wantFull && !inFlightFull) || (force && inflightForce !== true)) {
      return queueRefreshAfterInflight(scope)
    }
    return inflight
  }
  inflightScope = scope
  inflightForce = scope?.force === true
  inflight = collect(scope)
    .catch(() => {
      snapshot = { ...snapshot, at: Date.now(), failed: [...new Set([...(snapshot.failed ?? []), 'all'])] }
    })
    .finally(() => {
      inflight = null
      inflightScope = null
      inflightForce = false
    })
  return inflight
}

/**
 * 强制重新采集：登录回填后用。
 *
 * scheduleRefresh 有在途去重（inflight 非空直接返回旧 promise），回填那一刻
 * 若正好有一次采集在跑，新账号的余额就采不到——面板上账号出来了、积分还是空的。
 * 这里等当前采集结束后再补一次，保证拿到的是回填之后的凭据。
 */
async function refreshAfterLogin(label) {
  try {
    if (inflight !== null) await inflight.catch(() => {})
    // force：登录回填后必须拿到新账号的余额，不受限额拦截
    await scheduleRefresh({ force: true })
    diag(`${label} 回填后已重新采集`)
  } catch { /* 采集失败不影响回填本身 */ }
  refreshPanel()
}

/**
 * 调 webServer 上注册的路由（千问办公 / 魔桥）。它们的 handler 是 node(http) 风格，
 * 直接拿 route.handler 并喂一个最小的 mock req/res，跳过 HTTP 与鉴权。
 */
async function callWebRoute(path, method = 'POST', body = undefined, timeoutMs = 30_000) {
  const ws = PLUGIN_CTX?.get?.('webServer', false)
  const route = typeof ws?.responderFor === 'function' ? ws.responderFor(path) : undefined
  const target = typeof ws?.match === 'function' ? ws.match(path) : route
  if (typeof target?.handler !== 'function') {
    // 引擎刚启动时网关可能还没注册路由：统一记 not-ready，调用方跳过而不是报错
    return { ok: false, error: { code: 'not-ready', message: '网关尚未就绪' } }
  }
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = {
    method,
    url: path,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) },
    async *[Symbol.asyncIterator]() { if (payload !== '') yield Buffer.from(payload) },
  }
  const out = { status: 0, text: '' }
  const res = {
    writeHead(status) { out.status = status; return res },
    setHeader() { return res },
    end(chunk) { if (chunk !== undefined && chunk !== null) out.text += String(chunk); return res },
    write(chunk) { if (chunk !== undefined && chunk !== null) out.text += String(chunk); return true },
    on() { return res },
    once() { return res },
    emit() { return false },
  }
  let timer
  try {
    const work = Promise.resolve(target.handler(req, res))
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
    })
    await Promise.race([work, guard])
    if (out.status >= 400) return { ok: false, error: { code: out.status, message: out.text.slice(0, 200) || '请求失败' } }
    let value = {}
    try { value = out.text === '' ? {} : JSON.parse(out.text) } catch { value = { raw: out.text } }
    return { ok: true, value }
  } catch (e) {
    return { ok: false, error: { code: 'exception', message: e instanceof Error ? e.message : String(e) } }
  } finally {
    clearTimeout(timer)
  }
}

/** 引擎刚启动时 model-pool 可能还没就绪：meoo 渠道失败就延迟重试，直到采到为止。 */
/**
 * 同一个进程里只跑一条 meoo 重试链。
 *
 * 还有个冷却：面板与状态条的 data handler 每次重绘都会重新执行，没有冷却时
 * 「跑完一条链 → 立刻又起一条」，实测变成每 9 秒采一次 meoo（2026-12-08）。
 * 失败收手后 5 分钟内不再自动重试；用户手动刷新仍会正常采集。
 */
let meooRetryRunning = false
let meooRetryUntil = 0
function scheduleMeooRetry(report, maxAttempts) {
  if (meooRetryRunning) return
  if (Date.now() < meooRetryUntil) return
  meooRetryRunning = true
  let attempt = 0
  const finish = (ok) => {
    meooRetryRunning = false
    if (ok !== true) meooRetryUntil = Date.now() + 5 * 60_000
  }
  const tryOnce = () => {
    attempt += 1
    // 只采 meoo 一家：以前每 4 秒重试都是**全量重采**，meoo 一直失败时
    // 等于每 4 秒把所有渠道打一遍（日志里「采集 mkbz」高频出现的一半来源）。
    scheduleRefresh({ providers: new Set(['meoo']) }).then(() => {
      report?.()
      const alive = Array.isArray(snapshot.failed) && snapshot.failed.includes('meoo')
      if (alive && attempt < maxAttempts) setTimeout(tryOnce, 5000).unref?.()
      else finish(!alive)
    }).catch(() => {
      if (attempt < maxAttempts) setTimeout(tryOnce, 5000).unref?.()
      else finish(false)
    })
  }
  tryOnce()
}

const fmtAmount = (value) => {
  const n = Math.round(value)
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : String(n)
}

/** 不走 channel-pack 的渠道：登录/删除走各自接入页的路由。 */
const EXTERNAL_PROVIDERS = ['qwenwork', 'qwenwork-intl', 'meoo', 'lingxi', 'scnet']
/** 外部渠道里支持签到的（魔桥有签到接口；千问办公没有）。 */
const EXTERNAL_CHECKIN = ['meoo', 'lingxi']
/** 千问办公两个站点 → site 参数。 */
const QWENWORK_SITE = { qwenwork: 'cn', 'qwenwork-intl': 'intl' }
/** 卡片固定顺序（视图静态渲染用）。 */
/** 渠道图标（模型接入式行首图标）。 */

/** 长条用的渠道短名：24 字上限，全名会把渠道名挤掉。 */

/** 长条只有 24 字：超了就退回不带渠道的短版。 */
const fit = (text, fallback) => ([...text].length <= 24 ? text : fallback)

/** 同一渠道同一自然日的积分包合并成一笔；上游给的是精确时刻，先归到日再合并。 */
/**
 * 上游用来表示「永久」的到期日占位符，一律按 `expiresAt=0` 处理。
 *
 * 已确认的：Qoder 的 `addOnQuota` 回 `253402214400000`（9999-12-31）。
 * 这类值既不是 0（长期）也不在 30 天窗口内，会被积分页的筛选**静默丢弃**
 * ——表现是「渠道页有合计，积分页一行都没有」。
 *
 * 阈值取 `now + 50 年`：真实的额度到期不可能那么远，而任何「9999 年」
 * 之类的写法都必然超过。放在汇总层而不是各家采集函数里，是为了让
 * **未来新增渠道**自动受保护 —— 采集端逐家修，新渠道一定还会漏一次。
 */
function isPermanentExpiry(expiresAt, now = Date.now()) {
  return Number.isFinite(expiresAt) && expiresAt > now + PERMANENT_EXP_MS
}

function groupGrants() {
  const groups = new Map()
  for (const grant of snapshot.grants) {
    // expiresAt=0 或「永久占位符」都归入无到期日组，不跟真实日期混
    const effExp = isPermanentExpiry(grant.expiresAt) ? 0 : grant.expiresAt
    const day = effExp > 0 ? dayKey(effExp) : 'none'
    const key = `${grant.source}|${day}`
    const current = groups.get(key) ?? { source: grant.source, expiresAt: effExp, amount: 0 }
    if (effExp > 0 && (current.expiresAt === 0 || effExp < current.expiresAt)) {
      current.expiresAt = effExp
    }
    current.amount += grant.amount
    groups.set(key, current)
  }
  // 未知到期日的排最后，有日期的按时间升序
  return [...groups.values()].sort((a, b) => {
    if (a.expiresAt === 0 && b.expiresAt === 0) return 0
    if (a.expiresAt === 0) return 1
    if (b.expiresAt === 0) return -1
    return a.expiresAt - b.expiresAt
  })
}

/** 「添加账号」后的两个登录入口：只在 5 分钟内有效，过期自动收起。 */
function buildMkbzChoices(en) {
  const p = mkbzChoice.provider
  if (p === '') return []
  /**
   * 灵犀的副文案单独写：登录只是为了把 `wps_sid` 落进那个容器，
   * 插件下轮采集会自动取回来（见 syncLiveCookiesFor），不用手动复制 cookie。
   */
  const isCookieLogin = COOKIE_LOGIN_PROVIDERS.has(p)
  // ⚠️ 不要求 activeProvider === p：那两行挂在**渠道块内**，而渠道块只在
  // 展开该渠道时渲染。若强制相等，恰好在别的渠道展开时点的「添加账号」
  // 就永远看不到那两行（现场：提示出了、按钮不出现）。
  if (Date.now() - mkbzChoice.at > 5 * 60_000) return []
  return [
    {
      title: en ? 'Open in WeChat' : '用微信打开',
      subtitle: isCookieLogin
        ? (en ? 'Log in there; this plugin reads the session back automatically' : '在里面登录即可，插件会自动把登录态取回来')
        : (en ? 'Send to File Transfer, then tap the link' : '发给文件传输助手，点开登录；登录态落在微信里'),
      icon: 'chat',
      action: { id: 'mkbz-open', args: { provider: p, how: 'wechat' } },
    },
    {
      title: en ? 'Open in browser' : '用浏览器打开',
      subtitle: isCookieLogin
        ? (en ? 'Via / any browser — session is picked up automatically' : 'Via 或任意浏览器，登录后自动同步')
        : (en ? 'System browser picker' : '系统浏览器选择器（Via / 内置浏览器等）'),
      icon: 'globe',
      action: { id: 'mkbz-open', args: { provider: p, how: 'browser' } },
    },
  ]
}

/** 详情面板的数据：表头提示、明细行、页脚。视图用绑定取值，刷新时只更新数据。 */
function buildData(locale) {
  const en = String(locale).startsWith('en')
  const now = Date.now()
  const groups = groupGrants()
  const login = readPoolLoginState()
  const ext = readExternalChannels()
  const loginMerged = {
    providers: [...login.providers, ...ext.providers].sort((a, b) => b.enabled - a.enabled || b.total - a.total),
    rows: [...login.rows, ...ext.rows],
  }
  const signin = readAutoCheckinState()
  const packExpiry = readPackExpiryMap()
  // 账号数只算面板真的会展示的渠道（CARD_ORDER）。账号池里可能有
  // monkeycode / opencode / baizhi 这类本面板没有渠道卡的账号，算进来会
  // 出现「顶部 30 个账号，列表加起来只有 25 个」的错位，用户看到的就是数字不对。
  const visibleRows = loginMerged.rows.filter((r) => CARD_ORDER.includes(r.provider))
  const totalAccounts = visibleRows.length
  // 「已登录」按真实状态算：本地 enabled + token 未过期 + 本轮采集没判失效
  const enabledAccounts = visibleRows.filter((r) => {
    if (r.enabled !== true) return false
    const exp = packExpiry.get(r.accountId)
    if (exp !== undefined && exp <= Date.now()) return false
    return authByAccount.get(r.accountId)?.state !== 'expired'
  }).length
  // 模型接入式：渠道一行一组，点开看该渠道的账号明细
  const providerRows = loginMerged.providers.map((p) => {
    const expanded = activeProvider === p.provider
    return {
      title: PROVIDER_LABEL[p.provider] ?? p.provider,
      subtitle: `${p.enabled}/${p.total} ${en ? 'accounts' : '个号'}`,
      trailing: expanded ? '▾' : '▸',
      icon: PROVIDER_ICON[p.provider] ?? 'server',
      ...(p.enabled === 0 ? { tone: 'bad' } : {}),
      action: { id: 'toggle-provider', args: { provider: p.provider } },
    }
  })
  // 账号显示在所属渠道行正下方：列表按展开位置切成三段
  const expandAt = activeProvider === null ? -1 : providerRows.findIndex((r) => r.action.args.provider === activeProvider)
  const beforeRows = expandAt < 0 ? providerRows : providerRows.slice(0, expandAt)
  const activeRow = expandAt < 0 ? [] : [providerRows[expandAt]]
  const afterRows = expandAt < 0 ? [] : providerRows.slice(expandAt + 1)
  // 模型接入式卡片：每渠道一个 list 组件（items 绑 data.card_<p>）
  const provMap = {}
  for (const p of loginMerged.providers) provMap[p.provider] = p
  const creditsByProvider = {}
  const creditsByAccount = {}
  const percentByProvider = new Set()
  const percentByAccount = new Set()
  // ── 渠道页口径：账号/渠道的**总余额**，不看 30 天窗口。
  // 积分页有自己的一套（soonGrants / byAccount，按到期日筛窗口），
  // 两个面板各算各的，不共用汇总——之前共用一份，改一边另一边就崩。
  for (const g of snapshot.grants) {
    creditsByProvider[g.source] = (creditsByProvider[g.source] ?? 0) + g.amount
    if (g.percent === true) percentByProvider.add(g.source)
    if (g.accountId !== undefined && g.accountId !== '') {
      creditsByAccount[g.accountId] = (creditsByAccount[g.accountId] ?? 0) + g.amount
      if (g.percent === true) percentByAccount.add(g.accountId)
    }
  }
  /** 积分文本：百分比额度显示「剩 62%」，其余显示「剩 1.3万 分」。 */
  const creditText = (value, isPercent) => isPercent
    ? `${en ? 'left' : '剩'} ${Math.round(value)}%`
    : `${en ? 'left' : '剩'} ${fmtAmount(value)}${en ? '' : ' 分'}`
  /** 有余额接口但当前为 0 的渠道也要显示「剩 0 分」，不能留空像没接一样。 */
  const hasBalanceApi = (p) => ['meoo', 'lingxi', 'qwenwork', 'qwenwork-intl', 'raccoon', 'qodercn', 'trae', 'lobsterai', 'loomy', 'codearts', 'buddy', 'minimax'].includes(p)
  /** 账号行：有凭证且该渠道有余额接口就显示积分（哪怕是 0）。 */
  const accountHasApi = (accountId) => {
    if (!accountId) return false
    const p = accountId.split(':')[0]
    if (hasBalanceApi(p)) return true
    // channel-pack 账号是裸 id（buddy-xxx），取前缀匹配
    return hasBalanceApi(p.replace(/-.*$/, ''))
  }
  const cardRows = {}
  for (const p of CARD_ORDER) {
    const prov = provMap[p] ?? { total: 0, enabled: 0 }
    const expanded = activeProvider === p
    const credit = creditsByProvider[p]
    // 副标题：账号数 + 登录态（采集判定出的失效账号数，跟模型接入一致）
    const bits = [`${en ? 'accounts' : '账号'} ${prov.enabled}/${prov.total}`]
    const expiredCount = (loginMerged.rows ?? []).filter((r) => {
      if (r.provider !== p) return false
      const exp = packExpiry.get(r.accountId)
      if (exp !== undefined) return exp <= Date.now()
      return authByAccount.get(r.accountId)?.state === 'expired'
    }).length
    if (expiredCount > 0) bits.push(en ? `${expiredCount} expired` : `${expiredCount} 个登录失效`)
    // 渠道没展开时，它的提示不在视图里（提示挂在渠道块下面）。
    // 在卡片行副标题挂个短标记，不然用户点了操作看不到反馈。
    const own = pendingNotice(p) ?? loginNoticeText(p)
    if (own !== '') bits.push(own.length > 18 ? `${own.slice(0, 18)}…` : own)
    // 积分放 trailing（最醒目的位置）；展开箭头挪到标题前面，
    // 这样展开/收起时积分也一直可见（以前一展开 trailing 就变成 ▾，积分消失）。
    // 0 分也要显示「剩 0 分」：Qoder 这种全 0 渠道以前整行右侧空白，
    // 看起来像采集坏了。只有「采集失败、本轮没拿到值」才留空。
    // 没有余额接口的渠道（scnet）不写：留空，不标「无限」也不标「未知」。
    // 积分只显示数字：有效期信息统一由「30 天积分表」承载（那里有真实到期日与天数）。
    // 往 trailing 里塞「（当日有效）」会被省略成「今日签到...」，而且各行宽度不一。
    const creditTrail = credit !== undefined && (credit > 0 || hasBalanceApi(p))
      ? creditText(credit, percentByProvider.has(p))
      : prov.enabled > 0 ? '' : (en ? 'off' : '未接入')
    cardRows[p] = [{
      title: `${expanded ? '▾ ' : (prov.enabled > 0 ? '▸ ' : '')}${PROVIDER_LABEL[p] ?? p}`,
      // 副标题不再拼厂商前缀：渠道名本身已经足够（如「千问办公」「WPS 灵犀」），
      // 再叠一层「千问 · 账号 1/1」只是重复占宽。
      subtitle: `${bits.join(' · ')}${prov.enabled > 0 ? (en ? ' · on' : ' · 已接入') : ''}`,
      ...(creditTrail !== '' ? { trailing: creditTrail } : {}),
      icon: PROVIDER_ICON[p] ?? 'server',
      ...(prov.enabled === 0 || expiredCount > 0 ? { tone: 'bad' } : {}),
      action: { id: 'toggle-provider', args: { provider: p } },
    }]
  }
  // 账号行显示手机号：凭证里有完整号就用完整号；只有掩码（上游只回掩码的渠道）
  // 就显示掩码；没有手机号的（昵称型）保留昵称。
  const phoneOf = (() => {
    const map = new Map()
    try {
      const creds = readCredentials()
      // state.json 只读一次：原来在账号循环里逐条 readCredentialRefMap()，
      // N 个账号就 N 次读盘解析，buildData 每帧渲染都重复一遍
      const refMap = readCredentialRefMap()
      for (const [key, c] of Object.entries(creds)) {
        if (c === null || typeof c !== 'object') continue
        const raw = String(c.phone ?? c.mobile ?? '')
        const nick = String(c.nickname ?? '')
        const id = refMap[key]
        if (id === undefined) continue
        // 手机号形态宽松判定：完整号（13730452907）或任意星数掩码（137****2907 / 137******07）
        const looksPhone = (v) => /^1[3-9]?[0-9*]{8,10}$/.test(v) && /\d/.test(v)
        if (looksPhone(raw)) map.set(id, raw)
        else if (looksPhone(nick)) map.set(id, nick)
      }
    } catch { /* 读不到就全用昵称 */ }
    return map
  })()
  const accountsByProvider = {}
  for (const a of loginMerged.rows) {
    const selected = activeAccount !== null && a.accountId === activeAccount
    const hit = a.accountId === '' ? undefined : checkinByAccount.get(a.accountId)
    const today = fullDayKey(Date.now())
    const extLabel = a.external && a.external.label !== '' && a.external.day === today ? a.external.label : ''
    const hitFresh = hit !== undefined && hit !== null && (hit.day === today || Date.now() - hit.at < 30 * 60 * 1000)
    const list = accountsByProvider[a.provider] ?? []
    // 账号名后面跟剩余积分（和 meoo 渠道行同款）；签到标签降级到 trailing。
    const accCredit = creditsByAccount[a.accountId]
    // 0 分也要显示「剩 0 分」：只要该渠道有余额接口、本轮确实采到了值（哪怕 0），
    // 就画出来，避免「空白像没接/坏了」。采集失败时 accCredit 是 undefined，仍留空。
    const creditBit = accCredit !== undefined && (accCredit > 0 || accountHasApi(a.accountId))
      ? creditText(accCredit, percentByAccount.has(a.accountId))
      : ''
    // 真实登录态：优先用采集时接口返回的 401/403，其次网关 error，
    // 最后才退回 state.json 的 enabled（那个只反映本地开关，上游吊销 token 时是过时的）
    const authHit = authByAccount.get(a.accountId)
    // 登录态：本轮采集结果（authByAccount）最权威——它直接反映接口 401/403；
    // 其次 token 有效期（pack 渠道），再次 externalAuthError（网关渠道标记）。
    // 之前账号行漏了 expired 分支，出现「渠道卡说失效、账号行还说启用」的矛盾。
    const expiryMs = packExpiry.get(a.accountId)
    let realState = ''
    if (authHit?.state === 'ok') realState = 'ok'
    else if (authHit?.state === 'expired') realState = 'expired'
    else if (expiryMs !== undefined) realState = expiryMs > Date.now() ? '' : 'expired'
    else if (a.externalAuthError === true) realState = 'expired'
    const stateBit = realState === 'expired'
      ? (en ? 'expired' : '登录失效')
      : realState === 'ok'
        ? (en ? 'active' : '已登录')
        : a.enabled ? (en ? 'enabled' : '启用') : (en ? 'disabled' : '停用')
    // 和「模型接入」一样：账号行右侧永远是积分（最重要），
    // 签到/领取结果降到副标题里，避免把积分挤走
    const checkinBit = hitFresh ? hit.label : (extLabel !== '' ? extLabel : '')
    list.push({
      title: `${selected ? '✓ ' : ''}${phoneOf.get(a.accountId.replace(`${a.provider}:`, '')) ?? phoneOf.get(a.accountId) ?? a.nickname}`,
      subtitle: [stateBit, checkinBit].filter((s) => s !== '').join(' · '),
      ...(creditBit !== '' ? { trailing: creditBit } : {}),
      ...(selected ? { tone: 'info' } : (realState === 'expired' || !a.enabled) ? { tone: 'bad' } : {}),
      ...(a.accountId === '' ? {} : { action: { id: 'select-account', args: { accountId: a.accountId, provider: a.provider } } }),
    })
    accountsByProvider[a.provider] = list
  }
  const activeAccounts = activeProvider !== null ? (accountsByProvider[activeProvider] ?? []) : []
  const loginSummary = totalAccounts === 0
    ? (en ? 'No accounts connected' : '渠道池没有账号')
    : enabledAccounts === totalAccounts
      ? (en ? `All ${totalAccounts} accounts logged in` : `全部 ${totalAccounts} 个账号已登录`)
      : (en ? `${enabledAccounts}/${totalAccounts} accounts logged in` : `${enabledAccounts}/${totalAccounts} 个账号已登录`)
  const loginTone = enabledAccounts === 0 ? 'bad' : enabledAccounts < totalAccounts ? 'warn' : 'good'
  // 渠道页顶部总积分：所有渠道余额合计（没有余额数据的渠道不入合计）。
  // 口径与各渠道行一致：qwenwork 这类 token 数按原数字加，不换算。
  const totalCredit = snapshot.grants.reduce((sum, g) => {
    return sum + (Number.isFinite(g.amount) ? g.amount : 0)
  }, 0)
  const totalCreditText = en ? `Total ${fmtAmount(totalCredit)} credits` : `总积分 ${fmtAmount(totalCredit)} 分`
  const signedToday = typeof signin.lastDate === 'string' && signin.lastDate !== '' && signin.lastAt > 0
  // 连续签到天数（「签到详情」块里的汇总也看这份历史）。
  // 先把后端当天的自动签到结果同步进来：pack 自己定时跑完时，这里一渲染就补上，
  // 不用等下一次手动领取或重启。
  syncBackendCheckinToHistory(signin)
  const checkinHistory = readCheckinHistory()
  const streak = checkinStreak(checkinHistory)
  // 「签到详情」：keyValue 只留「今日签到 / 连续签到」，明细收进一个可折叠块
  // （标题行点击展开/收起，交互与渠道卡的「模型（n）▸」一致）。
  //
  // ⚠️ 以前直接显示后端 pack 的 lastResult 原文：那是它自己拼的一长串，
  // 里面「Qoder（10点）」重复十几遍，而且只算它管的 7 个渠道、把「今天已领」
  // 的渠道排除在「N 个渠道」之外 —— 现场就被读成「10 个渠道只签了 6 个」。
  // 现在统一从 checkin-history.json 今天的 targets 取数。
  const todayKeyText = fullDayKey(Date.now())
  const todayRun = checkinHistory.find((r) => r.day === todayKeyText)
  // 列表是动态的：今天记录里**签到成功**的渠道都进来（含 meoo 这类新接入的、
  // 只在渠道页单独点过「一键领取」的），不按固定名单挑。
  // 仍然只收 CHECKIN_PROVIDERS 里的渠道 —— 那是「这个渠道有没有签到接口」的
  // 能力判定，不是展示名单；百智云已移出，历史旧记录不会再冒出来。
  // 顺序按渠道卡的 CARD_ORDER，未知渠道排末尾。
  const todayTargets = runTargets(todayRun ?? {})
    .filter((t) => t.ok === true && CHECKIN_PROVIDERS.has(t.provider))
    .sort((a, b) => {
      const ia = CARD_ORDER.indexOf(a.provider)
      const ib = CARD_ORDER.indexOf(b.provider)
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
    })
  const todayOk = todayTargets.filter((t) => t.ok === true).length
  const todayGained = todayTargets.reduce((s, t) => s + numOf(t.credit), 0)
  /**
   * 把三种来源的签到文案统一拆成账号计数：
   *   - pack：「3 个 +300积分」（全部是今天新领）
   *   - pack：「2 个今天已领」
   *   - 本地直连 / 灵犀：「领 1，已领 0，败 0，+100 分」（前缀名已由调用方去掉）
   * 面板副标题统一按「已领 X 个 · 领 Y 个 [· 败 Z 个]」显示，不再照搬各家原文。
   */
  const checkinCounts = (raw) => {
    const text = String(raw ?? '')
    const full = /领\s*(\d+)\s*[，,、]\s*已领\s*(\d+)\s*[，,、]\s*败\s*(\d+)/.exec(text)
    if (full !== null) return { claimed: Number(full[1]), already: Number(full[2]), failed: Number(full[3]) }
    const alreadyOnly = /^(\d+)\s*个\s*今天已领/.exec(text)
    if (alreadyOnly !== null) return { claimed: 0, already: Number(alreadyOnly[1]), failed: 0 }
    const claimedOnly = /^(\d+)\s*个\s*\+/.exec(text)
    if (claimedOnly !== null) return { claimed: Number(claimedOnly[1]), already: 0, failed: 0 }
    return { claimed: 0, already: 0, failed: 0 }
  }
  const checkinDetailRows = todayTargets.map((t) => {
    const ok = t.ok === true
    const label = PROVIDER_LABEL[t.provider] ?? t.provider
    const counts = checkinCounts(t.text)
    // 统一格式：已领 X 个 · 领 Y 个（失败才追加）
    const bits = en
      ? [`${counts.already} claimed`, `${counts.claimed} new`]
      : [`已领 ${counts.already} 个`, `领 ${counts.claimed} 个`]
    if (counts.failed > 0) bits.push(en ? `${counts.failed} failed` : `败 ${counts.failed} 个`)
    const subtitle = ok ? bits.join(' · ') : (en ? `${bits.join(' · ')} · failed` : `${bits.join(' · ')} · 失败`)
    // 右侧显示**今天该渠道累计领到的分**（同一天多轮由 mergeRuns 累加，不是余额）。
    // 今天确实没记到分（如奖励当轮已领、未产生新入账）时写「已领」，不写 +0。
    const credit = numOf(t.credit)
    return {
      title: label,
      subtitle,
      trailing: ok
        ? (credit > 0 ? `+${credit}` : (en ? 'already' : '已领'))
        : (en ? '✗ failed' : '✗ 失败'),
      icon: PROVIDER_ICON[t.provider] ?? 'server',
      tone: ok ? (credit > 0 ? 'good' : 'muted') : 'bad',
    }
  })
  // 签到详情块：排版与上方渠道卡完全一致（▸ 标题 / 副标题 / 右侧汇总 / 点整行展开）。
  // 「今日签到 / 连续签到」并进副标题，不再各占一行，也不再单独画一张 keyValue。
  //
  // ⚠️ 收起时**不能给空数组**（App 会把空 list 画成「暂无数据」），所以标题行
  // 和明细放在同一个 list 里：收起 = 只有标题行，展开 = 标题行 + 逐渠道明细。
  // 今日已签的判定：后端 pack 的报告 + 今天历史里有没有成功渠道，两者取并集
  // （只信 pack 的话，本地 MonkeyCode/百智云 签了也显示「未签」）。
  const checkedToday = signedToday || todayOk > 0
  const todayBits = [checkedToday ? (en ? 'checked today' : '今日已签') : (en ? 'not checked' : '今日未签')]
  if (streak > 0) todayBits.push(en ? `${streak}-day streak` : `连续 ${streak} 天`)
  const checkinBlockItems = [
    {
      title: `${checkinDetailOpen ? '▾ ' : '▸ '}${en ? 'Check-in details' : '签到详情'}`,
      subtitle: todayBits.join(' · '),
      ...(todayTargets.length > 0
        ? { trailing: `${todayOk}/${todayTargets.length}${todayGained > 0 ? ` · +${Math.round(todayGained)} 分` : ''}` }
        : {}),
      icon: 'gift',
      action: { id: 'toggle-checkin-detail' },
    },
    ...(checkinDetailOpen
      ? (checkinDetailRows.length > 0
        ? checkinDetailRows
        : [{ title: en ? 'No check-in record today' : '今天还没有签到记录', tone: 'muted' }])
      : []),
  ]
  const base = {
    loginSummary,
    loginTone,
    totalCreditText,
    providerRows,
    beforeRows,
    cardRows,
    ...Object.fromEntries(CARD_ORDER.map((p) => [`card_${p}`, cardRows[p]])),
    activeRow,
    afterRows,
    activeProvider,
    activeProviderLabel: activeProvider !== null ? (PROVIDER_LABEL[activeProvider] ?? activeProvider) : '',
    activeAccounts,
    // 标题里的渠道名去掉：上面那行渠道卡已经写了，这里只标数量
    activeAccountsTitle: activeProvider === null ? '' : `账号（${activeAccounts.length}）`,
    // 标题行右侧：模型（n）▸ / 模型（n）▾
    modelsTrailing: activeProvider === null
      ? ''
      : `模型（${(modelsCache.get(activeProvider) ?? []).length}）${activeModels === activeProvider ? '▾' : '▸'}`,
    modelsExpanded: activeModels !== null && activeModels === activeProvider,
    /**
     * 展开渠道里唯一的账号区列表：账号/模型行 + 登录入口 + 该渠道操作提示。
     *
     * ⚠️ 提示与登录入口以前各挂一个独立 list（`data.mkbzChoices` /
     * `data.channelNotices`）。App 对**空数组的 list** 一律画一张「暂无数据」
     * 占位，两个都空时面板里就并排出现两张（现场截图）；视图结构在面板
     * 打开期间不重建，条件渲染和「返回空数组就收起」都不成立。
     * ⇒ 合并进这个恒有内容的列表：没账号时给一行说明，绝不留空占位。
     * 上限 50 行，超出截断（账号 + 模型 + 提示正常远不到）。
     */
    accountAreaItems: (() => {
      const modelsOpen = activeModels !== null && activeModels === activeProvider
      const body = modelsOpen
        ? ((modelsCache.get(activeModels) ?? []).length === 0
          // 还没拉到：面板内自己给个占位，而不是弹底部「加载中」条
          ? [{ title: '正在读取模型清单…', tone: 'muted' }]
          : (modelsCache.get(activeModels) ?? []).map((m) => ({
            title: m.name === m.id ? m.id : m.name,
            subtitle: m.id === m.name ? undefined : m.id,
            trailing: m.enabled ? '已开' : '已关',
            ...(m.enabled ? {} : { tone: 'bad' }),
            action: { id: 'toggle-model', args: { provider: activeModels, modelId: m.id, enabled: m.enabled } },
          })))
        : (activeAccounts.length > 0
          ? activeAccounts
          : [{ title: en ? 'No account yet — tap "Add account" below' : '这个渠道还没有账号，点下面「添加账号」登录', tone: 'muted' }])
      const tail = [
        ...buildMkbzChoices(en),
        ...(activeProvider !== null ? buildNotices('channel', activeProvider) : []),
      ]
      return [...body, ...tail].slice(0, 50)
    })(),
    checkinBlockItems,
    loginNotice: loginNoticeText(),
    // 操作提示（0.6.3）：以前放在整张列表最底部，展开的渠道在列表中间，
    // 操作提示（0.6.3）：以前放在整张列表最底部，展开的渠道在列表中间，
    // 操作完看不到提示。现在跟当前展开渠道走，显示在该渠道块的最下面；
    // 没有展开渠道时（如顶部「全部领取」）放页面顶部兜底。
    // 全局提示（全部领取、自动签到开关）放顶部；渠道自己的提示跟渠道走，
    // 已并进上面的 accountAreaItems，不再单独占一个 list。
    // 顶部提示改成 text：没提示时给空字符串，什么都不显示。
    // 以前用 list + 兜底「没有新的提示」，App 对空 list 会画「暂无数据」卡片，
    // 于是只能常驻一行废话；text 没有 items，空串就不会出现占位卡片。
    noticeText: (() => {
      const items = buildNotices('global')
      return items.map((it) => String(it.title ?? '')).filter((t) => t !== '').join(' · ')
    })(),
    noticeTone: (() => {
      const items = buildNotices('global')
      return items.length > 0 ? (items[0].tone ?? 'muted') : 'muted'
    })(),
    // 面板内提示条：只显示最近 60 秒内写入的那条
    notice: Date.now() - panelNotice.at < PANEL_NOTICE_MS ? panelNotice.text : '',
    // 短信登录（讯飞 Loomy）：面板里填手机号 → 收码 → 填码登录
    smsActive: smsFlow.stage !== '' && smsFlow.provider === activeProvider,
    smsStage: smsFlow.stage,
    smsPhoneHint: smsFlow.stage === 'code' ? `${smsFlow.phone} 已发送验证码` : '',
    smsPhone: '',
    smsCode: '', 
    noticeTone: panelNotice.tone,
    checkedToday: signedToday,
    checkinEnabled: signin.enabled === true,
    // 刷新按钮默认文案；有数据时会被 buildCreditTab 覆盖成「刷新 HH:MM」
    refreshLabel: '刷新',
  }
  if (groups.length === 0) {
    return {
      ...base,
      head: en ? 'No credit data yet' : '还没取到积分数据，稍后会自动重试',
      tone: 'info',
      columns: en ? ['Provider', 'Account', 'Expires', 'Credits'] : ['渠道', '账号', '到期', '积分'],
      rows: [],
      foot: en ? 'Credit packs do not carry over.' : '积分到期即作废，不结转。',
    }
  }
  // 提示条必须和下面的表**同一个窗口**（30 天），否则会出现
  // 「提示 7 天内 6269 分、表里却列 2.1 万」这种自相矛盾。
  // 只显示「快过期且还有分」的笔：0 分不占行，无到期日的滚动额度不进表
  // 上游偶尔给小数积分（0.4 之类），四舍五入后是 0 分，别让它占一行。
  // ⚠️ 这里直读 snapshot.grants（不经 groupGrants），所以永久占位符
  // （Qoder 的 9999-12-31 之类）也要就地剔除，否则它既不在 30 天窗口内、
  // 又不等于 0，会绕过下面的 `expiresAt > 0` 判断落进"笔数"统计里，
  // 与 `soon`（已经过滤过）口径不一致。
  const soonGrants = snapshot.grants.filter(
    (g) => g.expiresAt > 0 && !isPermanentExpiry(g.expiresAt, now)
      && Math.round(g.amount) > 0 && daysLeft(g.expiresAt, now) <= WINDOW_DAYS,
  )
  // 积分页只列「有明确到期日、30 天内到期、还有分」的笔——这些才是「将作废」的钱。
  // 无到期日的滚动额度（TRAE/CodeBuddy/千问等）不写「作废」，只在渠道页显示总额。
  // Loomy 例外：每日额度（dailyBalance）当天作废，已拆成一笔 expiresAt=今日24:00 进表。
  const soon = groups
    .filter((g) => g.expiresAt > 0 && g.amount > 0 && daysLeft(g.expiresAt, now) <= WINDOW_DAYS)
    .sort((a, b) => a.expiresAt - b.expiresAt)
  const soonTotal = soon.reduce((sum, g) => sum + g.amount, 0)
  // 笔数与下面表格的行数同口径（账号×到期日），别一个说 4 笔一个列 5 行
  const allTotal = groups.reduce((sum, g) => sum + g.amount, 0)
  const byAccount = new Map()
  for (const g of soonGrants) {
    const acc = typeof g.accountId === 'string' && g.accountId !== '' ? g.accountId : `${g.source}~default`
    const key = `${acc}|${g.expiresAt === 0 ? 'none' : dayKey(g.expiresAt)}`
    const cur = byAccount.get(key) ?? {
      source: g.source,
      accountId: typeof g.accountId === 'string' ? g.accountId : '',
      amount: 0,
      expiresAt: g.expiresAt,
    }
    cur.amount += g.amount
    // key 已含到期日（或 none），同组内 expiresAt 一致，无需再比较
    byAccount.set(key, cur)
  }
  // 合并后不足 1 分的组（几笔小数凑一起仍然是 0 分）同样不占行，
  // 否则表里会出现一行「0 分」，看着像采集坏了。
  for (const [key, value] of byAccount) {
    if (Math.round(value.amount) <= 0) byAccount.delete(key)
  }

  const head = soon.length === 0
    ? (en
        ? `Nothing expires within ${WINDOW_DAYS} days`
        : `${WINDOW_DAYS} 天内没有要过期的积分`)
    : (soon[0].expiresAt === 0
        ? (en
          ? `${byAccount.size} pack(s) · ${fmtAmount(soonTotal)} credits total (rolling, no fixed expiry)`
          : `共 ${byAccount.size} 笔 ${fmtAmount(soonTotal)} 分（滚动额度，无固定到期日）`)
        : (en
        ? `${byAccount.size} pack(s) · ${fmtAmount(soonTotal)} credits expire within ${WINDOW_DAYS} days, soonest ${dayKey(soon[0].expiresAt)}`
        : `${WINDOW_DAYS} 天内 ${byAccount.size} 笔共 ${fmtAmount(soonTotal)} 分将作废，最近 ${dayKey(soon[0].expiresAt)}`))
  // 颜色只看「最紧急那笔」离 7 天/3 天还有多远
  const tone = soon.length === 0 || soon[0].expiresAt === 0
    ? 'good'
    : daysLeft(soon[0].expiresAt, now) <= BAD_DAYS ? 'bad' : daysLeft(soon[0].expiresAt, now) <= WARN_DAYS ? 'warn' : 'good'
  // 积分页：把**每个账号**在 30 天内要过期的额度各列一行（不是按渠道合并）。
  // 数据取自 snapshot.grants（那里带 accountId），groups 已按渠道+日期合并过，拿不到账号。
  // 一行 = 一个账号在**一个到期日**上的钱（和长条口径一致）。
  // 以前按账号合并全部日期、再配最早那天，会出现「1.4万 · 6 天」——
  // 1.4万 里只有一部分是 6 天后到期的，日期和金额对不上。
  // 账号 id → 昵称（渠道池与外部渠道各自有列表）
  const nickOf = new Map()
  for (const r of [...login.rows, ...ext.rows]) {
    if (r.accountId !== '') nickOf.set(r.accountId, r.nickname)
  }
  const accountRows = [...byAccount.values()]
    .sort((a, b) => {
      if (a.expiresAt === 0 && b.expiresAt === 0) return 0
      if (a.expiresAt === 0) return 1
      if (b.expiresAt === 0) return -1
      // 先按到期日（越早越靠上），**同一天内按渠道聚在一起**，渠道内再按账号。
      // 这样同一渠道同一天的多笔（如 Loomy 三个账号都是今日到期）会从上往下
      // 挨着排，不会跟别的渠道交错成「分散」的样子；仍是每账号一行，不合并。
      if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt
      if (a.source !== b.source) return String(a.source).localeCompare(String(b.source))
      return String(a.accountId ?? '').localeCompare(String(b.accountId ?? ''))
    })
    .map((a) => {
      const providerLabel = PROVIDER_LABEL[a.source] ?? a.source
      const nick = nickOf.get(a.accountId) ?? a.accountId
      // 第三列直接写到期日（MM-DD），天数放括号里；日期与第四列金额严格同一天
      const dayCol = a.expiresAt === 0
        ? '—'
        : (en ? `${dayKey(a.expiresAt)} (${daysLeft(a.expiresAt, now)}d)` : `${dayKey(a.expiresAt)}（${daysLeft(a.expiresAt, now)} 天）`)
      return [
        providerLabel,
        nick === '' ? '—' : nick,
        dayCol,
        fmtAmount(a.amount),
      ]
    })
  const rows = accountRows
  const footBase = en
    ? `Each account expiring within ${WINDOW_DAYS} days.`
    : `按账号列出 ${WINDOW_DAYS} 天内要过期的额度。`
  // 显示「全量采集」的时间：分层后部分采集也会更新 at，用 at 会让人误以为
  // 所有渠道都刚刷过。fullAt 为 0（还没全量过）时退回 at。
  const hhmm = new Date(snapshot.fullAt || snapshot.at).toTimeString().slice(0, 5)
  const foot = footBase
  // 「更新于 HH:MM」挪到刷新按钮上（见 refreshLabel），表格脚注只留说明
  const refreshLabel = en ? `Refresh ${hhmm}` : `刷新 ${hhmm}`
  return {
    ...base,
    head,
    tone,
    columns: en ? ['Provider', 'Account', 'Expires', 'Credits'] : ['渠道', '账号', '到期', '积分'],
    rows,
    refreshLabel,
    foot,
  }
}

/** 长条文案：优先说最近要作废的那几笔。首次采集未完成时返回 null（不闪「暂无数据」）。 */
function buildText(locale) {
  const en = String(locale).startsWith('en')
  const now = Date.now()
  if (snapshot.at === 0) return null
  const days = groupGrants().filter((d) => typeof d.source === 'string' && d.source !== '' && d.amount > 0)
  if (days.length === 0) {
    return en ? { text: 'No credit data', tone: 'muted' } : { text: '暂无积分数据', tone: 'muted' }
  }
  // 布局维持原样：`渠道 日期 · 总额分`——日期是最早到期那天，
  // 金额是该渠道 30 天内到期的总额（与积分页表头同一个数）。
  const nearest = days[0]
  const remaining = daysLeft(nearest.expiresAt, now)
  // 全长期（expiresAt=0，滚动额度无固定到期日）判 good，与积分页同口径：
  // daysLeft(0) 是大负数，不特判会误判 bad
  const tone = nearest.expiresAt === 0 ? 'good' : remaining <= BAD_DAYS ? 'bad' : remaining <= WARN_DAYS ? 'warn' : 'good'
  const fullName = PROVIDER_LABEL[nearest.source] ?? nearest.source ?? ''
  const shortName = PROVIDER_SHORT[nearest.source] ?? fullName
  const day = nearest.expiresAt > 0 ? expiryLabel(nearest.expiresAt, now) : ''
  // 金额只算「这个日期到期」的那一笔，不叠加别的日期——
  // `12-08 · 1634分` 读作「12-08 到期 1634 分」，字字对应。
  const sameDay = days
    .filter((d) => d.source === nearest.source && d.expiresAt > 0 && dayKey(d.expiresAt) === dayKey(nearest.expiresAt))
    .reduce((sum, d) => sum + d.amount, 0)
  const amount = fmtAmount(sameDay > 0 ? sameDay : nearest.amount)
  const dayBit = day === '' ? (en ? 'no-expiry' : '无到期日') : day
  // 「金额 + 最早到期日」的顺序，日期明确写成「X 起」：
  // 以前写成「12-08 · 2.1万分」，会被读成「2.1万在 12-08 全过期」——
  // 实际是 2.1万分在 30 天内陆续到期，最早那笔是 12-08。
  const withFull = en ? `${fullName} ${dayBit} · ${amount}c` : `${fullName} ${dayBit} · ${amount}分`
  const withShort = en ? `${shortName} ${dayBit} · ${amount}c` : `${shortName} ${dayBit} · ${amount}分`
  const bare = en ? `${dayBit} · ${amount}c` : `${dayBit} · ${amount}分`
  const text = fit(withFull, fit(withShort, bare))
  return { text, tone }
}

async function runLocalMkbzCheckin(provider, who) {
  const creds = readCredentials()
  const refMap = mkbzRefMap()
  const prefix = `${provider.toUpperCase()}_ACCOUNT_`
  const entries = Object.entries(creds).filter(([key, credential]) =>
    key.startsWith(prefix) && credential !== null && typeof credential === 'object' && refMap[key] !== undefined)
  if (entries.length === 0) return { ok: false, text: `${who} 无账号` }
  // 上游 429 后先冷下来：之前每次调用都逐账号重打，几分钟内 70 多条请求，
  // 越打越限流（现场 run.log 连续 429）。冷却期内直接回提示，不发请求。
  const cool = mkbzCooldown(provider)
  if (cool !== null) {
    const wait = cool.until - Date.now()
    return { ok: false, text: `${who} 上游限流中，${cooldownClock(cool.until)} 后再试（约 ${waitClause(wait)}）` }
  }
  const host = provider === 'baizhi' ? 'https://baizhi.cloud'
    : 'https://monkeycode-ai.com'
  let claimed = 0, already = 0, failed = 0, credit = 0
  const notes = []
  for (const [key, credential] of entries) {
    const accountId = refMap[key]
    const at = Date.now()
    const day = fullDayKey(at)
    if (!MKBZ.hasSession(credential)) {
      failed += 1
      checkinByAccount.set(accountId, { label: '未登录', at, day })
      notes.push('缺会话 cookie')
      continue
    }
    let outcome
    try {
      // 外层按 host 再挡一次（原逻辑），内部 throttledFetch 也节流：
      // 签到一个账号要连打 challenge/redeem/checkin 三次，同域名必须排队。
      await throttleHost(hostOf(host)).catch(() => {})
      outcome = await MKBZ.claim(provider, credential, mkbzDeps(provider))
    } catch (error) {
      outcome = { kind: 'failed', message: String(error?.message ?? error).slice(0, 60) }
    }
    if (outcome.kind === 'claimed') {
      claimed += 1
      credit += Number(outcome.credit ?? 0)
      checkinByAccount.set(accountId, { label: `+${Number(outcome.credit ?? 0)}`, at, day })
      /**
       * 刚领到分 ⇒ 清掉这个号的限流/额度水位线。
       *
       * 水位线的语义是「这个号现在烧不动」，而签到恰恰是给它补分。
       * 不清的话，baizhi-d93e3ed6 那种「每日 0.85 分被判 quota、冷却到明天
       * 零点」的号，即使当晚领到 100 分新额度，仍会被槽位排序压到最后，
       * 白等到第二天。清完它按消耗顺序回到应有的位置。
       */
      POOL.clearMkbzRateLimit(accountId)
    } else if (outcome.kind === 'already-claimed') {
      already += 1
      checkinByAccount.set(accountId, { label: '已领', at, day })
    } else {
      failed += 1
      // 需人工滑块验证的号标「需验证」，和普通失败区分开，
      // 用户一眼看出要去官网操作，而不是以为插件坏了。
      const needVerify = outcome.actionRequired === true || /滑块|图形验证|人工验证/.test(String(outcome.message ?? ''))
      checkinByAccount.set(accountId, { label: needVerify ? '需验证' : '失败', at, day })
      const msg = String(outcome.message ?? '')
      diag(`签到失败 ${provider}/${accountId}: ${msg.slice(0, 90)}`)
      notes.push(msg.slice(0, 24))
      // 上游限流：继续换号重试只会把冷却越拉越长，直接中止本轮。
      // 【统一判据】用 errors.mjs 分类，不再写 /429|过于频繁|too many/ 正则 ——
      // 那个正则认文案不认状态码，而上游有时只回 429 不带任何文案。
      if (outcome.rateLimited === true || ERR.classify({ status: outcome.status, text: msg }).kind === ERR.ErrorKind.RATE_LIMIT) {
        const upstreamWait = Number(outcome.retryAfterMs ?? 0)
        const waitMs = Number.isFinite(upstreamWait) && upstreamWait > 0
          ? upstreamWait + MKBZ_COOLDOWN_SLACK_MS
          : MKBZ_COOLDOWN_FALLBACK_MS
        setMkbzCooldown(provider, waitMs, upstreamWait > 0 ? 'retry-after' : 'fallback')
        diag(`${provider} 触发上游限流：冷却到 ${cooldownClock(Date.now() + waitMs)}`
          + `（${upstreamWait > 0 ? `按 retry-after ${Math.round(upstreamWait / 1000)}s` : '上游未给 retry-after，按 10 分钟'}），本轮剩余账号不再尝试`)
        notes.push(`上游限流，${cooldownClock(Date.now() + waitMs)} 后再试`)
        break
      }
    }
  }
  // 因限流中止：给「等到几点」而不是「失败」，用户知道不是账号坏了。
  const rateLimitHit = mkbzCooldown(provider)
  if (rateLimitHit !== null && claimed === 0 && already === 0) {
    return {
      ok: false,
      text: `${who} 上游限流中，${cooldownClock(rateLimitHit.until)} 后再试（约 ${waitClause(rateLimitHit.until - Date.now())}）`,
    }
  }
  if (claimed === 0 && already === 0 && failed > 0) {
    return { ok: false, text: `${who} 签到失败：${notes[0] ?? '上游拒绝'}` }
  }
  const tail = notes.length > 0 ? `（${notes[0]}）` : ''
  return {
    ok: true,
    text: `${who} 签到：领 ${claimed}，已领 ${already}，败 ${failed}${credit > 0 ? `，+${Math.round(credit * 100) / 100} 分` : ''}${tail}`,
  }
}

/**
 * meoo / lingxi 的本地签到（直连适配器，不走 /model-pool/checkin）。
 *
 * ⚠️ meoo 没有签到接口：适配器 checkIn 只**查**今天登录赠送到账没有，
 * 返回 `unavailable: true` + 提示。这里必须原样把提示带给用户，
 * 不能报「签到失败」——那是秒悟的设计，不是出错。
 */
async function runGwCheckin(provider, who) {
  const path = PATHS.poolFile(provider)
  let doc
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ok: false, text: `${who} 签到失败：账号文件读不到` }
  }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  if (accounts.length === 0) return { ok: false, text: `${who} 签到失败：没有账号` }

  let claimed = 0
  let already = 0
  let failed = 0
  let credit = 0
  const notes = []
  const day = fullDayKey(Date.now())

  // 逐账号串行：同域名连续请求容易触发风控，与其它渠道口径一致
  for (const account of accounts) {
    const credential = account?.credential
    if (credential === null || typeof credential !== 'object') { failed += 1; continue }
    const id = String(account?.id ?? '')
    const r = await GW.runCheckIn(provider, credential, 60_000)
    if (r.ok !== true) {
      failed += 1
      if (r.error !== undefined) notes.push(r.error.slice(0, 40))
      if (id !== '') checkinByAccount.set(`${provider}:${id}`, { label: '失败', at: Date.now(), day })
      continue
    }
    if (r.credit > 0) {
      credit += r.credit
      claimed += 1
      if (id !== '') checkinByAccount.set(`${provider}:${id}`, { label: `+${r.credit}`, at: Date.now(), day })
    } else if (r.already === true) {
      already += 1
      if (id !== '') checkinByAccount.set(`${provider}:${id}`, { label: '已领', at: Date.now(), day })
    } else if (r.unavailable === true) {
      // meoo 的「今天还没登录」：不是失败，是待登录
      already += 1
      if (id !== '') checkinByAccount.set(`${provider}:${id}`, { label: '待登录', at: Date.now(), day })
    } else {
      already += 1
    }
    if (r.detail !== undefined && r.detail !== '') notes.push(r.detail.slice(0, 60))
  }
  // 有明确提示（如 meoo「今天还没有登录赠送」）时优先显示它，比「领 0 已领 1」有用
  const tail = notes.length > 0 ? `（${notes[0]}）` : ''
  return {
    ok: true,
    text: `${who} 签到：领 ${claimed}，已领 ${already}，败 ${failed}${credit > 0 ? `，+${Math.round(credit * 100) / 100} 分` : ''}${tail}`,
  }
}

async function runProviderCheckin(provider) {
  const who = PROVIDER_LABEL[provider] ?? provider
  if (GW.isGwProvider(provider)) {
    // meoo / lingxi / scnet 本地直连，不走 /model-pool/checkin
    if (provider === 'scnet') return { ok: true, text: `${who} 没有签到活动` }
    return runGwCheckin(provider, who)
  }
  // MonkeyCode / 百智云：插件本地直连上游签到，不发 /api/jet-hub RPC。
  // 逐账号串行（同域名连续 PoW 容易触发风控），单号失败不中断整体 —— 与其它
  // 渠道 claimAll 的「单个失败不拖垮一批」语义一致。
  if (MKBZ.isLocalMkbzProvider(provider)) {
    return runLocalMkbzCheckin(provider, who)
  }
  const r = await callChannelPack('credits.claimAll', { provider }, 50_000).catch(() => ({ ok: false }))
  if (r?.ok !== true || r.value === undefined) {
    const message = String(r?.error?.message ?? '调用失败')
    return { ok: false, text: /不支持签到|无签到接口/.test(message) ? `${who} 不支持签到` : `${who} 签到失败：${message.slice(0, 30)}` }
  }
  const sm = r.value.summary ?? {}
  const now = Date.now()
  for (const item of Array.isArray(r.value.results) ? r.value.results : []) {
    const id = String(item?.accountId ?? '')
    if (id === '') continue
    const o = item.outcome ?? {}
    let label = '失败'
    if (o.kind === 'claimed') label = `+${Number(o.credit ?? 0)}`
    else if (o.kind === 'already-claimed') label = '已领'
    else if (o.kind === 'inactive') label = '未开启'
    checkinByAccount.set(id, { label, at: now, day: fullDayKey(now) })
  }
  return {
    ok: true,
    text: `${who} 签到：领 ${Number(sm.claimed ?? 0)}，已领 ${Number(sm.alreadyClaimed ?? 0)}，败 ${Number(sm.failed ?? 0)}${Number(sm.totalCredit ?? 0) > 0 ? `，+${sm.totalCredit} 分` : ''}`,
  }
}

export function apply(ctx) {
  PLUGIN_CTX = ctx
  // 自包含自举：魔桥/模型接入卸载后，由本插件 apply 固化副本接管全部功能。
  // 默认关闭（开关文件不存在时跳过），验证无误后再开启。
  void import('./self-contained.mjs')
    .then((m) => m.bootstrapSelfContained(ctx, diag))
    .catch((error) => diag(`self-contained 模块加载失败：${String(error?.message ?? error).slice(0, 120)}`))
  // 跨天自动签到自愈：channel-pack 自己的定时器只跑一次，过零点不会重排
  try {
    ctx.effect(() => startAutoCheckinWatchdog(diag), 'credit-expiry: 自动签到跨天看门狗')
  } catch { /* 老引擎没有 effect 时忽略 */ }
  // MonkeyCode / 百智云的模型侧本地接线：Jet Hub 停用或卸载后，这两家的模型
  // 会没人注册（从「选择模型」消失）。等 llm 就绪后延迟检测，两次都缺才补注册。
  try {
    ctx.inject(['llm'], (ictx) => {
      void import('./local-mkbz-llm.mjs')
        .then((m) => ctx.effect(
          () => m.startMkbzLlmBootstrap({
            ctx: ictx,
            log: diag,
            readCredentials,
            stateFile: mkbzPoolState(),
            // 消耗顺序文件：切换写它、模型槽位读它（同一个路径必须一致）
            orderFile: PATHS.ACCOUNT_ORDER_FILE,
          }),
          'credit-expiry: MonkeyCode/百智云 模型本地接线',
        ))
        .catch((error) => diag(`mkbz-llm 模块加载失败：${String(error?.message ?? error).slice(0, 120)}`))
    })
  } catch { /* 老引擎没有 llm/inject 时忽略 */ }
  // connection 服务必须 inject 声明后才允许访问；就绪前按需走 ctx.get
  try { ctx.inject(['connection'], () => { diag(`connection 服务已就绪，渠道池后端=${detectPackBackend() ?? '未探测到'}`) }) } catch { /* 老引擎无此服务 */ }
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('expiry', (scope, emit, caps) => {
      const push = () => {
        try {
          const value = buildText(caps.locale)
          if (value !== null) {
            emit(value)
            return
          }
          // 还没有任何快照（首次安装 / 缓存缺失）：先给一行占位，长条立刻出现，
          // 采集完成后 push 会被替换成真实数据，不再空着等 20~30 秒。
          if (snapshot.at === 0) {
            const en = String(caps.locale).startsWith('en')
            emit({ text: en ? 'Loading credits…' : '积分采集中…', tone: 'muted' })
          }
        } catch {
          // 视图数据异常时静默，不影响输入框
        }
      }
      push()
      // 状态条（重）挂载时只在快照过期后才采。
      // ⚠️ 以前这里无条件 scheduleRefresh()：状态条每次 emit 重绘、重新挂载
      // 都会打一轮全量，实测形成 11~18 秒一次的全量循环（2026-12-08 run.log）。
      // 首轮 snapshot.at=0，条件成立，所以首次进入仍会正常采一次。
      if (Date.now() - (snapshot.at || 0) >= PANEL_OPEN_TTL_MS) {
        scheduleRefresh().then(() => {
          push()
          // 引擎刚启动时 meoo 采集可能失败（model-pool 未就绪），定向重试到出现为止
          // 死号（refresh_token 无效）重试再多也没用，最多 2 次就收手，
          // 避免每轮过期采集都再撞一次 oauth 400。
          if (Array.isArray(snapshot.failed) && snapshot.failed.includes('meoo')) {
            scheduleMeooRetry(push, 2)
          }
        }).catch(() => {})
      }

      // 分层采集：10 分钟内直接用快照，只推缓存不碰上游；超过才真正重采。
      // 以前这里每 30 秒全量重采一次，19 个账号串行 25 秒，等于一直在请求。
      const tick = setInterval(() => {
        if (Date.now() - (snapshot.fullAt || 0) < STRIP_TTL_MS) {
          push()
          return
        }
        scheduleRefresh().then(() => push()).catch(() => {})
      }, TICK_MS)
      return () => {
        clearInterval(tick)
      }
    })

/**
 * 本地签到：MonkeyCode（国内/国际）与百智云，逐账号直连上游，不经 /api/jet-hub。
 *
 * ⚠️ 三条与其它渠道对齐的行为：
 *   1. 逐账号**串行** —— PoW 求解吃 CPU，且同域名连续写请求易触发风控；
 *   2. 单号失败**不中断**整体，失败原因进汇总文案；
 *   3. 结果按 accountId 写进 checkinByAccount，账号行显示「+N / 已领 / 失败」，
 *      与 claimAll 那条路径的展示完全一致。
 *
 * 域名节流复用 throttleHost：与余额采集共享同一份冷却状态。
 */

/**
 * 跑单个渠道签到：meoo/lingxi 走 model-pool web route，其余走 channel-pack credits.claimAll。
 * 手动「一键领取」与开启自动签到后的批量重签共用这一条路径。
 * @returns {Promise<{ok: boolean, text: string}>}
 */

    // 点长条打开详情：视图走数据绑定，打开时重取一次，避免看到 30 分钟前的旧账
    ctx.dshGo.panel('detail', {
      view: (scope, caps) => {
        const en = String(caps.locale).startsWith('en')
        // 顶部横向标签：积分 / 渠道，点一个换一屏
        const tabs = {
          type: 'actions',
          items: [
            { label: en ? 'Credits' : '积分', action: 'tab-credit', style: activeTab === 'credit' ? 'primary' : 'plain', icon: 'coin' },
            { label: en ? 'Channels' : '渠道', action: 'tab-channel', style: activeTab === 'channel' ? 'primary' : 'plain', icon: 'group' },
          ],
        }
        // 自动签到开关：图标即时切换（对勾=开，叉=关），文案不带开关字样
        const autoOn = autoCheckinOn === null ? readAutoCheckinState().enabled === true : autoCheckinOn
        const autoLabel = en ? 'Auto check-in' : '自动签到'
        const creditTab = [
          { type: 'callout', text: { $: 'data.head' }, tone: { $: 'data.tone' } },
          {
            type: 'actions',
            items: [
              { label: { $: 'data.refreshLabel' }, action: 'refresh', icon: 'replay' },
            ],
          },
          { type: 'table', columns: { $: 'data.columns' }, rows: { $: 'data.rows' } },
          { type: 'text', text: { $: 'data.foot' }, tone: 'muted' },
        ]
        const channelTab = [
          { type: 'text', text: { $: 'data.loginSummary' }, tone: { $: 'data.loginTone' } },
          // 总积分：所有渠道余额合计（无限额度渠道不计入）
          { type: 'text', text: { $: 'data.totalCreditText' }, tone: 'muted' },
          // 没展开渠道时（如顶部「全部领取」）提示放这里，避免跑到列表最底部看不见。
          // 用 text 而不是 list：没有提示时是空字符串，不占行、不画「暂无数据」卡片。
          { type: 'text', text: { $: 'data.noticeText' }, tone: { $: 'data.noticeTone' } },
          // 第一行：自动签到 + 全部领取（两个同宽并排）
          {
            type: 'actions',
            items: [
              { label: autoLabel, action: 'toggle-auto-checkin', style: 'plain', icon: autoOn ? 'check' : 'close' },
              { label: en ? 'Claim all' : '全部领取', action: 'checkin-all', style: 'plain', icon: 'gift' },
            ],
          },
          // 第二行：全量刷新单独一行，避免和上面两个高频按钮挤在一起误点
          {
            type: 'actions',
            items: [
              { label: en ? 'Refresh all' : '全部刷新', action: 'refresh', style: 'plain', icon: 'replay' },
            ],
          },
          // 渠道分组行：点一组展开该渠道的账号（模型接入列表的样子）
          ...CARD_ORDER.flatMap((p) => {
            const card = { type: 'list', items: { $: `data.card_${p}` } }
            if (activeProvider !== p) return [card]
            const canCheckin = CHECKIN_PROVIDERS.has(p)
            return [
              card,
              {
                // 标题行：左边「账号（n）」，右边小字「模型（n）▸」——点整行切换。
                // 展开模型时账号列表整个收起来，只留模型，避免两坨列表挤在一起。
                type: 'list',
                items: [{
                  title: { $: 'data.activeAccountsTitle' },
                  trailing: { $: 'data.modelsTrailing' },
                  action: { id: 'toggle-models', args: { provider: p } },
                }],
              },
              // 内容由 data.accountAreaItems 决定：展开模型给模型行，否则给账号行。
              // 不能在这里写 activeModels 三元——patch 只换 data，不重建视图结构。
              { type: 'list', items: { $: 'data.accountAreaItems' } },
              // 第一行：添加账号 + 删除选中；第二行：一键领取（部分渠道没有签到接口时不显示）
              {
                type: 'actions',
                items: [
                  { label: en ? 'Add account' : '添加账号', action: { id: 'login-provider', args: { provider: p } }, icon: 'qr' },
                  { label: en ? 'Delete sel.' : '删除选中', action: { id: 'account-delete', args: { provider: p, accountId: activeAccount } }, icon: 'trash' },
                ],
              },
              ...(canCheckin
                ? [{
                  type: 'actions',
                  items: [{ label: en ? 'Check in' : '一键领取', action: { id: 'provider-checkin', args: { provider: p } }, icon: 'gift' }],
                }]
                : []),
              // 登录入口与操作提示已并进上面的 accountAreaItems（见 buildData），
              // 这里不再单独挂 list —— 空数组的 list 会被画成一张「暂无数据」。
            ]
          }),
          // 签到详情：与渠道卡同一套 list 行（▸ 标题 + 副标题 + 右侧汇总），
          // 点整行展开/收起，展开后逐个渠道列出（✓/✗ + 到账分或「已领」）。
          { type: 'list', items: { $: 'data.checkinBlockItems' } },
        ]
        return {
          type: 'stack',
          title: en ? 'Channel Hub' : '渠道聚合',
          children: [tabs, ...(activeTab === 'channel' ? channelTab : creditTab)],
        }
      },
      data: (scope, emit, caps) => {
        panelEmit = emit
        panelLocale = caps.locale
        emit(buildData(caps.locale))
        const refreshNow = (req) => scheduleRefresh(req)
          .then(() => emit(buildData(caps.locale)))
          .catch(() => {})
        void harvestAutoDetail().catch(() => {})
        // 打开面板：快照 3 分钟内直接用；过期了才采。
        // 渠道页展开了某个渠道时只补这一个，积分页/渠道总览才全量。
        const stale = Date.now() - (snapshot.at || 0) >= PANEL_OPEN_TTL_MS
        const fullStale = Date.now() - (snapshot.fullAt || 0) >= FULL_ROTATE_MS
        if (stale || fullStale) {
          const only = !fullStale && activeTab === 'channel' && activeProvider !== null
            ? { providers: new Set([activeProvider]) }
            : null
          // 打开面板是用户动作：带 force，不受账号级限额拦截（下面的 20 秒
          // 定时轮询不带 force，后台维持才受限）。
          refreshNow({ ...(only ?? {}), force: true })
        }
        // 分层刷新：展开渠道只采该渠道；每 30 分钟仍做一次全量轮转，
        // 否则一直展开同一个渠道时其它渠道的余额永远不会更新。
        const panelTimer = setInterval(() => {
          void harvestAutoDetail().catch(() => {})
          const fullStale = Date.now() - (snapshot.fullAt || 0) >= FULL_ROTATE_MS
          if (activeProvider !== null && !fullStale) {
            refreshNow({ providers: new Set([activeProvider]) })
            return
          }
          if (!fullStale) return
          refreshNow(null)
        }, PANEL_REFRESH_MS)
        // 引擎刚启动时 meoo 采集可能失败（model-pool 未就绪），定向重试到出现为止。
        // 最多 2 次 + 5 分钟冷却：面板重绘会反复走到这里，不设上限会无限起链。
        if (Array.isArray(snapshot.failed) && snapshot.failed.includes('meoo')) {
          scheduleMeooRetry(() => emit(buildData(caps.locale)), 2)
        }
        return () => {
          clearInterval(panelTimer)
          if (panelEmit === emit) panelEmit = null
        }
      },
      actions: {
        'tab-switch': (scope, event) => {
          const v = String(event?.value ?? event?.value?.value ?? '')
          if (v === 'credit' || v === 'channel') activeTab = v
          return { refresh: true, patch: buildData(event.locale) }
        },
        'tab-credit': (scope, event) => {
          activeTab = 'credit'
          return { refresh: true }
        },
        'tab-channel': (scope, event) => {
          activeTab = 'channel'
          return { refresh: true }
        },
        // 手动刷新：真的重采一次数据再重绘，而不是只 {refresh:true} 重画旧快照。
        // 面板另有 20 秒定时采集，但用户点「刷新」就是想立刻看到最新余额。
        refresh: (scope, event) => {
          void scheduleRefresh({ force: true }).then(refreshPanel).catch(() => {})
          return { refresh: true }
        },
        // 点渠道名登录新号：同步发起 account.create，3 秒窗口内把授权链接交给浏览器
        // 渠道行：点一下展开/收起该渠道的账号明细
        'toggle-provider': (scope, event) => {
          const provider = String(event?.value?.provider ?? event?.value?.args?.provider ?? '')
          activeProvider = activeProvider === provider ? null : provider
          // 换渠道就收起模型清单，避免上一个渠道的模型挂在新渠道下面
          if (activeModels !== activeProvider) activeModels = null
          // 展开即后台预取模型数，「模型（N）」立刻有真实值
          if (activeProvider !== null) void preloadModels(activeProvider)
          // ⚠️ **展开渠道不再预取登录链接（全部渠道）** —— 2026-12-09 用户要求。
          //
          // 旧行为：展开时 `warmLogin` / `warmExternalLogin` 预取授权链接，
          // 好处是点「添加账号」时能同步直跳浏览器（不必点两次）。
          // 代价有两类，都是纯粹的坏处：
          //   ① `account.create` 的语义是「先建占位账号、再给授权链接」，
          //      没法只要链接不建号 ⇒ 每展开一次就在账号池里留一个无凭据空壳
          //      （实测 minimax-aa9eb88b / b46a0f20 / 4be0d3ee 全是这么来的）。
          //   ② 短时效设备码（MiniMax）预取的链接几分钟就废，等用户真去点
          //      往往已经过期，预取毫无价值。
          //   ③ 外部渠道的 `warmExternalLogin` 还会顺手 `pollExternalLogin`
          //      起轮询 —— 用户只是想看一眼余额，后台却在跑登录流程。
          //
          // 现在改成：点「添加账号」时才现取（`handleLoginProvider` /
          // `handleExternalLogin` 的无缓存分支本来就走这条路，会提示
          // 「两秒后再点一次」）。多等一两秒，换「展开渠道零副作用」。
          if (activeProvider !== null) diag(`展开渠道 ${activeProvider}：不预取登录链接（点「添加账号」时现取）`)
          // 展开时默认选中该渠道第一个账号；收起清选中与删除确认
          const allRows = [...readPoolLoginState().rows, ...readExternalChannels().rows]
          activeAccount = activeProvider === null ? null : (allRows.find((a) => a.provider === activeProvider && a.accountId !== '')?.accountId ?? null)
          deleteArm = null
          return { refresh: true, patch: buildData(event.locale) }
        },
        'select-account': (scope, event) => {
          const accountId = String(event?.value?.accountId ?? '')
          const provider = String(event?.value?.provider ?? '')
          if (accountId === '') {
            note('该账号没有可操作的 id', 'warn', provider || activeProvider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          activeAccount = activeAccount === accountId ? null : accountId
          deleteArm = null
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 渠道签到：只跑当前展开渠道的 credits.claimAll（与开启自动签到后的重签共用路径）
        'provider-checkin': (scope, event) => {
          const provider = String(event?.value?.provider ?? activeProvider ?? '')
          if (!CHECKIN_PROVIDERS.has(provider)) {
            note('该渠道不支持签到', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          // 面板内先显示进度，跑完再写结果（底部 toast 会被弹框挡住）
          note(`${PROVIDER_LABEL[provider] ?? provider} 签到中…`, 'info', provider)
          void (async () => {
            // 面板里先挂「签到中」，跑完把结果写回去
            refreshPanel()
            const r = await runProviderCheckin(provider)
            mergeLocalCheckinResult(provider, r.ok, r.text)
            // 单渠道签到也记一笔：不写的话「签到详情」只显示「全部领取」跑过的渠道，
            // 像 meoo 这种单独点「一键领取」的永远不会出现在列表里。
            if (r.ok) {
              recordCheckinRun({
                at: Date.now(),
                day: fullDayKey(Date.now()),
                total: 1,
                ok: 1,
                bad: 0,
                gained: creditOf(r.text),
                already: 0,
                failed: 0,
                targets: [{ provider, ok: true, credit: creditOf(r.text), text: String(r.text ?? '').slice(0, 80) }],
              })
            }
            note(r.text, r.ok ? 'good' : 'bad', provider)
            if (r.ok) await scheduleRefresh({ force: true }).catch(() => {})
            refreshPanel()
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 全部渠道一键领取：只跑「已接入 + 支持签到」的渠道，按 CARD_ORDER 串行，
        // 不额外并发（各渠道内部已有 2.5 秒同域名节流）。结果写进插件自己的
        // channel-hub/checkin-history.json，面板顶部显示连续天数与最近 3 天。
        'checkin-all': (scope, event) => {
          if (checkinAllInflight) {
            note('正在领取，请稍候', 'info')
            return { refresh: true, patch: buildData(event.locale) }
          }
          checkinAllInflight = true
          note('正在领取全部渠道…')
          void (async () => {
            try {
              const rows = [...readPoolLoginState().rows, ...readExternalChannels().rows]
              const connected = new Set(rows.filter((r) => r.accountId !== '').map((r) => r.provider))
              const targets = CARD_ORDER.filter((p) => CHECKIN_PROVIDERS.has(p) && connected.has(p))
              const results = []
              for (const provider of targets) {
                const r = await runProviderCheckin(provider)
                results.push({ provider, ...r })
                diag(`全部领取：${PROVIDER_LABEL[provider] ?? provider} ${r.ok ? 'ok' : 'fail'} ${String(r.text).slice(0, 60)}`)
                // 本地直连三家的结果单独落盘，面板「最近结果」才看得到它们。
                mergeLocalCheckinResult(provider, r.ok, r.text)
                // 每跑完一个渠道就推一次数据：账号行与「最近结果」边跑边更新。
                refreshPanel()
              }
              let gained = 0
              let already = 0
              let failedCount = 0
              for (const r of results) {
                const g = /\+([\d.]+)\s*分/.exec(r.text)
                if (g !== null) gained += Number(g[1])
                const a = /已领\s*(\d+)/.exec(r.text)
                if (a !== null) already += Number(a[1])
                const f = /败\s*(\d+)/.exec(r.text)
                if (f !== null) failedCount += Number(f[1])
              }
              const ok = results.filter((r) => r.ok)
              const bad = results.filter((r) => !r.ok)
              if (results.length > 0) {
                recordCheckinRun({
                  at: Date.now(),
                  day: fullDayKey(Date.now()),
                  total: results.length,
                  ok: ok.length,
                  bad: bad.length,
                  gained,
                  already,
                  failed: failedCount,
                  targets: results.map((r) => ({ provider: r.provider, ok: r.ok, credit: creditOf(r.text), text: String(r.text ?? "").slice(0, 80) })),
                })
              }
              const summary = results.length === 0
                ? '没有已接入且支持签到的渠道'
                : bad.length === 0
                  ? `全部领取完成：${results.length} 个渠道${gained > 0 ? `，+${gained} 分` : ''}${already > 0 ? `，${already} 个已领` : ''}`
                  : `全部领取：${ok.length}/${results.length} 成功${gained > 0 ? `，+${gained} 分` : ''}；失败 ${bad.length} 个：${bad.slice(0, 2).map((r) => `${PROVIDER_LABEL[r.provider] ?? r.provider} ${String(r.text).replace(/^[^：]*：/, '').slice(0, 16)}`).join('；')}`
              note(summary, results.length === 0 ? 'info' : bad.length === 0 ? 'good' : 'warn')
              await scheduleRefresh({ force: true }).catch(() => {})
              refreshPanel()
            } finally {
              checkinAllInflight = false
            }
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 自动签到开关：只切换「每天 0 点自动签到」的启用状态。
        // 打开瞬间不签（runNow:false），要随时签请点「全部领取」。
        'toggle-auto-checkin': (scope, event) => {
          const current = autoCheckinOn === null ? readAutoCheckinState().enabled === true : autoCheckinOn
          const next = !current
          autoCheckinOn = next
          // runNow:false —— 开关只切换「每天 0 点自动签到」的启用状态，打开瞬间不签。
          void callChannelPack('usage.autoCheckin', { enabled: next, runNow: false }, 10_000)
            .then((r) => {
              if (r?.ok === true) {
                const st = r.value?.autoCheckin
                if (st && typeof st.enabled === 'boolean') autoCheckinOn = st.enabled
              } else {
                autoCheckinOn = current
                diag(`自动签到切换失败：${String(r?.error?.message ?? '').slice(0, 80)}`)
              }
            })
            .catch(() => { autoCheckinOn = current })
            .finally(() => refreshPanel())
          note(next ? '自动签到已开启' : '自动签到已关闭', next ? 'good' : 'info')
          // 实际签到由看门狗每天 0 点后触发（本地渠道 + 后端），手动签走「全部领取」。
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 删除选中账号：10 秒内二次确认，走延后结果
        'account-delete': (scope, event) => {
          const accountId = String(event?.value?.accountId ?? activeAccount ?? '')
          const provider = String(event?.value?.provider ?? activeProvider ?? '')
          if (accountId === '') {
            note('先点一个账号', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          const nick = readExternalChannels().rows.find((a) => a.accountId === accountId)?.nickname
            ?? readPoolLoginState().rows.find((a) => a.accountId === accountId)?.nickname
            ?? accountId
          if (deleteArm?.accountId !== accountId || Date.now() - deleteArm.at > 10_000) {
            deleteArm = { accountId, at: Date.now() }
            note(`再点一次确认删除「${nick}」`, 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          deleteArm = null
          // 不用 pending：面板内显示「删除中…」，跑完写结果
          note(`正在删除「${nick}」…`, 'info', provider)
          void (async () => {
            const external = EXTERNAL_PROVIDERS.find((p) => accountId.startsWith(`${p}:`))
            let r
            try {
              if (external === 'meoo' || external === 'lingxi' || external === 'scnet') {
                r = await callWebRoute('/model-pool/account/remove', 'POST', { provider: external, id: accountId.slice(external.length + 1) }, 20_000)
              } else if (external === 'qwenwork' || external === 'qwenwork-intl') {
                const site = QWENWORK_SITE[external] ?? 'cn'
                r = await callWebRoute(`/plugins/dsh-qwenwork-connect/logout?site=${site}`, 'POST', {}, 20_000)
              } else if (MKBZ.isLocalMkbzProvider(providerOfAccount(accountId))) {
                // MonkeyCode / 百智云：账号**由凭据键决定**（见 readMkbzPoolAccounts），
                // 所以删号 = unset 那个凭据键；顺带把池文件里的条目也清掉
                // （留着会让 Jet Hub 那边看到幽灵账号）。
                //
                // ⚠️ 走 `ctx.credentials.unset`：那是凭据插件自己的写入口，
                // 它会正确地落盘 .credentials.yaml 并广播引用更新事件 ——
                // 直接改文件会绕过它的内存态，下次它回写就把删除冲掉
                // （现场：手工删了键，引擎一续期别的渠道又写回来）。
                const ref = credentialRefOfAccount(accountId)
                if (ref === '') {
                  r = { ok: false, error: { message: '找不到该账号对应的凭据键' } }
                } else {
                  await credentialsService()?.unset?.(ref)
                  MKBZ.deleteAccount(accountId, mkbzPoolState())
                  r = { ok: true }
                }
              } else {
                r = await callChannelPack('account.delete', { accountId }, 10_000)
              }
            } catch (error) {
              r = { ok: false, error: { message: String(error?.message ?? error) } }
            }
            if (r?.ok !== true) {
              note(`删除失败：${String(r?.error?.message ?? '').slice(0, 30)}`, 'bad', provider)
            } else {
              activeAccount = null
              await scheduleRefresh({ force: true }).catch(() => {})
              note(`已删除「${nick}」`, 'good', provider)
            }
            refreshPanel()
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 短信登录（讯飞）：入口按钮在「添加账号」那一行旁边
        'sms-start': (scope, event) => {
          const provider = String(event?.value?.provider ?? activeProvider ?? '')
          if (provider !== 'loomy') {
            note('该渠道暂不支持面板内短信登录', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          // 短信登录也要先建一个账号占位，拿到 accountId 才能提交验证码
          note('正在准备短信登录…', 'info', provider)
          void (async () => {
            try {
              const r = await callChannelPack('account.create', { provider }, 20_000)
              const accountId = r?.ok === true && typeof r.value?.accountId === 'string' ? r.value.accountId : ''
              if (accountId === '') {
                note('准备短信登录失败：拿不到账号 id', 'bad', provider)
              } else {
                smsFlow = { provider, accountId, phone: '', stage: 'phone', at: Date.now() }
                note('输入手机号后点「发送验证码」', 'info', provider)
                startLoginPolling(provider, accountId)
              }
            } catch (error) {
              note(`准备短信登录失败：${String(error?.message ?? error).slice(0, 40)}`, 'bad', provider)
            }
            refreshPanel()
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        'sms-cancel': (scope, event) => {
          const cancelProvider = String(event?.value?.provider ?? smsFlow.provider ?? '')
          smsFlow = { provider: '', accountId: '', phone: '', stage: '', at: 0 }
          note('已取消短信登录', 'info', cancelProvider)
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 发验证码
        'sms-send': (scope, event) => {
          const provider = String(event?.value?.provider ?? '')
          const phone = String(event?.value?.phone ?? '').replace(/\s/g, '')
          if (!/^1[3-9]\d{9}$/.test(phone)) {
            note('手机号要 11 位', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          if (smsFlow.accountId === '') {
            note('先点「短信登录」', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          note('正在发送验证码…', 'info', provider)
          void (async () => {
            try {
              const r = await callChannelPack('login.sendSms', { provider, accountId: smsFlow.accountId, phone }, 30_000)
              if (r?.ok !== true) {
                note(`发送失败：${String(r?.error?.message ?? '未知错误').slice(0, 40)}`, 'bad', provider)
              } else {
                smsFlow = { ...smsFlow, phone, stage: 'code', at: Date.now() }
                note('验证码已发送，填进去点登录', 'info', provider)
              }
            } catch (error) {
              note(`发送失败：${String(error?.message ?? error).slice(0, 40)}`, 'bad', provider)
            }
            refreshPanel()
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 提交验证码
        'sms-submit': (scope, event) => {
          const provider = String(event?.value?.provider ?? '')
          const code = String(event?.value?.code ?? '').trim()
          if (code === '') {
            note('填一下验证码', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          note('正在登录…', 'info', provider)
          void (async () => {
            try {
              const r = await callChannelPack('login.submitSms', { provider, accountId: smsFlow.accountId, code }, 40_000)
              const v = r?.ok === true ? r.value : null
              if (v?.done === true) {
                smsFlow = { provider: '', accountId: '', phone: '', stage: '', at: 0 }
                note('登录成功，账号已回填', 'good', provider)
                await refreshAfterLogin(provider)
              } else {
                note(`登录失败：${String(v?.error ?? r?.error?.message ?? '未知错误').slice(0, 40)}`, 'bad', provider)
              }
            } catch (error) {
              note(`登录失败：${String(error?.message ?? error).slice(0, 40)}`, 'bad', provider)
            }
            refreshPanel()
          })()
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 展开/收起「签到详情」：纯本地状态，不重新采集
        'toggle-checkin-detail': (scope, event) => {
          checkinDetailOpen = !checkinDetailOpen
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 展开/收起模型清单：展开时拉一次（带缓存），再点关闭
        'toggle-models': (scope, event) => {
          const provider = String(event?.value?.provider ?? activeProvider ?? '')
          if (provider === '') {
            note('先选一个渠道', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          if (activeModels === provider) {
            activeModels = null
            return { refresh: true, patch: buildData(event.locale) }
          }
          activeModels = provider
          // 不用 pending：pending 会弹屏幕底部那条「加载中…」黑条，正好被面板挡住。
          // 改成面板内自己显示「加载中」，拉完再重绘一次。
          // 用户点开模型清单：手动展开不受 10 分钟缓存限制，总是现拉一次
          void fetchProviderModels(provider).then((rows) => {
            modelsCache.set(provider, rows)
            modelsCacheAt.set(provider, Date.now() + MODEL_CACHE_TTL_MS)
            if (rows.length === 0) note(`${PROVIDER_LABEL[provider] ?? provider}：没有可切换的模型`, 'warn', provider)
            refreshPanel()
          }).catch(() => {
            note(`${PROVIDER_LABEL[provider] ?? provider}：模型清单读取失败`, 'bad', provider)
            refreshPanel()
          })
          return { refresh: true, patch: buildData(event.locale) }
        },
        // 单个模型开关
        'toggle-model': (scope, event) => {
          const provider = String(event?.value?.provider ?? '')
          const modelId = String(event?.value?.modelId ?? '')
          const enabled = event?.value?.enabled === true
          if (provider === '' || modelId === '') {
            note('参数缺失', 'warn', provider)
            return { refresh: true, patch: buildData(event.locale) }
          }
          const next = !enabled
          // 先本地翻转，界面立刻响应；落库失败再翻回来
          const rows = modelsCache.get(provider) ?? []
          const hit = rows.find((m) => m.id === modelId)
          // 立即翻转 + 立刻 patch：开关手感即时。落库走后台，
          // 失败再翻回来并重绘（pending 与 refresh/patch 互斥，不能混用）。
          if (hit !== undefined) hit.enabled = next
          void toggleProviderModel(provider, modelId, next).then((ok) => {
            if (ok) return
            if (hit !== undefined) hit.enabled = enabled
            diag(`模型开关失败：${provider}/${modelId}`)
            refreshPanel()
          }).catch(() => {
            if (hit !== undefined) hit.enabled = enabled
            refreshPanel()
          })
          return { refresh: true, patch: buildData(event.locale) }
        },
        'login-provider': (scope, event) => {
          const provider = String(event?.value?.provider ?? activeProvider ?? '')
          diag(`login-provider 触发 provider=${provider}`)
          // MonkeyCode / 百智云 没有 OAuth：点「添加账号」只可能是想打开登录页，
          // 让用户选微信还是浏览器（见 handleMkbzAddAccount 的注释）。
          if (MKBZ.isLocalMkbzProvider(provider)) return handleMkbzAddAccount(provider)
          // WPS 灵犀同样没有 OAuth 登录入口（桌面客户端私有通道靠 wps_sid cookie），
          // 点「添加账号」也走「微信 / 浏览器」二选一。
          if (COOKIE_LOGIN_PROVIDERS.has(provider)) return handleMkbzAddAccount(provider)
          if (EXTERNAL_PROVIDERS.includes(provider)) return handleExternalLogin(provider)
          return handleLoginProvider(event)
        },
        // 「微信 / 浏览器」选择结果：option 的 label 文本原样回传，按关键字分派
        'mkbz-open': (scope, event) => {
          // 行的 action.args 带 provider / how（见 buildMkbzChoices）
          const args = event?.value ?? {}
          const provider = String(args.provider ?? mkbzChoice.provider ?? activeProvider ?? '')
          const how = String(args.how ?? '')
          mkbzChoice = { provider: '', at: 0 }   // 选完立刻收起这两行
          const r = openMkbzLogin(provider, how)
          // 同样要 patch：那两行是视图里的 list 项，不 patch 就留在屏幕上
          return { ...r, refresh: true, patch: buildData(event.locale) }
        },
      },
    })
  })
}