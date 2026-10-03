// 赞助商欢迎播报逻辑

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast, getPlayers } from "./rcon";
import type { Env } from "./types";
import { extractPlayerList } from "./util";

type PlayerItem = { steamId: string; name: string; faction: string };

/**
 * 新对局时（matchId 变化）：欢迎所有在线的赞助商，设置 flag。
 * - 在线 → 发欢迎 + flag=1（加入 welcome_flagged）
 * - 离线 → flag=0（不加入 welcome_flagged，即清空）
 */
export async function welcomeOnNewMatch(env: Env): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (CONFIG.welcomeList.length === 0) return;

  const players = await getPlayers(env);
  // 拉取失败时不能当成「全员离线」，否则会把 flag 全清掉导致恢复后重复播报
  if (!players.ok) return;
  const list = extractPlayerList(players.data);
  const onlineIds = new Set(list.map((p) => p.steamId));
  const nameMap = new Map(list.map((p) => [p.steamId, p.name]));

  const flagged: string[] = [];
  for (const id of CONFIG.welcomeList) {
    if (onlineIds.has(id)) {
      await broadcast(env, `欢迎赞助商 ${nameMap.get(id) || id} 进入游戏~`);
      flagged.push(id);
    }
  }
  await db.setFlag(env.DB, "welcome_flagged", flagged.join(","));
}

/**
 * 每分钟轮询（同一局内）：按 flag + 在线状态做状态迁移。
 * - flag=1 且在线 → 不动
 * - flag=1 且离线 → flag=0
 * - flag=0 且离线 → 保持 0
 * - flag=0 且在线 → flag=1 + 发欢迎
 */
export async function welcomePoll(env: Env, list: PlayerItem[], onlineOk: boolean): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (CONFIG.welcomeList.length === 0) return;
  // 拉取失败时不动 flag，等下一分钟再判，避免把在线的人误判成离线而重复播报
  if (!onlineOk) return;

  const onlineIds = new Set(list.map((p) => p.steamId));
  const nameMap = new Map(list.map((p) => [p.steamId, p.name]));
  const flagged = new Set((await db.getFlag(env.DB, "welcome_flagged") ?? "").split(",").filter(Boolean));

  for (const id of CONFIG.welcomeList) {
    const isOnline = onlineIds.has(id);
    const isFlagged = flagged.has(id);

    if (isFlagged && isOnline) {
      continue;
    } else if (isFlagged && !isOnline) {
      flagged.delete(id);
    } else if (!isFlagged && isOnline) {
      await broadcast(env, `欢迎赞助商 ${nameMap.get(id) || id} 进入游戏~`);
      flagged.add(id);
    }
  }

  await db.setFlag(env.DB, "welcome_flagged", [...flagged].join(","));
}
