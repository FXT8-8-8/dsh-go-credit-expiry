# magicrew / autoclaw 凭据获取

面板「添加账号」按钮会打开对应登录页（magicrew: letsmagic.cn/login 或 magicrew.ai/login；
autoclaw 无网页版登录入口，见下）。登录完成后，凭据在**浏览器 localStorage** 里，
cookie 抓不到 —— 按下面步骤取出，写进 `/root/.dsh/.credentials.yaml`。

## magicrew（超级麦吉 / MagiCrew）

1. 面板点「添加账号」→ 浏览器打开登录页 → 手机号/邮箱登录成功；
2. 浏览器地址栏访问（登录态在）：

```
javascript:void(document.title=JSON.stringify(Object.fromEntries(Object.entries(localStorage).filter(([k,v])=>k.length>40 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v)))))
```

   页面标题会显示 `{键名: JWT}`。JWT 形如 `eyJhbGciOi...三段点分`。
3. 复制那个 JWT（整串），按账号尾号建凭据键：

```yaml
refs:
  MAGICREW_ACCOUNT_XXXXXXXX: '{"jwt":"<整串JWT>","organization_code":"<组织码，没有就不写>","nickname":"<昵称>"}'
```

   - 国内站（超级麦吉）：`MAGICREW_ACCOUNT_` 前缀，`organization_code` 可省；
   - 国际站（MagiCrew）：`MAGICREWINTL_ACCOUNT_` 前缀，**必须带 organization_code**
     （缺了业务 API 回 2182「用户所在组织不存在」，本地会拦下不打上游）；
   - 组织码在网页端右上角组织切换器里，形如 `org-xxxx`。

## autoclaw（智谱清言桌面端）

国内站走短信登录（桌面客户端），国际站走 Z.ai OAuth —— 都没有纯网页登录页。
凭据是 `access_token`，从桌面客户端或 OAuth 回调里取：

1. 国内：打开 AutoClaw 桌面端 → 手机短信登录 → 开发者模式或抓包拿 `access_token`
   （形如 `eyJ...` 或长不透明串）；
2. 国际：Z.ai OAuth 授权完成后回调里的 token；
3. 写凭据：

```yaml
refs:
  AUTOCLAW_ACCOUNT_XXXXXXXX: '{"access_token":"<token>","device_id":"<可选>","nickname":"<昵称>"}'
  # 国际站： AUTOCLAWINTL_ACCOUNT_XXXXXXXX 前缀
```

`device_id` 可以不写（脚本随机造），写了就固定（风控视角更干净）。

## 写完之后的动作

凭据落盘后**重启引擎**（或等采集轮），面板就会认领账号、采余额、签到按钮可用。
magicrew 签到 = 登录积分（国内 +200/天、国际 +50/天），autoclaw 签到 = 每日额度。
