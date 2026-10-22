// 事件处理编排：接收转发 → 归一化 → 落库 → 聚合 → 判定扣业力 → 可能踢出

import { CONFIG } from "../shared/config";
import { cashFinalSample } from "../shared/cash";
import * as db from "../shared/db";
import { banAlreadyBanned, banPlayer, broadcast, kickPlayer } from "../shared/rcon";
import { evaluateRules } from "./rules";
import { getSteamBans } from "../shared/steam";
import type { Env, KillEvent, PlayerContext, RuleHit } from "../shared/types";
import { classifyCause, hasAnyTag, json, pick } from "../shared/util";
import { welcomeOnNewMatch } from "../shared/welcome";

type AnyObj = Record<string, unknown>;

/**
 * 踢出/封禁**全服公告**的总开关（D1 flag，**默认开**）：`'0'` = 我们完全不播公告。
 *
 * 什么时候关：NW 面板那边开了自带的踢出/封禁公告，两边的公告会同一件事播两遍。
 * 关掉我们的之后，玩家看到的就只剩 NW 那条（内容来自我们写进 NW 的 `reason`，
 * 见 `CONFIG.kickBanReason` / `CONFIG.mineBanReason`）。
 */
const ANNOUNCE_KICKBAN_FLAG = "announce_kickban";

/** 兼容多种回传包裹：数组 / {serverId,serverName,events:[...]} / {items:[...]} / 单个对象 */
function normalizeEvents(parsed: unknown): AnyObj[] {
  if (Array.isArray(parsed)) return parsed.filter((o): o is AnyObj => o != null && typeof o === "object");
  if (parsed && typeof parsed === "object") {
    const o = parsed as AnyObj;
    for (const key of ["events", "items", "data", "kills", "rows"]) {
      const v = o[key];
      if (Array.isArray(v)) {
        // 真实转发格式：serverId/serverName 在外层，继承到每条事件
        const wrapper = {
          serverId: pick<string>(o, "serverId", "ServerId", ""),
          serverName: pick<string>(o, "serverName", "ServerName", "")
        };
        return v
          .filter((e): e is AnyObj => e != null && typeof e === "object")
          .map((e) => ({
            ...e,
            serverId: (e as AnyObj).serverId || wrapper.serverId,
            serverName: (e as AnyObj).serverName || wrapper.serverName
          }));
      }
    }
    return [o];
  }
  return [];
}

function isKillLike(o: AnyObj): boolean {
  const type = pick<string>(o, "type", "Type", "");
  if (type) return /kill/i.test(type) || /suicide/i.test(type);
  return !!(
    pick<string>(o, "killerName", "KillerName", "") ||
    pick<string>(o, "killerSteamId", "KillerSteamId", "") ||
    pick<string>(o, "victimName", "VictimName", "") ||
    pick<string>(o, "victimSteamId", "VictimSteamId", "") ||
    pick<string>(o, "cause", "Cause", "")
  );
}

/**
 * Season 2 kill feed 的 `distance` 单位是**厘米**（= 虚幻引擎世界单位；2026-10-23 用前端核对过：
 * `distance 29386.1` 面板显示 **294 m**）。落库统一换算成米。
 */
function toMeters(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n) / 100;
}

/**
 * 「过远击杀」判定：Season 2 起按 distance 数值（步兵枪械，排除载具/建筑）。
 * 旧版只认 contextTags 的 TooFar/LongShot 标签，但新 feed 从不打这个标签（7 天 0 条），规则形同虚设。
 */
function isTooFar(cause: string, distanceM: number | null): boolean {
  if (distanceM === null || distanceM < CONFIG.tooFarMinMeters) return false;
  const cls = classifyCause(cause);
  return cls === "infantry";
}

