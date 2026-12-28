/**
 * 商汤 Raccoon（小浣熊）每日积分本地直连签到。
 *
 * 上游实测流程（2026-12-23，xiaohuanxiong.com 网页版同款接口）：
 *   1. 状态预检（免验证码）：
 *      GET /api/web/office/v3/setting_info
 *      → data.daily_point_claim = { enabled: true, status: 'claimable' | 'claimed', points: 300 }
 *   2. 准备领取凭证：
 *      POST /api/web/points/v2/daily-claim/prepare  body: {}
 *      → data.claim_token（仅准备不加分，幂等）
 *   3. 正式领取（强制阿里云验证码）：
 *      POST /api/web/points/v2/daily-claim
 *      body: { claim_token, captcha_param }
 *      → data.status === 'claimed' 且 granted_points 到账。
 *
 * 关于验证码（实测结论）：
 *   - SceneId = 1pkmy0x3（阿里云验证码 2.0），prefix = hk1r5l。
 *   - 无感验证必败（F001 / 无 securityToken 的降级参数），必须过「直滑滑块」
 *     （拖到最右边，非拼图缺口）。拖完后产出的 captcha_param 带加密 `data` 字段。
 *   - 无感被拒后**不能手动调 inst.show()**（会与 SDK 状态机打架导致滑块不弹或
 *     参数失效），只需在 captchaVerifyCallback 里返回 { captchaResult: false, bizResult: false }，
 *     SDK 会自己弹出交互滑块。
 *   - 使用裸 Chromium（`--headless=new` 即可）+ 原生 CDP WebSocket 驱动，
 *     不经 Playwright 协议，产出更稳定。
 *   - 同一浏览器批量处理多个账号（顺序串行），用完杀掉进程组并清理临时 profile。
 *
 * 防封与限流纪律：
 *   - 所有非推理接口请求全局节流：最小间隔 4.5s + 0~1.5s 随机抖动，429 时冷却 15 分钟不再重试。
 *   - 状态预检结果缓存 20 分钟，自动签到看门狗每 10 分钟巡一次时不会反复打上游。
 *   - 每账号稳定的 device_id（由 user_id / sid 派生的 UUID，不暴露本机硬件指纹），
 *     请求头带齐官方 X-Client-Platform / X-Client-Version / X-Client-Device-ID / User-Agent。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'
export const RACCOON_CLIENT_PLATFORM = 'desktop-windows'
export const RACCOON_CLIENT_VERSION = '1.1.3'
export const RACCOON_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Raccoon-Platform=desktop-windows Raccoon-Version=1.1.3'
/**
 * 浏览器侧 UA：必须是「干净的 Windows Chrome」，**不能带 Raccoon-Platform 后缀**。
 * 那个后缀是官方客户端标识，套到网页里等于告诉阿里云"我是商汤桌面客户端"，
 * 但实际跑的是网页版验证码 SDK，形态对不上，验证码直接不弹。
 * 接口请求头继续用 RACCOON_USER_AGENT，两者各管一边，本来就不该强行一致。
 */
export const RACCOON_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ALIYUN_SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'
const SCENE_ID = '1pkmy0x3'
const CAPTCHA_PREFIX = 'hk1r5l'

/** 非推理接口全局最小间隔，防 429。 */
const API_MIN_GAP_MS = 4500
/**
 * 每个账号每天最多尝试几次滑块。旧实现 6 次，同一 device_id 连打 6 次
 * 会让阿里云风险分叠加、越试越黑；改成 2 次 + 失败换设备盐。
 */
const RACCOON_MAX_ATTEMPTS = 2
let lastApiAt = 0
/** 429 冷却截止时间（全局，风控期间不再撞）。 */
let rateLimitUntil = 0
/** 每账号状态预检缓存：accountKey -> { at, status } */
const statusCache = new Map()
const STATUS_CACHE_TTL_MS = 20 * 60 * 1000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const DEBUG = process.env.RACCOON_CHECKIN_DEBUG === '1'
const dbg = (...args) => { if (DEBUG) console.log('[raccoon-checkin]', ...args) }

