/**
 * 从本机容器同步「活」网页会话 cookie（通用能力）。
 *
 * ## 为什么需要这个模块
 *
 * 有一类渠道的鉴权是**网页会话 cookie**，不是 OAuth：
 * WPS 灵犀（`wps_sid`）、MonkeyCode（`monkeycode_ai_session`）、百智云（`baizhi_session`）。
 * 它们没有 refresh_token，上游也不给换票接口 —— 到期只能重新登录。
 *
 * 但用户在**别的容器**里往往还登录着同一个站点：微信内置浏览器、微信分身、
 * 各个浏览器各有独立的 cookie 库，且各自会被该容器自动续期。于是最省事的
 * 「续签」就是：**从那些容器里把最新的会话取过来**。
 *
 * 本模块把这套流程抽成通用能力，三个渠道共用一份实现。
 *
 * ## 三个已踩过的坑（2026-12-13 实测，务必保留这些做法）
 *
 * 1. **脚本必须走 stdin**。`printf '%s\n' "<脚本>"` 不展开 `\n`，多行脚本被
 *    粘成一行，root 桥执行时报 `illegal file descriptor name`（把 `2>&1nls`
 *    当 fd），cp 从未执行。用 `spawnSync(..., { input: script })`。
 * 2. **staging 必须落 /sdcard**。root 桥跑在 Android 侧，proot 的 `/tmp` 与
 *    Android 的 `/tmp` 是**两个不同目录**；`/data/local/tmp` proot 又读不到。
 *    只有 `/sdcard`（fuse）两边共享。读完立即删。
 * 3. **路径必须加引号**。微信分身的 profile 目录形如 `Profile 1`（**含空格**），
 *    `cp ${src}` 会被 bash 拆成两个参数、cp 静默失败、python3 读到空文件。
 *
 * ## 与旧实现的关系
 *
 * 本模块取代 `lib/index.js` 里原先只服务灵犀的 `readLingxiLiveCookies()`。
 * 旧实现除了上面三个坑，还把来源写死成 Via 一家（而那台机器的 Via 里
 * 根本没登录 WPS，同步链长期空转）。现在来源是 glob 展开的候选清单，
 * 自动覆盖多用户分身。
 *
 * @module local-credit-expiry/live-cookies
 */

import { spawnSync } from 'node:child_process'
import { unlinkSync } from 'node:fs'

/**
 * 候选 cookie 库路径（**由 root 桥用 shell glob 展开**）。
 *
 * ⚠️ 用 glob 而不是枚举固定路径：微信分身在 `/data/user/999/`，某些机型在
 * `/data/user/10/`，profile 目录名还可能是 `Profile 1`、`Profile 2`……
 * 枚举永远追不上，交给 shell 展开最省心。
 *
 * ⚠️ `/data/data` 与 `/data/user/0` 指向同一处（symlink），两者都列会在
 * 去重阶段被合并，属于预期行为。
 */
export const DEFAULT_COOKIE_SOURCES = [
  // —— 浏览器 ——
  '/data/data/mark.via/app_webview/Default/Cookies',
  '/data/data/com.android.chrome/app_chrome/Default/Cookies',
  '/data/data/com.brave.browser/app_chrome/Default/Cookies',
  '/data/data/com.microsoft.emmx/app_chrome/Default/Cookies',
  '/data/data/com.quark.browser/app_webview/Default/Cookies',
  '/data/data/com.UCMobile/app_webview/Default/Cookies',
  // —— 微信（含多开分身）——
  // ⚠️ 不要再单列 `/data/data/com.tencent.mm/…`：`/data/data` 是指向
  // `/data/user/0` 的 symlink，列两次会把同一个库扫两遍、返回重复会话。
  '/data/user/*/com.tencent.mm/app_xweb_data/*/Cookies',
  '/data/user/*/com.tencent.mm/app_webview*/Default/Cookies',
  // —— QQ ——
  '/data/user/*/com.tencent.mobileqq/app_webview*/Default/Cookies',
]

/** 缓存：同一轮采集里多个渠道共用一次扫描结果。 */
const STORE_TTL_MS = 120_000
let cache = { at: 0, rows: [], sources: [], ok: false }

