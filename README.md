# 渠道聚合 Channel Hub

dsh-go 手机 App 的原生插件：把 12 个「积分换模型」渠道聚合成一个面板——积分余额、登录态、模型开关、自动签到、自动续签、低分自动切换。

## 功能

- **渠道列表**：千问办公（国内/国际）、WPS 灵犀、CodeArts、CodeBuddy、TRAE、Loomy、Raccoon、MiniMax Code、MonkeyCode（国内/国际）、百智云
- **两个口径分开**：
  - 渠道页：账号/渠道的**总余额**（0 分不显示）
  - 积分页：只列 **30 天内明确到期**的额度，一行一个到期日，日期与金额严格对应
- **账号显示手机号**：凭证里挖得到手机号（完整或掩码）就显示号码，否则显示昵称
- **账号数口径**：只统计面板会展示的渠道（`CARD_ORDER`），账号池里本面板没有渠道卡的其它后端账号不计入；「已登录」按 token 未过期且本轮采集未判失效算，不再只信本地 enabled
- **登录态**：以 token 有效期为权威判据，余额接口 403（风控）不会误报失效
- **模型开关**：每渠道模型清单展开/收起，逐个启用停用，数量实时更新
- **自动签到**：一个开关，语义 = **每天 0 点自动签一次**（看门狗 0:02 触发；本地三家 + 后端白名单渠道）。**打开开关不会立刻签**，要随时签点「全部领取」。跨天没签成的（引擎 0 点没运行）由启动后 90 秒与 10 分钟兜底补签，本地三家同一天只签一次
- **随时签到**：用「全部领取」或单渠道「一键领取」，不受开关限制
- **全部领取**：面板一键跑完所有「已接入 + 支持签到」的渠道，汇总 +N 分 / 已领 / 失败；连续天数与最近 3 天结果进面板
- **自动续签**：401/403/超时自动调 `account.refresh`，10 分钟节流
- **低分切换（0.6.50 改口径）**：判定「还能不能用」的**统一门槛 = 10 分**（`DSH_MIN_USABLE_CREDIT` 可覆盖，默认 10）。
  小于 10 分视为**已烧穿**——连一次请求都不够，让位给真有分的号。门槛同时用于：首位可用性、候选筛选、
  每日/永久两阶段分档、沉底顺序。**冷却中**（上游判额度类错误、水位线到次日 0 点）与**登录失效**同属不可用，
  一律沉底（不删号、只沉底：`account.reorder` 与本地顺序文件都要求全量排列）。
  沉底优先级：残渣（< 门槛）→ 其余 → 冷却中 → 登录失效。
  现场依据：2026-12-13 百智云 `baizhi-d93e3ed6` 只剩 0.85 分，旧判据 `> 0` 把它当「有分」永远占首位，
  每次请求必撞 400「余额不足」，而 `baizhi-91e1f031` 的 100 分每日积分整晚没动、次日 0 点作废——
  用户看到的就是「30 天积分表永远是 100 和 1」。
- **切号（0.6.49 修）**：魔桥渠道（灵犀）此前**切不动也切了不生效**——
  判据读的是采集数组首项而不是 `activeAccount`、触发条件要求「当前号合计 0 分」、
  且直接改文件被网关内存态整份覆盖。现在按池序取当前号、按「谁先作废谁先用」
  排序、切号走 `/model-pool/account/select`（同时改内存 + 落盘 + rebuild），
  仅真需要切时调一次，5 分钟节流不变。
