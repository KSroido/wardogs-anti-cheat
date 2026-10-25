# 配置说明（`src/shared/config.ts`）

所有可调项都在 [`src/shared/config.ts`](../../src/shared/config.ts)。改完 → 类型检查 → commit → push → **本地部署**（见 [DEPLOY.md](DEPLOY.md)）。

> 每项后面的「运行时开关」列写的是**对应的 D1 flag**（改 flag 下一分钟生效，不用发版，只对 cron Worker 的定时任务有效）。

## 1. 业力模型基础

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `initialKarma` | `100` | 玩家初始业力 |
| `kickThreshold` | `0` | 业力 ≤ 该值触发**踢出**（只减不增） |
| `ruleSemantics` | `"all"` | `"all"`=所有命中规则累加扣分；`"short-circuit"`=命中第一条即停 |
| `ruleIdempotent` 语义 | 每局一次 | 见 [RULES.md](RULES.md)「本局只扣一次」 |
| `banReasonSuffix` | `"申诉请加群597583175"` | 封禁理由末尾**自动**追加的申诉提示。`banPlayer()` 统一拼成 `<理由> \| 申诉请加群597583175`，超长会截断明细但保证后缀完整。**所以配置里写理由时不要自己再写一遍。** |
| `banReasonMaxLength` | `160` | 封禁理由最大字符数（含后缀） |
| `kickBanReason` | `因疑似作弊被封禁，申诉请加Q群（{reason}）` | **写进 NW 的 `reason`**（业力踢出 / 永封规则 / 禁止武器都用它，`{reason}` = 规则细节）。NW 自带的踢出/封禁公告会把这个 reason 展示给玩家 —— 所以它写的是**给玩家看的话**，不是内部规则名 |
| `kickBanAnnounce` | `{name}因疑似作弊被封禁, 申诉请加Q群` | **我们自己的**全服公告文案（`{name}` = 玩家名）。与 NW 自带公告**只开一个**：D1 flag `announce_kickban='0'` 就关掉我们的 |
| `whisperMaxLength` | `256` | 单条 whisper 上限（Nightwatch 实测 256 通过 / 257 → 400，ASCII 与 CJK 都按字符计）。`whisper()` 超长自动按标点分段 |

## 2. 判定阈值 / 扣分

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `renameWindowMinutes` | `30` | 改名检测时间窗口（分钟） |
| `renameCountThreshold` | `3` | 窗口内改名 ≥ 该值 → 扣 `renameAmount` |
| `renameAmount` | `100` | 频繁改名扣分 |
| `vacWhitelist` | 存 D1 `settings` | **VAC 白名单**：只豁免 **VAC 检查**（`region_vac`，VAC+游戏封禁合计 ≥3 的踢出）。与 `whitelist` / `steamWhitelist` 相互独立（后台面板改）。**赞助商（vipList/welcomeList）自动并入** |
| `dbDistanceScale` | `1` | `kills.distance_m` 已是**真实米数**（2026-10-23 修好 `toMeters()`：feed 的 `distance` 是厘米，÷100；历史行由 migration 0018 ×10 补齐）。规则里用它换算，将来再改单位要同步 |
| `longShotWeapons` | `AK74M / M4 / WEPN_029` | **长距离击杀规则只对这三把步枪生效**（其它武器、含狙击枪 SR_04 / SV98 / Mosin 一律不参与） |
| `longShotAmount` | `50` | 两条长距离规则各扣多少业力 |
| `longShot2Count` / `longShot2DistanceM` | `2` / `180` | 一局内 ≥2 次 ≥180 m → 命中 `longshot_2x180`（1% 误报档，实测 ≥2 次 ≥156 m 占 1.05%） |
| `longShot3Count` / `longShot3DistanceM` | `3` / `150` | 一局内 ≥3 次 ≥150 m → 命中 `longshot_3x150`（实测 ≥3 次 ≥138 m 占 1%） |
| `headshotPercentThreshold` | `60` | 爆头率阈值 %（≥） |
| `headshotMinKills` | `15` | 爆头率规则的最少击杀数 |
| `headshotAmount` | `100` | 爆头率规则扣分（命中即扣满 100 → 直接封） |
| `kdMinKills` | `20` | K/D 规则最少击杀数 |
| `kdThreshold` | `7` | K/D 阈值（**>**） |
| `kdMinHeadshotPercent` | `40` | K/D 规则要求的爆头率下限（≥） |
| `kdAmount` | `100` | K/D 规则扣分 |
| `killsHighThreshold` | `25` | 击杀数阈值（**>**） |
| `killsMinHeadshotPercent` | `45` | 击杀数规则要求的爆头率下限（**>**） |
| `killsMinKd` | `3.5` | 击杀数规则要求的 K/D 下限（≥） |
| `killsHighAmount` | `100` | 击杀数规则扣分 |
| `severeMinKills` / `severeMinKd` / `severeMinHeadshotPercent` | `10` / `10` / `70` | **重度疑似作弊**阈值（击杀 **>** 且 K/D ≥ 且 爆头率 ≥） |
| `severeAmount` | `100` | 重度疑似作弊扣分（命中即封） |
| `suspectMinKills` / `suspectMinKd` / `suspectMinHeadshotPercent` | `15` / `12` / `60` | **轻度疑似作弊**阈值 |
| `suspectAmount` | `50` | 轻度疑似作弊扣分 |
| `extremeMinKills` / `extremeMinKd` / `extremeMinHeadshotPercent` | `22` / `10` / `20` | **刷杀组合**阈值（专抓「K/D 很高但爆头率不夸张」的挂） |
| `extremeAmount` | `100` | 刷杀组合扣分（扣满即封；改成 50 就只扣一半） |

