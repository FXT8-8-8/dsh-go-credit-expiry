# 本机本地补丁（未提交）

## ★ 自写适配器必须满足的引擎契约（2026-12-29 整理）

> 移植上游适配器时这些由 `createModelCatalog` / `openai-compat` 封装好了；
> **自己写适配器就得自己满足**，否则症状极其误导（注册成功、余额正常，
> 但模型不可用 / 不显示 / 只显示思考）。
> 下面每一条都是本机踩出来的，附引擎源码位置。

### ① chunk 形状（dsh-llm `AssistantStreamAccumulator.push`）

| 类型 | 形状 |
|---|---|
| 文本 | `{ type: 'text-delta', index, text }` |
| 思考 | `{ type: 'reasoning-delta', index, text }` |
| 工具 | `{ type: 'tool-call-delta', index, id, name?, argumentsDelta }` |

`index` 必填（`safeIndex` 校验）、`text` 必须是字符串。
**只发 `{ text }` 会落到 `assertNever`** ⇒ 报
`unreachable variant in AssistantStreamAccumulator.push: {"reasoning":"The"}`
——报错里带着内容片段，看着像「模型返回了奇怪的东西」，实际是自己的形状不对。

### ② 每种 block 用**独立 index**

引擎的 `BlockAssembler.ensure(index, blockType)`：**同一个 index 只会创建一个块**，
blockType 由**第一个** chunk 决定。思考与正文都发 `index:0` ⇒
**正文被并进思考块** ⇒ 界面只显示思考过程、没有回复。

⇒ 思考 `0` / 正文 `1` / 工具调用 `2+`（上游 openai-compat 用 `nextIndex++`）。

### ③ `listModels` 的元数据（dsh-llm `LlmRuntime.listModels`）

每条模型必须带 **`provider`**（且 `=== provider`）、`id`、`name`（非空）、
`id` 不重复。缺 `provider` ⇒ 抛 `INVALID_CATALOG` ⇒
**整个 provider 的模型列表作废**（注册成功、余额正常，但模型选择里没有它）。

### ④ `resolveModel` 的元数据（`LlmRuntime.normalizeModelInfo`）

必须带：`provider`（`=== provider`）、`id`（**与请求 id 逐字相等**）、`name`（非空）、
**`context.contextWindow`（上下文长度在 `context` 里，顶层 `contextWindow` 不算数）**、
`defaultMaxTokens`（正安全整数）。

⇒ 想在 App 的模型选择界面显示**思考档位轴**，还要给
`reasoning: { efforts: [{id, name}], defaultEffort }` ——
不给 ⇒ 引擎抛 `INVALID_MODEL_REASONING`（档位轴不显示）。

`efforts` 顺序 = **强度序（弱→强）**；`defaultEffort` 用**具名常量**，
不得用 `efforts[0]` 反推（顺序一改就静默翻成最弱档）。

### ⑤ 宿主给的工具定义有两种形态，都要认

① 扁平 `{ name, description, parameters }` ② OpenAI
`{ type: 'function', function: { name, ... } }`。
只按 ① 转 ⇒ 拿到 ② 时产出 `{"type":"function","function":{}}`（function 全空）
⇒ 上游 **HTTP 400「API 调用参数有误」**。

### ⑥ 插件要声明 `inject` 才能在 apply 里拿到 llm

cordis **只把声明过的服务**注入 apply 的 ctx。没声明 ⇒ `ctx.llm` 是 undefined
⇒ 只能 `ctx.inject(['llm'], …)` 二次等待 ⇒ **同一插件里的渠道也不同步加载**
（要刷第二次才在模型选择里出现）。

```js
export const inject = ['credentials', 'commands', 'llm']
```

### ⑦ 注册完必须广播 `llm/adapters-updated`

引擎的 `llm.registerAdapter()` **只在 dispose 时广播**，注册时不广播 ⇒
App（`ModelDirectoryResolver` 靠该事件重拉目录）不知道多了 provider。

⇒ **注册成功后主动广播一次**（微任务里 emit）。
注意：只挂在适配器的 `onCatalogLoaded` 回调上**不够**——那是「目录被拉取时」
才触发的自循环，首次拉目录时 provider 还没注册。

### ⑧ 让位靠**事实判断**，不靠第三方服务的存在

查 llm 注册表（`listProviders` / `listModels`）来判「谁注册过了」，
而不是「某个插件在不在」。靠后者 ⇒ 那个插件一停，两边都不注册，渠道全没了。

### ⑨ 模型目录要有缓存 + single-flight

引擎的目录流程是 `listModels` 一次 + `resolveModelInfo` **每个模型一次**
（后者并发）。适配器若每次都拉目录 ⇒ N 个模型 = N+1 次并发上游请求 ⇒
上游限流时 App 面板**永久转圈**（**不报错、就是不返回**）。

⇒ 目录缓存几分钟 + 并发首次用同一个 promise。


## 2026-12-31（补）：灵犀容器接管新号后同步网关内存态

**症状**：微信里新登录一个 WPS 号 → 采集自动接管、账号池已写回、面板看得见、
余额也算得对；但切号/推理报「WPS 灵犀 没有这个账号：lx_…」，只有重启引擎才认号
（16:34 实测，用户「已重启」后才通）。

**根因**：网关只在启动时 `manager.init()` → `platform.load()` 读一次磁盘，之后
一直用内存态；`/model-pool/account/select` 按内存 accounts 校验 id ⇒ 新号永远不认。
插件写回的是 `~/.dsh/model-pool/lingxi.json`，与网关内存是两份。

**修**：`collectLingxi` 接管块写回后（`added > 0`）调 `syncGatewayLingxiPool()` →
`callWebRoute('/model-pool/refresh')`（refreshAll 里每个平台先 `platform.load()`
再 refresh + rebuild）。接管是低频事件，多打一轮上游可接受；网关未就绪只记日志，
重启兜底。版本 0.7.1 → 0.7.2。


## 2026-12-29（补二）：Raccoon 续期单飞闸门

**先纠正一条误判**：上一轮我列的「① 推理路径缺 401 就地自愈」是错的。当时只读了
请求前的过期预判（L34548），没往下看请求返回后的分支。实测六家 adapter **全部已有**
「撞 401/403 → `options.refresh()` → 重取凭据 → 重发」：

| 渠道 | 证据行 |
|---|---|
| codearts | L34714 `isAuthError(...) && !authRefreshed` |
| buddy | L36443（另有换号重试循环，L36497 非 401/403 才 break） |
| trae | L39062 |
| cline | L40665（先排 `isClineRegionForbidden` 区域封锁误判） |
| loomy | L41341 |
| raccoon | L41844 |

`registerRaccoonLlm` 注入的 `refresh:`（L70791）也已正确分派到
`refreshAccountCredential(entry.credentialRef, ...)`，不存在「刷到默认单凭据」的错位。
⇒ 魔桥的 probeAndHeal 这项，渠道聚合已经追平，**不改**。

**实际补的是 ②：Raccoon 三条续期入口全无互斥**。已核实（非推测）：

- 三个账号凭据里都真有 `refresh_token`（`RACCOON_ACCOUNT_*` 六个字段）；
- `refreshRaccoonCredential` 是消费型续期（POST `/auth/refresh`，返回新 access + 新 RT）；
- 本文件 9 家 provider 中有锁的是 codearts / gemini / accio / buddy / trae / minimax 六家，
  raccoon 与 cline 没有，而 cline 本机 0 账号、raccoon 有 3 个真账号。

**改动**：`lib/channel-pack/index.js`，仅 `RaccoonAuth` 类内 4 个 hunk。
照上一轮 buddy/trae 的同一模板（不另发明）：

1. `renewInFlight` 类字段 + `readCredential(refName)` + `sameCredential(a,b)`
   + `refreshCredentialWithGate(refName, credential)`，闸门键 = refName + RT；
2. 两条入口收口到闸门：`refresh()`（单凭据）与 `refreshAccountCredential()`
   （传**裸** `refName`，readCredential 内部自己 `credentialRef9()` 加前缀）；
3. **不加**「判终态前重读对账」—— 已核实 raccoon 的 `refreshAll` 终态分支
   （L47711）只记日志、**不写** `refreshable:false`，本就没有单向门，
   加对账属于无的放矢。保持最小增量。