- **防空壳**：credentialRef 指向不存在凭证的残留壳自动回收（三重保护：凭证读不到不动手、判壳比例过高不动手、连续 3 轮确认才删，登录进行中/15 分钟宽限期内不碰）
- **防风控**：同域名串行 + 2.5s 最小间隔 + 随机抖动；403/429 冷却 10 分钟，冷却**落盘**（`channel-hub/host-cooldown.json`），引擎重启后仍遵守
- **账号级限额**：每账号 5 分钟最多 30 次、每天 600 次（首次出现 24 小时内 300 次），只拦后台定时采集；手动刷新、签到、登录回填、删号后重采带 `force`，计数但不拦截，所以点刷新永远拿最新数据。计数落盘 `channel-hub/account-limits.json`，多进程按 mtime 合并
- **MonkeyCode 与百智云本地直连**：这两家的余额、每日签到、模型开关、低分切换、
  删除账号全部由插件自己打上游（`lib/local-mkbz.mjs` + `lib/mkbz/`），
  不再调用 Jet Hub 的 `/api/jet-hub` RPC。账号登记表仍读
  `~/.dsh/jet-hub/state.json` 那份**静态文件**（建号时写入的 accountId ↔ 凭据键
  对应关系），那个插件停不停用都不影响这两家签到。
  **模型侧也已本地化**（`lib/local-mkbz-llm.mjs` + `lib/local-mkbz-pool.mjs`）：
  启动后延迟检测 `llm` 里这两家的 provider 有没有人注册，两次都缺才由本插件补注册
  （Jet Hub 在位时**主动让位**，不抢 —— 它的适配器接完整账号池，功能更多）。
  实测：两家推理均通过（`monkeycode-basic/deepseek-flash`、`baizhi/deepseek-flash`）。
  ⚠️ MonkeyCode 网关要求请求**必须带 system**（签名取 system 文本），无 system 会 403 ——
  DSH 真实调用恒带 system，故不受影响；手工 curl 测试时记得加。
- **登录回填**：浏览器授权后自动检测、回填、续签 token、延迟采余额
- **容器会话同步（0.6.48）**：MonkeyCode / 百智云 / 灵犀 三家 cookie 型渠道，文件里的会话失效时自动从微信 / 分身 / Via 等容器取最新的顶上（详见下一节）
- **Loomy 有效期 365 天（0.6.48）**：`expire` 由客户端声明，官方值 14 天；改成 365 天后实测服务端照收，一次扫码管一年
- **MiniMax 余额修复（0.6.48）**：`page_size` 写死 1000 会被上游拒（>100 一律 400 `internal error`），改为 100 后三个号恢复

## 容器会话同步（0.6.48）——cookie 型渠道的「续签」

有三家渠道只认**网页会话 cookie**，没有 refresh_token，上游也不给换票接口：

| 渠道 | 会话 cookie | 有没有 refresh 接口 |
|---|---|---|
| WPS 灵犀 | `wps_sid` | ❌ 无（`/api/v3/login/refresh` 各方法均 405） |
| MonkeyCode | `monkeycode_ai_session` | ❌ 无 |
| 百智云 | `baizhi_session` + `sl-session` | ❌ 无 |

到期只能重新登录——但用户在**别的容器**里往往还登录着同一个站点：微信内置浏览器、微信分身、Via / Chrome 等，各自有独立 cookie 库且会被该容器自动续期。所以插件做的是**从容器把最新会话取回来**，等效于自动续签。

### 怎么用

1. 面板里展开渠道 → 点「添加账号」
2. 选「用微信打开」（转发给文件传输助手，点链接登录）或「用浏览器打开」
3. 在那个容器里完成登录
4. 插件下一轮采集自动接管：文件里的会话失效时按容器取新的顶上；灵犀还会把**池里没有的新 uid 自动建号**

灵犀的登录入口用 WPS 统一登录页 `https://account.wps.cn/?protocolnames=lingxi_privacy%2Clingxi_agreements&cb=…`（cb 两层编码回到 `lingxi.wps.cn`）。不要直接用 `https://lingxi.wps.cn/`：未登录时它只返回空壳 SPA、页面没有登录入口（入口 JS 的跳转逻辑专门排除了这个 host）。统一登录页手机浏览器 UA 302 到 `/v1/mobilelogin`、微信 UA 302 到 `/weixinlogin`，登录后 `wps_sid` 仍落在 `.wps.cn` 域。

### ⚠️ 添加账号必须依赖 root 桥（2026-12-27 注明）

上面这一步的**跳转本身要经 root 桥发 Android intent**，root 桥不可用时「添加账号」点了没反应，只提示「打开浏览器失败」。这不是登录态问题，别去重登或换号。

