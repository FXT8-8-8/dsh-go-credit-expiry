# 本机本地补丁（未提交）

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
