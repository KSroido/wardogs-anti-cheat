# Wardogs anti-cheat（Cloudflare Worker + D1）

接收 Nightwatch 转发的击杀数据，按「**业力(karma)**」模型做作弊判别：

- 每个玩家初始 **100 业力**，命中一条规则就扣对应业力。
- 扣到 **0** 就进入踢出队列（`actions` 表，`status=pending`）。
- 所有数据存 Cloudflare D1（SQLite）。

## 架构

```
游戏服务器 ──POST 事件──▶ Nightwatch（ingest）
                              │
                              │ Forward（POST 击杀到我们的地址，带 Authorization: Bearer token）
                              ▼
              Cloudflare Worker (wardogs.ksroido.art)
                              │
                              ├─ 归一化字段 → D1（kills / players / player_stats / …）
                              ├─ 聚合统计 + 判定规则 → 扣业力 → karma_events
                              └─ 业力 <= 0 → actions 队列 + RCON 封禁 + 全服公告
```

> 数据格式、鉴权方式、字段映射见 [docs/DATA_FORMAT.md](docs/DATA_FORMAT.md)。
> **改阈值/规则/配置/代码的维护方法见 [docs/MAINTENANCE.md](docs/MAINTENANCE.md)**（面向接手维护的人）。

## 目录结构（TypeScript）

```
src/
  index.ts      转发 Worker（hook）入口：POST 收击杀转发 / GET 后台查询（无 cron）
  cron.ts       定时 Worker 入口：每分钟 cron（无任何公开路由）
  service.ts    事件编排：接收 → 归一化 → 落库 → 聚合 → 判定 → 可能踢出
  db.ts         D1 数据访问层（所有 SQL）
  rules.ts      判定规则（函数列表 0..n-1，命中扣业力）
  rcon.ts       Nightwatch API 封装（封禁/公告/状态/玩家列表/私聊/换队/预留位）
  steam.ts      Steam Web API VAC/区域查询（带缓存）
  jobs.ts       每分钟 cron 编排：server_full + 改名检测 + 进服处理 + 自动平衡 + 区域 + 暖服 + 播报
  join.ts       进服事件处理（私聊须知 + 赞助商广播；只用 team/Picked 事件，按 id 去重）
  notice.ts     定时全服播报（卡车规则，默认每 10 分钟一次）
  balance.ts    自动平衡（按 [clan tag] 归队 + 超编再平衡；D1 状态机 + 延时）
  reserved.ts   暖服奖励（人数跨越20时给在场所有人叠加2天免排卡 + 公告 + 每天抽奖）
  region.ts     Steam 账户区域限制（黑名单：泰/柬/印/缅/菲/印尼）
  welcome.ts    新对局欢迎在线赞助商（matchId 变化时）
  config.ts     全局配置（阈值/扣分/关键字，占位数值待调）
  types.ts      类型 + Env 绑定
  util.ts       工具（pick 兼容大小写 / 标签匹配 / 击杀分类 / 鉴权）
schema.sql       D1 表结构
schema.drop.sql  db:reset 用
wrangler.jsonc       转发 Worker 配置（wardogs-anticheat，绑自定义域名，无 cron）
wrangler.cron.jsonc  定时 Worker 配置（wardogs-anticheat-cron，只挂 cron，共用同一个 D1）
docs/DATA_FORMAT.md  数据格式与字段维护指南
docs/RCON.md         Nightwatch 工作台 API（封禁/公告/玩家列表）
docs/MAINTENANCE.md  维护指南（config/规则/部署/密钥，改代码先看这个）
```

## 双 Worker 架构（2026-10 拆分）

| Worker | 入口 / 配置 | 职责 | 触发方式 |
| --- | --- | --- | --- |
| `wardogs-anticheat` | `src/index.ts` / `wrangler.jsonc` | **接收 Nightwatch 击杀转发（hook）**：归一化 → 落库 → 业力判定 → 封禁/公告；另有 GET 后台查询接口 | NW 主动 POST 到 `https://wardogs.ksroido.art` |
| `wardogs-anticheat-cron` | `src/cron.ts` / `wrangler.cron.jsonc` | **每分钟轮询**：改名检测 / 进服私聊 / 赞助商广播 / 自动平衡 / 区域检查 / 暖服奖励+播报 / 卡车播报 | cron `*/1 * * * *` |

拆分理由：转发必须「来一条立刻处理、绝不能丢」，不能被耗时的定时任务拖慢；而定时任务满人时子请求多（几百次），混在一起会互相抢配额导致超时。两者共用同一套模块和**同一个 D1 库**。

> ⚠️ Cloudflare 的 **secret 不会跨 Worker 继承**。`wardogs-anticheat-cron` 首次部署后需单独设置：`NIGHTWATCH_USERNAME` / `NIGHTWATCH_PASSWORD` / `STEAM_API_KEY`（用 `wrangler secret put <名> --config wrangler.cron.jsonc`）。未配置时 cron 会 fail-safe 跳过（不会每分钟刷失败请求）。
> 自检 cron 是否生效：看 D1 `flags` 表里 `server_full` 的 `updated_at` 是否每分钟都在刷新。

