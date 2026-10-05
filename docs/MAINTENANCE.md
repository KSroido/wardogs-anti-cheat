# 维护指南（Maintenance Guide）

> 给接手维护的人：本文档说明**改什么要动哪个文件**、各配置项含义、规则系统、部署流程。
> 数据格式/字段映射见 `docs/DATA_FORMAT.md`，Nightwatch API 见 `docs/RCON.md`。

> ## ⚠️ 动手前先看这条
>
> **改完任何代码 / 阈值 / 文档，都必须走完：类型检查（本地）→ `git commit` → `git push`。**
> **推上 GitHub 后 Actions 会自动部署到 Cloudflare**，不需要手动 `wrangler deploy`。
> **不允许只改本地不推 GitHub。**
> 完整命令和验证清单见 [§5 发布流程](#5-发布流程-️-每次改完代码必做缺一步都不算完成)。

## 0. 快速索引：改什么 → 动哪个文件

| 想改什么 | 文件 | 说明 |
| --- | --- | --- |
| **判定阈值 / 扣分数值** | `src/config.ts` | 所有规则数值都在这里 |
| **欢迎名单（老板）** | `src/config.ts` | `welcomeList` 数组（普通赞助商）；`vipList`（永久赞助商/大老板，标语规格更高、优先） |
| **进服私聊文案/开关** | `src/config.ts` | `joinMessages` 数组（每条一条私聊）/ `joinMessageEnabled` / `joinMessageGapSeconds`（条间隔秒）/ `joinEventKinds`（触发事件类型） |
| **自动平衡（部落归队 / 超编再平衡）** | `src/config.ts` + `src/balance.ts` | `autoBalanceEnabled` 总开关、`teamPriority`、`balanceNotice`/`balanceAnnounce`、等待/容差/冷却；运行时可用 D1 flag `auto_balance=0` 强制关闭 |
| **暖服奖励（免排卡 + 抽奖）** | `src/config.ts` + `src/reserved.ts` | `reservedGrantEnabled` 总开关、`reservedGrantPlayerLimit`（跨越阈值，默认 20）、`reservedGrantWindowStartHour/EndHour`（北京时间时段，默认 10~23 点）、`reservedGrantDays`（叠加 2 天）、两条公告文案、`reservedDrawExclude`（抽奖排除服主）；运行时可用 D1 flag `reserved_grant=0` 强制关闭。暖服提示悄悄话开关 `warmupTipEnabled`（flag `warmup_tip=0`） |
| **满人阈值** | `src/config.ts` | `serverFullThreshold` |
| **新增/改规则逻辑** | `src/rules.ts` | `RULES` 数组 |
| **击杀字段映射** | `src/service.ts` | `toKill()` 函数 |
| **D1 表结构** | `schema.sql` + `src/db.ts` | 加列/加表 |
| **Nightwatch 接口封装** | `src/rcon.ts` | 封禁/公告/状态/玩家列表/私聊/进服日志 |
| **定时任务逻辑** | `src/jobs.ts` | cron：满人判断/改名检测/进服处理（team 事件，见 `src/join.ts`） |
| **Worker 路由** | `src/index.ts` | POST 收转发 / GET 查询 |

## 1. 项目结构（src/）

```
src/
  index.ts      Worker 入口：路由 + 错误日志
  service.ts    事件编排：接收→归一化→落库→聚合→判定→封禁
  db.ts         D1 数据访问层（所有 SQL）
  rules.ts      判定规则（函数列表 0..n-1）
  rcon.ts       Nightwatch 工作台 API 封装（登录/JWT/封禁/公告/状态/玩家/日志）
  steam.ts      Steam VAC 查询（带缓存）
  jobs.ts       每分钟 cron：server_full + 改名检测 + 进服处理 + 定时播报
  join.ts       进服事件处理（私聊须知 + 赞助商广播；只用 team/Picked 事件，按 id 去重）
  notice.ts     定时全服播报（卡车规则，默认每 10 分钟一次；D1 flag 记上次时间）
  balance.ts    自动平衡（按 [clan tag] 归队 + 超编再平衡；D1 状态机 + ctx.waitUntil 延时）
  welcome.ts    新对局欢迎在线赞助商（matchId 变化时）
  config.ts     全局配置（阈值/扣分/名单）
  types.ts      类型 + Env 绑定
  util.ts       工具（pick/标签匹配/击杀分类/鉴权）
```

## 2. `config.ts` 完整说明（所有可调项）

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `initialKarma` | 100 | 玩家初始业力 |
| `kickThreshold` | 0 | 业力 ≤ 该值触发封禁 |
| `ruleSemantics` | `"all"` | `"all"`=所有规则累加扣分；`"short-circuit"`=命中第一条即停 |
| `renameWindowMinutes` | 30 | 改名检测时间窗口（分钟） |
| `vacCacheTtlMs` | 6h | Steam VAC 查询结果内存缓存时长 |
| `vacRecheckMs` | 24h | VAC 重新查询间隔（新玩家或超时才查 Steam） |
| `tooFarTagKeywords` | `["toofar","longshot"]` | 「过远击杀」标签关键字（contextTags 命中任一即视为过远，忽略大小写） |
| `renameCountThreshold` | 3 | 改名次数达到该值即扣分 |
| `renameAmount` | 100 | 改名扣分 |
| `vacHistoryAmount` | 50 | 有 VAC 历史扣分 |
| `tooFarKillAmount` | 50 | 过远击杀扣分 |
| `headshotPercentThreshold` | 60 | 爆头率阈值（%，≥ 该值） |
| `headshotMinKills` | 15 | 爆头率规则的最少击杀数 |
| `headshotAmount` | 100 | 爆头率规则扣分（≥15 杀 + ≥60% → 直接秒封） |
| `kdMinKills` | 20 | K/D 规则最少击杀数 |
| `kdThreshold` | 7 | K/D 阈值（> 该值） |
| `kdAmount` | 100 | K/D 规则扣分 |
| `kdMinHeadshotPercent` | 40 | K/D 规则要求的爆头率下限（≥ 该值） |
| `killsHighThreshold` | 25 | 击杀数阈值（> 该值） |
| `killsHighAmount` | 100 | 击杀数规则扣分 |
| `killsMinHeadshotPercent` | 45 | 击杀数规则要求的爆头率下限（> 该值） |
| `killsMinKd` | 3.5 | 击杀数规则要求的 K/D 下限（≥ 该值） |
| `severeMinKills` / `severeMinKd` / `severeMinHeadshotPercent` | 10 / 10 / 56 | 重度疑似作弊阈值（击杀≥ 且 K/D≥ 且 爆头率≥） |
| `severeAmount` | 100 | 重度疑似作弊扣分（直接秒封） |
| `suspectMinKills` / `suspectMinKd` / `suspectMinHeadshotPercent` | 15 / 12 / 20 | 轻度疑似作弊阈值（击杀≥ 且 K/D≥ 且 爆头率≥） |
| `suspectAmount` | 50 | 轻度疑似作弊扣分 |
| `extremeMinKills` / `extremeMinKd` / `extremeMinHeadshotPercent` | 22 / 10 / 20 | 刷杀组合阈值（击杀≥ 且 K/D≥ 且爆头率≥），用于抓「K/D 高但爆头率不夸张」的挂 |
| `extremeAmount` | 100 | 刷杀组合扣分（扣满即封；改成 50 就只扣一半不直接封） |
| `serverFullThreshold` | 90 | 满人判定：当前玩家数 **>=** 该值才开启检测（含等于） |
| `whitelist` | 1 个 steamId | 高手白名单：名单内**规则照常判定**，只是初始/重置业力用 `whitelistKarma`。加人只动这里 |
| `whitelistKarma` | 150 | 白名单玩家的业力（普通玩家 100） |
| `welcomeEnabled` | `true` | 赞助商欢迎总开关（进服广播 + 新对局广播） |
| `welcomeList` | 5 个 steamId | 普通赞助商名单：进服/新局时全服广播「欢迎赞助商 xxx 进入游戏喵~」 |
| `vipList` | `[]` | 永久赞助商（大老板）名单：进服/新局广播「蓬荜生辉 ★ 欢迎永久赞助商 xxx 大驾光临」，**优先于 `welcomeList`**（同时命中只播 VIP 那句）；VIP **不发私聊规则**，只发全服欢迎 |
| `banReasonSuffix` | `"申诉请加群"` | 封禁理由末尾统一追加的申诉提示（可留空不追加） |
| `banReasonMaxLength` | `160` | 封禁理由最大字符数（含后缀），超长时截断中间规则明细，**保证后缀一定保留** |
| `whisperMaxLength` | `256` | 单条 whisper 最大字符数（Nightwatch 实测 256 通过、257→400）。`whisper()` 超长自动分段 |
| `joinMessageEnabled` | `true` | 进服私聊总开关 |
| `joinEventKinds` | `["team"]` | 触发私聊的日志事件：**只用 `team`**（加载后选队，UI 显示 Picked）；**不用 `join`**。⚠️ 曾是 `["team","switch"]`，但同一次加载常同时产生 team + switch 两条事件 → 整套进服须知被重发一遍（表现为「每条消息都发两次」），故已去掉 `switch` |
| `joinMessages` | 2 条 | 每个玩家进服时**分条私聊**的内容数组；每条发一条 whisper（单条仍受 `whisperMaxLength` 限制） |
| `joinMessageGapSeconds` | `10` | 分条之间的间隔秒数（用 `ctx.waitUntil` 后台延迟发送，不阻塞 cron）；0=连发 |
| `joinMessageCooldownMinutes` | `0` | 同一玩家两次进服私聊的最小间隔；`0`=不限制，**每次进服/重进都发**。>0 可防连点/重连刷屏 |
| `joinMessageMaxAgeMinutes` | `30` | 进服事件超过该时长不再补发（worker 停机过久防刷屏）；0=不限制 |
| `joinMessageMaxPerRun` | `15` | 单次 cron 最多给多少人发（防服务器重启瞬间几十人同时进服打爆子请求上限/超时），剩余下轮继续；0=不限制 |
| `truckNoticeEnabled` | `true` | 定时全服播报总开关（编译期）。运行时可用 D1 flag `truck_notice='0'` 强制关闭 |
| `truckNotice` | 见 config.ts | 定时播报文案（卡车规则，128 字，单条广播内发完） |
| `truckNoticeIntervalMinutes` | `10` | 播报间隔（分钟）：距上次**成功**播报满该值就再播一次 |
| `mineBanEnabled` | `true` | 地雷硬规则开关：击杀 `cause` 命中 `mineBanKeywords` → **永久封禁击杀者（埋雷者）**。**不受满人限制**，非满人也执行 |
| `mineBanKeywords` | `["atmine"]` | 伤害来源(cause)关键字（子串、忽略大小写）：命中即视为「放地雷」。当前只匹配 ATMine（不含 IED/C4） |
| `mineBanReason` | `禁止放地雷` | 地雷封禁理由（末尾自动追加 `banReasonSuffix`） |
| `mineBanAnnounce` | `{name}因放置地雷被封禁, 申诉请加Q群` | 地雷封禁全服公告文案，`{name}` 替换为玩家名 |
| `regionCheckEnabled` | `true` | 区域限制开关（编译期）；运行时可用 D1 flag `region_check='0'` 关闭 |
| `regionBlockedCodes` | `["TH","KH","IN","MM","PH","ID"]` | **封禁**的区域（Steam `loccountrycode`）—— 泰国/柬埔寨/印度/缅甸/菲律宾/印尼。**黑名单模式：只有这几个国家永ban，其它国家（含港澳台、日韩、欧美、东南亚其余国家）一律放过** |
| `regionWhitelist` | `["76561199712405026","76561199549990732","76561198381807484"]` | 区域限制**专用白名单**：这些 steamid 即使区域不合规也不封（不查 Steam、不写 `region_allow=0`，并把已有标记复位为 1）；与业力白名单 `whitelist` 相互独立。**注意：白名单不回溯解封**，此前已被封的需另行走 `unban` |
| `regionBanReason` | `检测到steam账户风险 为了局内其他玩家体验已自动踢出` | 区域不合规封禁理由（末尾自动追加 `banReasonSuffix`） |
| `regionAnnounceEvery` | `4` | 每封禁 N 个才发一次服务器内消息（`0` = 完全不发）；中间的封禁一律忽略不发消息 |
| `regionAnnounceTemplate` | `{name}因steam账户风险已被自动踢出, 申诉请加Q群` | 上述节流消息的文案，`{name}` 只替换为**这一个**被封玩家名（中间被封的名字不列） |
| `regionCacheTtlMs` | `21600000` | Steam 区域查询缓存（6h），避免每分钟重复请求 Steam |
| `reservedGrantEnabled` | `true` | 暖服奖励总开关（编译期）；运行时可用 D1 flag `reserved_grant='0'` 关闭 |
| `reservedGrantPlayerLimit` | `20` | 触发阈值：**上一轮**人数 < 该值 且 **这一轮** >= 该值才触发（「从冷到暖满」跨越那一刻） |
| `reservedGrantWindowStartHour` / `reservedGrantWindowEndHour` | `10` / `23` | 暖服时段（北京时间）：`[10, 23)` 即 10:00~22:59:59，**23:00 整点停** |
| `reservedGrantDays` | `2` | 每次赠送天数，**叠加**到剩余预留时间上（剩 9 天 → 写入 11 天） |
| `reservedGrantReason` | `warmup` | 写入预留位时记录的备注原因（Nightwatch 列表可见） |
| `reservedGrantAnnounce` | `{name} 恭喜获得暖服免排２日卡` | 赠送成功后的全服公告：**当前在线的每人各播一条**（`{name}` = 该玩家名）。一人一条 → 名字一个不落、不会超长被拒 |
| `reservedDrawAnnounce` | `恭喜{name}中奖暖服礼品：加速器周卡，加群领奖哦～（可换免排周卡）` | 抽奖公告（每天一次），`{name}` = 中奖者 |
| `reservedDrawExclude` | `["76561198322901040"]` | 抽奖排除名单（服主不参与抽奖） |
| `warmupTipEnabled` | `true` | 暖服提示开关（编译期）；运行时可用 D1 flag `warmup_tip='0'` 关闭 |
| `warmupTipMaxPlayers` | `20` | 在线人数 <= 该值（且 > 0）才算暖服期，才发提示 |
| `warmupTipMessage` | `暖服挂机时如果在商人购买页面就不会被踢出哦～　暖服会自动赠送免排卡哦～` | 暖服提示悄悄话文案（picked 时发，每人每天一次） |
| `autoBalanceEnabled` | `true` | 自动平衡总开关（编译期）。运行时可用 D1 flag `auto_balance='0'` 强制关闭 |
| `teamPriority` | `["Lonestar","Manticore","Valkyra"]` | 队伍优先级（并列取舍）：蓝 `Lonestar` > 绿 `Manticore` > 红 `Valkyra` |
| `balanceNotice` | `1分钟后将自动平衡相同战队的到同一队伍, 请勿买装备` | 归队前私聊（发给需要移动的人） |
| `balanceAnnounce` | `平衡已完成, 请勿进入其他队伍做眼, 违者永ban部队tag` | 归队完成后**全服公告**文案 |
| `balanceWaitSeconds` | `60` | 发完通知到执行换队的等待秒数（跨 cron，下一分钟执行） |
| `balanceAnnounceDelaySeconds` | `10` | 换队后到全服公告的等待秒数（`ctx.waitUntil` 后台延迟） |
| `balanceMaxSpread` | `4` | 归队单轮移动上限：移完 1 个 tag 后若「最多队 − 最少队 ≤ 该值」才继续移下一个 tag，否则本轮停止（至少移 1 个） |
| `balanceTolerance` | `1` | 超编再平衡容差：平衡到「最多队 − 最少队 ≤ 该值」 |
| `balanceNewJoinMinutes` | `2` | 「新加入」判定窗口（分钟），刚进服的散人优先被再平衡移动 |
| `balanceMaxRebalanceMoves` | `20` | 单次超编再平衡最多移动人数 |
| `balancePlanMaxAgeMinutes` | `10` | 平衡计划最长存活（分钟），过期丢弃避免用旧名单乱动 |
| `balanceCooldownSeconds` | `120` | 一次平衡结束后的冷却秒数（防止 `/players` 未刷新导致立刻重复触发） |

> 自动平衡的 tag = 名字开头的 `[xxx]`（括号内内容**完全一致**才算同一 tag）；全程跳过 `whitelist` 白名单。
> 目标队 = 该 tag **已选队**成员里人数最多的队（并列 `teamPriority` 蓝>绿>红）；**还没选队**（faction 为空）的同 tag 成员也一并移到该目标队和本部落会合。全都没选队 → 跳过（避免换图瞬间全员未选队被乱移）。

> 改完 `config.ts` 后，执行 `npm run deploy` 生效。

## 3. 规则系统（`rules.ts`）

### 3.1 Rule 接口

```ts
interface Rule {
  id: string;     // 规则唯一 id（会写进 karma_events 审计表）
  label: string;  // 人类可读名（默认会写进封禁理由）
  banReason?: string; // 可选：封禁理由文案；填了就用它，不暴露规则细节（如 frequent_rename 固定写 "cheat"）
  evaluate: (ctx: PlayerContext) => { hit: boolean; amount: number; reason: string };
}
```

> 封禁理由构造（`service.ts`）：`hits.map(h => h.banReason ?? \`${h.label}: ${h.reason}\`).join("; ")`。想让某条规则封禁时只说 `cheat`，给它加 `banReason: "cheat"`（`frequent_rename` 已这么配置，审计表 `karma_events` 仍保留完整 `label`/`reason`）。

`evaluate` 的入参 `ctx` 是玩家聚合统计（`PlayerContext`），字段见 `src/types.ts`。

### 3.2 新增一条规则

在 `RULES` 数组里加一项即可：

```ts
{
  id: "my_new_rule",
  label: "My new rule",
  evaluate: (c) =>
    c.kills > 50
      ? { hit: true, amount: 30, reason: `${c.kills} kills` }
      : { hit: false, amount: 0, reason: "" }
}
```

- 数组顺序 = 优先级（`short-circuit` 模式下靠前的先触发；`all` 模式下顺序无影响）。
- 阈值建议放 `config.ts`（方便调），规则逻辑放 `rules.ts`。

### 3.3 重要机制：本局只扣一次

- **所有规则都是一次性**（改名/VAC/过远/疑似作弊/爆头/K-D/击杀）：每局**只扣一次**。命中后 rule id 会写进玩家 `fired_rules` 字段，本局内不再重复扣。
- `fired_rules` 字段在**每局重置**（`resetMatch`）时清空。
- 累加：多条规则同时命中时**分数相加**（`ruleSemantics: "all"`），所以同时命中 100 + 50 会直接到 0 封禁。

> ⚠️ `kill_death_ratio` 在 `deaths = 0` 时按 `= kills` 计算（`db.ts` 的 `CASE WHEN deaths > 0 ... ELSE kills * 1.0`）。
> 所以「高击杀 + 0 死亡」会同时满足 `kd_hs_severe` / `kd_hs_suspect` / `kd_high`，一条 50 分规则可能连带触发多条 100 分规则。

## 4. 关键机制

| 机制 | 位置 | 说明 |
| --- | --- | --- |
| 满人开关 | `jobs.ts` | 每分钟查 `/status` 人数，**>=** `serverFullThreshold`（默认 90）才置 `server_full=1`；非满人只记录不判定 |
| 每局重置 | `service.ts` `maybeResetMatch` | `matchId` 变化时重置所有玩家 karma + 统计 + 已扣规则 |
| VAC 检测 | `steam.ts` + `service.ts` | 新玩家或超 24h 查 Steam，有 VAC 历史扣 `vacHistoryAmount` |
| 改名检测 | `jobs.ts` | 每分钟轮询 `/players`，同 steamId 换名记入 `name_changes` |
| 进服处理 | `jobs.ts` + `join.ts` | 每分钟拉 `GET /api/server-log`（`kind=team`，见 `joinEventKinds`）：玩家**每次加载选队（Picked）**时私聊须知（按 `joinMessages` 分条，条间隔 `joinMessageGapSeconds` 秒，用 `ctx.waitUntil` 后台延迟发送；冷却默认关闭）。**`cause=staff` 的管理员/自动平衡换队跳过，不触发规则**。赞助商额外全服广播（`vipList` → 「蓬荜生辉 ★ 欢迎永久赞助商 xxx 大驾光临」，`welcomeList` → 「欢迎赞助商 xxx 进入游戏喵~」，VIP 优先；**VIP 不发私聊规则，只发欢迎**）。按事件 id 精确去重，**日志不刷新也不会重发**；单轮最多 `joinMessageMaxPerRun` 人，突发（如开局换图）时游标只推进到已处理那条、剩余下轮续发 |
| 自动平衡 | `jobs.ts` + `balance.ts` | **满人时**每分钟检查：把分散的 `[tag]` 归到该 tag 已选队成员里人数最多的队（并列 `teamPriority` 蓝>绿>红），同 tag **还没选队**的成员也一并移过去（全都没选队则跳过）。单轮按顺序逐个 tag 归队，移完 1 个后若「最多 − 最少 ≤ `balanceMaxSpread`」才继续移下一个，否则本轮停止（**至少移 1 个**）。流程：先给需移动者私聊 `balanceNotice` → 约 60s 后（下一轮 cron）`changeFaction` 换队 → 再 `balanceAnnounceDelaySeconds` 秒**全服公告** `balanceAnnounce`。随后**超编再平衡**：把最多队里「刚进服（`balanceNewJoinMinutes` 内）或 0 杀 0 死」的散人（优先击杀少、排除有 tag 的）挪到最少队，直到「最多 − 最少 ≤ `balanceTolerance`」。全程跳过 `whitelist`。跨 cron 状态机存 D1 flag `balance_plan`；结束后 `balanceCooldownSeconds` 冷却 |
| 定时播报 | `jobs.ts` + `notice.ts` | 每分钟 cron 检查，距上次**成功**播报满 `truckNoticeIntervalMinutes`（默认 10）分钟就全服广播一次 `truckNotice`（卡车规则，128 字单条）。与是否满人无关；上次时间存 D1 flag `truck_notice_at`。⚠️ **必须用 `db.claimFlag` 原子抢锁**（`UPDATE flags ... WHERE key=? AND value=?`）：Cloudflare cron **不会**等上一轮跑完才触发下一轮，满人时一轮几十秒 → 两轮重叠时若「先判断后写」会双双播出去（同一窗口发两遍）。现在重叠时只有抢到锁的那轮播；广播失败则条件回滚（值仍是自己写的才还原）→ 下分钟重试。运行时可用 flag `truck_notice='0'` 关闭 |
| 新对局欢迎 | `service.ts` + `welcome.ts` | `matchId` 变化时，欢迎当前在线的赞助商（VIP 用专属标语且优先，同一人只播一次） |
| 封禁+公告 | `service.ts` `enforceBan` | 业力归零 → `POST /bans` 封禁 + `POST /broadcast` 全图公告 |
| 地雷硬规则 | `service.ts` `enforceMineBan` | 击杀事件 `cause` 含 `mineBanKeywords`（默认 `atmine`，即 `ID.Item.ATMine`，**仅 ATMine**）→ 立即**永久封禁击杀者（埋雷者）**，理由 `mineBanReason`，全服公告 `mineBanAnnounce`。**不受满人限制**；同一玩家只处理一次（`actions.action='mineban'` 去重，防重复封禁刷屏）；自杀/自雷跳过（`killerId === victimId`）；只针对**击杀**，读不到地雷「放置」事件（无坐标/时间/放置者） |
| 区域限制 | `jobs.ts` + `region.ts` | 每分钟对在线玩家用 Steam `GetPlayerSummaries` 查 `loccountrycode`（按 `regionCacheTtlMs` 缓存）：区域在 `regionBlockedCodes`（`TH/KH/IN/MM/PH/ID` = 泰国/柬埔寨/印度/缅甸/菲律宾/印尼）里 → `banPlayer` **永ban** + 置 `players.region_allow=0`；**其它国家一律放过**（黑名单模式，`CN/HK/MO/TW/SG/MY/JP` 等均不封）；封禁本身**静默**，每 `regionAnnounceEvery`（默认 4）个才广播一次 `regionAnnounceTemplate`（只带一个人名，中间被封的忽略不发；计数存 D1 flag `region_ban_count`，广播失败不计数）。**没挂区域信息不处理**（默认 1）。`regionWhitelist` 里的 steamid 直接豁免（不查 Steam、不封，并复位 `region_allow=1`）。**不受满人限制**；`actions.action='regionban'` 去重（封禁失败则删记录，下轮重试）；可用 flag `region_check='0'` 关闭 |
| 暖服奖励 | `jobs.ts` + `reserved.ts` | 每分钟 cron：**北京时间 `[reservedGrantWindowStartHour, reservedGrantWindowEndHour)`（默认 10:00~22:59，23:00 整点停）且上一轮人数 < `reservedGrantPlayerLimit`、这一轮 >= 该值**（跨越阈值那一刻）触发：①给当前在线所有玩家**叠加** `reservedGrantDays`（默认 2）天预留位（每人每天一次，存 flag `reserved_daily_grants`；人数抖动再跨越只补发没拿到的人）；②全服公告 `reservedGrantAnnounce`：**当前在线的每人各播一条**（`{name}` = 该玩家名，如 `xxx 恭喜获得暖服免排２日卡`），名字一个不落、不会因超长被服务端拒掉；③**每天抽奖一次**（flag `reserved_draw_day`）：当前在线玩家排除 `reservedDrawExclude`（服主）随机 1 人 → 公告 `reservedDrawAnnounce`。⚠️ `POST /reserved-slots` 是**覆盖**语义：先 GET 现有剩余到期，写 `max(剩余到期, 现在) + N 天`（剩 9 天 → 写入 11 天）；**永久预留（`expiresAtUtc` 为空）跳过**。上一轮人数存 flag `reserved_prev_count`（每分钟更新）；GET 列表或抽奖公告失败时不写该 flag，下一轮自动重试 |
| 暖服提示 | `jobs.ts`（传入 `list.length`）+ `join.ts` `joinPoll` | **不再全服播报**。改为玩家 **picked（`team` 事件）时悄悄话发一次** `warmupTipMessage`：**每人每天一次**（flag `warmup_tip_sent` = `{"YYYY-MM-DD":[steamId...]}`，跨天自动只留当天），且仅当处理那一刻在线人数 **<= `warmupTipMaxPlayers`（默认 20）且 > 0**（暖服期）。VIP（`vipList`）不发；`staff` 换队事件不发；提示**不占用**规则私聊的冷却（`joinMessageCooldownMinutes`）与单轮上限（`joinMessageMaxPerRun`），两者互不影响。运行时 flag `warmup_tip='0'` 关闭 |
| 错误日志 | `index.ts` + `db.ts` `logError` | fetch/cron 异常写进 D1 `worker_errors` 表 |

## 5. 发布流程（⚠️ 每次改完代码必做，缺一步都不算完成）

> **铁律：任何代码 / `config.ts` 阈值 / 文档改动，都必须走完下面 3 步。**
> **不允许只改本地不部署，也不允许部署了不推 GitHub。**
> 顺序：类型检查（本地）→ git commit → git push → **GitHub Actions 自动部署到 Cloudflare**。

### 5.0 部署方式：GitHub Actions 自动部署（推荐）

推送 `main` 后，`.github/workflows/deploy.yml` 会自动跑：**装依赖 → 类型检查 → 依次部署两个 Worker**：
`wardogs-anticheat`（`wrangler.jsonc`，转发/hook）→ `wardogs-anticheat-cron`（`wrangler.cron.jsonc`，每分钟 cron）。
你不需要再手动执行 `npx wrangler deploy`。

> ⚠️ **两个 Worker 的密钥是各自独立的**（Cloudflare secret 不跨 Worker 继承）：
> - `wardogs-anticheat`（转发）：`FORWARD_TOKEN`、`NIGHTWATCH_USERNAME/PASSWORD`（判定里封禁/公告要用）、`STEAM_API_KEY`（VAC）、`ADMIN_TOKEN`（查询接口）、可选 `NOTIFY_WEBHOOK`
> - `wardogs-anticheat-cron`（定时）：`NIGHTWATCH_USERNAME`、`NIGHTWATCH_PASSWORD`、`STEAM_API_KEY`（区域检查用）
>
> **cron Worker 的三个密钥由 CI 自动同步**：把 `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY` 加进 GitHub Secrets 后，每次部署（或手动跑 `deploy.yml`）都会自动 `wrangler secret put` 到 cron Worker；没配的会跳过（不会用空值覆盖线上）。本地手动设置：`npx wrangler secret put <NAME> --config wrangler.cron.jsonc`。
> 未配置时 `src/cron.ts` 会 fail-safe 跳过并打日志，不会每分钟刷失败请求。

仓库需要的两个 secret（已在仓库里配好，**不要把值写进任何文件**）：

| Secret 名 | 用途 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token，需有 Workers Scripts + D1 权限 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |

查看/更新（需本机装好 `gh` 并 `gh auth login`）：

```powershell
gh secret list --repo KSroido/wardogs-anti-cheat                      # 看有哪些
gh secret set CLOUDFLARE_API_TOKEN --repo KSroido/wardogs-anti-cheat  # 交互输入，不落到命令历史
```

> Worker 运行时密钥（`FORWARD_TOKEN` / `NIGHTWATCH_*` / `STEAM_API_KEY` 等）**只存在 Cloudflare**，
> 用 `wrangler secret put` 管理（见 §6）。`wrangler deploy` **不会删除**已存在的 secret，所以 CI 部署不影响它们。

### 5.1 日常流程（PowerShell）

```powershell
# 1) 本地类型检查 —— 必须无任何报错输出
npx tsc --noEmit

# 2) 提交
git add -A
git commit -m "简短中文说明这次改了什么"

# 3) 推 GitHub —— 这一步触发自动部署
git push
```

推送后看部署结果：

```powershell
gh run list --repo KSroido/wardogs-anti-cheat --limit 5      # 最近几次
gh run watch --repo KSroido/wardogs-anti-cheat               # 实时看当前这次
gh run view <run-id> --repo KSroido/wardogs-anti-cheat --log-failed   # 只看失败日志
```

### 5.2 部署后验证（4 项，逐条确认）

```powershell
# a) cron 心跳：server_full 的 updated_at 应该是 1 分钟内
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT key, value, updated_at FROM flags WHERE key IN ('server_full','current_match')"

# b) 异常日志：必须是 0
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS errs FROM worker_errors"

# c) 若改了规则阈值：用真实统计模拟命中人数，确认没有异常大规模误伤
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS rows_now, SUM(CASE WHEN <新阈值条件> THEN 1 ELSE 0 END) AS hit_<规则名> FROM player_stats"
```

| 检查项 | 通过标准 |
| --- | --- |
| 类型检查 | `npx tsc --noEmit` 无输出 |
| Action | `gh run list` 里最新一次是 `success`（绿色对勾） |
| cron 心跳 | `flags.server_full` 的 `updated_at` 在 1 分钟内 |
| 异常日志 | `worker_errors` 条数 = 0 |
| 规则影响 | 模拟命中人数在可接受范围（改阈值后必做） |

### 5.3 本地手动部署（仅在 CI 挂了 / 应急时用）

```powershell
$env:CLOUDFLARE_API_TOKEN = "<从密码管理器取，不要写进文档>"
$env:WRANGLER_SEND_METRICS = "false"
npx wrangler deploy
```

### 5.4 改了 `schema.sql` 的情况

⚠️ **CI 只部署代码，不会执行 D1 迁移。** 表结构变更必须手动执行：

```bash
npm run db:init      # 幂等建表（不会清数据）

# 给已有表加列时 db:init 不生效，必须手动 ALTER：
npx wrangler d1 execute wardogs-anticheat --remote --command="ALTER TABLE xxx ADD COLUMN yyy TEXT"
```

> ⚠️ **不要用 `npm run db:reset`**（会清空所有真实数据），除非确定要推倒重来。日常改表一律用 `ALTER TABLE`。

## 6. 密钥管理

生产密钥存在 Cloudflare（`wrangler secret`），**不进 git**：

```bash
npx wrangler secret put <NAME>       # 设置（会提示输入）
npx wrangler secret delete <NAME>    # 删除
npx wrangler secret list             # 列出（只显示名字不显示值）
```

当前用到的密钥（`src/types.ts` 的 `Env` 定义）：

| 名称 | 作用 |
| --- | --- |
| `FORWARD_TOKEN` | 转发鉴权（Nightwatch 转发带 `Authorization: Bearer`） |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | Nightwatch 工作台登录 |
| `STEAM_API_KEY` | Steam VAC 查询 |
| `ADMIN_TOKEN` | 后台查询接口鉴权（可选） |
| `NOTIFY_WEBHOOK` | 封禁通知 webhook（可选） |

本地参考值在 `.env`（已被 gitignore）；`.env.example` 是模板（已提交）。

## 7. 常见修改示例

**改爆头率阈值（60% → 70%）**
```ts
// src/config.ts
headshotPercentThreshold: 70,
```
然后 `npm run deploy`。

**加一位老板**
```ts
// src/config.ts
welcomeList: ["76561198242579804", "76561198144091246", "76561198995860944", "新steamId"],
```

**查询当前数据（不用进 CF 控制台）**
```bash
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT * FROM players ORDER BY karma ASC LIMIT 20"
```

**查看 Worker 错误**
```bash
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT * FROM worker_errors ORDER BY id DESC LIMIT 20"
```