## 3. 满人开关与名单

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `serverFullThreshold` | `90` | **≥**（含等于）该人数才置 `server_full=1` 才开启击杀判定与改名检测 | — |
| `whitelist` | 存 D1 `settings` | 高手白名单：**规则照常判定**，只是初始/每局重置的业力用 `whitelistKarma`（多 50 分缓冲）。**后台面板 /dashboard 改，不用发版** | — |
| `whitelistKarma` | `150` | 白名单玩家业力（普通玩家 100） | — |
| `welcomeEnabled` | `true` | 赞助商欢迎播报总开关（进服广播 + 新对局广播） | — |
| `welcomeList` | 存 D1 `settings` | 普通赞助商：进服/新局全服广播「欢迎赞助商 xxx 进入游戏喵~」（后台面板改） | — |
| `vipList` | 存 D1 `settings` | 永久赞助商（大老板）：播专属标语，**优先于 `welcomeList`**；**VIP 不发私聊规则**，只发全服欢迎（后台面板改） | — |
| `welcomeRepeatGuardMinutes` | `6` | **同一赞助商两次欢迎广播的最小间隔**。欢迎有**两个入口**（换局的 `welcomeOnNewMatch` + 进服选队的 `joinPoll`），换图时全员重新选队 → 两个入口必然撞车，不去重就是全服播两遍。`0`=不限制（会重复播） | — |

> 去重靠 `flags.welcome_sent`（`{steamId:毫秒}`）+ D1 条件更新抢锁，两个 Worker（hook / cron）共用同一张表。

## 4. 进服私聊（`join.ts`）

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `joinMessageEnabled` | `true` | 进服私聊总开关 |
| `joinEventKinds` | `["player_joined"]` | Season 2 起消费 **feed 的实时 `player_joined` 事件**（`feed_events` 表），不再轮询 NW `/server-log` 的 team 事件。触发点从「加载完选队(Picked)」提前到「真·进服」 |
| `joinMessageExempt` | `["76561198322901040"]`（服主） | **不发进服须知**的名单（发之前先查）。赞助商（vipList/welcomeList）与**有效预留位**自动并入豁免，不用在这里重复加。VIP/赞助商的**欢迎广播照发**，只是不发那 7 条须知 |
| `joinMessages` | 7 条（**兜底**） | 每个玩家进服时**分条私聊**的内容；每条发一条 whisper，按数组顺序、中间间隔 `joinMessageGapSeconds` 秒。⚠️ **平时改这个去面板**（`/dashboard` → 名单 → 「进服私聊须知」，存 D1 `settings.joinMessages`，一行一条）；面板留空才用这里的值 |
| `joinMessageGapSeconds` | `15` | 分条间隔秒数（用 `ctx.waitUntil` 后台延迟发送，不阻塞 cron）；`0`=连发 |
| `joinMessageCooldownMinutes` | `0` | 同一玩家两次私聊的最小间隔；`0`=不限制（每次进服都发）。>0 可防重连刷屏 |
| `joinEventRepeatGuardMinutes` | `3` | **几秒内重复进服**去重窗口（退出马上重进、换边重连等）。`0`=不限制 |
| `joinMessageMaxAgeMinutes` | `30` | 进服事件超过该时长不再补发（Worker 停机过久防一次性刷屏）；`0`=不限制 |
| `joinMessageMaxPerRun` | `50` | 单轮 cron 最多给多少人发（防服务器重启瞬间几十人进服打爆子请求上限）；剩余下一轮继续 |

> 去重分三层，缺一层就会「时不时发两遍」：
> 1. **事件 id 精确去重** —— `feed_events` 表 `UNIQUE(type, event_id)`，Nightwatch 重发同一 POST 直接入不进去。
> 2. **游标逐条原子推进** —— 处理一条之前先用 `db.claimFeedCursor` 把 `flags.feed_cursor_player_joined` 抢到手。Cloudflare cron **不会**等上一轮跑完，满人时一轮几十秒，两轮重叠后双方原本会读到同一个旧游标、把同一批进服事件处理两遍。
> 3. **重复进服窗口** —— `joinEventRepeatGuardMinutes`（见上）。
>
> Season 2 feed 没有「管理员换队」事件（`cause=staff` 那套判定随之消失）；自动平衡的换队不会再触发进服私聊（feed 的 player_joined 只在真人进服时发）。

