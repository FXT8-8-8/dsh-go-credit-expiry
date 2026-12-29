# magicrew / autoclaw / monkeycode 凭据获取

> ⚠️ 只覆盖**国内站**。国际版（monkeycodeintl / magicrewintl / autoclawintl）
> 实测必须挂代理才能连通（`monkeycode-ai.net` 直连 ConnectTimeout），
> 已整站摘除（2026-12-29）。

## monkeycode（国内）—— 全自动

1. 面板点「添加账号」→ 微信打开 `monkeycode-ai.com/login`；
2. 登录；
3. 跑脚本（root 从微信/Via 容器抓 `monkeycode_ai_session` cookie，按 host 过滤
   ——国内站 `.com`、不碰别的站，换 `oma_` token，自动建/更新凭据）：

```
node refresh-monkeycode.mjs
```

4. 重启引擎（或等采集轮）→ 面板认领、采余额、签到可用。

## magicrew（超级麦吉）—— 半自动

1. 面板点「添加账号」→ 微信打开 `www.letsmagic.cn/login`；
2. 登录（手机号 + 短信验证码）；
3. 跑脚本（root 读浏览器 localStorage 的 leveldb → 提取 JWT）：

```
node refresh-magicrew.mjs
```

4. 重启引擎 → 面板认领。

原理：浏览器 localStorage 落在 leveldb（root 可读），记录形态
`_https://<origin>\x00\x01<name>` → `{"key":"…","value":"eyJ…"}`。
实测 Via 的键名是 `auth_token`（值是**裸 JWT**，不是上游文档的 `"authorization"`+JSON 包装），
且 JWT 首字节 `e` 会被 leveldb 块头吃掉 —— 脚本按实测形态解析。

⚠️ **当前状态**：JWT 提取成功，但上游业务 API 回 `code 2155 用户不存在`
（国内外两个 host 都试过）。疑似 Via 里那条记录属于同源的 `a.12300.top` 服务，
真正 magicrew 的会话未定位到 —— 这条链路**尚未打通**。

## autoclaw（智谱）—— 手机号验证码，手机上直接做

autoclaw 的登录是**纯 HTTP 短信验证码**，不是网页 OAuth ⇒ 不需要浏览器、
不需要桌面端，脚本在手机上就能跑完：

```
node login-autoclaw.mjs <11位手机号> --send-only    # 只发验证码
node login-autoclaw.mjs <11位手机号> <验证码>        # 发码 + 登录 + 写凭据
```

流程：`POST /userapi/v1/agent-send-code` → 收短信 → `POST /userapi/v1/agent-login`
→ 写出 `AUTOCLAW_ACCOUNT_<8位大写>` 凭据 → 重启引擎 → 面板认领。

凭据内容：`access_token` / `refresh_token` / `expires_at` / `device_id` / `nickname`。
`device_id` 每次登录新生成（风控视角更干净；不要复用别家的）。

已实测：发码端点 HTTP 200 业务码 SUCCESS（用测试号会被限流
`630101 获取验证码过于频繁` —— 说明请求真到了短信网关）。

## 写完之后的动作

凭据落盘后**重启引擎**（或等采集轮），面板就会认领账号、采余额、签到按钮可用。
magicrew 签到 = 登录积分（+200/天），autoclaw 签到 = 每日额度。
