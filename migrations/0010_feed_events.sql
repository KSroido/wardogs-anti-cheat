-- Season 2 kill feed 改造：
-- 1) feed 新增 player_joined / player_left 实时事件 → hook 落到本表，cron 消费（替代 /server-log 轮询）。
--    event_id 是 feed 的事件 UUID，Nightwatch 重发同一 POST 时靠 UNIQUE 去重。
-- 2) killed 事件新增 distance（厘米）→ 落库成米，供「过远击杀」判定与阈值校准。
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

ALTER TABLE kills ADD COLUMN distance_m REAL;
