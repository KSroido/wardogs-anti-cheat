# Worker 3：后台工具 Worker（friends + dashboard + cash）

| 项 | 值 |
| --- | --- |
| Worker 名 | `wardogs-anticheat-friends` |
| 入口 | [`src/friends/index.ts`](../../src/friends/index.ts) |
| 页面逻辑 | [`src/friends/page.ts`](../../src/friends/page.ts)（好友排查）、[`src/friends/dashboard.ts`](../../src/friends/dashboard.ts)（后台面板）、[`src/friends/cash.ts`](../../src/friends/cash.ts)（对局赚钱榜） |
| 配置 | [`wrangler.friends.jsonc`](../../wrangler.friends.jsonc) |
| 路由 | Route `wardogs.ksroido.art/friends*` + `wardogs.ksroido.art/dashboard*` + `wardogs.ksroido.art/cash*`（比 hook 的 Custom Domain 更具体，命中本 Worker） |
| 触发方式 | **只有 HTTP**，没有 cron |
| D1 | `wardogs-anticheat`（四个 Worker 共用） |
| 部署 | `npm run deploy:friends` → `wrangler deploy --config wrangler.friends.jsonc`（CI 自动） |

## 三个页面

| 页面 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| 部队好友排查 | `https://wardogs.ksroido.art/friends` | `ADMIN_TOKEN`（**可选**，未配则开放） | 输入部队 tag → 查成员好友里「在局但非本队 tag」的玩家 |
| **后台面板** | `https://wardogs.ksroido.art/dashboard` | **必须** `ADMIN_TOKEN`（能改 D1） | 白名单增删改查 + 功能开关（存 D1 `settings`/`flags`） |
| 金钱统计 | `https://wardogs.ksroido.art/cash` | **公开**（`cash_public='0'` 才需要 token） | 上方时段综合（跨局加和）+ 下方单局曲线/逐人榜 |

> ⚠️ **白名单已迁到 D1**（`settings` 表）：`whitelist` / `vacWhitelist` / `steamWhitelist` / `vipList` / `welcomeList` / `adminLeaveWatch` / `steamBlockedCodes` 不再写在 `config.ts`，改由后台面板增删，约 1 分钟内在跑的功能生效。
> 🎁 **赞助商 + 有效预留位默认豁免所有检测**：`vipList` + `welcomeList` 里的人，以及**当前有有效预留位**（`expiresAtUtc` 为空=永久 或 未过期）的人，判定时自动并入 `whitelist` / `vacWhitelist` / `steamWhitelist`（`db.getExemptList`，**运行时并集、不复制数据**）。
> - 赞助商名单：面板 Worker 写 D1 `settings`；
> - 有效预留位：**cron** 每分钟拉 NW `reserved-slots` → 写 D1 `flags.reserved_valid`，其它 Worker 只读（各管各的表，不抢）。
> 后台面板要用，先配 `ADMIN_TOKEN`（见下），访问 `https://wardogs.ksroido.art/dashboard?token=<ADMIN_TOKEN>`。

## 为什么单独一个 Worker

`/friends` 每次查询要：拉在线名单 → 逐个查每个部队成员的 Steam 好友列表（`GetFriendList` 只能逐个查，
最多 `friendLookupMaxMembers` 次子请求）。**慢、子请求多**；而 hook Worker 必须「来一条转发立刻处理、绝不能丢」。
拆开后互不抢配额，它也保持单一职责。

> **路由优先级**：hook Worker 挂的是 Custom Domain（整个 `wardogs.ksroido.art`）；本 Worker 挂的是**更具体的 Route**
> `wardogs.ksroido.art/friends*`、`wardogs.ksroido.art/dashboard*` 和 `wardogs.ksroido.art/cash*`。Cloudflare 按「更具体的 Route 优先」把这三条命中本 Worker，其余走 hook。

## 功能

入口 `https://wardogs.ksroido.art/friends`，页面上输入部队 tag（如 `PORN` 或 `[PORN]`）：

1. 拉当前在线玩家，找出名字带该 tag 的**本队成员**；
2. 逐个查这些成员的 **Steam 好友列表**；
3. 找出「**当前也在本局、但名字没有该 tag**」的好友，按**被多少个成员加为好友**（共同好友数）排序，`≥2` 高亮。

