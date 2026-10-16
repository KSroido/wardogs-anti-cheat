-- 2026-10-16  逐人每分钟现金快照：cash_snapshots
--
-- 用途：`/cash` 的「时间段赚钱统计」。选一段 [from, to]（精确到分钟），对时段内每一局算
--   「时段末的 cash − 时段初的 cash」，多局加和 → 每个玩家在该时段的总赚钱数。
--   这需要每个玩家**每一分钟的 cash 值**（不是每局最大值）——`match_cash` 只存 max，不够用。
--
-- 写入：cron 每分钟一次（和 `match_cash` 同一份 /players 数据，不加 NW 请求）。
--   同一 (match_id, epoch, minute, steam_id) 重复写即覆盖（幂等，和 match_cash_series 同思路）。
-- 体量：100 人 × 每分钟 1 行 ≈ 6000 行/小时/服。留 30 天自动清理（cron 每小时删一次过期行）。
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
