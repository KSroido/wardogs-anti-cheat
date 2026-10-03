// Nightwatch 工作台 API 封装（替代游戏服 RCON 直连）
// 走 nightwatch.wardogshub.net 域名（Cloudflare Worker 可访问），JWT 鉴权，能封离线玩家。
// 接口文档见 docs/RCON.md

import { CONFIG } from "./config";
import * as db from "./db";
import type { Env } from "./types";

export interface RconResult {
  ok: boolean;
  status: number;
  data: unknown;
}

const NW_BASE = "https://nightwatch.wardogshub.net";
const TOKEN_KEY = "nw_token";
const TOKEN_EXP_KEY = "nw_token_expires";
const SERVER_ID_KEY = "nw_server_id";

/** 获取/续期 JWT（缓存到 D1 flags，24h 内复用，过期自动重新登录） */
async function getToken(env: Env): Promise<string | null> {
  const cached = await db.getFlag(env.DB, TOKEN_KEY);
  const cachedExp = await db.getFlag(env.DB, TOKEN_EXP_KEY);
  if (cached && cachedExp) {
    const exp = new Date(cachedExp).getTime();
    if (Number.isFinite(exp) && exp > Date.now() + 60_000) {
      return cached; // 缓存有效（留 1 分钟余量）
    }
  }
  try {
    const r = await fetch(NW_BASE + "/api/identity/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userName: env.NIGHTWATCH_USERNAME, password: env.NIGHTWATCH_PASSWORD })
    });
    if (!r.ok) return null;
    const data = (await r.json()) as Record<string, unknown>;
    const token = String(data.accessToken ?? data.token ?? "");
    const expiresAt = String(data.expiresAt ?? "");
    if (!token) return null;
    await db.setFlag(env.DB, TOKEN_KEY, token);
    if (expiresAt) await db.setFlag(env.DB, TOKEN_EXP_KEY, expiresAt);
    return token;
  } catch {
    return null;
  }
}

/** 获取 serverId（缓存到 D1 flags） */
async function getServerId(env: Env): Promise<string | null> {
  const cached = await db.getFlag(env.DB, SERVER_ID_KEY);
  if (cached) return cached;
  const r = await nwRequest(env, "/api/WardogsServer", "GET");
  const arr = r.data;
  if (Array.isArray(arr) && arr.length > 0) {
    const id = String((arr[0] as Record<string, unknown>).id ?? "");
    if (id) {
      await db.setFlag(env.DB, SERVER_ID_KEY, id);
      return id;
    }
  }
  return null;
}

async function nwRequest(env: Env, path: string, method: string, body?: unknown): Promise<RconResult> {
  const token = await getToken(env);
  if (!token) return { ok: false, status: 0, data: { error: "Nightwatch login failed" } };
  try {
    const r = await fetch(NW_BASE + path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await r.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: String((e as Error).message ?? e) } };
  }
}

/** 服务器状态（含当前人数）：GET /api/servers/{id}/status */
export async function getStatus(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/status", "GET");
}

/** 玩家列表（steamid↔用户名映射）：GET /api/servers/{id}/players */
export async function getPlayers(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/players", "GET");
}

/**
 * 给封禁理由追加末尾申诉提示。
 * 超长时截断规则明细（末尾加 ...），保证申诉提示一定完整保留在结尾。
 */
function withAppealNote(reason: string): string {
  const suffix = CONFIG.banReasonSuffix.trim();
  if (!suffix) return reason;
  const head = reason.trim();
  // 预留「分隔符 + 后缀」的空间
  const room = CONFIG.banReasonMaxLength - suffix.length - 3;
  const trimmed = head.length > room ? head.slice(0, Math.max(0, room)).trimEnd() + "..." : head;
  return `${trimmed} | ${suffix}`;
}

/** 封禁单玩家（可封离线）：POST /api/servers/{id}/bans { steamId, reason } */
export async function banPlayer(env: Env, steamId: string, reason: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/bans", "POST", {
    steamId,
    reason: withAppealNote(reason)
  });
}

/** 全服公告：POST /api/servers/{id}/broadcast { message } */
export async function broadcast(env: Env, message: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/broadcast", "POST", { message });
}

/** 私聊/悄悄话（单人）：尝试常用的 Nightwatch 接口 */
export async function whisper(env: Env, steamId: string, message: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  const candidates = [
    `/api/servers/${encodeURIComponent(id)}/players/${encodeURIComponent(steamId)}/message`,
    `/api/servers/${encodeURIComponent(id)}/players/${encodeURIComponent(steamId)}/whisper`,
    `/api/servers/${encodeURIComponent(id)}/players/${encodeURIComponent(steamId)}/chat`,
    `/api/servers/${encodeURIComponent(id)}/whisper`,
    `/api/servers/${encodeURIComponent(id)}/chat/whisper`
  ];
  let last: RconResult = { ok: false, status: 0, data: { error: "no attempt" } };
  for (const p of candidates) {
    const r = await nwRequest(env, p, "POST", { steamId, message });
    if (r.ok) return r;
    last = r;
  }
  // 最后再试不带 steamId 的 message 体
  const r4 = await nwRequest(env, `/api/servers/${encodeURIComponent(id)}/players/${encodeURIComponent(steamId)}/message`, "POST", { message });
  if (r4.ok) return r4;
  return last;
}

/** 解封：DELETE /api/servers/{id}/bans/{steamId} */
export async function unban(env: Env, steamId: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/bans/" + encodeURIComponent(steamId), "DELETE");
}

/**
 * 封禁并全服公告：作弊玩家封禁后广播。
 * 公告文案：xxx因疑似作弊被封禁, 申诉请加Q群
 */
export async function banAndAnnounce(
  env: Env,
  name: string,
  steamId: string,
  reason: string
): Promise<{ ban: RconResult; announce: RconResult | null; message: string }> {
  const message = `${name}因疑似作弊被封禁, 申诉请加Q群`;
  const ban = await banPlayer(env, steamId, reason);
  // 只有封禁成功才广播，避免「封禁失败却公告封禁」
  const announce = ban.ok ? await broadcast(env, message) : null;
  return { ban, announce, message };
}
