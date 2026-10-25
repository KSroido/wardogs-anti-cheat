// 定时全服播报：由每分钟 cron 调用。
//   - 卡车规则：按间隔（默认每 15 分钟）全服广播一次；
//   - 饭点提醒：北京时间 11:30 / 17:30 各广播一次（每天每点只发一次）。
//
// 间隔判定用 D1 flag `truck_notice_at` 记录「上次成功播报时间」：
// - 只有广播成功才更新时间戳；失败不更新，下一分钟 cron 自动重试。
// - 运行时可用 D1 flag `truck_notice=0` 关闭，或改 config.ts 的 truckNoticeIntervalMinutes 调整间隔。
//
// ⚠️ 抢锁（重要，别改回「先判断后写」）：cron 是每分钟触发，但 Cloudflare **不会**等上一轮
// 跑完才触发下一轮 —— 满人时一轮几十秒，两轮会重叠。原来的写法是
// 「读 flag → 判断够没够间隔 → 播 → 写 flag」，中间没有任何互斥：
// 重叠的两轮读到同一个旧值、都觉得该播，于是**同一个 10 分钟窗口播两遍**。
// 现在改成用 db.claimFlag 做原子条件更新（只有把 flag 从「我读到的旧值」改成 now 的那个执行者
// 才算抢到），重叠时只有一轮会真的播。播失败则条件回滚（值还是我写的才还原）→ 下分钟重试。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast } from "../shared/rcon";
import type { Env } from "../shared/types";
import { beijingDayMinutes } from "../shared/util";

const LAST_KEY = "truck_notice_at";

/** 每分钟调用：距上次成功播报满 truckNoticeIntervalMinutes 分钟就再播一次（重叠轮次只有一个播） */
export async function truckNotice(env: Env): Promise<void> {
  if (!CONFIG.truckNoticeEnabled) return;
  if ((await db.getFlag(env.DB, "truck_notice")) === "0") return;

  // 文案**优先 D1 `settings.truckNotice`**（面板「文本」区可随时改），留空则回退 config.ts 的默认值
  const configured = (await db.getSetting(env.DB, "truckNotice")) ?? "";
  const msg = (configured.trim() || CONFIG.truckNotice).trim();
  if (!msg) return;

  /**
   * 播报间隔（分钟）**优先 D1 `settings.truck_notice_interval`**（面板「卡车规则播报文案」板块里可改）：
   * - 这个 key **不存在**（从没在面板上保存过）→ 用 config.ts 的 `truckNoticeIntervalMinutes`（默认 12）；
   * - 保存成**空串** → **关闭该功能**（面板上的「留空 = 关闭该功能」就是这条）；
   * - 有数字 → 用它（非数字/≤0 也按关闭处理，避免「每 0 分钟」把广播打成刷屏）。
   */
  const rawInterval = await db.getSetting(env.DB, "truck_notice_interval");
  let intervalMinutes: number;
  if (rawInterval === null) {
    intervalMinutes = CONFIG.truckNoticeIntervalMinutes;
  } else {
    const trimmed = rawInterval.trim();
    if (!trimmed) return; // 留空 = 关闭
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) {
      await db.logError(env.DB, "notice", `truck notice interval 非法（${JSON.stringify(trimmed)}）→ 本次不播`);
      return;
    }
    intervalMinutes = Math.floor(n);
  }

  const intervalMs = Math.max(1, intervalMinutes) * 60_000;
  const raw = await db.getFlag(env.DB, LAST_KEY);
  const last = Number(raw || "0");
  if (Number.isFinite(last) && last > 0 && Date.now() - last < intervalMs) return;

  // 抢锁：重叠的两轮里只有一轮能把 flag 从旧值改成现在 → 只有它会播
  const stamp = String(Date.now());
  const claimed = await db.claimOrInit(env.DB, LAST_KEY, raw, stamp);
  if (!claimed) return;

  const r = await broadcast(env, msg);
  if (r.ok) {
    console.log(`[notice] truck broadcast ok stamp=${stamp}`);
  } else {
    await db.logError(env.DB, "notice", `truck broadcast failed: ${r.status}`);
    // 条件回滚（只有 flag 还是我刚写的值时才还原），下一分钟自动重试
    await db.claimFlag(env.DB, LAST_KEY, stamp, raw ?? "0");
  }
}

// ---------- 活动播报（默认关，每 N 分钟一次）----------

const EVENT_LAST_KEY = "event_notice_at";

