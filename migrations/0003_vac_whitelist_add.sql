-- 2026-10-08  vacWhitelist 追加 76561198164435869
--
-- 说明：白名单已迁到 D1 `settings` 表。在配好 ADMIN_TOKEN、开始用 /dashboard 之前，
--       临时用这条迁移做一次数据追加（当前值硬编码，仅此一次）。
UPDATE settings
SET value = '["76561198344154559","76561198149304395","76561198164435869"]',
    updated_at = datetime('now')
WHERE key = 'vacWhitelist';
