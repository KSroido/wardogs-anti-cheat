// 暖服奖励（reserved slot 免排卡）
//
// 触发（每分钟 cron 判断一次，条件同时满足）：
//   1) 北京时间在暖服时段内：[reservedGrantWindowStartHour, reservedGrantWindowEndHour)
//      （默认 10:00 ~ 22:59:59，23:00 整点停）；
//   2) **今天还没发过**：北京时间当天只发一次；发过之后即使再次跨越阈值也不再发
//      （D1 flag `reserved_grant_day`）；
//   3) **上一轮**在线人数 < reservedGrantPlayerLimit（默认 20）
//      且 **这一轮**在线人数落在 [limit, reservedGrantPlayerMax) 区间（默认 [20, 30)）
//      —— 即「服务器从冷爬到暖」跨越阈值、但还没满人的那一刻；
//      max 上限专门挡住「换图抖动」：换图掉线再瞬间回满时上一轮可能是个位数、这一轮直接满人，
//      若只判下限会在满人时误发卡。
//
// 触发后做三件事：
//   a. 发卡：给当前在线且今天没拿过的人里**前 reservedGrantPlayerLimit 人**叠加 N 天预留位。
//      N 按北京时间当天算：**节假日/周末 = 1 日，工作日（含调休上班日）= 2 日**
//      （日历见 config.ts 的 cnHolidays / cnMakeupWorkdays）；
//   b. 公告1（全服）：**只对真正拿到卡的人**各播一条 `xxx 恭喜获得暖服免排N日卡`；
//      N = 本次实际天数（1 或 2），公告里**不解释**节假日规则；
//   c. 抽奖（**每天只抽一次**）：从当前在线玩家中排除 reservedDrawExclude（服主）后随机 1 人，
//      公告2（全服）：`恭喜xx中奖暖服礼品：加速器周卡，加群领奖哦～（可换免排周卡）`。
//      抽奖直接用「这一轮 cron 实时拿到的玩家列表」——触发瞬间之后又有人退/进，就以当前列表为准。
//
// ⚠️ 覆盖语义（重要，别改错）：Nightwatch 的 POST /reserved-slots 是**覆盖** expiresAtUtc，
// 直接发「N 天」会把已有 9 天**缩短**成 N 天。所以必须先 GET 现有到期时间，
// 取 base = max(剩余到期, 现在)，再写 base + N 天（9 + 2 = 11 天）覆盖回去。
// 已经是**永久**预留（expiresAtUtc 为空）的人跳过不动，避免把永久降级成 N 天。
//
// 失败重试策略：GET 预留位列表失败 / 抽奖公告失败 → 不写「上一轮人数」也不标记「今天已发」，
// 下一轮条件仍成立就自动重试；个别人 POST 发卡失败 → 该人本轮漏发（记 worker_errors）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, reservedSlots, setReservedSlot } from "../shared/rcon";
import type { Env } from "../shared/types";
import { nowIso } from "../shared/util";
import type { PlayerInfo } from "../shared/util";

/** 今天已发过卡的人：{ "2026-10-05": ["765...", ...] }（只保留当天） */
const GRANTS_KEY = "reserved_daily_grants";
/** 上一轮 cron 的在线人数（判断「跨越阈值」用） */
const PREV_COUNT_KEY = "reserved_prev_count";
/** 今天是否已抽过奖（东八区日期） */
const DRAW_DAY_KEY = "reserved_draw_day";
/** 今天是否已发过暖服卡（东八区日期）——每天只发一次，发过就不再看跨越阈值 */
const GRANT_DAY_KEY = "reserved_grant_day";
/** 运行时开关：**免排卡赠送**（`'0'` 关，默认开）——与抽奖各自独立 */
const GRANT_FLAG = "reserved_grant";
/** 运行时开关：**每日抽奖**（`'0'` 关，默认开）——与赠送各自独立 */
const DRAW_FLAG = "reserved_draw";
/** `flags` 里存「当前有效预留位 steamId 列表」的 key（cron 每分钟刷新，供各 Worker 判定豁免用） */
const RESERVED_VALID_KEY = "reserved_valid";
/** `flags` 里存「每日快照」进度：`{ day, at, count, fails, nextRetryAt }` */
const SNAPSHOT_STATE_KEY = "reserved_snapshot_state";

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

/**
 * 当天是否算「节假日/周末」（决定免排天数用），北京时间日期 `YYYY-MM-DD`。
 * - 调休上班日（`cnMakeupWorkdays`）→ **算工作日**（返回 false）；
 * - 法定节假日（`cnHolidays`）→ 节假日（true）；
 * - 其它：周六/周日 → 周末（true）；周一~五 → 工作日（false）。
 */
