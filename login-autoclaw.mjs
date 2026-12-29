/**
 * AutoClaw（智谱）手机号验证码登录 → 写回凭据。
 *
 * 用法：
 *   node login-autoclaw.mjs <手机号>            # 发验证码，等 90 秒后自动用输入的码登录
 *   node login-autoclaw.mjs <手机号> <验证码>     # 直接带码登录（发码 + 登录一步到位）
 *   node login-autoclaw.mjs <手机号> --send-only  # 只发码
 *
 * ## 为什么能在手机上直接做
 *
 * 上游的 AutoClaw 登录是**纯 HTTP 短信验证码**（不是网页 OAuth）：
 *   ① POST /userapi/v1/agent-send-code  { phone, device_id, source_id }
 *   ② POST /userapi/v1/agent-login      { phone, code, device_id, source_id }
 * 两步都只要 appId/appKey 签名（md5(`${appId}&${ts}&${appKey}`）+ X-Auth-* 三头），
 * 不依赖浏览器、不依赖桌面端 ⇒ 手机上用本脚本即可完成登录。
 *
 * ## 产物
 *
 * 凭据写进 `/root/.dsh/.credentials.yaml`：
 *   refs.AUTOCLAW_ACCOUNT_<8位大写> = { access_token, refresh_token, expires_at, device_id, nickname }
 * 面板 identityOfRef 认 `AUTOCLAW_ACCOUNT_*` 前缀 ⇒ 自动认领。
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 凭据文件路径：`DSH_HOME` 优先（缺省 ~/.dsh），不写死 /root/.dsh。 */
const CREDS_PATH = join(String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh'), '.credentials.yaml')
const APP_ID = '100003'
const APP_KEY = '38d2391985e2369a5fb8227d8e6cd5e5'
const SOURCE_ID = 'autoclaw'
const API_BASE = 'https://autoglm-acceleration-api.zhipuai.cn'
const SEND_CODE_PATH = '/userapi/v1/agent-send-code'
const LOGIN_PATH = '/userapi/v1/agent-login'
const PHONE_RE = /^1[3-9]\d{9}$/

const phone = String(process.argv[2] ?? '').trim()
const code = String(process.argv[3] ?? '').trim()
const sendOnly = process.argv.includes('--send-only')

if (!PHONE_RE.test(phone)) {
  console.error('用法：node login-autoclaw.mjs <11位手机号> [验证码] [--send-only]')
  process.exit(1)
}

const deviceId = randomUUID()

function sign(ts) {
  return spawnSync('python3', ['-c', 'import hashlib,sys;print(hashlib.md5(sys.argv[1].encode()).hexdigest())', `${APP_ID}&${ts}&${APP_KEY}`], { encoding: 'utf8' }).stdout.trim()
}

function headers() {
  const ts = Math.floor(Date.now() / 1000).toString()
  return {
    'Content-Type': 'application/json',
    'X-Auth-Appid': APP_ID,
    'X-Auth-TimeStamp': ts,
    'X-Auth-Sign': sign(ts),
    'X-Lang': 'zh-CN',
    'X-Channel': 'official',
    'User-Agent': 'AutoClaw/2.1.0 (win)',
  }
}

async function sendCode() {
  const r = await fetch(`${API_BASE}${SEND_CODE_PATH}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ phone, device_id: deviceId, source_id: SOURCE_ID }),
    signal: AbortSignal.timeout(20000),
  })
  const t = await r.text()
  console.log(`[发码] HTTP ${r.status} ${t.slice(0, 200)}`)
  return r.ok && t.includes('"code":0')
}

async function loginWithCode(numCode) {
  const r = await fetch(`${API_BASE}${LOGIN_PATH}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ phone, code: numCode, device_id: deviceId, source_id: SOURCE_ID }),
    signal: AbortSignal.timeout(20000),
  })
  const t = await r.text()
  let data = null
  try { data = JSON.parse(t) } catch { /* 非 JSON */ }
  if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${t.slice(0, 200)}` }
  const d = data?.data
  if (!d?.access_token) return { ok: false, error: `登录失败：${t.slice(0, 200)}` }
  return { ok: true, data: d }
}

function writeCredential(ref, cred) {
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
  const r = spawnSync('python3', ['-c', py, CREDS_PATH, ref, JSON.stringify(cred)], { encoding: 'utf8', timeout: 10000 })
  return String(r.stdout ?? '').trim() === 'OK'
}

/** 脱敏手机号：11 位显示成 `前3位****后4位`（上游 autoclawDisplayNickname 同款）。 */
function maskPhone(phone) {
  const p = String(phone ?? '').trim()
  return /^1[3-9]\d{9}$/.test(p) ? `${p.slice(0, 3)}****${p.slice(7)}` : p
}

/** 从 access_token 的 JWT 里取 user_id（上游 login 响应里没有这个字段）。 */
function userIdOf(accessToken) {
  try {
    const part = accessToken.split('.')[1]
    const json = JSON.parse(Buffer.from(part, 'base64').toString('utf8'))
    return String(json.user_id ?? json.sub ?? '')
  } catch { return '' }
}

async function main() {
  console.log(`[1] 向 ${phone} 发验证码（device_id=${deviceId.slice(0, 8)}…）`)
  const sent = await sendCode()
  if (sendOnly) {
    console.log(sent
      ? '    已发码（--send-only），收到后带码再跑一次'
      : '    发码被限频（上游 630101），但登录端点不依赖本次发码 —— 带已有验证码直接跑即可')
    process.exit(0)
  }
  if (code === '') {
    if (!sent) console.log('    发码被限频（上游 630101），先等几分钟再试')
    else console.log('    请把收到的验证码作为第二个参数再跑一次：')
    console.log(`      node login-autoclaw.mjs ${phone} <验证码>`)
    process.exit(0)
  }
  // ⚠️ 发码失败**不阻断登录**：验证码已由用户收到时，登录端点照样能过
  //   （device_id 变了不影响验证码校验 —— 上游按手机号+验证码判）。
  if (!sent) console.log('    （本次发码被限频，继续用已收到的验证码登录）')
  console.log(`[2] 用验证码 ${code} 登录…`)
  const r = await loginWithCode(Number(code))
  if (!r.ok) {
    console.log(`    登录失败：${r.error}`)
    process.exit(1)
  }
  const d = r.data
  const uid = userIdOf(d.access_token)
  const keyPart = (uid !== '' ? uid : d.access_token).replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase() || 'NEWACC'
  const ref = `AUTOCLAW_ACCOUNT_${keyPart}`
  const expiresAt = typeof d.expires_at === 'number'
    ? (d.expires_at < 1e12 ? d.expires_at * 1000 : d.expires_at)
    : Date.now() + (typeof d.expires_in === 'number' ? d.expires_in * 1000 : 3600 * 1000)
  const ok = writeCredential(ref, {
    // ⚠️ 上游 login 响应的 token **带 `Bearer ` 前缀**（实测 `Bearer eyJhbGciOi...`）——
    //    不剥掉的话下游再拼一次就成了 `Bearer Bearer eyJ...` ⇒ 上游回 410000「用户未登录」。
    access_token: String(d.access_token).replace(/^Bearer\s+/i, '').trim(),
    ...(d.refresh_token ? { refresh_token: String(d.refresh_token).replace(/^Bearer\s+/i, '').trim() } : {}),
    expires_at: expiresAt,
    device_id: deviceId,
    // ⚠️ **写真名，不要自己拼** —— 上游展示口径是「脱敏手机号」
    //    （autoclawDisplayNickname：user_phone → user_name → 手机号脱敏）。
    //    自己拼 `autoclaw-<key>` 是乱码，面板显示的就是它。
    nickname: maskPhone(phone) || `用户${uid || keyPart.toLowerCase()}`,
  })
  console.log(ok
    ? `[3] 成功 → 凭据 ${ref}（user_id=${uid || '?'}，token 有效至 ${new Date(expiresAt).toLocaleString('zh-CN')}）\n    重启引擎后面板认领`
    : '[3] 写凭据失败')
  if (!ok) process.exit(1)
}

main().catch((e) => { console.error(e); process.exit(1) })
