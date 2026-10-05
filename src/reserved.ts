// 暖服奖励（reserved slot 免排卡）
//
// 触发（每分钟 cron 判断一次，三个条件同时满足）：
//   1) 北京时间在暖服时段内：[reservedGrantWindowStartHour, reservedGrantWindowEndHour)
//      （默认 10:00 ~ 22:59:59，23:00 整点停）；
//   2) **上一轮**在线人数 < reservedGrantPlayerLimit（默认 20）
//      且 **这一轮**在线人数 >= 该值 —— 即「服务器从冷到暖满」跨越阈值的那一刻；
//   3) 当前在线玩家里还有「今天没拿到过卡」的人，或今天还没抽过奖。
//
// 触发后做三件事：
//   a. 发卡：给当前在线的每个玩家额外叠加 reservedGrantDays（默认 2）天预留位
//      （每人每天只发一次；人数抖动再次跨越时只补发给今天还没拿到的人）；
//   b. 公告1（全服）：`名字1 名字2 … 恭喜获得暖服免排２日卡`
//      —— 卡是发给**当前在线所有人**的，所以名字**一个不落**全列出来（不是只列本次新拿到卡的）；
//      20 人左右拼一起常接近/超过 250 字符，故按名字边界拆成多条发（每条都带完整这句话），
//      避免超长被服务端拒掉导致整条公告消失；
//   c. 抽奖（**每天只抽一次**）：从当前在线玩家中排除 reservedDrawExclude（服主）后随机 1 人，
//      公告2（全服）：`恭喜xx中奖暖服礼品：加速器周卡，加群领奖哦～（可换免排周卡）`。
//      抽奖直接用「这一轮 cron 实时拿到的玩家列表」——触发瞬间之后又有人退/进，就以当前列表为准。
//
// ⚠️ 覆盖语义（重要，别改错）：Nightwatch 的 POST /reserved-slots 是**覆盖** expiresAtUtc，
// 直接发「2 天」会把已有 9 天**缩短**成 2 天。所以必须先 GET 现有到期时间，
// 取 base = max(剩余到期, 现在)，再写 base + 2 天（9 + 2 = 11 天）覆盖回去。
// 已经是**永久**预留（expiresAtUtc 为空）的人跳过不动，避免把永久降级成 2 天。
//
// 失败重试策略：GET 预留位列表失败 / 抽奖公告失败 → 不写「上一轮人数」，下一轮条件仍成立就自动重试；
// 个别人 POST 发卡失败 → 该人本轮漏发（记 worker_errors），可靠后续人数跨越补发。

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast, reservedSlots, setReservedSlot } from "./rcon";
import type { Env } from "./types";
import type { PlayerInfo } from "./util";

/** 今天已发过卡的人：{ "2026-10-05": ["765...", ...] }（只保留当天） */
const GRANTS_KEY = "reserved_daily_grants";
/** 上一轮 cron 的在线人数（判断「跨越阈值」用） */
const PREV_COUNT_KEY = "reserved_prev_count";
/** 今天是否已抽过奖（东八区日期） */
const DRAW_DAY_KEY = "reserved_draw_day";

const DAY_MS = 86_400_000;

/** 今天日期（东八区），用于「每人每天一次」「每天抽一次」 */
function todayCst(now: number): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}

/** 北京时间的小时数（0..23），用于暖服时段判断 */
function cstHour(now: number): number {
  return new Date(now + 8 * 3600_000).getUTCHours();
}

