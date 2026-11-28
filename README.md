# Wardogs anti-cheat（Cloudflare Worker + D1）

写在前面: 使用本插件的服务器均已停服, 提交历史中含有已失效的密钥. 本仓库原为private 现为public

接收 Nightwatch 转发的击杀数据，按「**业力(karma)**」模型做作弊判别：

- 每个玩家初始 **100 业力**，命中一条规则就扣对应业力，**只减不增**。
- 扣到 **0** 就**踢出**（kick，非真封禁）+ 全服公告。
- 每局（`matchId` 变化）重置业力；每条规则**每局只扣一次**。
- 所有数据存 Cloudflare D1（SQLite）。

> 📖 **完整文档在 [`docs/`](docs/README.md)** —— 按「hook Worker / cron Worker / 共用」分文件夹。
> 本文只放最常用的速查。

## 四 Worker 架构

项目由**四个独立部署的 Cloudflare Worker**组成，共用同一套业务模块和**同一个 D1 库**：

| Worker | 入口 / 配置 | 职责 | 触发 | 文档 |
| --- | --- | --- | --- | --- |
| `wardogs-anticheat`（hook） | `src/hook/index.ts` / `wrangler.jsonc` | **接收 Nightwatch 击杀转发**：归一化 → 落库 → 业力判定 → 封禁/公告；另有 GET 后台查询接口 | NW 主动 POST 到 `https://wardogs.ksroido.art` | [docs/hook/](docs/hook/README.md) |
| `wardogs-anticheat-cron` | `src/cron/cron.ts` / `wrangler.cron.jsonc` | **每分钟轮询**：改名检测 / 进服私聊 / 赞助商广播 / 自动平衡 / Steam 风险检查 / 暖服奖励 / 卡车播报 / 饭点提醒 | cron `*/1 * * * *` | [docs/cron/](docs/cron/README.md) |
| `wardogs-anticheat-friends` | `src/friends/index.ts` / `wrangler.friends.jsonc` | **后台工具**：`/friends` 部队好友排查 + `/dashboard` 后台面板（白名单增删改查 + 开关）+ `/cash` 对局赚钱榜 | Route `wardogs.ksroido.art/friends*` + `/dashboard*` + `/cash*` | [docs/friends/](docs/friends/README.md) |
| `wardogs-anticheat-switch` | `src/switch/index.ts` / `wrangler.switch.jsonc` | **换边守卫**：检测玩家自己换边 → 自动换回并私聊「禁止换边」（由主 cron 经 service binding 每分钟驱动） | 主 cron `env.SWITCH.fetch()` | [docs/switch/](docs/switch/README.md) |

