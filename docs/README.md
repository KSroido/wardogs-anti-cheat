# 文档索引

本项目有**四个独立的 Cloudflare Worker**，文档按「哪个 Worker」和「共用的东西」分文件夹。

```
AGENTS.md                ← 🤖 多 agent / 多人协作硬规则（开工前必读）
docs/
  README.md               ← 你在这里：总览 + 索引
  hook/README.md          ← 【Worker 1】转发 Worker：接收 Nightwatch 击杀事件
  cron/README.md          ← 【Worker 2】定时 Worker：每分钟轮询任务
  friends/README.md       ← 【Worker 3】后台工具 Worker：/friends 好友排查 + /dashboard 面板 + /cash 赚钱榜
  switch/README.md        ← 【Worker 4】换边守卫 Worker：检测换边并换回
  shared/
    CONFIG.md             ← config.ts 全量配置表（改阈值/文案/名单看这里）
    RULES.md              ← 判定规则系统（业力模型、新增规则）
    MECHANISMS.md         ← 关键机制（满人开关/去重/抢锁/禁止武器/区域/暖服/平衡/播报）
    DEPLOY.md             ← 发布流程 / 本地部署脚本 / 密钥 / D1 迁移 / 回滚
    OPERATIONS.md         ← 日常运维：查数据、开关功能、排错
    DATA_FORMAT.md        ← Nightwatch 转发过来的数据格式与字段映射
    NIGHTWATCH_API.md     ← Nightwatch 工作台 API（封禁/公告/玩家/日志）
```

## 四个 Worker 一览

| Worker | 入口 / 配置 | 文档 | 部署命令 |
| --- | --- | --- | --- |
| `wardogs-anticheat`（hook） | `src/hook/index.ts` / `wrangler.jsonc` | [hook/README.md](hook/README.md) | `npm run deploy` |
| `wardogs-anticheat-cron`（cron） | `src/cron/cron.ts` / `wrangler.cron.jsonc` | [cron/README.md](cron/README.md) | `npm run deploy:cron` |
| `wardogs-anticheat-friends`（friends） | `src/friends/index.ts` / `wrangler.friends.jsonc` | [friends/README.md](friends/README.md) | `npm run deploy:friends` |
| `wardogs-anticheat-switch`（switch） | `src/switch/index.ts` / `wrangler.switch.jsonc` | [switch/README.md](switch/README.md) | `npm run deploy:switch` |

- **hook**：Nightwatch 主动 POST 击杀事件进来 → 落库 → 判定业力 → 封禁/公告。**来一条立刻处理，绝不能丢**。
- **cron**：Cloudflare 每分钟触发一次 → 改名检测 / 进服私聊 / 赞助商广播 / 自动平衡 / Steam 风险检查 / 暖服奖励 / 卡车播报 / 饭点提醒。**耗时、子请求多**。
- **friends**：`GET /friends`（好友排查）、`GET /dashboard`（后台面板）、`GET /cash`（对局赚钱榜，JSON 在 `/cash/api`）
  → Route `wardogs.ksroido.art/friends*` + `/dashboard*` + `/cash*`。**慢查询、子请求多**，所以也和 hook 分开。
- **switch**：每分钟检测玩家自己换边 → 自动换回 + 私聊「禁止换边」。职责单一，独立跑不被主 cron 拖慢。
- 四者**共用**同一套业务模块（`config/db/rcon/rules/...`）和**同一个 D1 库**。
- 日常开发改动几乎都会**同时影响多个 Worker**，CI 会全部部署。

> 拆分理由与踩坑：见 [cron/README.md](cron/README.md) 的「为什么拆成两个」。

## 整体架构

```
游戏服务器 ──POST 事件──▶ Nightwatch（面板）
                              │
                              │ Forward：POST 击杀到我们的地址
                              │ Authorization: Bearer <FORWARD_TOKEN>
                              ▼
        ┌─────────────────────────── Cloudflare Worker (hook)
        │  wardogs.ksroido.art      ①归一化字段 → D1
        │  wardogs-anticheat        ②聚合统计 + 判定规则 → 扣业力 → karma_events
        │                           ③业力 <= 0 → actions 队列 + 封禁 + 全服公告
        └───────────────────────────────────────────────┐
                                                        │ 共用同一个 D1
        ┌───────────────────────────────────────────────┐
        │  wardogs-anticheat-cron     每分钟：状态/改名/进服/平衡/区域/暖服/播报
        │  cron `*/1 * * * *`        （无公开路由，只跑 scheduled 事件）
        ├───────────────────────────────────────────────┤
        │  wardogs-anticheat-switch   每分钟：玩家自己换边 → 换回 + 私聊
        │  cron `*/1 * * * *`        （无公开路由）
        └───────────────────────────────────────────────┘
```

## 我想改 X → 看哪篇

| 我想改… | 文档 / 文件 |
| --- | --- |
| 判定阈值、扣分数值 | [shared/CONFIG.md](shared/CONFIG.md) → `src/shared/config.ts` |
| 加一条判定规则 | [shared/RULES.md](shared/RULES.md) → `src/hook/rules.ts` |
| 某功能的行为细节（为什么/怎么防重复） | [shared/MECHANISMS.md](shared/MECHANISMS.md) |
| 欢迎名单 / VIP / 进服私聊文案 | [shared/CONFIG.md](shared/CONFIG.md) → `src/shared/config.ts` |
| 发版、部署、看 CI、改密钥、改表 | [shared/DEPLOY.md](shared/DEPLOY.md) |
| 查某个玩家、查业力、临时开关某功能、排错 | [shared/OPERATIONS.md](shared/OPERATIONS.md) |
| Nightwatch 转发的字段含义 / D1 列名 | [shared/DATA_FORMAT.md](shared/DATA_FORMAT.md) |
| 封禁/公告/换队/预留位怎么调 NW 接口 | [shared/NIGHTWATCH_API.md](shared/NIGHTWATCH_API.md) |
| hook Worker 的路由 / 鉴权 / 排错 | [hook/README.md](hook/README.md) |
| cron Worker 的任务顺序 / 心跳自检 / 排错 | [cron/README.md](cron/README.md) |

## ⚠️ 动手前的铁律

**任何代码 / `config.ts` 阈值 / 文档改动，都要走完：**

```
npm run preflight  →  git commit（明确列文件路径）  →  git pull --rebase --autostash  →  git push
```

> 🤖 **多 agent 并行维护的硬规则见 [AGENTS.md](../AGENTS.md)**：开工前 `git status` 必须干净、
> 禁 `git add -A`、新迁移编号 = 最大编号 + 1、并行开发开 worktree。

**GitHub Actions 已禁用**（2026-10-18），`git push` 只推代码。部署在本地跑
`node D:\wardogs-ops\wardogs-ops.mjs deploy`（等价于原来的 CI：preflight → 迁移 → 四个 Worker → 密钥 → 验证）。
**不允许只改本地不推 GitHub**（推了还要记得部署）。完整清单见 [shared/DEPLOY.md](shared/DEPLOY.md)。