共同好友越多 = 越可疑（窥屏 / 报点 / 小号串通）。表格附带每个可疑玩家的 Steam 等级 / 区域 / 资料可见性。

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /friends` | `?token=<ADMIN_TOKEN>` 或 `Bearer ADMIN_TOKEN` | 页面（不带 `tag` 时只显示输入框） |
| `GET /` | 无 | 健康检查 `{"ok":true,"service":"wardogs-anticheat-friends"}` |
| 其它 | — | `404` / 非 GET 返回 `405` |

> tag 匹配支持 `[TAG]` / `【TAG】` / `(TAG)` / `（TAG）` / `<TAG>`，忽略大小写。
> 成员好友列表**私密**的查不到，页面会显示「私密/查不到 N 人」。
> `ADMIN_TOKEN` 未配置时**不鉴权**（仅开发期）；配了之后浏览器用 `?token=<ADMIN_TOKEN>` 打开（表单会自动带上）。

## 后台面板（`/dashboard`）

增删改查**白名单/名单**（存 D1 `settings`）+ 切换**功能开关**（存 D1 `flags`）。

| 路由 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/dashboard` | GET | **必须** `?token=<ADMIN_TOKEN>` | HTML 页面 |
| `/dashboard/api` | GET | 同上 | 返回 `{ lists, switches }` |
| `/dashboard/api/lists/<key>` | POST | 同上 | body `{ values: string[] }` → 写 `settings` |
| `/dashboard/api/switches/<key>` | POST | 同上 | body `{ value: "0"|"1" }` → 写 `flags` |

- 名单 key：`whitelist` / `vacWhitelist` / `steamWhitelist` / `vipList` / `welcomeList` / `adminLeaveWatch` / `steamBlockedCodes` / `bannedWeapons`（禁止武器名单，渲染在页面**最下面的输入框**）/ `joinMessages`（**进服私聊须知**，一行一条、**按换行切**不按空格切）。
- **文案 key**（页面的「文案」区，单段文字、原样保存，留空 = 回退 config 默认值）：`truckNotice`（卡车规则播报文案）、`warmupTip`（暖服提示悄悄话）、`eventNotice`（活动播报文案）。
- **文案附属数字参数**（跟文案同一个保存按钮）：`truck_notice_interval`（卡车播报间隔分钟，**留空 = 关闭该功能**）、`event_notice_interval`（活动播报间隔分钟，留空 = 默认 30）；低客流板块另有两个计分间隔 `low_traffic_tick_low` / `low_traffic_tick_normal`。
- **数字 key**（页面的「预留位数量自动调整」板块，一行小输入框，只填数字、留空 = 默认值）：
  `reserved_auto_minutes`（每 X 分钟）、`reserved_auto_target`（期望 Y 人）、`reserved_auto_min`（R 下限）、`reserved_auto_max`（R 上限）、
  `reserved_auto_wtarget`（**目标空闲预留位 W\***）、`reserved_auto_wextra`（**人太多时额外多留**）。
- **对局计分间隔 key**（「对局计分间隔（Tick）自动切换」板块，3 段 = 6 个数字）：`tick_h1`/`tick_s1` … `tick_h3`/`tick_s3`（起始小时 + 秒数；秒数夹到 NW 允许的 18~30）。
- **夜间模式 key**（「夜间模式时间」板块）：`night_mode_off_time` / `night_mode_on_time`（**北京时间 `HH:MM`**）、`night_mode_grace`（到点后的宽限分钟）。
  接口：`POST /dashboard/api/texts/<key>` body `{ value: string }`（文本与数字/时刻共用这一个接口）；
  GET `/dashboard/api` 返回 `{ lists, switches, texts, nums, reservedValid, reservedAutoLast, reservedAutoLog, reservedAutoLogPage, reservedAutoLogTotal, reservedAutoLogPerPage, reservedAutoStats }`。
  - 观测历史分页：`GET /dashboard/api?ralogPage=N`（每页 10 条）；
  - 分布热力图天数：`GET /dashboard/api?statsDays=N`（1~90，默认 7）。