**验证**：从 bundle 按行原样提取「字段声明 + 三个方法」注入桩
（L47518 字段 + L47536-47670 方法，函数体零改动），10 项全过：
并发同 RT 只打一次上游、三方结果同一、闸门结束清空、他处已续短路不烧 RT、
短路有日志、同值正常续一次、空 RT 早退不进表、失败后闸门释放、
不同 ref 同 RT 不串道、readCredential 单次前缀（防双重前缀）。

⚠️ 测试过程中提取范围漏掉 `renewInFlight` 字段声明时，闸门立刻抛
`Cannot read properties of undefined (reading 'get')` —— 反向证明注释里
「漏声明比不加闸门更糟」那条是真风险，不是套话。

`node --check`、bundle `import` 加载（导出 44 项）、`check.mjs --load` 全绿。
真实上游链路未实测：raccoon `expiresAt` 剩 103h+，短期不会进续期窗口。

**③ 也无需改**：`startAutoCheckinWatchdog` 的 `retryTries` 声明在函数体内、
定时器回调外（L3615，缩进 2），跨轮存活，且只在**一家都没成功**时才计数
（L3654 有成功就 `mkbzLocalDaySet`）——即「连续 3 轮全败」才封当天，
不是「一次失败封整天」；而 429 另有 `core/cooling.mjs` 的冷却表按
retry-after 兜着。与魔桥的 30 分钟重探只是写法差异，不构成落后。

## 2026-12-29（修）：Minimax 对账的块级作用域缺陷

上一轮给 minimax `refreshAll` 加「判终态前重读对账」时，引用了声明在 try **内**的
`const credential`，而该引用位于 catch 块 —— JS 块级作用域下会抛
`ReferenceError: credential is not defined`，把「可重试失败」冒充成终态失效，
反而**加速**误标死号。`node --check` 查不出这种错（纯运行时问题），是读
codearts 原版时发现它把 `credential` 声明在 try 外（L42825）才对上的。

**修法**：提为 try 外的 `let credential;`。buddy / trae 同款位置用同一写法，不再分叉。

## 2026-12-29（补）：Buddy / Trae 续期单飞闸门

**改动**：`lib/channel-pack/index.js`，仅 `BuddyAuth` / `TraeAuth` 两类，
照本文件里已有成熟解法的 `CodeArtsAuth` 搬，不另发明。

1. `readCredential(refName)` / `sameCredential(a,b)`（**按值**比：parse 每次产生新
   对象，引用比较恒为「不相等」，会让幂等短路每轮都误判成「凭据已更新」）。
2. `renewInFlight` 类字段 + `refreshCredentialWithGate(refName, credential)`：
   闸门键 = **refName + refresh_token 值**。带上 RT 是让「RT 已不同」的两次调用
   不互等（说明他处已续过，各走各的）；带上 refName 防两个不同凭据恰好同值串道。
   ⚠️ 锁内重读**必须用调用方传入的 refName**，不能用 `this.credentialRefName` 反推
   —— 那是默认单凭据 ref，与账号池条目的 ref 不同，用它重读会把 A 账号的令牌
   当成「最新值」写进 B 账号。
3. 三条入口全部收口到闸门：`refresh()`（单凭据）、`refreshAccountCredential()`、
   `refreshAll()` 的 `refresh:` 回调（传**裸** `entry.credentialRef`，readCredential
   内部自己加前缀，传已加前缀的值会双重前缀）。并发源：① `refreshAll` 每 30 分钟
   含启动首轮；② 各家 `RefreshScheduler` 按 `arm(expiresAt)` 到点，与 ① 时刻独立、
   可能重合；③ 采集侧 401/403 兜底 `account.refresh` + force。
4. `refreshAll` 的 `credential` 提到 try **外**，catch 里补「判终态前重读对账」：
   磁盘有材料且 RT 已异于本次所用 ⇒ 是并发重放不是死号，只对账、不写
   `refreshable:false`（单向门，误标一次就再无人重试）。

**只改这两家的依据**（面板 `channels.mjs` 有卡片 + 账号池/凭据池真有号）：

| 渠道 | 情况 | 结论 |
|---|---|---|
| cline | **0 账号**（`card:null`、`.credentials.yaml` 无 `CLINE` ref，定时器空转） | 先误改了，已按原文件整段回滚，`git diff` 净零 |
| loomy / raccoon | 有号但**不做 RT 轮换续签**（loomy `refreshAll` 只探测已过期；raccoon 续的是 bigmodel 侧令牌） | 不改 |
| zcode | 凭据静态不可续 | 不改 |
| codearts / gemini / accio | 本就有 `queueFor` 队列 | 不改 |

**验证**：从 bundle 按行**原样提取** `refreshAll` / 闸门方法注入桩运行（函数体零改动，
只补模块级自由符号）：

- 闸门行为 buddy / trae 各 8 项：并发同 RT 只打一次上游、三方结果同一、结束清表、
  他处已续短路不烧 RT、同值正常续一次、空 RT 早退不进表、失败后闸门释放、
  不同 ref 同 RT 不串道；
- 对账分支各 3 项：并发重放豁免（`resolve×2` 证明真进了重读）且未标死、
  真死仍标 `refreshable:false`、重读无材料不放行；
- minimax 对账同 3 项重跑通过（作用域修复后）。

`node --check`、bundle 直接 `import` 加载（导出 44 项）、插件检查器
`check.mjs --load` 全绿。**真实上游链路仍未实测**：buddy 剩余 543h+、
trae 剩余 234h+，都远未进 1 小时 lead 窗口，短期不会真发续期请求。

## 2026-12-29：移除 keeper + MiniMax 续签抢救链

**用户口径**：keeper 只管 codearts/minimax 两家，而这两家在渠道聚合主进程里
本就有每 30 分钟 + 启动首轮的 `refreshAll`，判据还更完整；keeper 与主进程
并行会让**同一份一次性 refresh_token 被消费两次**，上游判重放后整条链作废。
keeper 是 `spawn({detached:false})` 子进程，App 被杀时它与主进程一起消失，
对「离线期间保活」本就没有作用 ⇒ 直接删除，不留可选项。

**改动 1（keeper 移除）**：删除 `lib/gateway/lib/core/keeper{,-all-main,-main}.js`
（692 行）；`lib/gateway/lib/index.js` 去掉 `startKeeper` import、启动块与
`keeper?.stop()`。`manager.js` 里的「keeper 竞态自愈（从磁盘重读 token）」**保留**
—— 它对插件内其它并发路径仍有用。运行时残留 `model-pool/.keeper.{lock,log}` 已清。

**改动 2（MiniMax 抢救链）**：`lib/channel-pack/index.js`，逐字移植自
`dsh-providers-hub@2.67.261228`（本 bundle 固化自更早版本，四件全缺）。
现场动因：12-28 三个 minimax 号在同一小时内从「续期成功」变成
`this refresh token can no longer be used`。

1. **终态判据收窄** —— 新增 `MiniMaxRefreshFailureError`（带 `status` /
   `oauthError` / `transport` 结构化详情），`refreshMinimaxCredential` 的两个
   失败出口都改抛它。旧判据 `/invalid_grant|expired|revoked/i` 会把
   `certificate has expired`、503 的 `token expired`、429 的 `key expired soon`
   全判成死号，而 `refreshable:false` 是**单向门**（refreshAll 与巡检都 continue）。
   新判据 `isMinimaxTerminalRefreshError` 按「⓪a transport 显式标记 → ⓪b 结构化
   oauthError（5xx/429/408/401/403 除外）→ ① 传输层 → ② 状态码黑名单 → ③ 只认
   精确词」的顺序判，任何一步不确定都返回 false（宁可漏判，不可误判）。
   ⚠️ 比上游多补一格：本机实测 `AbortSignal.timeout()` 抛的是 `DOMException`，
   真因只在 **name**（`TimeoutError`）上，`code` 是**数字 23**、message 不含
   connect|request 前缀 ⇒ 上游的 code/message 两条判据都吃不到，这里显式读 name。
