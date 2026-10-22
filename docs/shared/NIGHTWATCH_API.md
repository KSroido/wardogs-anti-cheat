# Nightwatch 工作台 API 说明

> 反作弊 Worker 通过 `src/shared/rcon.ts` 调用 **Nightwatch 工作台 API**（`nightwatch.to`），
> 而非直连游戏服 RCON。原因：游戏服 RCON 的 IP 会被 Cloudflare Worker
> 出站拦截（`error 1003`），而 Nightwatch 走域名、后端本来就能连游戏服。
>
> Base：`https://nightwatch.to`（旧域名 `nightwatch.wardogshub.net` 已弃用）
> serverId：`01a0ec3f-43b2-7ddc-9068-a164c8018c8a`（也缓存于 D1 `flags.nw_server_id`）
>
> **四个 Worker（hook / cron / friends / switch）都会调这些接口**，所以每个都要配 `NIGHTWATCH_USERNAME/PASSWORD`。

## 鉴权（登录拿 JWT）

1. `POST /api/identity/login`，body `{ userName, password }`，返回 `accessToken`（JWT，24h 有效）+ `expiresAt`。
2. 之后所有请求带 `Authorization: Bearer <JWT>`。
3. Worker 把 JWT + 过期时间缓存到 D1 `flags`（`nw_token` / `nw_token_expires`），过期自动重新登录。

```jsonc
// POST /api/identity/login
{ "userName": "...", "password": "..." }
// → { "accessToken": "eyJ...", "expiresAt": "2026-10-02T12:18:44.7+00:00", ... }
```

> 这套 JWT 只管**下半文的「接口清单（都需 JWT）」**。
> `/api/public/stats/*` 是另一套鉴权（`X-Api-Key`），见那一节 —— 别拿 JWT 去打。

## 接口清单（都需 JWT）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /api/WardogsServer` | 服务器列表（拿 serverId） |
| `GET /api/servers/{serverId}/status` | 服务器状态（含 `players.current` 人数） |
| `GET /api/servers/{serverId}/players` | 玩家列表（steamid↔用户名/faction/kills/deaths 映射） |
| `GET /api/server-log` | 进服/离开/换队日志（Join & team log）。query：`serverId`、`kind`（`join`/`leave`/`staff`/`team`/`switch`/`teamHopping`）、`take`。返回 `{ total, skip, take, items:[{ id, at, steamId, playerName, kind, faction, previousFaction, cause, actor, ... }] }`，按 `at` 倒序。`cause=staff` / `actor=<管理员>` 表示管理员发起的换队 |
| `PUT /api/servers/{serverId}/players/{steamId}/faction` | **切换队伍**，body `{ faction }`（faction 取值：`Lonestar` / `Manticore` / `Valkyra`）。由前端 `js/api.js` 的 `changeFaction()` 确认；服务端改阵营时会顺带击杀该玩家 |
| `POST /api/servers/{serverId}/bans` | 封禁，body `{ steamId, reason }`（**可封离线玩家**） |
| `DELETE /api/servers/{serverId}/bans/{steamId}` | 解封 |
| `POST /api/servers/{serverId}/broadcast` | 全服公告，body `{ message }` |
| `POST /api/servers/{serverId}/players/{steamId}/kick` | 踢人 |
| `POST /api/servers/{serverId}/players/{steamId}/message` | **私聊/悄悄话**，body `{ message }`（可选 `kind`：`warn` / `punish`），成功返回 **204** |
| `GET /api/servers/{serverId}/reserved-slots` | 预留位列表 → `{ reservedSlots: [{ steamId, name, reason, expiresAtUtc }] }`。`expiresAtUtc` 为空 = **永久**预留。由前端 `js/api.js` 的 `reservedSlots()` 确认 |
| `POST /api/servers/{serverId}/reserved-slots` | 新增/覆盖预留位，body `{ steamId, playerName, expiresAtUtc(ISO UTC), reason }`；`expiresAtUtc` 留空 = 永久。由前端 `js/api.js` 的 `addReserved()` 确认 |
| `DELETE /api/servers/{serverId}/reserved-slots/{steamId}` | 删除预留位 |
| `GET /api/servers/{serverId}/settings` | **服务器游戏设置**（整份）：`maxPlayers`(人数上限) / **`maxReservedSlots`(预留位上限)** / `minPlayerLevel` / `maxPlayerLevel` / `minPlayerCash` / `maxPlayerCash` / `scorePeriod` / `lockOverpopulatedTeams` / `overpopulatedTeamThreshold` / `serverName` / `bannerUrl` / `joinPassword` / `writable` … 由前端 `js/api.js` 的 `gameSettings()` 确认（NW 面板 `#game` 页就是它） |
| `PUT /api/servers/{serverId}/settings` | 写回游戏设置。⚠️ **payload 必须是完整对象**：NW 面板自己的写法是 `GET` 一份 → `Object.assign({}, current)` → 只覆盖要改的键 → `PUT`（见 `js/app.js` 的 `applyPresetTo`）。只 PUT 一个字段会把 `serverName` 之类的字段清掉 |

