# Wardogs 反作弊判别小软件 — TODO

> **2026-10-01 架构更新**：部署方案从「npm 包跑 VPS + 本地 SQLite」改为
> **Cloudflare Worker + D1(SQLite)**，Nightwatch 的 Forward 指向 `https://wardogs.ksroido.art`（CF Worker）。
> 下方 3.x 的「VPS 环境」相关项不再适用；判定引擎仍是独立模块 `src/detect.js`。
> 骨架已搭好（`package.json` / `wrangler.jsonc` / `src/` / `schema.sql`）。

## 进度（2026-10-01）
- [x] Cloudflare Worker + D1 部署上线，绑定 `wardogs.ksroido.art`
- [x] TypeScript 业力(karma)系统（初始 100，命中规则扣分，0 进踢出队列）
- [x] 真实数据打通：转发路径 `/api/ingest/events`、鉴权 `Authorization: Bearer`
- [x] 字段映射定稿（killerName/victimName/cause/distance/contextTags→headshot/suicide）
- [x] 距离改「too far 标签」判定（不存具体距离）；载具/步兵击杀分类 kill_class
- [x] 修复改名检测 bug（先记旧名再更新）
- [x] 加最小样本门槛（比率规则 ≥10 杀才评）
- [x] 维护文档：README.md + docs/DATA_FORMAT.md + docs/RCON.md
- [x] Nightwatch 工作台 API 封装（src/rcon.ts）：登录拿 JWT + 封禁/公告/状态/玩家列表
- [x] 业力归零 → 自动封禁 + 全服公告（已设 NIGHTWATCH_USERNAME/NIGHTWATCH_PASSWORD）
- [x] 封禁改为**永久封禁**（Nightwatch API 的 createBan）
- [x] 每分钟 cron：更新 server_full 满人 flag + 轮询玩家列表检测改名
- [x] 满人开关（人数>95）gating 整个检测
- [x] 修复：Worker 无法直连游戏服 IP（error 1003），改为走 Nightwatch 工作台 API
- [ ] hub 端补「过远击杀」标签后 too_far_kill 规则才生效
- [ ] 配 `STEAM_API_KEY`（VAC）
- [ ] 按真实数据校准阈值；用 eventId 去重

## 一、项目目标

借助 `nightwatch.wardogshub.net`（Wardogs 的 Nightwatch RCON 控制台）回传的击杀等记录，
写一个运行在 VPS 上的 npm 常驻服务（HTTP/守护进程），对每个玩家的击杀/统计记录做作弊判别，
结果写入本地 SQLite。

---

## 二、已确认的信息（我实地探测站点 + 前端代码得到）

### 2.1 Nightwatch 是什么
- 一个 ASP.NET (Kestrel) 的 RCON 控制台 Web 应用，游戏是 **Wardogs**（有阵营：Valkyra / Lonestar / Manticore）。
- 数据流：**游戏服务器**把事件 POST 到 Nightwatch 的 `POST /api/ingest/events` → Nightwatch 入库 → 控制台展示 / 可「Forward 转发」到外部 URL。

### 2.2 关键 API（工作台 REST，需登录后 JWT 认证）
| 接口 | 用途 |
| --- | --- |
| `GET /api/feeds/kills` | 击杀流水（分页/过滤） |
| `GET /api/feeds/kills/players` | 按玩家聚合统计（K/D、爆头率等） |
| `GET /api/feeds/kills/filters` | 过滤项元数据 |
| `GET /api/feeds` / `matches/{id}` / `events/{id}` | 事件/对局 |
| `GET /api/feeds/setup`、`POST /api/feeds/prepare` | Kill feed 配置 |

### 2.3 数据字段（从前端 `mapFeedKill` / `renderFeedStats` 推断）
**击杀记录 (kill)：**
`at` `matchSeconds` `serverId` `serverName` `map` `matchId`
`killer` `killerSteamId` `killerFaction` `victim` `victimSteamId` `victimFaction`
`weapon` `cause` `distanceM` `headshot(bool)` `hitPart` `suicide(bool)` `note` `markers[]`

**玩家统计 (player stats，注意默认是「最近 48 小时」聚合)：**
`name` `steamId` `faction` `kills` `deaths` `killDeathRatio` `headshotPercent` `headshots` `markers[]`

---

## 三、⚠️ 关键问题与待补充信息（请逐条确认/补充）

### 3.1 数据接入方式（最重要，存在矛盾，需你确认）
我实测：
- 你给的转发 token `<FORWARD_TOKEN>` **无法**访问 `GET /api/feeds/kills` 等接口（返回 401）。这些接口需要的是「登录后 24h 有效的 JWT」，不是这个 token。
- `GET /api/feed` 返回 **405**（只允许 POST/PUT），`POST/PUT /api/feed` 返回 **204 空响应**——这个端点不是用来「拉」数据的。

请确认实际接入方式，三选一（或补充说明）：
- [ ] **A. 转发/回传（推送）**：在 Nightwatch「Servers → Kill feed setup → Forward to」里，把目标填成 **你 VPS 的地址**（例如 `https://<你的VPS>/api/feed`），Nightwatch 会把每条击杀 POST 过来。→ 我们的程序是「接收端」。
- [ ] **B. 主动拉取（轮询）**：用工作台账号（用户名+密码）登录拿 JWT，再轮询 `/api/feeds/kills` 和 `/api/feeds/kills/players`。→ 需提供账号，或说明如何生成长期有效凭证。
- [ ] **C. 其他**：是否存在专门的 API Key / Token 页面？请提供截图或说明。

