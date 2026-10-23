// D1 数据访问层（所有 SQL 集中在这里）

import { CONFIG } from "./config";
import type { KillEvent, MatchCashSample, MatchCashSeriesPoint, PlayerRow, RuleHit, StatsRow } from "./types";
import { nowIso } from "./util";

/**
 * D1 单条语句的绑定参数有上限。**实测区间 192~200**：一块 200 个参数（`upsertMatchCash`
 * 早期 20 行 × 10）直接报 `D1_ERROR: too many SQL variables at offset ...`，而 192 个（24 行 × 8）
 * 实测正常写入 —— 所以安全线取 90~100，留足余量，别贴着上限试。
 * 凡是把「不定长列表」拼进 `IN (...)` 或 VALUES 的地方都必须分块，块大小用这个。
 */
const SQL_IN_CHUNK = 90;

/**
 * 「按 steam_id 列表批量 UPDATE」：把列表分成若干块，每块 ≤ SQL_IN_CHUNK 个占位符，
 * 再用 `batch` **一次性提交**（整体只算 1 次子请求）。
 *
 * 为什么要这样：`whitelist ∪ 赞助商 ∪ 有效预留位` 会随预留卡发放不断增长，直接拼一条
 * `IN (...)` 迟早超过 D1 的 100 参数上限而整条语句失败。分块后与列表大小无关。
 *
 * @param sqlTemplate 接收占位符串（如 `?,?,?`）返回完整 SQL；`prefixParams` 是占位符之前的固定参数。
 */
async function batchUpdateInSteamIds(
  d1: D1Database,
  sqlTemplate: (placeholders: string) => string,
  prefixParams: unknown[],
  ids: string[]
): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
    const chunk = ids.slice(i, i + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    stmts.push(d1.prepare(sqlTemplate(placeholders)).bind(...prefixParams, ...chunk));
  }
  if (stmts.length) await d1.batch(stmts);
}

// ---------- 运行期设置（白名单等，存 D1 `settings` 表，后台面板可增删改）----------

/** 名单 key（与旧 config 字段同名），value 是 JSON 数组字符串 */
export type SettingKey =
  | "whitelist"
  | "vacWhitelist"
  | "steamWhitelist"
  | "vipList"
  | "welcomeList"
  | "adminLeaveWatch"
  | "steamBlockedCodes"
  | "bannedWeapons"
  /** 进服私聊须知：**每行一条**，按顺序逐条私聊（面板可改；空 = 回退 config.joinMessages） */
  | "joinMessages"
  /** 联合 Ban 本地白名单：这里的人不查联邦库、也不因联邦记录被踢 */
  | "banshareWhitelist";

export const SETTING_KEYS: SettingKey[] = [
  "whitelist",
  "vacWhitelist",
  "steamWhitelist",
  "vipList",
  "welcomeList",
  "adminLeaveWatch",
  "steamBlockedCodes",
  "bannedWeapons",
  "joinMessages",
  "banshareWhitelist"
];

/** 解析 JSON 数组并**按值去重**（防止人为重复项影响判定/展示）；空值/非法 JSON → 空数组 */
function parseList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? [...new Set(v.map((x) => String(x)).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

/** 进程内缓存：每个 Worker 在「每次请求 / 每轮 cron」开头 `refreshSettings` 一次，之后同步读 */
let _settings: Record<SettingKey, string[]> | null = null;
/** 有效预留位（cron 写 `flags.reserved_valid`，这里缓存；也默认豁免所有检测） */
let _reservedValid: string[] = [];

/**
 * 刷新运行期缓存：
 *  - `settings` 表 → 各白名单/名单（**面板 Worker 独占写**）；
 *  - `flags.reserved_valid` → 当前**有效预留位**（**cron 独占写**，见 `reserved.ts refreshReservedValid`）。
 * 各 Worker 每次请求/每轮 cron 开头调一次，之后同步读。
 */
export async function refreshSettings(d1: D1Database): Promise<void> {
  const [r, flagRow] = await Promise.all([
    d1.prepare(`SELECT key, value FROM settings`).all(),
    d1.prepare(`SELECT value FROM flags WHERE key = 'reserved_valid'`).first()
  ]);
  const map: Record<string, string[]> = {};
  for (const row of r.results ?? []) {
    const o = row as Record<string, unknown>;
    map[String(o.key ?? "")] = parseList(String(o.value ?? ""));
  }
  const s = {} as Record<SettingKey, string[]>;
  for (const k of SETTING_KEYS) s[k] = map[k] ?? [];
  _settings = s;
  _reservedValid = parseList(flagRow ? String((flagRow as Record<string, unknown>).value ?? "") : null);
}

/** 同步读缓存名单（refreshSettings 之后调用；没刷新过则空数组） */
export function getList(key: SettingKey): string[] {
  return _settings ? _settings[key] ?? [] : [];
}

/** 当前**有效预留位** steamId（只读；由 cron 写 `flags.reserved_valid`，见 reserved.ts） */
export function getReservedValid(): string[] {
  return _reservedValid;
}

/** 读单个 key 的原始字符串（面板读用） */
export async function getSetting(d1: D1Database, key: string): Promise<string | null> {
  const row = await d1.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first();
  return row ? String((row as Record<string, unknown>).value ?? "") : null;
}

/** 写单个 key（面板写用）；写后顺手刷新缓存 */
export async function setSetting(d1: D1Database, key: string, value: string): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, value, nowIso())
    .run();
  if (_settings && (SETTING_KEYS as string[]).includes(key)) {
    const next = { ..._settings };
    (next as Record<string, string[]>)[key] = parseList(value);
    _settings = next;
  }
}

/** 赞助商名单：这两个名单里的人**默认豁免所有检测**（等价于自动加入下面三个白名单） */
const SPONSOR_KEYS: SettingKey[] = ["vipList", "welcomeList"];

/**
 * 「检测豁免」名单 = 指定白名单 ∪ 赞助商两个名单（vipList + welcomeList）∪ **有效预留位**（`flags.reserved_valid`）。
 * 即：赞助商 + 有效预留位玩家默认豁免所有检测（业力 / VAC / Steam 风险 / 换边），后台不用重复加人。
 */
export function getExemptList(key: "whitelist" | "vacWhitelist" | "steamWhitelist"): string[] {
  const s = new Set(getList(key));
  for (const k of SPONSOR_KEYS) for (const id of getList(k)) s.add(id);
  for (const id of _reservedValid) s.add(id);
  return [...s];
}

