-- 2026-10-23  长距离击杀计数（AK74M / M4 / WEPN_029 一局内 ≥180m / ≥150m 的次数）
--
-- 为什么要存：反作弊要按「**一局内**该玩家打出几次超远距离击杀」判定，而不是单发。
-- 实测（1339 个「玩家×局」样本、AK/M4/WEPN_029）：
--   一局 ≥2 次 ≥156m 的样本只占 1%（P99），≥3 次 ≥138m 也只占 1%
--   → 用 ≥2 次 ≥180m、≥3 次 ≥150m 作两条 1% 误报档的规则（比 P99 更保守一点）。
--
-- 计数在 `addKill()` 里随击杀累加；`player_stats` 整表在**每次换局**时 DELETE（见 db.resetMatch），
-- 所以这两个计数天然是「本局」语义，不用额外分桶。
--
-- ⚠️ `distance_m` 的单位历史遗留：hook 的 `toMeters()` 把 feed 的厘米值除了 1000（应为 100），
--    所以库里存的是**真实米数的 1/10**。判定时用 `CONFIG.dbDistanceScale`（=10）换算成真实米数。
ALTER TABLE player_stats ADD COLUMN long180_kills INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_stats ADD COLUMN long150_kills INTEGER NOT NULL DEFAULT 0;
