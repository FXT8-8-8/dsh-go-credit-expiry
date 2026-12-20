/**
 * 统一后台保活（独立子进程，一个进程管两家：CodeArts + MiniMax）。
 *
 * 为什么要独立进程：宿主进程忙、窗口关掉或引擎被系统杀掉时，主进程里的定时器
 * （采集时触发的 refresh、适配器里的 refreshAccess）根本不会跑。
 * 两家 token 都是短命的——华为云 CodeArts 的 refresh_token、MiniMax 的
 * access token——到期前没续上就掉登录，只能重新扫码。
 *
 * 为什么不一家一个进程：每个 Node 进程光 V8 堆基线就要 30MB 左右，
 * 两家合一个进程只多几百 KB 的对象。手机内存本来就紧，能省一个是一个。
 *
 * 续期策略（提前量比主进程大，保证 token 不会真正过期）：
 *   - CodeArts：剩余不足 30 分钟就续（DPoP 签名，POST 华为云 STS）
 *   - MiniMax：剩余不足 30 分钟就续（OAuth refresh_token 换 access_token）
 *
 * 与主进程并发写同一个 refresh_token 会互相打死（上游轮换），所以：
 *   1. 单实例锁：插件重载不会拉起第二个 keeper
 *   2. 写回前重读文件：别人刚续过就跳过，不覆盖成更旧的 token
 *
 * 用法：ELECTRON_RUN_AS_NODE=1 <node> keeper-all-main.js <model-pool目录> [intervalMs] [--once] [--force] [--dry-run]
 *
 * @module dsh-connect-model-gateway/core/keeper-all-main
 */

import { readFile, writeFile, rename, open, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes, createPrivateKey, createSign } from 'node:crypto'
import { homedir } from 'node:os'

// ── 参数 ────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2)
const flags = new Set(args.filter((a) => a.startsWith('--')))
const positional = args.filter((a) => !a.startsWith('--'))
const stateDir = positional[0] ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-pool')
const intervalMs = Number(positional[1] ?? 10 * 60_000) || 10 * 60_000
const once = flags.has('--once')
const force = flags.has('--force')
const dryRun = flags.has('--dry-run')
/** `--only=minimax` 只跑某一家，方便单独验证（默认全跑）。 */
const onlyArg = args.find((a) => a.startsWith('--only='))
const only = onlyArg === undefined ? '' : onlyArg.slice('--only='.length)

const CODEARTS_PATH = join(stateDir, 'codearts.json')
const LOCK_PATH = join(stateDir, '.keeper.lock')
const LOG_PATH = join(stateDir, '.keeper.log')

/** CodeArts 剩余不足 30 分钟就续。 */
const CODEARTS_LEAD_MS = 30 * 60_000
/** 日志保留行数。 */
const LOG_MAX_LINES = 200

// ── CodeArts（华为云）DPoP ──────────────────────────────────────────────────
const CODEARTS_CLIENT_ID = 'codearts-agent'
const STS = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
const P256_ORDER = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551')
const P256_HALF = P256_ORDER >> 1n

function b64u(buf) {
  return Buffer.from(buf).toString('base64url')
}

function dpop(jwk, htu) {
  const key = createPrivateKey({ key: jwk, format: 'jwk' })
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } }
  const payload = { htm: 'POST', htu, iat: Math.floor(Date.now() / 1000), jti: randomBytes(16).toString('hex') }
  const input = `${b64u(Buffer.from(JSON.stringify(header)))}.${b64u(Buffer.from(JSON.stringify(payload)))}`
  const sig = createSign('SHA256').update(input).sign({ key, dsaEncoding: 'ieee-p1363' })
  let s = sig.subarray(32, 64)
  let big = BigInt(`0x${s.toString('hex')}`)
  if (big > P256_HALF) {
    big = P256_ORDER - big
    s = Buffer.from(big.toString(16).padStart(64, '0'), 'hex')
  }
  return `${input}.${b64u(Buffer.concat([sig.subarray(0, 32), s]))}`
}

