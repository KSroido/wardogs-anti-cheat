// 每日预留位赠送（reserved slot）
//
// 规则（见 config.ts）：
//   1) **北京时间处于暖服时段** reservedGrantWindowStartHour~24:00（默认 12:00 起）才启动；
//      00:00~11:59 直接返回，不消耗当天额度（避免夜里零星几个挂机的人把下午的额度先用了）；
//   2) 在线人数 < reservedGrantPlayerLimit（默认 20，人少/暖服）时启动；
//   3) 给「进服时长 ≥ reservedGrantMinMinutes（默认 5 分钟）」的在线玩家，
//      额外叠加 reservedGrantDays（默认 2）天预留位；
//   4) 每人每天只赠一次（记录在 D1 flag reserved_daily_grants，失败不记录、下分钟重试）。
//
// ⚠️ 关键：Nightwatch 的 POST /reserved-slots 是**覆盖**语义 —— 直接发「2 天」会把玩家已有的
// 预留时间**缩短**（原本还剩 9 天 → 变成 2 天）。所以必须先 GET 现有剩余到期时间，
// 取 base = max(剩余到期, 现在)，再写 base + 2 天（9 + 2 = 11 天）覆盖回去。
// 已经是**永久**预留（expiresAtUtc 为空）的人跳过不动，避免把永久降级成 2 天。
//
// 进服时长来自 Nightwatch 服务端日志的 `join` 事件（`GET /api/server-log?kind=join`），
// 取每个 steamId 最近一次 join 的时间；查不到就跳过（不凭猜测发放）。

import { CONFIG } from "./config";
import * as db from "./db";
import { getServerLog, reservedSlots, setReservedSlot } from "./rcon";
import type { Env } from "./types";
import type { PlayerInfo } from "./util";

/** 每人每天已赠送记录：{ "2026-10-04": ["765...", ...] }（只保留当天） */
const GRANTS_KEY = "reserved_daily_grants";

const DAY_MS = 86_400_000;

/** 今天日期（东八区），用于「每人每天只赠一次」 */
function todayCst(now: number): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

/** 北京时间的小时数（0..23），用于暖服时段判断 */
function cstHour(now: number): number {
  return new Date(now + 8 * 3600_000).getUTCHours();
}

/** 是否处于暖服时段（[reservedGrantWindowStartHour, 24)），不在则不消耗当天额度 */
function inGrantWindow(now: number): boolean {
  const start = Math.min(23, Math.max(0, Math.trunc(CONFIG.reservedGrantWindowStartHour)));
  return cstHour(now) >= start;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

interface ReservedRow {
  expiresAtUtc: string | null;
}

/** 解析 GET /reserved-slots → Map<steamId, {expiresAtUtc}> */
function parseReserved(data: unknown): Map<string, ReservedRow> {
  const out = new Map<string, ReservedRow>();
  if (data == null || typeof data !== "object") return out;
  const o = data as Record<string, unknown>;
  const arr = (o.reservedSlots ?? o.ReservedSlots ?? o.items ?? o.Items) as unknown;
  if (!Array.isArray(arr)) return out;
  for (const raw of arr) {
    if (raw == null || typeof raw !== "object") continue;
    // 可能是对象，也可能直接是 steamid 字符串
    if (typeof raw === "string") {
      out.set(raw.trim(), { expiresAtUtc: null });
      continue;
    }
    const it = raw as Record<string, unknown>;
    const steamId = str(it.steamId ?? it.SteamId ?? it.steamID ?? it.id);
    if (!steamId) continue;
    const exp = str(it.expiresAtUtc ?? it.ExpiresAtUtc);
    out.set(steamId, { expiresAtUtc: exp || null });
  }
  return out;
}

/** 在线玩家最近一次 `join` 的时间（epoch ms）：Map<steamId, at> */
async function onlineJoinTimes(env: Env): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const res = await getServerLog(env, { kind: "join", take: 100 });
  if (!res.ok) return map;
  const o = res.data as Record<string, unknown> | null;
  const items = o && Array.isArray(o.items) ? (o.items as Array<Record<string, unknown>>) : [];
  for (const it of items) {
    const steamId = str(it.steamId ?? it.SteamId);
    const at = Date.parse(str(it.at ?? it.At));
    if (!steamId || !Number.isFinite(at)) continue;
    const prev = map.get(steamId);
    if (prev === undefined || at > prev) map.set(steamId, at);
  }
  return map;
}

