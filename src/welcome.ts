// 新对局欢迎（赞助商）：matchId 变化时，欢迎当前在线的赞助商。
//
// 进服时的赞助商广播已统一由 join.ts（join 事件）负责，这里只处理「新对局」这一非进服事件。
// 核心原则：**只有确认名单可信时才允许播报**。
// 「拉取失败」和「服务器真的没人」是两回事，混淆会误判。resolveOnline 返回 null = 名单不可信 = 本轮跳过。

import { CONFIG } from "./config";
import { broadcast, getPlayers, getStatus, type RconResult } from "./rcon";
import type { Env } from "./types";
import { extractPlayerCount, extractPlayerList, hasPlayersArray } from "./util";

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

export function welcomeText(name: string): string {
  return `欢迎赞助商 ${name} 进入游戏喵~`;
}

/** 永久赞助商（大老板）专属标语，规格高于普通赞助商 */
export function vipWelcomeText(name: string): string {
  return `蓬荜生辉 ★ 欢迎永久赞助商 ${name} 大驾光临`;
}

/**
 * 新对局时（matchId 变化）：欢迎所有当前在线的赞助商。
 * 永久赞助商（vipList）用专属标语且优先；普通赞助商（welcomeList）用普通标语；同一个人只播一次。
 * 名单不可信 → 本轮跳过，不播报。
 */
export async function welcomeOnNewMatch(env: Env): Promise<void> {
  if (!CONFIG.welcomeEnabled) return;
  if (CONFIG.welcomeList.length === 0 && CONFIG.vipList.length === 0) return;

  const online = await resolveOnline(env, await getPlayers(env));
  if (!online) return;

  const seen = new Set<string>();
  for (const id of CONFIG.vipList) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (online.has(id)) await broadcast(env, vipWelcomeText(online.get(id) || id));
  }
  for (const id of CONFIG.welcomeList) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (online.has(id)) await broadcast(env, welcomeText(online.get(id) || id));
  }
}
