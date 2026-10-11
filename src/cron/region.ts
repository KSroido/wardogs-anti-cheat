// Steam 账户风险检查：对**不在 steamWhitelist** 的在线玩家做五类判定，命中任一即**踢出**（kick，非真封禁）：
//   1) 区域在 steamBlockedCodes 黑名单里（泰/柬/印/缅/菲/印尼/俄）→ 踢出 + 标记 region_allow=0；
//   2) Steam 等级 <= steamLevelBanMax（默认 1，新号）→ 踢出；
//   3) 账号整个私密（communityvisibilitystate === 1，steamBanPrivateProfile）→ 踢出；
//   4) 从未创建 Steam 个人资料页（profilestate === 0，steamBanNoProfile）→ 踢出；
//   5) Steam 封禁记录合计（VAC + 游戏封禁）>= steamBanMinBans（默认 2）→ 踢出。
// 查不到区域/等级/可见性/profilestate/封禁记录一律按「无风险」放过（不误伤）。
// 消息策略：默认静默；每 regionAnnounceEvery 个封禁才广播一次 regionAnnounceTemplate

// steamWhitelist 里的 steamid 豁免：不查 Steam、不封禁，并复位 region_allow；
// steamWhitelistUnban() 另外把**此前已被本检查封过**的白名单玩家回溯解封（从 actions 表反查，不依赖在线列表）

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, kickPlayer, unban } from "../shared/rcon";
import { getSteamBans, getSteamProfiles } from "../shared/steam";
import type { Env } from "../shared/types";
import type { PlayerInfo } from "../shared/util";

/** 已成功封禁计数（发消息节流用，存 D1 flags） */
const ANNOUNCE_COUNT_KEY = "region_ban_count";

/**
 * 每封禁 regionAnnounceEvery 个才发一次服务器内消息，文案 regionAnnounceTemplate
 * （只带这一个人名，中间被封的名字忽略不发）。广播失败会把计数退回去，下一个被封的人再试。
 *
 * 计数是**先抢锁再加**，不是「读完再写」：满人时一轮几十秒、两轮重叠的话，
 * 双方会读到同一个旧计数，于是同一条公告发两遍，计数还多跳一次（后面的公告节奏全乱）。
 */
async function maybeAnnounce(env: Env, name: string): Promise<void> {
  const every = Math.max(0, Math.floor(CONFIG.regionAnnounceEvery));
  if (every <= 0) return;
  const curRaw = await db.getFlag(env.DB, ANNOUNCE_COUNT_KEY);
  const cur = curRaw === null ? 0 : Number(curRaw);
  const base = Number.isFinite(cur) && cur > 0 ? cur : 0;
  const n = base + 1;
  const locked = await db.claimOrInit(env.DB, ANNOUNCE_COUNT_KEY, curRaw, String(n));
  if (!locked) return; // 另一轮正在播公告，这一轮不重复播

  // 关键：只有计数是 every 的整数倍时才真的播，其余只累加计数不播。
  // 否则 every 形同虚设 —— 每个被封的人都会广播一次。
  if (n % every !== 0) return;

  const msg = CONFIG.regionAnnounceTemplate.replace("{name}", name);
  const r = await broadcast(env, msg);
  if (!r.ok) {
    await db.logError(env.DB, "region", `announce failed: ${r.status}`);
    // 广播失败不计数：把计数退回去（抢不回来就算了，只是下一次公告会早一点）
    await db.claimFlag(env.DB, ANNOUNCE_COUNT_KEY, String(n), String(base));
    return;
  }
}

/**
 * 白名单**回溯解封**：`steamWhitelist` 里的玩家若此前已被本检查（action=`regionban`）封过，
 * 直接 `DELETE /api/servers/{id}/bans/{steamId}` 解封，并把记录标记 `reverted`（幂等，不再重复解封）。
 *
 * - 独立于 regionCheck：不查 Steam、不受 `region_check` flag 影响（即使区域检查关了也要能解封）。
 * - 需要在**线玩家列表**之外驱动：被封的玩家根本不在线，所以这里从 D1 `actions` 表反查。
 * - 解封成功（或对方已不在封禁列表 = 404）即标记 reverted，并**复位玩家数据**
 *   （`resetPlayerAfterBan` + `region_allow=1`）；失败写 worker_errors，下轮重试。
 */
