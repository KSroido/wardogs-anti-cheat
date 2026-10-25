# Worker 2：定时 Worker（cron）

| 项 | 值 |
| --- | --- |
| Worker 名 | `wardogs-anticheat-cron` |
| 入口 | [`src/cron/cron.ts`](../../src/cron/cron.ts) |
| 配置 | [`wrangler.cron.jsonc`](../../wrangler.cron.jsonc) |
| 域名 | **无公开路由**，不绑自定义域名（`.workers.dev` 默认地址是 `https://wardogs-anticheat-cron.ksxmyqj.workers.dev`） |
| 触发方式 | **只有 cron**：`*/1 * * * *`（每分钟一次） |
| D1 | `wardogs-anticheat`（与 hook Worker 共用） |
| 部署 | `npm run deploy:cron` → `wrangler deploy --config wrangler.cron.jsonc`（CI 自动） |

## 为什么拆成两个 Worker

1. **转发不能丢、不能被拖慢**：hook 是「来一条立刻处理」，必须轻量。
2. **定时任务太重**：满人时一轮要做几百次子请求（拉玩家列表、逐个私聊、区域检查、平衡换队…），耗时几十秒。混在同一个 Worker 里会跟转发**抢子请求配额**，一慢就双双超时。
3. Cloudflare cron **不会等上一轮跑完**才触发下一轮 —— 满人时两轮会重叠，所以每个「按时间/次数触发」的任务都必须用 D1 原子抢锁（见 [../shared/MECHANISMS.md](../shared/MECHANISMS.md)）。

拆分后两者共用同一套业务模块和同一个 D1，`src/*.ts` 大部分文件两边都会被打包。

## 每分钟任务顺序

入口 [`src/cobs.ts`](../../src/cron/jobs.ts) → `runMinuteJob()`：

