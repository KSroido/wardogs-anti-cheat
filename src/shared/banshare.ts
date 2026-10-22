// 联合 Ban（wardogs-ban-share）——只读对照 + 上报。
//
// 两条职责：
//   1. **读**：每分钟拿当前在线名单去联邦库查「别人服已经封过的人」，命中要处置的 reason 就踢
//      （默认只对 `cheat` 动手，别的 reason 只当情报；可用 D1 `settings.banshare_reasons` 放开）。
//   2. **写**：本服自己判定的封禁（region.ts 的 steam 风险永久封）同步上报，别的服就能提前拦截。
//
// 本地白名单（**先于任何判定**）：服主硬编码豁免 ∪ D1 `settings.whitelist` ∪ 赞助商/预留位（
// getExemptList 已经包含这些）∪ D1 `settings.banshareWhitelist`。白名单里的人既不查、也不踢。
//
// 契约：GET /v1/bans?steam_id=<逗号分隔，最多 50>&status=active；POST /v1/bans。
// 记录只增不改，所以撤销是 POST /v1/bans/{id}/revoke（本模块暂不撤销）。

import { CONFIG } from "./config";
import * as db from "./db";
import { kickPlayer } from "./rcon";
import type { Env } from "./types";
import type { PlayerInfo } from "./util";

const KICKED_KEY = "banshare_kicked";

export interface FedBan {
  id: string;
  steamId: string;
  reason: string;
  serverId: string;
  serverName: string;
  permanent: boolean;
  expiresAt: string | null;
}

function base(env: Env): string {
  return (env.BAN_SHARE_URL || CONFIG.banshareBase).replace(/\/+$/, "");
}

function apiKey(env: Env): string {
  return (env.BAN_SHARE_KEY || "").trim();
}