/** 续期一个 CodeArts 账号；失败返回 undefined。 */
async function refreshCodeArts(credential) {
  if (typeof credential.refreshToken !== 'string' || credential.refreshToken === '') return undefined
  if (credential.dpopPrivateKey === undefined) return undefined
  const body = new URLSearchParams({
    client_id: credential.clientId ?? CODEARTS_CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: credential.refreshToken,
  }).toString()
  const response = await fetch(STS, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      DPoP: dpop(credential.dpopPrivateKey, STS),
      'plugin-name': 'snap_AIIDE',
      'plugin-version': '5.2.0',
    },
    body,
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined)
  if (response === undefined || !response.ok) return undefined
  const json = await response.json().catch(() => undefined)
  if (json === undefined) return undefined
  const credentials = json.credentials ?? {}
  const token = credentials.security_token ?? credentials.SecurityToken ?? ''
  if (token === '') return undefined
  return {
    ...credential,
    token,
    securityToken: token,
    accessKeyId: credentials.access_key_id ?? credentials.AccessKeyID ?? credential.accessKeyId,
    secretAccessKey: credentials.secret_access_key ?? credentials.SecretAccessKey ?? credential.secretAccessKey,
    expiration: credentials.expiration ?? credentials.Expiration ?? credential.expiration,
    refreshToken: json.refresh_token ?? json.RefreshToken ?? credential.refreshToken,
  }
}

// ── 账号级凭据池（credentials.yaml）─────────────────────────────────────────
/**
 * 华为云 / minimax 这类账号的凭据不在 model-pool/*.json，而在
 * `~/.dsh/.credentials.yaml` 的 `refs.<KEY>` 里，值是一行 YAML 单引号字符串
 * 包着的 JSON。这个文件是唯一事实源：写回它，渠道池和网关下次读到的就是新值。
 *
 * 只做「按行替换」，不重新序列化整个 YAML——文件里有用户的其他 key，
 * 整体 dump 会改变格式。单引号字符串内的 `'` 按 YAML 规则转义成 `''`。
 */
const CREDENTIALS_PATH = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.credentials.yaml')
  : join(homedir(), '.dsh', '.credentials.yaml')

function yamlSingleQuote(value) {
  return `'${value.replace(/'/g, "''")}'`
}