2. **历史代际 + 回退抢救** —— `mergeMinimaxPreviousTokens`（≤3 代、新→旧、去重）
   与 `grantMinimaxWithSalvage`：当前代非终态失败隔 1.5s 重试一次，之后**不论终态
   出现在第几次**都继续回退历史代际。上游审计在此连打穿过两次（「重试转终态」与
   「重试仍非终态」两支都会跳过历史代际），移植时两处都已合进单一循环。
   ⚠️ 与上游的一处**有意偏差**：已确认作废（终态）的那把只打一次即 `break`，
   不再对同一把死钥匙重复请求（上游的 `continue` 分支会多撞一次）。
   ⚠️ 另一处守卫：上游未下发新 RT 时 `parseMinimaxTokenGrant` 会 `?? previousRefreshToken`
   复用旧值，那种情况下「用掉的这把」就是**当前有效钥匙本身**，不能压进历史栈
   （否则下次回退第一把就撞自己刚用的那把，必被判重放）。
3. **单飞闸门** —— `renewInFlight`，key 用 **refresh_token 本身**而非 ref 名：
   并发危害的准确定义是「同一把一次性钥匙被同时消费两次」；RT 不同说明一方
   已续过并落盘，各自独立走即可。
4. **身份字段继承** —— `inheritMinimaxIdentity`（nickname / user_id / account_id /
   email / phone）。`refreshAccountWithReconcile` 的 save 是**整体覆盖**落盘，
   而 `parseMinimaxTokenGrant` 只构造令牌五件套 ⇒ 不继承则每续一次丢一次。
   4 条续期路径收口到 `refreshCredentialFor` 唯一出口（含默认单凭据 `refresh()`）。
5. **标死前重读对账** —— `refreshAll` 的终态分支先重读凭据：若磁盘已有材料且
   `refresh_token` 已异于本次所用（= 他处先续成功、我方拿过期快照撞重放），
   则只对账**不标死**。与本地 codearts 的 refreshAll 同款口径。

**验证**：终态判据 12/12、抢救链 7/7、真实类体闸门与继承 5/5 全过
（用例覆盖上游两轮审计的击穿点：网络错→重试转终态、网络错→重试仍非终态）。
`node --check` + 插件检查器 `check.mjs --load` 全绿。改动分 8 个 hunk，
锚点全部落在 minimax 区域（`MINIMAX_OAUTH_TIMEOUT_MS` / `refreshMinimaxCredential` /
`MinimaxAuth`），未触及 buddy / trae / codearts / raccoon 的续签路径。

**真实上游链路（「续期真成功且 RT 轮换」）尚未实测**：需下次重启引擎加载新代码后，
等号进入 lead 窗口由主进程实跑；也可手动触发（重启后调 RPC 或等 13:34 前那轮定时）。

**未同步的 upstream 项**：`minimax-refresh-journal.js`（JSONL 观测日志）、
60s 专属巡检、`MINIMAX_TERMINAL_COOLDOWN_MS`（终态冷却）。本地已有 30 分钟
定时 + 401 force 兜底，journal 与巡检属观测/加速设施，移植会牵动 adapter 接线，
暂不引入；若要排查续期频率，再单独补。

## 2026-12-20（最终版）：CodeArts 并发闸门——只保留串行，其余全部还原

**用户口径**：CodeArts 撞并发（上游全局 ≈3 槽、跨账号共享）的根因是
12-18 直连后不再由网关串行排队。只保留一个改动——**全局闸门上限 1**，
其余今天的所有实验性改动全部还原。

**改动**：`lib/channel-pack/index.js`

1. 新增 `createCodeArtsSlotGate()` + `codeartsSlotGate`（模块级，上限 1）
2. `stream()` 入口 `acquire()` 排队、`finally` 释放
3. **其余全部还原**：shim.js 的 `noteUpstreamCap` 回到 `Math.min`、
   撞槽仍走原 `rotateOnSessionLimit` 换号逻辑、无退避重试、无账号级冷却

验证：闸门限 1 ⇒ CodeArts 永不并发 ⇒ 永不撞槽（12-18 前网关串行的等效行为）。

## 2026-12-18（晚）：恢复 credit-expiry 自己的切号，两个插件解耦

**改动**：`lib/index.js` · `autoSwitchLowBalance()` 开头的闸门


```js
// 已删除（不再需要）
if (process.env.DSH_CREDIT_EXPIRY_SWITCH !== '1') return
```

**为什么恢复**：之前关掉它是为了避免和 `local-channel-failover` 抢账号顺序，
副作用是「谁先作废谁先用」失效、低分号不沉底、登录失效的号不沉底。

**现在两边解耦，不冲突**：

| | 渠道聚合 `local-credit-expiry` | 渠道自动切换 `local-channel-failover` |
|---|---|---|
| 层 | 账号层 | 请求层 |
| 写什么 | `~/.dsh/channel-hub/account-order.json`（账号消耗顺序） | `data/state.json`（摘除记录） |
| 读什么 | 自己的采集结果 | 自己的 state + **只读**聚合的 `credit-snapshot.json` |

failover 侧的新逻辑（`deadTarget()`）：余额类失败时，若聚合的余额快照显示
**该渠道还有别的号有分**，就不整条摘渠道，降级成「渠道×模型」级 + cooldown，
把换号权交回本插件重排账号顺序；查不到快照则保持原来的整条摘除，
因此**单独装 failover 也不受影响**。

重新生成 bundle（bun 打包）后闸门会被打回来，需要再删一次这一行。

## 2026-12-20：CodeArts 并发会话槽（账号级共享）——三处修正

**背景**：CodeArts 上游每账号只给 **3 个并发会话槽**，约 90 秒释放。
槽位是**按账号共享**的：同一个号上开第 4 个请求就撞
`TM.00001041 并发会话数已达上限(3个)`，换模型不换号照样撞。

### 改动 1：`lib/channel-pack/index.js` · `rotateOnSessionLimit()`

原来只写「账号×模型」冷却 ⇒ **换模型就绕过冷却**，同一个号被反复选中、
反复撞满槽位。补一条**账号级**冷却：

```js
packMarkCooling(
  `account:${currentAccountId}|__session_slot__`,
  Date.now() + CODEARTS_SESSION_SLOT_COOLDOWN_MS,
  "codearts-session-slot"
);
```

### 改动 2：`lib/channel-pack/index.js` · `getAvailableAccount()`

选号时先查账号级槽位冷却，命中就排除这个号（不限模型）：

```js
const slotUntil = packCoolingUntil(`account:${a.id}|__session_slot__`);
if (slotUntil > 0) return false;
```

键里的 `__session_slot__` 不与真实模型名冲突，只有 CodeArts 会写。

### 改动 3：`lib/gateway/lib/core/shim.js` · `noteUpstreamCap()`

原来写的是 `Math.min(cap, parsed)` —— **只会往小收缩，永远涨不回来**。
默认闸门 2、上游免费档实际给 3：撞顶后缩到 1 就再也不涨，
上游槽位空出来了也不放人进去。现在直接跟随上游报的 N：

```js
const next = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : cap - 1
```

**注意**：收缩后不会自己涨回去（只有用户改设置或重启才重置）——
这是刻意的，上游限额可能随时变，闸门只听上游的话。

## 2026-12-20（晚）：CodeArts 并发槽位根治——全局闸门 + 撞槽退避重试

**背景**：用户反馈「说几句话就限制了」。做项目时拉子代理 + 并行压测，
同时在飞的请求轻松超过上游的并发上限 ⇒ 必撞 `并发会话数已达上限(3个)`。

### 根因实测（探针 `/root/workspace/slotprobe*.mjs`，11 个探针）

| 场景 | 结果 | 结论 |
|---|---|---|
| 单账号串行 6 次 `stream:false` | 全 200 | 短请求不占槽 |
| 单账号并发 16 路 `stream:false` | 全 200 | 同上 |
| 单账号串行 6 次 `stream:true` 长文本 | 第 4 个起 400 | **流式长请求才占槽** |
| 单账号并发 6 路 `stream:true` | 3×200 + 3×400 | 全局约 3 个槽 |
| **每请求不同 Session-Id**，并发 6 路流式 | 仍 3 个 400 | **与 Session-Id 无关** |
| 账号 A 占 3 路 + 账号 B 同时 3 路 | B 也撞 | **跨号共享，不是每号 3 个** |
| 闸门限 1（严格排队），并发 6 路 | 仍 3/6 撞 | 客户端排队**挡不住**（服务端释放滞后） |
| 间隔 60 秒串行 5 次 | 全 200 | 槽位确实会释放 |