| 渠道 | 登录地址 | 为什么不能走 App 的 `link` | 经桥的命令 |
|---|---|---|---|
| 讯飞 Loomy | `http://127.0.0.1:<随机端口>/wechat/qr` | `link` 只收 `https://`，本机临时服务是 http | `am start ACTION_VIEW` |
| 商汤 Raccoon | `http://127.0.0.1:<随机端口>/raccoon/login` | 同上 | `am start ACTION_VIEW` |
| MonkeyCode | `https://monkeycode-ai.com/login` | 面板的「浏览器/微信」二选一入口统一走 intent | `ACTION_VIEW` / `ACTION_SEND` |
| 百智云 | `https://ai-models.app.baizhi.cloud/` | 同上 | 同上 |
| WPS 灵犀 | WPS 统一登录页 | 同上 | 同上 |
| 任意渠道的「用微信打开」 | — | 微信无公开「直接打开网页」intent，只能把链接当文本分享 | `am start ACTION_SEND -p com.tencent.mm` |

**不依赖 root 桥的**：TRAE、MiniMax、QwenWork —— 它们的地址是 https，直接返回 `{ link }` 交给 App 打开。

**比跳转更要紧的是续签**：本插件从容器捞 cookie 给 灵犀 / MonkeyCode / 百智云 续登录态（`lib/live-cookies.mjs`），读的是**别的应用的私有目录**，没有 root 就是读不到。所以 root 桥挂了时这三家表现为「凭据不可续签，需重新登录补 cookie」，号烧完只能手动重登。

**为什么曾经整片失效（2026-12-27 实测）**：root 桥 12-20 从 v2 升到 v3，v2 的文件协议（`~/rootctl/in/` + `status/$id.code`）从此无人执行，而 `~/rootctl/root-run.sh` 还在原地——于是每次调用都对着没人听的入口干等到自己超时，输出**全空**，插件只能报「打开浏览器失败」。五家渠道同时挂，因为它们共用 `openUrlByIntent()` 一个函数。

> 现在的 `~/rootctl/root-run.sh` 是 **v3 转发壳**：自动发现通道（`DSH_ROOT_CHANNEL` → 上次记下的 → 官方默认值 → `/dev/.dsh-root*` 逐个探活）、按命令类型分级超时（跳转 6 秒 / 捞 cookie 14 秒）、客户端放弃后任务自动作废不再执行（否则会事后突然弹出浏览器）。插件侧无需改动。

**排查口诀**：判活只按「派个活、看几秒内回不回话」，例如 `printf 'id -u\n' | bash ~/rootctl/root-run.sh` 应回 `0`。**不要看任何心跳文件** —— `~/rootctl/status/alive`、`status/stat`、`/dev/.dsh-root.v3/accel` 在 v3 下都不再周期更新，只看它们会把活着的桥误判成离线。

**免 root 的替代通道（未采用）**：App 自己的手机桥 socket 也支持开网页 —— 读 `/var/lib/dsh-app/phone/bridge.json`（`abstract` + `token`），按 MCP 走 `tools/call` 调 `open { url }`（http/https 都行）或 `intent { kind: "share" }`。代价是强绑 App 存活与「手机操控」开关，且**仍然救不了容器 cookie 抓取**。所以跳转可以选它，续签只能靠 root 桥。

### 覆盖的容器

候选清单在 `lib/live-cookies.mjs` 的 `DEFAULT_COOKIE_SOURCES`，用 shell glob 展开，自动覆盖多用户分身：

- 微信：`/data/user/*/com.tencent.mm/app_xweb_data/*/Cookies`、`app_webview*/Default/Cookies`
- 浏览器：Via、Chrome、Brave、Edge、夸克、UC
- QQ：`/data/user/*/com.tencent.mobileqq/app_webview*/Default/Cookies`

新增容器只需往清单里加一条（带 `*` 的不要加引号，精确路径要加）。

### 三个已踩过的坑（改这块前必读）

