/**
 * 自包含自举：把「渠道池」（channel-pack）、「魔桥」（model-gateway）、
 * 「千问办公」（qwenwork）三个插件的 Host 半身能力内建进本插件，
 * 这样只装「积分过期」一个插件，渠道显示 / 登录 / 签到 / 余额 全部可用。
 *
 * ── 触发方式（两种，自动优先）─────────────────────────────────
 *
 * 1. 自动（默认）：启动后检测三个模块各自的服务/路由在不在，
 *    不在就 apply 内建副本补位。所以你关掉那三个插件、重启，
 *    本插件会自动接管；它们开着时本插件不动作，不会冲突。
 *
 * 2. 强制：开关文件 <插件目录>/self-contained.enabled 存在时，
 *    跳过检测直接 apply 全部（用于排查）。
 *
 * ── 为什么能无缝接管 ────────────────────────────────────────
 *
 * lib/ 下模块 apply 后注册的路由（/api/channel-pack、/model-pool/*、
 * /plugins/dsh-qwenwork-connect/*）与独立插件完全同名，而本插件
 * 现有的调用代码正是按这些路径取 handler，所以调用侧零改动。
 *
 * ── 关键技术点 ──────────────────────────────────────────────
 *
 * 三个模块都直接读 ctx.llm / ctx.connection 这类服务属性，cordis 对
 * 未声明 inject 的服务属性直接抛错（`cannot get property "llm"
 * without inject`），不是返回 undefined。原版靠各自包里的
 * `export const inject` 让框架预先注入；这里是裸 apply，必须自己走
 * ctx.inject([...], ictx => ...) 拿注入后的子 context。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const PLUGIN_DIR = join(HOME, 'dsh-go', 'plugins', 'local-credit-expiry')
const ENABLE_FILE = join(PLUGIN_DIR, 'self-contained.enabled')
const PACK_PATH = join(PLUGIN_DIR, 'lib', 'channel-pack', 'index.js')
const GATEWAY_PATH = join(PLUGIN_DIR, 'lib', 'gateway', 'lib', 'index.js')
const QWENWORK_PATH = join(PLUGIN_DIR, 'lib', 'qwenwork', 'host.js')

/** 首次检测延迟：留够时间让独立插件完成 apply 与服务注册。 */
const PROBE_DELAY_MS = 9000
/** 二次确认延迟：首次判缺失后隔这么久再看一次，避免加载顺序误判。 */
const CONFIRM_DELAY_MS = 4000

/**
 * 启动自举。
 *
 * @param {object} ctx 引擎的 cordis Context（真 Context，含 inject/provide）
 * @param {function} log 日志函数，写插件自己的 run.log
 */
/** 自举幂等保护：一个进程只允许启动一次检测/apply，重复调用直接忽略。 */
let BOOTSTRAP_STARTED = false