| # | 任务 | 模块 | 满人相关 | D1 读写 |
| --- | --- | --- | --- | --- |
| 1 | 查服务器状态 → 写 `server_full`（人数 ≥ 90） | `rcon.getStatus` | — | 写 `flags.server_full` |
| 2 | 拉在线玩家列表 | `rcon.getPlayers` | — | — |
| 3 | **进服处理（Season 2：feed 事件）**：消费 `feed_events` 的 `player_joined` → 私聊须知（7 条，间隔 15s，**服主/赞助商/有效预留位豁免**）、赞助商全服欢迎、**暖服提示悄悄话（每次进服都发，只要处理那一刻在线 <65 人；VIP 也发）** | `join.ts` | — | `flags.feed_cursor_player_joined`（逐条抢锁）/ `join_last_sent` / `welcome_sent` |
| 3.05 | **下线事件游标**：`player_left` 事件推进游标（防堆积）；`adminLeaveWatch` 名单里的人下线 → 全服播报（**当前默认关闭** `adminLeaveEnabled:false`） | `leave.ts` | — | `flags.feed_cursor_player_left`（逐条抢锁）/ `leave_last_sent` |
| 3.5 | **自动平衡**：`[clan tag]` 归队 + 超编再平衡（「新进服」判定也读 feed 事件） | `balance.ts` | ✅ | `flags.balance_plan` / `balance_last_done` |
| 3.55 | **Steam 账户风险**（5 个独立开关）：区域 / 等级 / 账号私密 / 未创建资料页 → **真封禁**；VAC 墙（Steam 封禁记录，最近一次在 600 天内）→ **真封禁** | `region.ts` | — | `players.region_allow` / `actions`（`regionban` / `vacban`）/ `flags.region_ban_count` |
| 3.56 | **白名单回溯解封**：`steamWhitelist` 里被封过的自动解封 | `region.ts` `steamWhitelistUnban` | — | `actions`（`regionban` / `vacban` → `reverted`） |
| 3.57 | **对局赚钱统计**：每分钟把在线玩家的**本局入账**（NW `/players` 的 `cash`）写三份 —— 逐人每局 MAX（`match_cash`）、按阵营分钟曲线（`match_cash_series`）、**逐人分钟快照**（`cash_snapshots`，支撑「时间段赚钱统计」）→ `/cash`（**中途退出不丢**）。换局信号是 hook 的 `flags.match_epoch`（match_state 驱动），不再看记分板。<br>另：**hook 在 `match_state` 换局时会补采一次**（钱不在 feed 里，只能轮询；`PostMatch` 最理想但**不保证送达**，所以 `PreMatch` 也补一次、记在旧局上；见 `src/shared/cash.ts`） | `cash.ts` / `shared/cash.ts` | — | 三张表 + `flags.cash_minute` / `cash_seen_epoch` / `cash_post_sample` |
| 3.6 | **暖服奖励**（**发卡与抽奖各自一把开关**：`reserved_grant` / `reserved_draw`）：人数从冷爬到暖跨越 [20,30) → 当天首次给前 20 人发免排卡（**节假日/周末 1 日、工作日含调休 2 日**）+ 只对拿卡者公告 + 每天抽奖一次 | `reserved.ts` | — | `flags.reserved_grant_day` / `reserved_prev_count` / `reserved_daily_grants` / `reserved_draw_day` |
| 3.65 | **预留位每日全量快照**：每个**北京日（UTC+8，00:00 CST = 前一天 16:00Z）**抓一次 NW `GET /reserved-slots`，把 `steamId / name / reason / **expiresAtUtc**` 整份落库（`reserved_slot_snapshot`，一天一人一行，NULL 到期=永久）。今天存过就零请求返回；抓失败 → 1 小时后重试，当天必须抓到。保留 `reservedSnapshotRetentionDays`(180) 天 | `reserved.ts` `snapshotReservedSlots` | — | `reserved_slot_snapshot` / `flags.reserved_snapshot_state` |
| 3.7 | **卡车规则播报**：每 `truckNoticeIntervalMinutes`(12) 分钟全服广播一次（文案优先取 D1 `settings.truckNotice`，面板「文案」区可改） | `notice.ts` | — | `flags.truck_notice_at`（**原子抢锁**） |
| 3.72 | **活动播报**：每 `eventNoticeIntervalMinutes`(30) 分钟全服广播一次活动文案（面板「活动播报文案」可改，间隔同板块可改）。**默认关**：编译期 `eventNoticeEnabled=false`，运行时 flag `event_notice` **只有显式 `'1'` 才开** | `notice.ts` `eventNotice` | flag `event_notice`（默认关） | `flags.event_notice_at`（**原子抢锁**）/ `settings.eventNotice` / `settings.event_notice_interval` |
| 3.75 | **饭点提醒**：北京时间 11:30 / 17:30 各广播一次（每天每点一次，含宽限补发） | `notice.ts` `mealNotice` | — | `flags.meal_notice_last`（**原子抢锁**） |
| 3.76 | **低客流模式**（`low-traffic.ts`，原夜间模式）：**时间窗 `[23:00,09:00)` 或 在线人数 < 阈值(默认65)** 任一命中 → 切低客流设置：`region_country` / `region_level` / `region_privacy` / `region_noprofile` **全关**、`region_vac` **开**、关 NW「High Ping Kick」两项、**`scorePeriod` 改成「低客流时计分间隔」**（默认 30s）；条件都消失 → 恢复正常：五项**全开** + 高延迟踢开 + **`scorePeriod` 改成「正常时计分间隔」**（默认 24s）。语义是**状态对账**（每分钟比对 `flags.low_traffic_state`，不一致才动手，失败置 `unknown` 下一分钟重试，抢锁用 `claimOrInit`；tick 写失败另记 `low_traffic_tick_retry` 每分钟重试） | `low-traffic.ts` `lowTrafficMode` | flag `night_mode`（默认开） | `flags.low_traffic_state` / `low_traffic_tick_retry` |
| 3.77 | **预留位数量自动调整**：调的是 **W = 空着的预留位 = R − U**（U = 在线且持有效预留位的人）。每 X 分钟动一次，**每轮最多走 `step` 个**（`settings.reserved_auto_step`，默认 1）——`W > 目标` → R **−gap**；`W < 目标` → R **+gap**（gap 超过 step 就只走 step）；相等不动。**人够/太多（A≥Y）时目标临时 = 目标 + 额外**（多留几个压一压，涨到那儿就停）。**算出来超出 [下限,上限] 就按边界截断**。改 NW 的 `maxReservedSlots`。X/Y/目标W/额外/下限/上限/步进 存 D1 `settings`（面板「预留位数量自动调整」板块）。**默认关**：flag `reserved_auto` 只有 `'1'` 才开 | `reserved-auto.ts` | — | `flags.reserved_auto` / `reserved_auto_at`（节流）/ `reserved_auto_last`（上次快照，含 `used`/`idle`/`want`/`delta`/`step`/`reason`）/ **表 `reserved_auto_log`**（每分钟一条观测） |
| 3.8 | **管理员下线提醒**：监测 `adminLeaveWatch` 名单的 `player_left` 事件 → 全服播报（**当前默认关闭** `adminLeaveEnabled:false`；关着也照常推进游标防堆积） | `leave.ts` | — | `flags.feed_cursor_player_left`（逐条抢锁）/ `leave_last_sent` |
| 3.9 | **换边守卫**：调独立 `wardogs-anticheat-switch`（service binding `env.SWITCH`）→ 检测玩家自己换边并换回 + 私聊（**每局换队额度按 `flags.match_epoch` 分桶**，Season 2 同图多局共用 matchId） | `jobs.ts` → `switch/index.ts` | — | `flags.switch_cursor` / `switch_heartbeat` / `switch_last_revert` / `switch_match_used` |
| 4 | **改名检测**：满人时把在线玩家名与 `players` 比对，换名记入 `name_changes` | `db.syncOnlineNames` | ✅ | `players.name` / `name_changes` |

