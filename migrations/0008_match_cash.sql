-- 2026-10-15  对局赚钱统计：match_cash（每局每人「本局入账」的最大值）
--
-- 数据来源：Nightwatch `/api/servers/{id}/players` 的 `cash` 字段 = **本局赚到的钱**
--   （局内入账，不是玩家存款/余额），局内单调递增、换局归零。
-- cron 每分钟采样一次（`cash_track` 开关，默认开），按 `(match_id, steam_id)` 取 MAX：
--   - 幂等，不怕乱序/重放；
--   - 换局瞬间新局的低值样本就算被误算进上一局，也改不了上一局的 max（不会虚高）；
--   - **中途退出的人不会丢** —— 增量 upsert，人走后最后一份样本仍在库里，照常参与排名。
--
-- `samples` = 被采样到的次数（人离场后不再增长，用来标注「提前退出」）。
-- `match_id` = Nightwatch 的 matchId（hook 收到击杀转发时写入 `flags.current_match`），
--   所以可以直接和 `kills.match_id` 对上、按 matchId 筛对局。
CREATE TABLE IF NOT EXISTS match_cash (
  match_id   TEXT NOT NULL,
  steam_id   TEXT NOT NULL,
  name       TEXT,
  faction    TEXT,
  map        TEXT,
  cash       INTEGER NOT NULL DEFAULT 0,
  samples    INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT,
  last_seen  TEXT,
  updated_at TEXT,
  PRIMARY KEY (match_id, steam_id)
);
CREATE INDEX IF NOT EXISTS idx_match_cash_match ON match_cash(match_id, cash DESC);
CREATE INDEX IF NOT EXISTS idx_match_cash_last  ON match_cash(last_seen);
