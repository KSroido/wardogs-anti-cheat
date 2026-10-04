// Steam 账户区域限制：**黑名单**模式 —— 区域在 regionBlockedCodes 里（泰国/柬埔寨/印度/缅甸/菲律宾/印尼）
// 且挂了区域信息 → 直接永久封禁 + 标记 region_allow=0；其它国家（含没挂区域的）一律放过。
// 消息策略：默认静默；每 regionAnnounceEvery（4）个封禁才广播一次 regionAnnounceTemplate
//（`xxx因steam作弊特征码被封禁`，只带这一个人名，中间被封的名字忽略不发）
// 没挂区域信息 → 不处理（保持默认 region_allow=1）
// regionWhitelist 里的 steamid 豁免：不查 Steam、不封禁，并复位 region_allow

import { CONFIG } from "./config";
import * as db from "./db";
import { banPlayer, broadcast } from "./rcon";
import { getSteamRegions } from "./steam";
import type { Env } from "./types";
import type { PlayerInfo } from "./util";

/** 已成功封禁计数（发消息节流用，存 D1 flags） */
const ANNOUNCE_COUNT_KEY = "region_ban_count";

/**
 * 每封禁 regionAnnounceEvery 个才发一次服务器内消息，文案 regionAnnounceTemplate
 * （只带这一个人名，中间被封的名字忽略不发）。广播失败不计数，下一个被封的人再试。
 */
async function maybeAnnounce(env: Env, name: string): Promise<void> {
  const every = Math.max(0, Math.floor(CONFIG.regionAnnounceEvery));
  if (every <= 0) return;
  const cur = Number((await db.getFlag(env.DB, ANNOUNCE_COUNT_KEY)) || "0");
  const n = (Number.isFinite(cur) && cur > 0 ? cur : 0) + 1;
  const msg = CONFIG.regionAnnounceTemplate.replace("{name}", name);
  const r = await broadcast(env, msg);
  if (!r.ok) {
    await db.logError(env.DB, "region", `announce failed: ${r.status}`);
    return;
  }
  await db.setFlag(env.DB, ANNOUNCE_COUNT_KEY, String(n));
}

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
  // 黑名单：只有这些国家封，其它（含没挂区域的）一律放过
  const blocked = new Set(CONFIG.regionBlockedCodes.map((c) => c.toUpperCase()));

  for (const p of targets) {
    const region = regions.get(p.steamId);
    if (!region) continue; // 没挂区域信息 → 不处理

    if (!blocked.has(region)) {
      // 区域不在封禁名单（或之前被封过现已合规）→ 复位（条件更新，值没变不写库）
      await db.setRegionAllow(env.DB, p.steamId, true);
      continue;
    }

    // 不合规：先确保有玩家行，再标记 region_allow=false
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    await db.setRegionAllow(env.DB, p.steamId, false);

    // 同一玩家只封一次（actions.action='regionban' 去重），失败则删记录下分钟重试
    const queued = await db.queueActionOnce(env.DB, p.steamId, p.name, "regionban", CONFIG.regionBanReason);
    if (!queued) continue;
    // 封禁本身不直接发消息；发消息由 maybeAnnounce 按「每 N 个」节流
    const r = await banPlayer(env, p.steamId, CONFIG.regionBanReason);
    if (r.ok) {
      await db.markActionExecuted(env.DB, p.steamId);
      // 每 regionAnnounceEvery 个才发一次消息，中间的封禁忽略
      await maybeAnnounce(env, p.name);
    } else {
      await db.deleteAction(env.DB, p.steamId, "regionban");
    }
    console.log(`[region] ban ${p.name} (${p.steamId}) region=${region} -> ${r.status}`);
  }
}
