# 日常运维（查数据 / 开关 / 排错）

> 约定：所有 D1 命令都要 `--remote`（操作线上库）。仓库里已配好 wrangler，本地直接跑即可；
> 若报 token 相关错误，先 `$env:CLOUDFLARE_API_TOKEN = "<从密码管理器取>"`。

## 常用查询

```powershell
# 所有表（先看有哪些数据）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"

# 业力最低的 20 人（谁快被封了）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT p.steam_id, p.name, p.karma, p.vac_ban_count, p.game_ban_count, p.region_allow, s.kills, s.deaths, s.headshot_percent, s.kill_death_ratio, p.fired_rules FROM players p LEFT JOIN player_stats s ON s.steam_id=p.steam_id ORDER BY p.karma ASC LIMIT 20"

# 某个玩家的全部信息（把 ID 换掉）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT * FROM players WHERE steam_id='76561198074392042'"
npx wrangler d1 execute wardogs-anticheat --command="SELECT * FROM player_stats WHERE steam_id='76561198074392042'"

# 这个玩家被扣过什么（审计）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT at, rule_id, amount, reason FROM karma_events WHERE steam_id='76561198074392042' ORDER BY id DESC"

# 封禁/踢出记录
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT at, steam_id, name, action, reason, status, executed_at FROM actions ORDER BY id DESC LIMIT 30"

# 改名记录
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT at, name, previous_name FROM name_changes WHERE steam_id='xxx' ORDER BY id DESC LIMIT 30"

# 最近原始转发事件（排查数据格式）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT id, at, path, substr(body,1,400) AS body FROM raw_events ORDER BY id DESC LIMIT 5"

# 所有运行时 flag
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT key, value, updated_at FROM flags ORDER BY key"
```

> `wrangler d1 execute` 的 JSON 输出**顶层是数组**。要接管道时：
> `--json ... | ConvertFrom-Json`（PowerShell）→ `[0].results`。
> 别用 `--jq`（PowerShell 下不可靠）。

## D1 flags 速查

`flags` 表是 `key/value/updated_at`，**运行时开关 + 状态都放这里**，改完 cron 下一分钟就生效（不用发版）。

| key | 写的人 | 用途 | 可否手改 |
| --- | --- | --- | --- |
| `server_full` | cron | `1`/`0` 在线人数 ≥ `serverFullThreshold`(90)。**击杀业力判定、改名检测、自动平衡都依赖它** | ❌ 每分钟覆盖 |
| `current_match` | hook | 当前 `matchId`，变化即重置全服业力/统计。**抢锁式重置**（并发转发时只有一个请求会重置） | ❌ |
| `nw_server_id` / `nw_token` / `nw_token_expires` | 两边 | Nightwatch serverId 与 JWT 缓存（24h 有效，过期自动重登） | ❌ 自动维护 |
| `join_cursor` | cron | 进服日志游标（已处理到哪条）。**逐条原子推进**：处理一条前先用条件更新抢锁，重叠的两轮 cron 只有一个能抢到 | ❌ 改了会漏发/重发 |
| `join_last_sent` | cron | 每个 steamId 上次发私聊/欢迎的时间（毫秒），供两个去重窗口用 | ❌ |
| `warmup_tip_sent` | cron | 暖服提示当天已发名单 `{"YYYY-MM-DD":[steamId...]}`，跨天自动只留当天 | ❌ |
| `welcome_sent` | 两边 | 赞助商欢迎最近播报时间 `{steamId:毫秒}`，换局/进服两个入口共用它去重 | 可（清掉某个 id=立刻再播一次） |
| `balance_plan` | cron | 自动平衡状态机（名单 + 阶段）。建计划/消费计划都是原子抢锁 | ❌ 会中断正在进行的平衡 |
| `balance_last_done` | cron | 上次平衡完成时间（冷却用） | 可（临时解除冷却） |
| `region_ban_count` | cron | 区域封禁成功计数（`regionAnnounceEvery` 节流发消息用）。**先抢锁再加**，失败再退回 | 可（改小=下一批就播） |
| `truck_notice_at` | cron | 上次**成功**播报时间戳（毫秒） | ❌ 每轮抢锁 |
| `reserved_prev_count` | cron | **上一轮**在线人数（判断是否「跨越 20 人」触发暖服奖励）。判定成立后先抢锁写成本轮，发卡失败再退回 | ❌ |
| `reserved_daily_grants` | cron | 当天已拿到免排卡的人（每人每天一次） | 可（删掉某人=让他再拿一次） |
| `reserved_draw_day` | cron | 抽奖日期（每天一次） | 可（清掉=今天再抽一次） |
| `auto_balance` | 人 | `'0'` = 关闭自动平衡 | ✅ **开关** |
| `region_check` | 人 | `'0'` = 关闭 Steam 区域限制 | ✅ **开关** |
| `reserved_grant` | 人 | `'0'` = 关闭暖服免排卡赠送/抽奖 | ✅ **开关** |
| `warmup_tip` | 人 | `'0'` = 关闭暖服提示悄悄话 | ✅ **开关** |
| `truck_notice` | 人 | `'0'` = 关闭卡车规则定时播报 | ✅ **开关** |

