# 日常运维（查数据 / 开关 / 排错）

> 约定：所有 D1 命令都要 `--remote`（操作线上库）。仓库里已配好 wrangler，本地直接跑即可；
> 若报 token 相关错误，先 `$env:CLOUDFLARE_API_TOKEN = "<从密码管理器取>"`。

## 查远程 D1（本地没有 token → 走 Query D1 workflow）

本地直接跑 `npx wrangler d1 execute --remote` 在**非交互环境**会报
`In a non-interactive environment, it's necessary to set a CLOUDFLARE_API_TOKEN`。
不想配本地 token 的**正规姿势**是仓库自带的 `Query D1` workflow（读 / 写都能跑，**默认只当只读用**）：

```powershell
# 1) 发起（SQL 作为 workflow input；多条语句用 ; 分隔一次发）
gh workflow run "Query D1" -f "sql=SELECT COUNT(*) c FROM kills"

# 2) 拿 run id 并等它跑完
gh run list --workflow=query-d1.yml --limit 1 --json databaseId
gh run watch <runId> --interval 15 --exit-status

# 3) 读结果（JSON 打在 Execute 步骤的日志里；PowerShell 下别用 --jq）
gh run view <runId> --log
```

三个真实踩过的坑（2026-10-15）：

1. **SQL 里别用双引号**：`LIKE '%"type":"x"%'` 这类经 bash 转发后报
   `incomplete input: SQLITE_ERROR` —— 改用 `json_extract(...)` 或单引号方案；
2. **时间过滤两边都要过 `datetime()`**（详见下文「at 列的时间格式坑」）；
3. `wrangler d1 execute --json` 的输出**顶层是数组**，接管道时用
   `| ConvertFrom-Json` → `[0].results`，别用 `--jq`（PowerShell 下不可靠）。

