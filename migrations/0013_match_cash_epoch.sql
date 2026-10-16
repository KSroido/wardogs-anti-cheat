-- 2026-10-16  match_cash 加 epoch：同一个 matchId 下的多局不能再并成一张榜
--
-- Bug：Season 2 **同一张图的多局共用 matchId**，而 `match_cash` 主键只有 `(match_id, steam_id)` ——
--   第 1 局的钱不会清，逐人榜显示的是「这个 matchId 下**所有局**的最大值」。实测：
--   matchId ca1cf54b 的榜榜首 200,464，而当前那一局（epoch=3）实际最高是 0。
--   同样的假山也出现在曲线上（已由 0011 的 match_cash_series.epoch 修掉）。
--
-- 修法：主键改成 `(match_id, epoch, steam_id)`，换局（`match_epoch` +1）后就是新的一行，
--   榜单/曲线/时间段统计三者的「哪一局」口径终于一致。
-- 旧数据无从补 epoch，统一记 0（回看历史时它们会显示成一局，这是已知限制）。
CREATE TABLE IF NOT EXISTS match_cash_v2 (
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
INSERT INTO match_cash_v2 (match_id, epoch, steam_id, name, faction, map, cash, samples, first_seen, last_seen, updated_at)
  SELECT match_id, 0, steam_id, name, faction, map, cash, samples, first_seen, last_seen, updated_at
  FROM match_cash;
DROP TABLE match_cash;
ALTER TABLE match_cash_v2 RENAME TO match_cash;
CREATE INDEX IF NOT EXISTS idx_match_cash_match ON match_cash(match_id, epoch, cash DESC);
CREATE INDEX IF NOT EXISTS idx_match_cash_last  ON match_cash(last_seen);
