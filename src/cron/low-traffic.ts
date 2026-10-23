// 低客流模式（原「夜间模式」）：**时间窗 或 在线人数** 任一命中 → 切「低客流设置」（减少 Steam 限制 + 关高延迟踢）
//
// 触发（两个条件**或**）：
//   ① 时间窗：北京 `[开始时刻, 结束时刻)`（默认 23:00 → 09:00，跨零点；面板可改）
//   ② 人数：**任何时候**在线人数 < `settings.night_mode_threshold`（默认 65）→ 立即进入；
//      回到 `阈值 + night_mode_exit_margin`（默认余量 0，即回到 65 就退出）以上才退出。余量是防抖用的。
//
// 两套固定值（D1 flags；`"1"` 开 / `"0"` 关）：
//   低客流（LOW_FLAGS）：`region_country` / `region_level` / `region_privacy` / `region_noprofile` **全关**；
//     `region_vac` **开**（VAC + 游戏封禁 600 天内仍真封禁）；NW「High Ping Kick」两个开关关
//   正常  （NORMAL_FLAGS）：五项 **全开**；NW「High Ping Kick」两个开关开
//   ⚠️ 2026-10-23 按运营要求调整：低客流不再开区域黑名单，改成一律放行、只保留 VAC 这道最硬的闸。
//
// 语义：**状态对账**，不是「到点那一刻一次性执行」。每分钟算一次「现在该是哪套」，
// 和 flag `low_traffic_state` 记的上一套不一致才动手 —— cron 漏跑/执行失败下一分钟自动补上。
// 抢锁用 `claimOrInit`：cron 会重叠，只有抢到的轮次真的写 flag / PUT NW；
// 执行失败把状态改成 `unknown` → 下一分钟重试。
//
// 可调项（都存 D1 `settings`，面板「低客流模式」板块可改，留空/非法用 config.ts 兜底）：
//   `night_mode_off_time`（HH:MM 开始）/ `night_mode_on_time`（HH:MM 结束）
//   `night_mode_threshold`（人数阈值）/ `night_mode_exit_margin`（退出余量）
// 运行时开关：D1 flag `night_mode`（**默认开**，`'0'` 才关；面板「功能开关」里有）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getGameSettings, getHighPingKick, setGameSettings, setHighPingKick } from "../shared/rcon";
import type { Env } from "../shared/types";
import { beijingDayMinutes } from "../shared/util";

/**
 * **低客流设置**：人少 / 夜里冷清时放宽检测（减少 Steam 限制 + 关高延迟踢）。
 * 四项 Steam 限制全关（区域黑名单 / 等级 / 私密 / 无资料页），**只保留 VAC+游戏封禁**（600 天内真封禁）。
 */
export const LOW_FLAGS: { key: string; value: string }[] = [
  { key: "region_country", value: "0" },
  { key: "region_level", value: "0" },
  { key: "region_privacy", value: "0" },
  { key: "region_noprofile", value: "0" },
  { key: "region_vac", value: "1" }
];
/** **正常设置**：五项 Steam 风险检查全开（含 VAC）+ 高延迟踢开 */
export const NORMAL_FLAGS: { key: string; value: string }[] = [
  { key: "region_country", value: "1" },
  { key: "region_level", value: "1" },
  { key: "region_privacy", value: "1" },
  { key: "region_noprofile", value: "1" },
  { key: "region_vac", value: "1" }
];

/** 当前生效的是哪套：`low` / `normal` / `unknown`（没有或上次失败过 → 强制对账一次） */
const STATE_KEY = "low_traffic_state";
/** scorePeriod 写失败时记在这里（待重试的秒数，空 = 没有待办）；每分钟开头重试一次 */
const TICK_RETRY_KEY = "low_traffic_tick_retry";

