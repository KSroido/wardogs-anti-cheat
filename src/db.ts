// D1 数据访问层（所有 SQL 集中在这里）

import { CONFIG, initialKarmaFor } from "./config";
import type { KillEvent, PlayerRow, RuleHit, StatsRow } from "./types";
import { nowIso } from "./util";

export async function insertRawEvent(
  d1: D1Database,
  method: string,
  path: string,
  headers: string,
  body: string,
  parsed: unknown
): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO raw_events (at, method, path, headers, body, parsed)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(nowIso(), method, path, headers, body, parsed == null ? null : JSON.stringify(parsed))
    .run();
}

export async function insertKill(d1: D1Database, k: KillEvent, at: string): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO kills (
         at, match_id, match_seconds, server_id, server_name, map,
         killer, killer_steam_id, killer_faction, victim, victim_steam_id, victim_faction,
         weapon, cause, kill_class, too_far, headshot, hit_part, suicide, note, raw
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .bind(
      at,
      k.matchId ?? "",
      k.matchSeconds ?? null,
      k.serverId ?? "",
      k.serverName ?? "",
      k.map ?? "",
      k.killer ?? "",
      k.killerSteamId ?? "",
      k.killerFaction ?? "",
      k.victim ?? "",
      k.victimSteamId ?? "",
      k.victimFaction ?? "",
      k.weapon ?? "",
      k.cause ?? "",
      k.killClass ?? "other",
      k.tooFar ? 1 : 0,
      k.headshot ? 1 : 0,
      k.hitPart ?? "",
      k.suicide ? 1 : 0,
      k.note ?? "",
      k.raw ? JSON.stringify(k.raw) : null
    )
    .run();
}

export async function ensurePlayer(
  d1: D1Database,
  steamId: string,
  name: string,
  faction: string
): Promise<PlayerRow> {
  await d1
    .prepare(
      `INSERT INTO players (steam_id, name, faction, karma) VALUES (?, ?, ?, ?)
       ON CONFLICT(steam_id) DO NOTHING`
    )
    .bind(steamId, name || "", faction || "", initialKarmaFor(steamId))
    .run();
  return (await d1.prepare(`SELECT * FROM players WHERE steam_id = ?`).bind(steamId).first()) as PlayerRow;
}

export async function getPlayer(d1: D1Database, steamId: string): Promise<PlayerRow | null> {
  return (await d1.prepare(`SELECT * FROM players WHERE steam_id = ?`).bind(steamId).first()) as PlayerRow | null;
}

export async function getStats(d1: D1Database, steamId: string): Promise<StatsRow | null> {
  return (await d1.prepare(`SELECT * FROM player_stats WHERE steam_id = ?`).bind(steamId).first()) as StatsRow | null;
}

/** 记录一次改名（名字与库中不同则落一条），用于频繁改名检测 */
export async function recordName(
  d1: D1Database,
  steamId: string,
  name: string,
  matchId: string,
  at: string
): Promise<void> {
  if (!name) return;
  const prev = await d1.prepare(`SELECT name FROM players WHERE steam_id = ?`).bind(steamId).first();
  const prevName = prev ? String((prev as Record<string, unknown>).name ?? "") : "";
  if (prevName === name) return; // 名字没变，跳过（省一次 D1 写）
  if (prevName) {
    await d1
      .prepare(`INSERT INTO name_changes (steam_id, name, previous_name, match_id, at) VALUES (?,?,?,?,?)`)
      .bind(steamId, name, prevName, matchId || "", at)
      .run();
  }
  await d1.prepare(`UPDATE players SET name = ?, updated_at = ? WHERE steam_id = ?`).bind(name, at, steamId).run();
}

export async function countRenames(d1: D1Database, steamId: string, windowMinutes: number): Promise<number> {
  const since = new Date(Date.now() - windowMinutes * 60000).toISOString();
  const row = await d1
    .prepare(`SELECT COUNT(*) AS c FROM name_changes WHERE steam_id = ? AND at >= ?`)
    .bind(steamId, since)
    .first();
  return Number((row as Record<string, unknown> | null)?.c ?? 0);
}

export async function addKill(
  d1: D1Database,
  steamId: string,
  headshot: boolean,
  tooFar: boolean,
  at: string
): Promise<void> {
  const hs = headshot ? 1 : 0;
  const tf = tooFar ? 1 : 0;
  await d1
    .prepare(
      `INSERT INTO player_stats (steam_id, kills, headshots, too_far_kills, last_kill_at)
       VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(steam_id) DO UPDATE SET
         kills = kills + 1,
         headshots = headshots + ?,
         too_far_kills = too_far_kills + ?,
         last_kill_at = ?,
         updated_at = ?`
    )
    .bind(steamId, hs, tf, at, hs, tf, at, nowIso())
    .run();
  await refreshDerived(d1, steamId);
}