export function bootstrapSelfContained(ctx, log = () => {}) {
  // 重复 apply 会打坏引擎里已经在运行的 pack/gateway 实例（路由被覆盖、服务被顶掉），
  // 现场表现就是「apply 失败 + 之后所有 RPC 都报路由未注册」。
  if (BOOTSTRAP_STARTED) {
    log('自举已启动过，忽略重复调用')
    return
  }
  BOOTSTRAP_STARTED = true
  const diag = (msg) => {
    try { log(`[self] ${msg}`) } catch { /* 日志失败不影响自举 */ }
  }

  const forced = existsSync(ENABLE_FILE)
  const missing = []
  for (const [label, file] of [
    ['pack', PACK_PATH],
    ['gateway', GATEWAY_PATH],
    ['qwenwork', QWENWORK_PATH],
  ]) {
    if (!existsSync(file)) missing.push(label)
  }
  if (missing.length > 0) {
    diag(`内建副本缺失（${missing.join('/')}），自举不可用`)
    return
  }

  /**
   * ⚠️⚠️ **立即模式**（2026-12-29，用户要求「所有渠道跟自定义渠道一起加载」）。
   *
   * ## 原来的行为
   *
   * 自动模式要等 `PROBE_DELAY_MS`（9s）做首次检测、再等 `CONFIRM_DELAY_MS`（4s）
   * 二次确认，**才 apply 内建的 channel-pack** ⇒ 那些渠道（codearts/buddy/trae/
   * loomy/raccoon/minimax…）比插件自身的渠道晚 **13 秒** 注册，App 的模型
   * 选择界面要手动刷第二次才看全。
   *
   * ## 为什么可以不等探测
   *
   * 探测的目的是「**独立插件在位就别重复 apply**」（重复 apply 会打坏引擎里
   * 已经在跑的实例）。而本机 profile 里**根本没有装** channel-pack / 魔桥 /
   * 千问办公这三个独立插件（它们只是本插件的内建副本）⇒ 探测必然判「缺失」。
   *
   * ⇒ 改成**立即 apply**：探针仍保留（若真有人在位则跳过），但不再等 9s+4s。
   *    这样三个模块与插件自身的渠道**在同一轮 apply 里一起注册**。
   */
  if (forced) {
    diag('强制开关已开启，直接 apply 全部内建副本')
    void schedule(ctx, diag, { pack: true, gateway: true, qwenwork: true })
      .catch((error) => diag(`强制 apply 异常：${String(error?.message ?? error).slice(0, 160)}`))
    return
  }

  /**
   * 立即模式（2026-12-29，用户要求「所有渠道跟自定义渠道一起加载」）。
   *
   * 探针是**同步、零成本**的（看 ctx 上的服务与路由），所以**立刻**做一次：
   *   · 三个都在位（独立插件已提供）⇒ 完全不动；
   *   · 缺谁 ⇒ **马上** apply 内建副本（不再等 9s+4s）。
   *
   * ⚠️ 残留风险与兜底：插件启动的瞬间，独立插件**可能还没 apply 完** ⇒ 探针误判
   *    「缺失」⇒ 重复 apply 会打坏引擎里已经在跑的实例（路由被覆盖、服务被顶掉）。
   *    ⇒ 重复 apply 走 `applyOne` 的**二次探针**保护：apply 前再查一次，
   *      那时独立插件若已就位就跳过。
   */
  {
    const probe = probeAll(ctx)
    const need = {
      pack: probe.pack,
      gateway: probe.gateway,
      qwenwork: probe.qwenwork,
    }
    const missing = Object.entries(need).filter(([, v]) => v).map(([k]) => k)
    if (missing.length === 0) {
      diag('三个模块均已由独立插件提供，本插件不接管')
      return
    }
    diag(`立即 apply 内建副本：${missing.join('/')}（与插件自身渠道同轮注册）`)
    void schedule(ctx, diag, need)
      .catch((error) => diag(`立即 apply 异常：${String(error?.message ?? error).slice(0, 160)}`))
    return
  }

  diag(`自动模式：${PROBE_DELAY_MS}ms 后检测三个模块归属`)
  setTimeout(() => {
    const first = probeAll(ctx)
    diag(`首次检测：${describe(first)}`)
    if (!first.pack && !first.gateway && !first.qwenwork) {
      diag('三个模块都在，本插件不接管')
      return
    }
    // 有一项判缺失 → 隔一会儿再确认，排除「独立插件只是还没 apply 完」
    setTimeout(() => {
      const second = probeAll(ctx)
      diag(`二次确认：${describe(second)}`)
      if (!second.pack && !second.gateway && !second.qwenwork) {
        diag('二次确认三个都在，放弃接管')
        return
      }
      void schedule(ctx, diag, second)
        .catch((error) => diag(`按需 apply 异常：${String(error?.message ?? error).slice(0, 160)}`))
    }, CONFIRM_DELAY_MS).unref?.()
  }, PROBE_DELAY_MS).unref?.()
}

/** 把三个模块的检测结果格式化成一行日志。 */
function describe(need) {
  const part = (key, label) => `${label}=${need[key] ? '缺→接管' : '在'}`
  return `${part('pack', 'pack')} ${part('gateway', 'gateway')} ${part('qwenwork', 'qwenwork')}`
}

/**
 * 检测三个模块是否已经在引擎里提供服务。
 * true = 缺失（需要本插件补位）。
 */
function probeAll(ctx) {
  return {
    pack: !packPresent(ctx),
    gateway: !gatewayPresent(ctx),
    qwenwork: !qwenworkPresent(ctx),
  }
}