function isCnHolidayOrWeekend(today: string): boolean {
  if (CONFIG.cnMakeupWorkdays.includes(today)) return false; // 调休上班 → 工作日
  if (CONFIG.cnHolidays.includes(today)) return true; // 法定节假日
  const dow = new Date(today + "T12:00:00Z").getUTCDay(); // 0=周日 6=周六
  return dow === 0 || dow === 6;
}

/** 暖服免排天数：节假日/周末 = 1 日；工作日（含调休上班日）= 2 日 */
function grantDaysFor(today: string): number {
  const n = isCnHolidayOrWeekend(today) ? CONFIG.reservedGrantDaysHoliday : CONFIG.reservedGrantDaysWorkday;
  return Math.max(0, n);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

interface ReservedRow {
  expiresAtUtc: string | null;
  /** NW 返回的玩家名（快照落库用；可能为空） */
  name: string;
  /** NW 里这条预留位的原因文本（如「暖服免排卡」/「赞助」；可能为空） */
  reason: string;
}

/** 解析 GET /reserved-slots → Map<steamId, {expiresAtUtc, name, reason}> */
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
      out.set(raw.trim(), { expiresAtUtc: null, name: "", reason: "" });
      continue;
    }
    const it = raw as Record<string, unknown>;
    const steamId = str(it.steamId ?? it.SteamId ?? it.steamID ?? it.id);
    if (!steamId) continue;
    const exp = str(it.expiresAtUtc ?? it.ExpiresAtUtc);
    out.set(steamId, {
      expiresAtUtc: exp || null,
      name: str(it.name ?? it.Name ?? it.playerName ?? it.PlayerName),
      reason: str(it.reason ?? it.Reason)
    });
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
 * 「当前在线的人每人各播一条」公告：一人一条，名字一个不落，也不会因太长被服务端拒掉。
 * 模板里写 `{name}`（推荐，单人）；若写的是 `{names}` 则这一条只放一个人（不挤在一起）。
 * 单条失败只记日志，不影响其它人（谁都可能被服务端拒，不重试）。
 */
async function announceEach(env: Env, template: string, names: string[]): Promise<void> {
  if (names.length === 0) return;
  const marker = template.includes("{name}") ? "{name}" : "{names}";
  for (const n of names) {
    const msg = template.replace(marker, n);
    const r = await broadcast(env, msg);
    if (!r.ok) {
      await db.logError(env.DB, "reserved", `grant announce failed: ${r.status} (${n})`);
    }
  }
}

/**
 * 刷新「当前**有效**预留位」的 steamId 列表 → 写进 D1 `flags.reserved_valid`（JSON 数组）。
 *
 * 供**所有 Worker** 的 `db.getExemptList()` 用（有效预留位玩家默认豁免所有检测：业力 / VAC / Steam 风险 / 换边）。
 * 每分钟 cron 调一次；拉取失败**不动 D1**（沿用上次的值），避免网络抖动导致误伤预留位玩家。
 * 「有效」= `expiresAtUtc` 为空（永久）或还没过期。
 *
 * 注：`settings` 表只归面板 Worker 写（用户编辑的白名单）；这里写的是**运行期状态**，所以放 `flags`。
 */
export async function refreshReservedValid(env: Env): Promise<void> {
  const r = await reservedSlots(env);
  if (!r.ok) return;
  const now = Date.now();
  const ids: string[] = [];
  for (const [id, row] of parseReserved(r.data)) {
    const exp = row.expiresAtUtc ? Date.parse(row.expiresAtUtc) : NaN;
    // 永久（expiresAtUtc 为空）或未过期；到期时间读不出来的也按「有效」放过（宁可不误封）
    if (!row.expiresAtUtc || !Number.isFinite(exp) || exp > now) ids.push(id);
  }
  await db.setFlag(env.DB, RESERVED_VALID_KEY, JSON.stringify(ids));
}

/**
 * 快照的「日」按**北京时间（UTC+8）**切分 —— 每天 **00:00 CST（= 前一天 16:00Z）** 触发一次。
 * 返回 `YYYY-MM-DD` 的北京日期。例：`2026-10-22T16:00:00Z` → `"2026-10-23"`。
 *
 * ⚠️ 2026-10-23 从 UTC 日界改成 UTC+8：按 UTC 切分时快照落在北京时间早上 8 点，
 * 和运营「每天零点归档」的习惯对不上，所以日界统一改成北京时间零点。
 */
export function snapshotDayKey(now: number = Date.now()): string {
  return new Date(now + 8 * 60 * 60_000).toISOString().slice(0, 10);
}