function toKill(o: AnyObj): KillEvent {
  const tags = pick<unknown[]>(o, "contextTags", "ContextTags", []);
  const cause = pick<string>(o, "cause", "Cause", "");
  const killerId = pick<string>(o, "killerSteamId", "KillerSteamId", "");
  const victimId = pick<string>(o, "victimSteamId", "VictimSteamId", "");
  const distanceM = toMeters(pick<unknown>(o, "distance", "Distance", null));
  // Season 2 不再打 Suicide tag：自杀/环境死亡表现为「只有 victim、没有 killer」
  const suicide = hasAnyTag(tags, ["suicide"]) || (!!victimId && !killerId);
  return {
    at: "",
    matchSeconds: pick<number>(o, "eventTime", "EventTime", 0),
    matchId: pick<string>(o, "matchId", "MatchId", ""),
    serverId: pick<string>(o, "serverId", "ServerId", ""),
    serverName: pick<string>(o, "serverName", "ServerName", ""),
    map: pick<string>(o, "mapName", "MapName", ""),
    killer: pick<string>(o, "killerName", "KillerName", ""),
    killerSteamId: killerId,
    killerFaction: pick<string>(o, "killerFaction", "KillerFaction", ""),
    victim: pick<string>(o, "victimName", "VictimName", ""),
    victimSteamId: victimId,
    victimFaction: pick<string>(o, "victimFaction", "VictimFaction", ""),
    weapon: cause,
    cause,
    killClass: classifyCause(cause),
    tooFar: isTooFar(cause, distanceM),
    headshot: hasAnyTag(tags, ["headshot"]),
    hitPart: "",
    suicide,
    teamkill: pick<boolean>(o, "teamkill", "Teamkill", false) === true,
    distanceM,
    note: "",
    raw: o
  };
}

export async function ingest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // 先刷新 D1 设置（白名单等），本轮判定用到的名单都是同步读这份缓存
  await db.refreshSettings(env.DB);

  const body = await request.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    /* 非 JSON 也照常捕获 */
  }

  const path = new URL(request.url).pathname;
  const headerObj: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headerObj[key] = value;
  });
  await db.insertRawEvent(env.DB, request.method, path, JSON.stringify(headerObj), body, parsed);

  if (parsed == null) return json({ ok: true, processed: 0 });

  const joinRows: db.FeedEventRow[] = [];
  const events = normalizeEvents(parsed);
  for (const ev of events) {
    const type = pick<string>(ev, "type", "Type", "").toLowerCase();
    // 实时进/退服事件：落 feed_events（UNIQUE 去重），cron 沿游标消费（进服私聊/欢迎/下线播报）
    if (type === "player_joined" || type === "player_left") {
      const steamId = pick<string>(ev, "playerSteamId", "PlayerSteamId", "");
      if (steamId) {
        joinRows.push({
          type,
          eventId: pick<string>(ev, "eventId", "EventId", ""),
          steamId,
          playerName: pick<string>(ev, "playerName", "PlayerName", ""),
          matchId: pick<string>(ev, "matchId", "MatchId", ""),
          players: Number(pick<unknown>(ev, "players", "Players", NaN)) || null
        });
      }
      continue;
    }
    // 对局状态：PreMatch = 新一局开始（哪怕 matchId 没变，实测同图多局共用 matchId）→ 重置；
    // PostMatch = 本局结束（只标记，下一局任何信号都算新局）
    if (type === "match_state") {
      const state = pick<string>(ev, "state", "State", "");
      const matchId = pick<string>(ev, "matchId", "MatchId", "");
      if (!matchId) continue;
      if (state === "MatchState.PreMatch") {
        await onPreMatch(env, ctx, matchId);
      } else if (state.startsWith("MatchState.Playing")) {
        await maybeResetMatch(env, matchId, "playing");
      } else if (state === "MatchState.PostMatch" || state.startsWith("MatchState.PostMatch.")) {
        await onPostMatch(env, ctx, matchId);
      }
      continue;
    }
    if (isKillLike(ev)) {
      await processKill(env, ctx, toKill(ev));
    }
  }
  if (joinRows.length) await db.insertFeedEvents(env.DB, joinRows);

  return json({ ok: true, processed: events.length });
}

/** 「本局 phase」标记 flag：值 `<kind>@<matchId>@<唯一戳>`，kind ∈ pre / playing / post / kill */
const PHASE_KEY = "match_phase";
/** 每局递增的纪元数；同图多局共用 matchId，换边守卫的「每局额度」用 epoch 分桶（不继承） */
const EPOCH_KEY = "match_epoch";

