-- 2026-10-19  预留位自动调整的「每分钟观测」历史
--
-- 为什么要存：判断「今天给的预留位是多了还是少了」只能从**在线人数 A** 与**预留位占用**的关系看，
-- 而这些量过去没有落库（只留了最后一次快照 flags.reserved_auto_last），没法回看全天曲线、也没法调阈值。
--
-- 一行 = 一次评估（cron 每 X 分钟真的去算一次时写一行；X 现在通常 = 1 分钟）：
--   minute   评估时刻（UTC ISO，截到整分，作主键 → 同一分钟重跑幂等）
--   online   在线人数 A
--   reserved 当前 maxReservedSlots（R）
--   used     在线且持有有效预留位的人数（U，"今天真正来用预留位的"）
--   idle     空着的预留位 W = max(0, R - U)
--   want     本轮目标 W（面板「目标空闲预留位」+ 人太多时的额外额度）
--   delta    本轮动作（-1 / 0 / +1）
--   reason   为什么这么判（中文，面板直接显示）
--
-- 只保留最近若干天（cron 自己清理，见 reserved-auto.ts）。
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
