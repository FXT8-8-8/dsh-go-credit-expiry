/**
 * 渠道注册表 —— **唯一名单来源**。
 *
 * ## 为什么要有这个文件
 *
 * 2026-12-13 之前，同一个渠道的元信息散在 **6 份独立名单** 里：
 *
 * | 名单 | 位置 | 内容 |
 * |---|---|---|
 * | `COLLECT_GROUP` | index.js | provider → 采集组 |
 * | `GROUP_SOURCES` | index.js | 采集组 → provider[] |
 * | `PROVIDER_LABEL` | index.js | provider → 长名 |
 * | `PROVIDER_SHORT` | index.js | provider → 短名 |
 * | `PROVIDER_ICON` | index.js | provider → 图标 |
 * | `CARD_ORDER` | index.js | 面板卡片顺序 |
 * | `CHECKIN_PROVIDERS` | index.js | 能签到的集合 |
 * | `LOGIN_OPTIONS` | index.js | 能登录的列表 |
 * | `AUTO_CHECKIN_PROVIDERS` | channel-pack/index.js | 后端自动签到白名单 |
 *
 * 加一个渠道要改 5~6 处，漏一处就出现「卡片有、签到没有」或「采集了、面板不显示」
 * 这类难查的半残状态。本文件把这一切收成**一张表**：一行一个渠道，其余全部生成。
 *
 * ## 表里每一列的含义
 *
 * - `label`   长名（渠道卡标题、日志）
 * - `short`   短名（输入框上方长条，24 字上限）
 * - `icon`    行首图标
 * - `group`   采集组（决定用哪个采集函数、并发怎么排）
 * - `collect` 是否参与余额采集。**与 `group` 不同**：一个渠道可能挂在某个采集组下
 *   但实际不采集（如 workbuddy/zcode 走 channel-pack 的池，但余额不由本插件采）。
 *   原实现里这是靠手工维护第二份名单实现的，漏一个就会「采集了、面板不显示」或反过来。
 * - `checkin` 可签到（手动「全部领取」）
 * - `autoCheckin` 进后端自动签到白名单
 * - `login`     登录方式：`browser` / `device-code` / `sms` / `null`（null = 不进登录入口）
 * - `loginName` 登录入口上的显示名（如 buddy 显示 `Buddy`，而 label 是 `CodeBuddy (腾讯)`）
 * - `card`    面板卡片顺序（数字越小越靠前；`null` = 不在面板显示）
 *
 * @module local-credit-expiry/core/channels
 */

/**
 * 渠道定义。**新增渠道只改这一处。**
 *
 * ⚠️ 顺序即默认卡片顺序；`card` 显式给出时才覆盖。
 * @type {Record<string, {label:string, short:string, icon:string, group:string, checkin?:boolean, autoCheckin?:boolean, login?:string|null, card?:number}>}
 */