/**
 * staging 目录（/sdcard 两边共享，读完即删）。
 *
 * ⚠️ **不能写死 `/sdcard/Download/DSH-Go`**：那是本机的 `DSH_GO_ROOT`，别人手机上
 * 改过工作区锚点就整条同步链静默空转（cp 到一个 proot 读不到的目录 → 恒 0 条会话）。
 * 现在按 `DSH_GO_ROOT` → 兜底公共可写目录解析；Android 侧只要 `system_server`
 * 与 proot 都能读写即可（实测只有 /sdcard 满足，故兜底仍落在 /sdcard 根）。
 */
const STAGING_DIR = (() => {
  const root = String(process.env.DSH_GO_ROOT ?? '').trim()
  const base = root.startsWith('/') ? root.replace(/\/+$/, '') : ''
  return `${base || '/sdcard'}/.dsh-live-cookies`
})()

/** 缓存控制：测试用，允许强制刷新。 */
export function invalidateLiveCookieCache() {
  cache = { at: 0, rows: [], sources: [], ok: false }
}

/**
 * 展开候选路径并把 cookie 库复制到 /sdcard。
 *
 * @returns {{ paths: string[], ok: boolean }} 实际存在的库路径
 */
function stageCookieDatabases() {
  /**
   * ⚠️ 含 `*` 的候选**不能加引号**，否则 shell 不展开 glob（微信那几个源会全部漏掉）。
   * 精确路径必须加引号，否则含空格的目录（`Profile 1`）会被拆词。
   * 两者只能按「有没有通配符」分开拼。
   *
   * glob 展开的结果本身不会再被词分割，所以含空格的 profile 目录在
   * `for f in <glob>` 里仍然是一个完整路径，安全。
   */
  const expand = (list) => list.map((p) => (p.includes('*') ? p : `"${p}"`)).join(' ')
  const script = [
    `rm -rf "${STAGING_DIR}"`,
    `mkdir -p "${STAGING_DIR}"`,
    'i=0',
    `for f in ${expand(DEFAULT_COOKIE_SOURCES)}; do`,
    '  [ -f "$f" ] || continue',
    '  i=$((i+1))',
    `  cp "$f" "${STAGING_DIR}/$i.db" 2>/dev/null`,
    `  chmod 666 "${STAGING_DIR}/$i.db" 2>/dev/null`,
    `  echo "$i|$f" >> "${STAGING_DIR}/index.txt"`,
    'done',
    `chmod 666 "${STAGING_DIR}/index.txt" 2>/dev/null`,
    `echo "count=$i"`,
  ].join('\n')
  // ⚠️ 2026-12-29：root-run.sh 的通道发现读 ~/rootctl/status/shim 里记下的路径，
  //    守护重启后通道挪到 /root/.dsh-root.v3 而 shim 没更新 ⇒ 恒「无可用通道」。
  //    改用 dsh-root CLI（lib.sh 动态发现，不依赖陈旧 shim）。
  const run = spawnSync('dsh-root', [script], {
    encoding: 'utf8',
    timeout: 20_000,
  })
  if (run.status !== 0) return { paths: [], ok: false }
  const paths = []
  try {
    const index = spawnSync('cat', [`${STAGING_DIR}/index.txt`], { encoding: 'utf8', timeout: 5_000 })
    for (const line of String(index.stdout ?? '').split('\n')) {
      const at = line.indexOf('|')
      if (at <= 0) continue
      paths.push(line.slice(at + 1).trim())
    }
  } catch { /* 索引读不到就当没命中 */ }
  return { paths, ok: true }
}

/**
 * 扫描本机所有容器的 cookie 库，返回扁平行集合。
 *
 * 每行：`{ host, name, value, source }`。`source` 是来源库路径，
 * 用于诊断（面板日志会说明「从哪个容器取到的」）。
 *
 * ⚠️ 只读 `cookies` 表里**非空 value** 的行：现代 Chromium 对部分 cookie 用
 * `encrypted_value` 加密存储，value 为空。这类行本模块**跳过** —— 本机实测
 * 目标三家的会话 cookie 都是明文 value，够用；遇到加密的绝不硬解。
 *
 * @param {{ force?: boolean }} [options]
 * @returns {{ rows: Array<{host: string, name: string, value: string, source: string}>, ok: boolean }}
 */