/** 每账号稳定的伪设备 UUID（不随时间/重启变化）。 */
export function raccoonDeviceId(credential) {
  if (typeof credential?.device_id === 'string' && credential.device_id.trim() !== '') return credential.device_id.trim()
  const seed = String(credential?.user_id || credential?.phone || credential?.access_token?.slice(-32) || 'default')
  const h = createHash('sha256').update(`raccoon-device-v2:${seed}:${deviceSalt}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * 设备盐：v1 用 user_id 固定派生，同一个号永远是同一台"可疑设备"，
 * 失败次数越多风控分越高、越拖越黑。v2 改为进程内随机盐，
 * 连续失败 2 次即换新设备（相当于换台电脑再试）。
 */
let deviceSalt = randomSalt()
function randomSalt() {
  return createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12)
}
/** 轮换设备盐：本进程内后续签到用新 device_id。 */
export function rotateRaccoonDevice() {
  deviceSalt = randomSalt()
}

function apiHeaders(credential, json = false) {
  const h = {
    Accept: 'application/json',
    Authorization: `Bearer ${credential.access_token}`,
    'X-Org-Code': credential.office_identity ?? '',
    'X-Raccoon-Language': 'zh',
    'X-Client-Platform': RACCOON_CLIENT_PLATFORM,
    'X-Client-Version': RACCOON_CLIENT_VERSION,
    'X-Client-Device-ID': raccoonDeviceId(credential),
    'User-Agent': RACCOON_USER_AGENT,
  }
  if (json) h['Content-Type'] = 'application/json'
  return h
}

/** 全局节流 + 限流熔断的非推理接口请求。 */
async function throttledApi(path, method = 'GET', credential, body) {
  if (Date.now() < rateLimitUntil) {
    const mins = Math.ceil((rateLimitUntil - Date.now()) / 60000)
    return { ok: false, code: -429, rateLimited: true, message: `商汤接口限流冷却中（约 ${mins} 分钟后恢复）` }
  }
  const waitMs = lastApiAt + API_MIN_GAP_MS + Math.floor(Math.random() * 1500) - Date.now()
  if (waitMs > 0) await sleep(waitMs)
  lastApiAt = Date.now()
  try {
    const res = await fetch(`${RACCOON_API_BASE}${path}`, {
      method,
      headers: apiHeaders(credential ?? {}, method === 'POST'),
      ...(method !== 'GET' && method !== 'HEAD' && body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    let parsed = {}
    try { parsed = JSON.parse(text) } catch { parsed = { message: text.slice(0, 120) } }
    if (res.status === 429) {
      rateLimitUntil = Date.now() + 15 * 60 * 1000
      return { ok: false, code: 429, status: 429, rateLimited: true, message: '上游限流（429），进入 15 分钟冷却' }
    }
    return { ok: res.ok && parsed.code === 0, status: res.status, code: Number(parsed.code ?? -1), data: parsed.data, message: String(parsed.details || parsed.message || '') }
  } catch (error) {
    return { ok: false, code: -1, message: String(error?.message ?? error).slice(0, 80) }
  }
}

/**
 * 查账号每日积分状态（只读，带 20 分钟缓存）。
 * 返回 { active, todayCheckedIn, claimable, points, message? }
 */
export async function fetchRaccoonDailyStatus(credential, cacheKey = '', force = false) {
  const key = cacheKey || String(credential?.user_id || '') || String(credential?.access_token || '').slice(-24)
  const hit = statusCache.get(key)
  if (!force && hit && Date.now() - hit.at < STATUS_CACHE_TTL_MS) return hit.status

  const res = await throttledApi('/api/web/office/v3/setting_info', 'GET', credential)
  if (!res.ok) return { active: true, todayCheckedIn: false, claimable: false, points: 300, error: res.message, rateLimited: res.rateLimited === true }

  const dpc = res.data?.daily_point_claim
  let status
  if (dpc && dpc.enabled === true) {
    const claimed = dpc.status === 'claimed'
    status = { active: true, todayCheckedIn: claimed, claimable: dpc.status === 'claimable', points: Number(dpc.points) || 300 }
  } else if (dpc && dpc.enabled !== true) {
    status = { active: false, todayCheckedIn: false, claimable: false, points: 0 }
  } else {
    status = { active: true, todayCheckedIn: false, claimable: false, points: 300 }
  }
  statusCache.set(key, { at: Date.now(), status })
  return status
}

function invalidateStatus(credential) {
  const k1 = String(credential?.user_id || '') || String(credential?.access_token || '').slice(-24)
  statusCache.delete(k1)
}

// ── 裸 Chromium + CDP ────────────────────────────────────────────────

function findChrome() {
  const envPath = process.env.RACCOON_CHROME_PATH
  if (envPath && existsSync(envPath)) return envPath
  const cacheRoot = '/root/.cache/ms-playwright'
  try {
    if (existsSync(cacheRoot)) {
      const dirs = readdirSync(cacheRoot)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort()
        .reverse()
      for (const d of dirs) {
        for (const sub of ['chrome-linux-arm64/chrome', 'chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const p = join(cacheRoot, d, sub)
          if (existsSync(p)) return p
        }
      }
    }
  } catch { /* ignore */ }
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/opt/google/chrome/chrome']) {
    if (existsSync(p)) return p
  }
  return null
}

async function pickPort() {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.seq = 1
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params)
      }
    })
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10_000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new Cdp(ws)) }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')) }, { once: true })
    })
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.seq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP ${method} 超时`)) }
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) }
    })
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }

  close() { try { this.ws.close() } catch { /* ignore */ } }
}