> 有个例外的异步路径：**hook Worker 也会调 `welcomeOnNewMatch`**（`matchId` 变化时欢迎在线赞助商），所以欢迎广播在两个 Worker 里都可能出现调用点。
> 两边播之前都过 `welcome.ts` 的 `claimWelcome()`（共用 `flags.welcome_sent`），否则换图那天每个赞助商会收到两条。

## 所需密钥（`wrangler secret`，**不会跨 Worker 继承**）

| 名称 | 必需 | 作用 | 缺失后果 |
| --- | --- | --- | --- |
| `NIGHTWATCH_USERNAME` | ✅ | 拉状态/玩家、进服日志、封禁、公告、换队、预留位 | `[cron] 未配置…跳过本轮`，**整个 cron 全停** |
| `NIGHTWATCH_PASSWORD` | ✅ | 同上 | 同上 |
| `STEAM_API_KEY` | 建议 | `GetPlayerSummaries`/`GetPlayerBans` 查区域 / 资料页 / 封禁记录 | 区域检查不生效（其它任务正常） |

```bash
npx wrangler secret put NIGHTWATCH_USERNAME --config wrangler.cron.jsonc
npx wrangler secret put NIGHTWATCH_PASSWORD --config wrangler.cron.jsonc
npx wrangler secret put STEAM_API_KEY      --config wrangler.cron.jsonc
```

> ✅ 这三个密钥已由 CI（`deploy.yml` 的「同步 cron Worker 密钥」步骤）自动同步：从 GitHub Secrets 读 `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY`，没配的**跳过**（不会用空值覆盖线上）。
> 没配时 `src/cron/cron.ts` 会 **fail-safe 直接跳过本轮**并打日志，不会每分钟刷一堆失败请求。

## 心跳自检（cron 是否真的在跑）

```powershell
npx wrangler d1 execute wardogs-anticheat --remote --command="SELECT key, value, updated_at FROM flags WHERE key IN ('server_full','nw_server_id','reserved_prev_count')"
```

- `server_full.updated_at` 应该**每分钟都在刷新** → 变了就说明 cron 活着。
- 超过 3 分钟没变 → cron 没在跑。看 CI 部署日志 + `worker_errors` 表 + `wrangler tail --config wrangler.cron.jsonc`。

```powershell
npx wrangler tail --config wrangler.cron.jsonc     # 实时日志
```

## 运行时开关（D1 flags，改完下一分钟生效，不用发版）

| flag | 值 | 作用 |
| --- | --- | --- |
| `auto_balance` | `'0'` | 关闭自动平衡 |
| `region_country` | `'0'` | 关闭 Steam 风险：区域黑名单（真封禁） |
| `region_level` | `'0'` | 关闭 Steam 风险：等级过低（真封禁） |
| `region_privacy` | `'0'` | 关闭 Steam 风险：账号私密（真封禁） |
| `region_noprofile` | `'0'` | 关闭 Steam 风险：未创建资料页（真封禁） |
| `region_vac` | `'1'` | **打开** Steam 风险：VAC + 游戏封禁 合计 ≥3 踢出（默认关） |
| `cash_track` | `'0'` | 关闭「对局赚钱统计」采样（默认开；关掉后 `/cash` 不再有新数据，已有数据保留） |
| `reserved_grant` | `'0'` | 关闭**暖服免排卡赠送**（只管发卡；抽奖看下一行） |
| `reserved_draw` | `'0'` | 关闭**暖服每日抽奖**（只管抽奖；发卡看上一行） |
| `warmup_tip` | `'0'` | 关闭暖服提示悄悄话 |
| `truck_notice` | `'0'` | 关闭卡车规则定时播报 |
| `meal_notice` | `'0'` | 关闭饭点提醒 |
| `admin_leave` | `'0'` | 关闭管理员下线提醒 |
| `announce_kickban` | `'0'` | 关掉**我们自己的**踢出/封禁全服公告（默认开）。NW 那边开了自带的踢出/封禁公告时设成 `'0'`，避免重复播报 |