/** 读某个 ref 的 JSON 对象；不存在或解析失败返回 undefined。 */
async function readCredentialRef(text, key) {
  const match = new RegExp(`^[ \\t]*${key}:[ \\t]*(['"])([\\s\\S]*?)\\1[ \\t]*$`, 'm').exec(text)
  if (match === null) return undefined
  const raw = match[1] === "'" ? match[2].replace(/''/g, "'") : match[2]
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 列出 refs 下所有账号级凭据的 key（形如 CODEARTS_ACCOUNT_XXXX）。 */
async function listAccountRefs(prefix) {
  const text = await readFile(CREDENTIALS_PATH, 'utf8').catch(() => '')
  if (text === '') return []
  const keys = []
  const re = new RegExp(`^[ \\t]*(${prefix}_ACCOUNT_[A-Za-z0-9_]+):[ \\t]*['"]`, 'gm')
  let match
  while ((match = re.exec(text)) !== null) keys.push(match[1])
  return keys
}

/** 把某个 ref 的值替换成新的 JSON；其它行原样保留。 */
async function writeCredentialRef(key, value) {
  const text = await readFile(CREDENTIALS_PATH, 'utf8')
  const line = `  ${key}: ${yamlSingleQuote(JSON.stringify(value))}`
  const re = new RegExp(`^[ \\t]*${key}:[ \\t]*['"][\\s\\S]*?['"][ \\t]*$`, 'm')
  if (!re.test(text)) return false
  const next = text.replace(re, line)
  const tmp = `${CREDENTIALS_PATH}.tmp-keeper`
  await writeFile(tmp, next, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, CREDENTIALS_PATH)
  return true
}

/**
 * 华为云账号：凭据池里的 `expires_at` 是 ISO 时间。
 * 到期前 30 分钟用 refresh_token + DPoP 换新的一整套（AK/SK/security_token）。
 */
async function tickCodeArtsCredentials() {
  const keys = await listAccountRefs('CODEARTS')
  if (keys.length === 0) return false
  const text = await readFile(CREDENTIALS_PATH, 'utf8').catch(() => '')
  let changed = false
  for (const key of keys) {
    const credential = await readCredentialRef(text, key)
    if (credential === undefined) continue
    const expiration = Date.parse(String(credential.expires_at ?? credential.expiresAt ?? ''))
    if (!force && !Number.isNaN(expiration) && expiration - Date.now() > CODEARTS_LEAD_MS) {
      if (dryRun) await log(`codearts/${key}: 剩余 ${Math.round((expiration - Date.now()) / 60_000)} 分钟，无需续期`)
      continue
    }
    if (dryRun) {
      await log(`codearts/${key}: 将续期（dry-run 未执行）`)
      continue
    }
    const next = await refreshCodeArts({
      refreshToken: credential.refresh_token ?? credential.refreshToken,
      clientId: credential.client_id ?? credential.clientId,
      dpopPrivateKey: credential.dpop_private_key_jwk ?? credential.dpopPrivateKey,
    })
    if (next === undefined) {
      await log(`codearts/${key}: 续期失败（refresh_token 失效或上游异常）`)
      continue
    }
    // 写回凭据池：字段名沿用文件的 snake_case
    const merged = {
      ...credential,
      access_key_id: next.accessKeyId,
      secret_access_key: next.secretAccessKey,
      security_token: next.securityToken,
      expires_at: next.expiration,
      refresh_token: next.refreshToken,
    }
    try {
      if (await writeCredentialRef(key, merged)) {
        changed = true
        await log(`codearts/${key}: 续期成功，新到期 ${next.expiration}`)
      } else {
        await log(`codearts/${key}: 续期成功但凭据池里找不到该 key，未写回`)
      }
    } catch (error) {
      await log(`codearts/${key}: 写回失败 ${String(error?.message ?? error).slice(0, 80)}`)
    }
  }
  return changed
}

// ── MiniMax OAuth ─────────────────────────────────────────────────────────
/**
 * MiniMax（MiniMax Code）的 OAuth 续期。
 *
 * 端点与参数照抄 channel-pack 的 `minimax-oauth` 实现：
 *   POST https://account.minimax.cn/oauth2/token
 *   grant_type=refresh_token / client_id=mcode-public
 *   scope=agent.default / audience=agent-backend
 *
 * 与另外两家的差异：`expires_at` 是**毫秒时间戳**（不是 ISO 字符串），
 * 凭据里还带 `previous_refresh_tokens`——上游会记录用过的 refresh_token 防重放，
 * 所以续期后要把旧值追加进去，不能直接覆盖丢失。
 */
const MINIMAX_TOKEN_URL = 'https://account.minimax.cn/oauth2/token'
const MINIMAX_CLIENT_ID = 'mcode-public'
const MINIMAX_AUDIENCE = 'agent-backend'
const MINIMAX_SCOPE = 'agent.default'
/** 提前 30 分钟续。 */
const MINIMAX_LEAD_MS = 30 * 60_000

async function refreshMinimax(refreshToken) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: MINIMAX_CLIENT_ID,
    scope: MINIMAX_SCOPE,
    audience: MINIMAX_AUDIENCE,
  }).toString()
  let response
  try {
    response = await fetch(MINIMAX_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(20_000),
    })
  } catch (error) {
    return { ok: false, dead: false, reason: `网络异常 ${String(error?.message ?? error).slice(0, 80)}` }
  }
  const text = await response.text().catch(() => '')
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  if (!response.ok || typeof json?.access_token !== 'string') {
    const desc = String(json?.error_description ?? json?.error ?? json?.message ?? text.slice(0, 80))
    const dead = /invalid_grant|expired|revoked|重新登录/i.test(desc)
    return { ok: false, dead, reason: `http ${response.status} ${desc}` }
  }
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600
  return {
    ok: true,
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
    tokenType: typeof json.token_type === 'string' ? json.token_type : 'Bearer',
    expiresAtMs: Date.now() + expiresIn * 1000,
  }
}

/**
 * MiniMax 账号：凭据池里的 `expires_at` 是毫秒时间戳。
 * 到期前 30 分钟用 refresh_token 换新的 access_token。
 */
