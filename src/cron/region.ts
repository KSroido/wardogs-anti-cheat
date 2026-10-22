// Steam 账户风险检查：对**不在 steamWhitelist** 的在线玩家做五类判定，各有**独立开关**（D1 flags）：
//   `region_country`   区域在 steamBlockedCodes 黑名单里（泰/柬/印/缅/菲/印尼/俄）→ **永久封禁** + region_allow=0；
//   `region_level`     Steam 等级 <= steamLevelBanMax（默认 1，新号）→ **永久封禁**；
//   `region_privacy`   账号整个私密（visibility=1）→ **永久封禁**；
//   `region_noprofile` 从未创建资料页（profilestate=0）→ **永久封禁**；
//   `region_vac`       VAC + 游戏封禁记录合计 >= steamBanMinBans（默认 1）**且**最近一次封禁在
//                      steamBanRecencyDays（默认 600）天内 → **永久封禁**（默认关）。
// 五类都是**真 ban**（`banPlayer` → POST /bans，写进 NW bans 表）；VAC 那一条 600 天前的旧封禁整条不管。
// 前四个开关默认**开**，`region_vac` 默认**关**（要时在后台面板手动打开）。
// 查不到区域/等级/可见性/profilestate/封禁记录一律按「无风险」放过（不误伤）。
// 消息策略：封禁默认静默；每 regionAnnounceEvery 个封禁才广播一次 regionAnnounceTemplate

// steamWhitelist 里的 steamid 豁免：不查 Steam、不处理，并复位 region_allow；
// steamWhitelistUnban() 另外把**此前已被本检查封过**的白名单玩家回溯解封（从 actions 表反查，不依赖在线列表）

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { banAlreadyBanned, banPlayer, broadcast, unban } from "../shared/rcon";
import { submitBan } from "../shared/banshare";
import { getSteamBans, getSteamProfiles } from "../shared/steam";
import type { SteamBanInfo, SteamProfile } from "../shared/steam";
import type { Env } from "../shared/types";
import type { PlayerInfo } from "../shared/util";

/** 已成功封禁计数（发消息节流用，存 D1 flags） */
const ANNOUNCE_COUNT_KEY = "region_ban_count";
/** 踢出/封禁全服公告总开关（与 hook 同一把开关）：'0' = 不播公告（改用 NW 自带的封禁公告） */
const ANNOUNCE_KICKBAN_FLAG = "announce_kickban";

/**
 * 每封禁 regionAnnounceEvery 个才发一次服务器内消息，文案 regionAnnounceTemplate
 * （只带这一个人名，中间被封的名字忽略不发）。广播失败会把计数退回去，下一个被封的人再试。
 *
 * 计数是**先抢锁再加**，不是「读完再写」：满人时一轮几十秒、两轮重叠的话，
 * 双方会读到同一个旧计数，于是同一条公告发两遍，计数还多跳一次（后面的公告节奏全乱）。
 */