> 我们只用其中的 `maxReservedSlots`（预留位数量自动调整，见 `src/cron/reserved-auto.ts`）。

> ⚠️ **`POST /reserved-slots` 是覆盖语义**：同一 steamId 再发一次会替换原来的 `expiresAtUtc`（原本剩 9 天，直接发「2 天」会变成 2 天）。要「加天数」必须先 `GET` 现有剩余到期，再写 `max(剩余, 现在) + N 天`（见 `src/cron/reserved.ts`）。

> `createBan` 还支持 `expiresAtUtc`（临时封禁）和 `playerName`；离线玩家也能封，记录后下次进服生效。

## 公开统计接口（`/api/public/stats/*`，**只读，另一套鉴权**）

> ⚠️ **跟上面那套接口清单不是一回事**，别混用鉴权：
>
> | | 管理接口（上面那些） | 公开统计接口（这里） |
> | --- | --- | --- |
> | 鉴权 | `Authorization: Bearer <JWT>`（登录换 token） | `X-Api-Key: nw_…` 静态 key |
> | 方法 | GET / POST / PUT / DELETE | **只有 GET** |
> | 能改数据 | 能（封禁、换队、公告…） | **不能，纯只读** |
>
> key 形如 `nw_…`。任何网站都能调（开放 CORS），所以**不要**指望它保密 ——
> 它只适合做公开排行榜/统计页，不适合当管理凭证用。

限制（对方给的规则）：

- **上限 120 次/分钟**。
- 数据**每分钟刷新一次**，别做高频轮询。
- `server` 参数**留空 = 所有服加在一起**（不要硬编我们那台 serverId 才能拿全量）。

| 方法/路径 | 说明 |
| --- | --- |
| `GET /api/public/stats/community` | 社区总览：`name`、`servers`（各服及其 id，**要用就填到 `server=`**）、`totals` |
| `GET /api/public/stats/top` | 排行榜。query：`sort`、`limit`（**单页最多 100 行**）、`offset`、`server`、`search` |
| `GET /api/public/stats/top?weapon=<cause>` | 单个武器的全时段榜。武器 `cause` 取值来自 `/weapons` |
| `GET /api/public/stats/players/<steamId>` | 单个玩家：`totals`、`rank`、每把武器、`nemesis`（宿敌）、`favourite target`、以及**每台服务器**的分项 |
| `GET /api/public/stats/weapons` | 所有武器的击杀数、爆头率，以及每个武器的头名玩家 |
| `GET /api/public/stats/matches?limit=10` | **最近 48 小时**的比赛，带完整记分板；正在跑的那场 `live: true` |

`sort` 可选值：`kills`、`kd`、`deaths`、`headshots`、`hs`、`longest`、`distance`、
`matches`、`best`、`kpm`、`recent`、`teamkills`。

### 时间范围（`period`）

| 写法 | 含义 |
| --- | --- |
| 不带 `period` | **全时段**（all time） |
| `period=month` | 本月至今 |
| `period=2026-10` | 指定那一个月 |

