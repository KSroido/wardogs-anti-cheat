// 自动平衡（按 [clan tag] 归队 + 超编再平衡）
//
// 目标：把同一个 `[tag]` 的玩家集中到同一队伍，避免部落抱团分散/做眼；集中后若某队人数过多，
// 再把「刚进服或 0 杀 0 死」的散人（优先击杀少）挪到人数最少的队，使各队人数趋于均衡。
//
// 规则（见 config.ts）：
//   1) 仅满人（server_full=1）时每分钟检查；按顺序逐个 tag 归队：移完 1 个 tag 后，若
//      「最多队 - 最少队 <= balanceMaxSpread」才继续移下一个，否则本轮停止（至少移 1 个）。
//   2) tag = 名字开头的 `[xxx]`，括号内内容**完全一致**才算同一 tag。
//   3) 目标队 = 该 tag 已选队成员里人数最多的队；并列时按 teamPriority（蓝 Lonestar > 绿 Manticore > 红 Valkyra）。
//      还没选队（faction 为空）的成员也一并移到该目标队，和本部落会合（全都没选队则跳过）。
//   4) 移动前给需要移动的人私聊 balanceNotice；等待 balanceWaitSeconds 秒（跨 cron）后 changeFaction。
//   5) 换队后等 balanceAnnounceDelaySeconds 秒，全服公告 balanceAnnounce。
//   6) 超编再平衡：平衡到「最多队 - 最少队 <= balanceTolerance」。
//   7) 全程跳过白名单（CONFIG.whitelist）；有 tag 的玩家不参与再平衡的随机挑选。
//
// 多步延时（60s / 10s）：60s 用「每分钟 cron + D1 flag 状态机」实现（下一分钟执行），
// 10s 用 ctx.waitUntil 后台延迟发送，不阻塞 cron。

import { CONFIG } from "../shared/config";
import * as db from "../shared/db";
import { broadcast, changeFaction, getServerLog, whisper } from "../shared/rcon";
import type { Env } from "../shared/types";
import type { PlayerInfo } from "../shared/util";

const PLAN_KEY = "balance_plan";
const DONE_KEY = "balance_last_done";

const TAG_RE = /^\[([^\]]+)\]/;

interface MemberRef {
  steamId: string;
  name: string;
}

interface BalanceGroup {
  tag: string;
  targetFaction: string;
  /** 需要移动到目标队的（已在该 tag 的目标队、或白名单玩家除外） */
  movers: MemberRef[];
  /** 该 tag 全部在线成员（白名单除外），用于换队后的警告 */
  members: MemberRef[];
}

/** 等待执行计划：announceAt=预通知时间；roster=检测时在线名单快照（冻结决策，避免等待期间名单变化误移） */
interface BalancePlan {
  announceAt: number;
  roster: PlayerInfo[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function inWhitelist(steamId: string): boolean {
  return CONFIG.whitelist.includes(steamId);
}

/** 取名字开头的 `[tag]`（括号内内容原样，空则不认） */
function extractTag(name: string): string | null {
  const m = (name || "").match(TAG_RE);
  return m && m[1] ? m[1] : null;
}

function parsePlan(raw: string | null): BalancePlan | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as BalancePlan;
    if (!o || typeof o !== "object" || !Array.isArray(o.roster) || typeof o.announceAt !== "number") return null;
    return o;
  } catch {
    return null;
  }
}

/** 从在线名单挑出各 tag 的归队计划（只包含确实需要移动的 tag） */
function detectGroups(roster: PlayerInfo[]): BalanceGroup[] {
  const byTag = new Map<string, PlayerInfo[]>();
  for (const p of roster) {
    if (!p.steamId || inWhitelist(p.steamId)) continue;
    const tag = extractTag(p.name);
    if (!tag) continue;
    const arr = byTag.get(tag);
    if (arr) arr.push(p);
    else byTag.set(tag, [p]);
  }

  const groups: BalanceGroup[] = [];
  for (const [tag, members] of byTag) {
    // 已选队 / 还没选队（faction 为空）的成员分开看
    const picked = members.filter((m) => m.faction);
    if (picked.length === 0) continue; // 全都没选队：没有目标队，跳过（也避免换图瞬间全员未选队被乱移）

    const count = new Map<string, number>();
    for (const m of picked) count.set(m.faction, (count.get(m.faction) || 0) + 1);

    // 目标队：该 tag 已选队成员里人数最多；并列时按 teamPriority 取靠前的（蓝>绿>红）
    let target = "";
    let best = -1;
    for (const f of CONFIG.teamPriority) {
      const c = count.get(f) || 0;
      if (c > best) {
        best = c;
        target = f;
      }
    }
    if (best <= 0 || !target) continue;

    // 需要移动：已选队但不在目标队的 + 还没选队的（统一移到目标队，和本部落会合）
    const movers = members
      .filter((m) => m.faction !== target)
      .map((m) => ({ steamId: m.steamId, name: m.name }));
    if (movers.length === 0) continue;

    groups.push({
      tag,
      targetFaction: target,
      movers,
      members: members.map((m) => ({ steamId: m.steamId, name: m.name }))
    });
  }
  return groups;
}

