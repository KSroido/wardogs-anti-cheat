-- 2026-10-10  禁止武器名单：从 config.ts 的 mineBanKeywords 迁到 D1 `settings` 表
--
-- 背景：原来「地雷硬规则」的关键字写死在 config.ts（只匹配 atmine），每加一把武器都要发版。
--       现在改成运行期 D1 名单 `settings.bannedWeapons`，后台面板（/dashboard）最下面的输入框直接改，
--       约 1 分钟对在跑的 hook 生效。
--
-- 首次迁移按当前 config 默认值播种一次（ON CONFLICT DO NOTHING：之后面板改过就不会被覆盖）。
--   atmine = ATMine 反坦克地雷（ID.Item.ATMine）
--   sr_04  = AMR 50 狙击枪（Id.Item.SR_04）
--   mmgl   = MGL-40 榴弹发射器（Id.Item.MMGL）
-- 匹配规则：cause 子串、忽略大小写；载具类名（vehicle.* / id.vehicle.*）不算。
-- 名单为空时运行期会回退到 config.ts 的 mineBanKeywords（不是「一个都不禁」）。
INSERT INTO settings (key, value) VALUES
  ('bannedWeapons', '["atmine","sr_04","mmgl"]')
ON CONFLICT(key) DO NOTHING;