export function readLiveCookieStore(options = {}) {
  if (!options.force && Date.now() - cache.at < STORE_TTL_MS) {
    return { rows: cache.rows, ok: cache.ok }
  }
  const rows = []
  const staged = stageCookieDatabases()
  if (!staged.ok) {
    cache = { at: Date.now(), rows, sources: [], ok: false }
    return { rows, ok: false }
  }
  const py = [
    'import sqlite3,sys,json',
    'out=[]',
    'try:',
    '    cur=sqlite3.connect(sys.argv[1]).execute(',
    "        \"select host_key,name,value,last_access_utc from cookies where value<>''\")",
    '    for h,n,v,a in cur.fetchall():',
    '        out.append({"host":h,"name":n,"value":v,"access":int(a or 0)})',
    'except Exception as e:',
    '    out=[]',
    'print(json.dumps(out))',
  ].join('\n')
  for (const [i, source] of staged.paths.entries()) {
    const dbPath = `${STAGING_DIR}/${i + 1}.db`
    try {
      const out = spawnSync('python3', ['-c', py, dbPath], { encoding: 'utf8', timeout: 15_000 })
      const text = String(out.stdout ?? '').trim()
      if (!text.startsWith('[')) continue
      for (const item of JSON.parse(text)) {
        if (typeof item?.name !== 'string' || typeof item?.value !== 'string') continue
        if (item.value === '') continue
        rows.push({
          host: String(item.host ?? ''),
          name: item.name,
          value: item.value,
          source,
          access: Number(item.access) || 0,
        })
      }
    } catch { /* 单个库失败不影响其它库 */ }
    try { unlinkSync(dbPath) } catch { /* 删不掉不影响结果 */ }
  }
  // 清理 staging（索引文件与目录）
  spawnSync('bash', ['-c', `rm -rf "${STAGING_DIR}"`], { encoding: 'utf8', timeout: 8_000 })
  cache = { at: Date.now(), rows, sources: staged.paths, ok: true }
  return { rows, ok: true }
}

/**
 * 按 cookie 名取「最新一条」会话，拼成可直接用于请求头的 cookie 字符串。
 *
 * 分组键（`keyCookie`）用于区分同一容器里的多个账号：
 * - WPS 灵犀：主键 `uid`，一个浏览器容器里只能有一个 WPS 账号。
 * - MonkeyCode / 百智云：会话 cookie 自身唯一，没有主键。
 *
 * 同一 `key` 命中多个容器时取 `last_access_utc` 最新的一条 ——
 * 用户刚用过哪个容器，就用哪个的会话。
 *
 * @param {{ names: string[], keyCookie?: string, minValueLength?: number }} spec
 * @returns {Map<string, {cookie: string, source: string, host: string}>}
 */
/**
 * 按「容器 + host」分组列出同名 cookie（**带 host 字段**）。
 *
 * ## 为什么需要这个（而不是直接用 pickLiveCookies）
 *
 * pickLiveCookies 返回的行里**没有 host 字段** —— 只有容器路径（source）
 * 与拼好的 cookie 串。调用方若要按站点区分（国内站 vs 国际站同名 cookie），
 * 就没法判域名 ⇒ 必须另开一个带 host 的出口。
 *
 * 实测场景：monkeycode 国内外站 cookie 名同为 `monkeycode_ai_session`，
 * 拿 source 判域名必然落空（容器路径里没有域名）⇒ 国际站账号会认成国内站。
 *
 * @param {object} spec { names: string[], minValueLength?: number }
 * @returns {Map<string, {host:string,name:string,value:string,access:number}[]>}
 *   key = 容器路径；value = 该容器里每个 host 一条最新记录
 */
