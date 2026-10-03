// 定时任务（每分钟 cron）：更新「满人」flag + 满人时轮询玩家列表检测改名 + 赞助商欢迎状态迁移 + 进服私聊

import { CONFIG } from "./config";
import * as db from "./db";
import { getPlayers, getStatus } from "./rcon";
import type { Env } from "./types";
import { extractPlayerCount, extractPlayerList, nowIso } from "./util";
import { welcomePoll } from "./welcome";
import { joinPoll } from "./join";

export async function runMinuteJob(env: Env): Promise<void> {
  // 1) 服务器状态 → 更新 server_full flag（人数 > 阈值才开启检测）
  const status = await getStatus(env);
  const count = extractPlayerCount(status.data);
  const full = count > CONFIG.serverFullThreshold;
  await db.setFlag(env.DB, "server_full", full ? "1" : "0");

  // 2) 拉玩家列表（欢迎播报 + 改名检测共用）
  const players = await getPlayers(env);
  const list = extractPlayerList(players.data);

  // 3) 赞助商欢迎状态迁移（同一局内，按 flag 判断重进）
  await welcomePoll(env, players);

  // 3.5) 进服私聊：按 server-log 的 join 事件，给每个新进服玩家单独发悄悄话
  await joinPoll(env);

  // 4) 满人时才做改名检测
  if (!full) return;
  for (const p of list) {
    if (!p.steamId) continue;
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.recordName(env.DB, p.steamId, p.name, "", nowIso());
  }
}
