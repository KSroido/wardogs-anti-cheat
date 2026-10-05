# Nightwatch 工作台 API 说明

> 反作弊 Worker 通过 `src/rcon.ts` 调用 **Nightwatch 工作台 API**（`nightwatch.wardogshub.net`），
> 而非直连游戏服 RCON。原因：游戏服 RCON 的 IP 会被 Cloudflare Worker
> 出站拦截（`error 1003`），而 Nightwatch 走域名、后端本来就能连游戏服。
>
> Base：`https://nightwatch.wardogshub.net`
> serverId：`01a0ec3f-43b2-7ddc-9068-a164c8018c8a`（也缓存于 D1 `flags.nw_server_id`）
>
> **两个 Worker（hook / cron）都会调这些接口**，所以两边都要配 `NIGHTWATCH_USERNAME/PASSWORD`。

## 鉴权（登录拿 JWT）

1. `POST /api/identity/login`，body `{ userName, password }`，返回 `accessToken`（JWT，24h 有效）+ `expiresAt`。
2. 之后所有请求带 `Authorization: Bearer <JWT>`。
3. Worker 把 JWT + 过期时间缓存到 D1 `flags`（`nw_token` / `nw_token_expires`），过期自动重新登录。

```jsonc
// POST /api/identity/login
{ "userName": "...", "password": "..." }
// → { "accessToken": "eyJ...", "expiresAt": "2026-10-02T12:18:44.7+00:00", ... }
```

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

> ⚠️ **`POST /reserved-slots` 是覆盖语义**：同一 steamId 再发一次会替换原来的 `expiresAtUtc`（原本剩 9 天，直接发「2 天」会变成 2 天）。要「加天数」必须先 `GET` 现有剩余到期，再写 `max(剩余, 现在) + N 天`（见 `src/reserved.ts`）。

> `createBan` 还支持 `expiresAtUtc`（临时封禁）和 `playerName`；离线玩家也能封，记录后下次进服生效。

## 我们的封装（src/rcon.ts）

| 函数 | 用途 |
| --- | --- |
| `getStatus(env)` | 服务器状态（满人判断） |
| `getPlayers(env)` | 玩家列表（改名检测） |
| `getServerLog(env, { kind, take })` | 服务器日志（进服事件等） |
| `changeFaction(env, steamId, faction)` | 切换玩家队伍（自动平衡用） |
| `banPlayer(env, steamId, reason)` | 永久封禁单玩家 |
| `broadcast(env, message)` | 全服公告 |
| `whisper(env, steamId, message)` | 私聊/悄悄话（单人） |
| `unban(env, steamId)` | 解封 |
| `banAndAnnounce(env, name, steamId, reason)` | **封禁 + 公告**（作弊封禁后广播） |
| `reservedSlots(env)` | 预留位列表（`reserved.ts` 计算叠加天数用） |
| `setReservedSlot(env, steamId, playerName, expiresAtUtc, reason?)` | 新增/覆盖预留位（**覆盖**语义，注意先读剩余） |

封禁后公告文案：`<name>因疑似作弊被封禁, 申诉请加Q群`

> ⚠️ **whisper 单条上限 256 字符**（实测 256 通过、257 → HTTP 400，按字符计不按字节）。
> `whisper()` 超过 `CONFIG.whisperMaxLength` 会自动在标点处分段、逐条发送。
> 广播（`broadcast`）按 200 字符留安全余量。
>
> 封禁**理由**由 `banPlayer()` 统一追加申诉提示：`<理由> | 申诉请加群`（超长会截断明细但保证后缀完整）。

## 密钥

| 名称 | 说明 |
| --- | --- |
| `NIGHTWATCH_USERNAME` | Nightwatch 工作台用户名 |
| `NIGHTWATCH_PASSWORD` | Nightwatch 工作台密码 |

两者存在 Cloudflare Worker secret 里（`wrangler secret put`，**两个 Worker 都要设**，
cron Worker 由 CI 自动同步 —— 见 [DEPLOY.md](DEPLOY.md#2-worker-运行时密钥wrangler-secret-put不跨-worker-继承)）。