/**
 * 预留位**每日全量快照**：每个（北京时间）日抓一次 NW `GET /reserved-slots`，把整份列表
 * （steamId + name + reason + **expiresAtUtc**）写进 D1 `reserved_slot_snapshot`。
 *
 * 为什么要有：到期时间过去只在内存里用一下就丢（`refreshReservedValid` 只存 id 数组），
 * 2026-10-22 有人误删 NW 的预留位数据时，只能救回名单、救不回「还剩几天」。这个表就是那份底账。
 *
 * 触发规则（cron 每分钟调用，绝大多数分钟是零请求）：
 * - `flags.reserved_snapshot_state.day` === **今天（北京日期）** → 今天已经存过，直接返回；
 * - 上一次抓取失败会写 `nextRetryAt = now + reservedSnapshotRetryMinutes`（默认 60 分钟）→
 *   在此之前不重试（NW 抖一下不必每分钟打）；
 * - 没有 `nextRetryAt` 挡着就抓 —— 所以**跨过北京日界（16:00Z）一定会抓**；抓失败也只是推迟一小时，
 *   一天内会一直补到成功为止（抓到的那天算它的 `snapshot_day`）。同一天重复抓按主键覆盖，幂等。
 */
export async function snapshotReservedSlots(env: Env): Promise<void> {
  const now = Date.now();
  const today = snapshotDayKey(now); // 北京日期（UTC+8），见 snapshotDayKey

  interface SnapshotState {
    day?: string;
    at?: string;
    count?: number;
    fails?: number;
    nextRetryAt?: number;
  }
  let state: SnapshotState = {};
  try {
    const raw = await db.getFlag(env.DB, SNAPSHOT_STATE_KEY);
    if (raw) state = JSON.parse(raw) as SnapshotState;
  } catch {
    state = {};
  }
  if (state.day === today) return; // 今天（北京日期）已经存过
  if (Number(state.nextRetryAt) > now) return; // 上次失败，还没到重试时刻
  // 兜底：flag 被清过/写丢，但库里今天已经有行 → 不重复打 NW，只补 flag
  if (await db.hasReservedSlotSnapshot(env.DB, today)) {
    await db.setFlag(
      env.DB,
      SNAPSHOT_STATE_KEY,
      JSON.stringify({ ...state, day: today, fails: 0, nextRetryAt: 0 })
    );
    return;
  }

  const r = await reservedSlots(env);
  if (!r.ok) {
    const fails = (Number(state.fails) || 0) + 1;
    await db.logError(env.DB, "reserved", `snapshot list failed: ${r.status}（第 ${fails} 次，1 小时后重试）`);
    await db.setFlag(
      env.DB,
      SNAPSHOT_STATE_KEY,
      JSON.stringify({
        ...state,
        fails,
        nextRetryAt: now + Math.max(1, CONFIG.reservedSnapshotRetryMinutes) * 60_000
      })
    );
    return;
  }

  const fetchedAt = nowIso();
  const rows: db.ReservedSlotSnapshotRow[] = [];
  for (const [steamId, row] of parseReserved(r.data)) {
    rows.push({ steamId, name: row.name, reason: row.reason, expiresAtUtc: row.expiresAtUtc });
  }
  const permanent = rows.filter((x) => !x.expiresAtUtc).length;
  const written = await db.insertReservedSlotSnapshot(env.DB, today, fetchedAt, rows);
  // 顺手做保留期清理（每天一次，跟着快照走）
  await db.pruneReservedSlotSnapshot(env.DB, CONFIG.reservedSnapshotRetentionDays).catch(() => {});
  await db.setFlag(
    env.DB,
    SNAPSHOT_STATE_KEY,
    JSON.stringify({ day: today, at: fetchedAt, count: rows.length, fails: 0, nextRetryAt: 0 })
  );
  console.log(
    `[reserved] snapshot day=${today} rows=${rows.length} permanent=${permanent} written=${written}`
  );
}

/**
 * 每分钟调用（cron）：人数跨越阈值（上一轮 < N，这一轮 >= N）时，
 * 给当前在线所有玩家叠加免排卡 + 全服公告 + 每天抽 1 人送周卡。与满人无关。
 *
 * **发卡与抽奖是两把独立开关**（`reserved_grant` / `reserved_draw`，都默认开）：
 * 可以只发卡不抽奖、只抽奖不发卡；两者都关就整个跳过（只维护人数游标）。
 */
