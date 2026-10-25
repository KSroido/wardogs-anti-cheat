"use strict";

// src/shared/config.ts
var CONFIG = {
  /** 玩家初始业力 */
  initialKarma: 100,
  /** 业力 <= 该值时进入踢出队列 */
  kickThreshold: 0,
  /** 规则求值语义：all = 全部规则累加扣分；short-circuit = 最上面的规则命中即停 */
  ruleSemantics: "all",
  /** 改名检测窗口（分钟） */
  renameWindowMinutes: 30,
  /** VAC 缓存（毫秒） */
  vacCacheTtlMs: 1e3 * 60 * 60 * 6,
  /** VAC 重查间隔（毫秒）：新玩家或超过该间隔才查 Steam */
  vacRecheckMs: 1e3 * 60 * 60 * 24,
  /**
   * `kills.distance_m` 的**单位校正系数**：2026-10-23 起 `toMeters()` 已按厘米 ÷100 修正
   * （前端核对：raw 29386.1 → 面板 294 m），库里存的就是**真实米数** → 这里 = 1。
   * 历史行已由 `migrations/0018_rescale_kill_distance.sql` ×10 补齐。
   */
  dbDistanceScale: 1,
  /**
   * 长距离击杀规则**只管这三把步枪**（AK74M / M4 / WEPN_029，WEPN_029 疑似 GALI）。
   * 其它武器一律不参与 —— **狙击枪（SR_04 / SV98 / Mosin / MK22 / SKS 等）明确排除**，
   * 它们 300~900 m 击杀是正常玩法。2026-10-23 用户确认。
   */
  longShotWeapons: ["Id.Item.AK74M", "Id.Item.M4", "Id.Item.WEPN_029"],
  /** 长距离击杀命中扣多少业力（两条规则各扣一次） */
  longShotAmount: 50,
  /**
   * 规则一：**一局内** ≥ `longShot2Count` 次 距离 ≥ `longShot2DistanceM` 米的击杀 → 扣 `longShotAmount`。
   * 阈值取实测 1% 误报档（1339 个「玩家×局」样本：≥2 次 ≥156 m 占 1.05%），这里取整到 180 m 更保守。
   */
  longShot2Count: 2,
  longShot2DistanceM: 180,
  /**
   * 规则二：**一局内** ≥ `longShot3Count` 次 距离 ≥ `longShot3DistanceM` 米的击杀 → 扣 `longShotAmount`。
   * 实测：≥3 次 ≥138 m 占 1%；这里取 150 m。
   */
  longShot3Count: 3,
  longShot3DistanceM: 150,
  /** 逐人现金快照（`cash_snapshots`）保留天数：cron 每天清理一次更早的行。100 人 × 1 行/分钟 ≈ 14 万行/天 */
  cashSnapshotRetentionDays: 30,
  /** 判定阈值 */
  // 改名：renameWindowMinutes 窗口内改名 >= renameCountThreshold 次 → 直接扣 renameAmount
  renameCountThreshold: 3,
  renameAmount: 100,
  // Steam 封禁记录（VAC + 游戏封禁）**已不再走业力**：移到 cron 的 Steam 风险检查（region.ts），
  // 记录数 >= CONFIG.steamBanMinBans 且最近一次封禁在 CONFIG.steamBanRecencyDays 天内时**直接封禁**
  // （开关 D1 flag `region_vac`，默认关）。
  // 该检查的白名单存 D1 `settings.vacWhitelist`（只豁免这一条）。
  // 爆头率：> headshotPercentThreshold 且击杀 > headshotMinKills → 扣 headshotAmount
  // （**严格大于**：20 个人头也不触发，等于给第一条命留 5 个头缓冲 —— 2026-10-18 调）
  headshotPercentThreshold: 60,
  headshotMinKills: 20,
  headshotAmount: 100,
  // K/D：击杀 >= kdMinKills 且 K/D > kdThreshold 且爆头率 >= kdMinHeadshotPercent → 扣 kdAmount
  kdMinKills: 20,
  kdThreshold: 7,
  kdAmount: 100,
  kdMinHeadshotPercent: 40,
  // 击杀总数：击杀 > killsHighThreshold 且爆头率 > killsMinHeadshotPercent 且 K/D >= killsMinKd → 扣 killsHighAmount
  killsHighThreshold: 25,
  killsHighAmount: 100,
  killsMinHeadshotPercent: 45,
  killsMinKd: 3.5,
  // 重度疑似作弊：击杀 > severeMinKills 且 K/D >= severeMinKd 且爆头率 >= severeMinHeadshotPercent → 扣 severeAmount
  // （2026-10-18：severeMinKills 从 10 提到 15 → 要 **16 个头**才触发，别在第一条命就动手）
  severeMinKills: 15,
  severeMinKd: 10,
  severeMinHeadshotPercent: 70,
  severeAmount: 100,
  // 轻度疑似作弊：击杀 > suspectMinKills 且 K/D > suspectMinKd 且爆头率 > suspectMinHeadshotPercent → 扣 suspectAmount
  // （**三条件都是严格大于**：kills>20 / K/D>15 / HS>60 —— 2026-10-18 按「第一条命留 5 个头缓冲」调）
  suspectMinKills: 20,
  suspectMinKd: 15,
  suspectMinHeadshotPercent: 60,
  suspectAmount: 50,
  // 刷杀组合：击杀 >= extremeMinKills 且 K/D >= extremeMinKd 且爆头率 >= extremeMinHeadshotPercent → 扣 extremeAmount（默认直接封）
  extremeMinKills: 22,
  extremeMinKd: 10,
  extremeMinHeadshotPercent: 20,
  extremeAmount: 100,
  /**
   * 服务器「满人」判定阈值：当前玩家数 >= 该值才开启检测（由每分钟 cron 更新 server_full flag）。
   * 注意是 **>=**（含等于），不是 >。
   */
  serverFullThreshold: 90,
  /** 白名单玩家的初始/每局重置业力（比普通玩家多 whitelistKarma - initialKarma 的缓冲）。名单存 D1 `settings` 表（后台面板可改） */
  whitelistKarma: 150,
  /** 封禁理由（ban reason）末尾统一追加的申诉提示；留空则不追加 */
  banReasonSuffix: "\u7533\u8BC9\u8BF7\u52A0\u7FA4597583175",
  /** 封禁理由最大字符数（含后缀）。超长时截断规则明细，保证后缀一定保留 */
  banReasonMaxLength: 160,
  /**
   * 踢出/封禁时**写进 NW 的 `reason`**（NW 自带的踢出/封禁公告会把它展示给玩家）。
   * `{reason}` = 触发的规则细节（规则名 + 数值）；不想让玩家看到细节就把 `{reason}` 去掉。
   * ⚠️ 这里**不要**写申诉提示：`kickPlayer()` / `banPlayer()` 内部会统一追加 `| 申诉请加群597583175`（`banReasonSuffix`）。
   */
  kickBanReason: "\u56E0\u7591\u4F3C\u4F5C\u5F0A\u88AB\u5C01\u7981\uFF08{reason}\uFF09",
  /**
   * 我们自己的**全服公告**文案（`{name}` = 玩家名）。
   *
   * ⚠️ 和 NW 自带的踢出/封禁公告**只需开一个**，否则同一件事会播两遍。
   * 关掉我们的：D1 flag `announce_kickban='0'`（后台面板「功能开关」区，或让 NW 那边开公告）。
   */
  kickBanAnnounce: "{name}\u56E0\u7591\u4F3C\u4F5C\u5F0A\u88AB\u5C01\u7981, \u7533\u8BC9\u8BF7\u52A0Q\u7FA4",
  /**
   * Nightwatch 熔断退避（分钟）：连续命中 429 / `auth_locked_out` 时按次数取下一档，冷却期内
   * **不再往 NW 发包**（详见 `rcon.ts` 的熔断）。最后一档封顶。
   * 场景：NW 换域名后旧 JWT 作废，若不收敛，hook/cron 会每分钟狂发请求，
   * 账号很快被 NW 以「Too many failed authentication attempts」锁死（实测）。
   */
  nwBreakerBackoffMinutes: [5, 10, 20, 30],
  /** 单条 whisper 最大字符数（Nightwatch 实测：256 通过、257 返回 400；ASCII/CJK 都按字符计） */
  whisperMaxLength: 256,
  /** 欢迎播报开关：false=暂停，true=开启 */
  welcomeEnabled: true,
  /**
   * 同一赞助商两次欢迎广播的最小间隔（分钟）。0 = 不限制。
   * 欢迎播报有**两个入口**：换局瞬间（welcomeOnNewMatch）和进服选队（joinPoll 的 team 事件）。
   * 换图时全员重新选队 → 两个入口会撞在一起，不去重就是全服播两遍。
   * 取值要 >「换图到两个入口都跑完」的时间（实测 1 分钟内），留 6 分钟余量。
   */
  welcomeRepeatGuardMinutes: 6,
  /** 进服私聊开关：false=暂停，true=开启 */
  joinMessageEnabled: true,
  /**
   * 触发私聊的 feed 事件（Season 2 起用实时 `player_joined`，不再轮询 /server-log 的 team 事件）。
   * ⚠️ feed 没有单独的「选队(Picked/team)」事件 —— 触发点从「加载完选队」提前到「真·进服」，
   * 玩家在选队界面的那段时间也会收到。可接受（内容是规则须知，早发更好）。
   */
  joinEventKinds: ["player_joined"],
  /**
   * **进服私聊豁免**：这些人**不发**进服须知（joinMessages 那一堆），发之前先查：
   *   - 有效预留位 / 赞助商（vipList / welcomeList）默认豁免（自动并入，不用在这里重复加）；
   *   - 再加上这份硬编码名单（服主等）。
   * 暖服提示（warmupTipMessage）**不受这份豁免影响**（它本来就排除 VIP，见 join.ts）。
   */
  joinMessageExempt: ["76561198322901040"],
  /**
   * 进服私聊内容：按数组顺序分条发送，条与条之间间隔 joinMessageGapSeconds 秒；空数组=不发送。
   *
   * ⚠️ **平时改这个去面板**（`/dashboard` → 名单 → 「进服私聊须知」，存 D1 `settings.joinMessages`，
   * 一行一条、改完约 1 分钟生效）。这里的值只是**面板留空时的兜底**。
   */
  joinMessages: [
    "DONT atk ppl OOCZ && If you're OOCZ DONT atk ppl in CZ",
    "\u6B22\u8FCE\u6765\u5230WDCN, \u672C\u670D\u7981\u53CD\u8F7D\u5177\u5730\u96F7(\u53EF\u9614\u5251), \u5708\u5916\u7981\u6B62\u4EFB\u4F55\u653B\u51FB\u884C\u4E3A, \u5708\u5185\u7981\u6B62\u653B\u51FB\u5708\u5916\u4EBA\u5458(\u98DE\u673A\u9664\u5916), \u4EFB\u4F55\u4F4D\u7F6E\u7684fob\u5747\u5C5E\u4E8E\u5708\u5185 \u4E3E\u62A5\u9700\u8981\u5B8C\u6574\u622A\u56FE\u4F24\u5BB3\u4FE1\u606F\u548C\u5730\u56FE\u4F4D\u7F6E\u5426\u5219\u4E0D\u53D7\u7406 Q\u7FA4597583175",
    "\u6EE1\u4EBA\u5982\u9700\u6362\u8FB9\u8BF7\u52A0\u7FA4\u7528\u673A\u5668\u4EBA\u6362\u8FB9",
    "\u672C\u670D\u52A1\u5668\u53CD\u4F5C\u5F0A\u8F83\u4E3A\u4E25\u683C,\u6F0F\u5C01\u5F88\u5C11,\u516C\u5C4F\u7981\u6B62\u9274\u6302\u548C\u4EFB\u4F55\u5435\u67B6/ky/\u9020\u8C23\u884C\u4E3A,\u8FDD\u8005\u53CC\u65B9\u5747\u5C017\u65E5",
    "\u5982\u9700\u989D\u5916\u514D\u6392\u961F\u6743\u9650/\u9009\u8FB9\u6743\u9650/\u8D5E\u52A9\u670D\u52A1\u5668\u7B49\u8BF7\u52A0\u7FA4\u79C1\u804A\u7FA4\u4E3B"
  ],
  /** 进服私聊分条之间的间隔（秒）；0=连发 */
  joinMessageGapSeconds: 15,
  /** 同一玩家两次进服私聊的最小间隔（分钟）。0 = 不限制（每次进服/重进都发）；>0 可防连点/重连刷屏 */
  joinMessageCooldownMinutes: 0,
  /**
   * 同一次「加载」产生的重复事件去重窗口（分钟）。0 = 不限制。
   * 与上面的冷却不同：这条只针对**几秒内连发的第二条 team 事件**（重新选队 / 换完阵营又换回来）。
   * 一次加载两条 team 就会把整套 5 条须知重发一遍（表现为「消息连发两次」）。
   * 取 3 分钟：重新选队都在几秒内完成，而真的退服重进通常超过 3 分钟，不受影响。
   */
  joinEventRepeatGuardMinutes: 3,
  /** 进服事件超过该分钟数不再补发（worker 停机过久时避免一次性刷屏）；0 = 不限制 */
  joinMessageMaxAgeMinutes: 30,
  /** 单次 cron 最多给多少人发（防服务器重启瞬间几十人同时进服打爆子请求上限/超时）；0 = 不限制。剩余下一分钟继续 */
  joinMessageMaxPerRun: 50,
  // ---------- 管理员下线提醒 ----------
  /** 管理员下线提醒开关（编译期）；当前**关闭**。运行时可用 D1 flag `admin_leave=0` 再强制关闭 */
  adminLeaveEnabled: false,
  /** 管理员下线时的全服播报文案（监测名单存 D1 `settings.adminLeaveWatch`，后台面板可改） */
  adminLeaveAnnounce: "\u7BA1\u7406\u5DF2\u4E0B\u7EBF, \u53CD\u4F5C\u5F0A\u63D2\u4EF6\u6301\u7EED\u8FD0\u884C\u4E2D \u6709\u95EE\u9898\u8BF7\u52A0\u7FA4597583175\u53D1\u622A\u56FE\u548C\u5F55\u5C4F \u516C\u5C4F\u7981\u6B62\u9274\u6302!",
  /**
   * 同一玩家两次「下线播报」的最小间隔（分钟）。0 = 不限制。
   * 一次下线可能产生多条 leave 事件（id 不同），用这个窗口合并成只播一次。
   */
  adminLeaveRepeatGuardMinutes: 5,
  // ---------- 定时全服播报 ----------
  /** 定时播报总开关（编译期默认）；运行时可用 D1 flag `truck_notice=0` 强制关闭 */
  truckNoticeEnabled: true,
  /** 卡车规则播报文案（每 truckNoticeIntervalMinutes 分钟全服广播一次）。
   *
   * ⚠️ **平时改这个去面板**（`/dashboard` → 文案 → 「卡车规则播报文案」，存 D1 `settings.truckNotice`）。
   * 这里的值只是**面板留空时的兜底**。
   */
  truckNotice: "\u672C\u670D\u7981\u53CD\u8F7D\u5177\u5730\u96F7(\u53EF\u9614\u5251), \u5708\u5916\u7981\u6B62\u4EFB\u4F55\u653B\u51FB\u884C\u4E3A, \u5708\u5185\u7981\u6B62\u653B\u51FB\u5708\u5916\u4EBA\u5458(\u98DE\u673A\u9664\u5916), \u4E0D\u8BBE\u7F6E\u5708\u8FB9 \u6309\u7167\u6E38\u620F\u7684\u5708\u4E00\u5200\u5207 \u65E0\u5176\u4ED6\u89C4\u5219 \u6B22\u8FCE\u52A0\u7FA4\u4E3E\u62A5\u8FDD\u89C4\u884C\u4E3A(\u9700\u8981\u5168\u5C4F\u8BE6\u7EC6\u622A\u56FE/\u5F55\u5C4F\u8BC1\u636E)597583175 ",
  /** 播报间隔（分钟） */
  truckNoticeIntervalMinutes: 12,
  // ---------- 饭点提醒 ----------
  /** 饭点提醒总开关（编译期）；运行时可用 D1 flag `meal_notice=0` 强制关闭 */
  mealNoticeEnabled: true,
  /** 饭点时间点（**北京时间** `HH:MM`）：到点全服广播 `mealNotice`，每天每个点只发一次 */
  mealNoticeTimes: ["11:30", "17:30"],
  /** 饭点提醒文案 */
  mealNotice: "\u996D\u70B9\u5566~ \u7B28\u732B\u8BB0\u5F97\u5403\u996D\u54E6~",
  /**
   * 到点后的宽限分钟数：cron 可能延迟几分钟才跑，在 [点, 点+宽限) 内且当天这个点还没发过就补发。
   * 设为 1 = 只认那一分钟。
   */
  mealNoticeGraceMinutes: 5,
  // ---------- 低客流模式（时间窗 或 在线人数 触发，自动放宽 Steam/延迟限制） ----------
  /**
   * 低客流模式总开关（编译期）。命中条件（**或**）→ 切「低客流设置」：
   * 开区域黑名单、关等级/私密/无资料/VAC + 关 NW 高延迟踢；条件消失自动恢复「正常设置」。
   * 条件：① 时间窗 `[lowTrafficStartTime, lowTrafficEndTime)`（北京，可跨零点）
   *       ② **任何时候**在线人数 < `lowTrafficPlayerThreshold`
   */
  lowTrafficEnabled: true,
  /** 低客流**人数阈值**（兜底值；实际取 D1 `settings.night_mode_threshold`，面板可改）。默认 65 */
  lowTrafficPlayerThreshold: 65,
  /**
   * 退出低客流的**防抖余量**（兜底值；实际取 `settings.night_mode_exit_margin`）。
   * `0` = 严格「<65 进、≥65 出」；设 3 就是「<65 进，≥68 才出」，避免在阈值上下反复横跳。
   */
  lowTrafficExitMargin: 0,
  /** 低客流**时间窗开始**（北京时间 `HH:MM`，兜底值；实际取 `settings.night_mode_off_time`） */
  lowTrafficStartTime: "23:00",
  /** 低客流**时间窗结束**（北京时间 `HH:MM`，兜底值；实际取 `settings.night_mode_on_time`） */
  lowTrafficEndTime: "09:00",
  // ---------- 对局计分间隔（Tick）自动切换 ----------
  /** 总开关（编译期）；运行时可用 D1 flag `tick_auto=0` 关闭（面板「功能开关」里有） */
  tickAutoEnabled: true,
  /**
   * 按**北京时间**自动切换 NW 的 `scorePeriod`（对局中两次计分之间隔多少秒；NW 允许 18~30）。
   * 每段从 `hour` 点起生效，直到**下一段**的 `hour`（最后一段绕到次日 0 点）。
   * 面板「对局计分间隔」板块可以改成别的小时/秒数（存 D1 settings），这里是兜底默认值。
   */
  tickDefault: [
    { hour: 0, seconds: 30 },
    { hour: 10, seconds: 24 },
    { hour: 19, seconds: 20 }
  ],
  // ---------- 禁止武器硬规则 ----------
  /**
   * 禁止武器硬规则开关：击杀事件 cause 命中「禁止武器名单」时封禁击杀者（=使用者）。
   * **不受满人限制**。运行时可用 D1 flag `weapon_ban=0` 关闭（后台面板顶部的总开关）。
   * 注：当前所有 enforce 统一走 `kickPlayer`（即时踢出、不写 NW bans 表），见 rcon.ts。
   */
  mineBanEnabled: true,
  /**
   * 禁止武器名单的**默认值 / 兜底**。真正生效的名单存 D1 `settings.bannedWeapons`
   * （后台面板最下面的输入框可改）；面板留空时才回退到这里。
   *
   * 匹配规则：`cause` 子串，忽略大小写。已知 tag（内部 id）：
   *   - `atmine` = ATMine 反坦克地雷（`ID.Item.ATMine`）
   *   - `sr_04`  = AMR 50 狙击枪（`Id.Item.SR_04`）
   *   - `mmgl`   = MGL-40 榴弹发射器（`Id.Item.MMGL`）
   * 注意：`Launcher_04` 是 9K333 Verba（防空导弹），不是榴弹发射器，别拿它当榴弹。
   */
  mineBanKeywords: ["atmine", "sr_04", "mmgl"],
  /** 禁止武器封禁理由（写进 NW ban reason；`{reason}` = 命中的武器。**别写申诉提示**：rcon 会自动追加 `banReasonSuffix`） */
  mineBanReason: "\u56E0\u4F7F\u7528\u7981\u6B62\u7684\u6B66\u5668\u88AB\u5C01\u7981\uFF08{reason}\uFF09",
  /** 禁止武器封禁全服公告文案（`{name}` 会替换成玩家名；`announce_kickban='0'` 时完全不发） */
  mineBanAnnounce: "{name} \u56E0\u4F7F\u7528\u7981\u6B62\u7684\u6B66\u5668\u88AB\u5C01\u7981 \u52A0\u7FA4\u67E5\u770B\u7EC6\u5219+\u7533\u8BC9",
  // ---------- Steam 账户风险（区域 / 等级 / 私密 / 无资料页 / VAC+游戏封禁）----------
  // 五类**独立开关**（D1 flags，后台面板可改）：
  //   `region_country`（区域黑名单）/ `region_level`（等级过低）/ `region_privacy`（账号私密）
  //   / `region_noprofile`（未创建资料页）/ `region_vac`（VAC + 游戏封禁记录，见 steamBanMinBans）。
  //   前四个默认**开**，`region_vac` 默认**关**。
  // 前四类命中 → **永久封禁**（真 ban：`banPlayer` → POST /bans，写进 NW bans 表）；
  // `region_vac` 命中（记录数达标 **且** 最近一次封禁在 steamBanRecencyDays 天内）→ **永久封禁**。
  /** Steam 风险检查总开关（编译期）；运行时用上面的 5 个 D1 flag 分别开关 */
  regionCheckEnabled: true,
  /**
   * 白名单**回溯解封**：`settings.steamWhitelist` 里的玩家若此前已被本检查（`regionban` / `vacban`）处理过，
   * cron 每分钟自动 `DELETE /bans/{steamId}` 解封一次（幂等，已解封的标记 `reverted` 不再重复）。
   * （区域黑名单 `settings.steamBlockedCodes` 与风险白名单 `settings.steamWhitelist` 都存 D1，后台面板可改。）
   */
  steamWhitelistUnbanEnabled: true,
  /**
   * Steam 等级阈值：`level <= steamLevelBanMax` → 封禁。
   * 0 级/1 级新号（含查不到等级=跳过，不处理）。设为负数即关闭等级判定。
   */
  steamLevelBanMax: 1,
  /** 「整个账号私密」（communityvisibilitystate === 1，即资料不可见）→ 封禁 */
  steamBanPrivateProfile: true,
  /**
   * 「从未创建 Steam 个人资料页」（`GetPlayerSummaries` 的 `profilestate === 0`，常见于机器号/小号）→ 封禁。
   * 查不到（`profilestate` 缺失 = -1）→ 放过，不误伤。
   */
  steamBanNoProfile: true,
  /**
   * Steam 封禁记录**合计**阈值：`NumberOfVACBans + NumberOfGameBans >= 该值` → **永久封禁**（开关 `region_vac`）。
   * 还要同时满足 `steamBanRecencyDays` 的时效（最近一次封禁在该天数内）。
   * `<=0` 关闭这一条。
   */
  steamBanMinBans: 1,
  /**
   * 计数时**是否把游戏封禁（`NumberOfGameBans`）也算进去**。
   * `true`（默认）= VAC + 游戏封禁合并计数（`false` 时只看 `NumberOfVACBans`）。
   * ⚠️ 时效没法拆：Steam 只给账号级的 `DaysSinceLastBan`，`false` 时仍按这个「最近一次封禁」的
   * 天数判时间 —— 若最近一次是游戏封禁而 VAC 更早，会偏保守/偏松，请知悉。
   */
  steamBanCountGameBans: true,
  /**
   * VAC 墙**时效**（天）：Steam `DaysSinceLastBan`（账号**最近一次**封禁距今多少天，VAC 与游戏封禁共用
   * 这一个值 —— Steam 不提供逐条封禁的时间）**超过**该天数 → 视为过期，整条不管（不封、不上报联合库）。
   * 600 = 只咬最近 600 天内被 Steam 封过的账号。`<=0` 关闭时效过滤（任何年代的封禁都算）。
   * 注：Steam 查不到数据时拿不到天数，按「最近」处理，但此时记录数也是 0，不会命中。
   */
  steamBanRecencyDays: 600,
  /** `region_vac` 命中时的**封禁**理由（末尾由 `banPlayer` 自动追加 `banReasonSuffix`） */
  vacBanReason: "\u68C0\u6D4B\u5230steam\u5C01\u7981\u8BB0\u5F55\uFF08VAC/\u6E38\u620F\u5C01\u7981\uFF09\u4E3A\u4E86\u5C40\u5185\u5176\u4ED6\u73A9\u5BB6\u4F53\u9A8C\u5DF2\u81EA\u52A8\u5C01\u7981",
  // ---------- 联合 Ban（wardogs-ban-share）----------
  /** 总开关：在线玩家对照联邦库（运行时可被 D1 flag `banshare_enforce='0'` 关掉） */
  banshareEnabled: true,
  /** 联邦库 API base；身份是 Worker secret `BAN_SHARE_KEY`（wdb_…），这里不放密钥 */
  banshareBase: "https://wardogs.ksroido.art/api/ban-share/v1",
  /**
   * 默认只对这几类 reason 动手（D1 `settings.banshare_reasons` 可覆盖，逗号分隔，例：`cheat,racism`）。
   * 其它 reason 当情报，不处置 —— 联盟名单是提示，不是判决。
   */
  banshareDefaultReasons: ["cheat"],
  /** 踢出理由模板，`{reason}` 换成联邦库里的 reason key（如 `cheat`） */
  banshareKickReasonTemplate: "\u6765\u81EA\u793E\u533A\u670D\u8054\u5408\u53CD\u4F5C\u5F0A\u6570\u636E: {reason}",
  /** 同一玩家在多少分钟内不重复踢（防止重进→再踢的刷屏） */
  banshareKickCooldownMinutes: 30,
  /** 单次批量查询的 steamId 上限（API 限制 50） */
  banshareBatchSize: 50,
  /**
   * 是否把「区域/等级/私密/无资料」这类 Steam 风险**永久封**也上报联合库。
   * 默认关：这类判定误伤率比 VAC 高，只在本服生效；VAC/游戏封禁合计 >= 阈值的仍然上报。
   * 运行时可被 D1 flag `banshare_report_region='1'` 打开（不用改代码）。
   */
  banshareReportRegionBans: false,
  // ---------- 好友排查（GET /friends）----------
  /**
   * 好友列表缓存时长（毫秒）。好友关系变化很慢，默认 24h，避免每次打开页面都重查 Steam。
   */
  friendCacheTtlMs: 1e3 * 60 * 60 * 24,
  /**
   * 单次查询最多查多少个队员的好友列表（`GetFriendList` 只能逐个查）。
   * 超出的本轮跳过（显示为「未查询」），防止一次请求对 Steam 打太多调用。
   */
  friendLookupMaxMembers: 60,
  /**
   * Steam 风险（区域/等级/私密）的封禁理由（**不要**自己写「申诉请加群」：末尾由 banPlayer 自动追加
   * CONFIG.banReasonSuffix，格式为 `<理由> | 申诉请加群597583175`）
   */
  regionBanReason: "\u68C0\u6D4B\u5230steam\u8D26\u6237\u98CE\u9669 \u4E3A\u4E86\u5C40\u5185\u5176\u4ED6\u73A9\u5BB6\u4F53\u9A8C\u5DF2\u81EA\u52A8\u5C01\u7981",
  /** 每封禁 N 个才发一次服务器内消息（0=完全不发；中间的封禁一律忽略不发消息） */
  regionAnnounceEvery: 1,
  /**
   * 区域封禁的服务器内消息文案（`{name}` 替换为**这一个**被封玩家名，中间的不列）。
   * 走 broadcast，不会自动追加 banReasonSuffix，所以「申诉请加Q群」要写在这里。
   */
  regionAnnounceTemplate: "{name}\u56E0steam\u8D26\u6237\u98CE\u9669\u5DF2\u88AB\u81EA\u52A8\u5C01\u7981, \u7533\u8BC9\u8BF7\u52A0Q\u7FA4",
  /** Steam 区域信息缓存时长（毫秒），避免每分钟重复请求 Steam */
  regionCacheTtlMs: 1e3 * 60 * 60 * 6,
  /**
   * 每轮最多查询多少个玩家的 Steam 等级（GetSteamLevel 只能逐个查，冷启动时避免瞬间打爆）。
   * 超出的玩家本轮跳过等级判定（不会被误封），下一轮继续。0 = 不限制。
   */
  steamLevelCheckMaxPerRun: 200,
  // ---------- 暖服奖励（reserved slot 免排卡）----------
  /** 暖服奖励总开关（编译期）；运行时可用 D1 flag `reserved_grant='0'` 关闭 */
  reservedGrantEnabled: true,
  /**
   * 预留位**每日全量快照**保留天数（`reserved_slot_snapshot`，一行 = 一天一人）。
   * 每天 UTC 日界后第一次成功抓取 NW 时写一批，cron 每天清一次更早的 `snapshot_day`。
   * 约 80 行/天 → 180 天 ≈ 1.4 万行。
   */
  reservedSnapshotRetentionDays: 180,
  /**
   * 每日快照**抓取失败后的重试间隔**（分钟）。失败只写 worker_errors + 记一个下次重试时刻，
   * 不在每分钟重试（NW 抖一下就每小时打一次，别把熔断踩爆）；但**当天必须抓到**，
   * 所以会一直按这个间隔重试到成功为止（跨过 UTC 日界也继续，抓到的那天算它的 `snapshot_day`）。
   */
  reservedSnapshotRetryMinutes: 60,
  /**
   * 触发阈值下限（每分钟 cron 判断）：**上一轮**在线人数 < 该值 且 **这一轮**在线人数 >= 该值
   * —— 即「服务器从冷到暖满」跨越阈值的那一刻。
   * 上一轮人数存 D1 flag `reserved_prev_count`（每分钟更新）。
   */
  reservedGrantPlayerLimit: 20,
  /**
   * 触发阈值上限：这一轮在线人数必须 < 该值才触发。
   * 用于挡住「换图抖动」——换图时服务器断崖掉线再瞬间回满，上一轮可能是 0~19 人、
   * 这一轮直接 100 人，若只判下限会在满人时误发卡。加了这个上限后，
   * 只有「这一轮人数落在 [limit, max) 区间」才算是真正的暖服爬升。
   */
  reservedGrantPlayerMax: 30,
  /** 暖服时段（北京时间）：[startHour, endHour)，默认 10:00 ~ 22:59:59（**23:00 整点停**） */
  reservedGrantWindowStartHour: 10,
  reservedGrantWindowEndHour: 23,
  /**
   * 免排卡天数：**节假日/周末**（含法定节假日和普通周末）= 1 日；
   * **工作日**（含调休上班日）= 2 日。
   */
  reservedGrantDaysHoliday: 1,
  reservedGrantDaysWorkday: 2,
  /**
   * 中国法定节假日（北京时间日期 `YYYY-MM-DD`）。调休上班日另见 `cnMakeupWorkdays`。
   * ⚠️ 每年国务院发布次年安排后需要更新一次（下面已含 2026 年）。
   */
  cnHolidays: [
    // 元旦
    "2026-01-01",
    "2026-01-02",
    "2026-01-03",
    // 春节
    "2026-02-15",
    "2026-02-16",
    "2026-02-17",
    "2026-02-18",
    "2026-02-19",
    "2026-02-20",
    "2026-02-21",
    "2026-02-22",
    "2026-02-23",
    // 清明
    "2026-04-04",
    "2026-04-05",
    "2026-04-06",
    // 劳动节
    "2026-05-01",
    "2026-05-02",
    "2026-05-03",
    "2026-05-04",
    "2026-05-05",
    // 端午
    "2026-06-19",
    "2026-06-20",
    "2026-06-21",
    // 中秋
    "2026-09-25",
    "2026-09-26",
    "2026-09-27",
    // 国庆
    "2026-10-01",
    "2026-10-02",
    "2026-10-03",
    "2026-10-04",
    "2026-10-05",
    "2026-10-06",
    "2026-10-07"
  ],
  /** 调休上班日（这些周末按**工作日**算 → 2 日）。同样每年更新 */
  cnMakeupWorkdays: [
    "2026-01-04",
    "2026-02-14",
    "2026-02-28",
    "2026-05-09",
    "2026-09-20",
    "2026-10-10"
  ],
  /** 写入预留位时记录的备注原因 */
  reservedGrantReason: "warmup",
  /**
   * 赠送成功后的全服公告：**只对真正拿到卡的人各播一条**（`{name}` = 该玩家名，
   * `{days}` = 实际天数 1 或 2）。公告里**不解释**节假日规则，只报实际天数。
   */
  reservedGrantAnnounce: "{name} \u606D\u559C\u83B7\u5F97\u6696\u670D\u514D\u6392{days}\u65E5\u5361",
  /** 抽奖公告（**每天只抽一次**，从当前在线玩家中随机 1 人；`{name}` = 中奖者） */
  reservedDrawAnnounce: "\u606D\u559C{name}\u4E2D\u5956\u6696\u670D\u793C\u54C1\uFF1A\u52A0\u901F\u5668\u5468\u5361\uFF0C\u52A0\u7FA4\u9886\u5956\u54E6\uFF5E\uFF08\u53EF\u6362\u514D\u6392\u5468\u5361\uFF09",
  /** 抽奖排除名单（服主不参与抽奖） */
  reservedDrawExclude: ["76561198322901040"],
  // ---------- 预留位数量自动调整（maxReservedSlots）----------
  // 逻辑见 src/cron/reserved-auto.ts：每 X 分钟看一次「在线人数 A / 预留位上限 R / 期望人数 Y」，
  // A < Y 就把 R 减 1、A >= Y 就把 R 加 1（**每轮只动 1 个**；算出来越界就整体不动）。
  // 运行时开关：D1 flag `reserved_auto`（**默认关**，只有 '1' 才开）；X / Y 存 D1 settings，面板「文案」区可改。
  /** 编译期总开关（关掉则整段逻辑不跑） */
  reservedAutoEnabled: true,
  /** 面板留空时的「每 X 分钟检测一次」默认值 */
  reservedAutoIntervalMinutes: 10,
  /** 面板留空时的「期望调整到 Y 人」默认值 */
  reservedAutoTargetPlayers: 90,
  /** 面板留空时预留位数量的**下限**（不会调到比它更低） */
  reservedAutoMinSlots: 12,
  /** 面板留空时预留位数量的**上限**（不会调到比它更高） */
  reservedAutoMaxSlots: 25,
  /**
   * 面板留空时**每轮最多步进多少**（原先是固定 ±1）。实际目标是「把空闲预留位 W 调到目标值」，
   * 差距多大就动多少，但一轮最多动 step 个；算出来会越过 [下限, 上限] 时**按边界截断**
   * （例如 5 →上限 25、step 3，一次最多 22 就走 22，不是「越界就不动」）。
   */
  reservedAutoStep: 1,
  /** 面板留空时的「目标空闲预留位数」W*：平时维持这么多个空着的预留位（持卡的人随时进得来） */
  reservedAutoIdleTarget: 2,
  /** 面板留空时「人够/太多（A >= Y）额外允许多空几个」：W 的目标临时变成 W* + 这个数 */
  reservedAutoIdleExtra: 3,
  /** 读不到 `maxPlayers` 时的服务器上限兜底（正常情况以 NW 设置里的值为准） */
  reservedAutoServerCapFallback: 100,
  // ---------- 暖服提示（进服 picked 时的一次性悄悄话）----------
  /** 暖服提示开关（编译期）；运行时可用 D1 flag `warmup_tip='0'` 关闭 */
  warmupTipEnabled: true,
  /** 当前在线人数 <= 该值时才发（暖服期才需要提示；满人了发也没意义） */
  warmupTipMaxPlayers: 20,
  /** 提示文案：玩家 picked（加载完选队）时悄悄话发一次（每人每天一次） */
  warmupTipMessage: "\u6696\u670D\u6302\u673A\u65F6\u5982\u679C\u5728\u5546\u4EBA\u8D2D\u4E70\u9875\u9762\u5C31\u4E0D\u4F1A\u88AB\u8E22\u51FA\u54E6\uFF5E\u3000\u6696\u670D\u4F1A\u81EA\u52A8\u8D60\u9001\u514D\u6392\u5361\u54E6\uFF5E",
  // ---------- 自动平衡（按 [clan tag] 归队 + 超编再平衡）----------
  /** 自动平衡总开关（编译期默认）；运行时可用 D1 flag `auto_balance=0` 强制关闭 */
  autoBalanceEnabled: false,
  /**
   * 队伍优先级：同为最多/最少时的取舍 —— 优先蓝队，其次绿队，再次红队。
   * 实测颜色：Lonestar=#4CB1EF(蓝) / Manticore=#1DD65C(绿) / Valkyra=#FA503E(红)
   */
  teamPriority: ["Lonestar", "Manticore", "Valkyra"],
  /** 归队前私聊（发给需要移动的人） */
  balanceNotice: "1\u5206\u949F\u540E\u5C06\u81EA\u52A8\u5E73\u8861\u76F8\u540C\u6218\u961F\u7684\u5230\u540C\u4E00\u961F\u4F0D, \u8BF7\u52FF\u4E70\u88C5\u5907",
  /** 归队完成后全服公告（announce）文案 */
  balanceAnnounce: "\u5E73\u8861\u5DF2\u5B8C\u6210, \u8BF7\u52FF\u8FDB\u5165\u5176\u4ED6\u961F\u4F0D\u505A\u773C, \u8FDD\u8005\u6C38ban\u90E8\u961Ftag",
  /** 发完通知到执行换队的等待秒数（跨 cron，分钟粒度，实际约 60s） */
  balanceWaitSeconds: 60,
  /** 换队完成后到全服公告的等待秒数（用 ctx.waitUntil 后台延迟） */
  balanceAnnounceDelaySeconds: 10,
  /**
   * 归队单轮移动上限：先移 1 个 tag，若移完后「最多队 - 最少队 <= 该值」再移下一个 tag，
   * 否则本轮到此为止（避免一轮内移动过多部落造成大乱）。至少会移 1 个 tag。
   */
  balanceMaxSpread: 4,
  /** 超编再平衡容差：平衡到「最多队 - 最少队 <= 该值」 */
  balanceTolerance: 1,
  /** 「新加入」判定窗口（分钟）：刚进服的散人优先被再平衡移动 */
  balanceNewJoinMinutes: 2,
  /** 单次超编再平衡最多移动人数（防止一次性大挪动） */
  balanceMaxRebalanceMoves: 20,
  /** 平衡计划最长存活（分钟）：worker 停机过久则丢弃过期计划，避免用旧名单乱动 */
  balancePlanMaxAgeMinutes: 10,
  /** 一次平衡结束后的冷却秒数（防止 /players 未刷新导致立刻重复触发） */
  balanceCooldownSeconds: 120,
  // ---------- 换边守卫（独立第 4 个 Worker：wardogs-anticheat-switch）----------
  /** 换边守卫总开关（编译期默认）；运行时可用 D1 flag `switch_guard=0` 强制关闭 */
  switchGuardEnabled: true,
  /**
   * 检测到玩家**自己换边**（`cause≠staff`）并把他换回 `previousFaction` 时，私聊给这个玩家的提示。
   * 留空 = 不私聊。见 docs/switch/README.md。
   */
  switchGuardNotice: "\u7981\u6B62\u6362\u8FB9",
  /**
   * 同一玩家两次「换回」的最小间隔（秒），防止任何意外情况下的来回拉锯（0 = 不限制）。
   * 正常情况下我们自己调用的换队会记成 `cause=staff` 被跳过，这个冷却只是安全网。
   */
  switchGuardRevertCooldownSeconds: 120,
  /**
   * **开局保护**：对局进行不满这么多秒时，允许自由换边（不换回）。
   * 依据是 `GET /api/servers/{id}/status` 的 `matchSeconds`（对局已进行秒数）。
   * 默认 600 = 开局 10 分钟内随便换；填 0 = 关闭开局保护（任何时刻都换回）。
   */
  switchGuardGraceSeconds: 600,
  /**
   * **低人数保护**：在线人数 **≤** 这个值时，不限制换边（不换回），但仍会私聊提示 `switchGuardLowPopNotice`。
   * 依据是 `GET /api/servers/{id}/status` 的 `players.current`。默认 50；填 0 = 关闭。
   */
  switchGuardLowPopMaxPlayers: 50,
  /** 低人数（≤ switchGuardLowPopMaxPlayers）期间玩家换边时的私聊提示；留空 = 不提示 */
  switchGuardLowPopNotice: "\u4EBA\u6570\u5927\u4E8E50\u4EBA\u540E\u7981\u6B62\u6362\u8FB9",
  /**
   * **每局换队额度**：`match` 号变化后，每个玩家允许换队伍这么多次（默认 1 次）。
   * 「match 之间不继承」：额度按 D1 `flags.match_epoch`（hook 收到 match_state 换局信号时 +1）记账，
   * 换局自动清零。⚠️ Season 2 同图多局共用 matchId，所以不能用 matchId 分桶。
   * `0` = 关闭这个额外放行。
   */
  switchGuardPerMatchAllowance: 1,
  /** 单轮最多换回多少人次（0 = 不限）。超出的留到下一分钟继续（不丢）。 */
  switchGuardMaxPerRun: 50
};

// src/cron/reserved.ts
function snapshotDayKey(now = Date.now()) {
  return new Date(now + 8 * 60 * 6e4).toISOString().slice(0, 10);
}

// tmp-daykey-test.ts
var cases = [
  ["2026-10-22T15:59:00Z", "2026-10-22"],
  ["2026-10-22T16:00:00Z", "2026-10-23"],
  ["2026-10-23T01:32:00Z", "2026-10-23"],
  ["2026-10-23T15:59:59Z", "2026-10-23"],
  ["2026-12-31T16:00:00Z", "2027-01-01"],
  ["2026-02-28T16:00:00Z", "2026-03-01"]
];
var bad = 0;
for (const [iso, want] of cases) {
  const got = snapshotDayKey(Date.parse(iso));
  const ok = got === want;
  if (!ok)
    bad++;
  console.log(`${ok ? "PASS" : "FAIL"} ${iso} -> ${got} (want ${want})`);
}
console.log(bad === 0 ? "ALL_PASS" : `FAILURES=${bad}`);
