/**
 * 从微信内置浏览器的 localStorage（leveldb）读 magicrew 登录态 → 写回凭据。
 *
 * 用法：
 *   node refresh-magicrew.mjs            国内站（超级麦吉，letsmagic.cn）
 *
 * 只处理国内站（超级麦吉 letsmagic.cn）—— 国际站（MagiCrew magicrew.ai）实测
 * 必须挂代理才能连通，已整站摘除（2026-12-29 用户要求）。
 *
 * 链路：面板「添加账号」→ 微信打开登录页 → 用户登录 →
 *   root 拷贝微信 webview 的 leveldb → 解析 `authorization`(JWT) +
 *   `organizationCode` → 按 origin 配对 → upsert 凭据。
 *
 * 解析逻辑逐字取自上游 magicrew-local-browser.js（真机取证）：
 *   - LevelDB 记录 key 前缀 `_https://<origin>\x00\x01<name>`，值是 JSON
 *   - `"key":"authorization","value":"eyJ…"` 与 `"key":"organizationCode","value":"…"`
 *   - LevelDB 按 key 排序 ⇒ 每把 JWT 配它**后面最近**的组织码
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, copyFileSync, unlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const CREDS_PATH = '/root/.dsh/.credentials.yaml'
const SITE_LABEL = '超级麦吉'
const REF_PREFIX = 'MAGICREW_ACCOUNT_'
const HOSTS = ['letsmagic.cn', 'www.letsmagic.cn']

// 浏览器容器：微信内置浏览器 + Via（用户实际登录用的那个）。
// ⚠️ 必须包含 Via：实测 magicrew 的 localStorage 在 mark.via 里（微信里没有）。
const ROOT_SCAN_DIRS = [
  // —— Via（mark.via）——
  '/data/user/0/mark.via/app_webview/Default/Local Storage/leveldb',
  '/data/data/mark.via/app_webview/Default/Local Storage/leveldb',
  // —— 微信内置浏览器 ——
  '/data/user/0/com.tencent.mm/app_webview_com_tencent_mm/Default/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand0/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand1/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand2/Local Storage/leveldb',
  // —— 其它 Chromium 系 ——
  '/data/user/0/com.android.chrome/app_chrome/Default/Local Storage/leveldb',
  '/data/user/0/com.brave.browser/app_chrome/Default/Local Storage/leveldb',
  '/data/user/0/com.quark.browser/app_webview/Default/Local Storage/leveldb',
  '/data/user/0/com.UCMobile/app_webview/Default/Local Storage/leveldb',
]

/**
 * ⚠️ **组织码与真正的 access_token 在 IndexedDB，不在 localStorage**（实测 2026-12-29）。
 *
 * localStorage 里的 `auth_token` 是一把**上游不认**的 JWT（业务 API 回 2155 用户不存在）；
 * 真正能用的那份存在 IndexedDB（`https_www.letsmagic.cn_0.indexeddb.leveldb`）：
 *   `"access_token"` → JWT（**签名是 base64 文本，64 字符**，不是原始二进制）
 *   `"magic_organization_code"` → `iauc4g6l55eb` 形态（不是 `org-` 前缀）
 *
 * ⇒ 缺 organization-code 头 ⇒ 上游回 `code 2182 用户所在组织不存在`。
 */
const IDB_SCAN_DIRS = [
  '/data/user/0/mark.via/app_webview/Default/IndexedDB/https_www.letsmagic.cn_0.indexeddb.leveldb',
  '/data/user/0/mark.via/app_webview/Default/IndexedDB/https_www.magicrew.ai_0.indexeddb.leveldb',
  '/data/user/0/com.tencent.mm/app_webview_com_tencent_mm/Default/IndexedDB/https_www.letsmagic.cn_0.indexeddb.leveldb',
  '/data/user/0/com.android.chrome/app_chrome/Default/IndexedDB/https_www.letsmagic.cn_0.indexeddb.leveldb',
]
// ⚠️ staging 必须落在 proot 与 Android 都能读写的目录（/tmp 是 Android 侧的，
//    proot 读不到 → 恒 0 文件）。同 live-cookies.mjs 的纪律：DSH_GO_ROOT → /sdcard。
const IDB_STAGING = (() => {
  const root = String(process.env.DSH_GO_ROOT ?? '').trim()
  const base = root.startsWith('/') ? root.replace(/\/+$/, '') : ''
  return `${base || '/sdcard'}/.dsh-magicrew-idb`
})()
const STAGING = (() => {
  const root = String(process.env.DSH_GO_ROOT ?? '').trim()
  const base = root.startsWith('/') ? root.replace(/\/+$/, '') : ''
  return `${base || '/sdcard'}/.dsh-magicrew-leveldb`
})()