1. **脚本必须走 stdin**。`printf '%s\n' "<脚本>"` 不展开 `\n`，多行脚本被粘成一行，root 桥执行报 `illegal file descriptor name`，cp 从未执行。用 `spawnSync(..., { input: script })`。
2. **staging 必须落 `/sdcard`**。root 桥在 Android 侧，proot 的 `/tmp` 与 Android 的 `/tmp` 是两个不同目录；`/data/local/tmp` proot 又读不到。只有 `/sdcard` 两边共享，读完立即删。
3. **路径必须加引号**。微信分身 profile 目录形如 `Profile 1`（含空格），`cp ${src}` 会被拆词、静默失败。

### 分组键必须是「容器」不是 host

`pickLiveCookies()` 按**容器（source）**分组，两个反例：

- 同名 cookie 分布在多个容器：Via 与微信分身都登录着 WPS，`wps_sid` 的 host 都是 `.wps.cn`，按 host 分组会把两个号合并成一个
- 一组会话跨 host：百智云的 `baizhi_session` 在 `.baizhi.cloud`、`sl-session` 在 `baizhi.cloud`，按 host 分组永远凑不齐

## 采集分层（0.6.2）

以前两个定时器都是「每 20/30 秒全量重采」：19 个账号按同域名 2.5 秒串行要 25 秒左右，等于几乎一直在打上游——耗电、发热，还容易被风控。现在按「谁真的需要新鲜数据」分层：

| 场景 | 行为 |
|---|---|
| 状态条 | 10 分钟内复用快照推缓存，不碰上游 |
| 打开面板 | 快照 3 分钟内不重采；渠道页展开某渠道时只补该渠道，积分页/总览才全量 |
| 面板停留 | 展开渠道只采该渠道；每 30 分钟仍做一次全量轮转，避免其它渠道永远不更新 |
| 手动「刷新」 | 永远全量（撞上部分采集时等它跑完再补一次） |

另外 `collectChannelPack` 从「全局 4 个一批」改成 **每个 provider 一个 worker：组内串行、组间并行**。同域名 2.5 秒最小间隔仍由 `throttleHost` 保证，防风控节奏不变；实测一轮从 ~25 秒降到 ~10 秒。

**0.6.27 数据自持**：不再读写别人产生的文件。①mkbz 账号登记表从 `~/.dsh/jet-hub/state.json`（Jet Hub 的目录）迁到插件自己的 `~/.dsh/channel-hub/mkbz-state.json`，老用户自动迁移（只搬 monkeycode/baizhi，别人的账号留在原处）；②渠道池目录固定 `~/.dsh/channel-pack`（原先会跟着后端切到 jet-hub）；③模型目录缓存与已失效模型记录从 `jet-hub/cache/` 挪到 `channel-hub/cache/`。**修**模型开关在登记表文件缺失时静默失效（全新安装点不动）。

**0.6.26**：魔桥续签的两处修正 —— ①自愈改用**轻量续签**（只用 refresh_token 换 access_token），不再走适配器的 `resolveServiceAk`（它会 `pickProject` → 自动建项目，且最多打 4 次上游）；②补上 keeper 同款的 **refresh_token 重放保护**：12 小时指纹冷却，且**先落记录再发请求**（请求失败也不重试该 token），避免与 keeper 双消费同一份 token 触发上游「重放」吊销。

**0.6.25 全部直连 + 三处修复**：

1. 魔桥渠道采集去掉网关缓存优先与兜底，改纯直连（保留逐笔到期日）。
2. 魔桥渠道签到走 `lib/local-gw.mjs` 适配器，不再调 `/model-pool/checkin`。
3. `selfHealGateway` 改纯本地：续签用适配器 `refresh`、切号直接改 `activeAccount` 字段，
   不再发 `/model-pool/account/reauth|select`（那两条会让网关也打一遍上游）。
4. 网关加 `background` 开关，插件 apply 时传 `false`，关掉它的 5 分钟余额刷新、
   定时签到、探活 —— 面板 15 渠道与网关平台只有 5 个交集，那 5 个都已自己采。
