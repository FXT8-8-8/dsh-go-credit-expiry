# magicrew / autoclaw 凭据获取

## magicrew（超级麦吉 / MagiCrew）—— 全自动

1. 面板点「添加账号」→ **微信打开** `www.letsmagic.cn/login`（国际站是 `magicrew.ai/login`）；
2. 在微信里完成登录（国内站手机号/短信，国际站邮箱/OAuth）；
3. 跑脚本（root 从微信 webview 的 localStorage leveldb 读 JWT + 组织码，自动建/更新凭据）：

```
node refresh-magicrew.mjs            # 国内站
node refresh-magicrew.mjs intl       # 国际站
```

4. 重启引擎（或等采集轮）→ 面板认领、采余额、签到可用。

原理：微信内置浏览器的 localStorage 落在 leveldb（root 可读），记录形态
`_https://<origin>\x00\x01<name>` → `{"key":"authorization","value":"eyJ…"}` +
`{"key":"organizationCode","value":"…"}`，按 origin 配对后写凭据。
国际站**必须**有 organization_code（缺了业务 API 回 2182，本地拦下不打上游）。
组织码在网页端右上角组织切换器里，形如 `org-xxxx`。

## autoclaw（智谱清言桌面端）—— 手动（无法全自动）

国内站走短信登录（桌面客户端），国际站走 Z.ai OAuth —— 登录态**不经过浏览器**，
root 也抓不到（localStorage/cookie 里都没有）。手动贴 token：

```yaml
refs:
  AUTOCLAW_ACCOUNT_XXXXXXXX: '{"access_token":"<token>","device_id":"<可选>","nickname":"<昵称>"}'
  # 国际站： AUTOCLAWINTL_ACCOUNT_XXXXXXXX 前缀
```

`access_token` 从桌面客户端开发者模式或 OAuth 回调取；`device_id` 可省（脚本随机造）。

## monkeycodeintl —— 全自动

面板点「添加账号」→ 微信打开 `monkeycode-ai.net/login` → 登录 →
`node refresh-monkeycode.mjs intl`（root 抓 cookie、按 .net 域过滤、自动建凭据）。

## 写完之后的动作

凭据落盘后**重启引擎**（或等采集轮），面板就会认领账号、采余额、签到按钮可用。
magicrew 签到 = 登录积分（国内 +200/天、国际 +50/天），autoclaw 签到 = 每日额度。