/** 取玩家的初始/重置业力：白名单内用 whitelistKarma，其他人用 initialKarma */
export function initialKarmaFor(steamId: string): number {
  return getExemptList("whitelist").includes(steamId) ? CONFIG.whitelistKarma : CONFIG.initialKarma;
}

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
        weapon, cause, kill_class, headshot, hit_part, suicide, note, raw, distance_m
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
      k.headshot ? 1 : 0,
      k.hitPart ?? "",
      k.suicide ? 1 : 0,
      k.note ?? "",
      k.raw ? JSON.stringify(k.raw) : null,
      k.distanceM ?? null
    )
    .run();
}

export async function ensurePlayer(
  d1: D1Database,
  steamId: string,
  name: string,
  faction: string
): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO players (steam_id, name, faction, karma) VALUES (?, ?, ?, ?)
       ON CONFLICT(steam_id) DO NOTHING`
    )
    .bind(steamId, name || "", faction || "", initialKarmaFor(steamId))
    .run();
}

export async function getPlayer(d1: D1Database, steamId: string): Promise<PlayerRow | null> {
  return (await d1.prepare(`SELECT * FROM players WHERE steam_id = ?`).bind(steamId).first()) as PlayerRow | null;
}

export async function getStats(d1: D1Database, steamId: string): Promise<StatsRow | null> {
  return (await d1.prepare(`SELECT * FROM player_stats WHERE steam_id = ?`).bind(steamId).first()) as StatsRow | null;
}


/**
 * 批量同步在线玩家名字（改名检测）—— 把原来「每玩家 3~4 次 D1 调用」压成
 * 「1 次查询（分块）+ 1~数次 batch」，子请求从 O(人数) 降到 O(1)。
 *
 * 满人时在线约 100 人，旧写法（每玩家 ensurePlayer + recordName）一轮要 300~400 次子请求，
 * 是每分钟 cron 里最大的开销来源，也是拆分 Worker 的主因之一。行为与旧写法完全一致：
 *   - 库里没有 → 建行（初始业力照旧走 initialKarmaFor）
 *   - 名字变了 → 记一条 name_changes（仅当原名非空）并更新 players.name
 *   - 名字没变 → 不写
 */
export async function syncOnlineNames(
  d1: D1Database,
  players: Array<{ steamId: string; name: string; faction: string }>,
  at: string
): Promise<void> {
  const list = players.filter((p) => p.steamId && p.name);
  if (list.length === 0) return;

  // 1) 一次性查出这些 steamid 当前库里的名字（分块，避开 D1 绑定参数上限）
  const existing = new Map<string, string>();
  const CHUNK = 90;
  for (let i = 0; i < list.length; i += CHUNK) {
    const chunk = list.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const { results } = await d1
      .prepare(`SELECT steam_id, name FROM players WHERE steam_id IN (${placeholders})`)
      .bind(...chunk.map((p) => p.steamId))
      .all<{ steam_id: string; name: string }>();
    for (const r of results ?? []) existing.set(String(r.steam_id), String(r.name ?? ""));
  }

  // 2) 内存里算好要写什么，再一次性 batch 提交（batch 整体只算一次子请求）
  const stmts: D1PreparedStatement[] = [];
  for (const p of list) {
    const prev = existing.get(p.steamId);
    if (prev === undefined) {
      stmts.push(
        d1
          .prepare(
            `INSERT INTO players (steam_id, name, faction, karma) VALUES (?, ?, ?, ?)
             ON CONFLICT(steam_id) DO NOTHING`
          )
          .bind(p.steamId, p.name, p.faction || "", initialKarmaFor(p.steamId))
      );
      continue;
    }
    if (prev === p.name) continue; // 名字没变，不写
    if (prev) {
      stmts.push(
        d1
          .prepare(`INSERT INTO name_changes (steam_id, name, previous_name, match_id, at) VALUES (?,?,?,?,?)`)
          .bind(p.steamId, p.name, prev, "", at)
      );
    }
    stmts.push(
      d1.prepare(`UPDATE players SET name = ?, updated_at = ? WHERE steam_id = ?`).bind(p.name, at, p.steamId)
    );
  }
  if (stmts.length === 0) return;

  // D1 单次 batch 上限 100 条语句，超了分批提交
  for (let i = 0; i < stmts.length; i += 100) {
    await d1.batch(stmts.slice(i, i + 100));
  }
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
  at: string,
  /** 本发是否计入「≥180 m」长距离计数（AK/M4/WEPN_029 才算） */
  long180 = false,
  /** 本发是否计入「≥150 m」长距离计数 */
  long150 = false
): Promise<void> {
  const hs = headshot ? 1 : 0;
  const l180 = long180 ? 1 : 0;
  const l150 = long150 ? 1 : 0;
  await d1
    .prepare(
      `INSERT INTO player_stats (steam_id, kills, headshots, long180_kills, long150_kills, last_kill_at)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(steam_id) DO UPDATE SET
         kills = kills + 1,
         headshots = headshots + ?,
         long180_kills = long180_kills + ?,
         long150_kills = long150_kills + ?,
         last_kill_at = ?,
         updated_at = ?`
    )
    .bind(steamId, hs, l180, l150, at, hs, l180, l150, at, nowIso())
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
  info: {
    vacBanned: boolean;
    vacBanCount: number;
    gameBanCount: number;
    daysSinceLastBan: number;
    communityBanned: boolean;
  }
): Promise<void> {
  await d1
    .prepare(
      `UPDATE players SET
         vac_banned = ?, vac_ban_count = ?, game_ban_count = ?, days_since_last_ban = ?, community_banned = ?,
         vac_checked_at = ?, updated_at = ?
       WHERE steam_id = ?`
    )
    .bind(
      info.vacBanned ? 1 : 0,
      info.vacBanCount,
      info.gameBanCount,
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
  // **原子入队**：单条 `INSERT ... SELECT ... WHERE NOT EXISTS`。
  // 原来是「先 SELECT 查有没有 pending，再 INSERT」，并发（换图瞬间 Nightwatch 并发转发击杀 /
  // cron 两轮重叠）时双方都 SELECT 到「没有」，于是都 INSERT → 重复封禁。单条语句天然原子。
  const r = await d1
    .prepare(
      `INSERT INTO actions (at, steam_id, name, action, reason, status)
       SELECT ?, ?, ?, 'kick', ?, 'pending'
       WHERE NOT EXISTS (
         SELECT 1 FROM actions WHERE steam_id = ? AND action = 'kick' AND status = 'pending'
       )`
    )
    .bind(nowIso(), steamId, name, reason, steamId)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/**
 * 一次性动作原子入队。
 *
 * - `persistent=false`（默认，用于「一次性违规」如地雷击杀）：只查 **pending** 去重。
 *   封禁成功后记录转 executed，不再挡；玩家下次再违规能重新入队封禁。
 * - `persistent=true`（用于「持续条件」如区域黑名单，每分钟重判）：查**任意状态**去重。
 *   封禁一次后不再重复入队，避免每分钟反复封禁/刷屏；管理员手动解封后也不会被自动再封。
 *   例外：`status='reverted'`（白名单回溯解封掉的）**不挡**，这样把玩家移出白名单后仍能再次封禁。
 *
 * 用单条 `INSERT ... SELECT ... WHERE NOT EXISTS` 保证原子（旧的 SELECT-then-INSERT 有并发竞态）。
 */
export async function queueActionOnce(
  d1: D1Database,
  steamId: string,
  name: string,
  action: string,
  reason: string,
  persistent = false
): Promise<boolean> {
  const guard = persistent
    ? `steam_id = ? AND action = ? AND status <> 'reverted'`
    : `steam_id = ? AND action = ? AND status = 'pending'`;
  const r = await d1
    .prepare(
      `INSERT INTO actions (at, steam_id, name, action, reason, status)
       SELECT ?, ?, ?, ?, ?, 'pending'
       WHERE NOT EXISTS (SELECT 1 FROM actions WHERE ${guard})`
    )
    .bind(nowIso(), steamId, name, action, reason, steamId, action)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/** 标记某玩家指定 action 的 pending 记录为 executed（只动该 action，不误标其它类型的 pending） */
export async function markActionExecuted(d1: D1Database, steamId: string, action: string): Promise<void> {
  await d1
    .prepare(`UPDATE actions SET status = 'executed', executed_at = ? WHERE steam_id = ? AND action = ? AND status = 'pending'`)
    .bind(nowIso(), steamId, action)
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

/**
 * 读一个「**默认开**」的布尔开关：只有明确写成 `'0'` 才算关（缺行 / 其它值 = 开）。
 *
 * 用于公告类开关（如 `announce_kickban`）：读取失败（D1 抖动）也按**开**处理 ——
 * 宁可多播一条，也别因为一次读失败把该发的公告吞掉。
 */
export async function flagEnabled(d1: D1Database, key: string): Promise<boolean> {
  try {
    return (await getFlag(d1, key)) !== "0";
  } catch {
    return true;
  }
}

/**
 * 条件更新（**原子抢锁**）：只有当 flag 当前值仍然等于 expected 时才写入 value。
 * 返回 true = 抢到（这一轮归我）；false = 值已被别人改过（别人抢到了，我方放弃）。
 *
 * 用途：定时任务「读 flag → 判断该不该做 → 做 → 写 flag」这种模式天生有竞态 ——
 * cron 每分钟触发但**不会等上一轮跑完**，满人时一轮几十秒，两轮重叠后
 * 双方都读到同一个旧值、都觉得该自己干，于是同一个动作做两遍（播报发两次）。
 * 用这里做抢锁后，重叠的两轮里只有一轮能拿到执行权。
 */
export async function claimFlag(
  d1: D1Database,
  key: string,
  expected: string,
  value: string
): Promise<boolean> {
  const r = await d1
    .prepare(`UPDATE flags SET value = ?, updated_at = ? WHERE key = ? AND value = ?`)
    .bind(value, nowIso(), key, expected)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/** 仅当 flag **不存在**时写入（首次初始化用）；已存在则返回 false。同样是原子的。 */
export async function initFlag(d1: D1Database, key: string, value: string): Promise<boolean> {
  const r = await d1
    .prepare(`INSERT INTO flags (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING`)
    .bind(key, value, nowIso())
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/**
 * 抢锁（合并首次/后续两个分支）：把 flag 从 `expected` 原子地改成 `value`。
 * `expected === null` 表示「预期 flag 还不存在」→ 走 initFlag；否则走 claimFlag。
 * 返回 true = 抢到。等价于调用方手写的
 *   `raw === null ? initFlag(key, v) : claimFlag(key, raw, v)`。
 */
export async function claimOrInit(
  d1: D1Database,
  key: string,
  expected: string | null,
  value: string
): Promise<boolean> {
  return expected === null ? initFlag(d1, key, value) : claimFlag(d1, key, expected, value);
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
  // 白名单玩家单独抬到 whitelistKarma（规则照常判定，只是缓冲更厚）；赞助商 + 有效预留位也算（getExemptList）
  // 列表可能很大（预留卡累积）→ 走分块 batch，避免 D1 绑定参数超限
  await batchUpdateInSteamIds(
    d1,
    (ph) => `UPDATE players SET karma = ? WHERE steam_id IN (${ph})`,
    [CONFIG.whitelistKarma],
    getExemptList("whitelist")
  );
  await d1.prepare(`DELETE FROM player_stats`).run();
  await d1.prepare(`DELETE FROM name_changes`).run();
}

/**
 * 校准白名单玩家的业力：把低于 whitelistKarma 的抬到 150（只抬不降）。
 * cron 每分钟调一次，兜底纠正任何被误改/误扣的白名单业力——高手组应该始终 >= 150。
 */
export async function syncWhitelistKarma(d1: D1Database): Promise<void> {
  const wl = getExemptList("whitelist");
  if (wl.length === 0) return;
  // 有效预留位可能很多（免费卡会累积）→ 分块 batch，避免 IN (...) 超 D1 绑定参数上限
  await batchUpdateInSteamIds(
    d1,
    (ph) => `UPDATE players SET karma = MAX(karma, ?), updated_at = ? WHERE steam_id IN (${ph})`,
    [CONFIG.whitelistKarma, nowIso()],
    wl
  );
}

/**
 * 封禁成功后复位玩家状态，保证管理员手动解封后不会被自动再次封禁：
 * - karma 恢复到初始值（白名单 150 / 普通 100）—— 否则残留 0 业力会让玩家一有击杀就被再封
 * - 清空本局已扣规则、本局统计、改名记录 —— 否则残留的击杀/K-D/爆头率/改名次数会立刻再次命中规则、再次封禁
 * 这样解封后玩家是「干净」的：不再违规就不会再被封；若重新作弊会从零开始重新判定。
 *
 * 两处调用：① 每个封禁入口封禁成功后；② 解封路径（`steamWhitelistUnban`）成功解封后 —— 双向都保证干净。
 */
export async function resetPlayerAfterBan(d1: D1Database, steamId: string): Promise<void> {
  await d1
    .prepare(`UPDATE players SET karma = ?, fired_rules = '', rename_deducted = 0, updated_at = ? WHERE steam_id = ?`)
    .bind(initialKarmaFor(steamId), nowIso(), steamId)
    .run();
  await d1.prepare(`DELETE FROM player_stats WHERE steam_id = ?`).bind(steamId).run();
  await d1.prepare(`DELETE FROM name_changes WHERE steam_id = ?`).bind(steamId).run();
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
      `SELECT p.steam_id, p.name, p.faction, p.karma, p.vac_banned, p.vac_ban_count, p.game_ban_count,
              p.region_allow,
              s.kills, s.deaths, s.headshots, s.headshot_percent, s.kill_death_ratio,
              p.updated_at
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

/**
 * 取「某 action 已成功执行」的记录（distinct steamId），用于**白名单回溯解封**。
 * 只认 `status='executed'` —— `reverted`（已回溯解封）不再返回，保证幂等。
 */
export async function listExecutedActions(
  d1: D1Database,
  action: string
): Promise<{ steamId: string; name: string; reason: string; at: string }[]> {
  const r = await d1
    .prepare(
      `SELECT steam_id, name, reason, executed_at FROM actions
       WHERE action = ? AND status = 'executed' AND steam_id IS NOT NULL
       ORDER BY id DESC`
    )
    .bind(action)
    .all();
  const seen = new Set<string>();
  const out: { steamId: string; name: string; reason: string; at: string }[] = [];
  for (const row of r.results ?? []) {
    const o = row as Record<string, unknown>;
    const id = String(o.steam_id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ steamId: id, name: String(o.name ?? ""), reason: String(o.reason ?? ""), at: String(o.executed_at ?? "") });
  }
  return out;
}