- 开关 key：`region_country` / `region_level` / `region_privacy` / `region_noprofile` / `region_vac`（VAC 检查，默认关）/ `cash_track`（对局赚钱统计，默认开）/ `auto_balance` / `reserved_grant`（暖服免排卡赠送）/ `reserved_draw`（暖服每日抽奖）/ `reserved_auto`（预留位自动调整，**默认关**）/ `night_mode`（低客流模式，默认开；含计分间隔切换）/ `warmup_tip` / `truck_notice` / `meal_notice` / `admin_leave` / `switch_guard` / `weapon_ban`（禁止武器规则总开关）/ `announce_kickban`（我们自己的踢出/封禁全服公告，默认开；关掉＝改用 NW 自带公告）。
- `bannedWeapons`：`cause` 关键字列表（一行一个/空格分隔）。命中即踢出使用者；**留空 = 回退到 `config.ts` 的 `mineBanKeywords` 默认值**。已知 tag：`atmine`=地雷、`sr_04`=AMR 50、`mmgl`=MGL-40。
- **改动约 1 分钟内生效**（各 Worker 每次请求/每轮 cron 开头读一次 D1）。
- `/dashboard` **强制要求 ADMIN_TOKEN**（能改生产行为）；没配 → 一律 401。

## 金钱统计（`/cash`）

**默认公开访问**（`https://wardogs.ksroido.art/cash`，不用带 token —— 要给群友/合作方看榜）。
想收紧就把 D1 flag `cash_public` 设成 `'0'`，立刻退回「必须带 `ADMIN_TOKEN`」，不用发版。

页面分两块：
- **上方：时段综合** —— 选一段 `[from, to]`（精确到分钟，默认最近 1 小时），跨局加和；
- **下方：单局数据** —— 每局一块（曲线 + 逐人榜），`?m=<match_id>:<epoch>` 可直接定位某一局。

数据来自 D1 两张表（**cron 每分钟采样**，见 [../cron/README.md](../cron/README.md) 的 3.57）：

| 表 | 粒度 | 用途 |
| --- | --- | --- |
| `match_cash` | `(match_id, epoch, steam_id)`，取 **MAX**（钱只增不减，幂等） | 逐人榜：谁这局赚了多少 |
| `match_cash_series` | `(match_id, epoch, minute, faction)`，每分钟每阵营一条 | 那条图：三队各自的总额 + 三队合计随时间变化 |
| `cash_snapshots` | `(match_id, epoch, minute, steam_id)`，每分钟每人一条 | **时间段赚钱统计**：选 `[from, to]`，每局累加**每分钟的正增量**（局内单调 ⇒ 等于「末值 − 初值」）再跨局加和 |

> **一局 = 一个 `(match_id, epoch)`**：Season 2 实测**同一张图的多局共用同一个 matchId**，
> 所以三张表都带 `epoch`（hook 收到 feed 的 `match_state PreMatch` 时给 `flags.match_epoch` +1）。
> 不带 epoch 的话，同一个 matchId 下的多局会被并成一张榜/一条曲线（历史 bug，见迁移 0011/0013）。

| 路由 | 方法 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `/cash` | GET | **公开**（`cash_public='0'` 时改成需要 token） | 页面；`?m=<match_id>:<epoch>` 直接定位某一局（可分享） |
| `/cash/api` | GET | 同上 | `{ matches, rows, series }` —— 局列表（30 天）+ 最近 12 局的明细 |
| `/cash/api?match=<id>&epoch=<n>` | GET | 同上 | `{ match, epoch, rows, series }` —— 只要这一局（`epoch` 省略 = 该 matchId 所有局合并，仅调试用） |
| `/cash/api?from=<iso>&to=<iso>` | GET | 同上 | **时段综合**：`{ from, to, matches, rows, total }`；`rows` 每人带 `earned` 与 `byMatch`（各局明细）。跨度上限 31 天 |

> 时段统计**整段只用两条 D1 查询**（局列表 + 整窗口的逐人差值），与命中多少局无关。
> 早期版本按局循环查（一局一次往返），24 小时窗口要 20 秒以上 —— 别改回去。

### 时间段赚钱统计（页面上那块「从 / 到」）

口径：**选一段 `[from, to]`（精确到分钟）**，对这段时间里**每一局**分别统计，再**跨局加和**
→ 每个人在这段时间赚了多少。