> `welcome_flagged` 已废弃，残留行可删。

### 开关的标准写法

```powershell
# 关闭（幂等：不存在就插入，存在就更新）
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('region_check','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"

# 恢复
npx wrangler d1 execute wardogs-anticheat --remote --command="UPDATE flags SET value='1', updated_at=datetime('now') WHERE key='region_check'"

# 批量关掉所有定时功能（出故障时最快的止血手段）
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('auto_balance','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('region_check','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('truck_notice','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"
```

> 开关只对 **cron Worker 的定时任务**生效（`region_check` / `auto_balance` / `truck_notice` /
> `reserved_grant` / `warmup_tip`）。地雷硬规则、业力判定在 **hook Worker** 里，**没有运行时开关** ——
> 要停只能改 `config.ts` 发版（如 `mineBanEnabled: false`）。

## 模拟新阈值的命中人数

改完规则阈值**必须**先在 D1 上模拟一遍，确认没有异常大规模误伤：

```powershell
# 例：爆头率阈值从 60% 改成 70%，看会多命中多少人
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS total, SUM(CASE WHEN kills>=15 AND headshot_percent>=60 THEN 1 ELSE 0 END) AS hit_60, SUM(CASE WHEN kills>=15 AND headshot_percent>=70 THEN 1 ELSE 0 END) AS hit_70 FROM player_stats"

# 例：VAC 按条扣分后，有多少人会一次被扣到 <= 0
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS players, SUM(CASE WHEN (COALESCE(vac_ban_count,0)+COALESCE(game_ban_count,0))*50 >= 100 THEN 1 ELSE 0 END) AS over_100, SUM(CASE WHEN (COALESCE(vac_ban_count,0)+COALESCE(game_ban_count,0))*50 >= 50 AND (COALESCE(vac_ban_count,0)+COALESCE(game_ban_count,0))*50 < 100 THEN 1 ELSE 0 END) AS hit_50 FROM players"
```

> VAC 规则是**每局重置后重新判定**的，所以 `vac_history` 的扣分在换局时会**再次触发**
> （不像 `fired_rules` 那样只扣一次跨局）—— 这是设计如此：封禁记录不会因为换局而消失。

## 排错手册

### 第一步永远是看错误表

```powershell
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT at, source, message FROM worker_errors ORDER BY id DESC LIMIT 30"

# 只看最近 1 小时（⚠️ 两边都要过 datetime()，见下方说明）
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT at, source, message FROM worker_errors WHERE datetime(at) >= datetime('now','-1 hour') ORDER BY id DESC LIMIT 30"
```

> ⚠️ **`at` 列的时间格式坑**：`db.logError` 写的是 `nowIso()`，即
> `2026-10-05T08:01:28.961Z`（**ISO 8601，中间是字母 `T`**），不是 `2026-10-05 08:01:28`。
> 所以写 `WHERE at >= datetime('now','-1 hour')` 是错的：`datetime()` 只归一化了右边，
> 左边仍是纯字符串比较，而 `'T'`(0x54) > `' '`(0x20) → **任何历史错误都会被当成刚发生的**。
> 正确写法是 `WHERE datetime(at) >= datetime(...)`（两边都归一化）。CI 的 Verify 步骤以前就栽在这上面，
> 结果每次部署都因为一条两天前的旧错误而标红。

