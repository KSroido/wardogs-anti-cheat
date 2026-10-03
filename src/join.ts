// 进服私聊：读取 Nightwatch「Join & team log」里的 join 事件，给每个新进服的玩家单独发一句悄悄话。
//
// 为什么用 join 事件而不是轮询玩家列表：
//   列表轮询每分钟一次，玩家进得快、走得快时会被整个漏掉；join 事件是服务端权威日志。
//
// 去重两把锁：
//   1) join_cursor     —— 记录已处理到的最新 join 时间，只处理比它新的事件；
//   2) join_last_sent  —— 每个 steamId 的最近发送时间，冷却期内不重复发（防换图/重连刷屏）。

import { CONFIG } from "./config";
import * as db from "./db";
import { getServerLog, whisper } from "./rcon";
import type { Env } from "./types";

interface JoinEvent {
  at: string;
  steamId: string;
}

const CURSOR_KEY = "join_cursor";
const SENT_KEY = "join_last_sent";

/** 解析 /api/server-log 响应里的 join 事件（按时间升序）。返回 null = 响应不可信，调用方别动游标。 */
function extractJoins(data: unknown): JoinEvent[] | null {
  if (data == null || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const items = o.items ?? o.Items;
  if (!Array.isArray(items)) return null;

  const out: JoinEvent[] = [];
  for (const raw of items) {
    if (raw == null || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    const kind = String(it.kind ?? it.Kind ?? "").toLowerCase();
    if (kind !== "join") continue;
    const steamId = String(it.steamId ?? it.SteamId ?? "");
    const at = String(it.at ?? it.At ?? "");
    if (!steamId || !at) continue;
    out.push({ at, steamId });
  }
  // 升序：先发生的先进服消息先发
  out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return out;
}

function parseSent(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** 每分钟：把新的 join 事件变成逐人私聊。响应不可信时保持游标原样，下轮重试。 */
export async function joinPoll(env: Env): Promise<void> {
  if (!CONFIG.joinMessageEnabled || !CONFIG.joinMessage.trim()) return;

  const res = await getServerLog(env, { kind: "join", take: 100 });
  const joins = extractJoins(res.data);
  if (!joins) return;

  const newestAt = joins.length ? joins[joins.length - 1].at : null;
  const cursorRaw = await db.getFlag(env.DB, CURSOR_KEY);
  const cursor = cursorRaw ? Date.parse(cursorRaw) : NaN;

  // 首次运行：只落游标，不回补历史（避免给当前在线的人一次性刷屏）
  if (!Number.isFinite(cursor)) {
    if (newestAt) await db.setFlag(env.DB, CURSOR_KEY, newestAt);
    return;
  }

  const now = Date.now();
  const cooldownMs = CONFIG.joinMessageCooldownMinutes * 60_000;
  const maxAgeMs = CONFIG.joinMessageMaxAgeMinutes * 60_000;
  const sent = parseSent(await db.getFlag(env.DB, SENT_KEY));

  for (const j of joins) {
    const t = Date.parse(j.at);
    if (!Number.isFinite(t) || t <= cursor) continue; // 已处理过
    if (maxAgeMs > 0 && now - t > maxAgeMs) continue; // 太旧不补发（游标照样推进）
    if (cooldownMs > 0 && now - (sent[j.steamId] ?? 0) < cooldownMs) continue; // 冷却窗口内
    const r = await whisper(env, j.steamId, CONFIG.joinMessage);
    if (r.ok) sent[j.steamId] = now;
  }

  // 清理冷却表：只保留还在冷却窗口内的记录（至少留 1 小时）
  if (Object.keys(sent).length) {
    const keepMs = Math.max(cooldownMs, 60 * 60_000);
    const pruned: Record<string, number> = {};
    for (const [id, ts] of Object.entries(sent)) {
      if (now - ts <= keepMs) pruned[id] = ts;
    }
    await db.setFlag(env.DB, SENT_KEY, JSON.stringify(pruned));
  }

  if (newestAt) {
    const newestT = Date.parse(newestAt);
    if (Number.isFinite(newestT) && newestT > cursor) {
      await db.setFlag(env.DB, CURSOR_KEY, newestAt);
    }
  }
}
