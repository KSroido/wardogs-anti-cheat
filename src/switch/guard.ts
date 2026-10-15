// 换边守卫：监测 server-log 的 `switch` 事件（**玩家自己**换边），自动调用 changeFaction 换回 previousFaction，
// 并私聊对方 `switchGuardNotice`（默认「禁止换边」）。
//
// 跳过：
//   - `cause=staff` 或带 `actor` 的（管理员手动换队 / 自动平衡 / **我们自己的换回**）——避免和自动平衡打架、也避免自己换回自己造成死循环；
//   - 白名单（Kinja `whitelist`）/ Steam 风险白名单（`steamWhitelist`）/ VIP（`vipList`）；
//   - 没有 `previousFaction`、或 `previousFaction === faction` 的。
//
// 三种「允许换边」的情况（都不换回，但都推进游标、之后不回溯）：
//   - **开局保护**：`/status` 的 `matchSeconds < switchGuardGraceSeconds`（默认 600s = 开局 10 分钟）→ 静默放行；
//   - **低人数保护**：`/status` 的 `players.current <= switchGuardLowPopMaxPlayers`（默认 50）→ 放行，但**私聊换边的人**
//     `switchGuardLowPopNotice`（「人数大于50人后禁止换边」）；
//   - **每局换队额度**：`match` 号变化后每人可换 `switchGuardPerMatchAllowance`（默认 1）次，按 `flags.current_match` 记账
//     → **match 之间不继承**（换局清零）。
//
// 去重/并发（与 join.ts / leave.ts 同款）：游标 flags.switch_cursor **逐条原子推进** + 事件 id 精确去重，
// 首次运行只落游标、不回补历史；重叠的两轮 cron 只有一个能处理同一批事件。
//
// ⚠️ cron 最小粒度 1 分钟 → 玩家换边后最多约 60 秒才被换回。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { changeFaction, getServerLog, getStatus, whisper } from "../shared/rcon";
import type { Env } from "../shared/types";
import { extractPlayerCount } from "../shared/util";

interface SwitchEvent {
  id: string;
  at: string;
  steamId: string;
  playerName: string;
  /** 换边后的队 */
  faction: string;
  /** 换边前的队（= 要换回的队） */
  previousFaction: string;
  /** 事件原因：`staff` = 管理员/自动平衡（含我们自己的换回）发起 */
  cause: string;
  /** 发起人：管理员/自动平衡换队时有值（如 ksroido），玩家自己换边为空 */
  actor: string;
}

interface Cursor {
  id: string;
  at: string;
}

const CURSOR_KEY = "switch_cursor";
/** 心跳：每轮守卫都写，CI 用它确认这条链路在跑（无论由 cron 还是 service binding 驱动） */
const HEARTBEAT_KEY = "switch_heartbeat";
/** 每个 steamId 上次「换回」时间（毫秒），安全网冷却用 */
const LAST_REVERT_KEY = "switch_last_revert";
/** 每个 steamId 上次「低人数换边提示」时间（毫秒），提示节流用 */
const LAST_NOTICE_KEY = "switch_last_notice";
/** 每局换队额度的记账：`{ "<matchId>": { "<steamId>": 已用次数 } }`（按 match 分桶 → 换局不继承） */
const PER_MATCH_KEY = "switch_match_used";

function str(v: unknown): string {
  if (typeof v === "string") return v;
  return v == null ? "" : String(v);
}

/** 解析 server-log 里 kind=switch 的事件（按时间升序、同 id 去重）。返回 null = 响应不可信。 */
function extractSwitchEvents(data: unknown): SwitchEvent[] | null {
  if (data == null || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const items = o.items ?? o.Items;
  if (!Array.isArray(items)) return null;

  const out: SwitchEvent[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (raw == null || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    if (str(it.kind ?? it.Kind).toLowerCase() !== "switch") continue;
    const steamId = str(it.steamId ?? it.SteamId);
    const at = str(it.at ?? it.At);
    if (!steamId || !at) continue;
    const id = str(it.id ?? it.Id);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push({
      id,
      at,
      steamId,
      playerName: str(it.playerName ?? it.PlayerName),
      faction: str(it.faction ?? it.Faction),
      previousFaction: str(it.previousFaction ?? it.PreviousFaction),
      cause: str(it.cause ?? it.Cause),
      actor: str(it.actor ?? it.Actor)
    });
  }
  out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return out;
}

/** 兼容旧格式：cursor 可能是纯 at 字符串或 {id,at} JSON。 */
function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  if (raw.trim().startsWith("{")) {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const at = str(o.at);
      if (!at) return null;
      return { id: str(o.id), at };
    } catch {
      return null;
    }
  }
  return { id: "", at: raw };
}

