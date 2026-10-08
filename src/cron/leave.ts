// 管理员下线提醒：监测指定 steamId 的「下线(leave)」事件，检测到就全服播报。
//
// ⚠️ 当前**默认关闭**（`CONFIG.adminLeaveEnabled=false`）；运行时还可用 D1 flag `admin_leave=0` 强制关闭。
//
// 去重三层（和 join.ts 的 pick(team) 事件同源，保证「一个 leave 只播一次」）：
//   ① 游标 flags.leave_cursor **逐条原子推进** + 事件 id 精确去重 —— 同一事件绝不重复处理，
//      日志不刷新也不会重播；
//   ② 同一次返回窗口内按事件 id 去重（防日志里出现重复项）；
//   ③ 同一玩家冷却 flags.leave_last_sent（adminLeaveRepeatGuardMinutes）—— 一次下线可能
//      产生多条 id 不同的 leave 事件时，合并成只播一次。
//
// 首次运行只落游标、**不回补历史**（避免 Worker 重启/首次上线时把历史下线事件一次性刷屏）。
// 只播报 adminLeaveWatch 名单里的 steamId；其它人的 leave 只推进游标。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, getServerLog } from "../shared/rcon";
import type { Env } from "../shared/types";

interface LeaveEvent {
  id: string;
  at: string;
  steamId: string;
}

interface Cursor {
  id: string;
  at: string;
}

const CURSOR_KEY = "leave_cursor";
/** 每个 steamId 上次「下线播报」时间（毫秒），用于冷却去重 */
const SENT_KEY = "leave_last_sent";

function str(v: unknown): string {
  if (typeof v === "string") return v;
  return v == null ? "" : String(v);
}

/** 解析 /api/server-log 响应里 kind=leave 的事件（按时间升序、同 id 去重）。返回 null = 响应不可信。 */
function extractLeaveEvents(data: unknown): LeaveEvent[] | null {
  if (data == null || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const items = o.items ?? o.Items;
  if (!Array.isArray(items)) return null;

  const out: LeaveEvent[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (raw == null || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    if (str(it.kind ?? it.Kind).toLowerCase() !== "leave") continue;
    const steamId = str(it.steamId ?? it.SteamId);
    const at = str(it.at ?? it.At);
    if (!steamId || !at) continue;
    const id = str(it.id ?? it.Id);
    if (id) {
      if (seen.has(id)) continue; // 同一次返回里重复的同 id 只算一条
      seen.add(id);
    }
    out.push({ id, at, steamId });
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

/** 每分钟调用（cron）：把**新的** leave 事件里属于 adminLeaveWatch 的玩家转成全服播报。 */
export async function leavePoll(env: Env): Promise<void> {
  // 开关（编译期 adminLeaveEnabled 默认关；运行时 flag `admin_leave=0` 再强制关）
  if (!CONFIG.adminLeaveEnabled) return;
  if ((await db.getFlag(env.DB, "admin_leave")) === "0") return;

  const watch = db.getList("adminLeaveWatch");
  const msg = CONFIG.adminLeaveAnnounce.trim();
  if (watch.length === 0 || !msg) return;

  const res = await getServerLog(env, { kind: "leave", take: 100 });
  if (!res.ok) return; // 响应不可信 → 不动游标，下轮重试
  const events = extractLeaveEvents(res.data);
  if (!events) return;
  if (events.length === 0) return;

  const newest = events[events.length - 1];
  const cursorRaw = await db.getFlag(env.DB, CURSOR_KEY);
  const cursor = parseCursor(cursorRaw);
  if (!cursorRaw || !cursor) {
    // 首次运行：只落游标、不回补历史
    const seed = JSON.stringify({ id: newest.id, at: newest.at });
    if (!(await db.initFlag(env.DB, CURSOR_KEY, seed))) await db.setFlag(env.DB, CURSOR_KEY, seed);
    return;
  }

  const newestT = Date.parse(newest.at);
  const cursorT = cursorTime(cursor);
  // ① 事件 id 精确去重：最新事件就是上轮处理过的那条 → 无新事件
  if (newest.id && cursor.id && newest.id === cursor.id) return;
  // ② 时间兜底：最新事件不比游标新 → 无新事件
  if (Number.isFinite(newestT) && newestT <= cursorT) return;

  // 找出「比游标更新」的起点：优先用 id 在窗口内定位，找不到再按时间挑
  let start: number;
  const cursorIdx = cursor.id ? events.findIndex((e) => e.id === cursor.id) : -1;
  if (cursorIdx >= 0) {
    start = cursorIdx + 1;
  } else {
    const idx = events.findIndex((e) => Date.parse(e.at) > cursorT);
    start = idx >= 0 ? idx : events.length;
  }

  const now = Date.now();
  const watchSet = new Set(watch);
  const guardMs = Math.max(0, CONFIG.adminLeaveRepeatGuardMinutes) * 60_000;
  const sent = parseSent(await db.getFlag(env.DB, SENT_KEY));
  let dirty = false;

  // 游标**逐条原子推进**：处理一条之前先把 flag 从「本轮读到的值」改成「这条事件」，
  // 抢到才处理。重叠的两轮 cron 只有一个能拿到同一批事件，不会播两遍。
  let owned: string = cursorRaw;
  for (let i = start; i < events.length; i++) {
    const e = events[i];
    const value = JSON.stringify({ id: e.id, at: e.at });
    if (!(await db.claimOrInit(env.DB, CURSOR_KEY, owned, value))) break; // 丢锁 → 另一轮在处理同一批
    owned = value;

    if (!watchSet.has(e.steamId)) continue; // 只播报名单内的人
    // ③ 同一玩家冷却：一次下线可能产生多条 leave 事件 → 窗口内只播一次
    if (guardMs > 0 && now - (sent[e.steamId] ?? 0) < guardMs) continue;

    const b = await broadcast(env, msg);
    if (b.ok) {
      sent[e.steamId] = now;
      dirty = true;
      console.log(`[leave] watched ${e.steamId} left -> announced`);
    } else {
      await db.logError(env.DB, "leave", `admin-leave broadcast failed: ${b.status}`);
    }
  }

  // 冷却表落盘（只在本轮真播出去时写）
  if (dirty) await db.setFlag(env.DB, SENT_KEY, JSON.stringify(sent));
}
