# 关键机制（为什么这么写 / 踩过的坑）

这份文档解释**各功能的行为与设计原因**，尤其是那些「看起来可以简化、但简化了就出 bug」的地方。
改这几个文件前**务必先读完对应段落**：

| 功能 | 涉及文件 |
| --- | --- |
| [满人开关](#满人开关server_full) | `jobs.ts` / `service.ts` |
| [每局重置](#每局重置matchid-变化即重置) | `service.ts` `maybeResetMatch` |
| [进服私聊去重](#进服私聊为什么只监听-team-事件) | `join.ts` / `config.ts` |
| [定时播报抢锁](#定时播报抢锁) | `notice.ts` / `db.ts` `claimFlag` |
| [新对局欢迎](#新对局欢迎只信可信名单) | `welcome.ts` |
| [禁止武器硬规则](#禁止武器硬规则) | `service.ts` `enforceMineBan` |
| [Steam 账户风险](#steam-账户风险区域--等级--私密) | `region.ts` |
| [暖服奖励](#暖服奖励免排卡) | `reserved.ts` |
| [自动平衡](#自动平衡按-clan-tag-归队) | `balance.ts` |
| [封禁 + 公告](#封禁--公告) | `service.ts` `enforceBan` / `rcon.ts` |
| [换边守卫](#换边守卫自动换回) | `switch/guard.ts` |

## 总暂停开关（`anti_cheat_pause` / `qqbot_pause`）

运维要「临时关掉自动化」「别删，随时恢复」时用这两个 D1 flag，**不删任何代码/Worker**：

| flag | 值 | 效果 | 恢复 |
| --- | --- | --- | --- |
| `anti_cheat_pause` | `'1'` | **反作弊判定全停**：hook 的 `evaluatePlayer()` 直接 return（不查 VAC、不算规则、不扣业力、不踢/封/禁武器），但**击杀照常入库**；cron 只保留「刷新有效预留位 / 每日快照 / 读设置 / 校准白名单业力 / 状态人数」+ **`bansharePoll`（联合 ban 查库踢人）**，进服私聊、自动平衡、Steam 风险检查、播报、低客流、预留位自动调整与发卡、赚钱统计全部跳过 | 改成 `'0'` 或删除该行，下一分钟（hook 是下一个击杀）即全部恢复 |
| `qqbot_pause` | `'1'` | qqbot **整只静默**：fetch 与 scheduled 都直接返回，不解析指令、不回消息、不发暖服卡（仍回 200，避免 QQ 重投） | 改成 `'0'` 或删除 |

**联合 ban 不受暂停影响**：查库踢人在 `bansharePoll`（cron 内保留），提交自己的封禁走 hook 的 ban 流程（暂停期间不产生新封禁，但手工封禁仍会上报）。

## 满人开关（`server_full`）

每分钟 cron 调 `GET /api/servers/{id}/status` 拿人数，写 D1 `flags.server_full`。

- **≥ `CONFIG.serverFullThreshold`（90，含等于）才置 `1`**。
- 置 `1` 时才做：改名检测（`syncOnlineNames`）、自动平衡。
- **击杀事件的业力判定也只在 `server_full = 1` 时执行**（非满人只记录数据、不扣业力不封禁）。
- 与满人**无关**的：禁止武器硬规则、Steam 账户风险、暖服奖励、卡车播报、进服私聊。

> 非满人不判定是**防误伤**：暖服 / 换图瞬间玩家集中进服，统计会失真。

## 每局重置（Season 2：`match_state` 驱动的 phase 状态机）

`service.ts` `maybeResetMatch()`：换局信号到来 → 重置**所有**玩家的 karma（回到 `initialKarmaFor()`）、
`player_stats`、`fired_rules`，并欢迎在线赞助商；同时 `flags.match_epoch` +1。

> 重置是全服一次操作，别改成「按玩家重置」，否则换局后老数据会串。

**⚠️ 为什么不能再用 matchId（2026-10-15 实测）**：**同一张图的多局共用同一个 matchId**
（matchId 只在换图时变 —— 10-05 那张图一个 matchId 跨了 13 小时 = 好几局）。
旧版「matchId 变了才重置」于是只在换图时触发，**同图局与局之间从不重置** = 业力/K-D 跨局累积。

**现在的信号源**：feed 的 `match_state` 事件，phase 状态机（`flags.match_phase`，值
`<kind>@<matchId>@<唯一戳>`）：

| 事件 | 处置 |
| --- | --- |
| `MatchState.PreMatch`（每局恰好一条） | **重置**；同局重复转发跳过 |
| `MatchState.Playing[.KOTH]` | phase 为空（部署后首见）→ 只认领不重置（别清了正在打的局）；PreMatch 被漏转发 → 兜底重置；正常只推进 phase |
| `MatchState.PostMatch` | 只标记 phase（本局已结束 → 下一局任何信号都算新局），绝不重置 |
| `killed` 事件 | **仅冷启动引导**：phase 为空（从未见过 match_state，旧格式 feed）时退回「matchId 变了就重置」；phase 已存在则 kill 一律不触发（防换图瞬间旧局迟到的击杀把刚重置的新局又清一遍） |

**并发安全（踩过的坑）**：`current_match` 对同图多局是**不变的**，拿它做条件更新挡不住并发 ——
两个并发请求读到同样的旧值，`UPDATE ... WHERE value=旧值` **都会命中**。所以互斥点在
`match_phase` 的**唯一戳 CAS**：只有把 phase 从「我读到的原值」改成「我生成的唯一戳」的那个请求
才执行重置，另一个必然失败。这就是 `db.claimOrInit(PHASE_KEY, ...)` 那一行。

**`match_epoch` 的下游用户**（「每局」语义都按 epoch 分桶，**别改回 matchId**）：
- 换边守卫「每局换队额度」（`switch_match_used`）—— 按 matchId 分桶等于永不清零；
- `/cash` 阵营曲线分段（`match_cash_series.epoch`，迁移 0011）—— 上一局的钱不会画进新局开头；
- 赚钱统计换局自检（`cash_prev_epoch`）—— 替代已废弃的「记分板清零」猜测。

## 进服私聊：现在消费 feed 的 `player_joined`（Season 2）

**历史 bug（已修）**：旧版轮询 NW `/server-log` 时，`joinEventKinds` 原来是 `["team","switch"]`。
同一次加载**常同时**产生 `team`（Picked，选队）+ `switch`（换边）两条日志事件 → `sendJoinMessage`
被调用两次，两条「间隔 15 秒」的后台任务**并行**发出 → **每条消息都发两遍**。

**Season 2 改版（2026-10-16）**：feed 直接给实时 `player_joined` / `player_left` 事件
（hook 落 `feed_events` 表），`join.ts` 不再轮询 `/server-log` —— 上面那个 team+switch 双发
的根因随事件源一起消失了。触发点从「加载完选队」提前到「真·进服」。

> 📝 **文案存在 D1**：那几条须知优先取 `settings.joinMessages`（`/dashboard` → 名单 → 「进服私聊须知」，
> 一行一条、**按换行切**）；面板留空才回退 `config.joinMessages`。改完约 1 分钟生效。

**进服须知豁免（`joinMessageExempt` + 自动并入）**：服主（硬编码）/ 赞助商（vipList + welcomeList）/
**有效预留位**（`flags.reserved_valid`）**不发那 7 条须知**；VIP/赞助商的欢迎广播照发。

**其余去重/限流机制**：

| 机制 | 存储 | 作用 |
| --- | --- | --- |
| 事件 id 去重 | `feed_events` UNIQUE(type, event_id) | Nightwatch 重发同一 POST 直接入不进去，**不重发** |
| 游标（逐条原子推进） | `flags.feed_cursor_player_joined` | 处理一条之前先用 `db.claimFeedCursor` 抢锁推进游标。**cron 不会等上一轮跑完**，满人时一轮几十秒；不抢锁的话重叠的两轮会把同一批事件处理两遍（又是「发两遍」） |
| 重复进服窗口 | `flags.join_last_sent` | `joinEventRepeatGuardMinutes`（3 分钟）——几秒内退出重进只处理第一次 |
| 每人冷却 | `flags.join_last_sent` | `joinMessageCooldownMinutes`（当前 0 = 不限制，即真的退服重进照发） |
| 单轮上限 | `joinMessageMaxPerRun` = 50 | 防服务器重启瞬间几十人进服打爆子请求上限/超时 |

> 抢锁的代价：万一抢到锁之后进程被杀掉，这一条事件不会再补发（游标已经过去了）。
> **丢一条提示远比给同一个人发两遍好** —— 这是刻意的取舍，不要改回「先判断后写」。

## 定时播报抢锁

**背景**：卡车规则播报每 `truckNoticeIntervalMinutes`（12）分钟一次，间隔判定存在 D1 flag `truck_notice_at`；
文案优先取 `settings.truckNotice`（`/dashboard` → 文案，留空回退 `config.truckNotice`）。
饭点提醒（`mealNotice`）同理，用 flag `meal_notice_last`（`YYYY-MM-DD HH:MM`）保证**每天每个饭点只播一次**。

**原来的写法（有 bug）**：

```
读 flag → 判断够没够间隔 → 播 → 写 flag
```

Cloudflare cron **不会等上一轮跑完才触发下一轮** —— 满人时一轮几十秒，两轮会重叠。
重叠的两轮读到**同一个旧值**、都觉得「该播了」→ **同一个窗口播两遍**。

**现在的写法**（`notice.ts` + `db.ts`）：

```ts
const raw = await db.getFlag(DB, LAST_KEY);            // 读到旧值
const stamp = String(Date.now());
// 原子条件更新：只有把 flag 从「我读到的旧值」改成 stamp 的那个执行者才算抢到
const claimed = raw === null
  ? await db.initFlag(DB, LAST_KEY, stamp)   // 首次：INSERT ... ON CONFLICT DO NOTHING
  : await db.claimFlag(DB, LAST_KEY, raw, stamp); // UPDATE ... WHERE key=? AND value=?
if (!claimed) return;                          // 没抢到 → 本轮不播
const r = await broadcast(env, msg);
if (r.ok) console.log(`[notice] truck broadcast ok stamp=${stamp}`);
else {
  await db.logError(DB, "notice", `truck broadcast failed: ${r.status}`);
  await db.claimFlag(DB, LAST_KEY, stamp, raw ?? "0"); // 条件回滚（值还是我写的才还原）
}
```

- `db.claimFlag(d1, key, expected, next)`：`UPDATE flags SET value=?, updated_at=? WHERE key=? AND value=?`，
  靠 `meta.changes > 0` 判定抢到 —— **单条 SQL，天然原子**。
- `db.initFlag(d1, key, value)`：`INSERT ... ON CONFLICT(key) DO NOTHING`，解决首次没记录的竞态。
- **播失败条件回滚**（只在值还是自己刚写的时候还原）→ 下一分钟自动重试，不丢播报。

> ⚠️ **不要改回「先判断后写」**。新增任何「按时间/次数触发」的任务都要照抄这个抢锁模式。
> 自检：`wrangler tail --config wrangler.cron.jsonc | grep 'truck broadcast ok'`，一个 15 分钟窗口只应出现 1 行。

### 已经用上这个模式的地方（别新增漏网的）

| 位置 | flag | 抢锁时机 |
| --- | --- | --- |
| `notice.ts` 卡车播报 | `truck_notice_at` | 播之前，失败回滚 |
| `notice.ts` 饭点提醒 | `meal_notice_last` | 播之前，失败回滚（按「日期+饭点」去重） |
| `join.ts` 进服游标 | `feed_cursor_player_joined` | 每条事件处理之前（逐条） |
| `welcome.ts` 赞助商欢迎 | `welcome_sent` | 播之前（跨两个 Worker / 两个入口） |
| `service.ts` 每局重置 | `current_match` | `resetMatch()` 之前 —— 否则并发转发会重置两遍，**把对方刚写的本局统计清空** |
| `balance.ts` 自动平衡 | `balance_plan` | 建计划之前 + 执行计划之前（消费计划） |
| `reserved.ts` 暖服免排卡 | `reserved_prev_count` | 发卡之前（跨越阈值成立后），失败退回旧人数 |
| `region.ts` 区域封禁公告 | `region_ban_count` | 播之前，失败退回旧计数 |

## 赞助商欢迎：两个入口，一份去重表

欢迎广播有**两个入口**，都会命中换图那一刻在线的赞助商：

| 入口 | 触发时机 | 跑在哪个 Worker |
| --- | --- | --- |
| `welcome.ts` `welcomeOnNewMatch()` | `matchId` 变化（换局） | hook（转发时顺便做） |
| `join.ts` `joinPoll()` | 每个赞助商 `team`（加载完选队） | cron |

换图时**全员重新选队** → `joinPoll` 必然给每个赞助商播一次，紧接着 `welcomeOnNewMatch` 又播一次
= 每个赞助商都收到**两条**欢迎广播。用户反馈的「赞助商的消息时不时连发两次」就是这条。

现在两边播之前都要过 `claimWelcome()`（`welcome.ts`）：读 `flags.welcome_sent`
（`{steamId:毫秒}`）→ 在 `welcomeRepeatGuardMinutes`(6 分钟) 内播过就跳过 → 用 `db.claimFlag`
条件更新占位。因为两个入口在**两个不同的 Worker** 里，换图那一刻确实可能同时跑，所以必须用
条件更新而不是「读→判断→写」。

## 新对局欢迎：只信可信名单

`welcome.ts` `welcomeOnNewMatch()` 播报前先 `resolveOnline()`，**返回 `null` = 名单不可信 = 本轮跳过**。

判定「可信」需要同时满足：

1. HTTP 请求成功（登录失败 / 网络异常 / 无 serverId / 非 2xx 都算失败）；
2. 响应里确实带 `players` 数组（防 HTTP 200 + 错误 body 被当成空名单）；
3. 如果名单为空，再用 `/status` 人数交叉验证：`status` 也说 0 人才算「真的没人」。

> **「拉取失败」和「服务器真的没人」是两回事**，混淆会误判。
> 换图 / 重启瞬间 `/players` 会短暂返回空数组，此时**不播**才对。

## 禁止武器硬规则

- 击杀事件 `cause` 命中「禁止武器名单」→ 立即**踢出**击杀者（=使用者）。
  名单存在 D1 `settings.bannedWeapons`（后台面板最下面的输入框），为空时回退到 `mineBanKeywords` 默认值（`["atmine","sr_04","mmgl"]`）。
- 运行时**总开关**：D1 flag `weapon_ban`（面板「功能开关」区）；`0` = 关闭整条规则。
- **不受满人限制**，非满人也执行。
- 同一玩家同一次违规只处理一次：`queueActionOnce('mineban')` **只看 pending** 去重（防同一次击杀事件重放导致重复踢出刷屏）；踢出成功后记录转 executed 并复位玩家状态（见「踢出 + 公告」），所以再次违规**能再次踢出**；踢出失败删记录下轮重试。
- 自杀 / 自雷跳过（`killerId === victimId`）。
- **只针对击杀**：读不到「放置」事件（无坐标 / 时间 / 放置者），所以只能用「被该武器打死的人」反推使用者。
- 载具类名不算：`cause` 以 `vehicle.` / `id.vehicle.` 开头直接排除（防 `MineLayer` 之类的载具被误判）。
- 已知 tag：`atmine`=ATMine 地雷、`sr_04`=AMR 50、`mmgl`=MGL-40 榴弹发射器（`Launcher_04` 是 9K333 Verba，别混）。

## Steam 账户风险（区域 / 等级 / 私密 / 无资料页 / VAC 封禁记录）

每分钟对在线玩家用 Steam 查五类风险（区域/可见性/`profilestate` 走 `GetPlayerSummaries`，等级走 `GetSteamLevel`，VAC/游戏封禁走 `GetPlayerBans`；均按 `regionCacheTtlMs` 缓存 6h）。**不在 `steamWhitelist`**、且对应**独立开关**（`region_country` / `region_level` / `region_privacy` / `region_noprofile` / `region_vac`，前四个默认开、`region_vac` 默认关）打开、且命中：

- **区域**在 `steamBlockedCodes`（`TH/KH/IN/MM/PH/ID/RU`）里 → `banPlayer` **真封禁** + 置 `players.region_allow=0`；**其它国家一律放过**（黑名单模式；`CN/HK/MO/TW/SG/MY/JP` 等均不封），并把 `region_allow` 复位为 1；
- **等级** `<= steamLevelBanMax`（默认 1，即 0 级/1 级新号）→ **真封禁**（`steamLevelCheckMaxPerRun` 限流，冷启动分轮次查）；
- **账号整个私密**（`communityvisibilitystate === 1`，`steamBanPrivateProfile` / `region_privacy`）→ **真封禁**；
- **从未创建个人资料页**（`profilestate === 0`，`steamBanNoProfile` / `region_noprofile`）→ **真封禁**；
- **VAC 墙**：`NumberOfVACBans + NumberOfGameBans >= steamBanMinBans`（默认 1）**且** Steam `DaysSinceLastBan <= steamBanRecencyDays`（默认 600 天）→ **真封禁**（`banPlayer`，写进 bans 表，按 `reason=steamrisk` 上报联合库）；超过 600 天的旧封禁整条不管；`vacWhitelist` 豁免这一条；
- **查不到即放过**：没挂区域 / 等级查不到（`-1`）/ 可见性未知（`0`）/ `profilestate` 查不到（`-1`）/ 封禁记录查不到 → 一律按无风险处理，保持默认 `region_allow=1`；
- **按开关省请求**：`region_country`/`region_level`/`region_privacy`/`region_noprofile` 全关时不查 `GetPlayerSummaries` / `GetSteamLevel`；`region_vac` 关时不查 `GetPlayerBans`；
- `steamWhitelist` 里的 steamid **豁免全部五类**：不查 Steam、不处理，并复位 `region_allow=1`；
- **白名单回溯解封**：`steamWhitelistUnban()` **不依赖在线列表**（被封的玩家根本不在线），从 D1 `actions`
  反查 `regionban` / `vacban` 的 `executed` 记录，命中白名单就 `DELETE /bans/{steamId}` 解封并标记 `reverted`
  （幂等，不会每分钟重复解封）。独立于 5 个 `region_*` flag，检查全关也照常解封。
- **不受满人限制**；两个封禁入口都用 `queueActionOnce(…, persistent=true)` 去重（查**任意状态**）——
  Steam 封禁记录和区域黑名单一样是持续条件：封一次即 executed 不再重复封/刷屏；管理员手动解封后也不会被自动再封；封禁失败删记录下轮重试。
- 封禁本身**静默**，每 `regionAnnounceEvery` 个才广播一次 `regionAnnounceTemplate`（只带一个人名）。
  计数存 `flags.region_ban_count`，**广播失败不计数**（下一个人再试）。本来就在封禁列表里（`alreadyBanned`）不重复公告。
- 公告受**总开关** `announce_kickban` 管（默认开，`'0'` = 我们完全不播）。写进 NW 的 `reason` 用的是
  `regionBanReason`（公告口径的话）—— NW 那边开了自带的封禁公告时，关掉我们的这个开关，两边就不会重复。
- 运行时用 5 个 D1 flag 分别开关（前四个默认开、`region_vac` 默认关）。

> ⚠️ **已知局限**：`loccountrycode` 是玩家在 Steam 个人资料里**自填**的可选字段 —— **留空即可绕过区域判定**（但等级/私密判定仍生效）。
> ⚠️ 回溯解封**依赖 NW 面板 `DELETE /bans/{steamId}` 能真正解掉游戏服那边的封禁**：`banWatchEnabled`
> 等 ban-sync 开关为 `false` 时，面板解封与游戏服 `DefaultBannedPlayerIds` 可能不同步，必要时在面板
> 用「Unban everywhere」或走游戏服 RCON 再解一次。

## 对局赚钱统计（`/cash`）

`cash.ts` `cashPoll()`，每分钟 cron 采样一次（**复用已有的 `/players` 请求，不额外打 NW 接口**），**与满人无关**：

- 取 Nightwatch `/api/servers/{id}/players` 里每个人的 `cash` 字段 —— 它是**本局赚到的钱**（局内入账），
  **不是**玩家存款/余额，也不是总资产；局内单调递增、**换局归零**。
- 所以「这一局谁赚了多少」= 该局内此人 `cash` 的**最大值**。写库时按 `(match_id, epoch, steam_id)` 做
  `cash = MAX(旧值, 新值)`：**幂等**，乱序/重复采样都不会算错。
- `match_id` 用 `flags.current_match`（hook 收到 `match_state` 时写入的 NW `matchId`），所以能和
  `kills.match_id` 对上，并按 `matchId` 筛任意一局 → 活动评奖不受时间窗口限制。
- **中途退出的人不会丢**：增量 upsert，人走了他最后一份样本仍在库里，照常参与排名；
  `samples` 不再增长 = 已离场（`/cash` 页面标「提前退出」，**成绩照算**）。
- **局末补采（hook 侧，2026-10-18 加）**：钱**不在 feed 里**（实测 38,993 条原始转发，
  `cash`/`money`/`loot` 全是玩家名字，没有金额字段），只能轮询。cron 每分钟一次，
  玩家在「最后一次采样」之后赚的钱会漏 → hook 在**换局信号**上补采一次 `/players`（每局只多 1 次 NW 请求），
  把刚结束那一局的最终值抓下来：
  - `match_state PostMatch`（最理想：钱还没清）—— 但实测它**不保证送达**（出现过 11 小时没有一条）；
  - `match_state PreMatch` —— 每局必到（它是 `match_epoch` 的驱动信号），此时旧局的钱通常还没清；
    采样记在**旧局**的 `(matchId, epoch)` 上，不会污染新局。
  - 两处共用 `flags.cash_post_sample` 去重（`<matchId>:<epoch>@<at>`，NW 重发同一 POST 不会重复采）；
    全场都是 0（钱已被清）就跳过不写，免得在旧局曲线尾巴上加 0 点。
- 换局后的**第一份 cron 样本**会被跳过（flag `cash_seen_epoch`）：实测换局那一分钟 `/players` 里
  还是上一局的钱、下一分钟才清零，记进新局会让榜单虚高、时段统计出负数。
- 运行时开关 `cash_track`（D1 flag，**默认开**，`'0'` 关闭）。表结构见 `migrations/0008_match_cash.sql`。
- **同时存一份阵营时间序列**（`match_cash_series`，每分钟每阵营一条）：把这一刻**当前在场**的玩家按阵营
  求和 → `/cash` 每局那张「CASH THIS MATCH」图（Total = 三队之和，和 NW 面板口径一致）。
  曲线会随进出服波动（人走了总额会掉），这是 NW 同款算法，不是 bug。
- 快照与曲线的同一分钟重复写**取较大值**（`MAX`）：钱在局内单调，所以较大值更接近真值 ——
  也让「局末补采」晚一步撞上清零时不会把好值覆盖成 0。
- **失败不影响主流程**：整轮采样（以及 hook 的补采）都包在 `try` 里，D1 写失败也只记一条
  `worker_errors`（`source='cash'`），不会打断同一分钟的暖服发卡 / 卡车播报 / 饭点提醒（统计不是关键路径）。

> ⚠️ **是指标不是钱包**：玩家在局内买卖/花掉的钱不影响这个数（只看入账），所以它是「赚钱能力」的度量，
> 不是「结算后带出来的余额」。

## 时间段赚钱统计（`/cash` 的「从 / 到」那块）

`cash_snapshots` 表（逐人每分钟一条快照，cron 与上面同一次 `/players` 一起写）+ `db.cashWindowByMatch()`。

- **为什么需要它**：`match_cash` 只留了每局**最大值**，算不出「时段开始时的值」，所以「某段时间赚了多少」做不了。
- **口径**：选 `[from, to]` → 对时段内**每一局**累加该玩家**每分钟的正增量**（`LAG(cash)`）→ **跨局加和**。
  局内 `cash` 单调递增，所以正增量之和**恒等于「时段末 − 时段初」**；这样写只是为了中和掉
  「换局过渡那一分钟还带着上一局余额」的脏样本（那种样本用末值−初值会算出几万块的负数）。
- 换局过渡样本的**源头修法**：cron 在新 epoch 的**第一份样本**上直接跳过采样（`flags.cash_seen_epoch`），
  否则上一局的余额会被记进新局（榜单虚高、时段统计出负数，实测 epoch 7 榜首 93,055 就是上一局的钱）。
- 时段开始后才进服的人：初值 = 他第一次被采到的值。整段只被采到一次的人：正增量为 0（不可判）。
- 一次最多 30 局（每局一次 D1 查询）；超了提示截断。
- 保留期 `config.cashSnapshotRetentionDays`（30 天），cron 每天 00:00 那轮清理更早的行。
- ⚠️ 该表**从 2026-10-16 起**才有数据。

## 暖服奖励（免排卡）

`reserved.ts` `dailyReservedSlots()`，每分钟 cron 判断，**与满人无关**：

触发条件（都要满足）：

1. 北京时间在 `[reservedGrantWindowStartHour, reservedGrantWindowEndHour)` = `[10, 23)`（**23:00 整点停**）；
2. **今天还没发过**（`flags.reserved_grant_day`）——北京时间当天只发一次，发过之后即使再次跨越阈值也不发；
3. **上一轮**在线人数 < `reservedGrantPlayerLimit`（20）；
4. **这一轮**落在 `[20, reservedGrantPlayerMax)` 区间（默认 `[20, 30)`）——即服务器「从冷爬到暖」**跨越阈值**、
   但还没满人的那一刻。上限专门挡「换图抖动」：换图掉线再瞬间回满时上一轮可能是个位数、这一轮直接满人，
   若只判下限会在满人时误发卡。

触发后：

1. 给「当前在线且今天没拿过」的人里**前 `reservedGrantPlayerLimit`（20）人**叠加 **N 天**预留位。
   **N 按北京时间当天算**：**节假日/周末 = 1 日，工作日（含调休上班日）= 2 日**
   （日历见 `config.ts` 的 `cnHolidays` / `cnMakeupWorkdays`）。当天只发一次（`flags.reserved_grant_day`）。
2. 全服公告 `reservedGrantAnnounce`：**只对真正拿到卡的人各播一条** `xxx 恭喜获得暖服免排N日卡`
   （`{name}`=玩家名、`{days}`=实际天数 1/2；公告里**不解释**节假日规则）。一人一条 → 名字一个不落、不会因超长被拒。
3. **每天抽奖一次**（`flags.reserved_draw_day`）：从当前在线玩家排除 `reservedDrawExclude`（服主）
   随机 1 人 → 公告 `reservedDrawAnnounce`。

> **发卡与抽奖是两把独立开关**（`reserved_grant` / `reserved_draw`，都默认开）：
> 只关发卡时，抽奖照常走上面同一个触发（暖服时段 + 跨越阈值）；
> 两者都关就整个跳过，只维护人数游标。`reserved_grant_day` **只在真走了发卡流程时**才写，
> 只抽奖的那天不写 —— 免得分不清「今天发过卡」和「今天只抽了奖」（临时关掉发卡再打开时尤其明显）。

### ⚠️ 预留位接口是「覆盖」语义

`POST /reserved-slots` 会**整个替换**该玩家的预留位列表，所以必须先 GET 现有剩余到期时间，
再写 `max(剩余到期, 现在) + N 天`：剩 9 天 → 写入 11 天（**不能写成 2 天**）。

- **永久预留（`expiresAtUtc` 为空）跳过** —— 不能给它加天数，否则会破坏永久性。
- 上一轮人数存 `flags.reserved_prev_count`（每分钟更新）。
- **GET 列表或抽奖公告失败时不写该 flag**，下一轮自动重试。

### 每日全量快照（`snapshotReservedSlots`）

到期时间**过去只在内存里用一下就丢**（`refreshReservedValid()` 只把有效 steamId 写进 `flags.reserved_valid`），
2026-10-22 有人误删 NW 的预留位数据时，只能救回名单、救不回「还剩几天」。所以现在每个 **北京日（UTC+8，00:00 CST）** 存一份底账：

- 抓一次 NW `GET /reserved-slots`，整份写进 D1 `reserved_slot_snapshot`
  （一行 = 一天一人：`snapshot_day / steam_id / name / reason / expires_at_utc / fetched_at`，`expires_at_utc` 为 NULL = 永久）；
- 主键 `(snapshot_day, steam_id)` + upsert → 同一天重复抓只是覆盖，幂等；
- **今天已经存过就零请求返回**（`flags.reserved_snapshot_state.day` === 今天**北京日期**）；
- **抓失败**写 `worker_errors` 并把 `nextRetryAt = now + reservedSnapshotRetryMinutes`（默认 60 分钟），
  在此之前不重试；到点继续补，**当天一定会抓到**（跨过北京日界 16:00Z 也继续，抓到的那天算它的 `snapshot_day`）；
- 保留 `reservedSnapshotRetentionDays`（默认 180 天），跟着快照顺手清理更早的 `snapshot_day`。
- 恢复演练：`SELECT steam_id, name, expires_at_utc FROM reserved_slot_snapshot WHERE snapshot_day='YYYY-MM-DD'`。

## 自动平衡（按 `[clan tag]` 归队）

**只在下述时机运行**：满人时每分钟检查（已开始的计划即使掉出满人也执行完）。

### 第一步：按 tag 归队

- **tag** = 名字开头的 `[xxx]`，括号内内容**完全一致**才算同 tag。
- **目标队** = 该 tag **已选队**成员里人数最多的队（并列按 `teamPriority`：蓝 > 绿 > 红）。
- 同 tag **还没选队**（`faction` 为空）的成员也一并移到该目标队，和本部落会合。
  **全都没选队 → 跳过**（避免换图瞬间全员未选队被乱移）。
- **单轮上限**：逐个 tag 移动，移完 1 个后若「最多队 − 最少队 ≤ `balanceMaxSpread`（4）」才继续移下一个，
  否则本轮停止（**至少移 1 个**），避免一轮内移动过多部落造成大乱。
- 全程**跳过 `whitelist`** 白名单。

### 流程时序（跨 2 轮 cron）

```
第 N 轮：给需要移动的人私聊 balanceNotice（1分钟后将自动平衡…）
         → 把名单写进 flags.balance_plan，等待 balanceWaitSeconds(60) 秒
第 N+1 轮（≈60s 后）：changeFaction 换队
         → ctx.waitUntil 延迟 balanceAnnounceDelaySeconds(10) 秒后
           全服公告 balanceAnnounce
```

### 第二步：超编再平衡

把最多队里「刚进服（`balanceNewJoinMinutes`=2 分钟内）**或** 0 杀 0 死」的散人
（优先击杀少的、排除有 tag 的）挪到最少队，直到「最多队 − 最少队 ≤ `balanceTolerance`（1）」。
单次最多移动 `balanceMaxRebalanceMoves`（20）人。

### 状态机与防抖

- 状态存 `flags.balance_plan`（名单 + 阶段），最长存活 `balancePlanMaxAgeMinutes`（10）分钟，
  **过期直接丢弃**（避免 Worker 停机后用旧名单乱动）。
- 结束后 `balanceCooldownSeconds`（120）秒冷却 —— 防止 `/players` 还没刷新导致立刻重复触发。

## 踢出 + 公告

> ⚠️ **当前所有处置都用 `kickPlayer()`（踢出），不是封禁。** 踢出是即时、**临时**的（玩家能立刻重进），不写 NW bans 表。
> `banPlayer()` / `banAndAnnounce()` 仍保留在 `rcon.ts` 里但**已不在用**。

`service.ts` `enforceBan()`：业力归零 →

1. `db.queueActionOnce()` / `db.queueKick()` 写 `actions` 队列（**幂等**，同一 steamId 同类型的 pending 不重复入队）；
2. `rcon.kickPlayer(env, steamId, reason)` → `POST /api/servers/{id}/players/{steamId}/kick`（body `{reason}`，必填非空）；
3. `rcon.broadcast()` 全服公告（文案**没改**，见下）；
4. 踢出成功后：`db.markActionExecuted(steamId, action)` **只标记该 action** 的 pending 为 executed；
5. 踢出成功后：`db.resetPlayerAfterBan(steamId)` **复位玩家状态**（业力回初始值、清空已扣规则、清空本局统计）。

> ⚠️ 因为踢出是临时的：**区域检查**已从 `persistent=true` 改成 `persistent=false`（只看 pending 去重），
> 否则"踢一次就永远不再踢"，玩家重进就失效。业力/地雷本来就是只看 pending 去重，不用改。
>
> 📢 **公告与 reason 的分工**（2026-10-16 起）：
> - 写进 NW 的 `reason`（= 玩家在 NW 踢出/封禁公告里看到的那句话）用公告口径的模板
>   `kickBanReason`（业力踢出 / 永封）与 `mineBanReason`（禁止武器），规则细节放在末尾括号里；
> - **我们自己的全服公告**由 D1 flag `announce_kickban` 管（默认开）：NW 那边开了自带的踢出/封禁公告时，
>   把它设成 `'0'` 关掉我们的，否则同一件事会播两遍。

**「重进后不被自动二次踢」的核心机制**（重要）：

- **复位业力/本局进度**：封禁成功后立刻把玩家业力恢复到初始值（白名单 150 / 普通 100），
  并清空 `fired_rules` + `player_stats`。否则管理员手动解封后，残留的 `karma=0` 会让玩家
  一有击杀就被再次封禁；残留的高 K/D、爆头率统计也会立刻再次命中规则。
- **去重语义按封禁性质区分**（`queueActionOnce(persistent)`）：
  - 一次性违规（地雷）：`persistent=false`，只看 pending。成功封禁转 executed 后不挡，
    解封后再违规**能再封**。
  - 持续条件（区域，每分钟重判）：`persistent=true`，看任意状态。封一次后不再重复入队，
    避免每分钟反复封禁；解封后也不会被自动再封（但 `reverted` 例外，见白名单回溯解封）。
- **封禁失败**：删掉 pending 记录 + 写 `worker_errors`，下一轮/下次事件自动重试。

**理由后缀**：`banPlayer()` 内部统一 `withAppealNote()` 拼成 `<理由> | 申诉请加群597583175`。
超长时截断规则明细并加 `...`，**保证后缀一定完整保留**（`banReasonMaxLength = 160`）。
→ 所以配置里写理由（如 `regionBanReason` / `mineBanReason`）**不要自己再写「申诉请加群」**。

**解封**：`DELETE /api/servers/{id}/bans/{steamId}`（面板操作 / `rcon.unban()`）。因为有上面的复位机制，
解封后玩家是干净的，不会被自动再次封禁。`steamWhitelist` 里的人由 cron 自动回溯解封（见上）。

## 预留位数量自动调整（`reserved-auto.ts`）

目的：**别让预留位白占普通玩家的名额**，同时**保证持卡的预留玩家随时进得来**。
调的是 NW 的 `maxReservedSlots`（`R`，预留位上限）。

先定义四个量（都是现成的，不用加接口）：

| 记号 | 含义 | 来源 |
| --- | --- | --- |
| `A` | 在线人数 | cron 每轮的玩家列表 |
| `R` | 当前预留位 | NW `GET /api/servers/{id}/settings` 的 `maxReservedSlots` |
| `U` | **在线且持有有效预留位**的人数（"今天预留的人来没来"） | `flags.reserved_valid`（有效预留位名单）∩ 在线名单 |
| `W` | **空着的预留位** `= max(0, R − U)` | 算出来 |

> ⚠️ 持卡人总数（可能有几十上百）**不等于**今天真来用的人：`W` 才是"白占着的名额"。

每 **X 分钟**（`settings.reserved_auto_minutes`，默认 10）看一次，**每轮最多动 `step` 个**（`settings.reserved_auto_step`，默认 1 = 老行为）：

| 条件 | 动作 |
| --- | --- |
| `W > 目标` | R **−gap**（空着的太多 → 收回，把名额还给普通玩家） |
| `W < 目标` | R **+gap**（快用满了，持卡的进不来 → 多留一点） |
| `W == 目标` | **不动** |
| `gap` 比 `step` 大 | 这一轮**只走 `step` 个**（差 8 个、step=3 → 走 3，下一轮继续） |
| 算出的新 R **超出 [下限, 上限]** | **按边界截断**（只走到边界，不是「越界就不动」），原因里标注「受上限/下限截断」 |
| 当前 R **已在区间外**（历史遗留） | **自愈**：先拉回最近的边界（`last.corrected`），之后才按上面的规则走 |

> `gap = |目标 − W|`，动作方向看 `W > 目标` 还是 `<`。原来固定 ±1，现在最多 ±`step`（面板「每次最多步进」），
> 缺少多少就走多少、到 `step` 封顶，再被 `[下限, 上限]` 截断。

- **目标**（`settings.reserved_auto_wtarget`，默认 2）= 平时维持几个空位；
  **人够/太多（`A >= Y`）时目标临时 = 目标 + `settings.reserved_auto_wextra`（默认 3）** ——
  这就是「人太多就多留点预留位压一压普通玩家」，而且**涨到那儿就停**，不会一路顶到上限
  （所以不会出现「半夜挂着一堆没意义的预留位」）；
- 这套只认 `U`/`W`：**今天预留的人来得少 → W 变大 → 自动收回**；来得多 → W 变小 → 自动多留。
  不需要手工猜"今天该留几个"；
- `X` / `Y` / **目标 W** / **额外** / **下限** / **上限** 存 D1 `settings`（面板「预留位数量自动调整」板块的输入框；
  留空/非法 → 用 `config.ts` 默认，默认 `10 / 90 / 2 / 3 / 5 / 25`）；**`0` 是合法值**（别把空串当 0 —— 会被夹到下限）；
- **运行时开关 `flags.reserved_auto`（默认关，只有 `'1'` 才开）** —— 它会自己改服务器配置，所以默认不碰；
- 节流用 `flags.reserved_auto_at`（行动过才更新；失败下一分钟重试，并记 `worker_errors`）；
- **观测历史**：每轮往 `reserved_auto_log` 写一行（`minute` 整分作主键 → 同分钟重跑幂等）：
  `online` / `reserved` / `used`(U) / `idle`(W) / `want` / `delta` / `reason`；
  面板「预留位自动调整」板块下面那张小表就是它（最近 12 行，保留 30 天，
  每天由 cron 清理一次，flag `reserved_auto_prune_day` 记最后一次清理的日期）。
  调阈值就看这张表：**"今天预留的人来了几个"一眼可见**；
- `flags.reserved_auto_last` = 上次快照 `{at, online, maxPlayers, from, to, target, used, idle, want, delta, reason[, blocked|corrected]}`，
  面板「上次调整」那行读它（面板「刷新」按钮就是重新拉它 + 上面的小表）；
- 算法演变：①`A + R <= C 不动` + 按 `(Y−A)` 差值调 → ②只看 `A` 与 `Y`、每轮 ±1
  → ③分清"人少是不是预留位挡的" + 空闲回落 → ④**现在这版：直接控制 `W`**（最贴合"从人数和
  预留数量的关系看出今天给的预留多了还是少了"）。
  —— 里面的 `reason` 就是这一步为什么这么判（面板把「上次调整」那一行尾巴上也显示出来），
  面板里那个「刷新」按钮就是重新拉它 + 上面的小表。

> ⚠️ 写设置必须「**读全量 → 改一个字段 → PUT 回去**」（NW 面板自己也是这么写的）。只 PUT
> 要改的字段会把 `serverName` 之类清掉 —— 见 `rcon.ts` 的 `setGameSettings()` 注释。
>
> ⚠️ `W` 是**空着**的预留位，所以「加」发生在**快用满**的时候（`W < 目标`）、「减」发生在**空太多**的时候。
> 一旦 `W` 到了目标就停 —— 不会像固定步长那样一路爬（也就不会「越调越多」）；
> X 设太小会来回抖，建议 ≥ 2~5 分钟。

## 对局计分间隔（Tick）：跟着低客流状态走（`low-traffic.ts`）

NW 的 `scorePeriod`（两次计分之间隔多少秒，面板里叫 "Seconds between score points"，**允许 18~30**）
**不再按时间段自动切**（2026-10-23 起，原来的 `tick.ts` + 「对局计分间隔」面板板块已删除）：

| 状态 | `scorePeriod` | 面板字段 |
| --- | --- | --- |
| 进低客流（时间窗 或 人数 < 阈值） | `lowTrafficScorePeriodLow`（默认 **30**） | 「低客流模式」板块 → 低客流时计分间隔 |
| 恢复正常 | `lowTrafficScorePeriodNormal`（默认 **24**） | 同上 → 正常时计分间隔 |

- 两个值存 D1 `settings.low_traffic_tick_low` / `low_traffic_tick_normal`（留空/非法 → `config.ts` 兜底），
  写入前**夹到 18~30**；
- 写入方式和预留位自动调整一样：**读全量 → 只改 scorePeriod → PUT 回去**（只 PUT 单个字段会把 serverName 清掉）；
- **只在状态切换时写一次**。写失败（NW 抖动 / 服务器重启中）记 `flags.low_traffic_tick_retry = 期望秒数`，
  下一分钟开头重试，成功即清空 —— 失败**不会**把整轮判定打回 `unknown`（否则会每分钟重写 5 个 flag）；
- ⚠️ 同一状态内**手动**改 NW 的 `scorePeriod` 不会被抢回，要到下次状态切换才覆盖；
- ⚠️ 踩过的坑（2026-10-19）：读设置里的数字时，**空串不能当 0** —— 否则会被夹到下限（18），
  把 `scorePeriod` 设成 18。判断要写成 `raw === "" ? NaN : Number(raw)`。

## 低客流模式（`low-traffic.ts`，原「夜间模式」）

**触发条件是「或」**：① 时间窗 `[开始, 结束)`（默认北京 23:00 → 09:00，可跨零点，面板可改）；
② **任何时候**在线人数 < `night_mode_threshold`（默认 65）→ 立即进入；回到 `阈值 + night_mode_exit_margin` 以上才退出。

| 开关 | 低客流 | 正常 | 方式 |
| --- | --- | --- | --- |
| `region_country`（区域黑名单，真封禁） | **关** `'0'` | 开 `'1'` | D1 flags |
| `region_level` / `region_privacy` / `region_noprofile` | 关 `'0'` | 开 `'1'` | D1 flags |
| `region_vac`（VAC+游戏封禁，600 天内 → 封禁） | **开** `'1'` | 开 `'1'` | D1 flags |
| NW「Automation → High Ping Kick」`workspaceEnabled` + `enabled` | **关** | **开** | `PUT /api/WardogsServer/{id}/high-ping-kick`（读全量 → 改两个布尔 → 写回） |

- 两套值是**写死的固定表**（`LOW_FLAGS` / `NORMAL_FLAGS`）；2026-10-23 起低客流**四项 Steam 限制全关、只留 VAC**；
- **状态对账**，不是「到点那一刻执行一次」：每分钟算一遍「现在该是哪套」，和 flag `low_traffic_state` 不一致才动手
  → cron 漏跑 / PUT 失败（置 `unknown`）下一分钟自动补上；
- 抢锁用 `claimOrInit`（cron 会重叠），只有抢到的轮次真的写 flag / PUT NW；
- 时间窗 / 阈值 / 余量：`config.ts` 的 `lowTrafficStartTime` / `lowTrafficEndTime` / `lowTrafficPlayerThreshold` / `lowTrafficExitMargin`，
  D1 `settings.night_mode_off_time` / `night_mode_on_time` / `night_mode_threshold` / `night_mode_exit_margin` 可覆盖；运行时开关 flag `night_mode`（默认开）。

## 错误日志

所有 fetch / cron 异常都写进 D1 `worker_errors` 表（`db.logError(source, message)`），
排错第一步就是看这张表 —— 见 [OPERATIONS.md](OPERATIONS.md)。

⚠️ `at` 列存的是 `nowIso()` 的 ISO 串（`2026-10-05T08:01:28.961Z`，中间是字母 `T`）。
按时间过滤**必须两边都过 `datetime()`**（`WHERE datetime(at) >= datetime('now','-1 hour')`），
只归一化右边的话是纯字符串比较，`'T' > ' '` 会把所有历史错误都当成刚发生的。

## 换边守卫（自动换回）

独立 Worker 4（`src/switch/index.ts`）每分钟拉 `GET /api/server-log?kind=switch&take=100`，把**玩家自己换的边**换回原队。

**触发方式（踩过的坑）**：这个 Worker 自己声明的 cron 在 CF 上**不触发**（`/schedules` 里有、tail 无日志、无心跳）；
所以改由**主 cron Worker 通过 service binding** `env.SWITCH.fetch("https://switch/run")` 每分钟驱动（见 `jobs.ts` 步骤 3.9）。
`wrangler.cron.jsonc` 的 `services` 声明这个绑定；`wrangler.switch.jsonc` 里的 `triggers.crons` 保留（CF 修好后可独立跑，重复跑幂等）。

**怎么区分「玩家自己换的」和「管理员/自动平衡换的」**（实测 2026-10-08）：
玩家自己换边 → `cause:null, actor:null`；管理员手动换队 / 自动平衡 → `cause:"staff"` 且带 `actor`（如 `nar`/`KATIO`/`ksroido`）。
→ 所以规则是 **`cause=staff` 或 `actor` 有值就跳过**。

- **为什么连 `actor` 一起判**：我们自己调用的 `changeFaction` 也会在日志里产生一条 `switch` 事件。
  如果这条事件被判成「玩家自己换的」，就会「我换回 A → 日志说我换成 A → 我再换回 B → …」**无限拉锯**。
  靠 `staff`/`actor` 排除掉自己的换回是主防线；`switchGuardRevertCooldownSeconds`（120s 同人冷却）是**安全网**。
- **游标 `switch_cursor` 逐条原子推进**（同 `join.ts`/`leave.ts`）：重叠的两轮 cron 只有一个能处理同一批事件；
  **首次运行只落游标、不回补历史**（避免上线瞬间把历史换边全刷一遍）。
- **豁免**：`whitelist`(Kinja) / `steamWhitelist` / `vipList` 不换回。
- **开局保护**：`/status` 的 `matchSeconds < switchGuardGraceSeconds`（默认 600s=10 分钟）时**不换回**（开局随便换）；游标照常推进，之后不回溯。
- **低人数保护**：`/status` 的 `players.current <= switchGuardLowPopMaxPlayers`（默认 50）时**不换回**，但会**私聊换边的人** `switchGuardLowPopNotice`（同人按冷却节流、避免刷屏）；游标照常推进，之后不回溯。
- **单轮上限** `switchGuardMaxPerRun`：超出的**不推进游标**，留到下一分钟继续（不丢）。
- **粒度**：Cloudflare cron 最小 1 分钟 → 换边后最多约 60 秒才被换回。