所有 fetch / cron 异常都写这里（`db.logError(source, message)`）。
`source` 常见值：`fetch`（hook Worker）、`cron`、`region`、`notice`、`balance`、`join`、`reserved`。

### 实时日志

```powershell
npx wrangler tail --config wrangler.jsonc          # hook
npx wrangler tail --config wrangler.cron.jsonc     # cron
```

> 想在 **CI runner 上** tail（本地没配 token 时）：临时建一个 `workflow_dispatch` 工作流，
> 必须带 `actions/checkout@v4`（否则 `wrangler tail --config` 报 `Could not read file`），
> 并且要传 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`。

### 常见症状

| 症状 | 先看 | 常见原因 |
| --- | --- | --- |
| **cron 完全不干活** | cron 日志 | 有 `[cron] 未配置 NIGHTWATCH_USERNAME/NIGHTWATCH_PASSWORD，跳过本轮` → 补密钥 |
| `flags.server_full` 不刷新 | cron 日志 / `worker_errors` | cron 没部署 / 密钥缺失 / NW 登录失败 / D1 迁移没跑 |
| **进服私聊发了两遍** | `config.ts` `joinEventKinds` | 必须是 `["team"]`。历史 bug：含 `switch` 时一次加载产生两条事件 → 已修 |
| 卡车播报同一窗口发两遍 | `[notice] truck broadcast ok` 行数 | 一个 10 分钟窗口只能出现 1 行；出现多行说明抢锁被改坏了（必须用 `db.claimFlag`） |
| 玩家没被踢但业力到 0 | `actions` 表 | `status='pending'` 且 `executed_at` 为空 → NW 登录/封禁调用失败，看 `worker_errors` |
| **区域误封** | `players.region_allow` | 加 `config.ts` 的 `regionWhitelist` 并发版；⚠️ 白名单**不回溯解封**，需另走 `DELETE /bans/{steamId}` |
| 有人绕过区域限制 | Steam 个人资料 | `loccountrycode` 是**自填可选字段**，留空就不处理（已知局限） |
| 暖服奖励没发 | `flags.reserved_prev_count`、`reserved_daily_grants`、`reserved_draw_day` | 必须**跨越** 20 人（上一轮 <20 且这轮 ≥20）才触发；时段 `[10,23)` 北京时间 |
| 免排卡天数被缩短 | NW 预留位列表 | `POST /reserved-slots` 是覆盖语义 → 必须先 GET 剩余到期再写 `剩余+N`（代码已处理，人工操作要当心） |
| 自动平衡把人乱移 | `flags.balance_plan` | Worker 停机后旧计划未过期 → 现在有 `balancePlanMaxAgeMinutes`(10) 自动丢弃；紧急时删掉该 flag |
| VAC 规则不触发 | `players.vac_checked_at` / `vac_ban_count` / `game_ban_count` | 24h 内不重查；`STEAM_API_KEY` 没配；`worker_errors` 里有 `no such column: game_ban_count` → 跑 `npm run db:migrate` |
| `no such column: xxx` | `worker_errors` | 迁移没应用 → `npm run db:migrate` |
| 一个人业力一直是负数 / 不重置 | `flags.current_match` | `matchId` 没变就不会重置；确认 Nightwatch 转发里的 `matchId` 正常 |
| 500 且返回了 stack | hook 日志 | TODO：上线前应去掉 `index.ts` 里的 stack 返回 |

### 急救开关（故障时最快的止血）

```powershell
# 1) 关掉所有跟玩家互动多的定时任务（地雷/业力判定在 hook 里，关不掉）
#    → auto_balance=0, region_check=0, truck_notice=0, reserved_grant=0, warmup_tip=0
# 2) 进服私聊只有编译期开关：config.ts 的 joinMessageEnabled: false → commit + push
# 3) 地雷硬规则：config.ts 的 mineBanEnabled: false → commit + push
```

回滚代码见 [DEPLOY.md](DEPLOY.md#回滚)。

## 数据格式与 API

- Nightwatch 转发过来的原始数据、字段映射到 D1 的哪一列 → [DATA_FORMAT.md](DATA_FORMAT.md)
- 封禁/公告/换队/预留位怎么调 Nightwatch API → [NIGHTWATCH_API.md](NIGHTWATCH_API.md)