/**
 * 白名单回溯解封成功后标记：`executed` → `reverted`。
 * 保留审计（名字/理由/原 executed_at 都在），同时让 listExecutedActions 不再返回它，
 * 避免每分钟重复调用解封接口。
 */
export async function markActionReverted(d1: D1Database, steamId: string, action: string): Promise<void> {
  await d1
    .prepare(`UPDATE actions SET status = 'reverted' WHERE steam_id = ? AND action = ? AND status = 'executed'`)
    .bind(steamId, action)
    .run();
}

/** 诊断用：本 Worker **已成功执行**的封禁（distinct steamId + 理由），用来跟 NW 面板 bans 列表对账 */
export async function listExecutedBans(d1: D1Database): Promise<{ steamId: string; name: string; reason: string; at: string }[]> {
  const r = await d1
    .prepare(
      `SELECT steam_id, name, reason, executed_at FROM actions
       WHERE executed_at IS NOT NULL AND steam_id IS NOT NULL
       ORDER BY id DESC`
    )
    .all();
  const seen = new Set<string>();
  const out: { steamId: string; name: string; reason: string; at: string }[] = [];
  for (const row of r.results ?? []) {
    const o = row as Record<string, unknown>;
    const id = String(o.steam_id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ steamId: id, name: String(o.name ?? ""), reason: String(o.reason ?? ""), at: String(o.executed_at ?? "") });
  }
  return out;
}