5. **修** `request()` 把 `host-cooldown` 错误包成 `Error: ...`，导致冷却期仍打上游。
6. **修** 签到全失败仍标记「今天已签」；改为至少一家成功才标记，全失败最多重试 3 轮。
7. **修** 看门狗 `todayKey()` 与落盘 `fullDayKey()` 时区口径不一致。
8. 魔桥渠道补账号级限额。

⚠️ **余额不走 `local-gw`**：直连采集保留自己的 raw request，
因为要 `activeGrants[].grantDetails[]` / `bonus_credits[]` 的逐笔到期明细；
适配器 `quota()` 只给汇总数字，用它会丢掉积分页的到期分行。

**0.6.24**：自动签到只剩一个开关语义 —— 切换开关只落库、不触发签到。实现是给 `usage.autoCheckin` 加 `runNow` 参数：面板传 `runNow:false`，`setEnabled` 收到 false 就不 `runIfDue`；不传时行为与原来完全一致。每天 0 点的执行逻辑（看门狗、本地三家补跑、后端补跑）一行未改。

**0.6.23**：修复开启自动签到顺带重签全部渠道的问题。

**0.6.22**：网络失败日志带出底层原因（超时 / CERT_HAS_EXPIRED 等），不再一律写「需 VPN 走海外出口」。

**0.6.21 收尾**：魔桥重试加 5 分钟冷却（面板重绘会反复进 data handler，不设冷却会每 9 秒重起一条链），两处调用统一为最多 2 次。

**0.6.20 修复全量循环**：状态条每次重绘重挂载时都会无条件 `scheduleRefresh()`（无参=全量），叠加渠道失败后的重试链，实测形成 11~18 秒一次的全量重采（2026-12-08 run.log）。现在重挂载只在快照超过 3 分钟才采，单渠道重试最多 2 次，死号不再反复撞 oauth。

## 本地补丁（重新生成 bundle 后必须补回）

`lib/channel-pack/index.js` 里有两处 dsh-go 本地修改，注释均带「dsh-go 本地补丁」：

**channel-pack-pack.js**

1. `setEnabled(enabled, opts)`：新增 `opts.runNow`，`runNow:false` 时只落库、不 `runIfDue`。
2. `usage.autoCheckin` RPC 分支：把 `req.runNow !== false` 透传给 `setEnabled`。

不传 `runNow` 的调用（看门狗跨天补跑）行为与原版完全一致。

**lib/gateway/lib/index.js**

3. `config.background === false` 时不排三个定时器：5 分钟余额刷新、定时签到、探活。
   插件 apply 时传 `{ background: false }`（见 `lib/self-contained.mjs`）。
4. 初始化那段 `manager.checkInAll()` 也受 `background` 控制。

重跑 bun 生成脚本后这两处会被覆盖，需要手动补回。

## 自包含模式

原 `vendor/` 里的三份代码已全部搬进 `lib/`，成为插件自己的模块，不再叫副本：

| 位置 | 内容 | 来源 |
|---|---|---|
| `lib/channel-pack/` | 渠道池（含认证 wasm，与 index.js 同目录） | 原 dsh-free-model |
| `lib/gateway/` | 模型网关（adapters + core + manager） | 原 dsh-connect-model-gateway |
| `lib/qwenwork/` | 千问办公 | 原 dsh-qwenwork-connect |
| `lib/mkbz/` | MonkeyCode / 百智云（余额签到已逐字切出，含 llm-bundle） | 原 dsh-providers-hub |

搬迁是 `git mv` 整目录（零内容改动），只改了引用路径。默认自动探测：三个原版插件
任一不在位，apply `lib/` 下对应模块补位；都在位则不接管（避免路由重复注册）。

手动开关：

```sh
sh toggle.sh on      # 强制使用内建副本（需先禁用那三个插件）
sh toggle.sh off     # 交还给独立插件
sh toggle.sh status  # 查看当前模式
```

改完必须重启引擎。

## 统一逻辑入口（0.6.50 起，方案B）

**所有渠道的判据/冷却/名单/采集/签到只从 `lib/credit-core.mjs` 读**，不再各写一套：

