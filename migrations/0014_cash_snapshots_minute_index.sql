-- 2026-10-16  cash_snapshots 加 `minute` 范围索引
--
-- 为什么需要：`/cash` 的「时间段赚钱统计」按 `minute >= ? AND minute <= ?` 取一个时间窗口，
-- 但表上只有 `(match_id, epoch, minute)` 和 `(steam_id, minute)` 两个索引 —— 单查 `minute` 的
-- 范围条件用不上它们，会退化成全表扫描。表每天都在长（约 100 行/分钟），必须补上这个索引。
CREATE INDEX IF NOT EXISTS idx_cash_snap_minute ON cash_snapshots(minute);