⇒ **槽位是全局的（≈3 个），按「同时在飞」计，与 Session-Id 无关、与账号无关。**
⇒ 客户端严格排队**不够**，必须**撞槽后等一等再重试**。

### 为什么以前不出现

12-19 之前一个账号同时只跑 1 个请求，压根占不满 3 个槽。
**用量变大 + 并行度上来**才暴露。

### 改动 4：`lib/channel-pack/index.js` · 新增全局闸门

```js
const CODEARTS_SLOT_CAP_DEFAULT = 2;          // 留 1 个余量给「服务端释放滞后」
const CODEARTS_SLOT_RETRY_DELAYS = [45_000, 60_000];
const CODEARTS_SLOT_QUEUE_MAX_MS = 120_000;
const codeartsSlotGate = createCodeArtsSlotGate(...);  // 模块级 ⇒ 全局共享
```

`stream()` 入口 `await codeartsSlotGate.acquire(options.signal)`，
`finally` 里 `releaseSlot?.()`。退避等待期间**释放槽位**再重取，
避免这个请求占着槽干等、把后面的请求一起堵死。

### 改动 5：`lib/channel-pack/index.js` · 撞槽改成退避重试（不再换号）

原来撞槽 → `rotateOnSessionLimit()` → **换下一个号**。
但槽位是**全局共享**的，换号没用（换过去还是同一个满的池子）。

现在：先退避 `CODEARTS_SLOT_RETRY_DELAYS` 重试；
退避用尽才落到 `rotateOnSessionLimit()`，而它也不再换号，只记冷却 + 明确报错。

### 改动 6：`lib/gateway/lib/core/shim.js` · `noteUpstreamCap()` 跟随上游 N

（见上一节，原来的 `Math.min(cap, parsed)` 只会缩不涨。）

### 验证

探针实测「闸门 2 + 并发 6 + 撞槽退避 45 秒」⇒ **6/6 全部成功，0 失败**。

## 0.7.x · 渠道级主动最小请求间隔（移植 dsh-providers-hub@2.67.261228 rate-limit.js）

**问题**：采集侧有 `throttleHost`（按域名 2.5s+抖动），但**推理路径**没有任何渠道级
节流。面板 17 个号（buddy/trae/raccoon/codearts 各 3、minimax 2），额度耗尽时自动
切号 —— 正是上游 issue #230 记的「逐级放大：一个号撞限流 → 换下一个 → 又撞 →
又冷却，短时间连续请求把整个池一起打进风控」形态。

**改动**（全部在 `lib/channel-pack/index.js`）：

1. **schema + 三处存取**：`requestIntervals: Schema.dict(Schema.any()).default({})`，
   SettingsStore / FileStore 的 load/save 同步加键，`sanitizeRequestIntervals`
   清洗非法输入（钳到 [0, 600000]，脏值回 `{}` = 不启用）。
2. **AccountPool**：`requestIntervalsCache` 字段 + `queueStoreSave` 快照 +
   `requestIntervals()` getter（`ensureLoaded` 后返回进程内权威副本）。
3. **`RequestRateLimiter`**：渠道级/模型级**各自计时、取较大者**；三条纪律照抄上游：
   - 失败请求也计入间隔（`lastSentAt` 写在开始迭代流**之前**，不等流结束）；
   - 等待只排队、**绝不写账号冷却标记**（不碰 AccountPool / modelRateLimits）；
   - 计时只活进程内存、零落盘。
   单渠道 `tail` Promise 链串行化（并发调用排队，不并行发出）；abort 中断不挂死。
4. **接线两处**：`registerAdapterIdempotent` 里 `target = withProviderRequestRateLimit(...)`
   （Proxy 只代理 `stream` / `prepareCall`，其余透传）；`apply` 里
   `rateLimitConfigSource = () => pool.requestIntervals()`。

**默认空 = 完全不启用**：未配置时 `hasRequestInterval` 早退，包装层透传，
零行为变化。要启用往 state 写 `{"raccoon": {"channelMs": 8000}, "trae": {"channelMs": 5000}}`。

**验证**：真码提取（非复制品）12/12 通过 —— 无配置零行为变化、渠道级间隔等待、
模型级取大者、失败计入、并发串行排队、abort、reset、脏配置钳制、包装层透传/
节流、prepareCall 内层 stream 也被节流、sanitize 清洗。

**如实登记的限制**：`lastSentAt`/`tail` 进程内有效，多实例时用户配置的间隔实际减半
（本机单引擎实例，无影响）。

## 0.7.x · 五个新渠道（2026-12-29，全部直连不挂代理）

| 渠道 | 签到 | 余额 | 认证 |
|---|---|---|---|
| monkeycodeintl | PoW 三步（复用国内实现） | 钱包+每日额度 | 网页 cookie |
| magicrew | login-gift（国内+200/国际+50，幂等） | 限时批次+永久残差 | 网页 JWT |
| magicrewintl | 同款（+50/天） | 同款 | JWT + organization-code |
| autoclaw | POST user-info（md5 签名） | 钱包五桶 | access_token |
| autoclawintl | 同款（零复制复用） | 同款 | 同款（国际 host） |

实现：`lib/mkbz/magicrew.mjs`（新建）、`lib/mkbz/autoclaw.mjs`（新建）、
`monkeycode.mjs` 加 `MONKEYCODE_INTL`；接线在 `local-mkbz.mjs`（PRODUCTS /
identityOfRef 七前缀 / 三处分派 / builtinModels / 迁移清单）与
`channels.mjs`（五卡片，checkin:true）。

关键纪律（取自上游真机取证）：
- magicrew UA 必须 `Chrome/141.0.7390.55`（国际站 WAF 黑名单实测全零 build 在名单上）；
- login-gift 请求体存在且为空串（删 body = 协议回归）；
- magicrewintl 缺 organization-code 本地拦下（业务 API 回 2182）；
- autoclaw 签名 = md5(appId&ts&appKey)，device_id 绝不回落常量（风控同设备识别）；
- autoclaw display:false 的零余额池不进包（防红色「每日 0」）。

## 0.7.x · 摘除三个国际版（2026-12-29，用户要求）

**摘除**：`monkeycodeintl` / `magicrewintl` / `autoclawintl`。

**理由（实测，非推测）**：
- `monkeycode-ai.net` 国内直连 `ConnectTimeout`（Cloudflare 104.21.75.56）；
- `magic-service.magicrew.ai` 同理；
- 用户明确不挂 VPN ⇒ 国际版无使用价值。

⚠️ **口径纠正**：此前「国际版不用挂 VPN」是错的 —— 那只看了上游代码里
「这些 provider 没有代理字段」，没实测连通性。实测（挂 VPN 后逐个打）：
不挂 VPN 时 `monkeycode-ai.net` 连接超时；挂上才 401/405（到达了）。

**改动**：
- `lib/local-mkbz.mjs`：PRODUCTS 只剩四家国内站；identityOfRef 只认四个前缀
  （`MONKEYCODE|MAGICREW|AUTOCLAW|BAIZHI`）；fetchCredit / checkinStatus / claim
  三处分派收窄；builtinModels 收窄；迁移清单收窄；
- `lib/core/channels.mjs`：删三张国际版卡片（card 号重排为 16/17）；
- `lib/mkbz/monkeycode.mjs` / `magicrew.mjs` / `autoclaw.mjs`：删国际站常量
  （`MONKEYCODE_INTL` / `MAGICREW_INTL` / `AUTOCLAW_INTL`）与两站相关注释；
  magicrew 的 `needsOrg` 判定随之删除（只有国际站强制组织码）；
- `lib/local-mkbz-llm.mjs`：删 monkeycodeintl 的推理注册；
- `lib/index.js`：MKBZ_LOGIN_URL 删三站登录页；
- `lib/mkbz/llm-bundle.mjs`：上游 vendor 产物里的三个 intl 注册表条目一并删
  （它们是死数据——magicrew/autoclaw 的 register 函数根本没导出，不会被调用）；