export async function listKarmaEvents(d1: D1Database, limit = 100): Promise<unknown[]> {
  const r = await d1
    .prepare(`SELECT * FROM karma_events ORDER BY id DESC LIMIT ?`)
    .bind(limit)
    .all();
  return r.results ?? [];
}

// ---------- 对局赚钱统计（match_cash：每局每人「本局入账」的最大值）----------

/**
 * 每个玩家一行 11 个绑定参数。D1 单条语句绑定参数上限实测 192 能过 / 200 报错（见 `SQL_IN_CHUNK` 注释），
 * 所以一块取 8 行（88 个参数）留足余量，块与块之间用 `batch` 一次性提交。
 * ⚠️ 别调大：20 行 = 200 个参数会直接 `too many SQL variables`（2026-10-15 踩过）。
 */
const CASH_ROWS_PER_STMT = 8;

/**
 * 批量写入一局的入账采样（**幂等**）：同一 `(match_id, epoch, steam_id)` 重复写只取较大值。
 *
 * 为什么按 `MAX` 而不是直接覆盖：`cash` 是本局入账、只增不减，取最大值等价于「最后一次采样」，
 * 但**不怕乱序 / 重放**。
 * `epoch` 必须带：Season 2 同图多局共用 matchId，不带的话第 1 局的钱会留在榜上，
 * 后面几局的榜就成了「这个 matchId 下所有局的最大值」（2026-10-16 修）。
 * `samples` 累加（识别「中途退出」：停止增长 = 人走了），`first_seen` 只在插入时写。
 */
export async function upsertMatchCash(d1: D1Database, matchId: string, epoch: number, rows: MatchCashSample[]): Promise<void> {
  if (!matchId || !rows.length) return;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += CASH_ROWS_PER_STMT) {
    const chunk = rows.slice(i, i + CASH_ROWS_PER_STMT);
    const values = chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?)").join(",");
    const params = chunk.flatMap((r) => [
      matchId, epoch, r.steamId, r.name, r.faction, r.map, r.cash, 1, r.at, r.at, r.at
    ]);
    stmts.push(
      d1
        .prepare(
          `INSERT INTO match_cash
             (match_id, epoch, steam_id, name, faction, map, cash, samples, first_seen, last_seen, updated_at)
           VALUES ${values}
           ON CONFLICT(match_id, epoch, steam_id) DO UPDATE SET
             name       = excluded.name,
             faction    = excluded.faction,
             map        = excluded.map,
             cash       = MAX(match_cash.cash, excluded.cash),
             samples    = match_cash.samples + 1,
             last_seen  = excluded.last_seen,
             updated_at = excluded.updated_at`
        )
        .bind(...params)
    );
  }
  await d1.batch(stmts);
}

/**
 * 对局列表（按开始时间倒序）——**一局 = 一个 `(match_id, epoch)`**：
 * 每局的人数、最高入账、地图、起止时间。
 *
 * `sinceDays` = 只看最近 N 天（按 `MIN(first_seen)` 算，`null` = 不限）。
 * `/cash` 页面用 **30 天**：一次把近一个月的局全拉出来，前端自己分块渲染。
 */
