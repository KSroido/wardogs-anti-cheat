// 新对局欢迎（赞助商）：换局时（hook 收到 match_state PreMatch / Playing）欢迎当前在线的赞助商。
//
// ⚠️ 欢迎广播有**两个入口**，必须靠 claimWelcome() 去重，否则换图时全服播两遍：
//   A. 这里 welcomeOnNewMatch()：换局瞬间，给当时在线的所有赞助商播（hook Worker 触发）
//   B. join.ts joinPoll()：每个赞助商「进服(player_joined)」时播（cron Worker 触发）
//   换图时全员重新进服 → B 必然给每人播一次，紧接着 A 又播一次 = 连发两条。
//
// 核心原则：**只有确认名单可信时才允许播报**。
// 「拉取失败」和「服务器真的没人」是两回事，混淆会误判。resolveOnline 返回 null = 名单不可信 = 本轮跳过。

import { CONFIG } from "./config";
import * as db from "./db";
import { broadcast, getPlayers, getStatus, type RconResult } from "./rcon";
import type { Env } from "./types";
import { extractPlayerCount, extractPlayerList, hasPlayersArray } from "./util";

/** 最近一次播报时间表：{ steamId: 毫秒时间戳 }，跨两个 Worker 共用（D1 flags） */
const WELCOME_KEY = "welcome_sent";

/**
 * 把 /players 响应变成「在线 steamId → 名字」映射。
 * 返回 null 表示这次名单**不可信**，调用方必须保持 flag 原样不动。
 *
 * 判定为可信需要同时满足：
 * 1. HTTP 请求成功（登录失败/网络异常/无 serverId/非 2xx 都算失败）
 * 2. 响应里确实带 players 数组（防 HTTP 200 + 错误 body 被当成空名单）
 * 3. 如果名单为空，再用 /status 的人数交叉验证：status 也说 0 人才算「真的没人」
 */
async function resolveOnline(env: Env, res: RconResult): Promise<Map<string, string> | null> {
  if (!res.ok) return null; // 1) 请求失败
  if (!hasPlayersArray(res.data)) return null; // 2) 结构不对，当失败处理

  const list = extractPlayerList(res.data);
  if (list.length === 0) {
    // 3) 空名单要交叉验证：服务器重启/换图瞬间也会返回空数组
    const st = await getStatus(env);
    if (!st.ok) return null; // status 也拿不到 → 不敢判空，保持原样
    if (extractPlayerCount(st.data) > 0) return null; // status 说有人 → 名单不可信
  }

  const online = new Map<string, string>();
  for (const p of list) {
    if (p.steamId) online.set(p.steamId, p.name);
  }
  return online; // 空 Map = 已确认服务器真的没人
}

/**
 * 跨入口去重：同一赞助商在 `welcomeRepeatGuardMinutes` 内**只播一次**欢迎。
 * 返回 true = 该播（并已占位）；false = 窗口内播过了，本次跳过。
 *
 * 用 D1 条件更新（claimFlag）而不是「读→改→写」，因为两个入口在**两个不同的 Worker** 里
 * （hook / cron），换图那一刻确实可能同时跑。抢锁失败就重读重判，最多重试几次。
 *
 * 重试全部失败时返回 true：宁可多播一次，也不要漏播（漏播是永久性的，多播只是难看）。
 */
export async function claimWelcome(env: Env, steamId: string, now = Date.now()): Promise<boolean> {
  const guardMs = Math.max(0, CONFIG.welcomeRepeatGuardMinutes) * 60_000;
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = await db.getFlag(env.DB, WELCOME_KEY);
    let sent: Record<string, number> = {};
    try {
      const v = raw ? (JSON.parse(raw) as unknown) : null;
      if (v && typeof v === "object") sent = v as Record<string, number>;
    } catch {
      sent = {};
    }
    if (guardMs > 0 && now - (sent[steamId] ?? 0) < guardMs) return false;

    sent[steamId] = now;
    // 只保留一天的记录，防止表无限增长（赞助商名单是固定的，实际上永远只有几个 key）
    for (const [id, ts] of Object.entries(sent)) {
      if (now - ts > 24 * 3600_000) delete sent[id];
    }
    const next = JSON.stringify(sent);
    const won = await db.claimOrInit(env.DB, WELCOME_KEY, raw, next);
    if (won) return true;
    // 没抢到 → 另一个执行者刚改过这张表，重读再判一次
  }
  return true;
}

export function welcomeText(name: string): string {
  return `欢迎赞助商 ${name} 进入游戏喵~`;
}

/** 永久赞助商（大老板）专属标语，规格高于普通赞助商 */
export function vipWelcomeText(name: string): string {
  return `蓬荜生辉 ★ 欢迎永久赞助商 ${name} 大驾光临`;
}

/**
 * 新对局时（matchId 变化）：欢迎所有当前在线的赞助商。
 * 永久赞助商（vipList）用专属标语且优先；普通赞助商（welcomeList）用普通标语。
 * 名单不可信 → 本轮跳过，不播报。
 * 每个赞助商都要先过 claimWelcome()：换图时 joinPoll 已经按 team 事件播过一轮，这里就不再重复播。
 */
export async function welcomeOnNewMatch(env: Env): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (db.getList("welcomeList").length === 0 && db.getList("vipList").length === 0) return;

  const online = await resolveOnline(env, await getPlayers(env));
  if (!online) return;

  const now = Date.now();
  const seen = new Set<string>();
  for (const id of db.getList("vipList")) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!online.has(id)) continue;
    if (!(await claimWelcome(env, id, now))) continue; // 本次部署窗口内已播过
    await broadcast(env, vipWelcomeText(online.get(id) || id));
  }
  for (const id of db.getList("welcomeList")) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!online.has(id)) continue;
    if (!(await claimWelcome(env, id, now))) continue;
    await broadcast(env, welcomeText(online.get(id) || id));
  }
}