`/top` 和 `/community` 都吃 `period`。

⚠️ **月份在德国时间午夜翻页**，不是 UTC、也不是本地时区。所以拿「本月」的数据时，
**别自己算月初月末**，直接读响应里的 `period` / `periodStartUtc` / `periodEndUtc`
三个字段 —— 它们写明了这次请求实际算的是哪一段，跨月翻页那几分钟手算的区间一定对不上。

### Webhook

面板里可以把 **比赛记分板（Match scoreboard）** 或 **每日 top 玩家（Daily top players）**
推到指定 webhook 上。

- 目标是 **Discord** → 收到一张**表格**（Discord 消息格式）。
- 目标是**其他任意 URL** → 收到 **JSON，全部内容都在 `data` 字段下**。

## 我们的封装（src/shared/rcon.ts）

| 函数 | 用途 |
| --- | --- |
| `getStatus(env)` | 服务器状态（满人判断） |
| `getPlayers(env)` | 玩家列表（改名检测） |
| `getServerLog(env, { kind, take })` | 服务器日志（进服事件等） |
| `changeFaction(env, steamId, faction)` | 切换玩家队伍（自动平衡用） |
| `banPlayer(env, steamId, reason, playerName?)` | **永久封禁**单玩家（body 与面板 `createBan()` 对齐，`playerName` 建议带上，否则面板里按名字搜不到）。**用于 Steam 账户风险（`region.ts`）和 `frequent_rename`（`permban`）** |
| `kickPlayer(env, steamId, reason)` | **踢出**单玩家：`POST /players/{steamId}/kick`，body `{ reason }`（**必填非空**）。即时、临时、不写 bans 表。用于**业力 ≤ 0 踢出**和**禁止武器硬规则** |
| `broadcast(env, message)` | 全服公告 |
| `whisper(env, steamId, message)` | 私聊/悄悄话（单人） |
| `unban(env, steamId)` | 解封 |
| `banAndAnnounce(env, name, steamId, reason)` | **封禁 + 公告**（作弊封禁后广播）。**当前不在用** |
| `reservedSlots(env)` | 预留位列表（`reserved.ts` 计算叠加天数用） |
| `setReservedSlot(env, steamId, playerName, expiresAtUtc, reason?)` | 新增/覆盖预留位（**覆盖**语义，注意先读剩余） |
| `listBans(env)` | 面板 bans 表原文（`{ bans: [...] }`），对账「封禁到底有没有进面板」用 |
| `getBanSync(env)` | 封禁共享/看门狗开关（`banWatchEnabled` 等四个），查「重启后封禁会不会被重下」用 |

> ⚠️ **当前的统计/排行数据是我们自己在 D1 里算的**（`players` / `player_stats` 表），
> 没用上面那个 `/api/public/stats/*`。两边数字对不上是正常的：D1 侧只统计反作弊
> 收到的事件，NW 侧是全量。两套数据别混着比。

### ⚠️ 封禁的三件容易搞错的事

**1) 只有 POST /bans 能改面板数据，其余都是只读。** 面板 bans 表格每行只有
`Unban` 按钮 —— **没有「编辑理由」的功能**。想改一条已存在封禁的理由，只能
DELETE 再 POST（见 [OPERATIONS.md](OPERATIONS.md#清理面板封禁理由里的重复申诉提示)）。

**2) 封禁记录会不会在服务器重启后还在，取决于 `banWatchEnabled`，不取决于有没有走 API。**
`POST /bans` 会把记录写进 NW 自己的 bans 表（持久），但把它**真正推给正在跑的服务器**
是另一件事。`GET /api/WardogsServer/{id}/ban-sync` 的 `banWatchEnabled`（面板上叫
"Ban watchdog"，默认关）开着时 NW 才会持续盯着 bans 表重新下发；**关着的话服务器
一重启就得手工重配全部封禁**。排查这类问题先看这个开关，别先怀疑调用路径。