/**
 * 活动播报：距上次成功播报满 `eventNoticeIntervalMinutes`（默认 30）分钟就全服广播一次。
 *
 * - **默认关**：编译期 `CONFIG.eventNoticeEnabled`（false）+ 运行时 flag `event_notice`
 *   **只有显式 `'1'` 才开**（面板「功能开关」→ 活动播报）。两个都开才会播。
 * - 文案优先 D1 `settings.eventNotice`（面板可改），留空回退 config 的 `eventNoticeMessage`。
 * - 间隔优先 D1 `settings.event_notice_interval`：没有该 key / 留空 / 非法 → 用 config 的 30 分钟。
 * - 抢锁 / 失败回滚与 truckNotice 同款（重叠轮次只播一次，失败下一分钟重试）。
 */
export async function eventNotice(env: Env): Promise<void> {
  if (!CONFIG.eventNoticeEnabled) return;
  if ((await db.getFlag(env.DB, "event_notice")) !== "1") return; // 默认关：只有显式 '1' 才开

  const configured = (await db.getSetting(env.DB, "eventNotice")) ?? "";
  const msg = (configured.trim() || CONFIG.eventNoticeMessage).trim();
  if (!msg) return;

  const rawInterval = await db.getSetting(env.DB, "event_notice_interval");
  let intervalMinutes = CONFIG.eventNoticeIntervalMinutes;
  if (rawInterval !== null && rawInterval.trim()) {
    const n = Number(rawInterval.trim());
    if (Number.isFinite(n) && n > 0) intervalMinutes = Math.floor(n);
    else await db.logError(env.DB, "notice", `event notice interval 非法（${JSON.stringify(rawInterval)}）→ 用默认 ${intervalMinutes} 分钟`);
  }

  const intervalMs = Math.max(1, intervalMinutes) * 60_000;
  const raw = await db.getFlag(env.DB, EVENT_LAST_KEY);
  const last = Number(raw || "0");
  if (Number.isFinite(last) && last > 0 && Date.now() - last < intervalMs) return;

  const stamp = String(Date.now());
  const claimed = await db.claimOrInit(env.DB, EVENT_LAST_KEY, raw, stamp);
  if (!claimed) return;

  const r = await broadcast(env, msg);
  if (r.ok) {
    console.log(`[notice] event broadcast ok stamp=${stamp}`);
  } else {
    await db.logError(env.DB, "notice", `event broadcast failed: ${r.status}`);
    await db.claimFlag(env.DB, EVENT_LAST_KEY, stamp, raw ?? "0");
  }
}

// ---------- 饭点提醒 ----------

const MEAL_LAST_KEY = "meal_notice_last";

/**
 * 饭点提醒：北京时间到 `mealNoticeTimes` 里的点（含 `mealNoticeGraceMinutes` 宽限）全服广播一次。
 * 每天每个点只发一次（flag `meal_notice_last` 存 `YYYY-MM-DD HH:MM`）。
 * 抢锁 + 失败回滚与 truckNotice 同款：重叠轮次只播一次，播失败下分钟在宽限内重试。
 */
export async function mealNotice(env: Env): Promise<void> {
  if (!CONFIG.mealNoticeEnabled) return;
  if ((await db.getFlag(env.DB, "meal_notice")) === "0") return;

  const msg = CONFIG.mealNotice.trim();
  if (!msg) return;

  const { day, minutes } = beijingDayMinutes(Date.now());
  const grace = Math.max(1, Math.floor(CONFIG.mealNoticeGraceMinutes));

  // 找到当前命中的饭点（cron 可能延迟几分钟，用宽限窗口兜底）
  let slot: string | null = null;
  for (const t of CONFIG.mealNoticeTimes) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim());
    if (!m) continue;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh > 23 || mm > 59) continue;
    const target = hh * 60 + mm;
    if (minutes >= target && minutes < target + grace) {
      slot = `${day} ${String(hh).padStart(2, "0")}:${m[2]}`;
      break;
    }
  }
  if (!slot) return;

  const raw = await db.getFlag(env.DB, MEAL_LAST_KEY);
  if (raw === slot) return; // 这个点今天已经发过

  const claimed = await db.claimOrInit(env.DB, MEAL_LAST_KEY, raw, slot);
  if (!claimed) return;

  const r = await broadcast(env, msg);
  if (r.ok) {
    console.log(`[notice] meal broadcast ok slot=${slot}`);
  } else {
    await db.logError(env.DB, "notice", `meal broadcast failed: ${r.status}`);
    // 条件回滚，宽限窗口内下分钟重试
    await db.claimFlag(env.DB, MEAL_LAST_KEY, slot, raw ?? "0");
  }
}