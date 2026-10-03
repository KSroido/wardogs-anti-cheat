// 定时任务（每分钟 cron）：更新「满人」flag + 满人时轮询玩家列表检测改名 + 赞助商欢迎状态迁移

import { CONFIG } from "./config";
import * as db from "./db";
import { getPlayers, getStatus } from "./rcon";
import type { Env } from "./types";
import { extractPlayerList, nowIso } from "./util";
import { welcomePoll } from "./welcome";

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
  await welcomePoll(env, list, players.ok);

  // 4) 满人时才做改名检测
  if (!full) return;
  for (const p of list) {
    if (!p.steamId) continue;
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.recordName(env.DB, p.steamId, p.name, "", nowIso());
  }
}

function extractPlayerCount(data: unknown): number {
  const o = (data ?? {}) as Record<string, unknown>;
  const players = (o.players ?? {}) as Record<string, unknown>;
  const n = Number(players.current ?? 0);
  return Number.isFinite(n) ? n : 0;
}