**3) 一次调用返回 2xx ≠ 面板里就有一条对得上的记录。** 对已封过的 steamId 重复 POST，
NW 可能直接返回成功而不新建记录。所以判断「封禁到底存不存在」要**回读**
`GET /api/servers/{id}/bans` 对账，不要只看 `r.ok`。

踢出/封禁的公告与 reason 分工（2026-10-16 起）：

- 写进 NW 的 `reason`（NW 自带踢出/封禁公告会展示它）= `CONFIG.kickBanReason` / `mineBanReason`（公告口径），
  规则细节在末尾括号里；`banPlayer()` 还会统一追加 `| 申诉请加群597583175`；
- **我们自己的**全服公告 = `CONFIG.kickBanAnnounce` / `mineBanAnnounce`，由 D1 flag `announce_kickban` 控制
  （默认开，`'0'` = 完全不播）。NW 那边开了自带的踢出/封禁公告时，把它设成 `'0'`，两边就不会重复播报。

> ⚠️ **whisper 单条上限 256 字符**（实测 256 通过、257 → HTTP 400，按字符计不按字节）。
> `whisper()` 超过 `CONFIG.whisperMaxLength` 会自动在标点处分段、逐条发送。
> 广播（`broadcast`）按 200 字符留安全余量。
>
> 封禁**理由**由 `banPlayer()` 统一追加申诉提示：`<理由> | 申诉请加群597583175`（超长会截断明细但保证后缀完整）。

## 熔断（429 / `auth_locked_out` 退避）

`rcon.ts` 对 Nightwatch 调用做了**熔断**，避免「NW 一抽风 / 换域名后旧 token 作废」时我们每分钟狂发请求、
把账号打成 `auth_locked_out: Too many failed authentication attempts`（2026-10-10 实测踩过这个坑）。

- **分类拉闸**：按端点类别分两道闸 ——
  - `live`：会打游戏服（NW→RCON）的端点 `/status` `/players` `/broadcast` `/server-log` `/reserved-slots`；
  - `control`：纯数据库 / 设置端点（登录 / `/bans` / `/ban-sync`）。
  两类**互不牵连**：游戏服那一类被限流时，封禁 / 设置照常。
- **命中即拉闸**：响应是 `429`，或 body 含 `auth_locked_out` → 该类熔断打开，退避时间按连续命中次数
  从 `CONFIG.nwBreakerBackoffMinutes`（默认 `[5,10,20,30]` 分钟）取下一档；冷却期内**直接跳过、不发包**。
- **成功即闭合**：任一次成功调用把该类的闸复位、连续计数清零（下次 429 从第一档重新开始）。
- **401 自愈**：收到 401（如换域名后旧 JWT 作废）会清掉缓存的 `nw_token` **重新登录一次**再重试，
  不会再拿着废 token 反复打。
- 状态存 D1 flags：`nw_breaker_live_until` / `nw_breaker_live_strikes` / `nw_breaker_control_until` /
  `nw_breaker_control_strikes`；`GET /diagnose` 的 `nwBreaker` 能看到当前闸门状态。
- 每次拉闸会往 `worker_errors` 写一行 `breaker(live/control) tripped -> Nmin (strike N)`。

> 排查「NW 接口挂了」时先看 `/diagnose`：`nwBreaker.live.until` 在未来 = 我们正在对游戏服那类接口退避；
> `worker_errors` 里最近有没有 `breaker(...) tripped`。

## 密钥

| 名称 | 说明 |
| --- | --- |
| `NIGHTWATCH_USERNAME` | Nightwatch 工作台用户名 |
| `NIGHTWATCH_PASSWORD` | Nightwatch 工作台密码 |

两者存在 Cloudflare Worker secret 里（`wrangler secret put`，**四个 Worker 都要设**，
四个 Worker 现均由 CI 自动同步 —— 见 [DEPLOY.md](DEPLOY.md#2-worker-运行时密钥wrangler-secret-put不跨-worker-继承)）。

| 名称 | 说明 |
| --- | --- |
| `nw_…`（`X-Api-Key`） | 公开统计接口的静态 key，**目前代码里没用到**，先记在这儿备用 |
