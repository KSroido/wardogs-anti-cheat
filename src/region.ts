// Steam 账户区域限制：非中国大陆 / 港澳台（且挂了区域信息）→ 直接永久封禁 + 标记 region_allow=false
// 没挂区域信息 → 不处理（保持默认 region_allow=true）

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

  const regions = await getSteamRegions(env.STEAM_API_KEY, players.map((p) => p.steamId));
  const allowed = new Set(CONFIG.regionAllowedCodes.map((c) => c.toUpperCase()));

  for (const p of players) {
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
    const r = await banPlayer(env, p.steamId, CONFIG.regionBanReason);
    if (r.ok) {
      await db.markActionExecuted(env.DB, p.steamId);
    } else {
      await db.deleteAction(env.DB, p.steamId, "regionban");
    }
    console.log(`[region] ban ${p.name} (${p.steamId}) region=${region} -> ${r.status}`);
  }
}
