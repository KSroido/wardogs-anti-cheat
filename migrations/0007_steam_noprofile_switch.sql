-- 2026-10-15  Steam 风险「私密 / 无资料页」再拆成两个独立开关
--
--   region_privacy   账号整个私密（communityvisibilitystate = 1）        → 真封禁
--   region_noprofile 从未创建个人资料页（profilestate = 0）             → 真封禁
--
-- 按现状播种：region_noprofile 取 region_privacy 的当前值（一般 '0'），保持行为不变；
-- 取不到（理论上不会）则退回 '0'（关）。ON CONFLICT DO NOTHING：已手动设过就不覆盖。
INSERT INTO flags (key, value, updated_at) VALUES
  ('region_noprofile', COALESCE((SELECT value FROM flags WHERE key = 'region_privacy'), '0'), datetime('now'))
ON CONFLICT(key) DO NOTHING;
