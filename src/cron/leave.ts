// 管理员下线提醒：消费 kill feed 的实时 `player_left` 事件，检测到 adminLeaveWatch 名单里的人
// 下线就全服播报。（Season 2 起不再轮询 Nightwatch /server-log 的 leave 事件 —— feed 直接给。）
//
// ⚠️ 当前**默认关闭**（`CONFIG.adminLeaveEnabled=false`）；运行时还可用 D1 flag `admin_leave=0` 强制关闭。
// 关着时本模块也照常跑：只推进 `feed_cursor_player_left` 游标（防 feed_events 无限堆积），不播报。
//
// 去重三层：
//   ① 游标 flags.feed_cursor_player_left 逐条原子推进（player_left 的游标只有这里推）；
//   ② feed_events 的 UNIQUE(type, event_id) 在入库时就去掉了 Nightwatch 重发；
//   ③ 同一玩家冷却 flags.leave_last_sent（adminLeaveRepeatGuardMinutes）—— 一次下线可能
//      产生多条事件时，合并成只播一次。
//
// 首次运行只落游标、**不回补历史**。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast } from "../shared/rcon";
import type { Env } from "../shared/types";

/** 每个 steamId 上次「下线播报」时间（毫秒），用于冷却去重 */
const SENT_KEY = "leave_last_sent";

function parseSent(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** 每分钟调用（cron）：把**新的** player_left 事件里属于 adminLeaveWatch 的玩家转成全服播报。 */
export async function leavePoll(env: Env): Promise<void> {
  // 运行时开关：`admin_leave=0` 强制关闭（连游标都不推——但那样 feed_events 会无限堆积，
  // 所以关着时也要推进游标，只是不播报）
  const enabled = CONFIG.adminLeaveEnabled && (await db.getFlag(env.DB, "admin_leave")) !== "0";

  const watch = db.getList("adminLeaveWatch");
  const msg = CONFIG.adminLeaveAnnounce.trim();

  const cursor = await db.getFeedCursor(env.DB, "player_left");
  const rows = await db.listFeedEvents(env.DB, "player_left", cursor, 100);
  if (rows.length === 0) return;

  // 首次运行（游标 = 0）：只落游标、不回补历史
  if (cursor === 0) {
    await db.setFeedCursor(env.DB, "player_left", rows[rows.length - 1].id);
    return;
  }

  const watchSet = new Set(watch);
  const guardMs = Math.max(0, CONFIG.adminLeaveRepeatGuardMinutes) * 60_000;
  const sent = parseSent(await db.getFlag(env.DB, SENT_KEY));
  const now = Date.now();
  let dirty = false;

  // 游标**逐条原子推进**：处理一条之前先把 `feed_cursor_player_left` 从「本轮读到的值」改成这条 id，
  // 抢到才处理。重叠的两轮 cron 只有一个能拿到同一批事件，不会播两遍。
  // （player_left 的游标只有这里推 —— join.ts 只管 player_joined。）
  let owned = cursor;
  for (const row of rows) {
    if (!(await db.claimFeedCursor(env.DB, "player_left", owned, row.id))) break; // 丢锁 → 另一轮在处理
    owned = row.id;

    if (!enabled) continue; // 功能关着：只推进游标（防 feed_events 无限堆积），不播报
    if (!watchSet.has(row.steam_id)) continue; // 只播报名单内的人
    // ③ 同一玩家冷却：一次下线可能产生多条事件 → 窗口内只播一次
    if (guardMs > 0 && now - (sent[row.steam_id] ?? 0) < guardMs) continue;

    const b = await broadcast(env, msg);
    if (b.ok) {
      sent[row.steam_id] = now;
      dirty = true;
      console.log(`[leave] watched ${row.steam_id} left -> announced`);
    } else {
      await db.logError(env.DB, "leave", `admin-leave broadcast failed: ${b.status}`);
    }
  }

  // 冷却表落盘（只在本轮真播出去时写）
  if (dirty) await db.setFlag(env.DB, SENT_KEY, JSON.stringify(sent));
}
