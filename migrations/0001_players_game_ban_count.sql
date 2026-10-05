-- 2026-10-05  players: 新增 Steam「游戏封禁」计数
--
-- 背景：vac_history 规则从「只要有 VAC 就扣 50 分」改成**按条扣分** ——
--   每 1 条封禁记录扣 config.ts 的 vacBanUnitAmount（当前 50）分。
--   一条 = 1 个 VAC 封禁（Steam NumberOfVACBans）或 1 个游戏封禁（NumberOfGameBans，如 CS Overwatch）。
--   例：4 个游戏封禁 + 1 个 VAC 封禁 = 5 条 × 50 = -250。
-- 数据源：ISteamUser/GetPlayerBans（与 VAC 同一个接口的两个字段）。
--
-- 注意：SQLite 不支持 ADD COLUMN IF NOT EXISTS，靠 wrangler 的 d1_migrations 表保证只执行一次。
ALTER TABLE players ADD COLUMN game_ban_count INTEGER DEFAULT 0;