export const CHANNELS = {
  // ── 模型接入侧（千问办公 + 魔桥）────────────────────────
  qwenwork: {
    label: '千问办公', short: '千问', icon: 'chat', group: 'qwenwork',
    login: null, card: 0,
  },
  'qwenwork-intl': {
    label: '千问办公·国际', short: '千问·国际', icon: 'globe', group: 'qwenwork',
    login: null, card: 1,
  },
  meoo: {
    label: 'Meoo 秒悟', short: 'Meoo', icon: 'coin', group: 'meoo',
    login: null, card: 2,
  },
  lingxi: {
    label: 'WPS 灵犀', short: '灵犀', icon: 'summary', group: 'lingxi',
    // 能手动签到，但**不进后端自动签到白名单**：灵犀由本插件本地直连签到
    // （localProviders 里手动补的），走后端白名单会导致重复签或漏签。
    checkin: true, autoCheckin: false, login: null, card: 3,
  },
  scnet: {
    label: 'SCNet', short: 'SCNet', icon: 'cloud', group: 'lingxi',
    login: null, card: 4,
  },

  // ── 渠道池（channel-pack）──────────────────────────────
  // ⚠️ 以下顺序即 GROUP_SOURCES['channel-pack'] 的顺序，**必须与采集行为一致**：
  // 部分采集时整组替换，顺序影响哪些渠道的旧数据先被覆盖。
  // 顺序依据：原实现 `GROUP_SOURCES['channel-pack']` 的字面顺序，不能随意改动。
  raccoon: {
    label: 'Raccoon (商汤)', short: 'Raccoon', icon: 'account', group: 'channel-pack',
    collect: true, checkin: false, autoCheckin: false,
    login: 'browser', loginName: 'Raccoon', loginOrder: 4, card: 11,
  },
  loomy: {
    label: 'Loomy (讯飞)', short: 'Loomy', icon: 'sparkle', group: 'channel-pack',
    collect: true, checkin: false, autoCheckin: false,
    login: 'browser', loginName: 'Loomy', card: 10,
    loginOrder: 6,
  },
  qodercn: {
    label: 'Qoder (中国版)', short: 'Qoder', icon: 'model', group: 'channel-pack',
    // 2026-12-19：Qoder 官方已下架每日签到活动（claim 接口 404、活动列表无 CLAIM_BENEFIT），
    // 不再支持签到：面板不显示「一键领取」，「全部领取」与「自动签到」也不包含它。
    // 余额采集、账号行、渠道卡不受影响。
    collect: true, checkin: false, autoCheckin: false,
    login: 'browser', loginName: 'Qoder', card: 9,
    loginOrder: 3,
  },
  trae: {
    label: 'TRAE (字节)', short: 'TRAE', icon: 'terminal', group: 'channel-pack',
    collect: true, checkin: true, autoCheckin: true,
    login: 'browser', loginName: 'Trae', card: 8,
    loginOrder: 5,
  },
  codearts: {
    label: 'CodeArts', short: 'CodeArts', icon: 'code', group: 'channel-pack',
    collect: true, checkin: true, autoCheckin: true,
    login: 'browser', loginName: 'CodeArts', card: 5,
    loginOrder: 1,
  },
  buddy: {
    label: 'CodeBuddy (腾讯)', short: 'CodeBuddy', icon: 'chat', group: 'channel-pack',
    collect: true, checkin: true, autoCheckin: true,
    login: 'browser', loginName: 'Buddy', card: 6,
    loginOrder: 0,
  },
  lobsterai: {
    label: 'LobsterAI (有道)', short: 'LobsterAI', icon: 'bot', group: 'channel-pack',
    collect: true, checkin: true, autoCheckin: true,
    login: 'browser', loginName: 'Lobster', card: 12,
    loginOrder: 2,
  },
  minimax: {
    label: 'MiniMax Code', short: 'MiniMax', icon: 'sparkle', group: 'channel-pack',
    collect: true, checkin: true, autoCheckin: true,
    login: 'device-code', loginName: 'MiniMax', card: 13,
    loginOrder: 7,
  },
  // 池渠道但不参与本插件采集与面板展示（与 Channel Pack 内部定义一致）
    workbuddy: {
    label: 'WorkBuddy', short: 'WorkBuddy', icon: 'chat', group: 'channel-pack',
    // 池渠道但本插件不采余额、面板也不展示（与 Channel Pack 内部的定义一致）
    collect: false, checkin: false, autoCheckin: false, login: null, card: null,
  },

  // ── 本地直连（不经 /api/jet-hub）───────────────────────
  monkeycode: {
    label: 'MonkeyCode', short: 'MonkeyCode', icon: 'bot', group: 'mkbz',
    checkin: true, autoCheckin: false, login: null, card: 14,
  },
  baizhi: {
    label: '百智云', short: '百智云', icon: 'cloud', group: 'mkbz',
    checkin: false, autoCheckin: false, login: null, card: 15,
  },

  // ── 仅在模型目录出现、本面板不展示也不采集的渠道 ────────
  zcode:       { label: 'ZCode (智谱)', short: 'ZCode', icon: 'code',       group: 'channel-pack', collect: false, login: null, card: null },
  cline:       { label: 'Cline', short: 'Cline', icon: 'terminal', group: 'channel-pack', collect: false, login: null, card: null },
  gemini:      { label: 'Gemini Code Assist', short: 'Gemini', icon: 'sparkle', group: 'channel-pack', collect: false, login: null, card: null },
  officeace:   { label: 'OfficeAce', short: 'OfficeAce', icon: 'bot', group: 'channel-pack', collect: false, login: null, card: null },
  astudio:     { label: 'AStudio', short: 'AStudio', icon: 'code',       group: 'channel-pack', collect: false, login: null, card: null },
  autoclaw:    { label: 'AutoClaw', short: 'AutoClaw', icon: 'bot',        group: 'channel-pack', collect: false, login: null, card: null },
  magicrew:    { label: 'Magicrew', short: 'Magicrew', icon: 'sparkle',   group: 'channel-pack', collect: false, login: null, card: null },
}

