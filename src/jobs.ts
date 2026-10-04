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
  // 1) 服务器状态 → 更新 server_full flag（人数 > 阈值才开启检测）
  const status = await getStatus(env);
  const count = extractPlayerCount(status.data);
  const full = count >= CONFIG.serverFullThreshold;
  await db.setFlag(env.DB, "server_full", full ? "1" : "0");

  // 2) 拉玩家列表（欢迎播报 + 改名检测 + 自动平衡共用）
  const players = await getPlayers(env);
  const list = extractPlayerList(players.data);

  // 3) 进服处理（join 事件）：所有人私聊须知；赞助商额外全服广播「欢迎赞助商 xxx 进入游戏~」
  await joinPoll(env, ctx);

  // 3.5) 自动平衡（满人才检测；已开始的计划即使掉出满人也执行完）
  await balancePoll(env, ctx, full, list);

  // 3.55) Steam 账户区域限制：非中国大陆/港澳台/新加坡/马来西亚/日本（且挂了区域）→ 永ban（与满人无关）
  await regionCheck(env, list);

  // 3.6) 每日预留位赠送：人少（< reservedGrantPlayerLimit）时给进服够久的人额外叠加天数（与满人无关）
  await dailyReservedSlots(env, list);

  // 3.7) 定时全服播报（卡车规则，每 truckNoticeIntervalMinutes 分钟一次，与满人无关）
  await truckNotice(env);

  // 4) 满人时才做改名检测
  if (!full) return;
  for (const p of list) {
    if (!p.steamId) continue;
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.recordName(env.DB, p.steamId, p.name, "", nowIso());
  }
}
