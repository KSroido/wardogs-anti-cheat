// 定时任务（每分钟 cron）：更新「满人」flag + 满人时轮询玩家列表检测改名

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast, getPlayers, getStatus } from "./rcon";
import type { Env } from "./types";
import { nowIso } from "./util";

export async function runMinuteJob(env: Env): Promise<void> {
  // 1) 服务器状态 → 更新 server_full flag（人数 > 阈值才开启检测）
  const status = await getStatus(env);
  const count = extractPlayerCount(status.data);
  const full = count > CONFIG.serverFullThreshold;
  await db.setFlag(env.DB, "server_full", full ? "1" : "0");

  // 2) 拉玩家列表（欢迎播报 + 改名检测共用）
  const players = await getPlayers(env);
  const list = extractPlayerList(players.data);

  // 3) 欢迎播报（老板名单，每局播报一次，与满人无关）
  await welcomeJob(env, list);

  // 4) 满人时才做改名检测
  if (!full) return;
  for (const p of list) {
    if (!p.steamId) continue;
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.recordName(env.DB, p.steamId, p.name, "", nowIso());
  }
}

/**
 * 欢迎播报：老板名单里的玩家。
 * - 每次加入/重进（离线→在线）都播报
 * - 每局新开（matchId 变化）时，仍在线的老板也播报一次
 */
async function welcomeJob(env: Env, list: Array<{ steamId: string; name: string; faction: string }>): Promise<void> {
  if (!CONFIG.welcomeEnabled) return; // 暂停开关
  if (CONFIG.welcomeList.length === 0) return;
  const currentMatch = await db.getFlag(env.DB, "current_match");
  if (!currentMatch) return; // 还没有对局信息（还没击杀），跳过

  const welcomeSet = new Set(CONFIG.welcomeList);
  const currentOnline = new Set(list.filter((p) => p.steamId).map((p) => p.steamId));
  const prevOnline = new Set((await db.getFlag(env.DB, "welcome_prev_online") ?? "").split(",").filter(Boolean));
  const welcomeMatch = await db.getFlag(env.DB, "welcome_match");
  const isNewMatch = welcomeMatch !== currentMatch;

  const nameMap = new Map(list.map((p) => [p.steamId, p.name]));
  for (const id of welcomeSet) {
    if (!currentOnline.has(id)) continue;
    const joined = !prevOnline.has(id); // 加入（上一轮不在线，这一轮在线）
    if (joined || isNewMatch) {
      await broadcast(env, `欢迎赞助商 ${nameMap.get(id) || id} 进入游戏~`);
    }
  }

  await db.setFlag(env.DB, "welcome_prev_online", [...currentOnline].join(","));
  await db.setFlag(env.DB, "welcome_match", currentMatch);
}

function extractPlayerCount(data: unknown): number {
  const o = (data ?? {}) as Record<string, unknown>;
  const players = (o.players ?? {}) as Record<string, unknown>;
  const n = Number(players.current ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function extractPlayerList(data: unknown): Array<{ steamId: string; name: string; faction: string }> {
  const o = (data ?? {}) as Record<string, unknown>;
  const arr = o.players;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p): p is Record<string, unknown> => p != null && typeof p === "object")
    .map((p) => ({
      steamId: String(p.steamId ?? ""),
      name: String(p.name ?? ""),
      faction: String(p.faction ?? "")
    }));
}