async function maybeAnnounce(env: Env, name: string): Promise<void> {
  // 总开关：`announce_kickban='0'` 时我们完全不播公告（NW 自带公告会展示写进 reason 的理由）
  if (!(await db.flagEnabled(env.DB, ANNOUNCE_KICKBAN_FLAG))) return;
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
 * 白名单**回溯解封**：`steamWhitelist` 里的玩家若此前已被本检查（action=`regionban` / `vacban`）封过，
 * 直接 `DELETE /api/servers/{id}/bans/{steamId}` 解封，并把记录标记 `reverted`（幂等，不再重复解封）。
 *
 * - 独立于 regionCheck：不查 Steam、不受 5 个 `region_*` flag 影响（即使所有检查都关了也要能解封）。
 * - 需要在**线玩家列表**之外驱动：被封的玩家根本不在线，所以这里从 D1 `actions` 表反查。
 * - 解封成功（或对方已不在封禁列表 = 404）即标记 reverted，并**复位玩家数据**
 *   （`resetPlayerAfterBan` + `region_allow=1`）；失败写 worker_errors，下轮重试。
 */
export async function steamWhitelistUnban(env: Env): Promise<void> {
  if (!CONFIG.steamWhitelistUnbanEnabled) return;
  const wl = new Set(db.getExemptList("steamWhitelist"));
  if (wl.size === 0) return;

  // 两个封禁入口都要覆盖：区域/等级/私密/无资料（regionban）与 VAC 墙（vacban）
  for (const action of ["regionban", "vacban"]) {
    const rows = await db.listExecutedActions(env.DB, action);
    for (const row of rows) {
      if (!wl.has(row.steamId)) continue;
      const r = await unban(env, row.steamId);
      // 404 = 本来就不在封禁列表里（可能已被人工解封），同样视为完成，避免每分钟空转
      if (r.ok || r.status === 404) {
        await db.markActionReverted(env.DB, row.steamId, action);
        // 解封后复位玩家数据（业力回初始值、清 fired_rules/本局统计/改名记录、region_allow 复位），
        // 保证解封后是「干净」的，不会因残留的 karma=0/旧统计再次命中规则被自动二次封禁。
        await db.resetPlayerAfterBan(env.DB, row.steamId);
        await db.setRegionAllow(env.DB, row.steamId, true);
        console.log(`[region] whitelist unban ${row.name} (${row.steamId}) [${action}] -> ${r.status}`);
      } else {
        await db.logError(env.DB, "region", `whitelist unban ${row.steamId} [${action}] failed: ${r.status}`);
      }
    }
  }
}

export async function regionCheck(env: Env, list: PlayerInfo[]): Promise<void> {
  if (!CONFIG.regionCheckEnabled) return;
  if (!env.STEAM_API_KEY) return;

  // 五类**独立开关**（D1 flags）：前四个默认开（未设置或非 "0" 即开），region_vac 默认关（只有 "1" 才开）
  const [fCountry, fLevel, fPrivacy, fNoProfile, fVac] = await Promise.all([
    db.getFlag(env.DB, "region_country"),
    db.getFlag(env.DB, "region_level"),
    db.getFlag(env.DB, "region_privacy"),
    db.getFlag(env.DB, "region_noprofile"),
    db.getFlag(env.DB, "region_vac")
  ]);
  const countryOn = fCountry !== "0";
  const levelOn = fLevel !== "0";
  const privacyOn = fPrivacy !== "0";
  const noProfileOn = fNoProfile !== "0";
  const vacOn = fVac === "1";
  if (!countryOn && !levelOn && !privacyOn && !noProfileOn && !vacOn) return;

  const players = list.filter((p) => p.steamId);
  if (players.length === 0) return;

  // 白名单豁免：不查 Steam、不处理；并复位 region_allow（条件更新，值没变不写库）
  const wl = new Set(db.getExemptList("steamWhitelist"));
  const targets: PlayerInfo[] = [];
  for (const p of players) {
    if (wl.has(p.steamId)) await db.setRegionAllow(env.DB, p.steamId, true);
    else targets.push(p);
  }
  if (targets.length === 0) return;

  // 按开关决定查什么，省掉没用的 Steam 请求：前四类要资料，VAC 要封禁记录
  const needProfiles = countryOn || levelOn || privacyOn || noProfileOn;
  const ids = targets.map((p) => p.steamId);
  const [profiles, bans] = await Promise.all([
    needProfiles ? getSteamProfiles(env.STEAM_API_KEY, ids) : Promise.resolve(new Map<string, SteamProfile>()),
    vacOn ? getSteamBans(env.STEAM_API_KEY, ids) : Promise.resolve(new Map<string, SteamBanInfo>())
  ]);
  // 黑名单：只有这些国家封，其它（含没挂区域的）一律放过
  const blocked = new Set(db.getList("steamBlockedCodes").map((c) => c.toUpperCase()));
  // 等级封禁上限；<0 视为关闭等级判定
  const levelMax = CONFIG.steamLevelBanMax;
  // 封禁记录合计阈值；<=0 视为关闭
  const minBans = CONFIG.steamBanMinBans;
  // VAC 墙时效（天）；<=0 视为关闭时效过滤
  const recencyMax = CONFIG.steamBanRecencyDays;
  // VAC 规则白名单：只豁免 VAC 这一条
  const vacWl = new Set(db.getExemptList("vacWhitelist"));

  for (const p of targets) {
    const prof = needProfiles ? profiles.get(p.steamId) : undefined;
    const bi = vacOn ? bans.get(p.steamId) : undefined;
    const region = prof?.region ?? null;
    const visibility = prof?.visibility ?? 0;
    const level = prof?.level ?? -1;
    const profilestate = prof?.profilestate ?? -1;
    const banRecords = bi ? bi.vacBanCount + (CONFIG.steamBanCountGameBans ? bi.gameBanCount : 0) : 0;
    // Steam 只给一个账号级的 DaysSinceLastBan（最近一次封禁，VAC 与游戏封禁共用）→ 只能按账号时效滤：
    // 超过 recencyMax 天的旧封禁整条不管；查不到（无 bi）时记录数也是 0，本来就不会命中。
    const banFresh = recencyMax <= 0 || (bi ? bi.daysSinceLastBan <= recencyMax : false);

    // 前四类（命中即**真封禁**，理由统一走 regionBanReason）
    const regionBlocked = countryOn && !!region && blocked.has(region);
    const levelBlocked = levelOn && levelMax >= 0 && level >= 0 && level <= levelMax;
    const privateBlocked = privacyOn && CONFIG.steamBanPrivateProfile && visibility === 1;
    const noProfileBlocked = noProfileOn && CONFIG.steamBanNoProfile && profilestate === 0;
    const banHit = regionBlocked || levelBlocked || privateBlocked || noProfileBlocked;
    // 第五类 VAC（命中即**真封禁**；vacWhitelist 豁免这一条）
    const vacHit = vacOn && minBans > 0 && banRecords >= minBans && banFresh && !vacWl.has(p.steamId);

    // 没有任何风险 → 若区域已知且合规，复位 region_allow（条件更新，值没变不写库）
    if (!banHit && !vacHit) {
      if (region) await db.setRegionAllow(env.DB, p.steamId, true);
      continue;
    }

    // 命中风险：先确保有玩家行；区域原因额外标记 region_allow=false
    await db.ensurePlayer(env.DB, p.steamId, p.name, p.faction);
    if (regionBlocked) await db.setRegionAllow(env.DB, p.steamId, false);

    if (banHit) {
      // 真封禁：风险是**持续条件**（每分钟重判）→ persistent=true，封一次即 executed，不重复封/刷屏；
      // 白名单回溯解封仍生效（标记 reverted 不挡，移出白名单可再封）。
      const queued = await db.queueActionOnce(env.DB, p.steamId, p.name, "regionban", CONFIG.regionBanReason, true);
      if (queued) {
        // 封禁本身不直接发消息；发消息由 maybeAnnounce 按「每 N 个」节流
        const r = await banPlayer(env, p.steamId, CONFIG.regionBanReason, p.name);
        // 404 = 玩家已不在（已离线）→ 也当作完成
        if (r.ok || r.status === 404) {
          await db.markActionExecuted(env.DB, p.steamId, "regionban");
          // 封禁后复位状态（业力/本局进度），避免被手动解封后重进被自动再次处理
          await db.resetPlayerAfterBan(env.DB, p.steamId);
          // 本来就在封禁列表里（alreadyBanned）= 不是本次新封，不重复公告；否则每 regionAnnounceEvery 个发一次
          if (!banAlreadyBanned(r)) {
            await maybeAnnounce(env, p.name);
            // 同步上报联合库：本服自己判定的 Steam 风险永久封 → reason=steamrisk。
            // 默认**不上报**（区域/无资料这类误伤率高，只在本服生效）；要上报就把
            // settings.banshare_report_region 设成 '1'。上报失败只记日志，不影响封禁本身。
            const reportRegion =
              (await db.getSetting(env.DB, "banshare_report_region")) === "1" || CONFIG.banshareReportRegionBans;
            const sub = reportRegion
              ? await submitBan(env, {
              steamId: p.steamId,
              reason: "steamrisk",
              playerName: p.name,
              note: "自动判定：Steam 账户风险（区域/等级/私密/无资料）",
                  externalCaseId: `ac-region-${p.steamId}`
                })
              : { ok: true, note: "skipped" };
            if (!sub.ok) await db.logError(env.DB, "banshare", `regionban submit ${p.steamId}: ${sub.note}`);
          }
        } else {
          await db.deleteAction(env.DB, p.steamId, "regionban");
          await db.logError(env.DB, "region", `regionban ${p.steamId} failed: ${r.status}`);
        }
        console.log(
          `[region] ban ${p.name} (${p.steamId}) country=${regionBlocked} level=${levelBlocked} private=${privateBlocked} noprofile=${noProfileBlocked} region=${region} lvl=${level} visibility=${visibility} profile=${profilestate} -> ${r.status}`
        );
      }
    } else {
      // VAC 墙：记录数达标 **且** 最近一次封禁在 steamBanRecencyDays 天内 → **真封禁**
      // （写进 NW bans 表 + 上报联合库）。persistent=true：Steam 封禁记录是**持续条件**，
      // 封一次即 executed，不会每分钟反复封/刷屏；白名单回溯解封标 reverted 不挡（移出白名单后能再封）。
      const queued = await db.queueActionOnce(env.DB, p.steamId, p.name, "vacban", CONFIG.vacBanReason, true);
      if (queued) {
        const r = await banPlayer(env, p.steamId, CONFIG.vacBanReason, p.name);
        // 404 = 玩家已不在（已离线）→ 也当作完成
        if (r.ok || r.status === 404) {
          await db.markActionExecuted(env.DB, p.steamId, "vacban");
          // 封禁后复位状态（业力/本局进度），避免被手动解封后重进被自动再次处理
          await db.resetPlayerAfterBan(env.DB, p.steamId);
          // 本来就在封禁列表里（alreadyBanned）= 不是本次新封，不重复公告
          if (!banAlreadyBanned(r)) await maybeAnnounce(env, p.name);
          // 上报联合库：VAC 墙命中也算 Steam 风险永久封 → reason=steamrisk。
          // external_case_id 固定，重复执行不会写出多条；上报失败只记日志，不影响已生效的封禁。
          const sub = await submitBan(env, {
            steamId: p.steamId,
            reason: "steamrisk",
            playerName: p.name,
            note: `自动判定：Steam 封禁记录合计 >= ${CONFIG.steamBanMinBans}（VAC ${bi ? bi.vacBanCount : "?"} / 游戏 ${bi ? bi.gameBanCount : "?"}），最近一次封禁 ${bi ? bi.daysSinceLastBan : "?"} 天前（时效 ${CONFIG.steamBanRecencyDays} 天）`,
            externalCaseId: `ac-vac-${p.steamId}`
          });
          if (!sub.ok) await db.logError(env.DB, "banshare", `vacban submit ${p.steamId}: ${sub.note}`);
        } else {
          await db.deleteAction(env.DB, p.steamId, "vacban");
          await db.logError(env.DB, "region", `vacban ${p.steamId} failed: ${r.status}`);
        }
        console.log(
          `[region] vacban ${p.name} (${p.steamId}) vac=${bi ? bi.vacBanCount : "?"} game=${bi ? bi.gameBanCount : "?"} days=${bi ? bi.daysSinceLastBan : "?"} -> ${r.status}`
        );
      }
    }
  }
}