> 这是**共享通道**（多个 agent / 人会同时用）：只跑只读 SQL；写操作走 `migrations/`
> （CI 自动应用）或专门维护流程，并在 AGENTS.md §4 的约束下进行。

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
| `feed_cursor_player_joined` | cron | feed `player_joined` 消费游标（纯数字 id）。**逐条原子推进**：处理一条前先用条件更新抢锁，重叠的两轮 cron 只有一个能抢到 | ❌ 改了会漏发/重发 |
| `feed_cursor_player_left` | cron | feed `player_left` 消费游标（`leave.ts` 推进；admin_leave 关着时也只推游标防堆积） | ❌ 同上 |
| `match_phase` | hook | 对局 phase 状态机（`pre/playing/post@matchId@戳`）。换局重置的互斥点 | ❌ 改了会重复/漏重置 |
| `match_epoch` | hook | 对局纪元（每局 +1，match_state 驱动）。换边「每局额度」、赚钱曲线分段、赚钱统计自检都用它分桶 | ❌ |
| `leave_last_sent` | cron | 每个 steamId 上次「下线播报」时间（毫秒），供冷却窗口用 | ❌ |
| `join_last_sent` | cron | 每个 steamId 上次发私聊/欢迎的时间（毫秒），供两个去重窗口用 | ❌ |
| `warmup_tip_sent` | cron | 暖服提示当天已发名单 `{"YYYY-MM-DD":[steamId...]}`，跨天自动只留当天 | ❌ |
| `welcome_sent` | 两边 | 赞助商欢迎最近播报时间 `{steamId:毫秒}`，换局/进服两个入口共用它去重 | 可（清掉某个 id=立刻再播一次） |
| `balance_plan` | cron | 自动平衡状态机（名单 + 阶段）。建计划/消费计划都是原子抢锁 | ❌ 会中断正在进行的平衡 |
| `balance_last_done` | cron | 上次平衡完成时间（冷却用） | 可（临时解除冷却） |
| `region_ban_count` | cron | 区域封禁成功计数（`regionAnnounceEvery` 节流发消息用）。**先抢锁再加**，失败再退回 | 可（改小=下一批就播） |
| `truck_notice_at` | cron | 上次**成功**播报时间戳（毫秒） | ❌ 每轮抢锁 |
| `meal_notice_last` | cron | 上次**成功**饭点播报的 `YYYY-MM-DD HH:MM`（每天每点去重） | 可（删掉/改旧=让这个饭点再播一次） |
| `switch_cursor` | switch | 换边日志游标（`{id,at}`），逐条原子推进 | ❌ 改了会漏处理/重复处理 |
| `switch_heartbeat` | switch | 换边守卫每轮写的时间戳；CI `Verify switch` 用它确认活着 | ❌ |
| `switch_last_revert` | switch | 每个 steamId 上次被换回的时间（冷却用） | 可 |
| `switch_last_notice` | switch | 每个 steamId 上次「低人数换边提示」的时间（节流用） | 可 |
| `switch_match_used` | switch | 每局换队额度记账 `{ "<matchId>": { "<steamId>": 次数 } }`（换局不清也行，代码只读当前 match 的桶） | 可 |
| `reserved_prev_count` | cron | **上一轮**在线人数（判断是否「跨越 20 人」触发暖服奖励）。判定成立后先抢锁写成本轮，发卡失败再退回 | ❌ |
| `reserved_grant_day` | cron | 当天已发过暖服卡的日期（每天只发一次）。删掉=今天可再发一次 | 可 |
| `reserved_daily_grants` | cron | 当天已拿到免排卡的人（每人每天一次） | 可（删掉某人=让他再拿一次） |
| `reserved_draw_day` | cron | 抽奖日期（每天一次） | 可（清掉=今天再抽一次） |
| `auto_balance` | 人 | `'0'` = 关闭自动平衡 | ✅ **开关** |
| `region_country` | 人 | `'0'` = 关闭「区域黑名单」检查（真封禁） | ✅ **开关** |
| `region_level` | 人 | `'0'` = 关闭「等级过低」检查（真封禁） | ✅ **开关** |
| `region_privacy` | 人 | `'0'` = 关闭「账号私密」检查（真封禁） | ✅ **开关** |
| `region_noprofile` | 人 | `'0'` = 关闭「未创建资料页」检查（真封禁） | ✅ **开关** |
| `region_vac` | 人 | `'1'` = 打开「VAC + 游戏封禁 合计 ≥3」踢出（**默认关**，只有 `'1'` 才开） | ✅ **开关** |
| `cash_track` | 人 | `'0'` = 关闭「对局赚钱统计」采样（**默认开**；关掉后 `/cash` 不再更新，历史保留） | ✅ **开关** |
| `cash_minute` | cron | 已采样的整分钟（`YYYY-MM-DDTHH:MM`）→ 同一分钟两轮 cron 交叠/重跑时只采第一次 | ❌ 自动维护 |
| `cash_seen_epoch` | cron | 上一轮采样时的 `match_epoch`：变了说明换局，**跳过换局后的第一份样本**（那份还是上一局的余额） | ❌ 自动维护 |
| `cash_post_sample` | hook | 局末补采去重标记 `<matchId>:<epoch>@<at>`（`match_state` 的 `PostMatch` / `PreMatch` 各补一次、同一局只采一次，见 `src/shared/cash.ts`） | ❌ 自动维护 |
| `announce_kickban` | 人 | `'0'` = 关掉**我们自己的**踢出/封禁全服公告（**默认开**）。NW 那边开了自带的踢出/封禁公告时设成 `'0'`，避免同一件事播两遍；`reason` 仍照写（NW 公告展示的就是它） | ✅ **开关** |
| `reserved_grant` | 人 | `'0'` = 关闭**暖服免排卡赠送**（只管发卡；抽奖由 `reserved_draw` 独立控制） | ✅ **开关** |
| `reserved_draw` | 人 | `'0'` = 关闭**暖服每日抽奖**（只管抽奖；发卡由 `reserved_grant` 独立控制） | ✅ **开关** |
| `reserved_auto` | 人 | `'1'` = 打开**预留位数量自动调整**（改 NW 的 `maxReservedSlots`；**默认关**，只有 `'1'` 才开） | ✅ **开关** |
| `reserved_auto_at` | cron | 上次**成功**调整的时间戳（毫秒），做「每 X 分钟一次」节流 | ❌ 自动维护 |
| `reserved_auto_last` | cron | 上次调整结果快照 `{at,online,maxPlayers,from,to,target,delta}`（面板「上次调整」只读展示） | 可（删掉=清掉展示） |
| `warmup_tip` | 人 | `'0'` = 关闭暖服提示悄悄话 | ✅ **开关** |
| `truck_notice` | 人 | `'0'` = 关闭卡车规则定时播报 | ✅ **开关** |
| `meal_notice` | 人 | `'0'` = 关闭饭点提醒 | ✅ **开关** |
| `admin_leave` | 人 | `'0'` = 关闭管理员下线提醒 | ✅ **开关** |
| `switch_guard` | 人 | `'0'` = 关闭换边守卫（不再自动换回） | ✅ **开关** |