/** pack 在不在：它 apply 时会 provide codeartsAuth / accountPool。 */
function packPresent(ctx) {
  try {
    if (ctx.get?.('codeartsAuth', false)) return true
    if (ctx.get?.('accountPool', false)) return true
    const conn = ctx.get?.('connection', false)
    if (typeof conn?.fetchRoutes?.get?.('/api/channel-pack')?.fetch === 'function') return true
  } catch { /* 服务未就绪按缺失处理 */ }
  return false
}

/** 魔桥在不在：它把 /model-pool/* 挂在 webServer 上。 */
function gatewayPresent(ctx) {
  try {
    const ws = ctx.get?.('webServer', false)
    if (ws?.exact?.has?.('/model-pool/status')) return true
    if (ws?.prefixes?.has?.('/model-pool')) return true
  } catch { /* 同上 */ }
  return false
}

/** 千问办公在不在：它把 /plugins/dsh-qwenwork-connect/* 挂在 webServer 上。 */
function qwenworkPresent(ctx) {
  try {
    const ws = ctx.get?.('webServer', false)
    if (ws?.prefixes?.has?.('/plugins/dsh-qwenwork-connect')) return true
    if (ws?.exact?.has?.('/plugins/dsh-qwenwork-connect/status')) return true
  } catch { /* 同上 */ }
  return false
}

/**
 * 按需 apply。
 *
 * ⚠️ **必须先把模块 import 完，再进 inject 回调同步 apply**。
 *
 * 原先是 inject 回调里 `void applyOne(ictx, …)`，而 applyOne 内部第一件事就是
 * `await import(path)` —— 这一让出事件循环就把 ictx 弄死了：`ctx.inject` 建的
 * Fiber 在回调**同步返回**后即进入清理，之后 `ictx.effect` / `ictx.on` 不再是函数。
 * 现场表现（run.log 实测）：
 *   [self] pack.apply 失败：ctx.effect is not a function
 *   [self] gateway.apply 失败：ctx.on is not a function
 *   [self] qwenwork.apply 失败：ctx.effect is not a function
 * 而**重启一次又全成功** —— 因为 channel-pack 是 2MB 文件，冷读盘时 await 真的
 * 挂起（撞上清理），文件进了 OS 缓存后 import 近乎同步（侥幸躲过）。这就是那个
 * "偶发竞态"的全部真相，不是随机的。
 *
 * 后果不小：pack/gateway apply 失败 ⇒ `/api/channel-pack` 与 `/model-pool/*` 路由
 * 都不在，MonkeyCode/百智云 之外的 8 个 pack 渠道签到、添加/删除账号、低分切换、
 * 自动续签全部失效，且 `not-ready` 被当"跳过本轮"处理，面板不报错只显示旧数据。
 *
 * 现在两步走：① inject 之前先把模块 import 完；② inject 回调返回 promise，
 * 让 cordis 等 apply 全部落地再清理 fiber —— 整段期间 ictx 都有效。
 */