**为什么拆开**：转发必须「来一条立刻处理、绝不能丢」，不能被耗时的定时任务或慢查询拖慢；而定时任务满人时子请求多（几百次）、`/friends` 一次要逐个查几十个 Steam 好友列表、换边守卫要保证每分钟稳定跑——混在一个 Worker 里会互相抢配额、被拖慢。详见 [docs/cron/README.md](docs/cron/README.md#为什么拆成两个-worker)。

## 架构图

```
游戏服务器 ──POST 事件──▶ Nightwatch（面板）
                              │ Forward：POST 击杀到我们的地址
                              │ Authorization: Bearer <FORWARD_TOKEN>
                              ▼
        ┌─────────────────────────── hook Worker (wardogs.ksroido.art)
        │  ①归一化字段 → D1
        │  ②聚合统计 + 判定规则 → 扣业力 → karma_events
        │  ③业力 <= 0 → actions 队列 + 封禁 + 全服公告
        └───────────────────────────────┬──────────────────┐
                                        │ 共用同一个 D1    │
        ┌───────────────────────────────┴──────────────────┐
        │  cron Worker  每分钟：状态/改名/进服/平衡/区域/暖服/播报
        │  cron `*/1 * * * *`  （无公开路由）
        ├──────────────────────────────────────────────────┤
        │  friends Worker  /friends（好友排查）+ /dashboard（后台面板）
        ├──────────────────────────────────────────────────┤
        │  switch Worker   每分钟：玩家自己换边 → 换回 + 私聊
        └──────────────────────────────────────────────────┘
```

## 目录结构

```
src/
  index.ts      hook 入口：POST 收转发 / GET 查询（无 cron）
  cron.ts       cron 入口：每分钟 scheduled（无任何公开路由）
  service.ts    事件编排：接收→归一化→落库→聚合→判定→封禁
  db.ts         D1 数据访问层（所有 SQL）
  rules.ts      判定规则（命中扣业力）
  rcon.ts       Nightwatch API 封装（封禁/公告/私聊/换队/预留位）
  steam.ts      Steam Web API（VAC / 游戏封禁数 / 账户区域 / 资料页状态，带缓存）
  jobs.ts       每分钟 cron 编排
  join.ts       进服处理（私聊须知 + 赞助商广播 + 暖服提示）
  balance.ts    自动平衡（[clan tag] 归队 + 超编再平衡）
  region.ts     Steam 账户风险（区域/等级/私密/无资料页 → 永久封禁；封禁记录≥3 → 踢出；白名单回溯解封）
  cash.ts       对局赚钱统计（每分钟采样 NW /players 的 cash = 本局入账，落 D1 match_cash）
  reserved.ts   暖服奖励（免排卡 + 每日抽奖）
  notice.ts     定时全服播报（卡车规则，原子抢锁）
  welcome.ts    新对局欢迎在线赞助商
  config.ts     全局配置（阈值/扣分/文案/名单）—— 改这里
  types.ts      类型 + Env 绑定
  util.ts       工具（pick / 标签匹配 / 击杀分类 / 鉴权）
migrations/     D1 增量迁移（wrangler d1 migrations apply）
schema.sql      D1 全量建表（幂等，不清数据）
wrangler.jsonc       hook Worker 配置
wrangler.cron.jsonc  cron Worker 配置
docs/           全部文档 → docs/README.md
```

## 判定规则速查

| 规则 id | 条件 | 扣分 |
| --- | --- | --- |
| `frequent_rename` | 30 分钟窗口内改名 ≥ 3 次 | 100（且命中即**真封禁**） |
| `longshot_2x180` | 一局内 ≥2 次 ≥180 m 击杀（只算 AK74M / M4 / WEPN_029） | 50 |
| `longshot_3x150` | 一局内 ≥3 次 ≥150 m 击杀（同上三把枪） | 50 |
| `kd_hs_severe` | 击杀 > 10 且 K/D ≥ 10 且爆头率 ≥ 70% | 100 |
| `kd_hs_suspect` | 击杀 ≥ 15 且 K/D ≥ 12 且爆头率 ≥ 60% | 50 |
| `kd_hs_extreme` | 击杀 ≥ 22 且 K/D ≥ 10 且爆头率 ≥ 20% | 100 |
| `headshot_rate_high` | 爆头率 ≥ 60% 且击杀 ≥ 15 | 100 |
| `kd_high` | 击杀 ≥ 20 且 K/D > 7 且爆头率 ≥ 40% | 100 |
| `kills_high` | 击杀 > 25 且爆头率 > 45% 且 K/D ≥ 3.5 | 100 |

- 阈值都在 [`src/shared/config.ts`](src/shared/config.ts)；完整说明见 [docs/shared/RULES.md](docs/shared/RULES.md)。
- **高手白名单**（D1 `settings.whitelist`，后台面板改）规则**照常判定**，只是业力 150（普通 100），多 50 分缓冲。
- ⚠️ **K/D 在 0 死亡时按 `= 击杀数` 计算**，所以「高击杀 0 死亡」容易同时触发多条规则直接秒封。

**VAC 墙 / 游戏封禁**（2026-10-21 改造：**已从业力规则里移出**，改成按「封禁时间」判）：

- Steam `DaysSinceLastBan`（账号**最近一次**封禁距今多少天，VAC 与游戏封禁共用）**> 600 天** → 不管（不封、不上报）；
- **≤ 600 天** → 由 Steam 风险检查（cron `region.ts`、**不受满人限制**）**永久封禁**（写进 NW bans 表 + 上报联合库），
  独立开关 `region_vac`（**默认关**，要时在后台面板打开）；门槛见 `config.steamBanMinBans` / `steamBanRecencyDays`。

两个数字都来自同一个 Steam 接口 `ISteamUser/GetPlayerBans`（`NumberOfVACBans` 是 VAC 封禁，
`NumberOfGameBans` 是游戏自己的封禁如 CS Overwatch），落库到 `players.vac_ban_count` / `players.game_ban_count`（展示用）。

> 详见 [docs/shared/MECHANISMS.md](docs/shared/MECHANISMS.md#steam-账户风险区域--等级--私密--无资料页--vac-封禁记录)。

## 满人开关

每分钟 cron 调 NW `/status` 拿人数写 D1 `flags.server_full`。**人数 ≥ 90（`serverFullThreshold`，含等于）才开启**：

- **开启时**：击杀事件的业力判定、改名检测、自动平衡。
- **始终执行**（与满人无关）：禁止武器硬规则、Steam 账户风险（含白名单回溯解封）、暖服奖励、卡车播报、饭点提醒、进服私聊。

## HTTP 接口（hook Worker，`https://wardogs.ksroido.art/`）

| 方法/路径 | 说明 |
| --- | --- |
| `POST /*`（任意路径；实际 `/api/ingest/events`） | 接收 Nightwatch 转发（需 `Authorization: Bearer FORWARD_TOKEN`） |
| `GET /` | 健康检查（无鉴权） |
| `GET /players` | 玩家列表（业力 + VAC/游戏封禁数 + 区域标记 + 统计） |
| `GET /players/:steamId` | 单玩家详情 `{player, stats}` |
| `GET /actions` | 待处理的封禁/踢出队列 |
| `GET /karma` | 业力扣分审计 |
| `GET /friends` | **部队好友排查页面**（HTML）：输入部队 tag，列出「本队成员的好友里，当前在本局、但没有该 tag」的玩家（共同好友越多越可疑）。鉴权支持 `?token=<ADMIN_TOKEN>` |
| `GET /dashboard` | **后台面板**（HTML）：白名单增删改查 + 功能开关（存 D1）。**必须** `?token=<ADMIN_TOKEN>` |
| `GET /cash` | **对局赚钱榜**（HTML）：每局逐人「本局入账」（读 D1 `match_cash`），可按 `?match=<matchId>` 筛一局；JSON 在 `/cash/api`。鉴权同 `/friends` |
| `GET /diagnose` | 诊断：NW 面板 bans 表 vs 我们已执行封禁对账 + ban-sync 四开关（需 `FORWARD_TOKEN`） |

> 路径末尾的 `/` 会被去掉；`GET /` 之外的所有 GET 接口配了 `ADMIN_TOKEN` 时需带 `Authorization: Bearer <ADMIN_TOKEN>`（`/friends` 也可用 `?token=`，`/diagnose` 用的是 `FORWARD_TOKEN`）。
> 完整路由/鉴权/排错见 [docs/hook/README.md](docs/hook/README.md)。

## D1 表

| 表 | 用途 |
| --- | --- |
| `raw_events` | 原始转发捕获（完整 JSON，永不丢） |
| `kills` | 归一化击杀记录 |
| `players` | 玩家主表（业力 + VAC/游戏封禁数 + `region_allow`） |
| `player_stats` | 聚合统计（击杀/死亡/爆头率/K-D/本局长距离击杀数） |
| `name_changes` | 改名记录 |
| `karma_events` | 业力扣分审计 |
| `actions` | 踢出/封禁动作队列 |
| `flags` | 运行时开关与状态（`server_full` / 各游标 / 各开关） |
| `settings` | 运行期设置（各白名单/名单，JSON 数组；后台面板改） |
| `worker_errors` | Worker 异常日志（**排错第一步看这里**） |

## 部署

**GitHub Actions 已于 2026-10-18 禁用**（省额度），`git push` **不再触发部署**。

部署改在本地跑仓库外的脚本（流程和原来 CI 一模一样：类型检查 → D1 迁移 → 部署四个 Worker →
同步密钥 → 部署后验证）：

```powershell
cd D:\wardogs-anti-cheat; npm run preflight     # 本地类型检查（唯一闸门，必做）
git add <你改的文件>; git commit -m "..."; git pull --rebase --autostash; git push
cd D:\wardogs-ops; node wardogs-ops.mjs deploy  # ← 部署（这一步不能省）
```

密钥放仓库外的 `D:\wardogs-ops\.env.local`（不进 git，脚本读它，留空的项自动跳过）。
详见 [docs/shared/DEPLOY.md](docs/shared/DEPLOY.md)。

## 常用命令

```powershell
npm install
npm run typecheck       # 类型检查
npm run dev             # 本地起 hook
npm run dev:cron        # 本地起 cron
npm run deploy          # 部署 hook Worker
npm run deploy:cron     # 部署 cron Worker
npm run db:init         # 全量建表（幂等，不清数据）
npm run db:migrate      # 应用 migrations/ 下的待执行迁移（线上）
npm run db:reset        # ⚠️ 清空并重建，会丢数据，仅首次/紧急用
```

## 文档导航

| 我想… | 看 |
| --- | --- |
| **多 agent / 多人协作规则** | [AGENTS.md](AGENTS.md) |
| 改阈值 / 扣分 / 文案 / 名单 | [docs/shared/CONFIG.md](docs/shared/CONFIG.md) |
| 加一条判定规则 | [docs/shared/RULES.md](docs/shared/RULES.md) |
| 了解某功能的行为与设计原因 | [docs/shared/MECHANISMS.md](docs/shared/MECHANISMS.md) |
| 发版 / 部署 / 改密钥 / 改表 / 回滚 | [docs/shared/DEPLOY.md](docs/shared/DEPLOY.md) |
| 查数据 / 开关功能 / 排错 | [docs/shared/OPERATIONS.md](docs/shared/OPERATIONS.md) |
| 看转发数据长什么样 | [docs/shared/DATA_FORMAT.md](docs/shared/DATA_FORMAT.md) |
| 看 Nightwatch API | [docs/shared/NIGHTWATCH_API.md](docs/shared/NIGHTWATCH_API.md) |
| hook Worker 的路由与排错 | [docs/hook/README.md](docs/hook/README.md) |
| cron Worker 的任务与排错 | [docs/cron/README.md](docs/cron/README.md) |

> ⚠️ **铁律**：改完任何代码/阈值/文档都要 `npm run preflight` → commit（**明确列文件路径**）→ push
> → **在本地跑一次 `node D:\wardogs-ops\wardogs-ops.mjs deploy`**。
> **不允许只改本地不推 GitHub**（不推就等于没改），也**不允许推了不部署**（Actions 已禁用，没人替你部署）。
> 🤖 **多 agent / 多人协作的硬规则见 [AGENTS.md](AGENTS.md)**：开工前 `git status` 必须干净、
> 禁 `git add -A`、迁移编号 = 现有最大编号 + 1、并行开发开 worktree。
