// Steam Web API：查询 VAC 封禁状态（需要 STEAM_API_KEY）

import { CONFIG } from "./config";

export interface SteamBanInfo {
  vacBanned: boolean;
  vacBanCount: number;
  /** 游戏封禁数（游戏自己/反作弊系统封的，如 CS Overwatch），与 VAC 封禁分开统计 */
  gameBanCount: number;
  daysSinceLastBan: number;
  communityBanned: boolean;
}

const EMPTY: SteamBanInfo = { vacBanned: false, vacBanCount: 0, gameBanCount: 0, daysSinceLastBan: 0, communityBanned: false };

const cache = new Map<string, { at: number; info: SteamBanInfo }>();

export async function getSteamBans(
  steamApiKey: string | undefined,
  steamIds: string[]
): Promise<Map<string, SteamBanInfo>> {
  const out = new Map<string, SteamBanInfo>();
  const missing: string[] = [];
  const now = Date.now();

  for (const id of steamIds) {
    const hit = cache.get(id);
    if (hit && now - hit.at < CONFIG.vacCacheTtlMs) out.set(id, hit.info);
    else missing.push(id);
  }

  if (missing.length && steamApiKey) {
    const url =
      "https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?key=" +
      encodeURIComponent(steamApiKey) +
      "&steamids=" +
      missing.map(encodeURIComponent).join(",");
    try {
      const res = await fetch(url);
      if (res.ok) {
        const data = (await res.json()) as { players?: Array<Record<string, unknown>> };
        for (const p of data.players ?? []) {
          const id = String(p.SteamId ?? "");
          if (!id) continue;
          const info: SteamBanInfo = {
            vacBanned: !!p.VACBanned,
            vacBanCount: Number(p.NumberOfVACBans) || 0,
            gameBanCount: Number(p.NumberOfGameBans) || 0,
            daysSinceLastBan: Number(p.DaysSinceLastBan) || 0,
            communityBanned: !!p.CommunityBanned
          };
          out.set(id, info);
          cache.set(id, { at: now, info });
        }
      }
    } catch {
      // Steam 不可达时静默降级，不阻断主流程
    }
  }

  for (const id of missing) if (!out.has(id)) out.set(id, EMPTY);
  return out;
}

// ---------- Steam 账户风险（区域 loccountrycode / 社区可见性 / 等级） ----------

/** 单个玩家的 Steam 风险画像 */
export interface SteamProfile {
  /** loccountrycode 大写；null = 未挂区域/查不到 */
  region: string | null;
  /** communityvisibilitystate：1=私密 2=仅好友 3=公开 0=未知 */
  visibility: number;
  /** profilestate：1=已设置个人资料 0=从未创建 -1=未知/查不到 */
  profilestate: number;
  /** Steam 等级；-1 = 未知/本轮未查 */
  level: number;
}

/** 缺省画像：查不到时按「无风险」处理，避免误封 */
function emptyProfile(): SteamProfile {
  return { region: null, visibility: 0, profilestate: -1, level: -1 };
}

/** 资料（区域 + 可见性 + profilestate）：GetPlayerSummaries 批量，带缓存；失败不缓存，下轮重试 */
const summaryCache = new Map<
  string,
  { at: number; region: string | null; visibility: number; profilestate: number }
>();
/** 等级：GetSteamLevel 逐个，带缓存；只有查到（>=0）才缓存，失败/未查下轮重试 */
const levelCache = new Map<string, { at: number; level: number }>();

/** 单个玩家 Steam 等级；失败/查不到返回 -1（=不判定） */
async function fetchSteamLevel(steamApiKey: string, steamId: string): Promise<number> {
  const url =
    "https://api.steampowered.com/IPlayerService/GetSteamLevel/v1/?key=" +
    encodeURIComponent(steamApiKey) +
    "&steamid=" +
    encodeURIComponent(steamId);
  try {
    const res = await fetch(url);
    if (!res.ok) return -1;
    const data = (await res.json()) as { response?: { player_level?: unknown } };
    const n = Number(data.response?.player_level);
    return Number.isFinite(n) && n >= 0 ? n : -1;
  } catch {
    return -1;
  }
}

/**
 * Steam 账户风险画像：区域（loccountrycode）+ 社区可见性 + 等级。
 * - 区域/可见性：GetPlayerSummaries v2 批量（每批 100），带宽限中缓存；
 * - 等级：GetSteamLevel v1 只能逐个查询，按 steamLevelCheckMaxPerRun 限流（0=不限）。
 * 查不到的字段一律按「无风险」处理（region=null / visibility=0 / level=-1），不会误封。
 */