```powershell
# 临时关闭某功能
npx wrangler d1 execute wardogs-anticheat --remote --command="INSERT INTO flags(key,value,updated_at) VALUES('region_country','0',datetime('now')) ON CONFLICT(key) DO UPDATE SET value='0', updated_at=datetime('now')"

# 恢复
npx wrangler d1 execute wardogs-anticheat --remote --command="UPDATE flags SET value='1', updated_at=datetime('now') WHERE key='region_country'"
```

> 编译期总开关在 `src/shared/config.ts`（`autoBalanceEnabled` / `regionCheckEnabled` / `reservedGrantEnabled` / `warmupTipEnabled` / `truckNoticeEnabled` / `mealNoticeEnabled` / `adminLeaveEnabled`），改它要发版；D1 flag 是**运行时**的紧急开关，优先用它。

## 排错

| 现象 | 查什么 |
| --- | --- |
| 完全不干活 | 日志里有 `[cron] 未配置 …跳过本轮` → 去补密钥；否则看 `worker_errors` |
| 进服私聊没发 | ① `feed_events` 表有没有新的 `player_joined` 行（`SELECT COUNT(*) FROM feed_events WHERE type='player_joined' AND datetime(at) >= datetime('now','-1 hour')`）；② `flags.feed_cursor_player_joined` / `join_last_sent`；③ 单轮上限 `joinMessageMaxPerRun=50`，人多会排队分几轮发；④ 该玩家是否在豁免名单（`joinMessageExempt` / 赞助商 / 有效预留位——**他们本来就不发**） |
| 私聊发了两遍 | 已修的三个原因：① 旧版 `joinEventKinds` 曾包含 `switch`（现已改 feed 的 `player_joined`，一人一条）；② cron 重叠的两轮读到同一个游标，同一批事件处理两遍（现已逐条 `claimFeedCursor` 抢锁）；③ 几秒内重复进服（现已用 `joinEventRepeatGuardMinutes=3` 挡掉）。见 [../shared/MECHANISMS.md](../shared/MECHANISMS.md) |
| 赞助商欢迎发了两遍 | 两个入口（换局 `welcomeOnNewMatch` + 进服 `joinPoll`）撞车。查 `flags.welcome_sent` 有没有记录；确认两边播前都调了 `claimWelcome()` |
| 自动平衡通知发两遍 / 换边执行两遍 | `flags.balance_plan` 建计划与消费计划都要抢锁；确认 [../../src/cron/balance.ts](../../src/cron/balance.ts) 的 `executePlan` 开头还在 `claimFlag` 清空计划 |
| 暖服奖励发卡两次 / 公告两遍 | `flags.reserved_prev_count` 判定跨越后要先抢锁；确认 [../../src/cron/reserved.ts](../../src/cron/reserved.ts) 抢锁写在发卡之前 |
| 卡车播报同一窗口发两遍 | 必须走 `db.claimFlag` 抢锁；确认 [../../src/cron/notice.ts](../../src/cron/notice.ts) 没被改成「先判断后写」 |
| 暖服奖励没发 | 看时段是否在 `[10, 23)`（北京时间，23:00 整点停）+ 今天是否已发过（`flags.reserved_grant_day`）+ 是否**跨越** [20,30)（`flags.reserved_prev_count` 是上一轮人数）；`flags.reserved_daily_grants` 记录当天已发名单 |
| 区域误封 | `players.region_allow`；面板 `/dashboard` 把 `steamWhitelist` 加人 → cron 自动回溯解封（`steamWhitelistUnban`），也可手动 `DELETE /bans/{steamId}` |
| 等级/私密/无资料页/封禁记录误封 | `config.ts` 的 `steamLevelBanMax` / `steamBanPrivateProfile` / `steamBanNoProfile` / `steamBanMinBans`；或面板把 `steamWhitelist` 加人（自动回溯解封） |
| 白名单已加但没解封 | `worker_errors` 里有没有 `whitelist unban … failed`；NW 登录/serverId 是否正常；`actions` 表该 steamId 的 `regionban` / `vacban` 是否仍为 `executed` |
| 一轮 cron 超时 | 满人时子请求多，看是否有任务没做批量/去重；可临时关掉部分功能（上面的 flag） |
| `worker_errors` 里 `D1_ERROR: too many SQL variables at offset …` | **单条语句绑定参数上限实测 192 能过 / 200 报错**（不是「约 100」也不是「约 270」）。多行 `INSERT … VALUES (…),(…)` 要分块：见 `db.ts` 的 `SQL_IN_CHUNK`(90) / `CASH_ROWS_PER_STMT`(8) / `CASH_SNAP_ROWS_PER_STMT`(12)。报错会连带整个 cron 任务失败 |

更多排错见 [../shared/OPERATIONS.md](../shared/OPERATIONS.md)。