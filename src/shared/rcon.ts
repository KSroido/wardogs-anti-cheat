// Nightwatch 工作台 API 封装（替代游戏服 RCON 直连）
// 走 nightwatch.to 域名（Cloudflare Worker 可访问），JWT 鉴权，能封离线玩家。
// 接口文档见 docs/shared/NIGHTWATCH_API.md

import { CONFIG } from "./config";
import * as db from "./db";
import type { Env } from "./types";

export interface RconResult {
  ok: boolean;
  status: number;
  data: unknown;
}

const NW_BASE = "https://nightwatch.to";
const TOKEN_KEY = "nw_token";
const TOKEN_EXP_KEY = "nw_token_expires";
const SERVER_ID_KEY = "nw_server_id";

// ---------- 熔断（circuit breaker）----------
// 背景：NW 换域名后旧 JWT 作废，若不收敛，hook/cron 会**每分钟狂发**请求，账号很快被 NW 以
// `auth_locked_out: Too many failed authentication attempts` 锁死（2026-10-10 实测）。
// 对策：按**端点类别**分别熔断 —— 会打游戏服（NW→RCON）的端点（live）与纯数据库/设置端点（control）
// 互不牵连。命中 429 / auth_locked_out 就拉闸退避，冷却期内**直接跳过、不再发包**；成功一次即闭合。
// 状态存 D1 flags（四个 Worker 共用）。
type BreakerClass = "live" | "control";

/** 会打游戏服（NW→RCON）的端点归为 live，其余（登录/封禁/设置）归 control。两类各有一道闸。 */
function breakerClass(path: string): BreakerClass {
  return /\/(status|players|broadcast|server-log|reserved-slots)([/?]|$)/.test(path) ? "live" : "control";
}
function breakerUntilKey(cls: BreakerClass): string {
  return `nw_breaker_${cls}_until`;
}
function breakerStrikesKey(cls: BreakerClass): string {
  return `nw_breaker_${cls}_strikes`;
}

/** 命中限流/锁死 → 拉闸；退避时间按连续命中次数从 CONFIG.nwBreakerBackoffMinutes 取，另记一次错误日志 */
async function tripBreaker(env: Env, cls: BreakerClass): Promise<void> {
  const arr = CONFIG.nwBreakerBackoffMinutes;
  const strikes = Math.max(0, Number(await db.getFlag(env.DB, breakerStrikesKey(cls))) || 0);
  const minutes = arr[Math.min(strikes, arr.length - 1)] ?? 15;
  await db.setFlag(env.DB, breakerUntilKey(cls), new Date(Date.now() + minutes * 60_000).toISOString());
  await db.setFlag(env.DB, breakerStrikesKey(cls), String(strikes + 1));
  await db.logError(env.DB, "nw", `breaker(${cls}) tripped -> ${minutes}min (strike ${strikes + 1})`);
}

/** 成功一次即闭合，并把连续计数清零（下次 429 从第一档重新开始）。没拉过闸就不写，省 D1 次数。 */
async function closeBreaker(env: Env, cls: BreakerClass, wasOpen: boolean): Promise<void> {
  if (!wasOpen) return;
  await db.setFlag(env.DB, breakerUntilKey(cls), "");
  await db.setFlag(env.DB, breakerStrikesKey(cls), "0");
}

/** 读熔断状态（诊断用） */
export async function getBreakerState(
  env: Env
): Promise<Record<BreakerClass, { until: string | null; strikes: number }>> {
  const out = {} as Record<BreakerClass, { until: string | null; strikes: number }>;
  for (const cls of ["live", "control"] as BreakerClass[]) {
    out[cls] = {
      until: await db.getFlag(env.DB, breakerUntilKey(cls)),
      strikes: Number(await db.getFlag(env.DB, breakerStrikesKey(cls))) || 0
    };
  }
  return out;
}

/** 429 / auth_locked_out = 被限流或鉴权被锁死 → 该拉闸 */
function isRateLimited(r: RconResult): boolean {
  if (r.status === 429) return true;
  const d = r.data;
  return !!(d && typeof d === "object" && String((d as Record<string, unknown>).error ?? "").includes("auth_locked_out"));
}

