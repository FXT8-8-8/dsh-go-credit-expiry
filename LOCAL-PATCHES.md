# 本机本地补丁（未提交）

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