/** phase 标记解析：`pre@ca1c...@1760...` → ["pre", "ca1c...", "1760..."]；空/旧格式 → ["", "", ""] */
function parsePhase(raw: string | null): [string, string, string] {
  if (!raw) return ["", "", ""];
  const p1 = raw.indexOf("@");
  if (p1 <= 0) return ["", "", ""];
  const p2 = raw.indexOf("@", p1 + 1);
  if (p2 < 0) return ["", "", ""];
  return [raw.slice(0, p1), raw.slice(p1 + 1, p2), raw.slice(p2 + 1)];
}

/**
 * 新一局判定 + 全服重置（业力 / player_stats / name_changes / 每局进度）。
 *
 * ⚠️ Season 2 实测：**同一张图的多局共用同一个 matchId**（matchId 只在换图时变），
 * 所以旧逻辑「matchId 变了才重置」在换图之外的局与局之间从不触发 = 业力跨局累积（bug）。
 * 现在以 feed 的 `match_state` 为权威信号，phase 状态机：
 *
 *   PostMatch ──▶ PreMatch(重置) ──▶ Playing(已重置则只推进) ──▶ PostMatch ──▶ …
 *      ▲                                                                │
 *      └────── 同一局内重复的 match_state / 迟到的旧局击杀 都不再触发重置 ◀┘
 *
 *   - `PreMatch`（每局恰好一条）→ 重置；
 *   - `Playing` → PreMatch 被漏转发时兜底重置；正常情况只推进 phase；
 *   - `PostMatch` → 只推进 phase（标记「本局已结束」→ 下一局任何 boundary 都算新局）；
 *   - kill 事件 → 仅冷启动引导（见下），日常不参与换局。
 *
 * 并发安全：current_match 对同图多局是**不变的**，靠它做条件更新挡不住并发
 * （两个并发请求看到同样的旧值，UPDATE 都会命中）。phase 里放了唯一戳，
 * CAS 到唯一戳只有一个请求能成功 —— 这是真正的互斥点。
 */
/** 「本局」的当前标识（`current_match` + `match_epoch`），用于判断换局前后是否还是同一局 */
async function roundKey(env: Env): Promise<{ match: string; epoch: string }> {
  return {
    match: (await db.getFlag(env.DB, "current_match")) || "",
    epoch: (await db.getFlag(env.DB, "match_epoch")) || "0"
  };
}

/**
 * 新一局开始（`match_state PreMatch`）：先给**上一局**补一次赚钱采样，再走换局重置。
 *
 * 为什么在这里补：`PostMatch` 并不可靠（实测 2026-10-17 18:04 之后 11 小时没收到一条，
 * 而 PreMatch 每局必到 —— 它才是 epoch 的驱动信号）。PreMatch 到达时**旧局的钱通常还没被清**
 * （实测是换局后 1~2 分钟才归零），所以这一采正好抓到上一局的最终值；而且它记在**旧的**
 * (matchId, epoch) 上，不会污染新局。
 */
async function onPreMatch(env: Env, ctx: ExecutionContext, matchId: string): Promise<void> {
  const before = await roundKey(env); // 旧局（epoch 还没 +1）
  await maybeResetMatch(env, matchId, "pre");
  if (!before.match) return; // 从没见过上一局（冷启动）→ 没什么可补的
  ctx.waitUntil(cashFinalSample(env, before.match, Number(before.epoch) || 0));
}

/**
 * 本局结束（`match_state PostMatch`）：推进 phase，**顺手让赚钱统计补采一次**。
 *
 * 这是最理想的补采时机（钱还没清、且明确是「本局结束」）；但 feed 不保证推 PostMatch，
 * 所以 `PreMatch` 那条路径也补一次（两处共用 `flags.cash_post_sample` 去重，同一局只采一次）。
 *
 * ⚠️ 只有当这一局还是**同一局**（`current_match` / `match_epoch` 都没变）时才补采：
 * 若新一局的 PreMatch 先到（epoch 已 +1），补采会把上一局的余额记进新局 —— 正是那个
 * 「榜单虚高 / 时段统计出负数」的 bug。补采本身是每局一次、失败不影响转发（见 `cashFinalSample`）。
 */