export function groupLiveCookiesBySource(spec) {
  const { names, minValueLength = 8 } = spec ?? {}
  const { rows } = readLiveCookieStore()
  const wanted = new Set(names)
  const bySource = new Map()
  for (const row of rows) {
    if (!wanted.has(row.name)) continue
    if (row.value.length < minValueLength) continue
    const bucket = bySource.get(row.source) ?? new Map()
    const key = `${row.host}|${row.name}`
    const prev = bucket.get(key)
    // 同容器同 host 同 name 有多条时取 access 更新、其次值更长的
    if (prev === undefined
      || row.access > prev.access
      || (row.access === prev.access && row.value.length > prev.value.length)) {
      bucket.set(key, { host: row.host, name: row.name, value: row.value, access: row.access })
    }
    bySource.set(row.source, bucket)
  }
  const result = new Map()
  for (const [source, bucket] of bySource) {
    result.set(source, [...bucket.values()])
  }
  return result
}

export function pickLiveCookies(spec) {
  const { names, keyCookie, minValueLength = 8 } = spec
  const { rows } = readLiveCookieStore()
  const wanted = new Set(names)
  /**
   * ⚠️ 分组键必须是 **容器（source）**，不是 host。
   *
   * 两个反例（2026-12-13 实测踩到）：
   * 1. **同名 cookie 分布在多个容器**：Via 与微信分身里都登录着 WPS，
   *    两者的 `wps_sid` host 都是 `.wps.cn`。按 host 分组会把两个账号
   *    合并成一条，只剩 access 更新的那个 —— 另一个号从此同步不到。
   * 2. **一组会话跨 host**：百智云的 `baizhi_session` 在 `.baizhi.cloud`、
   *    `sl-session` 在 `baizhi.cloud`，按 host 分组永远凑不齐，恒返回 0 条。
   *
   * 按容器分组则两种情形都对：容器内部取「每个 name 最新的一条」。
   */
  const bySource = new Map()
  for (const row of rows) {
    if (!wanted.has(row.name)) continue
    const bucket = bySource.get(row.source) ?? new Map()
    const prev = bucket.get(row.name)
    // 同容器同 name 有多条（不同 host）时取 access 更新、其次值更长的
    if (prev === undefined
      || row.access > prev.access
      || (row.access === prev.access && row.value.length > prev.value.length)) {
      bucket.set(row.name, row)
    }
    bySource.set(row.source, bucket)
  }
  const result = new Map()
  for (const [source, bucket] of bySource) {
    const parts = []
    let ok = true
    for (const name of names) {
      const hit = bucket.get(name)
      if (hit === undefined || hit.value.length < minValueLength) { ok = false; break }
      parts.push(`${name}=${hit.value}`)
    }
    if (!ok || parts.length === 0) continue
    /**
     * 唯一的返回键：容器 + 主键。
     * 带 source 是为了让「同一个账号出现在多个容器」时各自成条，
     * 由调用方按自己的语义选用（灵犀按 uid 取、MonkeyCode 取第一条）。
     */
    const key = `${source}|${keyCookie === undefined ? parts.join('; ') : (bucket.get(keyCookie)?.value ?? '')}`
    if (keyCookie !== undefined && bucket.get(keyCookie) === undefined) continue
    result.set(key, {
      cookie: parts.join('; '),
      source,
      keyValue: keyCookie === undefined ? '' : bucket.get(keyCookie).value,
      access: Math.max(...names.map((n) => bucket.get(n)?.access ?? 0)),
    })
  }
  for (const value of result.values()) delete value.access
  return result
}

/**
 * 针对单个渠道解析「当前可用的活会话」。
 *
 * 与 {@link pickLiveCookies} 的差别：这里面向「我文件里这份 cookie 已 401，
 * 有没有更新的能顶上」这一个问题，返回值直接给出可用的 cookie 字符串。
 *
 * @param {{ names: string[], keyCookie?: string, match?: (item: {cookie: string}) => boolean }} spec
 * @returns {{ cookie: string, source: string } | undefined}
 */
export function findLiveSession(spec) {
  const all = pickLiveCookies(spec)
  for (const item of all.values()) {
    if (spec.match === undefined || spec.match(item)) return item
  }
  return undefined
}

/** 诊断用：当前扫描到几个库、每个库来自哪里。 */
export function liveCookieSources() {
  if (Date.now() - cache.at >= STORE_TTL_MS) readLiveCookieStore({ force: true })
  return cache.sources
}