const CHECKIN_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>rac</title></head><body style="margin:0;font-family:sans-serif">
<button id="rac-btn" style="position:fixed;top:20px;left:20px;padding:16px 32px;font-size:18px;background:#8E6BF2;color:#fff;border:none;border-radius:8px">领取积分</button>
<div id="cap-el"></div>
</body></html>`

/**
 * 共享的 Chromium 会话，负责拖拽滑块并在页面内完成 prepare + claim。
 */
class RaccoonBrowserSession {
  constructor() {
    this.chrome = findChrome()
    this.child = null
    this.profile = ''
    this.port = 0
    this.bcdp = null
  }

  async start() {
    if (!this.chrome) throw new Error('未找到 Chromium 可执行文件（可设 RACCOON_CHROME_PATH）')
    this.port = await pickPort()
    this.profile = mkdtempSync(join(tmpdir(), 'rac-ck-'))
    this.child = spawn(this.chrome, [
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.profile}`,
      '--no-sandbox',
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-features=Translate',
      '--disable-blink-features=AutomationControlled',
      // UA 必须与打给商汤接口的 UA 完全一致，否则前端说无头 Linux、后端说 Windows 桌面，
      // 阿里云在滑块之前就按两套身份矛盾判高危。
      `--user-agent=${RACCOON_BROWSER_UA}`,
      '--force-device-scale-factor=1',
      // 强制软件渲染路径：本机 headless 下 GPU 进程会偶发崩溃（exit_code=11），
      // 导致 WebGL 上下文创建失败 → 页面里表现为"没有 WebGL"，比 SwiftShader 更像无头环境。
      '--disable-gpu',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--lang=zh-CN',
      '--window-size=1280,900',
      '--window-position=-32000,-32000',
      'about:blank',
    ], { stdio: 'ignore', detached: true })

    const deadline = Date.now() + 25_000
    let version = null
    while (Date.now() < deadline) {
      try {
        version = await (await fetch(`http://127.0.0.1:${this.port}/json/version`)).json()
        break
      } catch { await sleep(500) }
    }
    if (!version) throw new Error('Chromium 启动超时')
    this.bcdp = await Cdp.connect(version.webSocketDebuggerUrl)
  }

  async close() {
    try { this.bcdp?.close() } catch { /* ignore */ }
    if (this.child) {
      try { process.kill(-this.child.pid, 'SIGKILL') } catch { try { this.child.kill('SIGKILL') } catch { /* ignore */ } }
      this.child = null
    }
    if (this.profile) {
      try { rmSync(this.profile, { recursive: true, force: true }) } catch { /* ignore */ }
      this.profile = ''
    }
  }

  async createPage(credential, deviceId) {
    const { targetId } = await this.bcdp.send('Target.createTarget', { url: 'about:blank' })
    const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json()
    const target = list.find((t) => t.id === targetId)
    if (!target?.webSocketDebuggerUrl) throw new Error('无法创建浏览器页面')
    const cdp = await Cdp.connect(target.webSocketDebuggerUrl)

    // 只放行 xiaohuanxiong 域下的测试页与真实 API；其它静态资源照常。
    cdp.on('Fetch.requestPaused', (p) => {
      if (String(p.request?.url ?? '').startsWith(`${RACCOON_API_BASE}/__rac_checkin`)) {
        cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(CHECKIN_HTML).toString('base64'),
        }).catch(() => {})
      } else {
        cdp.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {})
      }
    })

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    if (DEBUG) {
      await cdp.send('Network.enable').catch(() => {})
      cdp.on('Network.responseReceived', (e) => {
        const u = e.response?.url || ''
        if (/captcha|aliyun|alicdn|xhx|xiaohuanxiong/i.test(u)) dbg('net', e.response.status, u.slice(0, 130))
      })
      cdp.on('Network.loadingFailed', (e) => { if (e.errorText && !/ERR_ABORTED/.test(e.errorText)) dbg('netfail', e.errorText) })
    }
    // screen 尺寸只走注入层 patch（Screen.prototype 覆盖）。CDP 的
    // Emulation.setDeviceMetricsOverride 会改动渲染视口，阿里云弹窗在这种
    // 视口下不渲染滑块（实测：stage 停在 callback、页面里 0 个 aliyun 节点）。
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${RACCOON_API_BASE}/__rac_checkin*` }] })
    const stealth = `
      (() => {
        const UA = ${JSON.stringify(RACCOON_BROWSER_UA)};
        const def = (o, k, v) => { try { Object.defineProperty(o, k, { get: () => v, configurable: true }) } catch (e) {} };
        def(navigator, 'webdriver', undefined);
        def(navigator, 'userAgent', UA);
        def(navigator, 'appVersion', UA.replace(/^Mozilla\//, ''));
        def(navigator, 'platform', 'Win32');
        def(navigator, 'vendor', 'Google Inc.');
        def(navigator, 'language', 'zh-CN');
        def(navigator, 'languages', ['zh-CN', 'zh', 'en']);
        def(navigator, 'plugins', [
          { name: 'PDF Viewer' }, { name: 'Chrome PDF Viewer' }, { name: 'Chromium PDF Viewer' },
          { name: 'Microsoft Edge PDF Viewer' }, { name: 'WebKit built-in PDF' },
        ]);
        def(navigator, 'hardwareConcurrency', 8);
        def(navigator, 'deviceMemory', 8);
        const brands = [
          { brand: 'Chromium', version: '131' },
          { brand: 'Google Chrome', version: '131' },
          { brand: 'Not_A Brand', version: '24' },
        ];
        const uad = {
          brands: brands, mobile: false, platform: 'Windows',
          getHighEntropyValues: () => Promise.resolve({
            architecture: 'x86', bitness: '64', mobile: false, model: '',
            platform: 'Windows', platformVersion: '15.0.0', uaFullVersion: '131.0.0.0',
            fullVersionList: brands, wow64: false,
          }),
          toJSON: function () { return { brands: this.brands, mobile: false, platform: 'Windows' }; },
        };
        try { Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => uad, configurable: true }) } catch (e) {}
        // 屏幕对齐 Windows 1080p
        const scr = [['width', 1920], ['height', 1080], ['availWidth', 1920],
          ['availHeight', 1040], ['colorDepth', 24], ['pixelDepth', 24]];
        for (const [k, v] of scr) def(Screen.prototype, k, v);
        window.chrome = window.chrome || { runtime: {}, loadTimes: () => {}, csi: () => {}, app: { isInstalled: false } };
        // WebGL1 + WebGL2 都伪装成 Windows 独显；只改 WebGL1 会被 WebGL2 查询拆穿
        const GL_RE = 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)';
        const patchGL = (Ctx) => {
          if (!Ctx) return;
          const orig = Ctx.prototype.getParameter;
          Ctx.prototype.getParameter = function (p) {
            if (p === 37445) return 'Google Inc. (NVIDIA)';
            if (p === 37446) return GL_RE;
            return orig.call(this, p);
          };
        };
        patchGL(window.WebGLRenderingContext);
        patchGL(window.WebGL2RenderingContext);
        window.AliyunCaptchaConfig = { region: 'cn', prefix: '${CAPTCHA_PREFIX}' };
      })();
    `
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: stealth })
    await cdp.send('Page.navigate', { url: `${RACCOON_API_BASE}/__rac_checkin` })
    await sleep(1200)

    await cdp.send('Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        if (typeof window.initAliyunCaptcha === 'function') return resolve('ok');
        const s = document.createElement('script');
        s.src = ${JSON.stringify(ALIYUN_SDK_URL)};
        s.onload = () => resolve('ok');
        s.onerror = () => resolve('err');
        document.head.appendChild(s);
        setTimeout(() => resolve('timeout'), 20000);
      })`,
      awaitPromise: true,
      returnByValue: true,
    })
    await sleep(1200)

    const tokenJson = JSON.stringify(credential.access_token)
    const deviceJson = JSON.stringify(deviceId)
    await cdp.send('Runtime.evaluate', {
      expression: `
        window.__racResult = null;
        window.__racStage = 'init';
        // 显式再设一次验证码域名前缀，不依赖 addScriptToEvaluateOnNewDocument 的注入
        // 是否生效（实测丢过一次，SDK 会拿 prefix=undefined 去拼域名：
        // https://undefined.captcha-open.aliyuncs.com → INIT_FAIL）
        window.AliyunCaptchaConfig = { region: 'cn', prefix: '${CAPTCHA_PREFIX}' };
        window.initAliyunCaptcha({
          SceneId: '${SCENE_ID}',
          mode: 'popup',
          element: '#cap-el',
          button: '#rac-btn',
          language: 'cn',
          slideStyle: { width: 320, height: 40 },
          captchaVerifyCallback: async (param) => {
            window.__racStage = 'callback';
            let pj = {};
            try { pj = JSON.parse(atob(param)); } catch { try { pj = JSON.parse(param); } catch {} }
            window.__racParamHead = String(param).slice(0, 400);
            window.__racPjKeys = Object.keys(pj);
            // 无感降级参数（没有 data 字段）：必须挂起（不返回），SDK 才会保持轮询并弹出
            // 交互滑块；若立刻 return false，SDK 状态机会被打断，滑块虽能拖但结果无效。
            if (!pj.data) return new Promise(() => {});

            const hdr = {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'Authorization': 'Bearer ' + ${tokenJson},
              'X-Raccoon-Language': 'zh',
              'X-Org-Code': '',
              'X-Client-Platform': '${RACCOON_CLIENT_PLATFORM}',
              'X-Client-Version': '${RACCOON_CLIENT_VERSION}',
              'X-Client-Device-ID': ${deviceJson},
            };
            try {
              window.__racStage = 'preparing';
              const pr = await fetch('/api/web/points/v2/daily-claim/prepare', { method: 'POST', headers: hdr, credentials: 'include', body: '{}' });
              const pd = await pr.json();
              if (pd.code !== 0) {
                window.__racResult = { ok: false, code: pd.code, status: pr.status, message: pd.details || pd.message || 'prepare failed' };
                return { captchaResult: true, bizResult: false };
              }
              window.__racStage = 'claiming';
              const cr = await fetch('/api/web/points/v2/daily-claim', {
                method: 'POST', headers: hdr, credentials: 'include',
                body: JSON.stringify({ claim_token: pd.data.claim_token, captcha_param: param }),
              });
              const cd = await cr.json();
              window.__racResult = { ok: cd.code === 0, httpStatus: cr.status, code: cd.code, data: cd.data, message: cd.details || cd.message || '' };
              return { captchaResult: cd.code === 0, bizResult: cd.code === 0 };
            } catch (e) {
              window.__racResult = { ok: false, code: -1, message: String(e) };
              return { captchaResult: false, bizResult: false };
            }
          },
          onBizResultCallback: () => {},
          getInstance: (inst) => { window.__racInst = inst; },
        });
        'inited'
      `,
      returnByValue: true,
    })
    await sleep(1500)
    return { targetId, cdp }
  }

  async closePage(page) {
    if (!page) return
    try { page.cdp.close() } catch { /* ignore */ }
    try { await this.bcdp.send('Target.closeTarget', { targetId: page.targetId }) } catch { /* ignore */ }
  }

  async clickButton(cdp) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify(document.getElementById('rac-btn')?.getBoundingClientRect() || null)`,
      returnByValue: true,
    })
    const rect = r.result?.value ? JSON.parse(r.result.value) : { x: 20, y: 20, width: 120, height: 50 }
    const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
    await sleep(80)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 })
  }

  async getResult(cdp) {
    const r = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__racResult)', returnByValue: true })
    return r.result?.value ? JSON.parse(r.result.value) : null
  }

  async findSlider(cdp) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.getElementById('aliyunCaptcha-sliding-slider');
        const track = document.getElementById('aliyunCaptcha-sliding-track') || (el && el.parentElement);
        if (!el || !track) return null;
        const a = el.getBoundingClientRect(), b = track.getBoundingClientRect();
        if (a.width === 0) return null;
        return JSON.stringify({ hx: a.x + a.width / 2, hy: a.y + a.height / 2, tx: b.x, tw: b.width });
      })()`,
      returnByValue: true,
    })
    return r.result?.value ? JSON.parse(r.result.value) : null
  }

  /**
   * 直滑滑块。阿里云 2.0 校验的不只是「有没有拖到最右」，还有总时长、速度曲线、
   * 采样间隔和抬手节奏。旧实现 55~85 步 × 14~28ms ≈ 1.5~2.7s 拖 320px，
   * 远慢于真人（0.4~0.8s），且步距均匀、Y 轴几乎不动，属于典型的"机械慢速拖拽"。
   */
  async dragSlider(cdp, s) {
    const sx = s.hx, sy = s.hy
    const dist = (s.tx + s.tw - sx) + 1 + Math.random() * 5
    // 先把鼠标移到滑块左外侧，再落点，模拟人手找位置
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx - 14 - Math.random() * 26, y: sy + 5 - Math.random() * 10 })
    await sleep(90 + Math.random() * 130)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + (Math.random() - 0.5) * 2, y: sy })
    await sleep(50 + Math.random() * 70)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 })
    await sleep(40 + Math.random() * 60)

    const duration = 420 + Math.random() * 420   // 420~840ms
    const power = 2.2 + Math.random() * 1.2      // easeOut 陡度：先快后慢
    const phase = Math.random() * Math.PI * 2
    const t0 = Date.now()
    let lastX = -1
    for (;;) {
      const el = Math.min(1, (Date.now() - t0) / duration)
      const ease = 1 - Math.pow(1 - el, power)
      const x = el >= 1 ? dist : dist * ease
      if (x - lastX >= 0.35 || el >= 1) {
        const yj = Math.sin(phase + el * Math.PI * 2.1) * 2.0 + (Math.random() - 0.5) * 1.1
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + x, y: sy + yj, button: 'left', buttons: 1 })
        lastX = x
      }
      if (el >= 1) break
      await sleep(6 + Math.random() * 9)
    }
    // 收手：微回弹 + 停顿，再松开
    if (Math.random() < 0.7) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + dist - (1 + Math.random() * 2), y: sy + (Math.random() - 0.5) * 1.6, button: 'left', buttons: 1 })
    }
    await sleep(50 + Math.random() * 80)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx + dist + (Math.random() - 0.5) * 2, y: sy, button: 'left', buttons: 0, clickCount: 1 })
  }

  /** 为单个 claimable 账号跑滑块 + 领取。 */
  async claimAccount(credential) {
    const deviceId = raccoonDeviceId(credential)
    // 本轮判失败就轮换设备盐：下一轮（下一次调用）用新 device_id，脱离被打黑的设备
    const finish = (r) => { if (r && r.kind === 'failed') rotateRaccoonDevice(); return r }
    let page = null
    try {
      page = await this.createPage(credential, deviceId)
      await this.clickButton(page.cdp)
      for (let attempt = 1; attempt <= RACCOON_MAX_ATTEMPTS; attempt++) {
        // 1000201 后旧验证码实例已失效：整页重建重新 initAliyunCaptcha 拿新 challenge，
        // 不再在同一个实例上原地连拖（连拖会被阿里云持续判风险）
        if (attempt > 1) {
          await this.closePage(page)
          page = null
          await sleep(2500 + Math.floor(Math.random() * 2500))
          page = await this.createPage(credential, deviceId)
          await this.clickButton(page.cdp)
        }
        // 点击后直接等滑块出现（同时留意有无感直过的结果）
        let slider = null
        for (let i = 0; i < 30; i++) {
          slider = await this.findSlider(page.cdp)
          if (slider) break
          const res = await this.getResult(page.cdp)
          if (res) return finish(mapClaimResponse(res))
          await sleep(300)
        }
        if (!slider) {
          if (DEBUG) dbg('no slider', attempt, JSON.stringify(await this.pageSnapshot(page.cdp)))
          continue
        }
        dbg('attempt', attempt, 'slider', JSON.stringify(slider))
        if (DEBUG) await this.diagnoseSlider(page.cdp)
        await this.dragSlider(page.cdp, slider)
        // 拖完后等领取结果；若本轮被拒且滑块还在，则重新找滑块再拖
        for (let i = 0; i < 60; i++) {
          await sleep(300)
          const res = await this.getResult(page.cdp)
          if (res) {
            dbg('attempt', attempt, 'result', JSON.stringify(res))
            if (res.code === 1000201 && attempt < RACCOON_MAX_ATTEMPTS) {
              // 跳出内层等待，由下一轮重建页面
              break
            }
            return finish(mapClaimResponse(res))
          }
        }
      }
      const last = await this.getResult(page.cdp)
      if (last) return finish(mapClaimResponse(last))
      return finish({ kind: 'failed', code: -1, message: `滑块验证超时（${RACCOON_MAX_ATTEMPTS} 次未通过）` })
    } catch (error) {
      return finish({ kind: 'failed', code: -1, message: String(error?.message ?? error).slice(0, 80) })
    } finally {
      await this.closePage(page)
    }
  }

  /** 滑块没出现时，快速看一眼页面到底到了哪一步（DEBUG 用）。 */
  async pageSnapshot(cdp) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(() => ({
        stage: window.__racStage || null,
        result: window.__racResult || null,
        paramHead: window.__racParamHead || null,
        aliyunConfig: window.AliyunCaptchaConfig ? JSON.stringify(window.AliyunCaptchaConfig) : null,
        pjKeys: window.__racPjKeys || null,
        iframes: [...document.querySelectorAll('iframe')].map(f => ({
          src: (f.src || '').slice(0, 90),
          disp: getComputedStyle(f).display,
          w: Math.round(f.getBoundingClientRect().width),
          h: Math.round(f.getBoundingClientRect().height),
        })),
        aliyunNodes: document.querySelectorAll('[id^="aliyunCaptcha"]').length,
        bodyText: (document.body?.innerText || '').slice(0, 160),
      }))()`,
      returnByValue: true,
    })
    return r.result?.value ?? null
  }

  /** 滑块被风控时打印 DOM / 内层 iframe 状态，辅助定位。 */
  async diagnoseSlider(cdp) {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const f = document.querySelector('iframe');
        let inner = null;
        try {
          const d = f?.contentDocument;
          inner = d ? {
            url: d.URL,
            text: d.body?.innerText?.slice(0, 300),
            slider: d.getElementById('aliyunCaptcha-sliding-slider')?.getBoundingClientRect().toJSON(),
            track: d.getElementById('aliyunCaptcha-sliding-track')?.getBoundingClientRect().toJSON(),
          } : null;
        } catch (e) { inner = { err: String(e) }; }
        return JSON.stringify({
          iframes: [...document.querySelectorAll('iframe')].map(x => ({
            src: x.src, display: getComputedStyle(x).display,
            rect: x.getBoundingClientRect().toJSON(),
          })),
          inner,
        });
      })()`,
      returnByValue: true,
    })
    dbg('diagnose', r.result?.value)
  }
}