async function tickMinimaxCredentials() {
  const keys = await listAccountRefs('MINIMAX')
  if (keys.length === 0) return false
  const text = await readFile(CREDENTIALS_PATH, 'utf8').catch(() => '')
  let changed = false
  for (const key of keys) {
    const credential = await readCredentialRef(text, key)
    if (credential === undefined) continue
    const refreshToken = typeof credential.refresh_token === 'string' ? credential.refresh_token : ''
    if (refreshToken === '') {
      await log(`minimax/${key}: 没有 refresh_token，跳过（需重新登录）`)
      continue
    }
    const expiresAtMs = Number(credential.expires_at) || 0
    if (!force && expiresAtMs - Date.now() > MINIMAX_LEAD_MS) {
      if (dryRun) await log(`minimax/${key}: 剩余 ${Math.round((expiresAtMs - Date.now()) / 60_000)} 分钟，无需续期`)
      continue
    }
    if (dryRun) {
      await log(`minimax/${key}: 将续期（dry-run 未执行）`)
      continue
    }
    const got = await refreshMinimax(refreshToken)
    if (!got.ok) {
      await log(`minimax/${key}: 续期失败 ${got.dead ? '[登录已失效，需重新登录]' : '[可重试]'} ${got.reason}`)
      continue
    }
    // 写回前重读，避免覆盖别人刚续的值
    let freshText
    try {
      freshText = await readFile(CREDENTIALS_PATH, 'utf8')
    } catch {
      freshText = text
    }
    const latest = await readCredentialRef(freshText, key)
    const merged = { ...(latest ?? credential) }
    merged.access_token = got.accessToken
    if (got.tokenType !== undefined) merged.token_type = got.tokenType
    merged.expires_at = got.expiresAtMs
    // 上游会记录用过的 refresh_token 防重放：旧值追进历史，别丢
    const history = Array.isArray(merged.previous_refresh_tokens) ? [...merged.previous_refresh_tokens] : []
    if (got.refreshToken !== undefined) {
      if (refreshToken !== got.refreshToken && !history.includes(refreshToken)) history.push(refreshToken)
      merged.refresh_token = got.refreshToken
    }
    if (history.length > 0) merged.previous_refresh_tokens = history.slice(-10)
    try {
      if (await writeCredentialRef(key, merged)) {
        changed = true
        await log(`minimax/${key}: 续期成功，新到期 ${new Date(got.expiresAtMs).toISOString()}`)
      } else {
        await log(`minimax/${key}: 续期成功但凭据池里找不到该 key，未写回`)
      }
    } catch (error) {
      await log(`minimax/${key}: 写回失败 ${String(error?.message ?? error).slice(0, 80)}`)
    }
  }
  return changed
}

// ── 通用 ────────────────────────────────────────────────────────────────────
async function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    const current = await readFile(LOG_PATH, 'utf8').catch(() => '')
    const combined = `${current}${line}`
    const lines = combined.split('\n')
    const kept = lines.length > LOG_MAX_LINES ? lines.slice(-LOG_MAX_LINES).join('\n') : combined
    await writeFile(LOG_PATH, kept, 'utf8')
  } catch {
    // 日志失败不影响续期
  }
}

async function readDoc(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function writeDoc(path, doc) {
  const tmp = `${path}.tmp-keeper`
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, path)
}

/**
 * 本进程是否持有锁。只有真的拿到锁的进程才能在退出时删锁——
 * 否则一个「启动即被锁挡住」的进程，退出钩子会把别人正在用的锁删掉
 * （2026-12-05 实测：两个 keeper 互删锁，结果谁都没锁）。
 */
let ownsLock = false

/** 单实例锁：插件重载后不会拉起第二个 keeper 并发轮换 refresh_token。 */
async function acquireLock() {
  const takeOver = async () => {
    const handle = await open(LOCK_PATH, 'w')
    await handle.write(`${process.pid} ${Date.now()}\n`)
    await handle.close()
    // 二次校验：`open(..., 'wx')` 成功后到写入之间有窗口，
    // 两个进程同毫秒启动时可能都以为自己拿到了。写完再读回来确认。
    await new Promise((resolve) => setTimeout(resolve, 60))
    const check = await readFile(LOCK_PATH, 'utf8').catch(() => '')
    if (Number(String(check).trim().split(/\s+/)[0]) !== process.pid) return false
    ownsLock = true
    return true
  }

  try {
    const handle = await open(LOCK_PATH, 'wx')
    await handle.write(`${process.pid} ${Date.now()}\n`)
    await handle.close()
    await new Promise((resolve) => setTimeout(resolve, 60))
    const check = await readFile(LOCK_PATH, 'utf8').catch(() => '')
    if (Number(String(check).trim().split(/\s+/)[0]) !== process.pid) return false
    ownsLock = true
    return true
  } catch {
    // 锁已存在：先看记录的 pid 是否还活着（引擎重启后旧锁会残留，
    // 只靠 mtime 判断会让新 keeper 白等 5 分钟）。
    try {
      const content = await readFile(LOCK_PATH, 'utf8')
      const pid = Number(String(content).trim().split(/\s+/)[0])
      let alive = false
      if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0)
          alive = true
        } catch {
          alive = false
        }
      }
      if (!alive) return await takeOver()
      return false
    } catch {
      // 读不到锁内容：退回按时间判断
      try {
        const info = await stat(LOCK_PATH)
        if (Date.now() - info.mtimeMs > 5 * 60_000) return await takeOver()
      } catch {
        // 锁刚被删，下一轮
      }
    }
    return false
  }
}