function factionCounts(roster: PlayerInfo[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const f of CONFIG.teamPriority) counts.set(f, 0);
  for (const p of roster) {
    if (p.faction) counts.set(p.faction, (counts.get(p.faction) || 0) + 1);
  }
  return counts;
}

/**
 * 归队单轮移动上限：按顺序逐个 tag 模拟移动，移完一个后若「最多队 - 最少队 <= balanceMaxSpread」
 * 才继续移下一个，否则本轮到此为止（至少会移第 1 个 tag）。
 * 通知与执行都用同一份冻结名单，结果一致。
 */
function selectGroups(roster: PlayerInfo[], groups: BalanceGroup[]): BalanceGroup[] {
  if (groups.length <= 1) return groups;
  const counts = factionCounts(roster);
  const byId = new Map(roster.map((p) => [p.steamId, p]));
  const selected: BalanceGroup[] = [];
  for (const g of groups) {
    for (const m of g.movers) {
      const p = byId.get(m.steamId);
      if (p && p.faction) counts.set(p.faction, (counts.get(p.faction) || 0) - 1);
      counts.set(g.targetFaction, (counts.get(g.targetFaction) || 0) + 1);
    }
    selected.push(g);
    const vals = CONFIG.teamPriority.map((f) => counts.get(f) || 0);
    const spread = Math.max(...vals) - Math.min(...vals);
    if (spread > CONFIG.balanceMaxSpread) break;
  }
  return selected;
}

/**
 * 从 `from` 队里挑一个适合再平衡的散人：
 * 优先「刚进服（recentJoins）或 0 杀 0 死」，其次任意散人；都排除白名单与有 tag 的玩家；
 * 同一优先级里优先击杀少的（并列随机）。
 */
function pickRebalanceCandidate(roster: PlayerInfo[], from: string, recentJoins: Set<string>): PlayerInfo | null {
  const pool = roster.filter((p) => p.faction === from && p.steamId && !inWhitelist(p.steamId) && !extractTag(p.name));
  if (pool.length === 0) return null;
  const preferred = pool.filter((p) => recentJoins.has(p.steamId) || (p.kills === 0 && p.deaths === 0));
  const use = preferred.length > 0 ? preferred : pool;
  let min = Number.POSITIVE_INFINITY;
  for (const p of use) min = Math.min(min, p.kills);
  const lowest = use.filter((p) => p.kills === min);
  return lowest[Math.floor(Math.random() * lowest.length)] ?? null;
}

/** 超编再平衡：把最多队里的散人挪到最少队，直到「最多 - 最少 <= balanceTolerance」。返回实际移动人数。 */
async function rebalance(env: Env, roster: PlayerInfo[], recentJoins: Set<string>): Promise<number> {
  const cur = roster.map((p) => ({ ...p }));
  let moved = 0;
  for (let i = 0; i < CONFIG.balanceMaxRebalanceMoves; i++) {
    const counts = factionCounts(cur);
    const sorted = [...CONFIG.teamPriority].sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
    const maxF = sorted[0];
    const minF = sorted[sorted.length - 1];
    if (!maxF || !minF || maxF === minF) break;
    if ((counts.get(maxF) || 0) - (counts.get(minF) || 0) <= CONFIG.balanceTolerance) break;

    const cand = pickRebalanceCandidate(cur, maxF, recentJoins);
    if (!cand) break;

    const r = await changeFaction(env, cand.steamId, minF);
    if (!r.ok) {
      await db.logError(env.DB, "balance", `rebalance move ${cand.steamId} -> ${minF} failed: ${r.status}`);
      break; // 换队失败就停，避免死循环
    }
    cand.faction = minF;
    moved++;
  }
  return moved;
}

/** 最近 balanceNewJoinMinutes 分钟内 `join` 事件的 steamId 集合 */
async function recentJoinSet(env: Env): Promise<Set<string>> {
  const set = new Set<string>();
  const res = await getServerLog(env, { kind: "join", take: 100 });
  if (!res.ok) return set;
  const o = res.data as Record<string, unknown> | null;
  const items = o && Array.isArray(o.items) ? (o.items as Array<Record<string, unknown>>) : [];
  const cutoff = Date.now() - CONFIG.balanceNewJoinMinutes * 60_000;
  for (const it of items) {
    const at = Date.parse(String(it.at ?? ""));
    const id = String(it.steamId ?? "");
    if (id && Number.isFinite(at) && at >= cutoff) set.add(id);
  }
  return set;
}

