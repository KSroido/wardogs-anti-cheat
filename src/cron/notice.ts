// 定时全服播报（卡车规则等）：由每分钟 cron 调用，按间隔（默认每 10 分钟）全服广播一次。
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

const LAST_KEY = "truck_notice_at";

/** 每分钟调用：距上次成功播报满 truckNoticeIntervalMinutes 分钟就再播一次（重叠轮次只有一个播） */
export async function truckNotice(env: Env): Promise<void> {
  if (!CONFIG.truckNoticeEnabled) return;
  if ((await db.getFlag(env.DB, "truck_notice")) === "0") return;

  const msg = CONFIG.truckNotice.trim();
  if (!msg) return;

  const intervalMs = Math.max(1, CONFIG.truckNoticeIntervalMinutes) * 60_000;
  const raw = await db.getFlag(env.DB, LAST_KEY);
  const last = Number(raw || "0");
  if (Number.isFinite(last) && last > 0 && Date.now() - last < intervalMs) return;

  // 抢锁：重叠的两轮里只有一轮能把 flag 从旧值改成现在 → 只有它会播
  const stamp = String(Date.now());
  const claimed = raw === null ? await db.initFlag(env.DB, LAST_KEY, stamp) : await db.claimFlag(env.DB, LAST_KEY, raw, stamp);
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