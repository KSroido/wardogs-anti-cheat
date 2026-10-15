# 数据格式与字段维护指南（Data Format & Field Mapping）

> 面向开发组：本文档说明 Nightwatch 转发过来的原始数据长什么样、如何鉴权、以及字段如何映射到 D1。
> 修改字段映射只动 `src/hook/service.ts` 的 `toKill()`；改表结构走 `migrations/`（见 [DEPLOY.md](DEPLOY.md#d1-数据库)）。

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
  "serverId": "gl3-sgp17-ln",      // 服务器 id（在外层，会被继承到每条事件）
  "serverName": "gl3-sgp17-ln",    // 服务器名
  "events": [ /* 一到多条事件 */ ]
}
```

每条事件（`type` 目前只见 `"killed"`）：

```jsonc
{
  "eventId": "7B14763D-E915-4179-843E-DD3691EE0AA8",  // 事件唯一 id（可用于去重）
  "type": "killed",                                    // 事件类型
  "eventTime": 13082.2763671875,                       // 比赛内时间（秒，非绝对时间戳）
  "matchId": "f13be6ef-bb24-4cb3-b1bf-be98876396c8",   // 对局 id
  "mapName": "Europe",                                 // 地图
  "killerName": "Mozhe",                               // 击杀者名
  "killerId": "-b6ee-61dacb5c8db6",                    // 击杀者游戏内 id（非 steamid）
  "killerSteamId": "76561199099148860",                // 击杀者 steamid
  "victimName": "閃電",
  "victimId": "-bec9-731fdf3a0c5c",
  "victimSteamId": "76561199529269826",
  "cause": "Id.Item.SR_04",                            // 武器/致死原因
  "distance": 848.16949462890625,                      // 距离数值（暂不落库，见 §4）
  "contextTags": [                                     // 语义标签（重要，见 §3）
    "Meta.Progression.Context.Player.KillContext.Headshot",
    "Meta.PlayerKillFlag.Player.Local.Kill",
    "Meta.PlayerKillFlag.Player.Local.Death"
  ]
}
```

> 字段名是 **camelCase**，但前端同时兼容 PascalCase（`KillerName` 等）。我们的 `util.pick()` 两种都读，
> 所以 hub 端大小写变了也不会崩。

## 3. contextTags 语义（判定全靠它）

目前实际出现的标签全集：

| 标签 | 含义 |
| --- | --- |
| `Meta.Progression.Context.Player.KillContext.Headshot` | 爆头 |
| `Meta.Progression.Context.Player.KillContext.Penetration` | 穿透 |
| `Meta.Progression.Context.Player.KillContext.WeaponMelee` | 近战 |
| `Meta.Progression.Context.Player.KillContext.RoadKill` | 载具碾压 |
| `Meta.Progression.Context.Player.KillContext.VehicleExplosion` | 载具爆炸 |
| `Meta.Progression.Context.Player.KillContext.Falling` | 坠落 |
| `Meta.PlayerKillFlag.Player.Local.Kill` | 记为击杀 |
| `Meta.PlayerKillFlag.Player.Local.Death` | 记为死亡 |
| `Meta.PlayerKillFlag.Player.Suicide` | 自杀 |

**「过远击杀」标签**：距离判定不看 `distance` 数值，而是看 contextTags 里是否出现「过远」标签。
匹配关键字见 `src/shared/config.ts` 的 `tooFarTagKeywords`，默认 `toofar / longshot`（忽略大小写、子串匹配）。
Nightwatch 的标签名是 **`TooFar`** 和 **`LongShot`**（同等权重，各扣 50 分），例如
`Meta.Progression.Context.Player.KillContext.TooFar`。
当前线上数据里还没有出现过这类标签，所以 `too_far_kill` 规则暂时不生效。

> 补充：Nightwatch **同时**会在事件里带一个 `distance` 数值字段（单位=厘米，6306 条样本里 5732 条有值，
> 范围 0.58m ~ 6204m）。目前**不落库、不参与判定**，只保留在 `raw_events` 的原始 JSON 里。
> 分布：0–150m 约 62%，300m 以上约 20%，500–700m 集中出现（载具/炮击）。如果将来 `TooFar` 标签一直不来，
> 可以考虑改用 `distance` + 排除载具类（`kill_class`）来做判定。

## 4. 字段映射（raw → 内部 → D1）

| 原始字段 (ingest) | 内部 `KillEvent` | D1 `kills` 列 | 说明 |
| --- | --- | --- | --- |
| `killerName` | `killer` | `killer` | |
| `killerSteamId` | `killerSteamId` | `killer_steam_id` | |
| `victimName` | `victim` | `victim` | |
| `victimSteamId` | `victimSteamId` | `victim_steam_id` | |
| `cause` | `weapon` / `cause` | `weapon` / `cause` | |
| `mapName` | `map` | `map` | |
| `matchId` | `matchId` | `match_id` | |
| `eventTime` | `matchSeconds` | `match_seconds` | 比赛内秒数 |
| `serverId`/`serverName`（外层） | `serverId`/`serverName` | `server_id`/`server_name` | 继承到每条事件 |
| `contextTags` 含 Headshot | `headshot` | `headshot` | 0/1 |
| `contextTags` 含 Suicide | `suicide` | `suicide` | 0/1 |
| `contextTags` 含 `TooFar` / `LongShot` | `tooFar` | `too_far` | 0/1 |
| `cause` 前缀 | `killClass` | `kill_class` | 见 §5 |
| `distance` | ~~不再落库~~ | ~~`distance_m` 已删~~ | 只保留原始 JSON 在 `raw_events`（详见 §3 补充） |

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

### 7.2 kills（归一化击杀）

`id, at, match_id, match_seconds, server_id, server_name, map, killer, killer_steam_id, killer_faction, victim, victim_steam_id, victim_faction, weapon, cause, kill_class, too_far, headshot, hit_part, suicide, note, raw`

### 7.3 players（玩家主表）

`steam_id(PK), name, faction, karma, fired_rules, rename_deducted, vac_banned, vac_ban_count, game_ban_count, days_since_last_ban, community_banned, region_allow, vac_checked_at, created_at, updated_at`

> `vac_ban_count` = Steam `NumberOfVACBans`，`game_ban_count` = Steam `NumberOfGameBans`（游戏封禁数）。
> 两者相加就是 Steam 风险检查（`region_vac`）的「封禁记录条数」（**合计 ≥3 → 踢出**），见 [CONFIG.md §8](CONFIG.md#8-steam-账户风险区域--等级--私密--无资料页--vac-封禁记录regionts)。展示用，**不再扣业力**。
> `region_allow`：`1` = 区域合规（默认），`0` = 曾被区域限制标记（见 [MECHANISMS.md](MECHANISMS.md#steam-账户风险区域--等级--私密--无资料页--vac-封禁记录)）。

### 7.4 player_stats（聚合统计）

`steam_id(PK), kills, deaths, headshots, headshot_percent, kill_death_ratio, too_far_kills, last_kill_at, updated_at`

### 7.5 name_changes（改名记录）

`id, steam_id, name, previous_name, match_id, at`

### 7.6 karma_events（业力扣分审计）

`id, at, steam_id, name, rule_id, rule_label, amount, reason`

### 7.7 actions（踢出/封禁队列）

`id, at, steam_id, name, action, reason, status(pending/…), executed_at`

### 7.8 match_cash（对局赚钱统计，`/cash` 页面）

`match_id, steam_id, name, faction, map, cash, samples, first_seen, last_seen, updated_at`，主键 `(match_id, steam_id)`

- 来源：Nightwatch `/api/servers/{id}/players` 的 `cash` 字段 —— **本局赚到的钱**（局内入账，
  **不是**存款/余额），局内单调递增、换局归零。
- 写库：cron 每分钟一次（`cashPoll`，开关 `cash_track` 默认开），
  `ON CONFLICT(match_id, steam_id) DO UPDATE SET cash = MAX(match_cash.cash, excluded.cash), samples = samples + 1`
  —— **幂等**（取最大值），`first_seen` 只在插入时写、之后不覆盖。
- `samples` = 被采样到的次数；**人离场后不再增长**（页面据此标「提前退出」，但成绩照算）。
- `match_id` 同 `kills.match_id`（都来自 NW 的 `matchId`），可跨表对齐。

### 7.9 match_cash_series（对局内「阵营总金钱」时间序列，`/cash` 的 CASH THIS MATCH 图）

`match_id, at, faction, cash, players`，主键 `(match_id, at, faction)`

- 每分钟每阵营一条：`cash` = 这一刻**当前在场**该阵营所有玩家的 `cash` 之和（`players` = 该阵营此刻的人数）。
  **算法和 Nightwatch 面板自己一样**（按阵营求和），所以 `cash` 会随玩家进出服上下波动 —— 正常现象。
- 页面上的 `Total` 线 = 三个阵营之和（**不是**全服所有人之和：没有阵营名的玩家不计入，和 NW 的 Total 口径一致）。
- 同一 `(match_id, at, faction)` 重复写就覆盖（同一分钟重跑幂等）。