async function onPostMatch(env: Env, ctx: ExecutionContext, matchId: string): Promise<void> {
  const before = await roundKey(env);
  await maybeResetMatch(env, matchId, "post");
  const after = await roundKey(env);
  if (after.match !== matchId || after.epoch !== before.epoch) return;
  ctx.waitUntil(cashFinalSample(env, after.match, Number(after.epoch) || 0));
}

async function maybeResetMatch(env: Env, newMatchId: string, boundary: "pre" | "playing" | "post" | "kill"): Promise<void> {
  if (!newMatchId) return;
  const KEY = "current_match";
  const phaseRaw = await db.getFlag(env.DB, PHASE_KEY);
  const [kind, phaseMatch] = parsePhase(phaseRaw);
  const current = await db.getFlag(env.DB, KEY);

  // PostMatch：本局结束。只推进 phase（别人读它判断「下一局是新局」），绝不重置、不播报。
  if (boundary === "post") {
    if (kind === "post" && phaseMatch === newMatchId) return; // 已标记过
    const stamp = `post@${newMatchId}@${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await db.claimOrInit(env.DB, PHASE_KEY, phaseRaw, stamp);
    return;
  }

  // 判定「这是不是新一局的第一眼」
  let isNew: boolean;
  if (boundary === "pre") {
    // 同一局的 PreMatch 重复转发 → 跳过；上一局刚 PostMatch 过（kind=post）→ 必然重置
    isNew = !(kind === "pre" && phaseMatch === newMatchId);
  } else if (boundary === "playing") {
    if (!kind && !phaseMatch) {
      // 部署后第一次收到 Playing（PreMatch 在部署前就发过了）：只认领 phase、不重置 ——
      // 别把正在打的对局清了。phase 此前为空、没有并发者，无条件写安全。
      await db.setFlag(env.DB, PHASE_KEY, `playing@${newMatchId}@${Date.now()}`);
      if (current !== newMatchId) await db.setFlag(env.DB, KEY, newMatchId);
      return;
    }
    isNew = !((kind === "pre" || kind === "playing") && phaseMatch === newMatchId);
  } else {
    // kill：仅冷启动引导。phase 已存在（S2 模式）→ match_state 全权负责，kill 一律不重置
    //（防止换图瞬间「旧局迟到的击杀」把刚重置的新局又清一遍）；phase 为空（从未见过 match_state，
    // 旧格式 feed）→ 退回「matchId 变了就重置」的旧行为兜底。
    isNew = !phaseMatch && current !== newMatchId;
  }
  if (!isNew) return;

  // 唯一戳 = 真正的互斥点（见函数头注释）
  const stamp = `${boundary}@${newMatchId}@${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (!(await db.claimOrInit(env.DB, PHASE_KEY, phaseRaw, stamp))) return; // 另一个并发请求已重置
  await db.setFlag(env.DB, KEY, newMatchId);
  const epoch = Number((await db.getFlag(env.DB, EPOCH_KEY)) || "0") + 1;
  await db.setFlag(env.DB, EPOCH_KEY, String(epoch));
  await db.resetMatch(env.DB);
  // 新对局：欢迎在线的赞助商（与 joinPoll 共用去重表，不会和那边重复播）
  await welcomeOnNewMatch(env);
}

async function processKill(env: Env, ctx: ExecutionContext, k: KillEvent): Promise<void> {
  // 每局重置：match_state 是权威信号（ingest 里处理）；这里只做 kill 兜底（旧格式 / match_state 缺失）
  if (k.matchId) {
    await maybeResetMatch(env, k.matchId, "kill");
  }

  const at = k.at || new Date().toISOString();
  const killerId = k.killerSteamId || "";
  const victimId = k.victimSteamId || "";
  const headshot = !!k.headshot;
  const tooFar = !!k.tooFar;

  // 1) 建玩家（只建不更名；改名检测由每分钟的玩家列表轮询负责）
  const participants = [
    { id: killerId, name: k.killer || "", faction: k.killerFaction || "" },
    { id: victimId, name: k.victim || "", faction: k.victimFaction || "" }
  ].filter((p) => p.id);

  for (const p of participants) {
    await db.ensurePlayer(env.DB, p.id, p.name, p.faction);
  }

  // 2) 归一化击杀落库
  if (killerId || victimId) {
    await db.insertKill(env.DB, k, at);
  }

  // 3) 更新聚合统计
  if (killerId) {
    // 长距离击杀计数：只看 AK74M / M4 / WEPN_029，距离按 `dbDistanceScale` 换成真实米数
    const realM = k.distanceM === null || k.distanceM === undefined ? null : k.distanceM * CONFIG.dbDistanceScale;
    const isLongWeapon = CONFIG.longShotWeapons.includes(k.cause || "");
    const long180 = !!isLongWeapon && realM !== null && realM >= CONFIG.longShot2DistanceM;
    const long150 = !!isLongWeapon && realM !== null && realM >= CONFIG.longShot3DistanceM;
    await db.addKill(env.DB, killerId, headshot, tooFar, at, long180, long150);
  }
  if (victimId && victimId !== killerId) {
    await db.addDeath(env.DB, victimId);
  } else if (killerId && (k.suicide || killerId === victimId)) {
    await db.addDeath(env.DB, killerId);
  }

  // 4) 禁止武器硬规则：cause 命中「禁止武器名单」（地雷 / AMR 50 / 榴弹发射器 ...）
  //    → 踢出使用者。不受满人限制。名单存 D1 `settings.bannedWeapons`，面板最下面可改。
  if (CONFIG.mineBanEnabled && killerId && killerId !== victimId && isBannedWeaponCause(k.cause || "")) {
    // 总开关：D1 flag `weapon_ban`（面板顶部，未设置 = 开）
    if ((await db.getFlag(env.DB, "weapon_ban")) !== "0") {
      // reason 就是「写进 NW 的理由」：用公告口径文案（NW 自带公告会展示它），括号里带上命中的武器
      const reason = CONFIG.mineBanReason.replace("{reason}", matchedWeaponKeywords(k.cause || "").join("/") || k.cause || "");
      const queued = await db.queueActionOnce(env.DB, killerId, k.killer || "", "mineban", reason);
      if (queued) {
        ctx.waitUntil(enforceMineBan(env, killerId, k.killer || "", reason));
      }
    }
  }

  // 5) 对击杀者做判定扣业力（后台做 VAC 查询，已缓存）
  if (killerId) {
    await evaluatePlayer(env, ctx, killerId);
  }
}

/** 禁止武器名单：面板没填（空）时回退到 CONFIG 默认 */
function bannedWeaponKeywords(): string[] {
  const fromDb = db.getList("bannedWeapons");
  return fromDb.length ? fromDb : CONFIG.mineBanKeywords;
}

/** 伤害来源(cause)是否命中「禁止武器名单」：关键字子串匹配，忽略大小写；载具类名（如 MineLayer）不算 */
function isBannedWeaponCause(cause: string): boolean {
  return matchedWeaponKeywords(cause).length > 0;
}

/** 命中的禁止武器关键字（写进 ban reason 用）；没命中返回空数组 */
function matchedWeaponKeywords(cause: string): string[] {
  const c = (cause || "").toLowerCase();
  if (!c) return [];
  if (c.startsWith("vehicle.") || c.startsWith("id.vehicle.")) return [];
  return bannedWeaponKeywords().filter((k) => k && c.includes(k.toLowerCase()));
}

async function evaluatePlayer(env: Env, ctx: ExecutionContext, steamId: string): Promise<void> {
  // 满人（人数 > 阈值）时才判定；server_full flag 由每分钟 cron 更新
  const full = (await db.getFlag(env.DB, "server_full")) === "1";
  if (!full) return;

  const player = await db.getPlayer(env.DB, steamId);
  const stats = await db.getStats(env.DB, steamId);
  if (!player) return;

  // VAC：新玩家或超过重查间隔才查 Steam
  let vacBanned = !!player.vac_banned;
  let vacBanCount = player.vac_ban_count;
  let gameBanCount = player.game_ban_count;
  const lastCheck = player.vac_checked_at ? Date.parse(player.vac_checked_at) : 0;
  if (!player.vac_checked_at || Date.now() - lastCheck > CONFIG.vacRecheckMs) {
    const bans = await getSteamBans(env.STEAM_API_KEY, [steamId]);
    const info = bans.get(steamId);
    if (info) {
      vacBanned = info.vacBanned;
      vacBanCount = info.vacBanCount;
      gameBanCount = info.gameBanCount;
      await db.setVac(env.DB, steamId, info);
    }
  }

  const renameCount = await db.countRenames(env.DB, steamId, CONFIG.renameWindowMinutes);

  const ctx2: PlayerContext = {
    steamId,
    name: player.name,
    kills: stats?.kills ?? 0,
    deaths: stats?.deaths ?? 0,
    headshots: stats?.headshots ?? 0,
    headshotPercent: stats?.headshot_percent ?? 0,
    killDeathRatio: stats?.kill_death_ratio ?? 0,
    tooFarKills: stats?.too_far_kills ?? 0,
    long180Kills: stats?.long180_kills ?? 0,
    long150Kills: stats?.long150_kills ?? 0,
    renameCount,
    vacBanned,
    vacBanCount,
    gameBanCount
  };

  const res = evaluateRules(ctx2);
  // 每条规则本局只扣一次（已扣过的记在 fired_rules 里，换局时随 karma 一起重置）
  const fired = new Set((player.fired_rules || "").split(",").filter(Boolean));
  const hits: RuleHit[] = res.hits.filter((h) => !fired.has(h.ruleId));

  if (hits.length > 0) {
    const total = hits.reduce((s, h) => s + h.amount, 0);
    const karma = await db.applyKarma(env.DB, steamId, player.name, hits, total);
    await db.markRulesFired(env.DB, steamId, hits.map((h) => h.ruleId));
    // 封禁理由：默认列出具体触发的规则 + 数值；规则若指定了 banReason（如频繁改名只写 cheat）则用它
    const reason = hits.map((h) => h.banReason ?? `${h.label}: ${h.reason}`).join("; ");
    // 命中「永封」规则（permanentBan，如频繁改名）→ 真封禁（banPlayer）；否则按业力 ≤ 0 踢出
    const permBan = hits.some((h) => h.permanentBan);
    if (permBan) {
      // 白名单（含赞助商 / 有效预留位）豁免：不真封禁
      if (!db.getExemptList("whitelist").includes(steamId)) {
        const queued = await db.queueActionOnce(env.DB, steamId, player.name, "permban", reason, true);
        if (queued) {
          ctx.waitUntil(enforcePermanentBan(env, steamId, player.name, reason));
        }
      }
    } else if (karma <= CONFIG.kickThreshold) {
      const queued = await db.queueKick(env.DB, steamId, player.name, reason);
      if (queued) {
        ctx.waitUntil(enforceBan(env, steamId, player.name, reason));
      }
    }
  }
}

async function enforceBan(env: Env, steamId: string, name: string, reason: string): Promise<void> {
  const message = CONFIG.kickBanAnnounce.replace("{name}", name);
  // 写进 NW 的 reason 用**公告口径**（NW 自带的踢出/封禁公告会展示它）；规则细节附在括号里
  const r = await kickPlayer(env, steamId, CONFIG.kickBanReason.replace("{reason}", reason));
  // 404 = 玩家已不在（已离线/已踢）→ 也当作完成，别反复重试
  if (r.ok || r.status === 404) {
    await db.markActionExecuted(env.DB, steamId, "kick");
    // 踢出后复位状态（业力/本局进度），保证玩家重进时是干净的
    await db.resetPlayerAfterBan(env.DB, steamId);
    // 全服公告：`announce_kickban='0'` 时完全不发（改用 NW 自带的踢出公告，避免重复播报）
    if (await db.flagEnabled(env.DB, ANNOUNCE_KICKBAN_FLAG)) {
      const b = await broadcast(env, message);
      if (!b.ok) await db.logError(env.DB, "ban", `kick announce failed: ${b.status}`);
    }
  } else {
    // 踢出失败：删掉 pending 记录，下次再扣到 0 时能重新入队重试；并记日志方便排错
    await db.logError(env.DB, "ban", `kick ${steamId} failed: ${r.status}`);
    await db.deleteAction(env.DB, steamId, "kick");
  }
  await notifyBan(env, name, steamId, reason, message);
  console.log(`[kick] ${name} (${steamId}) reason=${reason} -> ${r.status}`);
}

/**
 * 永久封禁（**真 ban**）：`banPlayer` → NW bans 表。用于 `permanentBan` 规则（如频繁改名）。
 * 入队用 `queueActionOnce('permban', persistent=true)`：封一次即 executed，不会每分钟反复封；
 * 白名单回溯解封仍走 `steamWhitelistUnban`（它按 action='regionban' 反查，permban 不含，如需可扩展）。
 */
async function enforcePermanentBan(env: Env, steamId: string, name: string, reason: string): Promise<void> {
  const message = CONFIG.kickBanAnnounce.replace("{name}", name);
  // 写进 NW 的 reason 用**公告口径**（NW 自带的踢出/封禁公告会展示它）；规则细节附在括号里
  const r = await banPlayer(env, steamId, CONFIG.kickBanReason.replace("{reason}", reason), name);
  if (r.ok || r.status === 404) {
    await db.markActionExecuted(env.DB, steamId, "permban");
    // 封禁后复位状态（业力/本局进度），保证万一被手动解封后重进是干净的
    await db.resetPlayerAfterBan(env.DB, steamId);
    // 本来就已经在封禁列表里（alreadyBanned）= 不是我们新封的，不重复公告
    // 全服公告：`announce_kickban='0'` 时完全不发（改用 NW 自带的封禁公告）
    if (!banAlreadyBanned(r) && (await db.flagEnabled(env.DB, ANNOUNCE_KICKBAN_FLAG))) {
      const b = await broadcast(env, message);
      if (!b.ok) await db.logError(env.DB, "ban", `permban announce failed: ${b.status}`);
    }
  } else {
    // 封禁失败：删掉 pending 记录，下轮能重新入队；并记日志
    await db.logError(env.DB, "ban", `permban ${steamId} failed: ${r.status}`);
    await db.deleteAction(env.DB, steamId, "permban");
  }
  await notifyBan(env, name, steamId, reason, message);
  console.log(`[permban] ${name} (${steamId}) reason=${reason} -> ${r.status}`);
}

async function enforceMineBan(env: Env, steamId: string, name: string, reason: string): Promise<void> {
  const message = CONFIG.mineBanAnnounce.replace("{name}", name);
  // 同 kick/permban：写进 NW 的 reason 用公告口径（`{reason}` = 命中的武器）
  const r = await kickPlayer(env, steamId, reason);
  if (r.ok || r.status === 404) {
    await db.markActionExecuted(env.DB, steamId, "mineban");
    // 踢出后复位状态（业力/本局进度），避免玩家重进后被自动再次踢
    await db.resetPlayerAfterBan(env.DB, steamId);
    if (await db.flagEnabled(env.DB, ANNOUNCE_KICKBAN_FLAG)) {
      const b = await broadcast(env, message);
      if (!b.ok) await db.logError(env.DB, "mineban", `kick announce failed: ${b.status}`);
    }
  } else {
    // 踢出失败：删 pending 记录，下次再违规时能重新入队；并记日志
    await db.logError(env.DB, "mineban", `kick ${steamId} failed: ${r.status}`);
    await db.deleteAction(env.DB, steamId, "mineban");
  }
  await notifyBan(env, name, steamId, reason, message);
  console.log(`[minekick] ${name} (${steamId}) reason=${reason} -> ${r.status}`);
}

async function notifyBan(env: Env, name: string, steamId: string, reason: string, message: string): Promise<void> {
  if (!env.NOTIFY_WEBHOOK) return;
  try {
    await fetch(env.NOTIFY_WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: `⚠️ 反作弊封禁\n${message}\nsteamId: ${steamId}\n触发规则: ${reason}`,
        username: "Wardogs反作弊"
      })
    });
  } catch {
    /* 通知失败不阻断 */
  }
}