```js
import * as CORE from './credit-core.mjs'
const { POLICY, PATHS, TIME, ERR, CH, COOL, BAL, COL, CHECK } = CORE
const { RPC_TIMEOUT_MS, CHANNELS } = CORE        // 扁平具名也可以
```

| 模块 | 唯一职责 | 改这里就全渠道生效 |
|---|---|---|
| `credit-policy.mjs` | 能不能用 / 先烧谁（门槛 `MIN_USABLE_CREDIT=10`） | 门槛 |
| `core/channels.mjs` | 渠道注册表（23 家），派生 7 份名单 | 增删渠道 |
| `core/cooling.mjs` | 唯一冷却表，合并旧 4 套状态文件 | 冷却时长 |
| `core/errors.mjs` | 唯一错误分类（401/403/429/quota/…） | 换号/续签判据 |
| `core/balance.mjs` | 余额抓取注册表（一渠道一 fetcher） | 加余额接口 |
| `core/collector.mjs` | 采集骨架（限额→抓取→拆笔→并发） | 采集流程 |
| `core/checkin.mjs` | 签到骨架（归类→计数→记账→文案） | 签到流程 |
| `core/constants.mjs` | 全部超时/间隔/节流 | 调时间 |
| `core/paths.mjs` | 全部落盘路径 | 改路径 |
| `core/time.mjs` | 全部 UTC+8 日期计算 | 改时区口径 |

**硬约束**（下次改代码请守）：

1. `index.js` 与 `channel-pack/index.js` **不允许**再 `import` 任何 `core/*.mjs`，只走 `credit-core.mjs`。
2. 判「有没有分」只许调 `creditUsable()` / `accountUsable()`，**禁止再写 `> 0`**。
3. 判「错误是什么」只许调 `ERR.classify()`，**禁止再写 `/401|403/` 这类正则**。
4. 冷却只走 `COOL.*`，新增状态文件要先想清楚为什么不能用现有命名空间。
5. `core/` 内部互相引用走**相对路径**（`credit-core` 是它们的上层，反向 import 会成环）。
6. `lib/channel-pack/`、`lib/gateway/`、`lib/qwenwork/`、`lib/mkbz/llm-bundle.mjs` 是 12-08
   `3dfd92b`「方向A：vendor 全部搬进 lib」的正式代码，**不是副本**；改动它们要同步考虑上游。

## 安装

```sh
# 从本地目录装（推荐：改动即生效）
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-credit-expiry

# 或从 npm 装（包名就是 local-credit-expiry，作者 FXT8-8-8）
dsh plugin --profile web add local-credit-expiry
```

> ⚠️ npm 上另有一个**不相干**的 `dsh-go-channel-hub`（别人的包），别照名字猜着装。
> 本插件的真实包名是 `local-credit-expiry`（面板标题仍显示「渠道聚合」）。

安装后 `postinstall` 会自动把引擎私有依赖（`@deepseek-ai/*`、`@earendil-works/pi-ai`、`zod`）软链进来；找不到引擎目录时静默跳过，运行期自动降级。

## 数据位置

- 账号池：`~/.dsh/channel-pack/state.json`
- 签到状态：`~/.dsh/channel-pack/auto-checkin.json`
- 魔桥账号：`~/.dsh/model-pool/lingxi.json`
- 「全部领取」历史：`~/.dsh/channel-hub/checkin-history.json`（最多 60 条，只写插件自己的文件）
- 凭据：`~/.dsh/.credentials.yaml`（键名 `*_ACCOUNT_*`）
- 运行日志：插件目录 `run.log`（滚动 64KB，每行带进程 PID）

## 要求

- dsh `>=0.2.1-rc.2 <0.3.0-0`
- dsh-go 原生界面（App 内「全部功能」或输入框上方状态条打开）
- **Android root 桥**（Magisk / KernelSU 任一）：讯飞、商汤、MonkeyCode、百智云、灵犀 五家的「添加账号」跳转，以及灵犀 / MonkeyCode / 百智云 的容器 cookie 续签都依赖它；无 root 时这几项不可用，详见上文「添加账号必须依赖 root 桥」
