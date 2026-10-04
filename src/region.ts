// Steam 账户区域限制：非中国大陆 / 港澳台 / 新加坡 / 马来西亚（且挂了区域信息）→ 直接永久封禁 + 标记 region_allow=false
// 静默处理：封禁不发服务器内公告/私聊，只写库+记 actions（避免刷屏）
// 没挂区域信息 → 不处理（保持默认 region_allow=true）
// regionWhitelist 里的 steamid 豁免：不查 Steam、不封禁，并复位 region_allow

import { CONFIG } from "./config";
import * as db from "./db";
import { banPlayer } from "./rcon";
import { getSteamRegions } from "./steam";
import type { Env } from "./types";
import type { PlayerInfo } from "./util";

export async function regionCheck(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.regionCheckEnabled) return;
  if (!env.STEAM_API_KEY) return;
  if ((await db.getFlag(env.DB, "region_check")) === "0") return;

  const players = list.filter((p) => p.steamId);
  if (players.length === 0) return;

  // 白名单豁免：不查 Steam、不封禁；并复位 region_allow（条件更新，值没变不写库）
  const wl = new Set(CONFIG.regionWhitelist);
  const targets: PlayerInfo[] = [];
  for (const p of players) {
    if (wl.has(p.steamId)) await db.setRegionAllow(env.DB, p.steamId, true);
    else targets.push(p);
  }
  if (targets.length === 0) return;

  const regions = await getSteamRegions(env.STEAM_API_KEY, targets.map((p) => p.steamId));
  const allowed = new Set(CONFIG.regionAllowedCodes.map((c) => c.toUpperCase()));

  for (const p of targets) {
    const region = regions.get(p.steamId);
    if (!region) continue; // 没挂区域信息 → 不处理

    const ok = allowed.has(region);
    if (ok) {
      // 之前被封过但区域改合规了 → 复位（条件更新，值没变不写库）
      await db.setRegionAllow(env.DB, p.steamId, true);
      continue;
    }

    // 不合规：先确保有玩家行，再标记 region_allow=false
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.setRegionAllow(env.DB, p.steamId, false);

    // 同一玩家只封一次（actions.action='regionban' 去重），失败则删记录下分钟重试
    const queued = await db.queueActionOnce(env.DB, p.steamId, p.name, "regionban", CONFIG.regionBanReason);
    if (!queued) continue;
    // 静默封禁：不发服务器内消息（公告/私聊都省了，避免刷屏）
    const r = await banPlayer(env, p.steamId, CONFIG.regionBanReason);
    if (r.ok) {
      await db.markActionExecuted(env.DB, p.steamId);
    } else {
      await db.deleteAction(env.DB, p.steamId, "regionban");
    }
    console.log(`[region] ban ${p.name} (${p.steamId}) region=${region} -> ${r.status}`);
  }
}
