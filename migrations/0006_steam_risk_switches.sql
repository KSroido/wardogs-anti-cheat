-- 2026-10-15  Steam 风险开关拆分：单个 flags.region_check → 4 个独立开关
--
-- 背景：原来是 1 个总开关 region_check（命中即封禁）。现在拆成 4 个，后台面板（/dashboard）分别开合：
--   region_country  区域黑名单（settings.steamBlockedCodes）      → 真封禁
--   region_level    Steam 等级 <= steamLevelBanMax               → 真封禁
--   region_privacy  账号私密 / 从未创建资料页                      → 真封禁
--   region_vac      VAC + 游戏封禁 合计 >= steamBanMinBans         → 踢出（默认关，要时手动开）
--
-- 播种时**保持现状**：迁移前 region_check 是 "0"（整体关着），所以 4 个先都种成 "0"（关），
-- 之后在面板里按需打开。ON CONFLICT DO NOTHING：已经手动设过的值不会被覆盖。
INSERT INTO flags (key, value, updated_at) VALUES
  ('region_country', '0', datetime('now')),
  ('region_level',   '0', datetime('now')),
  ('region_privacy', '0', datetime('now')),
  ('region_vac',     '0', datetime('now'))
ON CONFLICT(key) DO NOTHING;

-- 旧总开关已无代码读取，清掉避免混淆
DELETE FROM flags WHERE key = 'region_check';