function mapClaimResponse(res) {
  const d = res?.data ?? {}
  const code = Number(res?.code ?? -1)
  if (res?.ok === true && code === 0) {
    if (d.status === 'claimed' && Number.isFinite(Number(d.granted_points))) {
      return { kind: 'claimed', credit: Number(d.granted_points), message: '领取成功' }
    }
    if (d.status === 'claimed' || code === 0) return { kind: 'claimed', credit: 300, message: '领取成功' }
  }
  if (code === 1000204 || /已领取|already/i.test(res?.message || '')) {
    return { kind: 'already-claimed', message: '今天已领' }
  }
  if (code === 1000205 || /处理中/.test(res?.message || '')) {
    return { kind: 'already-claimed', message: '积分领取处理中' }
  }
  if (res?.status === 401 || res?.httpStatus === 401 || code === 200001) {
    return { kind: 'failed', code, message: '登录失效，需重新登录' }
  }
  if (res?.status === 429 || res?.httpStatus === 429 || code === 429) {
    rateLimitUntil = Date.now() + 15 * 60 * 1000
    return { kind: 'failed', code: 429, rateLimited: true, message: '上游限流（429）' }
  }
  if (code === 1000201) return { kind: 'failed', code, message: '滑块验证未通过，稍后重试' }
  return { kind: 'failed', code, message: String(res?.message || `领取失败 code=${code}`).slice(0, 40) }
}

