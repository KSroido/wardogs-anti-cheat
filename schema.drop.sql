-- ⚠️⚠️⚠️ 禁止对线上库执行本文件（npm run db:reset 已改为直接拒绝）。
-- 这会清空全部真实数据（业力/击杀/封禁记录/赚钱统计）。表结构变更一律走 migrations/（AGENTS.md §3）。
-- 保留本文件仅作 schema.drop 的历史参考。
DROP TABLE IF EXISTS raw_events;
DROP TABLE IF EXISTS kills;
DROP TABLE IF EXISTS players;
DROP TABLE IF EXISTS player_stats;
DROP TABLE IF EXISTS name_changes;
DROP TABLE IF EXISTS karma_events;
DROP TABLE IF EXISTS actions;
DROP TABLE IF EXISTS detections;
