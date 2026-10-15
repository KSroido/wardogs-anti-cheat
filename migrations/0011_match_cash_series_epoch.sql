-- 2026-10-16  match_cash_series 加 match_epoch：修「上一局的钱画进这一局曲线开头」的假山
--
-- Season 2 实测**同一张图的多局共用同一个 matchId**（matchId 只在换图时变），而 hook 收到
-- feed 的 match_state PreMatch 时会把 `flags.match_epoch` +1（见 src/hook/service.ts）。
-- 所以「同一局」的正确标识是 `(match_id, match_epoch)`，光有 match_id 不够 ——
-- 旧表把上一局尾声的高额采样和新一局开头的归零采样混在同一 match_id 里，
-- 曲线开头就多出一座 3.7M 的假山，然后塌到 0 再重新爬升（这就是「图明显有 bug」的原因）。
--
-- 同时把主键里的 `at` 换成 `minute`（归整到整分钟的 ISO 分钟）：cron 一分钟内重跑/两轮交叠时
-- `at`（毫秒级）不同，旧主键下同一分钟会出现 2~3 个点，曲线抖成锯齿；归整后同一分钟
-- 重写就是覆盖（幂等），天然去重。
--
-- 迁移方式：新表 + 拷贝 + 改名。旧数据不迁移 epoch（无从补），历史点保留原样供回看；
-- 页面对没有 epoch 的旧点按「时间轴上的断崖（>50% 骤降）」切开分段渲染。
CREATE TABLE IF NOT EXISTS match_cash_series_v2 (
  match_id  TEXT NOT NULL,
  epoch     INTEGER NOT NULL DEFAULT 0,
  minute    TEXT NOT NULL,
  faction   TEXT NOT NULL,
  cash      INTEGER NOT NULL DEFAULT 0,
  players   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, epoch, minute, faction)
);
INSERT INTO match_cash_series_v2 (match_id, epoch, minute, faction, cash, players)
  SELECT match_id, 0,
         substr(at, 1, 16) || ":00.000Z",
         faction, cash, players
  FROM match_cash_series
  WHERE true
  GROUP BY match_id, substr(at, 1, 16), faction
  HAVING MAX(cash);          -- 同一分钟多次采样的，取最大那次（最接近整分钟的快照）
DROP TABLE match_cash_series;
ALTER TABLE match_cash_series_v2 RENAME TO match_cash_series;