> `welcome_flagged` 已废弃，残留行可删。

### 开关的标准写法

```powershell
# 关闭（幂等：不存在就插入，存在就更新）
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('region_country','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"

# 恢复
npx wrangler d1 execute wardogs-anticheat --remote --command="UPDATE flags SET value='1', updated_at=datetime('now') WHERE key='region_country'"

# 批量关掉所有定时功能（出故障时最快的止血手段）
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('auto_balance','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"
npx wrangler d1 execute wardogs-anticheat --remote --command="UPDATE flags SET value='0', updated_at=datetime('now') WHERE key IN ('region_country','region_level','region_privacy','region_noprofile','region_vac')"
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('truck_notice','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"
```

> 开关只对 **cron Worker 的定时任务**生效（`region_country` / `region_level` / `region_privacy` /
> `region_noprofile` / `region_vac` / `cash_track` / `auto_balance` / `truck_notice` /
> `meal_notice` / `admin_leave` / `switch_guard` / `reserved_grant` / `reserved_draw` / `warmup_tip`）。
> **禁止武器硬规则**（地雷 / AMR 50 / 榴弹）在 **hook Worker** 里，但有运行时开关 `weapon_ban`（面板「功能开关」区，`0` = 关）；
> **业力判定没有运行时开关** —— 要停只能改 `config.ts` 发版。

## 模拟新阈值的命中人数

改完规则阈值**必须**先在 D1 上模拟一遍，确认没有异常大规模误伤：

```powershell
# 例：爆头率阈值从 60% 改成 70%，看会多命中多少人
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS total, SUM(CASE WHEN kills>=15 AND headshot_percent>=60 THEN 1 ELSE 0 END) AS hit_60, SUM(CASE WHEN kills>=15 AND headshot_percent>=70 THEN 1 ELSE 0 END) AS hit_70 FROM player_stats"

# 例：VAC 检查（VAC+游戏封禁 合计 ≥3 踢出）会命中多少人
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT COUNT(*) AS players, SUM(CASE WHEN COALESCE(vac_ban_count,0)+COALESCE(game_ban_count,0) >= 3 THEN 1 ELSE 0 END) AS hit_3plus FROM players"
```