async function executePlan(env: Env, ctx: ExecutionContext | undefined, plan: BalancePlan, planRaw: string): Promise<void> {
  // **消费计划**：把 PLAN_KEY 从这份快照原子地清空，重叠的两轮只有一个拿得到执行权。
  // 不消费的话两轮都会读到同一份「已到点」的计划 → 换边执行两遍、公告也播两遍。
  if (!(await db.claimFlag(env.DB, PLAN_KEY, planRaw, ""))) return;

  // 计划太旧（worker 停机等）直接丢弃，避免用过期名单乱动
  if (Date.now() - plan.announceAt > CONFIG.balancePlanMaxAgeMinutes * 60_000) {
    console.log(`[balance] plan expired, dropped (age=${Math.round((Date.now() - plan.announceAt) / 1000)}s)`);
    return;
  }

  // 用检测时的快照重算，冻结「该移动谁」的决策（等待期间玩家自己换边不影响名单）
  const groups = selectGroups(plan.roster, detectGroups(plan.roster));

  // 1) 归队换队
  for (const g of groups) {
    for (const m of g.movers) {
      const r = await changeFaction(env, m.steamId, g.targetFaction);
      if (!r.ok) await db.logError(env.DB, "balance", `move ${m.steamId} -> ${g.targetFaction} failed: ${r.status}`);
    }
  }

  // 2) 超编再平衡（在「归队后」的人数上计算）
  let rebalanced = 0;
  if (groups.length > 0) {
    const updated = plan.roster.map((p) => ({ ...p }));
    for (const g of groups) {
      for (const m of g.movers) {
        const p = updated.find((x) => x.steamId === m.steamId);
        if (p) p.faction = g.targetFaction;
      }
    }
    const recent = await recentJoinSet(env);
    rebalanced = await rebalance(env, updated, recent);
  }

  // 3) 等 balanceAnnounceDelaySeconds 秒，全服公告（平衡已完成）
  if (groups.length > 0) {
    const delayMs = Math.max(0, CONFIG.balanceAnnounceDelaySeconds) * 1000;
    const task = async () => {
      if (delayMs > 0) await sleep(delayMs);
      const r = await broadcast(env, CONFIG.balanceAnnounce);
      if (!r.ok) await db.logError(env.DB, "balance", `announce failed: ${r.status}`);
    };
    if (ctx) ctx.waitUntil(task());
    else await task();
  }

  // PLAN_KEY 已在函数开头被「消费」成空串，这里不要再写（会把并发生成的新计划抹掉）。
  await db.setFlag(env.DB, DONE_KEY, String(Date.now()));
  console.log(
    `[balance] done: ${groups.length} tag(s), ${rebalanced} rebalanced` +
      (groups.length ? ` [${groups.map((g) => `${g.tag}->${g.targetFaction}(${g.movers.length})`).join(", ")}]` : "")
  );
}

/**
 * 每分钟调用（cron）：
 * - 有待执行计划 → 到点（balanceWaitSeconds）执行；
 * - 无计划且满人 → 检测分散 tag → 发预通知 → 存计划（下轮执行）。
 * 计划执行不受「满人」限制（掉出满人也应把已通知的换队做完）。
 */
export async function balancePoll(
  env: Env,
  ctx: ExecutionContext | undefined,
  full: boolean,
  roster: PlayerInfo[]
): Promise<void> {
  if (!CONFIG.autoBalanceEnabled) return;
  if ((await db.getFlag(env.DB, "auto_balance")) === "0") return;

  const planRaw = await db.getFlag(env.DB, PLAN_KEY);
  const plan = parsePlan(planRaw);
  if (plan && planRaw) {
    if (Date.now() - plan.announceAt >= CONFIG.balanceWaitSeconds * 1000) await executePlan(env, ctx, plan, planRaw);
    return;
  }

  if (!full) return;

  // 冷却：刚平衡完，给服务器/接口一点时间反映，避免立刻重复触发
  if (CONFIG.balanceCooldownSeconds > 0) {
    const last = Number((await db.getFlag(env.DB, DONE_KEY)) || 0);
    if (Number.isFinite(last) && last > 0 && Date.now() - last < CONFIG.balanceCooldownSeconds * 1000) return;
  }

  const groups = selectGroups(roster, detectGroups(roster));
  if (groups.length === 0) return;

  // **先抢锁再发通知**：cron 不会等上一轮跑完，满人时一轮几十秒。
  // 原来「查 plan → 发通知 → 存 plan」是读改写，两轮重叠时都会看到没有 plan，
  // 于是「即将换队」的私聊被发两遍、还存了两份互相覆盖的计划。
  const snapshot = JSON.stringify({ announceAt: Date.now(), roster } satisfies BalancePlan);
  const locked =
    planRaw === null ? await db.initFlag(env.DB, PLAN_KEY, snapshot) : await db.claimFlag(env.DB, PLAN_KEY, planRaw, snapshot);
  if (!locked) return; // 另一轮已经排好计划了

  // 预通知：发给所有需要移动的人
  let notified = 0;
  for (const g of groups) {
    for (const m of g.movers) {
      const r = await whisper(env, m.steamId, CONFIG.balanceNotice);
      if (r.ok) notified++;
      else await db.logError(env.DB, "balance", `notice ${m.steamId} failed: ${r.status}`);
    }
  }

  console.log(
    `[balance] announce: ${groups.length} tag(s), notified ${notified} mover(s) ` +
      `[${groups.map((g) => `${g.tag}->${g.targetFaction}(${g.movers.length})`).join(", ")}]`
  );
}