/** 读取「今天已赠送」名单，顺便清掉过期日期 */
async function loadDone(env: Env, today: string): Promise<Set<string>> {
  const raw = await db.getFlag(env.DB, GRANTS_KEY);
  let parsed: Record<string, unknown> = {};
  try {
    const v = raw ? JSON.parse(raw) : {};
    if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const list = parsed[today];
  return new Set(Array.isArray(list) ? list.map((x) => str(x)).filter(Boolean) : []);
}

async function saveDone(env: Env, today: string, done: Set<string>): Promise<void> {
  await db.setFlag(env.DB, GRANTS_KEY, JSON.stringify({ [today]: [...done] }));
}

/**
 * 每分钟调用（cron）：在线人数 < 上限时，给进服够久的在线玩家叠加预留位天数。
 * 与满人无关。
 */
export async function dailyReservedSlots(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.reservedGrantEnabled) return;
  if ((await db.getFlag(env.DB, "reserved_grant")) === "0") return;

  // 暖服时段：北京时间 00:00~reservedGrantWindowStartHour（默认 12:00）不赠，也不消耗当天额度
  if (!inGrantWindow(Date.now())) return;

  // 人数条件：必须「有人且少于上限」（0 人时没有任何在线玩家可赠）
  if (list.length === 0 || list.length >= CONFIG.reservedGrantPlayerLimit) return;

  const now = Date.now();
  const today = todayCst(now);
  const done = await loadDone(env, today);
  const pending = done.size > 0; // 今天已经赠过 → 说明有旧日期需要清理

  // 已符合条件（进服够久）且今天还没赠过的人
  const minMs = Math.max(0, CONFIG.reservedGrantMinMinutes) * 60_000;
  const joinAt = await onlineJoinTimes(env);
  const eligible = list.filter((p) => {
    if (!p.steamId || done.has(p.steamId)) return false;
    const at = joinAt.get(p.steamId);
    return at !== undefined && now - at >= minMs;
  });

  if (eligible.length === 0) {
    if (pending) await saveDone(env, today, done); // 只为清旧日期
    return;
  }

  // 读现有预留位，算「剩余时间 + N 天」
  const rr = await reservedSlots(env);
  if (!rr.ok) {
    await db.logError(env.DB, "reserved", `list failed: ${rr.status}`);
    return;
  }
  const current = parseReserved(rr.data);

  const days = Math.max(0, CONFIG.reservedGrantDays);
  const added: string[] = [];
  let skippedPermanent = 0;

  for (const p of eligible) {
    const row = current.get(p.steamId);
    const existing = row?.expiresAtUtc ? Date.parse(row.expiresAtUtc) : NaN;

    // 已经是永久预留（或到期时间读不出来）→ 不动，避免把永久降级成 N 天
    if (row && (!row.expiresAtUtc || !Number.isFinite(existing))) {
      skippedPermanent++;
      continue;
    }

    // 覆盖语义的关键：base 取「剩余到期」和「现在」的较大者，再 +N 天
    const base = Number.isFinite(existing) && existing > now ? existing : now;
    const next = new Date(base + days * DAY_MS).toISOString();
    const r = await setReservedSlot(env, p.steamId, p.name, next, CONFIG.reservedGrantReason);
    if (r.ok) {
      added.push(p.steamId);
      done.add(p.steamId);
    } else {
      // 失败不记录 → 下分钟自动重试
      await db.logError(env.DB, "reserved", `set ${p.steamId} -> ${next} failed: ${r.status}`);
    }
  }

  if (added.length > 0 || pending) await saveDone(env, today, done);
  console.log(
    `[reserved] +${days}d x${added.length} (skipped permanent=${skippedPermanent})` +
      ` players=${list.length}/${CONFIG.reservedGrantPlayerLimit} eligible=${eligible.length}`
  );
}