> VAC 检查（`region_vac`）**不受满人限制**，在 Steam 风险检查那一轮里判定：合计 ≥3 → **直接踢出**
> （临时、可重进）并复位该玩家状态；重进被再次看到就再踢。它已**不走业力**，所以没有「每局重置后重新扣分」的问题。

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
| `flags.server_full` 不刷新 | `GET /diagnose` 的 `nwBreaker` + `worker_errors` | ① `nwBreaker.live.until` 在未来 = 正对**游戏服那类接口**退避（NW 限流 / `auth_locked_out`，等冷却或处理 NW/游戏服侧鉴权）；② cron 没部署 / 密钥缺失 / D1 迁移没跑 |
| **NW 被打成 `auth_locked_out`** | `worker_errors` 的 `breaker(...) tripped` 行 | 说明限流/锁死已触发熔断退避（正常，别慌）；根因多为**换域名后旧 token 作废**或游戏服连不上 → 处理 NW/游戏服侧（详见 [NIGHTWATCH_API.md](NIGHTWATCH_API.md#熔断-429--auth_locked_out-退避)） |
| 报 `too many SQL variables` | `worker_errors` 里那条来源 | 动态 `IN (...)` 列表超过 **D1 单条语句 100 个绑定参数**上限（如 `whitelist ∪ 赞助商 ∪ 有效预留位` 随预留卡累积增长）→ 用 `db` 里的分块 helper（`batchUpdateInSteamIds`）拆成多块 + 一次 `batch` 提交 |
| **进服私聊发了两遍** | `config.ts` `joinEventKinds` | 现必须是 `["player_joined"]`（Season 2 feed 事件）。历史 bug：旧版 `/server-log` 轮询时代含 `switch` 会重发 → 已随 feed 改造消失 |
| 卡车播报同一窗口发两遍 | `[notice] truck broadcast ok` 行数 | 一个 15 分钟窗口只能出现 1 行；出现多行说明抢锁被改坏了（必须用 `db.claimFlag`） |
| 玩家没被踢但业力到 0 | `actions` 表 | `status='pending'` 且 `executed_at` 为空 → NW 登录/封禁调用失败，看 `worker_errors` |
| **区域误封** | `players.region_allow` | 面板 `/dashboard` 把 `steamWhitelist` 加人 → cron **自动回溯解封**（`steamWhitelistUnban`，每分钟，幂等）；也可手动 `DELETE /bans/{steamId}` |
| **等级/私密误封** | `config.ts` | 调 `steamLevelBanMax` / `steamBanPrivateProfile`，或面板把 `steamWhitelist` 加人（**自动回溯解封**） |
| 有人绕过区域限制 | Steam 个人资料 | `loccountrycode` 是**自填可选字段**，留空就不处理（已知局限）；但等级/私密判定仍生效 |
| 暖服奖励没发 | `flags.reserved_grant_day`、`reserved_prev_count`、`reserved_daily_grants`、`reserved_draw_day` | 必须**当天还没发过** 且 **跨越** [20,30)（上一轮 <20 且这轮 ∈[20,30)）；时段 `[10,23)` 北京时间 |
| 免排卡天数被缩短 | NW 预留位列表 | `POST /reserved-slots` 是覆盖语义 → 必须先 GET 剩余到期再写 `剩余+N`（代码已处理，人工操作要当心） |
| 自动平衡把人乱移 | `flags.balance_plan` | Worker 停机后旧计划未过期 → 现在有 `balancePlanMaxAgeMinutes`(10) 自动丢弃；紧急时删掉该 flag |
| VAC 规则不触发 | `players.vac_checked_at` / `vac_ban_count` / `game_ban_count` | 24h 内不重查；`STEAM_API_KEY` 没配；`worker_errors` 里有 `no such column: game_ban_count` → 跑 `npm run db:migrate` |
| `no such column: xxx` | `worker_errors` | 迁移没应用 → `npm run db:migrate` |
| 一个人业力一直是负数 / 不重置 | `flags.current_match` | `matchId` 没变就不会重置；确认 Nightwatch 转发里的 `matchId` 正常 |
| 500 且返回了 stack | hook 日志 | TODO：上线前应去掉 `index.ts` 里的 stack 返回 |
| **服务器重启后封禁失效** | `GET /diagnose` 的 `banSync` | `banWatchEnabled` 必须为 `true`（NW 会盯着 bans 表重新下发）。若为 `false`，重启后要手工重配全部封禁 |
| 面板封禁理由文案重复 | `GET /diagnose` 的 `nwBans.all` | 老代码把「申诉请加Q群」和「申诉请加群」叠加了；代码已修，**已发出去的那批**用下面的脚本清理 |

### 核对封禁：面板 vs 我们发出去的

`GET /diagnose` 会并排给出四份数据，判断封禁到底存不存在、在不在面板里：

| 字段 | 含义 |
| --- | --- |
| `nwBans.all[]` | NW 面板 bans 表原文。每条有 `bannedBy`（人填的是用户名，游戏服自己产生的是 `Gameserver`）、`expiresAtUtc`（空 = 永久）、`pendingJoin`（只记在表里还没下到服务器 = 当时不在线）、`watchedHere` |
| `nwBans.count` / `pendingJoinCount` | 面板封禁总数 / 其中待下发的条数 |
| `ours` | 我们**已成功执行**的封禁（`actions.executed_at` 非空），共多少条 |
| `reconcile.oursInNw` / `oursMissingFromNw` | 两者对账：我们封的里面有多少条能在面板找到 / 找不到几条 |
| `reconcile.notOursSample` | 面板里有、但我们从没发过的（人工封的） |
| `banSync` | 四个封禁共享开关，`banWatchEnabled` 管重启后会不会重下 |

> ⚠️ **别把 `oursMissingFromNw` 直接当成「封禁丢了」**。NW 对已封的 steamId 重复 POST
> 可能返回 2xx 但不新建记录（我们标记为 executed，面板却仍是原来那条或没有），
> 也可能已经被人在面板里解封了。先看 `nwBans.all` 里那个 steamId 到底在不在、
> `bannedAtUtc` 是什么时候，再下结论。

## 清理面板封禁理由里的重复申诉提示

历史 bug：`CONFIG.regionBanReason` 末尾已经带了「申诉请加Q群」，而 `banPlayer()` 又用
`withAppealNote()` 追加了一次「 | 申诉请加群」，于是发出去的理由变成：

```
检测到steam账户风险 为了局内其他玩家体验已自动踢出 申诉请加Q群 | 申诉请加群
```

代码侧早已修好（**新封禁是干净的**），但已发出去的那批还带着重复文案。
清理脚本 `scripts/fix-ban-reasons.mjs`，通过 Actions 手动跑：

```
Actions → Fix ban reasons → Run workflow
  apply 不勾 = dry-run，只列出会改哪些
  apply 勾上 = 真的解封 + 用干净理由重封
```

⚠️ **NW 没有「修改封禁理由」的接口**（前端 `js/api.js` 只有 `bans`/`createBan`/`unban`，
表格每行只有 Unban 按钮），所以只能 **DELETE 再 POST**。代价：

- 解封到重封之间有几百毫秒窗口，这一小段时间里对方能连进来。
- `bannedAtUtc` 会变成「现在」，面板的封禁时长统计往前挪。
- `expiresAtUtc` 原样带回，所以**临时封禁不会被改成永久**。
- 重封失败时脚本会明确报出「某某现在处于未封禁状态」，不会悄悄溜掉。

脚本是**幂等**的：只改「申诉提示出现多次 / 同时含两种写法」的封禁，改完再跑是 no-op。

> 为什么不做成 Worker 的接口：hook Worker 的 GET 路由目前鉴权没实际生效
> （`ADMIN_TOKEN` 未配置 → `authorized()` 放行）。在上面挂一个能解封的接口等于开后门。
> CI 里有 `NIGHTWATCH_USERNAME/PASSWORD` secrets，跑完就没了。

### 急救开关（故障时最快的止血）

```powershell
# 1) 关掉所有跟玩家互动多的定时任务（业力判定在 hook 里，关不掉）
#    → auto_balance=0, region_country=0, region_level=0, region_privacy=0, region_noprofile=0, region_vac=0,
#      truck_notice=0, meal_notice=0, admin_leave=0, switch_guard=0, reserved_grant=0, reserved_draw=0, warmup_tip=0
# 2) 进服私聊只有编译期开关：config.ts 的 joinMessageEnabled: false → commit + push
# 3) 禁止武器硬规则：运行时开关 flag `weapon_ban=0`（面板或 D1，立刻生效）；彻底停用改 config.ts mineBanEnabled: false
```

回滚代码见 [DEPLOY.md](DEPLOY.md#回滚)。

## 数据格式与 API

- Nightwatch 转发过来的原始数据、字段映射到 D1 的哪一列 → [DATA_FORMAT.md](DATA_FORMAT.md)
- 封禁/公告/换队/预留位怎么调 Nightwatch API → [NIGHTWATCH_API.md](NIGHTWATCH_API.md)
- 封禁为什么可能重启后失效 → 见上面「核对封禁」和 [NIGHTWATCH_API.md](NIGHTWATCH_API.md)