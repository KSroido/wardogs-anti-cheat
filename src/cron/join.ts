// 进服私聊：读取 Nightwatch 日志里的 team（加载后选队，UI 显示为 Picked）与 switch（换边）事件，
// 给玩家单独发一句悄悄话。这样每次游戏加载完（选队）以及换边都会收到规则（**不用 join 事件**）。
// 例外：永久赞助商（VIP，vipList）不发私聊规则，只发全服欢迎广播。
//
// 为什么用服务端日志事件而不是轮询玩家列表：
//   列表轮询每分钟一次，玩家进得快、走得快时会被整个漏掉；日志事件是服务端权威记录。
//
// 关键前提：这份日志**不保证会刷新**（可能长时间返回同一批最新事件，或最新一条一直不变）。
//   所以去重不能只看「时间新」，必须用事件 id 精确去重，否则会一直给最后进服的人重发：
//   - join_cursor    记录「上一条已处理事件」的 {id, at}。若本轮最新事件 id 与它相同，
//                    说明没有任何新事件，直接返回；游标**逐条原子推进**（claimFlag），
//                    重叠的两轮 cron 只有一个能抢到同一批事件，不会发两遍；
//   - join_last_sent 每个 steamId 的最近发送时间（可选冷却，默认 0 = 每次都发）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, getServerLog, whisper } from "../shared/rcon";
import type { Env } from "../shared/types";
import { claimWelcome, vipWelcomeText, welcomeText } from "../shared/welcome";

interface JoinEvent {
  id: string;
  at: string;
  steamId: string;
  playerName: string;
  kind: string;
  /** 事件原因：`staff`=管理员（含自动平衡）发起的换队，不触发玩家私聊规则 */
  cause: string;
}

interface Cursor {
  id: string;
  at: string;
}

const CURSOR_KEY = "join_cursor";
const SENT_KEY = "join_last_sent";
/** 暖服提示「每人每天一次」的已发名单：{ "2026-10-05": ["765...", ...] } */
const TIP_SENT_KEY = "warmup_tip_sent";

/** 东八区当天日期（暖服提示去重用） */
function todayCst(now: number): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

async function loadTipSent(env: Env, today: string): Promise<Set<string>> {
  try {
    const raw = await db.getFlag(env.DB, TIP_SENT_KEY);
    const v = raw ? JSON.parse(raw) : null;
    const list = v && typeof v === "object" ? (v as Record<string, unknown>)[today] : null;
    return new Set(Array.isArray(list) ? list.map((x) => str(x)).filter(Boolean) : []);
  } catch {
    return new Set<string>();
  }
}

async function saveTipSent(env: Env, today: string, sent: Set<string>): Promise<void> {
  // 只留今天这份（昨天的没必要留）
  await db.setFlag(env.DB, TIP_SENT_KEY, JSON.stringify({ [today]: [...sent] }));
}

function str(v: unknown): string {
  if (typeof v === "string") return v;
  return v == null ? "" : String(v);
}

