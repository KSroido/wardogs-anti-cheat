-- 2026-10-22  预留位「每日全量快照」（谁 + 到期时间）落库
--
-- 为什么要存：2026-10-22 有人误删了 NW / 游戏后端里的预留位数据，我们想从 D1 恢复时发现
-- **到期时间从来没落库** —— `refreshReservedValid()` 每分钟都会 GET /reserved-slots、
-- 也解析了 `expiresAtUtc`，但只把「还有效的 steamId」写进 `flags.reserved_valid`，
-- 时长算完就丢了（`dailyReservedSlots()` 发卡前读时长也是用完就丢）。
-- 于是只能救回名单，救不回「还剩几天」。
--
-- 这个表就是那句「读一次、存一天」：每天（UTC 日界后第一次成功抓取）把 NW 返回的整份
-- 预留位列表落下来，一行 = 一天里的一个人。
--
--   snapshot_day   抓取成功的 UTC 日期 `YYYY-MM-DD`（一天一批，重复抓同一天按主键覆盖 → 幂等）
--   steam_id       SteamID64
--   name           抓取时的玩家名（NW 返回的 name，可能为空）
--   reason         NW 里这条预留位的原因文本（如「暖服免排卡」/「赞助」）
--   expires_at_utc 到期时间（UTC ISO）；NULL = **永久**预留
--   fetched_at     抓取时刻（UTC ISO，含毫秒，用于区分同一天里补抓的那次）
--
-- 保留期见 `CONFIG.reservedSnapshotRetentionDays`（cron 每天清一次更早的 snapshot_day）。
CREATE TABLE IF NOT EXISTS reserved_slot_snapshot (
  snapshot_day  TEXT NOT NULL,
  steam_id      TEXT NOT NULL,
  name          TEXT,
  reason        TEXT,
  expires_at_utc TEXT,
  fetched_at    TEXT NOT NULL,
  PRIMARY KEY (snapshot_day, steam_id)
);
-- 按人反查「历史上什么时候持有／到期时间怎么变」
CREATE INDEX IF NOT EXISTS idx_reserved_slot_snapshot_steam ON reserved_slot_snapshot(steam_id);