// ── root 拷贝 ────────────────────────────────────────────────────────────────
function pullLeveldbDirs() {
  // ⚠️ 路径含空格（Local Storage/leveldb）：glob 会被拆词，改 find 列清单。
  // ⚠️ 计数用 index.txt 行数：find -exec 的子 shell 汇总不到外层变量。
  const script = [
    `rm -rf ${STAGING}`,
    `mkdir -p ${STAGING}`,
    ...ROOT_SCAN_DIRS.map((d) => `find "${d}" -maxdepth 1 -type f \\( -name '*.log' -o -name '*.ldb' \\) >> ${STAGING}/index.raw 2>/dev/null`),
    'n=0',
    `while IFS= read -r f; do n=$((n+1)); cp "$f" ${STAGING}/$n.bin && echo "$n|$f" >> ${STAGING}/index.txt; done < ${STAGING}/index.raw`,
    `rm -f ${STAGING}/index.raw`,
    `chmod -R 666 ${STAGING} 2>/dev/null`,
    `echo "count=$n"`,
  ].join('\n')
  const run = spawnSync('dsh-root', [script], {
    encoding: 'utf8',
    timeout: 30000,
  })
  const out = String(run.stdout ?? '')
  const count = Number(/count=(\d+)/.exec(out)?.[1] ?? 0)
  return { staging: STAGING, count, stderr: String(run.stderr ?? '') }
}

/**
 * 拷贝 IndexedDB 目录（组织码 + 真 access_token 在里面）。
 *
 * ⚠️ 与 leveldb 不同：IndexedDB 的目录里文件名是 000003.log 等，
 *    且**同名文件在 leveldb 与 IndexedDB 里会互相覆盖** ⇒ 必须分目录存。
 */
function pullIndexedDbDirs() {
  const script = [
    `rm -rf ${IDB_STAGING}`,
    `mkdir -p ${IDB_STAGING}`,
    'n=0',
    ...IDB_SCAN_DIRS.map((d) => `find "${d}" -maxdepth 1 -type f -name '*.log' >> ${IDB_STAGING}/index.raw 2>/dev/null`),
    `while IFS= read -r f; do n=$((n+1)); cp "$f" ${IDB_STAGING}/$n.bin && echo "$n|$f" >> ${IDB_STAGING}/index.txt; done < ${IDB_STAGING}/index.raw`,
    `rm -f ${IDB_STAGING}/index.raw`,
    `chmod -R 666 ${IDB_STAGING} 2>/dev/null`,
    `echo "count=$n"`,
  ].join('\n')
  const run = spawnSync('dsh-root', [script], { encoding: 'utf8', timeout: 30000 })
  const out = String(run.stdout ?? '')
  return { count: Number(/count=(\d+)/.exec(out)?.[1] ?? 0) }
}

/**
 * 从 IndexedDB 字节流里提取 (access_token, organization_code)。
 *
 * ⚠️ **必须按字节取，不能用文本正则**（实测踩坑）：
 *   - JWT 的签名是 **base64 文本**（64 字符），不是原始二进制 ——
 *     按 32 字节切会把签名切坏 ⇒ 上游回 2155；
 *   - leveldb/IndexedDB 块头里夹着不可打印字节，正则 `[^\x20-\x7e]` 会
 *     把它们吃掉 ⇒ token 变短、签名不对。
 *
 * 判据：定位 `access_token` → 往后 40 字节内找 `eyJ` → 按 '.' 切三段 →
 *   签名段取「连续 base64url 字符直到非 base64 字符」。
 */