/** 解析 /api/server-log 响应里指定 kind 的事件（按时间升序）。返回 null = 响应不可信，调用方别动游标。 */
function extractEvents(data: unknown, kind: string): JoinEvent[] | null {
  if (data == null || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const items = o.items ?? o.Items;
  if (!Array.isArray(items)) return null;

  const want = kind.toLowerCase();
  const out: JoinEvent[] = [];
  for (const raw of items) {
    if (raw == null || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    if (str(it.kind ?? it.Kind).toLowerCase() !== want) continue;
    const steamId = str(it.steamId ?? it.SteamId);
    const at = str(it.at ?? it.At);
    if (!steamId || !at) continue;
    const playerName = str(it.playerName ?? it.PlayerName);
    const cause = str(it.cause ?? it.Cause);
    out.push({ id: str(it.id ?? it.Id), at, steamId, playerName, kind: want, cause });
  }
  // 升序：先发生的事件先发
  out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return out;
}

/**
 * 拉取配置里的所有触发事件（team/switch…），各自 take=100，按事件 id 去重后合并成一条时间升序列表。
 * 任一请求失败或响应不可信 → 返回 null（调用方保持游标不变，下轮重试）。
 */
async function fetchTriggerEvents(env: Env): Promise<JoinEvent[] | null> {
  const all: JoinEvent[] = [];
  const seen = new Set<string>();
  for (const kind of CONFIG.joinEventKinds) {
    const res = await getServerLog(env, { kind, take: 100 });
    if (!res.ok) return null;
    const events = extractEvents(res.data, kind);
    if (!events) return null;
    for (const e of events) {
      if (e.id && seen.has(e.id)) continue;
      if (e.id) seen.add(e.id);
      all.push(e);
    }
  }
  all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return all;
}

/** 兼容旧格式：cursor 可能是纯 at 字符串（老版本）或 {id,at} JSON。 */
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

/**
 * 原子地把 join_cursor 从 `expected`（本轮读到的原值）推进到事件 j。
 * true = 抢到，这一轮归我处理；false = 别人（重叠的另一轮 cron）已经抢过，收工。
 */
async function claimCursor(env: Env, expected: string | null, j: JoinEvent): Promise<boolean> {
  const value = JSON.stringify({ id: j.id, at: j.at });
  if (expected === null) return await db.initFlag(env.DB, CURSOR_KEY, value);
  return await db.claimFlag(env.DB, CURSOR_KEY, expected, value);
}

/** 进服私聊：第一条立即发，其余每条间隔 gapSeconds 秒（用 ctx.waitUntil 放后台，不阻塞 cron） */
async function sendJoinMessage(env: Env, steamId: string, ctx?: ExecutionContext) {
  const parts = CONFIG.joinMessages.map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: false, status: 0, data: { error: "empty message" } };

  const first = await whisper(env, steamId, parts[0]);
  if (!first.ok || parts.length === 1) return first;

  const gapMs = Math.max(0, CONFIG.joinMessageGapSeconds) * 1000;
  const rest = parts.slice(1);
  const task = async () => {
    for (const p of rest) {
      if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs));
      try {
        await whisper(env, steamId, p);
      } catch (e) {
        const err = e as Error;
        await db.logError(env.DB, "join-message", `delayed whisper to ${steamId} failed: ${String(err.message ?? err)}`);
      }
    }
  };
  if (ctx) ctx.waitUntil(task());
  else await task();
  return first;
}

/**
 * 每分钟：把**新的**触发事件（team/switch）变成逐人私聊。响应不可信时保持游标原样，下轮重试。
 *
 * `onlineCount`：当前在线人数（由 jobs 传入），用于判断是不是暖服期（人数 <= warmupTipMaxPlayers），
 * 暖服期玩家 picked（加载完选队）时额外给一条**每人每天一次**的暖服提示悄悄话。
 */
