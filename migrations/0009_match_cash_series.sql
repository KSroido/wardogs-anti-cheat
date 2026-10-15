-- 2026-10-15  对局内「阵营总金钱」时间序列：match_cash_series
--
-- 用途：给 `/cash` 页面画 Nightwatch 面板那张 **CASH THIS MATCH** 图
--   （Total / Valkyra / Lonestar / Manticore 四条线 + 当前值与涨幅）。
--
-- 数据来源仍是 Nightwatch `/api/servers/{id}/players`（cron 每分钟本来就在调）：
--   把这一刻**当前在场**的玩家按 `faction` 分组，`SUM(cash)` 就是该阵营的总额，
--   `COUNT(*)` 是该阵营此刻的人数。**算法和 NW 面板自己一样**（他也是按阵营求和）。
--
-- 所以 `cash` 会随玩家进出服上下波动（人走了总额会掉）——这是正常的，不是 bug；
-- 想看「谁赚了多少」用 `match_cash` 的逐人最大值，看「整队一共赚了多少」用这张表。
CREATE TABLE IF NOT EXISTS match_cash_series (
  match_id TEXT NOT NULL,
  at       TEXT NOT NULL,
  faction  TEXT NOT NULL,
  cash     INTEGER NOT NULL DEFAULT 0,
  players  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, at, faction)
);