export async function listCashMatches(d1: D1Database, sinceDays: number | null = 30, limit = 2000): Promise<unknown[]> {
  // ⚠️ 按「每局的开始时间」过滤必须放 HAVING：`MIN(first_seen)` 是聚合值，WHERE 里用聚合会直接
  // `misuse of aggregate: MIN()`（SQLite 不允许，2026-10-15 踩过）。
  const having = sinceDays
    ? `HAVING datetime(MIN(first_seen)) >= datetime('now', '-${Math.floor(sinceDays)} days')`
    : "";
  const r = await d1
    .prepare(
      `SELECT match_id,
              epoch,
              MAX(map)          AS map,
              COUNT(*)          AS players,
              MAX(cash)         AS top_cash,
              MIN(first_seen)   AS started_at,
              MAX(last_seen)    AS last_seen,
              MAX(updated_at)   AS updated_at
       FROM match_cash
       GROUP BY match_id, epoch
       ${having}
       ORDER BY started_at DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return r.results ?? [];
}

/**
 * 一局的赚钱榜（按入账倒序）。
 * `epoch` 指定就是那一局；传 `null` = 该 matchId 下所有局合并（只给旧数据/调试用）。
 */
export async function listMatchCash(
  d1: D1Database,
  matchId: string,
  epoch: number | null = null,
  limit = 1000
): Promise<unknown[]> {
  const useEpoch = epoch !== null && Number.isFinite(epoch);
  const r = await d1
    .prepare(
      `SELECT match_id, epoch, map, steam_id, name, faction, cash, samples, first_seen, last_seen
       FROM match_cash
       WHERE match_id = ?${useEpoch ? " AND epoch = ?" : ""}
       ORDER BY cash DESC
       LIMIT ?`
    )
    .bind(...(useEpoch ? [matchId, epoch, limit] : [matchId, limit]))
    .all();
  return r.results ?? [];
}

/**
 * **最近 `sinceDays` 天所有对局的所有人**（给 `/cash` 页面用，前端按局分组渲染）。
 * 每行带 `match_id` / `map`，所以「哪一局」由页面直接展示。
 */
export async function listAllMatchCash(d1: D1Database, sinceDays: number | null = 30, limit = 20000): Promise<unknown[]> {
  // 同 listCashMatches：聚合过滤放 HAVING（子查询里 GROUP BY match_id, epoch）
  const where = sinceDays
    ? `WHERE match_id IN (
         SELECT match_id FROM match_cash GROUP BY match_id, epoch
         HAVING datetime(MIN(first_seen)) >= datetime('now', '-${Math.floor(sinceDays)} days')
       )`
    : "";
  const r = await d1
    .prepare(
      `SELECT match_id, epoch, map, steam_id, name, faction, cash, samples, first_seen, last_seen
       FROM match_cash
       ${where}
       ORDER BY cash DESC
       LIMIT ?`
    )
    .bind(limit)
    .all();
  return r.results ?? [];
}

/**
 * 写入「阵营总金钱」时间序列的一个采样点。
 *
 * - `epoch` = 当时的 `flags.match_epoch`：Season 2 同图多局共用 matchId，「哪一局」由
 *   `(match_id, epoch)` 唯一确定 —— 不带 epoch 的话，上一局尾声的高额采样会画进新局曲线的开头
 *   （2026-10-16 修的假山 bug）。
 * - `minute` = `at` 归整到整分钟：同一分钟重跑/两轮交叠时是**覆盖**（幂等），不会产生锯齿点。
 *
 * 参数很少（一个对局最多 3~4 个阵营 × 6 个参数），不用分块。
 */
export async function insertCashSeries(
  d1: D1Database,
  matchId: string,
  epoch: number,
  at: string,
  points: MatchCashSeriesPoint[]
): Promise<void> {
  if (!matchId || !points.length) return;
  // 归整到整分钟：'2026-10-15T15:31:47.123Z' → '2026-10-15T15:31:00.000Z'
  const minute = `${at.slice(0, 16)}:00.000Z`;
  const values = points.map(() => "(?,?,?,?,?,?)").join(",");
  const params = points.flatMap((p) => [matchId, epoch, minute, p.faction, p.cash, p.players]);
  await d1
    .prepare(
      `INSERT INTO match_cash_series (match_id, epoch, minute, faction, cash, players)
       VALUES ${values}
       ON CONFLICT(match_id, epoch, minute, faction)
       DO UPDATE SET cash = MAX(match_cash_series.cash, excluded.cash), players = excluded.players`
    )
    .bind(...params)
    .run();
}

/**
 * 取若干对局的阵营金钱曲线（按时间正序），给 `/cash` 画图用。
 *
 * `matchIds` 超过 `SQL_IN_CHUNK / 2` 时**自动分批查询再拼起来**（D1 单语句绑定参数上限实测约 100，
 * 见 `SQL_IN_CHUNK` 注释；这里每行 5 个参数，一批最多 `(match_id, epoch)` 对）。
 * 按 `(match_id, epoch, minute)` 排序：同一 matchId 的多局各自成段，页面前端按 epoch 分段画。
 */
export async function listCashSeries(d1: D1Database, matchIds: string[], limit = 50000): Promise<unknown[]> {
  const ids = matchIds.filter(Boolean);
  if (!ids.length) return [];
  const out: unknown[] = [];
  for (let i = 0; i < ids.length; i += Math.floor(SQL_IN_CHUNK / 2)) {
    const batch = ids.slice(i, i + Math.floor(SQL_IN_CHUNK / 2));
    const ph = batch.map(() => "?").join(",");
    const r = await d1
      .prepare(
        `SELECT match_id, epoch, minute AS at, faction, cash, players
         FROM match_cash_series
         WHERE match_id IN (${ph})
         ORDER BY epoch ASC, minute ASC
         LIMIT ?`
      )
      .bind(...batch, limit)
      .all();
    out.push(...(r.results ?? []));
  }
  return out;
}

/**
 * 批量写逐人现金快照（每分钟一次；同一 `(match_id, epoch, minute, steam_id)` 合并，幂等）。
 *
 * 每行 8 个绑定参数，按 `CASH_SNAP_ROWS_PER_STMT`（12 行 = 96 参数）分块后 `batch` 提交。
 * ⚠️ `minute` 统一补成 `YYYY-MM-DDTHH:MM:00.000Z`（和 `match_cash_series.minute` 同格式）：
 * 只截到分钟（16 字符）的话，字符串比较会漏掉窗口起始那一分钟（'…T10:05' < '…T10:05:00.000Z'）。
 * ⚠️ 同一分钟重复写**取较大值**（`MAX`）：钱在局内单调递增，所以「较大值」才是更接近真值的那个 ——
 * 这样 cron 的每分钟采样与 hook 的「局末补采」（`src/shared/cash.ts`）撞在同一分钟时，
 * 就算补采晚了一步撞上「换局已清零」，也不会把好值覆盖成 0。
 */
const CASH_SNAP_ROWS_PER_STMT = 12;

export async function insertCashSnapshots(
  d1: D1Database,
  matchId: string,
  epoch: number,
  minute: string,
  rows: Array<{ steamId: string; name: string; faction: string; cash: number }>,
  updatedAt: string
): Promise<void> {
  if (!matchId || !rows.length) return;
  const minuteKey = `${minute.slice(0, 16)}:00.000Z`;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += CASH_SNAP_ROWS_PER_STMT) {
    const chunk = rows.slice(i, i + CASH_SNAP_ROWS_PER_STMT);
    const values = chunk.map(() => "(?,?,?,?,?,?,?,?)").join(",");
    const params = chunk.flatMap((r) => [
      matchId, epoch, minuteKey, r.steamId, r.name, r.faction, r.cash, updatedAt
    ]);
    stmts.push(
      d1
        .prepare(
          `INSERT INTO cash_snapshots (match_id, epoch, minute, steam_id, name, faction, cash, updated_at)
           VALUES ${values}
           ON CONFLICT(match_id, epoch, minute, steam_id)
           DO UPDATE SET name = excluded.name, faction = excluded.faction,
                         cash = MAX(cash_snapshots.cash, excluded.cash), updated_at = excluded.updated_at`
        )
        .bind(...params)
    );
  }
  await d1.batch(stmts);
}

/**
 * 【时间段赚钱统计】核心查询（**整段时间一次查完**）：对窗口 `[fromMin, toMin]` 内的
 * **每一局**、每个玩家，累加这一局里他的**正增量**（`LAG` 拿上一分钟的值比对）。
 *
 * 为什么不是「窗口末值 − 窗口初值」：
 * - 正常局内钱只增，两者**完全等价**；
 * - 但 `cash` 会在**换局时清零**（实测：epoch 换掉那一分钟还是旧局的钱、下一分钟全 0），
 *   也会因为死亡/损失回落 —— 用末值减初值就会算出**负数**（真实出现过 -9 万），
 *   而那并不是「没赚到钱」，只是计数器归零。
 * 所以只累加正的部分：这段时间赚到的钱 = 各局正增量之和。
 *
 * 返回的每行是 `(match_id, epoch, steam_id)` 粒度，调用方按 steam_id 跨局加和。
 *
 * ⚠️ 别退化成「每局查一次」：之前是按 `cashWindowMatches()` 的结果循环、一局一次 D1 往返，
 * 24 小时窗口能命中 30 局 → 30 次串行往返 → **实测 22~53 秒**、前端看起来就是「卡死」。
 * 现在一条 SQL 出全部（窗口函数 + `minute` 上的范围索引），1 秒内返回。
 */
export async function cashWindowRows(
  d1: D1Database,
  fromMin: string,
  toMin: string,
  limit = 30000
): Promise<
  Array<{
    match_id: string;
    epoch: number;
    steam_id: string;
    name: string | null;
    faction: string | null;
    earned: number;
    samples: number;
  }>
> {
  const r = await d1
    .prepare(
      `WITH s AS (
         SELECT match_id, epoch, steam_id, name, faction, minute, cash,
                LAG(cash) OVER (PARTITION BY match_id, epoch, steam_id ORDER BY minute) AS prev
         FROM cash_snapshots
         WHERE minute >= ? AND minute <= ?
       )
       SELECT match_id, epoch, steam_id,
              MAX(name)    AS name,
              MAX(faction) AS faction,
              -- 只累加「正增量」：正常局内（钱只增）与「末值 − 初值」完全等价，
              -- 但换局清零（旧局的钱 → 0）、死亡掉钱这些回落都不会再算出负数 —— 那些不是「没赚到」，
              -- 而是计数器归零/损失，不该冲减这段时间赚到的钱。
              SUM(CASE WHEN prev IS NOT NULL AND cash > prev THEN cash - prev ELSE 0 END) AS earned,
              COUNT(*) AS samples
       FROM s
       GROUP BY match_id, epoch, steam_id
       ORDER BY earned DESC
       LIMIT ?`
    )
    .bind(fromMin, toMin, limit)
    .all();
  return (r.results ?? []) as Array<{
    match_id: string;
    epoch: number;
    steam_id: string;
    name: string | null;
    faction: string | null;
    earned: number;
    samples: number;
  }>;
}

/** 时段内「有统计」的局：该局在窗口内有快照（返回每局的 epoch、首末采样分钟、参与人数） */
export async function cashWindowMatches(
  d1: D1Database,
  fromMin: string,
  toMin: string
): Promise<Array<{ match_id: string; epoch: number; first_min: string; last_min: string; players: number }>> {
  const r = await d1
    .prepare(
      `SELECT match_id, epoch, MIN(minute) AS first_min, MAX(minute) AS last_min, COUNT(DISTINCT steam_id) AS players
       FROM cash_snapshots
       WHERE minute >= ? AND minute <= ?
       GROUP BY match_id, epoch
       ORDER BY first_min DESC
       LIMIT 200`
    )
    .bind(fromMin, toMin)
    .all();
  return (r.results ?? []) as Array<{ match_id: string; epoch: number; first_min: string; last_min: string; players: number }>;
}

/** 清理过期快照（cron 每小时调一次；`days` 天前的行删掉） */
export async function pruneCashSnapshots(d1: D1Database, days: number): Promise<void> {
  // ⚠️ 必须两边都过 `datetime()`：`minute` 存的是 ISO（'2026-10-16T02:34:00.000Z'），
  // 直接和 `datetime('now','-30 days')`（'2026-09-16 02:34:00'）做字符串比较，
  // 'T'(0x54) > ' '(0x20) 会让边界那天的行永远删不掉（和 CI 里 worker_errors 那次同一个坑）。
  await d1
    .prepare(
      `DELETE FROM cash_snapshots WHERE datetime(minute) < datetime('now', '-${Math.max(1, Math.floor(days))} days')`
    )
    .run();
}

/** 取若干对局的逐人入账（给 `/cash` 页面：按局分批查询再拼接，同 `listCashSeries`）。
 *  每行带 `epoch`，调用方按 `(match_id, epoch)` 精确取用。 */
export async function listMatchCashForMatches(d1: D1Database, matchIds: string[], limit = 50000): Promise<unknown[]> {
  const ids = matchIds.filter(Boolean);
  if (!ids.length) return [];
  const out: unknown[] = [];
  for (let i = 0; i < ids.length; i += SQL_IN_CHUNK - 1) {
    const batch = ids.slice(i, i + SQL_IN_CHUNK - 1);
    const ph = batch.map(() => "?").join(",");
    const r = await d1
      .prepare(
        `SELECT match_id, epoch, map, steam_id, name, faction, cash, samples, first_seen, last_seen
         FROM match_cash
         WHERE match_id IN (${ph})
         ORDER BY cash DESC
         LIMIT ?`
      )
      .bind(...batch, limit)
      .all();
    out.push(...(r.results ?? []));
  }
  return out;
}

// ---------- Kill feed 实时事件（feed_events 表；hook 写、cron 消费） ----------

export interface FeedEventRow {
  type: string;
  eventId: string;
  steamId: string;
  playerName: string;
  matchId: string;
  players: number | null;
}

/**
 * 批量落 feed 实时事件（player_joined / player_left …）。
 *
 * `event_id` 上有 UNIQUE 索引：Nightwatch 重发同一个 POST 时 `ON CONFLICT DO NOTHING`
 * 直接丢掉，不会重复入库 → 下游游标消费也就天然幂等。单条语句只写 7 个参数，
 * 但一次 POST 可能带几十条事件 → 照 `upsertMatchCash` 的先例按 90 参数分块。
 */
const FEED_ROWS_PER_STMT = 12; // 12 行 × 7 参数 = 84，< 100

export async function insertFeedEvents(d1: D1Database, rows: FeedEventRow[]): Promise<void> {
  if (!rows.length) return;
  const at = nowIso();
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += FEED_ROWS_PER_STMT) {
    const chunk = rows.slice(i, i + FEED_ROWS_PER_STMT);
    const values = chunk.map(() => "(?,?,?,?,?,?,?)").join(",");
    const params = chunk.flatMap((r) => [
      at,
      r.type,
      r.eventId || "",
      r.steamId,
      r.playerName || "",
      r.matchId || "",
      r.players ?? null
    ]);
    stmts.push(
      d1
        .prepare(
          `INSERT INTO feed_events (at, type, event_id, steam_id, player_name, match_id, players)
           VALUES ${values}
           ON CONFLICT(type, event_id) DO NOTHING`
        )
        .bind(...params)
    );
  }
  await d1.batch(stmts);
}

/** 读 type 类型的 feed 事件（id 升序，只取 id > cursor 的），供 cron 游标消费 */
export async function listFeedEvents(
  d1: D1Database,
  type: string,
  afterId: number,
  limit = 100
): Promise<Array<{ id: number; at: string; steam_id: string; player_name: string | null; match_id: string | null; players: number | null }>> {
  const r = await d1
    .prepare(
      `SELECT id, at, steam_id, player_name, match_id, players
       FROM feed_events
       WHERE type = ? AND id > ?
       ORDER BY id ASC
       LIMIT ?`
    )
    .bind(type, afterId, limit)
    .all();
  return (r.results ?? []) as Array<{
    id: number;
    at: string;
    steam_id: string;
    player_name: string | null;
    match_id: string | null;
    players: number | null;
  }>;
}

/** 读/写 feed 消费游标（每个 type 一个 flag：`feed_cursor_player_joined` 等）。不存在 = 0 */
export async function getFeedCursor(d1: D1Database, type: string): Promise<number> {
  const v = await getFlag(d1, `feed_cursor_${type}`);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 读游标原始值（含 null），给 claimFeedCursor 的 expected 用 */
async function getFeedCursorRaw(d1: D1Database, type: string): Promise<string | null> {
  return await getFlag(d1, `feed_cursor_${type}`);
}

export async function setFeedCursor(d1: D1Database, type: string, id: number): Promise<void> {
  await setFlag(d1, `feed_cursor_${type}`, String(id));
}

/**
 * 原子推进 feed 游标（CAS）：`UPDATE flags SET value=next WHERE key=? AND value=expected`。
 * true = 抢到，这条事件归本轮处理；false = 重叠的另一轮 cron 已抢走。
 * 游标 flag 不存在时走 initFlag（INSERT ON CONFLICT DO NOTHING），插入失败 = 别人抢先初始化了。
 */
export async function claimFeedCursor(d1: D1Database, type: string, expected: number, next: number): Promise<boolean> {
  const key = `feed_cursor_${type}`;
  const expRaw = await getFeedCursorRaw(d1, type);
  // 调用方持有的 owned 与库里当前值不一致（已被并发改过）→ 本轮持有的游标已过期，直接放弃
  const cur = expRaw === null ? 0 : Number(expRaw);
  if (Number.isFinite(cur) && cur !== expected) return false;
  return await claimOrInit(d1, key, expRaw, String(next));
}

// ---------- 预留位自动调整的观测历史（`reserved_auto_log`） ----------

export interface ReservedAutoLogRow {
  online: number;
  reserved: number;
  used: number;
  idle: number;
  want: number;
  delta: number;
  reason: string;
}

/**
 * 写一行观测（**同一分钟重跑幂等**：主键是截到整分的 UTC ISO）。
 * 表很小（每分钟一行），失败不阻断主流程。
 */
export async function insertReservedAutoLog(d1: D1Database, row: ReservedAutoLogRow): Promise<void> {
  const minute = `${nowIso().slice(0, 16)}:00.000Z`;
  try {
    await d1
      .prepare(
        `INSERT INTO reserved_auto_log (minute, online, reserved, used, idle, want, delta, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(minute) DO UPDATE SET
           online = excluded.online, reserved = excluded.reserved, used = excluded.used,
           idle = excluded.idle, want = excluded.want, delta = excluded.delta, reason = excluded.reason`
      )
      .bind(minute, row.online, row.reserved, row.used, row.idle, row.want, row.delta, row.reason)
      .run();
  } catch {
    // 观测表写失败不影响调整本身
  }
}

/** 最近 N 行（新的在前），面板分页用；`offset` 为跳过多少行 */
export async function recentReservedAutoLog(d1: D1Database, limit = 10, offset = 0): Promise<unknown[]> {
  const r = await d1
    .prepare(
      `SELECT minute, online, reserved, used, idle, want, delta, reason FROM reserved_auto_log
       ORDER BY minute DESC LIMIT ? OFFSET ?`
    )
    .bind(Math.max(1, Math.min(200, Math.floor(limit))), Math.max(0, Math.floor(offset)))
    .all();
  return r.results ?? [];
}

/** 观测总行数（面板分页要算页数） */
export async function countReservedAutoLog(d1: D1Database): Promise<number> {
  const row = await d1.prepare(`SELECT COUNT(*) AS n FROM reserved_auto_log`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export interface ReservedAutoStatCell {
  weekday: number; // 1=周一 … 5=周五（**北京时间**）
  hour: number; // 0..23（北京时间）
  avgR: number; // 该「星期×小时」的平均预留位 R
  avgA: number; // 平均在线人数
  maxA: number; // 峰值在线人数
  samples: number; // 样本数（每轮观测一条）
}

/**
 * 按时段聚合观测表 → 「星期 × 小时」的平均值（面板热力图用，抄 NW insights 的 population 口径）。
 *
 * ⚠️ `minute` 是 UTC ISO 串，**先 `datetime(minute,'+8 hours')` 换成北京时间**再取星期/小时；
 * `%w` = 0(周日)…6(周六)，所以周一到周五是 1…5。时间范围两端都过 `datetime()`。
 */
export async function reservedAutoStatsByHour(d1: D1Database, days = 7): Promise<ReservedAutoStatCell[]> {
  const d = Math.max(1, Math.min(90, Math.floor(days)));
  const r = await d1
    .prepare(
      `SELECT CAST(strftime('%w', datetime(minute, '+8 hours')) AS INTEGER) AS wd,
              CAST(strftime('%H', datetime(minute, '+8 hours')) AS INTEGER) AS hr,
              AVG(reserved) AS avg_r,
              AVG(online)   AS avg_a,
              MAX(online)   AS max_a,
              COUNT(*)      AS samples
       FROM reserved_auto_log
       WHERE datetime(minute) >= datetime('now', '-${d} days')
       GROUP BY wd, hr
       ORDER BY wd, hr`
    )
    .all<{ wd: number; hr: number; avg_r: number; avg_a: number; max_a: number; samples: number }>();
  return (r.results ?? []).map((x) => ({
    weekday: Number(x.wd),
    hour: Number(x.hr),
    avgR: Number(x.avg_r) || 0,
    avgA: Number(x.avg_a) || 0,
    maxA: Number(x.max_a) || 0,
    samples: Number(x.samples) || 0
  }));
}

/** 清理老观测行（默认留 30 天）。⚠️ 两边都要过 datetime()（minute 是带 T 的 ISO 串） */
export async function pruneReservedAutoLog(d1: D1Database, days = 30): Promise<void> {
  await d1
    .prepare(`DELETE FROM reserved_auto_log WHERE datetime(minute) < datetime('now', '-${Math.max(1, Math.floor(days))} days')`)
    .run();
}

export interface ReservedSlotSnapshotRow {
  steamId: string;
  name: string;
  reason: string;
  /** 到期时间（UTC ISO）；`null` = 永久预留 */
  expiresAtUtc: string | null;
}

/** 预留位快照每行 6 个绑定参数 */
const SNAPSHOT_PARAMS_PER_ROW = 6;

/**
 * 写一批「预留位每日快照」（`reserved_slot_snapshot`：一天一人一行，含到期时间）。
 *
 * - 主键 `(snapshot_day, steam_id)` + `ON CONFLICT DO UPDATE` → 同一天重复抓（cron 重叠、失败补抓）
 *   只是覆盖，不会写出重复行；
 * - 多行 INSERT 按 D1 绑定参数上限分块（`SQL_IN_CHUNK`，见文件头注释），别一次塞几百行；
 * - 返回实际写入（含覆盖）行数。
 */
export async function insertReservedSlotSnapshot(
  d1: D1Database,
  snapshotDay: string,
  fetchedAt: string,
  rows: ReservedSlotSnapshotRow[]
): Promise<number> {
  if (rows.length === 0) return 0;
  const perChunk = Math.max(1, Math.floor(SQL_IN_CHUNK / SNAPSHOT_PARAMS_PER_ROW));
  let written = 0;
  for (let i = 0; i < rows.length; i += perChunk) {
    const chunk = rows.slice(i, i + perChunk);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
    const params: unknown[] = [];
    for (const r of chunk) {
      params.push(snapshotDay, r.steamId, r.name, r.reason, r.expiresAtUtc, fetchedAt);
    }
    const res = await d1
      .prepare(
        `INSERT INTO reserved_slot_snapshot (snapshot_day, steam_id, name, reason, expires_at_utc, fetched_at)
         VALUES ${placeholders}
         ON CONFLICT(snapshot_day, steam_id) DO UPDATE SET
           name = excluded.name, reason = excluded.reason,
           expires_at_utc = excluded.expires_at_utc, fetched_at = excluded.fetched_at`
      )
      .bind(...params)
      .run();
    written += res.meta?.changes ?? 0;
  }
  return written;
}

/**
 * 清理老的每日快照（保留最近 `days` 天）。
 * `snapshot_day` 是纯日期串 `YYYY-MM-DD`（UTC），可以直接和 `date()` 的返回值做字符串比较。
 */
export async function pruneReservedSlotSnapshot(d1: D1Database, days = 180): Promise<void> {
  const d = Math.max(1, Math.floor(days));
  await d1.prepare(`DELETE FROM reserved_slot_snapshot WHERE snapshot_day < date('now', '-${d} days')`).run();
}

/**
 * 某天（**北京日期** `YYYY-MM-DD`）是否已经有预留位快照行。
 * 用途：`flags.reserved_snapshot_state` 被清掉/丢写时的兜底 —— 库里已有当天数据就不必再打 NW。
 */
export async function hasReservedSlotSnapshot(d1: D1Database, snapshotDay: string): Promise<boolean> {
  const r = await d1
    .prepare(`SELECT 1 AS x FROM reserved_slot_snapshot WHERE snapshot_day = ? LIMIT 1`)
    .bind(snapshotDay)
    .first();
  return !!r;
}