## D1 表

| 表 | 用途 |
| --- | --- |
| `raw_events` | 原始请求捕获（含完整 JSON，用于回溯/排查） |
| `kills` | 归一化击杀记录 |
| `players` | 玩家主表（业力 + VAC 信息 + `region_allow` 区域合规标记） |
| `player_stats` | 聚合统计（击杀/死亡/爆头率/K-D/过远击杀数） |
| `name_changes` | 改名记录（同 steamid 频繁改名检测） |
| `karma_events` | 业力扣分审计 |
| `actions` | 踢出/封禁动作队列 |

## HTTP 接口

| 方法/路径 | 说明 |
| --- | --- |
| `POST /*` | 接收 Nightwatch 转发（任意路径，需 `Authorization: Bearer FORWARD_TOKEN`） |
| `GET /` | 健康检查 |
| `GET /players` | 玩家列表（业力 + 统计） |
| `GET /players/:steamId` | 单玩家详情 |
| `GET /actions` | 待执行踢出队列 |
| `GET /karma` | 业力扣分记录 |

> `GET` 查询接口若配置了 `ADMIN_TOKEN`，需带 `Authorization: Bearer <ADMIN_TOKEN>`。

## 满人开关 + 定时任务

- 每分钟 cron（`*/1 * * * *`）调 `GET /api/servers/{id}/status` 拿当前人数，写入 D1 `flags` 表的 `server_full`。
- **人数 ≥ 90（`config.ts` 的 `serverFullThreshold`，含等于）才开启检测**：
  - 满人时，cron 轮询 `GET /api/servers/{id}/players` 做**改名检测**（同 steamid 换名记入 `name_changes`）。
  - 击杀事件的**业力判定**也只在 `server_full = 1` 时执行（非满人只记录数据、不扣业力不封禁）。
  - 满人时还执行**自动平衡**（`balance.ts`）：把分散的 `[tag]` 归队（含同 tag 尚未选队的成员；单轮逐个 tag 移动，移完一个后失衡超过 `balanceMaxSpread` 即停），并做超编再平衡。详见 [docs/MAINTENANCE.md](docs/MAINTENANCE.md)；可用 D1 flag `auto_balance='0'` 关闭。
- 与满人无关：cron 每分钟检查一次，距上次成功播报满 `truckNoticeIntervalMinutes`（默认 10）分钟就全服广播一次卡车规则 `truckNotice`（`notice.ts`）。**用 D1 条件更新原子抢锁**（`db.claimFlag`）：cron 不会等上一轮跑完，满人时一轮几十秒会重叠，抢锁后同一 10 分钟窗口只会播一遍。可用 D1 flag `truck_notice='0'` 关闭。
- 与满人无关（硬规则）：击杀事件 `cause` 命中 `config.ts` 的 `mineBanKeywords`（默认 `atmine`，即线上的 `ID.Item.ATMine`，**仅 ATMine，不含 IED/C4**）→ 立即**永久封禁击杀者（埋雷者）**，理由 `禁止放地雷`，全服公告「xxx因放置地雷被封禁」。**不受满人限制，非满人也执行**；同一玩家只处理一次（`actions.action='mineban'` 去重）；自杀/自雷跳过。见 `service.ts` `enforceMineBan`。
- 与满人无关（硬规则）：每轮 cron 用 Steam `GetPlayerSummaries` 查在线玩家的账户区域 `loccountrycode`（带缓存），**黑名单模式** —— 区域在 `regionBlockedCodes`（=`TH/KH/IN/MM/PH/ID`，泰国/柬埔寨/印度/缅甸/菲律宾/印尼）里 → **永久封禁**，理由 `检测到steam账户风险 为了局内其他玩家体验已自动踢出`（自动补「申诉请加群」），并置 `players.region_allow=0`；**其它国家一律放过**（含中国大陆/港澳台/日韩/欧美）。封禁默认静默，每封禁 4 个才全服公告一次 `xxx因steam账户风险已被自动踢出, 申诉请加Q群`（只带一个人名，中间被封的名字忽略不发）。**没挂区域信息不处理**（保持默认 `region_allow=1`）；`config.ts` 的 `regionWhitelist` 可豁免指定 steamid。见 `region.ts`；可用 D1 flag `region_check='0'` 关闭。
- 与满人无关（福利）：**暖服奖励** —— cron 每分钟检查，**北京时间 10:00~22:59（23:00 整点停）**且**上一轮人数 < 20、这一轮 >= 20**（服务器从冷到暖满跨越阈值的那一刻）时：①给当前在线**所有玩家**叠加 2 天 reserved slot（免排卡，每人每天一次，人数抖动再次跨越只补发给没拿到的人）；②全服公告**当前在线的每人各播一条** `xx 恭喜获得暖服免排２日卡`（一人一条，名字一个不落）；③**每天抽奖一次**：从当前在线玩家（排除服主 `reservedDrawExclude`）随机 1 人，公告 `恭喜xxx中奖暖服礼品：加速器周卡，加群领奖哦～（可换免排周卡）`。因 Nightwatch 预留位接口是**覆盖**语义，先读现有剩余到期时间再写 `剩余 + 2 天`（剩 9 天 → 写入 11 天，不会缩成 2 天）；**已是永久预留的人跳过**。见 `reserved.ts`；可用 D1 flag `reserved_grant='0'` 关闭。
- 与满人无关（提示）：**暖服期（人数 ≤ 20）玩家 picked 选队时，悄悄话给一次** `暖服挂机时如果在商人购买页面就不会被踢出哦～　暖服会自动赠送免排卡哦～`，**每人每天一次**（flag `warmup_tip_sent` 记当天已发名单，跨天自动重置）；不发全服播报、不影响规则私聊的冷却与单轮上限；VIP 不发；可用 D1 flag `warmup_tip='0'` 关闭。见 `join.ts`。