function extractIdbCredential(buf) {
  const t = buf.toString('latin1')
  const i = t.indexOf('access_token')
  if (i < 0) return null
  const j = t.indexOf('eyJ', i)
  if (j < 0 || j - i > 60) return null
  const rest = buf.subarray(j)
  const d1 = rest.indexOf(0x2e)
  const d2 = rest.indexOf(0x2e, d1 + 1)
  if (d1 < 0 || d2 < 0) return null
  let k = d2 + 1
  while (k < rest.length && /[A-Za-z0-9_-]/.test(String.fromCharCode(rest[k]))) k++
  const sig = rest.subarray(d2 + 1, k).toString('latin1')
  if (sig.length < 16) return null
  const token = `${rest.subarray(0, d1).toString('latin1')}.${rest.subarray(d1 + 1, d2).toString('latin1')}.${sig}`
  // 组织码：access_token 附近的 magic_organization_code
  const near = t.slice(Math.max(0, i - 3000), i + 3000)
  const org = /magic_organization_code"?\s*"?([a-zA-Z0-9_-]{4,})/.exec(near)?.[1] ?? ''
  // 自校验：payload 必须能解出 JSON
  let payload = null
  try { payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')) } catch { return null }
  if (payload === null || typeof payload !== 'object') return null
  return { token, org, payload }
}

// ── leveldb 解析（逐字取自上游 magicrew-local-browser.js）────────────────────
/**
 * LevelDB 记录前缀：`_https://<origin>` 后跟 `\x00\x01<name>`。
 *
 * ⚠️ 严格版要求 origin 后紧跟 \x00\x01，但**不同浏览器的写入路径不一致**
 * （实测 Via 里出现的是裸 `_https://www.magicrew.ai`）。⇒ 后缀改成可选，
 * 靠「origin 字符集不含 \x00\x01"」来界定边界（上游同款判据）。
 */
const ORIGIN_RE = /_https?:\/\/([^\x00\x01"\\]{4,80})/g
/**
 * 凭据键名 —— ⚠️ **实测 Via 里不是上游文档写的 "authorization"**。
 *
 * Via 的 leveldb 记录形态（真机取证 2026-12-29）：
 *   `_https://www.magicrew.ai\x00\x01auth_token` + `eyJhbGciOi...`（**裸 JWT，无 JSON 包装**）
 *   `_https://www.magicrew.ai\x00\x01organizationCode` + `org-xxxx`
 *
 * 上游 desktop Chromium 的形态是 `{"key":"authorization","value":"eyJ…"}`（JSON 包装）。
 * ⇒ 两套都认：JSON 包装版 + 裸值版。
 */
const AUTH_KEY_NAMES = ['auth_token', 'authorization', 'token', 'access_token']
const ORG_KEY_NAMES = ['organizationCode', 'organization_code', 'orgCode', 'org_code']

/** JSON 包装形态（上游 desktop Chromium）。 */
const AUTH_PATTERNS = [
  /"key"\s*:\s*"authorization"\s*,\s*"value"\s*:\s*"(eyJ[^"]+)"/g,
  /"key"\s*:\s*"auth_token"\s*,\s*"value"\s*:\s*"(eyJ[^"]+)"/g,
  /\\"key\\"\s*:\s*\\"authorization\\"\s*,\s*\\"value\\"\s*:\s*\\"(eyJ[^"\\]+)/g,
]
const ORG_PATTERNS = [
  /"key"\s*:\s*"organizationCode"\s*,\s*"value"\s*:\s*"([^"]*)"/g,
  /"orgcode"\s*:\s*"([^"]*)"/g,
  /\\"key\\"\s*:\s*\\"organizationCode\\"\s*,\s*\\"value\\"\s*:\s*\\"([^"\\]*)/g,
]

/**
 * 裸值形态（实测 Via / leveldb 原生写入）。
 *
 * leveldb 的 key 是 `_https://<origin>\x00\x01<name>`，value 紧跟其后；
 * 中间夹着 leveldb 的块头（二进制），故用「name 后 0~64 字节内的 eyJ」定位。
 */
