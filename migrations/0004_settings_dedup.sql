-- 2026-10-09  settings：清理各名单里的重复项
--
-- 背景：白名单/名单是 JSON 数组，人工编辑时可能填入重复的 steamId（比如历史 config 里就有一条重复）。
-- 运行时已经在两个边界强制去重（db.parseList 读时去重 + 面板保存时去重），这里把**已存在的**重复项也清掉。
-- `json_group_array(DISTINCT value)` 会在聚合时去重（顺序不保证，但对这些名单无所谓）。
UPDATE settings
SET value = (SELECT json_group_array(DISTINCT value) FROM json_each(settings.value)),
    updated_at = datetime('now')
WHERE key IN (
  'whitelist', 'vacWhitelist', 'steamWhitelist', 'vipList', 'welcomeList', 'adminLeaveWatch', 'steamBlockedCodes'
);