// ── 两家的续期任务 ──────────────────────────────────────────────────────────
async function tickCodeArts() {
  let doc
  try {
    doc = await readDoc(CODEARTS_PATH)
  } catch {
    return
  }
  const accounts = Array.isArray(doc.accounts) ? doc.accounts : []
  let changed = false
  for (const entry of accounts) {
    const credential = entry?.credential
    const label = String(entry?.label ?? entry?.id ?? '?')
    if (credential === null || typeof credential !== 'object') continue
    const expiration = Date.parse(String(credential.expiration ?? '').replace(' ', 'T'))
    if (!force && !Number.isNaN(expiration) && expiration - Date.now() > CODEARTS_LEAD_MS) {
      if (dryRun) await log(`codearts/${label}: 剩余 ${Math.round((expiration - Date.now()) / 60_000)} 分钟，无需续期`)
      continue
    }
    if (dryRun) {
      await log(`codearts/${label}: 将续期（dry-run 未执行）`)
      continue
    }
    const next = await refreshCodeArts(credential)
    if (next === undefined) {
      await log(`codearts/${label}: 续期失败（refresh_token 失效或上游异常）`)
      continue
    }
    // 写回前重读，避免覆盖主进程刚写的新数据
    try {
      const fresh = await readDoc(CODEARTS_PATH)
      const target = (Array.isArray(fresh.accounts) ? fresh.accounts : [])
        .find((a) => String(a?.id ?? '') === String(entry?.id ?? ''))
      if (target !== undefined) {
        target.credential = next
        await writeDoc(CODEARTS_PATH, fresh)
        changed = true
        await log(`codearts/${label}: 续期成功`)
      }
    } catch (error) {
      await log(`codearts/${label}: 写回失败 ${String(error?.message ?? error).slice(0, 80)}`)
    }
  }
  return changed
}

async function tick() {
  const want = (name) => only === '' || only === name
  // 各家互不影响：一家抛错不能拖累另一家
  if (want('codearts')) {
    await tickCodeArts().catch((error) => log(`codearts(model-pool) 轮次异常 ${String(error?.message ?? error).slice(0, 80)}`))
    await tickCodeArtsCredentials().catch((error) => log(`codearts(凭据池) 轮次异常 ${String(error?.message ?? error).slice(0, 80)}`))
  }
  if (want('minimax')) {
    await tickMinimaxCredentials().catch((error) => log(`minimax 轮次异常 ${String(error?.message ?? error).slice(0, 80)}`))
  }
}

async function main() {
  if (!(await acquireLock())) {
    await log('已有 keeper 实例在运行，本进程退出')
    return
  }
  const cleanup = () => {
    // 只删自己的锁：被锁挡住的进程退出时不能顺手删掉持有者的锁
    if (!ownsLock) return
    unlink(LOCK_PATH).catch(() => {})
  }
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(0)
  })
  process.on('SIGINT', () => {
    cleanup()
    process.exit(0)
  })
  process.on('exit', cleanup)

  await log(`启动：${stateDir} 间隔 ${Math.round(intervalMs / 60_000)} 分钟${force ? ' [force]' : ''}${dryRun ? ' [dry-run]' : ''}`)
  await tick()
  if (once) {
    cleanup()
    return
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  // 不能 unref：keeper 是独立进程，没有 HTTP 服务或其它活跃 handle，
  // unref 后事件循环空了进程会立刻退出（2026-12-05 重启后实测踩过）。
}

void main()
