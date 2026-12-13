// 渠道聚合 postinstall：把宿主引擎的内部包软链进插件依赖。
//
// @deepseek-ai/* 与 @earendil-works/pi-ai 是引擎私有包，npm 上没有；
// 插件（含内建副本 vendor/）运行时需要它们。安装后自动定位引擎
// node_modules 并建软链，引擎不在位时静默跳过（运行期有降级）。
import { existsSync, mkdirSync, symlinkSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const NEED = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/schemastery',
  '@earendil-works/pi-ai',
  'zod',
  // MonkeyCode / 百智云 本地签到与余额（vendor/mk-bz/credits-bundle.mjs）里
  // opencode-proxy 建 dispatcher 要用 undici；引擎自带，npm 上装的是另一份。
  'undici',
]

function findEngineModules() {
  const candidates = []
  if (process.env.DSH_ENGINE_MODULES) candidates.push(process.env.DSH_ENGINE_MODULES)
  candidates.push('/opt/dsh/node_modules')
  candidates.push(join(homedir(), '.dsh', 'engine', 'node_modules'))
  try {
    const bin = execSync('command -v dsh', { encoding: 'utf8' }).trim()
    if (bin) {
      const real = execSync(`readlink -f ${bin}`, { encoding: 'utf8' }).trim()
      candidates.push(join(dirname(real), '..', 'node_modules'))
      candidates.push(join(dirname(real), '..', '..', 'node_modules'))
    }
  } catch { /* 没有 dsh 命令 */ }
  try {
    const pkgs = readdirSync(join(homedir(), '.dsh', 'profiles', 'web', 'node_modules'))
    if (pkgs.some((p) => p.startsWith('@deepseek-ai'))) {
      candidates.push(join(homedir(), '.dsh', 'profiles', 'web', 'node_modules'))
    }
  } catch { /* 无 profile */ }
  for (const c of candidates) {
    if (c && existsSync(join(c, '@deepseek-ai', 'cordis'))) return c
  }
  return null
}

const engine = findEngineModules()
if (!engine) {
  // ⚠️ 这里必须**显式**报出来，不能只 console.log 就静默退出：
  // 0.6.48 之前 lib/mkbz/pow.mjs 里残留两条未使用的 `@deepseek-ai/dsh-credentials`
  // import（bundle 打包带进来的死代码），软链没跑成时 `import lib/index.js` 直接
  // `Cannot find package` —— 表现是插件装上了但面板/状态条完全不出现，且没有任何
  // 日志线索（apply 根本没执行到）。死 import 已删，核心链路不再依赖软链；
  // 但仍要让装的人知道推理侧会降级。
  console.warn('[channel-hub] 未找到引擎 node_modules：跳过依赖软链。')
  console.warn('  影响：MonkeyCode / 百智云 的**模型推理**适配器不会注册（选择模型里看不到这两家）。')
  console.warn('  面板、余额采集、签到、切号不受影响。')
  console.warn('  修复：设 DSH_ENGINE_MODULES=<引擎 node_modules 绝对路径> 后重装，')
  console.warn('        或确认引擎装在 /opt/dsh/node_modules（默认探测位置）。')
  process.exit(0)
}
const target = join(PLUGIN_DIR, 'node_modules')
mkdirSync(target, { recursive: true })
let linked = 0
for (const name of NEED) {
  const src = join(engine, ...name.split('/'))
  const dst = join(target, ...name.split('/'))
  if (!existsSync(src)) continue
  if (existsSync(dst)) continue
  mkdirSync(dirname(dst), { recursive: true })
  try {
    symlinkSync(src, dst, 'dir')
    linked += 1
  } catch { /* 已存在或权限不足 */ }
}
console.log(`[channel-hub] 引擎依赖软链完成：${linked}/${NEED.length} 项（来自 ${engine}）`)
const missing = NEED.filter((n) => !existsSync(join(engine, ...n.split('/'))))
if (missing.length > 0) {
  console.warn(`[channel-hub] 引擎里缺这些包（推理适配器可能不注册）：${missing.join(', ')}`)
}
if (linked === 0) {
  console.warn('[channel-hub] 注意：一个都没链上，通常是 node_modules 已存在旧链接；可删除插件 node_modules 后重装。')
}