async function call(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base(env)}${path}`, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      authorization: `Bearer ${apiKey(env)}`,
      "content-type": "application/json"
    },
    signal: AbortSignal.timeout(8000)
  });
}

/** 批量查 active ban：steamId → 记录数组（没有记录的 id 不出现在 map 里） */
export async function activeBans(env: Env, steamIds: string[]): Promise<Map<string, FedBan[]>> {
  const out = new Map<string, FedBan[]>();
  if (!apiKey(env) || steamIds.length === 0) return out;

  const batch = steamIds.slice(0, CONFIG.banshareBatchSize);
  let res: Response;
  try {
    res = await call(env, `/bans?status=active&limit=100&steam_id=${encodeURIComponent(batch.join(","))}`);
  } catch (error) {
    console.log(`[banshare] query failed: ${String((error as Error)?.message || error)}`);
    return out;
  }
  if (!res.ok) {
    console.log(`[banshare] query http ${res.status}`);
    return out;
  }

  const body = (await res.json().catch(() => null)) as
    | {
        data?: Array<{
          id: string;
          steam_id: string;
          reason: string;
          status: string;
          permanent?: boolean;
          expires_at?: string | null;
          server?: { id?: string; name?: string };
        }>;
      }
    | null;

  for (const row of body?.data ?? []) {
    if (row.status && row.status !== "active") continue;
    const list = out.get(row.steam_id) ?? [];
    list.push({
      id: row.id,
      steamId: row.steam_id,
      reason: row.reason,
      serverId: row.server?.id ?? "",
      serverName: row.server?.name ?? row.server?.id ?? "",
      permanent: row.permanent !== false,
      expiresAt: row.expires_at ?? null
    });
    out.set(row.steam_id, list);
  }
  return out;
}

export type SubmitResult = { ok: boolean; note: string };

/** 上报一条永久 ban；没配 key 或网络失败都只记一行日志，不抛 */
export async function submitBan(
  env: Env,
  input: { steamId: string; reason: string; note?: string; playerName?: string; externalCaseId?: string }
): Promise<SubmitResult> {
  if (!apiKey(env)) return { ok: false, note: "BAN_SHARE_KEY 未配置" };

  const payload = {
    // 组 key 必须显式指定是哪台服
    server_id: (env.BAN_SHARE_SERVER_ID || "wardogs").trim(),
    bans: [
      {
        steam_id: input.steamId,
        reason: input.reason,
        permanent: true,
        note: (input.note || "").slice(0, 1000) || undefined,
        player_name: (input.playerName || "").slice(0, 64) || undefined,
        external_case_id: input.externalCaseId
      }
    ]
  };

  try {
    const res = await call(env, "/bans", { method: "POST", body: JSON.stringify(payload) });
    if (res.ok || res.status === 207) {
      const body = (await res.json().catch(() => null)) as { created?: unknown[]; duplicates?: unknown[] } | null;
      const dup = (body?.duplicates?.length ?? 0) > 0 && (body?.created?.length ?? 0) === 0;
      return { ok: true, note: dup ? "already" : "created" };
    }
    return { ok: false, note: `http ${res.status}` };
  } catch (error) {
    return { ok: false, note: String((error as Error)?.message || error) };
  }
}

/** 本地白名单：豁免名单（含赞助商/预留位）+ 联邦专用名单 */
export function localWhitelist(): Set<string> {
  const set = new Set<string>(CONFIG.joinMessageExempt);
  for (const id of db.getExemptList("whitelist")) set.add(id);
  for (const id of db.getList("banshareWhitelist")) set.add(id);
  return set;
}

function parseKicked(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * 每分钟：在线玩家对照联邦库。
 *
 * - 开关：CONFIG.banshareEnabled + D1 flag `banshare_enforce`（`'0'` 关）；
 * - 处置范围：D1 `settings.banshare_reasons`（逗号分隔，默认 `cheat`）；
 * - 动作：踢出（不写 NW 黑名单），理由 `来自社区服联合反作弊数据: <reason>`；
 * - 去重：同一玩家 banshareKickCooldownMinutes 内只踢一次（D1 flag `banshare_kicked`）。
 */
export async function bansharePoll(env: Env, players: PlayerInfo[]): Promise<void> {
  if (!CONFIG.banshareEnabled || !apiKey(env) || players.length === 0) return;
  if ((await db.getFlag(env.DB, "banshare_enforce")) === "0") return;

  const rawReasons = ((await db.getSetting(env.DB, "banshare_reasons")) ?? "").trim();
  const reasons = new Set(
    (rawReasons || CONFIG.banshareDefaultReasons.join(","))
      .split(/[\s,]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
  );
  if (reasons.size === 0) return;

  const wl = localWhitelist();
  const candidates = players.filter((p) => p.steamId && !wl.has(p.steamId));
  if (candidates.length === 0) return;

  const hits = await activeBans(
    env,
    candidates.map((p) => p.steamId)
  );
  if (hits.size === 0) return;

  const now = Date.now();
  const cooldownMs = CONFIG.banshareKickCooldownMinutes * 60_000;
  const kicked = parseKicked(await db.getFlag(env.DB, KICKED_KEY));
  let dirty = false;

  for (const p of candidates) {
    const records = hits.get(p.steamId);
    if (!records || records.length === 0) continue;

    const hit = records.find((r) => reasons.has(r.reason.toLowerCase()));
    if (!hit) continue;

    if (now - (kicked[p.steamId] ?? 0) < cooldownMs) continue;

    const reason = CONFIG.banshareKickReasonTemplate.replace("{reason}", hit.reason);
    const r = await kickPlayer(env, p.steamId, reason);
    if (r.ok || r.status === 404) {
      kicked[p.steamId] = now;
      dirty = true;
      console.log(
        `[banshare] kick ${p.name} (${p.steamId}) reason=${hit.reason} from=${hit.serverId} -> ${r.status}`
      );
    } else {
      await db.logError(env.DB, "banshare", `kick ${p.steamId} failed: ${r.status}`);
    }
  }

  if (dirty) {
    // 只留还在冷却窗口里的记录
    const keep: Record<string, number> = {};
    for (const [id, ts] of Object.entries(kicked)) if (now - ts <= cooldownMs) keep[id] = ts;
    await db.setFlag(env.DB, KICKED_KEY, JSON.stringify(keep));
  }
}