export async function addDeath(d1: D1Database, steamId: string): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO player_stats (steam_id, deaths) VALUES (?, 1)
       ON CONFLICT(steam_id) DO UPDATE SET deaths = deaths + 1, updated_at = ?`
    )
    .bind(steamId, nowIso())
    .run();
  await refreshDerived(d1, steamId);
}

async function refreshDerived(d1: D1Database, steamId: string): Promise<void> {
  await d1
    .prepare(
      `UPDATE player_stats SET
         headshot_percent = CASE WHEN kills > 0 THEN headshots * 100.0 / kills ELSE 0 END,
         kill_death_ratio = CASE WHEN deaths > 0 THEN kills * 1.0 / deaths ELSE kills * 1.0 END
       WHERE steam_id = ?`
    )
    .bind(steamId)
    .run();
}

export async function setVac(
  d1: D1Database,
  steamId: string,
  info: { vacBanned: boolean; vacBanCount: number; daysSinceLastBan: number; communityBanned: boolean }
): Promise<void> {
  await d1
    .prepare(
      `UPDATE players SET
         vac_banned = ?, vac_ban_count = ?, days_since_last_ban = ?, community_banned = ?,
         vac_checked_at = ?, updated_at = ?
       WHERE steam_id = ?`
    )
    .bind(
      info.vacBanned ? 1 : 0,
      info.vacBanCount,
      info.daysSinceLastBan,
      info.communityBanned ? 1 : 0,
      nowIso(),
      nowIso(),
      steamId
    )
    .run();
}

/** 扣业力 + 写审计 + 判断是否进踢出队列，返回扣完后的业力 */
export async function applyKarma(
  d1: D1Database,
  steamId: string,
  name: string,
  hits: RuleHit[],
  total: number
): Promise<number> {
  await d1
    .prepare(`UPDATE players SET karma = MAX(0, karma - ?), updated_at = ? WHERE steam_id = ?`)
    .bind(total, nowIso(), steamId)
    .run();
  for (const h of hits) {
    await d1
      .prepare(
        `INSERT INTO karma_events (at, steam_id, name, rule_id, rule_label, amount, reason)
         VALUES (?,?,?,?,?,?,?)`
      )
      .bind(nowIso(), steamId, name, h.ruleId, h.label, h.amount, h.reason)
      .run();
  }
  const row = await d1.prepare(`SELECT karma FROM players WHERE steam_id = ?`).bind(steamId).first();
  return Number((row as Record<string, unknown> | null)?.karma ?? 0);
}

export async function queueKick(
  d1: D1Database,
  steamId: string,
  name: string,
  reason: string
): Promise<boolean> {
  const existing = await d1
    .prepare(`SELECT id FROM actions WHERE steam_id = ? AND status = 'pending'`)
    .bind(steamId)
    .first();
  if (existing) return false;
  await d1
    .prepare(`INSERT INTO actions (at, steam_id, name, action, reason, status) VALUES (?,?,?,?,?,?)`)
    .bind(nowIso(), steamId, name, "kick", reason, "pending")
    .run();
  return true;
}

/**
 * 一次性动作入队：若该 steamId 已存在同名 action（无论 pending/executed）则跳过。
 * 用于「一次即永久」的动作（如地雷永ban）：同一玩家只处理一次，避免重复封禁/公告刷屏。
 * 返回值：true=本次新入队，false=已处理过。
 */
export async function queueActionOnce(
  d1: D1Database,
  steamId: string,
  name: string,
  action: string,
  reason: string
): Promise<boolean> {
  const existing = await d1
    .prepare(`SELECT id FROM actions WHERE steam_id = ? AND action = ? LIMIT 1`)
    .bind(steamId, action)
    .first();
  if (existing) return false;
  await d1
    .prepare(`INSERT INTO actions (at, steam_id, name, action, reason, status) VALUES (?,?,?,?,?,?)`)
    .bind(nowIso(), steamId, name, action, reason, "pending")
    .run();
  return true;
}

export async function markActionExecuted(d1: D1Database, steamId: string): Promise<void> {
  await d1
    .prepare(`UPDATE actions SET status = 'executed', executed_at = ? WHERE steam_id = ? AND status = 'pending'`)
    .bind(nowIso(), steamId)
    .run();
}

/** 删除某玩家待处理的指定动作（如封禁失败后清掉记录，好让下轮重试） */
export async function deleteAction(d1: D1Database, steamId: string, action: string): Promise<void> {
  await d1
    .prepare(`DELETE FROM actions WHERE steam_id = ? AND action = ? AND status = 'pending'`)
    .bind(steamId, action)
    .run();
}

/** 更新「区域是否允许」：只在值变化时写库（避免每分钟对全部在线玩家无谓写入） */
export async function setRegionAllow(d1: D1Database, steamId: string, allow: boolean): Promise<void> {
  const v = allow ? 1 : 0;
  await d1
    .prepare(`UPDATE players SET region_allow = ?, updated_at = ? WHERE steam_id = ? AND region_allow <> ?`)
    .bind(v, nowIso(), steamId, v)
    .run();
}

export async function setFlag(d1: D1Database, key: string, value: string): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO flags (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, value, nowIso())
    .run();
}

export async function getFlag(d1: D1Database, key: string): Promise<string | null> {
  const row = await d1.prepare(`SELECT value FROM flags WHERE key = ?`).bind(key).first();
  return row ? String((row as Record<string, unknown>).value ?? "") : null;
}

/** 记录 Worker 运行时错误（诊断用，失败不阻断） */
export async function logError(d1: D1Database, source: string, message: string): Promise<void> {
  try {
    await d1.prepare(`INSERT INTO worker_errors (at, source, message) VALUES (?, ?, ?)`).bind(nowIso(), source, message).run();
  } catch {
    /* 日志失败不阻断 */
  }
}

/** 每局重置：重置所有玩家业力 + 清空本局已扣规则/改名组数/统计/改名（VAC 等终身信息保留） */
export async function resetMatch(d1: D1Database): Promise<void> {
  await d1
    .prepare(`UPDATE players SET karma = ?, fired_rules = '', rename_deducted = 0`)
    .bind(CONFIG.initialKarma)
    .run();
  // 白名单玩家单独抬到 whitelistKarma（规则照常判定，只是缓冲更厚）
  for (const id of CONFIG.whitelist) {
    await d1.prepare(`UPDATE players SET karma = ? WHERE steam_id = ?`).bind(CONFIG.whitelistKarma, id).run();
  }
  await d1.prepare(`DELETE FROM player_stats`).run();
  await d1.prepare(`DELETE FROM name_changes`).run();
}

/** 标记某玩家本局已扣分的规则（每个规则本局只扣一次） */
export async function markRulesFired(d1: D1Database, steamId: string, ruleIds: string[]): Promise<void> {
  const row = await d1.prepare(`SELECT fired_rules FROM players WHERE steam_id = ?`).bind(steamId).first();
  const set = new Set(String((row as Record<string, unknown> | null)?.fired_rules ?? "").split(",").filter(Boolean));
  for (const id of ruleIds) set.add(id);
  await d1.prepare(`UPDATE players SET fired_rules = ? WHERE steam_id = ?`).bind([...set].join(","), steamId).run();
}

/** 更新某玩家本局已扣的改名组数 */
export async function setRenameDeducted(d1: D1Database, steamId: string, groups: number): Promise<void> {
  await d1.prepare(`UPDATE players SET rename_deducted = ? WHERE steam_id = ?`).bind(groups, steamId).run();
}

// ---------- 查询接口 ----------

export async function listPlayers(d1: D1Database, limit = 200): Promise<unknown[]> {
  const r = await d1
    .prepare(
      `SELECT p.steam_id, p.name, p.faction, p.karma, p.vac_banned, p.vac_ban_count, p.region_allow,
              s.kills, s.deaths, s.headshots, s.headshot_percent, s.kill_death_ratio,
              s.too_far_kills, p.updated_at
       FROM players p LEFT JOIN player_stats s ON s.steam_id = p.steam_id
       ORDER BY p.karma ASC, s.kills DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return r.results ?? [];
}

export async function listActions(d1: D1Database, limit = 100): Promise<unknown[]> {
  const r = await d1
    .prepare(`SELECT * FROM actions WHERE status = 'pending' ORDER BY id DESC LIMIT ?`)
    .bind(limit)
    .all();
  return r.results ?? [];
}

export async function listKarmaEvents(d1: D1Database, limit = 100): Promise<unknown[]> {
  const r = await d1
    .prepare(`SELECT * FROM karma_events ORDER BY id DESC LIMIT ?`)
    .bind(limit)
    .all();
  return r.results ?? [];
}