补充说明（如果是 A 转发）：
- [ ] Nightwatch 里填的「Forward to」完整 URL 是什么？
- [ ] 「Forward token」填的什么（是否复用 Nightwatch token）？用于我们接收端鉴权。

### 3.2 真实数据样例（请提供）
- [ ] 提供 **1 条真实的击杀记录 JSON**（转发过来的原始 body，或 `/api/feeds/kills` 返回的 item）。
- [ ] 提供 **1 条真实的玩家统计 JSON**（`/api/feeds/kills/players` 返回的 item）。
- [ ] 确认字段与我 2.3 节推断的一致，不一致的请标出（尤其是大小写：`killer` vs `Killer`）。

### 3.3 判定规则（函数调用列表）
你提到「每个玩家调用一个函数列表 0~n-1，最上面的优先触发」。请明确：
- [ ] **检查函数签名**：输入 = 单个玩家 stats 对象？还是包含该玩家历史击杀的全量数据？输出 = 布尔（命中/未命中）？分数？分级（如 normal / suspicious / cheater）？
- [ ] **触发语义**：「最上面的优先触发」是 **短路**（命中第一条即停，取该条结果），还是 **全部执行后汇总**？
- [ ] **规则来源**：硬编码在代码里，还是希望从 **JSON/配置文件动态加载**（不改代码即可调阈值）？建议后者。
- [ ] **阈值清单**：请列出你已有的每条规则（示例：`kills > 15`、`headshotPercent > 60%`），以及还想加入的指标（K/D、每分钟击杀、击杀距离、武器集中度、自杀、同一玩家短时间多杀等）。

### 3.4 常驻服务形态
- [ ] 是「被动接收 Nightwatch 转发」的 HTTP 服务，还是「主动定时轮询 API」的守护进程，还是两者都要？
- [ ] 监听端口、是否需要公网可达、接收端是否校验 Forward token 防伪造？
- [ ] 进程管理：`systemd` / `pm2` / `Docker`？

### 3.5 SQLite 存储
- [ ] 存什么：原始击杀 / 玩家聚合统计 / 检测结果（命中规则、时间、分数）/ 全部？
- [ ] 保留策略：永久 or 只保留最近 N 天？
- [ ] 表结构由我设计即可，还是你有约定？

### 3.6 运行环境（VPS）
- [ ] 操作系统与版本（如 Ubuntu 22.04）？
- [ ] Node.js 版本？
- [ ] 时区（影响按时间判定）？

### 3.7 其他
- [ ] 是否多服务器（需按 `serverId` 区分）？还是单服？
- [ ] 判定结果**只写 SQLite**，暂不需要封禁/通知/导出，确认吗？
- [ ] 敏感信息（token/密码）用环境变量 `.env` 管理，可以吗？
- [ ] 是否需要日志与失败重试（网络抖动时）？

---

## 四、技术方案草案（待上面信息确认后细化）

1. Node.js 项目（ESM，`package.json` + `type: module`）。
2. 数据接入层：A（接收转发）用 HTTP 服务（Express/Fastify）；B（拉取）用定时轮询 + 登录换 JWT。
3. SQLite（`better-sqlite3` 或 `node:sqlite`）存击杀 + 统计 + 判定结果。
4. 判定引擎：规则数组 `[rule0, rule1, ...]`，按优先级顺序对每个玩家执行，命中语义（短路/汇总）待定；规则从 JSON 配置加载。
5. 配置：`.env`（token、监听端口、DB 路径、阈值）。
6. 日志：结构化日志到 stdout + 文件。
7. 部署：systemd/pm2/Docker（待确认）+ 启动脚本。

---

## 五、任务清单（阶段化）

### 阶段 0：信息确认（阻塞项）
- [ ] 确认数据接入方式（3.1）
- [ ] 拿到真实 JSON 样例（3.2）
- [ ] 敲定判定规则接口 + 阈值清单（3.3）
- [ ] 确认常驻服务形态 / 环境 / SQLite（3.4–3.7）

### 阶段 1：项目脚手架
- [ ] 初始化 npm 项目（`package.json`、目录结构、`.gitignore`、`.env.example`）
- [ ] 选定并安装依赖（HTTP 框架、SQLite 驱动、env、日志）

### 阶段 2：数据层
- [ ] 实现数据接入（接收转发 或 拉取轮询）
- [ ] 定义数据模型 / 字段映射（兼容大小写）
- [ ] SQLite 建表 + 写入逻辑

### 阶段 3：判定引擎
- [ ] 规则接口定义（输入/输出/触发语义）
- [ ] 规则从配置加载 + 优先级执行
- [ ] 默认规则实现（kills、headshotPercent、K/D 等）

### 阶段 4：常驻服务
- [ ] HTTP 服务 / 守护进程主体
- [ ] 鉴权（如转发 token 校验）
- [ ] 配置加载 + 日志 + 错误重试

### 阶段 5：部署与联调
- [ ] VPS 部署（systemd/pm2/Docker + 启动脚本）
- [ ] 用真实数据联调、校准阈值
- [ ] 写 README（安装/运行/配置说明）

---

## 六、需要你优先回复的三件事（决定一切）
1. **接入方式**（3.1 的 A/B/C）——尤其「Forward to」填的是不是你 VPS 的地址。
2. **真实 JSON 样例**（3.2）——1 条击杀 + 1 条玩家统计。
3. **判定规则清单**（3.3）——具体指标 + 阈值 + 「优先触发」的确切含义。
