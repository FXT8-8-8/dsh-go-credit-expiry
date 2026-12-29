/**
 * 从微信内置浏览器的 localStorage（leveldb）读 magicrew 登录态 → 写回凭据。
 *
 * 用法：
 *   node refresh-magicrew.mjs            国内站（超级麦吉，letsmagic.cn）
 *   node refresh-magicrew.mjs intl      国际站（MagiCrew，magicrew.ai）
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
const SITE = process.argv[2] === 'intl' ? 'intl' : 'cn'
const SITE_LABEL = SITE === 'intl' ? 'MagiCrew（国际）' : '超级麦吉（国内）'
const REF_PREFIX = SITE === 'intl' ? 'MAGICREWINTL_ACCOUNT_' : 'MAGICREW_ACCOUNT_'
const HOSTS = SITE === 'intl' ? ['magicrew.ai', 'www.magicrew.ai'] : ['letsmagic.cn', 'www.letsmagic.cn']

// 微信内置浏览器（打开网页的那个 profile）与小程序的 leveldb 都要扫：
// 用户可能用微信内置浏览器打开登录页，也可能在小程序 webview 里。
const ROOT_SCAN_DIRS = [
  '/data/user/0/com.tencent.mm/app_webview_com_tencent_mm/Default/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand0/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand1/Local Storage/leveldb',
  '/data/user/0/com.tencent.mm/app_xweb_data/Default/com.tencent.mm.appbrand2/Local Storage/leveldb',
]
// ⚠️ staging 必须落在 proot 与 Android 都能读写的目录（/tmp 是 Android 侧的，
//    proot 读不到 → 恒 0 文件）。同 live-cookies.mjs 的纪律：DSH_GO_ROOT → /sdcard。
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

// ── leveldb 解析（逐字取自上游 magicrew-local-browser.js）────────────────────
const ORIGIN_RE = /_https?:\/\/([^\x00\x01"\\]{4,80})\x00\x01/g
const AUTH_PATTERNS = [
  /"key"\s*:\s*"authorization"\s*,\s*"value"\s*:\s*"(eyJ[^"]+)"/g,
  /\\"key\\"\s*:\s*\\"authorization\\"\s*,\s*\\"value\\"\s*:\s*\\"(eyJ[^"\\]+)/g,
]
const ORG_PATTERNS = [
  /"key"\s*:\s*"organizationCode"\s*,\s*"value"\s*:\s*"([^"]*)"/g,
  /\\"key\\"\s*:\s*\\"organizationCode\\"\s*,\s*\\"value\\"\s*:\s*\\"([^"\\]*)/g,
]

function* matchesWithIndex(patterns, chunk) {
  for (const pattern of patterns) {
    for (const match of chunk.matchAll(pattern)) {
      if (match.index === undefined) continue
      yield { index: match.index, value: match[1] ?? '' }
    }
  }
}

/** 在 host 每次出现的位置开窗，取窗口内同一 origin 的 jwt × organizationCode。 */
function credsNear(text, hostname, window = 2000) {
  const host = String(hostname ?? '').trim()
  if (text.length === 0 || host.length === 0) return []
  const bare = host.replace(/^www\./, '')
  const origins = []
  for (const match of text.matchAll(ORIGIN_RE)) {
    origins.push({ host: match[1] ?? '', at: match.index ?? 0 })
  }
  const out = []
  for (const origin of origins) {
    const oHost = origin.host
    if (!HOSTS.includes(oHost) && !HOSTS.includes(oHost.replace(/^www\./, ''))) continue
    // 截断点 = 下一个不同站点的 origin
    let end = text.length
    for (const other of origins) {
      if (other.at <= origin.at) continue
      const otherBare = other.host.replace(/^www\./, '')
      if (otherBare !== bare && other.host !== oHost.replace(/^www\./, '')) { end = other.at; break }
    }
    const chunk = text.slice(origin.at, Math.min(end, origin.at + window))
    const auths = [...matchesWithIndex(AUTH_PATTERNS, chunk)]
    const orgs = [...matchesWithIndex(ORG_PATTERNS, chunk)]
    for (const auth of auths) {
      // 每把 jwt 配它自己后面最近的 org（LevelDB 按 key 排序，authorization < organizationCode）
      const org = orgs.find((o) => o.index > auth.index) ?? orgs[0]
      out.push({ jwt: auth.value, org: org?.value ?? '', at: origin.at })
    }
  }
  return out
}

// ── 凭据写回 ─────────────────────────────────────────────────────────────────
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

  const creds = credsNear(text, HOSTS[0])
  console.log(`[2] 解析到 ${creds.length} 条登录态`)
  if (creds.length === 0) {
    console.log(`    没找到 ${SITE_LABEL} 的 JWT——确认已在微信里完成登录`)
    process.exit(0)
  }

  const existing = existingRefs(REF_PREFIX)
  const updated = []
  for (const c of creds) {
    // 按 JWT 指纹匹配已有凭据（同号重登 = 更新；新号 = 新建）
    const hit = existing.find((e) => e.jwt === c.jwt)
    const keyPart = hit
      ? hit.ref.slice(REF_PREFIX.length)
      : (c.jwt.split('.')[1] ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'NEWACC'
    const refName = `${REF_PREFIX}${keyPart}`
    const org = c.org === '' ? undefined : { organization_code: c.org }
    const ok = upsertCredential(refName, {
      jwt: c.jwt,
      ...org,
      nickname: `magicrew-${keyPart.toLowerCase()}`,
    })
    if (ok) {
      console.log(`    [${hit ? '更新' : '新建'}] ${refName}  JWT=${c.jwt.slice(0, 24)}…  org=${c.org || '(国内站可省)'}`)
      updated.push(refName)
    }
  }
  console.log(`\n[3] 完成：${updated.length} 个账号（重启引擎后面板认领）`)
}

main().catch((e) => { console.error(e); process.exit(1) })