export async function getSteamProfiles(
  steamApiKey: string | undefined,
  steamIds: string[]
): Promise<Map<string, SteamProfile>> {
  const out = new Map<string, SteamProfile>();
  const missingSummary: string[] = [];
  const missingLevel: string[] = [];
  const now = Date.now();

  for (const id of steamIds) {
    const s = summaryCache.get(id);
    if (!s || now - s.at >= CONFIG.regionCacheTtlMs) missingSummary.push(id);
    const l = levelCache.get(id);
    if (!l || now - l.at >= CONFIG.regionCacheTtlMs) missingLevel.push(id);
  }

  // 1) 区域 + 可见性（批量）
  if (missingSummary.length && steamApiKey) {
    for (let i = 0; i < missingSummary.length; i += 100) {
      const batch = missingSummary.slice(i, i + 100);
      const url =
        "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=" +
        encodeURIComponent(steamApiKey) +
        "&steamids=" +
        batch.map(encodeURIComponent).join(",");
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const data = (await res.json()) as { response?: { players?: Array<Record<string, unknown>> } };
        for (const p of data.response?.players ?? []) {
          const id = String(p.steamid ?? "");
          if (!id) continue;
          const region = p.loccountrycode ? String(p.loccountrycode).toUpperCase() : null;
          const visibility = Number(p.communityvisibilitystate) || 0;
          const psRaw = Number(p.profilestate);
          const profilestate = Number.isFinite(psRaw) ? psRaw : -1;
          summaryCache.set(id, { at: now, region, visibility, profilestate });
        }
      } catch {
        // Steam 不可达时静默降级，不阻断主流程
      }
    }
  }

  // 2) 等级（逐个，限流）
  if (missingLevel.length && steamApiKey) {
    const cap = Math.max(0, Math.floor(CONFIG.steamLevelCheckMaxPerRun));
    let used = 0;
    for (const id of missingLevel) {
      if (cap > 0 && used >= cap) break;
      const lv = await fetchSteamLevel(steamApiKey, id);
      used++;
      if (lv >= 0) levelCache.set(id, { at: now, level: lv });
    }
  }

  // 3) 组装
  for (const id of steamIds) {
    const s = summaryCache.get(id);
    const l = levelCache.get(id);
    const fresh = !!s && now - s.at < CONFIG.regionCacheTtlMs;
    const freshLv = !!l && now - l.at < CONFIG.regionCacheTtlMs;
    out.set(id, {
      region: fresh ? s!.region : null,
      visibility: fresh ? s!.visibility : 0,
      profilestate: fresh ? s!.profilestate : -1,
      level: freshLv ? l!.level : -1
    });
  }
  return out;
}

// ---------- Steam 好友列表（GetFriendList） ----------

/** 好友列表缓存：好友关系变化很慢，长缓存（默认 24h） */
const friendCache = new Map<string, { at: number; friends: string[] }>();

/** 单个玩家的好友 steamId 列表；好友列表私密/请求失败 → null（区别于「空列表」） */
async function fetchFriendList(steamApiKey: string, steamId: string): Promise<string[] | null> {
  const url =
    "https://api.steampowered.com/ISteamUser/GetFriendList/v1/?key=" +
    encodeURIComponent(steamApiKey) +
    "&steamid=" +
    encodeURIComponent(steamId) +
    "&relationship=friend";
  try {
    const res = await fetch(url);
    // 401/403 = 该玩家好友列表不公开（隐私设置），视为「查不到」
    if (!res.ok) return null;
    const data = (await res.json()) as { friendslist?: { friends?: Array<Record<string, unknown>> } };
    const arr = data.friendslist?.friends;
    if (!Array.isArray(arr)) return null;
    const out: string[] = [];
    for (const f of arr) {
      const id = String(f.steamid ?? "");
      if (id) out.push(id);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 批量查好友列表：`GetFriendList` 只能逐个查，所以这里循环调用（带缓存 + 单次上限）。
 * 返回 `Map<steamId, string[] | null>`：`null` = 好友列表私密/查不到（前端要区分展示）。
 */
export async function getFriendLists(
  steamApiKey: string | undefined,
  steamIds: string[],
  maxLookups = 60
): Promise<Map<string, string[] | null>> {
  const out = new Map<string, string[] | null>();
  if (!steamApiKey) {
    for (const id of steamIds) out.set(id, null);
    return out;
  }
  const now = Date.now();
  const cap = Math.max(0, Math.floor(maxLookups));
  let used = 0;
  for (const id of steamIds) {
    const hit = friendCache.get(id);
    if (hit && now - hit.at < CONFIG.friendCacheTtlMs) {
      out.set(id, hit.friends);
      continue;
    }
    if (cap > 0 && used >= cap) {
      out.set(id, null); // 超出本轮上限：本轮跳过（下轮再来）
      continue;
    }
    const friends = await fetchFriendList(steamApiKey, id);
    used++;
    if (friends) friendCache.set(id, { at: now, friends });
    out.set(id, friends);
  }
  return out;
}