/**
 * 批量签到入口（供 index.js 调用）。
 * entries: [{ accountId, credential }]（顺序串行）
 * onRecord(accountId, label) 回调写面板账号标签。
 */
export async function runRaccoonCheckinBatch(entries, onRecord) {
  const outcomes = []
  const todo = []

  // 1. 先查免费状态接口：已领的直接记已领，不开浏览器、不碰验证码。
  for (const item of entries) {
    const st = await fetchRaccoonDailyStatus(item.credential, item.accountId)
    if (st.rateLimited) {
      return { outcomes: todo.map((t) => ({ accountId: t.accountId, kind: 'failed', message: '上游限流，本轮中止' })).concat(outcomes), rateLimited: true }
    }
    if (st.active === false) {
      outcomes.push({ accountId: item.accountId, kind: 'already-claimed', message: '活动未开启' })
      onRecord?.(item.accountId, '未开启')
      continue
    }
    if (st.todayCheckedIn) {
      outcomes.push({ accountId: item.accountId, kind: 'already-claimed', message: '今天已领' })
      onRecord?.(item.accountId, '已领')
      continue
    }
    if (!st.claimable) {
      // 状态不明确时不盲目开浏览器，按预检失败处理，等下轮重试
      outcomes.push({ accountId: item.accountId, kind: 'failed', message: st.error || '领取状态查询失败' })
      onRecord?.(item.accountId, '失败')
      continue
    }
    todo.push(item)
  }

  if (todo.length === 0) {
    return { outcomes, rateLimited: false }
  }

  const session = new RaccoonBrowserSession()
  for (const item of todo) {
    // 每账号独立临时 profile / 独立浏览器会话，用完即关，
    // 避免同一 profile 连打多个账号触发阿里云风控连带失败
    const session = new RaccoonBrowserSession()
    let r
    try {
      await session.start()
      r = await session.claimAccount(item.credential)
    } catch (error) {
      r = { kind: 'failed', code: -1, message: String(error?.message ?? error).slice(0, 60) }
    } finally {
      await session.close()
    }
    outcomes.push({ accountId: item.accountId, ...r })
    if (r.kind === 'claimed') {
      invalidateStatus(item.credential)
      statusCache.set(item.accountId, { at: Date.now(), status: { active: true, todayCheckedIn: true, claimable: false, points: 300 } })
      onRecord?.(item.accountId, `+${r.credit}`)
    } else if (r.kind === 'already-claimed') {
      onRecord?.(item.accountId, '已领')
    } else {
      onRecord?.(item.accountId, '失败')
    }
    if (r.rateLimited) break
    // 号与号之间留间隔，模拟人工操作节奏
    await sleep(3000 + Math.floor(Math.random() * 3000))
  }
  return { outcomes, rateLimited: false }
}
