// 夜间模式：北京时间到点，自动切换一批检测开关（**夜间和白天各是一套固定值**）
//
//   到「夜间模式打开时刻」（默认北京 23:00，面板可改）→ 切到**夜间设置**：
//     开 → `region_country`（Steam 风险：区域黑名单，真封禁）
//     关 → `region_level`（等级过低）/ `region_privacy`（账号私密）/ `region_noprofile`（未创建资料页）
//           / `region_vac`（VAC+游戏封禁，600 天内 → 封禁）
//     关 → Nightwatch「Automation → High Ping Kick」的两个开关（`workspaceEnabled` + `enabled`）
//   到「夜间模式关闭时刻」（默认北京 09:00，面板可改）→ 切回**白天设置**（上面这些反过来）：
//     关 `region_country`；开 `region_level` / `region_privacy` / `region_noprofile` / `region_vac`；开 High Ping Kick
//
// ⚠️ **只在到点那一刻（+宽限）执行，不追溯**：不做「错过了就补一次」——
// 过了宽限窗口就当这天没发生。（宽限只是容忍 cron 抖动，和饭点提醒同款。）
// 每个方向每天最多执行一次：flag `night_mode_off` / `night_mode_on` 存 `YYYY-MM-DD HH:MM`（北京）。
// 执行失败**条件回滚** flag → 宽限窗口内下一分钟自动重试。
//
// 可调项（都存 D1 `settings`，面板「夜间模式时间」板块可改，留空/非法用 config.ts 兜底）：
//   `night_mode_off_time`（HH:MM，= 进入夜间）/ `night_mode_on_time`（HH:MM，= 恢复白天）/ `night_mode_grace`（分钟）
// 运行时开关：D1 flag `night_mode`（**默认开**，`'0'` 才关；面板「功能开关」里有）。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { getHighPingKick, setHighPingKick } from "../shared/rcon";
import type { Env } from "../shared/types";
import { beijingDayMinutes } from "../shared/util";

/**
 * **夜间设置**：到「夜间模式打开时刻」时要写入的 D1 flag 值（`"1"` 开 / `"0"` 关）。
 * 区域黑名单夜间开（没人盯着时硬拦），其余四项概率性/易误伤的夜间关；VAC 也一起关。
 */
const NIGHT_FLAGS: { key: string; value: string }[] = [
  { key: "region_country", value: "1" },
  { key: "region_level", value: "0" },
  { key: "region_privacy", value: "0" },
  { key: "region_noprofile", value: "0" },
  { key: "region_vac", value: "0" }
];
/**
 * **白天设置**：到「夜间模式关闭时刻」时恢复的值 —— 就是上面那套的反面。
 * （区域黑名单白天关、其余四项 + VAC 白天开。）
 */
const DAY_FLAGS: { key: string; value: string }[] = [
  { key: "region_country", value: "0" },
  { key: "region_level", value: "1" },
  { key: "region_privacy", value: "1" },
  { key: "region_noprofile", value: "1" },
  { key: "region_vac", value: "1" }
];

const OFF_LAST_KEY = "night_mode_off";
const ON_LAST_KEY = "night_mode_on";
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

/** 读面板上的时刻设置（`HH:MM`）；留空/非法 → 用 config 兜底 */
async function timeSetting(env: Env, key: string, fallback: string): Promise<string> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  return parseHHMM(raw) === null ? fallback : raw;
}

/** 读面板上的分钟数；留空/非法 → 兜底；再夹到 [min, max] */
async function numSetting(env: Env, key: string, fallback: number, min: number, max: number): Promise<number> {
  const raw = ((await db.getSetting(env.DB, key)) ?? "").trim();
  const n = raw === "" ? NaN : Number(raw); // ⚠️ 空串不能当 0
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** 当前是否正好命中某个时间点；命中返回 { key, slot, want }，否则 null */
function dueSlot(
  day: string,
  minutes: number,
  offTime: string,
  onTime: string,
  graceMinutes: number
): { key: string; slot: string; want: boolean } | null {
  const points = [
    { key: OFF_LAST_KEY, time: offTime, want: false },
    { key: ON_LAST_KEY, time: onTime, want: true }
  ];
  for (const p of points) {
    const target = parseHHMM(p.time);
    if (target === null) continue;
    if (minutes >= target && minutes < target + graceMinutes) {
      return { key: p.key, slot: `${day} ${String(p.time).trim()}`, want: p.want };
    }
  }
  return null;
}

/** 每分钟由 cron 调用；99% 的分钟在这里就 return 了（不碰 NW） */
export async function nightMode(env: Env): Promise<void> {
  if (!CONFIG.nightModeEnabled) return; // 编译期总开关
  if ((await db.getFlag(env.DB, SWITCH_KEY)) === "0") return; // 运行时开关（面板，默认开）

  const offTime = await timeSetting(env, "night_mode_off_time", CONFIG.nightModeOffTime);
  const onTime = await timeSetting(env, "night_mode_on_time", CONFIG.nightModeOnTime);
  const graceMinutes = await numSetting(env, "night_mode_grace", CONFIG.nightModeGraceMinutes, 1, 60);

  const { day, minutes } = beijingDayMinutes(Date.now());
  const due = dueSlot(day, minutes, offTime, onTime, graceMinutes);
  if (!due) return;

  // 每个方向每天一次：先在 D1 上原子抢锁（cron 会重叠，见 notice.ts 的说明）
  const raw = await db.getFlag(env.DB, due.key);
  if (raw === due.slot) return; // 今天这个点已经执行过
  const claimed = await db.claimOrInit(env.DB, due.key, raw, due.slot);
  if (!claimed) return; // 别的轮次抢到了

  const failed: string[] = [];

  // 1) Steam 风险开关：夜间 / 白天各一套固定值（`due.want === false` = 进入夜间）
  const flags = due.want ? DAY_FLAGS : NIGHT_FLAGS;
  for (const { key, value } of flags) {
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
    for (const k of HPK_BOOL_KEYS) payload[k] = due.want;
    for (const k of HPK_PASS_KEYS) payload[k] = src[k];
    const put = await setHighPingKick(env, payload);
    if (!put.ok) failed.push(`high-ping-kick PUT 失败：HTTP ${put.status}`);
  }

  if (failed.length === 0) {
    console.log(`[night-mode] ${due.want ? "切回白天设置" : "切到夜间设置"}完成 slot=${due.slot}`);
    return;
  }

  await db.logError(env.DB, "night-mode", `${due.slot} 部分失败：${failed.join(" | ")}`);
  // 条件回滚（值还是我写的才还原）→ 宽限窗口内下一分钟重试
  await db.claimFlag(env.DB, due.key, due.slot, raw ?? "0");
}