- `refresh-monkeycode.mjs` / `refresh-magicrew.mjs`：删 intl 分支；
- 凭据：删 `MAGICREWINTL_ACCOUNT_653` / `MONKEYCODEINTL_ACCOUNT_4BEC434C`。

**保留**：`qwenwork-intl`（千问办公国际版）—— 它国内直连可用，不在摘除范围。

**验证**：真码行为测试 8/8（四家国内站齐全 / 三个国际版前缀一律不认 /
国内站前缀不被误吞 / 国际版渠道判为未知不误处理 / 国内站 autoclaw 与 magicrew
余额解析仍正常）；检查器全绿；llm-bundle 模块加载正常（10 导出）。

## 0.7.x · autoclaw 真实账号全链路（2026-12-29）

**登录**：`node login-autoclaw.mjs <手机号> [--send-only | <验证码>]`
纯 HTTP 短信验证码（`/userapi/v1/agent-send-code` → `/userapi/v1/agent-login`），
不经浏览器、不经桌面端 ⇒ 手机上直接跑完。

**三个必须记住的坑（都是实测踩出来的）**：

1. **refresh 响应的 access_token 带 `Bearer ` 前缀** —— 不剥掉，下游再拼一次就成
   `Bearer Bearer eyJ...` ⇒ 上游回 410000「用户未登录」（伪装成「没登录」，极易误判）。
2. **两个端点读不同的头**：钱包（`/agent-assetmgr/api/v2/wallets`）只认 `Authorization`；
   签到（`/userapi/v1/user-info`）只认 `X-Authorization` ⇒ 头都要带（上游同款）。
3. **签到前必须先 refresh** —— 服务端在「签发 token」时记下登录，由**紧随其后**的
   `user-info` 触发每日额度发放；顺序颠倒 ⇒ 白发一次签到，额度落空。

另：`/userapi/v1/user-info` 是 **POST** 端点，签到状态查询也得 POST（用 GET 恒拿不到状态）。

**实测**：账号 13730452907（user_id 974778）→ 签到 claimed、余额 10000（奖励积分桶）。

## 0.7.x · magicrew 国内版真实账号全链路（2026-12-29）

**根因（查了两天）**：真正能用的凭据**在 IndexedDB，不在 localStorage**。

| 位置 | 内容 | 上游反应 |
|---|---|---|
| localStorage `auth_token` | JWT（user_id 653） | `2155 用户不存在`（不认） |
| **IndexedDB `access_token`** | JWT（iss 996413452506918912） | ✅ 认 |
| **IndexedDB `magic_organization_code`** | `iauc4g6l55eb` 形态（**不是** `org-` 前缀） | ✅ 缺了回 `2182 用户所在组织不存在` |

**三个必须记住的坑**：

1. **签名是 base64 文本（64 字符），不是原始二进制** —— 按「HS256 = 32 字节」切会把
   签名切坏 ⇒ 上游回 2155（症状与「token 无效」同形，极难归因）。
2. **必须按字节提取，不能用文本正则** —— leveldb/IndexedDB 块头夹着不可打印字节，
   `[^\\x20-\\x7e]` 会把它们吃掉 ⇒ token 变短、签名不对。
3. **magicrew 的成功码是 1000 不是 0** —— 套 `protocol.mjs` 的 `unwrapEnvelope`
   （判据 `code !== 0` 即失败）会把成功当失败，症状是「平台接口拒绝：ok」、
   余额恒 null。⇒ magicrew 专用信封 `unwrapMagicrewEnvelope`。

**实测**：账号 13730452907 同号的 magicrew（组织 iauc4g6l55eb）→ 余额 **895**
（限时 395 分 11 批，逐批带到期日 + 永久 500）、签到 claimed（国内 +200/天）。

**脚本**：`node refresh-magicrew.mjs`（自动读 IndexedDB → 写 `MAGICREW_ACCOUNT_*`）。

## 0.7.x · 真实昵称（2026-12-29）

**问题**：面板显示的是 `magicrew-25022700` / `autoclaw-974778` —— 那是登录/抓取脚本
早期用 key 拼出来的**占位名**，用户看到的就是乱码。

**真名来源**：

| 渠道 | 来源 | 实测 |
|---|---|---|
| magicrew | `GET /api/v1/contact/accounts/me/users` 的 `nickname` | 「风与光」 |
| autoclaw | 无独立资料端点（`/userapi/v1/user-profile` 等一律 404）⇒ 上游展示口径：脱敏手机号 | `137****2907` |

autoclaw 的兜底链：`user_phone` → `user_name` → **JWT payload 的 `jti`（就是手机号）**
→ `用户<user_id>`。

**回填机制**：采集时若昵称为空或匹配占位前缀 `^(magicrew|autoclaw)-` ⇒ 去上游取真名
并**只改写该字段**（解 JSON → 改 → 回写），不整份 `yaml.dump` —— 那份文件由凭据
插件管，整份重写会冲掉它的其它改动。

**顺带修**：autoclaw 登录响应的 token 带 `Bearer ` 前缀，写凭据时没剥 ⇒ 下游拼成
`Bearer Bearer eyJ...` ⇒ 上游回 410000「用户未登录」。

## 0.7.x · autoclaw 推理适配器（2026-12-29）

**为什么要自己写**：上游 dsh-providers-hub 的 `autoclaw-adapter.js` 依赖
`openai-compat.js`（`serializeMessages` / `consumeOpenAiSse`）、`llm-error-compat`、
`catalog-broadcast`、`model-catalog`、`llm-register-compat` —— 本地 bundle 只固化了
其中一部分（`collectImages` 有，`serializeMessages`/`consumeOpenAiSse` 没有）
⇒ 搬不过来，改为自己实现精简版（`lib/mkbz/autoclaw-llm.mjs` + `autoclaw-adapter.mjs`）。

**五个协议坑（都是真机取证）**：

1. **`X-Version` 是硬校验头** —— 缺它 → **HTTP 500 且响应体为空**
   （不像 401/400/406 给原因，症状极具误导性：看起来像服务端坏了）。
   其余 9 个客户端头单独加都不改变 500，唯 `X-Version` 是关键项。
2. **鉴权走 `X-Authorization`**（不是 `Authorization`）。
3. **签名三头**：X-Auth-Appid / X-Auth-TimeStamp / X-Auth-Sign（md5(appId&ts&appKey)）。
4. **首条 system 必须精确等于白名单前缀**（网关做精确匹配，不匹配回 406）；
   用户自己的 system 提示词拆成**第二条**保留（人设/工具不丢）。
5. **思考档位必须本地校验** —— 上游对非法档位**回 200 并按最贵那档跑**，
   静默透传 = 用户为 `max` 付钱却在界面看到「未思考」⇒ 丢弃时必须留痕。

**实测**：模型目录 7 个（`zai_auto` / `zai_auto-fast` / `zai_glm-5.4` / `zaicoding_glm-5.3`
/ `zai_glm-5.3-flash` / `zai_glm-5.3-flashx` / `zai_glm-5.3-flashx-legal`，部分支持图片），
`zai_auto` 真模型响应正常。

**⚠️ 一个容易踩的引擎契约**：`llm.listModels(provider)` 返回的每条模型元数据
**必须带 `provider` 字段且等于该 provider**，否则引擎抛 `INVALID_CATALOG`，
**整个 provider 的模型列表作废**。症状极具误导性：适配器注册成功（`autoclaw=ok`）、
面板余额正常，但 App 的模型选择里就是没有这个渠道 —— 看起来像「没注册」，
实际是「注册了但目录被判无效」。

**⚠️ 第二个引擎契约：`resolveModel`（= `resolveModelInfo`）**。`normalizeModelInfo`
逐条校验，缺一即抛 `INVALID_MODEL_INFO`：
· `resolved.provider === provider`；· `resolved.id === model`（**逐字相等**）；
· `resolved.name` 非空；· **上下文长度在 `resolved.context.contextWindow`**（顶层
`contextWindow` 不算数）；· `resolved.defaultMaxTokens` 正安全整数。