/** 清掉缓存 token（收到 401 时用：换域名后旧 token 作废，必须重新登录） */
async function clearToken(env: Env): Promise<void> {
  await db.setFlag(env.DB, TOKEN_KEY, "");
  await db.setFlag(env.DB, TOKEN_EXP_KEY, "");
}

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
    if (!r.ok) {
      // 登录也被限流 → 拉 control 闸，别再连环重试（否则触发 auth_locked_out）
      if (r.status === 429) await tripBreaker(env, "control");
      return null;
    }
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
  const cls = breakerClass(path);
  const untilRaw = await db.getFlag(env.DB, breakerUntilKey(cls));
  const until = untilRaw ? Date.parse(untilRaw) : 0;
  // 熔断打开（冷却期内）：直接跳过，绝不再往 NW 发包
  if (Number.isFinite(until) && until > Date.now()) {
    return { ok: false, status: 429, data: { error: `circuit open (${cls}) until ${untilRaw}` } };
  }

  const token = await getToken(env);
  if (!token) return { ok: false, status: 0, data: { error: "Nightwatch login failed" } };

  let r = await nwFetch(token, path, method, body);
  // 401 = token 失效（如换域名后旧 token 作废）→ 清缓存重登一次
  if (r.status === 401) {
    await clearToken(env);
    const fresh = await getToken(env);
    if (fresh) r = await nwFetch(fresh, path, method, body);
  }

  if (isRateLimited(r)) await tripBreaker(env, cls);
  else if (r.ok) await closeBreaker(env, cls, !!untilRaw);
  return r;
}

/** 真正发请求并解析（不含熔断/鉴权逻辑） */
async function nwFetch(token: string, path: string, method: string, body?: unknown): Promise<RconResult> {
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
 * 切换玩家队伍：PUT /api/servers/{id}/players/{steamId}/faction { faction }
 * faction 取值为服务器 faction 名（实测：Lonestar / Manticore / Valkyra）。
 * 由 Nightwatch 前端 js/api.js 的 changeFaction() 确认（服务端改阵营时会顺带击杀该玩家）。
 */
export async function changeFaction(env: Env, steamId: string, faction: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(
    env,
    "/api/servers/" + encodeURIComponent(id) + "/players/" + encodeURIComponent(steamId) + "/faction",
    "PUT",
    { faction }
  );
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

/**
 * 封禁单玩家（可封离线）：POST /api/servers/{id}/bans { steamId, reason, playerName }
 *
 * ⚠️ 这个端点就是 Nightwatch 面板自己的 `createBan()`（见 nightwatch.to/js/api.js:1102），
 * 也就是说封禁记录会进 NW 面板的 bans 表（面板里能查、能解封、能改），**不是**走游戏服 RCON 的
 * `banid` 命令 —— 那种写法只落到服务器自己的封禁配置文件里，面板完全看不到，也只能手改文件。
 * body 字段要和面板完全一致：面板总是带 `playerName`，漏掉的话面板里这条封禁会缺名字、
 * 按名字搜不到，所以这里也补上。
 */
export async function banPlayer(env: Env, steamId: string, reason: string, playerName = ""): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  // **封禁前查重**：若该 steamId 已在有效封禁列表里，就不再 POST。
  // NW/游戏服对 /bans 是**追加**语义（写 ServerSettings.ini 的 DefaultBannedPlayerIds，每封一次追加一行，
  // 不去重），重复 POST 会让同一 steamId 出现多行，解封时也容易残留。
  if (await hasActiveBan(env, steamId)) {
    return { ok: true, status: 200, data: { alreadyBanned: true } };
  }
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/bans", "POST", {
    steamId,
    reason: withAppealNote(reason),
    playerName: playerName || ""
  });
}

/** 该封禁结果是否因「本来就已经被封」而跳过（用于跳过重复公告） */
export function banAlreadyBanned(r: RconResult): boolean {
  return !!(r.data && typeof r.data === "object" && (r.data as Record<string, unknown>).alreadyBanned);
}

/**
 * 封禁共享/看门狗开关：GET /api/WardogsServer/{id}/ban-sync
 * 四个开关（见 Nightwatch js/app.js:8354）：banWatchEnabled / sharedBansEnabled /
 * sharedReservedSlotsEnabled / sharedAutoPunishEnabled。
 * **banWatchEnabled（Ban watchdog）管的是 NW 有没有持续盯着 bans 表并重新下发** ——
 * 服务器重启后封禁还在不在表里是一回事，NW 会不会把它重新推下去是另一回事，先看这个开关。
 */
export async function getBanSync(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/WardogsServer/" + encodeURIComponent(id) + "/ban-sync", "GET");
}

/**
 * 封禁列表（面板 bans 表的原文）：GET /api/servers/{id}/bans
 * 由 Nightwatch 前端 js/api.js 的 bans() 确认（与 createBan / unban 同一组端点）。
 * 响应是 `{ bans: [...] }`，不是裸数组 —— 每条含 steamId / playerName / bannedAtUtc /
 * bannedBy（人填的是用户名，游戏服自己产生的写 "Gameserver"）/ reason / expiresAtUtc /
 * pendingJoin（只记在表里、还没下到服务器上 = 当时不在线，等进服时生效）/ watchedHere。
 * 用途：核对「我们发出去的封禁到底有没有进面板」。
 */
