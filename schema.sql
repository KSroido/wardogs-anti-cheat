-- Wardogs anti-cheat (D1 = SQLite)
-- 业力(karma)系统：玩家初始 100 业力，命中规则扣分，扣到 0 就进踢出队列。
-- 字段尽量预留，真实数据格式拿到后再删减。

-- 1) 原始请求捕获（学习格式用，稳定后可关掉）
CREATE TABLE IF NOT EXISTS raw_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL DEFAULT (datetime('now')),
  method  TEXT,
  path    TEXT,
  headers TEXT,
  body    TEXT,
  parsed  TEXT
);

-- 2) 归一化击杀记录
CREATE TABLE IF NOT EXISTS kills (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  at              TEXT NOT NULL,
  match_id        TEXT,
  match_seconds   INTEGER,
  server_id       TEXT,
  server_name     TEXT,
  map             TEXT,
  killer          TEXT,
  killer_steam_id TEXT,
  killer_faction  TEXT,
  victim          TEXT,
  victim_steam_id TEXT,
  victim_faction  TEXT,
  weapon          TEXT,
  cause           TEXT,
  kill_class      TEXT,
  too_far         INTEGER DEFAULT 0,  -- 遗留列（过远击杀规则已于 2026-10-23 删除，不再写入）
  headshot        INTEGER DEFAULT 0,
  hit_part        TEXT,
  suicide         INTEGER DEFAULT 0,
  note            TEXT,
  raw             TEXT,
  distance_m      REAL
);
CREATE INDEX IF NOT EXISTS idx_kills_killer ON kills(killer_steam_id, at);
CREATE INDEX IF NOT EXISTS idx_kills_victim ON kills(victim_steam_id, at);
CREATE INDEX IF NOT EXISTS idx_kills_match  ON kills(match_id);

-- 3) 玩家主表（含业力 + Steam VAC 信息）
CREATE TABLE IF NOT EXISTS players (
  steam_id           TEXT PRIMARY KEY,
  name               TEXT,
  faction            TEXT,
  karma              REAL NOT NULL DEFAULT 100,
  fired_rules        TEXT DEFAULT '',
  rename_deducted    INTEGER DEFAULT 0,
  vac_banned         INTEGER DEFAULT 0,
  vac_ban_count      INTEGER DEFAULT 0,
  -- Steam「游戏封禁」数（NumberOfGameBans，如 CS Overwatch），与 VAC 封禁分开统计；展示用（VAC 检查在 cron region.ts）
  game_ban_count     INTEGER DEFAULT 0,
  days_since_last_ban INTEGER,
  community_banned   INTEGER DEFAULT 0,
  region_allow       INTEGER NOT NULL DEFAULT 1,
  vac_checked_at     TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4) 玩家聚合统计
CREATE TABLE IF NOT EXISTS player_stats (
  steam_id          TEXT PRIMARY KEY,
  kills             INTEGER NOT NULL DEFAULT 0,
  deaths            INTEGER NOT NULL DEFAULT 0,
  headshots         INTEGER NOT NULL DEFAULT 0,
  headshot_percent  REAL    NOT NULL DEFAULT 0,
  kill_death_ratio  REAL    NOT NULL DEFAULT 0,
  too_far_kills     INTEGER NOT NULL DEFAULT 0,  -- 遗留列（过远击杀规则已于 2026-10-23 删除，不再写入）
  -- 本局「超远距离击杀」次数（只算 AK74M / M4 / WEPN_029 三把枪，见 config.longShot*）
  long180_kills     INTEGER NOT NULL DEFAULT 0,
  long150_kills     INTEGER NOT NULL DEFAULT 0,
  last_kill_at      TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5) 改名记录（同 steamid 频繁改名检测）
CREATE TABLE IF NOT EXISTS name_changes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  steam_id      TEXT,
  name          TEXT,
  previous_name TEXT,
  match_id      TEXT,
  at            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_name_changes ON name_changes(steam_id, at);

-- 6) 业力扣分审计
CREATE TABLE IF NOT EXISTS karma_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  steam_id   TEXT,
  name       TEXT,
  rule_id    TEXT,
  rule_label TEXT,
  amount     REAL,
  reason     TEXT
);
CREATE INDEX IF NOT EXISTS idx_karma_events ON karma_events(steam_id, at);

-- 7) 踢出/封禁动作队列
CREATE TABLE IF NOT EXISTS actions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL DEFAULT (datetime('now')),
  steam_id    TEXT,
  name        TEXT,
  action      TEXT NOT NULL DEFAULT 'kick',
  reason      TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  executed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status);

-- 8) 运行时标记（如 server_full 满人开关）
CREATE TABLE IF NOT EXISTS flags (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 8.5) 运行期设置（白名单等，后台面板 /dashboard 可改）
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 9) Worker 运行时错误日志（诊断用）
CREATE TABLE IF NOT EXISTS worker_errors (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL DEFAULT (datetime('now')),
  source  TEXT,
  message TEXT
);