### 4.1 管理员下线提醒（`leave.ts`）

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `adminLeaveEnabled` | **`false`** | **总开关（编译期，当前关闭）**。运行时还可用 D1 flag `admin_leave='0'` 强制关闭 |
| `adminLeaveWatch` | 存 D1 `settings` | 监测这些 steamId 的 `leave`（下线）事件（后台面板改） |
| `adminLeaveAnnounce` | `管理已下线, 反作弊插件持续运行中 有问题请加群597583175发截图和录屏 公屏禁止鉴挂!` | 检测到名单里的人下线时，全服播报这句 |
| `adminLeaveRepeatGuardMinutes` | `5` | 同一玩家两次下线播报的最小间隔；一次下线产生多条 leave 事件时合并成只播一次。`0`=不限制 |

> 与进服私聊同源（消费 feed 的 `player_left` 事件），游标 `flags.feed_cursor_player_left` **逐条原子推进**。
> **首次运行只落游标、不回补历史**（避免重启刷屏）。只播报名单内的 steamId，其它人的 leave 只推进游标。
> ⚠️ 功能关着时也照常推进游标（防 `feed_events` 无限堆积），只是不播报。

## 5. 暖服提示（`join.ts`，悄悄话）

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `warmupTipEnabled` | `true` | 暖服提示开关 | `warmup_tip='0'` |
| `warmupTipMaxPlayers` | `65` | 处理那一刻在线人数 **<** 该值（且 > 0）才发暖服提示（2026-10-23：20→25；2026-10-24：25→65 并把 `≤` 改成严格 `<`） | — |
| `warmupTipMessage` | `暖服挂机时如果在商人购买页面就不会被踢出哦～　暖服会自动赠送免排卡哦～` | 悄悄话文案，**每次进服（picked）都发**（2026-10-23 起不再「每人每天一次」，去重名单 `flags.warmup_tip_sent` 已废弃）。**面板「暖服提示悄悄话」可改**（D1 `settings.warmupTip`，留空回退这里的默认值） | — |

> 进服须知（7 条私聊）：VIP（`vipList`）不发；`staff` 事件不发；**不占用** `joinMessageCooldownMinutes` / `joinMessageMaxPerRun`，两者互不影响。
> 暖服提示（悄悄话）：**VIP 也照发**（挂机买页防踢提示对谁都重要），且**每次进服都发一次**、不受上面冷却/条数限制。

## 6. 定时全服播报（卡车规则 + 饭点，`notice.ts`）

### 6.1 卡车规则

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `truckNoticeEnabled` | `true` | 播报总开关 | `truck_notice='0'` |
| `truckNotice` | 卡车规则长文案（128 字，单条广播发完） | 播报内容（**兜底**）。⚠️ 平时改去面板（`/dashboard` → 文案 → 「卡车规则播报文案」，存 D1 `settings.truckNotice`） | — |
| `truckNoticeIntervalMinutes` | `15` | 距上次**成功**播报的最小间隔（分钟） | — |
| `eventNoticeEnabled` | `true` | **活动播报**编译期总开关（保持 true；**实际默认关**由运行时 flag `event_notice` 决定，**只有显式 `'1'` 才开**） | `event_notice='1'` 打开 |
| `eventNoticeMessage` | `本周六周日有赚钱比赛~ …详情加群597583175` | 活动播报文案（兜底值；面板「活动播报文案」存 D1 `settings.eventNotice`，留空回退这里） | — |
| `eventNoticeIntervalMinutes` | `30` | 活动播报间隔（分钟，兜底值；面板可改，存 `settings.event_notice_interval`，留空/非法用这个 30） | — |

### 6.2 饭点提醒

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `mealNoticeEnabled` | `true` | 播报总开关 | `meal_notice='0'` |
| `mealNoticeTimes` | `["11:30", "17:30"]` | 饭点时间点（**北京时间** `HH:MM`） | — |
| `mealNotice` | `饭点啦~ 笨猫记得吃饭哦~` | 播报文案 | — |
| `mealNoticeGraceMinutes` | `5` | 到点后的宽限分钟数：cron 延迟几分钟也能补发；当天这个点只发一次（flag `meal_notice_last` 存 `YYYY-MM-DD HH:MM`） | — |

