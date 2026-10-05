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

// ---------- Steam 账户区域（loccountrycode） ----------

const regionCache = new Map<string, { at: number; region: string | null }>();

/**
 * Steam 账户区域：GetPlayerSummaries v2 的 `loccountrycode`（玩家资料上挂的区域，可能没设置）。
 * 每批最多 100 个；返回 Map<steamId, region|null>，null=未挂区域/查不到。带缓存。
 */
export async function getSteamRegions(
  steamApiKey: string | undefined,
  steamIds: string[]
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const missing: string[] = [];
  const now = Date.now();

  for (const id of steamIds) {
    const hit = regionCache.get(id);
    if (hit && now - hit.at < CONFIG.regionCacheTtlMs) out.set(id, hit.region);
    else missing.push(id);
  }

  if (missing.length && steamApiKey) {
    for (let i = 0; i < missing.length; i += 100) {
      const batch = missing.slice(i, i + 100);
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
          out.set(id, region);
          regionCache.set(id, { at: now, region });
        }
      } catch {
        // Steam 不可达时静默降级，不阻断主流程
      }
    }
  }

  // 未查到的一律 null（=不处理），并缓存避免反复请求
  for (const id of missing) {
    if (!out.has(id)) {
      out.set(id, null);
      regionCache.set(id, { at: now, region: null });
    }
  }
  return out;
}