export async function dailyReservedSlots(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.reservedGrantEnabled) return; // 编译期总开关（管发卡 + 抽奖两件）
  const grantOn = (await db.getFlag(env.DB, GRANT_FLAG)) !== "0";
  const drawOn = (await db.getFlag(env.DB, DRAW_FLAG)) !== "0";

  const now = Date.now();
  const today = todayCst(now);
  const limit = Math.max(1, CONFIG.reservedGrantPlayerLimit);
  const max = Math.max(limit + 1, CONFIG.reservedGrantPlayerMax);

  // 上一轮人数（第一轮没有记录则不触发，只写记录）
  const prevRaw = await db.getFlag(env.DB, PREV_COUNT_KEY);
  const prev = prevRaw === null ? null : Number(prevRaw);
  const cur = list.length;

  // 触发窗口：上一轮 < 下限，这一轮落在 [下限, 上限) —— 只有「从冷爬到暖」这个区间才算暖服。
  // 加 max 上限是为了挡住「换图抖动」：换图掉线再瞬间回满时，上一轮可能是个位数、这一轮直接满人，
  // 若只判下限就会在满人时误发卡。
  const crossed = prev !== null && Number.isFinite(prev) && prev < limit && cur >= limit && cur < max;

  // 发卡：每天只发一次（北京时间）—— 今天已经发过就跳过发卡（抽奖仍按自己的标记判断）
  const grantedToday = (await db.getFlag(env.DB, GRANT_DAY_KEY)) === today;

  // 今天已发卡名单 + 今天是否已抽奖
  const done = await loadDone(env, today);
  // 发卡对象：当前在线且今天没拿过的人，取**前 limit 人**（暖服只奖励最早到的那批）
  const targets =
    grantOn && !grantedToday ? list.filter((p) => p.steamId && !done.has(p.steamId)).slice(0, limit) : [];
  const needDraw = drawOn && (await db.getFlag(env.DB, DRAW_DAY_KEY)) !== today;

  // 触发条件（暖服时段 + 人数从冷爬到暖）对**发卡和抽奖是同一个**；
  // 但「今天还要不要干」各自判断 —— 只关发卡时，抽奖照常走这个触发。
  if (!inGrantWindow(now) || !crossed || (targets.length === 0 && !needDraw)) {
    // 不触发也要把本轮人数写回（下一轮比较用）；时段外同样更新，避免跨时段误判
    await db.setFlag(env.DB, PREV_COUNT_KEY, String(cur));
    return;
  }

  // **先抢锁再发卡**：cron 不会等上一轮跑完，满人时一轮几十秒。
  // 原来「读人数 → 判定 crossed → 发卡 → 写人数」是读改写，两轮重叠会同时判定成立，
  // 于是同一批人被发两次卡、每人各播一条的公告也播两遍。
  // 抢到才干活；干活失败就把人数改回旧值，下一轮条件仍满足时自动重试。
  const locked = await db.claimOrInit(env.DB, PREV_COUNT_KEY, prevRaw, String(cur));
  if (!locked) return; // 另一轮正在发
  // 并发兜底：抢到锁后再确认一次今天的状态（另一轮可能刚发完卡 / 刚抽完奖）
  const grantedNow = (await db.getFlag(env.DB, GRANT_DAY_KEY)) === today;
  const doGrant = targets.length > 0 && !grantedNow; // 卡被别人抢发了就只做抽奖
  if (!doGrant && !needDraw) return;
  const undoLock = async () => {
    if (prev !== null && Number.isFinite(prev)) await db.setFlag(env.DB, PREV_COUNT_KEY, String(prev));
  };

  // a) 发卡：当前在线且今天没拿过的人
  const days = grantDaysFor(today);
  const grantedNames: string[] = [];
  let skippedPermanent = 0;

  if (doGrant) {
    const rr = await reservedSlots(env);
    if (!rr.ok) {
      // 整轮失败：把人数改回旧值，下一轮（人数条件仍满足时）自动重试
      await db.logError(env.DB, "reserved", `list failed: ${rr.status}`);
      await undoLock();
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

    // b) 公告1：只对真正拿到卡的人各播一条；天数按实际（1/2）填 {days}
    await announceEach(env, CONFIG.reservedGrantAnnounce.replace("{days}", String(days)), grantedNames);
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
        // 抽奖公告失败：把人数改回旧值，下一轮重试抽奖
        await db.logError(env.DB, "reserved", `draw announce failed: ${r.status}`);
        await undoLock();
        return;
      }
    } else {
      // 池子为空（极端：在线全是排除名单里的人）→ 标记今天不再抽
      await db.setFlag(env.DB, DRAW_DAY_KEY, today);
    }
  }

  // 标记今天已发卡（每天一次）：**只有真走了发卡流程才标记** —— 只抽奖的那天不写，
  // 免得分不清「今天发过卡」和「今天只抽了奖」（临时关掉发卡再打开时尤其明显）
  if (doGrant) await db.setFlag(env.DB, GRANT_DAY_KEY, today);

  // PREV_COUNT_KEY 已经在开头发卡前抢锁写掉了，这里不用再写。
  console.log(
    `[reserved] warmup trigger: today=${today} days=${days} prev=${prev} cur=${cur}` +
      ` granted=${grantedNames.length} skippedPermanent=${skippedPermanent} draw=${needDraw ? "yes" : "no"}`
  );
}