/** 全部渠道 id。 */
export const CHANNEL_IDS = Object.keys(CHANNELS)

/** `provider → 长名`（替代 PROVIDER_LABEL）。 */
export const PROVIDER_LABEL = Object.fromEntries(CHANNEL_IDS.map((id) => [id, CHANNELS[id].label]))

/** `provider → 短名`（替代 PROVIDER_SHORT；长条用）。 */
export const PROVIDER_SHORT = Object.fromEntries(CHANNEL_IDS.map((id) => [id, CHANNELS[id].short]))

/** `provider → 图标`（替代 PROVIDER_ICON）。 */
export const PROVIDER_ICON = Object.fromEntries(CHANNEL_IDS.map((id) => [id, CHANNELS[id].icon]))

/** 面板卡片顺序（替代 CARD_ORDER）：只含 `card !== null` 的渠道，按 card 升序。 */
export const CARD_ORDER = CHANNEL_IDS
  .filter((id) => CHANNELS[id].card !== null && CHANNELS[id].card !== undefined)
  .sort((a, b) => CHANNELS[a].card - CHANNELS[b].card)

/** 可手动签到的渠道（替代 CHECKIN_PROVIDERS）。 */
export const CHECKIN_PROVIDERS = new Set(CHANNEL_IDS.filter((id) => CHANNELS[id].checkin === true))

/**
 * 进后端自动签到白名单的渠道（替代 `AUTO_CHECKIN_PROVIDERS`）。
 *
 * ⚠️ 与 `checkin` 是两件事：MonkeyCode / 灵犀能手动签到，但由**本插件直连**领，
 * 不走后端 `usage.autoCheckin`（见 index.js 的 localCheckin 逻辑）。
 */
export const AUTO_CHECKIN_PROVIDERS = CHANNEL_IDS.filter((id) => CHANNELS[id].autoCheckin === true)

/** 可登录渠道（替代 LOGIN_OPTIONS）。 */
export const LOGIN_OPTIONS = CHANNEL_IDS
  .filter((id) => CHANNELS[id].login !== null && CHANNELS[id].login !== undefined)
  .map((id) => [id, CHANNELS[id].loginName ?? CHANNELS[id].label, CHANNELS[id].loginOrder ?? 99])
  .sort((a, b) => a[2] - b[2])
  .map(([id, name]) => [id, name])

/**
 * `provider → 采集组`（替代 COLLECT_GROUP）。
 * 不在表里的 provider 返回 `undefined`，调用方按「无采集器」处理。
 */
export const COLLECT_GROUP = Object.fromEntries(CHANNEL_IDS.map((id) => [id, CHANNELS[id].group]))

/** 采集组列表（固定顺序，决定了采集并发与日志顺序）。 */
export const COLLECT_GROUPS = ['meoo', 'lingxi', 'qwenwork', 'channel-pack', 'mkbz']

/**
 * `采集组 → provider[]`（替代 GROUP_SOURCES）。
 *
 * 由 `group` **加** `collect` 两个字段反向生成，不再手工维护第二份名单。
 *
 * ⚠️ 必须**同时**过滤 `collect`：只按 `group` 过滤会把 workbuddy / zcode 这些
 * 「挂在 channel-pack 组下但本插件不采」的渠道算进去，与原名单不一致，
 * 部分采集时就会「整组替换」把没采到的渠道数据清掉。
 */
export const GROUP_SOURCES = Object.fromEntries(
  COLLECT_GROUPS.map((g) => [
    g,
    CHANNEL_IDS.filter((id) => CHANNELS[id].group === g && CHANNELS[id].collect !== false),
  ]),
)

/** 某渠道的长名；未知渠道回退成 id 本身（不要显示 undefined）。 */
export const labelOf = (id) => CHANNELS[id]?.label ?? String(id ?? '')

/** 某渠道的短名；未知渠道回退成长名。 */
export const shortOf = (id) => CHANNELS[id]?.short ?? labelOf(id)

/** 某渠道是否在面板展示。 */
export const isCardChannel = (id) => CHANNELS[id]?.card !== null && CHANNELS[id]?.card !== undefined