export async function listBans(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/bans", "GET");
}

/**
 * 该 steamId 当前是否已在**有效**封禁列表里（永久，或临时且未过期）。
 * 用于封禁前查重，避免重复 POST 把同一 steamId 追加成多行。
 * 查询失败（网络/登录失败）时返回 false —— 宁可封、不漏封。
 */
export async function hasActiveBan(env: Env, steamId: string): Promise<boolean> {
  const r = await listBans(env);
  if (!r.ok) return false;
  const data = r.data;
  const o = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const arr = Array.isArray(data) ? data : Array.isArray(o?.bans) ? (o!.bans as unknown[]) : [];
  const now = Date.now();
  for (const raw of arr) {
    if (raw == null || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    if (String(it.steamId ?? it.SteamId ?? "") !== steamId) continue;
    const exp = it.expiresAtUtc ? Date.parse(String(it.expiresAtUtc)) : NaN;
    if (!Number.isFinite(exp) || exp > now) return true; // 永久（expiresAtUtc 空）或未过期
  }
  return false;
}

/** 全服公告：POST /api/servers/{id}/broadcast { message } */
export async function broadcast(env: Env, message: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/broadcast", "POST", { message });
}

/**
 * 按最大长度切分文本：优先在标点/空格处断开，找不到再按目标长度硬切。
 * Nightwatch 单条 whisper 上限 256 字符（实测 256 通过、257 返回 400），超长必须分条发。
 */
function chunkText(text: string, max: number): string[] {
  const s = text.trim();
  if (s.length <= max) return [s];
  const parts = Math.ceil(s.length / max);
  const target = Math.ceil(s.length / parts);
  const seps = "，,。.;；!！?？、 ";
  const out: string[] = [];
  let rest = s;
  while (rest.length > max) {
    let cut = -1;
    const hi = Math.min(rest.length - 1, target + 20);
    const lo = Math.max(1, target - 30);
    for (let i = hi; i >= lo; i--) {
      if (seps.includes(rest[i - 1])) {
        cut = i;
        break;
      }
    }
    if (cut <= 0) cut = target;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 私聊/悄悄话（单人）：POST /api/servers/{id}/players/{steamId}/message { message }
 *
 * 该路径由 Nightwatch 前端 js/api.js 的 whisper() 确认（同文件里 warn/punish 只是额外带 kind），
 * 成功返回 HTTP 204（无响应体）。body 只放 message，steamId 走 URL 路径。
 * 超过 CONFIG.whisperMaxLength 时自动分条发送；任一段失败即返回失败。
 */
export async function whisper(env: Env, steamId: string, message: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  const path =
    "/api/servers/" +
    encodeURIComponent(id) +
    "/players/" +
    encodeURIComponent(steamId) +
    "/message";
  const parts = chunkText(message, CONFIG.whisperMaxLength);
  let last: RconResult = { ok: false, status: 0, data: { error: "empty message" } };
  for (const part of parts) {
    last = await nwRequest(env, path, "POST", { message: part });
    if (!last.ok) return last;
  }
  return last;
}

/**
 * 服务器日志（进服/离开/换队等）：GET /api/server-log?serverId={id}&kind=..&take=..
 * 返回 { total, skip, take, items:[{ id, at, steamId, playerName, kind, faction, ... }] }，按 at 倒序。
 * kind 取值：join / leave / staff / team / switch / teamHopping
 */
export async function getServerLog(env: Env, opts?: { kind?: string; take?: number }): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  const qs = new URLSearchParams();
  qs.set("serverId", id);
  if (opts?.kind) qs.set("kind", opts.kind);
  qs.set("take", String(opts?.take ?? 50));
  return nwRequest(env, "/api/server-log?" + qs.toString(), "GET");
}

/** 解封：DELETE /api/servers/{id}/bans/{steamId} */
export async function unban(env: Env, steamId: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/bans/" + encodeURIComponent(steamId), "DELETE");
}

/**
 * 踢出单玩家：POST /api/servers/{id}/players/{steamId}/kick，body `{ reason }`。
 * ⚠️ `reason` **必填且非空**（实测缺了/空串 → HTTP 400 校验错误）。
 * 与封禁不同：踢出是**即时、临时**的（玩家可以立刻重进），不写 bans 表。
 * 理由沿用封禁那套（末尾由 `withAppealNote` 追加申诉提示）。
 */
export async function kickPlayer(env: Env, steamId: string, reason: string): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(
    env,
    "/api/servers/" + encodeURIComponent(id) + "/players/" + encodeURIComponent(steamId) + "/kick",
    "POST",
    { reason: withAppealNote(reason) }
  );
}

/**
 * 预留位列表：GET /api/servers/{id}/reserved-slots
 * 返回 { reservedSlots: [{ steamId, name, reason, expiresAtUtc }] }；expiresAtUtc 为空 = 永久预留。
 * 由 Nightwatch 前端 js/api.js 的 reservedSlots() 确认。
 */
export async function reservedSlots(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/reserved-slots", "GET");
}

/**
 * 服务器**游戏设置**：`GET /api/servers/{id}/settings`
 *
 * 返回整份设置（`maxPlayers`(最大人数) / `maxReservedSlots`(预留位上限) / `minPlayerLevel` /
 * `scorePeriod` / `serverName` / `writable` …）。**改设置要「读全量 → 改一个字段 → PUT 回去」**，
 * 直接 PUT 部分字段会把其它字段（比如 serverName）清掉 —— 这也是 NW 面板自己的写法
 * （`js/app.js` 的 `applyPresetTo`：`Object.assign({}, current)` 之后只覆盖要改的键）。
 */
export async function getGameSettings(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/settings", "GET");
}

/** 写回游戏设置：`PUT /api/servers/{id}/settings`（payload 必须是**完整**的设置对象） */
export async function setGameSettings(env: Env, payload: Record<string, unknown>): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/settings", "PUT", payload);
}

