// 对局计分间隔（Tick / NW 的 `scorePeriod`）按北京时间自动切换
//
//   默认：北京 00:00-10:00 → **30 秒**、10:00-19:00 → **24 秒**、19:00-24:00 → **20 秒**
//   时段表（3 段 = 6 个数字：起始小时 + 该段秒数）存 D1 `settings`，面板「对局计分间隔」板块可改，
//   留空/非法用 config.ts 的 `tickDefault` 兜底。
//
// 做法：每分钟看一眼「现在该是多少秒」，和我们**上次设过**的值（flag `tick_last`）比：
//   - 一样 → 直接 return，**不碰 NW**（正常情况下一天只碰三次，就是跨时段那几分钟）；
//   - 不一样 → 读一次 NW 设置，值已经对了就只记下来，不对就「读全量 → 改 scorePeriod → PUT 回去」。
// 跨时段那一分钟万一漏跑也没关系：`tick_last != want` 会一直成立，下一分钟补上
//   —— 这不是「追溯」，只是把**当前时段**该有的值设对。
//
// ⚠️ 副作用：同一时段内**手动**改 NW 的 scorePeriod 不会被抢回（我们以为已经是目标值了），
//    要到下一个时段才会覆盖回来自动值。运行时开关 D1 flag `tick_auto`（默认开，`'0'` = 关）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getGameSettings, setGameSettings } from "../shared/rcon";
import type { Env } from "../shared/types";
import { beijingDayMinutes } from "../shared/util";

/** 运行时开关：默认**开**，`'0'` 才关（它会改服务器配置，所以面板上给了开关） */
const AUTO_FLAG = "tick_auto";
/** 上次**我们设过**的秒数；和当前时段目标一致时就不再碰 NW */
const LAST_KEY = "tick_last";
/** NW 面板里这个字段允许的范围（「Seconds between score points (18–30)」） */
const NW_MIN_SECONDS = 18;
const NW_MAX_SECONDS = 30;

type Segment = { hour: number; seconds: number };

/** 读面板上的一个数字（**留空/非法** → 兜底，`0` 是合法值），再夹到 [min, max] */
async function numSetting(env: Env, key: string, fallback: number, min: number, max: number): Promise<number> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  const n = raw === "" ? NaN : Number(raw); // ⚠️ 空串不能当 0（会被夹到下限，2026-10-19 踩过）
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** 当前生效的时段表（面板优先、config 兜底）：按起始小时升序，同一小时只留最后一个 */
async function schedule(env: Env): Promise<Segment[]> {
  const rows: Segment[] = [];
  for (let i = 1; i <= CONFIG.tickDefault.length; i++) {
    const def = CONFIG.tickDefault[i - 1] ?? { hour: 0, seconds: 24 };
    rows.push({
      hour: await numSetting(env, `tick_h${i}`, def.hour, 0, 23),
      seconds: await numSetting(env, `tick_s${i}`, def.seconds, NW_MIN_SECONDS, NW_MAX_SECONDS)
    });
  }
  const byHour = new Map<number, number>();
  for (const r of rows) byHour.set(r.hour, r.seconds);
  return [...byHour.entries()].map(([hour, seconds]) => ({ hour, seconds })).sort((a, b) => a.hour - b.hour);
}

/** 北京 `hour` 点该用几秒：取「起始小时 <= hour」里最大的那段；比第一段还早 → 用最后一段（绕 0 点） */
function secondsAt(sched: Segment[], hour: number): number {
  let cur = sched[sched.length - 1].seconds;
  for (const r of sched) if (hour >= r.hour) cur = r.seconds;
  return cur;
}

/** 每分钟由 cron 调用 */
export async function tickAuto(env: Env): Promise<void> {
  if (!CONFIG.tickAutoEnabled) return;
  if ((await db.getFlag(env.DB, AUTO_FLAG)) === "0") return;

  const { minutes } = beijingDayMinutes(Date.now());
  const hour = Math.floor(minutes / 60);
  const want = secondsAt(await schedule(env), hour);

  // 和上次设过的一样 → 直接跳过（这是「一天只碰 NW 三次」的关键）
  if ((await db.getFlag(env.DB, LAST_KEY)) === String(want)) return;

  const res = await getGameSettings(env);
  if (!res.ok) {
    await db.logError(env.DB, "tick", `get settings failed: ${res.status}`);
    return; // 不记 tick_last → 下一分钟重试
  }
  const st = (res.data ?? {}) as Record<string, unknown>;
  if (Number(st.scorePeriod) === want) {
    await db.setFlag(env.DB, LAST_KEY, String(want)); // 本来就是对的，只记一下，不写回
    return;
  }
  const put = await setGameSettings(env, { ...st, scorePeriod: want });
  if (!put.ok) {
    await db.logError(env.DB, "tick", `set scorePeriod=${want} failed: ${put.status}`);
    return;
  }
  await db.setFlag(env.DB, LAST_KEY, String(want));
  console.log(`[tick] scorePeriod -> ${want}s（北京时间 ${hour} 点这一档）`);
}
