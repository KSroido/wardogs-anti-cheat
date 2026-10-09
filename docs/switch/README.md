# Worker 4：换边守卫（switch）

| 项 | 值 |
| --- | --- |
| Worker 名 | `wardogs-anticheat-switch` |
| 入口 | [`src/switch/index.ts`](../../src/switch/index.ts) |
| 逻辑 | [`src/switch/guard.ts`](../../src/switch/guard.ts) |
| 配置 | [`wrangler.switch.jsonc`](../../wrangler.switch.jsonc) |
| 触发方式 | **由主 cron Worker 每分钟通过 service binding 调用**（`POST /run`，带 `x-wardogs-internal: 1`）。自己声明的 `crons` 保留，但**在 CF 上不触发**（见下） |
| D1 | `wardogs-anticheat`（四个 Worker 共用） |
| 部署 | `npm run deploy:switch`（CI 自动） |

## 为什么单独一个 Worker

换回要拉 Nightwatch `server-log` + 调「改阵营」接口。和主 cron 的活（满人时几百个子请求）分开，职责单一。

> ⚠️ **触发方式说明（重要）**：实测（2026-10-08）**新建** Worker 上声明的 cron 在 Cloudflare 上**不会触发**
> —— `/schedules` 里能看到 `*/1 * * * *`、`wrangler tail` 连续 95 秒零日志、D1 里连心跳都没有；
> 而老的 `wardogs-anticheat-cron` 的 cron 正常。所以可靠触发改成了：
> **主 cron Worker 每分钟 `env.SWITCH.fetch("https://switch/run")`（service binding）**，
> 见 [`wrangler.cron.jsonc`](../../wrangler.cron.jsonc) 的 `services` + [`src/cron/jobs.ts`](../../src/cron/jobs.ts) 步骤 3.9。
> `wrangler.switch.jsonc` 里的 `triggers.crons` 先留着（CF 修好后它可独立跑；重复跑也幂等）。

> ⚠️ Cloudflare cron **最小粒度 1 分钟** → 玩家换边后最多约 **60 秒**才被换回。

## 路由

| 路由 | 说明 |
| --- | --- |
| `POST /run` + 头 `x-wardogs-internal: 1` | 供主 cron 通过 service binding 调用：跑一轮换边守卫，返回 `{ok:true}` |
| 其它 | `404`（公开的 workers.dev 地址也不会透露任何东西） |

> 它**没有公开业务路由**。service binding 是 CF 内部调用，不走公网。

## 逻辑

每分钟：

1. 拉 `GET /api/server-log?kind=switch&take=100`；
2. 找出**新出现的**、`cause≠staff`（且 `actor` 为空）的换边事件 = **玩家自己换的边**；
3. 调 `PUT /players/{steamId}/faction { faction: previousFaction }` **换回换边前的队**；
4. 私聊该玩家 `switchGuardNotice`（默认「禁止换边」）。

**跳过**（不换回）的情况：

| 情况 | 原因 |
| --- | --- |
| **对局进行不满 `switchGuardGraceSeconds`（默认 600s = 开局 10 分钟）** | **开局保护**：开局随便换（依据 `/status` 的 `matchSeconds`）；游标照常推进，之后**不回溯**。静默放行 |
| **在线人数 ≤ `switchGuardLowPopMaxPlayers`（默认 50）** | **低人数保护**：人数少时随便换（依据 `/status` 的 `players.current`）；但会**私聊换边的人** `switchGuardLowPopNotice`（默认「人数大于50人后禁止换边」）。游标照常推进，之后**不回溯** |
| **本局换队次数 < `switchGuardPerMatchAllowance`（默认 1）** | **每局换队额度**：`match` 号变化后每人可换 N 次（按 `flags.current_match` 记账，**换局不继承**）。用完再换就换回 |
| `cause=staff` 或 `actor` 有值 | 管理员手动换队 / 自动平衡 / **我们自己的换回** —— 不碰，也避免自己换回自己造成死循环 |
| `whitelist`（Kinja）/ `steamWhitelist` / `vipList` | 豁免名单 |
| `previousFaction` 为空、或 `previousFaction === faction` | 没有可换回的队 |
| 同一玩家在 `switchGuardRevertCooldownSeconds`（120s）内刚被换回过 | 安全网，防止极端情况下的来回拉锯 |