function* bareAuthMatches(chunk) {
  for (const name of AUTH_KEY_NAMES) {
    const re = new RegExp(`${name}[\\s\\S]{0,64}?(eyJ[A-Za-z0-9_\\-.=]{40,})`, 'g')
    for (const m of chunk.matchAll(re)) {
      yield { index: m.index ?? 0, value: m[1] ?? '' }
    }
  }
}

function* bareOrgMatches(chunk) {
  for (const name of ORG_KEY_NAMES) {
    const re = new RegExp(`${name}[\\s\\S]{0,64}?(org[-_a-zA-Z0-9]{2,40})`, 'g')
    for (const m of chunk.matchAll(re)) {
      yield { index: m.index ?? 0, value: m[1] ?? '' }
    }
  }
}

/**
 * 从整块 leveldb 文本里提取 JWT（**全库扫描，不限 origin 窗口**）。
 *
 * ⚠️ 实测 Via 的形态（2026-12-29 真机取证）：
 *   - JWT 记录出现在 origin 窗口**之外**（origin 只标 origin→key 的索引，
 *     value 存在块内的别的位置）；
 *   - 记录形态是 `{"key":"2\x1e\x00\x18","value":"eyJ…"}` —— key 名被
 *     leveldb 块头截断成 `"valu`，`eyJ` 的首字节可能被污染成 `dyJ`；
 *   - JWT 三段之间夹着 leveldb 二进制噪声（实测 12 字节内可续上）。
 *
 * ⇒ 判据：候选起点后 3 段 base64url（每段 >=5 字符，允许 <=12 字节噪声），
 *   且**中间段能解出 JSON**（JWT payload）—— 这是最强的自我校验。
 */
function extractJwts(text) {
  const out = []
  const seen = new Set()
  for (const m of text.matchAll(/[A-Za-z0-9_-]{0,3}yJ[A-Za-z0-9_-]{10,}/g)) {
    const raw = m[0]
    let start = (m.index ?? 0) + raw.indexOf('yJ')
    // ⚠️ 实测 Via 的 leveldb 块头会把 JWT 首字节 'e' 吃掉（留下 'yJhbGci…'），
    //    但 header 的 base64 段仍以 'eyJ' 开头 ⇒ 补回 'e'。
    //    判据：解码后 payload 是 JSON（补 'e' 后首段才能解出 `{"alg":"HS256"...}`）。
    if (text[start - 1] !== 'e' && text[start - 1] !== 'E') {
      // 试着补 e：重建首段时带上
      // 不直接改 start（避免破坏索引），而在拼 jwt 时补
    }
    let i = start
    let cur = ''
    const segs = []
    let noise = 12
    while (i < text.length && segs.length < 3) {
      const ch = text[i]
      if (/[A-Za-z0-9_-]/.test(ch)) { cur += ch; i++; continue }
      if (ch === '.' && cur.length >= 5) { segs.push(cur); cur = ''; i++; continue }
      if (noise-- <= 0) break
      i++
    }
    if (cur.length >= 5 && segs.length < 3) segs.push(cur)
    if (segs.length < 3) continue
    // 中间段必须能解出 JSON payload（JWT 的自我校验）
    let payload
    try {
      payload = JSON.parse(Buffer.from(segs[1], 'base64').toString('utf8'))
    } catch { continue }
    if (payload === null || typeof payload !== 'object') continue
    // 必须像 JWT payload：有 exp / user_id / iss 之类
    const keys = Object.keys(payload)
    if (!keys.some((k) => k === 'exp' || k === 'user_id' || k === 'iss' || k === 'sid')) continue
    // ⚠️ 补回首字节：实测 Via 里首字节 'e' 被 leveldb 块头吃掉（'yJhbGci…'）。
    //    只有补 'e' 后首段才解得出 `{"alg":"HS256","typ":"JWT"}`。
    let head = segs[0]
    if (!/^eyJ/.test(head) && /^[A-Za-z0-9_-]{0,3}yJ/.test(head)) {
      head = 'e' + head
    }
    let jwt = [head, segs[1], segs[2]].join('.')
    if (seen.has(jwt)) continue
    seen.add(jwt)
    out.push({ jwt, payload, at: start })
  }
  return out
}