> ⚠️ **必须用 `db.claimFlag` 原子抢锁**，原因与实现见 [MECHANISMS.md](MECHANISMS.md#定时播报抢锁)。

## 7. 禁止武器硬规则（`service.ts enforceMineBan`）

命中「禁止武器名单」的击杀 → 封禁使用者。**不受满人限制**，非满人也执行。

| 配置项 | 当前值 | 含义 | 运行时 |
| --- | --- | --- | --- |
| `mineBanEnabled` | `true` | 编译期开关 | — |
| `mineBanKeywords` | `["atmine","sr_04","mmgl"]` | 名单的**默认/兜底**值 | 面板底部输入框 → D1 `settings.bannedWeapons`（**留空才回退到这里**） |
| `mineBanReason` | `因使用禁止的武器被封禁，加群查看细则+申诉（{reason}）` | 封禁理由（`{reason}` = 命中的武器，末尾自动追加 `banReasonSuffix`） | — |
| `mineBanAnnounce` | `{name} 因使用禁止的武器被封禁 加群查看细则+申诉` | 全服公告文案，`{name}` = 玩家名（`announce_kickban='0'` 时完全不发） | — |

运行时**总开关**：D1 flag `weapon_ban`（后台面板「功能开关」区，未设置 = 开）。

**匹配规则**：`cause` 子串、忽略大小写；`vehicle.*` / `id.vehicle.*` 开头**不算**（防 `MineLayer` 之类载具误判）。

已知 tag（游戏内部 id，取自 wardogs.zone 数据库 + 线上 `kills.cause` 实测）：

| 显示名 | `cause` |
| --- | --- |
| ATMine 反坦克地雷 | `ID.Item.ATMine` |
| AMR 50 狙击枪 | `Id.Item.SR_04` |
| MGL-40 榴弹发射器 | `Id.Item.MMGL` |

> ⚠️ `Launcher_04` 是 **9K333 Verba（防空导弹）**，不是榴弹发射器。
> ⚠️ 同一次违规只处理一次（`queueActionOnce('mineban')` 只看 pending 去重）；自杀 / 自雷跳过。
> 实现注：`enforceMineBan` 调 `kickPlayer`（**即时踢出、不写 NW bans 表**，见 [MECHANISMS.md](MECHANISMS.md#禁止武器硬规则)）。

## 8. Steam 账户风险（区域 / 等级 / 私密 / 无资料页 / VAC 封禁记录，`region.ts`）

对**不在 `steamWhitelist`** 的在线玩家做五类判定，**每类一个独立开关**（D1 flags，后台面板可改）。前四类命中即**永久封禁**（真 ban：`banPlayer` → `POST /bans`，写进 NW bans 表）；第五类（VAC）命中即**踢出**（kick，临时、可重进）：

| 类别 | 运行时开关 | 默认 | 命中动作 |
| --- | --- | --- | --- |
| 区域 | `region_country` | **开** | 真封禁 + `players.region_allow=0` |
| 等级 | `region_level` | **开** | 真封禁 |
| 账号私密 | `region_privacy` | **开** | 真封禁 |
| 未创建资料页 | `region_noprofile` | **开** | 真封禁 |
| VAC 封禁记录 | `region_vac` | **关**（要时手动开） | **踢出**（不写 bans 表、不扣业力） |

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `regionCheckEnabled` | `true` | 总开关（编译期，覆盖全部五类） | 上面的 5 个 flag |
| `steamBlockedCodes` | 存 D1 `settings` | **区域黑名单**：只有这些国家会被封禁，其它国家一律放过（后台面板改） | `region_country` |
| `steamLevelBanMax` | `1` | Steam 等级 `<= 1`（0 级/1 级新号）→ 封禁。**查不到等级（`-1`）不处理**；设为负数关闭等级判定 | `region_level` |
| `steamBanPrivateProfile` | `true` | `communityvisibilitystate === 1`（整个账号私密、资料不可见）→ 封禁 | `region_privacy` |
| `steamBanNoProfile` | `true` | `profilestate === 0`（**从未创建 Steam 个人资料页**，常见于机器号/小号）→ 封禁。查不到（`-1`）不处理 | `region_noprofile` |
| `steamBanMinBans` | `1` | **Steam 封禁记录合计** `NumberOfVACBans + NumberOfGameBans >= 1` **且** 最近一次封禁在 `steamBanRecencyDays` 内 → **永久封禁**。`<=0` 关闭 | `region_vac` |
| `steamBanRecencyDays` | `600` | **VAC 墙时效**：Steam `DaysSinceLastBan` **超过**该天数 → 视为过期，整条不管（不封、不上报）。`<=0` 关闭时效过滤 | `region_vac` |
| `steamBanCountGameBans` | `true` | 计数时是否把 `NumberOfGameBans`（其它游戏的封禁，如 CS Overwatch）也算进去；`false` = 只看 `NumberOfVACBans` | `region_vac` |
| `vacWhitelist` | 存 D1 `settings` | **只豁免 VAC 这一类**（后台面板改）。**赞助商自动并入** | `region_vac` |
| `steamWhitelist` | 存 D1 `settings` | Steam 风险**专用**白名单：五类**全部豁免**（不查 Steam、不处理，并把 `region_allow` 复位为 1）。命中者若**此前已被封**会被自动回溯解封（后台面板改） | — |
| `steamWhitelistUnbanEnabled` | `true` | 白名单**回溯解封**：cron 每分钟把 `steamWhitelist` 里已被 `regionban` 封过的自动 `DELETE /bans/{steamId}`（幂等，标记 `reverted` 后不再重复） | — |
| `regionBanReason` | `检测到steam账户风险 为了局内其他玩家体验已自动封禁` | 前四类（真封禁）统一的封禁理由。**末尾「申诉请加群」由 `banPlayer` 自动追加，不要在这里重复写** | — |
| `vacBanReason` | `检测到steam封禁记录（VAC/游戏封禁）为了局内其他玩家体验已自动封禁` | VAC 墙封禁的理由（末尾同样由 `banPlayer` 自动追加申诉提示） | — |
| `regionAnnounceEvery` | `1` | 每封禁 N 个才发一次服务器内消息；`0`=完全不发。计数存 `flags.region_ban_count`，**广播失败不计数**（下一个人再试） | — |
| `regionAnnounceTemplate` | `{name}因steam账户风险已被自动封禁, 申诉请加Q群` | 上述节流消息文案（区域/等级/私密/无资料）。走 `broadcast`，**不会**自动追加后缀，所以申诉提示写在这里 | — |
| `regionCacheTtlMs` | `21600000`（6h） | Steam `GetPlayerSummaries`（区域+可见性+profilestate）与 `GetSteamLevel` 查询缓存，避免每分钟重复请求 | — |
| `steamLevelCheckMaxPerRun` | `200` | 每轮最多查多少个玩家的等级（`GetSteamLevel` 只能逐个查，冷启动限流）。超出的本轮跳过等级判定，下轮继续；`0`=不限 | — |

> **查不到即放过**：没挂区域 / 等级查不到（`-1`）/ 可见性未知（`0`）/ `profilestate` 查不到（`-1`）/ 封禁记录查不到 → 一律按**无风险**处理，不会误封。
> 真封禁用 `queueActionOnce('regionban', persistent=true)`：封一次即 executed，不会每分钟反复封；白名单回溯解封仍生效。
> VAC 墙用 `queueActionOnce('vacban', persistent=true)`：同上（Steam 封禁是持续条件）；白名单回溯解封同样覆盖 `vacban`。
> **按开关省请求**：前四类都关时不再查 `GetPlayerSummaries` / `GetSteamLevel`；`region_vac` 关时不查 `GetPlayerBans`。
> 注：VAC 已**从业力规则里移出**（原来的 `vac_history` 规则已删除），只由 `region_vac` 这条处置。
> ⚠️ 已知局限：`loccountrycode` 是玩家在 Steam 个人资料里**自填**的可选字段，留空即可绕过区域判定。

## 9. 暖服奖励（免排卡 + 抽奖，`reserved.ts`）

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `reservedGrantEnabled` | `true` | 总开关（同时管**发卡 + 抽奖**） | `reserved_grant='0'`（只关发卡）/ `reserved_draw='0'`（只关抽奖） |
| `reservedGrantPlayerLimit` | `20` | 触发阈值下限：**上一轮**人数 < 该值 且 **这一轮** ≥ 该值（服务器从冷到暖满「跨越阈值」那一刻） | — |
| `reservedGrantPlayerMax` | `30` | 触发阈值上限：这一轮人数必须 < 该值。挡「换图抖动」（掉线再瞬间回满时误发卡） | — |
| `reservedGrantWindowStartHour` / `EndHour` | `10` / `23` | 暖服时段（**北京时间**）`[10, 23)`，即 10:00 ~ 22:59:59，**23:00 整点停** | — |
| `reservedGrantDaysHoliday` | `1` | **节假日/周末**（含法定节假日和普通周六日）赠送天数 | — |
| `reservedGrantDaysWorkday` | `2` | **工作日**（含调休上班日）赠送天数 | — |
| `cnHolidays` | 2026 法定节假日列表 | 中国法定节假日（北京时间 `YYYY-MM-DD`）。**每年需更新** | — |
| `cnMakeupWorkdays` | 2026 调休上班日列表 | 调休上班的周末（按工作日算 → 2 日）。**每年需更新** | — |
| `reservedGrantReason` | `"warmup"` | 写入预留位时记录的备注（NW 预留位列表可见） | — |
| `reservedGrantAnnounce` | `{name} 恭喜获得暖服免排{days}日卡` | 赠送成功的全服公告：**只对真正拿到卡的人各播一条**（`{name}`=玩家名，`{days}`=实际天数 1/2；**不解释**节假日规则） | — |
| `reservedDrawAnnounce` | `恭喜{name}中奖暖服礼品：加速器周卡，加群领奖哦～（可换免排周卡）` | 抽奖公告，**每天只抽一次**（`flags.reserved_draw_day`） | — |
| `reservedDrawExclude` | `["76561198322901040"]` | 抽奖排除（服主不参与） | — |
| `reservedSnapshotRetentionDays` | `180` | **预留位每日快照**（`reserved_slot_snapshot`，含到期时间）保留天数 | — |
| `reservedSnapshotRetryMinutes` | `60` | 每日快照抓取失败后的重试间隔（分钟）；当天会一直补到成功 | — |
| `reservedAutoEnabled` | `true` | **预留位数量自动调整**的编译期总开关（运行时另有 flag `reserved_auto`，**默认关**） | `reserved_auto='1'` 打开 |
| `reservedAutoIntervalMinutes` | `10` | 每 X 分钟检测一次（**兜底值**；实际取 D1 `settings.reserved_auto_minutes`，面板可改） | — |
| `reservedAutoMinSlots` | `12` | 预留位数量的**下限**（**兜底值**；实际取 `settings.reserved_auto_min`）。新值低于它 → 按边界截断 | — |
| `reservedAutoMaxSlots` | `25` | 预留位数量的**上限**（**兜底值**；实际取 `settings.reserved_auto_max`）。新值高于它 → 按边界截断 | — |
| `reservedAutoStep` | `1` | **每轮最多步进多少个**（**兜底值**；实际取 `settings.reserved_auto_step`）。`1` = 老行为（每次 ±1） | — |
| `reservedAutoTargetPlayers` | `90` | 期望调整到 Y 人（**兜底值**；实际取 D1 `settings.reserved_auto_target`，面板可改） | — |
| `reservedAutoServerCapFallback` | `100` | 读不到 NW `maxPlayers` 时的服务器上限兜底 | — |
| `lowTrafficEnabled` | `true` | **低客流模式**编译期总开关（运行时 flag `night_mode`，默认开）：时间窗**或**人数命中即切低客流设置 | `night_mode='0'` 关闭 |
| `lowTrafficStartTime` | `"23:00"` | 低客流**时间窗开始**（北京时间 `HH:MM`，可跨零点；实际取 D1 `settings.night_mode_off_time`） | — |
| `lowTrafficEndTime` | `"09:00"` | 低客流**时间窗结束**（北京时间 `HH:MM`；实际取 `settings.night_mode_on_time`） | — |
| `lowTrafficPlayerThreshold` | `65` | 低客流**人数阈值**：在线 < 该值即进入（实际取 `settings.night_mode_threshold`） | — |
| `lowTrafficExitMargin` | `0` | 退出防抖余量：回到 `阈值 + 余量` 才退出（实际取 `settings.night_mode_exit_margin`） | — |
| `lowTrafficScorePeriodLow` / `lowTrafficScorePeriodNormal` | `30` / `24` | **对局计分间隔**（NW `scorePeriod`）：进低客流用前者、恢复正常用后者；面板「低客流模式」板块两个输入框可改（D1 `settings.low_traffic_tick_low` / `low_traffic_tick_normal`），写入前夹到 18~30 | — |
| `scorePeriodMin` / `scorePeriodMax` | `18` / `30` | NW 允许的 `scorePeriod` 范围，面板输入会被夹到这个区间 | — |

**低客流模式的两套开关矩阵（`src/cron/low-traffic.ts`）**：

| 检查项 | flag | 低客流 | 正常 |
| --- | --- | --- | --- |
| Steam 风险：区域黑名单（真封禁） | `region_country` | **关** | 开 |
| Steam 风险：等级过低（真封禁） | `region_level` | **关** | 开 |
| Steam 风险：账号私密（真封禁） | `region_privacy` | **关** | 开 |
| Steam 风险：未创建资料页（真封禁） | `region_noprofile` | **关** | 开 |
| Steam 风险：VAC+游戏封禁（600 天内 → 封禁） | `region_vac` | **开** | 开 |
| NW「High Ping Kick」两项 | 面板设置 | 关 | 开 |

> 2026-10-23 调整：低客流不再开区域黑名单 —— 四项 Steam 限制全关，**只保留 VAC 这道最硬的闸**。

> **每天只发一次**（北京时间，`flags.reserved_grant_day` 记当天）：当天发过之后，即使再次跨越阈值也不再发。
> 发卡对象是「当前在线且今天没拿过的人」里**前 `reservedGrantPlayerLimit`（20）人**。
> 天数按北京时间当天算：**节假日/周末 = 1 日，工作日（含调休）= 2 日**。
> ⚠️ `POST /reserved-slots` 是**覆盖**语义：先 GET 现有剩余到期，写 `max(剩余到期, 现在) + N 天`；**永久预留（`expiresAtUtc` 为空）跳过**。

## 10. 自动平衡（`balance.ts`）

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `autoBalanceEnabled` | `true` | 总开关 | `auto_balance='0'` |
| `teamPriority` | `["Lonestar","Manticore","Valkyra"]` | 队伍并列取舍优先级：蓝 `Lonestar` > 绿 `Manticore` > 红 `Valkyra`（实测颜色 `#4CB1EF` / `#1DD65C` / `#FA503E`） | — |
| `balanceNotice` | `1分钟后将自动平衡相同战队的到同一队伍, 请勿买装备` | 归队**前私聊**（发给需要移动的人） | — |
| `balanceAnnounce` | `平衡已完成, 请勿进入其他队伍做眼, 违者永ban部队tag` | 归队完成后的**全服公告** | — |
| `balanceWaitSeconds` | `60` | 发完通知 → 执行换队的等待秒数（跨 cron，下一分钟） | — |
| `balanceAnnounceDelaySeconds` | `10` | 换队 → 全服公告的等待秒数（`ctx.waitUntil` 后台延迟） | — |
| `balanceMaxSpread` | `4` | 归队**单轮移动上限**：移完 1 个 tag 后若「最多队 − 最少队 ≤ 该值」才继续移下一个，否则本轮停止（**至少移 1 个**） | — |
| `balanceTolerance` | `1` | 超编再平衡容差：平衡到「最多队 − 最少队 ≤ 该值」 | — |
| `balanceNewJoinMinutes` | `2` | 「新加入」判定窗口（分钟），刚进服的散人优先被再平衡移动 | — |
| `balanceMaxRebalanceMoves` | `20` | 单次超编再平衡最多移动人数 | — |
| `balancePlanMaxAgeMinutes` | `10` | 平衡计划最长存活（分钟），过期丢弃避免用旧名单乱动 | — |
| `balanceCooldownSeconds` | `120` | 一次平衡结束后的冷却秒数（防止 `/players` 未刷新导致立刻重复触发） | — |

> **tag** = 名字开头的 `[xxx]`，括号内内容**完全一致**才算同 tag。
> 目标队 = 该 tag **已选队**成员里人数最多的队（并列按 `teamPriority`）；同 tag **还没选队**（`faction` 为空）的成员也一并移到该目标队和本部落会合；**全都没选队 → 跳过**（避免换图瞬间全员未选队被乱移）。全程跳过 `whitelist`。
> 状态机存 `flags.balance_plan` / `flags.balance_last_done`。

## 11. Steam API 缓存

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `vacCacheTtlMs` | `21600000`（6h） | VAC/游戏封禁查询的**进程内**缓存时长 |
| `vacRecheckMs` | `86400000`（24h） | **落库**的重查间隔：新玩家或超过该间隔才真查 Steam（`players.vac_checked_at`） |
| `regionCacheTtlMs` | `21600000`（6h） | `GetPlayerSummaries`（区域/可见性）+ `GetSteamLevel` 的进程内缓存 |
| `friendCacheTtlMs` | `86400000`（24h） | `GetFriendList` 好友列表的进程内缓存（好友关系变化慢） |

## 12. 好友排查（`GET /friends`，独立 friends Worker）

`src/friends/page.ts`：**HTML 页面**（不是 JSON）。入口 `https://wardogs.ksroido.art/friends`（Route → 独立 Worker `wardogs-anticheat-friends`），输入部队 tag（如 `PORN` / `[PORN]`）。见 [friends/README.md](../friends/README.md)。

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `friendCacheTtlMs` | `86400000`（24h） | 好友列表缓存；避免每次打开页面都重查 Steam |
| `friendLookupMaxMembers` | `60` | 单次查询最多查多少个队员的好友列表（`GetFriendList` 只能逐个查），超出的本轮跳过 |

**逻辑**：拉当前在线玩家 → 找出名字带该 tag 的「本队成员」→ 逐个查成员好友列表 → 找出「当前也在本局、但名字没有该 tag」的好友，
按**被多少个成员加为好友**（共同好友数）排序，`≥2` 高亮。用来抓窥屏/报点/小号串通。

> - tag 匹配支持 `[TAG]` / `【TAG】` / `(TAG)` / `（TAG）` / `<TAG>`，忽略大小写。
> - 好友列表**私密**的成员查不到（页面会显示「私密/查不到」人数）。
> - 鉴权：`ADMIN_TOKEN`；浏览器可用 `?token=<ADMIN_TOKEN>` 访问（表单会带上）。

## 13. 换边守卫（独立 switch Worker，`guard.ts`）

每分钟拉 `server-log` 的 `switch` 事件，**玩家自己换边**（`cause≠staff` 且 `actor` 空）→ 自动 `changeFaction` 换回 `previousFaction`，并私聊提示。见 [switch/README.md](../switch/README.md)。

| 配置项 | 当前值 | 含义 | 运行时开关 |
| --- | --- | --- | --- |
| `switchGuardEnabled` | `true` | 总开关（编译期） | `switch_guard='0'` |
| `switchGuardNotice` | `禁止换边` | 换回时私聊玩家的提示；留空 = 不私聊 | — |
| `switchGuardRevertCooldownSeconds` | `120` | 同一玩家两次换回的最小间隔（秒），防来回拉锯；`0` = 不限 | — |
| `switchGuardGraceSeconds` | `600` | **开局保护**：`/status` 的 `matchSeconds` 小于它就允许自由换边；`0` = 关闭 | — |
| `switchGuardLowPopMaxPlayers` | `50` | **低人数保护**：`/status` 的 `players.current` ≤ 它就允许自由换边（并私聊换边的人）；`0` = 关闭 | — |
| `switchGuardLowPopNotice` | `人数大于50人后禁止换边` | 低人数期间私聊换边的人；留空 = 不提示 | — |
| `switchGuardPerMatchAllowance` | `1` | **每局换队额度**：`match` 号变化后每人可换 N 次（按 `flags.current_match` 记账 → 换局不继承）；`0` = 关闭 | — |
| `switchGuardMaxPerRun` | `50` | 单轮最多换回人次；超出的留到下一分钟 | — |

> 跳过：`cause=staff`/带 `actor`（管理员/自动平衡/我们自己的换回）、`whitelist`/`steamWhitelist`/`vipList`、无 `previousFaction`、**开局 `switchGuardGraceSeconds` 秒内**。
> 注：判定用的是 `db.getExemptList` —— `whitelist`/`steamWhitelist` 里**自动并入赞助商（vipList/welcomeList）和当前有效预留位**。
> ⚠️ cron 最小 1 分钟 → 换边后最多约 60 秒才被换回。

## 14. 对局赚钱统计（`GET /cash`，独立 friends Worker）

`src/cron/cash.ts` `cashPoll()` 采样 + `src/friends/cash.ts` 页面。入口 `https://wardogs.ksroido.art/cash`（Route → `wardogs-anticheat-friends`）；JSON 在 `/cash/api`。见 [friends/README.md](../friends/README.md)、[MECHANISMS.md](MECHANISMS.md#对局赚钱统计cash)。

| 配置项 / 开关 | 当前值 | 含义 |
| --- | --- | --- |
| `cash_track`（D1 flag） | **默认开** | `'0'` 关闭采样（`/cash` 不再更新，历史保留）。**没有任何编译期开关** |
| `CASH_ROWS_PER_STMT`（`db.ts`） | `8` | 逐人榜 upsert 每条 SQL 塞几行（每行 11 个参数 = 88） |
| `CASH_SNAP_ROWS_PER_STMT`（`db.ts`） | `12` | 逐人快照 upsert 每条 SQL 塞几行（每行 8 个参数 = 96） |
| 采样频率 | 每 1 分钟 | 复用 cron 已有的 `/players` 请求，**不额外打 NW 接口** |
| 表 | `match_cash` | 逐人：主键 `(match_id, epoch, steam_id)`；`cash = MAX(旧值, 新值)` 幂等聚合 |
| 表 | `match_cash_series` | 每队：主键 `(match_id, epoch, minute, faction)`，每分钟每阵营一条（当前在场求和）→ 页面那张 CASH THIS MATCH 图 |
| 表 | `cash_snapshots` | 逐人分钟快照：主键 `(match_id, epoch, minute, steam_id)` → 「时间段赚钱统计」（跨局算「末值−初值」再加和） |
| `cashSnapshotRetentionDays` | `30` | 逐人快照保留天数（cron 每天清理更早的行） |

> `cash` = NW `/players` 的字段 = **本局赚到的钱**（局内入账，不是存款/余额），局内递增、换局归零
> → 每人每局取**最大值**。**中途退出的人不丢**（增量 upsert，最后一份样本留着，成绩照算）。
> 页面按对局分块：每块一张「CASH THIS MATCH」图（三队 + 合计的曲线）+ 逐人榜；每局标了开始/结束时间
> 和「第 N 局」（按时间从早到晚编号），方便人工核对是哪一场。

## 15. 常用改动示例

**爆头率阈值 60% → 70%**
```ts
headshotPercentThreshold: 70,
```

**加一位老板**
```ts
welcomeList: ["76561198242579804", "76561198144091246", "76561198995860944", "新steamId"],
```

**改 VAC 墙（记录数门槛 / 时效天数）**
```ts
steamBanMinBans: 2,        // 要 2 条封禁记录才封（默认 1）
steamBanRecencyDays: 900,  // 时效放宽到 900 天（默认 600）；<=0 = 不看时间
```

**改进服私聊的间隔（15s → 5s）**
```ts
joinMessageGapSeconds: 5,
```

**临时关某功能（不用发版）** —— 见 [cron/README.md](../cron/README.md#运行时开关d1-flags改完下一分钟生效不用发版) 的 flag 表。