/** 读一个数字设置（留空/非法 → 兜底），再夹到 NW 允许的 18~30 */
async function clampedSeconds(env: Env, key: string, fallback: number): Promise<number> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  const v = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(CONFIG.scorePeriodMax, Math.max(CONFIG.scorePeriodMin, v));
}

/**
 * 把 NW 的 `scorePeriod` 设成 `want` 秒：**读全量 → 只改 scorePeriod → PUT 回去**
 * （和预留位自动调整同款，只 PUT 一个字段会把 serverName 之类清掉）。
 * 失败只记日志、返回 false —— 由调用方写成「待重试」，不把整轮判定打成失败。
 */
async function applyScorePeriod(env: Env, want: number): Promise<boolean> {
  const cur = await getGameSettings(env);
  if (!cur.ok || !cur.data || typeof cur.data !== "object") {
    await db.logError(env.DB, "low-traffic", `get settings failed: ${cur.status}（scorePeriod=${want}）`);
    return false;
  }
  const st = cur.data as Record<string, unknown>;
  if (Number(st.scorePeriod) === want) return true;
  const put = await setGameSettings(env, { ...st, scorePeriod: want });
  if (!put.ok) {
    await db.logError(env.DB, "low-traffic", `set scorePeriod=${want} failed: ${put.status}`);
    return false;
  }
  console.log(`[low-traffic] scorePeriod → ${want}s`);
  return true;
}
/** 运行时开关（D1 flag）：默认开，`'0'` 才关 */
const SWITCH_KEY = "night_mode";

/** NW high-ping-kick 可写的键；`effectiveEnabled` 是只读派生字段，**别写回去** */
const HPK_BOOL_KEYS = ["workspaceEnabled", "enabled"] as const;
const HPK_PASS_KEYS = ["intervalSeconds", "maxPingMs", "kickReason", "exemptSteamIds"] as const;