/** 从 JWT payload 里取组织码（上游没给 ⇒ 从 org 记录里取，见 credsNear）。 */
function orgCodeOf(text, nearAt) {
  const window = text.slice(Math.max(0, nearAt - 2000), nearAt + 2000)
  for (const o of matchesWithIndex(ORG_PATTERNS, window)) {
    if (o.value !== '') return o.value
  }
  for (const o of bareOrgMatches(window)) {
    if (o.value !== '') return o.value
  }
  return ''
}

function* matchesWithIndex(patterns, chunk) {
  for (const pattern of patterns) {
    for (const match of chunk.matchAll(pattern)) {
      if (match.index === undefined) continue
      yield { index: match.index, value: match[1] ?? '' }
    }
  }
}

/** host 的全部写法：裸域 / 带 www（去重，保持顺序）。 */
function hostsFor(hostname) {
  const host = String(hostname ?? '').trim()
  if (host.length === 0) return []
  const bare = host.replace(/^www\./, '')
  const list = [host, bare, `www.${bare}`]
  return list.filter((v, i) => v.length > 0 && list.indexOf(v) === i)
}

/** 在 host 每次出现的位置开窗，取窗口内同一 origin 的 jwt × organizationCode。 */
function credsNear(text, hostname, window = 2000) {
  const host = String(hostname ?? '').trim()
  if (text.length === 0 || host.length === 0) return []
  const bare = host.replace(/^www\./, '')
  const wanted = hostsFor(host)
  const origins = []
  const allOrigins = []
  for (const match of text.matchAll(ORIGIN_RE)) {
    const h = match[1] ?? ''
    allOrigins.push({ host: h, at: match.index ?? 0 })
    // ⚠️ origin 匹配按「裸域」比：www.magicrew.ai 与 magicrew.ai 是同一个站，
    //    上游 hostsFor 的口径（只判是否同一站），别写死等值比较。
    const hBare = h.replace(/^www\./, '')
    if (hBare !== bare) continue
    origins.push({ host: h, at: match.index ?? 0 })
  }
  const out = []
  for (const origin of origins) {
    const oBare = origin.host.replace(/^www\./, '')
    // 截断点 = 下一个**不同站点**的 origin（同站多条记录不截断）
    let end = text.length
    for (const other of allOrigins) {
      if (other.at <= origin.at) continue
      if (other.host.replace(/^www\./, '') !== oBare) { end = other.at; break }
    }
    const chunk = text.slice(origin.at, Math.min(end, origin.at + window))
    // 两套形态合并：JSON 包装（上游 desktop Chromium）+ 裸值（实测 Via）
    const auths = [...matchesWithIndex(AUTH_PATTERNS, chunk), ...bareAuthMatches(chunk)]
    const orgs = [...matchesWithIndex(ORG_PATTERNS, chunk), ...bareOrgMatches(chunk)]
    for (const auth of auths) {
      // 每把 jwt 配它自己后面最近的 org（LevelDB 按 key 排序，authorization < organizationCode）
      const org = orgs.find((o) => o.index > auth.index) ?? orgs[0]
      out.push({ jwt: auth.value, org: org?.value ?? '', at: origin.at })
    }
  }
  return out
}

// ── 凭据写回 ─────────────────────────────────────────────────────────────────
/** 取账号真名（上游资料端点 /api/v1/contact/accounts/me/users）。 */
async function fetchRealNickname(token, organizationCode) {
  try {
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.55 Safari/537.36',
      origin: 'https://www.letsmagic.cn',
      referer: 'https://www.letsmagic.cn/',
      authorization: `Bearer ${token}`,
    }
    if (organizationCode !== '') headers['organization-code'] = organizationCode
    const r = await fetch('https://i-magic-service.letsmagic.cn/api/v1/contact/accounts/me/users', {
      headers,
      signal: AbortSignal.timeout(20000),
    })
    const body = await r.json().catch(() => null)
    if (body?.code !== 1000) return ''
    for (const item of (Array.isArray(body?.data?.items) ? body.data.items : [])) {
      const n = String(item?.nickname ?? '').trim()
      if (n !== '') return n
      const rn = String(item?.real_name ?? '').trim()
      if (rn !== '') return rn
    }
    return ''
  } catch {
    return ''
  }
}