-- 10) 对局赚钱统计（`/cash` 逐人榜）：每局每人「本局入账」的最大值
--     `cash` = Nightwatch /players 的 cash 字段 = 本局赚到的钱（不是存款），局内递增、换局归零。
--     cron 每分钟采样 upsert（取 MAX，幂等）；中途退出的人最后一份样本仍保留。
--     主键带 `epoch`：Season 2 同图多局共用 matchId，「哪一局」= (match_id, epoch)，
--     否则同一个 matchId 下多局的榜会并成一张（历史 bug，见 migrations/0013）。
CREATE TABLE IF NOT EXISTS match_cash (
  match_id   TEXT NOT NULL,
  epoch      INTEGER NOT NULL DEFAULT 0,
  steam_id   TEXT NOT NULL,
  name       TEXT,
  faction    TEXT,
  map        TEXT,
  cash       INTEGER NOT NULL DEFAULT 0,
  samples    INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT,
  last_seen  TEXT,
  updated_at TEXT,
  PRIMARY KEY (match_id, epoch, steam_id)
);
CREATE INDEX IF NOT EXISTS idx_match_cash_match ON match_cash(match_id, epoch, cash DESC);
CREATE INDEX IF NOT EXISTS idx_match_cash_last  ON match_cash(last_seen);

-- 11) Kill feed 实时事件（player_joined / player_left …）：hook 落库，cron 消费（见 src/cron/feed.ts）
--     event_id 是 Nightwatch 事件 UUID，UNIQUE 防重发。
CREATE TABLE IF NOT EXISTS feed_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  type        TEXT NOT NULL,
  event_id    TEXT,
  steam_id    TEXT NOT NULL,
  player_name TEXT,
  match_id    TEXT,
  players     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_feed_events_type_id ON feed_events(type, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_feed_events_uniq ON feed_events(type, event_id);

-- 11) 对局内「阵营总金钱」时间序列（`/cash` 的 CASH THIS MATCH 图）
--     每分钟每阵营一条：这一刻**当前在场**该阵营玩家的 `cash` 之和（NW 面板同款算法）。
--     `cash` 会随进出服波动（人走了总额掉），正常现象。
--     主键带 `epoch`：Season 2 同图多局共用 matchId，「哪一局」由 (match_id, match_epoch) 唯一确定
--     （epoch 由 hook 收到 match_state PreMatch 时 +1，见 src/hook/service.ts）。
--     `minute` 是归整到整分钟的采样时间：同一分钟重写即覆盖（cron 重跑/交叠不会产生锯齿点）。
CREATE TABLE IF NOT EXISTS match_cash_series (
  match_id  TEXT NOT NULL,
  epoch     INTEGER NOT NULL DEFAULT 0,
  minute    TEXT NOT NULL,
  faction   TEXT NOT NULL,
  cash      INTEGER NOT NULL DEFAULT 0,
  players   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, epoch, minute, faction)
);

-- 12) 逐人每分钟现金快照（`/cash` 的「时间段赚钱统计」用）
--     选 [from, to] 算「时段末 cash − 时段初 cash」需要每个玩家每一分钟的值（match_cash 只存 max 不够）。
--     cron 每分钟写一次（同 (match_id, epoch, minute, steam_id) 覆盖，幂等）；约 100 行/分钟，
--     cron 每小时清理 30 天前的行（config.cashSnapshotRetentionDays）。
CREATE TABLE IF NOT EXISTS cash_snapshots (
  match_id   TEXT NOT NULL,
  epoch      INTEGER NOT NULL DEFAULT 0,
  minute     TEXT NOT NULL,
  steam_id   TEXT NOT NULL,
  name       TEXT,
  faction    TEXT,
  cash       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (match_id, epoch, minute, steam_id)
);
CREATE INDEX IF NOT EXISTS idx_cash_snap_win ON cash_snapshots(match_id, epoch, minute);
CREATE INDEX IF NOT EXISTS idx_cash_snap_player ON cash_snapshots(steam_id, minute);
-- 按 minute 取时间窗口（「时间段赚钱统计」的 WHERE minute >= ? AND minute <= ?）必须有这个索引，
-- 否则上面两个联合索引都用不上 → 全表扫描
CREATE INDEX IF NOT EXISTS idx_cash_snap_minute ON cash_snapshots(minute);

-- 14) 预留位自动调整的每分钟观测（A / U / R / W → 见 migrations/0015_reserved_auto_log.sql）
CREATE TABLE IF NOT EXISTS reserved_auto_log (
  minute   TEXT PRIMARY KEY,
  online   INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  used     INTEGER NOT NULL DEFAULT 0,
  idle     INTEGER NOT NULL DEFAULT 0,
  want     INTEGER NOT NULL DEFAULT 0,
  delta    INTEGER NOT NULL DEFAULT 0,
  reason   TEXT
);
CREATE INDEX IF NOT EXISTS idx_reserved_auto_log_minute ON reserved_auto_log(minute);

-- 15) 预留位「每日全量快照」（谁 + 到期时间 → 见 migrations/0016_reserved_slot_snapshot.sql）
--     每天 UTC 日界后第一次成功抓取写一批；expires_at_utc 为 NULL = 永久预留。
CREATE TABLE IF NOT EXISTS reserved_slot_snapshot (
  snapshot_day  TEXT NOT NULL,
  steam_id      TEXT NOT NULL,
  name          TEXT,
  reason        TEXT,
  expires_at_utc TEXT,
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (snapshot_day, steam_id)
);
CREATE INDEX IF NOT EXISTS idx_reserved_slot_snapshot_steam ON reserved_slot_snapshot(steam_id);