**⚠️ 第三个坑：模型目录必须有缓存**。引擎的 `buildModelCatalog` 流程是
`listModels(provider)` 一次 + `resolveModelInfo(provider, id)` **每个模型一次**
（后者 `Promise.all` 并发）。适配器若在 `resolveModel` 里每次都拉目录 ⇒
7 个模型 = 8 次并发上游请求 ⇒ 上游限流/排队时 App 的模型面板**一直转圈**
（**不报错、就是不返回**，极难归因）。⇒ 目录缓存 5 分钟 + single-flight，
实测 8 次 → 1 次。

## 0.7.x · 模型 provider 注册后要广播（2026-12-29）

**两个坑合起来**会让新注册的 provider「要刷两次才出现」：

1. **引擎的 `registerAdapter()` 只在 dispose 时广播** `llm/adapters-updated`
   （dsh-llm 的 `registerAdapter`：`yield` 之后才 emit）——**注册时不广播**。
   ⇒ App（`ModelDirectoryResolver` 靠 `llm/adapters-updated` 重拉目录）不知道
   多了 provider ⇒ 模型选择界面里看不到，手动刷新才出来。
   ⇒ **注册成功后必须自己广播一次**（bundle 的适配器靠
   `onCatalogLoaded: () => broadcastCatalogChanged(ctx)` 在目录加载完时广播；
   本地三家走自己的接线、没有那个回调，所以在注册后主动广播）。

2. **首次检测不该等 15 秒**：`ctx.inject(['llm'], …)` 的回调触发时 llm **一定已就绪**
   （cordis 把服务挂成 ictx 的属性），那 15 秒等待纯属白等 —— 用户在这期间
   打开模型选择界面是空的，看着像「加载不出来」。⇒ 首次立即检测，保留 6s 复测兜底
   （万一引擎侧其它插件还没注册完，复测一次再补注册）。

## 0.7.x · 插件必须声明 inject 才能在 apply 里拿到 llm（2026-12-29）

**症状**：插件里某几个渠道「不是和其它渠道一起加载出来的」，在模型选择界面
还得手动刷两次才出现。

**根因**：cordis 只会把**声明过的服务**注入到 apply 的 ctx。

| | 声明 | apply 里的 llm | 结果 |
|---|---|---|---|
| channel-pack | `export const inject = ["credentials","commands","llm"]` | 直接可用 | 适配器 apply 时就注册 ⇒ 与其它渠道同时出现 |
| 本插件（原先） | **无** | `undefined` | 只能 `ctx.inject(['llm'], …)` 二次等待（还要动态 import 模块）⇒ 晚 6 秒 + 要手动刷两次 |

⇒ **同一插件里的渠道也会因为这个差异而不同步加载**（不是「谁先 apply」的问题，
而是「拿不拿得到 llm 服务」的问题）。

**修法**：加 `export const inject = ['credentials', 'commands', 'llm']`，
apply 里直接 `ctx.llm` 接线。

## 0.7.x · 适配器注册完必须广播（2026-12-29，第二次修）

**上一次只修了一半**：本地三家广播了，channel-pack 那批没广播 ⇒ 反而显得
「本地的先出现、其它的后出现」。**根因在 channel-pack 侧**。

**为什么 channel-pack 原来不广播**：它的广播只挂在各适配器的 `onCatalogLoaded`
回调上（`broadcastCatalogChanged(ctx)`），而那是「**目录被拉取时**」才触发的 ——
构成「拉目录 → 触发广播 → 再拉」的自循环。**首次拉目录时这批 provider 还没注册**
（自举接管要 ~13 秒：首次检测 9s + 二次确认 4s）⇒ App 拉到的目录缺它们
⇒ 表现为「要手动刷第二次才出现」。

⇒ 在 channel-pack 的 `apply()` 末尾（注册完所有适配器之后）**主动广播一次**，
App 就会重拉目录把这批补进去。

## 0.7.x · 自举接管改「立即模式」（2026-12-29）

**症状**：插件里某批渠道（channel-pack 那批：codearts/buddy/trae/loomy/raccoon/minimax…）
「不是和其它渠道一起加载出来的」，模型选择界面要手动刷第二次才看全。

**根因**：本插件把 channel-pack / 魔桥 / 千问办公做成**内建副本**（自包含），
启动后要先探测这三个模块是否已被独立插件提供，缺了才接管 —— 而原实现是
**延迟探测**：

```
启动 → 等 9s（PROBE_DELAY_MS）首次检测 → 等 4s（CONFIRM_DELAY_MS）二次确认
     → apply 内建副本 ⇒ 那批渠道比插件自身渠道晚 13 秒注册
```

⇒ App 首次拉模型目录时它们还没注册（目录缺这批）⇒ 表现为「要刷第二次」。

**修法**：探针是同步零成本的（看 ctx 上的服务与路由），**立刻**做一次：
三个都在位 ⇒ 完全不动；缺谁 ⇒ **马上** apply，不再等 9s+4s。

**残留风险与兜底**：插件启动瞬间独立插件**可能还没 apply 完** ⇒ 探针误判「缺失」
⇒ 重复 apply 会打坏引擎里在跑的实例（路由被覆盖、服务被顶掉，现场表现是
「apply 失败 + 之后所有 RPC 都报路由未注册」）。⇒ `applyOne` 里 apply 前
**再探一次**，那时独立插件若已就位就跳过。

## 0.7.x · autoclaw 取消签到（2026-12-29）

**理由**：autoclaw 的「签到」发的是**每日额度**（推理次数配额），**不是积分** ——
积分只来自「新用户 7 天连续发放」。领了既不进积分余额、也不影响面板显示 ⇒ 无意义。

**⚠️ 摘签到时必须补的一处**：原来的 token 续签是**搭在签到链路上**的
（签到前先 refresh，服务端才认「登录」事件）。删掉签到 ⇒ 没人刷新 token ⇒
access_token（**只有 2 小时寿命**）一过期，账号就再也取不到余额、发不出推理
（refresh_token 明明存着却没人用）。

⇒ 续签改挂到两处真正需要它的地方：
- **采集侧**（`local-mkbz.refreshAutoclawIfExpired`）：过期的 token 先换再查余额；
- **推理侧**（`autoclaw-adapter.refreshIfExpired`）：同款，换完写回凭据。

⇒ 适配器要写回凭据 ⇒ 槽位补 `credentialRef`（原来只有 accountId）。

## 0.7.x · 适配器 chunk 形状必须与引擎一致（2026-12-29）

**症状**：autoclaw 推理报 `unreachable variant in AssistantStreamAccumulator.push:
{"reasoning":"The"}` —— **所有模型都用不了**。

**根因**：引擎（dsh-llm 的 `AssistantStreamAccumulator.push`）按 `chunk.type` 分派：

| 类型 | 形状 |
|---|---|
| 文本 | `{ type: 'text-delta', index, text }` |
| 思考 | `{ type: 'reasoning-delta', index, text }` |
| 工具 | `{ type: 'tool-call-delta', index, id, name?, argumentsDelta }` |

`index` 必填（`safeIndex` 校验）、`text` 必须是字符串。
**只发 `{ text }` 会落到 `assertNever` ⇒ 报 unreachable variant** ——
而报错信息里带着内容片段（`{"reasoning":"The"}`），看起来像「模型返回了奇怪的东西」，
实际是**自己的 chunk 形状不对**，极难定位。

**思考档位（顺带修）**：协议是顶层 **`reasoning_effort`**（`'low'|'high'|'max'`），
不是 `thinking: {…}` 对象；也**不发** `thinking_level`（那是桌面端 SQLite 的
`work_runs.thinking_level` 本地列与埋点字段，不是协议字段；双发的风险是给上游
不认识的字段赋值，最坏被 schema 校验拒整个请求）。

另外要带 **reasoning 元数据**（`efforts` 三档 + `defaultEffort`）：
不给的话 App 的模型选择界面**不显示档位轴**（引擎会因 `reasoning.efforts` 为空
抛 INVALID_MODEL_REASONING）。数组顺序 = 强度序（弱→强），默认档用具名常量
`high`（`max` 实测单次可达 170~192 秒，日常代价过高）。

## 0.7.x · 思考与正文必须用不同的 chunk index（2026-12-29）