- 每局的算法是**累加每分钟的正增量**（`LAG(cash)` 比对上一分钟）。局内 `cash` 只增不减，
  所以它**恒等于「时段末 − 时段初」**；只有被污染的样本才会被中和（见下）。
- 为什么不能直接拿跨局的两个值相减：**换局时 `cash` 归零**，跨局相减会得到负数。必须按局分段。
- ⚠️ **换局过渡**：实测换局那一分钟 `/players` 里还是**上一局的钱**、下一分钟才清零，
  所以那种 2 分钟的过渡 epoch 会出现「旧局余额 → 0」。cron 已在新 epoch 的第一份样本上跳过采样
  （`flags.cash_seen_epoch`），而**历史**这种脏样本由「只加正增量」自动中和，不会算出负数。
- 时段开始之后才进服的人：初值取他**第一次被采到的值**（他在这段时间赚的钱就是末值减这个初值）。
- 时段内有快照、但整段只被采到一次的人：初末同点 → 记为 0（不可判）。
- 一次统计最多算 **30 局**（每局一次 D1 查询）；超了页面会提示截断。
- ⚠️ **逐人分钟快照（`cash_snapshots`）从 2026-10-16 才开始写**，更早的时段查不到数据（曲线/逐人榜不受影响）。

- `cash` = Nightwatch `/players` 的字段，**本局赚到的钱**（局内入账，**不是**存款/余额），局内单调递增、换局归零
  → 每人每局取**最大值**。
- **中途退出的人不会丢**：增量采样，人走后他最后一份样本仍在库里；`samples` 不再增长 = 已离场，
  页面标「提前退出」，**成绩照算**。
- 曲线上的 `cash` 是**当前在场**该队所有人之和（NW 面板同款算法）→ 会随进出服上下波动，正常现象；
  `Total` = 三个队相加（和 NW 的 Total 口径一致）。
- 每局都标了**开始 / 结束时间**和「第 N 局」（按时间从早到晚编号），方便人工核对是哪一场。

### 配 ADMIN_TOKEN
```bash
gh secret set ADMIN_TOKEN --repo KSroido/wardogs-anti-cheat   # 交互输入一个随机长串
# 然后触发一次 Deploy（Sync friends secrets 会把它写进 friends Worker），或
gh workflow run Deploy --repo KSroido/wardogs-anti-cheat
```

访问：`https://wardogs.ksroido.art/dashboard?token=<ADMIN_TOKEN>`

## 所需密钥（`wrangler secret put --config wrangler.friends.jsonc`）

| 名称 | 必需 | 作用 | 缺失后果 |
| --- | --- | --- | --- |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | ✅ | 登录 Nightwatch，拉**在线玩家名单** | 页面报「拉取当前在线玩家失败」 |
| `STEAM_API_KEY` | ✅ | `GetFriendList` 查好友、`GetPlayerSummaries`/`GetSteamLevel` 查等级/区域 | 页面报「未配置 STEAM_API_KEY」 |
| `ADMIN_TOKEN` | 面板必需 | `/dashboard` 读写鉴权 | `/dashboard` 401；`/friends` 未配则不鉴权 |

> 前三个由 CI（`deploy.yml` 的 **Sync friends secrets**）从 GitHub Secrets 自动同步（没配的跳过）；
> `ADMIN_TOKEN` 也一起同步（配了 GitHub Secret 就写）。
> **secret 不跨 Worker 继承**，所以 hook / cron / friends 三个各存一份。

## 排错

| 现象 | 查什么 |
| --- | --- |
| `https://wardogs.ksroido.art/friends` 返回的是 hook 的 JSON 404 | Route 没生效：看 `npx wrangler deployments list --config wrangler.friends.jsonc`；确认 Route `wardogs.ksroido.art/friends*` 在 CF 里、且 zone 是 `ksroido.art` |
| 页面报「未配置 STEAM_API_KEY」 | friends Worker 的 `STEAM_API_KEY` 没设 → 看 CI 的 **Sync friends secrets** 日志 / 手动 `wrangler secret put STEAM_API_KEY --config wrangler.friends.jsonc` |
| 页面报「拉取当前在线玩家失败」 | `NIGHTWATCH_USERNAME/PASSWORD` 是否配、能否登录 |
| 页面 401 | 配了 `ADMIN_TOKEN` → 用 `?token=<ADMIN_TOKEN>` 打开 |