async function schedule(ctx, diag, need) {
  const targets = []
  if (need.pack) targets.push(['pack', PACK_PATH, { disableOpencode: true }])
  // background:false —— 网关只当「推理 + 模型目录 + 登录」用，
  // 不排自己的 5 分钟余额刷新 / 定时签到 / 探活。
  // 那三件事已由渠道聚合自己直连（lib/local-gw.mjs）；两边都跑就是
  // 同一批账号被重复打上游，风控风险翻倍。
  if (need.gateway) targets.push(['gateway', GATEWAY_PATH, { background: false }])
  if (need.qwenwork) targets.push(['qwenwork', QWENWORK_PATH, {}])
  if (targets.length === 0) return

  // 1) 先把模块全部加载好（这段 await 与 inject 回调无关，随便让出循环）
  const loaded = []
  for (const [label, path, config] of targets) {
    try {
      const mod = await import(path)
      if (typeof mod.apply !== 'function') {
        diag(`${label} 模块没有 apply 导出，跳过`)
        continue
      }
      loaded.push([label, mod, config])
    } catch (error) {
      diag(`${label} 模块加载失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
  }
  if (loaded.length === 0) return

  // 2) 再进 inject 回调 apply
  try {
    // connection 必须列出：pack 里写的是 `ctx.connection` 属性访问，
    // cordis 对未声明 inject 的服务属性直接抛错，不是返回 undefined。
    //
    // ⚠️ 回调**必须返回 promise 并让 cordis await**，不能 `void applyOne(...)`，
    // 也不能只靠"预加载模块"。原因：`ctx.inject` 每次调用都新建一个 Fiber，
    // 回调同步返回就被视为插件 apply 完成、fiber 转入清理，此后
    // `ictx.effect` / `ictx.on` 不再是函数。
    // 预加载只救得了 channel-pack（它的 apply 在同步段第 3 行就调 ctx.effect），
    // gateway 的 `ctx.on` 排在它自己 apply 里的 10 个 await **之后**（第 396 行），
    // 单靠预加载照样失败。返回 promise 让 fiber 等全部 apply 落地，
    // 整段期间 ictx 都有效。
    ctx.inject(['llm', 'credentials', 'connection'], async (ictx) => {
      diag(`${loaded.map((t) => t[0]).join('+')} 已预加载，开始 apply（fiber 保活至全部完成）`)
      await Promise.all(loaded.map(([label, mod, config]) => applyOne(ictx, diag, label, mod, config)))
    })
  } catch (error) {
    diag(`inject 注册失败：${String(error?.message ?? error).slice(0, 160)}`)
  }
}

/**
 * apply 一个**已加载**的模块。
 *
 * ⚠️ 两个前提，缺一就会复现 `ctx.effect is not a function`：
 *   1. 模块已由 schedule 预加载完 —— 这里不再 `await import()`，避免在
 *      拿到 ictx 之后、用 ictx 之前让出事件循环；
 *   2. 调用方（inject 回调）会 await 本函数，使 fiber 在整个 apply 期间活跃。
 */
async function applyOne(ctx, diag, label, mod, config) {
  try {
    /**
     * ⚠️ **重复 apply 保护**（2026-12-29，立即模式带来的新风险）。
     *
     * 立即 apply 时，独立插件可能**还没 apply 完** ⇒ 首次探针误判「缺失」⇒
     * 这里会重复 apply 内建副本，而重复 apply 会打坏引擎里已经在跑的实例
     * （路由被覆盖、服务被顶掉 —— 现场表现是「apply 失败 + 之后所有 RPC 都报
     * 路由未注册」）。
     *
     * ⇒ apply 前**再探一次**：那时独立插件若已就位就跳过。
     */
    const probe = probeAll(ctx)
    const stillMissing = probe[label] === true
    if (!stillMissing) {
      diag(`${label} 已由独立插件提供（apply 前复探），跳过重复 apply`)
      return
    }
    const result = mod.apply(ctx, config)
    if (result?.then) await result
    diag(`${label}.apply 成功`)
    if (label === 'pack') verifyPackRpc(ctx, diag)
  } catch (error) {
    diag(`${label}.apply 失败：${String(error?.message ?? error).slice(0, 200)}`)
  }
}

/** apply 之后核实 RPC 路由真的挂上了，免得「apply 成功但调不通」。 */
function verifyPackRpc(ctx, diag) {
  /**
   * ⚠️ 必须**趁 fiber 活跃时同步取到 conn 引用**，再在定时器里只用这个引用。
   *
   * 原先在 `setTimeout` 回调里才调 `ctx.get('connection')` —— 而 inject 回调
   * 返回后这个 ictx 的 fiber 已清理，`ctx.get` 可能抛错，于是日志记成
   * 「验证异常」，把真实结论（路由到底在不在）盖掉。
   * connection 服务由宿主提供、生命周期比这个临时 fiber 长，所以引用取到后
   * 延后使用是安全的。
   */
  let conn
  try {
    conn = ctx.get?.('connection', false)
  } catch (error) {
    diag(`验证跳过：取 connection 失败 ${String(error?.message ?? error).slice(0, 80)}`)
    return
  }
  setTimeout(() => {
    try {
      const route = conn?.fetchRoutes?.get?.('/api/channel-pack')
      if (typeof route?.fetch === 'function') {
        diag('验证通过：/api/channel-pack 路由已注册')
        return
      }
      const table = conn?.fetchRoutes ? [...conn.fetchRoutes.keys()] : []
      diag(`验证失败：/api/channel-pack 不在路由表（现有 ${table.length} 条）`)
    } catch (error) {
      diag(`验证异常：${String(error?.message ?? error).slice(0, 120)}`)
    }
  }, 3000).unref?.()
}