/**
 * 高延迟踢人（Automation → High Ping Kick）：`GET /api/WardogsServer/{id}/high-ping-kick`
 *
 * 两个**布尔开关**（"俩都关"指的就是这两个）：
 *   - `workspaceEnabled`：这个工作区要不要启用这项自动化；
 *   - `enabled`：这项自动化本身开不开。
 * 响应里还有个只读派生字段 `effectiveEnabled`（前两个都为真才为真），**写回时不要带它**。
 * 其余字段：`intervalSeconds` / `maxPingMs` / `kickReason` / `exemptSteamIds`（换行分隔的 steamId 白名单）。
 * 端点与读写方式由 NW 前端 `js/api.js` 的 `highPingKick()` / `setHighPingKick()` 确认。
 */
export async function getHighPingKick(env: Env): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/WardogsServer/" + encodeURIComponent(id) + "/high-ping-kick", "GET");
}

/** 写回高延迟踢人设置：`PUT /api/WardogsServer/{id}/high-ping-kick`（payload = 上面那几个可写字段） */
export async function setHighPingKick(env: Env, payload: Record<string, unknown>): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  return nwRequest(env, "/api/WardogsServer/" + encodeURIComponent(id) + "/high-ping-kick", "PUT", payload);
}

/**
 * 新增/覆盖预留位：POST /api/servers/{id}/reserved-slots
 * body：{ steamId, playerName, expiresAtUtc(ISO UTC，留空=永久), reason }
 * ⚠️ 这是**覆盖**语义：同一个 steamId 再发一次会替换掉原来的 expiresAtUtc，
 * 所以「加天数」必须自己先读剩余时间再算总量（见 reserved.ts）。
 * 由 Nightwatch 前端 js/api.js 的 addReserved() 确认。
 */
export async function setReservedSlot(
  env: Env,
  steamId: string,
  playerName: string,
  expiresAtUtc: string,
  reason?: string
): Promise<RconResult> {
  const id = await getServerId(env);
  if (!id) return { ok: false, status: 0, data: { error: "no server id" } };
  const body: Record<string, string> = { steamId, playerName: playerName || "" };
  if (expiresAtUtc) body.expiresAtUtc = expiresAtUtc;
  if (reason) body.reason = reason;
  return nwRequest(env, "/api/servers/" + encodeURIComponent(id) + "/reserved-slots", "POST", body);
}

/**
 * 封禁并全服公告：作弊玩家封禁后广播。
 * 默认公告文案：xxx因疑似作弊被封禁, 申诉请加Q群
 * 可传 message 覆盖（如禁止武器规则用自定义公告文案）。
 */
export async function banAndAnnounce(
  env: Env,
  name: string,
  steamId: string,
  reason: string,
  message?: string
): Promise<{ ban: RconResult; announce: RconResult | null; message: string }> {
  const msg = message ?? `${name}因作弊被封禁, 申诉请加Q群`;
  const ban = await banPlayer(env, steamId, reason, name);
  // 只有真正封禁成功才广播；「本来就已经被封」跳过时也不再重复公告
  const announce = ban.ok && !banAlreadyBanned(ban) ? await broadcast(env, msg) : null;
  return { ban, announce, message: msg };
}
