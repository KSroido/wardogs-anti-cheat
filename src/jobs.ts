// 定时任务（每分钟 cron）：更新「满人」flag + 满人时轮询玩家列表检测改名 + 进服处理（join 事件：私聊须知 + 赞助商广播）+ 定时全服播报（卡车规则）

import { CONFIG } from "./config";
import * as db from "./db";
import { getPlayers, getStatus } from "./rcon";
import type { Env } from "./types";
import { extractPlayerCount, extractPlayerList, nowIso } from "./util";
import { balancePoll } from "./balance";
import { joinPoll } from "./join";
import { truckNotice } from "./notice";
import { regionCheck } from "./region";
import { dailyReservedSlots } from "./reserved";

export async function runMinuteJob(env: Env, ctx?: ExecutionContext): Promise<void> {
  console.log(`[cron] DBG start ${new Date().toISOString()}`);
  // 1) 服务器状态 → 更新 server_full flag（人数 > 阈值才开启检测）
  const status = await getStatus(env);
  const count = extractPlayerCount(status.data);
  const full = count >= CONFIG.serverFullThreshold;
  await db.setFlag(env.DB, "server_full", full ? "1" : "0");

  // 2) 拉玩家列表（欢迎播报 + 改名检测 + 自动平衡共用）
  const players = await getPlayers(env);
  const list = extractPlayerList(players.data);

  // 3) 进服处理（join 事件）：所有人私聊须知；赞助商额外全服广播「欢迎赞助商 xxx 进入游戏~」
  //    人数一并传进去：暖服期（<= warmupTipMaxPlayers）picked 时给一次暖服提示悄悄话
  await joinPoll(env, ctx, list.length);

  // 3.5) 自动平衡（满人才检测；已开始的计划即使掉出满人也执行完）
  await balancePoll(env, ctx, full, list);

  // 3.55) Steam 账户区域限制：非中国大陆/港澳台/新加坡/马来西亚/日本（且挂了区域）→ 永ban（与满人无关）
  await regionCheck(env, list);

  // 3.6) 暖服奖励：人数跨越阈值（上一轮 < N，这一轮 >= N）时给在场所有人叠加免排卡 + 公告 + 抽奖（与满人无关）
  await dailyReservedSlots(env, list);

  // 3.7) 定时全服播报（卡车规则，每 truckNoticeIntervalMinutes 分钟一次，与满人无关）
  await truckNotice(env);

  // 4) 满人时才做改名检测（批量：1 次查询 + 1 次 batch，不再逐人 3~4 次 D1 调用）
  if (!full) return;
  await db.syncOnlineNames(
    env.DB,
    list.map((p) => ({ steamId: p.steamId, name: p.name, faction: p.faction })),
    nowIso()
  );
}
