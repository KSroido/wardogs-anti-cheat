# Worker 1：转发 Worker（hook）

| 项 | 值 |
| --- | --- |
| Worker 名 | `wardogs-anticheat` |
| 入口 | [`src/hook/index.ts`](../../src/hook/index.ts) |
| 配置 | [`wrangler.jsonc`](../../wrangler.jsonc) |
| 域名 | `https://wardogs.ksroido.art`（自定义域名，DNS 已托管在 CF） |
| 触发方式 | **只有 HTTP 请求**（Nightwatch 主动 POST），**没有 cron** |
| D1 | `wardogs-anticheat`（与 cron Worker 共用） |
| 部署 | `npm run deploy` → `wrangler deploy`（CI 自动） |

## 职责

1. **接收 Nightwatch 转发的击杀事件**（`POST` 任意路径，鉴权 `Authorization: Bearer FORWARD_TOKEN`）。
2. 归一化字段 → 写 D1（`raw_events` / `kills` / `players` / `player_stats`）。
3. 聚合统计 + 跑判定规则 → 扣业力 → 写 `karma_events`。
4. 业力 ≤ 0 → 写 `actions` 队列 → **踢出**（`kickPlayer`）+ 全服公告。
5. 禁止武器硬规则（`cause` 命中禁止武器名单：`atmine`/`sr_04`/`mmgl`）→ 立即**踢出**使用者。名单存 D1 `settings.bannedWeapons`（面板可改）。
6. VAC / Steam 区域 / 等级 / 可见性查询（`src/shared/steam.ts`）。
7. `matchId` / `match_state` 变化时重置全服业力 + 欢迎在线赞助商。
8. `match_state` 换局时**顺手给赚钱统计补采一次** `/players`（每局只多 1 次 NW 请求；钱不在 feed 里、
   cron 每分钟才采一次，补采把「刚结束那一局的最终值」抓下来）：
   `PostMatch` 是最理想的时机，但它**不保证送达**（实测出现过 11 小时没有一条），
   所以 `PreMatch` 也补一次（记在**旧局**的 epoch 上，不会污染新局）。见
   [../shared/MECHANISMS.md](../shared/MECHANISMS.md#对局赚钱统计cash) 与 `src/shared/cash.ts`。
9. 提供 GET 后台查询接口。

## 路由（`https://wardogs.ksroido.art/…`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `POST` | **任意路径**（实际是 `/api/ingest/events`） | `Bearer FORWARD_TOKEN` | 接收 Nightwatch 击杀转发；原始 JSON 存 `raw_events`。任意 POST 路径都收，兼容转发可能带的子路径 |
| `GET` | `/` | 无 | 健康检查，返回 `{"ok":true,"service":"wardogs-anti-cheat"}` |
| `GET` | `/players` | `Bearer ADMIN_TOKEN` | 玩家列表（业力 + VAC/游戏封禁数 + 区域标记 + 统计） |
| `GET` | `/players/:steamId` | `Bearer ADMIN_TOKEN` | 单玩家详情 `{player, stats}` |
| `GET` | `/actions` | `Bearer ADMIN_TOKEN` | 待处理的踢出/封禁动作队列（`status='pending'`） |
| `GET` | `/karma` | `Bearer ADMIN_TOKEN` | 业力扣分记录（审计，最新在前） |
| `GET` | `/diagnose` | `Bearer FORWARD_TOKEN` | 诊断：NW 面板 bans 表 vs 我们已执行的封禁对账 + `banSync` 四个开关。**含 steamId，务必保留鉴权** |
| 其它 | 任意 | — | `404 {"error":"not found"}` |

> ⚠️ 路径**末尾的 `/` 会被自动去掉**（`/players/` 等同 `/players`）。
> `ADMIN_TOKEN` 未设置时绝大部分 GET 查询接口**不鉴权**（只建议开发期这么用）；`/diagnose` 用的是 `FORWARD_TOKEN`。
> `/friends`（部队好友排查页）、`/dashboard`（后台面板）、`/cash`（对局赚钱榜）**不在本 Worker**，是独立第三个 Worker（Route `wardogs.ksroido.art/friends*` + `/dashboard*` + `/cash*`）——见 [../friends/README.md](../friends/README.md)。
> 转发鉴权 `FORWARD_TOKEN` **未设置时也不校验** —— 上线前务必设置。
> 数据格式与字段映射见 [../shared/DATA_FORMAT.md](../shared/DATA_FORMAT.md)。

## 所需密钥（`wrangler secret`，**不会跨 Worker 继承**）

| 名称 | 必需 | 作用 | 缺失后果 |
| --- | --- | --- | --- |
| `FORWARD_TOKEN` | ✅ | 校验 Nightwatch 转发 | 不设置则不鉴权（ Anyone 都能 POST 伪造数据） |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | ✅ | 登录 Nightwatch 工作台，**判定命中后要真正封禁/公告** | 业力扣到 0 只会写 `actions` 表，**不会真的踢人** |
| `STEAM_API_KEY` | 建议 | `ISteamUser/GetPlayerBans` 查 VAC/游戏封禁；`GetPlayerSummaries`/`GetSteamLevel` 查区域/等级/可见性 | VAC 规则不生效；Steam 账户风险检查不生效 |
| `ADMIN_TOKEN` | 可选 | GET 查询接口鉴权 | 查询接口对公网开放 |
| `NOTIFY_WEBHOOK` | 可选 | 封禁通知 webhook | 不发通知 |

```bash
npx wrangler secret put FORWARD_TOKEN
npx wrangler secret put NIGHTWATCH_USERNAME
npx wrangler secret put NIGHTWATCH_PASSWORD
npx wrangler secret put STEAM_API_KEY
```

> CI（`deploy.yml`）的「Sync hook secrets」步骤会把 `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY` 自动写进 hook Worker（GitHub Secrets 没配的跳过）；**`FORWARD_TOKEN` / `ADMIN_TOKEN` 仍需手动 `wrangler secret put` 一次**（`wrangler deploy` 不会删除已存在的 secret）。
>
> **2026-10-23 起**：`FORWARD_TOKEN` 已加入 `D:\wardogs-ops\wardogs-ops.mjs` 的 hook secret 同步清单（值放仓库外的 `D:\wardogs-ops\.env.local`），`node wardogs-ops.mjs deploy` 会自动带上。
> 当天发现此前 hook **根本没设过** `FORWARD_TOKEN`，即转发入口对公网完全开放（任何人可 POST 伪造击杀）；现已设值并验证：正确 token → 200，无 token / 错 token → 401。
> 轮换步骤：NW 面板改 token → 把同一个值写进 `.env.local` 的 `FORWARD_TOKEN` → `cd D:\wardogs-ops && node wardogs-ops.mjs deploy --repo anticheat`（或单独 `wrangler secret put FORWARD_TOKEN`）。**两边必须同时改**，只改一边会导致转发 401、击杀数据全丢。

## 排错

| 现象 | 查什么 |
| --- | --- |
| Nightwatch 转发没进 D1 | 看 hook 的日志：`wrangler tail --config wrangler.jsonc`；确认 Nightwatch 控制台的转发 token 与 `FORWARD_TOKEN` 一致 |
| 401 unauthorized | 转发头带的是 `Bearer <Nightwatch token>`，要和 `FORWARD_TOKEN` 完全一致（注意换行/空格） |
| `raw_events` 有数据但没进 `kills` | 看 `worker_errors` 表（异常都写进去了），见 [../shared/OPERATIONS.md](../shared/OPERATIONS.md) |
| 业力扣了但人没被踢 | `actions` 表有记录但没 `executed_at` → 多半是 `NIGHTWATCH_USERNAME/PASSWORD` 没配或登录失败；看日志里的登录报错 |
| VAC 规则不触发 | `players.vac_checked_at` 是否为空（24h 内不重查）；`STEAM_API_KEY` 是否配了；`vac_ban_count` / `game_ban_count` 是否 > 0 |
| NW 调用被限流/锁死 | `/diagnose` 的 `nwBreaker`：`live.until` 在未来 = 正在对游戏服类接口退避；`worker_errors` 有 `breaker(...) tripped`。见 [../shared/NIGHTWATCH_API.md](../shared/NIGHTWATCH_API.md#熔断-429--auth_locked_out-退避) |
| `server_full = 0` | 判定只在满人时执行，人数由 **cron Worker** 写这个 flag → 去 [cron/README.md](README.md) 查心跳 |

```powershell
# 本地看实时日志
npx wrangler tail --config wrangler.jsonc

# 快速自查
Invoke-RestMethod https://wardogs.ksroido.art/            # 应返回 ok:true
```