/** `HH:MM` → 当日分钟数；非法返回 null */
function parseHHMM(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

/** 当前分钟是否落在 `[start, end)` 里（支持跨零点，如 23:00 → 09:00） */
function inWindow(minutes: number, startHHMM: string, endHHMM: string): boolean {
  const s = parseHHMM(startHHMM);
  const e = parseHHMM(endHHMM);
  if (s === null || e === null) return false;
  return s <= e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

/** 读面板上的时刻设置（`HH:MM`）；留空/非法 → 用 config 兜底 */
async function timeSetting(env: Env, key: string, fallback: string): Promise<string> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  return parseHHMM(raw) === null ? fallback : raw;
}

/** 读面板上的整数设置；留空/非法 → 兜底；再夹到 [min, max]（空串不能当 0） */
async function numSetting(env: Env, key: string, fallback: number, min: number, max: number): Promise<number> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  const n = raw === "" ? NaN : Number(raw);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/**
 * 每分钟由 cron 调用（`online` = 本轮在线人数；拿不到玩家列表时传 null → 只看时间窗）。
 * 状态和期望一致时直接 return，不碰 NW（绝大多数分钟都是这种）。
 */
export async function lowTrafficMode(env: Env, online: number | null): Promise<void> {
  if (!CONFIG.lowTrafficEnabled) return; // 编译期总开关
  if ((await db.getFlag(env.DB, SWITCH_KEY)) === "0") return; // 运行时开关（面板，默认开）

  // 上次 scorePeriod 没写成功（NW 抖动 / 服务器重启中）→ 每分钟重试一次，成功就清掉
  const retryRaw = ((await db.getFlag(env.DB, TICK_RETRY_KEY)) || "").trim();
  const retryWant = Number(retryRaw || "0");
  if (retryRaw && Number.isFinite(retryWant) && retryWant > 0) {
    if (await applyScorePeriod(env, retryWant)) await db.setFlag(env.DB, TICK_RETRY_KEY, "");
  }

  const startTime = await timeSetting(env, "night_mode_off_time", CONFIG.lowTrafficStartTime);
  const endTime = await timeSetting(env, "night_mode_on_time", CONFIG.lowTrafficEndTime);
  const threshold = await numSetting(env, "night_mode_threshold", CONFIG.lowTrafficPlayerThreshold, 0, 1000);
  const exitMargin = await numSetting(env, "night_mode_exit_margin", CONFIG.lowTrafficExitMargin, 0, 1000);

  const { minutes } = beijingDayMinutes(Date.now());
  const byTime = inWindow(minutes, startTime, endTime);

  const raw = await db.getFlag(env.DB, STATE_KEY);
  const known = raw === "low" || raw === "normal";
  const inLow = raw === "low";
  // 人数触发：已经在低客流时用「阈值 + 余量」退出，否则用「阈值」进入（防抖）
  const byCount = online === null ? false : online < threshold + (inLow ? exitMargin : 0);

  const wantLow = byTime || byCount;
  if (known && wantLow === inLow) return; // 已经是对的那套，什么都不用做

  // 抢锁：只有抢到的轮次真的去写 flag / PUT NW（cron 重叠保护）
  const claimed = await db.claimOrInit(env.DB, STATE_KEY, raw, wantLow ? "low" : "normal");
  if (!claimed) return;

  const failed: string[] = [];

  // 1) Steam 风险开关：低客流 / 正常各一套固定值
  for (const { key, value } of wantLow ? LOW_FLAGS : NORMAL_FLAGS) {
    try {
      await db.setFlag(env.DB, key, value);
    } catch (e) {
      failed.push(`${key}: ${String((e as Error)?.message ?? e)}`);
    }
  }

  // 2) NW High Ping Kick：**读全量 → 只改那两个布尔 → PUT 回去**（和游戏设置一样的规矩）
  const cur = await getHighPingKick(env);
  if (!cur.ok || !cur.data || typeof cur.data !== "object") {
    failed.push(`high-ping-kick GET 失败：HTTP ${cur.status}`);
  } else {
    const src = cur.data as Record<string, unknown>;
    const payload: Record<string, unknown> = {};
    for (const k of HPK_BOOL_KEYS) payload[k] = !wantLow;
    for (const k of HPK_PASS_KEYS) payload[k] = src[k];
    const put = await setHighPingKick(env, payload);
    if (!put.ok) failed.push(`high-ping-kick PUT 失败：HTTP ${put.status}`);
  }

  // 3) 对局计分间隔：低客流 30s / 正常 24s（面板「低客流模式」板块可改，夹到 18~30）。
  //    写失败**不算整轮失败**（不把 state 打回 unknown，否则每分钟重写一遍 5 个 flag），
  //    只记待重试，下一分钟开头再试。
  const wantSec = wantLow
    ? await clampedSeconds(env, "low_traffic_tick_low", CONFIG.lowTrafficScorePeriodLow)
    : await clampedSeconds(env, "low_traffic_tick_normal", CONFIG.lowTrafficScorePeriodNormal);
  if (await applyScorePeriod(env, wantSec)) await db.setFlag(env.DB, TICK_RETRY_KEY, "");
  else await db.setFlag(env.DB, TICK_RETRY_KEY, String(wantSec));

  const why = byTime
    ? wantLow
      ? `时间窗 ${startTime}–${endTime}`
      : `时间窗结束`
    : `在线 ${online ?? "?"} 人${wantLow ? ` < 阈值 ${threshold}` : ` ≥ 阈值 ${threshold}+${exitMargin}`}`;

  if (failed.length === 0) {
    console.log(`[low-traffic] ${wantLow ? "切到低客流设置" : "恢复正常设置"}（${why}）`);
    return;
  }

  // 失败：状态改回 unknown → 下一分钟自动重试（不会卡在「以为已经切过」）
  await db.setFlag(env.DB, STATE_KEY, "unknown");
  await db.logError(env.DB, "low-traffic", `${wantLow ? "低客流" : "正常"}设置部分失败（${why}）：${failed.join(" | ")}`);
}
