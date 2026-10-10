# TODO

> 旧版的 VPS 时代规划文档已作废（现在是 Cloudflare Worker + D1）。当前架构与文档入口见
> [`README.md`](README.md) 和 [`docs/README.md`](docs/README.md)。

## 已完成（2026-10）

- [x] Cloudflare Worker + D1 上线，绑定 `wardogs.ksroido.art`
- [x] TypeScript 业力(karma)系统：初始 100，只减不增，每局按 `matchId` 重置，每条规则每局只扣一次
- [x] 真实数据打通：`POST /api/ingest/events` + `Authorization: Bearer FORWARD_TOKEN`
- [x] 字段映射定稿（`contextTags` → 爆头/自杀/过远；`cause` → `kill_class` 分类）
- [x] 满人开关 gating（人数 ≥ 90 才判定）
- [x] 每分钟 cron：满人判定 + 改名检测 + 进服私聊 + 赞助商广播
- [x] 自动平衡（`[clan tag]` 归队 + 超编再平衡）
- [x] 禁止武器硬规则（名单存 D1 `settings.bannedWeapons`，面板可改；命中即踢出，不受满人限制）
- [x] Steam 账户区域限制（黑名单永ban + 节流公告）
- [x] 暖服奖励（人数跨越 20 → 全员叠加 2 天免排卡 + 每人各播一条公告 + 每日抽奖）
- [x] 暖服提示（picked 时悄悄话，每人每天一次）
- [x] 卡车规则定时播报（每 15 分钟）
- [x] **拆分双 Worker**：hook（转发）/ cron（每分钟定时），共用 D1
- [x] **修进服私聊重复**：根因是 `joinEventKinds` 含 `switch`，一次加载产生 team+switch 两条事件 → 改为只用 `team`
- [x] **修卡车播报重复**：cron 不会等上一轮跑完 → 改用 D1 条件更新原子抢锁（`db.claimFlag` / `db.initFlag`）
- [x] **VAC 规则改为按条扣分**：`(NumberOfVACBans + NumberOfGameBans) × 50`（4 游戏封禁 + 1 VAC = -250）
- [x] **D1 迁移机制**：`migrations/` + `wrangler d1 migrations apply`，CI 部署前自动执行
- [x] **文档按 Worker / 共用分文件夹**：`docs/hook/`、`docs/cron/`、`docs/shared/`
- [x] **GitHub Actions 完善**：类型检查 gate → D1 迁移 → 双 Worker 部署 → cron 密钥同步 → 部署后验证

## 待办

### 竞态一致性（和卡车播报同类问题）

定时任务「读 flag → 判断 → 播 → 写 flag」如果没有互斥，cron 重叠时就会重复触发。
`notice.ts` 已修，下列三处还是同样的模式：

- [ ] `welcome.ts` 的 `current_match`（`maybeResetMatch` → 新局欢迎播报）
- [ ] `join.ts` 的 `join_cursor`（进服事件游标推进）
- [ ] `reserved.ts` 的 `reserved_prev_count`（暖服奖励的「跨越 20 人」判定）

→ 都改成 `db.claimFlag`（`UPDATE ... WHERE key=? AND value=?`，靠 `meta.changes > 0` 判定抢到）。

### 架构决策待定

- [ ] **第三个 Worker**：用户希望「广播类定时任务」与「玩家监测」彻底分开（总共三个 Worker）。
      待确认拆分范围：
      - 方案 A：新 Worker **只接定时类广播**（进服私聊 / 赞助商欢迎 / 卡车播报 / 暖服公告 / 封禁公告）
      - 方案 B：所有全服广播改走 D1 队列，由一个轻量 Worker 消费
      - 两者都需要所有「按时间/次数触发」的任务有原子抢锁（见上一节）

### 反作弊效果

- [ ] 用真实数据校准各规则阈值（改前先跑模拟命中人数，见 `docs/shared/OPERATIONS.md`）
- [ ] 用 `eventId` 去重，防 Nightwatch 重发导致重复扣分
- [ ] 区域封禁的 23 名受害者是否解封（加 `steamWhitelist` 现会**自动回溯解封**；不在白名单里的仍需手动 `DELETE /bans/{steamId}`）
- [ ] `.env` 里补写 `STEAM_API_KEY`（当前可能缺，只影响本地开发）

### QQ 机器人（独立仓库 `KSroido/wardogs-qqbot`）

- [ ] `/dashboard` 里加一块「QQ 绑定」：显示 `qq_bindings`（openid ↔ steamId）并支持手动删除（帮人解绑）。绑定表在本仓库的同一个 D1 里。
- [ ] 可选：把「绑定过的 QQ」也计入换边豁免（目前换边由 QQ 机器人直接调 NW 改阵营，和 in-game 换边守卫互不影响）。

### 已知局限

- [ ] `loccountrycode` 是玩家**自填**的可选字段 → 留空即可绕过区域限制。是否需要更强的区域判定？
- [ ] 「过远击杀」只认 `contextTags` 的 `TooFar`/`LongShot`。若 Nightwatch 一直不打这个标签，
      考虑改用 `distance` 数值 + 排除载具类（`kill_class`）判定
- [ ] hook Worker 的 500 响应仍返回 `stack`，上线前应去掉
- [ ] `vac_history` 的扣分**每局重置后都会重新触发**（不像 `fired_rules` 那样跨局只扣一次）——
      当前是设计如此，但如果 Steam 封禁记录长期不变，是否要改成跨局只扣一次？

## 历史遗留（已不适用）

- [x] ~~VPS + systemd/pm2 常驻服务~~ → 已被 Cloudflare Worker 替代
- [x] ~~本地 SQLite~~ → 已被 D1 替代