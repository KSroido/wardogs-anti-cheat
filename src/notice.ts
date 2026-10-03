// 定时全服播报（卡车规则等）：由每分钟 cron 调用，按间隔（默认每 10 分钟）全服广播一次。
//
// 间隔判定用 D1 flag `truck_notice_at` 记录「上次成功播报时间」：
// - 只有广播成功才更新时间戳；失败不更新，下一分钟 cron 自动重试。
// - 运行时可用 D1 flag `truck_notice=0` 关闭，或改 config.ts 的 truckNoticeIntervalMinutes 调整间隔。

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast } from "./rcon";
import type { Env } from "./types";

const LAST_KEY = "truck_notice_at";

/** 每分钟调用：距上次成功播报满 truckNoticeIntervalMinutes 分钟就再播一次 */
export async function truckNotice(env: Env): Promise<void> {
  if (!CONFIG.truckNoticeEnabled) return;
  if ((await db.getFlag(env.DB, "truck_notice")) === "0") return;

  const msg = CONFIG.truckNotice.trim();
  if (!msg) return;

  const intervalMs = Math.max(1, CONFIG.truckNoticeIntervalMinutes) * 60_000;
  const last = Number((await db.getFlag(env.DB, LAST_KEY)) || 0);
  if (Number.isFinite(last) && last > 0 && Date.now() - last < intervalMs) return;

  const r = await broadcast(env, msg);
  if (r.ok) {
    await db.setFlag(env.DB, LAST_KEY, String(Date.now()));
  } else {
    await db.logError(env.DB, "notice", `truck broadcast failed: ${r.status}`);
  }
}