> **怎么区分「玩家自己换的边」**：实测（2026-10-08）`server-log` 里玩家自己换边是 `cause:null, actor:null`；
> 管理员/自动平衡换队是 `cause:"staff"` 且带 `actor`（如 `nar` / `KATIO` / `ksroido`）。

**去重/并发**（与 `join.ts` / `leave.ts` 同款）：游标 `flags.switch_cursor` **逐条原子推进** + 事件 id 精确去重；
**首次运行只落游标、不回补历史**（避免上线瞬间把历史换边全刷一遍）；重叠/重复的调用（主 cron + 万一自身 cron 也跑）只有一个能处理同一批事件。

## 相关 flag

| key | 写方 | 含义 |
| --- | --- | --- |
| `switch_cursor` | cron | 换边日志游标（`{id,at}`），逐条原子推进。改它会导致漏处理/重复处理 |
| `switch_heartbeat` | cron | 每轮都写的时间戳；CI 的 `Verify switch` 用它确认 Worker 活着 |
| `switch_last_revert` | cron | 每个 steamId 上次被换回的时间（冷却用） |
| `switch_last_notice` | cron | 每个 steamId 上次「低人数换边提示」的时间（提示节流用） |
| `switch_match_used` | cron | 每局换队额度记账 `{ "<matchId>": { "<steamId>": 已用次数 } }`（只留当前局） |
| `switch_guard` | 人 | `'0'` = 关闭换边守卫（**运行时开关**，改完下一分钟生效） |

## 所需密钥

| 名称 | 必需 | 作用 |
| --- | --- | --- |
| `NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` | ✅ | 拉 `server-log` + 调改阵营接口 |

> 由 CI（`deploy.yml` 的 **Sync switch secrets**）自动同步；缺失时 `src/switch/index.ts` fail-safe 跳过整轮并打日志。

## 配置（`src/shared/config.ts`）

| 配置项 | 当前值 | 含义 |
| --- | --- | --- |
| `switchGuardEnabled` | `true` | 编译期总开关（运行时用 flag `switch_guard='0'`） |
| `switchGuardNotice` | `禁止换边` | 换回时私聊玩家的提示；留空 = 不私聊 |
| `switchGuardRevertCooldownSeconds` | `120` | 同一玩家两次换回的最小间隔（秒），`0` = 不限 |
| `switchGuardGraceSeconds` | `600` | **开局保护**：对局进行不满这么多秒时允许自由换边（用 `/status` 的 `matchSeconds`）；`0` = 关闭 |
| `switchGuardLowPopMaxPlayers` | `50` | **低人数保护**：在线人数 **≤** 该值时允许自由换边（用 `/status` 的 `players.current`）；`0` = 关闭 |
| `switchGuardLowPopNotice` | `人数大于50人后禁止换边` | 低人数期间**私聊换边的人**的提示；留空 = 不提示（同人按 `switchGuardRevertCooldownSeconds` 节流） |
| `switchGuardPerMatchAllowance` | `1` | **每局换队额度**：`match` 号变化后每人允许换队 N 次（按 `flags.current_match` 记账 → **换局不继承**）；`0` = 关闭 |
| `switchGuardMaxPerRun` | `50` | 单轮最多换回多少人次；超出的留到下一分钟 |

## 排错

| 现象 | 查什么 |
| --- | --- |
| 换边没被换回 | ① `switch_guard` flag 是不是 `'0'`；② `worker_errors` 里 `[switch]` 相关；③ `NIGHTWATCH_*` 是否配（看 `[switch] 未配置…跳过本轮` 日志）；④ 该玩家是否在白名单/VIP |
| 换回后又立刻被换过去 | 正常（冷却/白名单外），看 `switch_cursor` 与 `switch_last_revert` |
| 心跳告警（`Verify switch` 红） | `flags.switch_heartbeat` 是否在刷新；`wrangler tail`（`--config wrangler.switch.jsonc`）看 cron 有没有触发 |