## 判定规则

| 规则 id | 条件 | 扣分 |
| --- | --- | --- |
| `frequent_rename` | 30 分钟窗口内改名 ≥ 3 次 | 100 |
| `vac_history` | Steam 有 VAC 历史（`NumberOfVACBans > 0`） | 50 |
| `too_far_kill` | 有过远击杀（`contextTags` 命中 `TooFar` / `LongShot`） | 50 |
| `kd_hs_severe` | 击杀 ≥ 10 且 K/D ≥ 10 且爆头率 ≥ 56%（**重度疑似作弊**） | 100 |
| `kd_hs_suspect` | 击杀 ≥ 15 且 K/D ≥ 12 且爆头率 ≥ 20%（**轻度疑似作弊**） | 50 |
| `kd_hs_extreme` | 击杀 ≥ 22 且 K/D ≥ 10 且爆头率 ≥ 20%（**刷杀组合**，扣满 100 直接封） | 100 |
| `headshot_rate_high` | 爆头率 ≥ 60% **且击杀 ≥ 15** | 100 |
| `kd_high` | 击杀 ≥ 20 且 K/D > 7 **且爆头率 ≥ 40%** | 100 |
| `kills_high` | 击杀 > 25 **且爆头率 > 45%** **且 K/D ≥ 3.5** | 100 |

- 求值语义见 `config.ts` 的 `ruleSemantics`（`all` 累加 / `short-circuit` 短路）。
- 每条规则**每局只扣一次**（`fired_rules` 去重），换局时随 karma 一起重置。
- 阈值/扣分/关键字都在 `config.ts` 与 `rules.ts`，直接改数字即可。
- **高手白名单**：`config.ts` 的 `whitelist` 里的 steamId **规则照常判定**，只是初始/每局重置的业力是 `whitelistKarma`（150，普通玩家 100），多 50 分缓冲。
- ⚠️ `K/D` 在 0 死亡时按 `= 击杀数` 计算（见 `db.ts`），所以「高击杀 0 死亡」很容易同时触发多条规则。

## 密钥（`wrangler secret put`，不进 git）

| 名称 | 作用 |
| --- | --- |
| `FORWARD_TOKEN` | 转发鉴权（Nightwatch 的 `Bearer` token，**必设**） |
| `STEAM_API_KEY` | Steam VAC 查询（不配则跳过 VAC 检测） |
| `ADMIN_TOKEN` | 后台查询接口鉴权（不配则查询接口开放） |
| `NIGHTWATCH_USERNAME` | Nightwatch 工作台用户名（登录拿 JWT，**实际封禁/满人判断必设**） |
| `NIGHTWATCH_PASSWORD` | Nightwatch 工作台密码（**实际封禁/满人判断必设**） |

## 部署

推送 `main` 即自动部署：`.github/workflows/deploy.yml` 会执行 **装依赖 → 类型检查 → `wrangler deploy`**（密钥走 GitHub Secrets，不入库）。

```bash
npx tsc --noEmit   # 本地类型检查
git add -A && git commit -m "..." && git push
```

D1 表结构变更**不会**由 CI 执行，需手动 `npm run db:init` 或 `ALTER TABLE`。
详见 [docs/MAINTENANCE.md §5](docs/MAINTENANCE.md)。

## 常用命令

```bash
npm install
npm run typecheck    # 类型检查
npm run dev          # 本地开发
npm run deploy       # 部署 Worker
npm run db:init      # 初始化表（幂等，不清数据）
npm run db:reset     # 清空并重建（⚠️ 会丢数据，仅首次/紧急用；日常改表用 ALTER）
```

## 待办

- [x] hub 端补上「过远击杀」标签后，`too_far_kill` 规则才生效（关键字 `TooFar` / `LongShot` 见 `config.ts`）
- [x] 配 `STEAM_API_KEY`（VAC）
- [ ] 用 `eventId` 去重，防 Nightwatch 重发导致重复扣分
- [ ] 改名检测接入定时轮询（目前只在击杀事件里比对名字）
- [ ] 上线前去掉 `index.ts` 500 响应返回的 stack