**症状**：autoclaw 回复**只显示思考过程、没有正文**。

**根因**：引擎（dsh-llm 的 `Assembler.ensure`）用 `chunk.index` 作块的键：

```js
ensure(index, blockType) {
  let partial = this.partials.get(index)
  if (!partial) { partial = { blockType, … }; this.partials.set(index, partial) }
  return partial
}
```

⇒ **同一个 index 只会创建一个块，blockType 由第一个 chunk 决定**。
思考先到（`index:0` ⇒ blockType='reasoning'），正文后到（`index:0` ⇒ 复用同一个
partial）⇒ **正文被追加进思考块** ⇒ 最终只呈现为思考。

⇒ 每种 block 必须**独立编号**（上游 openai-compat 用 `nextIndex++`）：
思考 `index:0` / 正文 `index:1` / 工具调用 `index:2+`。

**实测**：修前 accumulator 只有 1 条记录（正文并进思考），
修后 2 条（`reasoning-chunks#0` + `text-chunks#1`）。

## 0.7.x · 工具定义要兼容两种形态（2026-12-29）

**症状**：autoclaw 带工具调用时上游回 **HTTP 400「API 调用参数有误」**。

**根因**：宿主（引擎/DSH 侧）给的 `options.tools` 是 **OpenAI 形态**
`{ type: 'function', function: { name, description, parameters } }`，
而适配器又按**扁平形态** `{ name, description, parameters }` 转了一层 ⇒
产出 `{"type":"function","function":{}}`（function 全空）⇒ 上游拒。

⇒ `normalizeTool()` 兼容两种：顶层有 `name` ⇒ 扁平；否则取 `tool.function`。
名字都取不到的工具**直接丢掉**（发空 function 一样被 400）。

**实测**：上游 `finish_reason=tool_calls`、参数解析正确；
引擎侧 `BlockAssembler` 最终组装出
`{type:'reasoning'}` + `{type:'tool-call', id, name, arguments}`。

---

## ★ 接入一个新渠道的检查清单（照着做就不会踩上面那 9 条）

### 协议层（从上游 dsh-providers-hub 取真机取证的实现）

1. **抄上游的实现，别自己猜协议** —— 但**只抄协议层**（端点、字段名、请求头、
   签名算法），适配器层自己写（上游的依赖树 `openai-compat` / `llm-error-compat` /
   `catalog-broadcast` / `model-catalog` 在本机 bundle 里往往没固化）。
2. **把上游的「实测坑」注释一并抄过来** —— 那些是踩出来的，比代码本身值钱。
   例如 autoclaw 的：`X-Version` 必带（缺它 → 500 空 body）、鉴权走 `X-Authorization`、
   首条 system 要精确等于白名单前缀、思考档位是顶层 `reasoning_effort`、
   refresh 响应带 `Bearer ` 前缀、签到前必须先 refresh。
3. **字节级提取凭据时不要用文本正则** —— leveldb/IndexedDB 块头夹着不可打印字节，
   `[^ -~]` 会把它们吃掉 ⇒ token 变短、签名不对 ⇒ 上游回「用户不存在」这种
   极具误导性的错误。签名若是 **base64 文本**（不是原始二进制），
   按「32 字节」切会切坏它。

### 适配器层（对照上面 9 条契约）

4. `providerInfo(provider)` → `{ id: provider, name: '非空' }`（id 必须原样保留）。
5. `listModels(provider)` → 每条带 `provider` / `id` / `name`。
6. `resolveModel(provider, model, signal)` → 带 `provider` / `id` / `name` /
   `context.contextWindow` / `defaultMaxTokens`，要档位就加 `reasoning`。
7. `stream(options)` → 产出的 chunk 严格按 ① 的三种形状，**每种 block 独立 index**（②）。
8. 工具定义用 `normalizeTool` 兼容两种形态（⑤）。
9. 注册成功后广播 `llm/adapters-updated`（⑦）；目录加缓存（⑨）。

### 接线层

10. 插件导出 `export const inject = ['credentials', 'commands', 'llm']`（⑥）。
11. 让位靠查 llm 注册表，不靠第三方插件在不在（⑧）。
12. **凭证获取**：网页登录态类 → root 抓容器 cookie / localStorage；
    短信验证码类 → 纯 HTTP 发码+登录脚本（不需要浏览器）。
13. **token 续签**：access_token 有寿命的（autoclaw 2 小时、monkeycode 看上游），
    续签要挂在**真正需要它的地方**（采集 + 推理），
    别只挂在签到链路上——摘掉签到时很容易把续签一起摘掉。

### 验证（每一步都用引擎自己的代码验，不要只看「没报错」）

14. 目录：`await llm.listModels(provider)` 走引擎的校验（`provider` 字段、
    id 不重复）。
15. 模型信息：`await llm.resolveModelInfo(provider, id)` 走 `normalizeModelInfo`。
16. 流：用引擎的 `AssistantStreamAccumulator` 收一遍（验 chunk 形状），
    再用 `BlockAssembler.assembled()` 看**最终组装出的块**（验 index 分配）——
    「有 chunk」不等于「组装出独立的正文块」。
17. 真打一次上游（带工具），看 `finish_reason` 与工具参数。

---

## 0.7.x · autoclaw 余额逐批次到期分档（2026-12-29）

**问题**：面板有「到期分档」展示（trae 那 33 笔就是），但 autoclaw 只返回聚合余额
（`total_balance` + 四个桶）——钱包接口**不告诉哪批快过期**。而 autoclaw 的积分是
「新用户 7 天连续发放 + 批次统一到期」，临期信息是这个渠道的核心。

**数据源**：`GET /agent-assetmgr/api/v1/ledgers_std?asset_type=point&wallet_type=all&page_size=100&flow_direction=all`
（有界翻页，5 页 / 15s 预算；`flow_direction=all` 才能同时取回 debit / expire）。

**净额口径**（`parseAutoclawLedgerBatches`）：
- credit（发放，正）· debit（消耗，负）· expire（过期，负）**三种都参与**——
  只累加发放是错的（消耗后批次和 ≠ 钱包总额，守恒恒不成立 ⇒ 分档永不出现）；
- 实测 debit / expire 条目**同样带 `wallet_expires_at`** ⇒ 消耗能精确归入批次；
- 负 credit 丢弃（冲正/退款）；净额 ≤ 0 或已过期的批次丢弃；无到期日的进永久桶；
- **批次名只取 credit 的描述**（debit/expire 的描述是用途，拿来当名字会显示
  「Auto 模型消耗积分 9904 分」）；并裁掉描述尾部的金额后缀（「… +10000」）。

**接线**：`fetchCredit` 的 autoclaw 分支 → 拉流水 → 解析批次 →
**守恒校验**（批次净额合计与钱包 amount 误差 < 0.01 才用拆笔，否则退回整笔）→
返回 `packs: [{amount, expiresAt, note}]`，采集器逐笔记账、面板按到期分档。

**实测**：钱包 9904（奖励积分桶）· 流水 27 条（1 credit + 26 debit）·
批次 1 个「新用户积分发放（第 1/7 天）」9904 分 @ 2027-01-05 14:26:28 · **守恒 ✓**。

**顺带**：钱包桶按**数组**解析（`public_wallet_type` / `display_name` / `balance`），
不是对象——原按 `raw.wallets[key]` 取永远取不到（这轮一并修）。

---

## 0.7.x · 积分表每日小额折叠（2026-12-29）

**问题**：表格组件硬上限 50 行（`tableRowsMax`）。30 天积分表 80 行里有 72 行是
trae 的每日额度（3 个号 × 30 天，每天 50/100 分逐日到期）——按到期日排序后
前 50 行全被它占满，到期更晚的 autoclaw（01-05 · 9904）和 lingxi（01-25）被截掉。

**修法**（`buildData` 积分表段）：
- 同一账号 30 天内「金额 ≤ `DAILY_FOLD_MAX`(100)」的笔 ≥ `DAILY_FOLD_MIN`(3) 时
  合成一行：到期列 `最早→最晚`（如 `12-30→01-28`），积分列 `合计（N 笔）`；
- 大额笔仍逐笔；未达 3 笔的小额笔也逐笔；
- 折叠行 `expiresAt` = 最早到期，参与原来的排序（到期日升序 · 同天按渠道 · 再按账号）。