/** 是否处于暖服时段 [startHour, endHour)（默认 10:00 ~ 22:59:59，23:00 整点停） */
function inGrantWindow(now: number): boolean {
  const h = cstHour(now);
  const start = Math.min(23, Math.max(0, Math.trunc(CONFIG.reservedGrantWindowStartHour)));
  const end = Math.min(24, Math.max(0, Math.trunc(CONFIG.reservedGrantWindowEndHour)));
  return h >= start && h < end;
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

/** 读取「今天已发过卡」名单 */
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
 * 把「所有人名字」拼成若干条公告：按 maxChars 贪心分组，**每条都带完整的前后缀**。
 * 好处：一条太长也不会丢名字（宁可拆成两条，也不会因为超长被服务端拒掉整条消失）。
 * 模板里没有 `{names}` 时退化成原样返回一条。
 */
function buildAnnounceChunks(names: string[], template: string, maxChars: number): string[] {
  const marker = "{names}";
  const i = template.indexOf(marker);
  if (i < 0) return names.length > 0 ? [template] : [];
  const prefix = template.slice(0, i);
  const suffix = template.slice(i + marker.length);
  const fixed = prefix.length + suffix.length;
  const limit = Math.max(fixed + 1, Math.trunc(maxChars));

  const chunks: string[] = [];
  let cur: string[] = [];
  for (const n of names) {
    const cand = [...cur, n].join(" ");
    if (cur.length > 0 && cand.length + fixed > limit) {
      // 装不下 n → 先把**不含 n** 的当前组发出去，n 留给下一组（别重复发）
      chunks.push(prefix + cur.join(" ") + suffix);
      cur = [n];
    } else {
      cur.push(n);
    }
  }
  if (cur.length > 0) chunks.push(prefix + cur.join(" ") + suffix);
  return chunks;
}

/**
 * 每分钟调用（cron）：人数跨越阈值（上一轮 < N，这一轮 >= N）时，
 * 给当前在线所有玩家叠加免排卡 + 全服公告 + 每天抽 1 人送周卡。与满人无关。
 */
export async function dailyReservedSlots(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.reservedGrantEnabled) return;
  if ((await db.getFlag(env.DB, "reserved_grant")) === "0") return;

  const now = Date.now();
  const today = todayCst(now);
  const limit = Math.max(1, CONFIG.reservedGrantPlayerLimit);

  // 上一轮人数（第一轮没有记录则不触发，只写记录）
  const prevRaw = await db.getFlag(env.DB, PREV_COUNT_KEY);
  const prev = prevRaw === null ? null : Number(prevRaw);
  const cur = list.length;

  const crossed = prev !== null && Number.isFinite(prev) && prev < limit && cur >= limit;

  // 今天已发卡名单 + 今天是否已抽奖
  const done = await loadDone(env, today);
  const targets = list.filter((p) => p.steamId && !done.has(p.steamId));
  const needDraw = (await db.getFlag(env.DB, DRAW_DAY_KEY)) !== today;

  if (!inGrantWindow(now) || !crossed || (targets.length === 0 && !needDraw)) {
    // 不触发也要把本轮人数写回（下一轮比较用）；时段外同样更新，避免跨时段误判
    await db.setFlag(env.DB, PREV_COUNT_KEY, String(cur));
    return;
  }

  // a) 发卡：当前在线且今天没拿过的人
  const days = Math.max(0, CONFIG.reservedGrantDays);
  const grantedNames: string[] = [];
  let skippedPermanent = 0;

  if (targets.length > 0) {
    const rr = await reservedSlots(env);
    if (!rr.ok) {
      // 整轮失败：不写 PREV_COUNT_KEY，下一轮（人数条件仍满足时）自动重试
      await db.logError(env.DB, "reserved", `list failed: ${rr.status}`);
      return;
    }
    const current = parseReserved(rr.data);

    for (const p of targets) {
      const row = current.get(p.steamId);
      const existing = row?.expiresAtUtc ? Date.parse(row.expiresAtUtc) : NaN;

      // 已经是永久预留（或到期时间读不出来）→ 不动，避免把永久降级成 N 天
      if (row && (!row.expiresAtUtc || !Number.isFinite(existing))) {
        skippedPermanent++;
        done.add(p.steamId); // 永久的人也算「已处理」，否则每次跨越都会重试他
        continue;
      }

      // 覆盖语义的关键：base 取「剩余到期」和「现在」的较大者，再 +N 天
      const base = Number.isFinite(existing) && existing > now ? existing : now;
      const next = new Date(base + days * DAY_MS).toISOString();
      const r = await setReservedSlot(env, p.steamId, p.name, next, CONFIG.reservedGrantReason);
      if (r.ok) {
        done.add(p.steamId);
        grantedNames.push(p.name);
      } else {
        // 失败不记录 → 后续人数再次跨越时可补发
        await db.logError(env.DB, "reserved", `set ${p.steamId} -> ${next} failed: ${r.status}`);
      }
    }
    await saveDone(env, today, done);

    // b) 公告1：卡是发给**当前在线所有人**的 → 名字一个不落全列出来（太长按名字边界拆成多条）
    const allNames = list
      .map((p) => (p.name || "").trim() || p.steamId)
      .filter((n): n is string => !!n);
    const chunks = buildAnnounceChunks(
      allNames,
      CONFIG.reservedGrantAnnounce,
      CONFIG.reservedGrantAnnounceMaxChars
    );
    for (const c of chunks) {
      const r = await broadcast(env, c);
      if (!r.ok) {
        await db.logError(env.DB, "reserved", `grant announce failed: ${r.status} (${c.length} chars)`);
      }
    }
  }

  // c) 抽奖（每天一次）：从当前在线玩家排除服主后随机 1 人
  if (needDraw) {
    const excluded = new Set(CONFIG.reservedDrawExclude);
    const pool = list.filter((p) => p.steamId && !excluded.has(p.steamId));
    if (pool.length > 0) {
      const winner = pool[Math.floor(Math.random() * pool.length)];
      const msg = CONFIG.reservedDrawAnnounce.replace("{name}", winner.name);
      const r = await broadcast(env, msg);
      if (r.ok) {
        await db.setFlag(env.DB, DRAW_DAY_KEY, today);
        console.log(`[reserved] draw winner: ${winner.name} (${winner.steamId}) pool=${pool.length}`);
      } else {
        // 抽奖公告失败：不写 PREV_COUNT_KEY，下一轮重试抽奖
        await db.logError(env.DB, "reserved", `draw announce failed: ${r.status}`);
        return;
      }
    } else {
      // 池子为空（极端：在线全是排除名单里的人）→ 标记今天不再抽
      await db.setFlag(env.DB, DRAW_DAY_KEY, today);
    }
  }

  // 全部成功后才写本轮人数（下一轮比较用）
  await db.setFlag(env.DB, PREV_COUNT_KEY, String(cur));
  console.log(
    `[reserved] warmup trigger: prev=${prev} cur=${cur} granted=${grantedNames.length}` +
      ` skippedPermanent=${skippedPermanent} draw=${needDraw ? "yes" : "no"}`
  );
}