export async function steamWhitelistUnban(env: Env): Promise<void> {
  if (!CONFIG.steamWhitelistUnbanEnabled) return;
  const wl = new Set(db.getExemptList("steamWhitelist"));
  if (wl.size === 0) return;

  const rows = await db.listExecutedActions(env.DB, "regionban");
  for (const row of rows) {
    if (!wl.has(row.steamId)) continue;
    const r = await unban(env, row.steamId);
    // 404 = 本来就不在封禁列表里（可能已被人工解封），同样视为完成，避免每分钟空转
    if (r.ok || r.status === 404) {
      await db.markActionReverted(env.DB, row.steamId, "regionban");
      // 解封后复位玩家数据（业力回初始值、清 fired_rules/本局统计/改名记录、region_allow 复位），
      // 保证解封后是「干净」的，不会因残留的 karma=0/旧统计再次命中规则被自动二次封禁。
      await db.resetPlayerAfterBan(env.DB, row.steamId);
      await db.setRegionAllow(env.DB, row.steamId, true);
      console.log(`[region] whitelist unban ${row.name} (${row.steamId}) -> ${r.status}`);
    } else {
      await db.logError(env.DB, "region", `whitelist unban ${row.steamId} failed: ${r.status}`);
    }
  }
}

export async function regionCheck(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.regionCheckEnabled) return;
  if (!env.STEAM_API_KEY) return;
  if ((await db.getFlag(env.DB, "region_check")) === "0") return;

  const players = list.filter((p) => p.steamId);
  if (players.length === 0) return;

  // 白名单豁免：不查 Steam、不封禁；并复位 region_allow（条件更新，值没变不写库）
  const wl = new Set(db.getExemptList("steamWhitelist"));
  const targets: PlayerInfo[] = [];
  for (const p of players) {
    if (wl.has(p.steamId)) await db.setRegionAllow(env.DB, p.steamId, true);
    else targets.push(p);
  }
  if (targets.length === 0) return;

  const ids = targets.map((p) => p.steamId);
  const [profiles, bans] = await Promise.all([
    getSteamProfiles(env.STEAM_API_KEY, ids),
    getSteamBans(env.STEAM_API_KEY, ids)
  ]);
  // 黑名单：只有这些国家封，其它（含没挂区域的）一律放过
  const blocked = new Set(db.getList("steamBlockedCodes").map((c) => c.toUpperCase()));
  // 等级封禁上限；<0 视为关闭等级判定
  const levelMax = CONFIG.steamLevelBanMax;
  // 封禁记录合计阈值；<=0 视为关闭
  const minBans = CONFIG.steamBanMinBans;

  for (const p of targets) {
    const prof = profiles.get(p.steamId);
    if (!prof) continue;
    const { region, visibility, level, profilestate } = prof;
    const bi = bans.get(p.steamId);
    const banRecords = bi ? bi.vacBanCount + bi.gameBanCount : 0;

    // 五类风险，任意命中即封（区域在前，理由统一走 regionBanReason）
    const regionBlocked = !!region && blocked.has(region);
    const levelBlocked = levelMax >= 0 && level >= 0 && level <= levelMax;
    const privateBlocked = CONFIG.steamBanPrivateProfile && visibility === 1;
    const noProfileBlocked = CONFIG.steamBanNoProfile && profilestate === 0;
    const banRecordsBlocked = minBans > 0 && banRecords >= minBans;

    // 没有任何风险 → 若区域已知且合规，复位 region_allow（条件更新，值没变不写库）
    if (!regionBlocked && !levelBlocked && !privateBlocked && !noProfileBlocked && !banRecordsBlocked) {
      if (region) await db.setRegionAllow(env.DB, p.steamId, true);
      continue;
    }

    // 命中风险：先确保有玩家行；区域原因额外标记 region_allow=false
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    if (regionBlocked) await db.setRegionAllow(env.DB, p.steamId, false);

    // 风险是**持续条件**（每分钟重判）：现在是 **kick**（临时、可重进），所以用 persistent=false
    // —— 只按 pending 去重：踢成功后记录转 executed 不挡，玩家重进后被再次看到就再踢（否则踢一次就失效）。
    const queued = await db.queueActionOnce(env.DB, p.steamId, p.name, "regionban", CONFIG.regionBanReason, false);
    if (!queued) continue;
    // 踢出本身不直接发消息；发消息由 maybeAnnounce 按「每 N 个」节流
    const r = await kickPlayer(env, p.steamId, CONFIG.regionBanReason);
    // 404 = 玩家已不在（已离线/已踢）→ 也当作完成
    if (r.ok || r.status === 404) {
      await db.markActionExecuted(env.DB, p.steamId, "regionban");
      // 踢出后复位状态（业力/本局进度），避免玩家重进后被自动再次踢
      await db.resetPlayerAfterBan(env.DB, p.steamId);
      // 每 regionAnnounceEvery 个才发一次消息
      await maybeAnnounce(env, p.name);
    } else {
      await db.deleteAction(env.DB, p.steamId, "regionban");
      await db.logError(env.DB, "region", `regionkick ${p.steamId} failed: ${r.status}`);
    }
    console.log(
      `[region] kick ${p.name} (${p.steamId}) region=${region} level=${level} visibility=${visibility} profile=${profilestate} bans=${banRecords} -> ${r.status}`
    );
  }
}