/** 解析冷却表 { steamId: 毫秒 } */
function parseSent(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function cursorTime(c: Cursor): number {
  const t = Date.parse(c.at);
  return Number.isFinite(t) ? t : 0;
}

/** 豁免换边检测：业力白名单 / Steam 风险白名单（两者都自动并入赞助商 vipList+welcomeList） */
function exempt(steamId: string): boolean {
  return db.getExemptList("whitelist").includes(steamId) || db.getExemptList("steamWhitelist").includes(steamId);
}

/** 从 `/status` 响应里取 `matchSeconds`（对局已进行秒数）；没有/非法返回 null */
function statusMatchSeconds(data: unknown): number | null {
  if (data == null || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const n = Number(o.matchSeconds ?? o.MatchSeconds);
  return Number.isFinite(n) ? n : null;
}

/** 每分钟调用：把**新的**玩家自己换边事件换回 previousFaction。 */
export async function switchGuard(env: Env): Promise<void> {
  // 心跳：每轮都写（cron 或 service binding 驱动都会走到这里），CI 用它确认链路活着
  await db.setFlag(env.DB, HEARTBEAT_KEY, String(Date.now()));
  // 刷新 D1 设置（白名单等），供本轮的 exempt() 同步读取
  await db.refreshSettings(env.DB);

  if (!CONFIG.switchGuardEnabled) return;
  if ((await db.getFlag(env.DB, "switch_guard")) === "0") return;

  const res = await getServerLog(env, { kind: "switch", take: 100 });
  if (!res.ok) return; // 响应不可信 → 不动游标，下轮重试
  const events = extractSwitchEvents(res.data);
  if (!events) return;
  if (events.length === 0) return;

  const newest = events[events.length - 1];
  const cursorRaw = await db.getFlag(env.DB, CURSOR_KEY);
  const cursor = parseCursor(cursorRaw);
  if (!cursorRaw || !cursor) {
    // 首次运行：只落游标、不回补历史（避免上线瞬间把历史换边全刷一遍）
    const seed = JSON.stringify({ id: newest.id, at: newest.at });
    // initFlag 只在行不存在时写入；老版脏数据解析不出时退回无条件写
    if (!(await db.initFlag(env.DB, CURSOR_KEY, seed))) await db.setFlag(env.DB, CURSOR_KEY, seed);
    return;
  }

  const newestT = Date.parse(newest.at);
  const cursorT = cursorTime(cursor);
  // ① 事件 id 精确去重：最新事件就是上轮处理过的那条 → 无新事件
  if (newest.id && cursor.id && newest.id === cursor.id) return;
  // ② 时间兜底
  if (Number.isFinite(newestT) && newestT <= cursorT) return;

  // 找出「比游标更新」的起点：优先用 id 定位，找不到再按时间挑
  let start: number;
  const cursorIdx = cursor.id ? events.findIndex((e) => e.id === cursor.id) : -1;
  if (cursorIdx >= 0) {
    start = cursorIdx + 1;
  } else {
    const idx = events.findIndex((e) => Date.parse(e.at) > cursorT);
    start = idx >= 0 ? idx : events.length;
  }

  const now = Date.now();
  const cooldownMs = Math.max(0, CONFIG.switchGuardRevertCooldownSeconds) * 1000;
  const cap = Math.max(0, Math.floor(CONFIG.switchGuardMaxPerRun));
  const msg = CONFIG.switchGuardNotice.trim();
  const lowPopMsg = CONFIG.switchGuardLowPopNotice.trim();
  const last = parseSent(await db.getFlag(env.DB, LAST_REVERT_KEY));
  const lastNotice = parseSent(await db.getFlag(env.DB, LAST_NOTICE_KEY));
  let dirty = false;
  let noticeDirty = false;
  let moved = 0;

  // 开局保护 / 低人数保护：都允许自由换边（只是不换回），游标照常推进 → 之后不会补换。
  // 一次 /status 同时拿 matchSeconds 和 players.current。
  let grace = false;
  let lowPop = false;
  if (CONFIG.switchGuardGraceSeconds > 0 || CONFIG.switchGuardLowPopMaxPlayers > 0) {
    const st = await getStatus(env);
    if (st.ok) {
      if (CONFIG.switchGuardGraceSeconds > 0) {
        const ms = statusMatchSeconds(st.data);
        if (ms !== null && ms < CONFIG.switchGuardGraceSeconds) grace = true;
      }
      if (CONFIG.switchGuardLowPopMaxPlayers > 0) {
        const n = extractPlayerCount(st.data);
        if (n <= CONFIG.switchGuardLowPopMaxPlayers) lowPop = true;
      }
    }
    if (grace) console.log(`[switch] 开局保护：matchSeconds < ${CONFIG.switchGuardGraceSeconds}s，本轮不换回`);
    if (lowPop) console.log(`[switch] 低人数保护：在线 <= ${CONFIG.switchGuardLowPopMaxPlayers}，本轮不换回（只提示）`);
  }

  // 每局换队额度：match 号变化后每人可换 N 次；按 **match_epoch**（hook 收到 match_state 换局时 +1）
  // 分桶记账 → **局与局之间不继承**。⚠️ 不能按 matchId 分桶：Season 2 同图多局共用 matchId，
  // 按 matchId 记账等于永远不清零（2026-10-15 实测 15:28 PostMatch → 15:29 新局 matchId 未变）。
  const perMatch = Math.max(0, Math.floor(CONFIG.switchGuardPerMatchAllowance));
  const matchEpoch = (await db.getFlag(env.DB, "match_epoch")) || "0";
  let usedMap: Record<string, Record<string, number>> = {};
  try {
    const raw = await db.getFlag(env.DB, PER_MATCH_KEY);
    const v = raw ? JSON.parse(raw) : null;
    if (v && typeof v === "object" && !Array.isArray(v)) usedMap = v as Record<string, Record<string, number>>;
  } catch {
    usedMap = {};
  }
  // 换局（或首次见到）：只保留当前 epoch 的桶，上一局的记账直接丢弃
  const usedCounts: Record<string, number> =
    matchEpoch && usedMap[matchEpoch] && typeof usedMap[matchEpoch] === "object" ? { ...usedMap[matchEpoch] } : {};
  let usedDirty = false;

  // 游标**逐条原子推进**：处理一条之前先把 flag 从「本轮读到的值」改成「这条事件」，抢到才处理。
  let owned: string = cursorRaw;
  for (let i = start; i < events.length; i++) {
    const e = events[i];
    if (cap > 0 && moved >= cap) break; // 超单轮上限：本轮到此，剩余下轮继续（不推进游标）

    const value = JSON.stringify({ id: e.id, at: e.at });
    if (!(await db.claimOrInit(env.DB, CURSOR_KEY, owned, value))) break; // 丢锁 → 另一轮在处理同一批
    owned = value;

    // 开局保护：游标已推进（不会补换），但本轮不换回
    if (grace) continue;

    // 管理员 / 自动平衡 / **我们自己的换回**：不处理（否则死循环）
    if (e.cause.toLowerCase() === "staff" || e.actor) continue;
    // 白名单 / VIP：不处理
    if (exempt(e.steamId)) continue;
    // 没有可换回的队，或本来就等于当前队
    if (!e.previousFaction || e.previousFaction === e.faction) continue;

    // 低人数保护：不换回，但**私聊换边的人**一条提示（同人按冷却节流，避免刷屏）
    if (lowPop) {
      if (lowPopMsg && (cooldownMs <= 0 || now - (lastNotice[e.steamId] ?? 0) >= cooldownMs)) {
        const w = await whisper(env, e.steamId, lowPopMsg);
        if (w.ok) {
          lastNotice[e.steamId] = now;
          noticeDirty = true;
          console.log(`[switch] 低人数提示 ${e.playerName} (${e.steamId})`);
        } else {
          console.log(`[switch] lowpop notice ${e.steamId} failed: ${w.status}`);
        }
      }
      continue;
    }

    // 每局换队额度：本局还没用满 → 放行（不换回），记一次；用满后再换就换回
    if (perMatch > 0 && matchEpoch && (usedCounts[e.steamId] ?? 0) < perMatch) {
      usedCounts[e.steamId] = (usedCounts[e.steamId] ?? 0) + 1;
      usedDirty = true;
      console.log(`[switch] 每局换队额度 ${e.playerName} (${e.steamId}) epoch=${matchEpoch} used=${usedCounts[e.steamId]}/${perMatch}`);
      continue;
    }

    // 安全网冷却：同一玩家短时间内不重复换回
    if (cooldownMs > 0 && now - (last[e.steamId] ?? 0) < cooldownMs) continue;

    const r = await changeFaction(env, e.steamId, e.previousFaction);
    if (r.ok) {
      moved++;
      last[e.steamId] = now;
      dirty = true;
      console.log(`[switch] revert ${e.playerName} (${e.steamId}) ${e.faction}->${e.previousFaction}`);
      if (msg) {
        const w = await whisper(env, e.steamId, msg);
        // 私聊只是提醒，失败仅记日志（不写 worker_errors：玩家可能已下线，这属于常态）
        if (!w.ok) console.log(`[switch] notice ${e.steamId} failed: ${w.status}`);
      }
    } else {
      await db.logError(env.DB, "switch", `revert ${e.steamId} -> ${e.previousFaction} failed: ${r.status}`);
    }
  }

  if (dirty) await db.setFlag(env.DB, LAST_REVERT_KEY, JSON.stringify(last));
  if (noticeDirty) await db.setFlag(env.DB, LAST_NOTICE_KEY, JSON.stringify(lastNotice));
  if (usedDirty && matchEpoch) {
    usedMap = { [matchEpoch]: usedCounts }; // 只留当前局（epoch 桶），丢掉旧局的（不继承）
    await db.setFlag(env.DB, PER_MATCH_KEY, JSON.stringify(usedMap));
  }
  if (moved > 0) console.log(`[switch] reverted ${moved} player(s)`);
}
