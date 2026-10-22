# 数据格式与字段维护指南（Data Format & Field Mapping）

> 面向开发组：本文档说明 Nightwatch 转发过来的原始数据长什么样、如何鉴权、以及字段如何映射到 D1。
> 修改字段映射只动 `src/hook/service.ts` 的 `toKill()`；改表结构走 `migrations/`（见 [DEPLOY.md](DEPLOY.md#d1-数据库)）。
>
> ⚠️ **Season 2 改版（2026-10-15 实测）**：feed 从「只有 killed」变成四种事件
> `killed` / `player_joined` / `player_left` / `match_state`，字段见 §2/§2.5；
> killed 新增 `killerFaction` / `victimFaction` / `teamkill` / `distance`；
> `contextTags` 变**稀疏**（只在非默认时出现），**不再打 Suicide / TooFar / LongShot**。

## 1. 转发与鉴权（如何 POST）

Nightwatch 会把击杀事件 **POST 到 hook Worker**（Cloudflare Worker + 自定义域名 `wardogs.ksroido.art`），
路径通常是 `/api/ingest/events`（Worker 现在**任意路径的 POST 都收**，所以路径无所谓）。

**鉴权头**：

```
POST https://wardogs.ksroido.art/api/ingest/events
Authorization: Bearer <FORWARD_TOKEN>
Content-Type: application/json
```

- `<FORWARD_TOKEN>` 就是 Nightwatch 控制台「Kill feed setup」里那个 token（`2c0bbd...`）。
- 我们 Worker 侧校验：`src/hook/index.ts` → `forwardAuthorized()`，比对环境变量 `FORWARD_TOKEN`（用 `wrangler secret put FORWARD_TOKEN` 设置）。
- 未设置 `FORWARD_TOKEN` 时不校验（仅开发期，上线前务必设置）。

## 2. 原始数据结构（envelope）

外层信封：

```jsonc
{
  "serverId": "d2aad916-85e0-405b-ae62-b66620bd5751",  // 服务器 id（在外层，会被继承到每条事件）
  "serverName": "#0【WDCN】禁武装载具|…",                // 服务器名
  "events": [ /* 一到多条事件 */ ]
}
```

### 2.1 `killed`（击杀；Season 2 实测样例）

```jsonc
{
  "eventId": "7B14763D-E915-4179-843E-DD3691EE0AA8",  // 事件唯一 id（可用于去重）
  "type": "killed",
  "eventTime": 1600.7406005859375,                     // 比赛内时间（秒，非绝对时间戳）
  "matchId": "ca1cf54b-fc01-488b-b838-c3109226eac2",   // 对局 id ⚠️ 同图多局共用，换图才变！
  "mapName": "Kavkazi",                                // 地图
  "killerName": "老北京烤肉",
  "killerId": "-8db2-1ced27243c54",                    // 击杀者游戏内 id（非 steamid）
  "killerSteamId": "76561199153472969",                // 击杀者 steamid
  "killerFaction": "Manticore",                        // ★ Season 2 新增：阵营
  "victimName": "[让我看看] 芙兰的水晶",
  "victimId": "-ae75-bf05dc27a915",
  "victimSteamId": "76561198290169068",
  "victimFaction": "Lonestar",                         // ★ Season 2 新增：阵营
  "teamkill": false,                                   // ★ Season 2 新增：同阵营击杀
  "cause": "Id.Item.AK74M",                            // 武器/致死原因
  "distance": 5260.35,                                 // ★ Season 2 新增：距离，单位**厘米**（5260cm = 52.6m）
  "contextTags": [                                     // ★ Season 2 起**稀疏**：只在非默认时出现
    "Meta.Progression.Context.Player.KillContext.Headshot"
  ]
}
```

**变体**：
- **自杀 / 环境死亡**：**没有 killer 系字段**（只有 victim 系 + `victimFaction`，且通常没有 `cause`/`distance`/`contextTags`）。Season 2 **不再打 `Meta.PlayerKillFlag.Player.Suicide` 标签** —— 我们按「有 victim 没有 killer」判定自杀（`toKill()`）。
- `contextTags` 实测 7 天里只出现过：`Headshot` / `Falling` / `VehicleExplosion` / `Penetration` / `RoadKill` / `WeaponMelee` / `Ricochet` / `Backblast` 和 `Meta.PlayerKillFlag.Player.Local.Kill/Death`。**`TooFar` / `LongShot` / `Suicide` 从不出现**（过远击杀改按 `distance` 数值判定，见 §3）。

### 2.2 `player_joined` / `player_left`（实时进出服；Season 2 新增）

```jsonc
{
  "eventId": "91A4A801-5432-4985-9AE4-A63FDE31DC76",
  "type": "player_joined",                 // 或 "player_left"
  "eventTime": 2491.0665507093072,
  "matchId": "ca1cf54b-fc01-488b-b838-c3109226eac2",
  "mapName": "Kavkazi",
  "playerName": "深渊巨口--姚晨",
  "playerId": "-bef7-929b96170495",
  "playerSteamId": "76561198166114723",
  "players": 98                            // ★ 该事件发生时的当前在线人数
}
```

hook 收到后落 D1 `feed_events` 表（UNIQUE(type, event_id) 防重发），cron Worker 沿游标消费：
`player_joined` → 进服私聊 / 赞助商欢迎 / 暖服提示（`src/cron/join.ts`）；
`player_left` → 管理员下线播报（`src/cron/leave.ts`，默认关）+ 自动平衡的「新进服」判定（`src/cron/balance.ts`）。
替代了旧版对 Nightwatch `/api/server-log?kind=team/leave` 的轮询。

### 2.3 `match_state`（对局状态；Season 2 新增）

```jsonc
{
  "eventId": "964B7D1E-D355-4464-81D0-BCED52A84708",
  "type": "match_state",
  "eventTime": 124.0853923112154,
  "matchId": "ca1cf54b-fc01-488b-b838-c3109226eac2",
  "mapName": "Kavkazi",
  "state": "MatchState.Playing.KOTH"
}
```

实测 `state` 全集（一局的生命周期，**顺序**）：

| state | 出现时机 | 我们的处置 |
| --- | --- | --- |
| `MatchState.PreMatch` | 换图后的第一局；此后**每局开始**也各发一条 | **全服重置**（业力/统计/每局进度）+ 赞助商欢迎 |
| `MatchState.PreMatch.WaitingForWorldLoad` | PreMatch 子状态 | 忽略 |
| `MatchState.PreMatch.WaitingForPlayers(.PlayerCount)` | 等人阶段 | 忽略 |
| `MatchState.Playing[.KOTH]` | 本局正式开打 | PreMatch 漏转发时兜底重置；正常只推进 phase |
| `MatchState.PostMatch` | 本局结束 | 只标记 phase（下一局任何信号都算新局） |

> ⚠️ **关键实测**：同一张图的第 1 / 第 2 / 第 3 局**共用同一个 matchId**（matchId 只在换图时变）。
> 旧版「matchId 变了才重置」因此只在换图时触发 = 业力跨局累积（bug）。
> 现在 hook 以 match_state 驱动 phase 状态机（`src/hook/service.ts` `maybeResetMatch`），
> 并维护 `flags.match_epoch`（每局 +1）供「每局」语义的模块分桶（换边额度、赚钱榜曲线）。

> 字段名是 **camelCase**，但前端同时兼容 PascalCase（`KillerName` 等）。我们的 `util.pick()` 两种都读，
> 所以 hub 端大小写变了也不会崩。

## 3. contextTags 语义（判定全靠它）

**Season 2 起 `contextTags` 是稀疏的**：只在「非默认」时出现（11330 条 killed 里只有 2476 条带 Headshot）。
目前实际出现的标签全集（7 天实测）：

| 标签 | 含义 |
| --- | --- |
| `Meta.Progression.Context.Player.KillContext.Headshot` | 爆头 |
| `Meta.Progression.Context.Player.KillContext.Penetration` | 穿透 |
| `Meta.Progression.Context.Player.KillContext.WeaponMelee` | 近战 |
| `Meta.Progression.Context.Player.KillContext.RoadKill` | 载具碾压 |
| `Meta.Progression.Context.Player.KillContext.VehicleExplosion` | 载具爆炸 |
| `Meta.Progression.Context.Player.KillContext.Falling` | 坠落 |
| `Meta.Progression.Context.Player.KillContext.Ricochet` | 跳弹 |
| `Meta.Progression.Context.Player.KillContext.Backblast` | 后喷 |
| `Meta.PlayerKillFlag.Player.Local.Kill` | 记为击杀 |
| `Meta.PlayerKillFlag.Player.Local.Death` | 记为死亡 |

**已消失的标签**（旧格式有、新格式从不出现）：

| 标签 | 旧含义 | 现在怎么判 |
| --- | --- | --- |
| `Meta.PlayerKillFlag.Player.Suicide` | 自杀 | 按「有 victim 没有 killer」判定（`toKill()`） |
| `Meta.Progression.Context.Player.KillContext.TooFar` / `LongShot` | 过远击杀 | **改按 `distance` 数值判定**：步兵类（`kill_class=infantry`）且 distance ≥ `CONFIG.tooFarMinMeters`（默认 600m）即过远（`isTooFar()`）。载具/建筑排除（坦克炮本来射程远）。<br>⚠️ `distance` 原始单位是**厘米**（UE 世界单位，前端核对：29386.1 → 294 m），`toMeters()` 已按 ÷100 落库；2026-10-23 之前按 ÷1000 存的行已由 migration 0018 ×10 补齐 |

> `distance` 单位是**厘米**（实测：AK74M 5260 = 52.6m、坦克炮 67445 = 674m），
> 落库前换算成米存 `kills.distance_m`（迁移 0009）。
> 新格式上线后可以拿真实分布校准 `tooFarMinMeters`：
> `SELECT kill_class, MIN(distance_m), AVG(distance_m), MAX(distance_m) FROM kills WHERE at >= '2026-10-16' GROUP BY kill_class`

## 4. 字段映射（raw → 内部 → D1）

| 原始字段 (ingest) | 内部 `KillEvent` | D1 `kills` 列 | 说明 |
| --- | --- | --- | --- |
| `killerName` | `killer` | `killer` | |
| `killerSteamId` | `killerSteamId` | `killer_steam_id` | |
| `killerFaction` | `killerFaction` | `killer_faction` | **Season 2 直接给**，不再从 /players 补 |
| `victimName` | `victim` | `victim` | |
| `victimSteamId` | `victimSteamId` | `victim_steam_id` | |
| `victimFaction` | `victimFaction` | `victim_faction` | 同上 |
| `teamkill` | `teamkill` | （暂不落库，只在 raw 里） | 同阵营击杀；后续可做 TK 规则 |
| `cause` | `weapon` / `cause` | `weapon` / `cause` | |
| `mapName` | `map` | `map` | |
| `matchId` | `matchId` | `match_id` | ⚠️ 同图多局共用；「哪一局」看 `flags.match_epoch` |
| `eventTime` | `matchSeconds` | `match_seconds` | 比赛内秒数 |
| `serverId`/`serverName`（外层） | `serverId`/`serverName` | `server_id`/`server_name` | 继承到每条事件 |
| `contextTags` 含 Headshot | `headshot` | `headshot` | 0/1 |
| （无 killer 字段） | `suicide` | `suicide` | 0/1；Season 2 自杀判定 |
| ~~contextTags 含 TooFar/LongShot~~ → `distance` ≥ 300m 且步兵 | `tooFar` | `too_far` | 0/1；见 §3 |
| `cause` 前缀 | `killClass` | `kill_class` | 见 §5 |
| `distance`（厘米） | `distanceM`（米） | `distance_m` | **Season 2 落库**（迁移 0009）；1cm = 0.01m |

> **地图展示**：库里 / 原始数据里的 `mapName` 是**世界名**（`Kavkazi` / `NorthAmerica` / `Europe` / `Russia`，
> 即服务器 `RotationEntries` 的 `Map=`），群友看的是**游戏内地图名**：
>
> | `Map=`（世界名） | `Experiences=`（**内部代号，勿展示**） | 地图名 |
> | --- | --- | --- |
> | `Kavkazi` | `Bakurani_KOTH_02` | `Bakurani` |
> | `NorthAmerica` | `Detroit_KOTH_01` | `Zestafona` |
> | `Europe` | `Madrid_KOTH_01` | `Ozeti` |
>
> 展示层（`/cash` 页面、QQ 机器人 `/查对局`）用 `shared/util.ts` 的 `mapDisplayName()` 翻译，**落库仍存世界名**。
> 注意两点：① 游戏 `GET /v1/status` 的 `map` **已经是地图名**（实测 `Zestafona`）/ `alternator` 里也是它，
> 只有 `/v1/rotation` 的 `entries[].map` 才是世界名；② `experiences` 前缀**不是**地图名（`Detroit`/`Madrid`
> 是内部代号，曾因此把「本轮地图」显示成 `Detroit`）。
>
> ⚠️ 历史提示：提交 `277307f` 的**提交信息**写成「NorthAmerica=Detroit、Europe=Madrid」（写错了，
> 那是内部代号），该提交**实际的代码**是上表的 `Zestafona` / `Ozeti`。已推送的历史不改写，**以本表为准**。

## 5. 击杀分类（载具 vs 步兵）

`src/shared/util.ts` 的 `classifyCause()`，按 `cause` 前缀分类：

| 前缀 | killClass |
| --- | --- |
| `id.vehicle.*` / `vehicle.variant.*` | `vehicle`（载具武器/载具本体） |
| `id.item.*` / `id.buildtool.*` | `infantry`（步兵武器/工具） |
| `id.buildable.*` | `buildable`（建筑） |
| 其它 / 空 | `other` |

用途：后续对载具击杀和步兵击杀**分开定规则**（例如「过远」判定主要看步兵枪械，载具炮本身射程远）。

## 6. 改动字段要动哪里

- **加/改一个从原始数据取的字段**：改 `src/hook/service.ts` 的 `toKill()`（读原始 → 填 `KillEvent`），
  再改 `src/shared/types.ts` 的 `KillEvent`，再改 `src/shared/db.ts` 的 `insertKill()`（写库），
  再加一条 `migrations/`（`npx wrangler d1 migrations create wardogs-anticheat 描述`）+ 改 `schema.sql`。
- **改判定规则/阈值**：只动 `src/hook/rules.ts`（规则）和 `src/shared/config.ts`（阈值/关键字）。
- **改表结构**：走 `migrations/` 增量迁移，**不要 `db:reset`**（会清空数据）。详见 [DEPLOY.md](DEPLOY.md#d1-数据库)。

## 7. D1 表结构（含 raw_events 存储格式）

所有接收到的转发请求，**原始内容都先完整落在 `raw_events`**，永不丢；归一化后的字段再进其它表。

### 7.1 raw_events（原始转发捕获）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK | 自增 |
| `at` | TEXT | 接收时间（ISO8601） |
| `method` | TEXT | HTTP 方法（恒为 POST） |
| `path` | TEXT | 请求路径（通常 `/api/ingest/events`） |
| `headers` | TEXT(JSON) | 请求头 JSON，含 `authorization`（Bearer token） |
| `body` | TEXT | 原始请求体（原样保存） |
| `parsed` | TEXT(JSON) | `body` 解析后的 JSON（非 JSON 时为 NULL） |

一条示例（`headers` 已精简）：

```jsonc
{
  "id": 3,
  "at": "2026-10-01T05:31:09.046Z",
  "method": "POST",
  "path": "/api/ingest/events",
  "headers": "{\"content-type\":\"application/json\",\"authorization\":\"Bearer 2c0bbd...\"}",
  "body": "{\"serverId\":\"gl3-sgp17-ln\",\"serverName\":\"gl3-sgp17-ln\",\"events\":[...]}",
  "parsed": "{\"serverId\":\"gl3-sgp17-ln\",\"serverName\":\"gl3-sgp17-ln\",\"events\":[...]}"
}
```

- `body` 里的内容就是 §2 那个信封（`{serverId, serverName, events:[...]}`），原始 JSON 完整保留，后续字段理解错了也能从这重放。
- `headers` 里的 `authorization` 是鉴权来源（见 §1）。

### 7.1.1 raw_events 的清理（运维）

raw_events / feed_events 都只进不出。线上库 137MB+，大部分是 raw_events。
定期清老的（保留 30 天够排错用）：

```powershell
npx wrangler d1 execute wardogs-anticheat --remote --command="DELETE FROM raw_events WHERE datetime(at) < datetime('now','-30 days')"
npx wrangler d1 execute wardogs-anticheat --remote --command="DELETE FROM feed_events WHERE datetime(at) < datetime('now','-30 days')"
```

### 7.2 kills（归一化击杀）

`id, at, match_id, match_seconds, server_id, server_name, map, killer, killer_steam_id, killer_faction, victim, victim_steam_id, victim_faction, weapon, cause, kill_class, too_far, headshot, hit_part, suicide, note, raw, distance_m`

### 7.2.1 feed_events（实时进出服事件，Season 2 新增）

`id, at, type(player_joined/player_left/…), event_id, steam_id, player_name, match_id, players`

- hook 落库（`ingest`），cron 消费（`join.ts` / `leave.ts` / `balance.ts`）；
- `UNIQUE(type, event_id)`：Nightwatch 重发同一 POST 时直接丢掉；
- 消费游标：`flags.feed_cursor_<type>`（纯数字 id，逐条 CAS 推进）；
- 只进不出：表会一直涨。清理见下方「运维」。

### 7.3 players（玩家主表）

`steam_id(PK), name, faction, karma, fired_rules, rename_deducted, vac_banned, vac_ban_count, game_ban_count, days_since_last_ban, community_banned, region_allow, vac_checked_at, created_at, updated_at`

> `vac_ban_count` = Steam `NumberOfVACBans`，`game_ban_count` = Steam `NumberOfGameBans`（游戏封禁数）。
> 两者相加就是 Steam 风险检查（`region_vac`）的「封禁记录条数」（**合计 ≥3 → 踢出**），见 [CONFIG.md §8](CONFIG.md#8-steam-账户风险区域--等级--私密--无资料页--vac-封禁记录regionts)。展示用，**不再扣业力**。
> `region_allow`：`1` = 区域合规（默认），`0` = 曾被区域限制标记（见 [MECHANISMS.md](MECHANISMS.md#steam-账户风险区域--等级--私密--无资料页--vac-封禁记录)）。

### 7.4 player_stats（聚合统计）

`steam_id(PK), kills, deaths, headshots, headshot_percent, kill_death_ratio, too_far_kills, long180_kills, long150_kills, last_kill_at, updated_at`

### 7.5 name_changes（改名记录）

`id, steam_id, name, previous_name, match_id, at`

### 7.6 karma_events（业力扣分审计）

`id, at, steam_id, name, rule_id, rule_label, amount, reason`

### 7.7 actions（踢出/封禁队列）

`id, at, steam_id, name, action, reason, status(pending/…), executed_at`

### 7.8 match_cash（对局赚钱统计，`/cash` 的逐人榜）

`match_id, epoch, steam_id, name, faction, map, cash, samples, first_seen, last_seen, updated_at`，
主键 `(match_id, epoch, steam_id)`

- `epoch`：`flags.match_epoch`。Season 2 **同图多局共用 matchId**，`(match_id, epoch)` 才是「一局」；
  不带 epoch 会让同一个 matchId 下多局的榜并成一张（榜首取到上一局的钱，历史 bug，见迁移 0013）。

- 来源：Nightwatch `/api/servers/{id}/players` 的 `cash` 字段 —— **本局赚到的钱**（局内入账，
  **不是**存款/余额），局内单调递增、换局归零。
- 写库：cron 每分钟一次（`cashPoll`，开关 `cash_track` 默认开），
  `ON CONFLICT(match_id, steam_id) DO UPDATE SET cash = MAX(match_cash.cash, excluded.cash), samples = samples + 1`
  —— **幂等**（取最大值），`first_seen` 只在插入时写、之后不覆盖。
- `samples` = 被采样到的次数；**人离场后不再增长**（页面据此标「提前退出」，但成绩照算）。
- `match_id` 同 `kills.match_id`（都来自 NW 的 `matchId`），可跨表对齐。

### 7.9 match_cash_series（对局内「阵营总金钱」时间序列，`/cash` 的 CASH THIS MATCH 图）

`match_id, epoch, minute, faction, cash, players`，主键 `(match_id, epoch, minute, faction)`

- `epoch`：`flags.match_epoch`（hook 收到 match_state PreMatch 时 +1）。Season 2 **同图多局共用 matchId**，
  所以「哪一局」= `(match_id, epoch)`；不带 epoch 会把上一局的钱画进新局曲线开头（假山 bug）。
- `minute`：归整到整分钟的采样时间（同一分钟重写取**较大值**，cron 重跑不产生锯齿点）。
- 每分钟每阵营一条：`cash` = 这一刻**当前在场**该阵营所有玩家的 `cash` 之和（`players` = 该阵营此刻的人数）。
  **算法和 Nightwatch 面板自己一样**（按阵营求和），所以 `cash` 会随玩家进出服上下波动 —— 正常现象。
- 页面上的 `Total` 线 = 三个阵营之和（**不是**全服所有人之和：没有阵营名的玩家不计入，和 NW 的 Total 口径一致）。

### 7.10 cash_snapshots（逐人每分钟现金快照，`/cash` 的「时间段赚钱统计」）

`match_id, epoch, minute, steam_id, name, faction, cash, updated_at`，主键 `(match_id, epoch, minute, steam_id)`

- 每分钟每人一条（同一主键重写取**较大值**，幂等；钱在局内单调，所以较大值更接近真值 ——
  让 hook 的「局末补采」晚一步撞上清零时不会把好值覆盖成 0）；约 100 行/分钟/服。
- 用途：选一段时间 `[from, to]` → 对时段内**每一局**累加**每分钟的正增量**，再**跨局加和**
  → 每个人在这段时间赚了多少（局内单调 ⇒ 等于「时段末 − 时段初」；换局清零/掉钱不会被算成负收入）。
- 采样来源有两处：cron 每分钟一次（`flags.cash_minute` 去重）+ hook 在 `match_state` 换局时
  **补采一次**（`PostMatch` / `PreMatch` 都会试，`flags.cash_post_sample` 每局去重，见 `src/shared/cash.ts`）。
- 保留 `config.cashSnapshotRetentionDays`（30 天），cron 每天 00:00 那轮清理更早的行。
- ⚠️ **从 2026-10-16 起才有数据**。