**实测（真实快照）**：80 行 → **21 行**（trae 3 个号各 30 笔 → 3 行折叠行；
trae 大额 12-30 的 1399/1500、12-31 的 500 等逐笔；loomy 3 · autoclaw 1 · lingxi 8）。
autoclaw 与 lingxi 都在 50 行以内，**全部渠道可见**。

**脚注同步**：`同一账号 100 分及以下的每日小额合并为一行（到期列 最早→最晚，积分列 合计+笔数）`。

---

## 0.7.x · autoclaw 补齐四个缺口（2026-12-29）

对比上游后确认的四处，一次性补齐：

### 1. 消息序列化对齐引擎（**多轮工具调用不再丢块**）

旧 `serializeMessages` 只认 `{type:'text'}` / `{type:'image_url'}`：
引擎的 `ContentBlock[]` 里 **tool-call 块 / role=tool 消息 / image 块全被丢**。
新实现按 OpenAI chat 形状转：

| 引擎消息 | 发到上游 |
|---|---|
| user（text + image） | `content` 字符串；有图 → `[{type:'text'}, {type:'image_url', url:dataURL}]` |
| assistant（text + tool-call） | `content` + `tool_calls:[{id,type:'function',function:{name,arguments}}]` |
| `role:'tool'`（toolCallId） | `{role:'tool', tool_call_id, content}` |
| tool 结果里有图 | 额外补一条 user 图片消息 |
| system / developer | system |
| reasoning 块 | 不回传 |
| `tool-result` 块（旧 Anthropic 形状） | 拆成独立 tool 消息 |

### 2. 图片真正内联（之前传图直接 400）

- `collectAutoclawImages` 收集 image 块（递归 tool-result）；
- 模型不支持 image → `UNSUPPORTED_CONTENT`；readImage 未接/读不到 → 明确报错，**不静默丢图**；
- `readImage(ref)` → `Buffer.from(data).toString('base64')` → data URL；
- `local-mkbz-llm` 给 autoclaw 接线传了 `readImage`（与 monkeycode/baizhi 同一个）。
- **实测**：mock 走通 `data:image/png;base64,...`。

### 3. max_tokens 夹取

上游硬下限 **10000**（更小回 406）、上限 **131072**（更大回 400）。
`clampAutoclawMaxTokens(requested, modelMax)`：`[10000, min(modelMax, 131072)]`；
没给就不发这个字段。**实测真实上游**：maxTokens 500 → 发 10000 → 正常返回「收到」。

### 4. 错误分类

`autoclawErrorCode(status, text)` 按引擎 `LLM_FAILURE_CODES` 映射（**先额度后认证**，上游注明的顺序）：

- 报文含 `insufficient|quota|balance|积分不足|余额不足|额度不足` → `QUOTA`
- 401/403 / `unauthorized|token expired|未登录|用户不存在` → `AUTH`
- 429 → `RATE_LIMIT`；400/406/422 → `INVALID_REQUEST`；5xx → `SERVER`；其余 `UNKNOWN`
- 请求异常：`AbortError` → `ABORTED`；timeout → `TIMEOUT`；其余 → `TRANSPORT`
- LlmError 带 `{ status }` 事实。

**实测** 402/积分不足→QUOTA、403/用户未登录→AUTH、429→RATE_LIMIT、400→INVALID_REQUEST。

---

## 0.7.x · 长条通知跟随当前模型渠道 + 账号（2026-12-29）

**需求**：选了 loomy 的模型 → 长条显示 loomy 的积分；选 trae → 显示 trae 的积分；
账号也跟着变（显示该渠道「当前会用来推理的账号」）；该渠道 30 天内没有到期额度 → 回退默认（最早到期那笔）。

**实现**：
- `currentModelSelection(sessionId)`：`PLUGIN_CTX.get('agents', false)?.get(sessionId)?.model?.current()` → `{provider, model}`；
- `currentAccountOf(provider, model)`：channel-pack → `accountPool.getAvailableAccount`（与适配器取号同口径），
  失败回退 state.json 账号数组顺序里第一个启用的；mkbz → 账号顺序文件第一个启用号；灵犀 → `lingxi.json.activeAccount`；
- `buildText(locale, target)`：按 provider 筛 `snapshot.grants` 里 30 天内到期的（`expiresAt>0 && daysLeft<=WINDOW_DAYS`），
  能定位账号就只取该账号的；否则取该渠道的；没有则回退原默认（`groupGrants()` 最早到期那笔）；
- 文案加入账号昵称（`渠道 账号 日期 · 金额分`），24 字放不下依次降级：全名+账号 → 简称+账号 → 简称 → 日期+金额；
- 模型切换即时刷新：监听 `ctx.on('session/event')`，`event.type === 'model/selection'` 时调当前 `stripPush()`；
- `groupGrants(grants = snapshot.grants)` 泛化（可按子集分组）。

**实测**（test host）：loomy → `Loomy 风与光 12-30 · 3968分`；trae → `TRAE 12-30 · 1499分`；
autoclaw → `AutoClaw 01-05 · 9899分`；lingxi → `WPS 灵犀 01-26 · 252分`；无模型/其它会话 → 默认 `Loomy (讯飞) 12-30 · 1.4万分`。

---

## 0.7.x · 长条：无 30 天数据时显示该渠道实际积分、无到期日不写日期（2026-12-29）

**改前**：当前模型渠道 30 天内没有到期额度（如 buddy / raccoon / monkeycode / qwenwork 等长期额度）→ 回退默认（最早到期的第一个渠道）。

**改后**（用户要求）：
- 该渠道 30 天内没有到期 → 用**该渠道全部实际积分**（含长期 expiresAt=0 / 超 30 天）而不是别人家；
- **没有到期时间（expiresAt=0）就不写日期** —— 不再显示「无到期日 / no-expiry」：
  `CodeBuddy · 410分`、`Raccoon · 5017分`、`MonkeyCode 风与光 · 9568分`；
- 渠道连一分都没有（无正数 grants）→ 仍回退默认（最早到期那笔）。

**实测**（test host）：loomy → `Loomy 风与光 12-30 · 3968分`；buddy → `CodeBuddy · 410分`；
raccoon → `Raccoon · 5017分`；qwenwork → `千问办公 · 5分`；monkeycode → `MonkeyCode 风与光 · 9568分`。

**改二（2026-12-29）**：0 分渠道不回退 —— 该渠道 30 天内没正数到期、但本身有 0 分（codearts / minimax / baizhi 等）
也照实显示「渠道 · 0分」；`groupGrants(chosen.list)` 不再 filter(amount>0)。只有**不是本插件渠道**的 provider 才回退默认。
实测：codearts → `CodeArts · 0分`；minimax → `MiniMax Code · 0分`；baizhi → `百智云 · 0分`；
deepseek-account（非本插件渠道）→ 默认 `Loomy (讯飞) 12-30 · 1.4万分`。

---

## 0.7.x · 长条「最后一条通知」缓存（2026-12-29）

**问题**：重启后长条重挂载时，当前会话的模型选择（`agents.get(sessionId).model.current()`）还没就绪 →
算出来是默认渠道，用户看到的是默认通知而不是他选中的渠道。

**改法**（用户要求「读最后一条长条通知的缓存，加载完再后台加载」）：
- 每次算出长条文案就写 `~/.dsh/channel-hub/strip-last.json`（`{text,tone,at}`）；
- strip 挂载时**先 emit 缓存**（回放最后一条），再 `void push()` 后台计算最新；
- 算的时候如果 `sel === null`（模型选择还没就绪）→ **有缓存就保留缓存**（不用默认文案冲掉）；
  没缓存才走默认/加载占位（老行为）；
- 挂载后补 3 次快重试（2s / 6s / 15s），之后靠 30s tick + `model/selection` 事件；
- `sel !== null` 算出新文案 → emit + 写回缓存。

**实测**（临时 DSH_HOME + test host）：无 agents 时有缓存 → 回放 `Loomy 风与光 12-30 · 3968分`（不回默认）；
有 agents(provider=trae) → 后台算出 `TRAE (字节) 12-30 · 4699分` 并写回缓存。