export async function joinPoll(env: Env, ctx?: ExecutionContext, onlineCount = 0): Promise<void> {
  const rulesOn = CONFIG.joinMessageEnabled && CONFIG.joinMessages.some((p) => p.trim());
  const tipText = CONFIG.warmupTipMessage.trim();
  // 暖服提示：开关开、文案非空、当前有人且处于暖服期（人数 <= 上限）
  const tipOn =
    CONFIG.warmupTipEnabled &&
    tipText.length > 0 &&
    onlineCount > 0 &&
    onlineCount <= CONFIG.warmupTipMaxPlayers &&
    (await db.getFlag(env.DB, "warmup_tip")) !== "0";
  if (!rulesOn && !tipOn) return;

  const events = await fetchTriggerEvents(env);
  if (!events) return; // 响应不可信 → 不动游标
  if (events.length === 0) return; // 日志为空 → 什么都不做

  const newest = events[events.length - 1];
  const cursorRaw = await db.getFlag(env.DB, CURSOR_KEY);
  const cursor = parseCursor(cursorRaw);
  if (!cursorRaw || !cursor) {
    // 首次运行：只落游标、不回补历史（避免给当前在线的人一次性刷屏）
    const seed = JSON.stringify({ id: newest.id, at: newest.at });
    // initFlag 只在「行不存在」时写入。若行已存在但内容解析不出来（老版本脏数据），
    // initFlag 会一直返回 false —— 必须退回无条件写，否则进服私聊会永久停摆。
    if (!(await db.initFlag(env.DB, CURSOR_KEY, seed))) await db.setFlag(env.DB, CURSOR_KEY, seed);
    return;
  }

  const newestT = Date.parse(newest.at);
  const cursorT = cursorTime(cursor);

  // ① 事件 id 精确去重：最新事件就是上轮处理过的那条 → 没有任何新进服，直接返回，绝不重发
  if (newest.id && cursor.id && newest.id === cursor.id) return;
  // ② 时间兜底：最新事件不比游标新 → 也没有新进服
  if (Number.isFinite(newestT) && newestT <= cursorT) return;

  // 找出「比游标更新」的起点：优先用 id 在窗口内定位，找不到再按时间挑
  let start: number;
  const cursorIdx = cursor.id ? events.findIndex((j) => j.id === cursor.id) : -1;
  if (cursorIdx >= 0) {
    start = cursorIdx + 1; // 只处理游标之后的（更晚的）事件
  } else {
    const idx = events.findIndex((j) => Date.parse(j.at) > cursorT);
    start = idx >= 0 ? idx : events.length;
  }

  const now = Date.now();
  const cooldownMs = CONFIG.joinMessageCooldownMinutes * 60_000;
  const repeatGuardMs = CONFIG.joinEventRepeatGuardMinutes * 60_000;
  const maxAgeMs = CONFIG.joinMessageMaxAgeMinutes * 60_000;
  const cap = CONFIG.joinMessageMaxPerRun;
  const sent = parseSent(await db.getFlag(env.DB, SENT_KEY));

  // 暖服提示的「今天已发过」名单（每人每天一次）
  const tipToday = todayCst(now);
  const tipSent = tipOn ? await loadTipSent(env, tipToday) : new Set<string>();
  let tipDirty = false;

  // 游标**逐条原子推进**：处理一条之前先把 flag 从「本轮读到的值」改成「这条事件」，
  // 抢到才处理。cron 不会等上一轮跑完，满人时一轮几十秒，两轮重叠后双方原本会读到同一个
  // 旧游标、把同一批进服事件处理两遍（表现为「消息时不时连发两次」）。抢锁后只有一轮能拿到执行权。
  // 代价：万一抢到锁之后进程挂了，这一条事件会被跳过（不会再补发）——丢一条提示远比发两遍好。
  let owned: string = cursorRaw;
  let sentCount = 0;

  for (let i = start; i < events.length; i++) {
    const j = events[i];
    const t = Date.parse(j.at);

    if (cap > 0 && sentCount >= cap) break; // 达到单轮上限：不再抢锁，剩余下轮继续

    if (!(await claimCursor(env, owned, j))) break; // 丢锁 → 另一轮正在处理同一批事件，收工
    owned = JSON.stringify({ id: j.id, at: j.at });

    if (!Number.isFinite(t) || t <= cursorT) continue; // 不比游标新的一律跳过
    if (j.cause === "staff") continue; // 管理员/自动平衡发起的换队：不触发玩家私聊规则
    if (maxAgeMs > 0 && now - t > maxAgeMs) continue; // 太旧不补发

    // 暖服提示：只在 picked(team) 时发一次（每人每天一次），与规则私聊的冷却/单轮上限互不影响
    if (tipOn && j.kind === "team" && !CONFIG.vipList.includes(j.steamId) && !tipSent.has(j.steamId)) {
      const t0 = await whisper(env, j.steamId, tipText);
      if (t0.ok) {
        tipSent.add(j.steamId);
        tipDirty = true;
      }
    }

    if (repeatGuardMs > 0 && now - (sent[j.steamId] ?? 0) < repeatGuardMs) continue; // 同一次加载的重复 team 事件
    if (cooldownMs > 0 && now - (sent[j.steamId] ?? 0) < cooldownMs) continue; // 冷却窗口内跳过

    // 永久赞助商（VIP）：不发私聊规则，只发全服欢迎
    const isVip = CONFIG.vipList.includes(j.steamId);

    if (!isVip) {
      // 普通玩家：私聊进服须知（分条，条间按 joinMessageGapSeconds 间隔）
      const r = await sendJoinMessage(env, j.steamId, ctx);
      if (r.ok) sent[j.steamId] = now;
    }

    // 赞助商全服广播欢迎：只在「进服/加载选队」(team) 时播；换边(switch)不重播欢迎
    const isSponsor = isVip || CONFIG.welcomeList.includes(j.steamId);
    if (CONFIG.welcomeEnabled && isSponsor && j.kind === "team") {
      const text = isVip ? vipWelcomeText(j.playerName || j.steamId) : welcomeText(j.playerName || j.steamId);
      // claimWelcome：换局时 welcomeOnNewMatch 也会播一遍，两个入口共用这张去重表
      if (await claimWelcome(env, j.steamId, now)) {
        const b = await broadcast(env, text);
        if (b.ok) sent[j.steamId] = now;
      }
    }

    sentCount++;
  }

  // 暖服提示已发名单落盘（只在本轮真发出去时写）
  if (tipDirty) await saveTipSent(env, tipToday, tipSent);

  // 清理冷却表：只保留还在冷却窗口内的记录（至少留 1 小时）
  if (Object.keys(sent).length) {
    const keepMs = Math.max(cooldownMs, repeatGuardMs, 60 * 60_000);
    const pruned: Record<string, number> = {};
    for (const [id, ts] of Object.entries(sent)) {
      if (now - ts <= keepMs) pruned[id] = ts;
    }
    await db.setFlag(env.DB, SENT_KEY, JSON.stringify(pruned));
  }

  // 游标已经在循环里逐条抢锁推进过了，这里不用再写。
}