function upsertCredential(refName, cred) {
  const py = `
import yaml, json, sys
path = sys.argv[1]
ref = sys.argv[2]
cred = json.loads(sys.argv[3])
with open(path) as f:
    doc = yaml.safe_load(f)
refs = doc.setdefault('refs', {})
if ref in refs and isinstance(refs[ref], str):
    existing = json.loads(refs[ref])
    existing.update(cred)
    cred = existing
refs[ref] = json.dumps(cred, ensure_ascii=False)
with open(path, 'w') as f:
    yaml.dump(doc, f, allow_unicode=True, default_flow_style=False, sort_keys=False)
print('OK')
`
  const result = spawnSync('python3', ['-c', py, CREDS_PATH, refName, JSON.stringify(cred)], { encoding: 'utf8', timeout: 10000 })
  return String(result.stdout ?? '').trim() === 'OK'
}

function existingRefs(prefix) {
  const py = `
import yaml, json, sys
with open(sys.argv[1]) as f:
    doc = yaml.safe_load(f)
refs = doc.get('refs', {})
for name, raw in refs.items():
    if name.startswith(sys.argv[2]) and isinstance(raw, str):
        try:
            cred = json.loads(raw)
            print(json.dumps({"ref": name, "jwt": cred.get("jwt",""), "org": cred.get("organization_code",""), "nickname": cred.get("nickname","")}))
        except Exception:
            pass
`
  const result = spawnSync('python3', ['-c', py, CREDS_PATH, prefix], { encoding: 'utf8', timeout: 10000 })
  return String(result.stdout ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`[1] root 拷贝 ${SITE_LABEL} 的 leveldb…`)
  const pulled = pullLeveldbDirs()
  console.log(`    拷出 ${pulled.count} 个文件`)
  if (pulled.count === 0) {
    console.log('    没找到 leveldb 文件——先在微信里打开登录页并登录一次')
    process.exit(0)
  }

  let text = ''
  for (let i = 1; i <= pulled.count; i++) {
    const p = join(pulled.staging, `${i}.bin`)
    if (!existsSync(p)) continue
    try {
      // latin1 拼接（上游同口径：leveldb 字节按 latin1 成文本再正则）
      text += readFileSync(p).toString('latin1')
    } catch { /* 单文件失败不影响其它 */ }
  }
  try { rmSync(pulled.staging, { recursive: true, force: true }) } catch { /* 清理失败不影响 */ }

  // 主路径：全库扫 JWT（实测 Via 的记录在 origin 窗口之外，只能全扫）
  /**
   * ⚠️ **优先走 IndexedDB**（实测唯一能用的凭据在那儿）：
   *   IndexedDB 的 `access_token` + `magic_organization_code` 是一对，
   *   缺组织码 ⇒ 上游回 2182「用户所在组织不存在」；
   *   localStorage 的 `auth_token` 上游不认（回 2155 用户不存在）。
   */
  const idbPulled = pullIndexedDbDirs()
  let idbCred = null
  for (let i = 1; i <= idbPulled.count; i++) {
    const p = join(IDB_STAGING, `${i}.bin`)
    if (!existsSync(p)) continue
    try {
      const hit = extractIdbCredential(readFileSync(p))
      if (hit !== null) { idbCred = hit; break }
    } catch { /* 单文件失败不影响 */ }
  }
  try { rmSync(IDB_STAGING, { recursive: true, force: true }) } catch { /* 清理失败不影响 */ }
  if (idbCred !== null) {
    console.log(`[2] IndexedDB 命中凭据：token ${idbCred.token.length} 字符，org=${idbCred.org || '(无)'}`)
    const org = idbCred.org === '' ? undefined : { organization_code: idbCred.org }
    const uid = String(idbCred.payload?.jti ?? idbCred.payload?.iss ?? '')
    const keyPart = (uid !== '' ? uid : idbCred.token).replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'NEWACC'
    const refName = `${REF_PREFIX}${keyPart}`
    // ⚠️ **必须写真名**（上游资料端点的 nickname）—— 自己拼 `magicrew-<key>` 是乱码，
    //    面板显示的是它。取不到就留空（面板会回落账号 id），不要编。
    const nickname = await fetchRealNickname(idbCred.token, org?.organization_code ?? '')
    const ok = upsertCredential(refName, {
      jwt: idbCred.token,
      ...org,
      nickname,
    })
    console.log(`    真名：${nickname !== '' ? nickname : '(取不到，面板将显示账号 id)'}`)
    console.log(ok
      ? `    → ${upsertCredential ? '已写入' : ''} ${refName}（重启引擎后面板认领）`
      : '    → 写凭据失败')
    if (!ok) process.exit(1)
    console.log('\n[3] 完成：1 个账号')
    return
  }
  console.log('    IndexedDB 里没找到可用凭据，回退 localdb 解析')

  const jwts = extractJwts(text)
  console.log(`[2] 解析到 ${jwts.length} 个 JWT（localStorage 全库）`)
  // ⚠️ 必须按**站点**过滤：同一浏览器里别的站也有 JWT（实测 14 个里大部分是别站）。
  //    判据：JWT 附近（前后 2000 字节）出现本站 origin，或 payload 的 iss/email
  //    指向本站。取不到站点证据的**丢弃**（宁可少一个号，别写错渠道的凭据）。
  const siteBare = HOSTS[0].replace(/^www\./, '')
  const siteJwt = jwts.filter((j) => {
    const near = text.slice(Math.max(0, j.at - 600), j.at + 600)
    // ⚠️ 判据一：JWT 附近的 origin 记录。实测 Via 里 origin 会被 leveldb 块头
    //    切断（只留下 'crew.ai' 这样的尾巴）⇒ 用**尾部子串**比对，别要求全名出现。
    if (near.includes(siteBare)) return true
    const tail = siteBare.slice(-6)
    if (near.includes(tail)) return true
    // ⚠️ 判据二：magicrew 的凭据键名（实测 'auth_token' 紧邻 JWT）。
    if (near.includes('auth_token') || near.includes('organizationCode')) return true
    // 判据三：payload 里的 iss / email 指向本站
    const iss = String(j.payload?.iss ?? '')
    const email = String(j.payload?.email ?? '')
    if (iss.includes(siteBare) || email.includes(siteBare)) return true
    return false
  })
  console.log(`    本站（${siteBare}）命中 ${siteJwt.length} 个`)
  if (siteJwt.length === 0) {
    console.log(`    没找到 ${SITE_LABEL} 的 JWT——确认已在浏览器里完成登录`)
    process.exit(0)
  }
  const creds = siteJwt.map((j) => ({
    jwt: j.jwt,
    org: orgCodeOf(text, j.at),
    payload: j.payload,
  }))

  const existing = existingRefs(REF_PREFIX)
  const updated = []
  for (const c of creds) {
    // 按 JWT 指纹匹配已有凭据（同号重登 = 更新；新号 = 新建）
    const hit = existing.find((e) => e.jwt === c.jwt)
    const uid = String(c.payload?.user_id ?? '')
    const keyPart = hit
      ? hit.ref.slice(REF_PREFIX.length)
      : (uid !== '' ? uid : (c.jwt.split('.')[1] ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-8)).replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'NEWACC'
    const refName = `${REF_PREFIX}${keyPart}`
    const org = c.org === '' ? undefined : { organization_code: c.org }
    const nickname = String(c.payload?.email ?? c.payload?.nickname ?? '')
    const ok = upsertCredential(refName, {
      jwt: c.jwt,
      ...org,
      nickname: nickname !== '' ? nickname : `magicrew-${keyPart.toLowerCase()}`,
    })
    if (ok) {
      console.log(`    [${hit ? '更新' : '新建'}] ${refName}  JWT=${c.jwt.slice(0, 24)}…  org=${c.org || '(国内站可省)'}`)
      updated.push(refName)
    }
  }
  console.log(`\n[3] 完成：${updated.length} 个账号（重启引擎后面板认领）`)
}

main().catch((e) => { console.error(e); process.exit(1) })
